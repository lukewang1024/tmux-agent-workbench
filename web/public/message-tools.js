import { button, glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const states = { running: 'toolRunning', finished: 'toolFinished', unconfirmed: 'toolUnconfirmed',
  failed: 'toolFailed', declined: 'toolDeclined', backgrounded: 'toolBackgrounded' };

function toolStatus(t, state, duration) {
  const label = Object.hasOwn(states, state) ? states[state] : 'toolUnconfirmed';
  return [t(label), duration].filter(Boolean).join(' · ');
}

export function mountToolDetails(popover, { t, readResult }) {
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
  const isOpen = () => popover.matches(':popover-open');
  function place() {
    if (!source?.isConnected || !source.getClientRects().length) return close();
    const { left, top, bottom } = source.getBoundingClientRect();
    const width = Math.min(560, innerWidth - 16);
    const below = innerHeight - bottom - 12;
    const above = top - 12;
    const flip = below < 200 && above > below;
    popover.style.inlineSize = width + 'px';
    popover.style.maxBlockSize = Math.max(0, Math.min(340, flip ? above : below)) + 'px';
    popover.style.left = Math.min(innerWidth - width - 8, Math.max(8, left)) + 'px';
    popover.style.top = flip ? 'auto' : bottom + 5 + 'px';
    popover.style.bottom = flip ? innerHeight - top + 5 + 'px' : 'auto';
  }
  function close() {
    if (!isOpen()) return false;
    popover.hidePopover();
    return true;
  }
  function paint({ tool, duration, context }) {
    const resultOffset = Number.isSafeInteger(tool.resultOffset) ? tool.resultOffset : null;
    const revision = tool.resultRevision;
    if (resultOffset !== null && (read?.offset !== resultOffset || read?.revision !== revision || read?.state !== tool.state)) {
      const request = { offset: resultOffset, revision, state: tool.state };
      read = request;
      const settle = (result) => {
        if (read !== request || !isOpen()) return;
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
    resultSection.hidden = command.hidden && resultOffset === null;
    exit.hidden = !Number.isSafeInteger(result?.exitCode);
    exit.textContent = exit.hidden ? '' : t('toolExitCode', { code: result.exitCode });
    const text = result?.output || '';
    if (output.textContent !== text) output.textContent = text;
    output.hidden = !text;
    let reason;
    const noOutput = ['running', 'backgrounded'].includes(tool.state) ? 'toolOutputPending' : 'toolOutputUnavailable';
    if (result) reason = result.outputTruncated ? 'toolOutputTruncated' : !Object.hasOwn(result, 'output') ? noOutput
      : !text ? 'toolOutputEmpty' : '';
    else if (read) reason = result === null ? 'toolOutputUnavailable' : 'toolOutputLoading';
    else reason = noOutput;
    note.hidden = resultSection.hidden || !reason;
    note.textContent = note.hidden ? '' : t(reason);
  }
  function clear() {
    source?.setAttribute('aria-expanded', 'false');
    source = undefined;
    read = undefined;
    for (const element of [name, state, invocation, output, exit, note]) element.textContent = '';
  }
  popover.addEventListener('toggle', () => { if (!isOpen()) clear(); });
  window.addEventListener('resize', () => { if (isOpen()) place(); });
  window.addEventListener('scroll', ({ target }) => {
    if (isOpen() && target.contains?.(source)) place();
  }, true);
  return {
    update(trigger, view) {
      views.set(trigger, view);
      if (source === trigger && isOpen()) paint(view);
    },
    open(trigger) {
      if (source === trigger && close()) return;
      source?.setAttribute('aria-expanded', 'false');
      source = trigger;
      read = undefined;
      paint(views.get(trigger));
      place();
      if (!isOpen()) popover.showPopover({ source: trigger });
      trigger.setAttribute('aria-expanded', 'true');
    },
    close,
    reset() {
      close();
      clear();
    },
  };
}

export function paintMessageTools(message, tools, t, language, toolDetails, context) {
  if (!Array.isArray(tools) || !tools.length) return;
  let disclosure = message.querySelector('.message-tools');
  const revision = JSON.stringify(tools);
  if (disclosure?.dataset.revision === revision) return;
  if (!disclosure) {
    disclosure = make('details', 'message-tools');
    const summary = make('summary');
    summary.append(make('span'), glyph('down'));
    disclosure.append(summary, make('ul'));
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
      const trigger = button('', 'tool-detail-trigger', (event) => {
        event.stopPropagation();
        toolDetails.open(trigger);
      });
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
