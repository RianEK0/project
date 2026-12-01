import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../deploy/backup/kunci-brankas.mjs", import.meta.url));
const run = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8" });

test("brankas kunci: bungkus, buka dengan frasa benar, tolak frasa salah, nilai kunci tidak tampil", () => {
  const dir = mkdtempSync(join(tmpdir(), "brankas-uji-"));
  try {
    const envPath = join(dir, "uji.env");
    const bundlePath = join(dir, "kunci.json");
    const secret = "k".repeat(64);
    writeFileSync(envPath, `NODE_ENV=production\nFILE_ENCRYPTION_KEY=${secret}\nAUDIT_SIGNING_KEY_ID=audit-v2\nJWT_SECRET=tidak-ikut-dibungkus\n`);
    const wrap = run(["bungkus", envPath], "FRASAUJI1234\n");
    assert.equal(wrap.status, 0, wrap.stderr);
    assert.ok(!wrap.stdout.includes(secret) && !wrap.stderr.includes(secret), "nilai kunci tidak boleh tampil");
    assert.deepEqual(JSON.parse(wrap.stdout).names, ["FILE_ENCRYPTION_KEY", "AUDIT_SIGNING_KEY_ID"]);
    writeFileSync(bundlePath, wrap.stdout);
    const ok = run(["uji", envPath, bundlePath], "FRASAUJI1234\n");
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /SAMA persis/);
    const bad = run(["uji", envPath, bundlePath], "FRASASALAH99\n");
    assert.equal(bad.status, 4);
    assert.match(bad.stdout, /DITOLAK/);
    const short = run(["bungkus", envPath], "pendek\n");
    assert.equal(short.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
