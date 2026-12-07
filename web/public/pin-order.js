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

export function mountPinOrder(root, { onMove, onCancel }) {
  let drag;

  function pointAt(x, y) {
    const hit = document.elementFromPoint(x, y)?.closest('[data-pin-key], [data-pin-member]');
    if (hit?.closest('.pinned-records') !== drag.rack) return null;
    const row = hit.dataset.pinMember
      ? drag.items.find((item) => item.dataset.pinKey === hit.dataset.pinMember) : hit;
    const index = drag.items.indexOf(row);
    if (index < 0) return null;
    const { top, height } = row.getBoundingClientRect();
    // Both sides of a shared gap use the following row's leading edge.
    const gap = index + Number(hit !== row || y >= top + height / 2);
    const next = drag.items[gap];
    if (next === drag.row || drag.items[gap - 1] === drag.row) return null;
    if (next) return { target: next, line: next, before: true };
    let line = row;
    while (line.nextElementSibling?.dataset.pinMember === row.dataset.pinKey) line = line.nextElementSibling;
    return { target: row, line, before: false };
  }

  function mark(point) {
    if (drag.point?.line === point?.line && drag.point?.before === point?.before) return;
    if (drag.point) delete drag.point.line.dataset.pinDrop;
    drag.point = point;
    if (point) point.line.dataset.pinDrop = point.before ? 'before' : 'after';
  }

  function stop(pointer, drop) {
    if (drag?.pointer !== pointer) return;
    const { row, point } = drag;
    mark(null);
    delete row.dataset.pinDragging;
    drag = null;
    if (drop && point) onMove(row, point.target, point.before);
    else onCancel();
  }

  root.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('.pin-grip');
    if (!grip || drag || event.button !== 0 || !event.isPrimary) return;
    const row = grip.closest('[data-pin-key]');
    const rack = row?.closest('.pinned-records');
    if (!rack) return;
    grip.setPointerCapture(event.pointerId);
    const items = [...rack.querySelectorAll('[data-pin-key]')]
      .filter((item) => item.dataset.pinNode === row.dataset.pinNode);
    drag = { pointer: event.pointerId, row, rack, items, x: event.clientX, y: event.clientY };
  });
  root.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    const { clientX, clientY } = event;
    if (!drag.moved && Math.hypot(clientX - drag.x, clientY - drag.y) < 5) return;
    drag.moved = true;
    drag.row.dataset.pinDragging = '';
    const { top, bottom, left, right } = drag.rack.getBoundingClientRect();
    if (clientX >= left && clientX <= right && clientY >= top && clientY <= bottom) {
      if (clientY - top < 18) drag.rack.scrollTop -= 10;
      else if (bottom - clientY < 18) drag.rack.scrollTop += 10;
    }
    mark(pointAt(clientX, clientY));
  });
  root.addEventListener('pointerup', (event) => stop(event.pointerId, true));
  root.addEventListener('pointercancel', (event) => stop(event.pointerId, false));
  root.addEventListener('lostpointercapture', (event) => stop(event.pointerId, false));
  root.addEventListener('keydown', (event) => {
    if (!event.target.matches('.pin-grip') || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const row = event.target.closest('[data-pin-key]');
    const rack = row.closest('.pinned-records');
    const items = [...rack.querySelectorAll('[data-pin-key]')]
      .filter((item) => item.dataset.pinNode === row.dataset.pinNode);
    const before = event.key === 'ArrowUp';
    const target = items[items.indexOf(row) + (before ? -1 : 1)];
    event.preventDefault();
    if (target) onMove(row, target, before);
  });
  return { get active() { return Boolean(drag); } };
}
