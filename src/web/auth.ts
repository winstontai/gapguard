import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv6 } from "node:net";
import { appUrl, config, isLiveMode, signInRequired } from "../config.js";
import { assertSafeToForget, betweenHedges } from "../hedge/wallets.js";
import { forgetConnections } from "../brokerage/sync.js";
import { logger } from "../logger.js";
import { botName, telegramChatOf, telegramEnabled, telegramWorks, testTelegram } from "../telegram/bot.js";
import { currentUserId, OWNER_ID } from "../users/context.js";
import { seal, unseal } from "../users/crypto.js";
import { checkTwoFactor, finishTwoFactor, hasTwoFactor, startTwoFactor, stopTwoFactor } from "../users/totp.js";
import {
  AccountError,
  checkLogin,
  confirmSession,
  deleteUser,
  endSession,
  findUserByEmail,
  getUser,
  issueCode,
  passwordMatches,
  readSession,
  resetPassword,
  SESSION_MAX_MS,
  setPassword,
  signUp,
  startSession,
  unlinkTelegram,
  type Session,
} from "../users/users.js";
import { AtOnce, RateLimit, RequestError } from "./rateLimit.js";

type Body = Record<string, unknown>;

const MINUTE = 60_000;
/** Raising limits, or letting hedges run alone, needs a password typed this recently. */
const CONFIRMED_FOR_MS = 15 * MINUTE;

const perAddress = new RateLimit(30, 15 * MINUTE);
const perAddressAndEmail = new RateLimit(8, 15 * MINUTE);
// Higher, because anyone can use this one up on somebody else's behalf.
const perEmail = new RateLimit(50, 60 * MINUTE);
const perDevice = new RateLimit(10, 15 * MINUTE);
const perUser = new RateLimit(10, 15 * MINUTE);
/** Checking a password is slow on purpose, so one visitor may not fill the queue for everybody. */
const passwordsAtOnce = new AtOnce(3);

const secure = appUrl.startsWith("https:");
// The __Host- prefix makes browsers refuse the cookie unless it is secure and for exactly this host.
const COOKIE = secure ? "__Host-gapguard" : "gapguard";
/** Says that this browser has signed in to an account before. It opens nothing by itself. */
const DEVICE_COOKIE = `${COOKIE}-device`;
const DEVICE_MS = 365 * 24 * 60 * MINUTE;

function cookie(token: string, maxAgeMs: number, name = COOKIE): string {
  // Lax, not Strict: moomoo sends people back here from its own page, and they must still be signed in then.
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`;
}

/** Whether anyone has signed in from this browser. Decides only which page to show, so nothing checks that the cookie is real. */
export const hasSignedInBefore = (req: IncomingMessage): boolean => readCookie(req, DEVICE_COOKIE) !== undefined;

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const found = (req.headers.cookie ?? "").split(/;\s*/).find((part) => part.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}

export function sessionOf(req: IncomingMessage): Session | null {
  const session = readSession(readCookie(req, COOKIE));
  return session && mayEnter(session.userId) ? session : null;
}

/** A one-person copy has one account, even if its database came from a copy that had more. */
const mayEnter = (userId: number) => config.HOSTED || userId === OWNER_ID;

/** The name of this browser, if it has signed in with this email before. */
function knownDevice(req: IncomingMessage, email: string): string | null {
  try {
    const [userId, device] = unseal(readCookie(req, DEVICE_COOKIE) ?? "", "device").split(":");
    return device && findUserByEmail(email)?.id === Number(userId) ? device : null;
  } catch {
    return null;
  }
}

/** The visitor's address. Each trusted proxy appends the address it saw, so anything earlier in the list could be made up. */
export function clientAddress(req: Pick<IncomingMessage, "headers" | "socket">, trustedProxies = config.HOSTED ? config.TRUSTED_PROXIES : 0): string {
  const direct = req.socket.remoteAddress ?? "unknown";
  if (trustedProxies === 0) return direct;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded.at(-trustedProxies) ?? forwarded[0] ?? direct;
}

/** What a visitor is counted as. Whoever has one IPv6 address has the whole /64 around it, so that counts as one. */
export function visitorOf(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!isIPv6(address)) return address;
  // URL writes every spelling of an address the same way.
  const [head = "", tail] = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1).split("::");
  const groups = head.split(":").filter(Boolean);
  const after = (tail ?? "").split(":").filter(Boolean);
  if (tail !== undefined) while (groups.length + after.length < 8) groups.push("0");
  return `${[...groups, ...after].slice(0, 4).join(":")}::/64`;
}

const tooMany = () => new RequestError("Too many tries. Wait a few minutes and try again.", 429);
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** What someone without a session may do. Undefined if `route` isn't one of these. */
export async function handleSignedOut(route: string, body: Body, req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const address = clientAddress(req);
  const visitor = visitorOf(address);
  const begin = (userId: number) => {
    // Signing in again in the same browser replaces the session there.
    const old = sessionOf(req);
    if (old) endSession(old.token);
    res.setHeader("Set-Cookie", [
      cookie(startSession(userId), SESSION_MAX_MS),
      cookie(seal(`${userId}:${randomUUID()}`, "device"), DEVICE_MS, DEVICE_COOKIE),
    ]);
    return { signedIn: true };
  };

  if (route === "GET /api/auth/options") return { signup: config.HOSTED ? config.SIGNUP : "closed", onePerson: !config.HOSTED, live: isLiveMode };

  if (route === "POST /api/auth/login") {
    const email = text(body.email).trim().toLowerCase();
    const both = `${visitor} ${email}`;
    if (!perAddress.allow(visitor) || !perAddressAndEmail.allow(both)) throw tooMany();
    // Strangers can use up the limit on an email. A browser that signed in before has its own, so its owner still gets in.
    const device = knownDevice(req, email);
    if (!(device ? perDevice.allow(device) : perEmail.allow(email))) throw tooMany();

    const user = await passwordsAtOnce.run(visitor, () => checkLogin(email, body.password));
    if (!user || !mayEnter(user.id)) throw new RequestError("That email and password don't match an account.", 401);
    if (hasTwoFactor(user.id)) {
      if (!text(body.code)) throw new RequestError("Enter the code from your authenticator app.", 401, { needsCode: true });
      if (!checkTwoFactor(user.id, text(body.code))) throw new RequestError("That code is wrong or was already used. Try the next one.", 401, { needsCode: true });
    }
    perAddressAndEmail.reset(both);
    logger.info({ userId: user.id, address }, "signed in");
    return begin(user.id);
  }

  if (route === "POST /api/auth/signup") {
    if (!perAddress.allow(visitor)) throw tooMany();
    const userId = await passwordsAtOnce.run(visitor, () => signUp({ email: body.email, password: body.password, invite: body.invite }));
    logger.info({ userId }, "account created");
    return begin(userId);
  }

  if (route === "POST /api/auth/reset") {
    if (!perAddress.allow(visitor)) throw tooMany();
    await passwordsAtOnce.run(visitor, () => resetPassword(body.code, body.password));
    return { reset: true };
  }
  return undefined;
}

/** Refuses unless the password was typed recently, so an unlocked laptop or a stolen session can't loosen anything. The page then asks for it and tries again. */
export function requireConfirmed(session: Session | null, now = Date.now()): void {
  if (session && now - session.confirmedTs > CONFIRMED_FOR_MS) {
    throw new RequestError("Enter your password to continue.", 403, { confirm: true, needsCode: hasTwoFactor(session.userId) });
  }
}

/** The signed-in user's own account. Undefined if `route` isn't one of these. */
export async function handleAccount(route: string, body: Body, session: Session, res: ServerResponse): Promise<unknown> {
  const { userId, token } = session;
  const signOut = () => {
    // Also forgets which wallet this browser had connected, for whoever uses it next.
    res.setHeader("Clear-Site-Data", '"storage"');
    res.setHeader("Set-Cookie", cookie("", 0));
  };

  switch (route) {
    case "POST /api/auth/logout":
      endSession(token);
      signOut();
      return { signedOut: true };

    case "POST /api/auth/confirm":
      if (!perUser.allow(`confirm:${userId}`)) throw tooMany();
      if (!(await passwordsAtOnce.run(`user:${userId}`, () => passwordMatches(userId, body.password)))) throw new RequestError("That password is wrong.", 403);
      if (!checkTwoFactor(userId, text(body.code))) throw new RequestError("That code is wrong or was already used. Try the next one.", 403);
      perUser.reset(`confirm:${userId}`);
      confirmSession(token);
      return { confirmed: true };

    case "POST /api/account/password":
      requireConfirmed(session);
      if (!perUser.allow(`password:${userId}`)) throw tooMany();
      await passwordsAtOnce.run(`user:${userId}`, () => setPassword(userId, body.password, token));
      logger.warn({ userId }, "password changed");
      return { changed: true };

    case "POST /api/account/two-factor/start":
      requireConfirmed(session);
      if (hasTwoFactor(userId)) throw new AccountError("Two-factor sign-in is already on.");
      return startTwoFactor(userId, getUser(userId)?.email ?? "");

    case "POST /api/account/two-factor/finish": {
      requireConfirmed(session);
      if (!perUser.allow(`totp:${userId}`)) throw tooMany();
      if (hasTwoFactor(userId)) throw new AccountError("Two-factor sign-in is already on.");
      const recoveryCodes = finishTwoFactor(userId, text(body.code).replace(/\s/g, ""));
      if (!recoveryCodes) throw new AccountError("That code doesn't match. Check that your phone's clock is right and try the next one.");
      logger.warn({ userId }, "two-factor turned on");
      return { recoveryCodes };
    }

    case "POST /api/account/two-factor/stop":
      requireConfirmed(session);
      stopTwoFactor(userId);
      logger.warn({ userId }, "two-factor turned off");
      return { stopped: true };

    case "POST /api/account/telegram":
      // Commands from a linked chat can raise limits and hedge.
      requireConfirmed(session);
      if (!telegramEnabled) throw new AccountError("Telegram isn't set up here.");
      if (!config.HOSTED) throw new AccountError("On this copy the Telegram chat is set in .env.");
      return { bot: await botName(), code: issueCode("telegram", userId, 15 * MINUTE) };

    case "POST /api/account/telegram/test":
      await testTelegram(userId);
      return { sent: true };

    case "POST /api/account/telegram/remove":
      unlinkTelegram(userId);
      return { removed: true };

    case "POST /api/account/delete":
      requireConfirmed(session);
      if (userId === OWNER_ID) throw new AccountError("The owner's account can't be deleted.");
      await betweenHedges(async () => {
        await assertSafeToForget();
        await forgetConnections();
        deleteUser(userId);
      });
      signOut();
      logger.warn({ userId }, "account deleted");
      return { deleted: true };
  }
  return undefined;
}

/** What the page shows about the account. Null when nobody signs in. */
export function accountView(): Record<string, unknown> | null {
  if (!signInRequired) return null;
  const userId = currentUserId();
  return {
    email: getUser(userId)?.email ?? null,
    hosted: config.HOSTED,
    owner: userId === OWNER_ID,
    twoFactor: hasTwoFactor(userId),
    // On a one-person copy the chat is set in .env. It only matters that there is none where hedges are real.
    telegram: telegramEnabled ? (!config.HOSTED ? "fixed" : telegramChatOf(userId) ? "linked" : "available") : isLiveMode ? "missing" : null,
    telegramWorks: telegramWorks(userId),
  };
}
