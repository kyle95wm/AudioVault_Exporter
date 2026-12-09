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
