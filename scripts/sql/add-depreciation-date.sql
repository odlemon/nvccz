-- Run once on each database before deploying the depreciation-date application change.
-- Existing records remain NULL and retain their historical posting-date behavior.
ALTER TABLE depreciation_records ADD COLUMN depreciation_date DATE NULL;
