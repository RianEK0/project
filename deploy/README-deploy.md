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

Dokumen ini menjelaskan konfigurasi yang dibutuhkan agar perbaikan keamanan pada branch
`hardening/security-2026-11` bekerja. Setiap klaim diberi status uji di bagian 7. Yang belum
diuji ditulis sebagai belum diuji.

## 1. Cakupan

- Lab (VM): mode `NODE_ENV=development`, basis data dummy, tanpa Redis, S3, dan KMS. Cocok untuk
  pengujian dan demo, bukan untuk data nyata.
- Production: `NODE_ENV=production` memaksa Redis berpassword, S3 dengan KMS, enkripsi berkas,
  ABAC, passkey, origin HTTPS, dan secret yang berbeda satu sama lain (`apps/api/src/config/env.js`).
  Daftar variabel ada di `deploy/env.production.example`. Aplikasi tidak bisa dijalankan dalam mode
  production di lab karena Redis dan S3/KMS tidak tersedia di sana.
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

Perkiraan awal (tetap harus dibuktikan dengan uji di bawah):

| Topologi | Perkiraan hop |
|---|---|
| klien, Next.js (rewrite `/api`), API | 1 |
| klien, reverse proxy TLS, Next.js, API | 2 |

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
- Mengganti `bcryptjs` dengan `bcrypt` native (hash lama tetap valid) belum dilakukan. Itu butuh
  dependensi baru dan menunggu persetujuan.
- Templat nginx menambahkan `limit_conn`, `limit_req`, dan batas waktu klien. Angkanya titik awal,
  bukan hasil pengukuran.

## 6. Berkas dan tabel yang tidak boleh ikut repo

`.gitignore` mengecualikan `.env*` (selain contoh), kunci dan sertifikat, folder unggahan, dump,
berkas `*.bak`, dan `*.orig` (temuan T09-35). Berkas `.bak` di pohon aplikasi VM adalah enam berkas;
daftarnya ada di catatan bukti T09-35. Tidak ada berkas yang dihapus oleh perubahan ini.

## 7. Status pengujian

Teruji di sandbox (Node 22, tanpa paket pihak ketiga tertentu):

- validasi masukan, pemetaan galat, penjaga NUL (`inputValidation.test.js`)
- bawaan aman, validasi kunci, rincian galat (`errorAndKeyHardening.test.js`)
- limiter, batas koneksi, timeout header, 503 + `Retry-After` (`resourceLimits.test.js`)
- validasi `TRUST_PROXY_HOPS` (`trustProxy.test.js`)
- contoh env produksi dapat menjadi konfigurasi production yang valid (`deployExamples.test.js`)

Belum teruji (perlu dijalankan di VM atau staging):

- perilaku end-to-end terhadap server nyata (skrip uji T03, T04, T07, T09 dijalankan ulang)
- jumlah hop yang benar pada topologi lab
- boot `NODE_ENV=production` dengan Redis dan S3/KMS sungguhan
- templat nginx (`nginx -t` dan uji beban)
