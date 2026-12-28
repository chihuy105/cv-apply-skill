import { createHash } from 'node:crypto';
import { UserError } from './store.mjs';

export const SOURCES = {
  linkedin: { label: 'LinkedIn' },
  manual: { label: 'Added by hand' },
  greenhouse: { label: 'Greenhouse' },
  lever: { label: 'Lever' },
  ashby: { label: 'Ashby' },
  itviec: { label: 'ITviec' },
  topdev: { label: 'TopDev' },
};

export const JOB_SOURCES = Object.keys(SOURCES);
export const VN_SOURCES = ['itviec'];
export const RETIRED_SOURCES = {
  topdev: { label: 'TopDev' },
};
export const KNOWN_JOB_SOURCES = [...new Set([...JOB_SOURCES, ...Object.keys(RETIRED_SOURCES)])];
export const TOPDEV_CLOSED_MESSAGE = 'TopDev has closed and moved to Saramin, which cv-apply does not support; use LinkedIn, ITviec, or Greenhouse, Lever, or Ashby job boards instead.';

export function isRetiredSource(source) {
  return typeof source === 'string' && Object.hasOwn(RETIRED_SOURCES, source.trim().toLowerCase());
}

export function isKnownJobSource(source) {
  return typeof source === 'string' && KNOWN_JOB_SOURCES.includes(source);
}

export function sourceLabel(source) {
  if (typeof source !== 'string') return String(source ?? '');
  if (Object.hasOwn(SOURCES, source)) return SOURCES[source].label;
  if (Object.hasOwn(RETIRED_SOURCES, source)) return RETIRED_SOURCES[source].label;
  return source;
}

const MAX_URL = 2000;
const TRACKING_PARAM = /^(?:utm_.+|gclid|fbclid|msclkid)$/i;
const LINKEDIN_VIEW = /^\/(?:comm\/)?jobs\/view\/(?:[^/]*-)?(\d{6,})\/?$/;
export const GREENHOUSE_PAGE_HOSTS = {
  us: ['job-boards.greenhouse.io', 'boards.greenhouse.io'],
  eu: ['job-boards.eu.greenhouse.io', 'boards.eu.greenhouse.io'],
};
const ATS_HOSTS = new Map([
  ...Object.values(GREENHOUSE_PAGE_HOSTS).flat().map((host) => [host, 'greenhouse']),
  ['jobs.lever.co', 'lever'],
  ['jobs.eu.lever.co', 'lever'],
  ['jobs.ashbyhq.com', 'ashby'],
]);
const ATS_EXAMPLES = {
  greenhouse: 'https://job-boards.greenhouse.io/<company>/jobs/<number>',
  lever: 'https://jobs.lever.co/<company>/<id>',
  ashby: 'https://jobs.ashbyhq.com/<company>/<id>',
};
const FORM_SUFFIX = { lever: 'apply', ashby: 'application' };
const VN_HOSTS = new Map([
  ['itviec.com', 'itviec'],
  ['www.itviec.com', 'itviec'],
  ['topdev.vn', 'topdev'],
  ['www.topdev.vn', 'topdev'],
]);
const VN_EXAMPLES = {
  itviec: 'https://itviec.com/it-jobs/<job-name>-<number>',
  topdev: 'https://topdev.vn/detail-jobs/<job-name>-<number>',
};
export const KNOWN_PORTAL_HOSTS = new Map([
  ['topcv.vn', { site: 'topcv', siteLabel: 'TopCV' }],
  ['www.topcv.vn', { site: 'topcv', siteLabel: 'TopCV' }],
  ['vietnamworks.com', { site: 'vietnamworks', siteLabel: 'VietnamWorks' }],
  ['www.vietnamworks.com', { site: 'vietnamworks', siteLabel: 'VietnamWorks' }],
  ['careerviet.vn', { site: 'careerviet', siteLabel: 'CareerViet' }],
  ['www.careerviet.vn', { site: 'careerviet', siteLabel: 'CareerViet' }],
  ['vieclamit.careerviet.vn', { site: 'careerviet', siteLabel: 'CareerViet' }],
  ['glints.com', { site: 'glints', siteLabel: 'Glints' }],
  ['www.glints.com', { site: 'glints', siteLabel: 'Glints' }],
  ['cake.me', { site: 'cake', siteLabel: 'Cake' }],
  ['www.cake.me', { site: 'cake', siteLabel: 'Cake' }],
  ['cakeresume.com', { site: 'cake', siteLabel: 'Cake' }],
  ['www.cakeresume.com', { site: 'cake', siteLabel: 'Cake' }],
  ['vieclam24h.vn', { site: 'vieclam24h', siteLabel: 'ViecLam24h' }],
  ['www.vieclam24h.vn', { site: 'vieclam24h', siteLabel: 'ViecLam24h' }],
  ['jobsgo.vn', { site: 'jobsgo', siteLabel: 'JobsGO' }],
  ['www.jobsgo.vn', { site: 'jobsgo', siteLabel: 'JobsGO' }],
  ['nodeflair.com', { site: 'nodeflair', siteLabel: 'NodeFlair' }],
  ['www.nodeflair.com', { site: 'nodeflair', siteLabel: 'NodeFlair' }],
]);
export const ITVIEC_JOB_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*-\d{1,10}$/;
export const TOPDEV_JOB_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*-(\d{5,10})$/;
export const BOARD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const BOARD_SOURCES = ['greenhouse', 'lever', 'ashby'];
export const BOARD_REGIONS = { lever: ['us', 'eu'] };
const NUMERIC_ID = /^\d{1,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashId(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

export function canonicalJobUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new UserError('url must be a link starting with http:// or https://.');
  if (text.length > MAX_URL) throw new UserError(`url must be at most ${MAX_URL} characters.`);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UserError('url is not a valid link.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UserError('url must start with http:// or https://.');
  if (url.username || url.password) throw new UserError('url must not contain a user name or password.');
  if (!url.hash.startsWith('#/') && !url.hash.startsWith('#!')) url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  return url.toString();
}

function isLinkedIn(url) {
  return url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com');
}

function linkedInJobId(url) {
  const view = LINKEDIN_VIEW.exec(url.pathname);
  if (view) return view[1];
  const current = url.searchParams.get('currentJobId');
  if (url.pathname.startsWith('/jobs/') && current && /^\d{6,}$/.test(current)) return current;
  return null;
}

function pathParts(url) {
  return url.pathname.split('/').filter((part) => part !== '');
}

function itviecJob(url) {
  const parts = pathParts(url);
  if (parts[0] !== 'it-jobs') return null;
  const direct = parts.length === 2 ? parts[1].toLowerCase() : null;
  const selected = (url.searchParams.get('job_selected') ?? '').toLowerCase();
  const slug = direct !== null && ITVIEC_JOB_SLUG.test(direct) ? direct : ITVIEC_JOB_SLUG.test(selected) ? selected : null;
  if (slug === null) return null;
  return { sourceId: hashId(slug), url: `https://itviec.com/it-jobs/${slug}` };
}

function topdevJob(url) {
  const parts = pathParts(url);
  if (parts.length !== 2 || parts[0] !== 'detail-jobs') return null;
  const slug = parts[1].toLowerCase();
  const match = TOPDEV_JOB_SLUG.exec(slug);
  if (!match) return null;
  return { sourceId: match[1], url: `https://topdev.vn/detail-jobs/${slug}` };
}

function greenhouseJob(url) {
  const parts = pathParts(url);
  if (parts.length === 3 && parts[1] === 'jobs' && BOARD_NAME.test(parts[0]) && NUMERIC_ID.test(parts[2])) {
    return { sourceId: parts[2], board: parts[0], url: `https://${url.hostname}/${parts[0]}/jobs/${parts[2]}` };
  }
  const token = url.searchParams.get('token');
  if (parts.length === 2 && parts[0] === 'embed' && parts[1] === 'job_app' && token !== null && NUMERIC_ID.test(token)) {
    const board = url.searchParams.get('for');
    if (board !== null && BOARD_NAME.test(board)) return { sourceId: token, board, url: `https://${url.hostname}/${board}/jobs/${token}` };
    return { sourceId: token, board: null, url: `https://${url.hostname}/embed/job_app?token=${token}` };
  }
  return null;
}

export const EMPLOYER_APPLY_SOURCES = ['greenhouse', 'lever', 'ashby'];

export function greenhouseRegionOfUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  return Object.keys(GREENHOUSE_PAGE_HOSTS).find((region) => GREENHOUSE_PAGE_HOSTS[region].includes(url.hostname)) ?? null;
}

export function leverRegionOfUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  if (url.hostname === 'jobs.eu.lever.co') return 'eu';
  if (url.hostname === 'jobs.lever.co') return 'us';
  return null;
}

export function routeRegionOfUrl(source, url) {
  if (source === 'greenhouse') return greenhouseRegionOfUrl(url);
  if (source === 'lever') return leverRegionOfUrl(url);
  return null;
}

function postingJob(url, formSuffix) {
  const parts = pathParts(url);
  const shapeOk = parts.length === 2 || (parts.length === 3 && parts[2] === formSuffix);
  if (!shapeOk || !BOARD_NAME.test(parts[0]) || !UUID.test(parts[1])) return null;
  const id = parts[1].toLowerCase();
  return { sourceId: id, board: parts[0], url: `https://${url.hostname}/${parts[0]}/${id}` };
}

export function hasVerifiedEmployerUrl(source, raw) {
  if (typeof raw !== 'string') return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return false;
  if (source === 'greenhouse') {
    if (greenhouseRegionOfUrl(raw) === null) return false;
    const parts = pathParts(url);
    return parts.length === 3 && parts[1] === 'jobs' && BOARD_NAME.test(parts[0]) && NUMERIC_ID.test(parts[2]);
  }
  if (source === 'lever') {
    return (url.hostname === 'jobs.lever.co' || url.hostname === 'jobs.eu.lever.co') && postingJob(url, 'apply') !== null;
  }
  if (source === 'ashby') {
    return url.hostname === 'jobs.ashbyhq.com' && postingJob(url, 'application') !== null;
  }
  return false;
}

export function identifyJobUrl(raw) {
  const canonical = canonicalJobUrl(raw);
  const url = new URL(canonical);
  if (isLinkedIn(url)) {
    const id = linkedInJobId(url);
    if (!id) throw new UserError(`This LinkedIn link is not a job link; use the job's own link, which looks like https://www.linkedin.com/jobs/view/<number>/.`);
    return { source: 'linkedin', sourceId: id, url: `https://www.linkedin.com/jobs/view/${id}/` };
  }
  const atsSource = ATS_HOSTS.get(url.hostname);
  if (atsSource) {
    const job = atsSource === 'greenhouse' ? greenhouseJob(url) : postingJob(url, FORM_SUFFIX[atsSource]);
    if (!job) throw new UserError(`This ${SOURCES[atsSource].label} link is not a job link; use the job's own link, which looks like ${ATS_EXAMPLES[atsSource]}.`);
    return { source: atsSource, sourceId: job.sourceId, board: job.board, url: job.url };
  }
  const vnSource = VN_HOSTS.get(url.hostname);
  if (vnSource) {
    const job = vnSource === 'itviec' ? itviecJob(url) : topdevJob(url);
    if (!job) throw new UserError(`This ${SOURCES[vnSource].label} link is not a job link; use the job's own link, which looks like ${VN_EXAMPLES[vnSource]}.`);
    return { source: vnSource, sourceId: job.sourceId, url: job.url };
  }
  const ghJid = url.searchParams.get('gh_jid');
  if (ghJid !== null && NUMERIC_ID.test(ghJid)) return { source: 'greenhouse', sourceId: ghJid, board: null, url: canonical };
  return { source: 'manual', sourceId: hashId(canonical), url: canonical };
}

export function detectManualSite(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const text = rawUrl.trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const found = KNOWN_PORTAL_HOSTS.get(url.hostname.toLowerCase());
  return found ? { site: found.site, siteLabel: found.siteLabel } : null;
}

export function jobSiteOf(job, { source = null, url = null } = {}) {
  const src = source ?? job?.source ?? null;
  if (src && src !== 'manual' && Object.hasOwn(SOURCES, src)) {
    return { site: src, siteLabel: SOURCES[src].label };
  }
  const detected = detectManualSite(url ?? job?.url);
  if (detected) return detected;
  if (typeof job?.site === 'string' && job.site && typeof job?.siteLabel === 'string' && job.siteLabel) {
    return { site: job.site, siteLabel: job.siteLabel };
  }
  return { site: 'manual', siteLabel: SOURCES.manual.label };
}

export function parseJobId(id) {
  if (typeof id !== 'string') return null;
  const colon = id.indexOf(':');
  if (colon <= 0) return null;
  const source = id.slice(0, colon);
  const sourceId = id.slice(colon + 1);
  if (!JOB_SOURCES.includes(source) || !/^[A-Za-z0-9_-]{1,64}$/.test(sourceId)) return null;
  return { source, sourceId };
}

export function verifiedJobIds(job) {
  if (!job || typeof job !== 'object') return [];
  const ids = new Set();
  if (typeof job.id === 'string' && job.id) ids.add(job.id);
  for (const alt of Array.isArray(job.alternates) ? job.alternates : []) {
    if (alt && typeof alt.id === 'string' && alt.id) ids.add(alt.id);
  }
  return [...ids];
}

export function jobIdentityKeys(job) {
  const keys = new Set(verifiedJobIds(job));
  if (job && typeof job.applyUrl === 'string' && job.applyUrl) {
    try {
      const found = identifyJobUrl(job.applyUrl);
      if (found.source !== 'linkedin') keys.add(`${found.source}:${found.sourceId}`);
    } catch {}
  }
  return [...keys];
}

export function collectAppliedKeys(jobsMap, entries) {
  const keys = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.jobId === 'string' && entry.jobId) keys.add(entry.jobId);
    if (typeof entry.routeJobId === 'string' && entry.routeJobId) keys.add(entry.routeJobId);
    if (Array.isArray(entry.identityKeys)) {
      for (const key of entry.identityKeys) {
        if (typeof key === 'string' && key) keys.add(key);
      }
    }
  }
  const jobEntries = Object.values(jobsMap && typeof jobsMap === 'object' ? jobsMap : {})
    .filter((job) => job && typeof job === 'object')
    .map((job) => jobIdentityKeys(job));
  let changed = true;
  while (changed) {
    changed = false;
    for (const jobKeys of jobEntries) {
      if (!jobKeys.some((key) => keys.has(key))) continue;
      for (const key of jobKeys) {
        if (!keys.has(key)) {
          keys.add(key);
          changed = true;
        }
      }
    }
  }
  return keys;
}

export function findCanonicalJob(jobsMap, jobId) {
  if (!jobsMap || typeof jobsMap !== 'object' || typeof jobId !== 'string' || !jobId) return null;
  if (Object.hasOwn(jobsMap, jobId)) return jobsMap[jobId];
  for (const job of Object.values(jobsMap)) {
    if (Array.isArray(job?.alternates) && job.alternates.some((alt) => alt && alt.id === jobId)) return job;
  }
  return null;
}

export function jobRoutes(job) {
  if (!job || typeof job !== 'object' || typeof job.id !== 'string' || !job.id) return [];
  const seen = new Set();
  const routes = [];
  const parsedPrimary = parseJobId(job.id);
  const primarySource = job.source ?? parsedPrimary?.source ?? null;
  const primarySourceId = job.sourceId ?? parsedPrimary?.sourceId ?? '';
  let primaryUrl = typeof job.url === 'string' ? job.url : null;
  let primaryBoard = typeof job.board === 'string' && job.board ? job.board : null;
  let primaryRegion = typeof job.region === 'string' && job.region ? job.region : null;
  if (primaryUrl && primarySource && (!primaryBoard || primaryRegion === null) && EMPLOYER_APPLY_SOURCES.includes(primarySource)) {
    try {
      const found = identifyJobUrl(primaryUrl);
      if (found.source === primarySource && found.sourceId === primarySourceId) {
        if (!primaryBoard && typeof found.board === 'string' && found.board) primaryBoard = found.board;
        if (hasVerifiedEmployerUrl(primarySource, found.url)) primaryUrl = found.url;
      }
    } catch {}
  }
  if (primaryRegion === null && primaryUrl && primarySource) {
    primaryRegion = routeRegionOfUrl(primarySource, primaryUrl);
  }
  seen.add(job.id);
  routes.push({
    id: job.id,
    source: primarySource,
    sourceId: primarySourceId,
    url: primaryUrl,
    board: primaryBoard,
    region: primaryRegion,
    easyApply: typeof job.easyApply === 'boolean' ? job.easyApply : null,
    origin: typeof job.origin === 'string' ? job.origin : null,
    primary: true,
  });

  for (const alt of Array.isArray(job.alternates) ? job.alternates : []) {
    if (!alt || typeof alt !== 'object' || typeof alt.id !== 'string' || !alt.id || seen.has(alt.id)) continue;
    const parsed = parseJobId(alt.id);
    if (!parsed) continue;
    const { source, sourceId } = parsed;
    let url = typeof alt.url === 'string' ? alt.url : null;
    let board = typeof alt.board === 'string' && alt.board ? alt.board : null;
    let region = typeof alt.region === 'string' && alt.region ? alt.region : null;
    if (url && (!board || region === null)) {
      try {
        const found = identifyJobUrl(url);
        if (found.source === source && found.sourceId === sourceId) {
          if (!board && typeof found.board === 'string' && found.board) board = found.board;
          if (hasVerifiedEmployerUrl(source, found.url)) url = found.url;
        }
      } catch {}
    }
    if (region === null && url) region = routeRegionOfUrl(source, url);
    seen.add(alt.id);
    routes.push({
      id: alt.id,
      source,
      sourceId,
      url,
      board,
      region,
      easyApply: typeof alt.easyApply === 'boolean' ? alt.easyApply : null,
      origin: typeof alt.origin === 'string' ? alt.origin : null,
      primary: false,
    });
  }
  return routes;
}

export function isSupportedEmployerRoute(route) {
  if (!route) return false;
  if (route.source === 'greenhouse') {
    return NUMERIC_ID.test(String(route.sourceId ?? '')) && typeof route.board === 'string' && BOARD_NAME.test(route.board);
  }
  if (route.source === 'lever') return hasVerifiedEmployerUrl('lever', route.url);
  if (route.source === 'ashby') return hasVerifiedEmployerUrl('ashby', route.url);
  return false;
}

export function isSupportedLinkedInRoute(route) {
  return Boolean(route && route.source === 'linkedin' && (route.easyApply === true || (route.easyApply === null && route.origin === 'manual')));
}

export function isUnattendedEmployerRoute(route) {
  if (!isSupportedEmployerRoute(route)) return false;
  if (route.source === 'lever') return true;
  if (route.source === 'greenhouse') return (route.region ?? greenhouseRegionOfUrl(route.url)) !== 'eu';
  return false;
}

export function isUnattendedLinkedInRoute(route) {
  return Boolean(route && route.source === 'linkedin' && route.easyApply === true);
}

export function isSourceEnabled(config, source) {
  const entry = config?.apply?.sources?.[source];
  if (!entry || typeof entry.enabledAt !== 'string') return false;
  if (source === 'linkedin') {
    return !config?.apply?.linkedinOff
      && Boolean(config?.apply?.linkedinApplyRiskAcceptedAt)
      && Boolean(config?.browser?.signedInAt);
  }
  return true;
}

function employerTier(route) {
  if (route.source === 'greenhouse') {
    return (route.region ?? greenhouseRegionOfUrl(route.url)) === 'eu' ? 2 : 0;
  }
  if (route.source === 'lever') return 1;
  if (route.source === 'ashby') return 3;
  return 4;
}

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareApplyRoutes(a, b) {
  const tierDiff = employerTier(a) - employerTier(b);
  if (tierDiff !== 0) return tierDiff;
  if (a.primary !== b.primary) return a.primary ? -1 : 1;
  return compareLex(a.id, b.id);
}

function compareFormRoutes(a, b) {
  if (a.primary !== b.primary) return a.primary ? -1 : 1;
  const tierDiff = employerTier(a) - employerTier(b);
  if (tierDiff !== 0) return tierDiff;
  return compareLex(a.id, b.id);
}

export function matchExplicitRoute(routes, selector) {
  const sel = typeof selector === 'string' ? selector.trim() : '';
  if (!sel) throw new UserError('route must be a job id or source name.');
  const exact = routes.find((r) => r.id === sel);
  if (exact) return exact;
  if (JOB_SOURCES.includes(sel)) {
    const matches = routes.filter((r) => r.source === sel).sort(compareApplyRoutes);
    if (matches.length > 0) return matches[0];
  }
  throw new UserError(`${routes[0]?.id ?? 'This job'} has no verified route matching "${sel}".`);
}

export function selectFormRoute(job, requestedId = null, { route = null } = {}) {
  const routes = jobRoutes(job);
  if (route !== null && route !== undefined && route !== '') {
    return matchExplicitRoute(routes, route);
  }
  if (requestedId && requestedId !== job?.id) {
    const requested = routes.find((r) => r.id === requestedId);
    if (requested && isSupportedEmployerRoute(requested)) return requested;
  }
  const supported = routes.filter(isSupportedEmployerRoute).sort(compareFormRoutes);
  if (supported.length > 0) return supported[0];
  return routes[0] ?? null;
}

export function selectApplyRoute(job, { config = null, mode = 'assisted', preferredRouteId = null, route = null, isRouteRejected = null } = {}) {
  const routes = jobRoutes(job);
  if (route !== null && route !== undefined && route !== '') {
    return matchExplicitRoute(routes, route);
  }
  if (preferredRouteId) {
    const pinned = routes.find((r) => r.id === preferredRouteId);
    if (pinned) return pinned;
  }
  const rejected = (r) => typeof isRouteRejected === 'function' && isRouteRejected(r) === true;
  const enabled = (r) => isSourceEnabled(config, r.source);
  const nonRejected = routes.filter((r) => !rejected(r));
  const pick = (list, pred) => list.filter(pred).sort(compareApplyRoutes)[0] ?? null;

  if (mode === 'auto') {
    return pick(nonRejected, (r) => isUnattendedEmployerRoute(r) && enabled(r))
      ?? pick(nonRejected, (r) => isUnattendedLinkedInRoute(r) && enabled(r))
      ?? pick(nonRejected, (r) => isSupportedEmployerRoute(r) && enabled(r))
      ?? pick(nonRejected, (r) => isSupportedEmployerRoute(r))
      ?? pick(nonRejected, (r) => isUnattendedLinkedInRoute(r) || isSupportedLinkedInRoute(r))
      ?? pick(routes, (r) => isSupportedEmployerRoute(r))
      ?? routes[0]
      ?? null;
  }

  return pick(nonRejected, (r) => isSupportedEmployerRoute(r) && enabled(r))
    ?? pick(nonRejected, (r) => isSupportedLinkedInRoute(r) && enabled(r))
    ?? pick(nonRejected, (r) => isSupportedEmployerRoute(r))
    ?? pick(nonRejected, (r) => isSupportedLinkedInRoute(r))
    ?? pick(routes, (r) => isSupportedEmployerRoute(r))
    ?? routes[0]
    ?? null;
}

export function unattendedApplyRoute(job, config, options = {}) {
  const selected = selectApplyRoute(job, { ...options, config, mode: 'auto' });
  const rejected = typeof options?.isRouteRejected === 'function' && options.isRouteRejected(selected) === true;
  if (!selected || rejected) return null;
  if (isUnattendedEmployerRoute(selected) || isUnattendedLinkedInRoute(selected)) return selected;
  return null;
}

const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f]/;

export function isSafeHttpUrl(raw, { httpsOnly = false } = {}) {
  if (typeof raw !== 'string') return false;
  const text = raw.trim();
  if (!text || text.length > MAX_URL || UNSAFE_URL_CHARS.test(text)) return false;
  let url;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && (httpsOnly || url.protocol !== 'http:')) return false;
  return url.username === '' && url.password === '';
}

export function selectHandoffRoute(job, { route = null } = {}) {
  const routes = jobRoutes(job);
  if (route !== null && route !== undefined && route !== '') {
    return matchExplicitRoute(routes, route);
  }
  if (routes.length === 0) return null;
  if (isSafeHttpUrl(routes[0].url)) return routes[0];
  return routes.find((r) => isSafeHttpUrl(r.url)) ?? routes[0];
}

export function handoffUrlOf(job, route, { formPageUrl = null } = {}) {
  if (
    route
    && route.source === 'linkedin'
    && route.primary === true
    && route.easyApply !== true
    && isSafeHttpUrl(job?.applyUrl, { httpsOnly: true })
  ) {
    return { url: new URL(job.applyUrl.trim()).href, urlSource: 'applyUrl' };
  }
  if (route && route.source === 'greenhouse' && isSafeHttpUrl(formPageUrl, { httpsOnly: true })) {
    return { url: new URL(formPageUrl.trim()).href, urlSource: 'formPage' };
  }
  const candidate = route?.url ?? job?.url ?? null;
  if (isSafeHttpUrl(candidate)) {
    return { url: new URL(candidate.trim()).href, urlSource: 'route' };
  }
  return { url: null, urlSource: null };
}

export function publicRoute(route) {
  if (!route) return null;
  return {
    id: route.id,
    source: route.source,
    url: route.url ?? null,
    board: route.board ?? null,
    region: route.region ?? null,
  };
}

const INBOX_JOB_KEY = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9_-]{1,64}$/;

export function normalizeInboxJobKey(raw) {
  if (typeof raw !== 'string') {
    throw new UserError('externalJobKey must be a non-empty string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 100 || !INBOX_JOB_KEY.test(trimmed)) {
    throw new UserError(`externalJobKey "${trimmed}" must look like <source>:<id> and be at most 100 characters.`);
  }
  return trimmed;
}

export function resolveInboxJob(jobsMap, externalJobKey) {
  if (!jobsMap || typeof jobsMap !== 'object' || typeof externalJobKey !== 'string') return null;
  const key = externalJobKey.trim();
  if (!key) return null;
  const direct = findCanonicalJob(jobsMap, key);
  if (direct) return direct;
  for (const job of Object.values(jobsMap)) {
    if (!job || typeof job !== 'object') continue;
    if (jobIdentityKeys(job).includes(key)) return job;
  }
  return null;
}

export function inboxJobUrlOf(job, route, { formPageUrl = null } = {}) {
  if (route && route.source === 'greenhouse' && isSafeHttpUrl(formPageUrl, { httpsOnly: true })) {
    return new URL(formPageUrl.trim()).href;
  }
  if (route && (isSupportedEmployerRoute(route) || isSupportedLinkedInRoute(route)) && isSafeHttpUrl(route.url)) {
    return new URL(route.url.trim()).href;
  }
  return handoffUrlOf(job, route, { formPageUrl }).url;
}

export function classifyInboxRoute(job, { config = null, isRouteRejected = null, formPageUrl = null } = {}) {
  const route = selectApplyRoute(job, { config, mode: 'assisted', isRouteRejected });
  const rejected = typeof isRouteRejected === 'function' && route ? isRouteRejected(route) === true : false;
  const autoFillable = Boolean(route) && ((isSupportedEmployerRoute(route) && !rejected) || isSupportedLinkedInRoute(route));
  if (autoFillable) {
    return {
      kind: 'auto-fill',
      route,
      canRemoteSend: isUnattendedEmployerRoute(route) || isUnattendedLinkedInRoute(route),
      jobUrl: inboxJobUrlOf(job, route, { formPageUrl }),
    };
  }
  const handoffRoute = selectHandoffRoute(job);
  return {
    kind: 'handoff',
    route: handoffRoute,
    canRemoteSend: false,
    jobUrl: handoffUrlOf(job, handoffRoute, { formPageUrl }).url,
  };
}

export const MAX_STANDARD_SKILL = 80;
export const SKILL_YEARS_QUESTION_ID_PREFIX = 'skill-years-';
const MAX_STANDARD_SKILL_YEARS = 80;

const SKILL_INVISIBLE_RANGES = [[0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f], [0xfeff, 0xfeff]];
const SKILL_INVISIBLE_RE = new RegExp(`[${SKILL_INVISIBLE_RANGES.map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`).join('')}]`, 'g');
const SKILL_CONTROL_RE = /[\r\n\u0000-\u001f\u007f-\u009f]/;

const SINGLE_SLASH_SKILLS = new Set(['ci/cd', 'ui/ux', 'ux/ui', 'pl/sql', 't/sql', 'tcp/ip', 'os/2', 'a/b testing']);

const SKILL_ALIASES = new Map([
  ['react.js', 'react'],
  ['reactjs', 'react'],
  ['react js', 'react'],
  ['node.js', 'node.js'],
  ['nodejs', 'node.js'],
  ['node', 'node.js'],
  ['next.js', 'next.js'],
  ['nextjs', 'next.js'],
  ['nest.js', 'nest.js'],
  ['nestjs', 'nest.js'],
  ['vue.js', 'vue'],
  ['vuejs', 'vue'],
  ['vue', 'vue'],
  ['nuxt.js', 'nuxt'],
  ['nuxtjs', 'nuxt'],
  ['nuxt', 'nuxt'],
  ['express.js', 'express'],
  ['expressjs', 'express'],
  ['express', 'express'],
  ['cpp', 'c++'],
  ['c++', 'c++'],
  ['csharp', 'c#'],
  ['c sharp', 'c#'],
  ['c#', 'c#'],
  ['dotnet', '.net'],
  ['.net', '.net'],
  ['golang', 'go'],
  ['go', 'go'],
  ['postgres', 'postgresql'],
  ['postgresql', 'postgresql'],
  ['k8s', 'kubernetes'],
  ['kubernetes', 'kubernetes'],
  ['js', 'javascript'],
  ['javascript', 'javascript'],
  ['ts', 'typescript'],
  ['typescript', 'typescript'],
  ['tailwindcss', 'tailwind'],
  ['tailwind css', 'tailwind'],
  ['tailwind', 'tailwind'],
  ['cicd', 'ci/cd'],
  ['ci/cd', 'ci/cd'],
  ['amazon web services', 'aws'],
  ['aws', 'aws'],
  ['google cloud', 'gcp'],
  ['google cloud platform', 'gcp'],
  ['gcp', 'gcp'],
  ['ruby on rails', 'ruby on rails'],
  ['rails', 'ruby on rails'],
  ['ror', 'ruby on rails'],
  ['sklearn', 'scikit learn'],
  ['scikit learn', 'scikit learn'],
  ['restful', 'rest api'],
  ['restful api', 'rest api'],
  ['rest api', 'rest api'],
]);

const GENERIC_NON_SKILL_KEYS = new Set([
  'overall', 'total', 'all', 'general', 'work', 'working', 'professional', 'relevant', 'related',
  'similar', 'applicable', 'hands on', 'practical', 'commercial', 'production', 'enterprise',
  'management', 'leadership', 'lead', 'experience', 'year', 'years', 'month', 'months',
  'full time', 'part time', 'paid', 'career', 'industry', 'job', 'role', 'position', 'field',
  'this role', 'this position', 'this job',
  'nam', 'thang', 'kinh nghiem', 'lam viec', 'thuc te', 'chuyen mon', 'lien quan',
  'tong', 'tong cong', 'cong viec', 'nghe nghiep', 'quan ly', 'vi tri nay', 'cong viec nay',
]);

const TAXONOMY_PARENTHETICAL_RE = /\s*\((?:programming language|language|framework|library|sdk|software|database|platform|tool|cloud platform|web framework|mobile framework|javascript library|javascript framework)\)\s*$/i;
const FORBIDDEN_SKILL_PUNCT_RE = /[()[\]{},;&]/;
const MULTI_SKILL_CONJUNCTION_RE = /\b(?:and|or|vs|versus|plus|va|hoac|hay)\b/i;
const INVALID_SKILL_CHAR_RE = /[^\p{L}\p{N}+#./\s_-]/u;

function foldDiacritics(text) {
  return String(text)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function cleanSkillCandidate(raw) {
  if (typeof raw !== 'string') return null;
  const noInvisible = raw.replace(SKILL_INVISIBLE_RE, '');
  if (SKILL_CONTROL_RE.test(noInvisible)) return null;
  const collapsed = noInvisible.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return collapsed.replace(TAXONOMY_PARENTHETICAL_RE, '').trim();
}

export function canonicalSkillKey(raw) {
  const candidate = cleanSkillCandidate(raw);
  if (!candidate) return null;
  if (FORBIDDEN_SKILL_PUNCT_RE.test(candidate)) return null;
  if (INVALID_SKILL_CHAR_RE.test(candidate)) return null;
  const foldedForCheck = foldDiacritics(candidate);
  if (MULTI_SKILL_CONJUNCTION_RE.test(foldedForCheck)) return null;
  if (candidate.includes('/') && !SINGLE_SLASH_SKILLS.has(foldedForCheck.toLowerCase())) return null;
  if (/(?<![+])\+(?![+])\s*[\p{L}\p{N}]/u.test(candidate) || /[\p{L}\p{N}]\s+\+/u.test(candidate)) return null;
  const normalized = foldedForCheck
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/g, '')
    .trim();
  if (!normalized || !/[\p{L}\p{N}]/u.test(normalized)) return null;
  if (GENERIC_NON_SKILL_KEYS.has(normalized)) return null;
  const aliased = SKILL_ALIASES.get(normalized) ?? normalized;
  if (GENERIC_NON_SKILL_KEYS.has(aliased)) return null;
  return aliased;
}

export function normalizeSkillInput(raw) {
  if (typeof raw !== 'string') {
    throw new UserError('skill must name one specific skill or tool (such as Flutter, Kotlin, React Native or C++), not overall experience or several skills together.');
  }
  const noInvisible = raw.replace(SKILL_INVISIBLE_RE, '');
  if (SKILL_CONTROL_RE.test(noInvisible)) {
    throw new UserError('skill must be one line with no control characters.');
  }
  const display = noInvisible.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(TAXONOMY_PARENTHETICAL_RE, '').trim();
  if (!display || display.length > MAX_STANDARD_SKILL) {
    throw new UserError(`skill must be 1 to ${MAX_STANDARD_SKILL} characters naming one specific skill or tool (such as Flutter, Kotlin, React Native or C++).`);
  }
  const skillKey = canonicalSkillKey(display);
  if (!skillKey) {
    throw new UserError('skill must name one specific skill or tool (such as Flutter, Kotlin, React Native or C++), not overall experience or several skills together.');
  }
  return { skill: display, skillKey };
}

export function skillYearsQuestionId(skillKey) {
  const digest = createHash('sha256').update(String(skillKey)).digest('hex');
  const hash8 = digest.slice(0, 8);
  const hash12 = digest.slice(0, 12);
  const slug = String(skillKey)
    .replace(/c\+\+/g, 'cpp')
    .replace(/c#/g, 'csharp')
    .replace(/\.net/g, 'dotnet')
    .replace(/\//g, '-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 35)
    .replace(/-+$/g, '');
  return slug ? `${SKILL_YEARS_QUESTION_ID_PREFIX}${slug}-${hash8}` : `${SKILL_YEARS_QUESTION_ID_PREFIX}${hash12}`;
}

export function isSkillYearsQuestionId(questionId) {
  return (
    typeof questionId === 'string' &&
    questionId.startsWith(SKILL_YEARS_QUESTION_ID_PREFIX) &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(questionId)
  );
}

const EN_NEGATION_RE = /\b(?:not|no|never|neither|nor|without|unable|cannot|ineligible|exempt|except|don'?t|won'?t|aren'?t|can'?t|isn'?t|doesn'?t|didn'?t|haven'?t|hasn'?t|wouldn'?t|couldn'?t)\b/i;
const VI_NEGATION_RE = /\b(?:khong co|khong phai|chua|ngoai tru|tru|khong bao gio|khong tung)\b/i;
const MONTHS_QUESTION_RE = /\b(?:how many months|months of experience|bao nhieu thang|may thang|so thang)\b/i;

const TRAILING_FORMAT_PARENS = [
  { re: /\s*\(\s*(?:in years|years|yr|yrs|nam|so nam|tinh bang nam)\s*\)\s*$/i, yearsUnit: true, wholeNumber: false },
  { re: /\s*\(\s*(?:numeric|number|number only|numbers only)\s*\)\s*$/i, yearsUnit: false, wholeNumber: false },
  { re: /\s*\(\s*(?:whole number|integer)\s*\)\s*$/i, yearsUnit: false, wholeNumber: true },
];
const TRAILING_UNIT_SUFFIX_RE = /(?:\s*,\s*(?:in\s+years?|years?|yrs?|nam|so nam|tinh bang nam)|\s*[-–—]\s*(?:in\s+)?(?:years?|yrs?|nam|so nam))\s*$/i;

const EN_NEUTRAL_MOD = '(?:(?:work|working|professional|hands[- ]on|practical|total|overall)\\s+)*';
const VI_NEUTRAL_MOD = '(?:(?:lam viec|thuc te|chuyen mon)\\s+)*';

const EN_VALUE_PATTERNS = [
  { re: new RegExp(`^how many years of ${EN_NEUTRAL_MOD}experience(?: do you have)? (?:with|in|using|working with|working in|developing with|developing in|building with) (.+)$`, 'd'), requiresUnit: false },
  { re: new RegExp(`^how many years of (.+?) ${EN_NEUTRAL_MOD}experience(?: do you have)?$`, 'd'), requiresUnit: false },
  { re: /^how many years have you (?:worked|been working) (?:with|in|using) (.+)$/d, requiresUnit: false },
  { re: /^how many years have you (?:used|had)(?: (?:with|in|using))? (.+)$/d, requiresUnit: false },
  { re: /^how many years (?:with|in|using) (.+?)(?: do you have)?$/d, requiresUnit: false },
  { re: new RegExp(`^(?:what is your )?(?:(?:total|overall|number of) )?years of ${EN_NEUTRAL_MOD}experience (?:with|in|using|working with|working in) (.+)$`, 'd'), requiresUnit: false },
  { re: new RegExp(`^(?:what is your )?(?:(?:total|overall|number of) )?years of (.+?) ${EN_NEUTRAL_MOD}experience$`, 'd'), requiresUnit: false },
  { re: new RegExp(`^please enter (?:your )?(?:number of )?years of ${EN_NEUTRAL_MOD}experience (?:with|in|using) (.+)$`, 'd'), requiresUnit: false },
  { re: /^(?:total |overall )?years (?:with|in|using) (.+)$/d, requiresUnit: false },
  { re: new RegExp(`^(.+?)(?:\\s*[-–—:]\\s*|\\s+)(?:total |overall )?years (?:of )?${EN_NEUTRAL_MOD}experience$`, 'd'), requiresUnit: false },
  { re: new RegExp(`^(.+?) ${EN_NEUTRAL_MOD}experience$`, 'd'), requiresUnit: true },
  { re: /^experience (?:with|in|using) (.+)$/d, requiresUnit: true },
];

const VI_VALUE_PATTERNS = [
  { re: new RegExp(`^(?:(?:ban|anh\\/chi|anh chi|ung vien)\\s+)?(?:co\\s+)?(?:tong\\s+|tong cong\\s+)?(?:bao nhieu|may)\\s+nam\\s+kinh nghiem\\s+${VI_NEUTRAL_MOD}(?:(?:voi|ve|trong|su dung|dung|lap trinh|phat trien)\\s+)?(.+?)(?:\\s+khong)?$`, 'd'), requiresUnit: false },
  { re: /^(?:(?:ban|anh\/chi|anh chi)\s+)?da\s+(?:lam viec|su dung|dung)\s+(?:(?:voi|bang|tren)\s+)?(.+?)\s+(?:duoc\s+)?(?:bao nhieu|may)\s+nam(?:\s+roi)?$/d, requiresUnit: false },
  { re: new RegExp(`^(?:tong\\s+)?so nam\\s+kinh nghiem\\s+${VI_NEUTRAL_MOD}(?:(?:voi|ve|trong|su dung|dung|lap trinh|phat trien)\\s+)?(.+)$`, 'd'), requiresUnit: false },
  { re: new RegExp(`^(.+?)(?:\\s*[-–—:]\\s*|\\s+)(?:tong\\s+)?so nam\\s+kinh nghiem(?:\\s+(?:lam viec|thuc te|chuyen mon))*$`, 'd'), requiresUnit: false },
  { re: new RegExp(`^kinh nghiem\\s+${VI_NEUTRAL_MOD}(?:(?:voi|ve|trong|su dung)\\s+)?(.+)$`, 'd'), requiresUnit: true },
  { re: new RegExp(`^(.+?)(?:\\s*[-–—:]\\s*|\\s+)kinh nghiem(?:\\s+(?:lam viec|thuc te|chuyen mon))*$`, 'd'), requiresUnit: true },
];

const EN_THRESHOLD_PATTERNS = [
  { re: new RegExp(`^do you have (at least|a minimum of|minimum|more than|over) (\\d+(?:\\.\\d+)?)\\+? years? of ${EN_NEUTRAL_MOD}experience (?:with|in|using|working with) (.+)$`, 'd'), compGroup: 1, numGroup: 2, skillGroup: 3 },
  { re: new RegExp(`^do you have (\\d+(?:\\.\\d+)?)\\+ years? of ${EN_NEUTRAL_MOD}experience (?:with|in|using|working with) (.+)$`, 'd'), compGroup: null, numGroup: 1, skillGroup: 2, defaultOp: '>=' },
  { re: new RegExp(`^do you have (\\d+(?:\\.\\d+)?) or more years? of ${EN_NEUTRAL_MOD}experience (?:with|in|using|working with) (.+)$`, 'd'), compGroup: null, numGroup: 1, skillGroup: 2, defaultOp: '>=' },
  { re: new RegExp(`^do you have (at least|a minimum of|minimum|more than|over) (\\d+(?:\\.\\d+)?)\\+? years? of (.+?) ${EN_NEUTRAL_MOD}experience$`, 'd'), compGroup: 1, numGroup: 2, skillGroup: 3 },
  { re: new RegExp(`^do you have (\\d+(?:\\.\\d+)?)\\+ years? of (.+?) ${EN_NEUTRAL_MOD}experience$`, 'd'), compGroup: null, numGroup: 1, skillGroup: 2, defaultOp: '>=' },
  { re: new RegExp(`^do you have (\\d+(?:\\.\\d+)?) or more years? of (.+?) ${EN_NEUTRAL_MOD}experience$`, 'd'), compGroup: null, numGroup: 1, skillGroup: 2, defaultOp: '>=' },
];

const VI_THRESHOLD_PATTERNS = [
  { re: new RegExp(`^(?:(?:ban|anh\\/chi|anh chi)\\s+)?co (it nhat|toi thieu|tren|hon) (\\d+(?:\\.\\d+)?)\\+? nam kinh nghiem ${VI_NEUTRAL_MOD}(?:(?:voi|ve|trong|su dung|dung)\\s+)?(.+?)(?: tro len)? khong$`, 'd'), compGroup: 1, numGroup: 2, skillGroup: 3 },
  { re: new RegExp(`^(?:(?:ban|anh\\/chi|anh chi)\\s+)?co tu (\\d+(?:\\.\\d+)?)\\+? nam (tro len )?kinh nghiem ${VI_NEUTRAL_MOD}(?:(?:voi|ve|trong|su dung|dung)\\s+)?(.+?)( tro len)? khong$`, 'd'), compGroup: null, numGroup: 1, skillGroup: 3, requireTroLen: [2, 4], defaultOp: '>=' },
  { re: new RegExp(`^(?:(?:ban|anh\\/chi|anh chi)\\s+)?co (\\d+(?:\\.\\d+)?)\\+ nam kinh nghiem ${VI_NEUTRAL_MOD}(?:(?:voi|ve|trong|su dung|dung)\\s+)?(.+?) khong$`, 'd'), compGroup: null, numGroup: 1, skillGroup: 2, defaultOp: '>=' },
];

const QUESTION_SCAFFOLD_WORDS = new Set([
  'how', 'many', 'what', 'which', 'when', 'where', 'who', 'why', 'do', 'does', 'did',
  'are', 'is', 'were', 'was', 'have', 'has', 'had', 'can', 'could', 'will', 'would', 'should',
  'please', 'enter', 'provide', 'specify', 'state', 'indicate', 'your', 'you', 'my', 'our', 'their',
  'his', 'her', 'this', 'that', 'these', 'those', 'if', 'any', 'much', 'number', 'amount', 'count',
  'ban', 'anh', 'chi', 'ung', 'vien', 'co', 'bao', 'nhieu', 'may', 'da', 'lam', 'vui', 'long', 'nhap', 'cho', 'biet',
  'as', 'at', 'for', 'to', 'from', 'since', 'before', 'after', 'a', 'an', 'the',
]);

const EXTRA_QUALIFIER_WORDS = new Set([
  'commercial', 'production', 'relevant', 'related', 'similar', 'applicable', 'leadership', 'management',
  'managing', 'leading', 'lead', 'architecting', 'enterprise', 'paid', 'recent', 'current', 'previous', 'past',
  'minimum', 'preferred', 'required', 'mandatory', 'industry', 'academic', 'internship', 'internships',
  'exclude', 'excluding', 'only', 'scale',
  'thuong mai', 'san pham', 'lien quan', 'tuong tu', 'quan ly', 'lanh dao', 'toi thieu', 'bat buoc', 'gan day', 'chi tinh',
]);

function foldWithMap(cleaned) {
  let folded = '';
  const startMap = [];
  const endMap = [];
  for (let i = 0; i < cleaned.length;) {
    const cp = cleaned.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    const ch = cleaned.slice(i, i + charLen);
    const f = foldDiacritics(ch).toLowerCase();
    for (let j = 0; j < f.length; j += 1) {
      folded += f[j];
      startMap.push(i);
      endMap.push(i + charLen);
    }
    i += charLen;
  }
  return { folded, startMap, endMap };
}

function stripFormatSuffixes(cleaned) {
  let text = cleaned;
  let hadExplicitYearsUnit = false;
  let wholeNumberOnly = false;
  let changed = true;
  while (changed) {
    changed = false;
    const hasQ = text.endsWith('?');
    const withoutQ = hasQ ? text.slice(0, -1).trim() : text;
    for (const target of [text, withoutQ]) {
      const folded = foldDiacritics(target).toLowerCase();
      for (const spec of TRAILING_FORMAT_PARENS) {
        const match = spec.re.exec(folded);
        if (match) {
          const map = foldWithMap(target);
          const cutAt = map.startMap[match.index];
          text = target.slice(0, cutAt).trim() + (target === withoutQ && hasQ ? '?' : '');
          if (spec.yearsUnit) hadExplicitYearsUnit = true;
          if (spec.wholeNumber) wholeNumberOnly = true;
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
    if (changed) continue;
    const foldedWithoutQ = foldDiacritics(withoutQ).toLowerCase();
    const unitMatch = TRAILING_UNIT_SUFFIX_RE.exec(foldedWithoutQ);
    if (unitMatch) {
      const map = foldWithMap(withoutQ);
      const cutAt = map.startMap[unitMatch.index];
      text = withoutQ.slice(0, cutAt).trim() + (hasQ ? '?' : '');
      hadExplicitYearsUnit = true;
      changed = true;
    }
  }
  return { text: text.replace(/\?+$/, '').trim(), hadExplicitYearsUnit, wholeNumberOnly };
}

function validateExtractedSkill(rawSkill) {
  const display = cleanSkillCandidate(rawSkill)?.replace(/\.+$/g, '').trim() ?? '';
  if (!display || display.length > MAX_STANDARD_SKILL) return null;
  const skillKey = canonicalSkillKey(display);
  if (!skillKey) return null;
  const foldedWords = foldDiacritics(display).toLowerCase().replace(/[-_]+/g, ' ').split(/\s+/).filter(Boolean);
  if (foldedWords.length === 0) return null;
  if (foldedWords.some((w) => QUESTION_SCAFFOLD_WORDS.has(w) || EXTRA_QUALIFIER_WORDS.has(w))) return null;
  const foldedJoined = foldedWords.join(' ');
  for (const phrase of EXTRA_QUALIFIER_WORDS) {
    if (phrase.includes(' ') && ` ${foldedJoined} `.includes(` ${phrase} `)) return null;
  }
  const rawKeyBeforeAlias = foldedJoined.replace(/\.+$/g, '').trim();
  if (display.split(/\s+/).length > 4 && !SKILL_ALIASES.has(rawKeyBeforeAlias)) return null;
  return { skill: display, skillKey };
}

export function parseSkillYearsQuestion(rawLabel) {
  if (typeof rawLabel !== 'string') return null;
  const noInvisible = rawLabel.replace(SKILL_INVISIBLE_RE, '');
  if (SKILL_CONTROL_RE.test(noInvisible)) return null;
  const collapsed = noInvisible.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;

  const foldedRaw = foldDiacritics(collapsed).toLowerCase();
  if (EN_NEGATION_RE.test(foldedRaw) || VI_NEGATION_RE.test(foldedRaw)) return null;
  if (MONTHS_QUESTION_RE.test(foldedRaw)) return null;

  const { text, hadExplicitYearsUnit, wholeNumberOnly } = stripFormatSuffixes(collapsed);
  if (!text) return null;

  const { folded, startMap, endMap } = foldWithMap(text);

  for (const pat of EN_THRESHOLD_PATTERNS) {
    const match = pat.re.exec(folded);
    if (!match) continue;
    const rawNum = Number(match[pat.numGroup]);
    if (!Number.isFinite(rawNum) || rawNum < 0 || rawNum > MAX_STANDARD_SKILL_YEARS) continue;
    const [fStart, fEnd] = match.indices[pat.skillGroup];
    const rawSkill = text.slice(startMap[fStart], endMap[fEnd - 1]);
    const valid = validateExtractedSkill(rawSkill);
    if (!valid) continue;
    const comp = pat.compGroup ? match[pat.compGroup] : null;
    const op = comp === 'more than' || comp === 'over' ? '>' : (pat.defaultOp ?? '>=');
    return { skill: valid.skill, skillKey: valid.skillKey, mode: 'threshold', op, threshold: rawNum, wholeNumberOnly: false };
  }

  for (const pat of VI_THRESHOLD_PATTERNS) {
    const match = pat.re.exec(folded);
    if (!match) continue;
    if (pat.requireTroLen && !pat.requireTroLen.some((grp) => Boolean(match[grp]))) continue;
    const rawNum = Number(match[pat.numGroup]);
    if (!Number.isFinite(rawNum) || rawNum < 0 || rawNum > MAX_STANDARD_SKILL_YEARS) continue;
    const [fStart, fEnd] = match.indices[pat.skillGroup];
    const rawSkill = text.slice(startMap[fStart], endMap[fEnd - 1]);
    const valid = validateExtractedSkill(rawSkill);
    if (!valid) continue;
    const comp = pat.compGroup ? match[pat.compGroup] : null;
    const op = comp === 'tren' || comp === 'hon' ? '>' : (pat.defaultOp ?? '>=');
    return { skill: valid.skill, skillKey: valid.skillKey, mode: 'threshold', op, threshold: rawNum, wholeNumberOnly: false };
  }

  for (const pat of [...EN_VALUE_PATTERNS, ...VI_VALUE_PATTERNS]) {
    if (pat.requiresUnit && !hadExplicitYearsUnit) continue;
    const match = pat.re.exec(folded);
    if (!match) continue;
    const [fStart, fEnd] = match.indices[1];
    const rawSkill = text.slice(startMap[fStart], endMap[fEnd - 1]);
    const valid = validateExtractedSkill(rawSkill);
    if (!valid) continue;
    return { skill: valid.skill, skillKey: valid.skillKey, mode: 'value', wholeNumberOnly };
  }

  return null;
}

export function extractSkillFromRemoteLabel(label, questionId) {
  if (typeof label !== 'string' || !isSkillYearsQuestionId(questionId)) return null;
  const noInvisible = label.replace(SKILL_INVISIBLE_RE, '');
  if (SKILL_CONTROL_RE.test(noInvisible)) return null;
  const cleaned = noInvisible.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const canonicalMatch = /^Years of experience with (.+)$/i.exec(cleaned);
  if (canonicalMatch) {
    const rawSkill = cleanSkillCandidate(canonicalMatch[1]);
    if (!rawSkill || rawSkill.length > MAX_STANDARD_SKILL) return null;
    const skillKey = canonicalSkillKey(rawSkill);
    if (!skillKey || skillYearsQuestionId(skillKey) !== questionId) return null;
    return { skill: rawSkill, skillKey };
  }
  const parsed = parseSkillYearsQuestion(cleaned);
  if (!parsed || parsed.mode !== 'value') return null;
  if (skillYearsQuestionId(parsed.skillKey) !== questionId) return null;
  return { skill: parsed.skill, skillKey: parsed.skillKey };
}

export function skillYearsIdentitySuffix(label) {
  const parsed = parseSkillYearsQuestion(label);
  if (parsed && /[+#./]/.test(parsed.skillKey)) return parsed.skillKey;
  return null;
}

const OPTION_PLACEHOLDERS = new Set([
  '', '-', '--', '—', 'select', 'please select', 'choose', 'select an option', 'choose an option', 'chon', 'vui long chon',
]);
const UNIT_PART = '(?:years?|yrs?|nam|months?|mos?|thang)';

function unitMultiplier(unit) {
  return unit && /^(?:months?|mos?|thang)$/i.test(unit) ? 1 / 12 : 1;
}

export function parseYearsOption(rawOption) {
  if (typeof rawOption !== 'string') return null;
  const folded = foldDiacritics(rawOption.replace(SKILL_INVISIBLE_RE, '').normalize('NFKC'))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return null;

  if (new RegExp(`^(?:0(?:\\s*${UNIT_PART})?|none|no experience|khong co|chua co|chua co kinh nghiem|khong co kinh nghiem)$`).test(folded)) {
    return { min: 0, minInc: true, max: 0, maxInc: true, isZero: true };
  }

  let m = new RegExp(`^(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?$`).exec(folded);
  if (m) {
    const v = Number(m[1]) * unitMultiplier(m[2]);
    return Number.isFinite(v) ? { min: v, minInc: true, max: v, maxInc: true } : null;
  }

  m = new RegExp(`^(?:tu\\s+)?(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?\\s*(?:-|–|—|to|den)\\s*(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?$`).exec(folded);
  if (m) {
    const u2 = m[4];
    const u1 = m[2] ?? u2;
    const a = Number(m[1]) * unitMultiplier(u1);
    const b = Number(m[3]) * unitMultiplier(u2);
    if (Number.isFinite(a) && Number.isFinite(b) && a < b) {
      return { min: a, minInc: true, max: b, maxInc: true };
    }
    return null;
  }

  m = new RegExp(`^(?:<|less than|under|fewer than|below|duoi|it hon)\\s*(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?$`).exec(folded);
  if (m) {
    const v = Number(m[1]) * unitMultiplier(m[2]);
    return Number.isFinite(v) && v > 0 ? { min: 0, minInc: true, max: v, maxInc: false, isLessThan: true } : null;
  }

  m = new RegExp(`^(?:<=|up to|at most|toi da)\\s*(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?$`).exec(folded);
  if (m) {
    const v = Number(m[1]) * unitMultiplier(m[2]);
    return Number.isFinite(v) ? { min: 0, minInc: true, max: v, maxInc: true } : null;
  }

  m = new RegExp(`^(\\d+(?:\\.\\d+)?)\\+(?:\\s*(${UNIT_PART}))?$`).exec(folded)
    ?? new RegExp(`^(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?\\s+or\\s+more$`).exec(folded)
    ?? new RegExp(`^(?:>=|at least|minimum|it nhat|toi thieu)\\s*(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?$`).exec(folded)
    ?? new RegExp(`^(?:tu\\s+)?(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PART})\\s+tro\\s+len$`).exec(folded)
    ?? new RegExp(`^tu\\s+(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?\\s+tro\\s+len$`).exec(folded);
  if (m) {
    const v = Number(m[1]) * unitMultiplier(m[2]);
    return Number.isFinite(v) ? { min: v, minInc: true, max: Infinity, maxInc: false } : null;
  }

  m = new RegExp(`^(?:>|more than|over|greater than|above|tren|hon|nhieu hon)\\s*(\\d+(?:\\.\\d+)?)(?:\\s*(${UNIT_PART}))?$`).exec(folded);
  if (m) {
    const v = Number(m[1]) * unitMultiplier(m[2]);
    return Number.isFinite(v) ? { min: v, minInc: false, max: Infinity, maxInc: false } : null;
  }

  return null;
}

export function matchSkillYearsOption(options, years, parsed, kind) {
  if (!Array.isArray(options) || options.length === 0 || !parsed || !Number.isFinite(years)) return null;

  if (parsed.mode === 'threshold') {
    if (kind !== 'yes-no' && !(kind === 'single-choice' && options.length === 2)) return null;
    let yesOption = null;
    let noOption = null;
    for (const opt of options) {
      if (typeof opt !== 'string') return null;
      const folded = foldDiacritics(opt.replace(SKILL_INVISIBLE_RE, '').normalize('NFKC')).toLowerCase().trim();
      if ((folded === 'yes' || folded === 'co') && yesOption === null) yesOption = opt;
      else if ((folded === 'no' || folded === 'khong') && noOption === null) noOption = opt;
      else return null;
    }
    if (yesOption === null || noOption === null) return null;
    const matched = parsed.op === '>=' ? years >= parsed.threshold : years > parsed.threshold;
    return matched ? yesOption : noOption;
  }

  if (parsed.mode === 'value') {
    if (kind !== 'single-choice') return null;
    const parsedOptions = [];
    for (const opt of options) {
      if (typeof opt !== 'string') return null;
      const folded = foldDiacritics(opt.replace(SKILL_INVISIBLE_RE, '').normalize('NFKC'))
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
      if (OPTION_PLACEHOLDERS.has(folded)) continue;
      const range = parseYearsOption(opt);
      if (!range) return null;
      parsedOptions.push({ option: opt, ...range });
    }
    if (parsedOptions.length === 0) return null;
    if (parsedOptions.some((o) => o.isZero)) {
      for (const o of parsedOptions) {
        if (o.isLessThan) o.minInc = false;
      }
    }
    const matches = parsedOptions.filter(
      (o) => (o.minInc ? years >= o.min : years > o.min) && (o.maxInc ? years <= o.max : years < o.max),
    );
    return matches.length === 1 ? matches[0].option : null;
  }

  return null;
}
