-- Portfolio module additions: document requests/storage and capital-call approval.
-- Run this file directly with the MySQL client against the selected local database.
-- It is idempotent and does not change existing capital-call rows.

SELECT DATABASE() AS selected_database;

DELIMITER $$
DROP PROCEDURE IF EXISTS portfolio_module_preflight_20261104$$
CREATE PROCEDURE portfolio_module_preflight_20261104()
BEGIN
  DECLARE table_count INT DEFAULT 0;
  SELECT COUNT(*) INTO table_count
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('capital_calls', 'portfolio_companies', 'users');
  IF DATABASE() IS NULL OR table_count <> 3 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Select the populated NVCCZ local database before applying this Portfolio migration.';
  END IF;
END$$
CALL portfolio_module_preflight_20261104()$$
DROP PROCEDURE portfolio_module_preflight_20261104$$
DELIMITER ;

CREATE TABLE IF NOT EXISTS `portfolio_company_documents` (
  `id` VARCHAR(191) NOT NULL,
  `portfolio_company_id` VARCHAR(191) NOT NULL,
  `folder` VARCHAR(191) NOT NULL,
  `name` VARCHAR(512) NOT NULL,
  `original_name` VARCHAR(512) NOT NULL,
  `mime_type` VARCHAR(191) NOT NULL,
  `size` INTEGER NOT NULL,
  `storage_path` VARCHAR(1024) NOT NULL,
  `url` VARCHAR(2048) NOT NULL,
  `uploaded_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `portfolio_company_documents_company_folder_created_idx` (`portfolio_company_id`, `folder`, `created_at`),
  INDEX `portfolio_company_documents_uploaded_by_idx` (`uploaded_by_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `portfolio_company_document_requests` (
  `id` VARCHAR(191) NOT NULL,
  `portfolio_company_id` VARCHAR(191) NOT NULL,
  `title` VARCHAR(512) NOT NULL,
  `folder` VARCHAR(191) NOT NULL,
  `due_date` DATETIME(3) NULL,
  `status` VARCHAR(32) NOT NULL DEFAULT 'OPEN',
  `requested_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `completed_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  INDEX `portfolio_company_document_requests_company_status_created_idx` (`portfolio_company_id`, `status`, `created_at`),
  INDEX `portfolio_company_document_requests_requested_by_idx` (`requested_by_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

DELIMITER $$
DROP PROCEDURE IF EXISTS portfolio_module_constraints_20261104$$
CREATE PROCEDURE portfolio_module_constraints_20261104()
BEGIN
  DECLARE item_count INT DEFAULT 0;
  DECLARE orphan_count INT DEFAULT 0;

  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'purpose') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `purpose` VARCHAR(512) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'submitted_at') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `submitted_at` DATETIME(3) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'submitted_by_id') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `submitted_by_id` VARCHAR(191) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'approved_at') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `approved_at` DATETIME(3) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'approved_by_id') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `approved_by_id` VARCHAR(191) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'rejected_at') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `rejected_at` DATETIME(3) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'rejected_by_id') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `rejected_by_id` VARCHAR(191) NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'capital_calls' AND COLUMN_NAME = 'rejection_reason') THEN
    ALTER TABLE `capital_calls` ADD COLUMN `rejection_reason` TEXT NULL;
  END IF;
  ALTER TABLE `capital_calls` ALTER COLUMN `status` SET DEFAULT 'DRAFT';

  SELECT COUNT(*) INTO item_count FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_documents' AND INDEX_NAME = 'portfolio_company_documents_company_folder_created_idx';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_documents` ADD INDEX `portfolio_company_documents_company_folder_created_idx` (`portfolio_company_id`, `folder`, `created_at`);
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_documents' AND INDEX_NAME = 'portfolio_company_documents_uploaded_by_idx';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_documents` ADD INDEX `portfolio_company_documents_uploaded_by_idx` (`uploaded_by_id`);
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_document_requests' AND INDEX_NAME = 'portfolio_company_document_requests_company_status_created_idx';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_document_requests` ADD INDEX `portfolio_company_document_requests_company_status_created_idx` (`portfolio_company_id`, `status`, `created_at`);
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_document_requests' AND INDEX_NAME = 'portfolio_company_document_requests_requested_by_idx';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_document_requests` ADD INDEX `portfolio_company_document_requests_requested_by_idx` (`requested_by_id`);
  END IF;

  SELECT COUNT(*) INTO orphan_count FROM `portfolio_company_documents` d
    LEFT JOIN `portfolio_companies` c ON c.id = d.portfolio_company_id WHERE c.id IS NULL;
  IF orphan_count > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Orphaned portfolio company document rows prevent adding the company foreign key.';
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_documents' AND CONSTRAINT_NAME = 'portfolio_company_documents_company_fk';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_documents` ADD CONSTRAINT `portfolio_company_documents_company_fk`
      FOREIGN KEY (`portfolio_company_id`) REFERENCES `portfolio_companies` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  SELECT COUNT(*) INTO orphan_count FROM `portfolio_company_documents` d
    LEFT JOIN `users` u ON u.id = d.uploaded_by_id WHERE u.id IS NULL;
  IF orphan_count > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Orphaned portfolio company document uploader rows prevent adding the user foreign key.';
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_documents' AND CONSTRAINT_NAME = 'portfolio_company_documents_uploader_fk';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_documents` ADD CONSTRAINT `portfolio_company_documents_uploader_fk`
      FOREIGN KEY (`uploaded_by_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  SELECT COUNT(*) INTO orphan_count FROM `portfolio_company_document_requests` r
    LEFT JOIN `portfolio_companies` c ON c.id = r.portfolio_company_id WHERE c.id IS NULL;
  IF orphan_count > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Orphaned portfolio company document requests prevent adding the company foreign key.';
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_document_requests' AND CONSTRAINT_NAME = 'portfolio_company_document_requests_company_fk';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_document_requests` ADD CONSTRAINT `portfolio_company_document_requests_company_fk`
      FOREIGN KEY (`portfolio_company_id`) REFERENCES `portfolio_companies` (`id`) ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  SELECT COUNT(*) INTO orphan_count FROM `portfolio_company_document_requests` r
    LEFT JOIN `users` u ON u.id = r.requested_by_id WHERE u.id IS NULL;
  IF orphan_count > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Orphaned portfolio company document requests prevent adding the requester foreign key.';
  END IF;
  SELECT COUNT(*) INTO item_count FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'portfolio_company_document_requests' AND CONSTRAINT_NAME = 'portfolio_company_document_requests_requester_fk';
  IF item_count = 0 THEN
    ALTER TABLE `portfolio_company_document_requests` ADD CONSTRAINT `portfolio_company_document_requests_requester_fk`
      FOREIGN KEY (`requested_by_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END$$
CALL portfolio_module_constraints_20261104()$$
DROP PROCEDURE portfolio_module_constraints_20261104$$
DELIMITER ;

SELECT DATABASE() AS migrated_database;
SELECT TABLE_NAME FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('portfolio_company_documents', 'portfolio_company_document_requests');
