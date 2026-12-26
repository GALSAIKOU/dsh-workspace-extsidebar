/*
 * Standalone UI state (L2 Phase 2).
 *
 * Owns the external store hook, global preferences (same
 * `dsh.workspace-region.v1.prefs.v2` key domain, never the session-sidebar
 * keys) and the per-workspace tab model persisted under
 * `dsh.workspace-region.v1.<workspaceId>`.
 */
(function () {
  "use strict";

  var React = window.React;
  var useSyncExternalStore = React ? React.useSyncExternalStore : null;

  var PERSIST_PREFIX = "dsh.workspace-region.v1.";
  var PREFS_KEY = "dsh.workspace-region.v1.prefs.v2";
  var DIAG_KEY = "dsh.workspace-region.diag.v1";
  var TAB_TYPES = ["file", "changes", "git", "tasks", "terminal"];

  var DEFAULT_SEARCH_PREFS = {
    mode: "name",
    include: "",
    exclude: "",
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    includeHidden: false,
    respectGitignore: true,
    excludeVcsDirs: true,
    excludeNodeModules: true,
    excludeBinary: true,
    noFollowSymlinks: true,
    respectDotIgnore: true,
  };

  var DEFAULT_SHORTCUTS = {
    findInFile: "Ctrl+F",
    searchFiles: "Ctrl+Shift+F",
    goToLine: "Ctrl+G",
  };
  // Fourth-column background appearance, owned entirely by this plugin: the
  // column's own surface opacity (0–100; 100 = opaque, lower values composite
  // over the host page) and its own wallpaper source. Nothing here depends on
  // another plugin, on the embedding page's theme tokens, or on whether the
  // page itself reveals a wallpaper.
  var DEFAULT_APPEARANCE = {
    opacity: 100, // 0..100; 100 = opaque, <100 = translucent over the host page
    wallpaper: "page", // "page" | "custom" | "none"
    image: "",
    veil: 0,
  };
  var DEFAULT_TRANSLUCENT_OPACITY = 60;
  var APPEARANCE_IMAGE_MAX = 3 * 1024 * 1024;
  var MODIFIER_KEYS = { Control: true, Shift: true, Alt: true, Meta: true };
  var CODE_KEY_NAMES = {
    Slash: "/",
    Backslash: "\\",
    Comma: ",",
    Period: ".",
    Semicolon: ";",
    Quote: "'",
    BracketLeft: "[",
    BracketRight: "]",
    Minus: "-",
    Equal: "=",
    Backquote: "`",
    Space: "Space",
    Enter: "Enter",
    Escape: "Escape",
    Tab: "Tab",
    Backspace: "Backspace",
    Delete: "Delete",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    ArrowUp: "ArrowUp",
    ArrowDown: "ArrowDown",
    ArrowLeft: "ArrowLeft",
    ArrowRight: "ArrowRight",
  };

  var DEFAULT_PREFS = {
    theme: "system",
    lang: "zh",
    hiddenTypes: [],
    instRows: 1,
    wrapLines: true,
    autoEdit: false,
    autoSave: true,
    mdPreview: true,
    treeCompact: true,
    treeSort: { key: "name", dirsFirst: true },
    mdToc: false,
    shortcuts: { findInFile: "Ctrl+F", searchFiles: "Ctrl+Shift+F", goToLine: "Ctrl+G" },
    tortoise: { enabled: true, hidden: { svn: [], git: [] } },
    search: DEFAULT_SEARCH_PREFS,
    searchPresets: [],
    appearance: DEFAULT_APPEARANCE,
  };

  var SEARCH_PREF_KEYS = Object.keys(DEFAULT_SEARCH_PREFS);

  function shortcutKeyOf(event) {
    if (event === null || event === undefined) return "";
    if (CODE_KEY_NAMES[event.code] !== undefined) return CODE_KEY_NAMES[event.code];
    if (typeof event.code === "string" && /^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
    if (typeof event.code === "string" && /^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
    if (typeof event.code === "string" && /^F[0-9]{1,2}$/.test(event.code)) return event.code;
    if (typeof event.key === "string" && event.key !== "") {
      return event.key.length === 1 ? event.key.toUpperCase() : event.key;
    }
    return "";
  }

  function shortcutFromEvent(event) {
    if (event === null || event === undefined) return "";
    var key = shortcutKeyOf(event);
    if (key === "" || MODIFIER_KEYS[event.key] === true) return "";
    var parts = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    if (event.metaKey) parts.push("Meta");
    parts.push(key);
    return parts.join("+");
  }

  function normalizeShortcut(raw, fallback) {
    if (typeof raw !== "string") return fallback;
    var parts = raw.split("+").map(function (part) { return part.trim(); }).filter(function (part) { return part !== ""; });
    if (parts.length === 0) return fallback;
    var key = parts[parts.length - 1];
    var mods = {};
    for (var index = 0; index < parts.length - 1; index += 1) {
      var lower = parts[index].toLowerCase();
      if (lower === "ctrl" || lower === "control" || lower === "cmdorctrl" || lower === "primary") mods.ctrl = true;
      else if (lower === "alt" || lower === "option") mods.alt = true;
      else if (lower === "shift") mods.shift = true;
      else if (lower === "meta" || lower === "cmd" || lower === "command" || lower === "super") mods.meta = true;
      else return fallback;
    }
    if (key === "") return fallback;
    var ordered = [];
    if (mods.ctrl) ordered.push("Ctrl");
    if (mods.alt) ordered.push("Alt");
    if (mods.shift) ordered.push("Shift");
    if (mods.meta) ordered.push("Meta");
    ordered.push(key.length === 1 ? key.toUpperCase() : key);
    return ordered.join("+");
  }

  function shortcutMatches(event, binding) {
    var expected = normalizeShortcut(binding, "");
    if (expected === "") return false;
    var actual = shortcutFromEvent(event);
    return actual !== "" && actual === expected;
  }

  function createSource(initial) {
    var snapshot = initial;
    var listeners = new Set();
    return {
      getSnapshot: function () {
        return snapshot;
      },
      subscribe: function (listener) {
        listeners.add(listener);
        return function () {
          listeners.delete(listener);
        };
      },
      set: function (next) {
        if (next === snapshot) return;
        snapshot = next;
        listeners.forEach(function (listener) {
          listener();
        });
      },
    };
  }

  function useSource(source, selector) {
    var read = function () {
      return selector(source.getSnapshot());
    };
    return useSyncExternalStore(source.subscribe, read, read);
  }

  function textOf(value) {
    return typeof value === "string" ? value : "";
  }

  function normalizeSearchPrefs(raw) {
    var value = raw !== null && typeof raw === "object" ? raw : {};
    return {
      mode: value.mode === "content" ? "content" : "name",
      include: textOf(value.include),
      exclude: textOf(value.exclude),
      caseSensitive: value.caseSensitive === true,
      wholeWord: value.wholeWord === true,
      regex: value.regex === true,
      includeHidden: value.includeHidden === true,
      respectGitignore: value.respectGitignore !== false,
      excludeVcsDirs: value.excludeVcsDirs !== false,
      excludeNodeModules: value.excludeNodeModules !== false,
      excludeBinary: value.excludeBinary !== false,
      noFollowSymlinks: value.noFollowSymlinks !== false,
      respectDotIgnore: value.respectDotIgnore !== false,
    };
  }

  function sameSearchPrefs(left, right) {
    var a = normalizeSearchPrefs(left);
    var b = normalizeSearchPrefs(right);
    return SEARCH_PREF_KEYS.every(function (key) { return a[key] === b[key]; });
  }

  function normalizeSearchPresets(raw) {
    if (!Array.isArray(raw)) return [];
    var seen = new Set();
    var out = [];
    for (var index = 0; index < raw.length; index += 1) {
      var entry = raw[index];
      if (entry === null || typeof entry !== "object") continue;
      var name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (name === "" || seen.has(name)) continue;
      seen.add(name);
      var preset = normalizeSearchPrefs(entry);
      preset.name = name;
      out.push(preset);
    }
    return out;
  }

  /**
   * Workspace-search runtime state persisted with the workspace tabs. This is
   * the new framework's own shape (query, effective mode, matches/groups and
   * progress flags); it is not a compatibility layer for the legacy client's
   * `tabs.search` state.
   */
  function emptySearchState(mode) {
    return {
      version: 1,
      query: "",
      mode: mode === "content" ? "content" : "name",
      state: "idle",
      error: "",
      matches: [],
      groups: [],
      totalHits: 0,
      partial: false,
      truncated: false,
      running: false,
      stopped: false,
      matchCase: false,
      useRegex: false,
    };
  }

  /**
   * Normalize a workspace-relative search scope directory. Empty means the
   * whole workspace; forward slashes only, no leading/trailing slash, no `..`
   * segments, no drive letters or leading slash (the host re-validates too).
   */
  function normalizeSearchScope(raw) {
    if (typeof raw !== "string") return "";
    var value = raw.trim().replace(/\\/g, "/");
    while (value.indexOf("./") === 0) value = value.slice(2);
    value = value.replace(/\/+$/, "");
    if (value === "" || value === ".") return "";
    var parts = value.split("/");
    for (var index = 0; index < parts.length; index += 1) {
      var part = parts[index];
      if (part === "" || part === "." || part === ".." || part.indexOf(":") !== -1) return "";
    }
    return parts.join("/");
  }

  /**
   * Build the include-filter glob that scopes an existing workspace search
   * config to one directory (`scope-dir/**`). Glob metacharacters in path
   * segments are escaped so literal folder names keep working; returns ""
   * for empty or unsafe paths.
   */
  function searchDirGlob(raw) {
    var dir = normalizeSearchScope(raw);
    if (dir === "") return "";
    var escaped = dir.split("/").map(function (segment) {
      var text = segment.replace(/([\\*?\[\]{}])/g, "\\$1");
      if (text.charAt(0) === "!") text = "\\" + text;
      return text;
    }).join("/");
    return escaped + "/**";
  }

  function normalizeSearchState(raw) {
    var value = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    // Only the versioned new-framework schema is read; legacy `tabs.search`
    // payloads are intentionally not migrated or adapted.
    if (value.version !== 1) return emptySearchState("name");
    var base = emptySearchState(value.mode);
    var state = value.state === "loading" || value.state === "done" || value.state === "error"
      ? value.state
      : "idle";
    var matches = [];
    if (Array.isArray(value.matches)) {
      for (var matchIndex = 0; matchIndex < value.matches.length; matchIndex += 1) {
        var match = value.matches[matchIndex];
        if (match === null || match === undefined || typeof match !== "object") continue;
        var matchPath = typeof match.path === "string" ? match.path : "";
        if (matchPath === "") continue;
        matches.push({
          path: matchPath,
          type: match.type === "directory" ? "directory" : "file",
        });
      }
    }
    var groups = [];
    var countedHits = 0;
    if (Array.isArray(value.groups)) {
      for (var groupIndex = 0; groupIndex < value.groups.length; groupIndex += 1) {
        var group = value.groups[groupIndex];
        if (group === null || group === undefined || typeof group !== "object") continue;
        var groupPath = typeof group.path === "string" ? group.path : "";
        if (groupPath === "") continue;
        var items = [];
        if (Array.isArray(group.items)) {
          for (var itemIndex = 0; itemIndex < group.items.length; itemIndex += 1) {
            var item = group.items[itemIndex];
            if (item === null || item === undefined || typeof item !== "object") continue;
            var ranges = [];
            if (Array.isArray(item.ranges)) {
              for (var rangeIndex = 0; rangeIndex < item.ranges.length; rangeIndex += 1) {
                var range = item.ranges[rangeIndex];
                if (Array.isArray(range) && range.length >= 2 && typeof range[0] === "number" && typeof range[1] === "number") {
                  ranges.push([range[0], range[1]]);
                }
              }
            }
            items.push({
              line: typeof item.line === "number" && Number.isFinite(item.line) && item.line >= 0 ? Math.floor(item.line) : 0,
              text: typeof item.text === "string" ? item.text : "",
              ranges: ranges,
            });
          }
        }
        var hits = typeof group.hits === "number" && Number.isFinite(group.hits) && group.hits >= 0
          ? Math.floor(group.hits)
          : items.length;
        groups.push({ path: groupPath, hits: hits, items: items });
        countedHits += hits;
      }
    }
    var totalHits = typeof value.totalHits === "number" && Number.isFinite(value.totalHits) && value.totalHits >= 0
      ? Math.floor(value.totalHits)
      : countedHits;
    return {
      version: 1,
      query: typeof value.query === "string" ? value.query : "",
      mode: base.mode,
      state: state,
      error: typeof value.error === "string" ? value.error : "",
      matches: matches,
      groups: groups,
      totalHits: totalHits,
      partial: value.partial === true,
      truncated: value.truncated === true,
      running: value.running === true,
      stopped: value.stopped === true,
      matchCase: value.matchCase === true,
      useRegex: value.useRegex === true,
    };
  }

  var PERSIST_SEARCH_MAX_MATCHES = 2000;
  var PERSIST_SEARCH_MAX_GROUPS = 500;
  var PERSIST_SEARCH_MAX_HITS = 2000;
  var PERSIST_SEARCH_MAX_CHARS = 900000;

  /**
   * Build the search slice that is safe to persist to localStorage / send to
   * the shell. Streaming results are unbounded in memory, but serializing a
   * huge result set synchronously blocks the UI and overflows the storage
   * quota. Oversized results are elided to an idle query+mode snapshot: on
   * reload the workbench restores the query and re-runs the search (see the
   * initial auto-key logic in TreePane). Small/medium results persist fully,
   * including the `stopped` marker.
   */
  function persistableSearchState(raw) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw) || raw.version !== 1) return raw;
    var mode = raw.mode === "content" ? "content" : "name";
    var query = typeof raw.query === "string" ? raw.query : "";
    var matchCase = raw.matchCase === true;
    var useRegex = raw.useRegex === true;
    var state = raw.state === "loading" || raw.state === "done" || raw.state === "error" ? raw.state : "idle";
    if (state === "error") {
      return {
        version: 1,
        query: query,
        mode: mode,
        state: "error",
        error: typeof raw.error === "string" ? raw.error : "",
        matches: [],
        groups: [],
        totalHits: 0,
        partial: false,
        truncated: false,
        running: false,
        stopped: false,
        matchCase: matchCase,
        useRegex: useRegex,
      };
    }
    function elided() {
      return {
        version: 1,
        query: query,
        mode: mode,
        state: "idle",
        error: "",
        matches: [],
        groups: [],
        totalHits: 0,
        partial: false,
        truncated: false,
        running: false,
        stopped: false,
        matchCase: matchCase,
        useRegex: useRegex,
      };
    }
    var chars = 0;
    if (mode === "name") {
      var matches = Array.isArray(raw.matches) ? raw.matches : [];
      if (matches.length > PERSIST_SEARCH_MAX_MATCHES) return elided();
      var slimMatches = [];
      for (var matchIndex = 0; matchIndex < matches.length; matchIndex += 1) {
        var match = matches[matchIndex];
        if (match === null || match === undefined || typeof match !== "object") continue;
        var matchPath = typeof match.path === "string" ? match.path : "";
        if (matchPath === "") continue;
        chars += matchPath.length;
        if (chars > PERSIST_SEARCH_MAX_CHARS) return elided();
        slimMatches.push({ path: matchPath, type: match.type === "directory" ? "directory" : "file" });
      }
      return {
        version: 1,
        query: query,
        mode: "name",
        state: state,
        error: typeof raw.error === "string" ? raw.error : "",
        matches: slimMatches,
        groups: [],
        totalHits: 0,
        partial: raw.partial === true,
        truncated: raw.truncated === true,
        running: raw.running === true,
        stopped: raw.stopped === true,
        matchCase: matchCase,
        useRegex: useRegex,
      };
    }
    var groups = Array.isArray(raw.groups) ? raw.groups : [];
    if (groups.length > PERSIST_SEARCH_MAX_GROUPS) return elided();
    var totalHits = 0;
    var slimGroups = [];
    for (var groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      var group = groups[groupIndex];
      if (group === null || group === undefined || typeof group !== "object") continue;
      var groupPath = typeof group.path === "string" ? group.path : "";
      if (groupPath === "") continue;
      chars += groupPath.length;
      var items = Array.isArray(group.items) ? group.items : [];
      var slimItems = [];
      for (var itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        var item = items[itemIndex];
        if (item === null || item === undefined || typeof item !== "object") continue;
        totalHits += 1;
        if (totalHits > PERSIST_SEARCH_MAX_HITS) return elided();
        var text = typeof item.text === "string" ? item.text : "";
        var ranges = Array.isArray(item.ranges) ? item.ranges : [];
        chars += text.length + 8 + ranges.length * 12;
        if (chars > PERSIST_SEARCH_MAX_CHARS) return elided();
        slimItems.push({
          line: typeof item.line === "number" && Number.isFinite(item.line) && item.line >= 0 ? Math.floor(item.line) : 0,
          text: text,
          ranges: ranges,
        });
      }
      var hits = typeof group.hits === "number" && Number.isFinite(group.hits) && group.hits >= 0
        ? Math.floor(group.hits)
        : slimItems.length;
      slimGroups.push({ path: groupPath, hits: hits, items: slimItems });
    }
    var total = typeof raw.totalHits === "number" && Number.isFinite(raw.totalHits) && raw.totalHits >= 0
      ? Math.floor(raw.totalHits)
      : totalHits;
    if (total > PERSIST_SEARCH_MAX_HITS) return elided();
    return {
      version: 1,
      query: query,
      mode: "content",
      state: state,
      error: typeof raw.error === "string" ? raw.error : "",
      matches: [],
      groups: slimGroups,
      totalHits: total,
      partial: raw.partial === true,
      truncated: raw.truncated === true,
      running: raw.running === true,
      stopped: raw.stopped === true,
      matchCase: matchCase,
      useRegex: useRegex,
    };
  }

  function normalizeHiddenCommands(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var index = 0; index < raw.length; index += 1) {
      var entry = raw[index];
      if (typeof entry !== "string" || entry === "" || out.indexOf(entry) !== -1) continue;
      out.push(entry);
      if (out.length >= 256) break;
    }
    return out;
  }

  function normalizeTortoisePrefs(raw) {
    var value = raw !== null && typeof raw === "object" ? raw : {};
    var hidden = value.hidden !== null && typeof value.hidden === "object" ? value.hidden : {};
    return {
      enabled: value.enabled !== false,
      hidden: {
        svn: normalizeHiddenCommands(hidden.svn),
        git: normalizeHiddenCommands(hidden.git),
      },
    };
  }

  function normalizeAppearance(raw) {
    var value = raw !== null && typeof raw === "object" ? raw : {};
    var veil = typeof value.veil === "number" && isFinite(value.veil) ? Math.min(1, Math.max(0, value.veil)) : 0;
    var image = typeof value.image === "string" ? value.image.trim() : "";
    if (image.length > APPEARANCE_IMAGE_MAX) image = "";
    var opacity =
      typeof value.opacity === "number" && isFinite(value.opacity)
        ? Math.round(Math.min(100, Math.max(0, value.opacity)))
        : 100;
    return {
      opacity: opacity,
      wallpaper: value.wallpaper === "custom" || value.wallpaper === "none" ? value.wallpaper : "page",
      image: image,
      veil: veil,
    };
  }

  function normalizePrefs(raw) {
    var value = raw !== null && typeof raw === "object" ? raw : {};
    var sortRaw = value.treeSort !== null && typeof value.treeSort === "object" ? value.treeSort : {};
    var hidden = [];
    if (Array.isArray(value.hiddenTypes)) {
      for (var index = 0; index < value.hiddenTypes.length; index += 1) {
        var type = value.hiddenTypes[index];
        if (TAB_TYPES.indexOf(type) !== -1 && hidden.indexOf(type) === -1) hidden.push(type);
      }
    }
    if (hidden.length >= TAB_TYPES.length) hidden = hidden.slice(0, TAB_TYPES.length - 1);
    var rawShortcuts = value.shortcuts !== null && typeof value.shortcuts === "object" ? value.shortcuts : {};
    return {
      theme: value.theme === "light" || value.theme === "dark" ? value.theme : "system",
      lang: value.lang === "en" ? "en" : "zh",
      hiddenTypes: hidden,
      instRows: value.instRows === 2 ? 2 : 1,
      wrapLines: value.wrapLines !== false,
      autoEdit: value.autoEdit === true,
      autoSave: value.autoSave !== false,
      mdPreview: value.mdPreview !== false,
      treeCompact: value.treeCompact !== false,
      treeSort: {
        key: sortRaw.key === "type" ? "type" : "name",
        dirsFirst: sortRaw.dirsFirst !== false,
      },
      mdToc: value.mdToc === true,
      shortcuts: {
        findInFile: normalizeShortcut(rawShortcuts.findInFile, DEFAULT_SHORTCUTS.findInFile),
        searchFiles: normalizeShortcut(rawShortcuts.searchFiles, DEFAULT_SHORTCUTS.searchFiles),
        goToLine: normalizeShortcut(rawShortcuts.goToLine, DEFAULT_SHORTCUTS.goToLine),
      },
      tortoise: normalizeTortoisePrefs(value.tortoise),
      search: normalizeSearchPrefs(value.search),
      searchPresets: normalizeSearchPresets(value.searchPresets),
      appearance: normalizeAppearance(value.appearance),
    };
  }

  function visibleTypes(prefs) {
    var hidden = prefs && Array.isArray(prefs.hiddenTypes) ? prefs.hiddenTypes : [];
    var shown = TAB_TYPES.filter(function (type) { return hidden.indexOf(type) === -1; });
    return shown.length > 0 ? shown : TAB_TYPES.slice(0, 1);
  }

  function resolveActiveType(activeType, prefs) {
    var shown = visibleTypes(prefs);
    return shown.indexOf(activeType) !== -1 ? activeType : shown[0];
  }

  function readPrefs() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (typeof raw === "string" && raw !== "") return normalizePrefs(JSON.parse(raw));
    } catch (_unavailable) {
      /* fall through to defaults */
    }
    return normalizePrefs(null);
  }

  function writePrefs(prefs) {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(normalizePrefs(prefs)));
    } catch (_unavailable) {
      /* preference still applies to this page */
    }
  }

  var prefsSource = createSource(readPrefs());

  function prefsValue() {
    return prefsSource.getSnapshot();
  }

  function commitPrefs(patch) {
    var current = prefsValue();
    var next = normalizePrefs(Object.assign({}, current, patch));
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    prefsSource.set(next);
    writePrefs(next);
  }

  function diagWrite(patch) {
    try {
      var current = {};
      var raw = localStorage.getItem(DIAG_KEY);
      if (typeof raw === "string" && raw !== "") {
        try {
          current = JSON.parse(raw) || {};
        } catch (_bad) {
          current = {};
        }
      }
      var errors = Array.isArray(current.errors) ? current.errors : [];
      if (patch && typeof patch.error === "string") {
        errors.push({
          at: Date.now(),
          message: patch.error,
          stack: typeof patch.stack === "string" ? patch.stack.slice(0, 900) : undefined,
        });
      }
      var next = Object.assign({}, current, patch, { rev: "0.9.0", at: Date.now() });
      if (errors.length > 0) next.errors = errors.slice(-8);
      localStorage.setItem(DIAG_KEY, JSON.stringify(next));
    } catch (_unavailable) {
      /* diagnostics are best effort */
    }
  }

  var TERMINAL_CONTENT_PREFIX = "dsh-workspace-region:terminal:";
  var terminalSeq = 0;

  function newTerminalContentId() {
    try {
      if (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function") {
        return TERMINAL_CONTENT_PREFIX + crypto.randomUUID();
      }
    } catch (_unavailable) {
      /* fall through to the counter */
    }
    terminalSeq += 1;
    return TERMINAL_CONTENT_PREFIX + Date.now().toString(36) + "-" + terminalSeq;
  }

  function terminalInstanceKey(sessionId, contentId) {
    return "terminal:" + sessionId + ":" + contentId;
  }

  function normalizeSizes(raw, count) {
    var size = Math.max(1, Math.floor(count || 1));
    var src = Array.isArray(raw) ? raw : [];
    var out = [];
    for (var index = 0; index < size; index += 1) {
      var value = src[index];
      out.push(typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 1);
    }
    var sum = out.reduce(function (a, b) { return a + b; }, 0) || 1;
    return out.map(function (value) { return value / sum; });
  }

  function fitPaneRatios(list, count) {
    if (!Array.isArray(list) || list.length === 0) return normalizeSizes([], count);
    var clean = list.slice(0, count).map(function (value) {
      return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    });
    if (clean.length < count) {
      var sum = clean.reduce(function (a, b) { return a + b; }, 0);
      var even = sum > 0 ? sum / clean.length : 1;
      while (clean.length < count) clean.push(even);
    }
    return normalizeSizes(clean, count);
  }

  function evenRatios(count) {
    return normalizeSizes([], count);
  }

  function normalizeTabs(value) {
    var fallback = function () {
      return {
        activeType: "file",
        activeFileKey: null,
        activeTerminalKey: null,
        panes: [],
        paneCols: [],
        activePane: 0,
        typeBarCollapsed: false,
        fileBarCollapsed: false,
        treeCollapsed: false,
        instances: [],
        tree: { expanded: [] },
        search: emptySearchState("name"),
      };
    };
    if (value === null || value === undefined || typeof value !== "object") return fallback();
    var activeType = TAB_TYPES.indexOf(value.activeType) !== -1 ? value.activeType : "file";
    var seen = new Set();
    var instances = [];
    // Duplicate file instances are allowed (`file:path`, `file:path#2`, …);
    // the unique key is what the strip, panes and drafts address.
    if (Array.isArray(value.instances)) {
      for (var index = 0; index < value.instances.length; index += 1) {
        var row = value.instances[index];
        if (!row || typeof row !== "object") continue;
        if (row.type === "terminal" || row.kind === "terminal") {
          if (typeof row.sessionId !== "string" || row.sessionId === "") continue;
          if (typeof row.contentId !== "string" || row.contentId === "") continue;
          var terminalKey = typeof row.key === "string" && row.key !== ""
            ? row.key
            : terminalInstanceKey(row.sessionId, row.contentId);
          if (seen.has(terminalKey)) terminalKey = terminalKey + "#" + String(index + 2);
          if (seen.has(terminalKey)) continue;
          seen.add(terminalKey);
          instances.push({
            key: terminalKey,
            type: "terminal",
            kind: "terminal",
            path: "",
            sessionId: row.sessionId,
            contentId: row.contentId,
            terminalId: typeof row.terminalId === "string" && row.terminalId !== "" ? row.terminalId : undefined,
            name: typeof row.name === "string" && row.name !== "" ? row.name : "终端",
          });
          continue;
        }
        if (typeof row.path !== "string" || row.path === "") continue;
        var external = row.external === true;
        var key = typeof row.key === "string" && row.key !== "" ? row.key : "file:" + row.path;
        if (seen.has(key)) key = key + "#" + String(index + 2);
        if (seen.has(key)) continue;
        seen.add(key);
        instances.push({
          key: key,
          type: "file",
          kind: "file",
          path: row.path,
          external: external,
          token: external && typeof row.token === "string" && row.token !== "" ? row.token : undefined,
          name: typeof row.name === "string" && row.name !== "" ? row.name : row.path,
          cursorLine: typeof row.cursorLine === "number" && row.cursorLine > 0 ? Math.floor(row.cursorLine) : 1,
        });
      }
    }
    var fileRows = instances.filter(function (row) { return row.type === "file"; });
    var terminalRows = instances.filter(function (row) { return row.type === "terminal"; });
    var storedActive = value.active !== null && typeof value.active === "object" ? value.active : {};
    var storedFileKey = typeof value.activeFileKey === "string"
      ? value.activeFileKey
      : typeof storedActive.file === "string"
        ? storedActive.file
        : null;
    var storedTerminalKey = typeof value.activeTerminalKey === "string"
      ? value.activeTerminalKey
      : typeof storedActive.terminal === "string"
        ? storedActive.terminal
        : null;
    var activeFileKey = fileRows.some(function (row) { return row.key === storedFileKey; })
      ? storedFileKey
      : fileRows.length > 0
        ? fileRows[fileRows.length - 1].key
        : null;
    var activeTerminalKey = terminalRows.some(function (row) { return row.key === storedTerminalKey; })
      ? storedTerminalKey
      : terminalRows.length > 0
        ? terminalRows[terminalRows.length - 1].key
        : null;
    var expanded = [];
    if (value.tree && Array.isArray(value.tree.expanded)) {
      for (var item = 0; item < value.tree.expanded.length; item += 1) {
        var dir = value.tree.expanded[item];
        if (typeof dir === "string" && expanded.indexOf(dir) === -1) expanded.push(dir);
      }
    }
    var fileByKey = new Map();
    for (var fileIndex = 0; fileIndex < fileRows.length; fileIndex += 1) fileByKey.set(fileRows[fileIndex].key, fileRows[fileIndex]);
    var storedPanes = Array.isArray(value.panes) ? value.panes : [];
    var panes = [];
    for (var paneIndex = 0; paneIndex < storedPanes.length; paneIndex += 1) {
      var paneKey = storedPanes[paneIndex];
      if (typeof paneKey === "string" && fileByKey.has(paneKey)) panes.push(paneKey);
      else if (panes.length > 0) panes.push(null);
    }
    if (panes.length >= 2) {
      var filledPanes = panes.filter(function (slot) { return slot !== null; });
      panes = filledPanes.length >= 2 ? filledPanes : [];
    } else {
      panes = [];
    }
    var paneCols = panes.length >= 2 ? normalizeSizes(value.paneCols, panes.length) : [];
    var activePane =
      panes.length >= 2 && typeof value.activePane === "number" && value.activePane >= 0 && value.activePane < panes.length
        ? Math.floor(value.activePane)
        : 0;
    if (activeFileKey === null && panes.length >= 2 && panes[activePane] !== undefined) activeFileKey = panes[activePane];
    return {
      activeType: activeType,
      activeFileKey: activeFileKey,
      activeTerminalKey: activeTerminalKey,
      panes: panes,
      paneCols: paneCols,
      activePane: activePane,
      typeBarCollapsed: value.typeBarCollapsed === true,
      fileBarCollapsed: value.fileBarCollapsed === true,
      treeCollapsed: value.treeCollapsed === true,
      instances: instances,
      tree: { expanded: expanded },
      search: normalizeSearchState(value.search),
    };
  }

  function setTypeBarCollapsed(tabs, collapsed) {
    var next = collapsed === true;
    if (tabs.typeBarCollapsed === next) return tabs;
    return Object.assign({}, tabs, { typeBarCollapsed: next });
  }

  function setFileBarCollapsed(tabs, collapsed) {
    var next = collapsed === true;
    if (tabs.fileBarCollapsed === next) return tabs;
    return Object.assign({}, tabs, { fileBarCollapsed: next });
  }

  function setTreeCollapsed(tabs, collapsed) {
    var next = collapsed === true;
    if (tabs.treeCollapsed === next) return tabs;
    return Object.assign({}, tabs, { treeCollapsed: next });
  }

  function retargetInstances(tabs, oldPath, newPath) {
    if (typeof oldPath !== "string" || oldPath === "" || typeof newPath !== "string" || newPath === "") return tabs;
    var prefix = oldPath + "/";
    var nextPathFor = function (path) {
      if (path === oldPath) return newPath;
      if (path.indexOf(prefix) === 0) return newPath + "/" + path.slice(prefix.length);
      return null;
    };
    var keyMap = new Map();
    var instances = tabs.instances.map(function (row) {
      if (row.type !== "file" || row.external === true) return row;
      var mapped = nextPathFor(row.path);
      if (mapped === null) return row;
      var oldKey = row.key;
      var suffixAt = oldKey.indexOf("#");
      var suffix = suffixAt === -1 ? "" : oldKey.slice(suffixAt);
      var base = fileInstanceKey(mapped);
      var nextKey = base + suffix;
      if (nextKey !== oldKey && tabs.instances.some(function (item) { return item.key === nextKey && item.key !== oldKey; })) {
        var serial = 2;
        while (tabs.instances.some(function (item) { return item.key === base + "#" + String(serial); })) serial += 1;
        nextKey = base + "#" + String(serial);
      }
      if (nextKey !== oldKey) keyMap.set(oldKey, nextKey);
      return Object.assign({}, row, { key: nextKey, path: mapped, name: baseName(mapped) });
    });
    var panes = tabs.panes.map(function (slot) { return keyMap.has(slot) ? keyMap.get(slot) : slot; });
    return Object.assign({}, tabs, {
      instances: instances,
      panes: panes,
      activeFileKey: keyMap.has(tabs.activeFileKey) ? keyMap.get(tabs.activeFileKey) : tabs.activeFileKey,
      activeTerminalKey: keyMap.has(tabs.activeTerminalKey) ? keyMap.get(tabs.activeTerminalKey) : tabs.activeTerminalKey,
    });
  }

  function closeInstancesUnder(tabs, path) {
    if (typeof path !== "string" || path === "") return tabs;
    var prefix = path + "/";
    var drop = new Set();
    var instances = tabs.instances.filter(function (row) {
      if (row.type !== "file" || row.external === true) return true;
      if (row.path === path || row.path.indexOf(prefix) === 0) {
        drop.add(row.key);
        return false;
      }
      return true;
    });
    return removeKeysFromPanes(tabs, instances, drop);
  }

  function readPersisted(workspaceId) {
    if (typeof workspaceId !== "string" || workspaceId === "") return null;
    try {
      var raw = localStorage.getItem(PERSIST_PREFIX + workspaceId);
      if (typeof raw !== "string" || raw === "") return null;
      var parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object") return null;
      return { tabs: normalizeTabs(parsed.tabs) };
    } catch (_unavailable) {
      return null;
    }
  }

  function writePersisted(workspaceId, tabs) {
    if (typeof workspaceId !== "string" || workspaceId === "") return;
    try {
      var current = {};
      var raw = localStorage.getItem(PERSIST_PREFIX + workspaceId);
      if (typeof raw === "string" && raw !== "") {
        try {
          current = JSON.parse(raw) || {};
        } catch (_bad) {
          current = {};
        }
      }
      current.tabs = normalizeTabs(tabs);
      localStorage.setItem(PERSIST_PREFIX + workspaceId, JSON.stringify(current));
    } catch (_unavailable) {
      /* session still keeps the state */
    }
  }

  function fileInstanceKey(path) {
    return "file:" + path;
  }

  function baseName(path) {
    var trimmed = String(path || "").replace(/[\\/]+$/, "");
    var at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return at === -1 ? trimmed : trimmed.slice(at + 1);
  }

  function fileRowOf(tabs, key) {
    if (typeof key !== "string" || key === "") return null;
    var row = tabs.instances.find(function (item) { return item.key === key; });
    return row !== undefined && row.type === "file" ? row : null;
  }

  function displayedFileKey(tabs) {
    var key = tabs.activeFileKey;
    return fileRowOf(tabs, key) === null ? null : key;
  }

  /**
   * Commit a pane list. `panes` stores only a real split (2+ non-empty file
   * panes); a single surviving pane collapses to the ordinary `activeFileKey`
   * model. Ratios are preserved while the count stays unchanged and rebalanced
   * when panes are added or removed; callers that insert a pane may pass an
   * explicit `colsOverride` to split one pane's width instead of rebalancing.
   */
  function withPanes(tabs, panes, activePane, colsOverride) {
    var valid = [];
    for (var index = 0; index < (panes || []).length; index += 1) {
      var key = panes[index];
      if (fileRowOf(tabs, key) !== null) valid.push(key);
    }
    var survivor = valid.length === 1 ? valid[0] : null;
    var nextPanes = valid.length >= 2 ? valid : [];
    var count = nextPanes.length;
    var cols = count >= 2
      ? Array.isArray(colsOverride) && colsOverride.length === count
        ? normalizeSizes(colsOverride, count)
        : fitPaneRatios(tabs.paneCols, count)
      : [];
    var resolvedActive =
      count >= 2 && typeof activePane === "number" && activePane >= 0 && activePane < count
        ? Math.floor(activePane)
        : 0;
    var activeFileKey = tabs.activeFileKey;
    if (tabs.panes.length >= 2 && count < 2 && survivor !== null) activeFileKey = survivor;
    if (count >= 2 && nextPanes.indexOf(activeFileKey) === -1) activeFileKey = nextPanes[resolvedActive];
    if (activeFileKey === null && survivor !== null) activeFileKey = survivor;
    return Object.assign({}, tabs, {
      panes: nextPanes,
      paneCols: cols,
      activePane: resolvedActive,
      activeFileKey: activeFileKey,
    });
  }

  function focusPane(tabs, index) {
    if (index < 0 || index >= tabs.panes.length) return tabs;
    var next = Object.assign({}, tabs, { activePane: index });
    var key = tabs.panes[index];
    if (typeof key === "string" && fileRowOf(tabs, key) !== null) {
      next.activeType = "file";
      next.activeFileKey = key;
    }
    return next;
  }

  function setPaneCols(tabs, cols) {
    if (tabs.panes.length < 2) return tabs;
    return Object.assign({}, tabs, { paneCols: fitPaneRatios(cols, tabs.panes.length) });
  }

  function assignPane(tabs, index, key) {
    if (fileRowOf(tabs, key) === null) return tabs;
    var current = tabs.panes.length >= 2
      ? tabs.panes.slice()
      : (displayedFileKey(tabs) !== null ? [tabs.activeFileKey] : []);
    var at = Math.max(0, Math.floor(Number(index) || 0));
    while (current.length <= at) current.push(null);
    current[at] = key;
    var base = Object.assign({}, tabs, { activeType: "file", activeFileKey: key });
    var next = withPanes(base, current, at);
    next.activeType = "file";
    next.activeFileKey = key;
    return next;
  }

  /**
   * Insert `key` as a new pane on the left or right of `index` in an existing
   * split. The target pane's width is halved between the old and new panes;
   * every other pane keeps its ratio.
   */
  function insertPane(tabs, index, key, side) {
    if (fileRowOf(tabs, key) === null) return tabs;
    var count = tabs.panes.length;
    if (count < 2) return tabs;
    var at = Math.max(0, Math.min(count - 1, Math.floor(Number(index) || 0)));
    var insertAt = side === "left" ? at : at + 1;
    var panes = tabs.panes.slice();
    panes.splice(insertAt, 0, key);
    var baseCols = fitPaneRatios(tabs.paneCols, count);
    var half = (baseCols[at] || 1 / count) / 2;
    var cols = baseCols.slice();
    cols[at] = half;
    cols.splice(insertAt, 0, half);
    var base = Object.assign({}, tabs, { activeType: "file", activeFileKey: key });
    var next = withPanes(base, panes, insertAt, cols);
    next.activeType = "file";
    next.activeFileKey = key;
    next.activePane = insertAt;
    return next;
  }

  /**
   * Drop a file tab into the content area. Three drop zones are recognized:
   * left/right edges split the target and insert a new pane on that side (on
   * the single pane the current view becomes the other half), while the
   * middle activates the file on the single pane or replaces the target
   * pane's content in an existing split.
   */
  function dropIntoPane(tabs, index, key, options) {
    if (fileRowOf(tabs, key) === null) return tabs;
    var opts = options || {};
    if (tabs.panes.length >= 2) {
      if (opts.side === "left" || opts.side === "right") return insertPane(tabs, index, key, opts.side);
      return assignPane(tabs, index, key);
    }
    var hasVisible = Object.prototype.hasOwnProperty.call(opts, "visible");
    var visible = hasVisible ? opts.visible : displayedFileKey(tabs);
    var occupant = fileRowOf(tabs, visible) === null ? null : visible;
    if (occupant === null || occupant === key) {
      return activateInstance(tabs, key);
    }
    if (opts.side !== "left" && opts.side !== "right") {
      return activateInstance(tabs, key);
    }
    var left = opts.side === "left";
    var order = left ? [key, occupant] : [occupant, key];
    var active = left ? 0 : 1;
    var base = Object.assign({}, tabs, { activeType: "file", activeFileKey: key });
    var next = withPanes(base, order, active);
    next.activeType = "file";
    next.activeFileKey = key;
    next.activePane = active;
    return next;
  }

  /**
   * Open a workspace file path dragged from the file tree or search results
   * into a pane target. The instance is created (or reused) without activating
   * it first, so an existing split is not disturbed before the drop is
   * resolved; the result then follows the same three-zone `dropIntoPane`
   * semantics as tab drags.
   */
  function dropFilePathIntoPane(tabs, index, path, options) {
    if (typeof path !== "string" || path === "") return tabs;
    var opts = options || {};
    var key = fileInstanceKey(path);
    var cursorLine = typeof opts.cursorLine === "number" && isFinite(opts.cursorLine) && opts.cursorLine > 0
      ? Math.floor(opts.cursorLine)
      : 1;
    var visible = Object.prototype.hasOwnProperty.call(opts, "visible") ? opts.visible : displayedFileKey(tabs);
    var existing = tabs.instances.find(function (row) { return row.key === key && row.type === "file"; });
    var base = tabs;
    if (existing === undefined) {
      base = Object.assign({}, tabs, {
        instances: tabs.instances.concat([{
          key: key,
          type: "file",
          kind: "file",
          path: path,
          external: false,
          name: baseName(path),
          cursorLine: cursorLine,
        }]),
      });
    } else if (existing.cursorLine !== cursorLine) {
      base = Object.assign({}, tabs, {
        instances: tabs.instances.map(function (row) {
          return row.key === key ? Object.assign({}, row, { cursorLine: cursorLine }) : row;
        }),
      });
    }
    return dropIntoPane(base, index, key, { visible: visible, side: opts.side });
  }

  function splitFile(tabs, key) {
    if (fileRowOf(tabs, key) === null) return tabs;
    if (tabs.panes.length >= 2) {
      var at = tabs.panes.indexOf(key);
      if (at !== -1) return focusPane(tabs, at);
      var activeAt =
        typeof tabs.activePane === "number" && tabs.activePane >= 0 && tabs.activePane < tabs.panes.length
          ? Math.floor(tabs.activePane)
          : 0;
      return insertPane(tabs, activeAt, key, "right");
    }
    var shown = displayedFileKey(tabs);
    if (shown === null || shown === key) return activateInstance(tabs, key);
    return dropIntoPane(tabs, 1, key, { visible: shown, side: "right" });
  }

  function removePane(tabs, index) {
    if (tabs.panes.length < 2 || index < 0 || index >= tabs.panes.length) return tabs;
    var panes = tabs.panes.slice();
    panes.splice(index, 1);
    var nextActive = tabs.activePane > index ? tabs.activePane - 1 : tabs.activePane;
    if (nextActive >= panes.length) nextActive = panes.length - 1;
    return withPanes(tabs, panes, nextActive);
  }

  function newFileInstanceKey(tabs, path) {
    var base = fileInstanceKey(path);
    if (!tabs.instances.some(function (row) { return row.key === base; })) return base;
    var suffix = 2;
    while (tabs.instances.some(function (row) { return row.key === base + "#" + String(suffix); })) suffix += 1;
    return base + "#" + String(suffix);
  }

  function openFileInstance(tabs, path, options) {
    var opts = options || {};
    var newInstance = opts.newInstance === true;
    var key = newInstance
      ? newFileInstanceKey(tabs, path)
      : typeof opts.key === "string" && opts.key !== "" ? opts.key : fileInstanceKey(path);
    var cursorLine = typeof opts.cursorLine === "number" && opts.cursorLine > 0 ? Math.floor(opts.cursorLine) : 1;
    var existing = tabs.instances.find(function (row) { return row.key === key; });
    var updated = tabs;
    if (existing !== undefined) {
      var instances = tabs.instances.map(function (row) {
        if (row.key !== key) return row;
        var nextRow = Object.assign({}, row, { cursorLine: cursorLine });
        if (opts.external === true) {
          nextRow.external = true;
          if (typeof opts.token === "string" && opts.token !== "") nextRow.token = opts.token;
          if (typeof opts.name === "string" && opts.name !== "") nextRow.name = opts.name;
        }
        return nextRow;
      });
      updated = Object.assign({}, tabs, { instances: instances });
    } else {
      var row = {
        key: key,
        type: "file",
        kind: "file",
        path: path,
        external: opts.external === true,
        token: opts.external === true && typeof opts.token === "string" ? opts.token : undefined,
        name: typeof opts.name === "string" && opts.name !== "" ? opts.name : baseName(path),
        cursorLine: cursorLine,
      };
      updated = Object.assign({}, tabs, { instances: tabs.instances.concat([row]) });
    }
    return activateInstance(updated, key);
  }

  function openExternalInstance(tabs, payload, options) {
    if (!payload || typeof payload.absolutePath !== "string" || payload.absolutePath === "") return tabs;
    var opts = options || {};
    var cursorLine = typeof opts.cursorLine === "number" && isFinite(opts.cursorLine) && opts.cursorLine > 0
      ? Math.floor(opts.cursorLine)
      : 1;
    return openFileInstance(tabs, payload.absolutePath, {
      key: fileInstanceKey(payload.absolutePath),
      external: true,
      token: typeof payload.token === "string" ? payload.token : undefined,
      name: typeof payload.name === "string" && payload.name !== "" ? payload.name : baseName(payload.absolutePath),
      cursorLine: cursorLine,
    });
  }

  function openTerminalInstance(tabs, options) {
    var opts = options || {};
    var sessionId = typeof opts.sessionId === "string" && opts.sessionId !== "" ? opts.sessionId : "";
    if (sessionId === "") return tabs;
    var contentId = typeof opts.contentId === "string" && opts.contentId !== ""
      ? opts.contentId
      : newTerminalContentId();
    var key = typeof opts.key === "string" && opts.key !== ""
      ? opts.key
      : terminalInstanceKey(sessionId, contentId);
    if (tabs.instances.some(function (row) { return row.key === key; })) {
      return Object.assign({}, tabs, { activeType: "terminal", activeTerminalKey: key });
    }
    var row = {
      key: key,
      type: "terminal",
      kind: "terminal",
      path: "",
      sessionId: sessionId,
      contentId: contentId,
      terminalId: typeof opts.terminalId === "string" && opts.terminalId !== "" ? opts.terminalId : undefined,
      name: typeof opts.name === "string" && opts.name !== "" ? opts.name : "终端",
    };
    return Object.assign({}, tabs, {
      activeType: "terminal",
      activeTerminalKey: key,
      instances: tabs.instances.concat([row]),
    });
  }

  function attachTerminalInstance(tabs, sessionId, info) {
    if (typeof sessionId !== "string" || sessionId === "") return tabs;
    if (!info || typeof info.id !== "string" || info.id === "") return tabs;
    return openTerminalInstance(tabs, {
      sessionId: sessionId,
      contentId: TERMINAL_CONTENT_PREFIX + "attach:" + info.id,
      terminalId: info.id,
      name: typeof info.title === "string" && info.title !== "" ? info.title : "终端",
    });
  }

  function fallbackKeyForType(instances, type) {
    var same = instances.filter(function (row) { return row.type === type; });
    return same.length > 0 ? same[same.length - 1].key : null;
  }

  function reconcileActive(tabs, instances) {
    var activeFileKey = tabs.activeFileKey;
    if (activeFileKey !== null && !instances.some(function (row) { return row.key === activeFileKey; })) {
      activeFileKey = fallbackKeyForType(instances, "file");
    }
    var activeTerminalKey = tabs.activeTerminalKey;
    if (activeTerminalKey !== null && !instances.some(function (row) { return row.key === activeTerminalKey; })) {
      activeTerminalKey = fallbackKeyForType(instances, "terminal");
    }
    return Object.assign({}, tabs, {
      instances: instances,
      activeFileKey: activeFileKey === undefined ? null : activeFileKey,
      activeTerminalKey: activeTerminalKey === undefined ? null : activeTerminalKey,
    });
  }

  function closeInstance(tabs, key) {
    var instances = tabs.instances.filter(function (row) { return row.key !== key; });
    var next = reconcileActive(tabs, instances);
    var panes = tabs.panes.filter(function (slot) { return slot !== key; });
    if (panes.length !== tabs.panes.length) {
      next = withPanes(next, panes, tabs.activePane);
    }
    return next;
  }

  function removeKeysFromPanes(tabs, instances, drop) {
    var next = reconcileActive(tabs, instances);
    if (tabs.panes.length === 0) return next;
    var panes = tabs.panes.filter(function (slot) { return !drop.has(slot); });
    if (panes.length !== tabs.panes.length) {
      next = withPanes(next, panes, tabs.activePane);
    }
    return next;
  }

  function closeMany(tabs, keys) {
    var drop = new Set(keys);
    var instances = tabs.instances.filter(function (row) { return !drop.has(row.key); });
    return removeKeysFromPanes(tabs, instances, drop);
  }

  function closeType(tabs, type) {
    var drop = new Set();
    var instances = tabs.instances.filter(function (row) {
      if (row.type === type) {
        drop.add(row.key);
        return false;
      }
      return true;
    });
    return removeKeysFromPanes(tabs, instances, drop);
  }

  function activateInstance(tabs, key) {
    var row = tabs.instances.find(function (item) { return item.key === key; });
    if (row === undefined) return tabs;
    if (row.type === "terminal") {
      return Object.assign({}, tabs, { activeType: "terminal", activeTerminalKey: key });
    }
    if (row.type !== "file") return tabs;
    var next = Object.assign({}, tabs, { activeType: "file", activeFileKey: key });
    if (tabs.panes.length >= 2) {
      var at = tabs.panes.indexOf(key);
      if (at !== -1) {
        next.activePane = at;
      } else {
        var panes = tabs.panes.slice();
        panes[tabs.activePane] = key;
        next = withPanes(next, panes, tabs.activePane);
        next.activeFileKey = key;
      }
    }
    return next;
  }

  function setActiveType(tabs, type) {
    if (TAB_TYPES.indexOf(type) === -1) return tabs;
    var next = { activeType: type };
    if (type === "file" && (tabs.activeFileKey === null || tabs.activeFileKey === undefined)) {
      var fileKey = fallbackKeyForType(tabs.instances, "file");
      if (fileKey !== null) next.activeFileKey = fileKey;
    }
    if (type === "terminal" && (tabs.activeTerminalKey === null || tabs.activeTerminalKey === undefined)) {
      var terminalKey = fallbackKeyForType(tabs.instances, "terminal");
      if (terminalKey !== null) next.activeTerminalKey = terminalKey;
    }
    return Object.assign({}, tabs, next);
  }

  function setExpanded(tabs, expanded) {
    return Object.assign({}, tabs, {
      tree: Object.assign({}, tabs.tree, { expanded: Array.from(new Set(expanded)) }),
    });
  }

  function plainObject(value) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
    return null;
  }

  /**
   * One-way, idempotent import of legacy DSH-origin persistence into the
   * standalone origin. Existing standalone keys are never overwritten; the
   * old DSH-origin values stay untouched in their own origin.
   */
  function importLegacy(legacy) {
    var result = { prefs: false, workspace: false };
    if (plainObject(legacy) === null) return result;
    try {
      var legacyPrefs = plainObject(legacy.prefs);
      if (legacyPrefs !== null && localStorage.getItem(PREFS_KEY) === null) {
        var nextPrefs = normalizePrefs(legacyPrefs);
        writePrefs(nextPrefs);
        prefsSource.set(nextPrefs);
        result.prefs = true;
      }
    } catch (_unavailablePrefs) {
      /* migration is best effort */
    }
    try {
      var workspaceId = typeof legacy.workspaceId === "string" ? legacy.workspaceId : "";
      var legacyWorkspace = plainObject(legacy.workspace);
      if (workspaceId !== "" && legacyWorkspace !== null && localStorage.getItem(PERSIST_PREFIX + workspaceId) === null) {
        var nextWorkspace = Object.assign({}, legacyWorkspace);
        nextWorkspace.tabs = normalizeTabs(legacyWorkspace.tabs);
        localStorage.setItem(PERSIST_PREFIX + workspaceId, JSON.stringify(nextWorkspace));
        result.workspace = true;
      }
    } catch (_unavailableWorkspace) {
      /* migration is best effort */
    }
    return result;
  }

  window.WsrState = {
    TAB_TYPES: TAB_TYPES,
    DEFAULT_SEARCH_PREFS: DEFAULT_SEARCH_PREFS,
    DEFAULT_PREFS: DEFAULT_PREFS,
    DEFAULT_APPEARANCE: DEFAULT_APPEARANCE,
    DEFAULT_TRANSLUCENT_OPACITY: DEFAULT_TRANSLUCENT_OPACITY,
    DEFAULT_SHORTCUTS: DEFAULT_SHORTCUTS,
    normalizeAppearance: normalizeAppearance,
    shortcutFromEvent: shortcutFromEvent,
    normalizeShortcut: normalizeShortcut,
    shortcutMatches: shortcutMatches,
    visibleTypes: visibleTypes,
    resolveActiveType: resolveActiveType,
    PREFS_KEY: PREFS_KEY,
    PERSIST_PREFIX: PERSIST_PREFIX,
    DIAG_KEY: DIAG_KEY,
    createSource: createSource,
    useSource: useSource,
    normalizePrefs: normalizePrefs,
    normalizeSearchPrefs: normalizeSearchPrefs,
    normalizeSearchPresets: normalizeSearchPresets,
    emptySearchState: emptySearchState,
    normalizeSearchScope: normalizeSearchScope,
    searchDirGlob: searchDirGlob,
    normalizeSearchState: normalizeSearchState,
    persistableSearchState: persistableSearchState,
    sameSearchPrefs: sameSearchPrefs,
    readPrefs: readPrefs,
    writePrefs: writePrefs,
    prefsSource: prefsSource,
    prefsValue: prefsValue,
    commitPrefs: commitPrefs,
    diagWrite: diagWrite,
    normalizeTabs: normalizeTabs,
    setTypeBarCollapsed: setTypeBarCollapsed,
    setFileBarCollapsed: setFileBarCollapsed,
    setTreeCollapsed: setTreeCollapsed,
    retargetInstances: retargetInstances,
    closeInstancesUnder: closeInstancesUnder,
    readPersisted: readPersisted,
    writePersisted: writePersisted,
    importLegacy: importLegacy,
    fileInstanceKey: fileInstanceKey,
    terminalInstanceKey: terminalInstanceKey,
    newTerminalContentId: newTerminalContentId,
    baseName: baseName,
    openFileInstance: openFileInstance,
    openExternalInstance: openExternalInstance,
    openTerminalInstance: openTerminalInstance,
    attachTerminalInstance: attachTerminalInstance,
    closeInstance: closeInstance,
    closeMany: closeMany,
    closeType: closeType,
    activateInstance: activateInstance,
    assignPane: assignPane,
    insertPane: insertPane,
    dropIntoPane: dropIntoPane,
    dropFilePathIntoPane: dropFilePathIntoPane,
    splitFile: splitFile,
    focusPane: focusPane,
    removePane: removePane,
    setPaneCols: setPaneCols,
    displayedFileKey: displayedFileKey,
    setActiveType: setActiveType,
    setExpanded: setExpanded,
  };
})();
