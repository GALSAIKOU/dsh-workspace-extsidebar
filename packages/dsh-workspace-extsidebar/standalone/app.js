/*
 * Standalone Workbench UI (L2 Phase 2).
 *
 * Runs in its own document/process (daemon origin) with vendored React 18 and
 * the standalone primitives; no DSH module loader, slots, theme, localStorage
 * service or workspaceFiles dependency. Data only comes from the daemon API
 * adapter (`window.WsrApi`).
 */
(function () {
  "use strict";

  var React = window.React;
  var ReactDOM = window.ReactDOM;
  var Api = window.WsrApi;
  var State = window.WsrState;
  var I18n = window.WsrI18n;
  var Prims = window.WsrPrimitives || {};
  var appRoot = document.getElementById("appRoot");

  if (!React || !ReactDOM || typeof ReactDOM.createRoot !== "function" || !Api || !State || !I18n || !appRoot) {
    if (appRoot) appRoot.textContent = "独立 UI 运行时缺失：无法加载 React 或适配层。";
    return;
  }

  var h = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useRef = React.useRef;
  var useMemo = React.useMemo;
  var useLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : React.useEffect;
  var SEARCH_BATCH = 200;
  var SEARCH_AUTO_ROWS = 600;
  var CONTENT_HUNKS_PER_FILE = 50;
  // Narrow-column topbar: the brand folds to its icon, the status becomes a
  // dot plus a slim status bar below the header, and the action buttons fold
  // into the "more" menu at the tightest widths (the fourth column min is 300).
  var NARROW_TOPBAR_QUERY = "(max-width: 420px)";
  // Narrow file view (matches the CSS breakpoint): the tree and the file
  // content are mutually exclusive full-height views (drill-down).
  var NARROW_FILES_QUERY = "(max-width: 640px)";
  var STATUS_TRANSIENT_MS = 4000;

  // Shell bridge state (L2 Phase 3): the DSH shell delivers its token and
  // context over postMessage; these sources feed React App and shell actions.
  var shellContextSource = State.createSource(null);
  var shellEventSource = State.createSource({ seq: 0, type: "", payload: null });
  var shellEventSeq = 0;
  var pendingFloatDetach = {};
  var lastFloatDropSeq = 0;
  var lastFloatRestoreSeq = 0;
  var mountedFloatSpec = null;
  var WEBVIEW_BRIDGE_PREFIX = "__WSR_WEBVIEW__:";
  // Page-background wallpaper: the shell elides the (megabyte-scale) image
  // string from context updates whenever this document already holds it — keep
  // the last received image here, matched against the declared `imageLen`.
  var wallpaperImageCache = "";

  /** Turn a raw URL/data URL into a CSS background-image value (pass through existing CSS functions). */
  function wallpaperCssValue(raw) {
    var value = typeof raw === "string" ? raw.trim() : "";
    if (value === "") return "";
    if (/^(url|image|image-set|linear-gradient|radial-gradient|conic-gradient)\(/i.test(value)) return value;
    return 'url("' + value.replace(/\\/g, "%5C").replace(/"/g, "%22").replace(/[\r\n]/g, "") + '")';
  }

  /**
   * Read a local image file into a data URL, downscaling/encoding oversized
   * files with a canvas so the result stays comfortably inside plugin prefs.
   */
  function readWallpaperImageFile(file, callback) {
    var reader = new FileReader();
    reader.onerror = function () { callback("read"); };
    reader.onload = function () {
      var result = typeof reader.result === "string" ? reader.result : "";
      if (result === "") {
        callback("read");
        return;
      }
      var image = new Image();
      image.onerror = function () { callback("decode"); };
      image.onload = function () {
        var width = image.naturalWidth || 0;
        var height = image.naturalHeight || 0;
        var longest = Math.max(width, height);
        if (longest <= 2048 && result.length <= 1200 * 1024) {
          callback("", result);
          return;
        }
        function encode(maxSide) {
          var scale = Math.min(1, maxSide / Math.max(1, longest));
          var canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          var context = canvas.getContext ? canvas.getContext("2d") : null;
          if (!context) return "";
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          var output = "";
          try { output = canvas.toDataURL("image/webp", 0.85); } catch (_noWebp) { output = ""; }
          if (output.indexOf("data:image/") !== 0) {
            try { output = canvas.toDataURL("image/jpeg", 0.85); } catch (_noJpeg) { output = ""; }
          }
          return output;
        }
        var encoded = encode(2048);
        if (encoded.length > 2200 * 1024) encoded = encode(1600);
        if (encoded.length > 2200 * 1024) encoded = encode(1280);
        callback("", encoded || result);
      };
      image.src = result;
    };
    reader.readAsDataURL(file);
  }
  var webviewEmbedded = (function () {
    try {
      return new URLSearchParams(location.search).get("wsr_embed") === "desktop";
    } catch (_unavailable) {
      return false;
    }
  })();
  var webviewBridgeId = "";
  var embeddedShell =
    webviewEmbedded ||
    (function () {
      try {
        return window.parent !== window;
      } catch (_unavailable) {
        return false;
      }
    })();
  var terminalStateSources = new Map();
  var terminalRecoverWaiters = new Map();
  var terminalRecoverSeq = 0;
  var shellOpenExternalWaiters = new Map();
  var shellOpenExternalSeq = 0;
  var shellApplicationsWaiters = new Map();
  var shellApplicationsSeq = 0;

  function terminalStateSourceFor(key) {
    var source = terminalStateSources.get(key);
    if (source === undefined) {
      source = State.createSource(null);
      terminalStateSources.set(key, source);
    }
    return source;
  }

  function postToShell(type, payload) {
    if (!embeddedShell) return false;
    try {
      var message = Object.assign({ type: type, protocol: 1 }, payload || {});
      if (webviewEmbedded) {
        if (webviewBridgeId !== "") message.bridge = webviewBridgeId;
        var text = JSON.stringify(message);
        // Escape percent signs as JSON unicode escapes so WebView console
        // formatting can never rewrite payload text (e.g. terminal input).
        if (text.indexOf("%") !== -1) text = text.replace(/%/g, "\\u0025");
        console.log(WEBVIEW_BRIDGE_PREFIX + text);
        return true;
      }
      window.parent.postMessage(message, "*");
      return true;
    } catch (_unavailable) {
      return false;
    }
  }

  function requestTerminalRecover(sessionId) {
    return new Promise(function (resolve) {
      if (!embeddedShell || typeof sessionId !== "string" || sessionId === "") {
        resolve({ ok: false, error: "unavailable" });
        return;
      }
      terminalRecoverSeq += 1;
      var requestId = "tr-" + String(terminalRecoverSeq);
      var timer = window.setTimeout(function () {
        if (terminalRecoverWaiters.delete(requestId)) resolve({ ok: false, error: "timeout" });
      }, 5000);
      terminalRecoverWaiters.set(requestId, function (payload) {
        window.clearTimeout(timer);
        resolve(payload || { ok: false, error: "invalid response" });
      });
      if (!postToShell("wsr:term-recover", { requestId: requestId, sessionId: sessionId })) {
        if (terminalRecoverWaiters.delete(requestId)) {
          window.clearTimeout(timer);
          resolve({ ok: false, error: "unavailable" });
        }
      }
    });
  }

  var Button = Prims.Button || function FallbackButton(props) {
    var rest = {};
    for (var key in props) {
      if (Object.prototype.hasOwnProperty.call(props, key) && key !== "variant" && key !== "size") rest[key] = props[key];
    }
    rest.type = rest.type || "button";
    return h("button", rest, props.children);
  };
  var Tooltip = Prims.Tooltip || function FallbackTooltip(props) {
    return h(React.Fragment, null, props.children);
  };
  var Switch = Prims.Switch || function FallbackSwitch(props) {
    return h(
      "button",
      {
        type: "button",
        "aria-pressed": props.checked === true,
        disabled: props.disabled === true,
        onClick: function () { if (typeof props.onChange === "function") props.onChange(props.checked !== true); },
      },
      props.checked === true ? "On" : "Off",
    );
  };

  function tf(t, key, values) {
    return I18n.formatTemplate(t(key), values || {});
  }

  /* ------------------------------------------------------------------ *
   * File helpers, external open bridge, Tortoise catalog/menus           *
   * ------------------------------------------------------------------ */

  function uiLabel(t, key, zhText, enText, lang) {
    var table = lang === "en" ? I18n.en : I18n.zh;
    if (table && Object.prototype.hasOwnProperty.call(table, key)) return t(key);
    return lang === "en" ? enText : zhText;
  }

  function autoEditApplies(path, prefs) {
    if (isImagePath(path)) return false;
    var ext = extOf(path);
    if (ext === "html" || ext === "htm") return false;
    if (isMarkdownPath(path)) return prefs.mdPreview === false;
    return prefs.autoEdit === true;
  }

  function absolutePathOf(workspace, path) {
    var raw = typeof path === "string" ? path : "";
    if (raw !== "" && (raw.charAt(0) === "/" || /^[a-zA-Z]:[\\/]/.test(raw) || raw.indexOf("\\\\") === 0)) return raw;
    var rootPath = workspace && typeof workspace.rootPath === "string" ? workspace.rootPath.replace(/[\\/]+$/, "") : "";
    if (rootPath === "") return raw;
    return raw === "" ? rootPath : rootPath.replace(/\\/g, "/") + "/" + raw;
  }

  function requestShellOpenExternal(path, action, application) {
    return new Promise(function (resolve) {
      if (!embeddedShell) {
        resolve({ ok: false, error: "unavailable" });
        return;
      }
      shellOpenExternalSeq += 1;
      var requestId = "oe-" + String(shellOpenExternalSeq);
      var timer = window.setTimeout(function () {
        if (shellOpenExternalWaiters.delete(requestId)) resolve({ ok: false, error: "timeout" });
      }, 4000);
      shellOpenExternalWaiters.set(requestId, function (payload) {
        window.clearTimeout(timer);
        resolve(payload !== null && typeof payload === "object" ? payload : { ok: false, error: "invalid" });
      });
      var message = {
        requestId: requestId,
        path: path,
        action: action === "reveal" ? "reveal" : "open",
      };
      if (typeof application === "string" && application !== "") message.application = application;
      var sent = postToShell("wsr:open-external", message);
      if (!sent && shellOpenExternalWaiters.delete(requestId)) {
        window.clearTimeout(timer);
        resolve({ ok: false, error: "unavailable" });
      }
    });
  }

  function requestShellListApplications(path) {
    return new Promise(function (resolve) {
      if (!embeddedShell) {
        resolve({ ok: true, applications: [] });
        return;
      }
      shellApplicationsSeq += 1;
      var requestId = "oa-" + String(shellApplicationsSeq);
      var timer = window.setTimeout(function () {
        if (shellApplicationsWaiters.delete(requestId)) resolve({ ok: false, error: "timeout", applications: [] });
      }, 4000);
      shellApplicationsWaiters.set(requestId, function (payload) {
        window.clearTimeout(timer);
        var apps = payload && Array.isArray(payload.applications)
          ? payload.applications.filter(function (item) {
              return item && typeof item.id === "string" && item.id !== "" && typeof item.name === "string" && item.name !== "";
            })
          : [];
        resolve({ ok: payload && payload.ok === true, applications: apps });
      });
      var sent = postToShell("wsr:list-applications", { requestId: requestId, path: path });
      if (!sent && shellApplicationsWaiters.delete(requestId)) {
        window.clearTimeout(timer);
        resolve({ ok: false, error: "unavailable", applications: [] });
      }
    });
  }

  var TORTOISE_MENU = {
  svn: [
    { id: "update", zh: "更新", en: "Update" },
    { id: "commit", zh: "提交…", en: "Commit…" },
    { id: "sep1", separator: true },
    {
      id: "history",
      zh: "历史",
      en: "History",
      children: [
        { id: "log", zh: "显示日志", en: "Show log" },
        { id: "repobrowser", zh: "版本库浏览器", en: "Repo-browser" },
        { id: "revisiongraph", zh: "版本图", en: "Revision graph" },
        { id: "repostatus", zh: "检查修改", en: "Check for modifications" },
        { id: "blame", zh: "追溯", en: "Blame", filesOnly: true },
      ],
    },
    {
      id: "changes",
      zh: "改动",
      en: "Changes",
      children: [
        { id: "diff", zh: "比较差异", en: "Diff" },
        { id: "prevdiff", zh: "与前一版本比较", en: "Diff with previous version", filesOnly: true },
        { id: "revert", zh: "还原…", en: "Revert…" },
        { id: "cleanup", zh: "清理…", en: "Clean up…" },
        { id: "resolve", zh: "解决冲突", en: "Resolve" },
        { id: "add", zh: "添加…", en: "Add…" },
      ],
    },
    {
      id: "branch",
      zh: "分支 / 合并",
      en: "Branch / Merge",
      children: [
        { id: "copy", zh: "分支/标记…", en: "Branch/tag…" },
        { id: "switch", zh: "切换…", en: "Switch…" },
        { id: "merge", zh: "合并…", en: "Merge…" },
        { id: "mergeall", zh: "合并全部…", en: "Merge all…" },
        { id: "relocate", zh: "重定位…", en: "Relocate…" },
      ],
    },
    {
      id: "patch",
      zh: "补丁",
      en: "Patch",
      children: [{ id: "createpatch", zh: "创建补丁…", en: "Create patch…" }],
    },
    {
      id: "repo",
      zh: "仓库",
      en: "Repository",
      children: [
        { id: "import", zh: "导入…", en: "Import…" },
        { id: "export", zh: "导出…", en: "Export…" },
      ],
    },
    { id: "sep2", separator: true },
    {
      id: "tools",
      zh: "TortoiseSVN",
      en: "TortoiseSVN",
      children: [
        { id: "settings", zh: "设置", en: "Settings" },
        { id: "help", zh: "帮助", en: "Help" },
        { id: "about", zh: "关于", en: "About" },
      ],
    },
  ],
  git: [
    { id: "commit", zh: "提交…", en: "Commit…" },
    { id: "sync", zh: "同步…", en: "Sync…" },
    { id: "pull", zh: "拉取…", en: "Pull…" },
    { id: "push", zh: "推送…", en: "Push…" },
    { id: "fetch", zh: "获取…", en: "Fetch…" },
    { id: "sep1", separator: true },
    {
      id: "history",
      zh: "历史",
      en: "History",
      children: [
        { id: "log", zh: "显示日志", en: "Show log" },
        { id: "reflog", zh: "显示引用日志", en: "Show Reflog" },
        { id: "refbrowse", zh: "浏览引用", en: "Browse References" },
        { id: "revisiongraph", zh: "版本图", en: "Revision graph" },
        { id: "repobrowser", zh: "版本库浏览器", en: "Repo-browser" },
        { id: "blame", zh: "追溯", en: "Blame", filesOnly: true },
      ],
    },
    {
      id: "changes",
      zh: "改动",
      en: "Changes",
      children: [
        { id: "diff", zh: "比较差异", en: "Diff" },
        { id: "prevdiff", zh: "与前一版本比较", en: "Diff with previous version", filesOnly: true },
        { id: "repostatus", zh: "检查修改", en: "Check for modifications" },
        { id: "revert", zh: "还原…", en: "Revert…" },
        { id: "cleanup", zh: "清理…", en: "Clean up…" },
        { id: "resolve", zh: "解决冲突", en: "Resolve" },
        { id: "add", zh: "添加…", en: "Add…" },
      ],
    },
    {
      id: "branchGroup",
      zh: "分支 / 合并",
      en: "Branch / Merge",
      children: [
        { id: "switch", zh: "切换/检出…", en: "Switch/Checkout…" },
        { id: "merge", zh: "合并…", en: "Merge…" },
        { id: "rebase", zh: "变基…", en: "Rebase…" },
        { id: "branch", zh: "创建分支…", en: "Create Branch…" },
        { id: "tag", zh: "创建标记…", en: "Create Tag…" },
      ],
    },
    {
      id: "stash",
      zh: "贮藏",
      en: "Stash",
      children: [
        { id: "stashsave", zh: "贮藏改动", en: "Stash changes" },
        { id: "stashapply", zh: "应用贮藏", en: "Stash Apply" },
        { id: "stashpop", zh: "弹出贮藏", en: "Stash Pop" },
        { id: "stashlist", zh: "贮藏列表", en: "Stash List" },
      ],
    },
    {
      id: "patch",
      zh: "补丁",
      en: "Patch",
      children: [
        { id: "formatpatch", zh: "创建补丁序列…", en: "Create Patch Serial…" },
        { id: "importpatch", zh: "应用补丁序列…", en: "Apply Patch Serial…", filesOnly: true },
      ],
    },
    {
      id: "submodule",
      zh: "子模块",
      en: "Submodule",
      children: [
        { id: "subadd", zh: "添加子模块…", en: "Submodule Add…" },
        { id: "subupdate", zh: "更新子模块…", en: "Submodule Update…" },
        { id: "subsync", zh: "同步子模块", en: "Submodule Sync" },
      ],
    },
    {
      id: "repo",
      zh: "仓库",
      en: "Repository",
      children: [{ id: "export", zh: "导出…", en: "Export…" }],
    },
    { id: "sep2", separator: true },
    {
      id: "tools",
      zh: "TortoiseGit",
      en: "TortoiseGit",
      children: [
        { id: "settings", zh: "设置", en: "Settings" },
        { id: "help", zh: "帮助", en: "Help" },
        { id: "about", zh: "关于", en: "About" },
      ],
    },
  ],
};

  var vcsToolsSource = State.createSource({ loaded: false, svn: null, git: null });
  var vcsToolsLoadingPromise = null;

  function loadVcsTools(client) {
    if (vcsToolsLoadingPromise !== null) return vcsToolsLoadingPromise;
    if (!client || typeof client.vcs !== "function") return Promise.resolve(vcsToolsSource.getSnapshot());
    vcsToolsLoadingPromise = client.vcs("tools")
      .then(function (payload) {
        function one(raw) {
          return {
            available: raw !== null && typeof raw === "object" && raw.available === true,
            commands: raw !== null && typeof raw === "object" && Array.isArray(raw.commands) ? raw.commands : [],
          };
        }
        var next = { loaded: true, svn: one(payload.svn), git: one(payload.git) };
        vcsToolsSource.set(next);
        return next;
      })
      .catch(function () {
        vcsToolsLoadingPromise = null;
        if (vcsToolsSource.getSnapshot().loaded !== true) {
          vcsToolsSource.set({ loaded: false, svn: null, git: null });
        }
        return vcsToolsSource.getSnapshot();
      });
    return vcsToolsLoadingPromise;
  }

  var vcsRepoCache = new Map();
  var VCS_REPO_TTL_MS = 60 * 1000;

  function rootVcsOf(gitFeed) {
    var status = gitFeed === null || gitFeed === undefined ? null : gitFeed.status;
    if (status === null || status === undefined) return null;
    if (status.vcs === "svn" || status.isSvn === true) return "svn";
    if (status.vcs === "git" || status.isRepo === true) return "git";
    return null;
  }

  function probeVcsRepo(client, sessionId, dir, token) {
    if (!client || typeof client.vcs !== "function") return Promise.resolve(null);
    var byToken = typeof token === "string" && token !== "";
    if (!byToken && (typeof sessionId !== "string" || sessionId === "")) return Promise.resolve(null);
    var key = byToken ? "token:" + token : String(sessionId) + "|" + String(dir);
    var cached = vcsRepoCache.get(key);
    if (cached !== undefined && Date.now() - cached.at < VCS_REPO_TTL_MS) return Promise.resolve(cached.value);
    var payload = byToken
      ? { sessionId: sessionId, token: token }
      : { sessionId: sessionId, path: dir };
    return client.vcs("repo", payload)
      .then(function (result) {
        var value = {
          vcs: result.vcs === "git" || result.vcs === "svn" ? result.vcs : null,
          root: typeof result.root === "string" ? result.root : "",
        };
        vcsRepoCache.set(key, { at: Date.now(), value: value });
        return value;
      })
      .catch(function () {
        return null;
      });
  }

  function trimTortoiseSeparators(nodes) {
    var out = [];
    for (var index = 0; index < nodes.length; index += 1) {
      var node = nodes[index];
      if (node.separator === true) {
        if (out.length === 0 || out[out.length - 1].separator === true) continue;
        out.push(node);
        continue;
      }
      out.push(node);
    }
    while (out.length > 0 && out[out.length - 1].separator === true) out.pop();
    return out;
  }

  function filterTortoiseNodes(nodes, isDir, allowed, hidden) {
    var out = [];
    for (var index = 0; index < nodes.length; index += 1) {
      var node = nodes[index];
      if (node.separator === true) {
        out.push(node);
        continue;
      }
      if (Array.isArray(node.children)) {
        var children = filterTortoiseNodes(node.children, isDir, allowed, hidden);
        var hasLeaf = false;
        for (var childIndex = 0; childIndex < children.length; childIndex += 1) {
          if (children[childIndex].separator !== true) {
            hasLeaf = true;
            break;
          }
        }
        if (hasLeaf) {
          var copy = {};
          for (var key in node) {
            if (Object.prototype.hasOwnProperty.call(node, key)) copy[key] = node[key];
          }
          copy.children = children;
          out.push(copy);
        }
        continue;
      }
      if (node.filesOnly === true && isDir === true) continue;
      if (allowed.has(node.id) !== true || hidden.has(node.id) === true) continue;
      out.push(node);
    }
    return trimTortoiseSeparators(out);
  }

  function tortoiseMenuItems(nodes, tool, t, lang) {
    return nodes.map(function (node) {
      var id = "tortoise:" + tool + ":" + node.id;
      if (node.separator === true) return { id: id, separator: true };
      var item = {
        id: id,
        label: uiLabel(t, "tortoise." + tool + "." + node.id, node.zh, node.en, lang),
      };
      if (Array.isArray(node.children)) item.children = tortoiseMenuItems(node.children, tool, t, lang);
      return item;
    });
  }

  function tortoiseMenuEntries(t, lang, vcs, tools, tortoisePrefs, isDir) {
    if (tortoisePrefs === null || tortoisePrefs === undefined || tortoisePrefs.enabled === false) return [];
    if (tools === null || tools === undefined || tools.loaded !== true) return [];
    if (vcs !== "git" && vcs !== "svn") return [];
    var entries = [];
    var toolList = ["svn", "git"];
    for (var index = 0; index < toolList.length; index += 1) {
      var tool = toolList[index];
      var capability = tools[tool];
      if (capability === null || capability === undefined || capability.available !== true) continue;
      var allowed = new Set(Array.isArray(capability.commands) ? capability.commands : []);
      var hiddenRaw = tortoisePrefs.hidden && Array.isArray(tortoisePrefs.hidden[tool]) ? tortoisePrefs.hidden[tool] : [];
      var nodes = filterTortoiseNodes(TORTOISE_MENU[tool], isDir === true, allowed, new Set(hiddenRaw));
      var children = tortoiseMenuItems(nodes, tool, t, lang);
      if (children.length === 0) continue;
      var matches = vcs === tool;
      var toolName = tool === "svn" ? "TortoiseSVN" : "TortoiseGit";
      var entry = {
        id: "tortoise:" + tool,
        label: toolName,
        children: children,
        disabled: matches !== true,
      };
      if (matches !== true) {
        entry.title = tf(t, "tortoise.wrongVcs", { tool: toolName });
      }
      entries.push(entry);
    }
    return entries;
  }

  function launchTortoise(client, sessionId, tool, command, path, token) {
    var payload = { tool: tool, command: command };
    if (typeof token === "string" && token !== "") payload.token = token;
    else {
      payload.sessionId = sessionId;
      payload.path = path;
    }
    if (typeof payload.sessionId === "undefined") payload.sessionId = sessionId;
    return client.vcs("launch", payload);
  }

  /* ------------------------------------------------------------------ *
   * Icons                                                                 *
   * ------------------------------------------------------------------ */

  function Icon(props) {
    var name = props.name;
    var size = props.size || 14;
    var children = null;
    if (name === "file") {
      children = h("path", { d: "M4 1.8h5l3 3V14a.7.7 0 0 1-.7.7H4.7A.7.7 0 0 1 4 14V2.5a.7.7 0 0 1 .7-.7Zm4.6.5v3h3", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" });
    } else if (name === "changes") {
      children = h("path", { d: "M3 4h10M3 8h7M3 12h10", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round" });
    } else if (name === "git") {
      children = h(React.Fragment, null,
        h("circle", { cx: "4", cy: "4", r: "1.8", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("circle", { cx: "4", cy: "12", r: "1.8", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("circle", { cx: "12", cy: "8", r: "1.8", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "M4 5.8v4.4M5.8 12h1.2c2 0 3.2-1.2 3.2-2.4V9.4", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round" })
      );
    } else if (name === "tasks") {
      children = h(React.Fragment, null,
        h("rect", { x: "2.2", y: "2.5", width: "11.6", height: "11", rx: "1.5", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "m5.2 8 1.7 1.7 3.9-4", fill: "none", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round" })
      );
    } else if (name === "terminal") {
      children = h(React.Fragment, null,
        h("rect", { x: "1.8", y: "2.8", width: "12.4", height: "10.4", rx: "1.5", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "m4.5 6.4 2.1 1.9-2.1 1.9M8.5 10h3", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round", strokeLinejoin: "round" })
      );
    } else if (name === "folder") {
      children = h("path", { d: "M1.8 4.2a1 1 0 0 1 1-1h3.1l1.4 1.5h5.9a1 1 0 0 1 1 1v6.1a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1V4.2Z", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" });
    } else if (name === "chevronRight") {
      children = h("path", { d: "m6 3.5 4.5 4.5L6 12.5", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" });
    } else if (name === "chevronDown") {
      children = h("path", { d: "m3.5 6 4.5 4.5L12.5 6", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" });
    } else if (name === "chevronUp") {
      children = h("path", { d: "m3.5 10 4.5-4.5L12.5 10", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" });
    } else if (name === "chevronsLeft") {
      children = h(React.Fragment, null,
        h("path", { d: "m10.5 3.5-4.5 4.5 4.5 4.5", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" }),
        h("path", { d: "m6 3.5-4.5 4.5L6 12.5", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" })
      );
    } else if (name === "split") {
      children = h(React.Fragment, null,
        h("rect", { x: "2", y: "2.5", width: "12", height: "11", rx: "1.2", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "M8 2.5v11", fill: "none", stroke: "currentColor", strokeWidth: "1.2" })
      );
    } else if (name === "panel") {
      children = h(React.Fragment, null,
        h("rect", { x: "1.5", y: "2.5", width: "13", height: "11", rx: "1.5", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "M8 2.5v11", fill: "none", stroke: "currentColor", strokeWidth: "1.2" })
      );
    } else if (name === "brand") {
      children = h(React.Fragment, null,
        h("rect", { x: "1.8", y: "2.5", width: "12.4", height: "11", rx: "1.5", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("rect", { x: "3.6", y: "4.6", width: "1.4", height: "6.8", rx: "0.4", fill: "currentColor" }),
        h("rect", { x: "6", y: "4.6", width: "4", height: "6.8", rx: "0.4", fill: "currentColor" }),
        h("rect", { x: "10.9", y: "4.6", width: "1.4", height: "6.8", rx: "0.4", fill: "currentColor" })
      );
    } else if (name === "bookmark") {
      children = h("path", { d: "M4 2.5h8v11l-4-2.6L4 13.5v-11Z", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" });
    } else if (name === "close") {
      children = h("path", { d: "m4 4 8 8M12 4l-8 8", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round" });
    } else if (name === "refresh") {
      children = h("path", { d: "M13 8a5 5 0 1 1-1.5-3.5M13 2.8v3.1h-3.1", fill: "none", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round" });
    } else if (name === "search") {
      children = h(React.Fragment, null,
        h("circle", { cx: "7", cy: "7", r: "4.2", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "m10.2 10.2 3.2 3.2", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round" })
      );
    } else if (name === "edit") {
      children = h("path", { d: "M3 13h2.5L13 5.5 10.5 3 3 10.5V13Z", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" });
    } else if (name === "save") {
      children = h("path", { d: "M3 2.5h8l2 2V13a.7.7 0 0 1-.7.7H3.7A.7.7 0 0 1 3 13V2.5ZM5.3 2.5v3.4h5V2.5M5 10h6", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" });
    } else if (name === "settings") {
      children = h(React.Fragment, null,
        h("circle", { cx: "8", cy: "8", r: "2.1", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round" })
      );
    } else if (name === "trash") {
      children = h("path", { d: "M3 4.2h10M6 4.2V2.8h4v1.4M4.4 4.2 5 13.3h6l.6-9.1M6.6 6.4v4.5M9.4 6.4v4.5", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round", strokeLinejoin: "round" });
    } else if (name === "plus") {
      children = h("path", { d: "M8 3v10M3 8h10", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round" });
    } else if (name === "copy") {
      children = h(React.Fragment, null,
        h("rect", { x: "5.2", y: "5.2", width: "8.2", height: "8.2", rx: "1", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("path", { d: "M10.8 5.2V3.6a1 1 0 0 0-1-1H3.6a1 1 0 0 0-1 1v6.2a1 1 0 0 0 1 1h1.6", fill: "none", stroke: "currentColor", strokeWidth: "1.2" })
      );
    } else if (name === "warn") {
      children = h("path", { d: "M8 2 14 13H2L8 2Zm0 4.2v3.6M8 11.1v.4", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round", strokeLinejoin: "round" });
    } else if (name === "filter") {
      children = h("path", { d: "M2.2 3h11.6L9.6 8.3v4.1l-3.2 1.4V8.3L2.2 3Z", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" });
    } else if (name === "image") {
      children = h(React.Fragment, null,
        h("rect", { x: "2", y: "3", width: "12", height: "10", rx: "1.2", fill: "none", stroke: "currentColor", strokeWidth: "1.2" }),
        h("circle", { cx: "5.6", cy: "6.2", r: "1.1", fill: "currentColor" }),
        h("path", { d: "m3 12 3.4-3.2 2.2 2 1.9-1.8L13 12", fill: "none", stroke: "currentColor", strokeWidth: "1.2", strokeLinejoin: "round" })
      );
    } else if (name === "stop") {
      children = h("rect", { x: "3.5", y: "3.5", width: "9", height: "9", rx: "1", fill: "currentColor" });
    }
    return h("svg", { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": "true", focusable: "false", className: props.className || undefined }, children);
  }

  /* ------------------------------------------------------------------ *
   * File helpers + cache                                                  *
   * ------------------------------------------------------------------ */

  var IMAGE_EXTS = { png: true, jpg: true, jpeg: true, gif: true, webp: true, bmp: true, svg: true, ico: true, avif: true };
  var TEXT_CACHE_MAX = 8;
  var textCache = new Map();

  function extOf(path) {
    var value = String(path || "");
    var at = value.lastIndexOf(".");
    if (at <= 0) return "";
    return value.slice(at + 1).toLowerCase();
  }

  function isImagePath(path) {
    return IMAGE_EXTS[extOf(path)] === true;
  }

  function isMarkdownPath(path) {
    var ext = extOf(path);
    return ext === "md" || ext === "markdown";
  }

  var markdownChunkPromise = null;

  function loadMarkdownRenderer() {
    if (window.__wsrChunks__ && window.__wsrChunks__.markdown && typeof window.__wsrChunks__.markdown.renderMarkdown === "function") {
      return Promise.resolve(window.__wsrChunks__.markdown);
    }
    if (markdownChunkPromise !== null) return markdownChunkPromise;
    markdownChunkPromise = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = typeof Api.assetUrl === "function" ? Api.assetUrl("/workspace-region/bundle/markdown.js") : "/workspace-region/bundle/markdown.js";
      script.async = true;
      script.addEventListener("load", function () {
        script.remove();
        var renderer = window.__wsrChunks__ && window.__wsrChunks__.markdown;
        if (renderer && typeof renderer.renderMarkdown === "function") resolve(renderer);
        else {
          markdownChunkPromise = null;
          reject(new Error("markdown chunk unavailable"));
        }
      }, { once: true });
      script.addEventListener("error", function () {
        script.remove();
        markdownChunkPromise = null;
        reject(new Error("markdown chunk failed to load"));
      }, { once: true });
      document.head.appendChild(script);
    });
    return markdownChunkPromise;
  }

  function sanitizeMarkdownHtml(html) {
    return String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/\s(href|src)="\s*(?:javascript|vbscript|data:text\/html)[^"]*"/gi, ' $1="#"');
  }

  /* ------------------------------------------------------------------ *
   * Markdown link navigation helpers                                     *
   * ------------------------------------------------------------------ */

  // Cross-file heading anchors are applied once the target tab's markdown
  // finishes rendering; keyed by the tab's `file:<path>` instance key.
  var pendingMarkdownAnchors = new Map();

  function decodeMarkdownLinkPart(value) {
    var raw = typeof value === "string" ? value : "";
    try {
      return decodeURIComponent(raw);
    } catch (_invalidEncoding) {
      return raw;
    }
  }

  function parseMarkdownLinkHref(rawHref) {
    var href = typeof rawHref === "string" ? rawHref.trim() : "";
    var hashAt = href.indexOf("#");
    var beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
    var fragment = hashAt === -1 ? "" : href.slice(hashAt + 1);
    var queryAt = beforeHash.indexOf("?");
    var pathPart = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
    return { href: href, path: pathPart, fragment: fragment };
  }

  function markdownLineFromFragment(fragment) {
    var decoded = decodeMarkdownLinkPart(fragment).trim();
    var match = /^L(\d+)(?:-L?\d+)?$/i.exec(decoded);
    if (match === null) return 0;
    var line = parseInt(match[1], 10);
    return Number.isFinite(line) && line > 0 ? line : 0;
  }

  function normalizePathSlashes(value) {
    return String(value || "").replace(/\\/g, "/");
  }

  function stripTrailingSlashes(value) {
    var text = normalizePathSlashes(value);
    while (text.length > 1 && text.charAt(text.length - 1) === "/") {
      if (/^[A-Za-z]:\/$/.test(text)) break;
      text = text.slice(0, -1);
    }
    return text;
  }

  function normalizeAbsoluteLinkPath(value) {
    var text = normalizePathSlashes(String(value || "").trim());
    if (text === "") return "";
    var prefix = "";
    var rest = text;
    if (text.indexOf("//") === 0) {
      prefix = "//";
      rest = text.slice(2);
    } else if (/^[A-Za-z]:\//.test(text)) {
      prefix = text.slice(0, 3);
      rest = text.slice(3);
    } else if (text.charAt(0) === "/") {
      prefix = "/";
      rest = text.slice(1);
    }
    var parts = [];
    var segments = rest.split("/");
    for (var index = 0; index < segments.length; index += 1) {
      var segment = segments[index];
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (parts.length > 0) parts.pop();
        continue;
      }
      parts.push(segment);
    }
    return prefix + parts.join("/");
  }

  function dirnameOfLinkPath(value) {
    var text = stripTrailingSlashes(value);
    var at = text.lastIndexOf("/");
    if (at === -1) return "";
    if (at === 0) return "/";
    if (/^[A-Za-z]:$/.test(text.slice(0, at))) return text.slice(0, at + 1);
    return text.slice(0, at);
  }

  function joinAbsoluteLinkPath(baseDir, relPath) {
    var rel = normalizePathSlashes(relPath);
    if (rel.charAt(0) === "/" || /^[A-Za-z]:\//.test(rel) || rel.indexOf("//") === 0) {
      return normalizeAbsoluteLinkPath(rel);
    }
    var base = stripTrailingSlashes(baseDir);
    if (base === "") return normalizeAbsoluteLinkPath(rel);
    return normalizeAbsoluteLinkPath(base.charAt(base.length - 1) === "/" ? base + rel : base + "/" + rel);
  }

  function comparableLinkPath(value) {
    var text = stripTrailingSlashes(value);
    return /^[A-Za-z]:\//.test(text) || text.indexOf("//") === 0 ? text.toLowerCase() : text;
  }

  function relativePathInsideLinkRoot(rootValue, targetValue) {
    var root = stripTrailingSlashes(rootValue);
    var target = stripTrailingSlashes(targetValue);
    if (root === "" || target === "") return "";
    var foldCase = /^[A-Za-z]:\//.test(root) || root.indexOf("//") === 0;
    var compareRoot = foldCase ? root.toLowerCase() : root;
    var compareTarget = foldCase ? target.toLowerCase() : target;
    var prefix = compareRoot.charAt(compareRoot.length - 1) === "/" ? compareRoot : compareRoot + "/";
    if (compareTarget.slice(0, prefix.length) !== prefix || target.length <= prefix.length) return "";
    return target.slice(prefix.length);
  }

  function resolveWorkspaceRelativeLinkPath(baseDir, linkPath) {
    var stack = baseDir === "" ? [] : String(baseDir).split("/").filter(function (part) { return part !== ""; });
    var segments = normalizePathSlashes(linkPath).split("/");
    for (var index = 0; index < segments.length; index += 1) {
      var segment = segments[index];
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (stack.length === 0) return null;
        stack.pop();
        continue;
      }
      stack.push(segment);
    }
    return stack.join("/");
  }

  function linkPathIsAbsolute(value) {
    var text = normalizePathSlashes(value);
    return text.charAt(0) === "/" || /^[A-Za-z]:\//.test(text) || text.indexOf("//") === 0;
  }

  /**
   * Classify a markdown link target relative to the current tab. Workspace
   * files resolve against their workspace directory; external tabs resolve
   * against their absolute directory. Results outside the workspace stay
   * absolute and open through the existing external-tab route.
   */
  function resolveMarkdownFileTarget(row, workspace, linkPath) {
    var decoded = decodeMarkdownLinkPart(linkPath).trim();
    if (decoded === "" || /[\u0000-\u001f\u007f]/.test(decoded)) return null;
    if (decoded === "~" || decoded.indexOf("~/") === 0 || decoded.indexOf("~\\") === 0) {
      return { kind: "query", path: normalizePathSlashes(decoded) };
    }
    var pathText = normalizePathSlashes(decoded);
    var workspaceRoot = workspace && typeof workspace.rootPath === "string" ? stripTrailingSlashes(workspace.rootPath) : "";
    var currentPath = row && typeof row.path === "string" ? normalizePathSlashes(row.path) : "";
    var currentExternal = row !== null && row !== undefined && row.external === true;
    if (linkPathIsAbsolute(pathText)) {
      var absolute = normalizeAbsoluteLinkPath(pathText);
      if (workspaceRoot !== "") {
        var insideAbsolute = relativePathInsideLinkRoot(workspaceRoot, absolute);
        if (insideAbsolute !== "") return { kind: "workspace", path: insideAbsolute };
      }
      return { kind: "external", path: absolute };
    }
    if (currentExternal === true) {
      var fromExternal = joinAbsoluteLinkPath(dirnameOfLinkPath(currentPath), pathText);
      if (workspaceRoot !== "") {
        var insideFromExternal = relativePathInsideLinkRoot(workspaceRoot, fromExternal);
        if (insideFromExternal !== "") return { kind: "workspace", path: insideFromExternal };
      }
      return { kind: "external", path: fromExternal };
    }
    if (workspaceRoot !== "") {
      var relative = resolveWorkspaceRelativeLinkPath(dirnameOfLinkPath(currentPath), pathText);
      if (relative !== null) return { kind: "workspace", path: relative };
      var currentAbsolute = joinAbsoluteLinkPath(workspaceRoot, currentPath);
      return { kind: "external", path: joinAbsoluteLinkPath(dirnameOfLinkPath(currentAbsolute), pathText) };
    }
    return null;
  }

  function markdownHeadingSlug(value, renderer) {
    if (renderer && typeof renderer.slugifyHeading === "function") {
      try {
        return renderer.slugifyHeading(value);
      } catch (_slugFailed) {
        /* fall through to the local approximation */
      }
    }
    return String(value || "").trim().toLowerCase().replace(/\s+/g, "-");
  }

  function findMarkdownHeading(root, fragment, renderer) {
    if (!root || typeof root.querySelectorAll !== "function") return null;
    var raw = String(fragment || "").trim();
    if (raw === "") return null;
    var decoded = decodeMarkdownLinkPart(raw).trim();
    var candidates = [];
    function addCandidate(value) {
      var text = String(value || "").trim();
      if (text === "" || candidates.indexOf(text) !== -1) return;
      candidates.push(text);
      var lower = text.toLowerCase();
      if (candidates.indexOf(lower) === -1) candidates.push(lower);
    }
    addCandidate(raw);
    addCandidate(decoded);
    addCandidate(markdownHeadingSlug(decoded, renderer));
    addCandidate(markdownHeadingSlug(raw, renderer));
    var headings = root.querySelectorAll("h1,h2,h3,h4,h5,h6,[data-md-slug]");
    var index;
    for (index = 0; index < headings.length; index += 1) {
      var slug = headings[index].getAttribute("data-md-slug") || "";
      if (slug !== "" && candidates.indexOf(slug) !== -1) return headings[index];
    }
    for (index = 0; index < headings.length; index += 1) {
      if (headings[index].id !== "" && candidates.indexOf(headings[index].id) !== -1) return headings[index];
    }
    for (index = 0; index < headings.length; index += 1) {
      var element = headings[index];
      var lowerSlug = String(element.getAttribute("data-md-slug") || "").toLowerCase();
      if (lowerSlug !== "" && candidates.indexOf(lowerSlug) !== -1) return element;
      var text = String(element.textContent || "").trim();
      if (text === "") continue;
      if (candidates.indexOf(text.toLowerCase()) !== -1) return element;
      if (candidates.indexOf(markdownHeadingSlug(text, renderer)) !== -1) return element;
    }
    return null;
  }

  function scrollMarkdownAnchor(root, fragment, renderer) {
    var heading = findMarkdownHeading(root, fragment, renderer);
    if (heading !== null) {
      try {
        heading.scrollIntoView({ block: "start", inline: "nearest" });
        return true;
      } catch (_unavailable) {
        return false;
      }
    }
    var line = markdownLineFromFragment(fragment);
    return line > 0 && scrollMarkdownToPhysicalLine(root, line);
  }

  function openMarkdownExternalUrl(rawUrl) {
    var url = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (url === "" || url.length > 4096 || /[\u0000-\u001f\u007f]/.test(url)) return false;
    var parsed;
    try {
      parsed = new URL(url);
    } catch (_invalidUrl) {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (embeddedShell) return postToShell("wsr:open-url", { url: parsed.href });
    try {
      window.open(parsed.href, "_blank", "noopener,noreferrer");
      return true;
    } catch (_unavailable) {
      return false;
    }
  }

  var mermaidRuntimePromise = null;

  function loadMermaidRuntime() {
    if (window.mermaid && typeof window.mermaid.render === "function") {
      return Promise.resolve(window.mermaid);
    }
    if (mermaidRuntimePromise !== null) return mermaidRuntimePromise;
    mermaidRuntimePromise = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = typeof Api.assetUrl === "function" ? Api.assetUrl("/workspace-region/bundle/mermaid.min.js") : "/workspace-region/bundle/mermaid.min.js";
      script.async = true;
      script.setAttribute("data-wsr-chunk", "mermaid.min.js");
      script.addEventListener("load", function () {
        var runtime = window.mermaid;
        if (runtime && typeof runtime.render === "function") resolve(runtime);
        else {
          mermaidRuntimePromise = null;
          reject(new Error("mermaid runtime unavailable"));
        }
      }, { once: true });
      script.addEventListener("error", function () {
        mermaidRuntimePromise = null;
        reject(new Error("mermaid chunk failed to load"));
      }, { once: true });
      document.head.appendChild(script);
    });
    return mermaidRuntimePromise;
  }

  var HTML_IFRAME_SANDBOX = "allow-scripts allow-popups allow-modals";
  var JSONL_VIRTUAL_LINES = 1000;
  var JSONL_ROW_HEIGHT = 26.5;
  // Large text/code previews use content-visibility chunks (same idea as the
  // old client). Every physical line stays its own grid row, so soft wrap,
  // line numbers and in-file find/replace behave exactly like edit mode.
  var CODE_CHUNK_LINES = 100;
  var LARGE_PREVIEW_LINES = 1500;
  var LARGE_PREVIEW_BYTES = 400000;
  var CODE_LINE_HEIGHT = 18;

  function parseJsonlLine(line) {
    var trimmed = String(line || "").trim();
    if (trimmed === "") return { ok: false, error: "" };
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch (error) {
      return { ok: false, error: Api.errorMessage(error) };
    }
  }

  function summarizeJsonl(value) {
    if (value === null) return "null";
    if (Array.isArray(value)) return "[" + String(value.length) + " items]";
    if (typeof value === "object") {
      var entries = Object.entries(value);
      if (entries.length === 0) return "{}";
      var parts = entries.map(function (pair) {
        var item = pair[1];
        var shown;
        if (Array.isArray(item)) shown = "[" + "…" + String(item.length) + "]";
        else if (item !== null && typeof item === "object") shown = "{…}";
        else shown = JSON.stringify(item) === undefined ? String(item) : JSON.stringify(item);
        return pair[0] + ": " + shown;
      });
      var text = "{" + parts.join(", ") + "}";
      return text.length <= 200 ? text : text.slice(0, 199) + "…";
    }
    var literal = JSON.stringify(value);
    if (literal === undefined) literal = String(value);
    return literal.length <= 200 ? literal : literal.slice(0, 199) + "…";
  }

  function lineCountOfText(text) {
    if (typeof text !== "string" || text.length === 0) return 0;
    var count = 1;
    var at = text.indexOf("\n");
    while (at !== -1) {
      count += 1;
      at = text.indexOf("\n", at + 1);
    }
    return count;
  }

  function physicalLineStarts(text) {
    var starts = [0];
    var source = typeof text === "string" ? text : "";
    for (var index = 0; index < source.length; index += 1) {
      var code = source.charCodeAt(index);
      if (code === 13) {
        if (source.charCodeAt(index + 1) === 10) index += 1;
        starts.push(index + 1);
      } else if (code === 10) {
        starts.push(index + 1);
      }
    }
    return starts;
  }

  function lineIndexForOffset(starts, offset) {
    var target = Math.max(0, offset);
    var low = 0;
    var high = starts.length - 1;
    while (low <= high) {
      var mid = (low + high) >> 1;
      if (starts[mid] <= target) low = mid + 1;
      else high = mid - 1;
    }
    return Math.max(0, high);
  }

  function lineStartOffsetForLine(starts, line) {
    if (!Array.isArray(starts) || starts.length === 0) return 0;
    var index = Math.max(0, Math.min(starts.length - 1, Math.floor(Number(line) || 1) - 1));
    return typeof starts[index] === "number" ? starts[index] : 0;
  }

  function textareaDisplayText(text) {
    return typeof text === "string" ? text.replace(/\r\n?/g, "\n") : "";
  }

  function rawLineStartOffset(text, line) {
    if (typeof text !== "string" || text === "") return 0;
    var starts = physicalLineStarts(text);
    var index = Math.max(0, Math.min(starts.length - 1, Math.floor(Number(line) || 1) - 1));
    return starts[index] || 0;
  }

  function buildRowPrefix(rows) {
    var prefix = [0];
    var total = 0;
    for (var index = 0; index < rows.length; index += 1) {
      var count = rows[index] > 0 ? rows[index] : 1;
      total += count;
      prefix.push(total);
    }
    return prefix;
  }

  function textareaOffsetOf(rawText, offset) {
    if (typeof rawText !== "string" || typeof offset !== "number" || offset <= 0) return 0;
    var dropped = 0;
    var at = 0;
    while (at < offset) {
      var next = rawText.indexOf("\r", at);
      if (next === -1 || next >= offset) break;
      dropped += 1;
      at = next + 1;
    }
    return Math.max(0, offset - dropped);
  }

  function textareaLineHeight(area) {
    try {
      var value = parseFloat(getComputedStyle(area).lineHeight);
      return Number.isFinite(value) && value > 0 ? value : 18;
    } catch (_unavailable) {
      return 18;
    }
  }

  /**
   * Rectangles of a display-text offset range inside a textarea (content
   * coordinates, before subtracting the textarea's scroll offset). A hidden
   * mirror with the same typography measures soft-wrapped fragments, and
   * `lineTopOf` supplies the wrap-aware physical line top so matches stay
   * aligned when the textarea is scrolled or soft-wrapped.
   */
  function editorMatchHighlightRects(area, displayText, displayStart, displayEnd, wrapOn, lineTopOf) {
    if (!area || typeof displayText !== "string" || displayEnd <= displayStart) return [];
    if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") return [];
    var cs = null;
    try {
      cs = window.getComputedStyle(area);
    } catch (_unavailable) {
      cs = null;
    }
    if (cs === null || cs === undefined) return [];
    var paddingLeft = parseFloat(cs.paddingLeft) || 0;
    var paddingRight = parseFloat(cs.paddingRight) || 0;
    var lineHeight = parseFloat(cs.lineHeight) || 18;
    var width = Math.max(0, (typeof area.clientWidth === "number" ? area.clientWidth : 0) - paddingLeft - paddingRight);
    var starts = physicalLineStarts(displayText);
    var startLine = lineIndexForOffset(starts, displayStart);
    var endLine = lineIndexForOffset(starts, Math.max(displayStart, displayEnd - 1));
    var probe = document.createElement("div");
    probe.className = "wsr-editorMirror";
    probe.setAttribute("aria-hidden", "true");
    var style = probe.style;
    style.position = "absolute";
    style.left = "-100000px";
    style.top = "0";
    style.visibility = "hidden";
    style.pointerEvents = "none";
    style.whiteSpace = wrapOn === true ? "pre-wrap" : "pre";
    style.overflowWrap = wrapOn === true ? "anywhere" : "normal";
    style.wordBreak = "normal";
    style.width = String(width) + "px";
    if (cs.fontFamily) style.fontFamily = cs.fontFamily;
    if (cs.fontSize) style.fontSize = cs.fontSize;
    if (cs.fontWeight) style.fontWeight = cs.fontWeight;
    if (cs.fontStyle) style.fontStyle = cs.fontStyle;
    if (cs.letterSpacing) style.letterSpacing = cs.letterSpacing;
    if (cs.wordSpacing) style.wordSpacing = cs.wordSpacing;
    if (cs.tabSize) style.tabSize = cs.tabSize;
    style.lineHeight = String(lineHeight) + "px";
    style.padding = "0";
    style.margin = "0";
    style.border = "0";
    style.boxSizing = "content-box";
    document.body.appendChild(probe);
    var rects = [];
    try {
      var probeBox = probe.getBoundingClientRect();
      for (var line = startLine; line <= endLine; line += 1) {
        var lineStart = starts[line] || 0;
        var lineEnd = line + 1 < starts.length ? starts[line + 1] : displayText.length;
        if (lineEnd > lineStart && displayText.charCodeAt(lineEnd - 1) === 10) lineEnd -= 1;
        var lineText = displayText.slice(lineStart, lineEnd);
        var colStart = Math.max(0, Math.min(lineText.length, displayStart - lineStart));
        var colEnd = Math.max(colStart, Math.min(lineText.length, displayEnd - lineStart));
        if (colEnd <= colStart) continue;
        var lineTop = typeof lineTopOf === "function" ? lineTopOf(line + 1) : null;
        if (lineTop === null || lineTop === undefined || !Number.isFinite(lineTop)) continue;
        probe.textContent = lineText;
        var node = probe.firstChild;
        if (node === null || node === undefined) continue;
        var range = document.createRange();
        range.setStart(node, colStart);
        range.setEnd(node, colEnd);
        var fragments = range.getClientRects();
        for (var index = 0; index < fragments.length; index += 1) {
          var fragment = fragments[index];
          if (!fragment || fragment.width <= 0 || fragment.height <= 0) continue;
          rects.push({
            line: line + 1,
            left: paddingLeft + (fragment.left - probeBox.left),
            top: lineTop + (fragment.top - probeBox.top),
            width: fragment.width,
            height: fragment.height,
          });
        }
      }
    } catch (_unavailable2) {
      return rects;
    } finally {
      if (probe.parentNode !== null && probe.parentNode !== undefined) probe.parentNode.removeChild(probe);
    }
    return rects;
  }

  function scrollTextareaToLine(area, line) {
    if (!area) return;
    var lineHeight = textareaLineHeight(area);
    var paddingTop = 0;
    try {
      paddingTop = parseFloat(getComputedStyle(area).paddingTop) || 0;
    } catch (_unavailable) {
      paddingTop = 0;
    }
    var target = Math.max(1, Math.floor(Number(line) || 1));
    var top = paddingTop + (target - 1) * lineHeight;
    area.scrollTop = Math.max(0, top - Math.max(0, (area.clientHeight - lineHeight) / 2));
  }

  function selectTextareaText(area, rawText, start, end, focus) {
    if (!area) return;
    var from = Math.max(0, textareaOffsetOf(rawText, start));
    var to = Math.max(from, textareaOffsetOf(rawText, end));
    try {
      if (focus === true && typeof area.focus === "function") area.focus();
      if (typeof area.setSelectionRange === "function") area.setSelectionRange(from, to);
    } catch (_unavailable) {
      /* selection is a progressive enhancement */
    }
  }

  function parseLineNumberInput(value) {
    var raw = typeof value === "string" ? value.trim() : "";
    if (!/^\d+$/.test(raw)) return null;
    var parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  function finderPatternError(query, useRegex) {
    if (query === "" || useRegex !== true) return null;
    try {
      new RegExp(query, "g");
      return null;
    } catch (error) {
      return Api.errorMessage(error);
    }
  }

  function escapeRegexLiteral(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function finderReplaceAll(text, query, replacement, matchCase, useRegex) {
    if (query === "") return text;
    if (useRegex === true) {
      try {
        return text.replace(new RegExp(query, "g" + (matchCase === true ? "" : "i")), replacement);
      } catch (_invalid) {
        return text;
      }
    }
    if (matchCase === true) return text.split(query).join(replacement);
    return text.replace(new RegExp(escapeRegexLiteral(query), "gi"), function () { return replacement; });
  }

  function createTextMatchScanner(text, query, options) {
    var opts = options || {};
    var subject = typeof text === "string" ? text : "";
    var rawQuery = typeof query === "string" ? query : "";
    var literal = opts.useRegex !== true;
    var matchCase = opts.matchCase === true;
    var offsets = [];
    var lengths = literal ? null : [];
    var literalLength = 0;
    var haystack = null;
    var needle = "";
    var regex = null;
    var cursor = 0;
    var complete = rawQuery === "" || subject === "";
    if (!complete && literal) {
      haystack = matchCase ? subject : subject.toLowerCase();
      needle = matchCase ? rawQuery : rawQuery.toLowerCase();
      literalLength = needle.length;
      complete = literalLength === 0;
    } else if (!complete) {
      try {
        regex = new RegExp(rawQuery, "g" + (matchCase ? "" : "i"));
      } catch (_invalid) {
        complete = true;
      }
    }
    var scanner = {
      get length() {
        return offsets.length;
      },
      get complete() {
        return complete;
      },
      get(index) {
        var at = Math.floor(Number(index));
        if (!Number.isFinite(at) || at < 0 || at >= offsets.length) return undefined;
        return { at: offsets[at], len: literal ? literalLength : lengths[at] };
      },
      scanChunk(maxChars) {
        if (complete) return true;
        var limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : Infinity;
        if (literal) {
          var chunkEnd = limit === Infinity ? subject.length : Math.min(subject.length, cursor + limit);
          while (cursor < chunkEnd) {
            var at = haystack.indexOf(needle, cursor);
            if (at === -1) {
              complete = true;
              break;
            }
            offsets.push(at);
            cursor = at + literalLength;
          }
          if (cursor >= subject.length) complete = true;
          return complete;
        }
        var regexEnd = limit === Infinity ? subject.length : Math.min(subject.length, cursor + limit);
        while (cursor < regexEnd) {
          regex.lastIndex = cursor;
          var match = regex.exec(subject);
          if (match === null) {
            complete = true;
            break;
          }
          if (match[0].length === 0) {
            cursor = match.index + 1;
            continue;
          }
          offsets.push(match.index);
          lengths.push(match[0].length);
          cursor = regex.lastIndex;
        }
        if (cursor >= subject.length) complete = true;
        return complete;
      },
      finish() {
        var guard = 0;
        while (!complete && guard < 100000) {
          scanner.scanChunk(Infinity);
          guard += 1;
        }
        return scanner;
      },
    };
    return scanner;
  }

  function finderMatches(text, query, matchCase, useRegex) {
    var scanner = createTextMatchScanner(text, query, { matchCase: matchCase, useRegex: useRegex });
    scanner.finish();
    var out = [];
    for (var index = 0; index < scanner.length; index += 1) out.push(scanner.get(index));
    return out;
  }

  function buildFindLineRanges(lines, starts, matches, activeIndex) {
    var rangesByLine = new Map();
    for (var index = 0; index < matches.length; index += 1) {
      var match = matches[index];
      if (!match) continue;
      var startLine = lineIndexForOffset(starts, match.at);
      var endLine = lineIndexForOffset(starts, Math.max(match.at, match.at + match.len - 1));
      if (startLine >= lines.length) continue;
      if (endLine >= lines.length) endLine = lines.length - 1;
      for (var line = startLine; line <= endLine; line += 1) {
        var lineStart = starts[line];
        var lineLength = lines[line] === undefined ? 0 : lines[line].length;
        var colStart = Math.max(0, Math.min(lineLength, match.at - lineStart));
        var colEnd = Math.max(colStart, Math.min(lineLength, match.at + match.len - lineStart));
        if (colEnd <= colStart) continue;
        var list = rangesByLine.get(line);
        if (list === undefined) {
          list = [];
          rangesByLine.set(line, list);
        }
        list.push({ start: colStart, end: colEnd, active: index === activeIndex });
      }
    }
    return rangesByLine;
  }

  function renderHighlightedLine(text, ranges) {
    var value = typeof text === "string" ? text : "";
    if (!Array.isArray(ranges) || ranges.length === 0) return value;
    var parts = [];
    var cursor = 0;
    for (var index = 0; index < ranges.length; index += 1) {
      var range = ranges[index];
      var from = Math.max(cursor, Math.min(value.length, range.start));
      var to = Math.max(from, Math.min(value.length, range.end));
      if (to <= from) continue;
      if (from > cursor) parts.push(value.slice(cursor, from));
      parts.push(
        h(
          "mark",
          {
            key: "hit-" + String(index) + "-" + String(from),
            className: range.active === true ? "wsr-findHit wsr-findHitActive" : "wsr-findHit",
          },
          value.slice(from, to),
        ),
      );
      cursor = to;
    }
    if (cursor < value.length) parts.push(value.slice(cursor));
    return parts.length === 0 ? value : parts;
  }

  function markdownTextNodes(root) {
    var nodes = [];
    if (!root) return nodes;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    for (var node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.nodeValue === "") continue;
      var parent = node.parentElement;
      if (parent && parent.closest("script,style,mark[data-wsr-find]")) continue;
      nodes.push(node);
    }
    return nodes;
  }

  function clearMarkdownFind(root) {
    if (root) {
      var marks = root.querySelectorAll("mark[data-wsr-find]");
      for (var index = 0; index < marks.length; index += 1) {
        var mark = marks[index];
        var parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
        parent.normalize();
      }
    }
    try {
      if (typeof CSS !== "undefined" && CSS && CSS.highlights) {
        CSS.highlights.delete("wsr-md-find");
        CSS.highlights.delete("wsr-md-find-active");
      }
    } catch (_unavailable) {
      /* highlight registry unavailable */
    }
  }

  function scrollMarkdownToPhysicalLine(root, line) {
    if (!root) return false;
    var nodes = root.querySelectorAll("[data-src-line]");
    var target = Math.max(1, Math.floor(Number(line) || 1));
    var before = null;
    var beforeLine = -Infinity;
    var after = null;
    var afterLine = Infinity;
    for (var index = 0; index < nodes.length; index += 1) {
      var at = parseInt(nodes[index].getAttribute("data-src-line"), 10);
      if (!Number.isFinite(at)) continue;
      if (at <= target && at > beforeLine) {
        before = nodes[index];
        beforeLine = at;
      }
      if (at >= target && at < afterLine) {
        after = nodes[index];
        afterLine = at;
      }
    }
    var block = before || after;
    if (!block) return false;
    try {
      block.scrollIntoView({ block: "center", inline: "nearest" });
      return true;
    } catch (_unavailable) {
      return false;
    }
  }

  function scrollJsonlToPhysicalLine(root, line) {
    if (!root) return false;
    var total = parseInt(root.getAttribute("data-line-count") || "", 10);
    var target = Math.max(1, Math.floor(Number(line) || 1));
    if (Number.isFinite(total) && total > 0) target = Math.min(target, total);
    if (root.getAttribute("data-virtual") === "true") {
      var viewport = root.clientHeight || 0;
      var center = Math.max(0, (viewport - JSONL_ROW_HEIGHT) / 2);
      root.scrollTop = Math.max(0, (target - 1) * JSONL_ROW_HEIGHT - center);
      return true;
    }
    var row = root.querySelector('[data-jsonl-line="' + String(target) + '"]');
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "center", inline: "nearest" });
      return true;
    }
    return false;
  }

  function jsonlFirstVisibleLine(root, totalLines) {
    if (!root) return 1;
    var virtual = typeof root.getAttribute === "function" && root.getAttribute("data-virtual") === "true";
    if (virtual === true) {
      var scrollTop = typeof root.scrollTop === "number" ? root.scrollTop : 0;
      var line = Math.floor(Math.max(0, scrollTop - 4) / JSONL_ROW_HEIGHT) + 1;
      var total = parseInt(root.getAttribute("data-line-count") || "", 10);
      if (!Number.isFinite(total) || total <= 0) total = totalLines;
      if (Number.isFinite(total) && total > 0) line = Math.min(line, total);
      return Math.max(1, line);
    }
    if (typeof root.querySelectorAll !== "function") return 1;
    var rows = root.querySelectorAll("[data-jsonl-line]");
    if (!rows || rows.length === 0) return 1;
    var boxRect;
    try {
      boxRect = root.getBoundingClientRect();
    } catch (_unavailable) {
      return 1;
    }
    var topEdge = boxRect.top + 0.5;
    var low = 0;
    var high = rows.length;
    while (low < high) {
      var mid = (low + high) >> 1;
      var rect;
      try {
        rect = rows[mid].getBoundingClientRect();
      } catch (_unavailable2) {
        return 1;
      }
      if (rect.bottom > topEdge) high = mid;
      else low = mid + 1;
    }
    if (low >= rows.length) return Math.max(1, totalLines || 1);
    var value = parseInt(rows[low].getAttribute("data-jsonl-line") || "", 10);
    return Number.isFinite(value) && value > 0 ? value : 1;
  }

  function jsonlLineVisible(root, line) {
    if (!root) return false;
    var virtual = typeof root.getAttribute === "function" && root.getAttribute("data-virtual") === "true";
    if (virtual === true) {
      var scrollTop = typeof root.scrollTop === "number" ? root.scrollTop : 0;
      var viewport = typeof root.clientHeight === "number" ? root.clientHeight : 0;
      var top = 4 + (Math.max(1, line) - 1) * JSONL_ROW_HEIGHT;
      return top + JSONL_ROW_HEIGHT > scrollTop && top < scrollTop + viewport;
    }
    if (typeof root.querySelector !== "function") return false;
    var row = root.querySelector('[data-jsonl-line="' + String(line) + '"]');
    if (!row) return false;
    try {
      var boxRect = root.getBoundingClientRect();
      var rect = row.getBoundingClientRect();
      return rect.bottom > boxRect.top + 0.5 && rect.top < boxRect.bottom - 0.5;
    } catch (_unavailable) {
      return false;
    }
  }

  function markdownMatchRect(match) {
    if (!match) return null;
    try {
      if (match.mark && typeof match.mark.getBoundingClientRect === "function") {
        return match.mark.getBoundingClientRect();
      }
      if (match.node && typeof document !== "undefined" && document && typeof document.createRange === "function") {
        var value = match.node.nodeValue || "";
        var start = Math.max(0, Math.min(value.length, match.at));
        var end = Math.max(start, Math.min(value.length, match.at + match.len));
        if (end <= start) return null;
        var range = document.createRange();
        range.setStart(match.node, start);
        range.setEnd(match.node, end);
        var rect = range.getBoundingClientRect();
        if (rect && (rect.height > 0 || rect.width > 0)) return rect;
        var rects = typeof range.getClientRects === "function" ? range.getClientRects() : null;
        if (rects && rects.length > 0) return rects[0];
      }
    } catch (_unavailable) {
      return null;
    }
    return null;
  }

  function markdownScrollerOf(root) {
    if (!root || typeof root.closest !== "function") return null;
    return root.closest(".wsr-mdScroll");
  }

  function firstVisibleMarkdownMatchIndex(matches, root) {
    if (!Array.isArray(matches) || matches.length === 0) return 0;
    var scroller = markdownScrollerOf(root);
    if (!scroller || typeof scroller.getBoundingClientRect !== "function") return 0;
    var boxRect;
    try {
      boxRect = scroller.getBoundingClientRect();
    } catch (_unavailable) {
      return 0;
    }
    var topEdge = boxRect.top + 0.5;
    // Matches are collected in document order, so their vertical positions
    // are monotonic; binary search the first one at or below the viewport top.
    var low = 0;
    var high = matches.length;
    while (low < high) {
      var mid = (low + high) >> 1;
      var rect = markdownMatchRect(matches[mid]);
      if (rect !== null && rect.bottom > topEdge) high = mid;
      else low = mid + 1;
    }
    if (low < matches.length) {
      var found = markdownMatchRect(matches[low]);
      if (found !== null && found.bottom > topEdge) return low;
    }
    return 0;
  }

  function markdownMatchVisible(match, root) {
    var scroller = markdownScrollerOf(root);
    if (!scroller) return false;
    var rect = markdownMatchRect(match);
    if (!rect) return false;
    try {
      var boxRect = scroller.getBoundingClientRect();
      return rect.bottom > boxRect.top + 0.5 && rect.top < boxRect.bottom - 0.5;
    } catch (_unavailable) {
      return false;
    }
  }

  function findInMarkdownDom(root, query, matchCase, useRegex, patternError) {
    clearMarkdownFind(root);
    if (!root || query === "" || patternError !== null) return { matches: [], api: false };
    var nodes = markdownTextNodes(root);
    var supportsApi = false;
    try {
      supportsApi = typeof CSS !== "undefined" && CSS && CSS.highlights && typeof Highlight === "function";
    } catch (_unavailable) {
      supportsApi = false;
    }
    if (supportsApi) {
      var matches = [];
      var all = new Highlight();
      for (var n = 0; n < nodes.length; n += 1) {
        var node = nodes[n];
        var value = node.nodeValue || "";
        var scanner = createTextMatchScanner(value, query, { matchCase: matchCase, useRegex: useRegex });
        scanner.finish();
        for (var m = 0; m < scanner.length; m += 1) {
          var hit = scanner.get(m);
          var range = document.createRange();
          range.setStart(node, hit.at);
          range.setEnd(node, hit.at + hit.len);
          all.add(range);
          matches.push({ node: node, at: hit.at, len: hit.len });
        }
      }
      if (matches.length > 0) CSS.highlights.set("wsr-md-find", all);
      return { matches: matches, api: true };
    }
    var marks = [];
    for (var t = 0; t < nodes.length; t += 1) {
      var textNode = nodes[t];
      var text = textNode.nodeValue || "";
      var found = finderMatches(text, query, matchCase, useRegex);
      if (found.length === 0) continue;
      var frag = document.createDocumentFragment();
      var from = 0;
      for (var f = 0; f < found.length; f += 1) {
        var item = found[f];
        if (item.at > from) frag.appendChild(document.createTextNode(text.slice(from, item.at)));
        var mark = document.createElement("mark");
        mark.setAttribute("data-wsr-find", String(marks.length));
        mark.className = "wsr-mdHit";
        mark.textContent = text.slice(item.at, item.at + item.len);
        frag.appendChild(mark);
        marks.push(mark);
        from = item.at + item.len;
      }
      if (from < text.length) frag.appendChild(document.createTextNode(text.slice(from)));
      if (textNode.parentNode) textNode.parentNode.replaceChild(frag, textNode);
    }
    return { matches: marks.map(function (mark) { return { mark: mark }; }), api: false };
  }

  function activateMarkdownMatch(matches, index, skipScroll) {
    if (!Array.isArray(matches) || matches.length === 0) {
      try {
        if (typeof CSS !== "undefined" && CSS && CSS.highlights) CSS.highlights.delete("wsr-md-find-active");
      } catch (_unavailable) {
        /* ignore */
      }
      return;
    }
    var match = matches[index];
    if (!match) return;
    if (match.api !== true) {
      for (var indexMark = 0; indexMark < matches.length; indexMark += 1) {
        var mark = matches[indexMark].mark;
        if (!mark) continue;
        if (indexMark === index) mark.classList.add("wsr-mdHitActive");
        else mark.classList.remove("wsr-mdHitActive");
      }
      if (skipScroll !== true && match.mark && typeof match.mark.scrollIntoView === "function") {
        match.mark.scrollIntoView({ block: "center", inline: "nearest" });
      }
      return;
    }
    try {
      if (typeof CSS === "undefined" || !CSS || !CSS.highlights || typeof Highlight !== "function") return;
      var range = document.createRange();
      range.setStart(match.node, match.at);
      range.setEnd(match.node, match.at + match.len);
      var active = new Highlight();
      active.add(range);
      CSS.highlights.set("wsr-md-find-active", active);
      if (skipScroll !== true && match.node.parentElement && typeof match.node.parentElement.scrollIntoView === "function") {
        match.node.parentElement.scrollIntoView({ block: "center", inline: "nearest" });
      }
    } catch (_unavailable) {
      /* range detached by a render */
    }
  }


  var terminalRuntimePromise = null;

  function loadTerminalRuntime() {
    if (window.__wsrTerminalRuntime) return Promise.resolve(window.__wsrTerminalRuntime);
    if (terminalRuntimePromise !== null) return terminalRuntimePromise;
    function loadChunkScript(src) {
      return new Promise(function (resolve, reject) {
        var existing = document.querySelector('script[data-wsr-chunk="' + src + '"]');
        if (existing && existing.getAttribute("data-loaded") === "true") {
          resolve();
          return;
        }
        var script = document.createElement("script");
        script.src = src;
        script.async = true;
        script.setAttribute("data-wsr-chunk", src);
        script.addEventListener("load", function () {
          script.setAttribute("data-loaded", "true");
          resolve();
        }, { once: true });
        script.addEventListener("error", function () {
          script.remove();
          reject(new Error("terminal chunk failed: " + src));
        }, { once: true });
        document.head.appendChild(script);
      });
    }
    function ensureTerminalCss() {
      if (document.querySelector('link[data-wsr-chunk="xterm.css"]')) return;
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = typeof Api.assetUrl === "function" ? Api.assetUrl("/workspace-region/bundle/xterm.css") : "/workspace-region/bundle/xterm.css";
      link.setAttribute("data-wsr-chunk", "xterm.css");
      document.head.appendChild(link);
    }
    ensureTerminalCss();
    function bundleUrl(path) {
      return typeof Api.assetUrl === "function" ? Api.assetUrl(path) : path;
    }
    terminalRuntimePromise = loadChunkScript(bundleUrl("/workspace-region/bundle/xterm.js"))
      .then(function () { return loadChunkScript(bundleUrl("/workspace-region/bundle/addon-fit.js")); })
      .then(function () {
        var terminalValue = typeof window.Terminal === "function" ? window.Terminal : window.Terminal && window.Terminal.Terminal;
        var fitValue = typeof window.FitAddon === "function" ? window.FitAddon : window.FitAddon && window.FitAddon.FitAddon;
        if (typeof terminalValue !== "function" || typeof fitValue !== "function") {
          throw new Error("terminal runtime unavailable");
        }
        var runtime = { Terminal: terminalValue, FitAddon: fitValue };
        window.__wsrTerminalRuntime = runtime;
        return runtime;
      })
      .catch(function (error) {
        terminalRuntimePromise = null;
        throw error;
      });
    return terminalRuntimePromise;
  }

  function terminalCssVar(node, name, fallback) {
    try {
      if (node && typeof getComputedStyle === "function") {
        var value = getComputedStyle(node).getPropertyValue(name);
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      }
    } catch (_unavailable) {
      /* fall through */
    }
    return fallback;
  }

  function terminalThemeOf(node) {
    var background = terminalCssVar(node, "--panel", "#ffffff");
    var foreground = terminalCssVar(node, "--text", "#1b2430");
    return {
      background: background,
      foreground: foreground,
      cursor: foreground,
      cursorAccent: background,
      selectionBackground: terminalCssVar(node, "--accent-soft", "rgba(37,99,235,0.2)"),
    };
  }

  function terminalFontStack(node) {
    var mono = terminalCssVar(node, "--font-mono", "");
    return (mono === "" ? "" : mono + ", ") + "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  }

  function terminalFit(term, fit, state, key) {
    try {
      if (!state || state.phase !== "connected" || state.writable !== true) return;
      var dimensions = fit.proposeDimensions();
      if (!dimensions) return;
      var environment = state.environment || {};
      var cols = Math.min(dimensions.cols, environment.maxCols || dimensions.cols);
      var rows = Math.min(dimensions.rows, environment.maxRows || dimensions.rows);
      if (cols < 2 || rows < 1) return;
      if (term.cols !== cols || term.rows !== rows) {
        term.resize(cols, rows);
        postToShell("wsr:term-resize", { key: key, cols: cols, rows: rows });
      }
    } catch (_unavailable) {
      /* a detached emulator simply stops fitting */
    }
  }

  function terminalStatusText(t, state) {
    if (state === null || state === undefined) return t("terminal.status.loading");
    if (state.issue === "missingTerminal") return t("terminal.missing");
    if (state.phase === "idle" || state.phase === "loading") return t("terminal.status.loading");
    if (state.phase === "creating") return t("terminal.status.creating");
    if (state.phase === "connecting") return t("terminal.status.connecting");
    if (state.phase === "disconnected") return t("terminal.status.disconnected");
    if (state.phase === "closed") return t("terminal.status.closed");
    var info = state.info;
    if (info && info.state === "exited") {
      return tf(t, "terminal.status.exited", { code: String(info.exitCode === null || info.exitCode === undefined ? "—" : info.exitCode) });
    }
    if (info && info.state === "failed") return t("terminal.status.failed");
    if (state.phase === "failed") {
      return state.error ? tf(t, "terminal.failedDetail", { message: state.error }) : t("terminal.status.failed");
    }
    if (state.phase === "connected" && info && info.state === "running" && state.writable !== true) {
      return t("terminal.status.readonly");
    }
    return "";
  }

  function cacheKeyFor(workspaceId, row) {
    if (row.external === true) return "token:" + String(row.token || "");
    return "ws:" + String(workspaceId) + "\u0000" + String(row.path);
  }

  function cacheGet(key) {
    var hit = textCache.get(key);
    if (hit === undefined) return undefined;
    textCache.delete(key);
    textCache.set(key, hit);
    return hit;
  }

  function cacheSet(key, value) {
    textCache.delete(key);
    textCache.set(key, value);
    while (textCache.size > TEXT_CACHE_MAX) {
      var oldest = textCache.keys().next();
      if (oldest.done) break;
      textCache.delete(oldest.value);
    }
  }

  function cacheDelete(key) {
    textCache.delete(key);
  }

  function cacheClear() {
    textCache.clear();
  }

  /** Physical lines (CRLF / CR / LF), trailing terminator does not add a line. */
  /**
   * Group physical lines into content-visibility chunks for large previews.
   * Each chunk carries its own lines and an estimated height so off-screen
   * chunks can skip layout/paint while preserving scroll position.
   */
  function buildCodeRowChunks(lines, wrap) {
    var source = Array.isArray(lines) ? lines : [];
    var chunks = [];
    for (var start = 0; start < source.length; start += CODE_CHUNK_LINES) {
      var end = Math.min(source.length, start + CODE_CHUNK_LINES);
      var slice = source.slice(start, end);
      var estimateRows = 0;
      if (wrap === true) {
        for (var index = 0; index < slice.length; index += 1) {
          var length = typeof slice[index] === "string" ? slice[index].length : 0;
          estimateRows += Math.max(1, Math.ceil(length / 72));
        }
      } else {
        estimateRows = slice.length;
      }
      chunks.push({
        startLine: start + 1,
        endLine: end,
        lines: slice,
        estimate: Math.max(CODE_LINE_HEIGHT, estimateRows * CODE_LINE_HEIGHT),
      });
    }
    return chunks;
  }

  /**
   * Scroll a read-only code pane to a physical line. Chunked previews use
   * content-visibility: the target chunk is forced visible first, then the
   * placement is refined over the next frames as neighbours swap intrinsic
   * height hints for measured heights. Soft wrap needs no stride math: the
   * physical row's own box already spans all its visual rows.
   */
  function scrollCodeToLine(box, line) {
    if (!box || typeof box.querySelector !== "function") return;
    var target = Math.max(1, Math.floor(Number(line) || 1));
    var row = box.querySelector('.wsr-codeRow[data-line="' + String(target) + '"]');
    if (!row) return;
    try {
      var chunk = typeof row.closest === "function" ? row.closest(".wsr-codeChunk") : null;
      if (chunk && chunk.style && typeof chunk.style.setProperty === "function") {
        chunk.style.setProperty("content-visibility", "visible");
      }
    } catch (_unavailable) {
      /* keep the default layout */
    }
    function place() {
      try {
        if (row.isConnected === false) return;
        var boxRect = box.getBoundingClientRect();
        var rowRect = row.getBoundingClientRect();
        var height = rowRect.height > 0 ? rowRect.height : CODE_LINE_HEIGHT;
        var center = Math.max(0, (box.clientHeight - height) / 2);
        var delta = rowRect.top - boxRect.top - center;
        if (Number.isFinite(delta) && Math.abs(delta) > 0.5) {
          box.scrollTop = Math.max(0, box.scrollTop + delta);
        }
      } catch (_unavailable) {
        /* best effort: the initial placement already moved the view */
      }
    }
    place();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        place();
        window.requestAnimationFrame(place);
      });
    }
  }

  function codeFirstVisibleLine(box) {
    if (!box || typeof box.querySelector !== "function") return 1;
    var boxRect;
    try {
      boxRect = box.getBoundingClientRect();
    } catch (_unavailable) {
      return 1;
    }
    var topEdge = boxRect.top + 0.5;
    function firstRowIn(container) {
      if (!container || typeof container.querySelectorAll !== "function") return null;
      var rows = container.querySelectorAll(".wsr-codeRow");
      if (!rows || rows.length === 0) return null;
      var low = 0;
      var high = rows.length;
      while (low < high) {
        var mid = (low + high) >> 1;
        var rect;
        try {
          rect = rows[mid].getBoundingClientRect();
        } catch (_unavailable2) {
          return null;
        }
        if (rect.bottom > topEdge) high = mid;
        else low = mid + 1;
      }
      return low < rows.length ? rows[low] : null;
    }
    function lineOf(row) {
      if (!row || typeof row.getAttribute !== "function") return 0;
      var value = parseInt(row.getAttribute("data-line") || "", 10);
      return Number.isFinite(value) && value > 0 ? value : 0;
    }
    var chunks = box.querySelectorAll(".wsr-codeChunk");
    if (chunks && chunks.length > 0) {
      var lowChunk = 0;
      var highChunk = chunks.length;
      while (lowChunk < highChunk) {
        var midChunk = (lowChunk + highChunk) >> 1;
        var chunkRect;
        try {
          chunkRect = chunks[midChunk].getBoundingClientRect();
        } catch (_unavailable3) {
          chunkRect = null;
        }
        if (chunkRect !== null && chunkRect.bottom > topEdge) highChunk = midChunk;
        else lowChunk = midChunk + 1;
      }
      for (var chunkIndex = lowChunk; chunkIndex < chunks.length; chunkIndex += 1) {
        var row = firstRowIn(chunks[chunkIndex]);
        var line = lineOf(row);
        if (line > 0) return line;
        var nextRect;
        try {
          nextRect = chunks[chunkIndex].getBoundingClientRect();
        } catch (_unavailable4) {
          nextRect = null;
        }
        if (nextRect !== null && nextRect.top >= boxRect.bottom) break;
      }
    }
    var fallbackRow = firstRowIn(box);
    var fallbackLine = lineOf(fallbackRow);
    return fallbackLine > 0 ? fallbackLine : 1;
  }

  function codeLineVisible(box, line) {
    if (!box || typeof box.querySelector !== "function") return false;
    var row = box.querySelector('.wsr-codeRow[data-line="' + String(line) + '"]');
    if (!row) return false;
    try {
      var boxRect = box.getBoundingClientRect();
      var rect = row.getBoundingClientRect();
      if (rect.height <= 0 && rect.width <= 0) return false;
      return rect.bottom > boxRect.top + 0.5 && rect.top < boxRect.bottom - 0.5;
    } catch (_unavailable) {
      return false;
    }
  }

  function physicalLines(text, authoritative) {
    var source = typeof text === "string" ? text : "";
    var target = typeof authoritative === "number" && Number.isFinite(authoritative) && authoritative >= 0
      ? Math.floor(authoritative)
      : undefined;
    if (source === "") {
      if (target === undefined || target === 0) return [];
      var empty = [];
      for (var index = 0; index < target; index += 1) empty.push("");
      return empty;
    }
    var lines = source.split(/\r\n|\r|\n/);
    if (lines.length > 0 && (source.endsWith("\n") || source.endsWith("\r"))) lines.pop();
    if (target !== undefined) {
      while (lines.length < target) lines.push("");
    }
    return lines;
  }

  function utf8ByteMap(text) {
    var map = new Map();
    var encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
    var bytes = 0;
    var index = 0;
    map.set(0, 0);
    for (var char of text) {
      bytes += encoder === null ? char.length : encoder.encode(char).length;
      index += char.length;
      map.set(bytes, index);
    }
    return map;
  }

  function highlightSegments(text, ranges) {
    var value = typeof text === "string" ? text : "";
    if (value === "" || !Array.isArray(ranges) || ranges.length === 0) return [value];
    var byteMap = utf8ByteMap(value);
    var parts = [];
    var cursor = 0;
    var mark = 0;
    for (var index = 0; index < ranges.length; index += 1) {
      var range = ranges[index];
      if (!Array.isArray(range) || range.length < 2) continue;
      var start = byteMap.has(range[0]) ? byteMap.get(range[0]) : range[0];
      var end = byteMap.has(range[1]) ? byteMap.get(range[1]) : range[1];
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      var from = Math.max(cursor, Math.max(0, Math.min(value.length, start)));
      var to = Math.max(from, Math.max(0, Math.min(value.length, end)));
      if (to <= from) continue;
      if (from > cursor) parts.push(value.slice(cursor, from));
      parts.push(h("mark", { key: "hit-" + String(mark), className: "wsr-hitMark" }, value.slice(from, to)));
      mark += 1;
      cursor = to;
    }
    if (cursor < value.length) parts.push(value.slice(cursor));
    return parts.length === 0 ? [value] : parts;
  }

  function highlightNameText(text, query, matchCase, useRegex) {
    var value = typeof text === "string" ? text : "";
    if (value === "" || typeof query !== "string" || query === "") return value;
    var scanner = createTextMatchScanner(value, query, {
      matchCase: matchCase === true,
      useRegex: useRegex === true,
    });
    scanner.finish();
    if (scanner.length === 0) return value;
    var parts = [];
    var cursor = 0;
    for (var index = 0; index < scanner.length; index += 1) {
      var match = scanner.get(index);
      if (!match) continue;
      var from = Math.max(cursor, Math.max(0, Math.min(value.length, match.at)));
      var to = Math.max(from, Math.max(0, Math.min(value.length, match.at + match.len)));
      if (to <= from) continue;
      if (from > cursor) parts.push(value.slice(cursor, from));
      parts.push(h("mark", { key: "name-hit-" + String(index), className: "wsr-hitMark" }, value.slice(from, to)));
      cursor = to;
    }
    if (cursor < value.length) parts.push(value.slice(cursor));
    return parts.length === 0 ? value : parts;
  }

  function sortEntries(entries, sort) {
    var key = sort && sort.key === "type" ? "type" : "name";
    var dirsFirst = !sort || sort.dirsFirst !== false;
    var copy = entries.slice();
    copy.sort(function (left, right) {
      if (dirsFirst && left.type !== right.type) return left.type === "directory" ? -1 : 1;
      if (key === "type" && left.type !== right.type) return left.type < right.type ? -1 : 1;
      var cmp = String(left.name).localeCompare(String(right.name));
      if (cmp !== 0) return cmp;
      return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
    });
    return copy;
  }

  function fitRatioList(raw, count) {
    if (!Array.isArray(raw) || raw.length === 0) {
      var even = [];
      for (var index = 0; index < Math.max(1, count); index += 1) even.push(1 / Math.max(1, count));
      return even;
    }
    var clean = raw.slice(0, count).map(function (value) {
      return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    });
    if (clean.length < count) {
      var sum = clean.reduce(function (a, b) { return a + b; }, 0);
      var fill = sum > 0 ? sum / clean.length : 1;
      while (clean.length < count) clean.push(fill);
    }
    var total = clean.reduce(function (a, b) { return a + b; }, 0);
    if (!(total > 0)) {
      var equal = [];
      for (var at = 0; at < count; at += 1) equal.push(1 / count);
      return equal;
    }
    return clean.map(function (value) { return value / total; });
  }

  function dragPaneRatios(ratios, index, raw, spanPx) {
    var sizes = ratios.slice();
    var count = sizes.length;
    if (index < 1 || index >= count) return sizes;
    var minPx = Math.min(96, spanPx / (count * 2));
    var floor = minPx / Math.max(1, spanPx);
    var leftOfPair = 0;
    for (var at = 0; at < index - 1; at += 1) leftOfPair += sizes[at];
    var pairTotal = sizes[index - 1] + sizes[index];
    var lower = leftOfPair + Math.min(floor, pairTotal / 2);
    var upper = leftOfPair + pairTotal - Math.min(floor, pairTotal / 2);
    var pointer = Number.isFinite(raw) ? raw : lower;
    var divider = Math.min(upper, Math.max(lower, pointer));
    var nextLeft = divider - leftOfPair;
    var nextRight = pairTotal - nextLeft;
    var out = sizes.slice();
    out[index - 1] = nextLeft;
    out[index] = nextRight;
    var sum = out.reduce(function (a, b) { return a + b; }, 0);
    return sum > 0 ? out.map(function (value) { return value / sum; }) : sizes;
  }

  function legacyCopiedText(text) {
    var area = null;
    var previous = document.activeElement;
    try {
      area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "0";
      area.style.left = "0";
      area.style.width = "1px";
      area.style.height = "1px";
      area.style.padding = "0";
      area.style.border = "0";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      document.body.appendChild(area);
      area.focus();
      area.select();
      if (typeof area.setSelectionRange === "function") area.setSelectionRange(0, area.value.length);
      return document.execCommand("copy") === true;
    } catch (_failed) {
      return false;
    } finally {
      if (area !== null && area.parentNode !== null) {
        try {
          area.parentNode.removeChild(area);
        } catch (_remove) {
          /* already detached */
        }
      }
      if (previous && previous !== document.body && typeof previous.focus === "function") {
        try {
          previous.focus();
        } catch (_refocus) {
          /* focus target may be gone */
        }
      }
    }
  }

  function copiedText(text) {
    var value = typeof text === "string" ? text : String(text === undefined || text === null ? "" : text);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        return navigator.clipboard.writeText(value).then(
          function () { return true; },
          function () { return legacyCopiedText(value); }
        );
      }
    } catch (_unavailable) {
      /* fall through to legacy path */
    }
    return Promise.resolve(legacyCopiedText(value));
  }

  /* ------------------------------------------------------------------ *
   * Column-local shortcuts + selection helpers                           *
   * ------------------------------------------------------------------ */

  function selectionQueryText(raw) {
    if (typeof raw !== "string") return "";
    return raw.replace(/\s+/g, " ").trim();
  }

  function closestPaneElement(node) {
    if (node === null || node === undefined) return null;
    try {
      if (typeof node.closest !== "function") return null;
      return node.closest("[data-pane-index]");
    } catch (_unavailable) {
      return null;
    }
  }

  function editableElement(node) {
    if (node === null || node === undefined) return false;
    var tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return node.isContentEditable === true;
  }

  function selectedTextInPane(paneElement, target) {
    if (paneElement === null || paneElement === undefined) return "";
    try {
      var inPane = function (node) {
        if (node === null || node === undefined) return false;
        if (node === paneElement) return true;
        return typeof paneElement.contains === "function" ? paneElement.contains(node) : false;
      };
      var fieldText = function (node) {
        if (node === null || node === undefined) return "";
        if (node.tagName !== "TEXTAREA") return "";
        if (typeof node.selectionStart !== "number" || typeof node.selectionEnd !== "number") return "";
        if (node.selectionEnd <= node.selectionStart) return "";
        if (!inPane(node)) return "";
        return typeof node.value === "string" ? node.value.slice(node.selectionStart, node.selectionEnd) : "";
      };
      var doc = typeof document !== "undefined" && document !== null ? document : null;
      var raw = fieldText(doc !== null ? doc.activeElement : null);
      if (raw === "") raw = fieldText(target);
      if (raw !== "") return selectionQueryText(raw);
      if (typeof window === "undefined" || window === null || typeof window.getSelection !== "function") return "";
      var selection = window.getSelection();
      if (selection === null || selection === undefined) return "";
      if (selection.isCollapsed === true) return "";
      if (typeof selection.rangeCount === "number" && selection.rangeCount === 0) return "";
      raw = String(selection.toString() || "");
      if (raw === "") return "";
      if (typeof selection.getRangeAt === "function") {
        var range = selection.getRangeAt(0);
        var ancestor = range !== null && range !== undefined ? range.commonAncestorContainer : null;
        if (ancestor !== null && ancestor !== undefined && inPane(ancestor) !== true) return "";
      }
      return selectionQueryText(raw);
    } catch (_unavailable) {
      return "";
    }
  }

  /**
   * Text of the in-file find box inside a pane (Ctrl+F then Ctrl+Shift+F uses
   * the current find query as the workspace-search seed). The go-to-line input
   * shares the `wsr-findInput` class and is excluded explicitly.
   */
  function findInputTextInPane(paneElement, node) {
    if (paneElement === null || paneElement === undefined) return "";
    if (node === null || node === undefined) return "";
    try {
      if (node.tagName !== "INPUT") return "";
      if (typeof paneElement.contains === "function" && paneElement.contains(node) !== true) return "";
      var cls = typeof node.className === "string" ? node.className : "";
      var classes = cls.split(/\s+/);
      if (classes.indexOf("wsr-findInput") === -1 && node.type !== "search") return "";
      if (classes.indexOf("wsr-goToLineInput") !== -1) return "";
      if (typeof node.value !== "string") return "";
      var start = node.selectionStart;
      var end = node.selectionEnd;
      var picked =
        typeof start === "number" && typeof end === "number" && end > start
          ? node.value.slice(start, end)
          : node.value;
      return selectionQueryText(picked);
    } catch (_unavailable) {
      return "";
    }
  }

  function paneIndexFromElement(paneElement, fallback) {
    if (paneElement !== null && paneElement !== undefined && typeof paneElement.getAttribute === "function") {
      var parsed = Number(paneElement.getAttribute("data-pane-index"));
      if (Number.isFinite(parsed)) return parsed;
    }
    return typeof fallback === "number" && Number.isFinite(fallback) ? fallback : 0;
  }

  function paneElementFromSelection() {
    try {
      if (typeof window === "undefined" || window === null || typeof window.getSelection !== "function") return null;
      var selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
      var range = selection.getRangeAt(0);
      var node = range ? range.commonAncestorContainer : null;
      if (!node) return null;
      if (node.nodeType !== 1) node = node.parentElement;
      return closestPaneElement(node);
    } catch (_unavailable) {
      return null;
    }
  }

  /* ------------------------------------------------------------------ *
   * Dialogs + settings                                                    *
   * ------------------------------------------------------------------ */

  function Dialog(props) {
    var t = props.t;
    var tone = props.tone === "danger" ? "danger" : "";
    useEffect(function () {
      function onKey(event) {
        if (event.key === "Escape" && typeof props.onCancel === "function") {
          event.preventDefault();
          props.onCancel();
        }
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, [props.onCancel]);
    return h(
      "div",
      {
        className: "wsr-overlay",
        role: "presentation",
        onMouseDown: function (event) {
          if (event.target === event.currentTarget && typeof props.onCancel === "function" && props.busy !== true) {
            props.onCancel();
          }
        },
      },
      h(
        "div",
        { className: "wsr-dialog" + (tone === "danger" ? " wsr-dialogDanger" : ""), role: "dialog", "aria-modal": "true", "aria-label": props.title || "dialog" },
        h("div", { className: "wsr-dialogTitle" }, props.title || ""),
        props.message ? h("div", { className: "wsr-dialogMessage" }, props.message) : null,
        props.children || null,
        h(
          "div",
          { className: "wsr-dialogActions" },
          (props.actions || []).map(function (action, index) {
            var variant = action.tone === "primary" ? "primary" : action.tone === "danger" ? "danger" : "ghost";
            return h(
              Button,
              {
                key: action.label + "-" + String(index),
                variant: variant,
                size: "sm",
                disabled: props.busy === true || action.disabled === true,
                onClick: action.onClick,
              },
              action.label,
            );
          }),
        ),
      ),
    );
  }

  function FilterDialog(props) {
    var t = props.t;
    var overlayRef = useRef(null);
    var onCloseRef = useRef(props.onClose);
    onCloseRef.current = props.onClose;
    useEffect(function () {
      function onKey(event) {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        var node = overlayRef.current;
        if (!node) return;
        var overlays = document.querySelectorAll(".wsr-overlay");
        if (overlays.length > 0 && overlays[overlays.length - 1] !== node) return;
        event.preventDefault();
        if (typeof onCloseRef.current === "function") onCloseRef.current();
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, []);
    return h(
      "div",
      {
        className: "wsr-overlay wsr-filterOverlay",
        role: "presentation",
        ref: overlayRef,
        onMouseDown: function (event) {
          if (event.target === event.currentTarget && typeof onCloseRef.current === "function") onCloseRef.current();
        },
      },
      h(
        "div",
        {
          className: "wsr-dialog wsr-filters",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": props.title || "filters",
        },
        h(
          "div",
          { className: "wsr-filterHead" },
          h("div", { className: "wsr-dialogTitle" }, props.title || ""),
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn wsr-filterClose",
              "aria-label": props.closeLabel || "close",
              title: props.closeLabel || "close",
              onClick: function () { if (typeof onCloseRef.current === "function") onCloseRef.current(); },
            },
            h(Icon, { name: "close", size: 12 }),
          ),
        ),
        h("div", { className: "wsr-filterBody" }, props.children),
        h("div", { className: "wsr-filterFoot" }, props.footer),
      ),
    );
  }

  function ContextMenu(props) {
    var open = props.open === true;
    var items = Array.isArray(props.items) ? props.items : [];
    var submenuPair = useState(null);
    var submenu = submenuPair[0];
    var setSubmenu = submenuPair[1];
    var onCloseRef = useRef(props.onClose);
    onCloseRef.current = props.onClose;
    useEffect(function () {
      if (!open) {
        if (submenu !== null) setSubmenu(null);
        return undefined;
      }
      function onDown(event) {
        var target = event.target;
        if (target && typeof target.closest === "function" && target.closest(".wsr-menu") !== null) return;
        if (typeof onCloseRef.current === "function") onCloseRef.current();
      }
      function onKey(event) {
        if (event.key === "Escape") {
          event.preventDefault();
          if (typeof onCloseRef.current === "function") onCloseRef.current();
        }
      }
      window.addEventListener("mousedown", onDown, true);
      window.addEventListener("keydown", onKey, true);
      return function () {
        window.removeEventListener("mousedown", onDown, true);
        window.removeEventListener("keydown", onKey, true);
      };
    }, [open]);
    if (!open) return null;
    var viewportWidth = typeof window.innerWidth === "number" ? window.innerWidth : 800;
    var viewportHeight = typeof window.innerHeight === "number" ? window.innerHeight : 600;
    var width = 200;
    var estimatedHeight = items.length * 28 + 12;
    var hasChildren = false;
    for (var childScan = 0; childScan < items.length; childScan += 1) {
      if (items[childScan] && Array.isArray(items[childScan].children) && items[childScan].children.length > 0) {
        hasChildren = true;
        break;
      }
    }
    var maxListHeight = Math.max(40, viewportHeight - 8);
    var left = Math.max(4, Math.min(typeof props.x === "number" ? props.x : 4, viewportWidth - width - 4));
    var top = Math.max(4, Math.min(typeof props.y === "number" ? props.y : 4, viewportHeight - Math.min(maxListHeight, estimatedHeight) - 4));
    var firstActionable = -1;
    for (var seed = 0; seed < items.length; seed += 1) {
      var candidate = items[seed];
      if (candidate && candidate.separator !== true && candidate.header !== true && candidate.disabled !== true) {
        firstActionable = seed;
        break;
      }
    }
    function onMenuKeyDown(event) {
      var buttons = Array.from(event.currentTarget.querySelectorAll("button:not(:disabled)"));
      if (buttons.length === 0) return;
      var active = buttons.indexOf(document.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        buttons[(active + 1 + buttons.length) % buttons.length].focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        buttons[(active - 1 + buttons.length) % buttons.length].focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        buttons[0].focus();
      } else if (event.key === "End") {
        event.preventDefault();
        buttons[buttons.length - 1].focus();
      }
    }
    function openSubmenu(item, element) {
      var rect = element && typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect() : null;
      var anchorLeft = rect === null ? 4 : rect.right;
      var anchorTop = rect === null ? 4 : rect.top;
      var flipLeft = props.side === "left" || anchorLeft + width + 8 > viewportWidth;
      var subLeft = flipLeft ? (rect === null ? 4 : rect.left) - width - 2 : anchorLeft + 2;
      setSubmenu({
        id: item.id,
        x: Math.max(4, subLeft),
        y: Math.max(4, anchorTop - 4),
        side: flipLeft ? "left" : "right",
      });
    }
    return h(
      "div",
      {
        className: "wsr-menu",
        role: "menu",
        style: { left: String(left) + "px", top: String(top) + "px", width: String(width) + "px" },
        onContextMenu: function (event) { event.preventDefault(); },
        onKeyDown: onMenuKeyDown,
      },
      h(
        "div",
        {
          className: "wsr-menuList",
          style: hasChildren === true
            ? undefined
            : { maxHeight: String(maxListHeight) + "px", overflowY: "auto" },
        },
        items.map(function (item, index) {
          if (!item) return null;
          if (item.separator === true) return h("div", { key: "sep-" + String(index), className: "wsr-menuSep", role: "separator" });
          if (item.header === true) return h("div", { key: "header-" + String(index), className: "wsr-menuHeader", role: "presentation" }, item.label);
          var children = Array.isArray(item.children) ? item.children : null;
          if (children === null || children.length === 0) {
            return h(
              "button",
              {
                key: item.id || "item-" + String(index),
                type: "button",
                role: item.checked === undefined ? "menuitem" : "menuitemradio",
                "aria-checked": item.checked === undefined ? undefined : item.checked === true ? "true" : "false",
                className: "wsr-menuRow" + (item.danger === true ? " wsr-menuDanger" : "") + (item.checked === true ? " wsr-menuChecked" : ""),
                disabled: item.disabled === true,
                title: item.title,
                autoFocus: index === firstActionable,
                onMouseEnter: function () { if (submenu !== null) setSubmenu(null); },
                onClick: function () { if (typeof props.onSelect === "function") props.onSelect(item.id); },
              },
              item.label,
              item.checked === true ? h("span", { className: "wsr-menuCheck", "aria-hidden": "true" }, "✓") : null,
            );
          }
          var expanded = submenu !== null && submenu.id === item.id;
          return h(
            "div",
            {
              key: item.id || "item-" + String(index),
              className: "wsr-menuItem",
              onMouseEnter: function (event) {
                if (item.disabled === true) return;
                openSubmenu(item, event.currentTarget);
              },
            },
            h(
              "button",
              {
                type: "button",
                role: "menuitem",
                className: "wsr-menuRow wsr-menuParent" + (item.danger === true ? " wsr-menuDanger" : ""),
                disabled: item.disabled === true,
                title: item.title,
                "aria-haspopup": "menu",
                "aria-expanded": expanded ? "true" : "false",
                onClick: function (event) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (item.disabled === true) return;
                  openSubmenu(item, event.currentTarget);
                },
              },
              item.label,
              h("span", { className: "wsr-menuArrow", "aria-hidden": "true" }, "▸"),
            ),
            expanded
              ? h(ContextMenu, {
                  open: true,
                  x: submenu.x,
                  y: submenu.y,
                  side: submenu.side,
                  items: children,
                  onClose: function () { setSubmenu(null); },
                  onSelect: props.onSelect,
                })
              : null,
          );
        }),
      ),
    );
  }

  function FindBar(props) {
    var t = props.t;
    var inputRef = useRef(null);
    var focusTick = typeof props.focusTick === "number" ? props.focusTick : 0;
    var lastFocusRef = useRef(0);
    useEffect(function () {
      if (focusTick <= 0 || focusTick === lastFocusRef.current) return;
      lastFocusRef.current = focusTick;
      var input = inputRef.current;
      if (input) {
        input.focus();
        if (typeof input.select === "function") input.select();
      }
    }, [focusTick]);
    var hasError = typeof props.error === "string" && props.error !== "";
    var count = typeof props.count === "number" ? props.count : 0;
    var index = typeof props.index === "number" ? props.index : -1;
    var replaceOpen = props.replaceOpen === true;
    var canApplyReplace = props.canApplyReplace === true;
    return h(
      "div",
      { className: "wsr-findBar", "data-wsr-find": "true" },
      h(
        "div",
        { className: "wsr-findRow" },
        props.canReplace === true
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "aria-label": t("file.find.replaceToggle"),
                title: t("file.find.replaceToggle"),
                "aria-pressed": replaceOpen ? "true" : "false",
                "aria-expanded": replaceOpen ? "true" : "false",
                onClick: props.onToggleReplace,
              },
              replaceOpen ? "▾" : "▸",
            )
          : null,
        h("input", {
          ref: inputRef,
          className: "wsr-findInput",
          type: "search",
          autoFocus: true,
          value: typeof props.value === "string" ? props.value : "",
          placeholder: t("file.find.placeholder"),
          "aria-label": t("file.find.placeholder"),
          "data-error": hasError ? "true" : undefined,
          onChange: function (event) { if (typeof props.onChange === "function") props.onChange(event.target.value); },
          onKeyDown: function (event) {
            if (event.key === "Enter") {
              event.preventDefault();
              if (event.shiftKey) props.onPrev();
              else props.onNext();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              props.onClose();
            }
          },
        }),
        props.onToggleMatchCase
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-findOpt",
                "data-pressed": props.matchCase === true ? "true" : undefined,
                "aria-pressed": props.matchCase === true ? "true" : "false",
                "aria-label": t("file.find.matchCase"),
                title: t("file.find.matchCase"),
                onClick: props.onToggleMatchCase,
              },
              "Aa",
            )
          : null,
        props.onToggleRegex
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-findOpt",
                "data-pressed": props.useRegex === true ? "true" : undefined,
                "aria-pressed": props.useRegex === true ? "true" : "false",
                "aria-label": t("file.find.regex"),
                title: t("file.find.regex"),
                onClick: props.onToggleRegex,
              },
              ".*",
            )
          : null,
        hasError
          ? h("span", { className: "wsr-findErr", title: props.error }, t("file.find.regexError"))
          : props.value !== ""
            ? h("span", { className: "wsr-findCount" }, count === 0 || index < 0 ? "0/0" : String(index + 1) + "/" + String(count))
            : null,
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("file.find.prev"),
            title: t("file.find.prev"),
            disabled: count === 0,
            onClick: props.onPrev,
          },
          h(Icon, { name: "chevronUp", size: 12 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("file.find.next"),
            title: t("file.find.next"),
            disabled: count === 0,
            onClick: props.onNext,
          },
          h(Icon, { name: "chevronDown", size: 12 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("file.find.close"),
            title: t("file.find.close"),
            onClick: props.onClose,
          },
          h(Icon, { name: "close", size: 12 }),
        ),
      ),
      props.canReplace === true && replaceOpen
        ? h(
            "div",
            { className: "wsr-findRow" },
            h("input", {
              className: "wsr-findInput wsr-replaceInput",
              type: "text",
              value: typeof props.replaceValue === "string" ? props.replaceValue : "",
              placeholder: t("file.find.replacePlaceholder"),
              "aria-label": t("file.find.replacePlaceholder"),
              onChange: function (event) { if (typeof props.onReplaceChange === "function") props.onReplaceChange(event.target.value); },
              onKeyDown: function (event) {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (props.onReplaceOne) props.onReplaceOne();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  props.onClose();
                }
              },
            }),
            h(
              Button,
              {
                variant: "subtle",
                size: "sm",
                disabled: canApplyReplace !== true,
                onClick: props.onReplaceOne,
              },
              t("file.find.replaceOne"),
            ),
            h(
              Button,
              {
                variant: "subtle",
                size: "sm",
                disabled: canApplyReplace !== true,
                onClick: props.onReplaceAll,
              },
              t("file.find.replaceAll"),
            ),
          )
        : null,
    );
  }

  function GoToLineBar(props) {
    var t = props.t;
    var inputRef = useRef(null);
    var focusTick = typeof props.focusTick === "number" ? props.focusTick : 0;
    var lastFocusRef = useRef(0);
    useEffect(function () {
      if (focusTick <= 0 || focusTick === lastFocusRef.current) return;
      lastFocusRef.current = focusTick;
      var input = inputRef.current;
      if (input) {
        input.focus();
        if (typeof input.select === "function") input.select();
      }
    }, [focusTick]);
    var lineCount = typeof props.lineCount === "number" && props.lineCount > 0 ? Math.floor(props.lineCount) : 1;
    var hasError = typeof props.error === "string" && props.error !== "";
    function submit() {
      if (typeof props.onSubmit === "function") props.onSubmit();
    }
    return h(
      "div",
      { className: "wsr-findBar wsr-goToLineBar", "data-wsr-go-to-line": "true" },
      h(
        "div",
        { className: "wsr-findRow" },
        h("span", { className: "wsr-goToLineLabel", "aria-hidden": "true" }, "#"),
        h("input", {
          ref: inputRef,
          className: "wsr-findInput wsr-goToLineInput",
          type: "text",
          inputMode: "numeric",
          autoFocus: true,
          value: typeof props.value === "string" ? props.value : "",
          "data-error": hasError ? "true" : undefined,
          placeholder: t("file.goToLine.placeholder"),
          "aria-label": t("file.goToLine.inputLabel"),
          onChange: function (event) { if (typeof props.onChange === "function") props.onChange(event.target.value); },
          onKeyDown: function (event) {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              submit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (typeof props.onClose === "function") props.onClose();
            }
          },
        }),
        h("span", { className: "wsr-goToLineRange", "aria-hidden": "true" }, "1–" + String(lineCount)),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("file.goToLine.close"),
            title: t("file.goToLine.close"),
            onClick: props.onClose,
          },
          h(Icon, { name: "close", size: 12 }),
        ),
      ),
      hasError
        ? h(
            "div",
            { className: "wsr-findRow" },
            h("span", { className: "wsr-findErr" }, tf(t, "file.goToLine.invalid", { max: String(lineCount) })),
          )
        : null,
    );
  }

  function PromptDialog(props) {
    var t = props.t;
    var valuePair = useState(typeof props.initialValue === "string" ? props.initialValue : "");
    var value = valuePair[0];
    var setValue = valuePair[1];
    function submit() {
      var name = value.trim();
      if (name === "") return;
      if (typeof props.onSubmit === "function") props.onSubmit(name);
    }
    return h(
      "div",
      {
        className: "wsr-overlay",
        role: "presentation",
        onMouseDown: function (event) {
          if (event.target === event.currentTarget && typeof props.onCancel === "function") props.onCancel();
        },
      },
      h(
        "div",
        { className: "wsr-dialog", role: "dialog", "aria-modal": "true", "aria-label": props.title || "" },
        h("div", { className: "wsr-dialogTitle" }, props.title || ""),
        h("input", {
          className: "wsr-input",
          autoFocus: true,
          value: value,
          placeholder: props.placeholder || "",
          "aria-label": props.title || "",
          onChange: function (event) { setValue(event.target.value); },
          onKeyDown: function (event) {
            if (event.isComposing === true) return;
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              if (typeof props.onCancel === "function") props.onCancel();
            }
          },
        }),
        h(
          "div",
          { className: "wsr-dialogActions" },
          h(
            Button,
            {
              variant: "ghost",
              size: "sm",
              onClick: props.onCancel,
            },
            t("search.preset.cancel"),
          ),
          h(
            Button,
            {
              variant: "primary",
              size: "sm",
              disabled: value.trim() === "",
              onClick: submit,
            },
            t("search.preset.saveAction"),
          ),
        ),
      ),
    );
  }

  function SettingsToggleRow(props) {
    return h(
      "div",
      { className: "wsr-settingRow" },
      h(
        "span",
        { className: "wsr-settingText" },
        h("span", { className: "wsr-settingLabel" }, props.title),
        props.hint ? h("span", { className: "wsr-settingHint" }, props.hint) : null,
      ),
      h(Switch, { checked: props.checked === true, disabled: props.disabled === true, label: props.title, onChange: props.onChange }),
    );
  }

  function ShortcutField(props) {
    var t = typeof props.t === "function" ? props.t : function (key) { return key; };
    var recordingPair = useState(false);
    var recording = recordingPair[0];
    var setRecording = recordingPair[1];
    return h(
      "button",
      {
        type: "button",
        className: "wsr-setShortcut",
        "data-recording": recording ? "true" : undefined,
        "data-wsr-recording": recording ? "true" : undefined,
        title: t("settings.shortcut.hint"),
        onClick: function (event) {
          var target = event && event.currentTarget;
          if (target !== null && target !== undefined && typeof target.focus === "function") target.focus();
          setRecording(true);
        },
        onBlur: function () { setRecording(false); },
        onKeyDown: function (event) {
          if (!recording) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.isComposing === true) return;
          if (event.key === "Escape") {
            setRecording(false);
            return;
          }
          if (event.key === "Control" || event.key === "Shift" || event.key === "Alt" || event.key === "Meta") return;
          var next = State.shortcutFromEvent(event);
          if (next === "") return;
          props.onChange(next);
          setRecording(false);
        },
      },
      recording ? t("settings.shortcut.recording") : props.value,
    );
  }

  function tortoiseLeaves(nodes) {
    var out = [];
    for (var index = 0; index < nodes.length; index += 1) {
      var node = nodes[index];
      if (node.separator === true) continue;
      if (Array.isArray(node.children)) {
        var nested = tortoiseLeaves(node.children);
        for (var nestedIndex = 0; nestedIndex < nested.length; nestedIndex += 1) out.push(nested[nestedIndex]);
      } else {
        out.push(node);
      }
    }
    return out;
  }

  function TortoiseCommandSettings(props) {
    var t = typeof props.t === "function" ? props.t : function (key) { return key; };
    var tool = props.tool;
    var hidden = new Set(Array.isArray(props.hidden) ? props.hidden : []);
    var nodes = TORTOISE_MENU[tool] || [];
    var leaves = tortoiseLeaves(nodes);
    function labelOf(node) {
      return uiLabel(t, "tortoise." + tool + "." + node.id, node.zh, node.en, props.lang);
    }
    function toggle(id, visible) {
      var next = new Set(hidden);
      if (visible) next.delete(id);
      else next.add(id);
      props.onChange(Array.from(next));
    }
    function row(node) {
      return h(SettingsToggleRow, {
        key: node.id,
        title: labelOf(node),
        checked: hidden.has(node.id) !== true,
        onChange: function (next) { toggle(node.id, next); },
      });
    }
    return h(
      "div",
      { className: "wsr-setTortoise" },
      h(
        "div",
        { className: "wsr-setToolBar" },
        h("span", { className: "wsr-setTitle" }, tool === "svn" ? "TortoiseSVN" : "TortoiseGit"),
        props.installed === true ? null : h("span", { className: "wsr-settingHint" }, t("settings.tortoise.notInstalled")),
        h("button", { type: "button", className: "wsr-setLinkBtn", onClick: function () { props.onChange([]); } }, t("settings.tortoise.all")),
        h(
          "button",
          {
            type: "button",
            className: "wsr-setLinkBtn",
            onClick: function () { props.onChange(leaves.map(function (node) { return node.id; })); },
          },
          t("settings.tortoise.none"),
        ),
      ),
      nodes.filter(function (node) { return node.separator !== true; }).map(function (node) {
        if (!Array.isArray(node.children)) return row(node);
        return h(
          "details",
          { key: node.id, className: "wsr-setDetails" },
          h("summary", { className: "wsr-setSummary" }, labelOf(node)),
          node.children.filter(function (child) { return child.separator !== true; }).map(row),
        );
      }),
    );
  }

  function AppearanceSettings(props) {
    var t = props.t;
    var prefs = props.prefs;
    var commitPrefs = props.commitPrefs;
    var appearance = prefs.appearance || State.DEFAULT_APPEARANCE;
    var fileInputRef = useRef(null);
    var urlPair = useState(appearance.image.indexOf("data:") === 0 ? "" : appearance.image);
    var urlText = urlPair[0];
    var setUrlText = urlPair[1];
    var errorPair = useState("");
    var errorText = errorPair[0];
    var setErrorText = errorPair[1];
    useEffect(function () {
      setUrlText(appearance.image.indexOf("data:") === 0 ? "" : appearance.image);
    }, [appearance.image]);
    function commit(next) {
      commitPrefs({ appearance: Object.assign({}, appearance, next) });
    }
    var opacity =
      typeof appearance.opacity === "number" && isFinite(appearance.opacity)
        ? Math.round(Math.min(100, Math.max(0, appearance.opacity)))
        : 100;
    var translucent = opacity < 100;
    function opacityButton(value, label) {
      return h(
        Button,
        {
          variant: (value === "transparent" ? translucent : !translucent) ? "primary" : "subtle",
          size: "sm",
          "data-opacity-choice": value,
          onClick: function () {
            if (value === "opaque") {
              if (opacity !== 100) commit({ opacity: 100 });
              return;
            }
            if (opacity >= 100) commit({ opacity: State.DEFAULT_TRANSLUCENT_OPACITY });
          },
        },
        label,
      );
    }
    function applyUrlInput() {
      var next = urlText.trim();
      if (next === appearance.image) return;
      commit({ image: next });
    }
    function onFileChange(event) {
      var input = event && event.currentTarget;
      var file = input && input.files && input.files[0];
      if (!file) return;
      setErrorText("");
      readWallpaperImageFile(file, function (error, dataUrl) {
        if (input) {
          try { input.value = ""; } catch (_clearFailed) { /* ignore */ }
        }
        if (error !== "" || typeof dataUrl !== "string" || dataUrl === "") {
          setErrorText(t("settings.wallpaperReadFailed"));
          return;
        }
        setUrlText("");
        commit({ image: dataUrl, wallpaper: "custom" });
      });
    }
    var custom = appearance.wallpaper === "custom";
    var isDataUrl = appearance.image.indexOf("data:") === 0;
    return h(
      "div",
      { className: "wsr-settingGroup", "data-appearance-group": "true" },
      h("div", { className: "wsr-settingGroupTitle" }, t("settings.wallpaper")),
      h(
        "div",
        { className: "wsr-settingRow" },
        h(
          "span",
          { className: "wsr-settingText" },
          h("span", { className: "wsr-settingLabel" }, t("settings.opacity")),
          h("span", { className: "wsr-settingHint" }, t("settings.opacityHint")),
        ),
        h(
          "div",
          { className: "wsr-choiceRow" },
          opacityButton("opaque", t("settings.opacityOpaque")),
          opacityButton("transparent", t("settings.opacityTransparent")),
        ),
      ),
      h(
        "div",
        { className: "wsr-settingRow" },
        h(
          "span",
          { className: "wsr-settingText" },
          h("span", { className: "wsr-settingLabel" }, t("settings.opacityLevel")),
          h("span", { className: "wsr-settingHint" }, t("settings.opacityLevelHint")),
        ),
        h(
          "div",
          { className: "wsr-rangeControl" },
          h("input", {
            className: "wsr-setRange",
            type: "range",
            min: "0",
            max: "100",
            step: "5",
            value: String(opacity),
            "aria-label": t("settings.opacityLevel"),
            "data-opacity-range": "true",
            onChange: function (event) {
              var percent = Number(event.target.value);
              if (!isFinite(percent)) return;
              commit({ opacity: Math.round(Math.min(100, Math.max(0, percent))) });
            },
          }),
          h("span", { className: "wsr-rangeValue", "data-opacity-value": "true" }, opacity + "%"),
        ),
      ),
      h(
        "div",
        { className: "wsr-settingRow" },
        h(
          "span",
          { className: "wsr-settingText" },
          h("span", { className: "wsr-settingLabel" }, t("settings.wallpaperSource")),
          h(
            "span",
            { className: "wsr-settingHint" },
            appearance.wallpaper === "page"
              ? t("settings.wallpaperFollowHint")
              : custom
                ? t("settings.wallpaperCustomHint")
                : "",
          ),
        ),
        h(
          "select",
          {
            className: "wsr-setSelect",
            value: appearance.wallpaper,
            "aria-label": t("settings.wallpaperSource"),
            "data-wallpaper-source": "true",
            onChange: function (event) {
              var value = event.target.value;
              commit({ wallpaper: value === "custom" || value === "none" ? value : "page" });
            },
          },
          h("option", { value: "page" }, t("settings.wallpaperSourcePage")),
          h("option", { value: "custom" }, t("settings.wallpaperSourceCustom")),
          h("option", { value: "none" }, t("settings.wallpaperSourceNone")),
        ),
      ),
      custom
        ? [
            h(
              "div",
              { className: "wsr-settingRow wsr-wallpaperRow" },
              h(
                "span",
                { className: "wsr-settingText" },
                h("span", { className: "wsr-settingLabel" }, t("settings.wallpaperUrl")),
                isDataUrl ? h("span", { className: "wsr-settingHint", "data-wallpaper-local": "true" }, t("settings.wallpaperLocalPicked")) : null,
              ),
              h(
                "div",
                { className: "wsr-wallpaperControls" },
                h("input", {
                  className: "wsr-input wsr-wallpaperUrl",
                  type: "text",
                  value: urlText,
                  placeholder: t("settings.wallpaperUrlPlaceholder"),
                  "aria-label": t("settings.wallpaperUrl"),
                  onChange: function (event) { setUrlText(event.target.value); },
                  onBlur: applyUrlInput,
                  onKeyDown: function (event) {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      applyUrlInput();
                    }
                  },
                }),
                h(
                  Button,
                  {
                    variant: "subtle",
                    size: "sm",
                    "data-wallpaper-choose": "true",
                    onClick: function () {
                      var input = fileInputRef.current;
                      if (input && typeof input.click === "function") input.click();
                    },
                  },
                  t("settings.wallpaperChoose"),
                ),
                h(
                  Button,
                  {
                    variant: "ghost",
                    size: "sm",
                    "data-wallpaper-clear": "true",
                    onClick: function () {
                      setErrorText("");
                      setUrlText("");
                      commit({ image: "" });
                    },
                  },
                  t("settings.wallpaperClear"),
                ),
              ),
            ),
            h("input", {
              ref: fileInputRef,
              type: "file",
              accept: "image/*",
              className: "wsr-wallpaperFile",
              "data-wallpaper-file": "true",
              onChange: onFileChange,
            }),
            errorText !== ""
              ? h("div", { className: "wsr-settingHint", "data-wallpaper-error": "true" }, errorText)
              : null,
          ]
        : null,
      h(
        "div",
        { className: "wsr-settingRow" },
        h("span", { className: "wsr-settingText" }, h("span", { className: "wsr-settingLabel" }, t("settings.wallpaperVeil"))),
        h("input", {
          className: "wsr-setRange",
          type: "range",
          min: "0",
          max: "100",
          step: "5",
          value: String(Math.round((appearance.veil || 0) * 100)),
          "aria-label": t("settings.wallpaperVeil"),
          "data-wallpaper-veil": "true",
          onChange: function (event) {
            var percent = Number(event.target.value);
            if (!isFinite(percent)) return;
            commit({ veil: percent / 100 });
          },
        }),
      ),
    );
  }

  function SettingsSheet(props) {
    var t = props.t;
    var prefs = props.prefs;
    var commitPrefs = props.commitPrefs;
    var vcsTools = State.useSource(vcsToolsSource, function (value) { return value; });
    function themeButton(value, label) {
      return h(
        Button,
        {
          variant: prefs.theme === value ? "primary" : "subtle",
          size: "sm",
          "data-theme-choice": value,
          onClick: function () { commitPrefs({ theme: value }); },
        },
        label,
      );
    }
    function selectRow(label, hint, value, options, ariaLabel, onChange) {
      return h(
        "div",
        { className: "wsr-settingRow" },
        h(
          "span",
          { className: "wsr-settingText" },
          h("span", { className: "wsr-settingLabel" }, label),
          hint ? h("span", { className: "wsr-settingHint" }, hint) : null,
        ),
        h(
          "select",
          {
            className: "wsr-setSelect",
            value: value,
            "aria-label": ariaLabel || label,
            onChange: function (event) { onChange(event.target.value); },
          },
          options.map(function (option) {
            return h("option", { key: option.value, value: option.value }, option.label);
          }),
        ),
      );
    }
    var shown = State.visibleTypes(prefs);
    var shownSet = new Set(shown);
    var currentActive = props.tabs ? props.tabs.activeType : "file";
    function toggleType(type) {
      var hidden = new Set(prefs.hiddenTypes || []);
      if (hidden.has(type)) hidden.delete(type);
      else hidden.add(type);
      var hiddenTypes = Array.from(hidden);
      if (State.TAB_TYPES.every(function (candidate) { return hiddenTypes.indexOf(candidate) !== -1; })) return;
      commitPrefs({ hiddenTypes: hiddenTypes });
      var nextVisible = State.TAB_TYPES.filter(function (candidate) { return hiddenTypes.indexOf(candidate) === -1; });
      if (typeof props.setTabs === "function" && hiddenTypes.indexOf(currentActive) !== -1 && nextVisible.length > 0) {
        props.setTabs(function (prev) { return State.setActiveType(prev, nextVisible[0]); });
      }
    }
    function tortoiseInstalled(tool) {
      return vcsTools !== null && vcsTools !== undefined && vcsTools.loaded === true &&
        vcsTools[tool] !== null && vcsTools[tool] !== undefined && vcsTools[tool].available === true;
    }
    return h(
      "section",
      { className: "wsr-settings", "aria-label": t("settings.title") },
      h(
        "div",
        { className: "wsr-settingsHead" },
        h("span", { className: "wsr-settingsTitle" }, h(Icon, { name: "settings", size: 14 }), t("settings.title")),
        h(
          Tooltip,
          { label: t("settings.close") },
          h(Button, { variant: "ghost", size: "sm", "aria-label": t("settings.close"), onClick: props.onClose }, h(Icon, { name: "close", size: 13 })),
        ),
      ),
      h(
        "div",
        { className: "wsr-settingsBody" },
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.theme")),
          h(
            "div",
            { className: "wsr-choiceRow" },
            themeButton("system", t("settings.themeSystem")),
            themeButton("light", t("settings.themeLight")),
            themeButton("dark", t("settings.themeDark")),
          ),
        ),
        h(AppearanceSettings, { t: t, prefs: prefs, commitPrefs: commitPrefs }),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.language")),
          h(
            "div",
            { className: "wsr-choiceRow" },
            h(
              Button,
              {
                variant: prefs.lang === "zh" ? "primary" : "subtle",
                size: "sm",
                "data-lang-choice": "zh",
                onClick: function () { commitPrefs({ lang: "zh" }); },
              },
              t("settings.langZh"),
            ),
            h(
              Button,
              {
                variant: prefs.lang === "en" ? "primary" : "subtle",
                size: "sm",
                "data-lang-choice": "en",
                onClick: function () { commitPrefs({ lang: "en" }); },
              },
              t("settings.langEn"),
            ),
          ),
        ),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.groupTabs")),
          h("div", { className: "wsr-settingHint" }, t("settings.groupTabsHint")),
          State.TAB_TYPES.map(function (type) {
            var visible = shownSet.has(type);
            return h(SettingsToggleRow, {
              key: type,
              title: t("tab." + type),
              checked: visible,
              onChange: function () { toggleType(type); },
              disabled: shown.length <= 1 && visible === true,
            });
          }),
        ),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.groupStrip")),
          selectRow(
            t("settings.instRows"),
            t("settings.instRowsHint"),
            prefs.instRows === 2 ? "2" : "1",
            [
              { value: "1", label: t("settings.instRowsOne") },
              { value: "2", label: t("settings.instRowsTwo") },
            ],
            t("settings.instRows"),
            function (value) { commitPrefs({ instRows: value === "2" ? 2 : 1 }); },
          ),
        ),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.groupFiles")),
          h(SettingsToggleRow, {
            title: t("settings.treeCompact"),
            hint: t("settings.filesHint"),
            checked: prefs.treeCompact !== false,
            onChange: function (next) { commitPrefs({ treeCompact: next }); },
          }),
          selectRow(
            t("settings.sort"),
            t("settings.sortHint"),
            String(prefs.treeSort.key) + ":" + (prefs.treeSort.dirsFirst === true ? "1" : "0"),
            [
              { value: "name:1", label: t("settings.sortName") },
              { value: "type:1", label: t("settings.sortType") },
              { value: "name:0", label: t("settings.sort.plainName") },
              { value: "type:0", label: t("settings.sort.plainType") },
            ],
            t("settings.sort"),
            function (value) {
              var parts = String(value).split(":");
              commitPrefs({ treeSort: { key: parts[0] === "type" ? "type" : "name", dirsFirst: parts[1] === "1" } });
            },
          ),
          h(SettingsToggleRow, {
            title: t("settings.autoEdit"),
            hint: t("settings.autoEditHint"),
            checked: prefs.autoEdit === true,
            onChange: function (next) { commitPrefs({ autoEdit: next }); },
          }),
          h(SettingsToggleRow, {
            title: t("settings.autoSave"),
            hint: t("settings.autoSaveHint"),
            checked: prefs.autoSave !== false,
            onChange: function (next) { commitPrefs({ autoSave: next }); },
          }),
          h(SettingsToggleRow, {
            title: t("settings.mdPreview"),
            hint: t("settings.mdPreviewHint"),
            checked: prefs.mdPreview !== false,
            onChange: function (next) { commitPrefs({ mdPreview: next }); },
          }),
          h(SettingsToggleRow, {
            title: t("settings.mdToc"),
            checked: prefs.mdToc === true,
            onChange: function (next) { commitPrefs({ mdToc: next }); },
          }),
        ),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.groupView")),
          h(SettingsToggleRow, {
            title: t("settings.wrapLines"),
            hint: t("settings.wrapLinesHint"),
            checked: prefs.wrapLines !== false,
            onChange: function (next) { commitPrefs({ wrapLines: next }); },
          }),
        ),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.groupTortoise")),
          h("div", { className: "wsr-settingHint" }, t("settings.tortoiseHint")),
          h(SettingsToggleRow, {
            title: t("settings.tortoiseEnable"),
            checked: prefs.tortoise.enabled !== false,
            onChange: function (next) {
              commitPrefs({ tortoise: Object.assign({}, prefs.tortoise, { enabled: next }) });
            },
          }),
          h(TortoiseCommandSettings, {
            t: t,
            lang: prefs.lang,
            tool: "svn",
            hidden: prefs.tortoise.hidden.svn,
            installed: tortoiseInstalled("svn"),
            onChange: function (hidden) {
              commitPrefs({
                tortoise: Object.assign({}, prefs.tortoise, {
                  hidden: Object.assign({}, prefs.tortoise.hidden, { svn: hidden }),
                }),
              });
            },
          }),
          h(TortoiseCommandSettings, {
            t: t,
            lang: prefs.lang,
            tool: "git",
            hidden: prefs.tortoise.hidden.git,
            installed: tortoiseInstalled("git"),
            onChange: function (hidden) {
              commitPrefs({
                tortoise: Object.assign({}, prefs.tortoise, {
                  hidden: Object.assign({}, prefs.tortoise.hidden, { git: hidden }),
                }),
              });
            },
          }),
        ),
        h(
          "div",
          { className: "wsr-settingGroup" },
          h("div", { className: "wsr-settingGroupTitle" }, t("settings.groupShortcuts")),
          h("div", { className: "wsr-settingHint" }, t("settings.groupShortcutsHint")),
          [
            ["findInFile", "settings.shortcut.findInFile", "settings.shortcut.findInFileHint"],
            ["searchFiles", "settings.shortcut.searchFiles", "settings.shortcut.searchFilesHint"],
            ["goToLine", "settings.shortcut.goToLine", "settings.shortcut.goToLineHint"],
          ].map(function (row) {
            var key = row[0];
            return h(
              "div",
              { key: key, className: "wsr-settingRow" },
              h(
                "span",
                { className: "wsr-settingText" },
                h("span", { className: "wsr-settingLabel" }, t(row[1])),
                h("span", { className: "wsr-settingHint" }, t(row[2])),
              ),
              h(ShortcutField, {
                t: t,
                value: prefs.shortcuts[key],
                onChange: function (value) {
                  var next = Object.assign({}, prefs.shortcuts);
                  next[key] = value;
                  commitPrefs({ shortcuts: next });
                },
              }),
            );
          }),
          h(
            "div",
            { className: "wsr-settingRow" },
            h("span", { className: "wsr-settingText" }, h("span", { className: "wsr-settingLabel" }, t("settings.shortcut.reset"))),
            h(
              Button,
              {
                variant: "ghost",
                size: "sm",
                onClick: function () { commitPrefs({ shortcuts: Object.assign({}, State.DEFAULT_SHORTCUTS) }); },
              },
              t("settings.shortcut.reset"),
            ),
          ),
        ),
        h("div", { className: "wsr-settingNote" }, t("settings.about")),
        h(
          "div",
          { className: "wsr-settingsFoot" },
          h(
            Button,
            {
              variant: "ghost",
              size: "sm",
              onClick: function () {
                commitPrefs({
                  theme: "system",
                  lang: prefs.lang,
                  hiddenTypes: [],
                  instRows: 1,
                  wrapLines: true,
                  autoEdit: false,
                  autoSave: true,
                  mdPreview: true,
                  treeCompact: true,
                  treeSort: { key: "name", dirsFirst: true },
                  mdToc: false,
                  shortcuts: Object.assign({}, State.DEFAULT_SHORTCUTS),
                  tortoise: { enabled: true, hidden: { svn: [], git: [] } },
                  search: State.DEFAULT_SEARCH_PREFS,
                  appearance: Object.assign({}, State.DEFAULT_APPEARANCE),
                });
              },
            },
            t("settings.reset"),
          ),
        ),
      ),
    );
  }

  /* ------------------------------------------------------------------ *
   * File viewers                                                          *
   * ------------------------------------------------------------------ */

  function useFileText(client, workspaceId, sessionId, row, reloadTick) {
    var key = cacheKeyFor(workspaceId, row);
    var initial = cacheGet(key);
    var statePair = useState(function () {
      if (initial !== undefined) {
        return { status: "ready", text: initial.text, lines: initial.lines, bytes: initial.bytes || 0, loadingMore: false, error: "" };
      }
      return { status: "loading", text: "", lines: 0, bytes: 0, loadingMore: false, error: "" };
    });
    var state = statePair[0];
    var setState = statePair[1];

    useEffect(function () {
      var alive = true;
      var controller = new AbortController();
      var cacheKey = cacheKeyFor(workspaceId, row);
      if (row.external !== true && (typeof sessionId !== "string" || sessionId === "")) {
        setState({ status: "error", text: "", lines: 0, bytes: 0, loadingMore: false, error: "session-unknown" });
        return function () { alive = false; };
      }
      if (row.external === true && (typeof row.token !== "string" || row.token === "")) {
        setState({ status: "error", text: "", lines: 0, bytes: 0, loadingMore: false, error: "unknown-token" });
        return function () { alive = false; };
      }
      var cached = cacheGet(cacheKey);
      if (cached !== undefined) {
        setState({ status: "ready", text: cached.text, lines: cached.lines, bytes: cached.bytes || 0, loadingMore: false, error: "" });
        return function () { alive = false; };
      }
      setState({ status: "loading", text: "", lines: 0, bytes: 0, loadingMore: false, error: "" });
      var fullText = "";
      var totalLines = 0;
      var pageCount = 0;
      var lastBytes = 0;
      (async function () {
        try {
          var offset = 1;
          var limit = 2000;
          for (;;) {
            var payload;
            if (row.external === true) {
              payload = await client.resRead({ token: row.token, offset: offset, limit: limit }, controller.signal);
            } else {
              payload = await client.resRead(
                { sessionId: sessionId, path: Api.wirePath(row.path), offset: offset, limit: limit },
                controller.signal,
              );
            }
            if (!alive) return;
            var text = typeof payload.text === "string" ? payload.text : "";
            var lines = typeof payload.lines === "number" ? payload.lines : 0;
            if (pageCount > 0 && fullText !== "" && !fullText.endsWith("\n")) fullText += "\n";
            fullText += text;
            pageCount += 1;
            totalLines += lines;
            if (typeof payload.bytes === "number") lastBytes = payload.bytes;
            var eof = payload.eof === true || lines === 0;
            setState({
              status: "ready",
              text: fullText,
              lines: totalLines,
              bytes: lastBytes,
              loadingMore: !eof,
              error: "",
            });
            if (eof) break;
            offset += Math.max(1, lines);
          }
          cacheSet(cacheKey, { text: fullText, lines: totalLines, bytes: lastBytes });
          if (alive) {
            setState({
              status: "ready",
              text: fullText,
              lines: totalLines,
              bytes: lastBytes,
              loadingMore: false,
              error: "",
            });
          }
        } catch (error) {
          if (!alive || controller.signal.aborted || (error && error.name === "AbortError")) return;
          setState({
            status: "error",
            text: "",
            lines: 0,
            bytes: 0,
            loadingMore: false,
            error: Api.errorMessage(error),
          });
        }
      })();
      return function () {
        alive = false;
        controller.abort();
      };
    }, [client, workspaceId, sessionId, row.key, row.path, row.external, row.token, reloadTick, key]);

    return state;
  }

  function ImageViewer(props) {
    var client = props.client;
    var sessionId = props.sessionId;
    var row = props.row;
    var t = props.t;
    var seqPair = useState(0);
    var seq = seqPair[0];
    var setSeq = seqPair[1];
    var failedPair = useState(false);
    var failed = failedPair[0];
    var setFailed = failedPair[1];
    useEffect(function () {
      setFailed(false);
    }, [row.key, row.token, seq]);
    var source = row.external === true
      ? client.resRawUrl(row.token)
      : client.rawUrl(sessionId, row.path);
    if (seq > 0) source += "&_wsr=" + String(seq);
    return h(
      "div",
      { className: "wsr-viewer" },
      h(
        "div",
        { className: "wsr-viewerHead" },
        h("span", { id: "fileTitle", className: "wsr-fileTitle", title: row.path }, row.name || Api.baseName(row.path)),
        h("span", { id: "fileMeta", className: "wsr-fileMeta" }, row.external === true ? row.path : ""),
        h(
          "div",
          { className: "wsr-viewerActions" },
          h(
            Tooltip,
            { label: t("file.refresh") },
            h(
              Button,
              { variant: "ghost", size: "sm", "aria-label": t("file.refresh"), onClick: function () { setSeq(function (value) { return value + 1; }); } },
              h(Icon, { name: "refresh", size: 13 }),
            ),
          ),
        ),
      ),
      h(
        "div",
        { className: "wsr-imageWrap", id: "preview" },
        failed
          ? h("div", { className: "wsr-empty" }, t("file.unsupportedImage"))
          : h("img", { key: seq, className: "wsr-image", src: source, alt: row.name || row.path, onError: function () { setFailed(true); } }),
      ),
    );
  }

  /**
   * Wrap-aware editor line layout + virtualized gutter. Rows per physical
   * line are measured lazily through a hidden probe styled like the textarea,
   * and prefix sums turn a physical line/offset into its exact visual top.
   */
  function useEditorLineLayout(options) {
    var opts = options || {};
    var areaRef = opts.areaRef;
    var editing = opts.editing === true;
    var editorReady = opts.ready === true;
    var draft = typeof opts.draft === "string" ? opts.draft : "";
    var wrapOn = opts.wrapOn === true;
    var gutterRef = useRef(null);
    var gutterPadRef = useRef(null);
    var gutterLayerRef = useRef(null);
    var probeRef = useRef(null);
    var wrapLayoutRef = useRef(null);
    var gutterLayoutRef = useRef({ rangeKey: "" });
    var paintRef = useRef(null);
    var syncLayoutRef = useRef(null);

    var displayText = useMemo(function () { return draft === "" ? "" : textareaDisplayText(draft); }, [draft]);
    var displayRows = useMemo(function () { return displayText === "" ? [] : displayText.split("\n"); }, [displayText]);
    var draftLineCount = useMemo(function () { return lineCountOfText(draft); }, [draft]);
    var numberCount = useMemo(function () {
      if (draft === "") return 0;
      var count = displayRows.length;
      if (count > 1 && displayRows[count - 1] === "" && displayText.endsWith("\n") && !draft.endsWith("\n")) {
        count -= 1;
      }
      return Math.max(draftLineCount, count);
    }, [draft, draftLineCount, displayRows, displayText]);
    var gutterDigits = String(numberCount === 0 ? 0 : String(numberCount).length);

    function readAreaPadding() {
      var result = { top: 10, left: 0, right: 0 };
      try {
        var area = areaRef.current;
        if (area !== null && area !== undefined && typeof window.getComputedStyle === "function") {
          var cs = window.getComputedStyle(area);
          var top = parseFloat(cs.paddingTop);
          var left = parseFloat(cs.paddingLeft);
          var right = parseFloat(cs.paddingRight);
          if (Number.isFinite(top)) result.top = top;
          if (Number.isFinite(left)) result.left = left;
          if (Number.isFinite(right)) result.right = right;
        }
      } catch (_unavailable) {
        /* keep defaults */
      }
      return result;
    }

    function readAreaComputedStyle() {
      try {
        var area = areaRef.current;
        if (area !== null && area !== undefined && typeof window.getComputedStyle === "function") {
          return window.getComputedStyle(area);
        }
      } catch (_unavailable) {
        /* no computed styles available */
      }
      return null;
    }

    function ensureProbe() {
      var area = areaRef.current;
      if (area === null || area === undefined || area.parentNode === null || area.parentNode === undefined) return null;
      if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") return null;
      var existing = probeRef.current;
      if (existing !== null && existing !== undefined && existing.parentNode === area.parentNode) return existing;
      var probe;
      try {
        probe = document.createElement("div");
        probe.className = "wsr-editorMirror";
        probe.setAttribute("aria-hidden", "true");
        area.parentNode.appendChild(probe);
      } catch (_unavailable) {
        return null;
      }
      probeRef.current = probe;
      return probe;
    }

    function syncProbeStyle(probe, width, lineHeight) {
      if (probe === null || probe === undefined || probe.style === null || probe.style === undefined) return;
      var cs = readAreaComputedStyle();
      var style = probe.style;
      if (cs !== null) {
        if (cs.fontFamily) style.fontFamily = cs.fontFamily;
        if (cs.fontSize) style.fontSize = cs.fontSize;
        if (cs.fontWeight) style.fontWeight = cs.fontWeight;
        if (cs.fontStyle) style.fontStyle = cs.fontStyle;
        if (cs.letterSpacing) style.letterSpacing = cs.letterSpacing;
        if (cs.wordSpacing) style.wordSpacing = cs.wordSpacing;
        if (cs.tabSize) style.tabSize = cs.tabSize;
      }
      style.lineHeight = String(lineHeight) + "px";
      style.whiteSpace = "pre-wrap";
      style.overflowWrap = "anywhere";
      style.wordBreak = "normal";
      style.padding = "0";
      style.margin = "0";
      style.border = "0";
      style.boxSizing = "content-box";
      style.minHeight = "";
      style.width = String(Math.max(0, width)) + "px";
    }

    function measureRowCounts(lines, width, lineHeight) {
      var length = lines.length;
      var fallback = function () {
        var rows = new Array(length);
        for (var index = 0; index < length; index += 1) rows[index] = 1;
        return rows;
      };
      if (length === 0) return [];
      var area = areaRef.current;
      if (area === null || area === undefined || !Number.isFinite(width) || width <= 0 || !(lineHeight > 0)) {
        return fallback();
      }
      var probe = ensureProbe();
      if (probe === null || probe === undefined) return fallback();
      if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") {
        return fallback();
      }
      syncProbeStyle(probe, width, lineHeight);
      function measureHeight(element) {
        try {
          if (typeof element.getBoundingClientRect === "function") {
            var rect = element.getBoundingClientRect();
            if (rect !== null && rect !== undefined && Number.isFinite(rect.height) && rect.height > 0) return rect.height;
          }
          if (Number.isFinite(element.offsetHeight) && element.offsetHeight > 0) return element.offsetHeight;
        } catch (_unavailable) {
          /* fall through to one row */
        }
        return 0;
      }
      function rowsFromHeight(height) {
        return height > 0 ? Math.max(1, Math.round(height / lineHeight)) : 1;
      }
      if (length === 1) {
        var line = lines[0];
        if (line === "") return [1];
        try {
          probe.style.minHeight = String(lineHeight) + "px";
          probe.textContent = line;
          var rows = rowsFromHeight(measureHeight(probe));
          probe.textContent = "";
          probe.style.minHeight = "";
          return [rows];
        } catch (_unavailable2) {
          try {
            probe.textContent = "";
            probe.style.minHeight = "";
          } catch (_ignored) {
            /* ignore */
          }
          return [1];
        }
      }
      var children = new Array(length);
      try {
        probe.textContent = "";
        var fragment = document.createDocumentFragment();
        for (var childIndex = 0; childIndex < length; childIndex += 1) {
          var child = document.createElement("div");
          child.className = "wsr-editorMirrorLine";
          if (child.style) child.style.minHeight = String(lineHeight) + "px";
          child.textContent = lines[childIndex];
          children[childIndex] = child;
          fragment.appendChild(child);
        }
        probe.appendChild(fragment);
        var measuredRows = new Array(length);
        for (var readIndex = 0; readIndex < length; readIndex += 1) {
          measuredRows[readIndex] = rowsFromHeight(measureHeight(children[readIndex]));
        }
        probe.textContent = "";
        return measuredRows;
      } catch (_unavailable3) {
        try {
          probe.textContent = "";
        } catch (_ignored2) {
          /* ignore */
        }
        return fallback();
      }
    }

    function measureRowsIntoCache(layout, amount) {
      var start = layout.measuredPrefix;
      var lines = layout.lines;
      var maxPrefix = Math.min(layout.maxPrefix, lines.length);
      var end = Math.min(maxPrefix, start + Math.max(1, Math.floor(Number(amount) || 0)));
      if (end <= start) return;
      var measured = measureRowCounts(lines.slice(start, end), layout.width, layout.lineHeight);
      var total = layout.prefix[start] > 0 ? layout.prefix[start] : 0;
      layout.prefix.length = start + 1;
      for (var index = start; index < end; index += 1) {
        var count = measured[index - start] > 0 ? measured[index - start] : 1;
        layout.rows[index] = count;
        total += count;
        layout.prefix[index + 1] = total;
      }
      layout.measuredPrefix = end;
    }

    function ensureWrapPrefix(throughIndex) {
      var layout = wrapLayoutRef.current;
      if (layout === null || layout === undefined) return null;
      if (!layout.wrapOn) return layout;
      var maxPrefix = Math.min(layout.maxPrefix, layout.lines.length);
      var goal = Math.max(0, Math.min(Math.floor(Number(throughIndex) || 0), maxPrefix));
      var guard = 0;
      while (layout.measuredPrefix < goal && guard < 1000) {
        measureRowsIntoCache(layout, Math.min(2500, goal - layout.measuredPrefix));
        guard += 1;
      }
      return layout;
    }

    function ensureWrapViewport(layout, padding, scrollTop, viewport, overscan) {
      if (layout === null || layout === undefined || !layout.wrapOn) return layout;
      var lines = layout.lines;
      var maxPrefix = Math.min(layout.maxPrefix, lines.length);
      var lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
      var bottom = scrollTop + viewport + overscan;
      var baseLines = Math.max(80, Math.ceil((viewport + overscan) / lineHeight) + 2);
      var guard = 0;
      while (
        layout.measuredPrefix < maxPrefix &&
        padding.top + layout.prefix[layout.measuredPrefix] * lineHeight <= bottom &&
        guard < 1000
      ) {
        var start = layout.measuredPrefix;
        var chunk = baseLines;
        if (start > 0) {
          var rowsBefore = layout.prefix[start] > 0 ? layout.prefix[start] : start;
          var averageRows = Math.max(1, rowsBefore / start);
          var currentBottom = padding.top + rowsBefore * lineHeight;
          var deficit = Math.max(0, bottom - currentBottom);
          chunk = Math.max(baseLines, Math.ceil(deficit / Math.max(1, lineHeight * averageRows)) + baseLines);
        }
        chunk = Math.min(2500, Math.max(1, Math.ceil(chunk)), Math.max(1, maxPrefix - start));
        measureRowsIntoCache(layout, chunk);
        guard += 1;
      }
      return layout;
    }

    function syncWrapLayout() {
      var area = areaRef.current;
      if (!editing || area === null || area === undefined) return wrapLayoutRef.current;
      var padding = readAreaPadding();
      var width =
        typeof area.clientWidth === "number"
          ? Math.max(0, area.clientWidth - padding.left - padding.right)
          : 0;
      var lineHeight = textareaLineHeight(area);
      var cs = readAreaComputedStyle();
      var styleKey = cs === null
        ? ""
        : [cs.fontFamily, cs.fontSize, cs.fontWeight, cs.fontStyle, cs.letterSpacing, cs.wordSpacing, cs.tabSize, cs.lineHeight].join("|");
      var previous = wrapLayoutRef.current;
      var structural =
        previous === null ||
        previous === undefined ||
        previous.width !== width ||
        previous.wrapOn !== wrapOn ||
        previous.lineHeight !== lineHeight ||
        previous.styleKey !== styleKey ||
        !Array.isArray(previous.lines);
      if (structural) {
        var initialRows = wrapOn ? new Array(displayRows.length) : new Array(displayRows.length).fill(1);
        wrapLayoutRef.current = {
          width: width,
          wrapOn: wrapOn,
          lineHeight: lineHeight,
          styleKey: styleKey,
          lines: displayRows,
          rows: initialRows,
          prefix: wrapOn ? [0] : buildRowPrefix(initialRows),
          measuredPrefix: wrapOn ? 0 : displayRows.length,
          maxPrefix: Math.max(0, numberCount - 1),
        };
        return wrapLayoutRef.current;
      }
      if (previous.lines !== displayRows) {
        if (!wrapOn) {
          var flatRows = new Array(displayRows.length).fill(1);
          previous.lines = displayRows;
          previous.rows = flatRows;
          previous.prefix = buildRowPrefix(flatRows);
          previous.measuredPrefix = displayRows.length;
        } else {
          var oldLines = previous.lines;
          var newLines = displayRows;
          var start = 0;
          var minLength = Math.min(oldLines.length, newLines.length);
          while (start < minLength && oldLines[start] === newLines[start]) start += 1;
          var oldEnd = oldLines.length;
          var newEnd = newLines.length;
          while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
            oldEnd -= 1;
            newEnd -= 1;
          }
          if (start !== oldEnd || start !== newEnd) {
            var changedCount = newEnd - start;
            var oldMeasured = previous.measuredPrefix;
            if (start >= oldMeasured) {
              var rowsAfter = new Array(newLines.length);
              var keep = Math.min(oldMeasured, oldLines.length);
              for (var keepIndex = 0; keepIndex < keep; keepIndex += 1) rowsAfter[keepIndex] = previous.rows[keepIndex];
              previous.rows = rowsAfter;
              previous.lines = newLines;
              if (previous.measuredPrefix > newLines.length) {
                previous.measuredPrefix = newLines.length;
                previous.prefix.length = previous.measuredPrefix + 1;
              }
            } else if (changedCount > 600) {
              var keepPrefix = Math.min(start, oldMeasured);
              var rowsKeep = new Array(newLines.length);
              for (var beforeIndex = 0; beforeIndex < keepPrefix; beforeIndex += 1) rowsKeep[beforeIndex] = previous.rows[beforeIndex];
              previous.rows = rowsKeep;
              previous.prefix = previous.prefix.slice(0, keepPrefix + 1);
              previous.measuredPrefix = keepPrefix;
              previous.lines = newLines;
            } else {
              var afterOld = oldEnd < oldMeasured ? oldMeasured - oldEnd : 0;
              var replacement = measureRowCounts(newLines.slice(start, newEnd), previous.width, previous.lineHeight);
              var rowsChanged = new Array(newLines.length);
              for (var keepBefore = 0; keepBefore < start; keepBefore += 1) rowsChanged[keepBefore] = previous.rows[keepBefore];
              for (var replaceIndex = 0; replaceIndex < replacement.length; replaceIndex += 1) {
                rowsChanged[start + replaceIndex] = replacement[replaceIndex];
              }
              for (var afterIndex = 0; afterIndex < afterOld; afterIndex += 1) {
                rowsChanged[newEnd + afterIndex] = previous.rows[oldEnd + afterIndex];
              }
              var newMeasured = newEnd + afterOld;
              var prefix = new Array(newMeasured + 1);
              prefix[0] = 0;
              var total = 0;
              for (var prefixIndex = 0; prefixIndex < newMeasured; prefixIndex += 1) {
                var count = rowsChanged[prefixIndex] > 0 ? rowsChanged[prefixIndex] : 1;
                rowsChanged[prefixIndex] = count;
                total += count;
                prefix[prefixIndex + 1] = total;
              }
              previous.rows = rowsChanged;
              previous.prefix = prefix;
              previous.measuredPrefix = newMeasured;
              previous.lines = newLines;
            }
          } else {
            previous.lines = newLines;
          }
        }
      }
      previous.maxPrefix = Math.max(0, numberCount - 1);
      return previous;
    }
    syncLayoutRef.current = syncWrapLayout;

    function editorLineTop(lineNumber) {
      var area = areaRef.current;
      if (area === null || area === undefined) return null;
      if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
      var index = Math.max(0, Math.floor(Number(lineNumber) || 1) - 1);
      var layout = ensureWrapPrefix(index);
      if (layout === null || layout === undefined) return null;
      var padding = readAreaPadding();
      var prefix = layout.prefix;
      var lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
      var boundedIndex = Math.min(index, prefix.length - 1);
      return padding.top + (prefix[boundedIndex] || 0) * lineHeight;
    }

    function visibleLineRange() {
      var area = areaRef.current;
      if (area === null || area === undefined) return { startLine: 1, endLine: 1 };
      if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
      var layout = wrapLayoutRef.current;
      if (layout === null || layout === undefined) return { startLine: 1, endLine: 1 };
      var count = numberCount;
      if (count <= 0) return { startLine: 1, endLine: 1 };
      var padding = readAreaPadding();
      var lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
      var scrollTop = typeof area.scrollTop === "number" ? area.scrollTop : 0;
      var viewport = typeof area.clientHeight === "number" ? area.clientHeight : 0;
      ensureWrapViewport(layout, padding, scrollTop, viewport, 0);
      var prefix = layout.prefix;
      var maxPrefix = Math.min(layout.maxPrefix, layout.lines.length);
      var searchHi = layout.measuredPrefix < maxPrefix ? Math.min(count, layout.measuredPrefix + 1) : count;
      function upperBound(targetY) {
        var low = 0;
        var high = searchHi;
        while (low < high) {
          var mid = (low + high) >> 1;
          var top = padding.top + (prefix[mid] || 0) * lineHeight;
          if (top <= targetY) low = mid + 1;
          else high = mid;
        }
        return low;
      }
      var startLine = Math.max(1, Math.min(count, upperBound(scrollTop)));
      var endLine = Math.max(startLine, Math.min(count, upperBound(Math.max(0, scrollTop + viewport - 0.5))));
      return { startLine: startLine, endLine: endLine };
    }

    function paintEditorNumbers(force) {
      var area = areaRef.current;
      var gutter = gutterRef.current;
      var layer = gutterLayerRef.current;
      if (!editing || !editorReady) return;
      if (area === null || area === undefined || gutter === null || gutter === undefined) return;
      if (layer === null || layer === undefined) return;
      if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") return;
      if (typeof area.getBoundingClientRect !== "function") return;
      var layout = wrapLayoutRef.current;
      if (layout === null || layout === undefined) return;
      var padding = readAreaPadding();
      var gutterLayout = gutterLayoutRef.current;
      if (gutterPadRef.current !== null && gutterPadRef.current !== undefined) {
        var height = typeof area.scrollHeight === "number" ? area.scrollHeight : 0;
        gutterPadRef.current.style.height = String(Math.max(0, height)) + "px";
      }
      gutter.scrollTop = typeof area.scrollTop === "number" ? area.scrollTop : 0;
      var count = numberCount;
      if (count <= 0) {
        if (gutterLayout.rangeKey !== "") {
          while (layer.firstChild !== null) layer.removeChild(layer.firstChild);
          gutterLayout.rangeKey = "";
        }
        return;
      }
      var lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
      var scrollTop = typeof area.scrollTop === "number" ? area.scrollTop : 0;
      var viewport = typeof area.clientHeight === "number" ? area.clientHeight : 0;
      var overscan = 36;
      ensureWrapViewport(layout, padding, scrollTop, viewport, overscan);
      var prefix = layout.prefix;
      function topOfRow(index) {
        return padding.top + prefix[index] * lineHeight;
      }
      var maxPrefix = Math.min(layout.maxPrefix, layout.lines.length);
      var searchHi = layout.measuredPrefix < maxPrefix ? Math.min(count, layout.measuredPrefix + 1) : count;
      function upperBound(targetY) {
        var lo = 0;
        var hi = searchHi;
        while (lo < hi) {
          var mid = (lo + hi) >> 1;
          if (topOfRow(mid) <= targetY) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      }
      var start = Math.max(0, upperBound(scrollTop - overscan) - 1);
      var end = Math.min(count, upperBound(scrollTop + viewport + overscan));
      var rangeKey = String(start) + ":" + String(end);
      if (!force && gutterLayout.rangeKey === rangeKey) return;
      gutterLayout.rangeKey = rangeKey;
      var fragment = document.createDocumentFragment();
      for (var index = start; index < end; index += 1) {
        var span = document.createElement("span");
        span.className = "wsr-editorLineNo";
        span.setAttribute("data-line", String(index + 1));
        span.textContent = String(index + 1);
        span.style.top = String(topOfRow(index)) + "px";
        fragment.appendChild(span);
      }
      while (layer.firstChild !== null) layer.removeChild(layer.firstChild);
      layer.appendChild(fragment);
    }
    paintRef.current = paintEditorNumbers;

    function syncScroll() {
      if (gutterRef.current !== null && areaRef.current !== null) {
        gutterRef.current.scrollTop = areaRef.current.scrollTop;
      }
      if (typeof paintRef.current === "function") paintRef.current();
    }

    function scrollToLine(area, line) {
      if (!area) return;
      var top = editorLineTop(line);
      if (top === null) return;
      var lineHeight = textareaLineHeight(area);
      area.scrollTop = Math.max(0, top - Math.max(0, (area.clientHeight - lineHeight) / 2));
      syncScroll();
    }

    useLayoutEffect(function () {
      if (!editing || !editorReady) return;
      if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
      if (typeof paintRef.current === "function") paintRef.current(true);
    }, [editing, editorReady, draft, wrapOn, numberCount]);

    useEffect(function () {
      if (!editing || !editorReady) return undefined;
      var area = areaRef.current;
      if (area === null || area === undefined) return undefined;
      function refresh() {
        if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
        if (typeof paintRef.current === "function") paintRef.current(true);
      }
      if (typeof ResizeObserver === "function") {
        var observer = new ResizeObserver(refresh);
        observer.observe(area);
        return function () { observer.disconnect(); };
      }
      window.addEventListener("resize", refresh);
      return function () { window.removeEventListener("resize", refresh); };
    }, [editing, editorReady]);

    useEffect(function () {
      return function () {
        var probe = probeRef.current;
        if (probe !== null && probe !== undefined && probe.parentNode !== null && probe.parentNode !== undefined) {
          try {
            probe.parentNode.removeChild(probe);
          } catch (_unavailable) {
            /* already removed with the React subtree */
          }
        }
        probeRef.current = null;
      };
    }, []);

    return {
      gutterRef: gutterRef,
      gutterPadRef: gutterPadRef,
      gutterLayerRef: gutterLayerRef,
      gutterDigits: gutterDigits,
      numberCount: numberCount,
      draftLineCount: draftLineCount,
      editorLineTop: editorLineTop,
      visibleLineRange: visibleLineRange,
      scrollToLine: scrollToLine,
      syncScroll: syncScroll,
      refresh: function () {
        if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
        if (typeof paintRef.current === "function") paintRef.current(true);
      },
    };
  }

  function TextFileViewer(props) {
    var client = props.client;
    var workspaceId = props.workspaceId;
    var sessionId = props.sessionId;
    var row = props.row;
    var prefs = props.prefs;
    var t = props.t;
    var prefsRef = useRef(prefs);
    prefsRef.current = prefs;
    var draftStoreRef = props.draftStoreRef;
    var saveHandlersRef = props.saveHandlersRef;
    var saveDraftByKey = props.saveDraftByKey;
    var reloadTick = props.reloadTick;
    var onDirty = props.onDirty;
    var setStatus = props.setStatus;
    var workspace = props.workspace;
    var onOpenFile = typeof props.onOpenFile === "function" ? props.onOpenFile : null;
    var onOpenPath = typeof props.onOpenPath === "function" ? props.onOpenPath : null;
    var paneIndex = typeof props.paneIndex === "number" ? props.paneIndex : 0;
    var commitPrefs = typeof props.commitPrefs === "function" ? props.commitPrefs : function () {};
    var autoSaveOn = prefs.autoSave !== false;

    var cacheKey = cacheKeyFor(workspaceId, row);
    var ext = extOf(row.path);
    var isMarkdown = isMarkdownPath(row.path);
    var isHtml = ext === "html" || ext === "htm";
    var isJsonl = ext === "jsonl" || ext === "ndjson";

    var localReloadPair = useState(0);
    var localReload = localReloadPair[0];
    var setLocalReload = localReloadPair[1];
    var textState = useFileText(client, workspaceId, sessionId, row, reloadTick + localReload);

    var mdRendererPair = useState(null);
    var mdRenderer = mdRendererPair[0];
    var setMdRenderer = mdRendererPair[1];
    var mdFailedPair = useState(false);
    var mdFailed = mdFailedPair[0];
    var setMdFailed = mdFailedPair[1];
    var mdModePair = useState(isMarkdown === true && prefs.mdPreview !== false ? "preview" : "source");
    var mdMode = mdModePair[0];
    var setMdMode = mdModePair[1];
    var htmlModePair = useState("preview");
    var htmlMode = htmlModePair[0];
    var setHtmlMode = htmlModePair[1];

    useEffect(function () {
      if (isMarkdown !== true) return undefined;
      var alive = true;
      loadMarkdownRenderer()
        .then(function (renderer) {
          if (alive) setMdRenderer(renderer);
        })
        .catch(function () {
          if (!alive) return;
          setMdFailed(true);
          setMdMode("source");
        });
      return function () { alive = false; };
    }, [isMarkdown]);

    var initialSnapRef = useRef(null);
    if (initialSnapRef.current === null) {
      var stored = draftStoreRef.current.get(row.key);
      initialSnapRef.current = stored || undefined;
    }
    var initialSnap = initialSnapRef.current;

    var editingPair = useState(initialSnap !== undefined && initialSnap.editing === true);
    var editing = editingPair[0];
    var setEditing = editingPair[1];
    var editorReadyPair = useState(initialSnap !== undefined && initialSnap.editing === true);
    var editorReady = editorReadyPair[0];
    var setEditorReady = editorReadyPair[1];
    var draftPair = useState(initialSnap !== undefined && typeof initialSnap.draft === "string" ? initialSnap.draft : "");
    var draft = draftPair[0];
    var setDraft = draftPair[1];
    var baselineTextPair = useState(initialSnap !== undefined && typeof initialSnap.baselineText === "string" ? initialSnap.baselineText : "");
    var baselineText = baselineTextPair[0];
    var setBaselineText = baselineTextPair[1];
    var baselineMtimePair = useState(initialSnap !== undefined && typeof initialSnap.baselineMtime === "number" ? initialSnap.baselineMtime : undefined);
    var baselineMtime = baselineMtimePair[0];
    var setBaselineMtime = baselineMtimePair[1];
    var savingPair = useState(false);
    var saving = savingPair[0];
    var setSaving = savingPair[1];
    var saveErrorPair = useState("");
    var saveError = saveErrorPair[0];
    var setSaveError = saveErrorPair[1];
    var conflictPair = useState(false);
    var conflict = conflictPair[0];
    var setConflict = conflictPair[1];
    var savedAtPair = useState(0);
    var savedAt = savedAtPair[0];
    var setSavedAt = savedAtPair[1];

    var findOpenPair = useState(false);
    var findOpen = findOpenPair[0];
    var setFindOpen = findOpenPair[1];
    var findQueryPair = useState("");
    var findQuery = findQueryPair[0];
    var setFindQuery = findQueryPair[1];
    var findIndexPair = useState(0);
    var findIndex = findIndexPair[0];
    var setFindIndex = findIndexPair[1];
    var findMatchCasePair = useState(false);
    var findMatchCase = findMatchCasePair[0];
    var setFindMatchCase = findMatchCasePair[1];
    var findUseRegexPair = useState(false);
    var findUseRegex = findUseRegexPair[0];
    var setFindUseRegex = findUseRegexPair[1];
    var findFocusTickPair = useState(0);
    var findFocusTick = findFocusTickPair[0];
    var setFindFocusTick = findFocusTickPair[1];
    var findNavTickPair = useState(0);
    var findNavTick = findNavTickPair[0];
    var setFindNavTick = findNavTickPair[1];
    var replaceOpenPair = useState(false);
    var replaceOpen = replaceOpenPair[0];
    var setReplaceOpen = replaceOpenPair[1];
    var replaceValuePair = useState("");
    var replaceValue = replaceValuePair[0];
    var setReplaceValue = replaceValuePair[1];
    var mdFindCountPair = useState(0);
    var mdFindCount = mdFindCountPair[0];
    var setMdFindCount = mdFindCountPair[1];
    var findAnchorPendingPair = useState(false);
    var findAnchorPending = findAnchorPendingPair[0];
    var setFindAnchorPending = findAnchorPendingPair[1];

    var goToOpenPair = useState(false);
    var goToOpen = goToOpenPair[0];
    var setGoToOpen = goToOpenPair[1];
    var goToValuePair = useState("");
    var goToValue = goToValuePair[0];
    var setGoToValue = goToValuePair[1];
    var goToErrorPair = useState("");
    var goToError = goToErrorPair[0];
    var setGoToError = goToErrorPair[1];
    var goToFocusTickPair = useState(0);
    var goToFocusTick = goToFocusTickPair[0];
    var setGoToFocusTick = goToFocusTickPair[1];

    var jsonlScrollTopPair = useState(0);
    var jsonlScrollTop = jsonlScrollTopPair[0];
    var setJsonlScrollTop = jsonlScrollTopPair[1];
    var jsonlHeightPair = useState(0);
    var jsonlHeight = jsonlHeightPair[0];
    var setJsonlHeight = jsonlHeightPair[1];
    var scanVersionPair = useState(0);
    var scanVersion = scanVersionPair[0];
    var setScanVersion = scanVersionPair[1];

    var draftRef = useRef(draft);
    draftRef.current = draft;
    var baselineRef = useRef(baselineText);
    baselineRef.current = baselineText;
    var baselineMtimeRef = useRef(baselineMtime);
    baselineMtimeRef.current = baselineMtime;
    var savingRef = useRef(false);
    var saveRef = useRef(null);
    var onDirtyRef = useRef(onDirty);
    onDirtyRef.current = onDirty;
    var editorRef = useRef(null);
    var editorHighlightLayerRef = useRef(null);
    var editorHighlightRefreshRef = useRef(null);
    var codeRef = useRef(null);
    var jsonlRef = useRef(null);
    var mdBodyRef = useRef(null);
    var mdFindRef = useRef({ matches: [], api: false });
    var scannerRef = useRef(null);
    var lastEditorRevealRef = useRef(-1);
    var findAnchorRef = useRef(null);
    var suppressFindRevealRef = useRef(false);
    var findAnchorCaptureRef = useRef(null);
    var editorLayout = useEditorLineLayout({
      areaRef: editorRef,
      editing: editing === true,
      ready: editorReady === true,
      draft: draft,
      wrapOn: prefs.wrapLines !== false,
    });

    var physical = useMemo(
      function () {
        if (textState.status !== "ready" && textState.text === "") return [];
        return physicalLines(textState.text, textState.lines);
      },
      [textState.status, textState.text, textState.lines],
    );
    var lineCount = physical.length;
    var activeLineCount = editing === true ? editorLayout.draftLineCount : lineCount;
    var largePreview = lineCount > LARGE_PREVIEW_LINES || (typeof textState.text === "string" && textState.text.length > LARGE_PREVIEW_BYTES);
    // Same wrap switch in preview and edit mode (including large previews).
    var wrap = prefs.wrapLines !== false;
    var showMarkdown = isMarkdown === true && editing !== true && mdMode === "preview" && mdFailed !== true;
    var showHtml = isHtml === true && editing !== true && htmlMode === "preview";
    var showJsonl = isJsonl === true && editing !== true;
    var showCode = editing !== true && showMarkdown !== true && showHtml !== true && showJsonl !== true;
    var codeChunked = showCode === true && largePreview;
    var codeChunks = useMemo(
      function () {
        return codeChunked === true ? buildCodeRowChunks(physical, wrap) : null;
      },
      [codeChunked, physical, wrap],
    );
    var showFindBar = findOpen === true && (editing === true || showMarkdown === true || showCode === true || showJsonl === true);
    var canFind = editing === true || (textState.status === "ready" && showHtml !== true);
    var canGoToLine = editing === true || (textState.status === "ready" && lineCount > 0 && showHtml !== true);

    var mdHtml = useMemo(
      function () {
        if (showMarkdown !== true || mdRenderer === null || textState.status !== "ready") return "";
        try {
          return sanitizeMarkdownHtml(mdRenderer.renderMarkdown(textState.text));
        } catch (_renderFailed) {
          return "";
        }
      },
      [showMarkdown, mdRenderer, textState.status, textState.text],
    );
    var toc = useMemo(
      function () {
        if (showMarkdown !== true || mdRenderer === null || textState.status !== "ready") return [];
        try {
          return typeof mdRenderer.markdownToc === "function" ? mdRenderer.markdownToc(textState.text) : [];
        } catch (_tocFailed) {
          return [];
        }
      },
      [showMarkdown, mdRenderer, textState.status, textState.text],
    );
    var tocOpen = prefs.mdToc === true;

    function reportMarkdownLinkError(key, target) {
      setStatus({ text: tf(t, key, { target: target }), tone: "error" });
    }

    async function followMarkdownLink(rawHref) {
      var parsed = parseMarkdownLinkHref(rawHref);
      var schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(parsed.path);
      if (schemeMatch !== null && !/^[a-zA-Z]:[\\/]/.test(parsed.path)) {
        var scheme = schemeMatch[1].toLowerCase();
        if (scheme === "http" || scheme === "https") {
          if (!openMarkdownExternalUrl(parsed.href)) reportMarkdownLinkError("file.linkOpenFailed", parsed.href);
          return;
        }
        reportMarkdownLinkError("file.linkUnsupported", parsed.href);
        return;
      }
      var line = markdownLineFromFragment(parsed.fragment);
      var anchor = parsed.fragment !== "" && line === 0 ? parsed.fragment : "";
      if (parsed.path === "") {
        if (parsed.fragment === "") return;
        if (!scrollMarkdownAnchor(mdBodyRef.current, parsed.fragment, mdRenderer)) {
          reportMarkdownLinkError("file.linkNotFound", parsed.href);
        }
        return;
      }
      var target = resolveMarkdownFileTarget(row, workspace, parsed.path);
      if (target === null) {
        reportMarkdownLinkError("file.linkNotFound", parsed.href);
        return;
      }
      if (target.kind === "query") {
        if (onOpenPath === null) {
          reportMarkdownLinkError("file.linkOpenFailed", parsed.href);
          return;
        }
        await onOpenPath(target.path, line, anchor);
        return;
      }
      if (target.kind === "external") {
        var sameExternal = row.external === true && comparableLinkPath(row.path) === comparableLinkPath(target.path);
        if (sameExternal === true) {
          if (line > 0) {
            jumpToLine(line);
            return;
          }
          if (anchor !== "" && !scrollMarkdownAnchor(mdBodyRef.current, anchor, mdRenderer)) {
            reportMarkdownLinkError("file.linkNotFound", parsed.href);
          }
          return;
        }
        if (onOpenPath === null) {
          reportMarkdownLinkError("file.linkOpenFailed", parsed.href);
          return;
        }
        await onOpenPath(target.path, line, anchor);
        return;
      }
      if (target.path === "") {
        setStatus({ text: t("search.pathNotFile"), tone: "error" });
        return;
      }
      var stat = null;
      try {
        stat = await client.resStat(sessionId, target.path);
      } catch (error) {
        var code = error && error.code ? error.code : "";
        if (code === "is-directory" || code === "not-a-file") {
          setStatus({ text: t("search.pathNotFile"), tone: "error" });
        } else {
          setStatus({ text: tf(t, "search.pathOpenFailed", { path: target.path }), tone: "error" });
        }
        return;
      }
      if (stat && stat.inWorkspace === false && typeof stat.absolutePath === "string" && stat.absolutePath !== "") {
        if (onOpenPath === null) {
          reportMarkdownLinkError("file.linkOpenFailed", parsed.href);
          return;
        }
        await onOpenPath(stat.absolutePath, line, anchor);
        return;
      }
      var targetKey = State.fileInstanceKey(target.path);
      if (targetKey === row.key) {
        if (line > 0) {
          jumpToLine(line);
          return;
        }
        if (anchor !== "" && !scrollMarkdownAnchor(mdBodyRef.current, anchor, mdRenderer)) {
          reportMarkdownLinkError("file.linkNotFound", parsed.href);
        }
        return;
      }
      if (onOpenFile === null) {
        reportMarkdownLinkError("file.linkOpenFailed", parsed.href);
        return;
      }
      if (anchor !== "") pendingMarkdownAnchors.set(targetKey, anchor);
      onOpenFile(target.path, line, false);
    }

    function handleMarkdownLinkClick(event) {
      if (!event || event.defaultPrevented === true) return;
      if (typeof event.button === "number" && event.button !== 0) return;
      var clickTarget = event.target;
      var anchorElement = clickTarget && typeof clickTarget.closest === "function" ? clickTarget.closest("a") : null;
      if (!anchorElement || mdBodyRef.current === null || !mdBodyRef.current.contains(anchorElement)) return;
      var href = anchorElement.getAttribute("href");
      if (href === null || href === undefined) return;
      var hrefText = String(href).trim();
      if (hrefText === "") return;
      event.preventDefault();
      void followMarkdownLink(hrefText);
    }

    var findSubject = editing === true ? draft : textState.text;
    var scanSubject = editing === true || showCode === true || showJsonl === true ? findSubject : "";
    var findPatternError = useMemo(
      function () { return finderPatternError(findQuery, findUseRegex); },
      [findQuery, findUseRegex],
    );
    var scanner = useMemo(
      function () {
        var next = createTextMatchScanner(scanSubject, findQuery, {
          matchCase: findMatchCase,
          useRegex: findUseRegex,
        });
        if (findQuery !== "" && scanSubject !== "") next.scanChunk(256 * 1024);
        scannerRef.current = next;
        return next;
      },
      [scanSubject, findQuery, findMatchCase, findUseRegex],
    );
    var rawMatches = useMemo(
      function () {
        var out = [];
        if (scanner !== null) {
          for (var index = 0; index < scanner.length; index += 1) out.push(scanner.get(index));
        }
        return out;
      },
      [scanner, scanVersion],
    );
    var rawMatchCount = findPatternError !== null ? 0 : scanner.length;
    var totalMatches = showMarkdown === true ? mdFindCount : rawMatchCount;
    var activeIndex = totalMatches > 0 && findOpen === true
      ? Math.min(Math.max(0, findIndex), totalMatches - 1)
      : -1;
    var currentMatch = activeIndex >= 0 && showMarkdown !== true ? rawMatches[activeIndex] : undefined;
    var lineStarts = useMemo(
      function () { return physicalLineStarts(textState.text); },
      [textState.text],
    );
    var findLineRanges = useMemo(
      function () {
        if (showCode !== true || findOpen !== true || findQuery === "" || findPatternError !== null || activeIndex < 0) {
          return new Map();
        }
        return buildFindLineRanges(physical, lineStarts, rawMatches, activeIndex);
      },
      [showCode, findOpen, findQuery, findPatternError, activeIndex, physical, lineStarts, rawMatches],
    );

    function scrollToLine(line) {
      scrollCodeToLine(codeRef.current, line);
    }

    function syncEditorHighlightScroll() {
      var area = editorRef.current;
      var layer = editorHighlightLayerRef.current;
      if (!area || !layer || !layer.style) return;
      var left = typeof area.scrollLeft === "number" ? area.scrollLeft : 0;
      var top = typeof area.scrollTop === "number" ? area.scrollTop : 0;
      layer.style.transform = "translate(" + String(-left) + "px," + String(-top) + "px)";
    }

    function recomputeEditorFindHighlight() {
      var layer = editorHighlightLayerRef.current;
      if (!layer) return;
      while (layer.firstChild !== null) layer.removeChild(layer.firstChild);
      if (editing !== true || editorReady !== true || findOpen !== true || findQuery === "" || findPatternError !== null) return;
      if (currentMatch === undefined || currentMatch === null) return;
      var area = editorRef.current;
      if (!area) return;
      var raw = draftRef.current;
      var displayText = textareaDisplayText(raw);
      var displayStart = textareaOffsetOf(raw, currentMatch.at);
      var displayEnd = textareaOffsetOf(raw, currentMatch.at + currentMatch.len);
      if (displayEnd <= displayStart) return;
      var rects = editorMatchHighlightRects(area, displayText, displayStart, displayEnd, wrap, function (lineNumber) {
        return editorLayout.editorLineTop(lineNumber);
      });
      if (rects.length === 0) {
        syncEditorHighlightScroll();
        return;
      }
      var fragment = document.createDocumentFragment();
      for (var index = 0; index < rects.length; index += 1) {
        var rect = rects[index];
        var span = document.createElement("span");
        span.className = "wsr-editorFindHit";
        span.setAttribute("data-line", String(rect.line));
        span.style.left = String(rect.left) + "px";
        span.style.top = String(rect.top) + "px";
        span.style.width = String(rect.width) + "px";
        span.style.height = String(rect.height) + "px";
        fragment.appendChild(span);
      }
      layer.appendChild(fragment);
      syncEditorHighlightScroll();
    }
    editorHighlightRefreshRef.current = recomputeEditorFindHighlight;

    function jumpToLine(line) {
      var target = Math.max(1, Math.min(Math.max(1, activeLineCount), Math.floor(Number(line) || 1)));
      if (editing === true) {
        var area = editorRef.current;
        if (!area) return;
        var rawStart = rawLineStartOffset(draftRef.current, target);
        var display = textareaDisplayText(draftRef.current);
        var offset = Math.max(0, Math.min(textareaOffsetOf(draftRef.current, rawStart), display.length));
        try {
          if (typeof area.focus === "function") area.focus();
          if (typeof area.setSelectionRange === "function") area.setSelectionRange(offset, offset);
        } catch (_unavailable) {
          /* selection is best effort */
        }
        editorLayout.scrollToLine(area, target);
        syncEditorHighlightScroll();
        return;
      }
      if (showMarkdown === true) {
        scrollMarkdownToPhysicalLine(mdBodyRef.current, target);
      } else if (showJsonl === true) {
        scrollJsonlToPhysicalLine(jsonlRef.current, target);
        if (jsonlRef.current) setJsonlScrollTop(jsonlRef.current.scrollTop);
      } else if (showCode === true) {
        scrollToLine(target);
      }
    }

    var cursorLine = typeof row.cursorLine === "number" && row.cursorLine > 1 ? row.cursorLine : 1;
    useEffect(function () {
      if (editing || textState.status !== "ready" || cursorLine <= 1) return undefined;
      var raf = window.requestAnimationFrame(function () {
        if (showMarkdown === true) scrollMarkdownToPhysicalLine(mdBodyRef.current, cursorLine);
        else if (showJsonl === true) scrollJsonlToPhysicalLine(jsonlRef.current, cursorLine);
        else if (showCode === true) scrollToLine(cursorLine);
      });
      return function () { window.cancelAnimationFrame(raf); };
    }, [editing, textState.status, textState.text, cursorLine, row.key, localReload, showMarkdown, showJsonl, showCode, mdHtml]);

    useEffect(function () {
      if (showMarkdown !== true || mdHtml === "" || textState.status !== "ready") return;
      var pending = pendingMarkdownAnchors.get(row.key);
      if (pending === undefined) return;
      pendingMarkdownAnchors.delete(row.key);
      var root = mdBodyRef.current;
      if (root === null || root === undefined) return;
      if (!scrollMarkdownAnchor(root, pending, mdRenderer)) {
        reportMarkdownLinkError("file.linkNotFound", "#" + pending);
      }
    }, [showMarkdown, mdHtml, textState.status, row.key, mdRenderer]);

    useEffect(function () {
      if (showMarkdown === true) return;
      if (textState.status !== "ready") return;
      pendingMarkdownAnchors.delete(row.key);
    }, [showMarkdown, textState.status, row.key, mdHtml]);

    useEffect(function () {
      if (showMarkdown !== true || mdHtml === "") return undefined;
      var root = mdBodyRef.current;
      if (!root) return undefined;
      var nodes = Array.prototype.slice.call(root.querySelectorAll("[data-mermaid]"));
      if (nodes.length === 0) return undefined;
      var alive = true;
      loadMermaidRuntime()
        .then(function (mermaid) {
          if (!alive || !mermaid || typeof mermaid.render !== "function") return;
          try {
            if (typeof mermaid.initialize === "function") {
              mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
            }
          } catch (_initFailed) {
            /* render may still work with defaults */
          }
          nodes.forEach(function (node, index) {
            var source = node.getAttribute("data-mermaid") || "";
            var id = "wsr-mmd-" + String(Date.now()) + "-" + String(index);
            try {
              Promise.resolve(mermaid.render(id, source))
                .then(function (result) {
                  if (!alive || !result || typeof result.svg !== "string") return;
                  node.innerHTML = result.svg;
                  node.setAttribute("data-mermaid-rendered", "true");
                })
                .catch(function () {
                  /* keep the source code block on render failure */
                });
            } catch (_renderFailed) {
              /* keep the source code block */
            }
          });
        })
        .catch(function () {
          /* no mermaid runtime: keep the code block */
        });
      return function () { alive = false; };
    }, [showMarkdown, mdHtml]);

    useEffect(function () {
      if (showMarkdown !== true) {
        mdFindRef.current = { matches: [], api: false };
        setMdFindCount(0);
        return undefined;
      }
      var root = mdBodyRef.current;
      var result = findInMarkdownDom(root, findQuery, findMatchCase, findUseRegex, findPatternError);
      mdFindRef.current = result;
      setMdFindCount(result.matches.length);
      return function () { clearMarkdownFind(root); };
    }, [showMarkdown, mdHtml, findQuery, findMatchCase, findUseRegex, findPatternError, editing]);

    useEffect(function () {
      if (findAnchorPending !== true || showMarkdown !== true) return;
      if (findOpen !== true || findQuery === "" || findPatternError !== null) {
        findAnchorRef.current = null;
        suppressFindRevealRef.current = false;
        setFindAnchorPending(false);
        return;
      }
      var matches = mdFindRef.current && Array.isArray(mdFindRef.current.matches) ? mdFindRef.current.matches : [];
      var preferred = firstVisibleMarkdownMatchIndex(matches, mdBodyRef.current);
      findAnchorRef.current = null;
      suppressFindRevealRef.current = true;
      setFindIndex(preferred);
      setFindAnchorPending(false);
    }, [findAnchorPending, showMarkdown, findOpen, findQuery, findPatternError, mdFindCount, mdHtml, editing]);

    useEffect(function () {
      if (showMarkdown !== true) return;
      if (findAnchorPending === true) return;
      var matches = mdFindRef.current.matches;
      var skipScroll = false;
      if (suppressFindRevealRef.current === true) {
        suppressFindRevealRef.current = false;
        skipScroll = markdownMatchVisible(matches[activeIndex], mdBodyRef.current);
      }
      activateMarkdownMatch(matches, activeIndex, skipScroll);
    }, [showMarkdown, activeIndex, mdFindCount, mdHtml, findQuery, editing, findAnchorPending]);

    useEffect(function () {
      var job = scanner;
      if (!job || job.complete || findQuery === "" || findPatternError !== null) return undefined;
      var cancelled = false;
      var timer = null;
      function tick() {
        if (cancelled || scannerRef.current !== job) return;
        job.scanChunk(512 * 1024);
        setScanVersion(function (value) { return value + 1; });
        if (!job.complete) timer = window.setTimeout(tick, 0);
      }
      timer = window.setTimeout(tick, 0);
      return function () {
        cancelled = true;
        if (timer !== null) window.clearTimeout(timer);
      };
    }, [scanner, findQuery, findPatternError]);

    useEffect(function () {
      if (findAnchorPending !== true) return;
      if (findOpen !== true || findQuery === "" || findPatternError !== null) {
        findAnchorRef.current = null;
        suppressFindRevealRef.current = false;
        setFindAnchorPending(false);
        return;
      }
      if (showMarkdown === true) return;
      var anchor = findAnchorRef.current;
      if (anchor === null || anchor === undefined) {
        setFindAnchorPending(false);
        return;
      }
      var offset = typeof anchor.offset === "number" ? anchor.offset : 0;
      var matches = rawMatches;
      var preferred = -1;
      for (var index = 0; index < matches.length; index += 1) {
        if (matches[index].at >= offset) {
          preferred = index;
          break;
        }
      }
      if (preferred < 0) {
        if (scanner === null || scanner.complete !== true) return;
        if (matches.length === 0) {
          findAnchorRef.current = null;
          setFindAnchorPending(false);
          return;
        }
        preferred = 0;
      }
      findAnchorRef.current = null;
      suppressFindRevealRef.current = true;
      setFindIndex(preferred);
      setFindAnchorPending(false);
    }, [findAnchorPending, findOpen, findQuery, findPatternError, showMarkdown, rawMatches, scanner, scanVersion]);

    useEffect(function () {
      if (findOpen !== true || findQuery === "" || findPatternError !== null) return;
      if (editing === true || showMarkdown === true || showHtml === true) return;
      if (findAnchorPending === true) return;
      if (activeIndex < 0 || !currentMatch) return;
      var line = lineIndexForOffset(lineStarts, currentMatch.at) + 1;
      if (suppressFindRevealRef.current === true) {
        suppressFindRevealRef.current = false;
        var visible = showJsonl === true
          ? jsonlLineVisible(jsonlRef.current, line)
          : showCode === true ? codeLineVisible(codeRef.current, line) : false;
        if (visible === true) return;
      }
      if (showJsonl === true) {
        scrollJsonlToPhysicalLine(jsonlRef.current, line);
        if (jsonlRef.current) setJsonlScrollTop(jsonlRef.current.scrollTop);
      } else if (showCode === true) {
        scrollToLine(line);
      }
    }, [findOpen, findQuery, findPatternError, editing, showMarkdown, showHtml, showJsonl, showCode, activeIndex, currentMatch, lineStarts, findAnchorPending]);

    useEffect(function () {
      if (findNavTick <= 0 || lastEditorRevealRef.current === findNavTick) return;
      if (findOpen !== true || editing !== true || findPatternError !== null) return;
      if (activeIndex < 0 || !currentMatch) return;
      lastEditorRevealRef.current = findNavTick;
      var area = editorRef.current;
      if (!area) return;
      selectTextareaText(area, draftRef.current, currentMatch.at, currentMatch.at + currentMatch.len);
      var line = lineIndexForOffset(physicalLineStarts(draftRef.current), currentMatch.at) + 1;
      editorLayout.scrollToLine(area, line);
      syncEditorHighlightScroll();
    }, [findNavTick, findOpen, editing, findPatternError, activeIndex, currentMatch]);

    useEffect(function () {
      if (suppressFindRevealRef.current !== true) return;
      if (findAnchorPending === true) return;
      if (findOpen !== true || findQuery === "" || findPatternError !== null) {
        suppressFindRevealRef.current = false;
        return;
      }
      if (editing !== true || editorReady !== true) return;
      if (activeIndex < 0 || !currentMatch) {
        suppressFindRevealRef.current = false;
        return;
      }
      suppressFindRevealRef.current = false;
      var line = lineIndexForOffset(physicalLineStarts(draftRef.current), currentMatch.at) + 1;
      var range = typeof editorLayout.visibleLineRange === "function" ? editorLayout.visibleLineRange() : null;
      if (range !== null && line >= range.startLine && line <= range.endLine) return;
      var area = editorRef.current;
      if (!area) return;
      editorLayout.scrollToLine(area, line);
      syncEditorHighlightScroll();
    }, [findAnchorPending, editing, editorReady, findOpen, findQuery, findPatternError, activeIndex, currentMatch]);

    useEffect(function () {
      recomputeEditorFindHighlight();
    }, [
      editing,
      editorReady,
      findOpen,
      findQuery,
      findPatternError,
      activeIndex,
      currentMatch ? currentMatch.at : -1,
      currentMatch ? currentMatch.len : -1,
      wrap,
      draft,
    ]);

    useEffect(function () {
      if (editing !== true || editorReady !== true) return undefined;
      var area = editorRef.current;
      if (!area || typeof ResizeObserver !== "function") return undefined;
      var observer = new ResizeObserver(function () {
        if (typeof editorHighlightRefreshRef.current === "function") editorHighlightRefreshRef.current();
      });
      observer.observe(area);
      return function () { observer.disconnect(); };
    }, [editing, editorReady]);

    var jsonlVirtual = showJsonl === true && lineCount > JSONL_VIRTUAL_LINES;
    useEffect(function () {
      if (jsonlVirtual !== true) return undefined;
      var list = jsonlRef.current;
      if (!list) return undefined;
      function measure() {
        var height = list.clientHeight || 600;
        setJsonlHeight(function (previous) { return previous === height ? previous : height; });
      }
      measure();
      if (typeof ResizeObserver === "function") {
        var observer = new ResizeObserver(measure);
        observer.observe(list);
        return function () { observer.disconnect(); };
      }
      window.addEventListener("resize", measure);
      return function () { window.removeEventListener("resize", measure); };
    }, [jsonlVirtual, showJsonl]);

    useEffect(function () {
      if (canFind !== true) return undefined;
      function onFind(event) {
        var detail = event && event.detail;
        if (!detail || detail.paneIndex !== paneIndex) return;
        if (typeof detail.selection === "string" && detail.selection.trim() !== "") {
          armFindAnchor();
          setFindQuery(detail.selection.replace(/\s+/g, " ").trim());
          setFindIndex(0);
        }
        setFindOpen(true);
        setFindFocusTick(function (value) { return value + 1; });
        detail.handled = true;
      }
      function onGoToLine(event) {
        var detail = event && event.detail;
        if (!detail || detail.paneIndex !== paneIndex) return;
        if (canGoToLine !== true) return;
        setGoToOpen(true);
        setGoToError("");
        setGoToFocusTick(function (value) { return value + 1; });
        detail.handled = true;
      }
      window.addEventListener("wsr:find-in-file", onFind);
      window.addEventListener("wsr:go-to-line", onGoToLine);
      return function () {
        window.removeEventListener("wsr:find-in-file", onFind);
        window.removeEventListener("wsr:go-to-line", onGoToLine);
      };
    }, [paneIndex, canFind, canGoToLine]);

    var dirty = editing === true && editorReady === true && draft !== baselineText;
    useEffect(function () {
      if (typeof onDirtyRef.current === "function") onDirtyRef.current(row.key, dirty);
    }, [row.key, dirty]);

    async function saveLocal(options) {
      if (savingRef.current) return false;
      var keepEditing = options === true || (options !== null && typeof options === "object" && options.keepEditing === true);
      var content = draftRef.current;
      savingRef.current = true;
      setSaving(true);
      var result;
      try {
        result = await saveDraftByKey(row.key, {
          draft: content,
          baselineText: baselineRef.current,
          baselineMtime: baselineMtimeRef.current,
          row: row,
        });
      } catch (error) {
        result = { ok: false, error: Api.errorMessage(error) };
      }
      savingRef.current = false;
      setSaving(false);
      if (result && result.ok === true) {
        setBaselineText(content);
        var nextMtime = typeof result.mtimeMs === "number" ? result.mtimeMs : baselineMtimeRef.current;
        setBaselineMtime(nextMtime);
        setSaveError("");
        setConflict(false);
        setSavedAt(Date.now());
        if (keepEditing) {
          draftStoreRef.current.set(row.key, {
            editing: true,
            draft: draftRef.current,
            baselineText: content,
            baselineMtime: nextMtime,
          });
        } else {
          draftStoreRef.current.delete(row.key);
          setEditing(false);
          setEditorReady(false);
        }
        setLocalReload(function (value) { return value + 1; });
        return true;
      }
      if (result && result.conflict === true) {
        setConflict(true);
        setSaveError("");
      } else {
        setSaveError(result && result.error ? result.error : "save failed");
      }
      return false;
    }
    saveRef.current = saveLocal;

    useEffect(function () {
      var handlers = saveHandlersRef.current;
      function handler() {
        return saveRef.current === null ? Promise.resolve(false) : Promise.resolve(saveRef.current(true));
      }
      handlers.set(row.key, handler);
      return function () {
        if (handlers.get(row.key) === handler) handlers.delete(row.key);
      };
    }, [row.key, saveHandlersRef]);

    useEffect(function () {
      if (!editing || editorReady !== true || prefs.autoSave !== true) return undefined;
      if (draft === baselineText || conflict === true || saving === true || saveError !== "") return undefined;
      var timer = window.setTimeout(function () {
        if (saveRef.current !== null) void saveRef.current({ keepEditing: true });
      }, 800);
      return function () { window.clearTimeout(timer); };
    }, [editing, editorReady, prefs.autoSave, draft, baselineText, conflict, saving, saveError]);

    // Opening a text file honors the persisted auto-edit / markdown-preview
    // preferences: plain text enters edit mode when autoEdit is on, markdown
    // enters editing when mdPreview is off, and HTML/HTM stays preview-first.
    var autoEditAttemptedRef = useRef(initialSnap !== undefined);
    useEffect(function () {
      if (autoEditAttemptedRef.current) return;
      if (textState.status !== "ready" || textState.loadingMore === true) return;
      autoEditAttemptedRef.current = true;
      if (autoEditApplies(row.path, prefsRef.current)) void startEdit();
    }, [textState.status, textState.loadingMore, row.path, row.key]);

    async function startEdit() {
      if (editing || textState.status !== "ready" || textState.loadingMore === true) return;
      setSaveError("");
      setConflict(false);
      try {
        var mtime;
        if (row.external === true) {
          var page = await client.resRead({ token: row.token, offset: 1, limit: 1 });
          mtime = page.mtimeMs;
        } else {
          var info = await client.fs("stat", { sessionId: sessionId, path: row.path });
          mtime = info.mtimeMs;
        }
        var base = textState.text;
        var numericMtime = typeof mtime === "number" ? mtime : undefined;
        setBaselineText(base);
        setBaselineMtime(numericMtime);
        setDraft(base);
        draftRef.current = base;
        setEditing(true);
        setEditorReady(true);
        draftStoreRef.current.set(row.key, {
          editing: true,
          draft: base,
          baselineText: base,
          baselineMtime: numericMtime,
        });
      } catch (error) {
        setSaveError(Api.errorMessage(error));
      }
    }

    function setDraftValue(next) {
      setDraft(next);
      draftRef.current = next;
      if (saveError !== "") setSaveError("");
      draftStoreRef.current.set(row.key, {
        editing: true,
        draft: next,
        baselineText: baselineRef.current,
        baselineMtime: baselineMtimeRef.current,
      });
    }

    function changeDraft(event) {
      setDraftValue(event.target.value);
    }

    var EDITOR_OUTDENT_WIDTH = 4;

    function applyEditorTabEdit(area, outdent) {
      if (!area) return;
      var value = area.value;
      var start = area.selectionStart;
      var end = area.selectionEnd;
      var hasRange = end > start;
      var multiLine = hasRange === true && value.slice(start, end).indexOf("\n") !== -1;
      if (outdent !== true && multiLine === false) {
        if (document.execCommand("insertText", false, "\t") === true) return;
        setDraftValue(value.slice(0, start) + "\t" + value.slice(end));
        area.setSelectionRange(start + 1, start + 1);
        return;
      }
      var lineStart = value.lastIndexOf("\n", start - 1) + 1;
      var blockProbe = value.charAt(end - 1) === "\n" ? end - 1 : end;
      var blockEnd = value.indexOf("\n", blockProbe);
      if (blockEnd === -1) blockEnd = value.length;
      var lines = value.slice(lineStart, blockEnd).split("\n");
      var firstDelta = 0;
      var changed = false;
      var edited = lines.map(function (line, index) {
        if (outdent === true) {
          if (line.charAt(0) === "\t") {
            if (index === 0) firstDelta = -1;
            changed = true;
            return line.slice(1);
          }
          var spaces = 0;
          while (spaces < EDITOR_OUTDENT_WIDTH && line.charAt(spaces) === " ") spaces += 1;
          if (spaces > 0) {
            if (index === 0) firstDelta = -spaces;
            changed = true;
            return line.slice(spaces);
          }
          return line;
        }
        if (index === 0) firstDelta = 1;
        changed = true;
        return "\t" + line;
      });
      if (changed === false) return;
      var blockText = edited.join("\n");
      area.setSelectionRange(lineStart, blockEnd);
      if (document.execCommand("insertText", false, blockText) !== true) {
        setDraftValue(value.slice(0, lineStart) + blockText + value.slice(blockEnd));
      }
      if (hasRange === true) {
        area.setSelectionRange(lineStart, lineStart + blockText.length);
      } else {
        var caret = Math.max(lineStart, start + firstDelta);
        area.setSelectionRange(caret, caret);
      }
    }

    function cancelEdit() {
      draftStoreRef.current.delete(row.key);
      setEditing(false);
      setEditorReady(false);
      setDraft("");
      setBaselineText("");
      setConflict(false);
      setSaveError("");
    }

    function reloadFromDisk() {
      cacheDelete(cacheKey);
      draftStoreRef.current.delete(row.key);
      setEditing(false);
      setEditorReady(false);
      setConflict(false);
      setSaveError("");
      setLocalReload(function (value) { return value + 1; });
    }

    function refreshPreview() {
      if (editing) return;
      cacheDelete(cacheKey);
      setLocalReload(function (value) { return value + 1; });
    }

    function copyPath() {
      void copiedText(row.path).then(function (ok) {
        if (typeof setStatus === "function") setStatus({ text: ok ? t("file.copied") : t("file.copyFailed"), tone: ok ? "" : "error" });
      });
    }

    function captureFindAnchor() {
      if (showMarkdown === true) return { kind: "markdown" };
      if (editing === true) {
        var editorRange = typeof editorLayout.visibleLineRange === "function"
          ? editorLayout.visibleLineRange()
          : { startLine: 1, endLine: 1 };
        return { kind: "offset", offset: rawLineStartOffset(draftRef.current, editorRange.startLine) };
      }
      if (showJsonl === true) {
        var jsonlLine = jsonlFirstVisibleLine(jsonlRef.current, lineCount);
        return { kind: "offset", offset: lineStartOffsetForLine(lineStarts, jsonlLine) };
      }
      if (showCode === true) {
        var codeLine = codeFirstVisibleLine(codeRef.current);
        return { kind: "offset", offset: lineStartOffsetForLine(lineStarts, codeLine) };
      }
      return { kind: "offset", offset: 0 };
    }
    findAnchorCaptureRef.current = captureFindAnchor;

    function armFindAnchor() {
      var capture = findAnchorCaptureRef.current;
      findAnchorRef.current = typeof capture === "function" ? capture() : { kind: "offset", offset: 0 };
      suppressFindRevealRef.current = false;
      setFindAnchorPending(true);
    }

    function resetFindAnchor() {
      findAnchorRef.current = null;
      suppressFindRevealRef.current = false;
      setFindAnchorPending(false);
    }

    function openFind(selection) {
      if (typeof selection === "string" && selection.trim() !== "") {
        armFindAnchor();
        setFindQuery(selection.replace(/\s+/g, " ").trim());
        setFindIndex(0);
      }
      setFindOpen(true);
      setFindFocusTick(function (value) { return value + 1; });
    }

    function closeFind() {
      resetFindAnchor();
      setFindOpen(false);
      setFindQuery("");
      setFindIndex(0);
      setReplaceOpen(false);
    }

    function changeFindQuery(value) {
      setFindQuery(value);
      if (typeof value === "string" && value !== "") armFindAnchor();
      else resetFindAnchor();
      setFindIndex(0);
    }

    function stepFind(delta) {
      if (findPatternError !== null) return;
      var count = totalMatches;
      var baseIndex = activeIndex;
      if (showMarkdown !== true) {
        var job = scannerRef.current;
        if (job && findQuery !== "") {
          if (!job.complete) {
            job.finish();
            setScanVersion(function (value) { return value + 1; });
          }
          count = job.length;
          if (findAnchorPending === true) {
            var anchor = findAnchorRef.current;
            var offset = anchor && typeof anchor.offset === "number" ? anchor.offset : 0;
            var preferred = -1;
            for (var index = 0; index < job.length; index += 1) {
              var item = job.get(index);
              if (item && item.at >= offset) {
                preferred = index;
                break;
              }
            }
            if (preferred < 0) preferred = 0;
            baseIndex = preferred;
            findAnchorRef.current = null;
            suppressFindRevealRef.current = false;
            setFindAnchorPending(false);
          }
        }
      } else if (findAnchorPending === true) {
        var mdMatches = mdFindRef.current && Array.isArray(mdFindRef.current.matches) ? mdFindRef.current.matches : [];
        baseIndex = firstVisibleMarkdownMatchIndex(mdMatches, mdBodyRef.current);
        findAnchorRef.current = null;
        suppressFindRevealRef.current = false;
        setFindAnchorPending(false);
      }
      if (count <= 0) return;
      var base = baseIndex < 0 ? 0 : Math.min(baseIndex, count - 1);
      var next = ((base + delta) % count + count) % count;
      setFindIndex(next);
      setFindNavTick(function (value) { return value + 1; });
    }

    var canApplyReplace = editing === true && findQuery !== "" && findPatternError === null && findAnchorPending !== true && activeIndex >= 0 && saving !== true;

    function replaceCurrent() {
      if (!canApplyReplace || !currentMatch) return;
      var source = draftRef.current;
      var matched = source.slice(currentMatch.at, currentMatch.at + currentMatch.len);
      var replacement = findUseRegex === true
        ? matched.replace(new RegExp(findQuery, findMatchCase === true ? "" : "i"), replaceValue)
        : replaceValue;
      var next = source.slice(0, currentMatch.at) + replacement + source.slice(currentMatch.at + currentMatch.len);
      setDraftValue(next);
    }

    function replaceAll() {
      if (editing !== true || findQuery === "" || findPatternError !== null) return;
      var next = finderReplaceAll(draftRef.current, findQuery, replaceValue, findMatchCase, findUseRegex);
      setDraftValue(next);
      resetFindAnchor();
      setFindIndex(0);
    }

    function openGoToLine() {
      if (canGoToLine !== true) return;
      setGoToOpen(true);
      setGoToError("");
      setGoToFocusTick(function (value) { return value + 1; });
    }

    function closeGoToLine() {
      setGoToOpen(false);
      setGoToValue("");
      setGoToError("");
    }

    function toggleGoToLine() {
      if (goToOpen === true) {
        closeGoToLine();
        return;
      }
      openGoToLine();
    }

    function submitGoToLine() {
      if (activeLineCount <= 0) {
        closeGoToLine();
        return;
      }
      var parsed = parseLineNumberInput(goToValue);
      if (parsed === null) {
        setGoToError("invalid");
        return;
      }
      var line = Math.min(Math.max(1, parsed), activeLineCount);
      jumpToLine(line);
      closeGoToLine();
    }

    var metaText = "";
    var metaLines = editing === true ? activeLineCount : lineCount;
    var metaSaved = savedAt > 0 && !dirty && saveError === "" && conflict !== true;
    if (textState.status === "ready" && metaLines > 0) {
      var metaHead = "";
      if (saving === true) metaHead = t("file.saving");
      else if (metaSaved) metaHead = t("file.saved");
      var lineMetaText = tf(t, "file.lineMeta", {
        lines: String(metaLines),
        size: Api.formatSize(textState.bytes),
      });
      metaText = metaHead === "" ? lineMetaText : metaHead + " · " + lineMetaText;
    } else if (metaSaved) {
      metaText = t("file.saved");
    }

    function codeRow(lineNumber, lineText) {
      var ranges = findLineRanges.get(lineNumber - 1);
      return h(
        "div",
        { key: lineNumber, className: "wsr-codeRow", "data-line": lineNumber },
        h("span", { className: "wsr-codeNo", "aria-hidden": "true" }, String(lineNumber)),
        h("span", { className: "wsr-codeText" }, ranges && ranges.length > 0 ? renderHighlightedLine(lineText, ranges) : lineText),
      );
    }

    function jsonlRow(index, lineText, isVirtual) {
      var record = parseJsonlLine(lineText);
      if (record.ok === false) {
        if (record.error === "") {
          return isVirtual
            ? h("div", { key: index, className: "wsr-jsonlRow", "data-jsonl-line": index + 1, style: { visibility: "hidden" }, "aria-hidden": "true" })
            : null;
        }
        return h(
          "div",
          { key: index, "data-jsonl-line": index + 1, className: "wsr-jsonlRow wsr-jsonlRowError" },
          String(index + 1) + ": " + record.error,
        );
      }
      return h(
        "div",
        { key: index, "data-jsonl-line": index + 1, className: "wsr-jsonlRow" },
        h("div", { className: "wsr-jsonlIndex" }, String(index + 1)),
        h("div", { className: "wsr-jsonlSummary", title: JSON.stringify(record.value) }, summarizeJsonl(record.value)),
      );
    }

    var body;
    if (editing === true && editorReady === true) {
      body = h(
        "div",
        { className: "wsr-editor" },
        conflict
          ? h(
              "div",
              { className: "wsr-banner wsr-bannerWarn", role: "alert" },
              h("span", null, t("file.conflict")),
              h(
                Button,
                { variant: "subtle", size: "sm", onClick: reloadFromDisk },
                t("file.reload"),
              ),
              h(
                Button,
                { variant: "ghost", size: "sm", onClick: function () { setConflict(false); } },
                t("file.keepEditing"),
              ),
            )
          : null,
        saveError !== ""
          ? h("div", { className: "wsr-banner wsr-bannerError", role: "alert" }, tf(t, "file.saveFailed", { message: saveError }))
          : null,
        h(
          "div",
          { className: "wsr-editorBody" },
          h(
            "div",
            {
              className: "wsr-editorGutter",
              ref: editorLayout.gutterRef,
              "aria-hidden": "true",
              style: { "--wsr-line-digits": editorLayout.gutterDigits },
            },
            h("div", { className: "wsr-editorGutterPad", ref: editorLayout.gutterPadRef }),
            h("div", { className: "wsr-editorGutterLayer", ref: editorLayout.gutterLayerRef }),
          ),
          h(
            "div",
            { className: "wsr-editorMain" },
            h(
              "div",
              { className: "wsr-editorHighlight", "aria-hidden": "true" },
              h("div", { className: "wsr-editorHighlightLayer", ref: editorHighlightLayerRef }),
            ),
            h("textarea", {
              id: "editor",
              ref: editorRef,
              className: "wsr-editorArea",
              value: draft,
              spellCheck: false,
              wrap: prefs.wrapLines !== false ? "soft" : "off",
              "aria-label": row.path,
              onChange: changeDraft,
              onScroll: function () {
                editorLayout.syncScroll();
                syncEditorHighlightScroll();
              },
              onKeyDown: function (event) {
                if ((event.ctrlKey || event.metaKey) && String(event.key || "").toLowerCase() === "s") {
                  event.preventDefault();
                  if (editing === true && editorReady === true) void saveLocal({ keepEditing: true });
                  return;
                }
                if (String(event.key || "") !== "Tab" || event.ctrlKey === true || event.metaKey === true || event.altKey === true) return;
                event.preventDefault();
                applyEditorTabEdit(event.currentTarget, event.shiftKey === true);
              },
            }),
          ),
        ),
      );
    } else if (textState.status === "error") {
      body = h("div", { className: "wsr-empty", id: "preview" }, tf(t, "file.readFailed", { message: textState.error }));
    } else if (textState.status === "loading" && textState.text === "") {
      body = h("div", { className: "wsr-empty", id: "preview" }, t("file.reading"));
    } else if (textState.status === "ready" && lineCount === 0) {
      body = h("div", { className: "wsr-empty", id: "preview" }, textState.loadingMore === true ? t("file.reading") : t("file.empty"));
    } else if (showMarkdown === true) {
      if (mdRenderer === null) {
        body = h("div", { className: "wsr-empty", id: "preview" }, t("file.rendering"));
      } else {
        var tocPanel = tocOpen === true && toc.length > 0
          ? h(
              "nav",
              { className: "wsr-toc", "aria-label": t("file.toc") },
              h("div", { className: "wsr-tocTitle" }, t("file.toc")),
              toc.map(function (item) {
                return h(
                  "a",
                  {
                    key: item.id,
                    className: "wsr-tocRow",
                    style: { paddingLeft: String((item.level - 1) * 8 + 6) + "px" },
                    href: "#" + item.id,
                    title: item.label,
                    onClick: function (event) {
                      event.preventDefault();
                      var root = mdBodyRef.current;
                      if (!root) return;
                      var target = root.querySelector('[id="' + item.id + '"]');
                      if (target && typeof target.scrollIntoView === "function") {
                        target.scrollIntoView({ block: "start", inline: "nearest" });
                      }
                    },
                  },
                  item.label,
                );
              }),
            )
          : null;
        body = h(
          "div",
          { className: "wsr-mdPane", id: "preview" },
          tocPanel,
          h(
            "div",
            { className: "wsr-mdScroll" },
            textState.loadingMore === true ? h("div", { className: "wsr-banner" }, t("file.loadingMore")) : null,
            h("div", {
              ref: mdBodyRef,
              className: "wsr-markdownBody",
              onClick: handleMarkdownLinkClick,
              dangerouslySetInnerHTML: { __html: mdHtml },
            }),
          ),
        );
      }
    } else if (showHtml === true) {
      body = h("iframe", {
        className: "wsr-htmlFrame",
        id: "preview",
        title: row.name || Api.baseName(row.path),
        sandbox: HTML_IFRAME_SANDBOX,
        srcDoc: textState.text,
      });
    } else if (showJsonl === true) {
      var jsonlRows;
      if (jsonlVirtual === true) {
        var overscan = 8;
        var viewportHeight = jsonlHeight > 0 ? jsonlHeight : 600;
        var firstVisible = Math.max(0, Math.floor(jsonlScrollTop / JSONL_ROW_HEIGHT) - overscan);
        var lastVisible = Math.min(lineCount, firstVisible + Math.ceil(viewportHeight / JSONL_ROW_HEIGHT) + overscan * 2);
        var virtualItems = [];
        for (var rowIndex = firstVisible; rowIndex < lastVisible; rowIndex += 1) {
          virtualItems.push(jsonlRow(rowIndex, physical[rowIndex] || "", true));
        }
        jsonlRows = [
          firstVisible > 0
            ? h("div", {
                key: "spacer-top",
                className: "wsr-jsonlSpacer",
                style: { height: String(firstVisible * JSONL_ROW_HEIGHT) + "px" },
                "aria-hidden": "true",
              })
            : null,
          virtualItems,
          lastVisible < lineCount
            ? h("div", {
                key: "spacer-bottom",
                className: "wsr-jsonlSpacer",
                style: { height: String((lineCount - lastVisible) * JSONL_ROW_HEIGHT) + "px" },
                "aria-hidden": "true",
              })
            : null,
        ];
      } else {
        jsonlRows = physical.map(function (lineText, index) { return jsonlRow(index, lineText, false); });
      }
      body = h(
        "div",
        { className: "wsr-codePane" },
        textState.loadingMore === true
          ? h("div", { className: "wsr-banner" }, t("file.loadingMore"))
          : null,
        h(
          "div",
          jsonlVirtual === true
            ? {
                id: "preview",
                className: "wsr-jsonl",
                ref: jsonlRef,
                "data-virtual": "true",
                "data-line-count": String(lineCount),
                onScroll: function (event) {
                  setJsonlScrollTop(event.currentTarget.scrollTop);
                },
              }
            : { id: "preview", className: "wsr-jsonl", ref: jsonlRef },
          jsonlRows,
        ),
      );
    } else {
      var rows;
      if (codeChunked === true && codeChunks !== null) {
        rows = codeChunks.map(function (chunk) {
          return h(
            "div",
            {
              key: chunk.startLine,
              className: "wsr-codeChunk",
              "data-line-start": chunk.startLine,
              "data-line-end": chunk.endLine,
              style: { "--wsr-chunk-h": String(chunk.estimate) + "px" },
            },
            chunk.lines.map(function (lineText, index) { return codeRow(chunk.startLine + index, lineText); }),
          );
        });
      } else {
        rows = physical.map(function (lineText, index) { return codeRow(index + 1, lineText); });
      }
      body = h(
        "div",
        { className: "wsr-codePane" },
        textState.loadingMore === true
          ? h("div", { className: "wsr-banner" }, t("file.loadingMore"))
          : null,
        h(
          "div",
          {
            id: "preview",
            className: "wsr-code",
            ref: codeRef,
            "data-wrap": wrap ? "true" : "false",
            "data-chunked": codeChunked === true ? "true" : undefined,
            style: { "--wsr-line-digits": String(Math.max(1, String(Math.max(1, lineCount)).length)) },
          },
          rows,
        ),
      );
    }

    var findBar = showFindBar === true
      ? h(FindBar, {
          t: t,
          value: findQuery,
          onChange: changeFindQuery,
          error: findPatternError,
          matchCase: findMatchCase,
          onToggleMatchCase: function () {
            if (findQuery !== "") armFindAnchor();
            setFindMatchCase(function (value) { return !value; });
            setFindIndex(0);
          },
          useRegex: findUseRegex,
          onToggleRegex: function () {
            if (findQuery !== "") armFindAnchor();
            setFindUseRegex(function (value) { return !value; });
            setFindIndex(0);
          },
          count: totalMatches,
          index: activeIndex,
          onPrev: function () { stepFind(-1); },
          onNext: function () { stepFind(1); },
          onClose: closeFind,
          focusTick: findFocusTick,
          canReplace: editing === true,
          replaceOpen: replaceOpen,
          onToggleReplace: function () { setReplaceOpen(function (value) { return !value; }); },
          replaceValue: replaceValue,
          onReplaceChange: setReplaceValue,
          onReplaceOne: replaceCurrent,
          onReplaceAll: replaceAll,
          canApplyReplace: canApplyReplace,
        })
      : null;
    var goToLineBar = goToOpen === true
      ? h(GoToLineBar, {
          t: t,
          value: goToValue,
          onChange: function (value) {
            setGoToValue(value);
            if (goToError !== "") setGoToError("");
          },
          lineCount: Math.max(1, activeLineCount),
          error: goToError,
          focusTick: goToFocusTick,
          onSubmit: submitGoToLine,
          onClose: closeGoToLine,
        })
      : null;

    return h(
      "div",
      { className: "wsr-viewer" },
      h(
        "div",
        { className: "wsr-viewerHead" },
        h("span", { id: "fileTitle", className: "wsr-fileTitle", title: row.path }, row.name || Api.baseName(row.path)),
        h("span", { id: "fileMeta", className: "wsr-fileMeta", title: row.path }, metaText),
        h(
          "div",
          { className: "wsr-viewerActions" },
          dirty ? h("span", { className: "wsr-dirtyDot", title: t("file.unsaved"), "aria-label": t("file.unsaved") }, "●") : null,
          canFind === true
            ? h(
                Tooltip,
                { label: t("file.find.toggle") },
                h(
                  Button,
                  {
                    id: "toggleFind",
                    variant: "ghost",
                    size: "sm",
                    "aria-label": t("file.find.toggle"),
                    "data-pressed": showFindBar === true ? "true" : undefined,
                    onClick: function () {
                      if (showFindBar === true) closeFind();
                      else openFind();
                    },
                  },
                  h(Icon, { name: "search", size: 13 }),
                ),
              )
            : null,
          canGoToLine === true
            ? h(
                Tooltip,
                { label: t("file.goToLine.placeholder") },
                h(
                  Button,
                  {
                    id: "toggleGoToLine",
                    variant: "ghost",
                    size: "sm",
                    "aria-label": t("file.goToLine.inputLabel"),
                    "data-pressed": goToOpen === true ? "true" : undefined,
                    onClick: toggleGoToLine,
                  },
                  "#",
                ),
              )
            : null,
          isMarkdown === true && editing !== true && mdFailed !== true
            ? h(
                Button,
                {
                  id: "toggleMarkdown",
                  variant: "ghost",
                  size: "sm",
                  onClick: function () {
                    setMdMode(function (value) { return value === "preview" ? "source" : "preview"; });
                  },
                },
                mdMode === "preview" ? t("file.mdSource") : t("file.mdPreview"),
              )
            : null,
          isMarkdown === true && editing !== true && toc.length > 0
            ? h(
                Tooltip,
                { label: t("file.toc") },
                h(
                  Button,
                  {
                    id: "toggleToc",
                    variant: "ghost",
                    size: "sm",
                    "aria-label": t("file.toc"),
                    "data-pressed": tocOpen === true ? "true" : undefined,
                    onClick: function () { commitPrefs({ mdToc: !tocOpen }); },
                  },
                  h(Icon, { name: "changes", size: 13 }),
                ),
              )
            : null,
          isHtml === true && editing !== true
            ? h(
                Button,
                {
                  id: "toggleHtml",
                  variant: "ghost",
                  size: "sm",
                  onClick: function () {
                    setHtmlMode(function (value) { return value === "preview" ? "source" : "preview"; });
                  },
                },
                htmlMode === "preview" ? t("file.mdSource") : t("file.mdPreview"),
              )
            : null,
          h(
            Tooltip,
            { label: t("file.copy") },
            h(
              Button,
              { variant: "ghost", size: "sm", "aria-label": t("file.copy"), onClick: copyPath },
              h(Icon, { name: "copy", size: 13 }),
            ),
          ),
          h(
            Tooltip,
            { label: t("file.refresh") },
            h(
              Button,
              {
                variant: "ghost",
                size: "sm",
                "aria-label": t("file.refresh"),
                disabled: editing === true,
                onClick: refreshPreview,
              },
              h(Icon, { name: "refresh", size: 13 }),
            ),
          ),
          editing === true
            ? h(
                React.Fragment,
                null,
                autoSaveOn !== true
                  ? h(
                      Button,
                      {
                        variant: "primary",
                        size: "sm",
                        id: "saveFile",
                        disabled: saving === true || dirty !== true,
                        onClick: function () { void saveLocal({ keepEditing: false }); },
                      },
                      h(Icon, { name: "save", size: 13 }),
                      t("file.save"),
                    )
                  : null,
                h(
                  Button,
                  {
                    variant: "ghost",
                    size: "sm",
                    id: "cancelEdit",
                    disabled: saving === true,
                    onClick: cancelEdit,
                  },
                  t("file.cancel"),
                ),
              )
            : h(
                Button,
                {
                  variant: "subtle",
                  size: "sm",
                  id: "editFile",
                  disabled: textState.status !== "ready" || textState.loadingMore === true,
                  onClick: function () { void startEdit(); },
                },
                h(Icon, { name: "edit", size: 13 }),
                t("file.edit"),
              ),
        ),
      ),
      findBar,
      goToLineBar,
      body,
    );
  }

  function FileViewer(props) {
    var row = props.row;
    if (isImagePath(row.path) === true) return h(ImageViewer, props);
    return h(TextFileViewer, props);
  }

  /* ------------------------------------------------------------------ *
   * Changes + Git views                                                   *
   * ------------------------------------------------------------------ */

  function ChangesView(props) {
    var client = props.client;
    var sessionId = props.sessionId;
    var git = props.git;
    var gitRevision = props.gitRevision;
    var refreshGit = props.refreshGit;
    var t = props.t;
    var setStatus = props.setStatus;
    var embedded = props.embedded === true;
    var focusPath = typeof props.focusPath === "string" ? props.focusPath : "";
    var focusSeq = typeof props.focusSeq === "number" ? props.focusSeq : 0;

    var status = git.status;
    var entries = status && Array.isArray(status.entries) ? status.entries : [];
    var isSvn = status !== null && status !== undefined && (status.isSvn === true || status.vcs === "svn");
    var selectedPair = useState(null);
    var selectedPath = selectedPair[0];
    var setSelectedPath = selectedPair[1];
    var diffPair = useState({ loading: false, text: "", staged: "", error: "" });
    var diff = diffPair[0];
    var setDiff = diffPair[1];
    var busyPair = useState(false);
    var busy = busyPair[0];
    var setBusy = busyPair[1];
    var messagePair = useState("");
    var message = messagePair[0];
    var setMessage = messagePair[1];
    var noticePair = useState(null);
    var notice = noticePair[0];
    var setNotice = noticePair[1];
    var confirmPair = useState(null);
    var confirm = confirmPair[0];
    var setConfirm = confirmPair[1];

    useEffect(function () {
      if (selectedPath !== null && entries.some(function (entry) { return entry.path === selectedPath; })) return;
      if (entries.length > 0) setSelectedPath(entries[0].path);
      else setSelectedPath(null);
    }, [status, entries.length, selectedPath]);

    useEffect(function () {
      if (focusPath === "" || focusSeq <= 0) return;
      if (entries.some(function (entry) { return entry.path === focusPath; })) {
        setSelectedPath(focusPath);
      }
    }, [focusPath, focusSeq, entries.length]);

    useEffect(function () {
      if (selectedPath === null || typeof sessionId !== "string" || sessionId === "") {
        setDiff({ loading: false, text: "", staged: "", error: "" });
        return undefined;
      }
      var alive = true;
      setDiff({ loading: true, text: "", staged: "", error: "" });
      client.git("diff", { sessionId: sessionId, path: selectedPath, vcs: isSvn ? "svn" : "git" })
        .then(function (result) {
          if (!alive) return;
          setDiff({
            loading: false,
            text: typeof result.unstaged === "string" ? result.unstaged : "",
            staged: typeof result.staged === "string" ? result.staged : "",
            error: "",
          });
        })
        .catch(function (error) {
          if (!alive) return;
          setDiff({ loading: false, text: "", staged: "", error: Api.errorMessage(error) });
        });
      return function () { alive = false; };
    }, [client, sessionId, selectedPath, isSvn, gitRevision]);

    function isStaged(entry) {
      var xy = typeof entry.xy === "string" ? entry.xy : "";
      return xy[0] !== " " && xy[0] !== "?" && xy[0] !== "!" && xy[0] !== "";
    }

    function runWrite(method, payload) {
      if (busy === true) return;
      setBusy(true);
      setNotice(null);
      client.git(method, Object.assign({ sessionId: sessionId }, payload || {}))
        .then(function () {
          setNotice({ kind: "done", text: t("git.done") });
          refreshGit();
        })
        .catch(function (error) {
          setNotice({ kind: "error", text: tf(t, "git.actionFailed", { message: Api.errorMessage(error) }) });
        })
        .finally(function () { setBusy(false); });
    }

    function commitNow() {
      var text = message.trim();
      if (text === "") {
        setNotice({ kind: "error", text: t("git.commitMessageRequired") });
        return;
      }
      setBusy(true);
      setNotice(null);
      client.git("commit", { sessionId: sessionId, message: text })
        .then(function () {
          setMessage("");
          setNotice({ kind: "done", text: t("git.done") });
          refreshGit();
        })
        .catch(function (error) {
          setNotice({ kind: "error", text: tf(t, "git.actionFailed", { message: Api.errorMessage(error) }) });
        })
        .finally(function () {
          setBusy(false);
          setConfirm(null);
        });
    }

    var staged = entries.filter(isStaged);
    var unstaged = entries.filter(function (entry) { return !isStaged(entry); });

    function changeRow(entry) {
      var stagedEntry = isStaged(entry);
      return h(
        "div",
        {
          key: entry.path,
          className: "wsr-changeRow" + (selectedPath === entry.path ? " active" : ""),
          "data-path": entry.path,
          title: entry.path,
          onClick: function () { setSelectedPath(entry.path); },
        },
        h("span", { className: "wsr-gitBadge", title: entry.xy }, String(entry.xy || "").trim() || "?"),
        h("span", { className: "wsr-changePath" }, entry.path),
        isSvn
          ? null
          : h(
              "span",
              { className: "wsr-changeActions" },
              h(
                Tooltip,
                { label: stagedEntry ? t("git.unstage") : t("git.stage") },
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-rowAction",
                    "aria-label": stagedEntry ? t("git.unstage") : t("git.stage"),
                    onClick: function (event) {
                      event.stopPropagation();
                      runWrite(stagedEntry ? "unstage" : "stage", { path: entry.path });
                    },
                  },
                  h(Icon, { name: stagedEntry ? "chevronDown" : "plus", size: 12 }),
                ),
              ),
              h(
                Tooltip,
                { label: t("git.discard") },
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-rowAction",
                    "aria-label": t("git.discard"),
                    onClick: function (event) {
                      event.stopPropagation();
                      setConfirm({ kind: "discard", path: entry.path });
                    },
                  },
                  h(Icon, { name: "trash", size: 12 }),
                ),
              ),
            ),
      );
    }

    var list;
    if (git.loading === true && status === null) {
      list = h("div", { className: "wsr-empty" }, t("git.loading"));
    } else if (status === null) {
      list = h("div", { className: "wsr-empty" }, git.error || t("changes.notRepo"));
    } else if (isSvn === false && status.isRepo === false) {
      list = h("div", { className: "wsr-empty" }, t("changes.notRepo"));
    } else if (entries.length === 0) {
      list = h("div", { className: "wsr-empty" }, t("changes.empty"));
    } else {
      list = h(
        "div",
        { className: "wsr-changeList" },
        isSvn
          ? h("div", { className: "wsr-changeGroup" }, t("changes.svn"))
          : staged.length > 0
            ? h("div", { className: "wsr-changeGroup" }, t("changes.staged"))
            : null,
        isSvn ? entries.map(changeRow) : staged.map(changeRow),
        isSvn === false && unstaged.length > 0 ? h("div", { className: "wsr-changeGroup" }, t("changes.unstaged")) : null,
        isSvn ? null : unstaged.map(changeRow),
      );
    }

    var diffText = [diff.staged, diff.text].filter(function (part) { return part !== ""; }).join("\n");
    var preview = selectedPath === null
      ? h("div", { className: "wsr-empty" }, t("changes.diffTitle"))
      : h(
          "div",
          { className: "wsr-diff" },
          h("div", { className: "wsr-diffTitle" }, selectedPath),
          diff.loading
            ? h("div", { className: "wsr-empty" }, t("file.reading"))
            : diff.error
              ? h("div", { className: "wsr-empty" }, diff.error)
              : h("pre", { className: "wsr-diffText" }, diffText || t("changes.noDiff")),
        );

    var branch = status && status.branch ? status.branch : "—";
    var ahead = status && typeof status.ahead === "number" ? status.ahead : 0;
    var behind = status && typeof status.behind === "number" ? status.behind : 0;

    return h(
      "div",
      { className: "wsr-changes" + (embedded === true ? " wsr-changesEmbedded" : "") },
      h(
        "div",
        { className: "wsr-branchBar" },
        h("span", { className: "wsr-branchName", title: branch }, branch),
        isSvn ? h("span", { className: "wsr-vcsBadge" }, "SVN") : null,
        !isSvn && status && status.isRepo === true ? h("span", { className: "wsr-branchMeta" }, "↑" + String(ahead) + " ↓" + String(behind)) : null,
        h("span", { className: "wsr-flexSpacer" }),
        h(
          Tooltip,
          { label: t("git.refresh") },
          h(
            Button,
            { variant: "ghost", size: "sm", "aria-label": t("git.refresh"), disabled: git.loading === true, onClick: refreshGit },
            h(Icon, { name: "refresh", size: 13 }),
          ),
        ),
      ),
      notice !== null
        ? h("div", { className: "wsr-banner" + (notice.kind === "error" ? " wsr-bannerError" : "") }, notice.text)
        : null,
      h(
        "div",
        { className: "wsr-changesBody" },
        h("div", { className: "wsr-changePane" }, list),
        preview,
      ),
      isSvn === false && status && status.isRepo === true
        ? h(
            "div",
            { className: "wsr-commitBar" },
            h("input", {
              className: "wsr-input",
              type: "text",
              value: message,
              placeholder: t("git.commitPlaceholder"),
              "aria-label": t("git.commitPlaceholder"),
              onChange: function (event) { setMessage(event.target.value); },
              onKeyDown: function (event) {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (message.trim() !== "") setConfirm({ kind: "commit" });
                }
              },
            }),
            h(
              Button,
              {
                variant: "primary",
                size: "sm",
                disabled: busy === true || message.trim() === "",
                onClick: function () { setConfirm({ kind: "commit" }); },
              },
              t("git.commit"),
            ),
          )
        : null,
      confirm !== null
        ? h(Dialog, {
            t: t,
            tone: confirm.kind === "discard" ? "danger" : "",
            title: confirm.kind === "discard" ? t("git.discard") : t("git.commit"),
            message: confirm.kind === "discard"
              ? tf(t, "git.confirmDiscard", { name: confirm.path })
              : t("git.confirmCommit"),
            busy: busy,
            onCancel: function () { if (busy !== true) setConfirm(null); },
            actions: [
              { label: t("dialog.cancel"), onClick: function () { if (busy !== true) setConfirm(null); } },
              {
                tone: confirm.kind === "discard" ? "danger" : "primary",
                label: confirm.kind === "discard" ? t("git.discard") : t("git.commit"),
                onClick: function () {
                  if (confirm.kind === "discard") {
                    var path = confirm.path;
                    setConfirm(null);
                    runWrite("discard", { path: path });
                  } else {
                    commitNow();
                  }
                },
              },
            ],
          })
        : null,
    );
  }

  function GitView(props) {
    var client = props.client;
    var sessionId = props.sessionId;
    var git = props.git;
    var gitRevision = props.gitRevision;
    var refreshGit = props.refreshGit;
    var t = props.t;
    var setStatus = props.setStatus;

    var viewPair = useState("changes");
    var view = viewPair[0];
    var setView = viewPair[1];
    var status = git.status;
    var isSvn = status !== null && status !== undefined && (status.isSvn === true || status.vcs === "svn");
    var effectiveView = isSvn ? "changes" : view;

    var logPair = useState({ loading: false, loadingMore: false, entries: [], error: "", hasMore: false });
    var log = logPair[0];
    var setLog = logPair[1];
    var logSeqRef = useRef(0);
    var graphPair = useState({ loading: false, loadingMore: false, text: "", error: "", hasMore: false, offset: 0, total: 0 });
    var graph = graphPair[0];
    var setGraph = graphPair[1];
    var graphSeqRef = useRef(0);
    var detailPair = useState({ loading: false, text: "", error: "", hash: undefined });
    var detail = detailPair[0];
    var setDetail = detailPair[1];

    function loadLogPage(offset, append) {
      if (typeof sessionId !== "string" || sessionId === "") return;
      var seq = ++logSeqRef.current;
      if (append === true) {
        setLog(function (prev) { return Object.assign({}, prev, { loadingMore: true, error: "" }); });
      } else {
        setLog({ loading: true, loadingMore: false, entries: [], error: "", hasMore: false });
      }
      client.git("log", { sessionId: sessionId, offset: offset, limit: 50 })
        .then(function (result) {
          if (logSeqRef.current !== seq) return;
          var page = Array.isArray(result.entries) ? result.entries : [];
          var hasMore = result.hasMore === true;
          setLog(function (prev) {
            if (append !== true) {
              return { loading: false, loadingMore: false, entries: page, error: "", hasMore: hasMore };
            }
            var seen = new Set(prev.entries.map(function (entry) { return entry.hashFull; }));
            var added = page.filter(function (entry) { return !seen.has(entry.hashFull); });
            return { loading: false, loadingMore: false, entries: prev.entries.concat(added), error: "", hasMore: hasMore };
          });
        })
        .catch(function (error) {
          if (logSeqRef.current !== seq) return;
          setLog(function (prev) {
            if (append === true) return Object.assign({}, prev, { loadingMore: false, error: Api.errorMessage(error) });
            return { loading: false, loadingMore: false, entries: [], error: Api.errorMessage(error), hasMore: false };
          });
        });
    }

    function loadGraphPage(offset, append) {
      if (typeof sessionId !== "string" || sessionId === "") return;
      var seq = ++graphSeqRef.current;
      if (append === true) {
        setGraph(function (prev) { return Object.assign({}, prev, { loadingMore: true, error: "" }); });
      } else {
        setGraph({ loading: true, loadingMore: false, text: "", error: "", hasMore: false, offset: 0, total: 0 });
      }
      client.git("graph", { sessionId: sessionId, offset: offset, limit: 60 })
        .then(function (result) {
          if (graphSeqRef.current !== seq) return;
          var chunk = typeof result.text === "string" ? result.text : "";
          var nextOffset = typeof result.nextOffset === "number" ? result.nextOffset : offset + 60;
          var total = typeof result.total === "number" ? result.total : nextOffset;
          var hasMore = result.hasMore === true;
          setGraph(function (prev) {
            if (append !== true) {
              return { loading: false, loadingMore: false, text: chunk, error: "", hasMore: hasMore, offset: nextOffset, total: total };
            }
            var combined = prev.text === "" || chunk === ""
              ? prev.text + chunk
              : prev.text + (prev.text.endsWith("\n") ? "" : "\n") + chunk;
            return { loading: false, loadingMore: false, text: combined, error: "", hasMore: hasMore, offset: nextOffset, total: total };
          });
        })
        .catch(function (error) {
          if (graphSeqRef.current !== seq) return;
          setGraph(function (prev) {
            if (append === true) return Object.assign({}, prev, { loadingMore: false, error: Api.errorMessage(error) });
            return { loading: false, loadingMore: false, text: "", error: Api.errorMessage(error), hasMore: false, offset: 0, total: 0 };
          });
        });
    }

    useEffect(function () {
      if (typeof sessionId !== "string" || sessionId === "" || isSvn === true) return undefined;
      if (effectiveView === "history") loadLogPage(0, false);
      else if (effectiveView === "graph") loadGraphPage(0, false);
      return undefined;
    }, [effectiveView, sessionId, isSvn, gitRevision]);

    function showCommit(hash) {
      if (typeof sessionId !== "string" || sessionId === "") return;
      setDetail({ loading: true, text: "", error: "", hash: hash });
      client.git("show", { sessionId: sessionId, hash: hash })
        .then(function (result) {
          setDetail({ loading: false, text: typeof result.text === "string" ? result.text : "", error: "", hash: hash });
        })
        .catch(function (error) {
          setDetail({ loading: false, text: "", error: Api.errorMessage(error), hash: hash });
        });
    }

    function viewButton(key, label) {
      return h(
        "button",
        {
          type: "button",
          className: "wsr-gitTab",
          "data-active": effectiveView === key ? "true" : undefined,
          onClick: function () { setView(key); },
        },
        label,
      );
    }

    var body;
    if (effectiveView === "changes") {
      body = h(ChangesView, {
        client: client,
        sessionId: sessionId,
        git: git,
        gitRevision: gitRevision,
        refreshGit: refreshGit,
        t: t,
        setStatus: setStatus,
        embedded: true,
      });
    } else if (effectiveView === "history") {
      body = h(
        "div",
        { className: "wsr-gitPane" },
        h("div", { className: "wsr-gitPaneTitle" }, t("git.historyTitle")),
        log.loading
          ? h("div", { className: "wsr-empty" }, t("file.reading"))
          : log.error && log.entries.length === 0
            ? h("div", { className: "wsr-empty" }, log.error)
            : h(
                "div",
                { className: "wsr-logList" },
                log.entries.map(function (entry) {
                  return h(
                    "div",
                    { key: entry.hashFull, className: "wsr-logRow", title: entry.subject, onClick: function () { showCommit(entry.hashFull); } },
                    h("span", { className: "wsr-logHash" }, entry.hash),
                    h("span", { className: "wsr-logSubject" }, entry.subject),
                    h("span", { className: "wsr-logMeta" }, String(entry.author || "") + " · " + String(entry.date || "")),
                  );
                }),
                h(
                  "div",
                  { className: "wsr-loadFooter" },
                  log.error ? h("div", { className: "wsr-banner wsr-bannerError" }, log.error) : null,
                  log.hasMore
                    ? h(
                        Button,
                        { variant: "subtle", size: "sm", disabled: log.loadingMore, onClick: function () { loadLogPage(log.entries.length, true); } },
                        log.loadingMore ? t("git.loadingMore") : t("git.loadMore"),
                      )
                    : log.entries.length > 0
                      ? h("div", { className: "wsr-loadEnd" }, tf(t, "git.loadedAll", { count: String(log.entries.length) }))
                      : null,
                ),
              ),
        detail.hash !== undefined
          ? h(
              "div",
              { className: "wsr-logDetail" },
              h("div", { className: "wsr-diffTitle" }, t("git.showTitle") + " " + String(detail.hash).slice(0, 8)),
              detail.loading
                ? h("div", { className: "wsr-empty" }, t("file.reading"))
                : h("pre", { className: "wsr-diffText" }, detail.text || detail.error || ""),
            )
          : null,
      );
    } else {
      body = h(
        "div",
        { className: "wsr-gitPane" },
        h("div", { className: "wsr-gitPaneTitle" }, t("git.graphTitle")),
        graph.loading
          ? h("div", { className: "wsr-empty" }, t("file.reading"))
          : graph.error && graph.text === ""
            ? h("div", { className: "wsr-empty" }, graph.error)
            : h(
                React.Fragment,
                null,
                h("pre", { className: "wsr-diffText" }, graph.text || ""),
                h(
                  "div",
                  { className: "wsr-loadFooter" },
                  graph.error ? h("div", { className: "wsr-banner wsr-bannerError" }, graph.error) : null,
                  graph.hasMore
                    ? h(
                        Button,
                        { variant: "subtle", size: "sm", disabled: graph.loadingMore, onClick: function () { loadGraphPage(graph.offset, true); } },
                        graph.loadingMore ? t("git.loadingMore") : t("git.loadMore"),
                      )
                    : graph.total > 0
                      ? h("div", { className: "wsr-loadEnd" }, tf(t, "git.loadedAll", { count: String(graph.total) }))
                      : null,
                ),
              ),
      );
    }

    return h(
      "div",
      { className: "wsr-git" },
      h(
        "div",
        { className: "wsr-gitTabs" },
        viewButton("changes", t("git.viewChanges")),
        isSvn ? null : viewButton("history", t("git.viewHistory")),
        isSvn ? null : viewButton("graph", t("git.viewGraph")),
      ),
      body,
    );
  }

  /* ------------------------------------------------------------------ *
   * Search results                                                        *
   * ------------------------------------------------------------------ */

  function SearchResults(props) {
    var search = props.search;
    var t = props.t;
    var onFileDragStart = props.onFileDragStart;
    var onFileDragEnd = props.onFileDragEnd;
    var expandedPair = useState({});
    var expanded = expandedPair[0];
    var setExpanded = expandedPair[1];
    var collapsedPair = useState({});
    var collapsed = collapsedPair[0];
    var setCollapsed = collapsedPair[1];
    var replaceOpenPair = useState(false);
    var replaceOpen = replaceOpenPair[0];
    var setReplaceOpen = replaceOpenPair[1];
    var selectedPair = useState([]);
    var selected = selectedPair[0];
    var setSelected = selectedPair[1];
    var anchorRef = useRef(null);
    var menuPair = useState(null);
    var menu = menuPair[0];
    var setMenu = menuPair[1];
    var visibleCountPair = useState(SEARCH_BATCH);
    var visibleCount = visibleCountPair[0];
    var setVisibleCount = visibleCountPair[1];
    var selectedSet = {};
    for (var selectedIndex = 0; selectedIndex < selected.length; selectedIndex += 1) {
      selectedSet[selected[selectedIndex]] = true;
    }

    var matches = Array.isArray(search.matches) ? search.matches : [];
    var groups = Array.isArray(search.groups) ? search.groups : [];

    // Build only the rows that are actually mounted and count the rest in the
    // same pass. A big content search can hold hundreds of thousands of hits;
    // flattening every hit into row descriptors on each stream flush was both
    // O(total hits) allocation churn and an unbounded DOM mount that froze
    // the whole workbench while the user was editing or clicking.
    var visibleLimit = Math.max(SEARCH_BATCH, visibleCount);
    var rowList = [];
    var totalRows = 0;
    if (search.state !== "error") {
      if (search.mode === "name") {
        totalRows = matches.length;
        var nameLimit = Math.min(matches.length, visibleLimit);
        for (var matchIndex = 0; matchIndex < nameLimit; matchIndex += 1) {
          rowList.push({ kind: "name", key: "name:" + matches[matchIndex].path, match: matches[matchIndex] });
        }
      } else {
        for (var groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
          var group = groups[groupIndex];
          totalRows += 1;
          if (rowList.length < visibleLimit) {
            rowList.push({ kind: "group", key: "group:" + group.path, group: group });
          }
          if (collapsed[group.path] === true) continue;
          var items = Array.isArray(group.items) ? group.items : [];
          var showAll = expanded[group.path] === true;
          var shownCount = showAll ? items.length : Math.min(items.length, CONTENT_HUNKS_PER_FILE);
          totalRows += shownCount;
          for (var itemIndex = 0; itemIndex < shownCount && rowList.length < visibleLimit; itemIndex += 1) {
            rowList.push({
              kind: "hit",
              key: "hit:" + group.path + ":" + String(itemIndex),
              group: group,
              item: items[itemIndex],
              line: typeof items[itemIndex].line === "number" && items[itemIndex].line > 0 ? items[itemIndex].line : 1,
            });
          }
          if (items.length > CONTENT_HUNKS_PER_FILE) {
            totalRows += 1;
            if (rowList.length < visibleLimit) {
              rowList.push({
                kind: "more",
                key: "more:" + group.path,
                group: group,
                hiddenCount: items.length - shownCount,
                showAll: showAll,
              });
            }
          }
        }
      }
    }
    // Selectable paths are one per file/group (hits belong to their group), so
    // this is linear instead of the old per-row indexOf scan (quadratic in the
    // number of result files).
    var selectablePaths = [];
    var selectableSeen = new Set();
    function addSelectablePath(path) {
      if (typeof path !== "string" || path === "" || selectableSeen.has(path)) return;
      selectableSeen.add(path);
      selectablePaths.push(path);
    }
    if (search.state !== "error") {
      if (search.mode === "name") {
        for (var pathIndex = 0; pathIndex < matches.length; pathIndex += 1) addSelectablePath(matches[pathIndex].path);
      } else {
        for (var groupPathIndex = 0; groupPathIndex < groups.length; groupPathIndex += 1) addSelectablePath(groups[groupPathIndex].path);
      }
    }
    var visibleRows = rowList;

    useEffect(function () {
      setVisibleCount(SEARCH_BATCH);
      setSelected([]);
      anchorRef.current = null;
      setMenu(null);
    }, [search.query, search.mode]);

    useEffect(function () {
      if (visibleCount >= totalRows) return undefined;
      // Auto-mount in small batches only up to a bounded ceiling; larger
      // results stay in memory and are revealed by the explicit "show more"
      // control, keeping DOM size and per-flush render cost constant.
      if (visibleCount >= SEARCH_AUTO_ROWS) return undefined;
      var timer = window.setTimeout(function () {
        setVisibleCount(function (count) { return Math.min(Math.max(SEARCH_BATCH, count) + SEARCH_BATCH, totalRows); });
      }, 0);
      return function () { window.clearTimeout(timer); };
    }, [visibleCount, totalRows]);

    function toggleSelected(path) {
      setSelected(function (prev) {
        var list = Array.isArray(prev) ? prev.slice() : [];
        var at = list.indexOf(path);
        if (at === -1) list.push(path);
        else list.splice(at, 1);
        return list;
      });
    }

    function selectRange(path) {
      var list = selectablePaths.slice();
      var anchor = anchorRef.current;
      var to = list.indexOf(path);
      if (to === -1) return;
      var from = anchor === null ? -1 : list.indexOf(anchor);
      if (from === -1) {
        anchorRef.current = path;
        setSelected([path]);
        return;
      }
      var low = Math.min(from, to);
      var high = Math.max(from, to);
      setSelected(list.slice(low, high + 1));
    }

    function status(text, ok) {
      if (typeof props.onStatus === "function") props.onStatus({ text: text, tone: ok === true ? "" : "error" });
    }

    function copyValue(value) {
      void copiedText(value).then(function (ok) {
        status(ok ? t("file.copied") : t("file.copyFailed"), ok);
      });
    }

    function openMenuFor(event, info) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (info.path !== "" && selectedSet[info.path] !== true) {
        anchorRef.current = info.path;
        setSelected([info.path]);
      }
      setMenu({
        x: event && typeof event.clientX === "number" && event.clientX > 0 ? event.clientX : 80,
        y: event && typeof event.clientY === "number" && event.clientY > 0 ? event.clientY : 80,
        path: info.path,
        line: typeof info.line === "number" && info.line > 0 ? info.line : 1,
        isDir: info.isDir === true,
      });
    }

    function onMenuSelect(id) {
      var active = menu;
      setMenu(null);
      if (active === null) return;
      if (id === "clear-selection") {
        setSelected([]);
        return;
      }
      if (id === "batch-copy-path") {
        copyValue(selected.join("\n"));
        return;
      }
      if (id === "batch-copy-name") {
        copyValue(selected.map(function (path) { return Api.baseName(path); }).join("\n"));
        return;
      }
      if (id === "open") {
        if (active.isDir === true) props.onRevealDir(active.path);
        else props.onOpenFile(active.path, active.line, false);
        return;
      }
      if (id === "open-new") {
        props.onOpenFile(active.path, active.line, true);
        return;
      }
      if (id === "copy-path") {
        copyValue(active.path);
        return;
      }
      if (id === "copy-name") {
        copyValue(Api.baseName(active.path));
      }
    }

    function menuItemsFor(active) {
      if (active === null) return [];
      var batch = selected.length >= 2 && selectedSet[active.path] === true;
      if (batch) {
        return [
          { id: "batch-copy-path", label: tf(t, "search.copyPathMany", { count: String(selected.length) }) },
          { id: "batch-copy-name", label: tf(t, "search.copyNameMany", { count: String(selected.length) }) },
          { id: "batch-sep", separator: true },
          { id: "clear-selection", label: t("search.clearSelection") },
        ];
      }
      var items = [];
      if (active.isDir === true) {
        items.push({ id: "open", label: t("search.openDir") });
      } else {
        items.push({ id: "open", label: t("search.open") });
        items.push({ id: "open-new", label: t("search.openNewTab") });
      }
      items.push({ id: "sep", separator: true });
      items.push({ id: "copy-path", label: t("search.copyPath") });
      items.push({ id: "copy-name", label: t("search.copyName") });
      return items;
    }

    function replaceReasonText(reason) {
      if (reason === "dirty") return t("search.skip.dirty");
      if (reason === "binary") return t("search.skip.binary");
      if (reason === "unmatched") return t("search.skip.unmatched");
      if (reason === "" || reason === null || reason === undefined) return t("search.skip.unknown");
      return String(reason);
    }

    if (search.state === "idle") {
      return menu !== null
        ? h(ContextMenu, {
            open: true,
            x: menu.x,
            y: menu.y,
            items: menuItemsFor(menu),
            onClose: function () { setMenu(null); },
            onSelect: onMenuSelect,
          })
        : null;
    }

    var summary;
    if (search.state === "loading" || search.running === true) {
      summary = t("search.working");
    } else if (search.state === "error") {
      summary = tf(t, "search.error", { message: search.error || "" });
    } else if (search.mode === "content") {
      summary = search.stopped === true
        ? tf(t, "search.stoppedHits", { count: String(search.totalHits || 0) })
        : tf(t, "search.hits", { count: String(search.totalHits || 0) });
    } else {
      summary = search.stopped === true
        ? tf(t, "search.stoppedCount", { count: String(matches.length) })
        : tf(t, "search.count", { count: String(matches.length) });
    }

    var blocks = [];
    if (search.state !== "error" && search.mode !== "name") {
      for (var visibleIndex = 0; visibleIndex < visibleRows.length; visibleIndex += 1) {
        var row = visibleRows[visibleIndex];
        if (row.kind === "group") {
          blocks.push({ kind: "group", path: row.group.path, group: row.group, rows: [] });
        } else if (row.kind === "hit" || row.kind === "more") {
          var lastBlock = blocks.length > 0 ? blocks[blocks.length - 1] : null;
          if (lastBlock !== null && lastBlock.kind === "group" && lastBlock.path === row.group.path) {
            lastBlock.rows.push(row);
          }
        }
      }
    }

    var list = null;
    if (search.state === "error") {
      list = h("div", { className: "wsr-empty" }, summary);
    } else if (search.mode === "name") {
      if (matches.length === 0) {
        list = h(
          "div",
          { className: "wsr-empty" },
          search.running === true ? t("search.working") : search.stopped === true ? t("search.stoppedEmpty") : t("search.empty"),
        );
      } else {
        list = h(
          "div",
          { className: "wsr-searchList" },
          visibleRows.map(function (row) {
            var match = row.match;
            var isDir = match.type === "directory";
            var fileName = Api.baseName(match.path);
            var parent = Api.parentPathOf(match.path);
            return h(
              "button",
              {
                key: row.key,
                type: "button",
                className: "wsr-searchRow",
                title: match.path,
                "data-selected": selectedSet[match.path] === true ? "true" : undefined,
                draggable: isDir === true ? undefined : true,
                onDragStart: isDir === true ? undefined : function (event) {
                  if (typeof onFileDragStart === "function") onFileDragStart(match.path, 1, event);
                },
                onDragEnd: isDir === true ? undefined : function () {
                  if (typeof onFileDragEnd === "function") onFileDragEnd();
                },
                onClick: function (event) {
                  if (event && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    anchorRef.current = match.path;
                    toggleSelected(match.path);
                    return;
                  }
                  if (event && event.shiftKey) {
                    event.preventDefault();
                    selectRange(match.path);
                    return;
                  }
                  anchorRef.current = match.path;
                  if (selected.length > 0) setSelected([]);
                  if (isDir === true) props.onRevealDir(match.path);
                  else props.onOpenFile(match.path, 1, false);
                },
                onContextMenu: function (event) {
                  openMenuFor(event, { path: match.path, isDir: isDir === true, line: 1 });
                },
              },
              h(Icon, { name: isDir ? "folder" : "file", size: 12 }),
              h(
                "span",
                { className: "wsr-searchName" },
                highlightNameText(fileName, search.query, search.matchCase === true, search.useRegex === true),
              ),
              parent !== "" ? h("span", { className: "wsr-searchPath" }, parent) : null,
            );
          }),
        );
      }
    } else if (groups.length === 0) {
      list = h(
        "div",
        { className: "wsr-empty" },
        search.running === true ? t("search.working") : search.stopped === true ? t("search.stoppedEmpty") : t("search.emptyContent"),
      );
    } else {
      list = h(
        "div",
        { className: "wsr-searchList" },
        blocks.map(function (block) {
          var group = block.group;
          var isCollapsed = collapsed[group.path] === true;
          var firstLine = Array.isArray(group.items) && group.items.length > 0 && typeof group.items[0].line === "number" && group.items[0].line > 0
            ? group.items[0].line
            : 1;
          return h(
            "div",
            { key: "group:" + group.path, className: "wsr-hitGroup" },
            h(
              "button",
              {
                type: "button",
                className: "wsr-hitGroupHead",
                title: group.path,
                "aria-expanded": isCollapsed === true ? "false" : "true",
                "data-selected": selectedSet[group.path] === true ? "true" : undefined,
                draggable: true,
                onDragStart: function (event) {
                  if (typeof onFileDragStart === "function") onFileDragStart(group.path, firstLine, event);
                },
                onDragEnd: function () {
                  if (typeof onFileDragEnd === "function") onFileDragEnd();
                },
                onClick: function (event) {
                  if (event && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    anchorRef.current = group.path;
                    toggleSelected(group.path);
                    return;
                  }
                  if (event && event.shiftKey) {
                    event.preventDefault();
                    selectRange(group.path);
                    return;
                  }
                  anchorRef.current = group.path;
                  if (selected.length > 0) setSelected([]);
                  setCollapsed(function (prev) {
                    var next = Object.assign({}, prev);
                    if (next[group.path] === true) delete next[group.path];
                    else next[group.path] = true;
                    return next;
                  });
                },
                onContextMenu: function (event) {
                  openMenuFor(event, { path: group.path, isDir: false, line: firstLine });
                },
              },
              h(Icon, { name: isCollapsed === true ? "chevronRight" : "chevronDown", size: 11 }),
              h("span", { className: "wsr-hitGroupPath" }, Api.baseName(group.path)),
              h("span", { className: "wsr-hitGroupDir" }, Api.parentPathOf(group.path)),
              h("span", { className: "wsr-hitCount" }, String(group.hits)),
            ),
            block.rows.map(function (row) {
              if (row.kind === "more") {
                return h(
                  "button",
                  {
                    key: row.key,
                    type: "button",
                    className: "wsr-hitMore",
                    onClick: function () {
                      setExpanded(function (prev) {
                        var next = Object.assign({}, prev);
                        if (next[group.path] === true) delete next[group.path];
                        else next[group.path] = true;
                        return next;
                      });
                    },
                  },
                  row.showAll === true && row.hiddenCount === 0
                    ? t("search.fewerHits")
                    : tf(t, "search.moreHits", { count: String(Math.max(0, row.hiddenCount)) }),
                );
              }
              var item = row.item;
              return h(
                "button",
                {
                  key: row.key,
                  type: "button",
                  className: "wsr-hitRow",
                  title: tf(t, "search.hitAt", { line: String(item.line) }),
                  "data-selected": selectedSet[group.path] === true ? "true" : undefined,
                  draggable: true,
                  onDragStart: function (event) {
                    if (typeof onFileDragStart === "function") onFileDragStart(group.path, row.line, event);
                  },
                  onDragEnd: function () {
                    if (typeof onFileDragEnd === "function") onFileDragEnd();
                  },
                  onClick: function (event) {
                    if (event && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      anchorRef.current = group.path;
                      toggleSelected(group.path);
                      return;
                    }
                    if (event && event.shiftKey) {
                      event.preventDefault();
                      selectRange(group.path);
                      return;
                    }
                    anchorRef.current = group.path;
                    if (selected.length > 0) setSelected([]);
                    props.onOpenFile(group.path, row.line, false);
                  },
                  onContextMenu: function (event) {
                    openMenuFor(event, { path: group.path, isDir: false, line: row.line });
                  },
                },
                h("span", { className: "wsr-hitLine" }, String(item.line)),
                h("span", { className: "wsr-hitText" }, highlightSegments(item.text || "", item.ranges || [])),
              );
            }),
          );
        }),
      );
    }

    var replaceRow = null;
    if (search.mode === "content") {
      replaceRow = h(
        React.Fragment,
        null,
        h(
          "div",
          { className: "wsr-replaceRow" },
          h(
            Button,
            {
              variant: "ghost",
              size: "sm",
              "aria-label": t("search.replaceToggle"),
              title: t("search.replaceToggle"),
              "data-pressed": replaceOpen === true ? "true" : undefined,
              onClick: function () { setReplaceOpen(function (value) { return !value; }); },
            },
            h(Icon, { name: "edit", size: 12 }),
            t("search.replaceToggle"),
          ),
          replaceOpen
            ? h(
                React.Fragment,
                null,
                h("input", {
                  className: "wsr-input wsr-replaceInput",
                  type: "text",
                  value: props.replaceValue,
                  placeholder: t("search.replacePlaceholder"),
                  "aria-label": t("search.replacePlaceholder"),
                  onChange: function (event) { props.onReplaceValueChange(event.target.value); },
                  onKeyDown: function (event) {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (props.replaceBusy !== true && (search.groups || []).length > 0) props.onAskReplace();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setReplaceOpen(false);
                    }
                  },
                }),
                h(
                  Button,
                  {
                    variant: "danger",
                    size: "sm",
                    disabled: props.replaceBusy === true || (search.groups || []).length === 0,
                    onClick: props.onAskReplace,
                  },
                  t("search.replaceAll"),
                ),
              )
            : null,
        ),
        props.replaceBusy === true && props.replaceProgress !== ""
          ? h("div", { className: "wsr-banner" }, props.replaceProgress)
          : null,
        props.replaceReport !== null
          ? h(
              "div",
              { className: "wsr-replaceReport" },
              h(
                "div",
                { className: "wsr-replaceReportHead" },
                h(
                  "span",
                  { className: "wsr-replaceReportTitle" },
                  tf(t, "search.replaceReport", {
                    files: String(props.replaceReport.files),
                    count: String(props.replaceReport.count),
                    skipped: String(props.replaceReport.skipped),
                    failed: String(props.replaceReport.failed),
                  }),
                ),
                h(
                  Button,
                  { variant: "ghost", size: "sm", "aria-label": t("search.replaceClose"), onClick: props.onDismissReport },
                  h(Icon, { name: "close", size: 12 }),
                ),
              ),
              props.replaceReport.skips && props.replaceReport.skips.length > 0
                ? h(
                    "div",
                    { className: "wsr-replaceReportList" },
                    h("div", { className: "wsr-replaceReportReason" }, t("search.replaceSkipped")),
                    props.replaceReport.skips.map(function (item, index) {
                      return h(
                        "div",
                        { key: "skip-" + String(index), className: "wsr-replaceReportRow" },
                        h("span", { className: "wsr-replaceReportPath", title: item.path }, item.path),
                        h("span", { className: "wsr-replaceReportReason" }, replaceReasonText(item.reason)),
                      );
                    }),
                  )
                : null,
              props.replaceReport.errors && props.replaceReport.errors.length > 0
                ? h(
                    "div",
                    { className: "wsr-replaceReportList" },
                    h("div", { className: "wsr-replaceReportReason" }, t("search.replaceFailed")),
                    props.replaceReport.errors.map(function (item, index) {
                      return h(
                        "div",
                        { key: "error-" + String(index), className: "wsr-replaceReportRow" },
                        h("span", { className: "wsr-replaceReportPath", title: item.path }, item.path || "—"),
                        h("span", { className: "wsr-replaceReportReason", title: item.message }, item.message || ""),
                      );
                    }),
                  )
                : null,
            )
          : null,
      );
    }

    var progressRow = null;
    if (search.state !== "error" && (search.running === true || visibleRows.length < totalRows)) {
      var moreRemaining = Math.max(0, totalRows - visibleRows.length);
      var canLoadMore = moreRemaining > 0 && visibleCount >= SEARCH_AUTO_ROWS;
      progressRow = h(
        "div",
        { className: "wsr-searchProgress", role: "status" },
        h(
          "span",
          { className: "wsr-searchProgressText" },
          search.running === true
            ? tf(t, "search.streaming", {
                count: String(search.mode === "content" ? search.totalHits || 0 : matches.length),
              })
            : tf(t, "search.progress", { shown: String(visibleRows.length), total: String(totalRows) }),
        ),
        canLoadMore
          ? h(
              Button,
              {
                variant: "ghost",
                size: "sm",
                className: "wsr-searchLoadMore",
                onClick: function () {
                  setVisibleCount(function (count) { return Math.min(Math.max(SEARCH_BATCH, count) + SEARCH_BATCH, totalRows); });
                },
              },
              tf(t, "search.loadMore", { count: String(Math.min(SEARCH_BATCH, moreRemaining)) }),
            )
          : null,
      );
    }

    var menuNode = menu !== null
      ? h(ContextMenu, {
          open: true,
          x: menu.x,
          y: menu.y,
          items: menuItemsFor(menu),
          onClose: function () { setMenu(null); },
          onSelect: onMenuSelect,
        })
      : null;

    return h(
      React.Fragment,
      null,
      h(
        "div",
        {
          className: "wsr-searchPanel",
          tabIndex: -1,
          onKeyDown: function (event) {
            var target = event.target;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
            if ((event.ctrlKey || event.metaKey) && String(event.key || "").toLowerCase() === "a") {
              if (selectablePaths.length === 0) return;
              event.preventDefault();
              setSelected(selectablePaths.slice());
              return;
            }
            if (event.key === "Escape") {
              if (menu !== null) {
                event.preventDefault();
                setMenu(null);
                return;
              }
              if (selected.length > 0) {
                event.preventDefault();
                setSelected([]);
              }
            }
          },
        },
        h(
          "div",
          { className: "wsr-searchSummary" },
          h("span", { className: "wsr-searchSummaryText" + (search.state === "error" ? " wsr-errorText" : "") }, summary),
          search.truncated === true
            ? h("span", { className: "wsr-searchWarn" }, t("search.truncated"))
            : search.partial === true
              ? h("span", { className: "wsr-searchWarn" }, t("search.partial"))
              : null,
          search.running === true
            ? h(
                Button,
                {
                  variant: "subtle",
                  size: "sm",
                  className: "wsr-searchStop",
                  onClick: props.onStop,
                  title: t("search.stop"),
                  "aria-label": t("search.stop"),
                },
                h(Icon, { name: "stop", size: 10 }),
                t("search.stop"),
              )
            : null,
          h(
            Button,
            { variant: "ghost", size: "sm", onClick: props.onClear, "aria-label": t("search.clear") },
            h(Icon, { name: "close", size: 12 }),
            t("search.clear"),
          ),
        ),
        replaceRow,
        list,
        progressRow,
      ),
      menuNode,
    );
  }

  /* ------------------------------------------------------------------ *
   * Tree + search pane                                                    *
   * ------------------------------------------------------------------ */

  function TreePane(props) {
    var client = props.client;
    var sessionId = props.sessionId;
    var workspaceId = props.workspaceId;
    var workspace = props.workspace;
    var prefs = props.prefs;
    var t = props.t;
    var tabs = props.tabs;
    var setTabs = props.setTabs;
    var levels = props.levels;
    var loadDir = props.loadDir;
    var refreshTree = props.refreshTree;
    var refreshing = props.refreshing;
    var onOpenFile = props.onOpenFile;
    var onOpenPath = props.onOpenPath;
    var onFileDragStart = props.onFileDragStart;
    var onFileDragEnd = props.onFileDragEnd;
    var dirtyKeys = props.dirtyKeys;
    var setStatus = props.setStatus;
    var onFilesChanged = props.onFilesChanged;
    var activeFilePath = props.activeFilePath;
    var commitPrefs = props.commitPrefs;
    var search = props.search;
    var setSearch = props.setSearch;
    // Streaming search results live in a TreePane-local state so each flush
    // only re-renders this pane (the content pane element is passed in as a
    // stable prop and bails out). Workbench's `search` state is updated only
    // on run transitions (start / done / stop / error / clear) for persistence.
    var viewSearchPair = useState(function () { return search; });
    var viewSearch = viewSearchPair[0];
    var setViewSearch = viewSearchPair[1];
    var viewSearchRef = useRef(viewSearch);
    viewSearchRef.current = viewSearch;
    var searchRunRef = useRef(null);
    var narrowFiles = props.narrowFiles === true;
    var narrowTreeVisible = narrowFiles === true && props.narrowTreeVisible === true;
    var narrowCanShowFile = props.narrowCanShowFile === true;
    var onNarrowToggle = props.onNarrowToggle;
    var onNarrowShowTree = props.onNarrowShowTree;
    var treeShown = narrowFiles === true ? narrowTreeVisible === true : tabs.treeCollapsed !== true;

    var queryPair = useState(function () { return search !== null && search !== undefined && typeof search.query === "string" ? search.query : ""; });
    var query = queryPair[0];
    var setQuery = queryPair[1];
    var searchSeqRef = useRef(0);
    var searchAbortRef = useRef(null);
    var searchFlushRef = useRef(null);
    var debounceRef = useRef(null);
    var searchInputRef = useRef(null);
    var focusSearchTickPair = useState(0);
    var focusSearchTick = focusSearchTickPair[0];
    var setFocusSearchTick = focusSearchTickPair[1];
    var treeBoxRef = useRef(null);
    var treePaneRef = useRef(null);
    var treeToggleRef = useRef(null);
    var rowNodesRef = useRef(new Map());
    var revealSeqRef = useRef(0);
    var revealTargetPair = useState(null);
    var revealTarget = revealTargetPair[0];
    var setRevealTarget = revealTargetPair[1];
    var revealedPathPair = useState(null);
    var revealedPath = revealedPathPair[0];
    var setRevealedPath = revealedPathPair[1];
    var replaceOpenRef = useRef(false);
    var replaceValuePair = useState("");
    var replaceValue = replaceValuePair[0];
    var setReplaceValue = replaceValuePair[1];
    var replaceBusyPair = useState(false);
    var replaceBusy = replaceBusyPair[0];
    var setReplaceBusy = replaceBusyPair[1];
    var replaceProgressPair = useState("");
    var replaceProgress = replaceProgressPair[0];
    var setReplaceProgress = replaceProgressPair[1];
    var replaceReportPair = useState(null);
    var replaceReport = replaceReportPair[0];
    var setReplaceReport = replaceReportPair[1];
    var replaceConfirmPair = useState(null);
    var replaceConfirm = replaceConfirmPair[0];
    var setReplaceConfirm = replaceConfirmPair[1];
    var replaceAbortRef = useRef(null);
    var replaceProgressAtRef = useRef(0);
    var filtersPair = useState(false);
    var filtersOpen = filtersPair[0];
    var setFiltersOpen = filtersPair[1];
    var presetMenuPair = useState(null);
    var presetMenu = presetMenuPair[0];
    var setPresetMenu = presetMenuPair[1];
    var presetDeletePair = useState(null);
    var presetDelete = presetDeletePair[0];
    var setPresetDelete = presetDeletePair[1];
    var presetPromptPair = useState(null);
    var presetPrompt = presetPromptPair[0];
    var setPresetPrompt = presetPromptPair[1];
    var vcsTools = State.useSource(vcsToolsSource, function (value) { return value; });
    var moreMenuPair = useState(null);
    var moreMenu = moreMenuPair[0];
    var setMoreMenu = moreMenuPair[1];
    var treeMenuPair = useState(null);
    var treeMenu = treeMenuPair[0];
    var setTreeMenu = treeMenuPair[1];
    var treeMenuVcsPair = useState(null);
    var treeMenuVcs = treeMenuVcsPair[0];
    var setTreeMenuVcs = treeMenuVcsPair[1];
    var treeAppsPair = useState(null);
    var treeApps = treeAppsPair[0];
    var setTreeApps = treeAppsPair[1];
    var treeAppsCacheRef = useRef(new Map());
    var menuProbeRef = useRef(0);
    var selectedPathsPair = useState([]);
    var selectedPaths = selectedPathsPair[0];
    var setSelectedPaths = selectedPathsPair[1];
    var anchorPathRef = useRef(null);
    var targetDirPair = useState("");
    var targetDir = targetDirPair[0];
    var setTargetDir = targetDirPair[1];
    var createPromptPair = useState(null);
    var createPrompt = createPromptPair[0];
    var setCreatePrompt = createPromptPair[1];
    var renamePromptPair = useState(null);
    var renamePrompt = renamePromptPair[0];
    var setRenamePrompt = renamePromptPair[1];
    var removeConfirmPair = useState(null);
    var removeConfirm = removeConfirmPair[0];
    var setRemoveConfirm = removeConfirmPair[1];
    var removeBusyPair = useState(false);
    var removeBusy = removeBusyPair[0];
    var setRemoveBusy = removeBusyPair[1];

    var prefsRef = useRef(prefs);
    prefsRef.current = prefs;
    var tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    var levelsRef = useRef(levels);
    levelsRef.current = levels;

    function autoKeyFor(rawQuery, searchPrefs) {
      var value = searchPrefs || {};
      return [
        String(rawQuery === undefined || rawQuery === null ? "" : rawQuery),
        value.mode === "content" ? "content" : "name",
        value.include || "",
        value.exclude || "",
        value.caseSensitive === true ? "1" : "0",
        value.wholeWord === true ? "1" : "0",
        value.regex === true ? "1" : "0",
        value.includeHidden === true ? "1" : "0",
        value.respectGitignore !== false ? "1" : "0",
        value.excludeVcsDirs !== false ? "1" : "0",
        value.excludeNodeModules !== false ? "1" : "0",
        value.excludeBinary !== false ? "1" : "0",
        value.noFollowSymlinks !== false ? "1" : "0",
        value.respectDotIgnore !== false ? "1" : "0",
      ].join("\u0001");
    }

    function clearDebounce() {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    }

    var initialAutoKey = search.state === "done" || search.state === "error"
      ? autoKeyFor(query, prefsRef.current.search)
      : query.trim() === ""
        ? autoKeyFor(query, prefsRef.current.search)
        : "";
    var lastTriggeredKeyRef = useRef(initialAutoKey);
    var autoKey = autoKeyFor(query, prefs.search);

    function abortSearch() {
      var run = searchRunRef.current;
      if (run !== null) {
        searchRunRef.current = null;
        try { run.cancel(); } catch (_ignored) { /* already cancelled */ }
      }
      if (searchAbortRef.current !== null) {
        try { searchAbortRef.current.abort(); } catch (_ignored) { /* already aborted */ }
        searchAbortRef.current = null;
      }
      if (searchFlushRef.current !== null) {
        window.clearTimeout(searchFlushRef.current);
        searchFlushRef.current = null;
      }
    }

    function commitSearch(next) {
      viewSearchRef.current = next;
      setViewSearch(next);
      setSearch(next);
    }

    function stopSearch() {
      var run = searchRunRef.current;
      if (run === null) return;
      run.stop();
    }

    useEffect(function () {
      if (search === viewSearchRef.current) return;
      viewSearchRef.current = search;
      setViewSearch(search);
    }, [search]);

    useEffect(function () {
      void loadVcsTools(client);
    }, [client]);

    useEffect(function () {
      if (treeMenu === null || treeMenu.isDir === true || typeof treeMenu.path !== "string" || treeMenu.path === "") {
        setTreeApps(null);
        return undefined;
      }
      var targetPath = treeMenu.path;
      var cached = treeAppsCacheRef.current.get(targetPath);
      if (cached !== undefined) {
        setTreeApps({ path: targetPath, apps: cached });
        return undefined;
      }
      var alive = true;
      setTreeApps({ path: targetPath, apps: [] });
      var absolute = absolutePathOf(workspace, targetPath);
      void requestShellListApplications(absolute).then(function (result) {
        if (!alive) return;
        var apps = result && result.ok === true && Array.isArray(result.applications) ? result.applications : [];
        treeAppsCacheRef.current.set(targetPath, apps);
        setTreeApps({ path: targetPath, apps: apps });
      });
      return function () { alive = false; };
    }, [treeMenu, workspace]);

    useEffect(function () {
      return function () {
        clearDebounce();
        abortSearch();
        if (replaceAbortRef.current !== null) {
          try { replaceAbortRef.current.abort(); } catch (_ignored) { /* already aborted */ }
          replaceAbortRef.current = null;
        }
      };
    }, []);

    function idleSearch() {
      return {
        version: 1,
        query: "",
        mode: prefsRef.current.search.mode === "content" ? "content" : "name",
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

    function clearSearch() {
      clearDebounce();
      searchSeqRef.current += 1;
      abortSearch();
      lastTriggeredKeyRef.current = autoKeyFor("", prefsRef.current.search);
      setQuery("");
      commitSearch(idleSearch());
    }

    /**
     * Tree folder context menu action: reuse the existing saved search-config
     * mechanism (`prefs.searchPresets`). Add (or reuse) a config whose visible
     * include filter is scoped to the folder (`dir/**`) and switch to it
     * through `applySearchSetup`, so it appears in the bookmark config menu,
     * becomes the active ✓ config, shows the folder glob in the filter panel
     * and reruns any query.
     */
    function searchInDir(rawDir) {
      var dir = typeof State.normalizeSearchScope === "function"
        ? State.normalizeSearchScope(rawDir)
        : String(rawDir || "");
      var dirGlob = typeof State.searchDirGlob === "function" ? State.searchDirGlob(dir) : "";
      if (dir === "" || dirGlob === "") return;
      if (narrowFiles === true) {
        if (narrowTreeVisible !== true && typeof onNarrowShowTree === "function") onNarrowShowTree();
      } else if (tabsRef.current.treeCollapsed === true) {
        setTabs(function (prev) { return State.setTreeCollapsed(prev, false); });
      }
      if (tabsRef.current.fileBarCollapsed === true) {
        setTabs(function (prev) { return State.setFileBarCollapsed(prev, false); });
      }
      function presetHasDirGlob(preset) {
        if (preset === null || preset === undefined || typeof preset.include !== "string") return false;
        return preset.include.split(/\r?\n/).some(function (line) { return line.trim() === dirGlob; });
      }
      var latest = prefsRef.current;
      var presets = Array.isArray(latest.searchPresets) ? latest.searchPresets.slice() : [];
      var existing = presets.find(function (preset) { return presetHasDirGlob(preset); }) || null;
      if (existing === null) {
        var config = State.normalizeSearchPrefs(latest.search);
        // A directory config is a real filter config: its visible include
        // glob is the folder scope (existing include filters cannot be ANDed
        // with an include glob, so they are replaced by the folder scope).
        config.include = dirGlob;
        var baseName = tf(t, "search.dirPresetName", { dir: dir });
        var name = baseName;
        var serial = 2;
        while (presets.some(function (preset) { return preset.name === name; })) {
          name = baseName + " " + String(serial);
          serial += 1;
        }
        existing = Object.assign({ name: name }, config);
        presets = presets.concat([existing]);
        commitPrefs({ searchPresets: presets });
        prefsRef.current = Object.assign({}, latest, { searchPresets: presets });
      }
      applySearchSetup(existing, tf(t, "search.preset.applied", { name: existing.name }));
      setFocusSearchTick(function (value) { return value + 1; });
    }

    async function runSearch(rawQuery, modeOverride, prefsOverride) {
      var trimmed = String(rawQuery || "").trim();
      if (trimmed === "") {
        clearSearch();
        return;
      }
      if (Api.isDirectPathQuery(trimmed) === true) {
        var opened = await onOpenPath(trimmed);
        if (opened === true) clearSearch();
        return;
      }
      // A new search needs the results pane: show the file tree pane when it
      // is hidden (full-path queries returned above). In the narrow layout the
      // tree is a full-height view, so showing it also switches views.
      if (narrowFiles === true) {
        if (narrowTreeVisible !== true && typeof onNarrowShowTree === "function") onNarrowShowTree();
      } else if (tabsRef.current.treeCollapsed === true) {
        setTabs(function (prev) { return State.setTreeCollapsed(prev, false); });
      }
      abortSearch();
      var requestId = ++searchSeqRef.current;
      var prefsNow = prefsOverride || prefsRef.current.search;
      var mode = modeOverride === "content" || modeOverride === "name"
        ? modeOverride
        : prefsNow.mode === "content" ? "content" : "name";
      var controller = new AbortController();
      searchAbortRef.current = controller;
      var base = {
        sessionId: sessionId,
        q: trimmed,
        case: prefsNow.caseSensitive === true ? "1" : "0",
        caseSensitive: prefsNow.caseSensitive === true ? "1" : "0",
        wholeWord: prefsNow.wholeWord === true ? "1" : "0",
        regex: prefsNow.regex === true ? "1" : "0",
        hidden: prefsNow.includeHidden === true ? "1" : "0",
        gitignore: prefsNow.respectGitignore !== false ? "1" : "0",
        include: prefsNow.include || "",
        exclude: prefsNow.exclude || "",
        excludeVcs: prefsNow.excludeVcsDirs !== false ? "1" : "0",
        excludeNodeModules: prefsNow.excludeNodeModules !== false ? "1" : "0",
        excludeBinary: prefsNow.excludeBinary !== false ? "1" : "0",
        followSymlinks: prefsNow.noFollowSymlinks === false ? "1" : "0",
        dotIgnore: prefsNow.respectDotIgnore !== false ? "1" : "0",
      };
      var matchCase = prefsNow.caseSensitive === true;
      var useRegex = prefsNow.regex === true;
      var nextState = {
        version: 1,
        query: trimmed,
        mode: mode,
        state: "loading",
        error: "",
        matches: [],
        groups: [],
        totalHits: 0,
        partial: false,
        truncated: false,
        running: true,
        stopped: false,
        matchCase: matchCase,
        useRegex: useRegex,
      };
      commitSearch(nextState);

      var run = null;
      function detachRun() {
        if (run !== null && searchRunRef.current === run) searchRunRef.current = null;
        if (searchAbortRef.current === controller) searchAbortRef.current = null;
      }
      function errorState(message) {
        return {
          version: 1,
          query: trimmed,
          mode: mode,
          state: "error",
          error: message,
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

      if (mode === "name") {
        var nameMatches = [];
        var nameSeen = new Set();
        var nameFailure = "";
        var namePartial = false;
        var nameTruncated = false;
        var nameFlushTimer = null;
        var nameCancelled = false;
        function clearNameTimer() {
          if (nameFlushTimer !== null) {
            window.clearTimeout(nameFlushTimer);
            nameFlushTimer = null;
          }
        }
        function flushNames() {
          clearNameTimer();
          if (nameCancelled || searchSeqRef.current !== requestId) return;
          setViewSearch(function (prev) {
            if (prev.query !== trimmed || prev.mode !== "name") return prev;
            return Object.assign({}, prev, { matches: nameMatches });
          });
        }
        function scheduleNames() {
          if (nameFlushTimer !== null) return;
          nameFlushTimer = window.setTimeout(function () {
            nameFlushTimer = null;
            flushNames();
          }, 120);
        }
        function nameDoneState(stopped) {
          return {
            version: 1,
            query: trimmed,
            mode: "name",
            state: "done",
            error: "",
            matches: nameMatches,
            groups: [],
            totalHits: 0,
            partial: namePartial === true || nameTruncated === true,
            truncated: nameTruncated === true,
            running: false,
            stopped: stopped === true,
            matchCase: matchCase,
            useRegex: useRegex,
          };
        }
        run = {
          cancel: function () {
            nameCancelled = true;
            clearNameTimer();
            try { controller.abort(); } catch (_ignored) { /* already aborted */ }
          },
          stop: function () {
            if (nameCancelled || searchSeqRef.current !== requestId) return;
            nameCancelled = true;
            clearNameTimer();
            try { controller.abort(); } catch (_ignored) { /* already aborted */ }
            if (searchSeqRef.current === requestId) searchSeqRef.current += 1;
            detachRun();
            commitSearch(nameDoneState(true));
          },
        };
        searchRunRef.current = run;
        try {
          await client.resNames(base, function (frame) {
            if (nameCancelled || searchSeqRef.current !== requestId) return;
            if (frame.type === "batch" && Array.isArray(frame.matches)) {
              for (var index = 0; index < frame.matches.length; index += 1) {
                var match = frame.matches[index];
                if (!match || typeof match.path !== "string" || match.path === "") continue;
                if (nameSeen.has(match.path)) continue;
                nameSeen.add(match.path);
                nameMatches.push({ path: match.path, type: match.type === "directory" ? "directory" : "file" });
              }
              scheduleNames();
            } else if (frame.type === "done") {
              nameTruncated = frame.truncated === true;
              namePartial = frame.partial === true || nameTruncated === true;
            } else if (frame.type === "error") {
              nameFailure = typeof frame.message === "string" && frame.message !== "" ? frame.message : "search failed";
            }
          }, controller.signal);
          if (nameCancelled || searchSeqRef.current !== requestId) return;
          clearNameTimer();
          detachRun();
          if (nameFailure !== "") {
            commitSearch(errorState(nameFailure));
            return;
          }
          commitSearch(nameDoneState(false));
        } catch (error) {
          if (nameCancelled || controller.signal.aborted || searchSeqRef.current !== requestId) return;
          clearNameTimer();
          detachRun();
          commitSearch(errorState(Api.errorMessage(error)));
        }
        return;
      }

      // content search
      var groupMap = new Map();
      var groupList = [];
      var totalHits = 0;
      var contentFailure = "";
      var contentPartial = false;
      var contentTruncated = false;
      var contentFlushTimer = null;
      var contentCancelled = false;
      function clearContentTimer() {
        if (contentFlushTimer !== null) {
          window.clearTimeout(contentFlushTimer);
          contentFlushTimer = null;
        }
      }
      function flushContent() {
        clearContentTimer();
        if (contentCancelled || searchSeqRef.current !== requestId) return;
        // Share the live group objects/arrays instead of deep-copying every
        // hit on every tick; after the run settles nothing mutates them.
        var groupsSnapshot = groupList.slice();
        var hitsSnapshot = totalHits;
        setViewSearch(function (prev) {
          if (prev.query !== trimmed || prev.mode !== "content") return prev;
          return Object.assign({}, prev, { groups: groupsSnapshot, totalHits: hitsSnapshot });
        });
      }
      function scheduleContent() {
        if (contentFlushTimer !== null) return;
        // Slow down the paint cadence once a scan turns huge; the data keeps
        // streaming into the buffers, only the UI snapshot interval grows.
        var delay = totalHits > 4000 || groupList.length > 400 ? 300 : 120;
        contentFlushTimer = window.setTimeout(function () {
          contentFlushTimer = null;
          flushContent();
        }, delay);
      }
      function contentDoneState(stopped) {
        return {
          version: 1,
          query: trimmed,
          mode: "content",
          state: "done",
          error: "",
          matches: groupList.map(function (item) { return { path: item.path, type: "file" }; }),
          groups: groupList.slice(),
          totalHits: totalHits,
          partial: contentPartial === true || contentTruncated === true,
          truncated: contentTruncated === true,
          running: false,
          stopped: stopped === true,
          matchCase: matchCase,
          useRegex: useRegex,
        };
      }
      run = {
        cancel: function () {
          contentCancelled = true;
          clearContentTimer();
          try { controller.abort(); } catch (_ignored) { /* already aborted */ }
        },
        stop: function () {
          if (contentCancelled || searchSeqRef.current !== requestId) return;
          contentCancelled = true;
          clearContentTimer();
          try { controller.abort(); } catch (_ignored) { /* already aborted */ }
          if (searchSeqRef.current === requestId) searchSeqRef.current += 1;
          detachRun();
          commitSearch(contentDoneState(true));
        },
      };
      searchRunRef.current = run;
      try {
        await client.resContent(base, function (frame) {
          if (contentCancelled || searchSeqRef.current !== requestId) return;
          if (frame.type === "match") {
            var path = typeof frame.path === "string" ? frame.path : "";
            if (path === "") return;
            var group = groupMap.get(path);
            if (group === undefined) {
              group = { path: path, hits: 0, items: [] };
              groupMap.set(path, group);
              groupList.push(group);
            }
            group.hits += 1;
            group.items.push({
              line: typeof frame.line === "number" ? frame.line : 0,
              text: typeof frame.text === "string" ? frame.text.replace(/[\r\n]+$/, "") : "",
              ranges: Array.isArray(frame.ranges) ? frame.ranges : [],
            });
            totalHits += 1;
            scheduleContent();
          } else if (frame.type === "done") {
            contentPartial = frame.partial === true;
            contentTruncated = frame.truncated === true;
          } else if (frame.type === "error") {
            contentFailure = typeof frame.message === "string" && frame.message !== "" ? frame.message : "search failed";
          }
        }, controller.signal);
        if (contentCancelled || searchSeqRef.current !== requestId) return;
        clearContentTimer();
        detachRun();
        if (contentFailure !== "") {
          commitSearch(errorState(contentFailure));
          return;
        }
        commitSearch(contentDoneState(false));
      } catch (error) {
        if (contentCancelled || controller.signal.aborted || searchSeqRef.current !== requestId) return;
        clearContentTimer();
        detachRun();
        commitSearch(errorState(Api.errorMessage(error)));
      }
    }

    function runNow(rawQuery, modeOverride, prefsOverride) {
      var raw = rawQuery === undefined ? query : rawQuery;
      var prefsNow = prefsOverride || prefsRef.current.search;
      var mode = modeOverride === "content" || modeOverride === "name" ? modeOverride : prefsNow.mode;
      clearDebounce();
      lastTriggeredKeyRef.current = autoKeyFor(raw, prefsNow);
      if (String(raw || "").trim() === "") {
        clearSearch();
        return;
      }
      void runSearch(raw, mode, prefsNow);
    }

    function changeQuery(next) {
      setQuery(next);
      if (next.trim() === "") {
        var current = viewSearchRef.current;
        if (current.query !== "" || current.state !== "idle") clearSearch();
      }
    }

    // Typing and filter/preference changes auto-run after 250ms; Enter, the
    // search button, mode switch, preset apply and shortcut prefill run at once.
    useEffect(function () {
      clearDebounce();
      if (autoKey === lastTriggeredKeyRef.current) return undefined;
      var term = query.trim();
      if (term === "") {
        var current = viewSearchRef.current;
        if (current.query !== "" || current.state !== "idle") clearSearch();
        else lastTriggeredKeyRef.current = autoKey;
        return undefined;
      }
      var timer = window.setTimeout(function () {
        debounceRef.current = null;
        var prefsNow = prefsRef.current.search;
        lastTriggeredKeyRef.current = autoKeyFor(query, prefsNow);
        void runSearch(query, prefsNow.mode, prefsNow);
      }, 250);
      debounceRef.current = timer;
      return function () {
        window.clearTimeout(timer);
        if (debounceRef.current === timer) debounceRef.current = null;
      };
    }, [autoKey]);

    // Ctrl+Shift+F arrives as wsr:focus-file-search from the Workbench shortcut
    // handler: a content selection seeds the query and switches to content
    // mode; the box is focused/selected either way.
    useEffect(function () {
      function onFocusSearch(event) {
        var detail = event && event.detail;
        if (!detail) return;
        detail.handled = true;
        var selected = typeof detail.selection === "string" ? detail.selection.trim() : "";
        if (selected !== "") {
          var prefsNow = prefsRef.current;
          var nextSearchPrefs = Object.assign({}, prefsNow.search, { mode: "content" });
          if (prefsNow.search.mode !== "content") {
            commitPrefs({ search: nextSearchPrefs });
            prefsRef.current = Object.assign({}, prefsNow, { search: nextSearchPrefs });
          }
          setQuery(selected);
          runNow(selected, "content", nextSearchPrefs);
        }
        setFocusSearchTick(function (value) { return value + 1; });
      }
      window.addEventListener("wsr:focus-file-search", onFocusSearch);
      return function () { window.removeEventListener("wsr:focus-file-search", onFocusSearch); };
    }, []);

    useEffect(function () {
      if (focusSearchTick <= 0) return undefined;
      var timer = window.setTimeout(function () {
        var input = searchInputRef.current;
        if (!input) return;
        if (typeof input.focus === "function") input.focus();
        if (typeof input.select === "function") input.select();
      }, 0);
      return function () { window.clearTimeout(timer); };
    }, [focusSearchTick]);

    function switchMode(mode) {
      var prefsNow = prefsRef.current;
      var nextSearchPrefs = Object.assign({}, prefsNow.search, { mode: mode });
      commitPrefs({ search: nextSearchPrefs });
      prefsRef.current = Object.assign({}, prefsNow, { search: nextSearchPrefs });
      if (query.trim() !== "") {
        runNow(query, mode, nextSearchPrefs);
      } else {
        clearDebounce();
        lastTriggeredKeyRef.current = autoKeyFor(query, nextSearchPrefs);
        commitSearch(Object.assign({}, viewSearchRef.current, { mode: mode }));
      }
    }

    function updateSearchPref(patch) {
      var nextSearchPrefs = Object.assign({}, prefsRef.current.search, patch);
      commitPrefs({ search: nextSearchPrefs });
      prefsRef.current = Object.assign({}, prefsRef.current, { search: nextSearchPrefs });
    }

    function applySearchSetup(setup, doneMessage) {
      var nextSearchPrefs = State.normalizeSearchPrefs(setup);
      commitPrefs({ search: nextSearchPrefs });
      prefsRef.current = Object.assign({}, prefsRef.current, { search: nextSearchPrefs });
      if (query.trim() !== "") {
        runNow(query, nextSearchPrefs.mode, nextSearchPrefs);
      } else {
        clearDebounce();
        lastTriggeredKeyRef.current = autoKeyFor(query, nextSearchPrefs);
        commitSearch(idleSearch());
      }
      if (typeof doneMessage === "string" && doneMessage !== "") {
        setStatus({ text: doneMessage, tone: "" });
      }
    }

    function savePreset(name) {
      var trimmed = String(name || "").trim();
      if (trimmed === "") return;
      var latest = prefsRef.current;
      var config = State.normalizeSearchPrefs(latest.search);
      var existing = latest.searchPresets.some(function (preset) { return preset.name === trimmed; });
      var entry = Object.assign({ name: trimmed }, config);
      var nextPresets = existing
        ? latest.searchPresets.map(function (preset) { return preset.name === trimmed ? entry : preset; })
        : latest.searchPresets.concat([entry]);
      commitPrefs({ searchPresets: nextPresets });
      prefsRef.current = Object.assign({}, prefsRef.current, { searchPresets: nextPresets });
      setPresetPrompt(null);
      setStatus({
        text: tf(t, existing ? "search.preset.updated" : "search.preset.saved", { name: trimmed }),
        tone: "",
      });
    }

    function presetItems() {
      var searchPrefs = prefsRef.current.search;
      var presetList = Array.isArray(prefsRef.current.searchPresets) ? prefsRef.current.searchPresets : [];
      var active = presetList.find(function (preset) { return State.sameSearchPrefs(preset, searchPrefs); }) || null;
      var rows = [
        { id: "preset:save", label: t("search.preset.save") },
      ];
      if (presetList.length > 0) {
        rows.push({ id: "preset:sep1", separator: true });
        rows.push({ id: "preset:headerSwitch", header: true, label: t("search.preset.switchHeader") });
        presetList.forEach(function (preset) {
          rows.push({
            id: "preset:apply:" + preset.name,
            label: preset.name,
            checked: active !== null && active.name === preset.name,
          });
        });
        rows.push({ id: "preset:sep2", separator: true });
        rows.push({ id: "preset:headerManage", header: true, label: t("search.preset.manageHeader") });
        presetList.forEach(function (preset) {
          rows.push({
            id: "preset:delete:" + preset.name,
            label: tf(t, "search.preset.delete", { name: preset.name }),
            danger: true,
          });
        });
      }
      rows.push({ id: "preset:sep3", separator: true });
      rows.push({
        id: "preset:reset",
        label: t("search.preset.reset"),
        disabled: State.sameSearchPrefs(searchPrefs, State.DEFAULT_SEARCH_PREFS),
      });
      return rows;
    }

    function onPresetSelect(id) {
      setPresetMenu(null);
      if (id === "preset:save") {
        var active = prefsRef.current.searchPresets.find(function (preset) {
          return State.sameSearchPrefs(preset, prefsRef.current.search);
        });
        setPresetPrompt({
          title: t("search.preset.name"),
          placeholder: t("search.preset.placeholder"),
          initialValue: active ? active.name : "",
        });
        return;
      }
      if (id.indexOf("preset:apply:") === 0) {
        var applyName = id.slice("preset:apply:".length);
        var preset = prefsRef.current.searchPresets.find(function (item) { return item.name === applyName; });
        if (preset) applySearchSetup(preset, tf(t, "search.preset.applied", { name: applyName }));
        return;
      }
      if (id.indexOf("preset:delete:") === 0) {
        var deleteName = id.slice("preset:delete:".length);
        if (prefsRef.current.searchPresets.some(function (item) { return item.name === deleteName; })) {
          setPresetDelete(deleteName);
        }
        return;
      }
      if (id === "preset:reset") {
        applySearchSetup(State.DEFAULT_SEARCH_PREFS, t("search.preset.resetDone"));
      }
    }

    function revealDirectory(dirPath) {
      var parts = String(dirPath || "").split("/").filter(function (part) { return part !== ""; });
      var expanded = tabsRef.current.tree.expanded.slice();
      if (expanded.indexOf("") === -1) expanded.push("");
      var current = "";
      for (var index = 0; index < parts.length; index += 1) {
        current = current === "" ? parts[index] : current + "/" + parts[index];
        if (expanded.indexOf(current) === -1) expanded.push(current);
      }
      if (expanded.indexOf(dirPath) === -1) expanded.push(dirPath);
      setTabs(function (prev) { return State.setExpanded(prev, expanded); });
      var dirs = [""].concat(expanded);
      var unique = [];
      dirs.forEach(function (dir) { if (unique.indexOf(dir) === -1) unique.push(dir); });
      void Promise.all(unique.map(function (dir) {
        var level = levelsRef.current[dir];
        if (level !== undefined && level.status === "ready" && dir !== dirPath) return Promise.resolve(null);
        return loadDir(dir, { force: true, silent: true });
      }));
      revealSeqRef.current += 1;
      setRevealTarget({ path: dirPath, seq: revealSeqRef.current });
      clearSearch();
    }

    function askReplace() {
      var current = viewSearchRef.current;
      if (current.query.trim() === "" || (current.groups || []).length === 0) {
        setStatus({ text: t("search.replaceEmpty"), tone: "error" });
        return;
      }
      var sample = current.groups.slice(0, 3).map(function (group) { return group.path; }).join(", ");
      setReplaceConfirm({
        files: current.groups.length,
        count: current.totalHits || 0,
        sample: sample,
      });
    }

    function revealActiveFileInTree() {
      var revealPath = typeof activeFilePath === "string" && activeFilePath !== "" && viewSearchRef.current.state === "idle";
      if (revealPath !== true) return null;
      var nextExpanded = null;
      var parts = activeFilePath.split("/").filter(function (part) { return part !== ""; });
      parts.pop();
      var parent = parts.join("/");
      var current = tabsRef.current.tree.expanded.slice();
      var changed = false;
      var currentDir = "";
      var dirsToLoad = [];
      for (var index = 0; index < parts.length; index += 1) {
        currentDir = currentDir === "" ? parts[index] : currentDir + "/" + parts[index];
        if (current.indexOf(currentDir) === -1) {
          current.push(currentDir);
          changed = true;
        }
        dirsToLoad.push(currentDir);
      }
      if (changed === true) nextExpanded = current;
      for (var loadIndex = 0; loadIndex < dirsToLoad.length; loadIndex += 1) {
        void loadDir(dirsToLoad[loadIndex], { force: true, silent: true });
      }
      setTargetDir(parent);
      revealSeqRef.current += 1;
      setRevealTarget({ path: activeFilePath, seq: revealSeqRef.current });
      return nextExpanded;
    }

    function toggleTreePane() {
      if (narrowFiles === true) {
        // Narrow layout: the tree button switches between the full-height
        // tree view and the full-height file view.
        var focusInNarrowTree =
          treePaneRef.current !== null &&
          document.activeElement !== null &&
          treePaneRef.current.contains(document.activeElement);
        if (narrowTreeVisible === true) {
          if (narrowCanShowFile !== true) return;
          if (typeof onNarrowToggle === "function") onNarrowToggle(false);
          if (focusInNarrowTree === true && treeToggleRef.current !== null) treeToggleRef.current.focus();
          return;
        }
        var narrowExpanded = revealActiveFileInTree();
        if (typeof onNarrowToggle === "function") onNarrowToggle(true);
        if (narrowExpanded !== null) {
          setTabs(function (prev) { return State.setExpanded(prev, narrowExpanded); });
        }
        return;
      }
      var collapsed = tabsRef.current.treeCollapsed === true;
      if (collapsed === true) {
        var nextExpanded = revealActiveFileInTree();
        setTabs(function (prev) {
          var next = State.setTreeCollapsed(prev, false);
          if (nextExpanded !== null) next = State.setExpanded(next, nextExpanded);
          return next;
        });
        return;
      }
      // Collapsing removes the tree from layout; hand focus back to the
      // toggle instead of letting it drop onto <body>.
      var focusInTree =
        treePaneRef.current !== null &&
        document.activeElement !== null &&
        treePaneRef.current.contains(document.activeElement);
      setTabs(function (prev) { return State.setTreeCollapsed(prev, true); });
      if (focusInTree === true && treeToggleRef.current !== null) treeToggleRef.current.focus();
    }

    async function runWorkspaceReplace() {
      setReplaceConfirm(null);
      if (replaceBusy === true) return;
      var currentSearch = viewSearchRef.current;
      var trimmed = currentSearch.query.trim();
      if (trimmed === "" || (currentSearch.groups || []).length === 0) return;
      setReplaceBusy(true);
      setReplaceProgress(t("search.replaceRunning"));
      setReplaceReport(null);
      replaceProgressAtRef.current = 0;
      var controller = new AbortController();
      replaceAbortRef.current = controller;
      var prefsNow = prefsRef.current.search;
      var skipPaths = tabsRef.current.instances
        .filter(function (row) {
          return row !== null && row !== undefined && row.external !== true && typeof row.path === "string" && row.path !== "" && dirtyKeys.has(row.key);
        })
        .map(function (row) { return row.path; });
      var files = 0;
      var count = 0;
      var failed = 0;
      var skipped = 0;
      var failure = "";
      var replacedPaths = new Set();
      var skips = [];
      var errors = [];
      try {
        await client.replace(
          {
            sessionId: sessionId,
            q: trimmed,
            replacement: replaceValue,
            caseSensitive: prefsNow.caseSensitive === true,
            wholeWord: prefsNow.wholeWord === true,
            regex: prefsNow.regex === true,
            excludeVcs: prefsNow.excludeVcsDirs !== false,
            excludeNodeModules: prefsNow.excludeNodeModules !== false,
            excludeBinary: prefsNow.excludeBinary !== false,
            followSymlinks: prefsNow.noFollowSymlinks === false,
            dotIgnore: prefsNow.respectDotIgnore !== false,
            includeHidden: prefsNow.includeHidden === true,
            gitignore: prefsNow.respectGitignore !== false,
            include: prefsNow.include || "",
            exclude: prefsNow.exclude || "",
            skipPaths: skipPaths,
          },
          function (frame) {
            if (frame.type === "replaced") {
              files += 1;
              count += typeof frame.count === "number" ? frame.count : 0;
              if (typeof frame.path === "string") replacedPaths.add(frame.path);
            } else if (frame.type === "skip") {
              skipped += 1;
              skips.push({ path: typeof frame.path === "string" ? frame.path : "", reason: typeof frame.reason === "string" ? frame.reason : "" });
            } else if (frame.type === "error") {
              failed += 1;
              var message = typeof frame.message === "string" ? frame.message : "";
              if (failure === "") failure = message;
              errors.push({ path: typeof frame.path === "string" ? frame.path : "", message: message });
            }
            var now = Date.now();
            if (now - replaceProgressAtRef.current >= 120) {
              replaceProgressAtRef.current = now;
              setReplaceProgress(tf(t, "search.replacing", { files: String(files), count: String(count) }));
            }
          },
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) failure = Api.errorMessage(error);
      } finally {
        replaceAbortRef.current = null;
        setReplaceBusy(false);
        setReplaceProgress("");
      }
      if (replacedPaths.size > 0) {
        if (typeof onFilesChanged === "function") onFilesChanged(Array.from(replacedPaths));
        await refreshTree();
      }
      if (skips.length > 0 || errors.length > 0) {
        setReplaceReport({ files: files, count: count, skipped: skipped, failed: failed, skips: skips, errors: errors });
      }
      if (failure !== "" && files === 0) {
        setStatus({ text: tf(t, "git.actionFailed", { message: failure }), tone: "error" });
        return;
      }
      setStatus({
        text: files > 0
          ? skipped + failed > 0
            ? tf(t, "search.replaceDoneSkipped", { files: String(files), count: String(count), skipped: String(skipped), failed: String(failed) })
            : tf(t, "search.replaceDone", { files: String(files), count: String(count) })
          : t("search.replaceEmpty"),
        tone: "",
      });
    }

    function visibleTreeRows() {
      var rows = [];
      function visit(dir, depth) {
        var level = levels[dir];
        if (level === undefined) {
          rows.push({
            kind: "notice",
            key: dir + ":unloaded",
            dir: dir,
            depth: depth,
            text: dir === "" ? t("tree.loading") : t("tree.unloaded"),
          });
          return;
        }
        var entries = level.status === "ready" || (level.entries && level.entries.length > 0)
          ? sortEntries(level.entries || [], prefs.treeSort)
          : [];
        if (level.status === "loading" && entries.length === 0) {
          rows.push({ kind: "notice", key: dir + ":loading", dir: dir, depth: depth, text: t("tree.loading") });
          return;
        }
        if (level.status === "error" && entries.length === 0) {
          rows.push({ kind: "error", key: dir + ":error", dir: dir, depth: depth, error: level.error || "" });
          return;
        }
        if (entries.length === 0) {
          rows.push({
            kind: "notice",
            key: dir + ":empty",
            dir: dir,
            depth: depth,
            text: dir === "" ? t("tree.empty") : t("tree.emptyDir"),
          });
          return;
        }
        entries.forEach(function (entry) {
          var isDir = entry.type === "directory";
          var open = isDir && tabs.tree.expanded.indexOf(entry.path) !== -1;
          rows.push({
            kind: "entry",
            path: entry.path,
            name: entry.name,
            type: entry.type,
            depth: depth,
            open: open,
            leaf: isDir !== true,
          });
          if (isDir && open) visit(entry.path, depth + 1);
        });
      }
      visit("", 0);
      return rows;
    }

    function compactTreeRows(rows) {
      function directChildren(list, start) {
        var parentDepth = list[start].depth;
        var out = [];
        for (var index = start + 1; index < list.length && list[index].depth > parentDepth; index += 1) {
          if (list[index].depth === parentDepth + 1) out.push(index);
        }
        return out;
      }
      function fold(list) {
        var out = [];
        var index = 0;
        while (index < list.length) {
          var row = list[index];
          var chain = [row];
          if (row.kind === "entry" && row.type === "directory" && row.open === true) {
            var cursor = index;
            for (;;) {
              var children = directChildren(list, cursor);
              if (children.length !== 1) break;
              var child = list[children[0]];
              if (child.kind !== "entry" || child.type !== "directory") break;
              chain.push(child);
              if (child.open !== true) break;
              cursor = children[0];
            }
          }
          if (chain.length > 1) {
            var head = chain[0];
            var tail = chain[chain.length - 1];
            var shift = tail.depth - head.depth;
            out.push(Object.assign({}, head, {
              key: head.path,
              name: chain.map(function (segment) { return segment.name; }).join("/"),
              open: tail.open === true,
              chainPaths: chain.map(function (segment) { return segment.path; }),
              leaf: false,
            }));
            var descendants = [];
            var next = index + 1;
            while (next < list.length && list[next].depth > head.depth) {
              if (list[next].depth > tail.depth && list[next].kind === "entry") {
                descendants.push(Object.assign({}, list[next], { depth: list[next].depth - shift }));
              }
              next += 1;
            }
            var folded = fold(descendants);
            for (var childIndex = 0; childIndex < folded.length; childIndex += 1) out.push(folded[childIndex]);
            index = next;
            continue;
          }
          out.push(row);
          index += 1;
        }
        return out;
      }
      return fold(rows);
    }

    function toggleDirectory(path, chainPaths) {
      var current = tabsRef.current.tree.expanded.slice();
      if (Array.isArray(chainPaths) && chainPaths.length > 1) {
        var tail = chainPaths[chainPaths.length - 1];
        if (current.indexOf(tail) !== -1) {
          var prefix = tail + "/";
          var kept = current.filter(function (dir) { return dir !== tail && dir.indexOf(prefix) !== 0; });
          setTabs(function (prev) { return State.setExpanded(prev, kept); });
        } else {
          chainPaths.forEach(function (dir) {
            if (current.indexOf(dir) === -1) current.push(dir);
          });
          setTabs(function (prev) { return State.setExpanded(prev, current); });
          void loadDir(tail, { force: true, silent: true, keepEntries: true });
        }
        return;
      }
      var expanded = current.indexOf(path) !== -1;
      if (expanded) {
        var dropPrefix = path + "/";
        setTabs(function (prev) {
          return State.setExpanded(prev, prev.tree.expanded.filter(function (dir) {
            return dir !== path && dir.indexOf(dropPrefix) !== 0;
          }));
        });
      } else {
        setTabs(function (prev) {
          return State.setExpanded(prev, prev.tree.expanded.concat([path]));
        });
        void loadDir(path, { force: true, silent: true, keepEntries: true });
      }
    }

    var showSearch = viewSearch.state !== "idle";
    // While results are showing the tree is hidden, so skip building the
    // whole tree VDOM on every streaming flush of the search pane.
    var treeNodes = [];
    if (showSearch !== true) {
    var treeRows = visibleTreeRows();
    if (prefs.treeCompact !== false) treeRows = compactTreeRows(treeRows);
    treeNodes = treeRows.map(function (row) {
      var basePad = 8 + row.depth * 14;
      if (row.kind === "notice") {
        return h(
          "div",
          { key: row.key, className: "wsr-treeNotice", style: { paddingLeft: basePad + "px" } },
          row.text,
        );
      }
      if (row.kind === "error") {
        return h(
          "div",
          { key: row.key, className: "wsr-treeNotice wsr-treeError", style: { paddingLeft: basePad + "px" } },
          tf(t, "app.treeFailed", { message: row.error }),
          " ",
          h(
            "button",
            { type: "button", className: "wsr-linkBtn", onClick: function () { void loadDir(row.dir, { force: true }); } },
            t("search.submit"),
          ),
        );
      }
      var isDir = row.type === "directory";
      var targetPath = isDir && Array.isArray(row.chainPaths) && row.chainPaths.length > 0
        ? row.chainPaths[row.chainPaths.length - 1]
        : row.path;
      var active = isDir === false && activeFilePath === row.path;
      var selected = selectedPaths.indexOf(targetPath) !== -1;
      var wasRevealed =
        revealedPath !== null &&
        (revealedPath === row.path ||
          (Array.isArray(row.chainPaths) && row.chainPaths.indexOf(revealedPath) !== -1));
      var title = Array.isArray(row.chainPaths) && row.chainPaths.length > 0
        ? row.chainPaths[row.chainPaths.length - 1]
        : row.path;
      return h(
        "button",
        {
          key: row.path,
          type: "button",
          className: "treeRow" + (active ? " active" : ""),
          ref: function (node) {
            var paths = [row.path].concat(Array.isArray(row.chainPaths) ? row.chainPaths : []);
            if (node === null || node === undefined) {
              for (var at = 0; at < paths.length; at += 1) rowNodesRef.current.delete(paths[at]);
            } else {
              for (var atAdd = 0; atAdd < paths.length; atAdd += 1) rowNodesRef.current.set(paths[atAdd], node);
            }
          },
          "data-chain": Array.isArray(row.chainPaths) && row.chainPaths.length > 1 ? "true" : undefined,
          "data-revealed": wasRevealed ? "true" : undefined,
          "data-selected": selected ? "true" : undefined,
          style: { paddingLeft: basePad + "px" },
          title: title,
          "data-entry-type": row.type,
          "aria-expanded": isDir ? (row.open ? "true" : "false") : undefined,
          draggable: isDir ? undefined : true,
          onDragStart: isDir ? undefined : function (event) {
            if (typeof onFileDragStart === "function") onFileDragStart(row.path, 1, event);
          },
          onDragEnd: isDir ? undefined : function () {
            if (typeof onFileDragEnd === "function") onFileDragEnd();
          },
          onClick: function (event) { onTreeRowClick(row, targetPath, event); },
          onContextMenu: function (event) { openTreeMenu(row, targetPath, event); },
        },
        h("span", { className: "wsr-treeChevron" }, isDir ? h(Icon, { name: row.open ? "chevronDown" : "chevronRight", size: 11 }) : null),
        h("span", { className: "wsr-treeIcon" }, h(Icon, { name: isDir ? "folder" : "file", size: 12 })),
        h("span", { className: "wsr-treeName" }, row.name),
      );
    });
    }

    useEffect(function () {
      if (revealTarget === null) return undefined;
      if (viewSearch.state !== "idle") return undefined;
      var node = rowNodesRef.current.get(revealTarget.path);
      if (node === undefined || node === null) return undefined;
      var box = treeBoxRef.current;
      if (box && typeof node.getBoundingClientRect === "function" && typeof box.getBoundingClientRect === "function") {
        var rowRect = node.getBoundingClientRect();
        var boxRect = box.getBoundingClientRect();
        if (rowRect.top < boxRect.top) box.scrollTop -= boxRect.top - rowRect.top;
        else if (rowRect.bottom > boxRect.bottom) box.scrollTop += rowRect.bottom - boxRect.bottom;
      }
      setRevealedPath(revealTarget.path);
      setRevealTarget(null);
      return undefined;
    }, [revealTarget, viewSearch.state, treeNodes]);

    useEffect(function () {
      if (revealedPath === null) return undefined;
      var timer = window.setTimeout(function () { setRevealedPath(null); }, 1800);
      return function () { window.clearTimeout(timer); };
    }, [revealedPath]);

    var treeBody;
    if (showSearch === true) {
      treeBody = h(SearchResults, {
        search: viewSearch,
        t: t,
        replaceValue: replaceValue,
        onReplaceValueChange: setReplaceValue,
        replaceBusy: replaceBusy,
        replaceProgress: replaceProgress,
        replaceReport: replaceReport,
        onDismissReport: function () { setReplaceReport(null); },
        onAskReplace: askReplace,
        onOpenFile: onOpenFile,
        onFileDragStart: onFileDragStart,
        onFileDragEnd: onFileDragEnd,
        onRevealDir: revealDirectory,
        onClear: clearSearch,
        onStop: stopSearch,
        onStatus: setStatus,
      });
    } else {
      treeBody = h("div", { id: "tree", className: "wsr-tree", "aria-label": t("tree.title"), ref: treeBoxRef }, treeNodes);
    }

    var filterPanel = filtersOpen === true
      ? h(
          FilterDialog,
          {
            t: t,
            title: t("search.filterTitle"),
            closeLabel: t("search.filterClose"),
            onClose: function () { setFiltersOpen(false); },
            footer: [
              h(
                Button,
                {
                  key: "save",
                  variant: "ghost",
                  size: "sm",
                  onClick: function () {
                    var active = prefsRef.current.searchPresets.find(function (preset) {
                      return State.sameSearchPrefs(preset, prefsRef.current.search);
                    });
                    setPresetPrompt({
                      title: t("search.preset.name"),
                      placeholder: t("search.preset.placeholder"),
                      initialValue: active ? active.name : "",
                    });
                  },
                },
                t("search.preset.saveShort"),
              ),
              h(
                Button,
                {
                  key: "reset",
                  variant: "ghost",
                  size: "sm",
                  onClick: function () {
                    var defaults = State.DEFAULT_SEARCH_PREFS;
                    updateSearchPref({
                      include: defaults.include,
                      exclude: defaults.exclude,
                      caseSensitive: defaults.caseSensitive,
                      wholeWord: defaults.wholeWord,
                      regex: defaults.regex,
                      includeHidden: defaults.includeHidden,
                      respectGitignore: defaults.respectGitignore,
                      excludeVcsDirs: defaults.excludeVcsDirs,
                      excludeNodeModules: defaults.excludeNodeModules,
                      excludeBinary: defaults.excludeBinary,
                      noFollowSymlinks: defaults.noFollowSymlinks,
                      respectDotIgnore: defaults.respectDotIgnore,
                    });
                  },
                },
                t("search.filterReset"),
              ),
              h(
                Button,
                {
                  key: "done",
                  variant: "primary",
                  size: "sm",
                  onClick: function () { setFiltersOpen(false); },
                },
                t("search.filterDone"),
              ),
            ],
          },
          h(
            "label",
            { className: "wsr-filterField" },
            h("span", null, t("search.include")),
            h("textarea", {
              rows: 2,
              value: prefs.search.include,
              onChange: function (event) { updateSearchPref({ include: event.target.value }); },
            }),
          ),
          h(
            "label",
            { className: "wsr-filterField" },
            h("span", null, t("search.exclude")),
            h("textarea", {
              rows: 2,
              value: prefs.search.exclude,
              onChange: function (event) { updateSearchPref({ exclude: event.target.value }); },
            }),
          ),
          h(
            "div",
            { className: "wsr-filterChecks" },
            [
              ["caseSensitive", "search.case"],
              ["wholeWord", "search.word"],
              ["regex", "search.regex"],
              ["includeHidden", "search.hidden"],
              ["respectGitignore", "search.gitignore"],
              ["excludeVcsDirs", "search.excludeVcs"],
              ["excludeNodeModules", "search.excludeNodeModules"],
              ["excludeBinary", "search.excludeBinary"],
              ["noFollowSymlinks", "search.noFollowSymlinks"],
              ["respectDotIgnore", "search.respectDotIgnore"],
            ].map(function (pair) {
              var key = pair[0];
              return h(
                "label",
                { key: key, className: "wsr-check" },
                h("input", {
                  type: "checkbox",
                  checked: prefs.search[key] === true,
                  onChange: function (event) {
                    var patch = {};
                    patch[key] = event.target.checked;
                    updateSearchPref(patch);
                  },
                }),
                h("span", null, t(pair[1])),
              );
            }),
          ),
        )
      : null;

    var activePreset = (prefs.searchPresets || []).find(function (preset) {
      return State.sameSearchPrefs(preset, prefs.search);
    }) || null;
    var presetButton = h(
      Button,
      {
        variant: "ghost",
        size: "sm",
        "aria-label": t("search.presets"),
        title: activePreset !== null
          ? tf(t, "search.presetsActive", { name: activePreset.name })
          : t("search.presetsTitle"),
        "data-pressed": activePreset !== null ? "true" : undefined,
        "aria-haspopup": "menu",
        "aria-expanded": presetMenu !== null ? "true" : "false",
        onClick: function (event) {
          var rect = event && event.currentTarget && event.currentTarget.getBoundingClientRect
            ? event.currentTarget.getBoundingClientRect()
            : null;
          setPresetMenu(rect ? { x: rect.left, y: rect.bottom + 2 } : { x: 60, y: 120 });
        },
      },
      h(Icon, { name: "bookmark", size: 12 }),
    );

    function showStatus(text, ok) {
      if (typeof setStatus === "function") setStatus({ text: text, tone: ok === true ? "" : "error" });
    }

    function copyTreeText(text) {
      void copiedText(text).then(function (ok) {
        showStatus(ok ? t("file.copied") : t("file.copyFailed"), ok === true);
      });
    }

    function treeRowsForSelection() {
      var rows = visibleTreeRows();
      if (prefs.treeCompact !== false) rows = compactTreeRows(rows);
      var paths = [];
      for (var index = 0; index < rows.length; index += 1) {
        var item = rows[index];
        if (item.kind !== "entry") continue;
        var target = item.type === "directory" && Array.isArray(item.chainPaths) && item.chainPaths.length > 0
          ? item.chainPaths[item.chainPaths.length - 1]
          : item.path;
        if (target !== "" && paths.indexOf(target) === -1) paths.push(target);
      }
      return paths;
    }

    function toggleSelectedPath(path) {
      setSelectedPaths(function (prev) {
        var list = Array.isArray(prev) ? prev.slice() : [];
        var at = list.indexOf(path);
        if (at === -1) list.push(path);
        else list.splice(at, 1);
        return list;
      });
    }

    function selectTreeRange(path) {
      var list = treeRowsForSelection();
      var to = list.indexOf(path);
      if (to === -1) return;
      var from = anchorPathRef.current === null ? -1 : list.indexOf(anchorPathRef.current);
      if (from === -1) {
        anchorPathRef.current = path;
        setSelectedPaths([path]);
        return;
      }
      var low = Math.min(from, to);
      var high = Math.max(from, to);
      setSelectedPaths(list.slice(low, high + 1));
    }

    function onTreeRowClick(row, targetPath, event) {
      var isDir = row.type === "directory";
      var ctrl = event !== null && event !== undefined && (event.ctrlKey === true || event.metaKey === true);
      var shift = event !== null && event !== undefined && event.shiftKey === true;
      if (shift) {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        selectTreeRange(targetPath);
        return;
      }
      if (ctrl) {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        anchorPathRef.current = targetPath;
        toggleSelectedPath(targetPath);
        if (isDir) setTargetDir(targetPath);
        return;
      }
      anchorPathRef.current = targetPath;
      setSelectedPaths([]);
      if (isDir === true) {
        setTargetDir(targetPath);
        toggleDirectory(row.path, row.chainPaths);
      } else {
        setTargetDir(parentDirFor(pathOfTarget(targetPath)));
        onOpenFile(row.path, 1, false);
      }
    }

    function pathOfTarget(target) {
      return typeof target === "string" ? target : "";
    }

    function parentDirFor(path) {
      var value = String(path || "");
      var at = value.lastIndexOf("/");
      return at === -1 ? "" : value.slice(0, at);
    }

    function openTreeMenu(row, targetPath, event) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (targetPath !== "" && selectedPaths.indexOf(targetPath) === -1) {
        anchorPathRef.current = targetPath;
        setSelectedPaths([targetPath]);
      }
      var isDir = row.type === "directory";
      setTreeMenu({
        x: event && typeof event.clientX === "number" && event.clientX > 0 ? event.clientX : 80,
        y: event && typeof event.clientY === "number" && event.clientY > 0 ? event.clientY : 80,
        path: targetPath,
        isDir: isDir,
        rowPath: row.path,
        chainPaths: Array.isArray(row.chainPaths) ? row.chainPaths.slice() : undefined,
      });
      setTreeMenuVcs(null);
      var probeToken = ++menuProbeRef.current;
      var dir = isDir ? targetPath : parentDirFor(targetPath);
      void probeVcsRepo(client, sessionId, dir).then(function (result) {
        if (menuProbeRef.current !== probeToken) return;
        setTreeMenuVcs({
          path: targetPath,
          vcs: result !== null ? result.vcs : rootVcsOf(props.git),
        });
      });
    }

    function menuTargetInfo() {
      if (treeMenu === null) return null;
      return treeMenu;
    }

    function treeMenuItems() {
      if (treeMenu === null) return [];
      var isDir = treeMenu.isDir === true;
      var path = treeMenu.path;
      var multi = selectedPaths.length >= 2 && selectedPaths.indexOf(path) !== -1;
      if (multi) {
        return [
          { id: "bulk:copy", label: tf(t, "file.selected.copy", { count: String(selectedPaths.length) }) },
          { id: "bulk:copy-name", label: tf(t, "file.copy.nameMany", { count: String(selectedPaths.length) }) },
          { id: "bulk:open", label: t("file.openExternal") },
          { id: "bulk:sep", separator: true },
          { id: "bulk:delete", label: t("file.removeSelected"), danger: true },
          { id: "bulk:clear", label: t("file.select.clear") },
        ];
      }
      var items = [{ id: "open", label: t("file.open") }];
      if (!isDir) items.push({ id: "open-new", label: t("file.openNew") });
      if (isDir) {
        if (path !== "") items.push({ id: "search-in-dir", label: t("file.searchInDir") });
        items.push({ id: "reveal", label: t("file.reveal") });
        items.push({ id: "new-file", label: t("file.new.file") });
        items.push({ id: "new-folder", label: t("file.new.folder") });
      } else {
        items.push({ id: "open-default", label: t("file.openDefault") });
        items.push({ id: "reveal", label: t("file.reveal") });
        if (treeApps !== null && treeApps.path === path && Array.isArray(treeApps.apps)) {
          for (var appIndex = 0; appIndex < treeApps.apps.length; appIndex += 1) {
            var app = treeApps.apps[appIndex];
            if (!app || typeof app.id !== "string" || app.id === "" || typeof app.name !== "string" || app.name === "") continue;
            items.push({ id: "open-app:" + app.id, label: app.name });
          }
        }
      }
      items.push({ id: "sep1", separator: true });
      items.push({ id: "copy-relative", label: t("file.copy.relative") });
      items.push({ id: "copy-absolute", label: t("file.copy.absolute") });
      if (path !== "") items.push({ id: "copy-name", label: t("file.copy.name") });
      if (!isDir) items.push({ id: "view-changes", label: t("file.viewChanges") });
      var vcs = treeMenuVcs !== null && treeMenuVcs.path === path ? treeMenuVcs.vcs : null;
      var tortoise = tortoiseMenuEntries(t, prefs.lang, vcs, vcsTools, prefs.tortoise, isDir);
      if (tortoise.length > 0) {
        items.push({ id: "sep-tortoise", separator: true });
        for (var index = 0; index < tortoise.length; index += 1) items.push(tortoise[index]);
      }
      if (path !== "") {
        items.push({ id: "sep2", separator: true });
        items.push({ id: "rename", label: t("file.rename") });
        items.push({ id: "delete", label: t("file.remove"), danger: true });
      }
      return items;
    }

    function promptCreate(kind, dir) {
      setCreatePrompt({
        kind: kind,
        dir: typeof dir === "string" ? dir : targetDir,
        title: kind === "folder" ? t("file.create.folderTitle") : t("file.create.fileTitle"),
        placeholder: kind === "folder" ? t("file.create.placeholderFolder") : t("file.create.placeholder"),
      });
    }

    function onTreeMenuSelect(id) {
      var active = treeMenu;
      setTreeMenu(null);
      setTreeMenuVcs(null);
      if (active === null) return;
      var path = active.path;
      var isDir = active.isDir === true;
      if (id.indexOf("tortoise:") === 0) {
        var parts = id.split(":");
        if (parts.length === 3 && typeof props.onTortoise === "function") void props.onTortoise(parts[1], parts[2], path, undefined);
        return;
      }
      if (id === "open") {
        if (isDir) {
          setTargetDir(path);
          toggleDirectory(active.rowPath, active.chainPaths);
        } else {
          onOpenFile(path, 1, false);
        }
        return;
      }
      if (id === "open-new") {
        onOpenFile(path, 1, true);
        return;
      }
      if (id === "search-in-dir") {
        if (isDir) searchInDir(path);
        return;
      }
      if (id === "new-file" || id === "new-folder") {
        setTargetDir(path);
        promptCreate(id === "new-folder" ? "folder" : "file", path);
        return;
      }
      if (id === "open-default") {
        if (typeof props.onOpenExternal === "function") props.onOpenExternal(path, "open");
        return;
      }
      if (id === "reveal") {
        if (typeof props.onOpenExternal === "function") props.onOpenExternal(path, "reveal");
        return;
      }
      if (id.indexOf("open-app:") === 0) {
        if (typeof props.onOpenExternal === "function") props.onOpenExternal(path, "open", id.slice("open-app:".length));
        return;
      }
      if (id === "copy-relative") {
        copyTreeText(path);
        return;
      }
      if (id === "copy-absolute") {
        copyTreeText(absolutePathOf(workspace, path));
        return;
      }
      if (id === "copy-name") {
        copyTreeText(Api.baseName(path));
        return;
      }
      if (id === "view-changes") {
        if (typeof props.onViewChanges === "function") props.onViewChanges(path);
        return;
      }
      if (id === "rename") {
        setRenamePrompt({ path: path, name: Api.baseName(path) });
        return;
      }
      if (id === "delete") {
        setRemoveConfirm({ paths: [path] });
        return;
      }
      if (id === "bulk:copy") {
        copyTreeText(selectedPaths.join("\n"));
        return;
      }
      if (id === "bulk:copy-name") {
        copyTreeText(selectedPaths.map(function (item) { return Api.baseName(item); }).join("\n"));
        return;
      }
      if (id === "bulk:open") {
        if (typeof props.onOpenExternal === "function") {
          for (var openIndex = 0; openIndex < selectedPaths.length; openIndex += 1) {
            props.onOpenExternal(selectedPaths[openIndex], "open");
          }
        }
        return;
      }
      if (id === "bulk:delete") {
        setRemoveConfirm({ paths: selectedPaths.slice() });
        return;
      }
      if (id === "bulk:clear") {
        setSelectedPaths([]);
      }
    }

    function submitCreatePrompt(name) {
      if (createPrompt === null) return;
      var kind = createPrompt.kind;
      var dir = createPrompt.dir;
      void Promise.resolve(props.onCreate(kind, dir, name)).then(function (result) {
        if (result && result.ok === true) setCreatePrompt(null);
      });
    }

    function submitRenamePrompt(name) {
      if (renamePrompt === null) return;
      var path = renamePrompt.path;
      void Promise.resolve(props.onRename(path, name)).then(function (result) {
        if (result && result.ok === true) setRenamePrompt(null);
      });
    }

    function confirmRemoveNow() {
      if (removeConfirm === null || removeBusy === true) return;
      var paths = removeConfirm.paths.slice();
      setRemoveBusy(true);
      void Promise.resolve(props.onRemove(paths)).then(function (result) {
        setRemoveBusy(false);
        setRemoveConfirm(null);
        if (result && result.ok === true) setSelectedPaths([]);
      });
    }

    function moreItems() {
      return [
        { id: "more:collapse", label: t("file.bar.collapse") },
        { id: "more:sep", separator: true },
        { id: "more:case", label: t("search.case"), checked: prefs.search.caseSensitive === true },
        { id: "more:regex", label: t("search.regex"), checked: prefs.search.regex === true },
      ];
    }

    function onMoreSelect(id) {
      setMoreMenu(null);
      if (id === "more:collapse") {
        setTabs(function (prev) { return State.setFileBarCollapsed(prev, true); });
        return;
      }
      if (id === "more:case") {
        updateSearchPref({ caseSensitive: prefs.search.caseSensitive !== true });
        return;
      }
      if (id === "more:regex") {
        updateSearchPref({ regex: prefs.search.regex !== true });
      }
    }

    var fileNameInput = h("input", {
      id: "searchInput",
      className: "wsr-input wsr-filebarInput",
      type: "text",
      ref: searchInputRef,
      value: query,
      placeholder: prefs.search.mode === "content" ? t("search.placeholderContent") : t("search.placeholderName"),
      "aria-label": prefs.search.mode === "content" ? t("search.placeholderContent") : t("search.placeholderName"),
      onChange: function (event) { changeQuery(event.target.value); },
      onKeyDown: function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          runNow(query, prefs.search.mode, prefs.search);
        } else if (event.key === "Escape") {
          event.preventDefault();
          clearSearch();
        }
      },
    });

    var fileToolbar = h(
      "div",
      { className: "wsr-filebar", "data-mode": prefs.search.mode === "content" ? "content" : "name" },
      h(
        "div",
        { className: "wsr-filebarSearch", "data-mode": prefs.search.mode === "content" ? "content" : "name" },
        h(
          "button",
          {
            type: "button",
            className: "wsr-searchMode",
            "data-mode": prefs.search.mode === "content" ? "content" : "name",
            "aria-label": t("search.modeSwitch"),
            title: t("search.modeSwitch"),
            onClick: function () {
              switchMode(prefs.search.mode === "content" ? "name" : "content");
            },
          },
          h(Icon, { name: prefs.search.mode === "content" ? "changes" : "file", size: 11 }),
          h(
            "span",
            { className: "wsr-searchModeText" },
            prefs.search.mode === "content" ? t("search.modeContent") : t("search.modeName"),
          ),
        ),
        h(
          "div",
          { className: "wsr-searchInputRow" },
          fileNameInput,
          query !== ""
            ? h(
                "button",
                {
                  type: "button",
                  className: "wsr-iconBtn wsr-searchClear",
                  "aria-label": t("search.clear"),
                  title: t("search.clear"),
                  onClick: clearSearch,
                },
                h(Icon, { name: "close", size: 11 }),
              )
            : null,
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn wsr-findOpt",
              "data-pressed": prefs.search.caseSensitive === true ? "true" : undefined,
              "aria-pressed": prefs.search.caseSensitive === true,
              "aria-label": t("file.find.matchCase"),
              title: t("file.find.matchCase"),
              onClick: function () { updateSearchPref({ caseSensitive: prefs.search.caseSensitive !== true }); },
            },
            "Aa",
          ),
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn wsr-findOpt",
              "data-pressed": prefs.search.regex === true ? "true" : undefined,
              "aria-pressed": prefs.search.regex === true,
              "aria-label": t("file.find.regex"),
              title: t("file.find.regex"),
              onClick: function () { updateSearchPref({ regex: prefs.search.regex !== true }); },
            },
            ".*",
          ),
          h(
            Button,
            {
              variant: "subtle",
              size: "sm",
              "aria-label": t("search.submit"),
              title: t("search.submit"),
              onClick: function () { runNow(query, prefs.search.mode, prefs.search); },
            },
            h(Icon, { name: "search", size: 12 }),
          ),
          h(
            Button,
            {
              variant: "ghost",
              size: "sm",
              "data-pressed": filtersOpen ? "true" : undefined,
              "aria-label": t("search.filter"),
              title: t("search.filter"),
              onClick: function () { setFiltersOpen(function (value) { return !value; }); },
            },
            h(Icon, { name: "filter", size: 12 }),
          ),
          presetButton,
        ),
      ),
      h(
        "div",
        { className: "wsr-filebarActions" },
        h(
          "button",
          {
            type: "button",
            ref: treeToggleRef,
            className: "wsr-iconBtn wsr-filebarTreeToggle",
            "data-pressed": treeShown === true ? "true" : undefined,
            "aria-pressed": treeShown === true ? "true" : "false",
            "aria-label": treeShown === true ? t("file.tree.hide") : t("file.tree.show"),
            title: treeShown === true ? t("file.tree.hide") : t("file.tree.show"),
            disabled: narrowFiles === true && narrowCanShowFile !== true,
            onClick: toggleTreePane,
          },
          h(Icon, { name: "panel", size: 13 }),
        ),
        h(
          "div",
          { className: "wsr-filebarSecondary" },
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn wsr-filebarToggle",
              "aria-label": t("file.bar.collapse"),
              title: t("file.bar.collapse"),
              "aria-expanded": "true",
              onClick: function () { setTabs(function (prev) { return State.setFileBarCollapsed(prev, true); }); },
            },
            h(Icon, { name: "chevronUp", size: 13 }),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn wsr-filebarMore",
            "aria-label": t("file.more.label"),
            title: t("file.more.label"),
            "aria-haspopup": "menu",
            onClick: function (event) {
              var rect = event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === "function"
                ? event.currentTarget.getBoundingClientRect()
                : null;
              setMoreMenu(rect ? { x: rect.left, y: rect.bottom + 2 } : { x: 80, y: 120 });
            },
          },
          "⋯",
        ),
      ),
    );

    var collapsedBar = h(
      "button",
      {
        type: "button",
        className: "wsr-filebarHandle",
        "aria-expanded": "false",
        "aria-label": t("file.bar.expand"),
        title: t("file.bar.expand"),
        onClick: function () { setTabs(function (prev) { return State.setFileBarCollapsed(prev, false); }); },
      },
      h(Icon, { name: "chevronDown", size: 12 }),
      h("span", null, t("file.bar.expandShort")),
    );

    var treeHead = showSearch === true ? null : h(
      "div",
      { className: "wsr-treeHead" },
      h("div", { className: "wsr-paneTitle" }, h(Icon, { name: "folder", size: 12 }), t("tree.title")),
      h(
        "div",
        { className: "wsr-treeHeadActions" },
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("file.new.file"),
            title: t("file.new.file"),
            onClick: function () { promptCreate("file", targetDir); },
          },
          h(Icon, { name: "plus", size: 13 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("file.new.folder"),
            title: t("file.new.folder"),
            onClick: function () { promptCreate("folder", targetDir); },
          },
          h(Icon, { name: "folder", size: 13 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("tree.collapseAll"),
            title: t("tree.collapseAll"),
            onClick: function () { setTabs(function (prev) { return State.setExpanded(prev, []); }); },
          },
          h(Icon, { name: "chevronsLeft", size: 13 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn",
            "aria-label": t("tree.refresh"),
            title: t("tree.refresh"),
            disabled: refreshing === true,
            onClick: function () { void refreshTree(); },
          },
          h(Icon, { name: "refresh", size: 13 }),
        ),
      ),
    );

    return h(
      React.Fragment,
      null,
      tabs.fileBarCollapsed === true ? collapsedBar : fileToolbar,
      filterPanel,
      h(
        "div",
        {
          className: "wsr-main",
          "data-narrow-view": narrowFiles === true ? (narrowTreeVisible === true ? "tree" : "content") : undefined,
        },
        h(
          "aside",
          {
            className: "wsr-treePane",
            ref: treePaneRef,
            "data-hidden": treeShown === true ? undefined : "true",
          },
          treeHead,
          treeBody,
        ),
        props.content || null,
      ),
      replaceConfirm !== null
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: t("search.replaceTitle"),
            message: tf(t, "search.replaceMessage", {
              files: String(replaceConfirm.files),
              count: String(replaceConfirm.count),
              sample: replaceConfirm.sample,
            }),
            busy: replaceBusy,
            onCancel: function () { if (replaceBusy !== true) setReplaceConfirm(null); },
            actions: [
              { label: t("dialog.cancel"), onClick: function () { if (replaceBusy !== true) setReplaceConfirm(null); } },
              { tone: "danger", label: t("dialog.replace"), onClick: function () { void runWorkspaceReplace(); } },
            ],
          })
        : null,
      moreMenu !== null
        ? h(ContextMenu, {
            open: true,
            x: moreMenu.x,
            y: moreMenu.y,
            items: moreItems(),
            onClose: function () { setMoreMenu(null); },
            onSelect: onMoreSelect,
          })
        : null,
      treeMenu !== null
        ? h(ContextMenu, {
            open: true,
            x: treeMenu.x,
            y: treeMenu.y,
            items: treeMenuItems(),
            onClose: function () { setTreeMenu(null); },
            onSelect: onTreeMenuSelect,
          })
        : null,
      presetMenu !== null
        ? h(ContextMenu, {
            open: true,
            x: presetMenu.x,
            y: presetMenu.y,
            items: presetItems(),
            onClose: function () { setPresetMenu(null); },
            onSelect: onPresetSelect,
          })
        : null,
      presetDelete !== null
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: t("search.preset.deleteTitle"),
            message: tf(t, "search.preset.deleteMessage", { name: presetDelete }),
            onCancel: function () { setPresetDelete(null); },
            actions: [
              { label: t("dialog.cancel"), onClick: function () { setPresetDelete(null); } },
              {
                tone: "danger",
                label: t("search.preset.deleteAction"),
                onClick: function () {
                  var name = presetDelete;
                  var nextPresets = prefsRef.current.searchPresets.filter(function (preset) { return preset.name !== name; });
                  commitPrefs({ searchPresets: nextPresets });
                  prefsRef.current = Object.assign({}, prefsRef.current, { searchPresets: nextPresets });
                  setPresetDelete(null);
                  setStatus({ text: tf(t, "search.preset.deleted", { name: name }), tone: "" });
                },
              },
            ],
          })
        : null,
      presetPrompt !== null
        ? h(PromptDialog, {
            t: t,
            title: presetPrompt.title,
            placeholder: presetPrompt.placeholder,
            initialValue: presetPrompt.initialValue,
            onCancel: function () { setPresetPrompt(null); },
            onSubmit: savePreset,
          })
        : null,
      createPrompt !== null
        ? h(PromptDialog, {
            t: t,
            title: createPrompt.title,
            placeholder: createPrompt.placeholder,
            initialValue: "",
            onCancel: function () { setCreatePrompt(null); },
            onSubmit: submitCreatePrompt,
          })
        : null,
      renamePrompt !== null
        ? h(PromptDialog, {
            t: t,
            title: t("file.rename.title"),
            placeholder: t("file.rename.placeholder"),
            initialValue: renamePrompt.name,
            onCancel: function () { setRenamePrompt(null); },
            onSubmit: submitRenamePrompt,
          })
        : null,
      removeConfirm !== null
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: removeConfirm.paths.length > 1 ? t("file.removeMany.title") : t("file.remove.title"),
            message: removeConfirm.paths.length > 1
              ? tf(t, "file.removeMany.message", { count: String(removeConfirm.paths.length) })
              : tf(t, "file.remove.message", { name: Api.baseName(removeConfirm.paths[0] || "") }),
            busy: removeBusy === true,
            onCancel: function () { if (removeBusy !== true) setRemoveConfirm(null); },
            actions: [
              { label: t("dialog.cancel"), onClick: function () { if (removeBusy !== true) setRemoveConfirm(null); } },
              { tone: "danger", label: t("file.remove.confirm"), onClick: confirmRemoveNow },
            ],
          })
        : null,
    );
  }

  /* ------------------------------------------------------------------ *
   * Workbench (per workspace)                                             *
   * ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ *
   * Terminal page (L2 Phase 4): xterm in the standalone UI, host PTY      *
   * service bridged through the DSH thin shell (`webTerminals`).          *
   * ------------------------------------------------------------------ */

  function TerminalTabBody(props) {
    var t = typeof props.t === "function" ? props.t : function (key) { return key; };
    var row = props.row;
    var screenRef = useRef(null);
    var termRef = useRef(null);
    var fitRef = useRef(null);
    var lastRevisionRef = useRef(0);
    var wroteScreenRef = useRef(false);
    var resyncedRef = useRef(false);
    var focusedRef = useRef(false);
    var stateSource = terminalStateSourceFor(row.key);
    var hostState = State.useSource(stateSource, function (value) { return value; });
    var runtimeErrorPair = useState("");
    var runtimeError = runtimeErrorPair[0];
    var setRuntimeError = runtimeErrorPair[1];

    useEffect(function () {
      if (!embeddedShell) return undefined;
      if (typeof row.sessionId !== "string" || row.sessionId === "") return undefined;
      if (typeof row.contentId !== "string" || row.contentId === "") return undefined;
      lastRevisionRef.current = 0;
      wroteScreenRef.current = false;
      resyncedRef.current = false;
      focusedRef.current = false;
      stateSource.set(null);
      postToShell("wsr:term-open", {
        key: row.key,
        sessionId: row.sessionId,
        contentId: row.contentId,
        terminalId: typeof row.terminalId === "string" && row.terminalId !== "" ? row.terminalId : undefined,
      });
      return function () {
        postToShell("wsr:term-release", { key: row.key });
      };
    }, [row.key, row.sessionId, row.contentId, row.terminalId]);

    useEffect(function () {
      if (!embeddedShell) return undefined;
      var alive = true;
      var term = null;
      var fit = null;
      var unsubscribe = null;
      var observer = null;
      var fitRaf = 0;
      var source = terminalStateSourceFor(row.key);
      setRuntimeError("");

      function scheduleFit() {
        if (!alive || term === null || fit === null || fitRaf !== 0) return;
        fitRaf = window.requestAnimationFrame(function () {
          fitRaf = 0;
          if (!alive || term === null || fit === null) return;
          terminalFit(term, fit, source.getSnapshot(), row.key);
        });
      }

      function applyState(state) {
        if (!alive || term === null || !state) return;
        var render = state.render;
        if (render && typeof render.revision === "number" && render.revision > lastRevisionRef.current && render.frame) {
          lastRevisionRef.current = render.revision;
          var frame = render.frame;
          try {
            if (frame.type === "snapshot") {
              wroteScreenRef.current = true;
              term.reset();
              if (frame.info && typeof frame.info.cols === "number" && typeof frame.info.rows === "number") {
                term.resize(frame.info.cols, frame.info.rows);
              }
              term.write(String(frame.screen || ""), function () {
                postToShell("wsr:term-ack", { key: row.key, revision: render.revision });
              });
            } else if (frame.type === "output") {
              if (wroteScreenRef.current !== true && resyncedRef.current !== true) {
                resyncedRef.current = true;
                postToShell("wsr:term-connect", { key: row.key });
              }
              term.write(String(frame.data || ""), function () {
                postToShell("wsr:term-ack", { key: row.key, revision: render.revision });
              });
            } else {
              postToShell("wsr:term-ack", { key: row.key, revision: render.revision });
            }
          } catch (_writeFailed) {
            postToShell("wsr:term-ack", { key: row.key, revision: render.revision });
          }
        }
        var writable = state.writable === true;
        try {
          if (term.options && term.options.disableStdin === writable) term.options.disableStdin = writable !== true;
        } catch (_optionsUnavailable) {
          /* options are best effort */
        }
        if (state.phase === "connected" && writable && focusedRef.current !== true) {
          focusedRef.current = true;
          try {
            term.focus();
          } catch (_focusUnavailable) {
            /* focus is cosmetic */
          }
        }
        if (state.phase === "connected" && writable) scheduleFit();
      }

      loadTerminalRuntime()
        .then(function (runtime) {
          if (!alive) return;
          var screen = screenRef.current;
          if (!screen) return;
          try {
            term = new runtime.Terminal({
              cursorBlink: true,
              fontFamily: terminalFontStack(screen),
              fontSize: 12,
              lineHeight: 1.2,
              scrollback: 1000,
              theme: terminalThemeOf(screen),
            });
            fit = new runtime.FitAddon();
            term.loadAddon(fit);
            term.open(screen);
          } catch (error) {
            setRuntimeError(Api.errorMessage(error) || "terminal runtime failed");
            return;
          }
          termRef.current = term;
          fitRef.current = fit;
          term.onData(function (data) {
            postToShell("wsr:term-write", { key: row.key, data: data });
          });
          if (typeof source.subscribe === "function") {
            unsubscribe = source.subscribe(function () {
              applyState(source.getSnapshot());
            });
          }
          applyState(source.getSnapshot());
          if (typeof ResizeObserver === "function") {
            var lastWidth = -1;
            var lastHeight = -1;
            observer = new ResizeObserver(function (entries) {
              var rect = entries && entries[0] && entries[0].contentRect;
              var width = rect ? Math.round(rect.width) : -1;
              var height = rect ? Math.round(rect.height) : -1;
              if (width === lastWidth && height === lastHeight) return;
              lastWidth = width;
              lastHeight = height;
              scheduleFit();
            });
            observer.observe(screen);
          } else {
            window.addEventListener("resize", scheduleFit);
          }
        })
        .catch(function (error) {
          if (!alive) return;
          setRuntimeError(Api.errorMessage(error) || "terminal runtime failed");
        });

      return function () {
        alive = false;
        if (fitRaf !== 0) {
          try {
            window.cancelAnimationFrame(fitRaf);
          } catch (_cancelUnavailable) {
            /* ignore */
          }
          fitRaf = 0;
        }
        if (unsubscribe !== null) {
          try {
            unsubscribe();
          } catch (_unsubscribeFailed) {
            /* ignore */
          }
        }
        if (observer !== null) {
          try {
            observer.disconnect();
          } catch (_disconnectFailed) {
            /* ignore */
          }
        } else {
          window.removeEventListener("resize", scheduleFit);
        }
        if (term !== null) {
          try {
            term.dispose();
          } catch (_disposeFailed) {
            /* ignore */
          }
        }
        termRef.current = null;
        fitRef.current = null;
      };
    }, [row.key]);

    var writable = hostState !== null && hostState !== undefined && hostState.writable === true;
    var phase = hostState !== null && hostState !== undefined ? hostState.phase : undefined;
    var info = hostState !== null && hostState !== undefined ? hostState.info : undefined;
    var ended = info !== undefined && info !== null && info.state === "exited";
    var missing = hostState !== null && hostState !== undefined && hostState.issue === "missingTerminal";
    var retry = phase === "failed" || phase === "disconnected";
    var rowLabel = row.name || t("tab.terminal");
    var statusText = terminalStatusText(t, hostState);
    var notice = "";
    if (runtimeError !== "") notice = tf(t, "terminal.failedDetail", { message: runtimeError });
    else if (hostState && hostState.issue === "inputFull") notice = t("terminal.inputFull");
    else if (hostState && hostState.phase === "failed" && hostState.error) notice = tf(t, "terminal.failedDetail", { message: hostState.error });
    function reconnect() {
      if (phase === "disconnected") postToShell("wsr:term-connect", { key: row.key });
      else postToShell("wsr:term-refresh", { key: row.key });
    }
    return h(
      "div",
      { className: "wsr-term", "data-status": phase || "", "data-terminal-key": row.key },
      h(
        "div",
        { className: "wsr-termBar" },
        h("span", { className: "wsr-termTitle", title: rowLabel }, rowLabel),
        statusText !== "" ? h("span", { className: "wsr-termStatus", title: statusText }, statusText) : null,
        (missing || ended) && typeof props.onNewTerminal === "function"
          ? h(
              "button",
              { type: "button", className: "wsr-inlineBtnGhost", "data-terminal-new-inline": true, onClick: props.onNewTerminal },
              t("terminal.new"),
            )
          : null,
        retry
          ? h(
              "button",
              { type: "button", className: "wsr-inlineBtnGhost", "data-terminal-retry": true, onClick: reconnect },
              phase === "disconnected" ? t("terminal.reconnect") : t("terminal.retry"),
            )
          : null,
        phase === "connected" && info && info.state === "running" && !writable
          ? h(
              "button",
              { type: "button", className: "wsr-inlineBtnGhost", "data-terminal-control": true, onClick: function () { postToShell("wsr:term-connect", { key: row.key }); } },
              t("terminal.control"),
            )
          : null,
      ),
      notice !== "" ? h("div", { className: "wsr-termNotice", role: "alert" }, notice) : null,
      h("div", { className: "wsr-termScreen", ref: screenRef }),
    );
  }

  function TerminalPage(props) {
    var t = typeof props.t === "function" ? props.t : function (key) { return key; };
    var tabs = props.tabs;
    var setTabs = props.setTabs;
    var requestClose = typeof props.requestClose === "function" ? props.requestClose : function () {};
    var shellContext = props.shellContext || null;
    var carrier = shellContext && typeof shellContext.activeSessionId === "string" ? shellContext.activeSessionId : "";
    var recoveredPair = useState([]);
    var recovered = recoveredPair[0];
    var setRecovered = recoveredPair[1];
    var recoverErrorPair = useState("");
    var recoverError = recoverErrorPair[0];
    var setRecoverError = recoverErrorPair[1];
    var recoveringPair = useState(false);
    var recovering = recoveringPair[0];
    var setRecovering = recoveringPair[1];
    var tickPair = useState(0);
    var recoverTick = tickPair[0];
    var setRecoverTick = tickPair[1];

    var terminalRows = [];
    for (var index = 0; index < tabs.instances.length; index += 1) {
      if (tabs.instances[index].type === "terminal") terminalRows.push(tabs.instances[index]);
    }
    var activeRow = null;
    for (var activeIndex = 0; activeIndex < terminalRows.length; activeIndex += 1) {
      if (terminalRows[activeIndex].key === tabs.activeTerminalKey) {
        activeRow = terminalRows[activeIndex];
        break;
      }
    }
    if (activeRow === null && terminalRows.length > 0) activeRow = terminalRows[terminalRows.length - 1];

    useEffect(function () {
      var alive = true;
      if (!embeddedShell) {
        setRecovered([]);
        setRecoverError("");
        setRecovering(false);
        return undefined;
      }
      if (carrier === "") {
        setRecovered([]);
        setRecoverError("no-session");
        setRecovering(false);
        return undefined;
      }
      setRecovering(true);
      setRecoverError("");
      requestTerminalRecover(carrier).then(function (payload) {
        if (!alive) return;
        setRecovering(false);
        if (payload && payload.ok === true && Array.isArray(payload.terminals)) {
          setRecovered(payload.terminals.filter(function (info) { return info && typeof info.id === "string" && info.id !== ""; }));
        } else {
          setRecovered([]);
          setRecoverError(payload && typeof payload.error === "string" && payload.error !== "" ? payload.error : "failed");
        }
      });
      return function () {
        alive = false;
      };
    }, [carrier, recoverTick]);

    function newTerminal() {
      if (!embeddedShell || carrier === "") return;
      setTabs(function (prev) {
        return State.openTerminalInstance(prev, { sessionId: carrier, name: t("tab.terminal") });
      });
    }

    function attachTerminal(info) {
      if (!embeddedShell || carrier === "") return;
      setTabs(function (prev) {
        return State.attachTerminalInstance(prev, carrier, info);
      });
    }

    var stateLabel = function (info) {
      if (!info) return "";
      if (info.state === "running") return t("terminal.state.running");
      if (info.state === "exited") return t("terminal.state.exited");
      return t("terminal.state.failed");
    };

    var landing = null;
    if (!embeddedShell) {
      landing = h(
        "div",
        { className: "wsr-empty wsr-placeholder wsr-termEmpty", "data-terminal-direct": true },
        h(Icon, { name: "terminal", size: 24 }),
        h("p", null, t("terminal.directUnsupported")),
      );
    } else if (carrier === "") {
      landing = h(
        "div",
        { className: "wsr-empty wsr-placeholder wsr-termEmpty", "data-terminal-no-session": true },
        h(Icon, { name: "terminal", size: 24 }),
        h("p", null, t("terminal.noSession")),
      );
    } else {
      landing = h(
        "div",
        { className: "wsr-termEmpty" },
        h("div", { className: "wsr-termEmptyTitle" }, t("tab.terminal")),
        h("div", { className: "wsr-termEmptyText" }, t("terminal.landing")),
        recovered !== null && recovered.length > 0
          ? h(
              "div",
              { className: "wsr-termList" },
              h("div", { className: "wsr-termListTitle" }, t("terminal.existing")),
              recovered.map(function (info) {
                var meta = [stateLabel(info), typeof info.cwd === "string" ? info.cwd : ""].filter(function (part) { return part !== ""; }).join(" · ");
                return h(
                  "div",
                  { key: info.id, className: "wsr-termRow" },
                  h(
                    "div",
                    { className: "wsr-termRowMain" },
                    h("span", { className: "wsr-termRowTitle", title: info.title || info.id }, info.title || info.id),
                    h("span", { className: "wsr-termRowMeta" }, meta),
                  ),
                  h(
                    "button",
                    { type: "button", className: "wsr-inlineBtnGhost", "data-terminal-attach": true, onClick: function () { attachTerminal(info); } },
                    t("terminal.attach"),
                  ),
                );
              }),
            )
          : null,
        recovering
          ? h("div", { className: "wsr-termNotice" }, t("terminal.loadingList"))
          : null,
        recoverError !== "" && recoverError !== "no-session"
          ? h(
              "div",
              { className: "wsr-termNotice", role: "alert", "data-terminal-recover-error": true },
              recoverError === "unavailable"
                ? t("terminal.unavailable")
                : tf(t, "terminal.failedDetail", { message: recoverError }),
            )
          : null,
        h(
          "div",
          { className: "wsr-termActions" },
          h(
            Button,
            { variant: "primary", size: "sm", "data-terminal-new": true, onClick: newTerminal },
            t("terminal.new"),
          ),
          h(
            Button,
            { variant: "ghost", size: "sm", "data-terminal-recover": true, onClick: function () { setRecoverTick(function (value) { return value + 1; }); } },
            t("terminal.refreshList"),
          ),
        ),
      );
    }

    return h(
      "section",
      { className: "wsr-terminalPage", "data-terminal-page": true },
      h(
        "div",
        { className: "wsr-termHead" },
        h(
          "div",
          { className: "wsr-termHeadMain" },
          h("div", { className: "wsr-termPageTitle" }, t("tab.terminal")),
          h("div", { className: "wsr-termPageHint" }, t("terminal.landing")),
        ),
        h(
          Button,
          {
            variant: "primary",
            size: "sm",
            "data-terminal-new": true,
            disabled: !embeddedShell || carrier === "",
            onClick: newTerminal,
          },
          t("terminal.new"),
        ),
      ),
      terminalRows.length > 0
        ? h(
            "div",
            { className: "wsr-tabStrip", role: "tablist", "aria-label": t("tab.terminal") },
            terminalRows.map(function (row) {
              var isActive = activeRow !== null && row.key === activeRow.key;
              return h(
                "div",
                {
                  key: row.key,
                  className: "wsr-tab" + (isActive ? " active" : ""),
                  "data-terminal-tab": row.key,
                },
                h(
                  "button",
                  {
                    type: "button",
                    role: "tab",
                    "aria-selected": isActive ? "true" : "false",
                    className: "wsr-tabButton",
                    title: row.name || row.path,
                    onClick: function () {
                      setTabs(function (prev) { return State.activateInstance(prev, row.key); });
                    },
                  },
                  h(Icon, { name: "terminal", size: 12 }),
                  h("span", { className: "wsr-tabName" }, row.name || t("tab.terminal")),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-tabClose",
                    "aria-label": t("tab.close") + " " + (row.name || t("tab.terminal")),
                    title: t("tab.close"),
                    onClick: function (event) {
                      event.stopPropagation();
                      requestClose(row.key);
                    },
                  },
                  h(Icon, { name: "close", size: 10 }),
                ),
              );
            }),
          )
        : null,
      terminalRows.length > 0 && activeRow !== null
        ? h(TerminalTabBody, {
            key: activeRow.key,
            t: t,
            row: activeRow,
            onNewTerminal: newTerminal,
          })
        : landing,
    );
  }

  function Workbench(props) {
    var client = props.client;
    var workspace = props.workspace;
    var workspaces = props.workspaces;
    var workspaceId = workspace.id;
    var sessionId = workspace.sessionId || workspace.id;
    var t = props.t;
    var prefs = props.prefs;
    var commitPrefs = props.commitPrefs;
    var setStatus = props.setStatus;
    var status = props.status;
    var onSelectWorkspace = props.onSelectWorkspace;
    var shellContext = props.shellContext || null;
    var narrowTopbar = props.narrowTopbar === true;
    var narrowFilesPair = useState(function () {
      return typeof window.matchMedia === "function" ? window.matchMedia(NARROW_FILES_QUERY).matches === true : false;
    });
    var narrowFiles = narrowFilesPair[0];
    var setNarrowFiles = narrowFilesPair[1];
    var narrowTreePair = useState(false);
    var narrowTreeOpen = narrowTreePair[0];
    var setNarrowTreeOpen = narrowTreePair[1];

    var persisted = State.readPersisted(workspaceId);
    var persistedTabs = persisted !== null ? persisted.tabs : State.normalizeTabs(null);
    var tabsPair = useState(function () {
      var initial = Object.assign({}, persistedTabs);
      delete initial.search;
      return initial;
    });
    var tabs = tabsPair[0];
    var setTabs = tabsPair[1];
    var tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    var searchPair = useState(function () { return persistedTabs.search; });
    var search = searchPair[0];
    var setSearch = searchPair[1];
    var searchRef = useRef(search);
    searchRef.current = search;

    var levelsPair = useState({});
    var levels = levelsPair[0];
    var setLevels = levelsPair[1];
    var levelsRef = useRef(levels);
    levelsRef.current = levels;
    var treeSeqRef = useRef(new Map());
    var refreshSeqRef = useRef(0);

    var refreshingPair = useState(false);
    var refreshing = refreshingPair[0];
    var setRefreshing = refreshingPair[1];
    var reloadTickPair = useState(0);
    var reloadTick = reloadTickPair[0];
    var setReloadTick = reloadTickPair[1];
    var dirtyKeysPair = useState(new Set());
    var dirtyKeys = dirtyKeysPair[0];
    var setDirtyKeys = dirtyKeysPair[1];
    var dirtyKeysRef = useRef(dirtyKeys);
    dirtyKeysRef.current = dirtyKeys;
    var draftStoreRef = useRef(new Map());
    var saveHandlersRef = useRef(new Map());

    var gitPair = useState({ loading: true, status: null, error: "" });
    var git = gitPair[0];
    var setGit = gitPair[1];
    var gitSeqRef = useRef(0);
    var gitTimersRef = useRef(new Map());
    var [gitRevision, setGitRevision] = React.useState(0);
    var gitTimerRef = useRef(null);

    var settingsPair = useState(false);
    var settingsOpen = settingsPair[0];
    var setSettingsOpen = settingsPair[1];
    var closeConfirmPair = useState(null);
    var closeConfirmKey = closeConfirmPair[0];
    var setCloseConfirmKey = closeConfirmPair[1];
    var closeBusyPair = useState(false);
    var closeBusy = closeBusyPair[0];
    var setCloseBusy = closeBusyPair[1];
    var terminalClosePair = useState(null);
    var terminalCloseKey = terminalClosePair[0];
    var setTerminalCloseKey = terminalClosePair[1];
    var closeManyConfirmPair = useState(null);
    var closeManyConfirm = closeManyConfirmPair[0];
    var setCloseManyConfirm = closeManyConfirmPair[1];
    var tabMenuPair = useState(null);
    var tabMenu = tabMenuPair[0];
    var setTabMenu = tabMenuPair[1];
    var dropTargetPair = useState(null);
    var dropTarget = dropTargetPair[0];
    var setDropTarget = dropTargetPair[1];
    var splitRef = useRef(null);
    var splitDragCleanupRef = useRef(null);
    var settingsOpenRef = useRef(settingsOpen);
    settingsOpenRef.current = settingsOpen;
    var prefsRef = useRef(prefs);
    prefsRef.current = prefs;
    var gitRef = useRef(git);
    gitRef.current = git;
    var tabStripRef = useRef(null);
    var tabStripMorePair = useState(null);
    var tabStripMore = tabStripMorePair[0];
    var setTabStripMore = tabStripMorePair[1];
    var topMenuPair = useState(null);
    var topMenu = topMenuPair[0];
    var setTopMenu = topMenuPair[1];
    var tabMenuVcsPair = useState(null);
    var tabMenuVcs = tabMenuVcsPair[0];
    var setTabMenuVcs = tabMenuVcsPair[1];
    var tabMenuProbeRef = useRef(0);
    var changesFocusPair = useState(null);
    var changesFocus = changesFocusPair[0];
    var setChangesFocus = changesFocusPair[1];
    var changesFocusSeqRef = useRef(0);

    useEffect(function () {
      if (typeof window.matchMedia !== "function") return undefined;
      var query = window.matchMedia(NARROW_FILES_QUERY);
      function onChange(event) { setNarrowFiles(event.matches === true); }
      setNarrowFiles(query.matches === true);
      if (typeof query.addEventListener === "function") query.addEventListener("change", onChange);
      else if (typeof query.addListener === "function") query.addListener(onChange);
      return function () {
        if (typeof query.removeEventListener === "function") query.removeEventListener("change", onChange);
        else if (typeof query.removeListener === "function") query.removeListener(onChange);
      };
    }, []);

    useEffect(function () {
      void loadVcsTools(client);
    }, [client]);

    var hiddenTypesKey = Array.isArray(prefs.hiddenTypes) ? prefs.hiddenTypes.join("\u0000") : "";
    useEffect(function () {
      var resolved = State.resolveActiveType(tabsRef.current.activeType, prefsRef.current);
      if (resolved !== tabsRef.current.activeType) {
        setTabs(function (prev) { return State.setActiveType(prev, resolved); });
      }
    }, [hiddenTypesKey]);

    useEffect(function () {
      if (!props.shellEvent || props.shellEvent.type !== "open-file") return;
      openShellFile(props.shellEvent.payload || {});
    }, [props.shellEvent && props.shellEvent.seq]);

    useEffect(function () {
      var ev = props.shellEvent;
      if (!ev) return;
      if (ev.type === "float-detached") {
        var detached = ev.payload || {};
        var request = pendingFloatDetach[detached.requestId];
        if (request === undefined) return;
        delete pendingFloatDetach[detached.requestId];
        if (request.workspaceId === workspaceId) detachTabNow(request.key);
        return;
      }
      if (ev.type === "float-detach-rejected") {
        var rejected = ev.payload || {};
        if (pendingFloatDetach[rejected.requestId] !== undefined) delete pendingFloatDetach[rejected.requestId];
        setStatus({ text: t("tab.floatFailed"), tone: "error" });
        return;
      }
      if (ev.type === "float-drop") {
        if (ev.seq <= lastFloatDropSeq) return;
        var drop = ev.payload || {};
        if (typeof drop.workspaceId === "string" && drop.workspaceId !== "" && drop.workspaceId !== workspaceId) return;
        lastFloatDropSeq = ev.seq;
        var targetRow = tabsRef.current.instances.find(function (item) {
          return item.key === drop.key && item.type === "file";
        });
        if (targetRow !== undefined) {
          requestFloatTab(targetRow, { x: drop.x, y: drop.y });
        }
        return;
      }
      if (ev.type === "float-restore") {
        if (ev.seq <= lastFloatRestoreSeq) return;
        var restore = ev.payload || {};
        if (typeof restore.workspaceId === "string" && restore.workspaceId !== "" && restore.workspaceId !== workspaceId) return;
        lastFloatRestoreSeq = ev.seq;
        restoreFloatTab(restore);
      }
    }, [props.shellEvent && props.shellEvent.seq, workspaceId]);

    function persistWorkspaceSnapshot() {
      // Persist a bounded copy of the search state: huge streaming results
      // stay in memory for the UI, but serializing them synchronously would
      // block interaction and overflow localStorage / the shell sync cap.
      var persistedSearch = typeof State.persistableSearchState === "function"
        ? State.persistableSearchState(searchRef.current)
        : searchRef.current;
      var snapshot = Object.assign({}, tabsRef.current, { search: persistedSearch });
      State.writePersisted(workspaceId, snapshot);
      postToShell("wsr:persist-workspace", { workspaceId: workspaceId, tabs: snapshot });
    }

    useEffect(function () {
      persistWorkspaceSnapshot();
    }, [workspaceId, tabs]);

    // Persist search on query/mode transitions and when a run settles. While
    // streaming, only groups/totalHits grow (the keys below stay unchanged),
    // so a huge scan does not write the workspace on every flush.
    useEffect(function () {
      persistWorkspaceSnapshot();
    }, [workspaceId, search.query, search.mode, search.state, search.running]);

    useEffect(function () {
      State.diagWrite({ workspaceId: workspaceId, bootAt: Date.now() });
    }, [workspaceId]);

    function loadDir(dir, options) {
      var opts = options || {};
      var currentSeq = (treeSeqRef.current.get(dir) || 0) + 1;
      treeSeqRef.current.set(dir, currentSeq);
      setLevels(function (prev) {
        var current = prev[dir];
        var keepEntries = current && Array.isArray(current.entries) ? current.entries : [];
        if (opts.silent === true && current && current.status === "ready") {
          return prev;
        }
        var next = Object.assign({}, prev);
        next[dir] = { status: "loading", entries: keepEntries, error: "" };
        return next;
      });
      return client.list(sessionId, dir)
        .then(function (payload) {
          if (treeSeqRef.current.get(dir) !== currentSeq) return { ok: true, stale: true };
          var entries = Array.isArray(payload.entries) ? payload.entries : [];
          setLevels(function (prev) {
            var next = Object.assign({}, prev);
            next[dir] = { status: "ready", entries: entries, error: "" };
            return next;
          });
          return { ok: true };
        })
        .catch(function (error) {
          if (treeSeqRef.current.get(dir) !== currentSeq) return { ok: false, stale: true, error: Api.errorMessage(error) };
          if (opts.silent === true && opts.keepEntries === true) return { ok: false, error: Api.errorMessage(error) };
          setLevels(function (prev) {
            var current = prev[dir];
            var keepEntries = current && Array.isArray(current.entries) ? current.entries : [];
            var next = Object.assign({}, prev);
            next[dir] = { status: "error", entries: keepEntries, error: Api.errorMessage(error) };
            return next;
          });
          return { ok: false, error: Api.errorMessage(error) };
        });
    }
    var loadDirLatestRef = useRef(loadDir);
    loadDirLatestRef.current = loadDir;

    function refreshGit() {
      var seq = ++gitSeqRef.current;
      setGit(function (prev) { return { loading: prev.status === null, status: prev.status, error: "" }; });
      return client.git("status", { sessionId: sessionId })
        .then(function (result) {
          if (gitSeqRef.current !== seq) return;
          setGit({ loading: false, status: result, error: "" });
          setGitRevision(function (value) { return value + 1; });
        })
        .catch(function (error) {
          if (gitSeqRef.current !== seq) return;
          setGit(function (prev) { return { loading: false, status: prev.status, error: Api.errorMessage(error) }; });
        });
    }

    function scheduleGitRefresh() {
      if (gitTimerRef.current !== null) window.clearTimeout(gitTimerRef.current);
      gitTimerRef.current = window.setTimeout(function () {
        gitTimerRef.current = null;
        void refreshGit();
      }, 250);
    }

    function scheduleDirRefresh(dir) {
      var timers = gitTimersRef.current;
      var existing = timers.get(dir);
      if (existing !== undefined) window.clearTimeout(existing);
      var timer = window.setTimeout(function () {
        timers.delete(dir);
        void loadDirLatestRef.current(dir, { force: true, silent: true, keepEntries: true });
        scheduleGitRefresh();
      }, 160);
      timers.set(dir, timer);
    }

    async function refreshTree() {
      var requestSeq = ++refreshSeqRef.current;
      var dirs = [""];
      tabsRef.current.tree.expanded.forEach(function (dir) {
        if (typeof dir === "string" && dir !== "" && dirs.indexOf(dir) === -1) dirs.push(dir);
      });
      treeSeqRef.current.forEach(function (_value, key) { if (dirs.indexOf(key) === -1) treeSeqRef.current.set(key, (treeSeqRef.current.get(key) || 0) + 1); });
      setLevels({});
      setRefreshing(true);
      setStatus({ text: t("app.loadingTree"), tone: "", busy: true });
      var results = await Promise.all(dirs.map(function (dir) {
        return loadDir(dir, { force: true, silent: true });
      }));
      if (requestSeq !== refreshSeqRef.current) return;
      setRefreshing(false);
      var failed = null;
      for (var index = 0; index < results.length; index += 1) {
        if (results[index] && results[index].ok === false && !results[index].stale) {
          failed = results[index].error || "";
          break;
        }
      }
      if (failed !== null) {
        setStatus({ text: tf(t, "app.treeFailed", { message: failed }), tone: "error" });
      } else {
        setStatus({ text: tf(t, "app.refreshed", { name: workspace.title || workspace.id }), tone: "" });
        void refreshGit();
      }
    }

    useEffect(function () {
      var alive = true;
      var initialExpanded = tabsRef.current.tree.expanded.slice();
      setLevels({});
      setStatus({ text: t("app.loadingTree"), tone: "", busy: true });
      (async function () {
        var rootResult = await loadDir("", { force: true, silent: true });
        if (!alive) return;
        if (initialExpanded.length > 0) {
          await Promise.all(initialExpanded.map(function (dir) {
            return loadDir(dir, { force: true, silent: true });
          }));
        }
        if (!alive) return;
        if (rootResult && rootResult.ok === false && !rootResult.stale) {
          setStatus({ text: tf(t, "app.treeFailed", { message: rootResult.error || "" }), tone: "error" });
        } else if (rootResult && rootResult.stale !== true) {
          setStatus({ text: tf(t, "app.connected", { name: workspace.title || workspace.id }), tone: "", steady: true });
        }
      })();
      void refreshGit();
      return function () {
        alive = false;
        refreshSeqRef.current += 1;
        gitSeqRef.current += 1;
        if (gitTimerRef.current !== null) {
          window.clearTimeout(gitTimerRef.current);
          gitTimerRef.current = null;
        }
        gitTimersRef.current.forEach(function (timer) { window.clearTimeout(timer); });
        gitTimersRef.current.clear();
      };
    }, []);

    var expandedKey = tabs.tree.expanded.join("\u0000");
    useEffect(function () {
      var controller = new AbortController();
      var cancelled = false;
      var dirs = [""];
      tabsRef.current.tree.expanded.forEach(function (dir) {
        if (typeof dir === "string" && dir !== "" && dirs.indexOf(dir) === -1) dirs.push(dir);
      });
      // One shared NDJSON watch stream for every expanded level: browsers cap
      // HTTP/1.1 connections per origin, so one long-lived stream per directory
      // would starve ordinary API requests once a few folders are open.
      client.watchDirs(sessionId, dirs, function (frame) {
        if (cancelled || controller.signal.aborted) return;
        if (!frame || frame.kind !== "change") return;
        if (typeof frame.path === "string") scheduleDirRefresh(frame.path);
      }, controller.signal).catch(function (error) {
        if (error && error.name === "AbortError") return;
        /* watch is an optional live-refresh enhancement */
      });
      return function () {
        cancelled = true;
        try { controller.abort(); } catch (_ignored) { /* already aborted */ }
      };
    }, [client, sessionId, expandedKey]);

    function setKeyDirty(key, dirty) {
      setDirtyKeys(function (prev) {
        var has = prev.has(key);
        if (dirty === true && has !== true) {
          var next = new Set(prev);
          next.add(key);
          return next;
        }
        if (dirty !== true && has === true) {
          var next = new Set(prev);
          next.delete(key);
          return next;
        }
        return prev;
      });
    }

    async function saveDraftByKey(key, info) {
      var row = info && info.row ? info.row : tabsRef.current.instances.find(function (item) { return item.key === key; });
      if (row === undefined || row === null) return { ok: false, error: "tab closed" };
      var content = info && typeof info.draft === "string" ? info.draft : "";
      var baselineMtime = info ? info.baselineMtime : undefined;
      var payload = row.external === true
        ? { token: row.token }
        : { sessionId: sessionId, path: row.path };
      try {
        var result = await client.saveText(payload, content, baselineMtime);
        var lines = physicalLines(content).length;
        var byteLength = typeof TextEncoder === "function" ? new TextEncoder().encode(content).length : content.length;
        cacheSet(cacheKeyFor(workspaceId, row), { text: content, lines: lines, bytes: byteLength });
        setKeyDirty(key, false);
        scheduleGitRefresh();
        return { ok: true, mtimeMs: result.mtimeMs };
      } catch (error) {
        if (error && error.code === "fs-conflict") {
          return { ok: false, conflict: true, error: Api.errorMessage(error) };
        }
        return { ok: false, error: Api.errorMessage(error), code: error && error.code };
      }
    }

    function safeWorkspaceRelativePath(value) {
      var text = typeof value === "string" ? value.trim() : "";
      if (text === "" || text.length > 4096) return "";
      text = text.replace(/\\/g, "/");
      if (text.charAt(0) === "/" || /^[A-Za-z]:/.test(text)) return "";
      var parts = [];
      var segments = text.split("/");
      for (var index = 0; index < segments.length; index += 1) {
        var segment = segments[index];
        if (segment === "" || segment === ".") continue;
        if (segment === ".." || /[\u0000-\u001f\u007f]/.test(segment)) return "";
        parts.push(segment);
      }
      return parts.join("/");
    }

    function safeDraggedFilePath(value) {
      var text = typeof value === "string" ? value : "";
      if (text === "" || text.length > 4096) return "";
      text = text.replace(/\\/g, "/");
      if (text.charAt(0) === "/" || /^[A-Za-z]:/.test(text)) return "";
      var parts = [];
      var segments = text.split("/");
      for (var index = 0; index < segments.length; index += 1) {
        var segment = segments[index];
        if (segment === "" || segment === ".") continue;
        if (segment === ".." || /[\u0000-\u001f\u007f]/.test(segment)) return "";
        parts.push(segment);
      }
      return parts.join("/");
    }

    function openShellFile(payload) {
      if (payload === null || payload === undefined || typeof payload !== "object") return false;
      var line = typeof payload.line === "number" && isFinite(payload.line) && payload.line > 0
        ? Math.floor(payload.line)
        : 1;
      var relative = safeWorkspaceRelativePath(payload.relativePath);
      if (relative !== "") {
        openFile(relative, line, false);
        return true;
      }
      if (typeof payload.path !== "string" || payload.path === "") return false;
      void openPathAsTab(payload.path, line);
      return true;
    }

    function openFile(path, cursorLine, newInstance) {
      var line = typeof cursorLine === "number" && cursorLine > 0 ? Math.floor(cursorLine) : 1;
      setTabs(function (prev) {
        var next = State.openFileInstance(prev, path, { cursorLine: line, newInstance: newInstance === true });
        return State.setActiveType(next, "file");
      });
      // Opening a file in the narrow layout drills down into the full-height
      // content view; it does not rewrite the wide-layout tree preference.
      setNarrowTreeOpen(false);
    }

    async function openPathAsTab(raw, cursorLine, anchor) {
      var query = String(raw || "").trim();
      if (query === "") return false;
      var line = typeof cursorLine === "number" && isFinite(cursorLine) && cursorLine > 0
        ? Math.floor(cursorLine)
        : 1;
      try {
        var payload = await client.resOpen(sessionId, query);
        if (typeof anchor === "string" && anchor !== "" && payload && typeof payload.absolutePath === "string" && payload.absolutePath !== "") {
          pendingMarkdownAnchors.set(State.fileInstanceKey(payload.absolutePath), anchor);
        }
        setTabs(function (prev) {
          return State.setActiveType(State.openExternalInstance(prev, payload, { cursorLine: line }), "file");
        });
        setNarrowTreeOpen(false);
        setStatus({ text: tf(t, "app.connected", { name: workspace.title || workspace.id }), tone: "", steady: true });
        return true;
      } catch (error) {
        var code = error && error.code ? error.code : "";
        var message = code === "is-directory" || code === "not-a-file"
          ? t("search.pathNotFile")
          : tf(t, "search.pathOpenFailed", { path: query });
        setStatus({ text: message, tone: "error" });
        return false;
      }
    }

    function onNarrowToggle(showTree) {
      setNarrowTreeOpen(showTree === true);
      setTabs(function (prev) { return State.setTreeCollapsed(prev, showTree !== true); });
    }

    function onNarrowShowTree() {
      setNarrowTreeOpen(true);
      setTabs(function (prev) { return State.setTreeCollapsed(prev, false); });
    }

    function parentDirOfPath(path) {
      var value = String(path || "");
      var at = value.lastIndexOf("/");
      return at === -1 ? "" : value.slice(0, at);
    }

    function expandAncestors(dir) {
      var expanded = new Set(tabsRef.current.tree.expanded);
      var cursor = typeof dir === "string" ? dir : "";
      while (cursor !== "") {
        expanded.add(cursor);
        cursor = parentDirOfPath(cursor);
      }
      var next = Array.from(expanded);
      if (next.length !== tabsRef.current.tree.expanded.length) {
        setTabs(function (prev) { return State.setExpanded(prev, next); });
      }
    }

    async function treeCreate(kind, dir, name) {
      try {
        var method = kind === "folder" ? "mkdir" : "createFile";
        await client.fs(method, { sessionId: sessionId, path: dir || "", name: name, content: "" });
        expandAncestors(dir || "");
        await refreshTree();
        if (dir && dir !== "") await loadDir(dir, { force: true, silent: true });
        setStatus({ text: t("file.action.done"), tone: "" });
        return { ok: true };
      } catch (error) {
        var message = Api.errorMessage(error);
        setStatus({ text: tf(t, "file.action.failed", { message: message }), tone: "error" });
        return { ok: false, error: message };
      }
    }

    async function treeRename(path, name) {
      try {
        var before = tabsRef.current;
        var result = await client.fs("rename", { sessionId: sessionId, path: path, name: name });
        var newPath = typeof result.path === "string" && result.path !== ""
          ? result.path
          : (parentDirOfPath(path) === "" ? name : parentDirOfPath(path) + "/" + name);
        var after = State.retargetInstances(before, path, newPath);
        var keyPairs = [];
        for (var index = 0; index < before.instances.length; index += 1) {
          var oldRow = before.instances[index];
          var newRow = after.instances[index];
          if (oldRow && newRow && oldRow.key !== newRow.key) keyPairs.push([oldRow.key, newRow.key]);
        }
        var nextDirty = new Set(dirtyKeysRef.current);
        for (var pairIndex = 0; pairIndex < keyPairs.length; pairIndex += 1) {
          var oldKey = keyPairs[pairIndex][0];
          var newKey = keyPairs[pairIndex][1];
          var draft = draftStoreRef.current.get(oldKey);
          if (draft !== undefined) {
            draftStoreRef.current.set(newKey, draft);
            draftStoreRef.current.delete(oldKey);
          }
          saveHandlersRef.current.delete(oldKey);
          if (nextDirty.has(oldKey)) {
            nextDirty.delete(oldKey);
            nextDirty.add(newKey);
          }
        }
        setDirtyKeys(nextDirty);
        dirtyKeysRef.current = nextDirty;
        tabsRef.current = after;
        setTabs(after);
        expandAncestors(parentDirOfPath(newPath));
        await refreshTree();
        scheduleGitRefresh();
        setStatus({ text: t("file.action.done"), tone: "" });
        return { ok: true, path: newPath };
      } catch (error) {
        var message = Api.errorMessage(error);
        setStatus({ text: tf(t, "file.action.failed", { message: message }), tone: "error" });
        return { ok: false, error: message };
      }
    }

    async function treeRemove(paths) {
      if (!Array.isArray(paths) || paths.length === 0) return { ok: true, removed: 0 };
      var removed = 0;
      var failure = "";
      for (var index = 0; index < paths.length; index += 1) {
        var path = paths[index];
        try {
          await client.fs("remove", { sessionId: sessionId, path: path });
          var before = tabsRef.current;
          var after = State.closeInstancesUnder(before, path);
          var kept = new Set(after.instances.map(function (row) { return row.key; }));
          var nextDirty = new Set(dirtyKeysRef.current);
          for (var rowIndex = 0; rowIndex < before.instances.length; rowIndex += 1) {
            var key = before.instances[rowIndex].key;
            if (kept.has(key)) continue;
            draftStoreRef.current.delete(key);
            saveHandlersRef.current.delete(key);
            nextDirty.delete(key);
          }
          setDirtyKeys(nextDirty);
          dirtyKeysRef.current = nextDirty;
          tabsRef.current = after;
          setTabs(after);
          removed += 1;
        } catch (error) {
          failure = Api.errorMessage(error);
          break;
        }
      }
      if (removed > 0) {
        await refreshTree();
        scheduleGitRefresh();
      }
      if (failure !== "") {
        setStatus({ text: tf(t, "file.action.failed", { message: failure }), tone: "error" });
        return { ok: false, removed: removed, error: failure };
      }
      setStatus({ text: tf(t, "file.removeMany.done", { count: String(removed) }), tone: "" });
      return { ok: true, removed: removed };
    }

    function openExternalPath(path, action, application) {
      var absolute = absolutePathOf(workspace, path);
      return requestShellOpenExternal(absolute, action, application).then(function (result) {
        if (result && result.ok === true) {
          setStatus({ text: t(action === "reveal" ? "file.reveal.sent" : "file.openExternal.sent"), tone: "" });
          return true;
        }
        var failure = result && typeof result.error === "string" ? result.error : "";
        var key =
          failure === "unavailable" || failure === "outside" || failure === "invalid"
            ? "file.openExternal.unavailable"
            : "file.openExternal.failed";
        setStatus({ text: t(key), tone: "error" });
        return false;
      });
    }

    async function runTortoise(tool, command, path, token) {
      try {
        await launchTortoise(client, sessionId, tool, command, path, token);
        scheduleGitRefresh();
        setStatus({ text: t("file.action.done"), tone: "" });
        return true;
      } catch (error) {
        var toolName = tool === "svn" ? "TortoiseSVN" : "TortoiseGit";
        setStatus({
          text: tf(t, "tortoise.failed", { tool: toolName, message: Api.errorMessage(error) }),
          tone: "error",
        });
        return false;
      }
    }

    function openChangesFor(path) {
      changesFocusSeqRef.current += 1;
      setChangesFocus({ path: path, seq: changesFocusSeqRef.current });
      setTabs(function (prev) { return State.setActiveType(prev, "changes"); });
      void refreshGit();
    }

    function duplicateTab(row) {
      if (!row) return;
      setTabs(function (prev) {
        var next = State.openFileInstance(prev, row.path, {
          newInstance: true,
          cursorLine: row.cursorLine,
          external: row.external === true,
          token: row.token,
          name: row.name,
        });
        return State.setActiveType(next, "file");
      });
    }

    function copyTextWithStatus(text) {
      void copiedText(text).then(function (ok) {
        setStatus({ text: ok ? t("file.copied") : t("file.copyFailed"), tone: ok ? "" : "error" });
      });
    }

    function handleFilesChanged() {
      cacheClear();
      setReloadTick(function (value) { return value + 1; });
      scheduleGitRefresh();
    }

    function requestCloseTab(key) {
      var currentRow = tabsRef.current.instances.find(function (item) { return item.key === key; });
      if (currentRow !== undefined && currentRow.type === "terminal") {
        setTerminalCloseKey(key);
        return;
      }
      if (dirtyKeysRef.current.has(key)) {
        setCloseConfirmKey(key);
        return;
      }
      closeTabNow(key);
    }

    function closeTabNow(key) {
      draftStoreRef.current.delete(key);
      setKeyDirty(key, false);
      setTabs(function (prev) { return State.closeInstance(prev, key); });
    }

    function detachTabNow(key) {
      draftStoreRef.current.delete(key);
      saveHandlersRef.current.delete(key);
      setKeyDirty(key, false);
      setTabs(function (prev) { return State.closeInstance(prev, key); });
    }

    function floatRowPayload(row) {
      return {
        key: row.key,
        type: "file",
        kind: "file",
        path: row.path,
        name: row.name,
        external: row.external === true,
        token: row.external === true && typeof row.token === "string" ? row.token : undefined,
        cursorLine: row.cursorLine,
      };
    }

    function requestFloatTab(row, drop) {
      if (!row || row.type !== "file") return;
      var key = row.key;
      var snap = draftStoreRef.current.get(key);
      var requestId = "f-" + String(Date.now()) + "-" + Math.random().toString(36).slice(2, 10);
      pendingFloatDetach[requestId] = { workspaceId: workspaceId, key: key };
      var draft = null;
      if (snap && typeof snap === "object") {
        var draftText = typeof snap.draft === "string" ? snap.draft : "";
        var baseText = typeof snap.baselineText === "string" ? snap.baselineText : "";
        draft = {
          draft: draftText,
          baselineText: baseText,
          baselineMtime: typeof snap.baselineMtime === "number" ? snap.baselineMtime : undefined,
          editing: snap.editing === true,
          dirty: dirtyKeysRef.current.has(key) || draftText !== baseText,
        };
      }
      var payload = {
        requestId: requestId,
        workspaceId: workspaceId,
        row: floatRowPayload(row),
        draft: draft,
      };
      if (
        drop &&
        typeof drop.x === "number" &&
        isFinite(drop.x) &&
        typeof drop.y === "number" &&
        isFinite(drop.y)
      ) {
        payload.drop = { x: drop.x, y: drop.y };
      }
      postToShell("wsr:float-detach-request", payload);
    }

    function restoreFloatTab(payload) {
      if (!payload || typeof payload !== "object") return;
      var rowRaw = payload.row;
      if (!rowRaw || typeof rowRaw !== "object" || typeof rowRaw.path !== "string" || rowRaw.path === "") return;
      var key = typeof rowRaw.key === "string" && rowRaw.key !== "" ? rowRaw.key : State.fileInstanceKey(rowRaw.path);
      if (tabsRef.current.instances.some(function (item) { return item.key === key; })) {
        var baseKey = key;
        var serial = 2;
        while (tabsRef.current.instances.some(function (item) { return item.key === baseKey + "#" + String(serial); })) {
          serial += 1;
        }
        key = baseKey + "#" + String(serial);
      }
      var row = {
        key: key,
        type: "file",
        kind: "file",
        path: rowRaw.path,
        external: rowRaw.external === true,
        token: rowRaw.external === true && typeof rowRaw.token === "string" ? rowRaw.token : undefined,
        name: typeof rowRaw.name === "string" && rowRaw.name !== "" ? rowRaw.name : State.baseName(rowRaw.path),
        cursorLine:
          typeof rowRaw.cursorLine === "number" && isFinite(rowRaw.cursorLine) && rowRaw.cursorLine > 0
            ? Math.floor(rowRaw.cursorLine)
            : 1,
      };
      var draft = payload.draft && typeof payload.draft === "object" ? payload.draft : null;
      if (draft && typeof draft.draft === "string" && typeof draft.baselineText === "string") {
        var editing = draft.editing === true || draft.dirty === true || draft.draft !== draft.baselineText;
        draftStoreRef.current.set(key, {
          editing: editing,
          draft: draft.draft,
          baselineText: draft.baselineText,
          baselineMtime: typeof draft.baselineMtime === "number" ? draft.baselineMtime : undefined,
        });
        if (editing && draft.draft !== draft.baselineText) {
          var nextDirty = new Set(dirtyKeysRef.current);
          nextDirty.add(key);
          dirtyKeysRef.current = nextDirty;
          setDirtyKeys(nextDirty);
        }
      }
      setTabs(function (prev) {
        var next = State.openFileInstance(prev, row.path, {
          key: key,
          cursorLine: row.cursorLine,
          external: row.external === true,
          token: row.token,
          name: row.name,
        });
        return State.setActiveType(next, "file");
      });
      setNarrowTreeOpen(false);
    }

    function closeKeysNow(keys) {
      var drop = new Set(keys);
      keys.forEach(function (key) {
        draftStoreRef.current.delete(key);
        setKeyDirty(key, false);
      });
      setTabs(function (prev) { return State.closeMany(prev, Array.from(drop)); });
    }

    function requestCloseKeys(keys) {
      var existing = new Set(tabsRef.current.instances.map(function (row) { return row.key; }));
      var list = [];
      keys.forEach(function (key) {
        if (typeof key === "string" && existing.has(key) && list.indexOf(key) === -1) list.push(key);
      });
      if (list.length === 0) return;
      var dirtyCount = list.filter(function (key) { return dirtyKeysRef.current.has(key); }).length;
      if (dirtyCount > 0) {
        setCloseManyConfirm({ keys: list, dirty: dirtyCount });
        return;
      }
      closeKeysNow(list);
    }

    async function saveAndCloseMany() {
      if (closeBusy === true || closeManyConfirm === null) return;
      var keys = closeManyConfirm.keys.slice();
      setCloseBusy(true);
      var allSaved = true;
      for (var index = 0; index < keys.length; index += 1) {
        var ok = await saveKey(keys[index]);
        if (ok !== true) {
          allSaved = false;
          break;
        }
      }
      setCloseBusy(false);
      if (allSaved !== true) return;
      setCloseManyConfirm(null);
      closeKeysNow(keys);
    }

    function discardAndCloseMany() {
      if (closeManyConfirm === null) return;
      var keys = closeManyConfirm.keys.slice();
      setCloseManyConfirm(null);
      closeKeysNow(keys);
    }

    async function saveKey(key) {
      var handler = saveHandlersRef.current.get(key);
      if (typeof handler === "function") {
        var saved = await handler();
        return saved === true;
      }
      var snap = draftStoreRef.current.get(key);
      var row = tabsRef.current.instances.find(function (item) { return item.key === key; });
      if (snap === undefined || row === undefined) return true;
      var result = await saveDraftByKey(key, {
        draft: snap.draft,
        baselineText: snap.baselineText,
        baselineMtime: snap.baselineMtime,
        row: row,
      });
      if (result.ok === true) {
        draftStoreRef.current.delete(key);
        return true;
      }
      setStatus({ text: tf(t, "file.saveFailed", { message: result.error || "" }), tone: "error" });
      return false;
    }

    async function saveAndClose() {
      if (closeBusy === true || closeConfirmKey === null) return;
      var key = closeConfirmKey;
      setCloseBusy(true);
      var ok = await saveKey(key);
      setCloseBusy(false);
      setCloseConfirmKey(null);
      if (ok === true) closeTabNow(key);
    }

    function selectType(type) {
      setTabs(function (prev) { return State.setActiveType(prev, type); });
      if (type === "changes" || type === "git") void refreshGit();
    }

    var activeRow = null;
    if (tabs.activeFileKey !== null) {
      for (var rowIndex = 0; rowIndex < tabs.instances.length; rowIndex += 1) {
        if (tabs.instances[rowIndex].type === "file" && tabs.instances[rowIndex].key === tabs.activeFileKey) {
          activeRow = tabs.instances[rowIndex];
          break;
        }
      }
    }
    var fileRows = tabs.instances.filter(function (row) { return row.type === "file"; });
    // Narrow layout: a view is "tree" until a file is opened (auto content)
    // or the user explicitly switches; no file means the tree is the only
    // useful view.
    var narrowTreeVisible = narrowFiles === true && (narrowTreeOpen === true || activeRow === null);
    var split = tabs.panes.length >= 2;
    var activePaneIndex = split
      ? Math.min(Math.max(0, typeof tabs.activePane === "number" ? tabs.activePane : 0), tabs.panes.length - 1)
      : 0;
    var paneRatios = split ? fitRatioList(tabs.paneCols, tabs.panes.length) : [];

    function openTabMenuAt(row, x, y) {
      setTabMenu({ key: row.key, x: typeof x === "number" ? x : 12, y: typeof y === "number" ? y : 60 });
      setTabMenuVcs(null);
      var token = ++tabMenuProbeRef.current;
      if (row.type !== "file") return;
      if (row.external === true) {
        if (typeof row.token !== "string" || row.token === "") return;
        void probeVcsRepo(client, sessionId, "", row.token).then(function (result) {
          if (tabMenuProbeRef.current !== token) return;
          setTabMenuVcs({ key: row.key, vcs: result !== null ? result.vcs : null });
        });
        return;
      }
      var dir = parentDirOfPath(row.path);
      void probeVcsRepo(client, sessionId, dir).then(function (result) {
        if (tabMenuProbeRef.current !== token) return;
        setTabMenuVcs({
          key: row.key,
          vcs: result !== null ? result.vcs : rootVcsOf(gitRef.current),
        });
      });
    }

    function openTabMenuFromEvent(row, event) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      var x = event && typeof event.clientX === "number" && event.clientX > 0 ? event.clientX : undefined;
      var y = event && typeof event.clientY === "number" && event.clientY > 0 ? event.clientY : undefined;
      var rect = event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === "function"
        ? event.currentTarget.getBoundingClientRect()
        : null;
      openTabMenuAt(row, x !== undefined ? x : rect ? rect.left : 12, y !== undefined ? y : rect ? rect.bottom + 2 : 60);
    }

    function tabMenuItems() {
      if (tabMenu === null) return [];
      var row = tabsRef.current.instances.find(function (item) { return item.key === tabMenu.key && item.type === "file"; });
      if (!row) return [];
      var rows = tabsRef.current.instances.filter(function (item) { return item.type === "file"; });
      var at = rows.findIndex(function (item) { return item.key === row.key; });
      var items = [
        { id: "open", label: t("tab.open") },
        { id: "duplicate", label: t("tab.duplicate") },
        { id: "open-with", label: t("tab.openWith") },
        { id: "split", label: t("tab.split") },
        { id: "float", label: t("tab.float") },
        { id: "sep-file", separator: true },
        { id: "copy-relative", label: t("tab.copyRelative") },
        { id: "copy-absolute", label: t("tab.copyAbsolute") },
        { id: "copy-name", label: t("tab.copyName") },
        { id: "copy", label: t("tab.copyPath") },
        { id: "reveal", label: t("tab.reveal") },
        { id: "view-changes", label: t("tab.viewChanges") },
      ];
      var tools = vcsToolsSource.getSnapshot();
      var vcs = tabMenuVcs !== null && tabMenuVcs.key === row.key ? tabMenuVcs.vcs : null;
      var tortoise = tortoiseMenuEntries(t, prefsRef.current.lang, vcs, tools, prefsRef.current.tortoise, false);
      if (tortoise.length > 0) {
        items.push({ id: "sep-tortoise", separator: true });
        for (var index = 0; index < tortoise.length; index += 1) items.push(tortoise[index]);
      }
      items.push({ id: "sep1", separator: true });
      items.push({ id: "close", label: t("tab.close") });
      items.push({ id: "close-others", label: t("tab.closeOthers"), disabled: rows.length <= 1 });
      items.push({ id: "close-right", label: t("tab.closeRight"), disabled: at === -1 || at >= rows.length - 1 });
      items.push({ id: "close-all", label: t("tab.closeAll"), disabled: rows.length === 0 });
      return items;
    }

    function onTabMenuSelect(id) {
      var key = tabMenu === null ? null : tabMenu.key;
      setTabMenu(null);
      setTabMenuVcs(null);
      if (key === null) return;
      var current = tabsRef.current;
      var row = current.instances.find(function (item) { return item.key === key && item.type === "file"; });
      if (!row) return;
      var rows = current.instances.filter(function (item) { return item.type === "file"; });
      if (id === "open" || id === "split") {
        setTabs(function (prev) {
          return id === "open" ? State.activateInstance(prev, key) : State.splitFile(prev, key);
        });
        return;
      }
      if (id === "duplicate") {
        duplicateTab(row);
        return;
      }
      if (id === "float") {
        requestFloatTab(row);
        return;
      }
      if (id === "open-with") {
        openExternalPath(row.external === true ? row.path : row.path, "open");
        return;
      }
      if (id === "copy-relative") {
        copyTextWithStatus(row.path);
        return;
      }
      if (id === "copy-absolute") {
        copyTextWithStatus(absolutePathOf(workspace, row.path));
        return;
      }
      if (id === "copy-name") {
        copyTextWithStatus(Api.baseName(row.path));
        return;
      }
      if (id === "copy") {
        copyTextWithStatus(absolutePathOf(workspace, row.path));
        return;
      }
      if (id === "reveal") {
        openExternalPath(row.path, "reveal");
        return;
      }
      if (id === "view-changes") {
        if (row.external === true) {
          setStatus({ text: t("file.openExternal.unavailable"), tone: "error" });
          return;
        }
        openChangesFor(row.path);
        return;
      }
      if (id.indexOf("tortoise:") === 0) {
        var parts = id.split(":");
        if (parts.length === 3) {
          var token = row.external === true && typeof row.token === "string" ? row.token : undefined;
          void runTortoise(parts[1], parts[2], row.path, token);
        }
        return;
      }
      if (id === "close") {
        requestCloseTab(key);
        return;
      }
      if (id === "close-others") {
        requestCloseKeys(rows.filter(function (item) { return item.key !== key; }).map(function (item) { return item.key; }));
        return;
      }
      if (id === "close-right") {
        var index = rows.findIndex(function (item) { return item.key === key; });
        requestCloseKeys(index === -1 ? [] : rows.slice(index + 1).map(function (item) { return item.key; }));
        return;
      }
      if (id === "close-all") {
        requestCloseKeys(rows.map(function (item) { return item.key; }));
      }
    }

    function openTabMenu(row, event) {
      openTabMenuFromEvent(row, event);
    }

    function tabStripMoreItems() {
      var rows = tabsRef.current.instances.filter(function (row) { return row.type === "file"; });
      var items = [];
      for (var index = 0; index < rows.length; index += 1) {
        var row = rows[index];
        items.push({
          id: "tab:" + row.key,
          label: row.name || Api.baseName(row.path),
          checked: row.key === tabsRef.current.activeFileKey,
        });
      }
      if (rows.length > 0) items.push({ id: "more-sep1", separator: true });
      items.push({ id: "rows:1", label: t("tab.rowsOne"), checked: prefsRef.current.instRows !== 2 });
      items.push({ id: "rows:2", label: t("tab.rowsTwo"), checked: prefsRef.current.instRows === 2 });
      if (rows.length > 0) {
        items.push({ id: "more-sep2", separator: true });
        items.push({ id: "close-all", label: t("tab.closeAll"), danger: true });
      }
      return items;
    }

    function onTabStripMoreSelect(id) {
      setTabStripMore(null);
      if (id === "rows:1" || id === "rows:2") {
        commitPrefs({ instRows: id === "rows:2" ? 2 : 1 });
        return;
      }
      if (id === "close-all") {
        requestCloseKeys(tabsRef.current.instances.filter(function (row) { return row.type === "file"; }).map(function (row) { return row.key; }));
        return;
      }
      if (id.indexOf("tab:") === 0) {
        var key = id.slice(4);
        setTabs(function (prev) { return State.activateInstance(prev, key); });
      }
    }

    function startTabDrag(row, event) {
      try {
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-wsr-tab", row.key);
          event.dataTransfer.setData("text/plain", row.key);
        }
      } catch (_unavailable) {
        /* drag is an optional enhancement */
      }
      postToShell("wsr:float-drag-start", { workspaceId: workspaceId, key: row.key });
    }

    function endTabDrag(row) {
      setDropTarget(null);
      postToShell("wsr:float-drag-end", { workspaceId: workspaceId, key: row.key });
    }

    function startFileDrag(path, line, event) {
      var normalized = safeDraggedFilePath(path);
      if (normalized === "") return;
      var lineNumber = typeof line === "number" && isFinite(line) && line > 0 ? Math.floor(line) : 1;
      try {
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "copyMove";
          event.dataTransfer.setData("application/x-wsr-file", normalized);
          event.dataTransfer.setData("application/x-wsr-line", String(lineNumber));
          event.dataTransfer.setData("text/plain", normalized);
        }
      } catch (_unavailable) {
        /* drag is an optional enhancement */
      }
    }

    function dropTabKey(dataTransfer) {
      var key = "";
      try {
        key = dataTransfer.getData("application/x-wsr-tab") || "";
        if (key === "") {
          var plain = dataTransfer.getData("text/plain") || "";
          if (plain !== "" && tabsRef.current.instances.some(function (row) { return row.key === plain && row.type === "file"; })) {
            key = plain;
          }
        }
      } catch (_unavailable) {
        key = "";
      }
      if (key === "" || !tabsRef.current.instances.some(function (row) { return row.key === key && row.type === "file"; })) return "";
      return key;
    }

    function dropDragPayload(dataTransfer) {
      var key = dropTabKey(dataTransfer);
      if (key !== "") return { kind: "tab", key: key };
      var rawPath = "";
      var line = 1;
      try {
        rawPath = dataTransfer.getData("application/x-wsr-file") || "";
        if (rawPath !== "") {
          var lineText = dataTransfer.getData("application/x-wsr-line") || "";
          var parsed = parseInt(lineText, 10);
          if (isFinite(parsed) && parsed > 0) line = Math.floor(parsed);
        }
      } catch (_unavailable) {
        rawPath = "";
      }
      var path = safeDraggedFilePath(rawPath);
      if (path === "") return null;
      return { kind: "path", path: path, line: line };
    }

    function handlePaneDrop(dataTransfer, index, side) {
      var payload = dropDragPayload(dataTransfer);
      setDropTarget(null);
      if (payload === null) return;
      setTabs(function (prev) {
        var visible = State.displayedFileKey(prev);
        if (payload.kind === "path") {
          return State.dropFilePathIntoPane(prev, index, payload.path, {
            visible: visible,
            side: side,
            cursorLine: payload.line,
          });
        }
        if (!prev.instances.some(function (row) { return row.key === payload.key && row.type === "file"; })) return prev;
        return State.dropIntoPane(prev, index, payload.key, { visible: visible, side: side });
      });
    }

    function sideOfDrop(event) {
      var target = event && event.currentTarget ? event.currentTarget : null;
      if (!target || typeof target.getBoundingClientRect !== "function" || typeof event.clientX !== "number") return null;
      var rect = target.getBoundingClientRect();
      if (!rect || !(rect.width > 0)) return null;
      var ratio = (event.clientX - rect.left) / rect.width;
      if (ratio < 0.3) return "left";
      if (ratio > 0.7) return "right";
      return null;
    }

    function updatePaneDropTarget(index, side) {
      var nextSide = side === "left" || side === "right" ? side : null;
      setDropTarget(function (prev) {
        if (prev !== null && prev !== undefined && prev.index === index && prev.side === nextSide) return prev;
        return { index: index, side: nextSide };
      });
    }

    function clearPaneDropTarget(index) {
      setDropTarget(function (prev) {
        return prev !== null && prev !== undefined && prev.index === index ? null : prev;
      });
    }

    function paneDropOf(index) {
      if (dropTarget === null || dropTarget === undefined || dropTarget.index !== index) return null;
      return dropTarget;
    }

    function paneDropAttr(drop) {
      if (drop === null) return undefined;
      return drop.side === null ? "true" : drop.side;
    }

    function paneDropLine(drop) {
      if (drop === null || drop.side === null) return null;
      return h("div", { className: "wsr-dropLine", "data-side": drop.side, "aria-hidden": "true" });
    }

    function startPaneResize(index, event) {
      if (event.button !== undefined && event.button !== 0) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      if (splitDragCleanupRef.current !== null) {
        splitDragCleanupRef.current();
        splitDragCleanupRef.current = null;
      }
      var wrap = splitRef.current;
      if (!wrap) return;
      var rect = wrap.getBoundingClientRect();
      var origin = rect.left;
      var span = Math.max(1, rect.width);
      var commits = 0;
      function cleanup() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (splitDragCleanupRef.current === cleanup) splitDragCleanupRef.current = null;
      }
      function onMove(pointerEvent) {
        var current = tabsRef.current;
        if (current.panes.length < 2) return;
        var base = fitRatioList(current.paneCols, current.panes.length);
        var raw = (pointerEvent.clientX - origin) / span;
        var next = dragPaneRatios(base, index, raw, span);
        var changed = next.some(function (value, at) { return Math.abs(value - base[at]) > 0.0005; });
        if (!changed) return;
        commits += 1;
        setTabs(function (prev) {
          if (prev.panes.length !== base.length) return prev;
          return State.setPaneCols(prev, next);
        });
      }
      function onUp() {
        cleanup();
        if (commits === 0) {
          setTabs(function (prev) {
            if (prev.panes.length < 2) return prev;
            return State.setPaneCols(prev, fitRatioList([], prev.panes.length));
          });
        }
      }
      splitDragCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    }

    function nudgePaneResize(index, event) {
      var step = event.shiftKey === true ? 0.05 : 0.02;
      var delta = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
      if (delta === 0) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      var current = tabsRef.current;
      if (current.panes.length < 2) return;
      var base = fitRatioList(current.paneCols, current.panes.length);
      var boundary = 0;
      for (var at = 0; at < index; at += 1) boundary += base[at];
      var span = splitRef.current ? splitRef.current.clientWidth : 1;
      var next = dragPaneRatios(base, index, boundary + delta, span);
      setTabs(function (prev) {
        if (prev.panes.length !== base.length) return prev;
        return State.setPaneCols(prev, next);
      });
    }

    function viewerProps(row, paneIndex, key) {
      return {
        key: key,
        client: client,
        workspaceId: workspaceId,
        sessionId: sessionId,
        row: row,
        prefs: prefs,
        t: t,
        draftStore: draftStoreRef.current,
        draftStoreRef: draftStoreRef,
        saveHandlersRef: saveHandlersRef,
        saveDraftByKey: saveDraftByKey,
        reloadTick: reloadTick,
        onDirty: setKeyDirty,
        setStatus: setStatus,
        workspace: workspace,
        onOpenFile: openFile,
        onOpenPath: openPathAsTab,
        paneIndex: paneIndex,
        commitPrefs: commitPrefs,
      };
    }

    function renderSplitPane(key, index) {
      var row = key === null || key === undefined
        ? null
        : tabs.instances.find(function (item) { return item.key === key && item.type === "file"; }) || null;
      var closePane = function () {
        setTabs(function (prev) {
          if (prev.panes.length < 2) return prev;
          return State.removePane(prev, index);
        });
      };
      var paneDrop = paneDropOf(index);
      return h(
        "div",
        {
          key: "pane-" + String(index),
          className: "wsr-pane",
          "data-pane-index": index,
          "data-focus": index === activePaneIndex ? "true" : undefined,
          "data-drop": paneDropAttr(paneDrop),
          tabIndex: 0,
          style: { flex: String(paneRatios[index] || 1 / Math.max(1, paneRatios.length)) + " 1 0%" },
          onMouseDown: function (event) {
            if (event.button !== undefined && event.button !== 0) return;
            var target = event.target;
            if (target && typeof target.closest === "function" && target.closest("button,a,input,textarea,select,[role='menuitem']") !== null) return;
            if (tabsRef.current.panes.length < 2) return;
            setTabs(function (prev) {
              return prev.panes.length >= 2 ? State.focusPane(prev, index) : prev;
            });
          },
          onDragOver: function (event) {
            event.preventDefault();
            event.stopPropagation();
            try { event.dataTransfer.dropEffect = "move"; } catch (_unavailable) { /* ignore */ }
            updatePaneDropTarget(index, sideOfDrop(event));
          },
          onDragLeave: function (event) {
            if (event.currentTarget.contains(event.relatedTarget)) return;
            clearPaneDropTarget(index);
          },
          onDrop: function (event) {
            event.preventDefault();
            event.stopPropagation();
            handlePaneDrop(event.dataTransfer, index, sideOfDrop(event));
          },
        },
        paneDropLine(paneDrop),
        h(
          "div",
          { className: "wsr-paneBar" },
          h("span", { className: "wsr-paneName", title: row ? row.path : "" }, row ? row.name || Api.baseName(row.path) : t("tab.paneEmpty")),
          h(
            "button",
            {
              type: "button",
              className: "wsr-paneClose",
              "aria-label": t("tab.closePane"),
              title: t("tab.closePane"),
              onClick: function (event) {
                event.stopPropagation();
                closePane();
              },
            },
            h(Icon, { name: "close", size: 11 }),
          ),
        ),
        row
          ? h(FileViewer, viewerProps(row, index, "pane-" + String(index) + ":" + row.key))
          : h("div", { className: "wsr-empty wsr-paneEmpty" }, t("tab.paneEmpty")),
      );
    }

    useEffect(function () {
      return function () {
        if (splitDragCleanupRef.current !== null) {
          splitDragCleanupRef.current();
          splitDragCleanupRef.current = null;
        }
      };
    }, []);

    useEffect(function () {
      function onShortcut(event) {
        if (event.defaultPrevented || event.isComposing === true) return;
        if (settingsOpenRef.current === true) return;
        if (document.querySelector(".wsr-overlay") || document.querySelector(".wsr-menu") || document.querySelector('[data-wsr-recording="true"]')) return;
        var shortcuts = prefsRef.current.shortcuts || State.DEFAULT_SHORTCUTS;
        var isSearch = State.shortcutMatches(event, shortcuts.searchFiles);
        var isFind = State.shortcutMatches(event, shortcuts.findInFile);
        var isGo = State.shortcutMatches(event, shortcuts.goToLine);
        if (!isSearch && !isFind && !isGo) return;
        var current = tabsRef.current;
        if (current.activeType !== "file") return;
        var target = event.target;
        var active = document.activeElement;
        var paneElement = closestPaneElement(target) || closestPaneElement(active);
        var activePaneIndex = current.panes.length >= 2
          ? Math.min(Math.max(0, typeof current.activePane === "number" ? current.activePane : 0), current.panes.length - 1)
          : 0;
        if (isSearch) {
          if (paneElement === null) paneElement = paneElementFromSelection();
          var searchSelection = selectedTextInPane(paneElement, target);
          if (searchSelection === "" && paneElement !== null) {
            searchSelection =
              findInputTextInPane(paneElement, active) || findInputTextInPane(paneElement, target);
          }
          var searchDetail = { selection: searchSelection, handled: false };
          window.dispatchEvent(new CustomEvent("wsr:focus-file-search", { detail: searchDetail }));
          if (searchDetail.handled === true) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        if (isFind) {
          if (paneElement === null) return;
          var findDetail = {
            paneIndex: paneIndexFromElement(paneElement, activePaneIndex),
            selection: selectedTextInPane(paneElement, target),
            handled: false,
          };
          window.dispatchEvent(new CustomEvent("wsr:find-in-file", { detail: findDetail }));
          if (findDetail.handled === true) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        if (paneElement === null && (editableElement(active) || editableElement(target))) return;
        var goDetail = {
          paneIndex: paneElement === null ? activePaneIndex : paneIndexFromElement(paneElement, activePaneIndex),
          handled: false,
        };
        window.dispatchEvent(new CustomEvent("wsr:go-to-line", { detail: goDetail }));
        if (goDetail.handled === true) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
      window.addEventListener("keydown", onShortcut);
      return function () { window.removeEventListener("keydown", onShortcut); };
    }, []);

    useEffect(function () {
      var box = tabStripRef.current;
      if (!box || typeof box.querySelector !== "function") return;
      var chip = box.querySelector(".wsr-tab.active");
      if (!chip || typeof chip.getBoundingClientRect !== "function") return;
      var chipRect = chip.getBoundingClientRect();
      var boxRect = box.getBoundingClientRect();
      if (chipRect.top < boxRect.top) box.scrollTop -= boxRect.top - chipRect.top;
      else if (chipRect.bottom > boxRect.bottom) box.scrollTop += chipRect.bottom - boxRect.bottom;
      if (chipRect.left < boxRect.left) box.scrollLeft -= boxRect.left - chipRect.left;
      else if (chipRect.right > boxRect.right) box.scrollLeft += chipRect.right - boxRect.right;
    }, [tabs.activeFileKey, fileRows.length, prefs.instRows, tabs.instances.length]);

    var visibleTypeNames = State.visibleTypes(prefs);
    var visibleType = State.resolveActiveType(tabs.activeType, prefs);
    var typeBarSingle = visibleTypeNames.length <= 1;
    var typeBarCollapsed = tabs.typeBarCollapsed === true || typeBarSingle;
    var typeDefs = [
      ["file", "tab.file", "file"],
      ["changes", "tab.changes", "changes"],
      ["git", "tab.git", "git"],
      ["tasks", "tab.tasks", "tasks"],
      ["terminal", "tab.terminal", "terminal"],
    ].filter(function (def) { return visibleTypeNames.indexOf(def[0]) !== -1; });

    var body;
    if (settingsOpen === true) {
      body = h(SettingsSheet, {
        t: t,
        prefs: prefs,
        commitPrefs: commitPrefs,
        tabs: tabs,
        setTabs: setTabs,
        onClose: function () { setSettingsOpen(false); },
      });
    } else if (visibleType === "file") {
      body = h(TreePane, {
          client: client,
          sessionId: sessionId,
          workspaceId: workspaceId,
          workspace: workspace,
          prefs: prefs,
          t: t,
          tabs: tabs,
          setTabs: setTabs,
          search: search,
          setSearch: setSearch,
          levels: levels,
          loadDir: loadDir,
          refreshTree: refreshTree,
          refreshing: refreshing,
          onOpenFile: openFile,
          onOpenPath: openPathAsTab,
          onFileDragStart: startFileDrag,
          onFileDragEnd: function () { setDropTarget(null); },
          dirtyKeys: dirtyKeys,
          setStatus: setStatus,
          onFilesChanged: handleFilesChanged,
          activeFilePath: activeRow !== null && activeRow.external !== true ? activeRow.path : null,
          commitPrefs: commitPrefs,
          git: git,
          onCreate: treeCreate,
          onRename: treeRename,
          onRemove: treeRemove,
          onOpenExternal: openExternalPath,
          onTortoise: runTortoise,
          onViewChanges: openChangesFor,
          narrowFiles: narrowFiles,
          narrowTreeVisible: narrowTreeVisible,
          narrowCanShowFile: activeRow !== null,
          onNarrowToggle: onNarrowToggle,
          onNarrowShowTree: onNarrowShowTree,
          content: h(
          "section",
          { className: "wsr-contentPane" },
          tabs.instances.length > 0 && fileRows.length > 0
            ? h(
                "div",
                {
                  ref: tabStripRef,
                  className: "wsr-tabStrip",
                  role: "tablist",
                  "aria-label": t("tab.file"),
                  "data-rows": prefs.instRows === 2 ? "2" : "1",
                },
                fileRows.map(function (row) {
                  var isActive = row.key === tabs.activeFileKey;
                  return h(
                    "div",
                    {
                      key: row.key,
                      className: "wsr-tab" + (isActive ? " active" : ""),
                      "data-external": row.external === true ? "true" : undefined,
                      draggable: true,
                      onDragStart: function (event) { startTabDrag(row, event); },
                      onDragEnd: function () { endTabDrag(row); },
                      onContextMenu: function (event) { openTabMenu(row, event); },
                    },
                    h(
                      "button",
                      {
                        type: "button",
                        role: "tab",
                        "aria-selected": isActive ? "true" : "false",
                        className: "wsr-tabButton",
                        title: row.path,
                        onClick: function () {
                          setTabs(function (prev) { return State.activateInstance(prev, row.key); });
                        },
                      },
                      h(Icon, { name: isImagePath(row.path) ? "image" : "file", size: 12 }),
                      h("span", { className: "wsr-tabName" }, row.name || Api.baseName(row.path)),
                      dirtyKeys.has(row.key) ? h("span", { className: "wsr-dirtyDot", title: t("file.unsaved") }, "●") : null,
                      row.external === true ? h("span", { className: "wsr-tabTag" }, "↗") : null,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "wsr-tabMenuBtn",
                        "aria-label": t("tab.menu") + " " + (row.name || row.path),
                        title: t("tab.menu"),
                        "aria-haspopup": "menu",
                        onClick: function (event) { openTabMenu(row, event); },
                      },
                      "⋯",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "wsr-tabClose",
                        "aria-label": t("tab.close") + " " + (row.name || row.path),
                        title: t("tab.close"),
                        onClick: function (event) {
                          event.stopPropagation();
                          requestCloseTab(row.key);
                        },
                      },
                      h(Icon, { name: "close", size: 10 }),
                    ),
                  );
                }),
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-tabStripMore",
                    "aria-label": t("tab.moreMenu"),
                    title: t("tab.moreMenu"),
                    "aria-haspopup": "menu",
                    onClick: function (event) {
                      var rect = event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === "function"
                        ? event.currentTarget.getBoundingClientRect()
                        : null;
                      setTabStripMore(rect ? { x: rect.left, y: rect.bottom + 2 } : { x: 60, y: 60 });
                    },
                  },
                  "▾",
                ),
              )
            : null,
          split === true
            ? h(
                "div",
                { className: "wsr-panes", ref: splitRef },
                tabs.panes.map(function (key, index) { return renderSplitPane(key, index); }),
                tabs.panes.slice(1).map(function (_slot, offset) {
                  var index = offset + 1;
                  var left = 0;
                  for (var at = 0; at < index; at += 1) left += paneRatios[at];
                  return h("div", {
                    key: "resize-" + String(index),
                    className: "wsr-paneResize",
                    style: { left: String(left * 100) + "%" },
                    role: "separator",
                    tabIndex: 0,
                    "aria-orientation": "vertical",
                    "aria-valuenow": Math.round(left * 100),
                    "aria-valuemin": 0,
                    "aria-valuemax": 100,
                    "aria-label": t("tab.resize"),
                    onPointerDown: function (event) { startPaneResize(index, event); },
                    onKeyDown: function (event) { nudgePaneResize(index, event); },
                  });
                }),
              )
            : h(
                "div",
                {
                  className: "wsr-contentArea",
                  "data-pane-index": 0,
                  "data-drop": paneDropAttr(paneDropOf(0)),
                  tabIndex: 0,
                  onDragOver: function (event) {
                    event.preventDefault();
                    try { event.dataTransfer.dropEffect = "move"; } catch (_unavailable) { /* ignore */ }
                    updatePaneDropTarget(0, sideOfDrop(event));
                  },
                  onDragLeave: function (event) {
                    if (event.currentTarget.contains(event.relatedTarget)) return;
                    clearPaneDropTarget(0);
                  },
                  onDrop: function (event) {
                    event.preventDefault();
                    event.stopPropagation();
                    handlePaneDrop(event.dataTransfer, 0, sideOfDrop(event));
                  },
                },
                paneDropLine(paneDropOf(0)),
                activeRow !== null
                  ? h(FileViewer, viewerProps(activeRow, 0, activeRow.key))
                  : h(
                      "div",
                      { className: "wsr-empty wsr-welcome", id: "preview" },
                      h(Icon, { name: tabs.treeCollapsed === true ? "panel" : "file", size: 24 }),
                      h("div", null, tabs.treeCollapsed === true ? t("tree.collapsed") : t("tree.empty")),
                      tabs.treeCollapsed === true
                        ? h(
                            Button,
                            {
                              variant: "subtle",
                              size: "sm",
                              onClick: function () {
                                setTabs(function (prev) { return State.setTreeCollapsed(prev, false); });
                              },
                            },
                            t("file.tree.show"),
                          )
                        : null,
                    ),
              ),
          ),
        });
    } else if (visibleType === "changes") {
      body = h(ChangesView, {
        client: client,
        sessionId: sessionId,
        git: git,
        gitRevision: gitRevision,
        refreshGit: refreshGit,
        t: t,
        setStatus: setStatus,
        embedded: false,
        focusPath: changesFocus !== null ? changesFocus.path : null,
        focusSeq: changesFocus !== null ? changesFocus.seq : 0,
      });
    } else if (visibleType === "git") {
      body = h(GitView, {
        client: client,
        sessionId: sessionId,
        git: git,
        gitRevision: gitRevision,
        refreshGit: refreshGit,
        t: t,
        setStatus: setStatus,
      });
    } else if (visibleType === "terminal") {
      body = h(TerminalPage, {
        tabs: tabs,
        setTabs: setTabs,
        t: t,
        shellContext: shellContext,
        requestClose: requestCloseTab,
      });
    } else {
      body = h("div", { className: "wsr-empty wsr-placeholder" }, h(Icon, { name: "tasks", size: 24 }), h("p", null, t("tasks.placeholder")));
    }

    var topMenuItems = [
      {
        id: "typebar",
        label: typeBarSingle ? t("typebar.single") : typeBarCollapsed ? t("typebar.expand") : t("typebar.collapse"),
        disabled: typeBarSingle,
        checked: typeBarSingle ? undefined : typeBarCollapsed !== true,
      },
      { id: "top-sep", separator: true },
      { id: "settings", label: t("app.settings"), checked: settingsOpen === true },
    ];
    function onTopMenuSelect(id) {
      setTopMenu(null);
      if (id === "typebar") {
        if (typeBarSingle) return;
        setTabs(function (prev) { return State.setTypeBarCollapsed(prev, !(prev.typeBarCollapsed === true)); });
        return;
      }
      if (id === "settings") setSettingsOpen(function (value) { return !value; });
    }

    return h(
      "div",
      { className: "wsr-app" },
      h(
        "header",
        { className: "wsr-topbar" },
        h(
          "div",
          { className: "wsr-brand", title: t("app.title") },
          h("span", { className: "wsr-brandIcon", "aria-hidden": "true" }, h(Icon, { name: "brand", size: 16 })),
          h("span", { className: "wsr-brandText" }, t("app.title")),
          h("span", { className: "wsr-badge" }, t("app.badge")),
        ),
        h(
          "label",
          { className: "wsr-workspacePick" },
          h("span", null, t("app.workspace")),
          h(
            "select",
            {
              id: "workspace",
              value: workspaceId,
              title: workspace.title || workspace.id,
              "aria-label": t("app.workspace"),
              onChange: function (event) { onSelectWorkspace(event.target.value); },
            },
            workspaces.map(function (item) {
              return h("option", { key: item.id, value: item.id }, item.title || item.id);
            }),
          ),
        ),
        h(
          "div",
          {
            id: "status",
            className: "wsr-status",
            role: "status",
            "aria-live": "polite",
            title: status.text,
            "data-tone": status.tone === "error" ? "error" : undefined,
            "data-busy": status.busy === true ? "true" : undefined,
            "data-steady": status.steady === true ? "true" : undefined,
          },
          h("span", { className: "wsr-statusDot", "aria-hidden": "true" }),
          h("span", { className: "wsr-statusText" }, status.text),
        ),
        h(
          "div",
          { className: "wsr-topActions" },
          h(
            Tooltip,
            { label: typeBarSingle ? t("typebar.single") : typeBarCollapsed ? t("typebar.expand") : t("typebar.collapse") },
            h(
              Button,
              {
                id: "typeBarToggle",
                variant: "ghost",
                size: "sm",
                "aria-label": typeBarSingle ? t("typebar.single") : typeBarCollapsed ? t("typebar.expand") : t("typebar.collapse"),
                title: typeBarSingle ? t("typebar.single") : typeBarCollapsed ? t("typebar.expand") : t("typebar.collapse"),
                "data-pressed": typeBarCollapsed ? "true" : undefined,
                disabled: typeBarSingle,
                onClick: function () {
                  if (typeBarSingle) return;
                  setTabs(function (prev) { return State.setTypeBarCollapsed(prev, !(prev.typeBarCollapsed === true)); });
                },
              },
              h(Icon, { name: typeBarCollapsed ? "chevronDown" : "chevronUp", size: 13 }),
            ),
          ),
          h(
            Tooltip,
            { label: t("app.settings") },
            h(
              Button,
              {
                id: "openSettings",
                variant: settingsOpen === true ? "primary" : "ghost",
                size: "sm",
                "aria-label": t("app.settings"),
                onClick: function () { setSettingsOpen(function (value) { return !value; }); },
              },
              h(Icon, { name: "settings", size: 14 }),
            ),
          ),
          h(
            "button",
            {
              id: "topMore",
              type: "button",
              className: "wsr-iconBtn wsr-topMore",
              "aria-label": t("app.more"),
              title: t("app.more"),
              "aria-haspopup": "menu",
              "aria-expanded": topMenu !== null ? "true" : "false",
              "data-pressed": topMenu !== null ? "true" : undefined,
              onClick: function (event) {
                var rect = event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === "function"
                  ? event.currentTarget.getBoundingClientRect()
                  : null;
                setTopMenu(rect ? { x: Math.max(4, rect.right - 200), y: rect.bottom + 2 } : { x: 80, y: 120 });
              },
            },
            "⋯",
          ),
        ),
      ),
      narrowTopbar === true && status.steady !== true && typeof status.text === "string" && status.text !== ""
        ? h(
            "div",
            {
              className: "wsr-statusBar",
              "aria-hidden": "true",
              title: status.text,
              "data-tone": status.tone === "error" ? "error" : undefined,
            },
            h("span", { className: "wsr-statusBarText" }, status.text),
          )
        : null,
      typeBarCollapsed === true ? null : h(
        "div",
        { className: "wsr-typeBar", role: "tablist", "aria-label": t("app.title") },
        typeDefs.map(function (def) {
          var active = visibleType === def[0];
          return h(
            "button",
            {
              key: def[0],
              type: "button",
              role: "tab",
              "aria-selected": active ? "true" : "false",
              className: "wsr-typeBtn" + (active ? " active" : ""),
              "data-type": def[0],
              onClick: function () { selectType(def[0]); },
            },
            h(Icon, { name: def[2], size: 13 }),
            h("span", null, t(def[1])),
          );
        }),
      ),
      h("div", { className: "wsr-body" }, body),
      closeConfirmKey !== null
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: t("file.closeTitle"),
            message: t("file.closeMessage"),
            busy: closeBusy,
            onCancel: function () { if (closeBusy !== true) setCloseConfirmKey(null); },
            actions: [
              {
                label: t("git.discard"),
                onClick: function () {
                  if (closeBusy === true) return;
                  var key = closeConfirmKey;
                  draftStoreRef.current.delete(key);
                  setKeyDirty(key, false);
                  setCloseConfirmKey(null);
                  closeTabNow(key);
                },
              },
              { label: t("dialog.cancel"), onClick: function () { if (closeBusy !== true) setCloseConfirmKey(null); } },
              { tone: "primary", label: t("file.closeSave"), onClick: function () { void saveAndClose(); } },
            ],
          })
        : null,
      terminalCloseKey !== null
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: t("terminal.closeTitle"),
            message: t("terminal.closeConfirm"),
            actions: [
              { label: t("dialog.cancel"), onClick: function () { setTerminalCloseKey(null); } },
              {
                tone: "danger",
                label: t("terminal.closeTerminate"),
                onClick: function () {
                  var key = terminalCloseKey;
                  setTerminalCloseKey(null);
                  postToShell("wsr:term-close", { key: key });
                  closeTabNow(key);
                },
              },
            ],
          })
        : null,
      tabMenu !== null
        ? h(ContextMenu, {
            open: true,
            x: tabMenu.x,
            y: tabMenu.y,
            items: tabMenuItems(),
            onClose: function () { setTabMenu(null); },
            onSelect: onTabMenuSelect,
          })
        : null,
      tabStripMore !== null
        ? h(ContextMenu, {
            open: true,
            x: tabStripMore.x,
            y: tabStripMore.y,
            items: tabStripMoreItems(),
            onClose: function () { setTabStripMore(null); },
            onSelect: onTabStripMoreSelect,
          })
        : null,
      topMenu !== null
        ? h(ContextMenu, {
            open: true,
            x: topMenu.x,
            y: topMenu.y,
            items: topMenuItems,
            onClose: function () { setTopMenu(null); },
            onSelect: onTopMenuSelect,
          })
        : null,
      closeManyConfirm !== null
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: t("tab.closeManyTitle"),
            message: closeManyConfirm.dirty > 0
              ? tf(t, "tab.closeManyMessage", {
                  count: String(closeManyConfirm.keys.length),
                  dirty: String(closeManyConfirm.dirty),
                })
              : tf(t, "tab.closeManyClean", { count: String(closeManyConfirm.keys.length) }),
            busy: closeBusy,
            onCancel: function () { if (closeBusy !== true) setCloseManyConfirm(null); },
            actions: [
              {
                label: t("tab.closeDiscardMany"),
                onClick: function () {
                  if (closeBusy === true) return;
                  discardAndCloseMany();
                },
              },
              { label: t("dialog.cancel"), onClick: function () { if (closeBusy !== true) setCloseManyConfirm(null); } },
              { tone: "primary", label: t("tab.closeSaveMany"), onClick: function () { void saveAndCloseMany(); } },
            ],
          })
        : null,
    );
  }

  /* ------------------------------------------------------------------ *
   * App + boot                                                            *
   * ------------------------------------------------------------------ */

  function floatSelectionText() {
    try {
      var active = document.activeElement;
      if (
        active &&
        active.tagName === "TEXTAREA" &&
        typeof active.selectionStart === "number" &&
        typeof active.selectionEnd === "number" &&
        active.selectionEnd > active.selectionStart
      ) {
        return selectionQueryText(active.value.slice(active.selectionStart, active.selectionEnd));
      }
      if (typeof window.getSelection === "function") {
        return selectionQueryText(String(window.getSelection().toString() || ""));
      }
    } catch (_unavailable) {
      /* selection prefill is best effort */
    }
    return "";
  }

  function FloatApp(props) {
    var client = props.client;
    var spec = props.float;
    var workspaceId = spec && typeof spec.workspaceId === "string" ? spec.workspaceId : "";
    var row = spec && spec.row ? spec.row : null;
    var prefs = State.useSource(State.prefsSource, function (value) { return value; });
    var t = useMemo(function () { return I18n.createTranslator(prefs.lang); }, [prefs.lang]);
    var shellContext = State.useSource(shellContextSource, function (value) { return value; });
    var shellEvent = State.useSource(shellEventSource, function (value) { return value; });
    var workspacesPair = useState(null);
    var workspaces = workspacesPair[0];
    var setWorkspaces = workspacesPair[1];
    var fatalPair = useState("");
    var fatal = fatalPair[0];
    var setFatal = fatalPair[1];
    var retryPair = useState(0);
    var retryTick = retryPair[0];
    var setRetryTick = retryPair[1];
    var dirtyPair = useState(false);
    var dirty = dirtyPair[0];
    var setDirty = dirtyPair[1];
    var dirtyRef = useRef(false);
    dirtyRef.current = dirty;
    var closeRequestedPair = useState(false);
    var closeRequested = closeRequestedPair[0];
    var setCloseRequested = closeRequestedPair[1];
    var closeBusyPair = useState(false);
    var closeBusy = closeBusyPair[0];
    var setCloseBusy = closeBusyPair[1];
    var closeErrorPair = useState("");
    var closeError = closeErrorPair[0];
    var setCloseError = closeErrorPair[1];
    var closedSentRef = useRef(false);
    var bootSeqRef = useRef(0);
    var draftStoreRef = useRef(null);
    if (draftStoreRef.current === null) {
      draftStoreRef.current = new Map();
      if (spec && spec.draft && row) {
        var initialSnap = spec.draft;
        if (typeof initialSnap.draft === "string" && typeof initialSnap.baselineText === "string") {
          draftStoreRef.current.set(row.key, {
            editing: initialSnap.editing === true || initialSnap.dirty === true,
            draft: initialSnap.draft,
            baselineText: initialSnap.baselineText,
            baselineMtime: typeof initialSnap.baselineMtime === "number" ? initialSnap.baselineMtime : undefined,
          });
        }
      }
    }
    var saveHandlersRef = useRef(new Map());

    useEffect(function () {
      var root = document.documentElement;
      root.setAttribute("data-wsr-float", "1");
      root.removeAttribute("data-wsr-opacity");
      root.style.removeProperty("--wsr-surface-opacity");
      root.style.removeProperty("--wsr-surface-opacity-subtle");
      root.removeAttribute("data-wsr-wallpaper");
      var bodyStyle = document.body.style;
      bodyStyle.backgroundImage = "";
      bodyStyle.backgroundAttachment = "";
      bodyStyle.backgroundRepeat = "";
      bodyStyle.backgroundSize = "";
      bodyStyle.backgroundPosition = "";
      return function () {
        root.removeAttribute("data-wsr-float");
      };
    }, []);

    useEffect(function () {
      var mode = prefs.theme === "light" || prefs.theme === "dark" ? prefs.theme : "system";
      if (mode === "system") document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", mode);
      document.documentElement.style.colorScheme = mode === "light" ? "light" : mode === "dark" ? "dark" : "light dark";
      document.documentElement.lang = prefs.lang === "en" ? "en" : "zh-CN";
    }, [prefs.theme, prefs.lang]);

    useEffect(function () {
      if (!shellContext) return;
      var patch = {};
      if (shellContext.theme === "light" || shellContext.theme === "dark" || shellContext.theme === "system") {
        patch.theme = shellContext.theme;
      }
      if (shellContext.lang === "zh" || shellContext.lang === "en") patch.lang = shellContext.lang;
      if (patch.theme === undefined && patch.lang === undefined) return;
      State.commitPrefs(patch);
    }, [shellContext && shellContext.theme, shellContext && shellContext.lang]);

    useEffect(function () {
      postToShell("wsr:persist-prefs", { prefs: prefs });
    }, [prefs]);

    useEffect(function () {
      var seq = ++bootSeqRef.current;
      var alive = true;
      setFatal("");
      if (workspaceId === "" || row === null) {
        setWorkspaces([]);
        setFatal(t("float.invalid"));
        return undefined;
      }
      client.bootstrap().then(
        function (boot) {
          if (!alive || seq !== bootSeqRef.current) return;
          var list = Array.isArray(boot.workspaces) ? boot.workspaces : [];
          setWorkspaces(list);
          var found = false;
          for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].id === workspaceId) {
              found = true;
              break;
            }
          }
          if (!found) setFatal(t("float.workspaceMissing"));
        },
        function (error) {
          if (!alive || seq !== bootSeqRef.current) return;
          setWorkspaces([]);
          setFatal(tf(t, "float.loadFailed", { message: Api.errorMessage(error) }));
        },
      );
      return function () {
        alive = false;
      };
    }, [client, workspaceId, retryTick]);

    var workspace = null;
    if (Array.isArray(workspaces) && row !== null) {
      for (var index = 0; index < workspaces.length; index += 1) {
        if (workspaces[index] && workspaces[index].id === workspaceId) {
          workspace = workspaces[index];
          break;
        }
      }
    }
    var sessionId = workspace ? workspace.sessionId || workspace.id : "";

    async function saveDraftByKey(key, info) {
      var targetRow = info && info.row ? info.row : row;
      if (!targetRow) return { ok: false, error: "tab closed" };
      var content = info && typeof info.draft === "string" ? info.draft : "";
      var baselineMtime = info ? info.baselineMtime : undefined;
      var payload =
        targetRow.external === true ? { token: targetRow.token } : { sessionId: sessionId, path: targetRow.path };
      try {
        var result = await client.saveText(payload, content, baselineMtime);
        var lines = physicalLines(content).length;
        var byteLength = typeof TextEncoder === "function" ? new TextEncoder().encode(content).length : content.length;
        cacheSet(cacheKeyFor(workspaceId, targetRow), { text: content, lines: lines, bytes: byteLength });
        return { ok: true, mtimeMs: result.mtimeMs };
      } catch (error) {
        if (error && error.code === "fs-conflict") {
          return { ok: false, conflict: true, error: Api.errorMessage(error) };
        }
        return { ok: false, error: Api.errorMessage(error), code: error && error.code };
      }
    }

    function onDirtyChange(key, value) {
      if (!row || key !== row.key) return;
      var next = value === true;
      dirtyRef.current = next;
      setDirty(next);
      postToShell("wsr:float-state", {
        id: spec && spec.id ? spec.id : "",
        workspaceId: workspaceId,
        dirty: next,
      });
    }

    function draftSnapshot() {
      if (!row || !draftStoreRef.current) return null;
      var snap = draftStoreRef.current.get(row.key);
      if (!snap) {
        return dirtyRef.current ? { draft: "", baselineText: "", editing: true, dirty: true } : null;
      }
      return {
        draft: typeof snap.draft === "string" ? snap.draft : "",
        baselineText: typeof snap.baselineText === "string" ? snap.baselineText : "",
        baselineMtime: typeof snap.baselineMtime === "number" ? snap.baselineMtime : undefined,
        editing: snap.editing === true,
        dirty:
          dirtyRef.current ||
          (typeof snap.draft === "string" &&
            typeof snap.baselineText === "string" &&
            snap.draft !== snap.baselineText),
      };
    }

    function sendDockPayload() {
      if (!spec || !row) return;
      postToShell("wsr:float-dock-payload", {
        id: spec.id || "",
        workspaceId: workspaceId,
        row: row,
        draft: draftSnapshot(),
      });
    }

    function sendClosed() {
      if (closedSentRef.current) return;
      closedSentRef.current = true;
      postToShell("wsr:float-closed", {
        id: spec && spec.id ? spec.id : "",
        workspaceId: workspaceId,
      });
    }

    async function saveBeforeClose() {
      if (closeBusy === true || !row) return;
      setCloseBusy(true);
      setCloseError("");
      var ok = false;
      try {
        var handler = saveHandlersRef.current.get(row.key);
        if (typeof handler === "function") {
          ok = (await handler()) === true;
          if (!ok) setCloseError(t("float.saveFailed"));
        } else {
          var snap = draftSnapshot();
          if (snap === null) {
            ok = true;
          } else {
            var result = await saveDraftByKey(row.key, {
              draft: snap.draft,
              baselineText: snap.baselineText,
              baselineMtime: snap.baselineMtime,
              row: row,
            });
            ok = result && result.ok === true;
            if (!ok) {
              setCloseError(tf(t, "float.closeFailed", { message: (result && result.error) || "" }));
            }
          }
        }
      } catch (error) {
        ok = false;
        setCloseError(tf(t, "float.closeFailed", { message: Api.errorMessage(error) }));
      }
      setCloseBusy(false);
      if (ok) {
        setCloseRequested(false);
        sendClosed();
      }
    }

    useEffect(function () {
      var ev = shellEvent;
      if (!ev) return;
      if (ev.type === "float-dock-request") {
        if (spec && ev.payload && ev.payload.id && ev.payload.id !== spec.id) return;
        sendDockPayload();
        return;
      }
      if (ev.type === "float-close-request") {
        if (spec && ev.payload && ev.payload.id && ev.payload.id !== spec.id) return;
        setCloseError("");
        setCloseRequested(true);
      }
    }, [shellEvent && shellEvent.seq]);

    useEffect(function () {
      if (closeRequested !== true || dirty === true || closedSentRef.current) return;
      sendClosed();
    }, [closeRequested, dirty]);

    useEffect(function () {
      function onKey(event) {
        if (event.defaultPrevented || event.isComposing === true) return;
        if (document.querySelector(".wsr-overlay")) return;
        var shortcuts = prefs.shortcuts || State.DEFAULT_SHORTCUTS;
        var isFind = State.shortcutMatches(event, shortcuts.findInFile);
        var isGo = State.shortcutMatches(event, shortcuts.goToLine);
        if (!isFind && !isGo) return;
        if (isFind) {
          var detail = { paneIndex: 0, selection: floatSelectionText(), handled: false };
          window.dispatchEvent(new CustomEvent("wsr:find-in-file", { detail: detail }));
          if (detail.handled === true) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        var goDetail = { paneIndex: 0, handled: false };
        window.dispatchEvent(new CustomEvent("wsr:go-to-line", { detail: goDetail }));
        if (goDetail.handled === true) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
      window.addEventListener("keydown", onKey);
      return function () {
        window.removeEventListener("keydown", onKey);
      };
    }, [prefs.shortcuts]);

    var fatalText = fatal !== "" ? fatal : !row || workspaceId === "" ? t("float.invalid") : "";
    if (fatalText !== "") {
      return h(
        "div",
        { className: "wsr-floatApp wsr-floatFallback" },
        h(
          "div",
          { className: "wsr-floatFallbackCard" },
          h("div", { className: "wsr-floatFallbackTitle" }, t("float.title")),
          h("div", { className: "wsr-floatFallbackText", role: "alert" }, fatalText),
          h(
            Button,
            {
              variant: "subtle",
              size: "sm",
              onClick: function () {
                setFatal("");
                setWorkspaces(null);
                setRetryTick(function (value) { return value + 1; });
              },
            },
            t("float.retry"),
          ),
        ),
      );
    }
    if (workspace === null || row === null) {
      return h(
        "div",
        { className: "wsr-floatApp" },
        h("div", { className: "wsr-empty wsr-floatLoading" }, t("float.connecting")),
      );
    }
    return h(
      "div",
      {
        className: "wsr-floatApp",
        "data-wsr-float-app": spec && spec.id ? spec.id : "",
        "data-dirty": dirty ? "true" : undefined,
      },
      h(FileViewer, {
        key: row.key,
        client: client,
        workspaceId: workspaceId,
        sessionId: sessionId,
        row: row,
        prefs: prefs,
        t: t,
        draftStore: draftStoreRef.current,
        draftStoreRef: draftStoreRef,
        saveHandlersRef: saveHandlersRef,
        saveDraftByKey: saveDraftByKey,
        reloadTick: 0,
        onDirty: onDirtyChange,
        setStatus: function () {},
        paneIndex: 0,
        commitPrefs: State.commitPrefs,
      }),
      closeRequested === true && dirty === true
        ? h(Dialog, {
            t: t,
            tone: "danger",
            title: t("float.closeTitle"),
            message: closeError !== "" ? closeError : t("float.closeMessage"),
            busy: closeBusy === true,
            onCancel: function () {
              if (closeBusy !== true) {
                setCloseRequested(false);
                setCloseError("");
              }
            },
            actions: [
              {
                label: t("dialog.cancel"),
                onClick: function () {
                  if (closeBusy !== true) {
                    setCloseRequested(false);
                    setCloseError("");
                  }
                },
              },
              {
                label: t("float.closeDiscard"),
                tone: "danger",
                onClick: function () {
                  if (closeBusy !== true) sendClosed();
                },
              },
              {
                label: t("float.closeSave"),
                tone: "primary",
                onClick: function () {
                  void saveBeforeClose();
                },
              },
            ],
          })
        : null,
    );
  }

  function App(props) {
    var client = props.client;
    var token = props.token;
    var prefs = State.useSource(State.prefsSource, function (value) { return value; });
    var t = useMemo(function () { return I18n.createTranslator(prefs.lang); }, [prefs.lang]);
    useEffect(function () {
      postToShell("wsr:persist-prefs", { prefs: prefs });
    }, [prefs]);

    var workspacesPair = useState([]);
    var workspaces = workspacesPair[0];
    var setWorkspaces = workspacesPair[1];
    var workspaceIdPair = useState("");
    var workspaceId = workspaceIdPair[0];
    var setWorkspaceId = workspaceIdPair[1];
    var initialTranslator = I18n.createTranslator(prefs.lang);
    var statusPair = useState(function () {
      if (token === "") return { text: initialTranslator("app.noToken"), tone: "error", seq: 0 };
      return { text: initialTranslator("app.connecting"), tone: "", busy: true, seq: 0 };
    });
    var status = statusPair[0];
    var setStatusRaw = statusPair[1];
    var statusSeqRef = useRef(0);
    var steadyStatusRef = useRef(null);
    var narrowPair = useState(function () {
      return typeof window.matchMedia === "function" ? window.matchMedia(NARROW_TOPBAR_QUERY).matches === true : false;
    });
    var narrowTopbar = narrowPair[0];
    var setNarrowTopbar = narrowPair[1];
    function applyStatus(next) {
      var entry = Object.assign({ tone: "" }, next || {});
      statusSeqRef.current += 1;
      entry.seq = statusSeqRef.current;
      if (entry.steady === true) {
        steadyStatusRef.current = { text: entry.text, tone: entry.tone === "error" ? "error" : "", steady: true, busy: false };
      }
      setStatusRaw(entry);
    }
    var fatalPair = useState(token === "" ? t("app.noTokenShort") : "");
    var fatal = fatalPair[0];
    var setFatal = fatalPair[1];
    var bootSeqRef = useRef(0);
    var lastShellWorkspaceRef = useRef("");
    var shellContext = State.useSource(shellContextSource, function (value) { return value; });
    var shellEvent = State.useSource(shellEventSource, function (value) { return value; });

    useEffect(function () {
      if (typeof window.matchMedia !== "function") return undefined;
      var query = window.matchMedia(NARROW_TOPBAR_QUERY);
      function onChange(event) { setNarrowTopbar(event.matches === true); }
      setNarrowTopbar(query.matches === true);
      if (typeof query.addEventListener === "function") query.addEventListener("change", onChange);
      else if (typeof query.addListener === "function") query.addListener(onChange);
      return function () {
        if (typeof query.removeEventListener === "function") query.removeEventListener("change", onChange);
        else if (typeof query.removeListener === "function") query.removeListener(onChange);
      };
    }, []);

    useEffect(function () {
      if (narrowTopbar !== true) return undefined;
      if (status.steady === true || status.busy === true || status.tone === "error") return undefined;
      var timer = window.setTimeout(function () {
        var base = steadyStatusRef.current;
        if (base === null) return;
        statusSeqRef.current += 1;
        setStatusRaw(Object.assign({}, base, { seq: statusSeqRef.current }));
      }, STATUS_TRANSIENT_MS);
      return function () { window.clearTimeout(timer); };
    }, [narrowTopbar, status.seq, status.steady, status.busy, status.tone]);

    useEffect(function () {
      var mode = prefs.theme === "light" || prefs.theme === "dark" ? prefs.theme : "system";
      if (mode === "system") document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", mode);
      document.documentElement.style.colorScheme = mode === "light" ? "light" : mode === "dark" ? "dark" : "light dark";
      document.documentElement.lang = prefs.lang === "en" ? "en" : "zh-CN";
    }, [prefs.theme, prefs.lang]);

    // DSH shell context: theme/lang follow the embedding page while preserving
    // the standalone UI's own preference storage format.
    useEffect(function () {
      if (!shellContext) return;
      var patch = {};
      if (shellContext.theme === "light" || shellContext.theme === "dark" || shellContext.theme === "system") {
        patch.theme = shellContext.theme;
      }
      if (shellContext.lang === "zh" || shellContext.lang === "en") patch.lang = shellContext.lang;
      if (patch.theme === undefined && patch.lang === undefined) return;
      State.commitPrefs(patch);
    }, [shellContext && shellContext.theme, shellContext && shellContext.lang]);

    // Fourth-column appearance is owned by this document, not by any external
    // wallpaper plugin: opacity applies to the workbench's own surfaces
    // unconditionally (no theme-token inspection), and the wallpaper source is
    // either a custom image from prefs or the page background the shell read
    // directly from body/html/.dsw-skil-bg. Cross-origin frames and <webview>
    // composite with an opaque backdrop, so the parent image can never show
    // through directly: the guest paints it itself — for the page image, sized
    // to the parent viewport and offset by minus the column origin so the slice
    // continues seamlessly; for a custom image, cover the column. The shell
    // elides the image string from updates when this document already holds it
    // (`image === ""` + matching `imageLen`); `wallpaperImageCache` keeps it.
    useEffect(function () {
      var appearance = prefs.appearance || State.DEFAULT_APPEARANCE;
      var root = document.documentElement;
      var bodyStyle = document.body.style;
      var opacity = typeof appearance.opacity === "number" && isFinite(appearance.opacity) ? Math.min(100, Math.max(0, Math.round(appearance.opacity))) : 100;
      if (opacity >= 100) {
        root.removeAttribute("data-wsr-opacity");
        root.style.removeProperty("--wsr-surface-opacity");
        root.style.removeProperty("--wsr-surface-opacity-subtle");
      } else {
        root.setAttribute("data-wsr-opacity", "on");
        root.style.setProperty("--wsr-surface-opacity", opacity + "%");
        root.style.setProperty("--wsr-surface-opacity-subtle", Math.round((opacity * 55) / 62) + "%");
      }
      var image = "";
      var geometry = null;
      if (appearance.wallpaper === "custom") {
        image = wallpaperCssValue(appearance.image);
      } else if (appearance.wallpaper === "page" && shellContext && shellContext.wallpaper) {
        var wp = shellContext.wallpaper;
        var raw = typeof wp.image === "string" ? wp.image : "";
        if (raw === "" && wp.imageLen > 0 && wallpaperImageCache.length === wp.imageLen) {
          raw = wallpaperImageCache;
        } else if (raw !== "") {
          wallpaperImageCache = raw;
        }
        if (raw !== "") {
          image = raw;
          geometry = wp;
        }
      }
      bodyStyle.backgroundImage = "";
      bodyStyle.backgroundAttachment = "";
      bodyStyle.backgroundRepeat = "";
      bodyStyle.backgroundSize = "";
      bodyStyle.backgroundPosition = "";
      root.style.removeProperty("--wsr-wallpaper-veil");
      if (image === "") {
        root.removeAttribute("data-wsr-wallpaper");
        return;
      }
      root.setAttribute("data-wsr-wallpaper", "on");
      var veil = typeof appearance.veil === "number" && isFinite(appearance.veil) ? Math.min(1, Math.max(0, appearance.veil)) : 0;
      root.style.setProperty("--wsr-wallpaper-veil", String(veil));
      bodyStyle.backgroundImage = image;
      bodyStyle.backgroundAttachment = "fixed";
      bodyStyle.backgroundRepeat = "no-repeat";
      if (geometry && geometry.width > 0 && geometry.height > 0) {
        bodyStyle.backgroundSize = geometry.width + "px " + geometry.height + "px";
        bodyStyle.backgroundPosition = "-" + geometry.x + "px -" + geometry.y + "px";
      } else {
        bodyStyle.backgroundSize = "cover";
        bodyStyle.backgroundPosition = "center";
      }
    }, [prefs.appearance, shellContext && shellContext.wallpaper]);

    useEffect(function () {
      if (!shellContext || typeof shellContext.workspaceId !== "string" || shellContext.workspaceId === "") return;
      if (workspaces.length === 0) return;
      var target = shellContext.workspaceId;
      var known = false;
      for (var itemIndex = 0; itemIndex < workspaces.length; itemIndex += 1) {
        if (workspaces[itemIndex].id === target) {
          known = true;
          break;
        }
      }
      if (!known) return;
      if (lastShellWorkspaceRef.current === target) return;
      lastShellWorkspaceRef.current = target;
      if (workspaceId === target) return;
      try { sessionStorage.setItem("wsr_daemon_workspace", target); } catch (_unavailable) { /* session only */ }
      setWorkspaceId(target);
      applyStatus({ text: t("app.loadingTree"), tone: "", busy: true });
    }, [shellContext && shellContext.workspaceId, workspaces, workspaceId]);

    async function loadBootstrap() {
      var seq = ++bootSeqRef.current;
      if (token === "") {
        setFatal(t("app.noToken"));
        applyStatus({ text: t("app.noToken"), tone: "error" });
        return;
      }
      applyStatus({ text: t("app.connecting"), tone: "", busy: true });
      try {
        var boot = await client.bootstrap();
        if (seq !== bootSeqRef.current) return;
        var list = Array.isArray(boot.workspaces) ? boot.workspaces : [];
        setWorkspaces(list);
        setFatal("");
        if (list.length === 0) {
          setFatal(t("app.noWorkspace"));
          applyStatus({ text: t("app.noWorkspace"), tone: "error" });
          return;
        }
        var remembered = "";
        try { remembered = sessionStorage.getItem("wsr_daemon_workspace") || ""; } catch (_unavailable) { remembered = ""; }
        var chosen = list.some(function (item) { return item.id === remembered; }) ? remembered : list[0].id;
        setWorkspaceId(chosen);
        applyStatus({ text: tf(t, "app.connectedVersion", { version: String(boot.version || "") }), tone: "", steady: true });
      } catch (error) {
        if (seq !== bootSeqRef.current) return;
        applyStatus({ text: tf(t, "app.connectFailedDetail", { message: Api.errorMessage(error) }), tone: "error" });
        if (workspaces.length === 0) setFatal(t("app.connectFailed"));
      }
    }

    useEffect(function () {
      void loadBootstrap();
      return function () { bootSeqRef.current += 1; };
    }, []);

    var workspace = null;
    for (var index = 0; index < workspaces.length; index += 1) {
      if (workspaces[index].id === workspaceId) {
        workspace = workspaces[index];
        break;
      }
    }

    function selectWorkspace(nextId) {
      if (typeof nextId !== "string" || nextId === workspaceId) return;
      try { sessionStorage.setItem("wsr_daemon_workspace", nextId); } catch (_unavailable) { /* session only */ }
      setWorkspaceId(nextId);
      applyStatus({ text: t("app.loadingTree"), tone: "", busy: true });
    }

    if (workspace === null) {
      return h(
        "div",
        { className: "wsr-fatal" },
        h("div", { className: "wsr-fatalCard" },
          h("div", { className: "wsr-brand" }, t("app.title"), h("span", { className: "wsr-badge" }, t("app.badge"))),
          h("p", { className: "wsr-fatalText" }, fatal || status.text),
          h(
            Button,
            { variant: "primary", size: "sm", onClick: function () { void loadBootstrap(); } },
            t("app.retry"),
          ),
        ),
      );
    }

    return h(Workbench, {
      key: workspace.id,
      client: client,
      workspace: workspace,
      workspaces: workspaces,
      t: t,
      prefs: prefs,
      commitPrefs: State.commitPrefs,
      status: status,
      setStatus: applyStatus,
      narrowTopbar: narrowTopbar,
      onSelectWorkspace: selectWorkspace,
      shellEvent: shellEvent,
      shellContext: shellContext,
    });
  }

  class ErrorBoundary extends React.Component {
    constructor(props) {
      super(props);
      this.state = { error: null };
    }
    static getDerivedStateFromError(error) {
      return { error: error };
    }
    componentDidCatch(error, info) {
      State.diagWrite({ error: (error && error.message) || String(error), stack: error && error.stack, componentStack: info && info.componentStack });
      try {
        console.error("dsh-workspace-extsidebar standalone UI:", error);
      } catch (_noConsole) {
        /* ignore */
      }
      if (this.props.client) {
        try { this.props.client.clientLog("standalone-ui", error); } catch (_ignored) { /* logging is best effort */ }
      }
    }
    render() {
      if (this.state.error !== null) {
        return h(
          "div",
          { className: "wsr-fatal" },
          h(
            "div",
            { className: "wsr-fatalCard" },
            h("div", { className: "wsr-brand" }, "工作区工作台"),
            h("p", { className: "wsr-fatalText" }, "界面渲染失败：" + String((this.state.error && this.state.error.message) || this.state.error)),
            h(
              Button,
              { variant: "primary", size: "sm", onClick: function () { window.location.reload(); } },
              "重新加载",
            ),
          ),
        );
      }
      return this.props.children;
    }
  }

  function reportBootError(client, scope, error) {
    State.diagWrite({ error: "[" + scope + "] " + Api.errorMessage(error) });
    try { console.error("dsh-workspace-extsidebar standalone:", scope, error); } catch (_noConsole) { /* ignore */ }
    if (client) {
      try { client.clientLog(scope, error); } catch (_ignored) { /* best effort */ }
    }
  }

  function installGlobalHooks(client) {
    var errors = 0;
    function report(scope, error) {
      if (errors >= 30) return;
      errors += 1;
      reportBootError(client, scope, error);
    }
    window.addEventListener("error", function (event) {
      report("window.error", (event && event.error) || (event && event.message) || "window error");
    });
    window.addEventListener("unhandledrejection", function (event) {
      report("window.unhandledrejection", event && event.reason);
    });
  }

  function readFragmentToken() {
    var fromHash = "";
    try {
      var params = new URLSearchParams(location.hash.replace(/^#/, ""));
      fromHash = params.get("access_token") || "";
    } catch (_unavailable) {
      fromHash = "";
    }
    if (fromHash !== "") {
      try {
        history.replaceState(null, "", location.pathname + location.search);
      } catch (_unavailable) {
        /* keep hash when history is unavailable */
      }
      try { sessionStorage.setItem("wsr_daemon_token", fromHash); } catch (_unavailable) { /* memory only */ }
    }
    return fromHash;
  }

  function readSessionToken() {
    try {
      return sessionStorage.getItem("wsr_daemon_token") || "";
    } catch (_unavailable) {
      return "";
    }
  }

  function normalizeLegacy(raw) {
    if (raw === null || raw === undefined || typeof raw !== "object") return null;
    var prefs = raw.prefs !== null && typeof raw.prefs === "object" && !Array.isArray(raw.prefs) ? raw.prefs : null;
    var workspace = raw.workspace !== null && typeof raw.workspace === "object" && !Array.isArray(raw.workspace) ? raw.workspace : null;
    var workspaceId = typeof raw.workspaceId === "string" && raw.workspaceId !== "" ? raw.workspaceId : null;
    if (prefs === null && workspace === null) return null;
    return { prefs: prefs, workspaceId: workspaceId, workspace: workspace };
  }

  function normalizeWallpaperContext(raw) {
    if (raw === null || raw === undefined || typeof raw !== "object") return null;
    return {
      active: raw.active === true,
      image: typeof raw.image === "string" && raw.image !== "" ? raw.image : "",
      imageLen: typeof raw.imageLen === "number" && isFinite(raw.imageLen) ? raw.imageLen : 0,
      x: typeof raw.x === "number" && isFinite(raw.x) ? raw.x : 0,
      y: typeof raw.y === "number" && isFinite(raw.y) ? raw.y : 0,
      width: typeof raw.width === "number" && isFinite(raw.width) ? raw.width : 0,
      height: typeof raw.height === "number" && isFinite(raw.height) ? raw.height : 0,
    };
  }

  function normalizeShellContext(raw) {
    if (raw === null || raw === undefined || typeof raw !== "object") return null;
    return {
      workspaceId: typeof raw.workspaceId === "string" && raw.workspaceId !== "" ? raw.workspaceId : null,
      title: typeof raw.title === "string" ? raw.title : "",
      workspacePath: typeof raw.workspacePath === "string" ? raw.workspacePath : "",
      activeSessionId: typeof raw.activeSessionId === "string" ? raw.activeSessionId : null,
      theme: raw.theme === "light" || raw.theme === "dark" ? raw.theme : "system",
      resolvedTheme: raw.resolvedTheme === "dark" ? "dark" : "light",
      lang: raw.lang === "en" ? "en" : "zh",
      locale: typeof raw.locale === "string" ? raw.locale : "",
      width: typeof raw.width === "number" && isFinite(raw.width) ? raw.width : null,
      preference: typeof raw.preference === "number" && isFinite(raw.preference) ? raw.preference : null,
      shown: raw.shown === true,
      canShow: raw.canShow === true,
      wallpaper: normalizeWallpaperContext(raw.wallpaper),
      openPath: typeof raw.openPath === "string" ? raw.openPath : "",
      legacy: normalizeLegacy(raw.legacy),
    };
  }

  function dispatchShellEvent(type, payload) {
    shellEventSeq += 1;
    shellEventSource.set({ seq: shellEventSeq, type: type, payload: payload || {} });
  }

  function applyShellContext(raw) {
    var normalized = normalizeShellContext(raw);
    if (normalized === null) return;
    if (normalized.legacy !== null) {
      try {
        State.importLegacy(normalized.legacy);
      } catch (_migrationFailed) {
        /* migration is best effort */
      }
    }
    shellContextSource.set(normalized);
    if (normalized.openPath !== "") dispatchShellEvent("open-file", { path: normalized.openPath });
  }

  function normalizeFloatSpec(raw) {
    if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null;
    var workspaceId = typeof raw.workspaceId === "string" && raw.workspaceId !== "" ? raw.workspaceId : "";
    var rowRaw = raw.row !== null && typeof raw.row === "object" && !Array.isArray(raw.row) ? raw.row : null;
    if (workspaceId === "" || rowRaw === null) return null;
    var path = typeof rowRaw.path === "string" ? rowRaw.path : "";
    if (path === "") return null;
    var external = rowRaw.external === true;
    var token = external && typeof rowRaw.token === "string" && rowRaw.token !== "" ? rowRaw.token : undefined;
    if (external && token === undefined) return null;
    var row = {
      key: typeof rowRaw.key === "string" && rowRaw.key !== "" ? rowRaw.key : "file:" + path,
      type: "file",
      kind: "file",
      path: path,
      external: external,
      token: token,
      name: typeof rowRaw.name === "string" && rowRaw.name !== "" ? rowRaw.name : Api.baseName(path),
      cursorLine:
        typeof rowRaw.cursorLine === "number" && isFinite(rowRaw.cursorLine) && rowRaw.cursorLine > 0
          ? Math.floor(rowRaw.cursorLine)
          : 1,
    };
    var draftRaw = raw.draft !== null && typeof raw.draft === "object" && !Array.isArray(raw.draft) ? raw.draft : null;
    var draft =
      draftRaw !== null && typeof draftRaw.draft === "string" && typeof draftRaw.baselineText === "string"
        ? {
            editing: draftRaw.editing === true || draftRaw.dirty === true || draftRaw.draft !== draftRaw.baselineText,
            draft: draftRaw.draft,
            baselineText: draftRaw.baselineText,
            baselineMtime:
              typeof draftRaw.baselineMtime === "number" && isFinite(draftRaw.baselineMtime)
                ? draftRaw.baselineMtime
                : undefined,
            dirty: draftRaw.dirty === true || draftRaw.draft !== draftRaw.baselineText,
          }
        : null;
    return {
      id: typeof raw.id === "string" ? raw.id : "",
      workspaceId: workspaceId,
      row: row,
      draft: draft,
    };
  }

  var shellAppMounted = false;
  var shellMountedClient = null;

  function startApp(token, context, floatSpec) {
    if (shellAppMounted) {
      if (shellMountedClient) {
        shellMountedClient.setToken(token);
        Api.setAuthCookie(token);
      }
      if (context !== null && context !== undefined) applyShellContext(context);
      return;
    }
    shellAppMounted = true;
    var isFloat = floatSpec !== null && floatSpec !== undefined && typeof floatSpec === "object";
    var normalizedFloat = isFloat ? normalizeFloatSpec(floatSpec) : null;
    mountedFloatSpec = normalizedFloat;
    var client = Api.createDaemonClient(token);
    shellMountedClient = client;
    Api.setAuthCookie(token);
    if (context !== null && context !== undefined) applyShellContext(context);
    installGlobalHooks(client);
    State.diagWrite({ boot: true, bootAt: Date.now(), standalone: true, embedded: embeddedShell, float: isFloat ? true : undefined });
    var rootNode;
    if (isFloat) {
      if (normalizedFloat === null) {
        rootNode = h(
          "div",
          { className: "wsr-floatApp wsr-floatFallback" },
          h("div", { className: "wsr-floatFallbackCard" }, h("div", { className: "wsr-floatFallbackTitle" }, "浮窗"), h("div", { className: "wsr-floatFallbackText", role: "alert" }, "Invalid floating window payload.")),
        );
      } else {
        rootNode = h(FloatApp, { client: client, token: token, float: normalizedFloat });
      }
    } else {
      rootNode = h(App, { client: client, token: token });
    }
    ReactDOM.createRoot(appRoot).render(h(ErrorBoundary, { client: client }, rootNode));
  }

  function notifyShellReady() {
    if (!embeddedShell) return;
    if (webviewEmbedded) {
      postToShell("wsr:ui-ready", {});
      return;
    }
    try {
      window.parent.postMessage({ type: "wsr:ui-ready", protocol: 1 }, "*");
    } catch (_unavailable) {
      /* parent may be gone */
    }
  }

  var shellParentOrigin = "";

  function handleShellMessage(event) {
    if (!embeddedShell) return;
    if (event === null || event === undefined) return;
    if (webviewEmbedded) {
      // Desktop <webview> guests have no parent window; the shell posts to
      // webview.contentWindow and the message arrives with the dsh-app origin.
      if (event.origin !== "dsh-app://app") return;
    } else {
      if (event.source !== window.parent) return;
      if (shellParentOrigin === "") {
        shellParentOrigin = typeof event.origin === "string" ? event.origin : "";
      } else if (event.origin !== shellParentOrigin) {
        return;
      }
    }
    var data = event.data;
    if (data === null || data === undefined || typeof data !== "object") return;
    if (data.type === "wsr:init") {
      if (data.protocol !== undefined && data.protocol !== 1) return;
      if (webviewEmbedded) {
        if (typeof data.bridge !== "string" || data.bridge === "") return;
        webviewBridgeId = data.bridge;
      }
      var nextToken = typeof data.token === "string" ? data.token : "";
      if (nextToken === "") return;
      startApp(nextToken, data.context, data.float);
      return;
    }
    if (webviewEmbedded) {
      if (webviewBridgeId === "" || data.bridge !== webviewBridgeId) return;
    }
    if (data.type === "wsr:context") {
      applyShellContext(data.context);
      return;
    }
    if (data.type === "wsr:open-external-result" && typeof data.requestId === "string" && data.requestId !== "") {
      var openExternalWaiter = shellOpenExternalWaiters.get(data.requestId);
      if (openExternalWaiter !== undefined) {
        shellOpenExternalWaiters.delete(data.requestId);
        openExternalWaiter({
          ok: data.ok === true,
          error: typeof data.error === "string" ? data.error : "",
        });
      }
      return;
    }
    if (data.type === "wsr:list-applications-result" && typeof data.requestId === "string" && data.requestId !== "") {
      var applicationsWaiter = shellApplicationsWaiters.get(data.requestId);
      if (applicationsWaiter !== undefined) {
        shellApplicationsWaiters.delete(data.requestId);
        applicationsWaiter(data);
      }
      return;
    }
    if (data.type === "wsr:open-file" && typeof data.path === "string" && data.path !== "") {
      var openPayload = { path: data.path };
      if (typeof data.relativePath === "string" && data.relativePath !== "" && data.relativePath.length <= 4096) {
        openPayload.relativePath = data.relativePath;
      }
      if (typeof data.line === "number" && isFinite(data.line) && data.line > 0) {
        openPayload.line = Math.floor(data.line);
      }
      dispatchShellEvent("open-file", openPayload);
      return;
    }
    if (data.type === "wsr:float-drop") {
      dispatchShellEvent("float-drop", {
        workspaceId: typeof data.workspaceId === "string" ? data.workspaceId : "",
        key: typeof data.key === "string" ? data.key : "",
        x: typeof data.x === "number" && isFinite(data.x) ? data.x : undefined,
        y: typeof data.y === "number" && isFinite(data.y) ? data.y : undefined,
      });
      return;
    }
    if (data.type === "wsr:float-restore") {
      dispatchShellEvent("float-restore", {
        workspaceId: typeof data.workspaceId === "string" ? data.workspaceId : "",
        row: data.row !== null && typeof data.row === "object" && !Array.isArray(data.row) ? data.row : null,
        draft: data.draft !== null && typeof data.draft === "object" && !Array.isArray(data.draft) ? data.draft : null,
      });
      return;
    }
    if (data.type === "wsr:float-detached") {
      dispatchShellEvent("float-detached", {
        requestId: typeof data.requestId === "string" ? data.requestId : "",
        id: typeof data.id === "string" ? data.id : "",
      });
      return;
    }
    if (data.type === "wsr:float-detach-rejected") {
      dispatchShellEvent("float-detach-rejected", {
        requestId: typeof data.requestId === "string" ? data.requestId : "",
        error: typeof data.error === "string" ? data.error : "",
      });
      return;
    }
    if (data.type === "wsr:float-dock-request") {
      dispatchShellEvent("float-dock-request", { id: typeof data.id === "string" ? data.id : "" });
      return;
    }
    if (data.type === "wsr:float-close-request") {
      dispatchShellEvent("float-close-request", { id: typeof data.id === "string" ? data.id : "" });
      return;
    }
    if (data.type === "wsr:term-state" && typeof data.key === "string" && data.key !== "") {
      if (data.state !== null && data.state !== undefined && typeof data.state === "object") {
        terminalStateSourceFor(data.key).set(data.state);
      }
      return;
    }
    if (data.type === "wsr:term-recovered" && typeof data.requestId === "string" && data.requestId !== "") {
      var waiter = terminalRecoverWaiters.get(data.requestId);
      if (waiter !== undefined) {
        terminalRecoverWaiters.delete(data.requestId);
        waiter(data);
      }
    }
  }

  window.addEventListener("message", handleShellMessage);
  if (embeddedShell) {
    var fragmentToken = readFragmentToken();
    if (fragmentToken !== "") {
      startApp(fragmentToken, null);
      notifyShellReady();
    } else {
      // The shell container delivers the token over postMessage (never via
      // the iframe URL): announce readiness and wait for `wsr:init`.
      if (appRoot) appRoot.textContent = "正在连接独立工作台…";
      notifyShellReady();
    }
  } else {
    startApp(readFragmentToken() || readSessionToken(), null);
  }
})();
