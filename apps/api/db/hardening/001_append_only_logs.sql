-- 001_append_only_logs.sql
-- Temuan T06-07 / T06-24: enam tabel log, riwayat, dan peristiwa dapat di-UPDATE oleh peran aplikasi.
--
-- Pendekatan (meniru trg_audit_logs_append_only, tetapi tidak menyentuh audit_logs):
--   * archive_lifecycle_logs, archive_location_logs, data_egress_events, disposition_history
--       -> murni sisip: UPDATE dan DELETE ditolak seluruhnya.
--   * security_events
--       -> hanya status, reviewed_by, reviewed_at yang boleh diubah (alur tindak lanjut insiden);
--          kolom lain ditolak, DELETE ditolak.
--   * archive_loan_histories
--       -> aplikasi memperbarui siklus pinjaman di tempat, jadi UPDATE tetap diizinkan,
--          tetapi id, loan_id, dan created_at tidak dapat diubah, dan DELETE ditolak.
--   * data_egress_holds TIDAK disentuh (kedaluwarsa dan pelepasan penahanan memang sah).
--
-- TRUNCATE juga ditolak pada keenam tabel (trigger tingkat pernyataan, meniru trg_audit_logs_no_truncate),
-- termasuk TRUNCATE ... CASCADE dari tabel induk. Akibatnya db/seed.js (yang mengosongkan users, archives, dsb.)
-- hanya dapat dijalankan pada basis data yang BELUM dimigrasi; untuk mengisi ulang basis data yang sudah
-- dimigrasi, jalankan dulu skrip rollback, seed, lalu migrasi lagi.
--
-- Sifat: hanya trigger dan satu fungsi. Tidak ada data atau kolom yang berubah. Idempotent.
-- Dijalankan oleh pemilik tabel atau superuser, mis.:  psql -d <db> -v ON_ERROR_STOP=1 -f 001_append_only_logs.sql
-- Batalkan dengan 001_append_only_logs.rollback.sql.
--
-- Catatan operasional: penghapusan permanen (DELETE) pengguna, arsip, atau disposisi yang masih
-- memiliki baris log akan ditolak karena aksi referensial ON DELETE CASCADE / SET NULL memicu trigger ini.
-- Gunakan penonaktifan (is_active / status) seperti yang sudah dilakukan aplikasi.

BEGIN;

CREATE OR REPLACE FUNCTION prevent_log_table_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only (% ditolak)', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

-- 1) murni sisip
DROP TRIGGER IF EXISTS trg_archive_lifecycle_logs_append_only ON archive_lifecycle_logs;
CREATE TRIGGER trg_archive_lifecycle_logs_append_only
BEFORE UPDATE OR DELETE ON archive_lifecycle_logs
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_archive_location_logs_append_only ON archive_location_logs;
CREATE TRIGGER trg_archive_location_logs_append_only
BEFORE UPDATE OR DELETE ON archive_location_logs
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_data_egress_events_append_only ON data_egress_events;
CREATE TRIGGER trg_data_egress_events_append_only
BEFORE UPDATE OR DELETE ON data_egress_events
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_disposition_history_append_only ON disposition_history;
CREATE TRIGGER trg_disposition_history_append_only
BEFORE UPDATE OR DELETE ON disposition_history
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

-- 2) security_events: hanya status, reviewed_by, reviewed_at yang boleh berubah
DROP TRIGGER IF EXISTS trg_security_events_no_delete ON security_events;
CREATE TRIGGER trg_security_events_no_delete
BEFORE DELETE ON security_events
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
    INTO cols
    FROM information_schema.columns
   WHERE table_schema = current_schema()
     AND table_name = 'security_events'
     AND column_name NOT IN ('status', 'reviewed_by', 'reviewed_at');
  IF cols IS NULL THEN
    RAISE EXCEPTION 'tabel security_events tidak ditemukan';
  END IF;
  EXECUTE 'DROP TRIGGER IF EXISTS trg_security_events_immutable_columns ON security_events';
  EXECUTE format(
    'CREATE TRIGGER trg_security_events_immutable_columns '
    'BEFORE UPDATE OF %s ON security_events '
    'FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation()', cols);
END $$;

-- 3) archive_loan_histories: id, loan_id, created_at tetap; DELETE ditolak
DROP TRIGGER IF EXISTS trg_archive_loan_histories_no_delete ON archive_loan_histories;
CREATE TRIGGER trg_archive_loan_histories_no_delete
BEFORE DELETE ON archive_loan_histories
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_archive_loan_histories_immutable_columns ON archive_loan_histories;
CREATE TRIGGER trg_archive_loan_histories_immutable_columns
BEFORE UPDATE OF id, loan_id, created_at ON archive_loan_histories
FOR EACH ROW EXECUTE FUNCTION prevent_log_table_mutation();

-- 4) TRUNCATE ditolak pada keenam tabel
DROP TRIGGER IF EXISTS trg_archive_lifecycle_logs_no_truncate ON archive_lifecycle_logs;
CREATE TRIGGER trg_archive_lifecycle_logs_no_truncate
BEFORE TRUNCATE ON archive_lifecycle_logs
FOR EACH STATEMENT EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_archive_location_logs_no_truncate ON archive_location_logs;
CREATE TRIGGER trg_archive_location_logs_no_truncate
BEFORE TRUNCATE ON archive_location_logs
FOR EACH STATEMENT EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_data_egress_events_no_truncate ON data_egress_events;
CREATE TRIGGER trg_data_egress_events_no_truncate
BEFORE TRUNCATE ON data_egress_events
FOR EACH STATEMENT EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_disposition_history_no_truncate ON disposition_history;
CREATE TRIGGER trg_disposition_history_no_truncate
BEFORE TRUNCATE ON disposition_history
FOR EACH STATEMENT EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_security_events_no_truncate ON security_events;
CREATE TRIGGER trg_security_events_no_truncate
BEFORE TRUNCATE ON security_events
FOR EACH STATEMENT EXECUTE FUNCTION prevent_log_table_mutation();

DROP TRIGGER IF EXISTS trg_archive_loan_histories_no_truncate ON archive_loan_histories;
CREATE TRIGGER trg_archive_loan_histories_no_truncate
BEFORE TRUNCATE ON archive_loan_histories
FOR EACH STATEMENT EXECUTE FUNCTION prevent_log_table_mutation();

COMMIT;
