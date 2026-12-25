-- Migration: Non-Custodial Sign-In With Solana (SIWS, CAIP-122) + RFC 8628 Device Flow (#896 Phase 2A)
-- Created: 2026-12-26
--
-- * auth_sessions stores scoped bearer sessions by SHA-256 token hash only
--   (raw tokens are never persisted; the hash is returned once at issue time).
-- * auth_device_codes drives the RFC 8628 device authorization grant.
-- * auth_nonces holds single-use 60s SIWS nonces consumed atomically on verify.

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  subject_pubkey TEXT NOT NULL,
  label TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_subject
  ON auth_sessions(subject_pubkey, created_at);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires
  ON auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS auth_device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  subject_pubkey TEXT,
  session_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_device_codes_user_code
  ON auth_device_codes(user_code);

CREATE INDEX IF NOT EXISTS idx_auth_device_codes_expires
  ON auth_device_codes(expires_at);

CREATE TABLE IF NOT EXISTS auth_nonces (
  nonce TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  uri TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_nonces_expires
  ON auth_nonces(expires_at_ms);
