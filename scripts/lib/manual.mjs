import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError, readDocument, updateDocument } from './store.mjs';
import { WORK_TYPES } from './settings.mjs';
import { duplicateKey, normalizeText } from './dedupe.mjs';
import { appliedJobIds, mergeJobs } from './jobs.mjs';
import { hashId, identifyJobUrl } from './sources.mjs';

export const MAX_DESCRIPTION = 50000;
const DESCRIPTIONS_DIR = 'descriptions';
const OUTCOMES = { new: 'new', 'seen-again': 'seen-again', repost: 'duplicate', blocked: 'blocked' };

function cleanLine(value, label, max, required) {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new UserError(`${label} must be text.`);
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!text) {
    if (required) throw new UserError(`${label} is required.`);
    return null;
  }
  if (text.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  return text;
}

function cleanDescription(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError('description must be text.');
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ').trim();
  if (!text) return null;
  if (text.length > MAX_DESCRIPTION) throw new UserError(`description must be at most ${MAX_DESCRIPTION} characters; paste the main part of the job post.`);
  return text;
}

export function parseManualJob(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('The job must be a JSON object.');
  const title = cleanLine(input.title, 'title', 300, true);
  const company = cleanLine(input.company, 'company', 200, true);
  const location = cleanLine(input.location, 'location', 200, false);
  const workType = input.workType === undefined || input.workType === null ? null : input.workType;
  if (workType !== null && !WORK_TYPES.includes(workType)) throw new UserError(`workType must be one of: ${WORK_TYPES.join(', ')}.`);
  const description = cleanDescription(input.description);
  const link = input.url === undefined || input.url === null || input.url === '' ? null : identifyJobUrl(input.url);
  if (link === null && description === null) throw new UserError("Give the job's link (url) or paste its description.");
  const identity = link ?? {
    source: 'manual',
    sourceId: hashId(JSON.stringify([duplicateKey({ company, title, location }), normalizeText(description)])),
    url: null,
  };
  const card = { id: identity.sourceId, source: identity.source, url: identity.url, title, company, location, workType, postedAt: null, easyApply: null, origin: 'manual' };
  if (identity.board !== undefined) card.board = identity.board;
  return { card, description };
}

function writeDescription(home, relative, text) {
  mkdirSync(join(home, DESCRIPTIONS_DIR), { recursive: true, mode: 0o700 });
  const path = join(home, relative);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function addManualJob(home, input, { now = new Date().toISOString() } = {}) {
  const { card, description } = parseManualJob(input);
  const config = readDocument(home, 'config');
  const appliedIds = appliedJobIds(readDocument(home, 'applications'));
  return updateDocument(home, 'jobs', (doc) => {
    const [result] = mergeJobs(doc, [{ profileId: null, card }], { now, blocklist: config.companyBlocklist, appliedIds }).outcomes;
    if (result.outcome === 'blocked') return { id: result.id, outcome: 'blocked', duplicateOf: null, job: null };
    const duplicateOf = result.outcome === 'repost' ? result.repostOf : null;
    const job = doc.jobs[duplicateOf ?? result.id];
    if (description !== null && !job.descriptionFile) {
      const relative = `${DESCRIPTIONS_DIR}/${job.id.replace(':', '_')}.txt`;
      writeDescription(home, relative, description);
      job.descriptionFile = relative;
    }
    return { id: result.id, outcome: OUTCOMES[result.outcome], duplicateOf, job: { ...job } };
  });
}
