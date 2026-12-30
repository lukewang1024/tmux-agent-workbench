import { LaunchRole } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

export const canCreateDirection = (node) => node?.agentSessionCreation && node.agentGoalCreation
  && (node.directionSubdirectionCreation || node.sidebar?.directionLaunch);

export function newAgentForm({ t, machines, preferred, setPicker, launch, loadOptions }) {
  const online = machines.filter((node) => node.state === 'online' && canCreateDirection(node));
  const form = make('form', 'workspace-form');
  const machine = make('button', 'picker-button');
  const goal = make('textarea');
  goal.name = 'agent-goal';
  goal.rows = 3;
  goal.maxLength = 16_384;
  goal.required = goal.autofocus = true;
  const title = (text) => {
    const first = text.split(/[\r\n]/, 1)[0].replace(/[.:;\p{Cc}\p{Zl}\p{Zp}]|#[{\[]/gu, ' ')
      .replace(/^[\s-]+/, '').replace(/\s+/g, ' ').trim();
    const base = Array.from(first).slice(0, 54).join('').trim() || t('newAgent');
    const safe = base.startsWith('__workbench_') ? t('newAgent') : base;
    return nodeSessions().has(safe) ? safe + '-' + crypto.randomUUID().slice(0, 8) : safe;
  };
  const nodeSessions = () => new Set(selectedNode()?.sessions?.map(({ title }) => title));
  const summary = make('p', 'sheet-note');
  summary.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('newAgent'));
  submit.type = 'submit';
  let busy = false;

  const fields = launchFields({ t, target: 'direction', load: loadOptions, update, setPicker });
  form.append(label('machine', machine), label('subdirectionGoal', goal),
    fields.element, summary, sheetActions(submit));

  function label(key, field) {
    const element = make('label', '', t(key));
    element.append(field);
    return element;
  }

  function selectedNode() { return online.find(({ id }) => id === machine.value); }

  function update() {
    submit.disabled = busy || !fields.ready || !selectedNode() || !goal.value.trim();
  }

  function locations() {
    fields.machine(selectedNode());
    update();
  }

  setPicker(machine, t('machine'), online.map(({ id, name }) => ({ value: id, label: name })), preferred, locations);
  locations();
  goal.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const node = selectedNode();
    const profile = fields.profile();
    const ownerDefaultsRevision = fields.ownerDefaultsRevision();
    const destination = { newSession: title(goal.value.trim()), goal: goal.value.trim(), role: LaunchRole.Direction, ...(profile && { profile }),
      ...(ownerDefaultsRevision !== undefined && { ownerDefaultsRevision }) };
    busy = machine.disabled = goal.disabled = fields.element.disabled = true;
    summary.textContent = '';
    update();
    try { await launch(node, destination); }
    catch (error) { summary.textContent = error.message; }
    finally {
      busy = machine.disabled = goal.disabled = fields.element.disabled = false;
      update();
    }
  });
  return form;
}
