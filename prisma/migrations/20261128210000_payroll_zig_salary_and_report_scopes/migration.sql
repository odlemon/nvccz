-- Payroll UAT regression fixes (2026-11-28). Additive only.
--
-- PAY-SAL-009 / PAY-FX-002: an employee's basic salary may be held in ZiG.
--   employees.salary_currency: NULL or 'USD' = basic is a USD amount (existing behaviour);
--   'ZIG' = basic is a ZiG amount, paid in full on the ZiG leg and converted to USD for
--   reporting at the run's locked rate.
-- MySQL 8 has no ADD COLUMN IF NOT EXISTS, so the column is added through a guarded
-- prepared statement; re-running the file is a no-op.
SET @payroll_has_salary_currency := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'employees' AND COLUMN_NAME = 'salary_currency'
);
SET @payroll_add_salary_currency := IF(@payroll_has_salary_currency = 0,
  'ALTER TABLE `employees` ADD COLUMN `salary_currency` VARCHAR(3) NULL',
  'SELECT 1');
PREPARE payroll_stmt FROM @payroll_add_salary_currency;
EXECUTE payroll_stmt;
DEALLOCATE PREPARE payroll_stmt;

-- PAY-RPT-007: department scoping for Payroll reports. A user with rows here sees only
-- those departments' rows in generated Payroll reports. Payroll Managers without rows
-- are scoped to their own department by PayrollReportService.
CREATE TABLE IF NOT EXISTS `payroll_report_department_scopes` (
  `id` VARCHAR(191) NOT NULL,
  `user_id` VARCHAR(191) NOT NULL,
  `department_name` VARCHAR(191) NOT NULL,
  `created_by` VARCHAR(191) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `payroll_report_department_scopes_user_dept` (`user_id`, `department_name`),
  KEY `payroll_report_department_scopes_user` (`user_id`)
);
