import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_TABLES,
  BackupValidationError,
  RESTORE_TABLES,
  assertNoDrasticShrink,
  backupTableChecksum,
  decodeBackupValue,
  exportBackup,
  restoreBackup,
  restoreRows,
  validateBackupPayload
} from "../src/services/systemBackup.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbDir = path.resolve(here, "../db");
const systemRoute = fs.readFileSync(path.resolve(here, "../src/routes/system.js"), "utf8");

// ---------- data contoh tanpa database ----------

const COLUMN_TYPES = {
  users: { id: "integer", name: "text", created_at: "timestamp with time zone" },
  passkey_credentials: { id: "bigint", public_key: "bytea", transports: "jsonb" },
  archives: { id: "integer", archive_date: "date" }
};

function makePayload(overrides = {}) {
  const rows = {
    users: [{ id: 1, name: "Uji", created_at: "2026-01-02T03:04:05.123456Z" }],
    passkey_credentials: [{ id: "1", public_key: "0001ff", transports: "[]" }],
    archives: [{ id: 1, archive_date: "2026-03-01" }]
  };
  const data = {};
  const columns = {};
  const counts = {};
  const checksums = {};
  for (const table of BACKUP_TABLES) {
    data[table] = rows[table] ? structuredClone(rows[table]) : [];
    columns[table] = COLUMN_TYPES[table] || { id: "integer" };
    counts[table] = data[table].length;
    checksums[table] = backupTableChecksum(data[table]);
  }
  return { app: "SIPADI", version: BACKUP_FORMAT_VERSION, exportedAt: "2026-11-27T00:00:00.000Z", tables: [...BACKUP_TABLES], columns, counts, checksums, data, ...overrides };
}

// membuat payload yang konsisten kembali (jumlah/checksum dihitung ulang) setelah isi diubah sengaja
function reseal(payload) {
  for (const table of BACKUP_TABLES) {
    payload.counts[table] = payload.data[table].length;
    payload.checksums[table] = backupTableChecksum(payload.data[table]);
  }
  return payload;
}

function problemsOf(payload) {
  return validateBackupPayload(payload).join(" | ");
}

test("payload yang lengkap dan konsisten lolos validasi", () => {
  assert.deepEqual(validateBackupPayload(makePayload()), []);
});

test("validasi menolak muatan kosong, tidak lengkap, atau berformat lama", () => {
  assert.match(problemsOf(null), /bukan objek/);
  assert.match(problemsOf({ app: "SIPADI", data: {} }), /versi format kosong tidak didukung/);
  assert.match(problemsOf({ ...makePayload(), version: 1 }), /versi format 1 tidak didukung/);
  assert.match(problemsOf({ ...makePayload(), app: "LAIN" }), /bukan backup SIPADI/);
  // muatan lama yang mengosongkan tabel pada T10-23
  assert.notEqual(validateBackupPayload({ app: "SIPADI", version: BACKUP_FORMAT_VERSION, data: {} }).length, 0);

  const noUsers = makePayload();
  noUsers.data.users = [];
  assert.match(problemsOf(reseal(noUsers)), /tabel users kosong/);

  const allEmpty = makePayload();
  for (const table of BACKUP_TABLES) allEmpty.data[table] = [];
  const emptyProblems = problemsOf(reseal(allEmpty));
  assert.match(emptyProblems, /tidak memuat satu baris pun/);

  const missingTable = makePayload();
  delete missingTable.data.archives;
  assert.match(problemsOf(missingTable), /data tabel archives tidak ada/);

  const unlisted = makePayload();
  unlisted.tables = unlisted.tables.filter((table) => table !== "dispositions");
  assert.match(problemsOf(unlisted), /tabel dispositions tidak tercantum/);

  const extra = makePayload();
  extra.data.tabel_lain = [];
  assert.match(problemsOf(extra), /tabel tak dikenal tabel_lain/);
});

test("validasi mendeteksi isi yang berubah (jumlah, checksum, kolom)", () => {
  const count = makePayload();
  count.counts.users = 9;
  assert.match(problemsOf(count), /jumlah baris users tidak cocok/);

  const tampered = makePayload();
  tampered.data.users[0].name = "Diubah";
  assert.match(problemsOf(tampered), /checksum users tidak cocok/);

  const missingColumn = makePayload();
  delete missingColumn.data.users[0].name;
  assert.match(problemsOf(reseal(missingColumn)), /users\[0\] kolomnya tidak sama/);

  const extraColumn = makePayload();
  extraColumn.data.users[0].lain = 1;
  assert.match(problemsOf(reseal(extraColumn)), /users\[0\] kolomnya tidak sama/);
});

test("validasi memeriksa format bytea, date, timestamp, dan json", () => {
  const cases = [
    ["passkey_credentials", "public_key", "xyz", /public_key bukan nilai bytea/],
    ["passkey_credentials", "public_key", "abc", /public_key bukan nilai bytea/],
    ["passkey_credentials", "transports", "{bukan json", /transports bukan nilai jsonb/],
    ["archives", "archive_date", "2026-03-01T00:00:00.000Z", /archive_date bukan nilai date/],
    ["users", "created_at", "2026-01-02T03:04:05.123Z", /created_at bukan nilai timestamp with time zone/],
    ["users", "created_at", 12345, /created_at bukan nilai timestamp with time zone/]
  ];
  for (const [table, column, value, pattern] of cases) {
    const payload = makePayload();
    payload.data[table][0][column] = value;
    assert.match(problemsOf(reseal(payload)), pattern, `${table}.${column}=${String(value)}`);
  }
  const nulls = makePayload();
  nulls.data.passkey_credentials[0].transports = null;
  assert.deepEqual(validateBackupPayload(reseal(nulls)), [], "NULL tetap sah");
  const emptyBytes = makePayload();
  emptyBytes.data.passkey_credentials[0].public_key = "";
  assert.deepEqual(validateBackupPayload(reseal(emptyBytes)), [], "bytea kosong sah");
});

test("decodeBackupValue: bytea kembali menjadi Buffer, jsonb tetap teks (bukan array JS)", () => {
  assert.deepEqual(decodeBackupValue("bytea", "0001ff"), Buffer.from([0, 1, 255]));
  assert.equal(decodeBackupValue("bytea", "").length, 0);
  assert.equal(decodeBackupValue("jsonb", "[]"), "[]");
  assert.equal(decodeBackupValue("date", "2026-03-01"), "2026-03-01");
  assert.equal(decodeBackupValue("jsonb", null), null);
});

// ---------- klien palsu untuk jalur ekspor dan restore ----------

function fakeClient({ types = {}, rowsByTable = {}, counts = {} } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push(sql);
      if (/FROM pg_attribute/.test(sql)) {
        const table = params[0];
        const columns = types[table] || [{ name: "id", type: "integer" }];
        return { rows: columns };
      }
      const select = /FROM (\w+) ORDER BY 1 ASC/.exec(sql);
      if (select) return { rows: rowsByTable[select[1]] || [] };
      const count = /SELECT count\(\*\)::int AS n FROM (\w+)/.exec(sql);
      if (count) return { rows: [{ n: counts[count[1]] ?? 0 }] };
      return { rows: [] };
    }
  };
}

test("exportBackup menolak backup kosong sehingga tidak ada berkas sah yang dihasilkan", async () => {
  await assert.rejects(exportBackup(fakeClient()), (error) => {
    assert.ok(error instanceof BackupValidationError);
    assert.equal(error.code, "BACKUP_VALIDATION_FAILED");
    assert.match(error.message, /tabel users kosong/);
    return true;
  });
});

test("exportBackup menolak kolom bertipe yang belum didukung dan tabel yang hilang", async () => {
  await assert.rejects(
    exportBackup(fakeClient({ types: { users: [{ name: "id", type: "integer" }, { name: "tag", type: "text[]" }] } })),
    (error) => error.code === "BACKUP_UNSUPPORTED_COLUMN" && /users\.tag/.test(error.message)
  );
  const missing = fakeClient();
  const original = missing.query.bind(missing);
  missing.query = async (sql, params) => (/FROM pg_attribute/.test(sql) && params[0] === "archives" ? { rows: [] } : original(sql, params));
  await assert.rejects(exportBackup(missing), (error) => error.code === "BACKUP_TABLE_MISSING");
});

test("exportBackup membuat ekspresi SQL yang tegas untuk bytea, date, timestamp, dan jsonb", async () => {
  const client = fakeClient({
    types: {
      users: [{ name: "id", type: "integer" }, { name: "created_at", type: "timestamp with time zone" }, { name: "prefs", type: "jsonb" }],
      passkey_credentials: [{ name: "id", type: "bigint" }, { name: "public_key", type: "bytea" }],
      archives: [{ name: "id", type: "integer" }, { name: "archive_date", type: "date" }]
    },
    rowsByTable: {
      users: [{ id: 1, created_at: "2026-01-02T03:04:05.123456Z", prefs: "[]" }],
      passkey_credentials: [{ id: "1", public_key: "0001ff" }],
      archives: [{ id: 1, archive_date: "2026-03-01" }]
    }
  });
  const backup = await exportBackup(client);
  const sql = client.queries.join("\n");
  assert.match(sql, /encode\("public_key", 'hex'\) AS "public_key"/);
  assert.match(sql, /to_char\("archive_date", 'YYYY-MM-DD'\) AS "archive_date"/);
  assert.match(sql, /to_char\("created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS\.US"Z"'\) AS "created_at"/);
  assert.match(sql, /"prefs"::text AS "prefs"/);
  assert.equal(backup.version, BACKUP_FORMAT_VERSION);
  assert.equal(backup.counts.users, 1);
  assert.equal(backup.checksums.users, backupTableChecksum(backup.data.users));
  assert.deepEqual(validateBackupPayload(JSON.parse(JSON.stringify(backup))), []);
});

test("restoreBackup menolak muatan tidak sah sebelum menyentuh database", async () => {
  const client = fakeClient();
  await assert.rejects(restoreBackup(client, { app: "SIPADI", version: BACKUP_FORMAT_VERSION, data: {} }), BackupValidationError);
  assert.equal(client.queries.length, 0, "tidak boleh ada query sebelum validasi lulus");
});

test("restoreBackup menolak penurunan jumlah baris yang drastis kecuali dikonfirmasi, dan itu sebelum TRUNCATE", async () => {
  const payload = makePayload();
  const client = fakeClient({ counts: { users: 12, archives: 40 } });
  await assert.rejects(restoreBackup(client, payload), (error) => {
    assert.equal(error.code, "BACKUP_DRASTIC_SHRINK");
    assert.match(error.message, /users: 1 baris di backup, 12 baris saat ini/);
    assert.match(error.message, /archives: 1 baris di backup, 40 baris saat ini/);
    return true;
  });
  assert.ok(!client.queries.some((sql) => /TRUNCATE/.test(sql)), "TRUNCATE tidak boleh jalan sebelum lolos penjagaan");

  await assert.doesNotReject(assertNoDrasticShrink(client, payload, { confirmShrink: true }));
  // basis data kecil tidak memicu penjagaan (hindari galat untuk instalasi baru)
  await assert.doesNotReject(assertNoDrasticShrink(fakeClient({ counts: { users: 4 } }), payload));
});

test("restore dalam aplikasi tetap nonaktif: penjaga 503 berada sebelum semua handler restore", () => {
  const restoreRoute = systemRoute.slice(systemRoute.indexOf('"/backup/restore"'));
  const guard = restoreRoute.indexOf("Restore SIPADI dinonaktifkan");
  assert.ok(guard > 0, "penjaga restore harus ada");
  for (const later of ['requireRecentPasskeyFor("backup-restore")', "backupUpload.single", "restoreBackup(client"]) {
    assert.ok(restoreRoute.indexOf(later) > guard, `${later} harus berada sesudah penjaga`);
  }
  assert.match(restoreRoute, /createExposedHttpError\(503, "Restore SIPADI dinonaktifkan/);
});

test("rute ekspor memetakan penolakan backup menjadi 503 generik dan memakai transaksi yang di-rollback", () => {
  assert.match(systemRoute, /BACKUP_VALIDATION_FAILED[\s\S]{0,200}BACKUP_UNSUPPORTED_COLUMN/);
  assert.match(systemRoute, /createExposedHttpError\(503, "Ekspor backup dibatalkan: isi backup kosong atau tidak lengkap"\)/);
  assert.doesNotMatch(systemRoute, /create(?:Exposed)?HttpError\(503, [^)]*error\.message/);
});

// ---------- PostgreSQL sungguhan: round trip setia ----------
// Jalankan, mis.:
//   SIPADI_TEST_PSQL="psql -h /tmp/pgmig -p 55432 -U postgres" \
//   SIPADI_TEST_PG_URL="postgresql://postgres@localhost/postgres?host=/tmp/pgmig&port=55432" \
//   TZ=Asia/Jakarta node --test test/systemBackup.test.js
// SIPADI_TEST_PG_MODULE (opsional) menunjuk modul pengganti "pg" khusus lingkungan tanpa driver asli.

const psqlCommand = process.env.SIPADI_TEST_PSQL;
const pgUrl = process.env.SIPADI_TEST_PG_URL;
let pgModule = null;
if (psqlCommand && pgUrl) {
  try {
    pgModule = (await import(process.env.SIPADI_TEST_PG_MODULE || "pg")).default;
    if (typeof pgModule?.Client?.prototype?.query !== "function" && typeof pgModule?.Client !== "function") pgModule = null;
  } catch {
    pgModule = null;
  }
}
const pgSkip = pgModule ? false : "set SIPADI_TEST_PSQL dan SIPADI_TEST_PG_URL (dan driver pg) untuk menjalankan uji PostgreSQL";

const SEED = `
INSERT INTO organization_units(name, code, unit_type) VALUES ('Unit Uji','UU','Inspektorat');
INSERT INTO users(name, username, email, password_hash, role, unit_id)
  SELECT 'Uji '||g, 'uji'||g, 'uji'||g||'@contoh.id', 'x', 'Admin', (SELECT id FROM organization_units LIMIT 1) FROM generate_series(1,6) g;
INSERT INTO passkey_credentials(user_id, credential_id, public_key, transports, counter) VALUES
  ((SELECT min(id) FROM users), 'cred-a', '\\x0001ff7f80'::bytea, '[]'::jsonb, 9007199254740993),
  ((SELECT min(id) FROM users), 'cred-b', '\\x'::bytea, '["internal","usb"]'::jsonb, 0),
  ((SELECT min(id) FROM users), 'cred-c', decode(repeat('ab', 3000), 'hex'), '{"a":[1,2,{"b":null}],"c":"x\\"y","d":[]}'::jsonb, 1);
INSERT INTO archives(title, document_number, unit_id, document_type, file_type, year, status, archive_date, destruction_date)
  VALUES ('Arsip Uji','001',(SELECT id FROM organization_units LIMIT 1),'Surat','pdf',2026,'Draft','2026-03-01','2031-12-31'),
         ('Arsip Dua','002',(SELECT id FROM organization_units LIMIT 1),'Surat','pdf',2026,'Draft','2025-12-31',NULL);
UPDATE archives SET created_at = '2026-01-02 03:04:05.123456+00' WHERE document_number = '001';
INSERT INTO archive_loans(archive_id, user_id, reason) VALUES ((SELECT id FROM archives LIMIT 1),(SELECT id FROM users LIMIT 1),'uji');
INSERT INTO dispositions(archive_id, note, deadline, status, to_user_id) VALUES ((SELECT id FROM archives LIMIT 1),'uji','2026-12-31','Dikirim',(SELECT id FROM users LIMIT 1));
INSERT INTO disposition_history(disposition_id, status) VALUES ((SELECT id FROM dispositions LIMIT 1),'Dikirim');
INSERT INTO notifications(user_id, title, message, type) VALUES ((SELECT min(id) FROM users),'Judul ''kutip''','Pesan baris 1' || E'\\n' || 'baris 2 \\ garis miring','info');
INSERT INTO security_events(event_type, severity, ip_address, metadata) VALUES ('UJI','low','127.0.0.1','{"daftar":[]}'::jsonb);
`;

function psql(db, args, input) {
  const [bin, ...baseArgs] = psqlCommand.split(/\s+/);
  return spawnSync(bin, [...baseArgs, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-At", ...args], { encoding: "utf8", input });
}

function mustPsql(db, args, label, input) {
  const result = psql(db, args, input);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  return result.stdout.trim();
}

function urlForDatabase(name) {
  const url = new URL(pgUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function withClient(name, work) {
  const client = new pgModule.Client({ connectionString: urlForDatabase(name) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

function tableDigest(db, table) {
  return mustPsql(db, ["-c", `SELECT count(*) || ':' || md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) FROM ${table} t`], `ringkasan ${table}`);
}

// salinan logika ekspor dan sisip versi 1 (sebelum perbaikan), sebagai kontrol bahwa uji ini memang mampu mendeteksi kerusakan
async function legacyRoundTrip(source, target) {
  const data = {};
  for (const table of RESTORE_TABLES) {
    data[table] = JSON.parse(JSON.stringify((await source.query(`SELECT * FROM ${table} ORDER BY 1 ASC`)).rows));
  }
  for (const table of RESTORE_TABLES) {
    const rows = data[table];
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]);
    for (const row of rows) {
      const values = columns.map((column) => row[column] ?? null);
      await target.query(
        `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${values.map((_, i) => `$${i + 1}`).join(", ")})`,
        values
      );
    }
  }
}

test("round trip setia di PostgreSQL: bytea, jsonb (termasuk array kosong), date, dan mikrodetik identik; cara lama merusak", { skip: pgSkip }, async () => {
  const suffix = `${process.pid}_${Date.now() % 100000}`;
  const names = { source: `sipadi_bk_src_${suffix}`, target: `sipadi_bk_dst_${suffix}`, legacy: `sipadi_bk_old_${suffix}`, hardened: `sipadi_bk_hard_${suffix}` };
  for (const name of Object.values(names)) {
    mustPsql("postgres", ["-c", `CREATE DATABASE ${name}`], `buat ${name}`);
    mustPsql(name, ["-f", path.join(dbDir, "schema.sql")], `schema ${name}`);
  }
  mustPsql(names.source, [], "seed", SEED);

  // 1. ekspor, serialisasi JSON seperti saat dienkripsi dan didekripsi, lalu validasi
  const exported = await withClient(names.source, (client) => exportBackup(client));
  const payload = JSON.parse(JSON.stringify(exported));
  assert.deepEqual(validateBackupPayload(payload), []);
  assert.equal(payload.counts.passkey_credentials, 3);
  assert.equal(payload.counts.users, 6);
  const passkeys = Object.fromEntries(payload.data.passkey_credentials.map((row) => [row.credential_id, row]));
  assert.equal(passkeys["cred-a"].public_key, "0001ff7f80", "bytea diekspor sebagai heks, bukan {type:Buffer}");
  assert.equal(passkeys["cred-a"].counter, "9007199254740993", "bigint melewati 2^53 tetap utuh");
  assert.equal(passkeys["cred-a"].transports, "[]", "array kosong tetap array kosong");
  const archive = payload.data.archives.find((row) => row.document_number === "001");
  assert.equal(archive.archive_date, "2026-03-01", `date tidak bergeser pada zona waktu proses ${process.env.TZ || "(bawaan)"}`);
  assert.equal(archive.created_at, "2026-01-02T03:04:05.123456Z", "presisi mikrodetik terjaga");

  // 2. sisipkan ke basis data kosong dan bandingkan seluruh baris
  await withClient(names.target, async (client) => {
    const restored = await restoreRows(client, payload);
    assert.equal(restored.passkey_credentials, 3);
  });
  for (const table of RESTORE_TABLES) {
    assert.equal(tableDigest(names.target, table), tableDigest(names.source, table), `isi ${table} harus identik`);
  }
  assert.equal(mustPsql(names.target, ["-c", "SELECT encode(public_key,'hex') FROM passkey_credentials WHERE credential_id='cred-a'"], "bytea"), "0001ff7f80");
  assert.equal(mustPsql(names.target, ["-c", "SELECT count(*) FROM passkey_credentials WHERE transports = '[]'::jsonb"], "jsonb kosong"), "1");
  assert.equal(mustPsql(names.target, ["-c", "SELECT length(public_key) FROM passkey_credentials WHERE credential_id='cred-c'"], "bytea besar"), "3000");
  assert.equal(mustPsql(names.target, ["-c", "SELECT archive_date::text || '/' || destruction_date::text FROM archives WHERE document_number='001'"], "date"), "2026-03-01/2031-12-31");
  assert.equal(mustPsql(names.target, ["-c", "SELECT created_at::text FROM archives WHERE document_number='001'"], "mikrodetik"), mustPsql(names.source, ["-c", "SELECT created_at::text FROM archives WHERE document_number='001'"], "mikrodetik sumber"));
  // sequence sinkron: baris baru tidak bertabrakan dengan id hasil sisip
  mustPsql(names.target, ["-c", "INSERT INTO organization_units(name, code, unit_type) VALUES ('Baru','BR','Inspektorat')"], "sequence disinkronkan");

  // 3. kontrol: cara lama tidak setia (gagal atau berbeda), jadi uji ini memang sensitif
  let legacyBroken = false;
  try {
    await withClient(names.source, (source) => withClient(names.legacy, (target) => legacyRoundTrip(source, target)));
    legacyBroken = RESTORE_TABLES.some((table) => tableDigest(names.legacy, table) !== tableDigest(names.source, table));
  } catch {
    legacyBroken = true;
  }
  assert.ok(legacyBroken, "kontrol: ekspor dan sisip versi 1 seharusnya tidak setia (gagal atau berbeda)");

  // 4. restoreBackup penuh: validasi, penjagaan penurunan, TRUNCATE, sisip; lalu ditolak pada basis data yang sudah dimigrasi append-only
  mustPsql(names.hardened, [], "seed hardened", SEED);
  mustPsql(names.hardened, ["-f", path.join(dbDir, "hardening", "001_append_only_logs.sql")], "migrasi append-only");
  await withClient(names.hardened, async (client) => {
    await assert.rejects(restoreBackup(client, payload, { confirmShrink: true }), /append-only/);
  });
  assert.equal(mustPsql(names.hardened, ["-c", "SELECT count(*) FROM disposition_history"], "riwayat utuh"), "1", "TRUNCATE yang ditolak tidak boleh menghapus riwayat");

  // 5. penjagaan penurunan memakai jumlah baris nyata
  await withClient(names.source, async (client) => {
    const shrunk = structuredClone(payload);
    shrunk.data.users = shrunk.data.users.slice(0, 1);
    reseal(shrunk);
    await assert.rejects(assertNoDrasticShrink(client, shrunk), (error) => error.code === "BACKUP_DRASTIC_SHRINK" && /users: 1 baris di backup, 6 baris saat ini/.test(error.message));
    await assert.doesNotReject(assertNoDrasticShrink(client, shrunk, { confirmShrink: true }));
    await assert.doesNotReject(assertNoDrasticShrink(client, payload));
  });
});
