import { glyph } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountWorkspaceDetail(panel, { back, close }) {
  const header = panel.querySelector('.detail-bar');
  const action = header.querySelector('#back');
  const taskHeading = header.querySelector('#task-view-heading');
  const taskView = panel.querySelector('#task-view');
  const welcome = panel.querySelector('#workspace-welcome');
  action.addEventListener('click', () => (action.dataset.mode === 'back' ? back : close)());
  return {
    show(selected, task = false) {
      panel.hidden = false;
      header.hidden = !selected;
      taskHeading.hidden = !task;
      taskView.hidden = !task || !selected;
      welcome.hidden = Boolean(selected);
    },
    navigation(label, mode) {
      if (action.dataset.mode !== mode) {
        action.dataset.mode = mode;
        action.replaceChildren(glyph(mode));
      }
      action.setAttribute('aria-label', label);
      action.dataset.tooltip = label;
    },
  };
}
