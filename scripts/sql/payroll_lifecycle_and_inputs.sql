-- Payroll lifecycle, inputs and governance tables (UAT 2026-11 build).
-- Additive only: CREATE TABLE IF NOT EXISTS. Column additions to existing tables are applied by
-- scripts/run-payroll-lifecycle-migration.ts, which checks information_schema first (MySQL 8.4 has no
-- ADD COLUMN IF NOT EXISTS):
--   employees.hourly_rate            DECIMAL(18,4) NULL   -- hourly pay basis (time-to-pay)
--   allowance_types.is_non_cash      TINYINT(1) NOT NULL DEFAULT 0 -- taxable benefit, never paid in cash
--   allowance_types.max_amount       DECIMAL(18,2) NULL   -- per-period limit; above it needs an approved exception

-- Effective-dated basic salary (mid-month salary changes, UAT PAY-SAL-003).
CREATE TABLE IF NOT EXISTS payroll_salary_history (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  basic_salary DECIMAL(18,2) NOT NULL,
  effective_from DATE NOT NULL,
  reason VARCHAR(500) NULL,
  created_by VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payroll_salary_history_emp_from (employee_id, effective_from),
  KEY payroll_salary_history_emp (employee_id)
);

-- Employment episodes: hire/termination/rehire history without losing prior records (UAT PAY-EMP-007/008).
CREATE TABLE IF NOT EXISTS payroll_employment_episodes (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  episode_no INT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NULL,
  end_reason VARCHAR(500) NULL,
  created_by VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payroll_employment_episodes_emp_no (employee_id, episode_no)
);

-- Loans and salary advances with an instalment schedule and a recovery ledger (UAT PAY-DED-003/005/009, E2E-002).
CREATE TABLE IF NOT EXISTS payroll_loans (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  loan_type VARCHAR(16) NOT NULL DEFAULT 'LOAN',
  reference VARCHAR(120) NULL,
  principal DECIMAL(18,2) NOT NULL,
  instalment DECIMAL(18,2) NOT NULL,
  currency_code VARCHAR(8) NOT NULL DEFAULT 'USD',
  first_period CHAR(7) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  created_by VARCHAR(191) NULL,
  approved_by VARCHAR(191) NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY payroll_loans_emp (employee_id)
);

CREATE TABLE IF NOT EXISTS payroll_loan_ledger (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  loan_id VARCHAR(191) NOT NULL,
  payroll_run_id VARCHAR(191) NULL,
  period CHAR(7) NULL,
  entry_type VARCHAR(24) NOT NULL,
  opening_balance DECIMAL(18,2) NOT NULL,
  amount DECIMAL(18,2) NOT NULL,
  closing_balance DECIMAL(18,2) NOT NULL,
  note VARCHAR(500) NULL,
  created_by VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payroll_loan_ledger_loan_run (loan_id, payroll_run_id),
  KEY payroll_loan_ledger_loan (loan_id)
);

-- Leave requests and the leave ledger (UAT PAY-LVE-004/005/006, PAY-PAY-008 history).
CREATE TABLE IF NOT EXISTS payroll_leave_requests (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  leave_type VARCHAR(32) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days DECIMAL(8,2) NOT NULL,
  is_paid TINYINT(1) NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  requested_by VARCHAR(191) NULL,
  decided_by VARCHAR(191) NULL,
  decided_at DATETIME(3) NULL,
  decision_note VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY payroll_leave_requests_emp (employee_id, status)
);

CREATE TABLE IF NOT EXISTS payroll_leave_transactions (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  leave_type VARCHAR(32) NOT NULL,
  request_id VARCHAR(191) NULL,
  entry_type VARCHAR(24) NOT NULL,
  days DECIMAL(8,2) NOT NULL,
  opening_balance DECIMAL(8,2) NOT NULL,
  closing_balance DECIMAL(8,2) NOT NULL,
  note VARCHAR(500) NULL,
  created_by VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payroll_leave_transactions_request (request_id),
  KEY payroll_leave_transactions_emp (employee_id, leave_type)
);

-- Time and attendance inputs (UAT PAY-LVE-001/002/003/007/008, INT-007, E2E-003).
CREATE TABLE IF NOT EXISTS payroll_time_sync_batches (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  batch_ref VARCHAR(120) NOT NULL,
  source VARCHAR(64) NOT NULL,
  period CHAR(7) NOT NULL,
  status VARCHAR(16) NOT NULL,
  row_count INT NOT NULL DEFAULT 0,
  error VARCHAR(1000) NULL,
  attempted_by VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY payroll_time_sync_batches_ref (batch_ref)
);

CREATE TABLE IF NOT EXISTS payroll_time_entries (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  period CHAR(7) NOT NULL,
  hour_type VARCHAR(16) NOT NULL,
  hours DECIMAL(8,2) NOT NULL,
  rate DECIMAL(18,4) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  source VARCHAR(64) NOT NULL,
  batch_ref VARCHAR(120) NULL,
  source_record_id VARCHAR(191) NOT NULL,
  approved_by VARCHAR(191) NULL,
  approved_at DATETIME(3) NULL,
  created_by VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payroll_time_entries_source (source, source_record_id),
  KEY payroll_time_entries_emp_period (employee_id, period)
);

-- Allowance limit exceptions (UAT PAY-SAL-008).
CREATE TABLE IF NOT EXISTS payroll_allowance_exceptions (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  allowance_type_id VARCHAR(191) NOT NULL,
  requested_amount DECIMAL(18,2) NOT NULL,
  limit_amount DECIMAL(18,2) NOT NULL,
  effective_date DATE NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  requested_by VARCHAR(191) NULL,
  decided_by VARCHAR(191) NULL,
  decided_at DATETIME(3) NULL,
  decision_note VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY payroll_allowance_exceptions_emp (employee_id, status)
);

-- Maker-checker for the payroll USD/ZiG rate (UAT PAY-FX-008).
CREATE TABLE IF NOT EXISTS payroll_fx_rate_requests (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  rate DECIMAL(18,6) NOT NULL,
  effective_date DATE NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  requested_by VARCHAR(191) NOT NULL,
  decided_by VARCHAR(191) NULL,
  decided_at DATETIME(3) NULL,
  exchange_rate_id VARCHAR(191) NULL,
  note VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))
);

-- Maker-checker statutory rate sets with readable history (UAT PAY-SET-008).
CREATE TABLE IF NOT EXISTS payroll_statutory_versions (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  label VARCHAR(191) NOT NULL,
  currency_code VARCHAR(8) NOT NULL,
  effective_from DATE NOT NULL,
  payload JSON NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'DRAFT',
  created_by VARCHAR(191) NOT NULL,
  approved_by VARCHAR(191) NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))
);

-- Prior-period statutory corrections, applied in an open period and reported as corrections (UAT PAY-TAX-017).
CREATE TABLE IF NOT EXISTS payroll_statutory_corrections (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  employee_id VARCHAR(191) NOT NULL,
  original_run_id VARCHAR(191) NOT NULL,
  original_period VARCHAR(32) NOT NULL,
  item VARCHAR(191) NOT NULL,
  old_amount DECIMAL(18,2) NOT NULL,
  new_amount DECIMAL(18,2) NOT NULL,
  old_taxable DECIMAL(18,2) NOT NULL,
  new_taxable DECIMAL(18,2) NOT NULL,
  old_paye DECIMAL(18,2) NOT NULL,
  new_paye DECIMAL(18,2) NOT NULL,
  old_aids DECIMAL(18,2) NOT NULL,
  new_aids DECIMAL(18,2) NOT NULL,
  pay_delta DECIMAL(18,2) NOT NULL,
  tax_delta DECIMAL(18,2) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  applied_run_id VARCHAR(191) NULL,
  reason VARCHAR(500) NOT NULL,
  requested_by VARCHAR(191) NOT NULL,
  approved_by VARCHAR(191) NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY payroll_statutory_corrections_emp (employee_id, status)
);

-- Payslip email delivery log (UAT PAY-PAY-007) and own-payslip download log (PAY-PAY-010).
CREATE TABLE IF NOT EXISTS payroll_payslip_deliveries (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  payslip_id VARCHAR(191) NULL,
  employee_id VARCHAR(191) NOT NULL,
  payroll_run_id VARCHAR(191) NOT NULL,
  channel VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL,
  recipient VARCHAR(255) NULL,
  detail VARCHAR(1000) NULL,
  actor_id VARCHAR(191) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY payroll_payslip_deliveries_run (payroll_run_id, employee_id)
);

-- Per-employee calculation explanation for a run: proration, salary segments, leave, hours, loans (payslip + preview).
CREATE TABLE IF NOT EXISTS payroll_calc_details (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  payroll_run_id VARCHAR(191) NOT NULL,
  employee_id VARCHAR(191) NOT NULL,
  detail JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payroll_calc_details_run_emp (payroll_run_id, employee_id)
);
