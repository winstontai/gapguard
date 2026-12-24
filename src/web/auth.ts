import type { IncomingMessage, ServerResponse } from "node:http";
import { appUrl, config } from "../config.js";
import { forgetConnections } from "../brokerage/sync.js";
import { logger } from "../logger.js";
import { botName, telegramChatOf, telegramEnabled } from "../telegram/bot.js";
import { currentUserId, OWNER_ID } from "../users/context.js";
import { checkTwoFactor, finishTwoFactor, hasTwoFactor, startTwoFactor, stopTwoFactor } from "../users/totp.js";
import {
  AccountError,
  checkLogin,
  confirmSession,
  deleteUser,
  endSession,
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
import { RateLimit, RequestError } from "./rateLimit.js";

type Body = Record<string, unknown>;

const MINUTE = 60_000;
/** Raising limits, or letting hedges run alone, needs a password typed this recently. */
const CONFIRMED_FOR_MS = 15 * MINUTE;

const perAddress = new RateLimit(30, 15 * MINUTE);
const perAddressAndEmail = new RateLimit(8, 15 * MINUTE);
// Higher, because anyone can use this one up on somebody else's behalf.
const perEmail = new RateLimit(50, 60 * MINUTE);
const perUser = new RateLimit(10, 15 * MINUTE);

const secure = appUrl.startsWith("https:");
// The __Host- prefix makes browsers refuse the cookie unless it is secure and for exactly this host.
const COOKIE = secure ? "__Host-gapguard" : "gapguard";

function cookie(token: string, maxAgeMs: number): string {
  // Lax, not Strict: moomoo sends people back here from its own page, and they must still be signed in then.
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`;
}

export function sessionOf(req: IncomingMessage): Session | null {
  const found = (req.headers.cookie ?? "").split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`));
  return readSession(found?.slice(COOKIE.length + 1));
}

/** The visitor's address. Each trusted proxy appends the address it saw, so anything earlier in the list could be made up. */
export function clientAddress(req: Pick<IncomingMessage, "headers" | "socket">, trustedProxies = config.TRUSTED_PROXIES): string {
  const direct = req.socket.remoteAddress ?? "unknown";
  if (trustedProxies === 0) return direct;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded.at(-trustedProxies) ?? forwarded[0] ?? direct;
}

const tooMany = () => new RequestError("Too many tries. Wait a few minutes and try again.", 429);
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** What someone without a session may do. Undefined if `route` isn't one of these. */
export async function handleSignedOut(route: string, body: Body, req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const begin = (userId: number) => {
    // Signing in again in the same browser replaces the session there.
    const old = sessionOf(req);
    if (old) endSession(old.token);
    res.setHeader("Set-Cookie", cookie(startSession(userId), SESSION_MAX_MS));
    return { signedIn: true };
  };

  if (route === "GET /api/auth/options") return { signup: config.SIGNUP };

  if (route === "POST /api/auth/login") {
    const address = clientAddress(req);
    const email = text(body.email).trim().toLowerCase();
    const both = `${address} ${email}`;
    if (!perAddress.allow(address) || !perAddressAndEmail.allow(both) || !perEmail.allow(email)) throw tooMany();

    const user = await checkLogin(email, body.password);
    if (!user) throw new RequestError("That email and password don't match an account.", 401);
    if (hasTwoFactor(user.id)) {
      if (!text(body.code)) throw new RequestError("Enter the code from your authenticator app.", 401, { needsCode: true });
      if (!checkTwoFactor(user.id, text(body.code))) throw new RequestError("That code is wrong or was already used. Try the next one.", 401, { needsCode: true });
    }
    perAddressAndEmail.reset(both);
    logger.info({ userId: user.id, address }, "signed in");
    return begin(user.id);
  }

  if (route === "POST /api/auth/signup") {
    if (!perAddress.allow(clientAddress(req))) throw tooMany();
    const userId = await signUp({ email: body.email, password: body.password, invite: body.invite });
    logger.info({ userId }, "account created");
    return begin(userId);
  }

  if (route === "POST /api/auth/reset") {
    if (!perAddress.allow(clientAddress(req))) throw tooMany();
    await resetPassword(body.code, body.password);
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
      if (!(await passwordMatches(userId, body.password))) throw new RequestError("That password is wrong.", 403);
      if (!checkTwoFactor(userId, text(body.code))) throw new RequestError("That code is wrong or was already used. Try the next one.", 403);
      perUser.reset(`confirm:${userId}`);
      confirmSession(token);
      return { confirmed: true };

    case "POST /api/account/password":
      requireConfirmed(session);
      await setPassword(userId, body.password, token);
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
      return { bot: await botName(), code: issueCode("telegram", userId, 15 * MINUTE) };

    case "POST /api/account/telegram/remove":
      unlinkTelegram(userId);
      return { removed: true };

    case "POST /api/account/delete":
      requireConfirmed(session);
      if (userId === OWNER_ID) throw new AccountError("The owner's account can't be deleted.");
      await forgetConnections();
      deleteUser(userId);
      signOut();
      logger.warn({ userId }, "account deleted");
      return { deleted: true };
  }
  return undefined;
}

/** What the page shows about the account. Null on a one-person copy, which has no accounts. */
export function accountView(): Record<string, unknown> | null {
  if (!config.HOSTED) return null;
  const userId = currentUserId();
  return {
    email: getUser(userId)?.email ?? null,
    owner: userId === OWNER_ID,
    twoFactor: hasTwoFactor(userId),
    telegram: telegramEnabled ? (telegramChatOf(userId) ? "linked" : "available") : null,
  };
}
