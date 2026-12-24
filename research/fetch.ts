/**
 * Downloads the price history the hedging research uses into research/cache (not committed):
 *
 *   npm run research:fetch
 *
 * - Stocks: daily bars and dividends from Yahoo Finance, from 2005.
 * - Tokens: 15-minute prices. TSLAx, NVDAx and others from Bybit, SPYx and QQQx from Kraken, each from its first day.
 * - The same tokens in their largest Solana pool, from GeckoTerminal, for the last six months.
 * - Earnings: when NVDA and TSLA filed their results with the SEC.
 *
 * Only what is missing is fetched, so it can be stopped and run again. No account or key is needed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const CACHE = new URL("./cache/", import.meta.url).pathname;
const BAR_MS = 15 * 60_000;
const STOCKS = ["SPY", "QQQ", "NVDA", "TSLA", "AAPL", "MSFT", "GOOGL", "AMZN", "META", "COIN", "HOOD", "PLTR", "MSTR", "GME", "MCD", "KO", "INTC", "GLD", "CRCL"];
const BYBIT = { TSLA: "TSLAXUSDT", NVDA: "NVDAXUSDT", AAPL: "AAPLXUSDT", GOOGL: "GOOGLXUSDT", META: "METAXUSDT", AMZN: "AMZNXUSDT", COIN: "COINXUSDT", HOOD: "HOODXUSDT" };
const KRAKEN = { SPY: "SPYxUSD", QQQ: "QQQxUSD" };

/** [bar end, last price, dollars traded] */
export type TokenBar = [number, number, number];
/** [session start, open, close, dividend going ex that day]. Prices are adjusted for splits only. */
export type StockBar = [number, number, number, number];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, agent = "Mozilla/5.0 (compatible; GapGuard/0.1)"): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": agent }, signal: AbortSignal.timeout(20_000) });
      const body: any = res.ok ? await res.json() : null;
      const limited = body?.error?.some?.((e: string) => /rate|too many/i.test(e)) || body?.retCode === 10006;
      if (res.ok && !limited) return body;
      if (attempt >= 8) throw new Error(`${res.status} ${JSON.stringify(body?.error ?? "")} for ${url}`);
    } catch (err) {
      if (attempt >= 8) throw err;
    }
    await sleep(1500 * (attempt + 1));
  }
}

const load = <T>(name: string): T | null => (existsSync(CACHE + name) ? (JSON.parse(readFileSync(CACHE + name, "utf8")) as T) : null);
const save = (name: string, data: unknown) => writeFileSync(CACHE + name, JSON.stringify(data));

async function stock(ticker: string): Promise<void> {
  if (load(`stock-${ticker}.json`)) return;
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&period1=1104537600&period2=${Math.floor(Date.now() / 1000)}&events=div%2Csplits`;
  const r = (await getJson(url)).chart.result[0];
  const q = r.indicators.quote[0];
  const day = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
  const dividends = new Map<string, number>(Object.values(r.events?.dividends ?? {}).map((d: any) => [day(d.date), d.amount]));
  const bars: StockBar[] = [];
  r.timestamp.forEach((t: number, i: number) => {
    if (q.open[i] && q.close[i]) bars.push([t * 1000, q.open[i], q.close[i], dividends.get(day(t)) ?? 0]);
  });
  save(`stock-${ticker}.json`, bars);
  console.log(`${ticker}: ${bars.length} days`);
}

async function bybit(ticker: string, symbol: string): Promise<void> {
  const name = `token-${ticker}.json`;
  const bars = load<TokenBar[]>(name) ?? [];
  let start = bars.at(-1)?.[0] ?? Date.parse("2025-06-30T00:00:00Z");
  while (start + BAR_MS <= Date.now()) {
    const end = start + 999 * BAR_MS;
    const body = await getJson(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=15&limit=1000&start=${start}&end=${end}`);
    for (const k of (body.result.list as string[][]).reverse()) {
      const at = Number(k[0]) + BAR_MS;
      if (at > (bars.at(-1)?.[0] ?? 0) && at <= Date.now() && Number(k[5]) > 0) bars.push([at, Number(k[4]), Number(k[6])]);
    }
    start = end + BAR_MS;
    await sleep(120);
  }
  save(name, bars);
  console.log(`${ticker}x: ${bars.length} bars from ${new Date(bars[0]![0]).toISOString()}`);
}

async function kraken(ticker: string, pair: string): Promise<void> {
  const name = `token-${ticker}.json`;
  const state = load<{ last: string; bars: TokenBar[] }>(`partial-${ticker}.json`) ?? { last: "0", bars: [] };
  for (let page = 0; ; page++) {
    const { result } = await getJson(`https://api.kraken.com/0/public/Trades?pair=${pair}&asset_class=tokenized_asset&count=1000&since=${state.last}`);
    const trades = Object.entries(result).find(([k]) => k !== "last")![1] as [string, string, number][];
    for (const [price, volume, at] of trades) {
      const end = (Math.floor((at * 1000) / BAR_MS) + 1) * BAR_MS;
      const bar = state.bars.at(-1);
      const usd = Number(price) * Number(volume);
      if (bar?.[0] === end) {
        bar[1] = Number(price);
        bar[2] += usd;
      } else state.bars.push([end, Number(price), usd]);
    }
    state.last = result.last;
    if (page % 25 === 0) save(`partial-${ticker}.json`, state);
    if (trades.length < 1000) break;
    await sleep(1100);
  }
  save(`partial-${ticker}.json`, state);
  save(name, state.bars.filter((b) => b[0] <= Date.now()));
  console.log(`${ticker}x: ${state.bars.length} bars from ${new Date(state.bars[0]![0]).toISOString()}`);
}

/** Largest USDC pool of each token on 24 Dec 2026. */
export const POOLS = { SPY: "6truu3rZuiB9rKQg4VYC3Dt3QwV7DgwGqXrYUcrvnDDE", QQQ: "GMjGLWzvK75LPetrgAmdeXnvxc4fUuQPwJxeQqTDU1aG", NVDA: "49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6", TSLA: "8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF" };

export async function chain(ticker: string, pool: string): Promise<void> {
  const bars: TokenBar[] = [];
  for (let before = Math.floor(Date.now() / 1000); ; ) {
    const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=15&limit=1000&currency=usd&before_timestamp=${before}`;
    const list = await getJson(url).then((b) => b.data.attributes.ohlcv_list as number[][], () => [] as number[][]);
    for (const k of list) if (k[5]! > 0) bars.push([k[0]! * 1000 + BAR_MS, k[4]!, k[5]!]);
    if (list.length < 1000) break;
    before = list.at(-1)![0]!;
    await sleep(6500);
  }
  if (bars.length === 0) throw new Error(`no on-chain prices for ${ticker}`);
  save(`chain-${ticker}.json`, bars.sort((a, b) => a[0] - b[0]));
  console.log(`${ticker}x on-chain: ${bars.length} bars from ${new Date(bars[0]![0]).toISOString()}`);
}

/** Times at which results were filed (8-K, item 2.02) outside trading hours. */
export async function earnings(ticker: string, cik: string): Promise<void> {
  const base = "https://data.sec.gov/submissions/";
  const main = await getJson(`${base}CIK${cik}.json`, "research-script");
  const parts = [main.filings.recent];
  for (const f of main.filings.files) parts.push(await getJson(base + f.name, "research-script"));
  const times: number[] = [];
  for (const p of parts) {
    p.form.forEach((form: string, i: number) => {
      const at = Date.parse(p.acceptanceDateTime[i]);
      // Tesla files its delivery counts under the same item in the morning. Its results come after the close.
      const evening = new Date(at).getUTCHours() >= 19 || new Date(at).getUTCHours() < 4;
      if (form === "8-K" && p.items[i].includes("2.02") && evening) times.push(at);
    });
  }
  save(`earnings-${ticker}.json`, times.sort((a, b) => a - b));
  console.log(`${ticker}: ${times.length} earnings filings`);
}

if (process.argv[1]?.endsWith("fetch.ts")) {
  mkdirSync(CACHE, { recursive: true });
  const jobs = [
    async () => {
      for (const t of STOCKS) {
        await stock(t);
        await sleep(400);
      }
    },
    async () => {
      for (const [t, s] of Object.entries(BYBIT)) await bybit(t, s);
    },
    async () => {
      for (const [t, p] of Object.entries(KRAKEN)) await kraken(t, p);
    },
  ];
  jobs.push(async () => {
    for (const [t, p] of Object.entries(POOLS)) await chain(t, p);
  });
  jobs.push(async () => {
    await earnings("NVDA", "0001045810");
    await earnings("TSLA", "0001318605");
  });
  const results = await Promise.allSettled(jobs.map((j) => j()));
  for (const r of results) if (r.status === "rejected") console.error(String(r.reason));
}
