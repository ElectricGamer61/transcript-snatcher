// select.js — "select videos on the page, grab all their transcripts".
// Runs on YouTube listing pages (home, search, channel, playlist, feeds).
// Overlays a checkbox on each video thumbnail; a floating bar grabs the
// selected videos' transcripts (via the background worker) and saves them to
// the library, then offers Copy all / Download all .txt.

(function () {
  "use strict";
  if (window.__yttgSelectLoaded) return;
  window.__yttgSelectLoaded = true;

  var YT = window.YTTG;
  var selected = new Map();   // videoId -> title (best-effort)
  var active = false;
  var launcher = null, bar = null, channelFab = null;
  var busy = false;           // true while grabbing / showing results, so render() won't wipe the bar
  var grabbing = false;       // true ONLY while a grab is actively in progress
  var CHANNEL_CAP = 100;      // default depth; the chooser bar offers more
  var MAX_CAP = 1000;         // hard ceiling for "All"

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function log() {
    try { console.log.apply(console, ["[YTTG]"].concat([].slice.call(arguments))); } catch (e) {}
  }
  // True while our link to the extension is alive. Goes false when the
  // extension is reloaded/updated while this (now stale) content script keeps
  // running in an already-open tab — the classic "Extension context
  // invalidated" situation. Only a page refresh re-injects fresh scripts.
  function contextValid() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }

  function showRefreshNeeded() {
    busy = false; grabbing = false;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    ensureBar().innerHTML =
      '<span class="yttg-msg">🔄 The extension was updated — refresh this page to use it.</span>' +
      '<button class="primary" id="yttg-refresh">Refresh page</button>' +
      '<button id="yttg-close">Close</button>';
    var r = bar.querySelector("#yttg-refresh");
    if (r) r.addEventListener("click", function () { location.reload(); });
    var c = bar.querySelector("#yttg-close");
    if (c) c.addEventListener("click", function () { if (bar) { bar.remove(); bar = null; } });
  }

  // chrome.runtime.sendMessage that fails gracefully when the context is stale.
  function safeSend(msg) {
    if (!contextValid()) { showRefreshNeeded(); return Promise.reject(new Error("context invalidated")); }
    try { return chrome.runtime.sendMessage(msg); }
    catch (e) { showRefreshNeeded(); return Promise.reject(e); }
  }

  function reportErr(err) {
    var m = String((err && err.message) || err);
    try { console.error("[YTTG] error:", err); } catch (e) {}
    // The most common failure by far: the extension was reloaded and this tab
    // is running stale code. Show a one-click fix instead of a cryptic error.
    if (!contextValid() || /context invalidated|Extension context|message port closed|receiving end does not exist/i.test(m)) {
      showRefreshNeeded();
      return;
    }
    busy = false; grabbing = false;
    if (bar || document.body) {
      ensureBar().innerHTML = '<span class="yttg-msg">⚠ ' + escHtml(m) +
        '</span><button id="yttg-close">Close</button>';
      var c = bar.querySelector("#yttg-close");
      if (c) c.addEventListener("click", function () { if (bar) { bar.remove(); bar = null; } render(); });
    }
  }
  function escHtml(s) {
    return (s || "").replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function slug(s) {
    return (s || "channel").replace(/[^a-z0-9]/gi, "_").replace(/_+/g, "_")
      .slice(0, 50).toLowerCase().replace(/^_|_$/g, "") || "channel";
  }

  // ── Which pages get the selector ──
  function isListingPage() {
    var p = location.pathname;
    if (/^\/watch/.test(p)) return false;               // watch = single-video UI
    return p === "/" ||
      /^\/results/.test(p) || /^\/feed/.test(p) ||
      /^\/@/.test(p) || /^\/channel\//.test(p) || /^\/c\//.test(p) ||
      /^\/user\//.test(p) || /^\/playlist/.test(p) ||
      /^\/gaming/.test(p) || /^\/hashtag\//.test(p);
  }

  function vidFromHref(href) {
    if (!href) return null;
    try { return YT.extractVideoId(href); } catch (e) { return null; }
  }

  function isPlaylistPage() {
    return /^\/playlist/.test(location.pathname) &&
      !!new URLSearchParams(location.search).get("list");
  }

  // ── Channel detection / navigation ──
  function isChannelPage() {
    return /^\/(@[^\/]+|channel\/[^\/]+|c\/[^\/]+|user\/[^\/]+)/.test(location.pathname);
  }
  function channelBase() {
    var m = location.pathname.match(/^\/(@[^\/]+|channel\/[^\/]+|c\/[^\/]+|user\/[^\/]+)/);
    return m ? "/" + m[1] : location.pathname;
  }
  function channelVideosUrl() { return channelBase() + "/videos"; }
  function isChannelVideosTab() {
    return isChannelPage() && /\/videos\/?$/.test(location.pathname);
  }
  function getChannelName() {
    var sels = [
      "yt-dynamic-text-view-model h1 .yt-core-attributed-string",
      "#channel-header-container #text",
      "ytd-channel-name #text",
      "#channel-name #text",
      "#page-header h1"
    ];
    for (var i = 0; i < sels.length; i++) {
      var el = document.querySelector(sels[i]);
      if (el && el.textContent.trim()) return el.textContent.trim();
    }
    var meta = document.querySelector('meta[property="og:title"]');
    if (meta && meta.content) return meta.content.trim();
    var h = location.pathname.match(/\/@([^\/]+)/);
    return h ? "@" + h[1] : "Channel";
  }

  function thumbAnchors() {
    var els = document.querySelectorAll(
      'a#thumbnail[href], ' +
      'a.yt-lockup-view-model-wiz__content-image[href], ' +
      'a.yt-lockup-view-model__content-image[href], ' +
      'ytd-thumbnail a[href]'
    );
    if (els.length) return els;
    // Fallback for future DOM reshuffles: any watch/shorts link that wraps a
    // thumbnail image, deduped per video (skips bare title/timestamp links).
    var out = [], seen = {};
    document.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]').forEach(function (a) {
      if (!a.querySelector("img, yt-image, yt-thumbnail-view-model")) return;
      var id = vidFromHref(a.getAttribute("href"));
      if (!id || seen[id]) return;
      seen[id] = 1;
      out.push(a);
    });
    return out;
  }

  function titleForAnchor(a) {
    // Best-effort: look for a nearby title element within the same card.
    var card = a.closest(
      "ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, " +
      "ytd-rich-grid-media, ytd-playlist-video-renderer, yt-lockup-view-model"
    ) || a.parentElement;
    if (card) {
      var t = card.querySelector(
        "#video-title, a#video-title-link, yt-formatted-string#video-title, " +
        ".yt-lockup-metadata-view-model-wiz__title, h3 a, #title"
      );
      if (t) return (t.getAttribute("title") || t.textContent || "").trim();
    }
    return (a.getAttribute("title") || a.getAttribute("aria-label") || "").trim();
  }

  // ── Styles ──
  function ensureStyle() {
    if (document.getElementById("yttg-style")) return;
    var s = document.createElement("style");
    s.id = "yttg-style";
    s.textContent =
      ".yttg-check{display:none;position:absolute;top:8px;left:8px;width:26px;height:26px;" +
      "border-radius:7px;border:2px solid #fff;background:rgba(0,0,0,.55);cursor:pointer;" +
      "z-index:120;align-items:center;justify-content:center;color:#fff;font-size:16px;" +
      "font-weight:800;line-height:1;box-shadow:0 1px 6px rgba(0,0,0,.5);transition:transform .08s;}" +
      ".yttg-check:hover{transform:scale(1.08);}" +
      ".yttg-check.on{background:#2BCB95;border-color:#2BCB95;color:#000;}" +
      "body.yttg-selecting .yttg-check{display:flex;}" +
      ".yttg-fab{position:fixed;z-index:2147483000;left:20px;bottom:20px;" +
      "background:#2BCB95;color:#000;border:none;border-radius:999px;padding:11px 16px;" +
      "font:700 13px/1 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;cursor:pointer;" +
      "box-shadow:0 6px 24px rgba(0,0,0,.45);display:flex;align-items:center;gap:8px;}" +
      ".yttg-bar{position:fixed;z-index:2147483000;left:50%;bottom:20px;transform:translateX(-50%);" +
      "background:#1c1c1c;color:#f1f1f1;border:1px solid #303030;border-radius:12px;" +
      "padding:10px 12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;max-width:92vw;" +
      "font:600 13px/1.3 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;" +
      "box-shadow:0 10px 34px rgba(0,0,0,.5);}" +
      ".yttg-bar button{border-radius:8px;padding:8px 12px;font-weight:700;font-size:12px;cursor:pointer;border:1px solid #303030;background:#0f0f0f;color:#f1f1f1;}" +
      ".yttg-bar button.primary{background:#2BCB95;color:#000;border-color:#2BCB95;}" +
      ".yttg-bar button:disabled{opacity:.5;cursor:default;}" +
      ".yttg-bar .yttg-msg{padding:0 4px;color:#aaa;}";
    (document.head || document.documentElement).appendChild(s);
  }

  // ── Checkbox injection ──
  // NOTE: YouTube's SPA *reuses* DOM nodes across navigations, so an anchor we
  // decorated earlier can suddenly point at a different video. Always derive
  // the id from the CURRENT href and refresh the box's data-vid to match.
  function decorate() {
    if (!active) return;
    thumbAnchors().forEach(function (a) {
      var id = vidFromHref(a.getAttribute("href"));
      var box = a.querySelector(":scope > .yttg-check");

      if (box) {
        if (!id) { box.remove(); return; }             // anchor recycled to a non-video
        if (box.getAttribute("data-vid") !== id) box.setAttribute("data-vid", id);
        var on = selected.has(id);
        box.classList.toggle("on", on);
        box.textContent = on ? "✓" : "";
        return;
      }

      if (!id) return;
      if (getComputedStyle(a).position === "static") a.style.position = "relative";

      box = document.createElement("div");
      box.className = "yttg-check" + (selected.has(id) ? " on" : "");
      box.setAttribute("data-vid", id);
      box.textContent = selected.has(id) ? "✓" : "";
      box.title = "Select for transcript grab";
      box.addEventListener("click", function (e) {
        e.preventDefault(); e.stopPropagation();
        // Read the id at click time — the anchor may have been recycled.
        toggle(box.getAttribute("data-vid"), titleForAnchor(a), box);
      });
      a.appendChild(box);
    });
  }

  function toggle(id, title, box) {
    if (selected.has(id)) { selected.delete(id); box.classList.remove("on"); box.textContent = ""; }
    else { selected.set(id, title || ""); box.classList.add("on"); box.textContent = "✓"; }
    updateBar();
  }

  function selectAllVisible() {
    document.querySelectorAll(".yttg-check").forEach(function (box) {
      var id = box.getAttribute("data-vid");
      if (!selected.has(id)) {
        selected.set(id, "");
        box.classList.add("on"); box.textContent = "✓";
      }
    });
    updateBar();
  }

  function clearSelection() {
    selected.clear();
    document.querySelectorAll(".yttg-check.on").forEach(function (box) {
      box.classList.remove("on"); box.textContent = "";
    });
    updateBar();
  }

  // ── Floating UI ──
  function setActive(on) {
    active = on;
    document.body.classList.toggle("yttg-selecting", on);
    if (on) { decorate(); }
    render();
  }

  function render() {
    if (busy) return; // an operation/results bar is showing — don't wipe it
    if (launcher) { launcher.remove(); launcher = null; }
    if (channelFab) { channelFab.remove(); channelFab = null; }
    if (bar) { bar.remove(); bar = null; }
    if (!isListingPage()) return;

    if (!active) {
      // On channel pages, offer a one-click "grab the whole channel".
      if (isChannelPage()) {
        channelFab = document.createElement("button");
        channelFab.className = "yttg-fab";
        channelFab.style.bottom = "72px";
        channelFab.innerHTML = "⤓ Grab entire channel";
        channelFab.title = "Grab the channel's most recent transcripts";
        channelFab.addEventListener("click", function () { showDepthChooser(); });
        document.body.appendChild(channelFab);
      } else if (isPlaylistPage()) {
        channelFab = document.createElement("button");
        channelFab.className = "yttg-fab";
        channelFab.style.bottom = "72px";
        channelFab.innerHTML = "⤓ Grab entire playlist";
        channelFab.title = "Grab every video in this playlist (up to " + MAX_CAP + ")";
        channelFab.addEventListener("click", function () { busy = true; startPlaylistGrab().catch(reportErr); });
        document.body.appendChild(channelFab);
      }
      launcher = document.createElement("button");
      launcher.className = "yttg-fab";
      launcher.innerHTML = "☑ Select videos";
      launcher.addEventListener("click", function () { setActive(true); });
      document.body.appendChild(launcher);
      return;
    }

    bar = document.createElement("div");
    bar.className = "yttg-bar";
    bar.innerHTML =
      '<span class="yttg-msg" id="yttg-count"></span>' +
      '<button id="yttg-all">Select all shown</button>' +
      '<button class="primary" id="yttg-grab">Grab transcripts</button>' +
      '<button id="yttg-cancel">✕</button>';
    document.body.appendChild(bar);
    bar.querySelector("#yttg-all").addEventListener("click", selectAllVisible);
    bar.querySelector("#yttg-grab").addEventListener("click", grab);
    bar.querySelector("#yttg-cancel").addEventListener("click", function () {
      clearSelection(); setActive(false);
    });
    updateBar();
  }

  function updateBar() {
    if (!bar) return;
    var n = selected.size;
    var count = bar.querySelector("#yttg-count");
    var grab = bar.querySelector("#yttg-grab");
    if (count) count.textContent = n ? (n + " selected") : "Tick videos to grab";
    if (grab) { grab.disabled = n === 0; grab.textContent = n ? ("Grab " + n + " transcripts") : "Grab transcripts"; }
  }

  function ensureBar() {
    if (!bar) { bar = document.createElement("div"); bar.className = "yttg-bar"; document.body.appendChild(bar); }
    return bar;
  }
  function showStatus(html) {
    ensureBar().innerHTML = '<span class="yttg-msg">' + html + "</span>";
  }

  // ── Grab: hand the whole batch to the background worker, then just watch it.
  // Because the loop lives in the worker, it keeps running even if this tab is
  // backgrounded, navigated away, or closed. We only poll for status.
  var pollTimer = null;
  var jobStart = 0;

  function grabIds(ids, opts) {
    opts = opts || {};
    if (!ids.length) return;
    busy = true;
    grabbing = true;
    jobStart = Date.now();
    showStatus("Starting…");
    safeSend({
      action: "startBatchGrab", videoIds: ids, folderName: opts.folderName || null
    }).then(function () { pollJob(); }).catch(reportErr);
  }

  function grab() {
    var ids = Array.from(selected.keys());
    if (!ids.length) return;
    grabIds(ids, {});
  }

  function fmtEta(sec) {
    if (sec == null) return "";
    return " ~" + (sec >= 60 ? Math.ceil(sec / 60) + " min" : sec + "s") + " left";
  }

  async function pollJob() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (!contextValid()) { showRefreshNeeded(); return; }
    var job;
    try { job = await chrome.runtime.sendMessage({ action: "getGrabStatus" }); }
    catch (e) {
      if (!contextValid()) { showRefreshNeeded(); return; }
      pollTimer = setTimeout(pollJob, 1200); return;
    }
    if (!job) { busy = false; grabbing = false; if (bar) { bar.remove(); bar = null; } render(); return; }

    if (job.running) {
      busy = true;
      grabbing = true;
      renderProgress(job);
      pollTimer = setTimeout(pollJob, 900);
    } else {
      grabbing = false; // job is finished — the bar is now just a result
      renderJobDone(job);
    }
  }

  var spinFrames = ["◐", "◓", "◑", "◒"];
  var spinIdx = 0;

  function renderProgress(job) {
    var done = job.done, total = job.total;
    var elapsed = (Date.now() - (job.startedAt || jobStart)) / 1000;
    var rate = done / Math.max(1, elapsed);
    var left = total - done;
    var eta = (rate > 0 && done >= 3) ? Math.ceil(left / rate) : null;
    var okN = job.okIds ? job.okIds.length : 0;
    var failN = job.failIds ? job.failIds.length : 0;
    var pending = job.pending != null ? job.pending : left;
    spinIdx = (spinIdx + 1) % spinFrames.length;

    function wireStop() {
      var stop = bar.querySelector("#yttg-stop");
      stop.addEventListener("click", function () {
        stop.disabled = true; stop.textContent = "Stopping…";
        safeSend({ action: "stopBatchGrab" }).then(pollJob).catch(function () {});
      });
    }

    // Special states first — the bar must always SAY what's happening.
    if (job.probing) {
      ensureBar().innerHTML =
        '<span class="yttg-msg">' + spinFrames[spinIdx] +
        ' Testing which grab methods work right now… (~20s)</span>' +
        '<button id="yttg-stop">Stop</button>';
      wireStop();
      return;
    }
    if (job.blockedAll) {
      ensureBar().innerHTML =
        '<span class="yttg-msg">⏸ ' + okN + '/' + total + ' grabbed — YouTube has temporarily blocked ' +
        'caption downloads for your IP (usually clears within 24–48h). ' +
        'Auto-retrying every 10 min — you can leave this tab, it resumes by itself.</span>' +
        '<button id="yttg-stop">Stop</button>';
      wireStop();
      return;
    }

    // Mode label so the bar always explains what it's doing.
    var modeLabel = '';
    if (job.mode === "pot") {
      modeLabel = ' · <span style="color:#7fd4a8">turbo mode</span>';
    } else if (job.mode === "relay") {
      modeLabel = ' · <span style="color:#7fd4a8">page mode</span>';
    } else if (job.mode === "watch") {
      modeLabel = ' · <span style="color:#7fd4a8">session mode</span>';
    } else if (job.mode === "tabScrape") {
      modeLabel = ' · <span style="color:#f5c451">browser mode' +
        (okN === 0 ? ' (slow but sure, ~3-6s each)' : '') +
        '</span>';
    } else if (job.throttled) {
      modeLabel = ' · <span style="color:#f5c451">rate-limited (429) — adapting</span>';
    }
    var retrying = (job.throttled && pending > 0)
      ? ' · ' + pending + ' retrying' : '';
    var etaTxt = (!job.throttled && left > 0) ? fmtEta(eta) : '';

    ensureBar().innerHTML =
      '<span class="yttg-msg" id="yttg-prog">' + spinFrames[spinIdx] + ' Grabbed ' +
      okN + '/' + total +
      (failN ? ' · ' + failN + ' failed' : '') +
      retrying + modeLabel + etaTxt + '</span>' +
      '<button id="yttg-stop">Stop</button>';
    wireStop();
  }

  async function renderJobDone(job) {
    var okN = job.okIds ? job.okIds.length : 0;
    var failN = job.failIds ? job.failIds.length : 0;
    var where = job.folderName ? " · folder “" + escHtml(job.folderName) + "”" : "";
    var stopped = job.canceled ? " (stopped)" : "";
    var msg = "✓ Grabbed " + okN + (failN ? " · " + failN + " failed" : "") +
      " · saved to Library" + where + stopped;
    ensureBar().innerHTML =
      '<span class="yttg-msg">' + msg + '</span>' +
      (okN ? '<button id="yttg-copy">Copy all</button>' +
             '<button id="yttg-files" title="One .md per video into Downloads/transcripts/">Save 1 file each</button>' +
             '<button class="primary" id="yttg-dl">Download all .txt</button>' : '') +
      '<button id="yttg-close">Done</button>';

    if (okN) {
      bar.querySelector("#yttg-files").addEventListener("click", async function () {
        var b = this;
        b.disabled = true; b.textContent = "Saving…";
        try {
          var r = await safeSend({ action: "exportFiles", ids: job.okIds, folderName: job.folderName });
          b.textContent = "✓ " + ((r && r.saved) || 0) + " files → Downloads/transcripts";
        } catch (e) { b.textContent = "⚠ Save failed"; }
      });
      bar.querySelector("#yttg-copy").addEventListener("click", async function () {
        var exp = await safeSend({ action: "exportJob" });
        var t = (exp && exp.text) || "";
        navigator.clipboard.writeText(t).catch(function () {
          var ta = document.createElement("textarea"); ta.value = t;
          document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
        });
        this.textContent = "✓ Copied";
      });
      bar.querySelector("#yttg-dl").addEventListener("click", async function () {
        var exp = await safeSend({ action: "exportJob" });
        var name = job.folderName ? ("transcripts_" + slug(job.folderName)) : ("transcripts_" + okN);
        pageDownload(name, (exp && exp.text) || "");
      });
    }
    bar.querySelector("#yttg-close").addEventListener("click", function () {
      busy = false; grabbing = false; clearSelection(); setActive(false);
    });
  }

  // ── "Grab entire channel": load the Videos tab fully, then grab N most-recent ──
  async function autoScrollCollect(cap, onProgress) {
    var ids = [], seen = {};
    function collect() {
      thumbAnchors().forEach(function (a) {
        var href = a.getAttribute("href");
        if (!href || href.indexOf("/shorts/") !== -1) return; // regular videos only
        var id = vidFromHref(href);
        if (id && !seen[id]) { seen[id] = 1; ids.push(id); }
      });
    }
    collect(); onProgress(ids.length);
    var stagnant = 0, iterations = 0;
    while (ids.length < cap && stagnant < 3 && iterations < 250) {
      var before = ids.length;
      window.scrollTo(0, document.documentElement.scrollHeight);
      await wait(850);
      collect(); onProgress(ids.length);
      if (ids.length === before) stagnant++; else stagnant = 0;
      iterations++;
    }
    return ids.slice(0, cap);
  }

  // Find the in-page "Videos" tab link so we can switch without a full reload.
  function findVideosTabLink() {
    var els = document.querySelectorAll(
      'ytd-c4-tabbed-header-renderer a, #tabsContent a, tp-yt-paper-tab a, ' +
      'yt-tab-shape, [role="tab"] a, a[href*="/videos"]'
    );
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var href = el.getAttribute && el.getAttribute("href");
      var txt = (el.textContent || "").trim();
      if ((href && /\/videos(\?|$)/.test(href)) || /^videos$/i.test(txt)) return el;
    }
    return null;
  }

  async function ensureOnVideosTab() {
    if (isChannelVideosTab()) return true;
    showStatus("Opening the Videos tab…");
    // Prefer an in-page tab click (keeps this content script alive).
    var link = findVideosTabLink();
    log("videos tab link found:", !!link);
    if (link) {
      link.click();
      for (var i = 0; i < 40; i++) {           // wait up to ~12s for the grid
        await wait(300);
        if (isChannelVideosTab() && thumbAnchors().length) { log("switched to videos tab in-page"); return true; }
      }
    }
    // Fallback: hard navigation + resume flag.
    try { sessionStorage.setItem("yttg_channelGrab", "1"); } catch (e) {}
    log("falling back to hard navigation:", channelVideosUrl());
    location.href = channelVideosUrl();
    return false; // navigating away; resume handler will continue
  }

  // Small chooser so a deep backlog isn't capped at 100 forever.
  function showDepthChooser() {
    busy = true;
    ensureStyle();
    if (channelFab) { channelFab.remove(); channelFab = null; }
    if (launcher) { launcher.remove(); launcher = null; }
    ensureBar().innerHTML =
      '<span class="yttg-msg">How many recent videos?</span>' +
      '<button data-cap="50">50</button>' +
      '<button class="primary" data-cap="100">100</button>' +
      '<button data-cap="250">250</button>' +
      '<button data-cap="' + MAX_CAP + '">All</button>' +
      '<button id="yttg-close">✕</button>';
    bar.querySelectorAll("button[data-cap]").forEach(function (b) {
      b.addEventListener("click", function () {
        var cap = parseInt(b.getAttribute("data-cap"), 10) || CHANNEL_CAP;
        startChannelGrab(cap).catch(reportErr);
      });
    });
    bar.querySelector("#yttg-close").addEventListener("click", function () {
      busy = false; if (bar) { bar.remove(); bar = null; } render();
    });
  }

  async function startChannelGrab(cap) {
    cap = cap || CHANNEL_CAP;
    log("startChannelGrab; cap=", cap, "path=", location.pathname, "channel=", isChannelPage(), "videosTab=", isChannelVideosTab());
    if (!isChannelPage()) { reportErr("Not on a channel page. Open the channel, then try again."); return; }
    busy = true;
    ensureStyle();
    if (channelFab) { channelFab.remove(); channelFab = null; }
    if (launcher) { launcher.remove(); launcher = null; }

    var name = getChannelName();
    log("channel name:", name);
    showStatus("Fetching “" + escHtml(name) + "” video list…");

    // Fast path: enumerate the channel's uploads playlist via the API.
    // Two requests per 100 videos — no scrolling, works from any channel tab.
    var ids = null;
    try {
      var list = await YT.listChannelUploads(location.origin + channelBase(), cap, function (n) {
        showStatus("Fetching “" + escHtml(name) + "” video list… " + n + " found");
      });
      if (list && list.length) ids = list.map(function (v) { return v.videoId; });
      log("API enumeration:", ids ? ids.length : 0, "videos");
    } catch (e) { log("API enumeration failed:", e); }

    // Fallback: scroll the rendered Videos tab (needs to be on that tab).
    if (!ids || !ids.length) {
      try { sessionStorage.setItem("yttg_cap", String(cap)); } catch (e) {}
      var onTab = await ensureOnVideosTab();
      if (!onTab) return; // hard navigation in progress; resume handler takes over
      showStatus("Loading “" + escHtml(name) + "” videos… found 0");
      ids = await autoScrollCollect(cap, function (n) {
        showStatus("Loading “" + escHtml(name) + "” videos… found " + n +
          (n >= cap ? " (cap)" : ""));
      });
      window.scrollTo(0, 0);
      log("DOM enumeration:", ids.length, "videos");
    }

    if (!ids || !ids.length) {
      ensureBar().innerHTML = '<span class="yttg-msg">No videos found here. Open the channel\'s ' +
        '<b>Videos</b> tab and try again.</span><button id="yttg-close">Close</button>';
      bar.querySelector("#yttg-close").addEventListener("click", function () {
        busy = false; grabbing = false; if (bar) { bar.remove(); bar = null; } render();
      });
      return;
    }

    // Hand off to the worker (it creates the folder and owns the loop).
    grabIds(ids, { folderName: name });
  }

  // ── "Grab entire playlist": enumerate via the API, no scrolling needed ──
  async function startPlaylistGrab() {
    ensureStyle();
    if (channelFab) { channelFab.remove(); channelFab = null; }
    if (launcher) { launcher.remove(); launcher = null; }
    var listId = new URLSearchParams(location.search).get("list");
    if (!listId) { reportErr("No playlist id in this URL."); return; }
    var name = (document.title || "").replace(/ - YouTube$/, "").trim() || "Playlist";
    showStatus("Fetching “" + escHtml(name) + "” video list…");
    var list = null;
    try {
      list = await YT.listPlaylistVideos(listId, MAX_CAP, function (n) {
        showStatus("Fetching “" + escHtml(name) + "” video list… " + n + " found");
      });
    } catch (e) { log("playlist enumeration failed:", e); }
    if (!list || !list.length) {
      ensureBar().innerHTML = '<span class="yttg-msg">Couldn\'t list this playlist ' +
        '(private or empty?).</span><button id="yttg-close">Close</button>';
      bar.querySelector("#yttg-close").addEventListener("click", function () {
        busy = false; grabbing = false; if (bar) { bar.remove(); bar = null; } render();
      });
      return;
    }
    grabIds(list.map(function (v) { return v.videoId; }), { folderName: name });
  }

  function pageDownload(name, text) {
    var blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    var u = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = u; a.download = name + ".txt";
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(u);
  }

  // ── Keep checkboxes on infinite-scroll / SPA navigation ──
  // Throttled: YouTube mutates the DOM constantly; re-scanning on every burst
  // would drag the page down. One pass per 250ms is plenty.
  var moScheduled = false;
  var mo = new MutationObserver(function () {
    if (!active || moScheduled) return;
    moScheduled = true;
    setTimeout(function () { moScheduled = false; if (active) decorate(); }, 250);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });

  window.addEventListener("yt-navigate-finish", function () {
    // New page (SPA nav, e.g. opening a different channel). If a PREVIOUS grab's
    // result bar is still up (busy but not actively grabbing), clear it so the
    // new page gets a fresh selector + "Grab entire channel" button. Without
    // this, busy stays true and render() suppresses the button on every channel
    // you open after your first grab.
    setTimeout(function () {
      if (busy && !grabbing) { busy = false; if (bar) { bar.remove(); bar = null; } }
      if (active) decorate();
      render();
    }, 300);
  });

  // Popup can ask us to jump straight into selection mode.
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg && msg.action === "enterSelectMode") {
      ensureStyle();
      setActive(true);
      sendResponse({ ok: true });
      return false;
    }
    if (msg && msg.action === "grabEntireChannel") {
      ensureStyle();
      showDepthChooser();
      sendResponse({ ok: true });
      return false;
    }
    if (msg && msg.action === "pingSelect") { sendResponse({ ready: true }); return false; }
  });

  // Initial paint.
  ensureStyle();
  render();

  // If a batch grab is already running in the worker (e.g. this tab was
  // reloaded, or we just navigated here), re-attach the live progress bar.
  if (contextValid()) {
    chrome.runtime.sendMessage({ action: "getGrabStatus" }).then(function (job) {
      if (job && job.running) { busy = true; pollJob(); }
    }).catch(function () {});
  }

  // Resume a channel grab after we navigated to the Videos tab.
  try {
    if (sessionStorage.getItem("yttg_channelGrab") === "1" && isChannelVideosTab()) {
      sessionStorage.removeItem("yttg_channelGrab");
      var resumeCap = parseInt(sessionStorage.getItem("yttg_cap") || "", 10) || CHANNEL_CAP;
      try { sessionStorage.removeItem("yttg_cap"); } catch (e) {}
      busy = true;
      log("resuming channel grab after navigation, cap=", resumeCap);
      setTimeout(function () { startChannelGrab(resumeCap).catch(reportErr); }, 1200); // let the grid render first
    }
  } catch (e) {}
})();
