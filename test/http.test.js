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
import { createRoutes } from '../lib/routes.js'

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

async function invoke(ctx, route, requestOptions, peer) {
  const response = makeResponse()
  await createHttpHandler(ctx, route)(makeRequest(requestOptions), response, peer)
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

// A host connection that explicitly admits every request (legacy requestRejection API).
const allowHost = { get: (name) => (name === 'connection' ? { requestRejection: () => undefined } : undefined) }
// A host connection that confirms the caller identity through the DSH 0.3+ admit() API.
const admitHost = { get: (name) => (name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : undefined) }
// The Peer DSH WebServer passes as the third handler argument after its own route admission.
const HOST_PEER = { principal: { kind: 'owner' } }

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
  const admitted = await invoke(allowHost, route, {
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

test('host identity: unconfirmed writes are refused before the handler runs', async () => {
  let calls = 0
  const route = makeRoute({
    handler: async () => {
      calls += 1
      return { status: 200, json: { ok: true } }
    },
  })

  // No connection service at all (older hosts): write refused, nothing runs.
  const noConnection = await invoke(undefined, route, WRITE_OPTIONS)
  assert.equal(noConnection.status, 403)
  assert.equal(noConnection.json.code, 'HOST_IDENTITY_UNVERIFIED')
  assert.match(noConnection.json.error, /无法确认宿主身份/)
  assert.equal(calls, 0, 'the write handler must not run without a confirmed host identity')

  // A connection object that exposes no admission method cannot confirm identity.
  const bareConnection = { get: (name) => (name === 'connection' ? {} : undefined) }
  const bare = await invoke(bareConnection, route, WRITE_OPTIONS)
  assert.equal(bare.status, 403)
  assert.equal(bare.json.code, 'HOST_IDENTITY_UNVERIFIED')
  assert.equal(calls, 0)

  // A throwing admission must not become an open door for writes...
  const throwing = { get: (name) => (name === 'connection' ? { admit: () => { throw new Error('boom') } } : undefined) }
  const rejected = await invoke(throwing, route, WRITE_OPTIONS)
  assert.equal(rejected.status, 403)
  assert.equal(rejected.json.code, 'HOST_IDENTITY_UNVERIFIED')
  assert.equal(calls, 0)

  // ...while read-only checkup keeps the loopback compatibility fallback.
  const readRoute = makeRoute({ method: 'GET', handler: async () => ({ status: 200, json: { ok: true } }) })
  const readLocal = await invoke(throwing, readRoute, {
    method: 'GET',
    headers: { host: '127.0.0.1:54764' },
    remoteAddress: '127.0.0.1',
  })
  assert.equal(readLocal.status, 200)
  const readRemote = await invoke(throwing, readRoute, { method: 'GET', remoteAddress: '10.1.2.3' })
  assert.equal(readRemote.status, 403)

  // Routes that are explicitly read-only may opt out of host confirmation.
  const readOnlyPost = makeRoute({ hostIdentity: 'optional' })
  const fallback = await invoke(undefined, readOnlyPost, WRITE_OPTIONS)
  assert.equal(fallback.status, 200)
})

test('access fence: connection.admit confirms host identity for reads and writes', async () => {
  const route = makeRoute()
  const admitted = await invoke(admitHost, route, {
    ...WRITE_OPTIONS,
    // The host admission policy already accepted this authority; the write is allowed.
    headers: { ...WRITE_OPTIONS.headers, host: 'evil.example:54764', origin: 'http://evil.example:54764' },
    remoteAddress: '10.1.2.3',
  })
  assert.equal(admitted.status, 200)
  assert.equal(admitted.json.ok, true)

  const readRoute = makeRoute({ method: 'GET', handler: async () => ({ status: 200, json: { ok: true } }) })
  const readAdmitted = await invoke(admitHost, readRoute, { method: 'GET', remoteAddress: '10.1.2.3' })
  assert.equal(readAdmitted.status, 200)

  // An explicit host rejection stays final for reads and writes, even from loopback.
  const reject403 = { get: (name) => (name === 'connection' ? { admit: () => ({ rejection: 403 }) } : undefined) }
  assert.equal((await invoke(reject403, route, WRITE_OPTIONS)).status, 403)
  assert.equal((await invoke(reject403, readRoute, { method: 'GET', headers: { host: '127.0.0.1:54764' } })).status, 403)

  const reject401 = { get: (name) => (name === 'connection' ? { admit: () => ({ rejection: 401 }) } : undefined) }
  const unauthorized = await invoke(reject401, route, WRITE_OPTIONS)
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.json.code, 'UNAUTHORIZED')

  const reject503 = { get: (name) => (name === 'connection' ? { admit: () => ({ rejection: 503 }) } : undefined) }
  const unavailable = await invoke(reject503, readRoute, { method: 'GET', headers: { host: '127.0.0.1:54764' } })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.json.code, 'HOST_AUTH_UNAVAILABLE')

  // A malformed admission result is not a confirmation.
  const malformed = { get: (name) => (name === 'connection' ? { admit: () => ({}) } : undefined) }
  const malformedWrite = await invoke(malformed, route, WRITE_OPTIONS)
  assert.equal(malformedWrite.status, 403)
  assert.equal(malformedWrite.json.code, 'HOST_IDENTITY_UNVERIFIED')
})

test('access fence: the WebServer-admitted peer confirms host identity for reads and writes', async () => {
  // DSH 0.3 WebServer authenticates required routes and hands the admitted Peer
  // to the handler. That peer is the primary host confirmation: no connection
  // service lookup is needed and a host-admitted remote authority stays allowed.
  const route = makeRoute()
  const admittedWrite = await invoke(undefined, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, host: 'trusted.example:54764', origin: 'http://trusted.example:54764' },
    remoteAddress: '10.1.2.3',
  }, HOST_PEER)
  assert.equal(admittedWrite.status, 200)
  assert.equal(admittedWrite.json.ok, true)

  const readRoute = makeRoute({ method: 'GET', handler: async () => ({ status: 200, json: { ok: true } }) })
  const admittedRead = await invoke(undefined, readRoute, { method: 'GET', remoteAddress: '10.1.2.3' }, HOST_PEER)
  assert.equal(admittedRead.status, 200)

  // C-03: an aborted or malformed Peer is not identity confirmation.
  const abortedPeer = await invoke(undefined, route, WRITE_OPTIONS, { principal: { kind: 'owner' }, signal: { aborted: true } })
  assert.equal(abortedPeer.status, 403)
  assert.equal(abortedPeer.json.code, 'HOST_IDENTITY_UNVERIFIED')
  const malformedPeer = await invoke(undefined, route, WRITE_OPTIONS, { principal: 'not-an-object' })
  assert.equal(malformedPeer.status, 403)
  assert.equal(malformedPeer.json.code, 'HOST_IDENTITY_UNVERIFIED')

  // Without a peer, an anonymous write still fails closed even if a legacy
  // connection fence would deny it or is absent.
  const denyLegacy = { get: (name) => (name === 'connection' ? { requestRejection: () => ({ reason: 'blocked' }) } : undefined) }
  const noPeer = await invoke(denyLegacy, route, WRITE_OPTIONS)
  assert.equal(noPeer.status, 403)
  assert.equal(noPeer.json.code, 'FORBIDDEN')
})

test('isRequestAllowed + tryGet tolerate a missing ctx', () => {
  assert.equal(isRequestAllowed(undefined, { socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isRequestAllowed({ get: () => { throw new Error('no service') } }, { socket: { remoteAddress: '10.0.0.1' } }), false)
})

test('CSRF: cross-site writes are refused, same-origin writes pass', async () => {
  const route = makeRoute()
  const crossSite = await invoke(allowHost, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, origin: 'https://evil.example', host: '127.0.0.1:54764' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(crossSite.json.error, '已拦截跨站写入请求，本次未修改任何配置')
  assert.equal(crossSite.json.detail, 'forbidden: cross-origin write')

  const crossSiteFetchMetadata = await invoke(allowHost, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, 'sec-fetch-site': 'cross-site', host: '127.0.0.1:54764' },
  })
  assert.equal(crossSiteFetchMetadata.status, 403)

  const sameOrigin = await invoke(allowHost, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, origin: 'http://127.0.0.1:54764', host: '127.0.0.1:54764' },
  })
  assert.equal(sameOrigin.status, 200)

  const noOrigin = await invoke(allowHost, route, WRITE_OPTIONS)
  assert.equal(noOrigin.status, 200)
})

test('DNS rebinding: read-only POST routes on the loopback fallback still need a loopback Host header', async () => {
  // deep-scan / check-releases are POST but do not mutate DSH config, so they may
  // keep the loopback fallback. That fallback still requires a loopback Host.
  const route = makeRoute({ hostIdentity: 'optional' })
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
  const optionalWrite = makeRoute({ hostIdentity: 'optional' })
  const writeMissingHost = await invoke(undefined, optionalWrite, {
    ...WRITE_OPTIONS,
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(writeMissingHost.status, 403)
  assert.equal(writeMissingHost.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(writeMissingHost.json.error, '已拦截跨站写入请求，本次未修改任何配置')
  assert.equal(writeMissingHost.json.detail, '缺少 Host 请求头')

  const writeEvilHost = await invoke(undefined, optionalWrite, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, host: 'evil.example:54764', origin: 'http://evil.example:54764' },
  })
  assert.equal(writeEvilHost.status, 403)
  assert.equal(writeEvilHost.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(writeEvilHost.json.error, '已拦截跨站写入请求，本次未修改任何配置')
})

test('DNS rebinding: legal loopback Host values are admitted', async () => {
  const route = makeRoute({ hostIdentity: 'optional' })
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
  const crossSite = await invoke(allowHost, route, {
    ...WRITE_OPTIONS,
    headers: { ...WRITE_OPTIONS.headers, referer: 'http://evil.example:54764/attack' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.json.code, 'CROSS_ORIGIN_BLOCKED')
  assert.equal(crossSite.json.detail, 'forbidden: cross-origin write')

  const sameOrigin = await invoke(allowHost, route, {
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
  const response = await invoke(allowHost, makeRoute(), {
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
  const tooLarge = await invoke(allowHost, makeRoute(), {
    ...WRITE_OPTIONS,
    body: 'x'.repeat(BODY_LIMIT + 10),
  })
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.json.code, 'PAYLOAD_TOO_LARGE')

  const invalidJson = await invoke(allowHost, makeRoute(), { ...WRITE_OPTIONS, body: '{not-json' })
  assert.equal(invalidJson.status, 400)
  assert.equal(invalidJson.json.code, 'INVALID_JSON')

  const arrayBody = await invoke(allowHost, makeRoute(), { ...WRITE_OPTIONS, body: '[1,2]' })
  assert.equal(arrayBody.status, 400)
  assert.equal(arrayBody.json.code, 'INVALID_INPUT')

  const emptyBody = await invoke(allowHost, makeRoute(), { ...WRITE_OPTIONS, body: '' })
  assert.equal(emptyBody.status, 200)
  assert.deepEqual(emptyBody.json.payload, {})
})

test('route table + adapter: real write routes fail closed before any host or patch side effect', async () => {
  const sideEffects = []
  const patchStore = {
    readPatch: () => { sideEffects.push('readPatch'); return null },
    writePatch: async () => { sideEffects.push('writePatch'); return { changed: true } },
    listSnapshots: async () => [],
    latestSnapshot: async () => null,
  }
  const host = {
    listEntries: async () => { sideEffects.push('listEntries'); return { entries: [], warnings: [] } },
    patchPath: () => '',
    profilePath: () => '',
    dataRoot: () => '',
    readUserProtected: async () => { sideEffects.push('readUserProtected'); return [] },
    writeUserProtected: async () => { sideEffects.push('writeUserProtected'); return true },
    upgradePlugin: async () => { sideEffects.push('upgradePlugin'); return { application: 'applied' } },
    installSkillSlim: async () => { sideEffects.push('installSkillSlim'); return { ok: true, applied: true } },
    runtimeVersion: () => null,
    sessionEvents: () => null,
    listTools: async () => ({ tools: [], warnings: [] }),
  }
  const routes = createRoutes({ host, patchStore })
  for (const name of ['toggle', 'sleep-idle', 'undo', 'upgrade', 'install-skill-slim', 'user-protect']) {
    const route = routes.find((item) => item.path === '/api/plugin-slim/' + name)
    assert.ok(route, name + ' route must exist')
    assert.equal(route.hostIdentity, 'required', name + ' must require a confirmed host identity')
    const response = await invoke(undefined, route, { ...WRITE_OPTIONS, url: route.path })
    assert.equal(response.status, 403, name + ' must be refused without a host identity')
    assert.equal(response.json.code, 'HOST_IDENTITY_UNVERIFIED', name + ' must return HOST_IDENTITY_UNVERIFIED')
  }
  assert.deepEqual(sideEffects, [], 'refused routes must not read/write the patch, host entries or user-protected list')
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
  const response = await invoke(allowHost, failing, WRITE_OPTIONS)
  assert.equal(response.status, 500)
  // detail is optional: an envelope without a technical fact must not grow one.
  assert.deepEqual(response.json, { ok: false, code: 'PATCH_WRITE_FAILED', error: '补丁写入失败' })
  assert.equal(Object.hasOwn(response.json, 'detail'), false)

  const unexpected = makeRoute({
    handler: async () => {
      throw new Error('unexpected')
    },
  })
  const generic = await invoke(allowHost, unexpected, WRITE_OPTIONS)
  assert.equal(generic.status, 500)
  assert.equal(generic.json.code, 'INTERNAL_ERROR')

  const bare = makeRoute({ handler: async () => ({ ok: true }) })
  const bareResponse = await invoke(allowHost, bare, WRITE_OPTIONS)
  assert.equal(bareResponse.status, 200)
  assert.deepEqual(bareResponse.json, { ok: true })
})
