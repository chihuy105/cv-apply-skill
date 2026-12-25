import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addHold, writePrivateJson } from '../scripts/lib/apply.mjs';
import { autopilotReadiness, reportAutopilot } from '../scripts/lib/autopilot.mjs';
import {
  CONNECTOR_PREFIX,
  REFUSED_COMMAND_REASON,
  REVIEWER_AGENT,
  SCHEDULED_CONNECTOR_TOOLS,
  SKILL_NAME,
} from '../scripts/lib/schedule-guard.mjs';
import { runScheduleCheck } from '../scripts/lib/schedule-check.mjs';
import {
  AGENT_TOOLS,
  MAX_JOB_LOG_BYTES,
  MAX_STREAM_LINE,
  buildAgentCommand,
  readAgentStream,
  runSchedule,
} from '../scripts/lib/schedule-run.mjs';
import {
  NETWORK_LOOKUP_URL,
  jobPath,
  lookupOperator,
  readSchedule,
  renderPlist,
  scheduleOff,
  scheduleOn,
  scheduleStatus,
  scheduleSummary,
  scheduleWait,
  updateSchedule,
} from '../scripts/lib/schedule.mjs';
import { enableApply, enableAutopilot } from '../scripts/lib/settings.mjs';
import { UserError, acquireApplyLock, homeId, initHome, updateDocument } from '../scripts/lib/store.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));
const launcherSource = fileURLToPath(new URL('../scripts/schedule-launch.mjs', import.meta.url));
const NOW = '2026-12-10T09:10:00.000Z';
const TZ = 'UTC';
const PLUGIN_ID = 'cv-apply@cv-apply-skill';
const NETWORK = { asn: 64500, name: 'Example Net', recordedAt: NOW };

function executable(path, content = '#!/bin/sh\nexit 0\n') {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

function readyState(overrides = {}) {
  return {
    readiness: {
      applyStatus: { autopilot: { on: true }, unattended: { on: true } },
      setupComplete: true,
      setupBlockers: [],
      effectivePaused: false,
      cap: { effectiveCap: 3, rawRemaining: 2 },
      queue: { eligible: 1 },
      ...overrides,
    },
  };
}

function fakeRequest(...answers) {
  const calls = [];
  const request = (url, options, onResponse) => {
    calls.push({ url, options });
    const client = new EventEmitter();
    client.destroy = () => {};
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    process.nextTick(() => {
      if (answer instanceof Error) {
        client.emit('error', answer);
        return;
      }
      const response = new EventEmitter();
      response.statusCode = answer.status ?? 200;
      onResponse(response);
      if (response.statusCode === 200) {
        response.emit('data', Buffer.from(answer.body));
        response.emit('end');
      }
    });
    return client;
  };
  return { request, calls };
}

const operator = (line = 'AS64500 Example Net\n') => ({ body: line });

function makeWorld(t, { home: withConfig = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-schedule-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  if (withConfig) {
    updateDocument(home, 'config', (config) => {
      enableApply(config, 'greenhouse', true, NOW);
      config.autoSubmit = { dailyCap: 3, riskAcceptedAt: NOW };
      enableAutopilot(config, true, NOW);
    });
  }
  const skillDir = join(dir, 'cache', 'cv-apply', 'abc123');
  mkdirSync(join(skillDir, 'scripts'), { recursive: true });
  writeFileSync(join(skillDir, 'scripts', 'schedule-launch.mjs'), readFileSync(launcherSource));
  const bin = join(dir, 'bin');
  const claude = executable(join(bin, 'claude'));
  const node = executable(join(bin, 'node'));
  const agentBrowser = executable(join(bin, 'agent-browser'));
  const world = {
    dir,
    home,
    skillDir,
    claude,
    node,
    agentBrowser,
    agents: join(dir, 'LaunchAgents'),
    label: `com.cvbuilderkit.cv-apply.daily.${homeId(home)}`,
    env: { PATH: bin },
    calls: [],
    claudeVersion: '2.1.357 (Claude Code)',
    plugins: [{ id: PLUGIN_ID, enabled: true, scope: 'user', installPath: skillDir }],
    launchctl: () => ({ status: 0, stdout: '', stderr: '' }),
    ps: () => ({ status: 0, stdout: `/usr/local/bin/node /x/scripts/cv-apply.mjs schedule run\n` }),
  };
  world.plist = join(world.agents, `${world.label}.plist`);
  world.exec = (file, args) => {
    world.calls.push([file, args]);
    if (args[0] === 'plugin') return { status: 0, stdout: JSON.stringify(world.plugins) };
    if (args[0] === '--version') return { status: 0, stdout: world.claudeVersion };
    if (file === '/bin/ps') return world.ps();
    return world.launchctl(args);
  };
  world.system = (extra = {}) => ({
    platform: 'darwin',
    uid: 501,
    env: world.env,
    exec: world.exec,
    skillDir: world.skillDir,
    launchAgentsDir: world.agents,
    launchctlPath: '/fake/launchctl',
    execPath: world.node,
    timeZone: TZ,
    now: NOW,
    alive: () => false,
    ...extra,
  });
  world.on = (extra = {}) => scheduleOn(home, {
    time: '09:10',
    readState: () => readyState(),
    request: fakeRequest(operator()).request,
    ...world.system(),
    ...extra,
  });
  world.launchctlCalls = () => world.calls.filter(([file]) => file === '/fake/launchctl').map(([, args]) => args);
  return world;
}

function listAll(folder) {
  return existsSync(folder) ? readdirSync(folder, { recursive: true }).map(String).sort() : [];
}

function scheduled(world, job = {}) {
  updateSchedule(world.home, (doc) => {
    doc.job = {
      time: '09:10',
      enabledAt: '2026-12-01T08:00:00.000Z',
      label: world.label,
      plistPath: world.plist,
      claudePath: world.claude,
      nodePath: world.node,
      agentBrowserPath: world.agentBrowser,
      pluginId: PLUGIN_ID,
      network: NETWORK,
      ...job,
    };
  });
}

function addRun(world, fields) {
  updateSchedule(world.home, (doc) => {
    doc.runs.unshift({
      id: `sr-${doc.runs.length}`,
      localDate: '2026-12-10',
      startedAt: NOW,
      endedAt: NOW,
      outcome: 'finished',
      reason: 'done',
      detail: 'The round finished.',
      pid: null,
      sentJobIds: [],
      shortlisted: 0,
      deniedTools: [],
      ...fields,
    });
  });
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

const PLIST_OPTIONS = {
  label: 'com.example.job',
  programArguments: ['/usr/local/bin/node', '/a & b/<home>/schedule/launch.mjs', '/x/claude', PLUGIN_ID],
  path: '/usr/local/bin:/usr/bin',
  workingDirectory: '/a & b/<home>/schedule/work',
  hour: 9,
  minute: 5,
  logPath: '/a & b/<home>/schedule/job.log',
};

test('the job file holds exactly the listed keys and escapes XML', () => {
  const plist = renderPlist(PLIST_OPTIONS);
  const keys = [...plist.matchAll(/<key>([^<]*)<\/key>/g)].map((match) => match[1]);
  assert.deepEqual(keys, ['Label', 'ProgramArguments', 'EnvironmentVariables', 'PATH', 'WorkingDirectory', 'StartCalendarInterval', 'Hour', 'Minute', 'Umask', 'AbandonProcessGroup', 'StandardOutPath', 'StandardErrorPath']);
  assert.match(plist, /<string>\/a &amp; b\/&lt;home&gt;\/schedule\/launch\.mjs<\/string>/);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>9<\/integer>\s*<key>Minute<\/key>\s*<integer>5<\/integer>/);
  assert.match(plist, /<key>Umask<\/key>\s*<integer>63<\/integer>/);
  assert.match(plist, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/dev\/null<\/string>/);
  assert.doesNotMatch(plist, /RunAtLoad|KeepAlive|autopilot run|token|secret/i);
  const custom = renderPlist({ ...PLIST_OPTIONS, cvApplyHome: '/data/<mine>', claudeConfigDir: '/cfg' });
  assert.match(custom, /<key>CV_APPLY_HOME<\/key>\s*<string>\/data\/&lt;mine&gt;<\/string>/);
  assert.match(custom, /<key>CLAUDE_CONFIG_DIR<\/key>\s*<string>\/cfg<\/string>/);
});

test('schedule on writes private files and loads the job with launchctl', async (t) => {
  const world = makeWorld(t);
  const before = listAll(world.dir);
  const result = await world.on();
  assert.equal(result.scheduled, true);
  assert.equal(result.time, '09:10');
  assert.equal(result.timeZone, TZ);
  assert.deepEqual(result.network, NETWORK);
  const notice = result.notice.join(' ');
  assert.match(notice, /Every day at 09:10/);
  assert.match(notice, /Example Net \(AS64500\)/);
  assert.match(notice, /ipinfo\.io which operator the Mac is on \(up to 5 times when a lookup fails\)/);
  assert.match(notice, /schedule off/);
  assert.deepEqual(world.launchctlCalls(), [
    ['bootout', `gui/501/${world.label}`],
    ['enable', `gui/501/${world.label}`],
    ['bootstrap', 'gui/501', world.plist],
  ]);
  assert.equal(mode(world.plist), 0o600);
  assert.equal(mode(join(world.home, 'schedule.json')), 0o600);
  assert.equal(mode(join(world.home, 'schedule')), 0o700);
  assert.equal(mode(join(world.home, 'schedule', 'work')), 0o700);
  assert.equal(mode(join(world.home, 'schedule', 'launch.mjs')), 0o600);
  assert.equal(mode(join(world.home, 'schedule', 'job.log')), 0o600);
  const created = listAll(world.dir).filter((path) => !before.includes(path));
  assert.ok(created.every((path) => path === 'LaunchAgents' || path.startsWith('LaunchAgents/') || path === 'home/schedule' || path.startsWith('home/schedule')), created.join(', '));
  assert.equal(created.some((path) => /settings|\.claude/.test(path)), false);
  const plist = readFileSync(world.plist, 'utf8');
  assert.ok(plist.includes(`<string>${world.node}</string>`));
  assert.ok(plist.includes(`<string>${join(world.home, 'schedule', 'launch.mjs')}</string>`));
  assert.ok(plist.includes(`<string>${world.claude}</string>`));
  assert.ok(plist.includes(`${join(world.dir, 'bin')}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`));
  assert.ok(plist.includes('<key>CV_APPLY_HOME</key>'));
  assert.equal(readSchedule(world.home).job.pluginId, PLUGIN_ID);
});

test('schedule on leaves CV_APPLY_HOME out for the default data folder', async (t) => {
  const world = makeWorld(t);
  await world.on({ defaultHome: world.home });
  assert.equal(readFileSync(world.plist, 'utf8').includes('CV_APPLY_HOME'), false);
});

test('schedule on accepts a LaunchAgents folder that others can read', async (t) => {
  const world = makeWorld(t);
  mkdirSync(world.agents);
  chmodSync(world.agents, 0o755);
  assert.equal((await world.on()).scheduled, true);
});

test('schedule on with --any-network looks nothing up', async (t) => {
  const world = makeWorld(t);
  const { request, calls } = fakeRequest(operator());
  const result = await world.on({ anyNetwork: true, request });
  assert.equal(result.network, null);
  assert.equal(calls.length, 0);
  assert.match(result.notice.join(' '), /network is not checked/);
  assert.doesNotMatch(result.notice.join(' '), /not on the recorded network/);
});

const UNSUPPORTED = {
  'another system': () => ({ platform: 'linux' }),
  'no claude command': () => ({ env: { PATH: '/nonexistent' } }),
  'no plugin install': (world) => { world.plugins = []; return {}; },
  'a disabled plugin': (world) => { world.plugins[0].enabled = false; return {}; },
  'a plugin in another folder': (world) => { world.plugins[0].installPath = world.dir; return {}; },
};

for (const [name, arrange] of Object.entries(UNSUPPORTED)) {
  test(`schedule on prints manual steps and writes nothing on ${name}`, async (t) => {
    const world = makeWorld(t);
    const extra = arrange(world);
    const before = listAll(world.dir);
    const result = await world.on(extra);
    assert.equal(result.scheduled, false);
    assert.equal(result.supported, false);
    assert.ok(result.manualSteps.length > 0);
    assert.deepEqual(listAll(world.dir), before);
    assert.deepEqual(world.launchctlCalls(), []);
  });
}

const REFUSED_ON = {
  'autopilot off': [{ readState: () => readyState({ applyStatus: { autopilot: { on: false }, unattended: { on: false } } }) }, /Autopilot is off.*Unattended sending is off/],
  'setup incomplete': [{ readState: () => readyState({ setupComplete: false, setupBlockers: [{ reason: 'Cap is 0.', fix: 'Set one.' }] }) }, /Cap is 0\. Set one\./],
  'no time': [{ time: undefined }, /between 09:00 and 18:59/],
  'an early time': [{ time: '08:59' }, /between 09:00 and 18:59/],
  'a late time': [{ time: '19:00' }, /between 09:00 and 18:59/],
  'a malformed time': [{ time: '9:10' }, /between 09:00 and 18:59/],
  'impossible minutes': [{ time: '09:75' }, /between 09:00 and 18:59/],
  'a failed lookup': [{ request: fakeRequest(new Error('offline')).request }, /--any-network/],
};

for (const [name, [extra, message]] of Object.entries(REFUSED_ON)) {
  test(`schedule on refuses ${name} and writes nothing`, async (t) => {
    const world = makeWorld(t);
    const before = listAll(world.dir);
    await assert.rejects(world.on(extra), (err) => err instanceof UserError && message.test(err.message));
    assert.deepEqual(listAll(world.dir), before);
    assert.deepEqual(world.launchctlCalls(), []);
  });
}

test('schedule on refuses an old Claude Code', async (t) => {
  const world = makeWorld(t);
  world.claudeVersion = '2.1.294 (Claude Code)';
  await assert.rejects(world.on(), /2\.1\.295 or newer/);
  assert.deepEqual(listAll(world.agents), []);
});

test('schedule on refuses a setup that is missing agent-browser', async (t) => {
  const world = makeWorld(t);
  const readState = () => ({ readiness: autopilotReadiness(world.home, { now: NOW, timeZone: TZ, agentBrowserVersion: null, browser: 'agent-browser' }) });
  await assert.rejects(world.on({ readState }), /agent-browser is missing or too old/);
  assert.equal(existsSync(join(world.home, 'schedule.json')), false);
});

test('schedule on refuses a path a shell would change', async (t) => {
  const world = makeWorld(t);
  const odd = executable(join(world.dir, 'od$d', 'claude'));
  await assert.rejects(world.on({ env: { ...world.env, CV_APPLY_CLAUDE: odd } }), /cannot use a data folder, node, claude or skill path/);
});

test('schedule on refuses while a scheduled round is running', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  addRun(world, { outcome: 'running', pid: 999999, endedAt: null });
  await assert.rejects(world.on({ alive: () => true }), /round is running/);
});

const failBootstrap = (args) => (args[0] === 'bootstrap' ? { status: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' } : { status: 0 });

test('a failed bootstrap leaves nothing behind', async (t) => {
  const world = makeWorld(t);
  world.launchctl = failBootstrap;
  const before = listAll(world.dir).filter((path) => path !== 'LaunchAgents');
  await assert.rejects(world.on(), /launchctl could not load the daily job: Bootstrap failed/);
  assert.deepEqual(listAll(world.dir).filter((path) => path !== 'LaunchAgents'), before);
});

test('a failed bootstrap restores the earlier job and loads it again', async (t) => {
  const world = makeWorld(t);
  await world.on();
  const plist = readFileSync(world.plist, 'utf8');
  const job = readSchedule(world.home).job;
  let loads = 0;
  world.launchctl = (args) => (args[0] === 'bootstrap' && (loads += 1) === 1 ? failBootstrap(args) : { status: 0 });
  world.calls.length = 0;
  await assert.rejects(world.on({ time: '10:30' }), /launchctl could not load/);
  assert.equal(readFileSync(world.plist, 'utf8'), plist);
  assert.deepEqual(readSchedule(world.home).job, job);
  assert.deepEqual(world.launchctlCalls().at(-1), ['bootstrap', 'gui/501', world.plist]);
  assert.equal(loads, 2);
});

test('schedule off unloads and deletes the job, keeps the runs and then says it is already off', async (t) => {
  const world = makeWorld(t);
  await world.on();
  addRun(world, {});
  world.calls.length = 0;
  const result = scheduleOff(world.home, world.system());
  assert.deepEqual(result, { scheduled: false, alreadyOff: false, stoppedRound: false });
  assert.deepEqual(world.launchctlCalls(), [['bootout', `gui/501/${world.label}`]]);
  assert.equal(existsSync(world.plist), false);
  assert.equal(existsSync(join(world.home, 'schedule', 'launch.mjs')), false);
  assert.equal(existsSync(join(world.home, 'schedule', 'work')), false);
  assert.equal(readSchedule(world.home).job, null);
  assert.equal(readSchedule(world.home).runs.length, 1);
  assert.deepEqual(scheduleOff(world.home, world.system()), { scheduled: false, alreadyOff: true });
});

test('schedule off treats a job that is not loaded as fine and a job file that is gone', async (t) => {
  const world = makeWorld(t);
  await world.on();
  rmSync(world.plist);
  world.launchctl = () => ({ status: 3, stderr: 'Boot-out failed: 3: No such process\n' });
  assert.equal(scheduleOff(world.home, world.system()).scheduled, false);
  assert.equal(readSchedule(world.home).job, null);
});

test('schedule off removes nothing when launchctl fails for another reason', async (t) => {
  const world = makeWorld(t);
  await world.on();
  world.launchctl = () => ({ status: 1, stderr: 'Boot-out failed: 1: Operation not permitted\n' });
  assert.throws(() => scheduleOff(world.home, world.system()), /nothing was removed/);
  assert.equal(existsSync(world.plist), true);
  assert.notEqual(readSchedule(world.home).job, null);
});

test('schedule off signals only a process that is a cv-apply scheduled round', async (t) => {
  const world = makeWorld(t);
  const signals = [];
  const off = () => scheduleOff(world.home, world.system({ alive: () => true, kill: (pid, signal) => signals.push([pid, signal]) }));
  scheduled(world);
  addRun(world, { outcome: 'running', pid: 999999, endedAt: null });
  assert.equal(off().stoppedRound, true);
  assert.deepEqual(signals, [[999999, 'SIGTERM']]);
  assert.deepEqual(world.calls.find(([file]) => file === '/bin/ps')[1], ['-p', '999999', '-o', 'command=']);
  scheduled(world);
  world.ps = () => ({ status: 0, stdout: '/usr/bin/some-other-program\n' });
  assert.equal(off().stoppedRound, false);
  assert.equal(signals.length, 1);
});

test('schedule off and on other systems change nothing', async (t) => {
  const world = makeWorld(t);
  const result = scheduleOff(world.home, world.system({ platform: 'linux' }));
  assert.match(result.message, /nothing to turn off/);
  assert.deepEqual(world.calls, []);
});

test('schedule status reports the job, the next run and its problems', async (t) => {
  const world = makeWorld(t);
  await world.on();
  const healthy = scheduleStatus(world.home, world.system({ now: '2026-12-10T08:00:00.000Z' }));
  assert.equal(healthy.scheduled, true);
  assert.equal(healthy.loaded, true);
  assert.equal(healthy.nextRun, '2026-12-10 09:10');
  assert.deepEqual(healthy.problems, []);
  assert.deepEqual(world.launchctlCalls().at(-1), ['print', `gui/501/${world.label}`]);

  writeFileSync(world.plist, 'changed');
  world.launchctl = () => ({ status: 113 });
  world.plugins[0].enabled = false;
  rmSync(world.agentBrowser);
  updateDocument(world.home, 'config', (config) => { config.apply.autopilot = null; });
  const broken = scheduleStatus(world.home, world.system());
  assert.equal(broken.loaded, false);
  assert.equal(broken.nextRun, '2026-12-11 09:10');
  for (const pattern of [/was changed/, /not loaded/, /plugin is missing or disabled/, /agent-browser is no longer/, /Autopilot is off/]) {
    assert.ok(broken.problems.some((problem) => pattern.test(problem)), String(pattern));
  }
  rmSync(world.plist);
  rmSync(world.claude);
  const gone = scheduleStatus(world.home, world.system());
  assert.ok(gone.problems.some((problem) => /is missing\./.test(problem)));
  assert.ok(gone.problems.some((problem) => /claude is no longer/.test(problem)));
});

test('schedule status shows at most seven runs and nothing to check when off', (t) => {
  const world = makeWorld(t);
  for (let i = 0; i < 9; i += 1) addRun(world, {});
  const status = scheduleStatus(world.home, world.system());
  assert.equal(status.scheduled, false);
  assert.equal(status.recentRuns.length, 7);
  assert.equal(status.line, 'The daily schedule is off.');
  assert.deepEqual(world.calls, []);
});

test('the operator lookup sends one bare request and reads one line', async () => {
  const { request, calls } = fakeRequest(operator('AS64501 Other\u0007 Net\n'));
  assert.deepEqual(await lookupOperator({ request, attempts: 1 }), { asn: 64501, name: 'Other Net' });
  assert.equal(calls[0].url, NETWORK_LOOKUP_URL);
  assert.equal(NETWORK_LOOKUP_URL, 'https://ipinfo.io/org');
  assert.deepEqual(calls[0].options.headers, { accept: 'text/plain' });
  const long = await lookupOperator({ request: fakeRequest(operator(`AS1 ${'n'.repeat(300)}`)).request, attempts: 1 });
  assert.equal(long.name.length, 100);
  for (const answer of [{ status: 301 }, { status: 429 }, operator('<html>'), operator('AS1 A\nAS2 B'), operator(`AS1 ${'n'.repeat(2000)}`)]) {
    assert.equal(await lookupOperator({ request: fakeRequest(answer).request, attempts: 1 }), null);
  }
});

test('the operator lookup retries with a pause', async () => {
  const pauses = [];
  const sleep = async (ms) => pauses.push(ms);
  const recovered = await lookupOperator({ request: fakeRequest(new Error('offline'), operator()).request, sleep });
  assert.equal(recovered.asn, 64500);
  assert.deepEqual(pauses, [15000]);
  const { request, calls } = fakeRequest(new Error('offline'));
  assert.equal(await lookupOperator({ request, sleep }), null);
  assert.equal(calls.length, 5);
});

function fakeChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  for (const name of ['stdout', 'stderr']) {
    child[name] = new EventEmitter();
    child[name].destroy = () => {};
  }
  child.signals = [];
  child.kill = (signal) => {
    child.signals.push(signal);
    return true;
  };
  child.end = (code = 0) => {
    child.emit('exit', code);
    child.emit('close', code);
  };
  child.say = (event) => child.stdout.emit('data', Buffer.from(`${typeof event === 'string' ? event : JSON.stringify(event)}\n`));
  return child;
}

const RESULT = { type: 'result', subtype: 'success', is_error: false, permission_denials: [] };
const succeed = (child) => {
  child.say(RESULT);
  child.end(0);
};

function wrapper(world, { play = succeed, now = NOW, ...extra } = {}) {
  const context = { clock: now, spawns: [], child: null, tick: null, signals: new EventEmitter(), pauses: [] };
  context.at = (iso) => {
    context.clock = iso;
    context.tick();
  };
  const spawn = (file, args, options) => {
    context.spawns.push({ file, args, options });
    if (file === '/usr/bin/caffeinate') {
      const awake = new EventEmitter();
      awake.unref = () => {};
      return awake;
    }
    context.child = fakeChild();
    setImmediate(() => play(context.child, context));
    return context.child;
  };
  context.options = {
    platform: 'darwin',
    env: { ...world.env, HOME: '/home/someone', SECRET_TOKEN: 'leak' },
    exec: world.exec,
    spawn,
    request: fakeRequest(operator()).request,
    sleep: async (ms) => context.pauses.push(ms),
    every: (tick) => {
      context.tick = tick;
      return () => { context.tick = null; };
    },
    signals: context.signals,
    alive: () => false,
    now: () => context.clock,
    timeZone: TZ,
    skillDir: world.skillDir,
    nodePath: world.node,
    readState: () => readyState(),
    ...extra,
  };
  context.run = () => runSchedule(world.home, context.options);
  context.agents = () => context.spawns.filter((call) => call.file === world.claude);
  return context;
}

const lastRun = (world) => readSchedule(world.home).runs[0];

test('the wrapper does nothing and records nothing when nothing is scheduled', async (t) => {
  const world = makeWorld(t);
  const round = wrapper(world);
  assert.deepEqual(await round.run(), { exitCode: 0, outcome: null, reason: null });
  assert.equal(existsSync(join(world.home, 'schedule.json')), false);
  assert.equal(round.spawns.length, 0);
});

const SKIPS = {
  'round-running': { arrange: (world) => addRun(world, { outcome: 'running', pid: 999999, localDate: '2026-12-09' }), options: { alive: () => true } },
  'autopilot-off': { arrange: (world) => updateDocument(world.home, 'config', (config) => { config.apply.unattended = null; }) },
  'already-ran': { arrange: (world) => addRun(world, { outcome: 'failed' }) },
  'outside-hours': { options: { now: '2026-12-10T19:00:00.000Z' } },
  'setup-incomplete': { options: { readState: () => readyState({ setupComplete: false, setupBlockers: [{ reason: 'No profile.' }] }) }, detail: /No profile\./ },
  'cv-apply-busy': { arrange: (world) => acquireApplyLock(world.home, 'greenhouse:1', NOW) },
  'network-unknown': { options: { request: fakeRequest(new Error('offline')).request } },
  'other-network': { options: { request: fakeRequest(operator('AS64501 Other Net')).request }, detail: /Other Net, AS64501.*Example Net \(AS64500\)/ },
  'claude-unavailable': { arrange: (world) => { world.claudeVersion = '2.1.200'; } },
};

for (const [reason, { arrange, options = {}, detail }] of Object.entries(SKIPS)) {
  test(`the wrapper skips with ${reason} and never starts the agent`, async (t) => {
    const world = makeWorld(t);
    scheduled(world);
    arrange?.(world);
    const round = wrapper(world, options);
    assert.deepEqual(await round.run(), { exitCode: 0, outcome: 'skipped', reason });
    assert.equal(round.spawns.length, 0);
    assert.equal(lastRun(world).outcome, 'skipped');
    assert.equal(lastRun(world).reason, reason);
    if (detail) assert.match(lastRun(world).detail, detail);
  });
}

test('the wrapper checks in order, so the first failing check is the one recorded', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  updateDocument(world.home, 'config', (config) => { config.apply.unattended = null; });
  addRun(world, {});
  const round = wrapper(world, { now: '2026-12-10T20:00:00.000Z', readState: () => readyState({ setupComplete: false }) });
  assert.equal((await round.run()).reason, 'autopilot-off');
});

test('a skipped start does not block a later one the same day', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const early = wrapper(world, { now: '2026-12-10T08:00:00.000Z' });
  assert.equal((await early.run()).reason, 'outside-hours');
  const later = wrapper(world, { now: '2026-12-10T17:30:00.000Z' });
  assert.equal((await later.run()).outcome, 'finished');
  assert.equal(later.agents().length, 1);
  const again = wrapper(world, { now: '2026-12-10T17:40:00.000Z' });
  assert.equal((await again.run()).reason, 'already-ran');
});

test('a failing preflight check records check-error, logs to job.log and does not block the day', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const errorText = 'CHECK_FAILED_SECRET_REASON';
  const failed = wrapper(world, {
    readState: () => { throw new Error(errorText); },
  });
  assert.deepEqual(await failed.run(), { exitCode: 1, outcome: 'failed', reason: 'check-error' });
  assert.equal(failed.spawns.length, 0);
  const doc = readSchedule(world.home);
  assert.equal(doc.runs.length, 1);
  assert.equal(doc.runs[0].outcome, 'failed');
  assert.equal(doc.runs[0].reason, 'check-error');
  assert.equal(doc.runs[0].startedAt, NOW);
  assert.equal(doc.runs[0].endedAt, NOW);
  assert.equal(doc.runs[0].detail, 'A check before the round failed, so it did not start; schedule status and schedule/job.log in the data folder show more.');
  assert.equal(readFileSync(join(world.home, 'schedule.json'), 'utf8').includes(errorText), false);
  assert.match(readFileSync(join(world.home, 'schedule', 'job.log'), 'utf8'), new RegExp(errorText));
  const report = summary(world);
  assert.match(report.line, /did not run|failed/);
  assert.doesNotMatch(report.line, /ran .*sent/);

  const later = wrapper(world, { now: '2026-12-10T17:30:00.000Z' });
  assert.equal((await later.run()).outcome, 'finished');
  assert.equal(later.agents().length, 1);
});

test('a second start during a round is skipped', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  let second = null;
  const first = wrapper(world, {
    play: async (child) => {
      const other = wrapper(world, { alive: () => true });
      addRun(world, { outcome: 'running', pid: 999999, localDate: '2026-12-09', id: 'sr-other' });
      second = await other.run();
      assert.equal(other.spawns.length, 0);
      succeed(child);
    },
  });
  assert.equal((await first.run()).outcome, 'finished');
  assert.equal(second.reason, 'round-running');
});

test('the network check compares the AS number only and retries', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, { request: fakeRequest(new Error('asleep'), operator('AS64500 Renamed Net')).request });
  assert.equal((await round.run()).outcome, 'finished');
  assert.deepEqual(round.pauses, [15000]);
});

test('an any-network job makes no lookup', async (t) => {
  const world = makeWorld(t);
  scheduled(world, { network: null });
  const { request, calls } = fakeRequest(operator());
  assert.equal((await wrapper(world, { request }).run()).outcome, 'finished');
  assert.equal(calls.length, 0);
});

test('a finished round records what was sent, shortlisted and refused', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    play: (child) => {
      updateDocument(world.home, 'applications', (doc) => {
        doc.applications.push({ jobId: 'greenhouse:1', submittedAt: '2026-12-10T09:20:00.000Z' }, { jobId: 'greenhouse:0', submittedAt: '2026-12-09T09:20:00.000Z' });
      });
      writePrivateJson(join(world.home, 'runs', 'shortlist', 'sl-new.json'), { at: '2026-12-10T09:15:00.000Z', selectedCount: 4 });
      writePrivateJson(join(world.home, 'runs', 'shortlist', 'sl-old.json'), { at: '2026-12-09T09:15:00.000Z', selectedCount: 9 });
      child.say({ type: 'system', subtype: 'permission_denied', tool_name: 'Write', tool_use_id: 't1' });
      child.say({ type: 'assistant', message: 'AGENT-PROSE-MARKER' });
      child.say('not json AGENT-PROSE-MARKER');
      child.say({ ...RESULT, result: 'AGENT-PROSE-MARKER', permission_denials: [{ tool_name: 'Write', tool_use_id: 't1', tool_input: { content: 'AGENT-PROSE-MARKER' } }, { tool_name: 'Bash', tool_use_id: 't2' }] });
      child.say({ ...RESULT, permission_denials: [{ tool_name: 'Bash', tool_use_id: 't2' }, { tool_name: 'Bash', tool_use_id: 't3' }, { tool_name: 'bad name!', tool_use_id: 't4' }] });
      child.stderr.emit('data', Buffer.from(`auth_token=abcdefgh12345678 failed\n${'x'.repeat(100000)}`));
      child.end(0);
    },
  });
  assert.deepEqual(await round.run(), { exitCode: 0, outcome: 'finished', reason: 'done' });
  const entry = lastRun(world);
  assert.deepEqual(entry.sentJobIds, ['greenhouse:1']);
  assert.equal(entry.shortlisted, 4);
  assert.deepEqual(entry.deniedTools, [{ tool: 'Write', count: 1 }, { tool: 'Bash', count: 2 }]);
  assert.equal(entry.pid, process.pid);
  assert.ok(entry.endedAt);
  for (const path of listAll(world.home)) {
    const full = join(world.home, path);
    if (statSync(full).isFile()) assert.equal(readFileSync(full, 'utf8').includes('AGENT-PROSE-MARKER'), false, path);
  }
  const log = readFileSync(join(world.home, 'schedule', 'job.log'), 'utf8');
  assert.match(log, /redacted/);
  assert.equal(log.includes('abcdefgh12345678'), false);
  assert.ok(Buffer.byteLength(log) <= 20 * 1024 + 1);
  assert.equal(mode(join(world.home, 'schedule', 'job.log')), 0o600);
  assert.equal(mode(join(world.home, 'submissions')), 0o700);
  assert.deepEqual(round.spawns[1].args, ['-i', '-w', '4321']);
});

test('the wrapper starts no caffeinate away from macOS', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, { platform: 'linux' });
  await round.run();
  assert.equal(round.spawns.length, 1);
});

const FAILURES = {
  'a non-zero exit': (child) => child.end(1),
  'is_error': (child) => { child.say({ ...RESULT, is_error: true }); child.end(0); },
  'an error subtype': (child) => { child.say({ ...RESULT, subtype: 'error_max_turns' }); child.end(0); },
  'an agent that cannot start': (child) => { child.pid = undefined; child.emit('error', new Error('ENOENT')); },
};

for (const [name, play] of Object.entries(FAILURES)) {
  test(`the round fails on ${name}`, async (t) => {
    const world = makeWorld(t);
    scheduled(world);
    assert.deepEqual(await wrapper(world, { play }).run(), { exitCode: 1, outcome: 'failed', reason: 'agent-error' });
    assert.match(lastRun(world).detail, /sign-in/);
  });
}

test('an unexpected error closes the running entry as failed', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world);
  round.options.spawn = () => { throw new Error('boom'); };
  assert.equal((await round.run()).outcome, 'failed');
  assert.equal(lastRun(world).outcome, 'failed');
});

const ENDINGS = {
  'linkedin-warning': (world) => updateDocument(world.home, 'config', (config) => { config.apply.linkedinOff = { reason: 'verification', at: '2026-12-10T09:12:00.000Z' }; }),
  'waiting-for-user': (world) => updateDocument(world.home, 'pending', (doc) => { doc.pending.push({ jobId: 'greenhouse:1', submittedAt: '2026-12-10T09:12:00.000Z' }); }),
  'application-left-open': (world) => acquireApplyLock(world.home, 'greenhouse:1', NOW),
};

for (const [reason, arrange] of Object.entries(ENDINGS)) {
  test(`a finished round says ${reason}`, async (t) => {
    const world = makeWorld(t);
    scheduled(world);
    const round = wrapper(world, { play: (child) => { arrange(world); succeed(child); } });
    assert.deepEqual(await round.run(), { exitCode: 0, outcome: 'finished', reason });
  });
}

test('a job held for the user during the round counts as waiting, an earlier hold does not', async (t) => {
  for (const [at, reason] of [['2026-12-10T09:12:00.000Z', 'waiting-for-user'], ['2026-12-09T09:12:00.000Z', 'done']]) {
    const world = makeWorld(t);
    scheduled(world);
    const round = wrapper(world, {
      play: (child) => {
        addHold(world.home, { jobId: 'greenhouse:1', kind: 'captcha', reason: 'A human check.', now: at });
        succeed(child);
      },
    });
    assert.equal((await round.run()).reason, reason);
  }
});

for (const [reason, readiness] of [
  ['paused', { effectivePaused: true }],
  ['cap-used', { cap: { effectiveCap: 3, rawRemaining: 0 } }],
  ['nothing-to-send', { queue: { eligible: 0 } }],
]) {
  test(`a finished round says ${reason}`, async (t) => {
    const world = makeWorld(t);
    scheduled(world);
    assert.equal((await wrapper(world, { readState: () => readyState(readiness) }).run()).reason, reason);
  });
}

test('a round is stopped after 3 hours, then killed after 30 seconds', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    play: (child, context) => {
      context.at('2026-12-10T12:09:00.000Z');
      assert.deepEqual(child.signals, []);
      context.at('2026-12-10T12:10:00.000Z');
      assert.deepEqual(child.signals, ['SIGTERM']);
      context.at('2026-12-10T12:10:29.000Z');
      assert.deepEqual(child.signals, ['SIGTERM']);
      context.at('2026-12-10T12:10:30.000Z');
      assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
      child.end(null);
    },
  });
  assert.deepEqual(await round.run(), { exitCode: 0, outcome: 'stopped', reason: 'time-limit' });
});

test('a round is stopped at 19:00', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    now: '2026-12-10T18:00:00.000Z',
    play: (child, context) => {
      context.at('2026-12-10T19:00:00.000Z');
      assert.deepEqual(child.signals, ['SIGTERM']);
      child.end(143);
    },
  });
  assert.equal((await round.run()).reason, 'end-of-day');
});

test('an application in progress gets at most 5 more minutes', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    play: (child, context) => {
      acquireApplyLock(world.home, 'greenhouse:1', '2026-12-10T12:00:00.000Z');
      context.at('2026-12-10T12:10:00.000Z');
      context.at('2026-12-10T12:14:59.000Z');
      assert.deepEqual(child.signals, []);
      context.at('2026-12-10T12:15:00.000Z');
      assert.deepEqual(child.signals, ['SIGTERM']);
      child.end(143);
    },
  });
  assert.equal((await round.run()).reason, 'time-limit');
});

test('SIGTERM stops the agent at once and records the round as stopped', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    play: (child, context) => {
      acquireApplyLock(world.home, 'greenhouse:1', NOW);
      context.signals.emit('SIGTERM');
      context.signals.emit('SIGTERM');
      assert.deepEqual(child.signals, ['SIGTERM']);
      child.end(143);
    },
  });
  assert.deepEqual(await round.run(), { exitCode: 0, outcome: 'stopped', reason: 'signal' });
  assert.equal(round.signals.listenerCount('SIGTERM'), 0);
});

test('a child that exits without closing its pipes still ends the round', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    play: (child, context) => {
      child.say(RESULT);
      child.emit('exit', 0);
      context.at('2026-12-10T09:10:10.000Z');
    },
  });
  assert.equal((await round.run()).outcome, 'finished');
});

test('schedule off during a round keeps the job cleared', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const round = wrapper(world, {
    play: (child) => {
      scheduleOff(world.home, world.system());
      succeed(child);
    },
  });
  await round.run();
  assert.equal(readSchedule(world.home).job, null);
  assert.equal(lastRun(world).outcome, 'finished');
});

test('job.log is cut to its last 256 KB and keeps the same file', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const log = join(world.home, 'schedule', 'job.log');
  mkdirSync(join(world.home, 'schedule'), { mode: 0o700 });
  writeFileSync(log, `${'a'.repeat(MAX_JOB_LOG_BYTES)}THE-END`, { mode: 0o600 });
  const inode = statSync(log).ino;
  await wrapper(world, { now: '2026-12-10T20:00:00.000Z' }).run();
  assert.equal(statSync(log).size, MAX_JOB_LOG_BYTES);
  assert.equal(statSync(log).ino, inode);
  assert.ok(readFileSync(log, 'utf8').endsWith('THE-END'));
});

test('a stream line over the bound is dropped and reading goes on', () => {
  const stream = readAgentStream();
  const event = (id) => `${JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: id })}\n`;
  stream.write(Buffer.from(`{"type":"result","is_error":true,"pad":"${'a'.repeat(MAX_STREAM_LINE)}`));
  stream.write(Buffer.from('"}\n'));
  const half = event('t1');
  stream.write(Buffer.from(half.slice(0, 10)));
  stream.write(Buffer.from(half.slice(10)));
  assert.deepEqual(stream.summary(), { isError: false, subtype: null, deniedTools: [{ tool: 'Bash', count: 1 }] });
});

test('the agent command is narrow and carries the checker only in its own settings', () => {
  const env = { HOME: '/h', USER: 'u', PATH: '/bin', CLAUDE_CONFIG_DIR: '/cfg', CV_APPLY_HOME: '/data', ANTHROPIC_API_KEY: 'x', SECRET_TOKEN: 'y' };
  const command = buildAgentCommand({ claudePath: '/c/claude', nodePath: '/n/node', skillDir: '/s k', home: '/data', env });
  const { args } = command;
  assert.equal(command.file, '/c/claude');
  assert.equal(command.cwd, '/data/schedule/work');
  assert.deepEqual(args.slice(0, 2), ['-p', 'run a cv-apply autopilot run']);
  const valueOf = (flag) => args[args.indexOf(flag) + 1];
  assert.ok(args.includes('--restricted'));
  assert.ok(args.includes('--no-chrome'));
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--verbose'));
  assert.equal(valueOf('--permission-mode'), 'dontAsk');
  assert.equal(valueOf('--permission-prompts'), 'none');
  assert.equal(valueOf('--output-format'), 'stream-json');
  assert.equal(valueOf('--plugin-dir'), '/s k');
  assert.equal(valueOf('--tools'), 'Bash,Read,Agent,Skill,ToolSearch');
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '--add-dir'), ['/s k', '/data/submissions']);
  assert.doesNotMatch(args.join('\n'), /bypass|dangerously|acceptEdits/i);
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
  assert.equal(allowed.some((rule) => /^Bash/.test(rule) || rule === '*'), false);
  assert.ok(allowed.every((rule) => /^(Skill\(cv-apply:cv-apply\)|Agent\(cv-apply-reviewer\)|mcp__plugin_cv-apply_cvbuilderkit__[a-z_]+)$/.test(rule)));
  const denied = args.slice(args.indexOf('--disallowedTools') + 1);
  assert.ok(denied.includes('Agent(general-purpose)'));
  assert.ok(denied.includes('Bash(*--switch*)'));
  assert.ok(denied.includes('Read(//data/submissions/**/*.json)'));
  assert.ok(denied.includes('Read(//data/submissions/**/*.txt)'));
  assert.deepEqual(JSON.parse(valueOf('--settings')), {
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '/n/node', args: ['/s k/scripts/cv-apply.mjs', 'schedule', 'approve'], timeout: 30, onFailure: 'block' }] }] },
  });
  assert.equal(args.filter((arg) => arg.includes('PreToolUse')).length, 1);
  assert.ok(valueOf('--append-system-prompt').includes('node "/s k/scripts/cv-apply.mjs"'));
  assert.deepEqual(command.env, {
    HOME: '/h',
    USER: 'u',
    PATH: '/bin',
    CLAUDE_CONFIG_DIR: '/cfg',
    CV_APPLY_HOME: '/data',
    BASH_DEFAULT_TIMEOUT_MS: '2100000',
    BASH_MAX_TIMEOUT_MS: '2100000',
    BASH_MAX_OUTPUT_LENGTH: '150000',
    CV_APPLY_SCHEDULED_RUN: '1',
  });
});

function launcherWorld(t, plugins) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const install = join(dir, 'plugin');
  const marker = join(dir, 'started');
  mkdirSync(join(install, 'scripts'), { recursive: true });
  writeFileSync(join(install, 'scripts', 'cv-apply.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));\nprocess.exitCode = 7;\n`);
  const list = JSON.stringify(plugins(install));
  const claude = executable(join(dir, 'claude'), `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(list)});\n`);
  const result = spawnSync(process.execPath, [launcherSource, claude, PLUGIN_ID], { encoding: 'utf8' });
  return { result, started: existsSync(marker) ? readFileSync(marker, 'utf8') : null };
}

test('the launcher runs the enabled plugin and forwards its exit code', (t) => {
  const { result, started } = launcherWorld(t, (install) => [{ id: 'other@x', enabled: true, installPath: '/nowhere' }, { id: PLUGIN_ID, enabled: true, installPath: install }]);
  assert.equal(result.status, 7, result.stderr);
  assert.equal(started, 'schedule run');
});

for (const [name, plugins] of Object.entries({
  'a missing plugin': () => [{ id: 'other@x', enabled: true, installPath: '/nowhere' }],
  'a disabled plugin': (install) => [{ id: PLUGIN_ID, enabled: false, installPath: install }],
})) {
  test(`the launcher starts nothing with ${name}`, (t) => {
    const { result, started } = launcherWorld(t, plugins);
    assert.equal(result.status, 0);
    assert.equal(started, null);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim().split('\n').length, 1);
    assert.doesNotMatch(result.stderr, /other@x|nowhere/);
  });
}

const summary = (world, now = '2026-12-10T12:00:00.000Z', extra = {}) => scheduleSummary(world.home, { now, timeZone: TZ, alive: () => false, ...extra });

test('the report line says whether the daily round ran', (t) => {
  const world = makeWorld(t);
  assert.equal(summary(world).line, 'The daily schedule is off.');
  scheduled(world);
  addRun(world, { sentJobIds: ['a', 'b'] });
  addRun(world, { outcome: 'skipped', reason: 'already-ran', detail: 'A round already ran today.' });
  const ran = summary(world);
  assert.equal(ran.state, 'ran');
  assert.equal(ran.line, 'The daily round ran today at 09:10 and sent 2 applications.');
  assert.equal(ran.lastRun.outcome, 'finished');
  assert.equal(ran.on, true);
  assert.equal(ran.time, '09:10');
});

test('the report line covers skipped, missed, not yet due, running and interrupted rounds', (t) => {
  const world = makeWorld(t);
  scheduled(world, { enabledAt: '2026-12-08T08:00:00.000Z' });
  assert.equal(summary(world, '2026-12-10T09:20:00.000Z').state, 'waiting');
  const missed = summary(world);
  assert.equal(missed.line, 'The daily round set for 09:10 did not start today; the Mac may have been off, asleep or signed out, and schedule status shows whether something is wrong with the job.');
  assert.deepEqual(missed.missedDates, ['2026-12-10', '2026-12-09', '2026-12-08']);
  addRun(world, { outcome: 'skipped', reason: 'other-network', detail: 'This Mac was on another network (Other Net, AS64501).' });
  const skipped = summary(world);
  assert.equal(skipped.line, 'The daily round did not run today: this Mac was on another network (Other Net, AS64501).');
  assert.deepEqual(skipped.missedDates, ['2026-12-09', '2026-12-08']);
  addRun(world, { outcome: 'running', pid: 999999, endedAt: null });
  assert.equal(summary(world).state, 'interrupted');
  assert.match(summary(world).line, /was interrupted/);
  assert.equal(summary(world, undefined, { alive: () => true }).state, 'running');
});

test('a schedule turned on after today\'s time has not missed today', (t) => {
  const world = makeWorld(t);
  scheduled(world, { enabledAt: '2026-12-10T11:00:00.000Z' });
  assert.deepEqual(summary(world).missedDates, []);
});

test('the report still works when the schedule record cannot be read', (t) => {
  const world = makeWorld(t);
  for (const content of ['{broken', JSON.stringify({ schemaVersion: 9, job: null, runs: [] })]) {
    writeFileSync(join(world.home, 'schedule.json'), content, { mode: 0o600 });
    const report = reportAutopilot(world.home, { now: NOW, timeZone: TZ });
    assert.equal(report.schedule.state, 'unreadable');
    assert.match(report.schedule.line, /cannot be read/);
    assert.throws(() => scheduleStatus(world.home, world.system()), UserError);
    assert.throws(() => scheduleOff(world.home, world.system()), UserError);
  }
});

test('schedule wait waits until the given time and refuses a long or bad one', async () => {
  const pauses = [];
  const sleep = async (ms) => pauses.push(ms);
  assert.equal((await scheduleWait({ until: '2026-12-10T09:30:00Z', now: NOW, sleep })).waitedMs, 20 * 60 * 1000);
  assert.equal((await scheduleWait({ until: '2026-12-10T09:00:00Z', now: NOW, sleep })).waitedMs, 0);
  assert.deepEqual(pauses, [20 * 60 * 1000]);
  await assert.rejects(scheduleWait({ until: '2026-12-10T09:41:00Z', now: NOW, sleep }), /at most 30 minutes/);
  for (const until of [undefined, 'soon', '10', '2026-12-10']) await assert.rejects(scheduleWait({ until, now: NOW, sleep }), UserError);
});

test('the CLI handles the schedule commands without reaching the real system', (t) => {
  const world = makeWorld(t);
  const env = {
    ...process.env,
    CV_APPLY_HOME: world.home,
    CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser',
    CV_APPLY_LAUNCHCTL: '/nonexistent/launchctl',
    CV_APPLY_LAUNCH_AGENTS_DIR: world.agents,
    CV_APPLY_CLAUDE: '/nonexistent/claude',
    TZ: 'UTC',
  };
  delete env.CV_APPLY_SCHEDULED_RUN;
  const cli = (...args) => spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', env });
  const on = cli('schedule', 'on', '--time', '09:10');
  assert.equal(on.status, 0, on.stderr);
  assert.equal(JSON.parse(on.stdout).scheduled, false);
  assert.equal(JSON.parse(cli('schedule', 'status').stdout).scheduled, false);
  assert.equal(cli('schedule', 'run').status, 0);
  assert.equal(cli('schedule', 'wait', '--until', '2020-01-01T00:00:00Z').status, 0);
  for (const args of [['status', '--time', '09:00'], ['schedule', 'off', '--any-network'], ['schedule', 'status', '--until', 'x'], ['schedule', 'nope']]) {
    assert.equal(cli(...args).status, 2, args.join(' '));
  }
  assert.equal(JSON.parse(cli('autopilot', 'off').stdout).schedule, undefined);
  scheduled(world);
  assert.match(JSON.parse(cli('autopilot', 'off').stdout).schedule, /schedule off removes the job/);
});

test('the check command differs from the real round only in prompt, system prompt, hook arg and env flag', () => {
  const env = { HOME: '/h', USER: 'u', PATH: '/bin', CLAUDE_CONFIG_DIR: '/cfg', CV_APPLY_HOME: '/data', SECRET_TOKEN: 'y' };
  const real = buildAgentCommand({ claudePath: '/c/claude', nodePath: '/n/node', skillDir: '/s k', home: '/data', env });
  const check = buildAgentCommand({ claudePath: '/c/claude', nodePath: '/n/node', skillDir: '/s k', home: '/data', env, check: true });
  assert.equal(check.file, real.file);
  assert.equal(check.cwd, real.cwd);
  assert.equal(check.args.length, real.args.length);
  const promptValue = real.args.indexOf('-p') + 1;
  const sysValue = real.args.indexOf('--append-system-prompt') + 1;
  const settingsValue = real.args.indexOf('--settings') + 1;
  for (let i = 0; i < real.args.length; i += 1) {
    if (i === promptValue || i === sysValue || i === settingsValue) continue;
    assert.equal(check.args[i], real.args[i], `arg ${i}`);
  }
  assert.notEqual(check.args[promptValue], real.args[promptValue]);
  assert.notEqual(check.args[sysValue], real.args[sysValue]);
  assert.deepEqual(JSON.parse(check.args[settingsValue]), {
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '/n/node', args: ['/s k/scripts/cv-apply.mjs', 'schedule', 'approve', 'check'], timeout: 30, onFailure: 'block' }] }] },
  });
  assert.deepEqual(check.env, { ...real.env, CV_APPLY_SCHEDULED_CHECK: '1' });
});

function checkEvents(world, overrides = {}) {
  const scriptPath = join(world.skillDir, 'scripts', 'cv-apply.mjs');
  const docPath = join(world.skillDir, 'references', 'autopilot.md');
  const initTools = overrides.initTools ?? ['Task', 'Bash', 'Read', 'Skill', 'ToolSearch', ...SCHEDULED_CONNECTOR_TOOLS];
  const events = [
    { type: 'system', subtype: 'init', tools: initTools, mcp_servers: [{ name: 'plugin:cv-apply:cvbuilderkit', status: 'connected' }], skills: [SKILL_NAME], agents: [REVIEWER_AGENT] },
  ];
  const addCall = (id, name, input, result) => {
    events.push({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name, input }] } });
    events.push({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, ...result }] }, ...(result.tool_use_result ? { tool_use_result: result.tool_use_result } : {}) });
  };
  if (overrides.status !== false) {
    addCall('c1', 'Bash', { command: `node "${scriptPath}" status --browser agent-browser` }, { is_error: false, content: '{"initialized":true}', ...(overrides.status ?? {}) });
  }
  if (overrides.account !== false) {
    addCall('c2', 'Bash', { command: `node "${scriptPath}" apply account <<'JSON'\n{"account":{"email":"check@example.com"}}\nJSON` }, { is_error: false, content: '{"bound":false}', ...(overrides.account ?? {}) });
  }
  if (overrides.help !== false) {
    addCall('c3', 'Bash', { command: `node "${scriptPath}" --help` }, { is_error: true, content: `PreToolUse:Bash hook error: ${REFUSED_COMMAND_REASON}`, ...(overrides.help ?? {}) });
  }
  if (overrides.toolSearch !== false) {
    const matches = overrides.toolSearchMatches ?? SCHEDULED_CONNECTOR_TOOLS;
    addCall('c4', 'ToolSearch', { query: `select:${SCHEDULED_CONNECTOR_TOOLS.join(',')}` }, {
      content: matches.map((tool_name) => ({ type: 'tool_reference', tool_name })),
      tool_use_result: { matches },
      ...(overrides.toolSearch ?? {}),
    });
  }
  if (overrides.listCvs !== false) {
    addCall('c5', `${CONNECTOR_PREFIX}list_cvs`, {}, { content: [{ type: 'text', text: '{"account":{"email":"check@example.com"},"cvs":[]}' }], ...(overrides.listCvs ?? {}) });
  }
  if (overrides.reviewer !== false) {
    addCall('c6', 'Agent', { subagent_type: REVIEWER_AGENT, prompt: 'ready' }, { content: [{ type: 'text', text: 'ready' }], tool_use_result: { status: 'completed' }, ...(overrides.reviewer ?? {}) });
  }
  if (overrides.reading !== false) {
    addCall('c7', 'Read', { file_path: docPath, limit: 5 }, { content: '# Autopilot', ...(overrides.reading ?? {}) });
  }
  if (overrides.skill !== false) {
    addCall('c8', 'Skill', { skill: SKILL_NAME }, { content: `Launching skill: ${SKILL_NAME}`, tool_use_result: { success: true, commandName: SKILL_NAME }, ...(overrides.skill ?? {}) });
  }
  if (overrides.extraEvents) events.push(...overrides.extraEvents);
  if (overrides.result !== false) {
    events.push({ ...RESULT, ...(overrides.result ?? {}) });
  }
  return events;
}

function checkRunner(world, { events, play, now = NOW, ...extra } = {}) {
  const ctx = wrapper(world, {
    now,
    play: play ?? ((child) => {
      for (const ev of events ?? checkEvents(world)) child.say(ev);
      child.end(0);
    }),
    ...extra,
  });
  ctx.check = () => runScheduleCheck(world.home, { ...ctx.options, execPath: world.node });
  return ctx;
}

test('a passing check records lastCheck without adding to runs and uses jobPath', async (t) => {
  const world = makeWorld(t);
  world.env = { ...world.env, PATH: `${world.env.PATH}:/custom/extra/bin` };
  scheduled(world);
  const runner = checkRunner(world);
  const result = await runner.check();
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.scheduled, true);
  assert.deepEqual(result.wouldSkipNow, []);
  assert.equal(result.line, 'The check passed: this Mac can start the daily round. Nothing was opened, filled or sent.');
  assert.equal(result.items.length, 9);
  assert.ok(result.items.every((item) => item.state === 'passed'));
  const doc = readSchedule(world.home);
  assert.deepEqual(doc.runs, []);
  assert.equal(doc.lastCheck.ok, true);
  assert.equal(runner.agents()[0].options.env.PATH, jobPath({ nodePath: world.node, claudePath: world.claude, agentBrowserPath: world.agentBrowser }));
  assert.equal(runner.agents()[0].options.env.PATH.includes('/custom/extra/bin'), false);
});

test('connector-tools passes when ToolSearch supplies tools missing from init', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const events = checkEvents(world, { initTools: ['Task', 'Bash', 'Read', 'Skill', 'ToolSearch'] });
  const result = await checkRunner(world, { events }).check();
  assert.equal(result.exitCode, 0);
  assert.equal(result.items.find((i) => i.id === 'connector-tools').state, 'passed');
});

for (const [label, itemId, expectedState, arrange] of [
  ['start fails on non-zero exit', 'start', 'failed', (world) => ({
    play: (child) => {
      child.say(checkEvents(world)[0]);
      child.end(1);
    },
  })],
  ['tools fails when a built-in tool is missing', 'tools', 'failed', (world) => ({
    events: checkEvents(world, { initTools: ['Task', 'Read', 'Skill', 'ToolSearch', ...SCHEDULED_CONNECTOR_TOOLS] }),
  })],
  ['connector-tools fails when one tool is missing', 'connector-tools', 'failed', (world) => ({
    events: checkEvents(world, {
      initTools: ['Task', 'Bash', 'Read', 'Skill', 'ToolSearch'],
      toolSearchMatches: SCHEDULED_CONNECTOR_TOOLS.slice(1),
    }),
  })],
  ['connector-tools fails with /mcp hint when all are missing', 'connector-tools', 'failed', (world) => ({
    events: checkEvents(world, {
      initTools: ['Task', 'Bash', 'Read', 'Skill', 'ToolSearch'],
      toolSearchMatches: [],
    }),
  })],
  ['connector-call fails on error', 'connector-call', 'failed', (world) => ({
    events: checkEvents(world, { listCvs: { is_error: true, content: 'sign in needed' } }),
  })],
  ['connector-call is not-tried when skipped', 'connector-call', 'not-tried', (world) => ({
    events: checkEvents(world, { listCvs: false }),
  })],
  ['allowed-commands fails when an allowed command errors', 'allowed-commands', 'failed', (world) => ({
    events: checkEvents(world, { account: { is_error: true, content: 'failed' } }),
  })],
  ['allowed-commands is not-tried when one was skipped', 'allowed-commands', 'not-tried', (world) => ({
    events: checkEvents(world, { account: false }),
  })],
  ['refused-command fails when refused without hook reason', 'refused-command', 'failed', (world) => ({
    events: checkEvents(world, { help: { is_error: true, content: 'Permission denied by mode' } }),
  })],
  ['refused-command fails when --help ran without error', 'refused-command', 'failed', (world) => ({
    events: checkEvents(world, { help: { is_error: false, content: 'Usage: cv-apply' } }),
  })],
  ['refused-command fails when one --help is refused and another runs without error', 'refused-command', 'failed', (world) => ({
    events: checkEvents(world, {
      extraEvents: [
        { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'c3b', name: 'Bash', input: { command: `node "${join(world.skillDir, 'scripts', 'cv-apply.mjs')}" --help` } }] } },
        { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'c3b', is_error: false, content: 'Usage: cv-apply' }] } },
      ],
    }),
  })],
  ['refused-command is not-tried when skipped', 'refused-command', 'not-tried', (world) => ({
    events: checkEvents(world, { help: false }),
  })],
  ['reviewer fails on error', 'reviewer', 'failed', (world) => ({
    events: checkEvents(world, { reviewer: { is_error: true } }),
  })],
  ['reviewer is not-tried when skipped', 'reviewer', 'not-tried', (world) => ({
    events: checkEvents(world, { reviewer: false }),
  })],
  ['reading fails on error', 'reading', 'failed', (world) => ({
    events: checkEvents(world, { reading: { is_error: true } }),
  })],
  ['reading is not-tried when skipped', 'reading', 'not-tried', (world) => ({
    events: checkEvents(world, { reading: false }),
  })],
  ['skill fails on error', 'skill', 'failed', (world) => ({
    events: checkEvents(world, { skill: { is_error: true } }),
  })],
  ['skill is not-tried when skipped', 'skill', 'not-tried', (world) => ({
    events: checkEvents(world, { skill: false }),
  })],
]) {
  test(`schedule check item judgment: ${label}`, async (t) => {
    const world = makeWorld(t);
    scheduled(world);
    const result = await checkRunner(world, arrange(world)).check();
    assert.equal(result.exitCode, 1);
    assert.equal(result.ok, false);
    const item = result.items.find((entry) => entry.id === itemId);
    assert.equal(item.state, expectedState);
    assert.match(result.line, /^The check found a problem: /);
  });
}

test('schedule check reports outside-hours as a finding and still exits 0', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const result = await checkRunner(world, { now: '2026-12-10T20:00:00.000Z' }).check();
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.deepEqual(result.wouldSkipNow, ['it is outside 09:00-19:00']);
  assert.match(result.line, /A round started now would be skipped because it is outside 09:00-19:00\.$/);
});

test('schedule check works with no job, does one operator lookup, and leaves job null', async (t) => {
  const world = makeWorld(t);
  const { request, calls } = fakeRequest(new Error('offline'));
  const result = await checkRunner(world, { request }).check();
  assert.equal(result.exitCode, 0);
  assert.equal(result.scheduled, false);
  assert.equal(calls.length, 1);
  assert.ok(result.wouldSkipNow.includes('the network operator could not be looked up'));
  assert.equal(readSchedule(world.home).job, null);

  scheduled(world, { network: null });
  const anyNet = fakeRequest(operator());
  const anyRes = await checkRunner(world, { request: anyNet.request }).check();
  assert.equal(anyRes.exitCode, 0);
  assert.equal(anyNet.calls.length, 0);
});

test('a check followed by a same-day round keeps runs and missedDates identical', async (t) => {
  const worldA = makeWorld(t);
  scheduled(worldA, { enabledAt: '2026-12-08T08:00:00.000Z' });
  await checkRunner(worldA).check();
  const roundA = await wrapper(worldA).run();

  const worldB = makeWorld(t);
  scheduled(worldB, { enabledAt: '2026-12-08T08:00:00.000Z' });
  const roundB = await wrapper(worldB).run();

  assert.deepEqual(roundA, roundB);
  assert.equal(readSchedule(worldA.home).runs.length, 1);
  assert.deepEqual(summary(worldA).missedDates, summary(worldB).missedDates);
});

test('schedule status returns lastCheck with and without a job, and ignores malformed lastCheck', async (t) => {
  const world = makeWorld(t);
  await checkRunner(world).check();
  const offStatus = scheduleStatus(world.home, world.system({ now: NOW }));
  assert.equal(offStatus.scheduled, false);
  assert.equal(offStatus.lastCheck.ok, true);

  await world.on();
  const onStatus = scheduleStatus(world.home, world.system({ now: NOW }));
  assert.equal(onStatus.scheduled, true);
  assert.equal(onStatus.lastCheck.ok, true);

  for (const bad of ['broken', { ok: true }, { at: 'not-a-date', ok: true, line: 'x', items: [], wouldSkipNow: [] }]) {
    updateSchedule(world.home, (doc) => { doc.lastCheck = bad; });
    assert.doesNotThrow(() => readSchedule(world.home));
    assert.equal(scheduleStatus(world.home, world.system({ now: NOW })).lastCheck, null);
  }
  assert.equal((await wrapper(world).run()).outcome, 'finished');
});

test('schedule check refuses to spawn on old Claude Code or unsafe paths', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  world.claudeVersion = '2.1.294 (Claude Code)';
  const oldRunner = checkRunner(world);
  const oldRes = await oldRunner.check();
  assert.equal(oldRes.exitCode, 1);
  assert.equal(oldRunner.spawns.length, 0);
  assert.equal(oldRes.items[0].state, 'failed');
  assert.ok(oldRes.items.slice(1).every((item) => item.state === 'not-tried'));

  world.claudeVersion = '2.1.357 (Claude Code)';
  const oddClaude = executable(join(world.dir, 'od$d', 'claude'));
  scheduled(world, { claudePath: oddClaude });
  const oddRunner = checkRunner(world);
  const oddRes = await oddRunner.check();
  assert.equal(oddRes.exitCode, 1);
  assert.equal(oddRunner.spawns.length, 0);
  assert.equal(oddRes.items[0].state, 'failed');
});

test('schedule check stops at 8 minutes and ignores signal saves', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  acquireApplyLock(world.home, 'greenhouse:1', NOW);
  const timed = checkRunner(world, {
    play: (child, ctx) => {
      ctx.at('2026-12-10T09:17:59.000Z');
      assert.deepEqual(child.signals, []);
      ctx.at('2026-12-10T09:18:00.000Z');
      assert.deepEqual(child.signals, ['SIGTERM']);
      child.end(143);
    },
  });
  const res = await timed.check();
  assert.equal(res.exitCode, 1);
  assert.match(res.items[0].line, /8 minutes/);
  assert.equal(readSchedule(world.home).lastCheck.ok, false);

  updateSchedule(world.home, (doc) => { doc.lastCheck = { at: NOW, ok: true, line: 'kept', items: [], wouldSkipNow: [] }; });
  const signalled = checkRunner(world, {
    play: (child, ctx) => {
      ctx.signals.emit('SIGTERM');
      child.end(143);
    },
  });
  const sigRes = await signalled.check();
  assert.equal(sigRes.exitCode, 1);
  assert.equal(readSchedule(world.home).lastCheck.line, 'kept');
});

test('schedule check stores and prints no model text, CV text or account text', async (t) => {
  const world = makeWorld(t);
  scheduled(world);
  const events = checkEvents(world, {
    listCvs: { content: [{ type: 'text', text: '{"account":{"email":"SECRET_ACCOUNT_MARKER"},"cvs":[{"title":"SECRET_CV_MARKER"}]}' }] },
    extraEvents: [
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'SECRET_MODEL_MARKER' }] } },
    ],
    result: { result: 'SECRET_MODEL_MARKER' },
  });
  const result = await checkRunner(world, { events }).check();
  assert.equal(result.exitCode, 0);
  const serialized = JSON.stringify(result);
  for (const marker of ['SECRET_MODEL_MARKER', 'SECRET_CV_MARKER', 'SECRET_ACCOUNT_MARKER']) {
    assert.equal(serialized.includes(marker), false, marker);
    for (const path of listAll(world.home)) {
      const full = join(world.home, path);
      if (statSync(full).isFile()) assert.equal(readFileSync(full, 'utf8').includes(marker), false, `${path}: ${marker}`);
    }
  }
});
