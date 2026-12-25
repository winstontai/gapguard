-- When the broker's list first came back without this account. Its last known holdings are kept until it
-- is listed again or the user removes it. NULL while the broker lists it.
ALTER TABLE brokerage_accounts ADD COLUMN missing_ts INTEGER;
