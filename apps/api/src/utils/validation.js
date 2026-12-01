// Validasi masukan terpusat (hasil temuan T07-12..T07-23).
// Sengaja tanpa dependensi supaya dapat diuji tanpa database maupun Express.

// Batas tipe kolom PostgreSQL. Nilai di luar rentang ini membuat PostgreSQL
// melempar galat (kode 22003/22P02) yang sebelumnya berujung HTTP 500.
export const INT4_MIN = -2147483648;
export const INT4_MAX = 2147483647;
export const INT8_MAX = 9223372036854775807n;

// Batas wajar nomor halaman. Dengan limit maksimum 100, offset terbesar 100 juta,
// jauh di bawah batas OFFSET PostgreSQL.
export const MAX_PAGE = 1000000;

const DIGITS_ONLY = /^[0-9]{1,19}$/;

export function isInt4(value) {
  return Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX;
}

// ID rute (:id) yang sah: hanya digit ASCII, bernilai >= 1, dan muat di tipe kolomnya.
// Menolak "abc", "1.5", "1e3", "NaN", spasi, digit non-ASCII, tanda kutip, RLO, dan string panjang.
export function isValidRouteId(value, { bigint = false } = {}) {
  if (typeof value !== "string" || !DIGITS_ONLY.test(value)) return false;
  const parsed = BigInt(value);
  return parsed >= 1n && parsed <= (bigint ? INT8_MAX : BigInt(INT4_MAX));
}

// Mencari karakter NUL (\u0000) pada string, kunci objek, dan isi array secara iteratif
// (tanpa rekursi, supaya JSON bersarang sangat dalam tidak menyebabkan stack overflow).
// PostgreSQL menolak NUL pada teks (22021), jadi harus ditolak sebelum menyentuh basis data.
export function containsNulCharacter(root) {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (current.includes("\u0000")) return true;
      continue;
    }
    if (current === null || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const key of Object.keys(current)) {
      if (key.includes("\u0000")) return true;
      stack.push(current[key]);
    }
  }
  return false;
}
