## YT Audio Downloader — Code Guide

This document explains every file, how the Chrome extension and Node.js backend communicate, and how the current architecture avoids YouTube’s stream/cipher issues.

---

## 📁 Project Structure

```text
yt-audio-dl/
├── manifest.json               ← Chrome extension manifest (MV3)
├── icons/                      ← Extension icons
├── popup/
│   ├── popup.html              ← Popup UI (when you click the extension icon)
│   ├── popup.css               ← Styling for the popup
│   └── popup.js                ← Popup logic (video info, slider, download button)
├── background/
│   └── service_worker.js       ← MV3 service worker (extension “brain”)
├── content/
│   └── content_script.js       ← Injected into YouTube pages (currently minimal)
├── offscreen/
│   ├── offscreen.html          ← Hidden offscreen document
│   └── offscreen.js            ← Turns backend audio stream into a data URL
├── backend/
│   ├── package.json            ← Node backend dependencies (express, cors)
│   └── server.js               ← Node + yt-dlp + ffmpeg pitch-shift/encode server
└── lib/                        ← (currently empty, reserved for future libs)
```

---

## 🗺️ High-Level Data Flow

```text
YouTube tab open (https://www.youtube.com/watch?v=...)
        │
        ▼
User opens popup
        │
        ▼
popup.js ── "GET_VIDEO_INFO" ─────────► service_worker.js
                                        │
                                        │ calls Node backend:
                                        │   GET /api/info?url=<tab.url>
                                        ▼
                               backend/server.js (yt-dlp)
                                • runs yt-dlp -J to get metadata
                                • returns JSON { videoId, title, duration, thumbnail, audioUrl }
                                        │
                                        ▼
popup.js displays title, duration, thumbnail,
and stores backend audioUrl (e.g. /api/audio/<videoId>)

User clicks "Download"
        │
        ▼
popup.js ── "DOWNLOAD" ───────────────► service_worker.js
             { streamUrl, format, semitones }
                                        │
                                        │ build URL:
                                        │   streamUrl?format=mp3|wav&pitch=<semitones>
                                        │
                                        │ ensure offscreen document exists
                                        │
                                        └─► offscreen.js: "PROCESS_AUDIO"
                                              { streamUrl: urlWithParams }
                                              │
                                              ▼
                                   offscreen.js
                                    • fetches processed audio from backend
                                    • converts Blob → data URL
                                    • sends "PROCESS_DONE" with dataUrl
                                        │
                                        ▼
                               service_worker.js
                                • calls chrome.downloads.download({ url: dataUrl })
                                • file saved in Downloads
```

All YouTube‑specific logic and cipher handling is delegated to **yt-dlp + ffmpeg** in the backend. The extension only ever talks to `http://127.0.0.1:3000`.

---

## 📄 File-by-File Explanation

---

### `manifest.json` — Extension Config

Defines an MV3 extension with:

- **Permissions**:
  - `downloads` – to call `chrome.downloads.download`.
  - `activeTab` – to inspect the current tab (URL).
  - `scripting` – to inject scripts if needed.
  - `offscreen` – to create a hidden offscreen document.
- **Host permissions**:
  - `*://*.youtube.com/*`, `*://*.googlevideo.com/*` – legacy; current design uses backend instead of direct googlevideo fetches.
- **Background**: `background/service_worker.js`.
- **Action**: `popup/popup.html`.
- **Content script**: `content/content_script.js` on `*://*.youtube.com/watch*`.

---

### `content/content_script.js` — Minimal Page Script

Currently only answers a ping:

```js
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'PING') {
    sendResponse({ pong: true, url: window.location.href });
  }
});
```

This is kept for possible future use (e.g. verifying injection), but **all YouTube data extraction now happens via the backend**, not in-page.

---

### `background/service_worker.js` — Extension Brain

Key responsibilities:

- Knows the backend base URL:

```js
const OFFSCREEN_URL = chrome.runtime.getURL('offscreen/offscreen.html');
const BACKEND_BASE  = 'http://127.0.0.1:3000';
```

- Manages the offscreen document (created on first download).
- Bridges popup ↔ backend:
  - `GET_VIDEO_INFO` → GET `/api/info`.
  - `DOWNLOAD` → sends `PROCESS_AUDIO` request to offscreen worker with a backend audio URL.

#### `getVideoInfo(tabId)`

1. Verifies the tab is a YouTube watch page.
2. Calls the backend:

```js
const resp = await fetch(
  `${BACKEND_BASE}/api/info?url=${encodeURIComponent(tab.url)}`
);
const data = await resp.json();
```

3. Returns an object to the popup:

```js
{
  success: true,
  videoId:   data.videoId,
  title:     data.title,
  duration:  data.duration,
  thumbnail: data.thumbnail,
  streamUrl: `${BACKEND_BASE}${data.audioUrl}`, // e.g. /api/audio/<videoId>
}
```

#### Handling `GET_VIDEO_INFO`

Listens for messages from `popup.js`:

```js
if (message.action === 'GET_VIDEO_INFO') {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const info = await getVideoInfo(tab.id);
  sendResponse(info);
  return true;
}
```

#### Handling `DOWNLOAD`

1. Ensures the offscreen document exists.
2. Builds a backend URL that includes the user’s **format** and **pitch**:

```js
const urlWithParams =
  `${streamUrl}?format=${encodeURIComponent(format)}&pitch=${encodeURIComponent(semitones)}`;
```

3. Sends a `PROCESS_AUDIO` message to the offscreen page and waits for either:

- `PROCESS_DONE` (success, with `dataUrl`), or
- `PROCESS_ERROR` (failure).

```js
const result = await new Promise(...);
await chrome.downloads.download({
  url: result.dataUrl,
  filename: `${safeTitle}.${format}`,
  saveAs: false,
});
```

Chrome automatically handles filename collisions by appending ` (1)`, ` (2)`, etc.

---

### `offscreen/offscreen.js` — Lightweight Data URL Converter

Earlier versions did WebAudio decoding, phase vocoder pitch shift, and JS-side MP3/WAV encoding.  
Now all heavy DSP and encoding moved to the backend, so this script is simple:

- **Receives** `{ streamUrl }` from the service worker, where `streamUrl` is already:
  - Pointing to the Node backend,
  - Parameterised with `format` and `pitch`.
- **Fetches** the processed binary audio from the backend:

```js
chrome.runtime.sendMessage({ action: 'PROCESS_STATUS', stage: 'fetch' });
const response = await fetch(streamUrl);
if (!response.ok) throw new Error(`Failed to fetch audio stream: ${response.status}`);
const blob = await response.blob();
```

- **Converts** that Blob to a data URL:

```js
chrome.runtime.sendMessage({ action: 'PROCESS_STATUS', stage: 'encode' });
const reader = new FileReader();
return new Promise((resolve, reject) => {
  reader.onload  = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});
```

- **Sends back** `PROCESS_DONE` or `PROCESS_ERROR` so the background script can finish the download or show an error.

It also emits coarse progress events (`PROCESS_STATUS`) so the popup can update the progress bar label.

---

### `backend/server.js` — Node + yt-dlp + ffmpeg Pitch Engine

Runs a small Express server on `http://127.0.0.1:3000` with two endpoints:

#### `GET /api/info?url=<youtube_url>`

- Uses `yt-dlp -J` (JSON) to probe the URL without downloading media:

```js
const ytdlp = spawn('yt-dlp', ['-J', '--no-playlist', url]);
```

- Parses the JSON and extracts:
  - `id` (videoId),
  - `title`,
  - `duration`,
  - `thumbnail` URL.

- Responds with:

```js
{
  success: true,
  videoId,
  title,
  duration,
  thumbnail,
  audioUrl: `/api/audio/${videoId}`,
}
```

`audioUrl` is a backend-relative path used later for the actual audio.

#### `GET /api/audio/:videoId?format=mp3|wav&pitch=<semitones>`

- Spawns `yt-dlp` to stream the **best audio** to stdout:

```js
const ytdlp = spawn(
  'yt-dlp',
  ['-f', 'bestaudio', '--no-playlist', '-o', '-', url]
);
```

- Pipes that to `ffmpeg`, which:
  - Optionally **applies pitch shift** while roughly preserving duration.
  - Encodes to **WAV** or **MP3**.

Pitch filter logic:

```js
const ratio   = Math.pow(2, semitones / 12); // pitch factor
const inv     = 1 / ratio;
const inRate  = 48000;
const newRate = Math.round(inRate * ratio);

// asetrate changes effective playback rate (pitch+tempo),
// aresample normalises back to inRate,
// atempo compensates tempo to keep duration similar.
ffArgs.push(
  '-af',
  `asetrate=${newRate},aresample=${inRate},atempo=${inv}`
);
```

Encoding:

- For WAV:

```js
ffArgs.push('-acodec', 'pcm_s16le', '-f', 'wav', 'pipe:1');
res.setHeader('Content-Type', 'audio/wav');
```

- For MP3:

```js
ffArgs.push('-acodec', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1');
res.setHeader('Content-Type', 'audio/mpeg');
```

The backend streams the resulting audio to the client; offscreen.js just wraps it into a data URL.

Extensive logging (`[info]`, `[debug]`, `[error]`) helps debug failures in `yt-dlp` or `ffmpeg`.

---

### `popup/popup.html` — Popup Shell

Defines four views (loading, not-YouTube, error, main) and the main UI:

- Video card (thumbnail, title, duration).
- Format toggle (`MP3` / `WAV`).
- Pitch slider (`-12` to `+12` semitones) with badge and text.
- Download button.
- Progress bar container with:
  - `#progress-fill`
  - `#progress-label`
- Toast element for inline success/error messages.

Only one `.view` is visible at a time; the rest have `.hidden`.

---

### `popup/popup.js` — Popup Logic & Progress UI

Key behaviours:

- **On load**:
  - Shows loading view.
  - Sends `GET_VIDEO_INFO` to the background.
  - On success, populates title, duration, thumbnail, and shows main view.

- **Format toggle**:

```js
formatBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    format = btn.dataset.value; // 'mp3' or 'wav'
    formatBtns.forEach(b => b.classList.toggle('active', b === btn));
  });
});
```

- **Pitch slider**:
  - Updates numeric badge (e.g. `+4 st`).
  - Updates description text (e.g. “▲ Up 4 semitones”).
  - Colours the slider track based on position.

- **Download button**:
  - Disables itself and shows the progress bar.
  - Sends `DOWNLOAD` to background with `streamUrl`, `format`, `semitones`.
  - On success → toast “Saved as MP3/WAV”.
  - On error → toast with error message.

- **Progress updates**:
  - Listens for `PROCESS_STATUS` from offscreen worker and updates:
    - `#progress-fill` width (approximate %),
    - `#progress-label` text (`Fetching audio…`, `Encoding output…`, etc.).

---

### `popup/popup.css` — Styling

Defines a dark, YouTube-like UI:

- Uses CSS variables for colours.
- Provides:
  - Spinner animation.
  - Slider styling.
  - Download button hover/active states.
  - Progress bar track/fill.
  - Toast animations.

---

### `lib/lamejs/lame.min.js` — Legacy MP3 Encoder

Previously used for client-side MP3 encoding inside `offscreen.js`.  
Now kept only for reference; all encoding is done by `ffmpeg` in the backend, which is much more performant and robust.

---

## 🔑 Key Concepts Summary

| Concept | Where | Why |
| --- | --- | --- |
| Node backend (`server.js`) | backend/ | Offload YouTube access, cipher handling, pitch shift, and encoding from the extension |
| `yt-dlp` | backend/server.js | Robustly extract YouTube metadata and bestaudio without re-implementing YouTube internals |
| `ffmpeg` filters | backend/server.js | Apply pitch shift and encode to MP3/WAV efficiently |
| Offscreen document | offscreen/\* | MV3 service workers can’t use DOM / FileReader; offscreen page converts Blob → data URL |
| `chrome.runtime.sendMessage` | popup ↔ background ↔ offscreen | Simple message bus for MV3 architectures |
| `chrome.downloads.download` | service_worker.js | Saves final data URL to the user’s Downloads folder |
| Progress + toasts | popup.js | Give user feedback on long-running operations (fetch, pitch, encode) without freezing the UI |

