import { media } from './workspace-layout.js?v=WORKBENCH_CACHE_VERSION';
import { glyph } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { shortcuts } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalKeys, terminalKeyInput, terminalTextInput } from './terminal-keys.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalLinks, terminalLinks } from './terminal-links.js?v=WORKBENCH_CACHE_VERSION';
import { TerminalViewport } from './terminal-viewport.js?v=WORKBENCH_CACHE_VERSION';
import { observeManualScroll } from './scrollable.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalZoom } from './terminal-zoom.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalSelection } from './terminal-selection.js?v=WORKBENCH_CACHE_VERSION';

const terminalFontSize = 13;
const sideTerminalFontSize = 14;
const minimumColumns = 24;
const mobileColumns = 24;
const minimumMobileFontSize = 11;
const minimumRows = 6;
const scrollbarWidth = 14;
const measurement = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1).getContext('2d')
  : document.createElement('canvas').getContext('2d');
const physicalKeys = new Map([
  ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
  ['Escape', 'Esc'], [' ', 'Space'],
  ...['Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Backspace', 'Tab', 'Enter'].map((key) => [key, key]),
]);

function decode(data) { return Uint8Array.from(atob(data), (character) => character.charCodeAt(0)); }

function legacyCopy(text) {
  const input = document.createElement('textarea');
  input.value = text;
  input.readOnly = true;
  input.style.cssText = 'position:fixed;inset:0 auto auto -10000px;opacity:0';
  document.body.append(input);
  try { input.select(); return document.execCommand('copy'); }
  finally { input.remove(); }
}

function setFontSize(xterm, size) {
  if (xterm.options.fontSize === size && xterm.element.style.fontSize) return;
  xterm.element.style.fontSize = size + 'px';
  xterm.options.fontSize = size;
}

function cellDimensions(xterm, size) {
  if (!measurement) return;
  // Use the DOM renderer's font sample and pixel rounding.
  measurement.font = size + 'px ' + xterm.options.fontFamily;
  const { width, fontBoundingBoxAscent, fontBoundingBoxDescent, actualBoundingBoxAscent, actualBoundingBoxDescent } = measurement.measureText('W');
  const ascent = fontBoundingBoxAscent ?? actualBoundingBoxAscent ?? size;
  const descent = fontBoundingBoxDescent ?? actualBoundingBoxDescent ?? size * .2;
  const height = Math.ceil((ascent + descent) * devicePixelRatio);
  if (width > 0 && height > 0) return { width, height: height / devicePixelRatio };
}

function gridCapacity({ surface, xterm, gutter }, size, cell = cellDimensions(xterm, size)) {
  if (!cell) return;
  const width = surface.clientWidth - (gutter ?? Math.max(scrollbarWidth, size * 3.5));
  return { cols: Math.floor(width / cell.width), rows: Math.floor(surface.clientHeight / cell.height) };
}

function fitGridFont(current, cols, rows, maxFontSize) {
  const { fit, xterm } = current;
  const hasMetrics = Boolean(cellDimensions(xterm, maxFontSize));
  const stepsPerPixel = hasMetrics ? 100 : 4;
  let smallest = stepsPerPixel;
  let largest = Math.floor(maxFontSize * stepsPerPixel);
  let fontSize = 1;
  // Measure candidate sizes away from the live renderer so viewport and
  // lease changes don't invalidate the terminal on every search step.
  while (smallest <= largest) {
    const candidate = Math.floor((smallest + largest) / 2);
    const size = candidate / stepsPerPixel;
    if (!hasMetrics) setFontSize(xterm, size);
    const dimensions = hasMetrics ? gridCapacity(current, size) : fit.proposeDimensions();
    if (dimensions && dimensions.cols >= cols && dimensions.rows >= rows) {
      fontSize = size;
      smallest = candidate + 1;
    } else largest = candidate - 1;
  }
  return fontSize;
}

function terminalTheme() {
  const colors = getComputedStyle(document.documentElement);
  const color = (role) => colors.getPropertyValue('--' + role).trim();
  const ansiColors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
  return {
    background: color('terminal'), foreground: color('terminal-ink'),
    cursor: color('terminal-caret'), cursorAccent: color('terminal'),
    selectionBackground: color('terminal-ink') + '66',
    selectionInactiveBackground: color('terminal-ink') + '66',
    ...Object.fromEntries(ansiColors.map((name, index) => [name, color('terminal-ansi-' + index)])),
  };
}

export class TerminalView {
  #current = null;
  #screen;
  #status;
  #control;
  #form;
  #input;
  #keys;
  #links;
  #fitButton;
  #copyButton;
  #selectedText;
  #widthHint;
  #auxButton;
  #touchMedia;
  #touchWasCapable;
  #auxVisible;
  #retryView;
  #fullscreenButton;
  #options;
  #root;

  constructor(root, options) {
    this.#options = options;
    this.#root = root;
    this.#screen = root.querySelector('[data-terminal-screen]');
    this.#widthHint = document.createElement('button');
    this.#widthHint.type = 'button';
    this.#widthHint.className = 'row-action terminal-width-hint';
    const warningMark = document.createElement('span');
    warningMark.textContent = '!';
    warningMark.setAttribute('aria-hidden', 'true');
    this.#widthHint.append(warningMark);
    this.#widthHint.setAttribute('data-tooltip-touch', '');
    this.#widthHint.setAttribute('data-tooltip-wide', '');
    this.#widthHint.hidden = true;
    const actions = root.querySelector('.terminal-actions');
    actions.prepend(this.#widthHint);
    this.#touchMedia = matchMedia(media.anyTouch);
    this.#touchWasCapable = this.#touchCapable();
    this.#auxVisible = this.#touchWasCapable;
    this.#auxButton = document.createElement('button');
    this.#auxButton.type = 'button';
    this.#auxButton.hidden = true;
    this.#auxButton.className = 'row-action terminal-aux-toggle';
    this.#auxButton.textContent = '⌨';
    this.#auxButton.setAttribute('data-tooltip-touch', '');
    this.#auxButton.addEventListener('click', () => {
      this.#auxVisible = !this.#auxVisible;
      this.#syncAux();
    });
    actions.insertBefore(this.#auxButton, root.querySelector('[data-terminal-fullscreen]'));
    root.addEventListener('keydown', (event) => {
      // Virtual keyboards commonly report Process/229 or no physical key code.
      if (!this.#screen.contains(event.target) && !this.#form.contains(event.target)) return;
      if (!event.isTrusted || event.isComposing || event.keyCode === 229 || !event.code
          || event.key === 'Unidentified' || event.key === 'Process') return;
      if (!this.#auxVisible) return;
      const wasForm = this.#form.contains(event.target);
      const current = this.#current;
      this.#auxVisible = false;
      if (wasForm) {
        // Let the current key complete before hiding its focused input.
        setTimeout(() => {
          if (this.#current !== current) return;
          const focused = this.#form.contains(document.activeElement);
          this.#syncAux();
          if (focused && current?.writable) current.xterm.focus();
        }, 0);
      } else this.#syncAux();
    }, true);
    this.#retryView = document.createElement('button');
    this.#retryView.type = 'button';
    this.#retryView.className = 'terminal-view-retry';
    this.#retryView.textContent = options.translate('terminalViewRetry');
    this.#retryView.hidden = true;
    this.#screen.before(this.#retryView);
    this.#retryView.addEventListener('click', () => {
      if (!this.#current) return;
      this.#current.viewBusy = false;
      this.#retryView.hidden = true;
      this.resume();
    });
    this.#status = root.querySelector('[data-terminal-state]');
    this.#control = root.querySelector('[data-terminal-control]');
    this.#links = root.querySelector('[data-terminal-links]');
    this.#fitButton = root.querySelector('[data-terminal-fit]');
    this.#copyButton = root.querySelector('[data-terminal-copy]');
    this.#copyButton.addEventListener('pointerdown', (event) => event.preventDefault());
    this.#copyButton.addEventListener('click', () => { void this.#copySelection(); });
    this.#fullscreenButton = root.querySelector('[data-terminal-fullscreen]');
    this.#form = root.querySelector('[data-terminal-form]');
    this.#input = this.#form.querySelector('input');
    this.#fullscreenButton.addEventListener('click', () => {
      this.#fullscreen(!root.hasAttribute('data-fullscreen'));
    });
    this.#fitButton.addEventListener('click', () => {
      if (this.#current) this.#zoom(this.#current, 1);
    });
    this.#keys = mountTerminalKeys(root.querySelector('.keys'), {
      translate: options.translate,
      retainsFocus: () => document.activeElement === this.#input
        || document.activeElement === this.#current?.xterm.textarea,
      onKey: (key, event, lock) => this.#customKey(key, event, lock),
    });

    this.#control.addEventListener('click', () => {
      if (this.#current?.writable) this.releaseInput();
      else this.takeInput(this.#current?.control);
    });
    this.#links?.addEventListener('click', () => {
      if (this.#current?.ready) options.showLinks(terminalLinks(this.#current.xterm), this.#links);
    });
    this.#input.addEventListener('input', (event) => {
      if (event.isTrusted) this.#activity();
    });
    this.#form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (event.isTrusted) this.#activity();
      if (this.#sendKeys(this.#input.value, true)) this.#input.value = '';
    });
    this.#form.addEventListener('pointerdown', (event) => {
      if (document.activeElement === this.#input && event.target.closest('button')) event.preventDefault();
    });
  }

  #touchCapable() {
    return navigator.maxTouchPoints > 0 || this.#touchMedia.matches;
  }

  #syncAux() {
    const current = this.#current;
    const available = this.#touchCapable();
    const visible = Boolean(available && this.#auxVisible && current?.writable && !current.release);
    this.#auxButton.hidden = !available || !current;
    this.#auxButton.setAttribute('aria-pressed', String(this.#auxVisible));
    const label = this.#options.translate(this.#auxVisible ? 'terminalHideTouchControls' : 'terminalShowTouchControls');
    this.#auxButton.setAttribute('aria-label', label);
    this.#auxButton.dataset.tooltip = label;
    this.#form.hidden = !visible;
    this.#form.parentElement.hidden = !visible;
    this.#keys.update(visible, current?.modifiers);
  }

  #setHint(key) {
    this.#widthHint.hidden = !key;
    if (!key) return;
    const text = this.#options.translate(key);
    this.#widthHint.setAttribute('aria-label', text);
    this.#widthHint.dataset.tooltip = text;
  }

  #fullscreen(enabled) {
    const button = this.#fullscreenButton;
    const label = this.#options.translate(enabled ? 'terminalExitFullscreen' : 'terminalFullscreen');
    this.#root.toggleAttribute('data-fullscreen', enabled);
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', label);
    button.dataset.tooltip = label;
    button.querySelector('use').setAttribute('href', enabled ? '#icon-collapse-diagram' : '#icon-expand-diagram');
  }

  updateTheme() {
    if (this.#current) this.#current.xterm.options.theme = terminalTheme();
  }

  takeInput(takeover) {
    const current = this.#current;
    if (!current || current.taking || current.release) return;
    if (current.writable) {
      this.#focusInput(current);
      return;
    }
    if (current.canControl === false) {
      current.takeOnReady = false;
      return;
    }
    if (current.control && (!takeover || current.control === 'busy')) {
      current.takeOnReady = false;
      return;
    }
    current.taking = current.ready && this.#send({ type: 'take', ...(takeover && { takeover }) });
    current.takeOnReady = !current.taking;
    if (current.taking) this.#paint('watching');
  }

  releaseInput() {
    const current = this.#current;
    if (!current) return;
    current.takeOnReady = false;
    current.sharedTakeWaiting = false;
    if (current.release) return current.release.promise;
    if (!current.writable && !current.taking) return;
    if (!this.#send({ type: 'release' })) return Promise.resolve(false);
    const pending = {};
    // Keep the release pending until the socket confirms it, even if chat stops waiting.
    pending.promise = new Promise((resolve) => {
      pending.resolve = resolve;
      pending.timeout = setTimeout(() => resolve(false), 5000);
    });
    current.release = pending;
    current.xterm.options.disableStdin = true;
    this.#paint(current.writable ? 'inputEnabled' : 'watching');
    return pending.promise;
  }

  #finishRelease(current, released) {
    if (!current.release) return;
    clearTimeout(current.release.timeout);
    current.release.resolve(released);
    current.release = null;
  }

  open(node, pane) {
    const key = node + '/' + pane.key;
    if (this.#current?.key === key) {
      this.updateAgentColor();
      return;
    }
    const fullscreen = this.#root.hasAttribute('data-fullscreen')
      && this.#current?.node === node && this.#current.pane.session === pane.session;
    this.close();
    if (fullscreen) this.#fullscreen(true);
    const xterm = new window.Terminal({
      cols: Math.max(1, pane.cols), rows: Math.max(1, pane.rows),
      fontSize: this.#options.sidePanel ? sideTerminalFontSize : terminalFontSize,
      fontFamily: getComputedStyle(this.#root).getPropertyValue('--mono').trim(),
      allowProposedApi: true,
      minimumContrastRatio: 4.5,
      cursorBlink: false, scrollback: 2000, theme: terminalTheme(), disableStdin: true, cursorInactiveStyle: 'outline',
    });
    const fit = new window.FitAddon.FitAddon();
    const current = { key, node, pane, xterm, fit, magnification: 1, writable: false, ready: false, modifiers: {} };
    this.#current = current;
    const overlay = document.createElement('div');
    overlay.className = 'terminal-initial';
    const spinner = document.createElement('span');
    spinner.className = 'operation-pending';
    spinner.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.setAttribute('role', 'status');
    label.textContent = this.#options.translate('terminalFitting');
    const show = document.createElement('button');
    show.type = 'button';
    show.className = 'row-action';
    show.textContent = this.#options.translate('terminalShowCurrentSize');
    show.hidden = true;
    current.initial = { overlay, spinner, label, show, written: false };
    show.addEventListener('click', () => this.#finishInitial(current));
    overlay.append(spinner, label, show);
    this.#screen.setAttribute('data-initializing', '');
    this.#screen.setAttribute('aria-busy', 'true');
    this.#screen.append(overlay);
    xterm.loadAddon(fit);
    xterm.loadAddon(new window.UnicodeGraphemesAddon.UnicodeGraphemesAddon());
    // tmux answers CSI 6 n itself, but also includes the query in control-mode output.
    // A second reply from xterm would be sent to the pane as keyboard input.
    xterm.parser.registerCsiHandler({ final: 'n' }, (params) => params.length === 1 && params[0] === 6);
    if (this.#options.sidePanel) this.#screen.tabIndex = 0;
    current.surface = this.#screen.appendChild(document.createElement('div'));
    current.surface.className = 'terminal-surface';
    xterm.open(current.surface);
    current.grid = xterm.element.querySelector('.xterm-screen');
    current.scrollbar = xterm.element.querySelector('.xterm-scrollable-element > .scrollbar.vertical');
    if (this.#links) mountTerminalLinks(xterm, this.#options.openLink, this.#options.translate('terminalLinkFollow'));
    current.viewport = new TerminalViewport(xterm, {
      lastVisibleRow: () => {
        if (!this.#screen.hasAttribute('data-fixed-grid') || this.#screen.hasAttribute('data-zoomed')) return xterm.rows - 1;
        const screen = this.#screen.getBoundingClientRect();
        const grid = current.grid.getBoundingClientRect();
        const rowHeight = grid.height / xterm.rows;
        return rowHeight ? Math.floor((screen.top + this.#screen.clientTop + this.#screen.clientHeight - grid.top) / rowHeight + .001) - 1 : xterm.rows - 1;
      },
      follow: () => {
        if (this.#screen.hasAttribute('data-fixed-grid') && !this.#screen.hasAttribute('data-zoomed')) this.#screen.scrollTop = this.#screen.scrollHeight;
      },
    });
    xterm.onData((data) => {
      if (this.#current !== current) return;
      if (current.pastingClipboard) this.#writeKeys(data, { literal: true });
      else this.#sendKeys(data);
    });
    xterm.onBinary((data) => {
      if (this.#current === current) this.#send({ type: 'input', data, binary: true });
    });
    const updateHistory = () => {
      if (this.#current !== current) return;
      const hasHistory = xterm.buffer.active.baseY > 0;
      if (this.#screen.hasAttribute('data-history') !== hasHistory) this.#screen.toggleAttribute('data-history', hasHistory);
    };
    xterm.onWriteParsed(updateHistory);
    xterm.onResize(updateHistory);
    xterm.onScroll(updateHistory);
    xterm.buffer.onBufferChange(updateHistory);
    xterm.element.addEventListener('paste', (event) => {
      if (!event.clipboardData) return;
      event.preventDefault();
      event.stopPropagation();
      this.#pasteText(current, event.clipboardData.getData('text/plain'));
    }, { capture: true });
    xterm.attachCustomKeyEventHandler((event) => this.#physicalKey(current, event));
    current.events = new AbortController();
    const options = { capture: true, signal: current.events.signal };
    this.#touchMedia.addEventListener('change', () => {
      const capable = this.#touchCapable();
      if (!capable) this.#auxVisible = false;
      else if (!this.#touchWasCapable) this.#auxVisible = true;
      this.#touchWasCapable = capable;
      this.#syncAux();
    }, { signal: current.events.signal });
    observeManualScroll(this.#screen, () => this.#activity(current), current.events.signal);
    // Browsers do not expose hardware-keyboard attachment. A software keyboard
    // shrinking the visual viewport is positive evidence that touch controls
    // are useful again after a physical keyboard was used or disconnected.
    window.visualViewport?.addEventListener('resize', () => {
      if (this.#current !== current || !this.#touchCapable() || this.#auxVisible
          || window.visualViewport.scale !== 1 || innerHeight - window.visualViewport.height < 120
          || (!this.#screen.contains(document.activeElement) && !this.#form.contains(document.activeElement))) return;
      this.#auxVisible = true;
      this.#syncAux();
    }, { signal: current.events.signal });
    this.#screen.addEventListener('pointerdown', (event) => {
      if (event.isTrusted && event.button === 0 && event.target.closest('.xterm-scrollable-element > .scrollbar')) {
        this.#activity(current);
      }
    }, options);
    for (const type of ['input', 'paste', 'keydown']) {
      this.#screen.addEventListener(type, (event) => {
        if (!event.isTrusted || !current.writable || current.release) return;
        if (type === 'keydown' && (event.metaKey || (event.key.length !== 1 && !physicalKeys.has(event.key)))) return;
        this.#activity(current);
      }, options);
    }
    const viewing = () => !current.writable || Boolean(current.release);
    xterm.onSelectionChange(() => {
      if (this.#current === current && viewing() && xterm.hasSelection()) {
        this.#selectedText = xterm.getSelection();
        this.#copyButton.hidden = !this.#selectedText;
      }
    });
    const selection = mountTerminalSelection(this.#screen, viewing, current.events.signal,
      () => current.xterm.modes.mouseTrackingMode !== 'none');
    document.addEventListener('keydown', (event) => {
      if (this.#current !== current || !viewing() || !(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'c') return;
      const selected = document.getSelection();
      const rows = current.grid.querySelector('.xterm-rows');
      const inRows = selected && !selected.isCollapsed && rows?.contains(selected.anchorNode) && rows.contains(selected.focusNode);
      const focused = document.activeElement;
      if (!this.#screen.contains(focused) && (!inRows || focused?.matches('input, textarea, select, [contenteditable="true"]'))) return;
      if (inRows) this.#selectedText = selected.toString();
      if (!this.#selectedText) return;
      event.preventDefault();
      event.stopPropagation();
      void this.#copySelection();
    }, { capture: true, signal: current.events.signal });
    document.addEventListener('pointerdown', (event) => {
      if (this.#current !== current || this.#copyButton.contains(event.target)) return;
      this.#selectedText = '';
      this.#copyButton.hidden = true;
    }, { capture: true, signal: current.events.signal });
    document.addEventListener('selectionchange', () => {
      if (this.#current !== current) return;
      const selected = document.getSelection();
      const rows = current.grid.querySelector('.xterm-rows');
      if (viewing() && selected && !selected.isCollapsed && rows?.contains(selected.anchorNode) && rows.contains(selected.focusNode)) {
        this.#selectedText = selected.toString();
        this.#copyButton.hidden = !this.#selectedText;
      }
      // A live repaint can remove selected text nodes. Keep the captured text
      // available until the user starts another gesture or leaves Viewing.
    }, { signal: current.events.signal });
    mountTerminalZoom(this.#screen, () => current.magnification,
      (size, point, previous) => this.#zoom(current, size, point, previous), current.events.signal,
      (pixels, clientX, clientY) => {
        const localHistory = !current.terminalMode && current.xterm.buffer.active.type === 'normal' && (viewing() || current.xterm.modes.mouseTrackingMode === 'none');
        if (localHistory && current.scrollNotice) { current.scrollNotice = false; this.#scheduleFit(current); }
        const kind = localHistory ? 'history' : current.exclusiveView ? 'exclusive' : 'legacy';
        if (current.scrollKind !== kind) { current.scrollPixels = 0; current.scrollKind = kind; }
        if (!localHistory && (viewing() || current.canControl === false)) {
          current.scrollNotice = true;
          this.#setHint(current.canControl === false ? 'terminalScrollViewOnly' : 'terminalScrollInputRequired');
          return;
        }
        current.scrollPixels = (current.scrollPixels || 0) + pixels;
        current.scrollPoint = { clientX, clientY };
        if (kind === 'exclusive') {
          const flush = () => {
            current.scrollTimer = undefined;
            if (this.#current !== current || current.scrollKind !== 'exclusive' || current.canControl === false) return;
            const bounds = current.grid.getBoundingClientRect();
            const rowHeight = bounds.height / current.xterm.rows;
            const lines = rowHeight && Math.min(4, Math.trunc(Math.abs(current.scrollPixels) / rowHeight));
            if (!lines || !bounds.width) return;
            const direction = current.scrollPixels < 0 ? 'up' : 'down';
            current.scrollPixels -= Math.sign(current.scrollPixels) * lines * rowHeight;
            const x = Math.max(0, Math.min(current.xterm.cols - 1, Math.floor((current.scrollPoint.clientX - bounds.left) / bounds.width * current.xterm.cols)));
            const y = Math.max(0, Math.min(current.xterm.rows - 1, Math.floor((current.scrollPoint.clientY - bounds.top) / bounds.height * current.xterm.rows)));
            this.#send({ type: 'scroll', direction, steps: lines, x, y });
            if (Math.abs(current.scrollPixels) >= rowHeight) current.scrollTimer = setTimeout(flush, 80);
          };
          if (!current.scrollTimer) current.scrollTimer = setTimeout(flush, 80);
          return;
        }
        if (current.scrollFrame) return;
        current.scrollFrame = requestAnimationFrame(() => {
          current.scrollFrame = undefined;
          if (this.#current !== current) return;
          if (!current.terminalMode && current.xterm.buffer.active.type === 'normal' && (viewing() || current.xterm.modes.mouseTrackingMode === 'none')) {
            const rowHeight = current.grid.offsetHeight / current.xterm.rows;
            const rows = rowHeight && Math.trunc(current.scrollPixels / rowHeight);
            if (rows) {
              current.scrollPixels -= rows * rowHeight;
              current.xterm.scrollLines(rows);
            }
          } else {
            const deltaY = current.scrollPixels;
            current.scrollPixels = 0;
            if (current.writable && !current.release && deltaY) {
              current.grid.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,
                deltaY, ...current.scrollPoint }));
            }
          }
        });
      }, () => current.viewport.userMoved(), selection, viewing);
    current.observer = new ResizeObserver(() => this.#scheduleFit(current));
    current.observer.observe(this.#screen);
    window.addEventListener('resize', () => this.#scheduleFit(current), { signal: current.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        current.suspended = true;
        clearTimeout(current.retry);
        clearTimeout(current.scrollTimer);
        current.scrollPixels = 0;
        current.socket?.close();
      } else {
        current.suspended = false;
        if (!current.viewBusy) this.resume();
      }
    }, { signal: current.events.signal });
    this.#scheduleFit(current);
    this.#paint('connecting');
    this.resume();
  }

  close({ preserveDraft = false } = {}) {
    const current = this.#current;
    if (!current) return;
    this.#current = null;
    this.#fullscreen(false);
    this.#fitButton.hidden = true;
    this.#screen.removeAttribute('data-zoomed');
    this.#screen.removeAttribute('data-initializing');
    this.#screen.removeAttribute('aria-busy');
    if (current.initial) { clearTimeout(current.initial.timer); clearTimeout(current.initial.measureRetry); cancelAnimationFrame(current.initial.frame); }
    this.#selectedText = '';
    this.#copyButton.hidden = true;
    this.#screen.removeAttribute('data-fixed-grid');
    this.#screen.removeAttribute('data-resize-pending');
    this.#screen.removeAttribute('data-responsive');
    this.#screen.removeAttribute('data-history');
    this.#root.removeAttribute('data-controlling');
    this.#screen.removeAttribute('data-tmux-mode');
    this.#setHint(null);
    this.#auxButton.hidden = true;
    this.#retryView.hidden = true;
    this.#keys.update(false);
    this.#form.hidden = true;
    this.#form.parentElement.hidden = true;
    if (this.#links) this.#links.disabled = true;
    this.#finishRelease(current, false);
    clearTimeout(current.retry);
    clearInterval(current.heartbeat);
    clearTimeout(current.resizeTimer);
    clearTimeout(current.resizeRetry);
    clearTimeout(current.scrollTimer);
    cancelAnimationFrame(current.fitFrame);
    cancelAnimationFrame(current.scrollFrame);
    current.events.abort();
    current.observer.disconnect();
    current.viewport.reset();
    current.socket?.close();
    current.xterm.dispose();
    if (!preserveDraft) this.#input.value = '';
    this.#screen.replaceChildren();
  }

  resume() {
    const current = this.#current;
    if (!current || document.hidden || current.viewBusy || !this.#options.available()
        || [WebSocket.OPEN, WebSocket.CONNECTING].includes(current.socket?.readyState)) return;
    clearTimeout(current.retry);
    this.#finishRelease(current, false);
    current.ready = current.writable = current.taking = false;
    current.panelResizable = undefined;
    current.control = current.canControl = current.programState = undefined;
    current.requestedSize = undefined;
    if (current.initial) {
      clearTimeout(current.initial.timer);
      clearTimeout(current.initial.measureRetry);
      cancelAnimationFrame(current.initial.frame);
      current.initial.timer = current.initial.measureRetry = current.initial.frame = undefined;
      current.initial.written = false;
      current.initial.overlay.hidden = false;
      current.initial.spinner.hidden = false;
      current.initial.show.hidden = true;
      current.initial.label.textContent = this.#options.translate('terminalFitting');
    }
    this.#paint('connecting');
    const url = new URL('/api/terminal', location.href);
    url.search = new URLSearchParams({ node: current.node, pane: current.pane.key, control: '1',
      ...(!current.sharedView && { exclusive: '1' }) });
    if (this.#options.sidePanel) url.searchParams.set('panel', 'preview');
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    current.socket = socket;
    socket.addEventListener('message', (event) => {
      if (this.#current !== current || current.socket !== socket) return;
      const packet = JSON.parse(event.data);
      if (Object.hasOwn(packet, 'control')) {
        current.control = packet.control;
        this.#scheduleFit(current);
      }
      if (typeof packet.canControl === 'boolean') {
        current.canControl = packet.canControl;
        this.#scheduleFit(current);
      }
      if (packet.error) {
        if (packet.code === 'terminal_view_busy' && !current.sharedView) {
          // Fitting a terminal requires sole ownership of its tmux session.
          // Another client only prevents fitting, not watching or sending input.
          // Reconnect as an ordinary observer and never replay pending writes.
          current.sharedView = true;
          current.takeOnReady = !current.release && (current.takeOnReady || current.writable || current.taking);
          current.sharedTakeWaiting = current.takeOnReady;
          if (packet.action === 'input') this.#options.reportError(this.#options.translate('terminalInputDeliveryUnknown'));
          current.sharedRetry = true;
          socket.close();
          return;
        }
        if (['terminal_view_busy', 'terminal_version_unsupported'].includes(packet.code)) {
          current.viewBusy = true;
          this.#setHint(packet.code === 'terminal_version_unsupported' ? 'terminalVersionUnsupported' : 'terminalViewBusy');
          if (current.initial) {
            current.initial.spinner.hidden = true;
            current.initial.overlay.hidden = true;
          }
          this.#retryView.hidden = false;
          current.socket.close(4009, 'Terminal view occupied');
          return;
        }
        if (!packet.action || packet.action === 'take') {
          current.taking = false;
          if (current.ready) this.#paint(current.writable ? 'inputEnabled' : 'watching');
        }
        if ((packet.code === 'terminal_input_busy' && current.control)
            || (packet.code === 'terminal_input_required' && !current.writable)) return;
        this.#options.reportError(packet.error);
        return;
      }
      if (typeof packet.panelResizable === 'boolean' && packet.panelResizable !== current.panelResizable) {
        current.panelResizable = packet.panelResizable;
        current.requestedSize = undefined;
        this.#scheduleFit(current);
      }
      if (Object.hasOwn(packet, 'programState') && current.programState !== packet.programState) {
        current.programState = ['working', 'blocked', 'waiting', 'done', 'idle', 'error'].includes(packet.programState)
          ? packet.programState : null;
        this.#paint(current.writable ? 'inputEnabled' : 'watching');
      }
      if (Object.hasOwn(packet, 'terminalMode')) {
        current.terminalMode = packet.terminalMode || undefined;
        this.#screen.toggleAttribute('data-tmux-mode', Boolean(current.terminalMode));
      }
      if (typeof packet.initial === 'string') {
        const redraw = current.ready;
        current.ready = true;
        current.resizable = packet.resizable;
        if (!redraw) {
          current.exclusiveView = packet.exclusiveView === true;
          clearInterval(current.heartbeat);
          if (current.exclusiveView) current.heartbeat = setInterval(() => this.#send({ type: 'heartbeat' }), 5000);
        }
        if (redraw) current.viewport.layoutChanging();
        else current.viewport.reset();
        current.xterm.resize(Math.max(1, packet.cols), Math.max(1, packet.rows));
        // In-place tmux screen captures repaint the live rows without discarding
        // the browser's scrollback. A new socket still starts a fresh terminal.
        if (redraw) current.xterm.write('\x1b[!p\x1b[2J\x1b[H');
        else current.xterm.reset();
        current.xterm.write(decode(packet.initial), () => {
          if (this.#current !== current || current.socket !== socket || !current.ready) return;
          current.viewport.layoutChanging();
          if (current.initial) {
            current.initial.written = true;
            if (!current.initial.timer && current.initial.show.hidden) current.initial.timer = setTimeout(() => {
              if (this.#current !== current || !current.initial) return;
              current.initial.timer = undefined;
              if (current.ready) {
                // A valid snapshot can outlive a missing resize acknowledgement.
                // Reveal the actual grid and keep accepting later tmux frames.
                if (current.requestedSize && current.initial.written) {
                  this.#finishInitial(current);
                  return;
                }
                current.initial.label.textContent = this.#options.translate('terminalFittingSlow');
                current.initial.show.hidden = false;
              }
            }, 3000);
            this.#scheduleFit(current);
          }
          if (this.#links) this.#links.disabled = false;
        });
        this.#paint(current.writable ? 'inputEnabled' : 'watching');
        this.#scheduleFit(current);
        if (current.takeOnReady && !(current.sharedTakeWaiting && current.control === 'busy')) {
          current.sharedTakeWaiting = false;
          this.takeInput();
        }
      }
      if (packet.geometry && Number.isInteger(packet.geometry.cols) && Number.isInteger(packet.geometry.rows)) {
        current.viewport.layoutChanging();
        current.xterm.resize(Math.max(1, packet.geometry.cols), Math.max(1, packet.geometry.rows));
        this.#scheduleFit(current);
      }
      if (packet.data) current.xterm.write(decode(packet.data));
      if (typeof packet.writable === 'boolean') {
        current.writable = packet.writable;
        if (current.writable) current.scrollNotice = false;
        current.taking = false;
        if (!current.writable) this.#finishRelease(current, true);
        const canInput = current.writable && !current.release;
        current.xterm.options.disableStdin = !canInput;
        this.#paint(canInput ? 'inputEnabled' : 'watching');
        current.requestedSize = undefined;
        this.#scheduleFit(current);
        if (canInput) this.#focusInput(current);
      } else if (current.ready && Object.hasOwn(packet, 'control')) {
        this.#paint(current.writable ? 'inputEnabled' : 'watching');
        if (current.sharedTakeWaiting && current.takeOnReady && current.control !== 'busy') {
          current.sharedTakeWaiting = false;
          this.takeInput();
        }
      }
    });
    socket.addEventListener('close', (event) => {
      if (this.#current !== current || current.socket !== socket) return;
      this.#finishRelease(current, false);
      clearInterval(current.heartbeat);
      current.writable = current.ready = current.taking = false;
      current.control = undefined;
      current.xterm.options.disableStdin = true;
      if (current.initial && !current.viewBusy) {
        current.initial.spinner.hidden = true;
        current.initial.show.hidden = true;
        current.initial.label.textContent = this.#options.translate('disconnected');
      }
      this.#paint('disconnected');
      this.#scheduleFit(current);
      if (event.code === 4001) this.#options.requirePasskey();
      else if (current.sharedRetry && !current.suspended) {
        current.sharedRetry = false;
        current.retry = setTimeout(() => this.resume(), 100);
      }
      else if (!current.suspended && !current.viewBusy && event.code !== 4009) current.retry = setTimeout(() => this.resume(), 2000);
    });
  }

  #paint(message) {
    const current = this.#current;
    const writable = current.writable && !current.release;
    if (current.lastWritable !== writable) {
      current.lastWritable = writable;
      if (!writable) { clearTimeout(current.scrollTimer); current.scrollTimer = undefined; current.scrollPixels = 0; }
    }
    this.#root.toggleAttribute('data-controlling', writable);
    if (writable) { this.#selectedText = ''; this.#copyButton.hidden = true; }
    const occupied = current.ready && !writable && current.control;
    const available = current.ready && current.canControl !== false && !current.taking && !current.release;
    const t = this.#options.translate;
    let state = message;
    if (current.release) state = 'releasingInput';
    else if (current.taking) state = 'enablingInput';
    else if (occupied === 'busy') state = 'terminalInputBusy';
    else if (occupied) state = available ? 'terminalInputTakeover' : 'terminalInputHeld';
    else if (current.ready && current.canControl === false) state = 'terminalControlViewOnly';
    const status = t(state);
    const pending = Boolean(current.release || current.taking);
    const hint = current.programState ? ' · ' + t('program-' + current.programState) : '';
    const visibleState = current.ready && !pending ? t(writable ? 'inputEnabled' : 'watching') + hint : status;
    const action = t(writable ? 'releaseInput' : occupied && occupied !== 'busy' ? 'takeTerminalControl' : 'enableInput');
    this.updateAgentColor();
    if (this.#status.textContent !== visibleState) this.#status.textContent = visibleState;
    this.#control.disabled = !available || (!writable && occupied === 'busy');
    this.#control.setAttribute('aria-label', this.#control.disabled ? status : action);
    if (pending) delete this.#control.dataset.tooltip;
    else this.#control.dataset.tooltip = this.#control.disabled ? status
      : occupied && !writable ? t('terminalTakeoverHint') : action;
    if (this.#links && !current.ready) this.#links.disabled = true;
    this.#control.setAttribute('aria-pressed', String(writable));
    this.#control.toggleAttribute('data-pending', pending);
    this.#control.setAttribute('aria-busy', String(pending));
    if (writable) current.inputLease ??= {};
    else {
      current.inputLease = null;
      current.modifiers = {};
    }
    this.#syncAux();
  }

  updateAgentColor() {
    const current = this.#current;
    const color = current?.ready ? this.#options.agentColor(current.node, current.pane) : '';
    this.#control.style.setProperty('--state-color', color);
  }

  #focusInput(current) {
    // Xterm's textarea is hidden until the first fit completes.
    if (!current.initial && current.writable && !current.release && !this.#options.mobile.matches
        && (!this.#touchCapable() || this.#options.sidePanel)) current.xterm.focus();
  }

  #finishInitial(current) {
    if (this.#current !== current || !current.initial) return;
    clearTimeout(current.initial.timer);
    clearTimeout(current.initial.measureRetry);
    cancelAnimationFrame(current.initial.frame);
    current.initial.overlay.remove();
    current.initial = undefined;
    this.#screen.removeAttribute('data-initializing');
    this.#screen.removeAttribute('aria-busy');
    this.#focusInput(current);
  }

  #retryInitialMeasurement(current) {
    const initial = current.initial;
    if (!initial?.written || !initial.show.hidden || initial.measureRetry) return;
    initial.measureRetry = setTimeout(() => {
      initial.measureRetry = undefined;
      if (this.#current !== current || current.initial !== initial) return;
      current.fitKey = undefined;
      this.#scheduleFit(current);
    }, 100);
  }

  #revealInitial(current, dimensions) {
    const initial = current.initial;
    if (!initial?.written || initial.frame) return;
    const width = this.#screen.clientWidth, height = this.#screen.clientHeight;
    initial.frame = requestAnimationFrame(() => {
      initial.frame = requestAnimationFrame(() => {
        initial.frame = undefined;
        if (this.#current !== current || current.initial !== initial || !current.ready) return;
        if (width !== this.#screen.clientWidth || height !== this.#screen.clientHeight
            || (dimensions && (dimensions.cols !== current.xterm.cols || dimensions.rows !== current.xterm.rows))) {
          this.#scheduleFit(current);
          return;
        }
        this.#finishInitial(current);
      });
    });
  }

  #scheduleFit(current) {
    cancelAnimationFrame(current.fitFrame);
    current.fitFrame = requestAnimationFrame(() => this.#fit(current));
  }

  #zoom(current, magnification, point, previous = point) {
    if (this.#current !== current || !current.grid.offsetWidth) return;
    const next = magnification <= 1.02 ? 1 : Math.min(10, magnification);
    if (next === 1) {
      if (current.magnification === 1) return;
      current.magnification = 1;
      current.fitKey = current.requestedSize = undefined;
      this.#screen.scrollTo(0, 0);
      this.#screen.removeAttribute('data-zoomed');
      current.surface.style.removeProperty('width');
      current.surface.style.removeProperty('height');
      if (this.#fitButton === document.activeElement) {
        this.#fullscreenButton.focus({ preventScroll: true });
      }
      this.#fitButton.hidden = true;
      this.#fit(current);
      return;
    }
    if (!point || !previous || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const before = current.grid.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (previous.x - before.left) / before.width));
    const y = Math.max(0, Math.min(1, (previous.y - before.top) / before.height));
    if (current.magnification === 1) current.zoomBase = current.xterm.options.fontSize;
    current.magnification = next;
    clearTimeout(current.resizeTimer);
    current.viewport.layoutChanging();
    this.#screen.setAttribute('data-zoomed', '');
    this.#fitButton.hidden = false;
    setFontSize(current.xterm, Math.round(current.zoomBase * next * 4) / 4);
    this.#sizeZoomSurface(current);
    const after = current.grid.getBoundingClientRect();
    this.#screen.scrollBy(after.left + x * after.width - point.x, after.top + y * after.height - point.y);
  }

  #sizeZoomSurface({ surface, grid, xterm }) {
    const padding = parseFloat(getComputedStyle(xterm.element).paddingRight);
    surface.style.width = Math.ceil(grid.offsetWidth + padding) + 'px';
    surface.style.height = grid.offsetHeight + 'px';
  }

  #fit(current) {
    clearTimeout(current.resizeTimer);
    // Keep the last readable grid while a socket reconnects. Fitting an old
    // tmux grid into a transiently short viewport can shrink it to a speck.
    if (this.#current !== current || current.viewBusy || !current.ready) return;
    // Wait for the first snapshot before measuring. A fallback fit without
    // usable metrics can otherwise shrink the as-yet invisible grid to 1px.
    if (current.initial && !current.initial.written) return;
    if (current.magnification !== 1) {
      this.#sizeZoomSurface(current);
      return;
    }
    const { surface, fit, xterm } = current;
    if (!surface.clientWidth || !surface.clientHeight) return;
    const mobile = this.#options.mobile.matches;
    const resizable = !current.sharedView && (current.exclusiveView ? current.panelResizable
      : (!mobile && !this.#options.sidePanel && (current.panelResizable ?? current.resizable)));
    let canResize = current.ready && resizable && (!current.release || current.exclusiveView) && this.#options.available()
      && (current.exclusiveView ? current.canControl !== false : current.writable);
    const normalFontSize = this.#options.sidePanel ? sideTerminalFontSize : terminalFontSize;
    // An unmeasured font and an unready fit addon cannot safely determine the
    // first frame, even when a shared or older node cannot be resized.
    if (current.initial?.written && !cellDimensions(xterm, normalFontSize) && !fit.proposeDimensions()) {
      this.#retryInitialMeasurement(current);
      return;
    }
    const padding = getComputedStyle(this.#screen);
    const available = { clientWidth: this.#screen.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight),
      clientHeight: this.#screen.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom) };
    // A reflowable pane only needs the overlay scrollbar's footprint. Row
    // padding protects glyphs inside xterm's renderer without taking columns
    // away from the tmux grid.
    const gutter = current.exclusiveView ? current.scrollbar?.offsetWidth || scrollbarWidth : undefined;
    const fitting = { surface: available, xterm, fit, gutter };
    const minimum = canResize && gridCapacity(fitting, mobile ? minimumMobileFontSize : normalFontSize);
    const tooSmall = minimum && (minimum.cols < (mobile ? mobileColumns : minimumColumns) || minimum.rows < minimumRows);
    if (tooSmall) canResize = false;
    // The surface may temporarily retain the old grid while tmux resizes.
    // Its width is therefore an output of layout, not a reliable input.
    const proposedGrid = canResize && gridCapacity(fitting, normalFontSize);
    const awaitingResize = proposedGrid && (proposedGrid.cols < xterm.cols || proposedGrid.rows < xterm.rows);
    const readableGrid = gridCapacity({ surface: available, xterm }, normalFontSize) || fit.proposeDimensions();
    const fixedGrid = current.ready && !canResize && (mobile || !cellDimensions(xterm, normalFontSize) || !readableGrid
      || xterm.cols > readableGrid.cols || xterm.rows > readableGrid.rows);
    const hint = current.scrollNotice ? (current.canControl === false ? 'terminalScrollViewOnly' : 'terminalScrollInputRequired')
      : tooSmall ? 'terminalWidthTooSmall' : current.canControl === false ? 'terminalWidthViewOnly'
      : current.sharedView ? 'terminalSharedViewHint'
      : current.panelResizable === false ? 'terminalWidthShared'
      : current.control === 'busy' ? 'terminalWidthBusy'
      : current.control && !current.writable ? 'terminalWidthTakeControl'
      : !current.exclusiveView && mobile ? 'terminalWidthUnavailable'
      : current.panelResizable === undefined && (mobile || this.#options.sidePanel || !current.resizable)
        ? 'terminalWidthUnavailable' : 'terminalWidthEnableInput';
    this.#setHint(fixedGrid || current.scrollNotice ? hint : null);
    if (gutter !== undefined && gutter !== current.fitGutter) {
      current.fitGutter = gutter;
      xterm.element.style.setProperty('--terminal-fit-gutter', gutter + 'px');
    }
    this.#screen.toggleAttribute('data-responsive', Boolean(current.exclusiveView && canResize));
    this.#screen.toggleAttribute('data-fixed-grid', fixedGrid);
    this.#screen.toggleAttribute('data-resize-pending', Boolean(awaitingResize));
    if (!fixedGrid && !awaitingResize) {
      surface.style.removeProperty('width');
      surface.style.removeProperty('height');
    }
    const key = [this.#screen.clientWidth, this.#screen.clientHeight, surface.clientWidth, surface.clientHeight,
      xterm.cols, xterm.rows, devicePixelRatio, canResize, mobile, gutter].join('/');
    if (current.fitKey !== key) {
      current.fitKey = key;
      current.fitTarget = undefined;
      current.viewport.layoutChanging();
      let fontSize = normalFontSize;
      if (fixedGrid) {
        fontSize = normalFontSize;
      } else if (!canResize) {
        if (!cellDimensions(xterm, 20)) xterm.options.lineHeight = 1;
        fontSize = Math.max(normalFontSize, fitGridFont(current, xterm.cols, xterm.rows, 20));
      } else {
        const minCols = mobile ? mobileColumns : minimumColumns;
        let proposed = proposedGrid;
        if (!proposed) {
          xterm.options.lineHeight = 1;
          setFontSize(xterm, normalFontSize);
          proposed = fit.proposeDimensions();
        }
        if (proposed && (proposed.cols < minCols || proposed.rows < minimumRows)) {
          const target = mobile || current.exclusiveView ? fitting : current;
          fontSize = Math.max(mobile ? minimumMobileFontSize : normalFontSize, fitGridFont(target, minCols, minimumRows, normalFontSize));
          proposed = gridCapacity(target, fontSize) || fit.proposeDimensions();
        }
        if (proposed) {
          current.fitTarget = {
            cols: Math.max(minCols, Math.min(360, proposed.cols)),
            rows: Math.max(minimumRows, Math.min(160, proposed.rows)),
          };
        }
      }
      setFontSize(xterm, fontSize);
      let lineHeight = 1;
      if (!canResize && !fixedGrid && xterm.rows >= 24) {
        let cell = cellDimensions(xterm, fontSize);
        if (!cell) {
          xterm.options.lineHeight = 1;
          cell = { height: current.grid.offsetHeight / xterm.rows };
        }
        // Fill the available height in whole device pixels per row. The
        // original tmux grid and glyph shapes remain the same.
        const pixelsPerRow = Math.floor(surface.clientHeight * devicePixelRatio / xterm.rows);
        if (cell.height) {
          lineHeight = Math.max(1, (pixelsPerRow + .01) / (cell.height * devicePixelRatio));
          // A very short pane stays grouped so a few lines remain readable.
          if (xterm.rows < 24) lineHeight = Math.min(2.2, lineHeight);
        }
      }
      xterm.options.lineHeight = lineHeight;
    }
    if (fixedGrid || awaitingResize) this.#sizeZoomSurface(current);
    const dimensions = canResize && current.fitTarget;
    if (!dimensions) {
      if (!canResize) this.#revealInitial(current);
      else this.#retryInitialMeasurement(current);
      return;
    }
    const { cols, rows } = dimensions;
    const size = cols + 'x' + rows;
    if (cols === xterm.cols && rows === xterm.rows) { this.#revealInitial(current, dimensions); return; }
    if (size === current.requestedSize) return;
    current.resizeTimer = setTimeout(() => {
      if (this.#current === current && this.#send({ type: 'resize', cols, rows })) {
        current.requestedSize = size;
        clearTimeout(current.resizeRetry);
        current.resizeRetry = setTimeout(() => {
          if (this.#current !== current || current.requestedSize !== size) return;
          current.requestedSize = undefined;
          this.#scheduleFit(current);
        }, 1200);
      }
    }, 80);
  }

  #send(packet) {
    const current = this.#current;
    if (!this.#options.available() || current?.socket?.readyState !== WebSocket.OPEN) return false;
    if ((!current.writable || current.release) && (packet.type === 'input' || packet.type === 'scroll' || (packet.type === 'resize' && !current.exclusiveView))) return false;
    if (packet.type === 'input' && packet.data.length) {
      // Split paste into bounded chunks without bisecting Unicode code points.
      const characters = Array.from(packet.data);
      for (let offset = 0; offset < characters.length; offset += 2500) {
        current.socket.send(JSON.stringify({
          type: 'input', data: characters.slice(offset, offset + 2500).join(''),
          bracketed: packet.submit, submit: packet.submit && offset + 2500 >= characters.length,
          ...(packet.literal && { literal: true }),
          ...(packet.binary && { binary: true }),
        }));
      }
    } else if (packet.type !== 'input' || packet.submit) current.socket.send(JSON.stringify(packet));
    return true;
  }

  #activity(current = this.#current) {
    if (current?.ready && this.#current === current) this.#options.onActivity?.(current.node, current.pane);
  }

  #sendKeys(data, submit = false) {
    const current = this.#current;
    if (!current?.writable) return false;
    const { ctrl, alt } = current.modifiers;
    const input = terminalTextInput(data, current.modifiers);
    return this.#writeKeys(input, { submit: submit && !alt && (!ctrl || input === data) });
  }

  #writeKeys(data, { submit = false, literal = false } = {}) {
    if (!this.#send({ type: 'input', data, submit, literal })) return false;
    const { modifiers } = this.#current;
    for (const key of Object.keys(modifiers)) {
      if (modifiers[key] !== 'locked') delete modifiers[key];
    }
    this.#syncAux();
    return true;
  }

  async #copySelection() {
    const text = this.#selectedText;
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else if (!legacyCopy(text)) throw new Error('Clipboard unavailable');
    } catch { this.#options.reportError(this.#options.translate('terminalCopyFailed')); }
  }

  #physicalKey(current, event) {
    if (shortcuts.copyTerminal(event)) return false;
    const key = physicalKeys.get(event.key);
    if (this.#current !== current || event.type !== 'keydown' || !key || event.metaKey
        || !Object.keys(current.modifiers).length) return true;
    if (!this.#writeKeys(this.#keyInput(current, key, event))) return true;
    event.preventDefault();
    return false;
  }

  #keyInput(current, key, event) {
    const modifiers = {
      ctrl: event.ctrlKey || current.modifiers.ctrl,
      alt: event.altKey || current.modifiers.alt,
      shift: event.shiftKey || current.modifiers.shift,
    };
    return terminalKeyInput(key, modifiers, current.xterm.modes.applicationCursorKeysMode);
  }

  #pasteText(current, text) {
    if (!text || this.#current !== current || !current.inputLease) return;
    current.pastingClipboard = true;
    try { current.xterm.paste(text); }
    finally { current.pastingClipboard = false; }
  }

  async #pasteFromClipboard(current) {
    const lease = current.inputLease;
    const canPaste = () => this.#current === current && current.inputLease === lease && this.#options.available();
    try {
      const text = await navigator.clipboard.readText();
      // Clipboard permission can outlast the input lease or the view itself.
      if (canPaste()) this.#pasteText(current, text);
    } catch {
      if (canPaste()) this.#options.reportError(this.#options.translate('terminalClipboardUnavailable'));
    }
  }

  #customKey(key, event, lock) {
    const current = this.#current;
    if (!current?.writable || current.release || !this.#options.available()) return false;
    if (key === 'Paste') {
      if (event.isTrusted) this.#activity(current);
      void this.#pasteFromClipboard(current);
      return true;
    }
    if (!this.#keys.isModifier(key)) {
      if (event.isTrusted) this.#activity(current);
      return this.#writeKeys(this.#keyInput(current, key, event));
    }
    const name = key.toLowerCase();
    if (lock) current.modifiers[name] = 'locked';
    else if (current.modifiers[name]) delete current.modifiers[name];
    else current.modifiers[name] = 'once';
    this.#syncAux();
    return true;
  }
}

export function mountSideTerminal(template, options, { node, pane, tool }) {
  const page = template.cloneNode(true);
  page.removeAttribute('id');
  // The side panel reuses the terminal controls with its own accessible tab.
  for (const item of page.querySelectorAll('[id]')) item.removeAttribute('id');
  page.classList.add('link-page', 'side-terminal');
  const links = page.ownerDocument.createElement('button');
  links.type = 'button';
  links.disabled = true;
  links.className = 'row-action terminal-links';
  links.setAttribute('aria-label', options.translate('terminalLinks'));
  links.append(glyph('terminal-chain-link'));
  links.dataset.terminalLinks = '';
  links.dataset.tooltip = options.translate('terminalLinks');
  links.setAttribute('aria-haspopup', 'dialog');
  links.setAttribute('aria-expanded', 'false');
  page.querySelector('[data-terminal-fit]').before(links);
  page.dataset.target = node + '/' + pane.key;
  if (tool) page.dataset.tool = '';
  const input = page.querySelector('[data-terminal-form] input');
  if (tool) {
    input.type = 'password';
    input.setAttribute('aria-label', options.translate('hiddenTerminalInput'));
    input.placeholder = options.translate('terminalHiddenPlaceholder');
  }
  const error = page.ownerDocument.createElement('p');
  error.className = 'message-error side-terminal-error';
  error.setAttribute('role', 'status');
  error.hidden = true;
  page.prepend(error);
  const view = new TerminalView(page, { ...options, sidePanel: true, reportError(message) {
    error.textContent = message;
    error.hidden = false;
  } });
  const actions = page.querySelector('.terminal-actions');
  actions.remove();
  let shown = false;
  return { page, actions, takeInput: () => view.takeInput(), releaseInput: () => view.releaseInput(), show() {
    if (shown) return;
    shown = true;
    error.hidden = true;
    view.open(node, pane);
  }, close() {
    if (!shown) return;
    shown = false;
    view.close({ preserveDraft: !tool });
    if (!tool) options.onClose();
  }, resume: () => view.resume(), updateTheme: () => view.updateTheme(), updateAgentColor: () => view.updateAgentColor() };
}
