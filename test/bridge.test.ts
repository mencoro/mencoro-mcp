import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { RATE_LIMITED_ERROR_CODE, startBridge } from '../src/bridge.ts';
import type { RateLimitClock } from '../src/rate-limit.ts';
import { StdioPair, startFakeUpstream, waitFor } from './helpers.ts';

const initialize = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-host', version: '1.0.0' },
  },
};

/**
 * A clock whose waits last until the test releases them, or until their signal
 * aborts them, so a test can act while a request is waiting out a 429.
 */
const heldClock = (): RateLimitClock & { readonly started: Promise<void>; release(): void } => {
  const pending: (() => void)[] = [];
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  return {
    started,
    now: () => Date.now(),
    random: () => 0.5,
    sleep: async (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        pending.push(resolve);
        markStarted();
      }),
    release: () => {
      for (const resolve of pending.splice(0)) {
        resolve();
      }
    },
  };
};

describe('startBridge', () => {
  it('forwards the handshake and tool traffic verbatim, with the credential attached', async () => {
    const upstream = await startFakeUpstream({
      tools: [{ name: 'get_query_movers', description: 'Biggest movers.' }],
    });
    const stdio = new StdioPair();

    const bridge = await startBridge({
      url: upstream.url,
      headers: { Authorization: 'Bearer mcp_pat_test' },
      stdin: stdio.toServer,
      stdout: stdio.fromServer,
    });

    after(async () => {
      await bridge.close();
      await upstream.close();
    });

    stdio.send(initialize);

    const handshake = await stdio.next();
    assert.equal(handshake.id, 1);
    assert.equal((handshake.result as { protocolVersion: string }).protocolVersion, '2025-06-18');

    stdio.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    stdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    const tools = await stdio.next();
    assert.equal(tools.id, 2);
    assert.deepEqual(
      (tools.result as { tools: { name: string }[] }).tools.map((tool) => tool.name),
      ['get_query_movers']
    );

    assert.deepEqual(
      upstream.requests.map((request) => request.method),
      ['initialize', 'notifications/initialized', 'tools/list']
    );

    for (const request of upstream.requests) {
      assert.equal(request.authorization, 'Bearer mcp_pat_test');
    }

    // The negotiated revision is read off the handshake the host performed and
    // echoed on every later request, as Streamable HTTP requires.
    const listRequest = upstream.requests.at(-1);
    assert.equal(listRequest?.protocolVersion, '2025-06-18');
    assert.equal(listRequest?.sessionId, 'session-1');
  });

  it('re-establishes an expired upstream session without the host noticing', async () => {
    // Request 1 is the handshake; request 2 (the first tools/list) is answered
    // with 404, the status a Streamable HTTP server returns for an evicted session.
    const upstream = await startFakeUpstream({ failOnRequest: { index: 2, status: 404 } });
    const stdio = new StdioPair();

    const bridge = await startBridge({
      url: upstream.url,
      headers: { Authorization: 'Bearer mcp_pat_test' },
      stdin: stdio.toServer,
      stdout: stdio.fromServer,
    });

    after(async () => {
      await bridge.close();
      await upstream.close();
    });

    stdio.send(initialize);
    assert.equal((await stdio.next()).id, 1);

    stdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    const tools = await stdio.next();

    assert.equal(tools.id, 2);
    assert.ok(Array.isArray((tools.result as { tools: unknown[] }).tools));

    // Two sessions exist because the handshake was replayed, and the host only
    // ever saw one response per request it sent.
    assert.deepEqual(upstream.sessions, ['session-1', 'session-2']);
    assert.deepEqual(
      upstream.requests.map((request) => request.method),
      ['initialize', 'tools/list', 'initialize', 'notifications/initialized', 'tools/list']
    );
  });

  it('retries a rate-limited request, and answers the host with an error once the cap is spent', async () => {
    // Requests 2-5 are answered 429. With three attempts per request, tools/list
    // id 2 spends them all on 2-4; id 3 meets one 429 (5) and succeeds on its retry.
    const upstream = await startFakeUpstream({
      failOnRequest: { index: 2, status: 429, times: 4, headers: { 'retry-after': '0' } },
    });
    const stdio = new StdioPair();

    const bridge = await startBridge({
      url: upstream.url,
      headers: { Authorization: 'Bearer mcp_pat_test' },
      stdin: stdio.toServer,
      stdout: stdio.fromServer,
      rateLimit: { maxAttempts: 3, maxTotalWaitMs: 1_000, baseDelayMs: 1, maxDelayMs: 1 },
    });

    after(async () => {
      await bridge.close();
      await upstream.close();
    });

    stdio.send(initialize);
    assert.equal((await stdio.next()).id, 1);

    stdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    const refused = await stdio.next();
    assert.equal(refused.id, 2);
    assert.equal(refused.error?.code, RATE_LIMITED_ERROR_CODE);
    assert.deepEqual((refused as { error?: { data?: unknown } }).error?.data, { status: 429, retryAfterSeconds: 0 });

    stdio.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });

    const tools = await stdio.next();
    assert.equal(tools.id, 3);
    assert.ok(Array.isArray((tools.result as { tools: unknown[] }).tools));

    assert.deepEqual(
      upstream.requests.map((request) => request.method),
      ['initialize', 'tools/list', 'tools/list', 'tools/list', 'tools/list', 'tools/list']
    );
  });

  it('never sends a request the host cancels while it waits out a 429', async () => {
    // Request 2, the tools/call, is answered 429; its retry would succeed.
    const upstream = await startFakeUpstream({
      failOnRequest: { index: 2, status: 429, headers: { 'retry-after': '10' } },
    });
    const stdio = new StdioPair();
    const clock = heldClock();

    const bridge = await startBridge({
      url: upstream.url,
      headers: { Authorization: 'Bearer mcp_pat_test' },
      stdin: stdio.toServer,
      stdout: stdio.fromServer,
      rateLimitClock: clock,
    });

    after(async () => {
      await bridge.close();
      await upstream.close();
    });

    stdio.send(initialize);
    assert.equal((await stdio.next()).id, 1);

    stdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete_project', arguments: {} } });
    await clock.started;

    stdio.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'timed out' } });
    await waitFor(() => upstream.requests.some((request) => request.method === 'notifications/cancelled'));

    // A wait the cancellation failed to abort would end here and send the call.
    clock.release();

    stdio.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });

    // The host hears nothing for the request it withdrew.
    assert.equal((await stdio.next()).id, 3);
    assert.deepEqual(
      upstream.requests.map((request) => request.method),
      ['initialize', 'tools/call', 'notifications/cancelled', 'tools/list']
    );
  });

  it('answers the host with an error when the session replay is rate limited, and keeps serving', async () => {
    // Request 2 finds the session evicted (404); request 3, the replayed
    // handshake, is answered 429 with a Retry-After past the 30-second budget.
    const upstream = await startFakeUpstream({
      failOnRequest: [
        { index: 2, status: 404 },
        { index: 3, status: 429, headers: { 'retry-after': '120' } },
      ],
    });
    const stdio = new StdioPair();

    const bridge = await startBridge({
      url: upstream.url,
      headers: { Authorization: 'Bearer mcp_pat_test' },
      stdin: stdio.toServer,
      stdout: stdio.fromServer,
    });

    after(async () => {
      await bridge.close();
      await upstream.close();
    });

    stdio.send(initialize);
    assert.equal((await stdio.next()).id, 1);

    stdio.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    const refused = await stdio.next();
    assert.equal(refused.id, 2);
    assert.equal(refused.error?.code, RATE_LIMITED_ERROR_CODE);
    assert.deepEqual((refused as { error?: { data?: unknown } }).error?.data, { status: 429, retryAfterSeconds: 120 });

    stdio.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });

    const tools = await stdio.next();
    assert.equal(tools.id, 3);
    assert.ok(Array.isArray((tools.result as { tools: unknown[] }).tools));

    assert.deepEqual(
      upstream.requests.map((request) => request.method),
      ['initialize', 'tools/list', 'initialize', 'tools/list']
    );
    // The replacement transport still echoes the negotiated revision.
    assert.equal(upstream.requests.at(-1)?.protocolVersion, '2025-06-18');
  });

  it('stops when the host closes stdin', async () => {
    const upstream = await startFakeUpstream();
    const stdio = new StdioPair();

    let closed = false;

    const bridge = await startBridge({
      url: upstream.url,
      headers: {},
      stdin: stdio.toServer,
      stdout: stdio.fromServer,
      onClose: () => {
        closed = true;
      },
    });

    after(async () => {
      await upstream.close();
    });

    await bridge.close();

    assert.equal(closed, true);
  });
});
