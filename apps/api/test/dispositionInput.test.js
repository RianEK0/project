import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANCEL_REASON_MAX_LENGTH,
  cancelAuditMetadata,
  cancelHistoryNote,
  cancelSchema,
  createAuditMetadata,
  deadlineSchema,
  isNotPastDate,
  sanitizeReason
} from "../src/services/dispositionInput.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const routeSource = fs.readFileSync(path.resolve(here, "../src/routes/dispositions.js"), "utf8");
const today = new Date().toISOString().slice(0, 10);
const addDays = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

test("D4: tenggat di masa lalu ditolak, hari ini dan masa depan diterima", () => {
  assert.equal(deadlineSchema.safeParse(addDays(-1)).success, false);
  assert.equal(deadlineSchema.safeParse("2020-01-01").success, false);
  assert.equal(deadlineSchema.safeParse(today).success, true);
  assert.equal(deadlineSchema.safeParse(addDays(30)).success, true);
  const message = deadlineSchema.safeParse("2020-01-01").error.issues.map((issue) => issue.message).join("|");
  assert.match(message, /masa lalu/);
});

test("D4: tanggal tidak valid tetap ditolak dengan pesan format, bukan pesan masa lalu", () => {
  for (const bad of ["2026-02-30", "bukan-tanggal", "", "2026-13-01", "26-01-01"]) {
    const result = deadlineSchema.safeParse(bad);
    assert.equal(result.success, false, bad);
    assert.doesNotMatch(result.error.issues.map((issue) => issue.message).join("|"), /masa lalu/, bad);
  }
});

test("D4: batas hari mengikuti jam yang disuntikkan (bukan jam mesin)", () => {
  const now = new Date("2026-11-27T20:00:00Z");
  assert.equal(isNotPastDate("2026-11-27", now), true);
  assert.equal(isNotPastDate("2026-11-26", now), false);
  assert.equal(isNotPastDate("2026-11-28", now), true);
});

test("D3: alasan pembatalan opsional, dipangkas, dibatasi panjangnya", () => {
  assert.equal(cancelSchema.parse({}).reason, undefined);
  assert.equal(cancelSchema.parse({ reason: "" }).reason, undefined);
  assert.equal(cancelSchema.parse({ reason: null }).reason, undefined);
  assert.equal(cancelSchema.parse({ reason: "  salah penerima  " }).reason, "salah penerima");
  assert.equal(cancelSchema.safeParse({ reason: "x".repeat(CANCEL_REASON_MAX_LENGTH) }).success, true);
  assert.equal(cancelSchema.safeParse({ reason: "x".repeat(CANCEL_REASON_MAX_LENGTH + 1) }).success, false);
  assert.equal(cancelSchema.safeParse({ reason: { $ne: 1 } }).success, false);
  assert.equal(cancelSchema.safeParse({ reason: ["a"] }).success, false);
  // kunci tak dikenal dibuang (tidak sampai ke SQL atau audit)
  assert.deepEqual(Object.keys(cancelSchema.parse({ reason: "a", status: "Selesai", userId: 1 })), ["reason"]);
});

test("D3: catatan riwayat dan metadata audit memuat alasan; tanpa alasan tetap seperti semula", () => {
  assert.equal(cancelHistoryNote(undefined), "Disposisi dibatalkan.");
  assert.equal(cancelHistoryNote("   "), "Disposisi dibatalkan.");
  assert.equal(cancelHistoryNote("salah penerima"), "Disposisi dibatalkan. Alasan: salah penerima");
  assert.deepEqual(cancelAuditMetadata(undefined), {});
  assert.deepEqual(cancelAuditMetadata("salah penerima"), { reason: "salah penerima" });
});

test("D3: karakter kontrol dibuang dari alasan (NUL dan sejenisnya)", () => {
  assert.equal(sanitizeReason("a\u0000b\u0007c\u001fd\u007fe"), "abcde");
  assert.equal(sanitizeReason("baris1\nbaris2\tok"), "baris1\nbaris2\tok");
  assert.equal(sanitizeReason("\u0000\u0001"), null);
});

test("audit CREATE mencatat penerima (user atau unit) tanpa menyimpan isi catatan", () => {
  assert.deepEqual(createAuditMetadata({ archiveId: 7, toUserId: 3, note: "rahasia", deadline: "2030-01-01" }), { archiveId: 7, toUserId: 3, toUnitId: null });
  assert.deepEqual(createAuditMetadata({ archiveId: 7, toUnitId: 9 }), { archiveId: 7, toUserId: null, toUnitId: 9 });
});

test("rute disposisi memakai pembantu tersebut (bukan salinan lokal)", () => {
  assert.match(routeSource, /deadline: deadlineSchema/);
  assert.match(routeSource, /metadata: createAuditMetadata\(req\.body\)/);
  assert.match(routeSource, /router\.delete\(\s*"\/:id",\s*authenticate,\s*validateBody\(cancelSchema\)/);
  assert.match(routeSource, /cancelHistoryNote\(req\.body\.reason\)/);
  assert.match(routeSource, /metadata: cancelAuditMetadata\(req\.body\.reason\)/);
  assert.doesNotMatch(routeSource, /function isIsoDate/);
});
