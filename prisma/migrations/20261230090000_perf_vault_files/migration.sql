-- Document Vault: uploaded files kept with a checksum, one per document version. Additive only.
CREATE TABLE IF NOT EXISTS performance_document_files (
  document_id VARCHAR(191) NOT NULL,
  version_no  INT          NOT NULL,
  file_name   VARCHAR(255) NOT NULL,
  mime        VARCHAR(128) NOT NULL,
  size_bytes  INT          NOT NULL,
  sha256      CHAR(64)     NOT NULL,
  content     LONGBLOB     NOT NULL,
  PRIMARY KEY (document_id, version_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
