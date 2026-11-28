// Validasi penerima disposisi (T11-01, T11-13 sisa) dengan basis data tiruan; tanpa server dan PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import dispositionRoutes from "../src/routes/dispositions.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/dispositions", dispositionRoutes);

const ARCHIVES = {
  11: { id: 11, unit_id: 4, created_by: 9, security_level: "Rahasia", title: "Laporan Rahasia", document_number: "R-1" },
  12: { id: 12, unit_id: 4, created_by: 9, security_level: "Biasa", title: "Surat Biasa", document_number: "B-1" }
};
const USERS = {
  2: { id: 2, is_active: true, security_clearance: 1, unit_id: 3 },
  3: { id: 3, is_active: false, security_clearance: 3, unit_id: 3 },
  6: { id: 6, is_active: true, security_clearance: 3, unit_id: 7 },
  7: { id: 7, is_active: true, security_clearance: 1, unit_id: 7 },
  8: { id: 8, is_active: false, security_clearance: 3, unit_id: 7 }
};
const UNITS = { 3: { id: 3 }, 7: { id: 7 } };

// Inspektur unit 4 (unit pemilik arsip), clearance 3: lolos clearance dan need-to-know atas arsip Rahasia.
const INSPECTOR = { id: 40, role: "Inspektur", unitId: 4, securityClearance: 3 };

function mockCreate() {
  return installDbMock((sql, params) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(INSPECTOR)] };
    if (/FROM archives WHERE id = \$1/.test(sql)) {
      const row = ARCHIVES[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    if (/FROM users WHERE id = \$1/.test(sql)) {
      const row = USERS[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    if (/FROM organization_units WHERE id = \$1/.test(sql)) {
      const row = UNITS[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    if (/FROM users WHERE unit_id = \$1/.test(sql)) {
      return { rows: Object.values(USERS).filter((user) => user.unit_id === Number(params[0])) };
    }
    if (/SELECT id FROM users WHERE is_active = TRUE/.test(sql)) {
      return { rows: Object.values(USERS).filter((user) => user.is_active).map(({ id }) => ({ id })) };
    }
    if (/INSERT INTO dispositions/.test(sql)) {
      return { rows: [{ id: 99, archive_id: params[0], from_user_id: params[1], to_user_id: params[2], to_unit_id: params[3], status: params[6] ?? "Dikirim" }] };
    }
    return { rows: [] };
  });
}

const futureDate = () => new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
const create = (body) => inject(app, {
  method: "POST",
  url: "/api/dispositions",
  headers: { authorization: bearerFor(INSPECTOR) },
  body: { note: "Mohon ditindaklanjuti", deadline: futureDate(), ...body }
});
const inserted = (calls) => calls.filter((call) => /INSERT INTO dispositions/.test(call.sql));
const notified = (calls) => calls.filter((call) => /INSERT INTO notifications/.test(call.sql)).map((call) => Number(call.params[0])).sort();

test.afterEach(() => restoreDb());

test("T11-01: toUserId yang tidak ada ditolak 422", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 12, toUserId: 404 });
  assert.equal(response.status, 422);
  assert.equal(response.json?.message, "Tujuan user tidak valid atau tidak aktif");
  assert.deepEqual(inserted(calls), []);
});

test("T11-01: toUserId nonaktif ditolak 422", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 12, toUserId: 3 });
  assert.equal(response.status, 422);
  assert.equal(response.json?.message, "Tujuan user tidak valid atau tidak aktif");
  assert.deepEqual(inserted(calls), []);
});

test("T11-13: clearance penerima di bawah tingkat arsip ditolak 422", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 11, toUserId: 2 });
  assert.equal(response.status, 422);
  assert.equal(response.json?.message, "Security clearance user tujuan tidak mencukupi");
  assert.deepEqual(inserted(calls), []);
});

test("T11-01: unit tujuan yang tidak ada ditolak 422", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 12, toUnitId: 404 });
  assert.equal(response.status, 422);
  assert.equal(response.json?.message, "Unit tujuan tidak valid");
  assert.deepEqual(inserted(calls), []);
});

test("T11-01: tujuan ganda (user dan unit sekaligus) ditolak 422", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 12, toUserId: 2, toUnitId: 7 });
  assert.equal(response.status, 422);
  assert.deepEqual(inserted(calls), []);
});

test("D4: status dari klien diabaikan; disposisi baru selalu Dikirim", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 12, toUserId: 2, status: "Selesai" });
  assert.equal(response.status, 201, response.text);
  const insert = inserted(calls)[0];
  assert.ok(!insert.params.includes("Selesai"), "status klien tidak boleh disimpan");
  assert.ok(/'Dikirim'/.test(insert.sql) || insert.params.includes("Dikirim"));
  const history = calls.find((call) => /INSERT INTO disposition_history/.test(call.sql));
  assert.ok(!history.params.includes("Selesai"));
});

test("T11-13: notifikasi disposisi unit hanya ke anggota aktif unit dengan clearance cukup (tidak disiarkan)", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 11, toUnitId: 7 });
  assert.equal(response.status, 201, response.text);
  assert.deepEqual(notified(calls), [6], "hanya user 6 (aktif, clearance 3, unit 7)");
});

test("Kontrol: penerima user yang sah menerima 201, capabilities, dan notifikasi hanya untuknya", async () => {
  const calls = mockCreate();
  const response = await create({ archiveId: 12, toUserId: 2 });
  assert.equal(response.status, 201, response.text);
  assert.ok(response.json?.data?.capabilities, "respons menyertakan capabilities");
  assert.equal(inserted(calls).length, 1);
  assert.deepEqual(notified(calls), [2]);
});
