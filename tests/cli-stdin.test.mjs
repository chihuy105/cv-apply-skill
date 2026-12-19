import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { initHome } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));

const COMMANDS = [
  [['apply', 'send', 'x'], 'apply send'],
  [['apply', 'account'], 'apply account'],
  [['cv', 'decide', 'x'], 'The cv decide input'],
  [['job', 'reject', 'x'], 'The job reject input'],
  [['pdf', 'generate', 'x'], 'The pdf generate input'],
];

for (const [args, label] of COMMANDS) {
  test(`${args.join(' ')} waits for stdin that arrives late`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cv-apply-stdin-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, 'home');
    initHome(home);

    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, CV_APPLY_HOME: home, TZ: 'UTC' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => {});
    const closed = new Promise((resolve) => {
      child.once('close', (code) => resolve(code));
    });

    await setTimeout(1000);
    child.stdin.end('not json');
    const code = await closed;

    assert.equal(code, 2, stderr);
    assert.equal(JSON.parse(stderr).error, `${label} is not valid JSON.`);
  });
}
