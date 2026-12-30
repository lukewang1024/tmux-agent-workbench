import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export function subdirectionForm({ t, direction, hosts, preferred, legacyHost, loadOptions, create, setPicker }) {
  const form = make('form', 'workspace-form');
  const goal = make('textarea');
  goal.name = 'subdirection-goal';
  goal.rows = 3;
  goal.maxLength = 16_384;
  goal.required = goal.autofocus = true;
  const title = () => Array.from(goal.value.trim().split(/\r?\n/)[0]
    .replace(/[;\p{Cc}]|#[{\[]/gu, ' ').replace(/^[\s-]+/, '').replace(/\s+/g, ' '))
    .slice(0, 64).join('').trim() || t('addSubdirection');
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
  const goalField = label('subdirectionGoal', goal);
  const legacy = () => Boolean(legacyHost && host?.id === legacyHost);
  const update = () => {
    goal.disabled = busy || legacy();
    goalField.hidden = legacy();
    submit.disabled = !host || busy || (!legacy() && (!goal.value.trim() || !fields.ready));
  };
  const fields = launchFields({ t, target: 'executor', load: loadOptions, update, setPicker });
  function selectHost() {
    host = hosts.find(({ id }) => id === machine.value);
    fields.machine(legacy() ? null : host);
    update();
  }
  setPicker(machine, t('subdirectionExecutionMachine'), hosts.map(({ id, name }) => ({ value: id, label: name })),
    preferred, selectHost);
  form.append(make('p', 'sheet-note', t('executorTargetDirection') + ' · ' + direction),
    label('subdirectionExecutionMachine', machine), goalField, fields.element, error, sheetActions(submit));
  selectHost();
  goal.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    busy = submit.disabled = goal.disabled = machine.disabled = true;
    fields.element.disabled = true;
    error.hidden = true;
    submit.textContent = t('addingSubdirection');
    try {
      const profile = fields.profile();
      const dispatchTier = fields.dispatchTier();
      await create(legacy() ? null : { name: title(),
        ...(goal.value.trim() && { message: goal.value.trim() }),
        ...(profile && { profile }), ...(dispatchTier && { dispatchTier }) }, host);
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      busy = machine.disabled = fields.element.disabled = false;
      update();
      submit.textContent = t('addSubdirection');
    }
  });
  return form;
}
