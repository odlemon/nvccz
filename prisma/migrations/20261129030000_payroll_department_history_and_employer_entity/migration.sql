-- Payroll UAT PAY-INT-006 / PAY-INT-008 (2026-11-29). Additive only; re-running is a no-op.
--
-- PAY-INT-006: effective-dated department / cost-centre history for payroll employees.
--   One row per change. source = HR (pulled by the HR sync from users.departmentId / costCentre),
--   PAYROLL (edited in Payroll) or OPENING (the department held when history started).
--   source_timestamp = when the source system recorded the change (HR audit log time).
CREATE TABLE IF NOT EXISTS `payroll_employee_department_history` (
  `id` VARCHAR(191) NOT NULL,
  `employee_id` VARCHAR(191) NOT NULL,
  `department_id` VARCHAR(191) NULL,
  `department_name` VARCHAR(191) NULL,
  `cost_centre` VARCHAR(191) NULL,
  `effective_from` DATE NOT NULL,
  `source` VARCHAR(16) NOT NULL,
  `source_ref` VARCHAR(191) NULL,
  `source_timestamp` DATETIME(3) NULL,
  `created_by` VARCHAR(191) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `payroll_emp_dept_hist_emp_from` (`employee_id`, `effective_from`),
  KEY `payroll_emp_dept_hist_emp` (`employee_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Snapshot of the department / cost centre an employee was paid under, written when the run is
-- processed, so reports and labour allocation of posted runs never follow later HR moves.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'employee_payrolls' AND COLUMN_NAME = 'department_name');
SET @s := IF(@c = 0, 'ALTER TABLE `employee_payrolls` ADD COLUMN `department_name` VARCHAR(191) NULL, ADD COLUMN `cost_centre` VARCHAR(191) NULL, ADD COLUMN `department_effective_from` DATE NULL', 'SELECT 1');
PREPARE payroll_stmt FROM @s; EXECUTE payroll_stmt; DEALLOCATE PREPARE payroll_stmt;

-- Backfill: rows of runs already processed keep the department the employee held when this
-- migration ran (the department they were posted under; no HR moves were dated before it).
UPDATE `employee_payrolls` ep
  JOIN `employees` e ON e.id = ep.employeeId
  LEFT JOIN `users` u ON u.id = e.userId
  LEFT JOIN `departments` d ON d.id = u.departmentId
   SET ep.department_name = COALESCE(d.name, e.department_code), ep.cost_centre = u.cost_centre
 WHERE ep.department_name IS NULL;

-- PAY-INT-008: the legal employer (accounting entity) a pay group pays for. NULL = the default
-- entity. Runs inherit it through their calendar period's pay group; payroll journals are tagged
-- with it, and users restricted in accounting_entity_access see only their entities' runs.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payroll_pay_groups' AND COLUMN_NAME = 'forecast_entity_id');
SET @s := IF(@c = 0, 'ALTER TABLE `payroll_pay_groups` ADD COLUMN `forecast_entity_id` VARCHAR(191) NULL, ADD INDEX `payroll_pay_groups_entity_idx` (`forecast_entity_id`)', 'SELECT 1');
PREPARE payroll_stmt FROM @s; EXECUTE payroll_stmt; DEALLOCATE PREPARE payroll_stmt;
