/**
 * dsh-wallpaper — Host entry.
 *
 * The actual feature lives in the browser (client.js): a stylesheet that
 * turns the theme's opaque base/sidebar surface tokens transparent so a
 * body-layer wallpaper shows through, plus an optional wallpaper image and
 * dim veil configured in localStorage.
 *
 * This module only exists so the loader can resolve the bundle and list it
 * under Settings › Plugins; `apply` is a no-op (same carrier pattern as the
 * upstream community plugins).
 *
 * @module dsh-wallpaper
 */

export const name = 'wallpaper';

/** No host-side work; all logic is client-side. */
export function apply() {}
