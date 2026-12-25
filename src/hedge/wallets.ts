import { PublicKey } from "@solana/web3.js";
import { config, isLiveMode } from "../config.js";
import { hasHedgedFrom, listHedgeWallets, listOpenedLoans, LOAN_DUST, type OpenedLoan } from "../portfolio/db.js";
import { assertPageOpen, requestApproval } from "../wallet/approvals.js";
import type { HedgeWallet } from "../wallet/hedgeWallet.js";
import { loadKeypair } from "../wallet/keypair.js";
import { assertLocalCopy } from "../wallet/localCopy.js";
import { currentLimitedWallet, limitedHedgeWallet, limitedWalletAsOwner, listLimitedWallets } from "../wallet/limitedWallet.js";
import { verifiedWallet } from "../wallet/ownership.js";
import { getKaminoAccount, type KaminoAccount } from "./kamino.js";
import { resolveTicker, type XStockEntry } from "../xstocks/resolver.js";
import { isHedgeRunning, withHedgeLock } from "./journal.js";
import { RiskLimitError } from "./riskLimits.js";

/**
 * How the current user's hedges are paid for:
 *  - practice: nothing is real, so nothing pays
 *  - approve: from the user's own wallet, which asks them each time, for closing too
 *  - limited: from something Gap Guard can sign for on its own
 *  - none: real hedging is on, but no wallet is set up
 */
export type HedgeWalletMode = "practice" | "approve" | "limited" | "none";

export function hedgeWalletMode(): HedgeWalletMode {
  if (!isLiveMode) return "practice";
  if (config.TEST_WALLET || currentLimitedWallet()?.status === "active") return "limited";
  return verifiedWallet() ? "approve" : "none";
}

function testWallet(): HedgeWallet {
  const keypair = loadKeypair();
  return {
    kind: "test",
    owner: keypair.publicKey,
    feePayer: keypair.publicKey,
    interactive: false,
    async sign(txs) {
      await assertLocalCopy();
      for (const { tx } of txs) tx.sign([keypair]);
      return txs;
    },
  };
}

function approvalWallet(address: string): HedgeWallet {
  const owner = new PublicKey(address);
  return { kind: "approve", owner, feePayer: owner, interactive: true, sign: (txs) => requestApproval(owner, txs) };
}

/** What pays for a new hedge. */
export function currentHedgeWallet(): HedgeWallet {
  if (config.TEST_WALLET) return testWallet();
  const limited = currentLimitedWallet();
  if (limited?.status === "active") return limitedHedgeWallet(limited);
  const own = verifiedWallet();
  if (own) return approvalWallet(own.address);
  throw new RiskLimitError("connect your wallet and confirm it is yours first, so it can pay for hedges");
}

/** The wallet an earlier hedge was paid from. Undefined if this user can't sign for it any more. */
export function hedgeWalletAt(address: string): HedgeWallet | undefined {
  if (config.TEST_WALLET) {
    const wallet = testWallet();
    return wallet.owner.toBase58() === address ? wallet : undefined;
  }
  const limited = listLimitedWallets().find((w) => w.address === address);
  if (limited) return limited.status === "active" ? limitedHedgeWallet(limited) : limitedWalletAsOwner(limited);
  return verifiedWallet()?.address === address ? approvalWallet(address) : undefined;
}

/** Every wallet that may hold one of this user's live hedges, the current one first. */
export function hedgeAddresses(): string[] {
  if (!isLiveMode) return [];
  const current = config.TEST_WALLET
    ? loadKeypair().publicKey.toBase58()
    : ((currentLimitedWallet()?.status === "active" ? currentLimitedWallet()?.address : undefined) ?? verifiedWallet()?.address);
  return [...new Set([...(current ? [current] : []), ...listHedgeWallets()])];
}

export async function readHedgeAccounts(mints: string[]): Promise<{ address: string; account: KaminoAccount }[]> {
  return Promise.all(hedgeAddresses().map(async (address) => ({ address, account: await getKaminoAccount(address, mints) })));
}

/** A wallet used only by Gap Guard, so every loan in it is ours. The user's own wallet can hold others. */
const isDedicated = (address: string) => config.TEST_WALLET || listLimitedWallets().some((w) => w.address === address);

/** This user's wallets that still owe something Gap Guard borrowed. */
async function walletsWithLoan(): Promise<string[]> {
  return (await readHedgeAccounts([]))
    .filter(({ address, account }) => account.debtUsd > 0.01 && (isDedicated(address) || listOpenedLoans(address).size > 0))
    .map((a) => a.address);
}

export const hasOpenLoan = async (): Promise<boolean> => (await walletsWithLoan()).length > 0;

/** Interest up to this part of what was borrowed counts as ours. Anything beyond that is taken to be someone else's loan. */
const INTEREST_ROOM = 0.1;

/** What Gap Guard's own loan in this wallet can have grown to, in whole tokens. */
function ownLoan(loan: OpenedLoan | undefined, decimals: number): { left: number; most: number } {
  const [left, borrowed] = [loan?.left ?? 0n, loan?.borrowed ?? 0n].map((raw) => Number(raw) / 10 ** decimals) as [number, number];
  return { left, most: left + borrowed * INTEREST_ROOM };
}

/** How much of what is owed on an xStock is ours to close, in whole tokens: all of it, unless part was borrowed outside Gap Guard. */
export function loanToClose(wallet: HedgeWallet, xstock: XStockEntry, owedQty: number): number {
  if (wallet.kind !== "approve") return owedQty;
  const { left, most } = ownLoan(listOpenedLoans(wallet.owner.toBase58()).get(xstock.ticker), xstock.decimals);
  return owedQty > most ? left : owedQty;
}

/** Whether repaying this much leaves only interest. That has to go with it, or nothing would show the rest is ours. */
export function leavesOnlyInterest(wallet: HedgeWallet, xstock: XStockEntry, repayQty: number): boolean {
  if (wallet.kind !== "approve") return false;
  const { left } = ownLoan(listOpenedLoans(wallet.owner.toBase58()).get(xstock.ticker), xstock.decimals);
  return left > 0 && repayQty >= left - Number(LOAN_DUST) / 10 ** xstock.decimals;
}

/** Whether money left at the lender with no loan can be security from a hedge, and so be taken back with it. */
export const mayHoldOurSecurity = (wallet: HedgeWallet): boolean => !wallet.keepsSecurity && (wallet.kind !== "approve" || hasHedgedFrom(wallet.owner.toBase58()));

/** Refuses to hedge from a wallet with a loan or security of the user's own at this lender, because the two would mix. */
export async function assertOnlyOurLoans(wallet: HedgeWallet): Promise<void> {
  if (wallet.kind !== "approve") return;
  const address = wallet.owner.toBase58();
  const ours = [...listOpenedLoans(address)].flatMap(([ticker, loan]) => {
    const x = resolveTicker(ticker);
    return x ? [{ mint: x.mint, most: ownLoan(loan, x.decimals).most }] : [];
  });
  const account = await getKaminoAccount(address, ours.map((o) => o.mint));
  const known = account.debtPricing.reduce((sum, d) => sum + Math.min(d.qty, ours.find((o) => o.mint === d.mint)?.most ?? 0) * d.oraclePriceUsd, 0);
  if (ours.length > 0 ? account.debtUsd <= known + 1 : account.debtUsd <= 0.01 && account.collateralUsd <= 0.01) return;
  throw new RiskLimitError(
    "this wallet already has a loan or money in Kamino's xStocks market that isn't part of an open hedge. Take it out on Kamino first, or pay for hedges from another wallet, so the two don't mix"
  );
}

/**
 * Refuses to change the paying wallet while a hedge is open in another, because only that one can close it.
 * Going back to a wallet that has an open hedge is always allowed, so there is always a way to close it.
 */
export async function assertCanPayFrom(address: unknown): Promise<void> {
  if (verifiedWallet()?.address === address) return;
  const open = await walletsWithLoan();
  if (open.length === 0) return;
  const separate = listLimitedWallets();
  if (open.some((a) => (separate.find((w) => w.address === a)?.ownerAddress ?? a) === address)) return;
  throw new RiskLimitError("close your open hedges before changing the wallet that pays for them");
}

/** The wallet to close a hedge from: the one that owes this xStock, or failing that one with security left to take back. */
export async function walletToClose({ mint, ticker }: XStockEntry): Promise<HedgeWallet> {
  const accounts = await readHedgeAccounts([mint]);
  const owing = accounts.filter(({ account }) => (account.debts.get(mint) ?? 0) > 0);
  const active = currentLimitedWallet()?.address;
  const found =
    owing.find(({ address }) => isDedicated(address) || listOpenedLoans(address).has(ticker)) ??
    // The active separate wallet keeps its security on purpose, and money in a wallet never hedged from isn't ours.
    accounts.find(({ address, account }) => account.debtUsd <= 0.01 && account.collateralUsd > 0.01 && address !== active && hasHedgedFrom(address));
  if (!found && owing.length > 0) throw new RiskLimitError(`the ${ticker} loan in your wallet wasn't opened by Gap Guard. Close it on Kamino`);
  if (!found) return currentHedgeWallet();
  const wallet = hedgeWalletAt(found.address);
  if (!wallet) throw new RiskLimitError(`that hedge is in the wallet ${found.address}, which isn't connected any more. Connect it and confirm it is yours to close the hedge`);
  return wallet;
}

/** Changing who pays can't overlap with a hedge, which would then be left in a wallet nobody is asked about. */
export function betweenHedges<T>(fn: () => Promise<T>): Promise<T> {
  if (isHedgeRunning()) throw new RiskLimitError("a hedge is being opened or closed right now. Try again when it is done");
  return withHedgeLock(fn);
}

/**
 * Refuses to forget everything about a user while that could cost them money. Deleting takes away Gap Guard's
 * key and its warnings about an open hedge, and the only record here of where a separate wallet is. A cancelled
 * one may still hold something, so it counts too.
 */
export async function assertSafeToForget(): Promise<void> {
  if (listLimitedWallets().length > 0) throw new RiskLimitError("this account has a separate wallet that may still hold money, so it can't be deleted yet");
  if (isLiveMode && (await hasOpenLoan())) throw new RiskLimitError("close your open hedges first");
}

/** Refuses straight away if the user has to approve and isn't there to. */
export function assertCanSign(wallet: HedgeWallet): void {
  if (wallet.interactive) assertPageOpen(wallet.feePayer);
}
