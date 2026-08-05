// core.js — shared transcript logic used by BOTH the content script (in the
// page) and the background service worker (for pasted URLs).
//
// Everything is hung off a single global, YTTG, so it works whether it's loaded
// as a content script (`window.YTTG`) or via importScripts in the worker
// (`self.YTTG`).
//
// Strategy summary (caption-based, first success wins):
//   1. Parse ytInitialPlayerResponse already in the page  (content script only)
//   2. InnerTube `player` ANDROID client  -> fresh, fetchable caption baseUrls
//   3. Fetch a caption baseUrl trying json3 -> srv3 -> raw XML
// The DOM transcript-panel scrape (strategy 4) lives in content.js since it
// needs the rendered page.

(function (root) {
  "use strict";

  // The public INNERTUBE web key. YouTube embeds a per-page key, but this one
  // has been stable for years and is used as a fallback when we can't scrape it.
  // NOT a secret: this is YouTube's own public web-client key, served in the
  // HTML of every youtube.com page load to every visitor. It carries no
  // account, billing, or ownership tie to this project — the same key is used
  // openly by yt-dlp and other public tools. (GitHub's secret scanner flags
  // it on pattern alone; the alert has been reviewed and dismissed as a false
  // positive — see repo Security tab.)
  var FALLBACK_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";

  // ──────────────────────────────────────────────────────────────
  // Small helpers
  // ──────────────────────────────────────────────────────────────
  function fmtTime(ms) {
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600); s -= h * 3600;
    var m = Math.floor(s / 60); s -= m * 60;
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return (h > 0 ? h + ":" + p(m) : m) + ":" + p(s);
  }

  function clean(t) { return (t || "").replace(/\s+/g, " ").trim(); }

  function decodeEntities(t) {
    if (!t) return "";
    return t
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&#39;/g, "'").replace(/&#34;/g, '"').replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(+d); });
  }

  // Page context (content script) sends cookies like the site itself does —
  // that's the always-working path for pot-signed caption URLs. The worker
  // stays anonymous: cookie-less API calls avoid logged-in bot checks.
  function defaultCreds() {
    return (typeof document !== "undefined") ? "include" : "omit";
  }

  // fetch with a hard timeout so one hung request can't stall a grab slot.
  async function fetchT(url, opts, timeoutMs) {
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      opts = Object.assign({}, opts, { signal: ctrl.signal });
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 12000);
    }
    try { return await fetch(url, opts); }
    finally { if (timer) clearTimeout(timer); }
  }

  function segmentsToText(segments, withTimestamps) {
    if (withTimestamps) {
      return segments.map(function (s) {
        return (s.time ? "[" + s.time + "] " : "") + s.text;
      }).join("\n");
    }
    return segments.map(function (s) { return s.text; }).join(" ");
  }

  function wordCount(segments) {
    return segmentsToText(segments, false).split(/\s+/).filter(Boolean).length;
  }

  function extractVideoId(str) {
    str = (str || "").trim();
    if (!str) return null;
    var m = str.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
            str.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/) ||
            str.match(/\/shorts\/([a-zA-Z0-9_-]{11})/) ||
            str.match(/\/embed\/([a-zA-Z0-9_-]{11})/) ||
            str.match(/\/live\/([a-zA-Z0-9_-]{11})/) ||
            str.match(/^([a-zA-Z0-9_-]{11})$/);
    return m ? m[1] : null;
  }

  // ──────────────────────────────────────────────────────────────
  // Pull a top-level JSON object that follows a given key out of a blob of
  // page/script text (e.g. "ytInitialPlayerResponse" or "INNERTUBE...").
  // Walks braces while ignoring braces inside strings.
  // ──────────────────────────────────────────────────────────────
  function extractJsonAfter(text, key) {
    var idx = text.indexOf(key);
    while (idx !== -1) {
      var braceStart = text.indexOf("{", idx);
      if (braceStart === -1) return null;
      var depth = 0, inStr = false, esc = false;
      for (var j = braceStart; j < text.length; j++) {
        var ch = text[j];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === "\\") esc = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              try { return JSON.parse(text.slice(braceStart, j + 1)); }
              catch (e) { break; } // malformed — try next occurrence of key
            }
          }
        }
      }
      idx = text.indexOf(key, idx + key.length);
    }
    return null;
  }

  function extractApiKey(text) {
    var m = text.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
    return m ? m[1] : FALLBACK_KEY;
  }

  // ──────────────────────────────────────────────────────────────
  // Caption track selection + parsing
  // ──────────────────────────────────────────────────────────────
  function getCaptionTracks(playerResponse) {
    try {
      var r = playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks;
      return Array.isArray(r) && r.length ? r : null;
    } catch (e) { return null; }
  }

  // Prefer a manual English track, then any manual track, then auto (asr),
  // then whatever's first. This is what makes auto-generated captions work.
  function pickTrack(tracks) {
    return tracks.find(function (t) { return /^en/.test(t.languageCode || "") && (t.kind || "") !== "asr"; }) ||
           tracks.find(function (t) { return (t.kind || "") !== "asr"; }) ||
           tracks.find(function (t) { return /^en/.test(t.languageCode || ""); }) ||
           tracks[0];
  }

  function parseJson3(data) {
    if (!data || !data.events) return null;
    var segs = [];
    data.events.forEach(function (ev) {
      if (!ev.segs) return;
      var text = clean(ev.segs.map(function (s) { return s.utf8 || ""; }).join(""));
      if (text) segs.push({ text: text, time: fmtTime(ev.tStartMs || 0) });
    });
    return segs.length ? segs : null;
  }

  // Parse YouTube's XML caption formats (raw timedtext or srv1/3).
  // No DOMParser in a service worker, so do it with a regex over <text> nodes.
  function parseXml(xml) {
    if (!xml) return null;
    var segs = [];
    var re = /<text[^>]*\bstart="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
    var m;
    while ((m = re.exec(xml)) !== null) {
      var startMs = Math.round(parseFloat(m[1]) * 1000) || 0;
      var raw = m[2].replace(/<[^>]+>/g, ""); // strip inline tags
      var text = clean(decodeEntities(raw));
      if (text) segs.push({ text: text, time: fmtTime(startMs) });
    }
    return segs.length ? segs : null;
  }

  // Fetch a single caption track, trying json3 -> srv3 -> raw in turn.
  // Returns { segments } on success, { rateLimited:true } on HTTP 429
  // (further format attempts would just burn more quota), or null.
  // `creds` optionally overrides the credentials mode ("omit"/"include") —
  // cookie-backed requests can pass while the anonymous quota is 429'd.
  async function fetchTrack(track, creds) {
    var base = track && track.baseUrl;
    if (!base) return null;
    base = base.replace(/&fmt=[^&]*/g, ""); // drop any pre-set format
    var sep = base.indexOf("?") === -1 ? "?" : "&";
    var attempts = [
      { url: base + sep + "fmt=json3", kind: "json" },
      { url: base + sep + "fmt=srv3",  kind: "xml" },
      { url: base,                      kind: "xml" }
    ];
    var emptyOk = false;
    for (var i = 0; i < attempts.length; i++) {
      try {
        var res = await fetchT(attempts[i].url, { credentials: creds || defaultCreds() }, 12000);
        if (res.status === 429) return { rateLimited: true };
        if (!res.ok) continue;
        var body = await res.text();
        if (!body) { emptyOk = true; continue; }
        var segs = attempts[i].kind === "json"
          ? parseJson3(JSON.parse(body))
          : parseXml(body);
        if (segs && segs.length) return { segments: segs };
      } catch (e) { /* try next format */ }
    }
    // An HTTP 200 with an EMPTY body is YouTube's way of refusing a caption URL
    // that lacks a PO token — practically a rate limit, so report it as one and
    // let the batch engine's escalation ladder climb to pot / browser mode.
    if (emptyOk) return { rateLimited: true };
    return null;
  }

  // Given a playerResponse, pick a track and fetch its transcript.
  // (Compat wrapper: returns a plain segments array or null.)
  async function transcriptFromPlayerResponse(pr) {
    var tracks = getCaptionTracks(pr);
    if (!tracks) return null;
    var r = await fetchTrack(pickTrack(tracks));
    return (r && r.segments) ? r.segments : null;
  }

  // ──────────────────────────────────────────────────────────────
  // Strategy 2: InnerTube `player` with the ANDROID client. Returns caption
  // baseUrls that usually bypass the PO-token gate. Works in page or worker.
  // ──────────────────────────────────────────────────────────────
  async function innertubePlayer(videoId, apiKey, visitorData) {
    var key = apiKey || FALLBACK_KEY;
    var client = {
      clientName: "ANDROID",
      clientVersion: "20.10.38",
      androidSdkVersion: 30,
      hl: "en",
      gl: "US"
    };
    if (visitorData) client.visitorData = visitorData;
    var headers = {
      "Content-Type": "application/json",
      "X-YouTube-Client-Name": "3",
      "X-YouTube-Client-Version": "20.10.38"
    };
    if (visitorData) headers["X-Goog-Visitor-Id"] = visitorData;
    try {
      var res = await fetchT(
        "https://www.youtube.com/youtubei/v1/player?key=" + encodeURIComponent(key),
        {
          method: "POST",
          headers: headers,
          body: JSON.stringify({ context: { client: client }, videoId: videoId }),
          credentials: "omit" // anonymous — avoids logged-in bot checks
        },
        12000
      );
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  // ──────────────────────────────────────────────────────────────
  // Channel enumeration via the InnerTube `browse` endpoint.
  // A channel UC<id> has an auto-generated uploads playlist UU<id>;
  // UULF<id> is the long-form-only variant (no Shorts). Browsing the playlist
  // returns 100 videos per page — enormously faster than scrolling the DOM.
  // ──────────────────────────────────────────────────────────────
  async function innertubeBrowse(payload, apiKey) {
    var key = apiKey || FALLBACK_KEY;
    var body = Object.assign({
      context: {
        client: { clientName: "WEB", clientVersion: "2.20250620.05.00", hl: "en", gl: "US" }
      }
    }, payload);
    try {
      var res = await fetchT(
        "https://www.youtube.com/youtubei/v1/browse?key=" + encodeURIComponent(key) + "&prettyPrint=false",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          credentials: "omit" // anonymous — avoids logged-in bot checks
        },
        12000
      );
      if (!res.ok) return null;
      return await res.json();
    } catch (e) { return null; }
  }

  // Collect every value stored under `key` anywhere in a nested response.
  // Deep-walking keeps this resilient to YouTube reshuffling the JSON layout.
  function deepCollect(node, key, out) {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) deepCollect(node[i], key, out);
      return out;
    }
    if (node[key]) out.push(node[key]);
    for (var k in node) {
      if (node[k] && typeof node[k] === "object") deepCollect(node[k], key, out);
    }
    return out;
  }

  function findContinuationToken(node) {
    var found = null;
    (function walk(n) {
      if (found || !n || typeof n !== "object") return;
      if (n.continuationCommand && n.continuationCommand.token) { found = n.continuationCommand.token; return; }
      if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i]); return; }
      for (var k in n) { if (n[k] && typeof n[k] === "object") walk(n[k]); }
    })(node);
    return found;
  }

  // Get the UC… channel id for any channel URL (@handle, /channel/, /c/, /user/).
  // IMPORTANT: the first `"channelId"` in the HTML is often a *related* channel,
  // not this one — `externalId` / itemprop / og:url are the page's own id.
  async function resolveChannelId(channelUrl) {
    if (/\/channel\/(UC[a-zA-Z0-9_-]{22})/.test(channelUrl)) {
      return channelUrl.match(/\/channel\/(UC[a-zA-Z0-9_-]{22})/)[1];
    }
    try {
      var res = await fetch(channelUrl, { credentials: "include" });
      if (!res.ok) return null;
      var html = await res.text();
      var m = html.match(/"externalId":"(UC[a-zA-Z0-9_-]{22})"/) ||
              html.match(/itemprop="identifier" content="(UC[a-zA-Z0-9_-]{22})"/) ||
              html.match(/property="og:url" content="https:\/\/www\.youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})"/) ||
              html.match(/"channelId":"(UC[a-zA-Z0-9_-]{22})"/);
      return m ? m[1] : null;
    } catch (e) { return null; }
  }

  // Pull [{videoId,title}] items out of one browse page. YouTube currently
  // serves playlists as `lockupViewModel` (new UI) but older layouts use
  // `playlistVideoRenderer` — accept both.
  function playlistItemsFromResponse(data) {
    var items = [];
    deepCollect(data, "playlistVideoRenderer", []).forEach(function (v) {
      var title = "";
      try { title = v.title.runs[0].text; } catch (e) {}
      if (v && v.videoId) items.push({ videoId: v.videoId, title: title });
    });
    deepCollect(data, "lockupViewModel", []).forEach(function (l) {
      if (!l || !l.contentId) return;
      if (l.contentType && l.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") return;
      var title = "";
      try { title = l.metadata.lockupMetadataViewModel.title.content || ""; } catch (e) {}
      items.push({ videoId: l.contentId, title: title });
    });
    return items;
  }

  // List up to `cap` videos of a playlist as [{videoId, title}], newest first.
  async function listPlaylistVideos(playlistId, cap, onProgress) {
    var out = [], seen = {};
    var data = await innertubeBrowse({ browseId: "VL" + playlistId });
    for (var page = 0; data && out.length < cap && page < 40; page++) {
      var vids = playlistItemsFromResponse(data);
      if (!vids.length) break;
      vids.forEach(function (v) {
        if (v.videoId && !seen[v.videoId]) { seen[v.videoId] = 1; out.push(v); }
      });
      if (onProgress) onProgress(Math.min(out.length, cap));
      if (out.length >= cap) break;
      var token = findContinuationToken(data);
      if (!token) break;
      data = await innertubeBrowse({ continuation: token });
    }
    return out.slice(0, cap);
  }

  // Enumerate a channel's uploads fast. Prefers long-form only (no Shorts),
  // falling back to the full uploads playlist.
  async function listChannelUploads(channelUrl, cap, onProgress) {
    var chId = await resolveChannelId(channelUrl);
    if (!chId) return null;
    var suffix = chId.slice(2);
    var vids = await listPlaylistVideos("UULF" + suffix, cap, onProgress); // videos only
    if (!vids || !vids.length) {
      vids = await listPlaylistVideos("UU" + suffix, cap, onProgress);     // everything
    }
    return vids && vids.length ? vids : null;
  }

  // ──────────────────────────────────────────────────────────────
  // InnerTube `get_transcript` — the endpoint YouTube's own transcript panel
  // calls, which never touches the rate-limited /api/timedtext. Anonymous
  // calls from the worker get "Precondition check failed" (verified live),
  // but from a real YouTube page (content script: page cookies + browser
  // attestation) it usually passes. Used as a page-context strategy that
  // self-verifies: if YouTube refuses, callers just fall through.
  // ──────────────────────────────────────────────────────────────
  // Cookie-bearing InnerTube POSTs from a logged-in session must carry an
  // `Authorization: SAPISIDHASH <ts>_<sha1(ts SAPISID origin)>` header or
  // Google rejects them. Only computable in page context (document.cookie
  // carries SAPISID — it's not httpOnly); returns null elsewhere/logged out.
  async function sapisidHash() {
    try {
      if (typeof document === "undefined" || !document.cookie) return null;
      var m = document.cookie.match(/(?:^|;\s*)SAPISID=([^;]+)/) ||
              document.cookie.match(/(?:^|;\s*)__Secure-3PAPISID=([^;]+)/);
      if (!m) return null;
      var ts = Math.floor(Date.now() / 1000);
      var data = new TextEncoder().encode(ts + " " + m[1] + " https://www.youtube.com");
      var digest = await crypto.subtle.digest("SHA-1", data);
      var hex = Array.prototype.map.call(new Uint8Array(digest), function (b) {
        return (b < 16 ? "0" : "") + b.toString(16);
      }).join("");
      return "SAPISIDHASH " + ts + "_" + hex;
    } catch (e) { return null; }
  }

  async function innertubeWeb(endpoint, payload) {
    var body = Object.assign({
      context: {
        client: { clientName: "WEB", clientVersion: "2.20250620.05.00", hl: "en", gl: "US" }
      }
    }, payload);
    var headers = { "Content-Type": "application/json" };
    var auth = await sapisidHash();
    if (auth) {
      headers["Authorization"] = auth;
      headers["X-Origin"] = "https://www.youtube.com";
    }
    try {
      var res = await fetchT(
        "https://www.youtube.com/youtubei/v1/" + endpoint + "?prettyPrint=false",
        {
          method: "POST",
          headers: headers,
          body: JSON.stringify(body),
          credentials: defaultCreds()
        },
        12000
      );
      if (!res.ok) return null;
      return await res.json();
    } catch (e) { return null; }
  }

  function findTranscriptParams(node) {
    var found = null;
    (function walk(n) {
      if (found || !n || typeof n !== "object") return;
      if (n.getTranscriptEndpoint && n.getTranscriptEndpoint.params) {
        found = n.getTranscriptEndpoint.params; return;
      }
      if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i]); return; }
      for (var k in n) { if (n[k] && typeof n[k] === "object") walk(n[k]); }
    })(node);
    return found;
  }

  // Returns {success,title,url,segments} or {success:false} — never claims
  // noCaptions (a refusal here says nothing about the video itself).
  async function transcribeViaGetTranscript(videoId) {
    var data = await innertubeWeb("next", { videoId: videoId });
    if (!data) return { success: false };
    var params = findTranscriptParams(data);
    if (!params) return { success: false };
    var tr = await innertubeWeb("get_transcript", { params: params });
    if (!tr) return { success: false };
    var segs = [];
    deepCollect(tr, "transcriptSegmentRenderer", []).forEach(function (s) {
      var text = "";
      try { text = s.snippet.runs.map(function (r) { return r.text || ""; }).join(""); } catch (e) {}
      text = clean(text);
      if (text) segs.push({ text: text, time: fmtTime(parseInt(s.startMs, 10) || 0) });
    });
    if (!segs.length) return { success: false };
    var title = "";
    try {
      var infos = deepCollect(data, "videoPrimaryInfoRenderer", []);
      if (infos.length) title = infos[0].title.runs.map(function (r) { return r.text; }).join("");
    } catch (e) {}
    return {
      success: true,
      title: clean(title) || ("Video " + videoId),
      url: "https://www.youtube.com/watch?v=" + videoId,
      segments: segs
    };
  }

  // ──────────────────────────────────────────────────────────────
  // WEB-client player from the CURRENT context. From a real page (cookies +
  // attested session) the returned caption baseUrls are usually pot-signed —
  // the credential that passes the anonymous timedtext rate limit. Reports
  // `potSigned` so probes can tell whether the session actually carried one.
  // ──────────────────────────────────────────────────────────────
  async function transcribeViaWebPlayer(videoId) {
    var pr = await innertubeWeb("player", { videoId: videoId });
    if (!pr) return { success: false, error: "WEB player request failed." };
    var title = titleFromPlayerResponse(pr);
    var tracks = getCaptionTracks(pr);
    if (!tracks) {
      return { success: false, noCaptions: true, error: "No captions available for this video." };
    }
    var track = pickTrack(tracks);
    var potSigned = !!extractPot(track.baseUrl || "");
    var r = await fetchTrack(track, defaultCreds());
    if (r && r.segments && r.segments.length) {
      return {
        success: true, potSigned: potSigned,
        title: title || ("Video " + videoId),
        url: "https://www.youtube.com/watch?v=" + videoId,
        segments: r.segments
      };
    }
    return {
      success: false, potSigned: potSigned,
      rateLimited: !!(r && r.rateLimited),
      error: "WEB player caption fetch failed" + (potSigned ? " (pot-signed)" : " (no pot)") + "."
    };
  }

  // ──────────────────────────────────────────────────────────────
  // Watch-page tier: GET the watch page itself (with cookies) and use ITS
  // embedded player response. Indistinguishable from opening the page in a
  // tab, and for attested sessions the caption baseUrls come pot-signed —
  // the credential that passes the anonymous timedtext 429 wall. This is
  // deliberately NOT skipped when other tiers report rate limiting.
  // ──────────────────────────────────────────────────────────────
  async function transcribeViaWatchHtml(videoId, creds) {
    var url = "https://www.youtube.com/watch?v=" + videoId;
    try {
      var res = await fetchT(url, { credentials: creds || "include" }, 15000);
      if (!res || !res.ok) {
        return { success: false, error: "Watch page HTTP " + (res ? res.status : "error") + "." };
      }
      var html = await res.text();
      var pr = extractJsonAfter(html, "ytInitialPlayerResponse");
      if (!pr) return { success: false, error: "No player response in watch page." };
      var title = titleFromPlayerResponse(pr);
      var tracks = getCaptionTracks(pr);
      if (!tracks) {
        return { success: false, noCaptions: true, error: "No captions available for this video." };
      }
      var track = pickTrack(tracks);
      var potSigned = !!extractPot(track.baseUrl || "");
      var r = await fetchTrack(track, creds || "include");
      if (r && r.segments && r.segments.length) {
        return {
          success: true, potSigned: potSigned,
          title: title || ("Video " + videoId), url: url, segments: r.segments
        };
      }
      return {
        success: false, potSigned: potSigned,
        rateLimited: !!(r && r.rateLimited),
        error: "Watch-page caption fetch failed" + (potSigned ? " (pot-signed)" : " (no pot)") + "."
      };
    } catch (e) {
      return { success: false, error: String((e && e.message) || e) };
    }
  }

  function titleFromPlayerResponse(pr) {
    try {
      var t = pr.videoDetails && pr.videoDetails.title;
      return t ? clean(t) : "";
    } catch (e) { return ""; }
  }

  // ──────────────────────────────────────────────────────────────
  // Worker-side end-to-end. FAST PATH FIRST: a single small InnerTube POST
  // (ANDROID client, no cookies) returns title + caption tracks — no need to
  // download the ~1 MB watch page per video. The page fetch is only a fallback.
  // Returns {success,title,url,segments} or {success:false,error,noCaptions}.
  // `noCaptions` means a player response was obtained and it definitively has
  // no caption tracks — retrying will never help.
  // ──────────────────────────────────────────────────────────────
  async function transcribeByFetch(videoId, creds) {
    var url = "https://www.youtube.com/watch?v=" + videoId;
    var title = "";
    var gotPlayerResponse = false;
    var sawTracks = false;
    var rateLimited = false;

    async function tryPr(pr) {
      if (!pr) return null;
      gotPlayerResponse = true;
      if (!title) title = titleFromPlayerResponse(pr) || "";
      var tracks = getCaptionTracks(pr);
      if (!tracks) return null;
      sawTracks = true;
      var r = await fetchTrack(pickTrack(tracks), creds);
      if (r && r.rateLimited) { rateLimited = true; return null; }
      return (r && r.segments) ? r.segments : null;
    }

    // 1) One cheap API call.
    var segs = await tryPr(await innertubePlayer(videoId, FALLBACK_KEY));
    if (segs && segs.length) {
      return { success: true, title: title || ("Video " + videoId), url: url, segments: segs };
    }

    // 2) Fallback: the watch page (embedded player response + per-page API key).
    //    Pointless while rate-limited — a fresh caption URL hits the same wall.
    if (!rateLimited) {
      try {
        var res = await fetchT(url, { credentials: "include" }, 15000);
        if (res && res.ok) {
          var html = await res.text();
          segs = await tryPr(extractJsonAfter(html, "ytInitialPlayerResponse"));
          if (segs && segs.length) {
            return { success: true, title: title || ("Video " + videoId), url: url, segments: segs };
          }
          var key = extractApiKey(html);
          if (key && key !== FALLBACK_KEY && !rateLimited) {
            segs = await tryPr(await innertubePlayer(videoId, key));
            if (segs && segs.length) {
              return { success: true, title: title || ("Video " + videoId), url: url, segments: segs };
            }
          }
        }
      } catch (e) { /* fall through */ }
    }

    var noCaptions = gotPlayerResponse && !sawTracks && !rateLimited;
    return {
      success: false,
      noCaptions: noCaptions,
      rateLimited: rateLimited,
      error: rateLimited
        ? "YouTube is rate-limiting caption downloads — will retry at a slower pace."
        : (noCaptions
            ? "No captions available for this video (no manual or auto-generated captions)."
            : (sawTracks
                ? "Couldn't download this video's captions — try again shortly."
                : "Couldn't reach YouTube for this video (network issue or throttling)."))
    };
  }

  // ──────────────────────────────────────────────────────────────
  // PO-token ("pot") support. The watch page's own player response carries
  // caption baseUrls signed with a pot — the credential that exempts caption
  // downloads from the anonymous /api/timedtext rate limit. The pot is bound
  // to the session (visitorData), not the video, so one harvested pot can be
  // appended to OTHER videos' caption URLs (sparams doesn't cover pot; this
  // is the same trick yt-dlp uses).
  // ──────────────────────────────────────────────────────────────
  function extractPot(text) {
    if (!text) return null;
    var m = text.match(/[?&]pot=([A-Za-z0-9_%-]{16,})/) ||
            text.match(/\\u0026pot=([A-Za-z0-9_%-]{16,})/) ||
            text.match(/"pot":"([A-Za-z0-9_%-]{16,})"/);
    return m ? m[1] : null;
  }

  // Transcribe using a harvested pot + visitorData pair. Cheap: one innertube
  // POST (unthrottled) + one pot-signed caption GET.
  async function transcribeWithPot(videoId, pot, visitorData) {
    var url = "https://www.youtube.com/watch?v=" + videoId;
    var ipr = await innertubePlayer(videoId, FALLBACK_KEY, visitorData || null);
    if (!ipr) return { success: false, error: "Couldn't reach YouTube for this video." };
    var title = titleFromPlayerResponse(ipr);
    var tracks = getCaptionTracks(ipr);
    if (!tracks) {
      return {
        success: false, noCaptions: true,
        error: "No captions available for this video (no manual or auto-generated captions)."
      };
    }
    var track = pickTrack(tracks);
    var potted = Object.assign({}, track, {
      baseUrl: track.baseUrl.replace(/&fmt=[^&]*/g, "") +
        "&pot=" + encodeURIComponent(pot) + "&c=WEB"
    });
    var r = await fetchTrack(potted);
    if (r && r.segments && r.segments.length) {
      return { success: true, title: title || ("Video " + videoId), url: url, segments: r.segments };
    }
    return {
      success: false,
      rateLimited: !!(r && r.rateLimited),
      error: "Pot-signed caption fetch failed."
    };
  }

  root.YTTG = {
    FALLBACK_KEY: FALLBACK_KEY,
    defaultCreds: defaultCreds,
    fetchT: fetchT,
    extractPot: extractPot,
    transcribeWithPot: transcribeWithPot,
    fmtTime: fmtTime,
    clean: clean,
    decodeEntities: decodeEntities,
    segmentsToText: segmentsToText,
    wordCount: wordCount,
    extractVideoId: extractVideoId,
    extractJsonAfter: extractJsonAfter,
    extractApiKey: extractApiKey,
    getCaptionTracks: getCaptionTracks,
    pickTrack: pickTrack,
    parseJson3: parseJson3,
    parseXml: parseXml,
    fetchTrack: fetchTrack,
    transcriptFromPlayerResponse: transcriptFromPlayerResponse,
    innertubePlayer: innertubePlayer,
    innertubeBrowse: innertubeBrowse,
    deepCollect: deepCollect,
    findContinuationToken: findContinuationToken,
    resolveChannelId: resolveChannelId,
    listPlaylistVideos: listPlaylistVideos,
    listChannelUploads: listChannelUploads,
    innertubeWeb: innertubeWeb,
    transcribeViaGetTranscript: transcribeViaGetTranscript,
    transcribeViaWebPlayer: transcribeViaWebPlayer,
    transcribeViaWatchHtml: transcribeViaWatchHtml,
    sapisidHash: sapisidHash,
    titleFromPlayerResponse: titleFromPlayerResponse,
    transcribeByFetch: transcribeByFetch
  };
})(typeof self !== "undefined" ? self : this);
