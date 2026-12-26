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
