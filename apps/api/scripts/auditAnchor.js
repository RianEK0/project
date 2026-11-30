import { verifyAuditChain, writeAuditAnchor } from "../src/services/audit.js";

// Pemakaian (dari folder apps/api, dengan environment yang sama seperti layanan API):
//   node scripts/auditAnchor.js write    -> operator: membuat jangkar PERTAMA (baseline) atau menambah jangkar
//   node scripts/auditAnchor.js append   -> terjadwal (timer): hanya menambah jangkar, tidak boleh membuat baseline
//   node scripts/auditAnchor.js verify   -> verifikasi rantai terhadap semua jangkar; kode keluar 1 bila gagal
const mode = process.argv[2] || "verify";
let code = 0;

try {
  if (mode === "verify") {
    const result = await verifyAuditChain();
    console.log(JSON.stringify(result, null, 2));
    code = result.valid && result.protected ? 0 : 1;
  } else if (mode === "write" || mode === "append") {
    const result = await writeAuditAnchor({ allowFirst: mode === "write" });
    console.log(JSON.stringify(result));
    code = result.written || result.reason === "unchanged" ? 0 : 1;
    if (!result.written && result.reason !== "unchanged") {
      console.error("AUDIT_ANCHOR_REFUSED reason=" + String(result.reason).replace(/[\r\n]/g, "_").slice(0, 80));
    }
  } else {
    console.error("Mode tidak dikenal. Gunakan: write | append | verify");
    code = 2;
  }
} catch (error) {
  console.error("AUDIT_ANCHOR_FAILED", error instanceof Error ? error.message : "unknown");
  code = 2;
}
process.exit(code);
