-- Performance go-live decision register (UAT PM-14-007): decisions, evidence files, audit history, sign-offs.
CREATE TABLE IF NOT EXISTS `performance_golive_decisions` (
  `id` VARCHAR(191) NOT NULL,
  `code` VARCHAR(64) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `category` VARCHAR(64) NOT NULL,
  `priority` VARCHAR(8) NOT NULL DEFAULT 'P1',
  `status` VARCHAR(16) NOT NULL DEFAULT 'OPEN',
  `owner` VARCHAR(191) NULL,
  `target_date` DATE NULL,
  `version` INT NOT NULL DEFAULT 0,
  `approved_by_id` VARCHAR(191) NULL,
  `approved_at` DATETIME(3) NULL,
  `evidence_id` VARCHAR(191) NULL,
  `exception_reason` TEXT NULL,
  `exception_by_id` VARCHAR(191) NULL,
  `exception_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `perf_golive_decisions_code_key` (`code`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_golive_evidence` (
  `id` VARCHAR(191) NOT NULL,
  `decision_id` VARCHAR(191) NOT NULL,
  `version` INT NOT NULL,
  `file_name` VARCHAR(255) NOT NULL,
  `mime_type` VARCHAR(128) NULL,
  `size_bytes` INT NOT NULL DEFAULT 0,
  `sha256` VARCHAR(64) NOT NULL,
  `content_base64` LONGTEXT NOT NULL,
  `uploaded_by_id` VARCHAR(191) NOT NULL,
  `uploaded_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `perf_golive_evidence_decision_idx` (`decision_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_golive_audit` (
  `id` VARCHAR(191) NOT NULL,
  `decision_id` VARCHAR(191) NULL,
  `action` VARCHAR(32) NOT NULL,
  `actor_id` VARCHAR(191) NOT NULL,
  `detail_json` LONGTEXT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `perf_golive_audit_decision_idx` (`decision_id`, `created_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `performance_golive_signoffs` (
  `id` VARCHAR(191) NOT NULL,
  `signed_by_id` VARCHAR(191) NOT NULL,
  `signed_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `note` TEXT NULL,
  `snapshot_json` LONGTEXT NOT NULL,
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT IGNORE INTO `performance_golive_decisions` (`id`,`code`,`title`,`category`,`priority`,`status`,`owner`,`target_date`) VALUES
 ('golive-dec-rating-variance','DEC-RATING-VARIANCE','Rating variance tolerance between self, manager and calibrated ratings','RATING_VARIANCE','P0','OPEN','HR Director','2026-12-05'),
 ('golive-dec-period-policy','DEC-PERIOD-POLICY','Review period policy (cycle dates, lock and reopen rules)','PERIOD_POLICY','P0','OPEN','HR Director','2026-12-05'),
 ('golive-dec-weighted-grading','DEC-WEIGHTED-GRADING','Weighted grading formula and 1-6 scale bands','WEIGHTED_GRADING','P0','OPEN','Executive Committee','2026-12-08'),
 ('golive-dec-hr-approvals','DEC-HR-APPROVALS','HR approval chain for final ratings and appeals','HR_APPROVALS','P1','OPEN','HR Manager','2026-12-10');
