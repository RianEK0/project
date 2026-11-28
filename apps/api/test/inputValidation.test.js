import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  INT4_MAX,
  MAX_PAGE,
  containsNulCharacter,
  isInt4,
  isValidRouteId
} from "../src/utils/validation.js";
import { pagination, parseOptionalInt, parseSearchId } from "../src/utils/http.js";
import { rejectNulCharacters, requireRouteId, routeIdParam } from "../src/middleware/inputGuards.js";
import { errorHandler } from "../src/middleware/error.js";

const apiDirectory = fileURLToPath(new URL("..", import.meta.url));
const readSource = (relativePath) => fs.readFileSync(`${apiDirectory}${relativePath}`, "utf8");

// Muatan yang pada baseline (T07) menghasilkan HTTP 500 pada rute :id.
const INVALID_ROUTE_IDS = [
  "abc", "1.5", "1e3", "NaN", "Infinity", " ", "", "0", "-1", "+1", "0x10",
  "١٢٣", // digit Arab
  "1';select pg_sleep(3)--",
  "‮1", // karakter RLO
  "a".repeat(300),
  "1".repeat(300),
  "99999999999999999999",
  "-99999999999999999999",
  "2147483648",
  "1\u0000", "%00"
];

test("isValidRouteId menerima ID int4 yang sah", () => {
  for (const value of ["1", "42", "007", "2147483647"]) {
    assert.equal(isValidRouteId(value), true, value);
  }
});

test("isValidRouteId menolak seluruh muatan T07 untuk :id", () => {
  for (const value of INVALID_ROUTE_IDS) {
    assert.equal(isValidRouteId(value), false, JSON.stringify(value));
  }
  for (const value of [undefined, null, 5, ["1"], { id: 1 }]) {
    assert.equal(isValidRouteId(value), false, String(value));
  }
});

test("isValidRouteId bigint memakai batas int8 untuk kolom BIGSERIAL", () => {
  assert.equal(isValidRouteId("2147483648", { bigint: true }), true);
  assert.equal(isValidRouteId("9223372036854775807", { bigint: true }), true);
  assert.equal(isValidRouteId("9223372036854775808", { bigint: true }), false);
  assert.equal(isValidRouteId("0", { bigint: true }), false);
  assert.equal(isValidRouteId("abc", { bigint: true }), false);
});

test("containsNulCharacter menemukan NUL di string, kunci, array, dan objek bersarang", () => {
  assert.equal(containsNulCharacter("admin\u0000"), true);
  assert.equal(containsNulCharacter({ identifier: "admin\u0000", password: "x" }), true);
  assert.equal(containsNulCharacter({ a: { b: ["ok", { c: "x\u0000y" }] } }), true);
  assert.equal(containsNulCharacter({ "k\u0000": 1 }), true);
  assert.equal(containsNulCharacter({ identifier: "admin", n: 1, ok: true, nothing: null }), false);
  assert.equal(containsNulCharacter(undefined), false);
  assert.equal(containsNulCharacter("teks biasa"), false);
});

test("containsNulCharacter tidak rekursif: sarang sangat dalam tidak membuat stack overflow", () => {
  let nested = "x\u0000";
  for (let level = 0; level < 200000; level += 1) nested = [nested];
  assert.equal(containsNulCharacter(nested), true);
  let clean = "x";
  for (let level = 0; level < 200000; level += 1) clean = { a: clean };
  assert.equal(containsNulCharacter(clean), false);
});

test("pagination tidak pernah menghasilkan nilai di luar batas SQL", () => {
  const hostile = [
    "100000000000000000000", "-100000000000000000000", "2147483648", "1e3", "1e20", "1.5",
    "Infinity", "-Infinity", "NaN", "abc", "", " ", "0", "-5", ["1", "2"], { a: "1" }, undefined, null
  ];
  for (const page of hostile) {
    for (const limit of hostile) {
      const result = pagination({ page, limit });
      assert.ok(Number.isSafeInteger(result.page) && result.page >= 1 && result.page <= MAX_PAGE, `page=${JSON.stringify(page)}`);
      assert.ok(Number.isSafeInteger(result.limit) && result.limit >= 1 && result.limit <= 100, `limit=${JSON.stringify(limit)}`);
      assert.ok(Number.isSafeInteger(result.offset) && result.offset >= 0 && result.offset <= MAX_PAGE * 100, `offset page=${JSON.stringify(page)} limit=${JSON.stringify(limit)}`);
    }
  }
});

test("pagination mempertahankan perilaku untuk nilai yang sah", () => {
  assert.deepEqual(pagination({}), { page: 1, limit: 10, offset: 0 });
  assert.deepEqual(pagination({ page: "3", limit: "25" }), { page: 3, limit: 25, offset: 50 });
  assert.deepEqual(pagination({ page: "2", limit: "500" }), { page: 2, limit: 100, offset: 100 });
  assert.deepEqual(pagination({ page: "0", limit: "0" }), { page: 1, limit: 10, offset: 0 });
  assert.deepEqual(pagination({ page: "-3", limit: "-3" }), { page: 1, limit: 1, offset: 0 });
  assert.deepEqual(pagination(), { page: 1, limit: 10, offset: 0 });
  // pecahan dibulatkan ke bawah sehingga OFFSET/LIMIT selalu bilangan bulat
  assert.deepEqual(pagination({ page: "1.5", limit: "7" }), { page: 1, limit: 7, offset: 0 });
});

test("parseOptionalInt: nilai sah, bukan bilangan bulat, dan di luar rentang", () => {
  assert.equal(parseOptionalInt(undefined), null);
  assert.equal(parseOptionalInt(null), null);
  assert.equal(parseOptionalInt(""), null);
  assert.equal(parseOptionalInt("2026"), 2026);
  assert.equal(parseOptionalInt("1e3"), 1000);
  assert.equal(parseOptionalInt("1.5"), null);
  assert.equal(parseOptionalInt("abc"), null);
  assert.equal(parseOptionalInt(String(INT4_MAX)), INT4_MAX);
  for (const value of ["2147483648", "-2147483649", "100000000000000000000", "-100000000000000000000", "1e20"]) {
    assert.throws(() => parseOptionalInt(value), (error) => error.status === 422, value);
  }
});

test("parseSearchId: angka panjang pada pencarian teks tidak melempar galat", () => {
  assert.equal(parseSearchId("123"), 123);
  assert.equal(parseSearchId("0"), null);
  assert.equal(parseSearchId("-4"), null);
  assert.equal(parseSearchId("abc"), null);
  assert.equal(parseSearchId("12345678901234567890"), null);
  assert.equal(parseSearchId("2147483648"), null);
  assert.equal(parseSearchId(undefined), null);
  assert.ok(isInt4(parseSearchId(String(INT4_MAX))));
});

function runParam(middleware, req, value) {
  let outcome;
  middleware(req, {}, (error) => { outcome = { called: true, error }; }, value, "id");
  return outcome;
}

test("routeIdParam: ID tidak valid dengan kredensial -> 404 tanpa menyentuh rute", () => {
  const middleware = routeIdParam();
  for (const value of INVALID_ROUTE_IDS) {
    for (const headers of [{ authorization: "Bearer x" }, { cookie: "sesi=abc" }]) {
      const outcome = runParam(middleware, { headers }, value);
      assert.equal(outcome.called, true);
      assert.equal(outcome.error?.status, 404, JSON.stringify(value));
      assert.equal(outcome.error.message, "Data tidak ditemukan");
    }
  }
});

test("routeIdParam: permintaan anonim dibiarkan lewat agar authenticate tetap menjawab 401", () => {
  const outcome = runParam(routeIdParam(), { headers: {} }, "abc");
  assert.equal(outcome.called, true);
  assert.equal(outcome.error, undefined);
});

test("routeIdParam: ID sah dilewatkan; bigint memakai batas int8", () => {
  assert.equal(runParam(routeIdParam(), { headers: { authorization: "Bearer x" } }, "17").error, undefined);
  assert.equal(runParam(routeIdParam(), { headers: { authorization: "Bearer x" } }, "2147483648").error?.status, 404);
  assert.equal(runParam(routeIdParam({ bigint: true }), { headers: { authorization: "Bearer x" } }, "2147483648").error, undefined);
});

test("requireRouteId memvalidasi parameter bernama pada rute tertentu", () => {
  const middleware = requireRouteId("id", { bigint: true });
  let result;
  middleware({ params: { id: "abc" } }, {}, (error) => { result = error; });
  assert.equal(result?.status, 404);
  middleware({ params: { id: "42" } }, {}, (error) => { result = error; });
  assert.equal(result, undefined);
  middleware({ params: {} }, {}, (error) => { result = error; });
  assert.equal(result?.status, 404);
});

test("rejectNulCharacters menolak NUL pada body dan query dengan 400", () => {
  const cases = [
    { body: { identifier: "admin\u0000", password: "x" }, query: {} },
    { body: {}, query: { search: "a\u0000b" } },
    { body: { nested: [{ deep: "x\u0000" }] }, query: {} }
  ];
  for (const req of cases) {
    let result;
    rejectNulCharacters(req, {}, (error) => { result = error; });
    assert.equal(result?.status, 400);
  }
  let clean;
  rejectNulCharacters({ body: { identifier: "admin" }, query: { page: "1" } }, {}, (error) => { clean = error; });
  assert.equal(clean, undefined);
  rejectNulCharacters({ body: undefined, query: undefined }, {}, (error) => { clean = error; });
  assert.equal(clean, undefined);
});

function runErrorHandler(error) {
  const res = {
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  errorHandler(error, { requestId: "req-test", method: "GET", path: "/x" }, res, () => undefined);
  return res;
}

test("error handler memetakan galat PostgreSQL kelas 22 ke 400 generik tanpa membocorkan pesan SQL", () => {
  mock.method(console, "warn", () => undefined);
  mock.method(console, "error", () => undefined);
  try {
    for (const code of ["22P02", "22003", "22021", "22001"]) {
      const error = Object.assign(new Error('value "100000000000000000000" is out of range for type integer'), { code });
      const res = runErrorHandler(error);
      assert.equal(res.statusCode, 400, code);
      assert.equal(res.body.message, "Permintaan tidak valid");
      assert.ok(!JSON.stringify(res.body).includes("100000000000000000000"), "nilai masukan tidak boleh bocor");
      assert.ok(!("stack" in res.body) && !("error" in res.body));
    }
  } finally {
    mock.restoreAll();
  }
});

test("error handler tidak mengubah galat yang sudah punya status maupun galat kelas lain", () => {
  mock.method(console, "warn", () => undefined);
  mock.method(console, "error", () => undefined);
  try {
    const notFound = runErrorHandler(Object.assign(new Error("Data tidak ditemukan"), { status: 404 }));
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.body.message, "Data tidak ditemukan");
    // 23505 (unique violation) bukan kelas 22: tetap diperlakukan sebagai galat server
    const unique = runErrorHandler(Object.assign(new Error("duplicate key"), { code: "23505" }));
    assert.equal(unique.statusCode, 500);
    assert.equal(unique.body.message, "Terjadi kesalahan server");
    // kode galat Node (bukan SQLSTATE) juga tidak boleh terpetakan
    const reset = runErrorHandler(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    assert.equal(reset.statusCode, 500);
  } finally {
    mock.restoreAll();
  }
});

// ---- Pemeriksaan statis: mencegah rute :id baru lolos tanpa validasi ----

const ROUTERS_WITH_ID_PARAM = ["archives", "disposals", "dispositions", "notifications", "users", "loans"];

test("setiap router dengan parameter :id memasang router.param(\"id\", routeIdParam())", () => {
  for (const name of ROUTERS_WITH_ID_PARAM) {
    const source = readSource(`src/routes/${name}.js`);
    assert.match(source, /router\.param\("id", routeIdParam\(\)\)/, `${name}.js`);
  }
  assert.match(readSource("src/routes/loans.js"), /router\.param\("extensionId", routeIdParam\(\)\)/);
});

test("rute security events/:id/status memvalidasi id sebelum menyentuh basis data", () => {
  assert.match(readSource("src/routes/security.js"), /"\/events\/:id\/status",\s+requireRouteId\("id", \{ bigint: true \}\)/);
});

test("seluruh file rute dengan :id sudah tercakup (tidak ada router baru yang terlewat)", () => {
  const covered = new Set([...ROUTERS_WITH_ID_PARAM, "security", "auth"]);
  const routeFiles = fs.readdirSync(`${apiDirectory}src/routes`).filter((file) => file.endsWith(".js"));
  for (const file of routeFiles) {
    const source = readSource(`src/routes/${file}`);
    if (/"\/[^"]*:[A-Za-z]+/.test(source)) {
      assert.ok(covered.has(file.replace(/\.js$/, "")), `${file} memakai parameter rute tetapi belum ditinjau`);
    }
  }
});

test("server.js memasang penjaga NUL setelah body parser dan sebelum rute", () => {
  const source = readSource("src/server.js");
  const urlencoded = source.indexOf("express.urlencoded");
  const guard = source.indexOf("app.use(rejectNulCharacters)");
  const firstRoute = source.indexOf('app.get("/api/health"');
  assert.ok(urlencoded > 0 && guard > urlencoded && firstRoute > guard);
});

test("skema zod untuk ID pada body dibatasi ke rentang int4", () => {
  assert.match(readSource("src/routes/dispositions.js"), /archiveId: z\.coerce\.number\(\)\.int\(\)\.positive\(\)\.max\(INT4_MAX\)/);
  assert.match(readSource("src/routes/dispositions.js"), /positive\(\)\.max\(INT4_MAX\)\.optional\(\)/);
  assert.match(readSource("src/routes/users.js"), /positive\(\)\.max\(INT4_MAX\)\.optional\(\)/);
});
