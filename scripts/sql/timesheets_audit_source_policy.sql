-- Timesheets: preserve entry origin and record the workflow audit trail.
-- This file is applied by scripts/apply-timesheets-audit-source-migration.cjs using mysql2
-- against the explicitly selected local database. It is intentionally idempotent.

SET @has_entry_source := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries' AND COLUMN_NAME = 'entry_source'
);
SET @entry_source_sql := IF(@has_entry_source = 0,
  'ALTER TABLE `timesheet_entries` ADD COLUMN `entry_source` VARCHAR(16) NOT NULL DEFAULT ''MANUAL'' AFTER `task_id`',
  'SELECT ''timesheet_entries.entry_source already exists'' AS migration_status'
);
PREPARE entry_source_stmt FROM @entry_source_sql;
EXECUTE entry_source_stmt;
DEALLOCATE PREPARE entry_source_stmt;

CREATE TABLE IF NOT EXISTS `timesheet_audit_events` (
  `id` VARCHAR(191) NOT NULL,
  `timesheet_id` VARCHAR(191) NOT NULL,
  `actor_id` VARCHAR(191) NULL,
  `actor_name` VARCHAR(191) NOT NULL,
  `action` VARCHAR(32) NOT NULL,
  `description` VARCHAR(500) NOT NULL,
  `details` JSON NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `timesheet_audit_events_sheet_created_idx` (`timesheet_id`, `created_at`),
  INDEX `timesheet_audit_events_actor_created_idx` (`actor_id`, `created_at`),
  CONSTRAINT `timesheet_audit_events_timesheet_id_fkey`
    FOREIGN KEY (`timesheet_id`) REFERENCES `timesheets` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `timesheet_audit_events_actor_id_fkey`
    FOREIGN KEY (`actor_id`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
