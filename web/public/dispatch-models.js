import { mountMachineCliDefaults, permissionOptions } from './machine-cli-defaults.js?v=WORKBENCH_CACHE_VERSION';
import { antigravityModelChoices } from './antigravity-models.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTiers } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';
import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

const endpoint = '/api/dispatch-models';
const known = { codex: 'Codex', traex: 'TraeX', antigravity: 'Antigravity', claude: 'Claude Code',
  opencode: 'OpenCode', pi: 'Pi', dsh: 'DeepSeek Harness' };
const choices = (rows) => rows.map((value) => ({ value, label: value }));
const equal = (a, b) => ['model', 'effort', 'speed'].every((k) => (a?.[k] || '') === (b?.[k] || ''));

export function mountDispatchModels(section, { api, t, setPicker, showSheet, closeSheet, toast, machines, canEdit }) {
  const node = section.querySelector('#dispatch-node');
  const defaults = section.querySelector('#dispatch-defaults');
  const host = section.querySelector('#dispatch-grid');
  const status = section.querySelector('#dispatch-status');
  const dialog = section.closest('dialog');
  let generation = 0;
  let loaded;
  let catalogKey;
  let unavailable = false;
  let data;
  const columns = Object.keys(known);
  let visible = false;
  const inherited = (cli, tier) => data?.policy?.[tier]?.cli === cli ? data.policy[tier] : null;
  const saved = (cli, tier) => data?.matrix?.cells[tier]?.[cli];
  const tierLabel = (tier) => t('launchTier-' + tier);
  const describe = (provider, profile) => {
    const model = provider?.models.find((entry) => entry.id === profile?.model);
    return [model?.label || profile?.model || t('launchCliDefault'), profile?.effort, profile?.speed].filter(Boolean);
  };

  defaults.addEventListener('click', () => {
    const editor = section.querySelector('template').content.firstElementChild.cloneNode(true);
    const source = data;
    const machine = node.value;
    mountMachineCliDefaults(editor, { t, api, setPicker, machine, canEdit, providers: source.providers,
      settings: source.machineCliDefaults, changed() { if (source === data) draw(); } });
    showSheet(t('machineCliDefaults') + ' · ' + node.textContent, [editor], { trigger: defaults });
  });

  function edit(trigger, provider, tier, issue) {
    const cli = trigger.dataset.cli;
    const before = saved(cli, tier);
    const base = inherited(cli, tier);
    const effective = before || base;
    const version = generation;
    const machine = node.value;
    const revision = data.matrix.revision;
    const form = make('div', 'workspace-form dispatch-editor');
    const preview = make('div', 'dispatch-preview');
    preview.setAttribute('aria-live', 'polite');
    const feedback = make('p', 'sheet-note');
    feedback.setAttribute('role', 'status');
    const cancel = button(t('cancel'), 'secondary', () => closeSheet());
    const save = button(t('matrixSave'), 'primary', commit);
    const reset = button(t('matrixReset'), 'plain', () => {
      restoring = !restoring;
      render();
    });
    reset.hidden = !before;
    const fields = make('div', 'workspace-form');
    const models = cli === 'antigravity' ? antigravityModelChoices(provider?.models || []) : provider?.models || [];
    let selected = models.find((m) => m.id === effective?.model || Object.values(m.presets || {}).includes(effective?.model));
    let effort = selected?.presets ? selected.efforts.find((e) => selected.presets[e] === effective?.model)
      : effective?.effort || '';
    let speed = effective?.speed || 'standard';
    let restoring = false;
    let busy = false;
    function next() {
      if (restoring) return null;
      if (!selected || issue || (cli === 'codex' && !effort)) return undefined;
      return { cli, model: selected.presets?.[effort] || selected.id, effort: selected.presets ? '' : effort,
        speed: cli === 'codex' ? speed : '' };
    }
    function compare() {
      const profile = next();
      const line = (key, value) => make('div', '', t(key) + ' · ' + describe(provider, value).join(' · '));
      preview.replaceChildren(line('matrixBefore', effective), profile === undefined
        ? make('div', '', issue || t('matrixChoose')) : line('matrixAfter', profile || base));
      save.disabled = busy || profile === undefined || (!restoring && !!before && equal(before, profile));
    }
    function field(key, options, value, update) {
      const label = make('label', '', t(key));
      const control = make('button', 'picker-button');
      setPicker(control, t(key), options, value, update, { selectFirst: false, wrap: true });
      label.append(control);
      fields.append(label);
    }
    function render() {
      fields.replaceChildren();
      reset.textContent = t(restoring ? 'matrixUndo' : 'matrixReset');
      if (!issue && !restoring) {
        field('model', models.map((m) => ({ value: m.id, label: m.label || m.id })), selected?.id || '', (value) => {
          selected = models.find((m) => m.id === value);
          effort = selected.efforts.includes(effort) ? effort : selected.defaultEffort ||
            (cli === 'codex' ? (selected.efforts.includes('medium') ? 'medium' : selected.efforts[0]) : '');
          render();
          fields.querySelector('button').focus({ preventScroll: true });
        });
        if (selected?.efforts.length) {
          const levels = choices(selected.efforts);
          if (!selected.presets && cli !== 'codex') levels.unshift({ value: '', label: t('launchCliDefault') });
          field('thinkingLevel', levels, effort, (value) => { effort = value; compare(); });
        }
        if (cli === 'codex') field('cliFeature_speed', choices(['standard', 'fast', 'ultrafast']), speed,
          (value) => { speed = value; compare(); });
      }
      compare();
    }
    async function commit() {
      if (busy || save.disabled || version !== generation) return;
      busy = true;
      fields.inert = reset.disabled = cancel.disabled = save.disabled = true;
      try {
        const matrix = await api(endpoint, 'POST', { node: machine, revision, cli, tier, profile: next() });
        if (form.isConnected && form.closest('dialog')?.open) closeSheet();
        if (version === generation) {
          data.matrix = matrix;
          draw();
          host.querySelector('[data-cli="' + cli + '"][data-tier="' + tier + '"]')?.focus({ preventScroll: true });
        }
        toast(t('matrixSaved'));
      } catch (error) {
        busy = false;
        fields.inert = reset.disabled = cancel.disabled = false;
        feedback.textContent = error.message;
        if (version === generation && dialog.open) {
          if (form.isConnected) closeSheet();
          await load();
        }
        toast(error.message);
      }
    }
    form.append(make('p', 'sheet-note', node.value && machines().find((m) => m.id === machine)?.name),
      fields, preview, feedback, sheetActions(reset, cancel, save));
    render();
    showSheet(tierLabel(tier) + ' × ' + known[cli], [form], { trigger });
  }

  const permissionLabel = (value) => permissionOptions(t).find((item) => item.value === value)?.label;
  function inheritedMode(provider) {
    const mode = data.machineCliDefaults.permission?.mode;
    return provider.permissionModes.includes(mode) ? mode : 'default';
  }
  function editPermission(trigger, provider) {
    const cli = provider.id;
    const machine = node.value;
    const source = data;
    const settings = data.machineCliDefaults;
    const { revision, modes } = settings.permissionOverrides;
    const current = modes[cli] || 'inherit';
    const form = make('div', 'workspace-form dispatch-editor');
    const picker = make('button', 'picker-button');
    const cancel = button(t('cancel'), 'secondary', () => closeSheet());
    const save = button(t('matrixSave'), 'primary', async () => {
      if (save.disabled || data !== source || !canEdit()) return;
      save.disabled = picker.disabled = cancel.disabled = true;
      try {
        settings.permissionOverrides = await api('/api/direction-cli-defaults', 'POST', {
          node: machine, role: 'cli-permission', cli, revision, mode: picker.value,
        });
        if (form.isConnected) closeSheet();
        if (data === source) draw();
        toast(t('machinePermissionSaved'));
      } catch (error) {
        if (form.isConnected) closeSheet();
        toast(error.message);
        if (data === source && dialog.open) load();
      }
    });
    save.disabled = true;
    const options = permissionOptions(t).filter(({ value }) => provider.permissionModes.includes(value));
    options.unshift({ value: 'inherit', label: t('matrixInheritMode') + ' · ' + permissionLabel(inheritedMode(provider)) });
    setPicker(picker, t('machinePermission'), options, current, () => { save.disabled = picker.value === current; });
    form.append(picker, make('p', 'sheet-note', t(cli === 'opencode' ? 'matrixOpenCodeMode' : 'machinePermissionHelp')),
      sheetActions(cancel, save));
    showSheet(known[cli] + ' · ' + t('machinePermission'), [form], { trigger });
  }

  function draw() {
    const settings = data?.machineCliDefaults;
    defaults.disabled = !(settings?.agent || settings?.permission);
    const mode = permissionOptions(t).find((p) => p.value === settings?.permission?.mode)?.label;
    defaults.textContent = [t('machineCliDefaults'), mode].filter(Boolean).join(' · ');
    host.setAttribute('aria-busy', String(!data && !unavailable));
    const table = make('table', 'dispatch-table');
    table.setAttribute('aria-label', t('dispatchModels'));
    const head = table.createTHead().insertRow();
    head.append(make('th', '', t('matrixTier')));
    for (const cli of columns) {
      const title = make('th', '', known[cli]);
      title.scope = 'col';
      const provider = data?.providers?.find((p) => p.id === cli);
      const configured = settings?.permissionOverrides?.modes?.[cli];
      const editable = provider?.permissionModes?.length && settings?.permissionOverrides && settings.permission;
      const effective = editable ? configured || inheritedMode(provider) : provider?.defaultPermission || 'default';
      const control = button(permissionLabel(effective), 'plain dispatch-permission', () => editPermission(control, provider));
      control.disabled = !editable;
      control.dataset.permissionCli = cli;
      const origin = editable ? t(configured ? 'matrixExplicit' : 'matrixInheritMode') : '';
      control.dataset.tooltip = [known[cli], t('machinePermission'), origin, permissionLabel(effective)].filter(Boolean).join(' · ');
      control.setAttribute('aria-label', control.dataset.tooltip);
      if (editable) control.append(make('span', '', configured ? ' •' : ' ↳'));
      const check = make('small', '', provider ? t(provider.executorVerifiedLaunch ? 'matrixVerified' : 'matrixUnverified')
        : data ? t('matrixMissing') : '');
      if (provider && !provider.executorVerifiedLaunch) check.dataset.tooltip = t('matrixVerificationHelp');
      title.append(make('small', '', settings?.agent?.cli === cli ? t('machineAgentDefault') : ''), control, check);
      if (!provider) control.style.visibility = 'hidden';
      head.append(title);
    }
    const body = table.createTBody();
    for (const tier of dispatchTiers) {
      const row = body.insertRow();
      const heading = make('th', '', tierLabel(tier));
      heading.scope = 'row';
      heading.append(make('small', '', t('matrixUse-' + tier)));
      row.append(heading);
      for (const cli of columns) {
        const provider = data?.providers?.find((p) => p.id === cli);
        if (!data?.matrix) {
          const empty = make('button', 'dispatch-cell dispatch-placeholder', unavailable ? '—' : '');
          empty.disabled = true;
          row.insertCell().append(empty);
          continue;
        }
        const explicit = saved(cli, tier);
        const profile = explicit || inherited(cli, tier);
        const issue = !provider ? t('matrixMissing') : !provider.models.length ? t('matrixEmpty') : '';
        const stale = !issue && profile?.model && !provider.models.some((m) => m.id === profile.model
          && (!profile.effort || m.efforts.includes(profile.effort)));
        const [model, ...detail] = describe(provider, profile);
        const cell = button('', 'dispatch-cell', () => edit(cell, provider, tier, issue));
        cell.dataset.cli = cli;
        cell.dataset.tier = tier;
        const source = t(explicit ? 'matrixExplicit' : profile ? 'matrixGlobal' : 'matrixDefault');
        cell.dataset.state = issue || stale ? 'unavailable' : explicit ? 'explicit' : 'inherited';
        cell.disabled = !!issue && !explicit;
        cell.append(make('strong', '', model), make('span', '', detail.join(' · ')), make('small', '', source));
        if (issue || stale) cell.append(make('small', 'dispatch-issue', issue || t('matrixStale')));
        cell.dataset.tooltip = [model, ...detail, source, issue || (stale ? t('matrixStale') : '')].filter(Boolean).join(' · ');
        cell.setAttribute('aria-label', [tierLabel(tier), known[cli], cell.dataset.tooltip].join(' · '));
        row.insertCell().append(cell);
      }
    }
    table.addEventListener('keydown', (event) => {
      const cell = event.target.closest('.dispatch-cell');
      if (!cell) return;
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns.length, ArrowDown: columns.length }[event.key];
      if (!delta) return;
      event.preventDefault();
      const cells = [...table.querySelectorAll('.dispatch-cell')];
      const current = cells.indexOf(cell);
      for (let i = current + delta; cells[i]; i += delta) {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          if (Math.floor(i / columns.length) !== Math.floor(current / columns.length)) break;
        }
        if (!cells[i].disabled) { cells[i].focus(); break; }
      }
    });
    table.addEventListener('focusin', ({ target }) => {
      if (target.matches('.dispatch-cell:focus-visible')) {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    });
    host.replaceChildren(table);
  }

  async function load() {
    const request = ++generation;
    const machine = machines().find((m) => m.id === node.value);
    loaded = [machine?.id, machine?.state].join('/');
    data = undefined;
    unavailable = machine?.state !== 'online';
    draw();
    if (unavailable) { status.textContent = t('machineOwnerDefaultOffline'); return; }
    status.textContent = t('loadingModelOptions');
    const query = '?' + new URLSearchParams({ node: machine.id });
    try {
      const result = await api(endpoint + query);
      if (request !== generation) return;
      data = result;
      status.textContent = '';
    } catch (error) {
      if (request !== generation) return;
      // Older nodes still expose their CLI and permission preferences.
      const result = await api('/api/direction-cli-defaults' + query).catch(() => null);
      if (request !== generation) return;
      data = result;
      unavailable = true;
      status.replaceChildren(error.message, button(t('peerRetry'), 'plain', load));
    }
    draw();
  }
  function syncCatalog() {
    if (section.hidden || !dialog.open) return;
    const list = machines();
    const current = list.find((m) => m.id === node.value) || list.find((m) => m.id === 'local') || list[0];
    const key = JSON.stringify(list.map((m) => [m.id, m.name, m.state]));
    if (catalogKey !== key) {
      catalogKey = key;
      setPicker(node, t('machine'), list.map((m) => ({ value: m.id, label: m.name })), current?.id, load);
    }
    if (visible && current && loaded !== [current.id, current.state].join('/')) load();
  }
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) syncCatalog();
  }, { root: section.closest('.settings-content') }).observe(section);
  return { syncCatalog, refresh() {
    generation++;
    loaded = data = undefined;
    unavailable = false;
    section.hidden = !canEdit();
    if (section.hidden) return;
    status.textContent = '';
    draw();
    syncCatalog();
  } };
}
