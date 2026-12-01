import { z } from "zod";

export const CANCEL_REASON_MAX_LENGTH = 500;

export function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;
}

// Tenggat tidak boleh di masa lalu. Pembanding adalah tanggal UTC hari ini; untuk WIB (UTC+7) ini tidak pernah
// menolak tenggat "hari ini" yang sah, dan hanya memberi kelonggaran beberapa jam pada dini hari.
export function isNotPastDate(value, now = new Date()) {
  return isIsoDate(value) && value >= now.toISOString().slice(0, 10);
}

export const deadlineSchema = z
  .string()
  .refine(isIsoDate, "Deadline harus berupa tanggal YYYY-MM-DD yang valid")
  .refine((value) => !isIsoDate(value) || isNotPastDate(value), "Deadline tidak boleh di masa lalu");

// Alasan pembatalan bersifat opsional. Karakter NUL sudah ditolak oleh penjaga masukan global; di sini
// dibatasi panjangnya dan karakter kontrol dibuang agar aman disimpan sebagai catatan riwayat.
export const cancelSchema = z.object({
  reason: z.preprocess(
    (value) => (value === null || value === "" ? undefined : value),
    z.string().trim().max(CANCEL_REASON_MAX_LENGTH, `Alasan maksimal ${CANCEL_REASON_MAX_LENGTH} karakter`).optional()
  )
});

export function sanitizeReason(reason) {
  const cleaned = String(reason || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  return cleaned || null;
}

export function cancelHistoryNote(reason) {
  const cleaned = sanitizeReason(reason);
  return cleaned ? `Disposisi dibatalkan. Alasan: ${cleaned}` : "Disposisi dibatalkan.";
}

export function createAuditMetadata(body) {
  return {
    archiveId: body.archiveId,
    toUserId: body.toUserId || null,
    toUnitId: body.toUnitId || null
  };
}

export function cancelAuditMetadata(reason) {
  const cleaned = sanitizeReason(reason);
  return cleaned ? { reason: cleaned } : {};
}
