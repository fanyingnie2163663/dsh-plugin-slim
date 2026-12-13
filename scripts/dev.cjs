/* 轻装本地预览：静态文件 + 完整内存 Mock API，不接触真实 DSH 配置。 */
'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const PACKAGE = require(path.join(ROOT, 'package.json'))
const HOST = '127.0.0.1'
const HOT_RELOAD_HINT_NOW = '配置已更新并在当前会话生效。'
const HOT_RELOAD_HINT_PENDING = '配置已写入并自动备份；若宿主启用了实时重载，通常数秒内自动生效，否则重启 DSH 后生效。'
const MAX_BODY = 64 * 1024
const MAX_SNAPSHOTS = 20
const UPGRADE_SCENARIO = 'dsh-0.3-upgrade'
const SCENARIOS = ['normal', 'healthy-warning', 'unknown', 'degraded', 'readonly', 'conflict', 'truncated', 'pending', 'hmr-delayed', 'write-conflict', UPGRADE_SCENARIO]
const MILESTONES = Object.freeze([
  { id: 'dsh-0.3', kind: 'dsh', label: 'DSH 0.3.0', date: '2026-12-13', impact: '启用硬性版本门禁并原生内置多项能力，旧 0.2 插件易失效或重叠' },
  { id: 'ds-v4.1-suite', kind: 'model', label: 'DeepSeek-V4.1 原生套件', date: '2026-11-13', impact: '原生支持多模态视觉、联网搜索与文档解析，同类旧外挂易冗余' },
  { id: 'ds-v4', kind: 'model', label: 'DeepSeek-V4 时代', date: '2026-04-24', impact: '百万上下文与原生推理普及，V3 时代保姆式脚手架插件易降质' },
  { id: 'dsh-0.2', kind: 'dsh', label: 'DSH 0.2.0', date: '2026-01-01', impact: '多 profile 架构分水岭，0.1 时代老插件易路径失配' },
])
const RELEASE_DATES = Object.freeze({
  'notes-organizer': '2026-10-18T09:20:00.000Z',
  'document-converter': '2026-03-12T11:30:00.000Z',
  'rss-digest': '2026-11-28T08:15:00.000Z',
  'web-screenshot': '2026-08-06T14:40:00.000Z',
  'code-search': '2026-12-02T10:05:00.000Z',
  'image-inspector': '2026-05-16T07:50:00.000Z',
  'ego-browser': '2026-09-22T16:10:00.000Z',
  'legacy-reader': '2025-12-19T04:25:00.000Z',
  'offline-knowledge': '2026-10-03T12:00:00.000Z',
  'partial-registry': '2026-02-08T06:45:00.000Z',
  'reading-theme': '2026-11-20T13:35:00.000Z',
  'lazy-translator': '2026-12-08T09:55:00.000Z',
  'csv-cleaner': '2026-07-14T02:30:00.000Z',
  'core-agent': '2026-12-13T01:00:00.000Z',
  'core-web': '2026-12-13T01:00:00.000Z',
  'plugin-slim': '2026-12-13T02:00:00.000Z',
})

function makeCompat(status, overrides) {
  return Object.assign({
    status,
    layer: null,
    requirementLabel: status === 'sleeping' ? null : '>=0.1.5 <0.4.0',
    unmet: {},
    shadowedByProfile: false,
    installationBundle: false,
    reason: null,
    repairHint: null,
    upgradeCommand: null,
    exemptCommand: null,
  }, overrides || {})
}

function eraTagsFor(plugin) {
  const tags = []
  const status = plugin.compat.status
  if (status === 'bundle-skipped' || status === 'row-denied') tags.push({ id: 'pre-dsh-0.3', label: '不兼容当前 DSH', tone: 'danger' })
  if (status === 'rc-risk') tags.push({ id: 'rc-risk', label: '0.3 正式版前失效风险', tone: 'warn' })
  if (status === 'ok') tags.push({ id: 'dsh-0.3-ready', label: '已适配 DSH 0.3', tone: 'ok' })
  if (plugin.publishedAt) {
    if (plugin.publishedAt < '2026-04-24') tags.push({ id: 'pre-ds-v4', label: '发布于 V4 时代前', tone: 'warn' })
    else if (plugin.publishedAt < '2026-11-13') tags.push({ id: 'pre-ds-v4.1', label: '发布于 V4.1 原生套件前', tone: 'info' })
  }
  return tags.slice(0, 2)
}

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
      attributionConfidence: 'exact',
      used30d,
      lastUsedAt: used30d > 0 ? '2026-12-06T18:00:00.000Z' : null,
    })
  }
  return tools
}

function basePlugins() {
  const plugins = [
    {
      entryId: 'notes-organizer', name: 'dsh-notes-organizer', version: '1.2.0',
      description: '整理会议纪要、归档零散笔记，并建立可检索的摘要索引。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://github.com/fanyingnie2163663/dsh-notes-organizer/issues',
      expressionManaged: false, source: 'loader', usage: 0,
      dependents: [
        { entryId: 'code-search', name: 'dsh-code-search', relation: 'dependencies' },
        { entryId: 'image-inspector', name: 'dsh-image-inspector', relation: 'peerDependencies' },
      ],
      tools: makeTools('notes', 5, 0, 2840, 920, 0),
    },
    {
      entryId: 'document-converter', name: 'dsh-document-converter', version: '0.8.2',
      description: '在常见文档格式之间转换内容，保留标题、表格与链接。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0, hasClientPanel: true,
      tools: makeTools('document', 4, 0, 2200, 710, 0),
    },
    {
      entryId: 'rss-digest', name: 'dsh-rss-digest', version: '1.1.0',
      description: '汇总订阅源更新并生成定时摘要，无界面面板与其他插件依赖。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://gitee.com/fanyingnie2163663/dsh-rss-digest/issues',
      expressionManaged: false, source: 'loader', usage: 0, hasClientPanel: false,
      tools: makeTools('rss_digest', 3, 0, 1680, 540, 0),
    },
    {
      entryId: 'web-screenshot', name: 'dsh-web-screenshot', version: '2.1.0',
      description: '截取网页首屏或完整页面，适合保存资料与整理设计参考。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0, attributionConfidence: 'mixed',
      tools: makeTools('screenshot', 3, 0, 1360, 450, 0),
    },
    {
      entryId: 'code-search', name: 'dsh-code-search', version: '1.6.3',
      description: '按符号、关键词和文件路径检索代码，快速定位实现与引用。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://gitlab.com/fanyingnie2163663/dsh-code-search/-/issues',
      expressionManaged: false, source: 'loader', usage: 42,
      tools: makeTools('code_search', 8, 1, 5200, 1680, 42),
    },
    {
      entryId: 'image-inspector', name: 'dsh-image-inspector', version: '0.5.1',
      description: '读取图片尺寸与基础信息，辅助检查导出素材。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      userProtected: true,
      expressionManaged: false, source: 'loader', usage: 7,
      tools: makeTools('image_info', 4, 0, 3100, 990, 7),
    },
    {
      entryId: 'ego-browser', name: 'dsh-ego-browser', version: '1.4.0',
      description: '内置浏览器与网页自动化能力；常规扫描因内置资源过多而未完整覆盖。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
      scanReason: '常规扫描在 200 个文件处触及上限，浏览器内核与内置页面资源尚未完全覆盖。',
      tools: makeTools('ego_browser', 12, 2, 8400, 2740, 0),
    },
    {
      entryId: 'legacy-reader', name: 'dsh-legacy-reader', version: '0.6.2',
      description: '读取旧版资料库；部分目录读取失败，可单独重试静态扫描。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://github.com/fanyingnie2163663/dsh-legacy-reader/issues',
      expressionManaged: false, source: 'loader', usage: 6,
      scanIncomplete: true, scanTruncated: false, scanReadFailed: true, scanMode: 'standard',
      scanReason: '部分缓存目录读取失败，工具注册信息可能未完整统计。',
      tools: makeTools('legacy_reader', 6, 0, 3900, 1260, 6),
    },
    {
      entryId: 'offline-knowledge', name: 'dsh-offline-knowledge', version: '2.0.1',
      description: '包含超大内置知识库的离线检索插件，用于演示深度扫描后仍超限。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'deep',
      scanReason: '已扫描至 2000 个文件 / 16 MB 上限，仍有超大内置资源未覆盖。',
      deepScanOutcome: 'incomplete',
      tools: makeTools('offline_knowledge', 16, 0, 11200, 3650, 0),
    },
    {
      entryId: 'partial-registry', name: 'dsh-partial-registry', version: '0.4.0',
      description: '静态扫描未完整覆盖注册位置，当前没有识别出常驻工具。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
      scanReason: '常规扫描触及上限，尚未完整识别工具注册信息。',
      tools: [],
    },
    {
      entryId: 'reading-theme', name: 'dsh-reading-theme', version: '1.0.4',
      description: '提供专注阅读界面，不注册常驻 Agent 工具。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('reading_ui', 0, 2, 0, 0, 0),
    },
    {
      entryId: 'lazy-translator', name: 'dsh-lazy-translator', version: '1.3.0',
      description: '翻译工具按需加载，不增加每轮常驻工具定义。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('translate', 0, 4, 0, 0, 0),
    },
    {
      entryId: 'csv-cleaner', name: 'dsh-csv-cleaner', version: '0.9.0',
      description: '清洗表格空行与重复值；当前已休眠，可随时唤醒。',
      enabled: false, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      lastKnownFootprint: { alwaysLoadedTools: 3, deferredTools: 0, alwaysLoadedChars: 1800, alwaysLoadedTokens: 590 },
      tools: makeTools('csv_clean', 3, 0, 1800, 590, 0),
    },
    {
      entryId: 'core-agent', name: '@deepseek-ai/agent-core', version: '0.3.0',
      description: 'DSH 官方核心组件。',
      enabled: true, protected: true, protectReason: 'DSH 官方核心组件已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 120,
      tools: makeTools('core_agent', 9, 1, 6500, 2100, 120),
    },
    {
      entryId: 'core-web', name: '@deepseek-ai/web-ui', version: '0.3.0',
      description: 'DSH Web 界面核心。',
      enabled: true, protected: true, protectReason: 'DSH 基础界面已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 30,
      tools: makeTools('core_web', 4, 0, 2800, 900, 30),
    },
    {
      entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: PACKAGE.version,
      description: '轻装自身，避免误关后无法恢复。',
      enabled: true, protected: true, protectReason: '轻装自保护：保留面板才能随时恢复其他插件。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 0, tools: [],
    },
  ]
  const mixedPlugin = plugins.find((plugin) => plugin.entryId === 'web-screenshot')
  mixedPlugin.tools.forEach((tool, index) => {
    tool.attributionConfidence = index === 0 ? 'exact' : 'heuristic'
  })
  plugins.find((plugin) => plugin.entryId === 'notes-organizer').tools[0].schemaMeasured = false
  plugins.forEach((plugin, index) => {
    plugin.compat = makeCompat(plugin.enabled ? 'ok' : 'sleeping')
    plugin.installedAt = new Date(Date.UTC(2026, 10, 1 + index, 8, 30)).toISOString()
    plugin.publishedAt = null
    plugin.releaseDateSource = null
    plugin.eraTags = eraTagsFor(plugin)
    plugin.toolErrorCount = plugin.usage > 0 ? 0 : null
    plugin.toolErrorRate = plugin.usage > 0 ? 0 : null
    plugin.highFriction = false
    plugin.issuesUrl = plugin.issuesUrl || null
    plugin.userProtected = plugin.userProtected === true
  })
  return plugins
}

function baseUnattributed() {
  return [
    {
      name: 'builtin_read_file', description: '读取文件（未归因到第三方插件）',
      chars: 420, estimatedTokens: 135, deferred: false, schemaMeasured: false,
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
let writeConflictArmed = false
let writeConflictObserved = false
let hmrApplyAt = 0
let releaseCacheCheckedAt = null
const deepScanning = new Set()
// 用户自保护名单（模拟 <dataRoot>/user-protected.json）：只存 entryId，演示内存态。
const userProtectedIds = new Set()

function resetDemo(nextScenario) {
  plugins = basePlugins()
  unattributedTools = baseUnattributed()
  snapshots = []
  snapshotSerial = 0
  scenario = typeof nextScenario === 'string' ? nextScenario : 'normal'
  writeConflictArmed = scenario === 'write-conflict'
  writeConflictObserved = false
  hmrApplyAt = 0
  releaseCacheCheckedAt = null
  deepScanning.clear()
  userProtectedIds.clear()
  if (scenario !== UPGRADE_SCENARIO) return

  const notes = findManageable('notes-organizer')
  notes.compat = makeCompat('bundle-skipped', {
    layer: 'bundle',
    requirementLabel: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2',
    unmet: { 'engines.dsh': '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' },
    installationBundle: true,
    reason: 'engines.dsh 要求 >=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2，不满足当前 DSH 0.3.0-rc.1',
    repairHint: '安装包内置的旧版插件已被门禁跳过，建议直接停用它。',
    upgradeCommand: null,
  })
  const converter = findManageable('document-converter')
  converter.compat = makeCompat('row-denied', {
    layer: 'row',
    requirementLabel: '>=0.2.0 <0.3.0',
    unmet: { 'peerDependencies.@deepseek-ai/dsh': '>=0.2.0 <0.3.0' },
    shadowedByProfile: true,
    reason: '当前插件行被禁用；profile 中还残留同名旧副本，遮蔽了安装目录里的新版本。',
    repairHint: '移除 profile/node_modules 中的旧副本，再启用插件行并重启 DSH。',
    upgradeCommand: 'dsh plugin --profile desktop add dsh-document-converter@latest',
  })
  const rss = findManageable('rss-digest')
  rss.compat = makeCompat('load-failed', {
    layer: 'runtime',
    requirementLabel: '>=0.2.0 <0.4.0',
    reason: '版本门禁已通过，但插件加载后没有进入 active 状态。',
    repairHint: '查看 DSH 启动日志中的加载错误，修复后重启 DSH。',
    exemptCommand: 'dsh plugin --profile desktop compat exempt dsh-rss-digest@1.1.0',
  })
  const screenshot = findManageable('web-screenshot')
  screenshot.compat = makeCompat('rc-risk', {
    layer: 'bundle',
    requirementLabel: '>=0.3.0-rc.1 <0.3.0-0',
    reason: '当前 RC 版本可用，但声明范围不包含 DSH 0.3.0 正式版。',
    repairHint: '升级到明确支持 DSH 0.3 正式版的插件版本。',
    upgradeCommand: 'dsh plugin --profile desktop add dsh-web-screenshot@latest',
  })
  const search = findManageable('code-search')
  search.toolErrorCount = 18
  search.toolErrorRate = 0.43
  search.highFriction = true
  const lazy = findManageable('lazy-translator')
  lazy.compat = makeCompat('exempted', {
    layer: 'bundle',
    requirementLabel: '>=0.2.0 <0.3.0',
    reason: '用户已确认风险并豁免此版本的兼容性限制。',
  })
  plugins.forEach((plugin) => { plugin.eraTags = eraTagsFor(plugin) })
}

resetDemo()

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function statusFor(plugin, usageKnown) {
  if (plugin.protected) return 'protected'
  if (userProtectedIds.has(plugin.entryId)) return 'user-protected'
  if (!plugin.enabled) return 'sleeping'
  const alwaysLoadedTools = plugin.tools.filter((tool) => !tool.deferred).length
  if (alwaysLoadedTools === 0) return plugin.scanIncomplete === true ? 'heavy-unknown' : 'zero-burden'
  if (!usageKnown) return 'heavy-unknown'
  if (plugin.usage === 0) {
    if (plugin.scanIncomplete === true || plugin.attributionConfidence === 'mixed' || plugin.attributionConfidence === 'heuristic') return 'heavy-unknown'
    return 'idle-heavy'
  }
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
        externalModified: scenario === 'conflict' || snapshots[index].externalModified === true,
      }
    }
  }
  return null
}

function buildReport() {
  const usageKnown = scenario !== 'unknown'
  const degraded = scenario === 'degraded'
  const viewPlugins = plugins.map((plugin) => {
    const alwaysTools = plugin.tools.filter((tool) => !tool.deferred)
    const deferredTools = plugin.tools.filter((tool) => tool.deferred)
    const view = clone(plugin)
    delete view.usage
    delete view.deepScanOutcome
    if (!view.enabled) {
      view.compat = makeCompat('sleeping')
      view.eraTags = eraTagsFor(view)
    }
    if (!usageKnown) {
      view.toolErrorCount = null
      view.toolErrorRate = null
      view.highFriction = false
    }
    view.status = statusFor(plugin, usageKnown)
    view.userProtected = userProtectedIds.has(plugin.entryId) === true
    view.issuesUrl = typeof plugin.issuesUrl === 'string' ? plugin.issuesUrl : null
    view.hasClientPanel = plugin.hasClientPanel === true
    view.attributionConfidence = plugin.attributionConfidence || 'exact'
    view.configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled
    view.pendingRestart = plugin.pendingRestart === true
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
  // 用户自保护插件跳过体检统计：不计入兼容计数，也不计入吃灰与减负口径。
  const scannedPlugins = viewPlugins.filter((plugin) => plugin.userProtected !== true)
  const idle = scannedPlugins.filter((plugin) => plugin.status === 'idle-heavy')
  const alwaysLoadedChars = currentAlways.reduce((sum, tool) => sum + tool.chars, 0)
  const idleHeavyChars = idle.reduce((sum, plugin) => sum + plugin.alwaysLoadedChars, 0)
  const manageable = scannedPlugins.filter((plugin) => !plugin.protected)
  const protectedViews = viewPlugins.filter((plugin) => plugin.protected)
  const userProtectedViews = viewPlugins.filter((plugin) => plugin.userProtected === true)
  const compatCounts = {
    bundleSkipped: scannedPlugins.filter((plugin) => plugin.compat.status === 'bundle-skipped').length,
    rowDenied: scannedPlugins.filter((plugin) => plugin.compat.status === 'row-denied').length,
    loadFailed: scannedPlugins.filter((plugin) => plugin.compat.status === 'load-failed').length,
    rcRisk: scannedPlugins.filter((plugin) => plugin.compat.status === 'rc-risk').length,
    exempted: scannedPlugins.filter((plugin) => plugin.compat.status === 'exempted').length,
    highFriction: scannedPlugins.filter((plugin) => plugin.highFriction).length,
  }
  const alwaysUnattributed = unattributedTools.filter((tool) => tool.deferred !== true)
  const warnings = []
  const degradedReasons = []
  if (!usageKnown) {
    warnings.push('sessionQuery unavailable: usage history could not be read')
    degradedReasons.push('历史调用记录不可用；用量未知不会被当成 0 次。')
  }
  if (degraded) {
    warnings.push('plugin metadata scan incomplete: 2 package directories could not be read')
    warnings.push('source scan truncated: file, byte or directory-entry limit reached')
    degradedReasons.push('有 2 个插件目录暂时无法读取，工具统计可能不完整。')
    degradedReasons.push('源码扫描触发上限已截断，工具归因与统计可能偏低')
  }
  if (scenario === 'healthy-warning') {
    warnings.push('已跳过 1 个软链接目录的附加说明扫描；常驻工具与用量统计完整。')
  }
  const pendingSleepIdle = viewPlugins.filter((plugin) => plugin.status === 'idle-heavy' && plugin.pendingRestart === true && plugin.configuredEnabled === false)

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalPlugins: viewPlugins.length,
      manageablePlugins: manageable.length,
      sleepingPlugins: manageable.filter((plugin) => !plugin.enabled).length,
      protectedPlugins: protectedViews.length,
      userProtectedPlugins: userProtectedViews.length,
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
      dataComplete: usageKnown && !degraded,
      degradedReasons,
      usageWindowLabel: scenario === 'truncated' ? '最近 100 次会话' : '近 30 天',
      usageTruncated: scenario === 'truncated',
      pendingRestartPlugins: viewPlugins.filter((plugin) => plugin.pendingRestart).length,
      pendingSleepIdlePlugins: pendingSleepIdle.length,
      pendingSleepIdleTokens: pendingSleepIdle.reduce((sum, plugin) => sum + plugin.alwaysLoadedTokens, 0),
      protectedAlwaysLoadedTools: protectedViews.reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0),
      protectedAlwaysLoadedTokens: protectedViews.reduce((sum, plugin) => sum + plugin.alwaysLoadedTokens, 0),
      unattributedAlwaysLoadedTools: alwaysUnattributed.length,
      unattributedAlwaysLoadedTokens: alwaysUnattributed.reduce((sum, tool) => sum + tool.estimatedTokens, 0),
      patchPath: 'C:\\Users\\demo\\.dsh\\cordis.patch.yml（演示路径，不会写入）',
      snapshotsDir: 'C:\\Users\\demo\\.dsh\\plugin-slim\\snapshots（演示路径）',
      maxSnapshots: MAX_SNAPSHOTS,
      patchWritable: scenario !== 'readonly',
      canDirectUpgrade: scenario === 'dsh-0.3-upgrade',
      selfVersion: PACKAGE.version,
      selfLatestVersion: scenario === 'dsh-0.3-upgrade' ? '0.3.1' : null,
      selfUpdateAvailable: scenario === 'dsh-0.3-upgrade',
      runtimeVersion: scenario === UPGRADE_SCENARIO ? '0.3.0-rc.1' : '0.3.0',
      compatIssueCount: compatCounts.bundleSkipped + compatCounts.rowDenied + compatCounts.loadFailed + compatCounts.rcRisk,
      compatCounts,
      releaseCacheCheckedAt,
      milestones: clone(MILESTONES),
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
    warnings,
  }
}

function buildQuickCheck() {
  const report = buildReport()
  const statusKeys = {
    'bundle-skipped': 'bundleSkipped',
    'row-denied': 'rowDenied',
    'load-failed': 'loadFailed',
    'rc-risk': 'rcRisk',
    exempted: 'exempted',
  }
  const counts = { bundleSkipped: 0, rowDenied: 0, loadFailed: 0, rcRisk: 0, exempted: 0 }
  const items = []
  report.plugins.forEach((plugin) => {
    if (plugin.userProtected === true) return
    const key = statusKeys[plugin.compat.status]
    if (!key) return
    counts[key] += 1
    if (key !== 'exempted') {
      items.push({
        entryId: plugin.entryId,
        name: plugin.name,
        version: plugin.version,
        compatStatus: plugin.compat.status,
        layer: plugin.compat.layer,
        reason: plugin.compat.reason,
      })
    }
  })
  const issueCount = counts.bundleSkipped + counts.rowDenied + counts.loadFailed + counts.rcRisk
  const currentFailures = counts.bundleSkipped + counts.rowDenied + counts.loadFailed
  const severity = currentFailures > 0 ? 'error' : counts.rcRisk > 0 ? 'warn' : 'ok'
  let headline = '当前 DSH ' + report.summary.runtimeVersion + ' 未发现插件兼容异常'
  if (currentFailures > 0) headline = '发现 ' + currentFailures + ' 个插件在当前 DSH ' + report.summary.runtimeVersion + ' 异常'
  if (counts.rcRisk > 0) headline += (currentFailures > 0 ? '，另有 ' : '发现 ') + counts.rcRisk + ' 个在 0.3 正式版存在失效风险'
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    runtimeVersion: report.summary.runtimeVersion,
    issueCount,
    severity,
    counts,
    headline,
    items,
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

function sendError(response, status, code, error, extra) {
  sendJson(response, status, Object.assign({ ok: false, code, error }, extra || {}))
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
  if (snapshots.length > MAX_SNAPSHOTS) snapshots.splice(0, snapshots.length - MAX_SNAPSHOTS)
  return snapshot
}

function settleDelayedHotReload() {
  if (scenario !== 'hmr-delayed' || !hmrApplyAt || Date.now() < hmrApplyAt) return
  plugins.forEach((plugin) => {
    if (!plugin.pendingRestart) return
    plugin.enabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled
    plugin.pendingRestart = false
  })
  hmrApplyAt = 0
}

function responseWithReport(value) {
  const waitingForHotReload = scenario === 'pending' || scenario === 'hmr-delayed'
  const effectiveNow = !waitingForHotReload
  return Object.assign({
    ok: true,
    effectiveNow,
    hotReloadHint: effectiveNow ? HOT_RELOAD_HINT_NOW : HOT_RELOAD_HINT_PENDING,
    report: buildReport(),
  }, value)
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

  if (route === 'check-releases') {
    if (typeof body.packages !== 'undefined' && (!Array.isArray(body.packages) || body.packages.some((name) => typeof name !== 'string' || !name.trim()))) {
      sendError(response, 400, 'INVALID_INPUT', 'packages 必须是非空包名字符串组成的数组。')
      return
    }
    const requested = Array.isArray(body.packages) ? new Set(body.packages.map((name) => name.trim())) : null
    const selected = plugins.filter((plugin) => requested ? requested.has(plugin.name) || requested.has(plugin.entryId) : !plugin.protected)
    await new Promise((resolve) => setTimeout(resolve, 300))
    let resolvedCount = 0
    let cachedCount = 0
    selected.forEach((plugin) => {
      if (plugin.releaseDateSource === 'npm' && plugin.publishedAt) {
        cachedCount += 1
        return
      }
      const publishedAt = RELEASE_DATES[plugin.entryId]
      if (!publishedAt) return
      plugin.publishedAt = publishedAt
      plugin.releaseDateSource = 'npm'
      plugin.eraTags = eraTagsFor(plugin)
      resolvedCount += 1
    })
    releaseCacheCheckedAt = new Date().toISOString()
    sendJson(response, 200, {
      ok: true,
      checkedAt: releaseCacheCheckedAt,
      resolvedCount,
      cachedCount,
      failedCount: 0,
      warnings: [],
      report: buildReport(),
    })
    return
  }

  if (route === 'user-protect') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendError(response, 400, 'INVALID_INPUT', '请求体必须是 JSON 对象。')
      return
    }
    const rawIds = Array.isArray(body.entryIds) ? body.entryIds : null
    const ids = (rawIds || []).map((id) => (typeof id === 'string' ? id.trim() : '')).filter((id) => id !== '')
    const mode = typeof body.mode === 'string' ? body.mode : 'update'
    if (!rawIds || (mode !== 'replace' && ids.length === 0) || ids.length !== rawIds.length) {
      sendError(response, 400, 'INVALID_INPUT', 'entryIds 必须是非空字符串组成的数组。')
      return
    }
    if (mode !== 'update' && mode !== 'replace') {
      sendError(response, 400, 'INVALID_INPUT', 'mode 只能是 update 或 replace。')
      return
    }
    if (mode === 'update' && typeof body.protected !== 'boolean') {
      sendError(response, 400, 'INVALID_INPUT', 'update 模式必须显式给出 protected 布尔值。')
      return
    }
    const unknown = ids.filter((id) => !plugins.some((plugin) => plugin.entryId === id))
    if (unknown.length > 0) {
      sendError(response, 404, 'ENTRY_NOT_FOUND', '没有找到这些插件：' + unknown.join('、'))
      return
    }
    const guarded = ids.filter((id) => {
      const plugin = plugins.find((item) => item.entryId === id)
      return plugin && plugin.protected === true
    })
    if (guarded.length > 0) {
      sendError(response, 403, 'PROTECTED_ENTRY', 'DSH 核心组件已在系统级锁定，不能加入用户保护名单：' + guarded.join('、'))
      return
    }
    let changed = false
    if (mode === 'replace') {
      Array.from(userProtectedIds).forEach((id) => {
        if (ids.indexOf(id) === -1) {
          userProtectedIds.delete(id)
          changed = true
        }
      })
      ids.forEach((id) => {
        if (!userProtectedIds.has(id)) {
          userProtectedIds.add(id)
          changed = true
        }
      })
    } else {
      ids.forEach((id) => {
        if (body.protected === true) {
          if (!userProtectedIds.has(id)) {
            userProtectedIds.add(id)
            changed = true
          }
        } else if (userProtectedIds.has(id)) {
          userProtectedIds.delete(id)
          changed = true
        }
      })
    }
    const protectedFlag = mode === 'replace' ? true : body.protected === true
    sendJson(response, 200, {
      ok: true,
      mode,
      protected: protectedFlag,
      entryIds: ids,
      userProtectedIds: Array.from(userProtectedIds).sort(),
      changed,
      message: mode === 'replace'
        ? '已保存保护名单（' + ids.length + ' 个插件）'
        : (protectedFlag ? '已保护 ' + ids.length + ' 个插件，后续体检与快检将自动跳过' : '已取消保护 ' + ids.length + ' 个插件'),
      report: buildReport(),
    })
    return
  }

  if (scenario === 'readonly' && route !== 'undo' && route !== 'deep-scan') {
    sendError(response, 503, 'PATCH_UNAVAILABLE', '演示配置文件为只读，本次未修改任何配置。', { detail: 'EACCES: read-only demo patch' })
    return
  }

  const patchConflictRoute = route === 'toggle' || route === 'sleep-idle' || (route === 'undo' && body.mode === 'revert-changes')
  if (scenario === 'write-conflict' && writeConflictArmed && patchConflictRoute) {
    writeConflictObserved = true
    sendError(response, 409, 'PATCH_CONFLICT', '配置文件在写入前已被外部修改（例如新装了插件、dshmarket 开关或手动编辑），为防止覆盖新改动，本次未写入任何配置。请先点击「重新体检」刷新状态后再试。', {
      detail: 'patchPath: C:\\Users\\demo\\.dsh\\cordis.patch.yml; expectedExisted: true; currentExisted: true; expectedHash: demo-before; currentHash: demo-external-change',
      snapshotId: route === 'undo' && typeof body.snapshotId === 'string' ? body.snapshotId : null,
      canRevertChanges: route === 'undo',
    })
    return
  }

  if (route === 'upgrade') {
    if (typeof body.entryId !== 'string' || body.entryId.trim() === '') {
      sendError(response, 400, 'INVALID_INPUT', '请指定要升级的插件 entryId。')
      return
    }
    if (scenario !== 'dsh-0.3-upgrade') {
      sendError(response, 501, 'UPGRADE_UNSUPPORTED', '当前 DSH 版本未提供内置在线升级接口，请使用终端命令升级（升级到 DSH 0.3 后支持面板内一键升级）。')
      return
    }
    const targetId = body.entryId.trim()
    const rawEntry = plugins.find((item) => item.entryId === targetId)
    if (rawEntry && rawEntry.protected === true) {
      sendError(response, 403, 'PROTECTED_ENTRY', '受保护插件禁止升级操作。')
      return
    }
    const plugin = findManageable(targetId)
    if (!plugin) {
      sendError(response, 404, 'ENTRY_NOT_FOUND', '没有找到这个插件。')
      return
    }
    if (plugin.compat && plugin.compat.installationBundle === true) {
      sendError(response, 409, 'NOT_UPDATABLE', '该插件由 DSH 安装包内置，无法单独升级，建议直接休眠/停用。')
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 450))
    const fromVersion = plugin.version || '0.0.0'
    const parts = fromVersion.split('.').map((n) => Number(n) || 0)
    const toVersion = parts[0] + '.' + (parts[1] + 1) + '.0'
    plugin.version = toVersion
    plugin.compat = makeCompat('ok', { layer: 'bundle', requirementLabel: '>=0.3.0-rc.1 <0.4.0' })
    plugin.eraTags = eraTagsFor(plugin)
    sendJson(response, 200, {
      ok: true,
      entryId: plugin.entryId,
      name: plugin.name,
      from: fromVersion,
      to: toVersion,
      application: 'applied',
      changed: true,
      hint: '已由 DSH 官方插件管理器完成升级并热应用（预览演示）。',
      warnings: [],
      report: buildReport(),
    })
    return
  }

  if (route === 'deep-scan') {
    if (typeof body.entryId !== 'string' || body.entryId.trim() === '') {
      sendError(response, 400, 'INVALID_INPUT', 'entryId 必须是非空字符串。')
      return
    }
    const plugin = findManageable(body.entryId.trim())
    if (!plugin) {
      sendError(response, 404, 'ENTRY_NOT_FOUND', '没有找到这个插件。')
      return
    }
    if (deepScanning.size > 0) {
      sendError(response, 409, 'DEEP_SCAN_BUSY', '已有插件正在进行深度扫描，请等待当前操作结束。')
      return
    }
    deepScanning.add(plugin.entryId)
    try {
      await new Promise((resolve) => setTimeout(resolve, 450))
      plugin.scanMode = 'deep'
      plugin.scanReadFailed = false
      if (plugin.deepScanOutcome === 'incomplete') {
        plugin.scanIncomplete = true
        plugin.scanTruncated = true
        plugin.scanReason = '已扫描至 2000 个文件 / 16 MB 上限，仍有超大内置资源未覆盖。'
      } else {
        plugin.scanIncomplete = false
        plugin.scanTruncated = false
        plugin.scanReason = null
      }
      const report = buildReport()
      const scanned = report.plugins.find((item) => item.entryId === plugin.entryId)
      sendJson(response, 200, {
        ok: true,
        entryId: scanned.entryId,
        name: scanned.name,
        scanMode: 'deep',
        scanComplete: scanned.scanIncomplete !== true,
        scanTruncated: scanned.scanTruncated === true,
        scanReadFailed: scanned.scanReadFailed === true,
        scanReason: scanned.scanReason || null,
        status: scanned.status,
        report,
      })
    } finally {
      deepScanning.delete(plugin.entryId)
    }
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
    const configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled
    if (configuredEnabled === !body.disabled) {
      sendJson(response, 200, responseWithReport({
        snapshotId: null,
        applied: { entryId: plugin.entryId, name: plugin.name, disabled: body.disabled },
        changed: false,
      }))
      return
    }
    const cancelledPending = plugin.pendingRestart === true && body.disabled === (plugin.enabled !== true)
    const snapshotSummary = cancelledPending ? (body.disabled ? '取消待唤醒 ' : '取消待休眠 ') + plugin.name : (body.disabled ? '休眠 ' : '唤醒 ') + plugin.name
    const snapshot = createSnapshot([{ entryId: plugin.entryId, enabled: configuredEnabled }], snapshotSummary)
    plugin.lastKnownFootprint = {
      alwaysLoadedTools: plugin.tools.filter((tool) => !tool.deferred).length,
      deferredTools: plugin.tools.filter((tool) => tool.deferred).length,
      alwaysLoadedChars: plugin.tools.filter((tool) => !tool.deferred).reduce((sum, tool) => sum + tool.chars, 0),
      alwaysLoadedTokens: plugin.tools.filter((tool) => !tool.deferred).reduce((sum, tool) => sum + tool.estimatedTokens, 0),
    }
    const waitingForHotReload = scenario === 'pending' || scenario === 'hmr-delayed'
    plugin.configuredEnabled = !body.disabled
    if (!waitingForHotReload) plugin.enabled = plugin.configuredEnabled
    plugin.pendingRestart = waitingForHotReload && plugin.configuredEnabled !== plugin.enabled
    if (scenario === 'hmr-delayed') hmrApplyAt = plugins.some((item) => item.pendingRestart) ? Date.now() + 2500 : 0
    sendJson(response, 200, responseWithReport({
      snapshotId: snapshot.id,
      applied: { entryId: plugin.entryId, name: plugin.name, disabled: body.disabled, cancelledPending },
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
    const changing = selected.filter((plugin) => (typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled))
    if (changing.length === 0) {
      sendJson(response, 200, responseWithReport({ snapshotId: null, count: 0, applied: [], changed: false }))
      return
    }
    const snapshot = createSnapshot(changing.map((plugin) => ({ entryId: plugin.entryId, enabled: typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled })), '批量休眠 ' + changing.length + ' 个插件')
    const waitingForHotReload = scenario === 'pending' || scenario === 'hmr-delayed'
    changing.forEach((plugin) => {
      plugin.lastKnownFootprint = {
        alwaysLoadedTools: plugin.tools.filter((tool) => !tool.deferred).length,
        deferredTools: plugin.tools.filter((tool) => tool.deferred).length,
        alwaysLoadedChars: plugin.tools.filter((tool) => !tool.deferred).reduce((sum, tool) => sum + tool.chars, 0),
        alwaysLoadedTokens: plugin.tools.filter((tool) => !tool.deferred).reduce((sum, tool) => sum + tool.estimatedTokens, 0),
      }
      plugin.configuredEnabled = false
      if (!waitingForHotReload) plugin.enabled = false
      plugin.pendingRestart = waitingForHotReload && plugin.configuredEnabled !== plugin.enabled
    })
    if (scenario === 'hmr-delayed') hmrApplyAt = plugins.some((plugin) => plugin.pendingRestart) ? Date.now() + 2500 : 0
    sendJson(response, 200, responseWithReport({
      snapshotId: snapshot.id,
      count: changing.length,
      applied: changing.map((plugin) => ({ entryId: plugin.entryId, name: plugin.name, disabled: true })),
      changed: true,
    }))
    return
  }

  if (route === 'undo') {
    if (typeof body.snapshotId !== 'undefined' && (typeof body.snapshotId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(body.snapshotId))) {
      sendError(response, 400, 'INVALID_SNAPSHOT_ID', '快照编号格式不正确。')
      return
    }
    if (typeof body.mode !== 'undefined' && body.mode !== 'exact' && body.mode !== 'revert-changes') {
      sendError(response, 400, 'INVALID_INPUT', '撤销模式必须是 exact 或 revert-changes。')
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
    if (scenario === 'readonly' && !alreadyRestored) {
      sendError(response, 503, 'PATCH_UNAVAILABLE', '演示配置文件为只读，本次未撤销任何配置。', { detail: 'EACCES: read-only demo patch' })
      return
    }
    if (scenario === 'conflict' && body.mode !== 'revert-changes') {
      sendError(response, 409, 'UNDO_CONFLICT', '配置文件曾被外部修改，不能直接整文件撤销。', {
        detail: 'Demo: current patch content differs from snapshot afterContent.',
        snapshotId: snapshot.id,
        canRevertChanges: true,
      })
      return
    }
    if (!alreadyRestored) {
      const waitingForHotReload = scenario === 'pending' || scenario === 'hmr-delayed'
      snapshot.changes.forEach((change) => {
        const plugin = findManageable(change.entryId)
        if (plugin) {
          plugin.configuredEnabled = change.enabled
          if (!waitingForHotReload) plugin.enabled = change.enabled
          plugin.pendingRestart = waitingForHotReload && plugin.configuredEnabled !== plugin.enabled
        }
      })
      if (scenario === 'hmr-delayed') hmrApplyAt = plugins.some((plugin) => plugin.pendingRestart) ? Date.now() + 2500 : 0
      snapshot.restored = true
    }
    sendJson(response, 200, responseWithReport({
      restored: true,
      alreadyRestored,
      changed: alreadyRestored !== true,
      entries: snapshot.changes.map((change) => ({ entryId: change.entryId, disabled: !change.enabled })),
      snapshotId: snapshot.id,
      message: alreadyRestored ? '这个快照此前已恢复，无需重复操作' : body.mode === 'revert-changes' ? '已仅还原本次插件开关，外部修改保持不变' : '已撤销「' + snapshot.summary + '」',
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
    if (pathname === '/api/plugin-slim/quick-check' && (request.method === 'GET' || request.method === 'HEAD')) {
      settleDelayedHotReload()
      sendJson(response, 200, buildQuickCheck())
      return
    }
    if (pathname === '/api/plugin-slim/report' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (url.searchParams.get('reset') === '1') resetDemo()
      const requestedScenario = url.searchParams.get('scenario')
      if (SCENARIOS.includes(requestedScenario)) {
        if (scenario !== requestedScenario) resetDemo(requestedScenario)
      } else if (scenario === 'write-conflict' && writeConflictObserved) {
        writeConflictArmed = false
        writeConflictObserved = false
      }
      settleDelayedHotReload()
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
    // A preview opened under /docs/ would resolve the client's relative
    // api/plugin-slim/* calls against /docs/api/...; send it to the root so the
    // page always reaches the live Mock API (the original query is preserved).
    if (pathname === '/docs/ui-preview.html') {
      response.writeHead(302, Object.assign(commonHeaders('text/html; charset=utf-8'), { Location: '/' + url.search }))
      response.end()
      return
    }
    if (pathname === '/' || pathname === '/index.html') {
      serveFile(response, path.join(ROOT, 'docs', 'ui-preview.html'), 'text/html; charset=utf-8', request.method)
      return
    }
    if (pathname === '/client.js' || pathname === '/docs/client.js') {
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
