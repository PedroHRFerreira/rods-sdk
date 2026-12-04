'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

// The top bar stays visible when Chromium hosts an untrusted page over the renderer.
const trustedHeaderHeight = 60;
const explicitLoopback = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

function normalizeBrowserUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!authority || authority.includes('@') || /[\\\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('Informe um endereço HTTPS ou HTTP local, sem credenciais na URL.');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('O endereço da aba é inválido.');
  }
  if (parsed.protocol !== 'https:' && !explicitLoopback.test(raw)) {
    throw new Error('Use HTTPS ou um endereço HTTP em localhost, 127.0.0.1 ou [::1].');
  }
  return parsed.href;
}

function browserBounds(window, rectangle) {
  const { x, y, width, height } = rectangle ?? {};
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const [contentWidth, contentHeight] = window.getContentSize();
  const left = Math.max(0, Math.ceil(x));
  const top = Math.max(trustedHeaderHeight, Math.ceil(y));
  const right = Math.min(contentWidth, Math.floor(x + width));
  const bottom = Math.min(contentHeight, Math.floor(y + height));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function deniedNavigation(entry, event) {
  if (!event.isMainFrame && (event.url === 'about:blank' || event.url === 'about:srcdoc')) return false;
  try {
    const url = new URL(normalizeBrowserUrl(event.url));
    return url.protocol === 'http:' && url.origin !== entry.localOrigin;
  } catch {
    return true;
  }
}

function createBrowserTabs({ window, onChange, electron = require('electron') }) {
  const { WebContentsView, session } = electron;
  const projectSessions = new Map();
  const views = new Map();
  let active;
  let lastUpdate;

  function projectSession(root) {
    if (!projectSessions.has(root)) {
      const partition = createHash('sha256').update(root).digest('hex');
      const browserSession = session.fromPartition('persist:rods-browser-' + partition);
      browserSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
      browserSession.setPermissionCheckHandler(() => false);
      browserSession.on('will-download', (event) => event.preventDefault());
      projectSessions.set(root, browserSession);
    }
    return projectSessions.get(root);
  }

  function emit(entry) {
    if (entry !== active || window.isDestroyed() || entry.contents.isDestroyed()) return;
    const history = entry.contents.navigationHistory;
    const update = {
      root: entry.root,
      id: entry.id,
      url: entry.url,
      loading: entry.loading,
      error: entry.error,
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward()
    };
    if (lastUpdate && Object.keys(update).every((field) => update[field] === lastUpdate[field])) return;
    lastUpdate = update;
    onChange?.(update);
  }

  function reportError(entry, message) {
    entry.loading = false;
    entry.error = message;
    emit(entry);
  }

  function load(entry, url) {
    const address = new URL(url);
    entry.localOrigin = address.protocol === 'http:' ? address.origin : undefined;
    entry.url = url;
    entry.loading = true;
    entry.error = null;
    const attempt = ++entry.attempt;
    emit(entry);
    // Browser events supply the failure when Chromium cancels a navigation.
    void entry.contents.loadURL(url).catch((error) => {
      if (entry.attempt !== attempt || entry.contents.isDestroyed()) return;
      if (error.code === 'ERR_ABORTED' || entry.error) return;
      reportError(entry, 'Não foi possível carregar a página.');
    });
  }

  function createEntry(root, id) {
    const view = new WebContentsView({
      webPreferences: {
        session: projectSession(root),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        disableDialogs: true,
        navigateOnDragDrop: false,
        devTools: false
      }
    });
    view.setVisible(false);
    const contents = view.webContents;
    const entry = { root, id, view, contents, attempt: 0, loading: false, error: null };

    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', (event) => event.preventDefault());
    const guard = (event) => {
      if (!deniedNavigation(entry, event) &&
          (!event.isMainFrame || !entry.agentOrigin || new URL(event.url).origin === entry.agentOrigin)) return;
      event.preventDefault();
      if (event.isMainFrame) reportError(entry, 'A aba bloqueou uma navegação fora dos endereços permitidos.');
    };
    contents.on('will-frame-navigate', guard);
    contents.on('will-redirect', guard);
    contents.on('did-start-navigation', (event) => {
      if (!event.isMainFrame || event.isSameDocument) return;
      entry.loading = true;
      entry.error = null;
      emit(entry);
    });
    contents.on('did-stop-loading', () => {
      entry.loading = false;
      emit(entry);
    });
    function recordUrl(url) {
      if (!deniedNavigation(entry, { url, isMainFrame: true })) entry.url = normalizeBrowserUrl(url);
      emit(entry);
    }
    contents.on('did-navigate', (_event, url) => recordUrl(url));
    contents.on('did-navigate-in-page', (_event, url, mainFrame) => {
      if (mainFrame) recordUrl(url);
    });
    contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3 && !entry.error) reportError(entry, 'Não foi possível carregar a página.');
    });
    contents.on('render-process-gone', () => reportError(entry, 'O navegador desta aba foi interrompido.'));
    return entry;
  }

  function layout() {
    if (!active || window.isDestroyed()) return;
    const bounds = browserBounds(window, active.bounds);
    if (bounds) active.view.setBounds(bounds);
    active.view.setVisible(Boolean(bounds));
  }

  function hide() {
    const entry = active;
    active = undefined;
    lastUpdate = undefined;
    if (!entry || window.isDestroyed()) return;
    entry.view.setVisible(false);
    window.contentView.removeChildView(entry.view);
  }

  function key(root, id) {
    return JSON.stringify([root, id]);
  }

  function show(root, tab, bounds) {
    const configuredUrl = normalizeBrowserUrl(tab.url);
    const id = key(root, tab.id);
    let entry = views.get(id);
    if (entry?.contents.isDestroyed()) {
      close(root, tab.id);
      entry = undefined;
    }
    if (!entry) {
      entry = createEntry(root, tab.id);
      views.set(id, entry);
    }
    if (active !== entry) {
      hide();
      active = entry;
      window.contentView.addChildView(entry.view);
    }
    entry.bounds = bounds;
    layout();
    if (entry.configuredUrl !== configuredUrl) {
      entry.configuredUrl = configuredUrl;
      load(entry, configuredUrl);
    } else {
      emit(entry);
    }
  }

  async function readForAgent(root, tab, link, authorized) {
    const deadline = Date.now() + 10_000;
    while (authorized() && Date.now() < deadline &&
        (active?.root !== root || active.id !== tab.id || !active.view.getVisible() || active.loading)) {
      await delay(80);
    }
    if (!authorized()) throw new Error('O acesso à aba foi interrompido.');
    const entry = active;
    if (!entry || entry.root !== root || entry.id !== tab.id || !entry.view.getVisible()) {
      throw new Error('Abra esta aba no painel Abas para acompanhá-la ao vivo.');
    }
    if (entry.loading || entry.error) throw new Error('A página ainda não está disponível.');
    const origin = new URL(tab.url).origin;
    if (new URL(entry.contents.getURL()).origin !== origin) {
      throw new Error('A aba está fora do site autorizado.');
    }
    if (link !== undefined) {
      const target = entry.agentLinks?.[link];
      if (!target || entry.agentPage !== entry.contents.getURL()) throw new Error('Leia a aba novamente antes de seguir um link.');
      entry.agentOrigin = origin;
      try {
        await entry.contents.loadURL(normalizeBrowserUrl(target));
      } catch {
        throw new Error('Não foi possível abrir o link dentro do site autorizado.');
      } finally {
        entry.agentOrigin = undefined;
      }
      if (active !== entry || new URL(entry.contents.getURL()).origin !== origin) {
        throw new Error('O link saiu da aba ou do site autorizado.');
      }
    }
    const pageUrl = entry.contents.getURL();
    const page = await entry.contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => ({
      url: location.href,
      title: document.title.slice(0, 200),
      text: document.body?.innerText.slice(0, 14000) ?? '',
      links: Array.from(document.links)
        .filter(link => link.origin === location.origin && link.getClientRects().length && link.innerText.trim())
        .slice(0, 40)
        .map(link => ({ label: link.innerText.trim().slice(0, 160), url: link.href }))
    }))()` }]);
    if (!authorized() || active !== entry || page.url !== pageUrl || entry.contents.getURL() !== pageUrl) {
      throw new Error('A aba mudou durante a leitura.');
    }
    entry.agentPage = pageUrl;
    entry.agentLinks = page.links.map(({ url }) => new URL(url).origin === origin ? url : undefined);
    return { title: page.title, text: page.text, links: page.links.map(({ label }, index) => ({ index, label })) };
  }

  function close(root, id) {
    const viewKey = key(root, id);
    const entry = views.get(viewKey);
    if (!entry) return;
    if (active === entry) hide();
    views.delete(viewKey);
    if (!entry.contents.isDestroyed()) entry.contents.close({ waitForBeforeUnload: false });
  }

  function dispose() {
    window.removeListener('resize', layout);
    window.removeListener('closed', dispose);
    for (const entry of views.values()) close(entry.root, entry.id);
    projectSessions.clear();
  }

  function navigate(url) {
    const normalized = normalizeBrowserUrl(url);
    if (active && !active.contents.isDestroyed()) load(active, normalized);
  }

  function historyCommand(direction) {
    if (!active || active.contents.isDestroyed()) return;
    const history = active.contents.navigationHistory;
    const back = direction === 'back';
    if (back ? history.canGoBack() : history.canGoForward()) {
      // History navigation is initiated by a trusted control using a previously approved address.
      const offset = back ? -1 : 1;
      const items = history.getAllEntries();
      const address = items[history.getActiveIndex() + offset]?.url;
      if (address) {
        const target = new URL(normalizeBrowserUrl(address));
        active.localOrigin = target.protocol === 'http:' ? target.origin : undefined;
      }
      if (back) history.goBack();
      else history.goForward();
    }
  }

  window.on('resize', layout);
  window.once('closed', dispose);
  return {
    show, hide, close, dispose, navigate, readForAgent,
    back: () => historyCommand('back'),
    forward: () => historyCommand('forward'),
    reload() {
      if (active && !active.contents.isDestroyed()) load(active, normalizeBrowserUrl(active.url));
    },
    currentUrl: () => active && !active.contents.isDestroyed() ? normalizeBrowserUrl(active.url) : undefined
  };
}

module.exports = { createBrowserTabs, normalizeBrowserUrl };
