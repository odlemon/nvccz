# Pending database migrations by feature

Track migrations that are **written** but **not yet applied** when the DB/SSH host is unreachable.

When the server is back up, run each listed script against **dev (`nts`)**, **prod (`client1_db`)**, and **demo (`demo_env`)**, then re-run idempotently and mark the feature **APPLIED** below.

**Do not** use `prisma migrate dev` / `prisma db push` — use the TypeScript scripts only (see workspace rule `nvccz-database-no-prisma-migrate`).

---

## How to apply (when servers are up)

```bash
# Dev (default .env)
npm run db:migrate:<feature>

# Prod / demo — set DATABASE_URL first, or on VPS:
python scripts/run-cap-table-migration-all-dbs-vps.py   # cap table only
```

After each apply: `npx prisma generate`, re-run the same script (expect `[skip]`), then run the feature UAT scripts.

---

## Cap Table Management

| Status | **APPLIED** (2026-06-17 — dev `nts`, prod `client1_db`, demo `demo_env`) |
|--------|--------------------------------------------------------|

| # | Script | npm command | What it creates |
|---|--------|-------------|-----------------|
| A | `scripts/run-cap-table-management-migration.ts` | `npm run db:migrate:cap-table-management` | Tables: `cap_table_registries`, `cap_table_gl_mappings`, `cap_table_share_classes`, `cap_table_stakeholders`, `cap_table_convertible_instruments`, `cap_table_transactions`, `cap_table_transaction_lines`, `cap_table_option_grants` |
| B | *(same script)* | — | COA seed if missing: `3000` Share Capital, `3050` Share Premium, `1010` Bank USD Operating |

**Prisma:** models in `prisma/schema.prisma` (`CapTable*` — already in repo; `prisma generate` done locally).

**UAT after apply:** `npm run uat:cap-table:core`, `uat:cap-table:rbac`, `uat:cap-table:dilution`

**Deploy after apply:** `python scripts/deploy_vps.py` (per `.cursor/rules/nvccz-vps-deploy.mdc`)

---

## Fundraising LP Pipeline

| Status | **APPLIED** (2026-06-17 — dev `nts`, prod `client1_db`, demo `demo_env`) |

| # | Script | npm command | What it creates |
|---|--------|-------------|-----------------|
| A | `scripts/run-fundraising-lp-pipeline-migration.ts` | `npm run db:migrate:fundraising-lp-pipeline` | Tables: `fundraising_campaigns`, `fundraising_pipeline_stages`, `fundraising_stage_checklist_templates`, `fundraising_pipeline_deals`, `fundraising_deal_checklist_items`, `fundraising_deal_agreements`, `pipeline_interactions`, `fundraising_campaign_gl_mappings` |
| B | *(same script)* | — | COA seed if missing: `1125` AR LP Commitments, `3010` Partners Capital Committed |

**Prisma:** models in `prisma/schema.prisma` (`Fundraising*`, `PipelineInteraction`).

**UAT after apply:** `npm run uat:fundraising:core`, `uat:fundraising:rbac`, `uat:fundraising:close`

**Deploy after apply:** `python scripts/deploy_vps.py`

---

## Quarterly Client Statements

| Status | **APPLIED** (2026-06-17 — dev `nts`, prod `client1_db`, demo `demo_env`) |

| # | Script | npm command | What it creates |
|---|--------|-------------|-----------------|
| A | `scripts/run-quarterly-client-statements-migration.ts` | `npm run db:migrate:quarterly-client-statements` | Tables: `quarterly_statement_runs`, `quarterly_statement_recipients`, `quarterly_statement_ledger_snapshots`, `quarterly_statement_audit_events` |

**Prisma:** models in `prisma/schema.prisma` (`QuarterlyStatement*`).

**UAT after apply:** `npm run uat:quarterly-statements:core`, `uat:quarterly-statements:rbac`, `uat:quarterly-statements:approve`

**Deploy after apply:** `python scripts/deploy_vps.py`

---

## Deal Execution Pack

| Status | **APPLIED** (2026-07-03 — dev `nts`, prod `client1_db`, demo `demo_env`) |

| # | Script | npm command | What it creates |
|---|--------|-------------|-----------------|
| A | `scripts/run-deal-execution-pack-migration.ts` | `npm run db:migrate:deal-execution-pack` | Tables: `deal_execution_packs`, `deal_execution_pack_document_slots`, `deal_execution_pack_documents`, `deal_execution_pack_cps`, `deal_execution_pack_signatures`, `deal_execution_pack_audit_events` |
| B | *(same script)* | — | COA seed if missing: `1502` Investment Asset — Portfolio, `1000` Cash — Bank Operating |

**Prisma:** models in `prisma/schema.prisma` (`DealExecutionPack*`).

**UAT after apply:** `npm run uat:deal-execution-pack:core`, `uat:deal-execution-pack:gate`, `uat:deal-execution-pack:execute`

**Deploy after apply:** `python scripts/deploy_vps.py`

---

## Tax Return Pack

| Status | **APPLIED** (2026-07-03 — dev `nts` local); **PENDING VPS** push + `python scripts/run-tax-return-pack-migration-all-dbs-vps.py` |

| # | Script | npm command | What it creates |
|---|--------|-------------|-----------------|
| A | `scripts/run-tax-return-pack-migration.ts` | `npm run db:migrate:tax-return-pack` | Tables: `tax_return_packs`, `tax_return_pack_reconciliation_lines`, `tax_return_pack_cgt_lines`, `tax_return_pack_ledger_snapshots`, `tax_return_pack_line_overrides`, `tax_adjustment_rules`, `tax_return_pack_audit_events` |
| B | *(same script)* | — | COA seed if missing: `5500` Corporate Tax Expense, `2210` Corporate Tax Liabilities — ZIMRA; ZIMRA adjustment rule seeds |

**Prisma:** models in `prisma/schema.prisma` (`TaxReturnPack*`, `TaxAdjustmentRule`).

**UAT after apply:** `npm run uat:tax-return-pack:core`, `uat:tax-return-pack:signoff`, `uat:tax-return-pack:preflight`

**Deploy after apply:** `python scripts/deploy_vps.py`

---

## Other features (already applied — reference only)

| Feature | npm command | Notes |
|---------|-------------|-------|
| Investment Memo Editing | `db:migrate:investment-memo-editing` | Applied previously |
| LP Portal | `db:migrate:lp-portal` | Applied previously |
| Fund Performance Reporting | `db:migrate:fund-performance-reporting` | Applied previously |
| Street Exchange Rate Display | `db:migrate:street-exchange-rate-display` | Applied previously |

## Payroll V6 Configuration (migration files present; apply status unverified)

These schema changes accompany the Pay Groups and Earnings & Deductions configuration work. The Prisma schema changes and an idempotent runner are present on the Payroll branch. This task did not run them against any environment. Treat their database status as **unverified** until the runner has checked dev (`nts`), prod (`client1_db`), and demo (`demo_env`).

| Migration file | Schema change |
|---------------|--------------|
| `prisma/migrations/20261028143000_payroll_pay_group_currencies/migration.sql` | Adds `payroll_pay_group_currencies` for currencies enabled in each pay group and backfills each existing group's legacy `currency_code`. |
| `prisma/migrations/20261028150000_payroll_component_gl_mapping/migration.sql` | Adds nullable `gl_account_id` mappings to `allowance_types` and `deduction_types`. |
| `prisma/migrations/20261028160000_payroll_earning_calculation/migration.sql` | Adds `calculation_method` (default `FIXED`) and nullable `calculation_rate` to `allowance_types`. |

**Runner:** `npm run db:migrate:payroll-configuration`; use `npm run db:migrate:payroll-configuration -- --check` to verify the tables and columns without changing the database. The runner uses `information_schema` guards, adds the pay-group currency foreign key with cascading updates/deletes as declared in Prisma, and backfills each existing pay group's legacy `currency_code` idempotently. It does not create a foreign key for `gl_account_id`; the Prisma fields are nullable scalar mappings without a declared relation.

**Production migration checklist (not run):** deploy the matching API/schema code first; take the normal database backup; run the named idempotent migration commands against the approved production environment in this order: `npm run db:migrate:payroll-configuration`, `npm run db:migrate:payroll-reports`, and `npm run db:migrate:payroll-access-policies`; then run all three again with `-- --check` and confirm the Payroll page workflows. The runners verify required tables and foreign keys through `information_schema`. Do not use `prisma migrate` or `prisma db push` for these changes. Production apply status remains **not run / unverified**.

## Accounting expense document links

**Migration:** `scripts/run-accounting-expense-attachments-migration.ts`, run with `npm run db:migrate:accounting-expense-attachments`. It adds nullable `accounting_documents.expense_id`, its lookup index, and a cascading foreign key to `expenses.id`. The runner checks the prerequisite `accounting_documents` and `expenses` tables and is idempotent. Use `npm run db:migrate:accounting-expense-attachments -- --check` for a read-only schema check. Apply `npm run db:migrate:accounting-documents` first only if the document table is absent; do not run blanket migrations or seeds. Production apply status is **not run / unverified**.

The Accounting consolidation workflow, bulk expense/inventory import, bank reconciliation, and the Payroll employment/training API changes in this integration add no further Prisma schema migrations. Verify this against `prisma/schema.prisma` in the merged release before deployment.

## Payroll Training and Compliance

**No schema migration required for the 2026-10-29 Training and Compliance work.** The existing `training_courses`, `training_assignments`, and `employee_certifications` tables were already available. Live API UAT created a uniquely marked temporary course and certification, verified the course on a subsequent list read and the renewed expiry on a subsequent certification detail read, then removed the temporary certification and course. No test records remain.

## Payroll Roles and Access Control

**Migration:** `scripts/run-payroll-access-policies-migration.ts` creates the Payroll-only role policy, immutable permission version, and assignment tables. Applied to the isolated local dev database on 2026-10-29 using `npm run db:migrate:payroll-access-policies`; verify with `npm run db:migrate:payroll-access-policies -- --check`. The idempotent runner checks required tables and foreign keys through `information_schema`. These policies overlay `payroll.*` permissions only; the platform `Role` and its grants remain unchanged. Production remains unapplied.

---

## Changelog

| Date | Feature | Action |
|------|---------|--------|
| 2026-06-28 | Cap Table Management | Migration script added; **not run** — server unreachable |
| 2026-06-17 | Cap Table Management | **Applied** on nts, client1_db, demo_env; idempotent re-run confirmed on dev |
| 2026-06-17 | Fundraising LP Pipeline | **Applied** on nts, client1_db, demo_env |
| 2026-06-17 | Quarterly Client Statements | Migration script added; **not run** yet |
| 2026-07-03 | Deal Execution Pack | **Applied** on nts, client1_db, demo_env |
| 2026-07-03 | Tax Return Pack | **Applied** on dev `nts` (local); VPS migrate pending code push |
| 2026-10-29 | Payroll Training and Compliance | Live create/list and certification renewal persistence verified; no schema migration required; temporary UAT records removed |
| 2026-10-29 | Payroll Roles and Access Control | Additive local dev migration applied with idempotent Payroll access policy runner; production remains unapplied |
| 2026-10-29 | Payroll V6 Configuration | Three schema changes documented above with idempotent TypeScript runner and check mode; production remains unapplied |
| 2026-10-29 | Accounting expense document links | Idempotent runner and check mode added; production remains unapplied |
