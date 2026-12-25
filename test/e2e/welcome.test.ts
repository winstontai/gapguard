import { expect, it } from "vitest";
import { app, SATURDAY, weekend } from "./weekend.js";

const goes = async (path: string, cookie = "") => (await app.raw(path, { redirect: "manual", headers: { Cookie: cookie } })).headers.get("location");

it("introduces Gap Guard to someone new, and opens the dashboard once they have gone past that or added a stock", async () => {
  await weekend(() => ({ SNAPTRADE_CLIENT_ID: "", SNAPTRADE_CONSUMER_KEY: "" }));
  await app.start(SATURDAY);
  expect(await goes("/")).toBe("/welcome");
  expect(await (await app.raw("/welcome")).text()).toContain('href="/start"');

  const start = await app.raw("/start", { redirect: "manual" });
  // Opens even if the browser keeps no cookies.
  expect(start.headers.get("location")).toBe("/?open");
  expect(await goes("/?open")).toBeNull();
  expect(await goes("/", start.headers.getSetCookie()[0]!.split(";")[0])).toBeNull();

  const { open, gaps } = await (await app.raw("/api/gaps")).json() as { open: boolean; gaps: { ticker: string; gapPct: number }[] };
  expect(open).toBe(false);
  expect(gaps.find((g) => g.ticker === "QQQ")?.gapPct).toBeCloseTo(0);

  const added = await app.raw("/api/holdings", { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1" }, body: JSON.stringify({ ticker: "QQQ", shares: 1 }) });
  expect(added.status).toBe(200);
  expect(await goes("/")).toBeNull();
});
