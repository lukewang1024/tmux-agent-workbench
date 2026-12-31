import { createHash } from 'node:crypto';
import { stripStyle } from './terminal-composer.mjs';
import { codexComposer, codexUpdatePrompt } from './codex.mjs';

// Only recognize a foreground picker with a known footer. Never interpret a
// quoted command, an auth chooser, or an arbitrary transcript as instructions.
const commands = {
  codex: /^codex(?:-linux[a-zA-Z0-9._-]*)?$/, antigravity: /^agy(?:\.real)?$/, claude: /^claude$/,
  trae: /^(?:traex|traecli|trae)$/, traex: /^(?:traex|traecli)$/,
  opencode: /^opencode$/, pi: /^pi$/, dsh: /^dsh$/,
};
const footer = /(?:^|[·| ]+)(?:press )?enter (?:to )?(?:confirm|select|continue|submit(?: answers?)?|accept|send|proceed)\b/i;
const trust = /do you trust (?:the (?:contents|files) (?:of|in) )?(?:this|the) (?:folder|directory|project|repository)|quick safety check:|folder access$|trust this (?:folder|directory|project)/i;
const choice = /^([›❯>])?\s*(?:(\d{1,2})[.)]\s+)?(.+)$/u;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// A collapsed Codex question lives immediately above the active composer.
// Opening it is a separate action and must never submit the selected answer.
function queuedQuestion(screen) {
  if (!screen.bracketed || screen.previewFocused || screen.x !== 2 || codexComposer(screen) !== '') return;
  const rows = screen.text.split('\n').map((row) => stripStyle(row).trimEnd());
  const end = screen.cursor;
  if (rows.findLastIndex(Boolean) - end > 8) return;
  const start = rows.findLastIndex((row, i) => i < end && /^[•●]\s+Queued follow-up inputs$/u.test(row.trim()));
  if (start < 0 || end - start > 7) return;
  const count = rows[start + 1]?.trim().match(/^\?\s+([1-9]\d?) questions?$/i);
  if (!count || !/^shift\s*\+\s*(?:←|left) to answer$/i.test(rows[start + 2]?.trim())
      || rows.slice(start + 3, end).some(Boolean)) return;
  const guards = [start, start + 1, start + 2, end].map((row) => ({ row, text: rows[row] }));
  return { screen, guards, kind: 'queued-question', count: Number(count[1]), options: [] };
}

export function readPicker(kind, screen) {
  if (kind === 'codex' && screen?.cursorVisible === true) return queuedQuestion(screen);
  if (!screen || screen.cursorVisible !== false || !Object.hasOwn(commands, kind)) return;
  const rows = screen.text.split('\n').map((row) => stripStyle(row).trimEnd());
  const last = rows.findLastIndex(Boolean);
  const hint = rows[last]?.trim() || '';
  if (!(footer.test(hint) || kind === 'antigravity' && /^↑\/↓ Navigate · enter ConfirmGemini /u.test(hint)) || hint.length > 180 || /sign in|password|login method|api key|oauth/i.test(rows.slice(-16).join(' '))) return;
  const start = Math.max(0, last - 35);
  const lines = rows.slice(start, last).map((row) => row.trim());
  // A prior user message also begins with › in a Codex rollout.
  const consent = lines.findLastIndex((line) =>
    /^(?:would you like to run the following command|do you want to (?:proceed|make this edit|allow this tool)|allow this (?:command|action|tool))\?$/i.test(line));
  const question = consent >= 0 ? -1 : lines.findLastIndex((line) => /^Question [0-9]+\/[0-9]+ /i.test(line));
  const focused = lines.flatMap((line, index) => index > Math.max(question, consent) && /^[›❯>]\s+\S/u.test(line) ? [index] : []);
  if (focused.length !== 1) return;
  const focus = focused[0];
  const update = kind === 'codex' && codexUpdatePrompt(screen);
  const heading = consent >= 0 ? consent : update ? lines.findIndex(Boolean) : lines.findLastIndex((line, i) =>
    i < focus && (trust.test(line) || /^(?:question \d+|.*[?？]$|select (?:an? |one |the )?(?:answer|option|choice|model)|choose (?:an? |one )?(?:answer|option|model)|update available\b)/i.test(line)));
  if (heading < 0) return;
  const isTrust = consent < 0 && question < 0 && !update && lines.slice(0, focus).some((line) => trust.test(line));
  const path = lines.findLastIndex((line, i) => i < focus && line.startsWith('/'));
  const first = question >= 0 ? question : isTrust && path >= 0 ? Math.min(path, heading) : heading;
  const body = lines.slice(first).filter(Boolean);
  if (body.join('\n').length > 3000 || body.some((line) => /[\p{Cc}\p{Cf}]/u.test(line))
      || /sign in|login method|password|api key|oauth|one.time code/i.test(body.join(' '))) return;
  const approval = consent >= 0 && !update;
  const menu = !approval && !isTrust && !update
    && /^(?:choose|select) (?:a |an |the )?(?:model|option|answer|choice|reasoning effort|permission mode|theme|session)[:?]?$/i.test(lines[heading])
    && /(?:↑.*↓|navigate|move|arrows)/i.test(hint) && !/^[›❯>]\s*\d+[.)]/u.test(lines[focus]);
  const options = [];
  for (let index = first; index < lines.length; index++) {
    const match = lines[index].match(choice);
    if (!match) continue;
    const [, marker, number, label] = match;
    if (menu) {
      if (index <= heading) continue;
      if (number || /^(?:[─━╭╰│]|#|\$)/u.test(label) || label.length > 140) return;
    }
    if (!menu && !number && !(isTrust && /^(?:yes,? (?:i trust|continue)|trust and continue|no,? (?:exit|quit)|exit|quit)/i.test(label))) continue;
    if (number && Number(number) !== options.length + 1) return;
    options.push({ label, selected: Boolean(marker), index });
  }
  const selected = options.findIndex((option) => option.index === focus);
  if (selected < 0 || options.length < 2 || options.length > 12) return;
  if (approval) {
    if (!/^(?:yes|allow|approve)\b/i.test(options[0].label)
        || !/^(?:no|deny|reject|cancel|decline)\b/i.test(options.at(-1).label)
        || body.some((line) => /…|\.\.\.|truncated|more lines|hidden lines/i.test(line))) return;
    if (/following command/i.test(lines[consent]) && !body.some((line) => /^\$\s+\S/.test(line))) return;
    if (!/following command/i.test(lines[consent]) && options[0].index <= consent + 1) return;
    if (/^do you want to proceed/i.test(lines[consent])) return;
  }
  if (!approval && !isTrust && !update && /trust (?:this|the)|update now|install update|run (?:this|the following) command|allow .*permission/i.test(body.join(' '))) return;
  if (isTrust && (options.length !== 2 || !/trust|continue/i.test(options[0].label) || !/exit|quit|cancel|no/i.test(options[1].label))) return;
  if (!isTrust && !update && kind === 'trae' && /type to answer|add notes/i.test(hint)) return;
  const prompt = lines.slice(first, options[0].index).filter(Boolean).join('\n');
  const descriptions = options.map(({ index }, i) => lines.slice(index + 1, options[i + 1]?.index).filter(Boolean).join(' '));
  const guards = rows.slice(start + first, last + 1).flatMap((text, i) => text ? [{ row: start + first + i, text }] : []);
  // Only follow a shortcut advertised by the live question footer.
  const mainKey = kind === 'codex' && !approval && !isTrust && !update && !menu
    && (/shift\s*\+\s*(?:→|right) (?:to )?(?:main prompt|return to (?:the )?(?:main )?prompt)/iu.test(hint) ? 'S-Right'
      : /alt(?:\/⌥)?\s*\+\s*(?:↓|down) (?:to )?main prompt/iu.test(hint) ? 'M-Down' : undefined);
  return { screen, guards, prompt, descriptions, mainKey, cancel: /\besc(?:ape)? (?:to )?(?:cancel|back|dismiss|close)\b/i.test(hint), kind: approval ? 'permission' : isTrust ? 'trust' : update || /update available/i.test(lines[heading]) ? 'update' : 'choice',
    context: body.join('\n'), options: options.map(({ label }) => label), selected, toggle: /space (?:to )?(?:toggle|select)/i.test(hint) };
}

export function pickerCard(view, entry, identity, cwd, now = Date.now()) {
  const { screen, kind, options, context, selected, toggle } = view;
  if (!identity || !commands[entry.kind]?.test(screen.foreground) || screen.synchronized !== '0'
      || !/^\/dev\/[a-zA-Z0-9/_-]+$/.test(screen.tty) || !cwd?.startsWith('/') || /[\p{Cc}\p{Cf}]/u.test(cwd)) return;
  // A trust choice cannot be applied to an inferred repository root.
  if (kind === 'trust' && (!context.split('\n').includes(cwd)
      || /repository root:|subdirectory of a Git project|\.\.\.|…/i.test(context))) return;
  // While Codex is working the question can move vertically between
  // frames. Bind to the exact text and selection, then guard the actual
  // physical rows and cursor of the fresh frame at the moment of input.
  const floating = kind === 'choice' && entry.kind === 'codex';
  const frame = floating ? [context, selected, view.guards.at(-1).text]
    : [view.guards, screen.x, screen.cursor, screen.cols, screen.height];
  const key = digest([entry.id, entry.thread, entry.kind, entry.pane.key, entry.pane.window, entry.pane.session,
    identity.pid, identity.proc_start_ticks, identity.started_at_ticks, cwd, kind, frame, screen.foreground, screen.tty]);
  const group = digest([entry.id, entry.kind, entry.thread, entry.pane.key, identity.pid, identity.proc_start_ticks,
    identity.started_at_ticks, cwd, kind, view.prompt, options, view.descriptions, screen.tty, screen.foreground]);
  if (kind === 'queued-question') return { kind, count: view.count, options, key, issued: Math.floor(now / 15000) };
  return { kind, options, context, ...(view.mainKey && { canCompose: true }), prompt: view.prompt, descriptions: view.descriptions, group, selected, toggle, ...(view.cancel && { cancel: true }), cwd, key, issued: Math.floor(now / 15000) };
}
