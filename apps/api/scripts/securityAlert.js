// Peringatan keamanan dari systemd: dijalankan lewat OnFailure=sipadi-alert@%n.service bila layanan
// terjadwal (jangkar audit, backup offsite) gagal. Mengirim notifikasi di aplikasi ke Admin dan
// Inspektur aktif. Baris SECURITY_ALERT selalu ditulis ke journal lebih dulu, sehingga kegagalan
// tetap tercatat walau basis data tidak dapat dijangkau.
import { pool, query } from "../src/config/db.js";
import { createNotification } from "../src/services/notificationService.js";

const unit = String(process.argv[2] || "").replace(/[^A-Za-z0-9@._:-]/g, "").slice(0, 120) || "layanan-tidak-diketahui";
const when = new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
console.error(`SECURITY_ALERT unit=${unit} waktu="${when} WIB"`);

let code = 0;
try {
  const { rows } = await query("SELECT id FROM users WHERE is_active = TRUE AND role IN ('Admin', 'Inspektur')");
  const userIds = rows.map((row) => row.id);
  if (!userIds.length) throw new Error("tidak ada Admin/Inspektur aktif sebagai penerima");
  await createNotification({
    userIds,
    title: "Peringatan keamanan: layanan terjadwal gagal",
    message: `Layanan ${unit} gagal pada ${when} WIB. Periksa log server (journalctl -u ${unit}) dan Audit Log.`,
    type: "security_incident"
  });
  console.log(`SECURITY_ALERT_SENT unit=${unit} penerima=${userIds.length}`);
} catch (error) {
  console.error(`SECURITY_ALERT_FAILED unit=${unit} ${error instanceof Error ? error.message : "unknown"}`);
  code = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);
