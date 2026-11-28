import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const apiDirectory = fileURLToPath(new URL("..", import.meta.url));

function loadEnv(trustProxyHops) {
  const environment = { ...process.env, NODE_ENV: "development" };
  for (const name of ["TRUST_PROXY_HOPS", "MFA_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY", "FILE_ENCRYPTION_KEY"]) delete environment[name];
  if (trustProxyHops !== undefined) environment.TRUST_PROXY_HOPS = trustProxyHops;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import("./src/config/env.js").then(({ env }) => { console.log(JSON.stringify(env.trustProxy)); process.exit(0); }).catch((error) => { console.error(error.message); process.exit(2); });`
  ], { cwd: apiDirectory, env: environment, encoding: "utf8" });
  return { status: result.status, value: result.status === 0 ? JSON.parse(result.stdout.trim().split("\n").at(-1)) : null, stderr: result.stderr };
}

test("TRUST_PROXY_HOPS: tidak diatur atau kosong berarti 0 (tidak mempercayai header apa pun)", () => {
  assert.deepEqual([loadEnv(undefined).value, loadEnv("").value, loadEnv("   ").value], [0, 0, 0]);
});

test("TRUST_PROXY_HOPS: bilangan bulat 0 sampai 3 diterima apa adanya (spasi di tepi diabaikan)", () => {
  for (const [input, expected] of [["0", 0], ["1", 1], ["2", 2], ["3", 3], [" 2 ", 2]]) {
    const result = loadEnv(input);
    assert.equal(result.status, 0, `${JSON.stringify(input)}: ${result.stderr}`);
    assert.strictEqual(result.value, expected, JSON.stringify(input));
  }
});

test("TRUST_PROXY_HOPS: nilai tidak valid menggagalkan start, tidak dijepit diam-diam", () => {
  for (const input of ["4", "10", "-1", "1.5", "2.0", "abc", "1e1", "0x1", "true", "1,2", "٢"]) {
    const result = loadEnv(input);
    assert.equal(result.status, 2, JSON.stringify(input));
    assert.match(result.stderr, /TRUST_PROXY_HOPS harus bilangan bulat 0 sampai 3/);
  }
});

test("server.js memasang trust proxy dari env sebelum middleware dan listen memakai env.port (V2: semua antarmuka, Docker)", () => {
  const source = fs.readFileSync(`${apiDirectory}src/server.js`, "utf8");
  const trust = source.indexOf('app.set("trust proxy", env.trustProxy)');
  const firstMiddleware = source.indexOf("app.use(helmet())");
  assert.ok(trust > 0 && trust < firstMiddleware, "trust proxy harus diatur sebelum middleware pertama");
  // V2 (Keputusan 3b): bind ke semua antarmuka disengaja (Docker); isolasi lewat jaringan Docker dan firewall.
  assert.match(source, /server\.listen\(env\.port[,)]/);
});

test("kunci pembatas laju dan pemblokiran memakai req.ip (hasil trust proxy), bukan header mentah", () => {
  const source = fs.readFileSync(`${apiDirectory}src/middleware/security.js`, "utf8");
  assert.ok(!/headers\[["']x-forwarded-for["']\]|headers\.x-forwarded-for/i.test(source), "X-Forwarded-For tidak boleh dibaca langsung");
  assert.match(source, /keyGenerator: \(req\) => `\$\{req\.ip \|\| "unknown"\}:\$\{String\(req\.body\?\.identifier/);
});
