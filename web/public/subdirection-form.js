import { executorAction } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export function subdirectionForm({ t, target, node, loadOptions, create, setPicker, edit }) {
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

  const update = () => { submit.disabled = !name.value.trim() || busy || !fields.ready; };
  const fields = launchFields({ t, target: 'executor', load: loadOptions, update, setPicker, edit });
  form.append(make('p', 'sheet-note', t('subdirectionTarget', target)),
    label('subdirectionName', name), label('subdirectionGoal', goal), fields.element, error, submit);
  fields.machine(node);
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    busy = submit.disabled = name.disabled = goal.disabled = true;
    fields.element.disabled = true;
    error.hidden = true;
    submit.textContent = executorAction(t, 'addingAgentRole');
    try {
      const profile = fields.profile();
      await create({ name: name.value.trim(), ...(goal.value.trim() && { message: goal.value.trim() }),
        ...(profile && { profile }) });
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      busy = name.disabled = goal.disabled = fields.element.disabled = false;
      update();
      submit.textContent = executorAction(t);
    }
  });
  return form;
}
