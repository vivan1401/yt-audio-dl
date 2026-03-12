## YT Audio Downloader – Chrome Extension - Vibe code with Cursor

Download YouTube audio as MP3/WAV with optional pitch transpose.  
This project has **two parts**:

- A **Chrome extension** (popup + background + offscreen audio worker).
- A local **Node.js backend** that uses `yt-dlp` to talk to YouTube and stream the best audio.

---

## 1. Requirements

- **Chrome** (or Chromium–based browser) that supports Manifest V3.
- **Node.js** 18+ (recommended).
- **yt-dlp** installed and available on your PATH:

```bash
brew install yt-dlp          # macOS (Homebrew)
# or
pip install yt-dlp           # Python / pip
```

---

## 2. Backend setup (Node + yt-dlp + ffmpeg)

From the project root:

```bash
cd backend
npm install
npm start
```

You should see:

```text
yt-audio backend listening on http://127.0.0.1:3000
```

The backend exposes:

- `GET /api/info?url=<youtube_watch_url>` – returns metadata + a backend `audioUrl`.
- `GET /api/audio/:videoId?format=mp3|wav&pitch=<semitones>` – streams audio for that video,
  using `yt-dlp` + `ffmpeg` to apply pitch and encode to MP3/WAV.

Logs (info/debug/error) are printed in this terminal.

> **Note**: The Chrome extension expects the backend at `http://127.0.0.1:3000`.  
> If you change the port or host, also update `BACKEND_BASE` in `background/service_worker.js`.

---

## 3. Load the Chrome extension

1. Run the backend (`npm start` in `backend/`) **first**.
2. Open `chrome://extensions` in your browser.
3. Enable **Developer mode** (top‑right toggle).
4. Click **“Load unpacked”** and select this project folder (`yt-audio-dl`).
5. The extension should appear with the title **“YT Audio Downloader”**.

Whenever you change extension code (JS/HTML/CSS), click **Reload** on this extension in `chrome://extensions`.

---

## 4. Using the extension

1. Open a YouTube video page (URL like `https://www.youtube.com/watch?v=...`).
2. Click the **YT Audio Downloader** extension icon.
3. The popup will:
   - Ask the backend for video info (`/api/info`).
   - Show title, duration, thumbnail, format toggle (MP3/WAV), and pitch slider.
4. Choose format and pitch, then click **Download**:
   - The background script passes the backend `audioUrl` + query params
     (`format`, `pitch`) to the offscreen worker.
   - `offscreen/offscreen.js` fetches the **already processed** audio from the backend
     and converts it to a data URL.
   - Chrome saves the file via the Downloads API.

---

## 5. Where audio processing happens

- **Backend (`backend/server.js`)**:
  - `yt-dlp` streams best audio for the video.
  - `ffmpeg` applies pitch shift (using `asetrate/aresample/atempo`) to roughly
    preserve duration.
  - `ffmpeg` encodes to MP3 or WAV and streams the result back to the extension.

- **Offscreen page (`offscreen/offscreen.js`)**:
  - Fetches the processed audio from the backend.
  - Converts the returned Blob into a data URL (via `FileReader`).
  - Sends the data URL back to the service worker for download.

---

## 6. Troubleshooting

- **Popup shows “Backend error: 500”**
  - Check the backend terminal logs for detailed error messages.
  - Confirm `yt-dlp` is installed and on PATH (`yt-dlp --version`).

- **Nothing happens when clicking Download**
  - Ensure the backend is running on `http://127.0.0.1:3000`.
  - Reload the extension in `chrome://extensions`.

