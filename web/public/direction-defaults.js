import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { dispatchTierLabel, dispatchTiers } from './dispatch-form.js?v=WORKBENCH_CACHE_VERSION';
import { defaultsForEditing, directionDefaultsEditor, executorCLIName, executorScopeHelp, executorTypeOptions,
  labeledControl } from './direction-defaults-editor.js?v=WORKBENCH_CACHE_VERSION';

export function directionDefaultsForm({ t, nodeName, read, save, close }) {
  const root = make('div', 'executor-defaults');
  const overview = make('section', 'workspace-form executor-defaults-overview');
  const role = make('select');
  executorTypeOptions(t, role);
  const tier = make('select');
  for (const value of dispatchTiers) tier.add(new Option(dispatchTierLabel(value), value));
  tier.value = 'terra';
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
  const list = make('ul', 'executor-defaults-list');
  const retry = button(t('executorDefaultsReload'), 'secondary', () => void load());
  retry.hidden = true;
  const editButtons = new Map();
  overview.append(filters, roleHelp, note, status, catalogNote, list, sheetActions(retry, button(t('close'), 'plain', close)));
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
    if (!profile) return make('p', 'sheet-note executor-defaults-profile', previewError(row.issue));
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
        : 'executorDefaultsFromGlobal';
    block.append(values, make('p', 'sheet-note executor-defaults-source', t(source)));
    return block;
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
      status.textContent = saved ? t('executorDefaultsSaved') : '';
      paintRows();
    } catch (error) {
      if (next.signal.aborted) return;
      status.textContent = error.status === 409 && /Update (the )?Workbench/i.test(error.message)
        ? t('executorDefaultsConnectorUpdate') : error.message;
      retry.hidden = false;
      scenes = scenes.map(({ effective, ...row }) => ({ ...row, issue: error.message }));
      paintRows();
    } finally {
      if (request === next) request = undefined;
    }
  }

  function openEditor(row) {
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
      effectiveCLI: row.effective?.profile?.cli,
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
  tier.addEventListener('change', () => void load());
  void load();
  return root;
}
