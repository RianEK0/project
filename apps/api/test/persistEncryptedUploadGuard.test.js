import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

Object.assign(process.env, {
  FILE_STORAGE_DRIVER: "s3", ALLOW_PLAINTEXT_STORED_FILES: "false", FILE_ENCRYPTION_KEY: "a".repeat(64),
  FILE_S3_BUCKET: "uji-bucket", FILE_S3_ENDPOINT: "http://127.0.0.1:9", FILE_S3_FORCE_PATH_STYLE: "true",
  AWS_ACCESS_KEY_ID: "uji", AWS_SECRET_ACCESS_KEY: "uji"
});
const { persistEncryptedUpload } = await import("../src/services/fileStorage.js");
const { encryptStoredBuffer, isEncryptedStoredFile } = await import("../src/services/storedFileEncryption.js");
const dir = mkdtempSync(path.join(tmpdir(), "sipadi-persist-"));
const findBuf = (v, d = 0) => Buffer.isBuffer(v) ? v : (v && typeof v === "object" && d < 3 ? Object.values(v).map((x) => findBuf(x, d + 1)).find(Boolean) : null);

test("berkas polos ditolak sebelum menghubungi S3 dan berkas lokal dibiarkan", async () => {
  const file = path.join(dir, "polos.pdf");
  writeFileSync(file, "%PDF-1.4 polos");
  await assert.rejects(persistEncryptedUpload({ path: file }), (error) => error.code === "UNENCRYPTED_UPLOAD_BLOCKED");
  assert.equal(existsSync(file), true);
});

test("berkas terenkripsi lolos penjaga; kegagalan berikutnya hanya dari jaringan S3 uji", async () => {
  const encrypted = findBuf(encryptStoredBuffer(Buffer.from("%PDF-1.4 isi")));
  assert.equal(isEncryptedStoredFile(encrypted), true);
  const file = path.join(dir, "terenkripsi.sipadi");
  writeFileSync(file, encrypted);
  await assert.rejects(persistEncryptedUpload({ path: file }), (error) => error.code !== "UNENCRYPTED_UPLOAD_BLOCKED");
});
