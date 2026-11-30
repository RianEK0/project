-- 002_role_separation.rollback.sql
-- Mengembalikan kepemilikan ke peran aplikasi (keadaan sebelum 002_role_separation.sql).
-- Pakai hanya bila perlu kembali; keadaan ini adalah yang gagal pada T06-01/02/03/05/20/21/23.
--   psql -X -v ON_ERROR_STOP=1 -v app_role=sipadi_v2_app -v owner_role=sipadi_v2_owner \
--        -d sipadi_v2_dummy -f 002_role_separation.rollback.sql
-- Peran pemilik tidak dihapus (DROP ROLE dilakukan manual bila tidak lagi diperlukan).
BEGIN;

SELECT set_config('hardening.app_role', :'app_role', true) AS app_role,
       set_config('hardening.owner_role', :'owner_role', true) AS owner_role;

DO $$
DECLARE
  v_app   text := current_setting('hardening.app_role');
  v_owner text := current_setting('hardening.owner_role');
  r record;
BEGIN
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE SELECT, INSERT, UPDATE ON TABLES FROM %I', v_owner, v_app);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE USAGE, SELECT ON SEQUENCES FROM %I', v_owner, v_app);
  EXECUTE format('ALTER DATABASE %I OWNER TO %I', current_database(), v_app);
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND pg_get_userbyid(c.relowner) = v_owner LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO %I', r.obj, v_app);
  END LOOP;
  FOR r IN SELECT c.oid::regclass AS obj FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = v_owner LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO %I', r.obj, v_app);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS obj FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.prokind = 'f' AND pg_get_userbyid(p.proowner) = v_owner LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.obj, v_app);
  END LOOP;
  FOR r IN SELECT t2.oid::regtype AS obj FROM pg_type t2 JOIN pg_namespace n ON n.oid = t2.typnamespace
           WHERE n.nspname = 'public' AND t2.typtype IN ('d','e') AND pg_get_userbyid(t2.typowner) = v_owner LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO %I', r.obj, v_app);
  END LOOP;
END
$$;

COMMIT;
\echo 'role_separation.rollback: SELESAI (peran aplikasi kembali menjadi pemilik)'
