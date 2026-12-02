import { AgentRole, LaunchRole, agentRoleLabel, executorAction } from './agent-roles.js?v=WORKBENCH_CACHE_VERSION';
import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { launchFields } from './launch-fields.js?v=WORKBENCH_CACHE_VERSION';

const canCreateSession = (node) => node?.agentSessionCreation
  && (node.sidebar?.directionLaunch || node.sidebar?.launchTool || !node.snapshotAvailable);

export const canCreateDirection = (node) => node?.agentSessionCreation
  && (node.directionSubdirectionCreation || node.sidebar?.directionLaunch);

function managedSessions(node) {
  return (node?.sessions || []).filter(({ pane }) => pane?.direction);
}

export function canCreateExecutor(node) {
  return Boolean((node?.directionSubdirectionCreation || node?.sidebar?.directionLaunch) && managedSessions(node).length);
}

export function canCreateAgent(node) {
  return Boolean(node?.sidebar?.launchProfiles && (node.agentSessionCreation || node.sessions?.some(({ pane }) => pane)));
}

export function canLaunchAgent(node) {
  return node.state === 'online' && Boolean(canCreateSession(node) || canCreateDirection(node)
    || (node.directionSubdirectionCreation && node.sessions?.some(({ pane }) => pane?.direction))
    || ((node.sidebar?.directionLaunch || node.sidebar?.launchTool) && node.sessions?.some(({ pane }) => pane)));
}

export function newAgentForm({ t, machines, preferred, active, setPicker, toolName, launch, addSubdirection, loadOptions, intent }) {
  const agents = ['agent', 'quick-agent'].includes(intent);
  const online = machines.filter((node) => node.state === 'online' && (intent === 'direction' ? canCreateDirection(node)
    : intent === 'executor' ? canCreateExecutor(node) : agents ? canCreateAgent(node) : true));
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

  const fields = launchFields({ t, target: intent === 'direction' ? 'direction' : 'agent',
    quick: intent === 'quick-agent', load: loadOptions, update });
  const nameLabel = label('sessionName', name);
  const sessionLabel = label('tmuxSession', session);
  const modeLabel = label('createType', mode);
  modeLabel.hidden = Boolean(intent) && !agents;
  form.append(label('machine', machine), modeLabel, sessionLabel, nameLabel, fields.element, summary, submit);

  function label(key, field) {
    const element = make('label', '', t(key));
    element.append(field);
    return element;
  }

  function selectedNode() { return online.find(({ id }) => id === machine.value); }
  const createsSession = () => mode.value === LaunchRole.Direction || mode.value === 'session';
  const addsSubdirection = () => mode.value === 'add-subdirection';

  function update() {
    const node = selectedNode();
    const tool = node?.sidebar?.launchTool;
    fields.machine(intent === 'executor' ? null : node);
    const creating = createsSession();
    const adding = addsSubdirection();
    sessionLabel.hidden = creating;
    nameLabel.hidden = !creating;
    name.required = creating;
    submit.textContent = adding || mode.value === LaunchRole.Executor ? executorAction(t)
      : t(node?.directionSubdirectionCreation && mode.value === LaunchRole.Direction ? 'newDirection' : 'newAgent');
    summary.textContent = !node ? t('noOnlineMachines')
      : mode.value === LaunchRole.Direction ? t('directionLaunchHint', { role: agentRoleLabel(t, AgentRole.Owner) })
      : mode.value === LaunchRole.Executor ? executorAction(t, 'executorLaunchHint')
      : adding ? (session.value ? '' : t('chooseManagedDirection'))
      : agents ? '' : tool ? t('launchUsing', { tool: toolName(tool) })
      : canCreateSession(node) ? '' : t('noAgentLauncher');
    if (!creating && !adding && !session.value && (tool || node?.sidebar?.directionLaunch)) summary.textContent = t('noSessions');
    submit.disabled = !fields.ready || (creating ? !name.value.trim() : !mode.value || !session.value);
  }

  function locations(preferredSession) {
    const node = selectedNode();
    const adding = addsSubdirection();
    const options = (node?.sessions || []).filter(({ pane }) => pane && (!(adding || intent === 'executor') || pane.direction))
      .map(({ id, title }) => ({ value: id, label: title }));
    const initial = machine.value === active?.node ? active.pane?.session : undefined;
    setPicker(session, t('tmuxSession'), options, preferredSession || initial, update, { selectFirst: !adding });
    update();
  }

  function modes() {
    const node = selectedNode();
    const roles = agents ? [['agent', t('tmuxSession')], ['session', t('newTmuxSession')]]
      : node?.sidebar?.directionLaunch
      ? [[LaunchRole.Direction, t('newDirection')]]
      : [['agent', t('newAgent')], ['session', t('newTmuxSession')], [LaunchRole.Direction, t('newDirection')]];
    if (node?.directionSubdirectionCreation) roles.push(['add-subdirection', executorAction(t)]);
    else if (node?.sidebar?.directionLaunch) roles.unshift([LaunchRole.Executor, executorAction(t)]);
    const options = roles.filter(([role]) => {
      if (agents) return role === 'agent' ? node?.sessions?.some(({ pane }) => pane)
        : role === 'session' && node?.agentSessionCreation;
      if (intent === 'direction' && role !== LaunchRole.Direction) return false;
      if (intent === 'executor' && role !== LaunchRole.Executor && role !== 'add-subdirection') return false;
      if (role === 'add-subdirection') return node?.directionSubdirectionCreation;
      if (role === LaunchRole.Direction) return canCreateDirection(node);
      if (role === 'agent' || role === LaunchRole.Executor) {
        return node?.sessions?.some(({ pane }) => pane) && (node.sidebar?.directionLaunch || node.sidebar?.launchTool);
      }
      return canCreateSession(node);
    }).map(([value, label]) => ({ value, label }));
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
    if (mode.value === LaunchRole.Direction || mode.value === LaunchRole.Executor) destination.role = mode.value;
    const profile = fields.profile();
    if (profile) destination.profile = profile;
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
