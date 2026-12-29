import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatLocalTime, localDateOf, systemTimeZone } from './apply-limits.mjs';
import { applySettings, compareVersions, parseAgentBrowserVersion } from './settings.mjs';
import { UserError, assertSafeFile, assertSafeHome, assertSafeSubpath, homeId, processAlive, readDocument, withLock } from './store.mjs';

export const SCHEDULE_FILE = 'schedule.json';
export const SCHEDULE_DIR = 'schedule';
export const LABEL_PREFIX = 'com.cvbuilderkit.cv-apply.daily.';
export const NETWORK_LOOKUP_URL = 'https://ipinfo.io/org';
export const MIN_CLAUDE_VERSION = '2.1.295';
export const MAX_RUNS = 60;

const SCHEMA = 1;
const LOOKUP_TIMEOUT_MS = 5000;
const LOOKUP_MAX_BYTES = 1024;
const MISSED_AFTER_MS = 15 * 60 * 1000;
const LOOK_BACK_DAYS = 7;
const RECENT_RUNS = 7;
const MAX_WAIT_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_PATTERN = /^\d{2}:\d{2}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export const UNSAFE_PATH = /["'\\$`!\p{Cc}]/u;
const SYSTEM_PATH = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const ROUND_PROCESS = /cv-apply\.mjs schedule run(\s|$)/;
const NOT_LOADED = /No such process|Could not find (specified )?service/i;
const NOTABLE_REASONS = ['linkedin-warning', 'waiting-for-user', 'application-left-open'];

const MANUAL_STEPS = Object.freeze([
  'Claude Code: create a scheduled task with /schedule or /loop and the prompt "run a cv-apply autopilot run", on the computer where cv-apply and agent-browser are installed.',
  'Codex or Antigravity: add an automation or a cron entry that starts the agent with that prompt in a non-interactive mode.',
  'Run it once a day; LinkedIn applications go out only between 09:00 and 19:00, other sites at any hour.',
]);

export function instant(now) {
  if (typeof now === 'function') return now();
  return now ?? new Date().toISOString();
}

export function delay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

export function runFile(file, args, options = {}) {
  return spawnSync(file, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, ...options });
}

export function skillFolder() {
  return realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
}

function realOf(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isExecutable(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(name, env) {
  return String(env.PATH ?? '').split(delimiter)
    .filter((folder) => isAbsolute(folder))
    .map((folder) => join(folder, name))
    .find(isExecutable) ?? null;
}

function findTool(name, override, env) {
  if (!override) return findExecutable(name, env);
  return isExecutable(override) ? resolve(override) : null;
}

function nodeFor(env, execPath) {
  const found = findExecutable('node', env);
  return found && realOf(found) === realOf(execPath) ? found : execPath;
}

function listPlugins(claudePath, exec, env) {
  const result = exec(claudePath, ['plugin', 'list', '--json'], { env, cwd: homedir() });
  if (result.error || result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function findOwnPlugin(plugins, skillDir) {
  const parent = dirname(realOf(skillDir) ?? skillDir);
  return (plugins ?? []).find((item) => {
    if (!item || item.enabled !== true || typeof item.id !== 'string' || !item.id.startsWith('cv-apply@')) return false;
    const installed = typeof item.installPath === 'string' ? realOf(item.installPath) : null;
    return installed !== null && dirname(installed) === parent;
  }) ?? null;
}

export function findInstalledPlugin(claudePath, skillDir, exec = runFile, env = process.env) {
  return findOwnPlugin(listPlugins(claudePath, exec, env), skillDir);
}

export function findScheduleTools(env = process.env, execPath = process.execPath) {
  return {
    claudePath: findTool('claude', env.CV_APPLY_CLAUDE, env),
    nodePath: nodeFor(env, execPath),
    agentBrowserPath: findTool('agent-browser', env.CV_APPLY_AGENT_BROWSER, env),
  };
}

export function claudeSupported(claudePath, exec, env = process.env) {
  const result = exec(claudePath, ['--version'], { env });
  const version = result.error || result.status !== 0 ? null : parseAgentBrowserVersion(result.stdout);
  return version !== null && compareVersions(version, MIN_CLAUDE_VERSION) >= 0;
}

export function ensurePrivateDirectory(home, relativePath) {
  assertSafeHome(home);
  const path = join(home, relativePath);
  try {
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o700);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  return assertSafeSubpath(home, relativePath, { label: relativePath }).realPath;
}

function writePrivate(folder, name, content) {
  const target = join(folder, name);
  if (lstatSync(target, { throwIfNoEntry: false })) assertSafeFile(target, { label: name });
  const tmp = join(folder, `${name}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    assertSafeFile(tmp, { label: `${name} temporary file` });
    renameSync(tmp, target);
    assertSafeFile(target, { label: name });
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function emptySchedule() {
  return { schemaVersion: SCHEMA, job: null, runs: [] };
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validJob(job) {
  if (job === null) return true;
  if (!isObject(job)) return false;
  if (!['time', 'enabledAt', 'label', 'plistPath', 'claudePath', 'nodePath', 'pluginId'].every((key) => typeof job[key] === 'string' && job[key] !== '')) return false;
  if (!TIME_PATTERN.test(job.time) || Number.isNaN(Date.parse(job.enabledAt))) return false;
  return job.network === null || (isObject(job.network) && Number.isSafeInteger(job.network.asn) && typeof job.network.name === 'string');
}

function validRun(run) {
  return isObject(run) && ['id', 'localDate', 'startedAt', 'outcome'].every((key) => typeof run[key] === 'string') && !Number.isNaN(Date.parse(run.startedAt));
}

export function readSchedule(home) {
  const path = join(home, SCHEDULE_FILE);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (lstatSync(home, { throwIfNoEntry: false })) assertSafeHome(home);
    return emptySchedule();
  }
  const { realPath: homeReal } = assertSafeHome(home);
  const { realPath } = assertSafeFile(path, { label: SCHEDULE_FILE, parentRealPath: homeReal });
  const recover = `move ${path} away, run schedule off, then schedule on again`;
  let doc;
  try {
    doc = JSON.parse(readFileSync(realPath, 'utf8'));
  } catch {
    throw new UserError(`${SCHEDULE_FILE} is not valid JSON; ${recover}.`);
  }
  if (isObject(doc) && Number.isInteger(doc.schemaVersion) && doc.schemaVersion > SCHEMA) {
    throw new UserError(`${SCHEDULE_FILE} uses schemaVersion ${doc.schemaVersion}, newer than this skill supports (${SCHEMA}); update the skill.`);
  }
  if (!isObject(doc) || doc.schemaVersion !== SCHEMA || !validJob(doc.job) || !Array.isArray(doc.runs) || !doc.runs.every(validRun)) {
    throw new UserError(`${SCHEDULE_FILE} is damaged; ${recover}.`);
  }
  return doc;
}

export function updateSchedule(home, mutate) {
  return withLock(home, () => {
    const doc = readSchedule(home);
    const result = mutate(doc);
    doc.runs = doc.runs.slice(0, MAX_RUNS);
    const { realPath } = assertSafeHome(home);
    writePrivate(realPath, SCHEDULE_FILE, `${JSON.stringify(doc, null, 2)}\n`);
    return result;
  });
}

export function saveCheck(home, check) {
  return updateSchedule(home, (doc) => {
    doc.lastCheck = check;
  });
}

export function parseOperator(body) {
  const text = String(body).trim();
  const match = /[\r\n]/.test(text) ? null : /^AS(\d{1,10})\s+(.+)$/.exec(text);
  if (!match) return null;
  const name = match[2].replace(/\p{Cc}/gu, '').slice(0, 100).trim();
  return name ? { asn: Number(match[1]), name } : null;
}

function requestOperator(request) {
  return new Promise((done) => {
    let settled = false;
    let timer = null;
    let client = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client?.destroy();
      done(value);
    };
    try {
      client = request(NETWORK_LOOKUP_URL, { headers: { accept: 'text/plain' }, agent: false }, (response) => {
        if (response.statusCode !== 200) {
          finish(null);
          return;
        }
        const chunks = [];
        let total = 0;
        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > LOOKUP_MAX_BYTES) finish(null);
          else chunks.push(Buffer.from(chunk));
        });
        response.on('error', () => finish(null));
        response.on('end', () => finish(parseOperator(Buffer.concat(chunks).toString('utf8'))));
      });
      client.on('error', () => finish(null));
    } catch {
      finish(null);
    }
    if (!settled) timer = setTimeout(() => finish(null), LOOKUP_TIMEOUT_MS);
  });
}

export async function lookupOperator({ request = https.get, sleep = delay, attempts = 5, pauseMs = 15000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const found = await requestOperator(request);
    if (found) return found;
    if (attempt < attempts) await sleep(pauseMs);
  }
  return null;
}

function xml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
}

function unxml(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name]);
}

export function renderPlist({ label, programArguments, path, cvApplyHome = null, claudeConfigDir = null, workingDirectory, hour, minute, logPath }) {
  const text = (value) => `<string>${xml(value)}</string>`;
  const environment = [['PATH', path], ['CV_APPLY_HOME', cvApplyHome], ['CLAUDE_CONFIG_DIR', claudeConfigDir]]
    .filter(([, value]) => value);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  ${text(label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArguments.map((argument) => `    ${text(argument)}`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...environment.flatMap(([key, value]) => [`    <key>${key}</key>`, `    ${text(value)}`]),
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  ${text(workingDirectory)}`,
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    `    <integer>${hour}</integer>`,
    '    <key>Minute</key>',
    `    <integer>${minute}</integer>`,
    '  </dict>',
    '  <key>Umask</key>',
    '  <integer>63</integer>',
    '  <key>AbandonProcessGroup</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    '  <string>/dev/null</string>',
    '  <key>StandardErrorPath</key>',
    `  ${text(logPath)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function jobPath({ nodePath, claudePath, agentBrowserPath }) {
  const folders = [nodePath, claudePath, agentBrowserPath].filter(Boolean).map((path) => dirname(path));
  return [...new Set([...folders, ...SYSTEM_PATH])].join(':');
}

function jobPlist(home, job, { claudeConfigDir, defaultHome }) {
  const [hour, minute] = job.time.split(':').map(Number);
  return renderPlist({
    label: job.label,
    programArguments: [job.nodePath, join(home, SCHEDULE_DIR, 'launch.mjs'), job.claudePath, job.pluginId],
    path: jobPath(job),
    cvApplyHome: home === defaultHome ? null : home,
    claudeConfigDir,
    workingDirectory: join(home, SCHEDULE_DIR, 'work'),
    hour,
    minute,
    logPath: join(home, SCHEDULE_DIR, 'job.log'),
  });
}

function systemDefaults(options) {
  const env = options.env ?? process.env;
  return {
    platform: options.platform ?? process.platform,
    uid: options.uid ?? process.getuid?.(),
    env,
    exec: options.exec ?? runFile,
    launchctlPath: options.launchctlPath ?? (env.CV_APPLY_LAUNCHCTL || '/bin/launchctl'),
    launchAgentsDir: resolve(options.launchAgentsDir ?? (env.CV_APPLY_LAUNCH_AGENTS_DIR || join(homedir(), 'Library', 'LaunchAgents'))),
    skillDir: options.skillDir ?? skillFolder(),
    defaultHome: options.defaultHome ?? join(homedir(), '.cv-apply'),
    timeZone: options.timeZone ?? systemTimeZone(),
    alive: options.alive ?? processAlive,
  };
}

function launchctl(system, ...args) {
  const result = system.exec(system.launchctlPath, args, { env: system.env });
  const ok = !result.error && result.status === 0;
  const detail = result.error ? result.error.message : String(result.stderr ?? '').trim().split('\n')[0];
  return {
    ok,
    notLoaded: !ok && !result.error && (result.status === 3 || result.status === 113 || NOT_LOADED.test(String(result.stderr ?? ''))),
    message: (detail || `exit code ${result.status}`).slice(0, 200),
  };
}

function assertLaunchAgentsFolder(folder) {
  mkdirSync(folder, { recursive: true });
  const stat = lstatSync(folder);
  const uid = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new UserError(`${folder} must be a folder of your own, not a link; fix it and run schedule on again.`);
  }
}

function readIfPresent(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function removeEmptyFolder(path) {
  try {
    rmdirSync(path);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR', 'EEXIST'].includes(err.code)) throw err;
  }
}

function roundRunning(doc, alive) {
  return doc.runs.some((run) => run.outcome === 'running' && run.pid !== process.pid && Number.isInteger(run.pid) && alive(run.pid));
}

function parseTime(time) {
  const [hour, minute] = TIME_PATTERN.test(time ?? '') ? time.split(':').map(Number) : [];
  if (!(hour <= 23 && minute <= 59)) {
    throw new UserError('schedule on needs --time <HH:MM> between 00:00 and 23:59, such as --time 09:10.');
  }
}

export function unsupported(reason) {
  return { scheduled: false, supported: false, reason, manualSteps: [...MANUAL_STEPS] };
}

function scheduleNotice({ time, timeZone, network }) {
  return [
    `Every day at ${time} (${timeZone}) this Mac starts Claude Code for one autopilot round, which sends applications without asking you, within your daily cap and job rules.`,
    'The daily cap does not change.',
    'The Mac must be on and signed in; when it sleeps at that time, the round starts on wake the same day.',
    network
      ? 'LinkedIn applications are sent only between 09:00 and 19:00; other sites at any hour. The round stops on a LinkedIn warning and when this Mac is not on the recorded network.'
      : 'LinkedIn applications are sent only between 09:00 and 19:00; other sites at any hour. The round stops on a LinkedIn warning.',
    network
      ? `The recorded network is ${network.name} (AS${network.asn}). Before each round cv-apply asks ipinfo.io which operator the Mac is on (up to 5 times when a lookup fails), which shows that service the Mac's public IP address and nothing else.`
      : 'With --any-network the network is not checked, so a round starts on any network.',
    'A round changes no settings and writes no answers, so jobs with open questions wait for you.',
    'Turn it off with schedule off; autopilot off also stops rounds.',
    'See what happened with schedule status and in the autopilot report.',
  ];
}

export async function scheduleOn(home, options = {}) {
  const system = systemDefaults(options);
  const { env, exec, skillDir, timeZone } = system;
  const { time, anyNetwork = false, readState } = options;
  if (system.platform !== 'darwin') return unsupported('The daily schedule can be set up only on macOS.');
  const { claudePath, nodePath, agentBrowserPath } = findScheduleTools(env, options.execPath ?? process.execPath);
  if (!claudePath) return unsupported('The claude command was not found, so the daily schedule cannot start Claude Code.');
  const plugin = findInstalledPlugin(claudePath, skillDir, exec, env);
  if (!plugin) return unsupported('cv-apply is not running from an enabled Claude Code plugin install.');
  parseTime(time);
  if (!claudeSupported(claudePath, exec, env)) {
    throw new UserError(`The daily schedule needs Claude Code ${MIN_CLAUDE_VERSION} or newer; update it with claude update, then run schedule on again.`);
  }

  const { readiness } = readState(home);
  const blockers = [];
  if (!readiness.applyStatus.autopilot.on) blockers.push('Autopilot is off; turn it on with autopilot on after the user read its notice.');
  if (!readiness.applyStatus.unattended.on) blockers.push('Unattended sending is off.');
  if (!readiness.setupComplete) blockers.push(...readiness.setupBlockers.map((blocker) => `${blocker.reason} ${blocker.fix}`));
  if (blockers.length > 0) throw new UserError(`The daily schedule cannot start yet: ${blockers.join(' ')}`);

  const root = resolve(home);
  if ([root, nodePath, claudePath, skillDir].some((path) => UNSAFE_PATH.test(path))) {
    throw new UserError('The daily schedule cannot use a data folder, node, claude or skill path that holds quotes, a backslash, $, a backtick, ! or a control character.');
  }

  let network = null;
  if (!anyNetwork) {
    const found = await lookupOperator({ request: options.request, sleep: options.sleep, attempts: 1 });
    if (!found) {
      throw new UserError('cv-apply could not look up which network operator this Mac is on; try again, or use --any-network to start rounds on any network.');
    }
    network = { ...found, recordedAt: instant(options.now) };
  }

  const before = readSchedule(root);
  if (roundRunning(before, system.alive)) throw new UserError('A scheduled round is running; wait for it to finish, then run schedule on again.');
  const previous = before.job;
  const label = `${LABEL_PREFIX}${homeId(root)}`;
  const plistPath = join(system.launchAgentsDir, `${label}.plist`);
  const job = {
    time,
    enabledAt: instant(options.now),
    label,
    plistPath,
    claudePath,
    nodePath,
    agentBrowserPath,
    pluginId: plugin.id,
    network,
  };

  assertLaunchAgentsFolder(system.launchAgentsDir);
  const launcherPath = join(root, SCHEDULE_DIR, 'launch.mjs');
  const logPath = join(root, SCHEDULE_DIR, 'job.log');
  const had = {
    document: existsSync(join(root, SCHEDULE_FILE)),
    log: existsSync(logPath),
    plist: previous ? readIfPresent(previous.plistPath) : null,
    launcher: readIfPresent(launcherPath),
  };
  const folder = ensurePrivateDirectory(root, SCHEDULE_DIR);
  ensurePrivateDirectory(root, join(SCHEDULE_DIR, 'work'));
  writePrivate(folder, 'launch.mjs', readFileSync(join(skillDir, 'scripts', 'schedule-launch.mjs'), 'utf8'));
  if (!had.log) writePrivate(folder, 'job.log', '');
  writePrivate(system.launchAgentsDir, `${label}.plist`, jobPlist(root, job, { claudeConfigDir: env.CLAUDE_CONFIG_DIR, defaultHome: system.defaultHome }));
  updateSchedule(root, (doc) => {
    doc.job = job;
  });

  const domain = `gui/${system.uid}`;
  let step = launchctl(system, 'bootout', `${domain}/${label}`);
  if (step.ok || step.notLoaded) step = launchctl(system, 'enable', `${domain}/${label}`);
  if (step.ok) step = launchctl(system, 'bootstrap', domain, plistPath);
  if (!step.ok) {
    if (previous) {
      if (had.plist !== null) writePrivate(dirname(previous.plistPath), `${previous.label}.plist`, had.plist);
      if (had.launcher !== null) writePrivate(folder, 'launch.mjs', had.launcher);
      updateSchedule(root, (doc) => {
        doc.job = previous;
      });
      launchctl(system, 'bootstrap', domain, previous.plistPath);
    } else {
      rmSync(plistPath, { force: true });
      rmSync(launcherPath, { force: true });
      if (!had.log) rmSync(logPath, { force: true });
      removeEmptyFolder(join(root, SCHEDULE_DIR, 'work'));
      removeEmptyFolder(join(root, SCHEDULE_DIR));
      if (had.document) {
        updateSchedule(root, (doc) => {
          doc.job = null;
        });
      } else {
        rmSync(join(root, SCHEDULE_FILE), { force: true });
      }
    }
    throw new UserError(`launchctl could not load the daily job: ${step.message}`);
  }
  return {
    scheduled: true,
    time,
    timeZone,
    network,
    notice: scheduleNotice({ time, timeZone, network }),
  };
}

function stopRunningRound(doc, system, kill) {
  let stopped = false;
  for (const run of doc.runs) {
    if (run.outcome !== 'running' || !Number.isInteger(run.pid) || run.pid === process.pid || !system.alive(run.pid)) continue;
    const listed = system.exec('/bin/ps', ['-p', String(run.pid), '-o', 'command='], { env: system.env });
    if (listed.error || listed.status !== 0 || !ROUND_PROCESS.test(String(listed.stdout).trim())) continue;
    try {
      kill(run.pid, 'SIGTERM');
      stopped = true;
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
  return stopped;
}

export function scheduleOff(home, options = {}) {
  const system = systemDefaults(options);
  if (system.platform !== 'darwin') {
    return { scheduled: false, supported: false, message: 'The daily schedule can be set up only on macOS, so there is nothing to turn off here.' };
  }
  const root = resolve(home);
  const doc = readSchedule(root);
  const label = doc.job?.label ?? `${LABEL_PREFIX}${homeId(root)}`;
  const plistPath = doc.job?.plistPath ?? join(system.launchAgentsDir, `${label}.plist`);
  if (!doc.job && !lstatSync(plistPath, { throwIfNoEntry: false })) return { scheduled: false, alreadyOff: true };
  const step = launchctl(system, 'bootout', `gui/${system.uid}/${label}`);
  if (!step.ok && !step.notLoaded) throw new UserError(`launchctl could not unload the daily job, so nothing was removed: ${step.message}`);
  if (lstatSync(plistPath, { throwIfNoEntry: false })) unlinkSync(plistPath);
  rmSync(join(root, SCHEDULE_DIR, 'launch.mjs'), { force: true });
  removeEmptyFolder(join(root, SCHEDULE_DIR, 'work'));
  if (doc.job) {
    updateSchedule(root, (latest) => {
      latest.job = null;
    });
  }
  return { scheduled: false, alreadyOff: false, stoppedRound: stopRunningRound(doc, system, options.kill ?? process.kill.bind(process)) };
}

function stampOf(iso, timeZone) {
  return formatLocalTime(iso, timeZone).local;
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function shownRun(runs, date) {
  const ofDay = runs.filter((run) => run.localDate === date);
  return ofDay.find((run) => run.outcome !== 'skipped') ?? ofDay[0] ?? null;
}

function sentText(run) {
  const count = Array.isArray(run.sentJobIds) ? run.sentJobIds.length : 0;
  if (count === 0) return 'sent no application';
  return count === 1 ? 'sent 1 application' : `sent ${count} applications`;
}

function describeRun(run, { timeZone, alive }) {
  const at = stampOf(run.startedAt, timeZone).slice(11);
  const detail = typeof run.detail === 'string' ? run.detail : '';
  const withDetail = (sentence) => (detail ? `${sentence} ${detail}` : sentence);
  switch (run.outcome) {
    case 'finished': {
      const sentence = `The daily round ran today at ${at} and ${sentText(run)}.`;
      return { state: 'ran', line: NOTABLE_REASONS.includes(run.reason) ? withDetail(sentence) : sentence };
    }
    case 'failed':
      return { state: 'failed', line: withDetail(`The daily round started today at ${at} and failed; it ${sentText(run)}.`) };
    case 'stopped':
      return { state: 'stopped', line: withDetail(`The daily round started today at ${at} and was stopped early; it ${sentText(run)}.`) };
    case 'running':
      return Number.isInteger(run.pid) && alive(run.pid)
        ? { state: 'running', line: `The daily round is running now; it started today at ${at}.` }
        : { state: 'interrupted', line: `The daily round started today at ${at} but was interrupted before it finished.` };
    default:
      return { state: 'skipped', line: `The daily round did not run today: ${detail.replace(/^(This|Another|The|A|An|Autopilot|Setup|It) /, (word) => word.toLowerCase())}` };
  }
}

function summarize(doc, { now, timeZone, alive }) {
  const { job, runs } = doc;
  const today = localDateOf(now, timeZone);
  const lastRun = runs.length > 0 ? shownRun(runs, runs[0].localDate) : null;
  if (!job) return { on: false, time: null, state: 'off', line: 'The daily schedule is off.', lastRun, missedDates: [] };
  const enabled = stampOf(job.enabledAt, timeZone);
  const overdue = stampOf(new Date(Date.parse(now) - MISSED_AFTER_MS).toISOString(), timeZone);
  const missedDates = Array.from({ length: LOOK_BACK_DAYS }, (_, back) => addDays(today, -back)).filter((date) => {
    const due = `${date} ${job.time}`;
    return due < overdue && enabled < due && !runs.some((run) => run.localDate === date);
  });
  const run = shownRun(runs, today);
  let described;
  if (run) described = describeRun(run, { timeZone, alive });
  else if (missedDates.includes(today)) described = { state: 'missed', line: `The daily round set for ${job.time} did not start today; the Mac may have been off, asleep or signed out, and schedule status shows whether something is wrong with the job.` };
  else described = { state: 'waiting', line: `The daily round set for ${job.time} has not run yet today.` };
  return { on: true, time: job.time, state: described.state, line: described.line, lastRun, missedDates };
}

export function scheduleSummary(home, { now, timeZone = systemTimeZone(), alive = processAlive } = {}) {
  try {
    return summarize(readSchedule(resolve(home)), { now: instant(now), timeZone, alive });
  } catch {
    return { on: null, time: null, state: 'unreadable', line: 'The schedule record cannot be read, so cv-apply cannot say whether the daily round ran.', lastRun: null, missedDates: [] };
  }
}

function jobProblems(home, job, system) {
  const problems = [];
  const content = readIfPresent(job.plistPath);
  if (content === null) {
    problems.push(`The job file ${job.plistPath} is missing.`);
  } else {
    const configDir = /<key>CLAUDE_CONFIG_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(content);
    if (content !== jobPlist(home, job, { claudeConfigDir: configDir ? unxml(configDir[1]) : null, defaultHome: system.defaultHome })) {
      problems.push(`The job file ${job.plistPath} was changed.`);
    }
  }
  if (!existsSync(job.nodePath)) problems.push(`node is no longer at ${job.nodePath}.`);
  if (!existsSync(job.claudePath)) {
    problems.push(`claude is no longer at ${job.claudePath}.`);
  } else {
    const plugins = listPlugins(job.claudePath, system.exec, system.env);
    if (!plugins?.some((item) => item?.id === job.pluginId && item.enabled === true)) {
      problems.push('The cv-apply plugin is missing or disabled in Claude Code.');
    }
  }
  if (job.agentBrowserPath && !existsSync(job.agentBrowserPath)) problems.push(`agent-browser is no longer at ${job.agentBrowserPath}.`);
  const apply = applySettings(readDocument(home, 'config'));
  if (!apply.autopilot || !apply.unattended) problems.push('Autopilot is off, so no round runs.');
  return problems;
}

function validCheck(check) {
  return isObject(check)
    && typeof check.at === 'string'
    && !Number.isNaN(Date.parse(check.at))
    && typeof check.ok === 'boolean'
    && typeof check.line === 'string'
    && Array.isArray(check.items)
    && Array.isArray(check.wouldSkipNow);
}

export function scheduleStatus(home, options = {}) {
  const system = systemDefaults(options);
  const root = resolve(home);
  const now = instant(options.now);
  const { timeZone } = system;
  const doc = readSchedule(root);
  const summary = summarize(doc, { now, timeZone, alive: system.alive });
  const { job } = doc;
  const base = { scheduled: Boolean(job), time: job?.time ?? null, timeZone };
  const history = {
    lastRun: summary.lastRun,
    recentRuns: doc.runs.slice(0, RECENT_RUNS),
    lastCheck: validCheck(doc.lastCheck) ? doc.lastCheck : null,
    line: summary.line,
  };
  if (!job) return { ...base, nextRun: null, network: null, loaded: null, problems: [], ...history };
  const problems = jobProblems(root, job, system);
  let loaded = null;
  if (system.platform === 'darwin') {
    loaded = launchctl(system, 'print', `gui/${system.uid}/${job.label}`).ok;
    if (!loaded) problems.push('macOS has not loaded the daily job; run schedule on again.');
  }
  const local = stampOf(now, timeZone);
  const today = local.slice(0, 10);
  const nextRun = `${local.slice(11) < job.time ? today : addDays(today, 1)} ${job.time}`;
  return { ...base, nextRun, network: job.network, loaded, problems, ...history };
}

export async function scheduleWait({ until, now, sleep = delay } = {}) {
  const target = typeof until === 'string' && ISO_PATTERN.test(until) ? Date.parse(until) : Number.NaN;
  if (Number.isNaN(target)) throw new UserError('schedule wait needs --until <ISO time>, such as --until 2026-12-01T09:00:00Z.');
  const waitMs = Math.max(0, target - Date.parse(instant(now)));
  if (waitMs > MAX_WAIT_MS) throw new UserError('schedule wait waits at most 30 minutes; end the round and leave the rest to the next one.');
  if (waitMs > 0) await sleep(waitMs);
  return { waitedMs: waitMs, now: instant(now) };
}
