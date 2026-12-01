import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const envModule = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/config/env.js")).href;
const cwd = mkdtempSync(path.join(tmpdir(), "sipadi-env-"));
const hex = () => randomBytes(32).toString("hex");
const ditolak = /DATABASE_SSL_MODE production wajib verify-full/;

function muat(host, mode, extra = {}) {
  const env = {
    PATH: process.env.PATH, NODE_ENV: "production",
    DATABASE_URL: `postgresql://sipadi:${hex()}@${host}:5432/sipadi`, DATABASE_SSL_MODE: mode,
    JWT_SECRET: hex(), MFA_ENCRYPTION_KEY: hex(), RECOVERY_CODE_PEPPER: hex(), BACKUP_ENCRYPTION_KEY: hex(),
    FILE_ENCRYPTION_KEY: hex(), AUDIT_SIGNING_KEY: hex(),
    MFA_ENCRYPTION_KEY_ID: "mfa-v1", BACKUP_ENCRYPTION_KEY_ID: "backup-v1", FILE_ENCRYPTION_KEY_ID: "file-v1",
    METRICS_ENABLED: "false", CLAMAV_REQUIRED: "true", EXPOSE_ERROR_DETAILS: "false",
    FILE_ENCRYPTION_REQUIRED: "true", ALLOW_PLAINTEXT_STORED_FILES: "false",
    SECURITY_STATE_REQUIRED: "true", SECURITY_STATE_REDIS_URL: `redis://:${hex()}@redis.internal:6379`,
    FILE_STORAGE_DRIVER: "s3", FILE_S3_BUCKET: "sipadi-dokumen-uji", FILE_S3_KMS_KEY_ID: "alias/sipadi-uji",
    FILE_STORAGE_VERIFY_BUCKET_CONTROLS: "true", ABAC_ENABLED: "true", CONFIDENTIAL_PASSKEY_REQUIRED: "true",
    FRONTEND_URL: "https://sipadi.uji.go.id", WEBAUTHN_ORIGINS: "https://sipadi.uji.go.id", ...extra
  };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(envModule)}); console.log("DITERIMA");`], { cwd, env, encoding: "utf8" });
  return `${r.stdout}\n${r.stderr}`;
}

test("production menolak disable dan require untuk database di host lain", () => {
  assert.match(muat("db.internal", "disable"), ditolak);
  assert.match(muat("db.internal", "require"), ditolak);
});

test("production menerima verify-full ke host lain dan disable ke localhost", () => {
  assert.doesNotMatch(muat("db.internal", "verify-full"), ditolak);
  assert.doesNotMatch(muat("127.0.0.1", "disable"), ditolak);
});

test("jaringan privat yang dinyatakan eksplisit (Compose) tetap boleh disable", () => {
  assert.doesNotMatch(muat("db", "disable", { DATABASE_PRIVATE_NETWORK: "true" }), ditolak);
  assert.match(muat("db", "disable", { DATABASE_PRIVATE_NETWORK: "false" }), ditolak);
});
