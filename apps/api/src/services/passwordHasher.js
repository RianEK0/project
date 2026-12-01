import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { LimiterOverloadError, createConcurrencyLimiter } from "../utils/concurrencyLimiter.js";
import { HttpError } from "../utils/http.js";

// Semua operasi bcrypt melewati satu antrean terbatas. bcryptjs berjalan di thread utama:
// tanpa batas, rentetan login membuat seluruh proses (termasuk /api/health) melambat.
const limiter = createConcurrencyLimiter({
  concurrency: env.passwordHashConcurrency,
  maxQueue: env.passwordHashQueueMax
});

function overloadedError() {
  const error = new HttpError(503, "Server sedang sibuk. Coba lagi sebentar");
  error.retryAfterSeconds = env.passwordHashRetryAfterSeconds;
  error.exposeMessage = true;
  return error;
}

async function limited(task) {
  try {
    return await limiter(task);
  } catch (error) {
    if (error instanceof LimiterOverloadError) throw overloadedError();
    throw error;
  }
}

export function hashPassword(password) {
  return limited(() => bcrypt.hash(password, env.bcryptRounds));
}

export function comparePassword(password, hash) {
  return limited(() => bcrypt.compare(password, hash));
}

export const passwordHasherStats = () => limiter.stats();
