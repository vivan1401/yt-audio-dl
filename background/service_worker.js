// Background Service Worker – YT Audio Downloader

const OFFSCREEN_URL = chrome.runtime.getURL('offscreen/offscreen.html');
const BACKEND_BASE  = 'http://127.0.0.1:3000';

// ── Offscreen document management ─────────────────────────────────────────────

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [OFFSCREEN_URL]
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Fetch, pitch-shift, and encode audio from YouTube stream'
  });
}

// ── Extract video info AND stream URL from inside the YouTube tab ──────────────
//
//  WHY this approach:
//  Calling YouTube's internal API (/youtubei/v1/player) from the extension's
//  service worker always results in a 403 because the request carries
//  Origin: chrome-extension://<id>  — YouTube blocks non-youtube.com origins.
//
//  By running the fetch() *inside* the YouTube tab (MAIN world), the request
//  Origin becomes https://www.youtube.com, cookies are included automatically,
//  and we use the page's own INNERTUBE_CONTEXT — exactly what YouTube's player
//  sends. No fake client identity, no 403.

// ── Extract video info via local backend (yt-dlp) ──────────────────────────────

async function getVideoInfo(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || !tab.url.includes('youtube.com/watch')) {
      return { success: false, error: 'Please navigate to a YouTube video page.' };
    }

    const resp = await fetch(`${BACKEND_BASE}/api/info?url=${encodeURIComponent(tab.url)}`);
    if (!resp.ok) {
      return { success: false, error: `Backend error: ${resp.status}` };
    }
    const data = await resp.json();
    if (!data.success) {
      return { success: false, error: data.error || 'Backend failed.' };
    }

    return {
      success: true,
      videoId:   data.videoId,
      title:     data.title,
      duration:  data.duration,
      thumbnail: data.thumbnail,
      streamUrl: `${BACKEND_BASE}${data.audioUrl}`, // backend audio endpoint
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ── Message handler ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

  if (message.action === 'GET_VIDEO_INFO') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) return sendResponse({ success: false, error: 'No active tab found.' });
        const info = await getVideoInfo(tab.id);
        sendResponse(info);
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (message.action === 'DOWNLOAD') {
    (async () => {
      const { streamUrl, title, format, semitones } = message;
      try {
        await ensureOffscreenDocument();
  
        const result = await new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('Processing timed out (5 min).')),
            300_000
          );
          function listener(msg) {
            if (msg.action === 'PROCESS_DONE' || msg.action === 'PROCESS_ERROR') {
              clearTimeout(timeout);
              chrome.runtime.onMessage.removeListener(listener);
              if (msg.action === 'PROCESS_DONE') resolve(msg);
              else reject(new Error(msg.error));
            }
          }
          chrome.runtime.onMessage.addListener(listener);
          const urlWithParams = `${streamUrl}?format=${encodeURIComponent(format)}&pitch=${encodeURIComponent(semitones)}`;
          chrome.runtime.sendMessage({ action: 'PROCESS_AUDIO', streamUrl: urlWithParams });
        });
  
        const safeTitle = (title ?? 'audio')
          .replace(/[\/\\:*?"<>|]/g, '_')
          .substring(0, 120);
        await chrome.downloads.download({
          url: result.dataUrl,
          filename: `${safeTitle}.${format}`,
          saveAs: false,
        });
        sendResponse({ success: true });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }
});
