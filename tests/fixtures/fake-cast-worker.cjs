// tests/fixtures/fake-cast-worker.cjs
// Minimal stand-in for bin/ego-cast-worker.mjs: only the loopback endpoints the
// host's /api/ego/* routes touch, so the frame-relay tests exercise real HTTP
// proxying against a REAL child process (a pid that can actually be SIGTERMed).
//
// Usage: node fake-cast-worker.cjs <port-file>
// Binds an OS-chosen port (0) and writes it to <port-file> so the test never
// has to pre-allocate a port (which races with every other listener on the box).
const http = require('node:http')
const fs = require('node:fs')
const portFile = process.argv[2]
// A real (1x1) PNG: the host proxies /api/snapshot bytes for the Spaces grid thumbnails.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
let lastSnapshot = null
// The last body POSTed to /api/viewport, so a test can assert what the host forwarded.
let lastViewport = null
// How many fits the stand-in worker holds: an apply adds one, a clear removes it. POST /api/viewport/repair
// answers with this count and logs the request, so a test can see whether the host asked for a repair.
let fits = 0
let repairRequests = 0
const json = (res, body, status) => {
  res.writeHead(status || 200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const server = http.createServer((req, res) => {
  const path = String(req.url || '').split('?')[0]
  if (path === '/api/health') return json(res, { ok: true })
  if (path === '/api/spaces') return json(res, { ok: true, spaces: [{ targetId: 'tab-1' }] })
  if (path === '/api/watch/status') return json(res, { ok: true, state: 'streaming' })
  if (path === '/api/snapshot') {
    const query = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
    lastSnapshot = { targetId: query.get('targetId'), maxWidth: query.get('maxWidth') }
    if (query.get('targetId') === 'gone-tab') return json(res, { ok: false, error: 'target is no longer available' }, 409)
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG_1X1.length })
    return res.end(PNG_1X1)
  }
  if (path === '/api/__last-snapshot') return json(res, { lastSnapshot })
  if (path === '/api/__last-viewport') return json(res, { lastViewport })
  if (path === '/api/__repairs') return json(res, { repairRequests, fits })
  if (path === '/api/viewport/repair' && req.method === 'POST') {
    repairRequests += 1
    req.resume()
    return json(res, { ok: true, fits, repaired: [] })
  }
  // Panel "fit to sidebar": answer like the real worker, minus the CDP. The host
  // has already clamped an apply body, so echoing it back is faithful.
  if (path === '/api/viewport' && req.method === 'POST') {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { /* keep {} */ }
      lastViewport = body
      if (body.targetId === 'gone-tab') return json(res, { ok: false, error: 'target not found' }, 404)
      if (body.targetId === 'cdp-broken') return json(res, { ok: false, error: 'CDP Emulation.setDeviceMetricsOverride timed out after 6000ms' }, 502)
      if (body.clear === true) { fits = Math.max(0, fits - 1); return json(res, { ok: true, fit: false }) }
      fits += 1
      return json(res, { ok: true, fit: true, viewport: { width: body.width, height: body.height }, deviceScaleFactor: body.deviceScaleFactor === undefined ? 1 : body.deviceScaleFactor })
    })
    return
  }
  // The watch lease lives in the Remote control plane now (egoBrowser/watch),
  // but the worker still owns it: the host proxies these three paths.
  if (path === '/api/watch/start' || path === '/api/watch/switch') return json(res, { ok: true, state: 'streaming', targetId: 'tab-1' })
  if (path === '/api/watch/stop') return json(res, { ok: true, state: 'idle' })
  if (path === '/api/config') return json(res, { ok: true })
  if (path === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(':up\n\n')
    res.end()
    return
  }
  return json(res, {}, 404)
})
server.listen(0, '127.0.0.1', () => {
  try { fs.writeFileSync(portFile, String(server.address().port)) } catch (e) { process.exit(1) }
})
