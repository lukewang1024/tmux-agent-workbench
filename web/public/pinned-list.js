const preferenceKey = 'workbench.appearance.pinned-visible-rows';

function mountPinnedList(pinned, rowLimit, afterMeasure) {
  const list = pinned.parentElement;
  let frame = null;
  const divider = pinned.nextElementSibling;
  const key = 'workbench.appearance.pin-height.' + pinned.id;
  let preferred;
  let drag;
  let min, max;
  const clamp = (height) => Math.max(min, Math.min(max, height));
  function restore(value) {
    preferred = Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
    schedule();
  }
  function save(height) {
    preferred = height;
    try {
      if (height == null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(height));
    } catch {}
    schedule();
  }
  try { restore(localStorage.getItem(key)); } catch {}
  window.addEventListener('storage', (event) => {
    if ((event.key === key || event.key === null) && !drag) restore(event.newValue);
  });
  divider.addEventListener('pointerdown', (event) => {
    if (drag || event.button !== 0 || !event.isPrimary) return;
    divider.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, y: event.clientY, start: pinned.offsetHeight };
    divider.toggleAttribute('data-dragging', true);
  });
  divider.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    drag.height = clamp(drag.start + event.clientY - drag.y);
    schedule();
  });
  function finish(commit) {
    if (!drag) return;
    const { id, height } = drag;
    drag = null;
    divider.removeAttribute('data-dragging');
    if (divider.hasPointerCapture(id)) divider.releasePointerCapture(id);
    if (commit && height != null) save(height);
    else schedule();
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    divider.addEventListener(type, (event) => {
      if (drag?.id === event.pointerId) finish(type === 'pointerup');
    });
  }
  divider.addEventListener('dblclick', () => save());
  divider.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && drag) { finish(false); return; }
    if (drag || event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? 48 : 12;
    const height = clamp(preferred ?? pinned.offsetHeight);
    const values = { ArrowUp: height - step, ArrowDown: height + step, Home: min, End: max };
    if (event.key === 'Enter') save();
    else if (Object.hasOwn(values, event.key)) save(clamp(values[event.key]));
    else return;
    event.preventDefault();
  });

  // Keep native scroll chaining. At an edge the browser starts moving the
  // parent, even when the pointer hasn't left the pinned section.
  let inside = false;
  let handoffTop = null;
  function updateRail() {
    const active = inside || pinned.matches(':focus-visible');
    list.toggleAttribute('data-pin-scroll', active && handoffTop === null && pinned.tabIndex === 0);
  }
  pinned.addEventListener('pointerenter', () => {
    inside = true;
    handoffTop = null;
    updateRail();
  });
  // Touch panning cancels the pointer before the first scroll event.
  // Keep its rail through inertia until the next interaction.
  list.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch') return;
    inside = pinned.contains(event.target);
    handoffTop = null;
    updateRail();
  }, { capture: true });
  pinned.addEventListener('pointerleave', (event) => {
    if (event.pointerType === 'touch') return;
    inside = false;
    updateRail();
  });
  pinned.addEventListener('focus', () => {
    handoffTop = null;
    updateRail();
  });
  pinned.addEventListener('blur', updateRail);
  list.addEventListener('scroll', () => {
    if (!list.hasAttribute('data-pin-scroll')) return;
    const top = pinned.scrollTop;
    if (top > 1 && pinned.scrollHeight - pinned.clientHeight - top > 1) return;
    handoffTop = top;
    updateRail();
  });
  pinned.addEventListener('scroll', () => {
    // A workspace refresh replaces the rows and restores scrollTop. That
    // can emit another scroll event without any movement by the user.
    if (handoffTop === null || pinned.scrollTop === handoffTop) return;
    handoffTop = null;
    updateRail();
  });

  function measure() {
    frame = null;
    const viewport = pinned.getBoundingClientRect();
    const rows = pinned.querySelectorAll('.record-row');
    // Manual heights are a ceiling. Keep short lists compact and restore the
    // saved preference after a temporary keyboard or window size change.
    divider.hidden = !viewport.height || rows.length < 2 || !rows[0].offsetHeight;
    if (divider.hidden) finish(false);
    const grip = divider.offsetHeight;
    const room = list.clientHeight - grip;
    const reserve = Math.min(112, Math.round(room / 2));
    max = Math.min(pinned.scrollHeight, room - reserve);
    min = Math.min(max, (rows[0]?.offsetHeight || 0) + (pinned.querySelector('.subheading')?.offsetHeight || 0));
    const height = drag?.height ?? preferred;
    pinned.style.maxBlockSize = !divider.hidden && height != null ? clamp(height) + 'px' : '';
    let limit = rowLimit();
    // Keep ordinary agents visible and stop at a whole row when possible.
    if (height == null && pinned.querySelector('[data-pinned-for^="agents/"]') && list.querySelector('#agent-rows .record-row')) {
      const budget = list.clientHeight / 3;
      limit = Math.min(limit, rows.length);
      while (limit > 1 && rows[limit - 1].getBoundingClientRect().bottom - viewport.top + pinned.scrollTop > budget) limit--;
    }
    if (height == null && viewport.height && rows.length > limit) {
      // Include headings, group spacing and any expanded rows above the cutoff.
      const last = rows[limit - 1].getBoundingClientRect();
      pinned.style.setProperty('--pinned-row-limit', last.bottom - viewport.top + pinned.scrollTop + 'px');
    } else pinned.style.removeProperty('--pinned-row-limit');

    // Ordinary rows and their headings need to clear the actual sticky height.
    const actual = pinned.getBoundingClientRect().height;
    list.style.setProperty('--pin-edge', actual + 'px');
    list.style.setProperty('--pinned-list-height', actual + grip + 'px');
    if (!divider.hidden) {
      divider.setAttribute('aria-valuemin', Math.round(Math.min(min, actual)));
      divider.setAttribute('aria-valuemax', Math.round(Math.max(max, actual)));
      divider.setAttribute('aria-valuenow', Math.round(actual));
    }
    pinned.tabIndex = pinned.clientHeight && pinned.scrollHeight > pinned.clientHeight ? 0 : -1;
    if (pinned.tabIndex < 0) handoffTop = null;
    updateRail();
    afterMeasure?.(pinned);
  }

  function schedule() {
    if (frame === null) frame = requestAnimationFrame(measure);
  }

  const resize = new ResizeObserver(schedule);
  function observeGroups() {
    resize.disconnect();
    resize.observe(list);
    resize.observe(pinned);
    resize.observe(divider);
    for (const group of pinned.children) resize.observe(group);
    schedule();
  }
  new MutationObserver(observeGroups).observe(pinned, { childList: true });
  observeGroups();

  pinned.addEventListener('keydown', (event) => {
    if (event.target !== pinned || event.altKey || event.ctrlKey || event.metaKey
        || (event.key !== 'Home' && event.key !== 'End')) return;
    event.preventDefault();
    pinned.scrollTop = event.key === 'Home' ? 0 : pinned.scrollHeight;
  });
  return { schedule, reset: () => save() };
}

export function mountPinnedLists(input, lists, afterMeasure) {
  const fallback = Number(input.defaultValue);
  const min = Number(input.min);
  const max = Number(input.max);
  const clamp = (value) => Math.max(min, Math.min(max, value));
  function read(value) {
    if (!/^-?\d+$/.test(value?.trim() || '')) return fallback;
    const saved = Number(value);
    return Number.isSafeInteger(saved) ? clamp(saved) : fallback;
  }

  let limit = fallback;
  try { limit = read(localStorage.getItem(preferenceKey)); } catch {}
  input.value = limit;
  const updateLists = lists.map((pinned) => mountPinnedList(pinned, () => limit, afterMeasure));
  function apply(next) {
    limit = next;
    input.value = limit;
    for (const list of updateLists) list.schedule();
  }

  input.addEventListener('change', () => {
    const next = input.valueAsNumber;
    if (!Number.isSafeInteger(next)) {
      input.value = limit;
      return;
    }
    for (const list of updateLists) list.reset();
    apply(clamp(next));
    try { localStorage.setItem(preferenceKey, String(limit)); } catch {}
  });
  window.addEventListener('storage', ({ key, newValue, storageArea }) => {
    if ((key === preferenceKey || key === null) && storageArea === localStorage) apply(read(newValue));
  });
}
