// Uji otorisasi rute disposisi dengan basis data tiruan (tanpa server dan tanpa PostgreSQL).
import test from "node:test";
import assert from "node:assert/strict";
import dispositionRoutes from "../src/routes/dispositions.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/dispositions", dispositionRoutes);

// Disposisi 7 ditujukan ke PENGGUNA (to_unit_id NULL), bukan ke unit.
const DISPOSITIONS = {
  7: { id: 7, archive_id: 11, from_user_id: 1, to_user_id: 2, to_unit_id: null, note: "rahasia kerja", status: "Dikirim" },
  8: { id: 8, archive_id: 12, from_user_id: 1, to_user_id: null, to_unit_id: 5, note: "untuk unit 5", status: "Dikirim" }
};

function mockFor(currentUser) {
  return installDbMock((sql, params) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/FROM dispositions d WHERE d\.id = \$1/.test(sql)) {
      const row = DISPOSITIONS[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    if (/^\s*UPDATE dispositions/.test(sql)) return { rows: [{ ...DISPOSITIONS[Number(params[1])], status: params[0] }] };
    return { rows: [] };
  });
}

const mutatingSql = (calls) => calls.filter((call) => /^\s*(UPDATE dispositions|INSERT INTO disposition_history|DELETE FROM dispositions)/.test(call.sql));

test.afterEach(() => restoreDb());

// Pegawai unit (bukan peran global) yang akunnya tidak punya unit (users.unit_id boleh NULL; skema memakai
// ON DELETE SET NULL dan unitId opsional saat akun dibuat). Sebelumnya `to_unit_id === user.unitId`
// bernilai null === null sehingga disposisi milik pengguna lain dianggap terlihat.
const unitlessStaff = { id: 50, role: "Irban Wilayah I", unitId: null };

test("F1: pegawai tanpa unit tidak dapat membaca disposisi yang ditujukan ke pengguna lain", async () => {
  mockFor(unitlessStaff);
  const response = await inject(app, { url: "/api/dispositions/7", headers: { authorization: bearerFor(unitlessStaff) } });
  assert.notEqual(response.status, 200, "disposisi milik pengguna lain tidak boleh dikembalikan");
  assert.ok([403, 404].includes(response.status), `status tak terduga ${response.status}`);
  assert.equal(response.json?.data, undefined);
});

test("F1: pegawai tanpa unit tidak dapat mengubah status disposisi yang ditujukan ke pengguna lain", async () => {
  const calls = mockFor(unitlessStaff);
  const response = await inject(app, {
    method: "PATCH",
    url: "/api/dispositions/7/status",
    headers: { authorization: bearerFor(unitlessStaff) },
    body: { status: "Selesai", note: "ditutup" }
  });
  assert.ok([403, 404].includes(response.status), `status tak terduga ${response.status}`);
  assert.deepEqual(mutatingSql(calls), [], "tidak boleh ada UPDATE/INSERT pada disposisi");
});

test("F1 (kontrol): penerima yang sah dan anggota unit tujuan tetap dapat membaca", async () => {
  const recipient = { id: 2, role: "Irban Wilayah II", unitId: 3 };
  mockFor(recipient);
  const own = await inject(app, { url: "/api/dispositions/7", headers: { authorization: bearerFor(recipient) } });
  assert.equal(own.status, 200);

  const unitMember = { id: 60, role: "Sub Bag Keuangan", unitId: 5 };
  mockFor(unitMember);
  const unit = await inject(app, { url: "/api/dispositions/8", headers: { authorization: bearerFor(unitMember) } });
  assert.equal(unit.status, 200);
});

// F2: pengguna yang tidak berhak harus mendapat respons yang SAMA dengan ID yang tidak ada (baca, ubah status,
// hapus). Sebelumnya disposisi yang ada dijawab 403 "berada di luar akses Anda" sedangkan ID yang tidak ada
// dijawab 404, sehingga keberadaan setiap ID dapat dienumerasi.
const otherUnitStaff = { id: 70, role: "Irban Wilayah III", unitId: 3 };

for (const [label, request] of [
  ["baca", (id) => ({ url: `/api/dispositions/${id}` })],
  ["ubah status", (id) => ({ method: "PATCH", url: `/api/dispositions/${id}/status`, body: { status: "Dibaca", note: "" } })],
  ["hapus", (id) => ({ method: "DELETE", url: `/api/dispositions/${id}` })]
]) {
  test(`F2: ${label} disposisi unit lain dijawab sama dengan ID yang tidak ada`, async () => {
    const calls = mockFor(otherUnitStaff);
    const headers = { authorization: bearerFor(otherUnitStaff) };
    const forbidden = await inject(app, { ...request(8), headers });
    const missing = await inject(app, { ...request(999), headers });
    assert.equal(missing.status, 404);
    assert.equal(forbidden.status, missing.status, "status harus sama dengan ID yang tidak ada");
    assert.equal(forbidden.json?.message, missing.json?.message, "pesan harus sama dengan ID yang tidak ada");
    assert.deepEqual(mutatingSql(calls), [], "tidak boleh ada perubahan data");
  });
}
