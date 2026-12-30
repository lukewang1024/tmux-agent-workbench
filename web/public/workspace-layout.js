// Browser capabilities and available space are independent. Keep the viewport
// query used for navigation in sync with the measured panel budget below.
export const media = {
  touch: '(pointer: coarse)',
  anyTouch: '(any-pointer: coarse)',
  mouse: '(hover: hover) and (pointer: fine)',
  anyMouse: '(any-hover: hover) and (any-pointer: fine)',
  bottomSheet: '(width < 650px), (pointer: coarse) and (height < 500px)',
  split: '(horizontal-viewport-segments: 2)',
};
const separatorSize = 1;
function profile(twoColumnsAt, chatMinimum, previewMinimum) {
  const limits = {
    list: { min: 304, max: 480, fraction: 0.25 },
    preview: { min: previewMinimum, max: Infinity, fraction: 0.36 },
  };
  const threeColumnsAt = chatMinimum + limits.list.min + limits.preview.min + 2 * separatorSize;
  return { twoColumnsAt, threeColumnsAt, chatMinimum, limits };
}
const standard = profile(768, 430, 320);
const compact = profile(680, 360, 280);
export const singleColumnQuery = '(width < ' + compact.twoColumnsAt + 'px), (width < '
  + standard.twoColumnsAt + 'px) and (not ' + media.touch + '), (width < ' + standard.twoColumnsAt + 'px) and (height < 500px)';

export function sheetPresentation(anchor) {
  if (matchMedia(media.bottomSheet).matches) return 'bottom';
  return anchor && matchMedia(media.mouse).matches ? 'anchored' : 'centered';
}

export function fitVisualViewport(app, viewport) {
  // A keyboard can shrink only the visual viewport, even in multi-column mode.
  // Don't double-apply a layout resize or interpret pinch zoom as a keyboard.
  const reduced = !!viewport && viewport.height > 0 && viewport.scale < 1.05
    && window.innerHeight - viewport.height > 1;
  app.toggleAttribute('data-ime', reduced);
  if (reduced) app.style.setProperty('--ime-height', viewport.height + 'px');
  else app.style.removeProperty('--ime-height');
  return reduced;
}

const storageKey = 'workbench.panel-widths';
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

export function mountWorkspaceLayout(workspace) {
  const preview = workspace.querySelector('#link-panel');
  const separators = [...workspace.querySelectorAll('[data-resize-panel]')];
  let preference = {};
  try { preference = JSON.parse(localStorage.getItem(storageKey)) || {}; } catch {}
  const single = matchMedia(singleColumnQuery);
  const touch = matchMedia(media.touch);
  const split = matchMedia(media.split);
  const toggle = workspace.querySelector('#toggle-preview-list');
  function showList(open) {
    workspace.toggleAttribute('data-show-list', open);
    toggle.setAttribute('aria-pressed', String(open));
  }
  toggle.addEventListener('click', () => showList(!workspace.hasAttribute('data-show-list')));
  workspace.querySelector('#list').addEventListener('click', (event) => {
    if (event.target.closest('.record-open')) showList(false);
  });
  let current;
  let limits;
  let width = 0;
  let sizes = {};
  let budget = 0;
  let drag;

  function paintSizes() {
    for (const separator of separators) {
      const name = separator.dataset.resizePanel;
      if (!Object.hasOwn(sizes, name)) continue;
      const range = rangeFor(name);
      workspace.style.setProperty('--' + name + '-width', sizes[name] + 'px');
      separator.setAttribute('aria-valuemin', Math.round(range.min));
      separator.setAttribute('aria-valuemax', Math.round(range.max));
      separator.setAttribute('aria-valuenow', Math.round(sizes[name]));
    }
  }

  function refresh() {
    document.documentElement.toggleAttribute('data-single-column', single.matches);
    const measuredWidth = workspace.getBoundingClientRect().width;
    if (!measuredWidth) { endDrag(); return; }
    const next = touch.matches && measuredWidth < standard.threeColumnsAt ? compact : standard;
    const { twoColumnsAt, threeColumnsAt, chatMinimum } = next;
    const segmented = !single.matches && split.matches && measuredWidth >= twoColumnsAt;
    let layout = 'single';
    let sides = [];
    const favorites = workspace.dataset.module === 'favorites';
    if (!single.matches && measuredWidth >= twoColumnsAt && favorites) {
      sides = ['list'];
      layout = 'list-preview';
    } else if (!single.matches && measuredWidth >= twoColumnsAt) {
      sides = preview.hidden || workspace.dataset.module === 'kanban' ? ['list'] : segmented || measuredWidth < threeColumnsAt ? ['preview'] : ['list', 'preview'];
      layout = sides.length === 2 ? 'three' : sides[0];
    }
    if (measuredWidth === width && layout === workspace.dataset.layout && current === next
        && segmented === workspace.hasAttribute('data-segmented')) return;
    endDrag();
    current = next;
    limits = current.limits;
    if (layout !== 'preview') showList(false);
    workspace.toggleAttribute('data-segmented', segmented);
    width = measuredWidth;
    workspace.dataset.layout = layout;
    if (segmented) {
      // The physical hinge fixes both widths. Never store them as user choices.
      sizes = {};
      return;
    }
    budget = width - chatMinimum - sides.length * separatorSize;
    applyPreferences(sides);
  }

  function applyPreferences(sides) {
    const minimum = sides.reduce((sum, name) => sum + limits[name].min, 0);
    const preferred = sides.map((name) => {
      const { min, max, fraction } = limits[name];
      const remembered = preference[name];
      return clamp(Number.isFinite(remembered) ? remembered : width * fraction, min, max);
    });
    const extra = preferred.reduce((sum, value, index) => sum + value - limits[sides[index]].min, 0);
    const share = extra ? Math.min(1, (budget - minimum) / extra) : 1;
    sizes = Object.fromEntries(sides.map((name, index) => {
      const { min } = limits[name];
      return [name, min + (preferred[index] - min) * share];
    }));
    paintSizes();
  }

  function rangeFor(name) {
    const occupied = Object.entries(sizes).reduce((sum, [side, value]) => side === name ? sum : sum + value, 0);
    const { min, max } = limits[name];
    return { min, max: clamp(budget - occupied, min, max) };
  }

  function resize(name, value) {
    const { min, max } = rangeFor(name);
    sizes[name] = clamp(value, min, max);
    paintSizes();
  }

  function remember(name, value) {
    // Persist only the side the user changed. The other may be temporarily
    // constrained by the window width or still following its default ratio.
    preference = { ...preference, [name]: value };
    try {
      if (Object.values(preference).some(Number.isFinite)) localStorage.setItem(storageKey, JSON.stringify(preference));
      else localStorage.removeItem(storageKey);
    } catch {}
  }

  function endDrag() {
    if (!drag) return;
    const { separator, pointer, moved } = drag;
    drag = null;
    delete workspace.dataset.resizing;
    if (separator.hasPointerCapture(pointer)) separator.releasePointerCapture(pointer);
    const name = separator.dataset.resizePanel;
    if (moved) remember(name, sizes[name]);
  }

  for (const separator of separators) {
    const name = separator.dataset.resizePanel;
    const direction = name === 'list' ? 1 : -1;
    separator.addEventListener('pointerdown', (event) => {
      if (drag || event.button !== 0 || !Object.hasOwn(sizes, name)) return;
      event.preventDefault();
      separator.focus({ preventScroll: true });
      separator.setPointerCapture(event.pointerId);
      drag = { separator, pointer: event.pointerId, x: event.clientX, width: sizes[name], moved: false };
      workspace.dataset.resizing = name;
    });
    separator.addEventListener('pointermove', (event) => {
      if (drag?.pointer !== event.pointerId || !Object.hasOwn(sizes, name)) return;
      const delta = direction * (event.clientX - drag.x);
      if (!delta && !drag.moved) return;
      drag.moved = true;
      resize(name, drag.width + delta);
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      separator.addEventListener(event, ({ pointerId }) => { if (drag?.pointer === pointerId) endDrag(); });
    }
    function reset() {
      if (drag || !Object.hasOwn(sizes, name)) return;
      remember(name, undefined);
      applyPreferences(Object.keys(sizes));
    }
    separator.addEventListener('dblclick', reset);
    separator.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        return reset();
      }
      if (!Object.hasOwn(sizes, name) || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const { min, max } = rangeFor(name);
      const step = direction * (event.shiftKey ? 48 : 12);
      const next = { Home: min, End: max, ArrowLeft: sizes[name] - step, ArrowRight: sizes[name] + step };
      resize(name, next[event.key]);
      remember(name, sizes[name]);
    });
  }
  for (const query of [single, touch, split]) query.addEventListener('change', refresh);
  refresh();
  new ResizeObserver(refresh).observe(workspace);
  return { refresh };
}
