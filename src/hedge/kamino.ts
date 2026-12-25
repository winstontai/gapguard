import { address, createNoopSigner, createSolanaRpc } from "@solana/kit";
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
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
import { logger } from "../logger.js";
import { getConnection } from "../wallet/connection.js";
import { buildFor, loadTables, sendAll, TooLargeError, type BuiltTx, type HedgeWallet } from "../wallet/hedgeWallet.js";
import { TxRejectedError, type OnSigned } from "../wallet/send.js";
import { USDC_MINT } from "./jupiter.js";

const rpc = createSolanaRpc(config.SOLANA_RPC_URL);
const EXTRA_COMPUTE_UNITS = 1_000_000;
/**
 * The most, and the least, a lending step pays the network extra, so it isn't left behind when the market is busy.
 * The separate wallet keeps enough for borrowing and repaying at the most (FEES_TO_CLOSE in executor.ts).
 */
export const MAX_LOAN_FEE_LAMPORTS = 400_000;
const MIN_LOAN_FEE_LAMPORTS = 10_000;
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
  | { kind: "deposit"; usdcBase: bigint }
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
    case "deposit":
      return KaminoAction.buildDepositTxns({ ...common, amount: op.usdcBase.toString(), reserveAddress: usdcReserve });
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

interface Step {
  label: string;
  ix: TransactionInstruction;
}

async function stepsOf(wallet: HedgeWallet, op: KaminoOp): Promise<{ steps: Step[]; luts: string[] }> {
  const action = await buildAction(wallet.owner.toBase58(), op);
  const labels = KaminoAction.actionToIxLabels(action);
  const steps = await withoutExistingAccounts(KaminoAction.actionToIxs(action).map((ix, i) => ({ label: labels[i] ?? "", ix: toWeb3(ix) })));
  return { steps, luts: action.luts.map(String) };
}

/** The extra fee for a step this size, within the limits above. `recent` holds the lowest price that got into each recent block for the same accounts; this beats three quarters of them. */
export function loanFee(recent: number[], units: number): number {
  const sorted = [...recent].sort((a, b) => a - b);
  const price = sorted[Math.floor(sorted.length * 0.75)] ?? 0;
  return Math.min(MAX_LOAN_FEE_LAMPORTS, Math.max(MIN_LOAN_FEE_LAMPORTS, Math.ceil((price * units) / 1e6)));
}

/** The instruction that sets the extra fee, or none if the step doesn't say how much compute it may use. */
async function feeFor(ixs: TransactionInstruction[]): Promise<TransactionInstruction[]> {
  const limit = ixs.find((ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2);
  if (!limit) return [];
  const units = Math.min(1_400_000, limit.data.readUInt32LE(1));
  const written = new Map(ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => [k.pubkey.toBase58(), k.pubkey] as const)));
  const recent = await getConnection()
    .getRecentPrioritizationFees({ lockedWritableAccounts: [...written.values()].slice(0, 128) })
    .catch((err: unknown) => {
      logger.warn({ err }, "couldn't read recent network fees, paying the most a loan step may");
      return null;
    });
  const lamports = recent ? loanFee(recent.map((r) => r.prioritizationFee), units) : MAX_LOAN_FEE_LAMPORTS;
  return [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Math.floor((lamports * 1e6) / units) })];
}

/** Opens these accounts in as few transactions as they fit in. */
async function packSetup(setup: TransactionInstruction[], build: (ixs: TransactionInstruction[], what: string) => Promise<BuiltTx>): Promise<BuiltTx[]> {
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
  return built;
}

/**
 * Builds a lending step for this wallet, ready to sign. The step itself is the last transaction. If it
 * doesn't fit in one, the accounts it needs are opened by smaller ones before it.
 */
export async function prepareKaminoOp(wallet: HedgeWallet, op: KaminoOp, text: string): Promise<BuiltTx[]> {
  const { steps, luts } = await stepsOf(wallet, op);
  // Kamino can list a table that doesn't exist yet, and a table can't be used by the transaction that creates it.
  const tables = await loadTables(getConnection(), luts.map((a) => new PublicKey(a)));
  const build = (ixs: TransactionInstruction[], what: string) => buildFor(wallet, ixs, tables, what);
  const fee = await feeFor(steps.map((s) => s.ix));
  try {
    return [await build([...fee, ...steps.map((s) => s.ix)], text)];
  } catch (err) {
    if (!(err instanceof TooLargeError)) throw err;
  }
  const setup = steps.filter((s) => SETUP.test(s.label)).map((s) => s.ix);
  const main = steps.filter((s) => !SETUP.test(s.label)).map((s) => s.ix);
  const last = await build([...fee, ...main], text).catch((err: unknown) => {
    // Better without the extra fee than not at all.
    if (!(err instanceof TooLargeError) || fee.length === 0) throw err;
    logger.warn({ op: op.kind }, "no room for the extra network fee");
    return build(main, text);
  });
  return [...(await packSetup(setup, build)), last];
}

const sameStep = (ix: TransactionInstruction) => [ix.programId, ...ix.keys.map((k) => k.pubkey), ix.data.toString("hex")].join();

/**
 * Puts up security, and opens every account that shorting these xStocks will need. Done once by the wallet's
 * owner, so that hedging from it later never has to pay for an account.
 */
export async function prepareStandingSecurity(wallet: HedgeWallet, usdcBase: bigint, xstockMints: string[], text: string): Promise<BuiltTx[]> {
  const deposit = usdcBase > 0n ? await stepsOf(wallet, { kind: "deposit", usdcBase }) : { steps: [], luts: [] };
  const borrows = await Promise.all(xstockMints.map((xstockMint) => stepsOf(wallet, { kind: "borrow", xstockMint, qtyBase: 1n, depositUsdcBase: 0n })));
  const setup = new Map<string, TransactionInstruction>();
  for (const { steps } of [deposit, ...borrows]) for (const { label, ix } of steps) if (SETUP.test(label)) setup.set(sameStep(ix), ix);
  const luts = new Set([deposit, ...borrows].flatMap((b) => b.luts));
  const tables = await loadTables(getConnection(), [...luts].map((a) => new PublicKey(a)));
  const build = (ixs: TransactionInstruction[], what: string) => buildFor(wallet, ixs, tables, what);
  const main = deposit.steps.filter((s) => !SETUP.test(s.label)).map((s) => s.ix);
  return [...(await packSetup([...setup.values()], build)), ...(main.length > 0 ? [await build(main, text)] : [])];
}

/** Whether this market lets a loan be changed by orders left behind, which the separate wallet's limits don't see. */
export async function marketAllowsOrders(): Promise<boolean> {
  const { state } = await getMarket();
  return [state.obligationOrderCreationEnabled, state.obligationOrderExecutionEnabled, state.borrowOrderCreationEnabled, state.borrowOrderExecutionEnabled].some((on) => on !== 0);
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
