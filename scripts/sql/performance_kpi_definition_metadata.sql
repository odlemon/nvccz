-- Adds governed definition fields used by the Performance six-step KPI wizard.
-- Safe to run more than once. This script only adds a nullable JSON column and preserves rows.
SET @db_name = DATABASE();
SET @has_performance_metadata = (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = @db_name
    AND table_name = 'kpis'
    AND column_name = 'performance_metadata'
);
SET @ddl = IF(
  @has_performance_metadata = 0,
  'ALTER TABLE `kpis` ADD COLUMN `performance_metadata` JSON NULL',
  'SELECT ''kpis.performance_metadata already exists'' AS migration_status'
);
PREPARE performance_kpi_metadata_stmt FROM @ddl;
EXECUTE performance_kpi_metadata_stmt;
DEALLOCATE PREPARE performance_kpi_metadata_stmt;
