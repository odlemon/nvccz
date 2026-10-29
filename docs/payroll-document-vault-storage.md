# Payroll Document Vault media storage

The Payroll and HR Document Vault receives files at `POST /api/payroll/documents`, forwards each file to the configured media upload service, and stores the resulting media path and URL with the vault record. Downloads are served through the authenticated and audited Payroll API; the browser is not given the underlying storage URL.

## Local development and UAT

The API can use the local upload mock on port `3050` when the default remote uploader is unreachable. The mock is a development convenience and stores files under `api/storage/local-upload-mock`; it is not durable production storage. Keep the upload mock and API running when exercising uploads locally.

## Production deployment requirement

Before deploying Payroll Document Vault, configure the production API with the production media service values:

- `REMOTE_UPLOAD_SERVICE_URL`: production upload endpoint, including `/upload`.
- `REMOTE_MEDIA_INTERNAL_BASE`: API-reachable base URL for the same durable media store, normally ending in `/uploads`.
- `REMOTE_MEDIA_BASE_URL`: externally reachable API public-media base when the frontend and API are on separate origins; it must route through the API's guarded media proxy as configured by the deployment.

The upload endpoint and media download base must address the same persistent storage volume. Verify a small authenticated Payroll vault upload, confirm the API creates the register record, then download that document through `/api/payroll/documents/:id/download` and compare its bytes before marking deployment ready. Do not point production at `127.0.0.1:3050` or rely on the development fallback; production now fails closed when the configured remote upload service is unavailable. No production environment values are committed to this repository.
