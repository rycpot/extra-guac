// Userscripts: reading a script's metadata block, which pages it runs on, and what it asks
// for. Shared by the background worker (bg-userscripts.js), the userscripts page and its editor,
// the install page and the popup.
(() => {
  // The keys that can appear more than once; the rest keep their first value.
  const LISTS = new Set(["match", "include", "exclude", "exclude-match", "grant", "connect", "require", "resource"]);

  // "// @key value" lines between "// ==UserScript==" and "// ==/UserScript==". Localized keys
  // (@name:fr) are kept as they are; the plain one is what's shown. Null when there's no block.
  function parseMeta(code) {
    const block = /\/\/[ \t]*==UserScript==[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\/\/[ \t]*==\/UserScript==/.exec(code || "");
    if (!block) return null;
    const raw = {};
    for (const line of block[1].split(/\r?\n/)) {
      const m = /^[ \t]*\/\/[ \t]*@([\w:.-]+)(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
      if (!m) continue;
      const key = m[1], value = m[2] ?? "";
      if (LISTS.has(key)) (raw[key] ||= []).push(value);
      else if (!(key in raw)) raw[key] = value;
    }
    const list = (k) => (raw[k] || []).filter(Boolean);
    const resources = list("resource").map((r) => /^(\S+)\s+(\S+)/.exec(r)).filter(Boolean).map(([, name, url]) => ({ name, url }));
    // context-menu: run only when picked from the right-click menu, never on its own.
    const runAt = { "document-start": "document_start", "document-body": "document_end", "document-end": "document_end", "document-idle": "document_idle", "context-menu": "context_menu" }[(raw["run-at"] || "").toLowerCase()] || "document_idle";
    return {
      name: raw.name || "", namespace: raw.namespace || "", version: raw.version || "", description: raw.description || "",
      author: raw.author || "", icon: raw.icon || raw.iconURL || raw.icon64 || raw.icon64URL || "",
      homepage: raw.homepage || raw.homepageURL || raw.website || raw.source || "", supportURL: raw.supportURL || "",
      updateURL: raw.updateURL || "", downloadURL: raw.downloadURL || raw.installURL || "",
      matches: list("match"), includes: list("include"), excludes: list("exclude"), excludeMatches: list("exclude-match"),
      grants: list("grant"), connects: list("connect"), requires: list("require"), resources,
      runAt, runAtRaw: raw["run-at"] || "", noframes: "noframes" in raw, injectInto: (raw["inject-into"] || "").toLowerCase(),
      sandbox: (raw.sandbox || "").toLowerCase(), unwrap: "unwrap" in raw,
    };
  }

  // ---- Which pages ----
  // A match pattern (scheme://host/path, "<all_urls>") as a regular expression. "*" as the scheme
  // is http and https; "*." before a host also covers the host itself. Null when it isn't one.
  function matchRegex(p) {
    if (p === "<all_urls>") return /^(https?|file|ftp):\/\//i;
    const m = /^(\*|https?|file|ftp|wss?):\/\/(\*|(?:\*\.)?[^/*]*)?(\/.*)$/i.exec(p);
    if (!m) return null;
    const [, scheme, host = "", path] = m;
    const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    const s = scheme === "*" ? "https?" : esc(scheme);
    const h = host === "*" ? "[^/]*" : host.startsWith("*.") ? `(?:[^/]*\\.)?${esc(host.slice(2))}` : esc(host);
    return new RegExp(`^${s}://${h}(?::\\d+)?${path.split("*").map(esc).join(".*")}$`, "i");
  }
  // Chrome only takes "proper" match patterns (no "*" inside a host, a known scheme).
  const nativeMatch = (p) => p === "<all_urls>" || /^(\*|https?|file|ftp):\/\/(\*|(?:\*\.)?[^/*:]+)?\/.*$/i.test(p);

  // @include / @exclude: /regex/flags, or a glob where "*" is anything and ".tld" any top-level
  // domain; one without "://" is matched against the whole address as is.
  function globRegex(p) {
    const re = /^\/(.*)\/([a-z]*)$/i.exec(p);
    if (re) { try { return new RegExp(re[1], re[2].replace(/[gy]/g, "") || "i"); } catch { return null; } }
    if (p === "*") return /^/;
    const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    const body = p.split("*").map((part) => esc(part).replace(/\\\.tld(?=\/|$)/gi, "\\.[a-z.]{2,}")).join(".*");
    return new RegExp(`^${body}$`, "i");
  }
  const toRegex = (p) => matchRegex(p) || globRegex(p);

  // Runs on url: one of @match or @include, and none of @exclude / @exclude-match. With neither
  // @match nor @include it runs everywhere.
  function urlAllowed(meta, url) {
    const bare = String(url).split("#")[0]; // match patterns don't see the #part
    const any = (list) => list.some((p) => { const mr = matchRegex(p); return mr ? mr.test(bare) : globRegex(p)?.test(url); });
    const ins = [...meta.matches, ...meta.includes];
    if (ins.length && !any(ins)) return false;
    return !any([...meta.excludes, ...meta.excludeMatches]);
  }

  // An @include or @exclude glob that means exactly what a match pattern would: one named host
  // (or every host on http and https), with "http*://" being both schemes. Null when it means
  // more or less than that (a "*." in the host, ".tld", a port, a regular expression, "*://*/…"
  // which also covers local files).
  function asMatch(p) {
    const m = /^(https?|http\*|\*):\/\/(\*|[^/*]+)(\/.*)$/i.exec(p);
    if (!m || /\.tld(\/|$)/i.test(p) || (m[1] === "*" && m[2] === "*")) return null;
    const out = `${m[1].toLowerCase() === "http*" ? "*" : m[1]}://${m[2]}${m[3]}`;
    return nativeMatch(out) ? out : null;
  }

  // What Chrome is asked to inject on: its own patterns where they say all of it, else every
  // page with the script itself checking the address first (filter: true).
  function registration(meta) {
    const inc = meta.includes.map(asMatch), exc = meta.excludes.map(asMatch);
    const matches = [...meta.matches, ...inc.filter(Boolean)];
    const excludeMatches = [...meta.excludeMatches, ...exc.filter(Boolean)];
    const native = inc.every(Boolean) && matches.length > 0 && matches.every(nativeMatch);
    const exNative = exc.every(Boolean) && excludeMatches.every(nativeMatch);
    return {
      matches: native ? matches : ["*://*/*", "file:///*"],
      excludeMatches: exNative ? excludeMatches : [],
      filter: !native || !exNative,
    };
  }

  // The sites a script names, short: hosts from its patterns ("all sites" for a catch-all).
  function sitesOf(meta) {
    const out = new Set();
    for (const p of [...meta.matches, ...meta.includes]) {
      if (p === "<all_urls>" || p === "*" || /^(\*|https?):\/\/\*\//.test(p)) return ["all sites"];
      const m = /^[^:]*:\/\/(?:\*\.)?([^/:]+)/.exec(p);
      if (m) out.add(m[1].replace(/^www\./, ""));
      else if (/^\/.*\/[a-z]*$/i.test(p)) out.add("pattern");
    }
    return out.size ? [...out] : ["all sites"];
  }

  // ---- What it asks for ----
  // The grants Extra Guac has, grouped the way the settings show them.
  const GRANTS = {
    storage: ["GM_getValue", "GM_setValue", "GM_deleteValue", "GM_listValues", "GM_getValues", "GM_setValues", "GM_deleteValues",
      "GM_addValueChangeListener", "GM_removeValueChangeListener", "GM.getValue", "GM.setValue", "GM.deleteValue", "GM.listValues",
      "GM.getValues", "GM.setValues", "GM.deleteValues", "GM.addValueChangeListener", "GM.removeValueChangeListener"],
    requests: ["GM_xmlhttpRequest", "GM.xmlHttpRequest", "GM.xmlhttpRequest"],
    styles: ["GM_addStyle", "GM_addElement", "GM.addStyle", "GM.addElement"],
    menu: ["GM_registerMenuCommand", "GM_unregisterMenuCommand", "GM.registerMenuCommand", "GM.unregisterMenuCommand"],
    downloads: ["GM_download", "GM.download"],
    notifications: ["GM_notification", "GM.notification"],
    tabs: ["GM_openInTab", "GM.openInTab"],
    clipboard: ["GM_setClipboard", "GM.setClipboard"],
    resources: ["GM_getResourceText", "GM_getResourceURL", "GM.getResourceText", "GM.getResourceUrl", "GM.getResourceURL"],
    window: ["window.close", "window.focus"],
    other: ["GM_info", "GM.info", "GM_log", "GM.log", "unsafeWindow", "none"],
  };
  const KIND = Object.fromEntries(Object.entries(GRANTS).flatMap(([k, list]) => list.map((g) => [g, k])));
  // In plain words, for the install page and the editor.
  const KIND_TEXT = {
    storage: "Save its own settings", requests: "Send requests to other sites, with your cookies", styles: "Add styles and elements to the page",
    menu: "Add commands to the Extra Guac menu", downloads: "Download files", notifications: "Show notifications", tabs: "Open new tabs",
    clipboard: "Copy to your clipboard", resources: "Use files it brings along", window: "Close its own tab or bring it to the front",
  };
  const kindsOf = (meta) => [...new Set(meta.grants.map((g) => KIND[g]).filter((k) => k && k !== "other"))];
  const unsupported = (meta) => meta.grants.filter((g) => !KIND[g]);
  // Where a script runs (bg-userscripts.js):
  // "page": in the page itself with no extra access, as the page's own scripts see it: @grant
  //   none, or only grants that need nothing from Extra Guac.
  // "bridge": in the page itself too, so unsafeWindow is the page's own window, with its GM
  //   functions reaching Extra Guac through a relay in a world of its own beside the page. For a
  //   script that asks for the page (@inject-into page, @sandbox raw, @sandbox JavaScript) or
  //   uses unsafeWindow.
  // "isolated": in a world of its own beside the page, which only shares the page's elements:
  //   @inject-into content, @sandbox DOM, and every other script with GM functions.
  const needsApi = (meta) => meta.grants.some((g) => !(KIND[g] === "other"));
  function mode(meta, code = "") {
    if (meta.injectInto === "content" || meta.sandbox === "dom") return "isolated";
    if (!needsApi(meta)) return "page";
    const body = String(code).replace(/\/\/[ \t]*==UserScript==[\s\S]*?==\/UserScript==/, "");
    if (meta.injectInto === "page" || meta.sandbox === "raw" || meta.sandbox === "javascript" || /\bunsafeWindow\b/.test(body)) return "bridge";
    return "isolated";
  }
  const inPage = (meta) => mode(meta) === "page";

  // "1.2.10" after "1.2.9"; text parts compare as text ("1.0beta" before "1.0").
  function compareVersions(a = "", b = "") {
    const pa = String(a).split(/[.-]/), pb = String(b).split(/[.-]/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] ?? "0", y = pb[i] ?? "0";
      const nx = /^\d+$/.test(x) ? Number(x) : NaN, ny = /^\d+$/.test(y) ? Number(y) : NaN;
      if (!Number.isNaN(nx) && !Number.isNaN(ny)) { if (nx !== ny) return nx < ny ? -1 : 1; continue; }
      const mx = /^(\d*)(.*)$/.exec(x), my = /^(\d*)(.*)$/.exec(y);
      if (Number(mx[1] || 0) !== Number(my[1] || 0)) return Number(mx[1] || 0) < Number(my[1] || 0) ? -1 : 1;
      if (mx[2] !== my[2]) return !mx[2] ? 1 : !my[2] ? -1 : mx[2] < my[2] ? -1 : 1;
    }
    return 0;
  }

  // Two scripts are the same script when both name and namespace are.
  const keyOf = (meta) => `${meta.namespace}\n${meta.name}`;

  // A newer copy asks for more than the one installed: grants, hosts it can send requests to,
  // or pages it runs on.
  function asksMore(oldMeta, newMeta) {
    // An empty @connect or @match/@include list means anywhere; fewer @exclude lines means more pages.
    const all = (list) => (list.length ? list : ["*"]);
    const more = (a, b) => b.some((x) => !a.includes(x)) || (b.includes("*") && !a.includes("*"));
    return more(oldMeta.grants, newMeta.grants) || more(all(oldMeta.connects), all(newMeta.connects))
      || more(all([...oldMeta.matches, ...oldMeta.includes]), all([...newMeta.matches, ...newMeta.includes]))
      || more([...newMeta.excludes, ...newMeta.excludeMatches], [...oldMeta.excludes, ...oldMeta.excludeMatches]);
  }

  // What may not work as the script expects, in plain words, so the list, the editor and the
  // install page can say so. requires: the files fetched for an installed script, by address.
  function limits(meta, code = "", requires = null) {
    const out = [];
    const bad = unsupported(meta);
    if (bad.length) out.push(`${bad.join(", ")} ${bad.length > 1 ? "aren't" : "isn't"} available here, so the parts that use ${bad.length > 1 ? "them" : "it"} stay off.`);
    if (mode(meta, code) === "isolated" && /\bunsafeWindow\b/.test(code)) {
      out.push("It uses unsafeWindow but asks to run apart from the page (@inject-into content or @sandbox DOM), so unsafeWindow is its own window: what the page's own scripts set on window isn't there.");
    }
    if (kindsOf(meta).includes("requests")) {
      const set = new Set();
      for (const m of code.matchAll(/headers\s*:\s*\{([^}]*)\}/g)) {
        // cookie, referer, user-agent and origin are set with a request rule (bg-userscripts.js).
        for (const h of m[1].matchAll(/["']?\b(host)\b["']?\s*:/gi)) set.add(h[1].toLowerCase());
      }
      if (set.size) out.push(`Its requests set ${[...set].join(", ")}, which Chrome doesn't let extensions change; ${set.size > 1 ? "those are" : "that's"} left out.`);
    }
    if (requires) {
      const missing = meta.requires.filter((u) => requires[u] == null);
      if (missing.length) out.push(`${missing.length > 1 ? "Files" : "A file"} it loads with @require couldn't be fetched: ${missing.join(", ")}.`);
    }
    return out;
  }

  // GitHub serves raw files (raw.githubusercontent.com) from a cache that keeps each copy up
  // to 5 minutes and ignores anything added to the address, so a version pushed a moment ago
  // can still come back as the one before. GitHub's API reads the file as it is now; without a
  // key it allows about 60 requests an hour per network, so it's only asked when a person is
  // waiting (install page, check now) and the file didn't come back newer. Null for other
  // addresses, and when the API refuses (rate limit, private repo, a branch with "/" in it).
  function githubApiUrl(url) {
    let u;
    try { u = new URL(url); } catch { return ""; }
    const parts = u.pathname.split("/").slice(1);
    if (u.host === "github.com" && ["raw", "blob"].includes(parts[2])) parts.splice(2, 1);
    else if (u.host !== "raw.githubusercontent.com") return "";
    if (parts[2] === "refs" && ["heads", "tags"].includes(parts[3])) parts.splice(2, 2);
    const [owner, repo, ref, ...path] = parts;
    if (!owner || !repo || !ref || !path.length || !path.at(-1)) return "";
    return `https://api.github.com/repos/${owner}/${repo}/contents/${path.join("/")}?ref=${ref}`;
  }
  async function githubLatest(url) {
    const api = githubApiUrl(url);
    if (!api) return null;
    try {
      const res = await fetch(api, { cache: "no-store", credentials: "omit", headers: { accept: "application/vnd.github.raw" } });
      return res.ok ? await res.text() : null;
    } catch { return null; }
  }

  globalThis.USM = { parseMeta, matchRegex, globRegex, urlAllowed, registration, sitesOf, GRANTS, KIND, KIND_TEXT, kindsOf, unsupported, limits, inPage, mode, compareVersions, keyOf, asksMore, githubApiUrl, githubLatest };
})();
