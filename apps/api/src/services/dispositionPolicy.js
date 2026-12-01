// Kebijakan disposisi (diselaraskan dengan lab). Tanpa dependensi supaya dapat diuji tanpa database.
// GLOBAL_READ_ROLES sama dengan GLOBAL_ROLES / canAccessAll di middleware/auth.js V2.
const GLOBAL_READ_ROLES = new Set(["Admin", "Inspektur", "Sekretaris", "Umpeg"]);
const SUPERVISOR_ROLES = new Set(["Admin", "Inspektur"]);

const FORWARD_TRANSITIONS = Object.freeze({
  Dikirim: new Set(["Dibaca", "Diproses"]),
  Dibaca: new Set(["Diproses"]),
  Diproses: new Set(["Selesai"]),
  Selesai: new Set(),
  Dibatalkan: new Set()
});

function sameId(left, right) {
  return left !== undefined && left !== null && right !== undefined && right !== null && Number(left) === Number(right);
}

export function dispositionRelationship(user, disposition) {
  return {
    sender: sameId(disposition?.from_user_id, user?.id),
    recipient: sameId(disposition?.to_user_id, user?.id),
    targetUnit: sameId(disposition?.to_unit_id, user?.unitId ?? user?.unit_id),
    supervisor: SUPERVISOR_ROLES.has(user?.role),
    globalReader: GLOBAL_READ_ROLES.has(user?.role)
  };
}

export function canReadDisposition(user, disposition) {
  const relationship = dispositionRelationship(user, disposition);
  return relationship.globalReader || relationship.sender || relationship.recipient || relationship.targetUnit;
}

export function canTransitionDisposition(user, disposition, nextStatus) {
  const relationship = dispositionRelationship(user, disposition);
  const currentStatus = String(disposition?.status || "");
  const requestedStatus = String(nextStatus || "");

  if (requestedStatus === currentStatus) return false;
  if (requestedStatus === "Dibatalkan") return false;

  const workflowActor = relationship.recipient || relationship.targetUnit || relationship.supervisor;
  return workflowActor && Boolean(FORWARD_TRANSITIONS[currentStatus]?.has(requestedStatus));
}

export function canCancelDisposition(user, disposition) {
  const relationship = dispositionRelationship(user, disposition);
  const status = String(disposition?.status || "");
  return !["Selesai", "Dibatalkan"].includes(status) && (relationship.sender || relationship.supervisor);
}

export function dispositionCapabilities(user, disposition) {
  const allowedTransitions = Object.keys(FORWARD_TRANSITIONS).filter(
    (status) => status !== "Dibatalkan" && canTransitionDisposition(user, disposition, status)
  );
  return {
    can_update_status: allowedTransitions.length > 0,
    can_cancel: canCancelDisposition(user, disposition),
    allowed_statuses: allowedTransitions
  };
}

export function allowedDispositionTransitions(user, disposition) {
  return Object.keys(FORWARD_TRANSITIONS).filter((status) => canTransitionDisposition(user, disposition, status));
}
