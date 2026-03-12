// popup.js – YT Audio Downloader Popup UI Logic

'use strict';

// ─── Note names for pitch display ─────────────────────────────────────────────
const NOTE_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
function semitonesToLabel(st) {
  if (st === 0) return 'Original pitch';
  const sign = st > 0 ? '▲ Up' : '▼ Down';
  return `${sign} ${Math.abs(st)} semitone${Math.abs(st) > 1 ? 's' : ''}`;
}

// ─── State ────────────────────────────────────────────────────────────────────
let videoInfo   = null;
let streamUrl   = null;
let format      = 'mp3';
let semitones   = 0;

// ─── DOM refs ─────────────────────────────────────────────────────────────────
const views = {
  loading: document.getElementById('loading-view'),
  notYt:   document.getElementById('not-yt-view'),
  error:   document.getElementById('error-view'),
  main:    document.getElementById('main-view'),
};

const $ = id => document.getElementById(id);

const elTitle      = $('video-title');
const elDuration   = $('video-duration');
const elThumb      = $('thumbnail');
const elPitch      = $('pitch-slider');
const elBadge      = $('pitch-badge');
const elNotes      = $('pitch-notes');
const elBtnDl      = $('btn-download');
const elBtnLabel   = $('btn-download-label');
const elBtnRetry   = $('btn-retry');
const elErrorMsg   = $('error-msg');
const elProgress   = $('progress-wrap');
const elProgressFill  = $('progress-fill');
const elProgressLabel = $('progress-label');
const elToast      = $('toast');
const formatBtns   = document.querySelectorAll('.toggle-btn');

// ─── View switching ───────────────────────────────────────────────────────────
function showView(name) {
  Object.values(views).forEach(v => v.classList.add('hidden'));
  views[name].classList.remove('hidden');
}

// ─── Format toggle ────────────────────────────────────────────────────────────
formatBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    format = btn.dataset.value;
    formatBtns.forEach(b => b.classList.toggle('active', b === btn));
  });
});

// ─── Pitch slider ─────────────────────────────────────────────────────────────
elPitch.addEventListener('input', () => {
  semitones = parseInt(elPitch.value, 10);
  elBadge.textContent = semitones === 0
    ? '0 st'
    : `${semitones > 0 ? '+' : ''}${semitones} st`;
  elBadge.classList.toggle('zero', semitones === 0);
  elNotes.textContent = semitonesToLabel(semitones);

  // Colour the slider track
  const pct = ((semitones + 12) / 24) * 100;
  elPitch.style.background = `linear-gradient(to right, #ff0000 ${pct}%, #242424 ${pct}%)`;
});
// Initialise
elPitch.dispatchEvent(new Event('input'));

// ─── Duration formatting ──────────────────────────────────────────────────────
function fmtDuration(sec) {
  if (!sec) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`
    : `${m}:${String(s).padStart(2,'0')}`;
}

// ─── Toast helper ─────────────────────────────────────────────────────────────
let toastTimer;
function showToast(msg, type = 'success') {
  clearTimeout(toastTimer);
  elToast.className = `toast ${type} show`;
  elToast.textContent = msg;
  toastTimer = setTimeout(() => elToast.classList.remove('show'), 3500);
}

// ─── Load video info ──────────────────────────────────────────────────────────
async function loadVideoInfo() {
  showView('loading');
  try {
    const response = await chrome.runtime.sendMessage({ action: 'GET_VIDEO_INFO' });

    if (!response?.success) {
      // Check if it's just a "not on YouTube" error
      if (response?.error?.toLowerCase().includes('navigate') ||
          response?.error?.toLowerCase().includes('not a youtube')) {
        showView('notYt');
        return;
      }
      throw new Error(response?.error ?? 'Unknown error');
    }

    videoInfo = response;
    streamUrl = response.streamUrl;

    // Populate UI
    elTitle.textContent    = response.title || 'Unknown title';
    elDuration.textContent = fmtDuration(response.duration);

    if (response.thumbnail) {
      elThumb.src = response.thumbnail;
      elThumb.onerror = () => { elThumb.style.display = 'none'; };
    } else {
      elThumb.style.display = 'none';
    }

    showView('main');
  } catch (err) {
    elErrorMsg.textContent = err.message || 'Failed to load video info.';
    showView('error');
  }
}

// ─── Download ─────────────────────────────────────────────────────────────────
elBtnDl.addEventListener('click', async () => {
  if (!streamUrl) return;

  // UI: disable + show progress
  elBtnDl.disabled = true;
  elBtnLabel.textContent = 'Processing…';
  elProgress.classList.remove('hidden');
  if (elProgressFill) elProgressFill.style.width = '0%';
  if (elProgressLabel) elProgressLabel.textContent = 'Starting…';

  try {
    const response = await chrome.runtime.sendMessage({
      action: 'DOWNLOAD',
      streamUrl,
      title:    videoInfo?.title ?? 'audio',
      format,
      semitones
    });

    if (!response?.success) throw new Error(response?.error ?? 'Download failed');

    showToast(`✔ Saved as ${format.toUpperCase()} — check your Downloads folder`, 'success');
  } catch (err) {
    showToast(`✘ ${err.message}`, 'error');
  } finally {
    elBtnDl.disabled = false;
    elBtnLabel.textContent = 'Download';
    elProgress.classList.add('hidden');
  }
});

// ─── Processing status updates from offscreen document ─────────────────────────
chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.action !== 'PROCESS_STATUS') return;

  let pct = 0;
  let label = 'Processing…';
  switch (message.stage) {
    case 'fetch':
      pct = 10;
      label = 'Fetching audio…';
      break;
    case 'decode':
      pct = 35;
      label = 'Decoding audio…';
      break;
    case 'pitch':
      pct = 70;
      label = 'Applying pitch shift…';
      break;
    case 'encode':
      pct = 90;
      label = 'Encoding output…';
      break;
    default:
      break;
  }

  if (!elProgress.classList.contains('hidden')) {
    if (elProgressFill) elProgressFill.style.width = `${pct}%`;
    if (elProgressLabel) elProgressLabel.textContent = label;
  }
});

// ─── Retry ────────────────────────────────────────────────────────────────────
elBtnRetry.addEventListener('click', loadVideoInfo);

// ─── Init ─────────────────────────────────────────────────────────────────────
loadVideoInfo();
