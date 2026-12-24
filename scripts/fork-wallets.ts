/**
 * Hedges paid from a user's own wallet, end to end on a local copy of mainnet with fake funds: the real
 * lending and swap programs, with a stand-in for the browser that signs like a wallet would.
 *
 *   surfpool start --network mainnet
 *   RUN_MODE=mainnet-live SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_WS_URL=ws://127.0.0.1:8900 \
 *   DATABASE_PATH=$(mktemp -d)/fork.sqlite npx tsx scripts/fork-wallets.ts approve|away|limited|cancel-open
 */
import { sign as edSign, createPrivateKey } from "node:crypto";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { config } from "../src/config.js";
import { recordHedge } from "../src/hedge/executor.js";
import { USDC_MINT } from "../src/hedge/jupiter.js";
import { hedgeWalletMode, readHedgeAccounts } from "../src/hedge/wallets.js";
import { listHedgeSteps, listPendingHedges, getDb } from "../src/portfolio/db.js";
import { SettingsStore } from "../src/settings.js";
import { answerApproval, declineApproval, pendingApproval } from "../src/wallet/approvals.js";
import { getRawTokenBalance } from "../src/wallet/balances.js";
import { getConnection } from "../src/wallet/connection.js";
import { currentLimitedWallet } from "../src/wallet/limitedWallet.js";
import { handleWalletRoute } from "../src/web/walletRoutes.js";
import { resolveTicker } from "../src/xstocks/resolver.js";

if (!["127.0.0.1", "localhost"].includes(new URL(config.SOLANA_RPC_URL).hostname)) throw new Error("this only runs against a local fork");

// A fork freezes accounts when it first touches them, and market makers that re-quote every slot refuse that.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (input instanceof URL && input.pathname.endsWith("/quote")) input.searchParams.set("dexes", "Raydium CLMM,Whirlpool,Meteora DLMM");
  // Jupiter's free tier allows about one request a second, and these tests run side by side.
  for (let attempt = 0; ; attempt++) {
    const res = await realFetch(input, init);
    if (res.status !== 429 || attempt === 4) return res;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
};

const part = process.argv[2];
const TICKER = process.env.FORK_TICKER ?? "QQQX";
const xstock = resolveTicker(TICKER)!;
const connection = getConnection();
const settings = new SettingsStore();
const user = Keypair.generate();
const t0 = Date.now();

function check(ok: boolean, what: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  if (!ok) process.exit(1);
}
async function refused(attempt: () => Promise<unknown>, why: RegExp, what: string): Promise<void> {
  const message = await attempt().then(() => "it worked", (err: Error) => err.message);
  if (!why.test(message)) console.log(`      got: ${message.slice(0, 400)}`);
  check(why.test(message), what);
}
const post = (path: string, body: Record<string, unknown> = {}) => handleWalletRoute(`POST /api/wallet/${path}`, body) as Promise<any>;
const hedge = (side: "open" | "unwind", amount: number | "all") => recordHedge(side, TICKER, amount, () => settings.get(), "fork:wallets");
const usdc = async (who: PublicKey) => Number(await getRawTokenBalance(who, USDC_MINT)) / 1e6;
const loan = async () => {
  const accounts = await readHedgeAccounts([xstock.mint]);
  return { debt: accounts.reduce((s, a) => s + (a.account.debts.get(xstock.mint) ?? 0), 0), collateral: accounts.reduce((s, a) => s + a.account.collateralUsd, 0) };
};

/** What the person at the browser does when their wallet asks. */
let answer: "approve" | "decline" | "tamper" | "approve once, then decline" = "approve";
const asked: string[][] = [];
const seen = new Set<string>();
let away = false;
const browser = setInterval(() => {
  if (away) return;
  const p = pendingApproval(user.publicKey.toBase58());
  if (!p || seen.has(p.id)) return;
  seen.add(p.id);
  asked.push(p.transactions.map((t) => t.text));
  for (const t of p.transactions) console.log(`      wallet asks: ${t.text}`);
  if (answer === "decline") return declineApproval(p.id);
  if (p.address !== user.publicKey.toBase58()) throw new Error("asked the wrong wallet");
  const signed = p.transactions.map((t) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(t.base64, "base64"));
    if (answer === "tamper") tx.message.compiledInstructions.pop();
    tx.sign([user]);
    return Buffer.from(tx.serialize()).toString("base64");
  });
  if (answer === "approve once, then decline") answer = "decline";
  try { answerApproval(p.id, signed); } catch { /* the refusal reaches whoever asked */ }
}, 200);

function signMessage(message: string, key = user): string {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key.secretKey.slice(0, 32)]);
  return edSign(null, Buffer.from(message), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
}

getDb();
await connection.confirmTransaction(await connection.requestAirdrop(user.publicKey, 2e9));
await realFetch(config.SOLANA_RPC_URL, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_setTokenAccount", params: [user.publicKey.toBase58(), USDC_MINT, { amount: 2_000_000_000 }] }),
});

const SIZE = 50;
await refused(() => hedge("open", SIZE), /connect your wallet/, "no wallet, no hedge");
const wrong = await post("prove/start", { address: user.publicKey.toBase58() });
await refused(() => post("prove/finish", { signature: signMessage(wrong.message, Keypair.generate()), wallet: "Phantom" }), /doesn't match/, "someone else's signature doesn't prove the wallet");
await refused(() => post("prove/finish", { signature: signMessage(wrong.message), wallet: "Phantom" }), /took too long/, "a message can't be used a second time");
const { message } = await post("prove/start", { address: user.publicKey.toBase58() });
await post("prove/finish", { signature: signMessage(message), wallet: "Phantom" });
check(hedgeWalletMode() === "approve", "a signed message proves the wallet");

if (part === "approve" || part === "away") {
  const before = await usdc(user.publicKey);
  if (part === "approve") {
  answer = "decline";
  await refused(() => hedge("open", SIZE), /didn't approve/, "declining opens nothing");
  answer = "tamper";
  await refused(() => hedge("open", SIZE), /can't be used/, "a changed transaction isn't sent");
  check((await loan()).debt === 0 && (await usdc(user.publicKey)) === before, "and no money moved");
  }

  answer = "approve";
  asked.length = 0;
  const opened = await hedge("open", SIZE);
  check(asked.length === 1 && asked[0]!.length === 2 && opened.signatures.length === 2, "opening asks once, for both transactions");
  check((await loan()).debt > 0, "the hedge is open, paid from the user's own wallet");

  if (part === "away") {
  away = true;
  const stillOpen = await loan();
  // Nobody at the browser: the request can't be answered, so nothing changes.
  await refused(() => hedge("unwind", "all"), /in time|Open Gap Guard/, "closing while the user is away doesn't happen");
  check((await loan()).debt >= stillOpen.debt && listPendingHedges().length === 0, "the hedge is still open, and nothing is left half done");
  away = false;
  pendingApproval(user.publicKey.toBase58());
  }

  asked.length = 0;
  await hedge("unwind", "all");
  const after = await loan();
  check(asked.length === 1, "closing asks once");
  check(after.debt === 0 && after.collateral < 0.01, "the loan is repaid and the security is back");
  console.log(`      ${before.toFixed(2)} USDC before, ${(await usdc(user.publicKey)).toFixed(2)} after`);
} else if (part === "limited") {
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  console.log("      plan", plan);
  answer = "approve once, then decline";
  await refused(() => post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc }), /didn't approve/, "stopping halfway through making it");
  check(currentLimitedWallet()?.status === "creating" && hedgeWalletMode() === "approve", "Gap Guard has no way in yet");
  const half = currentLimitedWallet()!.address;
  answer = "approve";
  const { address } = await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc });
  check(address === half && hedgeWalletMode() === "limited", "doing it again carries on, and the separate wallet is active");
  const wallet = new PublicKey(address);

  asked.length = 0;
  away = true;
  const opened = await hedge("open", SIZE);
  console.log("     ", opened.detail);
  check((await loan()).debt > 0, "a hedge opens with nobody there");
  await hedge("unwind", "all");
  const closed = await loan();
  check(closed.debt === 0 && closed.collateral < 0.01, "and closes");
  check(asked.length === 0, "without asking the user's wallet");
  await refused(() => hedge("open", SIZE), /daily limit/, "a second one the same day is over the daily limits");
  console.log(`      separate wallet: ${(await usdc(wallet)).toFixed(2)} USDC, ${(await connection.getBalance(wallet)) / 1e9} SOL; key: ${(await connection.getBalance(new PublicKey(currentLimitedWallet()!.signerAddress))) / 1e9} SOL`);
  away = false;

  const id = currentLimitedWallet()!.id;
  const signer = new PublicKey(currentLimitedWallet()!.signerAddress);
  pendingApproval(user.publicKey.toBase58());
  await post("limited/cancel");
  check(currentLimitedWallet() === null && hedgeWalletMode() === "approve", "cancelled");
  check((await connection.getBalance(signer)) === 0, "the leftover fees went back");
  const had = await usdc(user.publicKey);
  await post("limited/take", { id, usdc: "all" });
  check((await usdc(wallet)) === 0 && (await usdc(user.publicKey)) > had, "the money is back in the user's own wallet");
} else if (part === "cancel-open") {
  const plan = await post("limited/plan", { hedgeUsd: SIZE });
  await post("limited/create", { hedgeUsd: SIZE, usdc: plan.suggestedUsdc });
  await hedge("open", SIZE);
  await post("limited/cancel");
  check((await loan()).debt > 0, "cancelling with a hedge open leaves it open");
  asked.length = 0;
  await hedge("unwind", "all");
  const closed = await loan();
  check(closed.debt === 0 && closed.collateral < 0.01 && asked.length >= 1, "and the user closes it from the same wallet, by approving");
} else throw new Error("say which part: approve, away, limited or cancel-open");

console.log("steps", getDb().prepare("SELECT h.id, h.side, h.status, group_concat(s.step || ':' || s.status, ' ') AS steps FROM hedge_ledger h LEFT JOIN hedge_steps s ON s.hedge_id = h.id GROUP BY h.id").all());
void listHedgeSteps;
clearInterval(browser);
process.exit(0);
