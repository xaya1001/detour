# Detour Agent Guide

Chrome MV3 extension that routes a domain list through the user's SOCKS5, HTTP or HTTPS proxy (default SOCKS5 `127.0.0.1:12345`); open source under MIT. Requirements: `docs/requirements.md`. Install and usage: `README.md` (Chinese: `README.zh-CN.md`). In the maintainer's workspace, `/home/ubuntu/AGENTS.md` also applies.

## Commands

The extension has no runtime dependencies and no build step; the only dev dependency is Playwright (end-to-end tests).

| Command | Purpose |
| --- | --- |
| `npm ci` | Bootstrap: install Playwright from the lockfile (no browsers) |
| `npx playwright install chromium` | Install the Chromium build matching the locked Playwright (needed once for e2e) |
| `npm test` | Unit tests in `test/` (seconds) |
| `npm run test:e2e` | Load the extension in Playwright Chromium with an English UI and temporary regular and incognito windows |
| `npm run check` | `npm test` + `npm run test:e2e`, the full gate |
| `npm run package` | Build `dist/detour-<manifest version>.zip` (`extension/` contents and `LICENSE` at the zip root) |
| `npm run update-psl` | Regenerate `extension/lib/psl-data.js` from publicsuffix.org (network); run `npm test` afterwards |

On oracle-arm, a new worktree installs dependencies with the host command `worktree-deps` instead of `npm ci` (it hardlinks the canonical checkout's `node_modules` when the lockfile matches).

Node 26+ (Node 26 locally and in CI). E2E uses `channel: 'chromium'` (new headless supports extensions) with the Chromium build that matches the locked Playwright version.

## Code map

```text
extension/
  manifest.json      MV3 manifest; permissions proxy, privacy, storage, webRequest, webRequestAuthProvider, webNavigation, declarativeNetRequestWithHostAccess; host_permissions <all_urls>; default_locale en; confirm.html is web-accessible
  _locales/          en and zh_CN messages.json (same keys and placeholders, checked by a unit test)
  lib/psl-data.js    Generated Public Suffix List rules (written only by scripts/update-psl.js)
  lib/rules.js       Pure logic, no Chrome APIs: normalization, registrable domain, list matching, proxy validation, PAC, per-mode proxy config, Direct confirmation/allow rules, global bypass, state sanitizing, badge
  lib/page-store.js   Session storage for tab requests, redirect chains and committed documents
  lib/domain-store.js Cross-page domain mutations under a Web Lock, always reading fresh storage
  lib/i18n.js        chrome.i18n wrapper: t(), formatTime(), localizePage() fills data-i18n* attributes
  background.js      Service worker: storage -> chrome.proxy.settings.set; badges; proxy authentication, knock and passive listeners for the failure mark and page domains
  popup.html/js      Popup: mode switch, current site and add/remove, page domains, open the list page, failure and "controlled by another extension" banners
  manage.html/js     Proxy list page (options_ui, opens in a tab): sorted list, search, add, remove with undo, import/export, proxy server, WebRTC switch
  confirm.html/js    Direct-mode confirmation: destination, Auto/direct actions, back (requirements: Core scenarios 6)
  ui.css             Shared styles
  icons/             16/48/128 PNG
scripts/package.js   Dependency-free zip writer (deflate)
scripts/update-psl.js Downloads and converts the Public Suffix List
test/rules.test.js   Contract tests for lib/rules.js and the locale files
e2e/                 Offline e2e: local HTTP site + SOCKS5 stub on 127.0.0.1:12345 + HTTP proxy stub + host-resolver-rules
.github/workflows/ci.yml  push to main / PR: npm run check
.github/workflows/release.yml  publish after CI passes for the same main commit
docs/images/         README screenshots
```

Dependencies point one way: `confirm.js` → `lib/i18n.js`; `background.js`, `popup.js`, `manage.js` → `lib/i18n.js`, `lib/rules.js` → `lib/psl-data.js`; the UI pages also use `lib/domain-store.js` → `lib/rules.js`. UI text lives only in `_locales`; pages and scripts hard-code no text in any language, and `badgeFor` receives an injected `msg` function.

Fact owners: mode, domain list, proxy and latest failure time live in `chrome.storage.local` (keys in `STATE_KEYS` of `rules.js`: `mode`, `domains`, `proxy`, `lastProxyError`, `blockWebRtc`; `proxy` is `{scheme: 'socks5'|'http'|'https', host, port, username?, password?, knock?}` and falls back to `DEFAULT_PROXY` when missing or invalid). The popup and list page write domain changes through `domain-store.js`, using a shared Web Lock around fresh read–modify–write; the service worker listens to `storage.onChanged`, reapplies the proxy and refreshes badges, so changes apply immediately without the pages staying open. The service worker publishes the visible document's hosts in `chrome.storage.session` under `page:<tabId>`, with a `{proxied, failed}` record for each host.
Its `tracking:<tabId>` entry keeps request ownership and pending top-level redirect chains across worker restarts.
A top-level commit saves the previous document's hosts under `history:<tabId>` and selects the new or restored document.
Closing the tab clears all three entries.

In Direct mode, dynamic main-frame rules redirect listed GET and non-GET requests to the confirmation page.
Higher-priority session rules allow confirmed entries per tab until a mode change, tab closure or browser shutdown.
The worker validates the current top-level confirmation document before accepting either action.
Auto approval verifies control and the effective PAC before clearing the guard.
After approval, the confirmation document opens the GET destination or returns to the original page for form resubmission.
Chrome runs the extension in split mode when incognito access is enabled, with shared local configuration.

"Covered by the list" means `coveringEntries(domains, host)` is non-empty: the host equals an entry or is a subdomain of one. The popup checks the actual request host (not its registrable parent) for the current-site button (remove deletes every covering entry) and hides "Add" on a page-domain group when all its recorded hosts are covered; a registrable domain can sit under a listed public suffix (`avatars.githubusercontent.com` under `githubusercontent.com`), so exact-entry checks are wrong.

Badges come from `badgeFor` in `rules.js`: the browser-wide badge shows the mode; tabs with page data get their own badge (the uncovered count in Auto mode). Chrome clears a tab's badge when it loads a new document, so `tabs.onUpdated` status changes reapply it; loading a non-http(s) page clears that tab's page data.

Direct confirmation rules and actions, request/page writes, proxy-failure changes, proxy, WebRTC policy (`disable_non_proxied_udp` when `blockWebRtc` is true, otherwise `clear` to restore the default) and badge updates run through one serial queue in the service worker, with settings updates reading fresh storage, so an older state never overwrites a newer one under concurrent events.

## Test gates

- `test/background.test.js` exercises pending requests, navigation/close races, error ordering, and independent settings failure handling with controlled Chrome events. It verifies request ownership across worker restarts and confirmation checks against the live top-level document and effective proxy.

- `npm test` covers: normalize/registrable-domain contract, subdomain matching (`notgoogle.com` does not match), covering entries under a listed public suffix, de-duplicated add, proxy validation (type, host, port) and fallback for invalid stored values, PAC in `node:vm` returning `SOCKS5 host:port` / `PROXY host:port` / `HTTPS host:port` / `DIRECT`, PAC referencing no DNS helpers, per-mode proxy config and global bypass, connection-failure detection and page-domain grouping, import merge and export format, badge priority and uncovered count, en/zh_CN locale parity.
- `npm run test:e2e` covers: routing in all three modes, page domains (proxied, direct, blocked, failed, redirect hops), uncovered-count badge (colors, drop after adding, mode switch, new page, non-web page reset), proxy failure badge and recovery, list page (single tab, add, undo remove, import/export), no missing UI text in popup and list page, proxy form (invalid port rejected, HTTP routing, HTTPS configuration, disguised proxy authentication and knock), WebRTC switch.
- After changing `rules.js` run `npm test`; after changing `background.js`, pages or the manifest run `npm run test:e2e`; before delivery run `npm run check` once and `npm run package`, and check the zip file list.
- Add tests only for requirements or invariants, preferably by extending `test/rules.test.js`.

## Project risks

- **E2E uses a fixed port**: the default proxy is `127.0.0.1:12345`, so `test:e2e` starts its SOCKS5 stub there; if the port is taken the tests fail, and two runs cannot overlap.
- **No direct fallback**: PAC returns only `SOCKS5 host:port`, `PROXY host:port` or `HTTPS host:port`, never with `; DIRECT`; Global mode uses `fixed_servers` + `singleProxy`. This is a requirement (visible failures), not a bug.
- **No DNS in PAC**: PAC does string operations on `host` only; no `dnsResolve`, `isResolvable`, `isInNet`, `myIpAddress` and the like. Proxied hostnames are resolved by the proxy.
- **Routing never waits on the service worker**: Chrome persists the proxy settings. Do not add blocking `webRequest` listeners or `chrome.proxy.onRequest`; Direct-mode confirmation uses declarative main-frame rules; only `onAuthRequired` uses `asyncBlocking` for matching HTTP(S) proxy challenges. The service worker reapplies settings on install, startup and state changes.
- **Credentials and knock**: keep credentials in local storage and out of Chrome proxy settings, PAC, feedback and logs. Only the exact knock host is added to PAC routing, outside list logic. A second proxy challenge cancels the request and marks failure. A background knock never clears the mark.
- **Proxy control**: Chrome lets one extension control the proxy. With `levelOfControl` `controlled_by_other_extensions` our settings have no effect and the popup says so.
- **Public Suffix List**: registrable domains come from `extension/lib/psl-data.js` (generated by `npm run update-psl`, ICANN and PRIVATE sections, punycoded). Never fall back to "last two labels": `google.com.hk` would become `com.hk`, and adding it would proxy the whole suffix. Only the script writes the generated file.
- **Failure mark**: set by `chrome.proxy.onProxyError` and by `net::ERR_PROXY_*` / `ERR_SOCKS_*` / `ERR_TUNNEL_CONNECTION_FAILED` in `webRequest.onErrorOccurred`; cleared by a non-cached `onCompleted` of a proxied tab request excluding 407. An unreachable HTTP proxy also reports `ERR_PROXY_CONNECTION_FAILED`.
- **Releases**: keep the version in `extension/manifest.json` and `package.json` in sync.
  Use the Release workflow on `main` to publish or retry a release.
  The repository is public, and commits use the GitHub noreply address (repository-local git config).
