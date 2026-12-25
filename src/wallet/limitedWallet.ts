import { randomBytes } from "node:crypto";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import {
  Actions,
  createEd25519AuthorityInfo,
  fetchNullableSwig,
  fetchSwig,
  findSwigPda,
  getAddAuthorityInstructions,
  getCreateSwigInstruction,
  getRemoveAuthorityInstructions,
  getSignInstructions,
  type SpendController,
  type Swig,
} from "@swig-wallet/classic";
import { USDC_MINT } from "../hedge/jupiter.js";
import { getKaminoAccount, marketAllowsOrders, prepareKaminoOp, prepareStandingSecurity } from "../hedge/kamino.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { toRaw } from "../hedge/shortMath.js";
import { logger } from "../logger.js";
import { getDb } from "../portfolio/db.js";
import { currentUserId } from "../users/context.js";
import { deleteSecret, getSecret, setSecret } from "../users/secrets.js";
import { requestApproval } from "./approvals.js";
import { getRawTokenBalance } from "./balances.js";
import { getConnection } from "./connection.js";
import { buildFor, sendBuilt, wrapRuns, type BuiltTx, type HedgeWallet } from "./hedgeWallet.js";
import { verifiedWallet } from "./ownership.js";

/*
 * A smart wallet (Swig, on Solana) that is separate from the user's own. The user owns it. Gap Guard gets
 * a key to it that Solana itself holds to a few programs and an amount per token and period, so a stolen key
 * can't do more than that either.
 *
 * The user puts up the security themselves when they set it up, and it stays with the lender. So the key's
 * limits only have to cover selling, buying back and repaying.
 *
 * What the rules can't do is say where a swap pays out: a thief with Gap Guard's key could swap up to the
 * limits into an account of their own. That is the worst case the dashboard tells the user.
 */

const SECRET = "limited-wallet";
const OWNER_ROLE = 0;
/**
 * How long until a limit refills. Solana counts in slots, and they are getting faster: 400 ms for years, about
 * 217 ms in December 2026. This is 36 hours at that speed, and still a full day at 144 ms.
 */
export const REFILL_SLOTS = 600_000n;
/** For when the network doesn't say how fast it is. */
const USUAL_SLOT_MS = 217;
const WALLET_PDA_SEED = "swig-wallet-address";
const SWIG_PROGRAM = new PublicKey("swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB");
/** Lending, its reward accounts, swaps, and opening token accounts. Nothing that transfers directly. */
const ALLOWED_PROGRAMS = [
  "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD",
  "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr",
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
];
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** For opening the lending accounts, most of which comes back only if they are closed: some for any hedge, some per stock. */
export const rentLamports = (stocks: number): number => 50_000_000 + 15_000_000 * stocks;
/**
 * What the key may spend of it until the limit refills. The user opens the lending accounts, so this only has to
 * cover a swap that goes through another token, which costs about 0.002 SOL the first time.
 */
export const KEY_LAMPORTS = 5_000_000;
/** What Gap Guard's key pays network fees from. Returned when the wallet is cancelled. */
export const FEE_LAMPORTS = 20_000_000;
const KEEP_LAMPORTS = 1_000_000;
const FEE_FOR_SWEEP = 5_000;

export interface LimitedWalletRow {
  id: number;
  address: string;
  configAddress: string;
  ownerAddress: string;
  signerAddress: string;
  hedgeUsd: number;
  /** Token mint to the most it may spend until the limit refills, in base units. */
  limits: Record<string, string>;
  /** What stays with the lender as security, in USDC base units. */
  securityUsdc: string;
  /** The Swig version the user agreed to. */
  programSlot: number | null;
  status: "creating" | "active" | "cancelled";
}

export class LimitedWalletError extends RiskLimitError {}

function rows(where: string, ...params: unknown[]): LimitedWalletRow[] {
  const found = getDb()
    .prepare(
      `SELECT id, address, config_address AS configAddress, owner_address AS ownerAddress, signer_address AS signerAddress,
              hedge_usd AS hedgeUsd, limits, security_usdc AS securityUsdc, program_slot AS programSlot, status FROM limited_wallets WHERE user_id = ? AND ${where} ORDER BY id DESC`
    )
    .all(currentUserId(), ...params) as (Omit<LimitedWalletRow, "limits"> & { limits: string })[];
  return found.map((r) => ({ ...r, limits: JSON.parse(r.limits) as Record<string, string> }));
}

/** How long a slot takes now, averaged over the last hour. */
export async function slotMs(): Promise<number> {
  const samples = await getConnection().getRecentPerformanceSamples(60).catch(() => []);
  const [seconds, slots] = samples.reduce(([s, n], x) => [s + x.samplePeriodSecs, n + x.numSlots], [0, 0]);
  return slots > 0 ? (seconds * 1000) / slots : USUAL_SLOT_MS;
}

export const refillHours = async (): Promise<number> => (Number(REFILL_SLOTS) * (await slotMs())) / 3_600_000;

/** The one in use, or still being made. */
export const currentLimitedWallet = (): LimitedWalletRow | null => rows(`status != 'cancelled'`)[0] ?? null;
export const listLimitedWallets = (): LimitedWalletRow[] => rows(`1 = 1`);

function setStatus(id: number, status: LimitedWalletRow["status"]): void {
  getDb().prepare(`UPDATE limited_wallets SET status = ? WHERE id = ? AND user_id = ?`).run(status, id, currentUserId());
}

function signerOf(row: LimitedWalletRow): Keypair {
  const secret = getSecret(currentUserId(), SECRET);
  const signer = secret ? Keypair.fromSecretKey(Buffer.from(secret, "base64")) : null;
  if (signer?.publicKey.toBase58() !== row.signerAddress) throw new LimitedWalletError("Gap Guard no longer has a key to this wallet");
  return signer;
}

function wrapAs(row: LimitedWalletRow, roleOf: (swig: Swig) => number): NonNullable<HedgeWallet["wrap"]> {
  return async (ixs) => {
    const swig = await fetchSwig(getConnection(), new PublicKey(row.configAddress));
    const role = roleOf(swig);
    return wrapRuns(ixs, new PublicKey(row.address), (run) => getSignInstructions(swig, role, run));
  };
}

function limitedRole(swig: Swig, row: LimitedWalletRow) {
  const role = swig.findRolesByEd25519SignerPk(new PublicKey(row.signerAddress))[0];
  if (!role) throw new LimitedWalletError("Gap Guard's permission for the separate wallet was taken away, so nothing was sent");
  return role;
}

/** When Swig itself was last changed on Solana, as a slot. */
async function swigVersion(): Promise<number> {
  const [programData] = PublicKey.findProgramAddressSync([SWIG_PROGRAM.toBuffer()], UPGRADEABLE_LOADER);
  const info = await getConnection().getAccountInfo(programData, "confirmed");
  if (!info) throw new LimitedWalletError("couldn't check which version of Swig is running");
  return Number(info.data.readBigUInt64LE(4));
}

export type PauseReason = "swig" | "orders";
const PAUSED: Record<PauseReason, string> = {
  swig: "Swig, the program the separate wallet runs on, was changed by its makers. The limits depend on it, so no new hedges are opened from it until you say it may go on",
  orders: "Kamino turned on a feature that the separate wallet's limits don't cover, so no new hedges are opened from it",
};

/** Why no new hedge should be opened from this wallet right now, or null. Closing one is always allowed. */
export async function pausedBecause(row: LimitedWalletRow): Promise<{ reason: PauseReason; text: string } | null> {
  const reason = (await marketAllowsOrders()) ? "orders" : row.programSlot !== (await swigVersion()) ? "swig" : null;
  return reason && { reason, text: PAUSED[reason] };
}

/** The user has read that Swig changed and wants to go on with the version running now. */
export async function acceptSwigVersion(): Promise<void> {
  const row = currentLimitedWallet();
  if (row?.status !== "active") throw new LimitedWalletError("there is no separate wallet");
  getDb().prepare(`UPDATE limited_wallets SET program_slot = ? WHERE id = ? AND user_id = ?`).run(await swigVersion(), row.id, currentUserId());
  logger.warn({ userId: currentUserId() }, "new Swig version accepted");
}

/** The wallet as Gap Guard uses it: its own key, held to the limits. */
export function limitedHedgeWallet(row: LimitedWalletRow): HedgeWallet {
  const signer = signerOf(row);
  return {
    kind: "limited",
    owner: new PublicKey(row.address),
    feePayer: signer.publicKey,
    interactive: false,
    keepsSecurity: true,
    async assertUsable() {
      const paused = await pausedBecause(row);
      if (paused) throw new LimitedWalletError(paused.text);
    },
    wrap: wrapAs(row, (swig) => limitedRole(swig, row).id),
    async spendable(mint) {
      const connection = getConnection();
      const [swig, slot] = await Promise.all([fetchSwig(connection, new PublicKey(row.configAddress)), connection.getSlot("confirmed")]);
      // Actions.tokenSpend(mint) answers with the first rule of any kind, so look for the one about this token.
      const { actions } = limitedRole(swig, row).actions as unknown as { actions: { tokenControl(mint: PublicKey): SpendController }[] };
      const rule = actions.map((a) => a.tokenControl(new PublicKey(mint))).find((r) => r.isAllowed);
      if (!rule) return { left: 0n, limit: 0n, refillsInMs: 0 };
      const { lastReset, window, recurringLimit, spendLimit } = rule;
      // Solana only refills it at the first use after the period ends, so until then the stored amount is out of date.
      const refilled = lastReset !== undefined && window && recurringLimit !== undefined && BigInt(slot) > lastReset + window;
      const limit = recurringLimit ?? 0n;
      const slotsToGo = Number((lastReset ?? 0n) + (window ?? 0n) - BigInt(slot));
      return { left: refilled ? limit : (spendLimit ?? 0n), limit, refillsInMs: Math.max(0, slotsToGo) * (await slotMs()) };
    },
    async sign(txs) {
      for (const { tx } of txs) tx.sign([signer]);
      return txs;
    },
  };
}

/** The same wallet with its owner signing, which no limit applies to. Works without Gap Guard's key. */
export function limitedWalletAsOwner(row: LimitedWalletRow): HedgeWallet {
  const owner = new PublicKey(row.ownerAddress);
  return {
    kind: "limited-owner",
    owner: new PublicKey(row.address),
    feePayer: owner,
    interactive: true,
    wrap: wrapAs(row, () => OWNER_ROLE),
    sign: (txs) => requestApproval(owner, txs),
  };
}

export interface LimitPlan {
  hedgeUsd: number;
  /** Token mint to the most it may spend until the limit refills, in base units. */
  limits: Record<string, string>;
  /** What the user puts up as security, in USDC base units. */
  securityUsdc: string;
}

/**
 * Limits that allow one full round trip of a `hedgeUsd` hedge, whichever of these xStocks it is in: sell the
 * borrowed xStock, buy it back and return it. Any other token can't be spent at all. The security isn't in them.
 *
 * Tying payments to Kamino's own accounts would look tighter but isn't: anyone can repay anyone's loan there,
 * so a thief could still pay off their own.
 */
export function planLimits(hedgeUsd: number, targetLtv: number, xstocks: { mint: string; decimals: number; priceUsd: number; borrowFactor: number }[]): LimitPlan {
  const worstFactor = Math.max(...xstocks.map((x) => x.borrowFactor));
  const usdc = hedgeUsd * 1.2;
  // A little over what one hedge needs, because Kamino may value USDC just under a dollar.
  const security = (hedgeUsd * worstFactor * 1.01) / targetLtv;
  const limits: Record<string, string> = { [USDC_MINT]: Math.ceil(usdc * 1e6).toString() };
  for (const x of xstocks) limits[x.mint] = Math.ceil(((hedgeUsd * 2.3) / x.priceUsd) * 10 ** x.decimals).toString();
  return { hedgeUsd, limits, securityUsdc: Math.ceil(security * 1e6).toString() };
}

function limitedActions(limits: Record<string, string>): Actions {
  let actions = Actions.set();
  for (const programId of ALLOWED_PROGRAMS) actions = actions.programLimit({ programId });
  actions = actions.solRecurringLimit({ recurringAmount: BigInt(KEY_LAMPORTS), window: REFILL_SLOTS });
  for (const [mint, amount] of Object.entries(limits)) {
    actions = actions.tokenRecurringLimit({ mint, recurringAmount: BigInt(amount), window: REFILL_SLOTS });
  }
  return actions.get();
}

const usdcAccount = (owner: PublicKey) => getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), owner, true);
const usdcIn = (raw: bigint) => `$${(Number(raw) / 1e6).toFixed(2)}`;
const sol = (lamports: number) => (lamports / 1e9).toString();

function fundingInstructions(owner: PublicKey, wallet: PublicKey, usdcBase: bigint): TransactionInstruction[] {
  const mint = new PublicKey(USDC_MINT);
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, usdcAccount(wallet), wallet, mint),
    createTransferCheckedInstruction(usdcAccount(owner), mint, usdcAccount(wallet), owner, usdcBase, 6),
  ];
}

async function assertHasUsdc(owner: PublicKey, usdcBase: bigint): Promise<void> {
  const held = await getRawTokenBalance(owner, USDC_MINT);
  if (held < usdcBase) throw new LimitedWalletError(`your wallet holds ${usdcIn(held)} USDC, less than the ${usdcIn(usdcBase)} to move`);
}

/**
 * Makes the separate wallet, moves money in, puts up the security, and last of all gives Gap Guard's key its
 * limits. The user's wallet asks twice, because the rest can only be prepared once the wallet exists. If they
 * stop in between, or a step fails, doing it again carries on from there.
 */
export async function createLimitedWallet(plan: LimitPlan, usdcBase: bigint): Promise<LimitedWalletRow> {
  const mine = verifiedWallet();
  if (!mine) throw new LimitedWalletError("confirm your own wallet first");
  const existing = currentLimitedWallet();
  if (existing?.status === "active") throw new LimitedWalletError("you already have a separate wallet");
  const owner = new PublicKey(mine.address);
  const connection = getConnection();
  await assertHasUsdc(owner, usdcBase);
  const rent = rentLamports(Object.keys(plan.limits).length - 1);
  const version = await swigVersion();
  const needed = rent + FEE_LAMPORTS + 10_000_000;
  if ((await connection.getBalance(owner)) < needed) throw new LimitedWalletError(`your wallet needs at least ${sol(needed)} SOL for this`);

  if (await marketAllowsOrders()) throw new LimitedWalletError(PAUSED.orders);

  let row = existing?.ownerAddress === mine.address ? existing : null;
  if (row && !(await fetchNullableSwig(connection, new PublicKey(row.configAddress)))) row = null;
  if (!row) {
    const id = Uint8Array.from(randomBytes(32));
    const config = findSwigPda(id);
    const created = await buildFor(
      { feePayer: owner },
      [await getCreateSwigInstruction({ payer: owner, id, actions: Actions.set().all().get(), authorityInfo: createEd25519AuthorityInfo(owner) })],
      [],
      "Create a separate wallet that belongs to you. Nothing goes into it yet."
    );
    const [signed] = await requestApproval(owner, [created]);
    row = insertRow(config, owner, plan);
    await sendBuilt(signed!);
  }

  const swig = await fetchSwig(connection, new PublicKey(row.configAddress));
  const wallet = new PublicKey(row.address);
  if (swig.findRolesByEd25519SignerPk(new PublicKey(row.signerAddress)).length > 0) {
    // The rules landed last time, but the answer got lost.
    setStatus(row.id, "active");
    return currentLimitedWallet()!;
  }
  // The limits asked for now, which may differ from the ones when this was started.
  getDb()
    .prepare(`UPDATE limited_wallets SET hedge_usd = ?, limits = ?, security_usdc = ?, program_slot = ? WHERE id = ? AND user_id = ?`)
    .run(plan.hedgeUsd, JSON.stringify(plan.limits), plan.securityUsdc, version, row.id, currentUserId());
  row = currentLimitedWallet()!;
  const signer = signerOf(row);
  // An earlier attempt may have done part of this already.
  const [held, { collateralUsd }, lamports, feeLamports] = await Promise.all([
    getRawTokenBalance(wallet, USDC_MINT),
    getKaminoAccount(row.address, []),
    connection.getBalance(wallet),
    connection.getBalance(signer.publicKey),
  ]);
  const toMove = atLeastZero(usdcBase - held - toRaw(collateralUsd, 6));
  const transfers = [
    ...[[wallet, rent - lamports] as const, [signer.publicKey, FEE_LAMPORTS - feeLamports] as const]
      .filter(([, missing]) => missing > 0)
      .map(([toPubkey, missing]) => SystemProgram.transfer({ fromPubkey: owner, toPubkey, lamports: missing })),
    ...(toMove > 0n ? fundingInstructions(owner, wallet, toMove) : []),
  ];
  const steps: BuiltTx[] = [];
  if (transfers.length > 0) {
    const solMoved = Math.max(0, rent - lamports) + Math.max(0, FEE_LAMPORTS - feeLamports);
    steps.push(await buildFor({ feePayer: owner }, transfers, [], `Move ${usdcIn(toMove)} USDC and ${sol(solMoved)} SOL for network costs from your wallet to the separate wallet.`));
  }
  steps.push(...(await securitySteps(row, collateralUsd)));
  steps.push(
    await buildFor(
      { feePayer: owner },
      await getAddAuthorityInstructions(swig, OWNER_ROLE, createEd25519AuthorityInfo(signer.publicKey), limitedActions(plan.limits)),
      [],
      "Let Gap Guard hedge from the separate wallet, up to the limits shown on the page. You can cancel this at any time."
    )
  );
  for (const signed of await requestApproval(owner, steps)) await sendBuilt(signed);
  setStatus(row.id, "active");
  logger.warn({ userId: currentUserId() }, "limited wallet is active");
  return currentLimitedWallet()!;
}

const atLeastZero = (n: bigint) => (n > 0n ? n : 0n);

/** Brings the security with the lender up to what the limits were made for, and opens the accounts hedges need. */
async function securitySteps(row: LimitedWalletRow, collateralUsd: number): Promise<BuiltTx[]> {
  const wanted = BigInt(row.securityUsdc);
  const missing = atLeastZero(wanted - toRaw(collateralUsd, 6));
  // Small differences come from Kamino's own price for USDC.
  const deposit = missing * 200n > wanted ? missing : 0n;
  const stocks = Object.keys(row.limits).filter((mint) => mint !== USDC_MINT);
  return prepareStandingSecurity(limitedWalletAsOwner(row), deposit, stocks, `Put ${usdcIn(deposit)} USDC from the separate wallet into Kamino, as security for hedges.`);
}

/** Saved before the wallet is created on Solana, so its key can't be lost. Replaces an attempt that never got that far. */
function insertRow(config: PublicKey, owner: PublicKey, plan: LimitPlan): LimitedWalletRow {
  const userId = currentUserId();
  const signer = Keypair.generate();
  const [address] = PublicKey.findProgramAddressSync([Buffer.from(WALLET_PDA_SEED), config.toBuffer()], SWIG_PROGRAM);
  getDb().transaction(() => {
    getDb().prepare(`DELETE FROM limited_wallets WHERE user_id = ? AND status = 'creating'`).run(userId);
    getDb()
      .prepare(
        `INSERT INTO limited_wallets (user_id, address, config_address, owner_address, signer_address, hedge_usd, limits, security_usdc, status, created_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'creating', ?)`
      )
      .run(userId, address.toBase58(), config.toBase58(), owner.toBase58(), signer.publicKey.toBase58(), plan.hedgeUsd, JSON.stringify(plan.limits), plan.securityUsdc, Date.now());
    setSecret(userId, SECRET, Buffer.from(signer.secretKey).toString("base64"));
  })();
  return currentLimitedWallet()!;
}

export async function addToLimitedWallet(usdcBase: bigint): Promise<string> {
  const row = currentLimitedWallet();
  if (row?.status !== "active") throw new LimitedWalletError("there is no separate wallet to add to");
  const owner = new PublicKey(row.ownerAddress);
  await assertHasUsdc(owner, usdcBase);
  const { collateralUsd } = await getKaminoAccount(row.address, []);
  const free = (await getRawTokenBalance(new PublicKey(row.address), USDC_MINT)) + usdcBase;
  const move = await buildFor(
    { feePayer: owner },
    fundingInstructions(owner, new PublicKey(row.address), usdcBase),
    [],
    `Move ${usdcIn(usdcBase)} USDC from your wallet to the separate wallet.`
  );
  const short = atLeastZero(BigInt(row.securityUsdc) - toRaw(collateralUsd, 6));
  const signed = await requestApproval(owner, [move, ...(short > 0n && short <= free ? await securitySteps(row, collateralUsd) : [])]);
  let last = "";
  for (const tx of signed) last = await sendBuilt(tx);
  return last;
}

/**
 * Moves USDC back to the user's own wallet, and its SOL too once the wallet is cancelled. If that takes the
 * security as well, the lender gives it back first, which their wallet asks about separately. While a hedge is
 * open the security stays.
 */
export async function takeFromLimitedWallet(id: number, amount: bigint | "all"): Promise<string> {
  const row = rows(`id = ?`, id)[0];
  if (!row || row.status === "creating") throw new LimitedWalletError("there is no such wallet");
  const asOwner = limitedWalletAsOwner(row);
  const { owner: wallet, feePayer: owner } = asOwner;
  const account = await getKaminoAccount(row.address, []);
  let usdcHeld = await getRawTokenBalance(wallet, USDC_MINT);
  if ((amount === "all" || amount > usdcHeld) && account.collateralUsd > 0.01 && account.debtUsd <= 0.01) {
    const steps = await prepareKaminoOp(asOwner, { kind: "withdrawCollateral", usdcBase: "all" }, "Take all the security back from Kamino into the separate wallet.");
    for (const signed of await asOwner.sign(steps)) await sendBuilt(signed);
    usdcHeld = await getRawTokenBalance(wallet, USDC_MINT);
  }
  const lamports = await getConnection().getBalance(wallet);
  const usdcBase = amount === "all" ? usdcHeld : amount;
  if (usdcBase > usdcHeld) throw new LimitedWalletError(`the separate wallet has ${usdcIn(usdcHeld)} USDC free to take out`);
  const spareSol = row.status === "cancelled" && amount === "all" ? Math.max(0, lamports - KEEP_LAMPORTS) : 0;
  const mint = new PublicKey(USDC_MINT);
  const ixs: TransactionInstruction[] = [];
  if (usdcBase > 0n) {
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(owner, usdcAccount(owner), owner, mint),
      createTransferCheckedInstruction(usdcAccount(wallet), mint, usdcAccount(owner), wallet, usdcBase, 6)
    );
  }
  if (spareSol > 0) ixs.push(SystemProgram.transfer({ fromPubkey: wallet, toPubkey: owner, lamports: spareSol }));
  if (ixs.length === 0) throw new LimitedWalletError("the separate wallet has nothing free to take out");
  const what = [usdcBase > 0n ? `${usdcIn(usdcBase)} USDC` : "", spareSol > 0 ? `${(spareSol / 1e9).toFixed(4)} SOL` : ""].filter(Boolean).join(" and ");
  const [signed] = await asOwner.sign([await buildFor(asOwner, ixs, [], `Move ${what} from the separate wallet back to your own.`)]);
  return sendBuilt(signed!);
}

/**
 * Takes Gap Guard's key off the wallet. From then on only the user can use it, and closing a hedge that is
 * still open in it asks them to approve.
 */
export async function cancelLimitedWallet(): Promise<void> {
  const row = currentLimitedWallet();
  if (!row) throw new LimitedWalletError("there is no separate wallet to cancel");
  const connection = getConnection();
  const owner = new PublicKey(row.ownerAddress);
  const swig = await fetchNullableSwig(connection, new PublicKey(row.configAddress));
  const role = swig?.findRolesByEd25519SignerPk(new PublicKey(row.signerAddress))[0];
  if (swig && role) {
    const built = await buildFor(
      { feePayer: owner },
      await getRemoveAuthorityInstructions(swig, OWNER_ROLE, role.id),
      [],
      "Take away Gap Guard's permission to use the separate wallet. Your money stays in it until you move it back."
    );
    const [signed] = await requestApproval(owner, [built]);
    await sendBuilt(signed!);
  }
  setStatus(row.id, "cancelled");
  logger.warn({ userId: currentUserId() }, "limited wallet cancelled");
  // Only the leftover fees are at stake here, so a failure must not make the cancelling look undone.
  const returned = await returnFees(signerOf(row), owner).then(() => true, (err: unknown) => {
    logger.warn({ err }, "couldn't return the leftover network fees");
    return false;
  });
  if (returned) deleteSecret(currentUserId(), SECRET);
}

async function returnFees(signer: Keypair, owner: PublicKey): Promise<void> {
  const lamports = (await getConnection().getBalance(signer.publicKey)) - FEE_FOR_SWEEP;
  if (lamports <= 0) return;
  const built = await buildFor({ feePayer: signer.publicKey }, [SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: owner, lamports })], [], "");
  built.tx.sign([signer]);
  await sendBuilt(built);
}
