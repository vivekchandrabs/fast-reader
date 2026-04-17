/**
 * ============================================================================
 * Fast Reader — Background Service Worker (Manifest V3)
 * ============================================================================
 *
 * Architecture:
 * - Handles the browser action click → notifies the content script to activate.
 * - Receives summarize/chat requests from the content script via chrome.runtime.connect ports.
 * - Manages the Gemini API streaming (SSE) and relays text chunks back to the content script.
 * - Implements chrome.storage.local caching keyed by URL + summary mode.
 * - All API calls happen here (not in content scripts) because:
 *     1. Service workers have unrestricted fetch access to host_permissions.
 *     2. Keeps the API key out of the content script's execution context.
 *     3. Centralizes error handling and retry logic.
 *
 * Streaming Protocol (Port Messages):
 *   Content → Background:
 *     { type: 'summarize', text, title, url, mode }
 *     { type: 'chat', text, title, url, question, history }
 *
 *   Background → Content:
 *     { type: 'stream-chunk', text }
 *     { type: 'stream-done', fullText, cached }
 *     { type: 'error', message }
 * ============================================================================
 */

// ── Constants ────────────────────────────────────────────────────────────────

const GEMINI_MODEL = 'gemini-3-flash-preview';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Maximum characters of article text to send to Gemini (≈25k tokens). */
const MAX_CONTEXT_CHARS = 100000;

const SYSTEM_INSTRUCTION = `You are Fast Reader, an expert reading assistant and summarizer. Your rules:
1. ONLY answer based on the provided article text. Never use external knowledge.
2. If the text doesn't contain enough information to answer, say so clearly.
3. Format your responses in clean Markdown with proper headings, lists, and emphasis.
4. Be accurate, concise, and insightful.
5. When summarizing, capture the key arguments, facts, and conclusions.`;

const SUMMARY_PROMPTS = {
  eli5: `Explain the following article like I'm 5 years old. Use very simple words, short sentences, and fun analogies. Make it engaging and easy to understand.\n\nArticle Title: "{title}"\n\nArticle Text:\n"""\n{text}\n"""`,
  bullets: `Summarize the following article as a clear, well-organized bulleted list. Each bullet should capture a distinct key point. Group related points under sub-headings if appropriate.\n\nArticle Title: "{title}"\n\nArticle Text:\n"""\n{text}\n"""`,
  detailed: `Provide a comprehensive, academic-level summary of the following article. Include:\n- Main thesis/argument\n- Key supporting evidence and data\n- Methodology (if applicable)\n- Conclusions and implications\n- Critical analysis\n\nUse formal, precise language.\n\nArticle Title: "{title}"\n\nArticle Text:\n"""\n{text}\n"""`
};

const CHAT_PROMPT = `You are answering a question about the following article. Base your answer ONLY on the article text provided.

Article Title: "{title}"

Article Text:
"""
{text}
"""

{history}

User's Question: {question}

Provide a clear, helpful answer based solely on the article above.`;


// ── Browser Action Handler ───────────────────────────────────────────────────

/**
 * When the user clicks the extension icon, we send a message to the active tab's
 * content script to toggle the reading panel. We use chrome.tabs.sendMessage
 * rather than programmatic injection because the content script is already
 * declared in the manifest and loaded on every page.
 */
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || tab.url?.startsWith('chrome://') || tab.url?.startsWith('chrome-extension://')) {
    return; // Can't inject into Chrome internal pages
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle-panel' });
  } catch (err) {
    // Content script might not be loaded yet (e.g., page just navigated).
    // Inject it programmatically as a fallback.
    console.warn('[FastReader] Content script not ready, injecting...', err.message);
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['libs/Readability.js', 'content.js']
      });
      // Give it a moment to initialize, then send the toggle message
      setTimeout(() => {
        chrome.tabs.sendMessage(tab.id, { type: 'toggle-panel' });
      }, 200);
    } catch (injectErr) {
      console.error('[FastReader] Failed to inject content script:', injectErr);
    }
  }
});


// ── General Message Handler ──────────────────────────────────────────────────

/**
 * Handles one-shot messages from the content script or options page.
 * Currently only used for opening the options page when the API key is missing.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'open-options') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
  }
  return false;
});


// ── Port Connection Handler ──────────────────────────────────────────────────

/**
 * We use long-lived port connections (chrome.runtime.connect) instead of
 * one-shot sendMessage for streaming. Ports allow us to send multiple
 * messages (one per SSE chunk) over a single connection.
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'fast-reader') return;

  port.onMessage.addListener(async (msg) => {
    try {
      switch (msg.type) {
        case 'summarize':
          await handleSummarize(port, msg);
          break;
        case 'chat':
          await handleChat(port, msg);
          break;
        default:
          port.postMessage({ type: 'error', message: `Unknown message type: ${msg.type}` });
      }
    } catch (err) {
      console.error('[FastReader] Port message handler error:', err);
      port.postMessage({ type: 'error', message: err.message || 'An unexpected error occurred.' });
    }
  });
});


// ── Summarize Handler ────────────────────────────────────────────────────────

async function handleSummarize(port, msg) {
  const { text, title, url, mode } = msg;

  // 1. Check cache first (keyed by URL + mode to support different summary styles)
  const cacheKey = `summary_${url}_${mode}`;
  try {
    const cached = await chrome.storage.local.get(cacheKey);
    if (cached[cacheKey]) {
      port.postMessage({
        type: 'stream-done',
        fullText: cached[cacheKey],
        cached: true
      });
      return;
    }
  } catch (e) {
    console.warn('[FastReader] Cache read failed:', e);
  }

  // 2. Retrieve API key from sync storage
  const apiKey = await getApiKey();
  if (!apiKey) {
    port.postMessage({
      type: 'error',
      message: 'API key not configured. Please set your Gemini API key in the extension options.',
      action: 'open-options'
    });
    return;
  }

  // 3. Build the prompt from the template
  const truncatedText = text.slice(0, MAX_CONTEXT_CHARS);
  const promptTemplate = SUMMARY_PROMPTS[mode] || SUMMARY_PROMPTS.bullets;
  const prompt = promptTemplate
    .replace('{title}', title || 'Untitled')
    .replace('{text}', truncatedText);

  // 4. Stream the Gemini response
  const fullText = await streamGeminiResponse(apiKey, prompt, SYSTEM_INSTRUCTION, port);

  // 5. Cache the full response for future visits
  if (fullText) {
    try {
      await chrome.storage.local.set({ [cacheKey]: fullText });
    } catch (e) {
      console.warn('[FastReader] Cache write failed:', e);
    }
  }
}


// ── Chat Handler ─────────────────────────────────────────────────────────────

async function handleChat(port, msg) {
  const { text, title, question, history } = msg;

  const apiKey = await getApiKey();
  if (!apiKey) {
    port.postMessage({
      type: 'error',
      message: 'API key not configured. Please set your Gemini API key in the extension options.',
      action: 'open-options'
    });
    return;
  }

  // Format chat history for context
  const historyText = history && history.length > 0
    ? 'Previous conversation:\n' + history.map(h =>
        `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.text}`
      ).join('\n') + '\n'
    : '';

  const truncatedText = text.slice(0, MAX_CONTEXT_CHARS);
  const prompt = CHAT_PROMPT
    .replace('{title}', title || 'Untitled')
    .replace('{text}', truncatedText)
    .replace('{history}', historyText)
    .replace('{question}', question);

  await streamGeminiResponse(apiKey, prompt, SYSTEM_INSTRUCTION, port);
}


// ── Gemini Streaming API ─────────────────────────────────────────────────────

/**
 * Calls the Gemini streamGenerateContent endpoint with SSE (Server-Sent Events).
 *
 * Key implementation details:
 * - Uses `alt=sse` query param to get streaming SSE responses.
 * - Reads the response body as a stream using ReadableStream API.
 * - Buffers partial SSE lines because a single network chunk may contain
 *   incomplete JSON (split across TCP packets).
 * - Returns the full concatenated text for caching.
 *
 * @param {string} apiKey - The user's Gemini API key.
 * @param {string} prompt - The formatted prompt text.
 * @param {string} systemInstruction - The system-level persona instruction.
 * @param {MessagePort} port - The port to stream chunks back to the content script.
 * @returns {string} The full generated text.
 */
async function streamGeminiResponse(apiKey, prompt, systemInstruction, port) {
  const url = `${API_BASE}/${GEMINI_MODEL}:streamGenerateContent?alt=sse&key=${apiKey}`;

  const requestBody = {
    system_instruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }]
      }
    ],
    generationConfig: {
      temperature: 0.4,
      topP: 0.9,
      maxOutputTokens: 4096
    }
  };

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    });
  } catch (networkErr) {
    port.postMessage({
      type: 'error',
      message: 'Network error. Please check your internet connection and try again.'
    });
    return '';
  }

  // Handle HTTP-level errors with user-friendly messages
  if (!response.ok) {
    const errorMessage = await parseApiError(response);
    port.postMessage({ type: 'error', message: errorMessage });
    return '';
  }

  // ── SSE Stream Parsing ──────────────────────────────────────────────────
  //
  // The Gemini SSE stream sends lines in this format:
  //   data: {"candidates":[{"content":{"parts":[{"text":"..."}]},...}],...}
  //
  // Important: A single ReadableStream chunk may contain:
  //   1. Multiple complete SSE events
  //   2. A partial SSE event (JSON split across chunks)
  //   3. Keep-alive newlines
  //
  // We use a line buffer to handle partial lines correctly.

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Split on newlines. The last element may be an incomplete line,
      // so we keep it in the buffer for the next iteration.
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmedLine = line.trim();

        // Skip empty lines and SSE comments
        if (!trimmedLine || trimmedLine.startsWith(':')) continue;

        // SSE data lines start with "data: "
        if (trimmedLine.startsWith('data: ')) {
          const jsonStr = trimmedLine.slice(6);

          // "[DONE]" signals end of stream (some APIs use this)
          if (jsonStr === '[DONE]') continue;

          try {
            const data = JSON.parse(jsonStr);
            const chunkText = data?.candidates?.[0]?.content?.parts?.[0]?.text;

            if (chunkText) {
              fullText += chunkText;
              port.postMessage({ type: 'stream-chunk', text: chunkText });
            }

            // Check for finish reason (e.g., MAX_TOKENS, SAFETY)
            const finishReason = data?.candidates?.[0]?.finishReason;
            if (finishReason && finishReason !== 'STOP') {
              console.warn('[FastReader] Non-standard finish reason:', finishReason);
              if (finishReason === 'MAX_TOKENS') {
                port.postMessage({
                  type: 'stream-chunk',
                  text: '\n\n⚠️ *Response was truncated due to length limits.*'
                });
                fullText += '\n\n⚠️ *Response was truncated due to length limits.*';
              } else if (finishReason === 'SAFETY') {
                port.postMessage({
                  type: 'error',
                  message: 'The content was flagged by safety filters. Try a different page.'
                });
                return '';
              }
            }
          } catch (parseErr) {
            // JSON parse errors on partial data are expected occasionally;
            // they'll be completed in the next chunk via the buffer.
            console.warn('[FastReader] JSON parse error (may be partial):', parseErr.message);
          }
        }
      }
    }

    // Process any remaining buffered data
    if (buffer.trim().startsWith('data: ')) {
      try {
        const jsonStr = buffer.trim().slice(6);
        if (jsonStr !== '[DONE]') {
          const data = JSON.parse(jsonStr);
          const chunkText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (chunkText) {
            fullText += chunkText;
            port.postMessage({ type: 'stream-chunk', text: chunkText });
          }
        }
      } catch (e) {
        // Ignore final buffer parse errors
      }
    }
  } catch (streamErr) {
    console.error('[FastReader] Stream reading error:', streamErr);
    port.postMessage({
      type: 'error',
      message: 'The AI response stream was interrupted. Please try again.'
    });
    return fullText; // Return whatever we got
  }

  port.postMessage({ type: 'stream-done', fullText, cached: false });
  return fullText;
}


// ── Utility Functions ────────────────────────────────────────────────────────

/**
 * Retrieves the API key from chrome.storage.sync.
 * We use sync storage so the key is available across the user's Chrome devices.
 */
async function getApiKey() {
  try {
    const result = await chrome.storage.sync.get('geminiApiKey');
    return result.geminiApiKey || '';
  } catch (e) {
    console.error('[FastReader] Failed to read API key:', e);
    return '';
  }
}

/**
 * Parses Gemini API error responses into user-friendly messages.
 */
async function parseApiError(response) {
  const status = response.status;

  try {
    const errorBody = await response.json();
    const errorMsg = errorBody?.error?.message || '';

    switch (status) {
      case 400:
        if (errorMsg.includes('API key')) {
          return 'Invalid API key format. Please check your key in the extension settings.';
        }
        return `Bad request: ${errorMsg || 'The request could not be processed.'}`;
      case 401:
      case 403:
        return 'Invalid or expired API key. Please update your key in the extension settings.';
      case 404:
        return 'The AI model is not available. Please try again later.';
      case 429:
        return `Rate limit or quota exceeded: ${errorMsg || 'Please wait a moment and try again.'}`;
      case 500:
      case 503:
        return 'The AI service is temporarily unavailable. Please try again in a few minutes.';
      default:
        return `API error (${status}): ${errorMsg || 'An unknown error occurred.'}`;
    }
  } catch (e) {
    return `API error (${status}): Unable to connect to the AI service.`;
  }
}
