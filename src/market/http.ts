const REQUEST_TIMEOUT_MS = 15_000;

/** fetch that gives up, so a stalled price or quote can't hold a hedge open while the market moves. */
export function fetchWithTimeout(url: string | URL, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}
