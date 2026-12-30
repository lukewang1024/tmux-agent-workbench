import { modelDialExecutionNotes, modelDialFamilyCoverage, modelDialMetrics } from './direction-modeldial.js?v=WORKBENCH_CACHE_VERSION';
import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTierOptions } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';
import { defaultsForEditing, directionDefaultsEditor, executorCLIName, executorScopeHelp, executorTypeOptions,
  labeledControl } from './direction-defaults-editor.js?v=WORKBENCH_CACHE_VERSION';

export function directionDefaultsForm({ t, nodeName, read, save, close, setPicker }) {
  const root = make('div', 'executor-defaults');
  const overview = make('section', 'workspace-form executor-defaults-overview');
  const role = make('select');
  executorTypeOptions(t, role);
  const tier = make('button', 'picker-button');
  const filters = make('div', 'executor-defaults-filters');
  filters.append(labeledControl(t('executorDefaultsPreviewType'), role), labeledControl(t('executorDefaultsPreviewTier'), tier));
  const roleHelp = make('p', 'sheet-note', t(executorScopeHelp[role.value]));
  roleHelp.id = 'executor-defaults-preview-help';
  role.setAttribute('aria-describedby', roleHelp.id);
  const note = make('p', 'sheet-note', t('executorDefaultsPreviewNode', { node: nodeName }));
  const status = make('p', 'sheet-note');
  status.setAttribute('role', 'status');
  const catalogNote = make('p', 'sheet-note', t('executorDefaultsCatalogUnavailable'));
  catalogNote.hidden = true;
  const families = make('div', 'workspace-form');
  const list = make('ul', 'executor-defaults-list');
  const retry = button(t('executorDefaultsReload'), 'secondary', () => void load());
  retry.hidden = true;
  const editButtons = new Map();
  overview.append(filters, roleHelp, note, status, catalogNote, families, list, sheetActions(retry, button(t('close'), 'plain', close)));
  root.append(overview);
  let settings;
  let scenes = [];
  let request;

  const zh = document.documentElement.lang.toLowerCase().startsWith('zh');
  const sceneName = (row) => row.id ? (zh ? row.label : row.label_en) || row.id : t('executorDefaultsDefaultScene');

  function previewError(issue) {
    if (!issue || issue === 'unsupported') return t('executorDefaultsPreviewUnavailable');
    if (/no current benchmark recommendation/i.test(issue)) return t('executorDefaultsNoRecommendation');
    return issue;
  }

  function rowDetails(row, pending) {
    if (pending) return make('p', 'sheet-note executor-defaults-profile', t('executorDefaultsCalculating'));
    const profile = row.effective?.profile;
    const evidenceIssue = row.modelDialIssue === 'desktop_evidence_insufficient'
      ? t('executorModelDialDesktopInsufficient') : '';
    if (!profile) return make('p', 'sheet-note executor-defaults-profile', evidenceIssue || previewError(row.issue));
    const option = (key, value) => {
      const pair = make('div');
      pair.append(make('dt', '', t(key)), make('dd', '', value || t('executorDefaultsUnspecified')));
      return pair;
    };
    const values = make('dl', 'executor-defaults-values');
    values.append(option('launchCLI', executorCLIName(profile.cli)), option('model', profile.model),
      option('launchReasoning', profile.effort), option('chatSpeed', profile.speed));
    const block = make('div', 'executor-defaults-profile');
    const source = row.effective.source === 'direction-scene' ? 'executorDefaultsSceneOverride'
      : row.effective.source === 'direction' ? (row.id ? 'executorDefaultsFromDirection' : 'executorDefaultsDirect')
        : row.effective.source === 'machine' ? 'dispatchSource-machine' : 'executorDefaultsFromGlobal';
    block.append(values, make('p', 'sheet-note executor-defaults-source', t(source)));
    if (row.effective.issue) block.append(make('p', 'sheet-note', row.effective.issue));
    if (evidenceIssue) block.append(make('p', 'sheet-note', evidenceIssue));
    return block;
  }

  function benchmarkDetails(row) {
    const details = make('details', 'executor-defaults-profile workspace-form');
    details.append(make('summary', '', t('executorModelDial')));
    if (row.modelDialStale) details.append(make('p', 'sheet-note', t('executorModelDialStale')));
    for (const ranking of row.modelDial) {
      const group = make('div', 'workspace-form');
      group.append(make('p', 'sheet-note', t('executorModelDialCoverage', {
        cli: executorCLIName(ranking.cli), measured: ranking.measured_pairs,
        advertised: ranking.advertised_pairs, floor: ranking.quality_floor,
      })));
      const issue = {
        catalog_unavailable: 'executorModelDialCatalog',
        no_evidence: 'executorModelDialNoEvidence',
        below_quality_floor: 'executorModelDialNoQuality',
        ambiguous_evidence: 'executorModelDialAmbiguous',
        single_model: 'executorModelDialSingleModel',
        single_configuration: 'executorModelDialSinglePair',
        incomparable_cohorts: 'executorModelDialIncomparable',
      }[ranking.issue];
      if (issue) group.append(make('p', 'sheet-note', t(issue)));
      if (ranking.options.some((option) => option.selectable === false)) {
        group.append(make('p', 'sheet-note', t('executorModelDialEvaluationOnly')));
      }
      for (const option of ranking.options) {
        const metrics = modelDialMetrics(t, { model: option.profile.model, effort: option.profile.effort,
          quality: option.quality, cost: option.cost_proxy, minutes: option.minutes_proxy });
        const source = t(option.native_evidence
          ? 'executorModelDialNative' : 'executorModelDialTransfer', { connection: option.connection });
        group.append(make('p', 'sheet-note', [source, ...modelDialExecutionNotes(t, option.execution_flags)].join(' · ')));
        if (row.modelDialStale || option.selectable === false) group.append(make('p', '', metrics));
        else group.append(button(metrics, 'secondary', () => openEditor(row, option.profile)));
      }
      for (const option of ranking.below_floor || []) {
        group.append(make('p', 'sheet-note', t('executorModelDialPairBelowFloor', {
          model: option.profile.model, effort: option.profile.effort, quality: option.quality.toFixed(2),
          floor: ranking.quality_floor, connection: option.connection,
        })));
      }
      details.append(group);
    }
    return details;
  }

  function paintRows(pending = false) {
    const focused = document.activeElement?.dataset.executorDefaultsEdit;
    editButtons.clear();
    list.replaceChildren(...scenes.map((row) => {
      const name = sceneName(row);
      const item = make('li', 'executor-defaults-row');
      const title = make('div', 'executor-defaults-row-title');
      title.append(make('h3', '', name));
      if (row.id) {
        if (row.saved) title.append(make('p', 'sheet-note', t('executorDefaultsSavedScene')));
        else if (row.id !== name) title.append(make('p', 'sheet-note', row.id));
      }
      const edit = button(t('executorDefaultsEdit'), 'plain', () => openEditor(row));
      edit.dataset.executorDefaultsEdit = row.id;
      edit.setAttribute('aria-label', t('executorDefaultsEditTitle', { name }));
      editButtons.set(row.id, edit);
      item.append(title, edit, rowDetails(row, pending));
      if (!pending && row.modelDial?.length) item.append(benchmarkDetails(row));
      return item;
    }));
    if (focused !== undefined) editButtons.get(focused)?.focus({ preventScroll: true });
  }

  async function load({ saved = false } = {}) {
    request?.abort();
    const next = new AbortController();
    request = next;
    status.textContent = t(saved ? 'executorDefaultsSaved' : 'executorDefaultsCalculating');
    retry.hidden = true;
    paintRows(true);
    try {
      const current = await read({ role: role.value, tier: tier.value }, next.signal);
      if (next.signal.aborted) return;
      settings = current;
      scenes = current.scenes || [{ id: '' }];
      catalogNote.hidden = current.sceneCatalogAvailable === true;
      const coverage = current.modelDialFamilies;
      families.replaceChildren(...(coverage ? [modelDialFamilyCoverage(t, coverage, current.modelDialStale)] : []));
      status.textContent = saved ? t('executorDefaultsSaved') : '';
      paintRows();
    } catch (error) {
      if (next.signal.aborted) return;
      status.textContent = error.status === 409 && /Update (the )?Workbench/i.test(error.message)
        ? t('executorDefaultsConnectorUpdate') : error.message;
      retry.hidden = false;
      families.replaceChildren();
      scenes = scenes.map(({ effective, modelDial, ...row }) => ({ ...row, issue: error.message }));
      paintRows();
    } finally {
      if (request === next) request = undefined;
    }
  }

  function openEditor(row, recommendation) {
    if (!settings) return;
    const pending = Boolean(request);
    request?.abort();
    const { revision, defaults } = settings;
    const returnToOverview = () => {
      root.replaceChildren(overview);
      editButtons.get(row.id)?.focus();
    };
    const { form, heading } = directionDefaultsEditor({
      t, name: sceneName(row), scene: row.id, defaults: defaultsForEditing(defaults), previewRole: role.value,
      effectiveCLI: ['machine', 'global'].includes(row.effective?.source) ? row.effective.profile.cli : undefined,
      providers: settings.executorProviders || [], setPicker, recommendation, previewTier: tier.value,
      back() {
        returnToOverview();
        if (pending) void load();
      },
      reload() {
        returnToOverview();
        void load();
      },
      async save(updated) {
        const saved = await save({ revision, defaults: updated });
        if (!root.isConnected) return;
        settings = { ...settings, ...saved };
        returnToOverview();
        void load({ saved: true });
      },
    });
    root.replaceChildren(form);
    heading.focus();
  }

  role.addEventListener('change', () => {
    roleHelp.textContent = t(executorScopeHelp[role.value]);
    void load();
  });
  setPicker(tier, t('executorDefaultsPreviewTier'), dispatchTierOptions, 'terra', () => void load());
  void load();
  return root;
}
