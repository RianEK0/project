import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

async function muatEnv(nilai, tag) {
  if (nilai === undefined) delete process.env.API_LISTEN_HOST; else process.env.API_LISTEN_HOST = nilai;
  const mod = await import(new URL(`../src/config/env.js?uji=${tag}`, import.meta.url));
  return mod.env.listenHost;
}

test("tanpa API_LISTEN_HOST: API bind ke 127.0.0.1", async () => {
  assert.equal(await muatEnv(undefined, "bawaan"), "127.0.0.1");
});

test("API_LISTEN_HOST kosong: tetap 127.0.0.1", async () => {
  assert.equal(await muatEnv("   ", "kosong"), "127.0.0.1");
});

test("API_LISTEN_HOST eksplisit dipakai apa adanya", async () => {
  assert.equal(await muatEnv("0.0.0.0", "eksplisit"), "0.0.0.0");
  delete process.env.API_LISTEN_HOST;
});

test("server.listen memakai env.listenHost", () => {
  const src = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  assert.match(src, /server\.listen\(env\.port, env\.listenHost,/);
});
