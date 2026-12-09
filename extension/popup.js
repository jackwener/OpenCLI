// Query connection status from background service worker
function renderStatus() {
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
    const daemonUrlInput = document.getElementById('daemonUrlInput');
    const daemonTokenInput = document.getElementById('daemonTokenInput');

    if (resp && typeof resp.extensionVersion === 'string') {
      extVersion.textContent = `v${resp.extensionVersion}`;
    }
    if (resp && typeof resp.daemonUrl === 'string' && daemonUrlInput) {
      daemonUrlInput.value = resp.daemonUrl;
    }
    if (resp && resp.hasToken && daemonTokenInput) {
      daemonTokenInput.placeholder = 'Token saved (enter new token to replace)';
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
      copyBtn.onclick = () => copyToClipboard(resp.contextId, copyBtn);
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
}

renderStatus();

const settingsToggle = document.getElementById('settingsToggle');
const settingsPanel = document.getElementById('settingsPanel');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const resetSettingsBtn = document.getElementById('resetSettingsBtn');

if (settingsToggle && settingsPanel) {
  settingsToggle.addEventListener('click', () => {
    const open = settingsPanel.style.display !== 'none';
    settingsPanel.style.display = open ? 'none' : 'block';
    settingsToggle.textContent = open ? 'Remote daemon settings ▸' : 'Remote daemon settings ▾';
  });
}

if (saveSettingsBtn) {
  saveSettingsBtn.addEventListener('click', () => {
    const daemonUrl = document.getElementById('daemonUrlInput')?.value ?? '';
    const tokenInput = document.getElementById('daemonTokenInput');
    const daemonToken = tokenInput?.value ?? '';
    const payload = { type: 'setDaemonConfig', daemonUrl };
    if (daemonToken.trim() || !tokenInput?.placeholder?.startsWith('Token saved')) {
      payload.daemonToken = daemonToken;
    }
    chrome.runtime.sendMessage(payload, () => {
      setTimeout(renderStatus, 300);
    });
  });
}

if (resetSettingsBtn) {
  resetSettingsBtn.addEventListener('click', () => {
    const urlInput = document.getElementById('daemonUrlInput');
    const tokenInput = document.getElementById('daemonTokenInput');
    if (urlInput) urlInput.value = '';
    if (tokenInput) {
      tokenInput.value = '';
      tokenInput.placeholder = 'Leave blank if unchanged or unused';
    }
    chrome.runtime.sendMessage({ type: 'setDaemonConfig', daemonUrl: '', daemonToken: '' }, () => {
      setTimeout(renderStatus, 300);
    });
  });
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
