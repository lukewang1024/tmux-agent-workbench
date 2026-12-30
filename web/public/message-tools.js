import { mountSheet } from './action-menu.js?v=WORKBENCH_CACHE_VERSION';
import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const states = { running: 'toolRunning', finished: 'toolFinished', unconfirmed: 'toolUnconfirmed',
  failed: 'toolFailed', declined: 'toolDeclined', backgrounded: 'toolBackgrounded' };

function toolStatus(t, state, duration) {
  const label = Object.hasOwn(states, state) ? states[state] : 'toolUnconfirmed';
  return [t(label), duration].filter(Boolean).join(' · ');
}

export function mountToolDetails(popover, { t, readResult }) {
  const sheet = mountSheet(popover, { root: popover.parentElement });
  const name = popover.querySelector('#tool-detail-name');
  const state = popover.querySelector('#tool-detail-state');
  const command = popover.querySelector('#tool-detail-command');
  const invocation = command.querySelector('pre');
  const invocationNote = command.querySelector('p');
  const resultSection = popover.querySelector('#tool-detail-result');
  const exit = resultSection.querySelector('#tool-result-exit');
  const output = resultSection.querySelector('pre');
  const note = resultSection.querySelector('#tool-result-note');
  const views = new WeakMap();
  let source;
  let read;
  function paint({ tool, duration, context }) {
    const resultOffset = Number.isSafeInteger(tool.resultOffset) ? tool.resultOffset : null;
    const revision = tool.resultRevision;
    if (resultOffset !== null && (read?.offset !== resultOffset || read?.revision !== revision || read?.state !== tool.state)) {
      const request = { offset: resultOffset, revision, state: tool.state };
      read = request;
      const settle = (result) => {
        if (read !== request || !sheet.isOpen) return;
        request.result = result;
        paint(views.get(source));
      };
      readResult(context, tool).then(settle, () => settle(null));
    } else if (resultOffset === null) read = undefined;
    const result = read?.result;
    name.textContent = tool.name;
    const failed = result?.failed || Number.isSafeInteger(result?.exitCode) && result.exitCode !== 0;
    state.textContent = failed ? [t('toolFailed'), duration].filter(Boolean).join(' · ')
      : toolStatus(t, tool.state, duration);
    const invocationText = result?.invocation ?? tool.invocation;
    command.hidden = !invocationText;
    invocation.textContent = invocationText || '';
    invocationNote.hidden = !(result?.invocationTruncated ?? tool.invocationTruncated);
    resultSection.hidden = command.hidden && resultOffset === null && !tool.output;
    exit.hidden = !Number.isSafeInteger(result?.exitCode);
    exit.textContent = exit.hidden ? '' : t('toolExitCode', { code: result.exitCode });
    const text = result?.output ?? tool.output ?? '';
    if (output.textContent !== text) output.textContent = text;
    output.hidden = !text;
    let reason;
    const noOutput = ['running', 'backgrounded'].includes(tool.state) ? 'toolOutputPending' : 'toolOutputUnavailable';
    if (tool.output != null && !result) reason = tool.outputTruncated ? 'toolOutputTruncated' : '';
    else if (result) reason = result.outputTruncated ? 'toolOutputTruncated' : !Object.hasOwn(result, 'output') ? noOutput
      : !text ? 'toolOutputEmpty' : '';
    else if (read) reason = result === null ? 'toolOutputUnavailable' : 'toolOutputLoading';
    else reason = noOutput;
    note.hidden = resultSection.hidden || !reason;
    note.textContent = note.hidden ? '' : t(reason);
  }
  function clear() {
    source = undefined;
    read = undefined;
    for (const element of [name, state, invocation, output, exit, note]) element.textContent = '';
  }
  popover.addEventListener('toggle', () => { if (!sheet.isOpen) clear(); });
  return {
    update(trigger, view) {
      views.set(trigger, view);
      if (source === trigger && sheet.isOpen) paint(view);
    },
    bind(trigger) {
      sheet.bind(trigger, () => {
        sheet.close();
        source = trigger;
        read = undefined;
        paint(views.get(trigger));
        sheet.open({ anchor: trigger, adaptive: true, align: 'start' });
      });
    },
    close: sheet.close,
    reset() {
      sheet.close();
      clear();
    },
  };
}

function messageDisclosure(className, title, content) {
  const disclosure = make('details', 'message-disclosure ' + className);
  const summary = make('summary');
  summary.append(make('span', '', title), glyph('down'));
  disclosure.append(summary, content);
  return disclosure;
}

export function paintMessageThought(message, { thought, thoughtText }, body, t) {
  let disclosure = message.querySelector(':scope > .message-thought');
  if (typeof thought !== 'string' || !thought.trim()) { disclosure?.remove(); return; }
  if (!disclosure) {
    const content = make('div', 'message-thought-content');
    content.append(make('p', 'message-thought-text'), make('p', 'message-thought-note', t('messageThoughtPreviewOnly')));
    disclosure = messageDisclosure('message-thought', t('messageThought'), content);
    const preview = make('span', 'message-thought-preview');
    preview.setAttribute('aria-hidden', 'true');
    disclosure.firstElementChild.append(preview);
    body?.before(disclosure);
  }
  const full = typeof thoughtText === 'string' && thoughtText.trim() ? thoughtText : null;
  disclosure.querySelector('.message-thought-preview').textContent = thought;
  disclosure.querySelector('.message-thought-text').textContent = full ?? thought;
  disclosure.querySelector('.message-thought-note').hidden = full !== null;
}

export function paintMessageTools(message, tools, t, language, toolDetails, context) {
  let disclosure = message.querySelector('.message-tools');
  if (!Array.isArray(tools) || !tools.length) { disclosure?.remove(); return; }
  const revision = JSON.stringify(tools);
  if (disclosure?.dataset.revision === revision) return;
  if (!disclosure) {
    disclosure = messageDisclosure('message-tools', '', make('ul'));
    message.append(disclosure);
  }
  disclosure.dataset.revision = revision;
  disclosure.querySelector('summary span').textContent = t('messageToolCount', { count: tools.length });
  const list = disclosure.querySelector('ul');
  const previous = [...list.children];
  const existing = new Map(previous.map((row) => [row.dataset.tool, row]));
  const seconds = new Intl.NumberFormat(language, { style: 'unit', unit: 'second', maximumFractionDigits: 1 });
  const entries = tools.map((tool, index) => {
    const key = Number.isSafeInteger(tool.id) ? 'call-' + tool.id : 'row-' + index;
    let row = existing.get(key);
    if (!row) {
      row = make('li');
      row.dataset.tool = key;
      const trigger = button('', 'tool-detail-trigger', (event) => event.stopPropagation());
      toolDetails.bind(trigger);
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-controls', 'tool-detail');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.append(make('span', 'tool-name'), make('span', 'tool-state'), glyph('next'));
      row.append(trigger);
    }
    const trigger = row.firstElementChild;
    const duration = Number.isFinite(tool.elapsed) ? seconds.format(tool.elapsed / 1000) : '';
    trigger.children[0].textContent = tool.name;
    trigger.children[1].textContent = toolStatus(t, tool.state, duration);
    toolDetails.update(trigger, { tool, duration, context });
    return row;
  });
  if (previous.length !== entries.length || entries.some((row, index) => row !== previous[index])) {
    list.replaceChildren(...entries);
  }
}
