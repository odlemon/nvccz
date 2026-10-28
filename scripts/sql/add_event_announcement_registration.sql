-- Event Save the Date and public registration fields. Additive/idempotent.
SET @db_name = DATABASE();

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='announcementSentAt')=0,
  'ALTER TABLE event_guests ADD COLUMN announcementSentAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='announcementDeliveryStatus')=0,
  'ALTER TABLE event_guests ADD COLUMN announcementDeliveryStatus VARCHAR(191) NOT NULL DEFAULT ''PENDING''', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='announcementDeliveryError')=0,
  'ALTER TABLE event_guests ADD COLUMN announcementDeliveryError TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='anniversaryVideoUrl')=0,
  'ALTER TABLE event_guests ADD COLUMN anniversaryVideoUrl TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='videoConsentAt')=0,
  'ALTER TABLE event_guests ADD COLUMN videoConsentAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
