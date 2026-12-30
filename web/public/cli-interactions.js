import { make, button, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

// Keep unfinished answers in the current view. Never serialize form values
// into chat drafts, message history, URLs or a terminal command.
export function decisionForm(card, t, send) {
  const root = make('div', 'cli-fields');
  const groups = card.fields || [{ label: card.title, labels: card.options, required: true }];
  const readers = [];
  const submit = button(t(card.kind === 'permission' ? 'cliReview' : 'cliSubmit'), 'primary', () => {
    const answers = readers.map((read) => read());
    send(card.fields ? { action: 'answer', answers } : { action: 'answer', index: answers[0] }, submit);
  });
  function validate() {
    submit.disabled = readers.some((read, i) => {
      const value = read();
      return groups[i].required && (value == null || (Array.isArray(value) && !value.length)
        || (typeof value === 'string' && !value.trim()));
    });
  }
  if (card.fields) root.append(make('p', '', card.title));
  if (card.detail) root.append(make('pre', 'cli-detail', card.detail));
  for (const field of groups) {
    const group = make('fieldset', 'chat-question-field');
    group.append(make('legend', '', field.label + (field.required ? ' *' : '')));
    if (field.labels) {
      const multiple = field.type === 'array';
      const checked = new Set();
      const options = field.labels.map((label, index) => {
        const control = button(label, 'picker-button', () => {
          if (!multiple) checked.clear();
          if (checked.has(index)) checked.delete(index);
          else checked.add(index);
          options.forEach((el, i) => el.setAttribute('aria-pressed', String(checked.has(i))));
          validate();
        });
        control.setAttribute('aria-pressed', 'false');
        return control;
      });
      if (multiple) group.append(make('small', '', t('agentQuestionMany')));
      group.append(...options);
      readers.push(() => multiple ? [...checked] : [...checked][0] ?? null);
    } else {
      const fieldInput = make('textarea', 'text-field');
      fieldInput.maxLength = 4000;
      fieldInput.rows = 2;
      fieldInput.setAttribute('aria-label', field.label);
      fieldInput.autocomplete = 'off';
      fieldInput.addEventListener('input', validate);
      group.append(fieldInput);
      readers.push(() => fieldInput.value);
    }
    root.append(group);
  }
  validate();
  const actions = sheetActions(button(t('cliDecline'), 'secondary', () => send({ action: 'cancel' })), submit);
  root.append(actions);
  return root;
}
