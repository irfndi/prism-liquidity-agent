CREATE TABLE IF NOT EXISTS web_wallets (
  user_id TEXT PRIMARY KEY REFERENCES web_users(id),
  pubkey TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS web_wallet_nonces (
  nonce TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES web_users(id),
  domain TEXT NOT NULL,
  uri TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wallet_nonces_expiry ON web_wallet_nonces(expires_at_ms);
