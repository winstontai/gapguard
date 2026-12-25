/**
 * Hedges paid from a user's own wallet, end to end on a local copy of mainnet with fake funds: the real
 * lending and swap programs, with a stand-in for the browser that signs like a wallet would.
 *
 *   surfpool start --network mainnet
 *   RUN_MODE=mainnet-live SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_WS_URL=ws://127.0.0.1:8900 \
 *   DATABASE_PATH=$(mktemp -d)/fork.sqlite npx tsx scripts/fork-wallets.ts approve|away|limited|cancel-open|night-approve|night-limited|own-loan|interest|broken-setup|low-sol|refused-buyback|price-jump
 */
import { Keypair, PublicKey, sendAndConfirmTransaction, SystemProgram, Transaction } from "@solana/web3.js";
import { recordHedge } from "../src/hedge/executor.js";
import { executeSwap, getQuote, USDC_MINT } from "../src/hedge/jupiter.js";
import { executeKaminoOp, MAX_LOAN_FEE_LAMPORTS } from "../src/hedge/kamino.js";
import { hedgeWalletMode, readHedgeAccounts } from "../src/hedge/wallets.js";
import { getDb, listPendingHedges } from "../src/portfolio/db.js";
import { Protection } from "../src/protection/engine.js";
import { SettingsStore } from "../src/settings.js";
import { pendingApproval } from "../src/wallet/approvals.js";
import { getRawTokenBalance } from "../src/wallet/balances.js";
import { getConnection } from "../src/wallet/connection.js";
import { buildFor, sendBuilt, type HedgeWallet } from "../src/wallet/hedgeWallet.js";
import { currentLimitedWallet, KEY_LAMPORTS, limitedHedgeWallet, limitedWalletAsOwner } from "../src/wallet/limitedWallet.js";
import { resolveTicker } from "../src/xstocks/resolver.js";
import { resolveUnderlying } from "../src/xstocks/underlying.js";
import { moveIn, person, post, proveWallet, signMessage, user, userAddress } from "./fork-person.js";
import { check, giveTokens, swaps } from "./fork-setup.js";

const part = process.argv[2];
const TICKER = process.env.FORK_TICKER ?? "QQQX";
const xstock = resolveTicker(TICKER)!;
const connection = getConnection();
const settings = new SettingsStore();
async function refused(attempt: () => Promise<unknown>, why: RegExp, what: string): Promise<void> {
  const message = await attempt().then(() => "it worked", (err: Error) => err.message);
  if (!why.test(message)) console.log(`      got: ${message.slice(0, 400)}`);
  check(why.test(message), what);
}
const hedge = (side: "open" | "unwind", amount: number | "all") => recordHedge(side, TICKER, amount, () => settings.get(), "fork:wallets");
const usdc = async (who: PublicKey) => Number(await getRawTokenBalance(who, USDC_MINT)) / 1e6;
const loan = async () => {
  const accounts = await readHedgeAccounts([xstock.mint]);
  return { debt: accounts.reduce((s, a) => s + (a.account.debts.get(xstock.mint) ?? 0), 0), collateral: accounts.reduce((s, a) => s + a.account.collateralUsd, 0) };
};

await moveIn(resolveUnderlying(TICKER)!, TICKER);
const SIZE = 50;
await refused(() => hedge("open", SIZE), /connect your wallet/, "no wallet, no hedge");
const wrong = await post("prove/start", { address: userAddress });
await refused(() => post("prove/finish", { signature: signMessage(wrong.message, Keypair.generate()), wallet: "Phantom" }), /doesn't match/, "someone else's signature doesn't prove the wallet");
await refused(() => post("prove/finish", { signature: signMessage(wrong.message), wallet: "Phantom" }), /took too long/, "a message can't be used a second time");
await proveWallet();
check(hedgeWalletMode() === "approve", "a signed message proves the wallet");

if (part === "approve" || part === "away") {
  const before = await usdc(user.publicKey);
  if (part === "approve") {
  person.answer = "decline";
  await refused(() => hedge("open", SIZE), /didn't approve/, "declining opens nothing");
  person.answer = "tamper";
  await refused(() => hedge("open", SIZE), /can't be used/, "a changed transaction isn't sent");
  check((await loan()).debt === 0 && (await usdc(user.publicKey)) === before, "and no money moved");
  }

  person.answer = "approve";
  person.asked.length = 0;
  const opened = await hedge("open", SIZE);
  check(person.asked.length === 1 && person.asked[0]!.length === 2 && opened.signatures.length === 2, "opening asks once, for both transactions");
  check((await loan()).debt > 0, "the hedge is open, paid from the user's own wallet");

  if (part === "away") {
  person.away = true;
  const stillOpen = await loan();
  // Nobody at the browser: the request can't be answered, so nothing changes.
  await refused(() => hedge("unwind", "all"), /in time|Open Gap Guard/, "closing while the user is away doesn't happen");
  check((await loan()).debt >= stillOpen.debt && listPendingHedges().length === 0, "the hedge is still open, and nothing is left half done");
  person.away = false;
  pendingApproval(userAddress);
  }

  person.asked.length = 0;
  await hedge("unwind", "all");
  const after = await loan();
  check(person.asked.length === 1, "closing asks once");
  check(after.debt === 0 && after.collateral < 0.01, "the loan is repaid and the security is back");
  console.log(`      ${before.toFixed(2)} USDC before, ${(await usdc(user.publicKey)).toFixed(2)} after`);
} else if (part === "limited") {
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  console.log("      plan", plan);
  person.answer = "approve once, then decline";
  await refused(() => post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks }), /didn't approve/, "stopping halfway through making it");
  check(currentLimitedWallet()?.status === "creating" && hedgeWalletMode() === "approve", "Gap Guard has no way in yet");
  const half = currentLimitedWallet()!.address;
  person.answer = "approve";
  const { address } = await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  check(address === half && hedgeWalletMode() === "limited", "doing it again carries on, and the separate wallet is active");
  const wallet = new PublicKey(address);

  person.asked.length = 0;
  person.away = true;
  const solBefore = await connection.getBalance(wallet);
  getDb().prepare("UPDATE limited_wallets SET program_slot = 1").run();
  await refused(() => hedge("open", SIZE), /Swig.* was changed/, "nothing opens after Swig was changed");
  await post("limited/resume");
  getDb().prepare("UPDATE limited_wallets SET lender_slot = 1").run();
  await refused(() => hedge("open", SIZE), /Kamino's lending program was changed/, "nor after Kamino was changed");
  await post("limited/resume");
  const opened = await hedge("open", SIZE);
  // Both changed again with a hedge open: closing it still has to work.
  getDb().prepare("UPDATE limited_wallets SET program_slot = 1, lender_slot = 1").run();
  console.log("     ", opened.detail);
  check((await loan()).debt > 0, "a hedge opens with nobody there");
  await hedge("unwind", "all");
  const closed = await loan();
  check(closed.debt === 0 && closed.collateral > 200, `and closes, with the security left at Kamino ($${closed.collateral.toFixed(2)})`);
  const solSpent = solBefore - (await connection.getBalance(wallet));
  check(solSpent <= KEY_LAMPORTS, `costing no more SOL than the key may spend (${solSpent / 1e9})`);
  check(person.asked.length === 0, "without asking the user's wallet");
  await post("limited/resume");
  await refused(() => hedge("open", SIZE), /earlier hedges used up.*refills in about \d+ hours/, "a second one right after is over the limits");
  console.log(`      separate wallet: ${(await usdc(wallet)).toFixed(2)} USDC, ${(await connection.getBalance(wallet)) / 1e9} SOL; key: ${(await connection.getBalance(new PublicKey(currentLimitedWallet()!.signerAddress))) / 1e9} SOL`);
  person.away = false;

  const id = currentLimitedWallet()!.id;
  const signer = new PublicKey(currentLimitedWallet()!.signerAddress);
  pendingApproval(userAddress);
  await post("limited/cancel");
  check(currentLimitedWallet() === null && hedgeWalletMode() === "approve", "cancelled");
  check((await connection.getBalance(signer)) === 0, "the leftover fees went back");
  const had = await usdc(user.publicKey);
  await post("limited/take", { id, usdc: "all" });
  check((await loan()).collateral < 0.01, "the security came back too");
  check((await usdc(wallet)) === 0 && (await usdc(user.publicKey)) > had, "the money is back in the user's own wallet");
} else if (part === "cancel-open") {
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  await hedge("open", SIZE);
  await post("limited/cancel");
  check((await loan()).debt > 0, "cancelling with a hedge open leaves it open");
  person.asked.length = 0;
  await hedge("unwind", "all");
  const closed = await loan();
  check(closed.debt === 0 && closed.collateral < 0.01 && person.asked.length >= 1, "and the user closes it from the same wallet, by approving");
} else if (part === "night-approve" || part === "night-limited") {
  // The hedging rule itself, for one risky night: it opens at the close and closes at the reopening.
  settings.update({ maxUsdPerHedge: SIZE });
  if (part === "night-limited") {
    const plan = await post("limited/plan", { hedgeUsd: SIZE });
    await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  }
  let later = 0;
  const closeAt = Date.now() + 5 * 60_000;
  const night = { closeAt, reopenAt: closeAt + 17 * 3_600_000 };
  const told: string[] = [];
  const protection = new Protection(settings, {
    available: true,
    now: () => Date.now() + later,
    session: () => night,
    risk: async () => ({ sizePct: 2, calmerPct: 95, risky: true, results: null }),
    staleAccounts: () => new Set(),
    notify: async (text) => told.push(text) > 0,
  });
  person.asked.length = 0;
  if (part === "night-approve") {
    await refused(async () => protection.setMode("auto"), /confirm every transaction/, "it can't act on its own with a wallet that has to be asked");
    protection.setMode("approve");
    await protection.tick();
    const [open] = protection.proposalsView();
    check(open !== undefined && (await loan()).debt === 0, "it asks at the close, and opens nothing by itself");
    await protection.approve(open!.id as number);
    check(person.asked.length === 1 && (await loan()).debt > 0, "a yes opens it, once the wallet approved");
    later = 18 * 3_600_000;
    await protection.tick();
    const close = protection.proposalsView().find((p) => p.side === "unwind");
    check(close !== undefined && (await loan()).debt > 0, "at the reopening it asks to close, and the hedge stays open until then");
    await protection.approve(close!.id as number);
    check(person.asked.length === 2, "closing asks the wallet once more");
  } else {
    protection.setMode("auto");
    person.asked.length = 0;
    person.away = true;
    await protection.tick();
    check((await loan()).debt > 0, "it opens at the close with nobody there");
    later = 18 * 3_600_000;
    await protection.tick();
    check(person.asked.length === 0, "it closes without asking either");
  }
  const after = await loan();
  const kept = part === "night-limited";
  check(after.debt === 0 && (kept ? after.collateral > 200 : after.collateral < 0.01), `the hedge is closed and the security is ${kept ? "kept for the next one" : "back"}`);
  await protection.tick();
  check(protection.proposalsView().length === 0, "and nothing is left to answer");
  console.log("      told:", told);
} else if (part === "own-loan") {
  // The user's own business with the same lender, which Gap Guard has to leave alone.
  const own: HedgeWallet = {
    kind: "approve", owner: user.publicKey, feePayer: user.publicKey, interactive: true,
    async sign(txs) {
      for (const { tx } of txs) tx.sign([user]);
      return txs;
    },
  };
  await executeKaminoOp(own, { kind: "deposit", usdcBase: 100_000_000n }, "");
  await refused(() => hedge("open", SIZE), /isn't part of an open hedge/, "no hedge from a wallet with the user's own money at Kamino");
  await refused(() => hedge("unwind", "all"), /no open Kamino short/, "and closing doesn't take that money out");
  await post("forget");
  await proveWallet();
  check(true, "the wallet can still be changed");
  await executeKaminoOp(own, { kind: "withdrawCollateral", usdcBase: "all" }, "");
  await hedge("open", SIZE);
  const ours = (await loan()).debt;
  await executeKaminoOp(own, { kind: "borrow", xstockMint: xstock.mint, qtyBase: 5_000_000n, depositUsdcBase: 100_000_000n }, "");
  check((await loan()).debt > ours * 1.5, "later the user borrows more of the same stock themselves");
  await refused(() => post("forget"), /close your open hedges/, "a hedge of ours still holds the wallet");
  await hedge("unwind", "all");
  const left = await loan();
  check(Math.abs(left.debt - 0.05) < 0.001 && left.collateral > 200, `closing the hedge leaves their own loan (${left.debt.toFixed(4)}) and the security`);
  await refused(() => hedge("unwind", "all"), /wasn't opened by Gap Guard/, "and closing again doesn't touch it");
} else if (part === "interest") {
  // A long wait can't be played here, because Kamino refuses old prices. Writing down that a little less was
  // borrowed looks the same from here: more is owed than Gap Guard's records say.
  const earns = (part: number) =>
    getDb().prepare("UPDATE hedge_steps SET data = json_set(data, '$.qtyBase', CAST(CAST(json_extract(data, '$.qtyBase') * ? AS INTEGER) AS TEXT)) WHERE step = 'borrow'").run(1 - part);
  await hedge("open", SIZE);
  const opened = (await loan()).debt;
  earns(0.02);
  await hedge("unwind", SIZE * 0.92);
  const rest = await loan();
  check(rest.debt > opened * 0.05 && rest.debt < opened * 0.12, `most of it is closed (${rest.debt.toFixed(6)} of ${opened.toFixed(6)} left)`);
  await hedge("unwind", "all");
  const closed = await loan();
  check(closed.debt === 0 && closed.collateral < 0.01, "closing the rest takes the interest with it, and the security comes back");
  // The same, with the last part closed by amount: it covers what was borrowed, but not the interest.
  await hedge("open", SIZE);
  earns(0.02);
  await hedge("unwind", SIZE * 0.99);
  const all = await loan();
  check(all.debt === 0 && all.collateral < 0.01, "so does closing all that was borrowed by amount");
} else if (part === "broken-setup") {
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  const setUp = () => post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  const send = connection.sendRawTransaction.bind(connection);
  let sent = 0;
  // The wallet is made and the money moved. Then the network goes away.
  connection.sendRawTransaction = async (...args) => {
    if (++sent > 2) throw new Error("the network is down");
    return send(...args);
  };
  await refused(setUp, /network is down/, "setting up breaks off after the money moved");
  connection.sendRawTransaction = send;
  const shown = async () => (await post("hedging")).limited as { id: number; address: string; configAddress: string; status: string; usdc: number; sol: number }[];
  const [half] = await shown();
  check(half?.status === "creating" && half.usdc === plan.suggestedUsdc && half.configAddress.length > 30, `the dashboard shows it, with its addresses and ${half?.usdc} USDC`);

  const other = Keypair.generate();
  await proveWallet(other);
  await refused(setUp, /already started a separate wallet from/, "a new one can't be started from another wallet");
  check((await shown())[0]?.address === half!.address, "and the first is still there");
  await proveWallet();

  const had = await usdc(user.publicKey);
  await post("limited/take", { id: half!.id, usdc: "all" });
  check((await usdc(user.publicKey)) === had + half!.usdc && (await shown())[0]!.sol < 0.002, "the money can be taken out before it is finished");

  sent = 0;
  connection.sendRawTransaction = async (...args) => {
    if (++sent > 1) throw new Error("the network is down");
    return send(...args);
  };
  await refused(setUp, /network is down/, "it breaks off again after the money moved");
  connection.sendRawTransaction = send;
  // Everything the user has left is less than the full amount, which is already in there.
  await giveTokens(userAddress, USDC_MINT, 1_000_000);
  await setUp();
  const [finished] = await shown();
  check(finished?.address === half!.address && finished.status === "active" && hedgeWalletMode() === "limited", "carrying on finishes the same wallet, without moving the money twice");
  await hedge("open", SIZE);
  await hedge("unwind", "all");
  check((await loan()).debt === 0, "and it can hedge");

  await post("limited/cancel");
  await post("limited/take", { id: half!.id, usdc: "all" });
  await giveTokens(userAddress, USDC_MINT, 2_000_000_000);
  person.answer = "approve once, then decline";
  await refused(setUp, /didn't approve/, "another one, stopped before any money moved");
  person.answer = "approve";
  await post("limited/cancel");
  check((await shown()).every((w) => w.status === "cancelled") && currentLimitedWallet() === null, "can be cancelled");
} else if (part === "low-sol") {
  // Swaps through other tokens open accounts for them, which the key pays for out of the wallet's SOL.
  swaps.direct = false;
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  const wallet = new PublicKey(currentLimitedWallet()!.address);
  /** The user takes SOL out of their separate wallet with other software, down to `keep`. */
  const drainTo = async (keep: number) => {
    const as = limitedWalletAsOwner(currentLimitedWallet()!);
    const lamports = (await connection.getBalance(wallet)) - keep;
    const built = await buildFor(as, [SystemProgram.transfer({ fromPubkey: wallet, toPubkey: user.publicKey, lamports })], [], "Take SOL out");
    for (const signed of await as.sign([built])) await sendBuilt(signed);
  };
  await drainTo(4_000_000);
  await refused(() => hedge("open", SIZE), /low on SOL/, "no hedge opens without the SOL to close it");
  check((await loan()).debt === 0, "and nothing was borrowed");
  const solOfUser = await connection.getBalance(user.publicKey);
  const elsewhere = Keypair.generate();
  const pay = (from: Keypair, to: PublicKey, lamports: number) =>
    sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports })), [from]);
  await pay(user, elsewhere.publicKey, solOfUser - 8_000_000);
  const solBefore = await connection.getBalance(wallet);
  const usdcBefore = await usdc(wallet);
  const added = await post("limited/add", { usdc: 5 });
  check(Math.abs((await usdc(wallet)) - usdcBefore - 5) < 0.01 && added.solStillLow === true, "money still moves when the user can't spare enough SOL, and the answer says SOL is low");
  const solAdded = (await connection.getBalance(wallet)) - solBefore;
  check(solAdded > 2_000_000 && solAdded < 3_000_000, `and as much SOL as they can spare moves with it (${solAdded / 1e9})`);
  await pay(elsewhere, user.publicKey, solOfUser - 9_000_000);
  check((await post("limited/add", { usdc: 5 })).solStillLow === false, "and no longer says so once it is topped up");
  check((await connection.getBalance(wallet)) >= 2 * KEY_LAMPORTS, "adding money tops up the SOL");
  const before = await connection.getBalance(wallet);
  await hedge("open", SIZE);
  check(before - (await connection.getBalance(wallet)) > 2_000_000, "selling through another token opens an account for it");
  await drainTo(2_000_000);
  await hedge("unwind", "all");
  check((await loan()).debt === 0 && (await connection.getBalance(wallet)) === 2_000_000, "with too little SOL left for that, closing uses a single pool");
} else if (part === "refused-buyback") {
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  // As if the lending market were very busy.
  connection.getRecentPrioritizationFees = async () => [{ slot: 1, prioritizationFee: 50_000_000 }];
  const keyAccount = new PublicKey(currentLimitedWallet()!.signerAddress);
  const feesBefore = await connection.getBalance(keyAccount);
  await hedge("open", SIZE);
  // The first buyback Jupiter builds pays out to someone else, so it is refused before anything is signed.
  const plain = globalThis.fetch;
  let built = 0;
  let singlePool = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/onlyDirectRoutes=true/.test(url)) singlePool++;
    if (!url.endsWith("/swap") || built++ > 0) return plain(input, init);
    const body = JSON.parse(String(init!.body));
    return plain(input, { ...init, body: JSON.stringify({ ...body, userPublicKey: userAddress }) });
  };
  await hedge("unwind", "all");
  globalThis.fetch = plain;
  check(built === 2 && singlePool > 0, "a buyback refused before it was sent is tried once more, through a single pool");
  check((await loan()).debt === 0, "and closes the hedge");
  const paid = feesBefore - (await connection.getBalance(keyAccount));
  check(paid >= 2 * MAX_LOAN_FEE_LAMPORTS && paid < 4_000_000, `in a busy market borrowing and repaying pay the most they may, and no more (${paid / 1e9} SOL for the whole hedge)`);
  const buybacks = getDb().prepare("SELECT status FROM hedge_steps WHERE step = 'buyback'").all() as { status: string }[];
  check(buybacks.length === 1 && buybacks[0]!.status === "confirmed", "and is written down as one buyback");
} else if (part === "price-jump") {
  // Prices can't be moved here. Using up part of the USDC limit first does the same: closing costs more than is left.
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc, stocks: plan.stocks });
  await hedge("open", SIZE);
  const opened = (await loan()).debt;
  await executeSwap(limitedHedgeWallet(currentLimitedWallet()!), await getQuote(USDC_MINT, resolveTicker("SPYX")!.mint, 20_000_000n, 100), "");
  person.asked.length = 0;
  const first = await hedge("unwind", "all");
  const left = (await loan()).debt;
  console.log(`      ${first.detail}`);
  check(left > 0 && left < opened * 0.3 && person.asked.length === 0, `it closes what the limit covers (${((1 - left / opened) * 100).toFixed(0)}%) with nobody there`);
  check(/still open.*refills in about \d+ hours/.test(first.rest ?? ""), "and says what is left and when that can close");
  // Trying again may close one more small piece, but it soon has to stop instead of going on in crumbs.
  let more = 0;
  let stopped = "";
  while (!stopped && more < 4) stopped = await hedge("unwind", "all").then(() => (more++, ""), (err: Error) => err.message);
  console.log(`      ${more} more, then: ${stopped}`);
  check(/limit doesn't leave enough room/.test(stopped) && more <= 2, "then the rest has to wait for the limit");
  check((await loan()).debt > 0, "and is still open");
  await post("limited/cancel");
  await hedge("unwind", "all");
  const closed = await loan();
  check(closed.debt === 0 && closed.collateral < 0.01, "or the user takes over and closes it");
} else throw new Error("say which part: approve, away, limited, cancel-open, night-approve, night-limited, own-loan, interest, broken-setup, low-sol, refused-buyback or price-jump");

console.log("steps", getDb().prepare("SELECT h.id, h.side, h.status, group_concat(s.step || ':' || s.status, ' ') AS steps FROM hedge_ledger h LEFT JOIN hedge_steps s ON s.hedge_id = h.id GROUP BY h.id").all());
process.exit(0);
