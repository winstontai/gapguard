import { describe, expect, it } from "vitest";
import { telegramEnv } from "./app.js";
import { app, SATURDAY, state, weekend, world } from "./weekend.js";

describe("Telegram commands", () => {
  it("answers every command the README lists", async () => {
    await weekend(telegramEnv);
    await app.start(SATURDAY);
    await app.until("holdings", async () => (await state()).holdings[0]);
    const expected: [string, RegExp][] = [
      ["/start", /Mode: mainnet-dry-run/],
      ["/holdings add NVDA 3", /Added: 3 sh NVDA/],
      ["/holdings", /3 sh NVDA/],
      ["/holdings remove 999", /No hand-entered holding/],
      ["/holdings clear", /Cleared 1/],
      ["/status", /Total exposure/],
      ["/hedge QQQ 50", /\[dry-run\] Shorted \$50\.00/],
      ["/hedge QQQ 5000", /Refused: .*per-hedge cap/],
      ["/unwind QQQ 20", /\[dry-run\] Bought back \$20\.00/],
      ["/unwind QQQ all", /\[dry-run\] Bought back \$30\.00/],
      ["/protect auto", /Automatic\./],
      ["/protect off", /Off\. You get alerts only/],
      ["/protect ask", /Asking first/],
      ["/approve 99", /no such hedge/],
      ["/decline 99", /no such hedge/],
      ["/report", /report unavailable|close → /],
      ["/wallet", /No wallet pays for hedges while/],
      ["/hedge QQQ 50", /\[dry-run\] Shorted \$50\.00/],
      ["/pause", /Paused.*Still open: QQQX\. To close one: \/unwind QQQX all/],
      ["/hedge QQQ 50", /Refused: hedging is paused/],
      ["/unwind QQQX all", /\[dry-run\] Bought back \$50\.00/],
      ["/resume", /Resumed/],
      ["/limits maxPerHedge 200", /Per-hedge cap set to \$200/],
      ["/limits maxDaily 900", /Daily cap set to \$900/],
      ["/limits maxOpen 800", /open hedges set to \$800/],
      ["/limits gapThreshold 3", /threshold set to 3%/],
      ["/limits maxPerHedge 5000", /Not changed/],
    ];
    const unanswered: string[] = [];
    for (const [command, reply] of expected) {
      const before = world.messages.length;
      world.say(command);
      await app.until(command, () => world.messages.slice(before).some((m) => reply.test(m.text)), 4000).catch(() => unanswered.push(command));
    }
    expect(unanswered).toEqual([]);
    expect((await state()).limits).toMatchObject({ maxUsdPerHedge: 200, maxDailyUsd: 900, maxOpenUsd: 800, gapAlertThresholdPct: 3 });
    expect(world.refused).toEqual([]);
  });
});
