const selector = 'button, [role="button"], [data-tooltip], [data-tooltip-overflow]';
const hoverDelay = 120;
const gap = 6;
const inset = 8;

function cleanLabel(text) { return text.trim().replace(/\s+/g, ' '); }

function clippedLabels(owner) {
  const selector = owner.dataset.tooltipOverflow;
  if (selector === undefined) return [];
  const labels = selector ? [...owner.querySelectorAll(selector)] : [owner];
  return labels.filter((label) => label.clientWidth > 0 && label.scrollWidth > label.clientWidth)
    .map((label) => cleanLabel(label.innerText || ''))
    .filter(Boolean);
}

function tooltipLabel(owner) {
  const text = owner.innerText || '';
  const visible = new Set([cleanLabel(text), ...text.split('\n').map(cleanLabel)]);
  const clipped = clippedLabels(owner);
  const explicit = owner.dataset.tooltip;
  if (explicit !== undefined) {
    const details = explicit.split('\n').map(cleanLabel).filter((part) => part && !visible.has(part));
    return [...new Set([...clipped, ...details])].join('\n');
  }
  if (clipped.length) return [...new Set(clipped)].join('\n');
  if (cleanLabel(text)) return '';
  const name = owner.getAttribute('aria-label');
  const references = owner.getAttribute('aria-labelledby')?.trim().split(/\s+/) || [];
  return name || references.map((id) => document.getElementById(id)?.textContent.trim()).filter(Boolean).join(' ');
}

export function mountTooltips() {
  const hover = matchMedia('(hover: hover) and (pointer: fine)');
  const tooltip = document.createElement('div');
  tooltip.id = 'workbench-tooltip';
  tooltip.className = 'tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.popover = 'manual';
  let owner;
  let timer;
  let described;
  const observer = new MutationObserver(() => {
    if (owner && !owner.getClientRects().length) hide();
  });
  const find = (target) => {
    if (target instanceof Node && tooltip.contains(target)) return owner;
    if (target?.closest?.('[data-no-tooltip]')) return undefined;
    return target?.closest?.(selector);
  };

  function hide() {
    clearTimeout(timer);
    observer.disconnect();
    if (tooltip.matches(':popover-open')) tooltip.hidePopover();
    tooltip.textContent = '';
    if (described) {
      const references = described.getAttribute('aria-describedby')?.split(/\s+/).filter((id) => id !== tooltip.id);
      if (references?.length) described.setAttribute('aria-describedby', references.join(' '));
      else described.removeAttribute('aria-describedby');
    }
    owner = described = undefined;
  }

  function show(target) {
    const label = tooltipLabel(target);
    if (!label || !target.getClientRects().length || getComputedStyle(target).visibility !== 'visible') return hide();
    const surface = target.closest('dialog[open], :popover-open') || document.body;
    surface.append(tooltip);
    tooltip.toggleAttribute('data-wide', target.hasAttribute('data-tooltip-wide'));
    tooltip.textContent = label;
    tooltip.showPopover();
    const anchor = target.getBoundingClientRect();
    const { width, height } = tooltip.getBoundingClientRect();
    const left = Math.max(inset, Math.min((anchor.left + anchor.right - width) / 2, innerWidth - width - inset));
    const top = anchor.bottom + gap + height <= innerHeight - inset
      ? anchor.bottom + gap : Math.max(inset, anchor.top - gap - height);
    tooltip.style.left = left + 'px';
    tooltip.style.top = top + 'px';
    if (target.dataset.tooltip && target.getAttribute('aria-label') !== label) {
      const references = target.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) || [];
      target.setAttribute('aria-describedby', [...references, tooltip.id].join(' '));
      described = target;
    }
  }

  function request(target, delay) {
    if (target && owner === target) {
      clearTimeout(timer);
      if (!tooltip.matches(':popover-open')) timer = setTimeout(() => show(target), delay);
      return;
    }
    hide();
    if (!target) return;
    owner = target;
    observer.observe(document.body, { childList: true, subtree: true });
    timer = setTimeout(() => show(target), delay);
  }

  document.addEventListener('pointerover', (event) => {
    if (!hover.matches || event.pointerType === 'touch') return;
    const target = find(event.target);
    if (target !== find(event.relatedTarget)) request(target, hoverDelay);
  });
  document.addEventListener('pointerout', (event) => {
    if (!hover.matches || !owner || event.pointerType === 'touch' || find(event.relatedTarget) === owner) return;
    clearTimeout(timer);
    timer = setTimeout(hide, 90);
  });
  document.addEventListener('focusin', (event) => {
    if (event.target.matches(':focus-visible')) request(find(event.target), 0);
  });
  document.addEventListener('focusout', (event) => { if (event.target === owner) hide(); });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('scroll', hide, true);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hide(); }, true);
  window.addEventListener('resize', hide);
  hover.addEventListener('change', hide);
  return hide;
}
