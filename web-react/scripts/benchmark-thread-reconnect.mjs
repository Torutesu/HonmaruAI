// Node 26. Run from the repo root with a base ref, e.g.
// pnpm exec node web-react/scripts/benchmark-thread-reconnect.mjs origin/main
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const cachePath = 'web-react/src/utils/threadMessageCache.ts';
const source = new URL(`../../${cachePath}`, import.meta.url);
const baseline = new URL(source);
baseline.search = 'before';
const before = execFileSync('git', ['show', `${process.argv[2] || 'origin/main'}:${cachePath}`]);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL && new URL(context.parentURL).pathname.endsWith('.ts')) {
      return next(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    return url === baseline.href ? { format: 'module-typescript', source: before, shortCircuit: true } : next(url, context);
  },
});

const channel = 'b:synthetic';
const row = (id, parentId = 'root') => ({ id: String(id), parentId, channel, body: 'Fixture text '.repeat(40), createdAt: new Date(id * 1000).toISOString() });
const parent = { ...row(0, null), id: 'root' };

async function measure(Cache, loaded, missed, rtt, interruption) {
  let history = Array.from({ length: loaded + 200 }, (_, i) => row(i + 1));
  const page = (before) => {
    const end = before ? history.findIndex(reply => reply.id === before) : history.length;
    assert(end >= 0);
    const replies = history.slice(Math.max(0, end - 50), end);
    return { status: 200, data: { parent, replies, more: end > 50, nextCursor: end > 50 ? replies[0].id : null } };
  };
  const cache = new Cache();
  await cache.load(channel, parent.id, async () => page());
  for (let i = 50; i < loaded; i += 50) await cache.loadOlder(channel, parent.id, async cursor => page(cursor));
  const deleted = history[201].id;
  const edited = history[202].id;
  history[202] = { ...history[202], body: 'Offline edit' };
  history.splice(201, 1);
  history.push(...Array.from({ length: missed + 1 }, (_, i) => row(loaded + 201 + i)));

  let interrupted = false;
  let reads = 0;
  const server = createServer(async (req, res) => {
    reads++;
    await delay(rtt / 2);
    const cursor = new URL(req.url, 'http://127.0.0.1').searchParams.get('before');
    const body = JSON.stringify(page(cursor).data);
    await delay(rtt / 2);
    if (interruption && cursor && !interrupted) {
      interrupted = true;
      if (interruption === 'deny') {
        res.writeHead(403, { 'content-type': 'application/json' }).end('null');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(body.slice(0, 200), () => res.destroy());
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const fetchPage = async cursor => {
    const url = new URL(`http://127.0.0.1:${server.address().port}/thread`);
    if (cursor) url.searchParams.set('before', cursor);
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return { status: response.status, data: await response.json() };
  };
  try {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    let visibleMs;
    let retryVisibleMs;
    const reload = () => {
      cache.invalidate();
      return cache.load(channel, parent.id, fetchPage, true, replies => {
        assert.equal(replies.at(-1).id, history.at(-1).id);
        visibleMs ??= elapsed();
        if (interrupted) retryVisibleMs ??= elapsed();
      });
    };
    let result = await reload();
    if (interruption === 'deny') {
      assert.equal(result, 'denied');
      assert.equal(cache.get(channel, parent.id), undefined);
      return { loaded, missed, rtt, interruption, reads, visibleMs: visibleMs ?? null, deniedMs: elapsed() };
    }
    if (interruption === 'drop') {
      assert.equal(result, null);
      assert.equal(cache.fresh(channel, parent.id), false);
      await delay(300);
      result = await reload();
    }
    const completeMs = elapsed();
    assert.equal(result.replies.at(-1).id, history.at(-1).id);
    assert.equal(result.replies.find(reply => reply.id === edited).body, 'Offline edit');
    assert(!result.replies.some(reply => reply.id === deleted));
    return { loaded, missed, rtt, interruption, reads, visibleMs: visibleMs ?? completeMs, completeMs, ...(interrupted ? { retryVisibleMs: retryVisibleMs ?? completeMs } : {}) };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

// Isolate paging time from WebSocket reconnect, Worker execution and painting.
const variants = [['before', baseline], ['after', source]];
for (const args of [[50, 1, 250, null], [500, 1, 250, null], [1000, 101, 250, null], [500, 1, 650, null], [500, 1, 250, 'drop'], [500, 1, 250, 'deny']]) {
  for (const [version, url] of variants) {
    const { ThreadMessageCache } = await import(url.href);
    console.log(JSON.stringify({ version, ...await measure(ThreadMessageCache, ...args) }));
  }
}
