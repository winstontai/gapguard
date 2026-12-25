// tsc only emits .ts -> .js, so runtime assets have to be copied into dist for `npm start`.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

const pages = ["index.html", "app.js", "wallet.js", "account.js", "login.html", "login.js", "welcome.html", "welcome.js", "style.css",
  "fonts/archivo.woff2", "fonts/public-sans.woff2", "fonts/azeret-mono.woff2", "fonts/LICENSE.txt"];
const migrations = readdirSync("src/portfolio/migrations");
// A migration that was renamed or removed must not linger from an older build, because every file here is run.
rmSync("dist/portfolio/migrations", { recursive: true, force: true });

const assets = [
  ...migrations.map((name) => [`src/portfolio/migrations/${name}`, `dist/portfolio/migrations/${name}`]),
  ...pages.map((name) => [`src/web/${name}`, `dist/web/${name}`]),
];

for (const [from, to] of assets) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}
console.log(`copied ${assets.length} runtime assets into dist`);
