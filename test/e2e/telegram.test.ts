import { describe, expect, it } from "vitest";
import { telegramEnv } from "./app.js";
import { app, world, weekend, reopen, proposal, shorts, SATURDAY, MINUTE } from "./weekend.js";

describe("Telegram", () => {
  it("delivers the alert, the question, the answer and the closing, and ignores strangers", async () => {
    await weekend(telegramEnv);
    await app.start(SATURDAY);
    const heard = (what: RegExp) => app.until(`a message matching ${what}`, () => world.messages.find((m) => what.test(m.text)));
    await heard(/Gap Guard started/);

    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await heard(/Gap alert: QQQX/);
    const id = /\/approve (\d+)/.exec((await heard(/Hedge QQQ\?/)).text)![1];

    world.say(`/approve ${id}`, 666);
    await app.settle();
    expect(await shorts()).toEqual([]);

    // Typed while the app was off, about a price that has passed.
    world.say(`/approve ${id}`, undefined, 5 * MINUTE);
    await app.settle();
    expect(await shorts()).toEqual([]);

    world.say(`/approve ${id}`);
    await heard(/\[dry-run\] Shorted \$960\.00 of QQQX/);
    for (const command of ["/status", "/holdings", "/limits", "/protect"]) world.say(command);
    await heard(/Total exposure/);

    await reopen(470, 470);
    await heard(/closed the QQQ hedge/);
    await heard(/here's what happened while it was closed/);
    world.say("/report");
    await app.until("the report", () => world.messages.filter((m) => /Hedge P&L|hedge P&L/.test(m.text)).length >= 2);

    expect(world.messages.every((m) => m.chatId === "777")).toBe(true);
    expect(world.refused).toEqual([]);
    expect(app.logs).not.toContain(world.telegramToken);
  });

  it("resends a gap alert that Telegram didn't take", async () => {
    await weekend(telegramEnv);
    await app.start(SATURDAY);
    await app.until("the start message", () => world.messages[0]);
    world.down.telegram = true;
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await app.settle();
    world.down.telegram = false;
    await app.until("the alert", () => world.messages.find((m) => /Gap alert/.test(m.text)));
  });

  it("keeps protecting when the bot token is wrong", async () => {
    await weekend((w) => ({ ...telegramEnv(w), TELEGRAM_BOT_TOKEN: "1:wrong" }));
    await app.start(SATURDAY);
    await app.settle();
    expect(app.exitCode).toBeNull();
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await proposal();
  });
});
