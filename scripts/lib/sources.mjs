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
export const VN_SOURCES = ['itviec', 'topdev'];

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
