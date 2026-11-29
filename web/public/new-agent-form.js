import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const canCreateSession = (node) => node?.agentSessionCreation
  && (node.sidebar?.directionLaunch || node.sidebar?.launchTool || !node.snapshotAvailable);

const canCreateDirection = (node) => node?.agentSessionCreation
  && (node.directionSubdirectionCreation || node.sidebar?.directionLaunch);

export function canLaunchAgent(node) {
  return node.state === 'online' && Boolean(canCreateSession(node) || canCreateDirection(node)
    || (node.directionSubdirectionCreation && node.sessions?.some(({ pane }) => pane?.direction))
    || ((node.sidebar?.directionLaunch || node.sidebar?.launchTool) && node.sessions?.some(({ pane }) => pane)));
}

export function newAgentForm({ t, machines, preferred, active, setPicker, toolName, launch, addSubdirection }) {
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
  const addsSubdirection = () => mode.value === 'add-subdirection';

  function update() {
    const node = selectedNode();
    const tool = node?.sidebar?.launchTool;
    const creating = createsSession();
    const adding = addsSubdirection();
    sessionLabel.hidden = creating;
    nameLabel.hidden = !creating;
    name.required = creating;
    submit.textContent = t(adding ? 'addSubdirection'
      : node?.directionSubdirectionCreation && mode.value === 'direction' ? 'newDirection' : 'newAgent');
    summary.textContent = !node ? t('noOnlineMachines')
      : mode.value === 'direction' ? t('directionLaunchHint')
      : mode.value === 'subagent' ? t('subagentLaunchHint')
      : adding ? (session.value ? '' : t('chooseManagedDirection'))
      : tool ? t('launchUsing', { tool: toolName(tool) })
      : canCreateSession(node) ? '' : t('noAgentLauncher');
    if (!creating && !adding && !session.value && (tool || node?.sidebar?.directionLaunch)) summary.textContent = t('noSessions');
    submit.disabled = creating ? !name.value.trim() : !mode.value || !session.value;
  }

  function locations(preferredSession) {
    const node = selectedNode();
    const adding = addsSubdirection();
    const options = (node?.sessions || []).filter(({ pane }) => pane && (!adding || pane.direction))
      .map(({ id, title }) => ({ value: id, label: title }));
    const initial = machine.value === active?.node ? active.pane?.session : undefined;
    setPicker(session, t('tmuxSession'), options, preferredSession || initial, update, { selectFirst: !adding });
    update();
  }

  function modes() {
    const node = selectedNode();
    const roles = node?.sidebar?.directionLaunch
      ? [['direction', 'newDirection']]
      : [['agent', 'newAgent'], ['session', 'newTmuxSession'], ['direction', 'newDirection']];
    if (node?.directionSubdirectionCreation) roles.push(['add-subdirection', 'addSubdirection']);
    else if (node?.sidebar?.directionLaunch) roles.unshift(['subagent', 'newSubagent']);
    const options = roles.filter(([role]) => {
      if (role === 'add-subdirection') return node?.directionSubdirectionCreation;
      if (role === 'direction') return canCreateDirection(node);
      if (role === 'agent' || role === 'subagent') {
        return node?.sessions?.some(({ pane }) => pane) && (node.sidebar?.directionLaunch || node.sidebar?.launchTool);
      }
      return canCreateSession(node);
    }).map(([value, key]) => ({ value, label: t(key) }));
    setPicker(mode, t('createType'), options, mode.value, () => {
      locations(session.value);
      if (createsSession()) name.focus();
    });
    locations();
  }

  setPicker(machine, t('machine'), online.map(({ id, name }) => ({ value: id, label: name })), initialMachine, modes);
  modes();
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const node = selectedNode();
    const target = node?.sessions?.find(({ id }) => id === session.value);
    if (submit.disabled || !node || (!createsSession() && !target?.pane)) return;
    if (addsSubdirection()) {
      addSubdirection(node, target);
      return;
    }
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
