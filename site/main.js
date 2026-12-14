/* Shelf site — resolves download buttons to the latest GitHub release.
   Static, no build step.

   Buttons point at a same-origin path (/download/<asset>) that Netlify
   redirects to the GitHub release asset. Because the link is same-origin, the
   `download` attribute applies and GitHub also sends Content-Disposition:
   attachment — so the file downloads and the page never navigates away.
   If the GitHub API is unreachable the baked-in fallback names still work. */
(function () {
  "use strict";

  var REPO = "Bryce14104/Local-Media-Manager";
  var API = "https://api.github.com/repos/" + REPO + "/releases/latest";
  var CACHE_KEY = "shelf-latest-release";
  var CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours

  // Match release assets by filename suffix only — the version inside the
  // filenames does not always track the tag.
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
      key = /x86|intel|amd64/.test(arch) ? "macos-x64" : "macos-arm64";
    } else if (os === "windows") {
      key = "windows";
    } else if (os === "linux") {
      key = "linux";
    }
    return { os: os, key: key };
  }

  function resolve(assets) {
    var names = {};
    Object.keys(MATCHERS).forEach(function (key) {
      var match = assets.filter(function (a) { return MATCHERS[key](a.name); })[0];
      if (match) names[key] = match.name;
    });
    return names;
  }

  function highlightDetected() {
    var det = detect();
    if (!det.key) return det;
    var target = document.querySelector('[data-download="' + det.key + '"]');
    if (target && target.classList.contains("dl-item")) {
      target.classList.add("detected");
      if (!target.querySelector(".dl-badge")) {
        var badge = document.createElement("span");
        badge.className = "dl-badge";
        badge.textContent = "Your system";
        target.insertBefore(badge, target.querySelector(".dl-arrow"));
      }
      var hero = document.querySelector('[data-download="auto"]');
      var fallbackHref = target.getAttribute("href");
      if (hero && fallbackHref && hero.getAttribute("href") === "#download") {
        hero.setAttribute("href", fallbackHref);
        hero.setAttribute("download", "");
      }
    }
    var label = document.getElementById("hero-download-label");
    if (label) {
      var names2 = { macos: "macOS", windows: "Windows", linux: "Linux" };
      if (names2[det.os]) label.textContent = "Download for " + names2[det.os];
    }
    return det;
  }

  function apply(names) {
    var det = highlightDetected();
    Array.prototype.forEach.call(document.querySelectorAll("[data-download]"), function (node) {
      var key = node.getAttribute("data-download");
      var name = key === "auto" ? (det.key && names[det.key]) : names[key];
      if (name) {
        node.setAttribute("href", "/download/" + name);
        node.setAttribute("download", "");
      }
    });
  }

  function readCache() {
    try {
      var raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || Date.now() - parsed.at > CACHE_TTL) return null;
      return parsed.names;
    } catch (e) { return null; }
  }

  function writeCache(names) {
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), names: names })); }
    catch (e) { /* ignore */ }
  }

  function load() {
    highlightDetected();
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
        var names = resolve(Array.isArray(release.assets) ? release.assets : []);
        if (Object.keys(names).length === 0) throw new Error("no matching assets");
        writeCache(names);
        apply(names);
      })
      .catch(function () {
        // Buttons keep their baked-in /download/ fallbacks from the HTML.
      })
      .finally(function () { if (timer) clearTimeout(timer); });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", load);
  } else {
    load();
  }
})();
