// popup.js — uses shared helpers from core.js (window.YTTG).

var YT = window.YTTG;
var LIB = window.LIB;
var $ = function (id) { return document.getElementById(id); };
var currentData = null; // { title, url, segments }

function showCur(which) {
  ["cur-loading", "cur-unsupported", "cur-listing", "cur-success", "cur-error"].forEach(function (id) {
    $(id).classList.add("hidden");
  });
  $(which).classList.remove("hidden");
}

function isYouTubeListing(url) {
  if (!/^https:\/\/(www\.|m\.)?youtube\.com\//.test(url || "")) return false;
  if (/youtube\.com\/(watch|shorts)/.test(url)) return false;
  return true;
}

function safeName(title) {
  return "transcript_" + title.replace(/[^a-z0-9]/gi, "_")
    .replace(/_+/g, "_").slice(0, 60).toLowerCase().replace(/^_|_$/g, "");
}

function download(filename, text) {
  var blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = filename + ".txt";
  a.click();
  URL.revokeObjectURL(url);
}

// ── Tab switching ──
document.querySelectorAll(".tab").forEach(function (tab) {
  tab.addEventListener("click", function () {
    document.querySelectorAll(".tab").forEach(function (t) { t.classList.remove("active"); });
    document.querySelectorAll(".pane").forEach(function (p) { p.classList.remove("active"); });
    tab.classList.add("active");
    var pane = tab.getAttribute("data-pane");
    $("pane-" + pane).classList.add("active");
    if (pane === "library") renderLibrary();
  });
});

// ════════════════════════════════════════════════
// CURRENT VIDEO
// ════════════════════════════════════════════════
async function ensureContentScript(tabId) {
  try {
    var pong = await chrome.tabs.sendMessage(tabId, { action: "ping" });
    if (pong && pong.ready) return true;
  } catch (e) { /* not there yet */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["core.js", "content.js", "select.js"] });
    await new Promise(function (r) { setTimeout(r, 300); });
    return true;
  } catch (e) {
    return false;
  }
}

async function loadCurrent() {
  var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  var tab = tabs[0];

  if (!tab || !/youtube\.com\/(watch|shorts)/.test(tab.url || "")) {
    if (tab && isYouTubeListing(tab.url)) {
      showCur("cur-listing");
      $("selectPageBtn").onclick = async function () {
        await ensureContentScript(tab.id);
        try { await chrome.tabs.sendMessage(tab.id, { action: "enterSelectMode" }); } catch (e) {}
        window.close();
      };
      var isChannel = /youtube\.com\/(@|channel\/|c\/|user\/)/.test(tab.url);
      $("grabChannelBtn").classList.toggle("hidden", !isChannel);
      if (isChannel) {
        $("grabChannelBtn").onclick = async function () {
          await ensureContentScript(tab.id);
          try { await chrome.tabs.sendMessage(tab.id, { action: "grabEntireChannel" }); } catch (e) {}
          window.close();
        };
      }
    } else {
      showCur("cur-unsupported");
    }
    return;
  }

  showCur("cur-loading");
  await ensureContentScript(tab.id);

  var resp = null;
  for (var i = 0; i < 16; i++) {
    try {
      resp = await chrome.tabs.sendMessage(tab.id, { action: "getTranscript" });
      if (resp) break;
    } catch (e) {
      if (i === 2) { try { await ensureContentScript(tab.id); } catch (e2) {} }
    }
    await new Promise(function (r) { setTimeout(r, 500); });
  }

  if (!resp || !resp.success) {
    $("errMsg").textContent = (resp && resp.error) || "Could not read the transcript.";
    showCur("cur-error");
    return;
  }

  currentData = resp;
  $("mTitle").textContent = resp.title;
  $("mTitle").title = resp.title;
  $("mCount").textContent = YT.wordCount(resp.segments).toLocaleString() + " words";
  showCur("cur-success");

  // Auto-save to the library.
  try { await LIB.saveItem(resp); updateBadge(); } catch (e) {}
}

function buildFull() {
  var text = YT.segmentsToText(currentData.segments, $("tsToggle").checked);
  return currentData.title + "\n" + currentData.url + "\n\n" + text;
}

async function doCopy() {
  if (!currentData) return;
  try {
    await navigator.clipboard.writeText(buildFull());
  } catch (e) {
    var ta = document.createElement("textarea");
    ta.value = buildFull();
    document.body.appendChild(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
  var btn = $("copyBtn");
  var orig = btn.textContent;
  btn.textContent = "✓ Copied";
  btn.classList.add("done");
  setTimeout(function () { btn.textContent = orig; btn.classList.remove("done"); }, 1800);
}

function doDownload() {
  if (!currentData) return;
  download(safeName(currentData.title), buildFull());
}

// ════════════════════════════════════════════════
// PASTE URLS
// ════════════════════════════════════════════════
var batchResults = []; // { title, url, segments }

async function transcribeAll() {
  var lines = $("urlInput").value.split("\n");
  var ids = [];
  for (var i = 0; i < lines.length; i++) {
    var id = YT.extractVideoId(lines[i]);
    if (id && ids.indexOf(id) === -1) ids.push(id);
  }

  var results = $("results");
  if (ids.length === 0) {
    results.innerHTML =
      '<div class="result-item"><span class="result-title" style="color:#ff8080">' +
      'No valid YouTube links found.</span></div>';
    return;
  }

  var btn = $("transcribeBtn");
  btn.disabled = true;
  btn.textContent = "Working…";
  results.innerHTML = "";
  batchResults = [];

  // Create all rows up front, then process 3 at a time for speed.
  var rows = ids.map(function (id) {
    var div = document.createElement("div");
    div.className = "result-item";
    div.innerHTML =
      '<span class="result-title">Loading ' + id + '…</span>' +
      '<span class="result-status">⏳</span>';
    results.appendChild(div);
    return div;
  });

  async function handleOne(j) {
    var resp;
    try {
      resp = await chrome.runtime.sendMessage({ action: "transcribeVideoId", videoId: ids[j], fast: true });
    } catch (e) {
      resp = { success: false, error: String(e) };
    }

    var div = rows[j];
    var titleEl = div.querySelector(".result-title");
    var statusEl = div.querySelector(".result-status");

    if (resp && resp.success) {
      var item = { title: resp.title, url: resp.url, segments: resp.segments };
      batchResults.push(item);
      try { await LIB.saveItem(resp); } catch (e) {}
      titleEl.textContent = resp.title;
      titleEl.title = resp.title + " — " + YT.wordCount(resp.segments).toLocaleString() + " words";
      statusEl.outerHTML =
        '<button class="mini-btn" data-idx="' + (batchResults.length - 1) + '" data-act="copy">Copy</button>' +
        '<button class="mini-btn" data-idx="' + (batchResults.length - 1) + '" data-act="dl">.txt</button>';
    } else {
      titleEl.textContent = ids[j] + " — no transcript";
      statusEl.className = "result-status fail";
      statusEl.textContent = "✕";
    }
  }

  var cursor = 0;
  async function runner() {
    while (cursor < ids.length) { var j = cursor++; await handleOne(j); }
  }
  var runners = [];
  for (var r = 0; r < Math.min(3, ids.length); r++) runners.push(runner());
  await Promise.all(runners);

  // Wire per-item buttons.
  results.querySelectorAll(".mini-btn").forEach(function (b) {
    b.addEventListener("click", function () {
      var item = batchResults[parseInt(b.getAttribute("data-idx"), 10)];
      var text = item.title + "\n" + item.url + "\n\n" + YT.segmentsToText(item.segments, false);
      if (b.getAttribute("data-act") === "copy") {
        navigator.clipboard.writeText(text);
        b.textContent = "✓";
        setTimeout(function () { b.textContent = "Copy"; }, 1500);
      } else {
        download(safeName(item.title), text);
      }
    });
  });

  // "Copy all" / "Save all" when multiple succeeded.
  if (batchResults.length > 1) {
    function combined() {
      return batchResults.map(function (item) {
        return item.title + "\n" + item.url + "\n\n" + YT.segmentsToText(item.segments, false);
      }).join("\n\n" + "=".repeat(50) + "\n\n");
    }
    var bar = document.createElement("div");
    bar.className = "row";
    bar.style.marginTop = "8px";

    var copyAll = document.createElement("button");
    copyAll.className = "action";
    copyAll.textContent = "Copy all " + batchResults.length;
    copyAll.addEventListener("click", function () {
      navigator.clipboard.writeText(combined());
      copyAll.textContent = "✓ Copied all";
      setTimeout(function () { copyAll.textContent = "Copy all " + batchResults.length; }, 2000);
    });

    var saveAll = document.createElement("button");
    saveAll.className = "action secondary";
    saveAll.textContent = "Save all .txt";
    saveAll.addEventListener("click", function () {
      download("transcripts_" + batchResults.length, combined());
    });

    bar.appendChild(copyAll);
    bar.appendChild(saveAll);
    results.appendChild(bar);
  }

  btn.disabled = false;
  btn.textContent = "Get Transcripts";
  updateBadge();
}

// ════════════════════════════════════════════════
// LIBRARY
// ════════════════════════════════════════════════
var libState = { folder: "all", search: "", adding: false, pendingMoveId: null };

function relTime(ts) {
  if (!ts) return "";
  var s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  var m = Math.floor(s / 60); if (m < 60) return m + "m ago";
  var h = Math.floor(m / 60); if (h < 24) return h + "h ago";
  var d = Math.floor(h / 24); if (d < 7) return d + "d ago";
  return new Date(ts).toLocaleDateString();
}

function esc(s) {
  return (s || "").replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// Texts live under separate storage keys now — fetch on demand.
async function itemToText(item) {
  var text = await LIB.getText(item.id);
  return item.title + "\n" + item.url + "\n\n" + text;
}

async function updateBadge() {
  var items = await LIB.getItems();
  $("libBadge").textContent = items.length ? "(" + items.length + ")" : "";
}

async function renderLibrary() {
  var items = await LIB.getItems();
  var folders = await LIB.getFolders();
  var listEl = $("lib-list");

  // ── Folder chips ──
  var chipsEl = $("libFolders");
  function countIn(fid) {
    return items.filter(function (it) {
      return fid === "all" ? true : (fid === "none" ? !it.folderId : it.folderId === fid);
    }).length;
  }
  var chips = "";
  chips += chip("all", "All", countIn("all"), false);
  var uncat = countIn("none");
  if (uncat) chips += chip("none", "Uncategorized", uncat, false);
  folders.forEach(function (f) { chips += chip(f.id, f.name, countIn(f.id), true); });
  chipsEl.innerHTML = chips;
  if (libState.adding) {
    var inp = document.createElement("input");
    inp.id = "newFolderInput";
    inp.placeholder = "Folder name, Enter to add";
    inp.style.cssText = "flex:1;min-width:120px;background:var(--card);color:var(--text);" +
      "border:1px solid var(--accent);border-radius:999px;padding:4px 11px;font-size:11px;";
    chipsEl.appendChild(inp);
    inp.focus();
    inp.addEventListener("keydown", function (e) {
      if (e.key === "Enter") commitNewFolder(inp.value);
      else if (e.key === "Escape") { libState.adding = false; libState.pendingMoveId = null; renderLibrary(); }
    });
    inp.addEventListener("blur", function () {
      if (inp.value.trim()) commitNewFolder(inp.value);
      else { libState.adding = false; libState.pendingMoveId = null; renderLibrary(); }
    });
  } else {
    var add = document.createElement("span");
    add.className = "chip add";
    add.textContent = "+ New";
    add.addEventListener("click", function () { libState.adding = true; renderLibrary(); });
    chipsEl.appendChild(add);
  }

  function chip(id, name, count, deletable) {
    var active = libState.folder === id ? " active" : "";
    var x = deletable ? ' <span class="x" data-del="' + id + '">✕</span>' : "";
    return '<span class="chip' + active + '" data-folder="' + id + '">' +
      esc(name) + ' <span class="lib-meta">' + count + '</span>' + x + '</span>';
  }

  // Chip click handlers.
  chipsEl.querySelectorAll(".chip[data-folder]").forEach(function (c) {
    c.addEventListener("click", function (e) {
      if (e.target.hasAttribute("data-del")) {
        var did = e.target.getAttribute("data-del");
        LIB.deleteFolder(did).then(function () {
          if (libState.folder === did) libState.folder = "all";
          renderLibrary();
        });
        e.stopPropagation();
        return;
      }
      libState.folder = c.getAttribute("data-folder");
      renderLibrary();
    });
  });

  // ── Filter ──
  var q = libState.search.trim().toLowerCase();
  var shown = items.filter(function (it) {
    var inFolder = libState.folder === "all" ? true :
      (libState.folder === "none" ? !it.folderId : it.folderId === libState.folder);
    var match = !q || (it.title || "").toLowerCase().indexOf(q) !== -1;
    return inFolder && match;
  });

  // ── Summary + bulk state ──
  var size = await LIB.approxSize();
  $("libSummary").textContent = shown.length + " of " + items.length +
    " transcript" + (items.length === 1 ? "" : "s") + " • ~" + Math.max(1, Math.round(size / 1024)) + " KB stored";
  $("libCopyAll").disabled = !shown.length;
  $("libDownloadAll").disabled = !shown.length;
  $("libSaveFiles").disabled = !shown.length;
  window.__libShown = shown;     // used by bulk buttons
  window.__libFolders = folders; // used for the file-export folder label

  // ── List ──
  if (!shown.length) {
    listEl.innerHTML = '<div class="lib-empty">' +
      (items.length ? "No transcripts match this filter." :
        "No transcripts yet. Grab one from a video and it'll appear here.") + "</div>";
    return;
  }

  var folderOpts = function (sel) {
    var o = '<option value="">Uncategorized</option>';
    folders.forEach(function (f) {
      o += '<option value="' + f.id + '"' + (f.id === sel ? " selected" : "") + ">" + esc(f.name) + "</option>";
    });
    o += '<option value="__new__">＋ New folder…</option>';
    return o;
  };

  listEl.innerHTML = shown.map(function (it) {
    return '<div class="result-item lib-item" data-id="' + it.id + '">' +
      '<div class="lib-row1">' +
        '<span class="lib-title" title="' + esc(it.title) + '">' + esc(it.title) + '</span>' +
        '<span class="lib-meta">' + it.words.toLocaleString() + ' w · ' + relTime(it.savedAt) + '</span>' +
      '</div>' +
      '<div class="lib-row2">' +
        '<button class="mini-btn" data-act="copy">Copy</button>' +
        '<button class="mini-btn" data-act="dl">.txt</button>' +
        '<select data-act="move">' + folderOpts(it.folderId) + '</select>' +
        '<button class="del-btn" data-act="del" title="Delete">🗑</button>' +
      '</div>' +
    '</div>';
  }).join("");

  var byId = {};
  shown.forEach(function (it) { byId[it.id] = it; });

  listEl.querySelectorAll(".lib-item").forEach(function (row) {
    var id = row.getAttribute("data-id");
    var item = byId[id];
    row.querySelector('[data-act="copy"]').addEventListener("click", async function (b) {
      navigator.clipboard.writeText(await itemToText(item));
      var el = b.target; el.textContent = "✓"; setTimeout(function () { el.textContent = "Copy"; }, 1400);
    });
    row.querySelector('[data-act="dl"]').addEventListener("click", async function () {
      download(safeName(item.title), await itemToText(item));
    });
    row.querySelector('[data-act="del"]').addEventListener("click", function () {
      LIB.deleteItem(id).then(function () { updateBadge(); renderLibrary(); });
    });
    row.querySelector('[data-act="move"]').addEventListener("change", function (e) {
      var val = e.target.value;
      if (val === "__new__") {
        libState.adding = true;
        libState.pendingMoveId = id;
        renderLibrary();
        return;
      }
      LIB.moveItem(id, val || null).then(renderLibrary);
    });
  });
}

function commitNewFolder(name) {
  name = (name || "").trim();
  var pending = libState.pendingMoveId;
  libState.adding = false;
  libState.pendingMoveId = null;
  if (!name) { renderLibrary(); return; }
  LIB.addFolder(name).then(function (folder) {
    if (pending && folder) {
      return LIB.moveItem(pending, folder.id).then(function () {
        libState.folder = folder.id;
      });
    }
  }).then(renderLibrary);
}

async function libBulkText() {
  var shown = window.__libShown || [];
  var texts = await LIB.getTexts(shown.map(function (it) { return it.id; }));
  return shown.map(function (it) {
    return it.title + "\n" + it.url + "\n\n" + (texts[it.id] || "");
  }).join("\n\n" + "=".repeat(50) + "\n\n");
}

// ════════════════════════════════════════════════
// SELF-TEST — probes every grab tier in THIS browser and shows what works.
// ════════════════════════════════════════════════
var TIER_LABELS = {
  "direct": "Fast (anonymous API)",
  "watch": "Watch page (cookies)",
  "relay-api": "Page transcript API",
  "relay-player": "Page player",
  "pot": "Turbo (PO token)",
  "tabScrape": "Browser scrape"
};
var MODE_LABELS = {
  "direct": "Fast", "watch": "Watch page", "relay": "Page relay",
  "pot": "Turbo", "tabScrape": "Browser scrape"
};

// Bulk success/fail counts from the most recent grab job — shows when a tier
// passes the one-shot test but falls over in bulk.
function appendJobStats() {
  chrome.runtime.sendMessage({ action: "getDiag" }).then(function (d) {
    var js = d && d.jobStats;
    if (!js || !js.tierStats) return;
    var out = $("selfTestOut");
    if (!out || !out.innerHTML) return;
    var parts = Object.keys(js.tierStats).map(function (k) {
      var v = js.tierStats[k];
      return (MODE_LABELS[k] || k) + " ✓" + v.ok + (v.fail ? " ✗" + v.fail : "");
    });
    if (!parts.length) return;
    var div = document.createElement("div");
    div.innerHTML = "Last grab, in bulk: " + esc(parts.join(" · "));
    out.appendChild(div);
  }).catch(function () {});
}

function renderSelfTest(r) {
  var out = $("selfTestOut");
  if (!r || !r.results) {
    out.textContent = (r && r.error) ? ("Self-test error: " + r.error) :
      "Self-test didn't return — reload the extension and try again.";
    return;
  }
  var order = ["direct", "watch", "relay-api", "relay-player", "pot", "tabScrape"];
  var lines = order.filter(function (k) { return r.results[k]; }).map(function (k) {
    var v = r.results[k];
    return (v.ok ? "✅ " : "❌ ") + (TIER_LABELS[k] || k) +
      (v.ok ? " — " + (v.ms / 1000).toFixed(1) + "s" : (v.note ? " — " + v.note : ""));
  });
  var verdict = r.best
    ? "Best method: " + (TIER_LABELS[r.best] || r.best) + " — grabs will use it."
    : "⚠ Nothing works right now — YouTube has your IP caption-blocked (usually clears in 24–48h). Grabs will wait and auto-retry.";
  var age = r.at ? Math.round((Date.now() - r.at) / 60000) : 0;
  out.innerHTML = lines.map(esc).join("<br>") +
    '<br><b style="color:var(--text)">' + esc(verdict) + "</b>" +
    (age > 1 ? '<br><span>(tested ' + age + 'm ago)</span>' : "") +
    '<br><button class="mini-btn" id="copyReportBtn" style="margin-top:6px">Copy report</button>';
  $("copyReportBtn").addEventListener("click", function () {
    navigator.clipboard.writeText("YTTG self-test " + new Date(r.at || Date.now()).toISOString() +
      " " + JSON.stringify({ best: r.best, results: r.results }));
    this.textContent = "✓ Copied";
  });
}

async function runSelfTest() {
  var btn = $("selfTestBtn");
  btn.disabled = true;
  btn.textContent = "Testing… takes up to ~2 min, leave this open";
  var r = null;
  try { r = await chrome.runtime.sendMessage({ action: "selfTest" }); }
  catch (e) { r = { error: String((e && e.message) || e) }; }
  btn.disabled = false;
  btn.textContent = "🩺 Self-Test — which grab methods work?";
  renderSelfTest(r);
  appendJobStats();
}

// ── Init ──
document.addEventListener("DOMContentLoaded", function () {
  if (navigator.platform && navigator.platform.indexOf("Mac") === -1) {
    $("shortcutHint").textContent = "Ctrl+Shift+Y";
  }
  $("copyBtn").addEventListener("click", doCopy);
  $("dlBtn").addEventListener("click", doDownload);
  $("retryBtn").addEventListener("click", loadCurrent);
  $("transcribeBtn").addEventListener("click", transcribeAll);

  // Library controls.
  $("libSearch").addEventListener("input", function () {
    libState.search = this.value;
    renderLibrary();
  });
  $("libCopyAll").addEventListener("click", async function () {
    if ($("libCopyAll").disabled) return;
    navigator.clipboard.writeText(await libBulkText());
    var b = $("libCopyAll"); b.textContent = "✓ Copied all";
    setTimeout(function () { b.textContent = "Copy all"; }, 1800);
  });
  $("libDownloadAll").addEventListener("click", async function () {
    if ($("libDownloadAll").disabled) return;
    var shown = window.__libShown || [];
    var label = libState.folder === "all" ? "library" :
      (libState.folder === "none" ? "uncategorized" : "folder");
    download("transcripts_" + label + "_" + shown.length, await libBulkText());
  });
  $("libSaveFiles").addEventListener("click", async function () {
    if ($("libSaveFiles").disabled) return;
    var shown = window.__libShown || [];
    var b = $("libSaveFiles");
    b.textContent = "Saving…";
    var label = libState.folder === "all" ? "library" :
      (libState.folder === "none" ? "uncategorized" : (function () {
        var f = (window.__libFolders || []).find(function (x) { return x.id === libState.folder; });
        return f ? f.name : "folder";
      })());
    var r = await chrome.runtime.sendMessage({
      action: "exportFiles",
      ids: shown.map(function (it) { return it.id; }),
      folderName: label
    });
    b.textContent = "✓ " + ((r && r.saved) || 0) + " files";
    setTimeout(function () { b.textContent = "Save 1 file each"; }, 2500);
  });

  $("selfTestBtn").addEventListener("click", runSelfTest);
  // Show the last probe result on open (the worker caches it), so a test
  // finished after the popup closed isn't lost.
  chrome.runtime.sendMessage({ action: "getDiag" }).then(function (d) {
    if (d && d.diag && d.diag.results) {
      renderSelfTest({ at: d.diag.at, best: d.diag.best, results: d.diag.results });
      appendJobStats();
    }
  }).catch(function () {});

  updateBadge();
  loadCurrent();
});
