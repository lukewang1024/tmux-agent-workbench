import { make } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { executorCLIName } from './direction-defaults-editor.js?v=WORKBENCH_CACHE_VERSION';

const names = { deepseek: 'DeepSeek', gemini: 'Gemini' };
const executionNotes = {
  antigravity_persistent_thread: 'executorModelDialPersistentThread',
  baseline_replay_verified: 'executorModelDialBaselineReplay',
  c3_unfinalized: 'executorModelDialC3Unfinalized',
};

export function modelDialExecutionNotes(t, flags = []) {
  return flags.filter((flag) => Object.hasOwn(executionNotes, flag)).map((flag) => t(executionNotes[flag]));
}

export function modelDialMetrics(t, { model, effort, quality, cost, minutes }) {
  return t('executorModelDialOption', {
    model, effort, quality: quality.toFixed(2), cost: cost.toFixed(3), minutes: minutes.toFixed(2),
  });
}

function observation(t, row) {
  const item = make('li', 'workspace-form');
  const effort = row.effort !== row.display_effort
    ? t('executorModelDialRecordedEffort', { recorded: row.effort, label: row.display_effort })
    : row.effort;
  item.append(make('p', '', row.cost_usd == null
    ? t('executorModelDialMeasurementMissing', { model: row.label, effort })
    : modelDialMetrics(t, { model: row.label, effort, quality: row.quality,
      cost: row.cost_usd, minutes: row.minutes })));
  const status = row.hidden ? 'executorModelDialUnlisted' : row.issue === 'product_or_non_coding_evaluation'
    ? 'executorModelDialProduct' : row.cohort_size === 1 ? 'executorModelDialSingleObservation'
      : row.on_frontier ? 'executorModelDialOnFrontier' : row.on_frontier === false ? 'executorModelDialDominated' : '';
  const source = t(row.cost_coverage === 'estimated' ? 'executorModelDialEstimatedConnection'
    : 'executorModelDialConnection', { connection: row.connection });
  item.append(make('p', 'sheet-note', [source, status ? t(status) : '', ...modelDialExecutionNotes(t, row.execution_flags)]
    .filter(Boolean).join(' · ')));
  return item;
}

function runtimeOptions(t, catalog) {
  const cli = catalog.cli === 'gemini' ? 'Gemini CLI' : executorCLIName(catalog.cli);
  const item = make('div', 'workspace-form');
  const noCatalog = catalog.status === 'catalog_verified' ? 'executorModelDialNoFamilyModels'
    : catalog.status === 'effort_catalog_unavailable' ? 'executorModelDialPrelaunchUnavailable' : 'executorModelDialCatalog';
  item.append(make('b', '', cli));
  if (!catalog.models.length) {
    item.append(make('p', 'sheet-note', t(noCatalog)));
    return item;
  }
  const coverage = {
    incomplete: 'executorModelDialIncomplete',
    display_alias_only: 'executorModelDialDisplayOnly',
    unmeasured: 'executorModelDialUnmeasured',
  };
  for (const model of catalog.models) {
    const efforts = model.efforts.map((effort) => {
      const note = effort.coverage === 'measured'
        ? t(effort.references.every(({ external }) => external)
          ? 'executorModelDialExternalMeasurement' : 'executorModelDialMeasuredPair')
        : t(coverage[effort.coverage] || 'executorModelDialUnmeasured');
      return effort.effort + ' (' + note + ')';
    });
    item.append(make('p', '', model.id + ' · ' +
      (efforts.join(', ') || t('executorModelDialEffortsUnavailable'))));
  }
  return item;
}

export function modelDialFamilyCoverage(t, families, stale) {
  const overview = make('details', 'workspace-form');
  overview.append(make('summary', '', t('executorModelDialFamilyCoverage')));
  if (stale) overview.append(make('p', 'sheet-note', t('executorModelDialStale')));
  for (const [key, coverage] of Object.entries(families)) {
    if (!Object.hasOwn(names, key)) continue;
    const group = make('details', 'workspace-form');
    group.append(make('summary', '', names[key]));
    const published = make('details', 'workspace-form');
    const entries = make('ul', 'executor-defaults-list');
    entries.append(...coverage.published.map((row) => observation(t, row)));
    published.append(make('summary', '', t('executorModelDialPublished', { count: coverage.published.length })), entries);
    const available = make('details', 'workspace-form');
    available.append(make('summary', '', t('executorModelDialRuntimeCatalogs')),
      ...coverage.catalogs.map((catalog) => runtimeOptions(t, catalog)));
    group.append(published, available);
    overview.append(group);
  }
  return overview;
}
