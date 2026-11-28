import { createHttpError } from "../utils/http.js";
import { containsNulCharacter, isValidRouteId } from "../utils/validation.js";

const NOT_FOUND_MESSAGE = "Data tidak ditemukan";

function hasCredentials(req) {
  const header = req.headers || {};
  return Boolean(header.authorization || header.cookie);
}

// Dipakai dengan router.param("id", routeIdParam()).
// ID yang bukan bilangan bulat positif dalam rentang kolomnya dijawab 404 tanpa
// menyentuh basis data (sebelumnya diteruskan mentah ke SQL dan berujung HTTP 500).
//
// Permintaan tanpa kredensial sama sekali dibiarkan lewat supaya middleware
// `authenticate` pada rute tetap menjawab 401: pengguna anonim tidak boleh
// mendapat jawaban lain selain 401 pada rute terlindungi.
export function routeIdParam({ bigint = false } = {}) {
  return (req, res, next, value) => {
    if (isValidRouteId(value, { bigint })) return next();
    if (!hasCredentials(req)) return next();
    return next(createHttpError(404, NOT_FOUND_MESSAGE));
  };
}

// Versi middleware biasa untuk rute tertentu (mis. pada router yang sudah memasang
// authenticate di router.use, sehingga hanya sebagian rute `:id` yang perlu divalidasi).
export function requireRouteId(name = "id", { bigint = false } = {}) {
  return (req, res, next) => {
    if (isValidRouteId(req.params?.[name], { bigint })) return next();
    return next(createHttpError(404, NOT_FOUND_MESSAGE));
  };
}

// PostgreSQL menolak karakter NUL pada teks (galat 22021) sehingga payload seperti
// {"identifier":"admin\u0000"} sebelumnya menghasilkan HTTP 500. Ditolak lebih awal dengan 400.
export function rejectNulCharacters(req, res, next) {
  if (containsNulCharacter(req.body) || containsNulCharacter(req.query)) {
    return next(createHttpError(400, "Permintaan mengandung karakter yang tidak valid"));
  }
  return next();
}
