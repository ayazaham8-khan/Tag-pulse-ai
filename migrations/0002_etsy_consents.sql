-- TagPulse AI — Etsy consent records (Phase 1C)
--
-- Adds exactly one NEW table and one index. It does not alter, drop, read or
-- write any existing table. Safe to run more than once (IF NOT EXISTS).
--
-- NOT applied automatically: run it manually in the Cloudflare D1 console,
-- BEFORE the Phase 1C code is deployed.
--
-- All *_at columns are Unix time in SECONDS.
-- Rows are an audit history: they are marked withdrawn, never deleted by code.
-- A row is valid only if it has the CURRENT consent version and scope and
-- withdrawn_at IS NULL (see functions/_shared/etsy-consent.js).

CREATE TABLE IF NOT EXISTS etsy_consents (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           TEXT    NOT NULL CHECK (length(user_id) > 0),
  consent_version   TEXT    NOT NULL CHECK (length(consent_version) > 0),
  disclosed_scopes  TEXT    NOT NULL,
  accepted_at       INTEGER NOT NULL,
  withdrawn_at      INTEGER,
  withdrawal_reason TEXT    CHECK (withdrawal_reason IN ('disconnect','user_request','rollback')),
  CHECK ((withdrawn_at IS NULL) = (withdrawal_reason IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_etsy_consents_active
  ON etsy_consents (user_id, consent_version) WHERE withdrawn_at IS NULL;
