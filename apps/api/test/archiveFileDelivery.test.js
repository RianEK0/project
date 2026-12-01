import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decideArchiveFileDelivery } from "../src/services/archiveFileDelivery.js";

test("berkas tercatat dan ada: dikirim", () => {
  assert.deepEqual(decideArchiveFileDelivery({ filePath: "a.pdf", exists: true, nodeEnv: "production" }), { allowed: true, mode: "stored" });
});

test("berkas tercatat tetapi hilang: ditolak di semua lingkungan", () => {
  for (const nodeEnv of ["development", "test", "production"]) {
    const d = decideArchiveFileDelivery({ filePath: "a.pdf", exists: false, nodeEnv });
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "STORED_OBJECT_MISSING");
  }
});

test("tanpa berkas di production: ditolak", () => {
  assert.deepEqual(decideArchiveFileDelivery({ filePath: null, exists: false, nodeEnv: "production" }), { allowed: false, reason: "NO_STORED_FILE" });
});

test("tanpa berkas di development: teks pengganti seed diizinkan", () => {
  assert.deepEqual(decideArchiveFileDelivery({ filePath: null, exists: false, nodeEnv: "development" }), { allowed: true, mode: "seedPlaceholder" });
});

const src = readFileSync(new URL("../src/routes/archives.js", import.meta.url), "utf8");
function blok(path) {
  const start = src.indexOf(`"${path}"`);
  const end = src.indexOf("router.", start);
  return src.slice(start, end === -1 ? undefined : end);
}
for (const p of ["/:id/download", "/:id/preview"]) {
  test(`${p}: berkas dicek sebelum egress dan log aktivitas`, () => {
    const b = blok(p);
    const g = b.indexOf("ensureArchiveFileDeliverable(");
    assert.ok(g > 0, "pengecekan berkas tidak ditemukan");
    assert.ok(g < b.indexOf("enforceDataEgressPolicy("), "pengecekan harus sebelum egress");
    assert.ok(g < b.indexOf("logActivity("), "pengecekan harus sebelum log aktivitas");
  });
}
