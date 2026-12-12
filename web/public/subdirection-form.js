import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export function subdirectionForm({ t, direction, hosts, preferred, legacyHost, loadOptions, create, setPicker }) {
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

  let host;
  const machine = make('button', 'picker-button');
  const nameField = label('subdirectionName', name);
  const goalField = label('subdirectionGoal', goal);
  const legacy = () => Boolean(legacyHost && host?.id === legacyHost);
  const update = () => {
    const staged = fields.profile()?.show_model_status === true;
    goal.hidden = goal.disabled = busy || legacy() || staged;
    goalField.hidden = legacy() || staged;
    submit.disabled = !host || busy || (!legacy() && (!name.value.trim() || !fields.ready));
  };
  const fields = launchFields({ t, target: 'executor', load: loadOptions, update, setPicker });
  function selectHost() {
    host = hosts.find(({ id }) => id === machine.value);
    nameField.hidden = goalField.hidden = name.disabled = goal.disabled = legacy();
    fields.machine(legacy() ? null : host);
    update();
  }
  setPicker(machine, t('subdirectionExecutionMachine'), hosts.map(({ id, name }) => ({ value: id, label: name })),
    preferred, selectHost);
  form.append(make('p', 'sheet-note', t('executorTargetDirection') + ' · ' + direction),
    label('subdirectionExecutionMachine', machine), nameField, goalField, fields.element, error, sheetActions(submit));
  selectHost();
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
      await create(legacy() ? null : { name: name.value.trim(),
        ...(!profile?.show_model_status && goal.value.trim() && { message: goal.value.trim() }),
        ...(profile && { profile }) }, host);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      busy = machine.disabled = fields.element.disabled = false;
      name.disabled = goal.disabled = legacy();
      update();
      submit.textContent = t('addSubdirection');
    }
  });
  return form;
}
