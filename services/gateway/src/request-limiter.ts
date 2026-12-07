const WINDOW_MS = 60_000;

export function createRequestLimiter(limit: number, recentRequests: Map<string, number[]>) {
  let sweptAt = 0;

  return (address: string): boolean => {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;

    // Keep only recent callers by sweeping quiet addresses once a minute.
    if (now - sweptAt >= WINDOW_MS) {
      sweptAt = now;
      for (const [caller, seen] of recentRequests)
        if (seen.at(-1)! <= cutoff) recentRequests.delete(caller);
    }

    const hits = (recentRequests.get(address) ?? []).filter((time) => time > cutoff);
    hits.push(now);
    recentRequests.set(address, hits);
    return hits.length > limit;
  };
}
