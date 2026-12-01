import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Jangkar audit eksternal.
 *
 * Rantai audit_logs saling terikat lewat hash, tetapi pemotongan ekor rantai
 * (menghapus entri terakhir) tidak terlihat dari rantai itu sendiri. Jangkar
 * adalah catatan kepala rantai (id, hash, jumlah entri) yang disimpan DI LUAR
 * basis data, dengan HMAC dan tautan ke jangkar sebelumnya.
 *
 * Format berkas: satu objek JSON per baris (JSON Lines), hanya ditambah di akhir.
 * Modul ini hanya memakai pustaka bawaan Node dan membaca konfigurasi dari
 * process.env saat dipanggil, sehingga tidak mengubah config/env.js.
 */

const HEX64 = /^[a-f0-9]{64}$/i;
const KEY_ID = /^[A-Za-z0-9._-]{1,80}$/;
const ANCHOR_VERSION = 1;
const PLACEHOLDER = /^(ganti-|change-|replace-|your-|example-|contoh-|sipadi-dev)/i;

/** Membaca pengaturan jangkar dari environment. Melempar galat bila tidak aman. */
export function loadAnchorConfig(source = process.env, { forbiddenKeys = [] } = {}) {
  const file = String(source.AUDIT_ANCHOR_FILE || "").trim();
  const required = ["1", "true", "yes", "on"].includes(String(source.AUDIT_ANCHOR_REQUIRED || "").trim().toLowerCase());
  if (!file) {
    if (required) throw new Error("AUDIT_ANCHOR_FILE wajib diisi bila AUDIT_ANCHOR_REQUIRED aktif");
    return { enabled: false, required: false, file: "", keyId: "", key: "", keysForId: () => [] };
  }
  if (!path.isAbsolute(file)) throw new Error("AUDIT_ANCHOR_FILE wajib berupa path absolut");

  const direct = source.AUDIT_ANCHOR_KEY;
  const keyFile = String(source.AUDIT_ANCHOR_KEY_FILE || "").trim();
  if (direct && keyFile) throw new Error("AUDIT_ANCHOR_KEY dan AUDIT_ANCHOR_KEY_FILE tidak boleh dipakai bersamaan");
  let key = String(direct || "");
  if (keyFile) {
    try {
      key = fs.readFileSync(keyFile, "utf8").replace(/[\r\n]+$/, "");
    } catch {
      throw new Error("AUDIT_ANCHOR_KEY_FILE tidak dapat dibaca");
    }
  }
  if (key.length < 32 || PLACEHOLDER.test(key)) {
    throw new Error("AUDIT_ANCHOR_KEY wajib berupa secret acak minimal 32 karakter, bukan placeholder");
  }
  if (forbiddenKeys.filter(Boolean).includes(key)) {
    throw new Error("AUDIT_ANCHOR_KEY wajib berbeda dari AUDIT_SIGNING_KEY dan JWT_SECRET");
  }
  const keyId = String(source.AUDIT_ANCHOR_KEY_ID || "anchor-v1");
  if (!KEY_ID.test(keyId)) throw new Error("AUDIT_ANCHOR_KEY_ID tidak valid");
  return { enabled: true, required, file, keyId, key, keysForId: (id) => (id === keyId ? [key] : []) };
}

function macInput(anchor) {
  return JSON.stringify([
    ANCHOR_VERSION,
    anchor.keyId,
    anchor.id,
    anchor.hash,
    anchor.total,
    anchor.at,
    anchor.prev ?? null
  ]);
}

export function signAnchor(anchor, key) {
  return createHmac("sha256", key).update(macInput(anchor)).digest("hex");
}

export function buildAnchor({ id, hash, total, keyId, key, previousMac = null, at = new Date() }) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) throw new TypeError("id jangkar tidak valid");
  if (!HEX64.test(String(hash || ""))) throw new TypeError("hash jangkar tidak valid");
  if (!Number.isSafeInteger(Number(total)) || Number(total) < 1) throw new TypeError("total jangkar tidak valid");
  if (!KEY_ID.test(String(keyId || ""))) throw new TypeError("key ID jangkar tidak valid");
  if (!key) throw new TypeError("kunci jangkar wajib diisi");
  if (previousMac !== null && !HEX64.test(String(previousMac))) throw new TypeError("MAC jangkar sebelumnya tidak valid");
  const anchor = {
    v: ANCHOR_VERSION,
    keyId,
    id: Number(id),
    hash: String(hash).toLowerCase(),
    total: Number(total),
    at: new Date(at).toISOString(),
    prev: previousMac ? String(previousMac).toLowerCase() : null
  };
  return { ...anchor, mac: signAnchor(anchor, key) };
}

function validShape(item) {
  return Boolean(item) && item.v === ANCHOR_VERSION &&
    typeof item.keyId === "string" && KEY_ID.test(item.keyId) &&
    Number.isSafeInteger(item.id) && item.id >= 1 &&
    HEX64.test(String(item.hash || "")) &&
    Number.isSafeInteger(item.total) && item.total >= 1 &&
    typeof item.at === "string" && !Number.isNaN(Date.parse(item.at)) &&
    (item.prev === null || HEX64.test(String(item.prev || ""))) &&
    HEX64.test(String(item.mac || ""));
}

/** Membaca isi berkas jangkar. Hanya jangkar ber-MAC sah yang dikembalikan di `anchors`. */
export function parseAnchors(text, keysForId) {
  const anchors = [];
  const errors = [];
  let previousMac = null;
  let previousAnchor = null;
  String(text || "").split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const lineNumber = index + 1;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      errors.push({ line: lineNumber, reason: "anchor_line_unparseable" });
      return;
    }
    if (!validShape(item)) {
      errors.push({ line: lineNumber, reason: "anchor_line_invalid" });
      return;
    }
    const keys = keysForId(item.keyId);
    if (!Array.isArray(keys) || keys.length === 0) {
      errors.push({ line: lineNumber, reason: "anchor_key_unavailable" });
      return;
    }
    const actual = Buffer.from(item.mac, "hex");
    const macOk = keys.some((key) => {
      const expected = Buffer.from(signAnchor(item, key), "hex");
      return expected.length === 32 && actual.length === 32 && timingSafeEqual(actual, expected);
    });
    if (!macOk) {
      errors.push({ line: lineNumber, reason: "anchor_mac_invalid" });
      return;
    }
    if ((item.prev ? item.prev.toLowerCase() : null) !== previousMac) {
      errors.push({ line: lineNumber, reason: "anchor_chain_broken" });
    }
    if (previousAnchor && (item.id < previousAnchor.id || item.total < previousAnchor.total)) {
      errors.push({ line: lineNumber, reason: "anchor_not_monotonic" });
    }
    previousMac = item.mac.toLowerCase();
    previousAnchor = item;
    anchors.push(item);
  });
  return { anchors, errors };
}

export function readAnchorFile(file, keysForId) {
  if (!file) return { anchors: [], errors: [] };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { anchors: [], errors: [] };
    return { anchors: [], errors: [{ line: 0, reason: "anchor_file_unreadable" }] };
  }
  return parseAnchors(text, keysForId);
}

export function appendAnchor(file, anchor) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const descriptor = fs.openSync(file, "a", 0o600);
  try {
    fs.writeSync(descriptor, JSON.stringify(anchor) + "\n");
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Pemeriksa jangkar untuk dipakai di dalam perulangan verifikasi rantai.
 *   observe(id, hash)  dipanggil untuk setiap entri bertanda tangan; mengembalikan
 *                      { reason } bila hash entri berjangkar berbeda.
 *   finish(total)      dipanggil setelah rantai selesai dibaca; mengembalikan
 *                      { brokenAtId, reason } bila ada jangkar yang tidak terpenuhi.
 *   satisfied()        false bila jangkar diwajibkan tetapi belum ada.
 */
export function createAnchorChecker({ anchors = [], errors = [], required = false } = {}) {
  const pending = new Map();
  for (const anchor of anchors) {
    const key = String(anchor.id);
    pending.set(key, [...(pending.get(key) || []), anchor]);
  }
  const maxTotal = anchors.reduce((max, anchor) => Math.max(max, Number(anchor.total) || 0), 0);
  const latestAt = anchors.reduce((latest, anchor) => (!latest || anchor.at > latest ? anchor.at : latest), null);
  let matched = 0;

  return {
    observe(id, hash) {
      const list = pending.get(String(id));
      if (!list) return null;
      pending.delete(String(id));
      for (const anchor of list) {
        if (String(anchor.hash).toLowerCase() !== String(hash).toLowerCase()) {
          return { reason: "anchor_hash_mismatch" };
        }
        matched += 1;
      }
      return null;
    },
    finish(total) {
      if (pending.size > 0) {
        return { brokenAtId: Math.min(...[...pending.keys()].map(Number)), reason: "anchored_entry_missing" };
      }
      if (anchors.length > 0 && total < maxTotal) return { brokenAtId: null, reason: "total_below_anchor" };
      if (errors.length > 0) return { brokenAtId: null, reason: "anchor_file_invalid" };
      return null;
    },
    satisfied() {
      return !required || anchors.length > 0;
    },
    summary() {
      return {
        anchorsChecked: anchors.length,
        anchorsMatched: matched,
        anchored: anchors.length > 0,
        latestAnchorAt: latestAt
      };
    }
  };
}

/**
 * T12 (uji 1 Des 2026): production wajib memakai jangkar audit. Tanpa AUDIT_ANCHOR_REQUIRED, pemotongan ekor audit_logs
 * tidak terdeteksi dan verifikasi tetap melaporkan protected=true. Dipanggil server.js sebelum API mendengarkan port.
 */
export function assertProductionAnchorConfig(source = process.env, { forbiddenKeys = [] } = {}) {
  if (String(source.NODE_ENV || "").trim() !== "production") return null;
  const config = loadAnchorConfig(source, { forbiddenKeys });
  if (!config.enabled || !config.required) {
    throw new Error("AUDIT_ANCHOR_REQUIRED=true dan AUDIT_ANCHOR_FILE wajib diatur di production agar pemotongan audit log terdeteksi (README-deploy bagian 15)");
  }
  return config;
}
