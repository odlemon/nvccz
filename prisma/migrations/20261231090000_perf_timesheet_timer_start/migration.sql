-- Timesheets (Performance Part F): when a timer-written task-time entry started, so overlaps can be checked and the
-- ledger can show the time of day. Additive and nullable. Safe to run twice.
SET @has := (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'perf_task_time_entries' AND column_name = 'started_at');
SET @ddl := IF(@has = 0, 'ALTER TABLE `perf_task_time_entries` ADD COLUMN `started_at` DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
