import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const apiDirectory = fileURLToPath(new URL("..", import.meta.url));
const snippet = 'import("./src/config/env.js").then(() => process.exit(0)).catch((error) => { console.error(error.message); process.exit(2); })';

function loadEnv(overrides) {
  const environment = { ...process.env, NODE_ENV: "production", ...overrides };
  return spawnSync(process.execPath, ["--input-type=module", "-e", snippet], {
    cwd: apiDirectory, env: environment, encoding: "utf8", timeout: 60000
  });
}

test("production menolak start bila CLAMAV_REQUIRED dimatikan", () => {
  const result = loadEnv({ CLAMAV_REQUIRED: "false" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /CLAMAV_REQUIRED wajib aktif/);
});

test("CLAMAV_REQUIRED bernilai true bukan alasan gagal start", () => {
  const result = loadEnv({ CLAMAV_REQUIRED: "true" });
  assert.doesNotMatch(result.stderr, /CLAMAV_REQUIRED/);
});
