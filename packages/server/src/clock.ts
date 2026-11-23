/** Source of the current time as a UTC ISO-8601 string. Injected so tests can control it. */
export type Clock = () => string;

export const systemClock: Clock = () => new Date().toISOString();

/** Deterministic clock for tests: starts at `start` and advances one second per call. */
export function fixedClock(start = '2026-01-01T00:00:00.000Z'): Clock {
  let next = Date.parse(start);
  return () => {
    const value = new Date(next).toISOString();
    next += 1000;
    return value;
  };
}
