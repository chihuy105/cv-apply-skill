import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { MIN_AGENT_BROWSER, compareVersions } from './settings.mjs';

export const MIN_NODE_VERSION = '20.0.0';
export const MIN_PDF_AUTO_NODE_VERSION = '22.0.0';

export function platformKind(platform = process.platform) {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

export function parseNodeVersion(raw = process.version) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(raw ?? '').trim());
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3] ?? '0'}`;
}

export function parseGitVersion(output) {
  const match = /git\s+version\s+(\d+\.\d+(?:\.\d+)?)/i.exec(String(output ?? ''));
  return match ? match[1] : null;
}

function envValue(env, ...names) {
  if (!env || typeof env !== 'object') return '';
  for (const name of names) {
    if (typeof env[name] === 'string' && env[name].trim()) return env[name].trim();
  }
  const lower = Object.keys(env).map((key) => [key.toLowerCase(), env[key]]);
  for (const name of names) {
    const target = name.toLowerCase();
    const hit = lower.find(([key, val]) => key === target && typeof val === 'string' && val.trim());
    if (hit) return hit[1].trim();
  }
  return '';
}

export function chromeCandidates({ platform = process.platform, env = process.env } = {}) {
  const kind = platformKind(platform);
  if (kind === 'mac') {
    const home = envValue(env, 'HOME') || homedir();
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      posix.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
  }
  if (kind === 'windows') {
    const roots = [
      envValue(env, 'ProgramFiles', 'PROGRAMFILES'),
      envValue(env, 'ProgramFiles(x86)', 'PROGRAMFILES(X86)'),
      envValue(env, 'LocalAppData', 'LOCALAPPDATA'),
    ].filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const root of roots) {
      const candidate = win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
      const key = candidate.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(candidate);
      }
    }
    return out;
  }
  return [];
}

export function detectChrome({ platform = process.platform, env = process.env, exists = existsSync, runSync = spawnSync } = {}) {
  const override = envValue(env, 'CV_APPLY_CHROME');
  if (override) {
    return exists(override) ? { installed: true, path: override } : { installed: false, path: null };
  }
  const kind = platformKind(platform);
  if (kind === 'mac' || kind === 'windows') {
    for (const candidate of chromeCandidates({ platform, env })) {
      if (exists(candidate)) return { installed: true, path: candidate };
    }
    return { installed: false, path: null };
  }
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try {
      const result = runSync('which', [bin], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const found = result && !result.error && result.status === 0 ? String(result.stdout ?? '').trim().split(/\r?\n/)[0]?.trim() : '';
      if (found) return { installed: true, path: found };
    } catch {
    }
  }
  return { installed: false, path: null };
}

export function detectGit({ env = process.env, runSync = spawnSync } = {}) {
  const bin = envValue(env, 'CV_APPLY_GIT') || 'git';
  try {
    const result = runSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (!result || result.error || result.status !== 0) return { installed: false, version: null };
    const version = parseGitVersion(result.stdout);
    return version ? { installed: true, version } : { installed: false, version: null };
  } catch {
    return { installed: false, version: null };
  }
}

function nodeInstallFix(kind) {
  if (kind === 'mac') {
    return 'Ask the user first before installing Node.js 22 LTS (for example with `brew install node@22` or the official LTS installer at https://nodejs.org), then ask them to restart Claude or Codex.';
  }
  if (kind === 'windows') {
    return 'Ask the user first before installing Node.js 22 LTS (for example with `winget install OpenJS.NodeJS.LTS` or the official LTS installer at https://nodejs.org), then ask them to restart Claude or Codex.';
  }
  return 'Ask the user first before installing Node.js 22 LTS from https://nodejs.org or their Linux package manager, then ask them to restart their agent.';
}

function gitInstallFix(kind) {
  if (kind === 'mac') {
    return 'Ask the user first before installing Git on Mac (`xcode-select --install` or `brew install git`), then ask them to restart Claude or Codex if needed.';
  }
  if (kind === 'windows') {
    return 'Ask the user first before installing Git on Windows (`winget install Git.Git` or https://git-scm.com/downloads), then ask them to restart Claude or Codex.';
  }
  return 'Ask the user first before installing the `git` package with their Linux package manager.';
}

function chromeInstallFix(kind) {
  if (kind === 'mac') {
    return 'Ask the user first before installing Google Chrome (`brew install --cask google-chrome` or https://www.google.com/chrome/), or continue with agent-browser which brings its own browser.';
  }
  if (kind === 'windows') {
    return 'Ask the user first before installing Google Chrome (`winget install Google.Chrome` or https://www.google.com/chrome/), or continue with agent-browser which brings its own browser.';
  }
  return 'Ask the user first before installing Google Chrome from https://www.google.com/chrome/, or continue with agent-browser which brings its own browser.';
}

function agentBrowserInstallFix(kind, { installed }) {
  if (installed) {
    return 'Ask the user first before running `agent-browser upgrade`.';
  }
  if (kind === 'mac') {
    return 'Ask the user first before installing agent-browser (`npm install -g agent-browser` then `agent-browser install`, or `brew install agent-browser`); this downloads Chromium.';
  }
  return 'Ask the user first before installing agent-browser (`npm install -g agent-browser` then `agent-browser install`); this downloads Chromium.';
}

export function probeEnvironment({
  platform = process.platform,
  env = process.env,
  nodeVersion = process.version,
  hasWebSocket = typeof globalThis.WebSocket === 'function',
  agentBrowserVersion = null,
  exists = existsSync,
  runSync = spawnSync,
} = {}) {
  const kind = platformKind(platform);
  const parsedNode = parseNodeVersion(nodeVersion);
  const nodeSupported = Boolean(parsedNode) && compareVersions(parsedNode, MIN_NODE_VERSION) >= 0;
  const pdfAutoSupported = nodeSupported && Boolean(hasWebSocket);
  const node = {
    installed: Boolean(parsedNode),
    version: parsedNode,
    minimum: MIN_NODE_VERSION,
    supported: nodeSupported,
    pdfAutoSupported,
    pdfAutoMinimum: MIN_PDF_AUTO_NODE_VERSION,
  };
  const git = detectGit({ env, runSync });
  const chrome = detectChrome({ platform, env, exists, runSync });
  const abInstalled = Boolean(agentBrowserVersion);
  const abSupported = abInstalled && compareVersions(agentBrowserVersion, MIN_AGENT_BROWSER) >= 0;
  const agentBrowser = {
    installed: abInstalled,
    version: agentBrowserVersion ?? null,
    minimum: MIN_AGENT_BROWSER,
    supported: abSupported,
  };

  const checks = [
    {
      id: 'node',
      ok: node.supported,
      required: true,
      summary: node.supported
        ? `Node.js ${node.version} is installed.`
        : `Node.js ${MIN_NODE_VERSION} or newer is required (found ${parsedNode ?? String(nodeVersion ?? 'none')}).`,
      fix: node.supported ? null : nodeInstallFix(kind),
    },
    {
      id: 'pdf-auto-node',
      ok: node.pdfAutoSupported,
      required: false,
      summary: node.pdfAutoSupported
        ? 'Node.js supports automatic CV PDF generation from CVBuilderKit.'
        : `Node.js ${node.version ?? String(nodeVersion ?? '')} can run cv-apply, but automatic CVBuilderKit PDF generation needs Node.js 22 or newer; you can still upload your own PDF CV.`,
      fix: node.pdfAutoSupported
        ? null
        : `${nodeInstallFix(kind)} Or upload your own PDF CV instead of upgrading.`,
    },
    {
      id: 'git',
      ok: git.installed,
      required: true,
      summary: git.installed ? `Git ${git.version} is installed.` : 'Git is not installed.',
      fix: git.installed ? null : gitInstallFix(kind),
    },
    {
      id: 'chrome',
      ok: chrome.installed,
      required: false,
      summary: chrome.installed ? 'Google Chrome is installed.' : 'Google Chrome was not found in its standard install location.',
      fix: chrome.installed ? null : chromeInstallFix(kind),
    },
    {
      id: 'agent-browser',
      ok: agentBrowser.supported,
      required: false,
      summary: agentBrowser.supported
        ? `agent-browser ${agentBrowser.version} is installed.`
        : agentBrowser.installed
          ? `agent-browser ${agentBrowser.version} is older than ${MIN_AGENT_BROWSER}.`
          : 'agent-browser is not installed yet.',
      fix: agentBrowser.supported ? null : agentBrowserInstallFix(kind, { installed: agentBrowser.installed }),
    },
  ];

  return {
    platform: kind,
    node,
    git,
    chrome,
    agentBrowser,
    checks,
    allRequiredOk: node.supported && git.installed,
  };
}
