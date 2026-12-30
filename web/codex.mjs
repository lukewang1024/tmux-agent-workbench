import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { codexDialog } from './codex-dialog.mjs';
import { Failure } from './state.mjs';

const modelId = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const effortId = /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/;
const profileId = /^:?[a-z0-9][a-z0-9._-]{0,127}$/i;
const run = promisify(execFile);
const plain = (line) => line
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  .replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
const prompt = /^\s*› ?/u;
// tmux emits the theme's foreground and background separately from the bold marker.
const composerPrompt = /^(?:\x1b\[[0-9;]*m)*\x1b\[(?:0;)?1m(?:\x1b\[(?:[34][0-7]|[34]9|9[0-7]|10[0-7]|[34]8;5;\d{1,3}|[34]8;2;\d{1,3};\d{1,3};\d{1,3})m)*›/u;

function queryCodex(env, method, params, failure) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    const timer = setTimeout(() => finish(), 6500);
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.kill();
      if (result) resolve(result);
      else reject(new Failure(502, failure));
    }
    const write = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    child.stdin.on('error', () => finish());
    child.once('error', () => finish());
    child.once('close', () => finish());
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.id === 1 && message.result) {
        write({ method: 'initialized' });
        write({ id: 2, method, params });
      } else if (message?.id === 2) finish(message.result);
      else if (message?.id === 1) finish();
    });
    write({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'workbench-web', version: '1.0.0' }, capabilities: { experimentalApi: true },
    } });
  });
}

export async function readModels(env) {
  const error = 'Could not load the Codex model list.';
  const { data } = await queryCodex(env, 'model/list', { limit: 64 }, error);
  const models = new Map();
  for (const item of Array.isArray(data) ? data : []) {
    if (typeof item?.model !== 'string' || !modelId.test(item.model) || item.hidden) continue;
    const efforts = (Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : [])
      .map((option) => option?.reasoningEffort).filter((effort) => effortId.test(effort));
    models.set(item.model, {
      id: item.model, label: String(item.displayName || item.model).slice(0, 100),
      efforts: [...new Set(efforts)], defaultEffort: efforts.includes(item.defaultReasoningEffort)
        ? item.defaultReasoningEffort : efforts[0] || null,
    });
  }
  if (!models.size) throw new Failure(502, error);
  return [...models.values()];
}

export async function readSkills(env, cwd) {
  const { data } = await queryCodex(env, 'skills/list', { cwds: [cwd], forceReload: true }, 'Could not load Codex skills.');
  const skills = (Array.isArray(data) ? data : []).flatMap((entry) => Array.isArray(entry.skills) ? entry.skills : []);
  const enabled = new Map();
  for (const item of skills) {
    if (!item?.enabled || typeof item.name !== 'string' || !modelId.test(item.name)) continue;
    enabled.set(item.name, {
      name: item.name,
      label: String(item.interface?.displayName || item.name).slice(0, 100),
      description: String(item.interface?.shortDescription || item.shortDescription || item.description || '').slice(0, 180),
    });
  }
  return [...enabled.values()];
}

export async function readPermissions(env, cwd) {
  const { data } = await queryCodex(env, 'permissionProfile/list', { cwd }, 'Could not load Codex permission profiles.');
  return (Array.isArray(data) ? data : []).filter((item) =>
    item?.allowed && typeof item.id === 'string' && profileId.test(item.id)
  ).map(({ id, description }) => ({ id, description: String(description || '').slice(0, 180) }));
}

const permissionPresets = [
  { id: 'mode:yolo', mode: 'yolo', profile: ':danger-full-access', sandbox: 'danger-full-access', policy: 'never', reviewer: 'user' },
  { id: 'mode:ask', mode: 'askForApproval', profile: ':workspace', sandbox: 'workspace-write', policy: 'on-request', reviewer: 'user' },
  { id: 'mode:approve', mode: 'approveForMe', profile: ':workspace', sandbox: 'workspace-write', policy: 'on-request', reviewer: 'auto_review' },
];

export function permissionChoices(profiles, requirements) {
  const allowed = (values, value) => values == null || values.includes(value);
  const presets = permissionPresets.filter(({ profile, sandbox, policy, reviewer }) =>
    profiles.some(({ id }) => id === profile)
    && allowed(requirements?.allowedSandboxModes, sandbox)
    && allowed(requirements?.allowedApprovalPolicies, policy)
    && allowed(requirements?.allowedApprovalsReviewers, reviewer)
  ).map(({ id, mode, profile, policy, reviewer }) => ({
    id, mode, arguments: profile + ' --approval-policy=' + policy + ' --reviewer=' + reviewer,
  }));
  if (!presets.length) return profiles.map((profile) => ({ ...profile, arguments: profile.id }));
  return [...presets, ...profiles.filter(({ id }) => !id.startsWith(':')).map((profile) => ({ ...profile, arguments: profile.id }))];
}

export async function readPermissionChoices(env, cwd) {
  const [profiles, config] = await Promise.all([
    readPermissions(env, cwd),
    queryCodex(env, 'configRequirements/read', {}, 'Could not load Codex permission requirements.').catch(() => null),
  ]);
  return config ? permissionChoices(profiles, config.requirements) : profiles.map((profile) => ({ ...profile, arguments: profile.id }));
}

export function codexCommands(screen, cursorY) {
  const items = [];
  for (const row of screen.split('\n').slice(0, cursorY).map(plain).reverse()) {
    const match = row.match(/^\s*(›\s*)?\/([a-z][a-z0-9-]*)\s{2,}(\S.+)$/i);
    if (match) items.unshift({ name: match[2], label: '/' + match[2], description: match[3].trim(), selected: Boolean(match[1]) });
    else if (items.length && !/^\s{4,}\S/.test(row)) break;
  }
  return items;
}

export function codexOutput(before, after) {
  const lines = (screen) => screen.split('\n').map((line) => plain(line).trim()).filter(Boolean);
  const previous = new Set(lines(before));
  return lines(after).filter((line) => !previous.has(line) && !prompt.test(line)).slice(-18).join('\n').slice(0, 3000);
}

export function codexFullAccessConfirmation(screen) {
  const text = plain(screen);
  return /^\s*›\s*1\. Yes, continue anyway\s+Apply full access for this session\s*$/m.test(text)
    && /^\s*2\. Cancel\s+Go back without enabling full access\s*$/m.test(text)
    && /enter select\s*·\s*esc back\s*$/m.test(text);
}

export function codexInputScreen(screen) {
  const rows = screen.text.trimEnd().split('\n');
  // The divider may inherit dim from the left region, or reset its foreground and background.
  const divider = /(?:\x1b\[(?:0;)?2m(?:\x1b\[(?:39|49)m)*| {2,})│(?=\x1b\[0(?:;[0-9]+)*m|$)/u;
  const [leftFooter, rightFooter] = rows.at(-1).split(divider);
  const split = rightFooter !== undefined;
  const footer = plain(rightFooter ?? leftFooter).trimStart();
  const finding = /· full transcript · esc cancel$/u.test(footer);
  if (!finding && !/^(?:↑\/↓ read · f3 find|v mark · enter\/q close)/u.test(footer)) return screen;
  const tabBar = split ? rows[0].split(divider)[1] : rows[0];
  if (!tabBar || !/\S.*×.* \+ *$/u.test(plain(tabBar))) return screen;
  if (!split) return { ...screen, previewFocused: true };
  const leftRows = rows.map((row) => row.split(divider)[0]);
  const composer = leftRows.slice(-8).findLast((row) => prompt.test(plain(row)));
  // Monochrome uses reverse video. Color themes can use any palette, but dim the
  // main prompt and hide the cursor while the preview is reading or selecting.
  const reversed = /\x1b\[(?:0;)?1;7m/u.test(tabBar);
  if (reversed || (composer && !composerPrompt.test(composer) && (screen.cursorVisible === false || finding))) {
    return { ...screen, previewFocused: true };
  }
  return { ...screen, text: leftRows.join('\n') };
}

export function codexInputBlock(screen) {
  const { text, cursor, previewFocused } = screen;
  if (previewFocused) return 'preview_focus';
  if (codexUpdatePrompt(screen)) return 'codex_update';
  const rows = text.split('\n').map(plain);
  if (/^\s*enter select\s*·\s*esc back\s*$/.test(rows[cursor] || '')) {
    const menu = rows.slice(Math.max(0, cursor - 9), cursor).join('\n');
    // The centered popup can share lines with the transcript behind it.
    if (/Resume paused goal\?\s*$/m.test(menu)
        && /(?:^|\s)1\. Resume goal(?:\s|$)/m.test(menu)
        && /(?:^|\s)2\. Leave paused(?:\s|$)/m.test(menu)) return 'goal_resume';
  }
  return codexDialog(screen) ? 'codex_interaction' : null;
}

const stableCodexVersion = /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/;
const updateHeading = /^Update available · (\S+) → (\S+)$/u;
const releaseNotes = 'Release notes: https://github.com/openai/codex/releases/latest';
const standaloneUpdate = 'Update now (runs `sh -c \'s=$(curl -fsSL https://chatgpt.com/codex/install.sh) && CODEX_NON_INTERACTIVE=1 eval "$s"\'`)';

export function compareCodexVersions(left, right) {
  if (!stableCodexVersion.test(left || '') || !stableCodexVersion.test(right || '')) return NaN;
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function codexUpdatePrompt(screen) {
  if (!screen || screen.cursorVisible !== false) return null;
  const rows = plain(screen.text).split('\n').map((line) => line.trim()).filter(Boolean);
  const match = updateHeading.exec(rows[0] || '');
  if (!match || !/^(?:›\s*)?2\. Skip$/u.test(rows.at(-3) || '') ||
      !/^(?:›\s*)?3\. Skip until next version$/u.test(rows.at(-2) || '') ||
      rows.at(-1) !== 'enter continue · esc skip') return null;
  const choice = rows.findIndex((line) => /^(?:›\s*)?1\. Update now \(runs /u.test(line));
  const compact = (value) => value.replace(/\s+/gu, '');
  if (choice < 2 || compact(rows.slice(1, choice).join('')) !== compact(releaseNotes)) return null;
  const [, current, target] = match;
  if (!(compareCodexVersions(target, current) > 0)) return null;
  const update = rows.slice(choice, -3).join(' ').replace(/^(?:›\s*)?1\. /u, '');
  return { current, target, standalone: compact(update) === compact(standaloneUpdate) };
}

export function codexComposer({ text, cursor, x, cols }) {
  const rows = text.split('\n').slice(0, cursor + 1);
  const start = rows.findLastIndex((line) => composerPrompt.test(line));
  if (start < 0) return null;
  const rendered = rows.slice(start).map(plain);
  rendered[0] = rendered[0].replace(prompt, '');
  const value = rendered.map((line) => line.trim()).join(' ').trim();
  const placeholder = 'Ask Codex to do anything';
  const clippedPlaceholder = cols && [cols - 2, cols - 3].some((width) =>
    value === placeholder.slice(0, Math.max(0, width)).trimEnd());
  const style = rows[start].split('›')[1]?.match(/^(?: |\x1b\[[0-9;]*m)*/)?.[0];
  // An empty Codex composer shows dim placeholder text, even when tmux clips it.
  // Match dim on the text itself: the prompt marker or an RGB color can also contain "2".
  if (start === cursor && (x === 2 || x === undefined) && value
      && (clippedPlaceholder || /^Ask Codex to do anything(?:\.{3}|…)?$/.test(value))
      && /\x1b\[(?:0;)?2m/.test(style || '')) return '';
  // tmux can omit trailing spaces. A bare marker can be a whitespace-only draft.
  return value || null;
}

export function codexSettings(screen, cursorY, models) {
  const lines = screen.split('\n').map(plain);
  const normalized = (value) => value.trim().toLowerCase().replace(/[\s-]+/g, '-');
  // The status line below the composer reflects the current session setting.
  for (const line of lines.slice(cursorY + 1).reverse()) {
    const segments = line.split(/\s+[·•]\s+/).map((segment) => segment.trim());
    const separateSpeed = segments.find((segment) => /^(?:Standard|Normal|Fast|Ultrafast|Flex)$/i.test(segment))?.toLowerCase();
    for (const segment of segments) {
      const suffix = /\s+(?:(?:⚡\uFE0F?\s*)?(standard|normal|ultrafast|fast|flex)|⚡\uFE0F?)$/iu.exec(segment);
      const label = normalized(suffix ? segment.slice(0, suffix.index) : segment);
      const tier = suffix ? suffix[1]?.toLowerCase() || 'fast' : separateSpeed;
      const speed = tier === 'normal' ? 'standard' : tier;
      for (const model of models) {
        for (const name of [model.id, model.label]) {
          const prefix = normalized(name);
          if (label === prefix) return { model: model.id, effort: null, speed };
          if (label.startsWith(prefix + '-')) {
            const effort = label.slice(prefix.length + 1);
            if (effort === 'default' || effortId.test(effort)) return { model: model.id, effort, speed: speed || 'standard' };
          }
        }
      }
    }
  }
  return { model: null, effort: null };
}

export function codexRuntimeSettings(settings) {
  const model = typeof settings.model === 'string' && modelId.test(settings.model) ? settings.model : null;
  const effort = settings.reasoning_effort ?? settings.effort;
  const tier = settings.service_tier;
  const speed = tier === 'priority' ? 'fast'
    : tier === null || tier === 'default' || tier === 'normal' ? 'standard'
      : ['standard', 'fast', 'ultrafast', 'flex'].includes(tier) ? tier : undefined;
  const policy = settings.approval_policy;
  const profile = settings.active_permission_profile?.id;
  const id = typeof profile === 'string' && profileId.test(profile) ? profile : null;
  const sandbox = settings.sandbox_policy?.type ?? settings.sandbox_policy;
  const unrestricted = settings.permission_profile?.type === 'disabled' || sandbox === 'danger-full-access';
  const fileSystem = settings.permission_profile?.file_system;
  const readOnly = id === ':read-only' || sandbox === 'read-only'
    || (fileSystem?.type === 'restricted' && Array.isArray(fileSystem.entries) && fileSystem.entries.length
      && fileSystem.entries.every((entry) => entry?.access === 'read'));
  let mode;
  if (unrestricted) mode = policy === 'never' ? 'yolo' : 'fullAccess';
  else if (policy && policy !== 'never' && ['auto_review', 'guardian'].includes(settings.approvals_reviewer)) mode = 'approveForMe';
  else if (readOnly) mode = 'readOnly';
  else if (id && id !== ':workspace') mode = 'custom';
  else if (policy === 'never') mode = 'noApprovals';
  else if (policy) mode = 'askForApproval';
  return { model, effort: effortId.test(effort) ? effort : null, permission: mode ? { mode, id } : null,
    ...(speed && { speed }) };
}

export async function codexLaunchPermission(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let args;
  if (process.platform === 'linux' || process.platform === 'android') {
    args = (await readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '')).split('\0');
  } else if (process.platform === 'darwin') {
    const { stdout } = await run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      timeout: 1500, maxBuffer: 64 * 1024,
    }).catch(() => ({ stdout: '' }));
    args = stdout.trim().split(/\s+/);
  } else return null;
  const end = args.indexOf('--');
  const flags = args.slice(1, end < 0 ? undefined : end);
  const yolo = flags.includes('--yolo') || flags.includes('--dangerously-bypass-approvals-and-sandbox');
  const review = flags.includes('--approve-for-me') || flags.includes('--not-so-yolo');
  if (yolo === review) return null;
  return { mode: yolo ? 'yolo' : 'approveForMe', id: null, launch: true };
}

export function modelChangeConfirmed(screen, model, effort) {
  const message = 'Model changed to ' + model + (effort ? ' ' + effort : '');
  return screen.split('\n').map(plain).filter((line) => {
    const text = line.trim().replace(/^•\s*/, '');
    return text === message || text.startsWith(message + ' for this session');
  }).length;
}
