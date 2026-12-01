// Menerapkan batas koneksi dan timeout pada http.Server. Dipisahkan dari server.js agar
// dapat diuji tanpa menjalankan aplikasi penuh. Wajib dipanggil SEBELUM server.listen().
export function applyServerLimits(server, settings) {
  server.maxConnections = settings.serverMaxConnections;
  // keepAliveTimeout harus lebih kecil dari headersTimeout (divalidasi di config/env.js).
  server.keepAliveTimeout = settings.serverKeepAliveTimeoutMs;
  server.headersTimeout = settings.serverHeadersTimeoutMs;
  server.requestTimeout = settings.serverRequestTimeoutMs;
  // Tanpa ini Node memeriksa timeout header/request hanya setiap 30 detik.
  server.connectionsCheckingInterval = settings.serverTimeoutCheckIntervalMs;
  return server;
}
