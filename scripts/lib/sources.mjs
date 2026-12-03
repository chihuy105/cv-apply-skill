import { createHash } from 'node:crypto';
import { UserError } from './store.mjs';

export const SOURCES = {
  linkedin: { label: 'LinkedIn' },
  manual: { label: 'Added by hand' },
};

export const JOB_SOURCES = Object.keys(SOURCES);

const MAX_URL = 2000;
const TRACKING_PARAM = /^(?:utm_.+|gclid|fbclid|msclkid)$/i;
const LINKEDIN_VIEW = /^\/(?:comm\/)?jobs\/view\/(?:[^/]*-)?(\d{6,})\/?$/;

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

export function identifyJobUrl(raw) {
  const canonical = canonicalJobUrl(raw);
  const url = new URL(canonical);
  if (isLinkedIn(url)) {
    const id = linkedInJobId(url);
    if (!id) throw new UserError(`This LinkedIn link is not a job link; use the job's own link, which looks like https://www.linkedin.com/jobs/view/<number>/.`);
    return { source: 'linkedin', sourceId: id, url: `https://www.linkedin.com/jobs/view/${id}/` };
  }
  return { source: 'manual', sourceId: hashId(canonical), url: canonical };
}
