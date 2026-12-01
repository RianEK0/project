/**
 * sseManager.js — Mengelola koneksi Server-Sent Events aktif.
 * Semua user yang sedang login akan menerima notifikasi secara real-time.
 */

// Map: userId (number) → Set<Response>
const connections = new Map();

// Batas koneksi SSE (T03-06): satu akun atau seluruh pengguna tidak boleh menghabiskan file descriptor.
const MAX_CONNECTIONS_PER_USER = 3;
const MAX_CONNECTIONS_TOTAL = 200;

function activeConnectionCount() {
  let total = 0;
  for (const set of connections.values()) total += set.size;
  return total;
}

/**
 * Apakah user ini masih boleh membuka aliran SSE baru.
 * @param {number} userId
 * @returns {boolean}
 */
export function canAddConnection(userId) {
  const existing = connections.get(userId);
  return (existing?.size || 0) < MAX_CONNECTIONS_PER_USER && activeConnectionCount() < MAX_CONNECTIONS_TOTAL;
}

/**
 * Daftarkan koneksi SSE untuk user tertentu.
 * @param {number} userId
 * @param {import('express').Response} res
 * @returns {boolean} false bila batas koneksi tercapai dan koneksi tidak didaftarkan
 */
export function addConnection(userId, res) {
  if (canAddConnection(userId) === false) return false;
  if (connections.has(userId) === false) {
    connections.set(userId, new Set());
  }
  connections.get(userId).add(res);
  return true;
}

/**
 * Hapus koneksi SSE (saat client disconnect).
 * @param {number} userId
 * @param {import('express').Response} res
 */
export function removeConnection(userId, res) {
  const set = connections.get(userId);
  if (set) {
    set.delete(res);
    if (set.size === 0) connections.delete(userId);
  }
}

/**
 * Kirim notifikasi ke user tertentu via SSE.
 * @param {number} userId
 * @param {object} notification
 */
export function pushToUser(userId, notification) {
  const set = connections.get(userId);
  if (!set || set.size === 0) return;

  const data = `data: ${JSON.stringify(notification)}\n\n`;
  for (const res of set) {
    try {
      res.write(data);
    } catch {
      set.delete(res);
    }
  }
}

/**
 * Broadcast notifikasi ke semua user yang sedang online.
 * @param {object} notification
 */
export function broadcastToAll(notification) {
  const data = `data: ${JSON.stringify(notification)}\n\n`;
  for (const [, set] of connections) {
    for (const res of set) {
      try {
        res.write(data);
      } catch {
        set.delete(res);
      }
    }
  }
}
