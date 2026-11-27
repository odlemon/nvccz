-- Performance data import (UAT workstream 14): batches, per-row created records, legacy 5-point grades.
CREATE TABLE IF NOT EXISTS `performance_import_batches` (
  `id` VARCHAR(191) NOT NULL,
  `kind` VARCHAR(32) NOT NULL,
  `status` VARCHAR(24) NOT NULL DEFAULT 'PREVIEWED',
  `file_name` VARCHAR(255) NULL,
  `csv_text` LONGTEXT NULL,
  `total_rows` INT NOT NULL DEFAULT 0,
  `valid_rows` INT NOT NULL DEFAULT 0,
  `error_rows` INT NOT NULL DEFAULT 0,
  `created_count` INT NOT NULL DEFAULT 0,
  `rows_json` LONGTEXT NULL,
  `batch_errors_json` LONGTEXT NULL,
  `retry_history_json` LONGTEXT NULL,
  `options_json` LONGTEXT NULL,
  `mapping_approved_by_id` VARCHAR(191) NULL,
  `mapping_approved_at` DATETIME(3) NULL,
  `created_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `committed_by_id` VARCHAR(191) NULL,
  `committed_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  INDEX `perf_import_batches_kind_idx` (`kind`, `created_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_import_records` (
  `id` VARCHAR(191) NOT NULL,
  `batch_id` VARCHAR(191) NOT NULL,
  `row_no` INT NOT NULL,
  `kind` VARCHAR(32) NOT NULL,
  `entity_type` VARCHAR(48) NOT NULL,
  `entity_id` VARCHAR(191) NOT NULL,
  `external_id` VARCHAR(191) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `perf_import_records_batch_row_uq` (`batch_id`, `row_no`),
  INDEX `perf_import_records_ext_idx` (`kind`, `external_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_legacy_grades` (
  `id` VARCHAR(191) NOT NULL,
  `batch_id` VARCHAR(191) NOT NULL,
  `row_no` INT NOT NULL,
  `employee_id` VARCHAR(191) NOT NULL,
  `period` VARCHAR(64) NOT NULL,
  `legacy_scale` VARCHAR(16) NOT NULL DEFAULT '5-point',
  `legacy_score_raw` VARCHAR(32) NOT NULL,
  `legacy_score` DECIMAL(5,2) NOT NULL,
  `mapping_mode` VARCHAR(16) NOT NULL,
  `mapped_rating` DECIMAL(5,2) NULL,
  `mapping_approved_by_id` VARCHAR(191) NULL,
  `mapping_approved_at` DATETIME(3) NULL,
  `tag` VARCHAR(64) NULL,
  `created_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `perf_legacy_grades_batch_row_uq` (`batch_id`, `row_no`),
  INDEX `perf_legacy_grades_emp_idx` (`employee_id`, `period`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
