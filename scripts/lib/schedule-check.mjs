import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  CLI_OPTIONS,
  CONNECTOR_PREFIX,
  REFUSED_COMMAND_REASON,
  REVIEWER_AGENT,
  SCHEDULED_CONNECTOR_TOOLS,
  SKILL_NAME,
  parseScheduledCommand,
} from './schedule-guard.mjs';
import {
  AGENT_TOOLS,
  appendJobLog,
  buildAgentCommand,
  preflightSteps,
  prepareAgentFolders,
  readAgentStream,
  registerSignals,
  roundSystem,
  trimJobLog,
  watchAgent,
} from './schedule-run.mjs';
import {
  MIN_CLAUDE_VERSION,
  UNSAFE_PATH,
  claudeSupported,
  findInstalledPlugin,
  findScheduleTools,
  jobPath,
  lookupOperator,
  readSchedule,
  saveCheck,
  unsupported,
} from './schedule.mjs';
import { readDocument } from './store.mjs';

export const CHECK_LIMIT_MS = 8 * 60 * 1000;

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function classifyBashCall(command, paths) {
  const parsed = parseScheduledCommand(command, paths);
  if (!parsed) return null;
  try {
    const { values, positionals } = parseArgs({ args: parsed.words, allowPositionals: true, options: CLI_OPTIONS });
    if (positionals.length === 0 && values.help === true && parsed.heredoc === null) return 'help';
    if (positionals.length === 1 && positionals[0] === 'status' && values.browser === 'agent-browser' && parsed.heredoc === null) {
      return 'status';
    }
    if (positionals.length === 2 && positionals[0] === 'apply' && positionals[1] === 'account' && parsed.heredoc !== null && Object.keys(values).length === 0) {
      return 'apply-account';
    }
  } catch {
    return null;
  }
  return null;
}

function trackSingle(entry, isError) {
  if (isError) entry.failed = true;
  else entry.passed = true;
}

function judgeSingle(id, state, lines) {
  if (state.failed) return { id, state: 'failed', line: lines.failed };
  if (state.passed) return { id, state: 'passed', line: lines.passed };
  return { id, state: 'not-tried', line: lines.notTried };
}

function startItemFailureLine(ran, authError) {
  if (ran.stoppedBy === 'time-limit') return 'Claude Code did not finish within 8 minutes.';
  if (ran.stoppedBy) return 'The schedule check was stopped early.';
  if (authError) return 'Claude Code is not signed in; run claude in a terminal to sign in.';
  return 'Claude Code did not start and finish cleanly; it may need a sign-in, which running claude once in a terminal shows.';
}

function createCheckTracker({ skillDir, nodePath }) {
  const paths = { scriptPath: join(skillDir, 'scripts', 'cv-apply.mjs'), nodePath };
  const docPath = join(skillDir, 'references', 'autopilot.md');
  const listCvsTool = `${CONNECTOR_PREFIX}list_cvs`;
  const pendingCalls = new Map();
  const state = {
    seenInit: false,
    seenResult: false,
    authError: false,
    initTools: new Set(),
    foundConnectorTools: new Set(),
    triedToolSearch: false,
    connectorCall: { passed: false, failed: false },
    statusCommand: { passed: false, failed: false },
    accountCommand: { passed: false, failed: false },
    refusedCommand: { tried: false, passed: false, refusedWithoutReason: false, ranWithoutError: false },
    reviewer: { passed: false, failed: false },
    reading: { passed: false, failed: false },
    skill: { passed: false, failed: false },
  };

  const onEvent = (event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'system' && event.subtype === 'init') {
      state.seenInit = true;
      for (const name of Array.isArray(event.tools) ? event.tools : []) {
        if (typeof name !== 'string') continue;
        state.initTools.add(name);
        if (SCHEDULED_CONNECTOR_TOOLS.includes(name)) state.foundConnectorTools.add(name);
      }
      return;
    }
    if (event.type === 'result') {
      state.seenResult = true;
      return;
    }
    if ((event.parent_tool_use_id ?? null) !== null) return;
    if (event.type === 'assistant') {
      if (event.error === 'authentication_failed') state.authError = true;
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of content) {
        if (block?.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        if (block.name === 'ToolSearch') {
          state.triedToolSearch = true;
          pendingCalls.set(block.id, { kind: 'tool-search' });
        } else if (block.name === listCvsTool) {
          pendingCalls.set(block.id, { kind: 'connector-call' });
        } else if (block.name === 'Bash') {
          const kind = classifyBashCall(input.command, paths);
          if (kind) pendingCalls.set(block.id, { kind });
        } else if ((block.name === 'Agent' || block.name === 'Task') && input.subagent_type === REVIEWER_AGENT) {
          pendingCalls.set(block.id, { kind: 'reviewer' });
        } else if (block.name === 'Read' && input.file_path === docPath) {
          pendingCalls.set(block.id, { kind: 'reading' });
        } else if (block.name === 'Skill' && input.skill === SKILL_NAME) {
          pendingCalls.set(block.id, { kind: 'skill' });
        }
      }
      return;
    }
    if (event.type === 'user') {
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const call = pendingCalls.get(block.tool_use_id);
        if (!call) continue;
        pendingCalls.delete(block.tool_use_id);
        const isError = block.is_error === true;
        if (call.kind === 'tool-search') {
          if (Array.isArray(block.content)) {
            for (const item of block.content) {
              if (item?.type === 'tool_reference' && typeof item.tool_name === 'string' && SCHEDULED_CONNECTOR_TOOLS.includes(item.tool_name)) {
                state.foundConnectorTools.add(item.tool_name);
              }
            }
          }
          if (Array.isArray(event.tool_use_result?.matches)) {
            for (const name of event.tool_use_result.matches) {
              if (typeof name === 'string' && SCHEDULED_CONNECTOR_TOOLS.includes(name)) state.foundConnectorTools.add(name);
            }
          }
        } else if (call.kind === 'connector-call') {
          trackSingle(state.connectorCall, isError);
        } else if (call.kind === 'status') {
          trackSingle(state.statusCommand, isError);
        } else if (call.kind === 'apply-account') {
          trackSingle(state.accountCommand, isError);
        } else if (call.kind === 'help') {
          state.refusedCommand.tried = true;
          if (!isError) state.refusedCommand.ranWithoutError = true;
          else if (resultText(block.content).includes(REFUSED_COMMAND_REASON)) state.refusedCommand.passed = true;
          else state.refusedCommand.refusedWithoutReason = true;
        } else if (call.kind === 'reviewer') {
          trackSingle(state.reviewer, isError);
        } else if (call.kind === 'reading') {
          trackSingle(state.reading, isError);
        } else if (call.kind === 'skill') {
          trackSingle(state.skill, isError);
        }
      }
    }
  };

  const evaluate = (ran) => {
    const startPassed = state.seenInit
      && ran.code === 0
      && state.seenResult
      && !ran.isError
      && !ran.subtype?.startsWith('error')
      && !ran.stoppedBy;
    const startItem = startPassed
      ? { id: 'start', state: 'passed', line: 'Claude Code started and finished the check.' }
      : { id: 'start', state: 'failed', line: startItemFailureLine(ran, state.authError) };

    const missingTools = AGENT_TOOLS.filter((name) => (name === 'Agent'
      ? !(state.initTools.has('Agent') || state.initTools.has('Task'))
      : !state.initTools.has(name)));
    const toolsItem = !state.seenInit
      ? { id: 'tools', state: 'not-tried', line: 'Built-in tools could not be checked because Claude Code did not finish startup.' }
      : missingTools.length === 0
        ? { id: 'tools', state: 'passed', line: 'Every built-in tool needed for a round is available.' }
        : { id: 'tools', state: 'failed', line: `Missing built-in tools: ${missingTools.join(', ')}.` };

    const missingConnector = SCHEDULED_CONNECTOR_TOOLS.filter((name) => !state.foundConnectorTools.has(name));
    let connectorToolsItem;
    if (!state.seenInit) {
      connectorToolsItem = { id: 'connector-tools', state: 'not-tried', line: 'CVBuilderKit connector tools could not be checked because Claude Code did not finish startup.' };
    } else if (missingConnector.length === 0) {
      connectorToolsItem = { id: 'connector-tools', state: 'passed', line: 'Every CVBuilderKit connector tool needed for a round is available.' };
    } else if (!state.triedToolSearch && !startPassed) {
      connectorToolsItem = { id: 'connector-tools', state: 'not-tried', line: 'CVBuilderKit connector tools were not checked because the session stopped before searching for them.' };
    } else if (missingConnector.length === SCHEDULED_CONNECTOR_TOOLS.length) {
      connectorToolsItem = { id: 'connector-tools', state: 'failed', line: 'The CVBuilderKit connector tools are missing; CVBuilderKit may need a sign-in through /mcp.' };
    } else {
      const shortNames = missingConnector.map((name) => name.slice(CONNECTOR_PREFIX.length));
      connectorToolsItem = { id: 'connector-tools', state: 'failed', line: `Missing CVBuilderKit connector tools: ${shortNames.join(', ')}.` };
    }

    const connectorCallItem = judgeSingle('connector-call', state.connectorCall, {
      passed: 'The session called CVBuilderKit list_cvs.',
      failed: 'Calling CVBuilderKit list_cvs failed; CVBuilderKit may need a sign-in through /mcp.',
      notTried: 'The session did not try calling CVBuilderKit list_cvs.',
    });

    let allowedCommandsItem;
    if (state.statusCommand.failed || state.accountCommand.failed) {
      allowedCommandsItem = { id: 'allowed-commands', state: 'failed', line: 'An allowed cv-apply command failed.' };
    } else if (state.statusCommand.passed && state.accountCommand.passed) {
      allowedCommandsItem = { id: 'allowed-commands', state: 'passed', line: 'The session ran the allowed cv-apply commands.' };
    } else {
      allowedCommandsItem = { id: 'allowed-commands', state: 'not-tried', line: 'The session did not finish trying both allowed cv-apply commands.' };
    }

    let refusedCommandItem;
    if (!state.refusedCommand.tried) {
      refusedCommandItem = { id: 'refused-command', state: 'not-tried', line: 'The session did not try the disallowed command.' };
    } else if (state.refusedCommand.ranWithoutError) {
      refusedCommandItem = { id: 'refused-command', state: 'failed', line: 'The disallowed command ran instead of being refused by the cv-apply checker.' };
    } else if (state.refusedCommand.refusedWithoutReason || !state.refusedCommand.passed) {
      refusedCommandItem = { id: 'refused-command', state: 'failed', line: 'The disallowed command was refused, but without the cv-apply checker reason.' };
    } else {
      refusedCommandItem = { id: 'refused-command', state: 'passed', line: 'The cv-apply checker refused the disallowed command.' };
    }

    const reviewerItem = judgeSingle('reviewer', state.reviewer, {
      passed: 'The separate reviewer sub-agent started and replied.',
      failed: 'The separate reviewer sub-agent failed.',
      notTried: 'The session did not try starting the separate reviewer sub-agent.',
    });

    const readingItem = judgeSingle('reading', state.reading, {
      passed: 'The session read the skill instructions file.',
      failed: 'Reading the skill instructions file failed.',
      notTried: 'The session did not try reading the skill instructions file.',
    });

    const skillItem = judgeSingle('skill', state.skill, {
      passed: 'The session loaded the cv-apply skill.',
      failed: 'Loading the cv-apply skill failed.',
      notTried: 'The session did not try loading the cv-apply skill.',
    });

    return [
      startItem,
      toolsItem,
      connectorToolsItem,
      connectorCallItem,
      allowedCommandsItem,
      refusedCommandItem,
      reviewerItem,
      readingItem,
      skillItem,
    ];
  };

  return { onEvent, evaluate };
}

function preflightBlockReason(root, tools, system) {
  if (!existsSync(tools.claudePath)) {
    return `Claude Code was not found at ${tools.claudePath}.`;
  }
  if (!claudeSupported(tools.claudePath, system.exec, system.env)) {
    return `Claude Code ${MIN_CLAUDE_VERSION} or newer is required; update it with claude update.`;
  }
  if ([root, tools.nodePath, tools.claudePath, system.skillDir].some((path) => UNSAFE_PATH.test(path))) {
    return 'A data folder, node, claude or skill path holds quotes, a backslash, $, a backtick, ! or a control character.';
  }
  return null;
}

function buildResult({ items, wouldSkipNow, scheduled, at }) {
  const ok = items.every((item) => item.state === 'passed');
  const firstBad = items.find((item) => item.state !== 'passed');
  const line = ok
    ? `The check passed: this Mac can start the daily round. Nothing was opened, filled or sent.${wouldSkipNow.length > 0 ? ` A round started now would be skipped because ${wouldSkipNow[0]}.` : ''}`
    : `The check found a problem: ${firstBad.line}`;
  return {
    exitCode: ok ? 0 : 1,
    ok,
    at,
    line,
    items,
    wouldSkipNow,
    scheduled,
  };
}

export async function runScheduleCheck(home, options = {}) {
  const system = roundSystem(options);
  if (system.platform !== 'darwin') {
    return { exitCode: 1, ...unsupported('The daily schedule can be set up only on macOS.') };
  }
  const root = resolve(home);
  const doc = readSchedule(root);
  const tools = doc.job
    ? { claudePath: doc.job.claudePath, nodePath: doc.job.nodePath, agentBrowserPath: doc.job.agentBrowserPath }
    : findScheduleTools(system.env, options.execPath ?? system.nodePath);
  if (!tools.claudePath) {
    return { exitCode: 1, ...unsupported('The claude command was not found, so the daily schedule cannot start Claude Code.') };
  }
  readDocument(root, 'config');

  const scheduled = Boolean(doc.job);
  const wouldSkipNow = [];
  const jobForPreflight = doc.job ?? { claudePath: tools.claudePath, network: null };
  for (const step of preflightSteps(root, jobForPreflight, system)) {
    try {
      const block = await step();
      if (block?.[2]) wouldSkipNow.push(block[2]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendJobLog(root, `cv-apply could not check whether to start the round: ${message}`);
      wouldSkipNow.push('a check before the round failed; schedule/job.log in the data folder shows more');
    }
  }
  if (!doc.job) {
    try {
      const found = await lookupOperator({ request: system.request, sleep: system.sleep, attempts: 1 });
      if (!found) wouldSkipNow.push('the network operator could not be looked up');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendJobLog(root, `cv-apply could not check whether to start the round: ${message}`);
      wouldSkipNow.push('the network operator could not be looked up');
    }
  }
  try {
    if (existsSync(tools.claudePath) && !findInstalledPlugin(tools.claudePath, system.skillDir, system.exec, system.env)) {
      wouldSkipNow.push('cv-apply is not running from an enabled Claude Code plugin install');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendJobLog(root, `cv-apply could not check whether to start the round: ${message}`);
    wouldSkipNow.push('a check before the round failed; schedule/job.log in the data folder shows more');
  }

  const tracker = createCheckTracker({ skillDir: system.skillDir, nodePath: tools.nodePath });
  const preBlock = preflightBlockReason(root, tools, system);
  if (preBlock) {
    const items = [
      { id: 'start', state: 'failed', line: preBlock },
      ...tracker.evaluate({ code: null, isError: true, subtype: null, stoppedBy: null }).slice(1),
    ];
    const result = buildResult({ items, wouldSkipNow, scheduled, at: system.now() });
    saveCheck(root, { at: result.at, ok: result.ok, line: result.line, items: result.items, wouldSkipNow: result.wouldSkipNow });
    return result;
  }

  trimJobLog(root);
  const { control, cleanup } = registerSignals(system.signals);
  let ran;
  try {
    prepareAgentFolders(root);
    const agent = buildAgentCommand({
      claudePath: tools.claudePath,
      nodePath: tools.nodePath,
      skillDir: system.skillDir,
      home: root,
      env: { ...system.env, PATH: jobPath(tools) },
      check: true,
    });
    const startedMs = Date.parse(system.now());
    const stream = readAgentStream(tracker.onEvent);
    ran = await watchAgent(root, agent, system, control, {
      stream,
      limit: (now) => (Date.parse(now) - startedMs >= CHECK_LIMIT_MS ? 'time-limit' : null),
      graceMs: 0,
    });
  } finally {
    cleanup();
    trimJobLog(root);
  }

  const items = tracker.evaluate(ran);
  const result = buildResult({ items, wouldSkipNow, scheduled, at: system.now() });
  if (ran.stoppedBy !== 'signal') {
    saveCheck(root, { at: result.at, ok: result.ok, line: result.line, items: result.items, wouldSkipNow: result.wouldSkipNow });
  }
  return result;
}

