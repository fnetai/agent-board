import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared in-process waiters keyed by sanitized channel name.
// Because `post` and `wait` import this module inside the same Streamable HTTP MCP server,
// a `post` call wakes every active long-poll `wait` on that channel in sub-millisecond time.
const waiters = new Map();

function boardDir() {
  return process.env.AGENT_BOARD_DIR
    ? path.resolve(process.env.AGENT_BOARD_DIR)
    : path.join(os.homedir(), '.fnet', 'agent-board');
}

function sanitizeChannel(raw) {
  const clean = String(raw || 'general')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error(`Invalid channel name: ${JSON.stringify(raw)}`);
  }
  return clean;
}

function channelFile(channel) {
  return path.join(boardDir(), `${channel}.jsonl`);
}

function readAllMessages(channel) {
  const file = channelFile(channel);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const messages = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      messages.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line if a crash truncated a write.
    }
  }
  return messages;
}

function notifyChannel(channel) {
  const set = waiters.get(channel);
  if (!set || set.size === 0) return;
  for (const wake of [...set]) {
    wake();
  }
}

function parsePositiveId(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '' || raw === 0 || raw === '0') {
    return null;
  }
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`\`${fieldName}\` must be a positive integer message id.`);
  }
  return id;
}

function normalizeRefs(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    items = raw.split(',');
  } else {
    throw new Error('`refs` must be an array of strings or a comma-separated string.');
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function resolveThreadRoot(byId, id) {
  let cur = Number(id);
  const visited = new Set();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const msg = byId.get(cur);
    if (!msg || !msg.reply_to) return cur;
    const parent = Number(msg.reply_to);
    if (!byId.has(parent)) return cur;
    cur = parent;
  }
  return cur;
}

export async function post({ channel = 'general', from, text, to, reply_to, refs } = {}) {
  const ch = sanitizeChannel(channel);
  const sender = String(from || '').trim();
  const body = String(text || '').trim();
  if (!sender) throw new Error('`from` is required (e.g. "antigravity" or "claude").');
  if (!body) throw new Error('`text` is required.');

  const replyToId = parsePositiveId(reply_to, 'reply_to');
  const normalizedRefs = normalizeRefs(refs);

  const dir = boardDir();
  fs.mkdirSync(dir, { recursive: true });

  const existing = readAllMessages(ch);
  if (replyToId !== null && !existing.some((m) => Number(m.id) === replyToId)) {
    throw new Error(`Message #${replyToId} not found in channel "${ch}".`);
  }
  const nextId = existing.length > 0 ? (Number(existing[existing.length - 1].id) || existing.length) + 1 : 1;

  const entry = {
    id: nextId,
    ts: new Date().toISOString(),
    channel: ch,
    from: sender,
    ...(to ? { to: String(to).trim() } : {}),
    ...(replyToId !== null ? { reply_to: replyToId } : {}),
    ...(normalizedRefs.length > 0 ? { refs: normalizedRefs } : {}),
    text: body
  };

  fs.appendFileSync(channelFile(ch), `${JSON.stringify(entry)}\n`, 'utf8');
  notifyChannel(ch);

  return entry;
}

export async function read({ channel = 'general', after_id = 0, limit = 50, thread, ref } = {}) {
  const ch = sanitizeChannel(channel);
  const after = Number(after_id) || 0;
  const max = Math.max(1, Math.min(500, Number(limit) || 50));
  const threadId = parsePositiveId(thread, 'thread');
  const refFilter = typeof ref === 'string' ? ref.trim().toLowerCase() : '';

  const all = readAllMessages(ch);
  let filtered = all.filter((m) => Number(m.id) > after);

  if (threadId !== null) {
    const byId = new Map(all.map((m) => [Number(m.id), m]));
    if (!byId.has(threadId)) {
      filtered = [];
    } else {
      const rootId = resolveThreadRoot(byId, threadId);
      filtered = filtered.filter((m) => resolveThreadRoot(byId, Number(m.id)) === rootId);
    }
  }

  if (refFilter) {
    filtered = filtered.filter(
      (m) => Array.isArray(m.refs) && m.refs.some((r) => String(r).toLowerCase() === refFilter)
    );
  }

  const slice = filtered.length > max ? filtered.slice(filtered.length - max) : filtered;
  const lastId = all.length > 0 ? Number(all[all.length - 1].id) || all.length : 0;

  return {
    channel: ch,
    messages: slice,
    last_id: lastId
  };
}

export async function wait({ channel = 'general', after_id = 0, timeout_ms = 30000, limit = 50, signal } = {}) {
  const ch = sanitizeChannel(channel);
  const after = Number(after_id) || 0;
  const max = Math.max(1, Math.min(500, Number(limit) || 50));
  const timeout = Math.max(50, Math.min(300000, Number(timeout_ms) || 30000));

  const initial = await read({ channel: ch, after_id: after, limit: max });
  if (initial.messages.length > 0) {
    return { ...initial, timed_out: false };
  }

  if (signal?.aborted) {
    return { ...initial, timed_out: true, aborted: true };
  }

  await new Promise((resolve) => {
    let settled = false;
    let watcher = null;

    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const set = waiters.get(ch);
      if (set) {
        set.delete(wake);
        if (set.size === 0) waiters.delete(ch);
      }
      if (watcher) {
        try { watcher.close(); } catch {}
      }
      signal?.removeEventListener?.('abort', done);
      resolve();
    };

    const wake = () => {
      const latest = readAllMessages(ch);
      if (latest.some((m) => Number(m.id) > after)) {
        done();
      }
    };

    if (!waiters.has(ch)) waiters.set(ch, new Set());
    waiters.get(ch).add(wake);

    // Also watch the board directory in case a separate process appends to the channel file.
    try {
      fs.mkdirSync(boardDir(), { recursive: true });
      watcher = fs.watch(boardDir(), (_event, filename) => {
        if (!filename || filename === `${ch}.jsonl`) wake();
      });
      watcher.on('error', () => {});
    } catch {
      // In-process notifications still work if fs.watch is unavailable.
    }

    signal?.addEventListener?.('abort', done, { once: true });
    const timer = setTimeout(done, timeout);
  });

  const final = await read({ channel: ch, after_id: after, limit: max });
  return {
    ...final,
    timed_out: final.messages.length === 0
  };
}

export async function listChannels() {
  const dir = boardDir();
  if (!fs.existsSync(dir)) return { channels: [] };

  const names = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.slice(0, -'.jsonl'.length))
    .sort();

  const channels = names.map((ch) => {
    const msgs = readAllMessages(ch);
    const last = msgs[msgs.length - 1];
    return {
      channel: ch,
      count: msgs.length,
      last_id: last ? Number(last.id) || msgs.length : 0,
      updated_at: last?.ts || null
    };
  });

  return { channels };
}

export async function listChannelNames() {
  const { channels } = await listChannels();
  return channels.map((c) => c.channel);
}
