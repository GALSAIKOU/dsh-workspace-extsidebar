# dsh-client-layout-4col

Four-column fork of the DSH shell layout plugin `@deepseek-ai/dsh-client-ui-layout`
(upstream 0.2.2-rc.5). It contributes the same `AppFrame` shell with one added
layout region:

```
| sidebar | main (conversation / global panels) | rightbar (session-bound) | workspacebar (workspace-bound) |
```

## What changed (additive only)

- a fourth CSS Grid track `workspacebar` (grid column 4) and the matching
  root-scoped single slot `workspacebar`, owner props
  `{ width, viewportWidth, canShow, preference, track }` mirroring `rightbar`
  plus the raw stored bid and track state (the occupant persists the
  preference, not the transiently-clamped solve);
- `computeColumns` bids the workspace track from what the rightbar track
  leaves, so on narrow frames the workspace region loses its track first,
  then the rightbar shrinks to 300px, loses its track, and only then may the
  center drop below its 400px minimum;
- layout store fields `workspacebar` / `workspacebarShown` / `workspacebarTrack`
  and actions `setWorkspacebar(px)` / `openWorkspacebar(track)` /
  `closeWorkspacebar()`, exposed on `ctx.layout` as the same three methods;
- a third drag handle between the rightbar and workspace tracks
  (desktop `primary+alt` drag, rAF-throttled, pointer capture);
- the workspace occupant's root box eases its `width` with the same
  duration/easing as `grid-template-columns` while `data-animating` is set, so
  the fourth column's panel edge, its drag handle and the grid keep one
  boundary when the rightbar track flips; drags, rightbar
  fullscreen/instant and `prefers-reduced-motion` stay instant (the occupant
  root lives under the slot's `display:contents` wrapper, not directly under
  the column);
- CSS is hand-authored under a `dsh4col-` class namespace and injected once
  per materialization behind a `data-plugin-css` style tag.

Everything else — the `root` slot registration with its child seat
declarations, the `panelInfo` hook, the theme presenter, the
`sidebar.left.toggle` command, `DocumentTitle`, responsive/drawer behavior,
Windows titlebar and macOS vibrancy adaptations — ports upstream verbatim.

## Installation

Installed with `plugin_manager install_bundle <absolute directory>`; the
bundle's `cordis.patch.yml` disables the shipped `ui-layout` row and inserts
this package's row (`ui-layout-4col`), so the shell boots with the fork as
the single `root` occupant and `ctx.layout` provider.

## Upgrade note

When DSH ships a new `dsh-client-ui-layout`, diff the upstream
`src/client/` changes against this fork and port them manually; the patch
row ids stay stable across releases, so no reconfiguration is needed.
