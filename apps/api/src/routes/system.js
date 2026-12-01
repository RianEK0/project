import { Router } from "express";
import { comparePassword } from "../services/passwordHasher.js";
import { getClient, query } from "../config/db.js";
import { authenticate, authorize, requireRecentPasskeyFor } from "../middleware/auth.js";
import { backupUpload } from "../middleware/upload.js";
import { exportBackup, restoreBackup, summarizeRestoreResult } from "../services/systemBackup.js";
import { decryptBackupPayload, encryptBackupPayload } from "../services/backupEncryption.js";
import { appendAuditLog } from "../services/audit.js";
import { asyncHandler, createHttpError, createExposedHttpError } from "../utils/http.js";
import { registerSecurityStrike } from "../middleware/security.js";
import { consumeCriticalApproval, requireCriticalApproval } from "../services/criticalApprovals.js";

const router = Router();

router.get(
  "/backup/export",
  authenticate,
  authorize("Admin"),
  requireRecentPasskeyFor("backup-export"),
  asyncHandler(async (req, res) => {
    const approval = await requireCriticalApproval({
      action: "BACKUP_EXPORT",
      resourceKey: "system-backup",
      payload: { format: "sipadi-encrypted" },
      requester: req.user,
      reason: String(req.query.approvalReason || "Ekspor backup terenkripsi SIPADI").slice(0, 500),
      req
    });
    const client = await getClient();

    try {
      await client.query("BEGIN");
      await consumeCriticalApproval(client, approval, { requesterId: req.user.id, requestId: req.requestId });
      let backup;
      try {
        backup = await exportBackup(client);
      } catch (error) {
        // Backup kosong, tidak lengkap, atau berisi kolom bertipe yang belum didukung tidak boleh keluar sebagai berkas sah.
        // Transaksi dibatalkan, sehingga persetujuan kritis tidak terpakai.
        if (["BACKUP_VALIDATION_FAILED", "BACKUP_UNSUPPORTED_COLUMN", "BACKUP_TABLE_MISSING"].includes(error.code)) {
          console.error(`[${req.requestId || "no-request-id"}] BACKUP_EXPORT_REJECTED ${error.code} ${String(error.message).slice(0, 300)}`);
          throw createExposedHttpError(503, "Ekspor backup dibatalkan: isi backup kosong atau tidak lengkap");
        }
        throw error;
      }
      let encryptedBackup;
      try {
        encryptedBackup = encryptBackupPayload(backup);
      } catch (error) {
        if (error.code === "INVALID_ENCRYPTION_KEY") {
          throw createExposedHttpError(503, "Kunci enkripsi backup belum dikonfigurasi");
        }
        throw error;
      }

      await appendAuditLog(client, {
        userId: req.user.id,
        action: "BACKUP_EXPORT",
        entity: "system",
        metadata: { tables: backup.tables.length, encrypted: true, approvalId: approval.id }
      });
      await client.query("COMMIT");

      const filename = `sipadi-backup-${new Date().toISOString().slice(0, 10)}.sipadi`;
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(encryptedBackup);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  })
);

router.post(
  "/backup/restore",
  authenticate,
  authorize("Admin"),
  // Keputusan pemilik (Keputusan 1a): restore dalam aplikasi dinonaktifkan seperti lab. Pemulihan resmi lewat
  // pg_restore ke basis data kosong (deploy/backup/DR_RUNBOOK.md). Alasan: restore logis memerlukan TRUNCATE
  // tabel riwayat yang ditolak trigger append-only (db/hardening/001) dan belum ada uji pemulihan penuh.
  // Penjaga dipasang sesudah authenticate dan authorize agar anonim tetap 401 dan non-Admin tetap 403.
  (req, res, next) => next(createExposedHttpError(503, "Restore SIPADI dinonaktifkan; pemulihan dilakukan lewat pg_restore oleh administrator basis data")),
  requireRecentPasskeyFor("backup-restore"),
  backupUpload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw createHttpError(422, "File backup .sipadi wajib diunggah");
    }

    const actor = await query("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
    const passwordValid = actor.rows[0] && await comparePassword(String(req.body.currentPassword || ""), actor.rows[0].password_hash);
    if (!passwordValid || req.body.confirmation !== "RESTORE SIPADI") {
      registerSecurityStrike(req, { type: "BACKUP_RESTORE_AUTH_FAILED", severity: "high" });
      throw createHttpError(422, "Password Admin atau frasa konfirmasi restore tidak sesuai");
    }

    let decoded;
    try {
      decoded = decryptBackupPayload(req.file.buffer);
    } catch (error) {
      if (["INVALID_ENCRYPTION_KEY", "ENCRYPTION_KEY_NOT_FOUND"].includes(error.code)) {
        throw createExposedHttpError(503, "Kunci untuk backup ini tidak tersedia");
      }
      throw createHttpError(422, error.message || "File backup tidak dapat didekripsi");
    }

    const approval = await requireCriticalApproval({
      action: "BACKUP_RESTORE",
      resourceKey: "system-backup",
      payload: req.file.buffer,
      requester: req.user,
      reason: String(req.body.approvalReason || "Restore backup terenkripsi SIPADI").slice(0, 500),
      req
    });
    const client = await getClient();

    try {
      await client.query("BEGIN");
      await consumeCriticalApproval(client, approval, { requesterId: req.user.id, requestId: req.requestId });

      let restored;
      try {
        restored = await restoreBackup(client, decoded.payload);
      } catch (error) {
        // Khusus V2 (restore dalam aplikasi masih aktif): backup v1, tidak lengkap, rusak, atau yang
        // menyusut drastis ditolak dengan 422, bukan 500. Transaksi di-rollback di blok luar.
        if (error.name === "BackupValidationError") {
          throw createHttpError(422, error.message);
        }
        throw error;
      }
      await appendAuditLog(client, {
        userId: req.user.id,
        action: "BACKUP_RESTORE",
        entity: "system",
        metadata: {
          actorUserId: req.user.id,
          filename: req.file.originalname,
          encrypted: decoded.encrypted,
          keyId: decoded.keyId,
          approvalId: approval.id,
          restoredRows: summarizeRestoreResult(restored)
        }
      });
      await client.query("COMMIT");

      res.json({
        message: "Restore data SIPADI berhasil dijalankan.",
        data: {
          restored,
          totalRows: summarizeRestoreResult(restored)
        }
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw createHttpError(error.status || 422, error.message || "Restore data gagal");
    } finally {
      client.release();
    }
  })
);

export default router;
