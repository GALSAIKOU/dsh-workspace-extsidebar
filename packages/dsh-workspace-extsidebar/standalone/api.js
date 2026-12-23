/*
 * Standalone daemon API adapter (L2 Phase 2).
 *
 * Replaces the DSH client services the fourth-column UI used:
 *   remote.workspaceFiles -> daemon bootstrap / list / watch + res/* routes
 *   fs / git writes       -> reused daemon routes with the bearer fence
 *
 * All data requests carry `Authorization: Bearer <launch token>`; the raw
 * image subresource routes additionally rely on the same-origin `wsr_token`
 * cookie set from the fragment token (an <img> cannot send a header).
 */
(function () {
  "use strict";

  var SAVE_CHUNK_CHARS = 1000000;

  /**
   * The standalone UI can be served directly by the daemon at `/` or through
   * the DSH Host same-origin proxy at `/workspace-region/daemon/proxy/`.
   * Derive that mount prefix from this script's own URL so assets and data
   * routes stay relative to it without hard-coding the deployment shape.
   */
  function detectBasePath() {
    try {
      if (typeof document === "undefined" || document === null) return "";
      var current = document.currentScript;
      var src = current && typeof current.src === "string" ? current.src : "";
      if (src === "") return "";
      var pathname = new URL(src, location.href).pathname;
      var at = pathname.lastIndexOf("/assets/");
      if (at === -1) return "";
      return pathname.slice(0, at);
    } catch (_unavailable) {
      return "";
    }
  }

  var BASE_PATH = detectBasePath();

  function assetUrl(pathname) {
    if (typeof pathname !== "string" || pathname === "" || pathname.charAt(0) !== "/") return pathname;
    return BASE_PATH === "" ? pathname : BASE_PATH + pathname;
  }

  function ApiError(message, code, status) {
    this.name = "ApiError";
    this.message = message;
    this.code = code;
    this.status = status;
    if (Error.captureStackTrace) Error.captureStackTrace(this, ApiError);
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function errorMessage(error) {
    if (error === null || error === undefined) return "";
    if (typeof error === "string") return error;
    if (typeof error.message === "string" && error.message !== "") return error.message;
    return String(error);
  }

  function payloadMessage(payload, status) {
    if (payload && payload.error && typeof payload.error.message === "string" && payload.error.message !== "") {
      return payload.error.message;
    }
    return "请求失败（" + String(status) + "）";
  }

  function payloadCode(payload, status) {
    if (payload && payload.error && typeof payload.error.code === "string" && payload.error.code !== "") {
      return payload.error.code;
    }
    return String(status);
  }

  function parseJson(text) {
    if (text === "") return null;
    try {
      return JSON.parse(text);
    } catch (_invalidJson) {
      return null;
    }
  }

  function wirePath(path) {
    return path === "" || path === undefined || path === null ? "." : String(path);
  }

  function baseName(path) {
    var trimmed = String(path || "").replace(/[\\/]+$/, "");
    var at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return at === -1 ? trimmed : trimmed.slice(at + 1);
  }

  function parentPathOf(path) {
    var trimmed = String(path || "").replace(/[\\/]+$/, "");
    var at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return at === -1 ? "" : trimmed.slice(0, at).replace(/\\/g, "/");
  }

  function joinChild(dir, name) {
    return dir === "" || dir === undefined ? name : dir + "/" + name;
  }

  function isDirectPathQuery(query) {
    var value = String(query || "").trim();
    if (value === "") return false;
    if (value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\")) return true;
    if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) return true;
    if (value.startsWith("./") || value.startsWith("../") || value.startsWith(".\\") || value.startsWith("..\\")) return true;
    return false;
  }

  function formatSize(bytes) {
    var value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return "";
    if (value < 1024) return String(Math.floor(value)) + " B";
    if (value < 1024 * 1024) return (value / 1024).toFixed(value < 10240 ? 1 : 0) + " KB";
    if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + " MB";
    return (value / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function setAuthCookie(token) {
    try {
      if (typeof document === "undefined" || document === null) return;
      if (typeof token !== "string" || token === "") {
        document.cookie = "wsr_token=; Path=/; Max-Age=0; SameSite=Strict";
        return;
      }
      document.cookie = "wsr_token=" + encodeURIComponent(token) + "; Path=/; SameSite=Strict";
    } catch (_unavailable) {
      /* cookie fallback is best effort; header auth still works */
    }
  }

  function createDaemonClient(token) {
    var currentToken = typeof token === "string" ? token : "";
    var baseUrl = BASE_PATH;

    function setToken(next) {
      currentToken = typeof next === "string" ? next : "";
      setAuthCookie(currentToken);
    }
    function setBaseUrl(next) {
      baseUrl = typeof next === "string" ? next.replace(/\/+$/, "") : "";
    }
    function headersFor(json) {
      var headers = {};
      if (currentToken !== "") headers.authorization = "Bearer " + currentToken;
      if (json === true) headers["content-type"] = "application/json";
      return headers;
    }

    async function request(pathname, options) {
      var settings = options || {};
      var response;
      try {
        response = await fetch(baseUrl + pathname, {
          method: settings.method || "GET",
          headers: headersFor(settings.body !== undefined),
          body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
          credentials: "same-origin",
          signal: settings.signal,
        });
      } catch (error) {
        if (error && error.name === "AbortError") throw error;
        throw new ApiError(errorMessage(error) || "无法连接 daemon", "network", 0);
      }
      var text = await response.text();
      var payload = parseJson(text);
      if (!response.ok || payload === null || payload.ok !== true) {
        throw new ApiError(payloadMessage(payload, response.status), payloadCode(payload, response.status), response.status);
      }
      return payload;
    }

    async function readNdjson(pathname, options, onFrame, signal) {
      var settings = options || {};
      var response;
      try {
        response = await fetch(baseUrl + pathname, {
          method: settings.method || "POST",
          headers: headersFor(settings.body !== undefined),
          body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
          credentials: "same-origin",
          signal: signal,
        });
      } catch (error) {
        if (error && error.name === "AbortError") throw error;
        throw new ApiError(errorMessage(error) || "无法连接 daemon", "network", 0);
      }
      if (!response.ok || response.body === null) {
        var bodyText = "";
        try {
          bodyText = await response.text();
        } catch (_unreadable) {
          bodyText = "";
        }
        var errorPayload = parseJson(bodyText);
        throw new ApiError(payloadMessage(errorPayload, response.status), payloadCode(errorPayload, response.status), response.status);
      }
      var reader = response.body.getReader();
      var decoder = new TextDecoder("utf-8");
      var pending = "";
      function consumeLine(line) {
        if (line === "") return;
        var frame = parseJson(line);
        if (frame === null) return;
        onFrame(frame);
      }
      function abortedError() {
        try {
          return new DOMException("Aborted", "AbortError");
        } catch (_noDomException) {
          var error = new Error("Aborted");
          error.name = "AbortError";
          return error;
        }
      }
      function yieldToMain() {
        return new Promise(function (resolve) {
          if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
            window.setTimeout(resolve, 0);
          } else {
            setTimeout(resolve, 0);
          }
        });
      }
      try {
        var sliceStartedAt = Date.now();
        for (;;) {
          if (signal && signal.aborted) throw abortedError();
          var chunk = await reader.read();
          if (chunk.done) break;
          pending += decoder.decode(chunk.value, { stream: true });
          var newline = pending.indexOf("\n");
          while (newline !== -1) {
            var line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            consumeLine(line);
            // A huge ripgrep stream can deliver thousands of records per
            // chunk burst. Yield to the event loop every ~12ms so clicks,
            // typing and rendering in the rest of the workbench stay
            // responsive (and Stop can abort promptly) while results stream.
            if (Date.now() - sliceStartedAt >= 12) {
              await yieldToMain();
              if (signal && signal.aborted) throw abortedError();
              sliceStartedAt = Date.now();
            }
            newline = pending.indexOf("\n");
          }
        }
        pending += decoder.decode();
        if (pending !== "") consumeLine(pending);
      } finally {
        try {
          reader.releaseLock();
        } catch (_released) {
          /* stream already closed */
        }
      }
    }

    async function saveText(payload, content, expectedMtimeMs) {
      if (typeof content !== "string") throw new ApiError("content must be a string", "bad-request", 400);
      var body = {};
      for (var key in payload) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) body[key] = payload[key];
      }
      if (typeof expectedMtimeMs === "number") body.expectedMtimeMs = expectedMtimeMs;
      if (content.length <= SAVE_CHUNK_CHARS) {
        body.content = content;
        return fs("save", body);
      }
      var begin = await fs("saveBegin", body);
      var saveId = begin && typeof begin.saveId === "string" ? begin.saveId : "";
      if (saveId === "") throw new ApiError("server returned no save session id", "bad-request", 500);
      var index = 0;
      try {
        for (var offset = 0; offset < content.length; offset += SAVE_CHUNK_CHARS) {
          await fs("saveChunk", {
            saveId: saveId,
            index: index,
            content: content.slice(offset, offset + SAVE_CHUNK_CHARS),
          });
          index += 1;
        }
        return await fs("saveCommit", { saveId: saveId });
      } catch (error) {
        try {
          await fs("saveAbort", { saveId: saveId });
        } catch (_ignored) {
          /* host expires abandoned sessions too */
        }
        throw error;
      }
    }

    function fs(method, payload, signal) {
      return request("/workspace-region/fs/" + encodeURIComponent(method), {
        method: "POST",
        body: payload,
        signal: signal,
      });
    }

    function git(method, payload, signal) {
      return request("/workspace-region/git/" + encodeURIComponent(method), {
        method: "POST",
        body: payload,
        signal: signal,
      });
    }

    function vcs(method, payload, signal) {
      if (method === "tools") {
        return request("/workspace-region/vcs/tools", { signal: signal });
      }
      return request("/workspace-region/vcs/" + encodeURIComponent(method), {
        method: "POST",
        body: payload,
        signal: signal,
      });
    }

    return {
      setToken: setToken,
      setBaseUrl: setBaseUrl,
      request: request,
      readNdjson: readNdjson,
      health: function (signal) {
        return request("/workspace-region/daemon/health", { signal: signal });
      },
      bootstrap: function (signal) {
        return request("/workspace-region/daemon/bootstrap", { signal: signal });
      },
      list: function (sessionId, path, signal) {
        return request("/workspace-region/daemon/list", {
          method: "POST",
          body: { sessionId: sessionId, path: path },
          signal: signal,
        });
      },
      watch: function (sessionId, path, onFrame, signal) {
        var query = "?sessionId=" + encodeURIComponent(sessionId) + "&path=" + encodeURIComponent(path);
        return readNdjson("/workspace-region/daemon/watch" + query, { method: "GET" }, onFrame, signal);
      },
      watchDirs: function (sessionId, paths, onFrame, signal) {
        var list = Array.isArray(paths) ? paths.filter(function (item) { return typeof item === "string"; }) : [];
        if (list.length === 0) return Promise.resolve();
        return readNdjson(
          "/workspace-region/daemon/watch",
          { method: "POST", body: { sessionId: sessionId, paths: list } },
          onFrame,
          signal,
        );
      },
      resOpen: function (sessionId, path, signal) {
        return request("/workspace-region/res/open", {
          method: "POST",
          body: { sessionId: sessionId, path: path },
          signal: signal,
        });
      },
      resStat: function (sessionId, path, signal) {
        return request("/workspace-region/res/stat", {
          method: "POST",
          body: { sessionId: sessionId, path: path },
          signal: signal,
        });
      },
      resRead: function (payload, signal) {
        return request("/workspace-region/res/read", { method: "POST", body: payload, signal: signal });
      },
      resContent: function (params, onFrame, signal) {
        return readNdjson("/workspace-region/res/content", { method: "POST", body: params }, onFrame, signal);
      },
      resNames: function (params, onFrame, signal) {
        return readNdjson("/workspace-region/res/names", { method: "POST", body: params }, onFrame, signal);
      },
      fs: fs,
      saveText: saveText,
      replace: function (payload, onFrame, signal) {
        return readNdjson("/workspace-region/fs/replace", { method: "POST", body: payload }, onFrame, signal);
      },
      git: git,
      vcs: vcs,
      clientLog: function (scope, error) {
        var body = {
          scope: scope,
          message: errorMessage(error),
          stack: error && typeof error.stack === "string" ? error.stack.slice(0, 4000) : undefined,
        };
        return request("/workspace-region/clientlog", { method: "POST", body: body }).catch(function () {});
      },
      rawUrl: function (sessionId, path) {
        return baseUrl + "/workspace-region/raw?sessionId=" + encodeURIComponent(sessionId) + "&path=" + encodeURIComponent(path);
      },
      resRawUrl: function (fileToken) {
        return baseUrl + "/workspace-region/res/raw?token=" + encodeURIComponent(fileToken);
      },
    };
  }

  window.WsrApi = {
    ApiError: ApiError,
    createDaemonClient: createDaemonClient,
    setAuthCookie: setAuthCookie,
    errorMessage: errorMessage,
    baseName: baseName,
    parentPathOf: parentPathOf,
    joinChild: joinChild,
    wirePath: wirePath,
    isDirectPathQuery: isDirectPathQuery,
    formatSize: formatSize,
    basePath: BASE_PATH,
    assetUrl: assetUrl,
  };
})();
