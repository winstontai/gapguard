-- The bot and chat of the last test message that arrived. Real hedges only open while both are still in use, so that a
-- warning about one reaches someone.
ALTER TABLE users ADD COLUMN telegram_tested_chat TEXT;
