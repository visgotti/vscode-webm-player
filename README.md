# vscode-webm-player

A VS Code extension that lets you preview `.webm` (and `.mkv`, `.ogv`) video files directly in the editor.

## The problem

As of **2026-05-08** on **VS Code 1.118.1** (macOS), opening a `.webm` file in VS Code with no extra extensions installed fails with:

```
Failed to play video (code 4):
PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN: FFmpegDemuxer: open context failed
```

VS Code is built on Electron, which embeds Chromium, which uses a bundled `libffmpeg` for media playback. That bundled `libffmpeg` ships with the symbols for the Matroska/WebM **container constants** (e.g. `BlockAdditional` IDs) but is missing the actual **demuxer implementation** for Matroska/WebM. So when the `<video>` tag tries to open a `.webm`, Chromium's media pipeline can't even parse the container — it fails before decoding starts. Audio-less, video-less, code 4.

H.264 / MP4 is fine (the demuxer + decoder are both bundled), so this extension's workaround is to transcode `.webm` → `.mp4` once per file and play the mp4 instead.

## How it works

- Registers itself as the **default custom editor** for `.webm`, `.mkv`, `.ogv` (and passes through `.mp4`, `.mov` natively).
- On open, looks up `ffmpeg` via:
  1. Platform-specific candidate paths (Homebrew, MacPorts, `/usr/bin`, Chocolatey, Scoop, common Linux paths)
  2. `PATH` walk
  3. OS-native search as a last resort — Spotlight (`mdfind`) on macOS, `where` on Windows, `locate` then bounded `find` on Linux
- Transcodes to MP4 once: hardware-accelerated (VideoToolbox) on macOS, `libx264` software encode on Windows/Linux.
- Caches the transcoded MP4 in the OS temp dir, keyed by `path:size:mtime` — second open is instant.
- Renders the result in a webview with a small status overlay (duration, current time, ready state, transcode info).

Source files: [extension.js](extension.js), [package.json](package.json).

## Requirements

- VS Code 1.80.0 or later
- `ffmpeg` somewhere findable on your system. Install:
  - **macOS:** `brew install ffmpeg`
  - **Windows:** `winget install Gyan.FFmpeg`
  - **Linux:** `apt install ffmpeg` (or your distro equivalent)

The extension auto-discovers `ffmpeg`. If it can't find it, the player will show a hint with the install command for your platform.

## Install

This isn't on the VS Code Marketplace yet. Three install options, easiest first:

### Option 1 — Direct copy (no build step)

```bash
git clone https://github.com/visgotti/vscode-webm-player.git
cp -r vscode-webm-player ~/.vscode/extensions/local.webm-player-0.0.7
```

Then **fully restart VS Code** (not just reload window).

### Option 2 — Build a VSIX and install

```bash
git clone https://github.com/visgotti/vscode-webm-player.git
cd vscode-webm-player
npx --yes @vscode/vsce package
code --install-extension webm-preview-0.0.7.vsix
```

### Option 3 — Run from source (development)

```bash
git clone https://github.com/visgotti/vscode-webm-player.git
code vscode-webm-player
```

Then press **F5** in VS Code to launch a new Extension Development Host with the extension loaded.

## Verify it works

Open any `.webm` file. The player should appear with controls and a small status box in the bottom-left showing `transcoded → mp4`, the duration, and current time. First open transcodes (a few seconds to ~half a minute depending on length); subsequent opens are immediate.

If you see "ffmpeg not found", install ffmpeg per the requirements above and reload VS Code.

## Known limitations

- **Audio is stripped during transcode.** The current ffmpeg invocation passes `-an`. If you need audio, remove that flag in [extension.js](extension.js).
- **First-open latency** depends on video length and your hardware. Hardware accel on macOS makes it fast; libx264 on Windows/Linux is acceptable but not free.
- **Clicking a `.webm` link inside another extension's webview chat (e.g. Claude Code's chat panel) does nothing.** That's not a limitation of this extension — that other extension calls `window.showTextDocument()` on the URI, which forces a text editor and bypasses every custom editor registration. There's no public VS Code API for a third-party extension to intercept that.

## Why not just use the existing `vscode-webm-preview` extensions?

Most existing alternatives either require a separate ffmpeg server, hand the file off to the OS player, or have the same `libffmpeg` problem. This one is self-contained — one ffmpeg binary on disk, one custom editor, one transcoded mp4 cached per file.
