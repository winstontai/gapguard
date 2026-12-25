/**
 * Copies a freshly fetched closes.json into the site, for the daily job: node scripts/check-closes.mjs <file>
 *
 * The file comes from a job that runs other people's packages, and the public page trusts it. So only the
 * expected fields are copied, each checked, and a stock has to be one already known. Uses nothing but Node itself.
 */
import { readFileSync, writeFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const root = new URL("..", import.meta.url);
const { map } = read(new URL("data/underlying-map.json", root));
const known = new Map(read(new URL("data/xstocks.json", root)).xstocks.map((x) => [x.ticker, x]));

function must(ok, what) {
  if (!ok) throw new Error(`refusing the new closes: ${what}`);
}
const isDate = (x) => typeof x === "string" && /^\d{4}-\d\d-\d\d$/.test(x);

const fresh = read(process.argv[2]);
const target = new URL("site/data/closes.json", root);
const generated = new Date(fresh.generatedAt);
must(!Number.isNaN(generated.getTime()), "no time");
must(Array.isArray(fresh.tradingDays) && fresh.tradingDays.length > 0 && fresh.tradingDays.length <= 31 && fresh.tradingDays.every(isDate), "bad trading days");
must(Array.isArray(fresh.tickers) && fresh.tickers.length >= Object.keys(map).length / 2, "too few stocks");
must(new Set(fresh.tickers.map((t) => t.xstock)).size === fresh.tickers.length, "a stock is there twice");

const tickers = fresh.tickers.map((t) => {
  const x = known.get(t.xstock);
  must(x && Object.hasOwn(map, t.xstock), "an unknown stock");
  must(Number.isFinite(t.close) && t.close > 0 && isDate(t.closeDate), `a bad close for ${x.ticker}`);
  return { xstock: x.ticker, underlying: map[x.ticker], mint: x.mint, decimals: x.decimals ?? null, close: t.close, closeDate: t.closeDate };
});

// Everything that isn't fetched stays as it is in the repository.
const { source, sessionHoursEt } = read(target);
const { tradingDays } = fresh;
writeFileSync(target, JSON.stringify({ generatedAt: generated.toISOString(), source, sessionHoursEt, tradingDays, tickers }, null, 2) + "\n");
console.log(`${tickers.length} closes, latest ${tickers.map((t) => t.closeDate).sort().at(-1)}`);
