import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../src/routes/security.js", import.meta.url), "utf8");

test("T11-19: rute laporan insiden terbuka untuk semua pengguna yang login (didaftarkan sebelum authorize peran keamanan)", () => {
  const route = src.indexOf('"/incidents"');
  const guard = src.indexOf("router.use(authenticate, authorize(...SECURITY_ROLES));");
  assert.ok(route > 0 && guard > 0 && route < guard, "rute /incidents berada sebelum pembatas peran");
  assert.match(src.slice(route, route + 200), /authenticate,\s*incidentReportRateLimit,\s*validateBody\(incidentReportSchema\)/);
});

test("T11-19: kategori mengikuti daftar pelaporan insiden di /terms dan uraian dibatasi 10-2000 karakter", () => {
  for (const k of ["perangkat_hilang", "phishing", "akses_tidak_sah", "salah_kirim", "kebocoran_data", "lainnya"]) assert.ok(src.includes(k + ":"), k);
  assert.match(src, /description: z\.string\(\)\.trim\(\)\.min\(10\)\.max\(2000\)/);
});

test("T11-19: laporan dicatat di audit log dan dikirim ke Admin/Inspektur aktif sebagai notifikasi security_incident", () => {
  assert.match(src, /action: "SECURITY_INCIDENT_REPORTED"/);
  assert.match(src, /is_active = TRUE AND role = ANY\(\$1::text\[\]\)",\s*\[SECURITY_ROLES\]/);
  assert.match(src, /type: "security_incident"/);
});

test("T11-19: pengiriman dibatasi 10 laporan per jam per akun", () => {
  assert.match(src, /scope: "incident-report",\s*windowMs: 60 \* 60 \* 1000,\s*max: 10,\s*keyGenerator: \(req\) => "user:" \+ req\.user\.id/);
});
