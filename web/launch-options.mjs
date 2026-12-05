const legacyCodexControls = ['permission', 'speed'];
const catalogOnly = new Set(['claude-trae', 'opencode-trae', 'pi-trae', 'dsh']);

export function launchModels(provider, options) {
  if (Array.isArray(provider.models)) return provider.models;
  // Older connectors published the Codex catalog only at the top level.
  if (provider.id === 'codex' && provider.models == null && Array.isArray(options.models)) return options.models;
}

export function normalizeLaunchOptions(options) {
  const providers = [];
  for (const provider of Array.isArray(options?.providers) ? options.providers : []) {
    if (typeof provider?.id !== 'string' || !provider.id || provider.id === 'gemini' || provider.available === false) continue;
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
      ...((!writable || catalogOnly.has(provider.id) && typeof provider.customModel !== 'boolean') && { customModel: false }),
    });
  }
  return { ...options, providers, models: providers.find(({ id }) => id === 'codex')?.models || [] };
}

export const providerSupportsLaunch = (provider, target) => target === 'agent' || provider.managed;
