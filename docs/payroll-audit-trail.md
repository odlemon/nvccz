# Payroll Audit Trail

## Implementation status

- `GET /api/payroll/audit` reads the existing append-only `payroll_audit_events` table and supports paging, text search, event class, actor/role, date range, action, entity type, and reference filters. The response includes total counts and class/actor metrics from the database.
- The Payroll router records matched `POST`, `PUT`, `PATCH`, and `DELETE` requests, including failed and denied attempts. The Payroll compliance router uses the same recorder. Individual sensitive-record reads are recorded for employee, run, payslip, input-batch, and vault-document detail/download endpoints.
- Events record route, status, elapsed time, actor/role, entity reference, and a short allowlisted business label. Request bodies, credentials, salary values, and arbitrary query strings are not copied into audit detail.
- Existing controller events for payroll-run lifecycle, employee provisioning, and vault file access retain their richer action/detail records and suppress the generic duplicate on successful requests.
- The application-level immutability guard continues to reject audit edits/deletes and arbitrary audit writes. The only write exception is the exact, permission-checked `POST /api/payroll/audit/export` endpoint, which appends an export event to `payroll_audit_events`.
- Client-side PDF, Excel, and CSV exports use the Payroll letterhead exporter. Audit exports are recorded as an `AUDIT_EVIDENCE_EXPORTED` event after the file is created.
- The UI shows database-backed event metrics, loading rows, formatted event classes/actions, actual detail modals, advanced filters, server pagination, and three branded export formats. The old “Verify ledger hash” claim/button has been removed; this table does not implement a hash-chain verifier.

## Database and migration

This work reuses `payroll_audit_events` and `npm run db:migrate:payroll-v6-audit-table`, introduced with the Payroll audit store. No schema change or new migration is required for the paging/filtering/automatic route recorder because it uses existing table columns and indexes. Verify that the targeted audit-table migration has been run in each environment before enabling the updated API. Production was not changed.

## Verification checklist

- [x] API list returns stable pages, totals, filtered rows, and aggregate counts; verified against the live dev ledger (122 events before export-format checks).
- [ ] Create/update/delete and approval/release requests appear once with actor, class, record, and response outcome.
- [ ] Sensitive detail and vault/payslip downloads are recorded without duplicating existing rich events.
- [x] Advanced actor and class filters, clear, row details, and pagination work in the signed-in isolated Payroll browser.
- [x] PDF, Excel, and CSV download the currently filtered audit set through the Payroll letterhead exporter; all three export actions were confirmed in the audit log.
- [x] API TypeScript check, Payroll runtime JavaScript syntax check, and API/UI `git diff --check` pass. The repo-wide UI TypeScript check still fails on pre-existing errors in unrelated modules; a Payroll-file-only scan returned no matching type errors.

Browser verification also exposed and fixed a SQL portability issue: `sensitive` is a reserved MySQL alias, so the aggregate now uses `sensitive_events` internally and maps it to the `sensitive` response field.
