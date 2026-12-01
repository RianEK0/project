# SIPADI: panduan deploy dan konfigurasi keamanan

> **Catatan porting ke Sipadi V2.** Dokumen ini berasal dari salinan lab dan dibawa apa adanya
> sebagai dokumentasi. Perbedaan dengan V2:
> - API V2 mendengarkan di semua antarmuka (bukan hanya `127.0.0.1`) karena berjalan di
>   kontainer Docker dan dipanggil web lewat `http://api:4000` (`docker-compose.security.yml`).
>   Pernyataan "API hanya mendengarkan di 127.0.0.1" di bawah tidak berlaku untuk V2; isolasi
>   jaringan V2 diatur oleh jaringan Docker dan `deploy/firewall/`.
> - Konfigurasi production utama V2 tetap `deploy/security.env.example` dan
>   `docker-compose.security.yml` (bawaan `TRUST_PROXY_HOPS=2`). `deploy/env.production.example`
>   di sini adalah daftar periksa tambahan, bukan pengganti.
> - Prosedur backup dan pemulihan V2 ada di `deploy/backup/DR_RUNBOOK.md`.
> - Restore di dalam aplikasi (`POST /api/system/backup/restore`) kini DINONAKTIFKAN di V2 (503),
>   sama seperti bagian 9 di bawah (keputusan pemilik, 28 Nov 2026). `deploy/backup/DR_RUNBOOK.md`
>   sudah diperbarui ke pemulihan lewat `pg_restore`.
> - BELUM TERUKUR di V2: topologi V2 adalah klien, WAF (`owasp/modsecurity-crs` nginx), Next.js, API,
>   dengan `TRUST_PROXY_HOPS=2`. Lab mengukur bahwa Next.js meneruskan `X-Forwarded-For` apa adanya
>   (tidak menambahkan alamat). Bila WAF menambahkan (bukan menimpa) header itu, nilai 2 membuat IP
>   klien dapat dipalsukan (T04-03). Ukur dengan prosedur bagian 4 lewat port WAF sebelum produksi;
>   nilai V2 tidak diubah oleh porting ini.

Dokumen ini menjelaskan konfigurasi yang dibutuhkan agar perbaikan keamanan pada branch
`hardening/security-2026-11` bekerja. Setiap klaim diberi status uji di bagian 7. Yang belum
diuji ditulis sebagai belum diuji.

## 1. Cakupan

- Lab (VM): mode `NODE_ENV=development`, basis data dummy, dengan Redis dan ClamAV (staging 1 Des 2026), tanpa S3 dan KMS. Cocok untuk
  pengujian dan demo, bukan untuk data nyata.
- Production: `NODE_ENV=production` memaksa Redis berpassword, S3 dengan KMS, enkripsi berkas,
  ABAC, passkey, origin HTTPS, dan secret yang berbeda satu sama lain (`apps/api/src/config/env.js`).
  Daftar variabel ada di `deploy/env.production.example`. Aplikasi tidak bisa dijalankan dalam mode
  production di lab karena S3/KMS tidak tersedia di sana.
- Pemeriksaan tambahan sebelum go-live: `node scripts/go-live-preflight.mjs` dan
  `node scripts/security-static-check.mjs`.

## 2. Membuat rahasia dan kunci yang valid

Kunci AES-256 (`MFA_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY`, `FILE_ENCRYPTION_KEY`) harus tepat 32
byte, ditulis sebagai base64 atau 64 karakter heksadesimal.

```
openssl rand -base64 32     # kunci AES-256
openssl rand -base64 48     # JWT_SECRET, RECOVERY_CODE_PEPPER, AUDIT_SIGNING_KEY, METRICS_TOKEN
```

Kesalahan yang pernah terjadi: string acak sepanjang 64 karakter yang bukan heksadesimal murni tidak
dianggap hex, lalu dibaca sebagai base64 dan menghasilkan 48 byte, sehingga ditolak. Panjang teks
tidak menentukan validitas; yang menentukan adalah jumlah byte hasil dekode.

Aturan penyimpanan:

- Jangan menyimpan nilai asli di repo, di chat, atau di riwayat shell. Hanya berkas contoh yang
  berisi placeholder yang boleh masuk repo (`.gitignore` mengecualikan `.env*` selain contoh).
- Simpan di secret manager, atau di berkas berizin `0600` milik akun layanan. Membuat berkas tanpa
  menampilkan isinya:

  ```
  ( umask 077
    {
      echo "JWT_SECRET=$(openssl rand -base64 48)"
      echo "MFA_ENCRYPTION_KEY=$(openssl rand -base64 32)"
      # ... variabel lain sesuai deploy/env.production.example
    } > /jalur/aman/api.env )
  ```

- Setiap variabel secret juga dapat diberikan lewat varian `<NAMA>_FILE` (nilai dibaca dari berkas).
  Nilai langsung dan `_FILE` tidak boleh dipakai bersamaan.
- Saat start, aplikasi memeriksa kunci yang diisi dan berhenti dengan pesan jelas bila tidak valid.
  Pesan galat tidak pernah memuat nilai kunci.

Jangan mengganti `MFA_ENCRYPTION_KEY` atau `FILE_ENCRYPTION_KEY` pada instalasi yang sudah berisi
data: rahasia MFA dan berkas yang sudah terenkripsi tidak akan terbaca lagi. Untuk rotasi, pakai ID
kunci baru dan daftarkan kunci lama di `*_PREVIOUS_ENCRYPTION_KEYS` (format `id=kunci;id2=kunci2`).

## 3. Variabel keamanan dan bawaannya

| Variabel | Bawaan | Keterangan |
|---|---|---|
| `EXPOSE_ERROR_DETAILS` | `false` | Pesan dan stack mentah di respons 5xx. Hanya untuk debugging lokal. Production menolak start bila `true`. |
| `ALLOW_PLAINTEXT_STORED_FILES` | `true` bila tidak ada `FILE_ENCRYPTION_KEY`, selain itu `false` | Bila kunci berkas ada, berkas tanpa penanda `SIPADI01` yang valid ditolak. Production mewajibkan `false`. |
| `ALLOW_PLAINTEXT_BACKUP_RESTORE` | `true` bila tidak ada `BACKUP_ENCRYPTION_KEY`, selain itu `false` | Bila kunci backup ada, backup tanpa enkripsi ditolak. |
| `TRUST_PROXY_HOPS` | `0` | Bilangan bulat 0 sampai 3. Nilai lain menggagalkan start. Lihat bagian 4. |
| `SERVER_MAX_CONNECTIONS` | `256` | Batas koneksi bersamaan (16 sampai 10000). Tiap tab yang membuka notifikasi (SSE) memakai satu koneksi. |
| `SERVER_KEEP_ALIVE_TIMEOUT_MS` | `10000` | Harus lebih kecil dari `SERVER_HEADERS_TIMEOUT_MS`. |
| `SERVER_HEADERS_TIMEOUT_MS` | `15000` | Batas menerima header lengkap. |
| `SERVER_REQUEST_TIMEOUT_MS` | `120000` | Batas menerima seluruh permintaan (unggahan). Tidak boleh lebih kecil dari batas header. |
| `SERVER_TIMEOUT_CHECK_INTERVAL_MS` | `2000` | Node hanya memeriksa dua timeout di atas tiap interval ini (bawaan Node 30 detik). Tanpa pengaturan ini timeout 60 detik baru terasa sekitar 60 sampai 90 detik. |
| `PASSWORD_HASH_CONCURRENCY` | `2` | Jumlah hash/verifikasi kata sandi yang berjalan bersamaan. |
| `PASSWORD_HASH_QUEUE_MAX` | `32` | Panjang antrean. Saat penuh, API menjawab 503 dengan `Retry-After`. |

Nilai di luar rentang pada variabel numerik dijepit ke rentang aman. Konfigurasi timeout yang
bertentangan menggagalkan start.

## 4. IP klien di balik proxy (`TRUST_PROXY_HOPS`)

API hanya mendengarkan di `127.0.0.1` (tidak dapat dijangkau langsung dari jaringan). Pembatas laju,
pemblokiran, dan `security_events` memakai `req.ip`, yang ditentukan oleh `TRUST_PROXY_HOPS`.

Salah menentukan nilainya berbahaya ke dua arah:

- Terlalu kecil: semua pengguna tampak berasal dari IP proxy. Satu klien yang terblokir berarti semua
  pengguna terblokir, dan pembatas laju per IP menghitung semua pengguna sebagai satu klien.
- Terlalu besar: IP klien dapat dipalsukan lewat header `X-Forwarded-For`, sehingga pembatas laju dan
  blokir dapat dihindari.

Nilai awal (tetap harus dibuktikan dengan uji di bawah):

| Topologi | Nilai | Dasar |
|---|---|---|
| klien, Next.js (rewrite `/api`), API; tanpa proxy lain | 0 | Terukur di lab (`xff-check`, 28 Nov 2026): dengan 1, header `X-Forwarded-For` palsu yang dikirim lewat Next.js menghindari blokir IP. Next.js tidak terbukti menambahkan alamat klien. |
| klien, reverse proxy yang MENIMPA `X-Forwarded-For` dengan `$remote_addr`, Next.js, API | 1 | Terukur di staging VM lab (1 Des 2026, nginx dari `deploy/nginx/sipadi.conf.example`, klien 192.168.128.2, `X-Forwarded-For: 203.0.113.9` palsu): 0 mencatat `127.0.0.1` (terlalu kecil); 1 dan 2 mencatat alamat klien asli dan alamat palsu tidak pernah muncul. Dipilih 1, nilai terkecil yang benar. Syarat: Next.js hanya dapat dijangkau dari loopback. |

Akibat nilai 0 tanpa proxy tepercaya: semua pengguna tampak berasal dari `127.0.0.1`, sehingga blokir IP
bersifat kolektif (lihat T04-02 pada `docs/SECURITY_CHANGELOG.md`). Pemisahan per klien hanya mungkin bila
ada proxy tepercaya di depan yang menetapkan alamat klien.

Prosedur uji:

1. Atur `TRUST_PROXY_HOPS` dan mulai ulang API.
2. Dari klien, kirim beberapa login gagal lewat pintu masuk publik (alamat yang dipakai pengguna)
   dengan header `X-Forwarded-For: 203.0.113.9`.
3. Baca baris terbaru `SELECT ip_address, event_type FROM security_events ORDER BY id DESC LIMIT 5;`.
4. Hasil yang benar: `ip_address` adalah alamat klien sebenarnya. Bila `127.0.0.1`, nilai terlalu
   kecil. Bila `203.0.113.9`, nilai terlalu besar: turunkan sampai alamat palsu tidak muncul.

Bila memakai nginx, `deploy/nginx/sipadi.conf.example` menimpa `X-Forwarded-For` dengan alamat yang
benar-benar terhubung.

## 5. Ketahanan sumber daya

- Seluruh `bcrypt.hash` dan `bcrypt.compare` melewati satu antrean terbatas (`passwordHasher.js`).
  `bcryptjs` murni JavaScript dan berjalan di thread utama, jadi tanpa antrean rentetan login
  memperlambat seluruh proses, termasuk `/api/health`. Antrean penuh dijawab 503 dengan
  `Retry-After`, dan tidak dihitung sebagai login gagal (akun tidak terkunci).
- Mengganti `bcryptjs` dengan `bcrypt` native (hash lama tetap valid) sengaja TIDAK dilakukan
  (keputusan pemilik proyek): antrean di atas tetap menjadi pelindung. Risikonya: hash tetap
  berjalan di thread utama, sehingga kapasitas login bersamaan terbatas.
- Templat nginx menambahkan `limit_conn`, `limit_req`, dan batas waktu klien. Angkanya titik awal,
  bukan hasil pengukuran.

## 6. Berkas dan tabel yang tidak boleh ikut repo

`.gitignore` mengecualikan `.env*` (selain contoh), kunci dan sertifikat, folder unggahan, dump,
berkas `*.bak`, dan `*.orig` (temuan T09-35). Berkas `.bak` di pohon aplikasi VM adalah enam berkas;
daftarnya ada di catatan bukti T09-35. Tidak ada berkas yang dihapus oleh perubahan ini.

## 7. Status pengujian

Ringkasan per 29 Nov 2026. Rincian dan bukti ada di `docs/SECURITY_CHANGELOG.md` (kolom cara verifikasi dan risiko tersisa) dan, untuk MFA dan passkey, di bagian 13.

Teruji:

- Tes otomatis API (`npm test` di akar repo): 196 tes, 0 gagal. Empat tes PostgreSQL (append-only dan round trip backup) dilewati bila `SIPADI_TEST_PSQL` tidak diisi. Pada klaster PostgreSQL 14 sekali pakai, `appendOnlyLogs.test.js` dan `systemBackup.test.js` lulus 20 dari 20 (cara menjalankan: komentar di awal bagian PostgreSQL pada kedua berkas). Tes web: 17 tes lulus (12 tes CSP dan 5 tes struktur dialog konfirmasi disposisi; tes struktur memeriksa kode sumber, bukan tampilan di peramban).
- Uji ulang end-to-end pada VM lab (28 Nov 2026), 8 modul (T03, T04, T05, T06, T07, T09, T10, T11), 204 butir: 148 PASS, 4 FAIL, 8 TEMUAN, 28 INFO, 16 NOT TESTED (baseline: 135, 12, 19, 28, 10). Empat FAIL yang tersisa: T07-23 dan T07-26 (karakter NUL ditolak dengan 400, di luar status yang diterima skrip), T07-29 (positif palsu: kunci boolean `must_change_password`), dan T10-19 (restore dalam aplikasi sengaja dinonaktifkan, lihat bagian 9).
- T01, T08, dan T12 pada VM lab (28 Nov 2026): T01 9 dari 9 PASS (T01-09 berdasarkan analisis kode), T08 12 dari 12 lulus, T12 tujuh dari tujuh skenario deteksi lulus (pemotongan ekor dan kunci hilang di wilayah awal tidak terdeteksi, sesuai prediksi).
- Uji toolkit pada V2 (basis data dummy `sipadi_v2_dummy` di VM, 28 sampai 29 Nov 2026), run terakhir yang sah per modul, urutan PASS, FAIL, TEMUAN, INFO, NOT TESTED: T03 8, 0, 1, 4, 1 (14 butir); T04 9, 0, 1, 1, 1 (12); T05 25, 0, 0, 0, 1 (26); T07 25, 3, 0, 3, 4 (35); T09 25, 1, 0, 6, 3 (35); T10 19, 1, 2, 5, 6 (33); T11 15, 0, 2, 3, 2 (22); T06 35 dari 35 PASS; T08 13 dari 13 lulus; web (header dan CSP pada build produksi) 9 PASS dan 1 INFO. FAIL pada V2 sama dengan lab (T07-23, T07-26, T07-29, T10-19) ditambah T09-02 yang tidak berlaku di V2 (titik akhir `upload-readiness` tidak ada). Skrip toolkit untuk V2 hanya disesuaikan pada nama basis data, port, dan pencocokan teks pesan (pengirim pada T11 dan bukti penjaga pada T10-06); vonis mentah run sebelumnya tetap diarsipkan di folder bukti.
- Uji langsung MFA dan passkey pada klon V2 (29 Nov 2026): 62 PASS, 0 FAIL, 7 INFO (bagian 13).

Diuji hidup di VM lab (bukan produksi sungguhan), 28 Nov 2026:
- batas koneksi SSE per akun (T03-06): aliran keempat dijawab 429, akun lain tetap diterima, koneksi dilepas sesudah ditutup; batas total 200 baru diuji unit
- CSP `connect-src` pada build web produksi (`NODE_ENV=production`): hanya `'self'`, `script-src` bernonce (run `web-20261128-155834`: 9 PASS dan 1 INFO)
- TLS (T01) diuji pada terminator Node bersertifikat self-signed, bukan nginx

Belum teruji (perlu staging atau perangkat sungguhan):

- boot `NODE_ENV=production` dengan Redis dan S3/KMS sungguhan
- ClamAV hidup dan deteksi malware nyata (bagian 14), serta offsite S3
- templat nginx (`nginx -t` dan uji beban) dan jumlah hop di balik nginx produksi (di lab diukur 0)

## 8. Tabel log append-only (T06-07, T06-24)

`apps/api/db/hardening/001_append_only_logs.sql` memasang trigger pada enam tabel: `archive_lifecycle_logs`,
`archive_location_logs`, `data_egress_events`, `disposition_history` (UPDATE, DELETE, TRUNCATE ditolak),
`security_events` (hanya `status`, `reviewed_by`, `reviewed_at` yang boleh berubah; DELETE dan TRUNCATE ditolak),
dan `archive_loan_histories` (`id`, `loan_id`, `created_at` tidak dapat diubah; DELETE dan TRUNCATE ditolak).
`data_egress_holds` dan `audit_logs` tidak disentuh (audit_logs sudah punya triggernya sendiri).

- Terapkan: `psql -d <db> -v ON_ERROR_STOP=1 -f 001_append_only_logs.sql`. Idempoten; hanya trigger dan satu fungsi.
- Verifikasi (seluruhnya dibatalkan, tidak ada data berubah): `psql -d <db> -v ON_ERROR_STOP=1 -f 001_append_only_logs.verify.sql`
  harus berakhir dengan `RINGKASAN: PASS=35 FAIL=0 NOT TESTED=0`.
- Batalkan: `001_append_only_logs.rollback.sql`.
- Akibat yang disengaja: menghapus permanen pengguna, arsip, atau disposisi yang masih punya baris log ditolak.
  Pakai penonaktifan (`is_active`/`status`) seperti yang sudah dilakukan aplikasi.
- `db/seed.js` memakai TRUNCATE sehingga hanya dapat dijalankan pada basis data yang BELUM dimigrasi. Untuk mengisi ulang:
  rollback, seed, migrasi lagi (urutan itu juga yang dipakai toolkit lab).
- Superuser tetap dapat menonaktifkan trigger (`ALTER TABLE ... DISABLE TRIGGER`); perlindungan ini menahan aplikasi
  yang dibobol, bukan administrator basis data. Pisahkan peran pemilik tabel dari peran aplikasi (sudah demikian di lab).

## 9. Backup dan pemulihan

- Pemulihan di dalam aplikasi (`POST /api/system/backup/restore`) DINONAKTIFKAN (HTTP 503). Alasannya: pemulihan
  logis lewat aplikasi memerlukan TRUNCATE yang kini ditolak trigger append-only, dan belum ada uji pemulihan penuh pada
  data nyata. Ini sengaja, bukan galat.
- Ekspor di dalam aplikasi (format v2) bersifat ekspor logis (transaksi READ COMMITTED, bukan snapshot konsisten): nilai
  `bytea`, `jsonb`, tanggal, dan `timestamptz` diekspor tanpa kehilangan presisi, tiap tabel diberi checksum SHA-256, dan
  ekspor yang kosong atau tidak lengkap ditolak (HTTP 503). Backup tanpa enkripsi ditolak bila kunci backup valid ada.
- Cadangan utama adalah `pg_dump`. Contoh (jalankan sebagai akun yang berhak, simpan hasilnya terenkripsi dan di luar server):

  ```
  pg_dump -Fc -d sipadi -f /var/backups/sipadi/sipadi-$(date +%Y%m%d-%H%M).dump
  ```

- Pemulihan lewat `pg_restore`: SELALU ke basis data kosong dulu, bandingkan, baru ganti.

  ```
  createdb sipadi_pulih
  pg_restore --no-owner --no-acl -d sipadi_pulih /var/backups/sipadi/sipadi-XXXX.dump
  psql -d sipadi_pulih -c "SELECT count(*) FROM users" -c "SELECT count(*) FROM archives" -c "SELECT count(*) FROM audit_logs"
  # bandingkan jumlah dengan sumber; bila sesuai, arahkan DATABASE_URL ke sipadi_pulih lalu mulai ulang API
  ```

  Dump dari basis data yang sudah dimigrasi ikut membawa trigger append-only, sehingga hasil pemulihan tetap terlindungi.
- Rahasia yang tidak ikut dump dan harus dicadangkan terpisah di secret manager: `MFA_ENCRYPTION_KEY`, `FILE_ENCRYPTION_KEY`,
  `BACKUP_ENCRYPTION_KEY`, `AUDIT_SIGNING_KEY`, `AUDIT_ANCHOR_KEY` beserta ID dan kunci lamanya (`*_PREVIOUS_*`). Tanpa kunci ini
  rahasia MFA, berkas unggahan terenkripsi, tanda tangan audit, dan jangkar audit tidak dapat diverifikasi atau dipulihkan.
  Cara membungkus dan menguji salinannya serta catatan latihan pemulihan: `deploy/backup/DR_RUNBOOK.md`.

## 10. CSP berbasis nonce (T07-31)

`apps/web/proxy.js` membuat nonce acak per permintaan dan memasang `Content-Security-Policy` dengan
`script-src 'self' 'nonce-...' 'strict-dynamic'` (tanpa `'unsafe-inline'`; `'unsafe-eval'` hanya pada mode development).
Layout akar memakai `await connection()` sehingga semua halaman dirender per permintaan (nonce tidak boleh di-cache).

- `style-src` masih memuat `'unsafe-inline'` (gaya sebaris dari React/Tailwind). Risiko sisa: penyuntikan CSS; tidak ada eksekusi skrip.
- `/api` dan aset statis dikecualikan dari proxy (lihat `matcher`); CSP hanya relevan untuk dokumen HTML.
- `API_PROXY_TARGET` dan `NEXT_PUBLIC_API_URL` ditanamkan saat build. Bangun ulang bila nilainya berubah.
- Keluaran build standalone: salin `.next/standalone/`, `.next/static`, dan `public` (lihat `deploy/systemd/sipadi-web.service.example`).
- Jangan menaruh CDN yang menyimpan HTML di depan aplikasi tanpa mengecualikan header ini: nonce yang di-cache melemahkan perlindungan.
- Verifikasi: `curl -sI https://<domain>/login | grep -i content-security-policy` dua kali; nonce harus berbeda, dan setiap
  `<script>` sebaris pada HTML harus memuat `nonce="..."` yang sama dengan header permintaan itu. Lalu coba login, arsip, dasbor,
  disposisi, dan unggah di browser dengan konsol terbuka (tidak boleh ada pelanggaran CSP).

## 11. Sandbox systemd dan packet filter

- `deploy/systemd/*.service.example`: unit API dan web dengan sandbox bertahap (tanpa `MemoryDenyWriteExecute` karena JIT Node.js).
  Pada VM lab sandbox diterapkan bertahap tingkat 1 sampai 3 dengan pemeriksaan kesehatan di tiap tingkat dan pembatalan otomatis.
- `deploy/nftables/sipadi.nft.example`: tabel terpisah (tidak menghapus ruleset lain), SSH hanya dari jaringan admin, HTTP/HTTPS,
  ICMP/ICMPv6 dan DHCP dasar. Pada server jarak jauh selalu pasang pembatalan otomatis dan buktikan akses SSH dari koneksi BARU
  sebelum mempertahankan aturan.
- Salinan berkas rahasia lama (`*.bak*`, `*.backup*`, `*.before-*`) harus berizin `0600` milik root dan tidak dirujuk unit mana pun.

## 12. Kesiapan produksi (dokumen kesiapan, bukan klaim siap)

Lihat `deploy/PRODUCTION-READINESS.md`: apa yang sudah teruji di lab, apa yang belum, dan daftar periksa sebelum data nyata.


## 13. Peran wajib MFA dan passkey (Sipadi V2)

`deploy/security.env.example`, `deploy/env.production.example`, dan `docker-compose.security.yml` kini menetapkan
`MFA_REQUIRED_ROLES` dan `PASSKEY_REQUIRED_ROLES` = `Admin,Inspektur,Sekretaris,Umpeg`. Sekretaris dan Umpeg
berperan global (membaca semua arsip Biasa dan disposisi) dan mengelola akun non-istimewa (buat, ubah, reset
sandi, nonaktifkan), jadi diperlakukan sama dengan Admin dan Inspektur. Bawaan kode `apps/api/src/config/env.js`
tidak diubah (production tetap `Admin,Inspektur` bila variabel tidak diatur).

Akibat bagi akun yang belum enrolmen: login tetap bisa, tetapi semua fitur selain `/api/auth/me`, profil,
ganti sandi, MFA, passkey, dan sesi dijawab 403 sampai passkey selesai didaftarkan
(`middleware/auth.js`, `enrollmentPathAllowed`). Pendaftaran passkey juga menandai MFA aktif, jadi satu passkey
cukup membuka kedua gerbang; TOTP saja tidak cukup untuk peran wajib passkey (terbukti pada uji live, lihat
"Status uji" di bawah). Urutan yang aman:

1. Dengan nilai lama masih terpasang, minta setiap Sekretaris dan Umpeg mendaftarkan passkey dari menu
   Pengaturan (TOTP opsional sebagai cadangan login), lalu cek di daftar pengguna bahwa `mfa_enabled` dan passkey
   sudah aktif.
2. Baru pasang nilai baru dan mulai ulang API.
3. Siapkan pemulihan: Admin dapat mereset MFA (`POST /api/users/:id/reset-mfa`, butuh passkey Admin).

Status uji (29 Nov 2026): perilaku enrolmen dan login diuji pada instans V2 sungguhan dengan basis data klon,
autentikator passkey perangkat lunak (bukan perangkat atau peramban asli), `NODE_ENV=development`, dan instans
dimulai ulang antartahap untuk mengosongkan pembatas laju: 62 PASS, 0 FAIL, 7 INFO. Skrip uji ada di VM lab;
bukti: `~/sipadi-v2-bukti/mfa-20261129-070201`. Yang terbukti dan perlu diketahui operator:

- Satu passkey membuka kedua gerbang (MFA dan passkey); TOTP saja membiarkan gerbang tertutup untuk peran wajib passkey.
- Login peran wajib passkey (keputusan 30 Nov 2026, pengembang; menunggu pengesahan pembimbing): akun dengan peran
  di `PASSKEY_REQUIRED_ROLES` yang sudah memiliki passkey hanya dapat menyelesaikan login dengan passkey.
  `POST /api/auth/mfa/verify` dengan TOTP atau kode pemulihan dijawab 403 sebelum kode diperiksa, sehingga kode
  pemulihan tidak terpakai dan challenge tetap dapat diselesaikan dengan passkey. Akun yang belum mendaftarkan
  passkey tetap boleh memakai TOTP selama masa enrolmen. Jalur darurat bila passkey hilang adalah reset MFA oleh
  Admin dengan persetujuan pejabat kedua; anjurkan setiap pengguna mendaftarkan dua passkey (mis. ponsel dan kunci
  keamanan). Sebelumnya (uji 29 Nov) TOTP dan kode pemulihan tetap diterima setelah passkey terdaftar (F-B).
- Pembatas laju MFA (keputusan 30 Nov 2026) hanya menghitung permintaan yang gagal (status 400 ke atas) pada semua
  jalur MFA dan passkey, dengan dua kunci: per IP (`MFA_RATE_LIMIT_MAX_PER_IP`, bawaan 10) dan per akun
  (`MFA_RATE_LIMIT_MAX_PER_ACCOUNT`, bawaan 5; akun dikenali dari challenge login atau sesi), dalam jendela
  `MFA_RATE_LIMIT_WINDOW_MINUTES` (bawaan 15). Nilai di luar rentang dijepit (1-60 menit, 3-1000 per IP, 3-50 per
  akun). Batas per akun menutup tebakan kode dari banyak IP oleh pihak yang sudah tahu sandi; login yang berhasil
  tidak lagi menghabiskan jatah kantor di balik satu NAT (F-C). Pastikan `TRUST_PROXY_HOPS` benar (bagian 4)
  supaya jatah IP dihitung per klien, bukan per proxy.
- Kegagalan verifikasi WebAuthn (origin, rpId, user verification, penghitung) dijawab 401 (login, step-up) atau 422
  (pendaftaran), bukan 500.
- Reset MFA memerlukan persetujuan pejabat kedua: tiket, penyetuju berbeda dengan step-up passkey, terikat pada
  target, sekali pakai, dan kedaluwarsa (12 pemeriksaan PASS pada V2 klon).

## 14. Antivirus ClamAV: unggahan ditolak bila antivirus tidak tersedia

Perilaku di production (dibaca dari `apps/api/src/middleware/upload.js` dan `apps/api/src/config/env.js`):

- `CLAMAV_REQUIRED` bawaannya aktif di production. Bila `CLAMAV_HOST` kosong atau ClamAV tidak terjangkau, unggahan dijawab 503 ("Upload ditunda karena layanan antivirus tidak tersedia"), berkas sementara dihapus, dan peristiwa keamanan `ANTIVIRUS_UNAVAILABLE` (keparahan tinggi) dicatat.
- Berkas yang terdeteksi malware dijawab 422 dan dicatat sebagai `MALWARE_UPLOAD_BLOCKED` (kritis).
- `CLAMAV_REQUIRED=false` di production membuat aplikasi menolak start. Pengecualian hanya untuk development: kosongkan `CLAMAV_HOST`.

Artinya, instalasi production tanpa ClamAV yang berjalan tidak dapat menerima unggahan sama sekali. Pasang dan jalankan ClamAV sebelum layanan dibuka.

Pemasangan pada Debian (jalur systemd; jalur Docker Compose sudah memuat layanan `clamav`, lihat `deploy/ANTI_HACK.md`):

1. Pasang paket `clamav-daemon` dan `clamav-freshclam`. Siapkan RAM sekitar 3 GiB minimum, 4 GiB disarankan (menurut `deploy/ANTI_HACK.md`).
2. Agar API dapat memindai lewat jaringan, aktifkan soket TCP di `/etc/clamav/clamd.conf`, lalu mulai ulang `clamav-daemon`:

        TCPSocket 3310
        TCPAddr 127.0.0.1

   Pakai alamat loopback bila ClamAV satu host dengan API; bila terpisah, pakai alamat jaringan privat. Port 3310 tidak boleh terbuka ke internet.
3. Muat tanda tangan virus dengan `freshclam`. Host tanpa akses internet memerlukan cermin internal atau pembaruan manual.
4. Isi `CLAMAV_HOST` dan `CLAMAV_PORT` pada berkas env (contoh: `deploy/env.production.example`), biarkan `CLAMAV_REQUIRED=true`, lalu mulai ulang API.

Verifikasi: unggah berkas uji EICAR lewat endpoint unggahan (harus 422), lalu hentikan `clamav-daemon` dan unggah berkas sah (harus 503). Jangan menguji malware sungguhan.

Restart otomatis: paket Debian memasang `clamav-daemon` dengan `Restart=no`, sehingga clamd yang crash tidak dinyalakan lagi dan semua unggahan tertahan 503. Tambahkan drop-in `/etc/systemd/system/clamav-daemon.service.d/10-restart-otomatis.conf` berisi `[Service]`, `Restart=on-failure`, dan `RestartSec=10s`, lalu jalankan `systemctl daemon-reload`. Pada Debian yang memakai `clamav-daemon.socket`, tambahkan juga `ListenStream=127.0.0.1:3310` lewat drop-in socket (staging memakai keduanya). Di staging, clamd yang dihentikan paksa (`kill -9`) pulih dalam 23 detik, dan clamd memakai sekitar 1 GB RAM setelah signature dimuat. Pantau event `ANTIVIRUS_UNAVAILABLE` agar Admin tahu bila unggahan tertahan.

Status uji: tes unit memastikan production menolak start bila `CLAMAV_REQUIRED=false`, dan tes dokumen memastikan contoh env serta bagian ini memuat pengaturan di atas. Staging VM lab (1 Des 2026, ClamAV 1.4.6 dengan signature yang diunduh manual): EICAR di dalam berkas DOCX dijawab 422 dan tercatat `MALWARE_UPLOAD_BLOCKED` (critical); dengan `clamav-daemon` dihentikan, unggahan berkas sah dijawab 503 dengan pesan di atas (sejak commit `56bcc01`; sebelumnya pesan itu tersamarkan menjadi "Terjadi kesalahan server") dan tercatat `ANTIVIRUS_UNAVAILABLE` (high). Deteksi malware nyata, termasuk jalur S3, tetap NOT TESTED.

## 15. Jangkar audit di luar basis data (T12)

Rantai `audit_logs` (bagian 8) mendeteksi perubahan, penghapusan di tengah, dan sisipan, tetapi tidak dapat mendeteksi
pemotongan ekor (entri terakhir dihapus) atau `TRUNCATE` oleh pihak dengan hak superuser basis data. Jangkar menutup
celah itu: secara berkala `scripts/auditAnchor.js append` mencatat id, hash, dan jumlah entri terakhir yang sah ke
berkas di luar basis data. Setiap jangkar ditandatangani HMAC (`AUDIT_ANCHOR_KEY`, wajib berbeda dari
`AUDIT_SIGNING_KEY` dan `JWT_SECRET`) dan terhubung ke jangkar sebelumnya, sehingga baris jangkar yang diubah, dihapus,
atau diurutkan ulang ikut terdeteksi. Verifikasi (`scripts/auditAnchor.js verify` dan Audit Log di aplikasi) menolak
rantai bila entri berjangkar hilang (`anchored_entry_missing`) atau jumlah entri di bawah jangkar (`total_below_anchor`).

Pengaturan production (API menolak start bila tidak lengkap, lewat `assertProductionAnchorConfig` di `server.js`):

- `AUDIT_ANCHOR_REQUIRED=true`, `AUDIT_ANCHOR_FILE` berupa path absolut (contoh `/var/lib/sipadi-anchor/audit-anchors.jsonl`),
  `AUDIT_ANCHOR_KEY` acak minimal 32 karakter (atau `AUDIT_ANCHOR_KEY_FILE`), dan `AUDIT_ANCHOR_KEY_ID` (mis. `anchor-v1`).
  Tanpa `AUDIT_ANCHOR_REQUIRED`, verifikasi tetap melaporkan `protected=true` walaupun ekor audit sudah dipotong.
- Penulis jangkar adalah user sistem khusus `sipadi_anchor` (tanpa login). Folder dan berkas jangkar dimiliki
  `sipadi_anchor:sipadi_anchor_r` dengan mode 750/640. Akun API hanya anggota grup baca `sipadi_anchor_r`, jadi API yang
  dibobol tidak dapat menulis ulang jangkar. Templat: `deploy/systemd/sipadi-audit-anchor.service` dan `.timer` (tiap 15 menit).
- Jangkar pertama (baseline) hanya dibuat operator dengan `node scripts/auditAnchor.js write` sebagai `sipadi_anchor`. Timer
  tidak pernah membuat baseline sendiri, sehingga berkas jangkar yang dihapus tidak "pulih" dari kondisi yang sudah dipotong.
- Salinan di luar server: `deploy/anchor-offhost-pull.sh`, dijalankan dari mesin lain (lab: Mac pengembang), menarik berkas
  jangkar lewat SSH dan memastikan salinan lokal tetap awalan berkas di server. Bila berbeda (jangkar ditulis ulang atau
  dipotong oleh pihak dengan akses root), skrip keluar dengan kode 1. Untuk production, simpan salinan di penyimpanan
  WORM (object lock) atau server terpisah dan jadwalkan pemeriksaannya.
- Log timer dibaca dengan `sudo journalctl -u sipadi-audit-anchor.service`, karena prosesnya milik `sipadi_anchor`.

Sisa risiko: entri yang ditulis sesudah jangkar terakhir (paling lama satu interval timer, 15 menit) masih dapat dipotong
tanpa terdeteksi.

Status uji (1 Des 2026, lab V2, kode `39294883…`): pada salinan basis data dummy (805 entri), pemotongan entri terakhir (S8)
lolos sebagai `valid, protected=true` tanpa jangkar dan ditolak `anchored_entry_missing` dengan jangkar terkini; `TRUNCATE`
(S10) lolos sebagai `valid, protected=false` tanpa jangkar dan ditolak dengan jangkar; dengan jangkar yang tertinggal satu
entri, pemotongan entri terakhir tetap lolos (sisa risiko di atas). Penulis jangkar dipindah ke `sipadi_anchor`; API tetap
memverifikasi 16/16 jangkar, sedangkan akun API dan akun login admin ditolak saat menulis. Bukti:
`~/sipadi-v2-bukti/t12-anchor-20261201-113406` dan `~/sipadi-v2-bukti/t12-anchor-user-20261201-113643`.

## 16. Redis untuk security state (pembatas laju dan blokir)

Perilaku (dibaca dari `apps/api/src/services/securityState.js` dan diuji di staging):

- `SECURITY_STATE_REQUIRED` bawaannya aktif di production. Bila Redis tidak tersedia saat start, API menolak start.
- Bila Redis mati saat API berjalan, pembatas laju dan pemeriksa blokir menjawab 503 (sejak commit `d6e825d`). Sebelumnya API diam-diam memakai memori lokal, sehingga counter dan daftar blokir di Redis terabaikan selama Redis mati.
- Tanpa `SECURITY_STATE_REQUIRED` (development), API memakai memori lokal yang hilang setiap restart.

Pemasangan pada Debian (jalur systemd):

1. Pasang `redis-server`. Bila Redis satu host dengan API, biarkan `bind 127.0.0.1 -::1` dan `protected-mode yes`.
2. Buat password acak minimal 32 karakter dan tulis ke berkas include milik `redis` (mode 640) berisi `requirepass <password>`, lalu tambahkan baris `include` ke `/etc/redis/redis.conf`. Jangan menaruh password di argumen perintah: argumen `sudo` tercatat di log sistem dan argumen proses terlihat lewat `ps`.
3. Isi `SECURITY_STATE_REQUIRED=true` dan `SECURITY_STATE_REDIS_URL=redis://:<password>@127.0.0.1:6379/0` pada berkas env API (lihat `deploy/env.production.example`).
4. Urutan boot: `deploy/systemd/sipadi-api.service.example` sudah memuat `Wants=redis-server.service`, `After=… redis-server.service clamav-daemon.service`, dan `Restart=on-failure`. Bila memakai unit sendiri, tambahkan hal yang sama lewat drop-in. Tanpa urutan ini API bisa gagal start saat boot karena Redis belum siap.

Verifikasi: setelah beberapa login gagal muncul kunci `sipadi:security:counter:*` ber-TTL, dan kunci itu tetap ada setelah API dimulai ulang. Dengan `redis-server` dihentikan, `/api/health` dan login menjawab 503. Setelah Redis dinyalakan, API pulih tanpa dimulai ulang.

Status uji (1 Des 2026, staging VM lab, Redis 8.0.2): semua verifikasi di atas lulus. Selama Redis mati, setiap permintaan menulis stack trace ke log API; meringkas log ini masih menjadi tindak lanjut.
