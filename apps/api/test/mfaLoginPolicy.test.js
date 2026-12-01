import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nonPasskeyLoginAllowed } from "../src/services/mfa.js";

const apiDir = fileURLToPath(new URL("..", import.meta.url));
const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

function runModule(script, extraEnv = {}) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: apiDir,
    env: { PATH: process.env.PATH, NODE_ENV: "development", SIPADI_SKIP_DOTENV: "1", ...extraEnv },
    encoding: "utf8",
    timeout: 20000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split("\n").at(-1));
}

test("F-B: peran wajib passkey yang sudah punya passkey tidak boleh login dengan TOTP atau kode pemulihan", () => {
  const roles = ["Admin", "Inspektur", "Sekretaris", "Umpeg"];
  assert.equal(nonPasskeyLoginAllowed({ role: "Admin", passkey_enabled: true }, roles), false);
  assert.equal(nonPasskeyLoginAllowed({ role: "Umpeg", passkey_enabled: true }, roles), false);
});

test("F-B: masa enrolmen dan peran lain tetap boleh memakai TOTP", () => {
  const roles = ["Admin", "Inspektur"];
  assert.equal(nonPasskeyLoginAllowed({ role: "Admin", passkey_enabled: false }, roles), true);
  assert.equal(nonPasskeyLoginAllowed({ role: "Irban Wilayah I", passkey_enabled: true }, roles), true);
  assert.equal(nonPasskeyLoginAllowed({ role: "Admin", passkey_enabled: true }, []), true);
});

test("F-B: kebijakan diperiksa sebelum kode diverifikasi (kode pemulihan tidak terpakai, percobaan tidak dihitung)", () => {
  const src = read("src/services/mfa.js");
  const body = src.slice(src.indexOf("export async function consumeMfaChallenge"));
  const policy = body.indexOf("nonPasskeyLoginAllowed(user)");
  assert.ok(policy > 0, "pemeriksaan kebijakan ada di consumeMfaChallenge");
  assert.ok(policy < body.indexOf("verifyUserSecondFactor(client, user, code)"));
  assert.ok(policy < body.indexOf("attempt_count = attempt_count + 1"));
});

test("F-B: /mfa/verify menjawab 403 untuk passkey_required dan /login memberi tanda passkeyOnly", () => {
  const src = read("src/routes/auth.js");
  assert.match(src, /result\.reason === "passkey_required"[\s\S]{0,400}createHttpError\(403/);
  assert.match(src, /passkeyOnly: !nonPasskeyLoginAllowed\(user\)/);
});

const envScript = `const { env } = await import("./src/config/env.js");
process.stdout.write(JSON.stringify({ windowMs: env.mfaRateLimitWindowMs, perIp: env.mfaRateLimitMaxPerIp, perAccount: env.mfaRateLimitMaxPerAccount }) + "\\n", () => process.exit(0));`;

test("F-C: bawaan pembatas laju MFA tetap ketat (15 menit, 10 gagal per IP, 5 gagal per akun)", () => {
  assert.deepEqual(runModule(envScript), { windowMs: 900000, perIp: 10, perAccount: 5 });
});

test("F-C: nilai dapat diatur lewat env dan dijepit ke rentang aman", () => {
  assert.deepEqual(
    runModule(envScript, { MFA_RATE_LIMIT_WINDOW_MINUTES: "5", MFA_RATE_LIMIT_MAX_PER_IP: "30", MFA_RATE_LIMIT_MAX_PER_ACCOUNT: "8" }),
    { windowMs: 300000, perIp: 30, perAccount: 8 }
  );
  assert.deepEqual(
    runModule(envScript, { MFA_RATE_LIMIT_WINDOW_MINUTES: "9999", MFA_RATE_LIMIT_MAX_PER_IP: "100000", MFA_RATE_LIMIT_MAX_PER_ACCOUNT: "1000" }),
    { windowMs: 3600000, perIp: 1000, perAccount: 50 }
  );
});

const limiterScript = `const { EventEmitter } = await import("node:events");
const { createRateLimiter, mfaAccountKey } = await import("./src/middleware/security.js");
const limiter = createRateLimiter({ scope: "uji-fc", windowMs: 60000, max: 2, skipSuccessfulRequests: true, keyGenerator: async () => "akun-uji", message: "batas" });
function hit(finalStatus) {
  return new Promise((resolve) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.setHeader = () => {};
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = () => { res.emit("finish"); resolve(res.statusCode); };
    limiter({ ip: "203.0.113.9", body: {} }, res, (error) => {
      if (error) return resolve("error:" + error.status);
      res.statusCode = finalStatus;
      res.emit("finish");
      return resolve(finalStatus);
    });
  });
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const results = [];
for (const s of [200, 200, 200, 200, 200, 401, 401, 401]) { results.push(await hit(s)); await tick(); }
const out = { results, userKey: await mfaAccountKey({ user: { id: 7 }, body: {} }), unknownKey: await mfaAccountKey({ body: {} }) };
process.stdout.write(JSON.stringify(out) + "\\n", () => process.exit(0));`;

test("F-C: permintaan sukses tidak dihitung; kegagalan melewati batas dijawab 429; kunci akun dari sesi", () => {
  const out = runModule(limiterScript);
  assert.deepEqual(out.results, [200, 200, 200, 200, 200, 401, 401, 429]);
  assert.equal(out.userKey, "user:7");
  assert.equal(out.unknownKey, "challenge:unknown");
});
