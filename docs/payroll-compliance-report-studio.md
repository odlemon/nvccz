# Payroll Compliance Report Studio

`GET /api/payroll/reports` returns the permission-checked report catalogue, a paginated list of saved snapshots, and counts from `payroll_report_runs`. `POST /api/payroll/reports/generate` creates an immutable snapshot for a supported report type and date range. Both routes are in `payrollRoutes.ts`; viewing requires `payroll.reports.view` or `payroll.reports.manage`, and generation requires `payroll.reports.manage`.

Supported snapshots are Payroll Summary, P4 Statutory Schedule, NSSA Contribution Schedule, Payroll Audit Activity, and Training and Certification Compliance. Payroll/statutory rows derive from completed `PayrollRun` / `EmployeePayroll` / `PayrollDeduction` records; audit activity derives from `AuditLog`; compliance status comes from `EmployeeCertification`. The Studio keeps no fabricated template, delivery, deadline, or approval metrics. Empty results are reported as empty.

## Database migration

The migration creates `payroll_report_runs`, an append-only snapshot table; it seeds no records. This repository's shared development database has a Prisma migration history that differs from the local migration folder, so the targeted migration uses the repository's existing idempotent Payroll migration-script convention instead of `prisma migrate deploy`.

```powershell
npm run db:migrate:payroll-reports
```

The standalone SQL equivalent is in `prisma/migrations/20261029100000_payroll_report_runs/migration.sql`. Run the targeted migration in each target environment before deploying the API. Production has not been changed as part of this work.

PDF, Excel, and CSV are generated client-side from the immutable saved rows using the Payroll letterhead/export service. The exporter selects Matanho branding locally and NVCCZ branding in production, and excludes database IDs.
