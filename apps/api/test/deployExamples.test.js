import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const apiDirectory = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const read = (relative) => fs.readFileSync(`${repoRoot}${relative}`, "utf8");

function parseEnvExample(text) {
  const entries = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(trimmed);
    assert.ok(match, `baris env contoh tidak berbentuk NAMA=nilai: ${trimmed}`);
    assert.ok(!entries.has(match[1]), `variabel ganda: ${match[1]}`);
    entries.set(match[1], match[2]);
  }
  return entries;
}

const random = (bytes) => randomBytes(bytes).toString("base64");
const urlSafe = (bytes) => randomBytes(bytes).toString("hex");

// Nilai pengganti untuk setiap placeholder GANTI_*. Placeholder baru tanpa pengganti menggagalkan tes
// ini supaya contoh dan tes tetap sejalan.
const REPLACEMENTS = {
  DATABASE_URL: () => `postgresql://sipadi:${urlSafe(24)}@db.internal:5432/sipadi`,
  JWT_SECRET: () => random(48),
  RECOVERY_CODE_PEPPER: () => random(48),
  AUDIT_SIGNING_KEY: () => random(48),
  AUDIT_ANCHOR_KEY: () => random(48),
  METRICS_TOKEN: () => random(48),
  MFA_ENCRYPTION_KEY: () => random(32),
  BACKUP_ENCRYPTION_KEY: () => random(32),
  FILE_ENCRYPTION_KEY: () => random(32),
  FILE_S3_BUCKET: () => "sipadi-produksi-berkas",
  FILE_S3_KMS_KEY_ID: () => "arn:aws:kms:ap-southeast-1:123456789012:key/11111111-2222-3333-4444-555555555555",
  SECURITY_STATE_REDIS_URL: () => `redis://:${urlSafe(24)}@redis.internal:6379/0`,
  FRONTEND_URL: () => "https://sipadi.instansi.go.id",
  WEBAUTHN_ORIGINS: () => "https://sipadi.instansi.go.id",
  WEBAUTHN_RP_ID: () => "sipadi.instansi.go.id",
  TRUST_PROXY_HOPS: () => "2",
  CLAMAV_HOST: () => "clamav.internal"
};

function filledProductionEnvironment() {
  const entries = parseEnvExample(read("deploy/env.production.example"));
  const environment = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (entries.has(name)) delete environment[name];
  }
  for (const [name, value] of entries) {
    if (value.includes("GANTI")) {
      assert.ok(REPLACEMENTS[name], `tidak ada nilai pengganti untuk placeholder ${name}`);
      environment[name] = REPLACEMENTS[name]();
    } else {
      environment[name] = value;
    }
  }
  return environment;
}

test("deploy/env.production.example hanya berisi placeholder untuk semua secret, kunci, dan alamat", () => {
  const entries = parseEnvExample(read("deploy/env.production.example"));
  for (const name of [
    "DATABASE_URL", "JWT_SECRET", "RECOVERY_CODE_PEPPER", "AUDIT_SIGNING_KEY", "AUDIT_ANCHOR_KEY", "METRICS_TOKEN",
    "MFA_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY", "FILE_ENCRYPTION_KEY", "SECURITY_STATE_REDIS_URL",
    "FILE_S3_BUCKET", "FILE_S3_KMS_KEY_ID", "TRUST_PROXY_HOPS"
  ]) {
    assert.ok(entries.has(name), `${name} tidak ada di contoh`);
    assert.ok(entries.get(name).includes("GANTI"), `${name} harus berupa placeholder GANTI_*`);
  }
});

test("contoh env produksi: pengaman wajib tidak dilonggarkan", () => {
  const entries = parseEnvExample(read("deploy/env.production.example"));
  assert.equal(entries.get("NODE_ENV"), "production");
  assert.equal(entries.get("EXPOSE_ERROR_DETAILS"), "false");
  assert.equal(entries.get("ALLOW_PLAINTEXT_STORED_FILES"), "false");
  assert.equal(entries.get("FILE_ENCRYPTION_REQUIRED"), "true");
  assert.equal(entries.get("SECURITY_STATE_REQUIRED"), "true");
  assert.equal(entries.get("ABAC_ENABLED"), "true");
  assert.equal(entries.get("CONFIDENTIAL_PASSKEY_REQUIRED"), "true");
  assert.equal(entries.get("FILE_STORAGE_VERIFY_BUCKET_CONTROLS"), "true");
  assert.equal(entries.get("FILE_STORAGE_DRIVER"), "s3");
  assert.equal(entries.get("AUDIT_ANCHOR_REQUIRED"), "true");
  for (const name of ["MFA_REQUIRED_ROLES", "PASSKEY_REQUIRED_ROLES"]) {
    const roles = String(entries.get(name) || "").split(",").map((role) => role.trim());
    for (const role of ["Admin", "Inspektur", "Sekretaris", "Umpeg"]) {
      assert.ok(roles.includes(role), `${name} harus memuat ${role}`);
    }
  }
});

test("placeholder yang belum diganti ditolak aplikasi (contoh tidak bisa dipakai apa adanya)", () => {
  const entries = parseEnvExample(read("deploy/env.production.example"));
  const environment = { ...process.env };
  for (const [name, value] of entries) environment[name] = value;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import("./src/config/env.js").then(() => process.exit(0)).catch((error) => { console.error(error.message); process.exit(2); });`], {
    cwd: apiDirectory, env: environment, encoding: "utf8"
  });
  assert.equal(result.status, 2);
});

test("contoh env produksi, setelah placeholder diisi nilai valid, menghasilkan konfigurasi production yang diterima", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import("./src/config/env.js").then(({ env }) => {
    console.log(JSON.stringify({ nodeEnv: env.nodeEnv, expose: env.exposeErrorDetails, plain: env.allowPlaintextStoredFiles, trust: env.trustProxy, conns: env.serverMaxConnections, hash: env.passwordHashConcurrency }));
    process.exit(0);
  }).catch((error) => { console.error(error.message); process.exit(2); });`], {
    cwd: apiDirectory, env: filledProductionEnvironment(), encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)), {
    nodeEnv: "production", expose: false, plain: false, trust: 2, conns: 256, hash: 2
  });
});

test(".gitignore mengecualikan rahasia, data, dan cadangan kode tetapi mengizinkan berkas contoh", () => {
  const lines = read(".gitignore").split("\n").map((line) => line.trim());
  for (const pattern of ["node_modules/", ".env", ".env.*", "!.env.example", "!deploy/env.production.example", "*.bak", "*.orig", "apps/api/uploads/", "*.pem", "*.key"]) {
    assert.ok(lines.includes(pattern), `.gitignore tidak memuat ${pattern}`);
  }
  assert.ok(!lines.includes("*.sql"), "*.sql tidak boleh diabaikan (skema basis data harus ikut repo)");
});

test("templat nginx memuat batas koneksi, laju, ukuran, waktu, dan menimpa X-Forwarded-For", () => {
  const text = read("deploy/nginx/sipadi.conf.example");
  for (const needle of ["limit_conn_zone", "limit_req_zone", "limit_conn ", "limit_req ", "client_max_body_size", "client_header_timeout", "client_body_timeout"]) {
    assert.ok(text.includes(needle), `templat nginx tidak memuat ${needle}`);
  }
  assert.match(text, /proxy_set_header X-Forwarded-For\s+\$remote_addr;/);
  assert.ok(!/\$proxy_add_x_forwarded_for/.test(text), "X-Forwarded-For harus ditimpa, bukan ditambahkan ke nilai klien");
  assert.match(text, /BELUM DIUJI/);
});
