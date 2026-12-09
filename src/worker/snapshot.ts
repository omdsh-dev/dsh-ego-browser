import type { TargetSessions } from './capture-cdp.ts'
import type { CdpClient } from './cdp-client.ts'
import type { FitHolder } from './viewport-fit.ts'

/**
 * The calls a snapshot makes, for a page that may carry a "fit to sidebar" override. A fitted
 * page takes its clipped screenshot on the session that holds the fit, because on any other
 * session Chromium's screenshot emulation drops the fit's pixel ratio and can lose a concurrent
 * apply/clear (see ViewportFitRegistry.exclusive); every other call, and every unfitted page,
 * stays on the usual control session.
 */
export function routeSnapshotSessions(sessions: Pick<TargetSessions, 'call'>, cdp: Pick<CdpClient, 'call'>, holder: FitHolder | undefined): Pick<TargetSessions, 'call'> {
  if (holder === undefined) return sessions
  return {
    call: (targetId, method, params, timeoutMs) => method === 'Page.captureScreenshot'
      ? cdp.call(method, params, holder.sessionId, timeoutMs)
      : sessions.call(targetId, method, params, timeoutMs),
  }
}

/** A single viewport PNG on the existing control session; never starts a watch. */
export async function captureSnapshot(sessions: Pick<TargetSessions, 'call'>, targetId: string, maxWidth: number): Promise<Buffer> {
  const result = await sessions.call(targetId, 'Runtime.evaluate', {
    expression: '({ x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio })',
    returnByValue: true,
  }) as { result?: { value?: { x: number; y: number; width: number; height: number; dpr: number } } }
  const viewport = result.result?.value
  if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
    throw new Error('viewport unavailable')
  }
  const dpr = Number.isFinite(viewport.dpr) && viewport.dpr > 0 ? viewport.dpr : 1
  // CDP clip coordinates are document CSS pixels. Compensate for DPR so
  // maxWidth describes output pixels, including on high-density displays.
  const scale = Math.min(1, maxWidth / viewport.width) / dpr
  const image = await sessions.call(targetId, 'Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: {
      x: viewport.x || 0,
      y: viewport.y || 0,
      width: viewport.width,
      height: viewport.height,
      scale,
    },
  }) as { data?: string }
  if (!image.data) throw new Error('snapshot unavailable')
  return Buffer.from(image.data, 'base64')
}
