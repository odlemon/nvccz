-- Payroll bank file: generated-file register and per-profile validation rules.
-- Managed outside Prisma (same approach as payroll_audit_events). Idempotent.
-- Run through scripts/run-payroll-bank-file-migration.ts (guarded to arcus_dev / arcus_uat on 127.0.0.1:3306).

CREATE TABLE IF NOT EXISTS payroll_bank_files (
  id                VARCHAR(191)  NOT NULL,
  reference         VARCHAR(64)   NOT NULL,
  payroll_run_id    VARCHAR(191)  NOT NULL,
  pay_period        VARCHAR(191)  NULL,
  template_id       VARCHAR(191)  NOT NULL,
  template_name     VARCHAR(255)  NULL,
  file_name         VARCHAR(255)  NOT NULL,
  row_count         INT           NOT NULL DEFAULT 0,
  total_amount      DECIMAL(24,2) NOT NULL DEFAULT 0,
  checksum_sha256   VARCHAR(64)   NOT NULL,
  content           LONGTEXT      NOT NULL,
  generated_by_id   VARCHAR(191)  NULL,
  generated_by_name VARCHAR(255)  NULL,
  generated_at      DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  download_count    INT           NOT NULL DEFAULT 0,
  last_downloaded_at DATETIME(3)  NULL,
  last_downloaded_by VARCHAR(255) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payroll_bank_files_reference (reference),
  KEY idx_payroll_bank_files_run (payroll_run_id, generated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_bank_file_profile_rules (
  template_id            VARCHAR(191) NOT NULL,
  strict_validation      TINYINT(1)   NOT NULL DEFAULT 1,
  branch_code_rule       VARCHAR(16)  NOT NULL DEFAULT 'REQUIRED',
  branch_code_digits_only TINYINT(1)  NOT NULL DEFAULT 0,
  branch_code_length     INT          NULL,
  updated_at             DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (template_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- payment_currency (UAT PAY-FX-007): the currency a profile pays. Added by the runner only
-- when missing (MySQL 8.4 has no ADD COLUMN IF NOT EXISTS). Manual equivalent:
--   ALTER TABLE payroll_bank_file_profile_rules ADD COLUMN payment_currency VARCHAR(3) NOT NULL DEFAULT 'USD' AFTER branch_code_length
