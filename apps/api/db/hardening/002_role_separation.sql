-- 002_role_separation.sql
-- Tujuan: peran aplikasi tidak lagi memiliki objek basis data, sehingga tidak dapat melepas pengaman
-- (trigger append-only audit_logs), mengganti fungsi trigger, membuat objek, atau memotong tabel.
-- Menutup T06-01, T06-02, T06-03, T06-05, T06-20, T06-21, dan T06-23.
--
-- Dijalankan oleh superuser (bukan oleh peran aplikasi), sekali, dalam satu transaksi:
--   psql -X -v ON_ERROR_STOP=1 -v app_role=sipadi_v2_app -v owner_role=sipadi_v2_owner \
--        -d sipadi_v2_dummy -f 002_role_separation.sql
-- Gagal di tengah jalan atau pemeriksaan akhir tidak lolos: seluruh perubahan dibatalkan (ROLLBACK).
-- Pengembalian setelah berhasil: 002_role_separation.rollback.sql. Pemeriksaan tanpa mengubah: .verify.sql.
--
-- Dasar hak yang diberikan: DELETE hanya untuk 6 tabel yang memang dihapus kode aplikasi
-- (git grep "DELETE FROM" apps/api/src). TRUNCATE tidak diberikan (hanya dipakai restore dalam aplikasi
-- yang nonaktif). Aplikasi tidak menjalankan DDL saat runtime. Migrasi skema berikutnya dijalankan
-- sebagai pemilik: SET ROLE <owner_role>, atau lewat superuser.
BEGIN;

SELECT set_config('hardening.app_role', :'app_role', true) AS app_role,
       set_config('hardening.owner_role', :'owner_role', true) AS owner_role;

DO $$
DECLARE
  v_app   text := current_setting('hardening.app_role');
  v_owner text := current_setting('hardening.owner_role');
  v_db    text := current_database();
  v_del   text[] := ARRAY['mfa_challenges','mfa_recovery_codes','passkey_credentials',
                          'password_history','user_sessions','webauthn_challenges'];
  r record;
  t text;
BEGIN
  IF v_app = v_owner THEN
    RAISE EXCEPTION 'peran aplikasi dan peran pemilik harus berbeda';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_app AND NOT rolsuper AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'peran aplikasi % tidak ada, atau superuser/bypassrls', v_app;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_owner) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', v_owner);
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_owner AND (rolsuper OR rolcanlogin)) THEN
    RAISE EXCEPTION 'peran pemilik % harus NOLOGIN dan bukan superuser', v_owner;
  END IF;
  FOREACH t IN ARRAY v_del LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE EXCEPTION 'tabel public.% tidak ditemukan; skema tidak sesuai dugaan', t;
    END IF;
  END LOOP;

  -- Kepemilikan: database (skema public mengikuti pemilik database), tabel, sequence mandiri, fungsi, tipe.
  EXECUTE format('ALTER DATABASE %I OWNER TO %I', v_db, v_owner);
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND pg_get_userbyid(c.relowner) = v_app LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO %I', r.obj, v_owner);
  END LOOP;
  -- Sequence yang terhubung ke kolom ikut berpindah bersama tabelnya; yang tersisa adalah sequence mandiri.
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = v_app LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO %I', r.obj, v_owner);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS obj FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.prokind = 'f' AND pg_get_userbyid(p.proowner) = v_app LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.obj, v_owner);
  END LOOP;
  FOR r IN SELECT t2.oid::regtype AS obj FROM pg_type t2 JOIN pg_namespace n ON n.oid = t2.typnamespace
           WHERE n.nspname = 'public' AND t2.typtype IN ('d','e') AND pg_get_userbyid(t2.typowner) = v_app LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO %I', r.obj, v_owner);
  END LOOP;

  -- Hak: mulai dari kosong, lalu beri yang dibutuhkan saja.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', v_app);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', v_app);
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
  EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', v_app);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_app);
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC', v_db);
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', v_db, v_app);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', v_db, v_app);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO %I', v_app);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', v_app);
  FOREACH t IN ARRAY v_del LOOP
    EXECUTE format('GRANT DELETE ON TABLE public.%I TO %I', t, v_app);
  END LOOP;
  -- Tabel dan sequence baru yang dibuat pemilik (migrasi) otomatis dapat diakses aplikasi dengan hak minimum.
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO %I', v_owner, v_app);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', v_owner, v_app);
END
$$;

-- Pemeriksaan akhir dalam transaksi yang sama: gagal = batal total.
DO $$
DECLARE
  v_app text := current_setting('hardening.app_role');
  v_del text[] := ARRAY['mfa_challenges','mfa_recovery_codes','passkey_credentials',
                        'password_history','user_sessions','webauthn_challenges'];
  bad text;
BEGIN
  SELECT string_agg(c.relname, ',') INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S','f') AND pg_get_userbyid(c.relowner) = v_app;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'masih dimiliki peran aplikasi: %', bad; END IF;
  SELECT string_agg(p.proname, ',') INTO bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) = v_app;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'fungsi masih dimiliki peran aplikasi: %', bad; END IF;
  IF (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) = v_app THEN
    RAISE EXCEPTION 'database masih dimiliki peran aplikasi';
  END IF;
  IF has_schema_privilege(v_app, 'public', 'CREATE') THEN RAISE EXCEPTION 'peran aplikasi masih dapat CREATE di skema public'; END IF;
  IF has_database_privilege(v_app, current_database(), 'CREATE') THEN RAISE EXCEPTION 'peran aplikasi masih dapat CREATE di database'; END IF;
  SELECT string_agg(c.relname, ',') INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND (has_table_privilege(v_app, c.oid, 'TRUNCATE') OR has_table_privilege(v_app, c.oid, 'REFERENCES')
          OR has_table_privilege(v_app, c.oid, 'TRIGGER'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'masih ada TRUNCATE/REFERENCES/TRIGGER pada: %', bad; END IF;
  SELECT string_agg(c.relname, ',' ORDER BY c.relname) INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege(v_app, c.oid, 'DELETE')
     AND c.relname::text <> ALL (v_del);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'DELETE melebihi daftar pada: %', bad; END IF;
  SELECT string_agg(c.relname, ',' ORDER BY c.relname) INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND NOT (has_table_privilege(v_app, c.oid, 'SELECT') AND has_table_privilege(v_app, c.oid, 'INSERT')
              AND has_table_privilege(v_app, c.oid, 'UPDATE'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'SELECT/INSERT/UPDATE belum lengkap pada: %', bad; END IF;
  SELECT string_agg(c.relname, ',' ORDER BY c.relname) INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'S'
     AND CASE WHEN c.relkind = 'S' THEN NOT has_sequence_privilege(v_app, c.oid, 'USAGE') ELSE false END;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'USAGE sequence belum lengkap pada: %', bad; END IF;
END
$$;

COMMIT;
\echo 'role_separation: SELESAI (semua pemeriksaan akhir lolos)'
