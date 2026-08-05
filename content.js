// content.js — runs on every YouTube page. Loaded AFTER core.js (see manifest).
//
// For the current video it tries, in order:
//   1. The ytInitialPlayerResponse already in the page  -> fetch caption track
//   2. InnerTube ANDROID player                          -> fetch caption track
//   3. (handled inside the above via core.fetchTrack: json3 -> srv3 -> xml)
//   4. Scrape YouTube's own rendered "Show transcript" panel (last resort)

(function () {
  "use strict";

  if (window.__ytTranscriptGrabberLoaded) return;
  window.__ytTranscriptGrabberLoaded = true;

  var YT = window.YTTG; // shared core

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ──────────────────────────────────────────────────────────────
  // Strategy 1: player response embedded in the page's inline scripts.
  // ──────────────────────────────────────────────────────────────
  function extractPlayerResponse() {
    // Fast path: YouTube often exposes it on the window.
    if (window.ytInitialPlayerResponse) return window.ytInitialPlayerResponse;
    var scripts = document.querySelectorAll("script");
    for (var i = 0; i < scripts.length; i++) {
      var t = scripts[i].textContent || "";
      if (t.indexOf("ytInitialPlayerResponse") === -1) continue;
      var pr = YT.extractJsonAfter(t, "ytInitialPlayerResponse");
      if (pr) return pr;
    }
    return null;
  }

  function getApiKeyFromPage() {
    if (window.ytcfg && window.ytcfg.data_ && window.ytcfg.data_.INNERTUBE_API_KEY) {
      return window.ytcfg.data_.INNERTUBE_API_KEY;
    }
    var scripts = document.querySelectorAll("script");
    for (var i = 0; i < scripts.length; i++) {
      var t = scripts[i].textContent || "";
      var m = t.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
      if (m) return m[1];
    }
    return YT.FALLBACK_KEY;
  }

  function getTitle(pr) {
    var fromPr = pr ? YT.titleFromPlayerResponse(pr) : "";
    if (fromPr) return fromPr;
    var el =
      document.querySelector("h1.ytd-watch-metadata yt-formatted-string") ||
      document.querySelector("h1.ytd-watch-metadata") ||
      document.querySelector("h1.ytd-video-primary-info-renderer") ||
      document.querySelector("h1.title");
    var title = el ? el.textContent.trim() : "";
    if (!title) title = (document.title || "").replace(/ - YouTube$/, "").trim();
    return title || "YouTube video";
  }

  // ──────────────────────────────────────────────────────────────
  // Strategy 4: scrape the rendered transcript panel.
  // ──────────────────────────────────────────────────────────────
  function scrapeSegments() {
    var segs = document.querySelectorAll("ytd-transcript-segment-renderer");
    var out = [];
    segs.forEach(function (seg) {
      var timeEl = seg.querySelector(".segment-timestamp");
      var textEl = seg.querySelector(".segment-text") ||
                   seg.querySelector("yt-formatted-string.segment-text") ||
                   seg.querySelector("yt-formatted-string");
      var text = YT.clean(textEl ? textEl.textContent : "");
      var time = (timeEl ? timeEl.textContent : "").trim();
      if (text) out.push({ text: text, time: time });
    });
    return out;
  }

  function clickEl(el) {
    if (!el) return false;
    try { el.click(); return true; } catch (e) { return false; }
  }

  function findTranscriptButton() {
    var direct =
      document.querySelector('button[aria-label="Show transcript" i]') ||
      document.querySelector('ytd-video-description-transcript-section-renderer button') ||
      document.querySelector('ytd-button-renderer[is-paper-button] button[aria-label*="transcript" i]');
    if (direct) return direct;

    var candidates = document.querySelectorAll(
      "button, a[role='button'], yt-button-shape, ytd-button-renderer, " +
      "tp-yt-paper-button, ytd-menu-service-item-renderer, tp-yt-paper-item, " +
      "yt-list-item-view-model, button-view-model"
    );
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var label = ((c.getAttribute && c.getAttribute("aria-label")) || "") +
                  " " + (c.textContent || "");
      if (/\bshow transcript\b|\btranscript\b/i.test(label)) {
        return c.querySelector && c.querySelector("button") ? c.querySelector("button") : c;
      }
    }
    return null;
  }

  // Wait until the watch UI has actually rendered. In a hidden/never-focused
  // scraper tab the player mounts late, so clicking "Show transcript" too early
  // finds nothing. IMPORTANT: budget by WALL CLOCK, not iterations — Chrome
  // clamps chained setTimeout to ≥1s in background tabs, so iteration-counted
  // loops silently take 5x longer than intended and blow the worker's deadline.
  async function waitForWatchUI() {
    var deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (document.querySelector("ytd-watch-flexy, #description, #primary #below")) return true;
      await wait(400);
    }
    return false;
  }

  async function openTranscriptPanel() {
    if (document.querySelector("ytd-transcript-segment-renderer")) return true;

    // Expand the description — the "Show transcript" button usually lives there.
    var expanders = [
      "ytd-text-inline-expander #expand",
      "#description #expand",
      "#description-inline-expander #expand",
      "tp-yt-paper-button#expand",
      "#expand"
    ];
    for (var i = 0; i < expanders.length; i++) {
      var ex = document.querySelector(expanders[i]);
      if (ex) { clickEl(ex); await wait(350); break; }
    }

    var btn = findTranscriptButton();
    if (btn) { clickEl(btn); return true; }

    // Last resort: the "..." more-actions menu.
    var moreBtn =
      document.querySelector('button[aria-label="More actions" i]') ||
      document.querySelector('ytd-menu-renderer yt-icon-button#button') ||
      document.querySelector('#actions ytd-menu-renderer button');
    if (moreBtn) {
      clickEl(moreBtn);
      await wait(450);
      var items = document.querySelectorAll(
        "ytd-menu-service-item-renderer, tp-yt-paper-item, yt-list-item-view-model"
      );
      for (var k = 0; k < items.length; k++) {
        if (/transcript/i.test(items[k].textContent || "")) {
          clickEl(items[k]);
          return true;
        }
      }
      try { document.body.click(); } catch (e) {}
    }
    return false;
  }

  async function scrapeViaPanel() {
    await waitForWatchUI();
    var opened = await openTranscriptPanel();
    // One retry — the button often mounts a beat after the description expands.
    if (!opened && !document.querySelector("ytd-transcript-segment-renderer")) {
      await wait(800);
      opened = await openTranscriptPanel();
    }
    var segments = [];
    var stable = 0, lastCount = -1;
    var deadline = Date.now() + 25000; // wall clock — see waitForWatchUI note
    while (Date.now() < deadline) {
      segments = scrapeSegments();
      if (segments.length > 0 && segments.length === lastCount) {
        if (++stable >= 2) break;
      } else {
        stable = 0;
      }
      lastCount = segments.length;
      await wait(700);
    }
    return { segments: segments, opened: opened };
  }

  // ──────────────────────────────────────────────────────────────
  // Main
  // ──────────────────────────────────────────────────────────────
  async function getCurrentTranscript() {
    var videoId = new URLSearchParams(location.search).get("v") ||
                  (location.pathname.match(/\/shorts\/([a-zA-Z0-9_-]{11})/) || [])[1] || "";
    var pr = extractPlayerResponse();
    var url = videoId ? "https://www.youtube.com/watch?v=" + videoId : location.href;
    var title = getTitle(pr);
    var hadTracks = false;

    // Strategy 1: page player response.
    if (pr) {
      if (YT.getCaptionTracks(pr)) hadTracks = true;
      try {
        var s1 = await YT.transcriptFromPlayerResponse(pr);
        if (s1 && s1.length) return { success: true, title: title, url: url, segments: s1 };
      } catch (e) {}
    }

    // Strategy 2: InnerTube ANDROID player.
    if (videoId) {
      try {
        var ipr = await YT.innertubePlayer(videoId, getApiKeyFromPage());
        if (ipr) {
          if (!title || title === "YouTube video") title = getTitle(ipr) || title;
          if (YT.getCaptionTracks(ipr)) hadTracks = true;
          var s2 = await YT.transcriptFromPlayerResponse(ipr);
          if (s2 && s2.length) return { success: true, title: title, url: url, segments: s2 };
        }
      } catch (e) {}
    }

    // Strategy 3: InnerTube get_transcript from PAGE context — the API the
    // transcript panel itself uses. It bypasses /api/timedtext entirely (so it
    // works while captions are 429'd) and, being a fetch, is immune to the
    // background-tab timer clamping that slows the DOM scrape below.
    if (videoId) {
      try {
        var s3 = await YT.transcribeViaGetTranscript(videoId);
        if (s3 && s3.success && s3.segments.length) {
          if (title && title !== "YouTube video") s3.title = title;
          return { success: true, title: s3.title, url: url, segments: s3.segments };
        }
      } catch (e) {}
    }

    // Strategy 4: scrape the rendered panel (unblockable — YouTube's own player
    // fetches the transcript; we just read the DOM, no rate-limited request).
    var panel = await scrapeViaPanel();
    if (panel.segments.length) {
      return { success: true, title: title, url: url, segments: panel.segments };
    }

    // Distinguish "genuinely no captions" (never retry) from "couldn't get them
    // right now" (throttled — worth retrying). If a player response existed and
    // exposed NO caption tracks, the video really has none.
    var noCaptions = !!pr && !hadTracks;
    return {
      success: false,
      noCaptions: noCaptions,
      error: noCaptions
        ? "No captions available for this video."
        : "Couldn't load this video's transcript right now."
    };
  }

  // ──────────────────────────────────────────────────────────────
  // Relay: fetch ANY video's transcript from PAGE context, fast tiers first.
  // Page requests ride the real session (cookies + attestation), which keeps
  // working when the worker's anonymous requests are IP-rate-limited. No
  // navigation, no DOM — one YouTube tab can relay a whole channel grab.
  // ──────────────────────────────────────────────────────────────
  async function relayTranscribe(videoId) {
    // Tier A: get_transcript — the transcript panel's own API, never touches
    // the rate-limited timedtext endpoint.
    try {
      var r1 = await YT.transcribeViaGetTranscript(videoId);
      if (r1 && r1.success) { r1.via = "relay-api"; return r1; }
    } catch (e) {}
    // Tier B: WEB player with cookies → (usually pot-signed) caption URL.
    var r2 = null;
    try {
      r2 = await YT.transcribeViaWebPlayer(videoId);
      if (r2 && r2.success) { r2.via = "relay-player"; return r2; }
      if (r2 && r2.noCaptions) return r2;
    } catch (e) {}
    // Tier C: the watch page itself (cookies → pot-signed caption URLs).
    var r4 = null;
    try {
      r4 = await YT.transcribeViaWatchHtml(videoId, "include");
      if (r4 && r4.success) { r4.via = "relay-watch"; return r4; }
      if (r4 && r4.noCaptions) return r4;
    } catch (e) {}
    // Tier D: legacy ANDROID-player flow, but with page cookies.
    var r3 = await YT.transcribeByFetch(videoId, "include");
    if (r3) {
      r3.via = "relay-fetch";
      if (!r3.success && ((r2 && r2.rateLimited) || (r4 && r4.rateLimited))) r3.rateLimited = true;
    }
    return r3;
  }

  // ──────────────────────────────────────────────────────────────
  // Messaging
  // ──────────────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg && msg.action === "getTranscript") {
      getCurrentTranscript().then(sendResponse).catch(function (e) {
        sendResponse({ success: false, error: String((e && e.message) || e) });
      });
      return true; // async
    }
    if (msg && msg.action === "ping") {
      sendResponse({ ready: true });
      return false;
    }
    // Harvest the page's PO token + visitorData. The pot is session-bound, so
    // the worker can pair it with other videos' caption URLs to bypass the
    // anonymous rate limit (Tier 2 of the batch engine).
    if (msg && msg.action === "harvestPot") {
      try {
        var pot = null;
        var pr = extractPlayerResponse();
        var tracks = pr && YT.getCaptionTracks(pr);
        if (tracks) {
          for (var i = 0; i < tracks.length && !pot; i++) {
            pot = YT.extractPot(tracks[i].baseUrl || "");
          }
        }
        if (!pot) {
          // Scan inline scripts — pot also appears in serialized configs.
          var scripts = document.querySelectorAll("script");
          for (var j = 0; j < scripts.length && !pot; j++) {
            pot = YT.extractPot(scripts[j].textContent || "");
          }
        }
        var visitorData =
          (window.ytcfg && window.ytcfg.data_ && window.ytcfg.data_.VISITOR_DATA) || null;
        sendResponse({ pot: pot, visitorData: visitorData, url: location.href });
      } catch (e) {
        sendResponse({ pot: null, visitorData: null, error: String((e && e.message) || e) });
      }
      return false;
    }
    // Relay: fetch any video's transcript from PAGE context (see relayTranscribe).
    if (msg && msg.action === "fetchTranscriptById") {
      relayTranscribe(msg.videoId).then(sendResponse).catch(function (e) {
        sendResponse({ success: false, error: String((e && e.message) || e) });
      });
      return true; // async
    }
    // Probe ONE page-context tier in isolation (used by the capability probe
    // and the popup Self-Test to measure what actually works in this browser).
    if (msg && msg.action === "probeTier") {
      (async function () {
        var t0 = Date.now();
        var r = null;
        try {
          if (msg.tier === "relay-api") r = await YT.transcribeViaGetTranscript(msg.videoId);
          else if (msg.tier === "relay-player") r = await YT.transcribeViaWebPlayer(msg.videoId);
          else if (msg.tier === "relay-watch") r = await YT.transcribeViaWatchHtml(msg.videoId, "include");
          else r = await relayTranscribe(msg.videoId);
        } catch (e) {
          r = { success: false, error: String((e && e.message) || e) };
        }
        if (r) r.ms = Date.now() - t0;
        sendResponse(r || { success: false, error: "no result" });
      })();
      return true; // async
    }
  });
})();
