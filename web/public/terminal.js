import { glyph } from './dom.js?v=WORKBENCH_CACHE_VERSION';
import { shortcuts } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalKeys, terminalKeyInput, terminalTextInput } from './terminal-keys.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalLinks, terminalLinks } from './terminal-links.js?v=WORKBENCH_CACHE_VERSION';
import { TerminalViewport } from './terminal-viewport.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalZoom } from './terminal-zoom.js?v=WORKBENCH_CACHE_VERSION';

const terminalFontSize = 13;
const sideTerminalFontSize = 14;
const minimumColumns = 24;
const minimumRows = 6;
const physicalKeys = new Map([
  ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
  ['Escape', 'Esc'], [' ', 'Space'],
  ...['Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Backspace', 'Tab', 'Enter'].map((key) => [key, key]),
]);

function decode(data) { return Uint8Array.from(atob(data), (character) => character.charCodeAt(0)); }

function setFontSize(xterm, size) {
  xterm.element.style.fontSize = size + 'px';
  xterm.options.fontSize = size;
}

function fitGridFont(fit, xterm, cols, rows, maxFontSize) {
  const stepsPerPixel = 4;
  let smallest = stepsPerPixel;
  let largest = Math.floor(maxFontSize * stepsPerPixel);
  let fontSize = 1;
  // Measure real cells at each size. Font metrics round differently at
  // different pixel ratios, particularly when the font is small.
  while (smallest <= largest) {
    const candidate = Math.floor((smallest + largest) / 2);
    setFontSize(xterm, candidate / stepsPerPixel);
    const dimensions = fit.proposeDimensions();
    if (dimensions && dimensions.cols >= cols && dimensions.rows >= rows) {
      fontSize = candidate / stepsPerPixel;
      smallest = candidate + 1;
    } else largest = candidate - 1;
  }
  setFontSize(xterm, fontSize);
}

function terminalTheme() {
  const colors = getComputedStyle(document.documentElement);
  const color = (role) => colors.getPropertyValue('--' + role).trim();
  const ansiColors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
  return {
    background: color('terminal'), foreground: color('terminal-ink'),
    cursor: color('terminal-caret'), cursorAccent: color('terminal'),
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
  #options;
  #root;

  constructor(root, options) {
    this.#options = options;
    this.#root = root;
    this.#screen = root.querySelector('[data-terminal-screen]');
    this.#status = root.querySelector('[data-terminal-state]');
    this.#control = root.querySelector('[data-terminal-control]');
    this.#links = root.querySelector('[data-terminal-links]');
    this.#fitButton = root.querySelector('[data-terminal-fit]');
    this.#form = root.querySelector('[data-terminal-form]');
    this.#input = this.#form.querySelector('input');
    root.querySelector('[data-terminal-fullscreen]').addEventListener('click', () => {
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
      else this.takeInput();
    });
    this.#links?.addEventListener('click', () => {
      if (this.#current?.ready) options.showLinks(terminalLinks(this.#current.xterm), this.#links);
    });
    this.#form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.#sendKeys(this.#input.value, true)) this.#input.value = '';
    });
    this.#form.addEventListener('pointerdown', (event) => {
      if (document.activeElement === this.#input && event.target.closest('button')) event.preventDefault();
    });
  }

  #fullscreen(enabled) {
    const button = this.#root.querySelector('[data-terminal-fullscreen]');
    const label = this.#options.translate(enabled ? 'terminalExitFullscreen' : 'terminalFullscreen');
    this.#root.toggleAttribute('data-fullscreen', enabled);
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', label);
    button.dataset.tooltip = label;
    button.querySelector('use').setAttribute('href', enabled ? '#icon-fit-diagram' : '#icon-expand-diagram');
  }

  updateTheme() {
    if (this.#current) this.#current.xterm.options.theme = terminalTheme();
  }

  takeInput() {
    const current = this.#current;
    if (!current || current.writable || current.taking || current.release) return;
    current.taking = current.ready && this.#send({ type: 'take' });
    current.takeOnReady = !current.taking;
  }

  releaseInput() {
    const current = this.#current;
    if (!current) return;
    current.takeOnReady = false;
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
    if (this.#current?.key === key) return;
    this.close();
    const xterm = new window.Terminal({
      cols: Math.max(1, pane.cols), rows: Math.max(1, pane.rows),
      fontSize: this.#options.sidePanel ? sideTerminalFontSize : terminalFontSize,
      fontFamily: getComputedStyle(this.#root).getPropertyValue('--mono').trim(),
      allowProposedApi: true,
      cursorBlink: false, scrollback: 2000, theme: terminalTheme(), disableStdin: true, cursorInactiveStyle: 'outline',
    });
    const fit = new window.FitAddon.FitAddon();
    const current = { key, node, pane, xterm, fit, magnification: 1, writable: false, ready: false, modifiers: {} };
    this.#current = current;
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
    if (this.#links) mountTerminalLinks(xterm, this.#options.openLink, this.#options.translate('terminalLinkFollow'));
    current.viewport = new TerminalViewport(xterm);
    xterm.onData((data) => {
      if (this.#current !== current) return;
      if (current.pastingClipboard) this.#writeKeys(data, { literal: true });
      else this.#sendKeys(data);
    });
    xterm.onBinary((data) => {
      if (this.#current === current) this.#send({ type: 'input', data, binary: true });
    });
    xterm.element.addEventListener('paste', (event) => {
      if (!event.clipboardData) return;
      event.preventDefault();
      event.stopPropagation();
      this.#pasteText(current, event.clipboardData.getData('text/plain'));
    }, { capture: true });
    xterm.attachCustomKeyEventHandler((event) => this.#physicalKey(current, event));
    current.events = new AbortController();
    mountTerminalZoom(this.#screen, () => current.magnification,
      (size, point, previous) => this.#zoom(current, size, point, previous), current.events.signal);
    current.observer = new ResizeObserver(() => this.#scheduleFit(current));
    current.observer.observe(this.#screen);
    window.addEventListener('resize', () => this.#scheduleFit(current), { signal: current.events.signal });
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
    this.#keys.update(false);
    this.#form.hidden = true;
    if (this.#links) this.#links.disabled = true;
    this.#finishRelease(current, false);
    clearTimeout(current.retry);
    clearTimeout(current.resizeTimer);
    cancelAnimationFrame(current.fitFrame);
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
    if (!current || !this.#options.available()
        || [WebSocket.OPEN, WebSocket.CONNECTING].includes(current.socket?.readyState)) return;
    clearTimeout(current.retry);
    this.#finishRelease(current, false);
    current.ready = current.writable = current.taking = false;
    current.panelResizable = false;
    current.requestedSize = undefined;
    this.#paint('connecting');
    const url = new URL('/api/terminal', location.href);
    url.search = new URLSearchParams({ node: current.node, pane: current.pane.key });
    if (this.#options.sidePanel) url.searchParams.set('panel', 'preview');
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    current.socket = socket;
    socket.addEventListener('message', (event) => {
      if (this.#current !== current || current.socket !== socket) return;
      const packet = JSON.parse(event.data);
      if (packet.error) {
        current.taking = false;
        this.#options.reportError(packet.error);
        return;
      }
      if (typeof packet.panelResizable === 'boolean' && packet.panelResizable !== current.panelResizable) {
        current.panelResizable = packet.panelResizable;
        current.requestedSize = undefined;
        this.#scheduleFit(current);
      }
      if (typeof packet.initial === 'string') {
        const redraw = current.ready;
        current.ready = true;
        current.resizable = packet.resizable;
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
          if (this.#links) this.#links.disabled = false;
        });
        this.#paint(current.writable ? 'inputEnabled' : 'watching');
        this.#scheduleFit(current);
        if (current.takeOnReady) this.takeInput();
      }
      if (packet.data) current.xterm.write(decode(packet.data));
      if (typeof packet.writable === 'boolean') {
        current.writable = packet.writable;
        current.taking = false;
        if (!current.writable) this.#finishRelease(current, true);
        const canInput = current.writable && !current.release;
        current.xterm.options.disableStdin = !canInput;
        this.#paint(canInput ? 'inputEnabled' : 'watching');
        current.requestedSize = undefined;
        this.#scheduleFit(current);
        if (canInput && !this.#options.mobile.matches) current.xterm.focus();
      }
    });
    socket.addEventListener('close', (event) => {
      if (this.#current !== current || current.socket !== socket) return;
      this.#finishRelease(current, false);
      current.writable = current.ready = current.taking = false;
      current.xterm.options.disableStdin = true;
      this.#paint('disconnected');
      this.#scheduleFit(current);
      if (event.code === 4001) this.#options.requirePasskey();
      else current.retry = setTimeout(() => this.resume(), 2000);
    });
  }

  #paint(message) {
    const current = this.#current;
    const writable = current.writable && !current.release;
    const t = this.#options.translate;
    const dot = this.#status.ownerDocument.createElement('span');
    dot.className = current.ready ? 'dot' : 'dot off';
    this.#status.replaceChildren(dot, t(message));
    this.#control.textContent = t(current.release ? 'releasingInput' : writable ? 'releaseInput' : 'enableInput');
    this.#control.disabled = !current.ready || Boolean(current.release);
    if (this.#links && !current.ready) this.#links.disabled = true;
    this.#control.setAttribute('aria-pressed', String(writable));
    this.#form.hidden = !writable;
    if (writable) current.inputLease ??= {};
    else {
      current.inputLease = null;
      current.modifiers = {};
    }
    this.#keys.update(writable, current.modifiers);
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
        this.#root.querySelector('[data-terminal-fullscreen]').focus({ preventScroll: true });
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
    if (this.#current !== current) return;
    if (current.magnification !== 1) {
      this.#sizeZoomSurface(current);
      return;
    }
    const { surface, fit, xterm } = current;
    if (!surface.clientWidth || !surface.clientHeight) return;
    const resizable = this.#options.sidePanel ? current.panelResizable : current.resizable;
    const canResize = current.ready && resizable && current.writable && !current.release && this.#options.available();
    const normalFontSize = this.#options.sidePanel ? sideTerminalFontSize : terminalFontSize;
    const key = [surface.clientWidth, surface.clientHeight, xterm.cols, xterm.rows, devicePixelRatio, canResize].join('/');
    if (current.fitKey !== key) {
      current.fitKey = key;
      current.viewport.layoutChanging();
      xterm.options.lineHeight = 1;
      setFontSize(xterm, normalFontSize);
      let proposed = fit.proposeDimensions();
      if (!canResize) {
        fitGridFont(fit, xterm, xterm.cols, xterm.rows, 20);
        // A shared pane keeps its columns. Use spare height for its rows
        // without stretching glyphs or changing the underlying tmux grid.
        if (this.#options.mobile.matches && current.grid.offsetHeight) {
          xterm.options.lineHeight = Math.max(1, Math.min(2.2, (surface.clientHeight - 1) / current.grid.offsetHeight));
        }
      } else if (proposed) {
        if (proposed.cols < minimumColumns || proposed.rows < minimumRows) {
          fitGridFont(fit, xterm, minimumColumns, minimumRows, normalFontSize);
          proposed = fit.proposeDimensions();
        }
        current.fitTarget = {
          cols: Math.max(minimumColumns, Math.min(360, proposed.cols)),
          rows: Math.max(minimumRows, Math.min(160, proposed.rows)),
        };
        // Keep the full previous grid visible until tmux acknowledges its new size.
        if (proposed.cols < xterm.cols || proposed.rows < xterm.rows) {
          fitGridFont(fit, xterm, xterm.cols, xterm.rows, xterm.options.fontSize);
        }
      }
    }
    const dimensions = canResize && current.fitTarget;
    if (!dimensions) return;
    const { cols, rows } = dimensions;
    const size = cols + 'x' + rows;
    if (size === current.requestedSize || (cols === xterm.cols && rows === xterm.rows)) return;
    current.resizeTimer = setTimeout(() => {
      if (this.#current === current && this.#send({ type: 'resize', cols, rows })) {
        current.requestedSize = size;
      }
    }, 80);
  }

  #send(packet) {
    const current = this.#current;
    if (!this.#options.available() || current?.socket?.readyState !== WebSocket.OPEN) return false;
    if ((!current.writable || current.release) && ['input', 'resize'].includes(packet.type)) return false;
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
    this.#keys.update(true, modifiers);
    return true;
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
      void this.#pasteFromClipboard(current);
      return true;
    }
    if (!this.#keys.isModifier(key)) {
      return this.#writeKeys(this.#keyInput(current, key, event));
    }
    const name = key.toLowerCase();
    if (lock) current.modifiers[name] = 'locked';
    else if (current.modifiers[name]) delete current.modifiers[name];
    else current.modifiers[name] = 'once';
    this.#keys.update(true, current.modifiers);
    return true;
  }
}

export function mountSideTerminal(template, options, { node, pane, tool }) {
  const page = template.cloneNode(true);
  page.removeAttribute('id');
  // The side panel reuses the terminal controls with its own accessible tab.
  const picker = page.querySelector('#terminal-pane');
  if (tool) picker.remove();
  for (const item of page.querySelectorAll('[id]')) item.removeAttribute('id');
  page.classList.add('link-page', 'side-terminal');
  const links = page.ownerDocument.createElement('button');
  links.type = 'button';
  links.disabled = true;
  links.className = 'row-action terminal-links';
  links.setAttribute('aria-label', options.translate('terminalLinks'));
  links.append(glyph('link'));
  links.dataset.terminalLinks = '';
  links.dataset.tooltip = options.translate('terminalLinksTooltip');
  links.dataset.tooltipWide = '';
  links.setAttribute('aria-haspopup', 'dialog');
  links.setAttribute('aria-expanded', 'false');
  page.querySelector('[data-terminal-fit]').after(links);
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
  let shown = false;
  return { page, picker: tool ? null : picker, takeInput: () => view.takeInput(), releaseInput: () => view.releaseInput(), show() {
    if (shown) return;
    shown = true;
    error.hidden = true;
    view.open(node, pane);
  }, close() {
    if (!shown) return;
    shown = false;
    view.close({ preserveDraft: !tool });
    if (!tool) options.onClose();
  }, resume: () => view.resume(), updateTheme: () => view.updateTheme() };
}
