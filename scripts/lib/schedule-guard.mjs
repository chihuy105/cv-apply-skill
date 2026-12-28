import { parseArgs } from 'node:util';
import { readPrivateSubmissionJson } from './apply.mjs';
import { UserError } from './store.mjs';

export const CLI_OPTIONS = {
  'cv-count': { type: 'string' },
  url: { type: 'string' },
  pick: { type: 'string', multiple: true },
  title: { type: 'string' },
  'cookies-stdin': { type: 'boolean' },
  'accept-risk': { type: 'boolean' },
  live: { type: 'boolean' },
  'accept-upload': { type: 'boolean' },
  prepare: { type: 'boolean' },
  'inbox-approved': { type: 'boolean' },
  'inbox-remote': { type: 'boolean' },
  profile: { type: 'string', multiple: true },
  pages: { type: 'string' },
  run: { type: 'string' },
  source: { type: 'string', multiple: true },
  done: { type: 'boolean' },
  headed: { type: 'boolean' },
  headless: { type: 'boolean' },
  browser: { type: 'string' },
  company: { type: 'string' },
  region: { type: 'string' },
  'location-filter': { type: 'string' },
  status: { type: 'string', multiple: true },
  limit: { type: 'string' },
  'remote-id': { type: 'string' },
  unsynced: { type: 'boolean' },
  job: { type: 'string', multiple: true },
  confirmed: { type: 'boolean' },
  'override-page': { type: 'boolean' },
  'allow-same-company': { type: 'boolean' },
  'allow-firm-limits': { type: 'boolean' },
  'allow-gap-approval': { type: 'boolean' },
  'accept-skill': { type: 'string', multiple: true },
  'accept-rule': { type: 'string', multiple: true },
  'confirm-holds': { type: 'string' },
  'confirm-local-on': { type: 'boolean' },
  'follow-site': { type: 'boolean' },
  'in-place': { type: 'boolean' },
  'base-version': { type: 'string' },
  route: { type: 'string' },
  open: { type: 'boolean' },
  reveal: { type: 'boolean' },
  'approve-plan': { type: 'string' },
  unattended: { type: 'boolean' },
  token: { type: 'string' },
  bind: { type: 'boolean' },
  switch: { type: 'boolean' },
  'max-writes': { type: 'string' },
  search: { type: 'string' },
  since: { type: 'string' },
  max: { type: 'string' },
  network: { type: 'boolean' },
  'network-changed': { type: 'boolean' },
  'opened-linkedin': { type: 'boolean' },
  'before-consent': { type: 'boolean' },
  site: { type: 'string', multiple: true },
  reason: { type: 'string' },
  note: { type: 'string' },
  ranked: { type: 'boolean' },
  plain: { type: 'boolean' },
  'run-id': { type: 'string' },
  time: { type: 'string' },
  'any-network': { type: 'boolean' },
  until: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

export const REVIEWER_AGENT = 'cv-apply-reviewer';
export const SKILL_NAME = 'cv-apply:cv-apply';
export const CONNECTOR_PREFIX = 'mcp__plugin_cv-apply_cvbuilderkit__';
export const SCHEDULED_CONNECTOR_TOOLS = Object.freeze([
  'list_cvs',
  'get_cv',
  'get_cv_format',
  'get_cv_print_link',
  'record_job_application',
  'create_cv_variant',
  'update_cv_variant',
  'undo_last_ai_change',
].map((name) => `${CONNECTOR_PREFIX}${name}`));

export const CHECK_CONNECTOR_TOOLS = Object.freeze([`${CONNECTOR_PREFIX}list_cvs`]);
export const REFUSED_COMMAND_REASON = 'This cv-apply command is not available in a scheduled run.';

function command(words, args, options, heredoc, why) {
  return Object.freeze({ words: Object.freeze(words.split(' ')), args, options: Object.freeze(options), heredoc, why });
}

export const SCHEDULED_COMMANDS = Object.freeze([
  command('status', 0, ['browser'], false, 'reads the setup state at the start of the round'),
  command('autopilot preflight', 0, ['browser', 'network', 'site'], false, 'reads what stops applying'),
  command('autopilot shortlist', 0, ['max', 'profile'], false, 'picks the jobs of the round'),
  command('autopilot report', 0, ['since', 'browser'], false, 'reads the result for the report'),
  command('discover', 0, ['profile', 'pages', 'source', 'job', 'headed'], false, 'finds new jobs'),
  command('job show', 1, [], false, 'reads one job and its description'),
  command('apply account', 0, [], true, 'compares the CVBuilderKit account'),
  command('apply sync', 1, [], true, 'prepares one sent application for CVBuilderKit'),
  command('apply mark-synced', 1, ['remote-id'], true, 'marks one application as recorded on CVBuilderKit'),
  command('apply ready', 0, [], false, 'lists shortlisted jobs and their blockers'),
  command('apply questions', 1, ['route'], false, 'reads an application form'),
  command('apply prepare', 1, ['route', 'unattended', 'run-id'], false, 'builds and checks the apply plan'),
  command('apply fill', 1, ['run-id'], false, 'fills the form and stops for review'),
  command('apply review show', 1, ['run-id'], false, 'reads the filled form for the reviewer'),
  command('apply send', 1, ['run-id'], true, 'sends a form the reviewer passed'),
  command('apply abort', 1, ['run-id'], false, 'closes an application that will not be sent'),
  command('question list', 0, ['job', 'route'], false, 'reads the saved answers of one job'),
  command('question standard', 0, [], false, 'reads the standard answers for the reviewer'),
  command('priorities check', 0, [], false, 'reads the saved job priorities'),
  command('cv job-copy plan', 1, ['unattended', 'in-place'], true, 'plans the CV copy for one job'),
  command('cv job-copy check', 1, [], true, 'checks the drafted CV copy'),
  command('cv job-copy record', 1, [], true, 'records the created CV copy'),
  command('cv job-copy undo', 1, [], true, 'records an undone CV copy update'),
  command('cv check', 0, [], true, 'looks for example content before a CV download is used'),
  command('pdf generate', 1, ['job'], true, 'makes the CV PDF'),
  command('schedule wait', 0, ['until'], false, 'waits for the next allowed send'),
  command('notify', 0, [], true, 'sends at most one summary notification when items wait for the user'),
]);

export const CHECK_COMMANDS = Object.freeze([
  command('status', 0, ['browser'], false, 'reads the setup state'),
  command('apply account', 0, [], true, 'compares an account and changes nothing'),
]);

function findCommand(positionals, list = SCHEDULED_COMMANDS) {
  return list.find((entry) => positionals.length === entry.words.length + entry.args
    && entry.words.every((word, index) => positionals[index] === word)) ?? null;
}

function matchCommand(positionals, values, list, label) {
  const entry = findCommand(positionals, list);
  if (!entry) {
    throw new UserError(`cv-apply ${positionals.slice(0, 2).join(' ')} is not available in a ${label}; run it in a normal session.`);
  }
  const unlisted = Object.keys(values).find((name) => !entry.options.includes(name));
  if (unlisted !== undefined) {
    throw new UserError(`--${unlisted} is not available for cv-apply ${entry.words.join(' ')} in a ${label}.`);
  }
  return entry;
}

export function checkScheduledCommand(positionals, values, { check = false } = {}) {
  const entry = matchCommand(positionals, values, SCHEDULED_COMMANDS, 'scheduled run');
  if (entry.words.join(' ') === 'cv job-copy plan' && values.unattended !== true) {
    throw new UserError('A scheduled run plans a CV copy only with --unattended.');
  }
  if (!check) return entry;
  return matchCommand(positionals, values, CHECK_COMMANDS, 'schedule check');
}

const MAX_COMMAND_BYTES = 1024 * 1024;
const BARE_CHARACTER = /[A-Za-z0-9._:/=@%+,-]/;
const UNSAFE_QUOTED = /["'\\$`!\n]/;
const OPTION_PREFIX = /^--[A-Za-z][A-Za-z0-9-]*=$/;
const HEREDOC_MARKER = /^ <<'([A-Za-z_][A-Za-z0-9_]*)'$/;

const isPlainText = (text) => text !== '' && [...text].every((char) => char === ' ' || BARE_CHARACTER.test(char));

function readQuoted(line, start, exact = null) {
  const close = line.indexOf(line[start], start + 1);
  if (close < 0) return null;
  const inner = line.slice(start + 1, close);
  if (UNSAFE_QUOTED.test(inner) || !(inner === exact || isPlainText(inner))) return null;
  return { value: inner, end: close + 1 };
}

function readWord(line, start, exact) {
  if (line[start] === '"' || line[start] === "'") return readQuoted(line, start, exact);
  let end = start;
  while (end < line.length && BARE_CHARACTER.test(line[end])) end += 1;
  const bare = line.slice(start, end);
  if (!bare || bare.startsWith('=')) return null;
  if (line[end] !== '"' && line[end] !== "'") return { value: bare, end };
  if (!OPTION_PREFIX.test(bare)) return null;
  const quoted = readQuoted(line, end);
  return quoted && { value: `${bare}${quoted.value}`, end: quoted.end };
}

export function parseScheduledCommand(text, { scriptPath, nodePath }) {
  if (typeof text !== 'string' || !text || Buffer.byteLength(text) > MAX_COMMAND_BYTES) return null;
  if (/[^\P{Cc}\n]/u.test(text)) return null;
  const newline = text.indexOf('\n');
  const line = newline < 0 ? text : text.slice(0, newline);
  const words = [];
  let position = 0;
  let tag = null;
  for (;;) {
    const word = readWord(line, position, words.length === 1 ? scriptPath : null);
    if (!word) return null;
    words.push(word.value);
    position = word.end;
    if (position === line.length) break;
    const marker = HEREDOC_MARKER.exec(line.slice(position));
    if (marker) {
      tag = marker[1];
      break;
    }
    if (line[position] !== ' ') return null;
    position += 1;
  }
  const nodeWord = line.startsWith('node ') || words[0] === nodePath;
  if (!nodeWord || words.length < 2 || words[1] !== scriptPath) return null;
  if (tag === null) {
    if (newline >= 0 && newline !== text.length - 1) return null;
    return { words: words.slice(2), heredoc: null };
  }
  if (newline < 0) return null;
  const body = text.slice(newline + 1).split('\n');
  const close = body.indexOf(tag);
  if (close < 0) return null;
  const after = body.slice(close + 1);
  if (after.length > 1 || (after.length === 1 && after[0] !== '')) return null;
  return { words: words.slice(2), heredoc: body.slice(0, close).join('\n') };
}

const allow = (reason) => ({ decision: 'allow', reason });
const deny = (reason) => ({ decision: 'deny', reason });
const noOpinion = () => ({ decision: null, reason: null });

const off = (value) => value === undefined || value === false;

function decideBash(toolInput, paths, { check = false } = {}) {
  if (!off(toolInput.run_in_background) || !off(toolInput.dangerouslyDisableSandbox)) {
    return deny('A scheduled run uses no background and no unsandboxed command.');
  }
  const parsed = parseScheduledCommand(toolInput.command, paths);
  if (!parsed) return deny('A scheduled run takes one cv-apply command written as the instructions say, and nothing else.');
  try {
    const { values, positionals } = parseArgs({ args: parsed.words, allowPositionals: true, options: CLI_OPTIONS });
    const entry = checkScheduledCommand(positionals, values, { check });
    if (entry.heredoc !== (parsed.heredoc !== null)) return deny('This command has a heredoc that it does not take, or lacks the one it needs.');
  } catch {
    return deny(REFUSED_COMMAND_REASON);
  }
  return allow('A listed cv-apply command.');
}

export function decideToolUse(input, paths, { check = false } = {}) {
  const tool = input?.tool_name;
  if (typeof tool !== 'string') return deny('The tool call could not be read.');
  if ((input.agent_id ?? input.agent_type ?? null) !== null) {
    return tool === 'Read' ? noOpinion() : deny('A sub-agent of a scheduled run may only read.');
  }
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool === 'Bash') return decideBash(toolInput, paths, { check });
  if (tool === 'Agent' || tool === 'Task') {
    return toolInput.subagent_type === REVIEWER_AGENT ? allow('The reviewer sub-agent.') : deny('A scheduled run starts only the reviewer sub-agent.');
  }
  if (tool === 'Skill') {
    return toolInput.skill === SKILL_NAME ? allow('The cv-apply skill.') : deny('A scheduled run loads only the cv-apply skill.');
  }
  if (tool.startsWith('mcp__')) {
    const allowed = SCHEDULED_CONNECTOR_TOOLS.includes(tool) && (!check || CHECK_CONNECTOR_TOOLS.includes(tool));
    return allowed ? allow('A listed CVBuilderKit tool.') : deny('This connector tool is not available in a scheduled run.');
  }
  if (tool === 'Read' || tool === 'ToolSearch') return noOpinion();
  return deny('This tool is not available in a scheduled run.');
}

export function assertScheduledFill(home, jobId) {
  const plan = readPrivateSubmissionJson(home, jobId, 'plan.json');
  if (plan?.gapApproval) {
    throw new UserError(`A scheduled run never uses a one-job gap approval; leave ${jobId} for a watched run.`);
  }
  if (plan?.form?.onePageContactOnly === true || plan?.form?.noCv === true) {
    throw new UserError(`A scheduled daily run stops on a one-page LinkedIn Easy Apply form with no CV step or Review page; leave ${jobId} for a watched run.`);
  }
  if (plan?.form?.onePageWithResume === true || plan?.form?.shape === 'one-page-contact-resume') {
    throw new UserError(`A scheduled daily run stops on a one-page LinkedIn Easy Apply form with no Review page; leave ${jobId} for a watched run.`);
  }
  if (plan?.mode === 'auto') return;
  if (plan?.source === 'linkedin' && plan.form?.progress === 'unread') return;
  throw new UserError(`A scheduled run fills only a plan made with apply prepare ${jobId} --unattended, or reads a LinkedIn form for the first time; leave this job for the user.`);
}

export function assertScheduledSend(home, jobId, input) {
  const plan = readPrivateSubmissionJson(home, jobId, 'plan.json');
  if (plan?.gapApproval) {
    throw new UserError(`A scheduled run never sends a job with a one-job gap approval; leave ${jobId} for a watched run.`);
  }
  if (plan?.form?.onePageContactOnly === true || plan?.form?.noCv === true) {
    throw new UserError(`A scheduled daily run never sends a one-page LinkedIn Easy Apply form with no CV step or Review page; leave ${jobId} for a watched run.`);
  }
  if (plan?.form?.onePageWithResume === true || plan?.form?.shape === 'one-page-contact-resume') {
    throw new UserError(`A scheduled daily run never sends a one-page LinkedIn Easy Apply form with no Review page; leave ${jobId} for a watched run.`);
  }
  if (plan?.mode !== 'auto') {
    throw new UserError(`A scheduled run sends only a plan made with apply prepare ${jobId} --unattended; leave this job for the user.`);
  }
  if ((input.inboxClaim ?? null) !== null) {
    throw new UserError('A scheduled run sends no CVBuilderKit job inbox approval.');
  }
}
