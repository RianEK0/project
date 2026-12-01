import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apiOriginFrom, buildContentSecurityPolicy, generateNonce, prepareCsp } from "../lib/csp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => fs.readFileSync(path.resolve(here, "..", file), "utf8");
const directive = (csp, name) => csp.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `)) || "";

test("script-src memakai nonce dan strict-dynamic tanpa unsafe-inline", () => {
  const nonce = generateNonce();
  const csp = buildContentSecurityPolicy({ nonce, isDev: false, apiOrigin: "http://localhost:4000" });
  const script = directive(csp, "script-src");
  assert.match(script, new RegExp(`'nonce-${nonce.replace(/[+/=]/g, "\\$&")}'`));
  assert.match(script, /'strict-dynamic'/);
  assert.doesNotMatch(script, /'unsafe-inline'/);
  assert.doesNotMatch(script, /'unsafe-eval'/, "produksi tidak memerlukan unsafe-eval");
});

test("mode pengembangan menambah unsafe-eval dan websocket, produksi tidak", () => {
  const nonce = generateNonce();
  const dev = buildContentSecurityPolicy({ nonce, isDev: true, apiOrigin: "http://localhost:4000" });
  const prod = buildContentSecurityPolicy({ nonce, isDev: false, apiOrigin: "http://localhost:4000" });
  assert.match(directive(dev, "script-src"), /'unsafe-eval'/);
  assert.match(directive(dev, "connect-src"), /ws: wss:/);
  assert.doesNotMatch(prod, /unsafe-eval|ws:/);
});

test("direktif pengaman lain dipertahankan seperti sebelumnya", () => {
  const csp = buildContentSecurityPolicy({ nonce: generateNonce(), apiOrigin: "http://localhost:4000" });
  for (const expected of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'", "frame-src 'self' blob:", "img-src 'self' data: blob:"]) {
    assert.ok(csp.split("; ").includes(expected), `hilang: ${expected}`);
  }
  assert.match(directive(csp, "connect-src"), /^connect-src 'self' http:\/\/localhost:4000$/);
  // batasan yang diketahui dan didokumentasikan
  assert.match(directive(csp, "style-src"), /'unsafe-inline'/);
  assert.doesNotMatch(csp, /upgrade-insecure-requests/, "lab berjalan di HTTP; direktif ini akan merusak muatan sumber daya");
});

test("nonce unik per permintaan, acak, dan bentuknya aman untuk header", () => {
  const nonces = new Set(Array.from({ length: 200 }, () => generateNonce()));
  assert.equal(nonces.size, 200);
  for (const nonce of nonces) {
    assert.match(nonce, /^[A-Za-z0-9+/]{22}==$/);
    assert.equal(Buffer.from(nonce, "base64").length, 16);
  }
});

test("nonce tidak valid ditolak sehingga tidak bisa menyisipkan direktif lain", () => {
  for (const bad of ["", undefined, "abc", "x'; script-src *; '", "a".repeat(15), "AAAAAAAAAAAAAAAA' 'unsafe-inline"]) {
    assert.throws(() => buildContentSecurityPolicy({ nonce: bad }), /nonce CSP tidak valid/);
  }
});

test("prepareCsp memasang nonce dan CSP yang sama pada header permintaan dan tidak mengubah header asli", () => {
  const original = new Headers({ cookie: "a=b", "x-nonce": "dipalsukan" });
  const { nonce, csp, requestHeaders } = prepareCsp(original, { apiOrigin: "http://localhost:4000" });
  assert.equal(requestHeaders.get("x-nonce"), nonce, "x-nonce dari klien ditimpa");
  assert.equal(requestHeaders.get("content-security-policy"), csp);
  assert.equal(requestHeaders.get("cookie"), "a=b");
  assert.equal(original.get("x-nonce"), "dipalsukan");
  assert.ok(csp.includes(`'nonce-${nonce}'`));
});

test("asal API hanya dari alamat http(s) mutlak; kosong atau relatif tidak menambah asal", () => {
  assert.equal(apiOriginFrom("https://api.contoh.id/api"), "https://api.contoh.id");
  assert.equal(apiOriginFrom("http://localhost:4000/api"), "http://localhost:4000");
  for (const nilai of [undefined, "", "/api", "api", "//api.contoh.id/api", "javascript:alert(1)", "ftp://api.contoh.id", "http://", null, 42]) {
    assert.equal(apiOriginFrom(nilai), "", "harus kosong: " + String(nilai));
  }
});

test("produksi dengan API satu asal: connect-src hanya 'self', tanpa alamat pengembangan", () => {
  for (const nilai of [undefined, "", "/api"]) {
    const prod = buildContentSecurityPolicy({ nonce: generateNonce(), apiOrigin: apiOriginFrom(nilai) });
    assert.equal(directive(prod, "connect-src"), "connect-src 'self'");
    assert.doesNotMatch(prod, /localhost|127[.]0[.]0[.]1/);
  }
  const dev = buildContentSecurityPolicy({ nonce: generateNonce(), isDev: true, apiOrigin: apiOriginFrom(undefined) });
  assert.equal(directive(dev, "connect-src"), "connect-src 'self' ws: wss:");
  const jauh = buildContentSecurityPolicy({ nonce: generateNonce(), apiOrigin: apiOriginFrom("https://api.contoh.id/api") });
  assert.equal(directive(jauh, "connect-src"), "connect-src 'self' https://api.contoh.id");
  assert.equal(directive(prepareCsp(new Headers()).csp, "connect-src"), "connect-src 'self'");
});

test("proxy.js mengecualikan /api dan statis, memakai prepareCsp, dan memasang CSP pada respons", () => {
  const proxy = read("proxy.js");
  assert.match(proxy, /export function proxy\(request\)/);
  assert.match(proxy, /prepareCsp\(request\.headers/);
  assert.match(proxy, /NextResponse\.next\(\{ request: \{ headers: requestHeaders \} \}\)/);
  assert.match(proxy, /response\.headers\.set\("Content-Security-Policy", csp\)/);
  assert.match(proxy, /\(\(\?!api\|_next\/static\|_next\/image\|favicon\.ico\)\.\*\)/);
});

test("next.config.mjs tidak lagi menetapkan CSP statis (akan bentrok dengan CSP bernonce) tetapi tetap memasang header lain", () => {
  const config = read("next.config.mjs");
  assert.doesNotMatch(config, /key:\s*"Content-Security-Policy"/);
  assert.doesNotMatch(config, /unsafe-inline/);
  for (const header of ["Referrer-Policy", "X-Content-Type-Options", "X-Frame-Options", "Permissions-Policy", "Strict-Transport-Security"]) {
    assert.match(config, new RegExp(header));
  }
});

test("layout akar memaksa render dinamis agar nonce dapat dipasang", () => {
  const layout = read("app/layout.jsx");
  assert.match(layout, /import \{ connection \} from "next\/server"/);
  assert.match(layout, /export default async function RootLayout/);
  assert.match(layout, /await connection\(\)/);
});

test("tidak ada sink skrip inline di kode antarmuka yang akan diblokir CSP", () => {
  const roots = ["app", "components"];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.resolve(here, "..", dir), { withFileTypes: true })) {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(relative);
      else if (/\.(jsx?|mjs)$/.test(entry.name) && /dangerouslySetInnerHTML|<script|next\/script|eval\(|new Function\(/.test(read(relative))) offenders.push(relative);
    }
  };
  roots.forEach(walk);
  assert.deepEqual(offenders, []);
});
