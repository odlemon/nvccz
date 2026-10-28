-- DropForeignKey
ALTER TABLE `accounting_close_tasks` DROP FOREIGN KEY `accounting_close_tasks_completed_by_fk`;

-- DropForeignKey
ALTER TABLE `accounting_close_tasks` DROP FOREIGN KEY `accounting_close_tasks_depends_on_fk`;

-- DropForeignKey
ALTER TABLE `accounting_close_tasks` DROP FOREIGN KEY `accounting_close_tasks_fp_fk`;

-- DropForeignKey
ALTER TABLE `accounting_close_tasks` DROP FOREIGN KEY `accounting_close_tasks_owner_fk`;

-- DropForeignKey
ALTER TABLE `accounting_documents` DROP FOREIGN KEY `accounting_documents_expense_id_fkey`;

-- DropForeignKey
ALTER TABLE `accounting_documents` DROP FOREIGN KEY `accounting_documents_uploaded_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `activity_logs` DROP FOREIGN KEY `activity_logs_applicationId_fkey`;

-- DropForeignKey
ALTER TABLE `asset_disposal_records` DROP FOREIGN KEY `asset_disposal_records_recorded_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `assets` DROP FOREIGN KEY `assets_recorded_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `capital_calls` DROP FOREIGN KEY `capital_calls_fund_id_fkey`;

-- DropForeignKey
ALTER TABLE `cashbook_entries` DROP FOREIGN KEY `cashbook_entries_recorded_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `depreciation_records` DROP FOREIGN KEY `depreciation_records_recorded_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `employees` DROP FOREIGN KEY `employees_reimbursement_vendor_id_fkey`;

-- DropForeignKey
ALTER TABLE `exchange_rate_quotes` DROP FOREIGN KEY `exchange_rate_quotes_source_fk`;

-- DropForeignKey
ALTER TABLE `financial_reports` DROP FOREIGN KEY `fk_financial_reports_portfolio_company`;

-- DropForeignKey
ALTER TABLE `financial_reports` DROP FOREIGN KEY `fk_financial_reports_reviewer`;

-- DropForeignKey
ALTER TABLE `financial_reports` DROP FOREIGN KEY `fk_financial_reports_submitted_by`;

-- DropForeignKey
ALTER TABLE `fund_disbursements` DROP FOREIGN KEY `fund_disbursements_commitment_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `fund_disbursements` DROP FOREIGN KEY `fund_disbursements_payment_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `fund_performance_snapshots` DROP FOREIGN KEY `fund_performance_snapshots_fund_id_fkey`;

-- DropForeignKey
ALTER TABLE `home_preferences` DROP FOREIGN KEY `home_preferences_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `home_wallpapers` DROP FOREIGN KEY `home_wallpapers_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `inventory_items` DROP FOREIGN KEY `inventory_items_recorded_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `investment_compliance_results` DROP FOREIGN KEY `investment_compliance_results_run_fk`;

-- DropForeignKey
ALTER TABLE `investment_implementations` DROP FOREIGN KEY `investment_implementations_commitment_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `investment_orders` DROP FOREIGN KEY `investment_orders_folder_fk`;

-- DropForeignKey
ALTER TABLE `investment_orders` DROP FOREIGN KEY `investment_orders_portfolio_config_fk`;

-- DropForeignKey
ALTER TABLE `investment_reconciliation_batches` DROP FOREIGN KEY `investment_reconciliation_batches_source_fk`;

-- DropForeignKey
ALTER TABLE `journal_entries` DROP FOREIGN KEY `journal_entries_forecast_entity_id_fkey`;

-- DropForeignKey
ALTER TABLE `payroll_calendar_periods` DROP FOREIGN KEY `payroll_calendar_periods_group_fk`;

-- DropForeignKey
ALTER TABLE `payroll_documents` DROP FOREIGN KEY `payroll_documents_payroll_run_id_fkey`;

-- DropForeignKey
ALTER TABLE `payroll_documents` DROP FOREIGN KEY `payroll_documents_uploaded_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `payroll_input_rows` DROP FOREIGN KEY `payroll_input_rows_batch_fk`;

-- DropForeignKey
ALTER TABLE `payroll_rfq_bids` DROP FOREIGN KEY `payroll_rfq_bids_rfq_fk`;

-- DropForeignKey
ALTER TABLE `performance_alerts` DROP FOREIGN KEY `performance_alerts_created_by_fk`;

-- DropForeignKey
ALTER TABLE `performance_alerts` DROP FOREIGN KEY `performance_alerts_department_fk`;

-- DropForeignKey
ALTER TABLE `performance_alerts` DROP FOREIGN KEY `performance_alerts_owner_fk`;

-- DropForeignKey
ALTER TABLE `performance_corrective_actions` DROP FOREIGN KEY `performance_corrective_actions_created_by_fk`;

-- DropForeignKey
ALTER TABLE `performance_corrective_actions` DROP FOREIGN KEY `performance_corrective_actions_department_fk`;

-- DropForeignKey
ALTER TABLE `performance_corrective_actions` DROP FOREIGN KEY `performance_corrective_actions_owner_fk`;

-- DropForeignKey
ALTER TABLE `performance_documents` DROP FOREIGN KEY `performance_documents_department_id_fkey`;

-- DropForeignKey
ALTER TABLE `performance_documents` DROP FOREIGN KEY `performance_documents_owner_id_fkey`;

-- DropForeignKey
ALTER TABLE `performance_documents` DROP FOREIGN KEY `performance_documents_uploaded_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `performance_financial_target_snapshots` DROP FOREIGN KEY `pfa_target_snapshots_goal_fk`;

-- DropForeignKey
ALTER TABLE `performance_financial_target_snapshots` DROP FOREIGN KEY `pfa_target_snapshots_mapping_fk`;

-- DropForeignKey
ALTER TABLE `performance_financial_target_snapshots` DROP FOREIGN KEY `pfa_target_snapshots_version_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_review_triggers` DROP FOREIGN KEY `pfa_review_triggers_driver_map_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_review_triggers` DROP FOREIGN KEY `pfa_review_triggers_goal_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_review_triggers` DROP FOREIGN KEY `pfa_review_triggers_kpi_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_review_triggers` DROP FOREIGN KEY `pfa_review_triggers_owner_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_review_triggers` DROP FOREIGN KEY `pfa_review_triggers_reviewer_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_review_triggers` DROP FOREIGN KEY `pfa_review_triggers_version_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_snapshots` DROP FOREIGN KEY `pfa_forecast_snapshots_goal_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_snapshots` DROP FOREIGN KEY `pfa_forecast_snapshots_kpi_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_snapshots` DROP FOREIGN KEY `pfa_forecast_snapshots_model_fk`;

-- DropForeignKey
ALTER TABLE `performance_forecast_snapshots` DROP FOREIGN KEY `pfa_forecast_snapshots_version_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_driver_mappings` DROP FOREIGN KEY `pfa_driver_mappings_kpi_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_driver_mappings` DROP FOREIGN KEY `pfa_driver_mappings_line_item_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_driver_mappings` DROP FOREIGN KEY `pfa_driver_mappings_model_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_driver_mappings` DROP FOREIGN KEY `pfa_driver_mappings_user_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_target_mappings` DROP FOREIGN KEY `pfa_target_mappings_kpi_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_target_mappings` DROP FOREIGN KEY `pfa_target_mappings_line_item_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_target_mappings` DROP FOREIGN KEY `pfa_target_mappings_model_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_target_mappings` DROP FOREIGN KEY `pfa_target_mappings_user_fk`;

-- DropForeignKey
ALTER TABLE `performance_fpa_target_mappings` DROP FOREIGN KEY `pfa_target_mappings_version_fk`;

-- DropForeignKey
ALTER TABLE `performance_scorecard_entries` DROP FOREIGN KEY `performance_scorecard_entries_actor_fk`;

-- DropForeignKey
ALTER TABLE `performance_scorecard_entries` DROP FOREIGN KEY `performance_scorecard_entries_employee_fk`;

-- DropForeignKey
ALTER TABLE `performance_settings` DROP FOREIGN KEY `performance_settings_updated_by_fk`;

-- DropForeignKey
ALTER TABLE `portfolio_access_roles` DROP FOREIGN KEY `portfolio_access_roles_active_version_id_fkey`;

-- DropForeignKey
ALTER TABLE `portfolio_access_roles` DROP FOREIGN KEY `portfolio_access_roles_draft_version_id_fkey`;

-- DropForeignKey
ALTER TABLE `portfolio_access_roles` DROP FOREIGN KEY `portfolio_access_roles_global_role_id_fkey`;

-- DropForeignKey
ALTER TABLE `portfolio_company_dividends` DROP FOREIGN KEY `portfolio_company_dividends_company_fkey`;

-- DropForeignKey
ALTER TABLE `portfolio_policy_versions` DROP FOREIGN KEY `portfolio_policy_versions_subject_id_fkey`;

-- DropForeignKey
ALTER TABLE `portfolio_role_assignments` DROP FOREIGN KEY `portfolio_role_assignments_subject_id_fkey`;

-- DropForeignKey
ALTER TABLE `portfolio_role_assignments` DROP FOREIGN KEY `portfolio_role_assignments_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `procurement_document_versions` DROP FOREIGN KEY `procurement_document_versions_doc_fk`;

-- DropForeignKey
ALTER TABLE `procurement_plan_items` DROP FOREIGN KEY `procurement_plan_items_plan_fk`;

-- DropForeignKey
ALTER TABLE `profile_documents` DROP FOREIGN KEY `profile_documents_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `projects` DROP FOREIGN KEY `projects_created_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `purchase_invoices` DROP FOREIGN KEY `purchase_invoices_source_goods_received_note_id_fkey`;

-- DropForeignKey
ALTER TABLE `purchase_invoices` DROP FOREIGN KEY `purchase_invoices_source_purchase_order_id_fkey`;

-- DropForeignKey
ALTER TABLE `purchase_requisitions` DROP FOREIGN KEY `purchase_requisitions_fund_id_fkey`;

-- DropForeignKey
ALTER TABLE `purchase_requisitions` DROP FOREIGN KEY `purchase_requisitions_portfolio_company_id_fkey`;

-- DropForeignKey
ALTER TABLE `reporting_notification_logs` DROP FOREIGN KEY `reporting_notif_company_fk`;

-- DropForeignKey
ALTER TABLE `reporting_period_operational_kpis` DROP FOREIGN KEY `reporting_period_operational_kpis_company_fk`;

-- DropForeignKey
ALTER TABLE `service_requests` DROP FOREIGN KEY `service_requests_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `stock_movements` DROP FOREIGN KEY `stock_movements_recorded_currency_id_fkey`;

-- DropForeignKey
ALTER TABLE `timesheet_entries` DROP FOREIGN KEY `timesheet_entries_project_id_fkey`;

-- DropForeignKey
ALTER TABLE `timesheet_entries` DROP FOREIGN KEY `timesheet_entries_timesheet_id_fkey`;

-- DropForeignKey
ALTER TABLE `timesheets` DROP FOREIGN KEY `timesheets_approved_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `timesheets` DROP FOREIGN KEY `timesheets_user_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_field_corrections` DROP FOREIGN KEY `vendor_invoice_field_corrections_created_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_field_corrections` DROP FOREIGN KEY `vendor_invoice_field_corrections_vendor_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_intakes` DROP FOREIGN KEY `vendor_invoice_intakes_created_by_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_intakes` DROP FOREIGN KEY `vendor_invoice_intakes_goods_received_note_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_intakes` DROP FOREIGN KEY `vendor_invoice_intakes_purchase_invoice_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_intakes` DROP FOREIGN KEY `vendor_invoice_intakes_source_purchase_order_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_invoice_intakes` DROP FOREIGN KEY `vendor_invoice_intakes_vendor_id_fkey`;

-- DropForeignKey
ALTER TABLE `vendor_quotations` DROP FOREIGN KEY `vendor_quotations_vendor_id_fkey`;

-- DropIndex
DROP INDEX `accounting_close_tasks_completed_by_fk` ON `accounting_close_tasks`;

-- DropIndex
DROP INDEX `accounting_close_tasks_owner_fk` ON `accounting_close_tasks`;

-- DropIndex
DROP INDEX `accounting_documents_uploaded_by_id_fkey` ON `accounting_documents`;

-- DropIndex
DROP INDEX `asset_disposal_records_recorded_currency_id_fkey` ON `asset_disposal_records`;

-- DropIndex
DROP INDEX `assets_recorded_currency_id_fkey` ON `assets`;

-- DropIndex
DROP INDEX `cashbook_entries_recorded_currency_id_fkey` ON `cashbook_entries`;

-- DropIndex
DROP INDEX `depreciation_records_recorded_currency_id_fkey` ON `depreciation_records`;

-- DropIndex
DROP INDEX `employees_line_manager_user_id_idx` ON `employees`;

-- DropIndex
DROP INDEX `fund_disbursements_commitment_currency_id_fkey` ON `fund_disbursements`;

-- DropIndex
DROP INDEX `fund_disbursements_payment_currency_id_fkey` ON `fund_disbursements`;

-- DropIndex
DROP INDEX `inventory_items_recorded_currency_id_fkey` ON `inventory_items`;

-- DropIndex
DROP INDEX `investment_implementations_commitment_currency_id_fkey` ON `investment_implementations`;

-- DropIndex
DROP INDEX `payroll_documents_uploaded_by_id_fkey` ON `payroll_documents`;

-- DropIndex
DROP INDEX `pfa_target_snapshots_goal_fk` ON `performance_financial_target_snapshots`;

-- DropIndex
DROP INDEX `pfa_target_snapshots_version_fk` ON `performance_financial_target_snapshots`;

-- DropIndex
DROP INDEX `pfa_review_triggers_driver_map_fk` ON `performance_forecast_review_triggers`;

-- DropIndex
DROP INDEX `pfa_review_triggers_goal_fk` ON `performance_forecast_review_triggers`;

-- DropIndex
DROP INDEX `pfa_review_triggers_owner_fk` ON `performance_forecast_review_triggers`;

-- DropIndex
DROP INDEX `pfa_review_triggers_reviewer_fk` ON `performance_forecast_review_triggers`;

-- DropIndex
DROP INDEX `pfa_review_triggers_version_fk` ON `performance_forecast_review_triggers`;

-- DropIndex
DROP INDEX `pfa_forecast_snapshots_goal_fk` ON `performance_forecast_snapshots`;

-- DropIndex
DROP INDEX `pfa_forecast_snapshots_model_fk` ON `performance_forecast_snapshots`;

-- DropIndex
DROP INDEX `pfa_forecast_snapshots_version_fk` ON `performance_forecast_snapshots`;

-- DropIndex
DROP INDEX `pfa_driver_mappings_line_item_fk` ON `performance_fpa_driver_mappings`;

-- DropIndex
DROP INDEX `pfa_driver_mappings_model_fk` ON `performance_fpa_driver_mappings`;

-- DropIndex
DROP INDEX `pfa_driver_mappings_user_fk` ON `performance_fpa_driver_mappings`;

-- DropIndex
DROP INDEX `pfa_target_mappings_line_item_fk` ON `performance_fpa_target_mappings`;

-- DropIndex
DROP INDEX `pfa_target_mappings_user_fk` ON `performance_fpa_target_mappings`;

-- DropIndex
DROP INDEX `pfa_target_mappings_version_fk` ON `performance_fpa_target_mappings`;

-- DropIndex
DROP INDEX `performance_goal_progress_events_journal_status_idx` ON `performance_goal_progress_events`;

-- DropIndex
DROP INDEX `performance_goals_section_idx` ON `performance_goals`;

-- DropIndex
DROP INDEX `performance_goals_strategy_theme_idx` ON `performance_goals`;

-- DropIndex
DROP INDEX `performance_review_cycles_created_by_id_idx` ON `performance_review_cycles`;

-- DropIndex
DROP INDEX `performance_reviews_document_status_idx` ON `performance_reviews`;

-- DropIndex
DROP INDEX `planning_cells_coord_key` ON `planning_cells`;

-- DropIndex
DROP INDEX `procurement_plan_items_officer_idx` ON `procurement_plan_items`;

-- DropIndex
DROP INDEX `projects_created_by_id_idx` ON `projects`;

-- DropIndex
DROP INDEX `purchase_invoices_source_goods_received_note_id_idx` ON `purchase_invoices`;

-- DropIndex
DROP INDEX `purchase_invoices_source_purchase_order_id_fkey` ON `purchase_invoices`;

-- DropIndex
DROP INDEX `purchase_requisitions_budget_idx` ON `purchase_requisitions`;

-- DropIndex
DROP INDEX `purchase_requisitions_plan_item_idx` ON `purchase_requisitions`;

-- DropIndex
DROP INDEX `purchase_requisitions_project_id_idx` ON `purchase_requisitions`;

-- DropIndex
DROP INDEX `stock_movements_recorded_currency_id_fkey` ON `stock_movements`;

-- DropIndex
DROP INDEX `timesheet_entries_project_id_idx` ON `timesheet_entries`;

-- DropIndex
DROP INDEX `timesheet_entries_timesheet_id_idx` ON `timesheet_entries`;

-- DropIndex
DROP INDEX `timesheet_entries_timesheet_project_date_idx` ON `timesheet_entries`;

-- DropIndex
DROP INDEX `timesheets_approved_by_id_idx` ON `timesheets`;

-- DropIndex
DROP INDEX `timesheets_user_id_idx` ON `timesheets`;

-- DropIndex
DROP INDEX `users_procurement_function_idx` ON `users`;

-- DropIndex
DROP INDEX `users_reporting_manager_idx` ON `users`;

-- DropIndex
DROP INDEX `vendor_invoice_field_corrections_created_by_id_fkey` ON `vendor_invoice_field_corrections`;

-- DropIndex
DROP INDEX `vendor_invoice_intakes_created_by_id_fkey` ON `vendor_invoice_intakes`;

-- DropIndex
DROP INDEX `vendor_invoice_intakes_goods_received_note_id_fkey` ON `vendor_invoice_intakes`;

-- DropIndex
DROP INDEX `vendor_invoice_intakes_source_purchase_order_id_fkey` ON `vendor_invoice_intakes`;

-- DropIndex
DROP INDEX `vendor_kyc_documents_expiry_idx` ON `vendor_kyc_documents`;

-- DropIndex
DROP INDEX `vendors_lifecycle_status_idx` ON `vendors`;

-- AlterTable
ALTER TABLE `app_access_requests` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `calendar_entries` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `event_guests` MODIFY `salutation` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `fundraising_documents` ADD COLUMN `external_invitation_id` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `lp_portal_attachments` ADD COLUMN `expense_id` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `payroll_calendar_periods` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `payroll_input_batches` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `payroll_onboarding_candidates` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `payroll_pay_groups` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `payroll_rfq_bids` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `payroll_rfqs` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_alert_rules` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_alerts` DROP COLUMN `dedupe_key`,
    DROP COLUMN `rule_id`,
    DROP COLUMN `sla_due_at`;

-- AlterTable
ALTER TABLE `performance_forecast_review_triggers` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_fpa_driver_mappings` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_fpa_target_mappings` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_goal_progress_events` DROP COLUMN `journal_amount`,
    DROP COLUMN `journal_attempted_at`,
    DROP COLUMN `journal_attempts`,
    DROP COLUMN `journal_note`,
    DROP COLUMN `journal_status`;

-- AlterTable
ALTER TABLE `performance_report_definitions` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_risk_treatments` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `performance_risks` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `planning_cells` DROP COLUMN `dim_key`;

-- AlterTable
ALTER TABLE `procurement_contracts` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `procurement_documents` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `procurement_plan_items` ALTER COLUMN `updated_at` DROP DEFAULT;

-- AlterTable
ALTER TABLE `procurement_plans` ALTER COLUMN `updated_at` DROP DEFAULT;

-- DropTable
DROP TABLE `accounting_job_runs`;

-- DropTable
DROP TABLE `accounting_job_settings`;

-- DropTable
DROP TABLE `accounting_settings`;

-- DropTable
DROP TABLE `asset_register_imports`;

-- DropTable
DROP TABLE `cashbook_reconciliation_statements`;

-- DropTable
DROP TABLE `expense_claim_lines`;

-- DropTable
DROP TABLE `expense_claims`;

-- DropTable
DROP TABLE `financial_reports`;

-- DropTable
DROP TABLE `fpa_rolling_forecast_settings`;

-- DropTable
DROP TABLE `investment_ops_migration_phases`;

-- DropTable
DROP TABLE `payment_run_lines`;

-- DropTable
DROP TABLE `payment_runs`;

-- DropTable
DROP TABLE `payroll_audit_events`;

-- DropTable
DROP TABLE `procurement_notification_log`;

-- DropTable
DROP TABLE `procurement_status_history`;

-- DropTable
DROP TABLE `reporting_notification_logs`;

-- CreateTable
CREATE TABLE `fundraising_kyc_invitations` (
    `id` VARCHAR(191) NOT NULL,
    `case_id` VARCHAR(191) NOT NULL,
    `token_hash` VARCHAR(128) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `fundraising_kyc_invitations_token_hash_key`(`token_hash`),
    INDEX `fundraising_kyc_invitations_case_idx`(`case_id`),
    INDEX `fundraising_kyc_invitations_expires_idx`(`expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `fundraising_kyc_external_audit_logs` (
    `id` VARCHAR(191) NOT NULL,
    `case_id` VARCHAR(191) NOT NULL,
    `invitation_id` VARCHAR(191) NOT NULL,
    `action` VARCHAR(128) NOT NULL,
    `object_type` VARCHAR(64) NOT NULL,
    `object_id` VARCHAR(191) NOT NULL,
    `metadata_json` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `fundraising_kyc_external_audit_case_idx`(`case_id`, `created_at`),
    INDEX `fundraising_kyc_external_audit_invitation_idx`(`invitation_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `fundraising_kyc_liveness_sessions` (
    `id` VARCHAR(191) NOT NULL,
    `case_id` VARCHAR(191) NOT NULL,
    `invitation_id` VARCHAR(191) NOT NULL,
    `challenge` VARCHAR(128) NOT NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    `evidence_ref` VARCHAR(512) NULL,
    `result_metadata` JSON NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `fundraising_kyc_liveness_case_idx`(`case_id`, `created_at`),
    INDEX `fundraising_kyc_liveness_invitation_idx`(`invitation_id`, `expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `fundraising_documents_external_invitation_idx` ON `fundraising_documents`(`external_invitation_id`);

-- RenameIndex
ALTER TABLE `app_access_requests` RENAME INDEX `app_access_requests_user_id_created_at` TO `app_access_requests_user_id_created_at_idx`;

-- RenameIndex
ALTER TABLE `calendar_entries` RENAME INDEX `calendar_entries_user_id_start_date` TO `calendar_entries_user_id_start_date_idx`;

-- RenameIndex
ALTER TABLE `cap_table_gl_mappings` RENAME INDEX `cap_table_gl_mappings_registry_key` TO `cap_table_gl_mappings_registry_id_key`;

-- RenameIndex
ALTER TABLE `cap_table_registries` RENAME INDEX `cap_table_registries_company_key` TO `cap_table_registries_portfolio_company_id_key`;

-- RenameIndex
ALTER TABLE `payroll_calendar_periods` RENAME INDEX `payroll_calendar_periods_group_label_key` TO `payroll_calendar_periods_pay_group_id_period_label_key`;

-- RenameIndex
ALTER TABLE `payroll_input_rows` RENAME INDEX `payroll_input_rows_batch_status_idx` TO `payroll_input_rows_batch_id_status_idx`;

-- RenameIndex
ALTER TABLE `payroll_rfq_bids` RENAME INDEX `payroll_rfq_bids_rfq_status_idx` TO `payroll_rfq_bids_rfq_id_status_idx`;

