-- UAT PM-09-003/004/007: employee rating disputes and HR calibration, kept apart from the original agreed rating.
CREATE TABLE `performance_review_disputes` (
  `id` VARCHAR(191) NOT NULL,
  `reviewId` VARCHAR(191) NOT NULL,
  `raisedById` VARCHAR(191) NOT NULL,
  `reason` TEXT NOT NULL,
  `evidence` TEXT NULL,
  `status` VARCHAR(32) NOT NULL DEFAULT 'OPEN',
  `originalRating` INT NULL,
  `decision` VARCHAR(16) NULL,
  `amendedRating` INT NULL,
  `mediationNote` TEXT NULL,
  `decisionNote` TEXT NULL,
  `decidedById` VARCHAR(191) NULL,
  `decidedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `performance_review_disputes_reviewId_idx` (`reviewId`),
  INDEX `performance_review_disputes_status_idx` (`status`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `performance_reviews`
  ADD COLUMN `calibratedRatingValue` INT NULL,
  ADD COLUMN `calibrationReason` TEXT NULL,
  ADD COLUMN `calibratedById` VARCHAR(191) NULL,
  ADD COLUMN `calibratedAt` DATETIME(3) NULL;
