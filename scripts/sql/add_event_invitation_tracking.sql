-- Event invitation observability. Additive and idempotent for local, dev, and prod.
SET @db_name = DATABASE();

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='salutation')=0,
  'ALTER TABLE event_guests ADD COLUMN salutation VARCHAR(32) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='invitationSentAt')=0,
  'ALTER TABLE event_guests ADD COLUMN invitationSentAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='clickedAt')=0,
  'ALTER TABLE event_guests ADD COLUMN clickedAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='lastClickedAt')=0,
  'ALTER TABLE event_guests ADD COLUMN lastClickedAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='clickCount')=0,
  'ALTER TABLE event_guests ADD COLUMN clickCount INTEGER NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='deliveryStatus')=0,
  'ALTER TABLE event_guests ADD COLUMN deliveryStatus VARCHAR(191) NOT NULL DEFAULT ''PENDING''', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='deliveryError')=0,
  'ALTER TABLE event_guests ADD COLUMN deliveryError TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='openedAt')=0,
  'ALTER TABLE event_guests ADD COLUMN openedAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='lastOpenedAt')=0,
  'ALTER TABLE event_guests ADD COLUMN lastOpenedAt DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@db_name AND table_name='event_guests' AND column_name='openCount')=0,
  'ALTER TABLE event_guests ADD COLUMN openCount INTEGER NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE event_guests SET deliveryStatus='ACCEPTED' WHERE deliveryStatus='SENT';
