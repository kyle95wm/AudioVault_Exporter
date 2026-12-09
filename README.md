# AudioVault Exporter

A web version of [`adv_export.sh`](https://github.com/kyle95wm/audiovault_tools/blob/main/adv_export.sh).
Drop in an audio or video file and get back an MP3 in the AudioVault format.

**Use it:** https://kyle95wm.github.io/AudioVault_Exporter/

> **Disclaimer:** This is an independent tool. It is not affiliated with, or endorsed by, AudioVault.

> **AI disclosure:** This project was built with [Claude Code](https://claude.com/claude-code), Anthropic's AI coding tool,
> based on the original `adv_export.sh` script. It was reviewed and tested, but please check the code yourself before relying on it.

Conversion runs entirely in the browser with [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm),
so files are never uploaded. Large videos are read in pieces rather than loaded into memory.

## What it does

The same rules as the script:

| Source bitrate | MP3 (CBR, joint stereo off) |
| --- | --- |
| 192 kbps or more | 192k |
| 152–191 | 160k |
| 120–151 | 128k |
| 88–119 | 96k |
| 56–87 | 64k |
| below 56 | 32k |
| unknown | 128k |

- The stream bitrate is used, or the container bitrate if the stream has none.
- Files with several audio tracks show a track picker; a stereo track is selected first if there is one (the script's `--auto`).
- Tracks with more than 2 channels are skipped unless **Downmix** is ticked (`--force`). 5.1 uses the script's pan matrix, optionally with a little LFE (`--lfe`); other layouts use FFmpeg's default downmix.
- A trailing `_stereo` is removed from the output name.
- Several files can be dropped at once; they convert one after another.

## Installing as an app

In Chrome or Edge on a computer, an **Install app** button appears at the top of the page. It only shows where
the browser can install the exporter and it isn't installed yet, so you won't see it in Safari or Firefox, or once
it's installed. Chrome's own Install icon in the address bar does the same thing.

The installed app opens in its own window and shows up with your other apps (Dock, Launchpad, Start menu).

**Open With:** once installed, AudioVault Exporter is listed under **Open With** for the supported audio and video
files. Files you open are added to the list; if the app is already open, they go to that window.
The first time, Chrome asks whether the app may open that type of file.

## Offline use

After your first visit, the page opens with no connection. The converter itself (about 31 MB) is saved the first
time you convert something, or straight away in the installed app, so after that you can convert offline too.
Your files are never saved or uploaded: they're read from your device and the MP3s are made in memory.

## Run locally

```bash
npm install   # also copies ffmpeg.wasm into vendor/
npm start     # http://localhost:8080
```

It has to be served over HTTP; opening `index.html` from disk won't load the converter.

## Publish on GitHub Pages

The site is static and `vendor/` is committed, so there is no build step.
In the repo, go to **Settings → Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`.

To update ffmpeg.wasm, bump the versions in `package.json`, run `npm install`, and commit `vendor/`.

## Icons

The app icons in `icons/` are drawn by `tools/make-icons.py` (pure Python, no dependencies):

```bash
python3 tools/make-icons.py
```

When adding, renaming or removing a file the page loads, update `FILES` in `sw.js`.
After upgrading ffmpeg.wasm, bump `FFMPEG_CACHE` in `sw.js` so installed copies fetch the new converter.
