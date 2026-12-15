import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const SCHEMA_VERSION = 1;

export const FILES = {
  config: 'config.json',
  profiles: 'profiles.json',
  jobs: 'jobs.json',
  applications: 'applications.json',
  questions: 'questions.json',
  pending: 'pending.json',
};

export const DIRS = ['runs', 'pdfs', 'browser-profile', 'dashboards'];

const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 10000;

export class UserError extends Error {}

export function resolveHome(env = process.env) {
  const override = env.CV_APPLY_HOME;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return join(homedir(), '.cv-apply');
}

function canonicalPath(path) {
  const absolute = resolve(path);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync(current), ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

export function browserSessions(home) {
  const id = createHash('sha256').update(canonicalPath(home)).digest('hex').slice(0, 12);
  return { linkedin: `cv-apply-${id}`, form: `cv-apply-form-${id}` };
}

export function defaultDocument(kind) {
  switch (kind) {
    case 'config':
      return {
        schemaVersion: SCHEMA_VERSION,
        autoSubmit: { dailyCap: 0, riskAcceptedAt: null },
        companyBlocklist: [],
        boards: [],
        sources: {},
        connector: { verifiedAt: null, cvCount: null },
        browser: { profileDir: 'browser-profile', signedInAt: null, agentBrowserVersion: null },
        apply: { sources: {}, linkedinApplyRiskAcceptedAt: null, linkedinOff: null, autopilot: null },
        applicant: null,
      };
    case 'profiles':
      return { schemaVersion: SCHEMA_VERSION, profiles: [] };
    case 'jobs':
      return { schemaVersion: SCHEMA_VERSION, jobs: {} };
    case 'applications':
      return { schemaVersion: SCHEMA_VERSION, applications: [] };
    case 'questions':
      return { schemaVersion: SCHEMA_VERSION, questions: [] };
    case 'pending':
      return { schemaVersion: SCHEMA_VERSION, pending: [], tokens: [], limits: {} };
    default:
      throw new Error(`Unknown document kind: ${kind}`);
  }
}

function serialize(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function initHome(home) {
  const created = [];
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    created.push('./');
  }
  chmodSync(home, 0o700);
  for (const dir of DIRS) {
    const path = join(home, dir);
    if (!existsSync(path)) {
      mkdirSync(path, { mode: 0o700 });
      created.push(`${dir}/`);
    }
  }
  for (const [kind, name] of Object.entries(FILES)) {
    try {
      writeFileSync(join(home, name), serialize(defaultDocument(kind)), { flag: 'wx', mode: 0o600 });
      created.push(name);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  return created;
}

export function readDocument(home, kind) {
  const name = FILES[kind];
  const path = join(home, name);
  if (!existsSync(path)) throw new UserError(`${name} is missing in ${home}; run init first.`);
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new UserError(`${name} in ${home} is not valid JSON; fix or restore it by hand. cv-apply never resets user data.`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Number.isInteger(doc.schemaVersion)) {
    throw new UserError(`${name} in ${home} has no schemaVersion; fix or restore it by hand.`);
  }
  if (doc.schemaVersion > SCHEMA_VERSION) {
    throw new UserError(`${name} uses schemaVersion ${doc.schemaVersion}, newer than this skill supports (${SCHEMA_VERSION}); update the skill with git pull.`);
  }
  return doc;
}

export function writeDocument(home, kind, doc) {
  const path = join(home, FILES[kind]);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, serialize(doc), { mode: 0o600 });
  renameSync(tmp, path);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock(home, fn) {
  if (!existsSync(home)) throw new UserError(`${home} does not exist; run init first.`);
  const lock = join(home, '.lock');
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (age > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - start > LOCK_WAIT_MS) {
        throw new UserError(`Another cv-apply command holds ${lock}; try again, or delete that folder if no cv-apply command is running.`);
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function updateDocument(home, kind, mutate) {
  return withLock(home, () => {
    const doc = readDocument(home, kind);
    const result = mutate(doc);
    writeDocument(home, kind, doc);
    return result;
  });
}

export const APPLY_LOCK_DIR = '.apply-lock';
export const APPLY_LOCK_MS = 2 * 60 * 60 * 1000;
export const DISCOVER_LOCK_DIR = '.discover-lock';
export const DISCOVER_LOCK_FRESH_MS = 60000;

export function readOptionalDocument(home, kind) {
  if (!existsSync(join(home, FILES[kind]))) return defaultDocument(kind);
  return readDocument(home, kind);
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function discoverLockLive(home, nowMs = Date.now()) {
  const lock = join(home, DISCOVER_LOCK_DIR);
  if (!existsSync(lock)) return false;
  let pid = null;
  try {
    pid = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).pid;
  } catch {
    pid = null;
  }
  if (Number.isInteger(pid)) return processAlive(pid);
  try {
    return nowMs - statSync(lock).mtimeMs < DISCOVER_LOCK_FRESH_MS;
  } catch {
    return false;
  }
}

export function readApplyLock(home, now = new Date().toISOString()) {
  const lock = join(home, APPLY_LOCK_DIR);
  if (!existsSync(lock)) return null;
  let owner = null;
  try {
    owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
  } catch {
    owner = null;
  }
  let takenMs = owner && typeof owner.takenAt === 'string' ? Date.parse(owner.takenAt) : Number.NaN;
  if (Number.isNaN(takenMs)) {
    try {
      takenMs = statSync(lock).mtimeMs;
    } catch {
      return null;
    }
  }
  if (Date.parse(now) - takenMs >= APPLY_LOCK_MS) return null;
  return {
    jobId: owner && typeof owner.jobId === 'string' ? owner.jobId : null,
    takenAt: new Date(takenMs).toISOString(),
    expiresAt: new Date(takenMs + APPLY_LOCK_MS).toISOString(),
  };
}

export function assertNoApplyLock(home, now = new Date().toISOString()) {
  const held = readApplyLock(home, now);
  if (held) {
    const id = held.jobId ?? '<jobId>';
    throw new UserError(`An application for ${held.jobId ?? 'a job'} is in progress until ${held.expiresAt}; finish it, or run apply abort ${id}, before running this command.`);
  }
}

export function acquireApplyLock(home, jobId, now = new Date().toISOString()) {
  if (discoverLockLive(home, Date.parse(now))) throw new UserError('A discovery run is in progress; wait for it to finish before starting an application.');
  const browserOpen = readOptionalDocument(home, 'pending')?.browserApplies;
  const openBrowser = Array.isArray(browserOpen) ? browserOpen.find((item) => item && typeof item.jobId === 'string') : null;
  if (openBrowser) throw new UserError(`An application for ${openBrowser.jobId} was started in a browser outside cv-apply at ${openBrowser.startedAt} and is not recorded yet; record it with apply record or drop it with apply browser-abort ${openBrowser.jobId} before starting another one.`);
  const held = readApplyLock(home, now);
  if (held) throw new UserError(`An application for ${held.jobId ?? 'a job'} is already in progress until ${held.expiresAt}; finish it or run apply abort ${held.jobId ?? '<jobId>'} first.`);
  const lock = join(home, APPLY_LOCK_DIR);
  rmSync(lock, { recursive: true, force: true });
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, 'owner.json'), `${JSON.stringify({ jobId, takenAt: now, pid: process.pid })}\n`, { mode: 0o600 });
  return readApplyLock(home, now);
}

export function releaseApplyLock(home, jobId, now = new Date().toISOString()) {
  const held = readApplyLock(home, now);
  const lock = join(home, APPLY_LOCK_DIR);
  if (held === null) {
    rmSync(lock, { recursive: true, force: true });
    return false;
  }
  if (held.jobId !== jobId) throw new UserError(`The application in progress is for ${held.jobId ?? 'another job'}, not ${jobId}.`);
  rmSync(lock, { recursive: true, force: true });
  return true;
}
