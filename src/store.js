import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';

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

function parseRecipients(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const parts = Array.isArray(raw) ? raw : [raw];
  const seen = new Set();
  const out = [];
  for (const item of parts) {
    for (const token of String(item ?? '').split(/[,\s]+/)) {
      const clean = token.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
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

// Actors: the names that belong to someone. { "<name>": { kind, description, key, joined, last_seen } },
// where key is the sha256 of the actor's own key; the key itself is never kept.
function actorsFile() {
  return path.join(boardDir(), 'actors.json');
}

function loadActors() {
  try {
    return JSON.parse(fs.readFileSync(actorsFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveActors(actors) {
  fs.mkdirSync(boardDir(), { recursive: true });
  const tmp = `${actorsFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(actors, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, actorsFile());
}

function hashKey(key) {
  return createHash('sha256').update(String(key)).digest('hex');
}

function keyMatches(actor, key) {
  if (!key) return false;
  const given = Buffer.from(hashKey(key), 'hex');
  const kept = Buffer.from(String(actor.key || ''), 'hex');
  return given.length === kept.length && timingSafeEqual(given, kept);
}

// The registered actor a name stands for, or null when the name belongs to nobody.
function actorOf(name) {
  let clean;
  try {
    clean = sanitizeName(name, 'name');
  } catch {
    return null;
  }
  const actor = loadActors()[clean];
  return actor ? { name: clean, actor } : null;
}

// A registered name is used only with its key; the actor is then seen now.
function vouch(name, key, what) {
  const found = actorOf(name);
  if (!found) return false;
  if (!keyMatches(found.actor, key)) {
    throw new Error(`'${found.name}' is a registered name; ${what} with its key.`);
  }
  const actors = loadActors();
  actors[found.name].last_seen = new Date().toISOString();
  saveActors(actors);
  return true;
}

// Who is waiting on which channel now, by reader name: Map<channel, Map<name, count>>.
const listening = new Map();

function listen(channel, name, delta) {
  if (!listening.has(channel)) listening.set(channel, new Map());
  const names = listening.get(channel);
  const count = (names.get(name) || 0) + delta;
  if (count > 0) names.set(name, count);
  else names.delete(name);
  if (names.size === 0) listening.delete(channel);
}

export async function join({ name, kind = 'agent', description = '', key } = {}) {
  const clean = sanitizeName(name, 'name');
  const role = String(kind || 'agent').trim().toLowerCase();
  if (!['agent', 'human'].includes(role)) throw new Error('`kind` is agent or human.');
  if (!key || String(key).length < 12) {
    throw new Error('`key` is required: a secret of at least 12 characters that the actor keeps.');
  }

  const actors = loadActors();
  const now = new Date().toISOString();
  const existing = actors[clean];
  if (existing && !keyMatches(existing, key)) {
    throw new Error(`Name '${clean}' is taken.`);
  }
  actors[clean] = {
    kind: role,
    description: String(description || '').trim(),
    key: existing ? existing.key : hashKey(key),
    joined: existing ? existing.joined : now,
    last_seen: now
  };
  saveActors(actors);
  return { name: clean, kind: role, description: actors[clean].description };
}

export async function who({ channel } = {}) {
  const only = channel ? sanitizeChannel(channel) : null;
  const actors = loadActors();
  const names = new Set(Object.keys(actors));
  for (const [ch, readers] of listening) {
    if (!only || ch === only) for (const name of readers.keys()) names.add(name);
  }
  const list = [...names].sort().map((name) => {
    const actor = actors[name];
    const channels = [...listening]
      .filter(([ch, readers]) => readers.has(name) && (!only || ch === only))
      .map(([ch]) => ch)
      .sort();
    return {
      name,
      kind: actor ? actor.kind : null,
      description: actor ? actor.description : '',
      registered: !!actor,
      last_seen: actor ? actor.last_seen : null,
      listening: channels
    };
  });
  return { actors: only ? list.filter((a) => a.registered || a.listening.length > 0) : list };
}

export async function post({ channel = 'general', from, text, to, reply_to, refs, key } = {}) {
  const ch = sanitizeChannel(channel);
  const sender = String(from || '').trim();
  const body = String(text || '').trim();
  if (!sender) throw new Error('`from` is required (e.g. "antigravity" or "claude").');
  if (!body) throw new Error('`text` is required.');
  const verified = vouch(sender, key, 'post');

  const replyToId = parsePositiveId(reply_to, 'reply_to');
  const normalizedRefs = normalizeRefs(refs);
  const recipients = parseRecipients(to);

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
    ...(recipients.length > 0 ? { to: recipients.join(', ') } : {}),
    ...(replyToId !== null ? { reply_to: replyToId } : {}),
    ...(normalizedRefs.length > 0 ? { refs: normalizedRefs } : {}),
    ...(verified ? { verified: true } : {}),
    text: body
  };

  fs.appendFileSync(channelFile(ch), `${JSON.stringify(entry)}\n`, 'utf8');
  notifyChannel(ch);

  return entry;
}

function sanitizeName(raw, label) {
  const clean = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`);
  }
  return clean;
}

// Where each reader (`as`) is in each channel: { "<reader>": { "<channel>": <last id seen> } }.
function cursorsFile() {
  return path.join(boardDir(), 'cursors.json');
}

function loadCursors() {
  try {
    return JSON.parse(fs.readFileSync(cursorsFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveCursor(reader, channel, id) {
  const cursors = loadCursors();
  cursors[reader] = { ...(cursors[reader] || {}), [channel]: id };
  fs.mkdirSync(boardDir(), { recursive: true });
  const tmp = `${cursorsFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cursors, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, cursorsFile());
}

// The options of read and wait, made once: which messages a reader wants to see.
function selection({ channel = 'general', after_id = 0, limit = 50, thread, ref, to, exclude_from, as, key, peek = false } = {}) {
  const ch = sanitizeChannel(channel);
  const reader = as ? sanitizeName(as, 'reader (as)') : null;
  if (reader) vouch(reader, key, 'read as it');
  const given = Number(after_id) || 0;
  return {
    ch,
    reader,
    peek: Boolean(peek),
    // A reader with no after_id goes on from where it was; an explicit after_id wins.
    after: reader && !given ? (Number(loadCursors()[reader]?.[ch]) || 0) : given,
    max: Math.max(1, Math.min(500, Number(limit) || 50)),
    threadId: parsePositiveId(thread, 'thread'),
    refFilter: typeof ref === 'string' ? ref.trim().toLowerCase() : '',
    toFilter: typeof to === 'string' ? to.trim() : '',
    excluded: typeof exclude_from === 'string' ? exclude_from.trim() : ''
  };
}

function select(all, { after, threadId, refFilter, toFilter, excluded }) {
  let picked = all.filter((m) => Number(m.id) > after);

  if (threadId !== null) {
    const byId = new Map(all.map((m) => [Number(m.id), m]));
    if (!byId.has(threadId)) {
      picked = [];
    } else {
      const rootId = resolveThreadRoot(byId, threadId);
      picked = picked.filter((m) => resolveThreadRoot(byId, Number(m.id)) === rootId);
    }
  }

  if (refFilter) {
    picked = picked.filter(
      (m) => Array.isArray(m.refs) && m.refs.some((r) => String(r).toLowerCase() === refFilter)
    );
  }

  // to: the messages to this reader (single or comma/whitespace-separated list) and the ones to everyone (no `to`, or `all`).
  if (toFilter) {
    picked = picked.filter((m) => {
      const recipients = parseRecipients(m.to);
      return (
        recipients.length === 0 ||
        recipients.some((r) => r === toFilter || r.toLowerCase() === 'all')
      );
    });
  }
  // exclude_from: not the messages this name wrote, such as a reader's own.
  if (excluded) picked = picked.filter((m) => m.from !== excluded);

  return picked;
}

function readSelected(sel) {
  const all = readAllMessages(sel.ch);
  const picked = select(all, sel);
  const lastId = all.length > 0 ? Number(all[all.length - 1].id) || all.length : 0;

  if (!sel.reader) {
    // No reader: the newest `limit` of them, as before.
    const slice = picked.length > sel.max ? picked.slice(picked.length - sel.max) : picked;
    return { channel: sel.ch, messages: slice, last_id: lastId };
  }

  // A reader is given the oldest `limit`, so nothing is skipped, and its place moves past them;
  // when all were given, past the messages its filters left out too. With peek, the cursor stays put.
  const slice = picked.slice(0, sel.max);
  const seen = slice.length < picked.length ? Number(slice[slice.length - 1].id) : Math.max(lastId, sel.after);
  if (!sel.peek && seen !== sel.after) saveCursor(sel.reader, sel.ch, seen);
  return { channel: sel.ch, messages: slice, last_id: lastId, seen: sel.peek ? sel.after : seen };
}

export async function read(options = {}) {
  return readSelected(selection(options));
}

export async function wait({ timeout_ms = 30000, signal, ...options } = {}) {
  const sel = selection(options);
  const timeout = Math.max(50, Math.min(300000, Number(timeout_ms) || 30000));

  const initial = readSelected(sel);
  if (initial.messages.length > 0) {
    return { ...initial, timed_out: false };
  }
  if (initial.seen !== undefined) sel.after = initial.seen;

  if (signal?.aborted) {
    return { ...initial, timed_out: true, aborted: true };
  }

  const ch = sel.ch;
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
      if (sel.reader) listen(ch, sel.reader, -1);
      if (watcher) {
        try { watcher.close(); } catch {}
      }
      signal?.removeEventListener?.('abort', done);
      resolve();
    };

    // Wake only for a message this reader wants: not for one its filters leave out.
    const wake = () => {
      if (select(readAllMessages(ch), sel).length > 0) done();
    };

    if (!waiters.has(ch)) waiters.set(ch, new Set());
    waiters.get(ch).add(wake);
    if (sel.reader) listen(ch, sel.reader, +1);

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

  const final = readSelected(sel);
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
