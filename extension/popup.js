// Query connection status from background service worker
chrome.runtime.sendMessage({ type: 'getStatus' }, (resp) => {
  const card = document.getElementById('card');
  const dot = document.getElementById('dot');
  const status = document.getElementById('status');
  const daemonVersion = document.getElementById('daemonVersion');
  const profileRow = document.getElementById('profileRow');
  const contextId = document.getElementById('contextId');
  const copyBtn = document.getElementById('copyBtn');
  const hint = document.getElementById('hint');
  const extVersion = document.getElementById('extVersion');

  if (resp && typeof resp.extensionVersion === 'string') {
    extVersion.textContent = `v${resp.extensionVersion}`;
  }

  if (chrome.runtime.lastError || !resp) {
    setState(card, dot, 'disconnected');
    status.textContent = 'No daemon connected';
    daemonVersion.textContent = '';
    profileRow.style.display = 'none';
    hint.style.display = 'block';
    return;
  }

  if (typeof resp.contextId === 'string' && resp.contextId.length > 0) {
    contextId.textContent = resp.contextId;
    profileRow.style.display = 'flex';
    copyBtn.addEventListener('click', () => copyToClipboard(resp.contextId, copyBtn));
  } else {
    profileRow.style.display = 'none';
  }

  if (resp.connected) {
    setState(card, dot, 'connected');
    status.textContent = 'Connected to daemon';
    if (typeof resp.daemonVersion === 'string') {
      daemonVersion.textContent = `daemon v${resp.daemonVersion}`;
    }
    hint.style.display = 'none';
    initStarBanner();
  } else if (resp.reconnecting) {
    setState(card, dot, 'connecting');
    status.textContent = 'Reconnecting...';
    daemonVersion.textContent = '';
    hint.style.display = 'none';
  } else {
    setState(card, dot, 'disconnected');
    status.textContent = 'No daemon connected';
    daemonVersion.textContent = '';
    hint.style.display = 'block';
  }
});

function initStarBanner() {
  const banner = document.getElementById('starBanner');
  const link = document.getElementById('starBannerLink');
  const dismiss = document.getElementById('starBannerDismiss');
  if (!banner || !link || !dismiss) return;

  const KEY = 'opencli_star_banner_dismissed';
  const markDismissed = () => {
    banner.classList.remove('visible');
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [KEY]: true });
    }
  };

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get([KEY], (result) => {
      if (chrome.runtime.lastError || result?.[KEY]) return;
      banner.classList.add('visible');
    });
  } else {
    banner.classList.add('visible');
  }

  link.addEventListener('click', markDismissed);
  dismiss.addEventListener('click', markDismissed);
}

function setState(card, dot, state) {
  card.classList.remove('connected', 'disconnected', 'connecting');
  card.classList.add(state);
  dot.classList.remove('connected', 'disconnected', 'connecting');
  dot.classList.add(state);
}

function copyToClipboard(text, btn) {
  navigator.clipboard.writeText(text).then(
    () => {
      const original = btn.textContent;
      btn.textContent = 'Copied';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove('copied');
      }, 1200);
    },
    () => {
      btn.textContent = 'Failed';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
    },
  );
}

// Profile preference stays available while the daemon is offline.
const groupingKey = 'opencli_browser_tab_groups_enabled';
const grouping = document.getElementById('browserTabGrouping');
const groupingError = document.getElementById('groupingError');
chrome.storage.local.get(groupingKey).then(settings => {
  grouping.checked = settings[groupingKey] !== false;
  grouping.disabled = false;
  grouping.addEventListener('change', async () => {
    grouping.disabled = true;
    groupingError.hidden = true;
    try {
      await chrome.storage.local.set({ [groupingKey]: grouping.checked });
    } catch {
      grouping.checked = !grouping.checked;
      groupingError.hidden = false;
    } finally {
      grouping.disabled = false;
    }
  });
}).catch(() => { groupingError.hidden = false; });
