-- The separate wallet keeps its security with the lender between hedges, put there by the user, so Gap Guard's
-- key never needs a limit big enough to move it. In USDC base units.
ALTER TABLE limited_wallets ADD COLUMN security_usdc TEXT NOT NULL DEFAULT '0';
-- When the smart wallet's program and the lender's were last updated, as of the user's yes. A newer update pauses new hedges.
ALTER TABLE limited_wallets ADD COLUMN program_slot INTEGER;
ALTER TABLE limited_wallets ADD COLUMN lender_slot INTEGER;
