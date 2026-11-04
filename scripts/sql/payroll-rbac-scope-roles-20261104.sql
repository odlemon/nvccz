-- Payroll RBAC: enforce the SRD duties for the three business roles.
--
-- Apply directly to the intended MySQL database after confirming the target.
-- Keeps every non-Payroll role permission intact, replaces only payroll.* grants
-- for PAYROLL_ADMIN, PAYROLL_MGR and HR_MGR, and is safe to rerun.
-- Platform administrators keep full effective access through backend policy.

START TRANSACTION;

UPDATE `roles` AS r
SET r.`permissions` = JSON_MERGE_PRESERVE(
  COALESCE((
    SELECT JSON_ARRAYAGG(JSON_EXTRACT(r.`permissions`, CONCAT('$[', p.`ordinal` - 1, ']')))
    FROM JSON_TABLE(
      COALESCE(r.`permissions`, JSON_ARRAY()),
      '$[*]' COLUMNS (
        `ordinal` FOR ORDINALITY,
        `permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY
      )
    ) AS p
    WHERE p.`permission_name` NOT LIKE 'payroll.%'
  ), JSON_ARRAY()),
  JSON_ARRAY(
    JSON_OBJECT('name', 'payroll.dashboard.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.employees.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.employees.manage', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.runs.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.runs.manage', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.runs.release', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.tax.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.tax.manage', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.reports.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.reports.manage', 'value', TRUE)
  )
)
WHERE UPPER(COALESCE(r.`code`, '')) = 'PAYROLL_ADMIN'
   OR LOWER(TRIM(COALESCE(r.`name`, ''))) IN ('payroll administrator', 'payroll admin');

UPDATE `roles` AS r
SET r.`permissions` = JSON_MERGE_PRESERVE(
  COALESCE((
    SELECT JSON_ARRAYAGG(JSON_EXTRACT(r.`permissions`, CONCAT('$[', p.`ordinal` - 1, ']')))
    FROM JSON_TABLE(
      COALESCE(r.`permissions`, JSON_ARRAY()),
      '$[*]' COLUMNS (
        `ordinal` FOR ORDINALITY,
        `permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY
      )
    ) AS p
    WHERE p.`permission_name` NOT LIKE 'payroll.%'
  ), JSON_ARRAY()),
  JSON_ARRAY(
    JSON_OBJECT('name', 'payroll.dashboard.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.employees.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.runs.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.runs.manage', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.components.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.components.manage', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.calendar.view', 'value', TRUE)
  )
)
WHERE UPPER(COALESCE(r.`code`, '')) = 'PAYROLL_MGR'
   OR LOWER(TRIM(COALESCE(r.`name`, ''))) = 'payroll manager';

UPDATE `roles` AS r
SET r.`permissions` = JSON_MERGE_PRESERVE(
  COALESCE((
    SELECT JSON_ARRAYAGG(JSON_EXTRACT(r.`permissions`, CONCAT('$[', p.`ordinal` - 1, ']')))
    FROM JSON_TABLE(
      COALESCE(r.`permissions`, JSON_ARRAY()),
      '$[*]' COLUMNS (
        `ordinal` FOR ORDINALITY,
        `permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY
      )
    ) AS p
    WHERE p.`permission_name` NOT LIKE 'payroll.%'
  ), JSON_ARRAY()),
  JSON_ARRAY(
    JSON_OBJECT('name', 'payroll.dashboard.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.reports.view', 'value', TRUE),
    JSON_OBJECT('name', 'payroll.reports.manage', 'value', TRUE)
  )
)
WHERE UPPER(COALESCE(r.`code`, '')) = 'HR_MGR'
   OR LOWER(TRIM(COALESCE(r.`name`, ''))) IN ('hr manager', 'human resources manager');

-- Verify effective stored Payroll grants for the three business roles.
SELECT r.`name`, r.`code`, p.`permission_name`, p.`permission_value`
FROM `roles` AS r
JOIN JSON_TABLE(
  COALESCE(r.`permissions`, JSON_ARRAY()),
  '$[*]' COLUMNS (
    `permission_name` VARCHAR(200) PATH '$.name' NULL ON EMPTY,
    `permission_value` BOOLEAN PATH '$.value' NULL ON EMPTY
  )
) AS p ON p.`permission_name` LIKE 'payroll.%'
WHERE UPPER(COALESCE(r.`code`, '')) IN ('PAYROLL_ADMIN', 'PAYROLL_MGR', 'HR_MGR')
   OR LOWER(TRIM(COALESCE(r.`name`, ''))) IN ('payroll administrator', 'payroll admin', 'payroll manager', 'hr manager', 'human resources manager')
ORDER BY r.`code`, p.`permission_name`;

COMMIT;
