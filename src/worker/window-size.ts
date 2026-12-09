/**
 * Panel size → real browser window size.
 *
 * The watch panel shows a screencast frame. By default resizing the panel only
 * scales that frame; with the panel's size-sync toggle unlocked, the panel
 * reports its live-image box and the worker resizes the REAL Chrome window so
 * the page reflows at the size the user is drawing. The page viewport is not
 * the window: Chrome's own frame (tab strip / toolbar / borders) sits outside
 * it, so the target window is the requested viewport plus that delta, measured
 * from the page (`outerWidth - innerWidth`).
 */

export interface WindowBoundsTarget {
  left?: number
  top?: number
  width: number
  height: number
  windowState: 'normal'
}

/** Chrome refuses slivers; below this a resize is not worth sending. */
export const MIN_VIEWPORT_WIDTH = 320
export const MIN_VIEWPORT_HEIGHT = 200
/** A sanity ceiling; the OS clamps to the display anyway. */
export const MAX_VIEWPORT_WIDTH = 3840
export const MAX_VIEWPORT_HEIGHT = 2160

/** Keep a requested viewport inside a sane range (a sliver is unusable). */
export function clampViewportSize(width: number, height: number): { width: number; height: number } {
  return {
    width: Math.min(MAX_VIEWPORT_WIDTH, Math.max(MIN_VIEWPORT_WIDTH, Math.round(width))),
    height: Math.min(MAX_VIEWPORT_HEIGHT, Math.max(MIN_VIEWPORT_HEIGHT, Math.round(height))),
  }
}

/**
 * Bounds for the panel's "fit to sidebar" emulation (`Emulation.setDeviceMetricsOverride`).
 * Emulation is not bound by the OS window, so the floor is lower than the window
 * floor above: a sidebar-narrow phone layout (~280 px) must stay reachable.
 */
export const MIN_EMULATED_WIDTH = 240
export const MIN_EMULATED_HEIGHT = 160

/**
 * Keep an emulated viewport inside a sane range and on whole CSS pixels.
 * Callers validate finiteness first; a non-finite input is clamped to the floor
 * rather than leaking NaN into a CDP command.
 */
export function clampEmulatedViewport(width: number, height: number): { width: number; height: number } {
  const fit = (value: number, min: number, max: number): number =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min
  return {
    width: fit(width, MIN_EMULATED_WIDTH, MAX_VIEWPORT_WIDTH),
    height: fit(height, MIN_EMULATED_HEIGHT, MAX_VIEWPORT_HEIGHT),
  }
}

/** Device pixel ratio range for the emulated viewport. */
export const MIN_DEVICE_SCALE_FACTOR = 1
export const MAX_DEVICE_SCALE_FACTOR = 3

/**
 * Normalise the emulated device pixel ratio to [1, 3] with two decimals.
 * Anything that is not a finite number (absent, NaN, a string) means "no HiDPI
 * request" and yields 1. A ratio below 1 is raised to 1: the screencast would
 * otherwise be rendered below CSS resolution.
 */
export function clampDeviceScaleFactor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return MIN_DEVICE_SCALE_FACTOR
  const bounded = Math.min(MAX_DEVICE_SCALE_FACTOR, Math.max(MIN_DEVICE_SCALE_FACTOR, value))
  return Math.round(bounded * 100) / 100
}

/**
 * Apply a drag delta to the current viewport width.
 *
 * The panel's size-sync toggle maps the user's drag on the sidebar edge to a
 * window-width change, not to an absolute width: the panel is much narrower
 * than the browser window, so absolute mapping would shrink the window to the
 * sidebar on the very first frame.
 */
export function widthWithDelta(currentWidth: number, delta: number): number {
  const next = Math.round(currentWidth + delta)
  return Math.min(MAX_VIEWPORT_WIDTH, Math.max(MIN_VIEWPORT_WIDTH, next))
}

/**
 * Compute CDP `Browser.setWindowBounds` bounds for a desired page viewport.
 *
 * `left`/`top` are preserved when known so the window does not jump to another
 * corner while the user drags a panel edge. `windowState: 'normal'` is always
 * included: a maximized window ignores width/height until it is restored.
 */
export function computeWindowBounds(
  viewport: { width: number; height: number },
  chromeFrame: { width: number; height: number } = { width: 0, height: 0 },
  current: { left?: number; top?: number } = {},
): WindowBoundsTarget {
  const width = Math.max(MIN_VIEWPORT_WIDTH, Math.round(viewport.width + Math.max(0, chromeFrame.width)))
  const height = Math.max(MIN_VIEWPORT_HEIGHT, Math.round(viewport.height + Math.max(0, chromeFrame.height)))
  return {
    ...(typeof current.left === 'number' && Number.isFinite(current.left) ? { left: Math.round(current.left) } : {}),
    ...(typeof current.top === 'number' && Number.isFinite(current.top) ? { top: Math.round(current.top) } : {}),
    width,
    height,
    windowState: 'normal',
  }
}
