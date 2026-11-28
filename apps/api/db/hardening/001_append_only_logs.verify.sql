-- Verifikasi 001_append_only_logs.sql. Seluruhnya dibatalkan (ROLLBACK); tidak ada data yang berubah.
-- Jalankan:  psql -d <db> -v ON_ERROR_STOP=1 -f 001_append_only_logs.verify.sql
BEGIN;
CREATE TEMP TABLE verif (butir text, hasil text, rincian text) ON COMMIT DROP;

-- A. trigger terpasang dan aktif
DO $$
DECLARE
  spec text[];
  specs text[][] := ARRAY[
    ['archive_lifecycle_logs',   'trg_archive_lifecycle_logs_append_only'],
    ['archive_location_logs',    'trg_archive_location_logs_append_only'],
    ['data_egress_events',       'trg_data_egress_events_append_only'],
    ['disposition_history',      'trg_disposition_history_append_only'],
    ['security_events',          'trg_security_events_no_delete'],
    ['security_events',          'trg_security_events_immutable_columns'],
    ['archive_loan_histories',   'trg_archive_loan_histories_no_delete'],
    ['archive_loan_histories',   'trg_archive_loan_histories_immutable_columns'],
    ['archive_lifecycle_logs',   'trg_archive_lifecycle_logs_no_truncate'],
    ['archive_location_logs',    'trg_archive_location_logs_no_truncate'],
    ['data_egress_events',       'trg_data_egress_events_no_truncate'],
    ['disposition_history',      'trg_disposition_history_no_truncate'],
    ['security_events',          'trg_security_events_no_truncate'],
    ['archive_loan_histories',   'trg_archive_loan_histories_no_truncate']
  ];
  i int;
  ada boolean;
BEGIN
  FOR i IN 1 .. array_length(specs, 1) LOOP
    SELECT EXISTS (
      SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE c.relname = specs[i][1] AND t.tgname = specs[i][2] AND t.tgenabled = 'O' AND NOT t.tgisinternal
    ) INTO ada;
    INSERT INTO verif VALUES ('trigger ' || specs[i][2], CASE WHEN ada THEN 'PASS' ELSE 'FAIL' END, specs[i][1]);
  END LOOP;
  -- tabel yang tidak boleh disentuh
  SELECT NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                      WHERE c.relname = 'data_egress_holds' AND t.tgname LIKE 'trg\_%append\_only' AND NOT t.tgisinternal)
    INTO ada;
  INSERT INTO verif VALUES ('data_egress_holds tidak disentuh', CASE WHEN ada THEN 'PASS' ELSE 'FAIL' END, 'tanpa trigger append-only');
END $$;

-- B. perilaku (hanya bila tabel punya baris; bila kosong dicatat NOT TESTED)
CREATE OR REPLACE FUNCTION pg_temp.probe(butir text, tabel text, stmt text, harus_ditolak boolean) RETURNS void AS $$
DECLARE
  n bigint;
  ditolak boolean := false;   -- ditolak oleh trigger append-only (bukan galat lain)
  galat boolean := false;     -- galat lain (mis. kunci asing, salah ketik): tidak dihitung sebagai perlindungan
  pesan text := '';
BEGIN
  EXECUTE format('SELECT count(*) FROM %I', tabel) INTO n;
  IF n = 0 THEN
    INSERT INTO verif VALUES (butir, 'NOT TESTED', tabel || ' kosong');
    RETURN;
  END IF;
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    pesan := SQLERRM;
    IF pesan LIKE '%append-only%' THEN ditolak := true; ELSE galat := true; END IF;
  END;
  INSERT INTO verif VALUES (
    butir,
    CASE WHEN galat THEN 'FAIL'
         WHEN harus_ditolak AND ditolak THEN 'PASS'
         WHEN NOT harus_ditolak AND NOT ditolak THEN 'PASS'
         ELSE 'FAIL' END,
    CASE WHEN galat THEN 'galat lain: ' || pesan WHEN ditolak THEN 'ditolak: ' || pesan ELSE 'diizinkan' END
  );
END;
$$ LANGUAGE plpgsql;

SELECT pg_temp.probe('UPDATE archive_lifecycle_logs ditolak', 'archive_lifecycle_logs',
  'UPDATE archive_lifecycle_logs SET id = id WHERE ctid IN (SELECT ctid FROM archive_lifecycle_logs LIMIT 1)', true);
SELECT pg_temp.probe('DELETE archive_lifecycle_logs ditolak', 'archive_lifecycle_logs',
  'DELETE FROM archive_lifecycle_logs WHERE ctid IN (SELECT ctid FROM archive_lifecycle_logs LIMIT 1)', true);
SELECT pg_temp.probe('UPDATE archive_location_logs ditolak', 'archive_location_logs',
  'UPDATE archive_location_logs SET id = id WHERE ctid IN (SELECT ctid FROM archive_location_logs LIMIT 1)', true);
SELECT pg_temp.probe('UPDATE data_egress_events ditolak', 'data_egress_events',
  'UPDATE data_egress_events SET id = id WHERE ctid IN (SELECT ctid FROM data_egress_events LIMIT 1)', true);
SELECT pg_temp.probe('UPDATE disposition_history ditolak', 'disposition_history',
  'UPDATE disposition_history SET id = id WHERE ctid IN (SELECT ctid FROM disposition_history LIMIT 1)', true);
SELECT pg_temp.probe('DELETE disposition_history ditolak', 'disposition_history',
  'DELETE FROM disposition_history WHERE ctid IN (SELECT ctid FROM disposition_history LIMIT 1)', true);

SELECT pg_temp.probe('security_events: ubah metadata ditolak', 'security_events',
  'UPDATE security_events SET metadata = ''{}''::jsonb WHERE ctid IN (SELECT ctid FROM security_events LIMIT 1)', true);
SELECT pg_temp.probe('security_events: no-op kolom lain ditolak', 'security_events',
  'UPDATE security_events SET id = id WHERE ctid IN (SELECT ctid FROM security_events LIMIT 1)', true);
SELECT pg_temp.probe('security_events: ubah status tetap diizinkan (alur tindak lanjut)', 'security_events',
  'UPDATE security_events SET status = status, reviewed_by = reviewed_by, reviewed_at = reviewed_at WHERE ctid IN (SELECT ctid FROM security_events LIMIT 1)', false);
SELECT pg_temp.probe('security_events: DELETE ditolak', 'security_events',
  'DELETE FROM security_events WHERE ctid IN (SELECT ctid FROM security_events LIMIT 1)', true);

SELECT pg_temp.probe('archive_loan_histories: ubah catatan tetap diizinkan (alur pinjaman)', 'archive_loan_histories',
  'UPDATE archive_loan_histories SET archive_id = archive_id, user_id = user_id, reason = reason, status = status, notes = notes, updated_at = NOW() WHERE ctid IN (SELECT ctid FROM archive_loan_histories LIMIT 1)', false);
SELECT pg_temp.probe('archive_loan_histories: ubah loan_id ditolak', 'archive_loan_histories',
  'UPDATE archive_loan_histories SET loan_id = loan_id WHERE ctid IN (SELECT ctid FROM archive_loan_histories LIMIT 1)', true);
SELECT pg_temp.probe('archive_loan_histories: ubah created_at ditolak', 'archive_loan_histories',
  'UPDATE archive_loan_histories SET created_at = NOW() WHERE ctid IN (SELECT ctid FROM archive_loan_histories LIMIT 1)', true);
SELECT pg_temp.probe('archive_loan_histories: DELETE ditolak', 'archive_loan_histories',
  'DELETE FROM archive_loan_histories WHERE ctid IN (SELECT ctid FROM archive_loan_histories LIMIT 1)', true);

-- TRUNCATE diuji dengan CASCADE: tanpa CASCADE, PostgreSQL menolak lebih dulu (kunci asing) sebelum trigger sempat berjalan,
-- sehingga penolakan itu bukan bukti perlindungan trigger. Penolakan hanya dihitung bila pesannya dari trigger kita.
CREATE OR REPLACE FUNCTION pg_temp.probe_truncate(tabel text) RETURNS void AS $$
DECLARE
  ditolak boolean := false;
  pesan text := '';
BEGIN
  BEGIN
    EXECUTE format('TRUNCATE %I CASCADE', tabel);
  EXCEPTION WHEN OTHERS THEN
    pesan := SQLERRM;
    ditolak := pesan LIKE '%append-only%';
  END;
  INSERT INTO verif VALUES ('TRUNCATE ' || tabel || ' CASCADE ditolak', CASE WHEN ditolak THEN 'PASS' ELSE 'FAIL' END,
                            CASE WHEN ditolak THEN 'ditolak: ' || pesan WHEN pesan = '' THEN 'diizinkan' ELSE 'galat lain: ' || pesan END);
END;
$$ LANGUAGE plpgsql;

SELECT pg_temp.probe_truncate(t) FROM unnest(ARRAY['archive_lifecycle_logs','archive_location_logs','data_egress_events','disposition_history','security_events','archive_loan_histories']) AS t;

SELECT butir, hasil, rincian FROM verif ORDER BY (hasil = 'PASS'), butir;
SELECT 'RINGKASAN: PASS=' || count(*) FILTER (WHERE hasil = 'PASS')
    || ' FAIL=' || count(*) FILTER (WHERE hasil = 'FAIL')
    || ' NOT TESTED=' || count(*) FILTER (WHERE hasil = 'NOT TESTED') AS ringkasan FROM verif;
ROLLBACK;
