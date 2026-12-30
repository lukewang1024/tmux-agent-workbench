import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTierLabel, dispatchTiers } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';

export const executorTypes = [
  ['subdirection', 'executorDefaultsTeamType'],
  ['executor', 'executorDefaultsStandaloneType'],
];

export const executorScopeHelp = {
  '': 'executorDefaultsSharedHelp',
  executor: 'executorDefaultsStandaloneHelp',
  subdirection: 'executorDefaultsTeamHelp',
};
const cliNames = new Map([['codex', 'Codex'], ['traex', 'TraeX'], ['claude', 'Claude Code'],
  ['antigravity', 'Antigravity'], ['opencode', 'OpenCode'], ['pi', 'Pi'], ['dsh', 'DeepSeek Harness']]);
export const executorCLIName = (id) => cliNames.get(id) || id;

export function labeledControl(label, control) {
  const field = make('label', '', label);
  control.setAttribute('aria-label', label);
  field.append(control);
  return field;
}

export function executorTypeOptions(t, select, shared = false) {
  if (shared) select.add(new Option(t('executorDefaultsSharedType'), ''));
  for (const [value, key] of executorTypes) select.add(new Option(t(key), value));
}

export function defaultsForEditing(value) {
  const defaults = structuredClone(value || {});
  if (!Object.hasOwn(defaults, 'cli')) return defaults;
  const { tiers, ...profile } = defaults;
  return { default: profile, ...(tiers && { tiers }) };
}

function slot(defaults, role, scene) {
  const scope = role ? defaults.roles?.[role] : defaults;
  return (scene ? scope?.scenes?.[scene] : scope) || {};
}

function writeSlot(defaults, role, scene, value) {
  const scope = role ? ((defaults.roles ??= {})[role] ??= {}) : defaults;
  const block = scene ? ((scope.scenes ??= {})[scene] ??= {}) : scope;
  for (const key of ['default', 'tiers']) {
    if (value[key] && Object.keys(value[key]).length) block[key] = value[key];
    else delete block[key];
  }
  if (scene && !Object.keys(block).length) delete scope.scenes[scene];
  if (scope.scenes && !Object.keys(scope.scenes).length) delete scope.scenes;
  if (role && !Object.keys(scope).length) delete defaults.roles[role];
  if (defaults.roles && !Object.keys(defaults.roles).length) delete defaults.roles;
}

function profileFields(t, profile, set, { tier = false, inheritedCLI, providers, setPicker }) {
  const element = make('div', 'workspace-form');
  const cli = make('button', 'picker-button');
  element.append(labeledControl(t('launchCLI'), cli));
  const controls = {};
  for (const [key, label] of [['model', 'model'], ['effort', 'launchReasoning'], ['speed', 'chatSpeed'],
    ['preset', 'executorProviderPreset'], ['recommendation', 'executorRecommendation']]) {
    const input = make(key === 'speed' ? 'select' : 'input');
    if (key === 'speed') {
      const speeds = new Set(['standard', 'fast', 'ultrafast', 'flex']);
      if (profile.speed) speeds.add(profile.speed);
      input.add(new Option(t('executorDefaultsInherit'), ''));
      for (const speed of speeds) input.add(new Option(speed, speed));
    } else {
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.maxLength = 128;
      input.placeholder = t('executorDefaultsInherit');
    }
    input.value = profile[key] || '';
    const field = labeledControl(t(label), input);
    controls[key] = { input, field };
    input.addEventListener(key === 'speed' ? 'change' : 'input', () => {
      const value = input.value.trim();
      if (value) profile[key] = value;
      else delete profile[key];
      set(profile);
    });
    element.append(field);
  }
  function update() {
    const inherited = inheritedCLI();
    const options = [{ value: '', label: inherited
      ? t('executorDefaultsInheritCLI', { cli: executorCLIName(inherited) }) : t('executorDefaultsInherit') }];
    for (const item of providers) {
      options.push({ value: item.id, label: executorCLIName(item.id),
        detail: item.available === false ? t('executorDefaultsCLINotInstalled')
          : item.executorVerifiedLaunch === false ? t('executorVerificationUnavailable') : '' });
    }
    if (profile.cli && !options.some(({ value }) => value === profile.cli)) {
      options.push({ value: profile.cli, label: executorCLIName(profile.cli), detail: t('executorDefaultsCLINotInstalled') });
    }
    setPicker(cli, t('launchCLI'), options, profile.cli || '', chooseCLI, { wrap: true });
    const provider = profile.cli || inherited;
    for (const [key, { field, input }] of Object.entries(controls)) {
      if (key === 'speed' || key === 'recommendation') field.hidden = provider !== 'codex' && !profile[key];
      if (key === 'preset') field.hidden = !['traex', 'claude', 'opencode'].includes(provider) && !profile[key];
      input.disabled = !tier && !profile.cli;
    }
  }
  function chooseCLI(value) {
    if (value) {
      profile = { cli: value };
      for (const { input } of Object.values(controls)) input.value = '';
    } else if (tier) {
      delete profile.cli;
    } else {
      profile = {};
      for (const { input } of Object.values(controls)) input.value = '';
    }
    set(profile);
    update();
  }
  update();
  return { element, update };
}

export function directionDefaultsEditor({
  t, name, scene, defaults, previewRole, previewTier, effectiveCLI, providers, setPicker, recommendation, save, back, reload,
}) {
  const form = make('form', 'workspace-form executor-defaults-editor');
  const heading = make('h3', '', t('executorDefaultsEditTitle', { name }));
  heading.tabIndex = -1;
  const fields = make('fieldset', 'workspace-form');
  const scope = make('select');
  executorTypeOptions(t, scope, true);
  const help = make('p', 'sheet-note');
  help.id = 'executor-defaults-scope-help';
  scope.setAttribute('aria-describedby', help.id);
  const controls = make('div', 'workspace-form');
  const error = make('p', 'message-error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  const submit = make('button', 'primary', t('executorDefaultsSave'));
  submit.type = 'submit';
  const cancel = button(t('cancel'), 'plain', back);
  const refresh = button(t('executorDefaultsReload'), 'secondary', reload);
  refresh.hidden = true;
  const clear = button(t('executorDefaultsClearSlot'), 'plain', () => {
    writeSlot(defaults, scope.value, scene, {});
    paint();
    scope.focus();
  });
  const specific = slot(defaults, previewRole, scene);
  scope.value = recommendation || specific.default || specific.tiers ? previewRole : '';
  if (recommendation && dispatchTiers.includes(previewTier)) {
    writeSlot(defaults, previewRole, scene, {
      ...specific, tiers: { ...specific.tiers, [previewTier]: { ...recommendation } },
    });
    fields.append(make('p', 'sheet-note', t('executorModelDialDraft', { tier: dispatchTierLabel(previewTier) })));
  }
  fields.append(labeledControl(t('executorDefaultsRole'), scope), help, controls, clear);
  form.append(heading, fields, error, sheetActions(cancel, refresh, submit));

  function paint() {
    help.textContent = t(executorScopeHelp[scope.value]);
    const stored = slot(defaults, scope.value, scene);
    const value = { default: stored.default, tiers: stored.tiers };
    const showClear = () => { clear.hidden = !value.default && !value.tiers; };
    const commit = () => {
      writeSlot(defaults, scope.value, scene, value);
      showClear();
    };
    const tiers = make('details', 'workspace-form executor-defaults-tiers');
    tiers.open = Boolean(recommendation);
    tiers.append(make('summary', '', t('executorDefaultsTiers')));
    const editors = [];
    const base = profileFields(t, { ...value.default }, (next) => {
      value.default = next.cli ? next : undefined;
      commit();
      for (const editor of editors) editor.update();
    }, { inheritedCLI: () => effectiveCLI, providers, setPicker });
    for (const tier of dispatchTiers) {
      const group = make('fieldset', 'workspace-form');
      const editor = profileFields(t, { ...value.tiers?.[tier] }, (next) => {
        const changes = { ...value.tiers };
        if (Object.keys(next).length) changes[tier] = next;
        else delete changes[tier];
        value.tiers = Object.keys(changes).length ? changes : undefined;
        commit();
      }, { tier: true, inheritedCLI: () => value.default?.cli || effectiveCLI, providers, setPicker });
      editors.push(editor);
      group.append(make('legend', '', dispatchTierLabel(tier)), editor.element);
      tiers.append(group);
    }
    showClear();
    controls.replaceChildren(base.element, tiers);
  }

  scope.addEventListener('change', paint);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    fields.disabled = submit.disabled = cancel.disabled = true;
    refresh.hidden = true;
    error.hidden = true;
    try {
      await save(Object.keys(defaults).length ? defaults : null);
    } catch (failure) {
      const conflict = failure.status === 409 && /defaults changed/i.test(failure.message);
      error.textContent = conflict ? t('executorDefaultsConflict') : failure.message;
      error.hidden = false;
      refresh.hidden = !conflict;
      fields.disabled = cancel.disabled = false;
      submit.disabled = conflict;
    }
  });
  paint();
  return { form, heading };
}
