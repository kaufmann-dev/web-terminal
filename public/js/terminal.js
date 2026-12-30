(async () => {
  const desktopTerminalFontSize = 14;
  const mobileTerminalFontSize = 12;
  const [
    { Terminal },
    { FitAddon },
    { WebLinksAddon },
    {
      MobileTerminalFocusManager,
      TouchControlActivationGuard,
      TouchScrollGesture,
      encodeMobileTerminalKey,
      mobileModifierOpensKeyboard,
      mobileVisualViewportOffsetTop,
      transformMobileTerminalInput,
    },
    { readClipboardContent },
    { decodeOsc52ClipboardWrite, keepSelectionWhileHovering },
    { VoiceRecorder, bindVoiceControls },
    { bindFileExplorer },
    { bindSessionFolder },
    { createFileViewer, fileName, previewItems },
    { filePathFromUrl },
    { bindSearchShortcut, dialogSearch, isPlainClick },
    { bindScheduledJobs },
    { preparePhoto },
    { createSessionList, titleText },
    { TERMINAL_THEMES, bindTheme, currentTheme },
  ] = await Promise.all([
    import('/vendor/xterm/xterm.mjs'),
    import('/vendor/xterm/addon-fit.mjs'),
    import('/vendor/xterm/addon-web-links.mjs'),
    import('/static/js/terminal-input.mjs'),
    import('/static/js/clipboard-reader.mjs'),
    import('/static/js/terminal-clipboard.mjs'),
    import('/static/js/voice-recorder.mjs'),
    import('/static/js/file-explorer.mjs'),
    import('/static/js/session-folder.mjs'),
    import('/static/js/file-viewer.mjs'),
    import('/static/js/workspace-file-urls.mjs'),
    import('/static/js/dialogs.mjs'),
    import('/static/js/scheduled-jobs.mjs'),
    import('/static/js/photo-capture.mjs'),
    import('/static/js/session-list.mjs'),
    import('/static/js/theme.mjs'),
  ]);
  await Promise.all([
    document.fonts.load(`400 ${desktopTerminalFontSize}px "JetBrains Mono"`),
    document.fonts.load(`600 ${desktopTerminalFontSize}px "JetBrains Mono"`),
  ]);

  const logoutButton = document.getElementById('logout-btn');
  const sidebar = document.getElementById('session-sidebar');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  const createSessionBtn = document.getElementById('create-session-btn');
  const chooseFolderBtn = document.getElementById('choose-folder-btn');
  const mobileSessionLabel = document.getElementById('mobile-session-label');
  const sessionError = document.getElementById('session-error');
  const previewsButton = document.getElementById('previews-open');
  const previewsCount = document.getElementById('previews-count');
  const terminalHost = document.getElementById('terminal-host');
  const connectionStatus = document.getElementById('connection-status');
  const connectionStatusText = connectionStatus.querySelector('span');
  const takeOverButton = connectionStatus.querySelector('button');
  const clipboardStatus = document.getElementById('clipboard-status');
  const terminalPlaceholder = document.getElementById('terminal-placeholder');
  const terminalPlaceholderMessage = document.getElementById('terminal-placeholder-message');
  const terminalPlaceholderCreate = document.getElementById('terminal-placeholder-create');
  const mobileTerminalControls = document.getElementById('mobile-terminal-controls');
  const mobileTerminalButtons = mobileTerminalControls.querySelectorAll(
    '[data-terminal-control]',
  );
  const photoInput = document.getElementById('photo-input');
  const photoButtons = document.querySelectorAll('[data-photo-action]');
  const touchControlActivation = new TouchControlActivationGuard();
  const mobileLayoutQuery = window.matchMedia('(max-width: 720px)');
  const visualViewport = window.visualViewport;
  const mobileViewportOffsetTopProperty = '--mobile-visual-viewport-offset-top';

  const refreshIntervalMs = 15000;
  const labelRefreshDelayMs = 700;
  const imageReconnectTimeoutMs = 30000;
  // The server pauses a program while more than 256 KiB of its output is unconfirmed.
  const confirmDisplayedBytes = 32 * 1024;
  const noReconnectCloseCodes = new Set([4000, 4001, 4002, 4003, 4004]);

  let csrfToken = '';
  let sessions = [];
  let activeSessionId = null;
  let activeController = null;
  let mutationInProgress = false;
  let sessionChanges = Promise.resolve();
  let sessionChangeCount = 0;
  let clipboardStatusTimer = null;
  let mobileViewportSyncFrame = null;
  let photoTarget = null;
  let labelRefreshTimer = null;

  const renderSessionList = createSessionList(document.getElementById('session-list'), {
    onOpen: (id) => selectSession(id, { closeSidebar: true }),
    onDelete: (id) => deleteSession(sessions.find((session) => session.id === id)),
    onRename: (id, name) => changeSession(id, () => ({ name })),
    onMove: (id, offset) => changeSession(id, () => {
      const position = sessions.findIndex((session) => session.id === id) + offset;
      return { position: Math.max(0, position) };
    }),
  });

  const voice = new VoiceRecorder({
    getTarget: () => activeController?.ready && !activeController.disposed
      && activeController.socket?.readyState === WebSocket.OPEN
      ? { controller: activeController, connection: activeController.socket } : null,
    submit: (audio, signal) => apiRequest('/api/voice/transcriptions', {
      method: 'POST', headers: { 'Content-Type': audio.type, 'CSRF-Token': csrfToken },
      body: audio, signal,
    }),
    render: () => {},
  });
  voice.render = bindVoiceControls(document, voice);
  voice.update();
  window.addEventListener('pagehide', () => voice.cancel());
  window.addEventListener('beforeunload', () => voice.cancel());

  bindSearchShortcut(document, () => dialogSearch(document));
  const viewer = createFileViewer({
    document,
    onAuthExpired: () => { window.location.href = '/'; },
  });
  const uploads = bindFileExplorer({
    document,
    apiRequest,
    getActiveSessionId: () => activeSessionId,
    getCsrfToken: () => csrfToken,
    closeSidebar: () => setSidebarOpen(false),
    isMobile: () => mobileLayoutQuery.matches,
    onAuthExpired: () => { window.location.href = '/'; },
    openViewer: (options) => viewer.open(options),
  });
  bindSessionFolder({
    document,
    apiRequest,
    startSession,
    closeSidebar: () => setSidebarOpen(false),
    isMobile: () => mobileLayoutQuery.matches,
  });
  const scheduledJobs = bindScheduledJobs({
    document,
    apiRequest,
    getCsrfToken: () => csrfToken,
    closeSidebar: () => setSidebarOpen(false),
    isMobile: () => mobileLayoutQuery.matches,
    onAuthExpired: () => { window.location.href = '/'; },
  });

  const themeToggle = document.getElementById('theme-toggle');
  const toggleTheme = bindTheme((theme) => {
    themeToggle.querySelector('span').textContent = theme === 'light' ? 'Dark theme' : 'Light theme';
    activeController?.applyTheme(theme);
  });
  themeToggle.addEventListener('click', toggleTheme);

  function applyMobileViewportOffset() {
    mobileViewportSyncFrame = null;
    if (!mobileLayoutQuery.matches) {
      document.documentElement.style.removeProperty(mobileViewportOffsetTopProperty);
      return;
    }

    const offsetTop = mobileVisualViewportOffsetTop(visualViewport);
    if (offsetTop === 0) {
      document.documentElement.style.removeProperty(mobileViewportOffsetTopProperty);
      return;
    }
    document.documentElement.style.setProperty(
      mobileViewportOffsetTopProperty,
      `${offsetTop}px`,
    );
  }

  function requestMobileViewportSync() {
    if (mobileViewportSyncFrame !== null) {
      return;
    }
    mobileViewportSyncFrame = window.requestAnimationFrame(() => {
      mobileViewportSyncFrame = window.requestAnimationFrame(applyMobileViewportOffset);
    });
  }

  applyMobileViewportOffset();
  window.addEventListener('resize', requestMobileViewportSync);
  if (visualViewport) {
    visualViewport.addEventListener('resize', requestMobileViewportSync);
    visualViewport.addEventListener('scroll', requestMobileViewportSync);
  }

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  async function apiRequest(url, options = {}) {
    const response = await fetch(url, options).catch((err) => {
      throw err instanceof TypeError ? new Error('The server cannot be reached.') : err;
    });

    if (response.status === 401) {
      voice.cancel();
      uploads.cancel();
      window.location.href = '/';
      throw new ApiError('Your login session has expired.', 401);
    }

    let data = null;
    if (response.status !== 204) {
      try {
        data = await response.json();
      } catch (err) {
        data = null;
      }
    }

    if (!response.ok) {
      throw new ApiError(data && data.error ? data.error : 'Request failed.', response.status);
    }

    return data;
  }

  function setSessionError(message) {
    sessionError.textContent = message;
    sessionError.hidden = !message;
  }

  function setConnectionStatus(message, isError = false, { canTakeOver = false } = {}) {
    connectionStatusText.textContent = message;
    takeOverButton.hidden = !canTakeOver;
    connectionStatus.classList.toggle('is-error', isError);
    connectionStatus.hidden = !message;
  }

  function setClipboardStatus(message, isError = false, clearAfterMs = 0) {
    window.clearTimeout(clipboardStatusTimer);
    clipboardStatusTimer = null;
    clipboardStatus.textContent = message;
    clipboardStatus.classList.toggle('is-error', isError);
    clipboardStatus.hidden = !message;
    if (message && clearAfterMs > 0) {
      clipboardStatusTimer = window.setTimeout(() => setClipboardStatus(''), clearAfterMs);
    }
  }

  function updateMobileTerminalControls() {
    voice.update();
    const hasActiveTerminal = Boolean(activeController && !activeController.disposed);
    const controlsEnabled = hasActiveTerminal && activeController.ready;
    for (const button of photoButtons) {
      button.disabled = !controlsEnabled;
    }
    for (const button of mobileTerminalButtons) {
      button.disabled = !controlsEnabled;
      const modifier = button.dataset.terminalModifier;
      if (modifier) {
        button.setAttribute(
          'aria-pressed',
          String(Boolean(hasActiveTerminal && activeController.mobileModifiers[modifier])),
        );
      }
    }
  }

  function setSidebarOpen(open) {
    document.body.classList.toggle('sessions-open', open);
    sidebarToggle.setAttribute('aria-expanded', String(open));
    sidebarToggle.title = open ? 'Hide terminal sessions' : 'Show terminal sessions';
  }

  function updateTerminalUrl(id) {
    const url = new URL(window.location.href);
    if (id) {
      url.searchParams.set('session', id);
    } else {
      url.searchParams.delete('session');
    }
    window.history.replaceState({}, '', url);
  }

  class TerminalController {
    constructor(sessionId, onSessionExit) {
      this.sessionId = sessionId;
      this.onSessionExit = onSessionExit;
      this.socket = null;
      this.disposed = false;
      this.ready = false;
      this.suspended = document.hidden;
      this.reconnectDelay = 250;
      this.reconnectTimer = null;
      this.reconnectInProgress = false;
      this.reconnectRequested = false;
      this.resizeTimer = null;
      this.writeQueue = Promise.resolve();
      this.displayedBytes = 0;
      this.title = '';
      this.imageUploadController = null;
      this.clipboardOperationQueue = Promise.resolve();
      this.readyWaiters = new Set();
      this.programmaticInputDepth = 0;
      this.mobileModifiers = { ctrl: false, shift: false, alt: false };
      this.touchScrollGesture = new TouchScrollGesture();
      this.suppressTouchScrollClick = false;
      this.touchScrollClickTimer = null;

      this.terminal = new Terminal({
        cursorBlink: true,
        fontFamily: '"JetBrains Mono", monospace',
        fontSize: mobileLayoutQuery.matches
          ? mobileTerminalFontSize
          : desktopTerminalFontSize,
        fontWeight: '400',
        fontWeightBold: '600',
        lineHeight: 1,
        scrollback: 10000,
        // Links that programs mark up with OSC 8. Their text can hide the address, so hovering shows it.
        linkHandler: {
          activate: (event, url) => this.openLink(event, url),
          hover: (_event, url) => { this.terminal.element.title = url; },
          leave: () => { this.terminal.element.removeAttribute('title'); },
        },
        ...TERMINAL_THEMES[currentTheme()],
      });
      this.fitAddon = new FitAddon();
      this.terminal.loadAddon(this.fitAddon);
      this.terminal.loadAddon(new WebLinksAddon((event, url) => this.openLink(event, url)));
      this.terminal.open(terminalHost);
      this.terminalElement = this.terminal.element;
      keepSelectionWhileHovering(this.terminal);
      this.mobileFocus = new MobileTerminalFocusManager(
        this.terminal,
        () => document.activeElement,
      );

      this.inputDisposable = this.terminal.onData((data) => {
        if (this.mobileFocus.shouldSuppressInput(data)) {
          return;
        }
        if (this.ready) {
          const transformedInput = transformMobileTerminalInput(
            data,
            this.programmaticInputDepth > 0 ? {} : this.mobileModifiers,
          );
          this.send({ type: 'input', data: transformedInput.data });
          if (transformedInput.consumed) {
            this.clearMobileModifiers();
            this.closeMobileKeyboard();
          }
          if (transformedInput.data.includes('\r')) {
            refreshLabelsSoon();
          }
        }
      });
      this.binaryDisposable = this.terminal.onBinary((data) => {
        if (this.ready) {
          this.send({ type: 'binary', data: window.btoa(data) });
        }
      });
      this.titleDisposable = this.terminal.onTitleChange((title) => {
        const text = titleText(title);
        if (text !== this.title) {
          this.title = text;
          refreshLabelsSoon();
        }
      });
      this.selectionDisposable = this.terminal.onSelectionChange(this.copySelection);
      this.osc52Disposable = this.terminal.parser.registerOscHandler(52, (payload) => {
        const text = decodeOsc52ClipboardWrite(payload);
        if (text) {
          this.writeClipboardText(text, 'Terminal copy sent to clipboard.');
        }
        return true;
      });
      this.resizeObserver = new ResizeObserver(() => {
        window.clearTimeout(this.resizeTimer);
        this.resizeTimer = window.setTimeout(() => this.fitAndNotify(), 100);
      });
      this.resizeObserver.observe(terminalHost);
      terminalHost.addEventListener('click', this.focusTerminal);
      this.terminalElement.addEventListener('keydown', this.handleBrowserPasteKeyDown, true);
      this.terminalElement.addEventListener('paste', this.handlePaste, true);
      this.terminalElement.addEventListener(
        'pointerdown',
        this.handleTouchScrollPointerDown,
      );
      this.terminalElement.addEventListener(
        'pointermove',
        this.handleTouchScrollPointerMove,
        { passive: false },
      );
      this.terminalElement.addEventListener('pointerup', this.handleTouchScrollPointerUp);
      this.terminalElement.addEventListener('pointercancel', this.handleTouchScrollPointerCancel);

      this.fitAndNotify();
      if (!this.suspended) {
        this.connect();
      }
    }

    openLink(event, url) {
      // Dragging across part of a URL selects and copies it instead of opening it.
      if (this.terminal.hasSelection()) {
        return;
      }
      const path = isPlainClick(event) ? filePathFromUrl(url, window.location.origin) : null;
      if (path) {
        openLinkedFile(path);
      } else {
        window.open(url, '_blank', 'noopener');
      }
    }

    applyTheme(theme) {
      if (this.disposed) return;
      Object.assign(this.terminal.options, TERMINAL_THEMES[theme]);
      if (this.ready) this.send({ type: 'theme', theme });
    }

    focusTerminal = (event) => {
      if (this.suppressTouchScrollClick) {
        this.clearTouchScrollClickSuppression();
        event.preventDefault();
        return;
      }
      if (this.ready) {
        this.terminal.focus();
      }
    };

    openMobileKeyboard = () => {
      this.mobileFocus.openKeyboard();
    };

    closeMobileKeyboard = () => {
      this.mobileFocus.closeKeyboard();
    };

    runWithMobileModifiersBypassed = (callback) => {
      this.programmaticInputDepth += 1;
      try {
        return callback();
      } finally {
        this.programmaticInputDepth -= 1;
      }
    };

    inputTerminalProgrammatically = (data) => {
      this.runWithMobileModifiersBypassed(() => this.terminal.input(data));
    };

    pasteTerminalProgrammatically = (text) => {
      this.runWithMobileModifiersBypassed(() => this.terminal.paste(text));
    };

    resetMobileInput = ({ closeKeyboard = false } = {}) => {
      this.clearMobileModifiers();
      if (closeKeyboard) {
        this.closeMobileKeyboard();
      }
    };

    clearTouchScrollClickSuppression = () => {
      window.clearTimeout(this.touchScrollClickTimer);
      this.touchScrollClickTimer = null;
      this.suppressTouchScrollClick = false;
    };

    armTouchScrollClickSuppression = () => {
      this.clearTouchScrollClickSuppression();
      this.suppressTouchScrollClick = true;
      this.touchScrollClickTimer = window.setTimeout(() => {
        this.touchScrollClickTimer = null;
        this.suppressTouchScrollClick = false;
      }, 400);
    };

    releaseTouchScrollPointer = (pointerId) => {
      if (pointerId === null
        || typeof this.terminalElement.hasPointerCapture !== 'function'
        || typeof this.terminalElement.releasePointerCapture !== 'function') {
        return;
      }
      try {
        if (this.terminalElement.hasPointerCapture(pointerId)) {
          this.terminalElement.releasePointerCapture(pointerId);
        }
      } catch (err) {
        // Pointer capture can already be gone after browser gesture cancellation.
      }
    };

    cancelTouchScroll = () => {
      const pointerId = this.touchScrollGesture.activePointerId;
      this.releaseTouchScrollPointer(pointerId);
      this.touchScrollGesture.cancel();
      this.clearTouchScrollClickSuppression();
    };

    handleTouchScrollPointerDown = (event) => {
      if (event.defaultPrevented
        || !mobileLayoutQuery.matches
        || event.pointerType !== 'touch'
        || !event.isPrimary) {
        return;
      }

      this.clearTouchScrollClickSuppression();
      if (!this.touchScrollGesture.start(event.pointerId, event.clientX, event.clientY)) {
        return;
      }
      if (typeof this.terminalElement.setPointerCapture === 'function') {
        try {
          this.terminalElement.setPointerCapture(event.pointerId);
        } catch (err) {
          // Pointer capture is optional; document-level targeting still continues the gesture.
        }
      }
    };

    handleTouchScrollPointerMove = (event) => {
      if (event.pointerType !== 'touch') {
        return;
      }

      const terminalHeight = this.terminalElement.getBoundingClientRect().height;
      const pixelsPerLine = terminalHeight / this.terminal.rows;
      const result = this.touchScrollGesture.move(
        event.pointerId,
        event.clientX,
        event.clientY,
        pixelsPerLine,
      );
      if (!result.recognized) {
        return;
      }

      event.preventDefault();
      if (result.lines === 0) {
        return;
      }
      const activeBuffer = this.terminal.buffer.active;
      if (activeBuffer.type === 'alternate' || this.terminal.modes.mouseTrackingMode !== 'none') {
        this.dispatchTouchScrollWheel(result.lines, event.clientX, event.clientY);
      } else if (activeBuffer.baseY > 0) {
        this.terminal.scrollLines(result.lines);
      }
    };

    // Full-screen programs such as Codex and Claude Code have no xterm scrollback. Let xterm
    // handle the drag as desktop wheel input: a mouse wheel report when the program tracks the
    // mouse, otherwise an arrow key on the alternate screen. xterm sends one report per event.
    dispatchTouchScrollWheel = (lines, clientX, clientY) => {
      const deltaY = Math.sign(lines);
      for (let line = 0; line < Math.abs(lines); line += 1) {
        this.terminalElement.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          deltaY,
        }));
      }
    };

    handleTouchScrollPointerUp = (event) => {
      this.releaseTouchScrollPointer(event.pointerId);
      const outcome = this.touchScrollGesture.end(event.pointerId);
      if (outcome === 'gesture') {
        event.preventDefault();
        this.armTouchScrollClickSuppression();
        return;
      }
      if (outcome === 'tap' && this.ready) {
        this.mobileFocus.focusFromTerminalTap();
      }
    };

    handleTouchScrollPointerCancel = (event) => {
      this.releaseTouchScrollPointer(event.pointerId);
      this.touchScrollGesture.cancel(event.pointerId);
    };

    handleBrowserPasteKeyDown = (event) => {
      if (!event.ctrlKey
        || event.shiftKey
        || event.altKey
        || event.metaKey
        || event.key.toLowerCase() !== 'v') {
        return;
      }
      event.stopPropagation();
    };

    handleMobileControl = (action, { manageKeyboard = true } = {}) => {
      if (this.disposed || !this.ready) {
        return;
      }
      const modifier = {
        'modifier-alt': 'alt',
        'modifier-ctrl': 'ctrl',
        'modifier-shift': 'shift',
      }[action];
      if (modifier) {
        this.toggleMobileModifier(modifier, { manageKeyboard });
        return;
      }
      if (action === 'paste') {
        const hadModifiers = this.clearMobileModifiers();
        if (manageKeyboard && hadModifiers) {
          this.closeMobileKeyboard();
        }
        this.requestClipboardPaste();
        return;
      }
      if (this.mobileModifiers.shift
        && (action === 'page-up' || action === 'page-down')) {
        const hadModifiers = this.clearMobileModifiers();
        this.terminal.scrollPages(action === 'page-up' ? -1 : 1);
        if (manageKeyboard && hadModifiers) {
          this.closeMobileKeyboard();
        }
        return;
      }

      const input = encodeMobileTerminalKey(
        action,
        this.terminal.modes.applicationCursorKeysMode,
        this.mobileModifiers,
      );
      if (typeof input !== 'string') {
        return;
      }

      const hadModifiers = this.clearMobileModifiers();
      this.inputTerminalProgrammatically(input);
      if (manageKeyboard && hadModifiers) {
        this.closeMobileKeyboard();
      }
    };

    toggleMobileModifier = (modifier, { manageKeyboard = true } = {}) => {
      const opensKeyboard = mobileModifierOpensKeyboard(
        modifier,
        this.mobileModifiers[modifier],
      );
      const updateModifier = () => {
        this.mobileModifiers[modifier] = !this.mobileModifiers[modifier];
        updateMobileTerminalControls();
      };
      if (manageKeyboard && opensKeyboard) {
        this.mobileFocus.transitionKeyboard(() => {
          updateModifier();
          return true;
        });
        return;
      }
      updateModifier();
    };

    clearMobileModifiers = () => {
      if (!this.mobileModifiers.ctrl
        && !this.mobileModifiers.shift
        && !this.mobileModifiers.alt) {
        return false;
      }
      this.mobileModifiers.ctrl = false;
      this.mobileModifiers.shift = false;
      this.mobileModifiers.alt = false;
      updateMobileTerminalControls();
      return true;
    };

    enqueueClipboardOperation = (operation) => {
      this.clipboardOperationQueue = this.clipboardOperationQueue
        .then(() => {
          if (!this.disposed) {
            return operation();
          }
          return undefined;
        })
        .catch((err) => {
          if (!this.disposed) {
            setClipboardStatus(
              err.message || 'Unable to complete the clipboard operation.',
              true,
              5000,
            );
          }
        });
    };

    requestClipboardPaste = () => {
      if (this.disposed || !this.ready) {
        return;
      }

      setClipboardStatus('Reading clipboard…');
      const clipboardRead = readClipboardContent(navigator.clipboard);
      this.enqueueClipboardOperation(async () => {
        let clipboardContent;
        try {
          clipboardContent = await clipboardRead;
        } catch (err) {
          if (!this.disposed) {
            setClipboardStatus(
              'Unable to read the clipboard contents. Copy them again and retry.',
              true,
              5000,
            );
          }
          return;
        }

        await this.applyClipboardContent(clipboardContent);
      });
    };

    applyClipboardContent = async (clipboardContent) => {
      if (this.disposed) {
        return;
      }
      if (!this.ready) {
        setClipboardStatus(
          'The terminal disconnected before the clipboard could be pasted.',
          true,
          5000,
        );
        return;
      }

      if (clipboardContent.kind === 'unavailable') {
        setClipboardStatus(
          'Clipboard access is unavailable. Use the keyboard paste command.',
          true,
          5000,
        );
        return;
      }
      if (clipboardContent.kind === 'denied') {
        setClipboardStatus(
          'Clipboard access was denied. Allow paste access and try again.',
          true,
          5000,
        );
        return;
      }
      if (clipboardContent.kind === 'empty') {
        setClipboardStatus('The clipboard is empty.', false, 3000);
        return;
      }
      if (clipboardContent.kind === 'unsupported') {
        setClipboardStatus(
          'The clipboard contains no supported text, PNG, JPEG, or WebP image.',
          true,
          5000,
        );
        return;
      }
      if (clipboardContent.kind === 'image') {
        await this.uploadTerminalImage(
          clipboardContent.image,
          clipboardContent.contentType,
        );
        return;
      }

      this.pasteTerminalProgrammatically(clipboardContent.text);
      setClipboardStatus('Clipboard text pasted.', false, 3000);
    };

    copySelection = () => {
      if (this.disposed) {
        return;
      }
      const selection = this.terminal.getSelection();
      if (!selection) {
        return;
      }
      this.writeClipboardText(selection, 'Selection copied to clipboard.');
    };

    writeClipboardText = (text, successMessage) => {
      const reportCopyFailure = () => {
        setClipboardStatus(
          'Unable to copy to the clipboard. Allow clipboard access and try again.',
          true,
          5000,
        );
      };
      try {
        if (!navigator.clipboard) {
          reportCopyFailure();
          return;
        }
        navigator.clipboard.writeText(text)
          .then(() => setClipboardStatus(successMessage, false, 3000))
          .catch(reportCopyFailure);
      } catch (err) {
        reportCopyFailure();
      }
    };

    handlePaste = (event) => {
      const hadModifiers = this.clearMobileModifiers();
      if (hadModifiers) {
        this.closeMobileKeyboard();
      }
      const imageItem = Array.from(event.clipboardData?.items || []).find(
        (item) => item.kind === 'file' && item.type.startsWith('image/'),
      );
      if (!imageItem) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      const image = imageItem.getAsFile();
      if (!image) {
        setClipboardStatus('Unable to read the clipboard image.', true, 5000);
        return;
      }
      this.enqueueClipboardOperation(() => this.uploadTerminalImage(image));
    };

    // Resolves true once the terminal accepts input, or false after the timeout or disposal.
    waitUntilReady(timeoutMs) {
      if (this.ready) {
        return Promise.resolve(true);
      }
      if (this.disposed) {
        return Promise.resolve(false);
      }
      return new Promise((resolve) => {
        const waiter = (ready) => {
          window.clearTimeout(timer);
          this.readyWaiters.delete(waiter);
          resolve(ready);
        };
        const timer = window.setTimeout(() => waiter(false), timeoutMs);
        this.readyWaiters.add(waiter);
      });
    }

    settleReadyWaiters(ready) {
      for (const waiter of [...this.readyWaiters]) {
        waiter(ready);
      }
    }

    async insertPhoto(file) {
      if (this.disposed) {
        return;
      }
      setClipboardStatus('Preparing photo…');
      let photo;
      try {
        photo = await preparePhoto(file);
      } catch (err) {
        if (!this.disposed) {
          setClipboardStatus(
            'The photo could not be read. Try again or choose another image.',
            true,
            5000,
          );
        }
        return;
      }
      await this.uploadTerminalImage(photo, 'image/jpeg');
    }

    // Uploading does not need the terminal connection. Returning from a phone's camera app
    // reconnects the terminal, so the path is pasted once it accepts input again.
    async uploadTerminalImage(image, contentType = image.type) {
      if (this.disposed) {
        return;
      }

      const controller = new AbortController();
      this.imageUploadController = controller;
      setClipboardStatus('Uploading image…');
      try {
        const data = await apiRequest('/api/clipboard-images', {
          method: 'POST',
          headers: {
            'Content-Type': contentType,
            'CSRF-Token': csrfToken,
          },
          body: image,
          signal: controller.signal,
        });
        if (this.disposed || controller.signal.aborted) {
          return;
        }
        if (!this.ready) {
          setClipboardStatus('Image uploaded. Waiting for the terminal to reconnect…');
          if (!await this.waitUntilReady(imageReconnectTimeoutMs)) {
            if (!this.disposed) {
              setClipboardStatus(
                'The image was uploaded, but the terminal did not reconnect. Try again.',
                true,
                5000,
              );
            }
            return;
          }
        }
        this.pasteTerminalProgrammatically(data.path);
        setClipboardStatus('Image path pasted into the terminal.', false, 3000);
      } catch (err) {
        if (err.name !== 'AbortError') {
          setClipboardStatus(err.message || 'Unable to upload the image.', true, 5000);
        }
      } finally {
        if (this.imageUploadController === controller) {
          this.imageUploadController = null;
        }
      }
    }

    dimensions() {
      this.fitAddon.fit();
      const cols = Math.min(500, Math.max(2, this.terminal.cols));
      const rows = Math.min(200, Math.max(1, this.terminal.rows));
      if (cols !== this.terminal.cols || rows !== this.terminal.rows) {
        this.terminal.resize(cols, rows);
      }
      return { cols, rows };
    }

    updateTerminalFontSize(isMobile) {
      const fontSize = isMobile ? mobileTerminalFontSize : desktopTerminalFontSize;
      if (this.terminal.options.fontSize === fontSize) {
        return;
      }
      this.terminal.options.fontSize = fontSize;
      this.fitAndNotify();
    }

    fitAndNotify() {
      if (this.disposed || !terminalHost.isConnected || terminalHost.hidden) {
        return;
      }
      let size;
      try {
        size = this.dimensions();
      } catch (err) {
        return;
      }
      if (this.ready) {
        this.send({ type: 'resize', ...size });
      }
    }

    connect() {
      if (this.disposed || this.suspended) {
        return;
      }

      touchControlActivation.invalidate();
      this.cancelTouchScroll();
      this.resetMobileInput({ closeKeyboard: mobileLayoutQuery.matches });
      this.ready = false;
      updateMobileTerminalControls();
      setConnectionStatus('Connecting…');
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${protocol}//${window.location.host}/ws/terminal?session=${encodeURIComponent(this.sessionId)}`;
      const socket = new WebSocket(url);
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      this.displayedBytes = 0;

      socket.addEventListener('open', () => {
        if (this.socket !== socket || this.disposed) {
          socket.close(1000, 'Terminal changed.');
          return;
        }
        this.send({ type: 'attach', ...this.dimensions() });
        setConnectionStatus('Restoring terminal…');
      });

      socket.addEventListener('message', (event) => {
        if (this.socket !== socket || this.disposed) {
          return;
        }
        if (typeof event.data !== 'string') {
          const bytes = new Uint8Array(event.data);
          this.writeQueue = this.writeQueue.then(() => new Promise((resolve) => {
            if (this.socket !== socket || this.disposed) {
              resolve();
              return;
            }
            this.terminal.write(bytes, () => {
              this.confirmDisplayed(socket, bytes.length);
              resolve();
            });
          }));
          return;
        }

        let message;
        try {
          message = JSON.parse(event.data);
        } catch (err) {
          socket.close(4000, 'Invalid server message.');
          return;
        }

        if (message.type === 'snapshot') {
          touchControlActivation.invalidate();
          this.resetMobileInput({ closeKeyboard: mobileLayoutQuery.matches });
          this.ready = false;
          updateMobileTerminalControls();
          this.writeQueue = this.writeQueue.then(() => {
            if (this.socket !== socket || this.disposed) {
              return;
            }
            this.terminal.reset();
          });
          return;
        }
        if (message.type === 'ready') {
          this.writeQueue = this.writeQueue.then(() => {
            if (this.socket !== socket || this.disposed) {
              return;
            }
            this.ready = true;
            this.send({ type: 'theme', theme: currentTheme() });
            this.reconnectDelay = 250;
            updateMobileTerminalControls();
            this.settleReadyWaiters(true);
            setConnectionStatus('');
            if (!mobileLayoutQuery.matches) {
              this.terminal.focus();
            }
          });
          return;
        }
        if (message.type === 'exit') {
          touchControlActivation.invalidate();
          this.resetMobileInput({ closeKeyboard: mobileLayoutQuery.matches });
          this.ready = false;
          updateMobileTerminalControls();
          setConnectionStatus('Terminal process exited.', true);
          this.onSessionExit();
          return;
        }
        if (message.type === 'error') {
          setConnectionStatus(message.message || 'Terminal connection error.', true);
        }
      });

      socket.addEventListener('close', (event) => {
        if (this.socket !== socket || this.disposed) {
          return;
        }
        this.socket = null;
        touchControlActivation.invalidate();
        this.resetMobileInput({ closeKeyboard: mobileLayoutQuery.matches });
        this.ready = false;
        updateMobileTerminalControls();

        if (event.code === 4001) {
          setConnectionStatus('This session is open in another window.', false, { canTakeOver: true });
          return;
        }
        if (event.code === 4002 || event.code === 4004) {
          setConnectionStatus('Your login session has ended.', true);
          window.location.href = '/';
          return;
        }
        if (event.code === 4003) {
          setConnectionStatus('Terminal session ended.', true);
          this.onSessionExit();
          return;
        }
        if (noReconnectCloseCodes.has(event.code)) {
          setConnectionStatus(event.reason || 'Terminal connection closed.', true);
          return;
        }

        setConnectionStatus('Connection lost. Reconnecting…', true);
        this.scheduleReconnect();
      });

      socket.addEventListener('error', () => {
        if (this.socket === socket && !this.disposed) {
          setConnectionStatus('Terminal connection error.', true);
        }
      });
    }

    scheduleReconnect() {
      if (this.suspended) {
        return;
      }
      window.clearTimeout(this.reconnectTimer);
      const delay = this.reconnectDelay;
      this.reconnectDelay = Math.min(5000, this.reconnectDelay * 2);
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.attemptReconnect();
      }, delay);
    }

    async attemptReconnect() {
      if (this.disposed || this.suspended || this.socket || this.reconnectInProgress) {
        return;
      }

      this.reconnectInProgress = true;
      let shouldRetry = false;
      try {
        const data = await apiRequest('/api/terminal-sessions');
        if (this.disposed) {
          return;
        }
        if (!(data.sessions || []).some((session) => session.id === this.sessionId)) {
          setConnectionStatus('Terminal session ended.', true);
          this.onSessionExit();
          return;
        }
        this.connect();
      } catch (err) {
        shouldRetry = !(err instanceof ApiError) || err.status !== 401;
      } finally {
        this.reconnectInProgress = false;
        const retryImmediately = this.reconnectRequested;
        this.reconnectRequested = false;
        if (shouldRetry && !this.disposed && !this.socket) {
          if (retryImmediately) {
            this.attemptReconnect();
          } else {
            this.scheduleReconnect();
          }
        }
      }
    }

    reconnectNow() {
      if (this.disposed || this.suspended || this.socket) {
        return;
      }
      if (this.reconnectInProgress) {
        this.reconnectRequested = true;
        return;
      }
      if (this.reconnectTimer === null) {
        return;
      }
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.attemptReconnect();
    }

    setPageHidden(hidden) {
      if (this.disposed) {
        return;
      }
      if (hidden) {
        touchControlActivation.invalidate();
        this.cancelTouchScroll();
      }
      if (hidden === this.suspended) {
        if (!hidden) {
          this.reconnectNow();
        }
        return;
      }

      this.suspended = hidden;
      if (!hidden) {
        this.connect();
        return;
      }

      this.resetMobileInput();
      this.ready = false;
      updateMobileTerminalControls();
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectRequested = false;
      const socket = this.socket;
      this.socket = null;
      if (socket && (socket.readyState === WebSocket.CONNECTING
        || socket.readyState === WebSocket.OPEN)) {
        socket.close(1000, 'Page hidden.');
      }
    }

    confirmDisplayed(socket, bytes) {
      this.displayedBytes += bytes;
      if (this.displayedBytes >= confirmDisplayedBytes && this.socket === socket) {
        this.send({ type: 'displayed', bytes: this.displayedBytes });
        this.displayedBytes = 0;
      }
    }

    send(message) {
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify(message));
      }
    }

    dispose() {
      if (this.disposed) {
        return;
      }
      touchControlActivation.invalidate();
      this.resetMobileInput({ closeKeyboard: mobileLayoutQuery.matches });
      this.disposed = true;
      this.cancelTouchScroll();
      this.ready = false;
      updateMobileTerminalControls();
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectRequested = false;
      window.clearTimeout(this.resizeTimer);
      this.resizeObserver.disconnect();
      terminalHost.removeEventListener('click', this.focusTerminal);
      this.terminalElement.removeEventListener('keydown', this.handleBrowserPasteKeyDown, true);
      this.terminalElement.removeEventListener('paste', this.handlePaste, true);
      this.terminalElement.removeEventListener(
        'pointerdown',
        this.handleTouchScrollPointerDown,
      );
      this.terminalElement.removeEventListener(
        'pointermove',
        this.handleTouchScrollPointerMove,
      );
      this.terminalElement.removeEventListener('pointerup', this.handleTouchScrollPointerUp);
      this.terminalElement.removeEventListener(
        'pointercancel',
        this.handleTouchScrollPointerCancel,
      );
      if (this.imageUploadController) {
        this.imageUploadController.abort();
        this.imageUploadController = null;
      }
      this.settleReadyWaiters(false);
      this.inputDisposable.dispose();
      this.binaryDisposable.dispose();
      this.titleDisposable.dispose();
      this.selectionDisposable.dispose();
      this.osc52Disposable.dispose();
      if (this.socket && (this.socket.readyState === WebSocket.CONNECTING
        || this.socket.readyState === WebSocket.OPEN)) {
        this.socket.close(1000, 'Terminal changed.');
      }
      this.terminal.dispose();
      terminalHost.replaceChildren();
    }
  }

  function disposeActiveController() {
    voice.cancel();
    if (activeController) {
      activeController.dispose();
      activeController = null;
    }
    updateMobileTerminalControls();
  }

  function showEmptyTerminal(message, { offerSession = false } = {}) {
    disposeActiveController();
    activeSessionId = null;
    terminalHost.hidden = true;
    setConnectionStatus('');
    setClipboardStatus('');
    terminalPlaceholderMessage.textContent = message;
    terminalPlaceholderCreate.hidden = !offerSession;
    terminalPlaceholder.hidden = false;
    renderPreviews();
    updateTerminalUrl(null);
  }

  function selectSession(id, { closeSidebar = false } = {}) {
    const selectedSession = sessions.find((session) => session.id === id);
    if (!selectedSession) {
      return;
    }

    if (activeSessionId !== id || !activeController) {
      disposeActiveController();
      activeSessionId = id;
      terminalPlaceholder.hidden = true;
      terminalHost.hidden = false;
      activeController = new TerminalController(id, () => {
        window.setTimeout(() => {
          refreshSessions().catch((err) => setSessionError(err.message));
        }, 0);
      });
      updateMobileTerminalControls();
    }

    updateTerminalUrl(id);
    renderSessions();
    if (closeSidebar) {
      setSidebarOpen(false);
    }
  }

  const activePreviews = () => sessions.find((session) => session.id === activeSessionId)?.previews;

  async function listPreviews(directory) {
    return previewItems(await apiRequest(`/api/files?${new URLSearchParams({ path: directory })}`));
  }

  async function openPreviews() {
    setSessionError('');
    try {
      const { directory } = activePreviews();
      const items = await listPreviews(directory);
      if (!items.length) {
        await refreshSessions();
        return;
      }
      setSidebarOpen(false);
      // Closing the viewer returns the focus, which the hidden session list cannot take.
      if (mobileLayoutQuery.matches) sidebarToggle.focus({ preventScroll: true });
      viewer.open({ items, index: items.length - 1, listItems: () => listPreviews(directory) });
    } catch (err) {
      setSessionError(err.message);
    }
  }

  // A preview opens among the others of its session, any other file alone.
  async function openLinkedFile(path) {
    const directory = activePreviews()?.directory;
    let items = [];
    if (path === `${directory}/${fileName(path)}`) {
      items = await listPreviews(directory).catch(() => []);
    }
    const index = items.findIndex((item) => item.path === path);
    viewer.open(index === -1 ? { items: [{ name: fileName(path), path }], index: 0 }
      : { items, index, listItems: () => listPreviews(directory) });
  }

  function renderPreviews() {
    const count = activePreviews()?.count ?? 0;
    previewsButton.disabled = !count;
    previewsButton.title = count ? '' : 'No previews in this session';
    previewsCount.textContent = count;
    previewsCount.hidden = !count;
  }

  function renderSessions() {
    renderPreviews();
    renderSessionList(sessions, { activeId: activeSessionId, busy: mutationInProgress });
    const label = sessions.find((session) => session.id === activeSessionId)?.label ?? '';
    mobileSessionLabel.textContent = label;
    document.title = label ? `${label} — Terminal` : 'Terminal';
  }

  async function fetchSessions() {
    const changeCount = sessionChangeCount;
    const data = await apiRequest('/api/terminal-sessions');
    // A list requested before a name or position changed would briefly show the old one.
    if (changeCount === sessionChangeCount) {
      sessions = data.sessions || [];
    }
  }

  function postSession(directory) {
    return apiRequest('/api/terminal-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CSRF-Token': csrfToken },
      body: JSON.stringify({ currentSession: activeSessionId ?? undefined, directory }),
    });
  }

  async function refreshSessions({ createDefault = false, preferredSession = null } = {}) {
    await fetchSessions();

    if (createDefault && sessions.length === 0) {
      await postSession();
      await fetchSessions();
    }

    renderSessions();

    const requestedSession = preferredSession || activeSessionId;
    if (requestedSession && sessions.some((session) => session.id === requestedSession)) {
      selectSession(requestedSession);
      return;
    }

    if (sessions.length > 0) {
      selectSession(sessions[0].id);
      return;
    }

    showEmptyTerminal('No terminal session is open.', { offerSession: true });
  }

  // Labels follow the program in the foreground. A failed refresh needs no message of its own: the
  // terminal shows a lost connection, and the next refresh catches up.
  function refreshLabels() {
    if (document.hidden || mutationInProgress) {
      return;
    }
    refreshSessions().catch(() => {});
  }

  function refreshLabelsSoon() {
    labelRefreshTimer ??= window.setTimeout(() => {
      labelRefreshTimer = null;
      refreshLabels();
    }, labelRefreshDelayMs);
  }

  function setSessionsBusy(busy) {
    mutationInProgress = busy;
    for (const button of [createSessionBtn, chooseFolderBtn, terminalPlaceholderCreate]) button.disabled = busy;
    renderSessions();
  }

  // Resolves once the session exists, and shows it after that. Without a folder it starts where the active one is.
  async function startSession(directory) {
    setSessionError('');
    setSessionsBusy(true);
    let id;
    try {
      ({ session: { id } } = await postSession(directory));
    } catch (err) {
      setSessionsBusy(false);
      throw err;
    }
    refreshSessions({ preferredSession: id })
      .catch((err) => setSessionError(err.message))
      .finally(() => setSessionsBusy(false));
  }

  const createSession = () => startSession().catch((err) => setSessionError(err.message));

  // Changes run one after another, so that quick clicks on an arrow each move by one more place.
  function changeSession(id, createChange) {
    sessionChanges = sessionChanges.then(async () => {
      setSessionError('');
      try {
        const data = await apiRequest(`/api/terminal-sessions/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'CSRF-Token': csrfToken },
          body: JSON.stringify(createChange()),
        });
        sessionChangeCount += 1;
        sessions = data.sessions;
        renderSessions();
      } catch (err) {
        setSessionError(err.message);
      }
    });
  }

  async function deleteSession(session) {
    const confirmed = window.confirm(
      `Delete “${session.label}”? All processes running in this session will stop.`,
    );
    if (!confirmed) {
      return;
    }

    setSessionError('');
    setSessionsBusy(true);

    try {
      await apiRequest(`/api/terminal-sessions/${encodeURIComponent(session.id)}`, {
        method: 'DELETE',
        headers: { 'CSRF-Token': csrfToken },
      });

      if (activeSessionId === session.id) {
        showEmptyTerminal('Selecting another terminal session…');
      }
      await refreshSessions();
    } catch (err) {
      setSessionError(err.message);
      await refreshSessions().catch(() => {});
    } finally {
      setSessionsBusy(false);
    }
  }

  async function logout() {
    voice.cancel();
    uploads.cancel();
    setSessionError('');
    logoutButton.disabled = true;
    try {
      const response = await fetch('/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CSRF-Token': csrfToken,
        },
      });
      if (response.ok) {
        const data = await response.json();
        window.location.href = data.redirect;
        return;
      }
      setSessionError('Could not log out. Try again.');
    } catch (err) {
      setSessionError('Could not log out. Try again.');
    }
    logoutButton.disabled = false;
  }

  async function initialize() {
    try {
      const tokenResponse = await fetch('/csrf-token');
      const tokenData = await tokenResponse.json();
      csrfToken = tokenData.csrfToken || '';
      if (!csrfToken) {
        throw new Error('Unable to initialize request protection.');
      }
      uploads.enable(await apiRequest('/api/uploads'));
      scheduledJobs.enable();
      chooseFolderBtn.disabled = false;

      apiRequest('/api/voice').then((config) => {
        voice.config = config;
        voice.update();
      }).catch(() => {
        voice.config = { available: false };
        voice.update();
      });

      const requestedSession = new URL(window.location.href).searchParams.get('session');
      await refreshSessions({ createDefault: true, preferredSession: requestedSession });
      setSessionError('');
    } catch (err) {
      setSessionError(err.message || 'Unable to load terminal sessions.');
      showEmptyTerminal('Terminal sessions are unavailable.');
    }
  }

  sidebarToggle.addEventListener('click', () => {
    setSidebarOpen(!document.body.classList.contains('sessions-open'));
  });
  sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
  createSessionBtn.addEventListener('click', createSession);
  terminalPlaceholderCreate.addEventListener('click', createSession);
  previewsButton.addEventListener('click', openPreviews);
  logoutButton.addEventListener('click', logout);
  takeOverButton.addEventListener('click', () => activeController?.connect());
  for (const button of photoButtons) {
    // Keep desktop focus in the terminal while the picker is open.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => {
      if (button.disabled || !activeController?.ready) {
        return;
      }
      photoTarget = activeController;
      photoInput.value = '';
      photoInput.click();
    });
  }
  photoInput.addEventListener('change', () => {
    const [file] = photoInput.files;
    photoInput.value = '';
    const target = photoTarget;
    photoTarget = null;
    if (!file || !target) {
      return;
    }
    if (target.disposed) {
      setClipboardStatus(
        'The terminal session changed before the photo could be inserted.',
        true,
        5000,
      );
      return;
    }
    target.enqueueClipboardOperation(() => target.insertPhoto(file));
  });
  const mobileControlButton = (target) => {
    if (!target || typeof target.closest !== 'function') {
      return null;
    }
    const button = target.closest('[data-terminal-control]');
    if (!button || !mobileTerminalControls.contains(button)) {
      return null;
    }
    return button;
  };
  const mobileControlTargetAction = (target) => (
    mobileControlButton(target)?.dataset.terminalControl || null
  );
  const mobileControlAction = (target) => {
    const button = mobileControlButton(target);
    if (!button || button.disabled || !activeController) {
      return null;
    }
    return button.dataset.terminalControl;
  };
  const activateMobileControl = (
    action,
    controller = activeController,
    options = undefined,
  ) => {
    if (action && controller && controller === activeController) {
      controller.handleMobileControl(action, options);
      return true;
    }
    return false;
  };
  const showMobileControlFeedback = (target, action) => {
    const button = mobileControlButton(target);
    if (
      !button
      || button.disabled
      || button.dataset.terminalControl !== action
      || button.dataset.terminalModifier
    ) {
      return;
    }
    button.classList.remove('is-feedback-active');
    void button.offsetWidth;
    button.classList.add('is-feedback-active');
  };
  document.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary) {
      return;
    }
    if (event.pointerType !== 'touch') {
      touchControlActivation.reset();
      return;
    }

    const action = mobileControlAction(event.target);
    if (!action) {
      touchControlActivation.reset();
      return;
    }
    if (touchControlActivation.start(
      event.pointerId,
      action,
      activeController,
      event.clientX,
      event.clientY,
    )) {
      event.preventDefault();
    }
  }, true);
  document.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch' && event.isPrimary) {
      touchControlActivation.move(event.pointerId, event.clientX, event.clientY);
    }
  }, true);
  document.addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'touch' || !event.isPrimary) {
      return;
    }
    const releaseTarget = document.elementFromPoint(event.clientX, event.clientY);
    touchControlActivation.end(
      event.pointerId,
      mobileControlTargetAction(releaseTarget),
      event.timeStamp,
      event.clientX,
      event.clientY,
    );
  }, true);
  document.addEventListener('pointercancel', (event) => {
    if (event.pointerType === 'touch') {
      touchControlActivation.cancel(event.pointerId, event.timeStamp);
    }
  }, true);
  document.addEventListener('mousedown', (event) => {
    if (mobileControlAction(event.target)) {
      event.preventDefault();
    }
  }, true);
  document.addEventListener('click', (event) => {
    const targetAction = mobileControlTargetAction(event.target);
    const touchClick = touchControlActivation.consumeClick({
      action: targetAction,
      clientX: event.clientX,
      clientY: event.clientY,
      detail: event.detail,
      firesTouchEvents: event.sourceCapabilities?.firesTouchEvents,
      isControlTarget: Boolean(targetAction),
      pointerId: typeof event.pointerId === 'number' ? event.pointerId : null,
      pointerType: typeof event.pointerType === 'string' ? event.pointerType : '',
      timestamp: event.timeStamp,
    });
    if (touchClick) {
      event.preventDefault();
      event.stopPropagation();
      if (
        touchClick.kind === 'activate'
        && activateMobileControl(
          touchClick.action,
          touchClick.context,
          { manageKeyboard: true },
        )
      ) {
        showMobileControlFeedback(event.target, touchClick.action);
      }
      return;
    }

    const action = mobileControlAction(event.target);
    if (!action) {
      return;
    }
    const isNonPointingActivation = event.detail === 0
      || (event.pointerType === '' && event.pointerId === -1);
    if (isNonPointingActivation) {
      touchControlActivation.reset();
    }
    if (activateMobileControl(action, activeController, {
      manageKeyboard: !isNonPointingActivation,
    })) {
      showMobileControlFeedback(event.target, action);
    }
  }, true);
  const clearMobileControlFeedback = (event) => {
    if (event.animationName === 'mobile-terminal-key-feedback') {
      mobileControlButton(event.target)?.classList.remove('is-feedback-active');
    }
  };
  mobileTerminalControls.addEventListener('animationend', clearMobileControlFeedback);
  mobileTerminalControls.addEventListener('animationcancel', clearMobileControlFeedback);
  mobileLayoutQuery.addEventListener('change', (event) => {
    touchControlActivation.invalidate();
    requestMobileViewportSync();
    if (activeController) {
      activeController.updateTerminalFontSize(event.matches);
      if (!event.matches) {
        activeController.clearMobileModifiers();
        activeController.cancelTouchScroll();
      }
    }
  });

  function reconnectActiveSessionNow() {
    if (activeController) {
      activeController.reconnectNow();
    }
  }

  window.addEventListener('online', reconnectActiveSessionNow);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) voice.cancel();
    touchControlActivation.invalidate();
    if (!document.hidden) {
      requestMobileViewportSync();
    }
    if (activeController) {
      activeController.setPageHidden(document.hidden);
    }
  });

  window.addEventListener('focus', () => {
    requestMobileViewportSync();
    refreshLabels();
  });

  window.setInterval(refreshLabels, refreshIntervalMs);

  await initialize();
})().catch((err) => {
  const sessionError = document.getElementById('session-error');
  const placeholder = document.getElementById('terminal-placeholder-message');
  sessionError.textContent = err.message || 'Unable to initialize the terminal.';
  sessionError.hidden = false;
  placeholder.textContent = 'Terminal initialization failed.';
});
