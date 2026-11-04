-- Payroll RBAC: non-payroll staff are self-service only.
--
-- Apply directly to the intended MySQL database after confirming the target.
-- This preserves every non-Payroll grant and every row in roles. It removes
-- only `payroll.*` entries from non-administrator roles outside the three
-- designated Payroll/HR roles. Existing Payroll Administrator, Payroll
-- Manager and HR Manager grants remain unchanged. Platform administrators
-- retain their full access through the backend administrator policy.
-- HR Manager receives the report-generation grant required by the Payroll SRD.
--
-- Idempotent: after the first application, a rerun affects zero rows.

START TRANSACTION;

UPDATE `roles` AS hr_role
SET hr_role.`permissions` = JSON_ARRAY_APPEND(
  COALESCE(hr_role.`permissions`, JSON_ARRAY()),
  '$',
  JSON_OBJECT('name', 'payroll.reports.manage', 'value', TRUE)
)
WHERE (UPPER(COALESCE(hr_role.`code`, '')) = 'HR_MGR'
       OR LOWER(TRIM(COALESCE(hr_role.`name`, ''))) IN ('hr manager', 'human resources manager'))
  AND JSON_SEARCH(
    COALESCE(hr_role.`permissions`, JSON_ARRAY()),
    'one', 'payroll.reports.manage', NULL, '$[*].name'
  ) IS NULL;

SELECT ROW_COUNT() AS hr_manager_report_permission_added;

UPDATE `roles` AS r
JOIN (
  SELECT DISTINCT r0.`id`
  FROM `roles` AS r0
  JOIN JSON_TABLE(
    COALESCE(r0.`permissions`, JSON_ARRAY()),
    '$[*]' COLUMNS (
      `permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY
    )
  ) AS payroll_permission
    ON payroll_permission.`permission_name` LIKE 'payroll.%'
  WHERE UPPER(COALESCE(r0.`code`, '')) NOT IN (
      'SYSADMIN', 'SUPER_ADMIN', 'PAYROLL_ADMIN', 'PAYROLL_MGR', 'HR_MGR'
    )
    AND LOWER(COALESCE(r0.`name`, '')) NOT IN (
      'admin', 'administrator', 'system administrator', 'super admin',
      'super administrator', 'payroll administrator', 'payroll manager', 'hr manager'
    )
) AS affected_role ON affected_role.`id` = r.`id`
SET r.`permissions` = COALESCE(
  (
    SELECT JSON_ARRAYAGG(
      JSON_EXTRACT(r.`permissions`, CONCAT('$[', p.`ordinal` - 1, ']'))
    )
    FROM JSON_TABLE(
      COALESCE(r.`permissions`, JSON_ARRAY()),
      '$[*]' COLUMNS (
        `ordinal` FOR ORDINALITY,
        `permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY
      )
    ) AS p
    WHERE p.`permission_name` NOT LIKE 'payroll.%'
  ),
  JSON_ARRAY()
);

SELECT ROW_COUNT() AS role_rows_updated;

-- Verify: this result must be empty.
SELECT hr_role.`name`, hr_role.`code`
FROM `roles` AS hr_role
WHERE (UPPER(COALESCE(hr_role.`code`, '')) = 'HR_MGR'
       OR LOWER(TRIM(COALESCE(hr_role.`name`, ''))) IN ('hr manager', 'human resources manager'))
  AND JSON_SEARCH(
    COALESCE(hr_role.`permissions`, JSON_ARRAY()),
    'one', 'payroll.reports.manage', NULL, '$[*].name'
  ) IS NULL;

-- Verify: this result must be empty. Payroll Manager, Payroll Administrator,
-- HR Manager and platform administrators are intentionally excluded.
SELECT r.`name`, r.`code`
FROM `roles` AS r
JOIN JSON_TABLE(
  COALESCE(r.`permissions`, JSON_ARRAY()),
  '$[*]' COLUMNS (`permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY)
) AS remaining_permission
  ON remaining_permission.`permission_name` LIKE 'payroll.%'
WHERE UPPER(COALESCE(r.`code`, '')) NOT IN (
    'SYSADMIN', 'SUPER_ADMIN', 'PAYROLL_ADMIN', 'PAYROLL_MGR', 'HR_MGR'
  )
  AND LOWER(COALESCE(r.`name`, '')) NOT IN (
    'admin', 'administrator', 'system administrator', 'super admin',
    'super administrator', 'payroll administrator', 'payroll manager', 'hr manager'
  );

COMMIT;
