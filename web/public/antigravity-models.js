// Keep the original CLI preset IDs for launch; only the picker groups variants.
export function antigravityModelChoices(rows) {
  const models = new Map();
  const ids = new Set(rows.map(({ id }) => id));
  const levels = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  for (const { id, label } of rows) {
    if (!label) { models.set(id, { id, label: id, efforts: [] }); continue; }
    const match = /^(.*?) \((none|low|medium|high|xhigh|max)\)$/i.exec(label);
    const effort = match?.[2].toLowerCase();
    if (!effort || !id.endsWith('-' + effort)) {
      models.set(id, { id, label, efforts: [] });
      continue;
    }
    const base = id.slice(0, -effort.length - 1);
    // A standalone CLI model must stay selectable alongside its variants.
    if (ids.has(base)) {
      models.set(id, { id, label, efforts: [] });
      continue;
    }
    const model = models.get(base) || { id: base, label: match[1], presets: {}, effortLabelKey: 'thinkingLevel' };
    model.presets[effort] = id;
    models.set(base, model);
  }
  return [...models.values()].map((model) => {
    if (!model.presets) return model;
    const efforts = levels.filter((level) => Object.hasOwn(model.presets, level));
    return { ...model, efforts, defaultEffort: efforts.includes('high') ? 'high' : efforts[0] };
  });
}
