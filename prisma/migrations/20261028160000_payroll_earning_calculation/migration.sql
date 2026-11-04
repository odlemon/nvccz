SET @method_sql = (SELECT IF(COUNT(*) = 0, 'ALTER TABLE `allowance_types` ADD COLUMN `calculation_method` VARCHAR(24) NOT NULL DEFAULT ''FIXED''', 'SELECT 1') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'allowance_types' AND column_name = 'calculation_method');
PREPARE payroll_stmt FROM @method_sql;
EXECUTE payroll_stmt;
DEALLOCATE PREPARE payroll_stmt;
SET @rate_sql = (SELECT IF(COUNT(*) = 0, 'ALTER TABLE `allowance_types` ADD COLUMN `calculation_rate` DECIMAL(8,4) NULL', 'SELECT 1') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'allowance_types' AND column_name = 'calculation_rate');
PREPARE payroll_stmt FROM @rate_sql;
EXECUTE payroll_stmt;
DEALLOCATE PREPARE payroll_stmt;