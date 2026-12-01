import { env } from "../config/env.js";
import { HttpError } from "../utils/http.js";

export function notFound(req, res, next) {
  next(new HttpError(404, `Endpoint ${req.method} ${req.path} tidak ditemukan`));
}

// Galat PostgreSQL kelas 22 (data exception: 22P02 teks bukan angka, 22003 angka di luar
// rentang, 22021 byte tidak valid, dst.) berasal dari masukan yang tidak dapat diterima
// basis data. Ini lapisan cadangan: validasi di sumber tetap menjadi perbaikan utama.
function isDatabaseInputError(error) {
  return !error.status && typeof error.code === "string" && /^22[0-9A-Z]{3}$/.test(error.code);
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }

  const isMalformedJson = error instanceof SyntaxError && error.type === "entity.parse.failed";
  const isUploadError = error.name === "MulterError";
  const isDatabaseInput = isDatabaseInputError(error);
  const status = error.status || (isDatabaseInput ? 400 : isMalformedJson ? 400 : isUploadError ? (error.code === "LIMIT_FILE_SIZE" ? 413 : 400) : 500);
  const payload = {
    message: isMalformedJson
      ? "Body JSON tidak valid"
      : isDatabaseInput
        ? "Permintaan tidak valid"
        : isUploadError
          ? error.code === "LIMIT_FILE_SIZE"
            ? "Ukuran file melebihi batas yang diizinkan"
            : "Upload file tidak valid"
          : status >= 500 && !error.exposeMessage
            ? "Terjadi kesalahan server"
            : error.message,
    requestId: req.requestId
  };

  if (error.details) payload.details = error.details;
  if (env.exposeErrorDetails && status >= 500) {
    payload.error = error.message;
    payload.stack = error.stack;
  }

  if (isDatabaseInput) {
    // Hanya kode galat yang dicatat; pesan PostgreSQL dapat memuat nilai masukan.
    console.warn(`[${req.requestId || "no-request-id"}] DATABASE_INPUT_REJECTED ${error.code}`);
  } else if (error.code === "SECURITY_STATE_UNAVAILABLE") {
    // Saat Redis mati, setiap permintaan gagal dengan galat yang sama; satu baris tanpa stack cukup.
    console.error(`[${req.requestId || "no-request-id"}] SECURITY_STATE_UNAVAILABLE ${req.method}`);
  } else if (status >= 500) {
    console.error(`[${req.requestId || "no-request-id"}]`, error);
  }

  if (Number.isInteger(error.retryAfterSeconds) && error.retryAfterSeconds > 0) {
    res.set("Retry-After", String(error.retryAfterSeconds));
  }

  return res.status(status).json(payload);
}
