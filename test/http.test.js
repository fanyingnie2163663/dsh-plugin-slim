import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  BODY_LIMIT,
  createHttpHandler,
  isJsonContentType,
  isLoopbackHost,
  isLoopbackRequest,
  isRequestAllowed,
  isSameOriginRequest,
  readJsonObject,
} from '../lib/http.js'

function makeRequest(options = {}) {
  const request = new EventEmitter()
  request.method = options.method ?? 'GET'
  request.url = options.url ?? '/'
  request.headers = options.headers ?? {}
  request.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }
  const chunks = options.body === undefined || options.body === null
    ? []
    : [Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))]
  process.nextTick(() => {
    for (const chunk of chunks) request.emit('data', chunk)
    request.emit('end')
  })
  return request
}

function makeResponse() {
  const response = { statusCode: null, headers: null, body: '', writableEnded: false }
  response.writeHead = (status, headers) => {
    response.statusCode = status
    response.headers = headers
  }
  response.end = (text) => {
    response.writableEnded = true
    response.body = text ?? ''
  }
  return response
}

function makeRoute(overrides = {}) {
  return {
    method: 'POST',
    path: '/api/plugin-slim/toggle',
    handler: async (payload) => ({ status: 200, json: { ok: true, payload } }),
    ...overrides,
  }
}

async function invoke(ctx, route, requestOptions) {
  const response = makeResponse()
  await createHttpHandler(ctx, route)(makeRequest(requestOptions), response)
  let json = null
  try {
    json = response.body === '' ? null : JSON.parse(response.body)
  } catch {
    json = response.body
  }
  return { status: response.statusCode, headers: response.headers, json }
}

const WRITE_OPTIONS = {
  method: 'POST',
  // The loopback fallback requires a loopback Host header on write routes; the
  // panel dev server listens on this port.
  headers: { 'content-type': 'application/json', host: '127.0.0.1:54764' },
  body: { entryId: 'demo', disabled: true },
}

test('isLoopbackRequest: only 127.0.0.1 / ::1 are local', () => {
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '10.0.0.8' } }), false)
  assert.equal(isLoopbackRequest({}), false)
})

test('isLoopbackHost: only loopback hosts with an optional legal port', () => {
  for (const host of [
    '127.0.0.1',
    '127.0.0.1:1',
    '127.0.0.1:54764',
    '127.0.0.1:65535',
    'localhost',
    'LOCALHOST:8080',
    'localhost:65535',
    '[::1]',
    '[::1]:1',
    '[::1]:65535',
  ]) {
    assert.equal(isLoopbackHost(host), true, host)
  }
  for (const host of [
    '',
    ' ',
    'evil.localhost.com',
    '127.0.0.1.evil.com',
    'user@localhost',
    'localhost@evil.example',
    'http://127.0.0.1',
    '127.0.0.1/path',
    '127.0.0.1:',
    '127.0.0.1:0',
    '127.0.0.1:65536',
    '127.0.0.1:abc',
    '127.0.0.1:12:34',
    'localhost:999999',
    '[::1]:',
    '[::2]:8080',
    '0.0.0.0:8080',
    '127.0.0.2:8080',
    '::1',
  ]) {
    assert.equal(isLoopbackHost(host), false, host)
  }
  assert.equal(isLoopbackHost(undefined), false)
  assert.equal(isLoopbackHost(null), false)
  assert.equal(isLoopbackHost(54764), false)
})

test('access fence: loopback fallback admits local requests only', async () => {
  const route = makeRoute({ method: 'GET', handler: async () => ({ status: 200, json: { ok: true } }) })
  const local = await invoke(undefined, route, { method: 'GET', headers: { host: '127.0.0.1:54764' }, remoteAddress: '127.0.0.1' })
  assert.equal(local.status, 200)
  const remote = await invoke(undefined, route, { method: 'GET', remoteAddress: '10.1.2.3' })
  assert.equal(remote.status, 403)
  assert.deepEqual(remote.json, {
    ok: false,
    code: 'FORBIDDEN',
    error: '仅允许在本机 DSH 页面内访问轻装接口',
    detail: 'forbidden: loopback-only',
  })
  assert.equal(remote.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(remote.headers['cache-control'], 'no-store')
  assert.equal(remote.headers['referrer-policy'], 'no-referrer')
})

test('access fence: connection.requestRejection wins over loopback', async () => {
  const getRoute = makeRoute({ method: 'GET', handler: async () => ({ status: 200, json: { ok: true } }) })
  const denyAll = { get: (name) => (name === 'connection' ? { requestRejection: () => ({ reason: 'blocked' }) } : undefined) }
  const denied = await invoke(denyAll, getRoute, { method: 'GET', remoteAddress: '127.0.0.1' })
  assert.equal(denied.status, 403)

  const allowAll = { get: (name) => (name === 'connection' ? { requestRejection: () => undefined } : undefined) }
  const allowed = await invoke(allowAll, getRoute, { method: 'GET', remoteAddress: '10.1.2.3' })
  assert.equal(allowed.status, 200)

  // A throwing fence must not become an open door: fall back to loopback.
  const throwing = { get: (name) => (name === 'connection' ? { requestRejection: () => { throw new Error('boom') } } : undefined) }
  const local = await invoke(throwing, getRoute, { method: 'GET', headers: { host: '127.0.0.1:54764' }, remoteAddress: '127.0.0.1' })
  assert.equal(local.status, 200)
  const remote = await invoke(throwing, getRoute, { method: 'GET', remoteAddress: '10.1.2.3' })
  assert.equal(remote.status, 403)
})

test('access fence: a host-admitted write keeps the host policy, no loopback Host needed', async () => {
  const route = makeRoute()
  const allowAll = { get: (name) => (name === 'connection' ? { requestRejection: () => undefined } : undefined) }
  const admitted = await invoke(allowAll, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, host: 'evil.example:54764', origin: 'http://evil.example:54764' },
    remoteAddress: '127.0.0.1',
  })
  assert.equal(admitted.status, 200)

  // A rejection from the host fence stays final, even from loopback.
  const denyAll = { get: (name) => (name === 'connection' ? { requestRejection: () => ({ reason: 'blocked' }) } : undefined) }
  const denied = await invoke(denyAll, route, WRITE_OPTIONS)
  assert.equal(denied.status, 403)
  assert.equal(denied.json.code, 'FORBIDDEN')
})

test('isRequestAllowed + tryGet tolerate a missing ctx', () => {
  assert.equal(isRequestAllowed(undefined, { socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isRequestAllowed({ get: () => { throw new Error('no service') } }, { socket: { remoteAddress: '10.0.0.1' } }), false)
})

test('CSRF: cross-site writes are refused, same-origin writes pass', async () => {
  const route = makeRoute()
  const crossSite = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, origin: 'https://evil.example', host: '127.0.0.1:54764' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(crossSite.json.error, '已拦截跨站写入请求，本次未修改任何配置')
  assert.equal(crossSite.json.detail, 'forbidden: cross-origin write')

  const crossSiteFetchMetadata = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, 'sec-fetch-site': 'cross-site', host: '127.0.0.1:54764' },
  })
  assert.equal(crossSiteFetchMetadata.status, 403)

  const sameOrigin = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, origin: 'http://127.0.0.1:54764', host: '127.0.0.1:54764' },
  })
  assert.equal(sameOrigin.status, 200)

  const noOrigin = await invoke(undefined, route, WRITE_OPTIONS)
  assert.equal(noOrigin.status, 200)
})

test('DNS rebinding: fallback writes need a loopback Host header', async () => {
  const route = makeRoute()
  // An attacker page resolves evil.example to 127.0.0.1 and sends a matching
  // Origin, so only the Host whitelist stops the write.
  const rebinding = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, host: 'evil.example:54764', origin: 'http://evil.example:54764' },
    remoteAddress: '127.0.0.1',
  })
  assert.equal(rebinding.status, 403)
  assert.equal(rebinding.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(rebinding.json.error, '已拦截跨站写入请求，本次未修改任何配置')
  assert.equal(rebinding.json.detail, 'Host: evil.example:54764 不是本机回环地址')

  const missingHost = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { 'content-type': 'application/json' },
    remoteAddress: '127.0.0.1',
  })
  assert.equal(missingHost.status, 403)
  assert.equal(missingHost.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(missingHost.json.detail, '缺少 Host 请求头')
})

test('DNS rebinding: fallback GET routes also need a loopback Host header', async () => {
  const route = makeRoute({ method: 'GET', handler: async (payload) => ({ status: 200, json: { ok: true, payload } }) })

  // An attacker page resolves evil.example to 127.0.0.1; the Host whitelist is
  // the one request fact that page cannot forge, so the read route must refuse it.
  const missingHost = await invoke(undefined, route, {
    method: 'GET',
    url: '/api/plugin-slim/report',
    remoteAddress: '127.0.0.1',
  })
  assert.equal(missingHost.status, 403)
  assert.equal(missingHost.json.code, 'FORBIDDEN')
  assert.equal(missingHost.json.error, '仅允许在本机地址访问轻装接口')
  assert.equal(missingHost.json.detail, '缺少 Host 请求头，已拒绝非本机来源的只读请求以防 DNS rebinding')

  const rebinding = await invoke(undefined, route, {
    method: 'GET',
    url: '/api/plugin-slim/report',
    headers: { host: 'evil.example:54764' },
    remoteAddress: '127.0.0.1',
  })
  assert.equal(rebinding.status, 403)
  assert.equal(rebinding.json.code, 'FORBIDDEN')
  assert.equal(rebinding.json.error, '仅允许在本机地址访问轻装接口')
  assert.equal(
    rebinding.json.detail,
    'Host: evil.example:54764 不是本机回环地址，已拒绝非本机来源的只读请求以防 DNS rebinding',
  )

  // A loopback Host still reads the report normally.
  const local = await invoke(undefined, route, {
    method: 'GET',
    url: '/api/plugin-slim/report?x=1',
    headers: { host: '127.0.0.1:54764' },
    remoteAddress: '127.0.0.1',
  })
  assert.equal(local.status, 200)
  assert.deepEqual(local.json.payload, { x: '1' })

  // A host-fence admission keeps the host policy: no loopback Host required.
  const allowAll = { get: (name) => (name === 'connection' ? { requestRejection: () => undefined } : undefined) }
  const hostAdmitted = await invoke(allowAll, route, {
    method: 'GET',
    url: '/api/plugin-slim/report',
    headers: { host: 'evil.example:54764' },
    remoteAddress: '10.1.2.3',
  })
  assert.equal(hostAdmitted.status, 200)

  // Write methods keep their original error code and wording (no regression).
  const writeMissingHost = await invoke(undefined, makeRoute(), {
    ...WRITE_OPTIONS,
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(writeMissingHost.status, 403)
  assert.equal(writeMissingHost.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(writeMissingHost.json.error, '已拦截跨站写入请求，本次未修改任何配置')
  assert.equal(writeMissingHost.json.detail, '缺少 Host 请求头')

  const writeEvilHost = await invoke(undefined, makeRoute(), {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, host: 'evil.example:54764', origin: 'http://evil.example:54764' },
  })
  assert.equal(writeEvilHost.status, 403)
  assert.equal(writeEvilHost.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(writeEvilHost.json.error, '已拦截跨站写入请求，本次未修改任何配置')
})

test('DNS rebinding: legal loopback Host values are admitted', async () => {
  const route = makeRoute()
  const cases = [
    { host: '127.0.0.1:54764', origin: 'http://127.0.0.1:54764' },
    { host: 'localhost:54764', origin: 'http://localhost:54764' },
    { host: 'LOCALHOST:54764', origin: 'http://localhost:54764' },
    { host: '[::1]:54764', origin: 'http://[::1]:54764' },
    { host: '127.0.0.1' },
    { host: '[::1]' },
  ]
  for (const entry of cases) {
    const headers = { ...WRITE_OPTIONS.headers, host: entry.host }
    if (entry.origin !== undefined) headers.origin = entry.origin
    const response = await invoke(undefined, route, { ...WRITE_OPTIONS, headers, remoteAddress: '127.0.0.1' })
    assert.equal(response.status, 200, entry.host)
    assert.equal(response.json.ok, true, entry.host)
  }
})

test('CSRF: a cross-site Referer is refused when Origin is absent', async () => {
  const route = makeRoute()
  const crossSite = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, referer: 'http://evil.example:54764/attack' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(crossSite.json.detail, 'forbidden: cross-origin write')

  const sameOrigin = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, referer: 'http://127.0.0.1:54764/panel' },
  })
  assert.equal(sameOrigin.status, 200)
})

test('isSameOriginRequest: origin, referer and fetch-metadata rules', () => {
  assert.equal(isSameOriginRequest({ headers: {} }), true)
  assert.equal(isSameOriginRequest({ headers: { origin: 'http://localhost:1234', host: 'localhost:1234' } }), true)
  assert.equal(isSameOriginRequest({ headers: { origin: 'http://localhost:1234', host: 'localhost:9999' } }), false)
  assert.equal(isSameOriginRequest({ headers: { origin: 'http://localhost:1234', host: 'LOCALHOST:1234' } }), true)
  assert.equal(isSameOriginRequest({ headers: { origin: 'file:///tmp/x', host: 'localhost:1234' } }), false)
  assert.equal(isSameOriginRequest({ headers: { origin: 'not a url', host: 'localhost:1234' } }), false)
  assert.equal(isSameOriginRequest({ headers: { origin: 'http://localhost:1234' } }), false)
  assert.equal(isSameOriginRequest({ headers: { referer: 'http://localhost:1234/panel', host: 'localhost:1234' } }), true)
  assert.equal(isSameOriginRequest({ headers: { referer: 'https://localhost:1234/panel', host: 'localhost:1234' } }), true)
  assert.equal(isSameOriginRequest({ headers: { referer: 'http://evil.example/attack', host: 'localhost:1234' } }), false)
  assert.equal(isSameOriginRequest({ headers: { referer: 'file:///tmp/x', host: 'localhost:1234' } }), false)
  assert.equal(isSameOriginRequest({ headers: { referer: 'not a url', host: 'localhost:1234' } }), false)
  assert.equal(isSameOriginRequest({ headers: { referer: 'http://localhost:1234/panel' } }), false)
  // When both are sent, Origin is authoritative.
  assert.equal(
    isSameOriginRequest({ headers: { origin: 'http://evil.example', referer: 'http://localhost:1234/panel', host: 'localhost:1234' } }),
    false,
  )
  assert.equal(isSameOriginRequest({ headers: { 'sec-fetch-site': 'same-site', origin: 'http://a', host: 'a' } }), false)
  assert.equal(isSameOriginRequest({ headers: { 'sec-fetch-site': 'none' } }), true)
})

test('content-type: writes require application/json', async () => {
  assert.equal(isJsonContentType({ headers: { 'content-type': 'application/json; charset=utf-8' } }), true)
  assert.equal(isJsonContentType({ headers: { 'content-type': 'text/plain' } }), false)
  const response = await invoke(undefined, makeRoute(), {
    method: 'POST',
    headers: { 'content-type': 'text/plain', host: '127.0.0.1:54764' },
    body: 'x',
  })
  assert.equal(response.status, 415)
  assert.equal(response.json.code, 'UNSUPPORTED_CONTENT_TYPE')
  assert.equal(response.json.error, '请求格式不受支持，请刷新页面后重试')
  assert.equal(response.json.detail, 'content-type must be application/json')
})

test('method mismatch is 405; GET routes receive query params', async () => {
  const route = makeRoute({ method: 'GET', handler: async (payload) => ({ status: 200, json: { payload } }) })
  const wrongMethod = await invoke(undefined, route, { method: 'POST', headers: {}, body: '' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.json.code, 'METHOD_NOT_ALLOWED')
  assert.equal(wrongMethod.json.error, '请求方式不受支持，请刷新页面后重试')
  assert.equal(wrongMethod.json.detail, 'method not allowed: POST')

  const withQuery = await invoke(undefined, route, { method: 'GET', url: '/api/plugin-slim/report?x=1&y=two', headers: { host: '127.0.0.1:54764' } })
  assert.equal(withQuery.status, 200)
  assert.deepEqual(withQuery.json.payload, { x: '1', y: 'two' })
})

test('request body: 64 KB cap, invalid JSON and non-object bodies are refused', async () => {
  assert.equal(BODY_LIMIT, 64 * 1024)
  const tooLarge = await invoke(undefined, makeRoute(), {
    ...WRITE_OPTIONS,
    body: 'x'.repeat(BODY_LIMIT + 10),
  })
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.json.code, 'PAYLOAD_TOO_LARGE')

  const invalidJson = await invoke(undefined, makeRoute(), { ...WRITE_OPTIONS, body: '{not-json' })
  assert.equal(invalidJson.status, 400)
  assert.equal(invalidJson.json.code, 'INVALID_JSON')

  const arrayBody = await invoke(undefined, makeRoute(), { ...WRITE_OPTIONS, body: '[1,2]' })
  assert.equal(arrayBody.status, 400)
  assert.equal(arrayBody.json.code, 'INVALID_INPUT')

  const emptyBody = await invoke(undefined, makeRoute(), { ...WRITE_OPTIONS, body: '' })
  assert.equal(emptyBody.status, 200)
  assert.deepEqual(emptyBody.json.payload, {})
})

test('readJsonObject: rejects a non-object JSON body', async () => {
  const request = makeRequest({ ...WRITE_OPTIONS, body: '"text"' })
  const response = makeResponse()
  assert.equal(await readJsonObject(request, response), undefined)
  assert.equal(response.statusCode, 400)
})

test('handler failures are serialized, never thrown out of the adapter', async () => {
  const failing = makeRoute({
    handler: async () => {
      const error = new Error('补丁写入失败')
      error.status = 500
      error.code = 'PATCH_WRITE_FAILED'
      throw error
    },
  })
  const response = await invoke(undefined, failing, WRITE_OPTIONS)
  assert.equal(response.status, 500)
  // detail is optional: an envelope without a technical fact must not grow one.
  assert.deepEqual(response.json, { ok: false, code: 'PATCH_WRITE_FAILED', error: '补丁写入失败' })
  assert.equal(Object.hasOwn(response.json, 'detail'), false)

  const unexpected = makeRoute({
    handler: async () => {
      throw new Error('unexpected')
    },
  })
  const generic = await invoke(undefined, unexpected, WRITE_OPTIONS)
  assert.equal(generic.status, 500)
  assert.equal(generic.json.code, 'INTERNAL_ERROR')

  const bare = makeRoute({ handler: async () => ({ ok: true }) })
  const bareResponse = await invoke(undefined, bare, WRITE_OPTIONS)
  assert.equal(bareResponse.status, 200)
  assert.deepEqual(bareResponse.json, { ok: true })
})
