// background.js — service worker. Loads core.js for the shared logic.
// Handles: (1) the keyboard shortcut for the current video,
//          (2) transcribing pasted URLs (direct fetch, with a hidden-tab fallback).

importScripts("core.js", "library.js");
var YT = self.YTTG;
var LIB = self.LIB;

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// ── Hidden-tab fallback (only used if direct fetch fails) ──
function waitForTabComplete(tabId, timeoutMs) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; cleanup(); resolve(false); }
    }, timeoutMs || 20000);

    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        if (!done) { done = true; cleanup(); resolve(true); }
      }
    }
    function cleanup() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
    }
    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs.get(tabId, function (tab) {
      if (chrome.runtime.lastError) return;
      if (tab && tab.status === "complete" && !done) {
        done = true; cleanup(); resolve(true);
      }
    });
  });
}

async function ensureContentScript(tabId) {
  try {
    var pong = await chrome.tabs.sendMessage(tabId, { action: "ping" });
    if (pong && pong.ready) return true;
  } catch (e) { /* not there yet */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["core.js", "content.js", "select.js"] });
    await wait(300);
    return true;
  } catch (e) {
    return false;
  }
}

async function requestTranscript(tabId, retries) {
  retries = retries || 12;
  await ensureContentScript(tabId);
  for (var i = 0; i < retries; i++) {
    try {
      var resp = await chrome.tabs.sendMessage(tabId, { action: "getTranscript" });
      if (resp) return resp;
    } catch (e) {
      if (i === 2) { try { await ensureContentScript(tabId); } catch (e2) {} }
    }
    await wait(600);
  }
  return { success: false, error: "The page's transcript reader didn't respond." };
}

async function transcribeViaBackgroundTab(videoId) {
  var url = "https://www.youtube.com/watch?v=" + videoId;
  var tab;
  try {
    tab = await chrome.tabs.create({ url: url, active: false });
  } catch (e) {
    return { success: false, error: "Couldn't open a tab for " + videoId };
  }
  try {
    await waitForTabComplete(tab.id, 25000);
    await wait(1500);
    return await requestTranscript(tab.id, 14);
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch (e) {}
  }
}

// Pasted-URL path: fast direct fetch first, hidden tab only if that fails.
// `fast` mode (bulk grabs) never opens hidden tabs — several failures at once
// would spawn several tabs — and instead retries the direct fetch once.
async function transcribeVideoId(videoId, fast) {
  var result = await YT.transcribeByFetch(videoId);
  if (result && result.success) return result;
  if (fast) {
    // Definitive "no captions" can't improve, and hammering a 429 makes it
    // worse — the job loop handles pacing/requeueing for those.
    if (result && (result.noCaptions || result.rateLimited)) return result;
    await wait(500);
    var retry = await YT.transcribeByFetch(videoId);
    return (retry && retry.success) ? retry : (retry || result || { success: false, error: "No transcript found." });
  }
  // Direct fetch failed (rare) — let YouTube's own player do the work.
  var viaTab = await transcribeViaBackgroundTab(videoId);
  if (viaTab && viaTab.success) return viaTab;
  return result || viaTab || { success: false, error: "No transcript found." };
}

// ════════════════════════════════════════════════════════════════
// BATCH GRAB JOB — runs entirely in the service worker so it survives
// tab switching, navigation, closing the tab, and even a worker restart.
// The page/popup is only a live *view* that polls getGrabStatus.
// ════════════════════════════════════════════════════════════════
var JOB_KEY = "yttg_job";
var jobRunning = false;

function getJob() { return new Promise(function (r) { chrome.storage.local.get(JOB_KEY, function (o) { r(o[JOB_KEY] || null); }); }); }
function setJob(j) { return new Promise(function (r) { chrome.storage.local.set({ [JOB_KEY]: j }, r); }); }

// ── Capability memory. Jobs PROBE which grab tiers actually work right now
// (instead of escalating blindly through failures) and start in the fastest
// passing one. Results are cached briefly so repeat grabs skip the probe.
var DIAG_KEY = "yttg_diag";
var DIAG_LOG_KEY = "yttg_diag_log";
var PROBE_TTL = 10 * 60 * 1000;
var PROBE_VIDEO = "dQw4w9WgXcQ"; // known-captioned sample for self-tests

function getDiag() {
  return new Promise(function (r) {
    chrome.storage.local.get(DIAG_KEY, function (o) {
      var d = o[DIAG_KEY];
      r(d && Date.now() - d.at < PROBE_TTL ? d : null);
    });
  });
}
function setDiag(d) { return new Promise(function (r) { chrome.storage.local.set({ [DIAG_KEY]: d }, r); }); }

// Ring buffer of tier-failure reasons, readable via the popup Self-Test.
function diagLog(tier, note) {
  try {
    chrome.storage.local.get(DIAG_LOG_KEY, function (o) {
      var log = o[DIAG_LOG_KEY] || [];
      log.push({ at: Date.now(), tier: tier, note: String(note || "").slice(0, 200) });
      if (log.length > 50) log = log.slice(-50);
      chrome.storage.local.set({ [DIAG_LOG_KEY]: log });
    });
  } catch (e) {}
}

// MV3 kills an idle service worker after ~30s. A 30s alarm only *revives* it
// (interrupting the grab); to keep it ALIVE through long browser-scrape waits
// we must call a chrome API more often than every 30s. getPlatformInfo every
// 20s resets the idle timer — the documented keep-alive. The alarm stays as a
// belt-and-suspenders resurrector in case the worker dies anyway.
var keepAliveTimer = null;
function keepAlivePing() { try { chrome.runtime.getPlatformInfo(function () { void chrome.runtime.lastError; }); } catch (e) {} }
function ensureKeepAlive() {
  try { chrome.alarms.create("yttg-keepalive", { periodInMinutes: 0.5 }); } catch (e) {}
  if (keepAliveTimer == null) {
    try { keepAliveTimer = setInterval(keepAlivePing, 20000); } catch (e) {}
    keepAlivePing();
  }
}
function stopKeepAlive() {
  try { chrome.alarms.clear("yttg-keepalive"); } catch (e) {}
  if (keepAliveTimer != null) { try { clearInterval(keepAliveTimer); } catch (e) {} keepAliveTimer = null; }
}

async function startBatchGrab(videoIds, folderName) {
  var folderId = null;
  if (folderName) { try { var f = await LIB.addFolder(folderName); folderId = f && f.id; } catch (e) {} }

  // Skip videos already in the library — re-runs finish instantly and only
  // fetch what's actually missing. (They still count as ok/export.)
  var existing = {};
  try {
    (await LIB.getItems()).forEach(function (it) { existing[it.id] = it; });
  } catch (e) {}
  var remaining = [], already = [];
  videoIds.forEach(function (id) { (existing[id] ? already : remaining).push(id); });
  if (folderId) {
    // File the already-saved copies into this folder too.
    for (var i = 0; i < already.length; i++) {
      try { await LIB.moveItem(already[i], folderId); } catch (e) {}
    }
  }

  var job = {
    remaining: remaining,
    okIds: already.slice(), failIds: [],
    total: videoIds.length, done: already.length,
    folderId: folderId, folderName: folderName || null,
    probing: false, blockedAll: false,
    canceled: false, running: true, startedAt: Date.now(), lastActivity: Date.now()
  };
  await setJob(job);
  ensureKeepAlive();
  runJob(); // fire-and-forget; the loop owns the job
  return { started: true, total: job.total, skipped: already.length };
}

// Find any open YouTube tab (watch pages first — pot tokens live there).
async function findYouTubeTab() {
  try {
    var tabs = await chrome.tabs.query({ url: ["https://www.youtube.com/*", "https://m.youtube.com/*"] });
    if (!tabs || !tabs.length) return null;
    var watch = tabs.find(function (t) { return /\/watch\?/.test(t.url || ""); });
    var active = tabs.find(function (t) { return t.active; });
    return watch || active || tabs[0];
  } catch (e) { return null; }
}

// ── Tier 2: harvest a PO token from an open YouTube tab and probe it ──
async function harvestPotFromTab() {
  var tab = await findYouTubeTab();
  if (!tab) return null;
  if (!(await ensureContentScript(tab.id))) return null;
  try {
    var h = await chrome.tabs.sendMessage(tab.id, { action: "harvestPot" });
    return (h && h.pot) ? h : null;
  } catch (e) { return null; }
}

// Channel/listing pages carry no pot-signed caption URLs, so harvesting from
// the open tab fails during a channel grab — exactly when pot mode matters
// most. Fallback: open a throwaway hidden WATCH tab (its player response has
// pot-signed baseUrls), harvest, and close it.
async function harvestPotViaTempTab(videoId) {
  var tab = null;
  try {
    tab = await chrome.tabs.create({ url: "https://www.youtube.com/watch?v=" + videoId, active: false });
    try { await chrome.tabs.update(tab.id, { muted: true }); } catch (e) {}
    await waitForTabComplete(tab.id, 20000);
    await wait(1200);
    if (!(await ensureContentScript(tab.id))) return null;
    var h = await chrome.tabs.sendMessage(tab.id, { action: "harvestPot" });
    return (h && h.pot) ? h : null;
  } catch (e) {
    return null;
  } finally {
    if (tab) { try { await chrome.tabs.remove(tab.id); } catch (e) {} }
  }
}

// Try ONE video with the harvested pot. Returns {pot, visitorData, probeResult}
// only if it actually produced a transcript — otherwise null (skip the tier).
async function probePotMode(sampleId) {
  var h = await harvestPotFromTab();
  if (!h) h = await harvestPotViaTempTab(sampleId);
  if (!h) return null;
  try {
    var r = await YT.transcribeWithPot(sampleId, h.pot, h.visitorData);
    if (r && r.success) return { pot: h.pot, visitorData: h.visitorData, probeResult: r };
  } catch (e) {}
  return null;
}

// ── Tier 3: pool of (max 2) REUSED hidden tabs, SPA-navigated per video.
// Reuse + SPA navigation is 3-5x faster than the old create/close-per-video.
var tabPool = null;

function makeTabPool(size) {
  var tabs = [];        // { id, busy }
  var destroyed = false;
  async function acquire() {
    while (!destroyed) {
      var free = null;
      for (var i = 0; i < tabs.length; i++) { if (!tabs[i].busy) { free = tabs[i]; break; } }
      if (free) { free.busy = true; return free; }
      if (tabs.length < size) {
        var slot = { id: null, busy: true };
        tabs.push(slot);
        try {
          var tab = await chrome.tabs.create({ url: "https://www.youtube.com/", active: false });
          slot.id = tab.id;
          // muted: no audio leaks; autoDiscardable false: Memory Saver would
          // otherwise discard the hidden tab mid-scrape and kill its scripts.
          try { await chrome.tabs.update(tab.id, { muted: true, autoDiscardable: false }); } catch (e) {}
          return slot;
        } catch (e) {
          tabs = tabs.filter(function (t) { return t !== slot; });
          return null;
        }
      }
      await wait(150);
    }
    return null;
  }
  function release(slot) { slot.busy = false; }
  async function destroy() {
    destroyed = true;
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].id != null) { try { await chrome.tabs.remove(tabs[i].id); } catch (e) {} }
    }
    tabs = [];
  }
  return { acquire: acquire, release: release, destroy: destroy };
}

function destroyTabPool() {
  if (tabPool) { try { tabPool.destroy(); } catch (e) {} tabPool = null; }
}

function tabInfo(tabId) {
  return new Promise(function (r) {
    try { chrome.tabs.get(tabId, function (t) { r(chrome.runtime.lastError ? null : t); }); }
    catch (e) { r(null); }
  });
}

async function scrapeViaPool(videoId) {
  if (!tabPool) tabPool = makeTabPool(2);
  var slot = await tabPool.acquire();
  if (!slot || slot.id == null) return { success: false, error: "Couldn't open a scraper tab." };
  try {
    await chrome.tabs.update(slot.id, { url: "https://www.youtube.com/watch?v=" + videoId });
    // Generous: background tabs load slowly AND their content-script timers are
    // clamped to 1s, so a full load + panel scrape can legitimately take ~50s.
    var deadline = Date.now() + 75000;

    // 1) Wait for the tab to actually FINISH loading OUR video. The url gains
    // the videoId the instant tabs.update fires — scraping then hits a blank,
    // still-loading page and always fails. Wait for status:"complete" (SPA nav
    // can lag, so also require the url to match), then let the player settle.
    var loaded = false;
    while (Date.now() < deadline) {
      var t = await tabInfo(slot.id);
      if (!t) return { success: false, error: "Scraper tab was closed." };
      if ((t.url || "").indexOf(videoId) !== -1 && t.status === "complete") { loaded = true; break; }
      await wait(300);
    }
    if (!loaded) return { success: false, error: "Timed out loading " + videoId };
    await wait(1200);                        // let the player/description render
    try { await ensureContentScript(slot.id); } catch (e) {} // inject once, up front

    // 2) Ask the page for the transcript, RETRYING — the panel scrape needs a
    // few seconds to open and populate. Only a definitive noCaptions ends early.
    var lastFail = null;
    while (Date.now() < deadline) {
      try {
        var resp = await chrome.tabs.sendMessage(slot.id, { action: "getTranscript" });
        if (resp && resp.success) return resp;
        if (resp && resp.noCaptions) return resp;  // never improves — stop now
        if (resp) lastFail = resp;                  // transient — try again
      } catch (e) {
        try { await ensureContentScript(slot.id); } catch (e2) {}
      }
      await wait(700);
    }
    return lastFail || { success: false, error: "Timed out reading " + videoId };
  } finally {
    if (tabPool) tabPool.release(slot);
  }
}

// ── Relay tab: ONE YouTube page whose content script executes page-context
// fetches for any video (no per-video navigation, no DOM scraping). Prefer a
// tab the user already has open; otherwise open a single hidden one and reuse
// it. Only tabs WE created are ever closed.
var relayTabId = null;

async function ensureRelayTab() {
  var tab = await findYouTubeTab();
  if (tab && tab.id !== relayTabId && (await ensureContentScript(tab.id))) return tab.id;
  if (relayTabId != null) {
    var t = await tabInfo(relayTabId);
    if (t && (await ensureContentScript(relayTabId))) return relayTabId;
    relayTabId = null;
  }
  try {
    var created = await chrome.tabs.create({ url: "https://www.youtube.com/", active: false });
    relayTabId = created.id;
    try { await chrome.tabs.update(created.id, { muted: true, autoDiscardable: false }); } catch (e) {}
    await waitForTabComplete(created.id, 20000);
    await wait(500);
    if (await ensureContentScript(created.id)) return relayTabId;
  } catch (e) {}
  return null;
}

function destroyRelayTab() {
  if (relayTabId != null) { try { chrome.tabs.remove(relayTabId); } catch (e) {} relayTabId = null; }
}

async function relayTranscribe(videoId) {
  for (var attempt = 0; attempt < 2; attempt++) {
    var tabId = await ensureRelayTab();
    if (tabId == null) return { success: false, error: "No YouTube tab available to relay through." };
    try {
      var r = await chrome.tabs.sendMessage(tabId, { action: "fetchTranscriptById", videoId: videoId });
      if (r) return r;
    } catch (e) {
      // The tab was closed or navigated mid-request — retry once with a fresh one.
      if (tabId === relayTabId) relayTabId = null;
    }
    await wait(300);
  }
  return { success: false, error: "Relay tab didn't respond." };
}

async function relayProbeTier(tier, videoId) {
  var tabId = await ensureRelayTab();
  if (tabId == null) return { success: false, error: "no YouTube tab available" };
  try {
    return (await chrome.tabs.sendMessage(tabId, { action: "probeTier", tier: tier, videoId: videoId })) ||
           { success: false, error: "no response" };
  } catch (e) {
    return { success: false, error: String((e && e.message) || e) };
  }
}

// ── Capability probe: measure the tier matrix on sample videos IN THIS
// browser. Job path (full=false) stops at the fastest passing tier; the
// Self-Test (full=true) measures everything. Successful probe transcripts are
// returned in `banked` so a job can keep them instead of re-fetching.
// `exclude` skips tiers that passed a single-shot test but then failed in
// bulk — without it a flaky tier gets re-picked forever.
function tierToMode(t) {
  return (t === "relay-api" || t === "relay-player" || t === "relay-watch") ? "relay" : t;
}
function modeTiers(m) { return m === "relay" ? ["relay-api", "relay-player"] : [m]; }

async function runProbe(sampleIds, full, exclude) {
  var samples = (sampleIds || []).filter(Boolean);
  samples.push(PROBE_VIDEO);              // final known-captioned fallback
  exclude = exclude || [];
  var results = {};
  var banked = [];
  var potInfo = null;

  async function tryTier(tier, fn) {
    if (exclude.indexOf(tier) !== -1) {
      results[tier] = { ok: false, ms: 0, note: "skipped — failed in bulk during this job" };
      return false;
    }
    var t0 = Date.now();
    var r = null;
    for (var si = 0; si < samples.length; si++) {
      try { r = await fn(samples[si]); }
      catch (e) { r = { success: false, error: String((e && e.message) || e) }; }
      // A captionless SAMPLE says nothing about the tier — try the next one.
      if (!(r && r.noCaptions)) break;
    }
    var ok = !!(r && r.success);
    results[tier] = {
      ok: ok, ms: Date.now() - t0,
      note: ok ? "" : String((r && (r.error || "")) || "no response").slice(0, 120)
    };
    if (ok && r.segments) banked.push(r);
    if (!ok) diagLog(tier, results[tier].note);
    return ok;
  }

  function pickBest() {
    var pref = ["direct", "watch", "relay-api", "relay-player", "pot", "tabScrape"];
    for (var i = 0; i < pref.length; i++) {
      if (results[pref[i]] && results[pref[i]].ok) return pref[i];
    }
    return null;
  }

  async function finish() {
    var best = pickBest();
    await setDiag({ at: Date.now(), results: results, best: best, potInfo: potInfo });
    return { best: best, results: results, banked: banked, potInfo: potInfo };
  }

  // Stage 1: fast worker paths — anonymous first, then the cookie'd watch page
  // (pot-signed caption URLs; the FreeTube-style 429 bypass).
  var okDirect = await tryTier("direct", function (v) { return YT.transcribeByFetch(v); });
  if (okDirect && !full) return finish();
  var okWatch = await tryTier("watch", function (v) { return YT.transcribeViaWatchHtml(v, "include"); });
  if (okWatch && !full) return finish();

  // Stage 2: page-relay + pot tiers, in parallel.
  var potP = (async function () {
    if (exclude.indexOf("pot") !== -1) {
      results.pot = { ok: false, ms: 0, note: "skipped — failed in bulk during this job" };
      return;
    }
    var t0 = Date.now();
    var probe = await probePotMode(samples[0]);
    if (probe) {
      potInfo = { pot: probe.pot, visitorData: probe.visitorData };
      if (probe.probeResult) banked.push(probe.probeResult);
    }
    results.pot = { ok: !!probe, ms: Date.now() - t0, note: probe ? "" : "no pot harvested or pot-signed fetch failed" };
    if (!probe) diagLog("pot", results.pot.note);
  })();
  await Promise.all([
    tryTier("relay-api", function (v) { return relayProbeTier("relay-api", v); }),
    tryTier("relay-player", function (v) { return relayProbeTier("relay-player", v); }),
    potP
  ]);
  if (!full && pickBest()) return finish();

  // Stage 3: last resort — the slow but browser-real panel scrape.
  await tryTier("tabScrape", function (v) { return scrapeViaPool(v); });
  return finish();
}

// ── Single-video grab that uses the SAME tier engine as batch grabs. The
// pasted-URL box, the current-video popup fallback, and the keyboard shortcut
// all route through here, so a video that only works via watch/relay/browser
// mode grabs fine instead of dying on the anonymous 429. Runs one tier at a
// time (no bursts), preferring the last-known-good mode.
var singleInFlight = 0;

async function grabByMode(id, mode, potInfo) {
  if (mode === "watch") return await YT.transcribeViaWatchHtml(id, "include");
  if (mode === "relay") return await relayTranscribe(id);
  if (mode === "pot" && potInfo) return await YT.transcribeWithPot(id, potInfo.pot, potInfo.visitorData);
  if (mode === "tabScrape") return await scrapeViaPool(id);
  return await transcribeVideoId(id, false); // "direct" (+ its own bg-tab fallback)
}

async function bestEffortTranscribe(videoId) {
  singleInFlight++;
  ensureKeepAlive(); // may fall to browser scrape (multi-second) — hold the worker
  try {
    // 1) Fast anonymous path — instant when the IP isn't blocked.
    var r = await YT.transcribeByFetch(videoId);
    if (r && (r.success || r.noCaptions)) return r;

    // 2) Whatever the last probe found working (skips dead tiers immediately).
    var diag = await getDiag();
    if (diag && diag.best) {
      var viaBest = await grabByMode(videoId, tierToMode(diag.best), diag.potInfo);
      if (viaBest && (viaBest.success || viaBest.noCaptions)) return viaBest;
    }

    // 3) Full fallback chain, cheapest first — the unblockable panel scrape last.
    var chain = ["watch", "relay", "tabScrape"];
    for (var i = 0; i < chain.length; i++) {
      if (diag && tierToMode(diag.best) === chain[i]) continue; // already tried
      try {
        var res = await grabByMode(videoId, chain[i]);
        if (res && (res.success || res.noCaptions)) return res;
      } catch (e) {}
    }
    return r || { success: false, error: "No transcript found (all methods failed)." };
  } finally {
    singleInFlight--;
    // Tidy scraper/relay tabs once the last single grab finishes and no batch
    // job owns them.
    if (singleInFlight === 0) {
      getJob().then(function (j) {
        if (!j || !j.running) { destroyTabPool(); destroyRelayTab(); stopKeepAlive(); }
      });
    }
  }
}

async function runJob() {
  if (jobRunning) return;
  jobRunning = true;
  try {
    var job = await getJob();
    if (!job || !job.running) return;

    // Modes (probe-selected, fastest first):
    //   direct    — anonymous API fetches from the worker (~1s/video)
    //   cookie    — same, but caption GETs carry the user's session cookies
    //   relay     — page-context fetches through ONE YouTube tab (~1-1.5s/video;
    //               rides the real session, so it works while the IP is 429'd)
    //   pot       — harvested PO token + API caption URLs (~0.7s/video)
    //   tabScrape — pool of 2 hidden tabs, navigated per video (slowest, realest)
    var mode = job.mode || null;               // survive worker restarts in-mode
    var potInfo = job.potInfo || null;
    var throttleWaves = 0;
    var okStreak = 0;                          // consecutive OKs → raise the cap
    var lastProbeAt = 0;
    // Start gently — a big burst is exactly what trips YouTube's caption limit.
    var concurrency = 2;

    // Apply a probe result to this job: bank any transcripts the probe already
    // fetched, adopt the chosen mode (or the blocked-all idle state).
    async function adoptProbe(probe) {
      for (var i = 0; i < probe.banked.length; i++) {
        var b = probe.banked[i];
        var bid = b.url && YT.extractVideoId(b.url);
        if (bid && job.remaining.indexOf(bid) !== -1) {
          try { await LIB.saveItem(b, job.folderId); } catch (e) {}
          job.remaining = job.remaining.filter(function (x) { return x !== bid; });
          job.done++; job.okIds.push(bid);
        }
      }
      if (probe.potInfo) { potInfo = probe.potInfo; job.potInfo = potInfo; }
      mode = probe.best ? tierToMode(probe.best) : null;
      job.mode = mode;
      job.probing = false;
      job.blockedAll = !mode;
      if (!mode) job.nextProbeAt = Date.now() + 10 * 60 * 1000;
      job.lastActivity = Date.now();
      await setJob(job);
    }

    if (!mode) {
      var cached = await getDiag();
      if (cached && cached.best) {
        mode = tierToMode(cached.best);
        if (cached.potInfo) potInfo = cached.potInfo;
        job.mode = mode;
        await setJob(job);
      } else {
        job.probing = true; job.lastActivity = Date.now(); await setJob(job);
        lastProbeAt = Date.now();
        var probe = await runProbe(job.remaining.slice(0, 3), false, []);
        job = await getJob();
        if (!job || job.canceled) return;
        await adoptProbe(probe);
      }
    }

    async function grabOne(id) {
      if (mode === "direct") return await transcribeVideoId(id, true);
      if (mode === "watch") return await YT.transcribeViaWatchHtml(id, "include");
      if (mode === "relay") return await relayTranscribe(id);
      if (mode === "pot") return await YT.transcribeWithPot(id, potInfo.pot, potInfo.visitorData);
      return await scrapeViaPool(id);
    }

    while (true) {
      job = await getJob();
      if (!job || job.canceled || !job.remaining.length) break;
      job.attempts = job.attempts || {};

      // Nothing works right now (IP block) — idle and re-probe on a slow
      // clock instead of burning timeouts. The job self-heals when the block
      // lifts; the page bar explains what's happening.
      if (job.blockedAll || !mode) {
        if (Date.now() >= (job.nextProbeAt || 0)) {
          job.probing = true; job.badTiers = []; // fresh chance for every tier
          job.lastActivity = Date.now(); await setJob(job);
          lastProbeAt = Date.now();
          var p2 = await runProbe(job.remaining.slice(0, 3), false, []);
          job = await getJob();
          if (!job || job.canceled) break;
          await adoptProbe(p2);
          if (mode) { concurrency = 2; okStreak = 0; throttleWaves = 0; continue; }
        }
        job.lastActivity = Date.now(); // keep the watchdog calm while idle
        await setJob(job);
        await wait(25000);
        continue;
      }

      var batch = job.remaining.slice(0, concurrency);
      var settled = await Promise.all(batch.map(async function (id) {
        var res = await grabOne(id);
        if (res && res.success) { try { await LIB.saveItem(res, job.folderId); } catch (e) {} }
        return {
          id: id, ok: !!(res && res.success),
          noCaptions: !!(res && res.noCaptions),
          rateLimited: !!(res && res.rateLimited)
        };
      }));

      job = await getJob();
      if (!job) break;
      job.attempts = job.attempts || {};
      // Bulk success/failure per mode — surfaced in the Self-Test so a tier
      // that passes single-shot but fails in bulk is visible, not mysterious.
      job.tierStats = job.tierStats || {};
      var stats = job.tierStats[mode] = job.tierStats[mode] || { ok: 0, fail: 0 };
      var hitLimit = false;
      settled.forEach(function (s) {
        if (s.ok) stats.ok++; else if (!s.noCaptions) stats.fail++;
        job.remaining = job.remaining.filter(function (x) { return x !== s.id; });
        if (s.ok) { job.done++; job.okIds.push(s.id); okStreak++; return; }
        okStreak = 0;
        // A video with genuinely NO captions can never succeed — fail it now.
        if (s.noCaptions) { job.done++; job.failIds.push(s.id); return; }
        if (s.rateLimited) hitLimit = true;
        // Everything else is transient (throttle cooldown / page hiccup) and
        // succeeds on a later attempt — YouTube's caption limit is temporary.
        // Retry persistently rather than giving up. tabScrape is slow, so it
        // gets fewer tries; the fast modes retry a lot.
        var tries = (job.attempts[s.id] || 0) + 1;
        job.attempts[s.id] = tries;
        var cap = (mode === "tabScrape") ? 3 : 12;
        if (tries < cap) { job.remaining.push(s.id); return; }  // requeue, don't fail
        job.done++; job.failIds.push(s.id);
      });

      var anyOk = settled.some(function (s) { return s.ok; });
      // A whole wave failing with zero successes and only "transient" errors is
      // a block in disguise — YouTube often refuses with empty 200s or network
      // resets instead of a clean 429.
      var waveBlocked = !anyOk && settled.some(function (s) { return !s.ok && !s.noCaptions; });
      var reprobed = false;
      if (hitLimit || waveBlocked) {
        throttleWaves++;
        // A whole wave 429'd with ZERO successes is definitive — re-measure
        // immediately. Occasional failures with successes mixed in get patience.
        var reprobeThreshold = (hitLimit && !anyOk) ? 1 : 2;
        var probeGapOk = Date.now() - lastProbeAt > 60000 || throttleWaves >= 3;
        if (throttleWaves >= reprobeThreshold && probeGapOk) {
          // The chosen mode stopped working — measure what works NOW, and
          // EXCLUDE the tiers this job already saw fail in bulk (otherwise a
          // tier that passes one-shot probes but fails in bulk is re-picked
          // forever and the job never progresses).
          diagLog(mode, "mode stopped producing in bulk — re-probing without it");
          job.badTiers = job.badTiers || [];
          modeTiers(mode).forEach(function (t) {
            if (job.badTiers.indexOf(t) === -1) job.badTiers.push(t);
          });
          job.probing = true; job.lastActivity = Date.now(); await setJob(job);
          lastProbeAt = Date.now();
          var rp = await runProbe(job.remaining.slice(0, 3), false, job.badTiers);
          job = await getJob();
          if (!job || job.canceled) break;
          await adoptProbe(rp);
          throttleWaves = 0; okStreak = 0;
          job.attempts = {};                 // fresh tries in the new mode
          concurrency = 2;
          reprobed = true;
        } else {
          concurrency = 1;
        }
        job.throttled = true;
      } else if (anyOk) {
        throttleWaves = 0;
        job.throttled = false;
        // A fully clean wave rehabilitates previously-failed tiers.
        if (!settled.some(function (s) { return !s.ok && !s.noCaptions; })) job.badTiers = [];
      }
      job.mode = mode;
      job.pending = job.remaining.length;
      job.lastActivity = Date.now();
      await setJob(job);
      if (job.canceled) break;

      if ((hitLimit || waveBlocked) && !reprobed && mode !== "tabScrape") {
        // A genuine 429 deserves a real cooldown before the next wave.
        await wait(hitLimit ? Math.min(30000, 10000 * throttleWaves) : 2500);
      } else if (!hitLimit && !waveBlocked) {
        if (mode === "direct" || mode === "watch") {
          // Ramp up slowly, capped low, with a real gap between waves — being
          // gentle here is what keeps the IP-wide 429 from tripping at all.
          if (concurrency < 3 && okStreak >= 8) concurrency++;
          await wait(600);
        } else if (mode === "relay") {
          if (concurrency < 3 && okStreak >= 6) concurrency++;
          await wait(400);
        } else if (mode === "pot") {
          if (concurrency < 3) concurrency++;
          await wait(300);
        }
        // tabScrape paces itself (each scrape takes seconds).
      }
    }

    // One automatic retry pass over failures (sequential, mode-aware).
    // Skip in tabScrape mode — its failures are definitive, not transient.
    job = await getJob();
    if (job && !job.canceled && job.failIds.length && mode && mode !== "tabScrape") {
      var retryIds = job.failIds.slice();
      job.failIds = [];
      await setJob(job);
      for (var i = 0; i < retryIds.length; i++) {
        job = await getJob(); if (!job || job.canceled) break;
        var res = await grabOne(retryIds[i]);
        if (res && res.success) { try { await LIB.saveItem(res, job.folderId); } catch (e) {} job.okIds.push(retryIds[i]); }
        else { job.failIds.push(retryIds[i]); }
        job.lastActivity = Date.now();
        await setJob(job);
        await wait(500);
      }
    }

    job = await getJob();
    if (job) { job.running = false; job.finishedAt = Date.now(); await setJob(job); }
  } catch (e) {
    var j = await getJob();
    if (j) { j.running = false; j.error = String((e && e.message) || e); await setJob(j); }
  } finally {
    jobRunning = false;
    if (singleInFlight === 0) stopKeepAlive(); // a paste-URL grab may still need it
    destroyTabPool();
    destroyRelayTab();
  }
}

// Resume an interrupted job if the worker was revived mid-grab. Watchdog: if
// the loop claims to be running but hasn't touched the job in 2 minutes, it
// died with the old worker instance — force a restart so no job is a zombie.
async function resumeIfNeeded() {
  var job = await getJob();
  if (!job || !job.running || job.canceled) return;
  var stale = job.lastActivity && (Date.now() - job.lastActivity > 120000);
  if (jobRunning && stale) jobRunning = false;
  if (!jobRunning) { ensureKeepAlive(); runJob(); }
}

// Combined .txt / clipboard text for the current job's successful items.
async function exportJob() {
  var job = await getJob();
  if (!job) return { text: "", count: 0, folderName: null };
  var items = await LIB.getItems();
  var byId = {};
  items.forEach(function (i) { byId[i.id] = i; });
  var okItems = job.okIds.map(function (id) { return byId[id]; }).filter(Boolean);
  var texts = await LIB.getTexts(okItems.map(function (i) { return i.id; }));
  var parts = okItems.map(function (it) {
    return it.title + "\n" + it.url + "\n\n" + (texts[it.id] || "");
  });
  return {
    text: parts.join("\n\n" + "=".repeat(50) + "\n\n"),
    count: parts.length, folderName: job.folderName
  };
}

function slugName(s) {
  return (s || "untitled").replace(/[^a-z0-9]/gi, "_").replace(/_+/g, "_")
    .slice(0, 60).toLowerCase().replace(/^_|_$/g, "") || "untitled";
}

// One .md file per transcript into Downloads/transcripts/<folder>/ — lets a
// coding session read them straight from disk instead of one giant blob.
// data: URLs because MV3 service workers have no URL.createObjectURL.
async function exportFiles(ids, folderName) {
  var items = await LIB.getItems();
  var byId = {};
  items.forEach(function (i) { byId[i.id] = i; });
  var wanted = (ids && ids.length ? ids : items.map(function (i) { return i.id; }))
    .filter(function (id) { return byId[id]; });
  var texts = await LIB.getTexts(wanted);
  var dir = "transcripts/" + slugName(folderName || "library") + "/";
  var saved = 0;
  for (var i = 0; i < wanted.length; i++) {
    var it = byId[wanted[i]];
    var text = texts[wanted[i]];
    if (!text) continue;
    var md = "# " + it.title + "\n\n" + it.url + "\n\n" + text + "\n";
    try {
      await new Promise(function (resolve) {
        chrome.downloads.download({
          url: "data:text/markdown;charset=utf-8," + encodeURIComponent(md),
          filename: dir + slugName(it.title) + ".md",
          conflictAction: "uniquify",
          saveAs: false
        }, function () { void chrome.runtime.lastError; resolve(); });
      });
      saved++;
    } catch (e) {}
    if (i % 5 === 4) await wait(200); // don't slam the download queue
  }
  return { saved: saved, dir: "Downloads/" + dir.replace(/\/$/, "") };
}

chrome.alarms.onAlarm.addListener(function (a) {
  if (a.name === "yttg-keepalive") resumeIfNeeded();
});
chrome.runtime.onStartup.addListener(resumeIfNeeded);
resumeIfNeeded(); // on worker (re)load

// ── Messages from the popup ──
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (msg && msg.action === "startBatchGrab") {
    startBatchGrab(msg.videoIds || [], msg.folderName || null).then(sendResponse);
    return true;
  }
  if (msg && msg.action === "getGrabStatus") { getJob().then(sendResponse); return true; }
  if (msg && msg.action === "stopBatchGrab") {
    (async function () {
      var j = await getJob();
      if (j) { j.canceled = true; j.running = false; await setJob(j); }
      stopKeepAlive();
      destroyTabPool();
      destroyRelayTab();
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg && msg.action === "exportJob") { exportJob().then(sendResponse); return true; }
  // Full tier-matrix probe for the popup Self-Test. Always fresh (never cached).
  if (msg && msg.action === "selfTest") {
    (async function () {
      ensureKeepAlive(); // a full probe can run for a minute+ in browser mode
      try {
        var probe = await runProbe(null, true);
        sendResponse({ at: Date.now(), best: probe.best, results: probe.results });
      } catch (e) {
        sendResponse({ error: String((e && e.message) || e) });
      }
      // Tidy any tabs the probe opened, unless a job is using them.
      var j = await getJob();
      if (!j || !j.running) { destroyTabPool(); destroyRelayTab(); stopKeepAlive(); }
    })();
    return true;
  }
  if (msg && msg.action === "getDiag") {
    chrome.storage.local.get([DIAG_KEY, DIAG_LOG_KEY, JOB_KEY], function (o) {
      var j = o[JOB_KEY];
      sendResponse({
        diag: o[DIAG_KEY] || null,
        log: o[DIAG_LOG_KEY] || [],
        jobStats: j ? {
          mode: j.mode || null, tierStats: j.tierStats || null,
          okN: j.okIds ? j.okIds.length : 0, failN: j.failIds ? j.failIds.length : 0
        } : null
      });
    });
    return true;
  }
  if (msg && msg.action === "exportFiles") {
    exportFiles(msg.ids || null, msg.folderName || null)
      .then(sendResponse)
      .catch(function (e) { sendResponse({ saved: 0, error: String((e && e.message) || e) }); });
    return true;
  }
  if (msg && msg.action === "transcribeVideoId") {
    (async function () {
      try {
        sendResponse(await bestEffortTranscribe(msg.videoId));
      } catch (e) {
        sendResponse({ success: false, error: String((e && e.message) || e) });
      }
    })();
    return true; // async
  }
  // Same as above, but also save the result to the library (used by the
  // in-page multi-select and channel-grab flows).
  if (msg && msg.action === "transcribeAndSaveVideoId") {
    (async function () {
      try {
        var result = await bestEffortTranscribe(msg.videoId);
        if (result && result.success) {
          try { await LIB.saveItem(result, msg.folderId || null); } catch (e) {}
        }
        sendResponse(result);
      } catch (e) {
        sendResponse({ success: false, error: String((e && e.message) || e) });
      }
    })();
    return true; // async
  }
  // Create (or reuse) a library folder by name; returns the folder object.
  if (msg && msg.action === "ensureFolder") {
    (async function () {
      try { sendResponse(await LIB.addFolder(msg.name)); }
      catch (e) { sendResponse(null); }
    })();
    return true; // async
  }
});

// Log whether the shortcut is actually bound (visible in the service-worker
// console) — helps diagnose "shortcut didn't work".
function logCommands() {
  try {
    chrome.commands.getAll(function (cmds) {
      console.log("[YTTG] registered commands:", cmds);
      (cmds || []).forEach(function (c) {
        if (c.name === "grab-and-copy" && !c.shortcut) {
          console.warn("[YTTG] grab-and-copy has NO shortcut assigned. " +
            "Set one at chrome://extensions/shortcuts");
        }
      });
    });
  } catch (e) {}
}
chrome.runtime.onInstalled.addListener(logCommands);
chrome.runtime.onStartup.addListener(logCommands);

// ── Keyboard shortcut: grab the current video and copy to clipboard ──
chrome.commands.onCommand.addListener(async function (command) {
  if (command !== "grab-and-copy") return;

  var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  var tab = tabs[0];
  if (!tab) return;

  // Give feedback even off YouTube, so it's obvious the shortcut DID fire.
  if (!/youtube\.com\/(watch|shorts)/.test(tab.url || "")) {
    showToast(tab.id, "Open a YouTube video, then press the shortcut", false);
    return;
  }

  var result = await requestTranscript(tab.id, 14);
  if (!result || !result.success) {
    showToast(tab.id, result ? result.error : "No transcript", false);
    return;
  }

  // Auto-save the grabbed transcript to the library.
  try { await LIB.saveItem(result); } catch (e) {}

  var text = YT.segmentsToText(result.segments, false);
  var full = result.title + "\n" + result.url + "\n\n" + text;
  var words = text.split(/\s+/).filter(Boolean).length;

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: copyAndToast,
    args: [full, "✓ Copied " + words.toLocaleString() + " words", true]
  });
});

function showToast(tabId, message, ok) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: copyAndToast,
    args: [null, message, ok]
  });
}

// Injected into the page: optionally copy text, then show a toast.
function copyAndToast(textOrNull, message, ok) {
  if (textOrNull != null) {
    var ta = document.createElement("textarea");
    ta.value = textOrNull;
    ta.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    ta.remove();
  }
  var old = document.getElementById("__yt_tg_toast");
  if (old) old.remove();
  var d = document.createElement("div");
  d.id = "__yt_tg_toast";
  d.textContent = message;
  Object.assign(d.style, {
    position: "fixed", bottom: "24px", left: "50%",
    transform: "translateX(-50%)", background: ok ? "#2BCB95" : "#ff5555",
    color: ok ? "#000" : "#fff", padding: "12px 20px", borderRadius: "10px",
    fontSize: "14px", fontWeight: "600",
    fontFamily: "-apple-system,system-ui,sans-serif", zIndex: "2147483647",
    boxShadow: "0 8px 30px rgba(0,0,0,0.4)"
  });
  document.body.appendChild(d);
  setTimeout(function () { d.remove(); }, 2500);
}
