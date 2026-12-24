import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { listSupportedUnderlyingTickers } from "../src/xstocks/underlying.js";

it("lists the same tickers in the README as the app supports", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf-8");
  const listed = /\*\*Supported now:\*\*([^.]+)\./.exec(readme)![1]!.split(",").map((t) => t.trim());
  expect(listed.sort()).toEqual([...listSupportedUnderlyingTickers()].sort());
});
