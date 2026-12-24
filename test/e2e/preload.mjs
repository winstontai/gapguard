// Loaded into the app before it starts. It sets the clock, sends every outside request to the stand-in
// server, and refuses anything else, so a test can't reach a real broker, exchange or chat.
const RealDate = Date;
let offsetMs = Number(process.env.GG_NOW) - RealDate.now();

globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offsetMs);
    else super(...args);
  }
  static now() {
    return RealDate.now() + offsetMs;
  }
};
process.on("message", ({ now }) => {
  offsetMs = now - RealDate.now();
  process.send?.({ clock: now });
});
process.channel?.unref();

const standIn = process.env.GG_STAND_IN;
const REDIRECTED = new Set(["query2.finance.yahoo.com", "api.geckoterminal.com", "data.sec.gov", "investor.nvidia.com"]);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol === "data:") return realFetch(input, init);
  if (REDIRECTED.has(url.hostname)) return realFetch(new URL(url.pathname + url.search, standIn), init);
  if (url.origin !== new URL(standIn).origin) return Promise.reject(new Error(`the test tried to reach ${url.hostname}`));
  return realFetch(input, init);
};
