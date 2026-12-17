import test from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const listeners = [];
  return {
    addListener(fn, filter) { listeners.push({ fn, filter }); },
    fire(...args) {
      let handled = false;
      for (const { fn, filter } of listeners) {
        if (!filter?.types || filter.types.includes(args[0].type)) handled = fn(...args) === true || handled;
      }
      return handled;
    },
  };
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

async function setup(savedSession = {}) {
  const changed = event();
  const frames = new Map();
  let activeFrame;
  function storage(initial = {}) {
    const data = structuredClone(initial);
    return {
      data,
      async get(keys) {
        return structuredClone(keys === null ? data : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in data).map((k) => [k, data[k]])));
      },
      async set(values) { Object.assign(data, structuredClone(values)); },
      async remove(keys) { for (const key of [keys].flat()) delete data[key]; },
    };
  }
  const chrome = {
    storage: { local: storage({ mode: 'auto', domains: ['proxied.test'] }), session: storage(savedSession), onChanged: changed },
    extension: { inIncognitoContext: false },
    webNavigation: {
      onCommitted: event(),
      async getFrame({ documentId }) { return documentId ? frames.get(documentId) : activeFrame; },
    },
    runtime: {
      onInstalled: event(), onStartup: event(), onMessage: event(), getURL: (file) => `chrome-extension://detour/${file}`,
      getContexts: async ({ documentUrls }) => documentUrls.includes(activeFrame?.url) ? [activeFrame] : [],
    },
    declarativeNetRequest: { updateDynamicRules: async () => {}, getSessionRules: async () => [], updateSessionRules: async () => {} },
    proxy: { settings: { set: async () => {} }, onProxyError: event() },
    privacy: { network: { webRTCIPHandlingPolicy: { set: async () => {}, clear: async () => {} } } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    tabs: { get: async () => ({ url: activeFrame?.url }), query: async () => [{ id: 1 }], onUpdated: event(), onRemoved: event() },
    webRequest: Object.fromEntries(['onAuthRequired', 'onBeforeRequest', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'].map((name) => [name, event()])),
    i18n: { getMessage: (key) => key },
  };
  globalThis.chrome = chrome;
  await import(`../extension/background.js?test=${Math.random()}`);
  const request = (id, host, type = 'main_frame') => ({
    requestId: id, tabId: 1, frameId: 0, type, url: `http://${host}/`, fromCache: false,
    documentId: type === 'main_frame' ? undefined : activeFrame?.documentId,
  });
  function commit(url, documentId) {
    activeFrame = { tabId: 1, frameId: 0, url, documentId, documentLifecycle: 'active' };
    frames.set(documentId, activeFrame);
    chrome.webNavigation.onCommitted.fire(activeFrame);
  }
  return { chrome, request, commit, hosts: () => chrome.storage.session.data['page:1'] ?? {} };
}

test('only a committed navigation replaces the current document and its pending resources', async () => {
  const { chrome: c, request, hosts, commit } = await setup();
  const old = request('old', 'old.direct.test');
  c.webRequest.onBeforeRequest.fire(old);
  commit(old.url, 'old-doc');
  await flush();
  const asset = request('asset', 'slow.direct.test', 'image');
  c.webRequest.onBeforeRequest.fire(asset);
  const noContent = request('empty', 'empty.direct.test');
  c.webRequest.onBeforeRequest.fire(noContent);
  c.webRequest.onCompleted.fire({ ...noContent, statusCode: 204 });
  await flush();
  assert.deepEqual(Object.keys(hosts()).sort(), ['old.direct.test', 'slow.direct.test']);
  const next = request('new', 'new.direct.test');
  c.webRequest.onBeforeRequest.fire(next);
  c.webRequest.onCompleted.fire(next);
  commit(next.url, 'new-doc');
  c.webRequest.onErrorOccurred.fire({ ...asset, error: 'net::ERR_CONNECTION_RESET' });
  await flush();
  assert.deepEqual(Object.keys(hosts()), ['new.direct.test']);
  commit(old.url, 'old-doc');
  await flush();
  assert.deepEqual(hosts()['slow.direct.test'], { proxied: false, failed: true });
  assert.deepEqual(Object.keys(hosts()).sort(), ['old.direct.test', 'slow.direct.test']);
});

test('tab close removes page data after outstanding writes finish', async () => {
  const { chrome: c, request } = await setup({ 'history:1': { cached: { 'earlier.test': { proxied: false, failed: false } } } });
  const r = request('request', 'proxied.test');
  const set = c.storage.session.set;
  let release;
  c.storage.session.set = async (values) => {
    c.storage.session.set = set;
    await new Promise((resolve) => { release = resolve; });
    await set(values);
  };
  c.webRequest.onBeforeRequest.fire(r);
  await flush();
  c.webRequest.onCompleted.fire(r);
  c.tabs.onRemoved.fire(1);
  release();
  await flush();
  assert.equal(c.storage.session.data['page:1'], undefined);
  assert.equal(c.storage.session.data['tracking:1'], undefined);
  assert.equal(c.storage.session.data['history:1'], undefined);
});

test('a later proxy error cannot be erased by an earlier success waiting on storage', async () => {
  const { chrome: c, request } = await setup();
  c.storage.local.data.lastProxyError = 1;
  const get = c.storage.local.get;
  let release;
  c.storage.local.get = async (keys) => {
    const value = await get(keys);
    await new Promise((resolve) => { release = resolve; });
    return value;
  };
  c.webRequest.onCompleted.fire(request('success', 'proxied.test'));
  await new Promise(setImmediate);
  c.storage.local.get = get;
  c.proxy.onProxyError.fire({});
  release();
  await flush();
  assert.ok(c.storage.local.data.lastProxyError > 1);
});

test('proxy control failure does not prevent WebRTC policy or mode badge updates', async () => {
  const { chrome: c } = await setup();
  c.storage.local.data.blockWebRtc = true;
  let policyApplied = false;
  let badge;
  c.proxy.settings.set = async () => { throw new Error('controlled by another extension'); };
  c.privacy.network.webRTCIPHandlingPolicy.set = async () => { policyApplied = true; };
  c.action.setBadgeText = async ({ text }) => { badge = text; };
  const originalError = console.error;
  console.error = () => {};
  try {
    c.runtime.onStartup.fire();
    await flush();
    assert.equal(policyApplied, true);
    assert.equal(badge, 'A');
  } finally {
    console.error = originalError;
  }
});


test('a worker restart preserves the redirect chain and the owner of a late resource', async () => {
  const before = await setup();
  before.commit('http://existing.direct.test/', 'previous');
  const asset = before.request('asset', 'asset.direct.test', 'image');
  before.chrome.webRequest.onBeforeRequest.fire(asset);
  const first = before.request('redirect', 'first.direct.test');
  before.chrome.webRequest.onBeforeRequest.fire(first);
  before.chrome.webRequest.onBeforeRedirect.fire(first);
  await flush();
  const { chrome: c, hosts, commit } = await setup(before.chrome.storage.session.data);
  const landing = { ...first, url: 'http://landing.direct.test/' };
  c.webRequest.onBeforeRequest.fire(landing);
  commit(landing.url, 'new');
  c.webRequest.onCompleted.fire(landing);
  c.webRequest.onErrorOccurred.fire({ ...asset, error: 'net::ERR_CONNECTION_RESET' });
  await flush();
  assert.deepEqual(Object.keys(hosts()).sort(), ['first.direct.test', 'landing.direct.test']);
  assert.deepEqual(c.storage.session.data['tracking:1'].requests, {});
});

test('confirmation only accepts the current top-level document', async () => {
  const { chrome: c, commit } = await setup();
  c.storage.local.data.mode = 'direct';
  const url = c.runtime.getURL('confirm.html') + '#https://proxied.test/';
  commit(url, 'current');
  const granted = [];
  c.declarativeNetRequest.updateSessionRules = async ({ addRules }) => granted.push(...addRules);
  async function authorize(frameId, documentId) {
    return new Promise((resolve) => {
      const handled = c.runtime.onMessage.fire({ type: 'confirm-direct', action: 'direct' },
        { tab: { id: 1 }, url, frameId, documentId }, resolve);
      if (!handled) resolve({ ok: false });
    });
  }
  assert.equal((await authorize(1, 'child')).ok, false);
  assert.equal((await authorize(0, 'replaced')).ok, false);
  assert.deepEqual(granted, []);
  assert.equal((await authorize(0, 'current')).ok, true);
  assert.deepEqual(granted[0].condition.tabIds, [1]);
});

test('Auto approval preserves Direct protection unless the expected PAC is effective', async () => {
  const { chrome: c, commit } = await setup();
  c.storage.local.data.mode = 'direct';
  const url = c.runtime.getURL('confirm.html') + '#https://proxied.test/';
  commit(url, 'current');
  let guard = true;
  c.declarativeNetRequest.updateDynamicRules = async ({ addRules }) => { guard = addRules.length > 0; };
  for (const [levelOfControl, value] of [
    ['controlled_by_other_extensions', { mode: 'direct' }],
    ['controlled_by_this_extension', { mode: 'pac_script', pacScript: { data: 'stale', mandatory: true } }],
  ]) {
    c.proxy.settings.get = async () => ({ levelOfControl, value });
    const reply = await new Promise((resolve) => c.runtime.onMessage.fire({ type: 'confirm-direct', action: 'auto' },
      { tab: { id: 1 }, url, frameId: 0, documentId: 'current' }, resolve));
    assert.equal(reply.ok, false);
    assert.equal(c.storage.local.data.mode, 'direct');
    assert.equal(guard, true);
  }
});

test('only the configured proxy receives credentials, once per request', async () => {
  const { chrome: c, request } = await setup();
  const state = c.storage.local.data;
  const proxy = { scheme: 'https', host: '[2001:db8::1]', port: 443, username: 'user' };
  state.proxy = proxy;
  const details = { ...request('auth', 'proxied.test'), isProxy: true, challenger: { host: '2001:DB8::1', port: 443 } };
  const auth = (changes = {}) => new Promise((resolve) => c.webRequest.onAuthRequired.fire({ ...details, ...changes }, resolve));
  assert.deepEqual(await auth({ isProxy: false }), {});
  assert.deepEqual(await auth({ challenger: { host: '2001:db8::2', port: 443 } }), {});
  assert.deepEqual(await auth({ challenger: { host: proxy.host, port: 80 } }), {});
  state.mode = 'direct';
  assert.deepEqual(await auth(), {});
  state.mode = 'global';
  state.proxy = { ...proxy, scheme: 'socks5' };
  assert.deepEqual(await auth(), {});
  state.proxy = { ...proxy, username: '' };
  assert.deepEqual(await auth(), {});
  state.proxy = proxy;
  assert.deepEqual(await auth(), { authCredentials: { username: 'user', password: '' } });
  assert.deepEqual(await auth(), { cancel: true });
  await flush();
  assert.ok(state.lastProxyError > 0);
  state.proxy = { scheme: 'http', host: 'proxy.test', port: 80, username: 'new', password: ' padded ' };
  for (const event of ['onErrorOccurred', 'onCompleted']) {
    c.webRequest[event].fire(details);
    assert.deepEqual(await auth({ challenger: { host: 'PROXY.TEST', port: 80 } }),
      { authCredentials: { username: 'new', password: ' padded ' } });
  }
  await flush();
});

test('knock requires control, follows proxy changes and leaving Direct, and never clears failures', async (t) => {
  const { chrome: c, request, commit } = await setup();
  const state = c.storage.local.data;
  state.proxy = { scheme: 'https', host: 'proxy.test', port: 443, knock: 'gate.test' };
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => ({})).mock;
  let levelOfControl = 'controlled_by_other_extensions';
  let value;
  c.proxy.settings.set = async (settings) => { value = settings.value; };
  c.proxy.settings.get = async () => ({ levelOfControl, value });
  c.runtime.onInstalled.fire();
  await flush();
  assert.equal(fetchMock.callCount(), 0);
  levelOfControl = 'controlled_by_this_extension';
  c.runtime.onStartup.fire();
  c.runtime.onInstalled.fire();
  await flush();
  assert.equal(fetchMock.callCount(), 1);
  const [url, { signal, ...options }] = fetchMock.calls[0].arguments;
  assert.equal(url, 'http://gate.test/');
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(options, { mode: 'no-cors', cache: 'no-store', redirect: 'manual' });

  const change = async (key, newValue) => {
    const oldValue = state[key];
    state[key] = newValue;
    c.storage.onChanged.fire({ [key]: { oldValue, newValue } }, 'local');
    await flush();
  };
  await change('mode', 'global');
  await change('domains', ['other.test']);
  assert.equal(fetchMock.callCount(), 1);
  const knock = { ...request('gate', 'gate.test'), tabId: -1 };
  c.webRequest.onCompleted.fire({ ...knock, statusCode: 502 });
  await flush();
  assert.equal(state.lastProxyError, undefined);
  c.webRequest.onErrorOccurred.fire({ ...knock, error: 'net::ERR_PROXY_CONNECTION_FAILED' });
  await flush();
  const failure = state.lastProxyError;
  assert.ok(failure > 0);
  c.webRequest.onCompleted.fire({ ...knock, statusCode: 200 });
  await flush();
  assert.equal(state.lastProxyError, failure);
  assert.equal(c.storage.session.data['page:-1'], undefined);
  await change('proxy', { ...state.proxy, username: 'user' });
  assert.equal(fetchMock.callCount(), 2);
  await change('mode', 'direct');
  await change('proxy', { ...state.proxy, port: 8443 });
  assert.equal(fetchMock.callCount(), 2);
  await change('mode', 'auto');
  assert.equal(fetchMock.callCount(), 3);
  await change('mode', 'direct');
  const confirm = c.runtime.getURL('confirm.html') + '#https://other.test/';
  commit(confirm, 'current');
  const save = c.storage.local.set;
  c.storage.local.set = async (values) => {
    const oldValue = state.mode;
    await save(values);
    if ('mode' in values) c.storage.onChanged.fire({ mode: { oldValue, newValue: state.mode } }, 'local');
  };
  const reply = await new Promise((resolve) => c.runtime.onMessage.fire({ type: 'confirm-direct', action: 'auto' },
    { tab: { id: 1 }, url: confirm, frameId: 0, documentId: 'current' }, resolve));
  assert.equal(reply.ok, true);
  await flush();
  assert.equal(fetchMock.callCount(), 4);
});
