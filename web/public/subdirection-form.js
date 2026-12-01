import { executorAction } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { catalogConfirmationMs } from './workspace-changes.js?v=WORKBENCH_CACHE_VERSION';

export function subdirectionForm({ t, target, create, isOpen, refresh, resolve, open }) {
  const form = make('form', 'workspace-form');
  const name = make('input');
  name.name = 'subdirection-name';
  name.required = true;
  name.autofocus = true;
  name.autocomplete = 'off';
  name.maxLength = 128;
  const goal = make('textarea');
  goal.name = 'subdirection-goal';
  goal.rows = 3;
  goal.maxLength = 16_384;
  const error = make('p', 'message-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const submit = make('button', 'primary', executorAction(t));
  submit.type = 'submit';
  submit.disabled = true;
  let busy = false;

  function label(key, input) {
    const title = make('label', '', t(key));
    title.append(input);
    return title;
  }

  form.append(make('p', 'sheet-note', t('subdirectionTarget', target)),
    label('subdirectionName', name), label('subdirectionGoal', goal), error, submit);
  name.addEventListener('input', () => { submit.disabled = !name.value.trim() || busy; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !name.value.trim()) return;
    busy = submit.disabled = name.disabled = goal.disabled = true;
    error.hidden = true;
    submit.textContent = executorAction(t, 'addingAgentRole');
    let result;
    try {
      result = await create({ name: name.value.trim(), ...(goal.value.trim() && { message: goal.value.trim() }) });
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
      busy = submit.disabled = name.disabled = goal.disabled = false;
      submit.textContent = executorAction(t);
      return;
    }
    if (!isOpen()) return;
    const notice = make('p', 'sheet-note');
    notice.setAttribute('role', 'status');
    form.replaceChildren(notice);
    if (!result.pane?.key && !result.paneId) {
      notice.textContent = t('subdirectionReceiptMissing');
      return;
    }
    const action = make('button', 'primary');
    action.type = 'button';
    let ready = false;

    function offerAction(label) {
      action.textContent = t(label);
      action.disabled = false;
      if (document.activeElement === document.body) action.focus({ preventScroll: true });
    }

    async function waitForExecutor() {
      ready = false;
      action.disabled = true;
      action.textContent = t('openAgentNotice');
      notice.textContent = t('subdirectionStarting', { name: name.value.trim() });
      const deadline = performance.now() + catalogConfirmationMs;
      refresh();
      while (isOpen()) {
        const target = resolve(result);
        if (target) {
          const hookReview = target.member.agent.blockedReason === 'hook_review';
          notice.textContent = hookReview ? t('agentHookReview') : t('subdirectionReady', { name: name.value.trim() });
          offerAction(hookReview ? 'respondInTerminal' : 'openAgentNotice');
          ready = true;
          return;
        }
        if (performance.now() >= deadline) {
          notice.textContent = t('subdirectionStillStarting');
          offerAction('subdirectionCheckAgain');
          return;
        }
        await new Promise((done) => setTimeout(done, 250));
      }
    }

    action.addEventListener('click', () => {
      if (action.disabled) return;
      const target = ready && resolve(result);
      if (target) open(target);
      else waitForExecutor();
    });
    form.append(action);
    waitForExecutor();
  });
  return form;
}
