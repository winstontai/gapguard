/** Reruns every step on the downloaded prices, side by side, and writes what each one prints to research/results. */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const steps: Record<string, string[]> = {
  "1-choose": ["select.ts"],
  "2-judge": ["judge.ts"],
  "2-judge-on-chain": ["judge.ts", "--chain"],
  "3-after-a-drop": ["react.ts", "--holdout"],
  "3-after-a-drop-on-chain": ["react.ts", "--holdout", "--chain"],
  "4-qqq-for-other-stocks": ["proxy.ts"],
  "5-results-nights": ["results.ts"],
  "5-results-nights-on-chain": ["results.ts", "--chain"],
  "token-tracking": ["tracking.ts"],
  "token-tracking-on-chain": ["tracking.ts", "--chain"],
};

const here = new URL("./", import.meta.url).pathname;
mkdirSync(`${here}results`, { recursive: true });
await Promise.all(
  Object.entries(steps).map(
    ([name, [script, ...flags]]) =>
      new Promise<void>((done, fail) =>
        execFile(process.execPath, ["--import", "tsx", here + script, ...flags], { maxBuffer: 1e8 }, (err, out) => {
          if (err) return fail(err);
          writeFileSync(`${here}results/${name}.txt`, out);
          console.log(`research/results/${name}.txt`);
          done();
        })
      )
  )
);
