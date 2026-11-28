import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbDir = path.resolve(here, "../db");
const hardeningDir = path.join(dbDir, "hardening");
const migration = fs.readFileSync(path.join(hardeningDir, "001_append_only_logs.sql"), "utf8");
const migrationCode = migration.replace(/--.*$/gm, "");
const rollback = fs.readFileSync(path.join(hardeningDir, "001_append_only_logs.rollback.sql"), "utf8");

const PURE_INSERT = ["archive_lifecycle_logs", "archive_location_logs", "data_egress_events", "disposition_history"];

test("migrasi append-only: mencakup enam tabel dan tidak menyentuh audit_logs maupun data_egress_holds", () => {
  for (const table of [...PURE_INSERT, "security_events", "archive_loan_histories"]) {
    assert.match(migration, new RegExp(`ON ${table}\\b`), `trigger untuk ${table} tidak ada`);
  }
  assert.doesNotMatch(migrationCode, /audit_logs/i);
  assert.doesNotMatch(migrationCode, /data_egress_holds/);
  assert.doesNotMatch(migrationCode, /\b(DROP|TRUNCATE|ALTER)\s+TABLE\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b/i, "migrasi tidak boleh mengubah data atau struktur");
});

test("migrasi append-only: idempotent dan atomik; rollback hanya menghapus yang dibuatnya", () => {
  assert.match(migration, /^BEGIN;/m);
  assert.match(migration, /^COMMIT;/m);
  const creates = [...migration.matchAll(/CREATE TRIGGER (\w+)/g)].map((m) => m[1]);
  const dynamicCreates = [...migration.matchAll(/CREATE TRIGGER (trg_\w+)/g)].map((m) => m[1]);
  for (const name of new Set([...creates, ...dynamicCreates])) {
    assert.match(migration, new RegExp(`DROP TRIGGER IF EXISTS ${name}\\b`), `${name} harus idempotent`);
    assert.match(rollback, new RegExp(`DROP TRIGGER IF EXISTS ${name}\\b`), `${name} harus dibatalkan oleh rollback`);
  }
  assert.doesNotMatch(rollback, /audit_logs/);
});

test("migrasi append-only: TRUNCATE ditolak pada keenam tabel (statement-level) dan dibatalkan oleh rollback", () => {
  for (const table of [...PURE_INSERT, "security_events", "archive_loan_histories"]) {
    assert.match(migrationCode, new RegExp(`BEFORE TRUNCATE ON ${table}\\s+FOR EACH STATEMENT`), `TRUNCATE ${table} belum dilindungi`);
    assert.match(rollback, new RegExp(`DROP TRIGGER IF EXISTS trg_${table}_no_truncate ON ${table}`));
  }
});

test("kode aplikasi hanya melakukan UPDATE sah pada tabel yang dibatasi (kolom yang diizinkan)", () => {
  const srcDir = path.resolve(here, "../src");
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) files.push(full);
    }
  };
  walk(srcDir);
  const source = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");

  for (const table of PURE_INSERT) {
    assert.doesNotMatch(source, new RegExp(`(UPDATE|DELETE FROM)\\s+${table}\\b`), `${table} tidak boleh di-UPDATE/DELETE aplikasi`);
  }
  const eventUpdates = [...source.matchAll(/UPDATE security_events\s+SET([\s\S]*?)WHERE/g)];
  assert.ok(eventUpdates.length >= 1);
  for (const [, setClause] of eventUpdates) {
    const columns = [...setClause.matchAll(/(?<![\w$])([a-z_][a-z0-9_]*)\s*=(?!=)/g)].map((m) => m[1]);
    for (const column of columns) assert.ok(["status", "reviewed_by", "reviewed_at"].includes(column), `kolom ${column} tidak diizinkan`);
  }
  const loanUpdates = [...source.matchAll(/UPDATE archive_loan_histories\s+SET([\s\S]*?)WHERE/g)];
  for (const [, setClause] of loanUpdates) {
    const columns = [...setClause.matchAll(/(?<![\w$])([a-z_][a-z0-9_]*)\s*=(?!=)/g)].map((m) => m[1]);
    for (const column of columns) assert.ok(!["id", "loan_id", "created_at"].includes(column), `kolom ${column} dikunci`);
  }
});

// Uji perilaku di PostgreSQL sungguhan. Jalankan dengan, mis.:
//   SIPADI_TEST_PSQL="psql -h /tmp/pgmig -p 55432 -U postgres" node --test test/appendOnlyLogs.test.js
const psqlCommand = process.env.SIPADI_TEST_PSQL;
const SEED = `
INSERT INTO organization_units(name, code, unit_type) VALUES ('Unit Uji','UU','Inspektorat');
INSERT INTO users(name, username, email, password_hash, role, unit_id) VALUES ('Uji Satu','uji1','uji1@contoh.id','x','Admin',(SELECT id FROM organization_units LIMIT 1));
INSERT INTO archives(title, document_number, unit_id, document_type, file_type, year, status) VALUES ('Arsip Uji','001',(SELECT id FROM organization_units LIMIT 1),'Surat','pdf',2026,'Draft');
INSERT INTO archive_loans(archive_id, user_id, reason) VALUES ((SELECT id FROM archives LIMIT 1),(SELECT id FROM users LIMIT 1),'uji');
INSERT INTO archive_loan_histories(loan_id, archive_id, user_id, reason) VALUES ((SELECT id FROM archive_loans LIMIT 1),(SELECT id FROM archives LIMIT 1),(SELECT id FROM users LIMIT 1),'uji');
INSERT INTO archive_lifecycle_logs(archive_id, stage) VALUES ((SELECT id FROM archives LIMIT 1),'dibuat');
INSERT INTO archive_location_logs(archive_id) VALUES ((SELECT id FROM archives LIMIT 1));
INSERT INTO data_egress_events(user_id, operation, weight) VALUES ((SELECT id FROM users LIMIT 1),'export',1);
INSERT INTO dispositions(archive_id, note, deadline, status, to_user_id) VALUES ((SELECT id FROM archives LIMIT 1),'uji','2026-12-31','Dikirim',(SELECT id FROM users LIMIT 1));
INSERT INTO disposition_history(disposition_id, status) VALUES ((SELECT id FROM dispositions LIMIT 1),'Dikirim');
INSERT INTO security_events(event_type, severity, ip_address) VALUES ('UJI','low','127.0.0.1');
`;

test("append-only di PostgreSQL sungguhan: kontrol gagal sebelum, lulus sesudah, alur sah tetap jalan", { skip: psqlCommand ? false : "set SIPADI_TEST_PSQL untuk menjalankan uji PostgreSQL" }, () => {
  const [bin, ...baseArgs] = psqlCommand.split(/\s+/);
  const dbName = `sipadi_append_${process.pid}`;
  const run = (db, args, input) => spawnSync(bin, [...baseArgs, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-At", ...args], { encoding: "utf8", input });
  const must = (result, label) => assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  must(run("postgres", ["-c", `CREATE DATABASE ${dbName}`]), "buat database");
  try {
    must(run(dbName, ["-f", path.join(dbDir, "schema.sql")]), "schema.sql");
    must(run(dbName, [], SEED), "data uji");
    const verifyFile = path.join(hardeningDir, "001_append_only_logs.verify.sql");

    const before = run(dbName, ["-f", verifyFile]);
    must(before, "verifikasi sebelum");
    assert.match(before.stdout, /FAIL=([1-9]\d*)/, "kontrol: sebelum migrasi harus ada butir FAIL");

    must(run(dbName, ["-f", path.join(hardeningDir, "001_append_only_logs.sql")]), "migrasi");
    must(run(dbName, ["-f", path.join(hardeningDir, "001_append_only_logs.sql")]), "migrasi ulang (idempotent)");
    const after = run(dbName, ["-f", verifyFile]);
    must(after, "verifikasi sesudah");
    assert.match(after.stdout, /FAIL=0 NOT TESTED=0/);
    assert.match(after.stdout, /PASS=(2\d|3\d)/);
    for (const table of [...PURE_INSERT, "security_events", "archive_loan_histories"]) {
      assert.match(after.stdout, new RegExp(`TRUNCATE ${table} CASCADE ditolak\\s*\\|\\s*PASS`));
    }

    // SQL asli aplikasi: alur sah tetap berjalan, tampering ditolak, INSERT tetap bisa
    const legit = run(dbName, [], `
      UPDATE security_events SET status='reviewed', reviewed_by=1, reviewed_at=NOW() WHERE id=(SELECT min(id) FROM security_events);
      UPDATE archive_loan_histories SET archive_id=archive_id,user_id=user_id,reason='r',status='Disetujui',notes=NULL,approved_by=NULL,approved_at=NULL,loan_date=NULL,loan_deadline=NULL,return_notes=NULL,returned_by=NULL,returned_at=NULL,updated_at=NOW() WHERE id=(SELECT min(id) FROM archive_loan_histories);
      INSERT INTO archive_lifecycle_logs(archive_id,stage) VALUES ((SELECT id FROM archives LIMIT 1),'uji2');
    `);
    must(legit, "alur sah");
    const tamper = run(dbName, ["-c", "UPDATE archive_lifecycle_logs SET stage='x'"]);
    assert.notEqual(tamper.status, 0);
    assert.match(tamper.stderr, /append-only/);
    const truncateCascade = run(dbName, ["-c", "TRUNCATE archives CASCADE"]);
    assert.notEqual(truncateCascade.status, 0, "TRUNCATE ... CASCADE dari tabel induk harus ikut ditolak");
    assert.match(truncateCascade.stderr, /append-only/);

    // audit_logs tidak disentuh
    const auditTriggers = run(dbName, ["-c", "SELECT tgname FROM pg_trigger WHERE tgrelid='audit_logs'::regclass AND NOT tgisinternal ORDER BY 1"]);
    assert.equal(auditTriggers.stdout.trim().split("\n").join(","), "trg_audit_logs_append_only,trg_audit_logs_no_truncate,trg_audit_logs_signed_insert");

    must(run(dbName, ["-f", path.join(hardeningDir, "001_append_only_logs.rollback.sql")]), "rollback");
    const rolled = run(dbName, ["-f", verifyFile]);
    assert.match(rolled.stdout, /FAIL=([1-9]\d*)/, "setelah rollback kontrol kembali gagal");
  } finally {
    run("postgres", ["-c", `DROP DATABASE IF EXISTS ${dbName}`]);
  }
});

// Kasus nyata VM lab: archive_lifecycle_logs dan archive_location_logs KOSONG. Verifikasi harus tetap menguji UPDATE/DELETE
// dengan satu baris uji sementara (dibatalkan), bukan melaporkan NOT TESTED; dan kontrol harus gagal bila trigger tidak ada.
test("verifikasi append-only pada tabel log kosong: baris uji sementara, lulus bila terlindungi, FAIL bila trigger hilang", { skip: psqlCommand ? false : "set SIPADI_TEST_PSQL untuk menjalankan uji PostgreSQL" }, () => {
  const [bin, ...baseArgs] = psqlCommand.split(/\s+/);
  const dbName = `sipadi_append_empty_${process.pid}`;
  const run = (db, args, input) => spawnSync(bin, [...baseArgs, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-At", ...args], { encoding: "utf8", input });
  const must = (result, label) => assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  must(run("postgres", ["-c", `CREATE DATABASE ${dbName}`]), "buat database");
  try {
    must(run(dbName, ["-f", path.join(dbDir, "schema.sql")]), "schema.sql");
    const seedTanpaDuaTabel = SEED.split("\n").filter((line) => !/archive_lifecycle_logs|archive_location_logs/.test(line)).join("\n");
    must(run(dbName, [], seedTanpaDuaTabel), "data uji tanpa dua tabel log");
    assert.equal(run(dbName, ["-c", "SELECT (SELECT count(*) FROM archive_lifecycle_logs) + (SELECT count(*) FROM archive_location_logs)"]).stdout.trim(), "0");
    must(run(dbName, ["-f", path.join(hardeningDir, "001_append_only_logs.sql")]), "migrasi");
    const verifyFile = path.join(hardeningDir, "001_append_only_logs.verify.sql");
    const after = run(dbName, ["-f", verifyFile]);
    must(after, "verifikasi");
    assert.match(after.stdout, /RINGKASAN: PASS=35 FAIL=0 NOT TESTED=0/);
    assert.match(after.stdout, /UPDATE archive_lifecycle_logs ditolak\s*\|\s*PASS/);
    assert.match(after.stdout, /UPDATE archive_location_logs ditolak\s*\|\s*PASS/);
    // baris uji tidak boleh tersisa
    assert.equal(run(dbName, ["-c", "SELECT (SELECT count(*) FROM archive_lifecycle_logs) + (SELECT count(*) FROM archive_location_logs)"]).stdout.trim(), "0");
    // kontrol negatif: tanpa trigger, butir perilaku pada tabel kosong harus FAIL (bukan NOT TESTED)
    must(run(dbName, ["-c", "DROP TRIGGER trg_archive_lifecycle_logs_append_only ON archive_lifecycle_logs"]), "hapus trigger");
    const mutated = run(dbName, ["-f", verifyFile]);
    must(mutated, "verifikasi mutan");
    assert.match(mutated.stdout, /UPDATE archive_lifecycle_logs ditolak\s*\|\s*FAIL/);
    assert.match(mutated.stdout, /FAIL=([1-9]\d*)/);
  } finally {
    run("postgres", ["-c", `DROP DATABASE IF EXISTS ${dbName}`]);
  }
});

// Skema penuh dengan SEMUA tabel kosong (tanpa data uji). Tabel log bergantung pada pembatas CHECK (mis. severity, weight, "salah satu
// dari dua kolom terisi") dan rantai kunci asing; baris uji sementara harus tetap dapat disisipkan, dan tidak boleh ada yang tersisa.
test("verifikasi append-only pada skema penuh tanpa data: CHECK dan kunci asing bertingkat tetap teruji (PASS=35), tanpa sisa baris", { skip: psqlCommand ? false : "set SIPADI_TEST_PSQL untuk menjalankan uji PostgreSQL" }, () => {
  const [bin, ...baseArgs] = psqlCommand.split(/\s+/);
  const dbName = `sipadi_append_nodata_${process.pid}`;
  const run = (db, args, input) => spawnSync(bin, [...baseArgs, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-At", ...args], { encoding: "utf8", input });
  const must = (result, label) => assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  must(run("postgres", ["-c", `CREATE DATABASE ${dbName}`]), "buat database");
  try {
    must(run(dbName, ["-f", path.join(dbDir, "schema.sql")]), "schema.sql");
    const hitungSemua = "SELECT sum(c) FROM (SELECT count(*) c FROM security_events UNION ALL SELECT count(*) FROM archive_loan_histories UNION ALL SELECT count(*) FROM data_egress_events UNION ALL SELECT count(*) FROM disposition_history UNION ALL SELECT count(*) FROM dispositions UNION ALL SELECT count(*) FROM archives UNION ALL SELECT count(*) FROM users UNION ALL SELECT count(*) FROM organization_units UNION ALL SELECT count(*) FROM archive_lifecycle_logs UNION ALL SELECT count(*) FROM archive_location_logs) t";
    assert.equal(run(dbName, ["-c", hitungSemua]).stdout.trim(), "0");
    must(run(dbName, ["-f", path.join(hardeningDir, "001_append_only_logs.sql")]), "migrasi");
    const verifyFile = path.join(hardeningDir, "001_append_only_logs.verify.sql");
    const after = run(dbName, ["-f", verifyFile]);
    must(after, "verifikasi");
    assert.match(after.stdout, /RINGKASAN: PASS=35 FAIL=0 NOT TESTED=0/);
    assert.equal(run(dbName, ["-c", hitungSemua]).stdout.trim(), "0", "baris uji tidak boleh tersisa");
    // kontrol negatif pada tabel yang bergantung pada CHECK
    must(run(dbName, ["-c", "DROP TRIGGER trg_security_events_no_delete ON security_events"]), "hapus trigger");
    const mutated = run(dbName, ["-f", verifyFile]);
    must(mutated, "verifikasi mutan");
    assert.match(mutated.stdout, /security_events: DELETE ditolak\s*\|\s*FAIL/);
  } finally {
    run("postgres", ["-c", `DROP DATABASE IF EXISTS ${dbName}`]);
  }
});
