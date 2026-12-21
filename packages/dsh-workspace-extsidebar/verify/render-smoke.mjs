/**
 * Render smoke test for the workspace-region client half.
 *
 * The fourth column can fail as a *blank* column when any component throws
 * during render (React unmounts the subtree). A syntax check cannot catch that
 * — the historical defects were a temporal-dead-zone read (`split` used before
 * its declaration) and an undeclared identifier (`treeHidden`). Both only
 * surface when the component body actually executes.
 *
 * This harness loads client.js with a stubbed module loader and a minimal React
 * runtime, then walks the real component tree for a matrix of states, failing on
 * the first thrown error and reporting the component + message.
 *
 * Run: node verify/render-smoke.mjs [path-to-client.js]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = process.argv[2] || path.join(here, "..", "client.js");

/* ------------------------------------------------------------------ *
 * Minimal React runtime                                                *
 * ------------------------------------------------------------------ */

/** Hook state persists across re-renders, keyed by tree path + hook index,
 *  so a captured setter followed by a re-render behaves like real React. */
let hookStore = new Map();
let hookIndex = 0;
let hookPath = "root";

class StubComponent {
  constructor(props) {
    this.props = props || {};
    this.state = {};
  }
  setState(next) {
    this.state = { ...this.state, ...(typeof next === "function" ? next(this.state) : next) };
  }
}

const React = {
  Fragment: Symbol("Fragment"),
  Component: StubComponent,
  createElement(type, props, ...children) {
    return {
      type,
      props: {
        ...(props || {}),
        children:
          children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
      },
    };
  },
  useState(init) {
    const key = `${hookPath}::h${hookIndex++}`;
    if (!hookStore.has(key)) {
      hookStore.set(key, typeof init === "function" ? init() : init);
    }
    const set = (next) => {
      const prev = hookStore.get(key);
      hookStore.set(key, typeof next === "function" ? next(prev) : next);
    };
    return [hookStore.get(key), set];
  },
  useReducer(reducer, init) {
    const key = `${hookPath}::h${hookIndex++}`;
    if (!hookStore.has(key)) hookStore.set(key, init);
    return [hookStore.get(key), (action) => hookStore.set(key, reducer(hookStore.get(key), action))];
  },
  useEffect(fn) {
    // Count the hook even though the effect runs inline: hook arity/order is
    // what React #310 is about, and a conditional effect is just as illegal
    // as a conditional useState.
    hookIndex += 1;
    // Deliberately do NOT run the cleanup: running it immediately marked
    // async loaders as unmounted, so every viewer stayed at "loading" and
    // its READY branch was never executed (that gap hid a real crash).
    try {
      fn();
    } catch (_ignored) {
      /* effect failures are covered by the e2e suite */
    }
  },
  useLayoutEffect(fn) {
    hookIndex += 1;
    try { fn(); } catch (_ignored) {}
  },
  useInsertionEffect() {
    hookIndex += 1;
  },
  useMemo(fn) {
    hookIndex += 1;
    return fn();
  },
  useCallback(fn) {
    hookIndex += 1;
    return fn;
  },
  useRef(value) {
    const key = `${hookPath}::r${hookIndex++}`;
    if (!hookStore.has(key)) hookStore.set(key, { current: value });
    return hookStore.get(key);
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    hookIndex += 1;
    return getSnapshot();
  },
  useId() {
    return `id${hookIndex++}`;
  },
  createContext(defaultValue) {
    return { _context: true, defaultValue, Provider: "Provider", Consumer: "Consumer" };
  },
  useContext(context) {
    hookIndex += 1;
    return context && "defaultValue" in context ? context.defaultValue : undefined;
  },
  forwardRef(fn) {
    return fn;
  },
  memo(fn) {
    return fn;
  },
  Children: {
    map(children, fn) {
      if (Array.isArray(children)) return children.map(fn);
      return children == null ? [] : [fn(children)];
    },
  },
};

/* ------------------------------------------------------------------ *
 * Module loading                                                       *
 * ------------------------------------------------------------------ */

let source = fs.readFileSync(target, "utf8");
// Expose internals for driving state (test-only, in memory).
const returnAt = source.lastIndexOf("return {");
source =
  source.slice(0, returnAt) +
      "return {\n      __test: { regionSource, tabsSource, treeSource, prefsSource, gitSource, vcsToolsSource, vcsRepoCache, editorDirtySource, checkIntegrity, dropIntoPane, withPanes, paneCountOf, openExternalInstance, openFileInstance, highlightSegments, literalRanges, parentPathOf, shortcutFromEvent, shortcutMatches, normalizeShortcut, autoEditApplies, AutoSaveBar, RegionBoundary, contentRows, addContentHit, CONTENT_HUNKS_PER_FILE, runContentSearch, runNameSearch, commitSearch, persistableSearch, closeInstance, clearPanes, normalizeTabs, showInPanes, focusPaneWithKey, findTextMatches, finderReplaceAll, findQueryFromSelection, selectedTextInPane, findInputTextInPane, textareaOffsetOf, FindBar, WsrGearIcon, normalizeSearchPrefs, DEFAULT_SEARCH_PREFS }," +
  source.slice(returnAt + "return {".length);

const NOOP = () => {};
/** Overridable native-file opener installed by the desktop-files regression. */
let fakeDesktopFiles;
/** The last tabs object committed by the column (drag/drop assertions). */
let lastCommit = null;
const storage = new Map();
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      globalThis.__definition = definition;
      return definition;
    },
  },
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
  addEventListener: NOOP,
  removeEventListener: NOOP,
  matchMedia: () => ({ matches: false, addEventListener: NOOP, removeEventListener: NOOP }),
  document: { addEventListener: NOOP, removeEventListener: NOOP, body: {}, documentElement: {} },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: () => new Promise(NOOP),
  navigator: { language: "zh-CN" },
};
const stubRequire = (name) =>
  name === "react" ? React : new Proxy({}, { get: () => () => ({}) });
new Function("window", "require", source)(globalThis.window, stubRequire);

const exported = globalThis.__definition.factory(stubRequire);

/* ------------------------------------------------------------------ *
 * Slot registration (fake ctx)                                         *
 * ------------------------------------------------------------------ */

const registrations = [];
const fakeCtx = new Proxy(
  {},
  {
    get(_target, key) {
      if (key === "slots") {
        return {
          inject(_seat, callback) {
            callback();
            return NOOP;
          },
          register(spec, component) {
            registrations.push({ spec, component });
            return { dispose: NOOP };
          },
          entries(seat) {
            return registrations.filter((entry) => entry.spec.name === seat).map((e) => e.spec);
          },
          define() {
            return {};
          },
        };
      }
      if (key === "effect") return (fn) => { try { fn(); } catch (_e) {} return NOOP; };
      if (key === "get") {
        return (name) => {
          // A working file service: without it every viewer stops at "loading"
          // and the READY branch is never executed (that gap hid a crash).
          if (name === "remote") {
            return {
              ...(fakeDesktopFiles ? { desktopFiles: fakeDesktopFiles } : {}),
              workspaceFiles: {
                async read(_sessionId, filePath, options) {
                  const offset = options && typeof options.offset === "number" ? options.offset : 1;
                  const limit = options && typeof options.limit === "number" ? options.limit : 2000;
                  // A brand-new file is 0 bytes; the empty-edit regression needs
                  // the real empty page shape (lines 0 + eof) for one path.
                  if (filePath === "empty.txt") {
                    return { ok: true, value: { text: "", lines: 0, eof: true, path: filePath } };
                  }
                  if (offset > FIXTURE_LINES) {
                    return { ok: true, value: { text: "", lines: 0, eof: true, path: filePath } };
                  }
                  const count = Math.min(limit, FIXTURE_LINES - offset + 1);
                  const text = Array.from({ length: count }, (_, index) => `line ${offset + index} of ${filePath}\n`).join("");
                  return { ok: true, value: { text, lines: count, eof: offset + count > FIXTURE_LINES, path: filePath } };
                },
                async list() {
                  return { ok: true, value: { entries: [] } };
                },
                async stat(_sessionId, filePath) {
                  return { ok: true, value: { path: filePath, size: 128, mtimeMs: 1700000000000, text: true } };
                },
                async search() {
                  return { ok: true, value: { matches: [] } };
                },
              },
            };
          }
          return undefined;
        };
      }
      return undefined;
    },
  },
);
exported.apply(fakeCtx);

const internals = exported.__test;
const rootComponent = registrations.find((entry) => entry.spec.name === "workspacebar")?.component;
if (typeof rootComponent !== "function") {
  console.log("FAIL  the workspacebar component was not registered");
  process.exit(1);
}

/* ------------------------------------------------------------------ *
 * Tree walking                                                         *
 * ------------------------------------------------------------------ */

let rendered = [];
let failures = [];
/** Hooks called directly by each component instance in the current render. */
let hookCounts = new Map();
/** When non-null, walk() records host handlers with the SAME hook path the
 *  render uses. collectActions() follows a different (path-less) convention,
 *  which collides for repeated same-named siblings such as WsrMenu. */
let walkCollect = null;
/** Host elements (e.g. iframe / textarea) seen in the last walkActions pass. */
let walkHosts = null;

function walk(element, depth, treePath) {
  if (element === null || element === undefined || typeof element === "boolean") return;
  if (depth > 60) return;
  if (Array.isArray(element)) {
    element.forEach((child, index) => walk(child, depth + 1, `${treePath}[${index}]`));
    return;
  }
  if (typeof element === "string" || typeof element === "number") return;
  if (typeof element !== "object") return;
  const type = element.type;
  if (typeof type === "function") {
    // Error boundaries must be classes; instantiate them like React does.
    if (type.prototype !== undefined && typeof type.prototype.render === "function") {
      const instance = Object.create(type.prototype);
      instance.props = element.props || {};
      instance.state = {};
      instance.setState = () => {};
      walk(type.prototype.render.call(instance), depth + 1, treePath);
      return;
    }
    const name = type.name || "anonymous";
    const previousPath = hookPath;
    hookPath = `${treePath}>${name}`;
    hookIndex = 0;
    rendered.push(name);
    try {
      const output = type(element.props || {});
      // Record the count before descending: the child walk resets hookIndex,
      // so this is the only point where the parent's hook arity is known.
      hookCounts.set(hookPath, hookIndex);
      walk(output, depth + 1, hookPath);
    } catch (error) {
      failures.push({ name, path: hookPath, error });
      throw error;
    } finally {
      hookPath = previousPath;
    }
    return;
  }
  if (walkCollect !== null && element.props) {
    const props = element.props;
    if (
      typeof props.onClick === "function" ||
      typeof props.onContextMenu === "function" ||
      typeof props.onChange === "function"
    ) {
      walkCollect.push({ props: props });
    }
  }
  if (walkHosts !== null && typeof type === "string") {
    walkHosts.push(element);
  }
  if (type === React.Fragment || typeof type === "string" || type === undefined) {
    walk(element.props && element.props.children, depth + 1, treePath);
    return;
  }
  walk(element.props && element.props.children, depth + 1, treePath);
}

/**
 * Props the slot loader hands the occupant. `canShow` MUST be true: without it
 * WorkspaceBarRoot returns null by design, which would make every scenario pass
 * vacuously (that mistake hid a real crash during this test first run).
 */
const ROOT_PROPS = {
  canShow: true,
  ctx: fakeCtx,
  t: (key) => key,
  toggle: NOOP,
  commitTabs: (next) => { lastCommit = next; },
  setLayout: NOOP,
  setLayoutType: NOOP,
  setLayoutTreeWidth: NOOP,
  openFile: NOOP,
  preference: 900,
  columnWidth: 900,
};

/** A scenario may deliberately render nothing (e.g. `broken` returns null). */
let allowEmptyRender = false;

function renderWithProps(rootProps) {
  rendered = [];
  hookCounts = new Map();
  hookIndex = 0;
  hookPath = "root";
  walk({ type: rootComponent, props: rootProps }, 0, "root");
  return rendered;
}

function render() {
  renderWithProps(ROOT_PROPS);
  if (!allowEmptyRender && rendered.length < 4) throw new Error(`the column rendered only ${rendered.length} component(s); the body is missing`);
  return rendered;
}

/** Collect clickable handlers with their aria-label / title / text. */
function collectActions() {
  const actions = [];
  function visit(element, depth) {
    if (element === null || element === undefined || typeof element === "boolean") return;
    if (depth > 60) return;
    if (Array.isArray(element)) {
      element.forEach((child) => visit(child, depth + 1));
      return;
    }
    if (typeof element !== "object") return;
    const type = element.type;
    if (typeof type === "function") {
      if (type.prototype !== undefined && typeof type.prototype.render === "function") {
        const instance = Object.create(type.prototype);
        instance.props = element.props || {};
        instance.state = {};
        instance.setState = () => {};
        visit(type.prototype.render.call(instance), depth + 1);
        return;
      }
      const previousPath = hookPath;
      hookPath = `${hookPath}>${type.name || "anonymous"}`;
      hookIndex = 0;
      try {
        visit(type(element.props || {}), depth + 1);
      } catch (_ignored) {
        /* reported by render() */
      } finally {
        hookPath = previousPath;
      }
      return;
    }
    const props = element.props || {};
    if (typeof props.onClick === "function") {
      const label = props["aria-label"] || props.title || props.role || "";
      actions.push({ label: String(label), onClick: props.onClick, props });
    }
    if (typeof props.onDragOver === "function") {
      actions.push({ label: `dragover:${props.className || ""}`, onDragOver: props.onDragOver, props });
    }
    if (typeof props.onDrop === "function") {
      actions.push({
        label: `drop:${props.className || ""}`,
        onDrop: props.onDrop,
        props,
      });
    }
    if (typeof props.onChange === "function") {
      actions.push({
        label: `change:${props["aria-label"] || ""}`,
        onChange: props.onChange,
        props,
      });
    }
    if (typeof props.onBlur === "function") {
      actions.push({
        label: `blur:${props["aria-label"] || ""}`,
        onBlur: props.onBlur,
        props,
      });
    }
    visit(props.children, depth + 1);
  }
  visit({ type: rootComponent, props: ROOT_PROPS }, 0);
  return actions;
}

function click(predicate) {
  const action = collectActions().find((candidate) => predicate(candidate));
  if (!action) return false;
  try {
    action.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) }, stopPropagation: NOOP, preventDefault: NOOP });
  } catch (_ignored) {
    /* handler errors are the e2e suite's concern */
  }
  return true;
}

/**
 * Render once and return host handlers recorded with walk()'s hook paths.
 * Needed by components with repeated same-named siblings (WsrMenu), where
 * collectActions()' path-less convention would merge their state.
 */
function walkActions() {
  let collected = [];
  walkCollect = collected;
  walkHosts = [];
  try {
    renderWithProps(ROOT_PROPS);
  } finally {
    walkCollect = null;
  }
  return collected;
}

/** Host elements (iframe / textarea / …) drawn by the latest render. */
function hostElements() {
  walkActions();
  return walkHosts || [];
}

/* ------------------------------------------------------------------ *
 * Fixture helpers                                                      *
 * ------------------------------------------------------------------ */

/** How many lines the fake file service serves for any path. */
const FIXTURE_LINES = 5;

const SESSION = { sessionId: "s1", title: "Session", cwd: "F:\\demo", updatedAt: 2, running: false };

/** A workspace-relative file instance row. */
function file(relative) {
  return { key: `f:${relative}`, type: "file", path: relative, name: relative };
}

/** An instance opened from an absolute path outside the workspace. */
function externalFile(absolute) {
  return {
    key: `ext:${absolute.toLowerCase()}`,
    type: "file",
    path: absolute,
    name: absolute.split(/[\\/]/).pop(),
    external: true,
    token: "token",
  };
}

/**
 * A pane slot. Panes hold INSTANCE KEYS (plain strings) — that is what
 * `assignPane` writes; an object here silently renders an empty pane.
 */
function pane(relative) {
  return `f:${relative}`;
}

/** The `active` record pointing at one file key. */
function activeFile(relative, prefix = "f:") {
  const key = `${prefix}${prefix === "ext:" ? relative.toLowerCase() : relative}`;
  return { file: key, changes: null, git: null, tasks: null, terminal: null };
}

/** A search state for the given term in content mode. */
function searchContent(state) {
  const groups =
    state === "done"
      ? [
          {
            path: "a.md",
            hits: 2,
            hunks: [
              { line: 3, text: "needle here", column: 1 },
              { line: 9, text: "another needle", column: 9 },
            ],
          },
        ]
      : [];
  return {
    query: "needle",
    mode: "content",
    matches: [],
    groups,
    state,
    error: state === "error" ? "rg-failed" : undefined,
    truncated: false,
    shown: groups.length === 0 ? 0 : 2,
    scanned: 12,
    running: state === "loading",
  };
}

/** Reset every store to a bound, open, ready column. */
function resetState(regionOverrides, tabsOverrides) {
  hookStore = new Map();
  internals.treeSource.set({
    ...internals.treeSource.getSnapshot(),
    levels: {},
    expanded: [],
    selected: {},
  });
  internals.regionSource.set({
    ...internals.regionSource.getSnapshot(),
    forkPresent: true,
    broken: false,
    shown: true,
    conceded: false,
    workspaceId: "ws1",
    workspaceTitle: "demo",
    workspacePath: "F:\\demo",
    activeSessionId: "s1",
    phase: "ready",
    width: 900,
    sessions: [SESSION],
    ...regionOverrides,
  });
  internals.tabsSource.set({
    ...internals.tabsSource.getSnapshot(),
    instances: [],
    panes: [],
    paneCols: [],
    activePane: 0,
    active: { file: null, changes: null, git: null, tasks: null, terminal: null },
    activeType: "file",
    layout: "stacked",
    // Every field a scenario can observe is reset explicitly: spreading the
    // previous snapshot leaked `typeBarCollapsed` between scenarios and made a
    // later assertion fail for the wrong reason.
    typeBarCollapsed: false,
    fileBarCollapsed: false,
    search: {
      query: "",
      mode: "name",
      matches: [],
      groups: [],
      state: "idle",
      error: undefined,
      truncated: false,
      shown: 0,
      scanned: 0,
      running: false,
    },
    ...tabsOverrides,
  });
  internals.gitSource.set({ loading: false, status: null, error: undefined });
  internals.vcsToolsSource.set({ loaded: false, svn: null, git: null });
  internals.vcsRepoCache.clear();
}

/** One scenario: apply a fixture, then render the whole column once. */
function base(regionOverrides, tabsOverrides) {
  // Preferences are module-level: reset them or one test leaks into the next
  // (the settings test toggles every type switch).
  internals.prefsSource.set({
    ...internals.prefsSource.getSnapshot(),
    hiddenTypes: [],
    mdPreview: true,
    autoEdit: false,
    autoSave: true,
    wrapLines: true,
    instRows: 1,
    tortoise: { enabled: true, hidden: { svn: [], git: [] } },
  });
  resetState(regionOverrides, tabsOverrides);
}

const scenarios = [];
function scenario(name, run) {
  scenarios.push({ name, run });
}
scenario("region waiting", () => base({ phase: "waiting", workspaceId: undefined }));
scenario("no workspace", () => base({ phase: "none", workspaceId: undefined }));
scenario("file type, nothing open", () => base());
scenario("file type, tree layout", () => base(undefined, { layout: "side" }));
scenario("file tab open (markdown preview)", () =>
  base(undefined, { instances: [file("README.md")], active: activeFile("README.md") }));
scenario("file tab open, plain text", () =>
  base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") }));
scenario("file tab open, image", () =>
  base(undefined, { instances: [file("p.png")], active: activeFile("p.png") }));
scenario("file tab open, unknown extension", () =>
  base(undefined, { instances: [file("data.bin")], active: activeFile("data.bin") }));
scenario("file tab open, external absolute path", () =>
  base(undefined, { instances: [externalFile("F:\\outside\\note.txt")], active: activeFile("F:\\outside\\note.txt", "ext:") }));
scenario("file tab open, html preview", () =>
  base(undefined, { instances: [file("page.html")], active: activeFile("page.html") }));
scenario("file tab open, jsonl cards", () =>
  base(undefined, { instances: [file("log.jsonl")], active: activeFile("log.jsonl") }));
scenario("file tab open, very long lines", () =>
  base(undefined, { instances: [file("wide.txt")], active: activeFile("wide.txt") }));
scenario("split 2 panes", () =>
  base(undefined, {
    layout: "side",
    instances: [file("a.md"), file("b.md")],
    panes: [pane("a.md"), pane("b.md")],
    paneCols: [0.5, 0.5],
    active: activeFile("a.md"),
  }));
// The tree pane and the content split are independent: a split with the tree
// hidden must render both panes across the full body (the coupling that made
// dragging a tab reveal the tree is exactly what this state guards).
scenario("split with the tree pane hidden", () =>
  base(undefined, {
    layout: "stacked",
    instances: [file("a.md"), file("b.md")],
    panes: [pane("a.md"), pane("b.md")],
    paneCols: [0.5, 0.5],
    active: activeFile("a.md"),
  }));
scenario("split 3 panes with empty panes", () =>
  base(undefined, {
    layout: "side",
    instances: [file("a.md")],
    panes: [pane("a.md"), null, null],
    paneCols: [0.34, 0.33, 0.33],
    active: activeFile("a.md"),
  }));
scenario("split 2 panes, second pane empty", () =>
  base(undefined, {
    layout: "side",
    instances: [file("a.md")],
    panes: [pane("a.md"), null],
    paneCols: [0.5, 0.5],
    active: activeFile("a.md"),
  }));
scenario("split with tree instance in a pane", () =>
  base(undefined, {
    layout: "side",
    instances: [file("a.md")],
    panes: [pane("a.md"), "tree"],
    paneCols: [0.5, 0.5],
    active: activeFile("a.md"),
  }));
scenario("changes type", () => base(undefined, { activeType: "changes" }));
scenario("git type", () => base(undefined, { activeType: "git" }));
scenario("tasks type", () => base(undefined, { activeType: "tasks" }));
scenario("terminal type", () => base(undefined, { activeType: "terminal" }));
// A terminal instance executes the terminal body (not just the landing page).
// The harness has no host terminal service, so this is the degraded branch:
// the body must still render and report that the service is absent.
scenario("terminal instance open", () =>
  base(undefined, {
    activeType: "terminal",
    instances: [
      {
        key: "terminal:s1:t1",
        type: "terminal",
        kind: "terminal",
        path: "",
        sessionId: "s1",
        contentId: "dsh-workspace-region:terminal:t1",
        name: "Terminal",
      },
    ],
    active: { file: null, changes: null, git: null, tasks: null, terminal: "terminal:s1:t1" },
  }));
scenario("file bar collapsed", () => base(undefined, { fileBarCollapsed: true }));
scenario("type bar collapsed", () => base(undefined, { typeBarCollapsed: true }));
scenario("search running (content mode)", () => base(undefined, { search: searchContent("loading") }));
scenario("search done with content groups", () => base(undefined, { search: searchContent("done") }));
scenario("search failed", () => base(undefined, { search: searchContent("error") }));
scenario("search name mode with matches", () =>
  base(undefined, { search: { ...searchContent("done"), mode: "name", matches: [{ path: "a.md", name: "a.md" }], groups: [] } }));
scenario("narrow column (side falls back)", () => base({ width: 400 }, { layout: "side" }));
scenario("conceded (open, zero width)", () => base({ conceded: true }));
scenario("region broken", () => base({ broken: true }));
// A stale flag must NOT blank a healthy column: the component only renders
// because the seat exists, so `forkPresent === false` is not proof of absence.
scenario("stale fork flag still renders the column", () => base({ forkPresent: false }));
scenario("no carrier session", () => base({ sessions: [] }));
scenario("editing a markdown tab", () =>
  base({}, { instances: [file("README.md")], active: activeFile("README.md") }));

/* ------------------------------------------------------------------ *
 * Run                                                                  *
 * ------------------------------------------------------------------ */


/** Flush promise continuations so async loaders (file reads) settle. */
const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

let passed = 0;
for (const entry of scenarios) {
  try {
    allowEmptyRender = entry.name === "region broken";
    entry.run();
    render();
    // Second pass after the fake file service resolves: this is what reaches
    // the READY branch of every viewer (the first pass only sees "loading").
    await flushAsync();
    render();
    passed += 1;
    console.log(`PASS  ${entry.name}`);
  } catch (error) {
    console.log(`FAIL  ${entry.name} :: ${error && error.message}`);
    const stack = String((error && error.stack) || "").split("\n").slice(1, 4).join("\n");
    if (stack) console.log(stack);
  }
}

/* ------------------------------------------------------------------ *
 * Focused regression checks for the 0.9 work                       *
 * ------------------------------------------------------------------ */

// React #310: the column used to subscribe to shortcut prefs *after* the
// closed/conceded early returns, so opening it changed WorkspaceBarRoot's hook
// count. Render closed, open, and compare the root's hook arity.
let hookOrderOk = false;
try {
  base({ shown: false });
  allowEmptyRender = true;
  render();
  const closedCounts = new Map(hookCounts);
  allowEmptyRender = false;
  internals.regionSource.set({ ...internals.regionSource.getSnapshot(), shown: true });
  render();
  await flushAsync();
  render();
  const rootPath = [...hookCounts.keys()].find((path) => path.endsWith(">WorkspaceBarRoot"));
  if (rootPath === undefined) throw new Error("WorkspaceBarRoot was not rendered after opening");
  const before = closedCounts.get(rootPath);
  if (before === undefined) throw new Error("closed render never reached WorkspaceBarRoot");
  const after = hookCounts.get(rootPath);
  if (before !== after) throw new Error(`hook count changed across open/closed: ${before} -> ${after}`);
  hookOrderOk = true;
  console.log("PASS  opening the column keeps the root hook order stable");
} catch (error) {
  console.log(`FAIL  open/closed hook order :: ${error && error.message}`);
}

// The width gate is the other way the root's render set can change: the seat
// flips `canShow` when the right column wins the solve. A conceded render must
// call exactly the same hooks as a shown one. The 0.7.7 build subscribed to
// shortcut prefs below that early return, so the concession threw React #300;
// this check is the guard against that regression.
let concessionHookOk = false;
try {
  base();
  const findRoot = () => [...hookCounts.keys()].find((path) => path.endsWith(">WorkspaceBarRoot"));
  renderWithProps({ ...ROOT_PROPS, canShow: false });
  const rootPath = findRoot();
  if (rootPath === undefined) throw new Error("conceded render never reached WorkspaceBarRoot");
  const conceded = hookCounts.get(rootPath);
  renderWithProps({ ...ROOT_PROPS, canShow: true });
  const shownPath = findRoot();
  if (shownPath === undefined) throw new Error("shown render never reached WorkspaceBarRoot");
  const shown = hookCounts.get(shownPath);
  if (conceded !== shown) throw new Error(`hook count changed across concession: ${conceded} -> ${shown}`);
  concessionHookOk = true;
  console.log("PASS  conceding and re-showing keeps the root hook order stable");
} catch (error) {
  console.log(`FAIL  concession hook order :: ${error && error.message}`);
}

// A conceded column (open, canShow=false) renders NOTHING into the track: the
// zero-width track has no visible surface, and the reason lives on the footer
// toggle (amber glyph + tooltip) and the settings row. An in-column status
// panel would only flash during the concede/restore width animation, so the
// 2026-12-15 product decision is: conceded draws null, and only `broken`
// keeps the RegionStatus panel. This pins that decision. `rendered` lists the
// function components each render invoked; the conceded pass must stop at
// shell + root with no body or status panel behind them.
let concededNullOk = false;
try {
  base();
  renderWithProps({ ...ROOT_PROPS, canShow: false });
  if (rendered.includes("RegionStatus")) {
    throw new Error("the conceded render produced a RegionStatus panel");
  }
  if (rendered.length !== 2) {
    throw new Error(`the conceded render drew ${rendered.length} component(s); expected only shell + root`);
  }
  renderWithProps({ ...ROOT_PROPS, canShow: true });
  if (rendered.length <= 2) {
    throw new Error("restoring canShow drew nothing; the column did not come back");
  }
  concededNullOk = true;
  console.log("PASS  conceded render is empty; restoring canShow draws the body");
} catch (error) {
  console.log(`FAIL  conceded null render :: ${error && error.message}`);
}

// A latched render error must clear when the gate opens again. Retries stop
// after two attempts, so without this reset the column keeps showing the old
// failure (with canShow=true in its summary) long after the width returned.
let boundaryRecoverOk = false;
try {
  const boundary = Object.create(internals.RegionBoundary.prototype);
  boundary.props = { canShow: true };
  boundary.state = { error: new Error("render failed"), attempt: 2 };
  boundary.retryTimer = null;
  boundary.setState = (next) => {
    boundary.state = { ...boundary.state, ...(typeof next === "function" ? next(boundary.state) : next) };
  };
  boundary.componentDidUpdate({ canShow: false });
  if (boundary.state.error !== null) throw new Error("the latched error survived a canShow flip");
  if (boundary.state.attempt !== 0) throw new Error("the retry budget was not reset");
  // A later, unrelated failure deserves its own retries: a successful draw
  // must restore the budget instead of leaving the column one-error-deep.
  boundary.state = { error: null, attempt: 2 };
  boundary.componentDidUpdate({ canShow: true });
  if (boundary.state.attempt !== 0) throw new Error("a successful draw did not restore the retry budget");
  boundaryRecoverOk = true;
  console.log("PASS  re-opening the width gate clears a latched render error");
} catch (error) {
  console.log(`FAIL  boundary recovery :: ${error && error.message}`);
}

let shortcutOk = false;
try {
  const combo = internals.shortcutFromEvent({
    code: "KeyF",
    key: "f",
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
  });
  if (combo !== "Ctrl+Shift+F") throw new Error(`unexpected combo: ${combo}`);
  if (!internals.shortcutMatches({ code: "KeyF", key: "f", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }, "Ctrl+F")) {
    throw new Error("Ctrl+F did not match");
  }
  if (internals.normalizeShortcut("primary+f", "Ctrl+F") !== "Ctrl+F") {
    throw new Error("primary+letter did not normalize to Ctrl+letter");
  }
  shortcutOk = true;
  console.log("PASS  configurable shortcuts parse and match");
} catch (error) {
  console.log(`FAIL  configurable shortcuts :: ${error && error.message}`);
}

// Selection → search prefill: Ctrl+F / Ctrl+Shift+F with text selected in the
// file content area seed the find bar / workspace search box with that text
// (VSCode-style). Drives the real column keydown handler with a stubbed DOM
// selection and a temporary window event registry (the harness's global
// addEventListener is a no-op otherwise).
let selectionPrefillOk = false;
await (async () => {
  const savedAdd = globalThis.window.addEventListener;
  const savedRemove = globalThis.window.removeEventListener;
  const savedDispatch = globalThis.window.dispatchEvent;
  const savedSelection = globalThis.window.getSelection;
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const savedDocument = globalThis.document;
  const hadCustomEvent = typeof globalThis.CustomEvent === "function";
  const listeners = new Map();
  try {
    const norm = (raw, expected) => {
      const got = internals.findQueryFromSelection(raw);
      if (got !== expected) {
        throw new Error(
          `findQueryFromSelection(${JSON.stringify(raw)}) = ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`,
        );
      }
    };
    norm("  const a = 1;\n  const b = 2;  ", "const a = 1; const b = 2;");
    norm("   \n\t ", "");
    norm(123, "");
    norm("x".repeat(1001), "");

    globalThis.window.addEventListener = (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    };
    globalThis.window.removeEventListener = (name, fn) => {
      const list = listeners.get(name);
      if (list === undefined) return;
      const at = list.indexOf(fn);
      if (at !== -1) list.splice(at, 1);
    };
    globalThis.window.dispatchEvent = (event) => {
      for (const fn of listeners.get(event.type) || []) fn(event);
    };
    if (!hadCustomEvent) {
      globalThis.CustomEvent = class CustomEvent {
        constructor(type, init) {
          this.type = type;
          this.detail = init && init.detail;
        }
      };
    }

    const textNode = { nodeType: 3 };
    const paneEl = {
      tagName: "DIV",
      getAttribute: (name) => (name === "data-pane-index" ? "0" : null),
      contains: (node) => node === textNode || node === paneEl,
    };
    const target = { closest: (selector) => (selector === "[data-pane-index]" ? paneEl : null) };
    const selectionState = { text: "  line 2 of a.txt\n  line 3  ", ancestor: textNode };
    globalThis.document = { activeElement: null };
    globalThis.window.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => selectionState.text,
      getRangeAt: () => ({ commonAncestorContainer: selectionState.ancestor }),
    });
    const key = (extra) => ({
      code: "KeyF",
      key: "f",
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      defaultPrevented: false,
      isComposing: false,
      target: target,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
      ...extra,
    });
    const mountPanel = async () => {
      hostElements();
      await flushAsync();
      const panel = hostElements().find((el) => el.props && typeof el.props.onKeyDownCapture === "function");
      if (panel === undefined) throw new Error("the column root keydown handler was not rendered");
      return panel.props.onKeyDownCapture;
    };
    const inputValue = (className) => {
      const input = hostElements().find(
        (el) => el.type === "input" && el.props && el.props.className === className,
      );
      return input === undefined ? undefined : input.props.value;
    };

    // (1) Ctrl+F in a plain-text preview with text selected inside the pane.
    base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") });
    let handler = await mountPanel();
    const findEvent = key({});
    handler(findEvent);
    if (findEvent.defaultPrevented !== true || findEvent.stopped !== true) {
      throw new Error("Ctrl+F was not consumed by the column");
    }
    renderWithProps(ROOT_PROPS);
    const findValue = inputValue("wsr-findInput");
    if (findValue !== "line 2 of a.txt line 3") {
      throw new Error(`Ctrl+F find bar query = ${JSON.stringify(findValue)}, expected the collapsed selection`);
    }

    // Without a selection the bar opens empty (no stale prefill).
    selectionState.text = "";
    base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") });
    handler = await mountPanel();
    handler(key({}));
    renderWithProps(ROOT_PROPS);
    const emptyValue = inputValue("wsr-findInput");
    if (emptyValue !== "") {
      throw new Error(`Ctrl+F without a selection prefilled ${JSON.stringify(emptyValue)}`);
    }

    // (2) Ctrl+Shift+F: workspace search box takes the selection, and a
    // name-mode toolbar flips to content mode for it.
    base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") });
    const prefsNow = internals.prefsSource.getSnapshot();
    internals.prefsSource.set({ ...prefsNow, search: { ...prefsNow.search, mode: "name" } });
    selectionState.text = "  line 2 of a.txt\n  line 3  ";
    handler = await mountPanel();
    const searchEvent = key({ shiftKey: true });
    handler(searchEvent);
    if (searchEvent.defaultPrevented !== true || searchEvent.stopped !== true) {
      throw new Error("Ctrl+Shift+F was not consumed by the column");
    }
    // The harness runs every useEffect on each render (no dependency check),
    // so FileTabBody's "reset the search box on workspace switch" effect wipes
    // its local query state on the NEXT render. Assert the seeded state itself
    // (the FileTabBody query hook) plus the mode flip instead of a re-render.
    const seeded = [...hookStore.entries()].some(
      ([key, value]) => key.includes("FileTabBody::h") && value === "line 2 of a.txt line 3",
    );
    if (!seeded) {
      throw new Error("Ctrl+Shift+F did not seed the workspace search query state with the selection");
    }
    const afterPrefs = internals.prefsSource.getSnapshot();
    if (afterPrefs.search.mode !== "content") {
      throw new Error(`Ctrl+Shift+F selection search left the mode at ${JSON.stringify(afterPrefs.search.mode)}`);
    }

    // The textarea field path (edit mode) reads selectionStart/End, not the
    // document selection; a field outside the pane is ignored.
    const area = {
      tagName: "TEXTAREA",
      selectionStart: 1,
      selectionEnd: 5,
      value: "xSELy",
      closest: (selector) => (selector === "[data-pane-index]" ? fieldPane : null),
    };
    const fieldPane = { contains: (node) => node === area };
    globalThis.document = { activeElement: area };
    globalThis.window.getSelection = () => null;
    if (internals.selectedTextInPane(fieldPane, area) !== "SELy") {
      throw new Error("textarea selection was not read from selectionStart/End");
    }
    if (internals.selectedTextInPane({ contains: () => false }, area) !== "") {
      throw new Error("an out-of-pane field selection leaked through");
    }

    // A global shortcut can be retargeted to <body> while the editor still
    // owns focus (observed in the Desktop host). The fallback through
    // document.activeElement must still find the pane and seed the query.
    base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") });
    const activeHandler = await mountPanel();
    const activeEvent = key({ shiftKey: true, target: { closest: () => null } });
    activeHandler(activeEvent);
    const seededFromActive = [...hookStore.entries()].some(
      ([key, value]) => key.includes("FileTabBody::h") && value === "SELy",
    );
    if (!seededFromActive) {
      throw new Error("Ctrl+Shift+F with a body target did not seed from the focused editor selection");
    }

    // (3) Ctrl+F first: focus sits in the in-file find box (its query holds
    // the selection) and the browser has dropped the document selection by
    // the time Ctrl+Shift+F follows. The find box itself must seed the
    // workspace search — while content selection still ignores plain inputs.
    base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") });
    const prefs3 = internals.prefsSource.getSnapshot();
    internals.prefsSource.set({ ...prefs3, search: { ...prefs3.search, mode: "name" } });
    const findInput = {
      tagName: "INPUT",
      type: "search",
      className: "wsr-findInput",
      value: "  const a = 1;\n  const b = 2; ",
      selectionStart: 16,
      selectionEnd: 16,
    };
    const replaceInput = {
      tagName: "INPUT",
      type: "text",
      className: "wsr-replaceInput",
      value: "replacement",
      selectionStart: 0,
      selectionEnd: 0,
    };
    const findPane = {
      tagName: "DIV",
      getAttribute: (name) => (name === "data-pane-index" ? "0" : null),
      contains: (node) => node === findInput || node === replaceInput || node === findPane,
    };
    const findTarget = { closest: (selector) => (selector === "[data-pane-index]" ? findPane : null) };
    globalThis.document = { activeElement: findInput };
    globalThis.window.getSelection = () => ({
      isCollapsed: true,
      rangeCount: 1,
      toString: () => "",
      getRangeAt: () => ({ commonAncestorContainer: findPane }),
    });
    if (internals.selectedTextInPane(findPane, findInput) !== "") {
      throw new Error("a find-box input was treated as selected content");
    }
    if (internals.findInputTextInPane(findPane, replaceInput) !== "") {
      throw new Error("a replace-box input leaked into the workspace search seed");
    }
    const handlerAfterCtrlF = await mountPanel();
    const followEvent = key({ shiftKey: true, target: findTarget });
    handlerAfterCtrlF(followEvent);
    if (followEvent.defaultPrevented !== true || followEvent.stopped !== true) {
      throw new Error("Ctrl+Shift+F after Ctrl+F was not consumed by the column");
    }
    const seededFromFind = [...hookStore.entries()].some(
      ([key, value]) => key.includes("FileTabBody::h") && value === "const a = 1; const b = 2;",
    );
    if (!seededFromFind) {
      throw new Error("Ctrl+Shift+F after Ctrl+F did not seed the workspace search from the find box");
    }
    if (internals.prefsSource.getSnapshot().search.mode !== "content") {
      throw new Error("Ctrl+Shift+F after Ctrl+F left the search mode at name");
    }
    selectionPrefillOk = true;
    console.log("PASS  Ctrl+F / Ctrl+Shift+F prefill the query from the selected content text");
  } catch (error) {
    console.log(`FAIL  selection search prefill :: ${error && error.message}`);
  } finally {
    globalThis.window.addEventListener = savedAdd;
    globalThis.window.removeEventListener = savedRemove;
    globalThis.window.dispatchEvent = savedDispatch;
    globalThis.window.getSelection = savedSelection;
    if (hadDocument) globalThis.document = savedDocument;
    else delete globalThis.document;
  }
})();

// CRLF editor: the textarea exposes LF-only values, so a finder offset in the
// raw draft must be converted before setSelectionRange or the blue highlight
// lands one character later per preceding line.
let crlfFindOk = false;
try {
  const raw = "a\r\nb\r\nimport x\r\n";
  const matches = internals.findTextMatches(raw, "import", { matchCase: false, useRegex: false });
  if (matches.length !== 1) throw new Error("the CRLF fixture should have one match");
  const [start, end] = [matches[0].at, matches[0].at + matches[0].len];
  const mapped = [internals.textareaOffsetOf(raw, start), internals.textareaOffsetOf(raw, end)];
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.slice(mapped[0], mapped[1]) !== "import") {
    throw new Error(`CRLF selection mapped to ${JSON.stringify(normalized.slice(mapped[0], mapped[1]))}`);
  }
  // LF files and lone CRs are unchanged; offsets outside the text stay sane.
  if (internals.textareaOffsetOf("a\nb", 2) !== 2) throw new Error("an LF offset was rewritten");
  if (internals.textareaOffsetOf("a\rb", 2) !== 1) throw new Error("a lone CR was not mapped");
  if (internals.textareaOffsetOf(raw, -1) !== 0) throw new Error("a negative offset was not clamped");
  crlfFindOk = true;
  console.log("PASS  find jumps map CRLF draft offsets to textarea offsets");
} catch (error) {
  console.log(`FAIL  CRLF find jump :: ${error && error.message}`);
}

let highlightOk = false;
try {
  // "前" is 3 UTF-8 bytes; ripgrep offsets are bytes, so [3,9) must select
  // "needle" without slicing the Chinese character.
  const parts = internals.highlightSegments("前needle后", [[3, 9]]);
  if (parts.length !== 3) throw new Error(`expected 3 segments, got ${parts.length}`);
  if (parts[1].type !== "mark" || parts[1].props.children !== "needle") {
    throw new Error("the marked segment is wrong");
  }
  const ranges = internals.literalRanges("准备_prep_.py", "prep");
  if (ranges.length !== 1 || ranges[0][0] !== 3) throw new Error("literalRanges returned the wrong offsets");
  const nameParts = internals.highlightSegments("准备_prep_.py", ranges, false);
  if (!nameParts.some((part) => part && part.type === "mark" && part.props.children === "prep")) {
    throw new Error("name highlight is wrong");
  }
  highlightOk = true;
  console.log("PASS  search hits highlight with UTF-8 offset conversion");
} catch (error) {
  console.log(`FAIL  search highlight :: ${error && error.message}`);
}

let contentStreamOk = false;
try {
  const groups = [];
  for (let index = 0; index < 60; index += 1) {
    internals.addContentHit(groups, { path: "a.py", line: index + 1, text: `line ${index}`, ranges: [[0, 4]] });
  }
  if (groups.length !== 1) throw new Error("hits were not grouped by file");
  if (groups[0].hits !== 60) throw new Error(`count is not truthful: ${groups[0].hits}`);
  if (groups[0].hunks.length !== internals.CONTENT_HUNKS_PER_FILE) {
    throw new Error(`preview hunks were not capped: ${groups[0].hunks.length}`);
  }
  contentStreamOk = true;
  console.log("PASS  content hits group/count without a display flood");
} catch (error) {
  console.log(`FAIL  content hit grouping :: ${error && error.message}`);
}

let contentRunOk = false;
await (async () => {
  try {
    const patches = [];
    const frames =
      [
        JSON.stringify({ type: "match", path: "a.py", line: 1, text: "needle here", ranges: [[0, 6]] }),
        JSON.stringify({ type: "match", path: "a.py", line: 2, text: "needle again", ranges: [[0, 6]] }),
        JSON.stringify({ type: "done", code: 0, partial: false, stderr: "" }),
      ].join("\n") + "\n";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(frames, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    try {
      await internals.runContentSearch({
        files: {},
        carrier: "s1",
        term: "needle",
        requestId: 1,
        controller: new AbortController(),
        workspaceId: internals.regionSource.getSnapshot().workspaceId,
        patchSearch: (patch) => patches.push(patch),
        prefs: {
          caseSensitive: false,
          wholeWord: false,
          regex: false,
          includeHidden: false,
          respectGitignore: true,
          include: "",
          exclude: "",
        },
        isCurrent: () => true,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const done = patches[patches.length - 1];
    if (!done || done.state !== "done" || done.running !== false) throw new Error("the run never completed");
    if (done.totalHits !== 2) throw new Error(`totalHits=${done.totalHits}`);
    if (!Array.isArray(done.groups) || done.groups[0].hunks.length !== 2) throw new Error("hits were not grouped");
    contentRunOk = true;
    console.log("PASS  content search streams a response to completion");
  } catch (error) {
    console.log(`FAIL  content search run :: ${error && error.message}`);
  }
})();

let nameRunOk = false;
await (async () => {
  try {
    const patches = [];
    const frames =
      [
        JSON.stringify({
          type: "batch",
          matches: [
            { path: "a.md", type: "file" },
            { path: "empty-dir", type: "directory" },
          ],
        }),
        JSON.stringify({ type: "batch", matches: [{ path: "nested/empty-dir", type: "directory" }] }),
        JSON.stringify({ type: "done", total: 3, partial: false, truncated: false }),
      ].join("\n") + "\n";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(frames, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    try {
      await internals.runNameSearch({
        carrier: "s1",
        term: "empty",
        requestId: 1,
        controller: new AbortController(),
        workspaceId: internals.regionSource.getSnapshot().workspaceId,
        patchSearch: (patch) => patches.push(patch),
        prefs: { includeHidden: false, respectGitignore: true },
        isCurrent: () => true,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const done = patches[patches.length - 1];
    if (!done || done.state !== "done" || done.running !== false) throw new Error("the run never completed");
    if (!Array.isArray(done.matches) || done.matches.length !== 3) {
      throw new Error(`matches=${done.matches ? done.matches.length : "missing"}`);
    }
    if (done.matches[1].type !== "directory" || done.matches[2].path !== "nested/empty-dir") {
      throw new Error("directory batches were not appended in order");
    }
    if (done.truncated !== false) throw new Error("the streamed name search reported truncation");
    nameRunOk = true;
    console.log("PASS  name search appends directory batches to completion");
  } catch (error) {
    console.log(`FAIL  name search run :: ${error && error.message}`);
  }
})();

let filterFlagsOk = false;
await (async () => {
  try {
    // Defaults must mirror the behaviour users already had: every hidden
    // filter is ON, so the checkbox reads checked out of the box. Unchecking
    // writes false; a missing/legacy pref also normalizes to ON.
    const defaults = internals.normalizeSearchPrefs({});
    for (const key of ["excludeVcsDirs", "excludeNodeModules", "excludeBinary", "noFollowSymlinks", "respectDotIgnore"]) {
      if (defaults[key] !== true) throw new Error(`${key} default is not true`);
    }
    const relaxed = internals.normalizeSearchPrefs({
      excludeVcsDirs: false,
      excludeNodeModules: false,
      excludeBinary: false,
      noFollowSymlinks: false,
      respectDotIgnore: false,
    });
    for (const key of ["excludeVcsDirs", "excludeNodeModules", "excludeBinary", "noFollowSymlinks", "respectDotIgnore"]) {
      if (relaxed[key] !== false) throw new Error(`${key} did not normalize false`);
    }

    // Both request builders must forward the five flags to the host.
    const captured = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      captured.push(url);
      return new Response('{"type":"done","total":0,"code":0}\n', {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    };
    const flags = {
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      includeHidden: false,
      respectGitignore: true,
      include: "",
      exclude: "",
      excludeVcsDirs: false,
      excludeNodeModules: false,
      excludeBinary: false,
      noFollowSymlinks: false,
      respectDotIgnore: false,
    };
    try {
      await internals.runContentSearch({
        files: {},
        carrier: "s1",
        term: "x",
        requestId: 1,
        controller: new AbortController(),
        workspaceId: internals.regionSource.getSnapshot().workspaceId,
        patchSearch: NOOP,
        prefs: flags,
        isCurrent: () => true,
      });
      await internals.runNameSearch({
        carrier: "s1",
        term: "x",
        requestId: 1,
        controller: new AbortController(),
        workspaceId: internals.regionSource.getSnapshot().workspaceId,
        patchSearch: NOOP,
        prefs: flags,
        isCurrent: () => true,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    if (captured.length !== 2) throw new Error(`expected 2 requests, got ${captured.length}`);
    const expected = {
      excludeVcs: "0",
      excludeNodeModules: "0",
      excludeBinary: "0",
      followSymlinks: "1",
      dotIgnore: "0",
    };
    for (const [index, url] of captured.entries()) {
      const params = new URL(url, "http://localhost").searchParams;
      for (const [key, value] of Object.entries(expected)) {
        if (params.get(key) !== value) {
          throw new Error(`request ${index} ${key}=${params.get(key)} (expected ${value})`);
        }
      }
    }
    filterFlagsOk = true;
    console.log("PASS  filter switches default on and forward to both search modes");
  } catch (error) {
    console.log(`FAIL  filter switches :: ${error && error.message}`);
  }
})();

let externalOpenOk = false;
try {
  const baseTabs = {
    instances: [],
    activeType: "file",
    active: { file: null, changes: null, git: null, tasks: null, terminal: null },
  };
  const path = "E:\\work\\prep\\prep_img.py";
  const first = internals.openExternalInstance(baseTabs, { absolutePath: path, token: "t1", name: "prep_img.py" });
  if (first.instances.length !== 1) throw new Error("the external tab was not created");
  const row = first.instances[0];
  if (row.external !== true || row.path !== path || row.token !== "t1" || first.active.file !== row.key) {
    throw new Error("the external tab shape is wrong");
  }
  const second = internals.openExternalInstance(first, { absolutePath: path, token: "t2", name: "prep_img.py" });
  if (second.instances.length !== 1 || second.instances[0].token !== "t2") {
    throw new Error("re-opening a full path did not refresh the handle in place");
  }
  externalOpenOk = true;
  console.log("PASS  full-path tabs open and deduplicate");
} catch (error) {
  console.log(`FAIL  full-path tab open :: ${error && error.message}`);
}

let autoSaveOk = false;
try {
  const saved = internals.AutoSaveBar({
    t: (key) => key,
    saving: false,
    dirty: false,
    conflict: false,
    saveError: null,
    lastSavedAt: Date.now(),
  });
  const savedJson = JSON.stringify(saved);
  if (savedJson.includes('"button"')) throw new Error("auto-save status still renders a button");
  if (!savedJson.includes("自动保存")) throw new Error("auto-save status text is missing");
  const pending = JSON.stringify(
    internals.AutoSaveBar({ t: (key) => key, saving: false, dirty: true, conflict: false, saveError: null, lastSavedAt: null }),
  );
  if (!pending.includes("等待自动保存")) throw new Error("the pending phase is missing");
  const paused = JSON.stringify(
    internals.AutoSaveBar({ t: (key) => key, saving: false, dirty: true, conflict: true, saveError: null, lastSavedAt: null }),
  );
  if (!paused.includes("自动保存已暂停")) throw new Error("the paused phase is missing");
  autoSaveOk = true;
  console.log("PASS  auto-save bar is status-only (no save/cancel)");
} catch (error) {
  console.log(`FAIL  auto-save bar :: ${error && error.message}`);
}

// A NEW file is empty, and "empty" is a LOADED state: entering the editor on
// it must draw the textarea, not the "reading…" placeholder forever. The
// TextViewer used to treat `draft === ""` as still loading (reported defect).
let emptyEditOk = false;
try {
  base(undefined, { instances: [file("empty.txt")], active: activeFile("empty.txt") });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/workspace-region/fs/stat")) {
      return new Response(JSON.stringify({ ok: true, path: "empty.txt", bytes: 0, mtimeMs: 1700000000000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Promise(NOOP);
  };
  try {
    render();
    // walkActions records handlers with the SAME hook paths the render uses
    // (click()'s path-less convention misses array-indexed component paths).
    const edit = walkActions().find(
      (action) => action.props && action.props["aria-label"] === "编辑" && typeof action.props.onClick === "function",
    );
    if (edit === undefined) throw new Error("the edit button was not found");
    edit.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) }, stopPropagation: NOOP, preventDefault: NOOP });
    await flushAsync();
    await flushAsync();
    const names = render();
    if (!names.includes("SourceEditor")) {
      throw new Error(`an empty file did not open the editor (rendered: ${names.filter((name) => /Source|Viewer|Text/.test(name)).join(",")})`);
    }
    if (names.includes("ViewerState")) throw new Error("an empty file stayed on the reading placeholder");
  } finally {
    globalThis.fetch = originalFetch;
  }
  emptyEditOk = true;
  console.log("PASS  an empty file opens the editor instead of staying on loading");
} catch (error) {
  console.log(`FAIL  empty file edit :: ${error && error.message}`);
}

// Compact mode: a folded chain row stands for every segment, and the TAIL's
// children must stay visible directly under it. The old pass skipped the whole
// subtree, so a file created inside a single-directory chain was unreachable
// from the tree (reported defect). The same row must also toggle the chain.
let compactChainOk = false;
try {
  base();
  internals.treeSource.set({
    ...internals.treeSource.getSnapshot(),
    levels: {
      "": { entries: [{ name: "a", type: "directory" }] },
      a: { entries: [{ name: "b", type: "directory" }] },
      "a/b": { entries: [{ name: "c", type: "directory" }] },
      "a/b/c": { entries: [{ name: "new.txt", type: "file", size: 0 }] },
    },
    expanded: ["", "a", "a/b", "a/b/c"],
  });
  const treeRows = () => collectActions().filter((action) => action.props && action.props.role === "treeitem");
  const findRow = (path) => treeRows().find((action) => action.label === path);
  const clickRow = (action) =>
    action.props.onClick({
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) },
      stopPropagation: NOOP,
      preventDefault: NOOP,
    });
  render();
  // The chain row keeps the HEAD as its identity (path/aria-label) and draws
  // "a/b/c" as its name; the tail's file is a separate row, one level down.
  const chain = findRow("a");
  if (chain === undefined) throw new Error("the compact chain row is missing");
  const file = findRow("a/b/c/new.txt");
  if (file === undefined) throw new Error("the file under the chain tail was hidden");
  if (file.props.style.paddingLeft !== "20px") {
    throw new Error(`the tail's child is not one level under the chain (padding ${file.props.style.paddingLeft})`);
  }
  // Close: the tail drops, the earlier segments stay expanded so the SAME row
  // remains on screen with a closed chevron and no children.
  clickRow(chain);
  let expanded = internals.treeSource.getSnapshot().expanded;
  if (expanded.includes("a/b/c") || !expanded.includes("a/b")) {
    throw new Error(`closing the chain did not keep its head expanded: ${JSON.stringify(expanded)}`);
  }
  render();
  const closed = findRow("a");
  if (closed === undefined) throw new Error("the collapsed chain row vanished");
  if (closed.props["aria-expanded"] !== false) throw new Error("the collapsed chain row is not reported closed");
  if (findRow("a/b/c/new.txt") !== undefined) throw new Error("the closed chain still renders its children");
  // Reopen in ONE click: every segment returns and so does the file.
  clickRow(closed);
  expanded = internals.treeSource.getSnapshot().expanded;
  if (!["a", "a/b", "a/b/c"].every((path) => expanded.includes(path))) {
    throw new Error(`reopening the chain did not expand every segment: ${JSON.stringify(expanded)}`);
  }
  render();
  if (findRow("a/b/c/new.txt") === undefined) throw new Error("reopening the chain did not restore the file");
  compactChainOk = true;
  console.log("PASS  compact chains keep the tail's children and toggle in one click");
} catch (error) {
  console.log(`FAIL  compact chain :: ${error && error.message}`);
}

// The settings sheet is reachable only through the gear in the title row.
let settingsOk = false;
try {
  base();
  render();
  const opened = click((action) => action.label.includes("设置") || /setting/i.test(action.label));
  if (!opened) throw new Error("the settings button was not found in the title row");
  const names = render();
  if (!names.includes("SettingsSheet")) throw new Error("SettingsSheet did not render");
  const controls = collectActions().filter(
    (action) => action.onChange && action.props.type === "checkbox",
  );
  for (const control of controls) {
    try {
      control.onChange({ target: { checked: control.props.checked !== true } });
    } catch (error) {
      throw new Error(`settings control "${control.label}" threw: ${error && error.message}`);
    }
  }
  render();
  settingsOk = true;
  console.log(`PASS  settings sheet opens and ${controls.length} switches toggle`);
} catch (error) {
  console.log(`FAIL  settings sheet :: ${error && error.message}`);
}

// The open-file tab strip can be one row or two. The choice is a global
// preference kept in the column settings, and the strip carries it as a
// `data-rows` attribute so the CSS can wrap the chips onto a second line.
let instRowsOk = false;
try {
  base(undefined, { instances: [file("a.md"), file("b.md")], active: activeFile("a.md") });
  render();
  const stripOf = () => hostElements().find((el) => el.props && el.props.className === "wsr-instbar");
  let strip = stripOf();
  if (strip === undefined) throw new Error("the instance strip did not render");
  if (String(strip.props["data-rows"]) !== "1") {
    throw new Error(`the instance strip does not default to one row: ${strip.props["data-rows"]}`);
  }
  // Open the settings sheet and flip the row count to two.
  const opened = click((action) => action.props && action.props["aria-haspopup"] === "dialog");
  if (!opened) throw new Error("the settings button was not found in the title row");
  render();
  const rowSelect = collectActions().find(
    (action) =>
      action.onChange &&
      action.props &&
      action.props.className === "wsr-setSelect" &&
      (action.props.value === "1" || action.props.value === "2"),
  );
  if (rowSelect === undefined) throw new Error("the tab-strip row count select was not found in the settings");
  rowSelect.onChange({ target: { value: "2" } });
  if (internals.prefsSource.getSnapshot().instRows !== 2) {
    throw new Error(`the row count was not stored: ${internals.prefsSource.getSnapshot().instRows}`);
  }
  // Close the sheet: the strip now wraps onto two rows.
  const closed = click((action) => action.props && action.props.className === "wsr-iconBtn");
  if (!closed) throw new Error("the settings close button was not found");
  render();
  strip = stripOf();
  if (strip === undefined) throw new Error("the instance strip did not render after closing the settings");
  if (String(strip.props["data-rows"]) !== "2") {
    throw new Error(`the instance strip did not switch to two rows: ${strip.props["data-rows"]}`);
  }
  // The flag must actually drive the layout: the two-row rule wraps the chips.
  const wrapRule = /\.wsr-instbar\[data-rows='2'\]\s\.wsr-instscroll\{([^}]*)\}/.exec(source);
  if (wrapRule === null) throw new Error("the two-row CSS rule was not found");
  if (!/flex-wrap:wrap/.test(wrapRule[1])) throw new Error("the two-row rule does not wrap the strip");
  instRowsOk = true;
  console.log("PASS  the open-file tab strip switches between one and two rows from the column settings");
} catch (error) {
  console.log(`FAIL  instance strip rows :: ${error && error.message}`);
}

// Closing the workbench tab types: each type must render from the type bar.
let typeBarOk = false;
try {
  base();
  render();
  const targets = ["changes", "git", "tasks", "terminal", "file"];
  for (const type of targets) {
    const hit = click((action) => action.props && action.props["data-type"] === type);
    if (!hit) throw new Error(`the ${type} tab is missing from the type bar`);
    render();
  }
  typeBarOk = true;
  console.log("PASS  every type tab renders when selected");
} catch (error) {
  console.log(`FAIL  type bar :: ${error && error.message}`);
}

// The integrity gate must never blank the column on a shape assumption: the
// runtime wraps registrations as `{ options }`, and reading only `entry.locale`
// declared the plugin broken five seconds after mount.
let integrityOk = false;
try {
  const NS_VALUE = "workspaceRegion";
  const shapes = [
    { name: "runtime shape (options.locale)", entries: [{ options: { locale: NS_VALUE } }], expectBroken: false },
    { name: "no locale exposed", entries: [{}], expectBroken: false },
    { name: "empty seat", entries: [], expectBroken: true },
    { name: "foreign occupant", entries: [{ options: { locale: "other-plugin" } }], expectBroken: true },
  ];
  for (const shape of shapes) {
    internals.regionSource.set({
      ...internals.regionSource.getSnapshot(),
      broken: false,
      forkPresent: true,
    });
    const ctx = {
      slots: { entries: (seat) => (seat === "workspacebar" ? shape.entries : []) },
    };
    internals.checkIntegrity(ctx, { assertOwnership: true });
    const broken = internals.regionSource.getSnapshot().broken === true;
    if (broken !== shape.expectBroken) {
      throw new Error(`${shape.name}: broken=${broken}, expected ${shape.expectBroken}`);
    }
  }
  integrityOk = true;
  console.log(`PASS  integrity gate tolerates ${shapes.length} entry shapes`);
} catch (error) {
  console.log(`FAIL  integrity gate :: ${error && error.message}`);
}

/* ------------------------------------------------------------------ *
 * Drag / drop model                                                    *
 * ------------------------------------------------------------------ */

// The reported defect: dragging a tab into the content area never created a
// split (it replaced the pane, which read as "dragging only switches tabs"),
// and the empty content area refused the drop whenever the tree tab was active.
let dropOk = false;
try {
  // Panes hold instance keys (strings); null marks an empty pane.
  const paneOf = (keys) => keys.slice();
  const emptyTabs = { ...internals.tabsSource.getSnapshot(), instances: [], panes: [], paneCols: [], activePane: 0 };

  // 1. Dropping onto an EMPTY area just opens the tab in the single pane.
  const one = internals.dropIntoPane(emptyTabs, 0, "f:a.md");
  if (one.panes.length !== 1) throw new Error(`empty area: panes=${one.panes.length}`);
  if (one.panes[0] !== "f:a.md") throw new Error("empty area: wrong pane content");

  // 2. Dropping a DIFFERENT tab on the single pane SPLITS it.
  const single = { ...emptyTabs, panes: paneOf(["f:a.md"]), paneCols: [], activePane: 0 };
  const split = internals.dropIntoPane(single, 0, "f:b.md");
  if (split.panes.length !== 2) throw new Error(`single pane drop: panes=${split.panes.length} (expected a split)`);
  if (split.panes[0] !== "f:a.md" || split.panes[1] !== "f:b.md") {
    throw new Error(`single pane drop order: ${JSON.stringify(split.panes)}`);
  }
  if (split.paneCols.length !== 2) throw new Error("single pane drop: paneCols not recomputed");
  if (split.activePane !== 1) throw new Error("single pane drop: dropped pane not focused");

  // 3. Dropping the tab that is already there must NOT split.
  const same = internals.dropIntoPane(single, 0, "f:a.md");
  if (same.panes.length !== 1) throw new Error("re-dropping the same tab split the area");

  // 3b. The REAL unsplit state: normalization leaves `panes` as [null] while
  //     the content area displays `active.file`. A drop must split around the
  //     visible tab (the old helper treated the empty slot as "nothing open",
  //     so dragging only switched tabs — the reported defect).
  const visible = {
    ...emptyTabs,
    instances: [
      { key: "f:a.md", type: "file", kind: "file", path: "a.md", name: "a.md" },
      { key: "f:b.md", type: "file", kind: "file", path: "b.md", name: "b.md" },
    ],
    panes: [null],
    paneCols: [],
    activePane: 0,
    active: { file: "f:a.md", changes: null, git: null, tasks: null, terminal: null },
  };
  const natural = internals.dropIntoPane(visible, 0, "f:b.md");
  if (natural.panes.length !== 2) {
    throw new Error(`natural single pane drop: panes=${JSON.stringify(natural.panes)} (expected a split)`);
  }
  if (natural.panes[0] !== "f:a.md" || natural.panes[1] !== "f:b.md") {
    throw new Error(`natural single pane drop order: ${JSON.stringify(natural.panes)}`);
  }
  // 3c. A drop on the LEFT edge creates the new pane BEFORE the visible one.
  const leftDrop = internals.dropIntoPane(visible, 0, "f:b.md", { side: "left" });
  if (leftDrop.panes[0] !== "f:b.md" || leftDrop.panes[1] !== "f:a.md") {
    throw new Error(`left-edge drop order: ${JSON.stringify(leftDrop.panes)}`);
  }
  if (leftDrop.activePane !== 0) throw new Error("left-edge drop: dropped pane not focused");

  // 3d. The real component path: dropping on the UNSPLIT content pane must
  //     preserve the tab captured before activation and honour the pointer
  //     side (left third => new pane first). Keys use the REAL `file:` prefix:
  //     the old `startsWith("file:")` OS-URI guard silently rejected every
  //     file-tab drag (the reported defect; `f:` fixtures missed it).
  base(undefined, {
    instances: [
      { key: "file:a.txt", type: "file", kind: "file", path: "a.txt", name: "a.txt" },
      { key: "file:b.txt", type: "file", kind: "file", path: "b.txt", name: "b.txt" },
    ],
    panes: [null],
    paneCols: [],
    activePane: 0,
    active: { file: "file:a.txt", changes: null, git: null, tasks: null, terminal: null },
  });
  render();
  lastCommit = null;
  const unsplitZone = collectActions().find(
    (action) =>
      typeof action.onDrop === "function" &&
      String(action.props.className || "") === "wsr-filecontentPane" &&
      action.props["data-pane-index"] === 0,
  );
  if (!unsplitZone) throw new Error("no unsplit content-pane drop zone found");
  unsplitZone.onDrop({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    clientX: 5,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 100 }) },
    dataTransfer: {
      getData: (type) => (type === "application/x-wsr-tab" ? "file:b.txt" : ""),
      dropEffect: "move",
    },
  });
  if (lastCommit === null) throw new Error("unsplit content drop did not commit");
  if (!Array.isArray(lastCommit.panes) || lastCommit.panes.length !== 2) {
    throw new Error(`unsplit content drop committed ${JSON.stringify(lastCommit.panes)} (expected 2 panes)`);
  }
  if (lastCommit.panes[0] !== "file:b.txt" || lastCommit.panes[1] !== "file:a.txt") {
    throw new Error(`unsplit left drop order: ${JSON.stringify(lastCommit.panes)}`);
  }
  // The drop created CONTENT panes only: the tree pane's own switch must not
  // flip (dragging a tab revealing the tree was the reported coupling).
  if (lastCommit.layout !== "stacked") {
    throw new Error(`a content drop changed the tree pane layout=${lastCommit.layout}`);
  }

  // 4. On a real split, dropping replaces the target pane and keeps the widths.
  const real = { ...emptyTabs, panes: paneOf(["f:a.md", "f:b.md"]), paneCols: [0.3, 0.7], activePane: 0 };
  const replaced = internals.dropIntoPane(real, 0, "f:c.md");
  if (replaced.panes.length !== 2) throw new Error("replace: pane count changed");
  if (replaced.panes[0] !== "f:c.md") throw new Error("replace: wrong pane replaced");
  if (Math.abs(replaced.paneCols[0] - 0.3) > 1e-9) throw new Error("replace: widths were reset");

  // 5. The full-width tree body must accept a tab dropped while the TREE is
  //    active (the state the user is in while browsing files). The body took
  //    over the old empty-content-pane drop target so the tree can occupy the
  //    whole width without losing drag-to-split.
  base(undefined, {
    // The TREE tab is active: this is the state the user is in while
    // browsing files, and the state in which the old guard refused drops.
    instances: [
      { key: "tree", type: "file", kind: "tree", path: "", name: "Files", cursorLine: 1, unread: false },
      { key: "f:a.md", type: "file", path: "a.md", name: "a.md" },
    ],
    panes: paneOf(["f:a.md"]),
    paneCols: [],
    activePane: 0,
    active: { file: "tree", changes: null, git: null, tasks: null, terminal: null },
  });
  render();
  lastCommit = null;
  // The drop only happens if dragover calls preventDefault. This is the
  // contract the "tree tab is active" guard used to break silently.
  const overZone = collectActions().find(
    (action) => action.onDragOver && String(action.props.className || "").includes("wsr-filebody"),
  );
  if (!overZone) throw new Error("no file-body dragover zone found");
  let prevented = false;
  overZone.onDragOver({
    preventDefault: () => { prevented = true; },
    dataTransfer: { dropEffect: "" },
  });
  if (!prevented) throw new Error("dragover did not preventDefault: the drop would be refused");
  const dropZone = collectActions().find(
    (action) => action.onDrop && String(action.props.className || "").includes("wsr-filebody"),
  );
  if (!dropZone) throw new Error("no file-body drop zone found");
  dropZone.onDrop({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    dataTransfer: {
      getData: (type) => (type === "application/x-wsr-tab" ? "f:b.md" : ""),
      dropEffect: "move",
    },
  });
  if (lastCommit === null) throw new Error("the drop did not commit anything");
  if (!Array.isArray(lastCommit.panes) || lastCommit.panes.length !== 2) {
    throw new Error(`drop committed ${JSON.stringify(lastCommit.panes)} (expected 2 panes)`);
  }
  if (lastCommit.layout !== "stacked") {
    throw new Error(`a content drop changed the tree pane layout=${lastCommit.layout}`);
  }

  dropOk = true;
  console.log("PASS  drag/drop creates and replaces panes correctly");
} catch (error) {
  console.log(`FAIL  drag/drop :: ${error && error.message}`);
}

/* ------------------------------------------------------------------ *
 * Inline creation, row context menu and closing the split             *
 * ------------------------------------------------------------------ */

const TREE_LEVELS = {
  "": {
    entries: [
      { name: "a.md", type: "file", size: 10 },
      { name: "b.txt", type: "file", size: 12 },
      { name: "src", type: "directory" },
    ],
  },
};

/** The creator input(s) currently mounted. */
const creatorInputs = () =>
  collectActions().filter(
    (action) => action.props && action.props.className === "wsr-rowInput" && typeof action.onChange === "function",
  );

// The reported defect: clicking the toolbar "new file" at the ROOT rendered a
// pending row for every visible row. It must render exactly one, and clicking
// away (blur) must cancel instead of leaving an empty creator forever.
let creatorOk = false;
try {
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  render();
  if (
    !click(
      (action) =>
        action.props &&
        (action.props["aria-label"] === "新建文件" || action.props["aria-label"] === "file.new.file"),
    )
  ) {
    throw new Error("the new-file toolbar button was not found");
  }
  render();
  let inputs = creatorInputs();
  if (inputs.length !== 1) throw new Error(`root creation rendered ${inputs.length} creator(s), expected 1`);
  const blur = collectActions().find(
    (action) => action.props && action.props.className === "wsr-rowInput" && typeof action.onBlur === "function",
  );
  if (!blur) throw new Error("the creator input has no blur handler");
  blur.onBlur();
  render();
  inputs = creatorInputs();
  if (inputs.length !== 0) throw new Error(`blur left ${inputs.length} pending creator(s)`);

  // Right-click a directory → "New file" must create INSIDE that directory,
  // even though setTargetDir and startCreate run in the same click.
  const dirRow = collectActions().find(
    (action) => action.props && action.props.title === "src" && typeof action.props.onContextMenu === "function",
  );
  if (!dirRow) throw new Error("the directory row has no context-menu handler");
  dirRow.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  render();
  if (
    !click(
      (action) =>
        action.props &&
        action.props.role === "menuitem" &&
        (action.props.children === "新建文件" || action.props.children === "file.new.file"),
    )
  ) {
    throw new Error("the directory menu has no new-file item");
  }
  render();
  inputs = creatorInputs();
  if (inputs.length !== 1) throw new Error(`directory creation rendered ${inputs.length} creator(s), expected 1`);
  if (!String(inputs[0].props["aria-label"] || "").includes("src")) {
    throw new Error(`directory creation targeted another directory: ${inputs[0].props["aria-label"]}`);
  }
  creatorOk = true;
  console.log("PASS  inline creation is single, targets the clicked directory, and blur cancels it");
} catch (error) {
  console.log(`FAIL  inline creation :: ${error && error.message}`);
}

// Right-clicking a row must open the interaction menu (it used to be defined
// but never mounted, so only the selection strip was reachable).
let menuOk = false;
try {
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  render();
  const row = collectActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (!row) throw new Error("the file row has no context-menu handler");
  row.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  const names = render();
  if (!names.includes("WsrMenu")) throw new Error("the row context menu did not render");
  const labels = collectActions()
    .filter((action) => action.props && action.props.role === "menuitem")
    .map((action) => action.props.children);
  if (!labels.includes("打开") && !labels.includes("file.open")) {
    throw new Error(`the row menu is missing "Open": ${JSON.stringify(labels)}`);
  }
  if (!labels.includes("重命名") && !labels.includes("file.rename")) {
    throw new Error(`the row menu is missing "Rename": ${JSON.stringify(labels)}`);
  }
  menuOk = true;
  console.log("PASS  right-clicking a tree row opens the interaction menu");
} catch (error) {
  console.log(`FAIL  row context menu :: ${error && error.message}`);
}

// Native file actions moved from remote.session.openWorkspacePath to
// remote.desktopFiles.open in DSH v0.2.3-alpha.3. The old name is gone in
// 0.3.0, so "Reveal in file manager" silently hit its unavailable guard.
// Drive the REAL row menu → reveal action and assert the new namespace,
// payload and Remote-result unwrapping (the guard-only failure was invisible
// to render assertions and node --check).
let desktopRevealOk = false;
try {
  const calls = [];
  fakeDesktopFiles = {
    async open(request) {
      calls.push(request);
      return { ok: true, value: { opened: true } };
    },
    async applications() {
      return { ok: true, value: [] };
    },
  };
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  render();
  const row = collectActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (!row) throw new Error("the file row has no context-menu handler");
  row.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  render();
  const revealItem = collectActions().find(
    (action) =>
      action.props &&
      action.props.role === "menuitem" &&
      (action.props.children === "在文件管理器中显示" || action.props.children === "file.reveal"),
  );
  if (!revealItem) throw new Error("the row menu is missing Reveal in file manager");
  revealItem.onClick({ preventDefault: NOOP, stopPropagation: NOOP });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (calls.length !== 1) throw new Error(`desktopFiles.open was called ${calls.length} time(s), expected 1`);
  if (calls[0].action !== "reveal") throw new Error(`reveal action missing: ${JSON.stringify(calls[0])}`);
  if (calls[0].path !== "F:\\demo/a.md") throw new Error(`unexpected host path: ${calls[0].path}`);
  desktopRevealOk = true;
  console.log("PASS  reveal opens through desktopFiles with a resolved host path");
} catch (error) {
  console.log(`FAIL  desktop reveal :: ${error && error.message}`);
} finally {
  fakeDesktopFiles = undefined;
}

/* ------------------------------------------------------------------ *
 * Tortoise submenus (tree rows and open-tab chips)                    *
 * ------------------------------------------------------------------ */

const menuLabels = () =>
  walkActions()
    .filter((action) => action.props && action.props.role === "menuitem")
    .map((action) => (Array.isArray(action.props.children) ? action.props.children[0] : action.props.children));

const menuParent = (label) =>
  walkActions().find(
    (action) =>
      action.props &&
      action.props.role === "menuitem" &&
      Array.isArray(action.props.children) &&
      action.props.children[0] === label,
  );

let tortoiseMenuOk = false;
try {
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  internals.gitSource.set({
    loading: false,
    status: { isRepo: true, vcs: "git", entries: [] },
    error: undefined,
  });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: true, commands: ["commit"] },
    git: { available: true, commands: ["commit", "sync", "pull", "push", "fetch", "log", "diff", "revert"] },
  });
  const row = walkActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (!row) throw new Error("the file row has no context-menu handler");
  // Seed AFTER the first render: the boot effect clears the probe cache.
  internals.vcsRepoCache.set("s1|", { at: Date.now(), value: { vcs: "git", root: "F:\\demo" } });
  row.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!menuLabels().includes("TortoiseGit")) throw new Error("the tree menu is missing TortoiseGit");
  if (!menuLabels().includes("TortoiseSVN")) throw new Error("the tree menu is missing TortoiseSVN");
  const svnEntry = menuParent("TortoiseSVN");
  if (!svnEntry || svnEntry.props.disabled !== true) throw new Error("TortoiseSVN is not disabled in a Git workspace");
  const gitEntry = menuParent("TortoiseGit");
  if (!gitEntry) throw new Error("the TortoiseGit entry was not collected");
  gitEntry.props.onClick({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    currentTarget: { getBoundingClientRect: () => ({ left: 10, right: 200, top: 30, bottom: 58 }) },
  });
  for (const label of ["提交…", "同步…", "拉取…", "推送…", "获取…"]) {
    if (!menuLabels().includes(label)) throw new Error(`the TortoiseGit submenu is missing "${label}": ${JSON.stringify(menuLabels())}`);
  }
  // The catalog is a tree: History / Changes are nested groups.
  const history = menuParent("历史");
  if (!history) throw new Error("the TortoiseGit submenu is missing the History group");
  history.props.onClick({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    currentTarget: { getBoundingClientRect: () => ({ left: 210, right: 400, top: 60, bottom: 88 }) },
  });
  if (!menuLabels().includes("显示日志")) throw new Error("the History group did not reveal Show log");
  const changes = menuParent("改动");
  if (!changes) throw new Error("the TortoiseGit submenu is missing the Changes group");
  changes.props.onClick({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    currentTarget: { getBoundingClientRect: () => ({ left: 210, right: 400, top: 90, bottom: 118 }) },
  });
  for (const label of ["比较差异", "还原…"]) {
    if (!menuLabels().includes(label)) throw new Error(`the Changes group is missing "${label}": ${JSON.stringify(menuLabels())}`);
  }
  // Hidden commands are subtractive and disappear without closing the menu.
  internals.prefsSource.set({
    ...internals.prefsSource.getSnapshot(),
    tortoise: { enabled: true, hidden: { svn: [], git: ["diff"] } },
  });
  if (menuLabels().includes("比较差异")) throw new Error("a hidden Tortoise command is still rendered");

  // A non-repository workspace has no tool entries at all.
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  internals.gitSource.set({ loading: false, status: { isRepo: false, vcs: "none", entries: [] }, error: undefined });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: false, commands: [] },
    git: { available: true, commands: ["commit"] },
  });
  const plainRow = walkActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (!plainRow) throw new Error("the non-repo file row has no context-menu handler");
  internals.vcsRepoCache.set("s1|", { at: Date.now(), value: { vcs: null, root: "" } });
  plainRow.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (menuLabels().includes("TortoiseGit")) throw new Error("a non-repository workspace rendered a Tortoise entry");
  tortoiseMenuOk = true;
  console.log("PASS  Tortoise tool submenus gate on repo/tool, mirror commands, and honor hidden commands");
} catch (error) {
  console.log(`FAIL  Tortoise tree menu :: ${error && error.message}`);
}

let tortoiseTabOk = false;
try {
  base(undefined, { instances: [file("a.md")], active: activeFile("a.md") });
  internals.gitSource.set({
    loading: false,
    status: { isRepo: true, vcs: "git", entries: [] },
    error: undefined,
  });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: false, commands: [] },
    git: { available: true, commands: ["commit", "sync", "pull", "push", "fetch", "log", "diff", "revert"] },
  });
  const chip = walkActions().find(
    (action) => action.props && action.props.role === "tab" && action.props.className === "wsr-inst",
  );
  if (!chip) throw new Error("the open file tab chip was not found");
  internals.vcsRepoCache.set("s1|", { at: Date.now(), value: { vcs: "git", root: "F:\\demo" } });
  chip.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!menuLabels().includes("TortoiseGit")) throw new Error("the tab menu is missing TortoiseGit");
  const gitEntry = menuParent("TortoiseGit");
  if (!gitEntry) throw new Error("the tab's TortoiseGit entry was not collected");
  gitEntry.props.onClick({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    currentTarget: { getBoundingClientRect: () => ({ left: 10, right: 200, top: 30, bottom: 58 }) },
  });
  for (const label of ["提交…", "同步…", "拉取…", "推送…", "获取…"]) {
    if (!menuLabels().includes(label)) throw new Error(`the tab's TortoiseGit submenu is missing "${label}": ${JSON.stringify(menuLabels())}`);
  }
  const changes = menuParent("改动");
  if (!changes) throw new Error("the tab's TortoiseGit submenu is missing the Changes group");
  changes.props.onClick({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    currentTarget: { getBoundingClientRect: () => ({ left: 210, right: 400, top: 60, bottom: 88 }) },
  });
  for (const label of ["比较差异", "还原…"]) {
    if (!menuLabels().includes(label)) throw new Error(`the tab's Changes group is missing "${label}": ${JSON.stringify(menuLabels())}`);
  }
  tortoiseTabOk = true;
  console.log("PASS  open-file tab menus expose the same TortoiseGit command tree");
} catch (error) {
  console.log(`FAIL  Tortoise tab menu :: ${error && error.message}`);
}

// Full-path external tabs probe by their host token (not a workspace dir),
// and changes-tab chips carry a workspace-relative file path too.
let tortoiseTabExtraOk = false;
try {
  const ext = externalFile("F:\\outside\\a.ts");
  base(undefined, { instances: [file("a.md"), ext], active: activeFile("F:\\outside\\a.ts", "ext:") });
  internals.gitSource.set({ loading: false, status: { isRepo: false, vcs: "none", entries: [] }, error: undefined });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: true, commands: ["commit"] },
    git: { available: true, commands: ["commit", "log", "diff"] },
  });
  const extChip = walkActions().find(
    (action) => action.props && action.props.role === "tab" && action.props.className === "wsr-inst" && action.props.key === ext.key,
  );
  if (!extChip) throw new Error("the external file tab chip was not found");
  internals.vcsRepoCache.set("token:token", { at: Date.now(), value: { vcs: "git", root: "F:\\outside" } });
  extChip.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!menuLabels().includes("TortoiseGit")) throw new Error("the external tab menu is missing TortoiseGit");
  const extGitEntry = menuParent("TortoiseGit");
  if (!extGitEntry) throw new Error("the external tab's TortoiseGit entry was not collected");
  if (extGitEntry.props.disabled === true) throw new Error("TortoiseGit is disabled on the external Git tab");
  if (!menuParent("TortoiseSVN")) throw new Error("the external tab menu is missing TortoiseSVN");
  // Launching from an external tab must send its token, never the abs path.
  extGitEntry.props.onClick({
    preventDefault: NOOP,
    stopPropagation: NOOP,
    currentTarget: { getBoundingClientRect: () => ({ left: 10, right: 200, top: 30, bottom: 58 }) },
  });
  const launchCalls = [];
  const savedFetchForLaunch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    launchCalls.push({ url: String(url), body: init && typeof init.body === "string" ? JSON.parse(init.body) : null });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  try {
    const commitItem = walkActions().find(
      (action) => action.props && action.props.role === "menuitem" && action.props.children === "提交…",
    );
    if (!commitItem) throw new Error("the external tab's TortoiseGit submenu is missing 提交…");
    commitItem.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.fetch = savedFetchForLaunch;
  }
  const launchCall = launchCalls.find((entry) => entry.url.includes("/vcs/launch"));
  if (!launchCall) throw new Error("clicking the external tab's Tortoise command did not call /vcs/launch");
  if (launchCall.body.token !== "token" || "path" in launchCall.body) {
    throw new Error(`external tab launch did not use its token: ${JSON.stringify(launchCall.body)}`);
  }

  const changesRow = { key: "changes:src/x.ts", type: "changes", path: "src/x.ts", name: "x.ts" };
  base(undefined, {
    activeType: "changes",
    instances: [changesRow],
    active: { file: null, changes: changesRow.key, git: null, tasks: null, terminal: null },
  });
  internals.gitSource.set({ loading: false, status: { isRepo: true, vcs: "git", entries: [] }, error: undefined });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: true, commands: ["commit"] },
    git: { available: true, commands: ["commit", "log", "diff"] },
  });
  const changesChip = walkActions().find(
    (action) => action.props && action.props.role === "tab" && action.props.className === "wsr-inst" && action.props.key === changesRow.key,
  );
  if (!changesChip) throw new Error("the changes tab chip was not found");
  internals.vcsRepoCache.set("s1|src", { at: Date.now(), value: { vcs: "svn", root: "F:\\demo\\src" } });
  changesChip.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!menuLabels().includes("TortoiseSVN")) throw new Error("the changes tab menu is missing TortoiseSVN");
  if (menuParent("TortoiseSVN").props.disabled === true) throw new Error("TortoiseSVN is disabled on the changes SVN tab");
  tortoiseTabExtraOk = true;
  console.log("PASS  external-path and changes tab menus expose Tortoise operations");
} catch (error) {
  console.log(`FAIL  Tortoise tab menu (external/changes) :: ${error && error.message}`);
}

// The tool entry must follow the NEAREST repository of the clicked target,
// not the workspace root: a nested SVN in a Git workspace enables TortoiseSVN
// and disables TortoiseGit; a nested Git in a non-repo workspace appears too.
let tortoiseNestedOk = false;
try {
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  internals.gitSource.set({
    loading: false,
    status: { isRepo: true, vcs: "git", entries: [] },
    error: undefined,
  });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: true, commands: ["commit", "update"] },
    git: { available: true, commands: ["commit", "sync"] },
  });
  const row = walkActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (!row) throw new Error("the nested file row has no context-menu handler");
  internals.vcsRepoCache.set("s1|", { at: Date.now(), value: { vcs: "svn", root: "F:\\demo\\nested" } });
  row.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const svnEntry = menuParent("TortoiseSVN");
  const gitEntry = menuParent("TortoiseGit");
  if (!svnEntry) throw new Error("the nested SVN target is missing TortoiseSVN");
  if (svnEntry.props.disabled === true) throw new Error("TortoiseSVN is disabled for a nested SVN target");
  if (!gitEntry) throw new Error("the installed TortoiseGit entry is missing");
  if (gitEntry.props.disabled !== true) throw new Error("TortoiseGit is enabled for a nested SVN target");

  // Root has no repository at all, but the target is inside a nested Git repo.
  base();
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: TREE_LEVELS, expanded: [] });
  internals.gitSource.set({ loading: false, status: { isRepo: false, vcs: "none", entries: [] }, error: undefined });
  internals.vcsToolsSource.set({
    loaded: true,
    svn: { available: false, commands: [] },
    git: { available: true, commands: ["commit"] },
  });
  const nestedRow = walkActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (!nestedRow) throw new Error("the nested-git row has no context-menu handler");
  internals.vcsRepoCache.set("s1|", { at: Date.now(), value: { vcs: "git", root: "F:\\demo\\nested" } });
  nestedRow.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const nestedGit = menuParent("TortoiseGit");
  if (!nestedGit) throw new Error("a nested Git repo was not recognized under a non-repo root");
  if (nestedGit.props.disabled === true) throw new Error("TortoiseGit is disabled for a nested Git target");
  tortoiseNestedOk = true;
  console.log("PASS  the Tortoise entry follows the nearest repository of the clicked target");
} catch (error) {
  console.log(`FAIL  Tortoise nested repo :: ${error && error.message}`);
}

// Pane bookkeeping must never touch the tree pane. Growing or shrinking a
// split changes only `panes` / `paneCols`; the tree visibility is the user's
// switch to operate (a split may legitimately live with the tree hidden).
let paneLayoutOk = false;
try {
  const treeRow = { key: "tree", type: "file", kind: "tree", path: "", name: "Files", cursorLine: 1, unread: false };
  const splitTabs = {
    ...internals.tabsSource.getSnapshot(),
    instances: [treeRow, file("a.md"), file("b.md")],
    layout: "side",
    panes: ["f:a.md", "f:b.md"],
    paneCols: [0.5, 0.5],
    active: { file: "f:a.md", changes: null, git: null, tasks: null, terminal: null },
  };
  const shrunk = internals.withPanes(splitTabs, ["f:a.md"], 0);
  if (shrunk.layout !== "side") throw new Error(`shrinking the split changed the tree layout=${shrunk.layout}`);
  if (shrunk.panes.length !== 1) throw new Error("shrinking did not leave one pane");
  const hidden = { ...splitTabs, layout: "stacked" };
  const grown = internals.withPanes(hidden, ["f:a.md", "f:b.md", "tree"], 2);
  if (grown.layout !== "stacked") throw new Error(`growing the split changed the hidden tree layout=${grown.layout}`);
  if (grown.panes.length !== 3) throw new Error("growing did not add a pane");
  paneLayoutOk = true;
  console.log("PASS  pane count changes leave the tree pane alone");
} catch (error) {
  console.log(`FAIL  pane layout :: ${error && error.message}`);
}

// The toolbar layout control is ONE switch for the TREE PANE, not a menu and
// not a split control: its pressed face is the tree's own `layout` state, and
// toggling it must leave the content panes untouched. A search that yields
// results while the tree pane is closed re-opens that pane (the results live
// there), even when a content split is already open.
let layoutSwitchOk = false;
try {
  base(undefined, {
    instances: [file("a.md")],
    active: activeFile("a.md"),
    layout: "stacked",
    panes: [null],
  });
  render();
  const layoutButton = () =>
    collectActions().find((action) => action.props && action.props["aria-label"] === "切换文件树侧栏");
  const unpressed = layoutButton();
  if (!unpressed) throw new Error("the layout switch button was not found");
  if (unpressed.props["aria-pressed"] !== false) throw new Error("the switch started pressed with the tree closed");
  lastCommit = null;
  unpressed.onClick({});
  if (lastCommit === null || lastCommit.layout !== "side") {
    throw new Error("the switch did not open the tree pane");
  }
  internals.tabsSource.set(lastCommit);
  render();
  const pressed = layoutButton();
  if (!pressed || pressed.props["aria-pressed"] !== true) throw new Error("the switch did not show its pressed face");
  lastCommit = null;
  pressed.onClick({});
  if (lastCommit === null || lastCommit.layout !== "stacked") {
    throw new Error("the switch did not close the tree pane");
  }
  if (lastCommit.active.file !== "f:a.md") {
    throw new Error(`closing the tree changed the active tab to ${lastCommit.active.file}`);
  }

  // A split that is open while the tree pane is hidden: the switch stays
  // unpressed (it tracks the tree only) and flipping it must keep BOTH panes.
  base(undefined, {
    instances: [file("a.md"), file("b.md")],
    active: activeFile("a.md"),
    layout: "stacked",
    panes: [pane("a.md"), pane("b.md")],
    paneCols: [0.5, 0.5],
  });
  render();
  const splitHiddenSwitch = layoutButton();
  if (!splitHiddenSwitch) throw new Error("the layout switch button was not found with a split open");
  if (splitHiddenSwitch.props["aria-pressed"] !== false) {
    throw new Error("the split alone pressed the tree switch");
  }
  lastCommit = null;
  splitHiddenSwitch.onClick({});
  if (lastCommit === null || lastCommit.layout !== "side") {
    throw new Error("the switch did not reveal the tree next to the split");
  }
  if (!Array.isArray(lastCommit.panes) || lastCommit.panes.length !== 2) {
    throw new Error("showing the tree closed the content split");
  }
  internals.tabsSource.set(lastCommit);
  render();
  lastCommit = null;
  layoutButton().onClick({});
  if (lastCommit === null || lastCommit.layout !== "stacked") {
    throw new Error("the switch did not hide the tree again");
  }
  if (!Array.isArray(lastCommit.panes) || lastCommit.panes.length !== 2) {
    throw new Error("hiding the tree closed the content split");
  }

  // A user-started search whose results arrive must re-open the hidden tree,
  // even while a content split is open (tree and panes are independent).
  base(undefined, {
    instances: [file("a.md"), file("b.md")],
    active: activeFile("a.md"),
    layout: "stacked",
    panes: [pane("a.md"), pane("b.md")],
    paneCols: [0.5, 0.5],
  });
  render();
  const searchInput = walkActions().find(
    (action) => action.props && action.props.className === "wsr-filebarInput",
  );
  if (!searchInput) throw new Error("the search input was not found");
  searchInput.props.onChange({ target: { value: "needle" } });
  const beforeSearch = internals.tabsSource.getSnapshot();
  internals.tabsSource.set({
    ...beforeSearch,
    search: {
      ...beforeSearch.search,
      query: "needle",
      mode: "name",
      matches: [{ path: "a.md", name: "a.md" }],
      groups: [],
      state: "done",
      running: false,
    },
  });
  lastCommit = null;
  render();
  if (lastCommit === null || lastCommit.layout !== "side") {
    throw new Error("search results did not re-open the hidden tree pane");
  }
  if (!Array.isArray(lastCommit.panes) || lastCommit.panes.length !== 2) {
    throw new Error("search re-opening the tree closed the content split");
  }
  // A query without hits must not change the tree pane or the split.
  base(undefined, {
    instances: [file("a.md"), file("b.md")],
    active: activeFile("a.md"),
    layout: "stacked",
    panes: [pane("a.md"), pane("b.md")],
    paneCols: [0.5, 0.5],
  });
  render();
  const emptyInput = walkActions().find(
    (action) => action.props && action.props.className === "wsr-filebarInput",
  );
  emptyInput.props.onChange({ target: { value: "nothing-matches" } });
  const noHits = internals.tabsSource.getSnapshot();
  internals.tabsSource.set({
    ...noHits,
    search: { ...noHits.search, query: "nothing-matches", mode: "name", matches: [], groups: [], state: "done", running: false },
  });
  lastCommit = null;
  render();
  if (lastCommit !== null && (lastCommit.layout !== "stacked" || lastCommit.panes.length !== 2)) {
    throw new Error("an empty search result changed the layout");
  }
  layoutSwitchOk = true;
  console.log("PASS  the tree switch is independent of the content split");
} catch (error) {
  console.log(`FAIL  layout switch :: ${error && error.message}`);
}

// Opening the tree while a FILE tab is in front lands the tree on that file:
// every ancestor directory of the active file opens so its row is drawn, a
// root-level file opens nothing, external tabs have no tree position, and
// closing the tree leaves the expansion set alone.
let treeRevealOk = false;
try {
  const nestedLevels = {
    "": { entries: [{ name: "src", type: "directory" }, { name: "readme.md", type: "file", size: 8 }] },
    src: { entries: [{ name: "components", type: "directory" }, { name: "main.ts", type: "file", size: 8 }] },
    "src/components": { entries: [{ name: "Deep.tsx", type: "file", size: 8 }] },
  };
  base(undefined, {
    instances: [file("src/components/Deep.tsx")],
    active: activeFile("src/components/Deep.tsx"),
    layout: "stacked",
    panes: [null],
  });
  internals.treeSource.set({
    ...internals.treeSource.getSnapshot(),
    levels: nestedLevels,
    expanded: ["other"],
  });
  render();
  const treeSwitch = () =>
    collectActions().find((action) => action.props && action.props["aria-label"] === "切换文件树侧栏");
  const openTree = treeSwitch();
  if (!openTree) throw new Error("the layout switch button was not found for a nested file");
  lastCommit = null;
  openTree.onClick({});
  if (lastCommit === null || lastCommit.layout !== "side") throw new Error("the switch did not open the tree");
  internals.tabsSource.set(lastCommit);
  let expanded = internals.treeSource.getSnapshot().expanded;
  for (const dir of ["src", "src/components"]) {
    if (!expanded.includes(dir)) {
      throw new Error(`opening the tree did not expand the active file's directory ${dir}: ${JSON.stringify(expanded)}`);
    }
  }
  if (!expanded.includes("other")) {
    throw new Error(`opening the tree dropped an unrelated expanded directory: ${JSON.stringify(expanded)}`);
  }
  render();
  // The creator row follows the revealed directory, not the old browse target.
  const newFileButton = collectActions().find(
    (action) => action.props && action.props["aria-label"] === "新建文件",
  );
  if (!newFileButton) throw new Error("the new-file button was not found");
  newFileButton.onClick({});
  render();
  const creator = collectActions().find(
    (action) => action.props && action.props.className === "wsr-rowInput" && typeof action.onChange === "function",
  );
  if (!creator || !String(creator.props["aria-label"] || "").includes("src/components")) {
    throw new Error(`creation did not follow the active file's directory: ${creator && creator.props["aria-label"]}`);
  }
  // Closing the tree must not change the expansion set.
  const collapseButton = treeSwitch();
  if (!collapseButton) throw new Error("the layout switch disappeared while the tree was open");
  expanded = internals.treeSource.getSnapshot().expanded.slice();
  lastCommit = null;
  collapseButton.onClick({});
  if (lastCommit === null || lastCommit.layout !== "stacked") throw new Error("the switch did not close the tree");
  internals.tabsSource.set(lastCommit);
  const afterClose = internals.treeSource.getSnapshot().expanded;
  if (JSON.stringify(afterClose) !== JSON.stringify(expanded)) {
    throw new Error("closing the tree changed the expanded directories");
  }
  render();

  // A root-level file expands nothing; an external tab has no tree position.
  base(undefined, {
    instances: [file("readme.md")],
    active: activeFile("readme.md"),
    layout: "stacked",
    panes: [null],
  });
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: nestedLevels, expanded: [] });
  render();
  lastCommit = null;
  treeSwitch().onClick({});
  if (lastCommit === null || lastCommit.layout !== "side") throw new Error("the switch did not open the tree for a root file");
  const rootExpanded = internals.treeSource.getSnapshot().expanded;
  if (!Array.isArray(rootExpanded) || rootExpanded.length !== 0) {
    throw new Error(`a root-level file expanded directories: ${JSON.stringify(rootExpanded)}`);
  }
  render();
  base(undefined, {
    instances: [externalFile("F:\\outside\\a.ts")],
    active: activeFile("F:\\outside\\a.ts", "ext:"),
    layout: "stacked",
    panes: [null],
  });
  internals.treeSource.set({ ...internals.treeSource.getSnapshot(), levels: nestedLevels, expanded: [] });
  render();
  lastCommit = null;
  treeSwitch().onClick({});
  if (lastCommit === null || lastCommit.layout !== "side") throw new Error("the switch did not open the tree for an external tab");
  const extExpanded = internals.treeSource.getSnapshot().expanded;
  if (!Array.isArray(extExpanded) || extExpanded.length !== 0) {
    throw new Error(`an external tab expanded directories: ${JSON.stringify(extExpanded)}`);
  }
  treeRevealOk = true;
  console.log("PASS  opening the tree lands on the active file's directory");
} catch (error) {
  console.log(`FAIL  tree reveal active file :: ${error && error.message}`);
}

let searchPersistOk = false;
try {
  const bigMatches = Array.from({ length: 2500 }, (_, index) => ({ path: `bulk-${index}.txt`, type: "file" }));
  const big = internals.persistableSearch({ mode: "name", state: "done", matches: bigMatches });
  if (big.matches !== null) throw new Error("a large finished name result set was persisted in full");
  const small = internals.persistableSearch({ mode: "name", state: "done", matches: bigMatches.slice(0, 5) });
  if (!Array.isArray(small.matches) || small.matches.length !== 5) {
    throw new Error("a small finished name result set was not persisted");
  }
  const loading = internals.persistableSearch({ mode: "name", state: "loading", matches: bigMatches.slice(0, 5) });
  if (loading.matches !== null) throw new Error("an in-flight name result set was persisted");
  const content = internals.persistableSearch({ mode: "content", state: "done", matches: bigMatches });
  if (!Array.isArray(content.matches) || content.matches.length !== 2500) {
    throw new Error("content search persistence changed");
  }
  searchPersistOk = true;
  console.log("PASS  large name searches persist compactly, small ones survive");
} catch (error) {
  console.log(`FAIL  name search persistence :: ${error && error.message}`);
}

// A terminal tab IS a process: its close must ask in a CENTERED dialog. The
// old confirm bar docked at the bottom of the column was reported as invisible
// in real use, so this regression gates the dialog, its cancel default, and the
// committed state after confirming.
let terminalCloseOk = false;
try {
  const row = {
    key: "terminal:s1:t1",
    type: "terminal",
    kind: "terminal",
    path: "",
    sessionId: "s1",
    contentId: "dsh-workspace-region:terminal:t1",
    name: "Terminal",
  };
  base(undefined, {
    activeType: "terminal",
    instances: [row],
    active: { file: null, changes: null, git: null, tasks: null, terminal: row.key },
  });
  render();
  const findAction = (className, texts) =>
    collectActions().find(
      (action) =>
        action.props &&
        action.props.className === className &&
        (texts === undefined || texts.includes(action.props.children)),
    );
  const chipClose = findAction("wsr-instClose");
  if (chipClose === undefined) throw new Error("the terminal instance close button is missing");
  chipClose.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  const openNames = render();
  if (!openNames.includes("TerminalCloseDialog") || !openNames.includes("ConfirmDialog")) {
    throw new Error("closing a terminal did not open the shared confirm dialog");
  }
  const terminate = findAction("wsr-inlineBtn wsr-danger", ["terminal.close.terminate", "终止并关闭", "End and close"]);
  const cancel = findAction("wsr-inlineBtnGhost", ["cancel", "取消", "Cancel"]);
  if (terminate === undefined || cancel === undefined) {
    throw new Error("the confirm dialog is missing its actions");
  }
  if (cancel.props.autoFocus !== true) throw new Error("cancel is not the focused default");
  cancel.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  if (render().includes("TerminalCloseDialog")) throw new Error("cancel did not dismiss the dialog");
  if (!internals.tabsSource.getSnapshot().instances.some((item) => item.type === "terminal")) {
    throw new Error("cancel dropped the terminal tab");
  }
  const again = findAction("wsr-instClose");
  if (again === undefined) throw new Error("the terminal close button vanished after cancel");
  again.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  render();
  lastCommit = null;
  const confirm = findAction("wsr-inlineBtn wsr-danger", ["terminal.close.terminate", "终止并关闭", "End and close"]);
  if (confirm === undefined) throw new Error("the confirm dialog did not reopen");
  confirm.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  if (lastCommit === null) throw new Error("confirming the close did not commit");
  if (lastCommit.instances.some((item) => item.type === "terminal")) {
    throw new Error("confirming the close kept the terminal tab");
  }
  if (lastCommit.active.terminal !== null) throw new Error("the closed terminal is still the active tab");
  terminalCloseOk = true;
  console.log("PASS  terminal close asks in a dialog, cancel keeps it, confirm removes it");
} catch (error) {
  console.log(`FAIL  terminal close :: ${error && error.message}`);
}

// Every other confirmation is the same centered dialog, not a docked bar:
// close path, batch delete, and Git writes must all reach ConfirmDialog.
let confirmDialogsOk = false;
try {
  const found = (className, texts) =>
    collectActions().find(
      (action) =>
        action.props &&
        action.props.className === className &&
        (texts === undefined || texts.includes(action.props.children)),
    );

  // (a) A dirty single-file close offers save / discard / cancel.
  base(undefined, { instances: [file("a.txt")], active: activeFile("a.txt") });
  internals.editorDirtySource.set({ "f:a.txt": true });
  render();
  const chip = found("wsr-instClose");
  if (chip === undefined) throw new Error("the file tab close button is missing");
  chip.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  if (!render().includes("ConfirmDialog")) throw new Error("closing a dirty file did not open the dialog");
  const cancel = found("wsr-inlineBtnGhost", ["cancel", "取消", "Cancel"]);
  const discard = found("wsr-inlineBtn wsr-danger", ["file.close.discard", "丢弃并关闭", "Discard and close"]);
  const save = found("wsr-inlineBtn", ["file.close.save", "保存并关闭", "Save and close"]);
  if (cancel === undefined || discard === undefined || save === undefined) {
    throw new Error("the dirty-close dialog is missing an action");
  }
  cancel.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  render();
  if (!internals.tabsSource.getSnapshot().instances.some((row) => row.key === "f:a.txt")) {
    throw new Error("cancelling the dirty-close dialog dropped the tab");
  }
  found("wsr-instClose").onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  render();
  lastCommit = null;
  found("wsr-inlineBtn wsr-danger", ["file.close.discard", "丢弃并关闭", "Discard and close"]).onClick({
    stopPropagation: NOOP,
    preventDefault: NOOP,
  });
  if (lastCommit === null || lastCommit.instances.some((row) => row.key === "f:a.txt")) {
    throw new Error("discard-and-close did not drop the file tab");
  }

  // (b) The batch delete asks in the same dialog.
  base();
  internals.treeSource.set({
    ...internals.treeSource.getSnapshot(),
    levels: TREE_LEVELS,
    expanded: [],
    selected: { "a.md": true, "b.txt": true },
  });
  render();
  // FileTabBody sits below array children, so its handlers must be driven with
  // walkActions()' index-aware hook paths (collectActions() would split state).
  const treeRow = walkActions().find(
    (action) => action.props && action.props.title === "a.md" && typeof action.props.onContextMenu === "function",
  );
  if (treeRow === undefined) throw new Error("the tree row has no context menu");
  treeRow.props.onContextMenu({ preventDefault: NOOP, stopPropagation: NOOP, clientX: 24, clientY: 32 });
  render();
  const bulkItem = walkActions().find(
    (action) => action.props && action.props.role === "menuitem" && action.props.children === "删除所选",
  );
  if (bulkItem === undefined) throw new Error("the multi-select menu has no delete item");
  bulkItem.props.onClick({ preventDefault: NOOP, stopPropagation: NOOP });
  if (!render().includes("ConfirmDialog")) throw new Error("batch delete did not open the dialog");
  const bulkDelete = walkActions().find(
    (action) =>
      action.props.className === "wsr-inlineBtn wsr-danger" &&
      ["file.remove.confirm", "删除", "Delete"].includes(action.props.children),
  );
  if (bulkDelete === undefined) throw new Error("the batch-delete dialog has no delete action");
  const bulkCancel = walkActions().find(
    (action) => action.props.className === "wsr-inlineBtnGhost" && ["cancel", "取消", "Cancel"].includes(action.props.children),
  );
  if (bulkCancel === undefined) throw new Error("the batch-delete dialog has no cancel action");
  bulkCancel.props.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  render();
  if (render().includes("ConfirmDialog")) throw new Error("cancel did not dismiss the batch-delete dialog");

  // (c) A Git write on the changes page asks in the same dialog.
  base(undefined, { activeType: "changes" });
  render();
  internals.gitSource.set({
    loading: false,
    status: { isRepo: true, vcs: "git", branch: "main", entries: [] },
    error: undefined,
  });
  render();
  const pull = walkActions().find(
    (action) =>
      action.props.className === "wsr-inlineBtnGhost" && ["git.pull", "拉取", "Pull"].includes(action.props.children),
  );
  if (pull === undefined) throw new Error("the changes page has no pull button");
  pull.props.onClick({ stopPropagation: NOOP, preventDefault: NOOP });
  if (!render().includes("ConfirmDialog")) throw new Error("pull did not open the dialog");
  const pullAction = walkActions().find(
    (action) =>
      action.props.className === "wsr-inlineBtn" && ["git.pull", "拉取", "Pull"].includes(action.props.children),
  );
  if (pullAction === undefined) throw new Error("the pull dialog has no pull action");
  confirmDialogsOk = true;
  console.log("PASS  dirty close, batch delete and git writes all ask in the centered dialog");
} catch (error) {
  console.log(`FAIL  confirm dialogs :: ${error && error.message}`);
}

/* ---- 2026-12 feedback batch: pane auto-compact, tree guard, find/replace, gear, name opts ---- */

let paneCompactOk = false;
try {
  // Closing a tab in a 2-pane split removes its empty pane and exits split.
  const two = {
    ...internals.normalizeTabs(null),
    instances: [
      { key: "file:a.ts", type: "file", kind: "file", path: "a.ts", name: "a.ts" },
      { key: "file:b.ts", type: "file", kind: "file", path: "b.ts", name: "b.ts" },
    ],
    active: { file: "file:a.ts", changes: null, git: null, tasks: null, terminal: null },
    panes: ["file:a.ts", "file:b.ts"],
    paneCols: [0.4, 0.6],
    activePane: 1,
  };
  const afterOne = internals.closeInstance(two, "file:a.ts");
  if (afterOne.panes.length !== 1 || afterOne.panes[0] !== "file:b.ts") {
    throw new Error(`2->1 compact failed: ${JSON.stringify(afterOne.panes)}`);
  }
  // 3-pane split closing middle pane leaves 2 panes with renormalized ratios.
  const three = {
    ...two,
    instances: [
      ...two.instances,
      { key: "file:c.ts", type: "file", kind: "file", path: "c.ts", name: "c.ts" },
    ],
    panes: ["file:a.ts", "file:b.ts", "file:c.ts"],
    paneCols: [0.25, 0.5, 0.25],
    activePane: 2,
  };
  const afterMid = internals.closeInstance(three, "file:b.ts");
  if (afterMid.panes.length !== 2 || afterMid.panes[0] !== "file:a.ts" || afterMid.panes[1] !== "file:c.ts") {
    throw new Error(`3->2 compact failed: ${JSON.stringify(afterMid.panes)}`);
  }
  const sum = afterMid.paneCols.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 1e-6) throw new Error(`paneCols did not renormalize: ${JSON.stringify(afterMid.paneCols)}`);
  // Clearing all panes leaves a single [null] (no split).
  const cleared = internals.clearPanes(two, ["file:a.ts", "file:b.ts"]);
  if (cleared.panes.length !== 1 || cleared.panes[0] !== null) {
    throw new Error(`clear all left split: ${JSON.stringify(cleared.panes)}`);
  }
  paneCompactOk = true;
  console.log("PASS  closing tabs auto-compacts empty split panes and renormalizes remaining widths");
} catch (error) {
  console.log(`FAIL  pane compact :: ${error && error.message}`);
}

let paneExitShowsSurvivorOk = false;
try {
  // Exiting a split (2+ panes -> 1) must display the SURVIVING pane's tab: the
  // unsplit body renders `active.file`, so the collapse has to move the active
  // tab to the survivor (the reported defect: closing pane 0 of [A,B] with A
  // active showed the closed A again instead of the surviving B).
  const two = {
    ...internals.normalizeTabs(null),
    instances: [
      { key: "file:a.ts", type: "file", kind: "file", path: "a.ts", name: "a.ts" },
      { key: "file:b.ts", type: "file", kind: "file", path: "b.ts", name: "b.ts" },
    ],
    active: { file: "file:a.ts", changes: null, git: null, tasks: null, terminal: null },
    panes: ["file:a.ts", "file:b.ts"],
    paneCols: [0.5, 0.5],
    activePane: 0,
  };
  // Pane close button on pane 0 (removePane path): the survivor B must take over.
  const exitLeft = internals.withPanes(two, ["file:b.ts"], 0);
  if (exitLeft.panes.length !== 1 || exitLeft.panes[0] !== "file:b.ts") {
    throw new Error(`exit left kept a split: ${JSON.stringify(exitLeft.panes)}`);
  }
  if (exitLeft.active.file !== "file:b.ts") {
    throw new Error(`exit left did not show the survivor: active=${exitLeft.active.file}`);
  }
  // Closing the OTHER pane (its key is already the active tab) stays consistent.
  const exitRight = internals.closeInstance(two, "file:b.ts");
  if (exitRight.panes.length !== 1 || exitRight.panes[0] !== "file:a.ts" || exitRight.active.file !== "file:a.ts") {
    throw new Error(`exit right diverged: panes=${JSON.stringify(exitRight.panes)} active=${exitRight.active.file}`);
  }
  // closeInstance re-points `active` to the LAST instance of the type, which
  // need not be the pane survivor: [a,b,c] split [a,c] with c active — closing
  // c must land on a (the survivor), not b.
  const three = {
    ...two,
    instances: [
      ...two.instances,
      { key: "file:c.ts", type: "file", kind: "file", path: "c.ts", name: "c.ts" },
    ],
    active: { ...two.active, file: "file:c.ts" },
    panes: ["file:a.ts", "file:c.ts"],
    paneCols: [0.5, 0.5],
    activePane: 1,
  };
  const exitSurvivor = internals.closeInstance(three, "file:c.ts");
  if (exitSurvivor.panes.length !== 1 || exitSurvivor.panes[0] !== "file:a.ts") {
    throw new Error(`survivor compact failed: ${JSON.stringify(exitSurvivor.panes)}`);
  }
  if (exitSurvivor.active.file !== "file:a.ts") {
    throw new Error(`exit did not show the survivor: active=${exitSurvivor.active.file}`);
  }
  // Collapsing to an EMPTY slot (nothing left to show) leaves `active` alone.
  const emptied = internals.clearPanes(two, ["file:a.ts", "file:b.ts"]);
  if (emptied.panes.length !== 1 || emptied.panes[0] !== null || emptied.active.file !== "file:a.ts") {
    throw new Error(`empty exit disturbed active: ${JSON.stringify(emptied.panes)} active=${emptied.active.file}`);
  }
  paneExitShowsSurvivorOk = true;
  console.log("PASS  exiting a split shows the surviving pane's content (active.file follows the survivor)");
} catch (error) {
  console.log(`FAIL  pane exit survivor :: ${error && error.message}`);
}

let treePaneGuardOk = false;
try {
  // The tree tab must never enter a content pane (showInPanes / focusPaneWithKey / dropIntoPane / normalizeTabs).
  const withTree = {
    ...internals.normalizeTabs(null),
    instances: [
      { key: "tree", type: "file", kind: "tree", path: "", name: "文件树" },
      { key: "file:a.ts", type: "file", kind: "file", path: "a.ts", name: "a.ts" },
      { key: "file:b.ts", type: "file", kind: "file", path: "b.ts", name: "b.ts" },
    ],
    active: { file: "file:a.ts", changes: null, git: null, tasks: null, terminal: null },
    layout: "stacked",
    panes: ["file:a.ts", "file:b.ts"],
    paneCols: [0.5, 0.5],
    activePane: 0,
  };
  const afterShow = internals.showInPanes(withTree, "tree");
  if (afterShow.panes.includes("tree")) throw new Error("showInPanes put tree into a pane");
  const afterFocus = internals.focusPaneWithKey(withTree, "tree");
  if (afterFocus.panes.includes("tree")) throw new Error("focusPaneWithKey put tree into a pane");
  const afterDrop = internals.dropIntoPane(withTree, 0, "tree");
  if (afterDrop.panes.includes("tree")) throw new Error("dropIntoPane put tree into a pane");
  const migrated = internals.normalizeTabs({ ...withTree, panes: ["tree", "file:b.ts"] });
  if (migrated.panes.includes("tree") || migrated.panes.length !== 1 || migrated.panes[0] !== "file:b.ts") {
    throw new Error(`normalizeTabs did not strip tree pane: ${JSON.stringify(migrated.panes)}`);
  }
  // Rendering split + layout:"stacked" + active:"tree" shows full-width tree (no SplitPanes, no locked width).
  base(undefined, {
    layout: "stacked",
    instances: withTree.instances,
    active: { file: "tree", changes: null, git: null, tasks: null, terminal: null },
    panes: ["file:a.ts", "file:b.ts"],
    paneCols: [0.5, 0.5],
    activePane: 0,
  });
  const names = render();
  if (names.includes("SplitPanes")) {
    throw new Error("SplitPanes rendered beside the tree tab while layout=stacked");
  }
  if (!names.includes("FileTree")) {
    throw new Error("FileTree did not render when tree tab is active");
  }
  // Inspect the DOM node for .wsr-filetreePane via a tiny element tree capture:
  // in stacked mode it must stay visible and carry NO inline fixed width.
  const treePanes = [];
  (function findElements(el, depth) {
    if (el === null || el === undefined || typeof el !== "object" || depth > 40) return;
    if (Array.isArray(el)) { el.forEach((c) => findElements(c, depth + 1)); return; }
    if (typeof el.type === "function") {
      hookIndex = 0;
      hookPath = `tp::${el.type.name || "fn"}::${depth}`;
      const out = el.type.prototype && typeof el.type.prototype.render === "function"
        ? new el.type(el.props || {}).render()
        : el.type(el.props || {});
      findElements(out, depth + 1);
      return;
    }
    if (el.props && el.props.className === "wsr-filetreePane") treePanes.push(el);
    if (el.props && el.props.children) findElements(el.props.children, depth + 1);
  })({ type: rootComponent, props: ROOT_PROPS }, 0);
  if (treePanes.length !== 1) throw new Error(`expected 1 filetreePane, got ${treePanes.length}`);
  if (treePanes[0].props["data-hidden"] === true) throw new Error("tree pane was hidden while active tab is tree");
  if (treePanes[0].props.style !== undefined) throw new Error(`tree pane width locked in stacked mode: ${JSON.stringify(treePanes[0].props.style)}`);
  treePaneGuardOk = true;
  console.log("PASS  split mode + tree toggle OFF + tree tab renders full-width tree without locking width");
} catch (error) {
  console.log(`FAIL  tree pane guard :: ${error && error.message}`);
}

let findReplaceOk = false;
try {
  // Case sensitivity and regex in findTextMatches
  const text = "Foo foo f00 FOO";
  const insens = internals.findTextMatches(text, "foo", { matchCase: false, useRegex: false });
  if (insens.length !== 3) throw new Error(`case-insensitive expected 3, got ${insens.length}`);
  const sens = internals.findTextMatches(text, "foo", { matchCase: true, useRegex: false });
  if (sens.length !== 1 || sens[0].at !== 4 || sens[0].len !== 3) throw new Error(`case-sensitive mismatch: ${JSON.stringify(sens)}`);
  const rx = internals.findTextMatches(text, "f[0o]{2}", { matchCase: false, useRegex: true });
  if (rx.length !== 4) throw new Error(`regex expected 4, got ${rx.length}`);
  const badRx = internals.findTextMatches(text, "[unclosed", { matchCase: false, useRegex: true });
  if (badRx.length !== 0) throw new Error("invalid regex did not return []");
  // Literal replace (case-insensitive) must NOT expand $&/$1; regex replace MUST expand $1.
  const litOut = internals.finderReplaceAll("Foo and foo", "foo", "$1", false, false);
  if (litOut !== "$1 and $1") throw new Error(`literal replace wrong: ${litOut}`);
  const rxOut = internals.finderReplaceAll("a1 b2", "([a-z])(\\d)", "$2$1", false, true);
  if (rxOut !== "1a 2b") throw new Error(`regex replace wrong: ${rxOut}`);
  // FindBar renders Aa / .* buttons; replace toggle only when canReplace:true.
  hookIndex = 0;
  hookPath = "findbar-preview";
  const previewBar = JSON.stringify(
    internals.FindBar({
      t: (k) => k,
      value: "foo",
      onChange: NOOP,
      count: 2,
      index: 0,
      matchCase: false,
      onToggleMatchCase: NOOP,
      useRegex: false,
      onToggleRegex: NOOP,
      onNext: NOOP,
      onPrev: NOOP,
      onClose: NOOP,
      canReplace: false,
    }),
  );
  if (!previewBar.includes('"Aa"') || !previewBar.includes('".*"')) {
    throw new Error("FindBar missing Aa or .* toggle buttons");
  }
  if (previewBar.includes("aria-expanded")) {
    throw new Error("read-only FindBar exposed replace toggle");
  }
  hookIndex = 0;
  hookPath = "findbar-edit";
  const editBarTree = internals.FindBar({
    t: (k) => k,
    value: "foo",
    onChange: NOOP,
    count: 2,
    index: 0,
    matchCase: true,
    onToggleMatchCase: NOOP,
    useRegex: true,
    onToggleRegex: NOOP,
    onNext: NOOP,
    onPrev: NOOP,
    onClose: NOOP,
    canReplace: true,
    replaceValue: "bar",
    onReplaceChange: NOOP,
    onReplaceOne: NOOP,
    onReplaceAll: NOOP,
  });
  const editBarJson = JSON.stringify(editBarTree);
  if (!editBarJson.includes('"aria-expanded":false')) {
    throw new Error("edit-mode FindBar missing replace toggle");
  }
  // Clicking the replace toggle expands the replace row with Replace / Replace all.
  const toggleBtn = editBarTree.props.children[0].props.children[0];
  toggleBtn.props.onClick();
  hookIndex = 0;
  hookPath = "findbar-edit";
  const expandedJson = JSON.stringify(
    internals.FindBar({
      t: (k) => k,
      value: "foo",
      onChange: NOOP,
      count: 2,
      index: 0,
      matchCase: true,
      onToggleMatchCase: NOOP,
      useRegex: true,
      onToggleRegex: NOOP,
      onNext: NOOP,
      onPrev: NOOP,
      onClose: NOOP,
      canReplace: true,
      replaceValue: "bar",
      onReplaceChange: NOOP,
      onReplaceOne: NOOP,
      onReplaceAll: NOOP,
    }),
  );
  if (!expandedJson.includes("wsr-replaceInput") || !expandedJson.includes("全部替换")) {
    throw new Error("expanding replace toggle did not render replace row");
  }
  // AutoSaveBar hint reflects Ctrl+S staying in edit mode (not leaving editor).
  const autoSaveJson = JSON.stringify(internals.AutoSaveBar({ t: (k) => k }));
  if (autoSaveJson.includes("退出编辑") || autoSaveJson.includes("leave the editor")) {
    throw new Error("AutoSaveBar hint still says Ctrl+S leaves editor");
  }
  // Ctrl+F with the bar already open must re-focus/select its input: autoFocus
  // only fires on mount, so the focusTick prop drives an already-mounted bar.
  // Simulate that: render the bar, attach a stub input through its real ref,
  // then render again with the tick bumped (and once more unchanged).
  hookIndex = 0;
  hookPath = "findbar-focus";
  const focusProps = {
    t: (k) => k,
    value: "needle",
    onChange: NOOP,
    count: 1,
    index: 0,
    onClose: NOOP,
    canReplace: false,
  };
  const findInputEl = (node) => {
    if (node === null || typeof node !== "object") return null;
    if (node.props && node.props.className === "wsr-findInput") return node;
    const kids = node.props && node.props.children;
    for (const child of Array.isArray(kids) ? kids : [kids]) {
      const found = findInputEl(child);
      if (found !== null) return found;
    }
    return null;
  };
  const barBeforeFocus = internals.FindBar({ ...focusProps, focusTick: 0 });
  const inputEl = findInputEl(barBeforeFocus);
  if (inputEl === null || !inputEl.props.ref) {
    throw new Error("FindBar input is not ref-attached");
  }
  const focusCalls = { focus: 0, select: 0 };
  inputEl.props.ref.current = {
    focus() {
      focusCalls.focus += 1;
    },
    select() {
      focusCalls.select += 1;
    },
  };
  hookIndex = 0;
  internals.FindBar({ ...focusProps, focusTick: 1 });
  if (focusCalls.focus !== 1 || focusCalls.select !== 1) {
    throw new Error(`focusTick did not focus/select the open find input (${JSON.stringify(focusCalls)})`);
  }
  hookIndex = 0;
  internals.FindBar({ ...focusProps, focusTick: 1 });
  if (focusCalls.focus !== 1 || focusCalls.select !== 1) {
    throw new Error(`an unchanged focusTick re-focused the find input (${JSON.stringify(focusCalls)})`);
  }
  findReplaceOk = true;
  console.log("PASS  in-file finder supports case/regex/replace and edit-only replace row");
} catch (error) {
  console.log(`FAIL  find/replace :: ${error && error.message}`);
}

let gearIconOk = false;
try {
  const gearJson = JSON.stringify(internals.WsrGearIcon({ size: 13 }));
  if (!gearJson.includes('Z"') || gearJson.includes("M8 1.4v1.8")) {
    throw new Error("WsrGearIcon is not a closed cog path");
  }
  gearIconOk = true;
  console.log("PASS  settings icon renders a closed gear path");
} catch (error) {
  console.log(`FAIL  gear icon :: ${error && error.message}`);
}

let nameSearchOptsOk = false;
try {
  const savedFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = async (url) => {
    capturedUrl = String(url);
    return {
      ok: true,
      body: {
        getReader() {
          let sent = false;
          return {
            async read() {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: new TextEncoder().encode('{"type":"done","total":0,"truncated":false}\n') };
            },
            async cancel() {},
          };
        },
      },
    };
  };
  try {
    base();
    const state = { query: "Foo.*\\.ts", mode: "name" };
    await internals.runNameSearch({
      carrier: "sess-1",
      term: "Foo.*\\.ts",
      requestId: 1,
      controller: new AbortController(),
      workspaceId: "ws1",
      prefs: { caseSensitive: true, regex: true, includeHidden: false, respectGitignore: true },
      patchSearch: (patch) => Object.assign(state, patch),
      isCurrent: () => true,
    });
    if (!capturedUrl.includes("case=1") || !capturedUrl.includes("regex=1")) {
      throw new Error(`name search URL missing case/regex params: ${capturedUrl}`);
    }
    const ranges = internals.literalRanges("FooBar.ts", "Foo.*\\.ts", { matchCase: true, useRegex: true });
    if (ranges.length !== 1 || ranges[0][0] !== 0 || ranges[0][1] !== 9) {
      throw new Error(`literalRanges regex mismatch: ${JSON.stringify(ranges)}`);
    }
  } finally {
    globalThis.fetch = savedFetch;
  }
  nameSearchOptsOk = true;
  console.log("PASS  name search forwards case/regex toggles and highlights accordingly");
} catch (error) {
  console.log(`FAIL  name search options :: ${error && error.message}`);
}

let searchPathLabelOk = false;
try {
  if (internals.parentPathOf("src/components/Button.tsx") !== "src/components") {
    throw new Error("parentPathOf did not return the directory portion of a nested path");
  }
  if (internals.parentPathOf("README.md") !== "") {
    throw new Error("parentPathOf should return '' for a root-level path");
  }
  // Render a name search with one nested hit and one root-level hit, then
  // inspect the raw element tree for the muted path label. Exactly the nested
  // hit gets a .wsr-rowPath; the root-level hit must not draw an empty label.
  base(undefined, {
    search: {
      query: "Button",
      mode: "name",
      matches: [
        { path: "src/components/Button.tsx", type: "file" },
        { path: "README.md", type: "file" },
      ],
      groups: [],
      state: "done",
      truncated: false,
      shown: 2,
      scanned: 2,
      running: false,
    },
  });
  const pathLabels = [];
  (function find(el, depth) {
    if (el === null || el === undefined || typeof el !== "object" || depth > 40) return;
    if (Array.isArray(el)) { el.forEach((c) => find(c, depth + 1)); return; }
    if (typeof el.type === "function") {
      hookIndex = 0;
      hookPath = `spl::${el.type.name || "fn"}::${depth}`;
      const out = el.type.prototype && typeof el.type.prototype.render === "function"
        ? new el.type(el.props || {}).render()
        : el.type(el.props || {});
      find(out, depth + 1);
      return;
    }
    if (el.props && el.props.className === "wsr-rowPath") pathLabels.push(el.props.children);
    if (el.props && el.props.children) find(el.props.children, depth + 1);
  })({ type: rootComponent, props: ROOT_PROPS }, 0);
  if (pathLabels.length !== 1) {
    throw new Error(`expected 1 search path label, got ${pathLabels.length}: ${JSON.stringify(pathLabels)}`);
  }
  if (pathLabels[0] !== "src/components") {
    throw new Error(`unexpected search path label: ${pathLabels[0]}`);
  }
  searchPathLabelOk = true;
  console.log("PASS  name search results show the parent path after the file name");
} catch (error) {
  console.log(`FAIL  search path label :: ${error && error.message}`);
}

let gutterScrollOk = false;
try {
  // The edit-mode line-number gutter must be its own scroll container: the
  // scroll sync writes `gutter.scrollTop = area.scrollTop`, which silently
  // no-ops when the gutter has visible overflow. The reported defect was the
  // gutter staying on lines 1-32 while the textarea scrolled a large file.
  const rule = /\.wsr-editorGutter\{([^}]*)\}/.exec(source);
  if (rule === null) throw new Error("the .wsr-editorGutter CSS rule was not found");
  if (!/(?:^|;)overflow:(?:hidden|auto|scroll)/.test(rule[1])) {
    throw new Error("the editor gutter is not a scroll container (overflow is visible)");
  }
  gutterScrollOk = true;
  console.log("PASS  the editor line-number gutter is a scroll container");
} catch (error) {
  console.log(`FAIL  editor gutter :: ${error && error.message}`);
}

// Automatic entry into edit mode is opt-in for plain text, but Markdown and
// HTML are preview-first: HTML/HTM must never turn into the editor on open
// just because "open in the editor" (or auto-save) is on. The sandbox preview
// must render, and the manual Edit button must still work.
let htmlAutoEditOk = false;
try {
  const savedFetch = globalThis.fetch;
  let statCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/workspace-region/fs/stat")) {
      statCalls += 1;
      return new Response(JSON.stringify({ ok: true, path: "x", bytes: 64, mtimeMs: 1700000000000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Promise(NOOP);
  };
  const openWith = async (name, prefs) => {
    base(undefined, { instances: [file(name)], active: activeFile(name) });
    internals.prefsSource.set({
      ...internals.prefsSource.getSnapshot(),
      mdPreview: true,
      autoEdit: false,
      autoSave: true,
      ...prefs,
    });
    render();
    await flushAsync();
    await flushAsync();
    return render();
  };
  const namesFor = async (name, prefs) => {
    statCalls = 0;
    const names = await openWith(name, prefs);
    return { names, statCalls };
  };
  try {
    // 1. HTML/HTM (case-insensitive) open as sandbox preview, even with auto-edit on.
    for (const name of ["page.html", "nested/page.htm", "PAGE.HTML"]) {
      const { names, statCalls: stats } = await namesFor(name, { autoEdit: true, autoSave: true });
      if (names.includes("SourceEditor") || names.includes("AutoSaveBar")) {
        throw new Error(`${name} auto-entered the editor while "open in the editor" and auto-save are on`);
      }
      if (stats !== 0) throw new Error(`${name} requested fs/stat on open (${stats})`);
      if (!names.includes("HtmlViewer")) throw new Error(`${name} did not render the HTML viewer`);
      const frame = hostElements().find((el) => el.type === "iframe" && el.props && el.props.className === "wsr-htmlFrame");
      if (frame === undefined) throw new Error(`${name} did not render the sandbox iframe`);
      if (frame.props.sandbox !== "allow-scripts allow-popups allow-modals") {
        throw new Error(`${name} sandbox changed: ${String(frame.props.sandbox)}`);
      }
      if (typeof frame.props.srcDoc !== "string" || !frame.props.srcDoc.includes("line 1 of")) {
        throw new Error(`${name} preview iframe has no document text`);
      }
      const editButton = walkActions().find(
        (action) => action.props && action.props["aria-label"] === "编辑" && typeof action.props.onClick === "function",
      );
      if (editButton === undefined) throw new Error(`${name} preview lost its manual Edit action`);
    }

    // 2. Manual Edit on HTML still enters the editor; auto-save status appears.
    {
      const opened = await openWith("manual.html", { autoEdit: true, autoSave: true });
      if (opened.includes("SourceEditor")) throw new Error("manual.html auto-entered the editor before Edit was clicked");
      statCalls = 0;
      const edit = walkActions().find(
        (action) => action.props && action.props["aria-label"] === "编辑" && typeof action.props.onClick === "function",
      );
      if (edit === undefined) throw new Error("manual.html preview has no Edit button");
      edit.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) }, stopPropagation: NOOP, preventDefault: NOOP });
      await flushAsync();
      await flushAsync();
      const editing = render();
      if (!editing.includes("SourceEditor") || !editing.includes("AutoSaveBar")) {
        throw new Error(`manual Edit did not open the HTML editor: ${editing.join(",")}`);
      }
      if (statCalls < 1) throw new Error("manual Edit did not load the file baseline");
    }

    // 3. The auto-edit decision matrix: HTML/HTM are excluded regardless of
    //    the switches; Markdown keeps obeying mdPreview; other text keeps
    //    obeying autoEdit; non-text stays read-only.
    {
      const prefsFor = (overrides) => ({
        ...internals.prefsSource.getSnapshot(),
        mdPreview: true,
        autoEdit: false,
        autoSave: true,
        ...overrides,
      });
      const cases = [
        ["page.html", { autoEdit: true, autoSave: true }, false],
        ["page.html", { autoEdit: true, mdPreview: false }, false],
        ["page.html", { autoEdit: false }, false],
        ["page.htm", { autoEdit: true }, false],
        ["sub/PAGE.HTML", { autoEdit: true, mdPreview: false }, false],
        ["notes.md", { autoEdit: true, mdPreview: true }, false],
        ["notes.md", { autoEdit: false, mdPreview: false }, true],
        ["notes.markdown", { autoEdit: false, mdPreview: false }, true],
        ["readme.txt", { autoEdit: true }, true],
        ["readme.txt", { autoEdit: false }, false],
        ["config.json", { autoEdit: true }, true],
        ["data.jsonl", { autoEdit: true }, true],
        ["picture.png", { autoEdit: true }, false],
      ];
      for (const [path, overrides, expected] of cases) {
        const actual = internals.autoEditApplies(path, prefsFor(overrides));
        if (actual !== expected) {
          throw new Error(`autoEditApplies(${path}, ${JSON.stringify(overrides)}) = ${actual}, expected ${expected}`);
        }
      }
    }
  } finally {
    globalThis.fetch = savedFetch;
  }
  htmlAutoEditOk = true;
  console.log("PASS  HTML opens as sandbox preview under auto-edit/auto-save, manual Edit still works, and the auto-edit matrix keeps Markdown/plain text unchanged");
} catch (error) {
  console.log(`FAIL  HTML auto-edit exclusion :: ${error && error.message}`);
}

const total =
  passed +
  (settingsOk ? 1 : 0) +
  (typeBarOk ? 1 : 0) +
  (integrityOk ? 1 : 0) +
  (dropOk ? 1 : 0) +
  (creatorOk ? 1 : 0) +
  (menuOk ? 1 : 0) +
  (paneLayoutOk ? 1 : 0) +
  (layoutSwitchOk ? 1 : 0) +
  (treeRevealOk ? 1 : 0) +
  (hookOrderOk ? 1 : 0) +
  (concessionHookOk ? 1 : 0) +
  (concededNullOk ? 1 : 0) +
  (boundaryRecoverOk ? 1 : 0) +
  (shortcutOk ? 1 : 0) +
  (selectionPrefillOk ? 1 : 0) +
  (crlfFindOk ? 1 : 0) +
  (highlightOk ? 1 : 0) +
  (contentStreamOk ? 1 : 0) +
  (contentRunOk ? 1 : 0) +
  (nameRunOk ? 1 : 0) +
  (searchPersistOk ? 1 : 0) +
  (externalOpenOk ? 1 : 0) +
  (autoSaveOk ? 1 : 0) +
  (emptyEditOk ? 1 : 0) +
  (compactChainOk ? 1 : 0) +
  (tortoiseMenuOk ? 1 : 0) +
  (tortoiseTabOk ? 1 : 0) +
  (tortoiseTabExtraOk ? 1 : 0) +
  (tortoiseNestedOk ? 1 : 0) +
  (terminalCloseOk ? 1 : 0) +
  (confirmDialogsOk ? 1 : 0) +
  (paneCompactOk ? 1 : 0) +
  (treePaneGuardOk ? 1 : 0) +
  (findReplaceOk ? 1 : 0) +
  (gearIconOk ? 1 : 0) +
  (nameSearchOptsOk ? 1 : 0) +
  (searchPathLabelOk ? 1 : 0) +
  (gutterScrollOk ? 1 : 0) +
  (desktopRevealOk ? 1 : 0) +
  (htmlAutoEditOk ? 1 : 0) +
  (instRowsOk ? 1 : 0);
const expected = scenarios.length + 41;
console.log(`\nrender smoke: ${passed}/${scenarios.length} scenarios, settings ${settingsOk ? "ok" : "FAILED"}, types ${typeBarOk ? "ok" : "FAILED"}, integrity ${integrityOk ? "ok" : "FAILED"}, drop ${dropOk ? "ok" : "FAILED"}, creation ${creatorOk ? "ok" : "FAILED"}, menu ${menuOk ? "ok" : "FAILED"}, pane-layout ${paneLayoutOk ? "ok" : "FAILED"}, layout-switch ${layoutSwitchOk ? "ok" : "FAILED"}, tree-reveal ${treeRevealOk ? "ok" : "FAILED"}, hook-order ${hookOrderOk ? "ok" : "FAILED"}, concession ${concessionHookOk ? "ok" : "FAILED"}, conceded-null ${concededNullOk ? "ok" : "FAILED"}, boundary ${boundaryRecoverOk ? "ok" : "FAILED"}, shortcuts ${shortcutOk ? "ok" : "FAILED"}, selection-prefill ${selectionPrefillOk ? "ok" : "FAILED"}, crlf-find ${crlfFindOk ? "ok" : "FAILED"}, highlight ${highlightOk ? "ok" : "FAILED"}, content ${contentStreamOk ? "ok" : "FAILED"}, content-run ${contentRunOk ? "ok" : "FAILED"}, name-run ${nameRunOk ? "ok" : "FAILED"}, filter-flags ${filterFlagsOk ? "ok" : "FAILED"}, persist ${searchPersistOk ? "ok" : "FAILED"}, path-open ${externalOpenOk ? "ok" : "FAILED"}, autosave ${autoSaveOk ? "ok" : "FAILED"}, empty-edit ${emptyEditOk ? "ok" : "FAILED"}, compact-chain ${compactChainOk ? "ok" : "FAILED"}, tortoise-menu ${tortoiseMenuOk ? "ok" : "FAILED"}, tortoise-tab ${tortoiseTabOk ? "ok" : "FAILED"}, tortoise-tab-extra ${tortoiseTabExtraOk ? "ok" : "FAILED"}, tortoise-nested ${tortoiseNestedOk ? "ok" : "FAILED"}, terminal-close ${terminalCloseOk ? "ok" : "FAILED"}, confirm-dialogs ${confirmDialogsOk ? "ok" : "FAILED"}, pane-compact ${paneCompactOk ? "ok" : "FAILED"}, tree-pane-guard ${treePaneGuardOk ? "ok" : "FAILED"}, find-replace ${findReplaceOk ? "ok" : "FAILED"}, gear-icon ${gearIconOk ? "ok" : "FAILED"}, name-opts ${nameSearchOptsOk ? "ok" : "FAILED"}, search-path ${searchPathLabelOk ? "ok" : "FAILED"}, gutter-scroll ${gutterScrollOk ? "ok" : "FAILED"}, desktop-reveal ${desktopRevealOk ? "ok" : "FAILED"}, html-autoedit ${htmlAutoEditOk ? "ok" : "FAILED"}, inst-rows ${instRowsOk ? "ok" : "FAILED"}`);
process.exit(total === expected ? 0 : 1);
