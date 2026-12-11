-- Performance Reports workspace. Additive only: new tables beside the existing report tables.
CREATE TABLE IF NOT EXISTS `performance_report_run_meta` (
  `run_id` VARCHAR(191) NOT NULL,
  `reference` VARCHAR(32) NOT NULL,
  `runtime_ms` INTEGER NULL,
  `version` INTEGER NOT NULL DEFAULT 1,
  `classification` VARCHAR(32) NOT NULL,
  `period_label` VARCHAR(80) NULL,
  `data_scope` JSON NULL,
  `recipients` JSON NULL,
  `delivery` JSON NULL,
  `approval_required` BOOLEAN NOT NULL DEFAULT false,
  `schedule_id` VARCHAR(191) NULL,
  `snapshot_at` DATETIME(3) NULL,
  `distributed_at` DATETIME(3) NULL,
  `integrity` CHAR(64) NULL,
  PRIMARY KEY (`run_id`),
  UNIQUE INDEX `performance_report_run_meta_reference_key` (`reference`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_report_run_files` (
  `run_id` VARCHAR(191) NOT NULL,
  `format` VARCHAR(8) NOT NULL,
  `content` LONGBLOB NOT NULL,
  `sha256` CHAR(64) NOT NULL,
  `size` INTEGER NOT NULL,
  PRIMARY KEY (`run_id`, `format`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_report_schedule_meta` (
  `schedule_id` VARCHAR(191) NOT NULL,
  `publication_control` VARCHAR(16) NOT NULL DEFAULT 'auto',
  `paused` BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (`schedule_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_report_schedule_claims` (
  `schedule_id` VARCHAR(191) NOT NULL,
  `period_key` VARCHAR(32) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`schedule_id`, `period_key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_report_drafts` (
  `owner_id` VARCHAR(191) NOT NULL,
  `title` VARCHAR(200) NOT NULL,
  `description` VARCHAR(1000) NULL,
  `blocks` JSON NOT NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`owner_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
