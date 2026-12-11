-- Departments: optional parent business unit (additive, nullable).
ALTER TABLE `departments` ADD COLUMN `parent_id` VARCHAR(191) NULL;
