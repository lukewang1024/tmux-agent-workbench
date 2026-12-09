import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export function subdirectionForm({ t, target, node, hosts, loadOptions, create, setPicker }) {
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
  const submit = make('button', 'primary', t('addSubdirection'));
  submit.type = 'submit';
  submit.disabled = true;
  let busy = false;

  function label(key, input) {
    const title = make('label', '', t(key));
    title.append(input);
    return title;
  }

  let host = node;
  const machine = make('button', 'picker-button');
  const update = () => { submit.disabled = !host || !name.value.trim() || busy || !fields.ready; };
  const fields = launchFields({ t, target: 'executor', load: loadOptions, update, setPicker });
  form.append(make('p', 'sheet-note', t(hosts ? 'subdirectionInDirection' : 'subdirectionTarget', target)));
  if (hosts) {
    form.append(label('machine', machine));
    setPicker(machine, t('machine'), hosts.map(({ id, name }) => ({ value: id, label: name })), node.id, () => {
      host = hosts.find(({ id }) => id === machine.value);
      fields.machine(host);
      update();
    });
    host = hosts.find(({ id }) => id === machine.value);
  }
  form.append(label('subdirectionName', name), label('subdirectionGoal', goal), fields.element, error, sheetActions(submit));
  fields.machine(host);
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    busy = submit.disabled = name.disabled = goal.disabled = machine.disabled = true;
    fields.element.disabled = true;
    error.hidden = true;
    submit.textContent = t('addingSubdirection');
    try {
      const profile = fields.profile();
      await create({ name: name.value.trim(), ...(goal.value.trim() && { message: goal.value.trim() }),
        ...(profile && { profile }) }, host);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      busy = name.disabled = goal.disabled = machine.disabled = fields.element.disabled = false;
      update();
      submit.textContent = t('addSubdirection');
    }
  });
  return form;
}
