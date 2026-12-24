import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const current = JSON.parse(readFileSync(join(root, "site/data/closes.json"), "utf8"));

/** Runs the daily job's check on a copy of the files it uses, and returns what the site would get. */
function accept(fresh: unknown): typeof current {
  const dir = mkdtempSync(join(tmpdir(), "gapguard-closes-"));
  for (const path of ["scripts", "data", "site/data"]) mkdirSync(join(dir, path), { recursive: true });
  for (const path of ["scripts/check-closes.mjs", "data/underlying-map.json", "data/xstocks.json", "site/data/closes.json"]) cpSync(join(root, path), join(dir, path));
  writeFileSync(join(dir, "fresh.json"), JSON.stringify(fresh));
  execFileSync(process.execPath, [join(dir, "scripts/check-closes.mjs"), join(dir, "fresh.json")], { stdio: "pipe" });
  return JSON.parse(readFileSync(join(dir, "site/data/closes.json"), "utf8"));
}

it("passes on new closes for the site, unchanged", () => {
  const fresh = { ...current, tickers: current.tickers.map((t: object) => ({ ...t, close: 123.45, closeDate: "2027-01-08" })) };
  expect(accept(fresh)).toEqual(fresh);
});

it("copies only the expected fields, and the token address from the repository", () => {
  const [first, ...rest] = current.tickers;
  const fresh = { ...current, extra: "<script>", source: { closes: "<script>" }, tickers: [{ ...first, mint: "someone else's", extra: 1 }, ...rest] };
  expect(accept(fresh)).toEqual(current);
});

it.each([
  ["text for a price", { close: "<img src=x>" }],
  ["a price of zero", { close: 0 }],
  ["text for a date", { closeDate: "<img src=x>" }],
  ["an unknown stock", { xstock: "EVILX" }],
])("refuses %s", (_, change) => {
  const [first, ...rest] = current.tickers;
  expect(() => accept({ ...current, tickers: [{ ...first, ...change }, ...rest] })).toThrow(/refusing the new closes/);
});
