export function sessionPinKey({ id, pane }) {
  const server = pane?.key?.match(/^(\d+\.\d+)\.\d+\.\d+$/)?.[1];
  if (server && /^\$\d+$/.test(id)) return 'session/' + server + '/' + id;
}

export function placePin(pins, { source, target, before }, key = (pin) => pin.pinOrderKey) {
  if (source === target) return pins;
  const from = pins.findIndex((pin) => key(pin) === source);
  const to = pins.findIndex((pin) => key(pin) === target);
  if (from < 0 || to < 0) return pins;
  const ordered = pins.slice();
  const [pin] = ordered.splice(from, 1);
  ordered.splice(to - Number(from < to) + Number(!before), 0, pin);
  return ordered;
}

const holdMs = 300;
const touchSlop = 8;
const mouseSlop = 6;
const edgeSize = 32;
const previewInset = 16;

function sameNodeRows(row, rack) {
  return [...rack.querySelectorAll('[data-pin-key]')].filter((item) => item.dataset.pinNode === row.dataset.pinNode);
}

function pinParts(row) {
  const parts = [row];
  for (let member = row.nextElementSibling; member?.dataset.pinMember === row.dataset.pinKey; member = member.nextElementSibling) {
    parts.push(member);
  }
  return parts;
}

export function mountPinOrder(root, { onMove, onCancel, onMenu }) {
  let drag;
  let suppressClick = false;

  function pointAt(hit, y) {
    if (hit?.closest('.pinned-records') !== drag.rack) return null;
    const part = hit.closest('[data-pin-key], [data-pin-member]');
    const index = drag.items.findIndex(({ parts }) => parts.includes(part));
    if (index < 0) return null;
    const { row, parts } = drag.items[index];
    if (row === drag.row) return null;
    const { top, height } = row.getBoundingClientRect();
    const before = part === row && y < top + height / 2;
    if (drag.items[index + (before ? -1 : 1)]?.row === drag.row) return null;
    return { row, line: before ? row : parts.at(-1), before };
  }

  function mark(point) {
    if (drag.point?.line === point?.line && drag.point?.before === point?.before) return;
    if (drag.point) delete drag.point.line.dataset.pinDrop;
    drag.point = point;
    if (point) point.line.dataset.pinDrop = point.before ? 'before' : 'after';
  }

  function positionPreview() {
    const { x, y, width, preview, offsetX, offsetY } = drag;
    const left = Math.max(0, Math.min(x - offsetX, document.documentElement.clientWidth - width));
    preview.style.transform = `translate3d(${left}px, ${y - offsetY}px, 0)`;
  }

  function draw(now) {
    drag.frame = null;
    const { x, y, rack, list, heading, marker } = drag;
    const elapsed = Math.min(32, drag.lastFrame ? now - drag.lastFrame : 16);
    drag.lastFrame = now;
    positionPreview();
    const bounds = rack.getBoundingClientRect();
    const listBounds = list?.getBoundingClientRect();
    const top = Math.max(bounds.top, listBounds?.top ?? 0, heading?.getBoundingClientRect().bottom ?? 0, 0);
    const bottom = Math.min(bounds.bottom, listBounds?.bottom ?? window.innerHeight, window.innerHeight);
    let hit = document.elementFromPoint(x, y);
    if (drag.moved && hit?.closest('.pinned-records') === rack) {
      const fromTop = Math.max(0, y - top);
      const depth = Math.max(0, edgeSize - (bottom - y)) - Math.max(0, edgeSize - fromTop);
      if (depth) {
        const previous = rack.scrollTop;
        rack.scrollTop += Math.sign(depth) * Math.max(1, Math.abs(depth) * elapsed / 48);
        if (rack.scrollTop !== previous) {
          hit = document.elementFromPoint(x, y);
          scheduleDraw();
        }
      }
    }
    const point = pointAt(hit, y);
    mark(point);
    marker.hidden = !point;
    if (point) {
      const line = point.line.getBoundingClientRect();
      const left = bounds.left + rack.clientLeft + 4;
      const at = point.before ? line.top : line.bottom - 3;
      marker.style.width = Math.max(0, rack.clientWidth - 8) + 'px';
      marker.style.transform = `translate3d(${left}px, ${Math.max(top, Math.min(at, bottom - 3))}px, 0)`;
    }
  }

  function scheduleDraw() {
    if (drag?.preview && drag.frame == null) drag.frame = requestAnimationFrame(draw);
  }

  function stop(drop, position, { repaint = true } = {}) {
    if (!drag) return;
    const { grip, row, hold, preview, marker, parts, frame } = drag;
    const point = drop && preview && pointAt(document.elementFromPoint(position.clientX, position.clientY), position.clientY);
    clearTimeout(hold);
    delete grip.dataset.pinPressing;
    if (preview) {
      cancelAnimationFrame(frame);
      mark(null);
      for (const part of parts) delete part.dataset.pinDragging;
      preview.remove();
      marker.remove();
    }
    drag = null;
    if (point) onMove(row, point.row, point.before);
    else if (preview && repaint) onCancel();
  }

  function begin(grip, { clientX, clientY }) {
    const row = grip?.closest('[data-pin-key]');
    const rack = row?.closest('.pinned-records');
    if (drag || !rack) return false;
    grip.dataset.pinPressing = '';
    drag = { grip, row, rack, startX: clientX, startY: clientY, x: clientX, y: clientY };
    return true;
  }

  function lift() {
    const { grip, row, rack, startX, startY } = drag;
    if (!root.contains(row) || !row.getClientRects().length) { stop(false); return; }
    const { left, top, width: rowWidth, height } = row.getBoundingClientRect();
    // Leave part of the insertion line visible when the preview covers the gap.
    const width = Math.max(1, rowWidth - 2 * previewInset);
    const preview = row.cloneNode(true);
    for (const name of ['pinKey', 'pinNode', 'task']) delete preview.dataset[name];
    preview.classList.add('pin-drag-preview');
    preview.inert = true;
    preview.setAttribute('aria-hidden', 'true');
    preview.style.width = width + 'px';
    preview.style.height = height + 'px';
    preview.style.setProperty('--team-count-width', getComputedStyle(row).getPropertyValue('--team-count-width'));
    const marker = document.createElement('div');
    marker.className = 'pin-drop-line';
    marker.hidden = true;
    marker.setAttribute('aria-hidden', 'true');
    delete grip.dataset.pinPressing;
    const parts = pinParts(row);
    for (const part of parts) part.dataset.pinDragging = '';
    const items = sameNodeRows(row, rack).map((item) => ({ row: item, parts: pinParts(item) }));
    Object.assign(drag, { preview, marker, parts, items, width, list: rack.closest('.list-content'),
      heading: rack.querySelector(':scope > .subheading'),
      offsetX: startX - left - (rowWidth - width) / 2, offsetY: startY - top });
    positionPreview();
    document.body.append(preview, marker);
    suppressClick = true;
    scheduleDraw();
  }

  function displacement({ clientX, clientY }) {
    return Math.hypot(clientX - drag.startX, clientY - drag.startY);
  }

  function move({ clientX, clientY }) {
    if (drag.preview && (drag.x !== clientX || drag.y !== clientY)) drag.moved = true;
    drag.x = clientX;
    drag.y = clientY;
    scheduleDraw();
  }

  root.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch' || event.button !== 0 || !event.isPrimary) return;
    const grip = event.target.closest('.pin-grip');
    if (!begin(grip, event)) return;
    drag.pointer = event.pointerId;
    grip.setPointerCapture(event.pointerId);
  });
  root.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    if (!drag.preview && displacement(event) >= mouseSlop) lift();
    if (drag) move(event);
  });
  root.addEventListener('pointerup', (event) => {
    if (drag?.pointer === event.pointerId) stop(true, event);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    root.addEventListener(type, (event) => { if (drag?.pointer === event.pointerId) stop(false); });
  }

  function touchMove(event) {
    if (drag?.grip !== event.currentTarget) return;
    const contact = Array.from(event.changedTouches).find(({ identifier }) => identifier === drag.touch);
    if (!contact) return;
    if (!event.cancelable || (!drag.preview && displacement(contact) >= touchSlop)) {
      suppressClick = true;
      stop(false);
      return;
    }
    // Changing touch-action mid-gesture cannot take over a native scroll.
    // Claim touch movement only after the hold has lifted the row.
    if (drag.preview) event.preventDefault();
    move(contact);
  }

  root.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) return;
    const contact = event.changedTouches[0];
    if (!begin(event.target.closest('.pin-grip'), contact)) return;
    drag.touch = contact.identifier;
    drag.hold = setTimeout(lift, holdMs);
  }, { passive: true });
  document.addEventListener('touchstart', (event) => {
    if (drag?.touch !== undefined && event.touches.length > 1) {
      suppressClick = true;
      stop(false);
    }
  }, { capture: true, passive: true });
  for (const type of ['touchend', 'touchcancel']) {
    root.addEventListener(type, (event) => {
      if (drag?.touch === undefined) return;
      const contact = Array.from(event.changedTouches).find(({ identifier }) => identifier === drag.touch);
      if (!contact) return;
      if (drag.preview && event.cancelable) event.preventDefault();
      stop(type === 'touchend', contact);
    }, { passive: false });
  }
  root.addEventListener('contextmenu', (event) => {
    if (!event.target.closest('.pin-grip') || (event.button === 2 && drag?.touch === undefined && event.pointerType !== 'touch')) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  function adjacentMoves(grip) {
    const row = grip.closest('[data-pin-key]');
    const rack = row?.closest('.pinned-records');
    if (!rack) return [];
    const items = sameNodeRows(row, rack);
    return [true, false].flatMap((before) => {
      const target = items[items.indexOf(row) + (before ? -1 : 1)];
      if (!target) return [];
      return [{ before, move() { if (row.isConnected && target.isConnected) onMove(row, target, before); } }];
    });
  }

  document.addEventListener('pointerdown', () => { suppressClick = false; }, true);
  root.addEventListener('click', (event) => {
    if (drag?.preview || (suppressClick && event.detail)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const grip = event.target.closest('.pin-grip');
    if (grip) onMenu(grip, adjacentMoves(grip));
  }, true);
  root.addEventListener('keydown', (event) => {
    if (drag || !event.target.matches('.pin-grip') || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    adjacentMoves(event.target).find(({ before }) => before === (event.key === 'ArrowUp'))?.move();
  });
  document.addEventListener('keydown', (event) => {
    if (!drag || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    suppressClick = true;
    stop(false);
  }, true);
  root.addEventListener('scroll', scheduleDraw, true);
  window.addEventListener('resize', scheduleDraw);
  window.addEventListener('blur', () => stop(false));
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(false); });

  return {
    get active() { return Boolean(drag?.preview); },
    cancel() { stop(false, null, { repaint: false }); },
    bindGrip(grip) { grip.addEventListener('touchmove', touchMove, { passive: false }); },
  };
}
