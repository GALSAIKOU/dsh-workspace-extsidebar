/**
 * dsh-wallpaper — Client side.
 *
 * A body-layer wallpaper is invisible in stock DSH because three opaque
 * surfaces paint over the canvas: the app frame, the left sidebar column
 * (+ its inner root) and the chat panel root. All of them take their color
 * from two theme tokens, so overriding those tokens on `body` reveals the
 * wallpaper everywhere at once:
 *
 *   body {
 *     --dsw-alias-bg-base: transparent !important;         (frame / chat root)
 *     --dsw-specific-sidebar-fill: transparent !important; (sidebar column/root)
 *   }
 *
 * The `!important` beats the inline token copies the theme presenter writes
 * on `body.style`. Content surfaces (dialogs, composer card, menus, buttons)
 * use dedicated elevated/specific tokens and keep their original colors, so
 * text stays readable.
 *
 * Optional configuration persists in localStorage under `dsh.wallpaper.v1`:
 *   { enabled: boolean, image: string(url|data:), veil: number(0..1) }
 * Manage it from the DevTools console:
 *   __dshWallpaper.set({ image: 'https://example.com/bg.jpg' })
 *   __dshWallpaper.set({ veil: 0.4 })     // dim the wallpaper for readability
 *   __dshWallpaper.set({ enabled: false }) // back to the stock look
 *
 * Performance: pure declarative CSS — no scripts, listeners or timers, and
 * deliberately no backdrop-filter (blur on scrolling surfaces is the classic
 * jank source). Opaque→transparent strictly reduces overdraw, and the body
 * itself never scrolls in DSH, so the canvas background paints once. The
 * optional veil is a static fixed layer with z-index:-1: painted above the
 * canvas (the wallpaper) but below every in-flow UI surface, dimming only
 * the wallpaper — never the text.
 */

window.__ModuleLoader__.load({
  id: 'dsh-wallpaper',
  factory: () => {
    const name = 'wallpaper';

    const STORAGE_KEY = 'dsh.wallpaper.v1';
    const STYLE_ID = 'dsh-wallpaper-style';
    const VEIL_ID = 'dsh-wallpaper-veil';

    /** Neutral fallback painted under the wallpaper image if it fails to load. */
    const DARK_FALLBACK = '#151517';
    const LIGHT_FALLBACK = '#fcfdfe';

    const DEFAULTS = { enabled: true, image: '', veil: 0 };

    function isDarkTheme() {
      const body = document.body;
      return !!(body && (body.hasAttribute('data-ds-dark-theme') || body.hasAttribute('data-dsh-dark-theme')));
    }

    function clamp01(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return 0;
      return Math.min(1, Math.max(0, n));
    }

    function readPrefs() {
      const prefs = { enabled: DEFAULTS.enabled, image: DEFAULTS.image, veil: DEFAULTS.veil };
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return prefs;
        const data = JSON.parse(raw);
        if (data && typeof data === 'object') {
          if (typeof data.enabled === 'boolean') prefs.enabled = data.enabled;
          if (typeof data.image === 'string') prefs.image = data.image;
          if (data.veil !== undefined && data.veil !== null) prefs.veil = clamp01(data.veil);
        }
      } catch (error) {
        console.warn('dsh-wallpaper: bad prefs, using defaults', error);
      }
      return prefs;
    }

    function writePrefs(prefs) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
      } catch (error) {
        console.warn('dsh-wallpaper: cannot persist prefs', error);
      }
    }

    /** Keep the value safe to inline into url("..."). */
    function encodeImageUrl(image) {
      return String(image).replace(/\\/g, '%5C').replace(/"/g, '%22').replace(/\n/g, '');
    }

    function buildCss(prefs) {
      const lines = [
        'body{',
        '--dsw-alias-bg-base:transparent !important;',
        '--dsw-specific-sidebar-fill:transparent !important;',
        'background-color:',
        isDarkTheme() ? DARK_FALLBACK : LIGHT_FALLBACK,
        ' !important;',
      ];
      if (prefs.image) {
        lines.push(
          'background-image:url("' + encodeImageUrl(prefs.image) + '");',
          'background-size:cover;',
          'background-position:center;',
          'background-repeat:no-repeat;',
          'background-attachment:fixed;'
        );
      }
      lines.push('}');
      return lines.join('');
    }

    function ensureStyle() {
      let style = document.getElementById(STYLE_ID);
      if (!style) {
        style = document.createElement('style');
        style.id = STYLE_ID;
        document.head.appendChild(style);
      }
      return style;
    }

    function ensureVeil() {
      let veil = document.getElementById(VEIL_ID);
      if (!veil) {
        veil = document.createElement('div');
        veil.id = VEIL_ID;
        veil.setAttribute('aria-hidden', 'true');
        veil.style.cssText = 'position:fixed;inset:0;z-index:-1;pointer-events:none;';
        (document.body || document.documentElement).appendChild(veil);
      }
      return veil;
    }

    let observer = null;

    /** Idempotent: syncs the style/veil DOM with current prefs + theme. */
    function render() {
      const prefs = readPrefs();
      const style = ensureStyle();
      const veil = ensureVeil();
      if (!prefs.enabled) {
        style.textContent = '';
        veil.style.display = 'none';
        notifyChange();
        return;
      }
      style.textContent = buildCss(prefs);
      veil.style.display = '';
      veil.style.background = prefs.veil > 0 ? 'rgba(0,0,0,' + prefs.veil + ')' : 'transparent';
      notifyChange();
    }

    /**
     * Tell interested listeners (e.g. the workspace sidebar shell, which
     * forwards wallpaper state to the fourth column) that reveal state
     * changed. Best effort only.
     */
    function notifyChange() {
      try {
        window.dispatchEvent(new CustomEvent('dsh-wallpaper-change'));
      } catch (_eventUnavailable) {
        /* older hosts without CustomEvent: listeners re-read on next context */
      }
    }

    function cleanup() {
      document.getElementById(STYLE_ID)?.remove();
      document.getElementById(VEIL_ID)?.remove();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    }

    let registered = false;

    /**
     * Cordis plugin entry.
     * @param {object} ctx - Cordis client context
     */
    function apply(ctx) {
      // Guard against double registration under HMR / repeated apply.
      if (registered) return;
      registered = true;

      render();

      // Theme flips rewrite body attributes; the fallback color follows.
      observer = new MutationObserver(() => render());
      observer.observe(document.body, { attributes: true });

      ctx.effect(() => {
        return () => {
          cleanup();
          registered = false;
        };
      }, 'dsh-wallpaper: style injection');
    }

    /** Console control surface (also the documented configuration path). */
    const api = {
      set(patch) {
        const prefs = readPrefs();
        if (patch && typeof patch === 'object') {
          if (typeof patch.enabled === 'boolean') prefs.enabled = patch.enabled;
          if (typeof patch.image === 'string') prefs.image = patch.image;
          if (patch.veil !== undefined && patch.veil !== null) prefs.veil = clamp01(patch.veil);
        }
        writePrefs(prefs);
        render();
        return prefs;
      },
      get() {
        return readPrefs();
      },
      refresh() {
        render();
      },
    };
    window.__dshWallpaper = api;

    const exports = { name, apply };
    return exports;
  },
});
