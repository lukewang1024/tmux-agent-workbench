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
  if (!row.dataset.pinKey) return parts;
  for (let member = row.nextElementSibling; member?.dataset.pinMember === row.dataset.pinKey; member = member.nextElementSibling) {
    parts.push(member);
  }
  return parts;
}

export function mountPinOrder(root, { onMove, onCancel, onMenu, onFolder, onPin }) {
  let drag;
  let suppressClick = false;

  function pointAt(hit, y) {
    if (drag.row.dataset.folderSource && !drag.row.dataset.pinKey && onPin) {
      const rack = hit?.closest('.pinned-records');
      if (rack && root.contains(rack) && ['agents/all', 'agents/' + drag.row.dataset.pinNode].includes(rack.dataset.pinnedFor)) {
        const row = hit.closest('[data-pin-key]');
        if (row && row.dataset.pinNode !== drag.row.dataset.pinNode) return null;
        return { pin: true, row, line: row || rack, before: row && y < row.getBoundingClientRect().top + row.offsetHeight / 2 };
      }
    }
    const folder = drag.row.dataset.folderSource && hit?.closest('[data-agent-folder]');
    if (folder && root.contains(folder) && onFolder) {
      const machine = folder.closest('[data-folder-node]')?.dataset.folderNode;
      if (machine && machine !== drag.row.dataset.pinNode) return null;
      const row = hit.closest('[data-folder-source]');
      if (row) {
        if (row === drag.row || row.dataset.pinNode !== drag.row.dataset.pinNode) return null;
        return { folder, row, line: row, before: y < row.getBoundingClientRect().top + row.offsetHeight / 2 };
      }
      return folder === drag.rack ? null : { folder, line: folder };
    }
    if (!drag.row.dataset.pinKey || hit?.closest('.pinned-records') !== drag.rack) return null;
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
    if (point) point.line.dataset.pinDrop = !point.row ? 'folder' : point.before ? 'before' : 'after';
  }

  function positionPreview() {
    const { x, y, width, preview, offsetX, offsetY } = drag;
    const left = Math.max(0, Math.min(x - offsetX, document.documentElement.clientWidth - width));
    preview.style.transform = `translate3d(${left}px, ${y - offsetY}px, 0)`;
  }

  function draw(now) {
    drag.frame = null;
    const { x, y, rack, scroller, heading, marker } = drag;
    const elapsed = Math.min(32, drag.lastFrame ? now - drag.lastFrame : 16);
    drag.lastFrame = now;
    positionPreview();
    const viewport = scroller.getBoundingClientRect();
    const viewportTop = Math.max(viewport.top, 0);
    const viewportBottom = Math.min(viewport.bottom, window.innerHeight);
    let hit = document.elementFromPoint(x, y);
    if (drag.moved && hit?.closest('.pinned-records') && root.contains(hit)) {
      const title = heading?.getBoundingClientRect();
      const top = title?.top <= viewportTop + 1 ? Math.max(viewportTop, title.bottom) : viewportTop;
      const fromTop = Math.max(0, y - top);
      const depth = Math.max(0, edgeSize - (viewportBottom - y)) - Math.max(0, edgeSize - fromTop);
      if (depth) {
        const previous = scroller.scrollTop;
        scroller.scrollTop += Math.sign(depth) * Math.max(1, Math.abs(depth) * elapsed / 48);
        if (scroller.scrollTop !== previous) {
          hit = document.elementFromPoint(x, y);
          scheduleDraw();
        }
      }
    }
    if (drag.moved && drag.row.dataset.folderSource && root.contains(hit) && !hit.closest('.pinned-list')) {
      const bounds = root.getBoundingClientRect();
      const edge = Math.max(bounds.top, viewport.bottom);
      const depth = Math.max(0, edgeSize - (bounds.bottom - y)) - Math.max(0, edgeSize - (y - edge));
      const previous = root.scrollTop;
      if (depth) root.scrollTop += Math.sign(depth) * Math.max(1, Math.abs(depth) * elapsed / 48);
      if (root.scrollTop !== previous) {
        hit = document.elementFromPoint(x, y);
        scheduleDraw();
      }
    }
    const point = pointAt(hit, y);
    mark(point);
    marker.hidden = !point?.row;
    if (point?.row) {
      const line = point.line.getBoundingClientRect();
      const region = point.folder || point.line.closest('.pinned-records');
      const bounds = region.getBoundingClientRect();
      const top = Math.max(point.folder ? viewport.bottom : viewportTop, bounds.top,
        region.querySelector(':scope > .subheading')?.getBoundingClientRect().bottom ?? 0);
      const bottom = Math.min(point.folder ? root.getBoundingClientRect().bottom : viewportBottom, bounds.bottom);
      const left = bounds.left + region.clientLeft + 4;
      const at = point.before ? line.top : line.bottom - 3;
      marker.style.width = Math.max(0, region.clientWidth - 8) + 'px';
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
    if (point?.pin) onPin(row, point.row, point.before);
    else if (point?.folder) onFolder(row, point.folder.dataset.agentFolder, point.row, point.before);
    else if (point) onMove(row, point.row, point.before);
    else if (preview && repaint) onCancel();
  }

  function begin(grip, { clientX, clientY }) {
    const row = grip?.closest('[data-pin-key], [data-row-drag]');
    const rack = row?.closest('.pinned-records, [data-agent-folder]');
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
    Object.assign(drag, { preview, marker, parts, items, width,
      scroller: rack.closest('.pinned-list') || root.querySelector('.pinned-list') || rack,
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
    const grip = event.target.closest('.pin-grip, [data-row-drag]');
    if (!begin(grip, event)) return;
    drag.pointer = event.pointerId;
    // Keep ordinary clicks on the original button until a drag actually starts.
    event.target.setPointerCapture(event.pointerId);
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
    if (!begin(event.target.closest('.pin-grip, [data-row-drag]'), contact)) return;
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
    if (!event.target.closest('.pin-grip, [data-row-drag]') || (event.button === 2 && drag?.touch === undefined && event.pointerType !== 'touch')) return;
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
    const grip = event.target.closest('.pin-grip, [data-row-drag]');
    if (grip?.matches('.pin-grip')) onMenu(grip, adjacentMoves(grip));
  }, true);
  root.addEventListener('keydown', (event) => {
    if (drag || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const row = event.target.closest('[data-row-drag]');
    if (row && event.altKey && event.target.matches('.record-open')) {
      event.preventDefault();
      const before = event.key === 'ArrowUp';
      const folder = row.closest('[data-agent-folder]');
      if (folder) {
        const rows = [...folder.querySelectorAll('[data-row-drag]')].filter((peer) => peer.dataset.pinNode === row.dataset.pinNode);
        const peer = rows[rows.indexOf(row) + (before ? -1 : 1)];
        if (peer) onFolder(row, folder.dataset.agentFolder, peer, before);
      } else adjacentMoves(row).find((move) => move.before === before)?.move();
      return;
    }
    if (!event.target.matches('.pin-grip')) return;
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
    get active() { return Boolean(drag); },
    cancel() { stop(false, null, { repaint: false }); },
    bindGrip(grip) { grip.addEventListener('touchmove', touchMove, { passive: false }); },
  };
}
