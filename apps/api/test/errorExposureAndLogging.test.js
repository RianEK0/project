import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { errorHandler } from "../src/middleware/error.js";
import { createHttpError, createExposedHttpError } from "../src/utils/http.js";

function fakeRes() {
  return {
    statusCode: 200, headersSent: false, locals: {}, body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
    set() { return this; }, setHeader() {}, getHeader() { return undefined; }, end() { return this; }
  };
}

async function runCapture(error) {
  const calls = [];
  const original = console.error;
  console.error = (...args) => calls.push(args);
  try {
    const res = fakeRes();
    const req = { requestId: "uji-log", method: "POST", path: "/api/auth/login", originalUrl: "/api/auth/login", headers: {}, get: () => undefined };
    await errorHandler(error, req, res, () => {});
    return { res, calls };
  } finally {
    console.error = original;
  }
}

test("createExposedHttpError: pesan 503 untuk Admin tampil apa adanya", async () => {
  const { res } = await runCapture(createExposedHttpError(503, "Kunci enkripsi backup belum dikonfigurasi"));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.message, "Kunci enkripsi backup belum dikonfigurasi");
});

test("galat 503 biasa tetap disamarkan", async () => {
  const { res } = await runCapture(createHttpError(503, "detail internal"));
  assert.equal(res.body.message, "Terjadi kesalahan server");
});

test("SECURITY_STATE_UNAVAILABLE dicatat satu baris tanpa stack, respons tetap generik", async () => {
  const error = new Error("Security state Redis tidak siap");
  error.code = "SECURITY_STATE_UNAVAILABLE";
  error.status = 503;
  const { res, calls } = await runCapture(error);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.message, "Terjadi kesalahan server");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 1);
  assert.equal(typeof calls[0][0], "string");
  assert.match(calls[0][0], /SECURITY_STATE_UNAVAILABLE POST/);
  assert.doesNotMatch(calls[0][0], /\n\s+at /);
});

test("galat 500 lain tetap dicatat lengkap", async () => {
  const { calls } = await runCapture(new Error("rusak"));
  assert.equal(calls.length, 1);
  assert.ok(calls[0][1] instanceof Error);
});

test("system.js: keempat 503 memakai createExposedHttpError", async () => {
  const source = await readFile(new URL("../src/routes/system.js", import.meta.url), "utf8");
  assert.equal((source.match(/createExposedHttpError\(503, /g) || []).length, 4);
  assert.doesNotMatch(source, /createHttpError\(503, /);
});
