#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';

const [claudePath, pluginId] = process.argv.slice(2);

function pluginScript() {
  const result = spawnSync(claudePath, ['plugin', 'list', '--json'], { encoding: 'utf8', timeout: 60000 });
  if (result.error || result.status !== 0) return null;
  try {
    const entry = JSON.parse(result.stdout).find((item) => item?.id === pluginId && item.enabled === true);
    const script = join(entry.installPath, 'scripts', 'cv-apply.mjs');
    return statSync(script).isFile() ? script : null;
  } catch {
    return null;
  }
}

const script = pluginScript();
if (!script) {
  process.stderr.write(`${new Date().toISOString()} cv-apply daily round not started: the cv-apply plugin is missing or disabled in Claude Code.\n`);
} else {
  const child = spawn(process.execPath, [script, 'schedule', 'run'], { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
  child.on('error', (err) => {
    process.stderr.write(`cv-apply daily round could not start: ${err.code ?? 'error'}\n`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    process.exitCode = code ?? 128 + constants.signals[signal];
  });
}
