-- Migration for the existing Noavaran Service PostgreSQL schema.
-- Core tables (customers, services, service_requests, request_status_history)
-- are created by the original hosting schema and are intentionally not recreated here.
CREATE TABLE IF NOT EXISTS request_attachments (
  id UUID PRIMARY KEY,
  request_id BIGINT NOT NULL REFERENCES service_requests(id) ON DELETE CASCADE,
  original_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  size_bytes BIGINT NOT NULL,
  storage_name VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS request_attachments_request_id_idx
  ON request_attachments(request_id);
