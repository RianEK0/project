// Alur kerja disposisi (D3, D4): pembatalan menggantikan hapus permanen, transisi status yang sah, dan hak
// lihat arsip lewat penugasan. Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import dispositionRoutes from "../src/routes/dispositions.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/dispositions", dispositionRoutes);

const ARCHIVES = {
  11: { id: 11, unit_id: 4, created_by: 9, security_level: "Rahasia", title: "Laporan Rahasia", document_number: "R-1" },
  12: { id: 12, unit_id: 4, created_by: 9, security_level: "Biasa", title: "Surat Biasa", document_number: "B-1" }
};

function dispositionFixtures() {
  return {
    21: { id: 21, archive_id: 12, from_user_id: 30, to_user_id: 2, to_unit_id: null, note: "tindak lanjut", status: "Dikirim" },
    22: { id: 22, archive_id: 12, from_user_id: 30, to_user_id: 2, to_unit_id: null, note: "selesai", status: "Selesai" },
    23: { id: 23, archive_id: 11, from_user_id: 1, to_user_id: 2, to_unit_id: null, note: "rahasia", status: "Dikirim" },
    24: { id: 24, archive_id: 11, from_user_id: 1, to_user_id: 5, to_unit_id: null, note: "dibatalkan", status: "Dibatalkan" },
    25: { id: 25, archive_id: 11, from_user_id: 1, to_user_id: 5, to_unit_id: null, note: "aktif", status: "Diproses" }
  };
}

const ADMIN = { id: 1, role: "Admin", unitId: null, securityClearance: 3 };
const RECIPIENT = { id: 2, role: "Irban Wilayah II", unitId: 3, securityClearance: 1 };
const SECRETARY = { id: 30, role: "Sekretaris", unitId: 1, securityClearance: 1 };
const SECRETARY_OTHER = { id: 31, role: "Sekretaris", unitId: 1, securityClearance: 1 };
const CLEARED_RECIPIENT = { id: 5, role: "Irban Wilayah IV", unitId: 9, securityClearance: 3 };

function mockWorkflow(currentUser, { conflict = false } = {}) {
  const dispositions = dispositionFixtures();
  return installDbMock((sql, params) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/FROM dispositions d WHERE d\.id = \$1/.test(sql)) {
      const row = dispositions[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    if (/WHERE d\.id = \$1/.test(sql)) {
      const row = dispositions[Number(params[0])];
      return { rows: row ? [{ ...row, archive_title: ARCHIVES[row.archive_id].title }] : [] };
    }
    if (/FROM archives WHERE id = \$1/.test(sql)) {
      const row = ARCHIVES[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    if (/^\s*UPDATE dispositions/.test(sql)) {
      if (conflict) return { rows: [] };
      const id = Number(params.find((value) => dispositions[Number(value)]));
      const status = /'Dibatalkan'/.test(sql) ? "Dibatalkan" : params[0];
      return { rows: [{ ...dispositions[id], status }] };
    }
    return { rows: [] };
  });
}

const sqlMatching = (calls, pattern) => calls.filter((call) => pattern.test(call.sql));
const auditActions = (calls) => sqlMatching(calls, /INSERT INTO audit_logs/).map((call) => ({ action: call.params[1], metadata: call.params[4] }));
const deleteStatements = (calls) => sqlMatching(calls, /DELETE FROM (dispositions|disposition_history)/);

test.afterEach(() => restoreDb());

test("D3: DELETE membatalkan (UPDATE Dibatalkan + riwayat + audit CANCEL), bukan menghapus baris", async () => {
  const calls = mockWorkflow(SECRETARY);
  const response = await inject(app, {
    method: "DELETE",
    url: "/api/dispositions/21",
    headers: { authorization: bearerFor(SECRETARY) },
    body: { reason: "Salah tujuan" }
  });
  assert.equal(response.status, 204, response.text);
  assert.deepEqual(deleteStatements(calls), [], "tidak boleh ada DELETE FROM");
  const update = sqlMatching(calls, /^\s*UPDATE dispositions/);
  assert.equal(update.length, 1);
  assert.match(update[0].sql, /'Dibatalkan'/);
  assert.match(update[0].sql, /AND status = \$\d/, "UPDATE harus bersyarat pada status yang terbaca");
  const history = sqlMatching(calls, /INSERT INTO disposition_history/);
  assert.equal(history.length, 1);
  assert.ok(history[0].params.includes("Disposisi dibatalkan. Alasan: Salah tujuan"));
  assert.deepEqual(auditActions(calls).map((item) => item.action), ["CANCEL"]);
  assert.deepEqual(auditActions(calls)[0].metadata, { reason: "Salah tujuan" });
});

test("D3: DELETE tanpa body (klien web lama) tetap membatalkan dengan catatan bawaan", async () => {
  const calls = mockWorkflow(SECRETARY);
  const response = await inject(app, { method: "DELETE", url: "/api/dispositions/21", headers: { authorization: bearerFor(SECRETARY) } });
  assert.equal(response.status, 204, response.text);
  assert.deepEqual(deleteStatements(calls), []);
  assert.ok(sqlMatching(calls, /INSERT INTO disposition_history/)[0].params.includes("Disposisi dibatalkan."));
});

test("D3: perubahan status bersamaan saat pembatalan dijawab 409 tanpa riwayat atau audit", async () => {
  const calls = mockWorkflow(SECRETARY, { conflict: true });
  const response = await inject(app, { method: "DELETE", url: "/api/dispositions/21", headers: { authorization: bearerFor(SECRETARY) } });
  assert.equal(response.status, 409);
  assert.deepEqual(sqlMatching(calls, /INSERT INTO disposition_history/), []);
  assert.deepEqual(auditActions(calls), []);
});

test("D3: penerima (bukan pembuat atau pimpinan) tidak dapat membatalkan; disposisi Selesai tidak dapat dibatalkan", async () => {
  let calls = mockWorkflow(RECIPIENT);
  const byRecipient = await inject(app, { method: "DELETE", url: "/api/dispositions/21", headers: { authorization: bearerFor(RECIPIENT) } });
  assert.equal(byRecipient.status, 403);
  assert.deepEqual(sqlMatching(calls, /^\s*(UPDATE dispositions|INSERT INTO disposition_history|DELETE FROM)/), []);

  calls = mockWorkflow(SECRETARY);
  const finished = await inject(app, { method: "DELETE", url: "/api/dispositions/22", headers: { authorization: bearerFor(SECRETARY) } });
  assert.equal(finished.status, 403);
  assert.deepEqual(sqlMatching(calls, /^\s*(UPDATE dispositions|DELETE FROM)/), []);
});

test("D4: PATCH ke Dibatalkan ditolak (pembatalan hanya lewat DELETE)", async () => {
  const calls = mockWorkflow(RECIPIENT);
  const response = await inject(app, {
    method: "PATCH",
    url: "/api/dispositions/21/status",
    headers: { authorization: bearerFor(RECIPIENT) },
    body: { status: "Dibatalkan" }
  });
  assert.ok([403, 422].includes(response.status), `status tak terduga ${response.status}`);
  assert.deepEqual(sqlMatching(calls, /^\s*UPDATE dispositions/), []);
});

test("D4: transisi mundur (Selesai ke Diproses) dijawab 403", async () => {
  const calls = mockWorkflow(RECIPIENT);
  const response = await inject(app, {
    method: "PATCH",
    url: "/api/dispositions/22/status",
    headers: { authorization: bearerFor(RECIPIENT) },
    body: { status: "Diproses" }
  });
  assert.equal(response.status, 403);
  assert.equal(response.json?.message, "Anda tidak dapat melakukan transisi status tersebut");
  assert.deepEqual(sqlMatching(calls, /^\s*UPDATE dispositions/), []);
});

test("D4: peran global yang bukan pihak (Sekretaris lain) dapat membaca tetapi tidak dapat mengubah status", async () => {
  const calls = mockWorkflow(SECRETARY_OTHER);
  const read = await inject(app, { url: "/api/dispositions/21", headers: { authorization: bearerFor(SECRETARY_OTHER) } });
  assert.equal(read.status, 200);
  const patch = await inject(app, {
    method: "PATCH",
    url: "/api/dispositions/21/status",
    headers: { authorization: bearerFor(SECRETARY_OTHER) },
    body: { status: "Selesai" }
  });
  assert.equal(patch.status, 403);
  assert.deepEqual(sqlMatching(calls, /^\s*UPDATE dispositions/), []);
});

test("D4 (kontrol): penerima maju Dikirim ke Dibaca dalam transaksi, riwayat, audit UPDATE_STATUS, dan capabilities", async () => {
  const calls = mockWorkflow(RECIPIENT);
  const response = await inject(app, {
    method: "PATCH",
    url: "/api/dispositions/21/status",
    headers: { authorization: bearerFor(RECIPIENT) },
    body: { status: "Dibaca", note: "sudah dibaca" }
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json?.data?.status, "Dibaca");
  assert.deepEqual(response.json?.data?.capabilities, { can_update_status: true, can_cancel: false, allowed_statuses: ["Diproses"] });
  const update = sqlMatching(calls, /^\s*UPDATE dispositions/);
  assert.match(update[0].sql, /AND status = \$\d/);
  assert.ok(sqlMatching(calls, /^BEGIN$/).length >= 1, "harus dalam transaksi");
  assert.equal(sqlMatching(calls, /INSERT INTO disposition_history/).length, 1);
  assert.deepEqual(auditActions(calls).map((item) => item.action), ["UPDATE_STATUS"]);
});

test("D4: status berubah bersamaan saat PATCH dijawab 409", async () => {
  mockWorkflow(RECIPIENT, { conflict: true });
  const response = await inject(app, {
    method: "PATCH",
    url: "/api/dispositions/21/status",
    headers: { authorization: bearerFor(RECIPIENT) },
    body: { status: "Dibaca" }
  });
  assert.equal(response.status, 409);
  assert.equal(response.json?.message, "Status disposisi berubah; muat ulang data");
});

test("Penugasan: penerima tanpa clearance cukup tidak dapat membuka disposisi arsip Rahasia (404)", async () => {
  mockWorkflow(RECIPIENT);
  const response = await inject(app, { url: "/api/dispositions/23", headers: { authorization: bearerFor(RECIPIENT) } });
  assert.equal(response.status, 404);
  assert.equal(response.json?.message, "Disposisi tidak ditemukan");
});

test("Penugasan: disposisi Dibatalkan tidak lagi memberi hak lihat arsip; disposisi aktif tetap memberi", async () => {
  mockWorkflow(CLEARED_RECIPIENT);
  const cancelled = await inject(app, { url: "/api/dispositions/24", headers: { authorization: bearerFor(CLEARED_RECIPIENT) } });
  assert.equal(cancelled.status, 404);
  const active = await inject(app, { url: "/api/dispositions/25", headers: { authorization: bearerFor(CLEARED_RECIPIENT) } });
  assert.equal(active.status, 200);
  assert.ok(active.json?.data?.capabilities, "detail menyertakan capabilities");
});

test("Daftar: pegawai tanpa unit tidak mendapat klausa unit; daftar menyertakan capabilities", async () => {
  const unitless = { id: 50, role: "Irban Wilayah I", unitId: null };
  const calls = installDbMock((sql) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(unitless)] };
    if (/COUNT\(\*\)::int AS total/.test(sql)) return { rows: [{ total: 1 }] };
    if (/ORDER BY d\.created_at DESC/.test(sql)) {
      return { rows: [{ id: 26, archive_id: 12, from_user_id: 1, to_user_id: 50, to_unit_id: null, status: "Dikirim" }] };
    }
    return { rows: [] };
  });
  const response = await inject(app, { url: "/api/dispositions", headers: { authorization: bearerFor(unitless) } });
  assert.equal(response.status, 200);
  const listSql = sqlMatching(calls, /ORDER BY d\.created_at DESC/)[0];
  // Putaran 3 (izin pemilik): asersi dipersempit ke klausa SCOPE daftar (dispositionAccessWhere). Klausa arsip R2
  // dari lab memakai unit NULL yang aman (`= NULL` tidak pernah benar), jadi pemeriksaan NULL tidak lagi berlaku
  // untuk seluruh query.
  assert.ok(listSql.sql.includes("(d.from_user_id = $1 OR d.to_user_id = $1)"), "scope tanpa klausa unit bila unitId NULL");
  assert.doesNotMatch(listSql.sql, /d\.to_user_id = \$1 OR d\.to_unit_id/, "scope tidak boleh memuat klausa unit bila unitId NULL");
  assert.equal(listSql.params[0], 50, "parameter scope pertama adalah id pengguna, bukan unit NULL");
  assert.deepEqual(response.json.data[0].capabilities, { can_update_status: true, can_cancel: false, allowed_statuses: ["Dibaca", "Diproses"] });
});
