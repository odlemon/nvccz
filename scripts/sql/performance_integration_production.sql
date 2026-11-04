-- Performance integration production schema, hand-run SQL only.
-- Select the intended database before running this file. Preflight the target
-- tables and inspect information_schema first. The script is safe to replay
-- after a complete application; a partially created table requires a manual
-- object-by-object repair before rerunning.

-- KPI catalog metadata.
SET @performance_kpi_metadata_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'kpis' AND COLUMN_NAME = 'performance_metadata') = 0,
  'ALTER TABLE `kpis` ADD COLUMN `performance_metadata` JSON NULL',
  'SELECT ''kpis.performance_metadata already exists'' AS migration_status'
);
PREPARE performance_kpi_metadata_stmt FROM @performance_kpi_metadata_ddl;
EXECUTE performance_kpi_metadata_stmt;
DEALLOCATE PREPARE performance_kpi_metadata_stmt;

-- Performance review meeting and sign-off timestamps.
SET @review_meeting_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'performance_reviews' AND COLUMN_NAME = 'reviewMeetingAt') = 0,
  'ALTER TABLE `performance_reviews` ADD COLUMN `reviewMeetingAt` DATETIME(3) NULL',
  'SELECT ''performance_reviews.reviewMeetingAt already exists'' AS migration_status'
);
PREPARE review_meeting_stmt FROM @review_meeting_ddl;
EXECUTE review_meeting_stmt;
DEALLOCATE PREPARE review_meeting_stmt;

SET @employee_signoff_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'performance_reviews' AND COLUMN_NAME = 'employeeSignedOffAt') = 0,
  'ALTER TABLE `performance_reviews` ADD COLUMN `employeeSignedOffAt` DATETIME(3) NULL',
  'SELECT ''performance_reviews.employeeSignedOffAt already exists'' AS migration_status'
);
PREPARE employee_signoff_stmt FROM @employee_signoff_ddl;
EXECUTE employee_signoff_stmt;
DEALLOCATE PREPARE employee_signoff_stmt;

SET @manager_signoff_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'performance_reviews' AND COLUMN_NAME = 'managerSignedOffAt') = 0,
  'ALTER TABLE `performance_reviews` ADD COLUMN `managerSignedOffAt` DATETIME(3) NULL',
  'SELECT ''performance_reviews.managerSignedOffAt already exists'' AS migration_status'
);
PREPARE manager_signoff_stmt FROM @manager_signoff_ddl;
EXECUTE manager_signoff_stmt;
DEALLOCATE PREPARE manager_signoff_stmt;

-- Peer nomination workflow. Base ids are VARCHAR(191), UTF8MB4, InnoDB.
CREATE TABLE IF NOT EXISTS `performance_review_nominations` (
  `id` VARCHAR(191) NOT NULL,
  `reviewId` VARCHAR(191) NOT NULL,
  `nominatedById` VARCHAR(191) NOT NULL,
  `nomineeUserId` VARCHAR(191) NOT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING_APPROVAL',
  `decisionById` VARCHAR(191) NULL,
  `decisionAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `performance_review_nominations_review_nominee_key` (`reviewId`, `nomineeUserId`),
  KEY `performance_review_nominations_nominee_status_idx` (`nomineeUserId`, `status`),
  CONSTRAINT `performance_review_nominations_review_fk`
    FOREIGN KEY (`reviewId`) REFERENCES `performance_reviews` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `performance_review_nominations_nominator_fk`
    FOREIGN KEY (`nominatedById`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `performance_review_nominations_nominee_fk`
    FOREIGN KEY (`nomineeUserId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `performance_review_nominations_decider_fk`
    FOREIGN KEY (`decisionById`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Timesheet entry provenance.
SET @timesheet_entry_source_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries' AND COLUMN_NAME = 'entry_source') = 0,
  'ALTER TABLE `timesheet_entries` ADD COLUMN `entry_source` VARCHAR(16) NOT NULL DEFAULT ''MANUAL'' AFTER `task_id`',
  'SELECT ''timesheet_entries.entry_source already exists'' AS migration_status'
);
PREPARE timesheet_entry_source_stmt FROM @timesheet_entry_source_ddl;
EXECUTE timesheet_entry_source_stmt;
DEALLOCATE PREPARE timesheet_entry_source_stmt;

-- Append-only timesheet workflow history.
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
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Post-migration readback. Confirm these rows and the declared indexes/FKs.
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND ((TABLE_NAME = 'kpis' AND COLUMN_NAME = 'performance_metadata')
    OR (TABLE_NAME = 'performance_reviews' AND COLUMN_NAME IN ('reviewMeetingAt', 'employeeSignedOffAt', 'managerSignedOffAt'))
    OR (TABLE_NAME = 'timesheet_entries' AND COLUMN_NAME = 'entry_source'))
ORDER BY TABLE_NAME, COLUMN_NAME;

SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('performance_review_nominations', 'timesheet_audit_events')
ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX;

SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
FROM information_schema.KEY_COLUMN_USAGE
WHERE TABLE_SCHEMA = DATABASE()
  AND REFERENCED_TABLE_NAME IS NOT NULL
  AND TABLE_NAME IN ('performance_review_nominations', 'timesheet_audit_events')
ORDER BY TABLE_NAME, CONSTRAINT_NAME;
