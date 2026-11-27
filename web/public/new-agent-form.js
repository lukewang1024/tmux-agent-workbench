import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const createSession = 'new-session';
const canCreateSession = (node) => node?.agentSessionCreation && (node.sidebar?.launchTool || !node.snapshotAvailable);

export function canLaunchAgent(node) {
  return node.state === 'online' && Boolean(canCreateSession(node)
    || (node.sidebar?.launchTool && node.sessions?.some(({ pane }) => pane)));
}

export function newAgentForm({ t, machines, preferred, active, setPicker, toolName, launch }) {
  const online = machines.filter(({ state }) => state === 'online');
  const eligible = online.find(canLaunchAgent);
  const initialMachine = online.some(({ id }) => id === preferred) ? preferred : eligible?.id;
  const form = make('form', 'workspace-form');
  const machine = make('button', 'picker-button');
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
  form.append(label('machine', machine), label('tmuxSession', session), nameLabel, summary, submit);

  function label(key, field) {
    const element = make('label', '', t(key));
    element.append(field);
    return element;
  }

  function selectedNode() { return online.find(({ id }) => id === machine.value); }

  function update() {
    const node = selectedNode();
    const tool = node?.sidebar?.launchTool;
    const creating = session.value === createSession;
    nameLabel.hidden = !creating;
    name.required = creating;
    summary.textContent = !node ? t('noOnlineMachines')
      : tool ? t('launchUsing', { tool: toolName(tool) })
      : canCreateSession(node) ? '' : t('noAgentLauncher');
    if (tool && !session.value) summary.textContent = t('noSessions');
    submit.disabled = creating ? !name.value.trim() : !tool || !session.value;
  }

  function locations() {
    const node = selectedNode();
    const locations = (node?.sessions || []).filter(({ pane }) => pane)
      .map(({ id, title }) => ({ value: id, label: title }));
    if (canCreateSession(node)) locations.push({ value: createSession, label: t('newTmuxSession') });
    const initialSession = machine.value === active?.node ? active.pane?.session : undefined;
    setPicker(session, t('tmuxSession'), locations, initialSession, () => {
      update();
      if (!nameLabel.hidden) name.focus();
    });
    update();
  }

  setPicker(machine, t('machine'), online.map(({ id, name }) => ({ value: id, label: name })), initialMachine, locations);
  locations();
  name.addEventListener('input', update);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const node = selectedNode();
    const target = node?.sessions?.find(({ id }) => id === session.value);
    if (submit.disabled || !node || (session.value !== createSession && !target?.pane)) return;
    const destination = session.value === createSession ? { newSession: name.value.trim() }
      : { session: target.id, pane: target.pane.key };
    machine.disabled = session.disabled = name.disabled = submit.disabled = true;
    try {
      await launch(node, destination);
    } catch (error) {
      update();
      summary.textContent = error.message;
    } finally {
      machine.disabled = session.disabled = name.disabled = false;
    }
  });
  return form;
}
