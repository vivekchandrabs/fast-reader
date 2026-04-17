# Fast Reader — Smart Reading Assistant

![Fast Reader Icon](icons/icon128.png)

> An AI-powered Chrome Extension (Manifest V3) that extracts the core content from any webpage and provides interactive, customizable summaries automatically using Google's **Gemini 3 Flash Preview** API.

## 🎥 Demo Video

[![Fast Reader Demo Tutorial](https://img.youtube.com/vi/YOUR_YOUTUBE_VIDEO_ID/maxresdefault.jpg)](https://www.youtube.com/watch?v=YOUR_YOUTUBE_VIDEO_ID)
*(Click the image above to watch the full feature demo on YouTube! Note for author: replace YOUR_YOUTUBE_VIDEO_ID with your actual YouTube ID)*

## Features

- **Pristine Content Extraction:** Uses Mozilla's `Readability.js` to strip away ads, navbars, sidebars, and paywall overlays to grab just the article text. Handles modern Single Page Applications (SPAs) gracefully.
- **AI-Powered Summaries:** Connects directly to the Gemini API (`gemini-3-flash-preview`) to generate quick, accurate summaries.
- **Streaming Responses:** API responses are streamed using Server-Sent Events (SSE), creating a real-time typewriter effect in the UI so you never stare at a loading spinner.
- **Customizable Complexity:** Switch instantly between three summary modes:
  - **ELI5**: "Explain Like I'm 5"
  - **Bullets**: Key bullet points (Default)
  - **Academic**: High-level detailed analysis
- **Contextual Chat:** Ask follow-up questions about the article via the chat interface. Gemini responds using *only* the extracted article as its context.
- **Smart Caching:** Summaries are cached in `chrome.storage.local` across sessions. If you revisit an article, the summary loads instantly, saving API requests.
- **Shadow DOM Isolation:** The entire extension UI is sandboxed inside a closed Shadow DOM, ensuring complete immunity from the host website's CSS.
- **Export to Markdown:** One-click copy to clipboard for saving summaries to Obsidian, Notion, or Roam.
- **Metrics:** Calculates readability scores and tells you exactly how many minutes of reading time you just saved.

---

## 🏗 Architecture & Tech Stack

This extension uses a modern, build-free (mostly vanilla) approach designed strictly around Chrome's Manifest V3 constraints.

- **Manifest V3:** Adheres to strict MV3 security architectures.
- **Service Worker (`background.js`):** Interacts securely with the Gemini API (maintains the API Key and performs `fetch` requests). Handles the SSE chunking/buffering logic and streams it to the frontend via port connections.
- **Content Script (`content.js`):** Injected directly into the website. Bootstraps the Shadow DOM overlay and interacts with the host page using Readability.
- **Settings & Config (`options.js` & `options.html`):** A premium, glassmorphism UI for managing the Gemini API key securely in `chrome.storage.sync`.
- **Dependencies:** 
  - `@mozilla/readability` (Bundled via ESBuild into `libs/Readability.js`)

**Data Flow:**
1. User clicks the Chrome Extension icon.
2. Content Script activates, extracts the DOM into clean text, and sends a port message to the Background Worker.
3. Background Worker hits `cache`. If nonexistent, pings Gemini REST API (`alt=sse`).
4. Background Worker streams chunks back to the Content Script.
5. Content Script uses a lightweight custom renderer to stream Markdown out as HTML inside the Shadow DOM.

---

## 🚀 Installation & Setup

You can load this extension directly into Chrome via Developer Mode.

### Prerequisites
Make sure you have Node.js installed to build the Readability dependency (if not already bundled).

### 1. Build the Dependencies

```bash
# Install dependencies
npm install

# Bundle @mozilla/readability for the browser
npx esbuild scripts/bundle-readability.js --bundle --format=iife --outfile=libs/Readability.js
```

*(Note: If the `libs/Readability.js` file is already in your directory, you can skip this step).*

### 2. Add to Chrome

1. Open Chrome and navigate to `chrome://extensions/`.
2. Toggle **"Developer mode"** in the top right corner.
3. Click **"Load unpacked"** in the top left corner.
4. Select the `fast-reader` root folder.
5. Fast Reader will now appear in your browser's extension toolbar. (Pin it for easy access!)

### 3. Configure Google AI Studio (API Key)

1. Get a free API Key from [Google AI Studio](https://aistudio.google.com/app/apikey).
2. Right-click the Fast Reader extension icon and select **"Options"** (or click the extension icon on a page and follow the prompt).
3. Paste your API key, test the connection, and save.
4. Go to any blog post, news article, or heavy text site and click the extension icon to begin summarizing!

---

## 🔒 Privacy & Permissions

This extension operates entirely locally within your browser and Google's direct APIs. 
- **`activeTab`**: Used strictly to read the active web page when the user explicitly clicks the extension icon.
- **`storage`**: Used to save the API key (`sync` storage) and cache summaries (`local` storage).
- **`scripting`**: Used as a fallback payload injector for older tabs.
- **No intermediary servers.** Your data is never collected or sent to a third-party analytical server. The code only communicates directly with `generativelanguage.googleapis.com`.

---

## 🛠 Contributing
Pull requests are welcome! If you're planning to make major changes, please open an issue first to discuss the feature. 

### Developing UI
All UI CSS is written as vanilla CSS inside the `content.js` script (as it needs to be injected into the Shadow DOM). You can edit `getStyles()` inside the file to theme or re-align the app structure.
