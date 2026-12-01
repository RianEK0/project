import { MAX_PAGE, isInt4 } from "./validation.js";

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function createHttpError(status, message, details) {
  return new HttpError(status, message, details);
}

// Galat 5xx yang pesannya ditujukan untuk pengguna (petunjuk operasional), sehingga tidak
// disamarkan penangan galat. Jangan dipakai untuk galat yang memuat detail internal.
export function createExposedHttpError(status, message, details) {
  const error = new HttpError(status, message, details);
  error.exposeMessage = true;
  return error;
}

export function asyncHandler(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// Mengubah masukan menjadi bilangan bulat. Nilai yang bukan angka (termasuk array/objek
// dari query `page[]=1`) memakai nilai bawaan; pecahan dibulatkan ke bawah.
function toWholeNumber(value, fallback) {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.trunc(parsed) || fallback;
}

export function pagination(query = {}) {
  const page = Math.min(Math.max(toWholeNumber(query.page, 1), 1), MAX_PAGE);
  const limit = Math.min(Math.max(toWholeNumber(query.limit, 10), 1), 100);
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

// Untuk nilai yang akan dipakai sebagai kolom integer (unitId, year, retensi).
// Bukan bilangan bulat -> null (perilaku lama). Bilangan bulat di luar rentang int4 -> 422,
// karena sebelumnya diteruskan ke SQL dan berujung HTTP 500.
export function parseOptionalInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return null;
  if (!isInt4(parsed)) throw createHttpError(422, "Nilai angka di luar rentang yang diizinkan");
  return parsed;
}

// Untuk pencarian teks yang kebetulan berisi angka (mis. nomor dokumen panjang).
// Angka di luar rentang int4 tidak boleh membuat pencarian gagal; cukup tidak dipakai
// sebagai pembanding ID.
export function parseSearchId(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return isInt4(parsed) && parsed > 0 ? parsed : null;
}

export function cleanText(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text.length ? text : null;
}
