import { Failure } from './state.mjs';
import { border, claude, frame, opencode, pi, stripStyle, trae, traeBorders, traeCursor, traeFooter, traeTop } from './terminal-composer.mjs';
import { acpWorkbenchSession } from './acp-workbench-session.mjs';
import { antigravitySession, readAntigravityImage } from './antigravity-session.mjs';
import { openCodeSessionAdapter, openCodeSettings } from './opencode-session.mjs';
import { piHistoryAdapter, piProfile, piStatus } from './pi-session.mjs';

const imagePrefix = /^❯\s*/u;
const screenRows = ({ text }) => text.split('\n').map(stripStyle);
const effortText = /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/i;
// Match the active chooser through the end of the viewport. Keep its shape
// aligned with trae-authentication in the native manifest.
const traeSignIn = new RegExp([
  /(?:^|\n)[ \t]*Sign\s+in\s+to\s+use\s+TRAE\s+CLI[ \t]*\n\s*/.source,
  /(?:[❯›>▸●○◉]\s*)?(?:1[.)]\s*)?ByteDance\s+Employee[ \t]*\n\s*/.source,
  /(?:Sign\s+in\s+with\s+Codebase\s+Git\s+or\s+ByteDance\s+SSO[ \t]*\n\s*)?/.source,
  /(?:[❯›>▸●○◉]\s*)?(?:2[.)]\s*)?Enterprise\s+User[ \t]*\n\s*/.source,
  /(?:Sign\s+in\s+with\s+email,\s+a\s+custom\s+domain,\s+or\s+a\s+PAT[ \t]*\n\s*)?/.source,
  /(?:Press\s+)?Enter\s+(?:to\s+)?(?:select|continue|confirm)[.!]?\s*$/.source,
].join(''), 'i');

function traeRunningComposer(screen) {
  const { text, cursor, x, cursorVisible, bracketed } = screen;
  if (!bracketed || cursorVisible === false || !Number.isInteger(cursor) || !Number.isInteger(x)) return null;
  const raw = text.split('\n');
  const view = { raw, rows: raw.map(stripStyle), cursor, x };
  const box = frame(view, ...traeBorders) || frame(view, traeTop, border);
  if (!box) return null;
  // Trae replaces its usual model footer with the native queue shortcut
  // while the editor contains a draft.
  const composer = trae(view) || (imagePrefix.test(box.lines[0])
    && /^[ \t]*tab to queue message\s*$/i.test(box.footer) ? 'draft' : null);
  if (!composer) return null;
  // The spinner has a dynamic label. Only accept its interrupt shortcut above
  // the live editor, followed by native task, shell or tip rows.
  const status = view.rows.slice(Math.max(0, box.before - 16), box.before);
  const start = status.findLastIndex((line) => /^[ \t]*[◆◈❖⋄✧✦][ \t]+\S/u.test(line));
  if (start < 0) return null;
  const progress = status.slice(start).join('\n').trimEnd();
  const hint = /^[ \t]*([◆◈❖⋄✧✦])[ \t]+(\S[^\n]*?)\s*\([^()]*\besc\s+to\s+interrupt\b[^()]*\)(?:\s+·\s+\d+ shells? running(?:…|\.\.\.)\s+·\s+\/ps\s+to\s+manage)?/iu.exec(progress);
  if (!hint) return null;
  const spinner = /(?:…|\.\.\.)$/u.test(hint[2].trimEnd());
  if (!spinner && hint[1] !== '◈') return null;
  const details = progress.slice(hint[0].length).split('\n');
  if (details.shift().trim()) return null;
  const taskSummary = /^[ \t]+\d+ tasks? \(\d+ (?:done|in progress|open)(?:, \d+ (?:done|in progress|open)){0,2}\)[ \t]*$/iu;
  const openTask = /^[ \t]{4,}□[ \t]+\S/u;
  const nativeDetail = /^(?:[ \t]*└ \S[^\n]*|[ \t]+(?:[✔✓…]|\.\.\.)[^\n]*)$/u;
  let hasTaskSummary = false;
  let wraps = false;
  for (const row of details) {
    if (!row.trim()) continue;
    const summary = taskSummary.test(row);
    if (summary || nativeDetail.test(row) || (hasTaskSummary && openTask.test(row))) {
      hasTaskSummary ||= summary;
      wraps = /^[ \t]*└ /u.test(row);
      continue;
    }
    if (!(wraps && /^[ \t]{4,}\S/u.test(row))) return null;
  }
  return spinner || hasTaskSummary ? composer : null;
}

function traeImageDraft(screen) {
  const rows = screenRows(screen);
  const view = { rows, cursor: screen.cursor };
  const box = frame(view, ...traeBorders) || frame(view, traeTop, border);
  if (!traeFooter(box) || screen.cursor !== box.after - 1) return null;
  const last = rows[screen.cursor].trimEnd();
  const value = box.lines.map((line) => line.slice(2).trimEnd()).join('\n');
  const labels = [];
  let rest = value;
  for (let image; (image = /^\[Image #(\d+)\](?:[ \n]+|$)/u.exec(rest));) {
    labels.push(image[1]);
    rest = rest.slice(image[0].length);
  }
  const literal = rest.replaceAll('\n', '');
  // Native attachments may leave one trailing space before the caret.
  if (screen.x !== last.length && (literal || !labels.length || screen.x !== last.length + 1)) return null;
  return { labels, literal };
}

function imageDraft(screen, prompt) {
  const raw = screen.text.split('\n');
  const view = { rows: raw.map(stripStyle), cursor: screen.cursor };
  const box = frame(view, ...prompt.borders) || frame(view);
  if (!box || !prompt.prefix.test(box.lines[0])) return null;
  const value = box.lines.join(' ').replace(prompt.prefix, '').trim();
  if (!/^(?:\[Image #\d+\] *)+$/u.test(value)) return null;
  return [...value.matchAll(/\[Image #(\d+)\]/gu)].length;
}

function terminal(read, { steering, composerCursor, cursorProbe = 'End', history, session, imagePrompt, imageCount, permissions, controls, slash,
  ownedImageDraft, inputBlock, runningComposer, send = (node, entry, prompt) => node.deliverTerminalPrompt(entry, prompt),
  operations = {}, features = {} } = {}) {
  return Object.freeze({
    mode: 'terminal', history, session, cursorProbe, ...(steering && { steering }), permissions, controls,
    features: Object.freeze({ ...((imagePrompt || imageCount) && { images: true }), ...(permissions && { permission: true }),
      ...(controls?.changeModel && { model: true }), ...(controls?.changeSpeed && { speed: true }), ...features }),
    operations: Object.freeze({ ...(permissions && { capabilities: 'terminalCapabilities', changePermission: 'changeTerminalPermission' }), ...operations }),
    ...(composerCursor && { composerCursor }),
    read(screen) {
      const { text, cursor, x } = composerCursor?.(screen) ?? screen;
      const raw = text.split('\n');
      if (!Number.isInteger(cursor) || !Number.isInteger(x) || raw[cursor] === undefined) return null;
      return read({ raw, rows: raw.map(stripStyle), cursor, x });
    },
    ...(imageCount && { imageCount }),
    ...(imagePrompt && { imageCount: (screen) => imageDraft(screen, imagePrompt) }),
    ...(ownedImageDraft && { ownedImageDraft }),
    ...(inputBlock && { inputBlock }),
    ...(slash && { slash }),
    ...(runningComposer && { runningComposer }),
    send,
    settings: (node, entry, args) => node.readTerminalSettings(entry, args),
  });
}

// Native controls are acted on only after the visible composer and the CLI's
// own slash suggestion agree. Some CLIs send unknown slash strings as chat.
export function terminalCommandDraft({ text, cursor, x }, command) {
  const line = screenRows({ text })[cursor];
  return Boolean(line && imagePrefix.test(line) && line.replace(imagePrefix, '').trimEnd() === command && x === command.length + 2);
}

export function terminalSlash(screen, command) {
  if (!terminalCommandDraft(screen, command)) return false;
  const { text, cursor } = screen;
  const rows = screenRows({ text });
  const suggestion = (line) => {
    const value = line.trim().replace(/^[›❯>]\s*/u, '');
    return value.startsWith(command + '  ') && value.length > command.length + 2;
  };
  return rows.slice(cursor + 1, cursor + 15).some(suggestion)
    || rows.slice(Math.max(0, cursor - 8), cursor).some((line) => /^\s*[›❯>]\s*/u.test(line) && suggestion(line));
}

function traeMenu(screen, heading) {
  const rows = screenRows(screen);
  const start = rows.findLastIndex((line) => typeof heading === 'string' ? line.trim() === heading : heading.test(line.trim()));
  const end = rows.findIndex((line, index) => index > start
    && /^\s*(?:Press enter to confirm or esc to go back|enter confirm\s*\|\s*esc go back)/i.test(line));
  if (start >= 0 && end > start) return rows.slice(start + 1, end);
}

function numberedOptions(rows) {
  return rows.flatMap((line) => {
    const match = /^\s*(❯\s*)?(\d+)\.\s+(\S.*?)(?=\s{2,}|$)/u.exec(line);
    if (!match) return [];
    return [{ label: match[3].replace(/\s+(?:\(current\)|✔)$/i, ''), selected: Boolean(match[1]) }];
  });
}

function traeModelMenu(screen) {
  const rows = traeMenu(screen, 'Select Model and Effort');
  if (!rows) return;
  const variants = rows.flatMap((line) => {
    const match = /^\s*(❯\s*)?([^\s].*?)\s+\/\s+(\S+)(?:\s+\(current\))?\s{2,}/u.exec(line);
    return match ? [{ model: match[2], label: match[3].toLowerCase(), selected: Boolean(match[1]) }] : [];
  });
  return { models: numberedOptions(rows), variants };
}

function traeModelArguments(screen) {
  const rows = screenRows(screen);
  return terminalCommandDraft(screen, '/model') && rows.slice(screen.cursor + 1, screen.cursor + 5).some((line) =>
    /^\s*❯\s+\/model \[model\] \[options\]\s{2,}set model[, …]/u.test(line));
}

function traeModelDraft(screen, command) {
  const rows = screenRows(screen);
  const box = frame({ rows, cursor: screen.cursor }, ...traeBorders)
    || frame({ rows, cursor: screen.cursor }, traeTop, border);
  if (!traeFooter(box) || screen.cursorVisible === false || screen.cursor !== box.after - 1
    || !box.lines.slice(1).every((line) => line.startsWith('  '))) return false;
  const last = rows[screen.cursor].trimEnd();
  return screen.x === last.length && box.lines.map((line) => line.slice(2).trimEnd()).join(' ') === command;
}

function traeModelErrors(screen) {
  const rows = screenRows(screen);
  const box = frame({ rows, cursor: screen.cursor }, ...traeBorders)
    || frame({ rows, cursor: screen.cursor }, traeTop, border);
  if (!traeFooter(box)) return [];
  return rows.slice(0, box.before).map((line) => line.trim()).filter((line) =>
    /^■ (?:Model .+ is unavailable\.|Reasoning level .+ is unavailable for |Context window .+ is unavailable for )/u.test(line));
}

function traeSessionModelMenu(screen) {
  const rows = traeMenu(screen, 'Select Model')?.filter((line) => line.trim());
  if (rows?.[0]?.trim().replace(/\s+/g, ' ') !== 'Session Review Plan') return;
  return rows.slice(2).flatMap((line) => {
    const match = /^(❯ |  )(\S.*?)\s{2,}\S/u.exec(line);
    return match ? [{ selected: match[1] === '❯ ', label: match[2] }] : [];
  });
}

function traeSelectedContextWindow(screen, matches) {
  const rows = screenRows(screen);
  const footer = rows.findLastIndex((line) => line.trim());
  if (!/^\s*↑\/↓ move.+←\/→ adjust.+esc go back\s*$/u.test(rows[footer] || '')) return;
  const start = rows.slice(0, footer).findLastIndex((line) =>
    line.trim().endsWith(' (current)') && matches(line.trim().slice(0, -10)));
  if (start < 0) return;
  const context = rows.findIndex((line, index) => index > start && index < footer
    && /^\s*(?:❯ )?Context Window\s+\d+[KMG]\b/u.test(line));
  if (context < 0) return;
  const values = rows[context].match(/\b\d+[KMG]\b/g);
  const selected = /\x1b\[(?:0;)?1m(\d+[KMG])\b/u.exec(screen.text.split('\n')[context])?.[1];
  if (values[0] === selected) return 'standard';
  if (values[1] && values[1] === selected) return 'max';
}

const traePermissionOptions = Object.freeze([
  { id: 'default', mode: 'default', labelKey: 'permission_providerDefault', name: 'Default' },
  { id: 'plan', mode: 'plan', labelKey: 'permission_plan', name: 'Plan' },
  { id: 'auto', mode: 'auto', labelKey: 'permission_autoShort', name: 'Auto' },
  { id: 'full-access', mode: 'fullAccess', labelKey: 'fullAccessPermission', name: 'Full Access',
    descriptionKey: 'permission_providerFullAccessScope' },
]);
const traeModernPermissions = Object.freeze([
  { ...traePermissionOptions[0], name: 'Workspace Edit', labelKey: 'permission_workspaceEdit' },
  traePermissionOptions[2], traePermissionOptions[3],
]);

function traeStatus(screen) {
  const rows = screenRows(screen);
  const view = { rows, cursor: screen.cursor };
  const box = frame(view, ...traeBorders) || frame(view, traeTop, border);
  const footer = traeFooter(box);
  if (!footer) return {};
  const { current, nativeMode } = footer;
  const displayed = /^(.+?)(?: (\(max\)))?(?: (none|minimal|low|medium|high|xhigh|max|ultra))?(?: (\(max\)))?$/i.exec(current[1]);
  const [, model, maxBeforeEffort, visibleEffort, maxAfterEffort] = displayed;
  const variant = maxBeforeEffort || maxAfterEffort ? 'max' : 'standard';
  const change = rows.slice(0, box.before).findLast((line) => /^\s*[◆•]\s+Model changed to /.test(line));
  const last = change?.trim().split(/\s+/).at(-1);
  const effort = visibleEffort?.toLowerCase()
    ?? (last && effortText.test(last) && change.includes('Model changed to ' + model + ' ') ? last.toLowerCase() : null);
  const mode = nativeMode ? nativeMode.slice(1).find(Boolean) : /\b(Plan|Auto|Full Access) mode\b/i.exec(current[3])?.[1] || 'Default';
  const permission = (nativeMode ? traeModernPermissions : traePermissionOptions)
    .find(({ name }) => name.toLowerCase() === mode.toLowerCase());
  return { model, variant, effort, permission, modernPermissions: Boolean(nativeMode) };
}

const traePermissions = Object.freeze({
  read: (screen) => traeStatus(screen).permission,
  options: (_current, screen) => screen && traeStatus(screen).modernPermissions ? traeModernPermissions : traePermissionOptions,
  async change(menu, option) {
    const read = (screen) => {
      const rows = traeMenu(screen, 'Update Model Permissions');
      return rows && numberedOptions(rows);
    };
    await menu.open('/permissions', read);
    await menu.choose(read, ({ label }) => label === option.name || option.id === 'default' && label === 'Workspace Edit');
    const applied = (screen) => traeStatus(screen).permission?.id === option.id;
    if (option.id === 'full-access') {
      const confirmation = (screen) => {
        const rows = traeMenu(screen, 'Enable full access?');
        const options = rows && numberedOptions(rows);
        return options?.some(({ label }) => label === 'Yes, continue anyway')
          && options.some(({ label }) => label === 'Cancel') ? options : null;
      };
      const requiresConfirmation = await menu.wait((screen) => confirmation(screen) ? 'confirmation' : applied(screen) ? 'applied' : null);
      if (requiresConfirmation === 'confirmation') {
        await menu.follow(confirmation);
        await menu.choose(confirmation, ({ label }) => label === 'Yes, continue anyway');
      }
    }
    await menu.wait(applied);
  },
});

const traeRecordedPermission = {
  askForApproval: 'default', approveForMe: 'auto', yolo: 'full-access',
};

const traeControls = Object.freeze({
  models: (node, entry, options) => node.traeConversationModels(entry, options),
  read: traeStatus,
  async observe(node, entry, _summary, screen) {
    const visible = screen && traeStatus(screen);
    if (visible?.model && visible.permission) return visible;
    const recorded = await node.history.latestTraeSettings(node.agentHistories.get(entry)).catch(() => null);
    if (!recorded) return visible;
    const mode = recorded.permission?.mode;
    const permissionId = Object.hasOwn(traeRecordedPermission, mode) ? traeRecordedPermission[mode] : undefined;
    const permission = traeModernPermissions.find(({ id }) => id === permissionId);
    const model = visible?.model || recorded.model;
    const effort = visible?.effort ?? (model === recorded.model ? recorded.effort : null);
    return { ...visible, model, effort, permission: visible?.permission || permission };
  },
  matchesModel: (option, model) => [option.id, option.label].some((name) => name?.toLowerCase() === model.toLowerCase()),
  async changeModel(menu, { id, label, effortLabelKey, efforts }, effort) {
    const matches = (name) => [id, label].some((value) => value.toLowerCase() === name.toLowerCase());
    const modelMode = effortLabelKey === 'modelMode';
    const argument = id + (modelMode ? ' --context-window=' : ' --reasoning=') + effort;
    const applied = (screen) => {
      const status = traeStatus(screen);
      return status.model && matches(status.model)
        && (effortLabelKey === 'modelMode' ? status.variant : status.effort) === effort;
    };
    // The newer native command applies to this session. Confirming its picker
    // with Enter can also change the user's default.
    const picker = await menu.open('/model', traeModelMenu, {
      supported: traeModelArguments,
      argument,
      matchDraft: traeModelDraft,
    });
    if (picker.direct) {
      const errors = traeModelErrors(picker.before);
      const timeout = new Failure(504, 'TraeX did not confirm the new model and setting in time.', 'trae_settings_unconfirmed');
      await menu.wait((screen) => {
        if (traeModelDraft(screen, '/model ' + argument)) return false;
        const current = traeModelErrors(screen);
        const reason = current.findLast((line) => current.filter((entry) => entry === line).length
          > errors.filter((entry) => entry === line).length);
        if (reason) {
          if (reason.startsWith('■ Model ')) {
            throw new Failure(409, 'This model is unavailable in the running TraeX session.', 'trae_model_unavailable');
          }
          throw new Failure(409, 'This setting is unavailable for the selected model in TraeX.', 'trae_model_effort_unavailable');
        }
        const status = traeStatus(screen);
        return status.model && matches(status.model) && (modelMode || status.effort === effort);
      }, timeout);
      if (modelMode && efforts.length > 1) {
        // Recent TraeX footers omit the context preset. Read it from the
        // current session's picker and back out without applying defaults.
        const context = (screen) => traeSelectedContextWindow(screen, matches);
        await menu.open('/model', traeSessionModelMenu);
        await menu.choose(traeSessionModelMenu, ({ label }) =>
          label.endsWith(' (current)') && matches(label.slice(0, -10)));
        const observed = await menu.follow(context, timeout);
        await menu.back(traeSessionModelMenu);
        if (observed !== effort) throw timeout;
      }
      return;
    }
    if (picker.variants.length) throw new Failure(409, 'The Agent is already choosing a model mode.');
    await menu.type(id);
    await menu.choose((screen) => traeModelMenu(screen)?.models, ({ label }) => matches(label));
    const modes = (screen) => {
      const rows = traeMenu(screen, 'Select Model and Mode');
      return rows && numberedOptions(rows);
    };
    const legacy = (screen) => {
      const variants = traeModelMenu(screen)?.variants;
      return variants?.length ? variants : null;
    };
    const read = await menu.wait((screen) => modes(screen) ? modes : legacy(screen) ? legacy : null);
    await menu.follow(read);
    if (read === modes) {
      const variant = effortLabelKey === 'modelMode' ? effort : 'standard';
      await menu.choose(modes, ({ label }) => {
        const [model, mode] = label.split(' / ');
        return matches(model) && mode?.toLowerCase() === variant;
      });
      if (effortLabelKey === 'thinkingLevel') {
        const levels = (screen) => {
          const rows = traeMenu(screen, /^Select Reasoning Level for /);
          return rows && numberedOptions(rows);
        };
        await menu.follow(levels);
        await menu.choose(levels, ({ label }) => label.toLowerCase() === effort);
      }
    } else {
      await menu.choose(legacy, (option) => matches(option.model) && option.label === effort);
    }
    return menu.wait(applied);
  },
});

const claudePermissionOptions = Object.freeze([
  { id: 'manual', mode: 'manual', labelKey: 'permission_manual', marker: 'manual mode on' },
  { id: 'acceptEdits', mode: 'acceptEdits', labelKey: 'permission_acceptEdits', marker: 'accept edits on' },
  { id: 'plan', mode: 'plan', labelKey: 'permission_plan', marker: 'plan mode on' },
  { id: 'auto', mode: 'auto', labelKey: 'permission_autoShort', marker: 'auto mode on' },
  { id: 'bypassPermissions', mode: 'bypassPermissions', labelKey: 'permission_yolo', marker: 'bypass permissions on' },
]);
const claudePermissions = Object.freeze({
  key: 'BTab',
  read(screen) {
    const view = { rows: screen.text.split('\n').map(stripStyle), cursor: screen.cursor };
    const footer = frame(view)?.footer;
    if (!footer) return null;
    return claudePermissionOptions.find(({ marker }) => footer.includes(marker)) || null;
  },
  options(current) {
    return claudePermissionOptions.filter(({ id }, index) => index < 3 || id === current?.id);
  },
});

function claudeModelMenu(screen) {
  const rows = screenRows(screen);
  const start = rows.findLastIndex((line) => line.trim() === 'Select model');
  if (start < 0 || !rows.slice(start + 1).some((line) => /s to use this session only.*Esc to cancel/.test(line))) return;
  const options = rows.slice(start + 1);
  const effort = options.find((line) => /←\/→ to adjust/.test(line))
    ?.match(/\b(low|medium|high|xhigh|max) effort\b/i)?.[1]?.toLowerCase();
  return { models: numberedOptions(options), effort };
}

function claudeStatus(screen) {
  const rendered = screenRows(screen);
  const rows = rendered.slice(0, screen.cursor);
  const announcement = rows.findLast((line) => /^\s*⎿\s*(?:Set model to|Kept model as)\b/.test(line));
  const headers = /^\s*(?:▝\S+|▐▛[█▛]+)\s{2,}(.+?) · /u;
  const header = rows.findLast((line) => headers.test(line));
  const source = announcement?.replace(/^\s*⎿\s*(?:Set model to|Kept model as)\s+/, '')
    || header?.match(headers)?.[1];
  const model = source?.split(/\s+(?:for this session only|with (?:low|medium|high|xhigh|max) effort)\b/)[0]
    .replace(/ \(default\)$/i, '').trim();
  const changedEffort = rows.findLast((line) => /^\s*⎿\s*Set effort level to (?:low|medium|high|xhigh|max)\b/.test(line));
  const effort = changedEffort && rows.lastIndexOf(changedEffort) > rows.lastIndexOf(announcement)
    ? changedEffort.match(/\bSet effort level to (\w+)\b/)?.[1]
    : source?.match(/\bwith (low|medium|high|xhigh|max) effort\b/i)?.[1]?.toLowerCase()
      || rows.findLast((line) => / · \/effort\s*$/.test(line))?.match(/\b(low|medium|high|xhigh|max) · \/effort/i)?.[1]?.toLowerCase();
  const fastNotices = rows.filter((line) => /^\s*⎿\s*Fast mode (?:ON|OFF|unavailable:)/i.test(line));
  const lastFast = fastNotices.at(-1);
  const indicator = rendered.slice(Math.max(0, screen.cursor - 2), screen.cursor + 4)
    .some((line) => /^\s*(?:↯\s*❯|❯\s*↯|↯(?:\s+Fast mode)?\s*(?:·|$))/u.test(line));
  return { model, effort, fastNotices, fastUnavailable: Boolean(lastFast?.match(/Fast mode unavailable:/i)),
    speed: indicator || /Fast mode ON\b/.test(lastFast || '') ? 'fast' : 'standard' };
}

function matchesClaudeModel(option, current) {
  const normalize = (value) => value?.toLowerCase().replace(/^claude[- ]/, '').replace(/[.\s]+/g, '-');
  return [option.id, option.label, option.resolved].some((value) => value && normalize(value) === normalize(current));
}

const claudeControls = Object.freeze({
  profile: (node, entry) => node.claudeConversationProfile(entry),
  models: (node, entry) => node.claudeConversationModels(entry),
  read: claudeStatus,
  matchesModel: matchesClaudeModel,
  speeds(status, option, profile) {
    return !profile?.gateway && status?.model && !status.fastUnavailable && option?.fast ? ['standard', 'fast'] : [];
  },
  async changeSpeed(menu, option, before) {
    const wanted = before.speed === 'fast' ? 'standard' : 'fast';
    await menu.command('/fast', wanted === 'fast' ? 'on' : 'off', (screen) => {
      const status = claudeStatus(screen);
      return matchesClaudeModel(option, status.model) && status.speed === before.speed && !status.fastUnavailable;
    });
    const status = await menu.wait((screen) => {
      const observed = claudeStatus(screen);
      if (!observed.fastNotices.length || observed.fastNotices.join('\n') === before.fastNotices.join('\n')) return;
      return observed;
    });
    return !status.fastUnavailable && status.speed === wanted && matchesClaudeModel(option, status.model)
      ? { model: option.id, speed: wanted } : { unconfirmed: true };
  },
  async changeModel(menu, option, effort) {
    const readOptions = (screen) => claudeModelMenu(screen)?.models;
    const match = ({ label }) => label === option.label;
    await menu.open('/model', claudeModelMenu);
    await menu.choose(readOptions, match, null);
    const selected = (screen) => {
      const view = claudeModelMenu(screen);
      return view?.models.some((item) => item.selected && match(item)) ? view : null;
    };
    if (effort) {
      const levels = option.efforts;
      const first = await menu.wait(selected);
      let current = levels.indexOf(first.effort);
      const wanted = levels.indexOf(effort);
      if (current < 0 || wanted < 0) throw new Failure(409, 'The Agent did not expose a usable thinking level.');
      while (current !== wanted) {
        const next = current + Math.sign(wanted - current);
        await menu.press(current < wanted ? 'Right' : 'Left', (screen) => selected(screen)?.effort === levels[current]);
        await menu.wait((screen) => selected(screen)?.effort === levels[next]);
        current = next;
      }
    }
    // "s" applies the selection to this session. Enter would make it the
    // launch default for other conversations that use the same Claude profile.
    await menu.press('s', (screen) => {
      const view = selected(screen);
      return Boolean(view && (!effort || view.effort === effort));
    });
    return menu.wait((screen) => {
      if (claudeModelMenu(screen)) return false;
      const status = claudeStatus(screen);
      return status.model && matchesClaudeModel(option, status.model) && (!effort || status.effort === effort);
    });
  },
});
const traeAdapter = terminal(trae, { composerCursor: traeCursor, history: 'trae', steering: 'traex', ownedImageDraft: traeImageDraft,
  slash: (screen, command) => command === '/model' && traeModelArguments(screen) || terminalSlash(screen, command),
  inputBlock: (screen) => traeSignIn.test(screenRows({ text: screen.joinedText ?? screen.text }).join('\n')) ? 'trae_sign_in' : null,
  imageCount: (screen) => {
    const draft = traeImageDraft(screen);
    return draft && !draft.literal ? draft.labels.length : null;
  },
  permissions: traePermissions, controls: traeControls, runningComposer: traeRunningComposer,
  features: { interrupt: true }, operations: { changeSettings: 'changeTerminalSettings', interrupt: 'interruptTraeTurn',
    chatQueue: 'readTraeChatQueue' } });
const codex = Object.freeze({
  mode: 'native', history: 'codex', steering: 'codex', hookThread: true,
  features: Object.freeze({ images: true, model: true, permission: true, speed: true,
    commands: true, skills: true, queue: true, goal: true, interrupt: true, sendWhileWorking: true }),
  operations: Object.freeze({
    changeSettings: 'changeCodexSettings', changePermission: 'changeCodexPermission', changeSpeed: 'changeCodexSpeed',
    capabilities: 'codexCapabilities', slashCommand: 'codexSlashCommand', chatQueue: 'readCodexChatQueue', goal: 'readCodexChatGoal',
    interrupt: 'interruptConversation', completionSummary: 'codexCompletionSummary', previewFile: 'readConversationFile',
  }),
  send: (node, entry, prompt) => node.deliverCodexPrompt(entry, prompt),
  settings: (node, entry, args) => node.readCodexSettings(entry, args),
});
const acpOperations = Object.freeze({ changeSettings: 'changeLocalSessionSettings',
  capabilities: 'localSessionCapabilities', changePermission: 'changeLocalSessionPermission', interrupt: 'interruptLocalSession' });
const acpSend = (node, entry, prompt) => node.deliverLocalSessionPrompt(entry, prompt);
const acpSettings = (node, entry, summary) => node.localConversationSettings(entry, summary);
const antigravity = Object.freeze({
  ...antigravitySession, steering: 'agy-acp',
  session: Object.freeze({
    async discover(agent, env) {
      return await acpWorkbenchSession.discover(agent) || antigravitySession.session.discover(agent, env);
    },
    features(source) {
      const features = acpWorkbenchSession.features(source);
      if (features) return { ...features, interruptRequiresTurn: source.features?.interruptRequiresTurn === true };
    },
    page: (source, before) => source.socket || source.acpArchive ? acpWorkbenchSession.page(source, before) : antigravitySession.session.page(source, before),
    image: (source, message, index) => source.socket || source.acpArchive
      ? acpWorkbenchSession.image(source, message, index) : readAntigravityImage(source, message, index),
  }),
  controls: Object.freeze({ ...antigravitySession.controls,
    observe: (node, entry, summary, screen) => node.agentHistories.get(entry)?.socket
      ? acpSettings(node, entry, summary) : antigravitySession.controls.observe(node, entry, summary, screen) }),
  send: acpSend,
  operations: Object.freeze({ ...acpOperations, previewFile: 'readConversationFile' }),
  terminalOperations: Object.freeze({ ...antigravitySession.operations, previewFile: 'readConversationFile' }),
});
const adapters = new Map([
  ['codex', codex],
  ['claude', terminal(claude, { history: 'claude', imagePrompt: { prefix: imagePrefix, borders: [] }, permissions: claudePermissions,
    controls: claudeControls, operations: { changeSettings: 'changeTerminalSettings', changeSpeed: 'changeTerminalSpeed' } })],
  ['trae', traeAdapter], ['traex', traeAdapter],
  ['opencode', terminal(opencode, { cursorProbe: 'Right', features: { model: true, permission: true },
    session: { discover: (agent, env, { socket }) => openCodeSessionAdapter.discover(agent, {
      ...env, ...(socket && { TMUX_AGENT_WORKBENCH_TMUX_SOCKET: socket }),
    }), ...openCodeSessionAdapter.history },
    imageCount: openCodeSessionAdapter.imageCount,
    controls: { observe: (node, entry, _summary, screen) => openCodeSettings(node.agentHistories.get(entry), screen) } })],
  ['pi', terminal(pi, { steering: 'pi-session', session: piHistoryAdapter, features: { model: true, permission: true, images: true },
    controls: { read: piStatus, profile: (node, entry) => piProfile(node.agentProcesses.get(entry)?.pid, node.env),
      observe: (node, entry, summary) => node.localConversationSettings(entry, summary, { id: 'cli', mode: 'default', labelKey: 'launchCliDefaultPermission' }) },
    send: (node, entry, prompt) => node.deliverLocalSessionPrompt(entry, prompt),
    operations: { changeSettings: 'changeLocalSessionSettings', interrupt: 'interruptLocalSession' } })],
  ['dsh', terminal(() => null, { session: acpWorkbenchSession, features: { model: true },
    controls: { observe: acpSettings }, send: acpSend, operations: acpOperations })],
  ['antigravity', antigravity],
]);

// The browser supplies a target and a decision only. Never accept a command,
// package spec, script, working directory or executable path from a client.
const lifecycle = Object.freeze({
  codex: { command: 'codex', status: ['login', 'status'], login: ['login', '--device-auth'], startupUpdate: true },
  claude: { command: 'claude', status: ['auth', 'status', '--json'], login: ['auth', 'login', '--claudeai'], update: 'update' },
  antigravity: { command: 'agy', status: ['login', '--status'], login: ['login', '--no-browser'], update: 'update' },
  opencode: { command: 'opencode', status: ['auth', 'list', '--pure'], update: 'upgrade' },
  trae: { command: 'traex', status: ['login', 'status'], login: ['login', '--sso-device'], update: 'update' },
  pi: { command: 'pi', update: 'update' }, dsh: { command: 'dsh', update: 'managed' },
});

for (const [kind, spec] of Object.entries(lifecycle)) {
  if (spec.login) Object.freeze(spec.login);
  if (spec.status) Object.freeze(spec.status);
  adapters.set(kind, Object.freeze({ ...adapters.get(kind), lifecycle: Object.freeze(spec) }));
}
adapters.set('traex', adapters.get('trae'));

export function conversationAdapter(kind) { return adapters.get(kind); }
