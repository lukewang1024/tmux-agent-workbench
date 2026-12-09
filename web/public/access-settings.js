import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function accessLabel(t, role) { return t('accessRole_' + role); }

export function accessForm({ t, machines, setPicker, grant = { role: 'owner' }, save, submitLabel }) {
  const form = make('form', 'pane-form workspace-form');
  const picker = make('button', 'picker-button');
  const role = make('label', '', t('accessRole'));
  role.append(picker);
  const details = make('p', 'sheet-note');
  const nodes = make('fieldset', 'access-machines');
  nodes.append(make('legend', '', t('accessMachines')));
  const selectors = [];
  for (const machine of machines.filter(({ state }) => state !== 'pending')) {
    const item = make('label');
    const check = make('input');
    check.type = 'checkbox';
    check.value = machine.id;
    check.checked = grant.nodes?.includes(machine.id) ?? false;
    selectors.push(check);
    item.append(check, document.createTextNode(machine.name));
    nodes.append(item);
  }
  const submit = make('button', 'primary', submitLabel);
  submit.type = 'submit';
  const alert = make('p', 'message-error');
  alert.setAttribute('role', 'status');

  const paint = () => {
    nodes.hidden = picker.value === 'owner';
    details.textContent = t('accessDetail_' + picker.value);
    submit.disabled = !nodes.hidden && !selectors.some(({ checked }) => checked);
  };
  setPicker(picker, t('accessRole'), ['owner', 'operator', 'viewer'].map((role) =>
    ({ value: role, label: accessLabel(t, role) })), grant.role, paint);
  nodes.addEventListener('change', paint);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const role = picker.value;
    const nodes = selectors.filter(({ checked }) => checked).map(({ value }) => value);
    for (const control of form.elements) control.disabled = true;
    alert.textContent = '';
    try {
      await save(role === 'owner' ? { role } : { role, nodes });
    } catch (error) { alert.textContent = error.message; }
    finally {
      for (const control of form.elements) control.disabled = false;
      paint();
    }
  });
  form.append(role, details, nodes, alert, sheetActions(submit));
  paint();
  return form;
}
