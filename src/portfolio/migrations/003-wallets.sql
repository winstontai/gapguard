-- The wallet a user proved is theirs by signing a message with it. It can pay for hedges, one approval at a time.
CREATE TABLE user_wallets (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  wallet_name TEXT NOT NULL,     -- e.g. "Phantom"
  verified_ts INTEGER NOT NULL
);

-- Separate smart wallets that let Gap Guard hedge on its own, within limits Solana enforces. The user's
-- own wallet stays in charge of each one. Gap Guard's key for it is in the secrets table.
CREATE TABLE limited_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE,          -- holds the money and the loan
  config_address TEXT NOT NULL,          -- holds the rules
  owner_address TEXT NOT NULL,           -- the user's own wallet
  signer_address TEXT NOT NULL,          -- Gap Guard's key, which only the rules give any power
  hedge_usd REAL NOT NULL,               -- the size of hedge the limits were made for
  limits TEXT NOT NULL,                  -- JSON: most it may spend until the limit refills, per token mint, in base units
  -- creating = the rules may not be on Solana yet, cancelled = the user took Gap Guard's key off it
  status TEXT NOT NULL CHECK (status IN ('creating', 'active', 'cancelled')),
  created_ts INTEGER NOT NULL
);
CREATE INDEX idx_limited_wallets_user ON limited_wallets (user_id, status);

-- Which wallet a live hedge was paid from, so it is closed from the same one. NULL for simulated hedges.
ALTER TABLE hedge_ledger ADD COLUMN wallet_address TEXT;
