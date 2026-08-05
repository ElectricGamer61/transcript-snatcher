<div align="center">

# 📼 Transcript Snatcher

**YT Transcript Grabber** — a Chrome extension that reliably grabs YouTube
transcripts, even when YouTube is actively rate-limiting you.

[![License: MIT](https://img.shields.io/badge/License-MIT-2BCB95.svg)](LICENSE)
![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![No dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Version](https://img.shields.io/badge/version-2.6.1-blue)

One video, a pasted batch, or an entire channel — grabbed, saved, and
exported without leaving Chrome.

</div>

---

## Why this exists

Every YouTube transcript tool eventually runs into the same wall: YouTube
rate-limits (HTTP 429) or IP-blocks bulk caption downloads, and its internal
APIs shift often enough to break naive scrapers overnight. Most tools just
fail at that point.

This extension doesn't rely on a single method. Before a bulk grab it runs a
**capability probe** — measuring several independent ways to fetch a
transcript directly against YouTube, in your real browser session — and
automatically uses whichever one is actually working *right now*:

| Tier | Method | Speed |
|---|---|---|
| `direct` | Anonymous InnerTube API call | ~1s/video |
| `watch` | Session-cookie fetch of the watch page | ~1–1.5s/video |
| `relay` | Page-context transcript API, relayed through one open tab | ~1–1.5s/video |
| `pot` | Harvested PO token paired with caption URLs | ~0.7s/video |
| `tabScrape` | Real hidden-tab DOM scrape (the unblockable last resort) | ~3–6s/video |

If a tier that passed the probe starts failing mid-job, the engine re-probes
and **excludes it** instead of grinding on something broken. If literally
nothing works (YouTube has your IP blocked), the job pauses with an honest
status message and retries automatically every 10 minutes — it never just
freezes silently.

## Features

- 🎬 **Current video** — grab the transcript of the video you're watching,
  copy it or save as `.txt` (with or without timestamps).
- 🔗 **Paste URLs** — drop in one or more YouTube links (watch / `youtu.be` /
  shorts / embed / live) and get each transcript back.
- ⌨️ **Keyboard shortcut** — `Ctrl+Shift+Y` (`Cmd+Shift+Y` on Mac) copies the
  current video's transcript instantly.
- ☑️ **Select on a page** — tick videos on the homepage, search results, a
  channel's Videos tab, or a playlist, then grab them all at once.
- 📡 **Grab an entire channel or playlist** — one click enumerates every
  upload via YouTube's own API, then grabs all their transcripts in the
  background with a live progress bar. Keeps running even if you switch
  tabs, navigate away, or close the tab — reopening reattaches to the live
  job.
- 📚 **Library** — every transcript is auto-saved, searchable, and
  organizable into folders. Export one Markdown file per video, or one
  combined `.txt`.
- 🩺 **Self-Test** — a built-in diagnostic that probes every grab method
  against YouTube in your actual browser session and reports which ones
  currently work, with timings — the fastest way to answer "why is this
  slow right now?"

## Install

No Chrome Web Store listing (yet) — load it unpacked:

1. Clone or [download this repo](../../archive/refs/heads/main.zip).
2. Open Chrome and go to `chrome://extensions`.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select this folder.
5. Pin it from the puzzle-piece icon if you want it always visible.

> **If you move or rename the folder afterward**, Chrome loses track of it —
> go back to `chrome://extensions` and either reload (↻) the card or remove
> it and load unpacked again pointing at the new location. Refresh any
> already-open YouTube tabs afterward.

## Troubleshooting

| Symptom | What's happening |
|---|---|
| "No captions available" | The video genuinely has none — no manual or auto-generated captions exist. |
| Nothing happens on an old tab | Refresh it once; the extension needs to inject into tabs that predate install/reload. |
| A channel grab feels slow | Click **🩺 Self-Test** in the popup — it shows exactly which methods work right now and how fast. If YouTube has rate-limited your IP, only the slower browser-scrape tier may be available until the limit clears; the extension keeps working the whole time, just at browser speed. |
| Keyboard shortcut not firing | Check `chrome://extensions/shortcuts` — confirm `Ctrl+Shift+Y` isn't claimed by another extension. |

## Privacy

Everything happens locally: no analytics, no external servers, no accounts.
The only network requests are the ones needed to fetch the transcripts you
ask for, made directly to YouTube from your own browser.

## Contributing

Issues and PRs welcome. There's no build step — edit the files, reload the
extension in `chrome://extensions`, and test against a real YouTube tab.

## License

[MIT](LICENSE) — do whatever you want with it.
