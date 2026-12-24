/**
 * dsh-client-ui-layout-4col — four-column AppFrame fork of
 * @deepseek-ai/dsh-client-ui-layout (upstream 0.3.0-rc.2; upstream
 * lib/client.js unchanged through 0.3.0-rc.5).
 *
 * Divergence from upstream is additive; the three shipped tracks keep their
 * exact semantics and solve order:
 *   - a fourth grid track `workspacebar` (grid column 4) with the matching
 *     root-scoped single seat `workspacebar` (owner props
 *     {width, viewportWidth, canShow, preference, track}, mirroring `rightbar`
 *     plus the raw stored bid and track state for occupant persistence);
 *   - `computeColumns` bids the workspace track from what the rightbar track
 *     leaves, so the workspace region concedes first on narrow frames;
 *   - layout store fields workspacebar/workspacebarShown/workspacebarTrack
 *     plus actions setWorkspacebar/openWorkspacebar/closeWorkspacebar, exposed
 *     on ctx.layout as the same three methods;
 *   - a third drag handle between the rightbar and workspace tracks.
 *
 * This package is a plain-JS classic script (no build step): the module
 * wrapper, the CSS <style> injection, and the class namespace are ported
 * from the upstream build output. Everything else — the root registration
 * with its child seat declarations, the panel-info hook, the theme
 * presenter, the sidebar.left.toggle command, DocumentTitle,
 * responsive/drawer behavior, Windows titlebar and macOS vibrancy
 * adaptations — ports upstream verbatim.
 *
 * Rebased on upstream 0.3.0-rc.2, which added: the `inertProps` helper,
 * the DragHandle zero-displacement guard (the fork keeps its stricter
 * capture-liveness probe on top), `useSidebarOccupied` (drawer / collapsed
 * rail give way when no occupant holds the `sidebar` seat), sidebar/rightbar
 * width persistence through the shell's `dsh.layout.widths` snapshot store
 * (the workspacebar preference stays with the workspace-region plugin), the
 * ThemePresenter style observer, and module-level `meta.stylesheets` CSS
 * delivery. Upstream ui-layout is unchanged in 0.3.0-rc.3 through 0.3.0-rc.5,
 * so the fork version tracks 0.3.0-rc.5.4col.1. The fork keeps its own
 * inline <style> injection: it is a third-party classic-script package whose
 * classes are global anyway, and the loader's scoped-stylesheet isolation is
 * per-package opt-in.
 */
window.__ModuleLoader__.load({
  id: 'dsh-client-ui-layout-4col',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = require('react')
    var storeModule = require('@deepseek-ai/dsh-client-store')
    var defineStore = storeModule.defineStore
    var h = React.createElement
    var useCallback = React.useCallback
    var useEffect = React.useEffect
    var useLayoutEffect = React.useLayoutEffect
    var useMemo = React.useMemo
    var useRef = React.useRef
    var useState = React.useState

    /* ------------------------------------------------------------------ *
     * columns.ts — the four-track solve                                    *
     * ------------------------------------------------------------------ */

    var CENTER_MIN = 400
    var SIDEBAR_MIN = 264
    var SIDEBAR_MAX = 420
    var SIDEBAR_DEFAULT = 280
    var SIDEBAR_COLLAPSED = 56
    var SIDEBAR_AUTO_COLLAPSE = 1024
    var SIDEBAR_DRAWER_BREAKPOINT = 768
    var RIGHTBAR_MIN = 300
    var RIGHTBAR_MAX_RATIO = 0.7
    var RIGHTBAR_DEFAULT_RATIO = 0.45
    var WORKSPACEBAR_MIN = 300
    var WORKSPACEBAR_MAX_RATIO = 0.7
    var WORKSPACEBAR_DEFAULT_RATIO = 0.3

    function clampWidth(px, min, max) {
      return Math.min(max, Math.max(min, Math.round(px)))
    }

    /**
     * Solve the four column widths for one viewport frame. The rightbar
     * bids exactly as upstream; the workspacebar bids from what the rightbar
     * track leaves, so on narrow frames it shrinks first, then loses its
     * track, before the rightbar concedes anything.
     */
    function computeColumns(viewport, sidebar, rightbar, workspacebar, collapsedWidth, centeredSidebar) {
      if (collapsedWidth === undefined) collapsedWidth = SIDEBAR_COLLAPSED
      if (centeredSidebar === undefined) centeredSidebar = false
      var s = sidebar === 0 ? collapsedWidth
        : centeredSidebar ? viewport / 2
        : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX)
      var available = viewport - s - CENTER_MIN
      var r = rightbar === 0 || available < RIGHTBAR_MIN
        ? 0
        : Math.min(available, clampWidth(rightbar, RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO))
      var w = workspacebar === 0 || available - r < WORKSPACEBAR_MIN
        ? 0
        : Math.min(available - r, clampWidth(workspacebar, WORKSPACEBAR_MIN, viewport * WORKSPACEBAR_MAX_RATIO))
      return { sidebar: s, center: Math.max(0, viewport - s - r - w), rightbar: r, workspacebar: w }
    }

    /**
     * Redistribute the rightbar|workspacebar boundary for one drag frame.
     * The workspacebar bid follows the pointer; the rightbar absorbs the
     * difference while both stay within their own min/max. This is what makes
     * the middle handle a real divider: without it the workspace bid would
     * grow past the rightbar's fixed bid and the solve would clamp it straight
     * back, so the handle froze once the two tracks filled the frame.
     *
     * Once a side hits a bound, the centre column absorbs the rest, exactly
     * like the old single-column drag:
     *   - rightbar at RIGHTBAR_MIN -> the workspacebar keeps growing into the
     *     centre (the handle follows the pointer);
     *   - workspacebar at WORKSPACEBAR_MIN -> the handle stops, because it is
     *     also the workspacebar's left edge.
     * The solve order (`computeColumns`) is untouched.
     */
    function transferRightSide(viewport, sidebar, rightbarBase, workspacebarBase, dx) {
      var available = viewport - sidebar - CENTER_MIN
      var maxWorkspace = Math.min(
        viewport * WORKSPACEBAR_MAX_RATIO,
        Math.max(WORKSPACEBAR_MIN, available - RIGHTBAR_MIN),
      )
      var workspacebar = clampWidth(workspacebarBase - dx, WORKSPACEBAR_MIN, maxWorkspace)
      var rightbar = clampWidth(
        rightbarBase + workspacebarBase - workspacebar,
        RIGHTBAR_MIN,
        Math.max(RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO),
      )
      // Keep the centre's protected minimum: the handle stops at the centre
      // edge just like a window resize would.
      var workspaceCap = Math.max(WORKSPACEBAR_MIN, available - rightbar)
      if (workspacebar > workspaceCap) workspacebar = clampWidth(workspaceCap, WORKSPACEBAR_MIN, maxWorkspace)
      return { rightbar: rightbar, workspacebar: workspacebar }
    }

    /* ------------------------------------------------------------------ *
     * DocumentTitle.tsx                                                    *
     * ------------------------------------------------------------------ */

    /** Browser title selection follows the active main panel without subscribing the frame. */
    function DocumentTitle(props) {
      var showSessionTitle = props.usePanelInfo(function (info) { return info.activePanelId === null })
      var title = props.useSessions(function (state) {
        var current = Object.values(state.byId)
          .find(function (session) { return (session.retainedBy.mainView ?? 0) > 0 })?.id
        return !showSessionTitle || current === undefined ? undefined : state.byId[current]?.title
      })
      useEffect(function () {
        document.title = title === undefined ? props.productTitle : title + ' — ' + props.productTitle
        return function () { document.title = props.productTitle }
      }, [props.productTitle, title])
      return null
    }

    /* ------------------------------------------------------------------ *
     * AppFrame.module.css — hand-authored port, dsh4col- namespace         *
     * ------------------------------------------------------------------ */

    var cssText = [
      '.dsh4col-frame{position:relative;display:grid;grid-template-rows:minmax(0,1fr) auto;height:100%;box-sizing:border-box;overflow:hidden;background:var(--dsw-alias-bg-base)}',
      '.dsh4col-frame[data-animating]{transition:grid-template-columns var(--ds-transition-duration-slow) var(--ds-ease-in-out)}',
      '.dsh4col-frame[data-dragging]{transition:none}',
      /* The fourth column's occupant is sized from the solved track (unlike the
         rightbar's fixed-width sliding panel). That track is re-solved whenever
         the rightbar track flips, so ease the box too: without it the panel edge
         jumps to the final width while the grid and the drag handle glide. The
         slot wrapper is display:contents; the occupant root is its child. */
      '.dsh4col-frame[data-animating] .dsh4col-workspacebarCol > [data-slot="workspacebar"] > *{transition:width var(--ds-transition-duration-slow) var(--ds-ease-in-out)}',
      '.dsh4col-frame[data-dragging] .dsh4col-workspacebarCol > [data-slot="workspacebar"] > *{transition:none}',
      '.dsh4col-frame[data-rightbar-fullscreen] .dsh4col-workspacebarCol > [data-slot="workspacebar"] > *,.dsh4col-frame[data-rightbar-instant] .dsh4col-workspacebarCol > [data-slot="workspacebar"] > *{transition:none}',
      '[data-windows-titlebar] .dsh4col-frame{--dsh-windows-content-radius:16px;box-sizing:border-box;padding-top:var(--dsh-windows-titlebar-height);background:var(--dsw-specific-sidebar-fill)}',
      '[data-windows-titlebar] .dsh4col-centerCol{background:var(--dsw-alias-bg-base);border-radius:var(--dsh-windows-content-radius) 0 0 0;corner-shape:round}',
      "[data-windows-titlebar] .dsh4col-frame::before{content:'';position:absolute;inset:0 0 auto;height:var(--dsh-windows-titlebar-height);background:var(--dsw-specific-sidebar-fill);-webkit-app-region:drag}",
      '[data-windows-titlebar] .dsh4col-sidebarCol{border-right:none}',
      '@media (prefers-reduced-motion:reduce){.dsh4col-frame[data-animating],.dsh4col-frame[data-animating] .dsh4col-workspacebarCol > [data-slot="workspacebar"] > *{transition:none}}',
      '.dsh4col-sidebarCol{grid-column:1;grid-row:1;min-width:0;overflow:hidden;background:var(--dsw-specific-sidebar-fill);border-right:0.5px solid var(--dsw-alias-border-l3)}',
      '.dsh4col-centerCol{grid-column:2;grid-row:1;min-width:0;display:flex;flex-direction:column;overflow:hidden}',
      '.dsh4col-mainPanel{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}',
      "[data-platform='darwin'] .dsh4col-frame{background:transparent}",
      'html[data-platform=\'darwin\']{--dsh-frame-top-clearance:48px}',
      'html[data-windows-titlebar]{--dsh-frame-top-clearance:var(--dsh-windows-titlebar-height);--dsh-frame-chrome-top:var(--dsh-windows-titlebar-height)}',
      'html[data-platform=\'darwin\'],html[data-windows-titlebar]{--dsh-frame-overlay-top:calc(var(--dsh-frame-top-clearance) + 20px)}',
      'html[data-platform=\'darwin\'][data-fullscreen],html[data-windows-titlebar][data-fullscreen]{--dsh-frame-overlay-top:20px;--dsh-frame-chrome-top:0px}',
      "[data-platform='darwin'] .dsh4col-frame:not([data-sidebar-drawer]) .dsh4col-sidebarCol{border-right:none}",
      "@property --dsh-sidebar-fullscreen-fill{syntax:\"<color>\";inherits:false;initial-value:#0000}",
      "[data-platform='darwin'] .dsh4col-frame:not([data-sidebar-drawer]) .dsh4col-sidebarCol{--dsh-sidebar-fullscreen-fill:transparent;background:linear-gradient(var(--dsh-sidebar-fullscreen-fill),var(--dsh-sidebar-fullscreen-fill)),linear-gradient(to bottom,var(--dsw-specific-sidebar-wash-top),var(--dsw-specific-sidebar-wash-top-clear) 35%,var(--dsw-specific-sidebar-wash-bottom-clear) 68%,var(--dsw-specific-sidebar-wash-bottom)),var(--dsw-specific-sidebar-tint);transition:--dsh-sidebar-fullscreen-fill var(--ds-transition-duration) var(--ds-ease-in-out)}",
      "[data-platform='darwin'][data-fullscreen] .dsh4col-frame:not([data-sidebar-drawer]) .dsh4col-sidebarCol{--dsh-sidebar-fullscreen-fill:var(--dsw-specific-sidebar-fill)}",
      "@media (prefers-reduced-motion:reduce){[data-platform='darwin'] .dsh4col-frame:not([data-sidebar-drawer]) .dsh4col-sidebarCol{transition:none}}",
      "@media (prefers-reduced-transparency:reduce){[data-platform='darwin'] .dsh4col-frame:not([data-sidebar-drawer]) .dsh4col-sidebarCol{background:linear-gradient(var(--dsh-sidebar-fullscreen-fill),var(--dsh-sidebar-fullscreen-fill)),color-mix(in srgb,var(--dsw-specific-sidebar-fill) 90%,transparent)}}",
      "[data-platform='darwin'] .dsh4col-centerCol{background:var(--dsw-alias-bg-base);border-left:0.5px solid var(--dsw-alias-border-l3)}",
      /* The right and workspace tracks paint the base ground on the transparent
         frame so vibrancy never shows between the centre edge and an incoming panel. */
      "[data-platform='darwin'] .dsh4col-rightbarCol,[data-platform='darwin'] .dsh4col-workspacebarCol{background:var(--dsw-alias-bg-base)}",
      "[data-platform='darwin'] [data-sidebar-collapsed] .dsh4col-centerCol{border-left:none}",
      "[data-platform='darwin'] .dsh4col-frame[data-sidebar-collapsed]{--dsh-frame-leading-clearance:160px}",
      "[data-platform='darwin'][data-fullscreen] .dsh4col-frame[data-sidebar-collapsed]{--dsh-frame-leading-clearance:84px}",
      "[data-platform='darwin'][data-fullscreen] .dsh4col-leadingSeat{left:12px}",
      '.dsh4col-leadingSeat{position:absolute;top:11px;left:88px;z-index:15;display:flex;align-items:center;-webkit-app-region:no-drag}',
      '.dsh4col-handle{position:absolute;grid-area:1 / 1 / 2 / -1;top:0;bottom:0;width:8px;margin-left:-4px;cursor:col-resize;z-index:11;touch-action:none}',
      '.dsh4col-frame[data-animating] .dsh4col-handle{transition:left var(--ds-transition-duration-slow) var(--ds-ease-in-out)}',
      '.dsh4col-frame[data-dragging] .dsh4col-handle{transition:none}',
      '.dsh4col-frame[data-rightbar-fullscreen],.dsh4col-frame[data-rightbar-fullscreen] .dsh4col-handle,.dsh4col-frame[data-rightbar-instant],.dsh4col-frame[data-rightbar-instant] .dsh4col-handle{transition:none}',
      '@media (prefers-reduced-motion:reduce){.dsh4col-frame[data-animating] .dsh4col-handle{transition:none}}',
      /* The right column never clips: its occupant anchors a fixed-width panel to the
         column's right edge and lets the track decide whether the centre makes room. */
      '.dsh4col-rightbarCol{grid-column:3;grid-row:1;position:relative;min-width:0;overflow:visible}',
      /* Same track-not-a-box contract for the fourth column: the workspace-bound
         occupant anchors its panel to the frame's right edge. */
      '.dsh4col-workspacebarCol{grid-column:4;grid-row:1;position:relative;min-width:0;overflow:visible}',
      '.dsh4col-frame[data-sidebar-drawer]{--dsh-frame-leading-clearance:84px;overflow:clip}',
      'html:not([data-platform]) .dsh4col-frame[data-sidebar-drawer]{--dsh-frame-leading-clearance:48px}',
      '.dsh4col-frame[data-sidebar-drawer] .dsh4col-mainPanel[data-global-panel]{padding-top:max(0px,calc(48px - var(--dsh-frame-top-clearance,0px)))}',
      '.dsh4col-frame[data-sidebar-drawer] .dsh4col-sidebarCol{position:absolute;grid-area:auto;inset:0 auto 0 0;z-index:71;box-sizing:border-box;border-right:none;transform:none;visibility:visible;transition:transform var(--ds-transition-duration-slow) var(--ds-ease-in-out)}',
      '.dsh4col-frame[data-sidebar-drawer][data-sidebar-collapsed] .dsh4col-sidebarCol{transform:translateX(-100%);visibility:hidden;transition:transform var(--ds-transition-duration-slow) var(--ds-ease-in-out),visibility 0s linear var(--ds-transition-duration-slow)}',
      '.dsh4col-frame[data-sidebar-drawer][data-sidebar-instant] .dsh4col-sidebarCol{transition:none}',
      '.dsh4col-drawerMask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;z-index:70;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur);opacity:0;pointer-events:none;transition:opacity var(--ds-transition-duration-slow) var(--ds-ease-in-out)}',
      '.dsh4col-frame[data-sidebar-drawer]:not([data-sidebar-collapsed]) .dsh4col-drawerMask{opacity:1;pointer-events:auto}',
      '.dsh4col-frame[data-sidebar-drawer] .dsh4col-leadingSeat{top:11px;left:12px}',
      "[data-platform='darwin'] .dsh4col-frame[data-sidebar-drawer]{--dsh-frame-leading-clearance:160px}",
      "[data-platform='darwin'] .dsh4col-frame[data-sidebar-drawer] .dsh4col-leadingSeat{left:88px}",
      "[data-platform='darwin'][data-fullscreen] .dsh4col-frame[data-sidebar-drawer]{--dsh-frame-leading-clearance:84px}",
      "[data-platform='darwin'][data-fullscreen] .dsh4col-frame[data-sidebar-drawer] .dsh4col-leadingSeat{left:12px}",
      '@media (prefers-reduced-motion:reduce){.dsh4col-frame[data-sidebar-drawer] .dsh4col-sidebarCol,.dsh4col-frame[data-sidebar-drawer][data-sidebar-collapsed] .dsh4col-sidebarCol,.dsh4col-drawerMask{transition:none}}',
      '.dsh4col-bottomRow{grid-column:1 / -1;min-width:0;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base)}',
      '.dsh4col-overlayLayer{position:absolute;inset:0;z-index:20;pointer-events:none}',
      '.dsh4col-overlayLayer > *{pointer-events:auto}'
    ].join('\n')

    var CSS_TAG_ID = 'dsh-client-ui-layout-4col/AppFrame.module.css'
    if (typeof document !== 'undefined'
      && document.querySelector('style[data-plugin-css=' + JSON.stringify(CSS_TAG_ID) + ']') === null) {
      var styleTag = document.createElement('style')
      styleTag.dataset.plugin = 'dsh-client-ui-layout-4col'
      styleTag.dataset.pluginCss = CSS_TAG_ID
      styleTag.textContent = cssText
      document.head.appendChild(styleTag)
    }

    var css = {
      bottomRow: 'dsh4col-bottomRow',
      centerCol: 'dsh4col-centerCol',
      drawerMask: 'dsh4col-drawerMask',
      frame: 'dsh4col-frame',
      handle: 'dsh4col-handle',
      leadingSeat: 'dsh4col-leadingSeat',
      mainPanel: 'dsh4col-mainPanel',
      overlayLayer: 'dsh4col-overlayLayer',
      rightbarCol: 'dsh4col-rightbarCol',
      sidebarCol: 'dsh4col-sidebarCol',
      workspacebarCol: 'dsh4col-workspacebarCol',
    }

    /* ------------------------------------------------------------------ *
     * AppFrame.tsx                                                         *
     * ------------------------------------------------------------------ */

    /** React 19 inert semantics: the attribute only renders when truthy (upstream helper). */
    function inertProps(inert) {
      return inert ? { inert: 'inert' } : {}
    }

    /** Center column grid item (session-body building block). */
    function CenterColumn(props) {
      return h('div', Object.assign({ className: css.centerCol }, inertProps(props.inert)), props.children)
    }

    /** Subscribe to the main key without subscribing the column frame to each panel id. */
    function MainPanel(props) {
      var panelId = props.usePanelInfo(function (info) { return info.activePanelId })
      return h('div', { className: css.mainPanel, 'data-global-panel': panelId !== null || undefined },
        props.renderSlot('main', {}, { entryKey: panelId !== null ? panelId : 'conversation' }))
    }

    /**
     * Right column grid item. Zero-width unless the occupant asked for a track;
     * the occupant's panel is positioned against the column's right edge, which
     * is the workspace track's left edge whenever that track exists.
     */
    function RightbarColumn(props) {
      return h('div', Object.assign({ className: css.rightbarCol, 'data-rightbar-col': true }, inertProps(props.inert)), props.children)
    }

    /**
     * Fourth column grid item. Same track-not-a-box contract as the right
     * column: zero-width unless its occupant asked for a track, and the
     * occupant anchors its panel to this column's right edge (the frame edge).
     */
    function WorkspacebarColumn(props) {
      return h('div', Object.assign({ className: css.workspacebarCol, 'data-workspacebar-col': true }, inertProps(props.inert)), props.children)
    }

    /**
     * One drag handle: pointer capture, rAF-throttled dx reports against the
     * drag-start origin. `side` keys the hover-reveal CSS to the owning column.
     */
    function DragHandle(props) {
      var _a
      var draggingState = useState(false)
      var dragging = draggingState[0]
      var setDragging = draggingState[1]
      var origin = useRef(0)
      var latest = useRef(0)
      var frame = useRef(null)
      var capture = useRef(null)
      var moved = useRef(false)
      var callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
      callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

      var endDrag = useCallback(function () {
        var active = capture.current
        if (active === null) return
        capture.current = null
        if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
        if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
        setDragging(false)
        callbacks.current.onEnd()
      }, [])
      useEffect(function () { return endDrag }, [endDrag])

      var onPointerDown = useCallback(function (e) {
        if (e.button !== 0 || capture.current !== null) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        capture.current = { element: e.currentTarget, id: e.pointerId }
        origin.current = e.clientX
        latest.current = e.clientX
        moved.current = false
        callbacks.current.onStart()
        setDragging(true)
      }, [])
      // A capture can outlive its element in the wild (removal mid-drag,
      // iframe blur, OS gesture): the browser stops delivering, then hands
      // the next click's pointer events to a stale capture ref. Ask the DOM
      // whether the capture is actually held; a released one ignores every
      // downstream event, so a click elsewhere on the page can never reach
      // onDrag as a kilometre-wide phantom delta that clamps the column.
      var live = useCallback(function (e) {
        var active = capture.current
        if (active === null || active === void 0 || active.id !== e.pointerId) return false
        try {
          if (!active.element.hasPointerCapture(active.id)) {
            capture.current = null
            return false
          }
        } catch (_released) {
          capture.current = null
          return false
        }
        return true
      }, [])
      var onPointerMove = useCallback(function (e) {
        if (!live(e)) return
        latest.current = e.clientX
        if (e.clientX !== origin.current) moved.current = true
        // Zero-displacement moves must not schedule a frame (and, upstream
        // 0.3.0, must not let a click report a drag at all).
        if (!moved.current) return
        if (frame.current == null) {
          frame.current = requestAnimationFrame(function () {
            frame.current = null
            callbacks.current.onDrag(latest.current - origin.current)
          })
        }
      }, [live])
      var onPointerUp = useCallback(function (e) {
        if (!live(e)) return
        // A click without movement must not write the rendered width back as
        // the preference: in a concession-clamped frame that would turn the
        // visible 376px into the stored bid and lose the user's 600px.
        if (moved.current || e.clientX !== origin.current) callbacks.current.onDrag(e.clientX - origin.current)
        endDrag()
      }, [live, endDrag])
      var onPointerCancel = useCallback(function (e) {
        if ((capture.current === null || capture.current === void 0 ? void 0 : capture.current.id) === e.pointerId) endDrag()
      }, [endDrag])

      return h('div', {
        className: css.handle,
        style: { left: props.left },
        'data-side': props.side,
        'data-dragging': dragging || undefined,
        onPointerDown: onPointerDown,
        onPointerMove: onPointerMove,
        onPointerUp: onPointerUp,
        onPointerCancel: onPointerCancel,
        onLostPointerCapture: onPointerCancel,
      })
    }

    /**
     * The four-column frame. Owns the grid tracks (sidebar | center |
     * rightbar | workspacebar), the three drag handles, the column solve, and
     * the child-slot render decisions. Each column occupant owns its own
     * binding and reports the geometry it needs through ctx.layout.
     */
    function AppFrame(props) {
      var useStore = props.useStore
      var useSessions = props.useSessions
      var usePanelInfo = props.usePanelInfo
      var useFoldedLandscape = props.useFoldedLandscape
      var useSidebarOccupied = props.useSidebarOccupied
      var actions = props.actions
      var renderSlot = props.renderSlot
      var t = props.t

      var layoutInfo = useStore(function (state) { return state.layoutInfo })
      var frameRef = useRef(null)
      var viewport = layoutInfo.viewportWidth
      var foldedLandscape = useFoldedLandscape(function (matches) { return matches })
      var sidebarOccupied = useSidebarOccupied(function (occupied) { return occupied })

      // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
      useLayoutEffect(function () {
        var el = frameRef.current
        if (el === null) return
        var raf = null
        var disposed = false
        var measure = function () {
          var width = el.getBoundingClientRect().width
          if (width > 0) actions.setViewportWidth(width)
        }
        measure()
        var observer = new ResizeObserver(function () {
          if (disposed) return
          if (raf === null) {
            raf = requestAnimationFrame(function () {
              raf = null
              measure()
            })
          }
        })
        observer.observe(el)
        return function () {
          disposed = true
          observer.disconnect()
          if (raf !== null) cancelAnimationFrame(raf)
        }
      }, [actions])

      var narrow = viewport < SIDEBAR_AUTO_COLLAPSE
      var windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
      // Upstream 0.3.0: drawer mode and the collapsed rail both give way when
      // no occupant holds the sidebar seat (the rail is only a real 56px iron
      // track while an occupant can expand back into it).
      var drawer = sidebarOccupied && viewport < SIDEBAR_DRAWER_BREAKPOINT && !windowsTitlebar
      var centeredSidebar = foldedLandscape && viewport >= SIDEBAR_DRAWER_BREAKPOINT
      var sidebarCollapsed = !sidebarOccupied || (narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0)
      var drawerOpen = drawer && !sidebarCollapsed
      // Entering drawer mode from a collapsed rail hides the backing immediately.
      var _a = useState({ drawer: drawer, collapsed: sidebarCollapsed, instant: true })
      var sidebarTransition = _a[0]
      var setSidebarTransition = _a[1]
      if (sidebarTransition.drawer !== drawer || sidebarTransition.collapsed !== sidebarCollapsed) {
        setSidebarTransition({
          drawer: drawer,
          collapsed: sidebarCollapsed,
          instant: drawer && sidebarCollapsed && sidebarTransition.instant,
        })
      }
      var sidebarPreference = sidebarCollapsed
        ? 0
        : layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : layoutInfo.sidebar
      var rightbarPreference = layoutInfo.rightbar !== null && layoutInfo.rightbar !== undefined
        ? layoutInfo.rightbar : viewport * RIGHTBAR_DEFAULT_RATIO
      var workspacebarPreference = layoutInfo.workspacebar !== null && layoutInfo.workspacebar !== undefined
        ? layoutInfo.workspacebar : viewport * WORKSPACEBAR_DEFAULT_RATIO
      // Desktop reopen controls occupy the frame's shell.leading seat (macOS) or
      // the Windows caption row; neither platform keeps an icon rail.
      var darwin = document.documentElement.dataset.platform === 'darwin'
      var collapsedWidth = !sidebarOccupied || drawer || darwin || windowsTitlebar ? 0 : SIDEBAR_COLLAPSED
      // Opening on a narrow frame collapses the left sidebar. Eligibility must
      // include that space before the occupant's first shown report arrives.
      var normal = computeColumns(
        viewport,
        !layoutInfo.rightbarShown && narrow ? 0 : sidebarPreference,
        rightbarPreference,
        workspacebarPreference,
        collapsedWidth,
        centeredSidebar,
      )
      var cols = computeColumns(
        viewport,
        drawer ? 0 : sidebarPreference,
        layoutInfo.rightbarTrack ? rightbarPreference : 0,
        layoutInfo.workspacebarTrack ? workspacebarPreference : 0,
        collapsedWidth,
        centeredSidebar,
      )
      var colsRef = useRef(cols)
      colsRef.current = cols
      // The drag callbacks are stable and run through refs; the transfer solve
      // needs the live frame width and the sidebar solve of the current frame.
      var viewportRef = useRef(viewport)
      viewportRef.current = viewport
      // The drag base is the RENDERED width (the track solve), not the
      // preference solve: with two right tracks competing, the preference
      // solve overstates what the frame actually granted.
      var rightbarWidth = useRef(cols.rightbar)
      rightbarWidth.current = cols.rightbar
      var workspacebarWidth = useRef(cols.workspacebar)
      workspacebarWidth.current = cols.workspacebar

      // The drag base is the rendered width captured at drag start (grabbing a
      // concession-clamped panel must not jump back to the stored preference);
      // it stays frozen for the whole gesture so dx deltas do not compound.
      var sidebarBase = useRef(0)
      var rightbarBase = useRef(0)
      var workspacebarBase = useRef(0)
      // The middle handle transfers width between the two right tracks, so it
      // freezes the rightbar's rendered width independently of the rightbar
      // handle's own gesture state (two pointers must not share a base).
      var workspacebarRightBase = useRef(0)
      // Track-level transitions pause for the whole gesture: eased tracks would
      // detach the column edge from the pointer (AppFrame.module.css).
      var _b = useState(false)
      var dragging = _b[0]
      var setDragging = _b[1]
      // Track easing is scoped to discrete open/close and fold changes: data-animating
      // goes up when a sidebar presentation or a right-side track flips and comes
      // down at transition end (timeout as the reduced-motion/covered-frame fallback).
      // Steady-state viewport updates stay instant, and so does a toggle arriving
      // together with a viewport change — that is the responsive auto-collapse
      // firing mid window-resize, where easing would chase the live window edge.
      var _c = useState(0)
      var animating = _c[0]
      var setAnimating = _c[1]
      var trackToggle = sidebarCollapsed + ':' + layoutInfo.rightbarTrack + ':' + layoutInfo.workspacebarTrack + ':' + centeredSidebar
      var previousToggle = useRef(trackToggle)
      var previousViewport = useRef(viewport)
      // Arm the transition before child layout effects measure the new column widths.
      var animateTracks = previousViewport.current === viewport && (animating > 0 || previousToggle.current !== trackToggle)
      useLayoutEffect(function () {
        var viewportChanged = previousViewport.current !== viewport
        previousViewport.current = viewport
        if (viewportChanged) {
          previousToggle.current = trackToggle
          setAnimating(0)
          return
        }
        if (previousToggle.current === trackToggle) return
        previousToggle.current = trackToggle
        setAnimating(function (token) { return token + 1 })
      }, [trackToggle, viewport])
      useEffect(function () {
        if (animating === 0) return
        var frame = frameRef.current
        if (frame === null) return
        var settle = function () { setAnimating(0) }
        var onTransitionEnd = function (event) {
          if (event.target === frame && event.propertyName === 'grid-template-columns') settle()
        }
        frame.addEventListener('transitionend', onTransitionEnd)
        var timer = setTimeout(settle, 600)
        return function () {
          frame.removeEventListener('transitionend', onTransitionEnd)
          clearTimeout(timer)
        }
      }, [animating])
      var onDragEnd = useCallback(function () { setDragging(false) }, [])
      var onSidebarStart = useCallback(function () {
        sidebarBase.current = colsRef.current.sidebar
        setDragging(true)
      }, [])
      var onSidebarDrag = useCallback(function (dx) {
        actions.setSidebar(sidebarBase.current + dx)
      }, [actions])
      var onRightbarStart = useCallback(function () {
        rightbarBase.current = rightbarWidth.current
        setDragging(true)
      }, [])
      var onRightbarDrag = useCallback(function (dx) {
        actions.setRightbar(rightbarBase.current - dx)
      }, [actions])
      var onWorkspacebarStart = useCallback(function () {
        workspacebarBase.current = workspacebarWidth.current
        workspacebarRightBase.current = rightbarWidth.current
        setDragging(true)
      }, [])
      var onWorkspacebarDrag = useCallback(function (dx) {
        var live = colsRef.current
        // With no rightbar track this handle is the frame-side splitter: the
        // workspacebar grows into the centre exactly as it always has. The
        // transfer form only applies when there is a rightbar to trade with.
        if (live.rightbar > 0) {
          var pair = transferRightSide(
            viewportRef.current,
            live.sidebar,
            workspacebarRightBase.current,
            workspacebarBase.current,
            dx,
          )
          // One mutation: two separate actions would notify twice and re-run
          // both persistence effects per pointer frame.
          actions.setRightSidePair(pair.rightbar, pair.workspacebar)
        } else {
          actions.setWorkspacebar(workspacebarBase.current - dx)
        }
      }, [actions])
      var productTitle = (typeof process !== 'undefined' && process.env && process.env.DSH_CLIENT_TITLE) || t('brand.localBuild')
      // The rendered template lets the grid solve the squeeze natively: the centre
      // declares its protected minimum and each right-side column bids up to the
      // clamped preference, so a window resize lands in the same layout pass as
      // the frame edge. The JS solve lags the viewport by a ResizeObserver + rAF
      // frame; cols keeps only the discrete decisions (track present, collapse
      // state) and the drag base.
      // The template carries the SOLVED bids, not the raw preferences: with
      // two right-side tracks competing, letting CSS size both to their
      // preference maxima over-grants the frame, shrinks the centre below
      // its protected minimum, and lets the rightbar panel paint over the
      // workspace track (the occupant panel is sized from the same solve).
      var anyRightTrack = cols.rightbar !== 0 || cols.workspacebar !== 0
      var rightbarMax = cols.rightbar
      var workspacebarMax = cols.workspacebar
      var sidebarWidth = drawer
        ? Math.min(layoutInfo.sidebar || SIDEBAR_DEFAULT, Math.max(0, viewport - 48))
        : cols.sidebar
      var sidebarAnimating = animateTracks && !dragging
      var sidebar = useMemo(function () {
        return renderSlot('sidebar', {
          collapsed: sidebarCollapsed,
          width: sidebarWidth,
          drawer: drawer,
          animating: sidebarAnimating,
        })
      }, [renderSlot, sidebarCollapsed, sidebarWidth, drawer, sidebarAnimating])
      var main = useMemo(function () {
        return h(MainPanel, { usePanelInfo: usePanelInfo, renderSlot: renderSlot })
      }, [usePanelInfo, renderSlot])
      var overlays = useMemo(function () { return renderSlot('shell.overlay', {}) }, [renderSlot])
      // The leading seat serves drawers and fully hidden macOS sidebars.
      // Windows native captions keep their controls in the caption row instead.
      var leading = useMemo(function () { return renderSlot('shell.leading', {}) }, [renderSlot])
      var leadingMounted = drawer || (darwin && sidebarCollapsed)
      var frameStyle = {
        gridTemplateColumns:
          cols.sidebar + 'px minmax(' + (anyRightTrack ? CENTER_MIN : 0) + 'px, 1fr)'
          + ' minmax(0px, ' + rightbarMax + 'px)'
          + ' minmax(0px, ' + workspacebarMax + 'px)',
      }
      if (windowsTitlebar) frameStyle['--dsh-windows-sidebar-width'] = cols.sidebar + 'px'

      return h('div', {
        ref: frameRef,
        className: css.frame,
        style: frameStyle,
        'data-sidebar-collapsed': sidebarCollapsed || undefined,
        'data-sidebar-drawer': drawer || undefined,
        'data-sidebar-instant': drawer && sidebarCollapsed && sidebarTransition.instant || undefined,
        'data-rightbar-collapsed': cols.rightbar === 0 || undefined,
        'data-rightbar-fullscreen': layoutInfo.rightbarFullscreen || undefined,
        'data-rightbar-instant': layoutInfo.rightbarInstant || undefined,
        'data-workspacebar-collapsed': cols.workspacebar === 0 || undefined,
        'data-dragging': dragging || undefined,
        'data-animating': animateTracks || undefined,
      },
        h(DocumentTitle, {
          productTitle: productTitle,
          useSessions: useSessions,
          usePanelInfo: usePanelInfo,
        }),
        drawer && h('div', {
          className: css.drawerMask,
          'data-sidebar-mask': true,
          'aria-hidden': true,
          onClick: drawerOpen ? function () { actions.toggleSidebar() } : undefined,
        }),
        h('div', Object.assign({
          className: css.sidebarCol,
          style: drawer ? { width: sidebarWidth } : undefined,
        }, inertProps(drawer && sidebarCollapsed)), sidebar),
        h(CenterColumn, { inert: drawerOpen }, main),
        h(RightbarColumn, { inert: drawerOpen },
          // The rightbar seat keeps the preference solve: its occupant
          // persists this width and self-collapses on !canShow, so the
          // track-conceded solve must not reach it. (The two solves agree
          // for the rightbar bid anyway — only the workspacebar bid is
          // concession-aware.) The template sizes the track from the solve;
          // a panel wider than its track overflows left over the centre,
          // never over the workspace track.
          renderSlot('rightbar', {
            width: normal.rightbar,
            viewportWidth: viewport,
            canShow: normal.rightbar > 0,
          })),
        h(WorkspacebarColumn, { inert: drawerOpen },
          renderSlot('workspacebar', {
            width: cols.workspacebar,
            viewportWidth: viewport,
            canShow: cols.workspacebar > 0,
            // The raw stored bid (the user's preference) and the track state,
            // so the occupant persists what the user set rather than the
            // transiently-clamped solve it observes as `width`.
            preference: workspacebarPreference,
            track: layoutInfo.workspacebarTrack,
          })),
        h('div', Object.assign({
          className: css.bottomRow,
          'data-shell-bottom': true,
        }, inertProps(drawerOpen)), renderSlot('shell.bottom', {})),
        h('div', { className: css.overlayLayer, 'data-shell-overlay': true }, overlays),
        leadingMounted && h('div', Object.assign({
          className: css.leadingSeat,
          'data-shell-leading': true,
        }, inertProps(drawerOpen)), leading),
        /* The collapsed rail is fixed-width: no resize handle while closed. */
        !drawer && !centeredSidebar && !sidebarCollapsed && h(DragHandle, {
          side: 'sidebar',
          left: cols.sidebar,
          onStart: onSidebarStart,
          onDrag: onSidebarDrag,
          onEnd: onDragEnd,
        }),
        /* The rightbar handle rides the rightbar column's left edge, which sits
           left of the workspace track whenever that track exists. */
        layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && cols.rightbar > 0 && h(DragHandle, {
          side: 'rightbar',
          left: viewport - cols.workspacebar - cols.rightbar,
          onStart: onRightbarStart,
          onDrag: onRightbarDrag,
          onEnd: onDragEnd,
        }),
        /* The workspacebar handle rides the frame's right edge (its column's
           right edge), marking the workspace panel's left edge. */
        layoutInfo.workspacebarShown && cols.workspacebar > 0 && h(DragHandle, {
          side: 'workspacebar',
          left: viewport - cols.workspacebar,
          onStart: onWorkspacebarStart,
          onDrag: onWorkspacebarDrag,
          onEnd: onDragEnd,
        }))
    }

    /* ------------------------------------------------------------------ *
     * stores.ts — layout store (defineStore from the seeded module table)  *
     * ------------------------------------------------------------------ */

    /**
     * Create the layout panel store handle. Sidebar/rightbar/workspacebar
     * semantics mirror upstream: the sidebar preference IS its width; the two
     * right-side regions initialize at a ratio of the frame on first opening
     * and keep their px preference across resizes and close. Drag writes clamp
     * to the current frame's range. Narrow sidebar toggles change only the
     * expansion override; opening a right-side region clears that override.
     * Upstream 0.3.0 seeds the sidebar/rightbar widths from the shell's
     * persisted `dsh.layout.widths` snapshot.
     */
    var LAYOUT_WIDTHS_STORAGE_KEY = 'dsh.layout.widths'

    function savedWidth(saved, key) {
      if (typeof saved !== 'object' || saved === null) return undefined
      var width = saved[key]
      return typeof width === 'number' && Number.isFinite(width) ? width : undefined
    }

    function restoreWidths(saved) {
      var sidebar = savedWidth(saved, 'sidebar')
      var rightbar = savedWidth(saved, 'rightbar')
      return {
        sidebar: sidebar === undefined || sidebar <= 0 ? SIDEBAR_DEFAULT : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX),
        rightbar: rightbar === undefined ? null : Math.max(RIGHTBAR_MIN, Math.round(rightbar)),
      }
    }

    function createLayoutStore(saved) {
      var widths = restoreWidths(saved)
      return defineStore({
        init: function () {
          return {
            panelInfo: { activePanelId: null },
            layoutInfo: {
              sidebar: widths.sidebar,
              viewportWidth: window.innerWidth,
              narrowExpanded: false,
              rightbar: widths.rightbar,
              rightbarShown: false,
              rightbarTrack: false,
              rightbarFullscreen: false,
              rightbarInstant: false,
              workspacebar: null,
              workspacebarShown: false,
              workspacebarTrack: false,
            },
          }
        },
        actions: {
          selectPanel: function (d, panelId) {
            d.panelInfo.activePanelId = panelId
            if (d.layoutInfo.viewportWidth < SIDEBAR_DRAWER_BREAKPOINT) d.layoutInfo.narrowExpanded = false
          },
          retainMainPanels: function (d, panelIds) {
            if (d.panelInfo.activePanelId !== null && !panelIds.includes(d.panelInfo.activePanelId)) {
              d.panelInfo.activePanelId = null
            }
          },
          setSidebar: function (d, px) {
            d.layoutInfo.rightbarInstant = false
            d.layoutInfo.sidebar = clampWidth(px, SIDEBAR_MIN, SIDEBAR_MAX)
          },
          toggleSidebar: function (d) {
            d.layoutInfo.rightbarInstant = false
            if (d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) d.layoutInfo.narrowExpanded = !d.layoutInfo.narrowExpanded
            else d.layoutInfo.sidebar = d.layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : 0
          },
          setViewportWidth: function (d, width) {
            if (d.layoutInfo.viewportWidth === width) return
            d.layoutInfo.rightbarInstant = false
            if ((d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) !== (width < SIDEBAR_AUTO_COLLAPSE)
              || (d.layoutInfo.viewportWidth < SIDEBAR_DRAWER_BREAKPOINT) !== (width < SIDEBAR_DRAWER_BREAKPOINT)) {
              d.layoutInfo.narrowExpanded = false
            }
            d.layoutInfo.viewportWidth = width
          },
          setRightbar: function (d, px) {
            d.layoutInfo.rightbarInstant = false
            d.layoutInfo.rightbar = clampWidth(px, RIGHTBAR_MIN, Math.max(RIGHTBAR_MIN, d.layoutInfo.viewportWidth * RIGHTBAR_MAX_RATIO))
          },
          openRightbar: function (d, track, fullscreen) {
            if (!d.layoutInfo.rightbarShown || d.layoutInfo.rightbarTrack !== track || d.layoutInfo.rightbarFullscreen !== fullscreen) {
              d.layoutInfo.rightbarInstant = d.layoutInfo.rightbarFullscreen && !fullscreen
            }
            if (!d.layoutInfo.rightbarShown && d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) d.layoutInfo.narrowExpanded = false
            d.layoutInfo.rightbar = d.layoutInfo.rightbar !== null && d.layoutInfo.rightbar !== undefined
              ? d.layoutInfo.rightbar
              : Math.max(RIGHTBAR_MIN, Math.round(d.layoutInfo.viewportWidth * RIGHTBAR_DEFAULT_RATIO))
            d.layoutInfo.rightbarShown = true
            d.layoutInfo.rightbarTrack = track
            d.layoutInfo.rightbarFullscreen = fullscreen
          },
          closeRightbar: function (d) {
            if (d.layoutInfo.rightbarShown) d.layoutInfo.rightbarInstant = d.layoutInfo.rightbarFullscreen
            d.layoutInfo.rightbarShown = false
            d.layoutInfo.rightbarTrack = false
            d.layoutInfo.rightbarFullscreen = false
          },
          setWorkspacebar: function (d, px) {
            d.layoutInfo.rightbarInstant = false
            d.layoutInfo.workspacebar = clampWidth(px, WORKSPACEBAR_MIN, Math.max(WORKSPACEBAR_MIN, d.layoutInfo.viewportWidth * WORKSPACEBAR_MAX_RATIO))
          },
          // One commit for a two-column gesture: the middle handle moves the
          // rightbar|workspacebar boundary without splitting into two store
          // notifications (and two persistence passes) per drag frame.
          setRightSidePair: function (d, rightbarPx, workspacebarPx) {
            d.layoutInfo.rightbarInstant = false
            d.layoutInfo.rightbar = clampWidth(rightbarPx, RIGHTBAR_MIN, Math.max(RIGHTBAR_MIN, d.layoutInfo.viewportWidth * RIGHTBAR_MAX_RATIO))
            d.layoutInfo.workspacebar = clampWidth(workspacebarPx, WORKSPACEBAR_MIN, Math.max(WORKSPACEBAR_MIN, d.layoutInfo.viewportWidth * WORKSPACEBAR_MAX_RATIO))
          },
          openWorkspacebar: function (d, track) {
            if (!d.layoutInfo.workspacebarShown && d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) d.layoutInfo.narrowExpanded = false
            d.layoutInfo.workspacebar = d.layoutInfo.workspacebar !== null && d.layoutInfo.workspacebar !== undefined
              ? d.layoutInfo.workspacebar
              : Math.max(WORKSPACEBAR_MIN, Math.round(d.layoutInfo.viewportWidth * WORKSPACEBAR_DEFAULT_RATIO))
            d.layoutInfo.workspacebarShown = true
            d.layoutInfo.workspacebarTrack = track
          },
          closeWorkspacebar: function (d) {
            d.layoutInfo.workspacebarShown = false
            d.layoutInfo.workspacebarTrack = false
          },
        },
      })
    }

    /**
     * Persist the sidebar/rightbar width preference into the shell's
     * snapshot store (upstream 0.3.0). The rightbar is only saved after it
     * has actually been resized once: a freshly-opened ratio default must
     * not overwrite a stored width it never saw. The workspacebar is
     * deliberately absent — its preference belongs to the workspace-region
     * plugin's own persistence (`dsh.workspace-region.v1.prefs.v2`), so the
     * two stores never fight over one track.
     */
    function saveLayoutWidths(instance, target) {
      var initial = instance.getSnapshot().layoutInfo
      var rightbar = initial.rightbar
      var saved = { sidebar: initial.sidebar, rightbar: initial.rightbar }
      return instance.subscribe(function () {
        var next = instance.getSnapshot().layoutInfo
        var resized = rightbar !== null && next.rightbar !== rightbar
        var widths = {
          sidebar: next.sidebar,
          rightbar: resized ? next.rightbar : saved.rightbar,
        }
        rightbar = next.rightbar
        if (widths.sidebar === saved.sidebar && widths.rightbar === saved.rightbar) return
        saved = widths
        target.set(widths)
      })
    }

    /* ------------------------------------------------------------------ *
     * service.ts — ctx.layout face                                         *
     * ------------------------------------------------------------------ */

    /**
     * LayoutController: the cross-plugin panel-action face behind ctx.layout.
     * Ported from upstream plus the workspacebar report methods (the
     * workspace region's occupant owns its shown/track state exactly like the
     * session sidebar owns the rightbar's).
     */
    function LayoutController(panels, hasMainPanel, panelInfo) {
      this.panels = panels
      this.hasMainPanel = hasMainPanel
      this.panelInfo = panelInfo
      this.navigation = new AbortController()
    }
    LayoutController.prototype.selectPanel = function (panelId) {
      if (panelId !== null && !this.hasMainPanel(panelId)) {
        throw new Error('layout.selectPanel: main panel "' + panelId + '" is not registered')
      }
      this.navigation.abort()
      this.panels.selectPanel(panelId)
    }
    LayoutController.prototype.beginNavigation = function () {
      this.navigation.abort()
      this.navigation = new AbortController()
      return this.navigation.signal
    }
    LayoutController.prototype.dispose = function () {
      this.navigation.abort()
    }
    LayoutController.prototype.toggleSidebar = function () {
      this.panels.toggleSidebar()
    }
    LayoutController.prototype.openRightbar = function (track, fullscreen) {
      this.panels.openRightbar(track, fullscreen)
    }
    LayoutController.prototype.closeRightbar = function () {
      this.panels.closeRightbar()
    }
    LayoutController.prototype.setWorkspacebar = function (px) {
      this.panels.setWorkspacebar(px)
    }
    LayoutController.prototype.openWorkspacebar = function (track) {
      this.panels.openWorkspacebar(track)
    }
    LayoutController.prototype.closeWorkspacebar = function () {
      this.panels.closeWorkspacebar()
    }

    /* ------------------------------------------------------------------ *
     * shortcut-locales.ts + theme-presenter.ts (verbatim ports)            *
     * ------------------------------------------------------------------ */

    var shortcutLocales = {
      zh: { toggle: '展开／收起左侧栏' },
      en: { toggle: 'Toggle left sidebar' },
      ja: { toggle: '左サイドバーを切り替え' },
      es: { toggle: 'Alternar barra lateral izquierda' },
      fr: { toggle: 'Basculer la barre latérale gauche' },
      de: { toggle: 'Linke Seitenleiste umschalten' },
      ru: { toggle: 'Переключить левую боковую панель' },
      pt: { toggle: 'Alternar barra lateral esquerda' },
    }

    var DARK_ATTRIBUTE = 'data-ds-dark-theme'
    var THEME_SOURCE_ATTRIBUTE = 'data-ds-theme-source'
    var CONTENT_FONT_SIZE_VARIABLE = '--dsh-content-font-size'
    var FONT_SIZE_VARIABLES = {
      text: CONTENT_FONT_SIZE_VARIABLE,
      code: '--dsh-code-font-size',
      terminal: '--dsh-terminal-font-size',
    }
    var FONT_FAMILY_VARIABLES = {
      text: '--dsh-font-family-text',
      code: '--dsh-font-family-code',
      terminal: '--dsh-font-family-terminal',
    }

    /** Applies theme snapshots to the document; one instance per plugin fiber. */
    function ThemePresenter() {
      this.appliedTokens = []
      this.themeColorMeta = document.createElement('meta')
      this.themeColorMeta.name = 'theme-color'
      this.styleObserver = undefined
    }
    ThemePresenter.prototype.apply = function (snapshot) {
      var scheme = snapshot.active.colorScheme
      document.documentElement.style.colorScheme = scheme
      document.documentElement.setAttribute(THEME_SOURCE_ATTRIBUTE,
        snapshot.preference === 'system' ? 'system' : scheme)
      var body = document.body
      if (scheme === 'dark') body.setAttribute(DARK_ATTRIBUTE, '')
      else body.removeAttribute(DARK_ATTRIBUTE)
      for (var role in FONT_SIZE_VARIABLES) {
        body.style.setProperty(FONT_SIZE_VARIABLES[role], snapshot.fontSizes[role] + 'px')
      }
      for (var kind in FONT_FAMILY_VARIABLES) {
        var list = snapshot.fontFamilies[kind]
        if (list === '') body.style.removeProperty(FONT_FAMILY_VARIABLES[kind])
        else body.style.setProperty(FONT_FAMILY_VARIABLES[kind], list)
      }
      for (var i = 0; i < this.appliedTokens.length; i++) body.style.removeProperty(this.appliedTokens[i])
      this.appliedTokens = []
      for (var name in snapshot.active.tokens) {
        body.style.setProperty(name, snapshot.active.tokens[name])
        this.appliedTokens.push(name)
      }
      this.refreshThemeColor()
    }
    ThemePresenter.prototype.refreshThemeColor = function () {
      this.themeColorMeta.content = getComputedStyle(document.body).backgroundColor
      if (!this.themeColorMeta.isConnected) document.head.append(this.themeColorMeta)
    }
    // Upstream 0.3.0: <style> churn (theme swap, HMR) must recolor the native
    // window chrome, which reads the theme-color meta; the observer watches
    // the head for any style-node insertion, removal, or text change.
    ThemePresenter.prototype.start = function () {
      if (this.styleObserver !== undefined) return
      var self = this
      var isStyle = function (node) { return node !== null && node !== undefined && node.nodeName === 'STYLE' }
      var hasStyle = function (list) {
        for (var i = 0; i < list.length; i++) { if (isStyle(list[i])) return true }
        return false
      }
      this.styleObserver = new MutationObserver(function (changes) {
        for (var i = 0; i < changes.length; i++) {
          var change = changes[i]
          var parent = change.target.parentNode
          if (isStyle(change.target) || (parent !== null && parent !== undefined && isStyle(parent))
            || hasStyle(change.addedNodes) || hasStyle(change.removedNodes)) {
            self.refreshThemeColor()
            return
          }
        }
      })
      this.styleObserver.observe(document.head, { childList: true, subtree: true, characterData: true })
    }
    ThemePresenter.prototype.dispose = function () {
      if (this.styleObserver !== undefined) {
        this.styleObserver.disconnect()
        this.styleObserver = undefined
      }
      document.documentElement.style.removeProperty('color-scheme')
      document.documentElement.removeAttribute(THEME_SOURCE_ATTRIBUTE)
      var body = document.body
      body.removeAttribute(DARK_ATTRIBUTE)
      for (var role in FONT_SIZE_VARIABLES) body.style.removeProperty(FONT_SIZE_VARIABLES[role])
      for (var kind in FONT_FAMILY_VARIABLES) body.style.removeProperty(FONT_FAMILY_VARIABLES[kind])
      for (var j = 0; j < this.appliedTokens.length; j++) body.style.removeProperty(this.appliedTokens[j])
      this.appliedTokens = []
      this.themeColorMeta.remove()
    }

    /* ------------------------------------------------------------------ *
     * index.ts — plugin body                                               *
     * ------------------------------------------------------------------ */

    /** Required services (cordis fiber inject — the loader passes all module exports as an object plugin). */
    var inject = ['slots', 'theme', 'locale', 'shortcuts']

    /**
     * Client plugin body: provide ctx.layout, then one register() call —
     * AppFrame into 'root' with its child-slot declarations (now including
     * the workspacebar seat), the layout store seat, and the shared root
     * instance supplying commands and the panel-info source.
     */
    function apply(ctx) {
      ctx.effect(function () {
        return ctx.locale.register('shortcuts.layout', shortcutLocales)
      }, 'layout: command labels')
      var t = ctx.locale.bind('shortcuts.layout')

      ctx.effect(function () {
        // Headless profiles can instantiate client registrations without browser media APIs.
        var query = typeof matchMedia === 'function'
          ? matchMedia('(device-posture: folded) and (orientation: landscape)') : undefined
        var foldedLandscape = {
          getSnapshot: function () { return query ? query.matches : false },
          subscribe: function (listener) {
            if (query) query.addEventListener('change', listener)
            return function () { if (query) query.removeEventListener('change', listener) }
          },
        }
        // Upstream 0.3.0: restore the sidebar/rightbar widths from the shell's
        // persisted snapshot, then keep writing solved widths back to it.
        var savedWidths = storeModule.createSnapshotStore(null, { persist: { name: LAYOUT_WIDTHS_STORAGE_KEY } })
        var handle = createLayoutStore(savedWidths.getSnapshot())
        var instance = handle.create()
        var store = Object.assign({}, handle, { create: function () { return instance } })
        var disposeWidths = saveLayoutWidths(instance, savedWidths)
        var retainMainPanels = function () {
          instance.actions.retainMainPanels(ctx.slots.entries('main').flatMap(function (entry) {
            return entry.options.key === undefined ? [] : [entry.options.key]
          }))
        }
        var panelInfo = {
          getSnapshot: function () { return instance.getSnapshot().panelInfo },
          subscribe: function (listener) { return instance.subscribe(listener) },
        }
        // Upstream 0.3.0: whether any occupant holds the sidebar seat decides
        // the drawer mode and the collapsed rail width (the hooks injected
        // with the root registration below).
        var sidebarOccupied = {
          getSnapshot: function () { return ctx.slots.entries('sidebar').length > 0 },
          subscribe: function (listener) { return ctx.slots.subscribe('sidebar', listener) },
        }
        var layout = new LayoutController(
          instance.actions,
          function (id) {
            return ctx.slots.entries('main').some(function (entry) { return entry.options.key === id })
          },
          panelInfo,
        )
        var disposePanelInfo = ctx.slots.provideRoot({ hooks: { panelInfo: layout.panelInfo } })
        var disposeService = ctx.reflect.provide('layout', layout)
        var disposeRegistration = ctx.slots.register({
          name: 'root',
          locale: 'common',
          children: {
            'sidebar': { kind: 'single', scope: 'root' },
            'main': { kind: 'keyed', scope: 'root' },
            'rightbar': { kind: 'single', scope: 'root' },
            'workspacebar': { kind: 'single', scope: 'root' },
            'shell.bottom': { kind: 'single', scope: 'root' },
            'shell.overlay': { kind: 'list', scope: 'root' },
            'shell.leading': { kind: 'single', scope: 'root' },
          },
          store: store,
          inject: function () { return { hooks: { foldedLandscape: foldedLandscape, sidebarOccupied: sidebarOccupied } } },
        }, AppFrame)
        var disposeShortcut = ctx.shortcuts.register({
          id: 'sidebar.left.toggle',
          label: function () { return t('toggle') },
          aliases: ['sidebar', 'toggle left sidebar'],
          defaults: {
            'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
            'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
            'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
            'web:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
            'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
          },
          regions: ['page', 'editable'],
          modals: ['sidebar'],
          resolve: function (p) {
            return p.modal !== null && p.modal !== 'sidebar'
              ? { status: 'pass' }
              : { status: 'handled', run: function () { layout.toggleSidebar() } }
          },
        })
        var disposePanels = ctx.slots.subscribe('main', retainMainPanels)
        retainMainPanels()
        return function () {
          disposeShortcut()
          layout.dispose()
          disposePanels()
          disposeRegistration()
          disposePanelInfo()
          disposeWidths()
          // provide()'s disposer settles asynchronously; teardown is synchronous fire-and-forget.
          void disposeService()
        }
      }, 'ui-layout-4col: service + root registration')

      // Theme presentation: pure DOM writes from resolved snapshots — initial
      // state through the getter once, then event-driven only; no React path.
      ctx.effect(function () {
        var presenter = new ThemePresenter()
        presenter.start()
        presenter.apply(ctx.theme.getTheme())
        var off = ctx.on('theme/change', function (snapshot) { presenter.apply(snapshot) })
        return function () {
          off()
          presenter.dispose()
        }
      }, 'ui-layout-4col: theme presenter')
    }

    exports.LayoutController = LayoutController
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
