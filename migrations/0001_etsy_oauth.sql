-- TagPulse AI — Etsy OAuth foundation (Phase 1A)
--
-- Adds exactly two NEW tables. It does not alter, drop, read or write any
-- existing table. Safe to run more than once (IF NOT EXISTS).
--
-- NOT applied automatically: run it manually in the Cloudflare D1 console
-- only after review.
--
-- All *_at columns are Unix time in SECONDS.
-- No column ever holds a plaintext token or PKCE verifier.

-- Short-lived record of an OAuth flow that has started but not finished.
CREATE TABLE IF NOT EXISTS etsy_oauth_states (
  state_hash          TEXT    NOT NULL PRIMARY KEY, -- SHA-256 of "state"
  user_id             TEXT    NOT NULL,             -- Supabase user id
  binding_hash        TEXT    NOT NULL,             -- SHA-256 of the browser cookie value
  verifier_ciphertext TEXT    NOT NULL,             -- encrypted PKCE code_verifier
  verifier_iv         TEXT    NOT NULL,
  key_version         INTEGER NOT NULL,
  created_at          INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  consumed_at         INTEGER                       -- set when the callback has used it
);

-- One row per connected TagPulse user.
-- PRIMARY KEY user_id   : one Etsy account per TagPulse user.
-- UNIQUE etsy_user_id   : one TagPulse user per Etsy account.
CREATE TABLE IF NOT EXISTS etsy_connections (
  user_id                  TEXT    NOT NULL PRIMARY KEY,
  etsy_user_id             TEXT    NOT NULL UNIQUE,
  access_token_ciphertext  TEXT    NOT NULL,
  access_token_iv          TEXT    NOT NULL,
  refresh_token_ciphertext TEXT    NOT NULL,
  refresh_token_iv         TEXT    NOT NULL,
  key_version              INTEGER NOT NULL,
  access_expires_at        INTEGER NOT NULL,
  scopes                   TEXT    NOT NULL DEFAULT '',
  status                   TEXT    NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'reconnect_required')),
  token_version            INTEGER NOT NULL DEFAULT 1, -- increases on every token write
  refresh_lock_id          TEXT,                       -- set while one refresh is running
  refresh_lock_expires_at  INTEGER,
  connected_at             INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL
);
