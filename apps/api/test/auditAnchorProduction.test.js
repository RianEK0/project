import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { assertProductionAnchorConfig } from "../src/services/auditAnchor.mjs";

const key = () => crypto.randomBytes(24).toString("hex");
const prod = (extra = {}) => ({ NODE_ENV: "production", ...extra });
const full = (extra = {}) => prod({
  AUDIT_ANCHOR_REQUIRED: "true",
  AUDIT_ANCHOR_FILE: "/var/lib/sipadi-anchor/audit-anchors.jsonl",
  AUDIT_ANCHOR_KEY: key(),
  AUDIT_ANCHOR_KEY_ID: "anchor-v1",
  ...extra
});

test("T12: di luar production jangkar tidak dipaksa", () => {
  assert.equal(assertProductionAnchorConfig({ NODE_ENV: "development" }), null);
});

test("T12: production tanpa pengaturan jangkar menolak start", () => {
  assert.throws(() => assertProductionAnchorConfig(prod()), /AUDIT_ANCHOR_REQUIRED=true dan AUDIT_ANCHOR_FILE wajib/);
});

test("T12: production dengan berkas jangkar tanpa AUDIT_ANCHOR_REQUIRED menolak start (protected=true menyesatkan)", () => {
  assert.throws(() => assertProductionAnchorConfig(full({ AUDIT_ANCHOR_REQUIRED: "" })), /AUDIT_ANCHOR_REQUIRED=true dan AUDIT_ANCHOR_FILE wajib/);
});

test("T12: production dengan AUDIT_ANCHOR_REQUIRED tetapi tanpa berkas menolak start", () => {
  assert.throws(() => assertProductionAnchorConfig(prod({ AUDIT_ANCHOR_REQUIRED: "true" })), /AUDIT_ANCHOR_FILE wajib diisi/);
});

test("T12: kunci jangkar yang sama dengan kunci tanda tangan audit ditolak", () => {
  const k = key();
  assert.throws(() => assertProductionAnchorConfig(full({ AUDIT_ANCHOR_KEY: k }), { forbiddenKeys: [k] }), /wajib berbeda/);
});

test("T12: pengaturan production yang lengkap diterima", () => {
  const config = assertProductionAnchorConfig(full());
  assert.equal(config.enabled, true);
  assert.equal(config.required, true);
});

test("T12: server.js memeriksa jangkar sebelum mendengarkan port", () => {
  const src = fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const check = src.indexOf("assertProductionAnchorConfig(process.env");
  assert.ok(check > 0 && check < src.indexOf("server.listen(env.port, env.listenHost"));
});

test("T12: templat systemd jangkar memakai user khusus dan hanya boleh menulis folder jangkar", () => {
  const unit = fs.readFileSync(new URL("../../../deploy/systemd/sipadi-audit-anchor.service", import.meta.url), "utf8");
  assert.match(unit, /^User=sipadi_anchor$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/sipadi-anchor$/m);
  assert.match(unit, /scripts\/auditAnchor\.js append$/m);
});
