-- One signature image per person, printed on the performance documents that person has signed.
CREATE TABLE IF NOT EXISTS `performance_user_signatures` (
  `user_id` VARCHAR(191) NOT NULL,
  `image` MEDIUMTEXT NOT NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`user_id`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
