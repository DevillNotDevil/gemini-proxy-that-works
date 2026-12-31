/* Gemini Relay popup controller */
(() => {
  const $ = (id) => document.getElementById(id);

  const els = {
    enabledToggle: $('enabledToggle'),
    proxyLabel: $('proxyLabel'),
    bridgeDot: $('bridgeDot'),
    bridgeState: $('bridgeState'),
    bridgeUrlText: $('bridgeUrlText'),
    portPill: $('portPill'),
    reconnectBtn: $('reconnectBtn'),
    sessionDot: $('sessionDot'),
    sessionState: $('sessionState'),
    sessionDetail: $('sessionDetail'),
    openGeminiBtn: $('openGeminiBtn'),
    refreshSessionBtn: $('refreshSessionBtn'),
    requestCount: $('requestCount'),
    requestSub: $('requestSub'),
    activeCount: $('activeCount'),
    activeSub: $('activeSub'),
    activeModel: $('activeModel'),
    modelsSub: $('modelsSub'),
    baseUrlText: $('baseUrlText'),
    apiKeyText: $('apiKeyText'),
    copyBtn: $('copyBtn'),
    copyLabel: $('copyLabel'),
    copyToast: $('copyToast'),
    ephemeralToggle: $('ephemeralToggle'),
    bridgeForm: $('bridgeForm'),
    bridgeUrlInput: $('bridgeUrlInput'),
    errorBanner: $('errorBanner'),
    versionText: $('versionText'),
  };

  let currentStatus = null;
  let bridgeInputInitialized = false;
  let pendingEnabled = false;
  let pendingEphemeral = false;
  let toastTimer = null;
  let pollTimer = null;

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            resolve({ ok: false, error: { message: lastError.message || 'Extension worker unavailable.' } });
          } else {
            resolve(response || { ok: false, error: { message: 'No response from extension worker.' } });
          }
        });
      } catch (error) {
        resolve({ ok: false, error: { message: error?.message || 'Extension context error.' } });
      }
    });
  }

  function setDot(el, color) {
    el.classList.remove('dot-green', 'dot-red', 'dot-amber');
    el.classList.add(`dot-${color}`);
  }

  function showToast(message, isError = false) {
    els.copyToast.textContent = message;
    els.copyToast.classList.toggle('error', isError);
    els.copyToast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.copyToast.classList.remove('show');
    }, 2800);
  }

  function render(status) {
    if (!status) return;
    currentStatus = status;

    document.body.classList.toggle('proxy-off', !status.enabled);
    if (!pendingEnabled) els.enabledToggle.checked = Boolean(status.enabled);
    els.proxyLabel.textContent = status.enabled ? 'Enabled' : 'Disabled';

    // Bridge connection
    if (status.connected) {
      setDot(els.bridgeDot, 'green');
      els.bridgeState.textContent = 'Connected';
    } else if (status.connecting) {
      setDot(els.bridgeDot, 'amber');
      els.bridgeState.textContent = 'Connecting…';
    } else {
      setDot(els.bridgeDot, 'red');
      els.bridgeState.textContent = 'Disconnected';
    }
    els.bridgeUrlText.textContent = status.bridgeUrl;
    els.portPill.textContent = `Port ${status.port}`;
    els.reconnectBtn.title = status.connected ? 'Reconnect to bridge' : 'Try connecting to bridge';

    // Gemini session
    const session = status.session || {};
    if (session.authenticated) {
      setDot(els.sessionDot, 'green');
      els.sessionState.textContent = 'Authenticated';
    } else if (session.status === 'expired') {
      setDot(els.sessionDot, 'red');
      els.sessionState.textContent = 'Session expired';
    } else {
      setDot(els.sessionDot, 'amber');
      els.sessionState.textContent = 'Checking…';
    }
    els.sessionDetail.textContent = session.detail || 'Checking Gemini session…';
    els.openGeminiBtn.textContent = session.authenticated ? 'Open Gemini' : 'Sign in';

    // Live metrics
    const stats = status.stats || {};
    els.requestCount.textContent = Number(stats.requests || 0).toLocaleString();
    els.requestSub.textContent =
      stats.requests > 0
        ? status.connected
          ? 'via extension'
          : 'bridge offline'
        : 'none yet';
    els.activeCount.textContent = String(stats.active || 0);
    els.activeSub.textContent = stats.active > 0 ? 'streaming' : 'idle';
    els.activeModel.textContent = stats.activeModel || '—';
    els.activeModel.title = stats.activeModel || '';
    const liveCount = (session.discoveredModels || []).length;
    els.modelsSub.textContent = liveCount
      ? `${liveCount} live model${liveCount === 1 ? '' : 's'}`
      : `${(status.models || []).length} aliases`;

    // Endpoint + key
    els.baseUrlText.textContent = status.baseUrl || 'http://localhost:8000/v1';
    if (status.apiKey) {
      const key = status.apiKey;
      els.apiKeyText.textContent =
        key.length > 18 ? `${key.slice(0, 9)}…${key.slice(-4)}` : key;
      els.apiKeyText.title = 'API key is copied with the button above';
    } else {
      els.apiKeyText.textContent = 'Waiting for bridge…';
      els.apiKeyText.title = 'Start the local bridge once to generate a key';
    }

    if (!pendingEphemeral) els.ephemeralToggle.checked = Boolean(status.ephemeral);

    if (!bridgeInputInitialized) {
      els.bridgeUrlInput.value = status.bridgeUrl || '';
      bridgeInputInitialized = true;
    } else if (
      document.activeElement !== els.bridgeUrlInput &&
      els.bridgeUrlInput.getAttribute('aria-invalid') !== 'true' &&
      els.bridgeUrlInput.value !== status.bridgeUrl
    ) {
      els.bridgeUrlInput.value = status.bridgeUrl || '';
    }

    // Last error (show recent errors only)
    const lastError = stats.lastError;
    if (lastError && Date.now() - lastError.at < 5 * 60 * 1000) {
      els.errorBanner.hidden = false;
      els.errorBanner.textContent = `Last request error: ${lastError.message}`;
    } else {
      els.errorBanner.hidden = true;
      els.errorBanner.textContent = '';
    }

    els.versionText.textContent = `Local OpenAI bridge · v${status.version || '1.1.0'}`;
  }

  async function refresh() {
    const response = await send({ type: 'GET_STATUS' });
    if (response && response.ok && response.status) render(response.status);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  async function withButtonSpin(button, action) {
    button.classList.add('spinning');
    button.disabled = true;
    try {
      return await action();
    } finally {
      button.classList.remove('spinning');
      button.disabled = false;
    }
  }

  // Events ------------------------------------------------------------------

  els.enabledToggle.addEventListener('change', async () => {
    const target = els.enabledToggle.checked;
    pendingEnabled = true;
    els.enabledToggle.disabled = true;
    els.proxyLabel.textContent = target ? 'Enabling…' : 'Disabling…';
    const response = await send({ type: 'UPDATE_SETTINGS', settings: { enabled: target } });
    pendingEnabled = false;
    els.enabledToggle.disabled = false;
    if (response.ok && response.status) {
      render(response.status);
      showToast(target ? 'Proxy enabled.' : 'Proxy disabled.');
    } else {
      els.enabledToggle.checked = !target;
      els.proxyLabel.textContent = !target ? 'Enabled' : 'Disabled';
      showToast(response.error?.message || 'Could not update proxy state.', true);
    }
  });

  els.ephemeralToggle.addEventListener('change', async () => {
    const target = els.ephemeralToggle.checked;
    pendingEphemeral = true;
    const response = await send({ type: 'UPDATE_SETTINGS', settings: { ephemeral: target } });
    pendingEphemeral = false;
    if (response.ok && response.status) {
      render(response.status);
      showToast(target ? 'Ephemeral chats enabled.' : 'Ephemeral chats disabled.');
    } else {
      els.ephemeralToggle.checked = !target;
      showToast(response.error?.message || 'Could not update ephemeral setting.', true);
    }
  });

  els.bridgeUrlInput.addEventListener('input', () => {
    els.bridgeUrlInput.setAttribute('aria-invalid', 'false');
  });

  els.bridgeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = els.bridgeUrlInput.value.trim();
    const response = await send({ type: 'UPDATE_SETTINGS', settings: { bridgeUrl: value } });
    if (response.ok && response.status) {
      render(response.status);
      els.bridgeUrlInput.value = response.status.bridgeUrl;
      els.bridgeUrlInput.setAttribute('aria-invalid', 'false');
      els.bridgeUrlInput.blur();
      showToast('Bridge address updated.');
    } else {
      els.bridgeUrlInput.setAttribute('aria-invalid', 'true');
      showToast(response.error?.message || 'Invalid bridge address.', true);
    }
  });

  els.reconnectBtn.addEventListener('click', async () => {
    els.reconnectBtn.classList.add('spinning');
    await send({ type: 'RECONNECT_BRIDGE' });
    await refresh();
    setTimeout(() => els.reconnectBtn.classList.remove('spinning'), 900);
  });

  els.openGeminiBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://gemini.google.com/app' });
  });

  els.refreshSessionBtn.addEventListener('click', async () => {
    await withButtonSpin(els.refreshSessionBtn, async () => {
      els.sessionState.textContent = 'Checking…';
      setDot(els.sessionDot, 'amber');
      const response = await send({ type: 'CHECK_SESSION' });
      if (response.ok && response.status) {
        render(response.status);
      } else {
        showToast(response.error?.message || 'Session check failed.', true);
      }
    });
  });

  els.copyBtn.addEventListener('click', async () => {
    const status = currentStatus;
    if (!status) return;
    if (!status.apiKey) {
      showToast('Start the local bridge once to generate the API key.', true);
      return;
    }
    const text = `Base URL: ${status.baseUrl}\nAPI Key: ${status.apiKey}`;
    const ok = await copyText(text);
    if (ok) {
      els.copyLabel.textContent = 'Copied!';
      showToast('Copied Base URL and API key.');
      setTimeout(() => {
        els.copyLabel.textContent = 'Copy URL & key';
      }, 1800);
    } else {
      showToast('Clipboard access was blocked. Copy the key from the bridge console.', true);
    }
  });

  // Boot --------------------------------------------------------------------

  refresh();
  pollTimer = setInterval(refresh, 800);
  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
    if (toastTimer) clearTimeout(toastTimer);
  });
})();
