-- Performance Reviews workflow extension (local/UAT only).
-- Adds the meeting and two-person sign-off timestamps and persists peer nominations.
-- Apply through scripts/apply-performance-review-workflow-migration.cjs, which checks
-- DATABASE_URL and each object before issuing only missing DDL statements.

ALTER TABLE `performance_reviews`
  ADD COLUMN `reviewMeetingAt` DATETIME(3) NULL,
  ADD COLUMN `employeeSignedOffAt` DATETIME(3) NULL,
  ADD COLUMN `managerSignedOffAt` DATETIME(3) NULL;

CREATE TABLE `performance_review_nominations` (
  `id` VARCHAR(191) NOT NULL,
  `reviewId` VARCHAR(191) NOT NULL,
  `nominatedById` VARCHAR(191) NOT NULL,
  `nomineeUserId` VARCHAR(191) NOT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING_APPROVAL',
  `decisionById` VARCHAR(191) NULL,
  `decisionAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `performance_review_nominations_review_nominee_key` (`reviewId`,`nomineeUserId`),
  KEY `performance_review_nominations_nominee_status_idx` (`nomineeUserId`,`status`),
  CONSTRAINT `performance_review_nominations_review_fk` FOREIGN KEY (`reviewId`) REFERENCES `performance_reviews` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `performance_review_nominations_nominator_fk` FOREIGN KEY (`nominatedById`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `performance_review_nominations_nominee_fk` FOREIGN KEY (`nomineeUserId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `performance_review_nominations_decider_fk` FOREIGN KEY (`decisionById`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
);
