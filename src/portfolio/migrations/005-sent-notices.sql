-- What each person has already been told about a closed session, so a restart neither repeats a gap alert
-- nor loses the report due at the reopening.
CREATE TABLE sent_notices (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  reopen_ts INTEGER NOT NULL,    -- when the market reopens: identifies the closed session
  notice TEXT NOT NULL,          -- "gap:TSLAX" or "report"
  sent_ts INTEGER NOT NULL,
  PRIMARY KEY (user_id, reopen_ts, notice)
);
