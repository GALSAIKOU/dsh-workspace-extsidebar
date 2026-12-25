/**
 * dsh-workspace-extsidebar — thin DSH shell client (L2 Phase 3).
 *
 * This module is intentionally small: it owns only the workspacebar seat
 * container and the column's DSH entry points, and embeds the standalone
 * workbench UI from the Workbench Daemon origin in a cross-origin iframe
 * (OOPIF on Desktop; opposite loopback family on local Web).
 *
 * Responsibilities kept in the DSH page:
 *   - workspacebar seat container (iframe, loading/error fallback, retry);
 *   - footer toggle, settings switch and `sidebar.workspace.toggle` shortcut;
 *   - global shown (`dsh.workspace-region.v1.global`) and per-workspace
 *     width persistence (`dsh.workspace-region.v1.<id>`, keeping legacy `tabs`);
 *   - a small postMessage context bridge: workspace/theme/locale/width/show
 *     to the UI, plus token handshake (token never enters the iframe URL).
 *
 * Every heavy view, editor, search, diff and chunk stays in the standalone
 * bundle served by the daemon; the legacy `client.js` is not loaded by the
 * DSH page in this configuration.
 */
window.__ModuleLoader__.load({
  id: "dsh-workspace-extsidebar",
  factory(require) {
    let React;
    try {
      React = require("react");
    } catch (error) {
      try {
        console.error("dsh-workspace-extsidebar: cannot load react", error);
      } catch (_noConsole) {
        /* ignore */
      }
      return { inject: [], apply() {} };
    }
    if (React === null || React === undefined || typeof React.createElement !== "function") {
      return { inject: [], apply() {} };
    }

    const h = React.createElement;
    const { useEffect, useRef, useState } = React;
    const NS = "workspaceRegion";
    const SHORTCUT_ID = "sidebar.workspace.toggle";
    const PERSIST_PREFIX = "dsh.workspace-region.v1.";
    const DIAG_KEY = "dsh.workspace-region.diag.v1";
    const DIAG_REV = "0.9.0";
    const WORKSPACEBAR_MIN = 300;
    const SHELL_VERSION = "0.9.0";
    const LOOPBACK_V4 = [127, 0, 0, 1].join(".");
    const WEBVIEW_MSG_PREFIX = "__WSR_WEBVIEW__:";
    // One shell-lifetime Desktop webview partition: workspace switches are
    // delivered as wsr:context (guest state is keyed by workspaceId), so the
    // lease must not be scoped to the initially active workspace.
    const DESKTOP_WEBVIEW_STORAGE_KEY = "dsh-workspace-extsidebar:workspacebar";

    const zh = {
      "footer.label": "工作区侧边栏",
      "footer.aria": "切换工作区侧边栏（第四栏）",
      "footer.concededTitle": "第四栏已打开，但窗口过窄暂时让位；点击可将其收起",
      "setting.title": "工作区侧边栏（第四栏）",
      "setting.description": "在会话区域右侧显示独立的第四栏：绑定当前工作区的工作台（文件 / 改动 / Git / 任务 / 终端）。开关全局生效，宽度按工作区记忆。需要四栏布局 fork（dsh-client-ui-layout-4col）。",
      "setting.hintFork": "未检测到四栏布局 fork：请安装 dsh-client-ui-layout-4col 后刷新客户端。",
      "setting.status.off": "已收起：第四栏不占用布局空间",
      "setting.status.conceded": "已展开，但窗口宽度不足，第四栏暂时让位给会话侧边栏",
      "setting.status.none": "当前会话不属于任何工作区",
      "setting.status.on": "已展开：显示当前工作区的工作台（独立进程 UI）",
      "shell.title": "工作区工作台",
      "shell.loading": "正在启动独立工作台…",
      "shell.connecting": "正在连接独立工作台…",
      "shell.retry": "重试",
      "shell.restart": "重启独立工作台",
      "shell.error": "独立工作台不可用：{message}",
      "shell.noWorkspace": "当前没有可用的工作区。打开一个工作区会话后重试。",
      "shell.noWorkspaceSession": "当前会话不属于任何工作区；第四栏仅在打开属于某工作区的会话时显示内容。",
      "shell.remoteHint": "当前页面通过非 loopback 地址访问；同源代理未能加载独立工作台。请确认反向代理转发 /workspace-region 路径，或在新窗口打开独立工作台。",
      "shell.openUnavailable": "独立工作台未能加载。",
      "shell.popout": "在新窗口打开",
      "menu.openInWorkspace": "在工作区内打开",
      "menu.openInWorkspaceFailed": "无法在工作区内打开文件",
      "menu.openInWorkspaceConceded": "第四栏因窗口过窄暂时让位；请拉宽窗口后重试",
    };
    const en = {
      "footer.label": "Workspace Sidebar",
      "footer.aria": "Toggle the workspace sidebar (fourth region)",
      "footer.concededTitle": "The fourth region is open but conceded for width; click to collapse it",
      "setting.title": "Workspace sidebar (fourth region)",
      "setting.description": "Show an independent fourth region to the right of the conversation area: the current workspace's workbench (files / changes / Git / tasks / terminals). Global toggle; per-workspace width. Requires the four-column layout fork (dsh-client-ui-layout-4col).",
      "setting.hintFork": "Four-column layout fork not detected: install dsh-client-ui-layout-4col and refresh the client.",
      "setting.status.off": "Collapsed: the fourth region reserves no layout space",
      "setting.status.conceded": "Expanded, but the frame is too narrow for both columns; the fourth region is conceded",
      "setting.status.none": "The current session belongs to no workspace",
      "setting.status.on": "Expanded: shows the current workspace's workbench (standalone UI process)",
      "shell.title": "Workspace Workbench",
      "shell.loading": "Starting the standalone workbench…",
      "shell.connecting": "Connecting to the standalone workbench…",
      "shell.retry": "Retry",
      "shell.restart": "Restart workbench",
      "shell.error": "Standalone workbench unavailable: {message}",
      "shell.noWorkspace": "No workspace is available. Open a workspace session and retry.",
      "shell.noWorkspaceSession": "The current session belongs to no workspace; the fourth region shows content only for a session of some workspace.",
      "shell.remoteHint": "This non-loopback page could not load the workbench through the same-origin proxy. Check that the reverse proxy forwards /workspace-region, or open the standalone workbench in a new window.",
      "shell.openUnavailable": "The standalone workbench failed to load.",
      "shell.popout": "Open in new window",
      "menu.openInWorkspace": "Open in workspace",
      "menu.openInWorkspaceFailed": "Could not open the file in the workspace",
      "menu.openInWorkspaceConceded": "The fourth region was conceded for width; widen the window and try again",
    };

    function service(ctx, name) {
      try {
        return typeof ctx?.get === "function" ? ctx.get(name) : undefined;
      } catch {
        return undefined;
      }
    }

    function localized(t, key, zhText, enText) {
      try {
        const value = typeof t === "function" ? t(key) : key;
        if (typeof value === "string" && value !== "" && value !== key) return value;
      } catch {
        /* fall back */
      }
      return zhText || enText || key;
    }

    function formatTemplate(text, values) {
      let out = String(text || "");
      for (const key of Object.keys(values || {})) {
        out = out.split(`{${key}}`).join(String(values[key]));
      }
      return out;
    }

    function createSource(initial) {
      let snapshot = initial;
      const listeners = new Set();
      return {
        getSnapshot() {
          return snapshot;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        set(next) {
          if (next === snapshot) return;
          snapshot = next;
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch (_badListener) {
              /* listeners must not break state propagation */
            }
          }
        },
      };
    }

    function useSource(source) {
      const read = () => source.getSnapshot();
      if (typeof React.useSyncExternalStore === "function") {
        return React.useSyncExternalStore(source.subscribe, read, read);
      }
      return read();
    }

    /* ------------------------------------------------------------------ *
     * Persistence (same key domain as the legacy column)                   *
     * ------------------------------------------------------------------ */

    function readPersistedRaw(workspaceId) {
      if (typeof workspaceId !== "string" || workspaceId === "") return null;
      try {
        const raw = localStorage.getItem(PERSIST_PREFIX + workspaceId);
        if (typeof raw !== "string" || raw === "") return null;
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }

    function readPersisted(workspaceId) {
      const parsed = readPersistedRaw(workspaceId);
      if (parsed === null) return null;
      const width =
        typeof parsed.width === "number" && Number.isFinite(parsed.width)
          ? Math.max(WORKSPACEBAR_MIN, Math.round(parsed.width))
          : null;
      return { shown: parsed.shown === true, width };
    }

    function writePersistedPatch(workspaceId, patch) {
      if (typeof workspaceId !== "string" || workspaceId === "") return;
      try {
        const current = readPersistedRaw(workspaceId) || { width: null };
        const next = { ...current, ...patch };
        const serialized = JSON.stringify(next);
        if (localStorage.getItem(PERSIST_PREFIX + workspaceId) === serialized) return;
        localStorage.setItem(PERSIST_PREFIX + workspaceId, serialized);
      } catch {
        /* preference still applies to this page */
      }
    }

    const GLOBAL_KEY = PERSIST_PREFIX + "global";

    function readGlobalShownState() {
      try {
        const raw = localStorage.getItem(GLOBAL_KEY);
        const parsed = typeof raw === "string" && raw !== "" ? JSON.parse(raw) : null;
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.shown === true : null;
      } catch {
        return null;
      }
    }

    function writeGlobalShown(shown) {
      try {
        const next = JSON.stringify({ shown: shown === true });
        if (localStorage.getItem(GLOBAL_KEY) !== next) localStorage.setItem(GLOBAL_KEY, next);
      } catch {
        /* preference still applies to this page */
      }
    }

    function resolveGlobalShown(workspaceId) {
      const stored = readGlobalShownState();
      if (stored !== null) return stored;
      if (typeof workspaceId !== "string" || workspaceId === "") return false;
      const legacy = readPersisted(workspaceId);
      const shown = legacy !== null && legacy.shown === true;
      writeGlobalShown(shown);
      return shown;
    }

    function writePrefsMerge(patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
      const keys = Object.keys(patch);
      if (keys.length === 0 || keys.length > 32) return;
      const allowed = new Set(["theme", "lang", "wrapLines", "autoSave", "treeCompact", "mdToc", "treeSort", "hiddenTypes", "instRows", "autoEdit", "mdPreview", "shortcuts", "tortoise", "search", "searchPresets", "appearance"]);

      try {
        const key = PERSIST_PREFIX + "prefs.v2";
        let current = {};
        const raw = localStorage.getItem(key);
        if (typeof raw === "string" && raw !== "") {
          try {
            const parsed = JSON.parse(raw);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
          } catch {
            current = {};
          }
        }
        const next = { ...current };
        let changed = false;
        for (const field of keys) {
          if (!allowed.has(field)) continue;
          const value = patch[field];
          if (field === "theme" || field === "lang" || field === "wrapLines" || field === "autoSave" || field === "treeCompact" || field === "mdToc" || field === "autoEdit" || field === "mdPreview") {
            next[field] = value === true || value === false || typeof value === "string" ? value : Boolean(value);
            changed = true;
          } else if (field === "instRows") {
            next[field] = value === 2 ? 2 : 1;
            changed = true;
          } else if (field === "treeSort" || field === "search" || field === "shortcuts" || field === "tortoise") {
            if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
            next[field] = JSON.parse(JSON.stringify(value));
            changed = true;
          } else if (field === "appearance") {
            if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
            const appearance = {};
            if (value.opacity === "opaque" || value.opacity === "semi" || value.opacity === "transparent") appearance.opacity = value.opacity;
            if (value.wallpaper === "page" || value.wallpaper === "custom" || value.wallpaper === "none") appearance.wallpaper = value.wallpaper;
            if (typeof value.image === "string") appearance.image = value.image.length > 3 * 1024 * 1024 ? "" : value.image;
            if (typeof value.veil === "number" && Number.isFinite(value.veil)) appearance.veil = Math.min(1, Math.max(0, value.veil));
            next[field] = appearance;
            changed = true;
          } else if (field === "hiddenTypes" || field === "searchPresets") {
            if (!Array.isArray(value)) continue;
            next[field] = value.slice(0, 64);
            changed = true;
          }
        }
        if (!changed) return;
        const serialized = JSON.stringify(next);
        if (serialized.length > 4 * 1024 * 1024) return;
        if (localStorage.getItem(key) !== serialized) localStorage.setItem(key, serialized);
      } catch {
        /* preference still applies to the embedded UI */
      }
    }

    function diagWrite(patch) {
      try {
        if (typeof localStorage === "undefined") return;
        let current = {};
        const raw = localStorage.getItem(DIAG_KEY);
        if (typeof raw === "string" && raw !== "") {
          try {
            current = JSON.parse(raw) || {};
          } catch {
            current = {};
          }
        }
        const errors = Array.isArray(current.errors) ? current.errors : [];
        if (patch && typeof patch.error === "string") {
          errors.push({
            at: Date.now(),
            message: patch.error,
            stack: typeof patch.stack === "string" ? patch.stack.slice(0, 900) : undefined,
          });
        }
        const next = { ...current, ...patch, rev: DIAG_REV, at: Date.now() };
        if (errors.length > 0) next.errors = errors.slice(-8);
        localStorage.setItem(DIAG_KEY, JSON.stringify(next));
      } catch {
        /* diagnostics are best effort */
      }
    }

    let errorReports = 0;
    function reportError(scope, error) {
      const message = error instanceof Error ? error.message : String(error ?? "unknown error");
      diagWrite({ error: `[shell:${scope}] ${message}`, stack: error instanceof Error ? error.stack : undefined });
      try {
        console.error(`dsh-workspace-extsidebar shell: ${scope}`, error);
      } catch {
        /* ignore */
      }
      if (errorReports >= 20) return;
      errorReports += 1;
      try {
        if (typeof fetch !== "function") return;
        const request = fetch("/workspace-region/clientlog", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          keepalive: true,
          body: JSON.stringify({
            scope: `shell:${scope}`,
            message: message.slice(0, 2000),
            stack: error instanceof Error && typeof error.stack === "string" ? error.stack.slice(0, 4000) : undefined,
          }),
        });
        if (request && typeof request.catch === "function") request.catch(() => {});
      } catch {
        /* best effort */
      }
    }

    /* ------------------------------------------------------------------ *
     * DSH terminal bridge + legacy persistence helpers (Phase 4)           *
     * ------------------------------------------------------------------ */

    function normalizeHostPath(value) {
      if (typeof value !== "string") return "";
      let text = value.trim();
      if (text === "" || text.length > 4096 || /[\u0000-\u001f\u007f]/.test(text)) return "";
      text = text.replace(/\\/g, "/");
      let prefix = "";
      let rest = text;
      const unc = /^\/\/([^/]+)\/([^/]+)(\/.*)?$/.exec(text);
      if (unc) {
        prefix = "//" + unc[1].toLowerCase() + "/" + unc[2].toLowerCase();
        rest = unc[3] || "/";
      } else if (/^[A-Za-z]:/.test(text)) {
        prefix = text.slice(0, 2).toLowerCase();
        rest = text.slice(2);
        if (rest !== "" && rest.charAt(0) !== "/") return "";
      } else if (text.charAt(0) === "/") {
        prefix = "/";
        rest = text;
      } else {
        return "";
      }
      const parts = [];
      for (const segment of rest.split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
          if (parts.length === 0) return "";
          parts.pop();
          continue;
        }
        parts.push(segment);
      }
      if (prefix === "/") return "/" + parts.join("/");
      if (prefix.startsWith("//")) return prefix + (parts.length > 0 ? "/" + parts.join("/") : "");
      return prefix + "/" + parts.join("/");
    }

    function hostPathInsideWorkspace(rootValue, targetValue) {
      const root = normalizeHostPath(rootValue);
      const target = normalizeHostPath(targetValue);
      if (root === "" || target === "") return false;
      // Windows drive/UNC paths are case-insensitive; POSIX paths stay exact.
      const fold = root.charAt(0) !== "/" || root.startsWith("//");
      const normalizedRoot = fold ? root.toLowerCase() : root;
      const normalizedTarget = fold ? target.toLowerCase() : target;
      if (normalizedTarget === normalizedRoot) return true;
      return normalizedTarget.startsWith(normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/");
    }

    /** Workspace-relative forward-slash path, or "" when outside/equal to the root. */
    function hostPathRelativeToWorkspace(rootValue, targetValue) {
      const root = normalizeHostPath(rootValue);
      const target = normalizeHostPath(targetValue);
      if (root === "" || target === "") return "";
      const fold = root.charAt(0) !== "/" || root.startsWith("//");
      const normalizedRoot = fold ? root.toLowerCase() : root;
      const normalizedTarget = fold ? target.toLowerCase() : target;
      const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/";
      if (!normalizedTarget.startsWith(prefix) || target.length <= prefix.length) return "";
      return target.slice(prefix.length);
    }

    function joinWorkspaceRelativePath(rootValue, rawValue) {
      const root = normalizeHostPath(rootValue);
      const raw = typeof rawValue === "string" ? rawValue.trim() : "";
      if (root === "" || raw === "") return "";
      const rel = raw.replace(/\\/g, "/");
      if (rel.charAt(0) === "/" || /^[A-Za-z]:/.test(rel) || /[\u0000-\u001f\u007f]/.test(rel)) return "";
      const joined = normalizeHostPath(root.replace(/\/+$/, "") + "/" + rel);
      if (joined === "" || !hostPathInsideWorkspace(root, joined)) return "";
      return joined;
    }

    /* ------------------------------------------------------------------ *
     * Context menu -> fourth-column file open bridge                      *
     * ------------------------------------------------------------------ */

    const PENDING_OPEN_TTL_MS = 15000;
    let pendingOpenRequest = null;
    let pendingOpenTimer = null;
    let shellOpenFlush = null;
    let recentClickAt = 0;
    let recentForeignSession = null;

    function clearPendingOpen() {
      if (pendingOpenTimer !== null) {
        try {
          clearTimeout(pendingOpenTimer);
        } catch {
          /* ignore */
        }
        pendingOpenTimer = null;
      }
      pendingOpenRequest = null;
    }

    function armPendingOpen(request) {
      clearPendingOpen();
      pendingOpenRequest = request;
      pendingOpenTimer = setTimeout(() => {
        if (pendingOpenRequest === request) {
          pendingOpenRequest = null;
          pendingOpenTimer = null;
        }
      }, PENDING_OPEN_TTL_MS);
      if (pendingOpenTimer && typeof pendingOpenTimer.unref === "function") pendingOpenTimer.unref();
    }

    function takePendingOpen(workspaceId) {
      const request = pendingOpenRequest;
      if (!request || request.workspaceId !== workspaceId) return null;
      clearPendingOpen();
      return request;
    }

    function cancelPendingOpen(workspaceId) {
      const request = pendingOpenRequest;
      if (!request) return false;
      if (typeof workspaceId === "string" && workspaceId !== "" && request.workspaceId !== workspaceId) return false;
      clearPendingOpen();
      return true;
    }

    function pendingOpenPayload(request) {
      const payload = { path: request.path };
      if (typeof request.relativePath === "string" && request.relativePath !== "") payload.relativePath = request.relativePath;
      if (typeof request.line === "number" && request.line > 0) payload.line = request.line;
      return payload;
    }

    /** Resolve a clicked file-menu target into an absolute path + optional workspace-relative path/line. */
    function resolveWorkbenchTarget(ctx, target) {
      if (!target || typeof target !== "object") return null;
      const region = regionSource.getSnapshot();
      if (typeof region.workspaceId !== "string" || region.workspaceId === "") return null;
      const workspace = workspaceOf(ctx, target.sessionId);
      if (!workspace || workspace.workspaceId !== region.workspaceId) return null;
      const root = typeof workspace.path === "string" && workspace.path !== "" ? workspace.path : region.workspacePath;
      const raw = typeof target.path === "string" ? target.path.trim() : "";
      if (typeof root !== "string" || root === "" || raw === "") return null;
      let abs = normalizeHostPath(raw);
      if (abs === "") {
        abs = joinWorkspaceRelativePath(root, raw);
        if (abs === "") return null;
      }
      if (hostPathInsideWorkspace(root, abs) && hostPathRelativeToWorkspace(root, abs) === "") return null;
      const relativePath = hostPathRelativeToWorkspace(root, abs);
      const line =
        typeof target.line === "number" && isFinite(target.line) && target.line > 0
          ? Math.floor(target.line)
          : undefined;
      return { workspaceId: region.workspaceId, path: abs, relativePath, line };
    }

    function requestOpenInWorkbench(ctx, target) {
      try {
        if (!ctx) return false;
        const layout = layoutOf(ctx);
        const region = regionSource.getSnapshot();
        if (layout === undefined || region.broken === true) return false;
        const info = resolveWorkbenchTarget(ctx, target);
        if (!info) return false;
        armPendingOpen({
          workspaceId: info.workspaceId,
          path: info.path,
          relativePath: info.relativePath,
          line: info.line,
        });
        if (region.shown !== true) toggleRegion(ctx, true);
        if (typeof shellOpenFlush === "function") {
          try {
            shellOpenFlush();
          } catch (error) {
            reportError("open-file-flush", error);
          }
        }
        return true;
      } catch (error) {
        reportError("open-in-workbench", error);
        return false;
      }
    }

    function menuTranslate(ctx) {
      const locale = service(ctx, "locale");
      try {
        return locale && typeof locale.bind === "function" ? locale.bind(NS) : undefined;
      } catch {
        return undefined;
      }
    }

    function registerFileContextMenu(ctx) {
      if (!ctx || typeof ctx.inject !== "function") return;
      try {
        ctx.inject(["contextMenus"], (menuCtx) => {
          try {
            const menus = menuCtx?.contextMenus || service(menuCtx, "contextMenus");
            if (!menus || typeof menus.register !== "function") return;
            const t = menuTranslate(ctx);
            menuCtx.effect(
              () =>
                menus.register({
                  id: "workspace-extsidebar.openInWorkspace",
                  target: "file",
                  order: 90,
                  resolve: (target) => {
                    try {
                      if (layoutOf(ctx) === undefined || resolveWorkbenchTarget(ctx, target) === null) return [];
                      return [
                        {
                          id: "openInWorkspace",
                          label: localized(t, "menu.openInWorkspace", zh["menu.openInWorkspace"], en["menu.openInWorkspace"]),
                          failureLabel: localized(
                            t,
                            "menu.openInWorkspaceFailed",
                            zh["menu.openInWorkspaceFailed"],
                            en["menu.openInWorkspaceFailed"],
                          ),
                          run: () => {
                            if (!requestOpenInWorkbench(ctx, target)) throw new Error("workspace workbench unavailable");
                          },
                        },
                      ];
                    } catch (error) {
                      reportError("context-menu-resolve", error);
                      return [];
                    }
                  },
                }),
              "dsh-workspace-extsidebar: file context menu",
            );
          } catch (error) {
            reportError("context-menu", error);
          }
        });
      } catch (error) {
        reportError("context-menu-inject", error);
      }
    }

    function openExternalFromUi(ctx, data, region, reply) {
      const requestId =
        typeof data?.requestId === "string" && data.requestId.length > 0 && data.requestId.length <= 80
          ? data.requestId
          : "";
      function answer(ok, error) {
        if (requestId === "" || typeof reply !== "function") return;
        try {
          reply("wsr:open-external-result", {
            requestId,
            ok: ok === true,
            ...(ok === true ? {} : { error: typeof error === "string" && error !== "" ? error.slice(0, 64) : "failed" }),
          });
        } catch {
          /* frame/webview may be navigating */
        }
      }
      const rawTarget = typeof data?.path === "string" ? data.path : "";
      const target = normalizeHostPath(rawTarget);
      if (requestId === "" || target === "") {
        answer(false, "invalid");
        return;
      }
      const workspacePath = typeof region?.workspacePath === "string" ? region.workspacePath : "";
      if (!hostPathInsideWorkspace(workspacePath, rawTarget)) {
        answer(false, "outside");
        return;
      }
      const action = data.action === "reveal" ? "reveal" : "open";
      const applicationRaw = typeof data?.application === "string" ? data.application.trim() : "";
      const application =
        applicationRaw !== "" && applicationRaw.length <= 512 && !/[\u0000-\u001f\u007f]/.test(applicationRaw)
          ? applicationRaw
          : "";
      const remote = service(ctx, "remote");
      const desktopFiles = remote && remote.desktopFiles;
      if (!desktopFiles || typeof desktopFiles.open !== "function") {
        answer(false, "unavailable");
        return;
      }
      const payload = { path: rawTarget.trim() };
      if (action === "reveal") payload.action = "reveal";
      else if (application !== "") payload.application = application;
      let pending;
      try {
        pending = desktopFiles.open(payload);
      } catch {
        answer(false, "failed");
        return;
      }
      Promise.resolve(pending).then(
        (result) => answer(result !== null && result !== undefined && result.ok === true, "failed"),
        () => answer(false, "failed"),
      );
    }

    function listApplicationsFromUi(ctx, data, region, reply) {
      const requestId =
        typeof data?.requestId === "string" && data.requestId.length > 0 && data.requestId.length <= 80
          ? data.requestId
          : "";
      function answer(applications, error) {
        if (requestId === "" || typeof reply !== "function") return;
        try {
          reply("wsr:list-applications-result", {
            requestId,
            ...(error !== undefined
              ? { ok: false, error: typeof error === "string" && error !== "" ? error.slice(0, 64) : "failed" }
              : { ok: true, applications: Array.isArray(applications) ? applications : [] }),
          });
        } catch {
          /* frame/webview may be navigating */
        }
      }
      const rawTarget = typeof data?.path === "string" ? data.path : "";
      const target = normalizeHostPath(rawTarget);
      if (requestId === "" || target === "") {
        answer([], "invalid");
        return;
      }
      const workspacePath = typeof region?.workspacePath === "string" ? region.workspacePath : "";
      if (!hostPathInsideWorkspace(workspacePath, rawTarget)) {
        answer([], "outside");
        return;
      }
      const remote = service(ctx, "remote");
      const desktopFiles = remote && remote.desktopFiles;
      if (!desktopFiles || typeof desktopFiles.applications !== "function") {
        answer([]);
        return;
      }
      let pending;
      try {
        pending = desktopFiles.applications({ path: rawTarget.trim() });
      } catch {
        answer([]);
        return;
      }
      Promise.resolve(pending).then(
        (result) => {
          const value = result !== null && result !== undefined && result.ok === true ? result.value : null;
          const source = Array.isArray(value) ? value : value && Array.isArray(value.value) ? value.value : [];
          const applications = [];
          for (const item of source) {
            if (applications.length >= 20) break;
            if (!item || typeof item !== "object") continue;
            const id = typeof item.id === "string" || typeof item.id === "number" ? String(item.id).trim() : "";
            const name = typeof item.name === "string" ? item.name.trim() : "";
            if (id === "" || id.length > 256 || name === "" || name.length > 120) continue;
            if (/[\u0000-\u001f\u007f]/.test(id + name)) continue;
            applications.push({ id, name });
          }
          answer(applications);
        },
        () => answer([]),
      );
    }

    function webTerminalsOf(ctx) {
      const host = service(ctx, "webTerminals");
      if (host === undefined || host === null) return undefined;
      if (typeof host.view !== "function" || typeof host.close !== "function") return undefined;
      return host;
    }

    function terminalStateOf(state) {
      if (state === null || state === undefined || typeof state !== "object") {
        return { phase: "idle", writable: false };
      }
      const out = {
        phase: typeof state.phase === "string" ? state.phase : "idle",
        writable: state.writable === true,
      };
      if (typeof state.title === "string") out.title = state.title;
      if (typeof state.error === "string") out.error = state.error;
      if (typeof state.issue === "string") out.issue = state.issue;
      if (state.environment && typeof state.environment === "object") {
        const env = state.environment;
        out.environment = {
          cwd: typeof env.cwd === "string" ? env.cwd : "",
          maxInputBytes: typeof env.maxInputBytes === "number" ? env.maxInputBytes : 0,
          maxBufferedBytes: typeof env.maxBufferedBytes === "number" ? env.maxBufferedBytes : 0,
          maxCols: typeof env.maxCols === "number" ? env.maxCols : 0,
          maxRows: typeof env.maxRows === "number" ? env.maxRows : 0,
          scrollback: typeof env.scrollback === "number" ? env.scrollback : 0,
        };
      }
      if (state.info && typeof state.info === "object") {
        const info = state.info;
        const copy = {};
        for (const key of ["id", "title", "cwd", "cols", "rows", "state", "exitCode", "origin", "control", "error", "agentReleased", "sandboxMode"]) {
          if (info[key] !== undefined) copy[key] = info[key];
        }
        out.info = copy;
      }
      const render = state.render;
      if (render && typeof render === "object" && typeof render.revision === "number" && render.frame && typeof render.frame === "object") {
        const frame = render.frame;
        if (frame.type === "snapshot") {
          out.render = {
            revision: render.revision,
            frame: {
              type: "snapshot",
              sequence: typeof frame.sequence === "number" ? frame.sequence : 0,
              screen: typeof frame.screen === "string" ? frame.screen : "",
              info: frame.info && typeof frame.info === "object"
                ? {
                    cols: typeof frame.info.cols === "number" ? frame.info.cols : 0,
                    rows: typeof frame.info.rows === "number" ? frame.info.rows : 0,
                  }
                : undefined,
              writable: frame.writable === true,
            },
          };
        } else if (frame.type === "output") {
          out.render = {
            revision: render.revision,
            frame: {
              type: "output",
              sequence: typeof frame.sequence === "number" ? frame.sequence : 0,
              data: typeof frame.data === "string" ? frame.data : "",
            },
          };
        }
      }
      return out;
    }

    function readLegacyObject(key) {
      try {
        if (typeof localStorage === "undefined" || localStorage === null) return null;
        const raw = localStorage.getItem(key);
        if (typeof raw !== "string" || raw === "") return null;
        if (raw.length > 512 * 1024) return null;
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }

    /* ------------------------------------------------------------------ *
     * DSH context helpers                                                  *
     * ------------------------------------------------------------------ */

    const regionSource = createSource({
      forkPresent: false,
      broken: false,
      workspaceId: undefined,
      workspaceTitle: undefined,
      workspacePath: undefined,
      activeSessionId: undefined,
      shown: readGlobalShownState() === true,
      conceded: false,
      width: null,
      phase: "waiting",
    });

    let activeCtx = null;

    function currentSessionId(ctx) {
      const uiSession = service(ctx, "uiSession");
      const current = uiSession?.adapter?.current;
      if (!current || typeof current.getSnapshot !== "function") return undefined;
      try {
        const value = current.getSnapshot();
        return value === undefined || value === null ? undefined : value.key;
      } catch {
        return undefined;
      }
    }

    function workspaceOf(ctx, sessionId) {
      const workspaces = service(ctx, "workspaces");
      const list = workspaces?.list;
      if (!list || typeof list.getSnapshot !== "function") return undefined;
      if (typeof sessionId !== "string" || sessionId === "") return undefined;
      let snapshot;
      try {
        snapshot = list.getSnapshot();
      } catch {
        return undefined;
      }
      const items = snapshot?.items;
      if (!Array.isArray(items)) return undefined;
      for (const item of items) {
        if (item && Array.isArray(item.sessionIds) && item.sessionIds.indexOf(sessionId) !== -1) return item;
      }
      return undefined;
    }

    function layoutOf(ctx) {
      const layout = service(ctx, "layout");
      return layout && typeof layout.openWorkspacebar === "function" ? layout : undefined;
    }

    function reportToLayout(ctx, shown, width, updateVisibility) {
      const layout = layoutOf(ctx);
      if (layout === undefined) return;
      try {
        if (shown) {
          if (typeof width === "number") layout.setWorkspacebar(width);
          if (updateVisibility !== false) layout.openWorkspacebar(true);
        } else if (updateVisibility !== false) layout.closeWorkspacebar();
      } catch (error) {
        reportError("layout-report", error);
      }
    }

    function readThemeContext(ctx) {
      const theme = service(ctx, "theme");
      try {
        const snapshot = theme && typeof theme.getTheme === "function" ? theme.getTheme() : undefined;
        if (snapshot && snapshot.active) {
          const preference =
            snapshot.preference === "light" || snapshot.preference === "dark" ? snapshot.preference : "system";
          const resolved = snapshot.active.colorScheme === "dark" ? "dark" : "light";
          return { theme: preference, resolvedTheme: resolved };
        }
      } catch {
        /* fall through to DOM */
      }
      let dark = false;
      try {
        dark =
          document.body?.hasAttribute("data-ds-dark-theme") === true ||
          (typeof window !== "undefined" &&
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-color-scheme: dark)").matches === true);
      } catch {
        dark = false;
      }
      return { theme: "system", resolvedTheme: dark ? "dark" : "light" };
    }

    function readLocaleContext(ctx) {
      const locale = service(ctx, "locale");
      try {
        const snapshot = locale && typeof locale.getSnapshot === "function" ? locale.getSnapshot() : undefined;
        const active = snapshot && (snapshot.active || snapshot.locale);
        if (typeof active === "string" && active !== "") {
          return { locale: active, lang: active.toLowerCase().startsWith("zh") ? "zh" : "en" };
        }
      } catch {
        /* fall through to document */
      }
      const raw =
        (typeof document !== "undefined" && document.documentElement?.lang) ||
        (typeof navigator !== "undefined" && navigator.language) ||
        "en";
      return { locale: raw, lang: String(raw).toLowerCase().startsWith("zh") ? "zh" : "en" };
    }

    function isLikelyLocalPage() {
      try {
        if (typeof window !== "undefined" && window && window.dshDesktop) return true;
        const protocol = location.protocol;
        if (protocol === "dsh-app:" || protocol === "file:") return true;
        const host = String(location.hostname || "").toLowerCase();
        return host === "localhost" || host === LOOPBACK_V4 || host === "::1" || host === "[::1]" || host.startsWith("127.");
      } catch {
        return true;
      }
    }

    function desktopBrowserBridge() {
      try {
        const bridge =
          typeof window !== "undefined" && window && window.dshDesktop ? window.dshDesktop.browser : undefined;
        if (!bridge || typeof bridge.acquire !== "function" || typeof bridge.release !== "function") return undefined;
        return bridge;
      } catch {
        return undefined;
      }
    }

    function createBridgeId() {
      try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
      } catch {
        /* fall through */
      }
      return `wsr-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    }

    /* ------------------------------------------------------------------ *
     * Shell UI                                                             *
     * ------------------------------------------------------------------ */

    function WsrGlyph(props) {
      const size = props && props.size ? props.size : 14;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("rect", { x: "1", y: "2", width: "14", height: "12", rx: "2", stroke: "currentColor", strokeWidth: "1.3" }),
        h("rect", { x: "3.4", y: "4.6", width: "1.6", height: "6.8", rx: "0.6", fill: "currentColor" }),
        h("rect", { x: "6", y: "4.6", width: "4.2", height: "6.8", rx: "0.6", fill: "currentColor" }),
        h("rect", { x: "11", y: "4.6", width: "1.5", height: "6.8", rx: "0.6", fill: "currentColor" }),
      );
    }

    function footerStyle() {
      return [
        ".wsr-foot{display:flex;align-items:center;gap:8px;box-sizing:border-box;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;border-radius:var(--dsw-radius-sm);min-width:0}",
        ".wsr-foot[data-wide='true']{margin:0 4px;padding:0 8px;height:30px;text-align:left}",
        ".wsr-foot[data-wide='false']{width:28px;height:28px;padding:0;justify-content:center;flex:none}",
        ".wsr-foot:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-foot:active{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-foot:focus{outline:none}",
        ".wsr-foot:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
        ".wsr-footGlyph{display:flex;align-items:center;flex:none;color:var(--dsw-alias-label-secondary)}",
        ".wsr-foot[data-pressed='true'] .wsr-footGlyph{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-foot[data-conceded='true'] .wsr-footGlyph{color:var(--dsw-alias-state-warn-primary,#d97706)}",
        ".wsr-footLabel{font-size:13px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-foot svg{width:15px;height:15px}",
      ].join("\n");
    }

    function FooterToggleRow(props) {
      const region = useSource(regionSource);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const useShortcuts = typeof props.useShortcuts === "function" ? props.useShortcuts : () => [];
      const shortcut = useShortcuts((rows) =>
        Array.isArray(rows) ? rows.find((row) => row && row.id === SHORTCUT_ID) : undefined,
      );
      if (region.forkPresent !== true || region.broken === true) return null;
      const wide = props.wide !== false;
      const conceded = region.conceded === true;
      const label = localized(t, "footer.label", zh["footer.label"], en["footer.label"]);
      const aria = localized(t, "footer.aria", zh["footer.aria"], en["footer.aria"]);
      const concededTitle = localized(t, "footer.concededTitle", zh["footer.concededTitle"], en["footer.concededTitle"]);
      const pressed = region.shown === true;
      return h(
        React.Fragment,
        null,
        h("style", null, footerStyle()),
        h(
          "button",
          {
            type: "button",
            className: "wsr-foot",
            "data-wide": wide ? "true" : "false",
            "data-pressed": pressed || undefined,
            "data-conceded": conceded || undefined,
            "aria-pressed": pressed,
            "aria-label": wide ? undefined : aria,
            "aria-keyshortcuts": shortcut && shortcut.aria,
            "data-workspace-region-toggle": true,
            title: conceded ? concededTitle : undefined,
            onClick: () => {
              const ctx = activeCtx;
              const toggle = typeof props.toggle === "function" ? props.toggle : () => toggleRegion(ctx);
              toggle();
            },
          },
          h("span", { className: "wsr-footGlyph" }, h(WsrGlyph, { size: 15 })),
          wide
            ? h("span", { className: "wsr-footLabel" }, label)
            : h("span", { className: "wsr-srOnly" }, label),
        ),
      );
    }

    function settingsStyle() {
      return [
        ".wsr-setting-row{border-bottom:.5px solid var(--dsw-alias-border-l2);justify-content:space-between;align-items:center;gap:24px;padding:16px 0;display:flex}",
        ".wsr-setting-title{font-size:14px;line-height:20px}",
        ".wsr-setting-desc{color:var(--dsw-alias-label-secondary);margin-top:4px;font-size:12px;line-height:18px}",
        ".wsr-setting-status{color:var(--dsw-alias-label-secondary);margin-top:6px;font-size:12px;line-height:18px}",
        ".wsr-setting-hint{color:var(--dsw-alias-state-danger,#dc2626);margin-top:6px;font-size:12px;line-height:18px}",
      ].join("\n");
    }

    function RegionSettingsRow(props) {
      const region = useSource(regionSource);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const forkPresent = region.forkPresent === true;
      const enabled = forkPresent && region.shown === true;
      const title = localized(t, "setting.title", zh["setting.title"], en["setting.title"]);
      const description = localized(t, "setting.description", zh["setting.description"], en["setting.description"]);
      let statusText;
      if (!forkPresent) {
        statusText = localized(t, "setting.hintFork", zh["setting.hintFork"], en["setting.hintFork"]);
      } else if (!enabled) {
        statusText = localized(t, "setting.status.off", zh["setting.status.off"], en["setting.status.off"]);
      } else if (region.conceded === true) {
        statusText = localized(t, "setting.status.conceded", zh["setting.status.conceded"], en["setting.status.conceded"]);
      } else if (region.workspaceId === undefined) {
        statusText = localized(t, "setting.status.none", zh["setting.status.none"], en["setting.status.none"]);
      } else {
        statusText = localized(t, "setting.status.on", zh["setting.status.on"], en["setting.status.on"]);
      }
      return h(
        "div",
        { className: "wsr-setting-row", "data-workspace-region-setting": true },
        h("style", null, settingsStyle()),
        h(
          "div",
          null,
          h("div", { className: "wsr-setting-title" }, title),
          h("div", { className: "wsr-setting-desc" }, description),
          h("div", { className: forkPresent ? "wsr-setting-status" : "wsr-setting-hint" }, statusText),
        ),
        h("input", {
          type: "checkbox",
          role: "switch",
          "aria-label": title,
          "aria-checked": enabled,
          checked: enabled,
          disabled: !forkPresent,
          style: { width: "32px", height: "18px", cursor: forkPresent ? "pointer" : "default" },
          onChange: (event) => {
            const setShown = typeof props.setShown === "function" ? props.setShown : (next) => toggleRegion(activeCtx, next);
            setShown(event.target.checked === true);
          },
        }),
      );
    }

    function shellStyle() {
      return [
        // Transparent containers: the standalone UI paints its own opaque base
        // in opaque mode, while translucent modes let the embedding page (or
        // its wallpaper) show through the cross-origin frame/webview surface.
        ".wsr-shellRoot{position:absolute;top:0;bottom:0;right:0;display:flex;flex-direction:column;box-sizing:border-box;border-left:.5px solid var(--dsw-alias-border-l3);background:transparent;overflow:hidden}",
        ".wsr-shellFrame{display:block;width:100%;height:100%;border:0;background:transparent}",
        ".wsr-shellWebview{display:flex;width:100%;height:100%;border:0;background:transparent}",
        ".wsr-shellStatus{flex:1;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}",
        ".wsr-shellCard{max-width:360px;display:flex;flex-direction:column;gap:10px;padding:14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-subtle,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:0 8px 24px rgba(0,0,0,.16)}",
        ".wsr-shellCardTitle{font-size:13px;font-weight:600;line-height:18px}",
        ".wsr-shellCardText{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:break-word}",
        ".wsr-shellCardHint{font-size:11px;line-height:16px;color:var(--dsw-alias-state-warn-primary,#b45309)}",
        ".wsr-shellActions{display:flex;gap:8px;justify-content:flex-end}",
        ".wsr-shellBtn{appearance:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-active);color:inherit;font:inherit;font-size:12px;line-height:16px;padding:5px 10px;cursor:pointer}",
        ".wsr-shellBtn[data-primary='true']{background:var(--dsw-alias-state-business-primary,#2563eb);border-color:transparent;color:#fff}",
        ".wsr-srOnly{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}",
      ].join("\n");
    }

    class ShellErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      componentDidCatch(error, info) {
        reportError("render", error);
        if (info && info.componentStack) diagWrite({ componentStack: String(info.componentStack).slice(0, 900) });
      }
      render() {
        if (this.state.error) {
          const t = typeof this.props.t === "function" ? this.props.t : (key) => key;
          return h(
            "div",
            { className: "wsr-shellRoot", "data-workspace-region": true, "data-wsr-shell": true, style: { width: typeof this.props.width === "number" ? this.props.width : undefined } },
            h("style", null, shellStyle()),
            h(
              "div",
              { className: "wsr-shellStatus" },
              h(
                "div",
                { className: "wsr-shellCard", role: "alert" },
                h("div", { className: "wsr-shellCardTitle" }, localized(t, "shell.title", zh["shell.title"], en["shell.title"])),
                h("div", { className: "wsr-shellCardText" }, `${localized(t, "shell.openUnavailable", zh["shell.openUnavailable"], en["shell.openUnavailable"])} ${this.state.error && this.state.error.message ? this.state.error.message : ""}`),
              ),
            ),
          );
        }
        return this.props.children;
      }
    }

    function ShellContainer(props) {
      const ctx = props.ctx || activeCtx;
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const region = useSource(regionSource);
      const [snapshot, setSnapshot] = useState({ phase: "loading", info: null, error: "", frameKey: 0, container: "iframe" });
      const [frameReload, setFrameReload] = useState(0);
      const snapshotRef = useRef(snapshot);
      snapshotRef.current = snapshot;
      const regionRef = useRef(region);
      regionRef.current = region;
      const widthRef = useRef(props.width);
      widthRef.current = props.width;
      const preferenceRef = useRef(props.preference);
      preferenceRef.current = props.preference;
      const canShowRef = useRef(props.canShow);
      canShowRef.current = props.canShow;
      const infoRef = useRef(null);
      const tokenRef = useRef(null);
      const iframeRef = useRef(null);
      const containerHostRef = useRef(null);
      const webviewRef = useRef(null);
      const leaseRef = useRef(null);
      const bridgeIdRef = useRef("");
      const modeRef = useRef("iframe");
      const wallpaperDirtyRef = useRef(true);
      const wallpaperImageRef = useRef(null);
      const wallpaperSentImageRef = useRef(null);
      const legacyWorkspaceRef = useRef(undefined);
      const webviewFailedRef = useRef(false);
      const handleUiMessageRef = useRef(null);
      const bootSeqRef = useRef(0);
      const uiReadyRef = useRef(false);
      const loadedRef = useRef(false);
      const mountedRef = useRef(true);
      const terminalViewsRef = useRef(new Map());

      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
          bootSeqRef.current += 1;
        };
      }, []);

      useEffect(() => {
        const notify = () => sendContext();
        let offTheme = null;
        let offLocale = null;
        try {
          if (typeof ctx?.on === "function") {
            offTheme = ctx.on("theme/change", notify);
            offLocale = ctx.on("locale/change", notify);
          }
        } catch {
          /* fall back to DOM observation */
        }
        let observer = null;
        try {
          if (typeof MutationObserver === "function") {
            observer = new MutationObserver(notify);
            observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang", "data-ds-theme-source", "style"] });
            if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
          }
        } catch {
          observer = null;
        }
        // Watch generic DOM/style changes (no plugin API/event) and forward the
        // freshest page background + slice geometry, debounced per burst.
        let wallpaperObserver = null;
        let wallpaperTimer = null;
        const scheduleWallpaperRefresh = () => {
          wallpaperDirtyRef.current = true;
          if (wallpaperTimer !== null) return;
          wallpaperTimer = setTimeout(() => {
            wallpaperTimer = null;
            sendContext();
          }, 120);
        };
        try {
          if (typeof MutationObserver === "function") {
            wallpaperObserver = new MutationObserver(scheduleWallpaperRefresh);
            if (document.head) wallpaperObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
            if (document.body) wallpaperObserver.observe(document.body, { attributes: true, attributeFilter: ["style", "class"], childList: true });
            wallpaperObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
          }
        } catch {
          wallpaperObserver = null;
        }
        try {
          window.addEventListener("resize", scheduleWallpaperRefresh);
        } catch {
          /* no window */
        }
        return () => {
          try {
            if (typeof offTheme === "function") offTheme();
            if (typeof offLocale === "function") offLocale();
          } catch {
            /* ignore */
          }
          if (observer) observer.disconnect();
          if (wallpaperObserver) wallpaperObserver.disconnect();
          if (wallpaperTimer !== null) clearTimeout(wallpaperTimer);
          try {
            window.removeEventListener("resize", scheduleWallpaperRefresh);
          } catch {
            /* ignore */
          }
        };
      }, []);

      /**
       * Page background for the fourth column, read directly from body/html or
       * a known wallpaper layer without any plugin API or custom event; where
       * the page's own surfaces/tokens stand is irrelevant. Cross-origin frames
       * need the guest to paint the image itself, so we also report the frame
       * geometry for a seamless slice. Cached (DOM/style mutation invalidation)
       * and elided by `imageLen` on repeated sends — see `sendContext`.
       */
      function pageWallpaperImage() {
        const sources = [];
        try {
          if (document.body) sources.push(getComputedStyle(document.body).backgroundImage);
        } catch {
          /* body not ready */
        }
        try {
          sources.push(getComputedStyle(document.documentElement).backgroundImage);
        } catch {
          /* documentElement unavailable */
        }
        try {
          const layer = document.querySelector(".dsw-skil-bg");
          if (layer) sources.push(getComputedStyle(layer).backgroundImage);
        } catch {
          /* skin layer absent */
        }
        for (const value of sources) {
          const image = typeof value === "string" ? value.trim() : "";
          if (image !== "" && image !== "none") return image;
        }
        return "";
      }

      function readWallpaperContext() {
        try {
          if (!document.body) return { active: false, image: "", imageLen: 0, x: 0, y: 0, width: 0, height: 0 };
          if (wallpaperDirtyRef.current || wallpaperImageRef.current === null) {
            wallpaperImageRef.current = pageWallpaperImage();
            wallpaperDirtyRef.current = false;
          }
          const image = wallpaperImageRef.current;
          const frame = iframeRef.current || webviewRef.current;
          const rect = frame && typeof frame.getBoundingClientRect === "function" ? frame.getBoundingClientRect() : null;
          return {
            active: image !== "",
            image,
            imageLen: image.length,
            // The guest paints the parent-viewport-sized image and negates the
            // column offset, so `width`/`height` must be the parent viewport
            // and `x`/`y` the frame origin inside it.
            x: rect ? Math.round(rect.left) : 0,
            y: rect ? Math.round(rect.top) : 0,
            width: window.innerWidth,
            height: window.innerHeight,
          };
        } catch {
          return { active: false, image: "", imageLen: 0, x: 0, y: 0, width: 0, height: 0 };
        }
      }

      function buildContext(forceLegacy) {
        const currentRegion = regionRef.current;
        const themeCtx = readThemeContext(ctx);
        const localeCtx = readLocaleContext(ctx);
        const legacyWorkspaceId =
          typeof currentRegion.workspaceId === "string" && currentRegion.workspaceId !== ""
            ? currentRegion.workspaceId
            : null;
        // Custom wallpaper images can live in prefs; only attach legacy on init
        // and workspace changes so resize-driven context sends stay small.
        const includeLegacy = forceLegacy === true || legacyWorkspaceRef.current !== legacyWorkspaceId;
        const legacyPrefs = includeLegacy ? readLegacyObject(PERSIST_PREFIX + "prefs.v2") : null;
        const legacyWorkspace =
          includeLegacy && legacyWorkspaceId !== null ? readLegacyObject(PERSIST_PREFIX + legacyWorkspaceId) : null;
        const legacy =
          legacyPrefs !== null || legacyWorkspace !== null
            ? { prefs: legacyPrefs, workspaceId: legacyWorkspaceId, workspace: legacyWorkspace }
            : null;
        return {
          protocol: 1,
          workspaceId: typeof currentRegion.workspaceId === "string" ? currentRegion.workspaceId : null,
          title: typeof currentRegion.workspaceTitle === "string" ? currentRegion.workspaceTitle : "",
          workspacePath: typeof currentRegion.workspacePath === "string" ? currentRegion.workspacePath : "",
          activeSessionId: typeof currentRegion.activeSessionId === "string" ? currentRegion.activeSessionId : null,
          theme: themeCtx.resolvedTheme,
          resolvedTheme: themeCtx.resolvedTheme,
          themePreference: themeCtx.theme,
          lang: localeCtx.lang,
          locale: localeCtx.locale,
          width: typeof widthRef.current === "number" ? widthRef.current : null,
          preference: typeof preferenceRef.current === "number" ? preferenceRef.current : null,
          shown: currentRegion.shown === true,
          canShow: canShowRef.current === true,
          wallpaper: readWallpaperContext(),
          legacy,
        };
      }

      function originOf(info) {
        try {
          return new URL(info.url, location.href).origin;
        } catch {
          return "";
        }
      }

      function frameUrlOf(info) {
        const value = typeof info?.url === "string" ? info.url : "";
        return value.endsWith("/") ? value : `${value}/`;
      }

      function popoutUrl() {
        const info = infoRef.current || snapshotRef.current.info;
        const token = tokenRef.current;
        if (!info || typeof info.url !== "string" || info.url === "" || typeof token !== "string" || token === "") {
          return "";
        }
        try {
          const url = new URL(frameUrlOf(info), location.href);
          url.hash = `access_token=${encodeURIComponent(token)}`;
          return url.toString();
        } catch {
          return "";
        }
      }

      function openPopout() {
        const target = popoutUrl();
        if (target === "") return;
        try {
          const opened = window.open(target, "_blank", "noopener");
          if (opened) opened.opener = null;
        } catch {
          /* popup may be blocked */
        }
      }

      function postToUi(type, payload) {
        const info = infoRef.current;
        if (!info) return;
        const message = { type, protocol: 1, ...payload };
        if (modeRef.current === "desktop-webview") {
          const webview = webviewRef.current;
          if (!webview || !webview.contentWindow || !uiReadyRef.current) return;
          if (bridgeIdRef.current !== "") message.bridge = bridgeIdRef.current;
          try {
            webview.contentWindow.postMessage(message, "*");
          } catch {
            /* webview may be navigating */
          }
          return;
        }
        const frame = iframeRef.current;
        if (!frame || !frame.contentWindow) return;
        const targetOrigin = originOf(info);
        if (targetOrigin === "") return;
        try {
          frame.contentWindow.postMessage(message, targetOrigin);
        } catch {
          /* frame may be navigating */
        }
      }

      function sendContext() {
        const info = infoRef.current;
        if (!info) return;
        const message = { type: "wsr:context", protocol: 1, context: buildContext(false) };
        // Resize and other churn re-send context many times a second; the
        // wallpaper image string can be a megabyte-scale data URL, so elide it
        // whenever this frame already holds exactly that image (guests keep a
        // cache keyed by `imageLen`).
        const wp = message.context.wallpaper;
        const fullImage = wp && wp.active ? wp.image : null;
        if (wp && wp.active && wp.image !== "" && wp.image === wallpaperSentImageRef.current) {
          wp.image = "";
        }
        const markSent = () => {
          wallpaperSentImageRef.current = fullImage;
          legacyWorkspaceRef.current = message.context.workspaceId;
        };
        if (modeRef.current === "desktop-webview") {
          const webview = webviewRef.current;
          if (!webview || !webview.contentWindow || !uiReadyRef.current || bridgeIdRef.current === "") return;
          message.bridge = bridgeIdRef.current;
          try {
            webview.contentWindow.postMessage(message, "*");
          } catch {
            /* webview may be navigating */
          }
          markSent();
          return;
        }
        const frame = iframeRef.current;
        if (!frame || !frame.contentWindow) return;
        const targetOrigin = originOf(info);
        if (targetOrigin === "") return;
        try {
          frame.contentWindow.postMessage(message, targetOrigin);
          markSent();
        } catch {
          /* frame may be navigating */
        }
      }

      function sendInit() {
        const info = infoRef.current;
        const token = tokenRef.current;
        if (!info || typeof token !== "string" || token === "") return;
        const message = { type: "wsr:init", protocol: 1, token, context: buildContext(true) };
        // A freshly mounted frame never holds the wallpaper image: make sure
        // the full string goes out and the dedup bookkeeping follows suit.
        const wp = message.context.wallpaper;
        if (wp && wp.active) wallpaperSentImageRef.current = null;
        const markSent = () => {
          wallpaperSentImageRef.current = wp && wp.active ? wp.image : null;
          legacyWorkspaceRef.current = message.context.workspaceId;
        };
        if (modeRef.current === "desktop-webview") {
          const webview = webviewRef.current;
          if (!webview || !webview.contentWindow) return;
          if (bridgeIdRef.current === "") bridgeIdRef.current = createBridgeId();
          message.bridge = bridgeIdRef.current;
          try {
            webview.contentWindow.postMessage(message, "*");
          } catch {
            /* webview may be navigating */
          }
          markSent();
          return;
        }
        const frame = iframeRef.current;
        if (!frame || !frame.contentWindow) return;
        const targetOrigin = originOf(info);
        if (targetOrigin === "") return;
        try {
          frame.contentWindow.postMessage(message, targetOrigin);
          markSent();
        } catch {
          /* frame may be navigating */
        }
      }

      /** Send one queued menu/file open once the guest is ready on the current workspace. */
      function flushPendingOpen() {
        const request = pendingOpenRequest;
        if (!request) return false;
        const currentRegion = regionRef.current;
        if (typeof currentRegion.workspaceId !== "string" || request.workspaceId !== currentRegion.workspaceId) return false;
        if (snapshotRef.current.phase !== "ready" || !infoRef.current || !uiReadyRef.current) return false;
        if (modeRef.current === "desktop-webview") {
          const webview = webviewRef.current;
          if (!webview || !webview.contentWindow || bridgeIdRef.current === "") return false;
        } else {
          const frame = iframeRef.current;
          if (!frame || !frame.contentWindow || originOf(infoRef.current) === "") return false;
        }
        const consumed = takePendingOpen(currentRegion.workspaceId);
        if (!consumed) return false;
        postToUi("wsr:open-file", pendingOpenPayload(consumed));
        return true;
      }

      useEffect(() => {
        shellOpenFlush = flushPendingOpen;
        try {
          flushPendingOpen();
        } catch (error) {
          reportError("open-file-flush", error);
        }
        return () => {
          if (shellOpenFlush === flushPendingOpen) shellOpenFlush = null;
        };
      }, []);

      function fallbackWebview(reason) {
        if (modeRef.current !== "desktop-webview") return;
        webviewFailedRef.current = true;
        modeRef.current = "iframe";
        bridgeIdRef.current = "";
        uiReadyRef.current = false;
        loadedRef.current = false;
        diagWrite({ webviewFallback: String(reason || "unavailable").slice(0, 200) });
        setSnapshot((prev) =>
          prev.phase === "ready" && prev.container === "desktop-webview"
            ? { ...prev, container: "iframe", frameKey: prev.frameKey + 1 }
            : prev,
        );
      }

      async function loadBootstrap(useRestart) {
        const seq = ++bootSeqRef.current;
        setSnapshot((prev) => ({ ...prev, phase: "loading", error: "" }));
        try {
          const response = await fetch(useRestart ? "/workspace-region/daemon/restart" : "/workspace-region/daemon/bootstrap", {
            method: useRestart ? "POST" : "GET",
            credentials: "same-origin",
            headers: {
              accept: "application/json",
              "x-wsr-strategy": isLikelyLocalPage() ? "direct" : "proxy",
            },
          });
          let payload = null;
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }
          if (seq !== bootSeqRef.current || !mountedRef.current) return;
          if (!response.ok || !payload || payload.ok !== true) {
            const message =
              payload && payload.error && typeof payload.error.message === "string" && payload.error.message !== ""
                ? payload.error.message
                : `HTTP ${response.status}`;
            setSnapshot({ phase: "error", info: null, error: message, frameKey: 0, container: "iframe" });
            return;
          }
          if (payload.state === "no-workspace" || typeof payload.url !== "string" || payload.url === "" || typeof payload.token !== "string" || payload.token === "") {
            infoRef.current = null;
            tokenRef.current = null;
            setSnapshot({ phase: "no-workspace", info: payload, error: "", frameKey: 0, container: "iframe" });
            return;
          }
          const activeWorkspaceId = regionRef.current.workspaceId;
          const nextContainer =
            !webviewFailedRef.current &&
            desktopBrowserBridge() !== undefined &&
            payload.container !== "proxy" &&
            isLikelyLocalPage() &&
            typeof activeWorkspaceId === "string" &&
            activeWorkspaceId !== ""
              ? "desktop-webview"
              : "iframe";
          const previous = infoRef.current;
          const changed =
            !previous ||
            previous.url !== payload.url ||
            previous.token !== payload.token ||
            snapshotRef.current.container !== nextContainer;
          infoRef.current = payload;
          tokenRef.current = payload.token;
          modeRef.current = nextContainer;
          bridgeIdRef.current = "";
          uiReadyRef.current = false;
          loadedRef.current = false;
          setSnapshot((prev) => ({
            phase: "ready",
            info: payload,
            error: "",
            frameKey: changed ? prev.frameKey + 1 : prev.frameKey,
            container: nextContainer,
          }));
          if (!changed) setFrameReload((value) => value + 1);
        } catch (error) {
          if (seq !== bootSeqRef.current || !mountedRef.current) return;
          setSnapshot({
            phase: "error",
            info: null,
            error: error instanceof Error ? error.message : String(error),
            frameKey: 0,
            container: "iframe",
          });
        }
      }

      useEffect(() => {
        void loadBootstrap(false);
      }, []);

      // A new workspace that appeared after daemon start needs a fresh daemon
      // workspace registry (the Host restarts the child for the new set).
      useEffect(() => {
        const info = infoRef.current;
        if (!info || !Array.isArray(info.workspaces)) return;
        const workspaceId = region.workspaceId;
        if (typeof workspaceId !== "string" || workspaceId === "") return;
        if (!info.workspaces.some((item) => item && item.id === workspaceId)) {
          void loadBootstrap(false);
        } else {
          sendContext();
        }
      }, [region.workspaceId]);

      useEffect(() => {
        if (snapshot.phase !== "ready") return;
        sendContext();
      }, [props.width, props.preference, props.canShow, region.shown, region.workspaceId, region.workspaceTitle, region.workspacePath]);

      useEffect(() => {
        if (snapshot.phase !== "ready") return undefined;
        const terminalViews = terminalViewsRef.current;
        const allow = (sessionId) => {
          if (typeof sessionId !== "string" || sessionId === "") return false;
          const currentRegion = regionRef.current;
          if (typeof currentRegion.workspaceId !== "string" || currentRegion.workspaceId === "") return false;
          try {
            // Only sessions that belong to the current workspace context may
            // be bridged into the embedded workbench, never arbitrary ids.
            const workspaces = service(ctx, "workspaces");
            const list = workspaces?.list?.getSnapshot?.().items;
            if (!Array.isArray(list)) return false;
            const row = list.find((item) => item && item.workspaceId === currentRegion.workspaceId);
            return Boolean(row && Array.isArray(row.sessionIds) && row.sessionIds.includes(sessionId));
          } catch {
            return false;
          }
        };
        const disposeEntry = (entry) => {
          if (!entry) return;
          if (entry.unsubscribe) {
            try {
              entry.unsubscribe();
            } catch {
              /* already dismissed */
            }
          }
          if (entry.detach) {
            try {
              entry.detach();
            } catch {
              /* stream already ended */
            }
          }
          terminalViews.delete(entry.key);
        };
        const disposeAll = () => {
          for (const entry of [...terminalViews.values()]) disposeEntry(entry);
        };
        const sendTermFailed = (key, issue, message) => {
          postToUi("wsr:term-state", {
            key,
            state: {
              phase: "failed",
              issue: issue || undefined,
              writable: false,
              error: message || issue || "terminal failed",
            },
          });
        };
        const handleTerminal = (data) => {
          const type = data.type;
          if (type === "wsr:term-recover") {
            const requestId = typeof data.requestId === "string" ? data.requestId : "";
            if (requestId === "" || requestId.length > 200) return;
            const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
            if (!allow(sessionId)) {
              postToUi("wsr:term-recovered", { requestId, ok: false, error: "session" });
              return;
            }
            const host = webTerminalsOf(ctx);
            if (!host || typeof host.recover !== "function") {
              postToUi("wsr:term-recovered", { requestId, ok: false, error: "unavailable" });
              return;
            }
            Promise.resolve(host.recover(sessionId)).then(
              (rows) => {
                const terminals = Array.isArray(rows)
                  ? rows
                      .filter((row) => row && typeof row.id === "string" && row.id !== "")
                      .map((row) => ({
                        id: row.id,
                        title: typeof row.title === "string" ? row.title : "",
                        cwd: typeof row.cwd === "string" ? row.cwd : "",
                        state: typeof row.state === "string" ? row.state : "",
                        cols: typeof row.cols === "number" ? row.cols : 0,
                        rows: typeof row.rows === "number" ? row.rows : 0,
                        origin: typeof row.origin === "string" ? row.origin : undefined,
                        control: typeof row.control === "string" ? row.control : undefined,
                      }))
                  : [];
                postToUi("wsr:term-recovered", { requestId, ok: true, terminals });
              },
              (error) => {
                postToUi("wsr:term-recovered", {
                  requestId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error ?? "terminal recovery failed"),
                });
              },
            );
            return;
          }
          const key = typeof data.key === "string" && data.key !== "" && data.key.length <= 512 ? data.key : "";
          if (key === "") return;
          const entry = terminalViews.get(key);
          if (type === "wsr:term-open") {
            const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
            const contentId = typeof data.contentId === "string" ? data.contentId : "";
            const terminalId =
              typeof data.terminalId === "string" && data.terminalId !== "" ? data.terminalId : undefined;
            if (sessionId === "" || contentId === "" || contentId.length > 300 || !allow(sessionId)) {
              sendTermFailed(key, "session", "session");
              return;
            }
            if (entry) {
              if (
                entry.sessionId === sessionId &&
                entry.contentId === contentId &&
                entry.terminalId === terminalId
              ) {
                postToUi("wsr:term-state", { key, state: terminalStateOf(entry.model.state.getSnapshot()) });
                return;
              }
              disposeEntry(entry);
            }
            const host = webTerminalsOf(ctx);
            if (!host) {
              sendTermFailed(key, "unavailable", "unavailable");
              return;
            }
            let model = null;
            try {
              model = host.view(sessionId, key, contentId, terminalId);
            } catch (error) {
              reportError("terminal-open", error);
              sendTermFailed(key, "create", error instanceof Error ? error.message : "terminal unavailable");
              return;
            }
            if (!model || typeof model !== "object" || !model.state || typeof model.state.getSnapshot !== "function") {
              sendTermFailed(key, "create", "terminal model unavailable");
              return;
            }
            const next = { key, sessionId, contentId, terminalId, model, unsubscribe: null, detach: null };
            const forward = () => {
              if (terminalViews.get(key) !== next) return;
              try {
                postToUi("wsr:term-state", { key, state: terminalStateOf(model.state.getSnapshot()) });
              } catch (error) {
                reportError("terminal-state", error);
              }
            };
            terminalViews.set(key, next);
            try {
              if (typeof model.state.subscribe === "function") next.unsubscribe = model.state.subscribe(forward);
              if (typeof model.mount === "function") next.detach = model.mount();
            } catch (error) {
              reportError("terminal-mount", error);
              sendTermFailed(key, "unavailable", error instanceof Error ? error.message : "terminal mount failed");
              disposeEntry(next);
              return;
            }
            forward();
            return;
          }
          if (!entry) {
            if (type === "wsr:term-release" || type === "wsr:term-close") return;
            return;
          }
          if (type === "wsr:term-release") {
            disposeEntry(entry);
            return;
          }
          if (type === "wsr:term-ack") {
            if (
              typeof data.revision === "number" &&
              Number.isFinite(data.revision) &&
              typeof entry.model.acknowledge === "function"
            ) {
              try {
                entry.model.acknowledge(Math.floor(data.revision));
              } catch (error) {
                reportError("terminal-ack", error);
              }
            }
            return;
          }
          if (type === "wsr:term-write") {
            if (typeof data.data === "string" && data.data !== "" && typeof entry.model.write === "function") {
              try {
                entry.model.write(data.data, data.typed === true);
              } catch (error) {
                reportError("terminal-write", error);
              }
            }
            return;
          }
          if (type === "wsr:term-resize") {
            if (
              typeof data.cols === "number" &&
              typeof data.rows === "number" &&
              Number.isFinite(data.cols) &&
              Number.isFinite(data.rows) &&
              typeof entry.model.resize === "function"
            ) {
              try {
                entry.model.resize(Math.max(1, Math.floor(data.cols)), Math.max(1, Math.floor(data.rows)));
              } catch (error) {
                reportError("terminal-resize", error);
              }
            }
            return;
          }
          if (type === "wsr:term-connect") {
            if (typeof entry.model.connect === "function") {
              try {
                entry.model.connect();
              } catch (error) {
                reportError("terminal-connect", error);
              }
            }
            return;
          }
          if (type === "wsr:term-refresh") {
            if (typeof entry.model.refresh === "function") {
              try {
                const pending = entry.model.refresh();
                if (pending && typeof pending.catch === "function") {
                  pending.catch((error) => reportError("terminal-refresh", error));
                }
              } catch (error) {
                reportError("terminal-refresh", error);
              }
            }
            return;
          }
          if (type === "wsr:term-close") {
            const host = webTerminalsOf(ctx);
            let terminalId = entry.terminalId;
            try {
              const currentInfo = entry.model.state.getSnapshot().info;
              if (currentInfo && typeof currentInfo.id === "string") terminalId = currentInfo.id;
            } catch {
              /* keep the original terminal id */
            }
            try {
              if (host && typeof host.close === "function") {
                host.close(entry.sessionId, entry.key, entry.contentId, terminalId);
              }
            } catch (error) {
              reportError("terminal-close", error);
            }
            disposeEntry(entry);
          }
        };
        function handleUiMessage(data) {
          if (!data || typeof data !== "object" || typeof data.type !== "string") return;
          if (modeRef.current === "desktop-webview") {
            if (data.type === "wsr:ui-ready") {
              if (uiReadyRef.current) return;
              if (typeof data.bridge === "string" && data.bridge !== "") return;
            } else if (bridgeIdRef.current === "" || data.bridge !== bridgeIdRef.current) {
              // Ignore spoofed console-bridge messages from anything other
              // than the authenticated standalone UI (for example a sandboxed
              // HTML preview inside the workbench).
              return;
            }
          }
          if (data.type === "wsr:ui-ready") {
            uiReadyRef.current = true;
            sendInit();
            flushPendingOpen();
            return;
          }
          if (data.type === "wsr:open-session" && typeof data.sessionId === "string" && data.sessionId !== "") {
            if (!allow(data.sessionId)) return;
            const uiWorkspace = service(ctx, "uiWorkspace");
            if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
              try {
                uiWorkspace.openSession(data.sessionId);
              } catch (error) {
                reportError("open-session", error);
              }
            }
            return;
          }
          if (data.type === "wsr:persist-prefs") {
            writePrefsMerge(data.prefs);
            return;
          }
          if (data.type === "wsr:open-external") {
            openExternalFromUi(ctx, data, regionRef.current, postToUi);
            return;
          }
          if (data.type === "wsr:list-applications") {
            listApplicationsFromUi(ctx, data, regionRef.current, postToUi);
            return;
          }
          if (data.type === "wsr:persist-workspace") {
            const currentRegion = regionRef.current;
            if (typeof currentRegion.workspaceId !== "string" || data.workspaceId !== currentRegion.workspaceId) return;
            const workspaceTabs = data.tabs;
            if (!workspaceTabs || typeof workspaceTabs !== "object" || Array.isArray(workspaceTabs)) return;
            if (!Array.isArray(workspaceTabs.instances) || workspaceTabs.instances.length > 500) return;
            try {
              const serialized = JSON.stringify(workspaceTabs);
              if (serialized.length > 2 * 1024 * 1024) return;
              writePersistedPatch(currentRegion.workspaceId, { tabs: workspaceTabs });
            } catch {
              /* keep the last persisted tabs */
            }
            return;
          }
          if (data.type.startsWith("wsr:term-")) handleTerminal(data);
        }
        handleUiMessageRef.current = handleUiMessage;
        function onMessage(event) {
          const frame = iframeRef.current;
          const info = infoRef.current;
          if (!frame || !info || event.source !== frame.contentWindow) return;
          const targetOrigin = originOf(info);
          if (targetOrigin === "" || event.origin !== targetOrigin) return;
          handleUiMessage(event.data);
        }
        window.addEventListener("message", onMessage);
        return () => {
          window.removeEventListener("message", onMessage);
          if (handleUiMessageRef.current === handleUiMessage) handleUiMessageRef.current = null;
          disposeAll();
        };
      }, [snapshot.phase, snapshot.frameKey, frameReload]);

      useEffect(() => {
        if (snapshot.phase !== "ready" || snapshot.container !== "desktop-webview") return undefined;
        const info = snapshot.info;
        const host = containerHostRef.current;
        const bridge = desktopBrowserBridge();
        // Do not recreate the webview on region.workspaceId changes: the
        // guest switches workspaces from wsr:context, and a late workspace
        // switch from the recent-sessions list must not reload the column.
        if (!info || !host || !bridge || typeof regionRef.current.workspaceId !== "string" || regionRef.current.workspaceId === "") {
          fallbackWebview("webview-unavailable");
          return undefined;
        }
        let disposed = false;
        let lease = null;
        let element = null;
        let timer = null;
        let urlRequested = false;
        const listeners = [];
        const attach = (target, name, listener) => {
          target.addEventListener(name, listener);
          listeners.push([target, name, listener]);
        };
        const cleanup = () => {
          if (disposed) return;
          disposed = true;
          if (timer !== null) clearTimeout(timer);
          for (const [target, name, listener] of listeners) {
            try {
              target.removeEventListener(name, listener);
            } catch {
              /* element may be gone */
            }
          }
          listeners.length = 0;
          if (element) {
            if (webviewRef.current === element) webviewRef.current = null;
            try {
              element.remove();
            } catch {
              /* already detached */
            }
            element = null;
          }
          if (leaseRef.current === lease) leaseRef.current = null;
          if (lease !== null && typeof bridge.release === "function") {
            try {
              Promise.resolve(bridge.release(lease)).catch(() => {});
            } catch {
              /* main may already own cleanup */
            }
          }
          lease = null;
        };
        const fail = (stage, error) => {
          if (disposed) return;
          let detail = stage;
          try {
            detail = `${stage}:${error && error.message ? error.message : String(error ?? "")}`;
          } catch {
            detail = stage;
          }
          fallbackWebview(detail);
        };
        bridgeIdRef.current = createBridgeId();
        modeRef.current = "desktop-webview";
        uiReadyRef.current = false;
        loadedRef.current = false;
        void (async () => {
          try {
            const reservation = await bridge.acquire(DESKTOP_WEBVIEW_STORAGE_KEY);
            if (disposed) {
              try {
                Promise.resolve(bridge.release(reservation.lease)).catch(() => {});
              } catch {
                /* ignore */
              }
              return;
            }
            lease = reservation.lease;
            leaseRef.current = reservation.lease;
            if (!host.isConnected) {
              cleanup();
              return;
            }
            const el = document.createElement("webview");
            element = el;
            el.className = "wsr-shellWebview";
            el.setAttribute("data-wsr-container", "webview");
            el.setAttribute("name", reservation.lease);
            el.setAttribute("partition", reservation.partition);
            el.setAttribute("src", `about:blank#${reservation.lease}`);
            el.setAttribute("title", localized(t, "shell.title", zh["shell.title"], en["shell.title"]));
            webviewRef.current = el;
            const origin = originOf(info);
            const onConsole = (event) => {
              const message = event && typeof event.message === "string" ? event.message : "";
              if (message.slice(0, WEBVIEW_MSG_PREFIX.length) !== WEBVIEW_MSG_PREFIX) return;
              if (message.length > 4 * 1024 * 1024) return;
              let data = null;
              try {
                data = JSON.parse(message.slice(WEBVIEW_MSG_PREFIX.length));
              } catch {
                return;
              }
              if (disposed || webviewRef.current !== el) return;
              if (typeof handleUiMessageRef.current === "function") handleUiMessageRef.current(data);
            };
            const onDomReady = () => {
              if (disposed || element !== el || urlRequested) return;
              urlRequested = true;
              try {
                const target = new URL(frameUrlOf(info));
                target.searchParams.set("wsr_embed", "desktop");
                const pending = el.loadURL(target.toString());
                if (pending && typeof pending.catch === "function") {
                  pending.catch((error) => {
                    const message = String((error && error.message) || error || "");
                    if ((error && error.code === "ERR_ABORTED") || message.includes("ERR_ABORTED")) return;
                    fail("load-url", error);
                  });
                }
              } catch (error) {
                fail("load-url", error);
              }
            };
            const onWillNavigate = (event) => {
              // Electron DOM navigation events may omit `url` on internal
              // about:blank/bootstrap navigations; never block an unknown
              // event shape. User/content navigations carry an http(s) URL.
              const url = event && typeof event.url === "string" ? event.url : "";
              if (url === "") return;
              let allowed = false;
              try {
                const parsed = new URL(url);
                allowed =
                  parsed.protocol === "about:" ||
                  parsed.protocol === "blob:" ||
                  parsed.protocol === "data:" ||
                  (origin !== "" && parsed.origin === origin);
              } catch {
                allowed = false;
              }
              if (!allowed && event && typeof event.preventDefault === "function") event.preventDefault();
            };
            const onDidNavigate = (event) => {
              if (disposed) return;
              const url = event && typeof event.url === "string" ? event.url : "";
              if (!url.startsWith("http:") && !url.startsWith("https:")) return;
              try {
                if (new URL(url).origin !== origin) fallbackWebview("unexpected-navigation");
              } catch {
                /* ignore malformed event URL */
              }
            };
            const onFail = (event) => {
              if (event && event.isMainFrame === false) return;
              if (event && event.errorCode === -3) return;
              fail("load-failed", event && (event.errorDescription || event.errorCode));
            };
            const onGone = () => fail("guest-gone");
            attach(el, "console-message", onConsole);
            attach(el, "dom-ready", onDomReady);
            attach(el, "will-navigate", onWillNavigate);
            attach(el, "will-redirect", onWillNavigate);
            attach(el, "did-navigate", onDidNavigate);
            attach(el, "did-fail-load", onFail);
            attach(el, "render-process-gone", onGone);
            attach(el, "destroyed", onGone);
            host.appendChild(el);
            timer = setTimeout(() => {
              if (!disposed && !uiReadyRef.current) fallbackWebview("webview-timeout");
            }, 15000);
          } catch (error) {
            fail("acquire", error);
          }
        })();
        return cleanup;
      }, [snapshot.phase, snapshot.container, snapshot.frameKey, frameReload]);

      useEffect(() => {
        if (snapshot.phase !== "ready") return undefined;
        const timer = setTimeout(() => {
          if (!mountedRef.current || uiReadyRef.current) return;
          if (snapshot.container === "desktop-webview") {
            fallbackWebview("ui-ready-timeout");
            return;
          }
          setSnapshot((prev) => {
            if (prev.phase !== "ready") return prev;
            return {
              ...prev,
              phase: "error",
              error: localized(t, "shell.openUnavailable", zh["shell.openUnavailable"], en["shell.openUnavailable"]),
            };
          });
        }, 10000);
        return () => clearTimeout(timer);
      }, [snapshot.phase, snapshot.frameKey, frameReload, snapshot.container]);

      const rootWidth = typeof props.width === "number" ? props.width : undefined;
      const baseProps = {
        className: "wsr-shellRoot",
        "data-workspace-region": true,
        "data-wsr-shell": true,
        style: { width: rootWidth },
      };

      if (snapshot.phase === "loading") {
        return h(
          "div",
          baseProps,
          h("style", null, shellStyle()),
          h(
            "div",
            { className: "wsr-shellStatus", role: "status" },
            h("div", { className: "wsr-shellCard" }, localized(t, "shell.loading", zh["shell.loading"], en["shell.loading"])),
          ),
        );
      }
      if (snapshot.phase === "no-workspace") {
        return h(
          "div",
          baseProps,
          h("style", null, shellStyle()),
          h(
            "div",
            { className: "wsr-shellStatus", role: "status" },
            h("div", { className: "wsr-shellCard" }, localized(t, "shell.noWorkspace", zh["shell.noWorkspace"], en["shell.noWorkspace"])),
          ),
        );
      }
      if (snapshot.phase === "error") {
        const message = snapshot.error || localized(t, "shell.openUnavailable", zh["shell.openUnavailable"], en["shell.openUnavailable"]);
        const text = formatTemplate(localized(t, "shell.error", zh["shell.error"], en["shell.error"]), { message });
        const popout = popoutUrl();
        return h(
          "div",
          baseProps,
          h("style", null, shellStyle()),
          h(
            "div",
            { className: "wsr-shellStatus" },
            h(
              "div",
              { className: "wsr-shellCard", role: "alert" },
              h("div", { className: "wsr-shellCardTitle" }, localized(t, "shell.title", zh["shell.title"], en["shell.title"])),
              h("div", { className: "wsr-shellCardText" }, text),
              !isLikelyLocalPage()
                ? h("div", { className: "wsr-shellCardHint" }, localized(t, "shell.remoteHint", zh["shell.remoteHint"], en["shell.remoteHint"]))
                : null,
              h(
                "div",
                { className: "wsr-shellActions" },
                popout
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "wsr-shellBtn",
                        "data-wsr-popout": "true",
                        onClick: openPopout,
                      },
                      localized(t, "shell.popout", zh["shell.popout"], en["shell.popout"]),
                    )
                  : null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-shellBtn",
                    "data-primary": "true",
                    onClick: () => void loadBootstrap(true),
                  },
                  localized(t, "shell.retry", zh["shell.retry"], en["shell.retry"]),
                ),
              ),
            ),
          ),
        );
      }

      const info = snapshot.info;
      if (snapshot.container === "desktop-webview") {
        return h(
          "div",
          { ...baseProps, "data-wsr-container": "webview" },
          h("style", null, shellStyle()),
          h("div", {
            key: `${snapshot.frameKey}:${frameReload}`,
            ref: containerHostRef,
            className: "wsr-shellFrame",
            "data-wsr-webview-host": "true",
          }),
        );
      }
      return h(
        "div",
        { ...baseProps, "data-wsr-container": "iframe" },
        h("style", null, shellStyle()),
        h("iframe", {
          key: `${snapshot.frameKey}:${frameReload}`,
          ref: iframeRef,
          className: "wsr-shellFrame",
          "data-wsr-container": "iframe",
          title: localized(t, "shell.title", zh["shell.title"], en["shell.title"]),
          src: frameUrlOf(info),
          sandbox: "allow-scripts allow-same-origin allow-forms",
          allow: "clipboard-read; clipboard-write",
          referrerPolicy: "no-referrer",
          onLoad: () => {
            loadedRef.current = true;
            // Do not clear uiReadyRef here: the embedded UI can post
            // `wsr:ui-ready` while parsing (before the frame's load event),
            // and clearing it would make the 10 s timeout replace a healthy
            // frame with the error card. New bootstrap frames already reset
            // readiness when their frameKey changes.
            sendInit();
            flushPendingOpen();
          },
          onError: () => {
            setSnapshot((prev) => ({ ...prev, phase: "error", error: localized(t, "shell.openUnavailable", zh["shell.openUnavailable"], en["shell.openUnavailable"]) }));
          },
        }),
      );
    }

    function ShellStateCard(props, text, stateName) {
      return h(
        "div",
        {
          className: "wsr-shellRoot",
          "data-workspace-region": true,
          "data-wsr-shell": true,
          "data-wsr-state": stateName,
          style: { width: typeof props.width === "number" ? props.width : undefined },
        },
        h("style", null, shellStyle()),
        h(
          "div",
          { className: "wsr-shellStatus", role: "status" },
          h("div", { className: "wsr-shellCard" }, text),
        ),
      );
    }

    function WorkspaceShell(props) {
      const region = useSource(regionSource);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const shown = region.shown === true;
      const canShow = props.canShow === true;
      const conceded = shown && !canShow;
      useEffect(() => {
        if (conceded !== (regionSource.getSnapshot().conceded === true)) {
          regionSource.set({ ...regionSource.getSnapshot(), conceded });
        }
      }, [conceded]);
      useEffect(() => {
        if (!shown || canShow) return;
        if (!cancelPendingOpen(region.workspaceId)) return;
        const menus = service(props.ctx || activeCtx, "contextMenus");
        if (menus && typeof menus.notify === "function") {
          try {
            menus.notify(
              localized(
                t,
                "menu.openInWorkspaceConceded",
                zh["menu.openInWorkspaceConceded"],
                en["menu.openInWorkspaceConceded"],
              ),
              false,
            );
          } catch {
            /* notification is best effort */
          }
        }
      }, [shown, canShow, region.workspaceId]);
      useEffect(() => {
        if (region.shown !== true) return;
        if (typeof props.preference === "number" && typeof region.workspaceId === "string") {
          // The toggle itself is global; only the width stays per workspace.
          writePersistedPatch(region.workspaceId, { width: props.preference });
        }
      }, [props.preference, region.shown, region.workspaceId]);
      if (!shown || !canShow) return null;
      if (region.phase === "waiting") {
        return ShellStateCard(props, localized(t, "shell.loading", zh["shell.loading"], en["shell.loading"]), "waiting");
      }
      if (region.phase === "none" || typeof region.workspaceId !== "string" || region.workspaceId === "") {
        return ShellStateCard(
          props,
          localized(t, "shell.noWorkspaceSession", zh["shell.noWorkspaceSession"], en["shell.noWorkspaceSession"]),
          "no-workspace-session",
        );
      }
      return h(ShellContainer, props);
    }

    function WorkspaceShellBoundary(props) {
      return h(ShellErrorBoundary, props, h(WorkspaceShell, props));
    }

    /* ------------------------------------------------------------------ *
     * Binding + toggle                                                     *
     * ------------------------------------------------------------------ */

    function rebind(ctx) {
      const region = regionSource.getSnapshot();
      if (region.broken) return;
      const sessionId = currentSessionId(ctx);
      const workspace = workspaceOf(ctx, sessionId);
      const nextWorkspaceId = workspace ? workspace.workspaceId : undefined;
      const phase = nextWorkspaceId !== undefined ? "ready" : sessionId === undefined ? "waiting" : "none";
      if (pendingOpenRequest && pendingOpenRequest.workspaceId !== nextWorkspaceId) clearPendingOpen();
      // Recent-sessions rows must not switch the fourth region to another workspace.
      const recent = Date.now() - recentClickAt <= 1500;
      if (
        region.workspaceId !== undefined && region.shown === true &&
        nextWorkspaceId !== region.workspaceId &&
        (recent || (recentForeignSession !== null && sessionId === recentForeignSession))
      ) {
        if (recent && typeof sessionId === "string" && sessionId !== "") recentForeignSession = sessionId;
        return;
      }
      if (nextWorkspaceId === region.workspaceId ||
          (recentForeignSession !== null && typeof sessionId === "string" && sessionId !== "" &&
            sessionId !== recentForeignSession)) recentForeignSession = null;
      if (
        nextWorkspaceId !== region.workspaceId ||
        (workspace !== undefined &&
          (workspace.title !== region.workspaceTitle || workspace.path !== region.workspacePath))
      ) {
        const persisted = nextWorkspaceId === undefined ? null : readPersisted(nextWorkspaceId);
        const shown = resolveGlobalShown(nextWorkspaceId);
        const width = persisted ? persisted.width : region.width;
        const visibilityChanged = shown !== (region.shown === true) || region.workspaceId === undefined;
        if (visibilityChanged) reportToLayout(ctx, shown, width, true);
        else if (shown && width !== region.width) reportToLayout(ctx, true, width, false);
        regionSource.set({
          ...region,
          workspaceId: nextWorkspaceId,
          workspaceTitle: workspace ? workspace.title : undefined,
          workspacePath: workspace ? workspace.path : undefined,
          shown,
          width,
          activeSessionId: sessionId,
          phase,
          forkPresent: region.forkPresent === true || layoutOf(ctx) !== undefined,
        });
        return;
      }
      if (sessionId === region.activeSessionId && phase === region.phase) return;
      regionSource.set({
        ...region,
        activeSessionId: sessionId,
        phase,
        forkPresent: region.forkPresent === true || layoutOf(ctx) !== undefined,
      });
    }

    function toggleRegion(ctx, next) {
      if (!ctx) return;
      const region = regionSource.getSnapshot();
      if (region.broken === true) return;
      const layout = layoutOf(ctx);
      if (layout === undefined) {
        reportError("toggle", new Error("ctx.layout has no workspacebar face"));
        return;
      }
      const target = next === undefined ? region.shown !== true : next !== false;
      if (target === region.shown) return;
      writeGlobalShown(target);
      try {
        if (target) layout.openWorkspacebar(true);
        else layout.closeWorkspacebar();
      } catch (error) {
        reportError("toggle", error);
      }
      regionSource.set({ ...regionSource.getSnapshot(), shown: target });
    }

    /* ------------------------------------------------------------------ *
     * Plugin entry                                                         *
     * ------------------------------------------------------------------ */

    const inject = ["slots", "locale", "shortcuts", "remote", "remote.desktopFiles"];
    let globalsInstalled = false;

    function installGlobals() {
      if (globalsInstalled) return;
      globalsInstalled = true;
      try {
        window.addEventListener("error", (event) => {
          reportError("window.error", (event && event.error) || (event && event.message) || "window error");
        });
        window.addEventListener("unhandledrejection", (event) => {
          reportError("window.unhandledrejection", event && event.reason);
        });
      } catch {
        /* non-browser host */
      }
    }

    function apply(ctx) {
      activeCtx = ctx;
      diagWrite({ boot: true, bootAt: Date.now(), shell: true, version: SHELL_VERSION });
      installGlobals();
      try {
        const isRecentControl = (event) =>
          Boolean(event?.target?.closest?.(".drs-list [role='treeitem'], .drs-back"));
        const onRecentClick = (event) => {
          recentClickAt = isRecentControl(event) ? Date.now() : 0;
        };
        const onRecentKey = (event) => {
          const recent = (event?.key === "Enter" || event?.key === " ") && isRecentControl(event);
          recentClickAt = recent ? Date.now() : 0;
        };
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("click", onRecentClick, true);
          document.addEventListener("keydown", onRecentKey, true);
          ctx.effect(
            () => () => {
              document.removeEventListener("click", onRecentClick, true);
              document.removeEventListener("keydown", onRecentKey, true);
            },
            "dsh-workspace-extsidebar: recent switch guard",
          );
        }
      } catch {
        /* non-browser host */
      }
      try {
        let localeRegistered = false;
        const locale = service(ctx, "locale");
        if (locale && typeof locale.register === "function") {
          localeRegistered = true;
          try {
            ctx.effect(() => locale.register(NS, { zh, en }), "dsh-workspace-extsidebar: shell dictionaries");
          } catch (error) {
            reportError("locale", error);
          }
        }

        function safeInject(seat, callback) {
          try {
            ctx.slots.inject(seat, callback);
          } catch (error) {
            reportError(`slots.inject:${seat}`, error);
          }
        }

        safeInject("workspacebar", () => {
          try {
            regionSource.set({ ...regionSource.getSnapshot(), forkPresent: true });
            const dispose = ctx.slots.register(
              {
                name: "workspacebar",
                locale: NS,
                inject: () => ({
                  hooks: { region: regionSource },
                  ctx,
                  toggle: (next) => toggleRegion(ctx, next),
                }),
              },
              WorkspaceShellBoundary,
            );
            rebind(ctx);
            return dispose;
          } catch (error) {
            reportError("workspacebar", error);
            regionSource.set({ ...regionSource.getSnapshot(), broken: true });
            return () => {};
          }
        });

        safeInject("sidebar.footer.action", () => {
          try {
            const shortcuts = service(ctx, "shortcuts");
            const catalog = shortcuts && shortcuts.catalog;
            return ctx.slots.register(
              {
                name: "sidebar.footer.action",
                id: "workspace-extsidebar.toggle",
                order: 10,
                locale: NS,
                inject: () => ({
                  hooks: { region: regionSource, ...(catalog ? { shortcuts: catalog } : {}) },
                  toggle: () => toggleRegion(ctx),
                }),
              },
              FooterToggleRow,
            );
          } catch (error) {
            reportError("footer-entry", error);
            return () => {};
          }
        });

        safeInject("settings.general.item", () => {
          try {
            return ctx.slots.register(
              {
                name: "settings.general.item",
                id: "workspace-extsidebar",
                order: 30,
                locale: NS,
                inject: () => ({
                  hooks: { region: regionSource },
                  setShown: (next) => toggleRegion(ctx, next),
                }),
              },
              RegionSettingsRow,
            );
          } catch (error) {
            reportError("settings-row", error);
            return () => {};
          }
        });

        try {
          const shortcuts = service(ctx, "shortcuts");
          if (shortcuts && typeof shortcuts.register === "function") {
            ctx.effect(
              () =>
                shortcuts.register({
                  id: SHORTCUT_ID,
                  label: () => {
                    const bound = typeof ctx.locale?.bind === "function" ? ctx.locale.bind(NS) : undefined;
                    return localized(bound, "footer.label", zh["footer.label"], en["footer.label"]);
                  },
                  aliases: ["workspace sidebar", "toggle workspace sidebar"],
                  defaults: {
                    "desktop:macos": { code: "KeyW", modifiers: ["primary", "alt"] },
                    "desktop:windows": { code: "KeyW", modifiers: ["primary", "alt"] },
                    "desktop:linux": { code: "KeyW", modifiers: ["primary", "alt"] },
                    "web:macos": { code: "KeyW", modifiers: ["primary", "shift"] },
                    "web:windows": { code: "KeyW", modifiers: ["primary", "shift"] },
                  },
                  regions: ["page", "editable", "terminal"],
                  modals: ["sidebar"],
                  resolve: (p) =>
                    p.modal !== null && p.modal !== "sidebar"
                      ? { status: "pass" }
                      : { status: "handled", run: () => toggleRegion(ctx) },
                }),
              "dsh-workspace-extsidebar: shell toggle command",
            );
          }
        } catch (error) {
          reportError("shortcut-register", error);
        }

        let bound = false;
        function setupBinding() {
          if (bound) return true;
          const workspaces = service(ctx, "workspaces");
          const uiSession = service(ctx, "uiSession");
          if (!workspaces || !workspaces.list || !uiSession || !uiSession.adapter || !uiSession.adapter.current) return false;
          const current = uiSession.adapter.current;
          if (typeof current.getSnapshot !== "function" || typeof current.subscribe !== "function") return false;
          bound = true;
          const stopWorkspaces = workspaces.list.subscribe(() => rebind(ctx));
          const stopCurrent = current.subscribe(() => rebind(ctx));
          ctx.effect(
            () => () => {
              stopWorkspaces();
              stopCurrent();
            },
            "dsh-workspace-extsidebar: shell workspace binding",
          );
          rebind(ctx);
          return true;
        }

        if (!setupBinding()) {
          let attempts = 0;
          const timer = setInterval(() => {
            attempts += 1;
            try {
              if (setupBinding() || attempts > 100) clearInterval(timer);
            } catch (error) {
              clearInterval(timer);
              reportError("binding", error);
            }
          }, 100);
          ctx.effect(() => () => clearInterval(timer), "dsh-workspace-extsidebar: shell binding wait");
        }
        registerFileContextMenu(ctx);
        if (!localeRegistered) {
          // Without the locale service the shell still works with its zh/en fallback strings.
          diagWrite({ locale: "fallback" });
        }
      } catch (error) {
        reportError("apply", error);
      }
    }

    return {
      inject,
      apply,
      __test: {
        createSource,
        readPersisted,
        writePersistedPatch,
        regionSource,
        rebind,
        toggleRegion,
        normalizeHostPath,
        hostPathInsideWorkspace,
        hostPathRelativeToWorkspace,
        joinWorkspaceRelativePath,
        resolveWorkbenchTarget,
        requestOpenInWorkbench,
        registerFileContextMenu,
        peekPendingOpen: () => pendingOpenRequest,
        clearPendingOpen,
        openExternalFromUi,
        listApplicationsFromUi,
        buildContext: null,
      },
    };
  },
});
