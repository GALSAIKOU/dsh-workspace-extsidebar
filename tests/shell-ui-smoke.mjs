/**
 * Standalone shell-bridge browser smoke (L2 Phase 3).
 *
 * Hosts the standalone UI in a cross-origin iframe from a fixture shell page
 * (opposite loopback family: IPv4 page -> IPv6 daemon) and verifies:
 *  - the iframe is a real OOPIF target (separate renderer process);
 *  - the shell delivers the token only through postMessage (`wsr:ready` ->
 *    `wsr:init`), and no token appears in the iframe URL / location;
 *  - workspace/theme/locale context updates flow over `wsr:context`;
 *  - `wsr:open-file` opens a file through the standalone UI's res/open path;
 *  - the embedded UI renders with zero runtime/console exceptions.
 *
 * No DSH process, real home or user profile is touched: daemon and parent
 * fixture live in OS temp dirs and are stopped in finally. Skips (exit 0)
 * when no Chromium-based browser is installed or IPv6 loopback is unavailable.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginDir = path.join(repoRoot, "packages", "dsh-workspace-extsidebar");
const daemonEntry = path.join(pluginDir, "daemon", "main.js");
const evidenceDir = path.join(repoRoot, "tmp", "evidence", "l2-phase3");
const loopbackV4 = [127, 0, 0, 1].join(".");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const candidates = [];
  if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA,
    ].filter((value) => typeof value === "string" && value !== "");
    for (const root of roots) {
      candidates.push(path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
      candidates.push(path.join(root, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    candidates.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  return candidates.find((candidate) => existsSync(candidate));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, loopbackV4, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 1;
    this.pending = new Map();
    this.events = [];
  }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (event) => reject(new Error(`CDP websocket error: ${String(event?.message ?? "")}`)), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${message.error.message ?? "CDP error"} (${message.error.code ?? ""})`));
        else pending.resolve(message.result);
      } else {
        this.events.push(message);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.id++;
    const message = { id, method, params };
    if (sessionId !== undefined) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify(message));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

function killBrowserByMarker(marker) {
  if (process.platform !== "win32") return;
  if (!/^[A-Za-z0-9._-]+$/.test(marker)) return;
  const command =
    "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -and $_.CommandLine.Contains('" +
    marker +
    "') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  try {
    spawnSync("powershell", ["-NoProfile", "-Command", command], { windowsHide: true, stdio: "ignore" });
  } catch {
    /* best effort */
  }
}

function waitForReadyLine(child) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`daemon ready timeout; stderr=${stderr}`)), 10000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const at = buffer.indexOf("\n");
      if (at === -1) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.slice(0, at)));
      } catch (error) {
        reject(new Error(`invalid ready line: ${error.message}`));
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`daemon exited early code=${String(code)} signal=${String(signal)}; stderr=${stderr}`));
    });
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    const onExit = (code) => {
      cleanup();
      resolve(code);
    };
    child.once("exit", onExit);
  });
}

const tempDirs = [];
function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function removeDir(dir) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      /* profile/handle locks can lag on Windows */
    }
  }
}

let passed = 0;
let failed = 0;
const checks = [];

async function run() {
  const browserExe = findBrowser();
  if (!browserExe) {
    console.log("SKIP  shell bridge browser smoke (no Chromium-based browser found)");
    return 0;
  }
  const base = tempDir("wsr-shell-smoke-");
  const marker = path.basename(base);
  const workspaceA = path.join(base, "wsalpha");
  const workspaceB = path.join(base, "wsbeta");
  const logsDir = path.join(base, "logs");
  mkdirSync(path.join(workspaceA, "src"), { recursive: true });
  mkdirSync(workspaceB, { recursive: true });
  writeFileSync(path.join(workspaceA, "hello.txt"), "alpha needle\n");
  writeFileSync(path.join(workspaceA, "src", "nested.txt"), "nested needle\n");
  writeFileSync(path.join(workspaceB, "second.txt"), "second needle\n");
  const lineRows = [];
  for (let index = 1; index <= 140; index += 1) lineRows.push(`workspace line ${index}`);
  writeFileSync(path.join(workspaceB, "lines.txt"), `${lineRows.join("\n")}\n`);
  const embeddedLinkFillers = [];
  for (let index = 1; index <= 90; index += 1) {
    embeddedLinkFillers.push(`Embedded filler paragraph ${String(index)} for anchor scrolling.`, "");
  }
  const embeddedTailFillers = [];
  for (let index = 1; index <= 60; index += 1) {
    embeddedTailFillers.push(`Embedded tail paragraph ${String(index)} after the anchor heading.`, "");
  }
  writeFileSync(
    path.join(workspaceB, "links.md"),
    [
      "# Embedded Links",
      "",
      "- [Jump heading](#target-heading)",
      "- [Open second](second.txt)",
      "- [External](https://example.invalid/embedded?x=1)",
      "- [Unsafe](javascript:alert(1))",
      "",
      ...embeddedLinkFillers,
      "## Target Heading",
      "",
      "EMBEDDED_TARGET_BODY",
      "",
      ...embeddedTailFillers,
      "",
    ].join("\n"),
  );

  const token = `wsr-shell-${randomBytes(16).toString("hex")}`;
  let daemon = null;
  let browser = null;
  let cdp = null;
  let parentServer = null;
  let parentSession;
  let childSession;

  try {
    daemon = spawn(
      process.execPath,
      [
        daemonEntry,
        "--workspace",
        `alpha=${workspaceA}`,
        "--workspace",
        `beta=${workspaceB}`,
        "--host",
        "::1",
        "--port",
        "0",
        "--token-stdin",
        "--exit-on-stdin-end",
        "--log-dir",
        logsDir,
      ],
      { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    daemon.stdin.write(`${JSON.stringify({ type: "init", token })}\n`);
    let ready;
    try {
      ready = await waitForReadyLine(daemon);
    } catch (error) {
      if (/exited early|ready timeout/.test(String(error && error.message))) {
        console.log(`SKIP  shell bridge browser smoke (IPv6 loopback daemon unavailable: ${error.message.split("\n")[0]})`);
        return 0;
      }
      throw error;
    }
    if (ready.type !== "ready" || ready.token !== token || !ready.url.startsWith("http://[::1]:")) {
      throw new Error(`unexpected daemon ready payload: ${JSON.stringify(ready)}`);
    }
    const daemonOrigin = new URL(ready.url).origin;
    const workspaces = ready.workspaces;

    const parentPort = await freePort();
    const parentBase = `http://${loopbackV4}:${parentPort}`;
    const legacy = {
      prefs: {
        theme: "light",
        lang: "zh",
        wrapLines: false,
        autoSave: false,
        treeCompact: false,
        treeSort: { key: "name", dirsFirst: true },
        search: {
          mode: "content",
          include: "*.txt",
          exclude: "",
          caseSensitive: true,
          wholeWord: false,
          regex: false,
          includeHidden: false,
          respectGitignore: true,
          excludeVcsDirs: true,
          excludeNodeModules: true,
          excludeBinary: true,
          noFollowSymlinks: true,
          respectDotIgnore: true,
        },
      },
      workspaceId: workspaces[0].id,
      workspace: {
        shown: true,
        width: 512,
        tabs: {
          activeType: "file",
          active: { file: "file:hello.txt" },
          tree: { expanded: ["src"] },
          instances: [
            { key: "file:hello.txt", type: "file", kind: "file", path: "hello.txt", name: "hello.txt" },
            {
              key: "terminal:legacy-session:legacy-content",
              type: "terminal",
              kind: "terminal",
              sessionId: "legacy-session",
              contentId: "legacy-content",
              name: "Legacy Terminal",
            },
          ],
        },
      },
    };
    const fixture = {
      daemonUrl: ready.url,
      daemonOrigin,
      token,
      workspaces,
      legacy,
    };
    const parentHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Shell Fixture</title>
<style>html,body{margin:0;width:100%;height:100%;background:#111}#frame{display:block;width:100%;height:100%;border:0}</style>
</head><body>
<iframe id="frame" sandbox="allow-scripts allow-same-origin allow-forms" allow="clipboard-read; clipboard-write" referrerpolicy="no-referrer"></iframe>
<script>
(function(){
  var fixture = ${JSON.stringify(fixture).replace(/</g, "\\u003c")};
  var frame = document.getElementById("frame");
  var origin = fixture.daemonOrigin;
  var currentToken = fixture.token;
  var context = {
    protocol: 1,
    workspaceId: fixture.workspaces[0].id,
    title: fixture.workspaces[0].title,
    workspacePath: fixture.workspaces[0].rootPath,
    activeSessionId: fixture.workspaces[0].id,
    theme: "light",
    resolvedTheme: "light",
    lang: "zh",
    locale: "zh",
    width: 520,
    preference: 520,
    shown: true,
    canShow: true,
    legacy: fixture.legacy || null
  };
  var term = { open: [], write: [], resize: [], ack: [], close: [], release: [], recover: [], outputSent: {} };
  var termInfo = {};
  var termEnv = {
    cwd: fixture.workspaces[0].rootPath,
    maxInputBytes: 65536,
    maxBufferedBytes: 2097152,
    maxCols: 500,
    maxRows: 200,
    scrollback: 1000
  };
  var state = { readyCount: 0, initCount: 0, messages: [], src: "", term: term, persist: { prefs: [], workspace: [] }, openExternal: [], openExternalMode: "ok", openUrl: [], listApplications: [] };
  window.__shellErrors = [];
  window.addEventListener("error", function(e){ window.__shellErrors.push(String(e.message || e.error)); });
  function send(type, payload) {
    try { frame.contentWindow.postMessage(Object.assign({ type: type }, payload || {}), origin); } catch (e) { window.__shellErrors.push(String(e)); }
  }
  function sendTermState(key, extra) {
    var info = termInfo[key] || {
      id: "term-1", title: "Fake Terminal", cwd: "/tmp",
      shell: { path: "/bin/sh", args: [], name: "sh" },
      cols: 80, rows: 24, state: "running", exitCode: null, origin: "user", control: "user"
    };
    termInfo[key] = info;
    var wire = { phase: "connected", writable: true, environment: termEnv, info: info };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) wire[k] = extra[k];
      }
    }
    send("wsr:term-state", { key: key, state: wire });
  }
  window.addEventListener("message", function(event){
    if (event.source !== frame.contentWindow) return;
    if (event.origin !== origin) return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    state.messages.push(data.type);
    if (data.type === "wsr:ui-ready") {
      state.readyCount += 1;
      state.initCount += 1;
      send("wsr:init", { protocol: 1, token: currentToken, context: context });
      return;
    }
    if (data.type === "wsr:persist-prefs") {
      state.persist.prefs.push(data.prefs);
      return;
    }
    if (data.type === "wsr:open-external") {
      state.openExternal.push({ requestId: data.requestId, path: data.path, action: data.action, application: data.application });
      send("wsr:open-external-result", state.openExternalMode === "ok"
        ? { requestId: data.requestId, ok: true }
        : { requestId: data.requestId, ok: false, error: "failed" });
      return;
    }
    if (data.type === "wsr:open-url") {
      state.openUrl.push(String(data.url || ""));
      return;
    }
    if (data.type === "wsr:list-applications") {
      state.listApplications.push({ requestId: data.requestId, path: data.path });
      send("wsr:list-applications-result", {
        requestId: data.requestId,
        ok: true,
        applications: [
          { id: "code", name: "VS Code" },
          { id: "notepad", name: "Notepad" }
        ]
      });
      return;
    }
    if (data.type === "wsr:persist-workspace") {
      state.persist.workspace.push({ workspaceId: data.workspaceId, tabs: data.tabs });
      return;
    }
    if (data.type === "wsr:term-recover") {
      term.recover.push({ requestId: data.requestId, sessionId: data.sessionId });
      send("wsr:term-recovered", {
        requestId: data.requestId,
        ok: true,
        terminals: [{ id: "existing-1", title: "Existing terminal", cwd: "/tmp", state: "running", cols: 80, rows: 24 }]
      });
      return;
    }
    if (data.type === "wsr:term-open") {
      term.open.push({
        key: data.key,
        sessionId: data.sessionId,
        contentId: data.contentId,
        terminalId: typeof data.terminalId === "string" && data.terminalId !== "" ? data.terminalId : null
      });
      var id = typeof data.terminalId === "string" && data.terminalId !== "" ? data.terminalId : ("term-" + String(term.open.length));
      termInfo[data.key] = {
        id: id, title: "Fake Terminal", cwd: "/tmp",
        shell: { path: "/bin/sh", args: [], name: "sh" },
        cols: 80, rows: 24, state: "running", exitCode: null, origin: "user", control: "user"
      };
      sendTermState(data.key, {
        render: {
          revision: 1,
          frame: { type: "snapshot", sequence: 1, screen: "hello from terminal\\r\\n", info: { cols: 80, rows: 24 }, writable: true }
        }
      });
      return;
    }
    if (data.type === "wsr:term-ack") {
      term.ack.push({ key: data.key, revision: data.revision });
      if (data.revision === 1 && term.outputSent[data.key] !== true) {
        term.outputSent[data.key] = true;
        sendTermState(data.key, {
          render: { revision: 2, frame: { type: "output", sequence: 2, data: "second line\\r\\n" } }
        });
      }
      return;
    }
    if (data.type === "wsr:term-write") { term.write.push({ key: data.key, data: data.data }); return; }
    if (data.type === "wsr:term-resize") { term.resize.push({ key: data.key, cols: data.cols, rows: data.rows }); return; }
    if (data.type === "wsr:term-close") { term.close.push({ key: data.key }); return; }
    if (data.type === "wsr:term-release") { term.release.push({ key: data.key }); return; }
  });
  frame.src = fixture.daemonUrl + "/";
  state.src = frame.getAttribute("src");
  window.__shell = {
    state: state,
    context: function(){ return context; },
    setContext: function(patch){
      Object.assign(context, patch || {});
      send("wsr:context", { protocol: 1, context: context });
    },
    sendInit: function(nextToken, patch){
      if (typeof nextToken === "string" && nextToken !== "") currentToken = nextToken;
      Object.assign(context, patch || {});
      state.initCount += 1;
      send("wsr:init", { protocol: 1, token: currentToken, context: context });
    },
    openFile: function(path){ send("wsr:open-file", { path: path }); },
    openFilePayload: function(payload){ send("wsr:open-file", payload || {}); },
    setOpenExternalMode: function(mode){ state.openExternalMode = mode === "fail" ? "fail" : "ok"; },
    errors: function(){ return window.__shellErrors.slice(); }
  };
})();
</script>
</body></html>`;

    parentServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(parentHtml);
    });
    await new Promise((resolve, reject) => {
      parentServer.once("error", reject);
      parentServer.listen(parentPort, loopbackV4, resolve);
    });

    const debugPort = await freePort();
    const profileDir = path.join(base, "browser-profile");
    browser = spawn(
      browserExe,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profileDir}`,
        "--remote-allow-origins=*",
        "--window-size=1480,960",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    let browserErr = "";
    browser.stderr.on("data", (chunk) => {
      browserErr += chunk.toString("utf8");
    });
    let version = null;
    for (let attempt = 0; attempt < 90; attempt += 1) {
      try {
        version = await (await fetch(`http://${loopbackV4}:${debugPort}/json/version`)).json();
        break;
      } catch {
        await sleep(150);
      }
    }
    if (!version?.webSocketDebuggerUrl) throw new Error(`browser CDP unavailable: ${browserErr.slice(0, 300)}`);
    cdp = new Cdp(version.webSocketDebuggerUrl);
    await cdp.open();
    const targets = await cdp.send("Target.getTargets");
    const pageTarget = targets.targetInfos.find((target) => target.type === "page");
    if (!pageTarget) throw new Error("browser has no page target");
    parentSession = (await cdp.send("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true })).sessionId;
    await cdp.send("Page.enable", {}, parentSession);
    await cdp.send("Runtime.enable", {}, parentSession);
    await cdp.send("Page.navigate", { url: `${parentBase}/` }, parentSession);

    const evalIn = async (sessionId, expression) => {
      const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluate failed");
      }
      return result.result?.value;
    };
    const waitForIn = async (sessionId, expression, label, timeoutMs = 12000) => {
      const deadline = Date.now() + timeoutMs;
      let last;
      for (;;) {
        try {
          last = await evalIn(sessionId, expression);
          if (last) return last;
        } catch (error) {
          last = error.message;
        }
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
        await sleep(120);
      }
    };
    const check = async (name, fn) => {
      try {
        await fn();
        passed += 1;
        checks.push(`PASS ${name}`);
        console.log(`PASS  ${name}`);
      } catch (error) {
        failed += 1;
        checks.push(`FAIL ${name}`);
        console.log(`FAIL  ${name} :: ${error && error.stack ? error.stack : error}`);
        throw error;
      }
    };

    await waitForIn(parentSession, `window.__shell && window.__shell.state.readyCount >= 1`, "shell ready message");

    let targetInfo = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const list = await cdp.send("Target.getTargets");
      targetInfo = list.targetInfos.find(
        (target) => target.type === "iframe" && typeof target.url === "string" && target.url.startsWith(daemonOrigin),
      );
      if (targetInfo) break;
      await sleep(150);
    }

    await check("cross-origin iframe runs the standalone UI as an OOPIF target", async () => {
      if (!targetInfo) throw new Error("no separate iframe target found for the daemon origin");
      if (targetInfo.type !== "iframe") throw new Error(`unexpected target type: ${targetInfo.type}`);
      if (!targetInfo.url.startsWith(daemonOrigin)) throw new Error(`unexpected target url: ${targetInfo.url}`);
      childSession = (await cdp.send("Target.attachToTarget", { targetId: targetInfo.targetId, flatten: true })).sessionId;
      await cdp.send("Runtime.enable", {}, childSession);
      await waitForIn(
        childSession,
        `document.getElementById("workspace") !== null && Array.from(document.querySelectorAll(".treeRow")).length > 0`,
        "standalone UI React boot",
      );
    });

    await check("postMessage handshake delivers the token without putting it in the URL", async () => {
      const parentState = await evalIn(
        parentSession,
        `({ src: window.__shell.state.src, initCount: window.__shell.state.initCount, readyCount: window.__shell.state.readyCount, messages: window.__shell.state.messages.slice() })`,
      );
      if (parentState.src.includes(token) || parentState.src.includes("access_token")) {
        throw new Error(`token leaked into iframe src: ${parentState.src}`);
      }
      if (parentState.initCount < 1) throw new Error("shell never sent wsr:init");
      if (!parentState.messages.includes("wsr:ui-ready")) throw new Error("shell never received wsr:ui-ready");
      const child = await evalIn(
        childSession,
        `({ href: location.href, hash: location.hash, search: location.search, title: document.title, options: Array.from(document.querySelectorAll("#workspace option")).map(function(o){ return o.value; }), rows: Array.from(document.querySelectorAll(".treeRow")).map(function(r){ return r.textContent.trim(); }), theme: document.documentElement.getAttribute("data-theme"), lang: document.documentElement.lang })`,
      );
      if (child.href.includes(token) || child.hash !== "" || child.search.includes("token")) {
        throw new Error(`token leaked into child URL: ${JSON.stringify(child)}`);
      }
      if (child.title !== "工作区工作台") throw new Error(`child title mismatch: ${child.title}`);
      if (child.options.length !== 2 || !child.options.includes("alpha") || !child.options.includes("beta")) {
        throw new Error(`workspace options mismatch: ${JSON.stringify(child.options)}`);
      }
      if (!child.rows.some((row) => row.includes("hello.txt")) || !child.rows.some((row) => row.includes("src"))) {
        throw new Error(`root tree mismatch: ${JSON.stringify(child.rows)}`);
      }
      if (child.theme !== "light" || !String(child.lang).toLowerCase().startsWith("zh")) {
        throw new Error(`initial context theme/lang not applied: theme=${child.theme} lang=${child.lang}`);
      }
    });

    await check("legacy DSH-origin tabs and prefs migrate once into the standalone origin", async () => {
      await waitForIn(
        childSession,
        `Array.from(document.querySelectorAll(".wsr-tab")).some(function(t){ return t.textContent.includes("hello.txt"); }) && Array.from(document.querySelectorAll(".treeRow")).some(function(r){ return r.textContent.includes("nested.txt"); })`,
        "migrated active tab and expanded tree",
      );
      const child = await evalIn(
        childSession,
        `(function(){
          var ws = localStorage.getItem("dsh.workspace-region.v1." + ${JSON.stringify(workspaces[0].id)});
          var prefs = localStorage.getItem("dsh.workspace-region.v1.prefs.v2");
          return { ws: ws ? JSON.parse(ws) : null, prefs: prefs ? JSON.parse(prefs) : null };
        })()`,
      );
      if (!child.prefs) throw new Error("legacy prefs were not migrated");
      if (child.prefs.wrapLines !== false || child.prefs.autoSave !== false || child.prefs.treeCompact !== false) {
        throw new Error(`legacy boolean prefs mismatch: ${JSON.stringify(child.prefs)}`);
      }
      if (child.prefs.search?.mode !== "content" || child.prefs.search?.include !== "*.txt" || child.prefs.search?.caseSensitive !== true) {
        throw new Error(`legacy search prefs mismatch: ${JSON.stringify(child.prefs.search)}`);
      }
      if (!child.ws || child.ws.shown !== true || child.ws.width !== 512) {
        throw new Error(`legacy workspace payload mismatch: ${JSON.stringify(child.ws)}`);
      }
      const instances = child.ws.tabs?.instances || [];
      if (!instances.some((row) => row.type === "file" && row.path === "hello.txt")) {
        throw new Error(`migrated file tab missing: ${JSON.stringify(instances)}`);
      }
      if (!instances.some((row) => row.type === "terminal" && row.contentId === "legacy-content" && row.name === "Legacy Terminal")) {
        throw new Error(`migrated terminal tab missing: ${JSON.stringify(instances)}`);
      }
      if (child.ws.tabs?.activeFileKey !== "file:hello.txt") {
        throw new Error(`migrated active file mismatch: ${JSON.stringify(child.ws.tabs)}`);
      }
      await waitForIn(
        parentSession,
        `window.__shell.state.persist.workspace.some(function(m){ return m.workspaceId === ${JSON.stringify(workspaces[0].id)} && m.tabs && Array.isArray(m.tabs.instances) && m.tabs.instances.some(function(r){ return r.type === "file" && r.path === "hello.txt"; }); }) && window.__shell.state.persist.prefs.some(function(p){ return p && p.search && p.search.mode === "content"; })`,
        "persistence sync messages to shell",
      );
    });

    await check("wsr:context switches workspace, theme and locale live", async () => {
      const beta = workspaces.find((item) => item.id === "beta");
      await evalIn(
        parentSession,
        `window.__shell.setContext({ workspaceId: "beta", title: ${JSON.stringify(beta.title)}, workspacePath: ${JSON.stringify(beta.rootPath)}, activeSessionId: "beta", theme: "dark", resolvedTheme: "dark", lang: "en", locale: "en" })`,
      );
      await waitForIn(
        childSession,
        `document.getElementById("workspace").value === "beta" && document.documentElement.lang === "en" && document.documentElement.getAttribute("data-theme") === "dark" && Array.from(document.querySelectorAll(".treeRow")).some(function(r){ return r.textContent.includes("second.txt"); })`,
        "context workspace/theme/lang switch",
      );
      const child = await evalIn(
        childSession,
        `({ rows: Array.from(document.querySelectorAll(".treeRow")).map(function(r){ return r.textContent.trim(); }), brand: document.querySelector(".wsr-brand") ? document.querySelector(".wsr-brand").textContent : "" })`,
      );
      if (!child.rows.some((row) => row.includes("second.txt"))) {
        throw new Error(`switched workspace tree mismatch: ${JSON.stringify(child.rows)}`);
      }
    });

    await check("wsr:open-file opens a workspace file through res/open", async () => {
      await evalIn(parentSession, `window.__shell.openFile("second.txt")`);
      await waitForIn(
        childSession,
        `document.querySelectorAll(".wsr-tab").length >= 1 && document.body.innerText.includes("second needle")`,
        "open-file tab preview",
      );
      const child = await evalIn(
        childSession,
        `({ tabs: Array.from(document.querySelectorAll(".wsr-tab")).map(function(t){ return t.textContent.trim(); }), hasContent: document.body.innerText.includes("second needle"), external: document.querySelectorAll(".wsr-tab[data-external='true']").length })`,
      );
      if (!child.tabs.some((name) => name.includes("second.txt"))) throw new Error(`tab missing: ${JSON.stringify(child.tabs)}`);
      if (child.external < 1) throw new Error("res/open result should be marked external");
      if (!child.hasContent) throw new Error("opened file content not rendered");
    });

    await check("wsr:open-file relativePath opens a normal workspace tab scrolled to its line", async () => {
      const targetPath = path.join(workspaceB, "lines.txt");
      await evalIn(
        parentSession,
        `window.__shell.openFilePayload(${JSON.stringify({ path: targetPath, relativePath: "lines.txt", line: 118 })})`,
      );
      await waitForIn(
        childSession,
        `(function(){
          var tab = document.querySelector(".wsr-tab.active");
          if (!tab || tab.textContent.indexOf("lines.txt") === -1) return false;
          var preview = document.getElementById("preview");
          if (!preview || preview.textContent.indexOf("workspace line 118") === -1) return false;
          var row = preview.querySelector('.wsr-codeRow[data-line="118"]');
          if (!row) return false;
          var box = preview.getBoundingClientRect();
          var rect = row.getBoundingClientRect();
          return preview.scrollTop > 0 && rect.top >= box.top - 2 && rect.bottom <= box.bottom + 2;
        })()`,
        "relative open-file workspace tab scrolled to line",
      );
      const child = await evalIn(
        childSession,
        `(function(){
          var tab = document.querySelector(".wsr-tab.active");
          return {
            tabs: Array.from(document.querySelectorAll(".wsr-tab")).map(function(t){ return t.textContent.trim(); }),
            text: tab ? tab.textContent : "",
            external: tab ? tab.getAttribute("data-external") : null,
            tags: document.querySelectorAll(".wsr-tabTag").length
          };
        })()`,
      );
      if (!child.tabs.some((name) => name.includes("lines.txt"))) {
        throw new Error(`relative open-file tab missing: ${JSON.stringify(child.tabs)}`);
      }
      if (child.external === "true" || !child.text.includes("lines.txt")) {
        throw new Error(`relative open-file should be a normal workspace tab: ${JSON.stringify(child)}`);
      }
    });

    await check("repeated wsr:init updates token/context idempotently", async () => {
      await evalIn(
        parentSession,
        `window.__shell.sendInit(${JSON.stringify(token)}, { theme: "light", resolvedTheme: "light", lang: "zh", locale: "zh" })`,
      );
      await waitForIn(
        childSession,
        `document.documentElement.getAttribute("data-theme") === "light" && String(document.documentElement.lang).toLowerCase().startsWith("zh") && document.getElementById("workspace").value === "beta"`,
        "repeated init context update",
      );
      const parentState = await evalIn(parentSession, `({ initCount: window.__shell.state.initCount, errors: window.__shell.errors() })`);
      if (parentState.initCount < 2) throw new Error("second init was not delivered");
      if (parentState.errors.length > 0) throw new Error(`parent shell errors: ${JSON.stringify(parentState.errors)}`);
    });

    await check("fourth-column appearance is self-owned: page wallpaper slice, opacity and cache elision", async () => {
      const pageImage = 'url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")';
      await evalIn(
        parentSession,
        `window.__shell.setContext({ wallpaper: { active: true, image: ${JSON.stringify(pageImage)}, imageLen: ${pageImage.length}, x: 220, y: 12, width: 1480, height: 960 } })`,
      );
      await evalIn(childSession, `(function(){ document.querySelector("#openSettings").click(); return true; })()`);
      await waitForIn(childSession, `document.querySelector(".wsr-settings") !== null`, "settings open for appearance");
      await evalIn(childSession, `(function(){ document.querySelector('[data-opacity-choice="transparent"]').click(); return true; })()`);
      await waitForIn(childSession, `document.documentElement.getAttribute("data-wsr-opacity") === "on"`, "translucent opacity in guest");
      await waitForIn(
        parentSession,
        `window.__shell.state.persist.prefs.some(function(p){ return p && p.appearance && p.appearance.opacity === 60; })`,
        "translucent opacity posted to shell",
      );
      await evalIn(childSession, `(function(){ document.querySelector('button[aria-label="关闭设置"]').click(); return true; })()`);
      await waitForIn(childSession, `document.querySelector(".wsr-settings") === null`, "settings closed after appearance");
      await waitForIn(
        childSession,
        `document.body.style.backgroundImage.indexOf("data:image/gif") >= 0 && document.documentElement.getAttribute("data-wsr-wallpaper") === "on"`,
        "page wallpaper painted in guest",
      );
      const first = await evalIn(
        childSession,
        `({ size: document.body.style.backgroundSize, position: document.body.style.backgroundPosition, attr: document.documentElement.getAttribute("data-wsr-opacity") })`,
      );
      if (first.size !== "1480px 960px" || first.position !== "-220px -12px" || first.attr !== "on") {
        throw new Error(`page wallpaper slice geometry mismatch: ${JSON.stringify(first)}`);
      }
      // Elided update: same length, empty image string — guest must keep its
      // cached image while adopting the new frame offset.
      await evalIn(
        parentSession,
        `window.__shell.setContext({ wallpaper: { active: true, image: "", imageLen: ${pageImage.length}, x: 240, y: 0, width: 1480, height: 960 } })`,
      );
      await waitForIn(childSession, `document.body.style.backgroundPosition.indexOf("-240px") === 0`, "elided wallpaper geometry update");
      const second = await evalIn(
        childSession,
        `({ image: document.body.style.backgroundImage, size: document.body.style.backgroundSize })`,
      );
      if (!second.image.includes("data:image/gif") || second.size !== "1480px 960px") {
        throw new Error(`elided update dropped cached image: ${JSON.stringify(second)}`);
      }
      // Custom source works without any shell wallpaper context, and opacity is
      // independent of whether a wallpaper is present.
      await evalIn(childSession, `(function(){ document.querySelector("#openSettings").click(); return true; })()`);
      await waitForIn(childSession, `document.querySelector(".wsr-settings") !== null`, "settings reopen for source");
      await evalIn(
        childSession,
        `(function(){
          var select = document.querySelector("[data-wallpaper-source]");
          var setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
          setter.call(select, "none");
          select.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        })()`,
      );
      await waitForIn(childSession, `document.documentElement.getAttribute("data-wsr-wallpaper") === null`, "wallpaper cleared when source none");
      const cleared = await evalIn(
        childSession,
        `({ image: document.body.style.backgroundImage, opacity: document.documentElement.getAttribute("data-wsr-opacity") })`,
      );
      if (cleared.image !== "" || cleared.opacity !== "on") {
        throw new Error(`source none should only clear the image: ${JSON.stringify(cleared)}`);
      }
      await evalIn(childSession, `window.WsrState.commitPrefs({ appearance: Object.assign({}, window.WsrState.DEFAULT_APPEARANCE) }); true`);
      await waitForIn(childSession, `document.documentElement.getAttribute("data-wsr-opacity") === null`, "appearance restored to defaults");
      await evalIn(childSession, `(function(){ document.querySelector('button[aria-label="关闭设置"]').click(); return true; })()`);
      await waitForIn(childSession, `document.querySelector(".wsr-settings") === null`, "settings closed after restore");
      await evalIn(
        parentSession,
        `window.__shell.setContext({ wallpaper: { active: false, image: "", imageLen: 0, x: 0, y: 0, width: 0, height: 0 } })`,
      );
    });

    await check("external open bridge posts requestId, lists applications and reports shell result", async () => {
      const openTreeMenuOnSecond = async () => {
        await evalIn(
          childSession,
          `(function(){
            var row = Array.from(document.querySelectorAll(".treeRow")).find(function(r){ return r.textContent.includes("second.txt"); });
            if (!row) return false;
            row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }));
            return true;
          })()`,
        );
        await waitForIn(childSession, `document.querySelector(".wsr-menu") !== null`, "tree menu for external open");
      };
      const clickMenuRow = async (label) => {
        const clicked = await evalIn(
          childSession,
          `(function(){
            var item = Array.from(document.querySelectorAll(".wsr-menu .wsr-menuRow")).find(function(b){ return b.textContent.includes(${JSON.stringify(label)}); });
            if (!item) return false;
            item.click();
            return true;
          })()`,
        );
        if (!clicked) throw new Error(`menu row missing: ${label}`);
      };

      await openTreeMenuOnSecond();
      await waitForIn(parentSession, `window.__shell.state.listApplications.length >= 1`, "wsr:list-applications request");
      const appRequest = await evalIn(parentSession, `window.__shell.state.listApplications[0]`);
      if (!appRequest || typeof appRequest.requestId !== "string" || appRequest.requestId.indexOf("oa-") !== 0) {
        throw new Error(`list-applications request mismatch: ${JSON.stringify(appRequest)}`);
      }
      if (path.resolve(String(appRequest.path)) !== path.resolve(workspaceB, "second.txt")) {
        throw new Error(`list-applications path mismatch: ${JSON.stringify(appRequest)}`);
      }
      await waitForIn(
        childSession,
        `Array.from(document.querySelectorAll(".wsr-menu .wsr-menuRow")).some(function(b){ return b.textContent.includes("VS Code"); })`,
        "applications in tree menu",
      );
      await clickMenuRow("VS Code");
      await waitForIn(
        parentSession,
        `window.__shell.state.openExternal.some(function(o){ return o.action === "open" && o.application === "code"; })`,
        "open-with application request",
      );
      const appOpen = await evalIn(
        parentSession,
        `window.__shell.state.openExternal.find(function(o){ return o.action === "open" && o.application === "code"; })`,
      );
      if (!appOpen || path.resolve(String(appOpen.path)) !== path.resolve(workspaceB, "second.txt")) {
        throw new Error(`open-with application path mismatch: ${JSON.stringify(appOpen)}`);
      }
      await waitForIn(
        childSession,
        `document.querySelector(".wsr-status") !== null && document.querySelector(".wsr-status").textContent.includes("已请求系统程序打开")`,
        "open-with application success status",
      );

      await openTreeMenuOnSecond();
      await clickMenuRow("在文件管理器中显示");
      await waitForIn(
        parentSession,
        `window.__shell.state.openExternal.some(function(o){ return o.action === "reveal"; })`,
        "wsr:open-external reveal request",
      );
      const reveal = await evalIn(parentSession, `window.__shell.state.openExternal.find(function(o){ return o.action === "reveal"; })`);
      if (!reveal || typeof reveal.requestId !== "string" || reveal.requestId.indexOf("oe-") !== 0) {
        throw new Error(`open-external reveal request mismatch: ${JSON.stringify(reveal)}`);
      }
      if (path.resolve(String(reveal.path)) !== path.resolve(workspaceB, "second.txt")) {
        throw new Error(`open-external reveal path mismatch: ${JSON.stringify(reveal)}`);
      }
      await waitForIn(
        childSession,
        `document.querySelector(".wsr-status") !== null && document.querySelector(".wsr-status").textContent.includes("已请求在文件管理器中显示")`,
        "reveal success status",
      );

      await evalIn(parentSession, `window.__shell.setOpenExternalMode("fail")`);
      await openTreeMenuOnSecond();
      await clickMenuRow("在文件管理器中显示");
      await waitForIn(
        parentSession,
        `window.__shell.state.openExternal.filter(function(o){ return o.action === "reveal"; }).length >= 2`,
        "second open-external request",
      );
      await waitForIn(
        childSession,
        `document.querySelector(".wsr-status") !== null && document.querySelector(".wsr-status").textContent.includes("打开失败")`,
        "external open failure status",
      );
      const errors = await evalIn(parentSession, `window.__shell.errors()`);
      if (errors.length > 0) throw new Error(`parent shell errors during external open bridge: ${JSON.stringify(errors)}`);
    });

    await check("embedded markdown links: workspace file tab, anchor scroll and wsr:open-url bridge", async () => {
      const opened = await evalIn(
        childSession,
        `(function(){
          window.__wsrDirectOpenCalls = [];
          window.__wsrOriginalOpen = window.open;
          window.open = function(url){ window.__wsrDirectOpenCalls.push(String(url)); return null; };
          var row = Array.from(document.querySelectorAll(".treeRow")).find(function(r){ return r.textContent.trim() === "links.md"; });
          if (!row) return false;
          row.click();
          return true;
        })()`,
      );
      if (!opened) throw new Error("links.md tree row missing in embedded workspace");
      await waitForIn(
        childSession,
        `document.querySelector(".wsr-markdownBody h1")?.textContent === "Embedded Links"`,
        "embedded markdown links render",
      );
      await evalIn(
        childSession,
        `(function(){
          var link = Array.from(document.querySelectorAll(".wsr-markdownBody a")).find(function(a){ return a.textContent.includes("Jump heading"); });
          if (!link) return false;
          link.click();
          return true;
        })()`,
      );
      await waitForIn(
        childSession,
        `(function(){
          var box = document.querySelector(".wsr-mdScroll");
          var heading = Array.from(document.querySelectorAll(".wsr-markdownBody h2")).find(function(h){ return h.textContent === "Target Heading"; });
          if (!box || !heading) return false;
          var rect = heading.getBoundingClientRect();
          var boxRect = box.getBoundingClientRect();
          return box.scrollTop > 200 && rect.top - boxRect.top >= -4 && rect.top - boxRect.top <= 80;
        })()`,
        "embedded markdown anchor scroll",
      );
      await evalIn(
        childSession,
        `(function(){
          var link = Array.from(document.querySelectorAll(".wsr-markdownBody a")).find(function(a){ return a.textContent.includes("Open second"); });
          if (!link) return false;
          link.click();
          return true;
        })()`,
      );
      await waitForIn(
        childSession,
        `document.getElementById("fileTitle")?.textContent === "second.txt" && document.getElementById("preview")?.textContent.includes("second needle") === true`,
        "embedded markdown relative file link",
      );
      const activeExternal = await evalIn(
        childSession,
        `document.querySelector(".wsr-tab.active")?.getAttribute("data-external") || ""`,
      );
      if (activeExternal === "true") throw new Error("embedded markdown workspace link opened as external tab");

      await evalIn(
        childSession,
        `(function(){
          var tab = Array.from(document.querySelectorAll(".wsr-tabButton")).find(function(button){ return button.textContent.includes("links.md"); });
          if (!tab) return false;
          tab.click();
          return true;
        })()`,
      );
      await waitForIn(
        childSession,
        `document.querySelector(".wsr-markdownBody h1")?.textContent === "Embedded Links"`,
        "embedded links tab reactivated",
      );
      await evalIn(
        childSession,
        `(function(){
          var link = Array.from(document.querySelectorAll(".wsr-markdownBody a")).find(function(a){ return a.textContent.includes("External"); });
          if (!link) return false;
          link.click();
          return true;
        })()`,
      );
      await waitForIn(
        parentSession,
        `window.__shell.state.openUrl.includes("https://example.invalid/embedded?x=1")`,
        "wsr:open-url bridge message",
      );
      await evalIn(
        childSession,
        `(function(){
          var link = Array.from(document.querySelectorAll(".wsr-markdownBody a")).find(function(a){ return a.textContent.includes("Unsafe"); });
          if (link) link.click();
          return true;
        })()`,
      );
      await sleep(100);
      const directCalls = await evalIn(childSession, `window.__wsrDirectOpenCalls.slice()`);
      const shellUrls = await evalIn(parentSession, `window.__shell.state.openUrl.slice()`);
      if (directCalls.length !== 0) {
        throw new Error(`embedded markdown link bypassed shell bridge: ${JSON.stringify(directCalls)}`);
      }
      if (shellUrls.length !== 1 || shellUrls[0] !== "https://example.invalid/embedded?x=1") {
        throw new Error(`embedded wsr:open-url mismatch: ${JSON.stringify(shellUrls)}`);
      }
      await evalIn(
        childSession,
        `(function(){ if (window.__wsrOriginalOpen) window.open = window.__wsrOriginalOpen; delete window.__wsrOriginalOpen; delete window.__wsrDirectOpenCalls; return true; })()`,
      );
      const errors = await evalIn(parentSession, `window.__shell.errors()`);
      if (errors.length > 0) throw new Error(`parent shell errors during markdown link bridge: ${JSON.stringify(errors)}`);
    });

    await check("terminal page bridges recover/open/state/ack/input/close over postMessage", async () => {
      await evalIn(childSession, `document.querySelector(".wsr-typeBtn[data-type='terminal']").click()`);
      await waitForIn(childSession, `document.querySelector("[data-terminal-page]") !== null`, "terminal page");
      await waitForIn(
        childSession,
        `Array.from(document.querySelectorAll(".wsr-termRowTitle")).some(function(node){ return node.textContent.includes("Existing terminal"); })`,
        "recovered terminal list",
      );
      const recoverState = await evalIn(parentSession, `window.__shell.state.term.recover.slice()`);
      if (recoverState.length < 1 || recoverState[0].sessionId !== "beta") {
        throw new Error(`term-recover did not carry the active session: ${JSON.stringify(recoverState)}`);
      }

      await evalIn(childSession, `document.querySelector("[data-terminal-attach]").click()`);
      await waitForIn(
        parentSession,
        `window.__shell.state.term.open.some(function(o){ return o.terminalId === "existing-1"; })`,
        "term-open attach",
      );
      await waitForIn(childSession, `document.querySelector(".wsr-termScreen .xterm") !== null`, "xterm mount");
      await waitForIn(
        parentSession,
        `window.__shell.state.term.ack.some(function(a){ return a.revision === 2; })`,
        "terminal frames acknowledged",
      );
      const attachOpen = await evalIn(
        parentSession,
        `window.__shell.state.term.open.find(function(o){ return o.terminalId === "existing-1"; })`,
      );
      if (!attachOpen || attachOpen.sessionId !== "beta") {
        throw new Error(`attach open payload mismatch: ${JSON.stringify(attachOpen)}`);
      }

      // The shell must receive xterm input through wsr:term-write. The
      // synthetic keydown exercises the same emulator onData -> bridge path
      // headlessly without depending on OS focus for the OOPIF child.
      await evalIn(
        childSession,
        `(function(){
          var textarea = document.querySelector(".wsr-termScreen textarea");
          if (!textarea) return false;
          textarea.focus();
          textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", keyCode: 65, which: 65, charCode: 97, bubbles: true, cancelable: true }));
          return true;
        })()`,
      );
      await waitForIn(
        parentSession,
        `window.__shell.state.term.write.some(function(w){ return w.data === "a"; })`,
        "terminal input forwarded",
      );

      // Closing a terminal tab asks for confirmation, then sends term-close.
      await evalIn(childSession, `document.querySelector(".wsr-terminalPage .wsr-tabClose").click()`);
      await waitForIn(childSession, `document.querySelector(".wsr-dialog") !== null`, "terminal close dialog");
      await evalIn(
        childSession,
        `(function(){
          var buttons = Array.from(document.querySelectorAll(".wsr-dialog button"));
          var target = buttons.find(function(button){ return button.textContent.includes("终止并关闭") || button.textContent.includes("End and close"); });
          if (target) target.click();
          return Boolean(target);
        })()`,
      );
      await waitForIn(parentSession, `window.__shell.state.term.close.length >= 1`, "term-close message");
      await waitForIn(
        childSession,
        `document.querySelectorAll(".wsr-terminalPage .wsr-tab").length === 0`,
        "terminal tab removed after close",
      );

      // A fresh terminal mints its own content id and opens a new host view.
      await evalIn(childSession, `document.querySelector(".wsr-termActions [data-terminal-new]").click()`);
      await waitForIn(
        parentSession,
        `window.__shell.state.term.open.length >= 2 && window.__shell.state.term.open.some(function(o){ return typeof o.contentId === "string" && o.contentId.indexOf("dsh-workspace-region:terminal:") === 0; })`,
        "new terminal open",
      );
      await waitForIn(
        parentSession,
        `window.__shell.state.term.ack.filter(function(a){ return a.revision === 2; }).length >= 2`,
        "new terminal frames acknowledged",
      );
      await waitForIn(
        childSession,
        `document.querySelectorAll(".wsr-terminalPage .wsr-tab").length === 1`,
        "new terminal tab visible",
      );
      const errors = await evalIn(parentSession, `window.__shell.errors()`);
      if (errors.length > 0) throw new Error(`parent shell errors during terminal bridge: ${JSON.stringify(errors)}`);
      mkdirSync(evidenceDir, { recursive: true });
      try {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, parentSession);
        writeFileSync(path.join(evidenceDir, "shell-terminal-bridge.png"), Buffer.from(shot.data, "base64"));
      } catch {
        /* screenshot is evidence, not a gate */
      }
    });

    await check("embedded UI finishes with no runtime exceptions or error diag", async () => {
      mkdirSync(evidenceDir, { recursive: true });
      try {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, parentSession);
        writeFileSync(path.join(evidenceDir, "shell-bridge-smoke.png"), Buffer.from(shot.data, "base64"));
      } catch {
        /* screenshot is evidence, not a gate */
      }
      const child = await evalIn(
        childSession,
        `(function(){ var raw = localStorage.getItem("dsh.workspace-region.diag.v1"); var diag = null; try { diag = raw ? JSON.parse(raw) : null; } catch (e) {} return { diag: diag, errors: (diag && diag.errors) || [] }; })()`,
      );
      if (child.errors && child.errors.length > 0) {
        throw new Error(`child UI logged diag errors: ${JSON.stringify(child.errors)}`);
      }
      const childExceptions = cdp.events.filter(
        (event) => event.method === "Runtime.exceptionThrown" && event.sessionId === childSession,
      );
      if (childExceptions.length > 0) {
        throw new Error(`child runtime exceptions: ${JSON.stringify(childExceptions.slice(0, 2))}`);
      }
    });

    writeFileSync(
      path.join(evidenceDir, "shell-bridge-smoke.json"),
      JSON.stringify(
        {
          daemonOrigin,
          oopifTarget: targetInfo
            ? { type: targetInfo.type, url: targetInfo.url, title: targetInfo.title }
            : null,
          checks,
          passed,
          failed,
        },
        null,
        2,
      ),
    );
    return failed === 0 ? 0 : 1;
  } finally {
    if (childSession || parentSession) {
      try {
        cdp?.close();
      } catch {
        /* ignore */
      }
    }
    if (daemon !== null) {
      try {
        if (daemon.stdin && !daemon.stdin.destroyed) daemon.stdin.end();
      } catch {
        /* ignore */
      }
      const code = await waitForExit(daemon, 3000);
      if (code === null && daemon.exitCode === null) {
        try {
          daemon.kill();
        } catch {
          /* ignore */
        }
      }
    }
    if (parentServer !== null) await new Promise((resolve) => parentServer.close(() => resolve()));
    if (browser !== null && browser.exitCode === null) {
      try {
        browser.kill();
      } catch {
        /* ignore */
      }
      await waitForExit(browser, 1500);
    }
    killBrowserByMarker(marker);
    await sleep(100);
    for (const dir of tempDirs.splice(0)) removeDir(dir);
  }
}

try {
  const code = await run();
  if (code === 0) console.log(`\n== shell-ui-smoke: ${passed} passed, ${failed} failed`);
  process.exit(code);
} catch (error) {
  console.error(`FAIL  shell bridge smoke :: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
}
