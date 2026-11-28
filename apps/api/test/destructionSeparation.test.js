// C3 (D5): pemisahan tugas pada pemusnahan arsip; pengusul tidak boleh memverifikasi (menyetujui) usulannya sendiri.
// Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import disposalRoutes from "../src/routes/disposals.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/disposals", disposalRoutes);
const ARCHIVE = { id: 15, unit_id: 3, created_by: 9, security_level: "Biasa", title: "Arsip Inaktif", document_number: "I-1", lifecycle_status: "Usulan Pemusnahan" };
const PROPOSER_ID = 60;

function mockDestruction(currentUser) {
  return installDbMock((sql) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/SELECT \* FROM archives WHERE id = \$1/.test(sql)) return { rows: [ARCHIVE] };
    if (/lifecycle_status = 'Usulan Pemusnahan'/.test(sql) && /^\s*SELECT/.test(sql)) return { rows: [ARCHIVE] };
    if (/FROM archive_lifecycle_logs/.test(sql) && /Usulan Pemusnahan/.test(sql)) return { rows: [{ officer_id: PROPOSER_ID }] };
    return { rows: [] };
  });
}

const verify = (user) => inject(app, {
  method: "POST",
  url: "/api/disposals/15/verify-destruction",
  headers: { authorization: bearerFor(user) },
  body: { isApproved: true, notes: "Diverifikasi" }
});
const lifecycleUpdates = (calls) => calls.filter((call) => /UPDATE archives SET lifecycle_status = 'Verifikasi Pemusnahan'/.test(call.sql));

test.afterEach(() => restoreDb());

test("C3: pengusul pemusnahan tidak dapat memverifikasi usulannya sendiri", async () => {
  const proposer = { id: PROPOSER_ID, role: "Irban Wilayah I", unitId: 3 };
  const calls = mockDestruction(proposer);
  const response = await verify(proposer);
  assert.equal(response.status, 403);
  assert.deepEqual(lifecycleUpdates(calls), [], "status pemusnahan tidak boleh maju");
});

test("C3 (kontrol): pegawai lain di unit yang sama tetap dapat memverifikasi", async () => {
  const colleague = { id: 61, role: "Irban Wilayah I", unitId: 3 };
  const calls = mockDestruction(colleague);
  const response = await verify(colleague);
  assert.equal(response.status, 200, response.text);
  assert.equal(lifecycleUpdates(calls).length, 1);
});
