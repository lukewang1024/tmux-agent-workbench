import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const customModel = '#custom-model';
const defaultProfile = { tool: 'codex', preset: 'single', yolo: true, no_fast: false };

export function launchFields({ t, target, load, update, setPicker, edit }) {
  const element = make('fieldset', 'launch-fields');
  element.hidden = true;
  const legend = make('legend', '', t('launchConfiguration'));
  const status = make('p', 'sheet-note');
  status.setAttribute('role', 'status');
  const actions = make('div', 'launch-profile-actions');
  const choose = make('button', 'secondary', t('chooseLaunchConfiguration'));
  const reset = make('button', 'plain', t('useLastLaunchConfiguration'));
  choose.type = reset.type = 'button';
  choose.setAttribute('aria-haspopup', 'dialog');
  actions.append(choose, reset);
  element.append(legend, status, actions);
  let nodeId;
  let generation = 0;
  let ready = true;
  let provider;
  let models;
  let last;
  let profile;
  let customized = false;

  function paint() {
    actions.hidden = !ready;
    reset.hidden = !last || !customized;
    if (!provider) return;
    const mode = customized ? 'customLaunchConfiguration' : last ? 'lastLaunchConfiguration' : 'defaultLaunchConfiguration';
    const summary = [provider.name, profile.model || t('launchCliDefault'), profile.effort,
      profile.yolo ? 'YOLO' : t('launchCliDefaultPermission'),
      profile.no_fast && t('launchForceOff')].filter(Boolean).join(' · ');
    status.replaceChildren(make('b', '', t(mode)), document.createTextNode(' · ' + summary));
  }

  async function machine(node) {
    if (node?.id === nodeId) return;
    nodeId = node?.id;
    const expected = ++generation;
    element.hidden = !node?.sidebar?.launchProfiles;
    ready = element.hidden;
    provider = last = profile = null;
    customized = false;
    status.textContent = ready ? '' : t('loadingAgentLaunchOptions');
    paint();
    update();
    if (ready) return;
    try {
      const options = await load(node);
      if (generation !== expected) return;
      provider = options.providers.find(({ id }) => id === 'codex');
      if (!provider) throw new Error(t('noAgentLauncher'));
      models = options.models || [];
      const saved = options[target === 'direction' ? 'lastDirection' : 'lastExecutor'];
      last = saved?.tool === 'codex' && saved.preset === 'single' ? saved : null;
      profile = last || defaultProfile;
      ready = true;
      paint();
    } catch (error) {
      if (generation === expected) status.textContent = error.message;
    } finally {
      if (generation === expected) update();
    }
  }

  reset.onclick = () => {
    profile = last;
    customized = false;
    paint();
    choose.focus({ preventScroll: true });
  };
  choose.onclick = () => {
    const form = make('form', 'workspace-form');
    const model = make('button', 'picker-button');
    const modelText = make('input');
    modelText.autocomplete = 'off';
    modelText.spellcheck = false;
    modelText.maxLength = 128;
    const effort = make('button', 'picker-button');
    const permission = make('button', 'picker-button');
    const speed = make('button', 'picker-button');
    const label = (key, control) => {
      const label = make('label', '', t(key));
      label.append(control);
      return label;
    };
    const custom = label('customLaunchModel', modelText);
    const options = (values) => values.map(([value, name]) => ({ value, label: name }));
    const cliDefault = { value: '', label: t('launchCliDefault') };
    const modelOptions = [cliDefault, ...models.map(({ id }) => ({ value: id, label: id })),
      { value: customModel, label: t('customLaunchModel') }];
    const initialModel = profile.model || '';
    if (initialModel && !modelOptions.some(({ value }) => value === initialModel)) modelText.value = initialModel;
    const submit = make('button', 'primary', t('applyLaunchConfiguration'));
    submit.type = 'submit';
    const selectedModel = () => model.value === customModel ? modelText.value.trim() : model.value;
    const updateEffort = (wanted = effort.value) => {
      const levels = models.find(({ id }) => id === selectedModel())?.efforts || provider.efforts;
      setPicker(effort, t('launchReasoning'), [cliDefault, ...levels.map((value) => ({ value, label: value }))], wanted);
    };
    const updateModel = () => {
      custom.hidden = model.value !== customModel;
      modelText.required = !custom.hidden;
    };
    setPicker(model, t('model'), modelOptions, modelText.value ? customModel : initialModel, () => {
      updateModel();
      updateEffort();
      if (!custom.hidden) modelText.focus();
    });
    updateModel();
    updateEffort(profile.effort);
    modelText.addEventListener('input', () => updateEffort());
    setPicker(permission, t('permission'), options([['default', t('launchCliDefault')], ['yolo', 'YOLO']]),
      profile.yolo ? 'yolo' : 'default');
    setPicker(speed, t('chatSpeed'), options([['default', t('launchCliDefault')], ['off', t('launchForceOff')]]),
      profile.no_fast ? 'off' : 'default');
    form.append(label('model', model), custom, label('launchReasoning', effort), label('permission', permission),
      label('chatSpeed', speed), submit);
    edit(choose, form, () => {
      profile = { tool: 'codex', preset: 'single', ...(selectedModel() && { model: selectedModel() }),
        ...(effort.value && { effort: effort.value }), yolo: permission.value === 'yolo', no_fast: speed.value === 'off' };
      customized = true;
      paint();
    });
  };

  return { element, machine, get ready() { return ready; }, profile: () => profile || undefined };
}
