import { executorAction } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function subdirectionForm({ t, target, create, open }) {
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
    const notice = make('p', 'sheet-note', result.hookReview
      ? t('agentHookReview') : t('subdirectionCreated', { name: name.value.trim() }));
    notice.setAttribute('role', 'status');
    form.replaceChildren(notice, error);
    if (!result.pane) return;
    const action = make('button', 'primary', t(result.hookReview ? 'respondInTerminal' : 'openAgentNotice'));
    action.type = 'button';
    action.addEventListener('click', async () => {
      if (action.disabled) return;
      action.disabled = true;
      error.hidden = true;
      try { await open(result.pane); }
      catch (failure) { error.textContent = failure.message; error.hidden = false; }
      finally { action.disabled = false; }
    });
    form.append(action);
    if (form.getClientRects().length) action.focus({ preventScroll: true });
  });
  return form;
}
