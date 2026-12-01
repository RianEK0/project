import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../scripts/offsiteBackup.js", import.meta.url), "utf8");

test("offsite backup mengunggah pg_dump format custom terenkripsi dan mencatatnya di manifest", () => {
  assert.match(src, /--format=custom/);
  assert.match(src, /database\.dump\.sipadi/);
  assert.match(src, /encryptFile\(dump, "database\.dump"\)/);
  assert.match(src, /manifest\.pgDump\s*=/);
  assert.match(src, /"PGDMP"/);
});

test("kredensial pg_dump lewat PGPASSFILE bermode 600, bukan argumen perintah", () => {
  assert.match(src, /PGPASSFILE: passFile/);
  assert.match(src, /mode: 0o600/);
  const call = src.match(/spawn\([^,]+,\s*(\[[^\]]*\])/);
  assert.ok(call, "panggilan spawn pg_dump ditemukan");
  assert.doesNotMatch(call[1], /password|databaseUrl|DATABASE_URL|url\b/i);
});
