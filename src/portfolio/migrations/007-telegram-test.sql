-- The chat that last received a test message. Real hedges only open while it is the chat in use, so that a
-- warning about one reaches someone.
ALTER TABLE users ADD COLUMN telegram_tested_chat TEXT;
