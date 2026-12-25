-- first_seen_ts: when Gap Guard first loaded this account, NULL if that was before this column existed.
-- zero_as_of: the broker's time of a first report of no positions, waiting for a later one to confirm it.
--   Empty text if the broker gave no time. NULL when nothing is waiting.
-- counted_twice: 1 while this account is missing and a listed one seems to be the same account.
ALTER TABLE brokerage_accounts ADD COLUMN first_seen_ts INTEGER;
ALTER TABLE brokerage_accounts ADD COLUMN zero_as_of TEXT;
ALTER TABLE brokerage_accounts ADD COLUMN counted_twice INTEGER NOT NULL DEFAULT 0;
