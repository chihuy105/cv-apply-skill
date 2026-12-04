import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SCHEMA_VERSION = 1;

export const FILES = {
  config: 'config.json',
  profiles: 'profiles.json',
  jobs: 'jobs.json',
  applications: 'applications.json',
  questions: 'questions.json',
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

export function defaultDocument(kind) {
  switch (kind) {
    case 'config':
      return {
        schemaVersion: SCHEMA_VERSION,
        autoSubmit: { dailyCap: 0, riskAcceptedAt: null },
        scoring: { autoSubmitMin: 75, potentialMin: 50 },
        companyBlocklist: [],
        boards: [],
        sources: {},
        connector: { verifiedAt: null, cvCount: null },
        browser: { session: 'cv-apply', profileDir: 'browser-profile', signedInAt: null, agentBrowserVersion: null },
      };
    case 'profiles':
      return { schemaVersion: SCHEMA_VERSION, profiles: [] };
    case 'jobs':
      return { schemaVersion: SCHEMA_VERSION, jobs: {} };
    case 'applications':
      return { schemaVersion: SCHEMA_VERSION, applications: [] };
    case 'questions':
      return { schemaVersion: SCHEMA_VERSION, questions: [] };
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
