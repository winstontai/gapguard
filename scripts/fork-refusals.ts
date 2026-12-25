/**
 * What Solana refuses to do for Afterbell's key to a separate wallet, on a local copy of mainnet with fake
 * funds. Plays a thief who has the key. Every attempt is also made by the wallet's owner, where it has to
 * work: otherwise a refusal could just be a mistake in the attempt. Started like fork-wallets.ts.
 */
import {
  AuthorityType, createApproveInstruction, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction,
  createSetAuthorityInstruction, createTransferInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction, TransactionMessage, type AddressLookupTableAccount } from "@solana/web3.js";
import { Actions, createEd25519AuthorityInfo, fetchSwig, getAddAuthorityInstructions, getRemoveAuthorityInstructions } from "@swig-wallet/classic";
import { PROGRAM_ID, VanillaObligation } from "@kamino-finance/klend-sdk";
import { address } from "@solana/kit";
import { config } from "../src/config.js";
import { recordHedge } from "../src/hedge/executor.js";
import { getQuote, prepareSwap, USDC_MINT } from "../src/hedge/jupiter.js";
import { prepareKaminoOp, type KaminoOp } from "../src/hedge/kamino.js";
import { SettingsStore } from "../src/settings.js";
import { getConnection } from "../src/wallet/connection.js";
import { buildFor, sendBuilt, type HedgeWallet } from "../src/wallet/hedgeWallet.js";
import { currentLimitedWallet, limitedHedgeWallet, limitedWalletAsOwner, KEY_LAMPORTS } from "../src/wallet/limitedWallet.js";
import { resolveTicker } from "../src/xstocks/resolver.js";
import { moveIn, person, post, proveWallet, user } from "./fork-person.js";
import { check, giveTokens } from "./fork-setup.js";

const connection = getConnection();
const USDC = new PublicKey(USDC_MINT);
const USDT = new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
const qqqx = resolveTicker("QQQX")!;

await moveIn("QQQ", "QQQX");
await proveWallet();
const plan = await post("limited/plan", { hedgeUsd: 50 });
console.log("      plan", plan);
await post("limited/create", { hedgeUsd: 50, usdc: plan.suggestedUsdc, stocks: plan.stocks });
person.away = true;

const row = currentLimitedWallet()!;
const wallet = new PublicKey(row.address);
const thiefs: HedgeWallet = limitedHedgeWallet(row);
const owners: HedgeWallet = {
  ...limitedWalletAsOwner(row),
  async sign(txs) {
    for (const { tx } of txs) tx.sign([user]);
    return txs;
  },
};
const thief = Keypair.generate().publicKey;
const usdcAccount = getAssociatedTokenAddressSync(USDC, wallet, true);
const usdtAccount = getAssociatedTokenAddressSync(USDT, wallet, true);
const thiefUsdc = getAssociatedTokenAddressSync(USDC, thief);
const xMint = new PublicKey(qqqx.mint);
const xProgram = (await connection.getAccountInfo(xMint))!.owner;
const thiefX = getAssociatedTokenAddressSync(xMint, thief, false, xProgram);
const walletX = getAssociatedTokenAddressSync(xMint, wallet, true, xProgram);

const asUser = { feePayer: user.publicKey };
async function userSends(ixs: TransactionInstruction[]): Promise<void> {
  const built = await buildFor(asUser, ixs, [], "");
  built.tx.sign([user]);
  await sendBuilt(built);
}
await giveTokens(row.address, USDC_MINT, 2_000_000_000);
await userSends([
  createAssociatedTokenAccountIdempotentInstruction(user.publicKey, thiefUsdc, thief, USDC),
  createAssociatedTokenAccountIdempotentInstruction(user.publicKey, usdtAccount, wallet, USDT),
  createAssociatedTokenAccountIdempotentInstruction(user.publicKey, thiefX, thief, xMint, xProgram),
  SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: wallet, lamports: 300_000_000 }),
]);

/** Tries a transaction without sending it. The error, or null if it would have worked. */
async function attempt(who: HedgeWallet, ixs: TransactionInstruction[], tables: AddressLookupTableAccount[] = []): Promise<string | null> {
  const [signed] = await who.sign([await buildFor(who, ixs, tables, "")]);
  const { value } = await connection.simulateTransaction(signed!.tx, { sigVerify: true, commitment: "confirmed" });
  return value.err ? JSON.stringify(value.err) : null;
}
async function refusedToThief(what: string, ixs: TransactionInstruction[], tables: AddressLookupTableAccount[] = []): Promise<void> {
  const [owner, stolen] = [await attempt(owners, ixs, tables), await attempt(thiefs, ixs, tables)];
  if (owner) console.log(`      the owner got ${owner}`);
  check(owner === null && stolen !== null, `${what}: refused (${stolen}), though the owner could`);
}

/** The plain instructions of a lending step, with accounts swapped for the thief's. */
async function lending(op: KaminoOp, swap: [PublicKey, PublicKey][] = []): Promise<[TransactionInstruction[], AddressLookupTableAccount[]]> {
  const built = await prepareKaminoOp({ ...owners, wrap: undefined }, op, "");
  const tables = built.at(-1)!.tables;
  const ixs = built.flatMap(({ tx }) => TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables }).instructions);
  for (const ix of ixs) for (const key of ix.keys) for (const [from, to] of swap) if (key.pubkey.equals(from)) key.pubkey = to;
  return [ixs.map((ix) => (ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 2 ? ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }) : ix)), tables];
}

await refusedToThief("sending USDC away", [createTransferInstruction(usdcAccount, thiefUsdc, wallet, 1_000_000)]);
await refusedToThief("sending SOL away", [SystemProgram.transfer({ fromPubkey: wallet, toPubkey: thief, lamports: 1_000_000 })]);
await refusedToThief("letting someone else spend the USDC", [createApproveInstruction(usdcAccount, thief, wallet, 1_000_000)]);
await refusedToThief("giving a token account away", [createSetAuthorityInstruction(usdcAccount, wallet, AuthorityType.AccountOwner, thief)]);
await refusedToThief("letting someone else close a token account", [createSetAuthorityInstruction(usdcAccount, wallet, AuthorityType.CloseAccount, thief)]);
await refusedToThief("closing a token account", [createCloseAccountInstruction(usdtAccount, thief, wallet)]);

// Changing the rules.
const swig = await fetchSwig(connection, new PublicKey(row.configAddress));
const role = swig.findRolesByEd25519SignerPk(new PublicKey(row.signerAddress))[0]!.id;
const everything = Actions.set().all().get();
const rules = async (who: "owner" | "key") => {
  const [as, pays] = who === "owner" ? [0, owners] : [role, thiefs];
  const options = { payer: pays.feePayer } as never;
  return {
    pays,
    add: await getAddAuthorityInstructions(swig, as, createEd25519AuthorityInfo(thief), everything, options),
    remove: await getRemoveAuthorityInstructions(swig, as, who === "owner" ? role : 0, options),
  };
};
for (const change of ["add", "remove"] as const) {
  const result: (string | null)[] = [];
  for (const who of ["owner", "key"] as const) {
    const r = await rules(who);
    const [signed] = await r.pays.sign([await buildFor({ feePayer: r.pays.feePayer }, r[change], [], "")]);
    result.push(JSON.stringify((await connection.simulateTransaction(signed!.tx, { sigVerify: true })).value.err));
  }
  check(result[0] === "null" && result[1] !== "null", `${change === "add" ? "adding a key with full power" : "removing the owner"}: refused (${result[1]}), though the owner can ${change} keys`);
}

// With a hedge open there is security to steal, and more that could be borrowed against it.
await recordHedge("open", "QQQX", 50, new SettingsStore().get(), "fork:refusals");
for (const [what, op, swap] of [
  ["borrowing into someone else's account", { kind: "borrow", xstockMint: qqqx.mint, qtyBase: 1_000_000n, depositUsdcBase: 0n }, [walletX, thiefX]],
  ["taking the security out to someone else's account", { kind: "withdrawCollateral", usdcBase: 1_000_000n }, [usdcAccount, thiefUsdc]],
] as [string, KaminoOp, [PublicKey, PublicKey]][]) {
  check((await attempt(thiefs, ...(await lending(op)))) === null, `${what}: allowed when it goes to the wallet itself`);
  const stolen = await attempt(thiefs, ...(await lending(op, [swap])));
  check(stolen !== null, `${what}: refused (${stolen})`);
}

// Handing over the whole loan account, with the security in it. No limit of the key's covers this: Kamino itself
// doesn't take this step from another program, which is how a separate wallet does everything. If that changes, this fails.
const CPI_DISABLED = 6080;
const market = new PublicKey(config.KAMINO_XSTOCKS_MARKET);
const loanAccount = new PublicKey(await new VanillaObligation(PROGRAM_ID).toPda(address(market.toBase58()), address(row.address)));
check((await connection.getAccountInfo(loanAccount)) !== null, "the loan account is where it should be");
const handOver = (owner: PublicKey) => new TransactionInstruction({
  programId: new PublicKey(PROGRAM_ID),
  keys: [
    { pubkey: owner, isSigner: true, isWritable: false },
    { pubkey: loanAccount, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
  ],
  // initiateObligationOwnershipTransfer(newOwner)
  data: Buffer.concat([Buffer.from([127, 42, 81, 218, 147, 171, 76, 153]), thief.toBuffer()]),
});
const handedOver = await attempt(thiefs, [handOver(wallet)]);
check(handedOver?.includes(`"Custom":${CPI_DISABLED}`) === true, `handing the loan account to someone else: refused (${handedOver})`);
// Sent directly it gets further, to the question of whose loan it is. So the refusal above is about who sends it.
const direct = await buildFor(asUser, [handOver(user.publicKey)], [], "");
direct.tx.sign([user]);
const notTheirs = JSON.stringify((await connection.simulateTransaction(direct.tx, { sigVerify: true })).value.err);
check(notTheirs !== "null" && !notTheirs.includes(String(CPI_DISABLED)), `and to anyone who isn't its owner, for a different reason (${notTheirs})`);

// Over the limit, through a program the key may use. The hedge has used most of it already.
const limit = BigInt(row.limits[USDC_MINT]!);
const deposit = (depositUsdcBase: bigint) => lending({ kind: "borrow", xstockMint: qqqx.mint, qtyBase: 1_000_000n, depositUsdcBase });
await refusedToThief("spending more USDC than the limit", ...(await deposit(limit + 1_000_000n)));
check((await attempt(thiefs, ...(await deposit(20_000_000n)))) === null, "spending less than that works, so it is the limit that refuses");

// The one way to lose SOL: paying for other people's token accounts, until the limit stops it.
const before = await connection.getBalance(wallet);
const eightAccounts = () => [
  // Without this it would stop for lack of compute, which proves nothing.
  ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
  ...Array.from({ length: 8 }, () => Keypair.generate().publicKey).map((who) => createAssociatedTokenAccountIdempotentInstruction(wallet, getAssociatedTokenAddressSync(USDC, who), who, USDC)),
];
let stopped: string | null = null;
for (let i = 0; i < 12 && !stopped; i++) {
  const ixs = eightAccounts().slice(0, 2);
  const [signed] = await thiefs.sign([await buildFor(thiefs, ixs, [], "")]);
  stopped = await sendBuilt(signed!).then(() => null, (err: Error) => err.message);
}
const wasted = before - (await connection.getBalance(wallet));
console.log(`      ${stopped?.replace(/\s+/g, " ").slice(0, 260)}`);
check(/insufficient ?funds/i.test(stopped ?? "") && wasted <= KEY_LAMPORTS, `wasting SOL on other people's accounts stops at the limit (${wasted / 1e9} of ${before / 1e9} SOL gone)`);
check((await attempt(owners, eightAccounts())) === null, "and it is the limit that stops it: the owner still can");

// Selling a stock: more than the limit, or one the wallet wasn't set up for.
const spyx = resolveTicker("SPYX")!;
for (const [x, amount, what] of [[qqqx, 100_000_000n, "selling more of a stock than the limit"], [spyx, 1_000_000n, "selling a stock without a limit"]] as const) {
  await giveTokens(row.address, x.mint, Number(amount), xProgram.toBase58());
  const quote = await getQuote(x.mint, USDC_MINT, amount, 300);
  const trial = async (who: HedgeWallet) => {
    const [signed] = await who.sign([await prepareSwap(who, quote, "", true)]);
    return JSON.stringify((await connection.simulateTransaction(signed!.tx, { sigVerify: true, commitment: "confirmed" })).value.err);
  };
  const [owner, stolen] = [await trial(owners), await trial(thiefs)];
  if (owner !== "null") console.log(`      the owner got ${owner}`);
  check(owner === "null" && stolen !== "null", `${what}: refused (${stolen}), though the owner could`);
}

// How long until a limit refills, as Solana has it. Opening the hedge used the one for the stock.
const rule = await thiefs.spendable!(qqqx.mint);
check(rule.left < rule.limit && rule.refillsInMs > 24 * 3_600_000, `the limit refills after more than a day (${(rule.refillsInMs / 3_600_000).toFixed(1)} hours)`);

// Prepared while the key still worked, used after the owner took it away.
const [late] = await thiefs.sign([await buildFor(thiefs, ...(await lending({ kind: "withdrawCollateral", usdcBase: 1_000_000n })), "")]);
check((await connection.simulateTransaction(late!.tx, { sigVerify: true })).value.err === null, "a prepared transaction works before cancelling");
person.away = false;
await post("approval", { address: user.publicKey.toBase58() });
await post("limited/cancel");
// Cancelling empties the key's own account, so give it fee money again: the refusal has to come from the rules.
await userSends([SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: thiefs.feePayer, lamports: 10_000_000 })]);
const after = (await connection.simulateTransaction(late!.tx, { sigVerify: true })).value.err;
check(after !== null && typeof after === "object" && "InstructionError" in after, `and is refused after it (${JSON.stringify(after)})`);
process.exit(0);
