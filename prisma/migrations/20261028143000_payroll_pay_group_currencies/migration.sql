CREATE TABLE IF NOT EXISTS `payroll_pay_group_currencies` (
  `id` VARCHAR(191) NOT NULL,
  `pay_group_id` VARCHAR(191) NOT NULL,
  `currency_code` VARCHAR(8) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `payroll_pay_group_currencies_pay_group_id_currency_code_key` (`pay_group_id`, `currency_code`),
  INDEX `payroll_pay_group_currencies_currency_code_idx` (`currency_code`),
  PRIMARY KEY (`id`),
  CONSTRAINT `payroll_pay_group_currencies_pay_group_id_fkey` FOREIGN KEY (`pay_group_id`) REFERENCES `payroll_pay_groups` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT IGNORE INTO `payroll_pay_group_currencies` (`id`, `pay_group_id`, `currency_code`)
SELECT CONCAT('LEGACY-', `id`), `id`, `currency_code`
FROM `payroll_pay_groups`
WHERE `currency_code` IS NOT NULL AND `currency_code` <> '';
