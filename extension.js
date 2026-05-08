const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const FFMPEG_BIN = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';

const FFMPEG_CANDIDATES = (() => {
  const home = os.homedir();
  if (IS_WIN) {
    return [
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      path.join(home, 'scoop', 'shims', 'ffmpeg.exe'),
      path.join(home, 'scoop', 'apps', 'ffmpeg', 'current', 'bin', 'ffmpeg.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/opt/homebrew/bin/ffmpeg',
      '/usr/local/bin/ffmpeg',
      '/opt/local/bin/ffmpeg',
      '/usr/bin/ffmpeg',
    ];
  }
  return [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/snap/bin/ffmpeg',
    '/opt/ffmpeg/bin/ffmpeg',
    path.join(home, '.local', 'bin', 'ffmpeg'),
  ];
})();

function isExecutable(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, IS_WIN ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}

// Run a search command, return the first line that's an executable named ffmpeg(.exe).
function pickFfmpegFromCmd(cmd, args, timeoutMs) {
  try {
    const r = spawnSync(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true });
    if (!r.stdout) return null;
    for (const raw of r.stdout.split(/\r?\n/)) {
      const p = raw.trim();
      if (!p) continue;
      if (path.basename(p).toLowerCase() !== FFMPEG_BIN.toLowerCase()) continue;
      if (isExecutable(p)) return p;
    }
  } catch (_) {}
  return null;
}

// Last-resort search using OS-native indexed/recursive tools. Only runs if
// candidates and PATH both miss, then the result is cached for the session.
function osNativeSearch() {
  if (process.platform === 'darwin') {
    // Spotlight — instant when indexed.
    return pickFfmpegFromCmd('mdfind', ['-name', 'ffmpeg'], 3000);
  }
  if (IS_WIN) {
    // `where` re-searches PATH plus a few system locations; still cheap.
    return pickFfmpegFromCmd('where', ['ffmpeg.exe'], 3000);
  }
  // Linux/other: try `locate` (fast if mlocate db exists), then bounded `find`.
  return pickFfmpegFromCmd('locate', ['-b', '\\ffmpeg'], 3000)
      || pickFfmpegFromCmd('find', ['/usr', '/opt', '/snap', '-maxdepth', '5', '-type', 'f', '-name', 'ffmpeg', '-executable'], 5000);
}

let cachedFfmpegPath; // undefined = not searched, string = found, null = searched, missing
function findFfmpeg() {
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;
  for (const p of FFMPEG_CANDIDATES) {
    if (isExecutable(p)) { console.error('[webm-preview] ffmpeg via candidate', p); return cachedFfmpegPath = p; }
  }
  const sep = IS_WIN ? ';' : ':';
  for (const dir of (process.env.PATH || '').split(sep)) {
    if (!dir) continue;
    const full = path.join(dir, FFMPEG_BIN);
    if (isExecutable(full)) { console.error('[webm-preview] ffmpeg via PATH', full); return cachedFfmpegPath = full; }
  }
  const found = osNativeSearch();
  if (found) console.error('[webm-preview] ffmpeg via OS search', found);
  else console.error('[webm-preview] ffmpeg not found after candidates, PATH, OS search');
  return cachedFfmpegPath = found;
}

function ffmpegInstallHint() {
  switch (process.platform) {
    case 'darwin': return 'brew install ffmpeg';
    case 'win32':  return 'winget install Gyan.FFmpeg';
    case 'linux':  return 'apt install ffmpeg (or your distro equivalent)';
    default:       return 'install ffmpeg';
  }
}

function runFfmpeg(ffmpeg, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => code === 0 ? resolve() : reject(new Error('ffmpeg exit ' + code + ': ' + stderr.split('\n').slice(-3).join(' ').trim())));
  });
}

// VS Code's bundled libffmpeg is missing the Matroska/WebM demuxer (only
// Matroska BlockAdditional constants, no demuxer impl). Webms cannot be
// opened by Chromium's media pipeline. MP4/H.264 demuxer + decoder ARE
// present, so we transcode to mp4 once per file.
async function transcodeToMp4(ffmpeg, input, output) {
  const baseArgs = ['-y', '-i', input, '-an', '-movflags', '+faststart'];
  const swArgs = baseArgs.concat(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', output]);
  // Hardware path is macOS-only — VideoToolbox ships with the OS. On Windows
  // (nvenc/qsv/amf) and Linux (vaapi/nvenc) the right encoder varies by GPU
  // and runtime, so we go straight to libx264 — once-per-file is fast enough.
  if (process.platform === 'darwin') {
    const hwArgs = baseArgs.concat(['-c:v', 'h264_videotoolbox', '-b:v', '2M', output]);
    try {
      await runFfmpeg(ffmpeg, hwArgs);
      return;
    } catch (_) {
      try { fs.unlinkSync(output); } catch (_) {}
    }
  }
  await runFfmpeg(ffmpeg, swArgs);
}

const TMP_DIR = path.join(os.tmpdir(), 'webm-preview');
try { fs.mkdirSync(TMP_DIR, { recursive: true }); } catch (_) {}

class VideoEditorProvider {
  async openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  async resolveCustomEditor(document, webviewPanel) {
    const srcPath = document.uri.fsPath;
    const ext = path.extname(srcPath).toLowerCase();
    const ffmpeg = findFfmpeg();
    console.error('[webm-preview] open', JSON.stringify({ srcPath, ext, ffmpeg }));

    let servedPath = srcPath;
    let transcoded = false;
    let servedMime = mimeFor(ext.replace('.', ''));
    let note = '';

    const NEEDS_TRANSCODE = new Set(['.webm', '.mkv', '.ogv']);
    if (ffmpeg && NEEDS_TRANSCODE.has(ext)) {
      try {
        const stat = await fs.promises.stat(srcPath);
        const hash = crypto.createHash('md5')
          .update(srcPath + ':' + stat.size + ':' + stat.mtimeMs)
          .digest('hex').slice(0, 12);
        const base = path.basename(srcPath, ext);
        const out = path.join(TMP_DIR, base + '-' + hash + '.mp4');
        if (!fs.existsSync(out)) {
          console.error('[webm-preview] transcoding', JSON.stringify({ input: srcPath, output: out }));
          const t0 = Date.now();
          await transcodeToMp4(ffmpeg, srcPath, out);
          console.error('[webm-preview] transcode done', JSON.stringify({ output: out, size: fs.statSync(out).size, ms: Date.now() - t0 }));
        } else {
          console.error('[webm-preview] using cached mp4', JSON.stringify({ output: out, size: fs.statSync(out).size }));
        }
        servedPath = out;
        servedMime = 'video/mp4';
        transcoded = true;
      } catch (e) {
        note = 'transcode failed: ' + (e && e.message || e);
        console.error('[webm-preview] transcode error:', note);
      }
    } else if (!ffmpeg && NEEDS_TRANSCODE.has(ext)) {
      note = 'ffmpeg not found — install with `' + ffmpegInstallHint() + '` to play webm';
      console.error('[webm-preview]', note);
    }

    const fileDir = path.dirname(srcPath);
    const servedDir = path.dirname(servedPath);
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(fileDir), vscode.Uri.file(servedDir), vscode.Uri.file(TMP_DIR)]
    };

    const videoUri = webviewPanel.webview.asWebviewUri(vscode.Uri.file(servedPath));
    console.error('[webm-preview] serving', JSON.stringify({ servedPath, videoUri: String(videoUri), mime: servedMime, transcoded }));

    webviewPanel.webview.onDidReceiveMessage(msg => {
      if (msg && msg.type === 'log') {
        console.error('[webm-preview/webview]', msg.text);
      }
    });

    webviewPanel.webview.html = renderHtml(videoUri, servedMime, webviewPanel.webview.cspSource, { transcoded, note });
  }
}

function mimeFor(ext) {
  switch (ext) {
    case 'webm': return 'video/webm';
    case 'mp4':  return 'video/mp4';
    case 'mov':  return 'video/quicktime';
    case 'mkv':  return 'video/x-matroska';
    case 'ogv':  return 'video/ogg';
    default:     return 'video/webm';
  }
}

function renderHtml(videoUri, mime, cspSource, info) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; media-src ${cspSource} blob: data:; img-src ${cspSource}; connect-src ${cspSource}; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>Video Preview</title>
<style>
  html, body { margin: 0; padding: 0; height: 100%; width: 100%; background: #1e1e1e; overflow: hidden; }
  body {
    display: flex; align-items: center; justify-content: center;
    flex-direction: column;
    font-family: var(--vscode-font-family, sans-serif);
    color: var(--vscode-foreground, #ccc);
  }
  video {
    max-width: 100%;
    max-height: 100vh;
    background: #000;
    outline: none;
  }
  #status {
    position: fixed; left: 8px; bottom: 8px;
    padding: 4px 8px; font-size: 11px; line-height: 1.3;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: rgba(30,30,30,0.85); color: #ddd;
    border: 1px solid #333; border-radius: 3px;
    pointer-events: none; user-select: none;
    max-width: 60vw; white-space: pre;
  }
  #status.ok { color: #8fdc8f; }
  #status.warn { color: #f0c674; }
  #status.err { color: #f88; }
  .err {
    padding: 1rem 1.5rem;
    background: var(--vscode-inputValidation-errorBackground, #5a1d1d);
    border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
    border-radius: 4px;
    max-width: 80%;
    display: none;
  }
</style>
</head>
<body>
  <video controls autoplay loop muted preload="auto" playsinline></video>
  <div class="err" id="err"></div>
  <div id="status">starting…</div>
  <script>
    const vscode = acquireVsCodeApi();
    const v = document.querySelector('video');
    const err = document.getElementById('err');
    const status = document.getElementById('status');
    const TRANSCODED = ${info.transcoded ? 'true' : 'false'};
    const NOTE = ${JSON.stringify(info.note || '')};
    const SRC_URI = ${JSON.stringify(String(videoUri))};
    const MIME = ${JSON.stringify(mime)};

    v.src = SRC_URI;
    v.load();

    function fmt(t) {
      if (!isFinite(t)) return '∞';
      if (isNaN(t)) return 'NaN';
      const m = Math.floor(t / 60), s = (t % 60).toFixed(1);
      return m + ':' + (String(s).padStart(4, '0'));
    }
    function refresh() {
      const lines = [
        TRANSCODED ? 'transcoded → mp4' : (NOTE || 'native (' + MIME + ')'),
        'duration: ' + fmt(v.duration),
        'currentTime: ' + fmt(v.currentTime),
        'paused: ' + v.paused,
        'readyState: ' + v.readyState
      ];
      status.textContent = lines.join('\\n');
      status.className = (v.error ? 'err' : (isFinite(v.duration) && v.duration > 0 ? 'ok' : 'warn'));
    }
    ['loadedmetadata','loadeddata','durationchange','timeupdate','play','pause','canplay','seeked','ended']
      .forEach(e => v.addEventListener(e, refresh));

    v.addEventListener('error', () => {
      const code = v.error && v.error.code;
      const msg = v.error && v.error.message;
      const text = 'video error code=' + code + ' msg=' + (msg || '') + ' currentSrc=' + v.currentSrc;
      err.textContent = 'Failed to play video' + (code ? ' (code ' + code + ')' : '') + (msg ? ': ' + msg : '');
      err.style.display = 'block';
      vscode.postMessage({ type: 'log', text: text });
      refresh();
    });
    v.addEventListener('loadedmetadata', () => {
      vscode.postMessage({ type: 'log', text: 'loadedmetadata duration=' + v.duration + ' src=' + v.currentSrc });
    });
    v.addEventListener('playing', () => {
      vscode.postMessage({ type: 'log', text: 'playing duration=' + v.duration });
    });

    let durationFixed = false;
    function fixDuration() {
      if (durationFixed) return;
      if (!isFinite(v.duration) || v.duration === 0) {
        durationFixed = true;
        const restore = () => {
          if (isFinite(v.duration) && v.duration > 0) {
            v.removeEventListener('durationchange', restore);
            v.removeEventListener('seeked', restore);
            try { v.currentTime = 0; } catch (_) {}
            v.play().catch(() => {});
          }
        };
        v.addEventListener('durationchange', restore);
        v.addEventListener('seeked', restore);
        try { v.currentTime = 1e9; } catch (_) {}
      }
    }
    v.addEventListener('loadedmetadata', fixDuration);
    v.addEventListener('canplay', () => { v.play().catch(() => {}); });
    refresh();
  </script>
</body>
</html>`;
}

function activate(context) {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      'webmPreview.player',
      new VideoEditorProvider(),
      {
        supportsMultipleEditorsPerDocument: false,
        webviewOptions: { retainContextWhenHidden: true }
      }
    )
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
