import { Bot, GrammyError, type Context } from "grammy";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { OWNER_ID, runAsUser } from "../users/context.js";
import { getDb } from "../portfolio/db.js";
import { AccountError, findUserByTelegram, getUser, linkTelegram } from "../users/users.js";
import { health } from "../ops/health.js";

/** Telegram is optional. Without a token the dashboard and monitor still run, and alerts only show on the dashboard. */
export const telegramEnabled = config.TELEGRAM_BOT_TOKEN !== "" && (config.HOSTED || config.TELEGRAM_OWNER_CHAT_ID !== "");

/** A command sent while the app was off is about a moment that has passed, so it isn't carried out late. */
const MAX_AGE_MS = 60_000;

let cached: Bot | null = null;

/** Whose chat this is. The owner's can also be set in .env. */
function userOfChat(chatId: string): number | null {
  const linked = findUserByTelegram(chatId);
  // A one-person copy has only the owner, even if its database came from a copy that had more people.
  if (linked && (config.HOSTED || linked.id === OWNER_ID)) return linked.id;
  return config.TELEGRAM_OWNER_CHAT_ID !== "" && chatId === config.TELEGRAM_OWNER_CHAT_ID ? OWNER_ID : null;
}

/** "/start CODE" from someone's own chat links it to the account that made the code. */
async function tryToLink(ctx: Context, chatId: string): Promise<void> {
  const code = ctx.message?.text?.match(/^\/start(?:@\w+)?\s+(\S+)$/)?.[1];
  // In a group, everyone in it could trade on the account.
  if (ctx.chat?.type !== "private" || !code) return void logger.warn({ chatId }, "ignored a message from a chat that isn't linked");
  const user = linkTelegram(chatId, code);
  await ctx.reply(user ? "Linked. Afterbell's alerts for your account now come here. Send /start for the commands." : "That code is wrong, was already used, or has expired. Make a new one on the dashboard.");
}

export function getBot(): Bot {
  if (!telegramEnabled) {
    throw new Error("Telegram is not configured - set TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID");
  }
  if (!cached) {
    const bot = new Bot(config.TELEGRAM_BOT_TOKEN, { client: { apiRoot: config.TELEGRAM_API_ROOT } });
    // Every command runs as the account its chat is linked to, and chats that aren't linked get nothing.
    bot.use((ctx, next) => {
      if (Date.now() - (ctx.message?.date ?? 0) * 1000 > MAX_AGE_MS) return;
      const chatId = String(ctx.chat?.id ?? "");
      const userId = userOfChat(chatId);
      // Not awaited: the bot reads one message at a time, so /pause would wait behind a hedge that is still running.
      void Promise.resolve(userId === null ? tryToLink(ctx, chatId) : runAsUser(userId, next)).catch((err) =>
        logger.error({ err, userId }, "telegram command failed")
      );
    });
    bot.catch((err) => {
      logger.error({ err: err.error }, "telegram bot error");
    });
    cached = bot;
  }
  return cached;
}

/** The bot's @name, for telling people where to send their code. */
export async function botName(): Promise<string> {
  return (await getBot().api.getMe()).username;
}

export function telegramChatOf(userId: number): string | null {
  return getUser(userId)?.telegramChatId ?? (userId === OWNER_ID && config.TELEGRAM_OWNER_CHAT_ID ? config.TELEGRAM_OWNER_CHAT_ID : null);
}

/** A chat with one bot says nothing about another. The number before the colon in the token is the bot's id. */
const withBot = (chatId: string) => `${config.TELEGRAM_BOT_TOKEN.split(":")[0]}/${chatId}`;
const setTestedChat = (userId: number, chatId: string | null) => getDb().prepare(`UPDATE users SET telegram_tested_chat = ? WHERE id = ?`).run(chatId && withBot(chatId), userId);

/** Whether a test message has reached the chat this user has now, from the bot in use, and nothing has shown since that it is gone. */
export function telegramWorks(userId: number): boolean {
  const chatId = telegramEnabled ? telegramChatOf(userId) : null;
  return chatId !== null && getDb().prepare(`SELECT telegram_tested_chat FROM users WHERE id = ?`).pluck().get(userId) === withBot(chatId);
}

/** How many test messages have reached each user since the app started. */
const testsPassed = new Map<number, number>();
export const telegramTestsPassed = (userId: number): number => testsPassed.get(userId) ?? 0;

/** Sends the test message that has to arrive before a real hedge can open. */
export async function testTelegram(userId: number): Promise<void> {
  const chatId = telegramEnabled ? telegramChatOf(userId) : null;
  if (!chatId) throw new AccountError("Connect Telegram first.");
  if (!(await sendTelegram(userId, "This is a test from Afterbell. Warnings about your hedges will arrive here, so keep notifications on for this chat."))) {
    throw new AccountError("Telegram didn't accept the message. Check that you started the chat with the bot and haven't blocked it, then try again.");
  }
  setTestedChat(userId, chatId);
  testsPassed.set(userId, telegramTestsPassed(userId) + 1);
}

export const sendTelegram = async (userId: number, text: string): Promise<boolean> => (await tryTelegram(userId, text)) === "sent";

/** "failed" is worth trying again. "gone" isn't: the user blocked the bot or deleted the chat. Someone without Telegram counts as "sent". */
export async function tryTelegram(userId: number, text: string): Promise<"sent" | "failed" | "gone"> {
  const chatId = telegramEnabled ? telegramChatOf(userId) : null;
  if (!chatId) return "sent";
  try {
    await getBot().api.sendMessage(chatId, text, { parse_mode: "Markdown" });
    health.ok("telegram");
    return "sent";
  } catch (err) {
    // Someone who blocked the bot is not a breakdown, unless it is the owner.
    const refused = err instanceof GrammyError && (err.error_code === 400 || err.error_code === 403);
    // The bot was blocked or the chat deleted. Other refusals are about one message.
    const gone = err instanceof GrammyError && (err.error_code === 403 || /chat not found/i.test(err.description));
    if (gone) setTestedChat(userId, null);
    if (!refused || userId === OWNER_ID) health.failed("telegram", err);
    logger.error({ err, userId }, "failed to send a telegram message");
    return gone ? "gone" : "failed";
  }
}

const RESTART_MS = 60_000;

/**
 * Listens for commands until the process ends. A wrong token, or a second program using the same bot, makes
 * grammY give up; that must cost the user their chat commands, not the protection of their holdings.
 */
export async function listenForCommands(): Promise<void> {
  for (;;) {
    try {
      await getBot().start({ onStart: () => health.ok("telegram") });
      return; // stopped on purpose
    } catch (err) {
      health.failed("telegram", err);
      logger.error({ err }, "telegram commands stopped, trying again in a minute");
      await new Promise((resolve) => setTimeout(resolve, RESTART_MS));
    }
  }
}
