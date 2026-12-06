/* 轻装本地预览：静态文件 + 完整内存 Mock API，不接触真实 DSH 配置。 */
'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const HOST = '127.0.0.1'
const HOT_RELOAD_HINT = '演示状态已即时更新；真实环境若未自动热生效，重启 DSH 后生效。'
const MAX_BODY = 64 * 1024

function parsePort(argv) {
  const index = argv.indexOf('--port')
  const inline = argv.find((arg) => arg.startsWith('--port='))
  const raw = inline ? inline.slice('--port='.length) : index >= 0 ? argv[index + 1] : process.env.PORT || '7101'
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须是 1–65535 的整数。')
  }
  return port
}

function makeTools(prefix, alwaysCount, deferredCount, totalChars, totalTokens, usage) {
  const tools = []
  const count = alwaysCount + deferredCount
  for (let index = 0; index < count; index += 1) {
    const deferred = index >= alwaysCount
    const chars = deferred ? 260 + index * 13 : Math.floor(totalChars / Math.max(alwaysCount, 1)) + (index < totalChars % Math.max(alwaysCount, 1) ? 1 : 0)
    const estimatedTokens = deferred ? 82 + index * 4 : Math.floor(totalTokens / Math.max(alwaysCount, 1)) + (index < totalTokens % Math.max(alwaysCount, 1) ? 1 : 0)
    const used30d = index < alwaysCount && usage > 0 ? Math.floor(usage / Math.max(alwaysCount, 1)) + (index < usage % Math.max(alwaysCount, 1) ? 1 : 0) : usage > 0 ? 0 : 0
    tools.push({
      name: prefix + '_' + (deferred ? 'deferred_' : 'tool_') + (index + 1),
      description: deferred ? '按需加载的演示工具，不占每轮常驻定义体积' : '用于预览体检、用量与工具详情的演示工具',
      chars,
      estimatedTokens,
      deferred,
      schemaMeasured: true,
      used30d,
      lastUsedAt: used30d > 0 ? '2026-12-06T18:00:00.000Z' : null,
    })
  }
  return tools
}

function basePlugins() {
  return [
    {
      entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', version: '1.2.0',
      description: '演示吃灰插件：注册了较多常驻工具，近 30 天未使用。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('demo_search', 5, 0, 2840, 920, 0),
    },
    {
      entryId: 'demo-translator', name: 'dsh-demo-translator', version: '0.8.2',
      description: '演示翻译能力包，工具定义较长，但近 30 天没有调用。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('demo_translate', 4, 0, 2200, 710, 0),
    },
    {
      entryId: 'demo-notes', name: 'dsh-demo-notes', version: '2.1.0',
      description: '演示笔记插件：近 30 天未用，可在确认后随整批一起休眠。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('demo_notes', 3, 0, 1360, 450, 0),
    },
    {
      entryId: 'demo-research', name: 'dsh-demo-research', version: '1.6.3',
      description: '常用检索工具，调用记录充足，轻装不会建议休眠。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 42,
      tools: makeTools('demo_research', 8, 1, 5200, 1680, 42),
    },
    {
      entryId: 'demo-image', name: 'dsh-demo-image', version: '0.5.1',
      description: '近期仍在使用的图像工具，保留常驻即可。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 7,
      tools: makeTools('demo_image', 4, 0, 3100, 990, 7),
    },
    {
      entryId: 'demo-pure-ui', name: 'dsh-demo-pure-ui', version: '1.0.4',
      description: '只有界面，没有注册常驻 Agent 工具，放心保留。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('demo_ui', 0, 2, 0, 0, 0),
    },
    {
      entryId: 'demo-deferred', name: 'dsh-demo-deferred', version: '1.3.0',
      description: '全部工具均按需加载，不增加每轮常驻工具定义。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('demo_lazy', 0, 4, 0, 0, 0),
    },
    {
      entryId: 'demo-sleeping', name: 'dsh-demo-sleeping', version: '0.9.0',
      description: '已经休眠的演示插件，可单独唤醒，也可通过撤销恢复前态。',
      enabled: false, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('demo_sleeping', 3, 0, 1800, 590, 0),
    },
    {
      entryId: 'core-agent', name: '@deepseek-ai/agent-core', version: '0.3.0',
      description: '宿主官方核心组件。',
      enabled: true, protected: true, protectReason: 'DSH 官方核心组件已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 120,
      tools: makeTools('core_agent', 9, 1, 6500, 2100, 120),
    },
    {
      entryId: 'core-web', name: '@deepseek-ai/web-ui', version: '0.3.0',
      description: '宿主 Web 界面核心。',
      enabled: true, protected: true, protectReason: '宿主基础界面已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 30,
      tools: makeTools('core_web', 4, 0, 2800, 900, 30),
    },
    {
      entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: '0.1.0',
      description: '轻装自身，避免误关后无法恢复。',
      enabled: true, protected: true, protectReason: '轻装自保护：保留面板才能随时恢复其他插件。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 0, tools: [],
    },
  ]
}

function baseUnattributed() {
  return [
    {
      name: 'builtin_read_file', description: '读取文件（未归因到第三方插件）',
      chars: 420, estimatedTokens: 135, deferred: false, schemaMeasured: true,
      used30d: 120, lastUsedAt: '2026-12-06T18:00:00.000Z',
    },
    {
      name: 'builtin_lazy_fetch', description: '按需读取网页（未归因到第三方插件）',
      chars: 380, estimatedTokens: 120, deferred: true, schemaMeasured: true,
      used30d: 8, lastUsedAt: '2026-12-05T10:00:00.000Z',
    },
  ]
}

let scenario = 'normal'
let plugins = []
let unattributedTools = []
let snapshots = []
let snapshotSerial = 0

function resetDemo() {
  plugins = basePlugins()
  unattributedTools = baseUnattributed()
  snapshots = []
  snapshotSerial = 0
  scenario = 'normal'
}

resetDemo()

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function statusFor(plugin, usageKnown) {
  if (plugin.protected) return 'protected'
  if (!plugin.enabled) return 'sleeping'
  const alwaysLoadedTools = plugin.tools.filter((tool) => !tool.deferred).length
  if (alwaysLoadedTools === 0) return 'zero-burden'
  if (!usageKnown) return 'heavy-unknown'
  if (plugin.usage === 0) return 'idle-heavy'
  return 'active-heavy'
}

function latestSnapshot() {
  for (let index = snapshots.length - 1; index >= 0; index -= 1) {
    if (!snapshots[index].restored) {
      return {
        id: snapshots[index].id,
        createdAt: snapshots[index].createdAt,
        count: snapshots[index].changes.length,
        summary: snapshots[index].summary,
      }
    }
  }
  return null
}

function buildReport() {
  const usageKnown = scenario !== 'unknown'
  const viewPlugins = plugins.map((plugin) => {
    const alwaysTools = plugin.tools.filter((tool) => !tool.deferred)
    const deferredTools = plugin.tools.filter((tool) => tool.deferred)
    const view = clone(plugin)
    delete view.usage
    view.status = statusFor(plugin, usageKnown)
    view.alwaysLoadedTools = alwaysTools.length
    view.deferredTools = deferredTools.length
    view.alwaysLoadedChars = alwaysTools.reduce((sum, tool) => sum + tool.chars, 0)
    view.alwaysLoadedTokens = alwaysTools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
    view.used30d = alwaysTools.length === 0 || !usageKnown ? null : plugin.usage
    view.lastUsedAt = usageKnown && plugin.usage > 0 ? '2026-12-06T18:00:00.000Z' : null
    view.tools.forEach((tool) => {
      if (!usageKnown) {
        tool.used30d = null
        tool.lastUsedAt = null
      }
    })
    return view
  })

  const enabledViews = viewPlugins.filter((plugin) => plugin.enabled)
  const currentTools = enabledViews.flatMap((plugin) => plugin.tools).concat(unattributedTools)
  const currentAlways = currentTools.filter((tool) => !tool.deferred)
  const currentDeferred = currentTools.filter((tool) => tool.deferred)
  const idle = viewPlugins.filter((plugin) => plugin.status === 'idle-heavy')
  const alwaysLoadedChars = currentAlways.reduce((sum, tool) => sum + tool.chars, 0)
  const idleHeavyChars = idle.reduce((sum, plugin) => sum + plugin.alwaysLoadedChars, 0)
  const manageable = viewPlugins.filter((plugin) => !plugin.protected)

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalPlugins: viewPlugins.length,
      manageablePlugins: manageable.length,
      sleepingPlugins: manageable.filter((plugin) => !plugin.enabled).length,
      protectedPlugins: viewPlugins.filter((plugin) => plugin.protected).length,
      alwaysLoadedTools: currentAlways.length,
      deferredTools: currentDeferred.length,
      alwaysLoadedChars,
      alwaysLoadedTokens: currentAlways.reduce((sum, tool) => sum + tool.estimatedTokens, 0),
      idleHeavyPlugins: idle.length,
      idleHeavyTools: idle.reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0),
      idleHeavyChars,
      idleHeavyTokens: idle.reduce((sum, plugin) => sum + plugin.alwaysLoadedTokens, 0),
      reduciblePercent: alwaysLoadedChars > 0 ? Math.round((idleHeavyChars / alwaysLoadedChars) * 100) : 0,
      usageKnown,
      patchPath: '演示内存（不会读取或修改真实 cordis.patch.yml）',
      patchWritable: true,
    },
    plugins: viewPlugins,
    unattributedTools: unattributedTools.map((tool) => {
      const copy = clone(tool)
      if (!usageKnown) {
        copy.used30d = null
        copy.lastUsedAt = null
      }
      return copy
    }),
    latestSnapshot: latestSnapshot(),
    warnings: usageKnown ? [] : ['演示：历史调用记录不可用，所有工具用量均显示为未知。'],
  }
}

function commonHeaders(contentType) {
  return {
    'content-type': contentType,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  }
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, commonHeaders('application/json; charset=utf-8'))
  response.end(body)
}

function sendError(response, status, code, error) {
  sendJson(response, status, { ok: false, code, error })
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    let text = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      size += Buffer.byteLength(chunk)
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体超过 64 KB。'), { code: 'BODY_TOO_LARGE' }))
        request.destroy()
        return
      }
      text += chunk
    })
    request.on('end', () => {
      try {
        const value = text ? JSON.parse(text) : {}
        if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('not object')
        resolve(value)
      } catch (_) {
        reject(Object.assign(new Error('请求体必须是 JSON 对象。'), { code: 'INVALID_JSON' }))
      }
    })
    request.on('error', reject)
  })
}

function createSnapshot(changes, summary) {
  snapshotSerial += 1
  const id = 'snap-demo-' + Date.now().toString(36) + '-' + snapshotSerial
  const snapshot = {
    id,
    createdAt: new Date().toISOString(),
    changes: changes.map((change) => ({ entryId: change.entryId, enabled: change.enabled })),
    summary,
    restored: false,
  }
  snapshots.push(snapshot)
  return snapshot
}

function responseWithReport(value) {
  return Object.assign({ ok: true, hotReloadHint: HOT_RELOAD_HINT, report: buildReport() }, value)
}

function findManageable(entryId) {
  return plugins.find((plugin) => plugin.entryId === entryId)
}

async function handlePost(request, response, route) {
  const contentType = String(request.headers['content-type'] || '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    sendError(response, 415, 'JSON_REQUIRED', '请使用 application/json 提交请求。')
    return
  }
  let body
  try {
    body = await readJson(request)
  } catch (error) {
    sendError(response, error.code === 'BODY_TOO_LARGE' ? 413 : 400, error.code || 'INVALID_JSON', error.message)
    return
  }

  if (route === 'toggle') {
    if (typeof body.entryId !== 'string' || !body.entryId || typeof body.disabled !== 'boolean') {
      sendError(response, 400, 'INVALID_INPUT', 'entryId 必须是非空字符串，disabled 必须是布尔值。')
      return
    }
    const plugin = findManageable(body.entryId)
    if (!plugin) {
      sendError(response, 404, 'ENTRY_NOT_FOUND', '没有找到这个插件。')
      return
    }
    if (plugin.protected || !plugin.canToggle) {
      sendError(response, 403, 'PROTECTED_ENTRY', '这个组件受保护，不能切换。')
      return
    }
    if (plugin.enabled === !body.disabled) {
      sendJson(response, 200, responseWithReport({
        snapshotId: null,
        applied: { entryId: plugin.entryId, name: plugin.name, disabled: body.disabled },
        changed: false,
      }))
      return
    }
    const snapshot = createSnapshot([{ entryId: plugin.entryId, enabled: plugin.enabled }], (body.disabled ? '休眠 ' : '唤醒 ') + plugin.name)
    plugin.enabled = !body.disabled
    sendJson(response, 200, responseWithReport({
      snapshotId: snapshot.id,
      applied: { entryId: plugin.entryId, name: plugin.name, disabled: body.disabled },
      changed: true,
    }))
    return
  }

  if (route === 'sleep-idle') {
    if (!Array.isArray(body.entryIds) || body.entryIds.some((entryId) => typeof entryId !== 'string' || !entryId)) {
      sendError(response, 400, 'INVALID_INPUT', 'entryIds 必须是字符串数组。')
      return
    }
    const uniqueIds = Array.from(new Set(body.entryIds))
    const selected = []
    for (const entryId of uniqueIds) {
      const plugin = findManageable(entryId)
      if (!plugin) {
        sendError(response, 404, 'ENTRY_NOT_FOUND', '批量操作中有插件不存在，整批未修改。')
        return
      }
      if (plugin.protected || !plugin.canToggle) {
        sendError(response, 403, 'PROTECTED_ENTRY', '批量操作中有受保护组件，整批未修改。')
        return
      }
      selected.push(plugin)
    }
    const changing = selected.filter((plugin) => plugin.enabled)
    if (changing.length === 0) {
      sendJson(response, 200, responseWithReport({ snapshotId: null, count: 0, applied: [] }))
      return
    }
    const snapshot = createSnapshot(changing.map((plugin) => ({ entryId: plugin.entryId, enabled: plugin.enabled })), '批量休眠 ' + changing.length + ' 个插件')
    changing.forEach((plugin) => { plugin.enabled = false })
    sendJson(response, 200, responseWithReport({
      snapshotId: snapshot.id,
      count: changing.length,
      applied: changing.map((plugin) => ({ entryId: plugin.entryId, name: plugin.name, disabled: true })),
    }))
    return
  }

  if (route === 'undo') {
    if (typeof body.snapshotId !== 'undefined' && (typeof body.snapshotId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(body.snapshotId))) {
      sendError(response, 400, 'INVALID_SNAPSHOT_ID', '快照编号格式不正确。')
      return
    }
    let snapshot
    if (body.snapshotId) {
      snapshot = snapshots.find((item) => item.id === body.snapshotId)
      if (!snapshot) {
        sendError(response, 404, 'SNAPSHOT_NOT_FOUND', '没有找到指定快照。')
        return
      }
    } else {
      for (let index = snapshots.length - 1; index >= 0; index -= 1) {
        if (!snapshots[index].restored) {
          snapshot = snapshots[index]
          break
        }
      }
    }
    if (!snapshot) {
      sendJson(response, 200, responseWithReport({
        restored: false, alreadyRestored: false, snapshotId: null,
        message: '当前没有可撤销的操作快照',
      }))
      return
    }
    const alreadyRestored = snapshot.restored
    if (!alreadyRestored) {
      snapshot.changes.forEach((change) => {
        const plugin = findManageable(change.entryId)
        if (plugin) plugin.enabled = change.enabled
      })
      snapshot.restored = true
    }
    sendJson(response, 200, responseWithReport({
      restored: true,
      alreadyRestored,
      snapshotId: snapshot.id,
      message: alreadyRestored ? '这个快照此前已恢复，无需重复操作' : '已撤销「' + snapshot.summary + '」',
    }))
    return
  }

  sendError(response, 404, 'NOT_FOUND', '未知演示接口。')
}

function serveFile(response, file, contentType, method) {
  fs.readFile(file, (error, content) => {
    if (error) {
      sendJson(response, 404, { ok: false, code: 'NOT_FOUND', error: '文件不存在。' })
      return
    }
    response.writeHead(200, commonHeaders(contentType))
    response.end(method === 'HEAD' ? undefined : content)
  })
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://' + HOST)
    const pathname = decodeURIComponent(url.pathname)
    if (pathname === '/api/plugin-slim/report' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (url.searchParams.get('reset') === '1') resetDemo()
      const requestedScenario = url.searchParams.get('scenario')
      if (requestedScenario === 'normal' || requestedScenario === 'unknown') scenario = requestedScenario
      sendJson(response, 200, buildReport())
      return
    }
    if (pathname.startsWith('/api/plugin-slim/')) {
      if (request.method !== 'POST') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', '这个接口只接受 POST。')
        return
      }
      await handlePost(request, response, pathname.slice('/api/plugin-slim/'.length))
      return
    }
    if (pathname === '/' || pathname === '/index.html' || pathname === '/docs/ui-preview.html') {
      serveFile(response, path.join(ROOT, 'docs', 'ui-preview.html'), 'text/html; charset=utf-8', request.method)
      return
    }
    if (pathname === '/client.js') {
      serveFile(response, path.join(ROOT, 'client.js'), 'text/javascript; charset=utf-8', request.method)
      return
    }
    if (pathname === '/icon.svg') {
      serveFile(response, path.join(ROOT, 'icon.svg'), 'image/svg+xml; charset=utf-8', request.method)
      return
    }
    if (pathname === '/favicon.ico') {
      response.writeHead(204, commonHeaders('image/x-icon'))
      response.end()
      return
    }
    sendJson(response, 404, { ok: false, code: 'NOT_FOUND', error: '没有这个预览资源。' })
  } catch (error) {
    if (!response.headersSent) sendError(response, 500, 'DEMO_ERROR', '演示服务遇到问题：' + error.message)
    else response.end()
  }
})

server.on('error', (error) => {
  console.error('[plugin-slim] 预览服务启动失败：' + error.message)
  process.exitCode = 1
})

server.listen(parsePort(process.argv.slice(2)), HOST, () => {
  const address = server.address()
  console.log('[plugin-slim] 轻装交互预览已启动')
  console.log('  页面：http://' + HOST + ':' + address.port + '/')
  console.log('  Mock API：http://' + HOST + ':' + address.port + '/api/plugin-slim/report')
  console.log('  所有操作仅修改内存；按 Ctrl+C 停止。')
})
