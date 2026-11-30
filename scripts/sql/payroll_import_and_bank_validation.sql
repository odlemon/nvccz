-- Payroll bulk employee import batches (UAT PAY-EMP-009/010, PAY-SEC-012) and external bank file
-- format validation (UAT PAY-BNK-013). Managed outside Prisma, additive and idempotent.
-- Apply: npx ts-node --transpile-only scripts/run-payroll-import-bank-validation-migration.ts

CREATE TABLE IF NOT EXISTS payroll_employee_import_batches (
  id              VARCHAR(191) NOT NULL,
  reference       VARCHAR(64)  NOT NULL,
  file_name       VARCHAR(255) NULL,
  status          VARCHAR(32)  NOT NULL DEFAULT 'VALIDATED',
  total_rows      INT          NOT NULL DEFAULT 0,
  accepted_rows   INT          NOT NULL DEFAULT 0,
  rejected_rows   INT          NOT NULL DEFAULT 0,
  created_count   INT          NULL,
  created_by_id   VARCHAR(191) NULL,
  created_by_name VARCHAR(255) NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  confirmed_by_id VARCHAR(191) NULL,
  confirmed_by_name VARCHAR(255) NULL,
  confirmed_at    DATETIME(3)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payroll_employee_import_batches_ref (reference)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_employee_import_rows (
  id           VARCHAR(191) NOT NULL,
  batch_id     VARCHAR(191) NOT NULL,
  row_no       INT          NOT NULL,
  status       VARCHAR(16)  NOT NULL,
  reasons      TEXT         NULL,
  data_json    LONGTEXT     NOT NULL,
  employee_id  VARCHAR(191) NULL,
  employee_number VARCHAR(191) NULL,
  PRIMARY KEY (id),
  KEY idx_payroll_employee_import_rows_batch (batch_id, row_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_external_bank_files (
  id                   VARCHAR(191) NOT NULL,
  reference            VARCHAR(64)  NOT NULL,
  template_id          VARCHAR(191) NOT NULL,
  file_name            VARCHAR(255) NULL,
  status               VARCHAR(32)  NOT NULL DEFAULT 'VALIDATION_FAILED',
  latest_validation_id VARCHAR(191) NULL,
  created_by_name      VARCHAR(255) NULL,
  created_at           DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ready_by_name        VARCHAR(255) NULL,
  ready_at             DATETIME(3)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payroll_external_bank_files_ref (reference)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_bank_file_validations (
  id               VARCHAR(191)  NOT NULL,
  external_file_id VARCHAR(191)  NULL,
  template_id      VARCHAR(191)  NOT NULL,
  file_name        VARCHAR(255)  NULL,
  checksum_sha256  VARCHAR(64)   NOT NULL,
  row_count        INT           NOT NULL DEFAULT 0,
  error_count      INT           NOT NULL DEFAULT 0,
  total_amount     DECIMAL(24,2) NOT NULL DEFAULT 0,
  errors_json      LONGTEXT      NOT NULL,
  content          LONGTEXT      NOT NULL,
  validated_by_name VARCHAR(255) NULL,
  validated_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_payroll_bank_file_validations_file (external_file_id, validated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
