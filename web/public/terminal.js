import { shortcuts } from './shortcuts.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalKeys, terminalKeyInput, terminalTextInput } from './terminal-keys.js?v=WORKBENCH_CACHE_VERSION';
import { mountTerminalLinks, terminalLinks } from './terminal-links.js?v=WORKBENCH_CACHE_VERSION';
import { TerminalViewport } from './terminal-viewport.js?v=WORKBENCH_CACHE_VERSION';

const terminalFontSize = 13;
const sideTerminalFontSize = 14;
const physicalKeys = new Map([
  ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
  ['Escape', 'Esc'], [' ', 'Space'],
  ...['Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Backspace', 'Tab', 'Enter'].map((key) => [key, key]),
]);

function decode(data) { return Uint8Array.from(atob(data), (character) => character.charCodeAt(0)); }

function fitDimensions(fit) {
  const size = fit.proposeDimensions();
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
  return { cols: Math.max(24, Math.min(360, size.cols)), rows: Math.max(6, Math.min(160, size.rows)) };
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
  #options;

  constructor(root, options) {
    this.#options = options;
    this.#screen = root.querySelector('[data-terminal-screen]');
    this.#status = root.querySelector('[data-terminal-state]');
    this.#control = root.querySelector('[data-terminal-control]');
    this.#links = root.querySelector('[data-terminal-links]');
    this.#form = root.querySelector('[data-terminal-form]');
    this.#input = this.#form.querySelector('input');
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
      cursorBlink: false, scrollback: 2000, theme: terminalTheme(), disableStdin: true, cursorInactiveStyle: 'outline',
    });
    const fit = new window.FitAddon.FitAddon();
    const current = { key, node, pane, xterm, fit, writable: false, ready: false, modifiers: {} };
    this.#current = current;
    xterm.loadAddon(fit);
    // tmux answers CSI 6 n itself, but also includes the query in control-mode output.
    // A second reply from xterm would be sent to the pane as keyboard input.
    xterm.parser.registerCsiHandler({ final: 'n' }, (params) => params.length === 1 && params[0] === 6);
    if (this.#options.sidePanel) {
      this.#screen.tabIndex = 0;
      current.surface = this.#screen.appendChild(document.createElement('div'));
      current.surface.className = 'terminal-surface';
    }
    xterm.open(current.surface || this.#screen);
    if (this.#links) mountTerminalLinks(xterm, this.#options.openLink, this.#options.translate('terminalLinkFollow'));
    current.grid = xterm.element.querySelector('.xterm-screen');
    current.viewport = new TerminalViewport(this.#screen, current.grid, xterm);
    xterm.onData((data) => {
      if (this.#current !== current) return;
      if (current.pastingClipboard) this.#writeKeys(data, { literal: true });
      else this.#sendKeys(data);
    });
    xterm.element.addEventListener('paste', (event) => {
      if (!event.clipboardData) return;
      event.preventDefault();
      event.stopPropagation();
      this.#pasteText(current, event.clipboardData.getData('text/plain'));
    }, { capture: true });
    xterm.attachCustomKeyEventHandler((event) => this.#physicalKey(current, event));
    current.observer = new ResizeObserver(() => {
      current.viewport.layoutChanging();
      if (current.surface) this.#schedulePanelFit(current);
      else this.#fit(current);
    });
    current.observer.observe(this.#screen);
    this.#paint('connecting');
    this.resume();
  }

  close({ preserveDraft = false } = {}) {
    const current = this.#current;
    if (!current) return;
    this.#current = null;
    this.#keys.update(false);
    this.#form.hidden = true;
    if (this.#links) this.#links.disabled = true;
    this.#finishRelease(current, false);
    clearTimeout(current.retry);
    clearTimeout(current.resizeTimer);
    cancelAnimationFrame(current.fitFrame);
    current.observer.disconnect();
    current.viewport.dispose();
    current.socket?.close();
    current.xterm.dispose();
    if (!preserveDraft) this.#input.value = '';
    this.#screen.replaceChildren();
    this.#screen.scrollTo(0, 0);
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
    if (current.surface) url.searchParams.set('panel', 'preview');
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
        if (current.surface) this.#schedulePanelFit(current);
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
        if (current.surface) this.#schedulePanelFit(current);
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
        if (current.surface) {
          current.requestedSize = undefined;
          this.#schedulePanelFit(current);
        }
        if (canInput) {
          if (!current.surface) this.#fit(current);
          if (!this.#options.mobile.matches) current.xterm.focus();
        }
      }
    });
    socket.addEventListener('close', (event) => {
      if (this.#current !== current || current.socket !== socket) return;
      this.#finishRelease(current, false);
      current.writable = current.ready = current.taking = false;
      current.xterm.options.disableStdin = true;
      this.#paint('disconnected');
      if (current.surface) this.#schedulePanelFit(current);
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

  #fit(current) {
    if (this.#current !== current || !current.resizable || !current.writable || !this.#options.available()) return;
    const dimensions = fitDimensions(current.fit);
    if (!dimensions) return;
    const { cols, rows } = dimensions;
    if (cols === current.xterm.cols && rows === current.xterm.rows) return;
    if (this.#send({ type: 'resize', cols, rows })) {
      current.viewport.layoutChanging();
      current.xterm.resize(cols, rows);
    }
  }

  #schedulePanelFit(current) {
    cancelAnimationFrame(current.fitFrame);
    current.fitFrame = requestAnimationFrame(() => this.#fitPanel(current));
  }

  #fitPanel(current) {
    clearTimeout(current.resizeTimer);
    if (this.#current !== current || !current.ready || !this.#options.available()) return;
    const { surface, grid, xterm } = current;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    if (!width || !height) return;
    // A fixed tmux grid keeps its rows and columns. Change the cell size
    // within readable bounds and let the panel scroll when it still overflows.
    if (!current.cell && grid.offsetWidth && grid.offsetHeight) {
      current.cell = { width: grid.offsetWidth / xterm.cols, height: grid.offsetHeight / xterm.rows };
    }
    if (!current.panelResizable || !current.writable) {
      if (!current.cell) return;
      const scale = Math.min(width / (current.cell.width * xterm.cols), height / (current.cell.height * xterm.rows));
      const fontSize = Math.max(sideTerminalFontSize, Math.min(20, Math.floor(sideTerminalFontSize * scale)));
      if (xterm.options.fontSize !== fontSize) {
        current.viewport.layoutChanging();
        xterm.options.fontSize = fontSize;
      }
      return;
    }
    if (xterm.options.fontSize !== sideTerminalFontSize) {
      current.viewport.layoutChanging();
      xterm.options.fontSize = sideTerminalFontSize;
    }
    const dimensions = fitDimensions(current.fit);
    if (!dimensions) return;
    const { cols, rows } = dimensions;
    const size = cols + 'x' + rows;
    if (size === current.requestedSize || (cols === xterm.cols && rows === xterm.rows)) return;
    current.resizeTimer = setTimeout(() => {
      if (this.#current === current && current.panelResizable && this.#send({ type: 'resize', cols, rows })) {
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
  links.className = 'terminal-links';
  links.textContent = options.translate('terminalLinks');
  links.dataset.terminalLinks = '';
  links.dataset.tooltip = options.translate('terminalLinksTooltip');
  links.setAttribute('aria-haspopup', 'dialog');
  links.setAttribute('aria-expanded', 'false');
  page.querySelector('.terminal-bar').append(links);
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
