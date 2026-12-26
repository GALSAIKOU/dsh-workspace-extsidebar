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
  mkdirSync(path.join(workspace, "many"), { recursive: true });
  for (let index = 1; index <= 205; index += 1) {
    writeFileSync(path.join(workspace, "many", `z${String(index).padStart(3, "0")}.txt`), `many file ${String(index)}\n`);
  }
  const wrapLines = [];
  for (let index = 1; index <= 60; index += 1) {
    if (index === 25) wrapLines.push(`WRAP_TARGET_${"word ".repeat(90)}`);
    else if (index === 30) wrapLines.push("WRAP_LATE_TOKEN");
    else wrapLines.push(`wrap line ${String(index)}`);
  }
  writeFileSync(path.join(workspace, "wrap.txt"), `${wrapLines.join("\n")}\n`);
  const bigWrapLines = [];
  for (let index = 1; index <= 1600; index += 1) {
    if (index === 25) bigWrapLines.push(`BIG_WRAP_HEAD_${"word ".repeat(140)}BIG_WRAP_TAIL`);
    else if (index === 1400) bigWrapLines.push("BIG_WRAP_LATE_TOKEN");
    else bigWrapLines.push(`big wrap line ${String(index)}`);
  }
  writeFileSync(path.join(workspace, "large-wrap-lines.txt"), `${bigWrapLines.join("\n")}\n`);
  const findHighlightLines = [];
  for (let index = 1; index <= 100; index += 1) {
    if (index === 2) findHighlightLines.push("FIND_HIGHLIGHT first match");
    else if (index === 80) findHighlightLines.push(`${"word ".repeat(40)}FIND_HIGHLIGHT wrapped tail`);
    else findHighlightLines.push(`find highlight filler ${String(index)}`);
  }
  writeFileSync(path.join(workspace, "find-highlight.txt"), `${findHighlightLines.join("\n")}\n`);
  writeFileSync(
    path.join(workspace, "performance-stress-30000-lines-header-width-fixture.txt"),
    "header fixture line 1\nheader fixture line 2\n",
  );
  // Huge deterministic content-search fixture: enough NDJSON records that the
  // stream stays in flight long enough to exercise Stop / event-loop yielding.
  const interruptLines = [];
  for (let index = 1; index <= 200000; index += 1) {
    interruptLines.push(`STOPTOKEN interrupted search target ${String(index)} fillers`);
  }
  writeFileSync(path.join(workspace, "interrupt-big.txt"), `${interruptLines.join("\n")}\n`);
  writeFileSync(path.join(workspace, "regex.txt"), "item 12\nitem 34\n");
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
      "- 甲",
      "- - 乙",
      " - 丙",
      "\t- 丁",
      "- - - - - - - 己",
      "",
      "[safe](https://example.invalid/) and [bad](javascript:alert(1))",
      "",
    ].join("\n"),
  );
  const findScrollMarkdown = ["# Find Scroll", "", "FIND_ANCHOR_TOKEN top match", ""];
  for (let index = 1; index <= 120; index += 1) {
    findScrollMarkdown.push(`Paragraph ${String(index)} filler text for scrolling the markdown preview.`, "");
  }
  findScrollMarkdown.push("FIND_ANCHOR_TOKEN bottom match", "");
  writeFileSync(path.join(workspace, "find-scroll.md"), findScrollMarkdown.join("\n"));
  const linkFillers = [];
  for (let index = 1; index <= 120; index += 1) {
    linkFillers.push(`Link filler paragraph ${String(index)} for scrolling the markdown preview.`, "");
  }
  const targetFillers = [];
  for (let index = 1; index <= 90; index += 1) {
    targetFillers.push(`Target filler paragraph ${String(index)} for cross-document heading scrolling.`, "");
  }
  const linkTailFillers = [];
  for (let index = 1; index <= 60; index += 1) {
    linkTailFillers.push(`Link tail paragraph ${String(index)} after the anchor headings.`, "");
  }
  writeFileSync(
    path.join(workspace, "links.md"),
    [
      "# Links Demo",
      "",
      "- [Jump target section](#target-section)",
      "- [Jump chinese](#目标章节)",
      "- [Jump encoded chinese](#%E7%9B%AE%E6%A0%87%E7%AB%A0%E8%8A%82)",
      "- [Jump by heading id](#md-1)",
      "- [Back to top](#links-demo)",
      "- [Open hello](hello.txt)",
      "- [Open src app](src/app.txt)",
      "- [Deep line](big-lines.txt#L2500)",
      "- [Target doc heading](links-target.md#deep-heading)",
      "- [External](https://example.invalid/docs?x=1&y=2)",
      "- [Unsafe](javascript:alert(1))",
      "- [Missing](missing-doc.md)",
      "",
      ...linkFillers,
      "## Target Section",
      "",
      "TARGET_SECTION_BODY",
      "",
      ...targetFillers,
      "## 目标章节",
      "",
      "CHINESE_ANCHOR_BODY",
      "",
      ...linkTailFillers,
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "links-target.md"),
    [
      "# Target Doc",
      "",
      ...targetFillers,
      "## Deep Heading",
      "",
      "DEEP_LINK_TARGET body",
      "",
      ...linkTailFillers,
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(workspace, "src", "nested-links.md"),
    [
      "# Nested Links",
      "",
      "- [Parent hello](../hello.txt)",
      "- [Sibling app](./app.txt)",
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
  mkdirSync(path.join(workspace, "scope-dir", "inner"), { recursive: true });
  writeFileSync(path.join(workspace, "scope-dir", "alpha.txt"), "scopetoken alpha\n");
  writeFileSync(path.join(workspace, "scope-dir", "inner", "beta.txt"), "scopetoken beta\n");
  writeFileSync(path.join(workspace, "scope-outside.txt"), "scopetoken outside\n");
  mkdirSync(
    path.join(
      workspace,
      "search-layout-fixtures",
      "directory-with-a-long-name",
      "another-deep-folder-for-path-truncation",
    ),
    { recursive: true },
  );
  writeFileSync(
    path.join(
      workspace,
      "search-layout-fixtures",
      "directory-with-a-long-name",
      "another-deep-folder-for-path-truncation",
      "layout-specimen-name.txt",
    ),
    "layoutspecimencontent match\n",
  );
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
  const setSearchMode = async (mode) => {
    const current = await evaluate(`document.querySelector(".wsr-searchMode")?.getAttribute("data-mode") || ""`);
    if (current === mode) return;
    await click(".wsr-searchMode");
    await waitFor(
      `document.querySelector(".wsr-searchMode")?.getAttribute("data-mode") === ${JSON.stringify(mode)}`,
      `search mode ${mode}`,
    );
  };
  const setToggleByLabel = async (label, desired) => {
    const settingsOpen = await evaluate(`document.querySelector(".wsr-settings") !== null`);
    if (settingsOpen !== true) {
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, `settings open for ${label}`);
    }
    const state = await evaluate(
      `(function(){
        var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
        var row = rows.find(function(item){
          var text = item.querySelector(".wsr-settingLabel");
          return text && text.textContent === ${JSON.stringify(label)};
        });
        if (!row) return "missing";
        var sw = row.querySelector('button[role="switch"]');
        if (!sw) return "no-switch";
        return sw.getAttribute("aria-checked") === "true" ? "true" : "false";
      })()`,
    );
    if (state === "missing" || state === "no-switch") {
      throw new Error(`setting toggle missing: ${label} (${state})`);
    }
    if (state !== (desired === true ? "true" : "false")) {
      await evaluate(
        `(function(){
          var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
          var row = rows.find(function(item){
            var text = item.querySelector(".wsr-settingLabel");
            return text && text.textContent === ${JSON.stringify(label)};
          });
          var sw = row && row.querySelector('button[role="switch"]');
          if (!sw) return false;
          sw.click();
          return true;
        })()`,
      );
      await waitFor(
        `(function(){
          var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
          var row = rows.find(function(item){
            var text = item.querySelector(".wsr-settingLabel");
            return text && text.textContent === ${JSON.stringify(label)};
          });
          var sw = row && row.querySelector('button[role="switch"]');
          return !!sw && sw.getAttribute("aria-checked") === ${desired === true ? '"true"' : '"false"'};
        })()`,
        `setting ${label} = ${String(desired)}`,
      );
    }
    await click('button[aria-label="关闭设置"]');
    await waitFor(`document.querySelector(".wsr-settings") === null`, `settings closed after ${label}`);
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

    await check("tree header: create/collapse/refresh actions + collapse all folders", async () => {
      const head = await evaluate(`({
        title: (document.querySelector(".wsr-treeHead .wsr-paneTitle") || {}).textContent || "",
        buttons: Array.from(document.querySelectorAll(".wsr-treeHeadActions button")).map(function(b){ return b.getAttribute("aria-label"); }),
        filebarCreate: document.querySelector('.wsr-filebar button[aria-label="新建文件"]') !== null,
        filebarFolder: document.querySelector('.wsr-filebar button[aria-label="新建目录"]') !== null,
        filebarRefresh: document.querySelector('.wsr-filebar button[aria-label="刷新文件树"]') !== null
      })`);
      if (head.title !== "文件树") throw new Error(`tree header title mismatch: ${head.title}`);
      for (const label of ["新建文件", "新建目录", "全部折叠目录", "刷新文件树"]) {
        if (!head.buttons.includes(label)) throw new Error(`tree header missing ${label}: ${JSON.stringify(head.buttons)}`);
      }
      if (head.filebarCreate === true || head.filebarFolder === true || head.filebarRefresh === true) {
        throw new Error(`filebar still hosts tree actions: ${JSON.stringify(head)}`);
      }
      await clickText(".treeRow", "alpha");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("beta"); })`,
        "alpha expand",
      );
      await clickText(".treeRow", "beta");
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("gamma"); })`,
        "beta expand",
      );
      await click('button[aria-label="全部折叠目录"]');
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).every(function(b){ return b.getAttribute("aria-expanded") !== "true"; })`
        + ` && !Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("beta"); })`
        + ` && !Array.from(document.querySelectorAll(".treeRow")).some(function(b){ return b.textContent.includes("gamma"); })`,
        "collapse all folds nested dirs",
      );
      await waitFor(
        `JSON.stringify(((JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}").tabs || {}).tree || {}).expanded || []) === "[]"`,
        "collapse all persisted",
        4000,
      );
    });

    await check("editor: auto-save hides save, writes disk, cancel returns to refreshed preview", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("alpha needle") === true`, "hello preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "editor textarea");
      if ((await evaluate(`document.getElementById("saveFile") === null`)) !== true) {
        throw new Error("auto-save mode must not show the manual Save button");
      }
      await setValue("#editor", "alpha edited needle\nsecond line\n");
      await waitFor(
        `document.getElementById("fileMeta")?.textContent.includes("已保存") === true`,
        "auto-saved metadata",
      );
      if (readFileSync(path.join(workspace, "hello.txt"), "utf8") !== "alpha edited needle\nsecond line\n") {
        throw new Error("hello.txt disk content after auto-save mismatch");
      }
      await click("#cancelEdit");
      await waitFor(
        `document.getElementById("editFile") !== null && document.getElementById("preview")?.textContent.includes("alpha edited needle") === true`,
        "saved preview",
      );
      const meta = await evaluate(`document.getElementById("fileMeta")?.textContent || ""`);
      if (!meta.includes("行") || !meta.includes("已保存")) throw new Error(`saved metadata: ${meta}`);
    });

    await check("editor: Tab indents, Shift+Tab outdents, focus stays in editor", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("alpha edited needle") === true`, "hello preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "editor textarea");
      await evaluate(`(function(){
        var area = document.getElementById("editor");
        window.__tabProbe = { prevented: 0, keys: 0 };
        document.addEventListener("keydown", function (event) {
          if (event.key !== "Tab") return;
          var target = event.target;
          if (!target || target.id !== "editor") return;
          window.__tabProbe.keys += 1;
          if (event.defaultPrevented) window.__tabProbe.prevented += 1;
        });
        area.focus();
        area.setSelectionRange(0, 0);
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(
        `document.getElementById("editor")?.value === "\\talpha edited needle\\nsecond line\\n"`
        + ` && document.activeElement === document.getElementById("editor")`
        + ` && window.__tabProbe.prevented === 1`,
        "Tab inserts indent and keeps focus",
      );
      await evaluate(`(function(){
        var area = document.getElementById("editor");
        area.focus();
        area.setSelectionRange(0, 0);
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(
        `document.getElementById("editor")?.value === "alpha edited needle\\nsecond line\\n"`
        + ` && document.activeElement === document.getElementById("editor")`,
        "Shift+Tab outdents and keeps focus",
      );
      const multi = await evaluate(`(function(){
        var area = document.getElementById("editor");
        area.focus();
        area.setSelectionRange(5, 21);
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true, cancelable: true }));
        var afterTab = { value: area.value, start: area.selectionStart, end: area.selectionEnd, focused: document.activeElement === area };
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        var afterOutdent = { value: area.value, focused: document.activeElement === area };
        return { afterTab: afterTab, afterOutdent: afterOutdent };
      })()`);
      if (multi.afterTab.value !== "\talpha edited needle\n\tsecond line\n") {
        throw new Error(`multi-line indent mismatch: ${JSON.stringify(multi.afterTab)}`);
      }
      if (multi.afterTab.focused !== true || multi.afterTab.start !== 0 || multi.afterTab.end !== 33) {
        throw new Error(`multi-line indent selection/focus mismatch: ${JSON.stringify(multi.afterTab)}`);
      }
      if (multi.afterOutdent.value !== "alpha edited needle\nsecond line\n" || multi.afterOutdent.focused !== true) {
        throw new Error(`multi-line outdent mismatch: ${JSON.stringify(multi.afterOutdent)}`);
      }
      await setValue("#editor", "    alpha edited needle\nsecond line\n");
      await evaluate(`(function(){
        var area = document.getElementById("editor");
        area.focus();
        area.setSelectionRange(10, 10);
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(
        `document.getElementById("editor")?.value === "alpha edited needle\\nsecond line\\n"`
        + ` && document.activeElement === document.getElementById("editor")`,
        "space-indented line outdents via Shift+Tab",
      );
      await evaluate(`(function(){
        var area = document.getElementById("editor");
        area.focus();
        area.setSelectionRange(4, 4);
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(
        `document.getElementById("editor")?.value === "alpha edited needle\\nsecond line\\n"`
        + ` && window.__tabProbe.keys === 6 && window.__tabProbe.prevented === 6`,
        "no-op outdent keeps value, keydowns all captured and prevented",
      );
      await click("#cancelEdit");
      await waitFor(
        `document.getElementById("editFile") !== null && document.getElementById("preview")?.textContent.includes("alpha edited needle") === true`,
        "editor exited with original content",
      );
    });

    if (hasRg) {
      await check("search: streamed content groups + highlighted hit opens file", async () => {
        await setSearchMode("content");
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
        const hitClicked = await evaluate(`(function(){
          var group = Array.from(document.querySelectorAll(".wsr-hitGroup")).find(function(g){ return g.textContent.includes("hello.txt"); });
          var row = group && group.querySelector(".wsr-hitRow");
          if (!row) return false;
          row.click();
          return true;
        })()`);
        if (!hitClicked) throw new Error("hello hit row missing");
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
        }).length,
        listSolid: document.querySelector(".wsr-markdownBody li.wsr-mdLiD2:not(.wsr-mdLiHollow)")?.textContent || "",
        listHollow: document.querySelector(".wsr-markdownBody li.wsr-mdLiD2.wsr-mdLiHollow")?.textContent || "",
        listDepth5: Array.from(document.querySelectorAll(".wsr-markdownBody li.wsr-mdLiD5")).length
      })`);
      if (markdown.strong !== "markdown" || markdown.cell !== "1" || !markdown.codeBlock.includes("const x = 1")) {
        throw new Error(`markdown render mismatch: ${JSON.stringify(markdown)}`);
      }
      if (markdown.listSolid !== "乙" || markdown.listHollow !== "丙" || markdown.listDepth5 !== 1) {
        throw new Error(`markdown list depth mismatch: ${JSON.stringify(markdown)}`);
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
        `document.querySelector(".wsr-code[data-chunked='true']") !== null && (document.getElementById("fileMeta")?.textContent || "").includes("2600")`,
        "chunked large preview",
      );
      const chunkState = await evaluate(`(function(){
        var code = document.querySelector(".wsr-code");
        var chunks = Array.from(document.querySelectorAll(".wsr-codeChunk"));
        return {
          wrap: code ? code.getAttribute("data-wrap") : null,
          count: chunks.length,
          firstVisibility: chunks.length > 0 ? getComputedStyle(chunks[0]).contentVisibility : "",
          lastStart: chunks.length > 0 ? chunks[chunks.length - 1].getAttribute("data-line-start") : "",
          rows: document.querySelectorAll(".wsr-codeRow").length
        };
      })()`);
      if (
        chunkState.wrap !== "true" ||
        chunkState.count < 26 ||
        chunkState.firstVisibility !== "auto" ||
        chunkState.lastStart !== "2501" ||
        chunkState.rows !== 2600
      ) {
        throw new Error(`large preview chunking mismatch: ${JSON.stringify(chunkState)}`);
      }
      await evaluate(
        `(function(){ var box=document.getElementById("preview"); box.scrollTop=box.scrollHeight; box.dispatchEvent(new Event("scroll")); return true; })()`,
      );
      await waitFor(`document.getElementById("preview")?.textContent.includes("line 2600 content") === true`, "chunked scroll tail");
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

    await check("markdown links: anchors, relative files, line/heading targets and external URLs", async () => {
      await clickText(".treeRow", "links.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Links Demo"`, "links markdown render");
      const slugs = await evaluate(`Array.from(document.querySelectorAll(".wsr-markdownBody h1, .wsr-markdownBody h2")).map(function(heading){
        return { id: heading.id, slug: heading.getAttribute("data-md-slug"), text: heading.textContent };
      })`);
      const targetHeading = slugs.find((item) => item.text === "Target Section");
      const chineseHeading = slugs.find((item) => item.text === "目标章节");
      if (!targetHeading || targetHeading.slug !== "target-section" || targetHeading.id !== "md-1") {
        throw new Error(`markdown heading slug mismatch: ${JSON.stringify(slugs)}`);
      }
      if (!chineseHeading || chineseHeading.slug !== "目标章节") {
        throw new Error(`markdown chinese heading slug mismatch: ${JSON.stringify(slugs)}`);
      }
      const unsafeHref = await evaluate(`(function(){
        var link = Array.from(document.querySelectorAll(".wsr-markdownBody a")).find(function(a){ return a.textContent.includes("Unsafe"); });
        return link ? link.getAttribute("href") : null;
      })()`);
      if (unsafeHref !== "#") throw new Error(`unsafe markdown link was not sanitized: ${unsafeHref}`);

      const headingTopInScroll = (title) => evaluate(`(function(){
        var box = document.querySelector(".wsr-mdScroll");
        var heading = Array.from(document.querySelectorAll(".wsr-markdownBody h1, .wsr-markdownBody h2")).find(function(h){ return h.textContent === ${JSON.stringify(title)}; });
        if (!box || !heading) return null;
        var rect = heading.getBoundingClientRect();
        var boxRect = box.getBoundingClientRect();
        return { scrollTop: box.scrollTop, offset: rect.top - boxRect.top };
      })()`);

      await clickText(".wsr-markdownBody a", "Jump target section");
      await waitFor(`document.querySelector(".wsr-mdScroll")?.scrollTop > 200`, "same-doc anchor scrolled");
      let anchorState = await headingTopInScroll("Target Section");
      if (!anchorState || anchorState.offset < -4 || anchorState.offset > 80) {
        throw new Error(`same-doc anchor heading not near top: ${JSON.stringify(anchorState)}`);
      }
      const firstScrollTop = anchorState.scrollTop;

      await clickText(".wsr-markdownBody a", "Jump chinese");
      await waitFor(`document.querySelector(".wsr-mdScroll")?.scrollTop > ${firstScrollTop + 100}`, "chinese anchor scrolled further");
      anchorState = await headingTopInScroll("目标章节");
      if (!anchorState || anchorState.offset < -4 || anchorState.offset > 80) {
        throw new Error(`chinese anchor heading not near top: ${JSON.stringify(anchorState)}`);
      }
      const chineseScrollTop = anchorState.scrollTop;

      await clickText(".wsr-markdownBody a", "Jump encoded chinese");
      await sleep(80);
      anchorState = await headingTopInScroll("目标章节");
      if (!anchorState || Math.abs(anchorState.scrollTop - chineseScrollTop) > 4) {
        throw new Error(`percent-encoded chinese anchor moved: ${JSON.stringify({ chineseScrollTop, anchorState })}`);
      }

      await clickText(".wsr-markdownBody a", "Back to top");
      await waitFor(`document.querySelector(".wsr-mdScroll")?.scrollTop < 80`, "back to top anchor");
      await clickText(".wsr-markdownBody a", "Jump by heading id");
      await waitFor(`document.querySelector(".wsr-mdScroll")?.scrollTop > 200`, "md-N heading id anchor scrolled");
      anchorState = await headingTopInScroll("Target Section");
      if (!anchorState || anchorState.offset < -4 || anchorState.offset > 80) {
        throw new Error(`md-N anchor heading not near top: ${JSON.stringify(anchorState)}`);
      }
      await clickText(".wsr-markdownBody a", "Back to top");
      await waitFor(`document.querySelector(".wsr-mdScroll")?.scrollTop < 80`, "back to top before file links");

      await clickText(".wsr-markdownBody a", "Open hello");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "hello.txt" && document.getElementById("preview")?.textContent.includes("second line") === true`,
        "markdown relative link opens workspace file tab",
      );
      if ((await evaluate(`document.querySelector(".wsr-tab.active")?.getAttribute("data-external") || ""`)) === "true") {
        throw new Error("workspace file link opened as an external tab");
      }

      await clickText(".wsr-tabButton", "links.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Links Demo"`, "links restored for nested file link");
      await clickText(".wsr-markdownBody a", "Open src app");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "app.txt" && document.getElementById("preview")?.textContent.includes("app changed") === true`,
        "markdown link opens nested workspace file",
      );

      await clickText(".wsr-tabButton", "links.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Links Demo"`, "links restored for line link");
      await clickText(".wsr-markdownBody a", "Deep line");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "big-lines.txt" && document.querySelector('#preview[data-chunked="true"]') !== null`,
        "markdown line link opens large file",
      );
      await waitFor(`(function(){
        var row = document.querySelector('.wsr-codeRow[data-line="2500"]');
        var box = document.getElementById("preview");
        if (!row || !box) return false;
        var rect = row.getBoundingClientRect();
        var boxRect = box.getBoundingClientRect();
        return box.scrollTop > 0 && rect.bottom > boxRect.top + 4 && rect.top < boxRect.bottom - 4;
      })()`, "markdown line link scrolls to line 2500");

      await clickText(".wsr-tabButton", "links.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Links Demo"`, "links restored for cross-doc link");
      await clickText(".wsr-markdownBody a", "Target doc heading");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "links-target.md" && document.querySelector(".wsr-markdownBody h2")?.textContent === "Deep Heading"`,
        "markdown cross-doc heading link opens target file",
      );
      await waitFor(`(function(){
        var box = document.querySelector(".wsr-mdScroll");
        var heading = Array.from(document.querySelectorAll(".wsr-markdownBody h2")).find(function(h){ return h.textContent === "Deep Heading"; });
        if (!box || !heading) return false;
        var rect = heading.getBoundingClientRect();
        var boxRect = box.getBoundingClientRect();
        var offset = rect.top - boxRect.top;
        return box.scrollTop > 200 && offset >= -4 && offset <= 80;
      })()`, "markdown cross-doc heading link scrolls to the heading");

      await clickText(".wsr-tabButton", "links.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Links Demo"`, "links restored for external link");
      await evaluate(`(function(){
        window.__wsrOpenCalls = [];
        window.__wsrOriginalOpen = window.open;
        window.open = function(url, target, features){
          window.__wsrOpenCalls.push({ url: String(url), target: String(target), features: String(features) });
          return null;
        };
        return true;
      })()`);
      await clickText(".wsr-markdownBody a", "External");
      await waitFor(`window.__wsrOpenCalls && window.__wsrOpenCalls.length === 1`, "external markdown link calls window.open");
      const externalCall = await evaluate(`window.__wsrOpenCalls[0]`);
      if (
        !externalCall ||
        externalCall.url !== "https://example.invalid/docs?x=1&y=2" ||
        externalCall.target !== "_blank" ||
        !externalCall.features.includes("noopener")
      ) {
        throw new Error(`external markdown link call mismatch: ${JSON.stringify(externalCall)}`);
      }
      await clickText(".wsr-markdownBody a", "Unsafe");
      await clickText(".wsr-markdownBody a", "Missing");
      await waitFor(`document.getElementById("status")?.getAttribute("data-tone") === "error"`, "missing markdown link error status");
      const openCount = await evaluate(`window.__wsrOpenCalls.length`);
      if (openCount !== 1) throw new Error(`unsafe or missing link triggered window.open: ${openCount}`);
      await evaluate(`(function(){
        if (window.__wsrOriginalOpen) window.open = window.__wsrOriginalOpen;
        delete window.__wsrOriginalOpen;
        delete window.__wsrOpenCalls;
        return true;
      })()`);

      // Nested markdown: relative links resolve against src/, including ../.
      if ((await evaluate(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") === "true"`)) === true) {
        await click(".wsr-filebarTreeToggle");
        await waitFor(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true"`, "tree visible for nested links");
      }
      const srcExpanded = await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".treeRow")).find(function(r){ return r.textContent.trim().startsWith("src"); });
        return row ? row.getAttribute("aria-expanded") : null;
      })()`);
      if (srcExpanded !== "true") {
        await clickText(".treeRow", "src");
      }
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("nested-links.md"); })`,
        "nested-links.md visible in tree",
      );
      await clickText(".treeRow", "nested-links.md");
      await waitFor(`document.querySelector(".wsr-markdownBody h1")?.textContent === "Nested Links"`, "nested links markdown render");
      await clickText(".wsr-markdownBody a", "Parent hello");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "hello.txt" && document.getElementById("preview")?.textContent.includes("second line") === true`,
        "parent directory markdown link opens workspace file",
      );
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
      await waitFor(`document.querySelector(".wsr-code[data-chunked='true']") !== null`, "big lines reopen");
      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "go-to-line bar");
      await waitFor(
        `document.getElementById("toggleGoToLine")?.getAttribute("data-pressed") === "true"`,
        "go-to-line button pressed",
      );
      await screenshot("standalone-ui-smoke-gotoline-open.png");
      await setValue(".wsr-goToLineInput", "123");
      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") === null`, "go-to-line bar toggled closed");
      await waitFor(
        `document.getElementById("toggleGoToLine")?.getAttribute("data-pressed") === null`,
        "go-to-line button unpressed",
      );
      await screenshot("standalone-ui-smoke-gotoline-closed.png");
      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "go-to-line bar reopened");
      await waitFor(
        `document.querySelector(".wsr-goToLineInput")?.value === ""`,
        "go-to-line input reset after closing",
      );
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
      await evaluate(`(function(){
        var area = document.getElementById("editor");
        if (!area) return false;
        area.focus();
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`document.getElementById("fileMeta")?.textContent.includes("已保存") === true`, "editor replace saved meta");
      await click("#cancelEdit");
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
      await waitFor(`document.querySelector(".wsr-dialog:not(.wsr-filters) input") !== null`, "preset name prompt");
      await setValue(".wsr-dialog:not(.wsr-filters) input", "txt-only");
      await click(".wsr-dialog:not(.wsr-filters) button.wsr-btn-primary");
      await waitFor(`document.getElementById("status")?.textContent.includes("已保存搜索配置：txt-only") === true`, "preset saved");
      const savedPreset = await evaluate(`(function(){
        var prefs = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}");
        return { count: (prefs.searchPresets || []).length, include: (prefs.searchPresets || [])[0]?.include || "", sort: (prefs.searchPresets || [])[0]?.treeSort };
      })()`);
      if (savedPreset.count !== 1 || savedPreset.include !== "*.txt") {
        throw new Error(`preset persistence mismatch: ${JSON.stringify(savedPreset)}`);
      }
      await setValue(".wsr-filters textarea", "");
      await clickText(".wsr-filterFoot button", "完成");
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filters closed after saving preset");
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
      await waitFor(`document.querySelector(".wsr-dialog:not(.wsr-filters)") !== null`, "preset delete confirm");
      await clickText(".wsr-dialog:not(.wsr-filters) button", "删除");
      await waitFor(`document.getElementById("status")?.textContent.includes("已删除搜索配置：txt-only") === true`, "preset deleted");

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

    await check("active file tab highlight: strip accent state + tab list checked row", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt"`, "hello open for active highlight");
      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "plain.txt"`, "plain active for active highlight");

      const probeVars = `(function(){
        var accentProbe = document.createElement("span");
        accentProbe.style.color = "var(--accent)";
        var softProbe = document.createElement("span");
        softProbe.style.backgroundColor = "var(--accent-soft)";
        document.body.appendChild(accentProbe);
        document.body.appendChild(softProbe);
        var result = {
          accent: getComputedStyle(accentProbe).color,
          accentSoft: getComputedStyle(softProbe).backgroundColor
        };
        accentProbe.remove();
        softProbe.remove();
        return result;
      })()`;
      const strip = await evaluate(`(function(){
        var vars = ${probeVars};
        var tabs = Array.from(document.querySelectorAll(".wsr-tab"));
        var active = tabs.filter(function(tab){ return tab.classList.contains("active"); });
        var plain = tabs.find(function(tab){ return tab.textContent.indexOf("plain.txt") !== -1; });
        var hello = tabs.find(function(tab){ return tab.textContent.indexOf("hello.txt") !== -1; });
        if (!plain || !hello || active.length !== 1 || active[0] !== plain) {
          return { tabs: tabs.length, active: active.length, vars: vars };
        }
        var act = active[0];
        var actStyle = getComputedStyle(act);
        var actButton = getComputedStyle(act.querySelector(".wsr-tabButton"));
        var otherButton = getComputedStyle(hello.querySelector(".wsr-tabButton"));
        return {
          vars: vars,
          text: act.textContent,
          ariaSelected: act.querySelector('[role="tab"]').getAttribute("aria-selected"),
          shadow: actStyle.boxShadow,
          backgroundImage: actStyle.backgroundImage,
          activeColor: actButton.color,
          otherColor: otherButton.color
        };
      })()`);
      if (!strip.vars || typeof strip.text !== "string") throw new Error(`strip active count mismatch: ${JSON.stringify(strip)}`);
      if (strip.text.indexOf("plain.txt") === -1 || strip.ariaSelected !== "true") {
        throw new Error(`strip active tab mismatch: ${JSON.stringify(strip)}`);
      }
      if (strip.activeColor !== strip.vars.accent || strip.otherColor === strip.vars.accent) {
        throw new Error(`strip active label not accent-colored: ${JSON.stringify(strip)}`);
      }
      if (!strip.shadow.includes("inset") || !strip.shadow.includes(strip.vars.accent)) {
        throw new Error(`strip active accent bar missing: ${JSON.stringify(strip)}`);
      }
      if (!strip.backgroundImage.includes("linear-gradient") || !strip.backgroundImage.includes(strip.vars.accentSoft)) {
        throw new Error(`strip active accent tint missing: ${JSON.stringify(strip)}`);
      }

      await click(".wsr-tabStripMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab list menu for active highlight");
      const list = await evaluate(`(function(){
        var vars = ${probeVars};
        var rows = Array.from(document.querySelectorAll(".wsr-menuRow")).filter(function(row){
          return row.textContent.includes("hello.txt") || row.textContent.includes("plain.txt");
        });
        return {
          vars: vars,
          rows: rows.map(function(row){
            var cs = getComputedStyle(row);
            return {
              text: row.textContent,
              cls: row.className,
              checked: row.getAttribute("aria-checked"),
              role: row.getAttribute("role"),
              bg: cs.backgroundColor,
              color: cs.color,
              weight: cs.fontWeight,
              check: row.querySelector(".wsr-menuCheck") ? row.querySelector(".wsr-menuCheck").textContent : null
            };
          })
        };
      })()`);
      if (list.rows.length !== 2) throw new Error(`tab list rows mismatch: ${JSON.stringify(list)}`);
      const activeRow = list.rows.find((row) => row.text.includes("plain.txt"));
      const inactiveRow = list.rows.find((row) => row.text.includes("hello.txt"));
      if (!activeRow || !inactiveRow) throw new Error(`tab list current row missing: ${JSON.stringify(list)}`);
      if (activeRow.checked !== "true" || activeRow.role !== "menuitemradio" || activeRow.check !== "✓") {
        throw new Error(`tab list active marker mismatch: ${JSON.stringify(activeRow)}`);
      }
      if (!activeRow.cls.includes("wsr-menuChecked") || activeRow.bg !== list.vars.accentSoft || activeRow.color !== list.vars.accent || activeRow.weight !== "600") {
        throw new Error(`tab list active row not highlighted: ${JSON.stringify({ activeRow, vars: list.vars })}`);
      }
      if (inactiveRow.checked !== "false" || inactiveRow.check !== null) {
        throw new Error(`tab list inactive row unexpectedly marked: ${JSON.stringify(inactiveRow)}`);
      }
      if (inactiveRow.bg === list.vars.accentSoft || inactiveRow.color === list.vars.accent) {
        throw new Error(`tab list inactive row unexpectedly highlighted: ${JSON.stringify(inactiveRow)}`);
      }
      await screenshot("standalone-ui-smoke-tab-list-active.png");

      // Switching via the tab list moves both the strip highlight and the checked row.
      await clickText(".wsr-menuRow", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt"`, "hello switched from tab list");
      const stripAfter = await evaluate(`(function(){
        var active = document.querySelectorAll(".wsr-tab.active");
        if (active.length !== 1) return { count: active.length };
        return {
          count: active.length,
          text: active[0].textContent,
          ariaSelected: active[0].querySelector('[role="tab"]').getAttribute("aria-selected"),
          color: getComputedStyle(active[0].querySelector(".wsr-tabButton")).color
        };
      })()`);
      if (stripAfter.count !== 1 || stripAfter.text.indexOf("hello.txt") === -1 || stripAfter.ariaSelected !== "true" || stripAfter.color !== list.vars.accent) {
        throw new Error(`strip highlight did not follow tab list switch: ${JSON.stringify(stripAfter)}`);
      }
      await click(".wsr-tabStripMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab list menu reopened");
      const reopened = await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".wsr-menuRow")).filter(function(row){
          return row.textContent.includes("hello.txt") || row.textContent.includes("plain.txt");
        });
        return rows.map(function(row){
          return { text: row.textContent, checked: row.getAttribute("aria-checked"), cls: row.className };
        });
      })()`);
      const reopenedActive = reopened.find((row) => row.text.includes("hello.txt"));
      const reopenedInactive = reopened.find((row) => row.text.includes("plain.txt"));
      if (!reopenedActive || !reopenedInactive || reopenedActive.checked !== "true" || !reopenedActive.cls.includes("wsr-menuChecked") || reopenedInactive.checked !== "false" || reopenedInactive.cls.includes("wsr-menuChecked")) {
        throw new Error(`tab list highlight did not follow switch: ${JSON.stringify(reopened)}`);
      }
      await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
      await waitFor(`document.querySelector(".wsr-menu") === null`, "tab list menu closed");

      // Close only the two tabs opened by this check (other checks may leave tabs behind).
      const closed = await evaluate(`(function(){
        var names = ["hello.txt", "plain.txt"];
        var targets = Array.from(document.querySelectorAll(".wsr-tab")).filter(function(tab){
          return names.some(function(name){ return tab.textContent.indexOf(name) !== -1; });
        });
        targets.forEach(function(tab){ tab.querySelector(".wsr-tabClose").click(); });
        return targets.length;
      })()`);
      await sleep(120);
      if (await evaluate(`document.querySelector(".wsr-dialog") !== null`)) {
        await clickText(".wsr-dialog button", "丢弃并关闭");
      }
      await waitFor(`Array.from(document.querySelectorAll(".wsr-tab")).every(function(tab){
        return !tab.textContent.includes("hello.txt") && !tab.textContent.includes("plain.txt");
      })`, "highlight test tabs closed");
      if (closed < 2) throw new Error(`highlight test did not find both tabs: ${closed}`);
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

    await check("split panes: three-zone drop inserts a third pane with edge indicator and half ratio", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt"`, "hello open for edge drop");
      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "plain.txt"`, "plain open for edge drop");
      await clickText(".treeRow", "regex.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "regex.txt"`, "regex open before split");
      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "plain.txt"`, "plain active before split");
      await evaluate(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
        if (!tab) throw new Error("hello tab missing for edge drop");
        var dt = new DataTransfer();
        window.__wsrEdgeDrag = dt;
        tab.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await evaluate(`(function(){
        var area = document.querySelector(".wsr-contentArea");
        var rect = area.getBoundingClientRect();
        area.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: window.__wsrEdgeDrag, clientX: rect.right - 4, clientY: rect.top + rect.height / 2 }));
        return true;
      })()`);
      await waitFor(
        `document.querySelector(".wsr-contentArea")?.getAttribute("data-drop") === "right" && !!document.querySelector(".wsr-contentArea .wsr-dropLine[data-side='right']")`,
        "single-pane right edge drop indicator",
      );
      await evaluate(`(function(){
        var area = document.querySelector(".wsr-contentArea");
        var rect = area.getBoundingClientRect();
        area.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__wsrEdgeDrag, clientX: rect.right - 4, clientY: rect.top + rect.height / 2 }));
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
        if (tab) tab.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: window.__wsrEdgeDrag }));
        window.__wsrEdgeDrag = null;
        return true;
      })()`);
      await waitFor(`document.querySelectorAll(".wsr-pane").length === 2`, "two panes before third insertion");

      await evaluate(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("regex.txt"); });
        if (!tab) throw new Error("regex tab missing");
        var dt = new DataTransfer();
        window.__wsrEdgeDrag = dt;
        tab.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        var pane = document.querySelector('.wsr-pane[data-pane-index="0"]');
        var rect = pane.getBoundingClientRect();
        pane.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        return true;
      })()`);
      await waitFor(
        `document.querySelector('.wsr-pane[data-pane-index="0"]')?.getAttribute("data-drop") === "true" && !document.querySelector(".wsr-dropLine")`,
        "split-pane center drop target",
      );
      await evaluate(`(function(){
        var pane = document.querySelector('.wsr-pane[data-pane-index="0"]');
        var rect = pane.getBoundingClientRect();
        pane.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: window.__wsrEdgeDrag, clientX: rect.right - 4, clientY: rect.top + 40 }));
        return true;
      })()`);
      await waitFor(
        `document.querySelector('.wsr-pane[data-pane-index="0"]')?.getAttribute("data-drop") === "right" && !!document.querySelector('.wsr-pane[data-pane-index="0"] .wsr-dropLine[data-side="right"]')`,
        "split-pane right edge indicator",
      );
      await evaluate(`(function(){
        var pane = document.querySelector('.wsr-pane[data-pane-index="0"]');
        var rect = pane.getBoundingClientRect();
        pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__wsrEdgeDrag, clientX: rect.right - 4, clientY: rect.top + 40 }));
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("regex.txt"); });
        if (tab) tab.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: window.__wsrEdgeDrag }));
        window.__wsrEdgeDrag = null;
        return true;
      })()`);
      await waitFor(`document.querySelectorAll(".wsr-pane").length === 3`, "third pane inserted");
      await waitFor(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var panes = (data.tabs && data.tabs.panes) || [];
        return panes.length === 3 && panes[0].includes("plain.txt") && panes[1].includes("regex.txt") && panes[2].includes("hello.txt");
      })()`, "three-pane persisted order");
      const threeCols = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        return (data.tabs && data.tabs.paneCols) || [];
      })()`);
      if (
        threeCols.length !== 3 ||
        Math.abs(threeCols[0] - 0.25) > 0.01 ||
        Math.abs(threeCols[1] - 0.25) > 0.01 ||
        Math.abs(threeCols[2] - 0.5) > 0.01
      ) {
        throw new Error(`three-pane ratios mismatch: ${JSON.stringify(threeCols)}`);
      }
      await evaluate(`(function(){
        var tab = document.querySelector(".wsr-tab");
        if (!tab) return true;
        tab.querySelector(".wsr-tabMenuBtn").click();
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab menu for edge-drop cleanup");
      await clickText(".wsr-menuRow", "关闭全部");
      await waitFor(`document.querySelectorAll(".wsr-tab").length === 0`, "edge-drop tabs closed");
    });

    await check("file tree and search result files drag into a specific split pane", async () => {
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt"`, "hello open for tree drag");

      const treeDraggable = await evaluate(`(function(){
        var fileRow = Array.from(document.querySelectorAll(".treeRow")).find(function(row){ return row.textContent.includes("hello.txt"); });
        var dirRow = Array.from(document.querySelectorAll(".treeRow")).find(function(row){ return row.textContent.includes("src"); });
        return {
          file: fileRow ? fileRow.getAttribute("draggable") : null,
          dir: dirRow ? dirRow.getAttribute("draggable") : null
        };
      })()`);
      if (treeDraggable.file !== "true" || treeDraggable.dir === "true") {
        throw new Error(`tree draggable attributes mismatch: ${JSON.stringify(treeDraggable)}`);
      }

      await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("plain.txt"); });
        if (!row) throw new Error("plain tree row missing");
        var area = document.querySelector(".wsr-contentArea");
        if (!area) throw new Error("content area missing");
        var rect = area.getBoundingClientRect();
        var dt = new DataTransfer();
        row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        area.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.right - 4, clientY: rect.top + rect.height / 2 }));
        window.__wsrTreeDrag = dt;
        return true;
      })()`);
      await waitFor(
        `document.querySelector(".wsr-contentArea")?.getAttribute("data-drop") === "right" && !!document.querySelector(".wsr-contentArea .wsr-dropLine[data-side='right']")`,
        "tree file drag drop indicator",
      );
      await evaluate(`(function(){
        var area = document.querySelector(".wsr-contentArea");
        var rect = area.getBoundingClientRect();
        area.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__wsrTreeDrag, clientX: rect.right - 4, clientY: rect.top + rect.height / 2 }));
        var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("plain.txt"); });
        if (row) row.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: window.__wsrTreeDrag }));
        window.__wsrTreeDrag = null;
        return true;
      })()`);
      await waitFor(`document.querySelectorAll(".wsr-pane").length === 2`, "tree file drag split panes");
      const splitNames = await evaluate(`Array.from(document.querySelectorAll(".wsr-paneName")).map(function(node){ return node.textContent; })`);
      if (!splitNames[0]?.includes("hello.txt") || !splitNames[1]?.includes("plain.txt")) {
        throw new Error(`tree file drag split pane order mismatch: ${JSON.stringify(splitNames)}`);
      }

      await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("regex.txt"); });
        if (!row) throw new Error("regex tree row missing");
        var pane = document.querySelector('.wsr-pane[data-pane-index="0"]');
        if (!pane) throw new Error("pane 0 missing");
        var rect = pane.getBoundingClientRect();
        var dt = new DataTransfer();
        row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        pane.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        row.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await waitFor(`(function(){
        var panes = Array.from(document.querySelectorAll(".wsr-pane"));
        return panes.length === 2 && panes[0].querySelector(".wsr-paneName")?.textContent.includes("regex.txt") && panes[1].querySelector(".wsr-paneName")?.textContent.includes("plain.txt");
      })()`, "tree file opened in target split pane");
      const treeDropState = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var tabs = data.tabs || {};
        return {
          panes: tabs.panes || [],
          tabCount: document.querySelectorAll(".wsr-tab").length,
          activePane: tabs.activePane
        };
      })()`);
      if (
        treeDropState.panes.length !== 2 ||
        !treeDropState.panes[0].includes("regex.txt") ||
        !treeDropState.panes[1].includes("plain.txt") ||
        treeDropState.tabCount !== 3 ||
        treeDropState.activePane !== 0
      ) {
        throw new Error(`tree file drop into pane state mismatch: ${JSON.stringify(treeDropState)}`);
      }

      await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("hello.txt"); });
        if (!row) throw new Error("hello tree row missing for reuse drag");
        var pane = document.querySelector('.wsr-pane[data-pane-index="1"]');
        if (!pane) throw new Error("pane 1 missing for reuse drag");
        var rect = pane.getBoundingClientRect();
        var dt = new DataTransfer();
        row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        pane.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        row.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await waitFor(`(function(){
        var panes = Array.from(document.querySelectorAll(".wsr-pane"));
        return panes.length === 2 && panes[0].querySelector(".wsr-paneName")?.textContent.includes("regex.txt") && panes[1].querySelector(".wsr-paneName")?.textContent.includes("hello.txt");
      })()`, "open file dragged into another pane");
      const reuseCount = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var instances = (data.tabs && data.tabs.instances) || [];
        return {
          helloInstances: instances.filter(function(row){ return row.path === "hello.txt"; }).length,
          tabCount: document.querySelectorAll(".wsr-tab").length
        };
      })()`);
      if (reuseCount.helloInstances !== 1 || reuseCount.tabCount !== 3) {
        throw new Error(`reopening dragged tree file duplicated instance: ${JSON.stringify(reuseCount)}`);
      }

      await setSearchMode("name");
      await setValue("#searchInput", "deep");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("deep.txt") && row.getAttribute("draggable") === "true"; })`,
        "name search file row draggable",
      );
      await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".wsr-searchRow")).find(function(item){ return item.textContent.includes("deep.txt"); });
        if (!row) throw new Error("deep search row missing");
        var pane = document.querySelector('.wsr-pane[data-pane-index="1"]');
        if (!pane) throw new Error("pane 1 missing for search drag");
        var rect = pane.getBoundingClientRect();
        var dt = new DataTransfer();
        row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        window.__wsrSearchDragPath = dt.getData("application/x-wsr-file");
        pane.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        row.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      const searchDragPath = await evaluate(`window.__wsrSearchDragPath`);
      if (searchDragPath !== "src/nested/deep.txt") {
        throw new Error(`name search drag payload mismatch: ${JSON.stringify(searchDragPath)}`);
      }
      await waitFor(`(function(){
        var panes = Array.from(document.querySelectorAll(".wsr-pane"));
        return panes.length === 2 && panes[0].querySelector(".wsr-paneName")?.textContent.includes("regex.txt") && panes[1].querySelector(".wsr-paneName")?.textContent.includes("deep.txt");
      })()`, "name search result opened in target split pane");
      await waitFor(`document.querySelector('.wsr-pane[data-pane-index="1"] #preview')?.textContent.includes("deep hay") === true`, "search drag file content rendered in pane");

      await setSearchMode("content");
      await setValue("#searchInput", "item 34");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-hitRow")).some(function(row){ return row.textContent.includes("item 34") && row.getAttribute("draggable") === "true"; })`,
        "content search hit row draggable",
      );
      await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".wsr-hitRow")).find(function(item){ return item.textContent.includes("item 34"); });
        if (!row) throw new Error("content hit row missing");
        var pane = document.querySelector('.wsr-pane[data-pane-index="0"]');
        if (!pane) throw new Error("pane 0 missing for content hit drag");
        var rect = pane.getBoundingClientRect();
        var dt = new DataTransfer();
        row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
        window.__wsrHitDragLine = dt.getData("application/x-wsr-line");
        pane.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + rect.width / 2, clientY: rect.top + 40 }));
        row.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      const hitDragLine = await evaluate(`window.__wsrHitDragLine`);
      if (hitDragLine !== "2") throw new Error(`content hit drag line payload mismatch: ${JSON.stringify(hitDragLine)}`);
      await waitFor(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var tabs = data.tabs || {};
        var row = (tabs.instances || []).find(function(item){ return item.path === "regex.txt"; });
        return row && row.cursorLine === 2 && tabs.activePane === 0 && (tabs.panes || []).length === 2;
      })()`, "content search hit opened at line in target pane");

      await evaluate(`(function(){
        var tab = document.querySelector(".wsr-tab");
        if (!tab) return true;
        tab.querySelector(".wsr-tabMenuBtn").click();
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab menu for drag test cleanup");
      await clickText(".wsr-menuRow", "关闭全部");
      await waitFor(`document.querySelectorAll(".wsr-tab").length === 0`, "drag test tabs closed");
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "drag test search cleared");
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

    await check("search interactions: auto-run, filter rerun, reset keeps mode, Ctrl+Shift+F prefill, shortcut focus gating", async () => {
      await click('[data-type="file"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "file view/vi");
      await setSearchMode("name");
      const modeControl = await evaluate(`(function(){
        var btn = document.querySelector(".wsr-filebarSearch .wsr-searchMode");
        return {
          count: document.querySelectorAll(".wsr-searchMode").length,
          legacy: document.querySelectorAll(".wsr-modeBtn, .wsr-modeSwitch").length,
          mode: btn ? btn.getAttribute("data-mode") : "",
          label: btn ? (btn.querySelector(".wsr-searchModeText")?.textContent || "") : ""
        };
      })()`);
      if (modeControl.count !== 1 || modeControl.legacy !== 0 || modeControl.mode !== "name" || !modeControl.label.includes("文件名")) {
        throw new Error(`merged search mode toggle mismatch: ${JSON.stringify(modeControl)}`);
      }
      await setValue("#searchInput", "deep");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("deep.txt") && row.querySelector("mark.wsr-hitMark")?.textContent === "deep" && row.querySelector(".wsr-searchPath")?.textContent === "src/nested"; })`,
        "name search auto-run + highlight + parent path",
      );
      await setSearchMode("content");
      const contentModeControl = await evaluate(`(function(){
        var btn = document.querySelector(".wsr-filebarSearch .wsr-searchMode");
        return {
          mode: btn ? btn.getAttribute("data-mode") : "",
          label: btn ? (btn.querySelector(".wsr-searchModeText")?.textContent || "") : ""
        };
      })()`);
      if (contentModeControl.mode !== "content" || !contentModeControl.label.includes("内容")) {
        throw new Error(`content mode toggle state mismatch: ${JSON.stringify(contentModeControl)}`);
      }
      await setValue("#searchInput", "hay");
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 2`, "content auto-run groups");
      await click('button[aria-label="过滤"]');
      await waitFor(`document.querySelector(".wsr-filters") !== null`, "filters open");
      await setValue(".wsr-filters textarea", "*.md");
      await waitFor(
        `document.querySelectorAll(".wsr-hitGroup").length === 0 && document.querySelector(".wsr-searchPanel") !== null`,
        "filter change auto-reruns",
      );
      await clickText(".wsr-filterFoot button", "重置过滤");
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 2`, "reset filters reruns content mode");
      const modeAfterReset = await evaluate(`document.querySelector(".wsr-searchMode")?.getAttribute("data-mode") || ""`);
      if (modeAfterReset !== "content") throw new Error(`reset filters changed mode: ${modeAfterReset}`);
      await clickText(".wsr-filterFoot button", "完成");
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filters closed");
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "search cleared");

      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.querySelector("#preview")?.textContent.includes("alpha edited hay") === true`, "hello preview for prefill");
      await evaluate(`(function(){
        var root = document.getElementById("preview");
        var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        var node = null;
        while ((node = walker.nextNode())) {
          if ((node.nodeValue || "").includes("alpha edited hay")) break;
        }
        if (!node) throw new Error("preview text node missing");
        var start = node.nodeValue.indexOf("alpha edited hay");
        var range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + "alpha edited hay".length);
        var selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(
        `document.getElementById("searchInput")?.value === "alpha edited hay" && document.querySelector(".wsr-searchMode")?.getAttribute("data-mode") === "content" && document.activeElement?.id === "searchInput"`,
        "Ctrl+Shift+F prefill + content mode + focus",
      );
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 1`, "prefill runs search");
      const gated = await evaluate(`(function(){
        var input = document.getElementById("searchInput");
        input.focus();
        var event = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
        var notCancelled = input.dispatchEvent(event);
        return { notCancelled: notCancelled, findBar: document.querySelector(".wsr-findBar") !== null };
      })()`);
      if (gated.notCancelled !== true || gated.findBar === true) {
        throw new Error(`Ctrl+F in search input was hijacked: ${JSON.stringify(gated)}`);
      }
      const paneFind = await evaluate(`(function(){
        var pane = document.querySelector(".wsr-contentArea");
        if (!pane) throw new Error("pane missing");
        pane.focus();
        var event = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
        var cancelled = !pane.dispatchEvent(event);
        return { cancelled: cancelled };
      })()`);
      if (paneFind.cancelled !== true) {
        throw new Error(`Ctrl+F in pane did not handle: ${JSON.stringify(paneFind)}`);
      }
      await waitFor(`document.querySelector(".wsr-findBar") !== null`, "find bar opened from pane Ctrl+F");
      await click('button[aria-label="关闭查找"]');
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "prefill search cleared");
    });

    await check("search results: group collapse, directory reveal, multi-select menu, open in new tab, progressive batches", async () => {
      await setSearchMode("content");
      await setValue("#searchInput", "hay");
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 2`, "content results for interactions");
      const hitsBeforeCollapse = await evaluate(`document.querySelectorAll(".wsr-hitRow").length`);
      await click(".wsr-hitGroupHead");
      await waitFor(
        `document.querySelector(".wsr-hitGroupHead")?.getAttribute("aria-expanded") === "false" && document.querySelectorAll(".wsr-hitRow").length < ${hitsBeforeCollapse}`,
        "content group collapsed",
      );
      await click(".wsr-hitGroupHead");
      await waitFor(`document.querySelectorAll(".wsr-hitRow").length === ${hitsBeforeCollapse}`, "content group expanded");
      const hitTitle = await evaluate(`document.querySelector(".wsr-hitRow")?.title || ""`);
      if (!/^第 \d+ 行$/.test(hitTitle)) throw new Error(`hit title not formatted: ${hitTitle}`);
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "cleared before name tests");

      await setSearchMode("name");
      await setValue("#searchInput", "nested");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("nested") && row.querySelector("svg"); })`,
        "directory name match",
      );
      await clickText(".wsr-searchRow", "nested");
      await waitFor(
        `document.getElementById("tree") !== null && Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "nested" && row.getAttribute("data-revealed") === "true"; })`,
        "directory hit reveals + scrolls/highlights",
      );
      await waitFor(
        `Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "deep.txt"; })`,
        "revealed directory expanded children",
      );

      await setValue("#searchInput", "hello");
      await waitFor(`document.querySelectorAll(".wsr-searchRow").length >= 1`, "hello name results");
      await click(".wsr-searchRow");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-tab")).some(function(tab){ return tab.textContent.includes("hello.txt"); })`,
        "hello tab opened before new instance",
      );
      await evaluate(`(function(){
        var row = document.querySelector(".wsr-searchRow");
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "result context menu");
      const singleMenu = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      if (!singleMenu.includes("在新页签中打开") || !singleMenu.includes("复制路径") || !singleMenu.includes("复制文件名")) {
        throw new Error(`result menu mismatch: ${singleMenu}`);
      }
      const tabsBefore = await evaluate(`document.querySelectorAll(".wsr-tab").length`);
      await clickText(".wsr-menuRow", "在新页签中打开");
      await waitFor(
        `document.querySelectorAll(".wsr-tab").length === ${tabsBefore + 1} && Array.from(document.querySelectorAll(".wsr-tab")).filter(function(tab){ return tab.textContent.includes("hello.txt"); }).length >= 2`,
        "duplicate tab opened from result menu",
      );
      const tabsAfter = await evaluate(`document.querySelectorAll(".wsr-tab").length`);
      if (tabsAfter !== tabsBefore + 1) throw new Error(`new-instance tab count mismatch: ${tabsBefore} -> ${tabsAfter}`);
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "cleared before multi select");

      await setValue("#searchInput", "txt");
      await waitFor(`document.querySelectorAll(".wsr-searchRow").length >= 3`, "name results for multi-select");
      await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".wsr-searchRow"));
        rows[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
        rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
        return true;
      })()`);
      await waitFor(`document.querySelectorAll(".wsr-searchRow[data-selected='true']").length === 2`, "multi-select rows");
      await evaluate(`(function(){
        var row = document.querySelector(".wsr-searchRow[data-selected='true']");
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 140, clientY: 180 }));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "multi-select context menu");
      const batchMenu = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      if (!batchMenu.includes("复制路径（2 项）") || !batchMenu.includes("复制文件名（2 项）")) {
        throw new Error(`batch menu mismatch: ${batchMenu}`);
      }
      await clickText(".wsr-menuRow", "清除选择");
      await waitFor(`document.querySelectorAll(".wsr-searchRow[data-selected='true']").length === 0`, "selection cleared");
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "cleared before progressive");

      await evaluate(`(function(){
        window.__wsrRowSeries = [];
        var pane = document.querySelector(".wsr-treePane");
        if (!pane) throw new Error("treePane missing for observer");
        window.__wsrRowObserver = new MutationObserver(function(){
          window.__wsrRowSeries.push(document.querySelectorAll(".wsr-searchRow").length);
        });
        window.__wsrRowObserver.observe(pane, { childList: true, subtree: true });
        return true;
      })()`);
      await setValue("#searchInput", "z");
      await waitFor(`document.querySelectorAll(".wsr-searchRow").length === 205`, "all progressive rows mounted");
      const series = await evaluate(`(function(){ window.__wsrRowObserver.disconnect(); return window.__wsrRowSeries.slice(); })()`);
      if (!series.some((count) => count > 0 && count < 205)) {
        throw new Error(`progressive batches not observed: ${JSON.stringify(series)}`);
      }
      await waitFor(`document.querySelector(".wsr-searchProgress") === null`, "progress row cleared after all batches");
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "cleared before persistence test");
    });

    await check("search: stop keeps partial results and keeps the UI responsive while streaming", async () => {
      await setSearchMode("content");
      await evaluate(`(function(){
        window.__wsrSearchGap = { last: Date.now(), max: 0, samples: 0 };
        window.__wsrSearchGapTimer = setInterval(function(){
          var now = Date.now();
          var gap = now - window.__wsrSearchGap.last;
          if (gap > window.__wsrSearchGap.max) window.__wsrSearchGap.max = gap;
          window.__wsrSearchGap.last = now;
          window.__wsrSearchGap.samples += 1;
        }, 20);
        return true;
      })()`);
      await setValue("#searchInput", "STOPTOKEN");
      await waitFor(`document.querySelector(".wsr-searchStop") !== null`, "stop button while running");
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 1`, "partial results before stop");
      await sleep(300);
      const responsive = await evaluate(`(function(){
        clearInterval(window.__wsrSearchGapTimer);
        return {
          maxGap: window.__wsrSearchGap.max,
          samples: window.__wsrSearchGap.samples,
          stopVisible: document.querySelector(".wsr-searchStop") !== null,
          summary: document.querySelector(".wsr-searchSummary")?.textContent || ""
        };
      })()`);
      if (!responsive.stopVisible) {
        throw new Error(`huge search finished before stop could be tested: ${JSON.stringify(responsive)}`);
      }
      if (responsive.maxGap > 500) {
        throw new Error(`main thread blocked while streaming search (${responsive.maxGap}ms): ${JSON.stringify(responsive)}`);
      }
      await click(".wsr-searchStop");
      await waitFor(
        `document.querySelector(".wsr-searchStop") === null && document.querySelector(".wsr-searchSummary")?.textContent.includes("已停止") === true`,
        "stopped state with summary",
      );
      const stopped = await evaluate(`({
        input: document.getElementById("searchInput")?.value || "",
        summary: document.querySelector(".wsr-searchSummary")?.textContent || "",
        groups: document.querySelectorAll(".wsr-hitGroup").length,
        hits: document.querySelectorAll(".wsr-hitRow").length,
        progress: document.querySelector(".wsr-searchProgressText")?.textContent || ""
      })`);
      if (stopped.input !== "STOPTOKEN") throw new Error(`stop must keep query: ${JSON.stringify(stopped)}`);
      if (!stopped.summary.includes("已停止") || stopped.groups < 1 || stopped.hits < 1) {
        throw new Error(`stopped results not preserved: ${JSON.stringify(stopped)}`);
      }
      await sleep(600);
      const after = await evaluate(`({
        summary: document.querySelector(".wsr-searchSummary")?.textContent || "",
        groups: document.querySelectorAll(".wsr-hitGroup").length,
        progress: document.querySelector(".wsr-searchProgressText")?.textContent || "",
        stopVisible: document.querySelector(".wsr-searchStop") !== null
      })`);
      if (after.summary !== stopped.summary || after.groups !== stopped.groups || after.progress !== stopped.progress || after.stopVisible) {
        throw new Error(`stopped search kept streaming: ${JSON.stringify({ stopped, after })}`);
      }
      const persisted = await evaluate(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var search = data.tabs && data.tabs.search;
        return search ? { state: search.state, stopped: search.stopped, running: search.running, query: search.query, groups: search.groups.length, hits: search.totalHits } : null;
      })()`);
      if (!persisted || persisted.query !== "STOPTOKEN" || persisted.running !== false || persisted.state !== "idle" || persisted.groups !== 0 || persisted.hits !== 0) {
        throw new Error(`oversized stopped result persistence should keep query and elide results: ${JSON.stringify(persisted)}`);
      }
      await click('button[aria-label="清除搜索"]');
      await waitFor(
        `document.getElementById("tree") !== null && document.getElementById("searchInput")?.value === ""`,
        "clear after stop removes query and results",
      );
    });

    await check("search persistence: reload restores query/results; skip report localized", async () => {
      await setSearchMode("content");
      await setValue("#searchInput", "alpha edited hay");
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 1`, "search before reload");
      const persisted = await waitFor(`(function(){
        var data = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}");
        var search = data.tabs && data.tabs.search;
        if (!search) return null;
        var state = { query: search.query, mode: search.mode, state: search.state, groups: search.groups.length };
        return state.query === "alpha edited hay" && state.mode === "content" && state.state === "done" && state.groups >= 1 ? state : null;
      })()`, "search persisted in tabs");
      if (!persisted || persisted.query !== "alpha edited hay" || persisted.mode !== "content" || persisted.state !== "done" || persisted.groups < 1) {
        throw new Error(`search not persisted in tabs: ${JSON.stringify(persisted)}`);
      }
      await cdp.send("Page.reload", { ignoreCache: true }, sessionId);
      await waitFor(
        `document.getElementById("searchInput") !== null && document.getElementById("searchInput").value === "alpha edited hay" && document.querySelectorAll(".wsr-hitGroup").length >= 1 && document.querySelector(".wsr-searchMode")?.getAttribute("data-mode") === "content"`,
        "search restored after reload",
      );
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "search cleared after reload");

      await clickText(".treeRow", "plain.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("five") === true`, "plain preview for skip");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "plain editor for skip");
      await setValue("#editor", "one\ntwo\nthree\nfour\nfive dirty\n");
      await setSearchMode("content");
      await setValue("#searchInput", "five");
      await waitFor(`document.querySelectorAll(".wsr-hitGroup").length >= 1`, "five content results");
      await clickText(".wsr-replaceRow button", "展开 / 收起工作区替换");
      await waitFor(`document.querySelector(".wsr-replaceInput") !== null`, "replace input for skip");
      await setValue(".wsr-replaceInput", "FIVE");
      await evaluate(`(function(){
        var input = document.querySelector(".wsr-replaceInput");
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-dialog") !== null`, "replace confirm via Enter");
      await click(".wsr-dialog .wsr-btn-danger");
      await waitFor(`document.querySelector(".wsr-replaceReport") !== null`, "replace report for skip");
      const reportText = await evaluate(`document.querySelector(".wsr-replaceReport").textContent`);
      if (!reportText.includes("plain.txt") || !reportText.includes("页签有未保存修改") || reportText.includes("dirty")) {
        throw new Error(`skip reason not localized: ${reportText}`);
      }
      if (readFileSync(path.join(workspace, "plain.txt"), "utf8").includes("FIVE")) {
        throw new Error("dirty skipped file was overwritten");
      }
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "skip editor cancelled");
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "skip search cleared");
    });

    await check("settings parity: feature tabs, rows, sort, autoEdit/mdPreview, Tortoise, shortcuts", async () => {
      const readPrefs = async () => evaluate(`JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}")`);
      const clickSettingRow = async (label, buttonText) => {
        const ok = await evaluate(`(function(){
          var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
          var row = rows.find(function(item){
            var label = item.querySelector(".wsr-settingLabel");
            return label && label.textContent === ${JSON.stringify(label)};
          });
          if (!row) return false;
          if (${JSON.stringify(buttonText || "")} !== "") {
            var btn = Array.from(row.querySelectorAll("button")).find(function(b){ return (b.textContent || "").includes(${JSON.stringify(buttonText || "")}); });
            if (!btn) return false;
            btn.click();
            return true;
          }
          var switchBtn = row.querySelector('button[role="switch"]');
          if (!switchBtn || switchBtn.disabled) return false;
          switchBtn.click();
          return true;
        })()`);
        if (!ok) throw new Error(`settings row missing: ${label} ${buttonText || ""}`);
      };
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings open");
      const settingsSurface = await evaluate(`document.querySelector(".wsr-settings").textContent`);
      for (const label of ["功能页签", "页签条", "页签条行数", "文件树排序", "打开即编辑", "Markdown 打开为预览", "TortoiseSVN", "TortoiseGit", "快捷键", "文件内搜索", "跳转到行", "恢复默认快捷键"]) {
        if (!settingsSurface.includes(label)) throw new Error(`settings missing label: ${label}`);
      }
      // The settings sheet must adapt to the column width: wide columns stretch
      // the head/body/rows to the right edge (no fixed max-width dead strip),
      // while narrow columns stay free of horizontal overflow.
      const settingsLayout = async (width) => {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
        await sleep(80);
        return evaluate(`(function(){
          var root = document.querySelector(".wsr-settings");
          var head = document.querySelector(".wsr-settingsHead");
          var body = document.querySelector(".wsr-settingsBody");
          var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
          var close = document.querySelector(".wsr-settingsHead button");
          var style = getComputedStyle(root);
          var scrollbar = root.offsetWidth - root.clientWidth;
          var padLeft = parseFloat(style.paddingLeft);
          var padRight = parseFloat(style.paddingRight);
          var expectedWidth = Math.round(root.clientWidth - padLeft - padRight);
          var expectedRight = Math.round(root.getBoundingClientRect().right - scrollbar - padRight);
          return {
            expectedWidth: expectedWidth,
            headWidth: Math.round(head.getBoundingClientRect().width),
            bodyWidth: Math.round(body.getBoundingClientRect().width),
            rowWidth: rows.length > 0 ? Math.round(rows[0].getBoundingClientRect().width) : 0,
            closeRight: Math.round(close.getBoundingClientRect().right),
            expectedRight: expectedRight,
            overflowX: root.scrollWidth > root.clientWidth + 1
          };
        })()`);
      };
      const wideLayout = await settingsLayout(1280);
      if (
        Math.abs(wideLayout.headWidth - wideLayout.expectedWidth) > 2 ||
        Math.abs(wideLayout.bodyWidth - wideLayout.expectedWidth) > 2 ||
        Math.abs(wideLayout.rowWidth - wideLayout.expectedWidth) > 2 ||
        Math.abs(wideLayout.closeRight - wideLayout.expectedRight) > 2 ||
        wideLayout.overflowX === true
      ) {
        throw new Error(`wide settings layout mismatch: ${JSON.stringify(wideLayout)}`);
      }
      const narrowLayout = await settingsLayout(360);
      if (
        Math.abs(narrowLayout.headWidth - narrowLayout.expectedWidth) > 2 ||
        Math.abs(narrowLayout.bodyWidth - narrowLayout.expectedWidth) > 2 ||
        narrowLayout.overflowX === true
      ) {
        throw new Error(`narrow settings layout mismatch: ${JSON.stringify(narrowLayout)}`);
      }
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(80);
      await screenshot("standalone-ui-smoke-settings-parity.png");

      // Active hidden type must fall back to the first visible type.
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed before active fallback");
      await click('.wsr-typeBtn[data-type="changes"]');
      await waitFor(`document.querySelector('.wsr-typeBtn[data-type="changes"]')?.classList.contains("active") === true`, "changes tab active");
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings reopen for active fallback");

      // Feature tab visibility + last-tab guard + single-tab auto collapse.
      await clickSettingRow("改动");
      await waitFor(`document.querySelector('.wsr-typeBtn[data-type="file"]')?.classList.contains("active") === true`, "hidden active type falls back to file");
      await clickSettingRow("Git");
      await clickSettingRow("任务");
      await clickSettingRow("终端");
      let prefs = await readPrefs();
      if (!Array.isArray(prefs.hiddenTypes) || prefs.hiddenTypes.length !== 4) {
        throw new Error(`hiddenTypes mismatch: ${JSON.stringify(prefs.hiddenTypes)}`);
      }
      const fileDisabled = await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
        var row = rows.find(function(item){
          var label = item.querySelector(".wsr-settingLabel");
          return label && label.textContent === "文件";
        });
        var btn = row && row.querySelector('button[role="switch"]');
        return Boolean(btn && btn.disabled);
      })()`);
      if (fileDisabled !== true) throw new Error("last visible type must not be hideable");
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-typeBar") === null && document.getElementById("typeBarToggle").disabled === true`, "single type auto-collapse");

      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings reopen for restore tabs");
      for (const label of ["改动", "Git", "任务", "终端"]) await clickSettingRow(label);
      prefs = await readPrefs();
      if ((prefs.hiddenTypes || []).length !== 0) throw new Error(`hiddenTypes not restored: ${JSON.stringify(prefs.hiddenTypes)}`);

      // Tab strip rows select.
      const setSelect = async (label, value) => {
        const ok = await evaluate(`(function(){
          var select = document.querySelector('select[aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']');
          if (!select) return false;
          var setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
          setter.call(select, ${JSON.stringify(value)});
          select.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        })()`);
        if (!ok) throw new Error(`select missing: ${label}`);
      };
      await setSelect("页签条行数", "2");
      prefs = await readPrefs();
      if (prefs.instRows !== 2) throw new Error(`instRows not persisted: ${JSON.stringify(prefs.instRows)}`);
      await setSelect("文件树排序", "type:0");
      prefs = await readPrefs();
      if (!prefs.treeSort || prefs.treeSort.key !== "type" || prefs.treeSort.dirsFirst !== false) {
        throw new Error(`treeSort not persisted: ${JSON.stringify(prefs.treeSort)}`);
      }
      await setSelect("文件树排序", "name:1");

      // Shortcuts recording + cancel + reset.
      const shortcutClicked = await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".wsr-settingRow"));
        var row = rows.find(function(item){
          var label = item.querySelector(".wsr-settingLabel");
          return label && label.textContent === "文件内搜索";
        });
        var field = row && row.querySelector(".wsr-setShortcut");
        if (!field) return false;
        field.click();
        return true;
      })()`);
      if (shortcutClicked !== true) throw new Error("shortcut field missing");
      await waitFor(`document.querySelector('.wsr-setShortcut[data-wsr-recording="true"]') !== null`, "shortcut recording state");
      const shortcutRecorded = await evaluate(`(function(){
        var field = document.querySelector('.wsr-setShortcut[data-wsr-recording="true"]');
        if (!field) return false;
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      if (shortcutRecorded !== true) throw new Error("shortcut recording dispatch failed");
      await waitFor(`Array.from(document.querySelectorAll(".wsr-settingRow")).some(function(row){ var label=row.querySelector(".wsr-settingLabel"); return label && label.textContent==="文件内搜索" && row.querySelector(".wsr-setShortcut")?.textContent.trim()==="Ctrl+K"; })`, "shortcut recorded Ctrl+K");
      prefs = await readPrefs();
      if (!prefs.shortcuts || prefs.shortcuts.findInFile !== "Ctrl+K") throw new Error(`shortcut not persisted: ${JSON.stringify(prefs.shortcuts)}`);
      await clickSettingRow("恢复默认快捷键", "恢复默认快捷键");
      prefs = await readPrefs();
      if (!prefs.shortcuts || prefs.shortcuts.findInFile !== "Ctrl+F") throw new Error(`shortcut reset mismatch: ${JSON.stringify(prefs.shortcuts)}`);

      // Tortoise per-tool checklist all/none.
      const tortoiseToggled = await evaluate(`(function(){
        var boxes = Array.from(document.querySelectorAll(".wsr-setTortoise"));
        var first = boxes[0];
        if (!first) return false;
        var none = Array.from(first.querySelectorAll("button")).find(function(b){ return b.textContent === "全不选"; });
        if (!none) return false;
        none.click();
        return true;
      })()`);
      if (tortoiseToggled !== true) throw new Error("Tortoise SVN all-none control missing");
      prefs = await readPrefs();
      if (!prefs.tortoise || prefs.tortoise.hidden.svn.length === 0) throw new Error(`tortoise hidden svn not saved: ${JSON.stringify(prefs.tortoise)}`);
      const tortoiseRestored = await evaluate(`(function(){
        var first = document.querySelectorAll(".wsr-setTortoise")[0];
        var all = Array.from(first.querySelectorAll("button")).find(function(b){ return b.textContent === "全选"; });
        if (!all) return false;
        all.click();
        return true;
      })()`);
      if (tortoiseRestored !== true) throw new Error("Tortoise SVN all control missing");
      prefs = await readPrefs();
      if (prefs.tortoise.hidden.svn.length !== 0) throw new Error(`tortoise svn not restored: ${JSON.stringify(prefs.tortoise)}`);
      await clickSettingRow("启用 Tortoise 子菜单");
      prefs = await readPrefs();
      if (prefs.tortoise.enabled !== false) throw new Error("tortoise enabled toggle not persisted");
      await clickSettingRow("启用 Tortoise 子菜单");

      // autoEdit: plain text opens directly in the editor.
      await clickSettingRow("打开即编辑（非 Markdown / HTML）");
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed after autoEdit");
      await waitFor(`document.querySelector(".wsr-tabStrip[data-rows='2']") !== null`, "tab strip two rows");
      await click(".wsr-tabStripMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab strip more menu");
      const tabMoreText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      if (!tabMoreText.includes("页签条行数".length ? "一行" : "一行") || !tabMoreText.includes("两行") || !tabMoreText.includes("关闭全部")) {
        throw new Error(`tab strip more menu mismatch: ${tabMoreText}`);
      }
      await clickText(".wsr-menuRow", "一行");
      await waitFor(`document.querySelector(".wsr-tabStrip[data-rows='1']") !== null`, "tab strip rows switched to one");
      await click(".wsr-tabStripMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab strip more menu reopen");
      await clickText(".wsr-menuRow", "两行");
      await waitFor(`document.querySelector(".wsr-tabStrip[data-rows='2']") !== null`, "tab strip rows switched to two");
      const autoFile = path.join(workspace, "auto-edit.txt");
      writeFileSync(autoFile, "auto edit body\nsecond auto line\n");
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("auto-edit.txt"); })`, "auto-edit fixture in tree", 6000);
      await clickText(".treeRow", "auto-edit.txt");
      await waitFor(`document.getElementById("editor")?.value.includes("auto edit body") === true`, "autoEdit enters editor");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "autoEdit editor cancelled");
      await click(".wsr-tab.active .wsr-tabClose");
      await waitFor(`document.querySelector(".wsr-dialog") === null`, "auto-edit tab closed");

      // mdPreview: off opens markdown directly in editor.
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings for mdPreview");
      await clickSettingRow("Markdown 打开为预览");
      await clickSettingRow("打开即编辑（非 Markdown / HTML）");
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed after mdPreview");
      const mdFile = path.join(workspace, "md-auto.md");
      writeFileSync(mdFile, "# md auto\n\nbody\n");
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("md-auto.md"); })`, "md-auto fixture in tree", 6000);
      await clickText(".treeRow", "md-auto.md");
      await waitFor(`document.getElementById("editor")?.value.includes("# md auto") === true`, "mdPreview off enters editor");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "md auto editor cancelled");
      await click(".wsr-tab.active .wsr-tabClose");
      await waitFor(`document.querySelector(".wsr-dialog") === null`, "md auto tab closed");

      // Restore settings defaults used by the remaining checks.
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings for restore");
      await clickSettingRow("Markdown 打开为预览");
      await setSelect("页签条行数", "1");
      const remaining = await readPrefs();
      if (remaining.autoEdit !== false || remaining.mdPreview !== true || remaining.instRows !== 1) {
        throw new Error(`settings restore mismatch: ${JSON.stringify(remaining)}`);
      }
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed after restore");
    });

    await check("context menus: file tree actions, new/rename/delete, multi-select, tab menu", async () => {
      const rowContext = async (text, x = 120, y = 120) => {
        const ok = await evaluate(`(function(){
          var rows = Array.from(document.querySelectorAll(".treeRow"));
          var row = rows.find(function(item){ return item.textContent.includes(${JSON.stringify(text)}); });
          if (!row) return false;
          row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${x}, clientY: ${y} }));
          return true;
        })()`);
        if (!ok) throw new Error(`tree row missing for context menu: ${text}`);
        await waitFor(`document.querySelector(".wsr-menu") !== null`, `tree menu for ${text}`);
      };
      await rowContext("hello.txt");
      const treeMenuText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      for (const label of ["打开", "在新页签中打开", "用默认应用打开", "在文件管理器中显示", "复制相对路径", "复制绝对路径", "复制文件名", "查看改动", "重命名", "删除"]) {
        if (!treeMenuText.includes(label)) throw new Error(`tree menu missing item: ${label} :: ${treeMenuText}`);
      }
      await screenshot("standalone-ui-smoke-tree-menu.png");
      const tortoiseParentExists = await evaluate(`(function(){
        return Array.from(document.querySelectorAll(".wsr-menuParent")).some(function(node){ return node.textContent.includes("TortoiseGit"); });
      })()`);
      if (tortoiseParentExists === true) {
        await evaluate(`(function(){
          var parent = Array.from(document.querySelectorAll(".wsr-menuParent")).find(function(node){ return node.textContent.includes("TortoiseGit"); });
          if (!parent) return false;
          parent.click();
          return true;
        })()`);
        await waitFor(`document.querySelectorAll(".wsr-menu").length >= 2 && document.querySelectorAll(".wsr-menu .wsr-menu .wsr-menuRow").length >= 2`, "TortoiseGit nested submenu");
        const tortoiseSubmenuText = await evaluate(`document.querySelectorAll(".wsr-menu")[1].textContent`);
        if (!tortoiseSubmenuText.includes("提交") || !tortoiseSubmenuText.includes("历史")) {
          throw new Error(`TortoiseGit submenu mismatch: ${tortoiseSubmenuText}`);
        }
      }
      await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
      await waitFor(`document.querySelector(".wsr-menu") === null`, "tree menu dismissed");

      // Clear the selection left by the right-click above before testing multi-select.
      await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".treeRow"));
        var a = rows.find(function(item){ return item.textContent.trim() === "hello.txt"; });
        if (!a) return false;
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`document.querySelectorAll('.treeRow[data-selected="true"]').length === 0`, "tree selection cleared before multi-select");

      // Multi-select: Ctrl-click two rows then right-click one of them.
      await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".treeRow"));
        var a = rows.find(function(item){ return item.textContent.trim() === "hello.txt"; });
        if (!a) return false;
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
        return true;
      })()`);
      await waitFor(`document.querySelectorAll('.treeRow[data-selected="true"]').length === 1`, "first tree row selected");
      await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".treeRow"));
        var b = rows.find(function(item){ return item.textContent.trim() === "plain.txt"; });
        if (!b) return false;
        b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
        return true;
      })()`);
      await waitFor(`document.querySelectorAll('.treeRow[data-selected="true"]').length === 2`, "second tree row selected");
      await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".treeRow"));
        var b = rows.find(function(item){ return item.textContent.trim() === "plain.txt"; });
        if (!b) return false;
        b.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 160, clientY: 170 }));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "bulk tree menu");
      const bulkText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      for (const label of ["复制路径（2 项）", "复制文件名（2 项）", "删除所选", "清除"]) {
        if (!bulkText.includes(label)) throw new Error(`bulk menu missing: ${label} :: ${bulkText}`);
      }
      await clickText(".wsr-menuRow", "清除");
      await waitFor(`document.querySelectorAll('.treeRow[data-selected="true"]').length === 0`, "tree selection cleared");

      // New folder via tree header, new file via tree menu, rename, delete.
      await click('button[aria-label="新建目录"]');
      await waitFor(`document.querySelector(".wsr-dialog input") !== null`, "new folder prompt");
      await setValue(".wsr-dialog input", "menu-test");
      await click(".wsr-dialog button.wsr-btn-primary");
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("menu-test"); })`, "new folder row", 6000);
      await rowContext("menu-test");
      const dirMenuText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      if (!dirMenuText.includes("新建文件") || !dirMenuText.includes("新建目录")) throw new Error(`dir menu missing create items: ${dirMenuText}`);
      await clickText(".wsr-menuRow", "新建文件");
      await waitFor(`document.querySelector(".wsr-dialog input") !== null`, "new file prompt");
      await setValue(".wsr-dialog input", "created.txt");
      await click(".wsr-dialog button.wsr-btn-primary");
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("created.txt"); })`, "created file row", 6000);
      if (!existsSync(path.join(workspace, "menu-test", "created.txt"))) throw new Error("created file missing on disk");
      await clickText(".treeRow", "created.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "created.txt"`, "created file opened");

      await rowContext("created.txt");
      await clickText(".wsr-menuRow", "重命名");
      await waitFor(`document.querySelector(".wsr-dialog input") !== null`, "rename prompt");
      await setValue(".wsr-dialog input", "renamed.txt");
      await click(".wsr-dialog button.wsr-btn-primary");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "renamed.txt"`, "rename retargets tab", 6000);
      if (!existsSync(path.join(workspace, "menu-test", "renamed.txt")) || existsSync(path.join(workspace, "menu-test", "created.txt"))) {
        throw new Error("rename disk state mismatch");
      }
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("renamed.txt"); })`, "renamed tree row", 6000);

      await rowContext("renamed.txt");
      await clickText(".wsr-menuRow", "删除");
      await waitFor(`document.querySelector(".wsr-dialog") !== null`, "delete confirm");
      await clickText(".wsr-dialog button", "删除");
      {
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline && existsSync(path.join(workspace, "menu-test", "renamed.txt"))) await sleep(100);
        if (existsSync(path.join(workspace, "menu-test", "renamed.txt"))) throw new Error("deleted file still exists");
      }
      await waitFor(`!Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("renamed.txt"); })`, "deleted row removed", 6000);
      await waitFor(`Array.from(document.querySelectorAll(".wsr-tab")).every(function(tab){ return !tab.textContent.includes("renamed.txt"); })`, "deleted tab closed", 6000);

      // Tab menu parity + duplicate + direct-mode external-open guard.
      await clickText(".treeRow", "hello.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "hello.txt"`, "hello open for tab menu");
      const beforeTabs = await evaluate(`document.querySelectorAll(".wsr-tab").length`);
      await evaluate(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
        if (!tab) return false;
        tab.querySelector(".wsr-tabMenuBtn").click();
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab context menu full");
      const tabMenuText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      for (const label of ["再开一个相同页签", "用默认应用打开", "复制相对路径", "复制绝对路径", "复制文件名", "在文件管理器中显示", "查看改动", "在右侧分屏显示", "关闭其他页签", "关闭右侧页签", "关闭全部"]) {
        if (!tabMenuText.includes(label)) throw new Error(`tab menu missing item: ${label} :: ${tabMenuText}`);
      }
      await clickText(".wsr-menuRow", "再开一个相同页签");
      await waitFor(`document.querySelectorAll(".wsr-tab").length === ${beforeTabs + 1}`, "duplicate tab instance");
      await evaluate(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
        if (!tab) return false;
        tab.querySelector(".wsr-tabMenuBtn").click();
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab menu reopen");
      await clickText(".wsr-menuRow", "用默认应用打开");
      await waitFor(`document.getElementById("status")?.textContent.includes("当前环境不支持") === true`, "direct mode external open guard");
      // Close the duplicate hello tab again to keep the fixture tabs stable.
      await evaluate(`(function(){
        var tabs = Array.from(document.querySelectorAll(".wsr-tab")).filter(function(el){ return el.textContent.includes("hello.txt"); });
        if (tabs.length < 2) return false;
        tabs[tabs.length - 1].querySelector(".wsr-tabClose").click();
        return true;
      })()`);
      await waitFor(`document.querySelectorAll(".wsr-tab").length === ${beforeTabs}`, "duplicate tab closed");
    });

    await check("context menu copy falls back to execCommand when clipboard API is denied", async () => {
      const deniedSetup = await evaluate(`(function(){
        window.__wsrCopyFallback = [];
        window.__wsrClipboardDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
        window.__wsrOrigExecCommand = document.execCommand;
        Object.defineProperty(Navigator.prototype, "clipboard", {
          configurable: true,
          get: function () {
            return { writeText: function () { return Promise.reject(new Error("NotAllowedError")); } };
          },
        });
        document.execCommand = function (command) {
          if (command === "copy") {
            var active = document.activeElement;
            window.__wsrCopyFallback.push(active && typeof active.value === "string" ? active.value : "");
            return true;
          }
          return window.__wsrOrigExecCommand.call(document, command);
        };
        return true;
      })()`);
      if (deniedSetup !== true) throw new Error("failed to simulate denied clipboard API");
      try {
        const rowContext = async (text) => {
          const ok = await evaluate(`(function(){
            var rows = Array.from(document.querySelectorAll(".treeRow"));
            var row = rows.find(function(item){ return item.textContent.trim() === ${JSON.stringify(text)}; });
            if (!row) return false;
            row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
            return true;
          })()`);
          if (!ok) throw new Error(`tree row missing for copy fallback: ${text}`);
          await waitFor(`document.querySelector(".wsr-menu") !== null`, `tree copy menu for ${text}`);
        };
        const openTabMenu = async (label) => {
          const opened = await evaluate(`(function(){
            var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(el){ return el.textContent.includes("hello.txt"); });
            if (!tab) return false;
            var btn = tab.querySelector(".wsr-tabMenuBtn");
            if (!btn) return false;
            btn.click();
            return true;
          })()`);
          if (opened !== true) throw new Error(`hello tab menu button missing for ${label}`);
          await waitFor(`document.querySelector(".wsr-menu") !== null`, `tab copy menu opened for ${label}`);
        };
        const expectedAbsolute = path.join(workspace, "hello.txt").replace(/\\/g, "/");

        await rowContext("hello.txt");
        await clickText(".wsr-menuRow", "复制绝对路径");
        await waitFor(`window.__wsrCopyFallback.length === 1`, "tree copy-absolute fallback");
        await waitFor(`document.getElementById("status")?.textContent.includes("已复制。") === true`, "tree copy success status");
        const copiedAbsolute = await evaluate(`window.__wsrCopyFallback[0]`);
        if (copiedAbsolute !== expectedAbsolute) {
          throw new Error(`tree absolute copy mismatch: ${JSON.stringify({ copiedAbsolute, expectedAbsolute })}`);
        }

        await rowContext("hello.txt");
        await clickText(".wsr-menuRow", "复制文件名");
        await waitFor(`window.__wsrCopyFallback.length === 2`, "tree copy-name fallback");
        const copiedTreeName = await evaluate(`window.__wsrCopyFallback[1]`);
        if (copiedTreeName !== "hello.txt") throw new Error(`tree file-name copy mismatch: ${JSON.stringify(copiedTreeName)}`);

        await rowContext("hello.txt");
        await clickText(".wsr-menuRow", "复制相对路径");
        await waitFor(`window.__wsrCopyFallback.length === 3`, "tree copy-relative fallback");
        const copiedRelative = await evaluate(`window.__wsrCopyFallback[2]`);
        if (copiedRelative !== "hello.txt") throw new Error(`tree relative copy mismatch: ${JSON.stringify(copiedRelative)}`);

        await openTabMenu("copy-name");
        await clickText(".wsr-menuRow", "复制文件名");
        await waitFor(`window.__wsrCopyFallback.length === 4`, "tab copy-name fallback");
        const copiedTabName = await evaluate(`window.__wsrCopyFallback[3]`);
        if (copiedTabName !== "hello.txt") throw new Error(`tab file-name copy mismatch: ${JSON.stringify(copiedTabName)}`);

        await openTabMenu("copy-absolute");
        await clickText(".wsr-menuRow", "复制绝对路径");
        await waitFor(`window.__wsrCopyFallback.length === 5`, "tab copy-absolute fallback");
        const copiedTabAbsolute = await evaluate(`window.__wsrCopyFallback[4]`);
        if (copiedTabAbsolute !== expectedAbsolute) {
          throw new Error(`tab absolute copy mismatch: ${JSON.stringify({ copiedTabAbsolute, expectedAbsolute })}`);
        }
      } finally {
        await evaluate(`(function(){
          if (window.__wsrClipboardDesc) Object.defineProperty(Navigator.prototype, "clipboard", window.__wsrClipboardDesc);
          else delete Navigator.prototype.clipboard;
          document.execCommand = window.__wsrOrigExecCommand;
          delete window.__wsrCopyFallback;
          delete window.__wsrClipboardDesc;
          delete window.__wsrOrigExecCommand;
          return true;
        })()`);
      }
    });

    await check("tree context menu adds a directory search config and switches to it", async () => {
      const rowContext = async (text) => {
        const ok = await evaluate(`(function(){
          var rows = Array.from(document.querySelectorAll(".treeRow"));
          var row = rows.find(function(item){ return item.textContent.trim() === ${JSON.stringify(text)}; });
          if (!row) return false;
          row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 130, clientY: 140 }));
          return true;
        })()`);
        if (!ok) throw new Error(`tree row missing for directory search config: ${text}`);
        await waitFor(`document.querySelector(".wsr-menu") !== null`, `directory search config menu for ${text}`);
      };
      const readSearchConfig = async () => evaluate(`(function(){
        var prefs = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}");
        var btn = document.querySelector('button[aria-label="搜索配置"]');
        return {
          include: (prefs.search || {}).include || "",
          hasDir: Object.prototype.hasOwnProperty.call(prefs.search || {}, "dir"),
          mode: (prefs.search || {}).mode || "",
          presets: (prefs.searchPresets || []).map(function(preset){ return { name: preset.name, include: preset.include || "", mode: preset.mode || "" }; }),
          pressed: btn ? btn.getAttribute("data-pressed") : null,
          title: btn ? (btn.getAttribute("title") || "") : "",
          scopeBar: document.querySelector(".wsr-scopeBar") !== null
        };
      })()`);
      const openConfigMenu = async () => {
        await click('button[aria-label="搜索配置"]');
        await waitFor(`document.querySelector(".wsr-menu") !== null`, "search config menu open");
      };
      const closeConfigMenu = async () => {
        await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
        await waitFor(`document.querySelector(".wsr-menu") === null`, "search config menu closed");
      };
      await setSearchMode("name");
      await rowContext("scope-dir");
      const menuText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      if (!menuText.includes("在此目录下搜索")) throw new Error(`folder menu missing search item: ${menuText}`);
      await clickText(".wsr-menuRow", "在此目录下搜索");
      await waitFor(
        `document.querySelector(".wsr-scopeBar") === null && document.querySelector('button[aria-label="搜索配置"]')?.getAttribute("data-pressed") === "true"`,
        "directory search config applied",
      );
      await waitFor(`document.activeElement?.id === "searchInput"`, "directory config focuses search input");
      const created = await readSearchConfig();
      if (
        created.include !== "scope-dir/**" ||
        created.hasDir !== false ||
        created.presets.length !== 1 ||
        created.presets[0].name !== "在 scope-dir 下搜索" ||
        created.presets[0].include !== "scope-dir/**" ||
        created.pressed !== "true" ||
        !created.title.includes("在 scope-dir 下搜索") ||
        created.scopeBar !== false
      ) {
        throw new Error(`directory config creation mismatch: ${JSON.stringify(created)}`);
      }
      await click('button[aria-label="过滤"]');
      await waitFor(
        `document.querySelector(".wsr-filters") !== null && document.querySelector(".wsr-filters textarea")?.value === "scope-dir/**"`,
        "directory include glob shown in filter panel",
      );
      const filterInclude = await evaluate(`document.querySelector(".wsr-filters textarea")?.value || ""`);
      if (filterInclude !== "scope-dir/**") throw new Error(`filter panel include mismatch: ${JSON.stringify(filterInclude)}`);
      await clickText(".wsr-filterFoot button", "完成");
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filter panel closed after directory config check");
      await openConfigMenu();
      const checkedName = await evaluate(`document.querySelector(".wsr-menuRow.wsr-menuChecked")?.textContent || ""`);
      if (!checkedName.includes("在 scope-dir 下搜索")) {
        throw new Error(`directory config not checked in menu: ${JSON.stringify(checkedName)}`);
      }
      await closeConfigMenu();

      await setValue("#searchInput", "hello");
      await waitFor(
        `document.querySelector(".wsr-searchPanel") !== null && document.querySelector(".wsr-searchRow") === null && document.querySelector(".wsr-empty")?.textContent.includes("没有匹配的文件") === true`,
        "directory config restricts name search",
      );

      await openConfigMenu();
      await clickText(".wsr-menuRow", "恢复默认搜索配置");
      await waitFor(
        `document.querySelector(".wsr-searchStop") === null && Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("hello.txt"); })`,
        "switching to default config reruns workspace-wide",
      );
      const reset = await readSearchConfig();
      if (reset.include !== "" || reset.pressed !== null || reset.presets.length !== 1) {
        throw new Error(`default config reset mismatch: ${JSON.stringify(reset)}`);
      }
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null && document.getElementById("searchInput")?.value === ""`, "cleared before reusing directory config");

      await rowContext("scope-dir");
      await clickText(".wsr-menuRow", "在此目录下搜索");
      await waitFor(
        `document.querySelector('button[aria-label="搜索配置"]')?.getAttribute("data-pressed") === "true"`,
        "reused directory config applied",
      );
      const reused = await readSearchConfig();
      if (reused.include !== "scope-dir/**" || reused.presets.length !== 1) {
        throw new Error(`directory config reuse mismatch: ${JSON.stringify(reused)}`);
      }
      await setSearchMode("content");
      await setValue("#searchInput", "scopetoken");
      await waitFor(
        `document.querySelector(".wsr-searchStop") === null && document.querySelectorAll(".wsr-hitGroup").length >= 1`,
        "scoped content groups",
      );
      const groupPaths = await evaluate(`Array.from(document.querySelectorAll(".wsr-hitGroupHead")).map(function(row){ return row.getAttribute("title"); }).sort()`);
      if (groupPaths.length !== 2 || groupPaths[0] !== "scope-dir/alpha.txt" || groupPaths[1] !== "scope-dir/inner/beta.txt") {
        throw new Error(`scoped content group paths mismatch: ${JSON.stringify(groupPaths)}`);
      }
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null && document.getElementById("searchInput")?.value === ""`, "cleared before restoring default config");
      await openConfigMenu();
      await clickText(".wsr-menuRow", "恢复默认搜索配置");
      await waitFor(
        `(function(){
          var prefs = JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}");
          return ((prefs.search || {}).include || "") === "";
        })()`,
        "default search config restored",
      );
    });

    await check("file toolbar collapse + narrow more menu + type bar collapse", async () => {
      const readWorkspace = async () => evaluate(`JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}")`);
      await click(".wsr-filebarToggle");
      await waitFor(`document.querySelector(".wsr-filebar") === null && document.querySelector(".wsr-filebarHandle") !== null`, "filebar collapsed");
      let workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.fileBarCollapsed !== true) throw new Error("fileBarCollapsed not persisted");
      await click(".wsr-filebarHandle");
      await waitFor(`document.querySelector(".wsr-filebar") !== null && document.querySelector(".wsr-filebarHandle") === null`, "filebar restored");
      workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.fileBarCollapsed !== false) throw new Error("fileBarCollapsed restore not persisted");

      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 420, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      await sleep(300);
      const narrow = await evaluate(`({
        more: getComputedStyle(document.querySelector(".wsr-filebarMore")).display,
        secondary: getComputedStyle(document.querySelector(".wsr-filebarSecondary")).display
      })`);
      if (narrow.more === "none" || narrow.secondary !== "none") throw new Error(`narrow filebar mismatch: ${JSON.stringify(narrow)}`);
      await click(".wsr-filebarMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "narrow more menu");
      await screenshot("standalone-ui-smoke-narrow-more.png");
      const moreText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      for (const label of ["收起文件工具栏", "区分大小写", "使用正则表达式"]) {
        if (!moreText.includes(label)) throw new Error(`more menu missing: ${label} :: ${moreText}`);
      }
      for (const moved of ["新建文件", "新建目录", "刷新文件树"]) {
        if (moreText.includes(moved)) throw new Error(`more menu should not host tree actions: ${moved} :: ${moreText}`);
      }
      await clickText(".wsr-menuRow", "区分大小写");
      const prefsAfterCase = await evaluate(`JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}")`);
      if (!prefsAfterCase.search || prefsAfterCase.search.caseSensitive !== true) throw new Error("more menu case toggle not persisted");
      await click(".wsr-filebarMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "narrow more menu reopen");
      await clickText(".wsr-menuRow", "区分大小写");
      await click(".wsr-filebarMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "narrow more menu third");
      await clickText(".wsr-menuRow", "收起文件工具栏");
      await waitFor(`document.querySelector(".wsr-filebarHandle") !== null`, "collapse via more menu");
      await click(".wsr-filebarHandle");
      await waitFor(`document.querySelector(".wsr-filebar") !== null`, "filebar restored from more collapse");

      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 300, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      await sleep(300);
      const findOptsHidden = await evaluate(`Array.from(document.querySelectorAll(".wsr-filebar .wsr-findOpt")).every(function(node){ return getComputedStyle(node).display === "none"; })`);
      if (findOptsHidden !== true) throw new Error("narrow <=340px must hide Aa/.* inline toggles");
      const narrowBar = await evaluate(`(function(){
        var bar = document.querySelector(".wsr-filebar");
        var toggle = document.querySelector(".wsr-filebarTreeToggle");
        var input = document.querySelector(".wsr-filebarInput");
        return {
          overflow: bar ? bar.scrollWidth - bar.clientWidth : 999,
          toggleVisible: toggle ? getComputedStyle(toggle).display !== "none" : false,
          inputWidth: input ? Math.round(input.getBoundingClientRect().width) : 0
        };
      })()`);
      if (narrowBar.toggleVisible !== true) throw new Error(`tree toggle must stay visible at 300px: ${JSON.stringify(narrowBar)}`);
      if (narrowBar.overflow > 1) throw new Error(`filebar overflows at 300px: ${JSON.stringify(narrowBar)}`);
      if (narrowBar.inputWidth < 40) throw new Error(`search input too narrow at 300px: ${JSON.stringify(narrowBar)}`);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1480, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId);
      await sleep(250);

      await click("#typeBarToggle");
      await waitFor(`document.querySelector(".wsr-typeBar") === null`, "type bar collapsed");
      workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.typeBarCollapsed !== true) throw new Error("typeBarCollapsed not persisted");
      await click("#typeBarToggle");
      await waitFor(`document.querySelector(".wsr-typeBar") !== null`, "type bar restored");
      workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.typeBarCollapsed !== false) throw new Error("typeBarCollapsed restore not persisted");
    });

    await check("file tree collapse: toolbar toggle, persistence, reveal active, search auto-expand, empty state", async () => {
      const readWorkspace = async () => evaluate(`JSON.parse(localStorage.getItem("dsh.workspace-region.v1.ui") || "{}")`);
      await click('[data-type="file"]');
      await waitFor(`document.querySelector(".wsr-treePane") !== null`, "file view for tree collapse");
      const ensureDirOpen = async (label) => {
        const state = await evaluate(`(function(){
          var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){
            return item.textContent.trim() === ${JSON.stringify(label)};
          });
          if (!row) return "missing";
          if (row.getAttribute("aria-expanded") === "false") { row.click(); return "opened"; }
          return "already";
        })()`);
        if (state === "missing") throw new Error(`tree dir row missing: ${label}`);
        await sleep(150);
      };
      await ensureDirOpen("src");
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.trim() === "nested"; })`, "src expanded for tree collapse");
      await ensureDirOpen("nested");
      await waitFor(`Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("deep.txt"); })`, "nested expanded for tree collapse");
      await clickText(".treeRow", "deep.txt");
      await waitFor(`document.getElementById("fileTitle")?.textContent === "deep.txt"`, "deep.txt active for tree collapse");
      await clickText(".treeRow", "nested");
      await waitFor(`!Array.from(document.querySelectorAll(".treeRow")).some(function(row){ return row.textContent.includes("deep.txt"); })`, "nested collapsed before tree collapse toggle");

      const beforeWidths = await evaluate(`({
        content: document.querySelector(".wsr-contentPane").getBoundingClientRect().width,
        main: document.querySelector(".wsr-main").getBoundingClientRect().width
      })`);
      const toggleBefore = await evaluate(`(function(){
        var btn = document.querySelector(".wsr-filebarTreeToggle");
        return btn ? {
          pressed: btn.getAttribute("aria-pressed"),
          label: btn.getAttribute("aria-label"),
          display: getComputedStyle(btn).display
        } : null;
      })()`);
      if (!toggleBefore || toggleBefore.pressed !== "true" || toggleBefore.label !== "收起文件树" || toggleBefore.display === "none") {
        throw new Error(`tree toggle initial state wrong: ${JSON.stringify(toggleBefore)}`);
      }

      await click(".wsr-filebarTreeToggle");
      await waitFor(
        `document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") === "true" && getComputedStyle(document.querySelector(".wsr-treePane")).display === "none"`,
        "tree pane hidden",
      );
      let workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.treeCollapsed !== true) throw new Error("treeCollapsed not persisted");
      const afterCollapse = await evaluate(`({
        content: document.querySelector(".wsr-contentPane").getBoundingClientRect().width,
        main: document.querySelector(".wsr-main").getBoundingClientRect().width,
        toggleLabel: document.querySelector(".wsr-filebarTreeToggle").getAttribute("aria-label"),
        togglePressed: document.querySelector(".wsr-filebarTreeToggle").getAttribute("aria-pressed"),
        treeMounted: document.querySelector(".wsr-treePane") !== null
      })`);
      if (afterCollapse.toggleLabel !== "展开文件树" || afterCollapse.togglePressed !== "false") {
        throw new Error(`tree toggle collapsed state wrong: ${JSON.stringify(afterCollapse)}`);
      }
      if (afterCollapse.treeMounted !== true) throw new Error("tree pane unmounted instead of kept hidden");
      if (afterCollapse.content < afterCollapse.main - 2) {
        throw new Error(`content did not fill width after tree collapse: ${JSON.stringify({ beforeWidths, afterCollapse })}`);
      }
      if (afterCollapse.content <= beforeWidths.content + 100) {
        throw new Error(`content did not grow after tree collapse: ${JSON.stringify({ beforeWidths, afterCollapse })}`);
      }
      await screenshot("standalone-ui-smoke-tree-collapsed.png");

      await click(".wsr-filebarTreeToggle");
      await waitFor(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true"`, "tree pane visible again");
      await waitFor(
        `(function(){
          var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("deep.txt"); });
          return row !== undefined && row.getAttribute("data-revealed") === "true";
        })()`,
        "active file revealed after expanding tree",
        8000,
      );
      workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.treeCollapsed !== false) throw new Error("treeCollapsed false not persisted");
      const expandedAncestors = await evaluate(`(function(){
        var rows = Array.from(document.querySelectorAll(".treeRow"));
        var src = rows.find(function(item){ return item.textContent.trim() === "src"; });
        var nested = rows.find(function(item){ return item.textContent.trim() === "nested"; });
        return { src: src ? src.getAttribute("aria-expanded") : null, nested: nested ? nested.getAttribute("aria-expanded") : null };
      })()`);
      if (expandedAncestors.src !== "true" || expandedAncestors.nested !== "true") {
        throw new Error(`ancestors not expanded on reveal: ${JSON.stringify(expandedAncestors)}`);
      }

      // Narrow column: tree and content are mutually exclusive full-height
      // views (drill-down). A file is active, so the narrow layout starts on
      // the content view; the toolbar toggle switches to the full-height tree
      // and reveals the active file, and clicking a file drills back in.
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 420, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      await sleep(300);
      const narrowContentState = await evaluate(`(function(){
        var btn = document.querySelector(".wsr-filebarTreeToggle");
        var secondary = document.querySelector(".wsr-filebarSecondary");
        var main = document.querySelector(".wsr-main");
        var tree = document.querySelector(".wsr-treePane");
        var content = document.querySelector(".wsr-contentPane");
        return {
          toggle: btn ? getComputedStyle(btn).display : "missing",
          toggleLabel: btn ? btn.getAttribute("aria-label") : "missing",
          togglePressed: btn ? btn.getAttribute("aria-pressed") : "missing",
          secondary: secondary ? getComputedStyle(secondary).display : "missing",
          mainDir: main ? getComputedStyle(main).flexDirection : "missing",
          view: main ? main.getAttribute("data-narrow-view") : "missing",
          treeDisplay: tree ? getComputedStyle(tree).display : "missing",
          contentDisplay: content ? getComputedStyle(content).display : "missing",
          contentHeight: content ? content.getBoundingClientRect().height : 0,
          contentWidth: content ? content.getBoundingClientRect().width : 0,
          mainHeight: main ? main.getBoundingClientRect().height : 0,
          mainWidth: main ? main.getBoundingClientRect().width : 0
        };
      })()`);
      if (
        narrowContentState.toggle === "none" ||
        narrowContentState.secondary !== "none" ||
        narrowContentState.mainDir !== "column" ||
        narrowContentState.view !== "content" ||
        narrowContentState.treeDisplay !== "none" ||
        narrowContentState.contentDisplay === "none" ||
        narrowContentState.toggleLabel !== "展开文件树" ||
        narrowContentState.togglePressed !== "false"
      ) {
        throw new Error(`narrow content view mismatch: ${JSON.stringify(narrowContentState)}`);
      }
      if (narrowContentState.contentHeight < narrowContentState.mainHeight - 2 || narrowContentState.contentWidth < narrowContentState.mainWidth - 2) {
        throw new Error(`narrow content did not fill main: ${JSON.stringify(narrowContentState)}`);
      }
      await screenshot("standalone-ui-smoke-narrow-content.png");

      await click(".wsr-filebarTreeToggle");
      await waitFor(
        `document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "tree" && document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true"`,
        "narrow full-height tree view",
      );
      await waitFor(
        `(function(){
          var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("deep.txt"); });
          return row !== undefined && row.getAttribute("data-revealed") === "true";
        })()`,
        "active file revealed in narrow tree view",
        8000,
      );
      const narrowTreeState = await evaluate(`(function(){
        var btn = document.querySelector(".wsr-filebarTreeToggle");
        var main = document.querySelector(".wsr-main");
        var tree = document.querySelector(".wsr-treePane");
        var content = document.querySelector(".wsr-contentPane");
        return {
          treeDisplay: getComputedStyle(tree).display,
          contentDisplay: getComputedStyle(content).display,
          treeHeight: tree.getBoundingClientRect().height,
          treeWidth: tree.getBoundingClientRect().width,
          mainHeight: main.getBoundingClientRect().height,
          mainWidth: main.getBoundingClientRect().width,
          toggleLabel: btn.getAttribute("aria-label"),
          togglePressed: btn.getAttribute("aria-pressed"),
          toggleDisabled: btn.disabled === true
        };
      })()`);
      if (
        narrowTreeState.treeDisplay === "none" ||
        narrowTreeState.contentDisplay !== "none" ||
        narrowTreeState.toggleLabel !== "收起文件树" ||
        narrowTreeState.togglePressed !== "true" ||
        narrowTreeState.toggleDisabled === true
      ) {
        throw new Error(`narrow tree view mismatch: ${JSON.stringify(narrowTreeState)}`);
      }
      if (narrowTreeState.treeHeight < narrowTreeState.mainHeight - 2 || narrowTreeState.treeWidth < narrowTreeState.mainWidth - 2) {
        throw new Error(`narrow tree did not fill main: ${JSON.stringify(narrowTreeState)}`);
      }
      await screenshot("standalone-ui-smoke-narrow-tree.png");

      await clickText(".treeRow", "hello.txt");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "hello.txt" &&
         document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "content" &&
         getComputedStyle(document.querySelector(".wsr-treePane")).display === "none"`,
        "narrow file click drills into full-height content",
      );
      const narrowDrillState = await evaluate(`(function(){
        var content = document.querySelector(".wsr-contentPane");
        var main = document.querySelector(".wsr-main");
        return {
          contentDisplay: getComputedStyle(content).display,
          contentHeight: content.getBoundingClientRect().height,
          mainHeight: main.getBoundingClientRect().height
        };
      })()`);
      if (narrowDrillState.contentDisplay === "none" || narrowDrillState.contentHeight < narrowDrillState.mainHeight - 2) {
        throw new Error(`narrow drilled content did not fill main: ${JSON.stringify(narrowDrillState)}`);
      }
      workspaceData = await readWorkspace();
      if (!workspaceData.tabs || workspaceData.tabs.treeCollapsed !== false) {
        throw new Error(`narrow file drill-down must not rewrite treeCollapsed: ${JSON.stringify(workspaceData.tabs && workspaceData.tabs.treeCollapsed)}`);
      }
      await screenshot("standalone-ui-smoke-narrow-drill.png");
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(150);

      // Starting a new search auto-expands a collapsed tree.
      if (hasRg) {
        await click(".wsr-filebarTreeToggle");
        await waitFor(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") === "true"`, "tree collapsed before search");
        await setSearchMode("content");
        await setValue("#searchInput", "deep hay");
        await waitFor(
          `document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true" && document.querySelectorAll(".wsr-hitGroup").length >= 1`,
          "search auto-expands collapsed tree",
        );
        await click('button[aria-label="清除搜索"]');
        await waitFor(`document.getElementById("tree") !== null`, "search cleared after auto-expand");
        workspaceData = await readWorkspace();
        if (!workspaceData.tabs || workspaceData.tabs.treeCollapsed !== false) throw new Error("auto-expand did not persist visible tree");
      }

      // Collapsed tree with no open tabs explains the state and offers an expand button.
      await click(".wsr-filebarTreeToggle");
      await waitFor(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") === "true"`, "tree collapsed before close-all");
      await click(".wsr-tabStripMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab strip more menu for close all");
      await clickText(".wsr-menuRow", "关闭全部");
      await waitFor(
        `document.querySelectorAll(".wsr-tab").length === 0 && document.getElementById("preview")?.textContent.includes("文件树已收起") === true`,
        "collapsed tree empty state",
      );
      const emptyState = await evaluate(`(function(){
        var box = document.getElementById("preview");
        var btn = box ? box.querySelector("button") : null;
        return { text: box ? box.textContent : "", button: btn ? btn.textContent : "" };
      })()`);
      if (!emptyState.text.includes("展开文件树") || !emptyState.button.includes("展开文件树")) {
        throw new Error(`collapsed empty state mismatch: ${JSON.stringify(emptyState)}`);
      }
      await clickText("#preview button", "展开文件树");
      await waitFor(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true"`, "empty state expands tree");
    });

    await check("editor: gutter, wrap-aware go-to-line/find, Ctrl+S keeps editing, regex single replace", async () => {
      await clickText(".treeRow", "wrap.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("wrap line 1") === true`, "wrap preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null && document.querySelector(".wsr-editorGutter") !== null`, "wrap editor + gutter");
      await waitFor(`document.querySelector('.wsr-editorLineNo[data-line="1"]') !== null`, "gutter line 1");

      const expectedTopExpr = (line) => `(function(){
        var area = document.getElementById("editor");
        var cs = getComputedStyle(area);
        var lineHeight = parseFloat(cs.lineHeight);
        var paddingTop = parseFloat(cs.paddingTop) || 0;
        var paddingLeft = parseFloat(cs.paddingLeft) || 0;
        var paddingRight = parseFloat(cs.paddingRight) || 0;
        var width = Math.max(0, area.clientWidth - paddingLeft - paddingRight);
        var probe = document.createElement("div");
        probe.style.position = "absolute";
        probe.style.left = "-99999px";
        probe.style.top = "0";
        probe.style.visibility = "hidden";
        probe.style.pointerEvents = "none";
        probe.style.width = width + "px";
        probe.style.whiteSpace = "pre-wrap";
        probe.style.overflowWrap = "anywhere";
        probe.style.wordBreak = "normal";
        probe.style.fontFamily = cs.fontFamily;
        probe.style.fontSize = cs.fontSize;
        probe.style.fontWeight = cs.fontWeight;
        probe.style.fontStyle = cs.fontStyle;
        probe.style.letterSpacing = cs.letterSpacing;
        probe.style.wordSpacing = cs.wordSpacing;
        probe.style.tabSize = cs.tabSize;
        probe.style.lineHeight = lineHeight + "px";
        probe.style.padding = "0";
        probe.style.margin = "0";
        probe.style.border = "0";
        probe.style.boxSizing = "content-box";
        var lines = area.value.replace(/\\r\\n?/g, "\\n").split("\\n");
        var total = 0;
        for (var i = 0; i < ${line} - 1; i += 1) {
          var row = document.createElement("div");
          row.style.display = "block";
          row.style.whiteSpace = "pre-wrap";
          row.style.overflowWrap = "anywhere";
          row.style.wordBreak = "normal";
          row.style.minHeight = lineHeight + "px";
          row.textContent = lines[i] || "";
          probe.appendChild(row);
        }
        document.body.appendChild(probe);
        var height = probe.getBoundingClientRect().height;
        document.body.removeChild(probe);
        var rowsBefore = Math.max(0, Math.round(height / lineHeight));
        var top = paddingTop + rowsBefore * lineHeight;
        var expectedScroll = Math.max(0, top - Math.max(0, (area.clientHeight - lineHeight) / 2));
        return { top: top, expectedScroll: expectedScroll, lineHeight: lineHeight };
      })()`;

      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "go-to-line input");
      await setValue(".wsr-goToLineInput", "35");
      await pressEnter(".wsr-goToLineInput");
      await waitFor(`document.getElementById("editor") !== null && document.getElementById("toggleGoToLine")?.getAttribute("data-pressed") !== "true"`, "go-to-line jumped");
      const jumpCheck = await evaluate(`(function(){
        var area = document.getElementById("editor");
        var expected = ${expectedTopExpr(35)};
        var line35 = document.querySelector('.wsr-editorLineNo[data-line="35"]');
        return {
          scrollTop: area.scrollTop,
          expected: expected.expectedScroll,
          expectedTop: expected.top,
          lineHeight: expected.lineHeight,
          clientHeight: area.clientHeight,
          clientWidth: area.clientWidth,
          hookTop: line35 ? parseFloat(line35.style.top) : -1,
          selectionStart: area.selectionStart,
          line35Number: line35 !== null
        };
      })()`);
      if (Math.abs(jumpCheck.scrollTop - jumpCheck.expected) > 24 || jumpCheck.selectionStart < 0 || jumpCheck.line35Number !== true) {
        throw new Error(`wrap-aware go-to-line scroll mismatch: ${JSON.stringify(jumpCheck)}`);
      }

      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "editor find bar");
      await setValue(".wsr-findInput", "WRAP_LATE_TOKEN");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "1/1"`, "editor find count");
      await pressEnter(".wsr-findInput");
      await waitFor(`(function(){ var area=document.getElementById("editor"); return area && area.value.slice(area.selectionStart, area.selectionEnd) === "WRAP_LATE_TOKEN"; })()`, "editor find selection");
      const findScroll = await evaluate(`(function(){
        var area = document.getElementById("editor");
        var expected = ${expectedTopExpr(30)};
        return { scrollTop: area.scrollTop, expected: expected.expectedScroll };
      })()`);
      if (Math.abs(findScroll.scrollTop - findScroll.expected) > 3) {
        throw new Error(`wrap-aware find scroll mismatch: ${JSON.stringify(findScroll)}`);
      }
      await click('button[aria-label="关闭查找"]');
      await waitFor(`document.querySelector(".wsr-findBar") === null`, "editor find closed");

      await setValue("#editor", "wrap line 1\nchanged by ctrl s\n");
      await evaluate(`(function(){
        var area = document.getElementById("editor");
        area.focus();
        area.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await sleep(250);
      if (!readFileSync(path.join(workspace, "wrap.txt"), "utf8").includes("changed by ctrl s")) {
        throw new Error("Ctrl+S did not save the editor draft");
      }
      if ((await evaluate(`document.getElementById("editor") !== null`)) !== true) {
        throw new Error("Ctrl+S did not keep editing state");
      }
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "wrap editor cancelled");

      await clickText(".treeRow", "regex.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("item 12") === true`, "regex preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "regex editor");
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "regex find bar");
      await clickText(".wsr-findBar .wsr-findOpt", ".*");
      await setValue(".wsr-findInput", "item (\\d+)");
      await click('button[aria-label="展开 / 收起替换"]');
      await waitFor(`document.querySelector(".wsr-findBar .wsr-replaceInput") !== null`, "regex replace input");
      await setValue(".wsr-findBar .wsr-replaceInput", "ITEM $1");
      await clickText(".wsr-findBar button", "替换");
      await waitFor(`document.getElementById("editor").value.includes("ITEM 12") === true`, "regex single replace expands groups");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "regex editor cancelled");
    });

    await check("editor find navigation keeps query focus and highlights the active match", async () => {
      await clickText(".treeRow", "find-highlight.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("FIND_HIGHLIGHT first match") === true`, "find highlight preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null && document.querySelector(".wsr-editorGutter") !== null`, "find highlight editor");
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "editor find bar for highlight");
      await setValue(".wsr-findInput", "FIND_HIGHLIGHT");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "1/2"`, "editor find count 1/2");

      const readHighlight = () => evaluate(`(function(){
        var area = document.getElementById("editor");
        var active = document.activeElement;
        var hits = Array.from(document.querySelectorAll(".wsr-editorFindHit"));
        var areaRect = area ? area.getBoundingClientRect() : null;
        return {
          count: document.querySelector(".wsr-findCount")?.textContent || "",
          activeClass: active ? active.className : "",
          selection: area ? area.value.slice(area.selectionStart, area.selectionEnd) : "",
          hits: hits.map(function(hit){
            var r = hit.getBoundingClientRect();
            return {
              line: hit.getAttribute("data-line"),
              top: r.top,
              bottom: r.bottom,
              left: r.left,
              right: r.right,
              width: r.width,
              height: r.height,
              inView: areaRect ? (r.bottom > areaRect.top && r.top < areaRect.bottom && r.right > areaRect.left && r.left < areaRect.right) : false
            };
          })
        };
      })()`);
      const assertHighlight = async (label, line) => {
        const state = await readHighlight();
        const hit = state.hits[0];
        if (
          state.activeClass !== "wsr-findInput" ||
          state.selection !== "FIND_HIGHLIGHT" ||
          state.hits.length !== 1 ||
          hit.line !== line ||
          hit.inView !== true ||
          !(hit.width > 0 && hit.height > 0)
        ) {
          throw new Error(`${label}: editor find highlight mismatch: ${JSON.stringify(state)}`);
        }
        return hit;
      };

      // Enter in the find input moves to the second match without stealing focus.
      await pressEnter(".wsr-findInput");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "2/2"`, "editor find count 2/2");
      await waitFor(`document.querySelector('.wsr-editorFindHit[data-line="80"]') !== null`, "editor find highlight line 80");
      await assertHighlight("editor find match 2", "80");
      await screenshot("standalone-ui-smoke-editor-find-highlight.png");

      // A second Enter wraps back to the first match near the top.
      await pressEnter(".wsr-findInput");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "1/2"`, "editor find wrapped back 1/2");
      await waitFor(`document.querySelector('.wsr-editorFindHit[data-line="2"]') !== null`, "editor find highlight line 2");
      await assertHighlight("editor find match 1", "2");

      // Scrolling the textarea keeps the overlay in content space.
      const beforeScroll = await readHighlight();
      const scrollDelta = await evaluate(`(function(){
        var area = document.getElementById("editor");
        var next = Math.min(area.scrollHeight - area.clientHeight, area.scrollTop + 24);
        var delta = next - area.scrollTop;
        area.scrollTop = next;
        return delta;
      })()`);
      await waitFor(
        `(function(){ var hit=document.querySelector(".wsr-editorFindHit"); return hit !== null && Math.abs(hit.getBoundingClientRect().top - ${JSON.stringify(beforeScroll.hits[0].top - scrollDelta)}) < 2; })()`,
        "editor find highlight scroll sync",
      );

      await click('button[aria-label="关闭查找"]');
      await waitFor(
        `document.querySelector(".wsr-findBar") === null && document.querySelectorAll(".wsr-editorFindHit").length === 0`,
        "editor find highlight cleared on close",
      );
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "find highlight editor cancelled");
    });

    await check("in-file find anchors to the visible content", async () => {
      await clickText(".treeRow", "big-lines.txt");
      await waitFor(`document.querySelector(".wsr-code[data-chunked='true']") !== null`, "chunked preview for find anchor");
      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "go-to-line for find anchor");
      await setValue(".wsr-goToLineInput", "2000");
      await pressEnter(".wsr-goToLineInput");
      await waitFor(`document.querySelector(".wsr-code")?.scrollTop > 30000`, "code scrolled near line 2000");
      const codeBefore = await evaluate(`document.querySelector(".wsr-code").scrollTop`);
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "code find bar for anchor");
      await setValue(".wsr-findInput", "content");
      await waitFor(
        `(function(){ var text=document.querySelector(".wsr-findCount")?.textContent || ""; var parts=text.split("/"); return parts.length===2 && parts[1]==="2600" && parseInt(parts[0],10) > 1500; })()`,
        "code find anchors to visible match",
      );
      const codeAnchor = await evaluate(`(function(){
        var box = document.querySelector(".wsr-code");
        var active = document.querySelector(".wsr-findHitActive");
        var row = active ? active.closest(".wsr-codeRow") : null;
        var boxRect = box ? box.getBoundingClientRect() : null;
        var rowRect = row ? row.getBoundingClientRect() : null;
        return {
          scrollTop: box ? box.scrollTop : -1,
          line: row ? parseInt(row.getAttribute("data-line"), 10) : -1,
          inView: !!(boxRect && rowRect && rowRect.bottom > boxRect.top && rowRect.top < boxRect.bottom)
        };
      })()`);
      if (
        codeAnchor.line < 1800 ||
        codeAnchor.line > 2100 ||
        codeAnchor.inView !== true ||
        Math.abs(codeAnchor.scrollTop - codeBefore) > 30
      ) {
        throw new Error(`code find anchor mismatch: ${JSON.stringify({ codeBefore, codeAnchor })}`);
      }
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findBar") === null`, "code find closed after anchor");

      await clickText(".treeRow", "find-highlight.txt");
      await waitFor(`document.getElementById("preview")?.textContent.includes("FIND_HIGHLIGHT first match") === true`, "find anchor preview");
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "find anchor editor");
      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "editor go-to-line for find anchor");
      await setValue(".wsr-goToLineInput", "80");
      await pressEnter(".wsr-goToLineInput");
      await waitFor(`document.getElementById("editor")?.scrollTop > 0`, "editor scrolled to line 80");
      const editorBefore = await evaluate(`document.getElementById("editor").scrollTop`);
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "editor find bar for anchor");
      await setValue(".wsr-findInput", "FIND_HIGHLIGHT");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "2/2"`, "editor find anchors to visible match");
      await waitFor(`document.querySelector('.wsr-editorFindHit[data-line="80"]') !== null`, "editor anchored highlight");
      const editorAnchor = await evaluate(`(function(){
        var area = document.getElementById("editor");
        var hit = document.querySelector('.wsr-editorFindHit[data-line="80"]');
        var areaRect = area.getBoundingClientRect();
        var hitRect = hit ? hit.getBoundingClientRect() : null;
        return {
          scrollTop: area.scrollTop,
          inView: !!(hitRect && hitRect.bottom > areaRect.top && hitRect.top < areaRect.bottom)
        };
      })()`);
      if (editorAnchor.inView !== true || Math.abs(editorAnchor.scrollTop - editorBefore) > 30) {
        throw new Error(`editor find anchor mismatch: ${JSON.stringify({ editorBefore, editorAnchor })}`);
      }
      await pressEnter(".wsr-findInput");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "1/2"`, "editor find navigation wraps from anchored match");
      await waitFor(`document.querySelector('.wsr-editorFindHit[data-line="2"]') !== null`, "editor find wrapped to first match");
      await click('button[aria-label="关闭查找"]');
      await waitFor(`document.querySelector(".wsr-findBar") === null`, "editor find closed after anchor");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "editor anchor cancelled");

      await clickText(".treeRow", "find-scroll.md");
      await waitFor(
        `document.querySelector(".wsr-markdownBody")?.textContent.includes("FIND_ANCHOR_TOKEN bottom match") === true`,
        "markdown find anchor preview",
      );
      await evaluate(`(function(){
        var scroller = document.querySelector(".wsr-mdScroll");
        scroller.scrollTop = scroller.scrollHeight;
        scroller.dispatchEvent(new Event("scroll"));
        return true;
      })()`);
      const mdBefore = await evaluate(`(function(){ var s=document.querySelector(".wsr-mdScroll"); return { scrollTop: s.scrollTop, max: s.scrollHeight - s.clientHeight }; })()`);
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "markdown find bar for anchor");
      await setValue(".wsr-findInput", "FIND_ANCHOR_TOKEN");
      await waitFor(`document.querySelector(".wsr-findCount")?.textContent === "2/2"`, "markdown find anchors to visible match");
      const mdAfter = await evaluate(`(function(){ var s=document.querySelector(".wsr-mdScroll"); return { scrollTop: s.scrollTop, max: s.scrollHeight - s.clientHeight }; })()`);
      if (mdBefore.max > 0 && (mdAfter.scrollTop < mdAfter.max - 80 || Math.abs(mdAfter.scrollTop - mdBefore.scrollTop) > 80)) {
        throw new Error(`markdown find anchor moved viewport: ${JSON.stringify({ mdBefore, mdAfter })}`);
      }
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findBar") === null`, "markdown find closed after anchor");

      await clickText(".treeRow", "big.jsonl");
      await waitFor(`document.querySelector(".wsr-jsonl[data-virtual='true']") !== null`, "jsonl find anchor preview");
      await evaluate(`(function(){
        var list = document.querySelector(".wsr-jsonl");
        list.scrollTop = 999 * 26.5;
        list.dispatchEvent(new Event("scroll"));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-jsonl")?.textContent.includes('name: "item 1000"') === true`, "jsonl scrolled near line 1000");
      const jsonlBefore = await evaluate(`document.querySelector(".wsr-jsonl").scrollTop`);
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findInput") !== null`, "jsonl find bar for anchor");
      await setValue(".wsr-findInput", "item");
      await waitFor(
        `(function(){ var text=document.querySelector(".wsr-findCount")?.textContent || ""; var parts=text.split("/"); return parts.length===2 && parts[1]==="1200" && parseInt(parts[0],10) > 900 && parseInt(parts[0],10) < 1100; })()`,
        "jsonl find anchors to visible match",
      );
      const jsonlAfter = await evaluate(`document.querySelector(".wsr-jsonl").scrollTop`);
      if (Math.abs(jsonlAfter - jsonlBefore) > 40) {
        throw new Error(`jsonl find anchor moved viewport: ${JSON.stringify({ jsonlBefore, jsonlAfter })}`);
      }
      await click("#toggleFind");
      await waitFor(`document.querySelector(".wsr-findBar") === null`, "jsonl find closed after anchor");
    });

    await check("viewer header: auto-save hides save, stays single line while saving at narrow width; manual save shows save", async () => {
      await setToggleByLabel("编辑时自动保存", true);
      await clickText(".treeRow", "performance-stress-30000-lines-header-width-fixture.txt");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "performance-stress-30000-lines-header-width-fixture.txt"`,
        "long-name file preview",
      );
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 300, height: 800, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      await sleep(160);
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "narrow editor");

      const readHeader = async () => evaluate(`(function(){
        var head = document.querySelector(".wsr-viewerHead");
        var actions = document.querySelector(".wsr-viewerActions");
        var title = document.getElementById("fileTitle");
        var meta = document.getElementById("fileMeta");
        if (!head) return null;
        var r = head.getBoundingClientRect();
        var a = actions ? actions.getBoundingClientRect() : null;
        var t = title ? title.getBoundingClientRect() : null;
        var m = meta ? meta.getBoundingClientRect() : null;
        var headStyle = getComputedStyle(head);
        var actionsStyle = actions ? getComputedStyle(actions) : null;
        return {
          headHeight: r.height,
          headTop: r.top,
          headScrollWidth: head.scrollWidth,
          headClientWidth: head.clientWidth,
          headFlexWrap: headStyle.flexWrap,
          actionsFlexWrap: actionsStyle ? actionsStyle.flexWrap : "",
          actionsTop: a ? a.top : 0,
          actionsBottom: a ? a.bottom : 0,
          actionsHeight: a ? a.height : 0,
          titleTop: t ? t.top : 0,
          titleBottom: t ? t.bottom : 0,
          metaTop: m ? m.top : 0,
          metaBottom: m ? m.bottom : 0,
          metaText: meta ? meta.textContent : "",
          saveButton: document.getElementById("saveFile") !== null,
          cancelButton: document.getElementById("cancelEdit") !== null,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth
        };
      })()`);

      const baseline = await readHeader();
      if (
        baseline === null ||
        baseline.saveButton !== false ||
        baseline.cancelButton !== true ||
        baseline.headFlexWrap !== "nowrap" ||
        baseline.actionsFlexWrap !== "nowrap"
      ) {
        throw new Error(`auto-save header baseline mismatch: ${JSON.stringify(baseline)}`);
      }
      await evaluate(`(function(){
        if (!window.__wsrOriginalFetch) window.__wsrOriginalFetch = window.fetch;
        var original = window.__wsrOriginalFetch;
        window.fetch = function(url, options){
          var pathname = String(url || "").split("?")[0];
          if (/\\/fs\\/save$/.test(pathname)) {
            return new Promise(function(resolve, reject){
              window.setTimeout(function(){ original(url, options).then(resolve, reject); }, 600);
            });
          }
          return original(url, options);
        };
        return true;
      })()`);
      await setValue("#editor", "header fixture line 1 edited\nheader fixture line 2\n");
      await waitFor(`document.getElementById("fileMeta")?.textContent.includes("正在保存") === true`, "saving header state");
      const during = await readHeader();
      await waitFor(`document.getElementById("fileMeta")?.textContent.includes("已保存") === true`, "saved header state");
      const after = await readHeader();
      await evaluate(`(function(){
        if (window.__wsrOriginalFetch) {
          window.fetch = window.__wsrOriginalFetch;
          delete window.__wsrOriginalFetch;
        }
        return true;
      })()`);

      for (const [label, snapshot] of [["baseline", baseline], ["saving", during], ["saved", after]]) {
        if (snapshot === null) throw new Error(`${label} header snapshot missing`);
        if (snapshot.saveButton !== false) throw new Error(`${label}: save button shown in auto-save mode`);
        if (snapshot.headFlexWrap !== "nowrap" || snapshot.actionsFlexWrap !== "nowrap") {
          throw new Error(`${label}: header/actions wrap enabled: ${JSON.stringify(snapshot)}`);
        }
        if (snapshot.headHeight > 40 || snapshot.actionsHeight > 32) {
          throw new Error(`${label}: header wrapped into two rows: ${JSON.stringify(snapshot)}`);
        }
        if (
          snapshot.actionsTop < snapshot.headTop - 1 ||
          snapshot.actionsBottom > snapshot.headTop + snapshot.headHeight + 1
        ) {
          throw new Error(`${label}: actions escaped the single-line header: ${JSON.stringify(snapshot)}`);
        }
        if (
          snapshot.titleTop < snapshot.headTop - 1 ||
          snapshot.titleBottom > snapshot.headTop + snapshot.headHeight + 1 ||
          snapshot.metaTop < snapshot.headTop - 1 ||
          snapshot.metaBottom > snapshot.headTop + snapshot.headHeight + 1
        ) {
          throw new Error(`${label}: title/meta wrapped out of header: ${JSON.stringify(snapshot)}`);
        }
        if (snapshot.headScrollWidth > snapshot.headClientWidth + 1 || snapshot.docScrollWidth > snapshot.innerWidth + 1) {
          throw new Error(`${label}: narrow header overflows horizontally: ${JSON.stringify(snapshot)}`);
        }
      }
      if (Math.abs(during.headHeight - baseline.headHeight) > 1) {
        throw new Error(`header height changed while saving: ${JSON.stringify({ baseline, during })}`);
      }
      if (Math.abs(after.headHeight - baseline.headHeight) > 1) {
        throw new Error(`header height changed after saving: ${JSON.stringify({ baseline, after })}`);
      }
      if (!during.metaText.includes("正在保存") || !after.metaText.includes("已保存")) {
        throw new Error(`auto-save metadata states missing: ${JSON.stringify({ during, after })}`);
      }
      if (!readFileSync(path.join(workspace, "performance-stress-30000-lines-header-width-fixture.txt"), "utf8").includes("header fixture line 1 edited")) {
        throw new Error("narrow auto-save did not persist the draft");
      }
      await screenshot("standalone-ui-smoke-viewer-header-narrow.png");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "left auto-save editor");

      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(160);
      await setToggleByLabel("编辑时自动保存", false);
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "manual-save editor");
      if ((await evaluate(`document.getElementById("saveFile") !== null`)) !== true) {
        throw new Error("manual-save mode must show the Save button");
      }
      await setValue("#editor", "manual saved header fixture\n");
      await click("#saveFile");
      await waitFor(
        `document.getElementById("editor") === null && document.getElementById("preview")?.textContent.includes("manual saved header fixture") === true`,
        "manual save returns to preview",
      );
      if (!readFileSync(path.join(workspace, "performance-stress-30000-lines-header-width-fixture.txt"), "utf8").includes("manual saved header fixture")) {
        throw new Error("manual save did not persist the draft");
      }
      await setToggleByLabel("编辑时自动保存", true);
      await waitFor(`document.getElementById("editFile") !== null`, "restored auto-save");
    });

    await check("viewer parity: large preview wraps, gutter/text metrics match editor, wrap switch applies to both", async () => {
      await clickText(".treeRow", "large-wrap-lines.txt");
      await waitFor(
        `document.querySelector(".wsr-code[data-chunked='true'][data-wrap='true']") !== null && document.querySelector('.wsr-codeRow[data-line="25"]') !== null`,
        "big wrap preview",
      );
      const previewMetrics = await evaluate(`(function(){
        var code = document.getElementById("preview");
        var row = code.querySelector('.wsr-codeRow[data-line="25"]');
        var first = code.querySelector('.wsr-codeRow[data-line="1"]');
        var no = row.querySelector(".wsr-codeNo");
        var text = row.querySelector(".wsr-codeText");
        var codeRect = code.getBoundingClientRect();
        var rowRect = row.getBoundingClientRect();
        var noRect = no.getBoundingClientRect();
        var textRect = text.getBoundingClientRect();
        var noCS = getComputedStyle(no);
        var textCS = getComputedStyle(text);
        var codeCS = getComputedStyle(code);
        return {
          chunked: code.getAttribute("data-chunked"),
          wrap: code.getAttribute("data-wrap"),
          rowHeight: rowRect.height,
          lineHeight: parseFloat(codeCS.lineHeight),
          gutterWidth: noRect.width,
          gutterFontSize: noCS.fontSize,
          gutterLineHeight: noCS.lineHeight,
          gutterPaddingLeft: parseFloat(noCS.paddingLeft),
          gutterPaddingRight: parseFloat(noCS.paddingRight),
          gutterBorder: noCS.borderRightWidth,
          textStart: (textRect.left - codeRect.left) + code.scrollLeft + parseFloat(textCS.paddingLeft),
          textPaddingLeft: parseFloat(textCS.paddingLeft),
          textPaddingRight: parseFloat(textCS.paddingRight),
          textLineHeight: textCS.lineHeight,
          codePaddingTop: parseFloat(codeCS.paddingTop),
          firstRowTop: first.getBoundingClientRect().top - codeRect.top + code.scrollTop,
          chunkCount: code.querySelectorAll(".wsr-codeChunk").length,
          rowText: text.textContent
        };
      })()`);
      if (
        previewMetrics.chunked !== "true" ||
        previewMetrics.wrap !== "true" ||
        previewMetrics.chunkCount < 16 ||
        !previewMetrics.rowText.includes("BIG_WRAP_TAIL") ||
        previewMetrics.rowHeight <= previewMetrics.lineHeight * 2
      ) {
        throw new Error(`large preview wrap mismatch: ${JSON.stringify(previewMetrics)}`);
      }
      const tailReachable = await evaluate(`(function(){
        var code = document.getElementById("preview");
        return (code.textContent || "").includes("BIG_WRAP_LATE_TOKEN");
      })()`);
      if (tailReachable !== true) throw new Error("big wrapped file missing tail token");
      await screenshot("standalone-ui-smoke-preview-wrap.png");

      await click("#toggleGoToLine");
      await waitFor(`document.querySelector(".wsr-goToLineInput") !== null`, "big wrap go-to-line bar");
      await setValue(".wsr-goToLineInput", "1400");
      await pressEnter(".wsr-goToLineInput");
      await waitFor(
        `(function(){
          var box = document.getElementById("preview");
          var row = box && box.querySelector('.wsr-codeRow[data-line="1400"]');
          if (!box || !row) return false;
          var b = box.getBoundingClientRect();
          var r = row.getBoundingClientRect();
          return r.top >= b.top - 2 && r.bottom <= b.bottom + 2;
        })()`,
        "chunked go-to-line 1400 visible",
      );

      await click("#editFile");
      await waitFor(
        `document.getElementById("editor") !== null && document.querySelector('.wsr-editorLineNo[data-line="1"]') !== null`,
        "big wrap editor",
      );
      const editorMetrics = await evaluate(`(function(){
        var gutter = document.querySelector(".wsr-editorGutter");
        var area = document.getElementById("editor");
        var lineNo = document.querySelector('.wsr-editorLineNo[data-line="1"]');
        var body = document.querySelector(".wsr-editorBody");
        var gRect = gutter.getBoundingClientRect();
        var aRect = area.getBoundingClientRect();
        var bodyRect = body.getBoundingClientRect();
        var gCS = getComputedStyle(gutter);
        var aCS = getComputedStyle(area);
        var lCS = lineNo ? getComputedStyle(lineNo) : null;
        return {
          gutterWidth: gRect.width,
          gutterFontSize: gCS.fontSize,
          gutterLineHeight: gCS.lineHeight,
          gutterPaddingLeft: lCS ? parseFloat(lCS.paddingLeft) : 0,
          gutterPaddingRight: lCS ? parseFloat(lCS.paddingRight) : 0,
          gutterBorder: gCS.borderRightWidth,
          textStart: (aRect.left - bodyRect.left) + parseFloat(aCS.paddingLeft),
          textPaddingLeft: parseFloat(aCS.paddingLeft),
          textPaddingRight: parseFloat(aCS.paddingRight),
          textLineHeight: aCS.lineHeight,
          areaPaddingTop: parseFloat(aCS.paddingTop),
          firstRowTop: lineNo ? parseFloat(lineNo.style.top) : -1,
          wrapAttr: area.getAttribute("wrap"),
          whiteSpace: aCS.whiteSpace,
          overflowWrap: aCS.overflowWrap
        };
      })()`);
      if (
        Math.abs(previewMetrics.gutterWidth - editorMetrics.gutterWidth) > 0.5 ||
        Math.abs(previewMetrics.textStart - editorMetrics.textStart) > 0.5 ||
        Math.abs(previewMetrics.firstRowTop - editorMetrics.firstRowTop) > 0.5 ||
        Math.abs(previewMetrics.codePaddingTop - editorMetrics.areaPaddingTop) > 0.5 ||
        previewMetrics.gutterFontSize !== editorMetrics.gutterFontSize ||
        previewMetrics.gutterLineHeight !== editorMetrics.gutterLineHeight ||
        previewMetrics.gutterPaddingLeft !== editorMetrics.gutterPaddingLeft ||
        previewMetrics.gutterPaddingRight !== editorMetrics.gutterPaddingRight ||
        previewMetrics.gutterBorder !== editorMetrics.gutterBorder ||
        previewMetrics.textPaddingLeft !== editorMetrics.textPaddingLeft ||
        previewMetrics.textPaddingRight !== editorMetrics.textPaddingRight ||
        previewMetrics.textLineHeight !== editorMetrics.textLineHeight ||
        parseFloat(editorMetrics.textLineHeight) !== previewMetrics.lineHeight ||
        editorMetrics.wrapAttr !== "soft" ||
        editorMetrics.whiteSpace !== "pre-wrap" ||
        editorMetrics.overflowWrap !== "anywhere"
      ) {
        throw new Error(`edit/preview metrics mismatch: ${JSON.stringify({ previewMetrics, editorMetrics })}`);
      }
      await screenshot("standalone-ui-smoke-editor-parity.png");
      await click("#cancelEdit");
      await waitFor(`document.getElementById("editFile") !== null`, "big wrap editor cancelled");

      await setToggleByLabel("长行自动换行", false);
      await waitFor(
        `document.querySelector(".wsr-code[data-wrap='false']") !== null`,
        "preview wrap off",
      );
      const unwrapped = await evaluate(`(function(){
        var code = document.getElementById("preview");
        var row = code.querySelector('.wsr-codeRow[data-line="25"]');
        return {
          rowHeight: row ? row.getBoundingClientRect().height : -1,
          lineHeight: parseFloat(getComputedStyle(code).lineHeight),
          scrollWidth: code.scrollWidth,
          clientWidth: code.clientWidth,
          wrap: code.getAttribute("data-wrap")
        };
      })()`);
      if (
        unwrapped.wrap !== "false" ||
        Math.abs(unwrapped.rowHeight - unwrapped.lineHeight) > 0.5 ||
        unwrapped.scrollWidth <= unwrapped.clientWidth
      ) {
        throw new Error(`preview wrap-off mismatch: ${JSON.stringify(unwrapped)}`);
      }
      await click("#editFile");
      await waitFor(`document.getElementById("editor") !== null`, "wrap-off editor");
      const editorWrapOff = await evaluate(`(function(){
        var area = document.getElementById("editor");
        var cs = getComputedStyle(area);
        return { wrap: area.getAttribute("wrap"), whiteSpace: cs.whiteSpace };
      })()`);
      if (editorWrapOff.wrap !== "off" || editorWrapOff.whiteSpace !== "pre") {
        throw new Error(`editor wrap-off mismatch: ${JSON.stringify(editorWrapOff)}`);
      }
      await click("#cancelEdit");
      await waitFor(`document.querySelector(".wsr-code[data-wrap='false']") !== null`, "back to preview wrap off");
      await setToggleByLabel("长行自动换行", true);
      await waitFor(
        `document.querySelector(".wsr-code[data-wrap='true']") !== null && document.querySelector('.wsr-codeRow[data-line="25"]').getBoundingClientRect().height > 36`,
        "preview wrap restored",
      );
    });

    await check("narrow column viewport (420px) uses single-column drill-down without horizontal overflow", async () => {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 420, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      await sleep(250);
      await click('[data-type="file"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "file view under narrow viewport");
      if (await evaluate(`document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") === "true"`)) {
        await click(".wsr-filebarTreeToggle");
      }
      await waitFor(
        `document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "tree" && document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true"`,
        "narrow tree view before opening hello.txt",
      );
      await clickText(".treeRow", "hello.txt");
      await waitFor(
        `document.getElementById("fileTitle")?.textContent === "hello.txt" && document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "content"`,
        "file preview under narrow viewport",
      );
      await waitFor(`document.querySelector("#preview") !== null && (document.querySelector("#preview").textContent || "").length > 0`, "file preview under narrow viewport");
      const layout = await evaluate(`(function(){
        var main = document.querySelector(".wsr-main");
        var tree = document.querySelector(".wsr-treePane");
        var content = document.querySelector(".wsr-contentPane");
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          direction: getComputedStyle(main).flexDirection,
          view: main.getAttribute("data-narrow-view"),
          treeDisplay: getComputedStyle(tree).display,
          contentWidth: content.getBoundingClientRect().width,
          contentHeight: content.getBoundingClientRect().height,
          mainHeight: main.getBoundingClientRect().height
        };
      })()`);
      if (layout.direction !== "column") throw new Error(`narrow layout direction wrong: ${JSON.stringify(layout)}`);
      if (layout.scrollWidth > layout.innerWidth + 1) throw new Error(`horizontal overflow at 420px: ${JSON.stringify(layout)}`);
      if (layout.view !== "content" || layout.treeDisplay !== "none") throw new Error(`narrow drill-down did not hide tree: ${JSON.stringify(layout)}`);
      if (layout.contentWidth <= 0 || layout.contentWidth > 420) throw new Error(`narrow content width wrong: ${JSON.stringify(layout)}`);
      if (layout.contentHeight < layout.mainHeight - 2) throw new Error(`narrow content did not fill height: ${JSON.stringify(layout)}`);
      await screenshot("standalone-ui-smoke-narrow.png");
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(120);
    });

    await check("narrow topbar: icon brand, flexible select, status dot/bar, and folded ⋯ actions", async () => {
      await cdp.send("Page.reload", {}, sessionId);
      await sleep(200);
      await waitFor(
        `document.getElementById("workspace") !== null && Array.from(document.querySelectorAll(".treeRow")).length > 0 && document.getElementById("status")?.getAttribute("data-steady") === "true"`,
        "wide topbar baseline after reload",
        10000,
      );
      const readTopbar = async () => evaluate(`(function(){
        function box(sel){ var el=document.querySelector(sel); if(!el) return null; var r=el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }
        var status = document.getElementById("status");
        var brandText = document.querySelector(".wsr-brandText");
        var brandIcon = document.querySelector(".wsr-brandIcon");
        var badge = document.querySelector(".wsr-brand .wsr-badge");
        var dot = document.querySelector(".wsr-statusDot");
        var statusText = document.querySelector(".wsr-statusText");
        var statusBar = document.querySelector(".wsr-statusBar");
        var more = document.getElementById("topMore");
        var topbar = document.querySelector(".wsr-topbar");
        var pick = document.querySelector(".wsr-workspacePick");
        return {
          viewport: window.innerWidth,
          brandText: brandText ? getComputedStyle(brandText).display : "missing",
          brandIcon: brandIcon ? getComputedStyle(brandIcon).display : "missing",
          badge: badge ? getComputedStyle(badge).display : "missing",
          statusText: statusText ? { display: getComputedStyle(statusText).display, width: statusText.getBoundingClientRect().width } : null,
          dot: dot ? { display: getComputedStyle(dot).display, width: dot.getBoundingClientRect().width } : null,
          statusBar: statusBar ? { text: statusBar.textContent, tone: statusBar.getAttribute("data-tone"), box: box(".wsr-statusBar") } : null,
          status: status ? { text: status.textContent, title: status.getAttribute("title"), tone: status.getAttribute("data-tone"), busy: status.getAttribute("data-busy"), steady: status.getAttribute("data-steady") } : null,
          brand: box(".wsr-brand"),
          pick: box(".wsr-workspacePick"),
          pickDisplay: pick ? getComputedStyle(pick).display : "missing",
          select: box("#workspace"),
          statusBox: box("#status"),
          actions: box(".wsr-topActions"),
          more: more ? { display: getComputedStyle(more).display, width: more.getBoundingClientRect().width } : null,
          typeBarToggle: box("#typeBarToggle"),
          openSettings: box("#openSettings"),
          topbar: topbar ? { clientWidth: topbar.clientWidth, scrollWidth: topbar.scrollWidth } : null,
          docScrollWidth: document.documentElement.scrollWidth
        };
      })()`);
      const assertNoOverlap = (state, label) => {
        if (state.topbar.scrollWidth > state.topbar.clientWidth + 1) {
          throw new Error(`${label}: topbar horizontally overflows: ${JSON.stringify(state.topbar)}`);
        }
        if (state.docScrollWidth > state.viewport + 1) {
          throw new Error(`${label}: document overflows: ${state.docScrollWidth} > ${state.viewport}`);
        }
        if (state.brand.right > state.pick.left + 1) throw new Error(`${label}: brand overlaps picker: ${JSON.stringify(state)}`);
        if (state.pick.right > state.statusBox.left + 1) throw new Error(`${label}: picker overlaps status: ${JSON.stringify(state)}`);
        if (state.statusBox.right > state.actions.left + 1) throw new Error(`${label}: status overlaps actions: ${JSON.stringify(state)}`);
        if (state.select.right > state.pick.right + 1 || state.select.width < 44) {
          throw new Error(`${label}: workspace select escapes its wrapper: ${JSON.stringify(state)}`);
        }
      };

      // Wide baseline keeps the full brand/badge and inline status text.
      let state = await readTopbar();
      if (
        state.brandText === "none" ||
        state.brandIcon !== "none" ||
        state.badge === "none" ||
        state.dot.display !== "none" ||
        state.statusBar !== null ||
        state.more.display !== "none" ||
        state.statusText === null ||
        state.statusText.width < 20
      ) {
        throw new Error(`wide topbar baseline mismatch: ${JSON.stringify(state)}`);
      }
      assertNoOverlap(state, "wide");

      // 420px: brand becomes its icon, status collapses to a dot (steady state),
      // and the workspace selector takes the remaining row without overlap.
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 420, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      await sleep(300);
      state = await readTopbar();
      if (
        state.brandText !== "none" ||
        state.brandIcon === "none" ||
        state.badge !== "none" ||
        state.dot.display === "none" ||
        state.dot.width <= 0 ||
        state.statusText === null ||
        state.statusText.width > 1.5 ||
        state.statusBar !== null
      ) {
        throw new Error(`420 compact topbar state mismatch: ${JSON.stringify(state)}`);
      }
      if (state.more.display !== "none" || state.typeBarToggle === null || state.openSettings === null || state.typeBarToggle.width <= 0 || state.openSettings.width <= 0) {
        throw new Error(`420 action buttons should stay in the topbar: ${JSON.stringify(state)}`);
      }
      if (!state.status.text.includes("已连接") || state.status.title !== state.status.text || state.status.steady !== "true" || state.statusBox.width > 18) {
        throw new Error(`420 steady status dot mismatch: ${JSON.stringify(state.status)}`);
      }
      if (state.select.width < 120) throw new Error(`420 workspace select too narrow: ${JSON.stringify(state)}`);
      assertNoOverlap(state, "420");
      await screenshot("standalone-ui-smoke-topbar-420.png");

      // 300px: both action buttons fold into the 「⋯」 menu; the selector gains
      // their width.
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 300, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      await sleep(300);
      state = await readTopbar();
      if (state.typeBarToggle === null || state.openSettings === null || state.typeBarToggle.width !== 0 || state.openSettings.width !== 0 || state.more.display === "none" || state.more.width <= 0) {
        throw new Error(`300 actions should fold into the more menu: ${JSON.stringify(state)}`);
      }
      if (state.select.width < 100) throw new Error(`300 workspace select too narrow: ${JSON.stringify(state)}`);
      assertNoOverlap(state, "300");
      await screenshot("standalone-ui-smoke-topbar-300.png");

      await click("#topMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "topbar more menu");
      const topMenuText = await evaluate(`document.querySelector(".wsr-menu").textContent`);
      for (const label of ["收起功能页签", "设置"]) {
        if (!topMenuText.includes(label)) throw new Error(`topbar menu missing ${label}: ${topMenuText}`);
      }
      await screenshot("standalone-ui-smoke-topbar-300-menu.png");
      await clickText(".wsr-menuRow", "收起功能页签");
      await waitFor(`document.querySelector(".wsr-typeBar") === null`, "type bar collapsed via topbar menu");
      await click("#topMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "topbar more menu reopen");
      await clickText(".wsr-menuRow", "展开功能页签");
      await waitFor(`document.querySelector(".wsr-typeBar") !== null`, "type bar expanded via topbar menu");
      await click("#topMore");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "topbar more menu for settings");
      await clickText(".wsr-menuRow", "设置");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings opened via topbar menu");
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "settings closed after topbar menu");

      // Transient feedback moves to the status bar under the topbar and
      // auto-dismisses back to the steady connection dot.
      await click('[data-type="file"]');
      await waitFor(`document.querySelector(".wsr-main") !== null`, "file view at 300 for status bar");
      const filebarCollapsed = await evaluate(`document.querySelector(".wsr-filebar") === null && document.querySelector(".wsr-filebarHandle") !== null`);
      if (filebarCollapsed === true) {
        await click(".wsr-filebarHandle");
        await waitFor(`document.querySelector(".wsr-filebar") !== null`, "filebar restored for status test");
      }
      // At 300 the refresh action lives in the tree header; make sure the
      // narrow tree view is shown, refresh from there, then restore the view.
      const wasTreeView = await evaluate(`document.querySelector('.wsr-main[data-narrow-view="tree"]') !== null`);
      if (wasTreeView !== true) {
        await click(".wsr-filebarTreeToggle");
        await waitFor(`document.querySelector('.wsr-main[data-narrow-view="tree"]') !== null`, "narrow tree view for header refresh");
      }
      await click('button[aria-label="刷新文件树"]');
      await waitFor(
        `document.querySelector(".wsr-statusBar") !== null && document.querySelector(".wsr-statusBar").textContent.includes("已刷新") === true`,
        "transient refresh status bar",
        6000,
      );
      if (wasTreeView !== true) {
        await click(".wsr-filebarTreeToggle");
        await waitFor(`document.querySelector('.wsr-main[data-narrow-view="tree"]') === null`, "narrow content view restored");
      }
      const transientState = await readTopbar();
      if (transientState.statusBar === null || transientState.statusBar.tone !== null || transientState.statusBar.box.width > 301) {
        throw new Error(`transient status bar mismatch: ${JSON.stringify(transientState.statusBar)}`);
      }
      if (transientState.status.steady === "true" || transientState.status.busy === "true") {
        throw new Error(`transient status still flagged steady/busy: ${JSON.stringify(transientState.status)}`);
      }
      await screenshot("standalone-ui-smoke-topbar-300-status.png");
      await waitFor(`document.querySelector(".wsr-statusBar") === null`, "transient status auto-dismissed", 8000);
      const restoredState = await readTopbar();
      if (!restoredState.status.text.includes("已连接") || restoredState.status.steady !== "true" || restoredState.statusBar !== null) {
        throw new Error(`status did not restore to steady connected: ${JSON.stringify(restoredState)}`);
      }

      // Error feedback stays in the error-toned status bar past the transient
      // timeout instead of disappearing.
      const hasTab = await evaluate(`document.querySelectorAll(".wsr-tab").length > 0`);
      if (hasTab !== true) {
        await clickText(".treeRow", "hello.txt");
        await waitFor(`document.querySelectorAll(".wsr-tab").length > 0`, "file tab for error status");
      }
      const menuOpened = await evaluate(`(function(){
        var tab = document.querySelector(".wsr-tab.active") || document.querySelector(".wsr-tab");
        if (!tab) return false;
        var button = tab.querySelector(".wsr-tabMenuBtn");
        if (!button) return false;
        button.click();
        return true;
      })()`);
      if (menuOpened !== true) throw new Error("could not open tab context menu at 300");
      await waitFor(`document.querySelector(".wsr-menu") !== null`, "tab context menu at 300");
      await clickText(".wsr-menuRow", "用默认应用打开");
      await waitFor(
        `document.querySelector(".wsr-statusBar") !== null && document.querySelector(".wsr-statusBar").getAttribute("data-tone") === "error" && document.querySelector(".wsr-statusBar").textContent.includes("当前环境不支持") === true`,
        "error status bar",
        6000,
      );
      const errorState = await readTopbar();
      if (errorState.status.tone !== "error" || errorState.statusBar === null || errorState.statusBar.tone !== "error") {
        throw new Error(`error status tone mismatch: ${JSON.stringify(errorState)}`);
      }
      await screenshot("standalone-ui-smoke-topbar-300-error.png");
      await sleep(4300);
      const errorAfter = await readTopbar();
      if (errorAfter.statusBar === null || errorAfter.statusBar.text !== errorState.statusBar.text) {
        throw new Error(`error status did not persist past the transient timeout: ${JSON.stringify(errorAfter.statusBar)}`);
      }
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(200);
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

    await check("search: relative path query + exclude toggle auto-reruns (name mode)", async () => {
      await click('[data-type="file"]');
      await waitFor(`document.querySelector(".wsr-main") !== null && document.getElementById("searchInput") !== null`, "file view for path search");
      await setSearchMode("name");
      await setValue("#searchInput", "src/nested/deep.txt");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("deep.txt") && row.querySelector(".wsr-searchPath")?.textContent === "src/nested"; })`,
        "path query auto-runs name search",
      );
      await click('button[aria-label="过滤"]');
      await waitFor(`document.querySelector(".wsr-filters") !== null`, "filters open for path search");
      const setExclude = async (value) => {
        const ok = await evaluate(`(function(){
          var areas = document.querySelectorAll(".wsr-filters textarea");
          var el = areas[1];
          if (!el) return false;
          var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          setter.call(el, ${JSON.stringify(value)});
          el.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        })()`);
        if (!ok) throw new Error("exclude filter textarea missing");
      };
      await setExclude("*.txt");
      await waitFor(
        `document.querySelectorAll(".wsr-searchRow").length === 0 && document.querySelector(".wsr-searchSummary")?.textContent.includes("0") === true`,
        "exclude glob auto-reruns to zero matches",
      );
      await setExclude("");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("deep.txt") && row.querySelector(".wsr-searchPath")?.textContent === "src/nested"; })`,
        "clearing the exclusion auto-reruns and restores the hit",
      );
      await clickText(".wsr-filterFoot button", "完成");
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filters closed after path search");
      await setValue("#searchInput", "src\\nested\\deep.txt");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.textContent.includes("deep.txt") && row.querySelector(".wsr-searchPath")?.textContent === "src/nested"; })`,
        "Windows backslash relative path finds the same file",
      );
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "tree restored after path search");
    });

    await check("search results: full file name first, truncated path with ellipsis at narrow width", async () => {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      await waitFor(`document.querySelector(".wsr-main") !== null`, "file view at 360 for search result layout");
      await waitFor(`document.querySelector(".wsr-main")?.hasAttribute("data-narrow-view")`, "narrow view state after resize");
      if (await evaluate(`document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "content"`)) {
        await click(".wsr-filebarTreeToggle");
      }
      await waitFor(
        `document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "tree" && document.querySelector(".wsr-treePane")?.getAttribute("data-hidden") !== "true"`,
        "narrow tree view visible for search result layout",
      );
      await setSearchMode("name");
      await setValue("#searchInput", "layout-specimen-name");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-searchRow")).some(function(row){ return row.querySelector(".wsr-searchName")?.textContent === "layout-specimen-name.txt" && row.querySelector(".wsr-searchPath")?.textContent === "search-layout-fixtures/directory-with-a-long-name/another-deep-folder-for-path-truncation"; })`,
        "long-name search result at narrow width",
      );
      const nameLayout = await evaluate(`(function(){
        var row = Array.from(document.querySelectorAll(".wsr-searchRow")).find(function(item){ return item.querySelector(".wsr-searchName")?.textContent === "layout-specimen-name.txt"; });
        if (!row) return null;
        var name = row.querySelector(".wsr-searchName");
        var path = row.querySelector(".wsr-searchPath");
        var rowBox = row.getBoundingClientRect();
        var nameBox = name.getBoundingClientRect();
        var pathBox = path.getBoundingClientRect();
        return {
          name: name.textContent,
          nameWidth: nameBox.width,
          nameClientWidth: name.clientWidth,
          nameScrollWidth: name.scrollWidth,
          pathClientWidth: path.clientWidth,
          pathScrollWidth: path.scrollWidth,
          pathTextOverflow: getComputedStyle(path).textOverflow,
          pathWhiteSpace: getComputedStyle(path).whiteSpace,
          rowScrollWidth: row.scrollWidth,
          rowClientWidth: row.clientWidth,
          pathRight: pathBox.right,
          rowRight: rowBox.right,
        };
      })()`);
      if (nameLayout === null) throw new Error("long-name search result row missing");
      if (
        nameLayout.nameWidth <= 0 ||
        nameLayout.nameScrollWidth > nameLayout.nameClientWidth + 1 ||
        nameLayout.rowScrollWidth > nameLayout.rowClientWidth + 1 ||
        nameLayout.pathRight > nameLayout.rowRight + 1
      ) {
        throw new Error(`file name is not shown in full at narrow width: ${JSON.stringify(nameLayout)}`);
      }
      if (
        nameLayout.pathTextOverflow !== "ellipsis" ||
        nameLayout.pathWhiteSpace !== "nowrap" ||
        nameLayout.pathScrollWidth <= nameLayout.pathClientWidth + 1
      ) {
        throw new Error(`path is not truncated with ellipsis at narrow width: ${JSON.stringify(nameLayout)}`);
      }
      await screenshot("standalone-ui-smoke-search-result-layout-narrow.png");
      await setSearchMode("content");
      await setValue("#searchInput", "layoutspecimencontent");
      await waitFor(
        `Array.from(document.querySelectorAll(".wsr-hitGroup")).some(function(group){ return group.querySelector(".wsr-hitGroupPath")?.textContent === "layout-specimen-name.txt"; })`,
        "long-name content search group at narrow width",
      );
      const groupLayout = await evaluate(`(function(){
        var head = Array.from(document.querySelectorAll(".wsr-hitGroupHead")).find(function(item){ return item.querySelector(".wsr-hitGroupPath")?.textContent === "layout-specimen-name.txt"; });
        if (!head) return null;
        var name = head.querySelector(".wsr-hitGroupPath");
        var dir = head.querySelector(".wsr-hitGroupDir");
        return {
          name: name.textContent,
          nameClientWidth: name.clientWidth,
          nameScrollWidth: name.scrollWidth,
          dirClientWidth: dir.clientWidth,
          dirScrollWidth: dir.scrollWidth,
          dirTextOverflow: getComputedStyle(dir).textOverflow,
          dirWhiteSpace: getComputedStyle(dir).whiteSpace,
          headScrollWidth: head.scrollWidth,
          headClientWidth: head.clientWidth,
        };
      })()`);
      if (groupLayout === null) throw new Error("long-name content search group missing");
      if (
        groupLayout.nameClientWidth <= 0 ||
        groupLayout.nameScrollWidth > groupLayout.nameClientWidth + 1 ||
        groupLayout.headScrollWidth > groupLayout.headClientWidth + 1
      ) {
        throw new Error(`content group file name is not shown in full at narrow width: ${JSON.stringify(groupLayout)}`);
      }
      if (
        groupLayout.dirTextOverflow !== "ellipsis" ||
        groupLayout.dirWhiteSpace !== "nowrap" ||
        groupLayout.dirScrollWidth <= groupLayout.dirClientWidth + 1
      ) {
        throw new Error(`content group path is not truncated with ellipsis at narrow width: ${JSON.stringify(groupLayout)}`);
      }
      await screenshot("standalone-ui-smoke-search-group-layout-narrow.png");
      await click('button[aria-label="清除搜索"]');
      await waitFor(`document.getElementById("tree") !== null`, "tree restored after search result layout check");
      await setSearchMode("name");
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(200);
    });

    await check("search filter dialog: floating overlay stays tall with file content open", async () => {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 340, height: 720, deviceScaleFactor: 1, mobile: false }, sessionId);
      await waitFor(`document.querySelector(".wsr-main")?.hasAttribute("data-narrow-view")`, "narrow view for filter dialog");
      if (await evaluate(`document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "content"`)) {
        await click(".wsr-filebarTreeToggle");
      }
      await waitFor(`document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "tree"`, "narrow tree view before opening file");
      await clickText(".treeRow", "hello.txt");
      await waitFor(
        `document.querySelector(".wsr-main")?.getAttribute("data-narrow-view") === "content" && document.querySelector(".wsr-viewer") !== null`,
        "narrow content view with file open",
      );
      const beforeContentBox = await evaluate(`(function(){
        var el = document.querySelector(".wsr-contentArea");
        if (!el) return null;
        var r = el.getBoundingClientRect();
        return { top: r.top, height: r.height, left: r.left, width: r.width };
      })()`);
      if (beforeContentBox === null) throw new Error("content area missing before opening filters");
      await click('button[aria-label="过滤"]');
      await waitFor(`document.querySelector(".wsr-overlay.wsr-filterOverlay .wsr-filters") !== null`, "filter dialog open over file content");
      const metrics = await evaluate(`(function(){
        var overlay = document.querySelector(".wsr-overlay.wsr-filterOverlay");
        var dialog = document.querySelector(".wsr-filters");
        var body = document.querySelector(".wsr-filterBody");
        var foot = document.querySelector(".wsr-filterFoot");
        var area = document.querySelector(".wsr-contentArea");
        if (!overlay || !dialog || !body || !foot || !area) return null;
        var d = dialog.getBoundingClientRect();
        var f = foot.getBoundingClientRect();
        var o = overlay.getBoundingClientRect();
        var a = area.getBoundingClientRect();
        return {
          overlayPosition: getComputedStyle(overlay).position,
          overlayWidth: o.width,
          overlayHeight: o.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          dialogTop: d.top,
          dialogBottom: d.bottom,
          dialogHeight: d.height,
          dialogLeft: d.left,
          dialogRight: d.right,
          bodyOverflowY: getComputedStyle(body).overflowY,
          checks: document.querySelectorAll(".wsr-filters .wsr-check").length,
          checkColumns: getComputedStyle(document.querySelector(".wsr-filterChecks")).gridTemplateColumns,
          footerBottom: f.bottom,
          buttons: Array.from(foot.querySelectorAll("button")).map(function(btn){
            var r = btn.getBoundingClientRect();
            return { text: btn.textContent || "", left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          }),
          contentAfter: { top: a.top, height: a.height, left: a.left, width: a.width },
          docScrollWidth: document.documentElement.scrollWidth,
          docClientWidth: document.documentElement.clientWidth,
        };
      })()`);
      if (metrics === null) throw new Error("filter dialog geometry missing");
      if (metrics.overlayPosition !== "fixed") throw new Error(`filter overlay is not fixed: ${JSON.stringify(metrics)}`);
      if (Math.abs(metrics.overlayWidth - metrics.viewportWidth) > 1 || Math.abs(metrics.overlayHeight - metrics.viewportHeight) > 1) {
        throw new Error(`filter overlay does not cover the viewport: ${JSON.stringify(metrics)}`);
      }
      if (metrics.dialogHeight < 260) throw new Error(`filter dialog is too short: ${JSON.stringify(metrics)}`);
      if (
        metrics.dialogTop < 0 ||
        metrics.dialogBottom > metrics.viewportHeight + 1 ||
        metrics.dialogLeft < 0 ||
        metrics.dialogRight > metrics.viewportWidth + 1
      ) {
        throw new Error(`filter dialog is clipped by the viewport: ${JSON.stringify(metrics)}`);
      }
      if (metrics.footerBottom > metrics.dialogBottom + 1 || metrics.footerBottom > metrics.viewportHeight + 1) {
        throw new Error(`filter footer is clipped: ${JSON.stringify(metrics)}`);
      }
      if (metrics.checks !== 10 || metrics.buttons.length !== 3 || !metrics.buttons.some((btn) => btn.text.includes("完成"))) {
        throw new Error(`filter dialog content mismatch: ${JSON.stringify(metrics)}`);
      }
      if (metrics.buttons.some((btn) => btn.top < metrics.dialogTop || btn.bottom > metrics.viewportHeight + 1 || btn.left < metrics.dialogLeft - 1 || btn.right > metrics.dialogRight + 1)) {
        throw new Error(`filter dialog button clipped: ${JSON.stringify(metrics)}`);
      }
      if (metrics.bodyOverflowY !== "auto") throw new Error(`filter body is not the scroll container: ${JSON.stringify(metrics)}`);
      if (metrics.docScrollWidth > metrics.docClientWidth + 1) {
        throw new Error(`filter dialog causes horizontal overflow: ${JSON.stringify(metrics)}`);
      }
      const before = beforeContentBox;
      const after = metrics.contentAfter;
      if (
        Math.abs(after.top - before.top) > 1 ||
        Math.abs(after.height - before.height) > 1 ||
        Math.abs(after.left - before.left) > 1 ||
        Math.abs(after.width - before.width) > 1
      ) {
        throw new Error(`filter overlay reflows file content: ${JSON.stringify({ before, after })}`);
      }
      await screenshot("standalone-ui-smoke-filter-dialog-narrow.png");
      await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); true`);
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filter dialog closed by Escape");
      await click('button[aria-label="过滤"]');
      await waitFor(`document.querySelector(".wsr-overlay.wsr-filterOverlay .wsr-filters") !== null`, "filter dialog reopened");
      await evaluate(`(function(){
        var overlay = document.querySelector(".wsr-overlay.wsr-filterOverlay");
        overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`document.querySelector(".wsr-filters") === null`, "filter dialog closed by backdrop");
      await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
      await sleep(200);
    });

    await check("appearance: self-owned opacity and custom wallpaper work without any wallpaper plugin", async () => {
      const readPrefs = async () => evaluate(`JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}")`);
      const setSelectValue = async (selector, value) => {
        const ok = await evaluate(
          `(function(){
            var el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            var setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
            setter.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          })()`,
        );
        if (!ok) throw new Error(`select missing: ${selector}`);
      };
      await click("#openSettings");
      await waitFor(`document.querySelector(".wsr-settings") !== null`, "settings open for appearance");
      const surface = await evaluate(`document.querySelector(".wsr-settings").textContent`);
      for (const label of ["背景与壁纸", "第四栏透明度", "不透明", "透明", "面板不透明度", "壁纸来源", "跟随页面", "暗纱浓度"]) {
        if (!surface.includes(label)) throw new Error(`appearance settings label missing: ${label}`);
      }
      if (surface.includes("半透明")) throw new Error("merged opacity setting must not show a separate 半透明 option");
      if (surface.includes("透出页面壁纸") || surface.includes("dsh-wallpaper")) {
        throw new Error("appearance settings still bridge to dsh-wallpaper");
      }
      if ((await evaluate(`document.documentElement.getAttribute("data-wsr-opacity")`)) !== null) {
        throw new Error("default opacity should be opaque");
      }
      const alphaOf = (css) => {
        const rgba = /^rgba\(([^)]+)\)$/.exec(css);
        if (rgba) return Number(rgba[1].split(",")[3]);
        if (/^rgb\(/.test(css)) return 1;
        const slash = /\/\s*([\d.]+)\)$/.exec(css);
        return slash ? Number(slash[1]) : NaN;
      };
      const initialRange = await evaluate(`(function(){
        var range = document.querySelector("[data-opacity-range]");
        var value = document.querySelector("[data-opacity-value]");
        return range ? { min: range.min, max: range.max, step: range.step, value: range.value, text: value ? value.textContent : "" } : null;
      })()`);
      if (!initialRange || initialRange.min !== "0" || initialRange.max !== "100" || initialRange.step !== "5" || initialRange.value !== "100" || initialRange.text !== "100%") {
        throw new Error(`opacity range initial state mismatch: ${JSON.stringify(initialRange)}`);
      }
      await click('[data-opacity-choice="transparent"]');
      await waitFor(`document.documentElement.getAttribute("data-wsr-opacity") === "on"`, "translucent opacity on");
      const defaultTrans = await evaluate(`(function(){
        return {
          prefs: JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}").appearance,
          range: document.querySelector("[data-opacity-range]").value,
          text: document.querySelector("[data-opacity-value]").textContent,
          varValue: document.documentElement.style.getPropertyValue("--wsr-surface-opacity"),
          top: getComputedStyle(document.querySelector(".wsr-topbar")).backgroundColor,
          app: getComputedStyle(document.querySelector(".wsr-app")).backgroundColor,
          html: getComputedStyle(document.documentElement).backgroundColor,
          body: getComputedStyle(document.body).backgroundColor
        };
      })()`);
      if (!defaultTrans.prefs || defaultTrans.prefs.opacity !== 60) {
        throw new Error(`translucent default opacity should be 60: ${JSON.stringify(defaultTrans)}`);
      }
      if (defaultTrans.range !== "60" || defaultTrans.text !== "60%" || defaultTrans.varValue !== "60%") {
        throw new Error(`translucent slider state mismatch: ${JSON.stringify(defaultTrans)}`);
      }
      if (Math.abs(alphaOf(defaultTrans.top) - 0.6) > 0.005) {
        throw new Error(`translucent default opacity not applied to panels: ${JSON.stringify(defaultTrans)}`);
      }
      if (defaultTrans.app !== "rgba(0, 0, 0, 0)") throw new Error(`app root should be transparent when translucent: ${defaultTrans.app}`);
      if (defaultTrans.html !== "rgba(0, 0, 0, 0)" || defaultTrans.body !== "rgba(0, 0, 0, 0)") {
        throw new Error(`translucent mode must leave the base document transparent so the page shows through: ${JSON.stringify(defaultTrans)}`);
      }
      await setValue("[data-opacity-range]", "0");
      await waitFor(`document.querySelector("[data-opacity-range]").value === "0" && document.querySelector("[data-opacity-value]").textContent === "0%"`, "opacity range 0");
      const clearTop = await evaluate(`getComputedStyle(document.querySelector(".wsr-topbar")).backgroundColor`);
      if (alphaOf(clearTop) !== 0) throw new Error(`0% opacity should clear panel background: ${clearTop}`);
      await setValue("[data-opacity-range]", "25");
      await waitFor(`document.querySelector("[data-opacity-range]").value === "25" && document.querySelector("[data-opacity-value]").textContent === "25%"`, "opacity range 25");
      const quarter = await evaluate(`(function(){
        return {
          prefs: JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}").appearance,
          attr: document.documentElement.getAttribute("data-wsr-opacity"),
          top: getComputedStyle(document.querySelector(".wsr-topbar")).backgroundColor,
          varValue: document.documentElement.style.getPropertyValue("--wsr-surface-opacity"),
          html: getComputedStyle(document.documentElement).backgroundColor,
          body: getComputedStyle(document.body).backgroundColor
        };
      })()`);
      if (!quarter.prefs || quarter.prefs.opacity !== 25 || quarter.attr !== "on" || quarter.varValue !== "25%") {
        throw new Error(`slider opacity state mismatch: ${JSON.stringify(quarter)}`);
      }
      if (Math.abs(alphaOf(quarter.top) - 0.25) > 0.005) {
        throw new Error(`slider opacity not applied to panels: ${JSON.stringify(quarter)}`);
      }
      if (quarter.html !== "rgba(0, 0, 0, 0)" || quarter.body !== "rgba(0, 0, 0, 0)") {
        throw new Error(`slider translucency must leave the base document transparent: ${JSON.stringify(quarter)}`);
      }
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-settings") === null`, "settings closed for frosted menu check");
      const readMenuSurface = async (openMenu, label, shotName) => {
        const opened = await evaluate(openMenu);
        if (opened !== true) throw new Error(`failed to open ${label} menu`);
        await waitFor(`document.querySelector(".wsr-menu") !== null`, `${label} menu visible`);
        const surface = await evaluate(`(function(){
          var menu = document.querySelector(".wsr-menu");
          if (!menu) return null;
          var style = getComputedStyle(menu);
          var before = getComputedStyle(menu, "::before");
          return {
            rootBg: style.backgroundColor,
            surfaceBg: before.backgroundColor,
            backdrop: before.backdropFilter || before.webkitBackdropFilter || "",
          };
        })()`);
        if (shotName) await screenshot(shotName);
        await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); true`);
        await waitFor(`document.querySelector(".wsr-menu") === null`, `${label} menu dismissed`);
        return surface;
      };
      const assertMenuSurface = (surface, label) => {
        if (!surface) throw new Error(`${label} menu surface missing`);
        if (surface.rootBg !== "rgba(0, 0, 0, 0)") {
          throw new Error(`${label} menu root must delegate its surface to ::before: ${JSON.stringify(surface)}`);
        }
        const rgba = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(surface.surfaceBg);
        if (!rgba || Number(rgba[4]) < 0.6 || Number(rgba[4]) >= 1) {
          throw new Error(`${label} menu surface must stay semi-transparent in transparent mode: ${JSON.stringify(surface)}`);
        }
        if (!/blur\(/.test(surface.backdrop)) {
          throw new Error(`${label} menu surface must blur its backdrop: ${JSON.stringify(surface)}`);
        }
      };
      const treeMenuSurface = await readMenuSurface(`(function(){
        var row = Array.from(document.querySelectorAll(".treeRow")).find(function(item){ return item.textContent.includes("hello.txt"); });
        if (!row) return false;
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 70, clientY: 130 }));
        return true;
      })()`, "tree context", "standalone-ui-smoke-menu-frost-transparent.png");
      assertMenuSurface(treeMenuSurface, "tree context");
      const tabMenuSurface = await readMenuSurface(`(function(){
        var tab = Array.from(document.querySelectorAll(".wsr-tab")).find(function(item){ return item.textContent.includes("hello.txt"); });
        var btn = tab && tab.querySelector(".wsr-tabMenuBtn");
        if (!btn) return false;
        btn.click();
        return true;
      })()`, "tab context");
      assertMenuSurface(tabMenuSurface, "tab context");

      await click("#openSettings");
      await waitFor(
        `document.querySelector(".wsr-settings") !== null && document.documentElement.getAttribute("data-wsr-opacity") === "on"`,
        "settings reopened for appearance",
      );

      await setSelectValue("[data-wallpaper-source]", "custom");
      await waitFor(`document.querySelector(".wsr-wallpaperUrl") !== null`, "custom wallpaper controls");
      // Local file picker path: read via FileReader and paint as a data URL.
      const pickedPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      await evaluate(`(function(){
        var input = document.querySelector("[data-wallpaper-file]");
        if (!input) return false;
        var binary = atob(${JSON.stringify(pickedPng)});
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        var file = new File([bytes], "wall.png", { type: "image/png" });
        var dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await waitFor(`document.body.style.backgroundImage.indexOf("data:image/png") >= 0`, "picked local wallpaper painted");
      const picked = await evaluate(`(function(){
        return {
          image: document.body.style.backgroundImage.slice(0, 40),
          prefs: JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}").appearance,
          localHint: document.querySelector("[data-wallpaper-local]") !== null
        };
      })()`);
      if (!picked.prefs || !String(picked.prefs.image).startsWith("data:image/png;base64,") || picked.prefs.wallpaper !== "custom" || picked.localHint !== true) {
        throw new Error(`picked local wallpaper state mismatch: ${JSON.stringify(picked)}`);
      }
      const customUrl = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
      await setValue(".wsr-wallpaperUrl", customUrl);
      await evaluate(`(function(){
        var input = document.querySelector(".wsr-wallpaperUrl");
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`document.body.style.backgroundImage.indexOf("data:image/gif") >= 0`, "custom wallpaper painted on body");
      const custom = await evaluate(`(function(){
        return {
          attr: document.documentElement.getAttribute("data-wsr-wallpaper"),
          size: document.body.style.backgroundSize,
          position: document.body.style.backgroundPosition,
          prefs: JSON.parse(localStorage.getItem("dsh.workspace-region.v1.prefs.v2") || "{}").appearance
        };
      })()`);
      if (custom.attr !== "on" || custom.size !== "cover" || !String(custom.position).startsWith("center")) {
        throw new Error(`custom wallpaper geometry mismatch: ${JSON.stringify(custom)}`);
      }
      if (!custom.prefs || custom.prefs.wallpaper !== "custom" || custom.prefs.image !== customUrl || custom.prefs.opacity !== 25) {
        throw new Error(`custom wallpaper prefs mismatch: ${JSON.stringify(custom.prefs)}`);
      }
      await setValue("[data-wallpaper-veil]", "40");
      await waitFor(`document.documentElement.style.getPropertyValue("--wsr-wallpaper-veil") === "0.4"`, "veil 40%");
      await setSelectValue("[data-wallpaper-source]", "none");
      await waitFor(`document.documentElement.getAttribute("data-wsr-wallpaper") === null`, "wallpaper cleared for none");
      const cleared = await evaluate(`({ image: document.body.style.backgroundImage, opacity: document.documentElement.getAttribute("data-wsr-opacity") })`);
      if (cleared.image !== "" || cleared.opacity !== "on") {
        throw new Error(`wallpaper source none should only clear the image: ${JSON.stringify(cleared)}`);
      }
      await setSelectValue("[data-wallpaper-source]", "page");
      await waitFor(`document.querySelector('[data-wallpaper-source]').value === "page"`, "page source");
      await click('[data-opacity-choice="opaque"]');
      await waitFor(`document.documentElement.getAttribute("data-wsr-opacity") === null && document.querySelector("[data-opacity-range]").value === "100"`, "opaque opacity");
      const opaqueSurface = await evaluate(`(function(){
        return {
          varValue: document.documentElement.style.getPropertyValue("--wsr-surface-opacity"),
          range: document.querySelector("[data-opacity-range]").value,
          text: document.querySelector("[data-opacity-value]").textContent
        };
      })()`);
      if (opaqueSurface.varValue !== "" || opaqueSurface.range !== "100" || opaqueSurface.text !== "100%") {
        throw new Error(`opaque opacity surface mismatch: ${JSON.stringify(opaqueSurface)}`);
      }
      const opaqueBase = await evaluate(`(function(){
        return {
          html: getComputedStyle(document.documentElement).backgroundColor,
          body: getComputedStyle(document.body).backgroundColor
        };
      })()`);
      if (opaqueBase.html === "rgba(0, 0, 0, 0)" || opaqueBase.body === "rgba(0, 0, 0, 0)") {
        throw new Error(`opaque mode must restore the solid base document: ${JSON.stringify(opaqueBase)}`);
      }
      const saved = await readPrefs();
      if (saved.appearance.opacity !== 100 || saved.appearance.wallpaper !== "page") {
        throw new Error(`appearance prefs mismatch: ${JSON.stringify(saved.appearance)}`);
      }
      await evaluate(`window.WsrState.commitPrefs({ appearance: Object.assign({}, window.WsrState.DEFAULT_APPEARANCE) }); true`);
      await sleep(80);
      await click('button[aria-label="关闭设置"]');
      await waitFor(`document.querySelector(".wsr-settings") === null`, "settings closed after appearance");
      await waitFor(`document.documentElement.getAttribute("data-wsr-wallpaper") === null && document.documentElement.getAttribute("data-wsr-opacity") === null`, "appearance restored");
    });

    await check("float guest: isolated view, draft/dock/close handshake, save/discard, no token in URL or tabs", async () => {
      const floatFile = path.join(workspace, "float-probe.txt");
      const baseText = "float base\nsecond line\n";
      const savedText = "float saved draft\nsecond line\n";
      const prefsKey = "dsh.workspace-region.v1.prefs.v2";
      const tabsKey = "dsh.workspace-region.v1.ui";
      writeFileSync(floatFile, baseText);
      const previousPrefs = await evaluate(`localStorage.getItem(${JSON.stringify(prefsKey)})`);
      const tabsBefore = await evaluate(`localStorage.getItem(${JSON.stringify(tabsKey)})`);
      await evaluate(`(function(){
        var raw = localStorage.getItem(${JSON.stringify(prefsKey)});
        var prefs = {};
        try { prefs = raw ? JSON.parse(raw) : {}; } catch (e) { prefs = {}; }
        prefs.autoSave = false;
        localStorage.setItem(${JSON.stringify(prefsKey)}, JSON.stringify(prefs));
        window.__floatTestMount = function(init) {
          var old = document.getElementById("floatTestHost");
          if (old) old.remove();
          if (window.__floatTestListener) window.removeEventListener("message", window.__floatTestListener);
          window.__floatTestEvents = [];
          window.__floatTestSent = false;
          var host = document.createElement("div");
          host.id = "floatTestHost";
          host.style.cssText = "position:fixed;left:0;top:0;width:640px;height:480px;z-index:2147483000;background:#fff;";
          var frame = document.createElement("iframe");
          frame.id = "floatTestFrame";
          frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
          frame.style.cssText = "width:100%;height:100%;border:0;";
          frame.src = location.protocol + "//" + location.host + "/workspace-region/daemon/proxy/?wsr_float=1";
          window.__floatTestListener = function(event){
            if (event.source !== frame.contentWindow) return;
            var data = event.data;
            if (!data || typeof data !== "object") return;
            window.__floatTestEvents.push(data);
            if (data.type === "wsr:ui-ready" && !window.__floatTestSent) {
              window.__floatTestSent = true;
              frame.contentWindow.postMessage(init, "*");
            }
          };
          window.addEventListener("message", window.__floatTestListener);
          host.appendChild(frame);
          document.body.appendChild(host);
          return true;
        };
        window.__floatTestPost = function(payload) {
          var frame = document.getElementById("floatTestFrame");
          if (!frame || !frame.contentWindow) return false;
          frame.contentWindow.postMessage(payload, "*");
          return true;
        };
        return true;
      })()`);
      const frameRun = async (code) =>
        evaluate(
          `(function(){
            var frame = document.getElementById("floatTestFrame");
            if (!frame || !frame.contentWindow) return null;
            var w = frame.contentWindow;
            var d = w.document;
            return (${code});
          })()`,
        );
      const waitFrame = async (code, label, timeoutMs = 15000) => {
        const deadline = Date.now() + timeoutMs;
        let last = null;
        for (;;) {
          try {
            last = await frameRun(code);
            if (last) return last;
          } catch (error) {
            last = error.message;
          }
          if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
          await sleep(100);
        }
      };
      const waitEvent = async (type, label, timeoutMs = 15000) => {
        const deadline = Date.now() + timeoutMs;
        let last = null;
        for (;;) {
          last = await evaluate(`window.__floatTestEvents.find(function(e){ return e.type === ${JSON.stringify(type)}; }) || null`);
          if (last) return last;
          if (Date.now() > deadline) {
            const seen = await evaluate(`window.__floatTestEvents.map(function(e){ return e.type; })`);
            throw new Error(`timeout waiting for ${label}; events=${JSON.stringify(seen)}`);
          }
          await sleep(100);
        }
      };
      const mountFloat = async (id, draft) => {
        const init = {
          type: "wsr:init",
          protocol: 1,
          token,
          context: {
            protocol: 1,
            workspaceId: "ui",
            title: "UI",
            workspacePath: workspace,
            activeSessionId: "ui",
            theme: "light",
            lang: "zh",
            locale: "zh",
            floatMode: true,
          },
          float: {
            id,
            workspaceId: "ui",
            row: {
              key: "file:float-probe.txt",
              type: "file",
              kind: "file",
              path: "float-probe.txt",
              external: false,
              name: "float-probe.txt",
              cursorLine: 1,
            },
            draft,
          },
        };
        await evaluate(`window.__floatTestMount(${JSON.stringify(init)})`);
        return waitEvent("wsr:ui-ready", `float ${id} ui-ready`);
      };

      try {
        await mountFloat("float-test", {
          editing: true,
          draft: "float initial draft\nsecond line\n",
          baselineText: baseText,
          dirty: true,
        });
        const initial = await waitFrame(
          `(function(){
            var app = d.querySelector('.wsr-floatApp[data-wsr-float-app="float-test"]');
            var el = d.getElementById("editor");
            return app && el ? {
              value: el.value,
              rootAttr: d.documentElement.getAttribute("data-wsr-float"),
              bodyBg: w.getComputedStyle(d.body).backgroundColor,
              titleDisplay: d.querySelector(".wsr-fileTitle") ? w.getComputedStyle(d.querySelector(".wsr-fileTitle")).display : "",
              headJustify: d.querySelector(".wsr-viewerHead") ? w.getComputedStyle(d.querySelector(".wsr-viewerHead")).justifyContent : ""
            } : null;
          })()`,
          "float initial draft editor",
        );
        if (initial.value !== "float initial draft\nsecond line\n") {
          throw new Error(`float draft was not restored from init payload: ${JSON.stringify(initial)}`);
        }
        if (
          initial.rootAttr !== "1" ||
          initial.bodyBg === "rgba(0, 0, 0, 0)" ||
          initial.titleDisplay !== "none" ||
          !String(initial.headJustify).endsWith("end")
        ) {
          throw new Error(`float guest is not opaque / chrome-less: ${JSON.stringify(initial)}`);
        }
        const frameInfo = await evaluate(`(function(){
          var frame = document.getElementById("floatTestFrame");
          return {
            href: frame.contentWindow.location.href,
            search: frame.contentWindow.location.search,
            hash: frame.contentWindow.location.hash,
            sandbox: frame.getAttribute("sandbox")
          };
        })()`);
        if (
          frameInfo.search !== "?wsr_float=1" ||
          frameInfo.hash !== "" ||
          frameInfo.href.includes(token) ||
          frameInfo.href.includes("access_token") ||
          frameInfo.sandbox !== "allow-scripts allow-same-origin allow-forms"
        ) {
          throw new Error(`float frame URL/sandbox leaked or changed: ${JSON.stringify(frameInfo)}`);
        }
        const dirtyEvent = await waitEvent("wsr:float-state", "float dirty state");
        if (dirtyEvent.id !== "float-test" || dirtyEvent.workspaceId !== "ui" || dirtyEvent.dirty !== true) {
          throw new Error(`float dirty state mismatch: ${JSON.stringify(dirtyEvent)}`);
        }

        await evaluate(`window.__floatTestPost({ type: "wsr:float-dock-request", protocol: 1, id: "float-test" })`);
        const dockEvent = await waitEvent("wsr:float-dock-payload", "float dock payload");
        if (
          dockEvent.id !== "float-test" ||
          dockEvent.workspaceId !== "ui" ||
          !dockEvent.row ||
          dockEvent.row.path !== "float-probe.txt" ||
          !dockEvent.draft ||
          dockEvent.draft.draft !== "float initial draft\nsecond line\n" ||
          dockEvent.draft.dirty !== true
        ) {
          throw new Error(`float dock payload mismatch: ${JSON.stringify(dockEvent)}`);
        }
        if ((await evaluate(`window.__floatTestEvents.some(function(e){ return e.type === "wsr:float-closed"; })`)) === true) {
          throw new Error("dock request must not close the float guest");
        }

        await evaluate(`window.__floatTestPost({ type: "wsr:float-close-request", protocol: 1, id: "float-test" })`);
        const dialog = await waitFrame(
          `(function(){
            var box = d.querySelector(".wsr-overlay .wsr-dialog");
            if (!box) return null;
            return {
              title: box.querySelector(".wsr-dialogTitle") ? box.querySelector(".wsr-dialogTitle").textContent : "",
              message: box.querySelector(".wsr-dialogMessage") ? box.querySelector(".wsr-dialogMessage").textContent : "",
              actions: Array.from(box.querySelectorAll(".wsr-dialogActions button")).map(function(btn){ return btn.textContent; })
            };
          })()`,
          "dirty float close dialog",
        );
        if (
          dialog.title !== "关闭浮窗？" ||
          !dialog.message.includes("未保存") ||
          dialog.actions.join("|") !== "取消|丢弃并关闭|保存并关闭"
        ) {
          throw new Error(`dirty float close dialog mismatch: ${JSON.stringify(dialog)}`);
        }
        await frameRun(`(function(){
          var btn = Array.from(d.querySelectorAll(".wsr-dialogActions button")).find(function(b){ return b.textContent === "取消"; });
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        await waitFrame(
          `d.querySelector(".wsr-overlay .wsr-dialog") === null`,
          "dirty float close dialog cancelled",
        );
        if ((await evaluate(`window.__floatTestEvents.some(function(e){ return e.type === "wsr:float-closed"; })`)) === true) {
          throw new Error("cancelled float close must not emit float-closed");
        }

        await frameRun(`(function(){
          var el = d.getElementById("editor");
          var setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set;
          setter.call(el, "float saved draft\\nsecond line\\n");
          el.dispatchEvent(new w.Event("input", { bubbles: true }));
          return el.value;
        })()`);
        await evaluate(`window.__floatTestPost({ type: "wsr:float-close-request", protocol: 1, id: "float-test" })`);
        await waitFrame(
          `d.querySelector(".wsr-overlay .wsr-dialog") !== null`,
          "float save-and-close dialog after edit",
        );
        await frameRun(`(function(){
          var btn = Array.from(d.querySelectorAll(".wsr-dialogActions button")).find(function(b){ return b.textContent === "保存并关闭"; });
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        const closed = await waitEvent("wsr:float-closed", "float save-and-close closed event");
        if (closed.id !== "float-test" || closed.workspaceId !== "ui") {
          throw new Error(`float closed event mismatch: ${JSON.stringify(closed)}`);
        }
        if (readFileSync(floatFile, "utf8") !== savedText) {
          throw new Error(`float save-and-close disk content mismatch: ${JSON.stringify(readFileSync(floatFile, "utf8"))}`);
        }

        await mountFloat("float-test-2", {
          editing: true,
          draft: "float discard draft\nsecond line\n",
          baselineText: savedText,
          dirty: true,
        });
        await waitFrame(
          `(function(){ var el = d.getElementById("editor"); return el && el.value === "float discard draft\\nsecond line\\n"; })()`,
          "float discard draft editor",
        );
        await evaluate(`window.__floatTestPost({ type: "wsr:float-close-request", protocol: 1, id: "float-test-2" })`);
        await waitFrame(
          `(function(){
            var box = d.querySelector(".wsr-overlay .wsr-dialog");
            return box && Array.from(box.querySelectorAll(".wsr-dialogActions button")).some(function(b){ return b.textContent === "丢弃并关闭"; });
          })()`,
          "float discard dialog",
        );
        await frameRun(`(function(){
          var btn = Array.from(d.querySelectorAll(".wsr-dialogActions button")).find(function(b){ return b.textContent === "丢弃并关闭"; });
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        await waitEvent("wsr:float-closed", "float discard closed event");
        if (readFileSync(floatFile, "utf8") !== savedText) {
          throw new Error(`float discard changed disk content: ${JSON.stringify(readFileSync(floatFile, "utf8"))}`);
        }

        await mountFloat("float-test-3", null);
        await waitFrame(
          `(function(){
            var app = d.querySelector('.wsr-floatApp[data-wsr-float-app="float-test-3"]');
            var preview = d.getElementById("preview");
            return app && preview && preview.textContent.includes("float saved draft");
          })()`,
          "float clean preview",
        );
        await evaluate(`window.__floatTestPost({ type: "wsr:float-close-request", protocol: 1, id: "float-test-3" })`);
        const cleanClosed = await waitEvent("wsr:float-closed", "float clean close event");
        if (cleanClosed.id !== "float-test-3") {
          throw new Error(`float clean close id mismatch: ${JSON.stringify(cleanClosed)}`);
        }
        if ((await frameRun(`d.querySelector(".wsr-overlay .wsr-dialog") !== null`)) === true) {
          throw new Error("clean float close must not open the dirty dialog");
        }

        const tabsAfter = await evaluate(`localStorage.getItem(${JSON.stringify(tabsKey)})`);
        if (tabsAfter !== tabsBefore) {
          throw new Error(`float guest modified workspace tabs persistence: before=${tabsBefore} after=${tabsAfter}`);
        }
      } finally {
        await evaluate(`(function(){
          var old = document.getElementById("floatTestHost");
          if (old) old.remove();
          if (window.__floatTestListener) window.removeEventListener("message", window.__floatTestListener);
          delete window.__floatTestMount;
          delete window.__floatTestPost;
          if (${JSON.stringify(previousPrefs)} === null) localStorage.removeItem(${JSON.stringify(prefsKey)});
          else localStorage.setItem(${JSON.stringify(prefsKey)}, ${JSON.stringify(previousPrefs)});
          return true;
        })()`);
        rmSync(floatFile, { force: true });
        await sleep(200);
      }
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
