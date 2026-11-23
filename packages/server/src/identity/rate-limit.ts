import { ApiError } from '../errors.ts';

export const DEFAULT_REQUESTS_PER_MINUTE = 300;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Token bucket per credential. A space is shared with other people's agents, and one
 * runaway agent must not be able to occupy a small server. The bucket holds one minute's
 * allowance, so short bursts pass and only a sustained flood is slowed down.
 *
 * State lives in memory: a restart forgets it, which only ever errs in the caller's favour.
 */
export class RateLimiter {
  readonly #perMinute: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

  /** `requestsPerMinute` of 0 disables limiting. `now` returns milliseconds on a monotonic clock. */
  constructor(requestsPerMinute: number = DEFAULT_REQUESTS_PER_MINUTE, now: () => number = () => performance.now()) {
    this.#perMinute = requestsPerMinute;
    this.#now = now;
  }

  /** Counts one request, or throws `rate_limited` saying how long to wait. */
  consume(credentialId: string): void {
    if (this.#perMinute <= 0) return;
    const now = this.#now();
    const refillPerMs = this.#perMinute / 60_000;
    let bucket = this.#buckets.get(credentialId);
    if (!bucket) {
      bucket = { tokens: this.#perMinute, updatedAt: now };
      this.#buckets.set(credentialId, bucket);
      this.#forgetIdle(now);
    } else {
      bucket.tokens = Math.min(this.#perMinute, bucket.tokens + (now - bucket.updatedAt) * refillPerMs);
      bucket.updatedAt = now;
    }
    if (bucket.tokens < 1) {
      const retryAfterSeconds = Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerMs / 1000));
      throw new ApiError('rate_limited', `Too many requests with this token; retry in about ${retryAfterSeconds} s`, {
        retryAfterSeconds,
        limitPerMinute: this.#perMinute,
      });
    }
    bucket.tokens -= 1;
  }

  /** Buckets that have been full for a while say nothing, so they are dropped to bound memory. */
  #forgetIdle(now: number): void {
    if (this.#buckets.size < 1024) return;
    for (const [credentialId, bucket] of this.#buckets) {
      if (now - bucket.updatedAt > 120_000) this.#buckets.delete(credentialId);
    }
  }
}
