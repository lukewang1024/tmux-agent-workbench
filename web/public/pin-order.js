export function placePin(pins, { source, target, before }) {
  if (source === target) return pins;
  const from = pins.findIndex((pin) => pin.pinOrderKey === source);
  const to = pins.findIndex((pin) => pin.pinOrderKey === target);
  if (from < 0 || to < 0) return pins;
  const ordered = pins.slice();
  const [pin] = ordered.splice(from, 1);
  ordered.splice(to - Number(from < to) + Number(!before), 0, pin);
  return ordered;
}

export function mountPinOrder(root, { onMove, onCancel }) {
  let drag;

  function pointAt(x, y) {
    const target = document.elementFromPoint(x, y)?.closest('[data-pin-key]');
    if (!target || target === drag.row || !drag.rack.contains(target)) return null;
    const { top, height } = target.getBoundingClientRect();
    return { target, before: y < top + height / 2 };
  }

  function mark(point) {
    if (drag.point) delete drag.point.target.dataset.pinDrop;
    drag.point = point;
    if (point) point.target.dataset.pinDrop = point.before ? 'before' : 'after';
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
    drag = { pointer: event.pointerId, row, rack, x: event.clientX, y: event.clientY };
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
    const items = [...rack.querySelectorAll('[data-pin-key]')];
    const before = event.key === 'ArrowUp';
    const target = items[items.indexOf(row) + (before ? -1 : 1)];
    event.preventDefault();
    if (target) onMove(row, target, before);
  });
  return { get active() { return Boolean(drag); } };
}
