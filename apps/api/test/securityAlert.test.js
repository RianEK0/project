import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("skrip peringatan: penerima Admin/Inspektur, tipe security_incident, nama unit disaring, journal lebih dulu", async () => {
  const source = await read("../scripts/securityAlert.js");
  assert.match(source, /role IN \('Admin', 'Inspektur'\)/);
  assert.match(source, /type: "security_incident"/);
  assert.ok(source.includes('.replace(/[^A-Za-z0-9@._:-]/g, "")'), "nama unit harus disaring");
  assert.ok(source.indexOf("console.error(`SECURITY_ALERT unit=") < source.indexOf("await query("), "baris journal harus sebelum akses basis data");
  assert.match(source, /process\.exit\(code\);\s*$/);
});

test("unit anchor dan backup memicu peringatan saat gagal", async () => {
  for (const name of ["sipadi-audit-anchor.service", "sipadi-offsite-backup.service"]) {
    assert.match(await read(`../../../deploy/systemd/${name}`), /^OnFailure=sipadi-alert@%n\.service$/m, name);
  }
  const alert = await read("../../../deploy/systemd/sipadi-alert@.service");
  assert.match(alert, /^Type=oneshot$/m);
  assert.match(alert, /^ExecStart=\/usr\/bin\/node scripts\/securityAlert\.js %i$/m);
});
