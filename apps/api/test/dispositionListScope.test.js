// R2: daftar disposisi memeriksa clearance dan need-to-know pembaca atas arsip (query data DAN query hitung).
// Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import dispositionRoutes from "../src/routes/dispositions.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/dispositions", dispositionRoutes);
const ROW = { id: 31, archive_id: 12, from_user_id: 1, to_user_id: 30, to_unit_id: null, status: "Dikirim", archive_title: "Surat Biasa" };

function mockList(currentUser) {
  return installDbMock((sql) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/COUNT\(\*\)::int AS total/.test(sql)) return { rows: [{ total: 1 }] };
    if (/ORDER BY d\.created_at DESC/.test(sql)) return { rows: [ROW] };
    return { rows: [] };
  });
}

const listCalls = (calls) => ({
  count: calls.find((call) => /COUNT\(\*\)::int AS total/.test(call.sql)),
  data: calls.find((call) => /ORDER BY d\.created_at DESC/.test(call.sql))
});

// Mengembalikan nomor parameter ($N) clearance pada klausa arsip, lalu memeriksa lima nilai berurutan.
function assertArchiveScope(call, expected) {
  assert.match(call.sql, /JOIN archives a ON a\.id = d\.archive_id/, "query harus JOIN archives");
  const clearance = /CASE a\.security_level WHEN 'Biasa' THEN 1 WHEN 'Terbatas' THEN 2 ELSE 3 END <= \$(\d+)/.exec(call.sql);
  assert.ok(clearance, "klausa clearance tidak ditemukan");
  const start = Number(clearance[1]) - 1;
  assert.deepEqual(call.params.slice(start, start + 5), expected, "urutan: clearance, user, unit, global, passkey");
  for (const fragment of ["< 3 OR $", "a.created_by = $", "a.unit_id = $", "archive_loans al", "archive_access_grants ag", "d.status <> 'Dibatalkan'"]) {
    assert.ok(call.sql.includes(fragment), `klausa need-to-know tidak memuat ${fragment}`);
  }
}

test.afterEach(() => restoreDb());

test("R2: peran global berclearance 1 mendapat klausa clearance dan need-to-know pada query data dan hitung", async () => {
  const secretary = { id: 30, role: "Sekretaris", unitId: 1, securityClearance: 1 };
  const calls = mockList(secretary);
  const response = await inject(app, { url: "/api/dispositions?status=Dikirim&search=surat", headers: { authorization: bearerFor(secretary) } });
  assert.equal(response.status, 200, response.text);
  const { count, data } = listCalls(calls);
  // passkey: CONFIDENTIAL_PASSKEY_REQUIRED bawaan true dan sesi uji tanpa webauthn -> false.
  assertArchiveScope(count, [1, 30, 1, true, false]);
  assertArchiveScope(data, [1, 30, 1, true, false]);
  const limitIndex = Number(/LIMIT \$(\d+) OFFSET \$(\d+)/.exec(data.sql)[1]);
  assert.equal(data.params.length, limitIndex + 1, "LIMIT/OFFSET memakai indeks terbaru");
});

test("R2: pegawai tanpa unit mendapat unit NULL pada klausa arsip dan flag global false", async () => {
  const unitless = { id: 50, role: "Irban Wilayah I", unitId: null, securityClearance: 2 };
  const calls = mockList(unitless);
  const response = await inject(app, { url: "/api/dispositions", headers: { authorization: bearerFor(unitless) } });
  assert.equal(response.status, 200);
  const { count, data } = listCalls(calls);
  assertArchiveScope(count, [2, 50, null, false, false]);
  assertArchiveScope(data, [2, 50, null, false, false]);
});

test("R2 (kontrol): pembaca sah tetap mendapat hasil dan meta.total dari query hitung", async () => {
  const recipient = { id: 30, role: "Sekretaris", unitId: 1, securityClearance: 3 };
  mockList(recipient);
  const response = await inject(app, { url: "/api/dispositions", headers: { authorization: bearerFor(recipient) } });
  assert.equal(response.status, 200);
  assert.equal(response.json.data.length, 1);
  assert.equal(response.json.meta.total, 1);
  assert.equal(response.json.data[0].archive_title, "Surat Biasa");
});
