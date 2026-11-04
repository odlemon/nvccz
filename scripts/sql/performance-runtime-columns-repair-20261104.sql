-- Add only the missing columns/index from run-performance-sweep-migration.ts.
-- Additive and idempotent. Applies directly to the selected MySQL database.
DELIMITER //
DROP PROCEDURE IF EXISTS `codex_add_column_if_missing`//
CREATE PROCEDURE `codex_add_column_if_missing`(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition VARCHAR(255)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND COLUMN_NAME = p_column
  ) THEN
    SET @codex_ddl = CONCAT('ALTER TABLE `', REPLACE(p_table, '`', '``'), '` ADD COLUMN ', p_definition);
    PREPARE codex_stmt FROM @codex_ddl;
    EXECUTE codex_stmt;
    DEALLOCATE PREPARE codex_stmt;
  END IF;
END//

DROP PROCEDURE IF EXISTS `codex_add_index_if_missing`//
CREATE PROCEDURE `codex_add_index_if_missing`(
  IN p_table VARCHAR(64),
  IN p_index VARCHAR(64),
  IN p_definition VARCHAR(255)
)
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND INDEX_NAME = p_index
  ) THEN
    SET @codex_ddl = CONCAT('CREATE INDEX `', REPLACE(p_index, '`', '``'), '` ON `', REPLACE(p_table, '`', '``'), '` ', p_definition);
    PREPARE codex_stmt FROM @codex_ddl;
    EXECUTE codex_stmt;
    DEALLOCATE PREPARE codex_stmt;
  END IF;
END//

CALL `codex_add_column_if_missing`('performance_alerts', 'rule_id', '`rule_id` VARCHAR(191) NULL')//
CALL `codex_add_column_if_missing`('performance_alerts', 'dedupe_key', '`dedupe_key` VARCHAR(191) NULL')//
CALL `codex_add_column_if_missing`('performance_alerts', 'sla_due_at', '`sla_due_at` DATETIME(3) NULL')//
CALL `codex_add_column_if_missing`('performance_goal_progress_events', 'journal_status', '`journal_status` VARCHAR(16) NULL')//
CALL `codex_add_column_if_missing`('performance_goal_progress_events', 'journal_note', '`journal_note` VARCHAR(500) NULL')//
CALL `codex_add_column_if_missing`('performance_goal_progress_events', 'journal_attempts', '`journal_attempts` INT NOT NULL DEFAULT 0')//
CALL `codex_add_column_if_missing`('performance_goal_progress_events', 'journal_attempted_at', '`journal_attempted_at` DATETIME(3) NULL')//
CALL `codex_add_column_if_missing`('performance_goal_progress_events', 'journal_amount', '`journal_amount` DECIMAL(15,2) NULL')//
CALL `codex_add_index_if_missing`('performance_goal_progress_events', 'performance_goal_progress_events_journal_status_idx', '(`journal_status`)')//

DROP PROCEDURE `codex_add_column_if_missing`//
DROP PROCEDURE `codex_add_index_if_missing`//
DELIMITER ;
