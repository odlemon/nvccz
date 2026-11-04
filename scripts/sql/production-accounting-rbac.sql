-- Manual, idempotent Accounting role grants for production preparation.
-- Reviewed only; this file has NOT been run against production.
-- Requires MySQL 8.0+ and permissions to insert/update `roles` and create a temporary routine.
-- It creates missing standard roles and updates only the Accounting permission keys below.
-- All unrelated permission entries and every non-array/portal policy are preserved.

INSERT INTO `roles` (`id`, `name`, `description`, `permissions`, `createdAt`, `updatedAt`, `code`, `level`, `department`)
SELECT CONCAT('rbac_', REPLACE(UUID(), '-', '')), wanted.`name`, wanted.`description`, JSON_ARRAY(), NOW(3), NOW(3), wanted.`code`, 1, wanted.`department`
FROM (
  SELECT 'admin' AS `name`, 'ADMIN' AS `code`, 'Platform administrator' AS `description`, 'Administration' AS `department`
  UNION ALL SELECT 'System Administrator', 'SYSADMIN', 'Platform administrator', 'IT'
  UNION ALL SELECT 'Super Admin', 'SUPER_ADMIN', 'Platform super administrator', 'Administration'
  UNION ALL SELECT 'Chief Financial Officer', 'CFO', 'Chief financial officer', 'Finance'
  UNION ALL SELECT 'Finance Manager', 'FIN_MGR', 'Finance manager', 'Finance'
  UNION ALL SELECT 'Accountant', 'ACCOUNTANT', 'Accountant', 'Finance'
  UNION ALL SELECT 'Finance Officer', 'FIN_OFF', 'Finance officer', 'Finance'
  UNION ALL SELECT 'Finance Assistant', 'FIN_ASST', 'Finance assistant', 'Finance'
  UNION ALL SELECT 'Internal Auditor', 'INT_AUDITOR', 'Internal auditor', 'Finance'
  UNION ALL SELECT 'External Auditor', 'EXT_AUDITOR', 'External auditor', 'Finance'
  UNION ALL SELECT 'CEO', 'CEO', 'Chief executive officer', 'Investments'
  UNION ALL SELECT 'Payroll Manager', 'PAYROLL_MGR', 'Payroll manager', 'Human Resources'
  UNION ALL SELECT 'Procurement Manager', 'PROC_MGR', 'Procurement manager', 'Procurement'
  UNION ALL SELECT 'Operations Manager', 'OPS_MGR', 'Operations manager', 'Operations'
  UNION ALL SELECT 'Operations Officer', 'OPS_OFF', 'Operations officer', 'Operations'
  UNION ALL SELECT 'Marketing Officer', 'MKT_OFF', 'Marketing officer', 'Marketing'
  UNION ALL SELECT 'Staff', 'STAFF', 'General staff member', 'General'
) AS wanted
WHERE NOT EXISTS (
  SELECT 1 FROM `roles` existing
  WHERE LOWER(existing.`name`) = LOWER(wanted.`name`)
     OR UPPER(COALESCE(existing.`code`, '')) = UPPER(wanted.`code`)
);

DROP PROCEDURE IF EXISTS `apply_nvccz_accounting_rbac_v1`;
DELIMITER $$
CREATE PROCEDURE `apply_nvccz_accounting_rbac_v1`()
BEGIN
  DECLARE finished INT DEFAULT 0;
  DECLARE role_id_value VARCHAR(191);
  DECLARE role_name_value VARCHAR(191);
  DECLARE role_code_value VARCHAR(64);
  DECLARE role_department_value VARCHAR(128);
  DECLARE role_description_value VARCHAR(191);
  DECLARE existing_permissions JSON;
  DECLARE preserved_permissions JSON;
  DECLARE desired_permissions JSON;
  DECLARE permission_item JSON;
  DECLARE permission_name VARCHAR(191);
  DECLARE role_name_key VARCHAR(191);
  DECLARE role_code_key VARCHAR(64);
  DECLARE department_key VARCHAR(128);
  DECLARE index_value INT DEFAULT 0;
  DECLARE desired_index INT DEFAULT 0;
  DECLARE managed_keys TEXT DEFAULT 'view_accounting,manage_accounting,view_ledger,manage_ledger,view_financial_reports,manage_financial_reports,bank_reconciliation,accounting.period_lock.view,accounting.period_lock.manage,accounting.period_lock.audit_view,accounting.period_lock.override,accounting.treasury.manage,accounting.treasury.approve,accounting.access.manage,accounting.timesheets.view,accounting.timesheets.manage';
  DECLARE role_cursor CURSOR FOR
    SELECT `id`, `name`, COALESCE(`code`, ''), COALESCE(`department`, ''), COALESCE(`description`, ''), `permissions`
    FROM `roles` ORDER BY `name`;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET finished = 1;

  OPEN role_cursor;
  role_loop: LOOP
    FETCH role_cursor INTO role_id_value, role_name_value, role_code_value, role_department_value, role_description_value, existing_permissions;
    IF finished = 1 THEN LEAVE role_loop; END IF;

    -- Keep custom roles and object-shaped portal policies exactly as configured.
    IF JSON_TYPE(existing_permissions) = 'ARRAY' AND LOWER(role_description_value) NOT LIKE 'custom performance role%' THEN
      SET role_name_key = UPPER(REPLACE(TRIM(role_name_value), ' ', '_'));
      SET role_code_key = UPPER(TRIM(role_code_value));
      SET department_key = UPPER(TRIM(role_department_value));

      IF role_name_key IN ('ADMIN', 'ADMINISTRATOR', 'SYSTEM_ADMINISTRATOR', 'SYSADMIN', 'SUPER_ADMIN', 'SUPERADMIN')
         OR role_code_key IN ('ADMIN', 'ADMINISTRATOR', 'SYSTEM_ADMIN', 'SYSTEM_ADMINISTRATOR', 'SYSADMIN', 'SUPER_ADMIN', 'SUPERADMIN') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','manage_accounting','view_ledger','manage_ledger','view_financial_reports','manage_financial_reports','bank_reconciliation','accounting.period_lock.view','accounting.period_lock.manage','accounting.period_lock.audit_view','accounting.period_lock.override','accounting.treasury.manage','accounting.treasury.approve','accounting.access.manage','accounting.timesheets.view','accounting.timesheets.manage');
      ELSEIF role_name_key IN ('CFO', 'CHIEF_FINANCIAL_OFFICER') OR role_code_key = 'CFO' THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','manage_accounting','view_ledger','manage_ledger','view_financial_reports','manage_financial_reports','bank_reconciliation','accounting.period_lock.view','accounting.period_lock.manage','accounting.period_lock.audit_view','accounting.period_lock.override','accounting.treasury.manage','accounting.treasury.approve','accounting.timesheets.view','accounting.timesheets.manage');
      ELSEIF role_name_key = 'CEO' OR role_code_key = 'CEO' THEN
        -- The task explicitly overrides the default Accounting guide row: CEO has full Accounting access.
        SET desired_permissions = JSON_ARRAY('view_accounting','manage_accounting','view_ledger','manage_ledger','view_financial_reports','manage_financial_reports','bank_reconciliation','accounting.period_lock.view','accounting.period_lock.manage','accounting.period_lock.audit_view','accounting.period_lock.override','accounting.treasury.manage','accounting.treasury.approve','accounting.access.manage','accounting.timesheets.view','accounting.timesheets.manage');
      ELSEIF role_name_key IN ('FINANCE_MANAGER', 'FIN_MGR') OR role_code_key IN ('FINANCE_MANAGER', 'FIN_MGR') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','manage_accounting','view_ledger','manage_ledger','view_financial_reports','manage_financial_reports','bank_reconciliation','accounting.period_lock.view','accounting.period_lock.manage','accounting.period_lock.audit_view','accounting.treasury.manage','accounting.treasury.approve','accounting.timesheets.view','accounting.timesheets.manage');
      ELSEIF role_name_key IN ('ACCOUNTANT', 'FINANCE_OFFICER', 'FIN_OFF') OR role_code_key IN ('ACCOUNTANT', 'FINANCE_OFFICER', 'FIN_OFF') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','manage_accounting','view_ledger','view_financial_reports','bank_reconciliation','accounting.period_lock.view','accounting.treasury.manage','accounting.timesheets.view');
      ELSEIF role_name_key IN ('FINANCE_ASSISTANT', 'FIN_ASST') OR role_code_key IN ('FINANCE_ASSISTANT', 'FIN_ASST') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','manage_accounting','view_ledger','accounting.timesheets.view');
      ELSEIF role_name_key IN ('INTERNAL_AUDITOR', 'INT_AUDITOR') OR role_code_key IN ('INTERNAL_AUDITOR', 'INT_AUDITOR') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','view_ledger','view_financial_reports','accounting.period_lock.view','accounting.period_lock.audit_view','accounting.timesheets.view');
      ELSEIF role_name_key IN ('EXTERNAL_AUDITOR', 'EXT_AUDITOR') OR role_code_key IN ('EXTERNAL_AUDITOR', 'EXT_AUDITOR') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','view_ledger','view_financial_reports','accounting.period_lock.view','accounting.period_lock.audit_view');
      ELSEIF role_name_key IN ('PAYROLL_MANAGER', 'PAYROLL_MGR', 'PAYROLL_ADMIN') OR role_code_key IN ('PAYROLL_MANAGER', 'PAYROLL_MGR', 'PAYROLL_ADMIN') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','view_ledger','accounting.timesheets.view','accounting.timesheets.manage');
      ELSEIF role_name_key IN ('FINANCE_MEMBER', 'FIN_MEM') OR role_code_key IN ('FINANCE_MEMBER', 'FIN_MEM') THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','view_ledger');
      ELSEIF role_name_key = 'CIO' OR role_code_key = 'CIO' THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','view_financial_reports');
      ELSEIF role_name_key IN ('FP&A_VERSION_LOCK_AUTHORITY', 'FP_A_VERSION_LOCK_AUTHORITY', 'FORECAST_LOCK') OR role_code_key = 'FORECAST_LOCK' THEN
        SET desired_permissions = JSON_ARRAY('view_accounting','view_financial_reports','accounting.period_lock.view');
      ELSEIF role_name_key IN ('MKT_OFF', 'MARKETING_OFFICER', 'APPLICANT', 'INVESTEE', 'LIMITED_PARTNER', 'LP_VIEWER', 'LP_INSTITUTIONAL_MANAGER', 'BOARD_CHAIR', 'BOARD_CHAIRMAN', 'BOARD_MEMBER')
         OR role_code_key IN ('MKT_OFF', 'MARKETING_OFFICER', 'APPLICANT', 'INVESTEE', 'LIMITED_PARTNER', 'LP_VIEWER', 'LP_INSTITUTIONAL_MANAGER', 'BOARD_CHAIR', 'BOARD_CHAIRMAN', 'BOARD_MEMBER') THEN
        SET desired_permissions = JSON_ARRAY();
      ELSEIF department_key = 'FINANCE' THEN
        SET desired_permissions = JSON_ARRAY();
      ELSEIF role_code_key LIKE '%_MGR' OR role_code_key LIKE '%_MANAGER' OR role_name_key LIKE '%MANAGER%' THEN
        SET desired_permissions = JSON_ARRAY('accounting.timesheets.view','accounting.timesheets.manage');
      ELSE
        SET desired_permissions = JSON_ARRAY('accounting.timesheets.view');
      END IF;

      SET preserved_permissions = JSON_ARRAY();
      SET index_value = 0;
      WHILE index_value < JSON_LENGTH(existing_permissions) DO
        SET permission_item = JSON_EXTRACT(existing_permissions, CONCAT('$[', index_value, ']'));
        SET permission_name = JSON_UNQUOTE(JSON_EXTRACT(permission_item, '$.name'));
        IF permission_name IS NULL OR FIND_IN_SET(permission_name, managed_keys) = 0 THEN
          SET preserved_permissions = JSON_ARRAY_APPEND(preserved_permissions, '$', permission_item);
        END IF;
        SET index_value = index_value + 1;
      END WHILE;

      SET desired_index = 0;
      WHILE desired_index < JSON_LENGTH(desired_permissions) DO
        SET permission_name = JSON_UNQUOTE(JSON_EXTRACT(desired_permissions, CONCAT('$[', desired_index, ']')));
        SET preserved_permissions = JSON_ARRAY_APPEND(preserved_permissions, '$', JSON_OBJECT('name', permission_name, 'value', TRUE));
        SET desired_index = desired_index + 1;
      END WHILE;

      UPDATE `roles` SET `permissions` = preserved_permissions, `updatedAt` = NOW(3) WHERE `id` = role_id_value;
    END IF;
  END LOOP;
  CLOSE role_cursor;
END$$
DELIMITER ;

CALL `apply_nvccz_accounting_rbac_v1`();
DROP PROCEDURE `apply_nvccz_accounting_rbac_v1`;

-- Verification: this should show expected Accounting grants by role. Portal/custom roles are intentionally unchanged.
SELECT `name`, `code`, JSON_LENGTH(`permissions`) AS permission_count,
       JSON_SEARCH(`permissions`, 'one', 'accounting.access.manage', NULL, '$[*].name') IS NOT NULL AS can_manage_accounting_access
FROM `roles`
WHERE JSON_TYPE(`permissions`) = 'ARRAY'
ORDER BY `name`;
