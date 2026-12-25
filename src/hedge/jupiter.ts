import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, TransactionMessage, VersionedTransaction, type Connection } from "@solana/web3.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { fetchPatiently } from "../market/http.js";
import { getConnection } from "../wallet/connection.js";
import { buildFor, loadTables, sendBuilt, withMoreCompute, type BuiltTx, type HedgeWallet } from "../wallet/hedgeWallet.js";
import type { OnSigned } from "../wallet/send.js";
import { RiskLimitError } from "./riskLimits.js";
import { checkSwapContents, checkSwapEffects, loadAccountKeys } from "./swapCheck.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface JupiterQuote {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  slippageBps: number;
  /** Full quote response, passed back into /swap verbatim - Jupiter requires the exact object. */
  raw: unknown;
}

function jupiterHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.JUPITER_API_KEY) headers["x-api-key"] = config.JUPITER_API_KEY;
  return headers;
}

/** The answer has to be about the swap that was asked for, and its worst case within the slippage asked for. */
function assertQuoteMatches(
  quote: Pick<JupiterQuote, "inputMint" | "inAmount" | "outputMint" | "outAmount" | "otherAmountThreshold">,
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
  slippageBps: number
): void {
  const amounts = [quote.inAmount, quote.outAmount, quote.otherAmountThreshold];
  const matches =
    quote.inputMint === inputMint &&
    quote.outputMint === outputMint &&
    amounts.every((a) => /^\d{1,20}$/.test(a)) &&
    BigInt(quote.inAmount) === amountAtomic &&
    BigInt(quote.otherAmountThreshold) <= BigInt(quote.outAmount) &&
    BigInt(quote.otherAmountThreshold) >= (BigInt(quote.outAmount) * BigInt(10_000 - slippageBps)) / 10_000n;
  if (!matches) throw new RiskLimitError("Jupiter's quote doesn't match the swap that was asked for, so it wasn't used");
}

export async function getQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
  slippageBps = 50,
  /** Only through a single pool, which never needs a token in between. */
  directOnly = false
): Promise<JupiterQuote> {
  const url = new URL(`${config.JUPITER_SWAP_BASE_URL}/quote`);
  url.searchParams.set("inputMint", inputMint);
  url.searchParams.set("outputMint", outputMint);
  url.searchParams.set("amount", amountAtomic.toString());
  url.searchParams.set("slippageBps", String(slippageBps));
  if (directOnly) url.searchParams.set("onlyDirectRoutes", "true");

  const res = await fetchPatiently(url, { headers: jupiterHeaders() });
  if (!res.ok) {
    throw new Error(`Jupiter quote failed (${res.status}): ${await res.text()}`);
  }
  const raw = (await res.json()) as Record<string, string>;
  const inputMintOut = raw.inputMint;
  const inAmount = raw.inAmount;
  const outputMintOut = raw.outputMint;
  const outAmount = raw.outAmount;
  const otherAmountThreshold = raw.otherAmountThreshold;
  const priceImpactPct = raw.priceImpactPct;
  if (!inputMintOut || !inAmount || !outputMintOut || !outAmount || !otherAmountThreshold) {
    throw new Error(`unexpected Jupiter quote shape: ${JSON.stringify(raw)}`);
  }

  assertQuoteMatches({ inputMint: inputMintOut, inAmount, outputMint: outputMintOut, outAmount, otherAmountThreshold }, inputMint, outputMint, amountAtomic, slippageBps);

  return {
    inputMint: inputMintOut,
    inAmount,
    outputMint: outputMintOut,
    outAmount,
    otherAmountThreshold,
    priceImpactPct: priceImpactPct ?? "0",
    slippageBps,
    raw,
  };
}

/** How many token accounts this wallet would have to open for the tokens a swap goes through on the way. */
export async function accountsToOpen(owner: PublicKey, quote: JupiterQuote): Promise<number> {
  const { routePlan = [] } = quote.raw as { routePlan?: { swapInfo: { inputMint: string; outputMint: string } }[] };
  const between = [...new Set(routePlan.flatMap((r) => [r.swapInfo.inputMint, r.swapInfo.outputMint]))].filter((m) => m !== quote.inputMint && m !== quote.outputMint);
  if (between.length === 0) return 0;
  const connection = getConnection();
  const mints = between.map((m) => new PublicKey(m));
  const programs = (await connection.getMultipleAccountsInfo(mints)).map((info) => info?.owner);
  const accounts = await connection.getMultipleAccountsInfo(mints.map((mint, i) => getAssociatedTokenAddressSync(mint, owner, true, programs[i])));
  return accounts.filter((a) => a === null).length;
}

/** Has Jupiter build the swap, and refuses it unless it contains that swap and nothing else. */
async function fetchSwap(connection: Connection, owner: PublicKey, quote: JupiterQuote, maxFeeLamports?: number) {
  let body = await buildSwap(owner, quote, "auto");
  // Asked for again with a ceiling only when needed, because Jupiter's own choice is usually far lower.
  if (maxFeeLamports !== undefined && !(Number(body.prioritizationFeeLamports) <= maxFeeLamports)) {
    body = await buildSwap(owner, quote, { priorityLevelWithMaxLamports: { priorityLevel: "veryHigh", maxLamports: maxFeeLamports } });
  }
  const tx = VersionedTransaction.deserialize(Buffer.from(body.swapTransaction, "base64"));
  return { tx, keys: await checkSwapContents(connection, tx, owner, quote, maxFeeLamports) };
}

async function buildSwap(owner: PublicKey, quote: JupiterQuote, prioritizationFeeLamports: unknown): Promise<{ swapTransaction: string; prioritizationFeeLamports?: number }> {
  // Safe to ask again: this only builds a transaction. Nothing is signed or sent here.
  const res = await fetchPatiently(`${config.JUPITER_SWAP_BASE_URL}/swap`, {
    method: "POST",
    headers: jupiterHeaders(),
    body: JSON.stringify({
      quoteResponse: quote.raw,
      userPublicKey: owner.toBase58(),
      // Nothing here trades SOL, so the transaction never needs to touch it.
      wrapAndUnwrapSol: false,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports,
    }),
  });
  if (!res.ok) {
    throw new Error(`Jupiter swap build failed (${res.status}): ${await res.text()}`);
  }
  const body = (await res.json()) as { swapTransaction?: string; prioritizationFeeLamports?: number };
  if (!body.swapTransaction) {
    throw new Error(`unexpected Jupiter swap response: ${JSON.stringify(body)}`);
  }
  return { ...body, swapTransaction: body.swapTransaction };
}

/** Finds out whether a swap would be refused, before a loan is taken out for it. Signs nothing. */
export async function precheckSwap(connection: Connection, wallet: HedgeWallet, quote: JupiterQuote): Promise<void> {
  await fetchSwap(connection, wallet.owner, quote, wallet.maxFeeLamports);
}

/** What a smart wallet adds to the compute a swap needs. */
const SMART_WALLET_UNITS = 60_000;

/**
 * Builds and checks a swap for this wallet, ready to sign. With `checkLater`, the test run happens right
 * before sending: for a swap that only works once an earlier transaction has landed.
 */
export async function prepareSwap(wallet: HedgeWallet, quote: JupiterQuote, text: string, checkLater = false): Promise<BuiltTx> {
  const connection = getConnection();
  const { tx } = await fetchSwap(connection, wallet.owner, quote, wallet.maxFeeLamports);
  const tables = await loadTables(connection, tx.message.addressTableLookups.map((l) => l.accountKey));
  let built: BuiltTx;
  if (wallet.wrap) {
    const { instructions } = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables });
    built = await buildFor(wallet, withMoreCompute(instructions, SMART_WALLET_UNITS), tables, text);
  } else {
    // Jupiter stamps the transaction with a mainnet blockhash. Re-stamp it with one from the RPC we
    // actually send to: fresher on mainnet, and required when pointed at a local fork.
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.message.recentBlockhash = blockhash;
    built = { tx, tables, blockhash, lastValidBlockHeight, text };
  }
  const check = async (checked: VersionedTransaction) =>
    checkSwapEffects(connection, checked, await loadAccountKeys(connection, checked), wallet.owner, quote, wallet.feePayer);
  if (checkLater) return { ...built, check };
  await check(built.tx);
  return built;
}

/** Builds, checks, signs, sends and confirms a swap. A RiskLimitError means it was refused and never sent. */
export async function executeSwap(wallet: HedgeWallet, quote: JupiterQuote, text: string, onSigned?: OnSigned): Promise<string> {
  const [signed] = await wallet.sign([await prepareSwap(wallet, quote, text)]);
  const signature = await sendBuilt(signed!, onSigned);
  logger.info({ signature }, "swap confirmed");
  return signature;
}
