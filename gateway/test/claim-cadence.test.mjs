import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { serve } from '../client.mjs';

const job = { id: 'job', lease: 'lease', payload: { nativeBrowserAction: true } };

function clock(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const advance = async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  return { advance, now: () => now };
}

test('a confirmed finish lets the next job start promptly while a backlog stays paced', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const events = [];
  const pending = serve(async path => {
    events.push([path, now()]);
    return path === 'claim' ? { job } : {};
  }, { signal: stop.signal, enableRemoteMcpEgress: false });

  await advance(0);
  assert.deepEqual(events, [
    ['claim', 0], ['jobs/job/finish', 0],
    ['claim', 0], ['jobs/job/finish', 0],
  ]);
  await advance(4999);
  assert.equal(events.length, 4);
  await advance(1);
  await advance(5000);
  assert.deepEqual(events.slice(4), [
    ['claim', 5000], ['jobs/job/finish', 5000],
    ['claim', 10000], ['jobs/job/finish', 10000],
  ]);
  stop.abort();
  await pending;
});

test('empty claims, throttling, lost claims, and a refused finish keep the retry interval', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const claims = [], errors = [];
  const pending = serve(async path => {
    if (path !== 'claim') throw Object.assign(new Error('finish refused'), { status: 409 });
    claims.push(now());
    if (claims.length === 2) throw Object.assign(new Error('throttled'), { status: 429 });
    if (claims.length === 3) throw new TypeError('claim response lost');
    return { job: claims.length === 4 ? job : null };
  }, { signal: stop.signal, enableRemoteMcpEgress: false, onError: error => errors.push(error) });

  await advance(0);
  for (let count = 1; count <= 4; count++) {
    await advance(4999);
    assert.equal(claims.length, count);
    await advance(1);
  }
  assert.deepEqual(claims, [0, 5000, 10000, 15000, 20000]);
  assert.deepEqual(errors, [429, 'network', 409]);
  stop.abort();
  await pending;
});

test('document work keeps its turn and shutdown prevents another claim after a slow finish', async t => {
  const { advance } = clock(t);
  const stop = new AbortController();
  const finish = Promise.withResolvers();
  t.after(() => { stop.abort(); finish.resolve(); });
  const paths = [];
  const pending = serve(async path => {
    paths.push(path);
    if (path === 'claim') return { job };
    await finish.promise;
    return {};
  }, {
    signal: stop.signal,
    enableRemoteMcpEgress: false,
    document: { image: 'configured' },
    documentRun: async () => {
      paths.push('document');
      stop.abort();
      return true;
    },
  });

  await advance(0);
  await advance(6000);
  assert.deepEqual(paths, ['claim', 'jobs/job/finish']);
  finish.resolve();
  await advance(0);
  assert.deepEqual(paths, ['claim', 'jobs/job/finish', 'document']);
  await pending;
});

test('a document throttle keeps the retry interval even when the execution fallback finishes', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  const documentResponse = Promise.withResolvers();
  t.after(() => { stop.abort(); documentResponse.resolve(); });
  const claims = [], errors = [];
  const pending = serve(async path => {
    if (path !== 'claim') return {};
    claims.push(now());
    return { job: claims.length < 3 ? job : null };
  }, {
    signal: stop.signal,
    enableRemoteMcpEgress: false,
    document: { image: 'configured' },
    documentRun: async () => {
      await documentResponse.promise;
      throw Object.assign(new Error('throttled'), { status: 429 });
    },
    onError: error => errors.push(error),
  });

  await advance(0);
  assert.deepEqual(claims, [0]);
  await advance(6000);
  documentResponse.resolve();
  await advance(0);
  assert.deepEqual(claims, [0, 6000]);
  assert.deepEqual(errors, [429]);
  await advance(4999);
  assert.deepEqual(claims, [0, 6000]);
  await advance(1);
  assert.deepEqual(claims, [0, 6000, 11000]);
  stop.abort();
  await pending;
});

test('once returns after one finished job without starting the background poller', async () => {
  const paths = [];
  await serve(async path => {
    paths.push(path);
    return path === 'claim' ? { job } : {};
  }, { once: true });
  assert.deepEqual(paths, ['claim', 'jobs/job/finish']);
});

test('four-second ACP jobs share the edge window with default Remote MCP polls', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const requests = [], delivered = [], errors = [];
  let claims = 0, runs = 0, polls = 0;
  const serving = serve(async (path, body) => {
    requests.push(now());
    while (requests[0] <= now() - 300000) requests.shift();
    if (requests.length > 600) throw Object.assign(Error('quota'), { status: 429 });
    if (path === 'remote-mcp/claim') polls++;
    if (path === 'claim') return { job: { id: ++claims, lease: 'lease', payload: { acp: true } } };
    if (path.endsWith('/finish')) delivered.push(body.stdout);
    return {};
  }, {
    signal: stop.signal, onError: error => errors.push(error),
    runAcpAgent: async (_, { onProgress }) => {
      const id = ++runs;
      for (let i = 0; i < 6; i++) await onProgress({ title: String(i) });
      await new Promise(resolve => setTimeout(resolve, 4000));
      return { status: 'succeeded', stdout: String(id) };
    },
  });
  await advance(0);
  for (let i = 0; i < 610; i++) await advance(1000);
  stop.abort();
  await advance(4000);
  await serving;
  t.diagnostic(JSON.stringify({ polls, claims, runs, delivered: delivered.length, errors: errors.length }));
  assert.deepEqual(errors, []);
  assert.ok(polls >= 200 && claims >= 80);
  assert.equal(runs, claims);
  assert.deepEqual(delivered, Array.from({ length: runs }, (_, i) => String(i + 1)));
});

test('a 429 beyond the usual retry minute resends the same result before lease expiry', async t => {
  const { advance, now } = clock(t);
  let runs = 0, attempts = 0;
  const errors = [];
  const pending = serve(async path => {
    if (path === 'claim') return { job };
    attempts++;
    if (now() < 70000) throw Object.assign(Error('quota'), { status: 429 });
    return {};
  }, { once: true, beforeClaim: () => runs++, onError: error => errors.push(error) });
  await advance(0);
  for (const delay of [1, 2, 4, 8, 15, 15, 15, 5, 5]) await advance(delay * 1000);
  await pending;
  assert.deepEqual(errors, []);
  assert.equal(runs, 1);
  assert.equal(attempts, 10);
});

for (const shared of [true, false, 'busy']) {
  test(shared === 'busy' ? 'two busy nodes preserve Remote MCP capacity' : shared ? 'two nodes sharing an IP deliver all 50 results' : 'tool traffic leaves room for Remote MCP claims throughout the window', async t => {
    const { advance, now } = clock(t);
    const stop = new AbortController();
    t.after(() => stop.abort());
    const windows = new Map(), runs = [], delivered = [], polls = [];
    let claimed = 0;
    const start = active => serve(async (path, body) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      const window = Math.floor(now() / 300000);
      windows.set(window, (windows.get(window) || 0) + 1);
      if (windows.get(window) > 600) throw Object.assign(Error('shared quota'), { status: 429 });
      if (!active) return {};
      if (path === 'remote-mcp/claim') polls.push(now());
      if (path === 'claim' && (!shared || claimed < (shared === 'busy' ? 100 : 50))) {
        const id = ++claimed;
        return { job: { id, lease: 'lease', payload: { id, acp: true, workspaceTools: true } } };
      }
      if (path.endsWith('/finish')) delivered.push(body.stdout);
      return {};
    }, {
      signal: stop.signal,
      runAcpAgent: async ({ id }, { onProgress, mcpCall }) => {
        runs.push(String(id));
        for (let i = 0; i < 2; i++) await onProgress({ title: String(i) }).catch(() => {});
        if (!shared) for (let i = 0; i < 2; i++) await mcpCall('tools/list', {}).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, shared ? 3900 : 3800));
        return { status: 'succeeded', stdout: String(id) };
      },
    });
    const serving = [start(true)];
    await advance(0);
    while (now() < (shared ? 540000 : 315000)) {
      await advance(50);
      if (shared && now() === 5000) serving.push(start(shared === 'busy'));
    }
    stop.abort();
    for (let i = 0; i < 120; i++) await advance(50);
    await Promise.all(serving);
    if (shared) assert.equal(runs.length, shared === 'busy' ? 100 : 50);
    else {
      assert.ok(runs.length >= 35, "keep baseline two-tool throughput");
      assert.ok(polls.some(at => at >= 260000 && at < 290000));
    }
    assert.deepEqual(delivered.sort(), runs.sort());
    assert.equal(new Set(runs).size, runs.length);
    assert.ok(Math.max(...windows.values()) <= 600);
  });
}

test('active Remote MCP exchanges stay fast after an idle poll', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const finished = [];
  const serving = serve(async path => {
    if (path === 'remote-mcp/claim' && now() > 0 && finished.length < 12) {
      return { job: { id: finished.length, lease: 'lease', request: {} } };
    }
    if (path.endsWith('/finish')) finished.push(now());
    return {};
  }, { signal: stop.signal, requestRemote: async () => ({ status: 200, body: '{}' }) });
  await advance(0);
  for (let i = 0; i < 100; i++) await advance(250);
  stop.abort();
  await serving;
  assert.equal(finished.length, 12);
  assert.ok(finished[2] <= 3750);
});

test('idle Remote MCP stays within initialization deadline and sustained calls fit quota', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  let count = 0, finished = 0, firstClaim;
  const serving = serve(async path => {
    if (now() < 300000) count++;
    await new Promise(resolve => setTimeout(resolve, 50));
    if (path === 'remote-mcp/claim' && finished < 240 && now() >= 1150 + Math.floor(finished / 3) * 3750) {
      firstClaim ??= now();
      return { job: { id: finished, lease: 'lease', request: {} } };
    }
    if (path.endsWith('/finish')) finished++;
    return {};
  }, { signal: stop.signal, requestRemote: async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return { status: 200, body: '{}' };
  } });
  await advance(0);
  while (now() < 310000) await advance(50);
  stop.abort();
  for (let i = 0; i < 10; i++) await advance(50);
  await serving;
  assert.ok(firstClaim - 1150 < 1750, String(firstClaim));
  assert.equal(finished, 240);
  assert.ok(count <= 600, String(count));
});

test('64 reads in one job cannot postpone the next claim beyond the normal interval', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const claims = [];
  const serving = serve(async path => {
    if (path !== 'claim') return {};
    claims.push(now());
    if (claims.length === 2) stop.abort();
    return { job: claims.length === 1 ? { id: 1, lease: 'lease', payload: { acp: true, workspaceTools: true } } : null };
  }, {
    signal: stop.signal,
    runAcpAgent: async (_, { mcpCall }) => {
      for (let i = 0; i < 64; i++) await mcpCall('tools/list', {});
      return { status: 'succeeded', stdout: 'done' };
    },
  });
  await advance(0);
  await advance(5000);
  stop.abort();
  await serving;
  assert.equal(claims.length, 2);
});

test('idle MCP claim cadence accounts for transport latency', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const polls = [];
  const serving = serve(async path => {
    if (path === 'remote-mcp/claim') {
      await new Promise(resolve => setTimeout(resolve, 200));
      polls.push(now());
    }
    return {};
  }, { signal: stop.signal });
  await advance(0);
  for (let i = 0; i < 800; i++) await advance(50);
  stop.abort();
  await advance(200);
  await serving;
  assert.ok(polls.length > 25);
  assert.ok(polls.slice(1).every((at, i) => at - polls[i] <= 1350));
});

test('idle rounds never accumulate a delay for a later burst', async t => {
  const { advance, now } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const starts = [];
  const serving = serve(async path => {
    if (path !== 'claim' || now() < 60000) return {};
    starts.push(now());
    if (starts.length === 2) stop.abort();
    return { job };
  }, { signal: stop.signal });
  await advance(0);
  for (let i = 0; i < 12; i++) await advance(5000);
  stop.abort();
  await serving;
  assert.deepEqual(starts, [60000, 60000]);
});

test('each consecutive job can publish thinking and reply progress', async t => {
  const { advance } = clock(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const updates = [];
  let claims = 0;
  const serving = serve(async (path, body) => {
    if (path === 'claim') return { job: { id: ++claims, lease: 'lease', payload: { acp: true } } };
    if (path.endsWith('/progress')) updates.push([path, body.progress.kind]);
    if (path === 'jobs/2/finish') stop.abort();
    return {};
  }, {
    signal: stop.signal,
    runAcpAgent: async (_, { onProgress }) => {
      await onProgress({ kind: 'thinking' });
      await onProgress({ kind: 'reply' });
      return { status: 'succeeded', stdout: 'done' };
    },
  });
  await advance(0);
  stop.abort();
  await serving;
  assert.deepEqual(updates, [1, 2].flatMap(id => ['thinking', 'reply'].map(kind => ['jobs/' + id + '/progress', kind])));
});

for (const [reads, latency, queuedAt] of [[16, 200, 5000], [64, 50, 6200], [64, 200, 15000]]) {
  test('13s MCP initialization after ' + reads + ' workflow reads at ' + latency + 'ms latency', async t => {
    const { advance, now } = clock(t);
    const stop = new AbortController();
    t.after(() => stop.abort());
    let claimed = false, started = false, finishedAt, completedReads = 0;
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const serving = serve(async path => {
      await delay(latency);
      if (path === 'claim' && !claimed) {
        claimed = true;
        return { job: { id: 1, lease: 'lease', workflow: true, payload: { workflowProgram: true } } };
      }
      if (path.endsWith('/state')) completedReads++;
      if (path === 'remote-mcp/claim' && now() > queuedAt && !started) {
        started = true;
        return { job: { id: 2, lease: 'lease', request: {} } };
      }
      if (path === 'remote-mcp/jobs/2/finish') finishedAt = now();
      return {};
    }, {
      signal: stop.signal,
      runWorkflow: async (_, { stateOperation, signal }) => {
        for (let i = 0; i < reads; i++) await stateOperation('state.get', {}, { signal });
        return { status: 'succeeded', stdout: 'ok' };
      },
      requestRemote: async () => {
        await delay(13000);
        return { status: 200, body: '{}' };
      },
    });
    await advance(0);
    while (now() < queuedAt + 21000) await advance(10);
    stop.abort();
    await advance(latency);
    await serving;
    assert.equal(completedReads, reads);
    assert.ok(finishedAt - queuedAt <= 14750, String(finishedAt - queuedAt));
  });
}
