# Portfolio module local database migration

The Portfolio changes add capital-call draft/approval metadata and two portfolio-company document tables. Use the direct MySQL script `scripts/sql/portfolio_module_20261104.sql` for the local database. Do not run `prisma migrate deploy` or the Prisma-based migration wrappers for this change.

## Included schema changes

- `capital_calls`: add purpose, submitter, approval and rejection fields; change the default status for new rows to `DRAFT`. Existing rows and statuses are retained.
- `portfolio_company_documents`: document metadata, storage location, company/uploader foreign keys and query indexes.
- `portfolio_company_document_requests`: requested-document workflow rows, company/requester foreign keys and query indexes.

## Local application steps

1. Confirm the selected local database is the populated NVCCZ development database; the script prints the selected database and refuses to run unless the existing `capital_calls`, `portfolio_companies`, and `users` tables are present.
2. Back up the local database using the established local backup procedure.
3. Run `scripts/sql/portfolio_module_20261104.sql` directly with the MySQL client against that database. Do not put credentials in command-line arguments or logs.
4. Confirm both tables, all eight `capital_calls` columns, the `DRAFT` default, four foreign keys, and the declared indexes in `information_schema`.
5. Generate the Prisma client with the backend's normal `prisma:generate` command, then build and exercise the API workflows.

The script is idempotent and checks orphan rows before adding foreign keys. DDL operations commit individually in MySQL; if it stops partway through, inspect the database and rerun the same script after correcting the reported condition.

## Local application status

On 4 November 2026, the script was executed directly against the verified local `arcus_dev` database through `127.0.0.1:3307`. The required tables, columns, default, indexes and foreign keys were already present; the script completed idempotently, and exact row counts for the affected and referenced tables were unchanged. No production database was contacted.

## Production status

No production database was contacted or changed for this integration. The same reviewed SQL can be applied in a separately authorized production rollout after a production backup and target-database verification. Do not run blanket migrations or seeds.
