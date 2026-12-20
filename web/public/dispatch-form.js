import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export const dispatchTiers = ['luna', 'terra', 'sol'];
export const dispatchTierLabel = (tier) => tier && tier[0].toUpperCase() + tier.slice(1);
export const dispatchTierOptions = dispatchTiers.map((value) => ({ value, label: dispatchTierLabel(value) }));
export const dispatchSourceLabel = (t, source = 'global') => t('dispatchSource-' + source);
export const dispatchProfileLabel = (profile) => profile
  ? [profile.cli, profile.model, profile.effort, profile.speed].filter(Boolean).join(' · ') : '';

export function dispatchForm({ task, hosts, t, setPicker, request, cancel, saved }) {
  const form = make('form', 'workspace-form');
  const machine = make('select');
  const executor = make('select');
  const tier = make('button', 'picker-button');
  const scene = make('input');
  scene.pattern = '[a-z0-9][a-z0-9_\\-]{0,39}';
  scene.maxLength = 40;
  scene.placeholder = t('executorDefaultsNoScene');
  const reason = make('textarea');
  const criteria = make('p', 'sheet-note');
  criteria.id = 'dispatch-tier-criteria';
  tier.setAttribute('aria-describedby', criteria.id);
  const override = make('input');
  const model = make('select');
  const effort = make('select');
  const speed = make('select');
  const overrideReason = make('textarea');
  const status = make('p', 'sheet-note');
  const description = make('div', 'workspace-form');
  const check = button(t('dispatchPreview'), 'secondary', () => send(true));
  const apply = make('button', 'primary', t('dispatchConfirm'));
  const overrideFields = make('div', 'workspace-form');
  const overrideToggle = make('label', 'dispatch-override');
  reason.required = true;
  reason.rows = overrideReason.rows = 2;
  reason.maxLength = overrideReason.maxLength = 1000;
  override.type = 'checkbox';
  overrideToggle.append(override, document.createTextNode(t('dispatchOverride')));
  status.setAttribute('role', 'status');
  apply.type = 'submit';
  const node = task.executor?.node ?? task.owner.node ?? 'local';
  let candidates = [];
  let models = [];
  let provider;
  let liveProfile;
  let generation = 0;
  let preview;
  let waiting = false;
  let requestId = crypto.randomUUID();

  function label(key, input) {
    const title = t(key);
    const field = make('label', '', title);
    input.setAttribute('aria-label', title);
    field.append(input);
    return field;
  }

  function options(control, choices, initial = control.value) {
    control.replaceChildren(...choices.map(({ value, name }) => {
      const option = make('option', '', name);
      option.value = value;
      return option;
    }));
    if (choices.some(({ value }) => value === initial)) control.value = initial;
  }

  function activeExecutor() { return candidates.find(({ thread }) => thread === executor.value); }

  function refresh() {
    const selected = activeExecutor();
    const isCodex = provider === 'codex';
    const canOverride = isCodex ? models.length > 0 : Boolean(liveProfile);
    machine.disabled = tier.disabled = reason.disabled = scene.disabled = waiting;
    executor.disabled = waiting || !candidates.length;
    override.disabled = waiting || !canOverride;
    overrideFields.hidden = !override.checked;
    for (const field of [model, effort, speed, overrideReason]) {
      field.disabled = waiting || !override.checked || (!isCodex && field !== overrideReason);
    }
    criteria.textContent = t('dispatchCriteria-' + tier.value);
    check.disabled = waiting || !selected || !reason.value.trim()
      || !scene.validity.valid || (override.checked && (!canOverride || (isCodex && (!model.value || !effort.value))
        || !overrideReason.value.trim()));
    apply.disabled = check.disabled || !preview?.ready;
  }

  function invalidate() {
    preview = undefined;
    requestId = crypto.randomUUID();
    description.replaceChildren();
    status.textContent = '';
    refresh();
  }

  function loadEfforts() {
    const levels = models.find(({ id }) => id === model.value)?.efforts ?? [];
    options(effort, levels.map((value) => ({ value, name: value })));
  }

  async function loadExecutors() {
    const current = ++generation;
    candidates = [];
    models = [];
    provider = liveProfile = undefined;
    override.checked = false;
    options(executor, []);
    invalidate();
    status.textContent = t('dispatchLoadingExecutors');
    try {
      const { executors } = await request('GET', { node: machine.value });
      if (current !== generation) return;
      candidates = executors;
      options(executor, [{ value: '', name: t('dispatchChooseExecutor') }, ...candidates.map(({ thread, title, pane }) => ({
        value: thread, name: [title, pane].filter(Boolean).join(' · '),
      }))], machine.value === (task.executor?.node ?? 'local') ? task.executor?.thread : '');
      status.textContent = candidates.length ? '' : t('dispatchNoExecutors');
    } catch (error) {
      if (current === generation) status.textContent = error.message;
    } finally {
      if (current === generation) refresh();
    }
  }

  async function send(isPreview) {
    if (isPreview ? check.disabled : apply.disabled) return;
    const target = activeExecutor();
    if (!target) return;
    const action = !task.executor ? 'assign'
      : target.thread === task.executor.thread && machine.value === (task.executor.node ?? 'local') ? 'resume' : 'reassign';
    waiting = true;
    status.textContent = '';
    refresh();
    try {
      const result = await request('POST', {
        node: machine.value, pane: target.pane, expectedThread: target.thread, revision: task.revision,
        tier: tier.value, reason: reason.value.trim(), action, preview: isPreview, requestId,
        ...(scene.value && { scene: scene.value }),
        ...(!isPreview && preview.plan.defaultsRevision !== undefined
          && { expectedDefaultsRevision: preview.plan.defaultsRevision }),
        ...(!isPreview && preview.selectionKey && { expectedSelection: preview.selectionKey }),
        ...(override.checked && {
          ...(provider === 'codex' ? { cli: provider, model: model.value, effort: effort.value, speed: speed.value } : liveProfile),
          overrideReason: overrideReason.value.trim(),
        }),
      });
      if (!isPreview) return saved(result);
      preview = result;
      models = result.models;
      provider = result.provider || result.actual?.cli || 'codex';
      liveProfile = result.actual;
      options(model, (provider !== 'codex' && liveProfile
        ? [{ id: liveProfile.model, label: liveProfile.model }] : models)
        .map(({ id, label }) => ({ value: id, name: label })), model.value || liveProfile?.model);
      if (provider === 'codex') {
        loadEfforts();
        if (!override.checked && liveProfile?.effort) effort.value = liveProfile.effort;
      } else options(effort, liveProfile?.effort ? [{ value: liveProfile.effort, name: liveProfile.effort }] : []);
      description.replaceChildren(
        make('p', 'sheet-note', t('dispatchRecommendation', { profile: dispatchProfileLabel(result.plan.recommended) })),
        make('p', 'sheet-note', t('dispatchSource', { source: dispatchSourceLabel(t, result.plan.source) })),
        make('p', 'sheet-note', t('dispatchObserved', { profile: dispatchProfileLabel(result.actual) || t('dispatchUnknown') })),
        make('p', 'sheet-note', t((result.queuesAssignment ?? action !== 'resume')
          ? 'dispatchSendsAssignment' : 'dispatchKeepsDelivery')),
      );
      apply.textContent = t('dispatchAction-' + action);
      status.textContent = result.issue || '';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      waiting = false;
      refresh();
    }
  }

  options(machine, hosts.map(({ id, name }) => ({ value: id, name })), node);
  options(speed, ['standard', 'fast', 'ultrafast', 'flex'].map((value) => ({ value, name: value })), 'standard');
  overrideFields.append(label('model', model), label('launchReasoning', effort),
    label('chatSpeed', speed), label('dispatchOverrideReason', overrideReason));
  form.append(label('subdirectionExecutionMachine', machine), label('dispatchExecutor', executor),
    label('dispatchTier', tier), criteria, label('executorScene', scene), label('dispatchReason', reason), overrideToggle,
    overrideFields, description, status, sheetActions(button(t('cancel'), 'plain', cancel), check, apply));
  setPicker(tier, t('dispatchTier'), dispatchTierOptions, 'terra', invalidate);
  machine.addEventListener('change', loadExecutors);
  model.addEventListener('change', loadEfforts);
  executor.addEventListener('change', () => {
    models = [];
    provider = liveProfile = undefined;
    override.checked = false;
    invalidate();
  });
  for (const field of [override, model, effort, speed]) field.addEventListener('change', invalidate);
  for (const field of [scene, reason, overrideReason]) field.addEventListener('input', invalidate);
  form.addEventListener('submit', (event) => { event.preventDefault(); send(false); });
  void loadExecutors();
  return form;
}
