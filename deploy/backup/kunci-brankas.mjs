// Brankas kunci SIPADI: membungkus kunci yang tidak ikut pg_dump menjadi satu berkas terenkripsi
// (scrypt N=2^17 lalu AES-256-GCM) dan menguji bahwa berkas itu dapat dibuka. Frasa dibaca dari stdin,
// jangan dari argumen perintah. Nilai kunci tidak pernah dicetak. Lihat deploy/backup/DR_RUNBOOK.md.
//   printf '%s\n' "$FRASA" | sudo node kunci-brankas.mjs bungkus /etc/sipadi/api.env > kunci-TANGGAL.json
//   printf '%s\n' "$FRASA" | sudo node kunci-brankas.mjs uji /etc/sipadi/api.env kunci-TANGGAL.json
// Exit: 0 terbuka dan sama, 2 frasa kurang dari 10 karakter, 3 terbuka tetapi berbeda dari env, 4 ditolak.
import { readFileSync } from "node:fs";
import { randomBytes, scryptSync, createCipheriv, createDecipheriv, timingSafeEqual } from "node:crypto";
const [mode, envPath, bundlePath] = process.argv.slice(2);
const NAME_RE = /^((MFA|FILE|BACKUP)_ENCRYPTION_KEY(_ID)?|AUDIT_SIGNING_KEY(_ID)?|AUDIT_ANCHOR_KEY(_ID)?|[A-Z0-9_]*PREVIOUS[A-Z0-9_]*KEYS)$/;
const EXPECTED = ["MFA_ENCRYPTION_KEY", "FILE_ENCRYPTION_KEY", "BACKUP_ENCRYPTION_KEY", "AUDIT_SIGNING_KEY", "AUDIT_ANCHOR_KEY"];
const AAD = Buffer.from("sipadi-key-bundle:v1");
const MAXMEM = 256 * 1024 * 1024;
const keys = readFileSync(envPath, "utf8").split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter((m) => m && NAME_RE.test(m[1])).map((m) => [m[1], m[2]]);
const plain = Buffer.from(JSON.stringify(Object.fromEntries(keys)));
const pass = readFileSync(0, "utf8").split(/\r?\n/)[0] || "";
if (pass.length < 10) { console.error("frasa sandi kosong atau kurang dari 10 karakter"); process.exit(2); }
if (mode === "bungkus") {
  const KDF = { name: "scrypt", N: 131072, r: 8, p: 1 };
  const salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", scryptSync(pass, salt, 32, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: MAXMEM }), iv);
  c.setAAD(AAD);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  process.stdout.write(JSON.stringify({ format: "sipadi-key-bundle", version: 1, created: new Date().toISOString(), names: keys.map((k) => k[0]), kdf: { ...KDF, salt: salt.toString("base64") }, cipher: "aes-256-gcm", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ciphertext: ct.toString("base64") }, null, 2) + "\n");
  console.error(`dibungkus: ${keys.length} entri (${keys.map(([n, v]) => `${n}[${v.length}]`).join(", ")})`);
  const missing = EXPECTED.filter((n) => !keys.some((k) => k[0] === n));
  console.error(missing.length ? `PERHATIAN, tidak ada di env: ${missing.join(", ")}` : "semua kunci wajib ada");
} else if (mode === "uji") {
  const b = JSON.parse(readFileSync(bundlePath, "utf8"));
  try {
    const d = createDecipheriv("aes-256-gcm", scryptSync(pass, Buffer.from(b.kdf.salt, "base64"), 32, { N: b.kdf.N, r: b.kdf.r, p: b.kdf.p, maxmem: MAXMEM }), Buffer.from(b.iv, "base64"));
    d.setAAD(AAD); d.setAuthTag(Buffer.from(b.tag, "base64"));
    const out = Buffer.concat([d.update(Buffer.from(b.ciphertext, "base64")), d.final()]);
    const same = out.length === plain.length && timingSafeEqual(out, plain);
    console.log(`TERBUKA: ${b.names.length} entri | isi ${same ? "SAMA persis dengan env saat ini" : "BERBEDA dari env saat ini"}`);
    process.exit(same ? 0 : 3);
  } catch {
    console.log("DITOLAK: frasa sandi salah atau berkas brankas rusak");
    process.exit(4);
  }
}
