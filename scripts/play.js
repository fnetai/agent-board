import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const callerDir = process.env.AGENT_BOARD_DIR?.trim();
const ownsDir = !callerDir;
const boardDir = callerDir || fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-play-'));

try {
  const res = spawnSync('fnet', ['play', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, AGENT_BOARD_DIR: boardDir },
    shell: process.platform === 'win32',
  });
  if (res.error) {
    console.error(res.error.message || res.error);
    process.exitCode = 1;
  } else {
    process.exitCode = res.status ?? 1;
  }
} finally {
  if (ownsDir) {
    fs.rmSync(boardDir, { recursive: true, force: true });
  }
}
