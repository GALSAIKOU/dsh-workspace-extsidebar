/**
 * Standalone UI browser smoke (L2 Phase 2).
 *
 * Drives the daemon-served standalone workbench in a real headless Chromium
 * (Edge or Chrome) over CDP from an isolated temp profile:
 *  - fragment token handshake + React standalone boot
 *  - file tree lazy listing, text viewer, editor save
 *  - streamed content search + workspace replace (when packaged ripgrep exists)
 *  - directory watch auto-refresh, image raw subresource, external path tab
 *  - markdown lazy chunk preview + source toggle, large-file virtual window
 *  - settings theme/locale/auto-save toggle, unsaved-close guard
 *  - changes view git diff/stage round-trip, Git history/detail/graph
 *  - tasks/terminal placeholders + zero runtime console errors
 *
 * No DSH process, no real DSH home and no user profile are touched: every
 * fixture lives in OS temp dirs and all processes are killed by the unique
 * temp profile marker / stdin close in finally. If no Chromium-based browser
 * is installed the test prints SKIP and exits 0 (matching daemon-smoke's
 * optional git/ripgrep branches).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginDir = path.join(repoRoot, "packages", "dsh-workspace-extsidebar");
const daemonEntry = path.join(pluginDir, "daemon", "main.js");
const evidenceDir = path.join(repoRoot, "tmp", "evidence", "l2-phase2");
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

function parseFrames(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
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

let passed = 0;
let failed = 0;
const tempDirs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function removeTempDir(dir) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      /* profile locks briefly outlive the kill on Windows */
    }
  }
}

async function run() {
  const browserExe = findBrowser();
  if (!browserExe) {
    console.log("SKIP  standalone UI browser smoke (no Chromium-based browser found)");
    return 0;
  }

  const base = tempDir("wsr-ui-smoke-");
  const marker = path.basename(base);
  const workspace = path.join(base, "workspace");
  const logsDir = path.join(base, "logs");
  mkdirSync(path.join(workspace, "src", "nested"), { recursive: true });
  mkdirSync(path.join(workspace, "alpha", "beta", "gamma"), { recursive: true });
  writeFileSync(path.join(workspace, "alpha", "beta", "gamma", "leaf.txt"), "leaf content\n");
  writeFileSync(path.join(workspace, "hello.txt"), "alpha needle\nsecond line\n");
  writeFileSync(path.join(workspace, "src", "nested", "deep.txt"), "deep needle\n");
  writeFileSync(path.join(workspace, "plain.txt"), "one\ntwo\nthree\nfour\nfive\n");
  writeFileSync(
    path.join(workspace, "README.md"),
    [
      "# Standalone Guide",
      "",
      "Hello **markdown** and `code`.",
      "",
      "## Second Section",
      "",
      "```js",
      "const x = 1",
      "```",
      "",
      "```mermaid",
      "graph TD",
      "  A[Start] --> B[End]",
      "```",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "[safe](https://example.invalid/) and [bad](javascript:alert(1))",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "demo.html"),
    "<!doctype html><html><body><h1>Sandbox Demo</h1><script>document.documentElement.dataset.scriptRan = 'yes';</script></body></html>\n",
  );
  writeFileSync(
    path.join(workspace, "events.jsonl"),
    ['{"id":1,"name":"alpha"}', '{"id":2,"name":"beta"}', "not-json", "[1,2,3]", ""].join("\n"),
  );
  const jsonlRows = [];
  for (let index = 1; index <= 1200; index += 1) {
    jsonlRows.push(JSON.stringify({ id: index, name: `item ${String(index)}` }));
  }
  writeFileSync(path.join(workspace, "big.jsonl"), `${jsonlRows.join("\n")}\n`);
  const bigLines = [];
  for (let index = 1; index <= 2600; index += 1) {
    bigLines.push(`line ${String(index)} content ${"x".repeat(24)}`);
  }
  writeFileSync(path.join(workspace, "big-lines.txt"), `${bigLines.join("\n")}\n`);
  writeFileSync(path.join(workspace, "tracked.txt"), "tracked base\n");
  writeFileSync(path.join(workspace, "src", "app.txt"), "app base\n");
  writeFileSync(
    path.join(workspace, "picture.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlqR1sAAAAASUVORK5CYII=", "base64"),
  );
  const outsideFile = path.join(base, "outside.txt");
  writeFileSync(outsideFile, "outside content\n");

  const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
  if (hasGit) {
    execFileSync("git", ["-C", workspace, "init", "-q"], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", workspace, "config", "user.email", "test"], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", workspace, "config", "user.name", "test"], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", workspace, "add", "."], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", workspace, "commit", "-q", "-m", "initial fixture"], { windowsHide: true, stdio: "ignore" });
    writeFileSync(path.join(workspace, "history.txt"), "history file\n");
    execFileSync("git", ["-C", workspace, "add", "history.txt"], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", workspace, "commit", "-q", "-m", "second commit"], { windowsHide: true, stdio: "ignore" });
    writeFileSync(path.join(workspace, "src", "app.txt"), "app changed\n");
  }

  let daemon = null;
  let browser = null;
  let cdp = null;
  let sessionId;
  let proxyServer = null;
  let proxyBase = "";
  const proxyRequests = [];
  const proxySockets = new Set();
  const checks = [];
  const environment = {
    ...process.env,
    ...(hasRg ? { DSH_WORKSPACE_REGION_RG: rgPath } : {}),
  };

  const evaluate = async (expression) => {
    const result = await cdp.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluate failed");
    }
    return result.result?.value;
  };
  const waitFor = async (expression, label, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    for (;;) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
      await sleep(100);
    }
  };
  const click = async (selector) => {
    const ok = await evaluate(
      `(function(){ var el=document.querySelector(${JSON.stringify(selector)}); if(!el) return false; el.click(); return true; })()`,
    );
    if (!ok) throw new Error(`click target missing: ${selector}`);
  };
  const clickText = async (selector, text) => {
    const ok = await evaluate(
      `(function(){ var list=Array.from(document.querySelectorAll(${JSON.stringify(selector)})); var el=list.find(function(node){ return (node.textContent || "").includes(${JSON.stringify(text)}); }); if(!el) return false; el.click(); return true; })()`,
    );
    if (!ok) throw new Error(`clickText target missing: ${selector} :: ${text}`);
  };
  const setValue = async (selector, value) => {
    const ok = await evaluate(
      `(function(){
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, "value").set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`,
    );
    if (!ok) throw new Error(`setValue target missing: ${selector}`);
    await sleep(60);
  };
  const pressEnter = async (selector) => {
    const ok = await evaluate(
      `(function(){
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    if (!ok) throw new Error(`pressEnter target missing: ${selector}`);
  };
  const screenshot = async (name) => {
    mkdirSync(evidenceDir, { recursive: true });
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
    writeFileSync(path.join(evidenceDir, name), Buffer.from(shot.data, "base64"));
  };
  const check = async (name, fn) => {
    try {
      await fn();
      passed += 1;
      checks.push(name);
      console.log(`PASS  ${name}`);
    } catch (error) {
      failed += 1;
      checks.push(`FAIL ${name}`);
      console.log(`FAIL  ${name} :: ${error && error.stack ? error.stack : error}`);
      throw error;
    }
  };

  try {
    const token = `wsr-ui-${randomBytes(16).toString("hex")}`;
    daemon = spawn(
      process.execPath,
      [daemonEntry, "--workspace", `ui=${workspace}`, "--port", "0", "--token-stdin", "--exit-on-stdin-end", "--log-dir", logsDir],
      { cwd: repoRoot, env: environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    daemon.stdin.write(`${JSON.stringify({ type: "init", token })}\n`);
    const ready = await waitForReadyLine(daemon);
    if (ready.type !== "ready" || ready.token !== token) throw new Error("daemon stdin handshake failed");

    const { proxyDaemonRequest } = await import(
      pathToFileURL(path.join(pluginDir, "host", "daemon-proxy.js")).href
    );
    const PROXY_PREFIX = "/workspace-region/daemon/proxy";
    const proxyPort = await freePort();
    proxyBase = `http://${loopbackV4}:${proxyPort}`;
    proxyServer = http.createServer((req, res) => {
      const requestUrl = new URL(req.url ?? "/", "http://proxy.test");
      if (requestUrl.pathname === PROXY_PREFIX || requestUrl.pathname.startsWith(`${PROXY_PREFIX}/`)) {
        proxyRequests.push(requestUrl.pathname);
        if (requestUrl.pathname === PROXY_PREFIX) {
          res.writeHead(308, { location: `${PROXY_PREFIX}/${requestUrl.search}` });
          res.end();
          return;
        }
        const suffix = requestUrl.pathname.slice(PROXY_PREFIX.length) || "/";
        void proxyDaemonRequest(req, res, ready.url, suffix, requestUrl.search);
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: { code: "not-found", message: "not found" } }));
    });
    proxyServer.on("connection", (socket) => {
      proxySockets.add(socket);
      socket.on("close", () => proxySockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      proxyServer.once("error", reject);
      proxyServer.listen(proxyPort, loopbackV4, resolve);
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
    const attached = await cdp.send("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });
    sessionId = attached.sessionId;
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url: `${ready.url}/#access_token=${token}` }, sessionId);

    await waitFor(
      `document.getElementById("workspace") !== null && Array.from(document.querySelectorAll(".treeRow")).length > 0`,
      "boot + root tree",
    );

    await check("boot: React standalone UI, workspace select, root tree, token stripped", async () => {
      const boot = await evaluate(`({
        title: document.title,
        hasReact: typeof window.React,
        tokenStripped: location.hash === "",
        options: Array.from(document.querySelectorAll("#workspace option")).map(function(o){ return o.textContent; }),
        rows: Array.from(document.querySelectorAll(".treeRow")).map(function(b){ return b.textContent.trim(); }),
        status: document.getElementById("status")?.textContent || "",
        rootNodes: document.querySelectorAll("#appRoot *").length
      })`);
      if (boot.title !== "工作区工作台") throw new Error(`title=${boot.title}`);
      if (boot.hasReact !== "object") throw new Error("vendored React global missing");
      if (boot.tokenStripped !== true) throw new Error("access_token hash was not stripped");
      if (!boot.options.includes("workspace")) throw new Error(`workspace option mismatch: ${JSON.stringify(boot.options)}`);
      if (!boot.rows.some((text) => text.includes("src")) || !boot.rows.some((text) => text.includes("hello.txt"))) {
        throw new Error(`root tree rows mismatch: ${JSON.stringify(boot.rows)}`);
      }
      if (!boot.status.includes("已连接") && !boot.status.includes("已刷新")) throw new Error(`boot status: ${boot.status}`);
      if (boot.rootNodes < 40) throw new Error(`root render too small: ${boot.rootNodes}`);
    });

    await check("tree + viewer: lazy nested expand opens file preview with line metadata", async () => {
      await clickText(".treeRow", "src");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("nested"); })`,
        "src expand",
      );
      await clickText(".treeRow", "nested");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("deep.txt"); })`,
        "nested expand",
      );
      await clickText(".treeRow", "deep.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("deep needle") === true`, "deep.txt preview");
      const opened = await evaluate(`({
        title: document.getElementById("fileTitle")?.textContent || "",
        meta: document.getElementById("fileMeta")?.textContent || "",
        preview: document.getElementById("preview")?.textContent || ""
      })`);
      if (opened.title !== "deep.txt" || !opened.preview.includes("deep needle") || !opened.meta.includes("行")) {
        throw new Error(`nested file preview mismatch: ${JSON.stringify(opened)}`);
      }
    });

    await check("editor: edit, save, disk write, preview refresh", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("alpha needle") === true`, "hello preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "editor textarea");
      await setValue("#editor", "alpha edited needle\nsecond line\n");
      await click("#saveFile");
      await waitFor(
        `document.getElementById("editFile") !== null && document.getElementById("preview")?.textContent.includes("alpha edited needle") === true`,
        "saved preview",
      );
      if (readFileSync(path.join(workspace, "hello.txt"), "utf8") !== "alpha edited needle\nsecond line\n") {
        throw new Error("hello.txt disk content after save mismatch");
      }
      const meta = await evaluate(`document.getElementById("fileMeta")?.textContent || ""`);
      if (!meta.includes("行") || !meta.includes("已保存")) throw new Error(`saved metadata: ${meta}`);
    });

    if (hasRg) {
      await check("search: streamed content groups + highlighted hit opens file", async () => {
        await clickText(".wsr-modeBtn", "内容");
        await setValue("#searchInput", "needle");
        await click('button[aria-label="搜索"]');
        await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 2`, "content search groups");
        const state = await evaluate(`({
          groups: Array.from(document.querySelectorAll(".wsr-hitGroup")).map(function(g){ return g.textContent; }),
          marks: document.querySelectorAll(".wsr-hitMark").length,
          summary: document.querySelector(".wsr-searchSummary")?.textContent || ""
        })`);
        if (!state.groups.some((text) => text.includes("hello.txt")) || !state.groups.some((text) => text.includes("deep.txt"))) {
          throw new Error(`content search groups mismatch: ${JSON.stringify(state)}`);
        }
        if (state.marks < 1) throw new Error("content hit highlight missing");
        await click(".wsr-hitRow");
        await waitFor(
          `document.getElementById("fileTitle")?.textContent === "hello.txt" && document.getElementById("preview")?.textContent.includes("alpha edited needle") === true`,
          "hit opens file",
        );
      });

      await check("replace: confirmation dialog + streamed replace updates disk", async () => {
        await clickText(".wsr-replaceRow button", "展开 / 收起工作区替换");
        await waitFor(`document.querySelector(".wsr-replaceInput") !== null`, "replace input");
        await setValue(".wsr-replaceInput", "hay");
        await clickText(".wsr-replaceRow button", "全部替换");
        await waitFor(`document.querySelector(".wsr-dialog") !== null`, "replace confirm");
        await click(".wsr-dialog .wsr-btn-danger");
        await waitFor(`document.getElementById("status")?.textContent.includes("已在") === true`, "replace done status");
        const helloAfter = readFileSync(path.join(workspace, "hello.txt"), "utf8");
        const deepAfter = readFileSync(path.join(workspace, "src", "nested", "deep.txt"), "utf8");
        if (!helloAfter.includes("alpha edited hay") || !deepAfter.includes("deep hay")) {
          throw new Error(`replace disk mismatch: ${JSON.stringify({ helloAfter, deepAfter })}`);
        }
        await click('button[aria-label="清除搜索"]');
        await waitFor(`document.querySelector(".wsr-tree") !== null`, "tree restored");
      });
    } else {
      console.log("SKIP  search/replace UI checks (packaged ripgrep missing)");
    }

    await check("watch + image + external path tab", async () => {
      writeFileSync(path.join(workspace, "watched.txt"), "watched content\n");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("watched.txt"); })`,
        "watch refresh",
        6000,
      );
      await clickText(".treeRow", "picture.png");
      await waitFor(
        `document.querySelector("img.wsr-image") !== null && document.querySelector("img.wsr-image").naturalWidth > 0`,
        "image raw subresource",
      );
      await setValue("#searchInput", outsideFile);
      await pressEnter("#searchInput");
      await waitFor(
        `document.querySelector('.wsr-tab[data-external="true"]') !== null && document.getElementById("preview")?.textContent.includes("outside content") === true`,
        "external path tab",
      );
      if ((await evaluate(`document.getElementById("fileTitle")?.textContent || ""`)) !== "outside.txt") {
        throw new Error("external path title mismatch");
      }
    });

    await check("markdown preview + large file virtual window", async () => {
      await clickText(".treeRow", "README.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Standalone Guide"`, "markdown render");
      const markdown = await evaluate(`({
        strong: document.querySelector(".wsr-markdownBody strong")?.textContent || "",
        cell: document.querySelector(".wsr-markdownBody td")?.textContent || "",
        codeBlock: document.querySelector(".wsr-markdownBody pre.wsr-codeBlock code")?.textContent || "",
        unsafeLinks: Array.from(document.querySelectorAll(".wsr-markdownBody a")).filter(function(a){
          return (a.getAttribute("href") || "").toLowerCase().startsWith("javascript:");
        }).length
      })`);
      if (markdown.strong !== "markdown" || markdown.cell !== "1" || !markdown.codeBlock.includes("const x = 1")) {
        throw new Error(`markdown render mismatch: ${JSON.stringify(markdown)}`);
      }
      if (markdown.unsafeLinks !== 0) throw new Error("markdown sanitizer left a javascript href");
      if (
        !cdp.events.some(
          (message) =>
            message.method === "Network.responseReceived" &&
            message.params.response?.url?.includes("/workspace-region/bundle/markdown.js") &&
            message.params.response?.status === 200,
        )
      ) {
        throw new Error("markdown bundle chunk was not loaded");
      }
      await click("#toggleMarkdown");
      await waitFor(`document.querySelector(".wsr-code")?.textContent.includes("# Standalone Guide") === true`, "markdown source");
      await click("#toggleMarkdown");
      await waitFor(`document.querySelector(".wsr-markdownBody h1") !== null`, "markdown preview restored");

      await clickText(".treeRow", "big-lines.txt");
      await waitFor(
        `document.querySelector(".wsr-code[data-virtual='true']") !== null && (document.getElementById("fileMeta")?.textContent || "").includes("2600")`,
        "virtual preview",
      );
      const virtualRows = await evaluate(`document.querySelectorAll(".wsr-codeRow").length`);
      if (virtualRows >= 250) throw new Error(`large preview did not virtualize: rows=${virtualRows}`);
      await evaluate(
        `(function(){ var box=document.getElementById("preview"); box.scrollTop=box.scrollHeight; box.dispatchEvent(new Event("scroll")); return true; })()`,
      );
      await waitFor(`document.getElementById("preview")?.textContent.includes("line 2600 content") === true`, "virtual scroll tail");
    });

    await check("markdown TOC, mermaid runtime, in-document find", async () => {
      await clickText(".treeRow", "README.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1") !== null`, "markdown reopen");
      await click("#toggleToc");
      await waitFor(`document.querySelector(".wsr-toc") !== null`, "markdown TOC");
      const tocRows = await evaluate(
        `Array.from(document.querySelectorAll(".wsr-tocRow")).map(function(row){ return row.textContent; })`,
      );
      if (!tocRows.includes("Standalone Guide") || !tocRows.includes("Second Section")) {
        throw new Error(`markdown TOC mismatch: ${JSON.stringify(tocRows)}`);
      }
      await waitFor(
        `document.querySelector('[data-mermaid]') !== null && document.querySelector('[data-mermaid-rendered="true"] svg') !== null`,
        "mermaid render",
        20000,
      );
      if (
        !cdp.events.some(
          (message) =>
            message.method === "Network.responseReceived" &&
            message.params.response?.url?.includes("/workspace-region/bundle/mermaid.min.js") &&
            message.params.response?.status === 200,
        )
      ) {
        throw new Error("mermaid bundle chunk was not loaded");
      }
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "markdown find bar");
      await setValue(".wsr-findInput", "Hello");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "1/1"`, "markdown find count");
      const mdHighlight = await evaluate(`(
        (typeof CSS !== "undefined" && CSS.highlights && typeof CSS.highlights.has === "function" && CSS.highlights.has("wsr-md-find")) ||
        document.querySelectorAll(".wsr-mdHit").length > 0
      )`);
      if (mdHighlight !== true) throw new Error("markdown find highlight missing");
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findBar") === null`, "markdown find closed");
      await screenshot("standalone-ui-smoke-markdown.png");
    });

    await check("html sandbox preview + source toggle", async () => {
      await clickText(".treeRow", "demo.html");
      await waitFor(`document.querySelector(".wsr-htmlFrame") !== null`, "html sandbox frame");
      const html = await evaluate(`(function(){
        var frame = document.querySelector(".wsr-htmlFrame");
        return {
          sandbox: frame.getAttribute("sandbox") || "",
          srcdoc: frame.getAttribute("srcdoc") || "",
          findVisible: document.getElementById("toggleFind") !== null
        };
      })()`);
      if (html.sandbox !== "allow-scripts allow-popups allow-modals") {
        throw new Error(`html sandbox mismatch: ${html.sandbox}`);
      }
      if (
        html.sandbox.includes("allow-same-origin") ||
        html.sandbox.includes("allow-top-navigation")
      ) {
        throw new Error(`html sandbox too permissive: ${html.sandbox}`);
      }
      if (!html.srcdoc.includes("<h1>Sandbox Demo</h1>") || html.findVisible !== false) {
        throw new Error(`html preview mismatch: ${JSON.stringify(html)}`);
      }
      await click("#toggleHtml");
      await waitFor(`document.querySelector(".wsr-code")?.textContent.includes("<h1>Sandbox Demo</h1>") === true`, "html source");
      await click("#toggleHtml");
      await waitFor(`document.querySelector(".wsr-htmlFrame") !== null`, "html sandbox restored");
    });

    await check("jsonl viewer (rows, invalid line, find, editor, virtual window)", async () => {
      await clickText(".treeRow", "events.jsonl");
      await waitFor(`document.querySelectorAll(".wsr-jsonlRow").length >= 4`, "jsonl rows");
      const jsonl = await evaluate(`({
        rows: Array.from(document.querySelectorAll(".wsr-jsonlRow")).map(function(row){ return row.textContent; }),
        errors: document.querySelectorAll(".wsr-jsonlRowError").length
      })`);
      if (
        !jsonl.rows.some((text) => text.includes('name: "alpha"')) ||
        !jsonl.rows.some((text) => text.includes('name: "beta"')) ||
        !jsonl.rows.some((text) => text.includes("[3 items]")) ||
        jsonl.errors !== 1
      ) {
        throw new Error(`jsonl viewer mismatch: ${JSON.stringify(jsonl)}`);
      }
      await click("#toggleFind");
      await setValue(".wsr-findInput", "beta");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "1/1"`, "jsonl find");
      await click("#toggleFind");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "jsonl editor");
      if (!(await evaluate(`document.getElementById("editor").value.includes("alpha")`))) {
        throw new Error("jsonl editor did not load source text");
      }
      await click("#cancelEdit");
      await waitFor(`document.querySelector(".wsr-jsonl") !== null`, "jsonl preview restored");

      await clickText(".treeRow", "big.jsonl");
      await waitFor(`document.querySelector(".wsr-jsonl[data-virtual='true']") !== null`, "big jsonl virtual");
      const virtualRows = await evaluate(`document.querySelectorAll(".wsr-jsonlRow").length`);
      if (virtualRows >= 250) throw new Error(`jsonl did not virtualize: rows=${virtualRows}`);
      await evaluate(`(function(){
        var list = document.querySelector(".wsr-jsonl");
        list.scrollTop = list.scrollHeight;
        list.dispatchEvent(new Event("scroll"));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-jsonl")?.textContent.includes('name: "item 1200"') === true`, "big jsonl tail");
      await click("#toggleGoToLine");
      await setValue(".wsr-goToLineInput", "1100");
      await pressEnter(".wsr-goToLineInput");
      await waitFor(`document.querySelector(".wsr-jsonl")?.textContent.includes('name: "item 1100"') === true`, "jsonl go to line");
      await screenshot("standalone-ui-smoke-jsonl.png");
    });

    await check("in-file find, go-to-line, editor replace", async () => {
      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("five") === true`, "plain preview");
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "code find bar");
      await setValue(".wsr-findInput", "three");
      await waitFor(
        `document.querySelector(".wsr-findCount")?.textContent === "1/1" && document.querySelector(".wsr-findHitActive") !== null`,
        "code find highlight",
      );
      await click("#toggleFind");

      await clickText(".treeRow", "big-lines.txt");
      await waitFor(`document.querySelector(".wsr-code[data-virtual='true']") !== null`, "big lines reopen");
      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "go-to-line bar");
      await setValue(".wsr-goToLineInput", "2000");
      await pressEnter(".wsr-goToLineInput");
      await waitFor(
        `document.querySelector(".wsr-code")?.scrollTop > 30000 && document.querySelector(".wsr-code")?.textContent.includes("line 2000 content") === true`,
        "go to line 2000",
      );

      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("five") === true`, "plain reopen");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "plain editor");
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "editor find bar");
      await setValue(".wsr-findInput", "three");
      await click('[data-wsr-find] button[aria-label="展开 / 收起替换"]');
      await waitFor(`document.querySelector(".wsr-replaceInput") !== null`, "replace row");
      await setValue(".wsr-replaceInput", "THREE");
      await clickText("[data-wsr-find] button", "替换");
      await waitFor(`document.getElementById("editor")?.value.includes("THREE") === true`, "replace one");
      await click("#saveFile");
      await waitFor(
        `document.getElementById("editor") === null && document.getElementById("preview")?.textContent.includes("THREE") === true`,
        "editor replace saved",
      );
      if (!readFileSync(path.join(workspace, "plain.txt"), "utf8").includes("THREE")) {
        throw new Error("editor replace was not written to disk");
      }
    });

    await check("search presets save / apply / delete + compact tree toggle", async () => {
      await click('button[aria-label="过滤"]');
      await waitFor(`document.querySelector(".wsr-filters") !== null`, "filters open");
      await setValue(".wsr-filters textarea", "*.txt");
      await clickText(".wsr-filterFoot button", "保存为配置…");
      await waitFor(`document.querySelector(".wsr-dialog input") !== null`, "preset name prompt");
      await setValue(".wsr-dialog input", "txt-only");
      await click(".wsr-dialog button.wsr-btn-primary");
      await waitFor(`document.getElementById("status")?.textContent.includes("已保存搜索配置：txt-only") === true`, "preset saved");
      const savedPreset = await evaluate(`(function(){
        var prefs = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}");
        return { count: (prefs.searchPresets || []).length, include: (prefs.searchPresets || [])[0]?.include || "", sort: (prefs.searchPresets || [])[0]?.treeSort };
      })()`);
      if (savedPreset.count !== 1 || savedPreset.include !== "*.txt") {
        throw new Error(`preset persistence mismatch: ${JSON.stringify(savedPreset)}`);
      }
      await setValue(".wsr-filters textarea", "");
      await click('button[aria-label="搜索配置"]');
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "preset menu");
      await clickText(".wsr-menuRow", "txt-only");
      await waitFor(`document.getElementById("status")?.textContent.includes("已切换搜索配置：txt-only") === true`, "preset applied");
      const appliedPreset = await evaluate(`(function(){
        var prefs = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}");
        return (prefs.search || {}).include || "";
      })()`);
      if (appliedPreset !== "*.txt") throw new Error(`preset not applied: ${JSON.stringify(appliedPreset)}`);
      await click('button[aria-label="搜索配置"]');
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "preset menu again");
      await clickText(".wsr-menuRow", "删除配置：txt-only");
      await waitFor(`document.querySelector(".wsr-dialog") !== null`, "preset delete confirm");
      await clickText(".wsr-dialog button", "删除");
      await waitFor(`document.getElementById("status")?.textContent.includes("已删除搜索配置：txt-only") === true`, "preset deleted");
      await setValue(".wsr-filters textarea", "");
      await clickText(".wsr-filterFoot button", "完成");
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filters closed");

      await clickText(".treeRow", "alpha");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "alpha/beta" && row.getAttribute("data-chain") === "true"; })`,
        "compact chain first fold",
      );
      await clickText(".treeRow", "alpha/beta");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "alpha/beta/gamma" && row.getAttribute("data-chain") === "true"; })`,
        "compact chain second fold",
      );
      await clickText(".treeRow", "alpha/beta/gamma");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "leaf.txt"; })`,
        "compact chain leaf visible",
      );

      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings open for compact");
      await click('button[aria-label="紧凑目录链"]');
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed for compact");
      await waitFor(
        `["alpha","beta","gamma","leaf.txt"].every(function(name){ return Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === name; }); })`,
        "compact tree off rows",
      );
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings reopen");
      await click('button[aria-label="紧凑目录链"]');
      await click('button[aria-label="关闭设置"]');
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "alpha/beta/gamma" && row.getAttribute("data-chain") === "true"; })`,
        "compact tree on chain",
      );
    });

    await screenshot("standalone-ui-smoke.png");

    await check("settings + unsaved close guard", async () => {
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings sheet");
      await click('[data-theme-choice="dark"]');
      if ((await evaluate(`document.documentElement.getAttribute("data-theme")`)) !== "dark") {
        throw new Error("dark theme not applied");
      }
      await click('[data-lang-choice="en"]');
      await waitFor(
        `document.querySelector(".wsr-typeBtn[data-type='file']")?.textContent.includes("Files") === true`,
        "english locale",
      );
      await click('button[aria-label="Auto-save while editing"]');
      await click('[data-theme-choice="system"]');
      await click('[data-lang-choice="zh"]');
      await waitFor(
        `document.querySelector(".wsr-typeBtn[data-type='file']")?.textContent.includes("文件") === true`,
        "chinese locale restored",
      );
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed");

      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("five") === true`, "plain open");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "plain editor");
      await setValue("#editor", "one\ntwo\nthree\nfour\nCHANGED\n");
      await click(".wsr-tab.active .wsr-tabClose");
      await waitFor(`document.querySelector(".wsr-dialog") !== null`, "unsaved close dialog");
      const dialogText = await evaluate(`document.querySelector(".wsr-dialog")?.textContent || ""`);
      if (!dialogText.includes("关闭文件？")) throw new Error(`close dialog text: ${dialogText}`);
      await clickText(".wsr-dialog button", "取消");
      await waitFor(`document.querySelector(".wsr-dialog") === null && document.getElementById("editor") !== null`, "dialog cancel");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "edit cancelled");
      await click(".wsr-tab.active .wsr-tabClose");
      await waitFor(`document.querySelector(".wsr-dialog") === null`, "clean tab closed");
    });

    await check("split panes (drag / resize / close) + tab menu batch close", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt"`, "hello open");
      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "plain.txt"`, "plain active");
      await evaluate(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
        if (!tab) throw new Error("hello tab missing");
        var area = document.querySelector(".wsr-contentArea");
        var rect = area.getBoundingClientRect();
        var dt = new DataTransfer();
        tab.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        area.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.right - 4, clientY: rect.top + rect.height / 2 }));
        area.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.right - 4, clientY: rect.top + rect.height / 2 }));
        tab.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await waitFor(`document.querySelectorAll(".wsr-pane").length === 2`, "split panes created");
      const paneNames = await evaluate(
        `Array.from(document.querySelectorAll(".wsr-paneName")).map(function(node){ return node.textContent; })`,
      );
      if (!paneNames.some((name) => name.includes("plain.txt")) || !paneNames.some((name) => name.includes("hello.txt"))) {
        throw new Error(`split pane names mismatch: ${JSON.stringify(paneNames)}`);
      }
      const persistedSplit = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        return data.tabs && Array.isArray(data.tabs.panes) ? data.tabs.panes.length : -1;
      })()`);
      if (persistedSplit !== 2) throw new Error(`split panes not persisted: ${persistedSplit}`);

      const beforeCols = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        return (data.tabs && data.tabs.paneCols) || [];
      })()`);
      await evaluate(`(function(){
        var sep = document.querySelector(".wsr-paneResize");
        var rect = sep.getBoundingClientRect();
        sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: rect.left + 3, clientY: rect.top + 30, pointerId: 1 }));
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, clientX: rect.left + 70, clientY: rect.top + 30, pointerId: 1 }));
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, clientX: rect.left + 70, clientY: rect.top + 30, pointerId: 1 }));
        return true;
      })()`);
      await waitFor(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var cols = (data.tabs && data.tabs.paneCols) || [];
        return cols.length === 2 && cols[0] > 0.52;
      })()`, "pane resize drag");
      const afterCols = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        return (data.tabs && data.tabs.paneCols) || [];
      })()`);
      if (Math.abs(afterCols[0] + afterCols[1] - 1) > 0.001) throw new Error(`pane cols not normalized: ${JSON.stringify(afterCols)}`);
      await evaluate(`(function(){
        var sep = document.querySelector(".wsr-paneResize");
        sep.focus();
        sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var cols = (data.tabs && data.tabs.paneCols) || [];
        return cols.length === 2 && cols[0] < ${String(afterCols[0] - 0.01)};
      })()`, "pane keyboard resize");
      await click(".wsr-paneClose");
      await waitFor(`document.querySelectorAll(".wsr-pane").length === 0 && document.querySelector(".wsr-contentArea") !== null`, "pane closed");

      await clickText(".wsr-tabButton", "plain.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "plain.txt"`, "plain selected for batch");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "plain editor for batch");
      await setValue("#editor", "dirty batch draft\n");
      await clickText(".wsr-tabButton", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt" && document.getElementById("editor") === null`, "hello selected while plain dirty");
      await evaluate(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
        if (!tab) throw new Error("hello tab missing");
        tab.querySelector(".wsr-tabMenuBtn").click();
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab context menu");
      const menuText = await evaluate(`document.querySelector(".wsr-menu")?.textContent || ""`);
      if (!menuText.includes("关闭全部") || !menuText.includes("关闭右侧页签") || !menuText.includes("在右侧分屏显示")) {
        throw new Error(`tab menu items mismatch: ${menuText}`);
      }
      await clickText(".wsr-menuRow", "关闭全部");
      await waitFor(`document.querySelector(".wsr-dialog") !== null`, "batch close dirty confirm");
      const batchText = await evaluate(`document.querySelector(".wsr-dialog")?.textContent || ""`);
      if (!batchText.includes("关闭页签？") || !batchText.includes("未保存修改")) {
        throw new Error(`batch close dialog mismatch: ${batchText}`);
      }
      await clickText(".wsr-dialog button", "丢弃并关闭");
      await waitFor(`document.querySelectorAll(".wsr-tab").length === 0`, "all file tabs closed");
      if (readFileSync(path.join(workspace, "plain.txt"), "utf8").includes("dirty batch draft")) {
        throw new Error("batch discard unexpectedly saved dirty draft");
      }
    });

    if (hasGit) {
      await check("changes: status/diff + stage/unstage round-trip", async () => {
        await click('[data-type="changes"]');
        await waitFor(`document.querySelectorAll(".wsr-changeRow").length > 0`, "changes rows");
        const rows = await evaluate(
          `Array.from(document.querySelectorAll(".wsr-changeRow")).map(function(row){ return row.textContent; })`,
        );
        if (!rows.some((text) => text.includes("src/app.txt"))) throw new Error(`changes missed src/app.txt: ${JSON.stringify(rows)}`);
        await clickText(".wsr-changeRow", "src/app.txt");
        await waitFor(`document.querySelector(".wsr-diffText")?.textContent.includes("app changed") === true`, "diff text");
        const clickRowAction = async (text, label) => {
          const ok = await evaluate(
            `(function(){ var row=Array.from(document.querySelectorAll(".wsr-changeRow")).find(function(item){ return item.textContent.includes(${JSON.stringify(text)}); }); if(!row) return false; var button=row.querySelector('[aria-label=${JSON.stringify(label)}]'); if(!button) return false; button.click(); return true; })()`,
          );
          if (!ok) throw new Error(`change row action missing: ${text}/${label}`);
        };
        await clickRowAction("src/app.txt", "暂存");
        await waitFor(
          `Array.from(document.querySelectorAll(".wsr-changeRow")).some(function(row){ return row.textContent.includes("src/app.txt") && row.querySelector('[aria-label="取消暂存"]'); })`,
          "file staged",
        );
        await clickRowAction("src/app.txt", "取消暂存");
        await waitFor(
          `Array.from(document.querySelectorAll(".wsr-changeRow")).some(function(row){ return row.textContent.includes("src/app.txt") && row.querySelector('[aria-label="暂存"]'); })`,
          "file unstaged",
        );
      });

      await check("git: history + commit detail + graph", async () => {
        await click('[data-type="git"]');
        await waitFor(`document.querySelectorAll(".wsr-gitTab").length >= 3`, "git tabs");
        await clickText(".wsr-gitTab", "历史");
        await waitFor(`document.querySelectorAll(".wsr-logRow").length >= 2`, "git history");
        await click(".wsr-logRow");
        await waitFor(
          `document.querySelector(".wsr-logDetail .wsr-diffText")?.textContent.includes("second commit") === true`,
          "commit detail",
        );
        await clickText(".wsr-gitTab", "提交图");
        await waitFor(
          `document.querySelector(".wsr-gitPane .wsr-diffText")?.textContent.includes("second commit") === true`,
          "commit graph",
        );
      });
    } else {
      console.log("SKIP  changes/git UI checks (system git unavailable)");
    }

    await check("narrow column viewport (420px) stacks tree and viewer without horizontal overflow", async () => {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 420, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      await sleep(250);
      await click('[data-type="file"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "file view under narrow viewport");
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.querySelector("#preview") !== null && (document.querySelector("#preview").textContent || "").length > 0`, "file preview under narrow viewport");
      const layout = await evaluate(`({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        direction: getComputedStyle(document.querySelector(".wsr-main")).flexDirection,
        treeWidth: document.querySelector(".wsr-treePane").getBoundingClientRect().width
      })`);
      if (layout.direction !== "column") throw new Error(`narrow layout did not stack: ${JSON.stringify(layout)}`);
      if (layout.scrollWidth > layout.innerWidth + 1) throw new Error(`horizontal overflow at 420px: ${JSON.stringify(layout)}`);
      if (layout.treeWidth <= 0 || layout.treeWidth > 420) throw new Error(`narrow tree width wrong: ${JSON.stringify(layout)}`);
      await screenshot("standalone-ui-smoke-narrow.png");
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(120);
    });

    await check("same-origin proxy mount serves base-prefixed assets, API and raw cookie subresources", async () => {
      await cdp.send(
        "Page.navigate",
        { url: `${proxyBase}/workspace-region/daemon/proxy/#access_token=${token}` },
        sessionId,
      );
      await waitFor(
        `location.pathname === "/workspace-region/daemon/proxy/" && document.getElementById("workspace") !== null && Array.from(document.querySelectorAll(".treeRow")).length > 0`,
        "proxy-mounted UI boot",
        15000,
      );
      const boot = await evaluate(`({
        path: location.pathname,
        hash: location.hash,
        title: document.title,
        scripts: Array.from(document.scripts).map(function(s){ return s.src; }),
        css: Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map(function(l){ return l.href; }),
        options: Array.from(document.querySelectorAll("#workspace option")).map(function(o){ return o.value; })
      })`);
      if (boot.hash !== "" || boot.title !== "工作区工作台") {
        throw new Error(`proxy UI boot mismatch: ${JSON.stringify(boot)}`);
      }
      if (!boot.options.includes("ui")) throw new Error(`proxy workspace missing: ${JSON.stringify(boot.options)}`);
      if (!boot.scripts.every((src) => src.includes("/workspace-region/daemon/proxy/assets/")) || boot.scripts.length < 6) {
        throw new Error(`proxy scripts not base-prefixed: ${JSON.stringify(boot.scripts)}`);
      }
      if (boot.css.length === 0 || !boot.css.every((href) => href.includes("/workspace-region/daemon/proxy/assets/"))) {
        throw new Error(`proxy stylesheet not base-prefixed: ${JSON.stringify(boot.css)}`);
      }
      await clickText(".treeRow", "picture.png");
      await waitFor(
        `document.querySelector("img.wsr-image") !== null && document.querySelector("img.wsr-image").naturalWidth > 0`,
        "proxy raw image cookie subresource",
      );
      await clickText(".treeRow", "README.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1") !== null`, "proxy markdown viewer");
      for (
        let attempt = 0;
        attempt < 50 &&
        !proxyRequests.includes("/workspace-region/daemon/proxy/workspace-region/bundle/markdown.js");
        attempt += 1
      ) {
        await sleep(100);
      }
      const checksSeen = proxyRequests.slice();
      for (const required of [
        "/workspace-region/daemon/proxy/assets/api.js",
        "/workspace-region/daemon/proxy/workspace-region/daemon/bootstrap",
        "/workspace-region/daemon/proxy/workspace-region/daemon/list",
        "/workspace-region/daemon/proxy/workspace-region/daemon/watch",
        "/workspace-region/daemon/proxy/workspace-region/raw",
        "/workspace-region/daemon/proxy/workspace-region/bundle/markdown.js",
      ]) {
        if (!checksSeen.includes(required)) {
          throw new Error(`proxy did not receive ${required}; saw ${JSON.stringify(checksSeen.slice(-20))}`);
        }
      }
      if (!checksSeen.every((pathname) => pathname.startsWith("/workspace-region/daemon/proxy/"))) {
        throw new Error(`proxy leaked a request outside its prefix: ${JSON.stringify(checksSeen)}`);
      }
      await screenshot("standalone-ui-smoke-proxy.png");
    });

    await check("tasks/terminal placeholders + zero runtime errors", async () => {
      await click('[data-type="tasks"]');
      await waitFor(`document.querySelector(".wsr-placeholder")?.textContent.includes("任务页") === true`, "tasks placeholder");
      await click('[data-type="terminal"]');
      await waitFor(`document.querySelector(".wsr-placeholder")?.textContent.includes("终端") === true`, "terminal placeholder");
      const runtimeErrors = cdp.events
        .filter((message) => message.method === "Runtime.exceptionThrown")
        .map((message) => message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text ?? "exception");
      const consoleErrors = cdp.events
        .filter((message) => message.method === "Runtime.consoleAPICalled" && message.params.type === "error")
        .map((message) => message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "));
      if (runtimeErrors.length > 0) throw new Error(`runtime exceptions: ${JSON.stringify(runtimeErrors)}`);
      if (consoleErrors.length > 0) throw new Error(`console errors: ${JSON.stringify(consoleErrors)}`);
    });
  } finally {
    cdp?.close();
    killBrowserByMarker(marker);
    if (proxyServer !== null) {
      for (const socket of proxySockets) {
        try { socket.destroy(); } catch { /* already closed */ }
      }
      if (typeof proxyServer.closeAllConnections === "function") proxyServer.closeAllConnections();
      await new Promise((resolve) => proxyServer.close(() => resolve()));
      proxyServer = null;
    }
    if (browser && browser.exitCode === null) {
      try {
        if (process.platform === "win32") {
          execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        } else {
          browser.kill("SIGKILL");
        }
      } catch {
        /* already gone */
      }
    }
    await sleep(900);
    if (daemon && daemon.exitCode === null) {
      try {
        daemon.stdin.end();
      } catch {
        /* already closed */
      }
      const code = await waitForExit(daemon, 4000);
      if (code === null && daemon.exitCode === null) daemon.kill();
    }
    await sleep(500);
    for (const dir of tempDirs) removeTempDir(dir);
  }

  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(
    path.join(evidenceDir, "standalone-ui-smoke.json"),
    JSON.stringify({ passed, failed, checks }, null, 2),
  );
  console.log(`\n== standalone-ui-smoke: ${passed} passed, ${failed} failed`);
  return failed > 0 ? 1 : 0;
}

let code = 1;
try {
  code = await run();
} catch (error) {
  console.log(`FAIL  standalone-ui-smoke aborted :: ${error && error.stack ? error.stack : error}`);
  code = 1;
}
process.exit(code);
