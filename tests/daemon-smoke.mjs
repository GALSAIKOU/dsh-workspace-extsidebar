/**
 * Standalone daemon smoke test.
 *
 * Verifies the L2 daemon boundary in an isolated temp workspace:
 *  - static standalone shell + auth (token/loopback Host/same-origin),
 *  - workspace bootstrap + daemon list/watch,
 *  - reused host routes (res/read, fs/save, git/status, search),
 *  - a real separate CLI process (stdout ready line + stdin-close shutdown).
 *
 * No DSH process or real profile is touched; all fixture state lives in temp
 * directories and every started process/server is closed in finally.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import http from "node:http";
import { randomBytes } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginDir = path.join(repoRoot, "packages", "dsh-workspace-extsidebar");
const daemonEntry = path.join(pluginDir, "daemon", "main.js");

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
if (hasRg) process.env.DSH_WORKSPACE_REGION_RG = rgPath;

const { createDaemon } = await import(pathToFileURL(path.join(pluginDir, "daemon", "server.js")).href);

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

function rmDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort cleanup */
  }
}

/* ------------------------------------------------------------------ *
 * Fixtures                                                            *
 * ------------------------------------------------------------------ */

const mainRoot = tempDir("wsr-daemon-main-");
const secondRoot = tempDir("wsr-daemon-second-");
const bigRoot = tempDir("wsr-daemon-big-");
const daemonLogDir = path.join(tempDir("wsr-daemon-logbase-"), "logs");
mkdirSync(path.join(mainRoot, "src", "nested"), { recursive: true });
mkdirSync(path.join(mainRoot, "empty"), { recursive: true });
writeFileSync(path.join(mainRoot, "src", "app.txt"), "alpha needle\nsecond line\n");
writeFileSync(path.join(mainRoot, "src", "nested", "deep.txt"), "deep needle\n");
writeFileSync(path.join(mainRoot, "big.txt"), "l1\nl2\nl3\n");
writeFileSync(path.join(secondRoot, "other.txt"), "other workspace\n");

// Big workspace: one >8 MB file for streamed paging plus one ~1.3 MB search
// fixture whose NDJSON frames fill the socket buffer (backpressure path).
const bigLines = [];
for (let index = 1; index <= 9000; index += 1) bigLines.push(`L${index} ${"a".repeat(980)}`);
writeFileSync(path.join(bigRoot, "stream.txt"), `${bigLines.join("\n")}\n`);
const bulkLines = [];
for (let index = 0; index < 12000; index += 1) {
  bulkLines.push(`bulkneedle ${String(index).padStart(6, "0")} ${"q".repeat(48)}`);
}
writeFileSync(path.join(bigRoot, "bulk.txt"), `${bulkLines.join("\n")}\n`);

const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
if (hasGit) {
  execFileSync("git", ["init", "-q", mainRoot], { windowsHide: true });
  execFileSync("git", ["-C", mainRoot, "config", "user.email", "test"], { windowsHide: true });
  execFileSync("git", ["-C", mainRoot, "config", "user.name", "test"], { windowsHide: true });
  execFileSync("git", ["-C", mainRoot, "add", "src/app.txt"], { windowsHide: true });
  execFileSync("git", ["-C", mainRoot, "commit", "-q", "-m", "initial"], { windowsHide: true });
  writeFileSync(path.join(mainRoot, "src", "app.txt"), "alpha needle changed\nsecond line\n");
}

const daemon = await createDaemon({
  workspaces: [
    { id: "main", title: "Main Workspace", root: mainRoot },
    { id: "second", root: secondRoot },
    { id: "big", root: bigRoot },
  ],
  token: `wsr-smoke-${randomBytes(8).toString("hex")}`,
  logDir: daemonLogDir,
});

function api(pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.auth !== false) headers.authorization = `Bearer ${options.token ?? daemon.token}`;
  let body;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  if (options.rawBody !== undefined) body = options.rawBody;
  return fetch(`${daemon.url}${pathname}`, {
    method: options.method || "GET",
    headers,
    body,
  }).then(async (response) => {
    const text = await response.text();
    let json = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  });
}

function rawRequest(pathname, options = {}) {
  const target = new URL(daemon.url);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: pathname,
        method: options.method || "GET",
        headers: options.headers || {},
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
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

async function waitForJsonLine(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ready line; stderr=${stderr}`));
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
      reject(new Error(`daemon exited before ready (code ${String(code)}); stderr=${stderr}`));
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const at = buffer.indexOf("\n");
      if (at === -1) return;
      const line = buffer.slice(0, at);
      cleanup();
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(new Error(`invalid ready line ${JSON.stringify(line)}: ${error.message}`));
      }
    };
    child.stderr.on("data", onErr);
    child.on("exit", onExit);
    child.stdout.on("data", onData);
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for process exit"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    const onExit = (code, signal) => {
      cleanup();
      resolve(code === null ? (signal ? -1 : 0) : code);
    };
    child.once("exit", onExit);
  });
}

try {
  await check("standalone static shell is served without auth and has CSP", async () => {
    const response = await api("/", { auth: false });
    if (response.status !== 200) throw new Error(`expected 200, got ${response.status}`);
    if (!response.headers.get("content-type")?.includes("text/html")) throw new Error("wrong content-type");
    for (const asset of [
      "assets/style.css",
      "assets/primitives.js",
      "assets/api.js",
      "assets/state.js",
      "assets/i18n.js",
      "assets/app.js",
      "assets/vendor/react.production.min.js",
      "assets/vendor/react-dom.production.min.js",
    ]) {
      if (!response.text.includes(asset)) throw new Error(`shell lost ${asset}`);
    }
    const csp = response.headers.get("content-security-policy") || "";
    if (!csp.includes("default-src 'self'") || !csp.includes("script-src 'self'")) {
      throw new Error(`missing CSP: ${csp}`);
    }
    const apiAsset = await api("/assets/api.js", { auth: false });
    if (apiAsset.status !== 200 || !apiAsset.text.includes("daemon/bootstrap") || !apiAsset.text.includes("readNdjson")) {
      throw new Error("standalone api adapter asset missing");
    }
    const stateAsset = await api("/assets/state.js", { auth: false });
    if (stateAsset.status !== 200 || !stateAsset.text.includes("dsh.workspace-region.v1.") || !stateAsset.text.includes("useSyncExternalStore")) {
      throw new Error("standalone state asset missing");
    }
    const appAsset = await api("/assets/app.js", { auth: false });
    if (appAsset.status !== 200 || !appAsset.text.includes("ReactDOM") || !appAsset.text.includes("createRoot")) {
      throw new Error("standalone app.js missing");
    }
    const primitiveAsset = await api("/assets/primitives.js", { auth: false });
    if (primitiveAsset.status !== 200 || !primitiveAsset.text.includes("Switch") || !primitiveAsset.text.includes("Tooltip")) {
      throw new Error("standalone primitives asset missing");
    }
    const styleAsset = await api("/assets/style.css", { auth: false });
    if (styleAsset.status !== 200 || !styleAsset.text.includes(".wsr-app") || !styleAsset.text.includes(".wsr-btn")) {
      throw new Error("standalone style sheet missing");
    }
    const reactAsset = await api("/assets/vendor/react.production.min.js", { auth: false });
    if (reactAsset.status !== 200 || !reactAsset.text.includes("React")) {
      throw new Error(`vendored react asset missing (${reactAsset.status})`);
    }
    const reactDomAsset = await api("/assets/vendor/react-dom.production.min.js", { auth: false });
    if (reactDomAsset.status !== 200 || reactDomAsset.text.length < 10000) {
      throw new Error(`vendored react-dom asset missing (${reactDomAsset.status})`);
    }
    const traversal = await api("/assets/..%2fpackage.json", { auth: false });
    if (traversal.status !== 404) throw new Error(`traversal should be 404, got ${traversal.status}`);
    const vendorTraversal = await api("/assets/vendor/..%2fpackage.json", { auth: false });
    if (vendorTraversal.status !== 404) throw new Error(`vendor traversal should be 404, got ${vendorTraversal.status}`);
  });

  await check("bootstrap and data routes reject missing/wrong token", async () => {
    const noAuth = await api("/workspace-region/daemon/bootstrap", { auth: false });
    if (noAuth.status !== 403) throw new Error(`no-auth expected 403, got ${noAuth.status}`);
    const bad = await api("/workspace-region/daemon/bootstrap", { token: "not-the-token" });
    if (bad.status !== 403) throw new Error(`wrong token expected 403, got ${bad.status}`);
    const dataNoAuth = await api("/workspace-region/daemon/list", {
      method: "POST",
      auth: false,
      body: { sessionId: "main", path: "" },
    });
    if (dataNoAuth.status !== 403) throw new Error(`data route without auth should 403, got ${dataNoAuth.status}`);
  });

  await check("loopback Host and same-origin enforcement", async () => {
    const target = new URL(daemon.url);
    const badHost = await rawRequest("/workspace-region/daemon/bootstrap", {
      headers: {
        host: "evil.example",
        authorization: `Bearer ${daemon.token}`,
      },
    });
    if (badHost.status !== 403) throw new Error(`bad Host expected 403, got ${badHost.status}`);
    const badOrigin = await rawRequest("/workspace-region/daemon/bootstrap", {
      headers: {
        host: target.host,
        origin: "https://evil.example",
        authorization: `Bearer ${daemon.token}`,
      },
    });
    if (badOrigin.status !== 403) throw new Error(`bad Origin expected 403, got ${badOrigin.status}`);
    const goodOrigin = await rawRequest("/workspace-region/daemon/bootstrap", {
      headers: {
        host: target.host,
        origin: `http://${target.host}`,
        authorization: `Bearer ${daemon.token}`,
      },
    });
    if (goodOrigin.status !== 200) throw new Error(`same-origin expected 200, got ${goodOrigin.status}`);
  });

  await check("health endpoint is fenced and reports daemon identity", async () => {
    const noAuth = await api("/workspace-region/daemon/health", { auth: false });
    if (noAuth.status !== 403) throw new Error(`health no-auth expected 403, got ${noAuth.status}`);
    const health = await api("/workspace-region/daemon/health");
    if (health.status !== 200 || health.json?.ok !== true) throw new Error(health.text);
    if (health.json.pid !== process.pid || health.json.protocol !== 1 || health.json.workspaces !== 3) {
      throw new Error(`unexpected health payload: ${health.text}`);
    }
  });

  await check("clientlog writes into the daemon-owned log directory", async () => {
    if (daemon.logDir !== daemonLogDir) throw new Error(`logDir mismatch: ${daemon.logDir}`);
    const response = await api("/workspace-region/clientlog", {
      method: "POST",
      body: { scope: "daemon-smoke", message: "daemon log probe", stack: "probe stack" },
    });
    if (response.status !== 200 || response.json?.ok !== true) throw new Error(response.text);
    const logFile = path.join(daemonLogDir, "dsh-workspace-extsidebar.log");
    if (!existsSync(logFile)) throw new Error(`missing daemon log file: ${logFile}`);
    const text = readFileSync(logFile, "utf8");
    if (!text.includes("client:daemon-smoke") || !text.includes("daemon log probe")) {
      throw new Error(`daemon log content mismatch: ${text}`);
    }
  });

  await check("bootstrap lists workspaces with synthetic session ids", async () => {
    const response = await api("/workspace-region/daemon/bootstrap");
    if (response.status !== 200 || response.json?.ok !== true) throw new Error(response.text);
    if (response.json.standalone !== true) throw new Error("missing standalone flag");
    const byId = Object.fromEntries((response.json.workspaces || []).map((workspace) => [workspace.id, workspace]));
    if (!byId.main || byId.main.sessionId !== "main") throw new Error(`main workspace missing: ${response.text}`);
    if (!byId.second || byId.second.title !== path.basename(secondRoot)) throw new Error("second workspace default title wrong");
  });

  await check("daemon/list lists directories/files and enforces containment", async () => {
    const root = await api("/workspace-region/daemon/list", {
      method: "POST",
      body: { sessionId: "main", path: "" },
    });
    if (root.status !== 200 || root.json?.ok !== true) throw new Error(root.text);
    const names = root.json.entries.map((entry) => `${entry.type}:${entry.name}`);
    for (const expected of ["directory:src", "directory:empty", "file:big.txt"]) {
      if (!names.includes(expected)) throw new Error(`missing ${expected} in ${JSON.stringify(names)}`);
    }
    if (root.json.entries[0].type !== "directory") throw new Error("directories should sort first");
    const empty = await api("/workspace-region/daemon/list", {
      method: "POST",
      body: { sessionId: "main", path: "empty" },
    });
    if (empty.json?.entries?.length !== 0) throw new Error("empty dir should list no entries");
    const nested = await api("/workspace-region/daemon/list", {
      method: "POST",
      body: { sessionId: "main", path: "src" },
    });
    if (!nested.json.entries.some((entry) => entry.path === "src/nested" && entry.name === "nested")) {
      throw new Error(`nested path mismatch: ${nested.text}`);
    }
    const outside = await api("/workspace-region/daemon/list", {
      method: "POST",
      body: { sessionId: "main", path: "../" },
    });
    if (outside.status !== 403) throw new Error(`outside workspace expected 403, got ${outside.status} ${outside.text}`);
    const missing = await api("/workspace-region/daemon/list", {
      method: "POST",
      body: { sessionId: "main", path: "no-such-dir" },
    });
    if (missing.status !== 404) throw new Error(`missing dir expected 404, got ${missing.status}`);
  });

  await check("reused res/read pages workspace files through the daemon ctx", async () => {
    const first = await api("/workspace-region/res/read", {
      method: "POST",
      body: { sessionId: "main", path: "big.txt", offset: 1, limit: 2 },
    });
    if (first.status !== 200 || first.json?.ok !== true) throw new Error(first.text);
    if (first.json.text !== "l1\nl2" || first.json.lines !== 2 || first.json.eof !== false) {
      throw new Error(`first page mismatch: ${first.text}`);
    }
    const second = await api("/workspace-region/res/read", {
      method: "POST",
      body: { sessionId: "main", path: "big.txt", offset: 3, limit: 2 },
    });
    if (second.json.text !== "l3" || second.json.lines !== 1 || second.json.eof !== true) {
      throw new Error(`second page mismatch: ${second.text}`);
    }
  });

  await check("res/read streams pages above the 8 MB cache cap", async () => {
    const first = await api("/workspace-region/res/read", {
      method: "POST",
      body: { sessionId: "big", path: "stream.txt", offset: 1, limit: 2 },
    });
    if (first.status !== 200 || first.json?.ok !== true) throw new Error(first.text);
    if (first.json.bytes <= 8 * 1024 * 1024) throw new Error(`stream fixture too small: ${first.json.bytes}`);
    if (first.json.text !== bigLines.slice(0, 2).join("\n") || first.json.lines !== 2 || first.json.eof !== false) {
      throw new Error(`first streamed page mismatch: ${first.json.text.slice(0, 120)}`);
    }
    const mid = await api("/workspace-region/res/read", {
      method: "POST",
      body: { sessionId: "big", path: "stream.txt", offset: 4500, limit: 3 },
    });
    if (mid.status !== 200) throw new Error(mid.text);
    if (mid.json.text !== bigLines.slice(4499, 4502).join("\n") || mid.json.lines !== 3 || mid.json.eof !== false) {
      throw new Error(`mid streamed page mismatch: ${mid.json.text.slice(0, 120)}`);
    }
    const last = await api("/workspace-region/res/read", {
      method: "POST",
      body: { sessionId: "big", path: "stream.txt", offset: 9000, limit: 5 },
    });
    if (last.status !== 200) throw new Error(last.text);
    if (last.json.text !== bigLines[8999] || last.json.lines !== 1 || last.json.eof !== true) {
      throw new Error(`last streamed page mismatch: ${last.json.text.slice(0, 120)}`);
    }
    const beyond = await api("/workspace-region/res/read", {
      method: "POST",
      body: { sessionId: "big", path: "stream.txt", offset: 9005, limit: 2 },
    });
    if (beyond.status !== 200) throw new Error(beyond.text);
    if (beyond.json.text !== "" || beyond.json.lines !== 0 || beyond.json.eof !== true || beyond.json.offset !== 9005) {
      throw new Error(`beyond page mismatch: ${beyond.text}`);
    }
  });

  await check("reused fs/save + fs/stat write and conflict-check", async () => {
    const statResponse = await api("/workspace-region/fs/stat", {
      method: "POST",
      body: { sessionId: "main", path: "src/nested/deep.txt" },
    });
    if (statResponse.status !== 200) throw new Error(statResponse.text);
    const mtime = statResponse.json.mtimeMs;
    const conflict = await api("/workspace-region/fs/save", {
      method: "POST",
      body: { sessionId: "main", path: "src/nested/deep.txt", content: "changed\n", expectedMtimeMs: mtime - 1000 },
    });
    if (conflict.status !== 409) throw new Error(`expected conflict 409, got ${conflict.status} ${conflict.text}`);
    const saved = await api("/workspace-region/fs/save", {
      method: "POST",
      body: { sessionId: "main", path: "src/nested/deep.txt", content: "changed from daemon\n", expectedMtimeMs: mtime },
    });
    if (saved.status !== 200 || saved.json?.ok !== true) throw new Error(saved.text);
    if (readFileSync(path.join(mainRoot, "src", "nested", "deep.txt"), "utf8") !== "changed from daemon\n") {
      throw new Error("saved file content mismatch on disk");
    }
  });

  await check("fs/replace runs many files through the bounded pool", async () => {
    mkdirSync(path.join(secondRoot, "batch"));
    for (let index = 0; index < 12; index += 1) {
      writeFileSync(path.join(secondRoot, "batch", `f${index}.txt`), `foo one\nfoo two ${index}\n`);
    }
    const response = await api("/workspace-region/fs/replace", {
      method: "POST",
      body: { sessionId: "second", q: "foo", replacement: "bar" },
    });
    if (response.status !== 200) throw new Error(`replace ${response.status}: ${response.text}`);
    const frames = parseFrames(response.text);
    const done = frames.find((frame) => frame.type === "done");
    if (!done || done.files !== 12 || done.count !== 24 || done.failed !== 0 || done.skipped !== 0) {
      throw new Error(`replace pool tallies wrong: ${response.text}`);
    }
    for (let index = 0; index < 12; index += 1) {
      const content = readFileSync(path.join(secondRoot, "batch", `f${index}.txt`), "utf8");
      if (content !== `bar one\nbar two ${index}\n`) {
        throw new Error(`replace output mismatch for f${index}: ${JSON.stringify(content)}`);
      }
    }
    // A client abort must not wedge the daemon afterwards.
    const controller = new AbortController();
    const aborted = fetch(`${daemon.url}/workspace-region/fs/replace`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "second", q: "bar", replacement: "foo" }),
      signal: controller.signal,
    }).catch(() => null);
    controller.abort();
    await aborted;
    const health = await api("/workspace-region/daemon/health");
    if (health.status !== 200) throw new Error(`daemon unhealthy after aborted replace: ${health.status}`);
  });

  if (hasRg) {
    await check("reused name/content search routes stream NDJSON in the daemon", async () => {
      const names = await api(
        `/workspace-region/res/names?sessionId=main&q=${encodeURIComponent("app")}&gitignore=1`,
      );
      if (names.status !== 200) throw new Error(`names search ${names.status}: ${names.text}`);
      const nameFrames = parseFrames(names.text);
      if (!nameFrames.some((frame) => frame.type === "batch" && frame.matches.some((match) => match.path === "src/app.txt"))) {
        throw new Error(`name search missed src/app.txt: ${names.text}`);
      }
      if (!nameFrames.some((frame) => frame.type === "done")) throw new Error("name search missing done frame");
      const content = await api(
        `/workspace-region/res/content?sessionId=main&q=${encodeURIComponent("needle")}&gitignore=1`,
      );
      if (content.status !== 200) throw new Error(`content search ${content.status}: ${content.text}`);
      const contentFrames = parseFrames(content.text);
      if (!contentFrames.some((frame) => frame.type === "match" && frame.path === "src/app.txt")) {
        throw new Error(`content search missed src/app.txt: ${content.text}`);
      }
      if (!contentFrames.some((frame) => frame.type === "done")) throw new Error("content search missing done frame");
      const scopedNames = await api(
        `/workspace-region/res/names?sessionId=main&q=${encodeURIComponent("app")}&gitignore=1&dir=src`,
      );
      if (scopedNames.status !== 200) throw new Error(`scoped names search ${scopedNames.status}: ${scopedNames.text}`);
      const scopedNameFrames = parseFrames(scopedNames.text);
      if (!scopedNameFrames.some((frame) => frame.type === "batch" && frame.matches.some((match) => match.path === "src/app.txt"))) {
        throw new Error(`scoped name search missed src/app.txt: ${scopedNames.text}`);
      }
      const scopedContent = await api(
        `/workspace-region/res/content?sessionId=main&q=${encodeURIComponent("changed")}&gitignore=1&dir=src/nested`,
      );
      if (scopedContent.status !== 200) throw new Error(`scoped content search ${scopedContent.status}: ${scopedContent.text}`);
      const scopedContentFrames = parseFrames(scopedContent.text);
      const scopedMatches = scopedContentFrames.filter((frame) => frame.type === "match");
      if (
        scopedMatches.length !== 1 ||
        scopedMatches[0].path !== "src/nested/deep.txt"
      ) {
        throw new Error(`scoped content search paths mismatch: ${scopedContent.text}`);
      }
    });

    await check("content search applies backpressure and still delivers every match", async () => {
      const target = new URL(daemon.url);
      const text = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("content search backpressure test timed out")), 15000);
        const finish = (fn, value) => {
          clearTimeout(timer);
          fn(value);
        };
        const request = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: `/workspace-region/res/content?sessionId=big&q=bulkneedle&gitignore=1`,
            method: "GET",
            headers: { authorization: `Bearer ${daemon.token}` },
          },
          (response) => {
            if (response.statusCode !== 200) {
              response.resume();
              finish(reject, new Error(`unexpected status ${String(response.statusCode)}`));
              return;
            }
            // Stop reading while the server produces > 1 MB of NDJSON: its
            // socket buffer must push back, pause ripgrep, then resume on drain.
            response.pause();
            setTimeout(() => {
              const chunks = [];
              response.on("data", (chunk) => chunks.push(chunk));
              response.on("end", () => finish(resolve, Buffer.concat(chunks).toString("utf8")));
              response.on("error", (error) => finish(reject, error));
              response.resume();
            }, 300);
          },
        );
        request.on("error", (error) => finish(reject, error));
        request.end();
      });
      const frames = parseFrames(text);
      const matchCount = frames.filter((frame) => frame.type === "match").length;
      const done = frames.find((frame) => frame.type === "done");
      if (matchCount !== 12000) throw new Error(`expected 12000 matches, got ${matchCount}`);
      if (!done) throw new Error("backpressure search missing done frame");
    });

    await check("aborting a content search closes the stream and kills ripgrep promptly", async () => {
      const target = new URL(daemon.url);
      const firstChunk = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("content search abort probe timed out")), 10000);
        const finish = (fn, value) => {
          clearTimeout(timer);
          fn(value);
        };
        const request = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: `/workspace-region/res/content?sessionId=big&q=bulkneedle&gitignore=1`,
            method: "GET",
            headers: { authorization: `Bearer ${daemon.token}` },
          },
          (response) => {
            if (response.statusCode !== 200) {
              response.resume();
              finish(reject, new Error(`unexpected status ${String(response.statusCode)}`));
              return;
            }
            response.once("data", (chunk) => {
              request.destroy();
              response.destroy();
              finish(resolve, chunk.toString("utf8"));
            });
            response.on("error", () => {});
          },
        );
        request.on("error", () => {});
        request.end();
      });
      if (!firstChunk.includes('"type":"begin"') && !firstChunk.includes('"type":"match"')) {
        throw new Error(`expected an NDJSON frame before abort: ${firstChunk.slice(0, 200)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      const health = await api("/workspace-region/daemon/health");
      if (health.status !== 200 || health.json?.ok !== true) {
        throw new Error(`daemon unhealthy after aborted content search: ${health.status} ${health.text}`);
      }
      const followUp = await api(`/workspace-region/res/content?sessionId=main&q=${encodeURIComponent("needle")}&gitignore=1`);
      if (followUp.status !== 200 || !parseFrames(followUp.text).some((frame) => frame.type === "done")) {
        throw new Error(`search after abort failed: ${followUp.status} ${followUp.text}`);
      }
    });
  } else {
    console.log(`SKIP  search routes (vendored ripgrep missing: ${rgPath})`);
  }

  if (hasGit) {
    await check("reused git routes run in the daemon process", async () => {
      const status = await api("/workspace-region/git/status", {
        method: "POST",
        body: { sessionId: "main" },
      });
      if (status.status !== 200 || status.json?.ok !== true) throw new Error(status.text);
      if (status.json.vcs !== "git" || status.json.isRepo !== true) throw new Error(status.text);
      if (!status.json.entries?.some((entry) => entry.path === "src/app.txt")) {
        throw new Error(`git status missed modified file: ${status.text}`);
      }
    });
  } else {
    console.log("SKIP  git route (system git unavailable)");
  }

  await check("daemon/watch streams ready + change frames and stops on cancel", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let reader = null;
    try {
      const response = await fetch(
        `${daemon.url}/workspace-region/daemon/watch?sessionId=main&path=${encodeURIComponent("src")}`,
        {
          headers: { authorization: `Bearer ${daemon.token}` },
          signal: controller.signal,
        },
      );
      if (!response.ok || response.body === null) throw new Error(`watch failed: ${response.status}`);
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let pending = "";
      const nextFrame = async () => {
        for (;;) {
          const newline = pending.indexOf("\n");
          if (newline !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            if (line === "") continue;
            return JSON.parse(line);
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("watch stream ended early");
          pending += decoder.decode(value, { stream: true });
        }
      };
      const ready = await nextFrame();
      if (ready.kind !== "ready") throw new Error(`expected ready frame, got ${JSON.stringify(ready)}`);
      writeFileSync(path.join(mainRoot, "src", "watched.txt"), "watch me\n");
      const changed = await nextFrame();
      if (changed.kind !== "change") throw new Error(`expected change frame, got ${JSON.stringify(changed)}`);
      clearTimeout(timer);
      await reader.cancel().catch(() => {});
      reader = null;
    } finally {
      clearTimeout(timer);
      if (reader !== null) await reader.cancel().catch(() => {});
      controller.abort();
    }
  });

  await check("daemon/watch shares one stream across multiple directories", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let reader = null;
    try {
      const response = await fetch(`${daemon.url}/workspace-region/daemon/watch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${daemon.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sessionId: "main", paths: ["", "src"] }),
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) throw new Error(`multi watch failed: ${response.status}`);
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let pending = "";
      const nextFrame = async () => {
        for (;;) {
          const newline = pending.indexOf("\n");
          if (newline !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            if (line === "") continue;
            return JSON.parse(line);
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("multi watch stream ended early");
          pending += decoder.decode(value, { stream: true });
        }
      };
      const ready = await nextFrame();
      if (ready.kind !== "ready" || !Array.isArray(ready.paths) || !ready.paths.includes("") || !ready.paths.includes("src")) {
        throw new Error(`unexpected multi ready frame: ${JSON.stringify(ready)}`);
      }
      writeFileSync(path.join(mainRoot, "multi-watched.txt"), "multi watch\n");
      let changed = null;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const frame = await nextFrame();
        if (frame.kind === "change" && frame.path === "" && Array.isArray(frame.names) && frame.names.includes("multi-watched.txt")) {
          changed = frame;
          break;
        }
      }
      if (changed === null) throw new Error("multi watch did not emit the root change frame");
      clearTimeout(timer);
      await reader.cancel().catch(() => {});
      reader = null;
    } finally {
      clearTimeout(timer);
      if (reader !== null) await reader.cancel().catch(() => {});
      controller.abort();
    }
  });

  await daemon.close();

  await check("CLI runs as a separate process, prints ready JSON, exits on stdin close", async () => {
    const cliRoot = tempDir("wsr-daemon-cli-");
    writeFileSync(path.join(cliRoot, "hello.txt"), "hello daemon\n");
    const cliToken = `wsr-cli-${randomBytes(8).toString("hex")}`;
    const child = spawn(
      process.execPath,
      [daemonEntry, "--workspace", `cli=${cliRoot}`, "--port", "0", "--token", cliToken, "--exit-on-stdin-end"],
      { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    try {
      const ready = await waitForJsonLine(child, 10000);
      if (ready.type !== "ready") throw new Error(`unexpected ready payload: ${JSON.stringify(ready)}`);
      if (ready.pid !== child.pid || child.pid === process.pid) {
        throw new Error("daemon CLI did not run in a separate process");
      }
      if (!Array.isArray(ready.workspaces) || ready.workspaces[0]?.id !== "cli") {
        throw new Error(`CLI workspace missing: ${JSON.stringify(ready)}`);
      }
      const response = await fetch(`${ready.url}/workspace-region/daemon/bootstrap`, {
        headers: { authorization: `Bearer ${cliToken}` },
      });
      const payload = await response.json();
      if (response.status !== 200 || payload.ok !== true || payload.workspaces?.[0]?.id !== "cli") {
        throw new Error(`CLI bootstrap failed: ${JSON.stringify(payload)}`);
      }
      const listed = await fetch(`${ready.url}/workspace-region/daemon/list`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${cliToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sessionId: "cli", path: "" }),
      });
      const listedPayload = await listed.json();
      if (!listedPayload.entries?.some((entry) => entry.name === "hello.txt")) {
        throw new Error(`CLI list missed fixture: ${JSON.stringify(listedPayload)}`);
      }
      const closed = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
      child.stdin.end();
      const code = await Promise.race([
        closed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("CLI did not exit after stdin close")), 5000)),
      ]);
      if (code !== 0) throw new Error(`CLI exit code ${String(code)}`);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  await check("CLI reads token from stdin, enforces single-instance, and cleans up", async () => {
    const root = tempDir("wsr-daemon-cli2-");
    writeFileSync(path.join(root, "hello.txt"), "hello stdin daemon\n");
    const instanceFile = path.join(tempDir("wsr-daemon-lock-"), "instance.json");
    const logDir = path.join(tempDir("wsr-daemon-clilog-"), "logs");
    const token = `wsr-stdin-${randomBytes(8).toString("hex")}`;
    const child = spawn(
      process.execPath,
      [
        daemonEntry,
        "--workspace",
        `cli2=${root}`,
        "--port",
        "0",
        "--token-stdin",
        "--exit-on-stdin-end",
        "--instance-file",
        instanceFile,
        "--log-dir",
        logDir,
      ],
      { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let second = null;
    try {
      child.stdin.write(`${JSON.stringify({ type: "init", token })}\n`);
      const ready = await waitForJsonLine(child, 10000);
      if (ready.type !== "ready" || ready.token !== token) {
        throw new Error(`stdin token handshake failed: ${JSON.stringify(ready)}`);
      }
      if (ready.pid !== child.pid || ready.logDir !== logDir) {
        throw new Error(`handshake metadata mismatch: ${JSON.stringify(ready)}`);
      }
      const healthResponse = await fetch(`${ready.url}/workspace-region/daemon/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const healthPayload = await healthResponse.json();
      if (healthResponse.status !== 200 || healthPayload.ok !== true || healthPayload.pid !== child.pid) {
        throw new Error(`CLI health failed: ${JSON.stringify(healthPayload)}`);
      }
      if (!existsSync(instanceFile)) throw new Error("instance file was not written");
      if (readFileSync(instanceFile, "utf8").includes(token)) {
        throw new Error("instance file leaked the access token");
      }
      let lockInfo = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          lockInfo = JSON.parse(readFileSync(instanceFile, "utf8"));
          if (lockInfo.url !== undefined) break;
        } catch {
          lockInfo = null;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!lockInfo || lockInfo.pid !== child.pid || lockInfo.url !== ready.url) {
        throw new Error(`instance file metadata mismatch: ${JSON.stringify(lockInfo)}`);
      }
      second = spawn(
        process.execPath,
        [daemonEntry, "--workspace", `dup=${root}`, "--port", "0", "--token", "dup-token", "--instance-file", instanceFile],
        { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      let secondStderr = "";
      second.stderr.setEncoding("utf8");
      second.stderr.on("data", (chunk) => {
        secondStderr += chunk;
      });
      const secondCode = await waitForExit(second, 5000);
      if (secondCode !== 3 || !secondStderr.includes("already running")) {
        throw new Error(`duplicate daemon was not refused: code=${String(secondCode)} stderr=${secondStderr}`);
      }
      child.stdin.end();
      const code = await waitForExit(child, 5000);
      if (code !== 0) throw new Error(`handshake CLI exit code ${String(code)}`);
      if (existsSync(instanceFile)) throw new Error("instance file was not removed on exit");
    } finally {
      if (second !== null && second.exitCode === null) second.kill();
      if (child.exitCode === null) child.kill();
    }
  });
} finally {
  await daemon.close().catch(() => {});
  for (const dir of tempDirs) rmDir(dir);
}

console.log(`\n== daemon-smoke: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
