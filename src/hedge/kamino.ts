import { address, createNoopSigner, createSolanaRpc } from "@solana/kit";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  DEFAULT_RECENT_SLOT_DURATION_MS,
  FloatRateReserveKind,
  KaminoAction,
  KaminoMarket,
  PROGRAM_ID,
  U64_MAX,
  VanillaObligation,
  getCurrentLedgerInstant,
  type KaminoReserve,
} from "@kamino-finance/klend-sdk";
import { config } from "../config.js";
import { getConnection } from "../wallet/connection.js";
import { buildFor, loadTables, sendAll, TooLargeError, type BuiltTx, type HedgeWallet } from "../wallet/hedgeWallet.js";
import { TxRejectedError, type OnSigned } from "../wallet/send.js";
import { USDC_MINT } from "./jupiter.js";

const rpc = createSolanaRpc(config.SOLANA_RPC_URL);
const EXTRA_COMPUTE_UNITS = 1_000_000;
// refreshAll() reloads every reserve; one hedge touches the market 3-5 times in a few seconds, which
// public RPC rate-limits. Reserve state that's seconds old is fine: each transaction refreshes the
// reserves on-chain, and obligations are always fetched fresh.
const MARKET_REFRESH_MS = 15_000;

let marketPromise: Promise<KaminoMarket> | null = null;
let lastRefreshTs = 0;

/** Kamino's xStocks lending market, loaded once and refreshed at most every MARKET_REFRESH_MS. */
async function getMarket(): Promise<KaminoMarket> {
  marketPromise ??= KaminoMarket.load(rpc, address(config.KAMINO_XSTOCKS_MARKET), DEFAULT_RECENT_SLOT_DURATION_MS)
    .then((market) => {
      if (!market) throw new Error(`Kamino market ${config.KAMINO_XSTOCKS_MARKET} not found`);
      lastRefreshTs = Date.now();
      return market;
    })
    .catch((err: unknown) => {
      marketPromise = null;
      throw err;
    });
  const market = await marketPromise;
  if (Date.now() - lastRefreshTs > MARKET_REFRESH_MS) {
    await market.refreshAll();
    lastRefreshTs = Date.now();
  }
  return market;
}

function reserveFor(market: KaminoMarket, mint: string): KaminoReserve {
  const reserve = market.getReserveByMintAndKind(address(mint), new FloatRateReserveKind());
  if (!reserve) throw new Error(`no Kamino reserve for mint ${mint} in the xStocks market`);
  return reserve;
}

/** Debt-side risk multiplier for borrowing this reserve against USDC. */
function borrowFactorFor(market: KaminoMarket, reserve: KaminoReserve): number {
  return market.getMaxAndLiquidationLtvAndBorrowFactorForPair(reserveFor(market, USDC_MINT).address, reserve.address).borrowFactor;
}

export interface KaminoAccount {
  obligationExists: boolean;
  collateralUsd: number;
  /** Everything borrowed, in plain dollars. */
  debtUsd: number;
  debtUsdBorrowFactorAdjusted: number;
  ltv: number;
  liquidationLtv: number;
  /** Outstanding debt per requested xStock mint, in whole tokens. Zero debts are omitted. */
  debts: Map<string, number>;
  /** What each of those debts is valued at, for checking liquidation risk against a fresher price. */
  debtPricing: DebtPricing[];
}

export interface DebtPricing {
  mint: string;
  qty: number;
  /** The price Kamino itself is using, which can lag the live market while the stock market is shut. */
  oraclePriceUsd: number;
  borrowFactor: number;
}

async function readAccount(market: KaminoMarket, owner: string, xstockMints: string[]): Promise<KaminoAccount> {
  const obligation = await market.getObligationByWallet(address(owner), new VanillaObligation(PROGRAM_ID));
  if (!obligation) {
    return { obligationExists: false, collateralUsd: 0, debtUsd: 0, debtUsdBorrowFactorAdjusted: 0, ltv: 0, liquidationLtv: 0, debts: new Map(), debtPricing: [] };
  }

  const debts = new Map<string, number>();
  const debtPricing: DebtPricing[] = [];
  for (const mint of xstockMints) {
    const reserve = market.getReserveByMintAndKind(address(mint), new FloatRateReserveKind());
    if (!reserve) continue;
    // Whole tokens, unlike getLiquidityAvailableAmount() which is base units - checked against a live obligation.
    const qty = obligation.getBorrowAmountByReserve(reserve).toNumber();
    if (qty <= 0) continue;
    debts.set(mint, qty);
    debtPricing.push({
      mint,
      qty,
      oraclePriceUsd: reserve.getOracleMarketPrice().toNumber(),
      borrowFactor: borrowFactorFor(market, reserve),
    });
  }

  const s = obligation.refreshedStats;
  return {
    obligationExists: true,
    collateralUsd: s.userTotalCollateralDeposit.toNumber(),
    debtUsd: s.userTotalBorrow.toNumber(),
    debtUsdBorrowFactorAdjusted: s.userTotalBorrowBorrowFactorAdjusted.toNumber(),
    ltv: s.loanToValue.toNumber(),
    liquidationLtv: s.liquidationLtv.toNumber(),
    debts,
    debtPricing,
  };
}

export async function getKaminoAccount(owner: string, xstockMints: string[]): Promise<KaminoAccount> {
  return readAccount(await getMarket(), owner, xstockMints);
}

export interface ShortContext {
  borrowable: boolean;
  notBorrowableReason?: string;
  /** What Kamino can lend right now, in whole tokens. */
  availableQty: number;
  /** Debt-side risk multiplier for this xStock against USDC collateral, e.g. 1.66 means $100 of debt counts as $166. */
  borrowFactor: number;
  /** What Kamino itself values one xStock at. */
  oraclePriceUsd: number;
  account: KaminoAccount;
}

/** Everything needed to size or close a short on one xStock, from a single market refresh. */
export async function getShortContext(owner: string, xstockMint: string, decimals: number): Promise<ShortContext> {
  const market = await getMarket();
  const reserve = reserveFor(market, xstockMint);
  const cfg = reserve.state.config;
  const notBorrowableReason = cfg.borrowLimit.isZero()
    ? `${reserve.symbol} has borrowing disabled on Kamino`
    : cfg.borrowLimitOutsideElevationGroup.isZero()
      ? `${reserve.symbol} can only be borrowed inside an elevation group`
      : undefined;
  const borrowFactor = borrowFactorFor(market, reserve);

  return {
    borrowable: notBorrowableReason === undefined,
    notBorrowableReason,
    availableQty: reserve.getLiquidityAvailableAmount().toNumber() / 10 ** decimals,
    borrowFactor,
    oraclePriceUsd: reserve.getOracleMarketPrice().toNumber(),
    account: await readAccount(market, owner, [xstockMint]),
  };
}

/** Kamino legs of a short. Amounts are integer base units; "all" repays or withdraws the full outstanding amount. */
export type KaminoOp =
  | { kind: "borrow"; xstockMint: string; qtyBase: bigint; depositUsdcBase: bigint }
  /** Repays all of it and takes back all the security, in one transaction. Only possible if it is the only loan. */
  | { kind: "repayAndWithdraw"; xstockMint: string }
  | { kind: "repay"; xstockMint: string; qtyBase: bigint | "all" }
  | { kind: "withdrawCollateral"; usdcBase: bigint | "all" };

async function buildAction(ownerAddress: string, op: KaminoOp): Promise<KaminoAction> {
  const market = await getMarket();
  const owner = createNoopSigner(address(ownerAddress));
  const existing = await market.getObligationByWallet(owner.address, new VanillaObligation(PROGRAM_ID));
  const common = {
    kaminoMarket: market,
    owner,
    obligation: existing ?? new VanillaObligation(PROGRAM_ID),
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    extraComputeBudget: EXTRA_COMPUTE_UNITS,
    includeAtaIxs: true,
    requestElevationGroup: false,
    // The per-user lookup table is a Kamino UI optimization. Skipping it avoids creating an account
    // that can't be used by the transaction creating it, and saves its rent.
    initUserMetadata: { skipInitialization: false, skipLutCreation: true },
    currentLedgerInstant: await getCurrentLedgerInstant(rpc),
  };
  const usdcReserve = reserveFor(market, USDC_MINT).address;

  switch (op.kind) {
    case "borrow": {
      const xReserve = reserveFor(market, op.xstockMint).address;
      return op.depositUsdcBase === 0n
        ? KaminoAction.buildBorrowTxns({ ...common, amount: op.qtyBase.toString(), reserveAddress: xReserve })
        : KaminoAction.buildDepositAndBorrowTxns({
            ...common,
            depositAmount: op.depositUsdcBase.toString(),
            depositReserveAddress: usdcReserve,
            borrowAmount: op.qtyBase.toString(),
            borrowReserveAddress: xReserve,
          });
    }
    case "repayAndWithdraw":
      return KaminoAction.buildRepayAndWithdrawTxns({
        ...common,
        payer: owner,
        repayAmount: U64_MAX,
        repayReserveAddress: reserveFor(market, op.xstockMint).address,
        withdrawAmount: U64_MAX,
        withdrawReserveAddress: usdcReserve,
      });
    case "repay":
      return KaminoAction.buildRepayTxns({
        ...common,
        amount: op.qtyBase === "all" ? U64_MAX : op.qtyBase.toString(),
        reserveAddress: reserveFor(market, op.xstockMint).address,
      });
    case "withdrawCollateral":
      return KaminoAction.buildWithdrawTxns({
        ...common,
        amount: op.usdcBase === "all" ? U64_MAX : op.usdcBase.toString(),
        reserveAddress: usdcReserve,
      });
  }
}

type KitInstruction = ReturnType<typeof KaminoAction.actionToIxs>[number];

function toWeb3(ix: KitInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    data: Buffer.from(ix.data ?? []),
    // Kit's roles: 0 read, 1 write, 2 sign, 3 sign and write.
    keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: a.role % 2 === 1 })),
  });
}

/** Opening token, reward and loan accounts, which can happen in a transaction of its own beforehand. */
const SETUP = /Ata|^init/i;

/** Leaves out opening token accounts that exist already. Their instruction names the account second. */
async function withoutExistingAccounts(steps: { label: string; ix: TransactionInstruction }[]): Promise<typeof steps> {
  const opens = steps.filter((s) => /Ata/.test(s.label));
  if (opens.length === 0) return steps;
  const found = await getConnection().getMultipleAccountsInfo(opens.map((s) => s.ix.keys[1]!.pubkey), "confirmed");
  const done = new Set(opens.filter((_, i) => found[i]));
  return steps.filter((s) => !done.has(s));
}

/**
 * Builds a lending step for this wallet, ready to sign. The step itself is the last transaction. If it
 * doesn't fit in one, the accounts it needs are opened by smaller ones before it.
 */
export async function prepareKaminoOp(wallet: HedgeWallet, op: KaminoOp, text: string): Promise<BuiltTx[]> {
  const action = await buildAction(wallet.owner.toBase58(), op);
  const labels = KaminoAction.actionToIxLabels(action);
  const steps = await withoutExistingAccounts(KaminoAction.actionToIxs(action).map((ix, i) => ({ label: labels[i] ?? "", ix: toWeb3(ix) })));
  // Kamino can list a table that doesn't exist yet, and a table can't be used by the transaction that creates it.
  const tables = await loadTables(getConnection(), action.luts.map((a) => new PublicKey(a)));
  const build = (ixs: TransactionInstruction[], what: string) => buildFor(wallet, ixs, tables, what);
  try {
    return [await build(steps.map((s) => s.ix), text)];
  } catch (err) {
    if (!(err instanceof TooLargeError)) throw err;
  }

  const setup = steps.filter((s) => SETUP.test(s.label)).map((s) => s.ix);
  const main = steps.filter((s) => !SETUP.test(s.label)).map((s) => s.ix);
  const built: BuiltTx[] = [];
  for (let start = 0; start < setup.length; ) {
    let count = setup.length - start;
    for (;;) {
      try {
        built.push(await build(setup.slice(start, start + count), "Open the accounts this needs. The deposit for them is small."));
        break;
      } catch (err) {
        if (!(err instanceof TooLargeError) || count === 1) throw err;
        count--;
      }
    }
    start += count;
  }
  return [...built, await build(main, text)];
}

// 0x1781 = ObligationStale (6017), 0x1797 = PriceTooOld (6039). Kamino won't act on a price it
// considers stale, which in practice means the xStock oracle hasn't updated recently.
const STALE_PRICE_ERROR = /PriceTooOld|ObligationStale|0x1781|0x1797/i;

export function explainKaminoError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof TxRejectedError && STALE_PRICE_ERROR.test(message)) {
    return new TxRejectedError(
      `Kamino rejected the transaction because its price feed is stale, so it won't lend against it right now. ` +
        `Outside US market hours Kamino only accepts xStock prices within a band of the last close, which is the usual cause. Details: ${message.slice(0, 160)}`
    );
  }
  return err instanceof Error ? err : new Error(message);
}

/** Sends a prepared lending step, explaining Kamino's refusals. */
export async function sendKaminoOp(signed: BuiltTx[], onSigned?: OnSigned): Promise<string> {
  try {
    return await sendAll(signed, onSigned);
  } catch (err) {
    throw explainKaminoError(err);
  }
}

/** Builds, signs, sends and confirms a lending step. Caller must have already passed RiskLimits. */
export async function executeKaminoOp(wallet: HedgeWallet, op: KaminoOp, text: string, onSigned?: OnSigned): Promise<string> {
  return sendKaminoOp(await wallet.sign(await prepareKaminoOp(wallet, op, text)), onSigned);
}
