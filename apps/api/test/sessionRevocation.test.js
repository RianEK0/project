// Verifikasi (bukan perbaikan): penggantian dan reset sandi mencabut SEMUA sesi lama (lab: T05-26 NOT TESTED).
// Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import authRoutes from "../src/routes/auth.js";
import userRoutes from "../src/routes/users.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const CURRENT = "Sandi-Lama-Kuat-2026";
const NEXT = "Sandi-Baru-Kuat-2027";
const currentHash = bcrypt.hashSync(CURRENT, 10);

test.afterEach(() => restoreDb());

function revokeCalls(calls) {
  return calls.filter((call) => /UPDATE user_sessions\s+SET revoked_at = COALESCE\(revoked_at, NOW\(\)\), revoked_reason = \$2/.test(call.sql));
}

test("T05-26: ganti sandi menaikkan token_version, mencabut semua sesi tanpa pengecualian, lalu menerbitkan sesi baru", async () => {
  const user = { id: 21, role: "Sub Bag Perencanaan", unitId: 2, sessionDbId: 501 };
  const calls = installDbMock((sql) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(user)] };
    if (/SELECT id, password_hash, token_version FROM users WHERE id = \$1 FOR UPDATE/.test(sql)) {
      return { rows: [{ id: 21, password_hash: currentHash, token_version: 0 }] };
    }
    if (/UPDATE users\s+SET password_hash = \$1, must_change_password = FALSE,\s+token_version = token_version \+ 1/.test(sql)) {
      return { rows: [{ token_version: 1 }] };
    }
    if (/^\s*WITH ranked AS/.test(sql)) return { rows: [], rowCount: 0 };
    return { rows: [] };
  });
  const app = appWith("/api/auth", authRoutes);
  const response = await inject(app, {
    method: "PUT",
    url: "/api/auth/change-password",
    headers: { authorization: bearerFor(user) },
    body: { currentPassword: CURRENT, newPassword: NEXT }
  });
  assert.equal(response.status, 200, response.text);

  const revokes = revokeCalls(calls);
  assert.equal(revokes.length, 1, "harus ada satu pencabutan sesi");
  assert.deepEqual(revokes[0].params, [21, "password_changed", null], "semua sesi pengguna, tanpa pengecualian sesi saat ini");

  const bumpIndex = calls.findIndex((call) => /token_version = token_version \+ 1/.test(call.sql));
  const revokeIndex = calls.indexOf(revokes[0]);
  const newSessionIndex = calls.findIndex((call) => /INSERT INTO user_sessions/.test(call.sql));
  assert.ok(bumpIndex >= 0 && bumpIndex < revokeIndex, "token_version dinaikkan sebelum pencabutan");
  assert.ok(newSessionIndex > revokeIndex, "sesi baru diterbitkan SESUDAH sesi lama dicabut");
  assert.ok(String(response.headers["set-cookie"] || "").includes("HttpOnly"), "cookie sesi baru diterbitkan");
});

test("T05-26: token lama dengan versi token sebelum penggantian sandi ditolak 401", async () => {
  const user = { id: 21, role: "Sub Bag Perencanaan", unitId: 2 };
  installDbMock((sql) => {
    // Sesi tidak dicabut (skenario terburuk), tetapi token_version akun sudah naik menjadi 1.
    if (isAuthenticateQuery(sql)) return { rows: [{ ...sessionUserRow(user), token_version: 1, session_token_version: 1 }] };
    return { rows: [] };
  });
  const app = appWith("/api/auth", authRoutes);
  const response = await inject(app, { url: "/api/auth/me", headers: { authorization: bearerFor(user) } });
  assert.equal(response.status, 401);
});

test("T05-26: reset sandi oleh admin mencabut semua sesi pengguna target", async () => {
  const admin = { id: 1, role: "Admin", unitId: null };
  const calls = installDbMock((sql, params) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(admin)] };
    if (/SELECT id, name, role, password_hash FROM users WHERE id = \$1 FOR UPDATE/.test(sql)) {
      return { rows: [{ id: 33, name: "Target", role: "Sub Bag Keuangan", password_hash: bcrypt.hashSync("Sandi-Target-Lama-1", 10) }] };
    }
    if (/SELECT password_hash FROM users WHERE id = \$1/.test(sql) && Number(params[0]) === 1) {
      return { rows: [{ password_hash: currentHash }] };
    }
    return { rows: [] };
  });
  const app = appWith("/api/users", userRoutes);
  const response = await inject(app, {
    method: "POST",
    url: "/api/users/33/reset-password",
    headers: { authorization: bearerFor(admin) },
    body: { currentPassword: CURRENT, newPassword: NEXT }
  });
  assert.equal(response.status, 200, response.text);
  const revokes = revokeCalls(calls);
  assert.equal(revokes.length, 1);
  assert.deepEqual(revokes[0].params, [33, "admin_password_reset", null]);
  assert.ok(calls.some((call) => /must_change_password = TRUE,\s+token_version = token_version \+ 1/.test(call.sql)));
});
