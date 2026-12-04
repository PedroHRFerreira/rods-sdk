import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { createBrowserTabs, normalizeBrowserUrl } = require('../desktop/browser-tabs.cjs');

function event(url: string, isMainFrame = true) {
  return {
    url,
    isMainFrame,
    prevented: false,
    preventDefault() { this.prevented = true; }
  };
}

class BrowserSession extends EventEmitter {
  request?: (...args: unknown[]) => void;
  check?: () => boolean;
  setPermissionRequestHandler(handler: (...args: unknown[]) => void) { this.request = handler; }
  setPermissionCheckHandler(handler: () => boolean) { this.check = handler; }
}

class BrowserContents extends EventEmitter {
  requests: string[] = [];
  popup?: () => { action: string };
  closed = false;
  navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false
  };

  setWindowOpenHandler(handler: () => { action: string }) { this.popup = handler; }
  async loadURL(address: string) { this.requests.push(address); }
  isDestroyed() { return this.closed; }
  close() { this.closed = true; }
}

class BrowserView {
  readonly webContents = new BrowserContents();
  bounds?: { x: number; y: number; width: number; height: number };
  visible = true;
  constructor(readonly options: { webPreferences: Record<string, unknown> }) {}
  setVisible(visible: boolean) { this.visible = visible; }
  setBounds(bounds: BrowserView['bounds']) { this.bounds = bounds; }
}

function fixture() {
  const children = new Set<BrowserView>();
  const sessions = new Map<string, BrowserSession>();
  const updates: Array<{ root: string; id: string; url: string; loading: boolean; error: string | null }> = [];
  const window = Object.assign(new EventEmitter(), {
    getContentSize: () => [700, 500],
    isDestroyed: () => false,
    contentView: {
      addChildView: (view: BrowserView) => children.add(view),
      removeChildView: (view: BrowserView) => children.delete(view)
    }
  });
  const tabs = createBrowserTabs({
    window,
    onChange: (data: typeof updates[number]) => updates.push(data),
    electron: {
      WebContentsView: BrowserView,
      session: {
        fromPartition(partition: string) {
          const browserSession = new BrowserSession();
          sessions.set(partition, browserSession);
          return browserSession;
        }
      }
    }
  });
  return { tabs, children, sessions, updates, window, view: () => [...children][0] };
}

test('browser tabs accept HTTPS and explicit HTTP loopback addresses', () => {
  for (const [input, expected] of [
    [' https://example.com/issue?q=1 ', 'https://example.com/issue?q=1'],
    ['http://localhost:3000', 'http://localhost:3000/'],
    ['http://127.0.0.1:4000/a', 'http://127.0.0.1:4000/a'],
    ['http://[::1]:3000', 'http://[::1]:3000/']
  ]) {
    assert.equal(normalizeBrowserUrl(input), expected);
  }
  for (const input of [
    'file:///etc/hosts', 'data:text/html,hello', 'javascript:void(0)', 'ftp://example.com',
    'http://example.com', 'http://localhost.example.com', 'http://2130706433',
    'https://user:password@example.com', 'https://@example.com', 'https:example.com',
    'https:///example.com', 'https://example.com\\path', 'https://exa\tmple.com', undefined
  ]) {
    assert.throws(() => normalizeBrowserUrl(input), /endereço|HTTPS/);
  }
});

test('browser tabs isolate project sessions and keep hidden tab events out of the active view', () => {
  const { tabs, view, sessions, updates, children, window } = fixture();
  const panel = { x: 400, y: 10, width: 400, height: 500 };
  const original = { id: 'reference', url: 'https://example.com/docs' };
  tabs.show('/projects/a', original, panel);
  const first = view();
  assert.deepEqual(first.bounds, { x: 400, y: 60, width: 300, height: 440 });
  assert.equal(first.options.webPreferences.sandbox, true);
  assert.equal(first.options.webPreferences.contextIsolation, true);
  assert.equal(first.options.webPreferences.nodeIntegration, false);
  assert.equal(first.options.webPreferences.preload, undefined);
  assert.equal(first.options.webPreferences.webSecurity, true);
  assert.deepEqual(first.webContents.popup?.(), { action: 'deny' });
  const projectSession = [...sessions.values()][0];
  assert.equal(projectSession.check?.(), false);
  projectSession.request?.(first.webContents, 'media', (permission: boolean) => assert.equal(permission, false));
  const download = event('https://example.com/download');
  projectSession.emit('will-download', download);
  assert.equal(download.prevented, true);

  tabs.show('/projects/a', { ...original, id: 'preview' }, panel);
  const second = view();
  assert.equal(second.options.webPreferences.session, first.options.webPreferences.session);
  tabs.show('/projects/b', original, panel);
  assert.notEqual(view().options.webPreferences.session, first.options.webPreferences.session);
  assert.equal(sessions.size, 2);
  const previous = updates.length;

  first.webContents.emit('did-navigate', {}, 'https://example.com/hidden-route');
  assert.equal(updates.length, previous);
  tabs.show('/projects/a', original, panel);
  assert.equal(view(), first);
  assert.equal(tabs.currentUrl(), 'https://example.com/hidden-route');
  assert.deepEqual(first.webContents.requests, ['https://example.com/docs']);
  tabs.show('/projects/a', original, { x: 400, y: 50, width: 50, height: 8 });
  assert.equal(first.visible, false);
  tabs.hide();
  assert.equal(children.size, 0);
  assert.equal(tabs.currentUrl(), undefined);
  window.emit('closed');
  assert.equal(first.webContents.closed, true);
  assert.equal(second.webContents.closed, true);
});

test('browser navigation checks redirects, frames and the explicitly opened local origin', () => {
  const { tabs, view, updates } = fixture();
  tabs.show('/project', { id: 'preview', url: 'https://example.com' }, { x: 400, y: 70, width: 300, height: 400 });
  const contents = view().webContents;
  const redirect = event('http://localhost:3000/');
  const child = event('file:///tmp/app.html', false);
  const inert = event('about:blank', false);
  contents.emit('will-redirect', redirect);
  contents.emit('will-frame-navigate', child);
  contents.emit('will-frame-navigate', inert);
  assert.equal(redirect.prevented, true);
  assert.equal(child.prevented, true);
  assert.equal(inert.prevented, false);
  assert.match(updates.at(-1)?.error ?? '', /bloqueou/);
  assert.equal(tabs.currentUrl(), 'https://example.com/');

  tabs.navigate('http://localhost:3000/');
  const sameOrigin = event('http://localhost:3000/preview');
  const otherOrigin = event('http://localhost:3001/');
  contents.emit('will-frame-navigate', sameOrigin);
  contents.emit('will-redirect', otherOrigin);
  assert.equal(sameOrigin.prevented, false);
  assert.equal(otherOrigin.prevented, true);
  assert.throws(() => tabs.navigate('file:///tmp/app.html'));
  assert.deepEqual(contents.requests, ['https://example.com/', 'http://localhost:3000/']);
  tabs.close('/project', 'preview');
  assert.equal(contents.closed, true);
});
