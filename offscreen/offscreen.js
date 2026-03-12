// offscreen.js – Audio fetch, pitch-shift (phase vocoder), and encoding

'use strict';

// ─── Phase Vocoder Pitch Shifter ──────────────────────────────────────────────

class PitchShifter {
  constructor({ frameSize = 2048, hopDivisor = 4 } = {}) {
    this.frameSize   = frameSize;
    this.hopSize     = Math.floor(frameSize / hopDivisor);
    this._hannWindow = this._buildHann(frameSize);
  }

  _buildHann(N) {
    const w = new Float32Array(N);
    for (let i = 0; i < N; i++) w[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / N));
    return w;
  }

  /** Shift a mono Float32Array by `semitones` using simple resampling. */
  shiftMono(samples, semitones) {
    if (semitones === 0) return samples;

    const pitchFactor = 2 ** (semitones / 12); // >1 → pitch up (shorter), <1 → pitch down (longer)
    const inLen  = samples.length;
    const outLen = Math.max(1, Math.floor(inLen / pitchFactor));
    const out    = new Float32Array(outLen);

    for (let i = 0; i < outLen; i++) {
      const t   = i * pitchFactor;
      const i0  = Math.floor(t);
      const i1  = Math.min(inLen - 1, i0 + 1);
      const frac = t - i0;
      const s0   = samples[i0] ?? 0;
      const s1   = samples[i1] ?? 0;
      out[i] = s0 + (s1 - s0) * frac; // linear interpolation
    }

    return out;
  }

  /** Cooley-Tukey in-place FFT. inverse=true → IFFT (unnormalised → we normalise after) */
  _fft(re, im, inverse) {
    const N = re.length;
    // Bit-reversal permutation
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    // Butterfly
    for (let len = 2; len <= N; len <<= 1) {
      const ang = (inverse ? 2 : -2) * Math.PI / len;
      const wRe = Math.cos(ang), wIm = Math.sin(ang);
      for (let i = 0; i < N; i += len) {
        let curRe = 1, curIm = 0;
        for (let j = 0; j < len / 2; j++) {
          const uRe = re[i + j], uIm = im[i + j];
          const vRe = re[i+j+len/2]*curRe - im[i+j+len/2]*curIm;
          const vIm = re[i+j+len/2]*curIm + im[i+j+len/2]*curRe;
          re[i + j]         = uRe + vRe;
          im[i + j]         = uIm + vIm;
          re[i+j+len/2]     = uRe - vRe;
          im[i+j+len/2]     = uIm - vIm;
          const nRe = curRe*wRe - curIm*wIm;
          curIm     = curRe*wIm + curIm*wRe;
          curRe     = nRe;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
    }
  }
}

// ─── WAV Encoder ─────────────────────────────────────────────────────────────

function encodeWAV(audioBuffer) {
  const numCh  = audioBuffer.numberOfChannels;
  const sr     = audioBuffer.sampleRate;
  const len    = audioBuffer.length;
  const bps    = 16;
  const block  = numCh * (bps / 8);
  const data   = new ArrayBuffer(44 + len * block);
  const view   = new DataView(data);

  const w = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); view.setUint32(4, data.byteLength - 8, true);
  w(8, 'WAVE'); w(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1,  true); // PCM
  view.setUint16(22, numCh, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * block, true);
  view.setUint16(32, block, true);
  view.setUint16(34, bps, true);
  w(36, 'data'); view.setUint32(40, len * block, true);

  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, audioBuffer.getChannelData(c)[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      off += 2;
    }
  }
  return data;
}

// ─── MP3 Encoder (lamejs) ─────────────────────────────────────────────────────

function encodeMP3(audioBuffer) {
  const numCh = audioBuffer.numberOfChannels;
  const sr    = audioBuffer.sampleRate;
  const enc   = new lamejs.Mp3Encoder(numCh > 1 ? 2 : 1, sr, 192);
  const blk   = 1152;

  const L = audioBuffer.getChannelData(0);
  const R = numCh > 1 ? audioBuffer.getChannelData(1) : L;

  const toI16 = (f) => {
    const out = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return out;
  };

  const chunks = [];
  for (let i = 0; i < L.length; i += blk) {
    const lChunk = toI16(L.slice(i, i + blk));
    const rChunk = toI16(R.slice(i, i + blk));
    const mp3buf = (numCh > 1)
      ? enc.encodeBuffer(lChunk, rChunk)
      : enc.encodeBuffer(lChunk);
    if (mp3buf.length > 0) chunks.push(mp3buf);
  }
  const final = enc.flush();
  if (final.length > 0) chunks.push(final);

  const total  = chunks.reduce((s, c) => s + c.length, 0);
  const result = new Uint8Array(total);
  let   offset = 0;
  for (const c of chunks) { result.set(c, offset); offset += c.length; }
  return result.buffer;
}

// ─── Main processing pipeline ─────────────────────────────────────────────────

// All heavy work (pitch shift + encoding) is done on the backend via ffmpeg/rubberband.
// Here we just fetch the processed audio and convert it to a data URL.

async function processAudio({ streamUrl }) {
  chrome.runtime.sendMessage({ action: 'PROCESS_STATUS', stage: 'fetch' });
  const response = await fetch(streamUrl);
  if (!response.ok) throw new Error(`Failed to fetch audio stream: ${response.status}`);
  const blob = await response.blob();

  chrome.runtime.sendMessage({ action: 'PROCESS_STATUS', stage: 'encode' });
  const reader = new FileReader();

  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// ─── Message listener ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message) => {
  if (message.action !== 'PROCESS_AUDIO') return;

  processAudio(message)
    .then(dataUrl => chrome.runtime.sendMessage({ action: 'PROCESS_DONE', dataUrl }))
    .catch(err   => chrome.runtime.sendMessage({ action: 'PROCESS_ERROR', error: err.message }));
});
