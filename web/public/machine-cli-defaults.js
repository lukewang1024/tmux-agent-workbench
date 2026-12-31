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

export function mountMachineCliDefaults(section, { t, api, setPicker, machine, settings, providers, canEdit, changed }) {
  const endpoint = '/api/direction-cli-defaults';
  for (const role of ['agent', 'permission']) {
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
      const revision = settings[role].revision;
      const chosen = cli.value || null;
      cli.disabled = save.disabled = true;
      try {
        const stored = await api(endpoint, 'POST', { node: machine, role, ...(permission ? { mode: chosen } : { cli: chosen }), revision });
        settings[role] = stored;
        changed();
        render(t(permission ? 'machinePermissionSaved' : 'machineCliDefaultSaved'));
        if (section.closest('dialog')?.open) cli.focus({ preventScroll: true });
      } catch (error) {
        const latest = await api(endpoint + '?' + new URLSearchParams({ node: machine })).catch(() => null);
        if (latest?.machineCliDefaults?.[role]) {
          settings[role] = latest.machineCliDefaults[role];
          changed();
        }
        render(error.message);
      }
    });
    render();
  }
}
