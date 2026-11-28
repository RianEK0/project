import { Router } from "express";
import { z } from "zod";
import { getClient, query } from "../config/db.js";
import { authenticate, canAccessAll } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";
import { asyncHandler, cleanText, createHttpError, pagination } from "../utils/http.js";
import { appendAuditLog } from "../services/audit.js";
import { DISPOSITION_STATUSES } from "../services/archiveQueries.js";
import { archivePolicyDecision, canCreateDisposition } from "../services/permissions.js";
import { hasRecentPasskeyAuthentication, securityLevelRank } from "../services/policyEngine.js";
import { env } from "../config/env.js";
import { createNotification } from "../services/notificationService.js";
import { routeIdParam } from "../middleware/inputGuards.js";
import { INT4_MAX } from "../utils/validation.js";
import {
  cancelAuditMetadata,
  cancelHistoryNote,
  cancelSchema,
  createAuditMetadata,
  deadlineSchema
} from "../services/dispositionInput.js";
import {
  canCancelDisposition,
  canReadDisposition,
  canTransitionDisposition,
  dispositionCapabilities,
  dispositionRelationship
} from "../services/dispositionPolicy.js";

const router = Router();

router.param("id", routeIdParam());

const optionalPositiveInt = z.preprocess(
  (value) => (value === "" || value === null ? undefined : value),
  z.coerce.number().int().positive().max(INT4_MAX).optional()
);

const createSchema = z
  .object({
    archiveId: z.coerce.number().int().positive().max(INT4_MAX),
    toUserId: optionalPositiveInt,
    toUnitId: optionalPositiveInt,
    note: z.string().trim().min(5),
    deadline: deadlineSchema
    // `status` dari klien sengaja tidak diterima (dibuang zod); disposisi baru selalu 'Dikirim'.
  })
  .refine((data) => Boolean(data.toUserId) !== Boolean(data.toUnitId), {
    message: "Pilih tepat satu tujuan: user atau unit",
    path: ["toUserId"]
  });

// Transisi status lewat PATCH hanya maju dalam alur kerja. Pembatalan hanya lewat DELETE (lihat di bawah).
const statusSchema = z.object({
  status: z.enum(["Dibaca", "Diproses", "Selesai"]),
  note: z.string().trim().optional().default("")
});

function dispositionAccessWhere(user, startIndex = 1) {
  if (canAccessAll(user)) {
    return { where: [], values: [], nextIndex: startIndex };
  }

  // Pegawai tanpa unit tidak mendapat klausa unit sama sekali, sehingga tidak ada yang dapat cocok lewat unit.
  const hasUnit = user.unitId !== null && user.unitId !== undefined;
  return {
    where: [hasUnit
      ? `(d.from_user_id = $${startIndex} OR d.to_user_id = $${startIndex} OR d.to_unit_id = $${startIndex + 1})`
      : `(d.from_user_id = $${startIndex} OR d.to_user_id = $${startIndex})`],
    values: hasUnit ? [user.id, user.unitId] : [user.id],
    nextIndex: startIndex + (hasUnit ? 2 : 1)
  };
}

// R2 (acuan lab): daftar hanya memuat disposisi yang METADATA arsipnya boleh dilihat pembaca: clearance cukup,
// arsip Rahasia hanya dengan passkey baru (bila CONFIDENTIAL_PASSKEY_REQUIRED), dan need-to-know (pembuat arsip,
// unit arsip, pihak disposisi yang belum dibatalkan, pinjaman disetujui, grant aktif, atau peran global untuk
// arsip Biasa). Unit NULL aman: `a.unit_id = NULL` dan `d.to_unit_id = NULL` tidak pernah benar.
function dispositionArchiveAccessWhere(user, startIndex = 1) {
  const clearanceParam = `$${startIndex}`;
  const userParam = `$${startIndex + 1}`;
  const unitParam = `$${startIndex + 2}`;
  const globalParam = `$${startIndex + 3}`;
  const recentPasskeyParam = `$${startIndex + 4}`;
  const rankSql = "CASE a.security_level WHEN 'Biasa' THEN 1 WHEN 'Terbatas' THEN 2 ELSE 3 END";

  return {
    values: [
      Number(user.securityClearance || 1),
      user.id,
      user.unitId ?? null,
      canAccessAll(user),
      !env.confidentialPasskeyRequired || hasRecentPasskeyAuthentication(user, { currentTime: new Date() })
    ],
    nextIndex: startIndex + 5,
    where: `(
      ${rankSql} <= ${clearanceParam}
      AND (${rankSql} < 3 OR ${recentPasskeyParam}::boolean)
      AND (
        a.created_by = ${userParam}
        OR a.unit_id = ${unitParam}
        OR (d.status <> 'Dibatalkan' AND d.from_user_id = ${userParam})
        OR (d.status <> 'Dibatalkan' AND d.to_user_id = ${userParam})
        OR (d.status <> 'Dibatalkan' AND d.to_unit_id = ${unitParam})
        OR EXISTS (
          SELECT 1 FROM archive_loans al
          WHERE al.archive_id = a.id
            AND al.user_id = ${userParam}
            AND al.status = 'Disetujui'
        )
        OR EXISTS (
          SELECT 1 FROM archive_access_grants ag
          WHERE ag.archive_id = a.id
            AND ag.user_id = ${userParam}
            AND ag.revoked_at IS NULL
            AND ag.valid_from <= NOW()
            AND ag.valid_until > NOW()
            AND ag.access_type IN ('view', 'download', 'edit')
        )
        OR (${rankSql} = 1 AND ${globalParam}::boolean)
      )
    )`
  };
}

function withCapabilities(user, row) {
  return row ? { ...row, capabilities: dispositionCapabilities(user, row) } : row;
}

// Pembuat disposisi harus berhak MELIHAT arsipnya (clearance dan need-to-know, sama seperti daftar dan detail
// arsip). Tanpa ini, disposisi menjadi jalan pintas: judul dan nomor dokumen arsip yang tersembunyi tampil di
// daftar dan detail disposisi. Arsip yang tidak boleh dilihat dijawab sama dengan arsip yang tidak ada.
//
// approvedAssignment: pihak disposisi yang masih aktif (bukan Dibatalkan) mendapat need-to-know atas arsipnya;
// clearance tetap diperiksa lebih dulu oleh policyEngine. missingIsVisible hanya dipakai di jalur baca disposisi:
// dispositions.archive_id NOT NULL REFERENCES archives ON DELETE CASCADE, jadi arsip yang tidak ditemukan berarti
// tidak ada metadata arsip yang dapat bocor (detail disposisi pun memakai JOIN ke arsip).
async function ensureArchiveVisible(archiveId, user, {
  approvedAssignment = false,
  notFoundMessage = "Arsip tidak ditemukan",
  missingIsVisible = false
} = {}) {
  const result = await query(
    "SELECT id, unit_id, created_by, security_level FROM archives WHERE id = $1",
    [archiveId]
  );
  const archive = result.rows[0];
  const notFound = () => createHttpError(404, notFoundMessage);

  if (!archive) {
    if (missingIsVisible) return null;
    throw notFound();
  }

  const loan = await query(
    "SELECT id FROM archive_loans WHERE archive_id = $1 AND user_id = $2 AND status = 'Disetujui'",
    [archive.id, user.id]
  );
  const grants = await query(
    `SELECT id, access_type
     FROM archive_access_grants
     WHERE archive_id = $1 AND user_id = $2 AND revoked_at IS NULL
       AND valid_from <= NOW() AND valid_until > NOW()
       AND access_type = ANY($3::text[])`,
    [archive.id, user.id, ["view", "download", "edit"]]
  );
  // Disposisi hanya memuat METADATA arsip (judul, nomor), setara dengan daftar arsip yang menampilkan metadata
  // kepada pengguna ber-clearance cukup dengan need-to-know tanpa passkey. Karena itu efek CHALLENGE (step-up
  // passkey untuk membuka ISI arsip Rahasia, yang hanya muncul SESUDAH clearance dan need-to-know lolos) diterima
  // di sini; isi arsip tetap dijaga CHALLENGE di rute arsip. DENY (clearance kurang, tanpa need-to-know) ditolak.
  const decision = archivePolicyDecision(user, archive, "archive:view", {
    approvedLoan: loan.rows.length > 0,
    approvedAssignment,
    explicitAccessGrant: grants.rows,
    currentTime: new Date()
  });
  if (!decision.allowed && decision.effect !== "CHALLENGE") throw notFound();

  return archive;
}

const DISPOSITION_NOT_FOUND = "Disposisi tidak ditemukan";

// Disposisi yang tidak ada, yang tidak boleh dibaca (canReadDisposition; perbandingan unit aman terhadap NULL),
// dan yang arsipnya tidak boleh dilihat pembaca, semuanya dijawab 404 dengan pesan yang sama.
async function getDispositionForUser(id, user) {
  const result = await query("SELECT * FROM dispositions d WHERE d.id = $1", [id]);
  const disposition = result.rows[0];

  if (!disposition || !canReadDisposition(user, disposition)) throw createHttpError(404, DISPOSITION_NOT_FOUND);

  const relationship = dispositionRelationship(user, disposition);
  await ensureArchiveVisible(disposition.archive_id, user, {
    approvedAssignment: disposition.status !== "Dibatalkan" &&
      (relationship.sender || relationship.recipient || relationship.targetUnit),
    notFoundMessage: DISPOSITION_NOT_FOUND,
    missingIsVisible: true
  });

  return disposition;
}

// Notifikasi dikirim SESUDAH COMMIT; kegagalannya dicatat tetapi tidak membatalkan perubahan yang sudah tersimpan.
async function notifyAfterCommit(notification, requestId) {
  try {
    await createNotification(notification);
  } catch (error) {
    console.error(`[${requestId || "no-request-id"}] DISPOSITION_NOTIFICATION_FAILED ${String(error.code || error.message).slice(0, 120)}`);
  }
}

function dispositionSelectSql() {
  return `
    SELECT d.id, d.archive_id, d.from_user_id, d.to_user_id, d.to_unit_id, d.note, d.deadline,
           d.status, d.created_at, d.updated_at,
           a.title AS archive_title, a.document_number,
           fu.name AS from_user_name, tu.name AS to_user_name, ou.name AS to_unit_name
    FROM dispositions d
    JOIN archives a ON a.id = d.archive_id
    LEFT JOIN users fu ON fu.id = d.from_user_id
    LEFT JOIN users tu ON tu.id = d.to_user_id
    LEFT JOIN organization_units ou ON ou.id = d.to_unit_id
  `;
}

router.get(
  "/",
  authenticate,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = pagination(req.query);
    const scope = dispositionAccessWhere(req.user);
    const where = [...scope.where];
    const values = [...scope.values];
    let index = scope.nextIndex;

    const status = cleanText(req.query.status);
    if (status) {
      if (!DISPOSITION_STATUSES.includes(status)) throw createHttpError(422, "Status disposisi tidak valid");
      values.push(status);
      where.push(`d.status = $${index}`);
      index += 1;
    }

    const search = cleanText(req.query.search);
    if (search) {
      values.push(`%${search}%`);
      where.push(`(a.title ILIKE $${index} OR a.document_number ILIKE $${index} OR d.note ILIKE $${index})`);
      index += 1;
    }

    const archiveScope = dispositionArchiveAccessWhere(req.user, index);
    values.push(...archiveScope.values);
    where.push(archiveScope.where);
    index = archiveScope.nextIndex;

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const count = await query(
      `SELECT COUNT(*)::int AS total
       FROM dispositions d
       JOIN archives a ON a.id = d.archive_id
       ${whereSql}`,
      values
    );

    const data = await query(
      `${dispositionSelectSql()}
       ${whereSql}
       ORDER BY d.created_at DESC
       LIMIT $${index} OFFSET $${index + 1}`,
      [...values, limit, offset]
    );

    res.json({
      data: data.rows.map((row) => withCapabilities(req.user, row)),
      meta: { page, limit, total: count.rows[0].total }
    });
  })
);

// Penerima divalidasi di server (T11-01) dan clearance-nya harus mencukupi tingkat arsip (T11-13). Untuk tujuan
// unit, notifikasi hanya untuk anggota aktif unit dengan clearance cukup; tidak ada lagi siaran ke semua pengguna
// (siaran lama mengirim judul dan nomor arsip kepada setiap akun aktif).
async function resolveRecipients(body, archive) {
  const requiredClearance = securityLevelRank(archive.security_level);
  if (body.toUserId) {
    const result = await query("SELECT id, is_active, security_clearance FROM users WHERE id = $1", [body.toUserId]);
    const target = result.rows[0];
    if (!target || target.is_active !== true) throw createHttpError(422, "Tujuan user tidak valid atau tidak aktif");
    if (Number(target.security_clearance || 1) < requiredClearance) {
      throw createHttpError(422, "Security clearance user tujuan tidak mencukupi");
    }
    return [target.id];
  }

  const unit = await query("SELECT id FROM organization_units WHERE id = $1", [body.toUnitId]);
  if (!unit.rows[0]) throw createHttpError(422, "Unit tujuan tidak valid");
  const members = await query(
    "SELECT id, is_active, security_clearance FROM users WHERE unit_id = $1 AND is_active = TRUE",
    [body.toUnitId]
  );
  return members.rows
    .filter((member) => member.is_active === true && Number(member.security_clearance || 1) >= requiredClearance)
    .map((member) => member.id);
}

router.post(
  "/",
  authenticate,
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    if (!canCreateDisposition(req.user)) {
      throw createHttpError(403, "Hanya Admin, Inspektur, Sekretaris, atau Umpeg yang dapat membuat disposisi");
    }

    const archive = await ensureArchiveVisible(req.body.archiveId, req.user);
    const notifyUserIds = await resolveRecipients(req.body, archive);

    const client = await getClient();
    let created;
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `INSERT INTO dispositions (archive_id, from_user_id, to_user_id, to_unit_id, note, deadline, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'Dikirim')
         RETURNING *`,
        [
          req.body.archiveId,
          req.user.id,
          req.body.toUserId || null,
          req.body.toUnitId || null,
          req.body.note,
          req.body.deadline
        ]
      );
      created = { ...result.rows[0], status: "Dikirim" };
      await client.query(
        "INSERT INTO disposition_history (disposition_id, status, note, user_id) VALUES ($1, 'Dikirim', $2, $3)",
        [created.id, "Disposisi dibuat.", req.user.id]
      );
      await appendAuditLog(client, {
        userId: req.user.id,
        action: "CREATE",
        entity: "disposition",
        entityId: created.id,
        metadata: createAuditMetadata(req.body)
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    if (notifyUserIds.length) {
      await notifyAfterCommit({
        userIds: notifyUserIds,
        title: "Disposisi Baru",
        message: `${req.user.name} mengirim disposisi #${created.id} kepada Anda. Buka menu Disposisi untuk rinciannya.`,
        type: "disposition_created",
        entityId: created.id
      }, req.requestId);
    }

    res.status(201).json({ data: withCapabilities(req.user, created) });
  })
);

router.get(
  "/:id",
  authenticate,
  asyncHandler(async (req, res) => {
    await getDispositionForUser(req.params.id, req.user);

    const disposition = await query(`${dispositionSelectSql()} WHERE d.id = $1`, [req.params.id]);
    const history = await query(
      `SELECT h.id, h.status, h.note, h.created_at, u.name AS user_name
       FROM disposition_history h
       LEFT JOIN users u ON u.id = h.user_id
       WHERE h.disposition_id = $1
       ORDER BY h.created_at ASC`,
      [req.params.id]
    );

    res.json({ data: { ...withCapabilities(req.user, disposition.rows[0]), history: history.rows } });
  })
);

// Transisi maju sesuai alur kerja (dispositionPolicy.canTransitionDisposition). UPDATE bersyarat pada status yang
// terbaca sehingga perubahan bersamaan tidak saling menimpa (409).
router.patch(
  "/:id/status",
  authenticate,
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const disposition = await getDispositionForUser(req.params.id, req.user);
    if (!canTransitionDisposition(req.user, disposition, req.body.status)) {
      throw createHttpError(403, "Anda tidak dapat melakukan transisi status tersebut");
    }

    const client = await getClient();
    let updated;
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE dispositions
         SET status = $1, updated_at = NOW()
         WHERE id = $2 AND status = $3
         RETURNING *`,
        [req.body.status, req.params.id, disposition.status]
      );
      if (!result.rows[0]) throw createHttpError(409, "Status disposisi berubah; muat ulang data");
      updated = result.rows[0];
      await client.query(
        "INSERT INTO disposition_history (disposition_id, status, note, user_id) VALUES ($1, $2, $3, $4)",
        [req.params.id, req.body.status, req.body.note || "Status disposisi diperbarui.", req.user.id]
      );
      await appendAuditLog(client, {
        userId: req.user.id,
        action: "UPDATE_STATUS",
        entity: "disposition",
        entityId: Number(req.params.id),
        metadata: { from: disposition.status, status: req.body.status }
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    if (disposition.from_user_id && Number(disposition.from_user_id) !== Number(req.user.id)) {
      await notifyAfterCommit({
        userIds: [disposition.from_user_id],
        title: "Status Disposisi Diperbarui",
        message: `${req.user.name} mengubah status disposisi #${disposition.id} menjadi ${req.body.status}.`,
        type: "disposition_status",
        entityId: disposition.id
      }, req.requestId);
    }

    res.json({ data: withCapabilities(req.user, updated) });
  })
);

// Keputusan pemilik (Keputusan 2b): DELETE tidak lagi menghapus baris. Disposisi dibatalkan (status Dibatalkan),
// riwayat dan audit CANCEL ditambahkan, sehingga riwayat tetap utuh dan kompatibel dengan trigger append-only.
// Alasan bersifat opsional; klien tanpa body tetap didukung.
router.delete(
  "/:id",
  authenticate,
  validateBody(cancelSchema),
  asyncHandler(async (req, res) => {
    const disposition = await getDispositionForUser(req.params.id, req.user);
    if (!canCancelDisposition(req.user, disposition)) {
      throw createHttpError(403, "Anda tidak dapat membatalkan disposisi ini");
    }

    const client = await getClient();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE dispositions
         SET status = 'Dibatalkan', updated_at = NOW()
         WHERE id = $1 AND status = $2
         RETURNING id`,
        [req.params.id, disposition.status]
      );
      if (!result.rows[0]) throw createHttpError(409, "Status disposisi berubah; muat ulang data");
      await client.query(
        `INSERT INTO disposition_history (disposition_id, status, note, user_id)
         VALUES ($1, 'Dibatalkan', $2, $3)`,
        [req.params.id, cancelHistoryNote(req.body.reason), req.user.id]
      );
      await appendAuditLog(client, {
        userId: req.user.id,
        action: "CANCEL",
        entity: "disposition",
        entityId: Number(req.params.id),
        metadata: cancelAuditMetadata(req.body.reason)
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    res.status(204).send();
  })
);

export default router;
