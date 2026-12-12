import { button, make, sheetActions } from './dom.js?v=WORKBENCH_CACHE_VERSION';

export function mountChatQuestion(panel, { t, openTerminal, answer }) {
  let current;
  function mount(question) {
    const form = make('form', 'chat-question-form');
    form.setAttribute('aria-label', t('agentQuestions'));
    const choices = question.questions.map(({ text, multiSelect, options }, index) => {
      const field = make('fieldset', 'chat-question-field');
      field.append(make('legend', '', text));
      field.append(make('small', 'chat-question-rule', t(multiSelect ? 'agentQuestionMany' : 'agentQuestionOne')));
      const inputs = options.map(({ label, description }) => {
        const row = make('label', 'chat-question-choice');
        const input = document.createElement('input');
        input.name = 'question-' + index;
        input.type = multiSelect ? 'checkbox' : 'radio';
        const copy = make('span', 'chat-question-copy');
        copy.append(make('span', '', label));
        if (description) copy.append(make('small', '', description));
        row.append(input, copy);
        field.append(row);
        return input;
      });
      form.append(field);
      return { field, inputs };
    });
    const error = make('span', 'message-error');
    error.setAttribute('role', 'status');
    const terminal = button(t('respondInTerminal'), 'secondary', openTerminal);
    const submit = make('button', 'primary', t('agentQuestionSubmit'));
    submit.type = 'submit';
    form.append(error, sheetActions(terminal, submit));
    const item = { id: question.id, enabled: false, connected: false, submitting: false };
    const selections = () => choices.map(({ inputs }) => inputs.flatMap((input, index) => input.checked ? [index] : []));
    item.update = ({ enabled, connected }) => {
      item.enabled = enabled;
      item.connected = connected;
      for (const { field } of choices) field.disabled = !enabled || item.submitting;
      terminal.disabled = !connected || item.submitting;
      submit.disabled = !enabled || item.submitting || selections().some((selected) => !selected.length);
    };
    form.addEventListener('change', () => {
      error.textContent = '';
      submit.disabled = !item.enabled || item.submitting || selections().some((selected) => !selected.length);
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (current !== item || submit.disabled) return;
      item.submitting = true;
      item.update(item);
      error.textContent = '';
      try { await answer(question.id, selections()); }
      catch (failure) { if (current === item) error.textContent = failure.message; }
      finally {
        item.submitting = false;
        if (current === item) item.update(item);
      }
    });
    panel.replaceChildren(form);
    return item;
  }
  return (question, state) => {
    panel.hidden = !question;
    if (!question) {
      if (current) panel.replaceChildren();
      current = null;
      return;
    }
    if (current?.id !== question.id) current = mount(question);
    current.update(state);
  };
}
