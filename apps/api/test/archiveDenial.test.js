// C1 (A1): penolakan akses arsip tidak boleh membocorkan keberadaan atau klasifikasi arsip.
// Basis data tiruan; tanpa server dan tanpa PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import archiveRoutes from "../src/routes/archives.js";
import { appWith, bearerFor, inject, installDbMock, isAuthenticateQuery, restoreDb, sessionUserRow } from "./support/routeHarness.js";

const app = appWith("/api/archives", archiveRoutes);
const ARCHIVES = {
  11: { id: 11, unit_id: 4, created_by: 9, security_level: "Rahasia", title: "Laporan Rahasia", document_number: "R-1" }
};
const LEAKY_FIELDS = ["securityLevel", "requiredClearance", "userClearance", "riskScore", "reason"];

function mockArchives(currentUser) {
  return installDbMock((sql, params) => {
    if (isAuthenticateQuery(sql)) return { rows: [sessionUserRow(currentUser)] };
    if (/SELECT \* FROM archives WHERE id = \$1/.test(sql)) {
      const row = ARCHIVES[Number(params[0])];
      return { rows: row ? [row] : [] };
    }
    return { rows: [] };
  });
}

test.afterEach(() => restoreDb());

test("C1: arsip Rahasia yang ditolak (clearance kurang) dijawab sama dengan arsip yang tidak ada, tanpa rincian", async () => {
  const lowClearance = { id: 70, role: "Irban Wilayah III", unitId: 3, securityClearance: 1 };
  const calls = mockArchives(lowClearance);
  const headers = { authorization: bearerFor(lowClearance) };
  const denied = await inject(app, { url: "/api/archives/11", headers });
  const missing = await inject(app, { url: "/api/archives/99999", headers });
  assert.equal(missing.status, 404);
  assert.equal(denied.status, missing.status, "penolakan harus sama dengan arsip tidak ada");
  assert.equal(denied.json?.message, missing.json?.message);
  assert.equal(denied.json?.details, undefined, "tidak boleh ada rincian keputusan");
  assert.doesNotMatch(denied.text, /Rahasia|requiredClearance|riskScore/);
  const event = calls.find((call) => /INSERT INTO security_events/.test(call.sql));
  assert.ok(event, "alasan penolakan tetap dicatat di security event");
  assert.match(JSON.stringify(event.params[7]), /insufficient_clearance/);
});

test("C1: CHALLENGE (passkey untuk arsip Rahasia) tetap 403 dengan hanya code dan action", async () => {
  const cleared = { id: 71, role: "Irban Wilayah IV", unitId: 4, securityClearance: 3 };
  mockArchives(cleared);
  const response = await inject(app, { url: "/api/archives/11", headers: { authorization: bearerFor(cleared) } });
  assert.equal(response.status, 403);
  assert.deepEqual(response.json?.details, { code: "PASSKEY_STEP_UP_REQUIRED", action: "confidential-archive-access" });
  for (const field of LEAKY_FIELDS) assert.equal(response.json?.details?.[field], undefined, `${field} tidak boleh dikirim`);
});
