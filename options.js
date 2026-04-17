/**
 * ============================================================================
 * Fast Reader — Options Page Script
 * ============================================================================
 *
 * Handles:
 * - Saving/loading the Gemini API key to/from chrome.storage.sync
 * - Testing the API key with a minimal Gemini API call
 * - Toggling key visibility
 * - Clearing cached summaries from chrome.storage.local
 * - Counting cached summaries
 *
 * Security Notes:
 * - The API key is stored in chrome.storage.sync, which is encrypted at rest
 *   by Chrome and synced across the user's devices.
 * - The key is only ever sent to Google's API endpoint.
 * - The test call uses a minimal prompt to minimize token usage.
 * ============================================================================
 */

document.addEventListener('DOMContentLoaded', () => {
  const apiKeyInput = document.getElementById('apiKey');
  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const clearBtn = document.getElementById('clearBtn');
  const toggleKey = document.getElementById('toggleKey');
  const statusEl = document.getElementById('status');
  const clearCacheBtn = document.getElementById('clearCacheBtn');
  const cacheCountEl = document.getElementById('cacheCount');

  // ── Load Saved Key ───────────────────────────────────────────────────

  chrome.storage.sync.get('geminiApiKey', (result) => {
    if (result.geminiApiKey) {
      apiKeyInput.value = result.geminiApiKey;
    }
  });

  // Load cache count
  updateCacheCount();

  // ── Save API Key ─────────────────────────────────────────────────────

  saveBtn.addEventListener('click', () => {
    const key = apiKeyInput.value.trim();

    if (!key) {
      showStatus('Please enter an API key.', 'error');
      return;
    }

    // Basic format validation (Gemini keys are typically ~39 chars starting with 'AI')
    if (key.length < 20) {
      showStatus('This doesn\'t look like a valid API key. Please check and try again.', 'error');
      return;
    }

    chrome.storage.sync.set({ geminiApiKey: key }, () => {
      if (chrome.runtime.lastError) {
        showStatus('Failed to save: ' + chrome.runtime.lastError.message, 'error');
      } else {
        showStatus('API key saved securely! ✓', 'success');
      }
    });
  });

  // ── Test API Key ─────────────────────────────────────────────────────

  testBtn.addEventListener('click', async () => {
    const key = apiKeyInput.value.trim();

    if (!key) {
      showStatus('Please enter an API key first.', 'error');
      return;
    }

    showStatus('Testing connection...', 'info');
    testBtn.disabled = true;

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${key}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [{ text: 'Reply with exactly: "Connection successful"' }]
            }],
            generationConfig: {
              maxOutputTokens: 10
            }
          })
        }
      );

      if (response.ok) {
        showStatus('Connection successful! Your API key is working. ✓', 'success');
      } else {
        const err = await response.json().catch(() => ({}));
        const msg = err?.error?.message || `HTTP ${response.status}`;

        if (response.status === 401 || response.status === 403) {
          showStatus('Invalid API key. Please check your key and try again.', 'error');
        } else if (response.status === 429) {
          showStatus(`Rate limit hit: ${msg}`, 'info');
        } else {
          showStatus(`API error: ${msg}`, 'error');
        }
      }
    } catch (err) {
      showStatus('Network error: Could not reach the API. Check your internet connection.', 'error');
    } finally {
      testBtn.disabled = false;
    }
  });

  // ── Clear API Key ────────────────────────────────────────────────────

  clearBtn.addEventListener('click', () => {
    if (!confirm('Are you sure you want to remove your API key?')) return;

    chrome.storage.sync.remove('geminiApiKey', () => {
      apiKeyInput.value = '';
      showStatus('API key removed.', 'info');
    });
  });

  // ── Toggle Key Visibility ────────────────────────────────────────────

  toggleKey.addEventListener('click', () => {
    const isPassword = apiKeyInput.type === 'password';
    apiKeyInput.type = isPassword ? 'text' : 'password';

    // Update icon
    const eyeIcon = document.getElementById('eyeIcon');
    if (isPassword) {
      eyeIcon.innerHTML = '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line>';
    } else {
      eyeIcon.innerHTML = '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>';
    }
  });

  // ── Clear Cache ──────────────────────────────────────────────────────

  clearCacheBtn.addEventListener('click', async () => {
    if (!confirm('Clear all cached summaries? This won\'t affect your API key.')) return;

    try {
      const all = await chrome.storage.local.get(null);
      const cacheKeys = Object.keys(all).filter(k => k.startsWith('summary_'));

      if (cacheKeys.length === 0) {
        showStatus('No cached summaries to clear.', 'info');
        return;
      }

      await chrome.storage.local.remove(cacheKeys);
      showStatus(`Cleared ${cacheKeys.length} cached ${cacheKeys.length === 1 ? 'summary' : 'summaries'}.`, 'success');
      updateCacheCount();
    } catch (e) {
      showStatus('Failed to clear cache: ' + e.message, 'error');
    }
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  function showStatus(message, type) {
    statusEl.textContent = message;
    statusEl.className = `status status--${type}`;

    // Auto-hide after 5 seconds
    clearTimeout(statusEl._timeout);
    statusEl._timeout = setTimeout(() => {
      statusEl.className = 'status';
    }, 5000);
  }

  async function updateCacheCount() {
    try {
      const all = await chrome.storage.local.get(null);
      const count = Object.keys(all).filter(k => k.startsWith('summary_')).length;
      cacheCountEl.textContent = `${count} ${count === 1 ? 'page' : 'pages'}`;
    } catch (e) {
      cacheCountEl.textContent = 'Error';
    }
  }
});
