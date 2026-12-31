const legacyCodexControls = ['permission', 'speed'];
const nativeReplacements = new Map([
  ['claude-trae', 'claude'],
  ['opencode-trae', 'opencode'],
  ['pi-trae', 'pi'],
]);

export function nativeLaunchProfile(profile) {
  const tool = nativeReplacements.get(profile?.tool);
  return tool ? { tool, preset: 'single' } : profile;
}

export function legacyLaunchFallback(options, target) {
  const providers = Array.isArray(options?.providers) ? options.providers : [];
  const first = providers.find((provider) => provider?.id && provider.available !== false
    && (target === 'agent' || provider.managed !== false));
  const fallback = (target === 'agent' ? options?.lastAgent : null) || { tool: first?.id };
  const native = nativeLaunchProfile(fallback);
  return native !== fallback ? native : undefined;
}

export function launchModels(provider, options) {
  if (Array.isArray(provider.models)) return provider.models;
  // Older connectors published the Codex catalog only at the top level.
  if (provider.id === 'codex' && provider.models == null && Array.isArray(options.models)) return options.models;
}

export function normalizeLaunchOptions(options) {
  const providers = [];
  for (const provider of Array.isArray(options?.providers) ? options.providers : []) {
    if (typeof provider?.id !== 'string' || !provider.id || provider.id === 'gemini'
        || nativeReplacements.has(provider.id) || provider.available === false) continue;
    const codex = provider.id === 'codex';
    const writable = provider.modelWritable !== false;
    const models = (writable ? launchModels(provider, options) || [] : []).filter((model) => typeof model?.id === 'string' && model.id
      && model.available !== false).map((model) => ({ ...model,
      label: typeof model.label === 'string' && model.label ? model.label : model.id,
      efforts: Array.isArray(model.efforts) ? model.efforts.filter((effort) => typeof effort === 'string') : [],
    }));
    providers.push({ ...provider, name: typeof provider.name === 'string' && provider.name ? provider.name : provider.id, models,
      managed: typeof provider.managed === 'boolean' ? provider.managed : codex,
      controls: Array.isArray(provider.controls) ? provider.controls : provider.controls == null && codex ? legacyCodexControls : [],
      ...((!writable || provider.id === 'dsh' && typeof provider.customModel !== 'boolean') && { customModel: false }),
    });
  }
  const result = { ...options, providers, models: providers.find(({ id }) => id === 'codex')?.models || [] };
  for (const key of ['lastAgent', 'lastDirection', 'lastExecutor']) {
    if (Object.hasOwn(result, key)) result[key] = nativeLaunchProfile(result[key]);
  }
  return result;
}

export const providerSupportsLaunch = (provider, target) => target === 'agent' || provider.managed;

export const validOwnerDefaultsRevision = (revision) => Number.isInteger(revision) && revision >= 0 && revision <= 0xffffffff;
export const validMachineDefaultsUpdate = ({ role, revision, cli, mode }) => validOwnerDefaultsRevision(revision)
  && (role === 'permission' ? cli === undefined && ['default', 'ask', 'auto', 'yolo'].includes(mode)
    : role === 'cli-permission' ? ['codex', 'traex', 'antigravity', 'claude', 'opencode'].includes(cli)
      && (cli === 'opencode' ? ['auto', 'default', 'inherit'] : ['default', 'ask', 'auto', 'yolo', 'inherit']).includes(mode)
    : ['agent', 'owner', 'executor'].includes(role) && mode === undefined
      && (cli === null || typeof cli === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(cli)));
