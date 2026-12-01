import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function accessLabel(t, role) { return t('accessRole_' + role); }

export function accessForm({ t, machines, grant = { role: 'owner' }, save, submitLabel }) {
  const form = make('form', 'pane-form');
  const select = make('select');
  for (const role of ['owner', 'operator', 'viewer']) {
    const option = make('option', '', accessLabel(t, role));
    option.value = role;
    select.append(option);
  }
  select.value = grant.role;

  const role = make('label', '', t('accessRole'));
  role.append(select);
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
    nodes.hidden = select.value === 'owner';
    details.textContent = t('accessDetail_' + select.value);
    submit.disabled = !nodes.hidden && !selectors.some(({ checked }) => checked);
  };
  select.addEventListener('change', paint);
  nodes.addEventListener('change', paint);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const role = select.value;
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
  form.append(role, details, nodes, submit, alert);
  paint();
  return form;
}
