-- Manual, idempotent SQL sync for additive schema objects required by the
-- currently checked-in Prisma schema. Run directly on nvccz_dev and
-- nvccz_prod with the MySQL CLI; do not run prisma migrate deploy.

DELIMITER $$
DROP PROCEDURE IF EXISTS codex_add_column_if_missing$$
CREATE PROCEDURE codex_add_column_if_missing(IN p_table VARCHAR(64), IN p_column VARCHAR(64), IN p_definition VARCHAR(255))
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND COLUMN_NAME = p_column
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
  END IF;
END$$

DROP PROCEDURE IF EXISTS codex_add_index_if_missing$$
CREATE PROCEDURE codex_add_index_if_missing(IN p_table VARCHAR(64), IN p_index VARCHAR(64), IN p_definition VARCHAR(255))
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND INDEX_NAME = p_index
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD ', p_definition);
    PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
  END IF;
END$$

DROP PROCEDURE IF EXISTS codex_add_fk_if_missing$$
CREATE PROCEDURE codex_add_fk_if_missing(IN p_table VARCHAR(64), IN p_name VARCHAR(64), IN p_definition TEXT)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = p_table
      AND CONSTRAINT_NAME = p_name AND CONSTRAINT_TYPE = 'FOREIGN KEY'
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD CONSTRAINT `', p_name, '` ', p_definition);
    PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
  END IF;
END$$
DELIMITER ;

CREATE TABLE IF NOT EXISTS `fundraising_kyc_invitations` (
  `id` VARCHAR(191) NOT NULL,
  `case_id` VARCHAR(191) NOT NULL,
  `token_hash` VARCHAR(128) NOT NULL,
  `expires_at` DATETIME(3) NOT NULL,
  `revoked_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `fundraising_kyc_invitations_token_hash_key` (`token_hash`),
  INDEX `fundraising_kyc_invitations_case_idx` (`case_id`),
  INDEX `fundraising_kyc_invitations_expires_idx` (`expires_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `fundraising_kyc_external_audit_logs` (
  `id` VARCHAR(191) NOT NULL,
  `case_id` VARCHAR(191) NOT NULL,
  `invitation_id` VARCHAR(191) NOT NULL,
  `action` VARCHAR(128) NOT NULL,
  `object_type` VARCHAR(64) NOT NULL,
  `object_id` VARCHAR(191) NOT NULL,
  `metadata_json` JSON NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `fundraising_kyc_external_audit_case_idx` (`case_id`, `created_at`),
  INDEX `fundraising_kyc_external_audit_invitation_idx` (`invitation_id`, `created_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `fundraising_kyc_liveness_sessions` (
  `id` VARCHAR(191) NOT NULL,
  `case_id` VARCHAR(191) NOT NULL,
  `invitation_id` VARCHAR(191) NOT NULL,
  `challenge` VARCHAR(128) NOT NULL,
  `status` VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  `evidence_ref` VARCHAR(512) NULL,
  `result_metadata` JSON NULL,
  `expires_at` DATETIME(3) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `fundraising_kyc_liveness_case_idx` (`case_id`, `created_at`),
  INDEX `fundraising_kyc_liveness_invitation_idx` (`invitation_id`, `expires_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CALL codex_add_column_if_missing('fundraising_documents', 'external_invitation_id', 'VARCHAR(191) NULL');
CALL codex_add_index_if_missing('fundraising_documents', 'fundraising_documents_external_invitation_idx', 'INDEX `fundraising_documents_external_invitation_idx` (`external_invitation_id`)');
CALL codex_add_column_if_missing('lp_portal_attachments', 'expense_id', 'VARCHAR(191) NULL');

CALL codex_add_fk_if_missing('fundraising_kyc_invitations', 'fundraising_kyc_invitations_case_id_fkey', 'FOREIGN KEY (`case_id`) REFERENCES `fundraising_kyc_cases` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');
CALL codex_add_fk_if_missing('fundraising_kyc_external_audit_logs', 'fundraising_kyc_external_audit_case_fk', 'FOREIGN KEY (`case_id`) REFERENCES `fundraising_kyc_cases` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');
CALL codex_add_fk_if_missing('fundraising_kyc_external_audit_logs', 'fundraising_kyc_external_audit_invitation_fk', 'FOREIGN KEY (`invitation_id`) REFERENCES `fundraising_kyc_invitations` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');
CALL codex_add_fk_if_missing('fundraising_kyc_liveness_sessions', 'fundraising_kyc_liveness_case_fk', 'FOREIGN KEY (`case_id`) REFERENCES `fundraising_kyc_cases` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');
CALL codex_add_fk_if_missing('fundraising_kyc_liveness_sessions', 'fundraising_kyc_liveness_invitation_fk', 'FOREIGN KEY (`invitation_id`) REFERENCES `fundraising_kyc_invitations` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');
CALL codex_add_fk_if_missing('fundraising_documents', 'fundraising_documents_external_invitation_fk', 'FOREIGN KEY (`external_invitation_id`) REFERENCES `fundraising_kyc_invitations` (`id`) ON DELETE SET NULL ON UPDATE CASCADE');

-- Event invitation/open/click and announcement/video fields are already
-- present on environments that have received the earlier manual event SQL.
-- Keep these calls safe for a partially updated database.
CALL codex_add_column_if_missing('event_guests', 'salutation', 'VARCHAR(191) NULL');
CALL codex_add_column_if_missing('event_guests', 'invitationSentAt', 'DATETIME(3) NULL');
CALL codex_add_column_if_missing('event_guests', 'deliveryStatus', 'VARCHAR(191) NOT NULL DEFAULT ''PENDING''');
CALL codex_add_column_if_missing('event_guests', 'deliveryError', 'TEXT NULL');
CALL codex_add_column_if_missing('event_guests', 'openedAt', 'DATETIME(3) NULL');
CALL codex_add_column_if_missing('event_guests', 'lastOpenedAt', 'DATETIME(3) NULL');
CALL codex_add_column_if_missing('event_guests', 'openCount', 'INTEGER NOT NULL DEFAULT 0');
CALL codex_add_column_if_missing('event_guests', 'clickedAt', 'DATETIME(3) NULL');
CALL codex_add_column_if_missing('event_guests', 'lastClickedAt', 'DATETIME(3) NULL');
CALL codex_add_column_if_missing('event_guests', 'clickCount', 'INTEGER NOT NULL DEFAULT 0');
CALL codex_add_column_if_missing('event_guests', 'announcementSentAt', 'DATETIME(3) NULL');
CALL codex_add_column_if_missing('event_guests', 'announcementDeliveryStatus', 'VARCHAR(191) NOT NULL DEFAULT ''PENDING''');
CALL codex_add_column_if_missing('event_guests', 'announcementDeliveryError', 'TEXT NULL');
CALL codex_add_column_if_missing('event_guests', 'anniversaryVideoUrl', 'TEXT NULL');
CALL codex_add_column_if_missing('event_guests', 'videoConsentAt', 'DATETIME(3) NULL');

DROP PROCEDURE IF EXISTS codex_add_column_if_missing;
DROP PROCEDURE IF EXISTS codex_add_index_if_missing;
DROP PROCEDURE IF EXISTS codex_add_fk_if_missing;
