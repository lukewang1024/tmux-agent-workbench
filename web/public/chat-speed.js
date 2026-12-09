import { shortcuts } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';

const holdTime = 500;
const dragTolerance = 12;

export function bindChatSpeed(control, change) {
  let press;
  let context;
  const cancel = () => { press = undefined; };
  const action = (alternate) => alternate && control.hasAttribute('data-ultrafast') ? 'ultrafast' : 'toggle';

  control.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || control.disabled) return;
    press = { id: event.pointerId, x: event.clientX, y: event.clientY, started: event.timeStamp };
  });
  const moved = (event) => Math.hypot(event.clientX - press.x, event.clientY - press.y) > dragTolerance;
  control.addEventListener('pointermove', (event) => {
    if (press?.id === event.pointerId && moved(event)) cancel();
  });
  for (const type of ['pointercancel', 'pointerleave', 'lostpointercapture']) {
    control.addEventListener(type, (event) => {
      if (press?.id === event.pointerId) cancel();
    });
  }
  control.addEventListener('pointerup', (event) => {
    if (press?.id !== event.pointerId) return;
    const held = event.timeStamp - press.started >= holdTime;
    const releasedOnControl = control.contains(document.elementFromPoint(event.clientX, event.clientY));
    const inside = releasedOnControl && !moved(event);
    cancel();
    if (inside && !control.disabled) change(action(held));
  });
  control.addEventListener('contextmenu', (event) => event.preventDefault());
  control.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!event.repeat && !control.disabled) change(action(shortcuts.ultrafast.matches(event)));
  });
  control.addEventListener('click', (event) => {
    // Pointer gestures and keyboard presses are handled above. Retain
    // synthesized activation from assistive technology.
    if (event.detail === 0 && !control.disabled) change('toggle');
  });
  return (key) => {
    if (context !== key || control.disabled || control.hidden) cancel();
    context = key;
  };
}
