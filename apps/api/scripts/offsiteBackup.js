import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { spawn } from "node:child_process";
import os from "node:os";
import { env } from "../src/config/env.js";
import { getClient, pool } from "../src/config/db.js";
import { encryptBackupPayload } from "../src/services/backupEncryption.js";
import { encryptEnvelope, parseEncryptionKey } from "../src/services/cryptoEnvelope.js";
import { exportBackup } from "../src/services/systemBackup.js";

const bucket = String(process.env.BACKUP_S3_BUCKET || "").trim();
const region = String(process.env.BACKUP_S3_REGION || "ap-southeast-1").trim();
const endpoint = String(process.env.BACKUP_S3_ENDPOINT || "").trim();
const basePrefix = String(process.env.BACKUP_S3_PREFIX || "sipadi").replace(/^\/+|\/+$/g, "");
const retentionDays = Math.max(0, Number(process.env.BACKUP_S3_OBJECT_LOCK_DAYS || 0));

if (!bucket) throw new Error("BACKUP_S3_BUCKET wajib diisi");

const s3 = new S3Client({
  region,
  ...(endpoint ? { endpoint, forcePathStyle: true } : {})
});
const backupKey = parseEncryptionKey(env.backupEncryptionKey, "BACKUP_ENCRYPTION_KEY");
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const snapshotPrefix = `${basePrefix}/snapshots/${timestamp}`;
const objectLock = retentionDays > 0
  ? {
      ObjectLockMode: "GOVERNANCE",
      ObjectLockRetainUntilDate: new Date(Date.now() + retentionDays * 86400000)
    }
  : {};

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function putEncryptedObject(key, body, metadata = {}) {
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: "application/octet-stream",
    ServerSideEncryption: "AES256",
    Metadata: { sha256: sha256(body), ...metadata },
    ...objectLock
  }));
}

function encryptFile(buffer, relativeName) {
  return Buffer.from(JSON.stringify({
    app: "SIPADI",
    format: "encrypted-file",
    version: 1,
    source: relativeName,
    encryption: encryptEnvelope(buffer, {
      key: backupKey,
      keyId: env.backupEncryptionKeyId,
      aad: `sipadi:offsite-file:v1:${relativeName}`
    })
  }));
}

// Salinan utama untuk pemulihan bencana: pg_dump format custom (README-deploy bagian 9, DR_RUNBOOK). Kredensial
// diteruskan lewat berkas PGPASSFILE sementara bermode 600, bukan argumen perintah; CA TLS database ikut diteruskan.
async function runPgDump() {
  const url = new URL(process.env.BACKUP_DATABASE_URL || env.databaseUrl);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "sipadi-pgdump-"));
  try {
    const esc = (value) => String(value).replace(/\\/g, "\\\\").replace(/:/g, "\\:");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port || "5432";
    const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    const user = decodeURIComponent(url.username);
    const passFile = path.join(tmp, "pgpass");
    await fs.writeFile(passFile, `${esc(host)}:${esc(port)}:${esc(database)}:${esc(user)}:${esc(decodeURIComponent(url.password))}\n`, { mode: 0o600 });
    const childEnv = {
      PATH: process.env.PATH || "/usr/bin:/bin",
      PGHOST: host, PGPORT: port, PGDATABASE: database, PGUSER: user, PGPASSFILE: passFile,
      PGSSLMODE: ["verify-full", "require"].includes(env.databaseSslMode) ? env.databaseSslMode : "disable",
      PGCONNECT_TIMEOUT: "15"
    };
    if (env.databaseSslCaBase64) {
      const caPath = path.join(tmp, "ca.crt");
      await fs.writeFile(caPath, Buffer.from(env.databaseSslCaBase64, "base64"), { mode: 0o600 });
      childEnv.PGSSLROOTCERT = caPath;
    }
    const output = path.join(tmp, "database.dump");
    await new Promise((resolve, reject) => {
      const child = spawn(process.env.BACKUP_PG_DUMP_PATH || "pg_dump", ["--format=custom", "--no-owner", "--no-acl", "--file", output], { env: childEnv, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(Object.assign(new Error(`pg_dump gagal (kode ${code}): ${stderr.trim().split("\n").pop() || "-"}`), { code: "BACKUP_PG_DUMP_FAILED" }))));
    });
    const dump = await fs.readFile(output);
    if (dump.length < 5 || dump.subarray(0, 5).toString() !== "PGDMP") {
      throw Object.assign(new Error("Hasil pg_dump tidak valid"), { code: "BACKUP_PG_DUMP_FAILED" });
    }
    return dump;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const client = await getClient();
  const manifest = {
    app: "SIPADI",
    version: 1,
    createdAt: new Date().toISOString(),
    database: null,
    files: []
  };

  try {
    const database = encryptBackupPayload(await exportBackup(client));
    const dbKey = `${snapshotPrefix}/database.sipadi`;
    await putEncryptedObject(dbKey, database, { kind: "database" });
    manifest.database = { key: dbKey, bytes: database.length, sha256: sha256(database) };

    const dump = await runPgDump();
    const dumpBody = encryptFile(dump, "database.dump");
    const dumpKey = `${snapshotPrefix}/database.dump.sipadi`;
    await putEncryptedObject(dumpKey, dumpBody, { kind: "pg-dump" });
    manifest.pgDump = { key: dumpKey, bytes: dump.length, sha256: sha256(dump), format: "pg_dump-custom" };

    const uploadDirectory = path.resolve(process.cwd(), env.uploadDir);
    const entries = await fs.readdir(uploadDirectory, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });

    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const sourcePath = path.join(uploadDirectory, entry.name);
      const plaintext = await fs.readFile(sourcePath);
      const encrypted = encryptFile(plaintext, entry.name);
      const key = `${snapshotPrefix}/uploads/${entry.name}.sipadi`;
      await putEncryptedObject(key, encrypted, { kind: "archive-file" });
      manifest.files.push({ key, source: entry.name, bytes: plaintext.length, sha256: sha256(plaintext) });
    }

    const manifestBody = encryptFile(Buffer.from(JSON.stringify(manifest)), "manifest.json");
    await putEncryptedObject(`${snapshotPrefix}/manifest.sipadi`, manifestBody, { kind: "manifest" });
    console.log(JSON.stringify({ status: "ok", bucket, snapshotPrefix, files: manifest.files.length }));
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ status: "failed", code: error.code || "BACKUP_FAILED", message: error.message }));
  process.exitCode = 1;
});
