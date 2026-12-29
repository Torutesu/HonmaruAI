import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAcp, configuredAcpAgentIds, validateAcpAgents } from '../acp.mjs';
import { processOne } from '../client.mjs';

let directory;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = null;
});

test('ACP v1 keeps host capabilities disabled, reuses agent-owned auth, and preserves context blocks', async () => {
  directory = await mkdtemp(join(tmpdir(), 'honmaru-acp-'));
  const agentFile = join(directory, 'agent.mjs');
  await writeFile(agentFile, `
    import readline from 'node:readline';
    const input = readline.createInterface({ input: process.stdin });
    const write = message => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10));
    let capabilities = null, sessionParams = null, authenticateCalled = false;
    for await (const line of input) {
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        capabilities = message.params.clientCapabilities;
        write({jsonrpc:'2.0',id:message.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[{id:'local-sign-in',type:'agent'}]}});
      }
      if (message.method === 'authenticate') {
        authenticateCalled = true;
        write({jsonrpc:'2.0',id:message.id,result:{}});
      }
      if (message.method === 'session/new') {
        sessionParams = message.params;
        write({jsonrpc:'2.0',id:message.id,result:{sessionId:'fixture-session'}});
      }
      if (message.method === 'session/prompt') {
        const observed = {capabilities,sessionParams,prompt:message.params.prompt,authenticateCalled};
        write({jsonrpc:'2.0',method:'session/update',params:{sessionId:message.params.sessionId,update:{sessionUpdate:'tool_call',toolCallId:'call-1',title:'Run checks',rawInput:{secret:'do not forward'}}}});
        write({jsonrpc:'2.0',method:'session/update',params:{sessionId:message.params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private reasoning must not leave the Mac'}}}});
        write({jsonrpc:'2.0',method:'session/update',params:{sessionId:message.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(observed)}}}});
        write({jsonrpc:'2.0',id:message.id,result:{stopReason:'end_turn'}});
      }
    }
  `);
  const acpAgents = { fixture: { command: process.execPath, args: [agentFile], cwd: directory } };
  assert.deepEqual(configuredAcpAgentIds(acpAgents), ['fixture']);
  const progress=[];
  const result = await runAcp({ acp: true, agentKey: 'fixture', prompt: 'Say hello', context: ['Earlier note', 'Last reply'] }, { acpAgents, timeoutMs: 5000, onProgress: update=>progress.push(update) });
  assert.equal(result.status, 'succeeded');
  const output = JSON.parse(result.stdout);
  const observed = JSON.parse(output.text);
  assert.equal(output.sessionId, 'fixture-session');
  assert.deepEqual(observed.capabilities, { fs: false, terminal: false });
  assert.deepEqual(observed.sessionParams, { cwd: directory, mcpServers: [] });
  assert.deepEqual(observed.prompt, [
    { type: 'text', text: 'Earlier conversation:\nEarlier note\nLast reply' },
    { type: 'text', text: 'Say hello' },
  ]);
  assert.equal(observed.authenticateCalled, false);
  assert.deepEqual(progress,[{kind:'tool',title:'Run checks',status:'in_progress'},{kind:'thinking',title:'Thinking'},{kind:'reply',title:'Preparing a reply'}]);
  assert.ok(!JSON.stringify(progress).includes('private reasoning'));
  assert.ok(!JSON.stringify(progress).includes('do not forward'));
});

async function progressAgent(updates, { outcome = { result: { stopReason: 'end_turn' } }, lateUpdates = [], delayMs = 0, watchInput = false } = {}) {
  directory ||= await mkdtemp(join(tmpdir(), 'honmaru-acp-progress-'));
  const agentFile = join(directory, 'agent.cjs');
  await writeFile(agentFile, `
    const input = require('node:readline').createInterface({ input: process.stdin });
    const send = (...messages) => process.stdout.write(messages.map(message =>
      JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n').join(''));
    const notification = update => ({ method: 'session/update', params: { sessionId: 'fixture', update } });
    if (${watchInput}) input.on('close', () => require('node:fs').writeFileSync('closed', 'yes'));
    input.on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
      if (method === 'session/new') send({ id, result: { sessionId: 'fixture' } });
      if (method === 'session/prompt') send(
        ...${JSON.stringify(updates)}.map(notification),
        { id, ...${JSON.stringify(outcome)} },
        ...${JSON.stringify(delayMs ? [] : lateUpdates)}.map(notification),
      );
      if (method === 'session/prompt' && ${delayMs}) setTimeout(
        () => send(...${JSON.stringify(lateUpdates)}.map(notification)), ${delayMs},
      );
    });
  `);
  return { fixture: { command: process.execPath, args: [agentFile], cwd: directory } };
}

test('ACP closes input promptly after a complete response', async () => {
  const acpAgents = await progressAgent([
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
  ], { watchInput: true });
  const result = await runAcp({ agentKey: 'fixture', prompt: 'Run checks' }, { acpAgents, timeoutMs: 5000 });
  assert.equal(JSON.parse(result.stdout).text, 'done');
  assert.equal(await readFile(join(directory, 'closed'), 'utf8'), 'yes');
});

test('ACP accepts the first reply chunk after the prompt response', async () => {
  const acpAgents = await progressAgent([], {
    delayMs: 30, lateUpdates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } }],
  });
  const result = await runAcp({ agentKey: 'fixture', prompt: 'Run checks' }, { acpAgents, timeoutMs: 5000 });
  assert.equal(JSON.parse(result.stdout).text, 'late');
});

for (const [delayMs, uploadMs] of [[475, 600], [30, 0], [30, 2000], [275, 420], [275, 0]]) {
  test(`ACP includes a separate trailing read at ${delayMs}ms with ${uploadMs}ms progress`, async t => {
    const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const acpAgents = await progressAgent([chunk('first')], {
      delayMs, lateUpdates: [chunk(' last')],
    });
    let uploadSignal, completed = false;
    const start = performance.now();
    const result = await runAcp({ agentKey: 'fixture', prompt: 'Run checks' }, {
      acpAgents, timeoutMs: 5000,
      onProgress: async (_, { signal }) => {
        uploadSignal = signal;
        if (uploadMs) {
          await sleep(uploadMs, undefined, { signal });
          completed = true;
        }
      },
    });
    const elapsed = performance.now() - start;
    t.diagnostic('turn duration ' + Math.round(elapsed) + 'ms');
    assert.equal(JSON.parse(result.stdout).text, 'first last');
    assert.ok(uploadSignal.aborted);
    if (uploadMs === 2000) assert.equal(completed, false);
  });
}

test('ACP coalesces a slow mixed progress burst and sends the newest summaries before returning the reply', async () => {
  const thought = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } };
  const updates = [thought];
  for (let i = 0; i < 8; i++) {
    updates.push(
      { sessionUpdate: 'plan', entries: [{ description: 'Check ' + i, status: 'in_progress', details: 'private plan details' }] },
      { sessionUpdate: 'tool_call', toolCallId: 'call-' + i, title: 'Read ' + i, rawInput: { path: 'private input' } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'call-' + i, title: 'Read ' + i, status: 'completed', rawOutput: 'private output' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(i) } },
      thought,
    );
  }
  updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' done' } });
  const delivered = [];
  let attempts = 0;
  let activeUploads = 0;
  let maxActiveUploads = 0;
  const acpAgents = await progressAgent(updates, {
    lateUpdates: [
      { sessionUpdate: 'tool_call', title: 'Late tool' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' late text' } },
    ],
  });
  const result = await runAcp({ agentKey: 'fixture', prompt: 'Run checks' }, {
    acpAgents,
    timeoutMs: 5000,
    onProgress: async progress => {
      const attempt = ++attempts;
      maxActiveUploads = Math.max(maxActiveUploads, ++activeUploads);
      await sleep(30);
      activeUploads--;
      if (attempt === 1) throw new Error('Synthetic dropped upload');
      delivered.push(progress);
    },
  });
  assert.equal(JSON.parse(result.stdout).text, '01234567 done late text');
  assert.equal(attempts, 4);
  assert.equal(maxActiveUploads, 1);
  assert.deepEqual(delivered, [
    { kind: 'plan', title: 'Working through a plan', steps: [{ title: 'Check 7', status: 'in_progress' }] },
    { kind: 'tool', title: 'Read 7', status: 'completed' },
    { kind: 'reply', title: 'Preparing a reply' },
  ]);
  assert.equal(result.status, 'succeeded');
});

test('ACP aborts stalled progress uploads on a failed or provider-cancelled prompt', async () => {
  const updates = [
    { sessionUpdate: 'agent_thought_chunk' },
    { sessionUpdate: 'tool_call', title: 'Read files' },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial' } },
  ];
  for (const outcome of [{ error: { code: -32000, message: 'Synthetic failure' } }, { result: { stopReason: 'cancelled' } }]) {
    const acpAgents = await progressAgent(updates, { outcome });
    const events = [];
    let result;
    await processOne(async (path, payload, { signal } = {}) => {
      if (path === 'claim') return { job: {
        id: 'fixture', lease: 'synthetic', timeoutMs: 5000,
        payload: { acp: true, agentKey: 'fixture', prompt: 'Run checks' },
      } };
      if (path === 'jobs/fixture/progress') {
        events.push(payload.progress.kind);
        try {
          await sleep(1000, undefined, { signal });
          events.push('upload completed');
        } catch (error) {
          events.push('upload aborted');
          throw error;
        }
      }
      if (path === 'jobs/fixture/finish') {
        events.push('finish');
        result = payload;
      }
      return {};
    }, { acpAgents });
    assert.deepEqual(events, ['thinking', 'upload aborted', 'finish']);
    assert.equal(result.status, 'failed');
    if (outcome.result) {
      assert.equal(JSON.parse(result.stdout).text, 'Partial');
    } else {
      assert.equal(result.stdout, '');
    }
  }
});

test('ACP only reports signed-out when session creation returns auth_required', async () => {
  const { execPath } = await import('node:process');
  const script = `const r=require('node:readline').createInterface({input:process.stdin}),s=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')s({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[{id:'sign-in',type:'terminal'}]}});else if(m.method==='session/new')s({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required'}});else if(m.method==='session/prompt')process.exit(9)});`;
  const result = await runAcp({ acp: true, agentKey: 'fixture', prompt: 'Review this repository' }, {
    timeoutMs: 5000,
    acpAgents: { fixture: { command: execPath, args: ['-e', script], cwd: process.cwd() } },
  });
  assert.deepEqual(result, {
    status: 'failed', stdout: '', stderr: 'This ACP agent needs an interactive sign-in on its computer.',
    exitCode: 1, fallbackReason: 'signed_out',
  });
});

test('ACP retries only pre-prompt runtime failures and returns a bounded fallback reason', async () => {
  directory = await mkdtemp(join(tmpdir(), 'honmaru-acp-retry-'));
  const marker = join(directory, 'attempts');
  const script = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.exit(1);`;
  const result = await runAcp({ acp: true, agentKey: 'fixture', prompt: 'Review this repository' }, {
    timeoutMs: 10000,
    acpAgents: { fixture: { command: process.execPath, args: ['-e', script], cwd: directory } },
  });
  assert.equal(result.fallbackReason, 'runtime_unavailable');
  assert.equal((await readFile(marker, 'utf8')).length, 3);
});

test('ACP recognizes provider quota and rate limit variants before prompt but refuses permission errors', async () => {
  const { execPath } = await import('node:process');
  const fixture = message => `const r=require('node:readline').createInterface({input:process.stdin}),s=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')s({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});else if(m.method==='session/new')s({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:${JSON.stringify(message)}}});});`;
  const acpAgents = { fixture: { command: execPath, args: ['-e', fixture('Usage limit reached for this provider')], cwd: process.cwd() } };
  for (const message of [
    'Usage limit reached for this provider',
    'insufficient_quota: You exceeded your current quota',
    'Too many requests. Please try again later.',
    '429 RESOURCE_EXHAUSTED',
    'Monthly spending limit has been reached',
    'No credits remaining for this plan',
    'Payment required to continue using this model',
  ]) {
    acpAgents.fixture.args = ['-e', fixture(message)];
    const limited = await runAcp({ acp: true, agentKey: 'fixture', prompt: 'Summarize this repository' }, { acpAgents, timeoutMs: 5000 });
    assert.equal(limited.fallbackReason, 'provider_limited', message);
  }
  for (const message of [
    'Permission denied for this workspace',
    'Unauthorized',
    'Not permitted by organization policy',
    'Access was denied',
    'Workspace budget exceeded',
    'Organization policy denied fallback after a rate limit',
  ]) {
    acpAgents.fixture.args = ['-e', fixture(message)];
    await assert.rejects(runAcp({ acp: true, agentKey: 'fixture', prompt: 'Summarize this repository' }, { acpAgents, timeoutMs: 5000 }));
  }
});

test('ACP does not retry or fall back when an explicit provider error arrives after prompt submission', async () => {
  const { execPath } = await import('node:process');
  directory = await mkdtemp(join(tmpdir(), 'honmaru-acp-after-prompt-'));
  const marker = join(directory, 'prompts');
  const script = `const fs=require('node:fs'),r=require('node:readline').createInterface({input:process.stdin}),s=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')s({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});else if(m.method==='session/new')s({jsonrpc:'2.0',id:m.id,result:{sessionId:'active'}});else if(m.method==='session/prompt'){fs.appendFileSync(${JSON.stringify(marker)},'x');s({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Usage limit reached'}})}});`;
  const result = runAcp({ acp: true, agentKey: 'fixture', prompt: 'Summarize this repository' }, {
    acpAgents: { fixture: { command: execPath, args: ['-e', script], cwd: directory } }, timeoutMs: 5000,
  });
  await assert.rejects(result, /ACP request failed/);
  assert.equal((await readFile(marker, 'utf8')).length, 1, 'a submitted local prompt must never be replayed');
});

test('ACP does not offer Workspace fallback after session activity before prompt submission', async () => {
  const { execPath } = await import('node:process');
  const script = `const r=require('node:readline').createInterface({input:process.stdin}),s=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')s({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});else if(m.method==='session/new'){s({jsonrpc:'2.0',method:'session/update',params:{sessionId:'active',update:{sessionUpdate:'tool_call',toolCallId:'local-1',title:'Local setup'}}});s({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required'}})}else if(m.method==='session/prompt')process.exit(9)});`;
  await assert.rejects(runAcp({ acp: true, agentKey: 'fixture', prompt: 'Review this repository' }, {
    timeoutMs: 5000,
    acpAgents: { fixture: { command: execPath, args: ['-e', script], cwd: process.cwd() } },
  }), /ACP request failed/);
});

test('ACP terminal auth advertisement alone does not block an already authenticated session', async () => {
  const { execPath } = await import('node:process');
  const script = `const r=require('node:readline').createInterface({input:process.stdin}),s=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')s({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[{id:'sign-in',type:'terminal'}]}});else if(m.method==='session/new')s({jsonrpc:'2.0',id:m.id,result:{sessionId:'active'}});else if(m.method==='session/prompt')s({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})});`;
  const result = await runAcp({ acp: true, agentKey: 'fixture', prompt: 'Review this repository' }, {
    timeoutMs: 5000,
    acpAgents: { fixture: { command: execPath, args: ['-e', script], cwd: process.cwd() } },
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.fallbackReason, undefined);
});

test('ACP Workspace tools use the short-lived local MCP relay only when explicitly enabled', async () => {
  directory = await mkdtemp(join(tmpdir(), 'honmaru-acp-mcp-'));
  const agentFile = join(directory, 'agent.mjs');
  await writeFile(agentFile, `
    import { spawn } from 'node:child_process';
    import readline from 'node:readline';
    const input = readline.createInterface({ input: process.stdin });
    const write = message => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10));
    let bridge, bridgeBuffer = '', nextId = 1;
    const pending = new Map();
    const bridgeRequest = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, {resolve, reject});
      bridge.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params}) + String.fromCharCode(10));
    });
    for await (const line of input) {
      const message = JSON.parse(line);
      if (message.method === 'initialize') write({jsonrpc:'2.0',id:message.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
      if (message.method === 'session/new') {
        const server = message.params.mcpServers[0];
        const serverEnv = Object.fromEntries((server?.env || []).map(({name,value}) => [name,value]));
        if (!server || !serverEnv.HONMARU_ACP_MCP_URL.startsWith('http://127.0.0.1:') || !serverEnv.HONMARU_ACP_MCP_TOKEN) throw new Error('invalid MCP bridge config');
        bridge = spawn(server.command, server.args, {env:{...process.env,...serverEnv},stdio:['pipe','pipe','ignore']});
        bridge.stdout.setEncoding('utf8');
        bridge.stdout.on('data', chunk => {
          bridgeBuffer += chunk;
          for (;;) { const end=bridgeBuffer.indexOf(String.fromCharCode(10)); if(end<0)break; const item=JSON.parse(bridgeBuffer.slice(0,end)); bridgeBuffer=bridgeBuffer.slice(end+1); const waiter=pending.get(item.id); if(waiter){pending.delete(item.id); item.error?waiter.reject(new Error(item.error.message)):waiter.resolve(item.result);} }
        });
        const init = await bridgeRequest('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
        bridge.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}) + String.fromCharCode(10));
        const listed = await bridgeRequest('tools/list');
        const called = await bridgeRequest('tools/call',{name:'read_app',arguments:{appId:'synthetic-app'}});
        const browser = await bridgeRequest('tools/call',{name:'browser.navigate',arguments:{url:'https://example.com'}});
        write({jsonrpc:'2.0',id:message.id,result:{sessionId:'fixture-session'}});
        globalThis.observed={servers:message.params.mcpServers,init,listed,called,browser};
      }
      if (message.method === 'session/prompt') {
        write({jsonrpc:'2.0',method:'session/update',params:{sessionId:message.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(globalThis.observed)}}}});
        write({jsonrpc:'2.0',id:message.id,result:{stopReason:'end_turn'}});
        bridge?.kill('SIGTERM');
      }
    }
  `);
  const acpAgents = { fixture: { command: process.execPath, args: [agentFile], cwd: directory } };
  const calls = [];
  const browserCalls=[];
  const result = await runAcp({ acp: true, agentKey: 'fixture', prompt: 'Summarize the app', workspaceTools: true, browserTools:true }, {
    acpAgents,
    timeoutMs: 7000,
    mcpCall: async (method, params) => {
      calls.push({method,params});
      if (method === 'tools/list') return {tools:[{name:'read_app'}]};
      return {content:[{type:'text',text:'synthetic only'}],structuredContent:{app:{id:params.arguments.appId}}};
    },
    browserCall:async (action,{signal}={})=>{assert.ok(signal instanceof AbortSignal);browserCalls.push(action);return {url:action.url,title:'Example Domain',status:200}},
  });
  assert.equal(result.status, 'succeeded');
  const observed=JSON.parse(JSON.parse(result.stdout).text);
  assert.equal(observed.servers.length,1);
  assert.equal(observed.servers[0].name,'honmaru-workspace');
  assert.deepEqual(observed.init.capabilities,{tools:{listChanged:false}});
  assert.equal(observed.listed.tools.length,8);
  assert.equal(observed.listed.tools[0].name,'read_app');
  assert.ok(observed.listed.tools.some(tool=>tool.name==='browser.navigate'));
  assert.deepEqual(observed.called.structuredContent,{app:{id:'synthetic-app'}});
  assert.deepEqual(observed.browser.structuredContent,{url:'https://example.com',title:'Example Domain',status:200});
  assert.deepEqual(calls,[
    {method:'tools/list',params:{}},
    {method:'tools/call',params:{name:'read_app',arguments:{appId:'synthetic-app'}}},
  ]);
  assert.deepEqual(browserCalls,[{type:'navigate',url:'https://example.com'}]);
});

test('ACP cancellation lets the agent settle its turn before terminating the process', async () => {
  directory = await mkdtemp(join(tmpdir(), 'honmaru-acp-cancel-'));
  const readyFile = join(directory, 'ready');
  const eventFile = join(directory, 'events');
  const agentFile = join(directory, 'agent.mjs');
  await writeFile(agentFile, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    const input = readline.createInterface({input:process.stdin});
    const write = message => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10));
    const progress = sessionUpdate => write({jsonrpc:'2.0',method:'session/update',params:{sessionId:'cancel-session',update:{sessionUpdate}}});
    let promptId;
    input.on('line', line => {
      const message = JSON.parse(line);
      if (message.method === 'initialize') write({jsonrpc:'2.0',id:message.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
      else if (message.method === 'session/new') write({jsonrpc:'2.0',id:message.id,result:{sessionId:'cancel-session'}});
      else if (message.method === 'session/prompt') {
        promptId = message.id;
        progress('agent_thought_chunk');
        progress('tool_call');
        fs.writeFileSync(process.env.READY_FILE,'ready');
      }
      else if (message.method === 'session/cancel' || message.method === '$/cancel_request') {
        fs.appendFileSync(process.env.EVENT_FILE, message.method + String.fromCharCode(10));
        if (message.method === 'session/cancel') {
          progress('agent_message_chunk');
          setTimeout(() => write({jsonrpc:'2.0',id:promptId,result:{stopReason:'cancelled'}}),50);
        }
      }
    });
  `);
  const controller = new AbortController();
  const uploads = [];
  const started = Promise.withResolvers();
  const running = runAcp({agentKey:'fixture',prompt:'Wait for cancellation'}, {
    acpAgents:{fixture:{command:process.execPath,args:[agentFile],cwd:directory,env:{READY_FILE:readyFile,EVENT_FILE:eventFile}}},
    signal:controller.signal,
    timeoutMs:10000,
    onProgress: async progress => {
      uploads.push(progress.kind);
      started.resolve();
      await sleep(1000, undefined, { signal: controller.signal });
    },
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try { await readFile(readyFile); break; } catch { await new Promise(resolve => setTimeout(resolve,10)); }
  }
  await assert.doesNotReject(readFile(readyFile), 'ACP prompt should start before cancellation');
  await started.promise;
  controller.abort();
  await assert.rejects(running,/cancelled/i);
  assert.deepEqual(uploads, ['thinking']);
  const events = await readFile(eventFile,'utf8');
  assert.match(events,/session\/cancel/);
  assert.match(events,/\$\/cancel_request/);
});

test('ACP cancellation kills an agent that ignores cancel within the five-second contract', async () => {
  directory = await mkdtemp(join(tmpdir(), 'honmaru-acp-cancel-timeout-'));
  const readyFile = join(directory, 'ready');
  const agentFile = join(directory, 'agent.mjs');
  await writeFile(agentFile, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    const input = readline.createInterface({input:process.stdin});
    const write = message => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10));
    input.on('line', line => {
      const message = JSON.parse(line);
      if (message.method === 'initialize') write({jsonrpc:'2.0',id:message.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
      else if (message.method === 'session/new') write({jsonrpc:'2.0',id:message.id,result:{sessionId:'stuck-session'}});
      else if (message.method === 'session/prompt') { process.on('SIGTERM',()=>{}); fs.writeFileSync(process.env.READY_FILE,String(process.pid)); setInterval(()=>{},1000); }
    });
  `);
  const controller = new AbortController();
  const running = runAcp({agentKey:'fixture',prompt:'Ignore cancellation'}, {
    acpAgents:{fixture:{command:process.execPath,args:[agentFile],cwd:directory,env:{READY_FILE:readyFile}}},
    signal:controller.signal,
    timeoutMs:10000,
  });
  const deadline = Date.now() + 3000;
  let pid;
  while (Date.now() < deadline) {
    try { pid=Number(await readFile(readyFile,'utf8')); if(pid) break; } catch { await new Promise(resolve => setTimeout(resolve,10)); }
  }
  assert.ok(pid, 'ACP prompt should start before cancellation');
  const cancelledAt = Date.now();
  controller.abort();
  await assert.rejects(running,/exited|cancelled/i);
  assert.ok(Date.now()-cancelledAt < 5000, 'unresponsive ACP agent must be terminated within five seconds');
  assert.throws(() => process.kill(pid,0), error => error?.code === 'ESRCH');
});

test('ACP agent launch settings must be local and valid', () => {
  assert.throws(() => validateAcpAgents({ bad: { command: 'node', args: [], cwd: '/tmp' } }), /Unknown local ACP agent/);
  assert.throws(() => validateAcpAgents({ bad: { command: '/usr/bin/node', args: ['x'], cwd: '/tmp', env: { PATH: 1 } } }), /Invalid local ACP agent configuration/);
  assert.throws(() => validateAcpAgents({ bad: { command: '/usr/bin/node', args: [], cwd: '/tmp', permissionPolicy: 'approve-everything' } }), /Invalid local ACP permission policy/);
  assert.throws(() => validateAcpAgents(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`agent-${i}`, { command: '/usr/bin/node', args: [], cwd: '/tmp' }]))), /at most 20/);
});
