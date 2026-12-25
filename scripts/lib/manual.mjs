import { UserError, readDocument, updateDocument } from './store.mjs';
import { WORK_TYPES, findBoard, normalizeCompanyName } from './settings.mjs';
import { createDuplicateIndex, duplicateKey, findDescriptionDuplicate, normalizeText } from './dedupe.mjs';
import { appliedJobIds, jobKey, mergeJobs } from './jobs.mjs';
import { BOARD_SOURCES, detectManualSite, hashId, identifyJobUrl, jobSiteOf } from './sources.mjs';
import { MAX_DESCRIPTION, acceptsBoardDescription, cleanDescription, mergeDuplicateJobInto, pruneDescriptions, readDescriptionText, writeJobDescription } from './descriptions.mjs';
import { readLinkDescription } from './link-description.mjs';

export { MAX_DESCRIPTION };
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

function pastedDescription(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new UserError('description must be text.');
  const text = cleanDescription(value);
  if (!text) return null;
  if (text.length > MAX_DESCRIPTION) throw new UserError(`description must be at most ${MAX_DESCRIPTION} characters; paste the main part of the job post.`);
  return text;
}

export function parseManualJob(input, { workTypeOrigin = 'manual' } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('The job must be a JSON object.');
  const title = cleanLine(input.title, 'title', 300, true);
  const company = cleanLine(input.company, 'company', 200, true);
  const location = cleanLine(input.location, 'location', 200, false);
  const salary = cleanLine(input.salary, 'salary', 200, false);
  const workType = input.workType === undefined || input.workType === null ? null : input.workType;
  if (workType !== null && !WORK_TYPES.includes(workType)) throw new UserError(`workType must be one of: ${WORK_TYPES.join(', ')}.`);
  const description = pastedDescription(input.description);
  const link = input.url === undefined || input.url === null || input.url === '' ? null : identifyJobUrl(input.url);
  if (link === null && description === null) throw new UserError("Give the job's link (url) or paste its description.");
  const identity = link ?? {
    source: 'manual',
    sourceId: hashId(JSON.stringify([duplicateKey({ company, title, location }), normalizeText(description)])),
    url: null,
  };
  const card = { id: identity.sourceId, source: identity.source, url: identity.url, title, company, location, workType, postedAt: null, easyApply: null, origin: 'manual' };
  if (workTypeOrigin === 'board' || workTypeOrigin === 'page') card.workTypeOrigin = workTypeOrigin;
  if (salary !== null) card.salary = salary;
  if (identity.board !== undefined) card.board = identity.board;
  if (identity.source === 'manual' && identity.url) {
    const detected = detectManualSite(identity.url);
    if (detected) {
      card.site = detected.site;
      card.siteLabel = detected.siteLabel;
    }
  }
  return { card, description };
}

export function addManualJob(home, input, { now = new Date().toISOString(), fetched = null, workTypeOrigin = 'manual' } = {}) {
  const { card, description } = parseManualJob(input, { workTypeOrigin });
  const config = readDocument(home, 'config');
  const appsDoc = readDocument(home, 'applications');
  return updateDocument(home, 'jobs', (doc) => {
    const appliedIds = appliedJobIds(appsDoc, doc);
    const [result] = mergeJobs(doc, [{ profileId: null, card }], { now, blocklist: config.companyBlocklist, appliedIds }).outcomes;
    if (result.outcome === 'blocked') return { id: result.id, outcome: 'blocked', duplicateOf: null, job: null };
    const duplicateOf = result.outcome === 'repost' ? result.repostOf : null;
    const job = doc.jobs[duplicateOf ?? result.id];
    if (job.source === 'manual' && !job.site && job.url) {
      const detected = detectManualSite(job.url);
      if (detected) {
        job.site = detected.site;
        job.siteLabel = detected.siteLabel;
      }
    }
    const candidateText = description !== null
      ? description
      : (fetched && typeof fetched.text === 'string' ? cleanDescription(fetched.text) : null);
    if (result.outcome === 'new' && candidateText) {
      const existingDup = findDescriptionDuplicate(doc.jobs, job, candidateText, {
        now,
        appliedIds,
        readDescription: (other) => readDescriptionText(home, other),
      });
      if (existingDup) {
        const merged = mergeDuplicateJobInto(home, doc, existingDup, job, { now, appliedIds });
        if (merged) {
          pruneDescriptions(home, doc, { now, appliedIds });
          const siteInfo = jobSiteOf(merged.canonical);
          const output = {
            id: result.id,
            outcome: 'duplicate',
            duplicateOf: merged.canonical.id,
            site: siteInfo.site,
            siteLabel: siteInfo.siteLabel,
            hasDescription: Boolean(merged.canonical.descriptionFile),
            job: { ...merged.canonical },
          };
          if (fetched && typeof fetched.note === 'string') output.descriptionNote = fetched.note;
          return output;
        }
      }
    }
    if (description !== null && !job.descriptionFile) {
      writeJobDescription(home, job, description, { source: 'pasted', now });
      pruneDescriptions(home, doc, { now, appliedIds });
    } else if (description === null && fetched && typeof fetched.text === 'string' && !job.descriptionFile && acceptsBoardDescription(job)) {
      writeJobDescription(home, job, fetched.text, { source: 'board-api', now });
      pruneDescriptions(home, doc, { now, appliedIds });
    }
    const siteInfo = jobSiteOf(job);
    const output = {
      id: result.id,
      outcome: OUTCOMES[result.outcome],
      duplicateOf,
      site: siteInfo.site,
      siteLabel: siteInfo.siteLabel,
      hasDescription: Boolean(job.descriptionFile),
      job: { ...job },
    };
    if (fetched && typeof fetched.note === 'string') output.descriptionNote = fetched.note;
    return output;
  });
}

function shouldFetchLinkDescription(home, card, description, now) {
  if (description !== null) return null;
  if (!BOARD_SOURCES.includes(card.source) || typeof card.board !== 'string') return null;
  const config = readDocument(home, 'config');
  const board = findBoard(config, card.source, card.board);
  if (!board) return null;
  const companyKey = normalizeCompanyName(card.company);
  const blocklist = Array.isArray(config.companyBlocklist) ? config.companyBlocklist : [];
  if (companyKey && blocklist.some((item) => normalizeCompanyName(item) === companyKey)) return null;
  const jobs = readDocument(home, 'jobs').jobs;
  const key = jobKey(card.source, card.id);
  const index = createDuplicateIndex(jobs);
  const existing = (Object.hasOwn(jobs, key) ? jobs[key] : null) ?? index.alternateOf(key) ?? index.findRepost(card, now);
  if (existing && (existing.descriptionFile || existing.descriptionForgottenAt)) return null;
  return board;
}

export async function addManualJobFromInput(home, input, { now = new Date().toISOString(), fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const { card, description } = parseManualJob(input);
  const board = shouldFetchLinkDescription(home, card, description, now);
  if (!board) return addManualJob(home, input, { now });
  const fetched = await readLinkDescription({ card, board, fetchImpl, sleep });
  return addManualJob(home, input, { now, fetched });
}
