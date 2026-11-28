import { query } from "../config/db.js";
import { asyncHandler, createHttpError } from "../utils/http.js";
import { archivePolicyDecision } from "../services/permissions.js";
import { recordSecurityEvent } from "../services/securityEvents.js";

export async function getArchiveById(id) {
  const result = await query("SELECT * FROM archives WHERE id = $1", [id]);
  const archive = result.rows[0];

  if (!archive) {
    throw createHttpError(404, "Arsip tidak ditemukan");
  }

  return archive;
}

const grantTypesByAccess = {
  view: ["view", "download", "edit"],
  download: ["download"],
  edit: ["edit"]
};

function accessTypeFor(action = "archive:view") {
  if (action === "archive:download" || action === "archive:export") return "download";
  if (["archive:update", "archive:delete", "archive:verify", "archive:approve"].includes(action)) return "edit";
  return "view";
}

export function requireArchivePermission(getAllowed, message, options = {}) {
  return asyncHandler(async (req, res, next) => {
    const archive = await getArchiveById(req.params.id);
    const action = options.action || "archive:view";
    const accessType = options.accessType || accessTypeFor(action);

    const loanResult = await query(
      "SELECT id FROM archive_loans WHERE archive_id = $1 AND user_id = $2 AND status = 'Disetujui'",
      [archive.id, req.user.id]
    );
    const hasApprovedLoan = loanResult.rows.length > 0;
    const grantResult = await query(
      `SELECT id, access_type
       FROM archive_access_grants
       WHERE archive_id = $1
         AND user_id = $2
         AND revoked_at IS NULL
         AND valid_from <= NOW()
         AND valid_until > NOW()
         AND access_type = ANY($3::text[])`,
      [archive.id, req.user.id, grantTypesByAccess[accessType] || ["view"]]
    );
    const context = {
      approvedLoan: hasApprovedLoan,
      explicitAccessGrant: grantResult.rows,
      ip: req.ip,
      requestId: req.requestId,
      currentTime: new Date()
    };

    if (!getAllowed(req.user, archive, context)) {
      const decision = archivePolicyDecision(req.user, archive, action, context);
      // Rincian keputusan (klasifikasi, clearance, skor risiko, alasan) hanya dicatat di server. Klien yang
      // ditolak tidak boleh dapat membedakan arsip tersembunyi dari arsip yang tidak ada, dan tidak boleh
      // mengetahui klasifikasinya.
      void recordSecurityEvent({
        type: "ARCHIVE_ACCESS_DENIED",
        severity: "low",
        req,
        userId: req.user.id,
        metadata: {
          archiveId: archive.id,
          action,
          effect: decision.effect,
          code: decision.code || null,
          reason: decision.reason || null,
          securityLevel: decision.securityLevel || null,
          requiredClearance: decision.requiredClearance ?? null,
          userClearance: decision.userClearance ?? null,
          riskScore: decision.riskScore ?? null
        }
      }).catch(() => undefined);

      if (decision.effect === "CHALLENGE") {
        // Langkah tambahan (passkey) yang dapat diselesaikan pengguna: klien membutuhkan code dan action saja.
        throw createHttpError(403, "Konfirmasi identitas diperlukan untuk melanjutkan", {
          code: decision.code || "PASSKEY_STEP_UP_REQUIRED",
          action: decision.action
        });
      }
      throw createHttpError(404, "Arsip tidak ditemukan");
    }

    req.archive = archive;
    next();
  });
}
