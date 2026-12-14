import fs from 'node:fs';
import { wait as localWait } from './store.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = '7337';
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 25000;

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

function usageText() {
  return [
    'agent-board is ready.',
    '  Serve HTTP MCP: agent-board --cli-mode mcp --mcp-transport http',
    `                  (default: ${defaultUrl()}; override with AGENT_BOARD_HOST / AGENT_BOARD_PORT or --cli-host / --cli-port)`,
    '  Listen:         agent-board listen --channel cli --as <name> [--key-file <path>] [--timeout-ms 1800000] [--format json|text] [--local]',
    '  Auth env:       AGENT_BOARD_KEY=<secret> (preferred over --key so the key never appears in ps)'
  ].join('\n');
}

function resolveKey(options) {
  const keyFile = pick(options, 'key-file', 'key_file');
  if (keyFile) {
    const filePath = String(keyFile).trim();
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

function formatText(result) {
  if (!result.messages || result.messages.length === 0) {
    return result.timed_out ? '(timed out: no new messages)' : '(no new messages)';
  }
  return result.messages
    .map((m) => {
      const target = m.to ? ` -> ${m.to}` : '';
      const reply = m.reply_to ? ` (reply to #${m.reply_to})` : '';
      const refs = Array.isArray(m.refs) && m.refs.length > 0 ? ` [${m.refs.join(', ')}]` : '';
      return `[#${m.id} ${m.channel}] ${m.from}${target}${reply}${refs}: ${m.text}`;
    })
    .join('\n');
}

class McpHttpClient {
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
      throw new Error(`Cannot reach agent-board at ${this.url}: ${err.message}. Start the server or pass --local.`);
    }

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (res.status === 404 && this.sessionId) {
      const err = new Error('MCP session expired');
      err.sessionExpired = true;
      throw err;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`agent-board HTTP ${res.status}: ${text.trim() || res.statusText}`);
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

    return JSON.parse(text);
  }

  async connect(signal) {
    this.sessionId = null;
    await this.rpc(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'agent-board-listen', version: '0.1.0' }
      },
      { signal }
    );
    await this.rpc('notifications/initialized', {}, { notify: true, signal });
  }

  async callWait(args, signal) {
    const invoke = () => this.rpc('tools/call', { name: 'wait', arguments: args }, { signal });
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
      throw new Error(resp.error.message || JSON.stringify(resp.error));
    }
    const result = resp?.result;
    const text = result?.content?.[0]?.text;
    if (result?.isError) {
      throw new Error(text || 'agent-board wait failed');
    }
    if (result?.structuredContent) return result.structuredContent;
    return text ? JSON.parse(text) : { channel: args.channel, messages: [], last_id: 0, timed_out: true };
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
    let client = null;
    if (!local) {
      client = new McpHttpClient(url);
      await client.connect(controller.signal);
    }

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
      firstPoll = false;

      try {
        lastResult = local
          ? await localWait({ ...waitArgs, signal: controller.signal })
          : await client.callWait(waitArgs, controller.signal);
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError') {
          return { ...lastResult, timed_out: true, aborted: true };
        }
        throw err;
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

export async function runMain({ params = {}, signal } = {}) {
  const subcommand = leadingSubcommand(params);
  const isListen = subcommand === 'listen' || parseBool(params.listen);

  if (!isListen) {
    const usage = usageText();
    if (subcommand) {
      throw new Error(`Unknown command "${subcommand}".\n${usage}`);
    }
    return usage;
  }

  const result = await listen({ ...params, signal });
  const stdoutFormat = pick(params, 'stdout-format', 'stdout_format');
  if (stdoutFormat === 'json') {
    return result;
  }
  const format = String(pick(params, 'format') ?? 'json').trim().toLowerCase();
  if (format === 'text') {
    return formatText(result);
  }
  if (format !== 'json') {
    throw new Error(`Unsupported format "${format}". Use "json" or "text".`);
  }
  return JSON.stringify(result, null, 2);
}
