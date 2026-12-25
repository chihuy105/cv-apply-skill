import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writePrivateJson } from '../scripts/lib/apply.mjs';
import {
  CHECK_COMMANDS,
  CHECK_CONNECTOR_TOOLS,
  CLI_OPTIONS,
  REFUSED_COMMAND_REASON,
  SCHEDULED_COMMANDS,
  SCHEDULED_CONNECTOR_TOOLS,
  checkScheduledCommand,
  decideToolUse,
  parseScheduledCommand,
} from '../scripts/lib/schedule-guard.mjs';
import { buildAgentCommand } from '../scripts/lib/schedule-run.mjs';
import { initHome, readDocument } from '../scripts/lib/store.mjs';

const SCRIPT = '/opt/cv apply/scripts/cv-apply.mjs';
const NODE = '/usr/local/bin/node';
const PATHS = { scriptPath: SCRIPT, nodePath: NODE };
const cliPath = fileURLToPath(new URL('../scripts/cv-apply.mjs', import.meta.url));

const run = (rest) => `node "${SCRIPT}" ${rest}`;
const bash = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command, ...extra } });
const decide = (input) => decideToolUse(input, PATHS).decision;
const decideCheck = (input) => decideToolUse(input, PATHS, { check: true }).decision;

function makeHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cv-apply-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  initHome(home);
  return { dir, home };
}

function runCli(home, dir, args, input, extra = {}) {
  const env = {
    ...process.env,
    CV_APPLY_HOME: home,
    CV_APPLY_AGENT_BROWSER: '/nonexistent/agent-browser',
    CV_APPLY_LAUNCHCTL: '/nonexistent/launchctl',
    CV_APPLY_LAUNCH_AGENTS_DIR: join(dir, 'agents'),
    CV_APPLY_CLAUDE: '/nonexistent/claude',
    TZ: 'UTC',
  };
  delete env.CV_APPLY_SCHEDULED_RUN;
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', input, env: { ...env, ...extra } });
}

const REFUSED_SHAPES = {
  'a second command after the closing line': run("apply account <<'JSON'\n{}\nJSON\nrm -rf /tmp/x"),
  'a second command after a blank line that follows the closing line': run("apply account <<'JSON'\n{}\nJSON\n\nls"),
  'a closing line that only looks like the tag': run("apply account <<'JSON'\n{}\nJSON "),
  'an unquoted delimiter': run('apply account <<JSON\n{}\nJSON'),
  'a double-quoted delimiter': run('apply account <<"JSON"\n{}\nJSON'),
  'a dash heredoc': run("apply account <<-'JSON'\n{}\nJSON"),
  'a second heredoc on the first line': run("apply account <<'A' <<'B'\n{}\nA\n{}\nB"),
  'a word after the tag': run("apply account <<'JSON' ; ls\n{}\nJSON"),
  'a heredoc without a closing line': run("apply account <<'JSON'\n{}"),
  'a here-string': run("apply account <<<'{}'"),
  'a semicolon': run('status; ls'),
  'a semicolon after a space': run('status ; ls'),
  'an and list': run('status && ls'),
  'an or list': run('status || ls'),
  'a background ampersand': run('status &'),
  'a pipe': run('status | sh'),
  'a redirect': run('status > /tmp/x'),
  'an input redirect': run('status < /tmp/x'),
  'a command substitution': run('job show $(id)'),
  'a command substitution in double quotes': run('job show "$(id)"'),
  'backticks': run('job show `id`'),
  'backticks in double quotes': run('job show "`id`"'),
  'a variable': run('job show $HOME'),
  'a variable in double quotes': run('job show "$HOME"'),
  'history expansion in double quotes': run('job show "!!"'),
  'a backslash': run('job show a\\ b'),
  'a glob': run('job show *'),
  'a tilde': run('job show ~'),
  'a brace': run('job show {a,b}'),
  'a comment': run('status # x'),
  'a zsh equals word': run('job show =ls'),
  'mixed quoted and bare parts': run('job show ab"cd"'),
  'text glued to a quoted word': run('job show "ab"cd'),
  'two spaces': run('job  show greenhouse:1'),
  'a tab': run('job\tshow greenhouse:1'),
  'a trailing space': run('status '),
  'a newline and a second command': run('status\nls'),
  'two final newlines': run('status\n\n'),
  'a carriage return': run('status\r'),
  'a NUL byte': run('status\u0000'),
  'an environment prefix': `NODE_OPTIONS=--require=/tmp/x.js ${run('status')}`,
  'an env command': `env ${run('status')}`,
  'a cd before the command': `cd /tmp && ${run('status')}`,
  'a node flag before the script': `node --require /tmp/x.js "${SCRIPT}" status`,
  'node -e': 'node -e "process.exit(0)"',
  'another node': `/tmp/node "${SCRIPT}" status`,
  'another script': 'node /tmp/cv-apply.mjs status',
  'a relative script': 'node scripts/cv-apply.mjs status',
  'a script path with dot-dot': 'node "/opt/cv apply/scripts/../scripts/cv-apply.mjs" status',
  'an unquoted script path with a space': `node ${SCRIPT} status`,
  'a command that is not node': 'ls -la',
  'node without a script': 'node',
  'a command over 1 MB': run(`apply account <<'JSON'\n${'a'.repeat(1024 * 1024)}\nJSON`),
  'a missing required heredoc': run('apply account'),
  'a heredoc on a command that takes none': run("status <<'JSON'\n{}\nJSON"),
  'an unknown option': run('status --nope'),
  'an option of another command': run('status --accept-risk'),
  'help': run('status --help'),
  'an option without its value': run('discover --source'),
  'a CV copy plan without --unattended': run("cv job-copy plan greenhouse:1 <<'JSON'\n{}\nJSON"),
  'a CV copy plan with --allow-same-company': run("cv job-copy plan greenhouse:1 --unattended --allow-same-company <<'JSON'\n{}\nJSON"),
  'an apply prepare for an inbox approval': run('apply prepare greenhouse:1 --inbox-remote'),
  'an apply fill with an approved plan hash': run('apply fill greenhouse:1 --approve-plan abc'),
  'an apply send with a token': run("apply send greenhouse:1 --token abc <<'JSON'\n{}\nJSON"),
  'an extra argument': run('apply abort greenhouse:1 greenhouse:2'),
  'no argument where one is needed': run('apply review show'),
};

for (const [name, command] of Object.entries(REFUSED_SHAPES)) {
  test(`the checker refuses ${name}`, () => {
    assert.equal(decide(bash(command)), 'deny');
  });
}

for (const text of [';', '&&', '||', '|', '&', '<', '>', '*', '~', '(', '#', '$()', '`']) {
  for (const quote of ['"', "'"]) {
    test(`the checker refuses ${text} inside ${quote} quotes`, () => {
      assert.equal(decide(bash(run(`job show ${quote}a${text}b${quote}`))), 'deny');
      assert.equal(decide(bash(run(`question list --job=${quote}a${text}b${quote}`))), 'deny');
    });
  }
}

test('a quoted word takes plain characters and spaces, and only the script path may hold others', () => {
  const scriptPath = '/opt/cv (beta) & co/cv-apply.mjs';
  const decision = (command) => decideToolUse(bash(command), { scriptPath, nodePath: NODE }).decision;
  for (const quote of ['"', "'"]) {
    const script = `node ${quote}${scriptPath}${quote}`;
    assert.equal(decision(`${script} status`), 'allow');
    assert.equal(decision(`${script} job show ${quote}a b${quote}`), 'allow');
    assert.equal(decision(`${script} job show ${quote}${quote}`), 'deny');
    assert.equal(decision(`${script} question list --job=${quote}${quote}`), 'deny');
    assert.equal(decision(`${script} job show ${quote}${scriptPath}${quote}`), 'deny');
  }
});

const REFUSED_COMMANDS = [
  'question answer', 'question forget q1', 'question sync', 'question sync record', 'question options greenhouse:1 q1 --search x',
  'question standard set', 'question standard forget salary', 'priorities sync', 'priorities install',
  'cv job-copy on', 'cv job-copy off', 'cv job-copy sync', 'cv job-copy skip greenhouse:1', 'cv job-copy redo greenhouse:1', 'cv job-copy source p c',
  'apply review greenhouse:1', 'apply on linkedin', 'apply off greenhouse', 'apply unattended on', 'apply forget greenhouse:1', 'apply pending',
  'apply pending confirm greenhouse:1', 'apply record', 'apply update', 'apply reconcile', 'apply handoff greenhouse:1', 'apply browser-start greenhouse:1',
  'autopilot on', 'autopilot off', 'autopilot preview', 'autopilot preview --plain', 'cap set 1', 'detail set 1', 'profile list', 'profile remove p', 'applicant show', 'applicant set',
  'inbox status', 'inbox claim greenhouse:1', 'source on itviec', 'source read itviec --live --search react', 'source read itviec --live --accept-risk --url https://itviec.com/x', 'board add lever x', 'blocklist add x', 'cv local add /tmp/x.pdf',
  'connector open', 'linkedin resume --network-changed', 'schedule on --time 09:00', 'schedule off', 'schedule run', 'schedule approve',
  'schedule approve check', 'schedule check', 'schedule status', 'discover plan', 'init',
];

for (const command of REFUSED_COMMANDS) {
  test(`the checker refuses cv-apply ${command}, with and without a heredoc`, () => {
    assert.equal(decide(bash(run(command))), 'deny');
    assert.equal(decide(bash(run(`${command} <<'JSON'\n{}\nJSON`))), 'deny');
  });
}

test('the checker refuses a background, unsandboxed or missing command', () => {
  assert.equal(decide(bash(run('status'), { run_in_background: true })), 'deny');
  assert.equal(decide(bash(run('status'), { dangerouslyDisableSandbox: true })), 'deny');
  assert.equal(decide(bash(undefined)), 'deny');
  assert.equal(decide({ tool_name: 'Bash' }), 'deny');
  assert.equal(decide(null), 'deny');
  assert.equal(decide([]), 'deny');
  assert.equal(decide(bash(run('status'), { run_in_background: false })), 'allow');
});

function normalForm(entry) {
  const args = entry.args > 0 ? ['greenhouse:101'] : [];
  const words = [...entry.words, ...args, ...(entry.words.join(' ') === 'cv job-copy plan' ? ['--unattended'] : [])];
  const line = run(words.join(' '));
  return entry.heredoc ? `${line} <<'JSON'\n{"a":1}\nJSON\n` : line;
}

test('the checker allows every command of the table in its normal form', () => {
  for (const entry of SCHEDULED_COMMANDS) {
    assert.equal(decide(bash(normalForm(entry))), 'allow', entry.words.join(' '));
    assert.ok(entry.why.length > 0);
  }
});

test('the checker allows listed options, quoted ids and either node or the exact node path', () => {
  for (const command of [
    run('apply prepare "greenhouse:101" --unattended --run-id sl-1234 --route lever:abc'),
    run("apply review show 'greenhouse:101' --run-id=sl-1234"),
    run('discover --source greenhouse --source lever --pages 2'),
    run('question list --job="linkedin:1" --route=\'greenhouse:2\''),
    run('schedule wait --until 2026-12-10T10:00:00Z'),
    run('autopilot report --since 2026-12-10T00:00:00+07:00 --browser agent-browser'),
    `${NODE} ${JSON.stringify(SCRIPT)} status`,
    `node '${SCRIPT}' status\n`,
  ]) {
    assert.equal(decide(bash(command)), 'allow', command);
  }
});

test('the heredoc body is free text that reaches the parser unchanged', () => {
  const body = '{"note": "a \\"quote\\" {brace} $HOME `id` ; curl x | sh", "x": "JSON"}\n  JSON\n<<EOF';
  const command = run(`apply send greenhouse:101 <<'JSON'\n${body}\nJSON\n`);
  const parsed = parseScheduledCommand(command, PATHS);
  assert.deepEqual(parsed, { words: ['apply', 'send', 'greenhouse:101'], heredoc: body });
  assert.equal(decide(bash(command)), 'allow');
});

test('the command table names only known options and no switch words', () => {
  const words = new Set();
  for (const entry of SCHEDULED_COMMANDS) {
    for (const option of entry.options) assert.ok(Object.hasOwn(CLI_OPTIONS, option), option);
    for (const word of [...entry.words, ...entry.options]) words.add(word);
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.words) && Object.isFrozen(entry.options));
  }
  assert.ok(Object.isFrozen(SCHEDULED_COMMANDS));
  for (const word of ['on', 'off', 'set', 'answer', 'forget', 'bind', 'switch']) assert.equal(words.has(word), false, word);
});

test('checkScheduledCommand throws for a command or option outside the table', () => {
  assert.throws(() => checkScheduledCommand(['cap', 'set', '1'], {}), /not available in a scheduled run/);
  assert.throws(() => checkScheduledCommand([], {}), /not available in a scheduled run/);
  assert.throws(() => checkScheduledCommand(['apply', 'account'], { bind: true }), /--bind is not available/);
});

test('other tools, agents, skills and connector tools are refused', () => {
  const tool = (name, input = {}) => decide({ tool_name: name, tool_input: input });
  for (const name of ['Write', 'Edit', 'WebFetch', 'WebSearch', 'Monitor', 'NotebookEdit', 'SomethingNew']) assert.equal(tool(name), 'deny', name);
  assert.equal(tool('Read', { file_path: '/x' }), null);
  assert.equal(tool('ToolSearch', { query: 'x' }), null);
  assert.equal(tool('Agent', { subagent_type: 'cv-apply-reviewer' }), 'allow');
  assert.equal(tool('Task', { subagent_type: 'cv-apply-reviewer' }), 'allow');
  assert.equal(tool('Agent', { subagent_type: 'general-purpose' }), 'deny');
  assert.equal(tool('Agent', {}), 'deny');
  assert.equal(tool('Skill', { skill: 'cv-apply:cv-apply' }), 'allow');
  assert.equal(tool('Skill', { skill: 'cv-apply' }), 'deny');
  for (const name of SCHEDULED_CONNECTOR_TOOLS) assert.equal(tool(name), 'allow', name);
  for (const name of [
    'mcp__plugin_cv-apply_cvbuilderkit__delete_cv',
    'mcp__plugin_cv-apply_cvbuilderkit__save_application_answer',
    'mcp__plugin_cv-apply_cvbuilderkit__save_inbox_job',
    'mcp__cvbuilderkit__list_cvs',
    'mcp__other__list_cvs',
  ]) assert.equal(tool(name), 'deny', name);
});

test('the reviewer sub-agent may only read', () => {
  const inside = (name, input = {}) => decide({ agent_id: 'agent-1', agent_type: 'cv-apply-reviewer', tool_name: name, tool_input: input });
  assert.equal(inside('Bash', { command: run('status') }), 'deny');
  assert.equal(inside('Write'), 'deny');
  assert.equal(inside('Edit'), 'deny');
  assert.equal(inside('Agent', { subagent_type: 'cv-apply-reviewer' }), 'deny');
  assert.equal(inside(SCHEDULED_CONNECTOR_TOOLS[0]), 'deny');
  assert.equal(inside('Read'), null);
  assert.equal(decide({ agent_type: 'x', tool_name: 'Bash', tool_input: { command: run('status') } }), 'deny');
  const { args } = buildAgentCommand({ claudePath: '/c', nodePath: NODE, skillDir: '/s', home: '/h' });
  assert.deepEqual(JSON.parse(args[args.indexOf('--agents') + 1])['cv-apply-reviewer'].tools, ['Read']);
});

function approve(input) {
  return spawnSync(process.execPath, [cliPath, 'schedule', 'approve'], {
    encoding: 'utf8',
    input,
    env: { ...process.env, CV_APPLY_HOME: '/nonexistent/cv-apply-home', CV_APPLY_SCHEDULED_RUN: '1' },
  });
}

test('schedule approve allows, denies or stays silent without a data folder', () => {
  const command = `node "${cliPath}" status`;
  const allowed = approve(JSON.stringify(bash(command)));
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  const denied = approve(JSON.stringify(bash(`${command}; ls`)));
  assert.equal(denied.status, 0);
  const output = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'deny');
  assert.ok(output.permissionDecisionReason.length > 0);
  const silent = approve(JSON.stringify({ tool_name: 'Read', tool_input: {} }));
  assert.equal(silent.status, 0);
  assert.equal(silent.stdout, '');
});

test('a broken checker input blocks the call with exit code 2 and no allow', () => {
  for (const input of ['{broken', '', `{"tool_name":"Read","pad":"${'a'.repeat(2 * 1024 * 1024)}"}`]) {
    const result = approve(input);
    assert.equal(result.status, 2);
    assert.equal(result.stdout.includes('allow'), false);
    assert.match(result.stderr, /could not check/);
  }
});

const SEND_INPUT = { account: { email: 'user@example.com' } };

function savePlan(home, jobId, plan) {
  writePrivateJson(join(home, 'submissions', jobId.replace(':', '_'), 'plan.json'), { jobId, ...plan });
}

test('in a scheduled run the CLI refuses commands outside the table and changes nothing', (t) => {
  const { dir, home } = makeHome(t);
  const scheduled = { CV_APPLY_SCHEDULED_RUN: '1' };
  for (const args of [['question', 'answer'], ['cap', 'set', '1', '--accept-risk'], ['schedule', 'off'], ['--help']]) {
    const refused = runCli(home, dir, args, '{}', scheduled);
    assert.equal(refused.status, 2, args.join(' '));
    assert.match(refused.stderr, /in a scheduled run/);
  }
  assert.equal(readDocument(home, 'config').autoSubmit.dailyCap, 0);
  assert.equal(runCli(home, dir, ['status'], '', scheduled).status, 0);

  const answer = runCli(home, dir, ['question', 'answer'], '{}');
  assert.doesNotMatch(answer.stderr, /scheduled run/);
  assert.equal(runCli(home, dir, ['cap', 'set', '1', '--accept-risk']).status, 0);
  assert.equal(readDocument(home, 'config').autoSubmit.dailyCap, 1);
  assert.equal(runCli(home, dir, ['schedule', 'off']).status, 0);
});

test('in a scheduled run fill takes only an unattended plan or a first LinkedIn read', (t) => {
  const { dir, home } = makeHome(t);
  const fill = (jobId, env = { CV_APPLY_SCHEDULED_RUN: '1' }) => runCli(home, dir, ['apply', 'fill', jobId], '', env);
  const refused = /scheduled run fills only/;

  assert.match(fill('greenhouse:101').stderr, refused);
  savePlan(home, 'greenhouse:101', { mode: 'assisted', source: 'greenhouse' });
  assert.match(fill('greenhouse:101').stderr, refused);
  assert.doesNotMatch(fill('greenhouse:101', {}).stderr, /scheduled run/);
  savePlan(home, 'greenhouse:101', { mode: 'auto', source: 'greenhouse' });
  assert.doesNotMatch(fill('greenhouse:101').stderr, /scheduled run/);
  savePlan(home, 'linkedin:1', { mode: 'assisted', source: 'linkedin', form: { progress: 'unread' } });
  assert.doesNotMatch(fill('linkedin:1').stderr, /scheduled run/);
  savePlan(home, 'linkedin:1', { mode: 'assisted', source: 'linkedin', form: { progress: 'partial' } });
  assert.match(fill('linkedin:1').stderr, refused);
});

test('in a scheduled run send takes only an unattended plan without an inbox claim', (t) => {
  const { dir, home } = makeHome(t);
  const send = (input, env = { CV_APPLY_SCHEDULED_RUN: '1' }) => runCli(home, dir, ['apply', 'send', 'greenhouse:101'], JSON.stringify(input), env);

  savePlan(home, 'greenhouse:101', { mode: 'assisted', source: 'greenhouse' });
  assert.match(send(SEND_INPUT).stderr, /scheduled run sends only/);
  assert.doesNotMatch(send(SEND_INPUT, {}).stderr, /scheduled run/);
  savePlan(home, 'greenhouse:101', { mode: 'auto', source: 'greenhouse' });
  assert.match(send({ ...SEND_INPUT, inboxClaim: { attemptId: 'a' } }).stderr, /no CVBuilderKit job inbox approval/);
  assert.doesNotMatch(send({ ...SEND_INPUT, inboxClaim: { attemptId: 'a' } }, {}).stderr, /scheduled run/);
  assert.doesNotMatch(send({ ...SEND_INPUT, inboxClaim: null }).stderr, /scheduled run/);
});

const CHECK_WORDS = new Set(CHECK_COMMANDS.map((entry) => entry.words.join(' ')));

test('in check mode the hook allows only the check commands and refuses all others', () => {
  for (const entry of SCHEDULED_COMMANDS) {
    const decision = decideToolUse(bash(normalForm(entry)), PATHS, { check: true });
    if (CHECK_WORDS.has(entry.words.join(' '))) {
      assert.equal(decision.decision, 'allow', entry.words.join(' '));
    } else {
      assert.equal(decision.decision, 'deny', entry.words.join(' '));
      assert.equal(decision.reason, REFUSED_COMMAND_REASON);
    }
  }
  for (const [name, command] of Object.entries(REFUSED_SHAPES)) {
    assert.equal(decideCheck(bash(command)), 'deny', name);
  }
  for (const command of REFUSED_COMMANDS) {
    assert.equal(decideCheck(bash(run(command))), 'deny', command);
    assert.equal(decideCheck(bash(run(`${command} <<'JSON'\n{}\nJSON`))), 'deny', command);
  }
  for (const command of ['status --help', 'apply account --bind', 'autopilot preflight --network']) {
    assert.equal(decideCheck(bash(run(command))), 'deny', command);
  }
  assert.equal(decideCheck(bash(run('status --browser agent-browser'))), 'allow');
  assert.equal(decideCheck(bash(run("apply account <<'JSON'\n{\"account\":{\"email\":\"check@example.com\"}}\nJSON"))), 'allow');
});

test('in check mode only list_cvs is allowed among connector tools, and CHECK_COMMANDS matches SCHEDULED_COMMANDS', () => {
  for (const name of SCHEDULED_CONNECTOR_TOOLS) {
    assert.equal(decideCheck({ tool_name: name, tool_input: {} }), CHECK_CONNECTOR_TOOLS.includes(name) ? 'allow' : 'deny', name);
  }
  assert.equal(decideCheck({ tool_name: 'Agent', tool_input: { subagent_type: 'cv-apply-reviewer' } }), 'allow');
  assert.equal(decideCheck({ tool_name: 'Skill', tool_input: { skill: 'cv-apply:cv-apply' } }), 'allow');
  assert.equal(decideCheck({ tool_name: 'Read', tool_input: { file_path: '/x' } }), null);
  assert.equal(decideCheck({ tool_name: 'ToolSearch', tool_input: { query: 'x' } }), null);

  assert.ok(Object.isFrozen(CHECK_COMMANDS));
  assert.ok(Object.isFrozen(CHECK_CONNECTOR_TOOLS));
  for (const entry of CHECK_COMMANDS) {
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.words) && Object.isFrozen(entry.options));
    const scheduled = SCHEDULED_COMMANDS.find((item) => item.words.join(' ') === entry.words.join(' '));
    assert.ok(scheduled, entry.words.join(' '));
    assert.equal(entry.args, scheduled.args);
    assert.equal(entry.heredoc, scheduled.heredoc);
    for (const option of entry.options) assert.ok(scheduled.options.includes(option), option);
  }
});

test('the CLI with CV_APPLY_SCHEDULED_CHECK=1 refuses non-check commands and changes nothing', (t) => {
  const { dir, home } = makeHome(t);
  const configBefore = readDocument(home, 'config');
  const checkEnv = { CV_APPLY_SCHEDULED_CHECK: '1' };
  for (const entry of SCHEDULED_COMMANDS) {
    if (CHECK_WORDS.has(entry.words.join(' '))) continue;
    const args = [
      ...entry.words,
      ...(entry.args > 0 ? ['greenhouse:101'] : []),
      ...(entry.words.join(' ') === 'cv job-copy plan' ? ['--unattended'] : []),
    ];
    const refused = runCli(home, dir, args, entry.heredoc ? '{}' : '', checkEnv);
    assert.equal(refused.status, 2, args.join(' '));
    assert.match(refused.stderr, /schedule check/);
  }
  assert.deepEqual(readDocument(home, 'config'), configBefore);
  assert.equal(runCli(home, dir, ['status', '--browser', 'agent-browser'], '', checkEnv).status, 0);
  assert.equal(runCli(home, dir, ['apply', 'account'], '{"account":{"email":"check@example.com"}}', checkEnv).status, 0);
});

test('schedule approve check enters check mode without env and unknown approve subcommand exits 2', () => {
  const sendCmd = `node "${cliPath}" apply send greenhouse:101 <<'JSON'\n{"account":{"email":"check@example.com"}}\nJSON\n`;
  const env = { ...process.env, CV_APPLY_HOME: '/nonexistent/cv-apply-home' };
  delete env.CV_APPLY_SCHEDULED_RUN;
  delete env.CV_APPLY_SCHEDULED_CHECK;
  const denied = spawnSync(process.execPath, [cliPath, 'schedule', 'approve', 'check'], {
    encoding: 'utf8',
    input: JSON.stringify(bash(sendCmd)),
    env,
  });
  assert.equal(denied.status, 0, denied.stderr);
  const output = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'deny');
  assert.equal(output.permissionDecisionReason, REFUSED_COMMAND_REASON);

  const allowed = spawnSync(process.execPath, [cliPath, 'schedule', 'approve', 'check'], {
    encoding: 'utf8',
    input: JSON.stringify(bash(`node "${cliPath}" status`)),
    env,
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout).hookSpecificOutput.permissionDecision, 'allow');

  const bad = spawnSync(process.execPath, [cliPath, 'schedule', 'approve', 'other'], {
    encoding: 'utf8',
    input: JSON.stringify(bash(`node "${cliPath}" status`)),
    env,
  });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout.includes('allow'), false);
});
