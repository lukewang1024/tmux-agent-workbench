import { glyph, make } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const customModel = '#custom-model';
const codexControls = ['permission', 'speed'];
const managedTarget = (target) => target !== 'agent';
const option = (value, label = value) => ({ value, label });
const effortOptions = (provider, model) => provider.models.find(({ id }) => id === model)?.efforts || [];

function compatibleProviders(options, target) {
  return (options.providers || []).filter((provider) => !managedTarget(target) || (provider.managed ?? provider.id === 'codex'))
    .map((provider) => ({ ...provider,
      models: provider.models || (provider.id === 'codex' ? options.models : null) || [],
      controls: provider.controls || (provider.id === 'codex' ? codexControls : []),
    }));
}

function preserveProfile(settings, provider, target) {
  const model = settings?.model || '';
  const effort = model && effortOptions(provider, model).includes(settings?.effort) ? settings.effort : '';
  return {
    tool: provider.id, preset: 'single', ...(model && { model }), ...(effort && { effort }),
    ...(provider.controls.includes('permission') && { yolo: settings ? settings.yolo === true : managedTarget(target) }),
    ...(provider.controls.includes('speed') && { no_fast: settings?.no_fast ?? false }),
  };
}

export function launchFields({ t, target, load, update, setPicker, edit }) {
  const element = make('fieldset', 'launch-fields');
  element.hidden = true;
  const title = t('launchConfiguration');
  element.setAttribute('aria-label', title);
  const heading = make('div', 'launch-profile-heading');
  heading.append(make('b', '', title));
  const status = make('p', 'sheet-note');
  status.setAttribute('role', 'status');
  const choose = make('button', 'row-action launch-profile-edit');
  const editLabel = t('chooseLaunchConfiguration');
  choose.setAttribute('aria-label', editLabel);
  choose.dataset.tooltip = editLabel;
  choose.append(glyph('edit'));
  const reset = make('button', 'plain', t('useLastLaunchConfiguration'));
  choose.type = reset.type = 'button';
  choose.setAttribute('aria-haspopup', 'dialog');
  heading.append(choose);
  reset.classList.add('launch-profile-reset');
  element.append(heading, status, reset);
  let nodeId;
  let generation = 0;
  let ready = true;
  let providers = [];
  let last;
  let lastMode;
  let profile;
  let customized = false;

  const findProvider = (id) => providers.find((item) => item.id === id);

  function paint() {
    choose.hidden = !ready;
    reset.hidden = !last || !customized;
    if (!profile) return;
    const provider = findProvider(profile.tool);
    const mode = customized ? 'customLaunchConfiguration' : lastMode || 'defaultLaunchConfiguration';
    const permission = provider.controls.includes('permission')
      && (profile.yolo ? 'YOLO' : t('launchCliDefaultPermission'));
    const summary = [provider.name, profile.model || t('launchCliDefault'), profile.effort,
      permission, profile.no_fast && t('launchForceOff')].filter(Boolean).join(' · ');
    status.replaceChildren(make('b', '', t(mode)), document.createTextNode(' · ' + summary));
  }

  async function machine(node) {
    if (node?.id === nodeId) return;
    nodeId = node?.id;
    const expected = ++generation;
    element.hidden = !node?.sidebar?.launchProfiles;
    ready = element.hidden;
    last = lastMode = profile = null;
    customized = false;
    status.textContent = ready ? '' : t('loadingAgentLaunchOptions');
    paint();
    update();
    if (ready) return;
    try {
      const data = await load(node, target);
      if (generation !== expected) return;
      providers = compatibleProviders(data, target);
      if (!providers.length) throw new Error(t('noAgentLauncher'));
      const roleProfile = target === 'direction' ? data.lastDirection : target === 'executor' ? data.lastExecutor : null;
      const saved = [roleProfile, data.lastAgent].find((item) => item?.preset === 'single' && !item.recommendation
        && findProvider(item.tool));
      if (saved) {
        last = preserveProfile(saved, findProvider(saved.tool), target);
        lastMode = saved === roleProfile ? 'lastLaunchConfiguration' : 'lastQuickLaunchConfiguration';
      }
      profile = last || preserveProfile(null, providers[0], target);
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
    const cli = make('button', 'picker-button');
    const model = make('button', 'picker-button');
    const modelText = make('input');
    modelText.autocomplete = 'off';
    modelText.spellcheck = false;
    modelText.maxLength = 128;
    const effort = make('button', 'picker-button');
    const permission = make('button', 'picker-button');
    const speed = make('button', 'picker-button');
    const label = (key, control) => {
      const field = make('label', '', t(key));
      field.append(control);
      return field;
    };
    const custom = label('customLaunchModel', modelText);
    const permissionField = label('permission', permission);
    const speedField = label('chatSpeed', speed);
    const cliDefault = option('', t('launchCliDefault'));
    const submit = make('button', 'primary', t('applyLaunchConfiguration'));
    submit.type = 'submit';
    const selectedModel = () => model.value === customModel ? modelText.value.trim() : model.value;
    const currentProvider = () => findProvider(cli.value);
    const updateEffort = (wanted = '') => {
      const levels = effortOptions(currentProvider(), selectedModel());
      const hint = t(selectedModel() ? 'launchEffortUnavailable' : 'launchEffortSelectModel');
      setPicker(effort, t('launchReasoning'), levels.length ? [cliDefault, ...levels.map((value) => option(value))]
        : [option('', hint)], wanted);
      effort.disabled = !levels.length;
    };
    const updateCustom = () => {
      custom.hidden = model.value !== customModel;
      modelText.required = !custom.hidden;
    };
    const setProviderFields = (settings) => {
      const provider = currentProvider();
      const modelOptions = [cliDefault, ...provider.models.map(({ id, label }) => option(id, label)),
        option(customModel, t('customLaunchModel'))];
      const initial = settings?.model || '';
      modelText.value = initial && !provider.models.some(({ id }) => id === initial) ? initial : '';
      setPicker(model, t('model'), modelOptions, modelText.value ? customModel : initial, () => {
        updateCustom();
        updateEffort();
        if (!custom.hidden) modelText.focus();
      });
      updateCustom();
      updateEffort(settings?.effort);
      permissionField.hidden = !provider.controls.includes('permission');
      speedField.hidden = !provider.controls.includes('speed');
      setPicker(permission, t('permission'), [option('default', t('launchCliDefault')), option('yolo', 'YOLO')],
        (settings?.yolo ?? managedTarget(target)) ? 'yolo' : 'default');
      setPicker(speed, t('chatSpeed'), [option('default', t('launchCliDefault')), option('off', t('launchForceOff'))],
        settings?.no_fast ? 'off' : 'default');
    };
    setPicker(cli, t('launchCLI'), providers.map(({ id, name }) => option(id, name)), profile.tool,
      () => setProviderFields());
    setProviderFields(profile);
    modelText.addEventListener('input', () => updateEffort());
    form.append(label('launchCLI', cli), label('model', model), custom, label('launchReasoning', effort),
      permissionField, speedField, submit);
    edit(choose, form, () => {
      profile = preserveProfile({ model: selectedModel(), effort: effort.value,
        yolo: permission.value === 'yolo', no_fast: speed.value === 'off' }, currentProvider(), target);
      customized = true;
      paint();
    });
  };

  return { element, machine, get ready() { return ready; }, profile: () => profile || undefined };
}
