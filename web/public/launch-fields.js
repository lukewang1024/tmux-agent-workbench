import { glyph, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { modelPickerOption } from './picker.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTierLabel, dispatchTiers } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';

const customModel = '#custom-model';
const speeds = ['fast', 'ultrafast'];
const managedTarget = (target) => target !== 'agent';
const supportsLaunchPermission = (provider, target) => provider.controls.includes('permission')
  || target === 'executor' && provider.executorPermission === true;
const defaultYolo = (settings, provider, target) => settings?.yolo
  ?? (managedTarget(target) && (provider.executorPermission === true || !settings));
const supportsLaunchSpeed = (provider) => provider.id === 'codex' && provider.controls.includes('speed');
const option = (value, label = value) => ({ value, label });
const effortOptions = (provider, model) => provider.models.find(({ id }) => id === model)?.efforts || [];

function launchSpeed(settings, provider, target) {
  if (!supportsLaunchSpeed(provider)) return {};
  if (!provider.explicitLaunchSpeed) return { no_fast: settings?.no_fast === true };
  if (speeds.includes(settings?.speed)) return { speed: settings.speed };
  return settings?.no_fast === true || managedTarget(target) ? { no_fast: true } : { speed: 'fast' };
}

function preserveProfile(settings, provider, target) {
  const savedModel = settings?.model || '';
  const model = provider.modelWritable === false
    || (provider.customModel === false && !provider.models.some(({ id }) => id === savedModel)) ? '' : savedModel;
  const effort = model && effortOptions(provider, model).includes(settings?.effort) ? settings.effort : '';
  return {
    tool: provider.id, preset: 'single', ...(model && { model }), ...(effort && { effort }),
    ...(supportsLaunchPermission(provider, target) && { yolo: defaultYolo(settings, provider, target) }),
    ...launchSpeed(settings, provider, target),
  };
}

export function launchFields({ t, target, load, update, setPicker }) {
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
  const editor = make('div', 'workspace-form launch-profile-editor');
  const tier = make('select');
  const tierField = make('label', '', t('dispatchLaunchTier'));
  tierField.hidden = true;
  tierField.append(tier);
  editor.hidden = true;
  choose.type = reset.type = 'button';
  choose.setAttribute('aria-expanded', 'false');
  heading.append(choose);
  reset.classList.add('launch-profile-reset');
  element.append(heading, tierField, status, reset, editor);
  let nodeId;
  let generation = 0;
  let ready = true;
  let providers = [];
  let last;
  let lastMode;
  let profile;
  let customized = false;
  let automatic = false;
  let defaults;
  let selections;
  let selectedSource;
  let useTierSelection;

  const findProvider = (id) => providers.find((item) => item.id === id);
  const speedLabel = (speed) => t(speed === 'ultrafast' ? 'launchUltraFast' : 'launchFast');

  function paint() {
    choose.hidden = !ready;
    reset.hidden = !(last || useTierSelection) || !customized || !editor.hidden;
    if (!profile) return;
    const provider = findProvider(profile.tool);
    if (automatic && !customized) {
      status.textContent = selectedSource
        ? t('dispatchSource-' + selectedSource) + ' · ' + [provider.name, profile.model, profile.effort].filter(Boolean).join(' · ')
        : t('dispatchLaunchAutomaticHint');
      return;
    }
    const mode = customized ? 'customLaunchConfiguration' : lastMode || 'defaultLaunchConfiguration';
    const permission = supportsLaunchPermission(provider, target)
      && (profile.yolo ? 'YOLO' : t('launchCliDefaultPermission'));
    const speed = profile.speed ? speedLabel(profile.speed)
      : profile.no_fast && t(provider.explicitLaunchSpeed ? 'launchDefaultSpeed' : 'launchForceOff');
    const summary = [provider.name, profile.model || t('launchCliDefault'), profile.effort,
      permission, speed].filter(Boolean).join(' · ');
    const warning = target === 'executor' && provider.executorVerifiedLaunch === false
      ? ' · ' + t('executorVerificationUnavailable') : '';
    status.replaceChildren(make('b', '', t(mode)), document.createTextNode(' · ' + summary + warning));
  }

  function tierPreset(key) {
    return selections ? selections[key]?.profile : defaults?.[key];
  }

  function tierAvailable(preset) {
    const provider = findProvider(preset?.cli);
    if (!provider) return false;
    if (preset.cli === 'codex' && (!provider.explicitLaunchSpeed || !preset.model || !preset.effort
        || !['standard', ...speeds].includes(preset.speed))) return false;
    return (!preset.model || provider.models.some(({ id }) => id === preset.model))
      && (!preset.effort || effortOptions(provider, preset.model).includes(preset.effort));
  }

  function launchTierOptions(policy) {
    defaults = policy;
    tierField.hidden = !policy;
    tier.replaceChildren();
    if (!policy) return;
    const choice = (value, label, disabled = false) => {
      const item = make('option', '', label);
      item.value = value;
      item.disabled = disabled;
      return item;
    };
    tier.append(choice('auto', t('dispatchLaunchAutomatic')));
    tier.append(choice('', t('dispatchLaunchCustom')));
    for (const key of dispatchTiers) {
      const preset = tierPreset(key);
      const available = tierAvailable(preset);
      tier.append(choice(key, dispatchTierLabel(key) + (available ? ' · ' + preset.model
        : ' · ' + t('dispatchLaunchUnavailable')), !available));
    }
  }

  tier.onchange = () => {
    if (useTierSelection) {
      const key = dispatchTiers.includes(tier.value) ? tier.value : 'terra';
      const preset = tierPreset(key);
      selectedSource = selections?.[key]?.source;
      const provider = findProvider(preset?.cli);
      profile = tierAvailable(preset) ? preserveProfile({ model: preset.model, effort: preset.effort,
        ...(preset.speed === 'standard' ? { no_fast: true } : { speed: preset.speed }) }, provider, target) : null;
      automatic = true;
      customized = false;
      if (!profile) status.textContent = selections?.[key]?.issue || t('dispatchLaunchUnavailable');
      paint();
      update();
      return;
    }
    if (tier.value === 'auto') {
      const preset = defaults?.terra;
      const provider = findProvider(preset?.cli);
      const available = provider && effortOptions(provider, preset.model).includes(preset.effort);
      profile = available ? preserveProfile({ model: preset.model, effort: preset.effort,
        ...(preset.speed === 'standard' ? { no_fast: true } : { speed: preset.speed }) }, provider, target) : null;
      automatic = true;
      customized = false;
      if (!profile) status.textContent = t('dispatchLaunchUnavailable');
      paint();
      update();
      return;
    }
    const preset = defaults?.[tier.value];
    const provider = findProvider(preset?.cli);
    if (preset && provider) {
      profile = { ...preserveProfile({ model: preset.model, effort: preset.effort,
        yolo: profile?.tool === provider.id ? profile.yolo : undefined,
        ...(preset.speed === 'standard' ? { no_fast: true } : { speed: preset.speed }) }, provider, target),
        show_model_status: true, dispatch_tier: tier.value,
        dispatch_reason: tier.value === 'luna' ? 'Fixed low-risk work' : tier.value === 'sol'
          ? 'High-impact or complex cross-system work' : 'Ordinary engineering work' };
    } else {
      profile = last || preserveProfile(null, providers[0], target);
    }
    automatic = !preset;
    customized = Boolean(preset);
    paint();
    update();
  };

  function closeEditor() {
    editor.hidden = true;
    editor.onkeydown = null;
    editor.replaceChildren();
    choose.setAttribute('aria-expanded', 'false');
  }

  async function machine(node, scene = '') {
    const key = node ? node.id + '/' + scene : null;
    if (key === nodeId) return;
    nodeId = key;
    const expected = ++generation;
    closeEditor();
    selections = selectedSource = useTierSelection = undefined;
    launchTierOptions(null);
    element.hidden = !node?.sidebar?.launchProfiles;
    ready = element.hidden;
    last = lastMode = profile = null;
    customized = false;
    automatic = false;
    status.textContent = ready ? '' : t('loadingAgentLaunchOptions');
    paint();
    update();
    if (ready) return;
    try {
      const data = await load(node, target, scene);
      if (generation !== expected) return;
      providers = data.providers.filter((provider) => !managedTarget(target) || provider.managed);
      if (!providers.length) throw new Error(t('noAgentLauncher'));
      const roleProfile = target === 'direction' ? data.lastDirection : target === 'executor' ? data.lastExecutor : null;
      const saved = [roleProfile, data.lastAgent].find((item) => item?.preset === 'single' && !item.recommendation
        && findProvider(item.tool));
      if (saved) {
        last = preserveProfile(saved, findProvider(saved.tool), target);
        lastMode = saved === roleProfile ? 'lastLaunchConfiguration' : 'lastQuickLaunchConfiguration';
      }
      profile = last || preserveProfile(null, providers[0], target);
      selections = data.selections;
      useTierSelection = target === 'executor' && data.directionExecutorDefaults === true;
      launchTierOptions(data.dispatchPolicy);
      if (target === 'executor' && data.dispatchPolicy) {
        tier.value = 'auto';
        tier.onchange();
      }
      ready = true;
      paint();
    } catch (error) {
      if (generation === expected) status.textContent = error.message;
    } finally {
      if (generation === expected) update();
    }
  }

  reset.onclick = () => {
    if (useTierSelection) {
      tier.value = 'auto';
      tier.onchange();
      choose.focus({ preventScroll: true });
      return;
    }
    profile = last;
    tier.value = '';
    automatic = target === 'executor' && Boolean(defaults);
    customized = false;
    paint();
    choose.focus({ preventScroll: true });
  };

  choose.onclick = () => {
    const done = () => {
      closeEditor();
      paint();
      update();
      choose.focus({ preventScroll: true });
    };
    if (!editor.hidden) { done(); return; }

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
    const submit = make('button', 'secondary', t('applyLaunchConfiguration'));
    const cancel = make('button', 'plain', t('cancel'));
    submit.type = cancel.type = 'button';
    const actions = sheetActions(cancel, submit);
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
      const modelOptions = [cliDefault];
      if (provider.modelWritable !== false) {
        modelOptions.push(...provider.models.map((item) => modelPickerOption(item, t)));
        if (provider.customModel !== false) modelOptions.push(option(customModel, t('customLaunchModel')));
      }
      const initial = settings?.model || '';
      modelText.value = initial && !provider.models.some(({ id }) => id === initial) ? initial : '';
      setPicker(model, t('model'), modelOptions, modelText.value ? customModel : initial, () => {
        updateCustom();
        updateEffort();
        if (!custom.hidden) modelText.focus();
      });
      model.disabled = modelOptions.length === 1;
      updateCustom();
      updateEffort(settings?.effort);
      permissionField.hidden = !supportsLaunchPermission(provider, target);
      speedField.hidden = !supportsLaunchSpeed(provider);
      setPicker(permission, t('permission'), [option('default', t('launchCliDefault')), option('yolo', 'YOLO')],
        defaultYolo(settings, provider, target) ? 'yolo' : 'default');
      if (!speedField.hidden && provider.explicitLaunchSpeed) {
        const launch = launchSpeed(settings, provider, target);
        setPicker(speed, t('chatSpeed'), [option('default', t('launchDefaultSpeed')),
          ...speeds.map((tier) => option(tier, speedLabel(tier)))], launch.speed ?? 'default');
      } else if (!speedField.hidden) {
        setPicker(speed, t('chatSpeed'), [option('default', t('launchCliDefault')), option('off', t('launchForceOff'))],
          settings?.no_fast ? 'off' : 'default');
      }
    };
    setPicker(cli, t('launchCLI'), providers.map(({ id, name }) => option(id, name)), profile?.tool || providers[0].id,
      () => setProviderFields());
    setProviderFields(profile);
    modelText.addEventListener('input', () => updateEffort());
    submit.onclick = () => {
      if (!modelText.reportValidity()) return;
      const provider = currentProvider();
      const dispatch = profile?.dispatch_tier && { dispatch_tier: profile.dispatch_tier, dispatch_reason: profile.dispatch_reason };
      profile = { ...preserveProfile({ model: selectedModel(), effort: effort.value,
        yolo: permission.value === 'yolo', speed: speed.value,
        no_fast: speed.value === (provider.explicitLaunchSpeed ? 'default' : 'off') }, provider, target), ...dispatch };
      if (!useTierSelection) tier.value = '';
      customized = true;
      done();
    };
    cancel.onclick = done;
    modelText.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      submit.click();
    });
    editor.onkeydown = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      done();
    };
    editor.replaceChildren(label('launchCLI', cli), label('model', model), custom, label('launchReasoning', effort),
      permissionField, speedField, actions);
    editor.hidden = false;
    choose.setAttribute('aria-expanded', 'true');
    paint();
    update();
    cli.focus();
  };

  return { element, machine, get ready() { return ready && editor.hidden && (!defaults || Boolean(profile)); },
    profile: () => automatic && !customized ? undefined : profile || undefined,
    dispatchTier: () => useTierSelection && dispatchTiers.includes(tier.value) ? tier.value : undefined };
}
