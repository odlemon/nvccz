SET @allowance_sql = (SELECT IF(COUNT(*) = 0, 'ALTER TABLE `allowance_types` ADD COLUMN `gl_account_id` VARCHAR(191) NULL', 'SELECT 1') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'allowance_types' AND column_name = 'gl_account_id');
PREPARE payroll_stmt FROM @allowance_sql;
EXECUTE payroll_stmt;
DEALLOCATE PREPARE payroll_stmt;
SET @deduction_sql = (SELECT IF(COUNT(*) = 0, 'ALTER TABLE `deduction_types` ADD COLUMN `gl_account_id` VARCHAR(191) NULL', 'SELECT 1') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'deduction_types' AND column_name = 'gl_account_id');
PREPARE payroll_stmt FROM @deduction_sql;
EXECUTE payroll_stmt;
DEALLOCATE PREPARE payroll_stmt;