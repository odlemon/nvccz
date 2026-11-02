# Performance Integration Migration Notes

Date prepared: 2026-11-02

## Scope and branch integration

- Backend feature branch: `codex/performance-backend`
- Backend integration parent: `staging`
- Frontend feature branch: `codex/performance-module`
- Frontend integration parent: `staging-accounting-payroll-sweep`

This note records the Performance schema additions needed by the integrated backend. It is not approval to apply production DDL. No production database was inspected or changed as part of this integration.

## Local schema inspection

Read-only inspection of local `arcus_dev` on 2026-11-02 confirmed these objects already exist:

- `kpis.performance_metadata`
- `performance_reviews.reviewMeetingAt`
- `performance_reviews.employeeSignedOffAt`
- `performance_reviews.managerSignedOffAt`
- `performance_review_nominations`
- `timesheet_entries.entry_source`
- `timesheet_audit_events`

No local migration was applied during integration preparation. The Prisma schema additions match the inspected local objects.

## SQL changes and application order

1. **KPI governed metadata** — `scripts/sql/performance_kpi_definition_metadata.sql`
   - Adds nullable JSON column `kpis.performance_metadata` if absent.
   - This script is idempotent and preserves existing KPI rows.

2. **Performance Review workflow** — `scripts/sql/performance_review_workflow.sql`
   - Adds the meeting, employee sign-off and manager sign-off timestamps to `performance_reviews`.
   - Creates `performance_review_nominations` with its unique key, indexes and user/review foreign keys.
   - The SQL file is a reference DDL and is not safe to replay as-is when some objects already exist. `scripts/apply-performance-review-workflow-migration.cjs` checks the explicitly configured local database and applies only missing objects; it refuses non-local databases. For any later production release, first inspect each column and the table, then prepare/run a reviewed idempotent DDL script against the confirmed production schema.

3. **Timesheet audit/source** — `scripts/sql/timesheets_audit_source_policy.sql`
   - Adds `timesheet_entries.entry_source` with default `MANUAL` if absent.
   - Creates `timesheet_audit_events` and its indexes/foreign keys if absent.
   - `scripts/apply-timesheets-audit-source-migration.cjs` is local-only and refuses non-local databases.

Apply in the order above after backing up the target database and confirming the expected database name/schema. Regenerate Prisma Client and validate the API after the DDL. Do not use `prisma migrate deploy` for these hand-authored changes.

## Production status

Production schema state is **unknown and intentionally unchanged**. Before a production release, compare the live columns/tables with this list and apply only missing DDL through the approved production change process. Do not replay the Performance Review reference SQL blindly. No production migration, deployment, push or seed was performed for this task.

## Verification evidence

- Read-only local schema inspection confirmed every listed object on 2026-11-02.
- Backend `tsc --noEmit` passed on the Performance worktree.
- Prisma schema validation passed with `DATABASE_URL` loaded from the local development configuration.
- Frontend-wide typecheck has existing project diagnostics; the changed Performance TypeScript files had no diagnostics. See the integration handoff for the remaining check limitation.
