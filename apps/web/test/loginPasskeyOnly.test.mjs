import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../app/login/page.jsx", import.meta.url), "utf8");

test("F-B UI: tanda passkeyOnly dari /login disimpan", () => {
  assert.match(src, /setPasskeyOnly\(Boolean\(result\.passkeyOnly\)\)/);
});

test("F-B UI: kolom kode TOTP/recovery tidak dirender saat passkeyOnly", () => {
  const branch = src.indexOf("mfaChallenge && passkeyOnly ? (");
  const totp = src.indexOf("value={mfaCode}");
  assert.ok(branch > 0 && branch < totp, "cabang passkeyOnly berada sebelum kolom kode");
});

test("F-B UI: kirim formulir saat passkeyOnly menjalankan passkey dan tombol passkey terpisah disembunyikan", () => {
  assert.match(src, /if \(mfaChallenge && passkeyOnly\) return handlePasskey\(\);/);
  assert.match(src, /mfaChallenge && passkeyAvailable && !passkeyOnly \? \(/);
  assert.match(src, /passkeyOnly \? "Masuk dengan Passkey"/);
});
