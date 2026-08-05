// library.js — persistent transcript library (chrome.storage.local).
// Loaded in the popup and the background worker. Exposes a global `LIB`.
//
// Storage layout (v2 — split so 100+ long transcripts never live in one blob
// that gets fully re-serialized on every save):
//   yttg_meta    -> { [videoId]: { id, videoId, title, url, words, savedAt, folderId } }
//   yttg_t_<id>  -> the transcript's plain text (no timestamps)
//   yttg_folders -> [ { id, name, createdAt } ]
// Legacy v1 (`yttg_items`, one blob with text inline) migrates automatically.

(function (root) {
  "use strict";

  var YT = root.YTTG; // from core.js (loaded first)
  var META_KEY = "yttg_meta";
  var FOLDERS_KEY = "yttg_folders";
  var TEXT_PREFIX = "yttg_t_";
  var LEGACY_ITEMS_KEY = "yttg_items";

  function getLocal(key, fallback) {
    return new Promise(function (resolve) {
      chrome.storage.local.get(key, function (res) {
        var v = res && res[key];
        resolve(v == null ? fallback : v);
      });
    });
  }
  function getLocalMany(keys) {
    return new Promise(function (resolve) {
      chrome.storage.local.get(keys, function (res) { resolve(res || {}); });
    });
  }
  function setLocal(obj) {
    return new Promise(function (resolve) {
      chrome.storage.local.set(obj, function () { resolve(); });
    });
  }
  function removeLocal(keys) {
    return new Promise(function (resolve) {
      chrome.storage.local.remove(keys, function () { resolve(); });
    });
  }

  // One-time migration from the v1 single-blob layout. Idempotent; runs at
  // most once per worker/popup instance and before any read or write.
  var migrationP = null;
  function ensureMigrated() {
    if (!migrationP) {
      migrationP = (async function () {
        var legacy = await getLocal(LEGACY_ITEMS_KEY, null);
        if (!legacy) return;
        var meta = await getLocal(META_KEY, {});
        var writes = {};
        Object.keys(legacy).forEach(function (id) {
          var it = legacy[id] || {};
          meta[id] = {
            id: id, videoId: it.videoId || id,
            title: it.title || "Untitled", url: it.url || "",
            words: it.words || 0, savedAt: it.savedAt || Date.now(),
            folderId: it.folderId || null
          };
          writes[TEXT_PREFIX + id] = it.text || "";
        });
        writes[META_KEY] = meta;
        await setLocal(writes);
        await removeLocal(LEGACY_ITEMS_KEY);
      })();
    }
    return migrationP;
  }

  async function getMeta() { await ensureMigrated(); return getLocal(META_KEY, {}); }
  function getFolders() { return ensureMigrated().then(function () { return getLocal(FOLDERS_KEY, []); }); }

  // All mutations run through this chain. Without it, concurrent saves (e.g.
  // a bulk channel grab doing several at once) race on read-modify-write and
  // silently drop transcripts.
  var writeChain = Promise.resolve();
  function serialize(fn) {
    var p = writeChain.then(fn, fn);
    writeChain = p.then(function () {}, function () {});
    return p;
  }

  // Return item metadata as a newest-first array. NOTE: no `.text` — fetch it
  // via getText/getTexts so the popup list never loads megabytes it won't show.
  async function getItems() {
    var map = await getMeta();
    return Object.keys(map).map(function (k) { return map[k]; })
      .sort(function (a, b) { return (b.savedAt || 0) - (a.savedAt || 0); });
  }

  async function getText(id) {
    await ensureMigrated();
    return getLocal(TEXT_PREFIX + id, "");
  }

  // Batched: one storage read for any number of ids. Returns { id: text }.
  async function getTexts(ids) {
    await ensureMigrated();
    if (!ids || !ids.length) return {};
    var res = await getLocalMany(ids.map(function (id) { return TEXT_PREFIX + id; }));
    var out = {};
    ids.forEach(function (id) { out[id] = res[TEXT_PREFIX + id] || ""; });
    return out;
  }

  function uid() {
    return "f_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
  }

  function videoIdFromResult(result) {
    return (result.videoId) ||
           (result.url && YT.extractVideoId(result.url)) ||
           ("noid_" + (result.title || "").slice(0, 40));
  }

  // Save (or update) a transcript result: { title, url, segments }.
  // Optional folderId files it directly; otherwise an existing item's folder
  // is preserved when re-grabbing the same video.
  function saveItem(result, folderId) {
    return serialize(async function () {
      if (!result || !result.success && !result.segments) return null;
      var segments = result.segments || [];
      if (!segments.length) return null;

      var map = await getMeta();
      var id = videoIdFromResult(result);
      var existing = map[id];

      var item = {
        id: id,
        videoId: id,
        title: result.title || "Untitled",
        url: result.url || "",
        words: YT.wordCount(segments),
        savedAt: Date.now(),
        folderId: folderId != null ? folderId : (existing ? (existing.folderId || null) : null)
      };
      map[id] = item;
      var writes = { [META_KEY]: map };
      writes[TEXT_PREFIX + id] = YT.segmentsToText(segments, false);
      await setLocal(writes);
      return item;
    });
  }

  function deleteItem(id) {
    return serialize(async function () {
      var map = await getMeta();
      delete map[id];
      await setLocal({ [META_KEY]: map });
      await removeLocal(TEXT_PREFIX + id);
    });
  }

  function moveItem(id, folderId) {
    return serialize(async function () {
      var map = await getMeta();
      if (map[id]) {
        map[id].folderId = folderId || null;
        await setLocal({ [META_KEY]: map });
      }
    });
  }

  function clearAll() {
    return serialize(async function () {
      var map = await getMeta();
      var textKeys = Object.keys(map).map(function (id) { return TEXT_PREFIX + id; });
      await setLocal({ [META_KEY]: {} });
      if (textKeys.length) await removeLocal(textKeys);
    });
  }

  // ── Folders ──
  function addFolder(name) {
    return serialize(async function () {
      name = (name || "").trim();
      if (!name) return null;
      var folders = await getFolders();
      // Reuse a same-named folder if it exists.
      var found = folders.find(function (f) { return f.name.toLowerCase() === name.toLowerCase(); });
      if (found) return found;
      var folder = { id: uid(), name: name, createdAt: Date.now() };
      folders.push(folder);
      await setLocal({ [FOLDERS_KEY]: folders });
      return folder;
    });
  }

  function renameFolder(id, name) {
    return serialize(async function () {
      name = (name || "").trim();
      if (!name) return;
      var folders = await getFolders();
      var f = folders.find(function (x) { return x.id === id; });
      if (f) { f.name = name; await setLocal({ [FOLDERS_KEY]: folders }); }
    });
  }

  // Delete a folder; its items become uncategorized (transcripts NOT deleted).
  function deleteFolder(id) {
    return serialize(async function () {
      var folders = await getFolders();
      folders = folders.filter(function (f) { return f.id !== id; });
      await setLocal({ [FOLDERS_KEY]: folders });

      var map = await getMeta();
      var changed = false;
      Object.keys(map).forEach(function (k) {
        if (map[k].folderId === id) { map[k].folderId = null; changed = true; }
      });
      if (changed) await setLocal({ [META_KEY]: map });
    });
  }

  // Actual stored size in bytes (for a friendly "N KB" display).
  function approxSize() {
    return ensureMigrated().then(function () {
      return new Promise(function (resolve) {
        try { chrome.storage.local.getBytesInUse(null, function (n) { resolve(n || 0); }); }
        catch (e) { resolve(0); }
      });
    });
  }

  root.LIB = {
    getItems: getItems,
    getText: getText,
    getTexts: getTexts,
    getFolders: getFolders,
    saveItem: saveItem,
    deleteItem: deleteItem,
    moveItem: moveItem,
    clearAll: clearAll,
    addFolder: addFolder,
    renameFolder: renameFolder,
    deleteFolder: deleteFolder,
    approxSize: approxSize
  };
})(typeof self !== "undefined" ? self : this);
