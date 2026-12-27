import { spawnSync } from 'node:child_process';
import { scrubSecretsFromText } from './data-privacy.mjs';
import { UserError } from './store.mjs';

export const DEFAULT_NOTIFY_TITLE = 'cv-apply';
export const MAX_NOTIFY_TITLE = 60;
export const MAX_NOTIFY_MESSAGE = 160;
export const MAX_NOTIFY_DETAIL = 50;
export const MAX_NOTIFY_STDIN_BYTES = 16 * 1024;
export const NOTIFY_TIMEOUT_MS = 5000;

export const MACOS_APPLESCRIPT_LINES = Object.freeze([
  'on run argv',
  '  display notification (item 2 of argv) with title (item 1 of argv) sound name "default"',
  'end run',
]);

export const WINDOWS_TOAST_SCRIPT = [
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
  "$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text/><text/></binding></visual><audio src=\"ms-winsoundevent:Notification.Default\"/></toast>')",
  '$texts = $xml.GetElementsByTagName("text")',
  '$texts.Item(0).AppendChild($xml.CreateTextNode($env:CV_APPLY_NOTIFY_TITLE)) | Out-Null',
  '$texts.Item(1).AppendChild($xml.CreateTextNode($env:CV_APPLY_NOTIFY_MESSAGE)) | Out-Null',
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)",
].join('; ');

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[^\x1b\n]?/g;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function truncateCodePoints(text, maxLength) {
  if (maxLength <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  if (maxLength <= 3) return chars.slice(0, maxLength).join('');
  return `${chars.slice(0, maxLength - 3).join('').trimEnd()}...`;
}

export function sanitizeNotifyText(raw, maxLength) {
  const cleaned = String(raw ?? '')
    .replace(ANSI_ESCAPE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const scrubbed = scrubSecretsFromText(cleaned)
    .replace(EMAIL_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCodePoints(scrubbed, maxLength);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseNotifyInput(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UserError('notify expects a JSON object on stdin with a short message.');
    }
  }
  if (!isPlainObject(parsed)) {
    throw new UserError('notify expects a JSON object on stdin with a short message.');
  }
  if (typeof parsed.message !== 'string') {
    throw new UserError('notify requires a non-empty message string.');
  }
  if (parsed.title !== undefined && parsed.title !== null && typeof parsed.title !== 'string') {
    throw new UserError('notify title must be a string.');
  }
  if (
    (parsed.company !== undefined && parsed.company !== null && typeof parsed.company !== 'string')
    || (parsed.jobTitle !== undefined && parsed.jobTitle !== null && typeof parsed.jobTitle !== 'string')
  ) {
    throw new UserError('notify company and jobTitle must be strings.');
  }

  const baseMessage = sanitizeNotifyText(parsed.message, MAX_NOTIFY_MESSAGE);
  if (!baseMessage) {
    throw new UserError('notify requires a non-empty message string.');
  }
  const cleanTitle = parsed.title !== undefined && parsed.title !== null
    ? sanitizeNotifyText(parsed.title, MAX_NOTIFY_TITLE)
    : '';
  const title = cleanTitle || DEFAULT_NOTIFY_TITLE;

  const jobTitle = parsed.jobTitle !== undefined && parsed.jobTitle !== null
    ? sanitizeNotifyText(parsed.jobTitle, MAX_NOTIFY_DETAIL)
    : '';
  const company = parsed.company !== undefined && parsed.company !== null
    ? sanitizeNotifyText(parsed.company, MAX_NOTIFY_DETAIL)
    : '';

  let suffix = '';
  if (jobTitle && company) suffix = ` (${jobTitle} at ${company})`;
  else if (jobTitle) suffix = ` (${jobTitle})`;
  else if (company) suffix = ` (${company})`;

  const message = suffix
    ? truncateCodePoints(`${baseMessage}${suffix}`, MAX_NOTIFY_MESSAGE)
    : baseMessage;

  return { title, message };
}

export function notifierFor({ platform = process.platform, env = process.env } = {}) {
  const override = typeof env.CV_APPLY_NOTIFIER === 'string' ? env.CV_APPLY_NOTIFIER.trim() : '';
  if (override) {
    return { supported: true, kind: 'override', command: override };
  }
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) {
    return {
      supported: false,
      reason: 'This is a remote (SSH) session, so a desktop notification cannot be shown.',
    };
  }
  if (platform === 'darwin') {
    return { supported: true, kind: 'macos', command: '/usr/bin/osascript' };
  }
  if (platform === 'win32') {
    return { supported: true, kind: 'windows', command: 'powershell.exe' };
  }
  return {
    supported: false,
    reason: `Desktop notifications are not supported on ${platform}; nothing was sent.`,
  };
}

export function sendNotification(input, {
  platform = process.platform,
  env = process.env,
  runSync = spawnSync,
  timeoutMs = NOTIFY_TIMEOUT_MS,
} = {}) {
  const { title, message } = parseNotifyInput(input);
  const target = notifierFor({ platform, env });
  if (!target.supported) {
    return { sent: false, supported: false, platform, title, message, reason: target.reason };
  }

  let command = target.command;
  let args;
  let options;
  if (target.kind === 'macos') {
    args = [...MACOS_APPLESCRIPT_LINES.flatMap((line) => ['-e', line]), '--', title, message];
    options = { stdio: 'ignore', timeout: timeoutMs, windowsHide: true, shell: false };
  } else if (target.kind === 'windows') {
    args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_TOAST_SCRIPT];
    options = {
      env: { ...env, CV_APPLY_NOTIFY_TITLE: title, CV_APPLY_NOTIFY_MESSAGE: message },
      stdio: 'ignore',
      timeout: timeoutMs,
      windowsHide: true,
      shell: false,
    };
  } else {
    args = [title, message];
    options = {
      env: { ...env, CV_APPLY_NOTIFY_TITLE: title, CV_APPLY_NOTIFY_MESSAGE: message },
      stdio: 'ignore',
      timeout: timeoutMs,
      windowsHide: true,
      shell: false,
    };
  }

  try {
    const result = runSync(command, args, options);
    if (result && !result.error && result.status === 0) {
      return { sent: true, supported: true, platform, title, message };
    }
  } catch {}
  return {
    sent: false,
    supported: true,
    platform,
    title,
    message,
    reason: 'The desktop notification could not be shown.',
  };
}
