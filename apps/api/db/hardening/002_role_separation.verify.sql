-- 002_role_separation.verify.sql
-- Hanya membaca. Menampilkan PASS/FAIL per pemeriksaan pemisahan peran basis data.
--   psql -X -A -v ON_ERROR_STOP=1 -v app_role=sipadi_v2_app -d sipadi_v2_dummy -f 002_role_separation.verify.sql
\set ON_ERROR_STOP on
WITH rel AS (
  SELECT c.oid, c.relname::text AS nama, c.relkind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'
), del(nama) AS (
  VALUES ('mfa_challenges'),('mfa_recovery_codes'),('passkey_credentials'),
         ('password_history'),('user_sessions'),('webauthn_challenges')
)
SELECT 'V-01 objek public tidak dimiliki peran aplikasi' AS uji,
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END AS hasil, count(*) || ' objek' AS detail
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S','f') AND pg_get_userbyid(c.relowner) = :'app_role'
UNION ALL
SELECT 'V-02 database dan fungsi tidak dimiliki peran aplikasi',
       CASE WHEN (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) <> :'app_role'
             AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                              WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) = :'app_role')
            THEN 'PASS' ELSE 'FAIL' END,
       'pemilik database: ' || (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database())
UNION ALL
SELECT 'V-03 tanpa CREATE di skema public dan di database',
       CASE WHEN NOT has_schema_privilege(:'app_role', 'public', 'CREATE')
             AND NOT has_database_privilege(:'app_role', current_database(), 'CREATE') THEN 'PASS' ELSE 'FAIL' END, ''
UNION ALL
SELECT 'V-04 tanpa TRUNCATE/REFERENCES/TRIGGER pada tabel manapun',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce(string_agg(nama, ','), 'tidak ada')
  FROM rel WHERE relkind = 'r' AND (has_table_privilege(:'app_role', oid, 'TRUNCATE')
       OR has_table_privilege(:'app_role', oid, 'REFERENCES') OR has_table_privilege(:'app_role', oid, 'TRIGGER'))
UNION ALL
SELECT 'V-05 DELETE hanya pada 6 tabel yang dibutuhkan kode',
       CASE WHEN count(*) = 0 AND (SELECT count(*) FROM rel JOIN del USING (nama)
                                    WHERE has_table_privilege(:'app_role', rel.oid, 'DELETE')) = 6
            THEN 'PASS' ELSE 'FAIL' END, coalesce(string_agg(nama, ','), 'tidak ada kelebihan')
  FROM rel WHERE relkind = 'r' AND has_table_privilege(:'app_role', oid, 'DELETE')
   AND nama NOT IN (SELECT nama FROM del)
UNION ALL
SELECT 'V-06 SELECT/INSERT/UPDATE lengkap pada semua tabel dan USAGE pada semua sequence',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END, coalesce(string_agg(nama, ','), 'lengkap')
  FROM rel WHERE (relkind = 'r' AND NOT (has_table_privilege(:'app_role', oid, 'SELECT')
       AND has_table_privilege(:'app_role', oid, 'INSERT') AND has_table_privilege(:'app_role', oid, 'UPDATE')))
      OR (relkind = 'S' AND CASE WHEN relkind = 'S' THEN NOT has_sequence_privilege(:'app_role', oid, 'USAGE') ELSE false END)
UNION ALL
SELECT 'V-07 trigger append-only audit_logs masih terpasang',
       CASE WHEN count(*) >= 3 THEN 'PASS' ELSE 'FAIL' END, count(*) || ' trigger'
  FROM pg_trigger WHERE tgrelid = 'public.audit_logs'::regclass AND NOT tgisinternal
UNION ALL
SELECT 'V-08 peran aplikasi bukan superuser, bukan anggota peran lain',
       CASE WHEN NOT (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls FROM pg_roles WHERE rolname = :'app_role')
             AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = :'app_role'))
            THEN 'PASS' ELSE 'FAIL' END, '';
