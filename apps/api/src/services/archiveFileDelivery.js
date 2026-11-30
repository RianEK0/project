// Keputusan pengiriman berkas arsip (unduh/preview).
// - file_path tercatat dan objek ada    -> kirim berkas asli
// - file_path tercatat tetapi objek hilang -> tolak di semua lingkungan (jangan kirim isi pengganti)
// - tanpa file_path (data seed)          -> teks pengganti hanya di luar production
export function decideArchiveFileDelivery({ filePath, exists, nodeEnv }) {
  if (filePath) {
    return exists
      ? { allowed: true, mode: "stored" }
      : { allowed: false, reason: "STORED_OBJECT_MISSING" };
  }
  if (nodeEnv === "production") return { allowed: false, reason: "NO_STORED_FILE" };
  return { allowed: true, mode: "seedPlaceholder" };
}
