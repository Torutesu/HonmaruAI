import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_PROMPT_BYTES = 48 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 48 * 1024;
const ACP_REPLY_QUIET_MS = 550;
const ACP_REPLY_DRAIN_LIMIT_MS = 1500;
const ACP_CANCEL_GRACE_MS = 3000;
const ACP_CANCEL_TERM_MS = 750;
const ACP_PERMISSION_POLICIES = new Set(['default', 'strict']);
const ACP_READ_TOOL_KINDS = new Set(['read', 'search', 'fetch', 'think']);
const BROWSER_TOOLS = Object.freeze([
  {name:'browser.navigate',title:'Open a web page',description:'Open a public HTTP or HTTPS page in this Agent’s persistent isolated browser.',inputSchema:{type:'object',properties:{url:{type:'string',maxLength:2048}},required:['url'],additionalProperties:false}},
  {name:'browser.click',title:'Click the page',description:'Click a visible point in the browser viewport.',inputSchema:{type:'object',properties:{x:{type:'integer',minimum:0,maximum:4096},y:{type:'integer',minimum:0,maximum:4096}},required:['x','y'],additionalProperties:false}},
  {name:'browser.type',title:'Type into the page',description:'Type text into the currently focused browser field.',inputSchema:{type:'object',properties:{text:{type:'string',maxLength:2000}},required:['text'],additionalProperties:false}},
  {name:'browser.press',title:'Press a browser key',description:'Press a supported navigation or editing key.',inputSchema:{type:'object',properties:{key:{type:'string',enum:['Enter','Escape','Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Backspace','Delete','Home','End','PageUp','PageDown']}},required:['key'],additionalProperties:false}},
  {name:'browser.scroll',title:'Scroll the page',description:'Scroll the browser viewport.',inputSchema:{type:'object',properties:{x:{type:'integer',minimum:0,maximum:4096},y:{type:'integer',minimum:0,maximum:4096},deltaX:{type:'integer',minimum:-2000,maximum:2000},deltaY:{type:'integer',minimum:-2000,maximum:2000}},required:['x','y','deltaX','deltaY'],additionalProperties:false}},
  {name:'browser.screenshot',title:'Capture the browser page',description:'Return a screenshot of the current viewport.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'browser.visible_text',title:'Read visible page text',description:'Read visible text from the current page.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
]);

function permissionResponse(options, toolCall, policy) {
  const entries = Array.isArray(options) ? options : [];
  const mayApprove = policy !== 'strict' || ACP_READ_TOOL_KINDS.has(toolCall?.kind);
  const kinds = mayApprove ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of kinds) {
    const option = entries.find(item => item?.kind === kind && typeof item.optionId === 'string' && item.optionId.length > 0 && item.optionId.length <= 256);
    if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  // If the agent did not offer an option consistent with local policy, fail
  // closed instead of selecting a contradictory option.
  return { outcome: { outcome: 'cancelled' } };
}

function agentConfig(acpAgents, key) {
  if (!AGENT_ID.test(String(key || ''))) throw new Error('Unknown local ACP agent.');
  const entry = acpAgents && Object.hasOwn(acpAgents, key) ? acpAgents[key] : null;
  if (!entry || typeof entry !== 'object' || !isAbsolute(entry.command) || !isAbsolute(entry.cwd)) throw new Error('Unknown local ACP agent.');
  if (!Array.isArray(entry.args) || entry.args.length > 40 || entry.args.some(arg => typeof arg !== 'string' || arg.length > 1024)) throw new Error('Invalid local ACP agent configuration.');
  if (entry.env !== undefined && (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env) || Object.entries(entry.env).some(([k, v]) => !/^[A-Z_][A-Z0-9_]{0,63}$/.test(k) || typeof v !== 'string' || v.length > 4096))) throw new Error('Invalid local ACP agent configuration.');
  if (entry.permissionPolicy !== undefined && !ACP_PERMISSION_POLICIES.has(entry.permissionPolicy)) throw new Error('Invalid local ACP permission policy.');
  return entry;
}

function safeEnvironment(overrides = {}) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, ...(overrides || {}) };
}

function signalAgent(child, signal) {
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch {}
  }
  child.kill(signal);
}

function stopAgent(child, closed) {
  signalAgent(child, 'SIGTERM');
  return new Promise(resolve => {
    const onClose = () => {
      // Reaping the adapter and closing its pipes do not prove its descendants exited.
      try {
        process.kill(-child.pid, 0);
      } catch (error) {
        if (error.code === 'ESRCH') {
          clearTimeout(timer);
          resolve();
        }
      }
    };
    const timer = setTimeout(() => {
      child.off('close', onClose);
      signalAgent(child, 'SIGKILL');
      resolve();
    }, 300);
    if (process.platform === 'win32' || !child.pid) return;
    if (closed) onClose();
    else child.once('close', onClose);
  });
}

class StdioJsonRpc {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.onNotification = () => {};
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.#read(chunk));
    child.on('error', error => this.#fail(error));
    child.on('exit', (code, signal) => this.#fail(new Error(`ACP agent exited (${code ?? signal ?? 'unknown'}).`)));
  }

  #read(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES * 2) return this.#fail(new Error('ACP output is too large.'));
    for (;;) {
      const end = this.buffer.indexOf('\n');
      if (end < 0) return;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) return this.#fail(new Error('ACP output is too large.'));
      let message;
      try { message = JSON.parse(line); } catch { return this.#fail(new Error('ACP agent sent invalid JSON-RPC.')); }
      this.#message(message);
    }
  }

  #message(message) {
    if (message?.jsonrpc !== '2.0') return this.#fail(new Error('ACP agent sent an invalid JSON-RPC message.'));
    if (message.id !== undefined && message.method) {
      // No host file, terminal, or other arbitrary client capability is
      // advertised. Permission responses come from the operator policy saved
      // on this Mac; no prompt or mutable policy is accepted from the Worker.
      if (message.method === 'session/request_permission') {
        const result = permissionResponse(message.params?.options, message.params?.toolCall, this.permissionPolicy || 'default');
        this.onHostRequest?.();
        this.#write({ jsonrpc: '2.0', id: message.id, result });
      } else {
        this.#write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client method is not supported.' } });
      }
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = new Error('ACP request failed.');
        error.code = Number.isInteger(message.error.code) ? message.error.code : null;
        error.protocolMessage = typeof message.error.message === 'string' ? message.error.message.slice(0, 500) : '';
        try { error.protocolData = typeof message.error.data === 'string' ? message.error.data.slice(0, 500) : message.error.data && typeof message.error.data === 'object' ? JSON.stringify(message.error.data).slice(0, 500) : ''; } catch { error.protocolData = ''; }
        pending.reject(error);
      }
      else pending.resolve(message.result || {});
      return;
    }
    if (message.method) this.onNotification(message);
  }

  #write(message) {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('ACP request timed out.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) { this.#write({ jsonrpc: '2.0', method, params }); }

  #fail(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

function chunkText(content) {
  if (!content || typeof content !== 'object') return '';
  if (content.type === 'text') return String(content.text || '');
  if (content.type === 'resource') return String(content.resource?.text || '');
  return '';
}

async function startWorkspaceMcp(mcpCall, browserCall, signal) {
  if (typeof mcpCall !== 'function' && typeof browserCall !== 'function') throw new Error('Workspace MCP relay is unavailable.');
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (request, response) => {
    const disconnected=new AbortController();
    request.once('aborted',()=>disconnected.abort());
    response.once('close',()=>{if(!response.writableEnded)disconnected.abort();});
    const callSignal=signal?AbortSignal.any([signal,disconnected.signal]):disconnected.signal;
    const chunks = [];
    let size = 0;
    try {
      if (request.method !== 'POST' || request.url !== '/mcp') throw Object.assign(new Error('Not found.'), { status: 404 });
      if (request.headers.authorization !== `Bearer ${token}`) throw Object.assign(new Error('Unauthorized.'), { status: 401 });
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 128 * 1024) throw Object.assign(new Error('Request too large.'), { status: 413 });
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!input || !['tools/list', 'tools/call'].includes(input.method)) throw Object.assign(new Error('Unsupported MCP method.'), { status: 400 });
      const params=input.params||{};
      let result;
      if(input.method==='tools/list'){
        const remote=typeof mcpCall==='function'?await mcpCall(input.method,params):{tools:[]};
        result={...remote,tools:[...(Array.isArray(remote?.tools)?remote.tools:[]),...(typeof browserCall==='function'?BROWSER_TOOLS:[])]};
      } else if(input.method==='tools/call' && typeof browserCall==='function' && typeof params.name==='string' && params.name.startsWith('browser.')) {
        const tool=BROWSER_TOOLS.find(item=>item.name===params.name);
        if(!tool)throw Object.assign(new Error('Unknown browser tool.'),{status:400});
        const action={type:tool.name.slice('browser.'.length),...(params.arguments||{})};
        const value=await browserCall(action,{signal:callSignal});
        result={content:[...(value?.text?[{type:'text',text:value.text}]:[]),...(value?.image?[{type:'image',data:value.image,mimeType:'image/jpeg'}]:[])],structuredContent:Object.fromEntries(Object.entries(value||{}).filter(([key])=>key!=='image')),isError:false};
      } else if(typeof mcpCall==='function') result=await mcpCall(input.method,params);
      else throw Object.assign(new Error('Workspace tools are not configured.'),{status:403});
      if(response.destroyed||response.writableEnded)return;
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > 3 * 1024 * 1024) throw Object.assign(new Error('Result too large.'), { status: 413 });
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(body);
    } catch (error) {
      if(response.destroyed||response.writableEnded)return;
      response.writeHead(error.status || 502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: error.status ? error.message : 'Workspace MCP request failed.' }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  return {
    server,
    config: {
      name: 'honmaru-workspace',
      command: process.execPath,
      args: [fileURLToPath(new URL('./acp-mcp-bridge.mjs', import.meta.url))],
      env: [
        { name: 'HONMARU_ACP_MCP_URL', value: `http://127.0.0.1:${address.port}/mcp` },
        { name: 'HONMARU_ACP_MCP_TOKEN', value: token },
      ],
    },
  };
}

/** Run one ACP v1 prompt through a command explicitly configured on this node.
 * The job can select an allowlist key, but can never choose a command, args,
 * cwd, environment, MCP server, filesystem capability, or terminal.
 */
function safePrePromptFallback(error) {
  const details = `${error?.protocolMessage || ''} ${error?.protocolData || ''}`.toLowerCase();
  if (/\bpermission\b|\baccess (?:was )?denied\b|\baccess forbidden\b|\bforbidden\b|\bnot authorized\b|\bnot permitted\b|\bnot allowed\b|\bunauthori[sz]ed\b|\binsufficient (?:scope|permission)\b|\b(?:policy|organization) (?:denied|blocked|forbids?)\b|\bapproval required\b|\bconsent required\b|\bbudget (?:is )?(?:exhausted|exceeded)\b|\bbilling permission\b/.test(details)) return null;
  if (/\b(?:usage|rate|request|token|monthly|daily|spending|plan|billing)[\s_-]*(?:limit|quota|cap|allowance)\b|\b(?:limit|quota|cap|allowance)\b.{0,48}\b(?:reached|exceeded|exhausted|depleted)\b|\b(?:reached|exceeded|exhausted|depleted)\b.{0,48}\b(?:limit|quota|cap|allowance)\b|\binsufficient[\s_-]+quota\b|\btoo many requests\b|\bresource[\s_-]+exhausted\b|\bpayment required\b|\b(?:no|not enough) credits? (?:remaining|left|available)\b|\bcredits? (?:are )?(?:exhausted|depleted|used up)\b/.test(details)) return 'provider_limited';
  return 'runtime_unavailable';
}

async function runAcpOnce(payload, { acpAgents = {}, signal, timeoutMs = 60000, mcpCall, browserCall, onProgress } = {}) {
  const cfg = agentConfig(acpAgents, payload?.agentKey);
  const prompt = String(payload?.prompt || '');
  if (!prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error('Invalid ACP prompt.');
  const child = spawn(cfg.command, cfg.args, {
    cwd: cfg.cwd,
    env: safeEnvironment(cfg.env),
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let childClosed = false;
  child.once('close', () => { childClosed = true; });
  const rpc = new StdioJsonRpc(child);
  rpc.permissionPolicy = cfg.permissionPolicy || 'default';
  const text = [];
  let textBytes = 0;
  let sessionId = null;
  let loadedSession = false;
  let promptRequestId = null;
  let workspaceMcp = null;
  const progressStop = new AbortController();
  let refreshReplyDrain;
  let progressUpload = null;
  let pendingProgress = [];
  let lastProgress = '';
  let promptSent = false;
  let sessionActivity = false;
  let workspaceToolInvoked = false;
  rpc.onHostRequest = () => { sessionActivity = true; };
  let abort;
  let cancelTermTimer = null;
  let cancelKillTimer = null;
  const remaining = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  const startedAt = Date.now();
  const reportProgress = progress => {
    if (progressUpload) {
      pendingProgress.push(progress);
      if (pendingProgress.length > 3) {
        // The Worker stores one snapshot. When uploads fall behind, keep the
        // latest state and the newest tool and plan summaries in event order.
        const latestTool = pendingProgress.findLast(item => item.kind === 'tool');
        const latestPlan = pendingProgress.findLast(item => item.kind === 'plan');
        pendingProgress = pendingProgress.filter(item => item === progress || item === latestTool || item === latestPlan);
      }
      return;
    }
    progressUpload = Promise.resolve().then(async () => {
      let next = progress;
      while (next && !progressStop.signal.aborted) {
        try { await onProgress(next, { signal: progressStop.signal }); } catch {}
        next = pendingProgress.shift();
      }
    }).finally(() => { progressUpload = null; });
  };
  rpc.onNotification = message => {
    if (message.method !== 'session/update' || signal?.aborted) return;
    if (promptSent && sessionId && message.params?.sessionId && message.params.sessionId !== sessionId) return;
    sessionActivity = true;
    const update = message.params?.update;
    if (update?.sessionUpdate === 'agent_message_chunk') {
      const value = chunkText(update.content);
      if (value && textBytes < MAX_TEXT_BYTES) {
        const allowed = Buffer.from(value).subarray(0, MAX_TEXT_BYTES - textBytes).toString('utf8');
        text.push(allowed); textBytes += Buffer.byteLength(allowed);
        refreshReplyDrain?.();
      }
    }
    // Reply chunks arriving just after the prompt response still count, but
    // progress from notifications after the response would be stale.
    if (promptRequestId !== null && !rpc.pending.has(promptRequestId)) return;
    let progress = null;
    if (update?.sessionUpdate === 'agent_message_chunk') progress = { kind: 'reply', title: 'Preparing a reply' };
    else if (update?.sessionUpdate === 'agent_thought_chunk') progress = { kind: 'thinking', title: 'Thinking' };
    else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      const title = String(update.title || update.toolName || update.tool_name || 'Using a tool').replace(/\s+/g, ' ').trim().slice(0, 120);
      const status = ['pending', 'in_progress', 'completed', 'failed'].includes(update.status) ? update.status : 'in_progress';
      progress = { kind: 'tool', title: title || 'Using a tool', status };
    } else if (update?.sessionUpdate === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : Array.isArray(update.plan) ? update.plan : [];
      const steps = entries.slice(0, 8).map(entry => ({
        title: String(entry?.title || entry?.description || '').replace(/\s+/g, ' ').trim().slice(0, 100),
        status: ['pending', 'in_progress', 'completed'].includes(entry?.status) ? entry.status : 'pending',
      })).filter(entry => entry.title);
      progress = { kind: 'plan', title: 'Working through a plan', steps };
    }
    if (progress && typeof onProgress === 'function') {
      const key = JSON.stringify(progress);
      // ACP text streams may emit one notification per token. Only report a
      // changed summary; never send tool arguments, thought text or file data.
      if (key !== lastProgress) {
        lastProgress = key;
        reportProgress(progress);
      }
    }
  };
  abort = () => {
    progressStop.abort();
    if (sessionId) rpc.notify('session/cancel', { sessionId });
    if (promptRequestId !== null) rpc.notify('$/cancel_request', { id: promptRequestId });
    // Give the agent time to settle the ACP turn itself. Kylon's ACP contract
    // allows five seconds for cancellation; use a shorter grace period so
    // process termination and transport cleanup still fit inside that bound.
    cancelTermTimer = setTimeout(() => {
      cancelTermTimer = null;
      signalAgent(child, 'SIGTERM');
      cancelKillTimer = setTimeout(() => {
        cancelKillTimer = null;
        signalAgent(child, 'SIGKILL');
      }, ACP_CANCEL_TERM_MS);
      cancelKillTimer.unref?.();
    }, ACP_CANCEL_GRACE_MS);
    cancelTermTimer.unref?.();
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) throw new Error('ACP run cancelled.');
    const initialized = await rpc.request('initialize', {
      protocolVersion: 1,
      // This gateway does not expose host filesystem or terminal operations
      // to the ACP process. Keep the negotiated capabilities explicit.
      clientCapabilities: { fs: false, terminal: false },
      clientInfo: { name: 'HonmaruAI', title: 'HonmaruAI local gateway', version: '1.0.0' },
    }, Math.min(15000, remaining()));
    if (initialized.protocolVersion !== 1) throw new Error('ACP protocol version is not supported.');
    // ACP agents own their sign-in and credentials. An advertised terminal
    // auth method describes how a user can sign in; it does not mean the Agent
    // is currently signed out. Only the protocol's auth_required response from
    // session/new is a safe signal: no session turn or local prompt has begun.
    if (payload.workspaceTools === true || payload.browserTools === true) workspaceMcp = await startWorkspaceMcp(
      payload.workspaceTools===true && typeof mcpCall === 'function' ? (...args) => { workspaceToolInvoked = true; return mcpCall(...args); } : null,
      payload.browserTools===true && typeof browserCall === 'function' ? (...args) => { workspaceToolInvoked = true; return browserCall(...args); } : null,
      signal,
    );
    const sessionParams = { cwd: cfg.cwd, mcpServers: workspaceMcp ? [workspaceMcp.config] : [] };
    if (payload.sessionId && initialized.agentCapabilities?.loadSession) {
      try {
        await rpc.request('session/load', { ...sessionParams, sessionId: payload.sessionId }, Math.min(15000, remaining()));
        sessionId = payload.sessionId;
        loadedSession = true;
        text.length = 0;
        textBytes = 0;
      } catch {
        // A removed or expired session gets a clean ACP session; callers also
        // send the visible conversation context when available.
      }
    }
    if (!sessionId) {
      let created;
      try {
        created = await rpc.request('session/new', sessionParams, Math.min(15000, remaining()));
      } catch (error) {
        const fallbackReason = safePrePromptFallback(error);
        if (error?.code === -32000 && fallbackReason && fallbackReason !== 'provider_limited' && !sessionActivity && !workspaceToolInvoked) return { status: 'failed', stdout: '', stderr: 'This ACP agent needs an interactive sign-in on its computer.', exitCode: 1, fallbackReason: 'signed_out' };
        throw error;
      }
      if (typeof created.sessionId !== 'string' || !created.sessionId) throw new Error('ACP agent did not create a session.');
      sessionId = created.sessionId;
    }
    if (signal?.aborted) throw new Error('ACP run cancelled.');
    const requestId = rpc.nextId;
    promptRequestId = requestId;
    const prior = !loadedSession && Array.isArray(payload.context) ? payload.context.map(line => String(line || '').slice(0, 4000)).filter(Boolean).slice(-30).join('\n') : '';
    const promptBlocks = [];
    if (prior) promptBlocks.push({ type: 'text', text: `Earlier conversation:\n${prior}` });
    promptBlocks.push({ type: 'text', text: prompt });
    promptSent = true;
    const result = await rpc.request('session/prompt', { sessionId, prompt: promptBlocks }, remaining());
    // This adapter handles one turn. Closing stdin lets a finished adapter
    // exit immediately and one with buffered text flush it before stdout EOF.
    // Only reply text from this session can extend the drain.
    if (result.stopReason !== 'cancelled' && !signal?.aborted && !child.stdout.readableEnded) {
      const drain = new Promise(resolve => {
        const done = () => {
          clearTimeout(quiet);
          clearTimeout(limit);
          refreshReplyDrain = undefined;
          child.stdout.off('end', done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const limit = setTimeout(done, Math.min(ACP_REPLY_DRAIN_LIMIT_MS, remaining()));
        const quiet = setTimeout(done, ACP_REPLY_QUIET_MS);
        refreshReplyDrain = () => quiet.refresh();
        child.stdout.once('end', done);
        signal?.addEventListener('abort', done, { once: true });
        // With no reply yet, keep the channel open for the first chunk.
        if (textBytes) child.stdin.end();
      });
      // Give a coalesced burst a short concurrent opportunity to flush.
      // A stalled transport never holds the result until its network timeout.
      if (pendingProgress.length && progressUpload) {
        let timer;
        const budget = new Promise(resolve => {
          timer = setTimeout(resolve, Math.min(200, remaining()));
        });
        await Promise.race([progressUpload, budget]);
        clearTimeout(timer);
      }
      await drain;
    }
    if (signal?.aborted) throw new Error('ACP run cancelled.');
    const answer = text.join('').trim();
    return { status: result.stopReason === 'cancelled' ? 'failed' : 'succeeded', stdout: JSON.stringify({ text: answer, sessionId, stopReason: result.stopReason || null }), stderr: '', exitCode: 0 };
  } catch (error) {
    if (promptSent || sessionActivity || workspaceToolInvoked || signal?.aborted) throw error;
    const fallbackReason = safePrePromptFallback(error);
    if (!fallbackReason) throw error;
    return {
      status: 'failed', stdout: '',
      stderr: fallbackReason === 'signed_out' ? 'This ACP agent needs an interactive sign-in on its computer.' : 'The local ACP provider could not start this task.',
      exitCode: 1, fallbackReason,
    };
  } finally {
    rpc.onNotification = () => {};
    // Finish even if an optional progress callback ignores cancellation.
    progressStop.abort();
    pendingProgress.length = 0;
    clearTimeout(cancelTermTimer);
    clearTimeout(cancelKillTimer);
    if (workspaceMcp) {
      workspaceMcp.server.closeAllConnections?.();
      await new Promise(resolve => workspaceMcp.server.close(() => resolve()));
    }
    signal?.removeEventListener('abort', abort);
    promptRequestId = null;
    await stopAgent(child, childClosed);
  }
}

/** Retry only failures before an ACP prompt is sent; no user task can have run yet. */
export async function runAcp(payload, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs) : 60000;
  const deadline = Date.now() + timeoutMs;
  let result;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (options.signal?.aborted) throw new Error('ACP run cancelled.');
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 1) break;
    result = await runAcpOnce(payload, { ...options, timeoutMs: remainingMs });
    if (result.fallbackReason !== 'runtime_unavailable' || attempt === 2 || deadline - Date.now() <= 1000) return result;
  }
  return result || { status: 'failed', stdout: '', stderr: 'The local ACP provider could not start this task.', exitCode: 1, fallbackReason: 'runtime_unavailable' };
}

export function configuredAcpAgentIds(acpAgents) {
  if (!acpAgents || typeof acpAgents !== 'object' || Array.isArray(acpAgents)) return [];
  return Object.keys(acpAgents).filter(key => {
    try { agentConfig(acpAgents,key); return true; } catch { return false; }
  });
}

export function validateAcpAgents(acpAgents) {
  if (acpAgents === undefined || acpAgents === null) return [];
  if (!acpAgents || typeof acpAgents !== 'object' || Array.isArray(acpAgents) || Object.keys(acpAgents).length > 20) throw new Error('ACP agent configuration must be an object with at most 20 entries.');
  for (const key of Object.keys(acpAgents)) agentConfig(acpAgents,key);
  return Object.keys(acpAgents).sort();
}
