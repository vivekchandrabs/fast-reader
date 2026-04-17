/**
 * ============================================================================
 * Fast Reader — Content Script
 * ============================================================================
 *
 * This script orchestrates the entire user-facing experience:
 *
 * 1. READABILITY EXTRACTION: Clones the DOM and runs Mozilla's Readability
 *    to strip ads, navs, sidebars, and paywall overlays into clean text.
 *
 * 2. SHADOW DOM ISOLATION: All UI lives inside a closed Shadow DOM attached
 *    to a host element injected into the page. This guarantees:
 *    - The host page's CSS cannot break our panel layout.
 *    - Our styles cannot leak into the host page.
 *    - :host-level styles handle Z-index stacking above all page content.
 *
 * 3. STREAMING UI: As the background service worker streams Gemini chunks,
 *    we incrementally render them in the summary panel using a lightweight
 *    Markdown-to-HTML renderer, creating a typewriter-like effect.
 *
 * 4. STATE MANAGEMENT: A simple state object tracks the current panel
 *    visibility, summary mode, extracted article, chat history, etc.
 *
 * Communication:
 *   - Receives 'toggle-panel' message from background on extension icon click.
 *   - Connects a port ('fast-reader') to stream data to/from background.
 * ============================================================================
 */

(function () {
  'use strict';

  // Prevent double initialization if script is injected multiple times
  if (window.__fastReaderInitialized) return;
  window.__fastReaderInitialized = true;

  // ── State ────────────────────────────────────────────────────────────────

  const state = {
    panelOpen: false,
    shadowRoot: null,
    hostElement: null,
    port: null,
    article: null,         // { title, content, excerpt, wordCount }
    summaryMode: 'bullets', // 'eli5' | 'bullets' | 'detailed'
    summaryText: '',
    isStreaming: false,
    chatHistory: [],       // [{ role: 'user'|'assistant', text }]
    currentUrl: window.location.href
  };

  // ── Summary Mode Configuration ───────────────────────────────────────────

  const MODES = {
    eli5: { label: 'ELI5', icon: '🧒', desc: 'Simple explanation' },
    bullets: { label: 'Bullets', icon: '📋', desc: 'Key points' },
    detailed: { label: 'Academic', icon: '🎓', desc: 'Deep analysis' }
  };

  // ── Message Listener ─────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'toggle-panel') {
      if (state.panelOpen) {
        closePanel();
      } else {
        openPanel();
      }
    }
  });

  // ── Panel Lifecycle ──────────────────────────────────────────────────────

  function openPanel() {
    if (state.panelOpen) return;
    state.panelOpen = true;

    if (!state.hostElement) {
      createShadowUI();
    }

    state.hostElement.style.display = 'block';
    requestAnimationFrame(() => {
      const panel = state.shadowRoot.querySelector('.fr-panel');
      const overlay = state.shadowRoot.querySelector('.fr-overlay');
      if (panel) panel.classList.add('fr-panel--open');
      if (overlay) overlay.classList.add('fr-overlay--visible');
    });

    // Extract article content if not already done (or if URL changed)
    if (!state.article || state.currentUrl !== window.location.href) {
      state.currentUrl = window.location.href;
      extractAndSummarize();
    }
  }

  function closePanel() {
    if (!state.panelOpen) return;
    state.panelOpen = false;

    const panel = state.shadowRoot.querySelector('.fr-panel');
    const overlay = state.shadowRoot.querySelector('.fr-overlay');
    if (panel) panel.classList.remove('fr-panel--open');
    if (overlay) overlay.classList.remove('fr-overlay--visible');

    setTimeout(() => {
      if (!state.panelOpen && state.hostElement) {
        state.hostElement.style.display = 'none';
      }
    }, 400);
  }

  // ── Content Extraction ───────────────────────────────────────────────────

  /**
   * Uses Mozilla's Readability to extract the article content from the page.
   * Clones the entire document so Readability's DOM mutations don't affect
   * the live page. Waits briefly for SPAs that load content dynamically.
   */
  async function extractContent() {
    // For SPAs: wait for any pending mutations to settle
    await new Promise(resolve => setTimeout(resolve, 300));

    const documentClone = document.cloneNode(true);

    // Check if the page has any readable content at all
    if (window.isProbablyReaderable && !isProbablyReaderable(documentClone)) {
      throw new Error('NO_READABLE_CONTENT');
    }

    const reader = new Readability(documentClone);
    const article = reader.parse();

    if (!article || !article.textContent || article.textContent.trim().length < 80) {
      throw new Error('NO_READABLE_CONTENT');
    }

    return {
      title: article.title || document.title || 'Untitled Page',
      content: article.textContent.trim(),
      excerpt: article.excerpt || '',
      wordCount: article.textContent.trim().split(/\s+/).filter(Boolean).length
    };
  }

  /**
   * Extracts content, then initiates a summary request to the background.
   * Shows appropriate loading/error states in the UI.
   */
  async function extractAndSummarize() {
    const summaryArea = state.shadowRoot.querySelector('#fr-summary-content');
    const metaArea = state.shadowRoot.querySelector('#fr-meta');

    showLoadingState(summaryArea, 'Extracting page content...');

    try {
      state.article = await extractContent();
    } catch (err) {
      if (err.message === 'NO_READABLE_CONTENT') {
        showErrorInPanel(summaryArea, 'This page doesn\'t have readable article content. Try opening an article or blog post.');
      } else {
        showErrorInPanel(summaryArea, 'Failed to extract content from this page. The page structure may not be supported.');
      }
      return;
    }

    // Show article metadata
    if (metaArea) {
      const readingTime = Math.ceil(state.article.wordCount / 238);
      metaArea.innerHTML = `
        <span class="fr-meta-item">📄 ${state.article.wordCount.toLocaleString()} words</span>
        <span class="fr-meta-item">⏱️ ${readingTime} min read</span>
      `;
    }

    // Reset state and request summary
    state.summaryText = '';
    state.chatHistory = [];
    requestSummary();
  }

  // ── Summary Streaming ────────────────────────────────────────────────────

  function requestSummary() {
    const summaryArea = state.shadowRoot.querySelector('#fr-summary-content');
    const timeSaved = state.shadowRoot.querySelector('#fr-time-saved');

    showLoadingState(summaryArea, 'Generating summary...');
    if (timeSaved) timeSaved.style.display = 'none';

    state.summaryText = '';
    state.isStreaming = true;

    // Disconnect any existing port before creating a new one
    if (state.port) {
      try { state.port.disconnect(); } catch (e) { /* ignore */ }
    }

    state.port = chrome.runtime.connect({ name: 'fast-reader' });

    state.port.onMessage.addListener((msg) => {
      switch (msg.type) {
        case 'stream-chunk':
          state.summaryText += msg.text;
          renderMarkdownToElement(summaryArea, state.summaryText);
          // Auto-scroll to bottom during streaming
          summaryArea.scrollTop = summaryArea.scrollHeight;
          break;

        case 'stream-done':
          state.isStreaming = false;
          if (msg.cached) {
            state.summaryText = msg.fullText;
            renderMarkdownToElement(summaryArea, state.summaryText);
            showToast('Loaded from cache ⚡', 'info');
          }
          updateTimeSaved();
          break;

        case 'error':
          state.isStreaming = false;
          if (msg.action === 'open-options') {
            showErrorInPanel(summaryArea, msg.message, true);
          } else {
            showErrorInPanel(summaryArea, msg.message);
          }
          break;
      }
    });

    state.port.onDisconnect.addListener(() => {
      if (state.isStreaming) {
        state.isStreaming = false;
        if (!state.summaryText) {
          showErrorInPanel(summaryArea, 'Connection to the extension was lost. Please try again.');
        }
      }
    });

    state.port.postMessage({
      type: 'summarize',
      text: state.article.content,
      title: state.article.title,
      url: state.currentUrl,
      mode: state.summaryMode
    });
  }

  // ── Chat ─────────────────────────────────────────────────────────────────

  function sendChatMessage(question) {
    if (!question.trim() || !state.article || state.isStreaming) return;

    const chatContainer = state.shadowRoot.querySelector('#fr-chat-messages');

    // Add user message to UI and history
    state.chatHistory.push({ role: 'user', text: question });
    appendChatBubble(chatContainer, question, 'user');

    // Create assistant bubble for streaming response
    const assistantBubble = appendChatBubble(chatContainer, '', 'assistant');
    const assistantContent = assistantBubble.querySelector('.fr-chat-text');

    state.isStreaming = true;
    let chatResponse = '';

    // Disconnect existing port and create new one
    if (state.port) {
      try { state.port.disconnect(); } catch (e) { /* ignore */ }
    }

    state.port = chrome.runtime.connect({ name: 'fast-reader' });

    state.port.onMessage.addListener((msg) => {
      switch (msg.type) {
        case 'stream-chunk':
          chatResponse += msg.text;
          renderMarkdownToElement(assistantContent, chatResponse);
          chatContainer.scrollTop = chatContainer.scrollHeight;
          break;

        case 'stream-done':
          state.isStreaming = false;
          state.chatHistory.push({ role: 'assistant', text: chatResponse });
          break;

        case 'error':
          state.isStreaming = false;
          assistantContent.innerHTML = `<span class="fr-error-text">${escapeHtml(msg.message)}</span>`;
          break;
      }
    });

    state.port.postMessage({
      type: 'chat',
      text: state.article.content,
      title: state.article.title,
      url: state.currentUrl,
      question: question,
      history: state.chatHistory.slice(0, -1) // Exclude the message we just added
    });

    // Clear input
    const chatInput = state.shadowRoot.querySelector('#fr-chat-input');
    if (chatInput) chatInput.value = '';
  }


  // ── Shadow DOM UI Construction ───────────────────────────────────────────

  function createShadowUI() {
    // Create the host element. Using a custom element name avoids collisions.
    state.hostElement = document.createElement('fast-reader-root');
    state.hostElement.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647; display: none;';

    // Closed shadow root: prevents the host page from accessing our internals
    state.shadowRoot = state.hostElement.attachShadow({ mode: 'closed' });

    // Inject styles
    const styleEl = document.createElement('style');
    styleEl.textContent = getStyles();
    state.shadowRoot.appendChild(styleEl);

    // Inject Google Fonts into the main document (fonts must be loaded at document level)
    if (!document.querySelector('link[data-fast-reader-font]')) {
      const fontLink = document.createElement('link');
      fontLink.rel = 'stylesheet';
      fontLink.href = 'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap';
      fontLink.setAttribute('data-fast-reader-font', 'true');
      document.head.appendChild(fontLink);
    }

    // Build the panel HTML structure
    const container = document.createElement('div');
    container.className = 'fr-container';
    container.innerHTML = getPanelHTML();
    state.shadowRoot.appendChild(container);

    // Attach event listeners
    attachEventListeners();

    // Append to page
    document.body.appendChild(state.hostElement);
  }

  function getPanelHTML() {
    return `
      <div class="fr-overlay"></div>
      <div class="fr-panel" role="dialog" aria-label="Fast Reader Summary Panel">

        <!-- Header -->
        <div class="fr-header">
          <div class="fr-header-left">
            <div class="fr-logo">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 2L2 7L12 12L22 7L12 2Z" fill="url(#logoGrad1)" opacity="0.9"/>
                <path d="M2 17L12 22L22 17" stroke="url(#logoGrad2)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M2 12L12 17L22 12" stroke="url(#logoGrad2)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                <defs>
                  <linearGradient id="logoGrad1" x1="2" y1="2" x2="22" y2="12">
                    <stop stop-color="#818cf8"/>
                    <stop offset="1" stop-color="#c084fc"/>
                  </linearGradient>
                  <linearGradient id="logoGrad2" x1="2" y1="12" x2="22" y2="22">
                    <stop stop-color="#818cf8"/>
                    <stop offset="1" stop-color="#c084fc"/>
                  </linearGradient>
                </defs>
              </svg>
              <span class="fr-logo-text">Fast Reader</span>
            </div>
          </div>
          <div class="fr-header-actions">
            <button class="fr-btn fr-btn-icon" id="fr-export-btn" title="Copy as Markdown" aria-label="Export summary">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
            </button>
            <button class="fr-btn fr-btn-icon" id="fr-close-btn" title="Close panel" aria-label="Close">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
          </div>
        </div>

        <!-- Meta Info -->
        <div class="fr-meta-bar" id="fr-meta"></div>

        <!-- Time Saved Badge -->
        <div class="fr-time-saved" id="fr-time-saved" style="display: none;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          <span id="fr-time-saved-text"></span>
        </div>

        <!-- Mode Selector -->
        <div class="fr-mode-selector">
          <button class="fr-mode-btn" data-mode="eli5" title="Explain Like I'm 5">
            <span class="fr-mode-icon">🧒</span>
            <span class="fr-mode-label">ELI5</span>
          </button>
          <button class="fr-mode-btn fr-mode-btn--active" data-mode="bullets" title="Bullet Point Summary">
            <span class="fr-mode-icon">📋</span>
            <span class="fr-mode-label">Bullets</span>
          </button>
          <button class="fr-mode-btn" data-mode="detailed" title="Detailed Academic Summary">
            <span class="fr-mode-icon">🎓</span>
            <span class="fr-mode-label">Academic</span>
          </button>
        </div>

        <!-- Summary Content -->
        <div class="fr-summary-area" id="fr-summary-content">
          <div class="fr-loading">
            <div class="fr-spinner"></div>
            <span>Extracting page content...</span>
          </div>
        </div>

        <!-- Chat Section -->
        <div class="fr-chat-section">
          <div class="fr-chat-divider">
            <span>Ask about this article</span>
          </div>
          <div class="fr-chat-messages" id="fr-chat-messages"></div>
          <div class="fr-chat-input-wrapper">
            <input
              type="text"
              id="fr-chat-input"
              class="fr-chat-input"
              placeholder="Ask a question about the article..."
              autocomplete="off"
            />
            <button class="fr-chat-send" id="fr-chat-send" title="Send question" aria-label="Send">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>
            </button>
          </div>
        </div>

      </div>

      <!-- Toast Container -->
      <div class="fr-toast-container" id="fr-toast-container"></div>
    `;
  }


  // ── Event Listeners ──────────────────────────────────────────────────────

  function attachEventListeners() {
    const root = state.shadowRoot;

    // Close panel
    root.querySelector('#fr-close-btn').addEventListener('click', closePanel);
    root.querySelector('.fr-overlay').addEventListener('click', closePanel);

    // Mode selector buttons
    root.querySelectorAll('.fr-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (state.isStreaming) return;

        // Update active state
        root.querySelectorAll('.fr-mode-btn').forEach(b => b.classList.remove('fr-mode-btn--active'));
        btn.classList.add('fr-mode-btn--active');

        // Update mode and re-summarize
        state.summaryMode = btn.dataset.mode;
        state.summaryText = '';
        if (state.article) {
          requestSummary();
        }
      });
    });

    // Export button
    root.querySelector('#fr-export-btn').addEventListener('click', exportToClipboard);

    // Chat input
    const chatInput = root.querySelector('#fr-chat-input');
    const chatSend = root.querySelector('#fr-chat-send');

    chatSend.addEventListener('click', () => {
      sendChatMessage(chatInput.value);
    });

    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage(chatInput.value);
      }
    });

    // Keyboard shortcut: Escape to close
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.panelOpen) {
        closePanel();
      }
    });
  }


  // ── UI Helper Functions ──────────────────────────────────────────────────

  function showLoadingState(element, message) {
    if (!element) return;
    element.innerHTML = `
      <div class="fr-loading">
        <div class="fr-spinner"></div>
        <span>${escapeHtml(message)}</span>
      </div>
    `;
  }

  function showErrorInPanel(element, message, showSettingsLink = false) {
    if (!element) return;
    const settingsLink = showSettingsLink
      ? `<button class="fr-link-btn" id="fr-open-options">Open Settings →</button>`
      : '';
    element.innerHTML = `
      <div class="fr-error">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#f87171" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <p class="fr-error-message">${escapeHtml(message)}</p>
        ${settingsLink}
      </div>
    `;

    if (showSettingsLink) {
      const btn = element.querySelector('#fr-open-options');
      if (btn) {
        btn.addEventListener('click', () => {
          chrome.runtime.sendMessage({ type: 'open-options' });
        });
      }
    }
  }

  function updateTimeSaved() {
    const timeSavedEl = state.shadowRoot.querySelector('#fr-time-saved');
    const timeSavedText = state.shadowRoot.querySelector('#fr-time-saved-text');
    if (!timeSavedEl || !timeSavedText || !state.article || !state.summaryText) return;

    const originalMinutes = state.article.wordCount / 238;
    const summaryWords = state.summaryText.split(/\s+/).filter(Boolean).length;
    const summaryMinutes = summaryWords / 238;
    const savedMinutes = Math.max(0, Math.round(originalMinutes - summaryMinutes));

    if (savedMinutes > 0) {
      timeSavedText.textContent = `You just saved ~${savedMinutes} minute${savedMinutes !== 1 ? 's' : ''} ⚡`;
      timeSavedEl.style.display = 'flex';
      timeSavedEl.classList.add('fr-time-saved--visible');
    }
  }

  function appendChatBubble(container, text, role) {
    const bubble = document.createElement('div');
    bubble.className = `fr-chat-bubble fr-chat-${role}`;
    bubble.innerHTML = `
      <div class="fr-chat-avatar">${role === 'user' ? '👤' : '✨'}</div>
      <div class="fr-chat-text">${text ? renderMarkdownInline(text) : '<span class="fr-typing-indicator"><span></span><span></span><span></span></span>'}</div>
    `;
    container.appendChild(bubble);
    container.scrollTop = container.scrollHeight;
    return bubble;
  }

  function showToast(message, type = 'info') {
    const container = state.shadowRoot.querySelector('#fr-toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `fr-toast fr-toast--${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add('fr-toast--visible'));

    setTimeout(() => {
      toast.classList.remove('fr-toast--visible');
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }


  // ── Export ───────────────────────────────────────────────────────────────

  function exportToClipboard() {
    if (!state.article && !state.summaryText) {
      showToast('Nothing to export yet', 'warning');
      return;
    }

    const modeLabel = MODES[state.summaryMode]?.label || state.summaryMode;
    let markdown = `# ${state.article?.title || 'Summary'}\n\n`;
    markdown += `**URL:** ${state.currentUrl}\n`;
    markdown += `**Mode:** ${modeLabel}\n`;
    markdown += `**Date:** ${new Date().toLocaleDateString()}\n\n`;
    markdown += `---\n\n`;
    markdown += `## Summary\n\n${state.summaryText}\n\n`;

    if (state.chatHistory.length > 0) {
      markdown += `---\n\n## Chat History\n\n`;
      state.chatHistory.forEach(msg => {
        if (msg.role === 'user') {
          markdown += `**Q:** ${msg.text}\n\n`;
        } else {
          markdown += `**A:** ${msg.text}\n\n`;
        }
      });
    }

    navigator.clipboard.writeText(markdown).then(() => {
      showToast('Copied to clipboard! 📋', 'success');
    }).catch(() => {
      showToast('Failed to copy to clipboard', 'error');
    });
  }


  // ── Lightweight Markdown Renderer ────────────────────────────────────────

  /**
   * Converts Markdown text to HTML. This is a lightweight renderer
   * purpose-built for the kind of output Gemini produces (headings,
   * lists, bold, italic, code, links). Not a full Markdown parser,
   * but covers 95% of real-world Gemini responses.
   */
  function renderMarkdownToElement(element, markdownText) {
    if (!element) return;
    element.innerHTML = markdownToHtml(markdownText);
  }

  function renderMarkdownInline(text) {
    return markdownToHtml(text);
  }

  function markdownToHtml(md) {
    if (!md) return '';

    let html = escapeHtml(md);

    // Code blocks (```...```)
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
      return `<pre class="fr-code-block"><code>${code.trim()}</code></pre>`;
    });

    // Inline code (`...`)
    html = html.replace(/`([^`]+)`/g, '<code class="fr-inline-code">$1</code>');

    // Headings (### > ## > #)
    html = html.replace(/^#### (.+)$/gm, '<h4 class="fr-heading">$1</h4>');
    html = html.replace(/^### (.+)$/gm, '<h3 class="fr-heading">$1</h3>');
    html = html.replace(/^## (.+)$/gm, '<h2 class="fr-heading">$1</h2>');
    html = html.replace(/^# (.+)$/gm, '<h1 class="fr-heading">$1</h1>');

    // Bold + Italic
    html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

    // Links
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener" class="fr-link">$1</a>');

    // Process lines for lists and paragraphs
    const lines = html.split('\n');
    let result = '';
    let inList = false;
    let listType = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Unordered list
      const ulMatch = line.match(/^(\s*)[-*]\s+(.+)/);
      // Ordered list
      const olMatch = line.match(/^(\s*)\d+\.\s+(.+)/);

      if (ulMatch) {
        if (!inList || listType !== 'ul') {
          if (inList) result += `</${listType}>`;
          result += '<ul class="fr-list">';
          inList = true;
          listType = 'ul';
        }
        result += `<li>${ulMatch[2]}</li>`;
      } else if (olMatch) {
        if (!inList || listType !== 'ol') {
          if (inList) result += `</${listType}>`;
          result += '<ol class="fr-list">';
          inList = true;
          listType = 'ol';
        }
        result += `<li>${olMatch[2]}</li>`;
      } else {
        if (inList) {
          result += `</${listType}>`;
          inList = false;
          listType = '';
        }

        // Horizontal rule
        if (line.match(/^---+$/)) {
          result += '<hr class="fr-hr">';
        }
        // Skip if it's a heading (already processed) or empty
        else if (line.startsWith('<h') || line.startsWith('<pre')) {
          result += line;
        }
        // Paragraph
        else if (line.trim()) {
          result += `<p class="fr-paragraph">${line}</p>`;
        }
      }
    }

    if (inList) result += `</${listType}>`;

    return result;
  }


  // ── Utility ──────────────────────────────────────────────────────────────

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }


  // ── Styles ───────────────────────────────────────────────────────────────

  /**
   * All styles are injected directly into the Shadow DOM.
   * We use CSS custom properties for the design system to keep
   * the theme consistent and easy to maintain.
   *
   * Design decisions:
   * - Dark glassmorphism theme: premium feel, easy on the eyes for reading.
   * - 420px panel width: wide enough for comfortable reading, narrow enough
   *   to not obscure too much of the host page.
   * - Inter font: modern, highly legible, great for reading UIs.
   * - Smooth spring-like animations: feels native and polished.
   */
  function getStyles() {
    return `
      @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap');

      /* ── Design Tokens ────────────────────────────────────────────── */
      :host {
        --fr-bg-primary: #0c0c1d;
        --fr-bg-secondary: #13132b;
        --fr-bg-tertiary: #1a1a3e;
        --fr-bg-glass: rgba(15, 15, 35, 0.92);
        --fr-bg-glass-hover: rgba(25, 25, 55, 0.95);

        --fr-text-primary: #e8eaf0;
        --fr-text-secondary: #9ca3af;
        --fr-text-muted: #6b7280;

        --fr-accent-start: #818cf8;
        --fr-accent-end: #c084fc;
        --fr-accent-solid: #8b5cf6;

        --fr-success: #34d399;
        --fr-warning: #fbbf24;
        --fr-error: #f87171;
        --fr-info: #60a5fa;

        --fr-border: rgba(139, 92, 246, 0.15);
        --fr-border-hover: rgba(139, 92, 246, 0.3);

        --fr-radius-sm: 8px;
        --fr-radius-md: 12px;
        --fr-radius-lg: 16px;
        --fr-radius-xl: 20px;

        --fr-shadow-panel: 0 0 60px rgba(99, 102, 241, 0.12), 0 0 120px rgba(139, 92, 246, 0.06);
        --fr-shadow-card: 0 4px 24px rgba(0, 0, 0, 0.3);

        --fr-font: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;

        --fr-panel-width: 440px;
        --fr-transition: cubic-bezier(0.32, 0.72, 0, 1);
      }

      * {
        margin: 0;
        padding: 0;
        box-sizing: border-box;
      }

      /* ── Overlay ──────────────────────────────────────────────────── */
      .fr-overlay {
        position: fixed;
        top: 0;
        left: 0;
        width: 100vw;
        height: 100vh;
        background: rgba(0, 0, 0, 0);
        backdrop-filter: blur(0px);
        transition: background 0.4s var(--fr-transition), backdrop-filter 0.4s var(--fr-transition);
        z-index: 2147483645;
        pointer-events: none;
      }

      .fr-overlay--visible {
        background: rgba(0, 0, 0, 0.3);
        backdrop-filter: blur(2px);
        pointer-events: all;
      }

      /* ── Panel ────────────────────────────────────────────────────── */
      .fr-panel {
        position: fixed;
        top: 0;
        right: 0;
        width: var(--fr-panel-width);
        max-width: 100vw;
        height: 100vh;
        background: var(--fr-bg-glass);
        backdrop-filter: blur(24px) saturate(1.5);
        -webkit-backdrop-filter: blur(24px) saturate(1.5);
        border-left: 1px solid var(--fr-border);
        box-shadow: var(--fr-shadow-panel);
        display: flex;
        flex-direction: column;
        font-family: var(--fr-font);
        color: var(--fr-text-primary);
        z-index: 2147483646;
        transform: translateX(100%);
        transition: transform 0.45s var(--fr-transition);
        overflow: hidden;
      }

      .fr-panel--open {
        transform: translateX(0);
      }

      /* ── Header ───────────────────────────────────────────────────── */
      .fr-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 16px 20px;
        border-bottom: 1px solid var(--fr-border);
        background: linear-gradient(180deg, rgba(129, 140, 248, 0.06) 0%, transparent 100%);
        flex-shrink: 0;
      }

      .fr-header-left {
        display: flex;
        align-items: center;
        gap: 12px;
      }

      .fr-logo {
        display: flex;
        align-items: center;
        gap: 10px;
      }

      .fr-logo-text {
        font-size: 16px;
        font-weight: 700;
        background: linear-gradient(135deg, var(--fr-accent-start), var(--fr-accent-end));
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
        background-clip: text;
        letter-spacing: -0.3px;
      }

      .fr-header-actions {
        display: flex;
        align-items: center;
        gap: 4px;
      }

      /* ── Buttons ──────────────────────────────────────────────────── */
      .fr-btn {
        background: none;
        border: none;
        cursor: pointer;
        font-family: var(--fr-font);
        transition: all 0.2s ease;
      }

      .fr-btn-icon {
        width: 36px;
        height: 36px;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: var(--fr-radius-sm);
        color: var(--fr-text-secondary);
      }

      .fr-btn-icon:hover {
        background: var(--fr-bg-tertiary);
        color: var(--fr-text-primary);
      }

      /* ── Meta Bar ─────────────────────────────────────────────────── */
      .fr-meta-bar {
        display: flex;
        align-items: center;
        gap: 16px;
        padding: 10px 20px;
        font-size: 12px;
        color: var(--fr-text-muted);
        border-bottom: 1px solid var(--fr-border);
        flex-shrink: 0;
        min-height: 36px;
      }

      .fr-meta-item {
        display: flex;
        align-items: center;
        gap: 4px;
      }

      /* ── Time Saved Badge ─────────────────────────────────────────── */
      .fr-time-saved {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 20px;
        font-size: 13px;
        font-weight: 500;
        color: var(--fr-success);
        background: linear-gradient(90deg, rgba(52, 211, 153, 0.08), transparent);
        border-bottom: 1px solid var(--fr-border);
        flex-shrink: 0;
        opacity: 0;
        transform: translateY(-8px);
        transition: opacity 0.4s ease, transform 0.4s ease;
      }

      .fr-time-saved--visible {
        opacity: 1;
        transform: translateY(0);
      }

      .fr-time-saved svg {
        stroke: var(--fr-success);
        flex-shrink: 0;
      }

      /* ── Mode Selector ────────────────────────────────────────────── */
      .fr-mode-selector {
        display: flex;
        gap: 6px;
        padding: 12px 20px;
        border-bottom: 1px solid var(--fr-border);
        flex-shrink: 0;
      }

      .fr-mode-btn {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 8px 12px;
        border: 1px solid var(--fr-border);
        border-radius: var(--fr-radius-md);
        background: transparent;
        color: var(--fr-text-secondary);
        font-family: var(--fr-font);
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.25s ease;
      }

      .fr-mode-btn:hover {
        border-color: var(--fr-border-hover);
        color: var(--fr-text-primary);
        background: var(--fr-bg-tertiary);
      }

      .fr-mode-btn--active {
        background: linear-gradient(135deg, rgba(129, 140, 248, 0.15), rgba(192, 132, 252, 0.1));
        border-color: var(--fr-accent-solid);
        color: var(--fr-accent-start);
        box-shadow: 0 0 16px rgba(139, 92, 246, 0.15);
      }

      .fr-mode-icon {
        font-size: 14px;
      }

      .fr-mode-label {
        font-size: 12px;
        letter-spacing: 0.02em;
      }

      /* ── Summary Area ─────────────────────────────────────────────── */
      .fr-summary-area {
        flex: 1;
        overflow-y: auto;
        padding: 20px;
        font-size: 14px;
        line-height: 1.7;
        scroll-behavior: smooth;
      }

      /* Custom scrollbar */
      .fr-summary-area::-webkit-scrollbar {
        width: 5px;
      }
      .fr-summary-area::-webkit-scrollbar-track {
        background: transparent;
      }
      .fr-summary-area::-webkit-scrollbar-thumb {
        background: rgba(139, 92, 246, 0.3);
        border-radius: 10px;
      }
      .fr-summary-area::-webkit-scrollbar-thumb:hover {
        background: rgba(139, 92, 246, 0.5);
      }

      /* ── Markdown Content Styles ──────────────────────────────────── */
      .fr-heading {
        color: var(--fr-text-primary);
        font-weight: 600;
        margin: 16px 0 8px;
        line-height: 1.3;
      }

      h1.fr-heading { font-size: 20px; }
      h2.fr-heading { font-size: 17px; }
      h3.fr-heading {
        font-size: 15px;
        color: var(--fr-accent-start);
      }
      h4.fr-heading { font-size: 14px; }

      .fr-paragraph {
        margin-bottom: 8px;
        color: var(--fr-text-primary);
        line-height: 1.75;
      }

      .fr-list {
        padding-left: 20px;
        margin: 8px 0;
      }

      .fr-list li {
        margin-bottom: 6px;
        color: var(--fr-text-primary);
        line-height: 1.6;
      }

      .fr-list li::marker {
        color: var(--fr-accent-solid);
      }

      .fr-inline-code {
        background: var(--fr-bg-tertiary);
        padding: 2px 6px;
        border-radius: 4px;
        font-family: 'SF Mono', 'Fira Code', monospace;
        font-size: 0.9em;
        color: var(--fr-accent-start);
      }

      .fr-code-block {
        background: var(--fr-bg-primary);
        border: 1px solid var(--fr-border);
        border-radius: var(--fr-radius-sm);
        padding: 14px 16px;
        margin: 12px 0;
        overflow-x: auto;
        font-family: 'SF Mono', 'Fira Code', monospace;
        font-size: 12px;
        line-height: 1.6;
      }

      .fr-link {
        color: var(--fr-accent-start);
        text-decoration: none;
        border-bottom: 1px solid transparent;
        transition: border-color 0.2s ease;
      }

      .fr-link:hover {
        border-bottom-color: var(--fr-accent-start);
      }

      .fr-hr {
        border: none;
        border-top: 1px solid var(--fr-border);
        margin: 16px 0;
      }

      /* ── Loading State ────────────────────────────────────────────── */
      .fr-loading {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 16px;
        padding: 40px 20px;
        color: var(--fr-text-secondary);
        font-size: 14px;
      }

      .fr-spinner {
        width: 32px;
        height: 32px;
        border: 3px solid var(--fr-bg-tertiary);
        border-top-color: var(--fr-accent-solid);
        border-radius: 50%;
        animation: fr-spin 0.8s linear infinite;
      }

      @keyframes fr-spin {
        to { transform: rotate(360deg); }
      }

      /* ── Error State ──────────────────────────────────────────────── */
      .fr-error {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 12px;
        padding: 32px 20px;
        text-align: center;
      }

      .fr-error-message {
        color: var(--fr-text-secondary);
        font-size: 13px;
        line-height: 1.6;
        max-width: 320px;
      }

      .fr-error-text {
        color: var(--fr-error);
        font-size: 13px;
      }

      .fr-link-btn {
        background: none;
        border: none;
        cursor: pointer;
        color: var(--fr-accent-start);
        font-family: var(--fr-font);
        font-size: 13px;
        font-weight: 500;
        padding: 6px 12px;
        border-radius: var(--fr-radius-sm);
        transition: all 0.2s ease;
      }

      .fr-link-btn:hover {
        background: rgba(129, 140, 248, 0.1);
      }

      /* ── Chat Section ─────────────────────────────────────────────── */
      .fr-chat-section {
        border-top: 1px solid var(--fr-border);
        display: flex;
        flex-direction: column;
        flex-shrink: 0;
        max-height: 45vh;
      }

      .fr-chat-divider {
        display: flex;
        align-items: center;
        padding: 10px 20px;
        gap: 12px;
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--fr-text-muted);
      }

      .fr-chat-divider::before,
      .fr-chat-divider::after {
        content: '';
        flex: 1;
        height: 1px;
        background: var(--fr-border);
      }

      .fr-chat-messages {
        flex: 1;
        overflow-y: auto;
        padding: 8px 16px;
        max-height: 200px;
        scroll-behavior: smooth;
      }

      .fr-chat-messages::-webkit-scrollbar {
        width: 4px;
      }
      .fr-chat-messages::-webkit-scrollbar-thumb {
        background: rgba(139, 92, 246, 0.2);
        border-radius: 10px;
      }

      .fr-chat-bubble {
        display: flex;
        gap: 10px;
        margin-bottom: 12px;
        animation: fr-fadeIn 0.3s ease;
      }

      @keyframes fr-fadeIn {
        from { opacity: 0; transform: translateY(8px); }
        to { opacity: 1; transform: translateY(0); }
      }

      .fr-chat-avatar {
        width: 28px;
        height: 28px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 14px;
        flex-shrink: 0;
        background: var(--fr-bg-tertiary);
      }

      .fr-chat-text {
        padding: 10px 14px;
        border-radius: var(--fr-radius-md);
        font-size: 13px;
        line-height: 1.6;
        max-width: calc(100% - 50px);
      }

      .fr-chat-user .fr-chat-text {
        background: linear-gradient(135deg, rgba(129, 140, 248, 0.2), rgba(192, 132, 252, 0.12));
        border: 1px solid rgba(129, 140, 248, 0.15);
        color: var(--fr-text-primary);
      }

      .fr-chat-assistant .fr-chat-text {
        background: var(--fr-bg-secondary);
        border: 1px solid var(--fr-border);
        color: var(--fr-text-primary);
      }

      .fr-chat-text .fr-paragraph {
        margin-bottom: 4px;
      }

      .fr-chat-text .fr-list {
        margin: 4px 0;
        padding-left: 16px;
      }

      .fr-chat-text .fr-list li {
        margin-bottom: 2px;
        font-size: 13px;
      }

      /* ── Typing Indicator ─────────────────────────────────────────── */
      .fr-typing-indicator {
        display: flex;
        gap: 4px;
        padding: 4px 0;
      }

      .fr-typing-indicator span {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--fr-accent-solid);
        animation: fr-bounce 1.4s infinite ease-in-out both;
      }

      .fr-typing-indicator span:nth-child(1) { animation-delay: -0.32s; }
      .fr-typing-indicator span:nth-child(2) { animation-delay: -0.16s; }

      @keyframes fr-bounce {
        0%, 80%, 100% { transform: scale(0); opacity: 0.4; }
        40% { transform: scale(1); opacity: 1; }
      }

      /* ── Chat Input ───────────────────────────────────────────────── */
      .fr-chat-input-wrapper {
        display: flex;
        gap: 8px;
        padding: 12px 16px;
        border-top: 1px solid var(--fr-border);
        background: var(--fr-bg-secondary);
      }

      .fr-chat-input {
        flex: 1;
        padding: 10px 14px;
        border: 1px solid var(--fr-border);
        border-radius: var(--fr-radius-md);
        background: var(--fr-bg-primary);
        color: var(--fr-text-primary);
        font-family: var(--fr-font);
        font-size: 13px;
        outline: none;
        transition: border-color 0.2s ease, box-shadow 0.2s ease;
      }

      .fr-chat-input::placeholder {
        color: var(--fr-text-muted);
      }

      .fr-chat-input:focus {
        border-color: var(--fr-accent-solid);
        box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.1);
      }

      .fr-chat-send {
        width: 40px;
        height: 40px;
        display: flex;
        align-items: center;
        justify-content: center;
        border: none;
        border-radius: var(--fr-radius-md);
        background: linear-gradient(135deg, var(--fr-accent-start), var(--fr-accent-end));
        color: white;
        cursor: pointer;
        flex-shrink: 0;
        transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
      }

      .fr-chat-send:hover {
        transform: scale(1.05);
        box-shadow: 0 4px 16px rgba(139, 92, 246, 0.4);
      }

      .fr-chat-send:active {
        transform: scale(0.95);
      }

      /* ── Toast Notifications ──────────────────────────────────────── */
      .fr-toast-container {
        position: fixed;
        top: 20px;
        right: calc(var(--fr-panel-width) / 2 - 140px);
        z-index: 2147483647;
        display: flex;
        flex-direction: column;
        gap: 8px;
        pointer-events: none;
      }

      .fr-toast {
        padding: 10px 20px;
        border-radius: var(--fr-radius-md);
        font-family: var(--fr-font);
        font-size: 13px;
        font-weight: 500;
        color: white;
        background: var(--fr-bg-secondary);
        border: 1px solid var(--fr-border);
        box-shadow: var(--fr-shadow-card);
        opacity: 0;
        transform: translateY(-12px) scale(0.95);
        transition: opacity 0.3s ease, transform 0.3s ease;
        pointer-events: all;
      }

      .fr-toast--visible {
        opacity: 1;
        transform: translateY(0) scale(1);
      }

      .fr-toast--success {
        border-left: 3px solid var(--fr-success);
      }
      .fr-toast--error {
        border-left: 3px solid var(--fr-error);
      }
      .fr-toast--warning {
        border-left: 3px solid var(--fr-warning);
      }
      .fr-toast--info {
        border-left: 3px solid var(--fr-info);
      }

      /* ── Responsive ───────────────────────────────────────────────── */
      @media (max-width: 600px) {
        .fr-panel {
          width: 100vw;
        }
        .fr-toast-container {
          right: 20px;
          left: 20px;
        }
      }

      /* ── Selection Color ──────────────────────────────────────────── */
      ::selection {
        background: rgba(139, 92, 246, 0.3);
        color: white;
      }
    `;
  }

})();
