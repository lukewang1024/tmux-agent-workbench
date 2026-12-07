import { glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const userLimits = { threshold: 3, previewLines: 3 };
const reportLimits = { threshold: 1, previewLines: 1 };
const assistantLimits = { threshold: 12, previewLines: 6 };
const workbenchNotices = new Set(['task', 'confirmation', 'inbox', 'directionNotice', 'workspaceNotice', 'terminalNotice', 'handoff']);
export const defaultUnfoldedTurns = 5;

export function* historicalMessageLimits(rows, unfoldedTurns = defaultUnfoldedTurns) {
  // Older pages can arrive after the newest page, so use message order.
  const turns = [];
  for (const { id, role, workbench } of rows.values()) {
    if (role === 'user' || (role === 'workbench' && workbench?.kind === 'task')) turns.push(id);
  }
  if (turns.length < unfoldedTurns) return;
  const boundary = turns.sort((left, right) => right - left)[unfoldedTurns - 1];

  for (const row of rows.values()) {
    if (row.id >= boundary) continue;
    if (row.role === 'workbench' && row.workbench?.kind === 'report') {
      yield [row.id, reportLimits];
    } else if (row.role === 'user' || (row.role === 'workbench' && workbenchNotices.has(row.workbench?.kind))) {
      yield [row.id, userLimits];
    } else if (row.role === 'assistant') {
      yield [row.id, assistantLimits];
    }
  }
}

export function prepareMessageFold(element, id, { threshold, previewLines }, t) {
  const body = element.querySelector(':scope > .message-content');
  if (!body) return null;
  const nodes = [...body.childNodes].filter((node) => !node.matches?.('.message-images, .chat-quote'));
  if (!nodes.length) return null;

  const fold = make('div', 'message-fold');
  fold.style.setProperty('--preview-lines', previewLines);
  const full = make('div', 'message-fold-full');
  full.id = 'history-message-body-' + id;
  full.tabIndex = -1;
  full.append(...nodes);
  const toggle = make('button', 'message-fold-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', full.id);
  const label = make('span');
  toggle.append(label, glyph('down'));
  fold.append(full, toggle);
  body.append(fold);

  let canFold = false;
  let historical = true;
  let manualOpen;

  function paint() {
    const collapsed = historical && canFold && !manualOpen;
    fold.toggleAttribute('data-collapsed', collapsed);
    // Keep clipped links and controls out of keyboard navigation.
    full.inert = collapsed;
    toggle.hidden = !historical || !canFold;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    label.textContent = t(collapsed ? 'expandMessage' : 'collapseMessage');
  }

  toggle.addEventListener('click', (event) => {
    event.stopPropagation();
    manualOpen = fold.hasAttribute('data-collapsed');
    paint();
    if (!manualOpen) toggle.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    else if (!event.detail) full.focus({ preventScroll: true });
  });
  paint();

  function measure() {
    const lineHeight = parseFloat(getComputedStyle(full).lineHeight);
    return full.scrollHeight > Math.round(threshold * lineHeight);
  }

  function update(value) {
    if (canFold === value) return;
    canFold = value;
    paint();
  }

  full.addEventListener('load', () => update(measure()), true);
  return { measure, update, setHistorical(value) {
    if (historical === value) return;
    historical = value;
    paint();
  } };
}

export function refreshMessageFolds(folds) {
  // Measure before changing visibility so a resize lays out the history once.
  const measured = [];
  for (const fold of folds) {
    if (fold) measured.push([fold, fold.measure()]);
  }
  for (const [fold, canFold] of measured) fold.update(canFold);
}
