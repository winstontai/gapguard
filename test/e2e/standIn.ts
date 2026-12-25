import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";

const xstocks = JSON.parse(readFileSync(new URL("../../data/xstocks.json", import.meta.url), "utf-8")) as unknown;

/** Every { ticker, mint } in data/xstocks.json, however it is nested. */
function mintsByTicker(value: unknown, out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value)) for (const v of value) mintsByTicker(v, out);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.ticker === "string" && typeof o.mint === "string") out.set(o.ticker.toUpperCase(), o.mint);
    else for (const v of Object.values(o)) mintsByTicker(v, out);
  }
  return out;
}
const MINTS = mintsByTicker(xstocks);

export interface Bar {
  /** 09:30 New York on the session's date. */
  start: number;
  open: number | null;
  close: number | null;
}

export interface TelegramMessage {
  chatId: string;
  text: string;
  markdown: boolean;
}

const BOT_TOKEN = "123456:stand-in-token";
export const OWNER_CHAT = 777;

/**
 * Pretends to be every outside service the app talks to: Jupiter prices, Yahoo closes, DEX history,
 * SnapTrade, moomoo and Telegram. Tests set the fields to say what each one answers.
 */
export class StandIn {
  /** Live xStock price by xStock ticker, e.g. QQQX. */
  prices: Record<string, number> = {};
  /** The stock's last regular-session price and when it was struck. */
  quotes: Record<string, { price: number; time: number }> = {};
  bars: Record<string, Bar[]> = {};
  /** US stock positions the broker reports. */
  positions: { symbol: string; units: number }[] = [];
  /** When each company filed results with the SEC, by its number there. */
  filings: Record<string, number[]> = {};
  /** NVIDIA's investor calendar: titles and Pacific times such as "02/24/2027 14:00:00". */
  calendar: { Title: string; StartDate: string }[] = [];
  down = { results: false, prices: false, closes: false, broker: false, telegram: false };
  /** Whether the user blocked the bot. */
  blocked = false;
  telegramToken = BOT_TOKEN;
  readonly messages: TelegramMessage[] = [];
  /** Messages Telegram refused, which the user never sees. */
  readonly refused: string[] = [];
  readonly requests: string[] = [];
  url = "";

  private updates: Record<string, unknown>[] = [];
  private nextUpdate = 1;
  /** How far the app's clock is from the real one, so messages carry the time the app thinks it is. */
  clockOffsetMs = 0;
  private readonly server = createServer((req, res) => {
    this.handle(req, res).catch((err: unknown) => this.send(res, 500, { error: String(err) }));
  });

  async start(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  /** The user types something to the bot. */
  say(text: string, chatId = OWNER_CHAT, sentAgoMs = 0): void {
    const command = text.split(/\s/)[0]!;
    this.updates.push({
      update_id: this.nextUpdate++,
      message: {
        message_id: this.nextUpdate,
        date: Math.floor((Date.now() + this.clockOffsetMs - sentAgoMs) / 1000),
        chat: { id: chatId, type: "private", first_name: "Owner" },
        from: { id: chatId, is_bot: false, first_name: "Owner" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: command.length }],
      },
    });
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const path = url.pathname;
    this.requests.push(`${req.method} ${path}`);
    let text = "";
    for await (const chunk of req) text += String(chunk);

    // As the Solana network: enough to answer what it is, and that it isn't a local copy.
    if (path === "/" && text.includes('"getVersion"')) return this.send(res, 200, { jsonrpc: "2.0", id: 1, result: { "solana-core": "3.0.0" } });

    if (path === "/price/v3") {
      if (this.down.prices) return this.send(res, 503, { error: "stand-in outage" });
      const wanted = new Set((url.searchParams.get("ids") ?? "").split(","));
      const known = Object.entries(this.prices).filter(([ticker]) => wanted.has(MINTS.get(ticker) ?? ""));
      return this.send(res, 200, Object.fromEntries(known.map(([ticker, usdPrice]) => [MINTS.get(ticker), { usdPrice }])));
    }

    if (path.startsWith("/v8/finance/chart/")) {
      const ticker = decodeURIComponent(path.split("/").at(-1)!);
      const quote = this.quotes[ticker];
      if (this.down.closes || !quote) return this.send(res, 503, {});
      const bars = this.bars[ticker] ?? [];
      return this.send(res, 200, {
        chart: {
          result: [
            {
              meta: { regularMarketPrice: quote.price, regularMarketTime: quote.time / 1000 },
              timestamp: bars.map((b) => b.start / 1000),
              indicators: { quote: [{ open: bars.map((b) => b.open), close: bars.map((b) => b.close) }] },
            },
          ],
        },
      });
    }

    if (path.startsWith("/submissions/CIK")) {
      const times = this.filings[path.slice("/submissions/CIK".length, -".json".length)];
      if (this.down.results || !times) return this.send(res, 503, {});
      const recent = { form: times.map(() => "8-K"), items: times.map(() => "2.02,9.01"), acceptanceDateTime: times.map((at) => new Date(at).toISOString()) };
      return this.send(res, 200, { filings: { recent } });
    }
    if (path === "/feed/Event.svc/GetEventList") return this.down.results ? this.send(res, 503, {}) : this.send(res, 200, { GetEventListResult: this.calendar });

    // No DEX history: the app has to manage with what it recorded itself.
    if (path.startsWith("/api/v2/networks/")) return this.send(res, 200, { data: [] });

    if (["/authorizations", "/accounts/all", "/snapTrade/login"].includes(path) || path.endsWith("/positions/all")) return this.snapTrade(path, res);
    if (path.startsWith("/oauth2/") || path.startsWith("/api/v1.0/accounts/")) return this.moomoo(path, res);

    const bot = /^\/bot([^/]+)\/(\w+)$/.exec(path);
    if (bot) return this.telegram(bot[1]!, bot[2]!, JSON.parse(text || "{}") as Record<string, unknown>, res);

    this.send(res, 404, { error: `the stand-in has no ${path}` });
  }

  private snapTrade(path: string, res: ServerResponse): void {
    if (this.down.broker) return this.send(res, 503, {});
    if (path === "/authorizations") return this.send(res, 200, [{ id: "c1", disabled: false, brokerage: { name: "Stand-in Broker" } }]);
    if (path === "/snapTrade/login") return this.send(res, 200, { redirectURI: "https://app.snaptrade.com/stand-in" });
    if (path === "/accounts/all") {
      return this.send(res, 200, {
        results: [{ kind: "investment", id: "a1", connection_id: "c1", masked_account_number: "****1234", sync_status: { positions: "done" } }],
      });
    }
    this.send(res, 200, {
      results: this.positions.map((p) => ({ instrument: { kind: "stock", symbol: p.symbol, currency: "USD" }, units: p.units })),
      data_freshness: { as_of: new Date(Math.max(...Object.values(this.quotes).map((q) => q.time))).toISOString() },
    });
  }

  private moomoo(path: string, res: ServerResponse): void {
    if (this.down.broker) return this.send(res, 503, {});
    if (path === "/oauth2/register") return this.send(res, 200, { client_id: "stand-in" });
    if (path === "/oauth2/token") return this.send(res, 200, { access_token: "read", refresh_token: "again", expires_in: 7200, scope: "trade:read" });
    if (path.endsWith("/authorized_trd_accs")) {
      return this.send(res, 200, { s: "ok", d: { accounts: [{ account_id_str: "9", security_firm: "FUTUMY", account_card_number: "00005678" }] } });
    }
    this.send(res, 200, {
      s: "ok",
      d: this.positions.map((p) => ({ position_side: "LONG", code: `US.${p.symbol}`, security_type: "STOCK", qty: String(p.units), currency: "USD" })),
    });
  }

  private async telegram(token: string, method: string, body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    if (this.down.telegram) return this.send(res, 502, { ok: false, error_code: 502, description: "Bad Gateway" });
    if (token !== this.telegramToken) return this.send(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });

    if (method === "getMe") {
      return this.send(res, 200, { ok: true, result: { id: 1, is_bot: true, first_name: "Afterbell", username: "gapguard_stand_in_bot" } });
    }
    if (method === "getUpdates") {
      const offset = Number(body.offset ?? 0);
      for (let i = 0; i < 20 && !this.updates.some((u) => (u.update_id as number) >= offset); i++) await new Promise((r) => setTimeout(r, 50));
      return this.send(res, 200, { ok: true, result: this.updates.filter((u) => (u.update_id as number) >= offset) });
    }
    if (method === "sendMessage" && this.blocked) return this.send(res, 403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
    if (method === "sendMessage") {
      const text = String(body.text);
      const markdown = body.parse_mode === "Markdown";
      const problem = text.length > 4096 ? "message is too long" : markdown ? markdownProblem(text) : null;
      if (problem) {
        this.refused.push(text);
        return this.send(res, 400, { ok: false, error_code: 400, description: `Bad Request: ${problem}` });
      }
      this.messages.push({ chatId: String(body.chat_id), text, markdown });
      return this.send(res, 200, { ok: true, result: { message_id: this.messages.length, date: 0, chat: { id: body.chat_id, type: "private" }, text } });
    }
    this.send(res, 200, { ok: true, result: true });
  }
}

/** Telegram refuses a whole message if a legacy-Markdown mark in it is never closed. */
export function markdownProblem(text: string): string | null {
  for (let i = 0; i < text.length; i++) {
    const mark = text[i]!;
    if (mark === "\\" && "_*`[".includes(text[i + 1] ?? " ")) i++;
    else if ("_*`".includes(mark)) {
      const end = text.indexOf(mark, i + 1);
      if (end === -1) return `can't parse entities: can't find end of the entity starting at offset ${i}`;
      i = end;
    }
  }
  return null;
}
