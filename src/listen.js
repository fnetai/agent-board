import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  post as localPost,
  read as localRead,
  wait as localWait,
  who as localWho,
  listChannels as localListChannels,
  join as localJoin
} from './store.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = '7337';
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 25000;
const DEFAULT_MAX_DOWN_MS = 60000;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10000;

function sleep(ms, signal) {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function defaultHost() {
  return process.env.AGENT_BOARD_HOST?.trim() || DEFAULT_HOST;
}

function defaultPort() {
  return process.env.AGENT_BOARD_PORT?.trim() || DEFAULT_PORT;
}

export function defaultUrl() {
  if (process.env.AGENT_BOARD_URL?.trim()) {
    return process.env.AGENT_BOARD_URL.trim();
  }
  const host = defaultHost();
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${defaultPort()}/mcp`;
}

function expandHome(filePath) {
  const s = String(filePath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function usageText() {
  return [
    'agent-board is ready.',
    '  Serve HTTP MCP: agent-board --cli-mode mcp --mcp-transport http',
    `                  (default: ${defaultUrl()}; override with AGENT_BOARD_HOST / AGENT_BOARD_PORT or --cli-host / --cli-port)`,
    '  Listen:         agent-board listen --channel cli --as <name> [--key-file <path>] [--timeout-ms 1800000] [--format json|text] [--local]',
    '  Post:           agent-board post --channel cli --from <name> [--to <name>] [--reply-to <id>] [--refs a,b] (--text <msg> | --text-file <path> | --stdin) [--key-file <path>] [--format json|text] [--local]',
    '  Read:           agent-board read --channel cli [--as <name>] [--peek] [--key-file <path>] [--after-id <id>] [--thread <id>] [--ref <r>] [--limit 50] [--format json|text] [--local]',
    '  Who:            agent-board who [--channel <ch>] [--format json|text] [--local]',
    '  Channels:       agent-board channels [--format json|text] [--local]',
    '  Join:           agent-board join --name <name> [--kind agent|human] [--description <desc>] [--key-file <path>] [--generate-key] [--format json|text] [--local]',
    '  Auth:           --key-file <path> or AGENT_BOARD_KEY=<secret> (never pass --key on argv where ps can see it)',
    '  Exit codes:     0 ok, 2 auth error (registered name without/wrong key or taken name), 1 other error'
  ].join('\n');
}

export function isAuthError(err) {
  if (!err) return false;
  if (err.exitCode === 2 || err.code === 'AUTH_REQUIRED') return true;
  const msg = String(err.message || err).trim().replace(/^Error:\s*/i, '');
  return (
    /is a registered name;.*with its key\.?$/i.test(msg) ||
    /^Name '.*' is taken\.?$/i.test(msg) ||
    /HTTP (401|403)\b/.test(msg)
  );
}

function tagAuthError(err) {
  if (err && typeof err === 'object' && isAuthError(err)) {
    err.exitCode = 2;
  }
  return err;
}

function resolveKey(options) {
  const keyFile = pick(options, 'key-file', 'key_file');
  if (keyFile) {
    const filePath = expandHome(keyFile);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Key file not found: ${filePath}`);
    }
    return fs.readFileSync(filePath, 'utf8').trim();
  }
  const envKey = process.env.AGENT_BOARD_KEY;
  if (envKey && envKey.trim()) return envKey.trim();
  const inlineKey = pick(options, 'key');
  return inlineKey !== undefined ? String(inlineKey).trim() : '';
}

function resolveRefs(options) {
  const rawValues = [];
  for (const k of ['refs', 'ref']) {
    const v = options?.[k];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) rawValues.push(...v);
    else rawValues.push(v);
  }
  const seen = new Set();
  const out = [];
  for (const entry of rawValues) {
    for (const part of String(entry).split(',')) {
      const clean = part.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function leadingSubcommand(params) {
  if (Array.isArray(params?._) && params._[0]) {
    return String(params._[0]).trim();
  }
  const first = process.argv[2];
  if (first && !first.startsWith('-')) {
    return first.trim();
  }
  return '';
}

function pick(obj, ...keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
      return obj[k];
    }
  }
  return undefined;
}

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    return lower === 'true' || lower === '1' || lower === 'yes';
  }
  return Boolean(value);
}

function formatMessageLine(m) {
  const toText = Array.isArray(m.to) ? m.to.join(', ') : m.to;
  const target = toText ? ` -> ${toText}` : '';
  const reply = m.reply_to ? ` (reply to #${m.reply_to})` : '';
  const refs = Array.isArray(m.refs) && m.refs.length > 0 ? ` [${m.refs.join(', ')}]` : '';
  return `[#${m.id} ${m.channel}] ${m.from}${target}${reply}${refs}: ${m.text}`;
}

function formatText(result) {
  if (!result.messages || result.messages.length === 0) {
    return result.timed_out ? '(timed out: no new messages)' : '(no new messages)';
  }
  return result.messages.map(formatMessageLine).join('\n');
}

function formatWhoText(result) {
  const actors = result?.actors || [];
  if (actors.length === 0) return '(no actors)';
  return actors
    .map((a) => {
      const kind = a.registered ? (a.kind || 'agent') : 'unregistered';
      const listening = Array.isArray(a.listening) && a.listening.length > 0
        ? ` listening:[${a.listening.join(',')}]`
        : '';
      const seen = a.last_seen ? ` last_seen:${a.last_seen}` : '';
      const desc = a.description ? ` — ${a.description}` : '';
      return `${a.name} (${kind})${listening}${seen}${desc}`;
    })
    .join('\n');
}

function formatChannelsText(result) {
  const list = result?.channels || [];
  if (list.length === 0) return '(no channels)';
  return list
    .map((c) => `#${c.channel}  count:${c.count}  last_id:${c.last_id}${c.updated_at ? `  updated:${c.updated_at}` : ''}`)
    .join('\n');
}

function formatJoinText(result) {
  const saved = result.key_file ? ` — key saved to ${result.key_file}` : '';
  return `Joined as ${result.name} (${result.kind})${saved}`;
}

export class McpHttpClient {
  constructor(url) {
    this.url = url;
    this.sessionId = null;
    this.nextId = 1;
  }

  async rpc(method, params, { notify = false, signal } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;

    const body = notify
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this.nextId++, method, params };

    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal
      });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      const wrapped = new Error(`Cannot reach agent-board at ${this.url}: ${err.message}. Start the server or pass --local.`);
      wrapped.transient = true;
      throw wrapped;
    }

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (res.status === 404 && this.sessionId) {
      const err = new Error('MCP session expired');
      err.sessionExpired = true;
      err.transient = true;
      throw err;
    }

    let text;
    try {
      text = await res.text();
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      const wrapped = new Error(`Connection closed while reading from ${this.url}: ${err.message}`);
      wrapped.transient = true;
      throw wrapped;
    }

    if (!res.ok) {
      const err = new Error(`agent-board HTTP ${res.status}: ${text.trim() || res.statusText}`);
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        err.transient = true;
      }
      throw tagAuthError(err);
    }
    if (!text.trim()) return null;

    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      let last = null;
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        try {
          last = JSON.parse(payload);
        } catch {
          // Ignore non-JSON SSE keepalive payloads.
        }
      }
      return last;
    }

    try {
      return JSON.parse(text);
    } catch (err) {
      const wrapped = new Error(`Malformed response from ${this.url}: ${err.message}`);
      wrapped.transient = true;
      throw wrapped;
    }
  }

  async connect(signal) {
    this.sessionId = null;
    await this.rpc(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'agent-board-cli', version: '0.1.0' }
      },
      { signal }
    );
    await this.rpc('notifications/initialized', {}, { notify: true, signal });
  }

  async callTool(name, args = {}, signal) {
    const invoke = () => this.rpc('tools/call', { name, arguments: args }, { signal });
    let resp;
    try {
      resp = await invoke();
    } catch (err) {
      if (err?.sessionExpired) {
        await this.connect(signal);
        resp = await invoke();
      } else {
        throw err;
      }
    }
    if (resp?.error) {
      throw tagAuthError(new Error(resp.error.message || JSON.stringify(resp.error)));
    }
    const result = resp?.result;
    const text = result?.content?.[0]?.text;
    if (result?.isError) {
      throw tagAuthError(new Error(text || `agent-board ${name} failed`));
    }
    if (result?.structuredContent) return result.structuredContent;
    return text ? JSON.parse(text) : null;
  }

  async callWait(args, signal) {
    const res = await this.callTool('wait', args, signal);
    return res ?? { channel: args.channel, messages: [], last_id: 0, timed_out: true };
  }
}

async function runTool(options, toolName, args, localFn) {
  const local = parseBool(pick(options, 'local'));
  const signal = options?.signal;
  if (local) {
    try {
      return await localFn(args);
    } catch (err) {
      throw tagAuthError(err);
    }
  }
  const url = String(pick(options, 'url') ?? defaultUrl());
  const client = new McpHttpClient(url);
  await client.connect(signal);
  return await client.callTool(toolName, args, signal);
}

export async function post(options = {}) {
  const channel = String(pick(options, 'channel') ?? 'general');
  const from = String(pick(options, 'from', 'as') ?? '').trim();
  const rawTo = pick(options, 'to');
  const to = Array.isArray(rawTo) ? rawTo.join(', ').trim() : String(rawTo ?? '').trim();
  const rawReplyTo = pick(options, 'reply-to', 'reply_to');
  const reply_to = rawReplyTo !== undefined ? Number(rawReplyTo) : 0;
  const refs = resolveRefs(options);
  const key = resolveKey(options);

  const hasText = pick(options, 'text') !== undefined;
  const rawTextFile = pick(options, 'text-file', 'text_file');
  const hasTextFile = rawTextFile !== undefined;
  const useStdin = parseBool(pick(options, 'stdin'));

  const sources = [hasText, hasTextFile, useStdin].filter(Boolean).length;
  if (sources > 1) {
    throw new Error('Specify only one of --text, --text-file, or --stdin.');
  }

  let text = '';
  if (useStdin || (hasTextFile && String(rawTextFile).trim() === '-')) {
    text = await readStdin();
  } else if (hasTextFile) {
    const filePath = expandHome(rawTextFile);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Text file not found: ${filePath}`);
    }
    text = fs.readFileSync(filePath, 'utf8');
  } else if (hasText) {
    text = String(pick(options, 'text'));
  }

  const args = {
    channel,
    from,
    text,
    ...(to ? { to } : {}),
    ...(reply_to ? { reply_to } : {}),
    ...(refs.length > 0 ? { refs } : {}),
    ...(key ? { key } : {})
  };
  return await runTool(options, 'post', args, localPost);
}

export async function read(options = {}) {
  const channel = String(pick(options, 'channel') ?? 'general');
  const reader = String(pick(options, 'as') ?? '').trim();
  const key = resolveKey(options);
  const peek = parseBool(pick(options, 'peek'));
  const all = parseBool(pick(options, 'all'));
  const includeSelf = parseBool(pick(options, 'include-self', 'include_self'));

  const explicitTo = pick(options, 'to');
  const explicitExclude = pick(options, 'exclude-from', 'exclude_from');
  const to = explicitTo !== undefined ? String(explicitTo).trim() : (reader && !all ? reader : '');
  const exclude_from = explicitExclude !== undefined ? String(explicitExclude).trim() : (reader && !includeSelf ? reader : '');

  const rawAfter = pick(options, 'after-id', 'after_id');
  const after_id = rawAfter !== undefined ? Number(rawAfter) : undefined;
  const thread = Number(pick(options, 'thread') ?? 0) || 0;
  const ref = String(pick(options, 'ref') ?? '').trim();
  const limit = Math.max(1, Math.min(500, Number(pick(options, 'limit') ?? 50) || 50));

  const args = {
    channel,
    limit,
    ...(after_id !== undefined && Number.isFinite(after_id) ? { after_id } : {}),
    ...(thread > 0 ? { thread } : {}),
    ...(ref ? { ref } : {}),
    ...(to ? { to } : {}),
    ...(exclude_from ? { exclude_from } : {}),
    ...(reader ? { as: reader } : {}),
    ...(key ? { key } : {}),
    ...(peek ? { peek: true } : {})
  };
  return await runTool(options, 'read', args, localRead);
}

export async function who(options = {}) {
  const rawChannel = pick(options, 'channel');
  const channel = rawChannel !== undefined ? String(rawChannel).trim() : '';
  const args = channel ? { channel } : {};
  return await runTool(options, 'who', args, localWho);
}

export async function channels(options = {}) {
  return await runTool(options, 'channels', {}, localListChannels);
}

export async function join(options = {}) {
  const name = String(pick(options, 'name', 'as') ?? '').trim();
  const kind = String(pick(options, 'kind') ?? 'agent').trim();
  const description = String(pick(options, 'description') ?? '').trim();
  const generateKey = parseBool(pick(options, 'generate-key', 'generate_key'));
  const rawKeyFile = pick(options, 'key-file', 'key_file');

  let key;
  let createdKeyFile = null;

  if (generateKey) {
    if (!rawKeyFile) {
      throw new Error('`--generate-key` requires `--key-file <path>` so the generated secret is saved on disk and never printed.');
    }
    const filePath = expandHome(rawKeyFile);
    if (fs.existsSync(filePath)) {
      throw new Error(`Key file already exists: ${filePath}. Refusing to overwrite (remove it first or omit --generate-key to reuse it).`);
    }
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    key = randomBytes(24).toString('hex');
    try {
      fs.writeFileSync(filePath, `${key}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(filePath, 0o600);
      createdKeyFile = filePath;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        throw new Error(`Key file already exists: ${filePath}. Refusing to overwrite (remove it first or omit --generate-key to reuse it).`);
      }
      throw err;
    }
  } else {
    key = resolveKey(options);
  }

  const args = {
    name,
    kind,
    ...(description ? { description } : {}),
    key
  };

  try {
    const result = await runTool(options, 'join', args, localJoin);
    return createdKeyFile ? { ...result, key_file: createdKeyFile } : result;
  } catch (err) {
    if (createdKeyFile) {
      try { fs.unlinkSync(createdKeyFile); } catch {}
    }
    throw err;
  }
}

export async function listen(options = {}) {
  const channel = String(pick(options, 'channel') ?? 'general');
  const reader = String(pick(options, 'as') ?? '').trim();
  const key = resolveKey(options);
  const all = parseBool(pick(options, 'all'));
  const includeSelf = parseBool(pick(options, 'include-self', 'include_self'));

  const explicitTo = pick(options, 'to');
  const explicitExclude = pick(options, 'exclude-from', 'exclude_from');
  const to = explicitTo !== undefined ? String(explicitTo).trim() : (reader && !all ? reader : '');
  const exclude_from = explicitExclude !== undefined ? String(explicitExclude).trim() : (reader && !includeSelf ? reader : '');

  const rawAfter = pick(options, 'after-id', 'after_id');
  const initialAfter = rawAfter !== undefined ? Number(rawAfter) : undefined;
  const thread = Number(pick(options, 'thread') ?? 0) || 0;
  const ref = String(pick(options, 'ref') ?? '').trim();
  const limit = Math.max(1, Math.min(500, Number(pick(options, 'limit') ?? 50) || 50));

  const rawTimeout = pick(options, 'timeout-ms', 'timeout_ms', 'timeout');
  const totalTimeoutMs = rawTimeout !== undefined ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs < 0) {
    throw new Error('`timeout_ms` must be a non-negative number of milliseconds (0 = wait forever).');
  }
  const pollMs = Math.max(
    50,
    Math.min(300000, Number(pick(options, 'poll-ms', 'poll_ms') ?? DEFAULT_POLL_MS) || DEFAULT_POLL_MS)
  );
  const rawMaxDown = pick(options, 'max-down-ms', 'max_down_ms');
  const maxDownMs = rawMaxDown !== undefined ? Number(rawMaxDown) : DEFAULT_MAX_DOWN_MS;
  if (!Number.isFinite(maxDownMs) || maxDownMs < 0) {
    throw new Error('`max_down_ms` must be a non-negative number of milliseconds (0 = retry until timeout_ms).');
  }

  const local = parseBool(pick(options, 'local'));
  const url = String(pick(options, 'url') ?? defaultUrl());

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onAbort = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  externalSignal?.addEventListener?.('abort', onAbort, { once: true });
  process.on('SIGINT', onAbort);
  process.on('SIGTERM', onAbort);

  const deadline = totalTimeoutMs === 0 ? Infinity : Date.now() + totalTimeoutMs;

  try {
    const client = local ? null : new McpHttpClient(url);
    let connected = false;
    let downSince = null;
    let backoffMs = INITIAL_BACKOFF_MS;

    let firstPoll = true;
    let lastResult = { channel, messages: [], last_id: 0, timed_out: true };

    while (!controller.signal.aborted) {
      const remaining = deadline === Infinity ? pollMs : deadline - Date.now();
      if (remaining <= 0) break;
      const chunkMs = Math.max(50, Math.min(pollMs, remaining));

      const waitArgs = {
        channel,
        timeout_ms: chunkMs,
        limit,
        ...(reader ? { as: reader } : {}),
        ...(key ? { key } : {}),
        ...(to ? { to } : {}),
        ...(exclude_from ? { exclude_from } : {}),
        ...(thread > 0 ? { thread } : {}),
        ...(ref ? { ref } : {}),
        ...(firstPoll && initialAfter !== undefined && Number.isFinite(initialAfter)
          ? { after_id: initialAfter }
          : (!reader && initialAfter !== undefined && Number.isFinite(initialAfter) ? { after_id: initialAfter } : {}))
      };

      try {
        if (!local && !connected) {
          await client.connect(controller.signal);
          connected = true;
        }
        lastResult = local
          ? await localWait({ ...waitArgs, signal: controller.signal })
          : await client.callWait(waitArgs, controller.signal);
        firstPoll = false;
        downSince = null;
        backoffMs = INITIAL_BACKOFF_MS;
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError') {
          return { ...lastResult, timed_out: true, aborted: true };
        }
        if (!local && err?.transient) {
          connected = false;
          if (err.sessionExpired && downSince === null) {
            // Server is up with a fresh session; reconnect immediately without sleeping.
            downSince = Date.now();
            continue;
          }
          const now = Date.now();
          if (downSince === null) downSince = now;
          const elapsedDown = now - downSince;
          if (maxDownMs > 0 && elapsedDown >= maxDownMs) {
            throw err;
          }
          const untilDeadline = deadline === Infinity ? Infinity : deadline - now;
          if (untilDeadline <= 0) break;
          const untilMaxDown = maxDownMs > 0 ? Math.max(50, maxDownMs - elapsedDown) : Infinity;
          const delayMs = Math.min(backoffMs, untilDeadline, untilMaxDown);
          await sleep(delayMs, controller.signal);
          backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
          continue;
        }
        throw tagAuthError(err);
      }

      if (Array.isArray(lastResult?.messages) && lastResult.messages.length > 0) {
        return { ...lastResult, timed_out: false };
      }

      if (deadline !== Infinity && Date.now() >= deadline) {
        break;
      }
    }

    return {
      ...lastResult,
      timed_out: true,
      ...(controller.signal.aborted ? { aborted: true } : {})
    };
  } finally {
    externalSignal?.removeEventListener?.('abort', onAbort);
    process.off('SIGINT', onAbort);
    process.off('SIGTERM', onAbort);
  }
}

function formatOutput(params, result, { textFormatter, compactJson = false } = {}) {
  const stdoutFormat = pick(params, 'stdout-format', 'stdout_format');
  if (stdoutFormat === 'json') {
    return result;
  }
  const format = String(pick(params, 'format') ?? 'json').trim().toLowerCase();
  if (format === 'text') {
    return textFormatter ? textFormatter(result) : JSON.stringify(result);
  }
  if (format !== 'json') {
    throw new Error(`Unsupported format "${format}". Use "json" or "text".`);
  }
  return compactJson ? JSON.stringify(result) : JSON.stringify(result, null, 2);
}

export async function runMain({ params = {}, signal } = {}) {
  const subcommand = leadingSubcommand(params);
  const cmd = subcommand || (parseBool(params.listen) ? 'listen' : '');

  if (!cmd || cmd === 'help') {
    return usageText();
  }

  try {
    switch (cmd) {
      case 'listen': {
        const result = await listen({ ...params, signal });
        return formatOutput(params, result, { textFormatter: formatText });
      }
      case 'post': {
        const result = await post({ ...params, signal });
        return formatOutput(params, result, { textFormatter: formatMessageLine, compactJson: true });
      }
      case 'read': {
        const result = await read({ ...params, signal });
        return formatOutput(params, result, { textFormatter: formatText });
      }
      case 'who': {
        const result = await who({ ...params, signal });
        return formatOutput(params, result, { textFormatter: formatWhoText });
      }
      case 'channels': {
        const result = await channels({ ...params, signal });
        return formatOutput(params, result, { textFormatter: formatChannelsText });
      }
      case 'join': {
        const result = await join({ ...params, signal });
        return formatOutput(params, result, { textFormatter: formatJoinText, compactJson: true });
      }
      default: {
        throw new Error(`Unknown command "${cmd}".\n${usageText()}`);
      }
    }
  } catch (err) {
    if (isAuthError(err)) {
      console.error(err.message);
      process.exitCode = 2;
      return undefined;
    }
    throw err;
  }
}
