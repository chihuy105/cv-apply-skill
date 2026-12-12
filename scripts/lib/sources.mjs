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

function postingJob(url, formSuffix) {
  const parts = pathParts(url);
  const shapeOk = parts.length === 2 || (parts.length === 3 && parts[2] === formSuffix);
  if (!shapeOk || !BOARD_NAME.test(parts[0]) || !UUID.test(parts[1])) return null;
  const id = parts[1].toLowerCase();
  return { sourceId: id, board: parts[0], url: `https://${url.hostname}/${parts[0]}/${id}` };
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
