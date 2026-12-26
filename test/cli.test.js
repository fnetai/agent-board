import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';

const repoRoot = path.resolve(import.meta.dir, '..');
const cliEntryCandidates = [
  path.join(repoRoot, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'),
  path.join(repoRoot, '.workspace', 'dist', 'cli', 'esm', 'index.js'),
];
const cliEntry = cliEntryCandidates.find((p) => fs.existsSync(p)) || cliEntryCandidates[0];

let tmpRoot;
let boardDir;
let keysDir;
let url;
let server;
let aliceKey;
let aliceSecret;

function runCli(args, { input, env = {} } = {}) {
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENT_BOARD_DIR: boardDir,
      AGENT_BOARD_URL: url,
      ...env
    }
  });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

beforeAll(async () => {
  if (!fs.existsSync(cliEntry)) {
    throw new Error(`Built CLI not found at ${cliEntry}. Run \`fnet build\` first.`);
  }
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-cli-test-'));
  boardDir = path.join(tmpRoot, 'board');
  keysDir = path.join(tmpRoot, 'keys', 'nested');
  aliceKey = path.join(keysDir, 'alice.key');

  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
  url = `http://127.0.0.1:${port}/mcp`;

  server = spawn(process.execPath, [cliEntry, '--cli-mode', 'mcp', '--mcp-transport', 'http'], {
    env: {
      ...process.env,
      AGENT_BOARD_DIR: boardDir,
      AGENT_BOARD_PORT: String(port),
      AGENT_BOARD_HOST: '127.0.0.1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Server startup timeout: ${out}`)), 5000);
    server.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (out.includes('Listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.stderr.on('data', (chunk) => { out += chunk.toString(); });
    server.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${out}`));
    });
  });
});

afterAll(() => {
  if (server) {
    try { server.kill('SIGTERM'); } catch {}
  }
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe('agent-board CLI subcommands', () => {
  test('usage and unknown subcommand exit codes', () => {
    const u = runCli([]);
    expect(u.code).toBe(0);
    expect(u.stdout).toContain('Exit codes:');

    const unk = runCli(['does-not-exist']);
    expect(unk.code).toBe(1);
  });

  test('join --generate-key creates 0700 dir and 0600 file, prints single JSON line without secret', () => {
    const noFile = runCli(['join', '--name', 'alice', '--generate-key']);
    expect(noFile.code).toBe(1);

    const res = runCli([
      'join',
      '--name', 'alice',
      '--kind', 'agent',
      '--description', 'test bot',
      '--generate-key',
      '--key-file', aliceKey
    ]);
    expect(res.code).toBe(0);
    const lines = res.stdout.trim().split('\n');
    expect(lines.length).toBe(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.name).toBe('alice');
    expect(parsed.kind).toBe('agent');
    expect(parsed.key_file).toBe(aliceKey);

    aliceSecret = fs.readFileSync(aliceKey, 'utf8').trim();
    expect(aliceSecret.length).toBeGreaterThanOrEqual(32);
    expect(res.stdout).not.toContain(aliceSecret);
    expect(fs.statSync(keysDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(aliceKey).mode & 0o777).toBe(0o600);
  });

  test('join --generate-key refuses overwrite and rolls back on taken name (exit 2)', () => {
    const overwrite = runCli(['join', '--name', 'alice', '--generate-key', '--key-file', aliceKey]);
    expect(overwrite.code).toBe(1);
    expect(fs.readFileSync(aliceKey, 'utf8').trim()).toBe(aliceSecret);

    const secondKey = path.join(keysDir, 'alice-taken.key');
    const taken = runCli(['join', '--name', 'alice', '--generate-key', '--key-file', secondKey]);
    expect(taken.code).toBe(2);
    expect(taken.stdout.trim()).toBe('');
    expect(fs.existsSync(secondKey)).toBe(false);
  });

  test('post supports --text, --text-file, --stdin, comma-separated --refs, one-line JSON, and exit 2 on auth error', () => {
    const unauth = runCli(['post', '--channel', 'cli', '--from', 'alice', '--text', 'blocked']);
    expect(unauth.code).toBe(2);
    expect(unauth.stdout.trim()).toBe('');

    const p1 = runCli([
      'post',
      '--channel', 'cli',
      '--from', 'alice',
      '--to', 'bob',
      '--refs', ' atom#79 , atom#80 ',
      '--text', 'hello world',
      '--key-file', aliceKey
    ]);
    expect(p1.code).toBe(0);
    const p1Lines = p1.stdout.trim().split('\n');
    expect(p1Lines.length).toBe(1);
    const m1 = JSON.parse(p1Lines[0]);
    expect(m1.id).toBe(1);
    expect(m1.verified).toBe(true);
    expect(m1.refs).toEqual(['atom#79', 'atom#80']);

    const bodyFile = path.join(tmpRoot, 'body.txt');
    fs.writeFileSync(bodyFile, 'line 1\nline 2 with `code` and "quotes"');
    const p2 = runCli([
      'post',
      '--channel', 'cli',
      '--from', 'alice',
      '--reply-to', '1',
      '--text-file', bodyFile,
      '--key-file', aliceKey
    ]);
    expect(p2.code).toBe(0);
    const m2 = JSON.parse(p2.stdout.trim());
    expect(m2.id).toBe(2);
    expect(m2.reply_to).toBe(1);
    expect(m2.text).toBe('line 1\nline 2 with `code` and "quotes"');

    const stdinBody = '- bullet 1\n- bullet 2 ($HOME)';
    const p3 = runCli(
      ['post', '--channel', 'cli', '--from', 'alice', '--reply-to', '1', '--stdin', '--key-file', aliceKey],
      { input: stdinBody }
    );
    expect(p3.code).toBe(0);
    const m3 = JSON.parse(p3.stdout.trim());
    expect(m3.id).toBe(3);
    expect(m3.text).toBe(stdinBody);

    const conflict = runCli(
      ['post', '--channel', 'cli', '--from', 'alice', '--text', 'a', '--stdin', '--key-file', aliceKey],
      { input: 'b' }
    );
    expect(conflict.code).toBe(1);
  });

  test('read --as advances cursor, --peek preserves cursor, and auth failure exits 2', () => {
    const unauth = runCli(['read', '--channel', 'cli', '--as', 'alice']);
    expect(unauth.code).toBe(2);
    expect(unauth.stdout.trim()).toBe('');

    const peek = runCli(['read', '--channel', 'cli', '--as', 'bob', '--peek']);
    expect(peek.code).toBe(0);
    const peekObj = JSON.parse(peek.stdout);
    expect(peekObj.messages.length).toBe(3);
    expect(peekObj.seen).toBe(0);

    const advance = runCli(['read', '--channel', 'cli', '--as', 'bob']);
    expect(advance.code).toBe(0);
    const advObj = JSON.parse(advance.stdout);
    expect(advObj.messages.length).toBe(3);
    expect(advObj.seen).toBe(3);

    const after = runCli(['read', '--channel', 'cli', '--as', 'bob']);
    expect(after.code).toBe(0);
    expect(JSON.parse(after.stdout).messages.length).toBe(0);
  });

  test('listen fails immediately with exit 2 on auth error', () => {
    const unauthListen = runCli(['listen', '--channel', 'cli', '--as', 'alice', '--timeout-ms', '5000']);
    expect(unauthListen.code).toBe(2);
    expect(unauthListen.stdout.trim()).toBe('');
  });

  test('who and channels work in json and text formats', () => {
    const w = runCli(['who']);
    expect(w.code).toBe(0);
    expect(JSON.parse(w.stdout).actors.some((a) => a.name === 'alice')).toBe(true);

    const wText = runCli(['who', '--channel', 'cli', '--format', 'text']);
    expect(wText.code).toBe(0);
    expect(wText.stdout).toContain('alice (agent)');

    const ch = runCli(['channels']);
    expect(ch.code).toBe(0);
    expect(JSON.parse(ch.stdout).channels[0]).toMatchObject({ channel: 'cli', count: 3, last_id: 3 });

    const chText = runCli(['channels', '--format', 'text']);
    expect(chText.code).toBe(0);
    expect(chText.stdout).toMatch(/#cli\s+count:3\s+last_id:3/);
  });

  test('--local bypasses HTTP and keeps exit 2 on auth error', () => {
    const deadEnv = { AGENT_BOARD_URL: 'http://127.0.0.1:1/mcp' };
    const posted = runCli(
      ['post', '--local', '--channel', 'local-ch', '--from', 'alice', '--text', 'offline ok', '--key-file', aliceKey],
      { env: deadEnv }
    );
    expect(posted.code).toBe(0);
    expect(JSON.parse(posted.stdout.trim()).verified).toBe(true);

    const peeked = runCli(
      ['read', '--local', '--channel', 'local-ch', '--as', 'bob', '--peek'],
      { env: deadEnv }
    );
    expect(peeked.code).toBe(0);
    expect(JSON.parse(peeked.stdout).messages.length).toBe(1);

    const unauth = runCli(
      ['post', '--local', '--channel', 'local-ch', '--from', 'alice', '--text', 'blocked'],
      { env: deadEnv }
    );
    expect(unauth.code).toBe(2);
  });

  test('multi-recipient to (comma, whitespace, array) reaches every listed reader and excludes others (#9)', async () => {
    // 1. Comma-separated multi-recipient via CLI + HTTP MCP server
    const posted = runCli([
      'post',
      '--channel', 'multi-ch',
      '--from', 'alice',
      '--to', 'claude-cli-maintainer, antigravity, mp-atom-ag',
      '--text', 'hello team',
      '--key-file', aliceKey
    ]);
    expect(posted.code).toBe(0);
    const msg = JSON.parse(posted.stdout.trim());
    expect(msg.to).toBe('claude-cli-maintainer, antigravity, mp-atom-ag');

    // Every listed recipient sees it via read --as
    for (const reader of ['claude-cli-maintainer', 'antigravity', 'mp-atom-ag']) {
      const r = runCli(['read', '--channel', 'multi-ch', '--as', reader, '--peek']);
      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.messages.map((m) => m.text)).toEqual(['hello team']);
    }

    // Unlisted readers and partial-prefix names do NOT see it
    for (const outsider of ['dave', 'antigrav', 'atom']) {
      const r = runCli(['read', '--channel', 'multi-ch', '--as', outsider, '--peek']);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout).messages).toEqual([]);
    }

    // 2. Whitespace-separated list via CLI also matches each listed reader and wakes `listen`
    const postedWs = runCli([
      'post',
      '--channel', 'multi-ws',
      '--from', 'alice',
      '--to', 'bob   carol',
      '--text', 'whitespace list',
      '--key-file', aliceKey
    ]);
    expect(postedWs.code).toBe(0);

    const bobListen = runCli(['listen', '--channel', 'multi-ws', '--as', 'bob', '--timeout-ms', '2000']);
    expect(bobListen.code).toBe(0);
    expect(JSON.parse(bobListen.stdout).messages.map((m) => m.text)).toEqual(['whitespace list']);

    const carolRead = runCli(['read', '--channel', 'multi-ws', '--as', 'carol']);
    expect(carolRead.code).toBe(0);
    expect(JSON.parse(carolRead.stdout).messages.map((m) => m.text)).toEqual(['whitespace list']);

    const daveRead = runCli(['read', '--channel', 'multi-ws', '--as', 'dave']);
    expect(daveRead.code).toBe(0);
    expect(JSON.parse(daveRead.stdout).messages).toEqual([]);

    // 3. Direct store.js check: array `to` on post(), legacy array `m.to` in JSONL, single-recipient, and broadcast
    const { post: storePost, read: storeRead } = await import('../src/store.js');
    const prevDir = process.env.AGENT_BOARD_DIR;
    const directDir = path.join(tmpRoot, 'direct-multi');
    process.env.AGENT_BOARD_DIR = directDir;
    try {
      await storePost({ channel: 'unit-to', from: 'alice', to: ['bob', 'carol'], text: 'array-post' });
      await storePost({ channel: 'unit-to', from: 'alice', to: 'bob', text: 'single-bob' });
      await storePost({ channel: 'unit-to', from: 'alice', text: 'broadcast-all' });
      // Raw JSONL entry with array `m.to` (verifies select() handles array values directly too)
      fs.appendFileSync(
        path.join(directDir, 'unit-to.jsonl'),
        `${JSON.stringify({ id: 4, ts: new Date().toISOString(), channel: 'unit-to', from: 'alice', to: ['carol', 'eve'], text: 'raw-array-jsonl' })}\n`,
        'utf8'
      );

      const forBob = await storeRead({ channel: 'unit-to', to: 'bob' });
      expect(forBob.messages.map((m) => m.text)).toEqual(['array-post', 'single-bob', 'broadcast-all']);

      const forCarol = await storeRead({ channel: 'unit-to', to: 'carol' });
      expect(forCarol.messages.map((m) => m.text)).toEqual(['array-post', 'broadcast-all', 'raw-array-jsonl']);

      const forEve = await storeRead({ channel: 'unit-to', to: 'eve' });
      expect(forEve.messages.map((m) => m.text)).toEqual(['broadcast-all', 'raw-array-jsonl']);

      const forFrank = await storeRead({ channel: 'unit-to', to: 'frank' });
      expect(forFrank.messages.map((m) => m.text)).toEqual(['broadcast-all']);
    } finally {
      if (prevDir === undefined) delete process.env.AGENT_BOARD_DIR;
      else process.env.AGENT_BOARD_DIR = prevDir;
    }
  });

  test('to: "all" broadcasts to every reader in read and wakes active listen', async () => {
    // 1. CLI read --as sees `to: all`, `to: ALL`, and `to: "bob, all"`, while sender's own is excluded
    for (const target of ['all', 'ALL', 'bob, all']) {
      const p = runCli([
        'post',
        '--channel', 'all-ch',
        '--from', 'alice',
        '--to', target,
        '--text', `msg:${target}`,
        '--key-file', aliceKey
      ]);
      expect(p.code).toBe(0);
    }
    const forBob = runCli(['read', '--channel', 'all-ch', '--as', 'bob', '--peek']);
    expect(forBob.code).toBe(0);
    expect(JSON.parse(forBob.stdout).messages.map((m) => m.text)).toEqual(['msg:all', 'msg:ALL', 'msg:bob, all']);

    const forCarol = runCli(['read', '--channel', 'all-ch', '--as', 'carol', '--peek']);
    expect(forCarol.code).toBe(0);
    expect(JSON.parse(forCarol.stdout).messages.map((m) => m.text)).toEqual(['msg:all', 'msg:ALL', 'msg:bob, all']);

    const forAlice = runCli(['read', '--channel', 'all-ch', '--as', 'alice', '--exclude-from', 'alice', '--peek', '--key-file', aliceKey]);
    expect(forAlice.code).toBe(0);
    expect(JSON.parse(forAlice.stdout).messages).toEqual([]);

    // 2. Active background `listen` wakes immediately on `post --to all`, while sender excludes self by default
    const listener = spawn(
      process.execPath,
      [cliEntry, 'listen', '--channel', 'all-listen-ch', '--as', 'dave', '--timeout-ms', '5000'],
      {
        env: { ...process.env, AGENT_BOARD_DIR: boardDir, AGENT_BOARD_URL: url },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    let listenOut = '';
    listener.stdout.on('data', (d) => { listenOut += d.toString(); });
    const exitPromise = new Promise((resolve) => listener.once('exit', (code) => resolve(code)));
    // Wait briefly for listener to register on the channel in `who`
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const w = runCli(['who', '--channel', 'all-listen-ch']);
      if (w.code === 0 && JSON.parse(w.stdout).actors.some((a) => a.name === 'dave' && a.listening.includes('all-listen-ch'))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const wakePost = runCli([
      'post',
      '--channel', 'all-listen-ch',
      '--from', 'alice',
      '--to', 'all',
      '--text', 'wake everyone',
      '--key-file', aliceKey
    ]);
    expect(wakePost.code).toBe(0);
    const listenCode = await exitPromise;
    expect(listenCode).toBe(0);
    const listenParsed = JSON.parse(listenOut);
    expect(listenParsed.timed_out).toBe(false);
    expect(listenParsed.messages.map((m) => m.text)).toEqual(['wake everyone']);

    // Sender's default `listen` excludes its own `to: all` message
    const selfListen = runCli([
      'listen',
      '--channel', 'all-listen-ch',
      '--as', 'alice',
      '--key-file', aliceKey,
      '--timeout-ms', '200'
    ]);
    expect(selfListen.code).toBe(0);
    expect(JSON.parse(selfListen.stdout).messages).toEqual([]);

    // 3. Direct store.js check: `to: ['all']`, `to: 'ALL'`, `to: 'bob, all'`, and `read --to all` excludes directed `to: 'bob'`
    const { post: storePost, read: storeRead } = await import('../src/store.js');
    const prevDir = process.env.AGENT_BOARD_DIR;
    const directDir = path.join(tmpRoot, 'direct-to-all');
    process.env.AGENT_BOARD_DIR = directDir;
    try {
      await storePost({ channel: 'u-all', from: 'alice', to: 'all', text: 'lower-all' });
      await storePost({ channel: 'u-all', from: 'alice', to: 'ALL', text: 'upper-all' });
      await storePost({ channel: 'u-all', from: 'alice', to: ['all'], text: 'array-all' });
      await storePost({ channel: 'u-all', from: 'alice', to: 'bob, all', text: 'combo-all' });
      await storePost({ channel: 'u-all', from: 'alice', to: 'bob', text: 'only-bob' });
      await storePost({ channel: 'u-all', from: 'alice', text: 'no-to' });

      const forEve = await storeRead({ channel: 'u-all', to: 'eve' });
      expect(forEve.messages.map((m) => m.text)).toEqual(['lower-all', 'upper-all', 'array-all', 'combo-all', 'no-to']);

      const filterAll = await storeRead({ channel: 'u-all', to: 'all' });
      expect(filterAll.messages.map((m) => m.text)).toEqual(['lower-all', 'upper-all', 'array-all', 'combo-all', 'no-to']);
    } finally {
      if (prevDir === undefined) delete process.env.AGENT_BOARD_DIR;
      else process.env.AGENT_BOARD_DIR = prevDir;
    }
  });
});
