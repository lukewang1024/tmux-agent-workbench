import { LaunchRole } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export const canCreateDirection = (node) => node?.agentSessionCreation
  && (node.directionSubdirectionCreation || node.sidebar?.directionLaunch);

export function newAgentForm({ t, machines, preferred, setPicker, launch, loadOptions }) {
  const online = machines.filter((node) => node.state === 'online' && canCreateDirection(node));
  const form = make('form', 'workspace-form');
  const machine = make('button', 'picker-button');
  const name = make('input');
  name.autocomplete = 'off';
  name.spellcheck = false;
  name.maxLength = 128;
  name.required = true;
  const summary = make('p', 'sheet-note');
  summary.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('newDirection'));
  submit.type = 'submit';
  let busy = false;

  const fields = launchFields({ t, target: 'direction', load: loadOptions, update, setPicker });
  form.append(label('machine', machine), label('directionName', name),
    fields.element, summary, sheetActions(submit));

  function label(key, field) {
    const element = make('label', '', t(key));
    element.append(field);
    return element;
  }

  function selectedNode() { return online.find(({ id }) => id === machine.value); }

  function update() {
    submit.disabled = busy || !fields.ready || !selectedNode() || !name.value.trim();
  }

  function locations() {
    fields.machine(selectedNode());
    update();
  }

  setPicker(machine, t('machine'), online.map(({ id, name }) => ({ value: id, label: name })), preferred, locations);
  locations();
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const node = selectedNode();
    const profile = fields.profile();
    const destination = { newSession: name.value.trim(), role: LaunchRole.Direction, ...(profile && { profile }) };
    busy = machine.disabled = name.disabled = fields.element.disabled = true;
    summary.textContent = '';
    update();
    try { await launch(node, destination); }
    catch (error) { summary.textContent = error.message; }
    finally {
      busy = machine.disabled = name.disabled = fields.element.disabled = false;
      update();
    }
  });
  return form;
}
