import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { UserError } from './store.mjs';

const SIGN_IN_HOST = 'api.cvbuilderkit.com';
const SIGN_IN_PATH = '/authorize';
const MAX_URL = 2000;
const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f]/;
const OPEN_GRACE_MS = 3000;
const CLIPBOARD_TIMEOUT_MS = 5000;

export function parseSignInLink(raw) {
  const text = String(raw ?? '').trim();
  if (text === '' || /[\s\u0000-\u001f\u007f]/.test(text)) {
    throw new UserError('Pass the CVBuilderKit sign-in link on stdin as one line, exactly as the authenticate tool returned it.');
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UserError('The sign-in link is not a valid link; pass the link the CVBuilderKit authenticate tool returned.');
  }
  if (url.protocol !== 'https:' || url.hostname !== SIGN_IN_HOST || url.port !== '' || url.username !== '' || url.password !== '' || url.hash !== '' || url.search === '' || url.pathname !== SIGN_IN_PATH) {
    throw new UserError(`The sign-in link must be a https://${SIGN_IN_HOST}${SIGN_IN_PATH} link from the CVBuilderKit authenticate tool.`);
  }
  return url.href;
}

export function parseExternalUrl(raw) {
  const text = String(raw ?? '').trim();
  if (text === '' || text.length > MAX_URL || UNSAFE_URL_CHARS.test(text)) {
    throw new UserError('The job link must be a valid http:// or https:// URL without spaces or control characters.');
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UserError('The job link is not a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError('The job link must start with http:// or https://.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new UserError('The job link must not contain a user name or password.');
  }
  return url.href;
}

function isWsl(env) {
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

function isRemoteShell(env) {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

export function openerFor({ platform, env }) {
  const override = typeof env.CV_APPLY_LINK_OPENER === 'string' ? env.CV_APPLY_LINK_OPENER.trim() : '';
  if (override) return { command: override, args: [] };
  if (isRemoteShell(env)) return { reason: 'This is a remote (SSH) session, so a browser opened here would not be on your screen.' };
  if (platform === 'darwin') return { command: 'open', args: [] };
  if (platform === 'win32') return { command: 'rundll32', args: ['url.dll,FileProtocolHandler'] };
  if (platform === 'linux' && isWsl(env)) return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler'] };
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return { command: 'xdg-open', args: [] };
  return { reason: 'No desktop display was found to open a browser on.' };
}

export function clipboardCommands({ platform, env }) {
  if (isRemoteShell(env)) return [];
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }];
  if (platform === 'win32') return [{ command: 'clip', args: [] }];
  if (platform === 'linux' && isWsl(env)) return [{ command: 'clip.exe', args: [] }];
  const commands = [];
  if (env.WAYLAND_DISPLAY) commands.push({ command: 'wl-copy', args: [] });
  if (env.DISPLAY) commands.push({ command: 'xclip', args: ['-selection', 'clipboard'] }, { command: 'xsel', args: ['--clipboard', '--input'] });
  return commands;
}

function launch(command, args, spawn, graceMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (opened) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (typeof child.unref === 'function') child.unref();
      resolve(opened);
    };
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
    timer = setTimeout(() => finish(true), graceMs);
  });
}

function copyToClipboard(url, { platform, env, runSync }) {
  for (const { command, args } of clipboardCommands({ platform, env })) {
    const result = runSync(command, args, { input: url, stdio: ['pipe', 'ignore', 'ignore'], timeout: CLIPBOARD_TIMEOUT_MS, windowsHide: true });
    if (!result.error && result.status === 0) return true;
    if (result.error?.code !== 'ENOENT') return false;
  }
  return false;
}

async function openUrl(url, { platform = process.platform, env = process.env, spawn = spawnChild, runSync = spawnSync, graceMs = OPEN_GRACE_MS, allowClipboard = true, includeUrl = true } = {}) {
  const opener = openerFor({ platform, env });
  const opened = opener.command ? await launch(opener.command, [...opener.args, url], spawn, graceMs) : false;
  if (opened) return includeUrl ? { opened: true, copied: false, url } : { opened: true, copied: false };
  const copied = allowClipboard ? copyToClipboard(url, { platform, env, runSync }) : false;
  const result = { opened: false, copied, reason: opener.reason ?? 'The browser could not be opened.' };
  return includeUrl ? { ...result, url } : result;
}

export async function openSignInLink(url, options = {}) {
  return openUrl(url, { ...options, allowClipboard: false, includeUrl: false });
}

export async function openExternalUrl(rawUrl, options = {}) {
  const url = parseExternalUrl(rawUrl);
  return openUrl(url, { ...options, allowClipboard: true, includeUrl: true });
}

export function revealerFor({ filePath, platform = process.platform, env = process.env } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || /[\u0000-\u001f\u007f]/.test(filePath)) {
    return { reason: 'No valid file path was provided to reveal.' };
  }
  const override = typeof env.CV_APPLY_FILE_REVEALER === 'string' ? env.CV_APPLY_FILE_REVEALER.trim() : '';
  if (override) return { command: override, args: [filePath] };
  if (isRemoteShell(env)) {
    return { reason: 'This is a remote (SSH) session, so a file manager opened here would not be on your screen.' };
  }
  if (platform === 'darwin') return { command: 'open', args: ['-R', filePath] };
  if (platform === 'win32') return { command: 'explorer', args: [`/select,${filePath}`] };
  if (platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    return { command: 'xdg-open', args: [dirname(filePath)] };
  }
  return { reason: 'No desktop file manager display was found to reveal the CV file.' };
}

export async function revealFile(filePath, { platform = process.platform, env = process.env, spawn = spawnChild, graceMs = OPEN_GRACE_MS } = {}) {
  const revealer = revealerFor({ filePath, platform, env });
  if (!revealer.command) {
    return { revealed: false, path: filePath, reason: revealer.reason };
  }
  const revealed = await launch(revealer.command, revealer.args, spawn, graceMs);
  return revealed
    ? { revealed: true, path: filePath }
    : { revealed: false, path: filePath, reason: 'The file manager could not be opened.' };
}
