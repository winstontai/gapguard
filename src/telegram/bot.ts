import { Bot } from "grammy";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";

/** Telegram is optional. Without a token the dashboard and monitor still run; alerts just aren't sent. */
export const telegramEnabled = config.TELEGRAM_BOT_TOKEN !== "" && config.TELEGRAM_OWNER_CHAT_ID !== "";

let cached: Bot | null = null;

export function getBot(): Bot {
  if (!telegramEnabled) {
    throw new Error("Telegram is not configured - set TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID");
  }
  if (!cached) {
    const bot = new Bot(config.TELEGRAM_BOT_TOKEN, { client: { apiRoot: config.TELEGRAM_API_ROOT } });
    // Refuses every update that isn't from the configured owner chat - this bot controls a live wallet.
    bot.use(async (ctx, next) => {
      const chatId = String(ctx.chat?.id ?? "");
      if (chatId !== config.TELEGRAM_OWNER_CHAT_ID) {
        logger.warn({ chatId, from: ctx.from?.username }, "rejected message from non-owner chat");
        return;
      }
      await next();
    });
    bot.catch((err) => {
      logger.error({ err: err.error }, "telegram bot error");
    });
    cached = bot;
  }
  return cached;
}

/** False if the message should have been sent and wasn't, so an important alert can be retried. */
export async function notifyOwner(text: string): Promise<boolean> {
  if (!telegramEnabled) {
    logger.info({ alert: text }, "telegram not configured - alert not sent");
    return true;
  }
  try {
    await getBot().api.sendMessage(config.TELEGRAM_OWNER_CHAT_ID, text, { parse_mode: "Markdown" });
    health.ok("telegram");
    return true;
  } catch (err) {
    health.failed("telegram", err);
    logger.error({ err }, "failed to notify owner via telegram");
    return false;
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
