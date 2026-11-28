# SECURITY_CHANGELOG: perbaikan keamanan autentikasi dan otorisasi SIPADI (OWASP WSTG)

Branch: `hardening/security-2026-11` (baseline `9e3a78f`). Satu temuan atau kelompok temuan sejenis = satu commit.
Status "uji unit" berarti lulus di sandbox. Status pada VM lab dicatat di matriks uji ulang (dokumen terpisah,
dibuat dari keluaran skrip uji, bukan dari klaim di sini). Tidak ada berkas historis, baris `audit_logs`, atau tanda tangan
audit yang diubah oleh perubahan mana pun di bawah.

## Perbaikan kode aplikasi

| ID uji | Perbaikan | Commit | Berkas utama | Cara verifikasi manual | Risiko tersisa |
|---|---|---|---|---|---|
| T07 (butir validasi masukan) | Validasi masukan terpusat; kesalahan klien menjadi 4xx, bukan 500 | `cd9bdc1` | `middleware/inputGuards.js`, `middleware/error.js`, `utils/validation.js`, rute | Kirim JSON rusak, `limit=abc`, karakter NUL ke endpoint daftar: harus 400/422. `node --test apps/api/test/inputValidation.test.js` | Rute baru harus memakai penjaga yang sama |
| T07-34, T09-28 | Bawaan aman: rincian galat tidak dikirim, plaintext ditolak bila kunci ada, kunci divalidasi saat start | `f27914a` | `config/env.js`, `middleware/error.js` | Picu galat 5xx: respons tanpa stack. Isi kunci 48 byte: aplikasi menolak start dengan pesan jelas | Mode lab `development` tetap memakai bawaan lab |
| T03-08, T03-10 | Batas koneksi, timeout server, antrean terbatas untuk hash kata sandi (503 + `Retry-After`) | `70205f3` | `utils/serverLimits.js`, `services/passwordHasher.js`, `utils/concurrencyLimiter.js` | Rentetan login bersamaan: `/api/health` tetap menjawab; antrean penuh menjawab 503 | `bcryptjs` tetap di thread utama (native bcrypt sengaja tidak dipakai) |
| T04-02 | `TRUST_PROXY_HOPS` divalidasi ketat (0 sampai 3), bukan dijepit diam-diam | `827b563` | `config/env.js` | Isi nilai 9: aplikasi menolak start | Pemisahan IP per klien tidak dapat dibuktikan di lab (satu klien); uji di staging |
| T06-07, T06-24 | Trigger append-only pada enam tabel log (UPDATE/DELETE/TRUNCATE ditolak; pengecualian terbatas pada `security_events` dan `archive_loan_histories`) | `61bf7e9` | `db/hardening/001_append_only_logs*.sql` | `...verify.sql` harus berakhir `PASS=35 FAIL=0 NOT TESTED=0`; coba `UPDATE disposition_history ...` sebagai peran aplikasi: ditolak | Superuser dapat menonaktifkan trigger; `db/seed.js` hanya pada basis data yang belum dimigrasi |
| T11-07 | Alasan pembatalan disposisi disimpan di metadata audit; penerima dicatat; tenggat lampau ditolak untuk disposisi baru | `555568b` | `routes/dispositions.js`, `services/dispositionInput.js` | Batalkan disposisi dengan alasan; cek `audit_logs.metadata`. Buat disposisi bertenggat kemarin: ditolak | Data historis tidak diubah |
| T11-01, T11-07 | Dialog konfirmasi penerima dan alasan pembatalan di halaman disposisi (tanpa `window.confirm`) | `99df0a4` | `apps/web/app/(app)/dispositions/page.jsx`, `lib/dispositionConfirm.mjs` | Buat disposisi: dialog ringkasan muncul sebelum dikirim | T11-01 tetap TEMUAN pada tingkat API (permintaan langsung tidak melewati dialog) |
| T10-18 s.d. T10-25 | Ekspor backup setia (format v2: tipe kolom dari katalog, checksum per tabel); ekspor kosong/tidak lengkap dan backup tanpa enkripsi ditolak; penjaga penyusutan drastis | `0679565` | `services/systemBackup.js`, `routes/system.js` | Ekspor backup lalu bandingkan jumlah baris; backup kosong ditolak (503). Pemulihan dalam aplikasi: 503 | Pemulihan dalam aplikasi DINONAKTIFKAN (butir restore tercatat "dinonaktifkan", bukan PASS); ekspor adalah ekspor logis, bukan snapshot |
| T07-31 | CSP berbasis nonce per permintaan (`script-src` tanpa `'unsafe-inline'`) | `fde044d` | `apps/web/proxy.js`, `lib/csp.mjs`, `app/layout.jsx`, `next.config.mjs` | `curl -sI <web>/login` dua kali: nonce berbeda; semua `<script>` sebaris bernonce; konsol browser tanpa pelanggaran CSP | `style-src` tetap `'unsafe-inline'`; semua halaman dirender per permintaan |
| Audit (temuan investigasi, bukan ID T) | Tanda tangan audit dihitung atas metadata dalam bentuk yang persis tersimpan (kunci `undefined` dibuang jsonb tetapi ditandatangani sebagai `null`) | `04b9ea5` | `services/audit.js` | `node --test apps/api/test/auditSigning.test.js` (gagal sebelum perbaikan, lulus sesudah) | Hanya baris BARU; baris historis yang terdampak tidak dapat dan tidak akan diperbaiki; rantai historis `invalidSignatures` dijelaskan oleh skrip investigasi, bukan diubah |

## Perubahan operasional (toolkit lab dan templat `deploy/`, bukan kode aplikasi)

| ID uji | Perubahan | Cara verifikasi manual | Risiko tersisa |
|---|---|---|---|
| T06-32 | Salinan env lama yang tidak dirujuk unit diubah ke `600 root:root` (dengan berkas pembatal); env aktif tidak disentuh | `ls -l /opt/sipadi-lab/secrets` | Kunci TLS lab dan berkas rahasia lain di luar pola hanya didaftar |
| T06-33 | Berkas world-writable hanya didaftar, tidak diubah | Daftar di `~/sipadi_world_writable_*.txt` | Perlu keputusan pemilik per berkas |
| T06-34 | Sandbox systemd bertahap tingkat 1 sampai 3 dengan uji kesehatan dan pembatalan otomatis; `systemd-analyze security` sebelum/sesudah | `systemd-analyze security sipadi-lab-api-after` | `MemoryDenyWriteExecute` tidak dipakai (JIT Node.js) |
| T02-05 | Aturan nftables di tabel terpisah dengan pembatalan otomatis 2 menit dan konfirmasi SSH baru | `nft list table inet sipadi_lab` | Hanya berlaku sampai reboot (tidak dipasang permanen otomatis); `deploy/nftables` untuk produksi |
| T06-11 | Daftar basis data dan peran sisa pengujian diusulkan untuk dihapus | `~/sipadi_usulan_hapus_*.txt` | Penghapusan hanya setelah persetujuan tertulis pemilik |
| Dokumentasi | Templat systemd/nftables/nginx, pemulihan `pg_dump`/`pg_restore`, catatan CSP nonce, dokumen kesiapan produksi | `deploy/README-deploy.md`, `deploy/PRODUCTION-READINESS.md` | Templat belum diuji sebagai produksi |

## Keputusan yang sengaja tidak dilakukan

- Tidak menambah dependensi baru (bcrypt native) dan tidak mengaktifkan Redis/S3 di lab.
- Tidak menghidupkan pemulihan dalam aplikasi; pemulihan resmi lewat `pg_restore` (lihat README-deploy bagian 9).
- Tidak mengubah, menandatangani ulang, atau menghapus baris historis `audit_logs`.
