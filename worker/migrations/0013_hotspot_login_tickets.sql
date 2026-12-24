PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS hotspot_login_tickets (
  ticket_hash TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  router_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
  FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_hotspot_login_tickets_expiry
  ON hotspot_login_tickets(expires_at, consumed_at);
