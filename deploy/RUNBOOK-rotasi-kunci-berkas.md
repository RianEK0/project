# Runbook rotasi kunci enkripsi berkas SIPADI

## Prinsip
1. Satu ID kunci hanya untuk satu isi kunci, selamanya. Kunci baru selalu memakai ID baru (`file-v2`, `file-v3`, ...).
   Kode memilih kunci berdasarkan ID di kepala berkas; dua kunci dengan ID sama membuat berkas lama tidak dapat dibuka.
2. Kunci lama tetap didaftarkan di `FILE_PREVIOUS_ENCRYPTION_KEYS` (format `id=kunci;id2=kunci2`) sampai semua berkas
   selesai dirotasi dan diverifikasi.
3. Setiap kunci disimpan di brankas rahasia terpisah dari server. Kehilangan kunci berarti berkas tidak dapat dibuka
   (contoh nyata: arsip uji 31 di lab, 30 November 2026).
4. Folder atau bucket penyimpanan dan kuncinya selalu dipindahkan bersama.

## Langkah rotasi
1. Verifikasi awal: `npm run files:encrypt` (simulasi). Hasil harus tanpa `DECRYPT_FAILED`, `PLAINTEXT_UNEXPECTED`, dan `MISSING`.
2. Cadangkan folder/bucket berkas dan basis data.
3. Buat kunci baru 32 byte dan simpan di brankas:
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
4. Setel `FILE_ENCRYPTION_KEY=<kunci baru>`, `FILE_ENCRYPTION_KEY_ID=<ID baru>`, dan
   `FILE_PREVIOUS_ENCRYPTION_KEYS=<ID lama>=<kunci lama>`. Restart layanan.
5. Jalankan `npm run files:encrypt -- --rotate` (simulasi), periksa, lalu `npm run files:encrypt -- --rotate --apply`.
6. Ulangi verifikasi langkah 1 dan uji unduh beberapa arsip.
7. Setelah verifikasi bersih, kunci lama boleh dicabut dari `FILE_PREVIOUS_ENCRYPTION_KEYS`, tetapi tetap disimpan di
   brankas untuk memulihkan cadangan lama.

## Arti keluaran pemeriksa
- `MISSING`: berkas tercatat di basis data tetapi tidak ada di penyimpanan.
- `DECRYPT_FAILED`: berkas tidak dapat didekripsi dengan kunci yang terdaftar; bila disertai petunjuk tabrakan ID,
  isi kunci untuk ID tersebut berbeda dari kunci yang mengenkripsi berkas.
- `PLAINTEXT_UNEXPECTED`: berkas tidak terenkripsi padahal plaintext tidak diizinkan; periksa kemungkinan penggantian
  berkas. Hanya dienkripsi bila dijalankan dengan `--include-plaintext` setelah diverifikasi manual.
- `WOULD_ENCRYPT` / `ENCRYPTED`: berkas plaintext lama (mode lama yang diizinkan) yang akan/telah dienkripsi.
- Kode exit 1 bila ada `DECRYPT_FAILED`, `ENCRYPT_FAILED`, atau `PLAINTEXT_UNEXPECTED`.
