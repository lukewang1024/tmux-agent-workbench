export function permissionOptions(t, extended = true) {
  return [
    { value: 'default', label: t('launchCliDefault') },
    ...(extended ? [
      { value: 'ask', label: t('launchAsk') },
      { value: 'auto', label: t('launchAuto') },
    ] : []),
    { value: 'yolo', label: 'YOLO' },
  ];
}

export function mountMachineCliDefaults(section, { t, api, setPicker, machines, canEdit }) {
  const node = section.querySelector('#machine-cli-defaults-node');
  const status = section.querySelector('#machine-cli-defaults-status');
  const endpoint = '/api/direction-cli-defaults';
  const roles = ['agent', 'permission'];
  let generation = 0;
  let providers = [];
  let settings;
  let loadedMachine;
  let loadedState;

  const editors = Object.fromEntries(roles.map((role) => {
    const form = section.querySelector('#machine-' + role + '-default-form');
    const cli = form.querySelector('.picker-button');
    const note = form.querySelector('[role=status]');
    const save = form.querySelector('button[type=submit]');
    const permission = role === 'permission';
    const cliLabel = t(permission ? 'machinePermission' : 'machineAgentDefault');

    function render(message = '') {
      const preference = settings?.[role];
      form.hidden = !preference;
      if (!preference) return;
      const current = permission ? preference.mode : preference.cli || '';
      const options = permission ? permissionOptions(t, !!settings.agent) : [
        { value: '', label: t('machineAutomatic') },
        ...providers.filter((provider) => provider.managed !== false).map(({ id, name }) => ({ value: id, label: name })),
      ];
      if (current && !options.some(({ value }) => value === current)) {
        options.push({ value: current, label: current, disabled: true });
      }
      setPicker(cli, cliLabel, options, current, () => { save.disabled = cli.value === current; }, { wrap: true });
      save.disabled = true;
      note.textContent = message || preference.issue || '';
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!canEdit() || !settings?.[role] || save.disabled) return;
      const expected = generation;
      const machine = node.value;
      const revision = settings[role].revision;
      const chosen = cli.value || null;
      cli.disabled = save.disabled = true;
      try {
        const stored = await api(endpoint, 'POST', { node: machine, role, ...(permission ? { mode: chosen } : { cli: chosen }), revision });
        if (generation !== expected) return;
        settings[role] = stored;
        render(t(permission ? 'machinePermissionSaved' : 'machineCliDefaultSaved'));
        if (section.closest('dialog')?.open) cli.focus({ preventScroll: true });
      } catch (error) {
        if (generation !== expected) return;
        const latest = await read(machine).catch(() => null);
        if (generation !== expected) return;
        settings[role] = latest?.machineCliDefaults?.[role];
        render(error.message);
      }
    });
    return [role, { render }];
  }));

  const read = (machine) => api(endpoint + '?' + new URLSearchParams({ node: machine }));

  async function load() {
    const selected = node.value;
    const machine = machines().find(({ id }) => id === selected);
    loadedMachine = selected;
    loadedState = machine?.state;
    const expected = ++generation;
    settings = undefined;
    providers = [];
    for (const role of roles) editors[role].render();
    if (loadedState !== 'online') {
      status.textContent = t(machine ? 'machineOwnerDefaultOffline' : 'loadingAgentLaunchOptions');
      return;
    }
    status.textContent = t('loadingAgentLaunchOptions');
    try {
      const result = await read(selected);
      if (generation !== expected) return;
      if (!result.machineCliDefaults) {
        status.textContent = t('machineOwnerDefaultUpdate');
        return;
      }
      if (result.machineCliDefaults.error) {
        status.textContent = result.machineCliDefaults.error;
        return;
      }
      settings = result.machineCliDefaults;
      providers = result.providers || [];
      status.textContent = settings.agent ? '' : t('machineOwnerDefaultUpdate');
      for (const role of roles) editors[role].render();
    } catch (error) {
      if (generation === expected) status.textContent = error.message;
    }
  }

  function syncCatalog(reload = false) {
    if (section.hidden || !section.closest('dialog')?.open) return;
    const choices = machines().map(({ id, name, state }) => ({
      value: id, label: name, ...(state !== 'online' && { detail: t('machineOwnerDefaultOffline') }),
    }));
    setPicker(node, t('machine'), choices, node.value || 'local', load, { wrap: true });
    const state = machines().find(({ id }) => id === node.value)?.state;
    if (reload || node.value !== loadedMachine || state !== loadedState) load();
  }

  function refresh() {
    section.hidden = !canEdit();
    if (section.hidden) {
      generation++;
      settings = undefined;
    } else syncCatalog(true);
  }

  return { refresh, syncCatalog };
}
