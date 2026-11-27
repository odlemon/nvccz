-- UAT PM-05-017 / PM-05-021: keep self, suggested (computed from KPI results) and agreed (manager) ratings distinct,
-- with the reason recorded whenever the agreed rating departs from the suggested one. Additive only.
ALTER TABLE `performance_reviews`
  ADD COLUMN `selfRatingValue` INT NULL,
  ADD COLUMN `suggestedRatingValue` INT NULL,
  ADD COLUMN `ratingOverrideReason` TEXT NULL;
