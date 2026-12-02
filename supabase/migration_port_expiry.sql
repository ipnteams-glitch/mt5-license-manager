-- Per-port expiry (optional).
-- Effective expiry = min(ports.expiry_date, members.expiry_date):
-- a port can never outlive the member's package.
--
-- Run once in Supabase SQL Editor BEFORE deploying the code that writes this column.

ALTER TABLE ports ADD COLUMN IF NOT EXISTS expiry_date TIMESTAMPTZ;

COMMENT ON COLUMN ports.expiry_date IS
  'Optional per-port expiry; effective expiry is min(this, members.expiry_date). NULL = follow package.';
