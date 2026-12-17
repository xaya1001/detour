// Loads the unpacked extension into Playwright's Chromium (English UI) and checks its runtime behaviour offline:
// a local HTTP server plays every site, a SOCKS5 stub on the default proxy 127.0.0.1:12345 and an HTTP proxy
// stub record which hostnames went through a proxy, and host-resolver rules point direct hostnames at the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { chromium } from 'playwright';
import { buildDirectConfirmRules, buildProxyConfig, sanitizeState } from '../extension/lib/rules.js';

const EXTENSION = path.resolve(import.meta.dirname, '../extension');
const SOCKS_PORT = 12345;

function startSite(hits, submissions = [], held = new Map()) {
  const server = http.createServer((req, res) => {
    hits.push(`${req.headers.host}${req.url}`);
    const port = server.address().port;
    if (req.url === '/form') {
      res.setHeader('content-type', 'text/html');
      return res.end(`<form method="post" action="http://listed.direct.test:${port}/submit"><input name="value" value="original"><button>Send</button></form>`);
    }
    if (req.url === '/submit') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        submissions.push({ method: req.method, body });
        res.writeHead(req.method === 'POST' ? 200 : 405);
        res.end('received');
      });
      return;
    }
    if (req.url === '/history') {
      res.setHeader('content-type', 'text/html');
      return res.end(`<img src="http://asset.${req.headers.host}/img"><script>onpageshow = e => window.restored = e.persisted</script>`);
    }
    if (req.url === '/empty') { res.writeHead(204); return res.end(); }
    if (req.url === '/partial') {
      res.writeHead(200, { 'Content-Length': 10, Connection: 'close', 'Access-Control-Allow-Origin': '*' });
      return res.end('short');
    }
    if (req.url === '/held-redirect' || req.url === '/held-resource') {
      held.set(req.url, () => {
        if (req.url === '/held-redirect') res.writeHead(302, { Location: `http://landing.direct.test:${port}/` });
        res.end();
      });
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://landing.direct.test:${port}/` });
      return res.end();
    }
    if (req.url === '/assets') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<img src="http://cdn.direct.test:${port}/a.png"><img src="http://cdn.fail.test/a.png">`);
    }
    if (req.url === '/guard-assets') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<img src="http://image.listed.direct.test:${port}/image"><iframe src="http://frame.listed.direct.test:${port}/frame"></iframe>`);
    }
    // nosniff HTML: Chrome's opaque response blocking rejects it when loaded as an image,
    // so the cdn.direct.test image request ends in net::ERR_BLOCKED_BY_ORB, not a network failure.
    res.writeHead(200, { 'content-type': 'text/html', 'x-content-type-options': 'nosniff' });
    res.end('<title>ok</title>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Minimal SOCKS5 (no auth, CONNECT by domain name) that sends every connection to the local site.
function startSocks(sitePort, seen) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    client.once('data', () => {
      client.write(Buffer.from([5, 0]));
      client.once('data', (req) => {
        const len = req[4];
        seen.push(req.subarray(5, 5 + len).toString());
        const upstream = net.connect(sitePort, '127.0.0.1', () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          upstream.pipe(client);
          client.pipe(upstream);
        });
        sockets.add(upstream);
        upstream.on('error', () => client.destroy());
      });
    });
  });
  server.kill = () => {
    server.close();
    for (const s of sockets) s.destroy();
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SOCKS_PORT, '127.0.0.1', () => resolve(server));
  });
}

// Minimal forwarding HTTP proxy (absolute-URI requests for http:// sites) to the local site.
function startHttpProxy(sitePort, seen) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url);
    seen.push(url.hostname);
    const upstream = http.request(
      { host: '127.0.0.1', port: sitePort, path: url.pathname + url.search, method: req.method, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Challenge only the knock host. Other unauthenticated requests see a decoy response.
async function startKnockProxy(t, password) {
  const expected = 'Basic ' + Buffer.from(`user:${password}`).toString('base64');
  const visits = [];
  const server = http.createServer((req, res) => {
    const host = new URL(req.url).hostname;
    const header = req.headers['proxy-authorization'];
    const authorized = header === expected;
    visits.push({ host, authorized, attempted: Boolean(header) });
    if (authorized) {
      res.writeHead(host === 'gate.test' ? 502 : 200);
    } else if (host === 'gate.test') {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="detour-test"' });
    } else {
      res.writeHead(404);
    }
    res.end('fixture');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, visits };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, message) {
  for (let i = 0; i < 50; i++) {
    const value = await check();
    if (value) return value;
    await pause(100);
  }
  assert.fail(message);
}

test('extension runtime in Chromium', async (t) => {
  const hits = [];
  const submissions = [];
  const held = new Map();
  const site = await startSite(hits, submissions, held);
  const port = site.address().port;
  const seen = [];
  let socks = await startSocks(port, seen);
  const httpSeen = [];
  const httpProxy = await startHttpProxy(port, httpSeen);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'detour-e2e-'));
  fs.mkdirSync(path.join(profile, 'Default'));
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ search: { suggest_enabled: false } }));
  let context;
  t.after(async () => {
    await context?.close();
    socks.kill();
    httpProxy.closeAllConnections();
    httpProxy.close();
    site.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
      '--host-resolver-rules=MAP *.direct.test 127.0.0.1, MAP direct.test 127.0.0.1',
      '--lang=en-US',
    ],
  });

  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).host;
  const ev = (fn, arg) => worker.evaluate(fn, arg);
  const setState = async (updates) => {
    const previous = await ev(() => chrome.storage.local.get());
    const next = sanitizeState({ ...previous, ...updates });
    const modeChanged = 'mode' in updates && previous.mode !== updates.mode;
    const expectedProxy = buildProxyConfig(next);
    const expectedGuards = buildDirectConfirmRules(next, `chrome-extension://${extensionId}/confirm.html`);
    const expectedWebRtc = next.blockWebRtc ? 'disable_non_proxied_udp' : 'default';
    await ev((state) => chrome.storage.local.set(state), updates);

    // The storage write finishes before the worker has applied the settings to Chrome.
    await waitFor(async () => {
      const [proxy, guards, allowances, webRtc] = await ev(() => Promise.all([
        chrome.proxy.settings.get({}),
        chrome.declarativeNetRequest.getDynamicRules(),
        chrome.declarativeNetRequest.getSessionRules(),
        chrome.privacy.network.webRTCIPHandlingPolicy.get({}),
      ]));
      return isDeepStrictEqual(proxy.value, expectedProxy) &&
        isDeepStrictEqual(guards.toSorted((a, b) => a.id - b.id), expectedGuards) &&
        (!modeChanged || allowances.length === 0) && webRtc.value === expectedWebRtc;
    }, `Chrome did not apply settings ${Object.keys(updates).join(', ')}`);
  };
  const badge = () => ev(() => chrome.action.getBadgeText({}));
  const page = await context.newPage();
  const visit = (host, pathname = '/') => page.goto(`http://${host}:${port}${pathname}`).catch(() => null);
  const pageTabId = async () => (await ev(() => chrome.tabs.query({}))).find((x) => x.url?.startsWith('http://') && x.active).id;
  const pageHosts = async () => {
    const key = `page:${await pageTabId()}`;
    return (await ev((k) => chrome.storage.session.get(k), key))[key] ?? {};
  };
  const tabBadge = async () => {
    const tabId = await pageTabId();
    const [text, color] = await ev(
      (id) => Promise.all([chrome.action.getBadgeText({ tabId: id }), chrome.action.getBadgeBackgroundColor({ tabId: id })]),
      tabId,
    );
    return `${text} ${color.join(',')}`;
  };

  await t.test('auto mode proxies listed domains and subdomains only', async () => {
    await setState({ mode: 'auto', domains: ['proxied.test'] });
    seen.length = 0;
    assert.equal((await visit('www.proxied.test'))?.status(), 200);
    await visit('cdn.direct.test');
    assert.deepEqual([...new Set(seen)], ['www.proxied.test']);
    await waitFor(async () => (await badge()) === 'A', 'Auto badge not shown');
  });

  await t.test('page domains record proxied, direct, blocked and failed hosts', async () => {
    await visit('www.proxied.test', '/assets');
    const hosts = await waitFor(async () => {
      const h = await pageHosts();
      return h['cdn.fail.test']?.failed && h['cdn.direct.test'] ? h : null;
    }, 'page hosts not recorded');
    assert.deepEqual(hosts['www.proxied.test'], { proxied: true, failed: false });
    assert.deepEqual(hosts['cdn.direct.test'], { proxied: false, failed: false });
    assert.deepEqual(hosts['cdn.fail.test'], { proxied: false, failed: true });
  });

  await t.test('auto mode badge counts page domains the list does not cover, red when one failed', async () => {
    await waitFor(async () => (await tabBadge()) === '2 217,48,37,255', 'uncovered count badge not shown');
    await setState({ domains: ['proxied.test', 'fail.test'] });
    await waitFor(async () => (await tabBadge()) === '1 95,99,104,255', 'count did not drop after adding a domain');
    await setState({ mode: 'global' });
    await waitFor(async () => (await tabBadge()).startsWith('G '), 'global mode should show G');
    await setState({ mode: 'auto', domains: ['proxied.test'] });
    await waitFor(async () => (await tabBadge()).startsWith('2 '), 'count not restored');
  });

  await t.test('redirect hops stay in page domains until the next navigation', async () => {
    await visit('start.direct.test', '/redirect');
    const hosts = await waitFor(async () => {
      const h = await pageHosts();
      return h['landing.direct.test'] ? h : null;
    }, 'redirect landing not recorded');
    assert.ok('start.direct.test' in hosts);
    await visit('other.direct.test');
    await waitFor(async () => !('start.direct.test' in (await pageHosts())), 'page hosts not reset on navigation');
    await waitFor(async () => (await tabBadge()) === '1 95,99,104,255', 'badge not recounted for the new page');
  });

  await t.test('a non-web page clears the previous page count', async () => {
    const tabId = await pageTabId();
    await page.goto('about:blank');
    await waitFor(async () => (await ev((id) => chrome.action.getBadgeText({ tabId: id }), tabId)) === 'A', 'stale count kept');
    const key = `page:${tabId}`;
    await waitFor(async () => !Object.keys((await ev((k) => chrome.storage.session.get(k), key))[key] ?? {}).length, 'non-web tab kept web hosts');
  });

  await t.test('history restores the original page domains and a 204 keeps them visible', async () => {
    await visit('alpha.direct.test', '/history');
    const tabId = await pageTabId();
    const key = `page:${tabId}`;
    const hosts = async () => Object.keys((await ev((k) => chrome.storage.session.get(k), key))[key] ?? {}).sort();
    await waitFor(async () => (await hosts()).includes('asset.alpha.direct.test'), 'first document missing');
    await visit('beta.direct.test', '/history');
    await waitFor(async () => (await hosts()).includes('asset.beta.direct.test'), 'second document missing');
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => window.restored === true);
    await waitFor(async () => (await hosts()).includes('asset.alpha.direct.test'), 'cached document missing');
    const empty = `http://empty.direct.test:${port}/empty`;
    const response = page.waitForResponse(empty);
    await page.evaluate((url) => location.assign(url), empty);
    assert.equal((await response).status(), 204);
    // A subsequent request lets the worker process the 204 before we inspect the list.
    await page.evaluate(() => fetch(location.origin.replace('alpha.', 'after.') + '/partial').then((r) => r.text()).catch(() => {}));
    await waitFor(async () => (await hosts()).includes('after.direct.test'), 'subsequent request missing');
    assert.deepEqual(await hosts(), ['after.direct.test', 'alpha.direct.test', 'asset.alpha.direct.test']);
  });

  await t.test('a truncated response marks its domain failed and turns the badge red', async () => {
    await visit('clean.direct.test');
    const read = await page.evaluate(async (url) => {
      try { await (await fetch(url)).text(); return true; } catch { return false; }
    }, `http://content.direct.test:${port}/partial`);
    assert.equal(read, false);
    await waitFor(async () => (await pageHosts())['content.direct.test']?.failed, 'truncated response did not mark the host');
    await waitFor(async () => (await tabBadge()).endsWith('217,48,37,255'), 'failure badge missing');
  });

  await t.test('global mode proxies everything except local addresses', async () => {
    await setState({ mode: 'global' });
    seen.length = 0;
    await visit('cdn.direct.test');
    await visit('127.0.0.1');
    assert.deepEqual([...new Set(seen)], ['cdn.direct.test']);
    await waitFor(async () => (await badge()) === 'G', 'Global badge not shown');
  });

  await t.test('direct mode proxies nothing', async () => {
    await setState({ mode: 'direct' });
    seen.length = 0;
    await visit('www.proxied.test');
    assert.ok(page.url().startsWith(`chrome-extension://${extensionId}/confirm.html#`));
    assert.deepEqual(seen, []);
    await waitFor(async () => (await badge()) === '', 'Direct badge not shown');
  });

  await t.test('Direct confirmation opens directly for this tab and entry only, or switches to Auto', async () => {
    await setState({ domains: ['listed.direct.test', 'another.direct.test', '127.0.0.1', '[::1]'] });
    await visit('other.direct.test');
    assert.ok(page.url().startsWith('http://other.direct.test:'));
    await visit('other.direct.test', '/guard-assets');
    assert.ok(hits.includes(`image.listed.direct.test:${port}/image`));
    assert.ok(hits.includes(`frame.listed.direct.test:${port}/frame`));

    const pathname = '/path?q=one%20two&nested=%23value#section';
    const target = `http://sub.listed.direct.test:${port}${pathname}`;
    seen.length = 0;
    hits.length = 0;
    const confirmation = await page.goto(target);
    assert.equal(page.url(), `chrome-extension://${extensionId}/confirm.html#${target}`);
    assert.match(await confirmation.headerValue('content-security-policy'), /frame-ancestors\s+'none'/);
    assert.equal(await page.textContent('#target-host'), 'sub.listed.direct.test');
    assert.equal(await page.textContent('#target-url'), target);
    assert.ok(!hits.some((hit) => hit.startsWith(`sub.listed.direct.test:${port}/`)), 'destination must not be requested before confirmation');
    await setState({ mode: 'auto' });
    await page.click('#open-direct');
    await page.locator('#confirm-error:visible').waitFor();
    assert.equal(await page.locator('#open-direct').isEnabled(), true);
    assert.equal(await page.locator('#open-auto').isEnabled(), true);
    await setState({ mode: 'direct' });
    await page.click('#open-direct');
    await page.waitForURL(target);
    await page.waitForLoadState();
    assert.ok(hits.includes(`sub.listed.direct.test:${port}/path?q=one%20two&nested=%23value`));
    await visit('sibling.listed.direct.test');
    assert.ok(page.url().startsWith('http://sibling.listed.direct.test:'));
    await page.reload();
    assert.ok(page.url().startsWith('http://sibling.listed.direct.test:'));
    assert.deepEqual(seen, []);
    await visit('another.direct.test');
    assert.ok(page.url().startsWith(`chrome-extension://${extensionId}/confirm.html#`));
    await page.click('#go-back');
    await page.waitForURL(`http://sibling.listed.direct.test:${port}/`, { waitUntil: 'commit' });

    const other = await context.newPage();
    try {
      await other.goto(target);
      assert.ok(other.url().startsWith(`chrome-extension://${extensionId}/confirm.html#`));
      const tabId = await other.evaluate(async () => (await chrome.tabs.getCurrent()).id);
      await other.click('#open-direct');
      await other.waitForURL(target);
      assert.ok((await ev(() => chrome.declarativeNetRequest.getSessionRules())).some((r) => r.condition.tabIds.includes(tabId)));
      await other.close();
      await waitFor(async () => !(await ev(() => chrome.declarativeNetRequest.getSessionRules())).some((r) => r.condition.tabIds.includes(tabId)), 'closed-tab allowance not removed');
    } finally {
      if (!other.isClosed()) await other.close();
    }

    await setState({ mode: 'global' });
    await setState({ mode: 'direct' });
    await page.goto(target);
    assert.ok(page.url().startsWith(`chrome-extension://${extensionId}/confirm.html#`), 'mode switch must revoke allowance');

    for (const host of ['127.0.0.1', '[::1]']) {
      await visit(host);
      assert.ok(page.url().startsWith(`chrome-extension://${extensionId}/confirm.html#`), `${host} must be guarded`);
      assert.equal(await page.textContent('#target-host'), host);
    }
    await page.goto(target);
    await page.click('#open-auto');
    await page.waitForURL(target);
    await page.waitForLoadState();
    assert.equal((await ev(() => chrome.storage.local.get('mode'))).mode, 'auto');
    assert.ok(seen.includes('sub.listed.direct.test'));
    await visit('sibling.listed.direct.test');
    assert.ok(page.url().startsWith('http://sibling.listed.direct.test:'));
    await setState({ domains: ['proxied.test'] });
  });

  await t.test('both confirmation actions return POST to its original form for submission', async () => {
    for (const action of ['direct', 'auto']) {
      await setState({ mode: 'auto' });
      await setState({ mode: 'direct', domains: ['listed.direct.test'] });
      await visit('origin.direct.test', '/form');
      const initial = submissions.length;
      await page.click('form button');
      await page.locator('#resubmit:visible').waitFor();
      assert.equal(submissions.length, initial);
      await page.click(`#open-${action}`);
      await page.waitForURL(`http://origin.direct.test:${port}/form`, { waitUntil: 'commit' });
      assert.equal(submissions.length, initial);
      await page.click('form button');
      await page.waitForURL(`http://listed.direct.test:${port}/submit`);
      assert.deepEqual(submissions.slice(initial), [{ method: 'POST', body: 'value=original' }]);
    }
    await setState({ domains: ['proxied.test'] });
  });

  await t.test('proxy failure shows the error badge and a proxied success clears it', async () => {
    await setState({ mode: 'auto' });
    socks.kill();
    assert.equal(await visit('www.proxied.test', '/?down'), null);
    await waitFor(async () => (await badge()) === '!', 'error badge not shown');
    socks = await startSocks(port, seen);
    await visit('www.proxied.test', '/?up');
    await waitFor(async () => (await badge()) === 'A', 'error badge not cleared');
  });

  // Every data-i18n element resolved to a message (an unknown key renders as an empty string).
  const untranslated = (p) => p.evaluate(() => [...document.querySelectorAll('[data-i18n]')].filter((n) => n.textContent === '').map((n) => n.dataset.i18n));

  await t.test('manage page: single tab, add, undo delete, import and export', async () => {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    assert.deepEqual(await untranslated(popup), []);
    assert.equal(await popup.textContent('#open-manage'), 'Manage proxy list');
    await popup.evaluate(() => {
      window.close = () => {};
      document.getElementById('open-manage').click();
    });
    const manage = await context.waitForEvent('page', (p) => p.url().endsWith('manage.html'));
    await popup.evaluate(() => document.getElementById('open-manage').click());
    await pause(500);
    assert.equal(context.pages().filter((p) => p.url().endsWith('manage.html')).length, 1);
    await manage.waitForSelector('#domain-list li');
    assert.deepEqual(await untranslated(manage), []);

    const domains = async () => (await ev(() => chrome.storage.local.get('domains'))).domains;
    await manage.fill('#add-input', 'https://Docs.Example.org/x');
    await manage.press('#add-input', 'Enter');
    await waitFor(async () => (await manage.textContent('#feedback')) === 'Added docs.example.org', 'add feedback not shown');
    await manage.fill('#add-input', 'bad domain');
    await manage.press('#add-input', 'Enter');
    assert.equal(await manage.textContent('#feedback'), 'Invalid domain');

    await manage.hover('#domain-list li:has-text("docs.example.org")');
    await manage.click('#domain-list li:has-text("docs.example.org") button.remove');
    await waitFor(async () => !(await domains()).includes('docs.example.org'), 'domain not deleted');
    await manage.click('#toast-undo');
    await waitFor(async () => (await domains()).includes('docs.example.org'), 'undo did not restore');

    const [download] = await Promise.all([manage.waitForEvent('download'), manage.click('#export')]);
    assert.equal(fs.readFileSync(await download.path(), 'utf8'), 'docs.example.org\nproxied.test\n');

    const importFile = path.join(profile, 'import.txt');
    fs.writeFileSync(importFile, '# backup\r\nproxied.test\r\nnew.example.com\r\n???\r\n');
    await manage.setInputFiles('#import-file', importFile);
    await waitFor(async () => (await domains()).includes('new.example.com'), 'import not merged');
    await waitFor(async () => (await manage.textContent('#feedback')) === 'Import done: 1 added, 1 already listed, 1 invalid', 'import feedback not shown');
  });

  await t.test('current-site removal uses the actual host when only a subdomain is listed', async () => {
    const original = (await ev(() => chrome.storage.local.get('domains'))).domains;
    await setState({ domains: ['mail.example.com'] });
    const popup = await context.newPage();
    await popup.addInitScript(() => {
      chrome.tabs.query = async () => [{ id: 999999, url: 'https://mail.example.com/' }];
      chrome.storage.session.get = async () => ({ 'page:999999': { 'mail.example.com': { proxied: true, failed: false } } });
    });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    try {
      await popup.waitForFunction(() => document.getElementById('current-status').textContent === 'Proxied');
      assert.equal(await popup.textContent('#toggle-current'), 'Remove from proxy list');
      assert.equal(await popup.locator('#page-list button').count(), 0);
      await popup.click('#toggle-current');
      await waitFor(async () => (await ev(() => chrome.storage.local.get('domains'))).domains.length === 0, 'covering subdomain not removed');
    } finally {
      await popup.close();
      await setState({ domains: original });
    }
  });

  await t.test('an import merges into the latest list after asynchronous file reading', async () => {
    const manage = context.pages().find((p) => p.url().endsWith('manage.html'));
    const original = (await ev(() => chrome.storage.local.get('domains'))).domains;
    await manage.evaluate(() => {
      window.originalFileText = File.prototype.text;
      File.prototype.text = () => new Promise((resolve) => { window.finishImport = resolve; });
    });
    try {
      await manage.setInputFiles('#import-file', { name: 'merge.txt', mimeType: 'text/plain', buffer: Buffer.from('imported.example') });
      await manage.waitForFunction(() => typeof window.finishImport === 'function');
      await manage.fill('#add-input', 'added-while-reading.example');
      await manage.press('#add-input', 'Enter');
      await waitFor(async () => (await ev(() => chrome.storage.local.get('domains'))).domains.includes('added-while-reading.example'), 'concurrent add not saved');
      await manage.evaluate(() => window.finishImport('imported.example'));
      await waitFor(async () => (await ev(() => chrome.storage.local.get('domains'))).domains.includes('imported.example'), 'import not saved');
      assert.ok((await ev(() => chrome.storage.local.get('domains'))).domains.includes('added-while-reading.example'));
    } finally {
      await manage.evaluate(() => { File.prototype.text = window.originalFileText; });
      await setState({ domains: original });
    }
  });

  await t.test('queued manager and popup edits retain the action the user clicked', async () => {
    const manage = context.pages().find((p) => p.url().endsWith('manage.html'));
    const original = (await ev(() => chrome.storage.local.get('domains'))).domains;
    await setState({ domains: ['kept.test'] });
    const popup = await context.newPage();
    await popup.addInitScript(() => {
      chrome.tabs.query = async () => [{ id: 999999, url: 'https://sample.test/' }];
    });
    try {
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      const button = popup.locator('#toggle-current:enabled');
      const lock = 'detour-domains';
      for (const adding of [true, false]) {
        await manage.evaluate((name) => {
          void navigator.locks.request(name, () => new Promise((resolve) => { window.releaseList = resolve; }));
        }, lock);
        await manage.waitForFunction(() => typeof window.releaseList === 'function');
        if (adding) {
          await manage.fill('#add-input', 'sample.test');
          await manage.press('#add-input', 'Enter');
        } else {
          const row = manage.locator('#domain-list li').filter({ hasText: 'sample.test' });
          await row.hover();
          await row.locator('button.remove').click();
        }
        await button.click();
        await waitFor(() => manage.evaluate(async (name) => (await navigator.locks.query()).pending.filter((l) => l.name === name).length === 2, lock),
          'both list edits did not reach the lock');
        await manage.evaluate(async (name) => {
          window.releaseList();
          delete window.releaseList;
          await navigator.locks.request(name, () => {});
        }, lock);
        const expected = adding ? ['kept.test', 'sample.test'] : ['kept.test'];
        assert.deepEqual((await ev(() => chrome.storage.local.get('domains'))).domains, expected);
      }
    } finally {
      await popup.close();
      await setState({ domains: original });
    }
  });

  await t.test('two list pages preserve simultaneous additions', async () => {
    const first = context.pages().find((p) => p.url().endsWith('manage.html'));
    const second = await context.newPage();
    await second.goto(`chrome-extension://${extensionId}/manage.html`);
    const original = (await ev(() => chrome.storage.local.get('domains'))).domains;
    try {
      await first.evaluate(() => {
        navigator.locks.request('detour-domains', () => new Promise((resolve) => { window.releaseListLock = resolve; }));
      });
      await first.waitForFunction(() => typeof window.releaseListLock === 'function');
      await first.fill('#add-input', 'first.concurrent.test');
      await second.fill('#add-input', 'second.concurrent.test');
      await Promise.all([
        first.evaluate(() => document.getElementById('add-form').requestSubmit()),
        second.evaluate(() => document.getElementById('add-form').requestSubmit()),
      ]);
      await first.evaluate(() => window.releaseListLock());
      await waitFor(async () => {
        const { domains } = await ev(() => chrome.storage.local.get('domains'));
        return domains.includes('first.concurrent.test') && domains.includes('second.concurrent.test');
      }, 'concurrent additions overwrote each other');
    } finally {
      await first.evaluate(() => window.releaseListLock?.());
      await second.close();
      await setState({ domains: original });
    }
  });

  await t.test('proxy settings: invalid input is rejected, an HTTP proxy routes auto and global traffic', async () => {
    const manage = context.pages().find((p) => p.url().endsWith('manage.html'));
    const stored = async () => (await ev(() => chrome.storage.local.get('proxy'))).proxy;
    assert.equal(await manage.inputValue('#proxy-port'), '12345');
    await manage.fill('#proxy-port', '0');
    await manage.click('#proxy-form button[type="submit"]');
    assert.match(await manage.textContent('#proxy-feedback'), /^Invalid port/);
    assert.equal(await stored(), undefined);

    const httpPort = httpProxy.address().port;
    await manage.selectOption('#proxy-scheme', 'http');
    await manage.fill('#proxy-port', String(httpPort));
    await manage.click('#proxy-form button[type="submit"]');
    assert.equal(await manage.textContent('#proxy-feedback'), `Saved: HTTP 127.0.0.1:${httpPort}`);
    assert.deepEqual(await stored(), { scheme: 'http', host: '127.0.0.1', port: httpPort });
    await pause(300);

    seen.length = 0;
    assert.equal((await visit('www.proxied.test', '/?http'))?.status(), 200);
    await visit('cdn.direct.test', '/?http');
    assert.deepEqual([...new Set(httpSeen)], ['www.proxied.test']);
    await setState({ mode: 'global' });
    await waitFor(() => ev(async (port) => {
      const { value } = await chrome.proxy.settings.get({});
      return value.mode === 'fixed_servers' && value.rules.singleProxy.port === port;
    }, httpPort), 'global HTTP proxy did not take effect');
    assert.equal((await visit('cdn.direct.test', '/?http-global'))?.status(), 200);
    assert.ok(httpSeen.includes('cdn.direct.test'));
    assert.deepEqual(seen, []);

    await ev(() => chrome.storage.local.remove('proxy'));
    await setState({ mode: 'auto' });
  });

  await t.test('HTTPS settings persist and reach the effective PAC and fixed proxy', async () => {
    const manage = context.pages().find((p) => p.url().endsWith('manage.html'));
    await setState({ mode: 'direct' });
    await manage.reload();
    await manage.waitForFunction(() => document.querySelector('#proxy-port').value === '12345');
    assert.equal(await manage.isVisible('#proxy-password'), false);
    await manage.selectOption('#proxy-scheme', 'https');
    const password = crypto.randomUUID();
    await manage.fill('#proxy-username', 'user');
    await manage.fill('#proxy-password', password);
    await manage.fill('#proxy-port', String(httpProxy.address().port));
    await manage.fill('#proxy-knock', 'Gate.test');
    await manage.click('#proxy-form button');
    await waitFor(() => ev(async () => (await chrome.storage.local.get('proxy')).proxy?.scheme === 'https'), 'HTTPS not saved');
    await manage.reload();
    await manage.waitForFunction(() => document.querySelector('#proxy-knock').value === 'gate.test');
    assert.equal(await manage.inputValue('#proxy-username'), 'user');
    assert.ok(await manage.inputValue('#proxy-password') === password);
    await manage.selectOption('#proxy-scheme', 'socks5');
    assert.equal(await manage.isVisible('#proxy-options'), false);
    await manage.selectOption('#proxy-scheme', 'https');
    // Verify the effective HTTPS configuration without knocking on a plain HTTP fixture.
    await manage.fill('#proxy-knock', '');
    await manage.click('#proxy-form button');
    await waitFor(() => ev(async () => !(await chrome.storage.local.get('proxy')).proxy.knock), 'knock still enabled');
    await setState({ mode: 'auto', domains: ['proxied.test'] });
    await setState({ mode: 'global' });
    await setState({ mode: 'direct' });
    await ev(() => chrome.storage.local.remove('proxy'));
  });

  await t.test('automatic knock unlocks a disguised proxy and rejected credentials stop after one attempt', async (t) => {
    const password = crypto.randomUUID();
    const good = await startKnockProxy(t, password);
    const bad = await startKnockProxy(t, crypto.randomUUID());
    const proxy = { scheme: 'http', host: '127.0.0.1', port: good.port };
    await setState({ mode: 'auto', proxy, domains: ['proxied.test'], lastProxyError: null });
    assert.equal((await visit('www.proxied.test', '/?before-knock'))?.status(), 404);
    const manage = context.pages().find((p) => p.url().endsWith('manage.html'));
    await manage.waitForFunction((port) => document.querySelector('#proxy-port').value === String(port), good.port);
    await manage.fill('#proxy-username', 'user');
    await manage.fill('#proxy-password', password);
    await manage.fill('#proxy-knock', 'gate.test');
    await manage.click('#proxy-form button');
    await waitFor(() => good.visits.some((v) => v.host === 'gate.test' && v.authorized), 'knock did not authenticate');
    assert.equal((await visit('www.proxied.test', '/?after-knock'))?.status(), 200);
    assert.ok(good.visits.some((v) => v.host === 'www.proxied.test' && v.authorized));
    await setState({ proxy: { ...proxy, port: bad.port, username: 'user', password, knock: 'gate.test' }, lastProxyError: null });
    await waitFor(async () => await badge() === '!', 'missing authentication failure badge');
    assert.equal(bad.visits.filter((v) => v.attempted).length, 1);
    await ev(() => chrome.storage.local.remove('proxy'));
    await setState({ mode: 'auto', lastProxyError: null });
  });

  await t.test('WebRTC toggle restricts WebRTC to proxied connections', async () => {
    const candidates = () =>
      page.evaluate(async () => {
        const pc = new RTCPeerConnection();
        pc.createDataChannel('probe');
        const found = [];
        pc.onicecandidate = (e) => e.candidate && found.push(e.candidate.type);
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 1000));
        pc.close();
        return found;
      });
    const policy = () => ev(() => chrome.privacy.network.webRTCIPHandlingPolicy.get({}));
    await visit('cdn.direct.test');
    assert.ok((await candidates()).length > 0);

    await setState({ blockWebRtc: true });
    assert.equal((await policy()).value, 'disable_non_proxied_udp');
    assert.deepEqual(await candidates(), []);

    await setState({ blockWebRtc: false });
    assert.equal((await policy()).value, 'default');
  });

  await t.test('stopping the worker during a redirect or a late resource preserves page ownership', async () => {
    const manage = context.pages().find((p) => p.url().endsWith('manage.html'));
    const cdp = await context.browser().newBrowserCDPSession();
    const target = async () => (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url === worker.url());
    const workerId = () => manage.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] }))[0]?.contextId);
    const stop = async () => {
      const previous = await workerId();
      assert.ok(previous);
      const id = (await target()).targetId;
      await cdp.send('Target.closeTarget', { targetId: id });
      await waitFor(async () => (await target())?.targetId !== id, 'old worker still active');
      return previous;
    };
    await page.bringToFront();
    await visit('before.direct.test');
    const tabId = await pageTabId();
    const hosts = () => manage.evaluate(async (id) => {
      const key = `page:${id}`;
      return Object.keys((await chrome.storage.session.get(key))[key] ?? {}).sort();
    }, tabId);
    try {
      const nav = visit('start.direct.test', '/held-redirect');
      const finish = await waitFor(() => held.get('/held-redirect'), 'redirect did not start');
      await waitFor(() => manage.evaluate(async (id) => {
        const key = `tracking:${id}`;
        return Object.values((await chrome.storage.session.get(key))[key].requests).some((r) => r.hosts?.['start.direct.test']);
      }, tabId), 'first redirect hop did not reach session storage');
      const before = await stop();
      finish();
      await nav;
      await waitFor(async () => (await hosts()).includes('landing.direct.test'), 'redirect did not commit');
      assert.deepEqual(await hosts(), ['landing.direct.test', 'start.direct.test']);
      assert.notEqual(await waitFor(workerId, 'redirect did not start a worker'), before);

      await page.evaluate((url) => { void fetch(url, { mode: 'no-cors', keepalive: true }).catch(() => {}); },
        `http://old-resource.direct.test:${port}/held-resource`);
      const release = await waitFor(() => held.get('/held-resource'), 'resource did not start');
      await waitFor(async () => (await hosts()).includes('old-resource.direct.test'), 'pending resource missing');
      await visit('new.direct.test');
      await waitFor(async () => (await hosts()).includes('new.direct.test'), 'new document missing');
      const previous = await stop();
      release();
      await waitFor(target, 'completion did not wake the worker');
      await waitFor(() => manage.evaluate(async (id) => {
        const key = `tracking:${id}`;
        return Object.keys((await chrome.storage.session.get(key))[key].requests).length === 0;
      }, tabId), 'late request still pending');
      assert.notEqual(await waitFor(workerId, 'completion did not start a worker'), previous);
      assert.deepEqual(await hosts(), ['new.direct.test']);
    } finally {
      await cdp.detach();
    }
  });
});

test('confirmation, control changes and tab allowances in regular and private windows', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'detour-contexts-'));
  const profile = path.join(directory, 'profile');
  const fixture = path.join(directory, 'settings-controller');
  fs.mkdirSync(fixture);
  fs.writeFileSync(path.join(fixture, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Settings fixture',
    version: '1', permissions: ['privacy', 'proxy'], background: { service_worker: 'controller.js' } }));
  fs.writeFileSync(path.join(fixture, 'controller.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
  const hits = [];
  const site = await startSite(hits);
  let context;
  t.after(async () => {
    await context?.close();
    site.closeAllConnections();
    site.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const launch = (extensions) => chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
    args: [`--load-extension=${extensions}`, `--disable-extensions-except=${extensions}`, '--lang=en-US'] });

  // Use Chrome's own permission switch. Installing the controller on the second launch gives it precedence.
  context = await launch(EXTENSION);
  const first = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const origin = first.url().slice(0, first.url().lastIndexOf('/'));
  const settings = context.pages()[0];
  await settings.goto(`chrome://extensions/?id=${new URL(origin).host}`);
  await settings.locator('#allow-incognito cr-toggle').click();
  await waitFor(() => settings.locator('extensions-detail-view').evaluate((view) => view.data?.incognitoAccess?.isActive),
    'private access switch did not take effect');
  await context.close();
  context = await launch([EXTENSION, fixture].join(','));
  const controller = await waitFor(() => context.serviceWorkers().find((w) => w.url().endsWith('/controller.js')), 'missing settings controller');
  const manage = await context.newPage();
  await manage.goto(origin + '/manage.html');
  assert.equal(await manage.evaluate(() => chrome.extension.isAllowedIncognitoAccess()), true);
  await manage.evaluate(() => chrome.storage.local.set({ mode: 'direct', domains: ['127.0.0.1'] }));
  const directReady = () => manage.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).length === 2 &&
    (await chrome.proxy.settings.get({})).value.mode === 'direct');
  await waitFor(directReady, 'initial Direct settings not active');

  const notice = manage.locator('#webrtc-control');
  assert.equal(await notice.isVisible(), false);
  await controller.evaluate(() => chrome.privacy.network.webRTCIPHandlingPolicy.set({ value: 'default_public_interface_only' }));
  await notice.waitFor({ state: 'visible' });
  await controller.evaluate(() => chrome.privacy.network.webRTCIPHandlingPolicy.clear({}));
  await notice.waitFor({ state: 'hidden' });

  const base = `http://127.0.0.1:${site.address().port}`;
  const regular = await context.newPage();
  const guarded = base + '/regular';
  await regular.goto(guarded);
  await controller.evaluate(() => chrome.proxy.settings.set({ value: { mode: 'direct' } }));
  await regular.click('#open-auto');
  await regular.locator('#confirm-error:visible').waitFor();
  assert.equal(await regular.locator('#open-auto').isEnabled(), true);
  assert.equal(await manage.evaluate(async () => (await chrome.storage.local.get('mode')).mode), 'direct');
  assert.equal(hits.some((hit) => hit.endsWith('/regular')), false);
  await controller.evaluate(() => chrome.proxy.settings.clear({}));
  await regular.click('#open-auto');
  await regular.waitForURL(guarded);

  await manage.evaluate(() => chrome.storage.local.set({ mode: 'direct' }));
  await waitFor(directReady, 'Direct settings not restored');
  const directUrl = base + '/regular-direct';
  await regular.goto(directUrl);
  assert.equal(regular.url(), origin + '/confirm.html#' + directUrl);
  await regular.click('#open-direct');
  await regular.waitForURL(directUrl);
  const [privateTab] = await Promise.all([
    context.waitForEvent('page'),
    manage.evaluate(() => chrome.windows.create({ incognito: true, url: 'about:blank' })),
  ]);
  const privateUrl = base + '/private';
  await privateTab.goto(privateUrl);
  assert.equal(privateTab.url(), origin + '/confirm.html#' + privateUrl);
  await privateTab.locator('#open-direct:enabled').waitFor();
  assert.equal(await privateTab.evaluate(() => chrome.extension.inIncognitoContext), true);
  const privateId = await privateTab.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  const [privateManage] = await Promise.all([
    context.waitForEvent('page'),
    privateTab.evaluate(async () => chrome.tabs.create({ windowId: (await chrome.tabs.getCurrent()).windowId,
      url: chrome.runtime.getURL('manage.html'), active: false })),
  ]);
  await privateTab.click('#open-direct');
  await privateTab.waitForURL(privateUrl);
  await privateTab.reload();
  assert.equal(privateTab.url(), privateUrl);
  await privateTab.goto(base.replace('127.0.0.1', 'localhost') + '/private-only');
  const regularId = await manage.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url).id, directUrl);
  await waitFor(() => privateManage.evaluate(async (id) => {
    const key = 'page:' + id;
    return (await chrome.storage.session.get(key))[key]?.localhost;
  }, privateId), 'private document hosts missing');
  assert.equal(await privateManage.evaluate(async (id) => (await chrome.declarativeNetRequest.getSessionRules())
    .some((rule) => rule.condition.tabIds.includes(id)), privateId), true);
  const regularHosts = await manage.evaluate(async (id) => (await chrome.storage.session.get('page:' + id))['page:' + id], regularId);
  assert.deepEqual(Object.keys(regularHosts), ['127.0.0.1']);
  await privateTab.close();
  await waitFor(() => privateManage.evaluate(async (id) => !(await chrome.declarativeNetRequest.getSessionRules())
    .some((rule) => rule.condition.tabIds.includes(id)), privateId), 'closed private tab allowance still active');
  assert.deepEqual(await privateManage.evaluate((id) =>
    chrome.storage.session.get(['page:', 'tracking:', 'history:'].map((prefix) => prefix + id)), privateId), {});
  await regular.reload();
  assert.equal(regular.url(), directUrl);
  await privateManage.goto(privateUrl);
  await privateManage.click('#open-auto');
  await privateManage.waitForURL(privateUrl);
  await waitFor(() => manage.evaluate(async () => (await chrome.storage.local.get('mode')).mode === 'auto' &&
    (await chrome.declarativeNetRequest.getSessionRules()).length === 0), 'private Auto change did not clear allowances');
});
