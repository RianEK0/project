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

-- B. perilaku. Tabel yang kosong diberi SATU baris uji di dalam transaksi ini (dibatalkan di akhir; INSERT memang
--    diizinkan pada tabel append-only). Kunci asing dilewati hanya untuk penyisipan baris uji lewat
--    session_replication_role=replica (hanya superuser), lalu dikembalikan ke origin SEBELUM UPDATE/DELETE diuji,
--    sehingga trigger append-only aktif saat diuji. Bila baris uji tidak dapat disisipkan: NOT TESTED beserta alasannya.
CREATE TEMP TABLE seeded (tabel text PRIMARY KEY) ON COMMIT DROP;     -- tabel yang barisnya kita sisipkan sendiri
CREATE TEMP TABLE seed_state (tabel text, attnum int2, attname text, cands text[], idx int) ON COMMIT DROP;

-- seed_cands: kandidat nilai untuk satu kolom, ditentukan dari katalog:
--   * kolom kunci asing tunggal: nilai dari tabel rujukan; bila tabel rujukan kosong, tabel rujukan disemai lebih dulu (maks. 4 tingkat)
--   * pembatas CHECK yang menyebut kolom: literal string/angka pada definisinya menjadi kandidat pertama
--   * enum dan domain: label/tipe dasar; array: '{}'; lainnya: nilai netral menurut tipe
CREATE OR REPLACE FUNCTION pg_temp.seed_cands(p_relid oid, p_attnum int2, p_depth int) RETURNS text[] AS $$
DECLARE
  r record; reft text; refcol text; v text; kand text[] := '{}'; lit text; num text; ck record;
BEGIN
  SELECT a.attname, a.atttypid, t.typtype,
         CASE WHEN t.typtype = 'd' THEN (SELECT bt.typname FROM pg_type bt WHERE bt.oid = t.typbasetype) ELSE t.typname END AS typname
    INTO r
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
   WHERE a.attrelid = p_relid AND a.attnum = p_attnum;
  SELECT c.confrelid::regclass::text, (SELECT a2.attname FROM pg_attribute a2 WHERE a2.attrelid = c.confrelid AND a2.attnum = c.confkey[1])
    INTO reft, refcol
    FROM pg_constraint c
   WHERE c.conrelid = p_relid AND c.contype = 'f' AND array_length(c.conkey, 1) = 1 AND c.conkey[1] = p_attnum
   LIMIT 1;
  IF reft IS NOT NULL THEN
    EXECUTE format('SELECT %I::text FROM %s LIMIT 1', refcol, reft) INTO v;
    IF v IS NULL THEN
      PERFORM pg_temp.seed_row(reft, p_depth + 1);
      INSERT INTO seeded VALUES (reft) ON CONFLICT DO NOTHING;
      EXECUTE format('SELECT %I::text FROM %s LIMIT 1', refcol, reft) INTO v;
    END IF;
    IF v IS NOT NULL THEN RETURN ARRAY[quote_literal(v)]; END IF;
  END IF;
  FOR ck IN SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
             WHERE c.conrelid = p_relid AND c.contype = 'c' AND p_attnum = ANY (c.conkey)
  LOOP
    IF r.typname IN ('text','varchar','bpchar') OR r.typtype = 'e' THEN
      FOR lit IN SELECT m[1] FROM regexp_matches(ck.def, '''([^'']*)''', 'g') AS m LOOP
        kand := kand || quote_literal(lit);
      END LOOP;
    ELSIF r.typname IN ('int2','int4','int8','numeric','float4','float8') THEN
      FOR num IN SELECT m[1] FROM regexp_matches(ck.def, '(?<![\w.])(-?\d+)(?![\w.])', 'g') AS m LOOP
        kand := kand || num || ((num::numeric + 1)::text);
      END LOOP;
    END IF;
  END LOOP;
  RETURN kand || CASE
    WHEN r.typtype = 'e' THEN COALESCE(ARRAY(SELECT quote_literal(enumlabel) FROM pg_enum WHERE enumtypid = r.atttypid ORDER BY enumsortorder), '{}')
    WHEN r.typname IN ('int2','int4','int8','numeric','float4','float8') THEN ARRAY['1','0','2','10','100','-1']
    WHEN r.typname = 'bool' THEN ARRAY['false','true']
    WHEN r.typname IN ('text','varchar','bpchar') THEN ARRAY[quote_literal('v')]
    WHEN r.typname IN ('timestamptz','timestamp','date') THEN ARRAY['now()']
    WHEN r.typname IN ('jsonb','json') THEN ARRAY[quote_literal('{}')]
    WHEN r.typname = 'uuid' THEN ARRAY['gen_random_uuid()']
    WHEN r.typname = 'inet' THEN ARRAY[quote_literal('127.0.0.1')]
    WHEN r.typname = 'bytea' THEN ARRAY[quote_literal('\x00')]
    WHEN left(r.typname, 1) = '_' THEN ARRAY[quote_literal('{}')]
    ELSE ARRAY['NULL'] END;
END;
$$ LANGUAGE plpgsql;

-- seed_row: menyisipkan SATU baris uji sintetis (dibatalkan di akhir). Mula-mula hanya kolom NOT NULL tanpa nilai bawaan.
-- Bila penyisipan melanggar CHECK: (1) kolom pada pembatas itu diganti kandidat berikutnya; (2) bila tidak ada lagi kandidat,
-- kolom nullable pada pembatas itu ikut diisi (mis. "salah satu dari dua kolom harus terisi"). Maks. 60 percobaan.
-- Bila tetap tidak dapat disisipkan, galat dilempar ke pemanggil (hasilnya NOT TESTED beserta alasannya, bukan PASS).
CREATE OR REPLACE FUNCTION pg_temp.seed_row(p_tabel text, p_depth int DEFAULT 0) RETURNS void AS $$
DECLARE
  r record; stmt text; cols text[]; vals text[]; tries int := 0; cn text; n int; tambah int;
  relid oid := to_regclass(p_tabel);
BEGIN
  IF p_depth > 4 THEN RAISE EXCEPTION 'rantai kunci asing terlalu dalam di %', p_tabel; END IF;
  IF relid IS NULL THEN RAISE EXCEPTION 'tabel % tidak ditemukan', p_tabel; END IF;
  DELETE FROM seed_state WHERE tabel = p_tabel;
  FOR r IN
    SELECT a.attnum, a.attname FROM pg_attribute a
     WHERE a.attrelid = relid AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attnotnull AND NOT a.atthasdef AND a.attidentity = '' AND a.attgenerated = ''
     ORDER BY a.attnum
  LOOP
    INSERT INTO seed_state VALUES (p_tabel, r.attnum, r.attname, pg_temp.seed_cands(relid, r.attnum, p_depth), 1);
  END LOOP;

  LOOP
    tries := tries + 1;
    IF tries > 60 THEN RAISE EXCEPTION 'tidak ada kombinasi nilai yang memenuhi pembatas % setelah % percobaan', p_tabel, tries - 1; END IF;
    SELECT array_agg(quote_ident(attname) ORDER BY attnum), array_agg(cands[LEAST(idx, array_length(cands, 1))] ORDER BY attnum)
      INTO cols, vals FROM seed_state WHERE tabel = p_tabel;
    IF cols IS NULL THEN stmt := format('INSERT INTO %s DEFAULT VALUES', p_tabel);
    ELSE stmt := format('INSERT INTO %s (%s) VALUES (%s)', p_tabel, array_to_string(cols, ', '), array_to_string(vals, ', ')); END IF;
    BEGIN
      -- hanya penyisipan ini yang melewati trigger pengguna dan kunci asing majemuk (replica; hanya superuser); segera dikembalikan
      PERFORM set_config('session_replication_role', 'replica', true);
      EXECUTE stmt;
      PERFORM set_config('session_replication_role', 'origin', true);
      RETURN;
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS cn = CONSTRAINT_NAME;
      PERFORM set_config('session_replication_role', 'origin', true);
      UPDATE seed_state s SET idx = s.idx + 1
       WHERE s.tabel = p_tabel AND s.idx < array_length(s.cands, 1)
         AND s.attnum = ANY (SELECT unnest(c.conkey) FROM pg_constraint c WHERE c.conrelid = relid AND c.conname = cn);
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n = 0 THEN
        tambah := 0;
        FOR r IN
          SELECT a.attnum, a.attname FROM pg_attribute a
           WHERE a.attrelid = relid AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity = ''
             AND a.attnum = ANY (SELECT unnest(c.conkey) FROM pg_constraint c WHERE c.conrelid = relid AND c.conname = cn)
             AND NOT EXISTS (SELECT 1 FROM seed_state s WHERE s.tabel = p_tabel AND s.attnum = a.attnum)
           ORDER BY a.attnum
        LOOP
          INSERT INTO seed_state VALUES (p_tabel, r.attnum, r.attname, pg_temp.seed_cands(relid, r.attnum, p_depth), 1);
          tambah := tambah + 1;
        END LOOP;
        IF tambah = 0 THEN RAISE EXCEPTION 'pembatas % pada % tidak dapat dipenuhi oleh kandidat nilai', cn, p_tabel; END IF;
      END IF;
    END;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION pg_temp.probe(butir text, tabel text, stmt text, harus_ditolak boolean) RETURNS void AS $$
DECLARE
  n bigint;
  ditolak boolean := false;   -- ditolak oleh trigger append-only (bukan galat lain)
  galat boolean := false;     -- galat lain (mis. kunci asing, salah ketik): tidak dihitung sebagai perlindungan
  pesan text := '';
  disemai boolean := false;   -- baris uji sintetis (tabel semula kosong)
BEGIN
  EXECUTE format('SELECT count(*) FROM %I', tabel) INTO n;
  IF n = 0 THEN
    BEGIN
      PERFORM pg_temp.seed_row(tabel);
      INSERT INTO seeded VALUES (tabel) ON CONFLICT DO NOTHING;
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO verif VALUES (butir, 'NOT TESTED', tabel || ' kosong; baris uji tidak dapat disisipkan: ' || SQLERRM);
      RETURN;
    END;
  END IF;
  -- tabel yang barisnya hanyalah baris uji kita (juga pada probe berikutnya untuk tabel yang sama)
  disemai := EXISTS (SELECT 1 FROM seeded sd WHERE sd.tabel = probe.tabel);
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    pesan := SQLERRM;
    IF pesan LIKE '%append-only%' THEN ditolak := true; ELSE galat := true; END IF;
  END;
  INSERT INTO verif VALUES (
    butir,
    CASE WHEN galat AND disemai THEN 'NOT TESTED'   -- galat pada baris sintetis (mis. kunci asing) bukan bukti apa pun
         WHEN galat THEN 'FAIL'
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
