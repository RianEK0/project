// Pembatas konkurensi dengan antrean berukuran terbatas (tanpa dependensi).
// Dipakai agar pekerjaan yang memakan CPU (hash kata sandi) tidak menguasai proses dan
// membuat rute lain, termasuk /api/health, ikut melambat. Saat antrean penuh, pemanggil
// langsung ditolak (fail fast) alih-alih menumpuk tanpa batas.
export class LimiterOverloadError extends Error {
  constructor() {
    super("Limiter penuh");
    this.name = "LimiterOverloadError";
    this.code = "LIMITER_OVERLOADED";
  }
}

export function createConcurrencyLimiter({ concurrency, maxQueue }) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency harus bilangan bulat >= 1");
  if (!Number.isInteger(maxQueue) || maxQueue < 0) throw new RangeError("maxQueue harus bilangan bulat >= 0");

  let active = 0;
  const waiting = [];

  function release() {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }

  function run(task) {
    return new Promise((resolve, reject) => {
      // Slot dilepas SEBELUM hasil diteruskan: pemanggil yang langsung memanggil run() lagi
      // setelah await tidak boleh melihat slot yang masih tercatat terpakai.
      const start = () => {
        Promise.resolve().then(task).then(
          (value) => { release(); resolve(value); },
          (error) => { release(); reject(error); }
        );
      };
      if (active < concurrency) {
        active += 1;
        start();
        return;
      }
      if (waiting.length >= maxQueue) {
        reject(new LimiterOverloadError());
        return;
      }
      waiting.push(start);
    });
  }

  run.stats = () => ({ active, queued: waiting.length, concurrency, maxQueue });
  return run;
}
