import assert from "node:assert/strict";
import test from "node:test";

// Memuat modul audit dengan konfigurasi pengembangan minimal; kunci diatur eksplisit agar tes deterministik.
process.env.NODE_ENV = "development";
process.env.DATABASE_URL ||= "postgresql://tidak-dipakai@127.0.0.1/tidak-dipakai";
process.env.JWT_SECRET ||= "j".repeat(48);
process.env.AUDIT_SIGNING_KEY = "k".repeat(48);
process.env.AUDIT_SIGNING_KEY_ID = "audit-uji";
process.env.AUDIT_PREVIOUS_SIGNING_KEYS = "";
const { appendAuditLog, auditTestUtils } = await import("../src/services/audit.js");

// Klien palsu yang meniru cara pg menyimpan jsonb: objek diserialisasi dengan JSON.stringify (kunci bernilai
// undefined dibuang), lalu dibaca kembali sebagai JSON.
function fakeClient() {
  const stored = [];
  return {
    stored,
    async query(sql, params = []) {
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
      if (/SELECT entry_hash FROM audit_logs/.test(sql)) return { rows: stored.length ? [{ entry_hash: stored.at(-1).entry_hash }] : [] };
      if (/INSERT INTO audit_logs/.test(sql)) {
        const [userId, action, entity, entityId, metadata, previousHash, entryHash, signingKeyId, createdAt] = params;
        stored.push({
          user_id: userId, action, entity, entity_id: entityId,
          metadata: JSON.parse(JSON.stringify(metadata)),
          previous_hash: previousHash, entry_hash: entryHash, signing_key_id: signingKeyId, created_at: createdAt
        });
        return { rows: [{ id: stored.length, entry_hash: entryHash }] };
      }
      throw new Error(`query tak terduga: ${sql}`);
    }
  };
}

function signatureOfStored(row) {
  return auditTestUtils.entrySignature({
    previousHash: row.previous_hash, userId: row.user_id, action: row.action, entity: row.entity,
    entityId: row.entity_id, metadata: row.metadata, createdAt: row.created_at, key: process.env.AUDIT_SIGNING_KEY
  });
}

test("tanda tangan baris yang tersimpan cocok untuk metadata biasa", async () => {
  const client = fakeClient();
  await appendAuditLog(client, { userId: 5, action: "UJI", entity: "system", metadata: { jumlah: 3, daftar: [1, "a"], dalam: { benar: true, kosong: null } } });
  assert.equal(signatureOfStored(client.stored[0]), client.stored[0].entry_hash);
});

test("metadata dengan nilai undefined tetap dapat diverifikasi setelah disimpan sebagai jsonb", async () => {
  // contoh nyata di kode: metadata: { reason: req.body.reason } atau { deviceType: info.credentialDeviceType }
  const client = fakeClient();
  await appendAuditLog(client, { userId: 5, action: "UJI", entity: "system", metadata: { alasan: undefined, tetap: "ada", dalam: { x: undefined, y: 1 } } });
  const row = client.stored[0];
  assert.deepEqual(row.metadata, { tetap: "ada", dalam: { y: 1 } }, "jsonb membuang kunci bernilai undefined");
  assert.equal(signatureOfStored(row), row.entry_hash, "yang ditandatangani harus sama dengan yang tersimpan");
});

test("rantai tetap tersambung dan metadata kosong/null aman", async () => {
  const client = fakeClient();
  await appendAuditLog(client, { userId: 5, action: "SATU", entity: "system" });
  await appendAuditLog(client, { userId: 5, action: "DUA", entity: "system", metadata: null });
  await appendAuditLog(client, { userId: 5, action: "TIGA", entity: "system", metadata: { a: undefined } });
  assert.equal(client.stored[1].previous_hash, client.stored[0].entry_hash);
  assert.equal(client.stored[2].previous_hash, client.stored[1].entry_hash);
  for (const row of client.stored) assert.equal(signatureOfStored(row), row.entry_hash);
});

test("waktu dan angka di metadata tidak berubah bentuknya oleh normalisasi", async () => {
  const client = fakeClient();
  const when = new Date("2026-11-27T10:00:00.123Z");
  await appendAuditLog(client, { userId: 5, action: "UJI", entity: "system", metadata: { waktu: when, angka: 1.5, besar: 12345678901 } });
  const row = client.stored[0];
  assert.deepEqual(row.metadata, { waktu: "2026-11-27T10:00:00.123Z", angka: 1.5, besar: 12345678901 });
  assert.equal(signatureOfStored(row), row.entry_hash);
});
