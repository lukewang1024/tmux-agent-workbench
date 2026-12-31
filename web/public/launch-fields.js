import { antigravityModelChoices } from './antigravity-models.js?v=WORKBENCH_CACHE_VERSION';
import { glyph, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { modelPickerOption } from './picker.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTierOptions, dispatchTiers } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';

import { permissionOptions } from './machine-cli-defaults.js?v=WORKBENCH_CACHE_VERSION';

const customModel = '#custom-model';
const speeds = ['fast', 'ultrafast'];
const managedTarget = (target) => target !== 'agent';
const supportsLaunchPermission = (provider, target) => typeof provider.defaultYolo === 'boolean' || provider.controls.includes('permission')
  || target === 'executor' && provider.executorPermission === true;
const defaultYolo = (settings, provider, target) => settings?.yolo ?? provider.defaultYolo
  ?? (provider.id === 'antigravity' ? false
    : managedTarget(target) && (provider.executorPermission === true || !settings));
function launchPermission(settings, provider, target) {
  const mode = provider.defaultPermission && (settings?.permission
    ?? (settings?.yolo == null ? provider.defaultPermission : null));
  return mode && mode !== 'yolo' ? { permission: mode, yolo: false }
    : { yolo: mode === 'yolo' || defaultYolo(settings, provider, target) };
}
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
    ...(supportsLaunchPermission(provider, target) && launchPermission(settings, provider, target)),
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
  const reset = make('button', 'row-action launch-profile-reset');
  reset.append(glyph('reset'));
  const editor = make('div', 'workspace-form launch-profile-editor');
  const tier = make('button', 'picker-button');
  const tierLabel = t('dispatchLaunchTier');
  const tierField = make('label', '', tierLabel);
  tierField.hidden = true;
  tierField.append(tier);
  editor.hidden = true;
  choose.type = reset.type = 'button';
  choose.setAttribute('aria-expanded', 'false');
  heading.append(choose, reset);
  const advanced = make('details', 'workspace-form');
  advanced.hidden = true;
  advanced.append(make('summary', '', tierLabel), tierField);
  element.append(heading, advanced, status, editor);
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
  let ownerDefault;

  // The override belongs to this browser and machine, never to the shared machine policy.
  const preferenceKey = () => 'workbench-new-agent-profile-v1/' + nodeId;
  function restoreOverride() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(preferenceKey())); } catch { return; }
    const provider = findProvider(saved?.tool);
    if (!provider || saved.preset !== 'single') return;
    const candidate = preserveProfile(saved, provider, target);
    if (Object.keys(candidate).length !== Object.keys(saved).length ||
        Object.entries(candidate).some(([key, value]) => saved[key] !== value)) return;
    profile = candidate;
    customized = true;
  }

  function persistOverride(value) {
    if (!ownerDefault) return true;
    try {
      if (value) localStorage.setItem(preferenceKey(), JSON.stringify(value));
      else localStorage.removeItem(preferenceKey());
      return true;
    } catch {
      status.textContent = t('launchPreferenceUnavailable');
      return false;
    }
  }

  const findProvider = (id) => providers.find((item) => item.id === id);
  const speedLabel = (speed) => t(speed === 'ultrafast' ? 'launchUltraFast' : 'launchFast');

  function paint() {
    choose.hidden = !ready || !providers.length;
    reset.hidden = !(last || useTierSelection || ownerDefault) || !customized || !editor.hidden;
    reset.dataset.tooltip = t(ownerDefault ? 'resetMachineDefault' : 'useLastLaunchConfiguration');
    reset.setAttribute('aria-label', reset.dataset.tooltip);
    if (ownerDefault && !customized && (ownerDefault.issue || ownerDefault.error || !profile)) {
      status.textContent = ownerDefault.error || (ownerDefault.cli
        ? t('machineOwnerDefaultUnavailableForLaunch', { cli: ownerDefault.cli }) : t('noAgentLauncher'));
      return;
    }
    if (!profile) return;
    const provider = findProvider(profile.tool);
    const grouped = provider.id === 'antigravity' && antigravityModelChoices(provider.models)
      .find((item) => item.presets && Object.values(item.presets).includes(profile.model));
    const modelLabel = grouped ? grouped.label : profile.model;
    const effortLabel = grouped ? grouped.efforts.find((level) => grouped.presets[level] === profile.model) : profile.effort;
    if (automatic && !customized) {
      status.textContent = selectedSource
        ? t('dispatchSource-' + selectedSource) + ' · ' + [provider.name, modelLabel, effortLabel].filter(Boolean).join(' · ')
        : t('dispatchLaunchAutomaticHint');
      return;
    }
    const mode = customized ? 'customLaunchConfiguration' : lastMode || 'defaultLaunchConfiguration';
    const permission = supportsLaunchPermission(provider, target)
      && (profile.yolo ? 'YOLO' : permissionOptions(t).find(({ value }) => value === profile.permission)?.label || t('launchCliDefaultPermission'));
    const speed = profile.speed ? speedLabel(profile.speed)
      : profile.no_fast && t(provider.explicitLaunchSpeed ? 'launchDefaultSpeed' : 'launchForceOff');
    const summary = [provider.name, modelLabel || t('launchCliDefault'), effortLabel,
      permission, speed].filter(Boolean).join(' · ');
    const warning = target === 'executor' && provider.executorVerifiedLaunch === false
      ? ' · ' + t('executorVerificationUnavailable') : '';
    status.replaceChildren(make('b', '', t(mode)), document.createTextNode(' · ' + summary + warning));
  }

  function tierPreset(key) {
    return selections ? selections[key]?.profile : defaults?.[key];
  }

  function tierAvailable(preset, key) {
    if (selections?.[key]?.issue) return false;
    const provider = findProvider(preset?.cli);
    if (!provider) return false;
    if (preset.cli === 'codex' && (!provider.explicitLaunchSpeed || !preset.model || !preset.effort
        || !['standard', ...speeds].includes(preset.speed))) return false;
    return (!preset.model || provider.models.some(({ id }) => id === preset.model))
      && (!preset.effort || effortOptions(provider, preset.model).includes(preset.effort));
  }

  function launchTierOptions(policy, selected = 'auto') {
    defaults = policy;
    advanced.hidden = tierField.hidden = !policy;
    if (!policy) advanced.open = false;
    const options = policy ? [
      { value: 'auto', label: t('dispatchLaunchAutomatic') },
      { value: '', label: t('dispatchLaunchCustom') },
      ...dispatchTierOptions.map((option) => {
        const preset = tierPreset(option.value);
        const available = tierAvailable(preset, option.value);
        const detail = available ? preset.model : selections?.[option.value]?.issue || t('dispatchLaunchUnavailable');
        return { ...option, label: t('launchTier-' + option.value), detail, disabled: !available };
      }),
    ] : [];
    setPicker(tier, tierLabel, options, selected, applyTier, { wrap: true });
  }

  function applyTier() {
    if (useTierSelection) {
      const key = dispatchTiers.includes(tier.value) ? tier.value : 'terra';
      const preset = tierPreset(key);
      selectedSource = selections?.[key]?.source;
      const provider = findProvider(preset?.cli);
      profile = tierAvailable(preset, key) ? preserveProfile({ model: preset.model, effort: preset.effort,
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
        permission: profile?.tool === provider.id ? profile.permission : undefined,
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
  }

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
    ownerDefault = undefined;
    providers = [];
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
      if (target === 'direction' && data.directionOwnerDefaults === true) {
        ownerDefault = data.ownerDefault || { error: t('noAgentLauncher') };
        const nativeProfile = ownerDefault.profile;
        if (!ownerDefault.issue && !ownerDefault.error && findProvider(nativeProfile?.tool)) {
          profile = last = nativeProfile;
          lastMode = 'ownerDefaultSource-' + ownerDefault.source;
        }
        restoreOverride();
        ready = true;
        paint();
        return;
      }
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
      if (target === 'executor' && data.dispatchPolicy) applyTier();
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
      launchTierOptions(defaults);
      applyTier();
      choose.focus({ preventScroll: true });
      return;
    }
    if (!persistOverride(null)) return;
    profile = last;
    launchTierOptions(defaults, '');
    automatic = target === 'executor' && Boolean(defaults);
    customized = false;
    paint();
    update();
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
    const submit = make('button', 'secondary', t(ownerDefault ? 'saveLaunchConfiguration' : 'applyLaunchConfiguration'));
    const cancel = make('button', 'plain', t('cancel'));
    submit.type = cancel.type = 'button';
    const actions = sheetActions(cancel, submit);
    const selectedModel = () => model.value === customModel ? modelText.value.trim() : model.value;
    const currentProvider = () => findProvider(cli.value);
    let choices;
    const preset = () => model.value === customModel ? undefined : choices.find(({ id }) => id === model.value && model.value);
    const updateEffort = (wanted = '') => {
      const item = preset();
      if (item?.presets) {
        setPicker(effort, t('launchReasoning'), item.efforts.map((level) => option(level)),
          item.efforts.includes(wanted) ? wanted : item.defaultEffort);
        effort.disabled = false;
        return;
      }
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
      choices = provider.id === 'antigravity' ? antigravityModelChoices(provider.models) : provider.models;
      const modelOptions = [cliDefault];
      if (provider.modelWritable !== false) {
        modelOptions.push(...choices.map((item) => modelPickerOption(item, t)));
        if (provider.customModel !== false) modelOptions.push(option(customModel, t('customLaunchModel')));
      }
      const saved = settings?.model || '';
      const grouped = choices.find((item) => item.presets && Object.values(item.presets).includes(saved));
      const initial = grouped?.id || saved;
      modelText.value = initial && !grouped && !provider.models.some(({ id }) => id === initial) ? initial : '';
      setPicker(model, t('model'), modelOptions, modelText.value ? customModel : initial, () => {
        updateCustom();
        updateEffort();
        if (!custom.hidden) modelText.focus();
      });
      model.disabled = modelOptions.length === 1;
      updateCustom();
      updateEffort(grouped ? grouped.efforts.find((level) => grouped.presets[level] === saved) : settings?.effort);
      permissionField.hidden = !supportsLaunchPermission(provider, target);
      speedField.hidden = !supportsLaunchSpeed(provider);
      const chosen = launchPermission(settings, provider, target);
      setPicker(permission, t('permission'), permissionOptions(t, !!provider.defaultPermission)
        .filter(({ value }) => !provider.permissionModes || provider.permissionModes.includes(value)),
        chosen.permission || (chosen.yolo ? 'yolo' : 'default'));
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
      const combined = preset()?.presets?.[effort.value];
      const next = { ...preserveProfile({ model: combined || selectedModel(), effort: combined ? undefined : effort.value,
        permission: permission.value, yolo: permission.value === 'yolo', speed: speed.value,
        no_fast: speed.value === (provider.explicitLaunchSpeed ? 'default' : 'off') }, provider, target), ...dispatch };
      if (!persistOverride(next)) return;
      profile = next;
      if (!useTierSelection) launchTierOptions(defaults, '');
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

  return { element, machine,
    get ready() { return ready && editor.hidden && (!(defaults || ownerDefault) || Boolean(profile)); },
    profile: () => (automatic || ownerDefault) && !customized ? undefined : profile || undefined,
    ownerDefaultsRevision: () => ownerDefault && !customized ? ownerDefault.revision : undefined,
    dispatchTier: () => useTierSelection && dispatchTiers.includes(tier.value) ? tier.value : undefined };
}
