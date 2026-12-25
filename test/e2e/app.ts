import { execFile, fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { OWNER_CHAT, StandIn } from "./standIn.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** New York time, e.g. ny("2027-01-08 16:00"). Works across daylight saving. */
export function ny(text: string): number {
  const asUtc = Date.parse(`${text.replace(" ", "T")}:00Z`);
  const shown = new Date(asUtc).toLocaleString("sv-SE", { timeZone: "America/New_York" });
  return asUtc + (asUtc - Date.parse(`${shown.replace(" ", "T")}Z`));
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Json = any;

/** The real app in its own process, with a clock the test controls and the stand-in for every outside service. */
export class App {
  logs = "";
  exitCode: number | null = null;
  private child: ChildProcess | null = null;
  private readonly dir = mkdtempSync(join(tmpdir(), "gapguard-e2e-"));
  private port = 0;

  constructor(
    readonly world: StandIn,
    private env: Record<string, string> = {}
  ) {}

  /** Different settings from the next start on. */
  change(env: Record<string, string>): void {
    this.env = { ...this.env, ...env };
  }

  private readonly imports = ["--import", import.meta.resolve("tsx"), "--import", new URL("./preload.mjs", import.meta.url).href];

  private environment(now: number): Record<string, string | undefined> {
    return {
      PATH: process.env.PATH,
      HOME: this.dir,
      NODE_ENV: "production",
      GG_NOW: String(now),
      GG_STAND_IN: this.world.url,
      RUN_MODE: "mainnet-dry-run",
      SOLANA_RPC_URL: this.world.url,
      SOLANA_WS_URL: this.world.url.replace("http", "ws"),
      DATABASE_PATH: join(this.dir, "app.sqlite"),
      WEB_PORT: String(this.port),
      JUPITER_PRICE_BASE_URL: `${this.world.url}/price/v3`,
      JUPITER_SWAP_BASE_URL: `${this.world.url}/swap/v1`,
      SNAPTRADE_BASE_URL: this.world.url,
      MOOMOO_BASE_URL: this.world.url,
      MAX_USD_PER_HEDGE: "1000",
      MAX_DAILY_USD: "2000",
      MIN_SECONDS_BETWEEN_HEDGES: "0",
      GAP_POLL_INTERVAL_SECONDS: "0.2",
      PUBLIC_URL: this.env.HOSTED ? `http://127.0.0.1:${this.port}` : undefined,
      ...this.env,
    };
  }

  /** The admin command, on this app's database. */
  async admin(...args: string[]): Promise<string> {
    const { stdout } = await promisify(execFile)(process.execPath, [...this.imports, join(root, "src/admin.ts"), ...args], {
      cwd: this.dir,
      env: { ...this.environment(Date.now() + this.world.clockOffsetMs), LOG_LEVEL: "silent" },
    });
    return stdout;
  }

  async start(now: number): Promise<void> {
    this.port ||= await freePort();
    this.exitCode = null;
    this.world.clockOffsetMs = now - Date.now();
    const child = fork(join(root, "src/index.ts"), {
      cwd: this.dir,
      execArgv: this.imports,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: this.environment(now),
    });
    this.child = child;
    const keep = (chunk: Buffer) => (this.logs += chunk.toString());
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    child.once("exit", (code) => (this.exitCode = code ?? -1));
    await this.until("the dashboard to answer", async () => {
      if (this.exitCode !== null) throw new Error(`the app stopped with code ${this.exitCode}:\n${this.logs.slice(-3000)}`);
      return this.raw("/api/state").then((res) => res.ok || res.status === 401, () => false);
    });
  }

  /** As a crash or a power cut would: no chance to tidy up. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child || this.exitCode !== null) return;
    const gone = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await gone;
  }

  async dispose(): Promise<void> {
    await this.kill();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async setClock(now: number): Promise<void> {
    const child = this.child!;
    const heard = new Promise((done) => child.once("message", done));
    this.world.clockOffsetMs = now - Date.now();
    child.send({ now });
    await heard;
  }

  async get(path: string): Promise<Json> {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`);
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return res.json();
  }

  raw(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.port}${path}`, init);
  }

  /** A button press on the dashboard. */
  async post(path: string, body: unknown = {}): Promise<{ status: number; body: Json }> {
    const res = await this.raw(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gap-Guard": "1" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  async until<T>(what: string, check: () => Promise<T> | T, timeoutMs = 20_000): Promise<NonNullable<T>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) return value;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`gave up waiting for ${what}. The app's last log lines:\n${this.logs.slice(-3000)}`);
  }

  /** Long enough for several rounds of checks, to show that something does not happen. */
  settle(): Promise<void> {
    return new Promise((done) => setTimeout(done, 1500));
  }
}

export const telegramEnv = (world: StandIn) => ({
  TELEGRAM_BOT_TOKEN: world.telegramToken,
  TELEGRAM_OWNER_CHAT_ID: String(OWNER_CHAT),
  TELEGRAM_API_ROOT: world.url,
});
export const snapTradeEnv = { SNAPTRADE_CLIENT_ID: "stand-in", SNAPTRADE_CONSUMER_KEY: "stand-in" };
