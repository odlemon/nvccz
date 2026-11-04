-- Manual, additive RBAC schema alignment for NVCCZ dev/prod.
-- Run separately against nvccz_dev and nvccz_prod with the mysql CLI.
-- Intentionally does not alter user role assignments or existing role grants.

DELIMITER $$
DROP PROCEDURE IF EXISTS add_column_if_missing$$
CREATE PROCEDURE add_column_if_missing(IN p_table VARCHAR(64), IN p_column VARCHAR(64), IN p_definition VARCHAR(255))
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND COLUMN_NAME = p_column
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END$$

DROP PROCEDURE IF EXISTS add_index_if_missing$$
CREATE PROCEDURE add_index_if_missing(IN p_table VARCHAR(64), IN p_index VARCHAR(64), IN p_definition VARCHAR(255))
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND INDEX_NAME = p_index
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END$$

DROP PROCEDURE IF EXISTS add_foreign_key_if_missing$$
CREATE PROCEDURE add_foreign_key_if_missing(IN p_table VARCHAR(64), IN p_constraint VARCHAR(64), IN p_definition TEXT)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = p_table
      AND CONSTRAINT_NAME = p_constraint AND CONSTRAINT_TYPE = 'FOREIGN KEY'
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD CONSTRAINT `', p_constraint, '` ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END$$
DELIMITER ;

CALL add_column_if_missing('roles', 'code', 'VARCHAR(64) NULL');
CALL add_column_if_missing('roles', 'level', 'INTEGER NULL');
CALL add_column_if_missing('roles', 'department', 'VARCHAR(128) NULL');

CREATE TABLE IF NOT EXISTS `portfolio_access_roles` (
  `id` VARCHAR(191) NOT NULL,
  `name` VARCHAR(191) NOT NULL,
  `description` VARCHAR(191) NULL,
  `global_role_id` VARCHAR(191) NULL,
  `active_version_id` VARCHAR(191) NULL,
  `draft_version_id` VARCHAR(191) NULL,
  `revision` INTEGER NOT NULL DEFAULT 0,
  `status` VARCHAR(191) NOT NULL DEFAULT 'enabled',
  `created_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `portfolio_access_roles_name_key` (`name`),
  UNIQUE INDEX `portfolio_access_roles_global_role_id_key` (`global_role_id`),
  UNIQUE INDEX `portfolio_access_roles_active_version_id_key` (`active_version_id`),
  UNIQUE INDEX `portfolio_access_roles_draft_version_id_key` (`draft_version_id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `portfolio_policy_versions` (
  `id` VARCHAR(191) NOT NULL,
  `subject_id` VARCHAR(191) NOT NULL,
  `version` INTEGER NOT NULL,
  `catalogue_version` VARCHAR(191) NOT NULL,
  `permissions` JSON NOT NULL,
  `state` VARCHAR(191) NOT NULL DEFAULT 'draft',
  `created_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `portfolio_policy_versions_subject_id_version_key` (`subject_id`, `version`),
  INDEX `portfolio_policy_versions_subject_id_state_idx` (`subject_id`, `state`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `portfolio_role_assignments` (
  `id` VARCHAR(191) NOT NULL,
  `user_id` VARCHAR(191) NOT NULL,
  `subject_id` VARCHAR(191) NOT NULL,
  `previous_role_id` VARCHAR(191) NULL,
  `previous_role_code` VARCHAR(64) NULL,
  `revision` INTEGER NOT NULL DEFAULT 0,
  `assigned_by_id` VARCHAR(191) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `portfolio_role_assignments_user_id_key` (`user_id`),
  INDEX `portfolio_role_assignments_subject_id_idx` (`subject_id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CALL add_column_if_missing('portfolio_role_assignments', 'previous_role_id', 'VARCHAR(191) NULL');
CALL add_column_if_missing('portfolio_role_assignments', 'previous_role_code', 'VARCHAR(64) NULL');

CALL add_foreign_key_if_missing('portfolio_access_roles', 'portfolio_access_roles_global_role_id_fkey', 'FOREIGN KEY (`global_role_id`) REFERENCES `roles` (`id`) ON DELETE SET NULL ON UPDATE NO ACTION');
CALL add_foreign_key_if_missing('portfolio_access_roles', 'portfolio_access_roles_active_version_id_fkey', 'FOREIGN KEY (`active_version_id`) REFERENCES `portfolio_policy_versions` (`id`) ON DELETE SET NULL ON UPDATE NO ACTION');
CALL add_foreign_key_if_missing('portfolio_access_roles', 'portfolio_access_roles_draft_version_id_fkey', 'FOREIGN KEY (`draft_version_id`) REFERENCES `portfolio_policy_versions` (`id`) ON DELETE SET NULL ON UPDATE NO ACTION');
CALL add_foreign_key_if_missing('portfolio_policy_versions', 'portfolio_policy_versions_subject_id_fkey', 'FOREIGN KEY (`subject_id`) REFERENCES `portfolio_access_roles` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION');
CALL add_foreign_key_if_missing('portfolio_role_assignments', 'portfolio_role_assignments_user_id_fkey', 'FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');
CALL add_foreign_key_if_missing('portfolio_role_assignments', 'portfolio_role_assignments_subject_id_fkey', 'FOREIGN KEY (`subject_id`) REFERENCES `portfolio_access_roles` (`id`) ON DELETE CASCADE ON UPDATE CASCADE');

-- Preserve a role code already used by its members. The remaining role codes
-- can be added later by role administration without blocking this migration.
UPDATE `roles` AS r
JOIN (
  SELECT `roleId`, MIN(`roleCode`) AS `role_code`
  FROM `users`
  WHERE `roleId` IS NOT NULL AND `roleCode` IS NOT NULL AND TRIM(`roleCode`) <> ''
  GROUP BY `roleId`
  HAVING COUNT(DISTINCT `roleCode`) = 1
) AS member_codes ON member_codes.`roleId` = r.`id`
SET r.`code` = member_codes.`role_code`
WHERE r.`code` IS NULL;

CALL add_index_if_missing('roles', 'roles_code_key', 'UNIQUE INDEX `roles_code_key` (`code`)');

DROP PROCEDURE IF EXISTS add_column_if_missing;
DROP PROCEDURE IF EXISTS add_index_if_missing;
DROP PROCEDURE IF EXISTS add_foreign_key_if_missing;
