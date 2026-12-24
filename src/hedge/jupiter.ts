import { VersionedTransaction, type Connection, type Keypair, type PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { fetchPatiently } from "../market/http.js";
import { sendAndConfirmRaw, type OnSigned } from "../wallet/send.js";
import { RiskLimitError } from "./riskLimits.js";
import { checkSwapContents, checkSwapEffects } from "./swapCheck.js";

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
  slippageBps = 50
): Promise<JupiterQuote> {
  const url = new URL(`${config.JUPITER_SWAP_BASE_URL}/quote`);
  url.searchParams.set("inputMint", inputMint);
  url.searchParams.set("outputMint", outputMint);
  url.searchParams.set("amount", amountAtomic.toString());
  url.searchParams.set("slippageBps", String(slippageBps));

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

export interface SwapResult {
  signature: string;
}

/** Has Jupiter build the swap, and refuses it unless it contains that swap and nothing else. */
async function buildSwap(connection: Connection, owner: PublicKey, quote: JupiterQuote) {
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
      prioritizationFeeLamports: "auto",
    }),
  });
  if (!res.ok) {
    throw new Error(`Jupiter swap build failed (${res.status}): ${await res.text()}`);
  }
  const body = (await res.json()) as { swapTransaction?: string };
  if (!body.swapTransaction) {
    throw new Error(`unexpected Jupiter swap response: ${JSON.stringify(body)}`);
  }

  const tx = VersionedTransaction.deserialize(Buffer.from(body.swapTransaction, "base64"));
  return { tx, keys: await checkSwapContents(connection, tx, owner, quote) };
}

/** Finds out whether a swap would be refused, before a loan is taken out for it. Signs nothing. */
export async function precheckSwap(connection: Connection, owner: PublicKey, quote: JupiterQuote): Promise<void> {
  await buildSwap(connection, owner, quote);
}

/**
 * Builds, checks, signs, sends, and confirms a swap for the given quote. Caller must have already
 * checked RiskLimits. A RiskLimitError means the transaction was refused and never signed.
 */
export async function executeSwap(
  connection: Connection,
  keypair: Keypair,
  quote: JupiterQuote,
  onSigned?: OnSigned
): Promise<SwapResult> {
  const { tx, keys } = await buildSwap(connection, keypair.publicKey, quote);
  await checkSwapEffects(connection, tx, keys, keypair.publicKey, quote);
  // Jupiter stamps the transaction with a mainnet blockhash. Re-stamp it with one from the RPC we
  // actually send to: fresher on mainnet, and required when pointed at a local fork.
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.message.recentBlockhash = blockhash;
  tx.sign([keypair]);

  const signature = await sendAndConfirmRaw(connection, tx.serialize(), blockhash, lastValidBlockHeight, onSigned);

  logger.info({ signature }, "swap confirmed");
  return { signature };
}
