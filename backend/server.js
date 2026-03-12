const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

// Utility: run yt-dlp and collect JSON metadata
function fetchInfo(url) {
  return new Promise((resolve, reject) => {
    console.log(`[info] [fetchInfo] Starting yt-dlp metadata fetch`, { url });

    const ytdlp = spawn('yt-dlp', ['-J', '--no-playlist', url]);

    let out = '';
    let err = '';

    ytdlp.stdout.on('data', (d) => {
      out += d.toString();
    });

    ytdlp.stderr.on('data', (d) => {
      const chunk = d.toString();
      err += chunk;
      console.log(`[debug] [fetchInfo][yt-dlp stderr] ${chunk.trim()}`);
    });

    ytdlp.on('error', (e) => {
      console.error('[error] [fetchInfo] Failed to spawn yt-dlp', e);
      reject(e);
    });

    ytdlp.on('close', (code) => {
      if (code !== 0) {
        console.error('[error] [fetchInfo] yt-dlp exited with code', code, 'stderr:', err.trim());
        return reject(new Error(err || `yt-dlp exited with code ${code}`));
      }
      try {
        const json = JSON.parse(out);
        console.log('[info] [fetchInfo] Metadata fetch complete', {
          videoId: json.id,
          title: json.title,
          duration: json.duration,
        });
        resolve(json);
      } catch (e) {
        console.error('[error] [fetchInfo] Failed to parse yt-dlp JSON', e);
        reject(e);
      }
    });
  });
}

// GET /api/info?url=<youtube_url>
app.get('/api/info', async (req, res) => {
  const { url } = req.query;
  console.log('[info] [/api/info] Incoming request', { url });

  if (!url) {
    console.warn('[warn] [/api/info] Missing url parameter');
    return res.status(400).json({ success: false, error: 'Missing url parameter.' });
  }

  try {
    const info = await fetchInfo(url);
    const videoId = info.id;
    const title = info.title;
    const duration = info.duration || 0;
    const thumb =
      info.thumbnail ||
      (Array.isArray(info.thumbnails) && info.thumbnails.length
        ? info.thumbnails[info.thumbnails.length - 1].url
        : null);

    console.log('[info] [/api/info] Responding with metadata', {
      videoId,
      title,
      duration,
    });

    res.json({
      success: true,
      videoId,
      title,
      duration,
      thumbnail: thumb,
      audioUrl: `/api/audio/${videoId}`,
    });
  } catch (e) {
    console.error('[error] [/api/info] Failed to fetch info', e);
    res.status(500).json({ success: false, error: e.message });
  }
});

// GET /api/audio/:videoId  → stream processed audio via yt-dlp + ffmpeg
// Query params:
//   format=mp3|wav (default: mp3)
//   pitch=<semitones> (float, default: 0)
app.get('/api/audio/:videoId', (req, res) => {
  const { videoId } = req.params;
  const format = (req.query.format === 'wav') ? 'wav' : 'mp3';
  const semitones = parseFloat(req.query.pitch ?? '0') || 0;

  console.log('[info] [/api/audio] Incoming request', { videoId, format, semitones });

  if (!videoId) {
    console.warn('[warn] [/api/audio] Missing videoId parameter');
    return res.status(400).send('Missing videoId');
  }

  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  console.log('[info] [/api/audio] Spawning yt-dlp for audio stream', { url });

  // Spawn yt-dlp to stream bestaudio to stdout
  const ytdlp = spawn('yt-dlp', ['-f', 'bestaudio', '--no-playlist', '-o', '-', url]);

  // Build ffmpeg command to apply pitch shift (if any) and encode to desired format
  const ffArgs = ['-i', 'pipe:0', '-vn'];

  if (semitones !== 0) {
    // Use pure-ffmpeg filters: change pitch while roughly preserving duration.
    // ratio > 1 → pitch up, < 1 → pitch down.
    const ratio   = Math.pow(2, semitones / 12);
    const inv     = 1 / ratio;
    const inRate  = 48000;                // yt audio is typically 48000 Hz
    const newRate = Math.round(inRate * ratio);
    // 1) asetrate sets a new effective sample rate (changes pitch & tempo)
    // 2) aresample normalises back to 48000 Hz
    // 3) atempo compensates tempo to keep duration similar
    ffArgs.push(
      '-af',
      `asetrate=${newRate},aresample=${inRate},atempo=${inv}`
    );
  }

  if (format === 'wav') {
    ffArgs.push('-acodec', 'pcm_s16le', '-f', 'wav', 'pipe:1');
  } else {
    ffArgs.push('-acodec', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1');
  }

  console.log('[info] [/api/audio] Spawning ffmpeg', { args: ffArgs.join(' ') });

  const ffmpeg = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'pipe', 'pipe'] });

  let started = false;
  let err = '';

  // Pipe yt-dlp output into ffmpeg input
  ytdlp.stdout.pipe(ffmpeg.stdin);

  ytdlp.stderr.on('data', (d) => {
    const chunk = d.toString();
    err += chunk;
    console.log(`[debug] [/api/audio][yt-dlp stderr] ${chunk.trim()}`);
  });

  ytdlp.on('error', (e) => {
    console.error('[error] [/api/audio] Failed to spawn yt-dlp', e);
    ffmpeg.kill('SIGKILL');
    if (!res.headersSent) {
      res.status(500).send(e.message);
    } else {
      res.end();
    }
  });

  ytdlp.on('close', (code) => {
    if (code !== 0) {
      console.error('[error] [/api/audio] yt-dlp exited with code', code, 'stderr:', err.trim());
      // Let ffmpeg drain/exit; response will likely already be ended on ffmpeg side
    } else {
      console.log('[info] [/api/audio] yt-dlp finished successfully');
    }
  });

  ffmpeg.stdout.on('data', (chunk) => {
    if (!started) {
      started = true;
      console.log('[info] [/api/audio] ffmpeg streaming started');
      res.setHeader('Content-Type', format === 'wav' ? 'audio/wav' : 'audio/mpeg');
    }
    res.write(chunk);
  });

  ffmpeg.stderr.on('data', (d) => {
    const chunk = d.toString();
    err += chunk;
    console.log(`[debug] [/api/audio][ffmpeg stderr] ${chunk.trim()}`);
  });

  ffmpeg.on('error', (e) => {
    console.error('[error] [/api/audio] Failed to spawn ffmpeg', e);
    ytdlp.kill('SIGKILL');
    if (!res.headersSent) {
      res.status(500).send(e.message);
    } else {
      res.end();
    }
  });

  ffmpeg.on('close', (code) => {
    if (code !== 0 && !res.headersSent) {
      console.error('[error] [/api/audio] ffmpeg exited with code', code, 'stderr:', err.trim());
      return res.status(500).send(err || `ffmpeg exited with code ${code}`);
    }
    console.log('[info] [/api/audio] Streaming finished', { code });
    res.end();
  });
});

app.listen(PORT, () => {
  console.log(`yt-audio backend listening on http://127.0.0.1:${PORT}`);
});


