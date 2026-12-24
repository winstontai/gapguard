-- Accounts. Everything personal gets an owner, with no default, so a query that forgets it fails.
-- User 1 is the person who installed Gap Guard: on a one-person copy they are the only user and never
-- sign in, and whatever was saved before accounts existed is theirs.
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE COLLATE NOCASE,
  password_hash TEXT,
  totp_last_step INTEGER,        -- the last two-factor code used, so one code can't be used twice
  telegram_chat_id TEXT UNIQUE,
  created_ts INTEGER NOT NULL,
  disabled_ts INTEGER
);
INSERT INTO users (id, created_ts) VALUES (1, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

-- Session tokens and one-time codes are stored hashed, so a copy of the database can't be used to sign in.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_ts INTEGER NOT NULL,
  seen_ts INTEGER NOT NULL,
  confirmed_ts INTEGER NOT NULL  -- when the password was last typed in this session
);
CREATE INDEX idx_sessions_user ON sessions (user_id);

CREATE TABLE one_time_codes (
  code_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'reset', 'recovery', 'telegram')),
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE, -- NULL for an invite
  expires_ts INTEGER             -- NULL for recovery codes, which last until used
);
CREATE INDEX idx_one_time_codes_user ON one_time_codes (user_id, kind);

-- Broker sign-ins and two-factor keys, encrypted: see src/users/secrets.ts.
CREATE TABLE secrets (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_ts INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);

CREATE TABLE alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX idx_alerts_user ON alerts (user_id, id);

-- SQLite can't add a required column to a table that has rows, so these are rebuilt.
CREATE TABLE new_settings_overrides (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);
INSERT INTO new_settings_overrides SELECT 1, key, value, updated_at FROM settings_overrides;
DROP TABLE settings_overrides;
ALTER TABLE new_settings_overrides RENAME TO settings_overrides;

CREATE TABLE new_holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  ticker TEXT NOT NULL,
  xstock_ticker TEXT NOT NULL,
  shares REAL NOT NULL,
  added_ts INTEGER NOT NULL,
  removed_ts INTEGER,
  account_id TEXT                -- this user's brokerage_accounts.id, or NULL when entered by hand
);
INSERT INTO new_holdings SELECT id, 1, ticker, xstock_ticker, shares, added_ts, removed_ts, account_id FROM holdings;
DROP TABLE holdings;
ALTER TABLE new_holdings RENAME TO holdings;
CREATE INDEX idx_holdings_user ON holdings (user_id, removed_ts);

-- Two people can connect the same account, a joint one for example, so its id is only unique per user.
CREATE TABLE new_brokerage_accounts (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('snaptrade', 'moomoo')),
  connection_id TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'reconnect', 'pending', 'error')),
  message TEXT,
  as_of TEXT,
  uncovered TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (user_id, id)
);
INSERT INTO new_brokerage_accounts SELECT 1, id, source, connection_id, label, status, message, as_of, uncovered FROM brokerage_accounts;
DROP TABLE brokerage_accounts;
ALTER TABLE new_brokerage_accounts RENAME TO brokerage_accounts;

CREATE TABLE new_hedge_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  xstock_ticker TEXT NOT NULL,
  mint TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('open', 'unwind')),
  usd_amount REAL NOT NULL,
  price_usd REAL NOT NULL,
  gap_pct_at_hedge REAL,
  tx_signature TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed', 'dry-run')),
  triggered_by TEXT,
  notes TEXT
);
INSERT INTO new_hedge_ledger
  SELECT id, 1, ts, xstock_ticker, mint, side, usd_amount, price_usd, gap_pct_at_hedge, tx_signature, status, triggered_by, notes FROM hedge_ledger;
DROP TABLE hedge_ledger;
ALTER TABLE new_hedge_ledger RENAME TO hedge_ledger;
CREATE INDEX idx_hedge_ledger_user_ts ON hedge_ledger (user_id, ts);
CREATE INDEX idx_hedge_ledger_user_ticker_ts ON hedge_ledger (user_id, xstock_ticker, ts);

CREATE TABLE new_hedge_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hedge_id INTEGER NOT NULL REFERENCES hedge_ledger (id) ON DELETE CASCADE,
  step TEXT NOT NULL CHECK (step IN ('deposit', 'borrow', 'sell', 'buyback', 'repay', 'withdraw')),
  status TEXT NOT NULL CHECK (status IN ('started', 'sent', 'confirmed', 'failed')),
  signature TEXT,
  last_valid_block_height INTEGER,
  data TEXT NOT NULL,
  error TEXT,
  started_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);
INSERT INTO new_hedge_steps
  SELECT id, hedge_id, step, status, signature, last_valid_block_height, data, error, started_ts, updated_ts FROM hedge_steps;
DROP TABLE hedge_steps;
ALTER TABLE new_hedge_steps RENAME TO hedge_steps;
CREATE INDEX idx_hedge_steps_hedge ON hedge_steps (hedge_id, id);

CREATE TABLE new_hedge_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_end INTEGER NOT NULL,
  ticker TEXT NOT NULL,
  xstock_ticker TEXT NOT NULL,
  usd_amount REAL NOT NULL,
  shares REAL NOT NULL,
  live_price REAL NOT NULL,
  ref_close REAL NOT NULL,
  gap_pct REAL NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'executing', 'executed', 'failed', 'declined', 'expired', 'withdrawn')),
  blocked_reason TEXT,
  decided_by TEXT CHECK (decided_by IN ('user', 'auto')),
  created_ts INTEGER NOT NULL,
  decided_ts INTEGER
);
INSERT INTO new_hedge_proposals
  SELECT id, 1, session_end, ticker, xstock_ticker, usd_amount, shares, live_price, ref_close, gap_pct, reason, status, blocked_reason, decided_by, created_ts, decided_ts
  FROM hedge_proposals;
DROP TABLE hedge_proposals;
ALTER TABLE new_hedge_proposals RENAME TO hedge_proposals;
CREATE INDEX idx_hedge_proposals_user_session ON hedge_proposals (user_id, session_end, xstock_ticker);
