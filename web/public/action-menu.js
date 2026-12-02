import { singleColumnQuery } from './workspace-layout.js?v=WORKBENCH_CACHE_VERSION';

const pointer = matchMedia('(any-hover: hover) and (any-pointer: fine)');
const singleColumn = matchMedia(singleColumnQuery);
const margin = 8;

export function actionMenuAnchor(event, element) {
  if (event?.type === 'click' && !singleColumn.matches) return element;
  if (!event || event.pointerType === 'touch' || (!event.pointerType && !pointer.matches)) return null;
  if (event.type === 'contextmenu' && (event.clientX || event.clientY)) return { x: event.clientX, y: event.clientY };
  return element;
}

export function openContextMenu(event, element, show) {
  const anchor = actionMenuAnchor(event, element);
  const open = () => { if (element.isConnected) show(anchor); };
  if (event.type !== 'contextmenu' || !anchor) { open(); return; }
  // On platforms that dispatch contextmenu on mouse-down, opening now would
  // let the corresponding mouse-up dismiss the popover.
  if (!(event.buttons & 2)) { setTimeout(open, 0); return; }
  const pending = new AbortController();
  const options = { capture: true, signal: pending.signal };
  window.addEventListener('mouseup', (release) => {
    if (release.button !== 2) return;
    pending.abort();
    setTimeout(open, 0);
  }, options);
  window.addEventListener('blur', () => pending.abort(), options);
  window.addEventListener('pointercancel', () => pending.abort(), options);
}

export function mountSheet(dialog) {
  const panel = dialog.querySelector('.sheet');
  const choices = () => [...panel.querySelectorAll('.sheet-row:not(:disabled)')];
  const isPopover = () => dialog.matches(':popover-open');
  const isOpen = () => dialog.open || isPopover();
  let anchor;
  let invoker;

  function place() {
    if (!anchor || !isOpen()) return;
    const atButton = anchor instanceof Element;
    if (atButton && (!anchor.isConnected || !anchor.getClientRects().length)) return;
    const { left, right, top, bottom } = atButton ? anchor.getBoundingClientRect() : {
      left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y,
    };
    const gap = atButton ? 4 : 0;
    const { width, height } = panel.getBoundingClientRect();
    const below = innerHeight - bottom - gap - margin;
    const above = top - gap - margin;
    const flip = Math.max(height, panel.scrollHeight) > below && above > below;
    const maxHeight = Math.max(0, flip ? above : below);
    const x = atButton ? right - width : left + width <= innerWidth - margin ? left : left - width;
    const y = flip ? Math.max(margin, top - gap - Math.min(height, maxHeight)) : Math.max(margin, bottom + gap);
    dialog.style.setProperty('--menu-x', Math.max(margin, Math.min(x, innerWidth - width - margin)) + 'px');
    dialog.style.setProperty('--menu-y', y + 'px');
    panel.style.setProperty('--menu-max-height', maxHeight + 'px');
  }

  function reset() {
    invoker?.setAttribute('aria-expanded', 'false');
    delete dialog.dataset.drawer;
    anchor = undefined;
    invoker = undefined;
  }

  function close() {
    if (isPopover()) dialog.hidePopover();
    else if (dialog.open) dialog.close();
    reset();
  }

  dialog.addEventListener('beforetoggle', ({ newState }) => {
    if (newState === 'closed' && dialog.hasAttribute('popover')) reset();
  });
  dialog.addEventListener('close', () => { if (!isOpen()) reset(); });
  dialog.addEventListener('click', (event) => { if (dialog.open && event.target === dialog) close(); });
  window.addEventListener('resize', place);
  window.addEventListener('scroll', (event) => {
    if (anchor instanceof Element && event.target.contains?.(anchor)) place();
  }, true);
  new ResizeObserver(place).observe(panel);
  dialog.addEventListener('keydown', (event) => {
    if (!dialog.hasAttribute('data-menu') || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const items = choices();
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    const next = { Home: 0, End: items.length - 1, ArrowUp: Math.max(0, current - 1), ArrowDown: Math.min(items.length - 1, current + 1) };
    event.preventDefault();
    items[next[event.key]].focus();
  });
  return {
    get isOpen() { return isOpen(); },
    get anchor() { return anchor; },
    get invoker() { return invoker; },
    close,
    open({ anchor: target, trigger, menu = false, position,
      drawer = menu && !target && !position && singleColumn.matches } = {}) {
      const source = trigger || (target instanceof Element ? target : undefined);
      if (isOpen() && (anchor !== target || invoker !== source || Boolean(target) !== isPopover())) close();
      anchor = target;
      invoker = source;
      invoker?.setAttribute('aria-expanded', 'true');
      dialog.toggleAttribute('data-drawer', drawer);
      dialog.toggleAttribute('data-menu', menu);
      if (target || position) dialog.dataset.position = target ? 'anchored' : position;
      else delete dialog.dataset.position;
      if (!isOpen()) {
        if (target) {
          dialog.popover = 'auto';
          dialog.showPopover({ source });
        } else {
          dialog.removeAttribute('popover');
          dialog.showModal();
        }
      }
      place();
      if (menu && drawer) {
        panel.focus({ preventScroll: true });
        return;
      }
      const initial = menu ? choices().find((row) => row.getAttribute('aria-current') === 'true') || choices()[0]
        : panel.querySelector('[autofocus]') || panel.querySelector('.sheet-head button');
      (initial || panel).focus({ preventScroll: true });
    },
  };
}
