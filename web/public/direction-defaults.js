import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTierLabel, dispatchTiers } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';

const clis = [['', ''], ['codex', 'Codex'], ['traex', 'TraeX'], ['claude', 'Claude Code'],
  ['antigravity', 'Antigravity'], ['opencode', 'OpenCode'], ['pi', 'Pi'], ['dsh', 'DeepSeek Harness']];
const optional = (value) => value.trim() || undefined;

export function directionDefaultsForm({ t, read, save, close }) {
  const form = make('form', 'workspace-form');
  const status = make('p', 'sheet-note', t('loadingAgentLaunchOptions'));
  status.setAttribute('role', 'status');
  const fields = make('fieldset', 'workspace-form');
  fields.disabled = true;
  const cli = make('select');
  for (const [value, name] of clis) cli.add(new Option(name || t('executorDefaultsInherit'), value));
  const role = make('select');
  for (const [value, label] of [['', 'executorDefaultsBothRoles'], ['subdirection', 'addSubdirection'], ['executor', 'dispatchExecutor']]) {
    role.add(new Option(t(label), value));
  }
  const scene = control();
  scene.placeholder = t('executorDefaultsNoScene');
  scene.pattern = '[a-z0-9][a-z0-9_\\-]{0,39}';
  scene.maxLength = 40;
  const suggestions = make('datalist');
  suggestions.id = 'owner-executor-scenes';
  scene.setAttribute('list', suggestions.id);
  const model = control();
  const preset = control();
  const recommendation = control();
  const rows = dispatchTiers.map((tier) => ({
    tier, model: control(), effort: control(), speed: make('select'),
  }));
  const tiers = make('details', 'workspace-form');
  tiers.append(make('summary', '', t('executorDefaultsTiers')));
  for (const row of rows) {
    const group = make('fieldset', 'workspace-form');
    group.append(make('legend', '', dispatchTierLabel(row.tier)),
      labeled('model', row.model), labeled('launchReasoning', row.effort), labeled('chatSpeed', row.speed));
    for (const value of ['', 'standard', 'fast', 'ultrafast']) {
      row.speed.add(new Option(value || t('executorDefaultsInherit'), value));
    }
    tiers.append(group);
  }
  const submit = make('button', 'primary', t('executorDefaultsSave'));
  submit.type = 'submit';
  submit.disabled = true;
  const reload = button(t('executorDefaultsReload'), 'secondary', load);
  reload.hidden = true;
  fields.append(labeled('executorDefaultsRole', role), labeled('executorScene', scene), suggestions,
    labeled('launchCLI', cli), labeled('model', model), labeled('executorProviderPreset', preset),
    labeled('executorRecommendation', recommendation), tiers);
  form.append(fields, status, sheetActions(button(t('cancel'), 'plain', close), reload, submit));
  let revision;
  let settings;
  let currentRole = '';
  let currentScene = '';

  function control() {
    const input = make('input');
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 128;
    input.placeholder = t('executorDefaultsInherit');
    return input;
  }

  function labeled(key, input) {
    const label = make('label', '', t(key));
    input.setAttribute('aria-label', t(key));
    label.append(input);
    return label;
  }

  function controls() {
    model.disabled = !cli.value;
    preset.parentElement.hidden = !['traex', 'claude', 'opencode'].includes(cli.value);
    recommendation.parentElement.hidden = cli.value !== 'codex';
    tiers.hidden = !cli.value;
    for (const row of rows) {
      row.speed.parentElement.hidden = cli.value !== 'codex';
    }
  }

  function paintSlot() {
    const scope = currentRole ? settings.roles?.[currentRole] : settings;
    const block = currentScene ? scope?.scenes?.[currentScene] : scope;
    const saved = block?.default;
    cli.value = saved?.cli || '';
    for (const [key, input] of Object.entries({ model, preset, recommendation })) input.value = saved?.[key] || '';
    for (const row of rows) {
      const tier = block?.tiers?.[row.tier];
      for (const key of ['model', 'effort', 'speed']) row[key].value = tier?.[key] || '';
    }
    const scenes = new Set([...Object.keys(settings.scenes || {}), ...Object.keys(scope?.scenes || {})]);
    suggestions.replaceChildren(...[...scenes].sort().map((value) => new Option(value)));
    controls();
  }

  function saveSlot() {
    const changes = {};
    for (const row of rows) {
      const next = { model: optional(row.model.value), effort: optional(row.effort.value),
        speed: cli.value === 'codex' ? optional(row.speed.value) : undefined };
      if (Object.values(next).some(Boolean)) changes[row.tier] = next;
    }
    const profile = cli.value ? { cli: cli.value, model: optional(model.value),
      ...(!preset.parentElement.hidden && { preset: optional(preset.value) }),
      ...(!recommendation.parentElement.hidden && { recommendation: optional(recommendation.value) }) } : undefined;
    const scope = currentRole ? (settings.roles ??= {})[currentRole] ??= {} : settings;
    const block = currentScene ? (scope.scenes ??= {})[currentScene] ??= {} : scope;
    if (profile) block.default = profile; else delete block.default;
    if (profile && Object.keys(changes).length) block.tiers = changes; else delete block.tiers;
    if (currentScene && !Object.keys(block).length) delete scope.scenes[currentScene];
    if (scope.scenes && !Object.keys(scope.scenes).length) delete scope.scenes;
    if (currentRole && !Object.keys(scope).length) delete settings.roles[currentRole];
    if (settings.roles && !Object.keys(settings.roles).length) delete settings.roles;
  }

  async function load() {
    fields.disabled = submit.disabled = true;
    reload.hidden = true;
    try {
      const { revision: current, defaults } = await read();
      revision = current;
      settings = defaults?.cli ? { default: { cli: defaults.cli, model: defaults.model }, tiers: defaults.tiers }
        : defaults || {};
      paintSlot();
      status.textContent = t('executorDefaultsAvailability');
      fields.disabled = submit.disabled = false;
    } catch (error) {
      status.textContent = error.message;
      reload.hidden = false;
    }
  }

  function switchSlot() {
    if (!scene.reportValidity()) return;
    saveSlot();
    currentRole = role.value;
    currentScene = scene.value;
    paintSlot();
  }

  cli.addEventListener('change', controls);
  role.addEventListener('change', switchSlot);
  scene.addEventListener('change', switchSlot);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    saveSlot();
    const defaults = Object.keys(settings).length ? settings : null;
    fields.disabled = submit.disabled = true;
    try {
      await save({ revision, defaults });
      close();
    } catch (error) {
      status.textContent = error.message;
      reload.hidden = false;
      fields.disabled = submit.disabled = false;
    }
  });
  void load();
  return form;
}
