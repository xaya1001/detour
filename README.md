# Detour

**English** · [简体中文](README.zh-CN.md)

A small Chrome extension that sends the domains you choose through your proxy and lets everything else connect directly.

Use an existing local proxy or connect Chrome directly to a remote HTTPS proxy such as GOST.

<p>
  <img src="docs/images/popup-en.png" alt="Popup" width="300">
  <img src="docs/images/manage-en.png" alt="Proxy list" width="500">
</p>

## Features

- **Three modes**: Auto (listed domains and all their subdomains use the proxy), Global (everything except localhost and LAN addresses), Direct.
- **Direct-mode confirmation**: opening a listed site asks whether to switch to Auto or allow direct access for that list entry in this tab, until you close the tab, switch modes or restart Chrome.
  For a POST form, choose the route and submit the form again from the original page.
- **SOCKS5, HTTP or HTTPS proxy**, set on the options page. Default: SOCKS5 `127.0.0.1:12345`. Proxied hostnames are resolved by the proxy, not locally.
- **One-click add**: the popup shows whether the current site is proxied and adds or removes its registrable domain (`mail.google.com` → `google.com`, `www.google.com.hk` → `google.com.hk`, using the Public Suffix List).
- **Domains on this page**: every domain the page requested, marked Proxied, Direct or Failed, each with an Add button. Useful for catching the CDN or API domain that keeps a site from loading.
- **Badge count** (Auto mode): how many domains on the current page still go direct; red when one of them failed.
- **No silent fallback**: if the proxy is down, proxied pages fail instead of quietly going direct. The icon shows a red `!` and the popup shows when it last failed.
- **Proxy list page**: search, add, remove with undo, import and export (one domain per line).
- **Block direct WebRTC** (optional): keeps pages from learning your real IP through WebRTC.
- English and Simplified Chinese UI, following the browser language.

Chrome handles routing through its own proxy settings (a PAC script or fixed servers) and shows the confirmation page for listed top-level destinations in Direct mode. Settings stay in your browser without cross-device sync. Detour only makes its own network requests when you enable knocking.

## Install

Requires Chrome 116 or later.

1. Download `detour-<version>-<short-sha>.zip` from the [latest Release](https://github.com/xaya1001/detour/releases/latest).
2. Unzip it into a folder you will keep. Chrome loads the extension from that folder, so deleting it removes the extension.
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the folder (the one containing `manifest.json`).
4. Pin Detour to the toolbar. Open **Manage proxy list → Settings** to set your proxy if it is not SOCKS5 `127.0.0.1:12345`.

To update, unzip the new version over the same folder and click the reload button on the Detour card in `chrome://extensions`. Your list and settings are kept.

Chrome always connects directly to loopback and link-local addresses, including in Auto mode. Global mode also bypasses private IPv4 and IPv6 LAN addresses.

Chrome lets only one extension control the proxy at a time. If the popup says another extension controls the proxy settings, disable the other proxy extension.

## Proxy authentication and knocking

For HTTP or HTTPS, enter a username and optional password under **Settings**. Leave both blank to skip automatic authentication. Detour stores them in your local Chrome profile without additional encryption. Use HTTPS for remote proxies so the connection to the proxy is encrypted.

If GOST uses `probeResist` with `knock`, enter the configured knock domain. Leave it blank for ordinary proxies. On install, startup, proxy changes and leaving Direct, Detour requests `http://<knock>/` through the proxy so Chrome can answer its authentication challenge. Auto also proxies that exact host without adding it to your list. A repeated challenge stops the request and sets the failure badge.

## Badge

| Badge | Meaning |
| --- | --- |
| `A` | Auto mode, nothing on this page goes direct |
| `2` (gray) | Auto mode, 2 domains on this page go direct |
| `2` (red) | …and at least one of them failed to load |
| `G` | Global mode |
| none | Direct mode |
| `!` (red) | Proxy connection or authentication failed |

## Development

Requires Node.js 26+. The extension itself has no dependencies and no build step; Playwright is used only for end-to-end tests.

```sh
npm ci
npx playwright install chromium
npm test            # unit tests
npm run check       # unit + end-to-end tests in Chromium (offline, uses port 12345)
npm run package     # dist/detour-<version>.zip
npm run update-psl  # refresh the bundled Public Suffix List
```

GitHub Actions publishes a Release after CI passes for a push to `main` that changes files outside Markdown and `docs/`.
Maintainers can also run the Release workflow manually on `main`.

## License

[MIT](LICENSE). Bundles data from the [Public Suffix List](https://publicsuffix.org/) under the [MPL 2.0](https://mozilla.org/MPL/2.0/).
