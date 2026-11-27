import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const canCreateSession = (node) => node?.agentSessionCreation
  && (node.sidebar?.directionLaunch || node.sidebar?.launchTool || !node.snapshotAvailable);

export function canLaunchAgent(node) {
  return node.state === 'online' && Boolean(canCreateSession(node)
    || ((node.sidebar?.directionLaunch || node.sidebar?.launchTool) && node.sessions?.some(({ pane }) => pane)));
}

export function newAgentForm({ t, machines, preferred, active, setPicker, toolName, launch }) {
  const online = machines.filter(({ state }) => state === 'online');
  const eligible = online.find(canLaunchAgent);
  const initialMachine = online.some(({ id }) => id === preferred) ? preferred : eligible?.id;
  const form = make('form', 'workspace-form');
  const machine = make('button', 'picker-button');
  const mode = make('button', 'picker-button');
  const session = make('button', 'picker-button');
  const name = make('input');
  name.autocomplete = 'off';
  name.spellcheck = false;
  name.maxLength = 128;
  const summary = make('p', 'sheet-note');
  summary.setAttribute('role', 'status');
  const submit = make('button', 'primary', t('newAgent'));
  submit.type = 'submit';

  const nameLabel = label('sessionName', name);
  const sessionLabel = label('tmuxSession', session);
  form.append(label('machine', machine), label('createType', mode), sessionLabel, nameLabel, summary, submit);

  function label(key, field) {
    const element = make('label', '', t(key));
    element.append(field);
    return element;
  }

  function selectedNode() { return online.find(({ id }) => id === machine.value); }
  const createsSession = () => mode.value === 'direction' || mode.value === 'session';

  function update() {
    const node = selectedNode();
    const tool = node?.sidebar?.launchTool;
    const creating = createsSession();
    sessionLabel.hidden = creating;
    nameLabel.hidden = !creating;
    name.required = creating;
    summary.textContent = !node ? t('noOnlineMachines')
      : mode.value === 'direction' ? t('directionLaunchHint')
      : mode.value === 'subagent' ? t('subagentLaunchHint')
      : tool ? t('launchUsing', { tool: toolName(tool) })
      : canCreateSession(node) ? '' : t('noAgentLauncher');
    if (!creating && !session.value && (tool || node?.sidebar?.directionLaunch)) summary.textContent = t('noSessions');
    submit.disabled = creating ? !name.value.trim() : !mode.value || !session.value;
  }

  function locations() {
    const node = selectedNode();
    const locations = (node?.sessions || []).filter(({ pane }) => pane)
      .map(({ id, title }) => ({ value: id, label: title }));
    const roles = node?.sidebar?.directionLaunch ? [['subagent', 'newSubagent'], ['direction', 'newDirection']]
      : [['agent', 'newAgent'], ['session', 'newTmuxSession']];
    const options = roles.filter(([role]) => role === 'agent' || role === 'subagent'
      ? locations.length && (node?.sidebar?.directionLaunch || node?.sidebar?.launchTool)
      : canCreateSession(node)).map(([value, key]) => ({ value, label: t(key) }));
    setPicker(mode, t('createType'), options, mode.value, () => {
      update();
      if (createsSession()) name.focus();
    });
    const initialSession = machine.value === active?.node ? active.pane?.session : undefined;
    setPicker(session, t('tmuxSession'), locations, initialSession, update);
    update();
  }

  setPicker(machine, t('machine'), online.map(({ id, name }) => ({ value: id, label: name })), initialMachine, locations);
  locations();
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const node = selectedNode();
    const target = node?.sessions?.find(({ id }) => id === session.value);
    if (submit.disabled || !node || (!createsSession() && !target?.pane)) return;
    const destination = createsSession() ? { newSession: name.value.trim() }
      : { session: target.id, pane: target.pane.key };
    if (mode.value === 'direction' || mode.value === 'subagent') destination.role = mode.value;
    machine.disabled = mode.disabled = session.disabled = name.disabled = submit.disabled = true;
    try {
      await launch(node, destination);
    } catch (error) {
      update();
      summary.textContent = error.message;
    } finally {
      machine.disabled = mode.disabled = session.disabled = name.disabled = false;
    }
  });
  return form;
}
