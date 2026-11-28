-- Membatalkan 001_append_only_logs.sql (hanya trigger dan fungsi yang dibuatnya).
BEGIN;
DROP TRIGGER IF EXISTS trg_archive_lifecycle_logs_append_only ON archive_lifecycle_logs;
DROP TRIGGER IF EXISTS trg_archive_location_logs_append_only ON archive_location_logs;
DROP TRIGGER IF EXISTS trg_data_egress_events_append_only ON data_egress_events;
DROP TRIGGER IF EXISTS trg_disposition_history_append_only ON disposition_history;
DROP TRIGGER IF EXISTS trg_security_events_no_delete ON security_events;
DROP TRIGGER IF EXISTS trg_security_events_immutable_columns ON security_events;
DROP TRIGGER IF EXISTS trg_archive_loan_histories_no_delete ON archive_loan_histories;
DROP TRIGGER IF EXISTS trg_archive_loan_histories_immutable_columns ON archive_loan_histories;
DROP TRIGGER IF EXISTS trg_archive_lifecycle_logs_no_truncate ON archive_lifecycle_logs;
DROP TRIGGER IF EXISTS trg_archive_location_logs_no_truncate ON archive_location_logs;
DROP TRIGGER IF EXISTS trg_data_egress_events_no_truncate ON data_egress_events;
DROP TRIGGER IF EXISTS trg_disposition_history_no_truncate ON disposition_history;
DROP TRIGGER IF EXISTS trg_security_events_no_truncate ON security_events;
DROP TRIGGER IF EXISTS trg_archive_loan_histories_no_truncate ON archive_loan_histories;
DROP FUNCTION IF EXISTS prevent_log_table_mutation();
COMMIT;
