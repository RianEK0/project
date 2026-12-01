import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("T11-19 UI: halaman Laporkan Insiden mengirim kategori, uraian, dan ID arsip opsional ke API", () => {
  const page = read("app/(app)/incident-report/page.jsx");
  assert.match(page, /apiFetch\("\/security\/incidents"/);
  assert.match(page, /minLength=\{10\}/);
  assert.match(page, /maxLength=\{2000\}/);
  assert.match(page, /kata sandi, kode OTP/);
});

test("T11-19 UI: menu Laporkan Insiden tersedia untuk semua peran", () => {
  assert.match(read("components/AppShell.jsx"), /\{ href: "\/incident-report", label: "Laporkan Insiden", icon: ShieldAlert \}/);
});

test("T11-19 UI: notifikasi laporan insiden membuka Audit Log", () => {
  assert.match(read("app/(app)/notifications/page.jsx"), /notification\.type === "security_incident"\)\s*\{\s*return "\/audit-logs";/);
});
