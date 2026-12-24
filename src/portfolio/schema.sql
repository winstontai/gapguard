CREATE TABLE IF NOT EXISTS settings_overrides (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Real, off-chain holdings the user owns: typed in by hand, or read from a connected brokerage
-- account. This is the thing Gap Guard is protecting.
CREATE TABLE IF NOT EXISTS holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticker TEXT NOT NULL,          -- real underlying ticker, e.g. AAPL
  xstock_ticker TEXT NOT NULL,   -- matching xStock, e.g. APPLX
  shares REAL NOT NULL,
  added_ts INTEGER NOT NULL,
  removed_ts INTEGER,
  account_id TEXT                -- brokerage_accounts.id, or NULL when entered by hand
);
CREATE INDEX IF NOT EXISTS idx_holdings_ticker ON holdings (ticker, removed_ts);

-- Connected brokerage accounts (read-only), as of the last sync.
CREATE TABLE IF NOT EXISTS brokerage_accounts (
  id TEXT PRIMARY KEY,           -- the source's account id
  source TEXT NOT NULL CHECK (source IN ('snaptrade', 'moomoo')),
  connection_id TEXT NOT NULL,
  label TEXT NOT NULL,           -- e.g. "Fidelity ****1234"
  status TEXT NOT NULL CHECK (status IN ('ok', 'reconnect', 'pending', 'error')),
  message TEXT,
  as_of TEXT,                    -- when the broker data was read
  uncovered TEXT NOT NULL DEFAULT '[]' -- JSON: positions Gap Guard can't watch, and why
);

-- Every hedge trade Gap Guard has executed (or, in dry-run mode, would have executed).
CREATE TABLE IF NOT EXISTS hedge_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  xstock_ticker TEXT NOT NULL,
  mint TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('open', 'unwind')), -- open = short-sell, unwind = buy back
  usd_amount REAL NOT NULL,
  price_usd REAL NOT NULL,       -- xStock price it executed (or, in dry-run, would have executed) at
  gap_pct_at_hedge REAL,
  tx_signature TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed', 'dry-run')),
  triggered_by TEXT,
  notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_hedge_ledger_ts ON hedge_ledger (ts);
CREATE INDEX IF NOT EXISTS idx_hedge_ledger_ticker_ts ON hedge_ledger (xstock_ticker, ts);

-- Hedges that automatic protection wanted to open, and what was decided. At most one per holding per
-- closed session, so a declined hedge isn't asked again and a per-hedge cap can't be passed by repeating.
CREATE TABLE IF NOT EXISTS hedge_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_end INTEGER NOT NULL,  -- when the market reopens: identifies the closed session, and when this expires
  ticker TEXT NOT NULL,
  xstock_ticker TEXT NOT NULL,
  usd_amount REAL NOT NULL,
  shares REAL NOT NULL,
  live_price REAL NOT NULL,
  ref_close REAL NOT NULL,
  gap_pct REAL NOT NULL,
  reason TEXT NOT NULL,
  -- failed = it broke off and may have moved funds, so it is never retried and a person has to look
  -- withdrawn = the price recovered or the holding was sold before anyone decided
  status TEXT NOT NULL CHECK (status IN ('pending', 'executing', 'executed', 'failed', 'declined', 'expired', 'withdrawn')),
  blocked_reason TEXT,           -- why it couldn't run yet
  decided_by TEXT CHECK (decided_by IN ('user', 'auto')),
  created_ts INTEGER NOT NULL,
  decided_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_hedge_proposals_session ON hedge_proposals (session_end, xstock_ticker);

-- One row per transaction of a live hedge, written before it is sent. This is what lets a hedge
-- that was cut off midway (crash, power loss, dropped RPC) be recovered: see src/hedge/recovery.ts.
CREATE TABLE IF NOT EXISTS hedge_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hedge_id INTEGER NOT NULL REFERENCES hedge_ledger (id),
  step TEXT NOT NULL CHECK (step IN ('borrow', 'sell', 'buyback', 'repay', 'withdraw')),
  -- started = nothing signed yet, sent = signed and possibly on-chain, then confirmed or failed
  status TEXT NOT NULL CHECK (status IN ('started', 'sent', 'confirmed', 'failed')),
  signature TEXT,
  last_valid_block_height INTEGER,
  data TEXT NOT NULL,            -- JSON: the amounts needed to finish or check this step
  error TEXT,
  started_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hedge_steps_hedge ON hedge_steps (hedge_id, id);

-- Periodic gap readings, kept so /status and the Monday reconciliation can show
-- "here's what happened while the market was closed" instead of just the instant value.
CREATE TABLE IF NOT EXISTS gap_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  xstock_ticker TEXT NOT NULL,
  live_price REAL NOT NULL,
  reference_close REAL NOT NULL,
  gap_pct REAL NOT NULL,
  market_open INTEGER NOT NULL,
  -- 'monitor' = recorded live by the poller, 'backfill' = fetched later from DEX history
  source TEXT NOT NULL DEFAULT 'monitor'
);
CREATE INDEX IF NOT EXISTS idx_gap_snapshots_ticker_ts ON gap_snapshots (xstock_ticker, ts);
