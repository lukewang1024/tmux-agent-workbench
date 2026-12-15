import { singleColumnQuery } from './workspace-layout.js?v=WORKBENCH_CACHE_VERSION';

function sheetPresentation(anchor) {
  if (matchMedia('(width < 650px), (pointer: coarse) and (height < 500px)').matches) return 'bottom';
  return anchor && matchMedia('(hover: hover) and (pointer: fine)').matches ? 'anchored' : 'centered';
}
const margin = 8;

export function actionMenuAnchor(event, element) {
  if (event?.type === 'click') return element;
  if (!event || event.pointerType === 'touch'
      || (!event.pointerType && !matchMedia('(any-hover: hover) and (any-pointer: fine)').matches)) return null;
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

export function mountSheet(dialog, { root } = {}) {
  const panel = dialog.querySelector('.sheet');
  const choices = () => [...panel.querySelectorAll(':is(.sheet-row, [data-menu-choice]):not(:disabled)')]
    .filter((row) => row.closest('dialog') === dialog && row.getClientRects().length);
  const isPopover = () => dialog.matches(':popover-open');
  const isOpen = () => dialog.open || isPopover();
  let anchor;
  let invoker;
  let align;

  function place() {
    if (!anchor || !isOpen()) return;
    const atButton = anchor instanceof Element;
    if (atButton && (!anchor.isConnected || !anchor.getClientRects().length)) return close();
    const { left, right, top, bottom, width: anchorWidth } = atButton ? anchor.getBoundingClientRect() : {
      left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y, width: 0,
    };
    const gap = atButton ? 4 : 0;
    dialog.style.setProperty('--menu-anchor-width', anchorWidth + 'px');
    const { width, height } = panel.getBoundingClientRect();
    const below = innerHeight - bottom - gap - margin;
    const above = top - gap - margin;
    const flip = Math.max(height, panel.scrollHeight) > below && above > below;
    const maxHeight = Math.max(0, flip ? above : below);
    const x = atButton ? (align === 'start' ? left : right - width)
      : left + width <= innerWidth - margin ? left : left - width;
    const y = flip ? Math.max(margin, top - gap - Math.min(height, maxHeight)) : Math.max(margin, bottom + gap);
    dialog.style.setProperty('--menu-x', Math.max(margin, Math.min(x, innerWidth - width - margin)) + 'px');
    dialog.style.setProperty('--menu-y', y + 'px');
    panel.style.setProperty('--menu-max-height', maxHeight + 'px');
  }

  function reset() {
    const source = invoker;
    source?.setAttribute('aria-expanded', 'false');
    delete dialog.dataset.drawer;
    delete dialog.dataset.presentation;
    anchor = undefined;
    invoker = undefined;
    if (source) setTimeout(() => {
      // A removed or disabled control can leave native dismissal without a focus target.
      if (!isOpen() && document.activeElement === document.body) source.focus({ preventScroll: true });
    }, 0);
  }

  function close() {
    if (!isOpen()) return false;
    if (isPopover()) dialog.hidePopover();
    else dialog.close();
    reset();
    return true;
  }

  dialog.addEventListener('beforetoggle', ({ newState }) => {
    if (newState === 'closed') reset();
  });
  dialog.addEventListener('close', () => { if (!isOpen()) reset(); });
  let pressedBackdrop = false;
  dialog.addEventListener('pointerdown', (event) => { pressedBackdrop = event.target === dialog; });
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-sheet-close]')?.closest('dialog') === dialog
      || (dialog.open && pressedBackdrop && event.target === dialog)) close();
    pressedBackdrop = false;
  });
  window.addEventListener('resize', place);
  window.addEventListener('scroll', (event) => {
    if (anchor instanceof Element && event.target.contains?.(anchor)) place();
  }, true);
  new ResizeObserver(place).observe(panel);
  dialog.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.target.closest('dialog') !== dialog
      || !dialog.hasAttribute('data-menu') || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const items = choices();
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    const next = { Home: 0, End: items.length - 1, ArrowUp: Math.max(0, current - 1), ArrowDown: Math.min(items.length - 1, current + 1) };
    event.preventDefault();
    items[next[event.key]].focus();
  });
  return {
    get isOpen() { return isOpen(); },
    get isMenu() { return isOpen() && dialog.hasAttribute('data-menu'); },
    get anchor() { return anchor; },
    get invoker() { return invoker; },
    close,
    bind(trigger, open) {
      let wasOpen;
      trigger.addEventListener('pointerdown', () => { wasOpen = isOpen() && invoker === trigger; });
      trigger.addEventListener('click', (event) => {
        const dismissedByPointer = event.detail && wasOpen;
        wasOpen = false;
        if (invoker === trigger && close()) return;
        // Native light dismissal can run before the invoker's click.
        if (!dismissedByPointer) open(event);
      });
    },
    open({ anchor: target, trigger, menu = false, position, drawer, adaptive = false,
      presentation = adaptive ? sheetPresentation(target) : undefined, align: side = 'end' } = {}) {
      const source = trigger || (target instanceof Element ? target : undefined);
      if (presentation && presentation !== 'anchored') target = undefined;
      drawer ??= menu && (presentation ? presentation === 'bottom' : !target && !position && matchMedia(singleColumnQuery).matches);
      if (isOpen() && (anchor !== target || invoker !== source || Boolean(target) !== isPopover())) close();
      if (root) {
        const host = source?.closest('dialog:is([open], :popover-open)') || root;
        if (dialog.parentElement !== host) host.append(dialog);
      }
      anchor = target;
      invoker = source;
      align = side;
      invoker?.setAttribute('aria-expanded', 'true');
      if (presentation) dialog.dataset.presentation = presentation;
      else delete dialog.dataset.presentation;
      dialog.toggleAttribute('data-drawer', drawer);
      dialog.toggleAttribute('data-menu', menu);
      if (target || position) dialog.dataset.position = target ? 'anchored' : position;
      else delete dialog.dataset.position;
      if (!isOpen()) {
        source?.focus({ preventScroll: true });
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
        : panel.querySelector('[autofocus]') || panel.querySelector('.sheet-head button:not(:disabled, [hidden])');
      (initial || panel).focus({ preventScroll: true });
    },
  };
}
