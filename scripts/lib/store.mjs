import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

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
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new UserError(`Could not inspect path ${path}: ${err.message}`);
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

const BOARD_PROFILE_DIRS = {
  itviec: 'itviec-profile',
  topdev: 'topdev-profile',
};

function splitRawPath(rawPath) {
  const parsed = parse(rawPath);
  const parts = rawPath.slice(parsed.root.length).split(/[/\\]+/).filter((part) => part !== '' && part !== '.');
  return { root: parsed.root, parts };
}

function nearestExistingPath(targetPath) {
  const absolute = resolve(targetPath);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      lstatSync(current);
      return { existing: current, missing };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
      }
      const parent = dirname(current);
      if (parent === current) return { existing: null, missing };
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function resolvePathThroughLinks(targetPath, maxHops = 40) {
  try {
    return realpathSync(targetPath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
    }
  }

  const { existing, missing } = nearestExistingPath(targetPath);
  if (existing && !missing.includes('..')) {
    try {
      return join(realpathSync(existing), ...missing);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
      }
    }
  }

  const { root, parts } = splitRawPath(resolve(targetPath));
  let resolved = root;
  const remaining = [...parts];
  let hops = 0;
  let missingPrefix = false;
  let lastIsDir = true;
  while (remaining.length > 0) {
    const segment = remaining.shift();
    if (segment === '..') {
      if (!missingPrefix && !lastIsDir) {
        throw new UserError(`Browser profile path ${targetPath} crosses a non-directory at ${resolved}.`);
      }
      resolved = dirname(resolved);
      lastIsDir = true;
      continue;
    }
    if (missingPrefix) {
      resolved = join(resolved, segment);
      continue;
    }
    const candidate = join(resolved, segment);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (err) {
      if (err.code === 'ENOENT') {
        missingPrefix = true;
        resolved = candidate;
        continue;
      }
      if (err.code === 'ENOTDIR') {
        throw new UserError(`Browser profile path ${targetPath} crosses a non-directory at ${resolved}.`);
      }
      throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > maxHops) throw new UserError(`Browser profile path ${targetPath} contains a symlink loop.`);
      let linkTarget;
      try {
        linkTarget = readlinkSync(candidate);
      } catch (err) {
        throw new UserError(`Could not read symlink at ${candidate}: ${err.message}`);
      }
      if (isAbsolute(linkTarget)) {
        const parsedLink = splitRawPath(linkTarget);
        resolved = parsedLink.root;
        lastIsDir = true;
        remaining.unshift(...parsedLink.parts);
      } else {
        const relParts = linkTarget.split(/[/\\]+/).filter((part) => part !== '' && part !== '.');
        remaining.unshift(...relParts);
      }
      continue;
    }
    lastIsDir = stat.isDirectory();
    resolved = candidate;
  }
  return resolved;
}

function isCaseInsensitiveFs(startPath) {
  const { existing } = nearestExistingPath(startPath);
  let cur = existing ?? resolve(startPath);
  for (;;) {
    const base = basename(cur);
    const parent = dirname(cur);
    if (parent === cur) return false;
    const flipped = base.replace(/[a-zA-Z]/, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
    if (flipped !== base) {
      try {
        const s1 = lstatSync(cur, { bigint: true });
        const s2 = lstatSync(join(parent, flipped), { bigint: true });
        return s1.dev === s2.dev && s1.ino === s2.ino;
      } catch {
        return false;
      }
    }
    cur = parent;
  }
}

function pathsOverlap(a, b, caseInsensitive = false) {
  const normA = caseInsensitive ? a.normalize('NFC').toLowerCase() : a;
  const normB = caseInsensitive ? b.normalize('NFC').toLowerCase() : b;
  if (normA === normB) return true;
  const prefixA = normA.endsWith(sep) ? normA : `${normA}${sep}`;
  const prefixB = normB.endsWith(sep) ? normB : `${normB}${sep}`;
  return normB.startsWith(prefixA) || normA.startsWith(prefixB);
}

function collectAncestorInodes(resolvedPath) {
  const inodes = [];
  const { existing } = nearestExistingPath(resolvedPath);
  let cur = existing ?? resolvedPath;
  for (;;) {
    try {
      const st = statSync(cur, { bigint: true });
      inodes.push({ dev: st.dev, ino: st.ino });
    } catch {}
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return inodes;
}

function assertPrivateBoardDir(dirPath, site, stat) {
  if (stat.isSymbolicLink()) {
    throw new UserError(`Refusing symlinked ${site} browser profile directory: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new UserError(`${site} browser profile path is not a directory: ${dirPath}`);
  }
  if (process.platform !== 'win32') {
    const mode = Number(stat.mode) & 0o777;
    if ((mode & 0o077) !== 0 || (mode & 0o700) !== 0o700) {
      throw new UserError(`Unsafe permissions (${mode.toString(8).padStart(3, '0')}) on ${site} browser profile directory ${dirPath}; expected 0700.`);
    }
  }
}

function describeProfilePath(targetPath) {
  const lexical = resolve(targetPath);
  const resolved = resolvePathThroughLinks(targetPath);
  let lstat = null;
  try {
    lstat = lstatSync(targetPath, { bigint: true });
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
    }
  }
  let stat = null;
  try {
    stat = statSync(targetPath, { bigint: true });
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
    }
  }
  return {
    path: targetPath,
    lexical,
    resolved,
    lstat,
    stat,
    ancestorInodes: collectAncestorInodes(resolved),
  };
}

function profilePathsOverlap(a, b, caseInsensitive) {
  if (pathsOverlap(a.lexical, b.lexical, caseInsensitive)) return true;
  if (pathsOverlap(a.resolved, b.resolved, caseInsensitive)) return true;
  if (a.stat && b.ancestorInodes.some((anc) => anc.dev === a.stat.dev && anc.ino === a.stat.ino)) return true;
  if (b.stat && a.ancestorInodes.some((anc) => anc.dev === b.stat.dev && anc.ino === b.stat.ino)) return true;
  return false;
}

export function browserSessions(home) {
  const id = createHash('sha256').update(canonicalPath(home)).digest('hex').slice(0, 12);
  return {
    linkedin: `cv-apply-${id}`,
    form: `cv-apply-form-${id}`,
    itviec: `cv-apply-itviec-${id}`,
    topdev: `cv-apply-topdev-${id}`,
  };
}

export function siteBrowserProfile(home, site, config = null, { create = true } = {}) {
  if (site !== 'linkedin' && !Object.hasOwn(BOARD_PROFILE_DIRS, site)) {
    throw new UserError(`Unknown browser site: ${String(site)}`);
  }
  if (typeof home !== 'string' || !home.trim()) {
    throw new UserError('cv-apply home directory is required.');
  }
  const resolvedHome = resolvePathThroughLinks(home);
  let homeLstat = null;
  try {
    homeLstat = lstatSync(home);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new UserError(`Could not inspect cv-apply home directory ${home}: ${err.message}`);
    }
  }
  if (homeLstat) {
    let homeStat;
    try {
      homeStat = statSync(home);
    } catch {
      throw new UserError(`cv-apply home directory ${home} is a broken symlink.`);
    }
    if (!homeStat.isDirectory()) {
      throw new UserError(`cv-apply home path ${home} is not a directory.`);
    }
  }

  const resolvedConfig = config ?? readOptionalDocument(home, 'config');
  const rawProfileDir = resolvedConfig?.browser?.profileDir;
  if (site === 'linkedin') {
    if (typeof rawProfileDir !== 'string' || !rawProfileDir.trim()) {
      throw new UserError('config.browser.profileDir must be a non-empty string.');
    }
  } else if (rawProfileDir !== undefined && rawProfileDir !== null && typeof rawProfileDir !== 'string') {
    throw new UserError('config.browser.profileDir must be a string.');
  }

  const configuredLinkedinDir = typeof rawProfileDir === 'string' && rawProfileDir.trim() ? rawProfileDir : 'browser-profile';
  const configuredLinkedinPath = join(home, configuredLinkedinDir);
  const defaultLinkedinPath = join(home, 'browser-profile');
  const itviecPath = join(home, BOARD_PROFILE_DIRS.itviec);
  const topdevPath = join(home, BOARD_PROFILE_DIRS.topdev);

  const configuredLinkedinInfo = describeProfilePath(configuredLinkedinPath);
  const defaultLinkedinInfo = describeProfilePath(defaultLinkedinPath);
  const itviecInfo = describeProfilePath(itviecPath);
  const topdevInfo = describeProfilePath(topdevPath);
  const caseInsensitive = isCaseInsensitiveFs(resolvedHome);

  if (site === 'linkedin') {
    if (
      profilePathsOverlap(configuredLinkedinInfo, itviecInfo, caseInsensitive)
      || profilePathsOverlap(configuredLinkedinInfo, topdevInfo, caseInsensitive)
    ) {
      throw new UserError(`LinkedIn browser profileDir (${configuredLinkedinPath}) cannot overlap ITviec or TopDev profile directories.`);
    }
    return {
      session: browserSessions(home).linkedin,
      profileDir: configuredLinkedinPath,
    };
  }

  const targetPath = site === 'itviec' ? itviecPath : topdevPath;
  const targetInfo = site === 'itviec' ? itviecInfo : topdevInfo;
  const siblingInfo = site === 'itviec' ? topdevInfo : itviecInfo;

  if (targetInfo.lstat) {
    assertPrivateBoardDir(targetPath, site, targetInfo.lstat);
  }

  if (
    profilePathsOverlap(targetInfo, configuredLinkedinInfo, caseInsensitive)
    || profilePathsOverlap(targetInfo, defaultLinkedinInfo, caseInsensitive)
  ) {
    throw new UserError(`${site} browser profile directory ${targetPath} overlaps the LinkedIn browser profile.`);
  }
  if (profilePathsOverlap(targetInfo, siblingInfo, caseInsensitive)) {
    throw new UserError(`${site} browser profile directory ${targetPath} overlaps the sibling board profile.`);
  }

  if (create && !targetInfo.lstat) {
    if (!homeLstat) mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(targetPath, { mode: 0o700 });
    assertPrivateBoardDir(targetPath, site, lstatSync(targetPath));
  }

  return {
    session: browserSessions(home)[site],
    profileDir: targetPath,
  };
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

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{4,80}$/;

export function normalizeRunId(value, label = 'runId') {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError(`${label} must be a non-empty string.`);
  const trimmed = value.trim();
  if (!RUN_ID_PATTERN.test(trimmed)) {
    throw new UserError(`${label} must be 4 to 80 characters of letters, digits, dots, underscores, or hyphens.`);
  }
  return trimmed;
}

function resolveLockArgs(nowOrOptions, maybeOptions) {
  const now = typeof nowOrOptions === 'string' ? nowOrOptions : new Date().toISOString();
  const opts = nowOrOptions && typeof nowOrOptions === 'object' && !Array.isArray(nowOrOptions)
    ? nowOrOptions
    : maybeOptions && typeof maybeOptions === 'object' && !Array.isArray(maybeOptions)
      ? maybeOptions
      : {};
  return { now, opts };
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
    lockId: owner && typeof owner.lockId === 'string' ? owner.lockId : null,
    runId: owner && typeof owner.runId === 'string' ? owner.runId : null,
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

export function acquireApplyLock(home, jobId, nowOrOptions = new Date().toISOString(), maybeOptions = {}) {
  const { now, opts } = resolveLockArgs(nowOrOptions, maybeOptions);
  const runId = normalizeRunId(opts.runId ?? null);
  if (discoverLockLive(home, Date.parse(now))) throw new UserError('A discovery run is in progress; wait for it to finish before starting an application.');
  const browserOpen = readOptionalDocument(home, 'pending')?.browserApplies;
  const openBrowser = Array.isArray(browserOpen) ? browserOpen.find((item) => item && typeof item.jobId === 'string') : null;
  if (openBrowser) throw new UserError(`An application for ${openBrowser.jobId} was started in a browser outside cv-apply at ${openBrowser.startedAt} and is not recorded yet; record it with apply record or drop it with apply browser-abort ${openBrowser.jobId} before starting another one.`);
  const held = readApplyLock(home, now);
  if (held) throw new UserError(`An application for ${held.jobId ?? 'a job'} is already in progress until ${held.expiresAt}; finish it or run apply abort ${held.jobId ?? '<jobId>'} first.`);
  const lock = join(home, APPLY_LOCK_DIR);
  if (existsSync(lock)) rmSync(lock, { recursive: true, force: true });
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw new UserError('Another application is already starting; try again or finish the active application.');
    }
    throw err;
  }
  const lockId = `lock-${randomBytes(8).toString('hex')}`;
  const owner = {
    jobId,
    lockId,
    ...(runId ? { runId } : {}),
    takenAt: now,
    pid: process.pid,
  };
  const ownerPath = join(lock, 'owner.json');
  const tmpOwnerPath = join(lock, `owner.json.tmp-${process.pid}`);
  writeFileSync(tmpOwnerPath, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  renameSync(tmpOwnerPath, ownerPath);
  return readApplyLock(home, now);
}

export function releaseApplyLock(home, jobId, nowOrOptions = new Date().toISOString(), maybeOptions = {}) {
  const { now, opts } = resolveLockArgs(nowOrOptions, maybeOptions);
  const runId = normalizeRunId(opts.runId ?? null);
  const lockId = typeof opts.lockId === 'string' && opts.lockId.trim() ? opts.lockId.trim() : null;
  const held = readApplyLock(home, now);
  const lock = join(home, APPLY_LOCK_DIR);
  if (held === null) {
    rmSync(lock, { recursive: true, force: true });
    return false;
  }
  if (held.jobId !== jobId) throw new UserError(`The application in progress is for ${held.jobId ?? 'another job'}, not ${jobId}.`);
  if ((runId !== null && held.runId !== runId) || (lockId !== null && held.lockId !== lockId)) {
    throw new UserError(`The application in progress for ${jobId} belongs to another run${held.runId ? ` (${held.runId})` : ''}.`);
  }
  rmSync(lock, { recursive: true, force: true });
  return true;
}
