# Kesiapan produksi SIPADI (dokumen kesiapan, BUKAN pernyataan bahwa aplikasi siap produksi)

Branch `hardening/security-2026-11` memperbaiki sebagian temuan hasil uji OWASP WSTG pada autentikasi dan otorisasi.
Dokumen ini memisahkan apa yang sudah dibuktikan di lab dari apa yang belum bisa dibuktikan di lab.

## Sudah dibuktikan (lab: VM Debian, basis data dummy, `NODE_ENV=development`)

- Perbaikan kode lolos uji unit di sandbox dan, bila disebut di `SECURITY_CHANGELOG.md`, uji ulang skrip T03 sampai T11 pada VM.
- Trigger append-only: 35 pemeriksaan verifikasi, termasuk UPDATE/DELETE/TRUNCATE (TRUNCATE ... CASCADE) oleh peran aplikasi dan pemilik.
- CSP berbasis nonce diperiksa pada header dan HTML (nonce berbeda tiap permintaan; semua `<script>` sebaris bernonce).
- Sandbox systemd tingkat 1 sampai 3 dan aturan nftables diterapkan pada VM dengan pembatalan otomatis.

## Belum dapat dibuktikan di lab (harus diuji di staging)

| Hal | Mengapa belum | Cara membuktikan |
|---|---|---|
| Boot `NODE_ENV=production` | Redis berpassword dan S3/KMS tidak ada di lab | Isi `deploy/env.production.example`, jalankan `node scripts/go-live-preflight.mjs`, start API |
| Pemisahan IP per klien (`TRUST_PROXY_HOPS`) | Lab hanya punya satu klien (loopback) dan tidak ada proxy tepercaya; terukur: nilai 1 tanpa proxy tepercaya mempercayai header klien, jadi lab memakai 0 | Prosedur bagian 4 melalui pintu masuk publik |
| TLS dan HSTS | Tidak ada TLS di depan aplikasi di lab | Pasang nginx (`deploy/nginx`), `nginx -t`, `curl -sI` |
| Pemulihan backup penuh | Restore dalam aplikasi dinonaktifkan; latihan `pg_restore` lulus di staging lab 1 Des 2026 (data dummy, lihat DR_RUNBOOK); belum diuji pada data nyata | Latihan pemulihan ke basis data kosong (bagian 9) |
| Beban nyata | Data uji hanya puluhan baris | Uji beban di staging |
| Rantai audit historis | Baris lama yang tanda tangannya tak dapat diverifikasi tidak dapat diperbaiki tanpa mengubah catatan | Lihat hasil investigasi audit pada `SECURITY_CHANGELOG.md`; baris baru diverifikasi |

## Keterbatasan yang diketahui

- Pemulihan di dalam aplikasi dinonaktifkan (HTTP 503) sampai rancangan ulang dan uji pemulihan penuh.
- `style-src` masih `'unsafe-inline'` (risiko sisa: penyuntikan CSS).
- Konfirmasi penerima disposisi ada di antarmuka (T11-01); pada tingkat API, permintaan langsung tetap dapat membuat disposisi.
- Ekspor di dalam aplikasi adalah ekspor logis, bukan snapshot konsisten; cadangan utama adalah `pg_dump`.
- `bcryptjs` murni JavaScript dilindungi antrean, bukan diganti.
- Akun administrator basis data dapat menonaktifkan trigger append-only; perlindungannya terhadap aplikasi yang dibobol.

## Daftar periksa sebelum data nyata

1. Secret baru dibuat per lingkungan (bagian 2), disimpan di secret manager, tidak ada salinan lama (`*.bak*`) yang terbaca layanan.
2. `NODE_ENV=production` dengan Redis, S3/KMS, dan enkripsi berkas aktif; `go-live-preflight` bersih.
3. TLS di depan aplikasi, `TRUST_PROXY_HOPS` dibuktikan dengan uji, `deploy/nginx` diuji.
4. Migrasi append-only diterapkan dan diverifikasi (`RINGKASAN: ... FAIL=0`).
5. Sandbox systemd dan packet filter terpasang; `systemd-analyze security` dicatat.
6. Latihan pemulihan `pg_restore` ke basis data kosong berhasil dan jumlah barisnya sama.
7. Uji ulang skrip uji keamanan pada staging; butir TEMUAN yang tersisa diterima tertulis oleh pemilik risiko.

## Bukti lab 1 Desember 2026 (VM staging, data dummy)

| Butir | Hasil | Commit |
|---|---|---|
| Boot `NODE_ENV=production` | Instance uji lolos semua pemeriksaan start (konfigurasi, verifikasi bucket, jangkar audit); health `ok` dalam 3 detik | - |
| TLS PostgreSQL | CA lab dan sertifikat `127.0.0.1`/`localhost`; API `DATABASE_SSL_MODE=verify-full`, koneksi TLSv1.3; regresi U1-U4 6 PASS | - |
| S3 + KMS (emulator moto) | Bucket dengan versioning, blokir akses publik, enkripsi default `aws:kms`; unggah dan baca ulang sama, isi asli tidak terbaca di S3 | 9c4dea9 |
| Penjaga unggahan polos | `persistEncryptedUpload` menolak berkas yang belum terenkripsi (`UNENCRYPTED_UPLOAD_BLOCKED`) | 9c4dea9 |
| Passkey arsip Rahasia | `CONFIDENTIAL_PASSKEY_REQUIRED=true`: tanpa passkey 403 `PASSKEY_STEP_UP_REQUIRED`; sesi login passkey diizinkan 15 menit | - |
| Backup offsite | pg_dump terenkripsi ikut snapshot; Object Lock menolak penghapusan; pemulihan dari offsite 27/27 tabel dan 17/17 trigger dalam 1,27 detik | 8717c66 |
| `DATABASE_SSL_MODE` production | `disable`/`require` ke host lain ditolak kecuali `DATABASE_PRIVATE_NETWORK=true` (Compose bridge privat) | 5ed62c1 |

Masih menunggu VPS: S3 dan KMS sungguhan (bukan emulator), domain dan HTTPS asli, uji browser dalam mode production, drill RTO production.
