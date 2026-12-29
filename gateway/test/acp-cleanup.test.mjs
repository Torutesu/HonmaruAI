import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAcp } from '../acp.mjs';

const toyAgent = `
  import { spawn } from 'node:child_process';
  import { once } from 'node:events';
  import { createInterface } from 'node:readline';

  const mode = process.argv[2];
  setTimeout(() => process.exit(1), 5000).unref();
  if (mode === 'ignore') process.on('SIGTERM', () => {});
  if (mode === 'descendant') {
    const child = spawn(process.execPath, ['-e', \`
      process.on('SIGTERM', () => {});
      setTimeout(() => process.exit(), 5000);
      process.send('ready', () => process.disconnect());
    \`], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    await once(child, 'message');
    child.unref();
  }

  const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') send(id, { protocolVersion: 1 });
    if (method === 'session/new') send(id, { sessionId: String(process.pid) });
    if (method === 'session/prompt') send(id, { stopReason: 'end_turn' });
  }
`;

for (const [mode, description, needsKill] of [
  ['normal', 'skips escalation after the group exits', false],
  ['ignore', 'escalates when the adapter ignores SIGTERM', true],
  ['descendant', 'escalates when only a descendant survives', true],
]) {
  test(`POSIX ACP cleanup ${description}`, { skip: process.platform === 'win32' }, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'honmaru-acp-cleanup-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const script = join(cwd, 'toy-agent.mjs');
    await writeFile(script, toyAgent);

    const osKill = process.kill;
    const signals = t.mock.method(process, 'kill', (pid, signal) => osKill(pid, signal));
    const result = await runAcp({ agentKey: 'toy', prompt: 'Toy prompt' }, {
      acpAgents: { toy: { command: process.execPath, args: [script, mode], cwd } },
      timeoutMs: 10000,
    });

    assert.equal(result.status, 'succeeded');
    const group = -Number(JSON.parse(result.stdout).sessionId);
    assert.ok(group < -1);
    const shutdown = signals.mock.calls
      .filter(({ arguments: [pid, signal] }) => pid === group && signal !== 0)
      .map(({ arguments: [, signal] }) => signal);
    assert.deepEqual(shutdown, needsKill ? ['SIGTERM', 'SIGKILL'] : ['SIGTERM']);
    if (!needsKill) {
      assert.throws(() => osKill(group, 0), { code: 'ESRCH' });
    }
  });
}
