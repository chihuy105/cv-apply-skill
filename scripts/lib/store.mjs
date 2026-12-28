import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { RETIRED_SOURCES, TOPDEV_CLOSED_MESSAGE, isRetiredSource } from './sources.mjs';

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

const BOARD_PROFILE_DIRS = {
  itviec: 'itviec-profile',
};

function retiredProfileDirs() {
  return Object.values(RETIRED_SOURCES)
    .map((meta) => meta?.profileDir)
    .filter((dir) => typeof dir === 'string' && dir);
}

export const FORM_STORAGE_DIRS = ['form-profile', 'form-upload'];

function resolveExpectedUid(options) {
  if (process.platform === 'win32') return null;
  if (options && options.expectedUid !== undefined) return options.expectedUid;
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function formatMode(mode) {
  return mode > 0o777 ? mode.toString(8).padStart(4, '0') : mode.toString(8).padStart(3, '0');
}

function pathWithinParent(realPath, parentRealPath) {
  const parentNorm = parentRealPath.length > 1 && parentRealPath.endsWith(sep) ? parentRealPath.slice(0, -1) : parentRealPath;
  const prefix = parentNorm === sep ? sep : `${parentNorm}${sep}`;
  return realPath !== parentNorm && realPath.startsWith(prefix);
}

export function assertSafeDirectory(dirPath, { label = 'directory', parentRealPath = null, expectedUid } = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new UserError(`${label} path is required.`);
  }
  const normalized = resolve(dirPath);
  let st;
  try {
    st = lstatSync(normalized, { bigint: true });
  } catch (err) {
    throw Object.assign(new UserError(`Could not inspect ${label} ${normalized}: ${err.message}`), { cause: err });
  }
  if (st.isSymbolicLink()) {
    throw new UserError(`Refusing symlinked ${label}: ${normalized}`);
  }
  if (!st.isDirectory()) {
    throw new UserError(`${label} is not a directory: ${normalized}`);
  }
  if (process.platform !== 'win32') {
    const wantUid = resolveExpectedUid({ expectedUid });
    if (wantUid !== null && Number(st.uid) !== wantUid) {
      throw new UserError(`Unsafe ownership (uid ${Number(st.uid)}, expected ${wantUid}) on ${label} ${normalized}.`);
    }
    const mode = Number(st.mode) & 0o7777;
    if (mode !== 0o700) {
      throw new UserError(`Unsafe permissions (${formatMode(mode)}) on ${label} ${normalized}; expected 0700.`);
    }
  }
  let realPath;
  try {
    realPath = realpathSync.native(normalized);
  } catch (err) {
    throw Object.assign(new UserError(`Could not resolve ${label} ${normalized}: ${err.message}`), { cause: err });
  }
  if (parentRealPath !== null && !pathWithinParent(realPath, parentRealPath)) {
    throw new UserError(`Refusing ${label} outside parent directory: ${normalized}`);
  }
  return { stat: st, realPath };
}

export function assertSafeFile(filePath, { label = 'file', parentRealPath = null, expectedUid } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new UserError(`${label} path is required.`);
  }
  const normalized = resolve(filePath);
  let st;
  try {
    st = lstatSync(normalized, { bigint: true });
  } catch (err) {
    throw Object.assign(new UserError(`Could not inspect ${label} ${normalized}: ${err.message}`), { cause: err });
  }
  if (st.isSymbolicLink()) {
    throw new UserError(`Refusing symlinked ${label}: ${normalized}`);
  }
  if (!st.isFile()) {
    throw new UserError(`${label} is not a regular file: ${normalized}`);
  }
  if (process.platform !== 'win32') {
    const wantUid = resolveExpectedUid({ expectedUid });
    if (wantUid !== null && Number(st.uid) !== wantUid) {
      throw new UserError(`Unsafe ownership (uid ${Number(st.uid)}, expected ${wantUid}) on ${label} ${normalized}.`);
    }
    const mode = Number(st.mode) & 0o7777;
    if (mode !== 0o600) {
      throw new UserError(`Unsafe permissions (${formatMode(mode)}) on ${label} ${normalized}; expected 0600.`);
    }
  }
  let realPath;
  try {
    realPath = realpathSync.native(normalized);
  } catch (err) {
    throw Object.assign(new UserError(`Could not resolve ${label} ${normalized}: ${err.message}`), { cause: err });
  }
  if (parentRealPath !== null && !pathWithinParent(realPath, parentRealPath)) {
    throw new UserError(`Refusing ${label} outside parent directory: ${normalized}`);
  }
  return { stat: st, realPath };
}

export function assertSafeHome(home, options = {}) {
  if (typeof home !== 'string' || !home.trim()) {
    throw new UserError('cv-apply home directory is required.');
  }
  return assertSafeDirectory(home, {
    label: 'cv-apply home directory',
    expectedUid: options.expectedUid,
  });
}

export function assertSafeSubpath(home, relativePath, { label = 'storage entry', expectedType = 'dir', allowMissing = false, expectedUid } = {}) {
  const { realPath: homeReal } = assertSafeHome(home, { expectedUid });
  if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.includes('\0')) {
    throw new UserError(`${label} path is invalid.`);
  }
  if (isAbsolute(relativePath)) {
    throw new UserError(`${label} must be relative to cv-apply home: ${relativePath}`);
  }
  const homeResolved = resolve(home);
  const targetResolved = resolve(homeResolved, relativePath);
  const rel = relative(homeResolved, targetResolved);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new UserError(`${label} escapes or aliases cv-apply home: ${relativePath}`);
  }
  const segments = rel.split(sep).filter(Boolean);
  let current = homeResolved;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]);
    try {
      lstatSync(current, { bigint: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (!allowMissing) {
          throw new UserError(`${label} is missing: ${targetResolved}`);
        }
        return { exists: false, homeReal, targetPath: targetResolved, realPath: null, stat: null };
      }
      throw new UserError(`Could not inspect ${label} ${current}: ${err.message}`);
    }
    if (i < segments.length - 1) {
      assertSafeDirectory(current, {
        label: `${label} parent directory`,
        parentRealPath: homeReal,
        expectedUid,
      });
    } else {
      const checked = expectedType === 'file'
        ? assertSafeFile(current, { label, parentRealPath: homeReal, expectedUid })
        : assertSafeDirectory(current, { label, parentRealPath: homeReal, expectedUid });
      return {
        exists: true,
        homeReal,
        targetPath: targetResolved,
        realPath: checked.realPath,
        stat: checked.stat,
      };
    }
  }
  throw new UserError(`${label} path is invalid: ${relativePath}`);
}

function resolveProfilePath(targetPath) {
  const absolute = resolve(targetPath);
  const missing = [];
  let current = absolute;
  let existingLstat = null;
  for (;;) {
    try {
      existingLstat = lstatSync(current, { bigint: true });
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
      }
      const parent = dirname(current);
      if (parent === current) {
        throw new UserError(`Could not resolve browser profile path ${targetPath}.`);
      }
      missing.unshift(basename(current));
      current = parent;
    }
  }
  let canonical;
  try {
    canonical = realpathSync.native(current);
  } catch (err) {
    throw new UserError(`Could not resolve browser profile path ${targetPath} (${err.code ?? 'error'}): refusing unresolved or dangling link.`);
  }
  const exact = missing.length === 0;
  let stat = null;
  if (exact) {
    if (!existingLstat.isSymbolicLink()) {
      stat = existingLstat;
    } else {
      try {
        stat = statSync(canonical, { bigint: true });
      } catch (err) {
        throw new UserError(`Could not inspect browser profile path ${targetPath}: ${err.message}`);
      }
    }
  }
  return {
    lexical: absolute,
    resolved: join(canonical, ...missing),
    canonical,
    lstat: exact ? existingLstat : null,
    stat,
  };
}

function isCaseInsensitiveFs(existingDir) {
  let cur = existingDir;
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

function collectAncestorInodes(existingPath) {
  const inodes = [];
  let cur = existingPath;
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

function describeProfilePath(targetPath) {
  const info = resolveProfilePath(targetPath);
  return {
    ...info,
    ancestorInodes: collectAncestorInodes(info.canonical),
  };
}

function profilePathsOverlap(a, b, caseInsensitive) {
  if (pathsOverlap(a.lexical, b.lexical, caseInsensitive)) return true;
  if (pathsOverlap(a.resolved, b.resolved, caseInsensitive)) return true;
  if (a.stat && b.ancestorInodes.some((anc) => anc.dev === a.stat.dev && anc.ino === a.stat.ino)) return true;
  if (b.stat && a.ancestorInodes.some((anc) => anc.dev === b.stat.dev && anc.ino === b.stat.ino)) return true;
  return false;
}

export function homeId(home) {
  return createHash('sha256').update(canonicalPath(home)).digest('hex').slice(0, 12);
}

export function browserSessions(home) {
  const id = homeId(home);
  return {
    linkedin: `cv-apply-${id}`,
    form: `cv-apply-form-${id}`,
    itviec: `cv-apply-itviec-${id}`,
  };
}

export function siteBrowserProfile(home, site, config = null, { create = true, expectedUid } = {}) {
  if (isRetiredSource(site)) {
    throw new UserError(TOPDEV_CLOSED_MESSAGE);
  }
  if (site !== 'linkedin' && !Object.hasOwn(BOARD_PROFILE_DIRS, site)) {
    throw new UserError(`Unknown browser site: ${String(site)}`);
  }
  if (typeof home !== 'string' || !home.trim()) {
    throw new UserError('cv-apply home directory is required.');
  }
  const homeResolved = resolve(home);
  let homeExists = false;
  let homeReal = null;
  try {
    lstatSync(homeResolved, { bigint: true });
    homeExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new UserError(`Could not inspect cv-apply home directory ${homeResolved}: ${err.message}`);
    }
  }
  if (homeExists) {
    homeReal = assertSafeHome(home, { expectedUid }).realPath;
  }
  const homeInfo = resolveProfilePath(home);

  const resolvedConfig = config ?? readOptionalDocument(home, 'config', { expectedUid });
  const rawProfileDir = resolvedConfig?.browser?.profileDir;
  if (site === 'linkedin') {
    if (typeof rawProfileDir !== 'string' || !rawProfileDir.trim()) {
      throw new UserError('config.browser.profileDir must be a non-empty string.');
    }
  } else if (rawProfileDir !== undefined && rawProfileDir !== null && typeof rawProfileDir !== 'string') {
    throw new UserError('config.browser.profileDir must be a string.');
  }

  const configuredLinkedinDir = typeof rawProfileDir === 'string' && rawProfileDir.trim() ? rawProfileDir : 'browser-profile';
  if (configuredLinkedinDir.includes('\0') || isAbsolute(configuredLinkedinDir)) {
    throw new UserError(`LinkedIn browser profileDir (${configuredLinkedinDir}) must be a relative path inside cv-apply home.`);
  }
  const configuredLinkedinPath = resolve(homeResolved, configuredLinkedinDir);
  const linkedinRel = relative(homeResolved, configuredLinkedinPath);
  if (!linkedinRel || linkedinRel === '.' || linkedinRel === '..' || linkedinRel.startsWith(`..${sep}`) || isAbsolute(linkedinRel)) {
    throw new UserError(`LinkedIn browser profileDir (${configuredLinkedinDir}) cannot escape or alias cv-apply home.`);
  }

  const defaultLinkedinPath = join(home, 'browser-profile');
  const itviecPath = join(home, BOARD_PROFILE_DIRS.itviec);
  const formProfilePath = join(home, FORM_STORAGE_DIRS[0]);
  const formUploadPath = join(home, FORM_STORAGE_DIRS[1]);

  const configuredLinkedinInfo = describeProfilePath(configuredLinkedinPath);
  const itviecInfo = describeProfilePath(itviecPath);
  const retiredInfos = retiredProfileDirs().map((dir) => describeProfilePath(join(home, dir)));
  const formProfileInfo = describeProfilePath(formProfilePath);
  const formUploadInfo = describeProfilePath(formUploadPath);
  const caseInsensitive = isCaseInsensitiveFs(homeInfo.canonical);

  if (site === 'linkedin') {
    if (
      profilePathsOverlap(configuredLinkedinInfo, itviecInfo, caseInsensitive)
      || retiredInfos.some((info) => profilePathsOverlap(configuredLinkedinInfo, info, caseInsensitive))
      || profilePathsOverlap(configuredLinkedinInfo, formProfileInfo, caseInsensitive)
      || profilePathsOverlap(configuredLinkedinInfo, formUploadInfo, caseInsensitive)
    ) {
      throw new UserError(`LinkedIn browser profileDir (${configuredLinkedinPath}) cannot overlap ITviec, TopDev, or form storage directories.`);
    }
    if (homeExists) {
      assertSafeSubpath(home, configuredLinkedinDir, {
        label: 'LinkedIn browser profile directory',
        expectedType: 'dir',
        allowMissing: true,
        expectedUid,
      });
    }
    return {
      session: browserSessions(home).linkedin,
      profileDir: configuredLinkedinPath,
    };
  }

  const defaultLinkedinInfo = resolve(defaultLinkedinPath) === configuredLinkedinPath
    ? configuredLinkedinInfo
    : describeProfilePath(defaultLinkedinPath);
  const targetPath = itviecPath;
  const targetInfo = itviecInfo;

  if (targetInfo.lstat) {
    assertSafeDirectory(targetPath, {
      label: `${site} browser profile directory`,
      parentRealPath: homeReal,
      expectedUid,
    });
  }

  if (
    profilePathsOverlap(targetInfo, configuredLinkedinInfo, caseInsensitive)
    || profilePathsOverlap(targetInfo, defaultLinkedinInfo, caseInsensitive)
  ) {
    throw new UserError(`${site} browser profile directory ${targetPath} overlaps the LinkedIn browser profile.`);
  }
  if (retiredInfos.some((info) => profilePathsOverlap(targetInfo, info, caseInsensitive))) {
    throw new UserError(`${site} browser profile directory ${targetPath} overlaps a retired board profile.`);
  }
  if (
    profilePathsOverlap(targetInfo, formProfileInfo, caseInsensitive)
    || profilePathsOverlap(targetInfo, formUploadInfo, caseInsensitive)
  ) {
    throw new UserError(`${site} browser profile directory ${targetPath} overlaps form storage.`);
  }

  if (create && !targetInfo.lstat) {
    if (!homeExists) {
      mkdirSync(homeResolved, { recursive: true, mode: 0o700 });
      chmodSync(homeResolved, 0o700);
      homeReal = assertSafeHome(home, { expectedUid }).realPath;
    }
    mkdirSync(targetPath, { mode: 0o700 });
    chmodSync(targetPath, 0o700);
    assertSafeDirectory(targetPath, {
      label: `${site} browser profile directory`,
      parentRealPath: homeReal,
      expectedUid,
    });
  }

  return {
    session: browserSessions(home)[site],
    profileDir: targetPath,
  };
}

export function assertSafeFormStorage(home, { config = null, expectedUid } = {}) {
  const { realPath: homeReal } = assertSafeHome(home, { expectedUid });
  const resolvedConfig = config ?? readOptionalDocument(home, 'config', { expectedUid });
  const rawProfileDir = resolvedConfig?.browser?.profileDir;
  if (rawProfileDir !== undefined && rawProfileDir !== null && typeof rawProfileDir !== 'string') {
    throw new UserError('config.browser.profileDir must be a string.');
  }

  const profileCheck = assertSafeSubpath(home, FORM_STORAGE_DIRS[0], {
    label: 'form browser profile directory',
    expectedType: 'dir',
    allowMissing: true,
    expectedUid,
  });
  const uploadCheck = assertSafeSubpath(home, FORM_STORAGE_DIRS[1], {
    label: 'form upload staging directory',
    expectedType: 'dir',
    allowMissing: true,
    expectedUid,
  });

  const configuredLinkedinDir = typeof rawProfileDir === 'string' && rawProfileDir.trim() ? rawProfileDir : 'browser-profile';
  const configuredLinkedinPath = configuredLinkedinDir.includes('\0')
    ? join(home, 'browser-profile')
    : resolve(resolve(home), configuredLinkedinDir);
  const defaultLinkedinPath = join(home, 'browser-profile');
  const itviecPath = join(home, BOARD_PROFILE_DIRS.itviec);
  const formProfilePath = join(home, FORM_STORAGE_DIRS[0]);
  const formUploadPath = join(home, FORM_STORAGE_DIRS[1]);

  const formProfileInfo = describeProfilePath(formProfilePath);
  const formUploadInfo = describeProfilePath(formUploadPath);
  const configuredLinkedinInfo = describeProfilePath(configuredLinkedinPath);
  const defaultLinkedinInfo = resolve(defaultLinkedinPath) === configuredLinkedinPath
    ? configuredLinkedinInfo
    : describeProfilePath(defaultLinkedinPath);
  const itviecInfo = describeProfilePath(itviecPath);
  const retiredInfos = retiredProfileDirs().map((dir) => describeProfilePath(join(home, dir)));
  const caseInsensitive = isCaseInsensitiveFs(homeReal);

  if (profilePathsOverlap(formProfileInfo, formUploadInfo, caseInsensitive)) {
    throw new UserError('Form browser profile and upload staging directories cannot overlap.');
  }
  for (const [label, formInfo] of [['form-profile', formProfileInfo], ['form-upload', formUploadInfo]]) {
    if (
      profilePathsOverlap(formInfo, configuredLinkedinInfo, caseInsensitive)
      || profilePathsOverlap(formInfo, defaultLinkedinInfo, caseInsensitive)
      || profilePathsOverlap(formInfo, itviecInfo, caseInsensitive)
      || retiredInfos.some((info) => profilePathsOverlap(formInfo, info, caseInsensitive))
    ) {
      throw new UserError(`Form storage directory (${label}) cannot overlap LinkedIn, ITviec, or TopDev browser profiles.`);
    }
  }

  return {
    homeReal,
    profileDir: formProfilePath,
    uploadDir: formUploadPath,
    profileExists: profileCheck.exists,
    uploadExists: uploadCheck.exists,
  };
}

export function discardItviecProfile(home, { config = null, closeBrowser = null, expectedUid } = {}) {
  const { realPath: homeReal } = assertSafeHome(home, { expectedUid });
  const { session, profileDir } = siteBrowserProfile(home, 'itviec', config, { create: false, expectedUid });
  const expectedTargetReal = join(homeReal, BOARD_PROFILE_DIRS.itviec);
  const resolvedProfile = resolve(profileDir);

  let existed = false;
  try {
    lstatSync(resolvedProfile, { bigint: true });
    existed = true;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { site: 'itviec', session, profileDir, existed: false, discarded: false };
    }
    throw new UserError(`Could not inspect itviec browser profile directory ${resolvedProfile}: ${err.message}`);
  }

  const { realPath: targetReal } = assertSafeDirectory(profileDir, {
    label: 'itviec browser profile directory',
    parentRealPath: homeReal,
    expectedUid,
  });
  if (targetReal !== expectedTargetReal) {
    throw new UserError(`Refusing aliased ITviec browser profile directory: ${profileDir}`);
  }

  if (typeof closeBrowser === 'function') {
    closeBrowser({ session, profileDir });
  }

  let stillExists = false;
  try {
    lstatSync(targetReal, { bigint: true });
    stillExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new UserError(`Could not re-verify itviec browser profile directory ${targetReal}: ${err.message}`);
    }
  }
  if (stillExists) {
    const { realPath: recheckedReal } = assertSafeDirectory(targetReal, {
      label: 'itviec browser profile directory',
      parentRealPath: homeReal,
      expectedUid,
    });
    if (recheckedReal !== expectedTargetReal) {
      throw new UserError(`Refusing aliased ITviec browser profile directory: ${profileDir}`);
    }
    rmSync(targetReal, { recursive: true, force: true });
  }

  return { site: 'itviec', session, profileDir, existed, discarded: true };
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

export function initHome(home, options = {}) {
  if (typeof home !== 'string' || !home.trim()) {
    throw new UserError('cv-apply home directory is required.');
  }
  const resolvedHome = resolve(home);
  const created = [];
  try {
    lstatSync(resolvedHome, { bigint: true });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
    mkdirSync(resolvedHome, { recursive: true, mode: 0o700 });
    chmodSync(resolvedHome, 0o700);
    created.push('./');
  }
  const { realPath: homeReal } = assertSafeHome(home, options);
  for (const dir of DIRS) {
    const dirPath = join(home, dir);
    const resolvedDir = resolve(dirPath);
    try {
      lstatSync(resolvedDir, { bigint: true });
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new UserError(`Could not inspect ${dir} directory ${resolvedDir}: ${err.message}`);
      }
      mkdirSync(dirPath, { mode: 0o700 });
      chmodSync(dirPath, 0o700);
      created.push(`${dir}/`);
    }
    assertSafeDirectory(dirPath, {
      label: `${dir} directory`,
      parentRealPath: homeReal,
      expectedUid: options.expectedUid,
    });
  }
  for (const [kind, name] of Object.entries(FILES)) {
    const filePath = join(home, name);
    try {
      writeFileSync(filePath, serialize(defaultDocument(kind)), { flag: 'wx', mode: 0o600 });
      created.push(name);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    assertSafeFile(filePath, {
      label: name,
      parentRealPath: homeReal,
      expectedUid: options.expectedUid,
    });
  }
  return created;
}

export function readDocument(home, kind, options = {}) {
  const name = FILES[kind];
  const path = join(home, name);
  try {
    lstatSync(resolve(home), { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new UserError(`${name} is missing in ${home}; run init first.`);
    }
    throw new UserError(`Could not inspect cv-apply home directory ${resolve(home)}: ${err.message}`);
  }
  const { realPath: homeReal } = assertSafeHome(home, options);
  try {
    lstatSync(resolve(path), { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new UserError(`${name} is missing in ${home}; run init first.`);
    }
    throw new UserError(`Could not inspect ${name} in ${home}: ${err.message}`);
  }
  const { realPath } = assertSafeFile(path, {
    label: name,
    parentRealPath: homeReal,
    expectedUid: options.expectedUid,
  });
  let doc;
  try {
    doc = JSON.parse(readFileSync(realPath, 'utf8'));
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

export function writeDocument(home, kind, doc, options = {}) {
  const name = FILES[kind];
  const { realPath: homeReal } = assertSafeHome(home, options);
  const targetPath = join(homeReal, name);
  let targetExists = false;
  try {
    lstatSync(targetPath, { bigint: true });
    targetExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new UserError(`Could not inspect ${name} in ${home}: ${err.message}`);
    }
  }
  if (targetExists) {
    assertSafeFile(targetPath, {
      label: name,
      parentRealPath: homeReal,
      expectedUid: options.expectedUid,
    });
  }
  const tmp = join(homeReal, `${name}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, serialize(doc), { flag: 'wx', mode: 0o600 });
    assertSafeFile(tmp, {
      label: `${name} temporary file`,
      parentRealPath: homeReal,
      expectedUid: options.expectedUid,
    });
    renameSync(tmp, targetPath);
    assertSafeFile(targetPath, {
      label: name,
      parentRealPath: homeReal,
      expectedUid: options.expectedUid,
    });
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock(home, fn, options = {}) {
  try {
    lstatSync(resolve(home), { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new UserError(`${home} does not exist; run init first.`);
    }
    throw new UserError(`Could not inspect cv-apply home directory ${resolve(home)}: ${err.message}`);
  }
  const { realPath: homeReal } = assertSafeHome(home, options);
  const lock = join(homeReal, '.lock');
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      chmodSync(lock, 0o700);
      assertSafeDirectory(lock, {
        label: 'store lock directory',
        parentRealPath: homeReal,
        expectedUid: options.expectedUid,
      });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stat;
      try {
        stat = assertSafeDirectory(lock, {
          label: 'store lock directory',
          parentRealPath: homeReal,
          expectedUid: options.expectedUid,
        }).stat;
      } catch (verifyErr) {
        if (verifyErr?.cause?.code === 'ENOENT') continue;
        throw verifyErr;
      }
      const age = Date.now() - Number(stat.mtimeMs);
      if (age > LOCK_STALE_MS) {
        try {
          assertSafeDirectory(lock, {
            label: 'store lock directory',
            parentRealPath: homeReal,
            expectedUid: options.expectedUid,
          });
        } catch (verifyErr) {
          if (verifyErr?.cause?.code === 'ENOENT') continue;
          throw verifyErr;
        }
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
    try {
      assertSafeDirectory(lock, {
        label: 'store lock directory',
        parentRealPath: homeReal,
        expectedUid: options.expectedUid,
      });
      rmSync(lock, { recursive: true, force: true });
    } catch (verifyErr) {
      if (verifyErr?.cause?.code !== 'ENOENT') throw verifyErr;
    }
  }
}

export function updateDocument(home, kind, mutate, options = {}) {
  return withLock(home, () => {
    const doc = readDocument(home, kind, options);
    const result = mutate(doc);
    writeDocument(home, kind, doc, options);
    return result;
  }, options);
}

export const APPLY_LOCK_DIR = '.apply-lock';
export const APPLY_LOCK_MS = 2 * 60 * 60 * 1000;
export const DISCOVER_LOCK_DIR = '.discover-lock';
export const DISCOVER_LOCK_FRESH_MS = 60000;

export function readOptionalDocument(home, kind, options = {}) {
  const path = join(home, FILES[kind]);
  try {
    lstatSync(resolve(path), { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      try {
        lstatSync(resolve(home), { bigint: true });
      } catch (homeErr) {
        if (homeErr.code === 'ENOENT') return defaultDocument(kind);
        throw new UserError(`Could not inspect cv-apply home directory ${resolve(home)}: ${homeErr.message}`);
      }
      assertSafeHome(home, options);
      return defaultDocument(kind);
    }
  }
  return readDocument(home, kind, options);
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

export function persistRunRecord(home, dirRelative, runRecord, maxRuns) {
  return withLock(home, () => {
    const dir = join(home, dirRelative);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const filePath = join(home, runRecord.runFile);
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    writeFileSync(tmpPath, `${JSON.stringify(runRecord, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);

    const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
    if (files.length > maxRuns) {
      const entries = files.map((name) => {
        const full = join(dir, name);
        let at = '';
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8'));
          if (parsed && typeof parsed.at === 'string') at = parsed.at;
        } catch {}
        return { name, full, at };
      });
      entries.sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
      for (const stale of entries.slice(maxRuns)) {
        rmSync(stale.full, { force: true });
      }
    }
  });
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
