(() => {
  'use strict';

  if (window.__pekoOverlayController) {
    return;
  }

  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
  const HOST_ID = 'peko-companion-overlay-root';
  const MIN_HEIGHT = 180;
  const MAX_HEIGHT = 600;
  const VIEWPORT_MARGIN = 20;

  const state = {
    host: null,
    popover: null,
    iframe: null,
    token: null,
    closing: false,
    closeTimer: null,
  };

  function maxAllowedHeight() {
    return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, window.innerHeight - VIEWPORT_MARGIN));
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  }

  function detachListeners() {
    window.removeEventListener('message', onWindowMessage);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onViewportResize);
  }

  function attachListeners() {
    window.addEventListener('message', onWindowMessage);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportResize);
  }

  function notifyOverlayClosed(token) {
    if (!token) return;
    try {
      const maybePromise = chrome.runtime.sendMessage({
        type: 'overlay_closed',
        payload: { token },
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // Extension context may be invalidated on reload.
    }
  }

  function finishTeardown() {
    if (state.closeTimer !== null) {
      clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
    if (state.host && state.host.parentNode) {
      state.host.parentNode.removeChild(state.host);
    }
    const stale = document.getElementById(HOST_ID);
    if (stale && stale.parentNode) {
      stale.parentNode.removeChild(stale);
    }
    state.host = null;
    state.popover = null;
    state.iframe = null;
    state.token = null;
    state.closing = false;
  }

  function closeOverlay(notifyBackground = false) {
    if (!state.host && !state.closing) {
      return;
    }
    detachListeners();
    const prevToken = state.token;
    state.token = null;

    if (notifyBackground && prevToken) {
      notifyOverlayClosed(prevToken);
    }

    if (!state.host) {
      finishTeardown();
      return;
    }

    if (!notifyBackground || prefersReducedMotion() || !state.popover) {
      finishTeardown();
      return;
    }

    state.closing = true;
    state.popover.classList.remove('is-open');
    state.closeTimer = setTimeout(() => {
      finishTeardown();
    }, 120);
  }

  function onViewportResize() {
    if (!state.popover || state.closing) return;
    const maxH = maxAllowedHeight();
    const currentH = parseFloat(state.popover.style.height);
    if (Number.isFinite(currentH) && currentH > maxH) {
      state.popover.style.height = `${maxH}px`;
    }
    if (state.iframe?.contentWindow) {
      try {
        state.iframe.contentWindow.postMessage(
          { type: 'peko:overlay-viewport', maxHeight: maxH },
          EXT_ORIGIN
        );
      } catch {
        // Frame may already be tearing down.
      }
    }
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape' || !state.host || state.closing) return;
    event.preventDefault();
    event.stopPropagation();
    closeOverlay(true);
  }

  function onWindowMessage(event) {
    if (!state.iframe || event.source !== state.iframe.contentWindow || event.origin !== EXT_ORIGIN) {
      return;
    }
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'peko:overlay-resize') {
      if (!state.popover || state.closing) return;
      if (typeof data.height === 'number' && Number.isFinite(data.height)) {
        const clamped = Math.max(MIN_HEIGHT, Math.min(maxAllowedHeight(), Math.ceil(data.height)));
        state.popover.style.height = `${clamped}px`;
      }
      if (data.theme === 'dark' || data.theme === 'light') {
        state.popover.dataset.theme = data.theme;
      }
    } else if (data.type === 'peko:overlay-close') {
      closeOverlay(true);
    }
  }

  function openOverlay({ token, tabId }) {
    detachListeners();
    finishTeardown();

    const mountRoot = document.documentElement || document.body;
    if (!mountRoot) {
      throw new Error('Document root unavailable for overlay injection');
    }

    const initialTheme = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches
      ? 'dark'
      : 'light';
    const initialMaxH = maxAllowedHeight();

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute(
      'style',
      'all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; display: block !important;'
    );

    if (typeof host.attachShadow !== 'function') {
      throw new Error('Shadow DOM unsupported on document element');
    }

    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .peko-backdrop {
        position: fixed;
        inset: 0;
        background: transparent;
        pointer-events: auto;
      }
      .peko-popover {
        position: fixed;
        top: 10px;
        right: 12px;
        width: 420px;
        max-width: calc(100vw - 24px);
        height: 340px;
        max-height: calc(100vh - 20px);
        border-radius: 16px;
        overflow: hidden;
        pointer-events: auto;
        box-sizing: border-box;
        background: #f5f5f7;
        box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.09), 0 18px 48px rgba(0, 0, 0, 0.16), 0 4px 12px rgba(0, 0, 0, 0.07);
        transform-origin: top right;
        opacity: 0;
        transform: translateY(-6px) scale(0.985);
        transition: height 140ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .peko-popover.is-open {
        opacity: 1;
        transform: translateY(0) scale(1);
      }
      .peko-popover[data-theme="dark"] {
        background: #000000;
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.14), 0 22px 56px rgba(0, 0, 0, 0.65), 0 4px 16px rgba(0, 0, 0, 0.45);
      }
      .peko-iframe {
        display: block;
        width: 100%;
        height: 100%;
        border: 0;
        background: transparent;
      }
      @media (prefers-reduced-motion: reduce) {
        .peko-popover {
          transition: none;
          transform: none;
        }
        .peko-popover.is-open {
          transform: none;
        }
      }
    `;

    const backdrop = document.createElement('div');
    backdrop.className = 'peko-backdrop';
    backdrop.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      closeOverlay(true);
    });

    const popover = document.createElement('div');
    popover.className = 'peko-popover';
    popover.dataset.theme = initialTheme;

    const iframe = document.createElement('iframe');
    iframe.className = 'peko-iframe';
    iframe.setAttribute('allow', 'clipboard-write');
    iframe.setAttribute('title', 'Peko Companion');
    iframe.src = chrome.runtime.getURL(
      `popup.html?mode=overlay&tabId=${encodeURIComponent(String(tabId))}&token=${encodeURIComponent(
        token || ''
      )}&maxH=${initialMaxH}`
    );

    iframe.addEventListener('load', () => {
      if (!state.iframe || state.iframe !== iframe || state.closing) return;
      try {
        iframe.contentWindow?.postMessage(
          { type: 'peko:overlay-viewport', maxHeight: maxAllowedHeight() },
          EXT_ORIGIN
        );
        iframe.focus();
      } catch {
        // Ignore cross-frame focus restrictions.
      }
    });

    popover.appendChild(iframe);
    shadow.appendChild(style);
    shadow.appendChild(backdrop);
    shadow.appendChild(popover);

    state.host = host;
    state.popover = popover;
    state.iframe = iframe;
    state.token = token || null;
    state.closing = false;

    attachListeners();
    mountRoot.appendChild(host);

    if (prefersReducedMotion()) {
      popover.classList.add('is-open');
    } else {
      requestAnimationFrame(() => {
        if (state.popover === popover && !state.closing) {
          popover.classList.add('is-open');
        }
      });
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;
    switch (message.type) {
      case 'peko_overlay_ping':
        sendResponse({ ok: true, open: Boolean(state.host && !state.closing) });
        return false;
      case 'peko_overlay_open':
        try {
          openOverlay(message);
          sendResponse({ ok: true, open: true });
        } catch (error) {
          sendResponse({ ok: false, error: error?.message || String(error) });
        }
        return false;
      case 'peko_overlay_close':
        closeOverlay(false);
        sendResponse({ ok: true, open: false });
        return false;
      default:
        return false;
    }
  });

  window.__pekoOverlayController = {
    openOverlay,
    closeOverlay,
  };
})();
