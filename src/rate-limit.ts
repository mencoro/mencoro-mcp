import { setTimeout as delay } from 'node:timers/promises';

import type { Middleware } from '@modelcontextprotocol/client';

/** How long and how often one upstream HTTP request is retried while the server answers 429. */
export interface RateLimitPolicy {
  /** Sends of one request, the first included. */
  readonly maxAttempts: number;
  /** Most time spent waiting between those sends, Retry-After included. */
  readonly maxTotalWaitMs: number;
  /** First backoff delay when a 429 carries no usable Retry-After; it doubles on every retry. */
  readonly baseDelayMs: number;
  /** Ceiling of one backoff delay, before jitter. */
  readonly maxDelayMs: number;
}

/**
 * The limits the README documents (The bridge, Rate limits). The total wait
 * stays well under the MCP SDK's default 60-second request timeout, so a host
 * receives this bridge's error rather than timing out on its own.
 */
export const RATE_LIMIT_POLICY: RateLimitPolicy = {
  maxAttempts: 5,
  maxTotalWaitMs: 30_000,
  baseDelayMs: 1_000,
  maxDelayMs: 4_000,
};

/** Injectable for tests. */
export interface RateLimitClock {
  now(): number;
  /** A number in [0, 1). */
  random(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const systemClock: RateLimitClock = {
  now: () => Date.now(),
  random: () => Math.random(),
  sleep: async (ms, signal) => {
    await delay(ms, undefined, signal === undefined ? {} : { signal });
  },
};

/** The upstream still answered 429 when the policy ran out. */
export class RateLimitedError extends Error {
  public readonly attempts: number;

  public readonly waitedMs: number;

  /** What the last 429 asked for, when it carried a usable Retry-After. */
  public readonly retryAfterMs: number | undefined;

  public constructor(attempts: number, waitedMs: number, retryAfterMs: number | undefined) {
    const wait = retryAfterMs === undefined ? '' : `; the server asks to wait ${Math.ceil(retryAfterMs / 1_000)}s more`;

    super(
      `the Mencoro API is rate limiting this client (HTTP 429): gave up after ${attempts} ` +
        `attempt${attempts === 1 ? '' : 's'} and ${Math.round(waitedMs / 1_000)}s of waiting${wait}`
    );

    this.name = 'RateLimitedError';
    this.attempts = attempts;
    this.waitedMs = waitedMs;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Retry-After as delta-seconds or an HTTP-date (RFC 9110, section 10.2.3), in milliseconds from `now`. */
export const parseRetryAfter = (value: string | null, now: number): number | undefined => {
  if (value === null) {
    return undefined;
  }

  const trimmed = value.trim();

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1_000;
  }

  // Every HTTP-date form opens with the day name. Checking for it keeps
  // Date.parse, which reads "-1" or "1.5" as dates, from accepting junk.
  const date = /^[A-Za-z]{3}/.test(trimmed) ? Date.parse(trimmed) : Number.NaN;

  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
};

/** Capped exponential backoff with equal jitter: half the step is fixed, half random. */
const backoffDelay = (policy: RateLimitPolicy, retry: number, random: number): number => {
  const step = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));

  return Math.round(step / 2 + (random * step) / 2);
};

/**
 * Fetch middleware for the Streamable HTTP transport: a 429 is retried after
 * the server's Retry-After, or after a jittered backoff when it gives none,
 * until the policy's attempts or total wait run out; then the call fails with
 * {@link RateLimitedError}. Any other response, and any DELETE, passes
 * through untouched. An abort of the request's signal ends a wait at once.
 *
 * Retrying any request, tool calls that change data included, is safe because
 * the hosted server answers 429 only before the MCP handler runs: its per-IP
 * authentication throttle and its public-endpoint throttle reject on the
 * request event, or in place of the 401 for a rejected credential. The refused
 * request therefore had no effect. The transport sends each body as a string,
 * which can be sent again; a body that cannot is never retried.
 */
export const withRateLimitRetry =
  (policy: RateLimitPolicy = RATE_LIMIT_POLICY, clock: RateLimitClock = systemClock): Middleware =>
  (next) =>
  async (url, init) => {
    // The session DELETE at shutdown is best effort: waiting out a 429 would
    // only hold the process open.
    if (init?.method === 'DELETE') {
      return next(url, init);
    }

    const resendable = init?.body === undefined || init.body === null || typeof init.body === 'string';
    let waitedMs = 0;

    for (let attempt = 1; ; attempt += 1) {
      const response = await next(url, init);

      if (response.status !== 429) {
        return response;
      }

      // Not awaited: cancelling only releases the connection, and the promise of a
      // teed body settles only once every branch is cancelled.
      void response.body?.cancel().catch(() => undefined);

      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), clock.now());
      const delayMs = retryAfterMs ?? backoffDelay(policy, attempt, clock.random());

      if (!resendable || attempt >= policy.maxAttempts || waitedMs + delayMs > policy.maxTotalWaitMs) {
        throw new RateLimitedError(attempt, waitedMs, retryAfterMs);
      }

      await clock.sleep(delayMs, init?.signal ?? undefined);
      waitedMs += delayMs;
    }
  };
