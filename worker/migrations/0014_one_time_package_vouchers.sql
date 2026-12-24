-- One-time customer voucher confirmation before any package reaches RouterOS.
PRAGMA foreign_keys = ON;

ALTER TABLE customer_packages ADD COLUMN voucher_confirmed_at TEXT;

-- Existing purchases were already paid under the previous flow; preserve their activation eligibility.
UPDATE customer_packages SET voucher_confirmed_at = COALESCE(started_at, created_at) WHERE voucher_confirmed_at IS NULL;

CREATE TABLE IF NOT EXISTS package_vouchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL,
  purchase_reference TEXT NOT NULL UNIQUE,
  voucher_hash TEXT NOT NULL UNIQUE,
  voucher_ciphertext TEXT NOT NULL,
  voucher_iv TEXT NOT NULL,
  consumed_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_id) REFERENCES customer_packages(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_package_vouchers_customer
  ON package_vouchers(customer_id, created_at DESC);

CREATE TRIGGER IF NOT EXISTS prevent_unconfirmed_package_router_job
BEFORE INSERT ON router_jobs
WHEN json_valid(NEW.payload_json)
 AND json_extract(NEW.payload_json, '$.customer_package_id') IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM customer_packages cp
   WHERE cp.id = CAST(json_extract(NEW.payload_json, '$.customer_package_id') AS INTEGER)
     AND cp.voucher_confirmed_at IS NOT NULL
 )
BEGIN
  SELECT RAISE(ABORT, 'package_voucher_confirmation_required');
END;
