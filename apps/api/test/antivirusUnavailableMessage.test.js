import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as errorModule from "../src/middleware/error.js";
import { createHttpError } from "../src/utils/http.js";

const handler = Object.values(errorModule).find((value) => typeof value === "function" && value.length === 4);

function fakeRes() {
  return {
    statusCode: 200, headersSent: false, locals: {}, body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
    set() { return this; }, setHeader() {}, getHeader() { return undefined; }, end() { return this; }
  };
}

async function run(error) {
  const res = fakeRes();
  const req = { requestId: "uji-503", method: "POST", originalUrl: "/api/archives", path: "/api/archives", headers: {}, get: () => undefined };
  await handler(error, req, res, () => {});
  return res;
}

test("penangan galat Express (4 argumen) ditemukan", () => {
  assert.equal(typeof handler, "function");
});

test("503 antivirus bertanda exposeMessage tampil apa adanya", async () => {
  const error = createHttpError(503, "Upload ditunda karena layanan antivirus tidak tersedia");
  error.exposeMessage = true;
  const res = await run(error);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.message, "Upload ditunda karena layanan antivirus tidak tersedia");
});

test("galat 5xx lain tetap disamarkan", async () => {
  const res = await run(createHttpError(500, "detail internal basis data"));
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.message, "Terjadi kesalahan server");
});

test("upload.js menandai 503 antivirus agar pesannya tampil", async () => {
  const source = await readFile(new URL("../src/middleware/upload.js", import.meta.url), "utf8");
  assert.match(source, /const unavailable = createHttpError\(503, "Upload ditunda karena layanan antivirus tidak tersedia"\);\s*unavailable\.exposeMessage = true;\s*return next\(unavailable\);/);
});
