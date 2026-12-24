const REQUEST_TIMEOUT_MS = 15_000;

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
