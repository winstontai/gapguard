/** A person with a wallet and the dashboard open, for the scripts that run on a local copy of mainnet. */
import { createPrivateKey, sign as edSign } from "node:crypto";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { USDC_MINT } from "../src/hedge/jupiter.js";
import { addHolding, getDb } from "../src/portfolio/db.js";
import { answerApproval, declineApproval, pendingApproval } from "../src/wallet/approvals.js";
import { getConnection } from "../src/wallet/connection.js";
import { handleWalletRoute } from "../src/web/walletRoutes.js";
import { giveTokens } from "./fork-setup.js";

export const user = Keypair.generate();
export const userAddress = user.publicKey.toBase58();

/** What the person does when their wallet asks, and what it asked so far. */
export const person: { answer: "approve" | "decline" | "tamper" | "approve once, then decline"; away: boolean; asked: string[][] } = { answer: "approve", away: false, asked: [] };

const seen = new Set<string>();
setInterval(() => {
  if (person.away) return;
  const p = pendingApproval(userAddress);
  if (!p || seen.has(p.id)) return;
  seen.add(p.id);
  person.asked.push(p.transactions.map((t) => t.text));
  for (const t of p.transactions) console.log(`      wallet asks: ${t.text}`);
  if (person.answer === "decline") return declineApproval(p.id);
  const signed = p.transactions.map((t) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(t.base64, "base64"));
    if (person.answer === "tamper") tx.message.compiledInstructions.pop();
    tx.sign([user]);
    return Buffer.from(tx.serialize()).toString("base64");
  });
  if (person.answer === "approve once, then decline") person.answer = "decline";
  try { answerApproval(p.id, signed); } catch { /* the refusal reaches whoever asked */ }
}, 200).unref();

export function signMessage(message: string, key = user): string {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key.secretKey.slice(0, 32)]);
  return edSign(null, Buffer.from(message), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
}

export const post = (path: string, body: Record<string, unknown> = {}) => handleWalletRoute(`POST /api/wallet/${path}`, body) as Promise<any>;

/** Fake SOL and USDC in the wallet, and one share of a stock to hedge. */
export async function moveIn(ticker: string, xstockTicker: string): Promise<void> {
  getDb();
  addHolding(ticker, xstockTicker, 1);
  const connection = getConnection();
  await connection.confirmTransaction(await connection.requestAirdrop(user.publicKey, 2e9));
  await giveTokens(userAddress, USDC_MINT, 2_000_000_000);
  pendingApproval(userAddress);
}

export async function proveWallet(key = user): Promise<void> {
  const { message } = await post("prove/start", { address: key.publicKey.toBase58() });
  await post("prove/finish", { signature: signMessage(message, key), wallet: "Phantom" });
}
