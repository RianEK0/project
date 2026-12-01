// Uji perilaku login terhadap akun terkunci, dengan basis data tiruan (tanpa server dan tanpa PostgreSQL).
import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import authRoutes from "../src/routes/auth.js";
import { appWith, inject, installDbMock, restoreDb } from "./support/routeHarness.js";

const app = appWith("/api/auth", authRoutes);
const PASSWORD = "Sandi-Uji-Benar-2026!";
const passwordHash = bcrypt.hashSync(PASSWORD, 10);

function userRow({ locked }) {
  return {
    id: 41, name: "Pegawai Uji", username: "pegawai41", email: "pegawai41@contoh.test",
    password_hash: passwordHash, role: "Sub Bag Keuangan", security_clearance: 1, unit_id: 2,
    is_active: true, must_change_password: false, failed_login_count: locked ? 10 : 0,
    login_locked_until: locked ? new Date(Date.now() + 10 * 60 * 1000) : null,
    token_version: 0, mfa_enabled: true, passkey_enabled: false, unit_name: "Keuangan"
  };
}

function mockLogin({ exists = true, locked = false } = {}) {
  return installDbMock((sql) => {
    if (/FROM users u\s+LEFT JOIN organization_units ou ON ou\.id = u\.unit_id\s+WHERE LOWER\(u\.email\)/.test(sql)) {
      return { rows: exists ? [userRow({ locked })] : [] };
    }
    if (/INSERT INTO mfa_challenges/.test(sql)) return { rows: [{ id: 1 }] };
    return { rows: [] };
  });
}

let sequence = 0;
// Identifier berbeda per permintaan agar pembatas laju login (5 per IP+identifier) tidak ikut memengaruhi hasil.
const login = (password) => inject(app, {
  method: "POST",
  url: "/api/auth/login",
  body: { identifier: `pegawai41-${(sequence += 1)}@contoh.test`, password }
});

test.afterEach(() => restoreDb());

// F4: saat akun terkunci, kode lama menjawab 401 untuk sandi salah tetapi 429 "Akun terkunci" untuk sandi
// BENAR. Selama penguncian, penyerang yang terus menebak (mis. dari banyak IP) tetap tahu kapan tebakannya
// benar, sehingga penguncian akun tidak menghentikan tebakan sandi.
test("F4: akun terkunci menjawab sama untuk sandi salah dan sandi benar", async () => {
  mockLogin({ locked: true });
  const wrong = await login("Sandi-Salah-2026!");
  const right = await login(PASSWORD);
  assert.equal(right.status, 429, "akun terkunci tetap ditolak walau sandi benar");
  assert.equal(wrong.status, right.status, "sandi salah dan benar tidak boleh dapat dibedakan selama terkunci");
  assert.equal(wrong.json?.message, right.json?.message);
  assert.equal(right.json?.challengeToken, undefined, "tidak boleh ada tantangan MFA atau sesi");
});

test("F4 (kontrol): akun tidak terkunci, akun tidak ada, dan sandi salah tetap 401 dengan pesan sama", async () => {
  mockLogin({ locked: false });
  const wrong = await login("Sandi-Salah-2026!");
  mockLogin({ exists: false });
  const missing = await login("Sandi-Salah-2026!");
  assert.equal(wrong.status, 401);
  assert.equal(missing.status, 401);
  assert.equal(wrong.json?.message, missing.json?.message);
});

test("F4 (kontrol): akun tidak terkunci dengan sandi benar tetap lanjut ke MFA", async () => {
  mockLogin({ locked: false });
  const right = await login(PASSWORD);
  assert.equal(right.status, 200);
  assert.equal(right.json?.mfaRequired, true);
});
