function center(screen) {
  const { x, y, width, height } = screen.getBoundingClientRect();
  return { x: x + width / 2, y: y + height / 2 };
}

function touchPair(touches) {
  const first = touches[0];
  const second = touches[1];
  return {
    point: { x: (first.clientX + second.clientX) / 2, y: (first.clientY + second.clientY) / 2 },
    distance: Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY),
  };
}

export function mountTerminalZoom(screen, magnification, zoom, signal, scrollHistory = () => {}, observePan = () => {}, selection, viewing = () => false) {
  let pinch;
  let pan;
  let gestureScale;
  let movement;
  let movementFrame;
  signal.addEventListener('abort', () => cancelAnimationFrame(movementFrame), { once: true });
  const capture = { capture: true, passive: false, signal };
  const own = (event) => {
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
  };
  screen.addEventListener('touchstart', (event) => {
    selection?.start(event);
    observePan();
    if (event.touches.length === 2) {
      pinch = { ...touchPair(event.touches), scale: magnification() };
      pan = undefined;
      own(event);
    } else if (event.touches.length === 1) {
      const { clientX, clientY } = event.touches[0];
      pan = { x: clientX, y: clientY };
    }
  }, capture);
  screen.addEventListener('touchmove', (event) => {
    if (selection?.move(event)) { own(event); return; }
    if (pinch) {
      own(event);
      if (event.touches.length !== 2 || !pinch.distance) return;
      const { point, distance } = touchPair(event.touches);
      zoom(pinch.scale * distance / pinch.distance, point, pinch.point);
      pinch.point = point;
    } else if (pan && event.touches.length === 1) {
      const { clientX, clientY } = event.touches[0];
      const x = pan.x - clientX;
      const y = pan.y - clientY;
      if (!pan.moving && Math.hypot(x, y) < 5) return;
      own(event);
      if (!movement) movement = { x: 0, y: 0, clientX, clientY };
      movement.x += x;
      movement.y += y;
      movement.clientX = clientX;
      movement.clientY = clientY;
      if (!movementFrame) movementFrame = requestAnimationFrame(() => {
        movementFrame = undefined;
        const next = movement;
        movement = undefined;
        if (!next || signal.aborted) return;
        const fixed = magnification() > 1 || screen.hasAttribute('data-fixed-grid') || screen.hasAttribute('data-resize-pending');
        const top = screen.scrollTop;
        if (fixed) screen.scrollBy(next.x, next.y);
        if (Math.abs(next.y) > Math.abs(next.x) && (!fixed || screen.scrollTop === top)) {
          scrollHistory(next.y, next.clientX, next.clientY);
        }
        if (magnification() === 1 && screen.hasAttribute('data-fixed-grid')) observePan();
      });
      pan = { x: clientX, y: clientY, moving: true };
    }
  }, capture);
  const end = (event) => {
    if (selection?.end() || pinch || pan?.moving) own(event);
    if (!event.touches.length) pinch = pan = undefined;
  };
  screen.addEventListener('touchend', end, capture);
  screen.addEventListener('touchcancel', end, capture);
  screen.addEventListener('wheel', (event) => {
    if (event.ctrlKey || event.metaKey) {
      observePan();
      own(event);
      const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.04 : 0.002));
      zoom(magnification() * factor, { x: event.clientX, y: event.clientY });
      return;
    }
    if (viewing()) {
      observePan();
      const amount = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? screen.clientHeight : 1;
      const top = screen.scrollTop;
      const horizontal = event.deltaX || (event.shiftKey ? event.deltaY : 0);
      const vertical = event.shiftKey ? 0 : event.deltaY;
      if (magnification() > 1 || screen.hasAttribute('data-fixed-grid') || screen.hasAttribute('data-resize-pending')) {
        screen.scrollBy(horizontal * amount, vertical * amount);
      }
      if (screen.scrollTop === top && vertical) scrollHistory(vertical * amount, event.clientX, event.clientY);
      own(event);
      return;
    }
    if (magnification() === 1) {
      observePan();
      requestAnimationFrame(() => { if (!signal.aborted) observePan(); });
      return;
    }
    observePan();
    const amount = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? screen.clientHeight : 1;
    const top = screen.scrollTop;
    const left = screen.scrollLeft;
    screen.scrollBy((event.deltaX || (event.shiftKey ? event.deltaY : 0)) * amount,
      event.shiftKey ? 0 : event.deltaY * amount);
    if (left !== screen.scrollLeft || top !== screen.scrollTop) own(event);
  }, capture);
  screen.addEventListener('keydown', (event) => {
    if ((!event.ctrlKey && !event.metaKey) || event.altKey || !['+', '=', '-', '0'].includes(event.key)) return;
    observePan();
    own(event);
    zoom(event.key === '0' ? 1 : magnification() * (event.key === '-' ? 1 / 1.2 : 1.2), center(screen));
  }, capture);
  // Safari also delivers trackpad pinches as gesture events.
  screen.addEventListener('gesturestart', (event) => {
    own(event);
    gestureScale = pinch ? undefined : magnification();
  }, capture);
  screen.addEventListener('gesturechange', (event) => {
    own(event);
    if (gestureScale && !pinch) zoom(gestureScale * event.scale, { x: event.clientX, y: event.clientY });
  }, capture);
  screen.addEventListener('gestureend', (event) => {
    own(event);
    gestureScale = undefined;
  }, capture);
}
