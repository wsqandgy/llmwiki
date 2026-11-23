/**
 * Slows down guessing at the sign-in form.
 *
 * Failures are counted per address and for the server as a whole. An address that keeps
 * failing is turned away for the rest of the window; so is everyone once the whole server
 * has seen too many failures, because one attacker can come from many addresses. That can
 * lock the administrator out of the web for a few minutes; the admin commands on the
 * server itself are not affected.
 *
 * State lives in memory: a restart forgets it, which costs an attacker a restart they cannot cause.
 */
import { ApiError } from '../errors.ts';

export const LOGIN_WINDOW_MS = 5 * 60_000;
export const LOGIN_FAILURES_PER_ADDRESS = 5;
export const LOGIN_FAILURES_OVERALL = 50;

export class LoginLimiter {
  readonly #now: () => number;
  readonly #byAddress = new Map<string, number[]>();
  #all: number[] = [];

  /** `now` returns milliseconds on a monotonic clock. */
  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  #recent(times: number[], now: number): number[] {
    return times.filter((at) => now - at < LOGIN_WINDOW_MS);
  }

  /** Throws `rate_limited` when this address, or the server, has failed too often lately. */
  check(address: string): void {
    const now = this.#now();
    this.#all = this.#recent(this.#all, now);
    const own = this.#recent(this.#byAddress.get(address) ?? [], now);
    if (own.length === 0) this.#byAddress.delete(address);
    else this.#byAddress.set(address, own);
    const blocking = own.length >= LOGIN_FAILURES_PER_ADDRESS ? own : this.#all.length >= LOGIN_FAILURES_OVERALL ? this.#all : undefined;
    if (blocking === undefined) return;
    const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - blocking[0]!)) / 1000));
    throw new ApiError('rate_limited', `Too many failed sign-in attempts; try again in about ${Math.ceil(retryAfterSeconds / 60)} min`, { retryAfterSeconds });
  }

  failed(address: string): void {
    const now = this.#now();
    this.#all.push(now);
    const own = this.#byAddress.get(address) ?? [];
    own.push(now);
    this.#byAddress.set(address, own);
    // Bounded: addresses that have gone quiet are dropped as the table grows.
    if (this.#byAddress.size > 4096) {
      for (const [key, times] of this.#byAddress) if (this.#recent(times, now).length === 0) this.#byAddress.delete(key);
    }
  }

  /** A successful sign-in clears the address: the person evidently knows the secret. */
  succeeded(address: string): void {
    this.#byAddress.delete(address);
  }
}
