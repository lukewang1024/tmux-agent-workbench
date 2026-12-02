import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

let nextModelList = 0;

export function launchFields({ t, target, quick = false, load, update }) {
  const element = make('fieldset', 'launch-fields');
  element.hidden = true;
  const status = make('p', 'sheet-note');
  status.setAttribute('role', 'status');
  const provider = make('select');
  const preset = make('select');
  const collaboration = make('select');
  const scene = make('select');
  const recommendation = make('select');
  const model = make('input');
  const modelList = make('datalist');
  modelList.id = 'launch-models-' + ++nextModelList;
  model.setAttribute('list', modelList.id);
  model.placeholder = t('launchCliDefault');
  model.autocomplete = 'off';
  model.spellcheck = false;
  model.maxLength = 128;
  const effort = make('select');
  const permission = make('select');
  const speed = make('select');
  const codexDefault = { tool: 'codex', preset: 'single', yolo: true };
  const allowConfiguration = target === 'agent';
  const fields = [
    ['agent', provider], ['launchMode', preset], ['launchCollaboration', collaboration], ['launchScene', scene],
    ['launchRecommendation', recommendation], ['model', model], ['launchReasoning', effort],
    ['permission', permission], ['chatSpeed', speed],
  ].map(([key, control]) => {
    const label = make('label', '', t(key));
    label.append(control);
    return label;
  });
  element.append(status, ...fields, modelList);
  let nodeId;
  let ready = true;
  let data;
  let last;
  let useSaved = false;

  const choice = (value, label) => ({ value, label });
  const labelValue = (value) => choice(value, value);
  const cliDefault = choice('', t('launchCliDefault'));

  function select(field, choices, wanted) {
    field.replaceChildren(...choices.map(({ value, label }) => {
      const option = make('option', '', label);
      option.value = value;
      return option;
    }));
    field.value = choices.some(({ value }) => value === wanted) ? wanted : choices[0]?.value || '';
  }

  function currentProvider() { return data?.providers.find(({ id }) => id === provider.value); }

  function showField(index, show) { fields[index].hidden = !show || useSaved; }

  function configure(options = {}) {
    const selected = currentProvider();
    if (!selected) return;
    const codex = selected.id === 'codex';
    const showsTeam = allowConfiguration && selected.team;
    select(preset, [choice('single', t('launchSingle')), ...(showsTeam ? [choice('team', t('launchTeam'))] : [])],
      options.preset ?? preset.value);
    const team = preset.value === 'team';
    select(collaboration, [choice('native', t('launchNativeWorkers')), choice('tmux', t('launchTmuxWorkers'))],
      options.panes === undefined ? collaboration.value : options.panes ? 'tmux' : 'native');
    select(scene, selected.scenes.map((id) => choice(id, t('launchScene_' + id))), options.scene ?? scene.value);
    const recommendations = codex && allowConfiguration ? data.recommendations || [] : [];
    select(recommendation, [cliDefault, ...recommendations.map(({ id, label }) => choice(id, label))],
      options.recommendation ?? recommendation.value);
    model.value = options.model ?? model.value;
    const models = codex ? data.models || [] : [];
    modelList.replaceChildren(...models.map(({ id }) => {
      const item = make('option');
      item.value = id;
      return item;
    }));
    const levels = models.find(({ id }) => id === model.value)?.efforts || selected.efforts;
    select(effort, [cliDefault, ...levels.map(labelValue)], options.effort ?? effort.value);
    select(permission, [choice('default', t(allowConfiguration ? 'launchAutoApproval' : 'launchCliDefault')),
      choice('yolo', 'YOLO')], options.yolo === undefined ? permission.value : options.yolo ? 'yolo' : 'default');
    select(speed, [choice('default', t('launchCliDefault')), choice('off', t('launchForceOff'))],
      options.no_fast === undefined ? speed.value : options.no_fast ? 'off' : 'default');
    showField(0, allowConfiguration);
    showField(1, showsTeam);
    showField(2, team);
    showField(3, selected.scenes.length > 0);
    showField(4, recommendations.length > 0);
    showField(5, !team && !recommendation.value);
    showField(6, !team && !recommendation.value && levels.length > 0);
    showField(7, codex);
    showField(8, codex);
  }

  async function machine(node) {
    if (node?.id === nodeId) return;
    nodeId = node?.id;
    const expected = nodeId;
    element.hidden = !node?.sidebar?.launchProfiles;
    data = last = null;
    ready = element.hidden;
    useSaved = false;
    fields.forEach((label) => { label.hidden = true; });
    status.textContent = ready ? '' : t('loadingAgentLaunchOptions');
    status.hidden = ready;
    update();
    if (ready) return;
    try {
      const options = await load(node);
      if (nodeId !== expected) return;
      data = { ...options, providers: options.providers.filter(({ id }) => allowConfiguration || id === 'codex') };
      if (!data.providers.length) throw new Error(t('noAgentLauncher'));
      const prior = options[{ agent: 'lastAgent', direction: 'lastDirection', executor: 'lastExecutor' }[target]];
      last = data.providers.some(({ id, team }) => id === prior?.tool && (prior.preset !== 'team' || team)) ? prior : null;
      useSaved = Boolean(quick && last);
      const selected = { preset: 'single', model: '', effort: '', scene: '', recommendation: '',
        panes: false, yolo: false, no_fast: false, ...(allowConfiguration ? {} : codexDefault), ...last };
      select(provider, data.providers.map(({ id, name }) => choice(id, name)), selected.tool);
      configure(selected);
      status.hidden = !useSaved;
      if (useSaved) status.textContent = [currentProvider().name, last.model, last.effort,
        last.preset === 'team' && t('launchTeam'), last.yolo && 'YOLO'].filter(Boolean).join(' · ');
      ready = true;
    } catch (error) {
      if (nodeId !== expected) return;
      status.textContent = error.message;
    } finally {
      if (nodeId === expected) update();
    }
  }

  provider.addEventListener('change', () => configure({ preset: 'single', model: '', effort: '', scene: '', recommendation: '',
    panes: false, yolo: false, no_fast: false }));
  preset.addEventListener('change', () => configure());
  recommendation.addEventListener('change', () => configure());
  model.addEventListener('input', () => configure());

  return {
    element, machine, get ready() { return ready; },
    profile() {
      if (!data || !ready) return undefined;
      if (useSaved) return last;
      const selected = currentProvider();
      const result = { tool: selected.id, preset: preset.value };
      if (preset.value === 'team') result.panes = collaboration.value === 'tmux';
      if (selected.scenes.length && scene.value) result.scene = scene.value;
      if (recommendation.value) result.recommendation = recommendation.value;
      else if (preset.value === 'single') {
        if (model.value.trim()) result.model = model.value.trim();
        if (effort.value) result.effort = effort.value;
      }
      if (selected.id === 'codex') {
        result.yolo = permission.value === 'yolo';
        result.no_fast = speed.value === 'off';
      }
      return result;
    },
  };
}
