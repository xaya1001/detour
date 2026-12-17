import { t } from './lib/i18n.js';
import { commitPage, pageKey, recordPageRequest, removeTab } from './lib/page-store.js';
import { STATE_KEYS, badgeFor, buildDirectAllowRule, buildDirectConfirmRules, buildProxyConfig, coveringEntries, isConnectionFailure, isProxiedHost, parseProxy, sanitizeState } from './lib/rules.js';

async function readState() {
  return sanitizeState(await chrome.storage.local.get([...STATE_KEYS]));
}

// Proxy and badge updates run one at a time, each reading the latest stored state,
// so a slower update can never overwrite a newer one.
let queue = Promise.resolve();

function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch((error) => console.error(error));
  return result;
}

async function applyProxy(state) {
  const value = buildProxyConfig(state);
  await chrome.proxy.settings.set({ value, scope: settingScope });
  return value;
}

const settingScope = chrome.extension.inIncognitoContext ? 'incognito_session_only' : 'regular';

async function applyDirectConfirm(state, clearAllowances) {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1, 2],
    addRules: buildDirectConfirmRules(state, chrome.runtime.getURL('confirm.html')),
  });
  if (clearAllowances) {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((rule) => rule.id) });
  }
}

// On: WebRTC may only use proxied connections (SOCKS5 has no UDP, so it falls back to proxied TCP
// or fails). Off: clear our setting so Chrome's default applies.
async function applyWebRtc(state) {
  const setting = chrome.privacy.network.webRTCIPHandlingPolicy;
  if (state.blockWebRtc) await setting.set({ value: 'disable_non_proxied_udp', scope: settingScope });
  else await setting.clear({ scope: settingScope });
}

async function setBadge(badge, tabId) {
  const target = tabId === undefined ? {} : { tabId };
  await chrome.action.setBadgeText({ ...target, text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ ...target, color: badge.color });
  await chrome.action.setTitle({ ...target, title: badge.title });
}

async function setTabBadge(state, tabId, hosts) {
  try {
    await setBadge(badgeFor(state, hosts, t), tabId);
  } catch {
    // The tab was closed meanwhile.
  }
}

// Browser-wide badge plus an explicit badge for every open tab.
async function updateBadge(state) {
  await setBadge(badgeFor(state, null, t));
  const tabs = await chrome.tabs.query({});
  const pages = await chrome.storage.session.get(tabs.map((tab) => pageKey(tab.id)));
  for (const tab of tabs) await setTabBadge(state, tab.id, pages[pageKey(tab.id)] ?? {});
}

// Coalesces bursts of page-host writes into one badge update per tab.
const pendingTabBadges = new Set();

function refreshTabBadge(tabId) {
  if (pendingTabBadges.has(tabId)) return;
  pendingTabBadges.add(tabId);
  enqueue(async () => {
    pendingTabBadges.delete(tabId);
    const key = pageKey(tabId);
    const hosts = (await chrome.storage.session.get(key))[key] ?? {};
    await setTabBadge(await readState(), tabId, hosts);
  });
}

let knockedProxy;
let knockController;

async function syncKnock({ mode, proxy }, trigger) {
  const enabled = mode !== 'direct' && proxy.scheme !== 'socks5' && proxy.knock;
  if (enabled && !trigger) return;
  if (enabled && knockedProxy && ['scheme', 'host', 'port', 'username', 'password', 'knock']
    .every((key) => proxy[key] === knockedProxy[key])) return;
  knockController?.abort();
  knockedProxy = undefined;
  if (!enabled) return;

  const settings = await chrome.proxy.settings.get({ incognito: chrome.extension.inIncognitoContext });
  if (settings.levelOfControl !== 'controlled_by_this_extension') return;
  knockedProxy = proxy;
  const controller = new AbortController();
  knockController = controller;
  const timeout = setTimeout(() => controller.abort(), 10000);
  // Authentication runs while this fetch is pending. Network failures arrive via webRequest.
  fetch(`http://${proxy.knock}/`, {
    mode: 'no-cors', cache: 'no-store', redirect: 'manual', signal: controller.signal,
  }).catch(() => {}).finally(() => clearTimeout(timeout));
}

function sync(clearAllowances = false, triggerKnock = true) {
  enqueue(async () => {
    const state = await readState();
    const results = await Promise.allSettled([applyProxy(state), applyWebRtc(state), applyDirectConfirm(state, clearAllowances)]);
    for (const result of results) if (result.status === 'rejected') console.error(result.reason);
    await Promise.all([
      updateBadge(state),
      results[0].status === 'fulfilled' && syncKnock(state, triggerKnock),
    ]);
  });
}

function refreshBadge() {
  enqueue(async () => updateBadge(await readState()));
}

function recordProxyError() {
  return chrome.storage.local.set({ lastProxyError: Date.now() });
}

function clearProxyError() {
  return chrome.storage.local.set({ lastProxyError: null });
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  sync();
});

chrome.runtime.onStartup.addListener(() => {
  sync();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session') {
    for (const key of Object.keys(changes)) {
      if (key.startsWith('page:') && changes[key].newValue) refreshTabBadge(Number(key.slice(5)));
    }
    return;
  }
  if (area !== 'local') return;
  if (['mode', 'domains', 'proxy', 'blockWebRtc'].some((key) => key in changes)) {
    sync('mode' in changes, 'proxy' in changes || changes.mode?.oldValue === 'direct');
  } else if ('lastProxyError' in changes) {
    refreshBadge();
  }
});

// Chrome may accept a settings write while a higher-priority controller stays effective.
async function confirmAuto(state) {
  const next = { ...state, mode: 'auto' };
  try {
    const expected = await applyProxy(next);
    const { levelOfControl, value } = await chrome.proxy.settings.get({ incognito: chrome.extension.inIncognitoContext });
    if (levelOfControl !== 'controlled_by_this_extension' || value.mode !== expected.mode ||
        value.pacScript?.data !== expected.pacScript.data || value.pacScript.mandatory !== true) {
      await applyProxy(state);
      return { ok: false, error: 'confirmProxyUnavailable' };
    }
    await applyDirectConfirm(next, true);
    await chrome.storage.local.set({ mode: 'auto' });
    return { ok: true };
  } catch (error) {
    // Restore both settings from the saved mode if the transition was interrupted.
    const saved = await readState();
    await Promise.all([applyDirectConfirm(saved, false), applyProxy(saved)]);
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'confirm-direct' || !['auto', 'direct'].includes(message.action)) return;
  if (!sender.tab || sender.frameId !== 0 || !sender.documentId ||
      sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('confirm.html')) return;
  enqueue(async () => {
    const target = new URL(new URL(sender.url).hash.slice(1));
    const state = await readState();
    const entries = coveringEntries(state.domains, target.hostname);
    if (!['http:', 'https:'].includes(target.protocol) || state.mode !== 'direct' || !entries.length) return { ok: false };
    const tabId = sender.tab.id;
    const rules = message.action === 'direct' ? await chrome.declarativeNetRequest.getSessionRules() : [];
    // webNavigation does not expose extension documents. Match the live tab and its extension context.
    const [tab, contexts] = await Promise.all([
      chrome.tabs.get(tabId),
      chrome.runtime.getContexts({ contextTypes: ['TAB'], tabIds: [tabId], frameIds: [0], documentUrls: [sender.url] }),
    ]);
    if (tab.url !== sender.url || contexts.length !== 1 || contexts[0].documentId !== sender.documentId) return { ok: false };
    if (message.action === 'auto') return confirmAuto(state);
    const previous = rules.find((rule) => rule.condition.tabIds.includes(tabId));
    const domains = [...new Set([...(previous?.condition.requestDomains ?? []), ...entries])];
    const rule = buildDirectAllowRule(tabId, domains);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [rule.id], addRules: [rule] });
    return { ok: true };
  }).then(sendResponse, () => sendResponse({ ok: false }));
  return true;
});

chrome.proxy.onProxyError.addListener(() => {
  enqueue(recordProxyError);
});

const PROXY_ERROR_RE = /^net::ERR_(PROXY_|SOCKS_|TUNNEL_CONNECTION_FAILED)/;

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0 || details.documentLifecycle !== 'active') return;
  enqueue(() => commitPage(/^https?:/.test(details.url) ? details : { tabId: details.tabId }));
});

// Chrome resets the tab badge on document loads, including history restores.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Chrome also reports completed extension and internal tabs whose URL it can withhold.
  if (changeInfo.status === 'complete' && !/^https?:/.test(tab.url ?? '')) enqueue(() => commitPage({ tabId }));
  if (changeInfo.status !== undefined) refreshTabBadge(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingTabBadges.delete(tabId);
  enqueue(async () => {
    await removeTab(tabId);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId + 1] });
  });
});

const attempted = new Set();

chrome.webRequest.onAuthRequired.addListener((details, callback) => {
  const { requestId, challenger } = details;
  if (!details.isProxy) return callback({});
  if (attempted.has(requestId)) {
    enqueue(recordProxyError);
    return callback({ cancel: true });
  }
  readState().then(({ mode, proxy }) => {
    if (mode === 'direct' || proxy.scheme === 'socks5' || !proxy.username ||
        challenger?.port !== proxy.port ||
        parseProxy({ scheme: proxy.scheme, host: challenger.host, port: challenger.port }).proxy?.host !== proxy.host) {
      return callback({});
    }
    attempted.add(requestId);
    callback({ authCredentials: { username: proxy.username, password: proxy.password ?? '' } });
  }, () => callback({}));
}, { urls: ['<all_urls>'] }, ['asyncBlocking']);

function recordRequest(details, outcome) {
  if (outcome === 'complete' || outcome === 'error') attempted.delete(details.requestId);
  enqueue(async () => {
    const host = hostOf(details.url);
    if (!host) return;
    const state = await readState();
    const knock = details.tabId === -1 && host === state.proxy.knock && state.mode !== 'direct';
    let proxied = knock || isProxiedHost(state.mode, state.domains, host);
    if (details.tabId >= 0) {
      const failed = outcome === 'error' && isConnectionFailure(details.error);
      proxied = await recordPageRequest(details, outcome, proxied, failed);
    }
    if (outcome === 'error' && proxied && PROXY_ERROR_RE.test(details.error)) await recordProxyError();
    if (outcome === 'complete' && details.tabId >= 0 && details.statusCode !== 407 && proxied && !details.fromCache && state.lastProxyError !== null) await clearProxyError();
  });
}

// Packaged extension pages have no web-document commit to claim a pending request.
const webUrls = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
chrome.webRequest.onBeforeRequest.addListener((details) => recordRequest(details, 'start'), webUrls);
chrome.webRequest.onBeforeRedirect.addListener((details) => recordRequest(details, 'redirect'), webUrls);
chrome.webRequest.onErrorOccurred.addListener((details) => recordRequest(details, 'error'), webUrls);
chrome.webRequest.onCompleted.addListener((details) => recordRequest(details, 'complete'), webUrls);
