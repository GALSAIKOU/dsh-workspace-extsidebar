/**
 * Host-half smoke test.
 *
 * Verifies the parts of the host half that the client render harness cannot
 * see:
 *  - SVN status parsing (the seven-column format and the `xy` mapping),
 *  - git status / diff over the real `git` binary (incl. the unborn-branch
 *    `## No commits yet on <name>` header),
 *  - non-repository fallback (`vcs: "none"`),
 *  - external-path tabs: res/open mints a token and fs/save writes through
 *    it with the same CRLF/conflict contract (stat mints nothing),
 *  - a complete streamed content search with the vendored ripgrep (no
 *    deadline / no record cap: the response must reach `done`).
 *
 * Everything runs against temporary directories and a fake plugin context;
 * the real DSH installation is never touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginDir = path.join(repoRoot, "packages", "dsh-workspace-extsidebar");
const { parseSvnStatus } = await import(pathToFileURL(path.join(pluginDir, "vcs.js")).href);
const { parseStatus, decodeSvnOutput } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "git.js")).href);
const { searchGlobArgs, searchGlobRules, searchPathFilter } = await import(
  pathToFileURL(path.join(pluginDir, "host", "search-globs.js")).href
);

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name} :: ${error && error.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * SVN status parser                                                   *
 * ------------------------------------------------------------------ */

check("SVN status parser keeps changed paths and drops ignored/external ones", () => {
  const row = (flags, file) => `${flags.padEnd(7, " ")} ${file}`;
  const entries = parseSvnStatus(
    [
      row("M", "src/app.py"),
      row(" M", "prop-only.py"),
      row("?", "new file.txt"),
      row("!", "missing.py"),
      row("I", "ignored.log"),
      row("X", "external"),
      "",
    ].join("\r\n"),
  );
  const byPath = Object.fromEntries(entries.map((entry) => [entry.path, entry]));
  if (!byPath["src/app.py"] || byPath["src/app.py"].xy !== " M") throw new Error("modified file missing/wrong xy");
  if (!byPath["prop-only.py"] || byPath["prop-only.py"].xy !== " M") throw new Error("property-only change missing");
  if (!byPath["new file.txt"]) throw new Error("path with a space was not preserved");
  if (!byPath["missing.py"]) throw new Error("missing file missing");
  if (byPath["ignored.log"] || byPath["external"]) throw new Error("ignored/external entries leaked through");
  if (entries.length !== 4) throw new Error(`expected 4 entries, got ${entries.length}`);
});

check("SVN output decoding recovers GBK paths and keeps UTF-8 diff content", () => {
  if (process.platform !== "win32") return;
  const gbkPath = Buffer.from("d6d0cec4c4bfc2bc2fcec4bcfe2e747874", "hex");
  const status = Buffer.concat([Buffer.from("M       "), gbkPath, Buffer.from("\r\n")]);
  const entries = parseSvnStatus(decodeSvnOutput(status));
  if (entries.length !== 1 || entries[0].path !== "中文目录/文件.txt") {
    throw new Error(`GBK status path not decoded: ${JSON.stringify(entries)}`);
  }
  const diff = Buffer.concat([
    Buffer.from("Index: "),
    gbkPath,
    Buffer.from("\r\n===================================================================\r\n--- "),
    gbkPath,
    Buffer.from("\t(revision 1)\r\n+++ "),
    gbkPath,
    Buffer.from("\t(working copy)\r\n@@ -1 +1 @@\r\n"),
    Buffer.from("-旧内容\n+新内容\n", "utf8"),
  ]);
  const decoded = decodeSvnOutput(diff);
  for (const expected of [
    "Index: 中文目录/文件.txt",
    "--- 中文目录/文件.txt",
    "+++ 中文目录/文件.txt",
    "-旧内容",
    "+新内容",
  ]) {
    if (!decoded.includes(expected)) throw new Error(`decoded diff missing ${expected}`);
  }
  const utf8 = "M       中文目录/文件.txt\r\n";
  if (decodeSvnOutput(Buffer.from(utf8, "utf8")) !== utf8) throw new Error("valid UTF-8 output changed");
});

check("search globs keep ripgrep gitignore semantics and hard skips", () => {
  const args = searchGlobArgs("**/host/**\nutil", "**/packages/**");
  for (const expected of [
    "--glob=**/host/**",
    "--glob=*util*",
    "--glob=!**/packages/**",
    "--glob=!.git",
    "--glob=!node_modules",
  ]) {
    if (!args.includes(expected)) throw new Error(`missing ${expected} in ${JSON.stringify(args)}`);
  }
  if (args.indexOf("--glob=!node_modules") !== args.length - 1) {
    throw new Error("the hard skip list must come last");
  }
});

check("search globs honour the VCS / node_modules exclusion switches", () => {
  const noVcs = searchGlobArgs("", "", { excludeVcs: false, excludeNodeModules: true });
  if (noVcs.includes("--glob=!.git") || noVcs.includes("--glob=!.svn")) {
    throw new Error(`VCS skip still present with excludeVcs=0: ${JSON.stringify(noVcs)}`);
  }
  if (!noVcs.includes("--glob=!node_modules")) {
    throw new Error("node_modules skip dropped independently");
  }
  const noNode = searchGlobArgs("", "", { excludeVcs: true, excludeNodeModules: false });
  if (noNode.includes("--glob=!node_modules")) {
    throw new Error(`node_modules skip still present with excludeNodeModules=0: ${JSON.stringify(noNode)}`);
  }
  if (!noNode.includes("--glob=!.git")) throw new Error("VCS skip dropped independently");
  // An explicit include glob naming a VCS dir is admitted only when the
  // exclusion is off.
  const blocked = searchGlobArgs(".git/**", "", { excludeVcs: true });
  if (!blocked.includes("--glob=!.git")) throw new Error("include glob re-admitted a VCS dir");
  const allowed = searchGlobArgs(".git/**", "", { excludeVcs: false });
  if (!allowed.includes("--glob=.git/**")) throw new Error("include glob refused with excludeVcs=0");
});

check("search path filter honours the VCS / node_modules switches", () => {
  const noVcs = searchPathFilter("", "", { excludeVcs: false, excludeNodeModules: true });
  if (!noVcs.allows(".git/config", false)) throw new Error("VCS files still excluded with the switch off");
  if (noVcs.allows("node_modules/pkg/a.js", false)) throw new Error("node_modules skip dropped independently");
  const noNode = searchPathFilter("", "", { excludeVcs: true, excludeNodeModules: false });
  if (noNode.allows(".git/config", false)) throw new Error("VCS skip dropped independently");
  if (!noNode.allows("node_modules/pkg/a.js", false)) throw new Error("node_modules still excluded with the switch off");
});

check("search globs keep every supplied rule (no 24-rule cap)", () => {
  const include = Array.from({ length: 30 }, (_, index) => `*.f${index}`).join("\n");
  const rules = searchGlobRules(include, "");
  if (rules.length !== 30) throw new Error(`expected 30 rules, got ${rules.length}`);
  const args = searchGlobArgs(include, "");
  if (args.filter((arg) => arg.startsWith("--glob=*.f")).length !== 30) {
    throw new Error("glob args dropped rules");
  }
});

check("search path filter matches directories as ripgrep matches files", () => {
  const excluding = searchPathFilter("", "**/packages/**");
  if (excluding.allows("packages/a/host/log.js", false)) throw new Error("exclude glob admitted a nested file");
  if (excluding.dirVisible("packages/a/host")) throw new Error("exclude glob admitted a nested directory");
  if (!excluding.prunesDir("packages/a/host")) throw new Error("prune check missed an excluded directory");
  if (excluding.prunesDir("packages")) throw new Error("exclude glob pruned the directory itself");
  // A directory-name typo is not a prefix match: `package/**` must not hit
  // `packages/...`.
  const typo = searchPathFilter("", "package/**");
  if (!typo.allows("packages/a/log.js", false)) throw new Error("`package/**` wrongly matched `packages/`");
  const including = searchPathFilter("**/host/**", "");
  if (!including.dirVisible("packages/a/host")) throw new Error("include glob hid its own directory");
  if (including.dirVisible("packages")) throw new Error("include glob leaked an ancestor directory");
  if (including.prunesDir("packages")) throw new Error("an include glob must not prune ancestor descent");
  if (including.allows("packages/a/host/node_modules/x.js", false)) throw new Error("node_modules leaked");
  const basename = searchPathFilter("*.ts", "");
  if (!basename.allows("src/app.ts", false) || basename.allows("src/app.js", false)) {
    throw new Error("basename include glob mismatch");
  }
});

check("git status parser maps an unborn branch to its name", () => {
  const unborn = parseStatus("## No commits yet on master\0\0", "root");
  if (unborn.isRepo !== true || unborn.branch !== "master") {
    throw new Error(`unborn branch mismatch: ${JSON.stringify(unborn)}`);
  }
  const normal = parseStatus("## main...origin/main [ahead 1, behind 2]\0\0", "root");
  if (normal.branch !== "main" || normal.upstream !== "origin/main" || normal.ahead !== 1 || normal.behind !== 2) {
    throw new Error(`branch header mismatch: ${JSON.stringify(normal)}`);
  }
});

/* ------------------------------------------------------------------ *
 * Fake DSH context                                                    *
 * ------------------------------------------------------------------ */

const routes = new Map();
let workspaceRoot = tmpdir();
const ctx = {
  connection: { isTrustedRequest: () => true },
  webServer: {
    register(spec) {
      routes.set(spec.path, spec.handler);
      return () => {};
    },
  },
  effect(fn) {
    return fn();
  },
  sessions: {
    get() {
      return { header: { cwd: workspaceRoot } };
    },
  },
  get() {
    return undefined;
  },
};

const plugin = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
const { handleChunk } = await import(pathToFileURL(path.join(pluginDir, "host", "chunks.js")).href);
const { handleFs } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "fs.js")).href);
const { handleGit } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "git.js")).href);
const { handleVcs } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "tortoise.js")).href);
const { handleRaw } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "files.js")).href);
const { handleResource } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "res.js")).href);
const { handleClientLog } = await import(pathToFileURL(path.join(pluginDir, "host", "routes", "clientlog.js")).href);
const { buildConnectionFence, guardedRoute } = await import(pathToFileURL(path.join(pluginDir, "host", "router.js")).href);

// The DSH Host no longer exposes the old business routes; the route modules
// are the shared implementation used by daemon/server.js. Mount the same
// handler table into this fake context so the existing route tests keep
// exercising the shared modules, then separately assert the plugin itself
// registers only the daemon lifecycle route.
function mountSharedRoutes(targetCtx, targetMap) {
  const fence = buildConnectionFence(targetCtx);
  const defs = [
    ["prefix", "/workspace-region/bundle", (req, res) => handleChunk(req, res, fence), "lazy chunk route"],
    ["prefix", "/workspace-region/fs", (req, res) => handleFs(req, res, targetCtx, fence), "fs write route"],
    ["prefix", "/workspace-region/git", (req, res) => handleGit(req, res, targetCtx, fence), "git/svn read route"],
    ["prefix", "/workspace-region/vcs", (req, res) => handleVcs(req, res, targetCtx, fence), "tortoise launcher route"],
    ["exact", "/workspace-region/raw", (req, res) => handleRaw(req, res, targetCtx, fence), "raw file route"],
    ["prefix", "/workspace-region/res", (req, res) => handleResource(req, res, targetCtx, fence), "resource route"],
    ["exact", "/workspace-region/clientlog", (req, res) => handleClientLog(req, res, fence), "client log route"],
  ];
  for (const [kind, path, handler, label] of defs) {
    targetMap.set(path, guardedRoute(label, handler));
  }
}

mountSharedRoutes(ctx, routes);
{
  const pluginRoutes = new Map();
  const pluginCtx = {
    connection: { isTrustedRequest: () => true },
    webServer: {
      register(spec) {
        pluginRoutes.set(spec.path, spec);
        return () => {};
      },
    },
    effect(fn) {
      return fn();
    },
    get() {
      return undefined;
    },
  };
  plugin.apply(pluginCtx);
  check("DSH Host plugin registers only the daemon lifecycle route", () => {
    if (!pluginRoutes.has("/workspace-region/daemon")) throw new Error("missing daemon shell route");
    for (const retired of [
      "/workspace-region/bundle",
      "/workspace-region/fs",
      "/workspace-region/git",
      "/workspace-region/vcs",
      "/workspace-region/raw",
      "/workspace-region/res",
      "/workspace-region/clientlog",
    ]) {
      if (pluginRoutes.has(retired)) throw new Error(`retired Host route still registered: ${retired}`);
    }
    if (pluginRoutes.size !== 1) throw new Error(`unexpected Host routes: ${[...pluginRoutes.keys()].join(", ")}`);
  });
}
check("shared route modules mount all daemon-reused routes", () => {
  for (const route of [
    "/workspace-region/git",
    "/workspace-region/vcs",
    "/workspace-region/res",
    "/workspace-region/clientlog",
  ]) {
    if (!routes.has(route)) throw new Error(`missing route ${route}`);
  }
});

// Host 0.3.0 centralizes the connection fence in the webserver (admit +
// isTrustedRequest). The per-route fence re-checks the trust face:
// trusted -> handler runs, untrusted -> 403 before the handler body.
{
  const call030 = (handler, body) =>
    new Promise((resolve, reject) => {
      const req = {
        method: "POST",
        url: "/workspace-region/clientlog",
        headers: {},
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(body));
        },
      };
      const res = {
        statusCode: 0,
        chunks: [],
        on() {
          return this;
        },
        writeHead(code) {
          this.statusCode = code;
        },
        write() {
          return true;
        },
        end() {
          resolve(this.statusCode);
        },
        destroy() {},
      };
      Promise.resolve(handler(req, res)).catch(reject);
    });
  const routesT = new Map();
  const routesF = new Map();
  const trusted = { connection: { isTrustedRequest: () => true }, webServer: { register: (spec) => routesT.set(spec.path, spec.handler) }, effect: (fn) => fn(), sessions: ctx.sessions, get: ctx.get };
  const untrusted = { connection: { isTrustedRequest: () => false }, webServer: { register: (spec) => routesF.set(spec.path, spec.handler) }, effect: (fn) => fn(), sessions: ctx.sessions, get: ctx.get };
  mountSharedRoutes(trusted, routesT);
  mountSharedRoutes(untrusted, routesF);
  const payload = { scope: "smoke", message: "fence probe" };
  const allowCode = await call030(routesT.get("/workspace-region/clientlog"), payload);
  const denyCode = await call030(routesF.get("/workspace-region/clientlog"), payload);
  check("0.3.0 connection fence passes trusted requests (isTrustedRequest face)", () => {
    if (allowCode !== 200) throw new Error(`expected 200, got ${allowCode}`);
  });
  check("0.3.0 connection fence rejects untrusted requests with 403", () => {
    if (denyCode !== 403) throw new Error(`expected 403, got ${denyCode}`);
  });
}

function call(routePath, method, url, body) {
  return new Promise((resolve, reject) => {
    const handler = routes.get(routePath);
    if (typeof handler !== "function") {
      reject(new Error(`missing route ${routePath}`));
      return;
    }
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    // The real DSH adapter's request is async-iterable for the body but has no
    // EventEmitter methods; the response is a ServerResponse. Model exactly
    // that so a `req.on` regression fails here instead of in the app.
    const req = {
      method,
      url,
      headers: {},
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
    };
    const res = {
      statusCode: 0,
      headers: {},
      writableEnded: false,
      destroyed: false,
      chunks: [],
      on() {
        return this;
      },
      writeHead(code, headers) {
        this.statusCode = code;
        this.headers = headers || {};
      },
      write(data) {
        this.chunks.push(String(data));
        return true;
      },
      end(data) {
        if (data !== undefined) this.chunks.push(String(data));
        this.writableEnded = true;
        resolve({ code: this.statusCode, text: this.chunks.join("") });
      },
      destroy() {
        this.destroyed = true;
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const tempDirs = [];
function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/* ------------------------------------------------------------------ *
 * Git status / diff / non-repo fallback                               *
 * ------------------------------------------------------------------ */

const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
const repo = tempDir("wsr-git-");
if (hasGit) {
  execFileSync("git", ["init", "-q", repo], { windowsHide: true });
  execFileSync("git", ["-C", repo, "config", "user.email", "test"], { windowsHide: true });
  execFileSync("git", ["-C", repo, "config", "user.name", "test"], { windowsHide: true });
  writeFileSync(path.join(repo, "a.txt"), "alpha needle\n");
  execFileSync("git", ["-C", repo, "add", "a.txt"], { windowsHide: true });
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "one"], { windowsHide: true });
  writeFileSync(path.join(repo, "a.txt"), "alpha needle changed\nneedle again\n");
}

const plain = tempDir("wsr-plain-");
writeFileSync(path.join(plain, "note.txt"), "plain needle\n");

if (hasGit) {
  await (async () => {
    workspaceRoot = repo;
    const response = await call("/workspace-region/git", "POST", "/workspace-region/git/status", { sessionId: "s1" });
    check("git status reports the modified file", () => {
      const payload = JSON.parse(response.text);
      if (payload.vcs !== "git" || payload.isRepo !== true) throw new Error(response.text);
      if (!payload.entries.some((entry) => entry.path === "a.txt" && entry.xy.includes("M"))) {
        throw new Error(`modified file missing: ${response.text}`);
      }
    });
    const diff = await call("/workspace-region/git", "POST", "/workspace-region/git/diff", {
      sessionId: "s1",
      path: "a.txt",
      vcs: "git",
    });
    check("git diff returns the working-tree patch", () => {
      const payload = JSON.parse(diff.text);
      if (payload.vcs !== "git" || !payload.unstaged.includes("needle again")) throw new Error(diff.text);
    });
    const historyRepo = tempDir("wsr-git-history-");
    execFileSync("git", ["init", "-q", historyRepo], { windowsHide: true });
    execFileSync("git", ["-C", historyRepo, "config", "user.email", "test"], { windowsHide: true });
    execFileSync("git", ["-C", historyRepo, "config", "user.name", "test"], { windowsHide: true });
    for (let index = 1; index <= 7; index += 1) {
      execFileSync("git", ["-C", historyRepo, "commit", "--allow-empty", "-q", "-m", `c${index}`], { windowsHide: true });
    }
    workspaceRoot = historyRepo;
    const logPage = async (offset) =>
      JSON.parse(
        (
          await call("/workspace-region/git", "POST", "/workspace-region/git/log", {
            sessionId: "s1",
            limit: 3,
            offset,
          })
        ).text,
      );
    const log1 = await logPage(0);
    const log2 = await logPage(3);
    const log3 = await logPage(6);
    check("git log pages with offset/limit until all commits are loaded", () => {
      if (log1.entries.length !== 3 || log1.hasMore !== true || log1.nextOffset !== 3) {
        throw new Error(JSON.stringify(log1));
      }
      if (log2.entries.length !== 3 || log2.hasMore !== true || log2.nextOffset !== 6) {
        throw new Error(JSON.stringify(log2));
      }
      if (log3.entries.length !== 1 || log3.hasMore !== false) throw new Error(JSON.stringify(log3));
      const subjects = [...log1.entries, ...log2.entries, ...log3.entries].map((entry) => entry.subject);
      if (subjects.join(",") !== "c7,c6,c5,c4,c3,c2,c1") throw new Error(JSON.stringify(subjects));
    });
    const graph1 = JSON.parse(
      (
        await call("/workspace-region/git", "POST", "/workspace-region/git/graph", {
          sessionId: "s1",
          limit: 4,
          offset: 0,
        })
      ).text,
    );
    const graph2 = JSON.parse(
      (
        await call("/workspace-region/git", "POST", "/workspace-region/git/graph", {
          sessionId: "s1",
          limit: 4,
          offset: 4,
        })
      ).text,
    );
    check("git graph reports total/hasMore and pages at offset", () => {
      if (graph1.total !== 7 || graph1.hasMore !== true || graph1.nextOffset !== 4) {
        throw new Error(JSON.stringify(graph1));
      }
      if (graph2.total !== 7 || graph2.hasMore !== false) throw new Error(JSON.stringify(graph2));
      const combined = graph1.text + "\n" + graph2.text;
      for (let index = 1; index <= 7; index += 1) {
        if (!combined.includes(`c${index}`)) throw new Error(`graph pages lost c${index}`);
      }
    });
    workspaceRoot = repo;
  })();
} else {
  console.log("SKIP  git status/diff (git is not installed)");
}

workspaceRoot = plain;
const nonRepo = await call("/workspace-region/git", "POST", "/workspace-region/git/status", { sessionId: "s1" });
check("non-repository workspace falls back to vcs:none", () => {
  const payload = JSON.parse(nonRepo.text);
  if (payload.vcs !== "none" || payload.entries.length !== 0) throw new Error(nonRepo.text);
});

/* ------------------------------------------------------------------ *
 * Tortoise launcher (availability + validation; never spawns a GUI)  *
 * ------------------------------------------------------------------ */

workspaceRoot = plain;
const toolsResponse = await call("/workspace-region/vcs", "GET", "/workspace-region/vcs/tools");
check("vcs/tools reports Tortoise availability and command allowlists", () => {
  const payload = JSON.parse(toolsResponse.text);
  if (payload.ok !== true) throw new Error(toolsResponse.text);
  for (const tool of ["svn", "git"]) {
    const entry = payload[tool];
    if (!entry || typeof entry.available !== "boolean" || !Array.isArray(entry.commands)) {
      throw new Error(toolsResponse.text);
    }
    if (!entry.commands.includes("commit")) throw new Error(`${tool} allowlist lost commit: ${toolsResponse.text}`);
  }
});
const toolPayload = JSON.parse(toolsResponse.text);
const availableTool =
  toolPayload.git && toolPayload.git.available === true
    ? "git"
    : toolPayload.svn && toolPayload.svn.available === true
      ? "svn"
      : null;

const badTool = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/launch", {
  sessionId: "s1",
  tool: "hg",
  command: "commit",
  path: "note.txt",
});
check("vcs/launch rejects an unknown tool", () => {
  if (badTool.code !== 400) throw new Error(badTool.text);
});

const badCommand = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/launch", {
  sessionId: "s1",
  tool: availableTool === null ? "git" : availableTool,
  command: "rm -rf",
  path: "note.txt",
});
check("vcs/launch rejects a command outside the allowlist", () => {
  if (badCommand.code !== 400) throw new Error(badCommand.text);
});

if (availableTool === null) {
  console.log("SKIP  vcs/launch path checks (no Tortoise client installed)");
} else {
  const escape = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/launch", {
    sessionId: "s1",
    tool: availableTool,
    command: "commit",
    path: "../escape.txt",
  });
  check("vcs/launch refuses a path outside the workspace", () => {
    if (escape.code !== 403) throw new Error(escape.text);
  });

  const missing = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/launch", {
    sessionId: "s1",
    tool: availableTool,
    command: "commit",
    path: "missing.txt",
  });
  check("vcs/launch refuses a missing target before spawning", () => {
    if (missing.code !== 404) throw new Error(missing.text);
  });
}

/* ------------------------------------------------------------------ *
 * VCS repo probe (nearest repository)                                 *
 * ------------------------------------------------------------------ */

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

const markerOuter = tempDir("wsr-marker-");
const markerNested = path.join(markerOuter, "sub");
mkdirSync(path.join(markerNested, ".svn"), { recursive: true });
// A real SVN 1.7+ working copy carries a non-empty `.svn/wc.db`; an empty
// `.svn` folder is a placeholder Tortoise itself ignores.
writeFileSync(path.join(markerNested, ".svn", "wc.db"), "SQLite format 3\u0000\n");
writeFileSync(path.join(markerNested, "a.txt"), "nested svn marker\n");
writeFileSync(path.join(markerOuter, "plain.txt"), "plain\n");
workspaceRoot = markerOuter;
const markerProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
  sessionId: "s1",
  path: "sub/a.txt",
});
check("vcs/repo prefers a nested .svn working copy over the workspace root", () => {
  const payload = JSON.parse(markerProbe.text);
  if (payload.ok !== true || payload.vcs !== "svn") throw new Error(markerProbe.text);
  if (!samePath(payload.root, markerNested)) throw new Error(markerProbe.text);
});

const plainProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
  sessionId: "s1",
  path: "plain.txt",
});
check("vcs/repo reports no repository for a plain workspace", () => {
  const payload = JSON.parse(plainProbe.text);
  if (payload.ok !== true || payload.vcs !== "none") throw new Error(plainProbe.text);
});

if (hasGit) {
  const nestedOuter = tempDir("wsr-nested-git-");
  const nestedRepo = path.join(nestedOuter, "sub");
  mkdirSync(nestedRepo, { recursive: true });
  execFileSync("git", ["init", "-q", nestedRepo], { windowsHide: true });
  writeFileSync(path.join(nestedRepo, "a.txt"), "nested git\n");
  workspaceRoot = nestedOuter;
  const nestedProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
    sessionId: "s1",
    path: "sub/a.txt",
  });
  check("vcs/repo finds a nested git repo under a non-repo workspace", () => {
    const payload = JSON.parse(nestedProbe.text);
    if (payload.ok !== true || payload.vcs !== "git") throw new Error(nestedProbe.text);
    if (!samePath(payload.root, nestedRepo)) throw new Error(nestedProbe.text);
  });

  const outerGit = tempDir("wsr-outer-git-");
  execFileSync("git", ["init", "-q", outerGit], { windowsHide: true });
  const svnNested = path.join(outerGit, "sub");
  mkdirSync(path.join(svnNested, ".svn"), { recursive: true });
  writeFileSync(path.join(svnNested, "a.txt"), "nested svn in git\n");
  workspaceRoot = outerGit;
  const emptyMarker = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
    sessionId: "s1",
    path: "sub/a.txt",
  });
  check("vcs/repo ignores an empty .svn placeholder and falls back to the outer git repo", () => {
    const payload = JSON.parse(emptyMarker.text);
    if (payload.ok !== true || payload.vcs !== "git") throw new Error(emptyMarker.text);
    if (!samePath(payload.root, outerGit)) throw new Error(emptyMarker.text);
  });

  writeFileSync(path.join(svnNested, ".svn", "wc.db"), "SQLite format 3\u0000\n");
  const preference = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
    sessionId: "s1",
    path: "sub/a.txt",
  });
  check("vcs/repo prefers a real nested SVN working copy over an outer git repo", () => {
    const payload = JSON.parse(preference.text);
    if (payload.ok !== true || payload.vcs !== "svn") throw new Error(preference.text);
    if (!samePath(payload.root, svnNested)) throw new Error(preference.text);
  });
} else {
  console.log("SKIP  nested git repo probe (git is not installed)");
}

workspaceRoot = markerOuter;
const missingProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
  sessionId: "s1",
  path: "missing.txt",
});
check("vcs/repo refuses a missing target", () => {
  if (missingProbe.code !== 404) throw new Error(missingProbe.text);
});
const escapeProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
  sessionId: "s1",
  path: "../escape.txt",
});
check("vcs/repo refuses a path outside the workspace", () => {
  if (escapeProbe.code !== 403) throw new Error(escapeProbe.text);
});

/* ------------------------------------------------------------------ *
 * External-path tabs: open mints a token; fs/save writes through it   *
 * ------------------------------------------------------------------ */

{
  const externalDir = tempDir("wsr-external-");
  const externalFile = path.join(externalDir, "outside.txt");
  writeFileSync(externalFile, "before\r\n");
  // The external file deliberately lives OUTSIDE the workspace root.
  workspaceRoot = plain;
  const opened = await call("/workspace-region/res", "POST", "/workspace-region/res/open", {
    sessionId: "s1",
    path: externalFile,
  });
  const openPayload = JSON.parse(opened.text);
  const saved = await call("/workspace-region/fs", "POST", "/workspace-region/fs/save", {
    token: openPayload.token,
    content: "saved via token\n",
    expectedMtimeMs: openPayload.mtimeMs,
  });
  check("external tab saves through its token and preserves CRLF", () => {
    const payload = JSON.parse(saved.text);
    if (payload.ok !== true || typeof payload.mtimeMs !== "number") throw new Error(saved.text);
    const after = readFileSync(externalFile, "utf8");
    if (after !== "saved via token\r\n") throw new Error(`external save lost CRLF: ${JSON.stringify(after)}`);
  });

  const unknownSave = await call("/workspace-region/fs", "POST", "/workspace-region/fs/save", {
    token: "no-such-token",
    content: "x",
  });
  check("fs/save rejects an unknown token with 404 unknown-token", () => {
    if (unknownSave.code !== 404) throw new Error(unknownSave.text);
    if (JSON.parse(unknownSave.text).error.code !== "unknown-token") throw new Error(unknownSave.text);
  });

  const probed = await call("/workspace-region/res", "POST", "/workspace-region/res/stat", {
    sessionId: "s1",
    path: externalFile,
  });
  check("res/stat reports the path without minting a token", () => {
    const payload = JSON.parse(probed.text);
    if (payload.ok !== true || typeof payload.absolutePath !== "string") throw new Error(probed.text);
    if ("token" in payload) throw new Error("stat still mints a token");
  });

  const unknownRaw = await call("/workspace-region/res", "GET", "/workspace-region/res/raw?token=no-such-token");
  check("res/raw reports an expired token with 404 unknown-token", () => {
    if (unknownRaw.code !== 404) throw new Error(unknownRaw.text);
    if (JSON.parse(unknownRaw.text).error.code !== "unknown-token") throw new Error(unknownRaw.text);
  });

  // Tortoise menus on a full-path external tab resolve through its token.
  const repoDir = tempDir("wsr-ext-repo-");
  mkdirSync(path.join(repoDir, ".svn"), { recursive: true });
  writeFileSync(path.join(repoDir, ".svn", "wc.db"), "SQLite format 3\u0000\n");
  const repoTarget = path.join(repoDir, "tracked.txt");
  writeFileSync(repoTarget, "tracked\n");
  const repoOpen = await call("/workspace-region/res", "POST", "/workspace-region/res/open", {
    sessionId: "s1",
    path: repoTarget,
  });
  const repoTargetToken = JSON.parse(repoOpen.text).token;
  const tokenProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
    sessionId: "s1",
    token: repoTargetToken,
  });
  check("vcs/repo resolves an external tab's repository through its token", () => {
    const payload = JSON.parse(tokenProbe.text);
    if (payload.ok !== true || payload.vcs !== "svn") throw new Error(tokenProbe.text);
    if (!samePath(payload.root, repoDir)) throw new Error(tokenProbe.text);
  });

  const plainTokenProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
    sessionId: "s1",
    token: openPayload.token,
  });
  check("vcs/repo reports vcs:none for a plain external file", () => {
    const payload = JSON.parse(plainTokenProbe.text);
    if (payload.ok !== true || payload.vcs !== "none") throw new Error(plainTokenProbe.text);
  });

  const unknownTokenProbe = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/repo", {
    sessionId: "s1",
    token: "no-such-token",
  });
  check("vcs/repo rejects an unknown token with 404 unknown-token", () => {
    if (unknownTokenProbe.code !== 404) throw new Error(unknownTokenProbe.text);
    if (JSON.parse(unknownTokenProbe.text).error.code !== "unknown-token") throw new Error(unknownTokenProbe.text);
  });

  if (availableTool !== null) {
    const unknownLaunch = await call("/workspace-region/vcs", "POST", "/workspace-region/vcs/launch", {
      sessionId: "s1",
      tool: availableTool,
      command: "commit",
      token: "no-such-token",
    });
    check("vcs/launch rejects an unknown token before spawning", () => {
      if (unknownLaunch.code !== 404) throw new Error(unknownLaunch.text);
      if (JSON.parse(unknownLaunch.text).error.code !== "unknown-token") throw new Error(unknownLaunch.text);
    });
  }
}

/* ------------------------------------------------------------------ *
 * Content search (vendored ripgrep)                                  *
 * ------------------------------------------------------------------ */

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
if (existsSync(rgPath)) {
  process.env.DSH_WORKSPACE_REGION_RG = rgPath;
  workspaceRoot = plain;
  const search = await call(
    "/workspace-region/res",
    "GET",
    "/workspace-region/res/content?sessionId=s1&q=needle&gitignore=1",
  );
  check("content search streams matches and finishes (no deadline)", () => {
    const frames = search.text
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
    const failure = frames.find((frame) => frame.type === "error");
    if (failure) throw new Error(JSON.stringify(failure));
    const done = frames.find((frame) => frame.type === "done");
    if (done === undefined) throw new Error(`no done frame: ${search.text}`);
    const matches = frames.filter((frame) => frame.type === "match");
    if (matches.length !== 1) throw new Error(`expected 1 match, got ${matches.length}`);
    if (!Array.isArray(matches[0].ranges) || matches[0].ranges.length !== 1) {
      throw new Error("the match lost its submatch ranges");
    }
  });

  // The 0.9 search contract is "run to completion": the old `--max-count=2000`
  // silently cut every file at 2000 hits. A 2500-line fixture must yield all
  // 2500 records, not a truncated batch.
  const bulkLines = 2500;
  writeFileSync(
    path.join(plain, "bulk.txt"),
    Array.from({ length: bulkLines }, (_, index) => `bulkneedle ${index}`).join("\n") + "\n",
  );
  const bulk = await call(
    "/workspace-region/res",
    "GET",
    "/workspace-region/res/content?sessionId=s1&q=bulkneedle&gitignore=1",
  );
  check("content search is not capped at 2000 hits per file", () => {
    const frames = bulk.text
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
    const failure = frames.find((frame) => frame.type === "error");
    if (failure) throw new Error(JSON.stringify(failure));
    if (!frames.some((frame) => frame.type === "done")) throw new Error(`no done frame: ${bulk.text}`);
    const matches = frames.filter((frame) => frame.type === "match");
    if (matches.length !== bulkLines) throw new Error(`expected ${bulkLines} matches, got ${matches.length}`);
  });

  // Long selections / filters use POST so the query never overflows a URL.
  const longQuery = "x".repeat(7000);
  writeFileSync(path.join(plain, "longquery.txt"), longQuery + "\n");
  const longContent = await call("/workspace-region/res", "POST", "/workspace-region/res/content", {
    sessionId: "s1",
    q: longQuery,
    gitignore: "1",
  });
  check("content search accepts a long POST query (no URL cap)", () => {
    const frames = longContent.text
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
    const failure = frames.find((frame) => frame.type === "error");
    if (failure) throw new Error(JSON.stringify(failure));
    if (!frames.some((frame) => frame.type === "done")) throw new Error(`no done frame: ${longContent.text.slice(0, 300)}`);
    const matches = frames.filter((frame) => frame.type === "match");
    if (matches.length !== 1 || matches[0].path !== "longquery.txt") {
      throw new Error(`expected longquery.txt hit, got ${JSON.stringify(matches.map((m) => m.path))}`);
    }
  });

  /* ---- streamed NAME search: batches, no 512 cap, empty directories ---- */

  const nameRoot = tempDir("wsr-name-");
  mkdirSync(path.join(nameRoot, "nested", "empty-dir"), { recursive: true });
  mkdirSync(path.join(nameRoot, "only-empty", "leaf"), { recursive: true });
  mkdirSync(path.join(nameRoot, "ignored"), { recursive: true });
  mkdirSync(path.join(nameRoot, ".hidden"), { recursive: true });
  writeFileSync(path.join(nameRoot, "nested", "data.txt"), "data\n");
  writeFileSync(path.join(nameRoot, "ignored", "ignored-hit.txt"), "x\n");
  writeFileSync(path.join(nameRoot, ".hidden", "hidden-hit.txt"), "x\n");
  writeFileSync(path.join(nameRoot, ".ignore"), "ignored/\n");
  const nameBulk = 600;
  for (let index = 0; index < nameBulk; index += 1) {
    writeFileSync(path.join(nameRoot, `hit-${String(index).padStart(3, "0")}.txt`), "x\n");
  }
  workspaceRoot = nameRoot;

  const nameFrames = (text) =>
    text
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
  const nameSearch = (query, options = {}) => {
    const params = new URLSearchParams({
      sessionId: "s1",
      q: query,
      gitignore: options.gitignore === false ? "0" : "1",
      hidden: options.hidden === true ? "1" : "0",
    });
    return call("/workspace-region/res", "GET", `/workspace-region/res/names?${params.toString()}`);
  };

  const hitSearch = await nameSearch("hit");
  check("name search streams every match in batches (no 512 cap)", () => {
    const frames = nameFrames(hitSearch.text);
    const failure = frames.find((frame) => frame.type === "error");
    if (failure) throw new Error(JSON.stringify(failure));
    const done = frames.find((frame) => frame.type === "done");
    if (done === undefined) throw new Error(`no done frame: ${hitSearch.text.slice(0, 300)}`);
    if (done.truncated !== false) throw new Error("the streamed name search reported truncation");
    const batches = frames.filter((frame) => frame.type === "batch");
    if (batches.length < 2) throw new Error(`expected multiple batches, got ${batches.length}`);
    const matches = batches.flatMap((frame) => frame.matches);
    if (matches.length !== nameBulk) throw new Error(`expected ${nameBulk} matches, got ${matches.length}`);
    if (done.total !== nameBulk) throw new Error(`done.total=${done.total}`);
  });

  const emptySearch = await nameSearch("empty-dir");
  check("name search returns an empty directory", () => {
    const frames = nameFrames(emptySearch.text);
    const matches = frames.flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    const dir = matches.find((match) => match.path === "nested/empty-dir");
    if (dir === undefined) throw new Error(`empty directory missing: ${JSON.stringify(matches)}`);
    if (dir.type !== "directory") throw new Error(`empty directory typed ${dir.type}`);
  });

  const leafSearch = await nameSearch("leaf");
  check("name search returns a directory whose subtree has no files", () => {
    const frames = nameFrames(leafSearch.text);
    const matches = frames.flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    if (!matches.some((match) => match.path === "only-empty/leaf" && match.type === "directory")) {
      throw new Error(`leaf directory missing: ${JSON.stringify(matches)}`);
    }
  });

  const longName = await call("/workspace-region/res", "POST", "/workspace-region/res/names", {
    sessionId: "s1",
    q: "n".repeat(2500),
    gitignore: "1",
  });
  check("name search accepts a long POST query above the old 2048 cap", () => {
    const frames = nameFrames(longName.text);
    const failure = frames.find((frame) => frame.type === "error");
    if (failure) throw new Error(JSON.stringify(failure));
    const done = frames.find((frame) => frame.type === "done");
    if (done === undefined || done.total !== 0) throw new Error(`unexpected result: ${longName.text.slice(0, 300)}`);
  });

  const ignoredOn = await nameSearch("ignored-hit");
  const ignoredOff = await nameSearch("ignored-hit", { gitignore: false });
  check("name search honours the gitignore switch", () => {
    const allowed = nameFrames(ignoredOn.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    const denied = nameFrames(ignoredOff.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    if (allowed.some((match) => match.path === "ignored/ignored-hit.txt")) {
      throw new Error("an ignored file leaked into the gitignore=1 result");
    }
    if (!denied.some((match) => match.path === "ignored/ignored-hit.txt")) {
      throw new Error("the ignored file is still missing with gitignore=0");
    }
  });

  const hiddenOff = await nameSearch("hidden-hit");
  const hiddenOn = await nameSearch("hidden-hit", { hidden: true });
  check("name search honours the hidden switch", () => {
    const off = nameFrames(hiddenOff.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    const on = nameFrames(hiddenOn.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    if (off.some((match) => match.path === ".hidden/hidden-hit.txt")) {
      throw new Error("a hidden file leaked into the hidden=0 result");
    }
    if (!on.some((match) => match.path === ".hidden/hidden-hit.txt")) {
      throw new Error("the hidden file is still missing with hidden=1");
    }
  });

  // Name search case / regex toggles (feedback #3).
  writeFileSync(path.join(nameRoot, "CaseTarget.txt"), "x\n");
  writeFileSync(path.join(nameRoot, "casetarget.txt"), "x\n");
  const nameCaseOn = await call(
    "/workspace-region/res",
    "GET",
    "/workspace-region/res/names?sessionId=s1&q=CaseTarget&case=1&gitignore=1&hidden=0",
  );
  check("name search honours case=1", () => {
    const matches = nameFrames(nameCaseOn.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    if (!matches.some((m) => m.path === "CaseTarget.txt") || matches.some((m) => m.path === "casetarget.txt")) {
      throw new Error(`case=1 returned wrong set: ${JSON.stringify(matches)}`);
    }
  });
  const nameRegex = await call(
    "/workspace-region/res",
    "GET",
    "/workspace-region/res/names?sessionId=s1&q=%5Ehit-00%5B01%5D%5C.txt%24&regex=1&gitignore=1&hidden=0",
  );
  check("name search honours regex=1", () => {
    const matches = nameFrames(nameRegex.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
    const paths = matches.map((m) => m.path).sort();
    if (paths.length !== 2 || paths[0] !== "hit-000.txt" || paths[1] !== "hit-001.txt") {
      throw new Error(`regex=1 mismatch: ${JSON.stringify(paths)}`);
    }
  });
  const nameBadRegex = await call(
    "/workspace-region/res",
    "GET",
    "/workspace-region/res/names?sessionId=s1&q=%5Bunclosed&regex=1&gitignore=1&hidden=0",
  );
  check("name search reports invalid regex via error frame", () => {
    const frames = nameFrames(nameBadRegex.text);
    if (!frames.some((f) => f.type === "error" && f.code === "bad-regex")) {
      throw new Error(`missing bad-regex frame: ${nameBadRegex.text}`);
    }
  });
  const nameForwardPath = await nameSearch("nested/data.txt");
  const nameBackslash = await nameSearch("nested\\data.txt");
  check("name search accepts a full relative path query with / or \\ separators", () => {
    for (const [label, result] of [["forward slash", nameForwardPath], ["backslash", nameBackslash]]) {
      const matches = nameFrames(result.text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
      if (!matches.some((match) => match.path === "nested/data.txt" && match.type === "file")) {
        throw new Error(`${label} path query missed nested/data.txt: ${JSON.stringify(matches)}`);
      }
    }
  });

  // Name search honours the same include / exclude globs as content search.
  mkdirSync(path.join(nameRoot, "vendor", "pkg", "deep"), { recursive: true });
  writeFileSync(path.join(nameRoot, "vendor", "pkg", "deep", "filter-hit.txt"), "x\n");
  writeFileSync(path.join(nameRoot, "nested", "filter-hit.txt"), "x\n");
  const nameFiltered = await call(
    "/workspace-region/res",
    "GET",
    `/workspace-region/res/names?${new URLSearchParams({
      sessionId: "s1",
      q: "filter-hit",
      hidden: "0",
      gitignore: "1",
      exclude: "**/pkg/**",
    }).toString()}`,
  );
  check("name search excludes files and directories via exclude globs", () => {
    const matches = nameFrames(nameFiltered.text).flatMap((f) => (f.type === "batch" ? f.matches : []));
    const paths = matches.map((m) => m.path).sort();
    if (!paths.includes("nested/filter-hit.txt")) throw new Error(`expected nested hit, got ${JSON.stringify(paths)}`);
    if (paths.some((p) => p.startsWith("vendor/"))) throw new Error(`excluded directory leaked: ${JSON.stringify(paths)}`);
  });
  // The directory result for `deep` lives entirely under the excluded tree.
  const nameExcludedDir = await call(
    "/workspace-region/res",
    "GET",
    `/workspace-region/res/names?${new URLSearchParams({
      sessionId: "s1",
      q: "deep",
      hidden: "0",
      gitignore: "1",
      exclude: "**/pkg/**",
    }).toString()}`,
  );
  check("name search hides directory hits under an excluded subtree", () => {
    const matches = nameFrames(nameExcludedDir.text).flatMap((f) => (f.type === "batch" ? f.matches : []));
    if (matches.some((m) => m.path === "vendor/pkg/deep")) {
      throw new Error(`excluded directory returned: ${JSON.stringify(matches)}`);
    }
  });
  const nameIncluded = await call(
    "/workspace-region/res",
    "GET",
    `/workspace-region/res/names?${new URLSearchParams({
      sessionId: "s1",
      q: "filter-hit",
      hidden: "0",
      gitignore: "1",
      include: "**/pkg/**",
    }).toString()}`,
  );
  check("name search restricts files via include globs", () => {
    const matches = nameFrames(nameIncluded.text).flatMap((f) => (f.type === "batch" ? f.matches : []));
    const paths = matches.map((m) => m.path).sort();
    if (paths.length !== 1 || paths[0] !== "vendor/pkg/deep/filter-hit.txt") {
      throw new Error(`include glob mismatch: ${JSON.stringify(paths)}`);
    }
  });

  /* ---- hidden defaults exposed as uniform switches --------------------- */

  // Fixture: a VCS dir, node_modules, a binary file and a dot-ignore file.
  const flagsRoot = tempDir("wsr-flags-");
  mkdirSync(path.join(flagsRoot, ".git"), { recursive: true });
  mkdirSync(path.join(flagsRoot, "node_modules", "dep"), { recursive: true });
  writeFileSync(path.join(flagsRoot, ".git", "flagneedle-vcs"), "flagneedle vcs\n");
  writeFileSync(path.join(flagsRoot, "node_modules", "dep", "flagneedle-dep.js"), "flagneedle dep\n");
  writeFileSync(path.join(flagsRoot, "visible-flagneedle.txt"), "flagneedle visible\n");
  writeFileSync(path.join(flagsRoot, "blob.bin"), Buffer.from([0, 1, 2, 0, 102, 108, 97, 103, 110, 101, 101, 100, 108, 101, 0]));
  writeFileSync(path.join(flagsRoot, ".ignore"), "ignored-dir/\n");
  mkdirSync(path.join(flagsRoot, "ignored-dir"), { recursive: true });
  writeFileSync(path.join(flagsRoot, "ignored-dir", "flagneedle-ignored.txt"), "flagneedle ignored\n");
  workspaceRoot = flagsRoot;

  const flagFrames = (text) =>
    text.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const contentFlags = (extra = {}) => {
    const params = new URLSearchParams({ sessionId: "s1", q: "flagneedle", gitignore: "1", ...extra });
    return call("/workspace-region/res", "GET", `/workspace-region/res/content?${params.toString()}`);
  };
  const pathsOf = (text) => flagFrames(text).filter((f) => f.type === "match").map((m) => m.path).sort();

  const defaultContent = await contentFlags();
  check("content search defaults mirror the old hidden filters", () => {
    const paths = pathsOf(defaultContent.text);
    if (!paths.includes("visible-flagneedle.txt")) throw new Error(`visible file missing: ${JSON.stringify(paths)}`);
    if (paths.some((p) => p.startsWith(".git/"))) throw new Error("VCS dir leaked by default");
    if (paths.some((p) => p.startsWith("node_modules/"))) throw new Error("node_modules leaked by default");
    if (paths.includes("blob.bin")) throw new Error("binary file leaked by default");
    if (paths.some((p) => p.startsWith("ignored-dir/"))) throw new Error("dot-ignored file leaked by default");
  });

  // `.git` is both a VCS dir and a hidden dir: both switches must be off for
  // it to appear — the filters are independent, not nested.
  const relaxedContent = await contentFlags({
    hidden: "1",
    excludeVcs: "0",
    excludeNodeModules: "0",
    excludeBinary: "0",
    dotIgnore: "0",
  });
  check("content search honours all four file-filter switches when turned off", () => {
    const paths = pathsOf(relaxedContent.text);
    for (const expected of [".git/flagneedle-vcs", "node_modules/dep/flagneedle-dep.js", "blob.bin", "ignored-dir/flagneedle-ignored.txt"]) {
      if (!paths.includes(expected)) throw new Error(`missing ${expected} with its filter off: ${JSON.stringify(paths)}`);
    }
  });

  // Name search: VCS + node_modules file names, and a symlink to a directory.
  mkdirSync(path.join(flagsRoot, "real-dir"), { recursive: true });
  writeFileSync(path.join(flagsRoot, "real-dir", "linkneedle.txt"), "x\n");
  try { symlinkSync(path.join(flagsRoot, "real-dir"), path.join(flagsRoot, "link-dir")); } catch { /* symlink may be unavailable */ }
  const nameFlags = (extra = {}) => {
    const params = new URLSearchParams({ sessionId: "s1", q: "needle", gitignore: "1", hidden: "0", ...extra });
    return call("/workspace-region/res", "GET", `/workspace-region/res/names?${params.toString()}`);
  };
  const namePaths = (text) => flagFrames(text).flatMap((f) => (f.type === "batch" ? f.matches : [])).map((m) => m.path);

  const nameDefault = await nameFlags({ q: "flagneedle" });
  check("name search defaults exclude VCS / node_modules / dot-ignored files", () => {
    const paths = namePaths(nameDefault.text);
    if (paths.some((p) => p.startsWith(".git/") || p.startsWith("node_modules/") || p.startsWith("ignored-dir/"))) {
      throw new Error(`a hidden default leaked into name search: ${JSON.stringify(paths)}`);
    }
  });
  const nameRelaxed = await nameFlags({
    q: "flagneedle",
    hidden: "1",
    excludeVcs: "0",
    excludeNodeModules: "0",
    dotIgnore: "0",
  });
  check("name search honours the VCS / node_modules / dot-ignore switches", () => {
    const paths = namePaths(nameRelaxed.text);
    for (const expected of [".git/flagneedle-vcs", "node_modules/dep/flagneedle-dep.js", "ignored-dir/flagneedle-ignored.txt"]) {
      if (!paths.includes(expected)) throw new Error(`missing ${expected} with its filter off: ${JSON.stringify(paths)}`);
    }
  });
  const symlinkOff = await nameFlags({ q: "linkneedle" });
  const symlinkOn = await nameFlags({ q: "linkneedle", followSymlinks: "1" });
  if (existsSync(path.join(flagsRoot, "link-dir"))) {
    check("name search follows symlinks only when the switch is on", () => {
      const off = namePaths(symlinkOff.text);
      const on = namePaths(symlinkOn.text);
      if (off.includes("link-dir/linkneedle.txt")) throw new Error("symlink followed by default");
      if (!on.includes("link-dir/linkneedle.txt")) throw new Error(`symlink not followed with the switch on: ${JSON.stringify(on)}`);
    });
  }

  /* ---- directory-scoped search (dir parameter) ---- */

  const scopeRoot = tempDir("wsr-scope-");
  mkdirSync(path.join(scopeRoot, "keep", "inner", "empty-nested"), { recursive: true });
  mkdirSync(path.join(scopeRoot, "outside"), { recursive: true });
  writeFileSync(path.join(scopeRoot, "keep", "inside.txt"), "scopedneedle inside\n");
  writeFileSync(path.join(scopeRoot, "keep", "inner", "deep.txt"), "scopedneedle deep\n");
  writeFileSync(path.join(scopeRoot, "outside", "outside.txt"), "scopedneedle outside\n");
  writeFileSync(path.join(scopeRoot, "root.txt"), "scopedneedle root\n");
  workspaceRoot = scopeRoot;
  const scopeFrames = (text) =>
    text.split("\n").filter(Boolean).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }).filter(Boolean);
  const contentPathsOf = (text) =>
    scopeFrames(text).filter((frame) => frame.type === "match").map((match) => match.path).sort();
  const nameMatchesOf = (text) =>
    scopeFrames(text).flatMap((frame) => (frame.type === "batch" ? frame.matches : []));
  const scopedContent = async (dir, query = "scopedneedle", extra = {}) => {
    const params = new URLSearchParams({ sessionId: "s1", q: query, gitignore: "1", hidden: "0", ...extra });
    if (dir !== undefined) params.set("dir", dir);
    return call("/workspace-region/res", "GET", `/workspace-region/res/content?${params.toString()}`);
  };
  const scopedNames = async (dir, query) => {
    const params = new URLSearchParams({ sessionId: "s1", q: query, gitignore: "1", hidden: "0", dir });
    return call("/workspace-region/res", "GET", `/workspace-region/res/names?${params.toString()}`);
  };

  const scopedContentRes = await scopedContent("keep");
  check("content search honours dir scope and keeps workspace-relative paths", () => {
    const paths = contentPathsOf(scopedContentRes.text);
    if (paths.length !== 2 || paths[0] !== "keep/inner/deep.txt" || paths[1] !== "keep/inside.txt") {
      throw new Error(`scoped content paths mismatch: ${JSON.stringify(paths)}`);
    }
  });
  const scopedContentPost = await call("/workspace-region/res", "POST", "/workspace-region/res/content", {
    sessionId: "s1",
    q: "scopedneedle",
    dir: "keep\\inner",
    gitignore: "1",
  });
  check("content search accepts dir scope over POST and normalizes backslashes", () => {
    const paths = contentPathsOf(scopedContentPost.text);
    if (paths.length !== 1 || paths[0] !== "keep/inner/deep.txt") {
      throw new Error(`POST scoped content mismatch: ${JSON.stringify(paths)}`);
    }
  });

  const scopedNameTxt = await scopedNames("keep", "txt");
  check("name search honours dir scope and excludes files outside the folder", () => {
    const matches = nameMatchesOf(scopedNameTxt.text);
    const paths = matches.map((m) => m.path).sort();
    if (paths.length !== 2 || paths[0] !== "keep/inner/deep.txt" || paths[1] !== "keep/inside.txt") {
      throw new Error(`scoped name paths mismatch: ${JSON.stringify(paths)}`);
    }
  });
  const scopedNameEmpty = await scopedNames("keep", "empty-nested");
  check("scoped name search still finds empty directories below the scope", () => {
    const matches = nameMatchesOf(scopedNameEmpty.text);
    const dir = matches.find((m) => m.path === "keep/inner/empty-nested" && m.type === "directory");
    if (dir === undefined) throw new Error(`scoped empty dir missing: ${JSON.stringify(matches)}`);
  });
  const scopedNameSelf = await scopedNames("keep", "keep");
  check("scoped name search does not return the scope folder itself", () => {
    const matches = nameMatchesOf(scopedNameSelf.text);
    if (matches.some((m) => m.path === "keep")) throw new Error(`scope folder leaked: ${JSON.stringify(matches)}`);
  });
  const scopedNamePath = await scopedNames("keep", "inner/deep.txt");
  const scopedNameFullPath = await scopedNames("keep", "keep/inner/deep.txt");
  check("scoped name search matches path queries relative to the scope or workspace", () => {
    for (const [label, result] of [["scope-relative", scopedNamePath], ["workspace-relative", scopedNameFullPath]]) {
      const matches = nameMatchesOf(result.text);
      if (!matches.some((m) => m.path === "keep/inner/deep.txt" && m.type === "file")) {
        throw new Error(`${label} path query missed deep.txt: ${JSON.stringify(matches)}`);
      }
    }
  });

  const scopeEscapeContent = await scopedContent("../outside");
  const scopeEscapeName = await call(
    "/workspace-region/res",
    "GET",
    `/workspace-region/res/names?${new URLSearchParams({ sessionId: "s1", q: "txt", dir: "../outside" }).toString()}`,
  );
  check("scoped search refuses directory escapes", () => {
    if (scopeEscapeContent.code !== 403 || scopeEscapeName.code !== 403) {
      throw new Error(`escape status mismatch: content=${scopeEscapeContent.code} name=${scopeEscapeName.code}`);
    }
  });
  const scopeMissingContent = await scopedContent("missing-dir");
  const scopeMissingName = await scopedNames("missing-dir", "txt");
  const scopeFileDir = await scopedContent("root.txt");
  check("scoped search reports missing or non-directory scopes", () => {
    if (scopeMissingContent.code !== 404 || scopeMissingName.code !== 404) {
      throw new Error(`missing dir status mismatch: content=${scopeMissingContent.code} name=${scopeMissingName.code}`);
    }
    if (scopeFileDir.code !== 400) throw new Error(`file scope expected 400, got ${scopeFileDir.code}`);
  });

  const scopeReplace = await call("/workspace-region/fs", "POST", "/workspace-region/fs/replace", {
    sessionId: "s1",
    q: "scopedneedle",
    replacement: "scopeddone",
    dir: "keep",
  });
  check("workspace replace honours dir scope and leaves other folders untouched", () => {
    const frames = scopeFrames(scopeReplace.text);
    const done = frames.find((frame) => frame.type === "done");
    if (!done || done.files !== 2 || done.count !== 2 || done.failed !== 0) {
      throw new Error(`scoped replace done mismatch: ${scopeReplace.text}`);
    }
    if (readFileSync(path.join(scopeRoot, "keep", "inside.txt"), "utf8") !== "scopeddone inside\n") {
      throw new Error("inside file was not replaced");
    }
    if (readFileSync(path.join(scopeRoot, "keep", "inner", "deep.txt"), "utf8") !== "scopeddone deep\n") {
      throw new Error("deep file was not replaced");
    }
    if (!readFileSync(path.join(scopeRoot, "outside", "outside.txt"), "utf8").includes("scopedneedle")) {
      throw new Error("file outside the scope was modified");
    }
    if (!readFileSync(path.join(scopeRoot, "root.txt"), "utf8").includes("scopedneedle")) {
      throw new Error("root file was modified");
    }
  });

  // Workspace content replace (feedback #5): atomic write, CRLF preservation,
  // regex capture groups, skipPaths for dirty tabs, and bad-regex rejection.
  const replaceRoot = tempDir("wsr-replace-");
  writeFileSync(path.join(replaceRoot, "a.txt"), "Foo one\r\nfoo two\r\n");
  writeFileSync(path.join(replaceRoot, "dirty.txt"), "foo keep-me\n");
  writeFileSync(path.join(replaceRoot, "rx.txt"), "item-12 item-34\n");
  workspaceRoot = replaceRoot;

  const repLit = await call("/workspace-region/fs", "POST", "/workspace-region/fs/replace", {
    sessionId: "s1",
    q: "foo",
    replacement: "bar",
    caseSensitive: false,
    regex: false,
    skipPaths: ["dirty.txt"],
  });
  check("workspace replace rewrites files atomically, preserves CRLF, and skips dirty paths", () => {
    const frames = nameFrames(repLit.text);
    const done = frames.find((f) => f.type === "done");
    if (!done || done.files !== 1 || done.count !== 2 || done.skipped !== 1) {
      throw new Error(`unexpected done frame: ${repLit.text}`);
    }
    const aAfter = readFileSync(path.join(replaceRoot, "a.txt"), "utf8");
    if (aAfter !== "bar one\r\nbar two\r\n") throw new Error(`CRLF/content mismatch: ${JSON.stringify(aAfter)}`);
    const dirtyAfter = readFileSync(path.join(replaceRoot, "dirty.txt"), "utf8");
    if (dirtyAfter !== "foo keep-me\n") throw new Error("dirty path was overwritten");
  });

  const dirtyProbeRoot = tempDir("wsr-replace-skip-");
  writeFileSync(path.join(dirtyProbeRoot, "dirty2.txt"), "foo skip-me\n");
  workspaceRoot = dirtyProbeRoot;
  const dirtySkipProbe = await call("/workspace-region/fs", "POST", "/workspace-region/fs/replace", {
    sessionId: "s1",
    q: "foo",
    replacement: "bar",
    skipPaths: ["dirty2.txt"],
  });
  check("workspace replace reports skip path/reason details and reason tallies", () => {
    const frames = nameFrames(dirtySkipProbe.text);
    const skip = frames.find((frame) => frame.type === "skip");
    if (!skip || skip.path !== "dirty2.txt" || skip.reason !== "dirty") {
      throw new Error(`skip frame missing detail: ${dirtySkipProbe.text}`);
    }
    const done = frames.find((frame) => frame.type === "done");
    if (!done || !done.skippedReasons || done.skippedReasons.dirty !== 1) {
      throw new Error(`done.skippedReasons missing: ${dirtySkipProbe.text}`);
    }
  });
  workspaceRoot = replaceRoot;

  const repRx = await call("/workspace-region/fs", "POST", "/workspace-region/fs/replace", {
    sessionId: "s1",
    q: "item-(\\d+)",
    replacement: "id:$1",
    caseSensitive: true,
    regex: true,
  });
  check("workspace replace expands regex capture groups", () => {
    const frames = nameFrames(repRx.text);
    const done = frames.find((f) => f.type === "done");
    if (!done || done.files !== 1 || done.count !== 2) throw new Error(`regex replace done mismatch: ${repRx.text}`);
    const rxAfter = readFileSync(path.join(replaceRoot, "rx.txt"), "utf8");
    if (rxAfter !== "id:12 id:34\n") throw new Error(`regex replace output mismatch: ${JSON.stringify(rxAfter)}`);
  });

  const repBad = await call("/workspace-region/fs", "POST", "/workspace-region/fs/replace", {
    sessionId: "s1",
    q: "[unclosed",
    replacement: "x",
    regex: true,
  });
  check("workspace replace rejects invalid regex with 400", () => {
    if (repBad.code !== 400) throw new Error(`expected 400, got ${repBad.code}`);
  });

  // Files over the old 5 MiB skip cap must be rewritten, not skipped.
  const bigReplaceRoot = tempDir("wsr-replace-big-");
  const bigBody = "foo line\n".repeat(700000);
  writeFileSync(path.join(bigReplaceRoot, "big.txt"), bigBody);
  workspaceRoot = bigReplaceRoot;
  const repBig = await call("/workspace-region/fs", "POST", "/workspace-region/fs/replace", {
    sessionId: "s1",
    q: "foo",
    replacement: "bar",
    caseSensitive: false,
    regex: false,
  });
  check("workspace replace handles files above 5 MiB (no size skip)", () => {
    const frames = nameFrames(repBig.text);
    const done = frames.find((frame) => frame.type === "done");
    if (!done || done.files !== 1 || done.count !== 700000 || done.skipped !== 0) {
      throw new Error(`unexpected done frame: ${repBig.text}`);
    }
    const after = readFileSync(path.join(bigReplaceRoot, "big.txt"), "utf8");
    if (!after.startsWith("bar line\n") || after.includes("foo line")) {
      throw new Error("large file was not fully replaced");
    }
  });
  workspaceRoot = replaceRoot;
} else {
  console.log(`SKIP  content search (vendored ripgrep missing: ${rgPath})`);
}

/* ------------------------------------------------------------------ *
 * Chunked save (large files without exceeding the JSON body cap)       *
 * ------------------------------------------------------------------ */

{
  const chunkRoot = tempDir("wsr-chunk-save-");
  workspaceRoot = chunkRoot;
  const target = "big.txt";
  writeFileSync(path.join(chunkRoot, target), "old\r\n");
  const before = JSON.parse(
    (
      await call("/workspace-region/fs", "POST", "/workspace-region/fs/stat", {
        sessionId: "s1",
        path: target,
      })
    ).text,
  );
  const content = ("line " + "x".repeat(50) + "\n").repeat(25000);
  const beginResponse = JSON.parse(
    (
      await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveBegin", {
        sessionId: "s1",
        path: target,
        expectedMtimeMs: before.mtimeMs,
      })
    ).text,
  );
  check("chunked save begins a save session", () => {
    if (!beginResponse.ok || typeof beginResponse.saveId !== "string") {
      throw new Error(JSON.stringify(beginResponse));
    }
  });
  const chunkChars = 400000;
  let chunkIndex = 0;
  for (let offset = 0; offset < content.length; offset += chunkChars) {
    const chunkResponse = JSON.parse(
      (
        await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveChunk", {
          saveId: beginResponse.saveId,
          index: chunkIndex,
          content: content.slice(offset, offset + chunkChars),
        })
      ).text,
    );
    if (!chunkResponse.ok) throw new Error(JSON.stringify(chunkResponse));
    chunkIndex += 1;
  }
  const commitResponse = JSON.parse(
    (
      await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveCommit", {
        saveId: beginResponse.saveId,
      })
    ).text,
  );
  check("chunked save commits atomically and preserves CRLF", () => {
    if (!commitResponse.ok || commitResponse.path !== target || typeof commitResponse.mtimeMs !== "number") {
      throw new Error(JSON.stringify(commitResponse));
    }
    const after = readFileSync(path.join(chunkRoot, target), "utf8");
    if (after !== content.replace(/\n/g, "\r\n")) throw new Error("chunked save content/CRLF mismatch");
  });
  const stale = await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveBegin", {
    sessionId: "s1",
    path: target,
    expectedMtimeMs: before.mtimeMs,
  });
  check("chunked save begin rejects a stale mtime with fs-conflict", () => {
    if (stale.code !== 409 || JSON.parse(stale.text).error.code !== "fs-conflict") {
      throw new Error(stale.text);
    }
  });
  const afterStat = JSON.parse(
    (
      await call("/workspace-region/fs", "POST", "/workspace-region/fs/stat", {
        sessionId: "s1",
        path: target,
      })
    ).text,
  );
  const abortBegin = JSON.parse(
    (
      await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveBegin", {
        sessionId: "s1",
        path: target,
        expectedMtimeMs: afterStat.mtimeMs,
      })
    ).text,
  );
  await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveChunk", {
    saveId: abortBegin.saveId,
    index: 0,
    content: "partial\n",
  });
  const abortResponse = JSON.parse(
    (
      await call("/workspace-region/fs", "POST", "/workspace-region/fs/saveAbort", {
        saveId: abortBegin.saveId,
      })
    ).text,
  );
  check("chunked save abort leaves the target untouched and removes temp files", () => {
    if (!abortResponse.ok) throw new Error(JSON.stringify(abortResponse));
    if (readFileSync(path.join(chunkRoot, target), "utf8") !== content.replace(/\n/g, "\r\n")) {
      throw new Error("aborted save modified the target file");
    }
    const leftovers = readdirSync(chunkRoot).filter((name) => name.includes(".wsr-tmp-"));
    if (leftovers.length > 0) throw new Error(`temp files leaked: ${JSON.stringify(leftovers)}`);
  });
  const huge = "z".repeat(9 * 1024 * 1024);
  const rejected = await call("/workspace-region/fs", "POST", "/workspace-region/fs/save", {
    sessionId: "s1",
    path: target,
    content: huge,
    expectedMtimeMs: afterStat.mtimeMs,
  });
  check("single JSON fs/save stays bounded by the 8 MiB body cap", () => {
    if (rejected.code !== 400 || !/too large/i.test(rejected.text)) throw new Error(rejected.text.slice(0, 200));
  });
}

/* ------------------------------------------------------------------ *
 * Legacy-cleanup probes: removed routes must stay gone                *
 * ------------------------------------------------------------------ */

check("removed routes (upload / archive / download) are no longer registered", () => {
  for (const route of ["/workspace-region/upload", "/workspace-region/archive", "/workspace-region/download"]) {
    if (routes.has(route)) throw new Error(`route still registered: ${route}`);
  }
});

{
  const rawNoToken = await call("/workspace-region/res", "GET", "/workspace-region/res/raw?sessionId=s1");
  check("res/raw without a token answers 400 (token is required)", () => {
    if (rawNoToken.code !== 400) throw new Error(`expected 400, got ${rawNoToken.code}`);
    const payload = JSON.parse(rawNoToken.text);
    if (payload.ok !== false || payload.error?.code !== "bad-request") throw new Error(rawNoToken.text);
  });
}

/* ------------------------------------------------------------------ *
 * Cleanup                                                             *
 * ------------------------------------------------------------------ */

for (const dir of tempDirs) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (_unavailable) {
    /* best effort */
  }
}

if (failed > 0) {
  console.log(`\nhost smoke: ${failed} failure(s)`);
  process.exit(1);
}
console.log("\nhost smoke: all checks passed");