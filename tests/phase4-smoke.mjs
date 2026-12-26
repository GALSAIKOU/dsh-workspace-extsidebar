/**
 * Phase 4 smoke (L2): terminal bridge, legacy persistence migration, host
 * route retirement and legacy UI demotion.
 *
 * Runs without DSH/Chromium:
 *  - package exports/ships the thin shell; the retired legacy 790 KB client.js
 *    and its render-smoke harness are gone from the repository;
 *  - the thin shell carries the postMessage terminal bridge + legacy context
 *    readers without heavy terminal/chunk code;
 *  - the standalone state module imports legacy DSH-origin prefs/tabs once
 *    (idempotently) and persists terminal tabs with the existing key domain;
 *  - terminal UI/bridge dictionaries exist in both zh/en and the tasks page
 *    keeps the honest no-data-source placeholder;
 *  - the daemon chunk allowlist still exposes the xterm runtime + AddonFit + CSS.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginDir = path.join(repoRoot, "packages", "dsh-workspace-extsidebar");

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name} :: ${error && error.stack ? error.stack : error}`);
  }
}

function makeStorage() {
  const values = new Map();
  return {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(String(key), String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
    clear() {
      values.clear();
    },
  };
}

function loadState(storage) {
  const source = readFileSync(path.join(pluginDir, "standalone", "state.js"), "utf8");
  const sandbox = {
    window: {},
    localStorage: storage,
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    isFinite,
  };
  vm.runInNewContext(source, sandbox, { filename: "state.js" });
  return sandbox.window.WsrState;
}

const pkg = JSON.parse(readFileSync(path.join(pluginDir, "package.json"), "utf8"));

check("package ships the thin shell (not the legacy 790 KB client) and keeps the standalone assets", () => {
  if (pkg.exports?.["./client"] !== "./shell-client.js") throw new Error("client export is not the thin shell");
  if (!pkg.files.includes("shell-client.js")) throw new Error("files whitelist missing shell-client.js");
  if (pkg.files.includes("client.js")) throw new Error("legacy client.js is still shipped in package files");
  if (!existsSync(path.join(pluginDir, "shell-client.js"))) throw new Error("shell-client.js missing");
  if (existsSync(path.join(pluginDir, "client.js"))) throw new Error("retired legacy client.js still exists");
  if (existsSync(path.join(pluginDir, "verify", "render-smoke.mjs"))) {
    throw new Error("retired verify/render-smoke.mjs still exists");
  }
  for (const required of [
    "daemon/*.js",
    "host/*.js",
    "host/routes/*.js",
    "standalone/*.js",
    "standalone/*.css",
    "standalone/*.html",
    "vendor/react/*.js",
  ]) {
    if (!pkg.files.includes(required)) throw new Error(`files whitelist missing ${required}`);
  }
});

check("thin shell carries terminal bridge + legacy context readers without heavy UI code", () => {
  const shell = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
  for (const marker of [
    "wsr:term-open",
    "wsr:term-release",
    "wsr:term-state",
    "wsr:term-ack",
    "wsr:term-write",
    "wsr:term-resize",
    "wsr:term-connect",
    "wsr:term-refresh",
    "wsr:term-close",
    "wsr:term-recover",
    "wsr:term-recovered",
    "wsr:persist-prefs",
    "wsr:persist-workspace",
    "writePrefsMerge",
    "webTerminals",
    "readLegacyObject",
    "prefs.v2",
    "legacy",
  ]) {
    if (!shell.includes(marker)) throw new Error(`shell missing terminal/legacy marker: ${marker}`);
  }
  for (const forbidden of ["function TerminalTabBody", "xterm.js", "addon-fit.js", "mermaid.min.js", "chunks/markdown"]) {
    if (shell.includes(forbidden)) throw new Error(`thin shell must not embed heavy terminal/UI code: ${forbidden}`);
  }
  if (shell.length > 200 * 1024) throw new Error(`thin shell exceeded 200 KB: ${shell.length}`);
});

check("standalone state imports legacy DSH-origin prefs/tabs once and persists terminal tabs", () => {
  const storage = makeStorage();
  const State = loadState(storage);
  const legacy = {
    prefs: {
      theme: "light",
      lang: "zh",
      wrapLines: false,
      autoSave: false,
      treeCompact: false,
      mdToc: true,
      treeSort: { key: "type", dirsFirst: false },
      searchPresets: [
        { name: " TS only ", include: "*.ts", mode: "content" },
        { name: "TS only", include: "*.js", mode: "name" },
      ],
      search: {
        mode: "content",
        include: "*.ts",
        exclude: "dist/**",
        caseSensitive: true,
        wholeWord: true,
        regex: true,
        includeHidden: true,
        respectGitignore: false,
        excludeVcsDirs: false,
        excludeNodeModules: false,
        excludeBinary: false,
        noFollowSymlinks: false,
        respectDotIgnore: false,
      },
    },
    workspaceId: "ws-import",
    workspace: {
      shown: true,
      width: 480,
      layout: "side",
      tabs: {
        activeType: "file",
        active: { file: "file:src/app.ts", terminal: "terminal:s1:c1" },
        tree: { expanded: ["src", "src/components"] },
        instances: [
          { key: "file:src/app.ts", type: "file", kind: "file", path: "src/app.ts", name: "app.ts", cursorLine: 12 },
          {
            key: "terminal:s1:c1",
            type: "terminal",
            kind: "terminal",
            sessionId: "s1",
            contentId: "c1",
            terminalId: "host-term-1",
            name: "Terminal",
          },
        ],
      },
    },
  };
  const first = State.importLegacy(legacy);
  if (!first.prefs || !first.workspace) throw new Error(`first import did not apply: ${JSON.stringify(first)}`);
  const prefs = JSON.parse(storage.getItem("dsh.workspace-region.v1.prefs.v2"));
  if (prefs.wrapLines !== false || prefs.autoSave !== false || prefs.treeCompact !== false) {
    throw new Error(`prefs booleans not migrated: ${JSON.stringify(prefs)}`);
  }
  if (prefs.treeSort?.key !== "type" || prefs.treeSort?.dirsFirst !== false) {
    throw new Error(`treeSort not migrated: ${JSON.stringify(prefs.treeSort)}`);
  }
  if (prefs.mdToc !== true) throw new Error(`mdToc not migrated: ${JSON.stringify(prefs)}`);
  if (
    !Array.isArray(prefs.searchPresets) ||
    prefs.searchPresets.length !== 1 ||
    prefs.searchPresets[0].name !== "TS only" ||
    prefs.searchPresets[0].include !== "*.ts" ||
    prefs.searchPresets[0].mode !== "content"
  ) {
    throw new Error(`searchPresets not normalized/migrated: ${JSON.stringify(prefs.searchPresets)}`);
  }
  if (
    prefs.search?.mode !== "content" ||
    prefs.search?.include !== "*.ts" ||
    prefs.search?.exclude !== "dist/**" ||
    prefs.search?.caseSensitive !== true ||
    prefs.search?.wholeWord !== true ||
    prefs.search?.regex !== true ||
    prefs.search?.includeHidden !== true ||
    prefs.search?.respectGitignore !== false ||
    prefs.search?.excludeVcsDirs !== false ||
    prefs.search?.excludeNodeModules !== false ||
    prefs.search?.excludeBinary !== false ||
    prefs.search?.noFollowSymlinks !== false ||
    prefs.search?.respectDotIgnore !== false
  ) {
    throw new Error(`search prefs not migrated: ${JSON.stringify(prefs.search)}`);
  }
  const workspace = JSON.parse(storage.getItem("dsh.workspace-region.v1.ws-import"));
  if (workspace.shown !== true || workspace.width !== 480 || workspace.layout !== "side") {
    throw new Error(`legacy workspace fields lost: ${JSON.stringify(workspace)}`);
  }
  const tabs = workspace.tabs;
  if (tabs.activeFileKey !== "file:src/app.ts" || tabs.activeTerminalKey !== "terminal:s1:c1") {
    throw new Error(`active keys not mapped from legacy shape: ${JSON.stringify(tabs)}`);
  }
  if (!tabs.tree.expanded.includes("src/components")) throw new Error("expanded tree not migrated");
  const terminal = tabs.instances.find((row) => row.type === "terminal");
  if (!terminal || terminal.sessionId !== "s1" || terminal.contentId !== "c1" || terminal.terminalId !== "host-term-1") {
    throw new Error(`terminal row not normalized: ${JSON.stringify(terminal)}`);
  }

  // Second import must not overwrite standalone values the user already has.
  storage.setItem("dsh.workspace-region.v1.prefs.v2", JSON.stringify({ ...prefs, theme: "dark" }));
  storage.setItem("dsh.workspace-region.v1.ws-import", JSON.stringify({ ...workspace, shown: false }));
  const second = State.importLegacy({
    prefs: { ...legacy.prefs, wrapLines: true },
    workspaceId: "ws-import",
    workspace: { shown: true, width: 999, tabs: { instances: [] } },
  });
  if (second.prefs || second.workspace) throw new Error(`second import must be a no-op: ${JSON.stringify(second)}`);
  if (JSON.parse(storage.getItem("dsh.workspace-region.v1.prefs.v2")).theme !== "dark") {
    throw new Error("standalone prefs overwritten by legacy re-import");
  }
  if (JSON.parse(storage.getItem("dsh.workspace-region.v1.ws-import")).shown !== false) {
    throw new Error("standalone workspace overwritten by legacy re-import");
  }

  // Terminal tab helpers update active keys and persist round-trip.
  let live = State.normalizeTabs(tabs);
  live = State.openTerminalInstance(live, { sessionId: "s2", contentId: "c2", name: "Second" });
  if (live.activeTerminalKey !== "terminal:s2:c2" || live.instances.filter((row) => row.type === "terminal").length !== 2) {
    throw new Error(`openTerminalInstance failed: ${JSON.stringify(live)}`);
  }
  live = State.closeInstance(live, "terminal:s2:c2");
  if (live.activeTerminalKey !== "terminal:s1:c1") throw new Error(`terminal close fallback failed: ${JSON.stringify(live)}`);
  live = State.attachTerminalInstance(live, "s3", { id: "host-9", title: "Attached" });
  if (!live.instances.some((row) => row.terminalId === "host-9" && row.key.includes("attach:host-9"))) {
    throw new Error(`attachTerminalInstance failed: ${JSON.stringify(live)}`);
  }
  const externalLine = State.openExternalInstance(
    State.normalizeTabs({ instances: [] }),
    { absolutePath: "/tmp/external-line.txt", token: "external-token", name: "external-line.txt" },
    { cursorLine: 9 },
  );
  const externalRow = externalLine.instances.find((row) => row.path === "/tmp/external-line.txt");
  if (!externalRow || externalRow.external !== true || externalRow.cursorLine !== 9 || externalRow.name !== "external-line.txt") {
    throw new Error(`openExternalInstance cursorLine mismatch: ${JSON.stringify(externalLine)}`);
  }
  const relativeLine = State.openFileInstance(State.normalizeTabs({ instances: [] }), "src/relative-line.txt", { cursorLine: 14 });
  const relativeRow = relativeLine.instances.find((row) => row.path === "src/relative-line.txt");
  if (!relativeRow || relativeRow.external === true || relativeRow.cursorLine !== 14) {
    throw new Error(`openFileInstance cursorLine mismatch: ${JSON.stringify(relativeLine)}`);
  }
  State.writePersisted("ws-import", live);
  const reloaded = State.readPersisted("ws-import");
  if (!reloaded.tabs.instances.some((row) => row.type === "terminal" && row.terminalId === "host-9")) {
    throw new Error(`terminal tabs did not persist round-trip: ${JSON.stringify(reloaded.tabs)}`);
  }

  // Search runtime state belongs to the versioned new schema; legacy
  // unversioned tabs.search payloads are ignored rather than adapted.
  const legacySearchTabs = State.normalizeTabs({
    instances: [{ key: "file:a.txt", type: "file", kind: "file", path: "a.txt" }],
    search: { query: "old", mode: "name", state: "done", matches: [{ path: "a.txt", type: "file" }], truncated: true, running: false },
  });
  if (
    legacySearchTabs.search.version !== 1 ||
    legacySearchTabs.search.query !== "" ||
    legacySearchTabs.search.state !== "idle" ||
    legacySearchTabs.search.matches.length !== 0 ||
    legacySearchTabs.search.truncated !== false
  ) {
    throw new Error(`legacy tabs.search was adapted: ${JSON.stringify(legacySearchTabs.search)}`);
  }
  const versionedTabs = State.normalizeTabs({
    instances: [{ key: "file:a.txt", type: "file", kind: "file", path: "a.txt" }],
    search: {
      version: 1,
      query: "needle",
      mode: "content",
      state: "done",
      groups: [{ path: "a.txt", hits: 1, items: [{ line: 3, text: "needle", ranges: [[0, 6]] }] }],
      totalHits: 1,
    },
  });
  if (
    versionedTabs.search.version !== 1 ||
    versionedTabs.search.query !== "needle" ||
    versionedTabs.search.mode !== "content" ||
    versionedTabs.search.groups.length !== 1 ||
    versionedTabs.search.totalHits !== 1
  ) {
    throw new Error(`versioned search tab state not normalized: ${JSON.stringify(versionedTabs.search)}`);
  }
  // Interrupted-search state (`stopped`) round-trips; oversized results are
  // elided to an idle query+mode snapshot for persistence (auto re-run on
  // reload) while small stopped results persist as-is.
  const stoppedState = State.normalizeSearchState({
    version: 1,
    query: "partial",
    mode: "content",
    state: "done",
    running: false,
    stopped: true,
    groups: [{ path: "a.txt", hits: 1, items: [{ line: 2, text: "partial", ranges: [[0, 7]] }] }],
    totalHits: 1,
  });
  if (stoppedState.stopped !== true || stoppedState.running !== false || stoppedState.groups.length !== 1) {
    throw new Error(`stopped search state not normalized: ${JSON.stringify(stoppedState)}`);
  }
  const persistedStopped = State.persistableSearchState(stoppedState);
  if (persistedStopped.stopped !== true || persistedStopped.groups.length !== 1 || persistedStopped.totalHits !== 1) {
    throw new Error(`small stopped result must persist fully: ${JSON.stringify(persistedStopped)}`);
  }
  const hugeGroups = [{ path: "huge.txt", hits: 2500, items: [] }];
  for (let index = 0; index < 2500; index += 1) {
    hugeGroups[0].items.push({ line: index + 1, text: "huge", ranges: [[0, 4]] });
  }
  const persistedHuge = State.persistableSearchState({
    version: 1,
    query: "huge",
    mode: "content",
    state: "done",
    running: false,
    stopped: true,
    groups: hugeGroups,
    totalHits: 2500,
  });
  if (
    persistedHuge.state !== "idle" ||
    persistedHuge.query !== "huge" ||
    persistedHuge.mode !== "content" ||
    persistedHuge.groups.length !== 0 ||
    persistedHuge.stopped !== false ||
    persistedHuge.running !== false
  ) {
    throw new Error(`oversized search must persist as elided idle query snapshot: ${JSON.stringify(persistedHuge)}`);
  }
  // Small non-stopped content search persists its groups too.
  const persistedSmall = State.persistableSearchState(versionedTabs.search);
  if (persistedSmall.groups.length !== 1 || persistedSmall.groups[0].items.length !== 1 || persistedSmall.state !== "done") {
    throw new Error(`small content search persistence mismatch: ${JSON.stringify(persistedSmall)}`);
  }

  // Split panes: normalized persistence, drop-to-split, focus/ratios/remove and
  // close compaction. The pane list itself is the split model (2+ = split).
  const persistedSplit = State.normalizeTabs({
    activeType: "file",
    active: { file: "file:a.txt" },
    panes: ["file:a.txt", "file:b.txt"],
    paneCols: [1, 3],
    activePane: 1,
    tree: { expanded: ["src"] },
    instances: [
      { key: "file:a.txt", type: "file", kind: "file", path: "a.txt" },
      { key: "file:b.txt", type: "file", kind: "file", path: "b.txt" },
      { key: "file:c.txt", type: "file", kind: "file", path: "c.txt" },
    ],
  });
  if (
    persistedSplit.panes.length !== 2 ||
    persistedSplit.panes[0] !== "file:a.txt" ||
    persistedSplit.panes[1] !== "file:b.txt" ||
    Math.abs(persistedSplit.paneCols[0] - 0.25) > 0.0001 ||
    persistedSplit.activePane !== 1
  ) {
    throw new Error(`persisted split not normalized: ${JSON.stringify(persistedSplit)}`);
  }
  const unsplit = State.normalizeTabs({
    activeType: "file",
    active: { file: "file:a.txt" },
    panes: [],
    instances: persistedSplit.instances,
  });
  if (unsplit.panes.length !== 0 || unsplit.paneCols.length !== 0) {
    throw new Error(`unsplit tabs kept panes: ${JSON.stringify(unsplit)}`);
  }
  const splitRight = State.dropIntoPane(unsplit, 0, "file:b.txt", { visible: "file:a.txt", side: "right" });
  if (
    splitRight.panes.length !== 2 ||
    splitRight.panes[0] !== "file:a.txt" ||
    splitRight.panes[1] !== "file:b.txt" ||
    splitRight.activePane !== 1 ||
    splitRight.activeFileKey !== "file:b.txt"
  ) {
    throw new Error(`drop-to-split right failed: ${JSON.stringify(splitRight)}`);
  }
  const splitLeft = State.dropIntoPane(unsplit, 0, "file:b.txt", { visible: "file:a.txt", side: "left" });
  if (splitLeft.panes[0] !== "file:b.txt" || splitLeft.panes[1] !== "file:a.txt" || splitLeft.activePane !== 0) {
    throw new Error(`drop-to-split left failed: ${JSON.stringify(splitLeft)}`);
  }
  const resized = State.setPaneCols(splitRight, [3, 1]);
  if (Math.abs(resized.paneCols[0] - 0.75) > 0.0001 || Math.abs(resized.paneCols[1] - 0.25) > 0.0001) {
    throw new Error(`pane ratios not normalized: ${JSON.stringify(resized.paneCols)}`);
  }
  const focused = State.focusPane(splitRight, 0);
  if (focused.activePane !== 0 || focused.activeFileKey !== "file:a.txt") {
    throw new Error(`focusPane failed: ${JSON.stringify(focused)}`);
  }
  const splitThree = State.splitFile(splitRight, "file:c.txt");
  if (splitThree.panes.length !== 3 || splitThree.panes[2] !== "file:c.txt" || splitThree.activeFileKey !== "file:c.txt") {
    throw new Error(`splitFile did not grow panes: ${JSON.stringify(splitThree)}`);
  }
  const splitAdjacent = State.splitFile(State.focusPane(splitRight, 0), "file:c.txt");
  if (
    splitAdjacent.panes.join(",") !== "file:a.txt,file:c.txt,file:b.txt" ||
    splitAdjacent.activePane !== 1 ||
    splitAdjacent.activeFileKey !== "file:c.txt"
  ) {
    throw new Error(`splitFile did not insert right of the active pane: ${JSON.stringify(splitAdjacent)}`);
  }
  const insertedRight = State.dropIntoPane(resized, 0, "file:c.txt", { side: "right" });
  if (
    insertedRight.panes.join(",") !== "file:a.txt,file:c.txt,file:b.txt" ||
    insertedRight.activePane !== 1 ||
    insertedRight.activeFileKey !== "file:c.txt" ||
    Math.abs(insertedRight.paneCols[0] - 0.375) > 0.0001 ||
    Math.abs(insertedRight.paneCols[1] - 0.375) > 0.0001 ||
    Math.abs(insertedRight.paneCols[2] - 0.25) > 0.0001
  ) {
    throw new Error(`edge drop right failed: ${JSON.stringify(insertedRight)}`);
  }
  const insertedLeft = State.dropIntoPane(resized, 1, "file:c.txt", { side: "left" });
  if (
    insertedLeft.panes.join(",") !== "file:a.txt,file:c.txt,file:b.txt" ||
    insertedLeft.activePane !== 1 ||
    Math.abs(insertedLeft.paneCols[0] - 0.75) > 0.0001 ||
    Math.abs(insertedLeft.paneCols[1] - 0.125) > 0.0001 ||
    Math.abs(insertedLeft.paneCols[2] - 0.125) > 0.0001
  ) {
    throw new Error(`edge drop left failed: ${JSON.stringify(insertedLeft)}`);
  }
  const replacedCenter = State.dropIntoPane(resized, 1, "file:c.txt", { side: null });
  if (
    replacedCenter.panes.join(",") !== "file:a.txt,file:c.txt" ||
    replacedCenter.activePane !== 1 ||
    replacedCenter.activeFileKey !== "file:c.txt" ||
    Math.abs(replacedCenter.paneCols[0] - 0.75) > 0.0001 ||
    Math.abs(replacedCenter.paneCols[1] - 0.25) > 0.0001
  ) {
    throw new Error(`center drop replace failed: ${JSON.stringify(replacedCenter)}`);
  }
  const centerSingle = State.dropIntoPane(unsplit, 0, "file:b.txt", { visible: "file:a.txt", side: null });
  if (centerSingle.panes.length !== 0 || centerSingle.activeFileKey !== "file:b.txt") {
    throw new Error(`single-pane center drop did not activate: ${JSON.stringify(centerSingle)}`);
  }
  const splitForFilePath = State.normalizeTabs({
    activeType: "file",
    active: { file: "file:a.txt" },
    panes: ["file:a.txt", "file:b.txt"],
    paneCols: [1, 1],
    activePane: 0,
    instances: [
      { key: "file:a.txt", type: "file", kind: "file", path: "a.txt" },
      { key: "file:b.txt", type: "file", kind: "file", path: "b.txt" },
    ],
  });
  const pathDropCenter = State.dropFilePathIntoPane(splitForFilePath, 1, "new.txt", { visible: "file:a.txt", side: null, cursorLine: 7 });
  const addedRow = pathDropCenter.instances.find((row) => row.key === "file:new.txt");
  if (
    !addedRow ||
    addedRow.path !== "new.txt" ||
    addedRow.name !== "new.txt" ||
    addedRow.cursorLine !== 7 ||
    pathDropCenter.instances.length !== 3 ||
    pathDropCenter.panes.join(",") !== "file:a.txt,file:new.txt" ||
    pathDropCenter.activePane !== 1 ||
    pathDropCenter.activeFileKey !== "file:new.txt" ||
    Math.abs(pathDropCenter.paneCols[0] - 0.5) > 0.0001 ||
    Math.abs(pathDropCenter.paneCols[1] - 0.5) > 0.0001
  ) {
    throw new Error(`path drop into split center failed: ${JSON.stringify(pathDropCenter)}`);
  }
  const pathDropEdge = State.dropFilePathIntoPane(splitForFilePath, 0, "c.txt", { side: "right" });
  if (
    pathDropEdge.panes.join(",") !== "file:a.txt,file:c.txt,file:b.txt" ||
    pathDropEdge.activePane !== 1 ||
    pathDropEdge.activeFileKey !== "file:c.txt" ||
    pathDropEdge.instances.length !== 3 ||
    Math.abs(pathDropEdge.paneCols[0] - 0.25) > 0.0001 ||
    Math.abs(pathDropEdge.paneCols[1] - 0.25) > 0.0001 ||
    Math.abs(pathDropEdge.paneCols[2] - 0.5) > 0.0001
  ) {
    throw new Error(`path drop edge insert failed: ${JSON.stringify(pathDropEdge)}`);
  }
  const pathDropUnsplitEdge = State.dropFilePathIntoPane(unsplit, 0, "new.txt", { visible: "file:a.txt", side: "left" });
  if (
    pathDropUnsplitEdge.panes.join(",") !== "file:new.txt,file:a.txt" ||
    pathDropUnsplitEdge.activePane !== 0 ||
    pathDropUnsplitEdge.activeFileKey !== "file:new.txt" ||
    pathDropUnsplitEdge.instances.length !== 4
  ) {
    throw new Error(`path drop single-pane edge split failed: ${JSON.stringify(pathDropUnsplitEdge)}`);
  }
  const pathDropUnsplitCenter = State.dropFilePathIntoPane(unsplit, 0, "new.txt", { visible: "file:a.txt", side: null });
  if (
    pathDropUnsplitCenter.panes.length !== 0 ||
    pathDropUnsplitCenter.activeFileKey !== "file:new.txt" ||
    pathDropUnsplitCenter.instances.length !== 4
  ) {
    throw new Error(`path drop single-pane center failed: ${JSON.stringify(pathDropUnsplitCenter)}`);
  }
  const pathDropReuse = State.dropFilePathIntoPane(unsplit, 0, "a.txt", { visible: "file:a.txt", side: null, cursorLine: 12 });
  const reusedRow = pathDropReuse.instances.find((row) => row.key === "file:a.txt");
  if (
    pathDropReuse.instances.length !== 3 ||
    pathDropReuse.instances.filter((row) => row.path === "a.txt").length !== 1 ||
    pathDropReuse.activeFileKey !== "file:a.txt" ||
    !reusedRow ||
    reusedRow.cursorLine !== 12
  ) {
    throw new Error(`path drop reuse existing tab failed: ${JSON.stringify(pathDropReuse)}`);
  }
  const removedPane = State.removePane(splitRight, 1);
  if (removedPane.panes.length !== 0 || removedPane.activeFileKey !== "file:a.txt" || removedPane.paneCols.length !== 0) {
    throw new Error(`removePane did not collapse split: ${JSON.stringify(removedPane)}`);
  }
  const closedSplit = State.closeInstance(splitRight, "file:a.txt");
  if (closedSplit.panes.length !== 0 || closedSplit.activeFileKey !== "file:b.txt") {
    throw new Error(`closeInstance did not compact split: ${JSON.stringify(closedSplit)}`);
  }
  const closedMany = State.closeMany(splitRight, ["file:a.txt"]);
  if (closedMany.panes.length !== 0 || closedMany.activeFileKey !== "file:b.txt") {
    throw new Error(`closeMany did not compact split: ${JSON.stringify(closedMany)}`);
  }
  if (
    !State.sameSearchPrefs({ mode: "content", include: "*.ts" }, { ...State.DEFAULT_SEARCH_PREFS, mode: "content", include: "*.ts" }) ||
    State.sameSearchPrefs({ mode: "content", include: "*.ts" }, { mode: "name", include: "*.ts" }) ||
    State.searchDirGlob("scope-dir") !== "scope-dir/**" ||
    State.searchDirGlob("scope\\nested/") !== "scope/nested/**" ||
    State.searchDirGlob("odd[1]/a*b") !== "odd\\[1\\]/a\\*b/**" ||
    State.searchDirGlob("!dir") !== "\\!dir/**" ||
    State.searchDirGlob("../escape") !== "" ||
    State.searchDirGlob("/abs") !== "" ||
    State.searchDirGlob("C:/drive") !== ""
  ) {
    throw new Error("sameSearchPrefs comparison mismatch");
  }
});

check("terminal/tasks dictionaries and chunk allowlist keep both languages and honest tasks placeholder", () => {
  const i18n = readFileSync(path.join(pluginDir, "standalone", "i18n.js"), "utf8");
  for (const key of [
    "terminal.directUnsupported",
    "terminal.landing",
    "terminal.new",
    "terminal.refreshList",
    "terminal.existing",
    "terminal.attach",
    "terminal.status.loading",
    "terminal.status.disconnected",
    "terminal.closeConfirm",
    "tasks.placeholder",
  ]) {
    const occurrences = i18n.split(`"${key}"`).length - 1;
    if (occurrences < 2) throw new Error(`i18n key missing from both zh/en dictionaries: ${key} (${occurrences})`);
  }
  if (!i18n.includes("任务页暂不可用") || !i18n.includes("Tasks are unavailable")) {
    throw new Error("tasks placeholder is not explicit in both languages");
  }
  if (!i18n.includes("webTerminals") || !i18n.includes("独立直开模式暂不支持终端")) {
    throw new Error("terminal capability boundary copy missing");
  }
  const app = readFileSync(path.join(pluginDir, "standalone", "app.js"), "utf8");
  for (const marker of [
    "wsr:term-open",
    "wsr:term-state",
    "wsr:term-recovered",
    "wsr:term-write",
    "wsr:term-resize",
    "wsr:term-ack",
    "wsr:term-close",
    "wsr:term-release",
    "State.importLegacy",
    "loadTerminalRuntime",
    "TerminalTabBody",
    "TerminalPage",
  ]) {
    if (!app.includes(marker)) throw new Error(`standalone app missing terminal/migration marker: ${marker}`);
  }
  const chunks = readFileSync(path.join(pluginDir, "host", "chunks.js"), "utf8");
  for (const name of ["xterm.js", "addon-fit.js", "xterm.css", "markdown.js", "mermaid.min.js"]) {
    if (!chunks.includes(name)) throw new Error(`daemon chunk allowlist missing ${name}`);
  }
});

check("optional Desktop webview container, proxy popout fallback and authenticated bridge markers exist", () => {
  const shell = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
  for (const marker of [
    "desktopBrowserBridge",
    "desktop-webview",
    "window.dshDesktop",
    "bridge.acquire",
    "bridge.release",
    "webview",
    "console-message",
    "__WSR_WEBVIEW__:",
    "wsr_embed",
    "contentWindow.postMessage",
    "fallbackWebview",
    "webviewFallback",
    "popoutUrl",
    "data-wsr-popout",
    "Open in new window",
  ]) {
    if (!shell.includes(marker)) throw new Error(`thin shell missing webview/proxy/popout marker: ${marker}`);
  }
  const shellRoute = readFileSync(path.join(pluginDir, "host", "routes", "daemon-shell.js"), "utf8");
  for (const marker of ["/workspace-region/daemon/proxy", "proxyDaemonRequest", "wantsProxy", "x-wsr-strategy"]) {
    if (!shellRoute.includes(marker)) throw new Error(`daemon shell route missing proxy marker: ${marker}`);
  }
  const app = readFileSync(path.join(pluginDir, "standalone", "app.js"), "utf8");
  for (const marker of [
    "__WSR_WEBVIEW__:",
    "webviewEmbedded",
    "webviewBridgeId",
    "wsr_embed",
    "dsh-app://app",
    "access_token",
  ]) {
    if (!app.includes(marker)) throw new Error(`standalone app missing webview/proxy marker: ${marker}`);
  }
  const proxy = readFileSync(path.join(pluginDir, "host", "daemon-proxy.js"), "utf8");
  for (const marker of ["proxyDaemonRequest", "wsr_token", "authorization", "FORWARDED_REQUEST_HEADERS"]) {
    if (!proxy.includes(marker)) throw new Error(`daemon proxy missing marker: ${marker}`);
  }
});

check("host composition root exposes only the daemon lifecycle route and keeps shared route modules", () => {
  const index = readFileSync(path.join(pluginDir, "index.js"), "utf8");
  if (!index.includes("handleDaemonShell")) throw new Error("index.js does not mount daemon shell route");
  for (const forbidden of [
    "import { handleFs }",
    "import { handleGit }",
    "import { handleVcs }",
    "import { handleRaw }",
    "import { handleResource }",
    "import { handleClientLog }",
    "import { handleChunk }",
    "workspace-region/fs",
    "workspace-region/git",
    "workspace-region/res",
  ]) {
    if (index.includes(forbidden)) throw new Error(`index.js still wires a retired Host route: ${forbidden}`);
  }
  for (const modulePath of [
    "host/routes/fs.js",
    "host/routes/git.js",
    "host/routes/tortoise.js",
    "host/routes/files.js",
    "host/routes/res.js",
    "host/routes/clientlog.js",
    "host/routes/daemon.js",
  ]) {
    if (!existsSync(path.join(pluginDir, modulePath))) throw new Error(`shared daemon route module missing: ${modulePath}`);
  }
  const daemon = readFileSync(path.join(pluginDir, "daemon", "server.js"), "utf8");
  for (const used of ["handleFs", "handleGit", "handleVcs", "handleRaw", "handleResource", "handleClientLog", "handleChunk"]) {
    if (!daemon.includes(used)) throw new Error(`daemon server does not reuse ${used}`);
  }
});

check("standalone appearance prefs are self-owned and decoupled from any wallpaper plugin", () => {
  const storage = makeStorage();
  const State = loadState(storage);
  const defaults = State.normalizeAppearance(null);
  if (defaults.opacity !== 100 || defaults.wallpaper !== "page" || defaults.image !== "" || defaults.veil !== 0) {
    throw new Error(`appearance defaults mismatch: ${JSON.stringify(defaults)}`);
  }
  if (State.DEFAULT_TRANSLUCENT_OPACITY !== 60) {
    throw new Error(`translucent default opacity mismatch: ${State.DEFAULT_TRANSLUCENT_OPACITY}`);
  }
  const normalized = State.normalizeAppearance({
    opacity: 24.6,
    wallpaper: "custom",
    image: "  data:image/png;base64,AAAA  ",
    veil: 2,
  });
  if (
    normalized.opacity !== 25 ||
    normalized.wallpaper !== "custom" ||
    normalized.image !== "data:image/png;base64,AAAA" ||
    normalized.veil !== 1
  ) {
    throw new Error(`appearance normalization mismatch: ${JSON.stringify(normalized)}`);
  }
  const invalid = State.normalizeAppearance({ opacity: "weird", wallpaper: "remote", image: 12, veil: -1 });
  if (invalid.opacity !== 100 || invalid.wallpaper !== "page" || invalid.image !== "" || invalid.veil !== 0) {
    throw new Error(`appearance invalid fallback mismatch: ${JSON.stringify(invalid)}`);
  }
  const clamped = State.normalizeAppearance({ opacity: 180 });
  if (clamped.opacity !== 100) throw new Error(`opacity upper clamp mismatch: ${clamped.opacity}`);
  const zero = State.normalizeAppearance({ opacity: -30 });
  if (zero.opacity !== 0) throw new Error(`opacity lower clamp mismatch: ${zero.opacity}`);
  const oversized = State.normalizeAppearance({ wallpaper: "custom", image: "x".repeat(3 * 1024 * 1024 + 1) });
  if (oversized.image !== "") throw new Error("oversized custom wallpaper image must be dropped");
  const prefs = State.normalizePrefs({ appearance: { opacity: 35, wallpaper: "none" } });
  if (prefs.appearance.opacity !== 35 || prefs.appearance.wallpaper !== "none") {
    throw new Error(`normalizePrefs dropped appearance: ${JSON.stringify(prefs.appearance)}`);
  }
  const shell = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
  for (const forbidden of ["__dshWallpaper", "dsh-wallpaper-change", "wsr:wallpaper"]) {
    if (shell.includes(forbidden)) throw new Error(`thin shell still couples to wallpaper plugin: ${forbidden}`);
  }
  const wallpaperClient = readFileSync(path.join(pluginDir, "..", "dsh-wallpaper", "client.js"), "utf8");
  if (wallpaperClient.includes("dsh-wallpaper-change")) {
    throw new Error("dsh-wallpaper plugin must remain independent (no dsh-wallpaper-change)");
  }
  const app = readFileSync(path.join(pluginDir, "standalone", "app.js"), "utf8");
  for (const marker of ["data-wsr-opacity", "data-wsr-wallpaper", "data-opacity-range", "settings.opacity", "settings.wallpaperSource"]) {
    if (!app.includes(marker)) throw new Error(`standalone app missing self-owned appearance marker: ${marker}`);
  }
});

check("floating file windows keep host layer + guest protocol and zh/en dictionaries aligned", () => {
  const shell = readFileSync(path.join(pluginDir, "shell-client.js"), "utf8");
  for (const marker of [
    "const FLOATS_PREFIX = `${PERSIST_PREFIX}floats.`",
    "shell.overlay",
    "workspace-extsidebar.floats",
    "useDocumentPortal",
    "wsr_float",
    "wsr:float-detach-request",
    "wsr:float-detached",
    "wsr:float-detach-rejected",
    "wsr:float-drag-start",
    "wsr:float-drag-end",
    "wsr:float-drop",
    "wsr:float-restore",
    "wsr:float-state",
    "wsr:float-dock-request",
    "wsr:float-dock-payload",
    "wsr:float-close-request",
    "wsr:float-closed",
  ]) {
    if (!shell.includes(marker)) throw new Error(`shell-client.js missing float marker: ${marker}`);
  }
  for (const forbidden of ["dsh.sidebar-right.v1.", "dsh-sidebar:v1:", "dsh.workspace-sidebar.", "dockkit", "openRightbar"]) {
    if (shell.includes(forbidden)) throw new Error(`float layer couples to the session rightbar: ${forbidden}`);
  }
  const app = readFileSync(path.join(pluginDir, "standalone", "app.js"), "utf8");
  for (const marker of [
    "function FloatApp",
    "function normalizeFloatSpec",
    "wsr:float-detach-request",
    "wsr:float-drag-start",
    "wsr:float-drag-end",
    "wsr:float-dock-payload",
    "wsr:float-state",
    "wsr:float-closed",
    "data-wsr-float",
    "float.closeDiscard",
    "float.closeSave",
  ]) {
    if (!app.includes(marker)) throw new Error(`standalone app missing float marker: ${marker}`);
  }
  const i18n = readFileSync(path.join(pluginDir, "standalone", "i18n.js"), "utf8");
  for (const key of [
    "tab.float",
    "tab.floatFailed",
    "float.title",
    "float.invalid",
    "float.workspaceMissing",
    "float.loadFailed",
    "float.connecting",
    "float.retry",
    "float.closeTitle",
    "float.closeMessage",
    "float.closeFailed",
    "float.saveFailed",
    "float.closeDiscard",
    "float.closeSave",
  ]) {
    const matches = i18n.split(`"${key}":`).length - 1;
    if (matches < 2) throw new Error(`standalone i18n float key missing zh/en pair: ${key} (${matches})`);
  }
  const style = readFileSync(path.join(pluginDir, "standalone", "style.css"), "utf8");
  for (const marker of [":root[data-wsr-float]", ".wsr-floatApp", ".wsr-floatLoading", ".wsr-floatFallback"]) {
    if (!style.includes(marker)) throw new Error(`standalone style missing float marker: ${marker}`);
  }
});

console.log(`\n== phase4-smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
