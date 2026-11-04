ALTER TABLE `event_guests`
  ADD COLUMN `announcementSentAt` DATETIME(3) NULL,
  ADD COLUMN `announcementDeliveryStatus` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
  ADD COLUMN `announcementDeliveryError` TEXT NULL,
  ADD COLUMN `anniversaryVideoUrl` TEXT NULL,
  ADD COLUMN `videoConsentAt` DATETIME(3) NULL;
