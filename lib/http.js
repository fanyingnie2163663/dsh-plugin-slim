/**
 * HTTP wire adapter for the nine exact /api/plugin-slim/* panel routes.
 *
 * Every request crosses the local-access fence first: the harness
 * `connection.requestRejection` service when present (an explicit rejection is
 * final - a cross-site browser request also comes from 127.0.0.1), otherwise a
 * loopback-only fallback. A write admitted by that fallback must also carry a
 * loopback Host header (DNS-rebinding guard). Write routes also require a
 * same-origin request and an application/json body, and every request body is
 * capped at 64 KB. Handlers return { status, json }; this adapter only
 * serializes, so a route can be unit-tested with fake req/res objects and no host.
 *
 * @module dsh-plugin-slim/http
 */
import { describeError, tryGet } from './host.js'

/** Largest request body accepted by a panel route. */
export const BODY_LIMIT = 64 * 1024

/** JSON response headers: never cached, never referrer-leaking. */
export const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
})

/** Methods whose routes need the same-origin + JSON-content-type checks. */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * One JSON error body. `error` is the user-facing sentence; `detail` carries
 * the original technical fact (path, english reason, underlying error) and is
 * only emitted when non-empty, so existing { code, error } shapes stay valid.
 * @param {string} code @param {string} message @param {string} [detail]
 */
function errorBody(code, message, detail) {
  const body = { ok: false, code, error: message }
  if (typeof detail === 'string' && detail !== '') body.detail = detail
  return body
}

/**
 * Fallback access fence for builds with no connection service: the panel is
 * served from the same origin, so loopback is the normal case.
 * @param {import('node:http').IncomingMessage} request
 */
export function isLoopbackRequest(request) {
  try {
    const address = request?.socket?.remoteAddress
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  } catch {
    return false
  }
}

/**
 * Whether a Host header names this machine's loopback interface: 127.0.0.1,
 * localhost or [::1], each with an optional 1..65535 port (case-insensitive).
 * Every other value - empty, another host, userinfo, a path, a bad port - is
 * refused. The loopback fallback uses this to stop DNS rebinding: an attacker
 * page can point evil.example at 127.0.0.1, but it cannot set a Host header.
 * @param {unknown} host @returns {host is string}
 */
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false
  const lower = host.toLowerCase()
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]') return true
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(lower)
  if (match === null) return false
  const port = Number(match[2])
  return port >= 1 && port <= 65535
}

/**
 * Resolve the optional host connection fence without requiring injection.
 * @param {*} ctx
 * @returns {{ requestRejection: (request: import('node:http').IncomingMessage) => unknown } | undefined}
 */
function resolveConnection(ctx) {
  const candidate = tryGet(ctx, 'connection')
  try {
    if (!isObject(candidate) || typeof candidate.requestRejection !== 'function') return undefined
    return /** @type {{ requestRejection: (request: import('node:http').IncomingMessage) => unknown }} */ (candidate)
  } catch {
    return undefined
  }
}

/** Read one request header as a trimmed string ('' when absent/non-string). */
function headerValue(request, name) {
  try {
    const headers = request?.headers
    if (!isObject(headers)) return ''
    const value = headers[name]
    if (typeof value === 'string') return value.trim()
    if (Array.isArray(value) && value.length > 0) return String(value[0]).trim()
    return ''
  } catch {
    return ''
  }
}

/**
 * Whether one Origin/Referer value points at the request's own host: an
 * http(s) URL whose host (port included) equals the Host header, ignoring case.
 * Malformed or non-http(s) values never match, so they are refused.
 * @param {string} value @param {string} host lowercased Host header
 */
function isSameOriginUrl(value, host) {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.host.toLowerCase() === host
  } catch {
    return false
  }
}

/**
 * Whether a write request may come from a page on the panel's own origin.
 * A cross-site browser request carries an Origin - or, on older requests, a
 * Referer - that does not match Host (and usually Sec-Fetch-Site: cross-site);
 * scripts send neither and stay loopback-fenced. This blocks CSRF-style
 * cross-site writes only.
 * @param {import('node:http').IncomingMessage} request
 */
export function isSameOriginRequest(request) {
  const site = headerValue(request, 'sec-fetch-site').toLowerCase()
  if (site !== '' && site !== 'same-origin' && site !== 'none') return false
  const host = headerValue(request, 'host').toLowerCase()
  const origin = headerValue(request, 'origin')
  if (origin !== '') return host !== '' && isSameOriginUrl(origin, host)
  const referer = headerValue(request, 'referer')
  if (referer !== '') return host !== '' && isSameOriginUrl(referer, host)
  return true
}

/** Whether a write request declares an application/json body. */
export function isJsonContentType(request) {
  return headerValue(request, 'content-type').toLowerCase().startsWith('application/json')
}

/**
 * Which layer admitted a request: 'host' when the harness connection fence
 * explicitly allowed it (its policy already considered the request), 'loopback'
 * when the loopback fallback allowed it, or '' when the request is rejected.
 * A throwing fence must not turn into an open door, so it falls through to the
 * loopback boundary.
 * @param {*} ctx @param {import('node:http').IncomingMessage} request
 * @returns {'host' | 'loopback' | ''}
 */
function accessFenceSource(ctx, request) {
  const connection = resolveConnection(ctx)
  if (connection !== undefined) {
    try {
      if (connection.requestRejection(request) === undefined) return 'host'
      return ''
    } catch {
      // Fall through to the loopback fallback.
    }
  }
  return isLoopbackRequest(request) ? 'loopback' : ''
}

/**
 * Whether a request may enter a panel route: the harness connection fence when
 * available, otherwise the loopback check (never open the route to the network).
 * @param {*} ctx @param {import('node:http').IncomingMessage} request
 */
export function isRequestAllowed(ctx, request) {
  return accessFenceSource(ctx, request) !== ''
}

/** @param {import('node:http').IncomingMessage} request */
function requestUrl(request) {
  const raw = typeof request?.url === 'string' && request.url !== '' ? request.url : '/'
  try {
    return new URL(raw, 'http://localhost')
  } catch {
    return new URL('/', 'http://localhost')
  }
}

/** Write one JSON response (no-op once the response already ended). */
export function writeJson(response, status, body) {
  if (response?.writableEnded === true) return
  let text
  try {
    text = JSON.stringify(body)
  } catch {
    text = '{"ok":false,"code":"RESPONSE_SERIALIZE_FAILED","error":"响应序列化失败"}'
  }
  if (typeof text !== 'string') text = ''
  try {
    response?.writeHead?.(status, JSON_HEADERS)
    response?.end?.(text)
  } catch {
    try {
      response?.end?.()
    } catch {
      // A broken response stream can no longer be written to.
    }
  }
}

/**
 * Read a request body with a hard 64 KB cap; writes 413 itself and resolves
 * undefined when it already answered.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @returns {Promise<string | undefined>}
 */
export function readBody(request, response) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    const settle = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    request.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > BODY_LIMIT) {
        writeJson(response, 413, errorBody('PAYLOAD_TOO_LARGE', '请求体超过 ' + BODY_LIMIT + ' 字节上限'))
        // Keep draining so the client can read the 413 before the socket resets.
        settle(undefined)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => settle(Buffer.concat(chunks).toString('utf8')))
    request.on('error', () => {
      writeJson(response, 400, errorBody('BODY_READ_FAILED', '请求体读取失败'))
      settle(undefined)
    })
    const onPrematureClose = () => {
      if (settled) return
      writeJson(response, 400, errorBody('BODY_READ_FAILED', '请求体读取失败'))
      settle(undefined)
    }
    request.on('aborted', onPrematureClose)
    request.on('close', onPrematureClose)
  })
}

/**
 * Parse one JSON object body; undefined means a response was already written.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @returns {Promise<Record<string, unknown> | undefined>}
 */
export async function readJsonObject(request, response) {
  const raw = await readBody(request, response)
  if (raw === undefined) return undefined
  if (raw.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    writeJson(response, 400, errorBody('INVALID_JSON', '请求体不是合法 JSON'))
    return undefined
  }
  if (!isObject(parsed)) {
    writeJson(response, 400, errorBody('INVALID_INPUT', '请求体必须是 JSON 对象'))
    return undefined
  }
  return parsed
}

/**
 * Adapt one payload handler to a node http handler: fence, method check, a
 * loopback Host header for write requests admitted by the loopback fallback,
 * same-origin + content-type for writes, body cap + JSON parse, then serialize
 * { status, json }. All exceptions are caught and never escape the route.
 * @param {*} ctx @param {{ method: string, path: string, handler: Function }} route
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>}
 */
export function createHttpHandler(ctx, route) {
  return async (request, response) => {
    try {
      const fence = accessFenceSource(ctx, request)
      if (fence === '') {
        writeJson(
          response,
          403,
          errorBody('FORBIDDEN', '仅允许在本机 DSH 页面内访问轻装接口', 'forbidden: loopback-only'),
        )
        return
      }
      if (request.method !== route.method) {
        writeJson(
          response,
          405,
          errorBody('METHOD_NOT_ALLOWED', '请求方式不受支持，请刷新页面后重试', 'method not allowed: ' + String(request.method ?? '')),
        )
        return
      }
      // DNS-rebinding guard for the loopback fallback: a browser cannot forge the
      // Host header, so a missing or non-loopback Host proves the request was
      // addressed through an attacker-controlled name. It runs for every method
      // right after the method check, BEFORE the write branch, so read routes
      // such as GET /api/plugin-slim/report (plugin and tool inventory) are
      // covered too. Writes keep their existing CROSS_ORIGIN_BLOCKED code and
      // wording; reads answer FORBIDDEN with a clear detail. A host-fence
      // admission is an explicit host policy decision and stays fully respected.
      if (fence === 'loopback') {
        const host = headerValue(request, 'host')
        const isWrite = WRITE_METHODS.has(route.method)
        if (host === '') {
          if (isWrite) {
            writeJson(
              response,
              403,
              errorBody('CROSS_ORIGIN_BLOCKED', '已拦截跨站写入请求，本次未修改任何配置', '缺少 Host 请求头'),
            )
          } else {
            writeJson(
              response,
              403,
              errorBody('FORBIDDEN', '仅允许在本机地址访问轻装接口', '缺少 Host 请求头，已拒绝非本机来源的只读请求以防 DNS rebinding'),
            )
          }
          return
        }
        if (!isLoopbackHost(host)) {
          if (isWrite) {
            writeJson(
              response,
              403,
              errorBody('CROSS_ORIGIN_BLOCKED', '已拦截跨站写入请求，本次未修改任何配置', 'Host: ' + host + ' 不是本机回环地址'),
            )
          } else {
            writeJson(
              response,
              403,
              errorBody('FORBIDDEN', '仅允许在本机地址访问轻装接口', 'Host: ' + host + ' 不是本机回环地址，已拒绝非本机来源的只读请求以防 DNS rebinding'),
            )
          }
          return
        }
      }
      let payload
      if (WRITE_METHODS.has(route.method)) {
        if (!isSameOriginRequest(request)) {
          writeJson(
            response,
            403,
            errorBody('CROSS_ORIGIN_BLOCKED', '已拦截跨站写入请求，本次未修改任何配置', 'forbidden: cross-origin write'),
          )
          return
        }
        if (!isJsonContentType(request)) {
          writeJson(
            response,
            415,
            errorBody('UNSUPPORTED_CONTENT_TYPE', '请求格式不受支持，请刷新页面后重试', 'content-type must be application/json'),
          )
          return
        }
        payload = await readJsonObject(request, response)
        if (payload === undefined) return
      } else {
        payload = Object.fromEntries(requestUrl(request).searchParams.entries())
      }
      const result = await route.handler(payload, { request, response })
      if (isObject(result) && typeof result.status === 'number') {
        writeJson(response, result.status, result.json ?? {})
        return
      }
      writeJson(response, 200, result ?? {})
    } catch (error) {
      const status = isObject(error) && typeof error.status === 'number' ? error.status : 500
      const code = isObject(error) && typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR'
      writeJson(response, status, errorBody(code, describeError(error)))
    }
  }
}
