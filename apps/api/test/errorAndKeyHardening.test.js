import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const apiDirectory = fileURLToPath(new URL("..", import.meta.url));
const aesKey = (byte) => Buffer.alloc(32, byte).toString("base64");
const hexKey = (byte) => Buffer.alloc(32, byte).toString("hex");

function developmentEnvironment(overrides = {}) {
  const base = { ...process.env, NODE_ENV: "development", SIPADI_SKIP_DOTENV: "1" };
  for (const name of [
    "MFA_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY", "FILE_ENCRYPTION_KEY",
    "ALLOW_PLAINTEXT_STORED_FILES", "ALLOW_PLAINTEXT_BACKUP_RESTORE", "EXPOSE_ERROR_DETAILS",
    "MFA_ENCRYPTION_KEY_FILE", "BACKUP_ENCRYPTION_KEY_FILE", "FILE_ENCRYPTION_KEY_FILE"
  ]) delete base[name];
  return { ...base, ...overrides };
}

function productionEnvironment(overrides = {}) {
  return {
    ...process.env,
    NODE_ENV: "production",
    SIPADI_SKIP_DOTENV: "1",
    DATABASE_URL: `postgresql://sipadi:${"p".repeat(48)}@db.internal:5432/sipadi`,
    DATABASE_SSL_MODE: "verify-full",
    JWT_SECRET: "j".repeat(48),
    MFA_ENCRYPTION_KEY: aesKey(11),
    RECOVERY_CODE_PEPPER: "r".repeat(48),
    BACKUP_ENCRYPTION_KEY: aesKey(12),
    FILE_ENCRYPTION_KEY: aesKey(13),
    FILE_ENCRYPTION_REQUIRED: "true",
    ALLOW_PLAINTEXT_STORED_FILES: "false",
    AUDIT_SIGNING_KEY: "a".repeat(48),
    AUDIT_SIGNING_KEY_ID: "audit-v2",
    AUDIT_PREVIOUS_SIGNING_KEYS: "",
    METRICS_ENABLED: "false",
    FRONTEND_URL: "https://sipadi.example.go.id",
    WEBAUTHN_ORIGINS: "https://sipadi.example.go.id",
    WEBAUTHN_RP_ID: "sipadi.example.go.id",
    SECURITY_STATE_REQUIRED: "true",
    SECURITY_STATE_REDIS_URL: `redis://:${"s".repeat(48)}@redis.internal:6379/0`,
    FILE_STORAGE_DRIVER: "s3",
    FILE_S3_BUCKET: "sipadi-production-files",
    FILE_S3_REGION: "ap-southeast-1",
    FILE_S3_KMS_KEY_ID: "arn:aws:kms:ap-southeast-1:123456789012:key/11111111-2222-3333-4444-555555555555",
    FILE_STORAGE_VERIFY_BUCKET_CONTROLS: "true",
    ...overrides
  };
}

function runModule(script, environment) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: apiDirectory,
    env: environment,
    encoding: "utf8"
  });
}

const printFlags = `import("./src/config/env.js")
  .then(({ env }) => {
    console.log(JSON.stringify({
      plainFiles: env.allowPlaintextStoredFiles,
      plainBackup: env.allowPlaintextBackupRestore,
      exposeErrorDetails: env.exposeErrorDetails
    }));
    process.exit(0);
  })
  .catch((error) => { console.error(error.message); process.exit(2); });`;

function flagsFor(environment) {
  const result = runModule(printFlags, environment);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split("\n").at(-1));
}

test("kunci enkripsi tidak valid menggagalkan start di mode non-production tanpa mencetak nilainya", () => {
  for (const name of ["MFA_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY", "FILE_ENCRYPTION_KEY"]) {
    const invalid = "g".repeat(64); // 64 karakter tetapi bukan heksadesimal, dan bukan base64 32 byte
    const result = runModule(printFlags, developmentEnvironment({ [name]: invalid }));
    assert.equal(result.status, 2, name);
    assert.match(result.stderr, new RegExp(`${name} tidak valid`));
    assert.ok(!result.stderr.includes(invalid), "nilai kunci tidak boleh tercetak");
    assert.ok(!result.stdout.includes(invalid));
  }
});

test("kunci yang valid (hex 64 atau base64 32 byte) dan konfigurasi tanpa kunci tetap bisa start", () => {
  const configured = flagsFor(developmentEnvironment({
    MFA_ENCRYPTION_KEY: hexKey(1),
    BACKUP_ENCRYPTION_KEY: aesKey(2),
    FILE_ENCRYPTION_KEY: hexKey(3)
  }));
  assert.equal(typeof configured.plainFiles, "boolean");
  flagsFor(developmentEnvironment());
});

test("tanpa kunci: perilaku pengembangan lama dipertahankan (plaintext diizinkan)", () => {
  assert.deepEqual(flagsFor(developmentEnvironment()), {
    plainFiles: true,
    plainBackup: true,
    exposeErrorDetails: false
  });
});

test("dengan kunci: penyimpanan berkas dan backup plaintext ditolak secara bawaan", () => {
  const withFileKey = flagsFor(developmentEnvironment({ FILE_ENCRYPTION_KEY: aesKey(3) }));
  assert.equal(withFileKey.plainFiles, false);
  assert.equal(withFileKey.plainBackup, true, "kunci berkas tidak boleh mengubah kebijakan backup");
  const withBackupKey = flagsFor(developmentEnvironment({ BACKUP_ENCRYPTION_KEY: aesKey(2) }));
  assert.equal(withBackupKey.plainBackup, false);
  assert.equal(withBackupKey.plainFiles, true, "kunci backup tidak boleh mengubah kebijakan berkas");
});

test("mode plaintext lama tetap tersedia hanya bila diminta eksplisit (migrasi berkas lama)", () => {
  const flags = flagsFor(developmentEnvironment({
    FILE_ENCRYPTION_KEY: aesKey(3),
    BACKUP_ENCRYPTION_KEY: aesKey(2),
    ALLOW_PLAINTEXT_STORED_FILES: "true",
    ALLOW_PLAINTEXT_BACKUP_RESTORE: "true"
  }));
  assert.equal(flags.plainFiles, true);
  assert.equal(flags.plainBackup, true);
});

test("rincian galat mati secara bawaan, hanya hidup bila diminta eksplisit di non-production", () => {
  assert.equal(flagsFor(developmentEnvironment()).exposeErrorDetails, false);
  assert.equal(flagsFor(developmentEnvironment({ EXPOSE_ERROR_DETAILS: "true" })).exposeErrorDetails, true);
  assert.equal(flagsFor(developmentEnvironment({ EXPOSE_ERROR_DETAILS: "false" })).exposeErrorDetails, false);
});

test("production menolak EXPOSE_ERROR_DETAILS=true dan menerima konfigurasi lengkap tanpa rincian galat", () => {
  const rejected = runModule(printFlags, productionEnvironment({ EXPOSE_ERROR_DETAILS: "true" }));
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /EXPOSE_ERROR_DETAILS wajib nonaktif/);
  const accepted = runModule(printFlags, productionEnvironment());
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout.trim().split("\n").at(-1)).exposeErrorDetails, false);
});

const callErrorHandler = `import("./src/middleware/error.js").then(({ errorHandler }) => {
  const res = {
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  console.error = () => undefined;
  const failure = new Error('relation "users" does not exist at /opt/sipadi/apps/api/src/routes/users.js');
  errorHandler(failure, { requestId: "req-test", method: "GET", path: "/x" }, res, () => undefined);
  console.log(JSON.stringify({ status: res.statusCode, body: res.body }));
  process.exit(0);
});`;

test("respons 5xx tidak memuat stack maupun pesan mentah secara bawaan", () => {
  const result = runModule(callErrorHandler, developmentEnvironment());
  assert.equal(result.status, 0, result.stderr);
  const { status, body } = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(status, 500);
  assert.deepEqual(Object.keys(body).sort(), ["message", "requestId"]);
  assert.equal(body.message, "Terjadi kesalahan server");
  assert.ok(!JSON.stringify(body).includes("relation"));
  assert.ok(!JSON.stringify(body).includes("/opt/sipadi"));
});

test("rincian galat hanya muncul bila EXPOSE_ERROR_DETAILS=true (debugging lokal)", () => {
  const result = runModule(callErrorHandler, developmentEnvironment({ EXPOSE_ERROR_DETAILS: "true" }));
  assert.equal(result.status, 0, result.stderr);
  const { body } = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.match(body.error, /relation "users"/);
  assert.ok(typeof body.stack === "string" && body.stack.length > 0);
});

const tamperedMarker = `import("./src/services/storedFileEncryption.js").then(({ encryptStoredBuffer, decryptStoredBuffer }) => {
  const original = Buffer.from("isi dokumen rahasia");
  const container = encryptStoredBuffer(original);
  const tampered = Buffer.from(container);
  tampered[0] ^= 0x01; // satu bit penanda SIPADI01 diubah
  const outcome = {};
  try {
    const intact = decryptStoredBuffer(container);
    outcome.intact = { encrypted: intact.encrypted, same: intact.plaintext.equals(original) };
  } catch (error) { outcome.intact = { error: error.code || error.message }; }
  try {
    const result = decryptStoredBuffer(tampered);
    outcome.tampered = { returnedPlaintext: result.encrypted === false };
  } catch (error) { outcome.tampered = { error: error.code || error.message }; }
  console.log(JSON.stringify(outcome));
  process.exit(0);
});`;

test("berkas dengan penanda SIPADI01 diubah 1 bit ditolak (fail closed) saat kunci berkas dikonfigurasi", () => {
  const result = runModule(tamperedMarker, developmentEnvironment({ FILE_ENCRYPTION_KEY: aesKey(3) }));
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.deepEqual(outcome.intact, { encrypted: true, same: true });
  assert.deepEqual(outcome.tampered, { error: "PLAINTEXT_STORED_FILE_BLOCKED" });
});

test("mode plaintext lama yang diminta eksplisit tetap mengembalikan berkas polos (risiko terdokumentasi)", () => {
  const result = runModule(tamperedMarker, developmentEnvironment({
    FILE_ENCRYPTION_KEY: aesKey(3),
    ALLOW_PLAINTEXT_STORED_FILES: "true"
  }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)).tampered, { returnedPlaintext: true });
});
