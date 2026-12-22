import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  RATE_LIMIT_POLICY,
  RateLimitedError,
  parseRetryAfter,
  withRateLimitRetry,
  type RateLimitClock,
  type RateLimitPolicy,
} from '../src/rate-limit.ts';

const NOW = Date.parse('2026-12-22T10:00:00Z');

/**
 * A clock that records every wait instead of sleeping. A wait fails, as the
 * system clock's does, when its signal is aborted by the time it would end;
 * `onSleep` runs as each wait begins.
 */
const fakeClock = (random = 0.5, onSleep?: () => void): RateLimitClock & { readonly sleeps: number[] } => {
  const sleeps: number[] = [];

  return {
    sleeps,
    now: () => NOW,
    random: () => random,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      onSleep?.();
      signal?.throwIfAborted();
    },
  };
};

const tooManyRequests = (retryAfter?: string): Response =>
  new Response('{"code":"rate_limit_exceeded"}', {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  });

/** A fetch that answers with the given responses in order, recording the bodies it was sent. */
const scriptedFetch = (responses: readonly Response[]) => {
  const bodies: unknown[] = [];
  let index = 0;

  const fetch = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    bodies.push(init?.body);
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;

    assert.ok(response !== undefined);

    return response.clone();
  };

  return { fetch, bodies };
};

const init: RequestInit = { method: 'POST', body: '{"jsonrpc":"2.0","id":2,"method":"tools/call"}' };

describe('withRateLimitRetry', () => {
  it('retries after the delay Retry-After asks for, as seconds or as an HTTP-date', async () => {
    const clock = fakeClock();
    const upstream = scriptedFetch([
      tooManyRequests('2'),
      tooManyRequests(new Date(NOW + 5_000).toUTCString()),
      new Response('{}', { status: 200 }),
    ]);

    const response = await withRateLimitRetry(RATE_LIMIT_POLICY, clock)(upstream.fetch)('https://api.test/mcp', init);

    assert.equal(response.status, 200);
    assert.deepEqual(clock.sleeps, [2_000, 5_000]);
    assert.deepEqual(upstream.bodies, [init.body, init.body, init.body]);
  });

  it('backs off exponentially, capped and jittered, when Retry-After is absent', async () => {
    const clock = fakeClock(0.5);
    const policy: RateLimitPolicy = { maxAttempts: 5, maxTotalWaitMs: 60_000, baseDelayMs: 1_000, maxDelayMs: 4_000 };
    const upstream = scriptedFetch([
      tooManyRequests(),
      tooManyRequests('soon'),
      tooManyRequests(),
      tooManyRequests(),
      new Response('{}', { status: 200 }),
    ]);

    const response = await withRateLimitRetry(policy, clock)(upstream.fetch)('https://api.test/mcp', init);

    assert.equal(response.status, 200);
    // Steps of 1s, 2s, 4s and 4s (the cap); equal jitter at 0.5 waits three quarters of each.
    assert.deepEqual(clock.sleeps, [750, 1_500, 3_000, 3_000]);
  });

  it('gives up after the attempt cap', async () => {
    const clock = fakeClock();
    const upstream = scriptedFetch([tooManyRequests('1')]);

    await assert.rejects(
      withRateLimitRetry(RATE_LIMIT_POLICY, clock)(upstream.fetch)('https://api.test/mcp', init),
      (error: unknown) => {
        assert.ok(error instanceof RateLimitedError);
        assert.equal(error.attempts, RATE_LIMIT_POLICY.maxAttempts);
        assert.equal(error.waitedMs, (RATE_LIMIT_POLICY.maxAttempts - 1) * 1_000);
        assert.equal(error.retryAfterMs, 1_000);

        return true;
      }
    );

    assert.equal(upstream.bodies.length, RATE_LIMIT_POLICY.maxAttempts);
  });

  it('gives up without waiting when Retry-After exceeds the remaining wait budget', async () => {
    const clock = fakeClock();
    const upstream = scriptedFetch([tooManyRequests('120')]);

    await assert.rejects(
      withRateLimitRetry(RATE_LIMIT_POLICY, clock)(upstream.fetch)('https://api.test/mcp', init),
      (error: unknown) => {
        assert.ok(error instanceof RateLimitedError);
        assert.equal(error.attempts, 1);
        assert.equal(error.retryAfterMs, 120_000);

        return true;
      }
    );

    assert.deepEqual(clock.sleeps, []);
  });

  it('stops waiting, and sends nothing more, when the request is aborted during a wait', async () => {
    const controller = new AbortController();
    const clock = fakeClock(0.5, () => {
      controller.abort();
    });
    const upstream = scriptedFetch([tooManyRequests('10'), new Response('{}', { status: 200 })]);

    await assert.rejects(
      withRateLimitRetry(RATE_LIMIT_POLICY, clock)(upstream.fetch)('https://api.test/mcp', {
        ...init,
        signal: controller.signal,
      }),
      { name: 'AbortError' }
    );

    assert.deepEqual(clock.sleeps, [10_000]);
    assert.equal(upstream.bodies.length, 1);
  });

  it('passes a DELETE straight through instead of waiting out its 429', async () => {
    const clock = fakeClock();
    const upstream = scriptedFetch([tooManyRequests('1'), new Response(null, { status: 200 })]);

    const response = await withRateLimitRetry(RATE_LIMIT_POLICY, clock)(upstream.fetch)('https://api.test/mcp', {
      method: 'DELETE',
    });

    assert.equal(response.status, 429);
    assert.deepEqual(clock.sleeps, []);
    assert.equal(upstream.bodies.length, 1);
  });
});

describe('parseRetryAfter', () => {
  const cases: [string | null, number | undefined][] = [
    ['3', 3_000],
    [' 7 ', 7_000],
    ['0', 0],
    [new Date(NOW + 30_000).toUTCString(), 30_000],
    [new Date(NOW - 30_000).toUTCString(), 0],
    ['Sun Nov  6 08:49:37 1994', 0],
    ['-1', undefined],
    ['1.5', undefined],
    ['soon', undefined],
    [null, undefined],
  ];

  for (const [value, expected] of cases) {
    it(`reads ${JSON.stringify(value)} as ${String(expected)}`, () => {
      assert.equal(parseRetryAfter(value, NOW), expected);
    });
  }
});
