import { button, make, sheetActions, systemMessageCard } from './dom.js?v=WORKBENCH_CACHE_VERSION';

function nativeQuestion(panel, question, { t, openTerminal, answer, discardReview, isCurrent }) {
  const item = { id: question.id, index: question.index, revision: question.revision, review: question.review?.token,
    enabled: false, connected: false, submitting: false };
  const final = question.index + 1 === question.total;
  const typing = typeof question.draft === 'string';
  const terminalDraft = typing && Boolean(question.draft);
  const terminalReview = final && terminalDraft && question.total > 1;
  let confirmation = question.review;
  let writeIn = typing || typeof confirmation?.action?.text === 'string';
  const form = systemMessageCard(make('form', 'chat-question-form'), 'attention');
  form.setAttribute('aria-label', t('agyQuestions'));
  const progress = make('p', 'chat-question-rule', t('agyQuestionStep', { current: question.index + 1, total: question.total }));
  const field = make('fieldset', 'chat-question-field');
  field.append(make('legend', '', question.text));
  const options = [];
  function control(element, name) {
    element.dataset.questionControl = name;
    return element;
  }
  const choices = make('div');
  choices.append(make('small', 'chat-question-rule', t(question.multiSelect ? 'agentQuestionMany' : 'agentQuestionOne')));
  question.options.forEach((label, index) => {
    const row = make('label', 'chat-question-choice');
    const input = control(make('input'), 'option-' + index);
    input.name = 'agy-question-option';
    input.type = question.multiSelect ? 'checkbox' : 'radio';
    input.checked = question.selected.includes(index);
    options.push(input);
    row.append(input, make('span', 'chat-question-copy', label));
    choices.append(row);
    input.addEventListener('change', () => {
      if (question.multiSelect) void send({ kind: 'toggle', option: index });
      else update();
    });
  });
  if (question.custom) choices.append(make('p', 'chat-question-rule', t('agyQuestionExistingAnswer', { answer: question.custom })));
  const label = make('label', 'chat-question-copy', t('agyQuestionWriteIn'));
  const text = control(make('input', 'text-field'), 'write-in-text');
  text.type = 'text';
  text.value = question.draft ?? confirmation?.action?.text ?? question.custom ?? '';
  text.readOnly = terminalDraft;
  text.maxLength = 512;
  label.append(text);
  field.append(choices, label);
  if (terminalDraft) {
    const hint = make('small', 'chat-question-rule', t(terminalReview ? 'agyQuestionReviewInTerminal' : 'agyQuestionTerminalDraft'));
    hint.id = 'chat-question-terminal-draft';
    text.setAttribute('aria-describedby', hint.id);
    field.append(hint);
  }
  const error = make('span', 'message-error');
  error.setAttribute('role', 'status');
  const inUse = make('p', 'chat-question-rule', t('agyQuestionInUse'));
  inUse.hidden = question.writable;
  const review = make('div', 'chat-question-review');
  review.id = 'chat-question-review';
  if (confirmation) {
    review.append(make('p', '', t('agyQuestionReviewAnswers')));
    const list = make('ol');
    for (const { text, answers } of confirmation.items) {
      const row = make('li');
      row.append(make('strong', '', text), make('div', '', answers.length ? answers.join(', ') : t('agyQuestionSkipped')));
      list.append(row);
    }
    review.append(list);
  }

  function actionButton(key, label, handler) {
    return control(button(label, 'secondary', handler), key);
  }
  const terminal = actionButton('terminal', t('respondInTerminal'), openTerminal);
  const back = actionButton('back', t('agyQuestionBack'), () => {
    if (!typing && writeIn) {
      writeIn = false;
      update();
      write.focus();
    } else void send({ kind: 'back' });
  });
  const next = actionButton('next', t('agyQuestionNext'), () => send({ kind: 'next' }));
  const write = actionButton('write-in', t('agyQuestionWriteIn'), () => {
    writeIn = true;
    update();
    text.focus();
  });
  const skip = actionButton('skip', t('agyQuestionSkip'), () => propose({ kind: 'skip' }));
  const edit = actionButton('edit', t('agyQuestionContinueEditing'), () => {
    confirmation = null;
    item.review = null;
    discardReview(question.id);
    update();
    (writeIn ? text : field).focus();
  });
  const submit = control(make('button', 'primary'), 'submit');
  submit.type = 'submit';
  field.tabIndex = -1;
  form.append(progress, field, write, inUse, error, review, sheetActions(terminal, back, next, skip, edit, submit));
  panel.replaceChildren(form);

  function selection() {
    if (writeIn) return text.value.trim() ? { kind: 'submit', text: text.value } : null;
    if (question.multiSelect) return { kind: 'submit' };
    const option = options.findIndex((element) => element.checked);
    if (option >= 0) return { kind: 'submit', option };
    return question.custom ? { kind: 'submit', text: question.custom } : null;
  }
  function update() {
    const enabled = item.enabled && question.writable && !item.submitting;
    field.hidden = Boolean(confirmation);
    field.disabled = !enabled || Boolean(confirmation);
    choices.hidden = writeIn;
    label.hidden = !writeIn;
    terminal.disabled = !item.connected || item.submitting;
    back.hidden = Boolean(confirmation) || !(question.controls.back || !typing && writeIn);
    write.hidden = Boolean(confirmation) || writeIn;
    next.hidden = Boolean(confirmation) || !question.controls.next || writeIn;
    skip.hidden = Boolean(confirmation) || !question.controls.skip || writeIn;
    edit.hidden = !confirmation;
    for (const element of [back, write, next, skip, edit]) element.disabled = !enabled;
    review.hidden = !confirmation;
    if (confirmation) submit.setAttribute('aria-describedby', review.id);
    else submit.removeAttribute('aria-describedby');
    submit.disabled = !enabled || terminalReview || !(confirmation || selection());
    submit.textContent = t(confirmation ? 'agentQuestionSubmit' : final ? 'agyQuestionReview' : 'agyQuestionSelect');
  }
  item.update = (state) => {
    item.enabled = state.enabled;
    item.connected = state.connected;
    update();
  };
  async function send(action, receipt) {
    if (!isCurrent() || !item.enabled || !question.writable || item.submitting) return;
    item.focusControl = document.activeElement?.dataset.questionControl;
    item.submitting = true;
    error.textContent = '';
    update();
    try {
      await answer(question.id, action, question.revision, receipt);
    } catch (failure) {
      if (isCurrent()) {
        if (action.kind === 'toggle') options[action.option].checked = question.selected.includes(action.option);
        error.textContent = failure.message;
      }
    } finally {
      item.submitting = false;
      if (isCurrent()) update();
    }
  }
  function propose(action) {
    return send(final ? { kind: 'review', answer: action } : action);
  }
  form.addEventListener('input', update);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    if (confirmation) return void send({ kind: 'confirm', answer: confirmation.action, token: confirmation.token }, confirmation.receipt);
    const action = selection();
    if (action) void propose(action);
  });
  item.focus = (name) => {
    if (confirmation) return submit.focus();
    const target = [...form.querySelectorAll('[data-question-control]')].find((element) => element.dataset.questionControl === name
      && !element.disabled && !element.closest('[hidden], fieldset:disabled'));
    (target || field).focus();
  };
  return item;
}

export function mountChatQuestion(panel, { t, openTerminal, answer, discardReview }) {
  let current;
  function mount(question) {
    const form = systemMessageCard(make('form', 'chat-question-form'), 'attention');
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
  return (question, state, notice) => {
    panel.hidden = !question && !notice;
    if (!question) {
      if (notice && current?.notice !== notice) {
        const message = make('p', 'chat-question-rule', t(notice));
        message.setAttribute('role', 'status');
        panel.replaceChildren(message);
        if (notice === 'agyQuestionUnconfirmed') panel.append(button(t('respondInTerminal'), 'secondary', openTerminal));
      } else if (!notice && current) panel.replaceChildren();
      current = notice ? { notice } : null;
      return;
    }
    if (current?.id !== question.id || current?.revision !== question.revision || current?.review !== question.review?.token) {
      const active = document.activeElement;
      const focus = panel.contains(active) ? active.dataset.questionControl
        : active === document.body ? current?.focusControl : null;
      if (question.kind === 'antigravity') {
        const previous = current;
        const item = nativeQuestion(panel, question, { t, openTerminal, answer, discardReview, isCurrent: () => current === item });
        current = item;
        current.update(state);
        if (focus) {
          if (typeof question.draft === 'string' && focus === 'write-in') item.focus('write-in-text');
          else item.focus(previous?.index === item.index ? focus : '');
        }
        return;
      }
      current = mount(question);
    }
    current.update(state);
  };
}
