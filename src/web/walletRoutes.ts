import { config, isLiveMode } from "../config.js";
import { getKaminoAccount, getShortContext } from "../hedge/kamino.js";
import { toRawCeil } from "../hedge/shortMath.js";
import { assertCanPayFrom, betweenHedges, hasOpenLoan, hedgeWalletMode } from "../hedge/wallets.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { USDC_MINT } from "../hedge/jupiter.js";
import { logger } from "../logger.js";
import { listHoldings } from "../portfolio/db.js";
import { SHORTABLE } from "../protection/plan.js";
import { answerApproval, declineApproval, pendingApproval } from "../wallet/approvals.js";
import { getRawTokenBalance } from "../wallet/balances.js";
import { getConnection } from "../wallet/connection.js";
import {
  acceptProgramVersions,
  addToLimitedWallet,
  cancelLimitedWallet,
  createLimitedWallet,
  currentLimitedWallet,
  FEE_LAMPORTS,
  KEY_LAMPORTS,
  listLimitedWallets,
  lowOnSol,
  pausedBecause,
  planLimits,
  refillHours,
  rentLamports,
  takeFromLimitedWallet,
  type LimitPlan,
} from "../wallet/limitedWallet.js";
import { finishOwnershipProof, forgetVerifiedWallet, startOwnershipProof, verifiedWallet, walletBeingProved } from "../wallet/ownership.js";
import { isLocalCopy } from "../wallet/localCopy.js";
import { readUserWalletBalance } from "../wallet/userWallet.js";
import { PublicKey } from "@solana/web3.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { resolveXStockFor } from "../xstocks/underlying.js";

const DEFAULT_HEDGE_USD = 50;
const MAX_HEDGE_USD = 1_000;

/** Less than this mostly goes on the fee for taking it, or has to stay behind. */
const WORTH_TAKING_SOL = 0.002;

type Body = Record<string, unknown>;

function amountIn(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new RiskLimitError(`${what} must be a number from ${min} to ${max}`);
  return value;
}

/** What a thief holding Gap Guard's key could take each time the limits refill, in dollars, if the wallet held enough. */
function atRiskUsd(limits: LimitPlan["limits"], prices: Map<string, number>): number {
  return Object.entries(limits).reduce((sum, [mint, raw]) => {
    if (mint === USDC_MINT) return sum + Number(raw) / 1e6;
    const decimals = xstocksFor(SHORTABLE).find((x) => x.mint === mint)?.decimals ?? 8;
    return sum + (Number(raw) / 10 ** decimals) * (prices.get(mint) ?? 0);
  }, 0);
}

/** The stocks this user holds that can be hedged. The separate wallet gets no way to spend any other. */
const stocksToCover = () => [...new Set(listHoldings().map((h) => h.ticker))].filter((t) => SHORTABLE.has(t)).sort();
const xstocksFor = (stocks: Iterable<string>) => [...stocks].map((ticker) => resolveTicker(resolveXStockFor(ticker) ?? "")).filter((x) => x !== undefined);

async function makePlan(hedgeUsd: number): Promise<LimitPlan & { atRiskUsd: number; suggestedUsdc: number; stocks: string[] }> {
  const stocks = stocksToCover();
  if (stocks.length === 0) throw new RiskLimitError(`add a stock that can be hedged first (${[...SHORTABLE].join(", ")}), so the limits can be made for it`);
  const nobody = PublicKey.default.toBase58();
  const xstocks = await Promise.all(
    xstocksFor(stocks).map(async (x) => {
      const ctx = await getShortContext(nobody, x.mint, x.decimals);
      return { mint: x.mint, decimals: x.decimals, priceUsd: ctx.oraclePriceUsd, borrowFactor: ctx.borrowFactor };
    })
  );
  const plan = planLimits(hedgeUsd, config.HEDGE_TARGET_LTV, xstocks);
  return {
    ...plan,
    stocks,
    atRiskUsd: atRiskUsd(plan.limits, new Map(xstocks.map((x) => [x.mint, x.priceUsd]))),
    // The security for one hedge, and enough to buy it back with if the price goes up.
    suggestedUsdc: Math.ceil((Number(plan.securityUsdc) + Number(plan.limits[USDC_MINT])) / 1e6),
  };
}

/** Real money waits until the owner of the project decides that this is ready for it. */
async function assertSeparateWalletAllowed(): Promise<void> {
  if (!(await isLocalCopy())) throw new RiskLimitError("the separate wallet isn't available with real money yet, because it needs more testing first. Your own wallet can pay, and asks you each time");
}

async function overview(): Promise<unknown> {
  const mode = hedgeWalletMode();
  if (!isLiveMode) return { mode };
  const wallets = await Promise.all(
    listLimitedWallets().map(async (w) => {
      const address = new PublicKey(w.address);
      const [account, held, lamports] = await Promise.all([getKaminoAccount(w.address, []), getRawTokenBalance(address, USDC_MINT), getConnection().getBalance(address)]);
      return {
      id: w.id,
      address: w.address,
      configAddress: w.configAddress,
      ownerAddress: w.ownerAddress,
      status: w.status,
      hedgeUsd: w.hedgeUsd,
      stocks: [...SHORTABLE].filter((t) => xstocksFor([t]).some((x) => w.limits[x.mint])),
      usdc: Number(held) / 1e6,
      sol: lamports / 1e9,
      securityUsd: account.collateralUsd,
      hedgeOpen: account.debtUsd > 0.01,
      lowOnSol: w.status === "active" && (await lowOnSol(w)),
      paused: w.status === "active" ? await pausedBecause(w) : null,
      };
    })
  );
  return {
    mode,
    verified: verifiedWallet(),
    separateAvailable: await isLocalCopy(),
    refillHours: wallets.some((w) => w.status === "active") ? await refillHours() : undefined,
    // Cancelled ones only matter while there is something to take out.
    limited: wallets.filter((w) => w.status !== "cancelled" || w.usdc + w.securityUsd >= 0.01 || w.sol >= WORTH_TAKING_SOL),
  };
}

/** Everything under /api/wallet/. Runs as the signed-in user. Undefined if there is no such route. */
export async function handleWalletRoute(route: string, body: Body): Promise<unknown> {
  // Reads, but POSTs: addresses stay out of URLs, and other sites can't trigger lookups.
  if (route === "POST /api/wallet/balance") return readUserWalletBalance(body.address);
  if (route === "POST /api/wallet/hedging") return overview();
  if (!route.startsWith("POST /api/wallet/")) return undefined;
  if (!isLiveMode) throw new RiskLimitError("hedges are simulated, so your wallet isn't asked to sign anything");

  switch (route) {
    case "POST /api/wallet/prove/start":
      await assertCanPayFrom(body.address);
      return startOwnershipProof(body.address);
    case "POST /api/wallet/prove/finish":
      return betweenHedges(async () => {
        const address = walletBeingProved();
        // Asked again, because a hedge may have been opened since the message was made.
        if (address) await assertCanPayFrom(address);
        return finishOwnershipProof(body.signature, body.wallet);
      });
    case "POST /api/wallet/forget":
      return betweenHedges(async () => {
        if (currentLimitedWallet() || (await hasOpenLoan())) throw new RiskLimitError("close your open hedges and cancel the separate wallet first");
        forgetVerifiedWallet();
        return { forgotten: true };
      });

    case "POST /api/wallet/approval":
      return { pending: pendingApproval(body.address, body.page) };
    case "POST /api/wallet/approval/answer":
      answerApproval(body.id, body.signed);
      return { received: true };
    case "POST /api/wallet/approval/decline":
      declineApproval(body.id);
      return { declined: true };

    case "POST /api/wallet/limited/plan": {
      await assertSeparateWalletAllowed();
      const { atRiskUsd: worst, suggestedUsdc, stocks } = await makePlan(amountIn(body.hedgeUsd ?? DEFAULT_HEDGE_USD, 10, MAX_HEDGE_USD, "The hedge size"));
      return { stocks, atRiskUsd: worst, atRiskSol: (KEY_LAMPORTS + FEE_LAMPORTS) / 1e9, suggestedUsdc, refillHours: await refillHours(), sol: (rentLamports(stocks.length) + FEE_LAMPORTS) / 1e9 };
    }
    case "POST /api/wallet/limited/create": {
      await assertSeparateWalletAllowed();
      const plan = await makePlan(amountIn(body.hedgeUsd, 10, MAX_HEDGE_USD, "The hedge size"));
      // The user agreed to limits for these stocks, and has to see them again if they would change.
      if (!Array.isArray(body.stocks) || body.stocks.join() !== plan.stocks.join()) throw new RiskLimitError("your stocks changed since you looked at the limits. Open this again to see the new ones");
      const usdc = amountIn(body.usdc, plan.suggestedUsdc, 100_000, "The amount to move");
      return betweenHedges(async () => {
        const { address, configAddress } = await createLimitedWallet({ hedgeUsd: plan.hedgeUsd, limits: plan.limits, securityUsdc: plan.securityUsdc }, toRawCeil(usdc, 6));
        return { address, configAddress };
      });
    }
    case "POST /api/wallet/limited/add":
      await assertSeparateWalletAllowed();
      return betweenHedges(async () => ({ signature: await addToLimitedWallet(toRawCeil(amountIn(body.usdc, 1, 100_000, "The amount to move"), 6)) }));
    case "POST /api/wallet/limited/take":
      return betweenHedges(async () => ({ signature: await takeFromLimitedWallet(Number(body.id), body.usdc === "all" ? "all" : toRawCeil(amountIn(body.usdc, 0.01, 1_000_000, "The amount to move"), 6)) }));
    case "POST /api/wallet/limited/resume":
      await acceptProgramVersions();
      return { resumed: true };
    case "POST /api/wallet/limited/cancel":
      // Not in the middle of making it, which would then go on. One in use can be cancelled at any time.
      if (currentLimitedWallet()?.status === "creating") await betweenHedges(cancelLimitedWallet);
      else await cancelLimitedWallet();
      logger.warn("limited wallet cancelled from dashboard");
      return { cancelled: true };
  }
  return undefined;
}
