# Runbook backup dan disaster recovery SIPADI

## Target dan kepemilikan

Isi sebelum produksi: pemilik backup `[nama]`, akun break-glass `[lokasi vault]`, RPO `[jam]`, RTO `[jam]`, retensi harian/bulanan `[nilai]`, bucket/region `[nilai]`, dan lokasi kunci offline `[nilai]`.

Baseline yang disiapkan:

- Export manual/API dan snapshot offsite memakai AES-256-GCM; manipulasi atau kunci salah membuat restore gagal.
- Backup otomatis menyalin database dan file upload ke object storage S3-compatible.
- Object Lock Governance dapat diaktifkan dengan `BACKUP_S3_OBJECT_LOCK_DAYS`; bucket harus dibuat dengan Object Lock sebelum digunakan.
- IAM runner backup hanya diberi `PutObject`, `AbortMultipartUpload` bila diperlukan, dan akses prefix SIPADI. Jangan beri `DeleteObject`, administrasi bucket, atau akses ke aplikasi publik.
- Aktifkan versioning, server-side encryption/KMS, access logging, alarm kegagalan timer, dan lifecycle setelah retensi wajib berakhir.

## Operasi harian

1. Isi `/etc/sipadi/backup.env` dengan database, key, bucket, region, prefix, dan kredensial workload/IAM role; permission file `0600` milik user `sipadi`.
2. Aktifkan `sipadi-offsite-backup.timer`; periksa `systemctl list-timers` dan log `journalctl -u sipadi-offsite-backup.service`.
3. Alert bila tidak ada manifest baru selama 26 jam, ukuran menyimpang signifikan, upload gagal, atau Object Lock tidak terpasang.
4. Jangan menyimpan `BACKUP_ENCRYPTION_KEY` di bucket yang sama. Simpan minimal dua salinan escrow terenkripsi pada pihak/lokasi berbeda.

Contoh kebijakan IAM minimum harus dibatasi ke resource `arn:aws:s3:::NAMA_BUCKET/PREFIX/*`:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["s3:PutObject"],
    "Resource": "arn:aws:s3:::NAMA_BUCKET/sipadi/*"
  }]
}
```

## Restore drill bulanan

1. Buat lingkungan terisolasi tanpa akses ke pengguna/layanan eksternal. Catat snapshot yang dipilih dan hash metadata S3.
2. Pemulihan basis data utama memakai `pg_dump`/`pg_restore` ke basis data KOSONG di lingkungan drill (langkah dan perintah: `deploy/README-deploy.md` bagian 9), lalu bandingkan jumlah baris dengan sumber sebelum dipakai. Restore melalui halaman Backup & Restore DINONAKTIFKAN (API menjawab 503; keputusan pemilik, 28 Nov 2026) karena restore logis memerlukan TRUNCATE tabel riwayat yang ditolak trigger append-only dan belum ada uji pemulihan penuh. Snapshot `database.sipadi` (format v2, terenkripsi) tetap diunduh dan SHA-256-nya diverifikasi dengan manifest sebagai salinan logis untuk forensik dan pembanding jumlah baris; dekripsi memakai key dengan `keyId` yang cocok.
3. File upload offsite dibungkus sebagai `encrypted-file`. Dekripsi satu per satu dengan `npm run backup:decrypt-file --workspace @sipadi/api -- --input <file.sipadi> --output <tujuan>`; tool menolak menimpa file yang sudah ada.
4. Validasi jumlah baris per tabel, sampling hash dokumen, relasi arsip, autentikasi/MFA, role/unit, audit log, dan malware scan.
5. Catat waktu aktual terhadap RTO/RPO, temuan, dan bukti kelulusan. Hapus aman lingkungan drill setelah persetujuan.

## Rotasi kunci

1. Buat key 32-byte baru, naikkan ID (`backup-v2`/`mfa-v2`), dan simpan key lama di vault.
2. Masukkan key lama sebagai `BACKUP_PREVIOUS_ENCRYPTION_KEYS=backup-v1=<base64>` atau `MFA_PREVIOUS_ENCRYPTION_KEYS=mfa-v1=<base64>`. Pisahkan beberapa pasangan dengan titik koma.
3. Deploy dan uji dekripsi backup lama serta login MFA sebelum mencabut key lama dari runtime.
4. Jangan menghapus key lama sampai seluruh backup terkait melewati masa retensi dan seluruh secret MFA telah dimigrasi/re-enroll.

## Brankas kunci

Kunci yang tidak ikut `pg_dump` dibungkus menjadi satu berkas terenkripsi dengan `deploy/backup/kunci-brankas.mjs` (scrypt N=2^17 lalu AES-256-GCM): kunci enkripsi MFA, berkas, dan backup; kunci tanda tangan audit beserta ID dan kunci lamanya; kunci jangkar audit beserta ID-nya.

1. Buat frasa acak dengan mesin, bukan karangan, misalnya `head -c 15 /dev/urandom | base32`. Simpan frasa di luar server dan di luar chat atau tiket, dipegang dua pejabat instansi pada lokasi berbeda.
2. Bungkus: `printf '%s\n' "$FRASA" | sudo node deploy/backup/kunci-brankas.mjs bungkus /etc/sipadi/api.env > kunci-TANGGAL.json`. Frasa lewat stdin, jangan di argumen perintah.
3. Uji buka dengan perintah `uji`: hasil harus `TERBUKA ... SAMA persis`, dan frasa salah harus `DITOLAK` (exit 4).
4. Simpan berkas brankas minimal di dua lokasi yang terpisah dari backup basis data. Bungkus ulang setiap rotasi kunci, lalu hancurkan berkas lama setelah yang baru terbukti terbuka.

## Peringatan otomatis

`sipadi-audit-anchor.service` dan `sipadi-offsite-backup.service` memakai `OnFailure=sipadi-alert@%n.service`, yang menjalankan `scripts/securityAlert.js`: baris `SECURITY_ALERT` ke journal lebih dulu, lalu notifikasi `security_incident` ke Admin dan Inspektur aktif. Notifikasi di aplikasi hanya terbaca saat pengguna login; tambahkan saluran luar (email atau pesan) sesuai kebijakan instansi.

## Salinan jangkar di luar host

Jalankan `deploy/anchor-offhost-pull.sh` dari host lain milik instansi (bukan server aplikasi dan bukan laptop pengembang), terjadwal misalnya tiap jam lewat cron atau systemd timer di host tersebut. Skrip menolak (exit 1) bila salinan lokal bukan awalan berkas server; kegagalan itu harus memicu peringatan di host tersebut.

## Catatan latihan

- 1 Des 2026, staging VM lab (data dummy 11 MB): `pg_dump` lalu `pg_restore` ke basis data kosong; 27 dari 27 tabel sama jumlah barisnya; 15 trigger append-only ikut dan menolak UPDATE; rantai audit valid 888/888 dengan 26 jangkar cocok; 3 berkas terenkripsi identik setelah dekripsi; API dari hasil pulihan lulus U1-U4; total 7 detik. Belum mencakup data nyata, salinan S3, dan target RTO/RPO instansi.
- 1 Des 2026: brankas kunci dibungkus, dibuka, dan frasa salah ditolak; rotasi kunci tanda tangan audit `audit-v1` ke `audit-v2` dengan rantai tetap valid (894/894) dan kunci bawaan development tidak lagi diterima.
- 1 Des 2026: peringatan otomatis diuji dengan kegagalan buatan pada unit jangkar; notifikasi sampai ke 5 Admin dan Inspektur aktif.

## Pemulihan dari salinan offsite (pg_dump)

Mulai Desember 2026 setiap snapshot offsite memuat `database.dump.sipadi`: hasil `pg_dump --format=custom --no-owner --no-acl`
yang dibungkus `encrypted-file` (AES-256-GCM, kunci `BACKUP_ENCRYPTION_KEY`). Ekspor logis `database.sipadi` tetap ikut sebagai
salinan kedua, tetapi pemulihannya lewat aplikasi dinonaktifkan (README-deploy bagian 9), jadi jalur pemulihan bencana adalah dump ini.

1. Unduh `<prefix>/snapshots/<waktu>/database.dump.sipadi` dan `manifest.sipadi` dari bucket backup ke mesin pemulihan.
2. Dekripsi dengan `npm run backup:decrypt-file --workspace @sipadi/api -- --input database.dump.sipadi --output database.dump`
   (begitu juga `manifest.sipadi` ke `manifest.json`), lalu cocokkan sha256 `database.dump` dengan `pgDump.sha256` di manifest.
3. `createdb sipadi_pulih`, lalu `pg_restore --no-owner --no-acl -d sipadi_pulih database.dump`, dan bandingkan jumlah baris seperti
   README-deploy bagian 9.

Syarat host backup: klien `pg_dump` dengan versi mayor sama atau lebih baru dari server. Kredensial dibaca dari `BACKUP_DATABASE_URL`
(disarankan peran baca-saja khusus backup, misalnya anggota `pg_read_all_data`) atau `DATABASE_URL`, dan diteruskan lewat berkas
`PGPASSFILE` sementara, bukan argumen perintah.

Batas yang diketahui:
- Di production berkas arsip ada di bucket S3 berkas (`FILE_STORAGE_DRIVER=s3`), sedangkan skrip ini hanya menyalin folder unggahan
  lokal. Perlindungan berkas di production bergantung pada versioning bucket berkas; replikasi ke akun atau region lain dengan Object
  Lock masih keputusan infrastruktur yang terbuka.
- Object Lock memakai mode GOVERNANCE: akun dengan izin `s3:BypassGovernanceRetention` masih bisa menghapus salinan. Mode COMPLIANCE
  lebih kuat tetapi tidak bisa dibatalkan sebelum masa kunci habis; pilihan mode adalah keputusan instansi.

### Latihan pemulihan offsite 1 Desember 2026 (VM lab, moto sebagai S3)

- Snapshot `2026-12-01T11-53-29-953Z` (commit 8717c66): unduh 0,52 dtk, dekripsi 0,33 dtk, verifikasi sha256 0,03 dtk, `pg_restore` 0,39 dtk; total 1,27 dtk. 27 dari 27 tabel sama jumlah barisnya, 17 dari 17 trigger, `pg_restore` tanpa galat.
- Object Lock: hapus versi terkunci tanpa bypass ditolak; GOVERNANCE dengan bypass terhapus, COMPLIANCE dengan bypass ditolak.
- RPO dengan timer bawaan (harian 01.30, jeda acak maksimal 15 menit): sekitar 24 jam 15 menit. RPO lebih kecil butuh WAL archiving atau jadwal lebih sering. RTO production belum diukur (penyiapan server, aplikasi, kunci, DNS).
- Catatan alat: `systemd-run` mengolah pola `${...}` di argumennya sebelum shell menerimanya. Saat menjalankan langkah pemulihan lewat `systemd-run --pipe` dengan `bash -c`, pakai `--expand-environment=no` atau hindari `${...}`.
