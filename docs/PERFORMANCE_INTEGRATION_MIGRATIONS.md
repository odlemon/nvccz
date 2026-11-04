# Performance Integration Migration Notes

Date prepared: 2026-11-03

## Scope and branch integration

- Backend feature branch: `codex/performance-backend`
- Backend integration parent: `staging`
- Frontend feature branch: `codex/performance-module`
- Frontend integration parent: `staging-accounting-payroll-sweep`

This note records the Performance schema additions needed by the integrated backend and the production preflight. Production schema inspection was read-only on 2026-11-03; no production DDL has been applied.

## Local schema inspection

A read-only recheck on 2026-11-03 used the configured local connection in `C:\Users\lysp\Downloads\nvccz\.env` (`127.0.0.1:3306/arcus_dev`). The currently running MySQL instance is shared with Procurement UAT. It contains the base tables `kpis`, `performance_reviews`, and `timesheet_entries`, but the following Performance integration additions are absent:

- `kpis.performance_metadata`
- `performance_reviews.reviewMeetingAt`, `employeeSignedOffAt`, and `managerSignedOffAt`
- `performance_review_nominations`
- `timesheet_entries.entry_source`
- `timesheet_audit_events`

`roles.code` is present. A previous 2026-11-02 inspection recorded the Performance objects as present; the latest configured database no longer matches that snapshot, so use the current state above for planning. No schema changes were applied during this recheck. The shared Procurement UAT database was left unchanged.

## SQL changes and application order

1. **KPI governed metadata** - `scripts/sql/performance_kpi_definition_metadata.sql`
   - Adds nullable JSON column `kpis.performance_metadata` if absent.
   - This script is idempotent and preserves existing KPI rows.

2. **Performance Review workflow** - `scripts/sql/performance_review_workflow.sql`
   - Adds the meeting, employee sign-off and manager sign-off timestamps to `performance_reviews`.
   - Creates `performance_review_nominations` with its unique key, indexes and user/review foreign keys.
   - The SQL file is a reference DDL and is not safe to replay as-is when some objects already exist. `scripts/apply-performance-review-workflow-migration.cjs` checks the explicitly configured local database and applies only missing objects; it refuses non-local databases. For any later production release, first inspect each column and the table, then prepare/run a reviewed idempotent DDL script against the confirmed production schema.

3. **Timesheet audit/source** - `scripts/sql/timesheets_audit_source_policy.sql`
   - Adds `timesheet_entries.entry_source` with default `MANUAL` if absent.
   - Creates `timesheet_audit_events` and its indexes/foreign keys if absent.
   - `scripts/apply-timesheets-audit-source-migration.cjs` is local-only and refuses non-local databases.

For the production release, use the reviewed direct-SQL bundle `scripts/sql/performance_integration_production.sql`. It conditionally adds each missing column and creates the two missing tables. Do not use the local-only Node apply scripts against production.

Apply in the order above after backing up the target database and confirming the expected database name/schema. Regenerate Prisma Client and validate the API after the DDL. Do not use `prisma migrate deploy` for these hand-authored changes.

## Required production schema and release steps

The backend schema diff from the integration base requires these production objects if they are not already present:

| Object | Required definition |
| --- | --- |
| `kpis.performance_metadata` | Nullable `JSON` column. |
| `performance_reviews.reviewMeetingAt` | Nullable `DATETIME(3)` column. |
| `performance_reviews.employeeSignedOffAt` | Nullable `DATETIME(3)` column. |
| `performance_reviews.managerSignedOffAt` | Nullable `DATETIME(3)` column. |
| `performance_review_nominations` | Table with the declared primary key, unique `(reviewId, nomineeUserId)`, nominee/status index, and review/user foreign keys in `performance_review_workflow.sql`. |
| `timesheet_entries.entry_source` | `VARCHAR(16) NOT NULL DEFAULT 'MANUAL'`. |
| `timesheet_audit_events` | Table with the declared primary key, timesheet/actor indexes, and timesheet/user foreign keys in `timesheets_audit_source_policy.sql`. |

Before a production release:

1. Take and verify a restorable backup. Confirm the production host, database, and schema through the approved change process.
2. Inspect `information_schema` for every listed column, table, index, and foreign key. The 2026-11-03 read-only preflight of `nvccz_prod` (MySQL 8.0.46) found all seven Performance additions absent and `roles.code` present. The existing base tables are InnoDB with `utf8mb4_unicode_ci`; referenced IDs are `VARCHAR(191)`.
3. Apply `scripts/sql/performance_integration_production.sql` to the selected `nvccz_prod` database only after a verified backup. It adds only the missing columns/tables and emits readback queries. Do not execute `performance_review_workflow.sql` as-is: its `ALTER TABLE ... ADD COLUMN` statements fail if any of those columns already exist. The local-only apply scripts reject non-local databases and are not production migration runners.
4. Verify the resulting column types/defaults, unique/index definitions, and foreign-key targets. Compare the live schema with `prisma/schema.prisma` before application release.
5. Build the API image so its Dockerfile runs `prisma generate` and TypeScript compilation. Deploy only the production API and staff UI services; do not rebuild or restart the dev stack or other portals for this Performance release. Keep `RUN_SEED=0` on the production API so a restart does not reset the bootstrap administrator password.
6. Smoke-test API health and authenticated staff access, then verify KPI metadata, review nominations/sign-offs, and timesheet audit/source behavior. Keep the database backup until these checks pass.

Risks: partially applied schemas require per-object inspection; blind replay can fail or create an inconsistent release. The review workflow SQL is not idempotent. The guarded local scripts are intentionally limited to `arcus_dev`; changing those guards to target production is not part of this task.

## Production deployment record

Production release was performed on 2026-11-03 from the integration worktree commits listed above. The selected target was `nvccz_prod` on the NTS production host. No production Git push was made.

- Deployed source refs (API, then UI): `264aeaef1d25384a03d592afc9fc2e2e2eb1bb8c` and `a1ca9aac92d1272558a768264d20a17bd93f038c`.
- A database backup was written to `/var/www/projects/nvccz/backups/nvccz_prod-pre-performance-20261103T1842Z.sql.gz` before DDL. `gzip -t` passed; the file was nonempty (about 725 KiB).
- The direct-SQL bundle `scripts/sql/performance_integration_production.sql` was verified against SHA-256 `844a6b98b136de56681f343e5879f48da7fd0d80b830cc086b3047f579f39540` and applied to `nvccz_prod` with the MySQL CLI. Readback confirmed all seven required objects, column definitions/default, indexes, and foreign-key targets.
- API and staff UI source trees and pre-release images were preserved under `/var/www/projects/nvccz/.deploy-backups/performance-20261103T1846Z/`. Only the production `api` and `ui-staff` containers were recreated. MySQL, upload, and the other portal containers were left running.
- Production images: API `sha256:02b497721a78c2f4845eb315809bee4c89376fb642f9ee743519ddf685658976`; staff UI `sha256:a6d29cdbe6287ca6c58bf161ea6281528ab1a857708190b6ab9f372ad17b28af`.
- The production Compose configuration already had `RUN_SEED=0`; no production seed was run and the setting prevents API restart from resetting the bootstrap password.
- The production `DEPLOYED_SHAS` marker was updated to `264aeaef a1ca9aac` (API, then UI); its previous contents were copied into the release backup directory first.
- API health and staff `/login` both returned HTTP 200 after rollout. The API, staff UI, MySQL, and upload containers were all healthy at the last container-health check.
- Headless Playwright loaded the production login page and submitted the credentials in the local-only production credential document. `POST /api/auth/login` returned HTTP 401. A read-only database check confirmed the documented email exists, but its documented password was rejected. Authenticated Performance routes and workflows therefore remain **unverified**. No production user was created, password reset, or seed operation performed.
- The UI image build compiled and generated all 413 static pages; this repository's Next build skips type and lint validation. The API's first parallel build hit the 4 GB Node heap limit. A serial API build with temporary `NODE_HEAP_MB=8192` completed Prisma generation, TypeScript compilation, and image packaging.

The schema migration and service deployment are complete. Production acceptance remains incomplete until a valid authorized staff login is provided and the authenticated Performance flows are checked in a browser. Preserve the database dump and pre-release images/source directories until those checks pass.

## Verification evidence

- Read-only local schema recheck on 2026-11-03 found the listed Performance additions absent from the shared local `arcus_dev` database; no local DDL was applied.
- Read-only production preflight on 2026-11-03 confirmed `nvccz_prod`, MySQL 8.0.46, all seven additions absent, and compatible InnoDB / `VARCHAR(191)` base tables. The listed production DDL was then applied and read back successfully.
- Backend `tsc --noEmit` passed on the Performance worktree.
- Prisma schema validation passed with `DATABASE_URL` loaded from the local development configuration.
- Frontend production build passed (413 static pages; type and lint validation were skipped by the Next build configuration). A separate whole-frontend TypeScript check reported 814 project diagnostics, including 162 in existing Performance paths; none were in the 17 files changed by this integration.


## Cross-module production preflight - 2026-11-05

This is a read-only schema and service check before the next code release. It does not replace the historical Performance deployment record above.

- The live marker before this release was API `264aeaef` and staff UI `a1ca9aac`. The production API, staff UI, MySQL, upload service, and other portal containers reported healthy. The production Compose file has `RUN_SEED=0`.
- The API container confirmed database `nvccz_prod` on MySQL `8.0.46`.
- All Performance schema objects required by the integrated Prisma model were present: governed KPI metadata; review meeting/sign-off columns and nomination table constraints; timesheet entry provenance and audit table constraints; alert rule/deduplication/SLA columns; and goal-progress journal columns.
- The Portfolio document/request tables, their foreign keys, and capital-call approval metadata columns were present.
- Accounting runtime tables used by jobs, reconciliation statements, payment runs, expenses, and settings were present. Payroll access role/assignment/version tables and Procurement access role/assignment tables were present. Audit log immutability triggers were present, including the corrected update comparison.
- Production has `Payroll Administrator`, `Payroll Manager`, and `HR Manager` role rows. A read-only permission check found their expected Payroll permission entries even though these legacy role rows have no role code; the updated manual SQL now also matches them by normalized role name.

### Production migration actions for this integration

The only schema delta in the current staged backend integration is the Portfolio company document/request tables and capital-call workflow metadata. The live production readback confirms those objects already exist. The Performance runtime-column repair SQL also matches columns already present in production.

**Pending production DDL: none found for the current integration schema.** No SQL was applied during this preflight, and `prisma migrate deploy` was not run. Do not replay a migration merely because its file is in the repository; inspect the target objects first.

The uncommitted local `scripts/sql/accounting-runtime-schema-repair-20261104.sql` was not used: its declared Accounting tables already exist in production, and it also writes a synthetic `_prisma_migrations` row. That script is not needed for this release and should not be run as a blanket repair.

The Payroll role-name matching updates are data SQL, not schema DDL. Production already returned the expected Payroll permissions for the three named roles, so the SQL does not need to be replayed for this release. The updated scripts are retained for databases that still need the role-name fallback.

After the code release, repeat the object-level readback and update this guide with the deployed source revisions and browser/API verification results. Keep the existing database and image backups until acceptance is complete.
