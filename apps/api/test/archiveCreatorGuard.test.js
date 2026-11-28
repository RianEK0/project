// C5: penjaga pembuat arsip (archive:create) sebelum upload dan parser pada rute pembuatan dan impor arsip.
// Catatan: di V2 semua 11 peran yang sah boleh archive:create, jadi penjaga ini adalah pertahanan berlapis dan
// paritas dengan lab. Akun yang ditolak di sini memakai peran di luar daftar V2 (mis. data peran rusak atau usang).
// Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import archiveRoutes from "../src/routes/archives.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/archives", archiveRoutes);

function mockFor(currentUser) {
  return installDbMock((sql) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    return { rows: [] };
  });
}

const documentNumberLookups = (calls) => calls.filter((call) => /document_number = ANY/.test(call.sql));
const outsider = { id: 80, role: "Tamu", unitId: 3 };
const creator = { id: 81, role: "Irban Wilayah I", unitId: 3 };

test.afterEach(() => restoreDb());

for (const path of ["/api/archives/import-preview", "/api/archives/import-spreadsheet", "/api/archives/import-csv", "/api/archives"]) {
  test(`C5: tanpa hak archive:create ditolak 403 sebelum upload dan parser (${path})`, async () => {
    const calls = mockFor(outsider);
    const response = await inject(app, { method: "POST", url: path, headers: { authorization: bearerFor(outsider) } });
    assert.equal(response.status, 403, response.text);
    assert.deepEqual(documentNumberLookups(calls), [], "findExistingDocumentNumbers tidak boleh terpanggil");
    assert.equal(response.json?.details?.securityLevel, undefined);
  });
}

test("C5 (kontrol): pembuat sah lolos penjaga (tanpa berkas dijawab 422 oleh validasi berkas, bukan 403)", async () => {
  mockFor(creator);
  const response = await inject(app, { method: "POST", url: "/api/archives/import-preview", headers: { authorization: bearerFor(creator) } });
  assert.equal(response.status, 422, response.text);
  assert.equal(response.json?.message, "File impor wajib diunggah");
});
