/**
 * HTTP wire adapter for the four exact /api/plugin-slim/* routes.
 *
 * Every request crosses the local-access fence first: the harness
 * `connection.requestRejection` service when present (an explicit rejection is
 * final - a cross-site browser request also comes from 127.0.0.1), otherwise a
 * loopback-only fallback. Write routes additionally require a same-origin
 * request and an application/json body, and every request body is capped at
 * 64 KB. Handlers return { status, json }; this adapter only serializes, so a
 * route can be unit-tested with fake req/res objects and no host.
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
  const address = request?.socket?.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Resolve the optional host connection fence without requiring injection. */
function resolveConnection(ctx) {
  const candidate = tryGet(ctx, 'connection')
  return isObject(candidate) && typeof candidate.requestRejection === 'function' ? candidate : undefined
}

/** Read one request header as a trimmed string ('' when absent/non-string). */
function headerValue(request, name) {
  const headers = request?.headers
  if (!isObject(headers)) return ''
  const value = headers[name]
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value) && value.length > 0) return String(value[0]).trim()
  return ''
}

/**
 * Whether a write request may come from a page on the panel's own origin.
 * A cross-site browser request carries an Origin that does not match Host (and
 * usually Sec-Fetch-Site: cross-site); scripts send neither and stay
 * loopback-fenced. This blocks CSRF-style cross-site writes only.
 * @param {import('node:http').IncomingMessage} request
 */
export function isSameOriginRequest(request) {
  const site = headerValue(request, 'sec-fetch-site').toLowerCase()
  if (site !== '' && site !== 'same-origin' && site !== 'none') return false
  const origin = headerValue(request, 'origin')
  if (origin === '') return true
  const host = headerValue(request, 'host')
  if (host === '') return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.host === host
  } catch {
    return false
  }
}

/** Whether a write request declares an application/json body. */
export function isJsonContentType(request) {
  return headerValue(request, 'content-type').toLowerCase().startsWith('application/json')
}

/**
 * Whether a request may enter a panel route: the harness connection fence when
 * available, otherwise the loopback check (never open the route to the network).
 * A throwing fence must not turn into an open door, so it falls through to the
 * loopback boundary.
 * @param {*} ctx @param {import('node:http').IncomingMessage} request
 */
export function isRequestAllowed(ctx, request) {
  const connection = resolveConnection(ctx)
  if (connection !== undefined) {
    try {
      const rejection = connection.requestRejection(request)
      if (rejection === undefined) return true
      return false
    } catch {
      // Fall through to the loopback fallback.
    }
  }
  return isLoopbackRequest(request)
}

/** @param {import('node:http').IncomingMessage} request */
function requestUrl(request) {
  return new URL(request.url ?? '/', 'http://localhost')
}

/** Write one JSON response (no-op once the response already ended). */
export function writeJson(response, status, body) {
  if (response?.writableEnded === true) return
  response.writeHead(status, JSON_HEADERS)
  response.end(JSON.stringify(body))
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
 * Adapt one payload handler to a node http handler: fence, method check,
 * same-origin + content-type for writes, body cap + JSON parse, then serialize
 * { status, json }. All exceptions are caught and never escape the route.
 * @param {*} ctx @param {{ method: string, path: string, handler: Function }} route
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>}
 */
export function createHttpHandler(ctx, route) {
  return async (request, response) => {
    try {
      if (!isRequestAllowed(ctx, request)) {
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
