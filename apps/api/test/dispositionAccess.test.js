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

// F3: membuat disposisi tidak boleh menjadi jalan pintas ke arsip yang tidak boleh dilihat pembuatnya.
// Daftar arsip menyaring clearance dan need-to-know (services/archiveQueries.js), tetapi POST /api/dispositions
// sebelumnya hanya memeriksa bahwa arsip ADA. Judul dan nomor dokumen arsip lalu tampil di daftar dan detail
// disposisi bagi pembuat dan penerimanya.
const ARCHIVES = {
  11: { id: 11, unit_id: 4, created_by: 9, security_level: "Rahasia", title: "Laporan Rahasia", document_number: "R-1" },
  12: { id: 12, unit_id: 4, created_by: 9, security_level: "Biasa", title: "Surat Biasa", document_number: "B-1" }
};

function mockCreate(currentUser) {
  return installDbMock((sql, params) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/FROM archives WHERE id = \$1/.test(sql)) {
      const row = ARCHIVES[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    // Putaran 2 (izin pemilik): penerima kini divalidasi ada dan aktif, jadi mock menyediakan user 2.
    if (/FROM users WHERE id = \$1/.test(sql) && Number(params[0]) === 2) {
      return { rows: [{ id: 2, is_active: true, security_clearance: 1 }] };
    }
    if (/INSERT INTO dispositions/.test(sql)) return { rows: [{ id: 99, archive_id: params[0], status: "Dikirim" }] };
    return { rows: [] };
  });
}

const futureDate = () => new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
const insertedDisposition = (calls) => calls.some((call) => /INSERT INTO dispositions/.test(call.sql));
// Sekretaris: peran global, clearance 1, unit 1 (bukan unit pemilik arsip, bukan pembuat, tanpa pinjaman/grant).
const secretary = { id: 30, role: "Sekretaris", unitId: 1, securityClearance: 1 };

test("F3: arsip Rahasia yang tidak boleh dilihat pembuat ditolak seperti arsip yang tidak ada", async () => {
  const calls = mockCreate(secretary);
  const headers = { authorization: bearerFor(secretary) };
  const body = (archiveId) => ({ archiveId, toUserId: 2, note: "Mohon ditindaklanjuti", deadline: futureDate() });
  const hidden = await inject(app, { method: "POST", url: "/api/dispositions", headers, body: body(11) });
  const missing = await inject(app, { method: "POST", url: "/api/dispositions", headers, body: body(404404) });
  assert.equal(missing.status, 404);
  assert.equal(hidden.status, missing.status, "arsip tersembunyi harus dijawab sama dengan arsip yang tidak ada");
  assert.equal(hidden.json?.message, missing.json?.message);
  assert.equal(insertedDisposition(calls), false, "disposisi tidak boleh dibuat");
});

test("F3 (kontrol): arsip Biasa tetap dapat didisposisikan oleh peran global", async () => {
  const calls = mockCreate(secretary);
  const response = await inject(app, {
    method: "POST",
    url: "/api/dispositions",
    headers: { authorization: bearerFor(secretary) },
    body: { archiveId: 12, toUserId: 2, note: "Mohon ditindaklanjuti", deadline: futureDate() }
  });
  assert.equal(response.status, 201);
  assert.equal(insertedDisposition(calls), true);
});
