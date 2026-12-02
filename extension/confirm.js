import { localizePage, t } from './lib/i18n.js';

localizePage();

const auto = document.getElementById('open-auto');
const direct = document.getElementById('open-direct');
const back = document.getElementById('go-back');
const error = document.getElementById('confirm-error');

function showError(key = 'confirmUnavailable') {
  error.textContent = t(key);
  error.hidden = false;
}

const resubmit = location.search === '?resubmit';
if (resubmit) {
  document.getElementById('resubmit').hidden = false;
  auto.textContent = t('confirmAllowAuto');
  direct.textContent = t('confirmAllowDirect');
}

let target;
try {
  // The raw fragment keeps the original query string and fragment intact.
  target = new URL(location.hash.slice(1));
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Invalid destination');
  document.getElementById('target-host').textContent = target.hostname;
  document.getElementById('target-url').textContent = target.href;
  auto.disabled = direct.disabled = false;
} catch {
  showError();
}

async function open(action) {
  auto.disabled = direct.disabled = true;
  error.hidden = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'confirm-direct', action });
    if (result?.ok) {
      if (resubmit) history.back();
      else location.replace(target.href);
      return;
    }
    showError(result?.error);
  } catch {
    showError();
  }
  auto.disabled = direct.disabled = false;
}

auto.addEventListener('click', () => open('auto'));
direct.addEventListener('click', () => open('direct'));
back.hidden = history.length <= 1;
back.addEventListener('click', () => history.back());
