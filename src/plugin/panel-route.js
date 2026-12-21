import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { fileURLToPath } from 'node:url'

const PREFIX = '/dsh-memory-xingshu'
const UI_FILE = fileURLToPath(new URL('../panel/ui/index.html', import.meta.url))

function send(res, status, headers, body) {
  res.writeHead(status, headers)
  res.end(body)
}

/**
 * 把现有 4399 本地面板通过 DSH Web 服务同源暴露，供 dsh.client 面板 iframe 使用。
 * 路由本身复用 DSH Connection 的请求准入；内部请求再转发到 127.0.0.1 面板服务器。
 */
export function createPanelRoute({ getPort, getConnection }) {
  return async (req, res) => {
    try {
      const connection = typeof getConnection === 'function' ? getConnection() : undefined
      const reject = connection && typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : undefined
      if (reject !== undefined) {
        send(res, reject, { 'content-type': 'text/plain; charset=utf-8' }, reject === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = url.pathname
      if (!pathname.startsWith(PREFIX)) {
        send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found')
        return
      }
      const rest = pathname.slice(PREFIX.length) || '/'
      if (req.method === 'GET' && (rest === '/' || rest === '' || rest === '/index.html')) {
        let html = readFileSync(UI_FILE, 'utf8')
        html = html.replace('<head>', '<head><script>window.__XINGSHU_API_PREFIX__=' + JSON.stringify(PREFIX) + ';</script>')
        send(res, 200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
        }, html)
        return
      }
      if (rest === '/favicon.ico') {
        send(res, 204, {}, '')
        return
      }
      if (!rest.startsWith('/api/')) {
        send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found')
        return
      }
      const port = Number(getPort?.() || 0)
      if (!port) {
        send(res, 503, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error: { code: 'PANEL_OFFLINE', message: '本地面板尚未启动' } }))
        return
      }
      const headers = { ...req.headers }
      delete headers.origin
      delete headers.referer
      headers.host = `127.0.0.1:${port}`
      const upstream = httpRequest({ hostname: '127.0.0.1', port, path: `${rest}${url.search}`, method: req.method, headers }, (up) => {
        const outHeaders = { ...up.headers }
        delete outHeaders['content-security-policy']
        res.writeHead(up.statusCode || 502, outHeaders)
        up.pipe(res)
      })
      upstream.on('error', (e) => {
        if (!res.headersSent) send(res, 502, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error: { code: 'PANEL_PROXY', message: e?.message || '面板代理失败' } }))
        else { try { res.end() } catch { /* ignore */ } }
      })
      if (req.method === 'GET' || req.method === 'HEAD') upstream.end()
      else req.pipe(upstream)
    } catch (e) {
      if (!res.headersSent) send(res, 500, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ ok: false, error: { code: 'PANEL_ROUTE', message: e?.message || '面板路由失败' } }))
      else { try { res.end() } catch { /* ignore */ } }
    }
  }
}
