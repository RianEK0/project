import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { env } from "../src/config/env.js";
import { incrementSecurityCounter } from "../src/services/securityState.js";

async function withRequired(value, fn) {
  const before = env.securityStateRequired;
  env.securityStateRequired = value;
  try { return await fn(); } finally { env.securityStateRequired = before; }
}

test("security state wajib + Redis tidak siap: counter ditolak (fail-closed)", async (t) => {
  if (Object.isFrozen(env)) return t.skip("objek env dibekukan");
  await withRequired(true, () => assert.rejects(
    () => incrementSecurityCounter("uji-fail-closed", "klien-a", 60000),
    (error) => error.code === "SECURITY_STATE_UNAVAILABLE"
  ));
});

test("security state opsional + Redis tidak siap: tetap memakai fallback lokal", async (t) => {
  if (Object.isFrozen(env)) return t.skip("objek env dibekukan");
  const entry = await withRequired(false, () => incrementSecurityCounter("uji-fallback-lokal", "klien-b", 60000));
  assert.equal(entry.count, 1);
});

test("withRedis memeriksa SECURITY_STATE_REQUIRED sebelum fallback lokal", async () => {
  const source = await readFile(new URL("../src/services/securityState.js", import.meta.url), "utf8");
  assert.match(source, /if \(backend !== "redis" \|\| !redisClient\?\.isReady\) \{[\s\S]{0,300}?if \(env\.securityStateRequired\) \{[\s\S]{0,200}?throw error;[\s\S]{0,40}?\}\s*return localFallback\(\);/);
});
