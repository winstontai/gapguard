-- A hedge can now be agreed to before the close and opened at the close (status 'approved'), and closing one
-- can need the user as well (side 'unwind').
CREATE TABLE new_hedge_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('open', 'unwind')),
  session_end INTEGER NOT NULL,  -- when the market reopens: identifies the closed session
  ticker TEXT NOT NULL,
  xstock_ticker TEXT NOT NULL,
  usd_amount REAL NOT NULL,
  shares REAL NOT NULL,
  live_price REAL NOT NULL,
  ref_close REAL NOT NULL,
  gap_pct REAL NOT NULL,
  cost_usd REAL NOT NULL,        -- expected cost of the round trip
  reason TEXT NOT NULL,
  -- failed = it broke off and may have moved funds, so it is never retried and a person has to look
  -- withdrawn = no longer wanted before anyone decided, because the holding was sold for example
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'executing', 'executed', 'failed', 'declined', 'expired', 'withdrawn')),
  blocked_reason TEXT,           -- why it couldn't run yet
  decided_by TEXT CHECK (decided_by IN ('user', 'auto')),
  created_ts INTEGER NOT NULL,
  decided_ts INTEGER
);
INSERT INTO new_hedge_proposals
  SELECT id, user_id, 'open', session_end, ticker, xstock_ticker, usd_amount, shares, live_price, ref_close, gap_pct, 0, reason, status, blocked_reason, decided_by, created_ts, decided_ts
  FROM hedge_proposals;
DROP TABLE hedge_proposals;
ALTER TABLE new_hedge_proposals RENAME TO hedge_proposals;
CREATE INDEX idx_hedge_proposals_user_session ON hedge_proposals (user_id, session_end, xstock_ticker);
