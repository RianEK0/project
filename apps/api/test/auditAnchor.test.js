import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendAnchor,
  buildAnchor,
  createAnchorChecker,
  loadAnchorConfig,
  parseAnchors,
  readAnchorFile
} from "../src/services/auditAnchor.mjs";

const ANCHOR_KEY = "kunci-jangkar-pengujian-yang-cukup-panjang-123";
const keysForAnchor = (keyId) => (keyId === "anchor-v1" ? [ANCHOR_KEY] : []);

function makeChain(count, firstId = 1, previous = null) {
  const rows = [];
  for (let index = 0; index < count; index++) {
    const id = firstId + index;
    const hash = createHash("sha256").update(`${previous ?? ""}|${id}`).digest("hex");
    rows.push({ id, hash });
    previous = hash;
  }
  return rows;
}

function anchorAt(rows, index, previousMac = null) {
  return buildAnchor({
    id: rows[index].id, hash: rows[index].hash, total: index + 1,
    keyId: "anchor-v1", key: ANCHOR_KEY, previousMac, at: new Date("2026-11-30T00:00:00Z")
  });
}

// Meniru perulangan verifikasi: setiap entri diamati, lalu rantai selesai dibaca.
function run(rows, options = {}) {
  const checker = createAnchorChecker(options);
  for (const row of rows) {
    const failure = checker.observe(row.id, row.hash);
    if (failure) return { failure: { brokenAtId: row.id, ...failure }, checker };
  }
  return { failure: checker.finish(rows.length), checker };
}

test("tanpa jangkar, pemeriksa tidak menolak apa pun", () => {
  const { failure, checker } = run(makeChain(5));
  assert.equal(failure, null);
  assert.equal(checker.satisfied(), true);
  assert.equal(checker.summary().anchored, false);
});

test("jangkar pada kepala rantai yang utuh lolos", () => {
  const rows = makeChain(5);
  const { failure, checker } = run(rows, { anchors: [anchorAt(rows, 4)] });
  assert.equal(failure, null);
  assert.equal(checker.summary().anchorsMatched, 1);
  assert.equal(checker.summary().anchored, true);
});

test("S8: pemotongan ekor rantai terdeteksi karena entri berjangkar hilang", () => {
  const rows = makeChain(6);
  const anchor = anchorAt(rows, 5);
  const truncated = rows.slice(0, 3);
  assert.equal(run(truncated).failure, null, "tanpa jangkar, pemotongan ekor tidak terlihat");
  const { failure } = run(truncated, { anchors: [anchor] });
  assert.equal(failure.reason, "anchored_entry_missing");
  assert.equal(failure.brokenAtId, 6);
});

test("pemotongan ekor lalu penambahan entri baru tetap terdeteksi", () => {
  const rows = makeChain(6);
  const anchor = anchorAt(rows, 5);
  const regrown = makeChain(4, 7, rows[2].hash);
  const { failure } = run([...rows.slice(0, 3), ...regrown], { anchors: [anchor] });
  assert.equal(failure.reason, "anchored_entry_missing");
});

test("hash entri berjangkar yang berbeda terdeteksi", () => {
  const rows = makeChain(4);
  const forged = { ...anchorAt(rows, 3), hash: "a".repeat(64) };
  const { failure } = run(rows, { anchors: [forged] });
  assert.equal(failure.reason, "anchor_hash_mismatch");
  assert.equal(failure.brokenAtId, 4);
});

test("jumlah entri di bawah jumlah pada jangkar terdeteksi", () => {
  const rows = makeChain(4);
  const { failure } = run(rows, { anchors: [{ ...anchorAt(rows, 3), total: 10 }] });
  assert.equal(failure.reason, "total_below_anchor");
});

test("anchorRequired tanpa jangkar tidak memenuhi syarat (S10)", () => {
  const rows = makeChain(3);
  assert.equal(run(rows, { required: true }).checker.satisfied(), false);
  assert.equal(run(rows, { required: true, anchors: [anchorAt(rows, 2)] }).checker.satisfied(), true);
});

test("masalah berkas jangkar membuat hasil tidak sah", () => {
  const rows = makeChain(3);
  const { failure } = run(rows, { anchors: [anchorAt(rows, 2)], errors: [{ line: 2, reason: "anchor_mac_invalid" }] });
  assert.equal(failure.reason, "anchor_file_invalid");
});

test("buildAnchor menolak masukan tidak valid", () => {
  const base = { id: 1, hash: "b".repeat(64), total: 1, keyId: "anchor-v1", key: ANCHOR_KEY };
  assert.throws(() => buildAnchor({ ...base, hash: "xyz" }), TypeError);
  assert.throws(() => buildAnchor({ ...base, id: 0 }), TypeError);
  assert.throws(() => buildAnchor({ ...base, key: "" }), TypeError);
  assert.throws(() => buildAnchor({ ...base, keyId: "id salah!" }), TypeError);
});

test("berkas jangkar: tulis, baca, rantai MAC, dan izin berkas", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sipadi-anchor-"));
  const file = path.join(dir, "nested", "audit-anchors.jsonl");
  try {
    const rows = makeChain(6);
    const first = anchorAt(rows, 2);
    const second = anchorAt(rows, 5, first.mac);
    appendAnchor(file, first);
    appendAnchor(file, second);
    const state = readAnchorFile(file, keysForAnchor);
    assert.deepEqual(state.errors, []);
    assert.equal(state.anchors.length, 2);
    assert.equal(state.anchors[1].prev, first.mac);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("berkas jangkar yang belum ada dianggap kosong, bukan rusak", () => {
  const state = readAnchorFile(path.join(os.tmpdir(), "tidak-ada", "x.jsonl"), keysForAnchor);
  assert.deepEqual(state, { anchors: [], errors: [] });
});

test("MAC diubah, baris dihapus, kunci salah, dan baris rusak terdeteksi", () => {
  const rows = makeChain(9);
  const a = anchorAt(rows, 2);
  const b = anchorAt(rows, 5, a.mac);
  const c = anchorAt(rows, 8, b.mac);
  const text = (...items) => items.map((item) => JSON.stringify(item)).join("\n") + "\n";

  assert.deepEqual(parseAnchors(text(a, b, c), keysForAnchor).errors, []);
  assert.equal(parseAnchors(text(a, { ...b, hash: "c".repeat(64) }, c), keysForAnchor).errors[0].reason, "anchor_mac_invalid");
  assert.ok(parseAnchors(text(a, c), keysForAnchor).errors.some((error) => error.reason === "anchor_chain_broken"));
  assert.equal(parseAnchors(text(a), () => ["kunci-lain-yang-juga-cukup-panjang-123456"]).errors[0].reason, "anchor_mac_invalid");
  assert.equal(parseAnchors(text(a), () => []).errors[0].reason, "anchor_key_unavailable");
  assert.deepEqual(
    parseAnchors("bukan json\n{\"v\":2}\n", keysForAnchor).errors.map((error) => error.reason),
    ["anchor_line_unparseable", "anchor_line_invalid"]
  );
});

test("jangkar yang mundur (id atau total) ditandai", () => {
  const rows = makeChain(9);
  const late = anchorAt(rows, 8);
  const early = anchorAt(rows, 2, late.mac);
  const result = parseAnchors(`${JSON.stringify(late)}\n${JSON.stringify(early)}\n`, keysForAnchor);
  assert.ok(result.errors.some((error) => error.reason === "anchor_not_monotonic"));
});

test("loadAnchorConfig: mati bila tidak diatur, ketat bila diaktifkan", () => {
  assert.equal(loadAnchorConfig({}).enabled, false);
  assert.throws(() => loadAnchorConfig({ AUDIT_ANCHOR_REQUIRED: "true" }), /AUDIT_ANCHOR_FILE wajib/);
  const base = { AUDIT_ANCHOR_FILE: "/var/lib/sipadi-anchor/a.jsonl", AUDIT_ANCHOR_KEY: ANCHOR_KEY };
  const ok = loadAnchorConfig(base, { forbiddenKeys: ["kunci-lain"] });
  assert.equal(ok.enabled, true);
  assert.deepEqual(ok.keysForId("anchor-v1"), [ANCHOR_KEY]);
  assert.deepEqual(ok.keysForId("lain"), []);
  assert.throws(() => loadAnchorConfig({ ...base, AUDIT_ANCHOR_FILE: "relatif/a.jsonl" }), /path absolut/);
  assert.throws(() => loadAnchorConfig({ ...base, AUDIT_ANCHOR_KEY: "pendek" }), /minimal 32/);
  assert.throws(() => loadAnchorConfig({ ...base, AUDIT_ANCHOR_KEY: "sipadi-dev-secret-change-me-sipadi-dev" }), /placeholder/);
  assert.throws(() => loadAnchorConfig(base, { forbiddenKeys: [ANCHOR_KEY] }), /berbeda dari/);
  assert.throws(() => loadAnchorConfig({ ...base, AUDIT_ANCHOR_KEY_ID: "id salah!" }), /KEY_ID/);
  assert.throws(() => loadAnchorConfig({ ...base, AUDIT_ANCHOR_KEY_FILE: "/tmp/x" }), /bersamaan/);
});
