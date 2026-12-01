import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { getClient, query } from "../config/db.js";
import { authenticate, authorize, requireRecentPasskeyFor } from "../middleware/auth.js";
import { createRateLimiter, getActiveBlocks } from "../middleware/security.js";
import { validateBody } from "../middleware/validate.js";
import { requireRouteId } from "../middleware/inputGuards.js";
import { asyncHandler, createHttpError, pagination } from "../utils/http.js";
import { appendAuditLog, logActivity } from "../services/audit.js";
import { decideCriticalApproval, listCriticalApprovals } from "../services/criticalApprovals.js";
import { listDataEgressHolds } from "../services/dataEgressProtection.js";
import { createNotification } from "../services/notificationService.js";

const router = Router();
const SECURITY_ROLES = ["Admin", "Inspektur"];
const allowedSeverities = new Set(["low", "medium", "high", "critical"]);
const allowedStatuses = new Set(["open", "reviewed", "resolved"]);

const updateStatusSchema = z.object({
  status: z.enum(["open", "reviewed", "resolved"])
});

const approvalDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().trim().min(10).max(500)
});

const releaseHoldSchema = z.object({
  reason: z.string().trim().min(10).max(500)
});

// T11-19 (keputusan 30 Nov 2026): saluran pelaporan insiden di dalam aplikasi untuk SEMUA pengguna yang login.
// Rute ini sengaja didaftarkan SEBELUM router.use(authorize(SECURITY_ROLES)) di bawah; rute keamanan lain tetap
// khusus Admin/Inspektur. Laporan dicatat di audit log (append-only, bertanda tangan) dan dikirim sebagai notifikasi
// ke Admin dan Inspektur yang aktif. Tidak ada tabel baru.
const INCIDENT_CATEGORIES = {
  perangkat_hilang: "Kehilangan perangkat",
  phishing: "Dugaan phishing",
  akses_tidak_sah: "Akses tidak sah",
  salah_kirim: "Salah kirim",
  kebocoran_data: "Kebocoran data",
  lainnya: "Lainnya"
};

const incidentReportSchema = z.object({
  category: z.enum(Object.keys(INCIDENT_CATEGORIES)),
  description: z.string().trim().min(10).max(2000),
  archiveId: z.coerce.number().int().positive().max(2147483647).optional()
});

const incidentReportRateLimit = createRateLimiter({
  scope: "incident-report",
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => "user:" + req.user.id,
  message: "Terlalu banyak laporan insiden dalam satu jam. Hubungi Admin secara langsung bila mendesak."
});

router.post(
  "/incidents",
  authenticate,
  incidentReportRateLimit,
  validateBody(incidentReportSchema),
  asyncHandler(async (req, res) => {
    const { category, description } = req.body;
    const archiveId = req.body.archiveId ?? null;
    const reporter = (await query(
      "SELECT u.name, u.username, u.role, ou.name AS unit_name FROM users u LEFT JOIN organization_units ou ON ou.id = u.unit_id WHERE u.id = $1",
      [req.user.id]
    )).rows[0] || {};
    await logActivity({
      userId: req.user.id,
      action: "SECURITY_INCIDENT_REPORTED",
      entity: "security_incident",
      entityId: null,
      metadata: { category, description, archiveId }
    });
    const recipients = (await query(
      "SELECT id FROM users WHERE is_active = TRUE AND role = ANY($1::text[])",
      [SECURITY_ROLES]
    )).rows.map((row) => row.id);
    const who = (reporter.name || reporter.username || "Pengguna") + " (" + (reporter.role || "-") +
      (reporter.unit_name ? ", " + reporter.unit_name : "") + ")";
    const summary = description.length > 300 ? description.slice(0, 300) + "..." : description;
    await createNotification({
      userIds: recipients,
      title: "Laporan insiden: " + INCIDENT_CATEGORIES[category],
      message: who + " melaporkan: " + summary + (archiveId ? " (arsip #" + archiveId + ")" : "") + ". Rincian lengkap di Audit Log.",
      type: "security_incident",
      entityId: archiveId
    });
    return res.status(201).json({
      message: "Laporan insiden terkirim ke Admin dan Inspektur. Simpan bukti pendukung dan ikuti arahan mereka.",
      data: { category }
    });
  })
);

router.use(authenticate, authorize(...SECURITY_ROLES));

router.get(
  "/approvals",
  asyncHandler(async (req, res) => {
    const status = ["pending", "approved", "rejected", "executed", "expired", ""].includes(req.query.status)
      ? req.query.status
      : "pending";
    return res.json({ data: await listCriticalApprovals({ status }) });
  })
);

router.post(
  "/approvals/:id/decision",
  requireRecentPasskeyFor("approve-critical-operation"),
  validateBody(approvalDecisionSchema),
  asyncHandler(async (req, res) => {
    const approvalId = Number(req.params.id);
    if (!Number.isSafeInteger(approvalId) || approvalId <= 0) {
      return res.status(422).json({ message: "ID approval tidak valid" });
    }
    const result = await decideCriticalApproval({
      approvalId,
      approver: req.user,
      decision: req.body.decision,
      reason: req.body.reason,
      req
    });
    return res.json({ message: "Keputusan approval berhasil dicatat.", data: result });
  })
);

router.get(
  "/egress-holds",
  asyncHandler(async (req, res) => res.json({ data: await listDataEgressHolds() }))
);

router.post(
  "/egress-holds/:id/release",
  requireRecentPasskeyFor("release-data-egress-hold"),
  validateBody(releaseHoldSchema),
  asyncHandler(async (req, res) => {
    const holdId = Number(req.params.id);
    if (!Number.isSafeInteger(holdId) || holdId <= 0) {
      return res.status(422).json({ message: "ID hold tidak valid" });
    }
    const client = await getClient();
    try {
      await client.query("BEGIN");
      const current = await client.query("SELECT * FROM data_egress_holds WHERE id = $1 FOR UPDATE", [holdId]);
      const hold = current.rows[0];
      if (!hold || hold.released_at) throw createHttpError(404, "Hold aktif tidak ditemukan");
      if (Number(hold.user_id) === Number(req.user.id)) {
        throw createHttpError(403, "Petugas tidak boleh melepas hold miliknya sendiri");
      }
      const updated = await client.query(
        `UPDATE data_egress_holds
         SET released_at = NOW(), released_by = $1, release_reason = $2
         WHERE id = $3 RETURNING *`,
        [req.user.id, req.body.reason, holdId]
      );
      await appendAuditLog(client, {
        userId: req.user.id,
        action: "DATA_EGRESS_HOLD_RELEASED",
        entity: "data_egress_hold",
        entityId: holdId,
        metadata: { affectedUserId: hold.user_id, reason: req.body.reason }
      });
      await client.query("COMMIT");
      return res.json({ message: "Hold data berhasil dilepas.", data: updated.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  })
);

router.get(
  "/summary",
  asyncHandler(async (req, res) => {
    const [totalsResult, severityResult, typeResult, recentResult, readinessResult] = await Promise.all([
      query(
        `SELECT
           COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS last_24_hours,
           COUNT(*) FILTER (WHERE status = 'open')::int AS open_events,
           COUNT(*) FILTER (WHERE status = 'open' AND severity IN ('high', 'critical'))::int AS urgent_open,
           (SELECT COUNT(*)::int FROM data_egress_holds
            WHERE released_at IS NULL AND blocked_until > NOW()) AS active_egress_holds
         FROM security_events`
      ),
      query(
        `SELECT severity, COUNT(*)::int AS total
         FROM security_events
         WHERE created_at >= NOW() - INTERVAL '24 hours'
         GROUP BY severity
         ORDER BY CASE severity
           WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END`
      ),
      query(
        `SELECT event_type, COUNT(*)::int AS total
         FROM security_events
         WHERE created_at >= NOW() - INTERVAL '24 hours'
         GROUP BY event_type
         ORDER BY total DESC, event_type ASC
         LIMIT 8`
      ),
      query(
        `SELECT se.id, se.event_type, se.severity, se.ip_address, se.request_id,
                se.method, se.path, se.status, se.metadata, se.created_at,
                u.name AS user_name
         FROM security_events se
         LEFT JOIN users u ON u.id = se.user_id
         ORDER BY se.created_at DESC
         LIMIT 8`
      ),
      query(
        `SELECT COUNT(*)::int AS active_officers,
                COUNT(*) FILTER (WHERE u.mfa_enabled)::int AS mfa_ready,
                COUNT(*) FILTER (WHERE EXISTS (
                  SELECT 1 FROM passkey_credentials pc WHERE pc.user_id = u.id
                ))::int AS passkey_ready
         FROM users u
         WHERE u.is_active = TRUE AND u.role IN ('Admin', 'Inspektur')`
      )
    ]);

    res.json({
      data: {
        totals: totalsResult.rows[0],
        bySeverity: severityResult.rows,
        byType: typeResult.rows,
        recentEvents: recentResult.rows,
        controlReadiness: readinessResult.rows[0],
        activeBlocks: await getActiveBlocks(),
        antivirus: {
          configured: Boolean(env.clamavHost),
          required: env.clamavRequired
        }
      }
    });
  })
);

router.get(
  "/events",
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = pagination(req.query);
    const values = [];
    const conditions = [];

    if (allowedSeverities.has(req.query.severity)) {
      values.push(req.query.severity);
      conditions.push(`se.severity = $${values.length}`);
    }
    if (allowedStatuses.has(req.query.status)) {
      values.push(req.query.status);
      conditions.push(`se.status = $${values.length}`);
    }
    if (req.query.type) {
      values.push(String(req.query.type).trim().slice(0, 80));
      conditions.push(`se.event_type = $${values.length}`);
    }
    if (req.query.search) {
      values.push(`%${String(req.query.search).trim().slice(0, 120)}%`);
      conditions.push(`(se.ip_address ILIKE $${values.length} OR se.path ILIKE $${values.length} OR se.request_id ILIKE $${values.length})`);
    }

    const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const countResult = await query(`SELECT COUNT(*)::int AS total FROM security_events se ${whereSql}`, values);

    values.push(limit, offset);
    const dataResult = await query(
      `SELECT se.id, se.event_type, se.severity, se.ip_address, se.request_id,
              se.method, se.path, se.status, se.metadata, se.created_at,
              u.name AS user_name
       FROM security_events se
       LEFT JOIN users u ON u.id = se.user_id
       ${whereSql}
       ORDER BY se.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    res.json({
      data: dataResult.rows,
      meta: { page, limit, total: countResult.rows[0].total }
    });
  })
);

router.patch(
  "/events/:id/status",
  requireRouteId("id", { bigint: true }),
  validateBody(updateStatusSchema),
  asyncHandler(async (req, res) => {
    const client = await getClient();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE security_events
         SET status = $1, reviewed_by = $2,
             reviewed_at = CASE WHEN $1 = 'open' THEN NULL ELSE NOW() END
         WHERE id = $3 RETURNING *`,
        [req.body.status, req.user.id, req.params.id]
      );
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Insiden keamanan tidak ditemukan" });
      }
      await appendAuditLog(client, {
        userId: req.user.id,
        action: "SECURITY_EVENT_STATUS_CHANGED",
        entity: "security_event",
        entityId: Number(req.params.id),
        metadata: { status: req.body.status }
      });
      await client.query("COMMIT");
      return res.json({ data: result.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  })
);

export default router;
