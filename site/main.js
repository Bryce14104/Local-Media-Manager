/* Shelf site — resolves download buttons to the latest GitHub release.
   Static, no build step. Falls back to the releases page if the API is
   unavailable or rate-limited, so no button is ever dead. */
(function () {
  "use strict";

  var REPO = "Bryce14104/Local-Media-Manager";
  var RELEASES = "https://github.com/" + REPO + "/releases/latest";
  var API = "https://api.github.com/repos/" + REPO + "/releases/latest";
  var CACHE_KEY = "shelf-latest-release";
  var CACHE_TTL = 15 * 60 * 1000; // 15 min

  // Match release assets by filename suffix only — the version inside the
  // filenames does not track the tag (e.g. Shelf_0.1.0_* under v0.1.1-beta).
  var MATCHERS = {
    "macos-arm64": function (n) { return /_aarch64\.dmg$/.test(n); },
    "macos-x64": function (n) { return /_x64\.dmg$/.test(n); },
    "windows": function (n) { return /_x64-setup\.exe$/.test(n); },
    "windows-msi": function (n) { return /_x64_en-US\.msi$/.test(n); },
    "linux": function (n) { return /_amd64\.AppImage$/.test(n); },
    "linux-deb": function (n) { return /_amd64\.deb$/.test(n); },
    "linux-rpm": function (n) { return /\.rpm$/.test(n); }
  };

  function detect() {
    var uaData = navigator.userAgentData || {};
    var platform = uaData.platform || navigator.platform || "";
    var ua = navigator.userAgent || "";
    var os = "unknown";
    if (/mac/i.test(platform) || /Mac OS X/i.test(ua)) os = "macos";
    else if (/win/i.test(platform) || /Windows/i.test(ua)) os = "windows";
    else if (/linux/i.test(platform) || /Linux/i.test(ua)) os = "linux";

    var key = null;
    if (os === "macos") {
      var arch = (uaData.architecture || "").toLowerCase();
      var intel = /x86|intel|amd64/.test(arch);
      key = intel ? "macos-x64" : "macos-arm64";
    } else if (os === "windows") {
      key = "windows";
    } else if (os === "linux") {
      key = "linux";
    }
    return { os: os, key: key };
  }

  function resolve(assets) {
    var out = {};
    Object.keys(MATCHERS).forEach(function (key) {
      var match = assets.filter(function (a) { return MATCHERS[key](a.name); })[0];
      if (match) out[key] = match.browser_download_url;
    });
    return out;
  }

  function apply(urls) {
    var nodes = document.querySelectorAll("[data-download]");
    Array.prototype.forEach.call(nodes, function (node) {
      var key = node.getAttribute("data-download");
      if (key === "auto") {
        var det = detect();
        if (det.key && urls[det.key]) node.setAttribute("href", urls[det.key]);
      } else if (urls[key]) {
        node.setAttribute("href", urls[key]);
      }
    });

    var det = detect();
    if (det.key) {
      var target = document.querySelector('[data-download="' + det.key + '"]');
      if (target && target.classList.contains("dl-item")) {
        target.classList.add("detected");
        if (!target.querySelector(".dl-badge")) {
          var badge = document.createElement("span");
          badge.className = "dl-badge";
          badge.textContent = "Your system";
          target.insertBefore(badge, target.querySelector(".dl-arrow"));
        }
      }
      var label = document.getElementById("hero-download-label");
      if (label) {
        var names = { macos: "macOS", windows: "Windows", linux: "Linux" };
        if (names[det.os]) label.textContent = "Download for " + names[det.os];
      }
    }
  }

  function readCache() {
    try {
      var raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || Date.now() - parsed.at > CACHE_TTL) return null;
      return parsed.urls;
    } catch (e) { return null; }
  }

  function writeCache(urls) {
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), urls: urls })); }
    catch (e) { /* ignore */ }
  }

  function load() {
    var cached = readCache();
    if (cached) { apply(cached); return; }

    var controller = "AbortController" in window ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 8000) : null;

    fetch(API, {
      headers: { Accept: "application/vnd.github+json" },
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error("GitHub API " + res.status);
        return res.json();
      })
      .then(function (release) {
        var assets = Array.isArray(release.assets) ? release.assets : [];
        var urls = resolve(assets);
        if (Object.keys(urls).length === 0) throw new Error("no matching assets");
        writeCache(urls);
        apply(urls);
      })
      .catch(function () {
        // Buttons already point at RELEASES from the HTML; just keep that.
      })
      .finally(function () { if (timer) clearTimeout(timer); });
  }

  // Ensure the fallback is always present even if an href was emptied.
  Array.prototype.forEach.call(document.querySelectorAll("[data-download]"), function (n) {
    if (!n.getAttribute("href")) n.setAttribute("href", RELEASES);
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", load);
  } else {
    load();
  }
})();
