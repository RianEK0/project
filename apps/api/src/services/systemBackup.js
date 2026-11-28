import { createHash } from "node:crypto";

// Format ekspor logis SIPADI, versi 2.
//
// Versi 1 membaca baris lewat driver pg dan langsung memanggil JSON.stringify. Akibatnya:
//   - bytea menjadi {"type":"Buffer","data":[...]} (bentuk yang tidak dikenali PostgreSQL),
//   - date menjadi objek Date lokal lalu ISO UTC, sehingga tanggalnya bisa bergeser sehari,
//   - timestamptz kehilangan presisi mikrodetik (JS Date hanya milidetik),
//   - jsonb berupa array kosong tidak setia saat disisipkan kembali (pg mengubah array JS menjadi array PostgreSQL).
// Versi 2 mengekspor tipe-tipe itu sebagai teks yang ditentukan di sisi PostgreSQL, mencatat tipe setiap kolom,
// jumlah baris, dan checksum per tabel, lalu memeriksa dirinya sendiri sebelum dienkripsi.
//
// Ekspor ini adalah ekspor logis untuk portabilitas dan forensik. Cadangan utama untuk pemulihan adalah pg_dump
// (lihat deploy/README-deploy.md): pg_dump membuat snapshot yang konsisten, sedangkan ekspor ini membaca tiap
// tabel dalam transaksi READ COMMITTED sehingga antar-tabel bisa berbeda beberapa detik bila aplikasi sedang aktif.

export const BACKUP_FORMAT_VERSION = 2;

export const BACKUP_TABLES = [
  "organization_units",
  "users",
  "password_history",
  "mfa_recovery_codes",
  "passkey_credentials",
  "archives",
  "archive_comments",
  "dispositions",
  "disposition_history",
  "audit_logs",
  "security_events",
  "archive_lifecycle_logs",
  "notifications",
  "archive_loans",
  "archive_loan_histories",
  "archive_loan_extensions",
  "system_jobs",
  "archive_location_logs",
  "archive_stock_opnames"
];

// Riwayat audit/security aktif tidak boleh ditimpa oleh restore aplikasi.
// Salinannya tetap diekspor untuk kebutuhan forensik dan retensi eksternal.
export const RESTORE_TABLES = BACKUP_TABLES.filter((table) => !["audit_logs", "security_events"].includes(table));

// Tabel yang dijaga dari penurunan jumlah baris yang drastis saat restore.
export const SHRINK_GUARDED_TABLES = ["users", "archives", "dispositions", "disposition_history", "archive_comments"];
export const SHRINK_MIN_CURRENT_ROWS = 5;
export const SHRINK_MIN_RATIO = 0.5;

const SERIAL_TABLES = [
  ["organization_units", "id"],
  ["users", "id"],
  ["password_history", "id"],
  ["mfa_recovery_codes", "id"],
  ["passkey_credentials", "id"],
  ["archives", "id"],
  ["archive_comments", "id"],
  ["dispositions", "id"],
  ["disposition_history", "id"],
  ["audit_logs", "id"],
  ["security_events", "id"],
  ["archive_lifecycle_logs", "id"],
  ["notifications", "id"],
  ["archive_loans", "id"],
  ["archive_loan_histories", "id"],
  ["archive_loan_extensions", "id"],
  ["archive_location_logs", "id"],
  ["archive_stock_opnames", "id"]
];

// Tipe kolom yang round trip-nya sudah dipahami. Tipe lain membuat ekspor gagal (fail closed) agar kolom baru
// dengan tipe yang berisiko tidak diekspor diam-diam secara tidak setia.
const SUPPORTED_TYPES = new Set([
  "smallint", "integer", "bigint", "numeric", "real", "double precision", "boolean",
  "text", "character varying", "character", "uuid",
  "bytea", "date", "timestamp with time zone", "timestamp without time zone", "jsonb", "json"
]);

const TIMESTAMPTZ_FORMAT = "'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'";
const TIMESTAMP_FORMAT = "'YYYY-MM-DD\"T\"HH24:MI:SS.US'";

// Ekspresi SQL yang membuat nilai tipe berisiko menjadi teks yang tegas dan tidak bergantung pada zona waktu
// atau pengaturan sesi.
const EXPORT_EXPRESSIONS = {
  bytea: (column) => `encode(${column}, 'hex')`,
  date: (column) => `to_char(${column}, 'YYYY-MM-DD')`,
  "timestamp with time zone": (column) => `to_char(${column} AT TIME ZONE 'UTC', ${TIMESTAMPTZ_FORMAT})`,
  "timestamp without time zone": (column) => `to_char(${column}, ${TIMESTAMP_FORMAT})`,
  jsonb: (column) => `${column}::text`,
  json: (column) => `${column}::text`
};

const FORMAT_CHECKS = {
  bytea: (value) => /^(?:[0-9a-f]{2})*$/.test(value),
  date: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value),
  "timestamp with time zone": (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value),
  "timestamp without time zone": (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/.test(value),
  jsonb: isJsonText,
  json: isJsonText
};

const MAX_PROBLEMS_PER_TABLE = 3;

export class BackupValidationError extends Error {
  constructor(problems, code = "BACKUP_VALIDATION_FAILED") {
    const shown = problems.slice(0, 5).join("; ");
    const rest = problems.length > 5 ? ` (+${problems.length - 5} masalah lain)` : "";
    super(`Backup ditolak: ${shown}${rest}`);
    this.name = "BackupValidationError";
    this.code = code;
    this.problems = problems;
  }
}

function isJsonText(value) {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, "\"\"")}"`;
}

export function backupTableChecksum(rows) {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

async function describeTable(client, table) {
  const result = await client.query(
    `SELECT a.attname AS name, a.atttypid::regtype::text AS type
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [table]
  );
  if (!result.rows.length) {
    const error = new Error(`Tabel ${table} tidak ditemukan untuk diekspor`);
    error.code = "BACKUP_TABLE_MISSING";
    throw error;
  }
  for (const { name, type } of result.rows) {
    if (!SUPPORTED_TYPES.has(type)) {
      const error = new Error(`Kolom ${table}.${name} bertipe ${type} yang belum didukung ekspor backup`);
      error.code = "BACKUP_UNSUPPORTED_COLUMN";
      throw error;
    }
  }
  return result.rows;
}

function selectExpression({ name, type }) {
  const quoted = quoteIdentifier(name);
  const wrap = EXPORT_EXPRESSIONS[type];
  return wrap ? `${wrap(quoted)} AS ${quoted}` : quoted;
}

/**
 * Memeriksa isi backup tanpa menyentuh database. Mengembalikan daftar masalah (kosong bila sah).
 * Memeriksa: versi, kelengkapan tabel, jumlah dan checksum per tabel, bentuk setiap baris,
 * format nilai bytea/date/timestamp/json, serta backup yang kosong.
 */
export function validateBackupPayload(payload, { expectedTables = BACKUP_TABLES } = {}) {
  if (!isPlainObject(payload)) return ["muatan backup bukan objek"];
  const problems = [];
  if (payload.app !== "SIPADI") problems.push("bukan backup SIPADI");
  if (payload.version !== BACKUP_FORMAT_VERSION) {
    problems.push(`versi format ${payload.version ?? "kosong"} tidak didukung (diperlukan ${BACKUP_FORMAT_VERSION})`);
    return problems;
  }

  const { data, columns, counts, checksums } = payload;
  if (!isPlainObject(data)) return [...problems, "bagian data tidak ada"];
  if (!isPlainObject(columns)) return [...problems, "daftar kolom dan tipe tidak ada"];
  if (!isPlainObject(counts) || !isPlainObject(checksums)) return [...problems, "jumlah baris atau checksum tidak ada"];

  const listed = Array.isArray(payload.tables) ? payload.tables : [];
  for (const table of expectedTables) {
    if (!listed.includes(table)) problems.push(`tabel ${table} tidak tercantum`);
  }
  for (const table of Object.keys(data)) {
    if (!expectedTables.includes(table)) problems.push(`tabel tak dikenal ${table}`);
  }

  let totalRows = 0;
  for (const table of expectedTables) {
    const rows = data[table];
    if (!Array.isArray(rows)) {
      problems.push(`data tabel ${table} tidak ada`);
      continue;
    }
    totalRows += rows.length;

    const types = columns[table];
    if (!isPlainObject(types) || Object.keys(types).length === 0) {
      problems.push(`kolom tabel ${table} tidak tercatat`);
      continue;
    }
    if (counts[table] !== rows.length) {
      problems.push(`jumlah baris ${table} tidak cocok (tercatat ${counts[table]}, isi ${rows.length})`);
    }
    if (checksums[table] !== backupTableChecksum(rows)) {
      problems.push(`checksum ${table} tidak cocok (isi berubah atau rusak)`);
    }

    const names = Object.keys(types);
    let tableProblems = 0;
    for (let index = 0; index < rows.length && tableProblems < MAX_PROBLEMS_PER_TABLE; index += 1) {
      const row = rows[index];
      if (!isPlainObject(row)) {
        problems.push(`${table}[${index}] bukan objek`);
        tableProblems += 1;
        continue;
      }
      const keys = Object.keys(row);
      if (keys.length !== names.length || !names.every((name) => Object.prototype.hasOwnProperty.call(row, name))) {
        problems.push(`${table}[${index}] kolomnya tidak sama dengan daftar kolom`);
        tableProblems += 1;
        continue;
      }
      for (const name of names) {
        const check = FORMAT_CHECKS[types[name]];
        const value = row[name];
        if (!check || value === null) continue;
        if (typeof value !== "string" || !check(value)) {
          problems.push(`${table}[${index}].${name} bukan nilai ${types[name]} yang valid`);
          tableProblems += 1;
          break;
        }
      }
    }
  }

  if (Array.isArray(data.users) && data.users.length === 0) {
    problems.push("tabel users kosong (backup kosong atau tidak lengkap)");
  }
  if (totalRows === 0) problems.push("backup tidak memuat satu baris pun");
  return problems;
}

export function assertValidBackup(payload, options) {
  const problems = validateBackupPayload(payload, options);
  if (problems.length) throw new BackupValidationError(problems);
}

/**
 * Menolak restore yang jumlah barisnya jatuh drastis dibanding keadaan sekarang, kecuali dikonfirmasi eksplisit.
 */
export async function assertNoDrasticShrink(client, payload, { confirmShrink = false } = {}) {
  const problems = [];
  for (const table of SHRINK_GUARDED_TABLES) {
    const result = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
    const current = Number(result.rows[0].n);
    const incoming = payload.data[table].length;
    if (current >= SHRINK_MIN_CURRENT_ROWS && incoming < current * SHRINK_MIN_RATIO) {
      problems.push(`${table}: ${incoming} baris di backup, ${current} baris saat ini (turun lebih dari ${Math.round((1 - SHRINK_MIN_RATIO) * 100)}%)`);
    }
  }
  if (problems.length && !confirmShrink) throw new BackupValidationError(problems, "BACKUP_DRASTIC_SHRINK");
}

export async function exportBackup(client) {
  const data = {};
  const columns = {};
  const counts = {};
  const checksums = {};

  for (const table of BACKUP_TABLES) {
    const described = await describeTable(client, table);
    const result = await client.query(`SELECT ${described.map(selectExpression).join(", ")} FROM ${table} ORDER BY 1 ASC`);
    data[table] = result.rows;
    columns[table] = Object.fromEntries(described.map(({ name, type }) => [name, type]));
    counts[table] = result.rows.length;
    checksums[table] = backupTableChecksum(result.rows);
  }

  const backup = {
    app: "SIPADI",
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    tables: BACKUP_TABLES,
    columns,
    counts,
    checksums,
    data
  };

  // Backup kosong atau tidak lengkap tidak boleh keluar sebagai berkas yang tampak sah.
  assertValidBackup(backup);
  return backup;
}

// Mengubah nilai hasil ekspor kembali menjadi parameter yang dipahami driver pg dan PostgreSQL.
export function decodeBackupValue(type, value) {
  if (value === null || value === undefined) return null;
  if (type === "bytea") return Buffer.from(String(value), "hex");
  // jsonb/json: tetap berupa teks JSON; array JS akan diubah pg menjadi array PostgreSQL, bukan JSON.
  return value;
}

async function insertRows(client, table, rows, types) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }

  const columns = Object.keys(types);
  const quotedColumns = columns.map(quoteIdentifier).join(", ");
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");

  for (const row of rows) {
    const values = columns.map((column) => decodeBackupValue(types[column], row[column]));
    await client.query(
      `INSERT INTO ${table} (${quotedColumns}) VALUES (${placeholders})`,
      values
    );
  }

  return rows.length;
}

async function syncSequence(client, table, column) {
  await client.query(
    `
      SELECT setval(
        pg_get_serial_sequence($1, $2),
        COALESCE((SELECT MAX(${quoteIdentifier(column)}) FROM ${table}), 1),
        COALESCE((SELECT MAX(${quoteIdentifier(column)}) IS NOT NULL FROM ${table}), FALSE)
      )
    `,
    [table, column]
  );
}

// Menyisipkan baris tanpa mengosongkan tabel. Dipisahkan agar fidelitas dapat diuji tanpa TRUNCATE.
export async function restoreRows(client, payload) {
  const restored = {};
  for (const table of RESTORE_TABLES) {
    restored[table] = await insertRows(client, table, payload.data[table], payload.columns[table]);
  }
  for (const [table, column] of SERIAL_TABLES) {
    if (RESTORE_TABLES.includes(table)) {
      await syncSequence(client, table, column);
    }
  }
  return restored;
}

// Restore dalam aplikasi DINONAKTIFKAN di routes/system.js (503) sesuai keputusan; fungsi ini tetap ada
// supaya jalur isi dan validasinya teruji bila keputusan itu ditinjau ulang. Pemulihan resmi memakai pg_restore.
// Catatan: trigger append-only (db/hardening/001) menolak TRUNCATE pada tabel riwayat, sehingga fungsi ini
// memang tidak akan berjalan pada basis data yang sudah dimigrasi.
export async function restoreBackup(client, payload, { confirmShrink = false } = {}) {
  assertValidBackup(payload);
  await assertNoDrasticShrink(client, payload, { confirmShrink });

  await client.query(`TRUNCATE TABLE ${RESTORE_TABLES.join(", ")} RESTART IDENTITY CASCADE`);
  return restoreRows(client, payload);
}

export function summarizeRestoreResult(restored) {
  return Object.entries(restored).reduce((total, [, count]) => total + count, 0);
}
