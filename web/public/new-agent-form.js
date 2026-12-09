import { LaunchRole } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export const canCreateDirection = (node) => node?.agentSessionCreation
  && (node.directionSubdirectionCreation || node.sidebar?.directionLaunch);

function managedSessions(node) {
  return (node?.sessions || []).filter(({ pane }) => pane?.direction && !pane.directionHostOwner);
}

export function canCreateExecutor(node) {
  return Boolean((node?.directionSubdirectionCreation || node?.sidebar?.directionLaunch) && managedSessions(node).length);
}

export function newAgentForm({ t, machines, preferred, active, setPicker, launch, addSubdirection, loadOptions, intent }) {
  const direction = intent === 'direction';
  const online = machines.filter((node) => node.state === 'online' && (direction ? canCreateDirection(node) : canCreateExecutor(node)));
  const form = make('form', 'workspace-form');
  const machine = make('button', 'picker-button');
  const session = make('button', 'picker-button');
  const name = make('input');
  name.autocomplete = 'off';
  name.spellcheck = false;
  name.maxLength = 128;
  name.required = direction;
  const summary = make('p', 'sheet-note');
  summary.setAttribute('role', 'status');
  const title = t(direction ? 'newDirection' : 'addSubdirection');
  const submit = make('button', 'primary', title);
  submit.type = 'submit';
  let busy = false;

  const fields = launchFields({ t, target: 'direction', load: loadOptions, update, setPicker });
  form.append(label('machine', machine), direction ? label('directionName', name) : label('executorTargetDirection', session),
    fields.element, summary, sheetActions(submit));

  function label(key, field) {
    const element = make('label', '', t(key));
    element.append(field);
    return element;
  }

  function selectedNode() { return online.find(({ id }) => id === machine.value); }

  function update() {
    submit.disabled = busy || !fields.ready || !selectedNode() || !(direction ? name.value.trim() : session.value);
  }

  function locations() {
    const node = selectedNode();
    fields.machine(direction ? node : null);
    if (!direction) {
      const preferredSession = active?.node === node?.id ? active.pane?.session : undefined;
      setPicker(session, t('executorTargetDirection'), managedSessions(node).map(({ id, title }) => ({ value: id, label: title })),
        preferredSession, update, { selectFirst: false, placeholder: t('chooseManagedDirection') });
    }
    update();
  }

  setPicker(machine, t('machine'), online.map(({ id, name }) => ({ value: id, label: name })), preferred, locations);
  locations();
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const node = selectedNode();
    const target = managedSessions(node).find(({ id }) => id === session.value);
    if (!direction && node.directionSubdirectionCreation) {
      addSubdirection(node, target);
      return;
    }
    const profile = fields.profile();
    const destination = direction ? { newSession: name.value.trim(), role: LaunchRole.Direction, ...(profile && { profile }) }
      : { session: target.id, pane: target.pane.key, role: LaunchRole.Executor };
    busy = machine.disabled = session.disabled = name.disabled = fields.element.disabled = true;
    summary.textContent = '';
    update();
    try { await launch(node, destination); }
    catch (error) { summary.textContent = error.message; }
    finally {
      busy = machine.disabled = session.disabled = name.disabled = fields.element.disabled = false;
      update();
    }
  });
  return form;
}
