// The worker serializes these updates. Session storage survives worker suspension and ends at browser shutdown.
export const pageKey = (tabId) => `page:${tabId}`;
const trackingKey = (tabId) => `tracking:${tabId}`;
const historyKey = (tabId) => `history:${tabId}`;

async function readTab(tabId) {
  const key = trackingKey(tabId);
  const stored = await chrome.storage.session.get([key, pageKey(tabId)]);
  const hosts = stored[pageKey(tabId)] ?? {};
  if (stored[key]) return { tracking: stored[key], hosts };

  // The extension can start observing a tab after its document has already committed.
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  return { tracking: { current: frame?.documentId ?? null, requests: {} }, hosts };
}

async function readHistory(tabId) {
  const key = historyKey(tabId);
  return (await chrome.storage.session.get(key))[key] ?? {};
}

export function removeTab(tabId) {
  return chrome.storage.session.remove([pageKey(tabId), trackingKey(tabId), historyKey(tabId)]);
}

function addHost(hosts, host, proxied, failed) {
  const previous = hosts[host];
  const next = { proxied: Boolean(previous?.proxied || proxied), failed: Boolean(previous?.failed || failed) };
  if (previous?.proxied === next.proxied && previous.failed === next.failed) return false;
  hosts[host] = next;
  return true;
}

// Subframe navigations identify their parent; subresources identify their own document.
async function rootDocument(details, current) {
  if (details.frameId === 0) return details.documentId;
  let id = details.parentDocumentId ?? details.documentId;
  while (id && id !== current) {
    const frame = await chrome.webNavigation.getFrame({ tabId: details.tabId, documentId: id });
    if (!frame) return null;
    if (!frame.parentDocumentId) break;
    id = frame.parentDocumentId;
  }
  return id;
}

export async function recordPageRequest(details, outcome, proxied, failed) {
  const { tabId, requestId, type, url } = details;
  const { tracking, hosts } = await readTab(tabId);
  const requests = tracking.requests;
  let request = requests[requestId];
  if (outcome === 'start' && type === 'main_frame') {
    // Each redirect hop reuses this request ID. Chrome supplies the document ID at commit.
    request ??= { hosts: {} };
    request.url = url.split('#', 1)[0];
  } else if (!request) {
    const documentId = await rootDocument(details, tracking.current);
    if (!documentId) return proxied;
    request = { documentId };
  }

  if (outcome === 'start') request.proxied = proxied;
  proxied = request.proxied ?? proxied;
  const update = { [trackingKey(tabId)]: tracking };
  const host = new URL(url).hostname;
  if (request.hosts) {
    addHost(request.hosts, host, proxied, failed);
  } else if (request.documentId === tracking.current) {
    if (addHost(hosts, host, proxied, failed)) update[pageKey(tabId)] = hosts;
  } else {
    const history = await readHistory(tabId);
    if (!history[request.documentId]) {
      // A resource can arrive before its document's commit. Ignore events from a closed tab.
      if (!await chrome.webNavigation.getFrame({ tabId, documentId: request.documentId })) return proxied;
      history[request.documentId] = {};
    }
    if (addHost(history[request.documentId], host, proxied, failed)) update[historyKey(tabId)] = history;
  }

  if (outcome === 'complete' && request.hosts && ![204, 205].includes(details.statusCode)) {
    // webRequest completion can precede webNavigation commit.
    request.complete = true;
  } else if (outcome === 'complete' || outcome === 'error' ||
      (outcome === 'redirect' && details.redirectUrl && !/^https?:/.test(details.redirectUrl))) {
    delete requests[requestId];
  } else {
    requests[requestId] = request;
  }
  await chrome.storage.session.set(update);
  return proxied;
}

export async function commitPage({ tabId, documentId = null, url }) {
  const { tracking, hosts } = await readTab(tabId);
  const history = await readHistory(tabId);
  if (tracking.current && tracking.current !== documentId) history[tracking.current] = hosts;
  // Chrome hides cached frames from getFrame but restores their original document ID.
  let visible = {};
  if (documentId) {
    visible = tracking.current === documentId ? hosts : history[documentId] ?? {};
    delete history[documentId];
    const address = url.split('#', 1)[0];
    for (const [id, request] of Object.entries(tracking.requests)) {
      if (!request.hosts || request.url !== address) continue;
      for (const [host, flags] of Object.entries(request.hosts)) addHost(visible, host, flags.proxied, flags.failed);
      if (request.complete) delete tracking.requests[id];
      else tracking.requests[id] = { documentId, proxied: request.proxied };
      break;
    }
  }
  tracking.current = documentId;
  await chrome.storage.session.set({ [trackingKey(tabId)]: tracking, [historyKey(tabId)]: history, [pageKey(tabId)]: visible });
}
