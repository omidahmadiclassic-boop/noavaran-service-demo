CREATE TABLE IF NOT EXISTS service_requests (
  id BIGSERIAL PRIMARY KEY,
  customer_name VARCHAR(160) NOT NULL,
  phone VARCHAR(40) NOT NULL,
  service VARCHAR(200) NOT NULL,
  city VARCHAR(120),
  description TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'new',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS service_requests_created_at_idx ON service_requests(created_at DESC);
CREATE INDEX IF NOT EXISTS service_requests_status_idx ON service_requests(status);
