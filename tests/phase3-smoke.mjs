/**
 * Phase 3 host-shell smoke (L2).
 *
 * Verifies the Host thin lifecycle without a real DSH install:
 *  - plugin registers the daemon shell route beside existing routes;
 *  - trusted fence + method/404 handling on the shell lifecycle surface;
 *  - lazy daemon start through `/workspace-region/daemon/bootstrap`, token
 *    delivered only in bootstrap/restart payloads, status omits it;
 *  - host-spawned daemon is a separate process that serves real workspace data;
 *  - workspace registry changes restart the daemon with the new set;
 *  - restart spawns a fresh child (old pid exits) and shutdown stops it;
 *  - token travels on stdin (`--token-stdin`), never in argv, and `--rg` is
 *    passed when the packaged ripgrep resolves;
 *  - daemon CLI accepts `--rg` and rejects a missing executable.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginDir = path.join(repoRoot, "packages", "dsh-workspace-extsidebar");
const daemonEntry = path.join(pluginDir, "daemon", "main.js");
const loopbackV4 = [127, 0, 0, 1].join(".");
const rgName = process.platform === "win32" ? "rg.exe" : "rg";
const rgPath = path.join(
  repoRoot,
  "vendor",
  "ripgrep",
  "@vscode",
  `ripgrep-${process.platform}-${process.arch}`,
  "bin",
  rgName,
);
const hasRg = existsSync(rgPath);

let failed = 0;
let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name} :: ${error && error.stack ? error.stack : error}`);
  }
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
      /* child handle release can lag on Windows */
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

async function waitForPidGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(50);
  }
  return !pidAlive(pid);
}

async function waitForReady(child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`daemon ready timeout; stderr=${stderr}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onErr);
      child.off("exit", onExit);
    };
    const onErr = (chunk) => {
      stderr += chunk.toString("utf8");
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`daemon exited early code=${String(code)}; stderr=${stderr}`));
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      cleanup();
      try {
        resolve(JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        reject(new Error(`invalid ready line: ${error.message}`));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onErr);
    child.on("exit", onExit);
  });
}

async function waitForExit(child, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(null);
    }, timeoutMs);
    function onExit(code) {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(code);
    }
    child.on("exit", onExit);
  });
}

const plugin = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
const { collectHostWorkspaces, createDaemonManager } = await import(
  pathToFileURL(path.join(pluginDir, "host", "daemon-manager.js")).href
);

try {
  const workspaceA = tempDir("wsr-p3-a-");
  const workspaceB = tempDir("wsr-p3-b-");
  writeFileSync(path.join(workspaceA, "hello.txt"), "alpha needle\n");
  writeFileSync(path.join(workspaceB, "second.txt"), "second needle\n");

  await check("package entry points at the thin shell and ships it", async () => {
    const pkg = JSON.parse(readFileSync(path.join(pluginDir, "package.json"), "utf8"));
    if (pkg.exports?.["./client"] !== "./shell-client.js") {
      throw new Error(`./client export not switched: ${pkg.exports?.["./client"]}`);
    }
    if (!Array.isArray(pkg.files) || !pkg.files.includes("shell-client.js")) {
      throw new Error("files whitelist missing shell-client.js");
    }
    if (!Array.isArray(pkg.dsh?.client?.inject) || !pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-context-menu")) {
      throw new Error(`dsh.client.inject missing context-menu package: ${JSON.stringify(pkg.dsh?.client?.inject)}`);
    }
    if (!existsSync(path.join(pluginDir, "shell-client.js"))) throw new Error("shell-client.js missing");
    if (existsSync(path.join(pluginDir, "client.js"))) throw new Error("retired legacy client.js still exists");
    if (existsSync(path.join(pluginDir, "verify", "render-smoke.mjs"))) {
      throw new Error("retired render-smoke harness still exists");
    }
    const shell = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
    // The thin shell also owns the host-level floating-window layer
    // (shell.overlay + portal + float guest handshake), so its budget includes
    // that host UI while all heavy file views stay in the standalone bundle.
    if (shell.length > 200 * 1024) throw new Error(`thin shell too large: ${shell.length} bytes`);
    // Containers must not paint an opaque backdrop: translucent modes rely on
    // the cross-origin frame/webview compositing over the embedding page.
    for (const transparent of [
      ".wsr-shellRoot{position:absolute;top:0;bottom:0;right:0;display:flex;flex-direction:column;box-sizing:border-box;border-left:.5px solid var(--dsw-alias-border-l3);background:transparent;overflow:hidden}",
      ".wsr-shellFrame{display:block;width:100%;height:100%;border:0;background:transparent}",
      ".wsr-shellWebview{display:flex;width:100%;height:100%;border:0;background:transparent}",
    ]) {
      if (!shell.includes(transparent)) throw new Error(`shell container must stay transparent: missing ${transparent.slice(0, 40)}`);
    }
    for (const needed of [
      "wsr:init",
      "wsr:ui-ready",
      "postMessage",
      "/workspace-region/daemon/bootstrap",
      "sidebar.workspace.toggle",
      "PERSIST_PREFIX",
      "dsh.workspace-region.v1.",
      "allow-scripts allow-same-origin",
      "wsr:open-external",
      "wsr:open-external-result",
      "wsr:open-url",
      "remote.desktopFiles",
      "contextMenus",
      "wsr:open-file",
      "menu.openInWorkspace",
      "DESKTOP_WEBVIEW_STORAGE_KEY",
      "bridge.acquire(DESKTOP_WEBVIEW_STORAGE_KEY)",
      ".drs-list [role='treeitem'], .drs-back",
      "recentForeignSession",
    ]) {
      if (!shell.includes(needed)) throw new Error(`shell client missing ${needed}`);
    }
    // Workspace switches only deliver wsr:context to the Desktop webview; the
    // shell-lifetime lease must not be re-acquired per workspace.
    if (shell.includes("bridge.acquire(workspaceId)")) {
      throw new Error("webview lease must use the stable shell storage key, not the active workspaceId");
    }
    if (shell.includes("frameReload, region.workspaceId]")) {
      throw new Error("webview lifecycle must not depend on region.workspaceId");
    }
    for (const forbidden of [
      "@deepseek-ai/dsh-client-ui-primitives",
      "remote.workspaceFiles",
      "chunks/markdown",
      "mermaid.min.js",
    ]) {
      if (shell.includes(forbidden)) throw new Error(`thin shell must not depend on legacy/heavy surface: ${forbidden}`);
    }
    const app = readFileSync(path.join(pluginDir, "standalone", "app.js"), "utf8");
    for (const needed of ["wsr:ui-ready", "wsr:init", "wsr:context", "wsr:open-file", "shellContextSource"]) {
      if (!app.includes(needed)) throw new Error(`standalone app missing bridge piece ${needed}`);
    }
  });

  await check("shell open-external bridge validates containment and awaits desktopFiles result", async () => {
    const source = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
    const openedWindows = [];
    let definition = null;
    const fakeReact = {
      createElement() { return null; },
      useEffect() {},
      useRef(value) { return { current: value }; },
      useState(value) { return [value, () => {}]; },
      Component: class FakeComponent { constructor(props) { this.props = props; this.state = {}; } },
      Fragment: "Fragment",
    };
    const sandbox = {
      window: {
        __ModuleLoader__: { load(def) { definition = def; } },
        addEventListener() {},
        removeEventListener() {},
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        innerWidth: 1280,
        innerHeight: 800,
        matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
        open(url, target, features) {
          openedWindows.push({ url: String(url), target: String(target), features: String(features) });
          return null;
        },
      },
      document: {},
      navigator: {},
      location: { href: "http://" + [127, 0, 0, 1].join(".") + "/" },
      localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
      console,
      URL,
      Promise,
      Date,
      Math,
      JSON,
    };
    vm.runInNewContext(source, sandbox, { filename: "shell-client.js" });
    if (!definition || typeof definition.factory !== "function") throw new Error("shell module definition missing");
    const mod = definition.factory(() => fakeReact);
    if (!Array.isArray(mod.inject) || !mod.inject.includes("remote.desktopFiles")) {
      throw new Error(`shell inject missing remote.desktopFiles: ${JSON.stringify(mod.inject)}`);
    }
    const helpers = mod.__test;
    if (!helpers || typeof helpers.openExternalFromUi !== "function" || typeof helpers.hostPathInsideWorkspace !== "function") {
      throw new Error("shell __test helpers missing");
    }
    const win = (value) => value.replace(/\//g, String.fromCharCode(92));
    const inside = [
      [win("C:/work/ws"), win("C:/work/ws/a/b.txt")],
      ["c:/work/ws", "C:/WORK/WS/a.txt"],
      [win("//server/share/ws"), win("//SERVER/share/ws/a.txt")],
      ["/home/ws", "/home/ws/a.txt"],
      ["/", "/any/path.txt"],
      [win("C:/work/ws"), win("C:/work/ws")],
    ];
    for (const [root, target] of inside) {
      if (!helpers.hostPathInsideWorkspace(root, target)) {
        throw new Error(`expected inside: root=${root} target=${target}`);
      }
    }
    const outside = [
      [win("C:/work/ws"), win("C:/work/ws2/a.txt")],
      [win("C:/work/ws"), win("C:/work/ws/../other/a.txt")],
      [win("C:/work/ws"), win("D:/work/ws/a.txt")],
      [win("C:/work/ws"), win("relative/a.txt")],
      [win("C:/work/ws"), win("C:/work/ws/a") + String.fromCharCode(0) + "b"],
      ["/home/ws", "/home/ws/a/../../etc/passwd"],
      ["/home/ws", "/home/ws2/a.txt"],
      ["", win("C:/work/ws/a.txt")],
    ];
    for (const [root, target] of outside) {
      if (helpers.hostPathInsideWorkspace(root, target)) {
        throw new Error(`expected outside: root=${root} target=${target}`);
      }
    }

    const calls = [];
    const replies = [];
    const remoteCtx = {
      get(name) {
        if (name !== "remote") return undefined;
        return {
          desktopFiles: {
            open(payload) {
              calls.push(payload);
              return Promise.resolve({ ok: true, value: { launched: true } });
            },
          },
        };
      },
    };
    await new Promise((resolve) => {
      helpers.openExternalFromUi(
        remoteCtx,
        { requestId: "r1", path: win("C:/work/ws/src/a.txt"), action: "reveal" },
        { workspacePath: win("C:/work/ws") },
        (type, payload) => {
          replies.push({ type, payload });
          resolve();
        },
      );
    });
    await Promise.resolve();
    if (calls.length !== 1 || calls[0].action !== "reveal" || !String(calls[0].path).endsWith("a.txt")) {
      throw new Error(`desktopFiles.open payload mismatch: ${JSON.stringify(calls)}`);
    }
    if (replies.length !== 1 || replies[0].type !== "wsr:open-external-result" || replies[0].payload.requestId !== "r1" || replies[0].payload.ok !== true) {
      throw new Error(`success reply mismatch: ${JSON.stringify(replies)}`);
    }

    let calledOutside = false;
    const blockedCtx = {
      get() {
        return { desktopFiles: { open() { calledOutside = true; return Promise.resolve({ ok: true }); } } };
      },
    };
    const blockedReplies = [];
    helpers.openExternalFromUi(
      blockedCtx,
      { requestId: "r2", path: win("C:/work/ws2/a.txt"), action: "open" },
      { workspacePath: win("C:/work/ws") },
      (type, payload) => blockedReplies.push({ type, payload }),
    );
    if (calledOutside) throw new Error("outside-workspace path reached desktopFiles.open");
    if (blockedReplies.length !== 1 || blockedReplies[0].payload.ok !== false || blockedReplies[0].payload.error !== "outside") {
      throw new Error(`outside reply mismatch: ${JSON.stringify(blockedReplies)}`);
    }

    const failingReplies = [];
    const failingCtx = {
      get() {
        return { desktopFiles: { open() { return Promise.resolve({ ok: false, error: { message: "denied" } }); } } };
      },
    };
    await new Promise((resolve) => {
      helpers.openExternalFromUi(
        failingCtx,
        { requestId: "r3", path: win("C:/work/ws/a.txt"), action: "open" },
        { workspacePath: win("C:/work/ws") },
        (type, payload) => {
          failingReplies.push({ type, payload });
          resolve();
        },
      );
    });
    if (failingReplies.length !== 1 || failingReplies[0].payload.ok !== false || failingReplies[0].payload.error !== "failed") {
      throw new Error(`failure reply mismatch: ${JSON.stringify(failingReplies)}`);
    }

    if (typeof helpers.listApplicationsFromUi !== "function") throw new Error("shell __test listApplicationsFromUi missing");
    const appCalls = [];
    const appCtx = {
      get(name) {
        if (name !== "remote") return undefined;
        return {
          desktopFiles: {
            applications(payload) {
              appCalls.push(payload);
              return Promise.resolve({
                ok: true,
                value: [
                  { id: "code", name: "VS Code" },
                  { id: "bad", name: "" },
                  { id: "control", name: "Bad" + String.fromCharCode(0) },
                ],
              });
            },
          },
        };
      },
    };
    const appReplies = [];
    await new Promise((resolve) => {
      helpers.listApplicationsFromUi(
        appCtx,
        { requestId: "a1", path: win("C:/work/ws/a.txt") },
        { workspacePath: win("C:/work/ws") },
        (type, payload) => {
          appReplies.push({ type, payload });
          resolve();
        },
      );
    });
    if (appCalls.length !== 1 || !String(appCalls[0].path).endsWith("a.txt")) {
      throw new Error(`applications payload mismatch: ${JSON.stringify(appCalls)}`);
    }
    if (
      appReplies.length !== 1 ||
      appReplies[0].type !== "wsr:list-applications-result" ||
      appReplies[0].payload.ok !== true ||
      appReplies[0].payload.requestId !== "a1" ||
      appReplies[0].payload.applications.length !== 1 ||
      appReplies[0].payload.applications[0].id !== "code" ||
      appReplies[0].payload.applications[0].name !== "VS Code"
    ) {
      throw new Error(`applications reply mismatch: ${JSON.stringify(appReplies)}`);
    }
    let outsideApplicationsCalled = false;
    const outsideAppReplies = [];
    helpers.listApplicationsFromUi(
      { get() { return { desktopFiles: { applications() { outsideApplicationsCalled = true; return Promise.resolve({ ok: true, value: [] }); } } }; } },
      { requestId: "a2", path: win("C:/work/ws2/a.txt") },
      { workspacePath: win("C:/work/ws") },
      (type, payload) => outsideAppReplies.push({ type, payload }),
    );
    if (outsideApplicationsCalled) throw new Error("outside path reached desktopFiles.applications");
    if (outsideAppReplies.length !== 1 || outsideAppReplies[0].payload.ok !== false || outsideAppReplies[0].payload.error !== "outside") {
      throw new Error(`outside applications reply mismatch: ${JSON.stringify(outsideAppReplies)}`);
    }

    if (typeof helpers.openUrlFromUi !== "function") throw new Error("shell __test openUrlFromUi missing");
    if (helpers.openUrlFromUi({ url: "https://example.invalid/docs?x=1&y=2#frag" }) !== true) {
      throw new Error("openUrlFromUi rejected an https link");
    }
    if (helpers.openUrlFromUi({ url: "HTTP://Example.COM/path" }) !== true) {
      throw new Error("openUrlFromUi rejected an http link");
    }
    const rejectedUrls = [
      "",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///C:/work/a.txt",
      "vbscript:msgbox(1)",
      "mailto:example-address",
      "not a url",
      "https://example.invalid/" + "a".repeat(5000),
      "https://example.invalid/a\u0000b",
    ];
    for (const url of rejectedUrls) {
      if (helpers.openUrlFromUi({ url }) !== false) {
        throw new Error(`openUrlFromUi accepted unsafe url: ${JSON.stringify(url.slice(0, 60))}`);
      }
    }
    if (openedWindows.length !== 2) {
      throw new Error(`openUrlFromUi window.open call count mismatch: ${JSON.stringify(openedWindows)}`);
    }
    if (
      openedWindows[0].url !== "https://example.invalid/docs?x=1&y=2#frag" ||
      openedWindows[0].target !== "_blank" ||
      !openedWindows[0].features.includes("noopener") ||
      !openedWindows[0].features.includes("noreferrer")
    ) {
      throw new Error(`openUrlFromUi https call mismatch: ${JSON.stringify(openedWindows[0])}`);
    }
    if (openedWindows[1].url !== "http://example.com/path") {
      throw new Error(`openUrlFromUi http call mismatch: ${JSON.stringify(openedWindows[1])}`);
    }
  });

  await check("shell file context menu resolves workspace targets and queues open", async () => {
    const source = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
    let definition = null;
    const fakeReact = {
      createElement() { return null; },
      useEffect() {},
      useRef(value) { return { current: value }; },
      useState(value) { return [value, () => {}]; },
      Component: class FakeComponent { constructor(props) { this.props = props; this.state = {}; } },
      Fragment: "Fragment",
    };
    const storageMap = new Map();
    const sandbox = {
      window: {
        __ModuleLoader__: { load(def) { definition = def; } },
        addEventListener() {},
        removeEventListener() {},
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        innerWidth: 1280,
        innerHeight: 800,
        matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
      },
      document: {},
      navigator: {},
      location: { href: "http://" + [127, 0, 0, 1].join(".") + "/" },
      localStorage: {
        getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null; },
        setItem(key, value) { storageMap.set(key, String(value)); },
        removeItem(key) { storageMap.delete(key); },
      },
      console,
      URL,
      Promise,
      Date,
      Math,
      JSON,
      setTimeout,
      clearTimeout,
    };
    vm.runInNewContext(source, sandbox, { filename: "shell-client.js" });
    if (!definition || typeof definition.factory !== "function") throw new Error("shell module definition missing");
    const helpers = definition.factory(() => fakeReact).__test;
    const win = (value) => value.replace(/\//g, String.fromCharCode(92));
    for (const [root, target, expected] of [
      [win("C:/work/ws"), win("C:/work/ws/src/a.txt"), "src/a.txt"],
      ["/home/ws", "/home/ws/src/a.txt", "src/a.txt"],
      [win("C:/work/ws"), win("C:/work/ws2/a.txt"), ""],
      [win("C:/work/ws"), win("C:/work/ws"), ""],
    ]) {
      const actual = helpers.hostPathRelativeToWorkspace(root, target);
      if (actual !== expected) {
        throw new Error(`hostPathRelativeToWorkspace mismatch: root=${root} target=${target} expected=${expected} actual=${actual}`);
      }
    }

    const workspaces = [
      { workspaceId: "ws-a", title: "Alpha", path: win("C:/work/ws"), sessionIds: ["s-a"] },
      { workspaceId: "ws-b", title: "Beta", path: win("C:/work/other"), sessionIds: ["s-b"] },
    ];
    const calls = [];
    let contribution = null;
    const menus = {
      register(input) { contribution = input; return () => { contribution = null; }; },
      notify(text, ok) { calls.push(["notify", text, ok]); },
    };
    const layout = {
      openWorkspacebar(value) { calls.push(["open", value]); },
      closeWorkspacebar() { calls.push(["close"]); },
      setWorkspacebar(width) { calls.push(["width", width]); },
    };
    const ctx = {
      get(name) {
        if (name === "workspaces") return { list: { getSnapshot: () => ({ items: workspaces }) } };
        if (name === "layout") return layout;
        return undefined;
      },
      inject(deps, callback) {
        if (deps.includes("contextMenus")) callback({ contextMenus: menus, effect(fn) { return fn(); }, get: ctx.get });
      },
    };
    helpers.regionSource.set({
      ...helpers.regionSource.getSnapshot(),
      workspaceId: "ws-a",
      workspacePath: win("C:/work/ws"),
      shown: false,
      forkPresent: true,
      broken: false,
    });
    helpers.registerFileContextMenu(ctx);
    if (
      !contribution ||
      contribution.id !== "workspace-extsidebar.openInWorkspace" ||
      contribution.target !== "file" ||
      contribution.order !== 90
    ) {
      throw new Error(`file menu contribution registration mismatch: ${JSON.stringify(contribution)}`);
    }
    const foreign = contribution.resolve({ sessionId: "s-b", path: win("C:/work/other/a.txt") });
    if (foreign.length !== 0) throw new Error(`foreign-workspace target should be hidden: ${JSON.stringify(foreign)}`);
    const actions = contribution.resolve({ sessionId: "s-a", path: win("C:/work/ws/src/a.txt"), line: 7 });
    if (actions.length !== 1 || actions[0].label !== "在工作区内打开" || !actions[0].failureLabel) {
      throw new Error(`file menu action mismatch: ${JSON.stringify(actions)}`);
    }
    actions[0].run();
    const pending = helpers.peekPendingOpen();
    if (
      !pending ||
      pending.workspaceId !== "ws-a" ||
      pending.path !== "c:/work/ws/src/a.txt" ||
      pending.relativePath !== "src/a.txt" ||
      pending.line !== 7
    ) {
      throw new Error(`pending open mismatch: ${JSON.stringify(pending)}`);
    }
    if (helpers.regionSource.getSnapshot().shown !== true) throw new Error("menu open did not show the fourth region");
    if (storageMap.get("dsh.workspace-region.v1.global") !== JSON.stringify({ shown: true })) {
      throw new Error(`global shown not persisted: ${storageMap.get("dsh.workspace-region.v1.global")}`);
    }
    if (!calls.some((call) => call[0] === "open" && call[1] === true)) {
      throw new Error(`layout.openWorkspacebar was not called: ${JSON.stringify(calls)}`);
    }
    helpers.clearPendingOpen();

    const outside = helpers.resolveWorkbenchTarget(ctx, { sessionId: "s-a", path: win("D:/elsewhere/x.txt") });
    if (!outside || outside.path !== "d:/elsewhere/x.txt" || outside.relativePath !== "") {
      throw new Error(`external target mismatch: ${JSON.stringify(outside)}`);
    }
    const relative = helpers.resolveWorkbenchTarget(ctx, { sessionId: "s-a", path: "src/rel.txt" });
    if (!relative || relative.path !== "c:/work/ws/src/rel.txt" || relative.relativePath !== "src/rel.txt") {
      throw new Error(`relative target mismatch: ${JSON.stringify(relative)}`);
    }
    if (helpers.resolveWorkbenchTarget(ctx, { sessionId: "s-a", path: win("C:/work/ws") }) !== null) {
      throw new Error("workspace root must not resolve as a file target");
    }
    helpers.clearPendingOpen();
  });

  await check("shell toggle persists globally and survives workspace switches", async () => {
    const source = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
    const loadShell = (storage) => {
      let definition = null;
      const fakeReact = {
        createElement() { return null; },
        useEffect() {},
        useRef(value) { return { current: value }; },
        useState(value) { return [value, () => {}]; },
        Component: class FakeComponent { constructor(props) { this.props = props; this.state = {}; } },
        Fragment: "Fragment",
      };
      const sandbox = {
        window: {
          __ModuleLoader__: { load(def) { definition = def; } },
          addEventListener() {},
          removeEventListener() {},
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          innerWidth: 1280,
          innerHeight: 800,
          matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
        },
        document: {},
        navigator: {},
        location: { href: "http://" + loopbackV4 + "/" },
        localStorage: storage,
        console,
        URL,
        Promise,
        Date,
        Math,
        JSON,
      };
      vm.runInNewContext(source, sandbox, { filename: "shell-client.js" });
      if (!definition || typeof definition.factory !== "function") throw new Error("shell module definition missing");
      return definition.factory(() => fakeReact).__test;
    };
    const makeStorage = (initial) => {
      const map = new Map(Object.entries(initial || {}));
      return {
        getItem(key) { return map.has(key) ? map.get(key) : null; },
        setItem(key, value) { map.set(key, String(value)); },
        removeItem(key) { map.delete(key); },
      };
    };
    const makeCtx = (state) => {
      const calls = [];
      const workspaces = [
        { workspaceId: "ws-a", title: "Alpha", path: "C:/ws/a", sessionIds: ["s-a"] },
        { workspaceId: "ws-b", title: "Beta", path: "C:/ws/b", sessionIds: ["s-b"] },
      ];
      const ctx = {
        get(name) {
          if (name === "uiSession") {
            return { adapter: { current: { getSnapshot: () => ({ key: state.sessionId }) } } };
          }
          if (name === "workspaces") {
            return { list: { getSnapshot: () => ({ items: workspaces }) } };
          }
          if (name === "layout") {
            return {
              openWorkspacebar(value) { calls.push(["open", value]); },
              closeWorkspacebar() { calls.push(["close"]); },
              setWorkspacebar(width) { calls.push(["width", width]); },
            };
          }
          return undefined;
        },
      };
      return { ctx, calls };
    };
    const GLOBAL_KEY = "dsh.workspace-region.v1.global";

    const storage = makeStorage({
      "dsh.workspace-region.v1.ws-a": JSON.stringify({ shown: true, width: 600, tabs: { instances: [] } }),
      "dsh.workspace-region.v1.ws-b": JSON.stringify({ shown: false, width: 480, tabs: { instances: [] } }),
    });
    const shell = loadShell(storage);
    const state = { sessionId: "s-a" };
    const first = makeCtx(state);
    shell.rebind(first.ctx);
    if (shell.regionSource.getSnapshot().shown !== true) {
      throw new Error(`initial global shown not resolved: ${JSON.stringify(shell.regionSource.getSnapshot())}`);
    }
    if (storage.getItem(GLOBAL_KEY) !== JSON.stringify({ shown: true })) {
      throw new Error(`legacy shown not seeded into global key: ${storage.getItem(GLOBAL_KEY)}`);
    }
    if (!first.calls.some((call) => call[0] === "open")) {
      throw new Error(`initial open not reported: ${JSON.stringify(first.calls)}`);
    }
    first.calls.length = 0;

    state.sessionId = "s-b";
    shell.rebind(first.ctx);
    const regionB = shell.regionSource.getSnapshot();
    if (regionB.workspaceId !== "ws-b" || regionB.shown !== true || regionB.width !== 480) {
      throw new Error(`workspace switch lost global shown / width: ${JSON.stringify(regionB)}`);
    }
    if (first.calls.some((call) => call[0] === "close")) {
      throw new Error(`workspace switch collapsed the global sidebar: ${JSON.stringify(first.calls)}`);
    }
    if (!first.calls.some((call) => call[0] === "width" && call[1] === 480)) {
      throw new Error(`workspace width not applied on switch: ${JSON.stringify(first.calls)}`);
    }
    first.calls.length = 0;

    shell.toggleRegion(first.ctx, false);
    if (storage.getItem(GLOBAL_KEY) !== JSON.stringify({ shown: false })) {
      throw new Error(`global shown=false not persisted: ${storage.getItem(GLOBAL_KEY)}`);
    }
    if (shell.regionSource.getSnapshot().shown !== false) throw new Error("toggle off did not update region");
    if (!first.calls.some((call) => call[0] === "close")) {
      throw new Error(`toggle off did not close layout: ${JSON.stringify(first.calls)}`);
    }
    first.calls.length = 0;

    state.sessionId = "s-a";
    shell.rebind(first.ctx);
    const regionA = shell.regionSource.getSnapshot();
    if (regionA.workspaceId !== "ws-a" || regionA.shown !== false) {
      throw new Error(`global off overridden by legacy workspace shown: ${JSON.stringify(regionA)}`);
    }
    if (first.calls.some((call) => call[0] === "open")) {
      throw new Error(`workspace switch re-opened despite global off: ${JSON.stringify(first.calls)}`);
    }

    shell.toggleRegion(first.ctx, true);
    if (storage.getItem(GLOBAL_KEY) !== JSON.stringify({ shown: true })) {
      throw new Error(`global shown=true not persisted: ${storage.getItem(GLOBAL_KEY)}`);
    }
    if (shell.regionSource.getSnapshot().shown !== true) throw new Error("toggle on did not update region");
    if (!first.calls.some((call) => call[0] === "open")) {
      throw new Error(`toggle on did not open layout: ${JSON.stringify(first.calls)}`);
    }

    const storage2 = makeStorage({
      "dsh.workspace-region.v1.ws-a": JSON.stringify({ shown: true, width: 600 }),
      [GLOBAL_KEY]: JSON.stringify({ shown: false }),
    });
    const shell2 = loadShell(storage2);
    const second = makeCtx({ sessionId: "s-a" });
    shell2.rebind(second.ctx);
    if (shell2.regionSource.getSnapshot().shown !== false || second.calls.some((call) => call[0] === "open")) {
      throw new Error(`existing global off must win over legacy workspace shown: ${JSON.stringify(second.calls)}`);
    }
  });

  await check("recent-sessions switches pin the fourth region to its current workspace", async () => {
    const source = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
    const makeStorage = (initial) => {
      const map = new Map(Object.entries(initial || {}));
      return {
        getItem(key) { return map.has(key) ? map.get(key) : null; },
        setItem(key, value) { map.set(key, String(value)); },
        removeItem(key) { map.delete(key); },
      };
    };
    const storage = makeStorage({
      "dsh.workspace-region.v1.global": JSON.stringify({ shown: true }),
      "dsh.workspace-region.v1.ws-a": JSON.stringify({ width: 600, tabs: { instances: [] } }),
      "dsh.workspace-region.v1.ws-b": JSON.stringify({ width: 480, tabs: { instances: [] } }),
    });
    const listeners = new Map();
    const document = {
      addEventListener(type, fn) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type) || [];
        listeners.set(type, list.filter((item) => item !== fn));
      },
      dispatch(type, event) {
        for (const fn of (listeners.get(type) || []).slice()) fn(event);
      },
    };
    const rowEvent = (key) => ({
      key,
      target: { closest: (selector) => (selector.includes(".drs-list [role='treeitem']") ? {} : null) },
    });
    const blankEvent = { target: { closest: () => null } };
    let definition = null;
    const fakeReact = {
      createElement() { return null; },
      useEffect() {},
      useRef(value) { return { current: value }; },
      useState(value) { return [value, () => {}]; },
      Component: class FakeComponent { constructor(props) { this.props = props; this.state = {}; } },
      Fragment: "Fragment",
    };
    vm.runInNewContext(
      source,
      {
        window: {
          __ModuleLoader__: { load(def) { definition = def; } },
          addEventListener() {},
          removeEventListener() {},
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          innerWidth: 1280,
          innerHeight: 800,
          matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
        },
        document,
        navigator: {},
        location: { href: "http://" + loopbackV4 + "/" },
        localStorage: storage,
        console,
        URL,
        Promise,
        Date,
        Math,
        JSON,
      },
      { filename: "shell-client.js" },
    );
    if (!definition || typeof definition.factory !== "function") throw new Error("shell module definition missing");
    const mod = definition.factory(() => fakeReact);
    const shell = mod.__test;
    const apply = mod.apply;
    const workspaces = [
      { workspaceId: "ws-a", title: "Alpha", path: "C:/ws/a", sessionIds: ["s-a"] },
      { workspaceId: "ws-b", title: "Beta", path: "C:/ws/b", sessionIds: ["s-b"] },
      { workspaceId: "ws-c", title: "Gamma", path: "C:/ws/c", sessionIds: ["s-c"] },
    ];
    const state = { sessionId: "s-a" };
    const calls = [];
    const disposers = [];
    const ctx = {
      slots: { inject() {} },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === "function") disposers.push(dispose);
      },
      get(name) {
        if (name === "uiSession") {
          return { adapter: { current: { getSnapshot: () => ({ key: state.sessionId }), subscribe: () => () => {} } } };
        }
        if (name === "workspaces") {
          return { list: { getSnapshot: () => ({ items: workspaces }), subscribe: () => () => {} } };
        }
        if (name === "layout") {
          return {
            openWorkspacebar(value) { calls.push(["open", value]); },
            closeWorkspacebar() { calls.push(["close"]); },
            setWorkspacebar(width) { calls.push(["width", width]); },
          };
        }
        return undefined;
      },
    };
    apply(ctx);
    const initial = shell.regionSource.getSnapshot();
    if (initial.workspaceId !== "ws-a" || initial.width !== 600 || shell.regionSource.getSnapshot().shown !== true) {
      throw new Error(`initial region wrong: ${JSON.stringify(initial)}`);
    }
    calls.length = 0;

    document.dispatch("click", rowEvent(undefined));
    state.sessionId = "s-b";
    shell.rebind(ctx);
    const pinned = shell.regionSource.getSnapshot();
    if (pinned.workspaceId !== "ws-a" || pinned.workspacePath !== "C:/ws/a" || pinned.width !== 600 ||
        pinned.activeSessionId !== "s-a") {
      throw new Error(`recent click switched fourth region: ${JSON.stringify(pinned)}`);
    }
    if (calls.some((call) => call[0] !== "width" || call[1] !== 600)) {
      throw new Error(`recent click changed layout: ${JSON.stringify(calls)}`);
    }

    // The foreign pin survives unrelated activity (recentClickAt expires/resets),
    // and keyboard activation of recent rows follows the same rule.
    document.dispatch("click", blankEvent);
    shell.rebind(ctx);
    if (shell.regionSource.getSnapshot().workspaceId !== "ws-a") {
      throw new Error("recent-session pin dropped after unrelated rebind");
    }
    document.dispatch("keydown", rowEvent("Enter"));
    state.sessionId = "s-c";
    shell.rebind(ctx);
    if (shell.regionSource.getSnapshot().workspaceId !== "ws-a") {
      throw new Error("keyboard recent switch switched fourth region");
    }

    // Normal workspace navigation still updates the fourth region and width.
    calls.length = 0;
    document.dispatch("click", blankEvent);
    state.sessionId = "s-b";
    shell.rebind(ctx);
    const switched = shell.regionSource.getSnapshot();
    if (switched.workspaceId !== "ws-b" || switched.workspacePath !== "C:/ws/b" || switched.width !== 480) {
      throw new Error(`normal workspace switch blocked: ${JSON.stringify(switched)}`);
    }
    if (!calls.some((call) => call[0] === "width" && call[1] === 480)) {
      throw new Error(`normal workspace width not applied: ${JSON.stringify(calls)}`);
    }
    while (disposers.length > 0) disposers.pop()();
    if ((listeners.get("click") || []).length !== 0 || (listeners.get("keydown") || []).length !== 0) {
      throw new Error("recent-sessions listeners not disposed");
    }
  });

  await check("float core validates rows/rects, persists per workspace and completes detach/dock protocol", async () => {
    const source = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
    const storageMap = new Map();
    const storage = {
      getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null; },
      setItem(key, value) { storageMap.set(key, String(value)); },
      removeItem(key) { storageMap.delete(key); },
    };
    let definition = null;
    const fakeReact = {
      createElement() { return null; },
      useEffect() {},
      useRef(value) { return { current: value }; },
      useState(value) { return [value, () => {}]; },
      Component: class FakeComponent { constructor(props) { this.props = props; this.state = {}; } },
      Fragment: "Fragment",
    };
    vm.runInNewContext(
      source,
      {
        window: {
          __ModuleLoader__: { load(def) { definition = def; } },
          addEventListener() {},
          removeEventListener() {},
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          innerWidth: 1024,
          innerHeight: 768,
          matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
        },
        document: {},
        navigator: {},
        location: { href: "http://" + loopbackV4 + "/" },
        localStorage: storage,
        console,
        URL,
        Promise,
        Date,
        Math,
        JSON,
      },
      { filename: "shell-client.js" },
    );
    if (!definition || typeof definition.factory !== "function") throw new Error("shell module definition missing");
    const mod = definition.factory(() => fakeReact);
    const shell = mod.__test;
    const float = shell.float;

    if (float.FLOATS_PREFIX !== "dsh.workspace-region.v1.floats.") {
      throw new Error(`float prefix changed: ${float.FLOATS_PREFIX}`);
    }
    if (float.normalizeFloatRow(null) !== null || float.normalizeFloatRow({}) !== null) {
      throw new Error("empty float rows must be rejected");
    }
    if (float.normalizeFloatRow({ path: "/tmp/a.txt", external: true }) !== null) {
      throw new Error("external float rows must carry a token");
    }
    const internalRow = float.normalizeFloatRow({ path: "C:/ws/src/a.txt", cursorLine: 4.8 });
    if (
      !internalRow ||
      internalRow.key !== "file:C:/ws/src/a.txt" ||
      internalRow.name !== "a.txt" ||
      internalRow.cursorLine !== 4 ||
      internalRow.external !== false
    ) {
      throw new Error(`internal float row mismatch: ${JSON.stringify(internalRow)}`);
    }
    const externalRow = float.normalizeFloatRow({ path: "/tmp/x.txt", external: true, token: "ext-token", key: "custom-key" });
    if (!externalRow || externalRow.token !== "ext-token" || externalRow.key !== "custom-key") {
      throw new Error(`external float row mismatch: ${JSON.stringify(externalRow)}`);
    }
    const smallRect = float.normalizeFloatRect({ x: 1.6, y: 2.2, width: 10, height: 20 });
    if (!smallRect || smallRect.x !== 2 || smallRect.y !== 2 || smallRect.width !== 320 || smallRect.height !== 220) {
      throw new Error(`float rect min-size normalization mismatch: ${JSON.stringify(smallRect)}`);
    }
    if (float.normalizeFloatDraft({ draft: "a" }) !== null) throw new Error("draft without baseline must be rejected");
    const dirtyDraft = float.normalizeFloatDraft({ draft: "b", baselineText: "a", baselineMtime: 7 });
    if (!dirtyDraft || dirtyDraft.editing !== true || dirtyDraft.dirty !== true || dirtyDraft.baselineMtime !== 7) {
      throw new Error(`dirty draft mismatch: ${JSON.stringify(dirtyDraft)}`);
    }
    const cleanDraft = float.normalizeFloatDraft({ draft: "a", baselineText: "a" });
    if (!cleanDraft || cleanDraft.editing !== false || cleanDraft.dirty !== false) {
      throw new Error(`clean draft mismatch: ${JSON.stringify(cleanDraft)}`);
    }

    const area = { top: 40, width: 1000, height: 700 };
    const fitted = float.fitFloatRect({ x: 900, y: 650, width: 600, height: 440 }, area);
    if (fitted.x !== 400 || fitted.y !== 260 || fitted.width !== 600 || fitted.height !== 440) {
      throw new Error(`fitFloatRect clamp mismatch: ${JSON.stringify(fitted)}`);
    }
    const expanded = float.fitFloatRect({ x: -20, y: 0, width: 100, height: 100 }, area);
    if (expanded.x !== 0 || expanded.y !== 40 || expanded.width !== 320 || expanded.height !== 220) {
      throw new Error(`fitFloatRect expansion mismatch: ${JSON.stringify(expanded)}`);
    }
    const moved = float.moveFloatRect({ x: 100, y: 100, width: 400, height: 300 }, 50, -80, area);
    if (moved.x !== 150 || moved.y !== 40 || moved.width !== 400 || moved.height !== 300) {
      throw new Error(`moveFloatRect clamp mismatch: ${JSON.stringify(moved)}`);
    }
    const resizedSe = float.resizeFloatRect({ x: 500, y: 300, width: 300, height: 250 }, "se", 300, 300, area);
    if (resizedSe.x !== 500 || resizedSe.y !== 300 || resizedSe.width !== 500 || resizedSe.height !== 400) {
      throw new Error(`resizeFloatRect se mismatch: ${JSON.stringify(resizedSe)}`);
    }
    const resizedNw = float.resizeFloatRect({ x: 500, y: 300, width: 300, height: 250 }, "nw", -500, -500, area);
    if (resizedNw.x !== 0 || resizedNw.y !== 40 || resizedNw.width !== 800 || resizedNw.height !== 510) {
      throw new Error(`resizeFloatRect nw mismatch: ${JSON.stringify(resizedNw)}`);
    }
    const fresh = float.newFloatRect(area, [], null);
    if (
      fresh.width < 320 ||
      fresh.height < 220 ||
      fresh.x < 0 ||
      fresh.y < 40 ||
      fresh.x + fresh.width > 1000 ||
      fresh.y + fresh.height > 700
    ) {
      throw new Error(`newFloatRect out of bounds: ${JSON.stringify(fresh)}`);
    }
    const cascaded = float.newFloatRect(area, [{}, {}, {}], null);
    if (cascaded.x !== fresh.x + 72 || cascaded.y !== fresh.y + 72) {
      throw new Error(`newFloatRect cascade mismatch: ${JSON.stringify({ fresh, cascaded })}`);
    }
    const dropped = float.newFloatRect(area, [], { x: 700, y: 600 });
    if (dropped.x !== 450 || dropped.y !== 291) {
      throw new Error(`newFloatRect drop mismatch: ${JSON.stringify(dropped)}`);
    }

    // Corrupt / foreign storage entries are dropped; valid records stay isolated.
    storage.setItem(float.FLOATS_PREFIX + "ws-c", "{bad json");
    if (float.readWorkspaceFloats("ws-c").length !== 0) throw new Error("corrupt float storage must read as empty");
    storage.setItem(
      float.FLOATS_PREFIX + "ws-c",
      JSON.stringify({
        version: 1,
        floats: [
          { id: "foreign", workspaceId: "ws-other", row: { path: "C:/other.txt" }, rect: { x: 0, y: 0, width: 400, height: 300 } },
          { id: "kept", workspaceId: "ws-c", row: { path: "C:/c.txt" }, rect: { x: 10, y: 20, width: 420, height: 310 } },
        ],
      }),
    );
    const kept = float.readWorkspaceFloats("ws-c");
    if (kept.length !== 1 || kept[0].id !== "kept" || kept[0].row.name !== "c.txt") {
      throw new Error(`workspace float isolation mismatch: ${JSON.stringify(kept)}`);
    }

    shell.regionSource.set({
      ...shell.regionSource.getSnapshot(),
      workspaceId: "ws-a",
      workspaceTitle: "Alpha",
      workspacePath: "C:/ws/a",
      activeSessionId: "s-a",
      shown: true,
      forkPresent: true,
    });
    float.syncFloatsForWorkspace("ws-a");
    if (float.ensureFloatsLoaded("ws-a").length !== 0) throw new Error("fresh workspace should start with no floats");

    const posts = [];
    const postBack = (type, payload) => { posts.push([type, payload]); };
    float.handleMainFloatMessage(
      { type: "wsr:float-detach-request", requestId: "bad-ws", workspaceId: "ws-b", row: { path: "C:/ws/b.txt" } },
      postBack,
    );
    if (posts.length !== 1 || posts[0][0] !== "wsr:float-detach-rejected" || posts[0][1].requestId !== "bad-ws" || posts[0][1].error !== "invalid") {
      throw new Error(`foreign workspace detach not rejected: ${JSON.stringify(posts)}`);
    }
    posts.length = 0;
    float.handleMainFloatMessage(
      { type: "wsr:float-detach-request", requestId: "bad-row", workspaceId: "ws-a", row: {} },
      postBack,
    );
    if (posts.length !== 1 || posts[0][0] !== "wsr:float-detach-rejected") {
      throw new Error(`invalid row detach not rejected: ${JSON.stringify(posts)}`);
    }
    posts.length = 0;

    float.handleMainFloatMessage(
      {
        type: "wsr:float-detach-request",
        requestId: "req-1",
        workspaceId: "ws-a",
        row: { path: "C:/ws/a.txt", cursorLine: 4 },
        draft: { editing: true, draft: "changed", baselineText: "base", baselineMtime: 7 },
        drop: { x: 620, y: 400 },
      },
      postBack,
    );
    if (posts.length !== 1 || posts[0][0] !== "wsr:float-detached") {
      throw new Error(`detach reply mismatch: ${JSON.stringify(posts)}`);
    }
    const firstId = posts[0][1].id;
    const firstRect = posts[0][1].rect;
    if (typeof firstId !== "string" || !firstId.startsWith("float-") || firstRect.x !== 364 || firstRect.y !== 328 || firstRect.width !== 512 || firstRect.height !== 440) {
      throw new Error(`detach record mismatch: ${JSON.stringify(posts[0][1])}`);
    }
    const initial = float.getFloatInitial(firstId);
    if (!initial || initial.draft !== "changed" || initial.dirty !== true || initial.baselineMtime !== 7) {
      throw new Error(`initial draft payload mismatch: ${JSON.stringify(initial)}`);
    }
    const rawStored = storage.getItem(float.FLOATS_PREFIX + "ws-a");
    const stored = JSON.parse(rawStored);
    if (
      stored.version !== 1 ||
      stored.floats.length !== 1 ||
      stored.floats[0].id !== firstId ||
      stored.floats[0].row.name !== "a.txt" ||
      stored.floats[0].row.cursorLine !== 4
    ) {
      throw new Error(`persisted float record mismatch: ${rawStored}`);
    }
    if (rawStored.includes("changed") || rawStored.includes("baselineText")) {
      throw new Error(`float drafts must not be persisted: ${rawStored}`);
    }

    float.handleMainFloatMessage(
      {
        type: "wsr:float-detach-request",
        requestId: "req-2",
        workspaceId: "ws-a",
        row: { path: "C:/ws/b.txt" },
      },
      postBack,
    );
    const secondId = posts[1][1].id;
    if (secondId === firstId) throw new Error("second detach reused the first float id");
    if (storage.getItem(float.FLOATS_PREFIX + "ws-b") !== null) {
      throw new Error("detach must not write into another workspace's float key");
    }

    float.handleMainFloatMessage({ type: "wsr:float-drag-start", workspaceId: "ws-a", key: internalRow.key });
    if (float.floatDragSource.getSnapshot().active !== true) throw new Error("float drag start did not activate drag state");
    float.handleMainFloatMessage({ type: "wsr:float-drag-start", workspaceId: "ws-b", key: "other" });
    float.handleMainFloatMessage({ type: "wsr:float-drag-end", key: "other" });
    if (float.floatDragSource.getSnapshot().active !== true) throw new Error("foreign drag end cleared active drag");
    float.handleMainFloatMessage({ type: "wsr:float-drag-end", key: internalRow.key });
    if (float.floatDragSource.getSnapshot().active !== false) throw new Error("float drag end did not clear drag state");

    float.raiseFloatRecord("ws-a", firstId);
    const raised = JSON.parse(storage.getItem(float.FLOATS_PREFIX + "ws-a"));
    if (raised.floats.map((item) => item.id).join(",") !== `${secondId},${firstId}`) {
      throw new Error(`raiseFloatRecord order mismatch: ${JSON.stringify(raised.floats.map((item) => item.id))}`);
    }
    float.updateFloatRect("ws-a", firstId, { x: -100, y: -100, width: 10, height: 10 });
    const clamped = JSON.parse(storage.getItem(float.FLOATS_PREFIX + "ws-a")).floats.find((item) => item.id === firstId);
    if (!clamped || clamped.rect.x !== 0 || clamped.rect.y !== 0 || clamped.rect.width !== 320 || clamped.rect.height !== 220) {
      throw new Error(`updateFloatRect clamp/persist mismatch: ${JSON.stringify(clamped)}`);
    }

    const dockDraft = { editing: true, draft: "dock draft", baselineText: "base", dirty: true };
    float.dockFloatToMain(clamped, { row: { path: "C:/ws/a.txt" }, draft: dockDraft });
    if (float.getFloatInitial(firstId) !== null) throw new Error("dock did not clear the initial draft payload");
    const pendingRestore = float.takePendingFloatRestore("ws-a");
    if (
      !pendingRestore ||
      pendingRestore.workspaceId !== "ws-a" ||
      pendingRestore.row.name !== "a.txt" ||
      pendingRestore.draft.draft !== "dock draft" ||
      pendingRestore.draft.dirty !== true
    ) {
      throw new Error(`dock restore payload mismatch: ${JSON.stringify(pendingRestore)}`);
    }
    if (float.takePendingFloatRestore("ws-a") !== null) throw new Error("dock restore payload was not consumed");

    const remaining = JSON.parse(storage.getItem(float.FLOATS_PREFIX + "ws-a"));
    if (remaining.floats.length !== 1 || remaining.floats[0].id !== secondId) {
      throw new Error(`dock did not remove only the docked float: ${JSON.stringify(remaining)}`);
    }
    float.dockFloatToMain(remaining.floats[0], {});
    if (storage.getItem(float.FLOATS_PREFIX + "ws-a") !== null) {
      throw new Error("empty float list must remove the workspace float key");
    }

    float.floatAppearanceSource.set({ theme: "dark", resolvedTheme: "dark", lang: "en", locale: "en" });
    const context = float.buildFloatContext({ workspaceId: "ws-a" });
    if (
      context.workspaceId !== "ws-a" ||
      context.title !== "Alpha" ||
      context.workspacePath !== "C:/ws/a" ||
      context.activeSessionId !== "s-a" ||
      context.theme !== "dark" ||
      context.lang !== "en" ||
      context.floatMode !== true ||
      context.shown !== true
    ) {
      throw new Error(`buildFloatContext mismatch: ${JSON.stringify(context)}`);
    }

    float.publishDaemonEndpoint(
      { url: "http://" + loopbackV4 + ":4567", token: "daemon-secret", workspaces: [{ id: "ws-a" }] },
      "proxy",
    );
    const endpoint = float.endpointSource.getSnapshot();
    if (endpoint.status !== "ready" || endpoint.origin !== `http://${loopbackV4}:4567` || endpoint.container !== "proxy" || endpoint.token !== "daemon-secret") {
      throw new Error(`publishDaemonEndpoint mismatch: ${JSON.stringify(endpoint)}`);
    }
    const frameUrl = float.floatFrameUrl(endpoint);
    if (
      !frameUrl.startsWith(`http://${loopbackV4}:4567/?wsr_float=1`) ||
      frameUrl.includes("daemon-secret") ||
      frameUrl.includes("#access_token")
    ) {
      throw new Error(`floatFrameUrl must not carry the daemon token: ${frameUrl}`);
    }
  });

  await check("collectHostWorkspaces projects the registry and filters missing roots", async () => {
    const fakeCtx = {
      get(name) {
        if (name !== "workspaceRegistry") return undefined;
        return {
          list: () => [
            { id: "a", title: "Alpha", path: workspaceA },
            { id: "missing", title: "Gone", path: path.join(workspaceA, "missing") },
            { id: "b", path: workspaceB },
            { id: "a", title: "Dup", path: workspaceB },
            { id: "", title: "Empty", path: workspaceA },
          ],
        };
      },
    };
    const list = collectHostWorkspaces(fakeCtx);
    if (list.length !== 2) throw new Error(`expected 2 workspaces, got ${JSON.stringify(list)}`);
    if (list[0].id !== "a" || list[0].title !== "Alpha" || list[0].root !== workspaceA) {
      throw new Error(`first workspace mismatch: ${JSON.stringify(list[0])}`);
    }
    if (list[1].id !== "b" || list[1].title !== path.basename(workspaceB)) {
      throw new Error(`second workspace default title mismatch: ${JSON.stringify(list[1])}`);
    }
    if (collectHostWorkspaces({}).length !== 0) throw new Error("empty ctx must yield no workspaces");
  });

  let trusted = true;
  const workspaces = [
    { id: "wa", title: "Workspace A", path: workspaceA },
    { id: "wb", title: "Workspace B", path: workspaceB },
  ];
  const registered = new Map();
  const cleanups = [];
  const fakeCtx = {
    connection: { isTrustedRequest: () => trusted },
    webServer: {
      register(spec) {
        registered.set(spec.path, spec);
        return () => {};
      },
    },
    sessions: { get: () => undefined },
    get(name) {
      if (name === "workspaceRegistry") return { list: () => workspaces.slice(0, activeWorkspaceCount) };
      return undefined;
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") cleanups.push(disposer);
      return disposer;
    },
  };
  let activeWorkspaceCount = 1;
  plugin.apply(fakeCtx);

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://dsh.internal").pathname;
    let best = null;
    for (const [routePath, spec] of registered) {
      if (spec.kind === "exact") {
        if (pathname === routePath) {
          best = spec;
          break;
        }
      } else if (pathname === routePath || pathname.startsWith(`${routePath}/`)) {
        if (best === null || routePath.length > best.path.length) best = { ...spec, path: routePath };
      }
    }
    if (best === null) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    try {
      const result = best.handler(req, res);
      if (result && typeof result.catch === "function") result.catch(() => res.destroy());
    } catch {
      res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopbackV4, resolve);
  });
  const hostBase = `http://${loopbackV4}:${server.address().port}`;

  async function hostFetch(pathname, options = {}) {
    const init = {
      method: options.method || "GET",
      headers: options.headers || {},
      redirect: options.redirect || "follow",
    };
    if (options.body !== undefined) init.body = options.body;
    const response = await fetch(`${hostBase}${pathname}`, init);
    const text = await response.text();
    let json = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, text, json, headers: response.headers };
  }

  let first = null;
  try {
    await check("plugin registers only the thin daemon lifecycle route on the DSH Host", async () => {
      if (!registered.has("/workspace-region/daemon")) throw new Error("missing route /workspace-region/daemon");
      if (registered.get("/workspace-region/daemon").kind !== "prefix") {
        throw new Error("daemon lifecycle route should be a prefix route");
      }
      for (const retired of [
        "/workspace-region/bundle",
        "/workspace-region/fs",
        "/workspace-region/git",
        "/workspace-region/vcs",
        "/workspace-region/raw",
        "/workspace-region/res",
        "/workspace-region/clientlog",
      ]) {
        if (registered.has(retired)) throw new Error(`retired Host business route still registered: ${retired}`);
      }
      if (registered.size !== 1) {
        throw new Error(`expected only the daemon route on the DSH Host, got ${[...registered.keys()].join(", ")}`);
      }
    });

    await check("shell lifecycle route enforces the trust fence and methods", async () => {
      trusted = false;
      const denied = await hostFetch("/workspace-region/daemon/bootstrap");
      if (denied.status !== 403) throw new Error(`fence off should 403, got ${denied.status}`);
      trusted = true;
      const postBootstrap = await hostFetch("/workspace-region/daemon/bootstrap", { method: "POST" });
      if (postBootstrap.status !== 405) throw new Error(`POST bootstrap expected 405, got ${postBootstrap.status}`);
      const getRestart = await hostFetch("/workspace-region/daemon/restart");
      if (getRestart.status !== 405) throw new Error(`GET restart expected 405, got ${getRestart.status}`);
      const unknown = await hostFetch("/workspace-region/daemon/nope");
      if (unknown.status !== 404) throw new Error(`unknown action expected 404, got ${unknown.status}`);
    });

    await check("status is lazy and omits the token before any bootstrap", async () => {
      const status = await hostFetch("/workspace-region/daemon/status");
      if (status.status !== 200 || status.json?.ok !== true) throw new Error(status.text);
      if (status.json.state !== "idle") throw new Error(`expected idle, got ${JSON.stringify(status.json)}`);
      if ("token" in status.json) throw new Error("status leaked a token field");
      if (status.json.via !== "host") throw new Error("status missing via=host");
    });

    await check("bootstrap spawns an isolated daemon and returns url + token", async () => {
      const response = await hostFetch("/workspace-region/daemon/bootstrap");
      if (response.status !== 200 || response.json?.ok !== true) throw new Error(response.text);
      const payload = response.json;
      if (payload.via !== "host" || payload.state !== "ready") throw new Error(response.text);
      if (typeof payload.url !== "string" || !payload.url.startsWith("http://")) throw new Error("missing daemon url");
      if (typeof payload.token !== "string" || payload.token.length < 32) throw new Error("missing daemon token");
      if (payload.url.includes(payload.token)) throw new Error("token leaked into daemon url");
      if (payload.workspaces.length !== 1 || payload.workspaces[0].id !== "wa") {
        throw new Error(`workspaces mismatch: ${JSON.stringify(payload.workspaces)}`);
      }
      if (payload.pid === process.pid) throw new Error("daemon did not run in a separate process");
      first = payload;

      const status = await hostFetch("/workspace-region/daemon/status");
      if (status.status !== 200 || status.json.state !== "ready" || status.json.pid !== payload.pid) {
        throw new Error(`status mismatch: ${status.text}`);
      }
      if ("token" in status.json) throw new Error("status must not include token");

      const daemonBoot = await fetch(`${payload.url}/workspace-region/daemon/bootstrap`, {
        headers: { authorization: `Bearer ${payload.token}` },
      });
      const daemonPayload = await daemonBoot.json();
      if (daemonBoot.status !== 200 || daemonPayload.ok !== true || daemonPayload.workspaces?.[0]?.id !== "wa") {
        throw new Error(`daemon bootstrap failed: ${JSON.stringify(daemonPayload)}`);
      }
      const listed = await fetch(`${payload.url}/workspace-region/daemon/list`, {
        method: "POST",
        headers: { authorization: `Bearer ${payload.token}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "wa", path: "" }),
      });
      const listedPayload = await listed.json();
      if (listed.status !== 200 || !listedPayload.entries?.some((entry) => entry.name === "hello.txt")) {
        throw new Error(`daemon list failed: ${JSON.stringify(listedPayload)}`);
      }
    });

    await check("remote strategy returns a same-origin proxy base that forwards static UI, auth, body and NDJSON", async () => {
      const proxyBootstrap = await hostFetch("/workspace-region/daemon/bootstrap", {
        headers: { "x-wsr-strategy": "proxy" },
      });
      if (proxyBootstrap.status !== 200 || proxyBootstrap.json?.ok !== true) {
        throw new Error(`proxy bootstrap failed: ${proxyBootstrap.text}`);
      }
      if (
        proxyBootstrap.json.container !== "proxy" ||
        proxyBootstrap.json.url !== "/workspace-region/daemon/proxy"
      ) {
        throw new Error(`proxy bootstrap shape mismatch: ${proxyBootstrap.text}`);
      }
      const token = proxyBootstrap.json.token;
      if (typeof token !== "string" || token.length < 32) throw new Error("proxy bootstrap lost token");
      if (token !== first.token) throw new Error("proxy bootstrap unexpectedly rotated the live daemon token");

      const shell = await hostFetch("/workspace-region/daemon/proxy/");
      if (shell.status !== 200 || !shell.text.includes("assets/api.js")) {
        throw new Error(`proxied static shell failed: ${shell.status}`);
      }
      if (!String(shell.headers.get("content-security-policy") || "").includes("script-src 'self'")) {
        throw new Error("proxied shell lost CSP");
      }
      const apiAsset = await hostFetch("/workspace-region/daemon/proxy/assets/api.js");
      if (apiAsset.status !== 200 || !apiAsset.text.includes("detectBasePath")) {
        throw new Error(`proxied asset failed: ${apiAsset.status}`);
      }
      const chunk = await hostFetch("/workspace-region/daemon/proxy/workspace-region/bundle/markdown.js");
      if (chunk.status !== 200 || !chunk.text.includes("renderMarkdown")) {
        throw new Error(`proxied bundle failed: ${chunk.status}`);
      }
      const health = await hostFetch("/workspace-region/daemon/proxy/workspace-region/daemon/health", {
        headers: { authorization: `Bearer ${token}` },
      });
      if (health.status !== 200 || health.json?.ok !== true) {
        throw new Error(`proxied bearer health failed: ${health.text}`);
      }
      const cookieHealth = await hostFetch("/workspace-region/daemon/proxy/workspace-region/daemon/health", {
        headers: { cookie: `dsh_session=secret; wsr_token=${encodeURIComponent(token)}` },
      });
      if (cookieHealth.status !== 200 || cookieHealth.json?.ok !== true) {
        throw new Error(`proxied cookie health failed: ${cookieHealth.text}`);
      }
      const wrongCookie = await hostFetch("/workspace-region/daemon/proxy/workspace-region/daemon/health", {
        headers: { cookie: "wsr_token=wrong-token" },
      });
      if (wrongCookie.status !== 403) throw new Error(`wrong proxy cookie expected 403, got ${wrongCookie.status}`);

      const listed = await hostFetch("/workspace-region/daemon/proxy/workspace-region/daemon/list", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "wa", path: "" }),
      });
      if (listed.status !== 200 || !listed.json?.entries?.some((entry) => entry.name === "hello.txt")) {
        throw new Error(`proxied POST body failed: ${listed.status} ${listed.text}`);
      }
      const watchController = new AbortController();
      const watchTimer = setTimeout(() => watchController.abort(), 5000);
      try {
        const watch = await fetch(
          `${hostBase}/workspace-region/daemon/proxy/workspace-region/daemon/watch?sessionId=wa&path=`,
          { headers: { authorization: `Bearer ${token}` }, signal: watchController.signal },
        );
        if (watch.status !== 200 || watch.body === null) {
          throw new Error(`proxied NDJSON stream failed: ${watch.status}`);
        }
        const reader = watch.body.getReader();
        const first = await reader.read();
        const frameText = new TextDecoder("utf-8").decode(first.value || new Uint8Array());
        if (!frameText.includes('"kind":"ready"')) {
          throw new Error(`proxied NDJSON frame mismatch: ${frameText.slice(0, 200)}`);
        }
        await reader.cancel().catch(() => {});
      } finally {
        clearTimeout(watchTimer);
        watchController.abort();
      }
      const redirect = await hostFetch("/workspace-region/daemon/proxy", { redirect: "manual" });
      if (redirect.status !== 308 || redirect.headers.get("location") !== "/workspace-region/daemon/proxy/") {
        throw new Error(`proxy base should redirect to trailing slash: ${redirect.status}`);
      }
      const badMethod = await hostFetch("/workspace-region/daemon/proxy/workspace-region/daemon/health", {
        method: "PUT",
      });
      if (badMethod.status !== 405) throw new Error(`proxy PUT expected 405, got ${badMethod.status}`);
    });

    await check("workspace registry change restarts the daemon with the new workspace set", async () => {
      activeWorkspaceCount = 2;
      const response = await hostFetch("/workspace-region/daemon/bootstrap");
      if (response.status !== 200 || response.json?.ok !== true) throw new Error(response.text);
      const payload = response.json;
      if (payload.workspaces.length !== 2) throw new Error(`expected 2 workspaces, got ${payload.workspaces.length}`);
      if (payload.pid === first.pid) throw new Error("workspace change did not restart the daemon");
      if (payload.token === first.token) throw new Error("restart reused the old token");
      if (!(await waitForPidGone(first.pid))) throw new Error(`old daemon pid ${first.pid} still alive`);
      first = payload;
    });

    await check("restart endpoint spawns a fresh child and shutdown stops it", async () => {
      const restarted = await hostFetch("/workspace-region/daemon/restart", { method: "POST" });
      if (restarted.status !== 200 || restarted.json?.ok !== true) throw new Error(restarted.text);
      const next = restarted.json;
      if (next.pid === first.pid || next.token === first.token) throw new Error("restart did not rotate child/token");
      if (!(await waitForPidGone(first.pid))) throw new Error("previous daemon still alive after restart");
      first = next;

      const shutdown = await hostFetch("/workspace-region/daemon/shutdown", { method: "POST" });
      if (shutdown.status !== 200 || shutdown.json?.state !== "stopped") throw new Error(shutdown.text);
      if ("token" in shutdown.json) throw new Error("shutdown payload leaked token");
      if (!(await waitForPidGone(first.pid))) throw new Error("daemon pid still alive after shutdown");
      const after = await hostFetch("/workspace-region/daemon/status");
      if (after.json?.state !== "stopped") throw new Error(`status after shutdown: ${after.text}`);
      const again = await hostFetch("/workspace-region/daemon/bootstrap");
      if (again.status !== 200 || again.json?.state !== "ready" || again.json.workspaces.length !== 2) {
        throw new Error(`lazy restart after shutdown failed: ${again.text}`);
      }
      first = again.json;
    });

    await check("disposing the plugin stops its daemon child", async () => {
      const pid = first.pid;
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          /* best effort */
        }
      }
      if (!(await waitForPidGone(pid, 6000))) throw new Error(`daemon ${pid} survived plugin disposal`);
    });
  } finally {
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  await check("manager passes the token via stdin, never argv, and forwards resolved --rg", async () => {
    const fixedToken = `wsr-manager-${randomBytes(12).toString("hex")}`;
    const observed = [];
    const manager = createDaemonManager({
      workspacesProvider: () => [{ id: "w1", title: "W1", root: workspaceA }],
      tokenGenerator: () => fixedToken,
      resolveRipgrep: () => (hasRg ? rgPath : undefined),
      spawnImpl: (command, args, options) => {
        observed.push({ command, args: args.slice(), options });
        return spawn(command, args, options);
      },
      startupTimeoutMs: 10000,
    });
    try {
      const info = await manager.bootstrap(`${loopbackV4}:1`);
      if (info.state !== "ready") throw new Error(`manager bootstrap failed: ${JSON.stringify(info)}`);
      if (observed.length !== 1) throw new Error(`expected one spawn, got ${observed.length}`);
      const argsText = observed[0].args.join(" ");
      if (argsText.includes(fixedToken)) throw new Error("token leaked into daemon argv");
      for (const expected of ["--token-stdin", "--exit-on-stdin-end", "--port 0"]) {
        if (!observed[0].args.includes("--port") || argsText.indexOf(expected) === -1) {
          throw new Error(`missing ${expected} in ${JSON.stringify(observed[0].args)}`);
        }
      }
      if (hasRg) {
        const rgAt = observed[0].args.indexOf("--rg");
        if (rgAt === -1 || observed[0].args[rgAt + 1] !== rgPath) {
          throw new Error("resolved ripgrep path was not forwarded via --rg");
        }
      }
      const status = await manager.status();
      if ("token" in status) throw new Error("manager status leaked token");
    } finally {
      await manager.stop().catch(() => {});
    }
  });

  if (hasRg) {
    await check("daemon CLI accepts --rg without env and rejects a missing executable", async () => {
      const root = tempDir("wsr-p3-cli-");
      writeFileSync(path.join(root, "search.txt"), "cli needle line\n");
      const token = `wsr-p3-cli-${randomBytes(8).toString("hex")}`;
      const env = { ...process.env };
      delete env.DSH_WORKSPACE_REGION_RG;
      const child = spawn(
        process.execPath,
        [
          daemonEntry,
          "--workspace",
          `cli=${root}`,
          "--port",
          "0",
          "--token-stdin",
          "--exit-on-stdin-end",
          "--rg",
          rgPath,
        ],
        { cwd: repoRoot, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      try {
        child.stdin.write(`${JSON.stringify({ type: "init", token })}\n`);
        const ready = await waitForReady(child);
        if (ready.type !== "ready" || ready.token !== token) throw new Error("CLI ready handshake failed");
        const response = await fetch(
          `${ready.url}/workspace-region/res/names?sessionId=cli&q=${encodeURIComponent("search")}&gitignore=1`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        const text = await response.text();
        if (response.status !== 200 || !text.includes("search.txt")) {
          throw new Error(`--rg name search failed: ${response.status} ${text.slice(0, 300)}`);
        }
        child.stdin.end();
        const code = await waitForExit(child, 5000);
        if (code !== 0) throw new Error(`CLI exit code ${String(code)}`);
      } finally {
        if (child.exitCode === null) child.kill();
      }

      const missingRg = spawnSync(
        process.execPath,
        [daemonEntry, "--workspace", `cli=${root}`, "--rg", path.join(root, "no-such-rg.exe")],
        { cwd: repoRoot, encoding: "utf8", windowsHide: true, timeout: 10000 },
      );
      if (missingRg.status !== 2 || !String(missingRg.stderr).includes("does not exist")) {
        throw new Error(`missing --rg expected exit 2: status=${String(missingRg.status)} stderr=${missingRg.stderr}`);
      }
    });
  } else {
    console.log(`SKIP  daemon CLI --rg search (vendored ripgrep missing: ${rgPath})`);
  }
} finally {
  for (const dir of tempDirs) removeDir(dir);
}

console.log(`\n== phase3-smoke: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
