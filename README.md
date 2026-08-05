# YT Transcript Grabber

A Chrome extension that grabs YouTube transcripts — one video, a pasted batch,
or an entire channel/playlist — reliably, even when YouTube is rate-limiting
caption downloads.

No build step, no dependencies, no tracking. Everything runs locally in your
browser and is stored in `chrome.storage.local`.

## Features

- **Current video** — grab the transcript of the video you're watching, copy
  it or save as `.txt` (with or without timestamps).
- **Paste URLs** — drop in one or more YouTube links (watch / `youtu.be` /
  shorts / embed / live) and get each transcript back.
- **Keyboard shortcut** — `Ctrl+Shift+Y` (`Cmd+Shift+Y` on Mac) copies the
  current video's transcript instantly.
- **Select on a page** — tick videos on the homepage, search results, a
  channel's Videos tab, or a playlist, then grab them all at once.
- **Grab an entire channel or playlist** — one click enumerates the channel's
  uploads (or a playlist) via YouTube's own API, then grabs every transcript
  in the background with a live progress bar. Keeps running even if you
  switch tabs, navigate away, or close the tab; reopening reattaches to the
  live job.
- **Library** — every transcript is auto-saved, searchable, and organizable
  into folders. Export one Markdown file per video, or one combined `.txt`.
- **Self-Test** — a built-in diagnostic that probes every grab method against
  YouTube in your actual browser session and reports which ones currently
  work, with timings.

## Why this is more reliable than it sounds

YouTube rate-limits (HTTP 429) and IP-blocks bulk caption downloads, and its
internal APIs shift often enough to break naive scrapers. This extension
doesn't rely on one method — it runs a **capability probe** before a bulk
grab, measuring several independent ways to fetch a transcript (anonymous
API, session-cookie API, page-context relay, PO-token, and a real-browser
DOM scrape as the unblockable last resort) and automatically uses whichever
one is actually working right now. If a method that passed the probe starts
failing mid-job, the engine re-probes and excludes it instead of grinding on
something broken. If literally nothing works (YouTube has your IP blocked),
the job pauses with an honest status message and retries automatically every
10 minutes — it never just freezes silently.

## Install (load unpacked)

1. Open Chrome and go to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this folder.
4. Pin it from the puzzle-piece icon if you want it always visible.

If you move or rename this folder afterward, Chrome will lose track of it —
go back to `chrome://extensions` and either reload (↻) or remove + re-load
unpacked pointing at the new location. Refresh any already-open YouTube tabs
afterward.

## Troubleshooting

- **"No captions available"** — the video genuinely has none (no manual or
  auto-generated captions exist for it).
- **Nothing happens on a tab that was open before install/reload** — refresh
  it once; the extension needs to inject into tabs that predate it.
- **A channel grab feels slow** — click **🩺 Self-Test** in the popup. It
  shows exactly which grab methods currently work in your browser and how
  fast. If YouTube has rate-limited your IP, only the slower browser-scrape
  method may be available until the limit clears (typically well within a
  day); the extension keeps working the whole time, just at browser speed.
- **Keyboard shortcut not firing** — check `chrome://extensions/shortcuts` to
  confirm `Ctrl+Shift+Y` isn't claimed by another extension.

## Privacy

Everything happens locally: no analytics, no external servers, no data
leaves your machine except the requests to YouTube needed to fetch the
transcripts you ask for.

## License

MIT — see [LICENSE](LICENSE).
