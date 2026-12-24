const REQUEST_TIMEOUT_MS = 15_000;
/** Waits before asking again. "Too many requests" clears within 10 seconds; an outage may not, so it gets one more try. */
const BUSY_WAITS_MS = [1_000, 2_500, 5_000];
const OUTAGE_WAITS_MS = [1_000];

/** fetch that gives up, so a stalled price or quote can't hold a hedge open while the market moves. */
export function fetchWithTimeout(url: string | URL, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/** Remembers answers by key for a while, so users asking for the same thing make one request. Failures aren't remembered. */
export function shareFor<T>(ms: number, now: () => number = Date.now): (key: string, load: () => Promise<T>) => Promise<T> {
  const answers = new Map<string, { at: number; value: Promise<T> }>();
  return (key, load) => {
    for (const [k, a] of answers) if (now() - a.at >= ms) answers.delete(k);
    const known = answers.get(key);
    if (known) return known.value;
    const entry = { at: now(), value: load() };
    answers.set(key, entry);
    entry.value.catch(() => answers.get(key) === entry && answers.delete(key));
    return entry.value;
  };
}

/**
 * For requests that change nothing, so repeating one is harmless: asks again when the service is busy, so one refused request doesn't leave a hedge half
 * done. Jupiter's free tier in particular allows only a handful of price requests every 10 seconds.
 */
export async function fetchPatiently(
  url: string | URL,
  init: RequestInit = {},
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((done) => setTimeout(done, ms))
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchWithTimeout(url, init);
    const waits = res.status === 429 ? BUSY_WAITS_MS : res.status >= 502 && res.status <= 504 ? OUTAGE_WAITS_MS : [];
    const wait = waits[attempt];
    if (wait === undefined) return res;
    await res.body?.cancel();
    await sleep(wait);
  }
}
