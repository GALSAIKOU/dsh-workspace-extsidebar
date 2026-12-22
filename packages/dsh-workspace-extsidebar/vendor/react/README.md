# Vendored React runtime (React 18.3.1)

Used by the standalone Workbench UI (`standalone/`) so its renderer no longer
needs React from the DSH client module loader.

- Upstream packages: `react@18.3.1`, `react-dom@18.3.1` (MIT, see `LICENSE`).
- Files: `react.production.min.js`, `react-dom.production.min.js` from the
  upstream `umd/` folders; classic-script UMD globals `React` / `ReactDOM`,
  served by the daemon under `/assets/vendor/`.
- No build step and no runtime npm install; keep these files pinned. When
  upgrading, replace both files + `LICENSE`, verify npm `dist.integrity`
  (sha512) for the tarballs, and rerun the full gate.
- Tarball integrity at vendoring time:
  - `react@18.3.1`: `sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ==`
  - `react-dom@18.3.1`: `sha512-5m4nQKp+rZRb09LNH59GM4BxTh9251/ylbKIbpe7TpGxfJ+9kv6BLkLBXIjjspbgbnIBNqlI23tRnTWT0snUIw==`
