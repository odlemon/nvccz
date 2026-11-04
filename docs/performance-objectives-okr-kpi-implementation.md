# Objectives, OKRs, and KPI governance implementation

## Scope and requirement map

| Requirement | Implementation | Verification state |
| --- | --- | --- |
| Objectives list uses live owners, progress, confidence, dates, status, and parent-child results | Performance goal loader maps API values; Objectives list uses live goal rows and filters | Code updated; browser workflow pending |
| Create objective and child key result | Existing goal create action now sends parent objective and timing/ownership fields | Code updated; API write not run here |
| Persisted check-ins and history | Objective detail loads check-in history and submits check-ins to the existing goal check-in endpoint | Code updated; browser workflow pending |
| Objective evidence | Objective detail exposes a file upload control using the existing base64 attachment endpoint; 10 MB client cap | Code updated; upload/read-back not verified |
| KPI analytics | Page reads registry analytics endpoint; backend shares reverse/positive achievement calculation and respects historical month data | Regression test added; test run pending |
| Governed KPI wizard and lifecycle | Six-step definition, calculation, source, thresholds, ownership, review; draft, submit, approve, reject, retire, reinstate | Code updated; browser workflow pending |
| KPI wizard metadata persistence | Optional `performance_metadata` JSON column with idempotent SQL migration | Migration created; not applied (database target unavailable) |
| Branded PDF, Excel, and CSV | Export sends filtered live rows through the existing performance export bridge | Code path present; browser downloads not verified |
| Search, filters, pagination | Objectives filters and KPI registry filters/pagination use live loaded rows | Code updated; browser workflow pending |

## Database change

`scripts/sql/performance_kpi_definition_metadata.sql` adds nullable `kpis.performance_metadata`.
The migration has not been applied. The current shell/worktree has no `DATABASE_URL`, and this
Performance database is shared. Inspect the intended DB/schema and column state before running
the script. KPI registry create/update calls that include definition metadata require the column.

## Remaining verification

1. Apply the SQL migration only after confirming the target database and checking whether the
   column already exists.
2. Run the backend `PerformanceKpiRegistryService` regression test and frontend type check.
3. Use an authenticated browser to create/filter/check in/upload evidence, create and submit a
   KPI, exercise approval/rejection, and download each export format.
4. Confirm the runtime attachment list reflects newly uploaded evidence after the API round trip.

No production deployment or shared database writes were performed as part of this change.
