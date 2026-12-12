import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clipboardCommands, openSignInLink, openerFor, parseSignInLink } from '../scripts/lib/sign-in-link.mjs';
import { UserError, initHome } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const LINK = 'https://api.cvbuilderkit.com/authorize?response_type=code&client_id=abc123&code_challenge=Xy_z-09&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=s1&scope=cv%3Aread+cv%3Awrite&resource=https%3A%2F%2Fapi.cvbuilderkit.com%2Fmcp';

function fakeSpawn(behaviour) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (behaviour === 'throw') throw new Error('spawn failed');
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => {
      if (behaviour === 'error') child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
      else if (typeof behaviour === 'number') child.emit('exit', behaviour);
    });
    return child;
  };
  return { spawn, calls };
}

function fakeRunSync(results = []) {
  const calls = [];
  const runSync = (command, args, options) => {
    calls.push({ command, args, options });
    return results[calls.length - 1] ?? { status: 0 };
  };
  return { runSync, calls };
}

const ENOENT = { error: Object.assign(new Error('not found'), { code: 'ENOENT' }), status: null };

test('parseSignInLink accepts the CVBuilderKit authorize link and returns it unchanged', () => {
  assert.equal(parseSignInLink(`${LINK}\n`), LINK);
  assert.equal(parseSignInLink(`  ${LINK}  `), LINK);
});

test('parseSignInLink rejects every other link', () => {
  const rejected = [
    '',
    'not a link',
    LINK.replace('https:', 'http:'),
    'https://evil.example/authorize?client_id=abc',
    'https://api.cvbuilderkit.com.evil.example/authorize?client_id=abc',
    'https://cvbuilderkit.com/authorize?client_id=abc',
    'https://api.cvbuilderkit.com/print?client_id=abc',
    'https://cvbuilderkit.com/print#t=abc',
    'https://api.cvbuilderkit.com/authorize',
    'https://api.cvbuilderkit.com:8443/authorize?client_id=abc',
    'https://user:pass@api.cvbuilderkit.com/authorize?client_id=abc',
    `${LINK}#fragment`,
    `${LINK} extra`,
    `${LINK}\nhttps://evil.example/`,
    `${LINK}\u0007`,
  ];
  for (const raw of rejected) {
    assert.throws(() => parseSignInLink(raw), UserError, JSON.stringify(raw));
  }
});

test('openerFor picks the platform opener', () => {
  assert.deepEqual(openerFor({ platform: 'darwin', env: {} }), { command: 'open', args: [] });
  assert.deepEqual(openerFor({ platform: 'win32', env: {} }), { command: 'rundll32', args: ['url.dll,FileProtocolHandler'] });
  assert.deepEqual(openerFor({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu', DISPLAY: ':0' } }), { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler'] });
  assert.deepEqual(openerFor({ platform: 'linux', env: { DISPLAY: ':0' } }), { command: 'xdg-open', args: [] });
  assert.deepEqual(openerFor({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }), { command: 'xdg-open', args: [] });
  assert.equal(openerFor({ platform: 'linux', env: {} }).command, undefined);
  for (const key of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']) {
    assert.equal(openerFor({ platform: 'darwin', env: { [key]: 'x' } }).command, undefined, key);
  }
});

test('openerFor lets CV_APPLY_LINK_OPENER win over SSH and display checks, ignoring a blank value', () => {
  assert.deepEqual(openerFor({ platform: 'linux', env: { CV_APPLY_LINK_OPENER: ' /tmp/opener ', SSH_TTY: '/dev/pts/1' } }), { command: '/tmp/opener', args: [] });
  assert.deepEqual(openerFor({ platform: 'darwin', env: { CV_APPLY_LINK_OPENER: '   ' } }), { command: 'open', args: [] });
});

test('clipboardCommands lists the platform clipboard tools', () => {
  assert.deepEqual(clipboardCommands({ platform: 'darwin', env: {} }), [{ command: 'pbcopy', args: [] }]);
  assert.deepEqual(clipboardCommands({ platform: 'win32', env: {} }), [{ command: 'clip', args: [] }]);
  assert.deepEqual(clipboardCommands({ platform: 'linux', env: { WSL_INTEROP: '/run/WSL/1_interop' } }), [{ command: 'clip.exe', args: [] }]);
  assert.deepEqual(clipboardCommands({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' } }).map((entry) => entry.command), ['wl-copy', 'xclip', 'xsel']);
  assert.deepEqual(clipboardCommands({ platform: 'linux', env: {} }), []);
  assert.deepEqual(clipboardCommands({ platform: 'darwin', env: { SSH_CONNECTION: 'x' } }), []);
});

test('openSignInLink opens the link detached and leaves the clipboard alone', async () => {
  const cases = [
    ['darwin', {}, 'open', [LINK]],
    ['win32', {}, 'rundll32', ['url.dll,FileProtocolHandler', LINK]],
    ['linux', { WSL_DISTRO_NAME: 'Ubuntu' }, 'rundll32.exe', ['url.dll,FileProtocolHandler', LINK]],
    ['linux', { DISPLAY: ':0' }, 'xdg-open', [LINK]],
  ];
  for (const [platform, env, command, args] of cases) {
    const child = fakeSpawn(0);
    const clip = fakeRunSync();
    const result = await openSignInLink(LINK, { platform, env, spawn: child.spawn, runSync: clip.runSync });
    assert.deepEqual(result, { opened: true, copied: false, url: LINK }, platform);
    assert.equal(child.calls.length, 1);
    assert.equal(child.calls[0].command, command);
    assert.deepEqual(child.calls[0].args, args);
    assert.equal(child.calls[0].options.detached, true);
    assert.equal(child.calls[0].options.stdio, 'ignore');
    assert.equal(clip.calls.length, 0);
  }
});

test('openSignInLink counts an opener still running after the grace time as opened', async () => {
  const child = fakeSpawn('hang');
  const clip = fakeRunSync();
  const result = await openSignInLink(LINK, { platform: 'linux', env: { DISPLAY: ':0' }, spawn: child.spawn, runSync: clip.runSync, graceMs: 20 });
  assert.equal(result.opened, true);
  assert.equal(clip.calls.length, 0);
});

test('openSignInLink copies the link to the clipboard when the browser does not open', async () => {
  const failed = fakeSpawn(1);
  const clip = fakeRunSync([{ status: 0 }]);
  const result = await openSignInLink(LINK, { platform: 'darwin', env: {}, spawn: failed.spawn, runSync: clip.runSync });
  assert.equal(result.opened, false);
  assert.equal(result.copied, true);
  assert.equal(result.url, LINK);
  assert.equal(typeof result.reason, 'string');
  assert.equal(clip.calls[0].command, 'pbcopy');
  assert.equal(clip.calls[0].options.input, LINK);
  assert.deepEqual(clip.calls[0].options.stdio, ['pipe', 'ignore', 'ignore']);

  const missing = fakeSpawn('error');
  const winClip = fakeRunSync([{ status: 0 }]);
  const winResult = await openSignInLink(LINK, { platform: 'win32', env: {}, spawn: missing.spawn, runSync: winClip.runSync });
  assert.equal(winResult.opened, false);
  assert.equal(winClip.calls[0].command, 'clip');

  const thrown = fakeSpawn('throw');
  const thrownClip = fakeRunSync([{ status: 1 }]);
  const thrownResult = await openSignInLink(LINK, { platform: 'darwin', env: {}, spawn: thrown.spawn, runSync: thrownClip.runSync });
  assert.deepEqual([thrownResult.opened, thrownResult.copied], [false, false]);
});

test('openSignInLink tries the next Linux clipboard tool only when one is missing', async () => {
  const failed = fakeSpawn(4);
  const clip = fakeRunSync([ENOENT, { status: 0 }]);
  const result = await openSignInLink(LINK, { platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, spawn: failed.spawn, runSync: clip.runSync });
  assert.equal(result.copied, true);
  assert.deepEqual(clip.calls.map((call) => [call.command, ...call.args]), [['wl-copy'], ['xclip', '-selection', 'clipboard']]);

  const broken = fakeRunSync([{ status: 1 }, { status: 0 }]);
  const brokenResult = await openSignInLink(LINK, { platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, spawn: fakeSpawn(4).spawn, runSync: broken.runSync });
  assert.equal(brokenResult.copied, false);
  assert.equal(broken.calls.length, 1);
});

test('openSignInLink neither opens nor copies over SSH or without a display', async () => {
  for (const [platform, env] of [['darwin', { SSH_TTY: '/dev/ttys001' }], ['linux', {}]]) {
    const child = fakeSpawn(0);
    const clip = fakeRunSync();
    const result = await openSignInLink(LINK, { platform, env, spawn: child.spawn, runSync: clip.runSync });
    assert.deepEqual([result.opened, result.copied], [false, false], platform);
    assert.equal(typeof result.reason, 'string');
    assert.equal(child.calls.length, 0);
    assert.equal(clip.calls.length, 0);
  }
});

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-sign-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeOpener(dir, body) {
  const path = join(dir, 'opener.sh');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function runCli(dir, args, input, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, CV_APPLY_HOME: join(dir, 'home'), SSH_TTY: '/dev/ttys001', ...extraEnv },
    input,
    encoding: 'utf8',
  });
}

const posixOnly = { skip: process.platform === 'win32' };

test('connector open opens the link through the opener and exits 0', posixOnly, (t) => {
  const dir = makeDir(t);
  const opener = writeOpener(dir, `printf '%s' "$1" > "${join(dir, 'opened.txt')}"`);
  const result = runCli(dir, ['connector', 'open'], `${LINK}\n`, { CV_APPLY_LINK_OPENER: opener });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { opened: true, copied: false, url: LINK });
  assert.equal(readFileSync(join(dir, 'opened.txt'), 'utf8'), LINK);
});

test('connector open reports a failed opener and still exits 0', posixOnly, (t) => {
  const dir = makeDir(t);
  const opener = writeOpener(dir, 'exit 1');
  const result = runCli(dir, ['connector', 'open'], LINK, { CV_APPLY_LINK_OPENER: opener });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.opened, false);
  assert.equal(output.copied, false);
  assert.equal(output.url, LINK);
});

test('connector open refuses another link without running the opener', posixOnly, (t) => {
  const dir = makeDir(t);
  const opener = writeOpener(dir, `printf '%s' "$1" > "${join(dir, 'opened.txt')}"`);
  const result = runCli(dir, ['connector', 'open'], 'https://evil.example/authorize?x=1', { CV_APPLY_LINK_OPENER: opener });
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stderr.trim()).error, /api\.cvbuilderkit\.com\/authorize/);
  assert.equal(existsSync(join(dir, 'opened.txt')), false);
});

test('connector open rejects extra arguments and connector record still works', (t) => {
  const dir = makeDir(t);
  assert.equal(runCli(dir, ['connector', 'open', 'extra'], LINK).status, 2);
  initHome(join(dir, 'home'));
  const recorded = runCli(dir, ['connector', 'record', '--cv-count', '2']);
  assert.equal(recorded.status, 0, recorded.stderr);
});
