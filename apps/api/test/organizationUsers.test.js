// C2 (O1): daftar pengguna organisasi tidak membuka username dan email seluruh akun kepada semua peran.
// Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import organizationRoutes from "../src/routes/organization.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/organization", organizationRoutes);
const ROWS = [
  { id: 2, name: "Pegawai A", username: "pegawaia", email: "a@contoh.test", role: "Irban Wilayah I", unit_id: 3, unit_name: "Irban I" },
  { id: 3, name: "Pegawai B", username: "pegawaib", email: "b@contoh.test", role: "Sub Bag Keuangan", unit_id: 5, unit_name: "Keuangan" }
];

function mockUsers(currentUser) {
  return installDbMock((sql) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/FROM users u/.test(sql)) return { rows: ROWS.map((row) => ({ ...row })) };
    return { rows: [] };
  });
}

test.afterEach(() => restoreDb());

test("C2: peran unit tidak menerima username maupun email pengguna lain", async () => {
  const staff = { id: 50, role: "Irban Wilayah II", unitId: 4 };
  mockUsers(staff);
  const response = await inject(app, { url: "/api/organization/users", headers: { authorization: bearerFor(staff) } });
  assert.equal(response.status, 200);
  for (const row of response.json.data) {
    assert.equal(row.username, undefined, "username tidak boleh dikirim");
    assert.equal(row.email, undefined, "email tidak boleh dikirim ke peran unit");
    assert.ok(row.name && row.role && "unit_id" in row, "nama, peran, dan unit tetap ada");
  }
});

test("C2 (kontrol): peran pembuat disposisi tetap menerima email (dipakai halaman Organisasi), tanpa username", async () => {
  const secretary = { id: 30, role: "Sekretaris", unitId: 1 };
  mockUsers(secretary);
  const response = await inject(app, { url: "/api/organization/users", headers: { authorization: bearerFor(secretary) } });
  assert.equal(response.status, 200);
  assert.equal(response.json.data[0].email, "a@contoh.test");
  assert.equal(response.json.data[0].username, undefined);
});
