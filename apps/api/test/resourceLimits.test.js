import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LimiterOverloadError, createConcurrencyLimiter } from "../src/utils/concurrencyLimiter.js";
import { applyServerLimits } from "../src/utils/serverLimits.js";

const apiDirectory = fileURLToPath(new URL("..", import.meta.url));
const readSource = (relativePath) => fs.readFileSync(`${apiDirectory}${relativePath}`, "utf8");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function developmentEnvironment(overrides = {}) {
  const base = { ...process.env, NODE_ENV: "development" };
  for (const name of [
    "PASSWORD_HASH_CONCURRENCY", "PASSWORD_HASH_QUEUE_MAX", "BCRYPT_ROUNDS", "SERVER_MAX_CONNECTIONS",
    "SERVER_KEEP_ALIVE_TIMEOUT_MS", "SERVER_HEADERS_TIMEOUT_MS", "SERVER_REQUEST_TIMEOUT_MS",
    "SERVER_TIMEOUT_CHECK_INTERVAL_MS", "MFA_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY", "FILE_ENCRYPTION_KEY"
  ]) delete base[name];
  return { ...base, ...overrides };
}

function runModule(script, environment) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: apiDirectory,
    env: environment,
    encoding: "utf8"
  });
}

const lastLine = (text) => text.trim().split("\n").at(-1);

// ---------- pembatas konkurensi ----------

function controllableTasks(count) {
  const gates = [];
  const tasks = Array.from({ length: count }, (_, index) => () => new Promise((resolve) => { gates[index] = resolve; }));
  return { gates, tasks };
}

test("limiter: paralelisme tidak pernah melebihi batas dan antrean berjalan FIFO", async () => {
  const run = createConcurrencyLimiter({ concurrency: 2, maxQueue: 10 });
  let active = 0;
  let peak = 0;
  const order = [];
  const jobs = Array.from({ length: 8 }, (_, index) => run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    order.push(index);
    await sleep(5);
    active -= 1;
    return index;
  }));
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(peak, 2);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(run.stats(), { active: 0, queued: 0, concurrency: 2, maxQueue: 10 });
});

test("limiter: saat antrean penuh pemanggil ditolak segera dan antrean lama tetap selesai", async () => {
  const run = createConcurrencyLimiter({ concurrency: 1, maxQueue: 1 });
  const { gates, tasks } = controllableTasks(2);
  const first = run(tasks[0]);
  const second = run(tasks[1]);
  await assert.rejects(run(async () => "tidak boleh jalan"), (error) => error instanceof LimiterOverloadError);
  await assert.rejects(run(async () => "tidak boleh jalan"), (error) => error.code === "LIMITER_OVERLOADED");
  assert.deepEqual(run.stats(), { active: 1, queued: 1, concurrency: 1, maxQueue: 1 });
  await sleep(0);
  gates[0]("a");
  assert.equal(await first, "a");
  await sleep(0);
  gates[1]("b");
  assert.equal(await second, "b");
  assert.deepEqual(run.stats(), { active: 0, queued: 0, concurrency: 1, maxQueue: 1 });
});

test("limiter: maxQueue 0 menolak langsung bila semua slot terpakai", async () => {
  const run = createConcurrencyLimiter({ concurrency: 1, maxQueue: 0 });
  const { gates, tasks } = controllableTasks(1);
  const running = run(tasks[0]);
  await assert.rejects(run(async () => 1), LimiterOverloadError);
  await sleep(0);
  gates[0]("selesai");
  await running;
  assert.equal(await run(async () => "bisa lagi"), "bisa lagi");
});

test("limiter: tugas yang gagal (async maupun sinkron) tidak membocorkan slot", async () => {
  const run = createConcurrencyLimiter({ concurrency: 1, maxQueue: 5 });
  await assert.rejects(run(async () => { throw new Error("gagal async"); }), /gagal async/);
  await assert.rejects(run(() => { throw new Error("gagal sinkron"); }), /gagal sinkron/);
  assert.equal(await run(async () => "masih jalan"), "masih jalan");
  assert.equal(run.stats().active, 0);
});

test("limiter: argumen tidak sah ditolak", () => {
  for (const options of [
    { concurrency: 0, maxQueue: 1 }, { concurrency: 1.5, maxQueue: 1 }, { concurrency: "2", maxQueue: 1 },
    { concurrency: 1, maxQueue: -1 }, { concurrency: 1, maxQueue: 0.5 }, {}
  ]) {
    assert.throws(() => createConcurrencyLimiter(options), RangeError, JSON.stringify(options));
  }
});

// ---------- layanan hash kata sandi ----------

const hasherScript = `import("./src/services/passwordHasher.js").then(async ({ hashPassword, comparePassword, passwordHasherStats }) => {
  const stored = await hashPassword("sandi-uji-123");
  const burst = await Promise.allSettled([
    comparePassword("sandi-uji-123", stored),
    comparePassword("salah", stored),
    comparePassword("sandi-uji-123", stored),
    comparePassword("sandi-uji-123", stored)
  ]);
  const summary = burst.map((item) => item.status === "fulfilled"
    ? { ok: item.value }
    : { status: item.reason.status, retryAfter: item.reason.retryAfterSeconds, expose: item.reason.exposeMessage, message: item.reason.message });
  const after = await comparePassword("sandi-uji-123", stored);
  console.log(JSON.stringify({ summary, after, stats: passwordHasherStats() }));
  process.exit(0);
});`;

test("hash kata sandi: lonjakan permintaan melewati batas dijawab 503 + Retry-After dan layanan pulih", () => {
  const result = runModule(hasherScript, developmentEnvironment({
    PASSWORD_HASH_CONCURRENCY: "1", PASSWORD_HASH_QUEUE_MAX: "1", BCRYPT_ROUNDS: "10"
  }));
  assert.equal(result.status, 0, result.stderr);
  const { summary, after, stats } = JSON.parse(lastLine(result.stdout));
  assert.deepEqual(summary[0], { ok: true }, "permintaan pertama berjalan");
  assert.deepEqual(summary[1], { ok: false }, "permintaan kedua mengantre; sandi salah tetap salah");
  for (const rejected of summary.slice(2)) {
    assert.equal(rejected.status, 503);
    assert.equal(rejected.retryAfter, 2);
    assert.equal(rejected.expose, true);
    assert.equal(rejected.message, "Server sedang sibuk. Coba lagi sebentar");
  }
  assert.equal(after, true, "setelah lonjakan reda, verifikasi berjalan normal");
  assert.equal(stats.active, 0);
  assert.equal(stats.queued, 0);
});

test("hash kata sandi: bawaan 2 paralel dan antrean 32", () => {
  const result = runModule(
    `import("./src/config/env.js").then(({ env }) => { console.log(JSON.stringify([env.passwordHashConcurrency, env.passwordHashQueueMax])); process.exit(0); });`,
    developmentEnvironment()
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(lastLine(result.stdout)), [2, 32]);
});

test("tidak ada rute atau layanan yang memanggil bcryptjs langsung (semua lewat antrean)", () => {
  const offenders = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js") && /from "bcryptjs"|require\("bcryptjs"\)/.test(fs.readFileSync(full, "utf8"))) offenders.push(full);
    }
  };
  walk(`${apiDirectory}src`);
  assert.deepEqual(offenders.map((file) => file.slice(apiDirectory.length)), ["src/services/passwordHasher.js"]);
});

// ---------- error handler: 503 yang disengaja ----------

const overloadHandlerScript = `import("./src/middleware/error.js").then(async ({ errorHandler }) => {
  const { HttpError } = await import("./src/utils/http.js");
  const run = (error) => {
    const res = {
      headersSent: false, headers: {},
      status(code) { this.statusCode = code; return this; },
      set(name, value) { this.headers[name] = value; return this; },
      json(body) { this.body = body; return this; }
    };
    console.error = () => undefined;
    errorHandler(error, { requestId: "req-test", method: "POST", path: "/api/auth/login" }, res, () => undefined);
    return { status: res.statusCode, message: res.body.message, headers: res.headers };
  };
  const deliberate = new HttpError(503, "Server sedang sibuk. Coba lagi sebentar");
  deliberate.retryAfterSeconds = 2; deliberate.exposeMessage = true;
  const plain = new HttpError(503, "detail internal yang tidak boleh keluar");
  const unflagged = new HttpError(500, "detail internal yang tidak boleh keluar");
  unflagged.retryAfterSeconds = 2;
  console.log(JSON.stringify({ deliberate: run(deliberate), plain: run(plain), unflagged: run(unflagged) }));
  process.exit(0);
});`;

test("error handler: 503 sengaja memuat pesan dan Retry-After; 5xx lain tetap generik", () => {
  const result = runModule(overloadHandlerScript, developmentEnvironment());
  assert.equal(result.status, 0, result.stderr);
  const { deliberate, plain, unflagged } = JSON.parse(lastLine(result.stdout));
  assert.deepEqual(deliberate, { status: 503, message: "Server sedang sibuk. Coba lagi sebentar", headers: { "Retry-After": "2" } });
  assert.equal(plain.message, "Terjadi kesalahan server");
  assert.deepEqual(plain.headers, {});
  assert.equal(unflagged.message, "Terjadi kesalahan server", "exposeMessage wajib eksplisit; retryAfter saja tidak membuka pesan");
});

// ---------- batas koneksi dan timeout server ----------

const baseSettings = {
  serverMaxConnections: 256,
  serverKeepAliveTimeoutMs: 10000,
  serverHeadersTimeoutMs: 15000,
  serverRequestTimeoutMs: 120000,
  serverTimeoutCheckIntervalMs: 2000
};

test("applyServerLimits memasang seluruh batas dan mengembalikan server yang sama", () => {
  const server = http.createServer();
  assert.equal(applyServerLimits(server, baseSettings), server);
  assert.equal(server.maxConnections, 256);
  assert.equal(server.keepAliveTimeout, 10000);
  assert.equal(server.headersTimeout, 15000);
  assert.equal(server.requestTimeout, 120000);
  assert.equal(server.connectionsCheckingInterval, 2000);
  assert.ok(server.headersTimeout > server.keepAliveTimeout);
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("koneksi melebihi maxConnections ditolak sementara koneksi yang ada tetap hidup", async () => {
  const server = applyServerLimits(http.createServer((req, res) => res.end("ok")), { ...baseSettings, serverMaxConnections: 2 });
  let dropped = 0;
  server.on("drop", () => { dropped += 1; });
  const port = await listen(server);
  const sockets = [];
  const closed = new Set();
  try {
    for (let index = 0; index < 4; index += 1) {
      const socket = net.connect(port, "127.0.0.1");
      socket.on("error", () => undefined);
      socket.on("close", () => closed.add(index));
      sockets.push(socket);
      await new Promise((resolve) => socket.once("connect", resolve));
      await sleep(30);
    }
    await sleep(150);
    assert.equal(dropped, 2, "dua koneksi di atas batas harus di-drop");
    assert.deepEqual([...closed].sort(), [2, 3]);
    assert.equal(sockets[0].destroyed, false);
    assert.equal(sockets[1].destroyed, false);
  } finally {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  }
});

test("header yang macet ditutup dengan 408 dalam hitungan detik, bukan puluhan detik", async () => {
  const server = applyServerLimits(http.createServer((req, res) => res.end("ok")), {
    ...baseSettings,
    serverKeepAliveTimeoutMs: 500,
    serverHeadersTimeoutMs: 1000,
    serverRequestTimeoutMs: 3000,
    serverTimeoutCheckIntervalMs: 250
  });
  const port = await listen(server);
  const started = Date.now();
  try {
    const outcome = await new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nHost: x\r\nX-Slow: "));
      let data = "";
      socket.on("data", (chunk) => { data += chunk; });
      socket.on("error", () => undefined);
      socket.on("close", () => resolve({ elapsed: Date.now() - started, status: data.split("\r\n")[0] }));
      setTimeout(() => { socket.destroy(); resolve({ elapsed: Date.now() - started, status: "tidak ditutup" }); }, 6000);
    });
    assert.equal(outcome.status, "HTTP/1.1 408 Request Timeout");
    assert.ok(outcome.elapsed < 3500, `ditutup setelah ${outcome.elapsed} ms`);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("tanpa connectionsCheckingInterval, timeout header tidak ditegakkan tepat waktu (alasan interval wajib diatur)", async () => {
  const server = http.createServer((req, res) => res.end("ok"));
  server.headersTimeout = 500;
  server.requestTimeout = 2000;
  const port = await listen(server);
  try {
    const closedEarly = await new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nHost: x\r\nX-Slow: "));
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(true));
      setTimeout(() => { socket.destroy(); resolve(false); }, 2500);
    });
    assert.equal(closedEarly, false);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

// ---------- validasi konfigurasi ----------

const printServerSettings = `import("./src/config/env.js")
  .then(({ env }) => {
    console.log(JSON.stringify([env.serverMaxConnections, env.serverKeepAliveTimeoutMs, env.serverHeadersTimeoutMs, env.serverRequestTimeoutMs, env.serverTimeoutCheckIntervalMs]));
    process.exit(0);
  })
  .catch((error) => { console.error(error.message); process.exit(2); });`;

test("bawaan server: 256 koneksi, keep-alive 10 dtk, header 15 dtk, request 120 dtk, cek tiap 2 dtk", () => {
  const result = runModule(printServerSettings, developmentEnvironment());
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(lastLine(result.stdout)), [256, 10000, 15000, 120000, 2000]);
});

test("konfigurasi timeout yang bertentangan menggagalkan start dengan pesan jelas", () => {
  const headersNotAboveKeepAlive = runModule(printServerSettings, developmentEnvironment({
    SERVER_KEEP_ALIVE_TIMEOUT_MS: "20000", SERVER_HEADERS_TIMEOUT_MS: "20000"
  }));
  assert.equal(headersNotAboveKeepAlive.status, 2);
  assert.match(headersNotAboveKeepAlive.stderr, /SERVER_HEADERS_TIMEOUT_MS harus lebih besar dari SERVER_KEEP_ALIVE_TIMEOUT_MS/);

  const requestBelowHeaders = runModule(printServerSettings, developmentEnvironment({
    SERVER_HEADERS_TIMEOUT_MS: "30000", SERVER_REQUEST_TIMEOUT_MS: "10000"
  }));
  assert.equal(requestBelowHeaders.status, 2);
  assert.match(requestBelowHeaders.stderr, /SERVER_REQUEST_TIMEOUT_MS tidak boleh lebih kecil/);
});

test("nilai di luar batas dijepit ke rentang aman (tidak bisa mematikan perlindungan)", () => {
  const result = runModule(printServerSettings, developmentEnvironment({
    SERVER_MAX_CONNECTIONS: "99999999", SERVER_TIMEOUT_CHECK_INTERVAL_MS: "1"
  }));
  assert.equal(result.status, 0, result.stderr);
  const [maxConnections, , , , interval] = JSON.parse(lastLine(result.stdout));
  assert.equal(maxConnections, 10000);
  assert.equal(interval, 250);
  const zero = runModule(printServerSettings, developmentEnvironment({ SERVER_MAX_CONNECTIONS: "0" }));
  assert.equal(JSON.parse(lastLine(zero.stdout))[0], 16, "0 (tanpa batas) tidak diizinkan");
});

test("server.js membuat server eksplisit dan memasang batas sebelum listen", () => {
  const source = readSource("src/server.js");
  const create = source.indexOf("applyServerLimits(http.createServer(app), env)");
  const listenCall = source.indexOf("server.listen(env.port");
  assert.ok(create > 0, "applyServerLimits(http.createServer(app), env) tidak ditemukan");
  assert.ok(listenCall > create, "listen harus dipanggil sesudah batas dipasang");
  assert.ok(!/app\.listen\(/.test(source), "app.listen melewati applyServerLimits");
  // V2 (Keputusan 3b): API berjalan di kontainer Docker dan dipanggil web lewat http://api:4000, sehingga
  // mendengarkan di semua antarmuka. Yang diperiksa: listen memakai env.port, bukan alamat loopback.
  assert.match(source, /server\.listen\(env\.port[,)]/);
});
