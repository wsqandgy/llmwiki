import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isApiError } from '../src/errors.ts';
import { RateLimiter } from '../src/identity/rate-limit.ts';
import { startTestServer } from './support.ts';

describe('rate limiting', () => {
  it('lets a burst through, then slows a sustained flood, per credential', () => {
    let now = 0;
    const limiter = new RateLimiter(60, () => now);
    for (let request = 0; request < 60; request += 1) limiter.consume('c_one');
    assert.throws(
      () => limiter.consume('c_one'),
      (error: unknown) => isApiError(error, 'rate_limited') && error.details?.['retryAfterSeconds'] === 1,
    );
    // Another credential has its own allowance.
    limiter.consume('c_two');

    // One request's worth of time later, exactly one more request passes.
    now += 1000;
    limiter.consume('c_one');
    assert.throws(() => limiter.consume('c_one'), (error: unknown) => isApiError(error, 'rate_limited'));

    // The allowance never grows beyond one minute's worth.
    now += 3_600_000;
    for (let request = 0; request < 60; request += 1) limiter.consume('c_one');
    assert.throws(() => limiter.consume('c_one'), (error: unknown) => isApiError(error, 'rate_limited'));
  });

  it('can be switched off', () => {
    const limiter = new RateLimiter(0, () => 0);
    for (let request = 0; request < 10_000; request += 1) limiter.consume('c_one');
  });

  it('answers 429 with a retryable error on the public API, and never limits by an invalid token', async () => {
    const server = await startTestServer({ requestsPerMinute: 3 });
    try {
      await server.createSpace('manual');
      const token = (await server.createAgent('codex-a', { space: 'manual', role: 'read' })).token.token;
      const other = (await server.createAgent('claude-b', { space: 'manual', role: 'read' })).token.token;

      for (let request = 0; request < 3; request += 1) {
        assert.equal((await server.api('GET', '/api/v1/spaces', { token })).status, 200);
      }
      const limited = await server.api('GET', '/api/v1/spaces', { token });
      assert.equal(limited.status, 429);
      assert.equal(limited.body.code, 'rate_limited');
      assert.equal(limited.body.retryable, true);
      assert.ok(limited.body.details.retryAfterSeconds >= 1);

      assert.equal((await server.api('GET', '/api/v1/spaces', { token: other })).status, 200);
      // Unauthenticated requests are refused before the limiter and the probes are never limited.
      for (let request = 0; request < 5; request += 1) {
        assert.equal((await server.api('GET', '/api/v1/spaces', { token: 'lwk_' + 'x'.repeat(43) })).status, 401);
        assert.equal((await server.api('GET', '/healthz')).status, 200);
      }
    } finally {
      await server.stop();
    }
  });
});
