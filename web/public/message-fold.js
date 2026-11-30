const userLimits = { threshold: 3, previewLines: 3 };
const reportLimits = { threshold: 1, previewLines: 1 };
const assistantLimits = { threshold: 12, previewLines: 6 };

function reportSender(row) {
  return row.role === 'workbench' && row.workbench?.kind === 'report'
    && /^%\d+$/.test(row.workbench.pane || '') ? row.workbench.pane : null;
}

export function* historicalMessageLimits(rows) {
  let latestUser = -1;
  const latestReport = new Map();
  for (const row of rows.values()) {
    if (row.role === 'user') latestUser = Math.max(latestUser, row.id);
    const sender = reportSender(row);
    if (sender) latestReport.set(sender, Math.max(latestReport.get(sender) ?? -1, row.id));
  }
  for (const row of rows.values()) {
    if (row.role === 'workbench' && row.workbench?.kind === 'report') {
      const newestFromSender = latestReport.get(reportSender(row)) ?? row.id;
      if (row.id < latestUser || row.id < newestFromSender) yield [row.id, reportLimits];
    } else if (row.id < latestUser) {
      if (row.role === 'user') yield [row.id, userLimits];
      if (row.role === 'assistant') yield [row.id, assistantLimits];
    }
  }
}

export function prepareMessageFold(element, id, { threshold, previewLines }, t) {
  const body = element.querySelector(':scope > .message-content');
  if (!body) return null;
  const gallery = body.querySelector(':scope > .message-images');
  const nodes = [...body.childNodes].filter((node) => node !== gallery);
  const excerpt = nodes.filter((node) => !node.matches?.('.diagram-trigger'))
    .map((node) => node.innerText ?? node.textContent)
    .join('\n').replace(/\n(?:[ \t]*\n)+/g, '\n').trim();
  if (!excerpt) return null;

  const fold = document.createElement('div');
  fold.className = 'message-fold';
  fold.style.setProperty('--preview-lines', previewLines);
  const full = document.createElement('div');
  full.className = 'message-fold-full';
  full.id = 'history-message-body-' + id;
  full.append(...nodes);
  const preview = document.createElement('div');
  preview.className = 'message-fold-preview';
  preview.textContent = excerpt;
  fold.append(full, preview);
  body.append(fold);

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'message-fold-toggle';
  toggle.setAttribute('aria-controls', full.id);
  toggle.hidden = true;
  element.querySelector(':scope > .message-meta').append(toggle);
  let canFold = false;
  let manualOpen;

  function paint() {
    const collapsed = canFold && !manualOpen;
    full.hidden = collapsed;
    fold.toggleAttribute('data-collapsed', collapsed);
    preview.setAttribute('aria-hidden', String(!collapsed));
    toggle.hidden = !canFold;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = t(collapsed ? 'expandMessage' : 'collapseMessage');
  }

  toggle.addEventListener('click', (event) => {
    event.stopPropagation();
    manualOpen = fold.hasAttribute('data-collapsed');
    paint();
  });
  paint();

  return {
    measure() {
      const lineHeight = parseFloat(getComputedStyle(preview).lineHeight);
      return preview.scrollHeight > Math.round(threshold * lineHeight);
    },
    update(value) {
      if (canFold === value) return;
      canFold = value;
      paint();
    },
  };
}

export function refreshMessageFolds(folds) {
  // Measure before changing visibility so a resize lays out the history once.
  const measured = [];
  for (const fold of folds) {
    if (fold) measured.push([fold, fold.measure()]);
  }
  for (const [fold, canFold] of measured) fold.update(canFold);
}
