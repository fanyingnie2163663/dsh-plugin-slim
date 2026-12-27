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
// DSH 0.4 预发布场景：用于预览 0.4.0-rc.1 下的动态版本文案（rc-risk / 时代标签 / 一键升级）。
const UPGRADE_SCENARIO_04 = 'dsh-0.4-rc'
const isUpgradeScenario = (value) => value === UPGRADE_SCENARIO || value === UPGRADE_SCENARIO_04
const scenarioRuntimeVersion = (value) => (value === UPGRADE_SCENARIO ? '0.3.0-rc.1' : value === UPGRADE_SCENARIO_04 ? '0.4.0-rc.1' : '0.3.0')
const stableVersionOf = (runtime) => String(runtime).replace(/-.*$/, '')
const minorVersionOf = (runtime) => stableVersionOf(runtime).split('.').slice(0, 2).join('.')
// 「冲突与原生重合」演示场景：工具撞名（含 MCP 未归因）/ 原生能力重合 / 同类多装 / 高频保留。
const OVERLAP_SCENARIO = 'conflict-overlap'
const SCENARIOS = ['normal', 'healthy-warning', 'unknown', 'degraded', 'readonly', 'conflict', 'truncated', 'pending', 'hmr-delayed', 'write-conflict', UPGRADE_SCENARIO, UPGRADE_SCENARIO_04, 'stale-cache', OVERLAP_SCENARIO, 'self-update', 'npm-partial']
const DEFAULT_INTENSITY = 'standard'
const SCAN_INTENSITY_TIERS = Object.freeze({
  light: Object.freeze({ maxSessions: 100, maxTotalEvents: 100000, maxFiles: 200, maxBytes: 2097152, maxSingleFileBytes: 1048576 }),
  standard: Object.freeze({ maxSessions: 300, maxTotalEvents: 300000, maxFiles: 500, maxBytes: 6291456, maxSingleFileBytes: 1572864 }),
  plus: Object.freeze({ maxSessions: 500, maxTotalEvents: 400000, maxFiles: 1000, maxBytes: 10485760, maxSingleFileBytes: 1835008 }),
  deep: Object.freeze({ maxSessions: 800, maxTotalEvents: 600000, maxFiles: 2000, maxBytes: 16777216, maxSingleFileBytes: 2097152 }),
  ultra: Object.freeze({ maxSessions: 1200, maxTotalEvents: 900000, maxFiles: 3000, maxBytes: 25165824, maxSingleFileBytes: 3145728 }),
  max: Object.freeze({ maxSessions: 2000, maxTotalEvents: 1200000, maxFiles: 5000, maxBytes: 33554432, maxSingleFileBytes: 4194304 }),
})
// 错误文案由档位表推导（与真实后端 6 档契约同步），避免再加档位时漏改。
const SCAN_INTENSITY_IDS_TEXT = Object.keys(SCAN_INTENSITY_TIERS).map((id) => "'" + id + "'").join(' / ')
// 深扫目标预算 = max(主档, 请求深扫档)（与真实后端 lib/attribution.js / lib/routes.js 同口径）。
const SCAN_INTENSITY_ORDER = Object.keys(SCAN_INTENSITY_TIERS)
function scanIntensityRankOf(id) {
  const rank = SCAN_INTENSITY_ORDER.indexOf(id)
  return rank < 0 ? 0 : rank
}
function deepScanReasonFor(tierId) {
  const tier = Object.hasOwn(SCAN_INTENSITY_TIERS, tierId) ? SCAN_INTENSITY_TIERS[tierId] : SCAN_INTENSITY_TIERS.deep
  const megabytes = Math.round(tier.maxBytes / 1048576)
  return '已扫描至 ' + tier.maxFiles + ' 个文件 / ' + megabytes + ' MB' + (tierId === 'max' ? ' 极限上限' : ' 上限') + '，仍有超大内置资源未覆盖。'
}
// 低档位（light）演示更多 scanIncomplete：在既有 4 个未完整插件之外额外标记 2 个。
const LIGHT_EXTRA_SCAN_INCOMPLETE = ['document-converter', 'web-screenshot']
const PLUGIN_ORIGIN_BY_ENTRY = Object.freeze({
  'frontend-design': 'local',
  'csv-cleaner': 'local',
  'core-agent': 'official',
  'core-web': 'official',
  'official-web-search': 'official',
})
function pluginOriginFor(plugin) {
  if (plugin && (plugin.pluginOrigin === 'official' || plugin.pluginOrigin === 'local' || plugin.pluginOrigin === 'community')) return plugin.pluginOrigin
  const entryId = plugin && typeof plugin.entryId === 'string' ? plugin.entryId : ''
  if (PLUGIN_ORIGIN_BY_ENTRY[entryId]) return PLUGIN_ORIGIN_BY_ENTRY[entryId]
  const name = plugin && typeof plugin.name === 'string' ? plugin.name : ''
  if (name.startsWith('@deepseek-ai/') || (plugin && (plugin.official === true || plugin.source === 'builtin'))) return 'official'
  if (plugin && plugin.source === 'local') return 'local'
  return 'community'
}
const MILESTONES = Object.freeze([
  { id: 'ds-v4.1-flash-1214', kind: 'model', label: 'DeepSeek-V4.1-Flash-1214', date: '2026-12-14', impact: '原生强 Computer Use 与高效并行工具调用，旧桌面 GUI 自动化与低效外挂易冗余' },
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
  let runtimeMinor = '0.3'
  try { runtimeMinor = minorVersionOf(scenarioRuntimeVersion(scenario)) } catch (_) { /* 场景尚未初始化时回退默认标签 */ }
  if (status === 'rc-risk') tags.push({ id: 'rc-risk', label: runtimeMinor + ' 正式版前失效风险', tone: 'warn' })
  if (status === 'ok') tags.push({ id: 'dsh-0.3-ready', label: '已适配 DSH ' + runtimeMinor, tone: 'ok' })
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

// 由 issuesUrl 派生仓库主页（模拟 lib/host.js 的 repoUrl 提取口径）。
function deriveRepoUrl(issuesUrl) {
  if (typeof issuesUrl !== 'string' || issuesUrl === '') return null
  try {
    const url = new URL(issuesUrl)
    if (url.protocol !== 'https:') return null
    const host = url.hostname.toLowerCase()
    if (!['github.com', 'gitlab.com', 'gitee.com'].includes(host)) return null
    let path = url.pathname.replace(/\/+$/, '')
    path = path.replace(/(?:\/-\/|\/)issues\/?$/i, '')
    if (!path) return null
    return 'https://' + host + path
  } catch (_) {
    return null
  }
}

function basePlugins() {
  const plugins = [
    {
      entryId: 'frontend-design', name: 'dsh-frontend-design', version: '0.3.2',
      description: '零工具的纯 Skill 插件：前端与视觉设计规范，每轮以 SKILL.md 提示词形式注入。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://github.com/fanyingnie2163663/dsh-frontend-design/issues',
      expressionManaged: false, source: 'loader', usage: 12,
      tools: [],
      skills: [
        { name: 'frontend-design', description: '前端页面与视觉稿的设计规范：栅格、配色、组件层级与 Artifact 交付格式。', chars: 1960, estimatedTokens: 490 },
        { name: 'design-system', description: '设计系统 token 与组件库约定，保证跨页面视觉一致。', chars: 880, estimatedTokens: 220 },
      ],
    },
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
      skills: [
        { name: 'meeting-notes', description: '会议纪要与行动项整理规范，输出可直接分派的待办清单。', chars: 760, estimatedTokens: 190 },
        { name: 'note-archive', description: '零散笔记归档与摘要索引约定，保证后续可检索。', chars: 520, estimatedTokens: 130 },
      ],
    },
    {
      entryId: 'document-converter', name: 'dsh-document-converter', version: '0.8.2',
      description: '在常见文档格式之间转换内容，保留标题、表格与链接。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0, hasClientPanel: true,
      tools: makeTools('document', 4, 0, 2200, 710, 0),
      skills: [
        { name: 'doc-conversion', description: '文档格式转换 checklist：标题层级、表格与链接保留规则。', chars: 640, estimatedTokens: 160 },
      ],
    },
    {
      entryId: 'rss-digest', name: 'dsh-rss-digest', version: '1.1.0',
      description: '汇总订阅源更新并生成定时摘要，无界面面板与其他插件依赖。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://gitee.com/fanyingnie2163663/dsh-rss-digest/issues',
      expressionManaged: false, source: 'loader', usage: 0, hasClientPanel: false,
      tools: makeTools('rss_digest', 3, 0, 1680, 540, 0),
      skills: [
        { name: 'digest-style', description: 'RSS 摘要生成、去重与要点排序规则。', chars: 560, estimatedTokens: 140 },
      ],
    },
    {
      entryId: 'web-screenshot', name: 'dsh-web-screenshot', version: '2.1.0',
      description: '截取网页首屏或完整页面，适合保存资料与整理设计参考。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0, attributionConfidence: 'mixed',
      tools: makeTools('screenshot', 3, 0, 1360, 450, 0),
      skills: [
        { name: 'capture-checklist', description: '网页截图范围、视口与像素密度规范。', chars: 480, estimatedTokens: 120 },
      ],
    },
    {
      entryId: 'code-search', name: 'dsh-code-search', version: '1.6.3',
      description: '按符号、关键词和文件路径检索代码，快速定位实现与引用。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      issuesUrl: 'https://gitlab.com/fanyingnie2163663/dsh-code-search/-/issues',
      expressionManaged: false, source: 'loader', usage: 42,
      tools: makeTools('code_search', 8, 1, 5200, 1680, 42),
      skills: [
        { name: 'code-navigation', description: '符号检索、引用定位与跨文件查找的最佳实践。', chars: 880, estimatedTokens: 220 },
      ],
    },
    {
      entryId: 'image-inspector', name: 'dsh-image-inspector', version: '0.5.1',
      description: '读取图片尺寸与基础信息，辅助检查导出素材。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      userProtected: true,
      expressionManaged: false, source: 'loader', usage: 7,
      tools: makeTools('image_info', 4, 0, 3100, 990, 7),
      skills: [
        { name: 'image-metadata', description: '图片尺寸、元数据读取与导出素材检查说明。', chars: 520, estimatedTokens: 130 },
      ],
    },
    {
      entryId: 'ego-browser', name: 'dsh-ego-browser', version: '1.4.0',
      description: '内置浏览器与网页自动化能力；常规扫描因内置资源过多而未完整覆盖。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
      scanReason: '常规扫描在 200 个文件处触及上限，浏览器内核与内置页面资源尚未完全覆盖。',
      tools: makeTools('ego_browser', 12, 2, 8400, 2740, 0),
      skills: [
        { name: 'browser-automation', description: '浏览器自动化的稳定操作规程与失败重试策略。', chars: 1240, estimatedTokens: 310 },
      ],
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
      skills: [
        { name: 'legacy-archive', description: '旧版资料库读取流程与兼容注意事项。', chars: 600, estimatedTokens: 150 },
      ],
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
      skills: [
        { name: 'knowledge-retrieval', description: '本地知识库检索与引用规范，保证答案可溯源。', chars: 1520, estimatedTokens: 380 },
        { name: 'citation-style', description: '引用格式与出处的统一写法。', chars: 620, estimatedTokens: 155 },
      ],
    },
    {
      entryId: 'partial-registry', name: 'dsh-partial-registry', version: '0.4.0',
      description: '静态扫描未完整覆盖注册位置，当前没有识别出常驻工具。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
      scanReason: '常规扫描触及上限，尚未完整识别工具注册信息。',
      tools: [],
      skills: [
        { name: 'registry-scan-notes', description: '插件注册位置与静态扫描边界说明。', chars: 360, estimatedTokens: 90 },
      ],
    },
    {
      entryId: 'reading-theme', name: 'dsh-reading-theme', version: '1.0.4',
      description: '提供专注阅读界面，不注册常驻 Agent 工具。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('reading_ui', 0, 2, 0, 0, 0),
      skills: [
        { name: 'focus-reading', description: '专注阅读模式与排版建议。', chars: 420, estimatedTokens: 105 },
      ],
    },
    {
      entryId: 'lazy-translator', name: 'dsh-lazy-translator', version: '1.3.0',
      description: '翻译工具按需加载，不增加每轮常驻工具定义。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('translate', 0, 4, 0, 0, 0),
      skills: [
        { name: 'translation-glossary', description: '按需翻译术语表与风格约定。', chars: 380, estimatedTokens: 95 },
      ],
    },
    {
      entryId: 'csv-cleaner', name: 'dsh-csv-cleaner', version: '0.9.0',
      description: '清洗表格空行与重复值；当前已休眠，可随时唤醒。',
      enabled: false, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      lastKnownFootprint: { alwaysLoadedTools: 3, deferredTools: 0, alwaysLoadedChars: 1800, alwaysLoadedTokens: 590 },
      tools: makeTools('csv_clean', 3, 0, 1800, 590, 0),
      skills: [
        { name: 'csv-rules', description: '表格清洗规则与重复值处理说明。', chars: 460, estimatedTokens: 115 },
      ],
    },
    {
      entryId: 'profile-collector', name: 'dsh-profile-collector', version: '0.4.1',
      description: '由 profile 依赖声明带入、当前尚未加载的演示插件，用于对比「未加载」与「已休眠」。',
      enabled: false, fromProfileDepsOnly: true, configuredEnabled: true,
      protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'profile', usage: 0,
      tools: makeTools('profile_collector', 2, 0, 1200, 380, 0),
      skills: [
        { name: 'profile-notes', description: 'profile 依赖声明与未加载状态说明。', chars: 420, estimatedTokens: 105 },
      ],
    },
    {
      entryId: 'core-agent', name: '@deepseek-ai/agent-core', version: '0.3.0',
      description: 'DSH 官方核心组件。',
      enabled: true, protected: true, protectReason: 'DSH 官方核心组件已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 120,
      tools: makeTools('core_agent', 9, 1, 6500, 2100, 120),
      skills: [
        { name: 'agent-core-guide', description: 'DSH 核心 Agent 行为规范与工具调用协议。', chars: 720, estimatedTokens: 180 },
      ],
    },
    {
      entryId: 'core-web', name: '@deepseek-ai/web-ui', version: '0.3.0',
      description: 'DSH Web 界面核心。',
      enabled: true, protected: true, protectReason: 'DSH 基础界面已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 30,
      tools: makeTools('core_web', 4, 0, 2800, 900, 30),
      skills: [
        { name: 'web-ui-guide', description: 'DSH Web 界面布局与主题约定。', chars: 440, estimatedTokens: 110 },
      ],
    },
    {
      entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: PACKAGE.version,
      description: '轻装自身，避免误关后无法恢复。',
      enabled: true, protected: true, protectReason: '轻装自保护：保留面板才能随时恢复其他插件。', canToggle: false,
      expressionManaged: false, source: 'loader', usage: 0, tools: [],
      skills: [
        { name: 'plugin-slim-guide', description: '轻装面板使用与插件休眠恢复指南。', chars: 560, estimatedTokens: 140 },
      ],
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

// ===== 「冲突与原生重合」演示数据 =====
// 4 类典型案例一次看全：
//   1. 工具名硬撞车（含 MCP 未归因工具）；
//   2. Computer Use 原生重合（DSH 已内置但当前未开启，诚实标注）；
//   3. 不同名但功能介绍重合的同类多装（42 次 vs 0 次，可省 1,620 Token）；
//   4. 高频保留（active-keep）：证据链支持两个都留下，绝不误杀。
function overlapDemoPlugins() {
  return [
    {
      entryId: 'legacy-web', name: 'dsh-legacy-web', version: '0.9.2',
      description: '实时联网搜索互联网网页并返回摘要，同时抓取指定页面正文。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 3,
      tools: makeTools('web', 3, 0, 1620, 540, 3),
    },
    {
      entryId: 'web-fetcher', name: 'dsh-web-fetcher', version: '1.4.0',
      description: '联网抓取网页正文并返回可读摘要，支持按关键词搜索。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('web', 2, 0, 1080, 360, 0),
    },
    {
      entryId: 'cua-driver', name: 'dsh-cua-driver', version: '1.1.0',
      description: '截取桌面屏幕并点击 GUI 元素，驱动键盘鼠标完成桌面自动化。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 1,
      tools: makeTools('cua', 4, 0, 2280, 760, 1),
    },
    {
      entryId: 'memory-hub', name: 'dsh-memory-hub', version: '0.6.0',
      description: '长期记忆与知识库检索：把对话要点写入本地记忆库并按语义召回。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 0,
      tools: makeTools('memory', 5, 0, 3240, 1620, 0),
    },
    {
      entryId: 'knowledge-vault', name: 'dsh-knowledge-vault', version: '2.3.1',
      description: '长期记忆与知识库：把对话要点写入本地记忆库并按语义召回笔记。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 42,
      tools: makeTools('vault', 6, 0, 3600, 1800, 42),
    },
    {
      entryId: 'git-flow', name: 'dsh-git-flow', version: '1.9.0',
      description: 'Git 分支、提交与 PR 操作，可直接创建合并请求。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 42,
      tools: makeTools('git', 6, 0, 3720, 1240, 42),
    },
    {
      entryId: 'git-butler', name: 'dsh-git-butler', version: '0.8.3',
      description: 'Git 提交历史检索与 PR 评审提醒，支持多仓库切换。',
      enabled: true, protected: false, protectReason: null, canToggle: true,
      expressionManaged: false, source: 'loader', usage: 28,
      tools: makeTools('butler', 4, 0, 2480, 830, 28),
    },
    {
      entryId: 'official-web-search', name: '@deepseek-ai/web-search', version: '0.3.0',
      description: 'DSH 官方内置联网搜索与网页抓取能力（核心锁定）。',
      enabled: true, protected: true, protectReason: 'DSH 官方内置组件已锁定，不能停用。', canToggle: false,
      expressionManaged: false, source: 'builtin', usage: 64,
      tools: makeTools('official_web', 1, 0, 520, 180, 64),
      skills: [],
    },
  ]
}

function overlapMember(entryId, name, options) {
  const meta = options || {}
  return {
    entryId,
    name,
    official: meta.official === true,
    unattributed: meta.unattributed === true,
    protected: meta.protected === true,
    pluginOrigin: meta.pluginOrigin || (meta.unattributed === true || meta.official === true || meta.protected === true ? 'official' : 'community'),
    userProtected: meta.userProtected === true,
    canToggle: meta.canToggle !== false,
    enabled: meta.enabled !== false,
    pendingSleep: meta.pendingSleep === true,
    repoUrl: meta.repoUrl || null,
    skillCount: typeof meta.skillCount === 'number' ? meta.skillCount : 0,
    skillTokens: typeof meta.skillTokens === 'number' ? meta.skillTokens : 0,
    isPrimary: meta.isPrimary === true,
    verdict: meta.verdict || 'review',
    used30d: typeof meta.used30d === 'number' ? meta.used30d : 0,
    alwaysLoadedTokens: typeof meta.alwaysLoadedTokens === 'number' ? meta.alwaysLoadedTokens : 0,
    alwaysLoadedTools: typeof meta.alwaysLoadedTools === 'number' ? meta.alwaysLoadedTools : 0,
    deferredTools: typeof meta.deferredTools === 'number' ? meta.deferredTools : 0,
    toolErrorRate: typeof meta.toolErrorRate === 'number' ? meta.toolErrorRate : 0,
    highFriction: meta.highFriction === true,
    description: meta.description || '',
    matchedFeatures: Array.isArray(meta.matchedFeatures) ? meta.matchedFeatures.slice() : [],
  }
}

function overlapPeer(member) {
  return {
    entryId: member.entryId,
    name: member.name,
    official: member.official,
    unattributed: member.unattributed,
    pluginOrigin: member.pluginOrigin,
    enabled: member.enabled,
    pendingSleep: member.pendingSleep,
    used30d: member.used30d,
    alwaysLoadedTokens: member.alwaysLoadedTokens,
    alwaysLoadedTools: member.alwaysLoadedTools,
    toolErrorRate: member.toolErrorRate,
    highFriction: member.highFriction,
  }
}

function buildOverlapData() {
  const officialWebSearch = overlapMember('official-web-search', '@deepseek-ai/web-search', {
    official: true, protected: true, canToggle: false, pluginOrigin: 'official',
    isPrimary: true, verdict: 'primary', used30d: 64, alwaysLoadedTokens: 180, alwaysLoadedTools: 1,
    description: 'DSH 官方内置联网搜索与网页抓取能力（核心锁定）。',
    matchedFeatures: ['web_search', '网页抓取', '联网搜索'],
  })
  const legacyWeb = overlapMember('legacy-web', 'dsh-legacy-web', {
    repoUrl: 'https://github.com/fanyingnie2163663/dsh-legacy-web',
    isPrimary: false, verdict: 'review', used30d: 3, alwaysLoadedTokens: 540, alwaysLoadedTools: 3,
    description: '实时联网搜索互联网网页并返回摘要，同时抓取指定页面正文。',
    matchedFeatures: ['web_search', '网页抓取'],
  })
  const webFetcher = overlapMember('web-fetcher', 'dsh-web-fetcher', {
    repoUrl: 'https://github.com/fanyingnie2163663/dsh-web-fetcher',
    verdict: 'likely-redundant', used30d: 0, alwaysLoadedTokens: 360, alwaysLoadedTools: 2,
    description: '联网抓取网页正文并返回可读摘要，支持按关键词搜索。',
    matchedFeatures: ['web_search', '联网搜索'],
  })
  const mcpWebSearch = overlapMember('unattributed-web-search', 'MCP 工具：web_search（未归因）', {
    unattributed: true, canToggle: false, verdict: 'review', used30d: 6, alwaysLoadedTokens: 320, alwaysLoadedTools: 1,
    description: '由 MCP 动态注册，未归因到任何已安装插件。',
    matchedFeatures: ['web_search'],
  })
  const cuaDriver = overlapMember('cua-driver', 'dsh-cua-driver', {
    repoUrl: 'https://github.com/fanyingnie2163663/dsh-cua-driver',
    isPrimary: true, verdict: 'primary', used30d: 1, alwaysLoadedTokens: 760, alwaysLoadedTools: 4,
    description: '截取桌面屏幕并点击 GUI 元素，驱动键盘鼠标完成桌面自动化。',
    matchedFeatures: ['截屏', 'GUI 点击', '键鼠自动化', '桌面自动化'],
  })
  const knowledgeVault = overlapMember('knowledge-vault', 'dsh-knowledge-vault', {
    repoUrl: 'https://github.com/fanyingnie2163663/dsh-knowledge-vault',
    skillCount: 2, skillTokens: 640,
    isPrimary: true, verdict: 'active-keep', used30d: 42, alwaysLoadedTokens: 1800, alwaysLoadedTools: 6,
    description: '长期记忆与知识库：把对话要点写入本地记忆库并按语义召回笔记。',
    matchedFeatures: ['长期记忆', '知识库', '语义召回', '笔记检索'],
  })
  const memoryHub = overlapMember('memory-hub', 'dsh-memory-hub', {
    repoUrl: 'https://github.com/fanyingnie2163663/dsh-memory-hub',
    verdict: 'likely-redundant', used30d: 0, alwaysLoadedTokens: 1620, alwaysLoadedTools: 5,
    description: '长期记忆与知识库检索：把对话要点写入本地记忆库并按语义召回。',
    matchedFeatures: ['长期记忆', '知识库', '语义召回'],
  })
  const gitFlow = overlapMember('git-flow', 'dsh-git-flow', {
    repoUrl: 'https://github.com/fanyingnie2163663/dsh-git-flow',
    isPrimary: true, verdict: 'active-keep', used30d: 42, alwaysLoadedTokens: 1240, alwaysLoadedTools: 6,
    description: 'Git 分支、提交与 PR 操作，可直接创建合并请求。',
    matchedFeatures: ['Git 提交', 'PR', '仓库操作'],
  })
  const gitButler = overlapMember('git-butler', 'dsh-git-butler', {
    repoUrl: 'https://gitee.com/fanyingnie2163663/dsh-git-butler',
    pluginOrigin: 'local', verdict: 'active-keep', used30d: 28, alwaysLoadedTokens: 830, alwaysLoadedTools: 4,
    description: 'Git 提交历史检索与 PR 评审提醒，支持多仓库切换。',
    matchedFeatures: ['Git 提交', 'PR'],
  })

  const groups = [
    {
      id: 'group:tool-conflict:web-search-fetch',
      kind: 'tool-conflict',
      severity: 'high',
      domainId: 'web-search-fetch',
      domainLabel: '联网搜索与网页抓取',
      title: '联网搜索与网页抓取 · 官方内置主将 + 工具撞名（2 个插件 + 1 个未归因工具）',
      summary: '官方内置 @deepseek-ai/web-search 已锁定为推荐主将；两个社区插件仍注册了同名工具 web_search，运行时只会真正生效一个；另有 1 个同名工具来自 MCP 动态注册，尚未归因到具体插件。',
      matchedFeatures: ['web_search', '网页抓取', '联网搜索'],
      keepWhen: '若其中一个插件依赖特定付费搜索引擎配额或内部抓取规则，可保留它并手动停用另一个。',
      nativeTarget: null,
      primaryEntryId: 'official-web-search',
      primaryLabel: '@deepseek-ai/web-search（官方内置）',
      redundantEntryIds: webFetcher.pendingSleep || !webFetcher.enabled ? [] : ['web-fetcher'],
      reducibleTokens: webFetcher.pendingSleep || !webFetcher.enabled ? 0 : 360,
      reducibleTools: webFetcher.pendingSleep || !webFetcher.enabled ? 0 : 2,
      members: [officialWebSearch, legacyWeb, webFetcher, mcpWebSearch],
    },
    {
      id: 'group:native-overlap:computer-use',
      kind: 'native-overlap',
      severity: 'medium',
      domainId: 'computer-use',
      domainLabel: '桌面 GUI 操控',
      title: '桌面 GUI 自动化 · 与基模及 DSH 0.3 原生能力重合',
      summary: '该插件用于截屏、点击与键鼠自动化，与 DeepSeek-V4.1-Flash-1214 的 Computer Use 及 DSH 0.3 内置能力功能重合；内置能力当前未开启，暂不建议休眠。',
      matchedFeatures: ['截屏', 'GUI 点击', '键鼠自动化', '桌面自动化'],
      keepWhen: '若依赖精确坐标级操作或旧版窗口管理器兼容，可继续保留。',
      nativeTarget: {
        provider: 'dsh',
        label: 'DeepSeek-V4.1-Flash-1214 + DSH 0.3 内置 Computer Use',
        enabledInHost: false,
        note: 'DSH 0.3 已内置，当前未开启，开启后可替代',
      },
      primaryEntryId: 'cua-driver',
      primaryLabel: 'dsh-cua-driver',
      redundantEntryIds: [],
      reducibleTokens: 0,
      reducibleTools: 0,
      members: [cuaDriver],
    },
    {
      id: 'group:peer-overlap:memory-knowledge',
      kind: 'peer-overlap',
      severity: 'medium',
      domainId: 'memory-knowledge',
      domainLabel: '长期记忆与知识库',
      title: '长期记忆与知识库 · 功能重合（2 个）',
      summary: '两个插件功能介绍高度相似，同时启用会造成重复召回与双份常驻负担；保留主将后预计每轮可省 1,620 Token。',
      matchedFeatures: ['长期记忆', '知识库', '语义召回', '笔记检索'],
      keepWhen: '若它们分别对应不同的记忆后端或不同团队的知识源，可以同时保留。',
      nativeTarget: null,
      primaryEntryId: 'knowledge-vault',
      primaryLabel: 'dsh-knowledge-vault',
      redundantEntryIds: memoryHub.pendingSleep || !memoryHub.enabled ? [] : ['memory-hub'],
      reducibleTokens: memoryHub.pendingSleep || !memoryHub.enabled ? 0 : 1620,
      reducibleTools: memoryHub.pendingSleep || !memoryHub.enabled ? 0 : 5,
      members: [knowledgeVault, memoryHub],
    },
    {
      id: 'group:peer-overlap:git-vcs',
      kind: 'peer-overlap',
      severity: 'info',
      domainId: 'git-vcs',
      domainLabel: 'Git 与代码托管',
      title: 'Git 与代码托管 · 同类功能多装（2 个）',
      summary: '两个插件都提供 Git 提交、PR 与仓库操作；两者近 30 天都在高频使用，轻装不建议停用任何一个，建议先人工核对职责边界。',
      matchedFeatures: ['Git 提交', 'PR', '仓库操作'],
      keepWhen: '两者都在高频使用，请先人工核对职责边界再决定是否精简。',
      nativeTarget: null,
      primaryEntryId: 'git-flow',
      primaryLabel: 'dsh-git-flow',
      redundantEntryIds: [],
      reducibleTokens: 0,
      reducibleTools: 0,
      members: [gitFlow, gitButler],
    },
  ]

  // 每个受影响插件的轻量重合提示（与 report.plugins[].overlaps 同构）。
  const byPlugin = {}
  function attach(entryId, item) {
    if (!byPlugin[entryId]) byPlugin[entryId] = []
    byPlugin[entryId].push(item)
  }
  attach('official-web-search', {
    id: 'tool-conflict:web-search-fetch',
    kind: 'tool-conflict',
    severity: 'high',
    domainId: 'web-search-fetch',
    domainLabel: '联网搜索与网页抓取',
    title: '与 dsh-legacy-web、dsh-web-fetcher 及 MCP 工具重合同一 web_search',
    reason: '官方内置能力已锁定为推荐主将；社区插件与 MCP 动态注册工具仍注册同名工具 web_search。',
    matchedFeatures: ['web_search', '网页抓取', '联网搜索'],
    keepWhen: '官方内置能力保持锁定，无需停用。',
    verdict: 'primary',
    nativeTarget: null,
    peer: overlapPeer(legacyWeb),
    conflictingTools: ['web_search'],
    extraTokens: 0,
    deferredOnly: false,
  })
  attach('legacy-web', {
    id: 'tool-conflict:web-search-fetch',
    kind: 'tool-conflict',
    severity: 'high',
    domainId: 'web-search-fetch',
    domainLabel: '联网搜索与网页抓取',
    title: '与 dsh-web-fetcher 撞名同一工具 web_search',
    reason: '两个插件注册了同名工具 web_search，运行时只会真正生效一个；另有 1 个同名工具来自 MCP 动态注册。',
    matchedFeatures: ['web_search', '网页抓取'],
    keepWhen: '若依赖特定付费搜索引擎配额或内部抓取规则，可继续保留。',
    verdict: 'review',
    nativeTarget: null,
    peer: overlapPeer(webFetcher),
    conflictingTools: ['web_search'],
    extraTokens: 360,
    deferredOnly: false,
  })
  attach('web-fetcher', {
    id: 'tool-conflict:web-search-fetch',
    kind: 'tool-conflict',
    severity: 'high',
    domainId: 'web-search-fetch',
    domainLabel: '联网搜索与网页抓取',
    title: '与 dsh-legacy-web 撞名同一工具 web_search',
    reason: '两个插件注册了同名工具 web_search，运行时只会真正生效一个；另有 1 个同名工具来自 MCP 动态注册。',
    matchedFeatures: ['web_search', '联网搜索'],
    keepWhen: '若依赖特定付费搜索引擎配额或内部抓取规则，可继续保留。',
    verdict: 'likely-redundant',
    nativeTarget: null,
    peer: overlapPeer(legacyWeb),
    conflictingTools: ['web_search'],
    extraTokens: 0,
    deferredOnly: false,
  })
  attach('cua-driver', {
    id: 'native:computer-use',
    kind: 'native-overlap',
    severity: 'medium',
    domainId: 'computer-use',
    domainLabel: '桌面 GUI 操控',
    title: '与基模及 DSH 0.3 原生 Computer Use 功能重合',
    reason: '功能介绍与工具说明均用于桌面截屏、点击与键鼠自动化，与 DeepSeek-V4.1-Flash-1214 的 Computer Use 及 DSH 0.3 内置能力重合。',
    matchedFeatures: ['截屏', 'GUI 点击', '键鼠自动化'],
    keepWhen: '若依赖精确坐标级操作或旧版窗口管理器兼容，可继续保留。',
    verdict: 'review',
    nativeTarget: {
      provider: 'dsh',
      label: 'DeepSeek-V4.1-Flash-1214 + DSH 0.3 内置 Computer Use',
      enabledInHost: false,
      note: 'DSH 0.3 已内置，当前未开启，开启后可替代',
    },
    peer: null,
    conflictingTools: [],
    extraTokens: 760,
    deferredOnly: false,
  })
  attach('memory-hub', {
    id: 'peer-overlap:memory-knowledge',
    kind: 'peer-overlap',
    severity: 'medium',
    domainId: 'memory-knowledge',
    domainLabel: '长期记忆与知识库',
    title: '与 dsh-knowledge-vault 功能介绍高度相似',
    reason: '两者都提供长期记忆写入与语义召回，功能介绍高度重合；保留主将后预计每轮可省 1,620 Token。',
    matchedFeatures: ['长期记忆', '知识库', '语义召回'],
    keepWhen: '若对应不同的记忆后端或不同团队的知识源，可以同时保留。',
    verdict: 'likely-redundant',
    nativeTarget: null,
    peer: overlapPeer(knowledgeVault),
    conflictingTools: [],
    extraTokens: 1620,
    deferredOnly: false,
  })
  attach('knowledge-vault', {
    id: 'peer-overlap:memory-knowledge',
    kind: 'peer-overlap',
    severity: 'medium',
    domainId: 'memory-knowledge',
    domainLabel: '长期记忆与知识库',
    title: '与 dsh-memory-hub 功能介绍高度相似',
    reason: '两者都提供长期记忆写入与语义召回，功能介绍高度重合；它是近 30 天的高频主将，建议保留。',
    matchedFeatures: ['长期记忆', '知识库', '语义召回'],
    keepWhen: '若对应不同的记忆后端或不同团队的知识源，可以同时保留。',
    verdict: 'active-keep',
    nativeTarget: null,
    peer: overlapPeer(memoryHub),
    conflictingTools: [],
    extraTokens: 0,
    deferredOnly: false,
  })
  attach('git-flow', {
    id: 'peer-overlap:git-vcs',
    kind: 'peer-overlap',
    severity: 'info',
    domainId: 'git-vcs',
    domainLabel: 'Git 与代码托管',
    title: '与 dsh-git-butler 同属 Git / PR 操作',
    reason: '两者都提供 Git 提交、PR 与仓库操作；但近 30 天都在高频使用，证据链不支持停用任何一个。',
    matchedFeatures: ['Git 提交', 'PR', '仓库操作'],
    keepWhen: '两者都在高频使用，请先人工核对职责边界再决定是否精简。',
    verdict: 'active-keep',
    nativeTarget: null,
    peer: overlapPeer(gitButler),
    conflictingTools: [],
    extraTokens: 0,
    deferredOnly: false,
  })
  attach('git-butler', {
    id: 'peer-overlap:git-vcs',
    kind: 'peer-overlap',
    severity: 'info',
    domainId: 'git-vcs',
    domainLabel: 'Git 与代码托管',
    title: '与 dsh-git-flow 同属 Git / PR 操作',
    reason: '两者都提供 Git 提交、PR 与仓库操作；但近 30 天都在高频使用，证据链不支持停用任何一个。',
    matchedFeatures: ['Git 提交', 'PR'],
    keepWhen: '两者都在高频使用，请先人工核对职责边界再决定是否精简。',
    verdict: 'active-keep',
    nativeTarget: null,
    peer: overlapPeer(gitFlow),
    conflictingTools: [],
    extraTokens: 0,
    deferredOnly: false,
  })

  const counts = {
    overlapPluginCount: Object.keys(byPlugin).length,
    overlapGroupCount: groups.length,
    toolConflictCount: groups.filter((group) => group.kind === 'tool-conflict').length,
    nativeOverlapCount: groups.filter((group) => group.kind === 'native-overlap').length,
    peerOverlapCount: groups.filter((group) => group.kind === 'peer-overlap').length,
    overlapReducibleTokens: groups.reduce((sum, group) => sum + group.reducibleTokens, 0),
  }
  return { groups, byPlugin, counts }
}

let scenario = 'normal'
// 慢热重载预览开关：页面带 ?slowToggleMs=10000 打开后，toggle 写请求延迟返回，用于真机验收 8 秒逃生口。
let slowToggleMsDefault = 0
let currentIntensity = DEFAULT_INTENSITY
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
  currentIntensity = DEFAULT_INTENSITY
  writeConflictArmed = scenario === 'write-conflict'
  writeConflictObserved = false
  hmrApplyAt = 0
  releaseCacheCheckedAt = null
  deepScanning.clear()
  userProtectedIds.clear()
  if (scenario === OVERLAP_SCENARIO) {
    // 冲突与原生重合演示：注入专用插件与一个 MCP 未归因工具。
    overlapDemoPlugins().forEach((plugin) => {
      plugin.compat = makeCompat(plugin.enabled ? 'ok' : 'sleeping')
      plugin.installedAt = new Date(Date.UTC(2026, 11, 8, 8, 30)).toISOString()
      plugin.publishedAt = null
      plugin.releaseDateSource = null
      plugin.eraTags = eraTagsFor(plugin)
      plugin.toolErrorCount = plugin.usage > 0 ? 0 : null
      plugin.toolErrorRate = plugin.usage > 0 ? 0 : null
      plugin.highFriction = false
      plugin.issuesUrl = null
      plugins.push(plugin)
    })
    unattributedTools.push({
      name: 'web_search',
      description: 'MCP 动态注册的联网搜索工具（未归因到插件）',
      chars: 640, estimatedTokens: 320, deferred: false, schemaMeasured: true,
      used30d: 6, lastUsedAt: '2026-12-06T18:00:00.000Z',
    })
    return
  }
  if (!isUpgradeScenario(scenario)) return
  const runtime = scenarioRuntimeVersion(scenario)
  const stable = stableVersionOf(runtime)

  const notes = findManageable('notes-organizer')
  notes.compat = makeCompat('bundle-skipped', {
    layer: 'bundle',
    requirementLabel: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2',
    unmet: { 'engines.dsh': '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' },
    installationBundle: true,
    reason: 'engines.dsh 要求 >=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2，不满足当前 DSH ' + runtime,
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
    reason: '当前 RC 版本可用，但声明范围不包含 DSH ' + stable + ' 正式版。',
    repairHint: '升级到明确支持 DSH ' + stable + ' 正式版的插件版本。',
    upgradeCommand: 'dsh plugin --profile desktop add dsh-web-screenshot@latest',
  })
  const legacy = findManageable('legacy-reader')
  if (legacy) {
    legacy.compat = makeCompat('rc-risk', {
      layer: 'bundle',
      requirementLabel: '>=0.2.2-rc.1 <0.3.0',
      reason: 'engines.dsh 要求 >=0.2.2-rc.1 <0.3.0，未覆盖 DSH ' + stable + ' 正式版。',
      repairHint: '查询 npm 是否有适配新版并一键升级到兼容版本。',
      upgradeCommand: 'dsh plugin --profile desktop add dsh-legacy-reader@latest',
    })
  }
  const partial = findManageable('partial-registry')
  if (partial) {
    partial.issuesUrl = partial.issuesUrl || 'https://github.com/fanyingnie2163663/dsh-partial-registry/issues'
    partial.compat = makeCompat('bundle-skipped', {
      layer: 'bundle',
      requirementLabel: '>=0.2.0 <0.3.0',
      unmet: { 'engines.dsh': '>=0.2.0 <0.3.0' },
      reason: 'engines.dsh 要求 >=0.2.0 <0.3.0，不满足当前 DSH ' + runtime + '。',
      repairHint: '查询 npm 确认是否有新版，如暂无适配版可直接提 Issue 或先休眠。',
      upgradeCommand: 'dsh plugin --profile desktop add dsh-partial-registry@latest',
    })
  }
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
  if (!plugin.enabled) {
    const configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled
    if (plugin.fromProfileDepsOnly === true && configuredEnabled !== false) return 'unloaded'
    return 'sleeping'
  }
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

function buildReport(intensityOverride) {
  const intensityId = typeof intensityOverride === 'string' && Object.hasOwn(SCAN_INTENSITY_TIERS, intensityOverride) ? intensityOverride : currentIntensity
  const intensity = SCAN_INTENSITY_TIERS[intensityId] || SCAN_INTENSITY_TIERS.standard
  const usageKnown = scenario !== 'unknown'
  const degraded = scenario === 'degraded'
  // 冲突与重合数据：只有「冲突与原生重合」场景才有，其余场景一律为空数组 / 0。
  const overlapData = scenario === OVERLAP_SCENARIO
    ? buildOverlapData()
    : { groups: [], byPlugin: {}, counts: { overlapPluginCount: 0, overlapGroupCount: 0, toolConflictCount: 0, nativeOverlapCount: 0, peerOverlapCount: 0, overlapReducibleTokens: 0 } }
  const viewPlugins = plugins.map((plugin, index) => {
    const alwaysTools = plugin.tools.filter((tool) => !tool.deferred)
    const deferredTools = plugin.tools.filter((tool) => tool.deferred)
    const view = clone(plugin)
    delete view.usage
    delete view.deepScanOutcome
    view.userProtected = userProtectedIds.has(plugin.entryId) === true
    // 低档位（light）演示更多 scanIncomplete：在既有未完整插件之外额外标记少量插件。
    if (intensityId === 'light' && view.enabled && view.userProtected !== true && view.protected !== true && view.scanIncomplete === undefined && LIGHT_EXTRA_SCAN_INCOMPLETE.indexOf(plugin.entryId) !== -1) {
      view.scanIncomplete = true
      view.scanTruncated = true
      view.scanReadFailed = false
      view.scanMode = 'light'
      view.scanReason = '轻量档在 200 个文件 / 2 MB 处触及上限，源码尚未完全覆盖；提高体检强度或执行深度扫描可补全。'
    }
    const effectiveStatus = statusFor(Object.assign({}, plugin, { scanIncomplete: view.scanIncomplete === true }), usageKnown)
    if (!view.enabled) {
      view.compat = makeCompat(effectiveStatus === 'unloaded' ? 'ok' : 'sleeping')
      view.eraTags = eraTagsFor(view)
    }
    if (!usageKnown) {
      view.toolErrorCount = null
      view.toolErrorRate = null
      view.highFriction = false
    }
    view.status = effectiveStatus
    view.pluginOrigin = pluginOriginFor(plugin)
    view.fromProfileDepsOnly = plugin.fromProfileDepsOnly === true
    view.issuesUrl = typeof plugin.issuesUrl === 'string' ? plugin.issuesUrl : null
    view.repoUrl = typeof plugin.repoUrl === 'string' ? plugin.repoUrl : deriveRepoUrl(plugin.issuesUrl)
    view.latestVersion = typeof plugin.latestVersion === 'string' ? plugin.latestVersion : null
    view.compatibleUpdateStatus = plugin.compatibleUpdateStatus || 'unchecked'
    view.compatibleUpdateVersion = view.compatibleUpdateStatus === 'available' && typeof plugin.compatibleUpdateVersion === 'string' ? plugin.compatibleUpdateVersion : null
    view.hasClientPanel = plugin.hasClientPanel === true
    view.attributionConfidence = plugin.attributionConfidence || 'exact'
    view.configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled
    view.pendingRestart = plugin.pendingRestart === true
    // 旧版报告没有 overlaps 字段，前端必须能安全降级；这里始终给出数组。
    view.overlaps = overlapData.byPlugin[plugin.entryId] ? clone(overlapData.byPlugin[plugin.entryId]) : []
    view.alwaysLoadedTools = alwaysTools.length
    view.deferredTools = deferredTools.length
    view.alwaysLoadedChars = alwaysTools.reduce((sum, tool) => sum + tool.chars, 0)
    view.alwaysLoadedTokens = alwaysTools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
    // Skills（SKILL.md）第二本账：零工具插件也会占用提示词上下文。
    view.skills = Array.isArray(plugin.skills) ? clone(plugin.skills) : []
    view.skillCount = view.skills.length
    view.skillTokens = view.skills.reduce((sum, skill) => sum + (Number(skill.estimatedTokens) || 0), 0)
    view.totalContextTokens = view.alwaysLoadedTokens + view.skillTokens
    view.used30d = alwaysTools.length === 0 || !usageKnown ? null : plugin.usage
    // 任务单 22：给「最近使用」排序留出区分度——按插件顺序错开时间戳（只用 mock 数据，不改 API 契约）；
    // 用量为 0 或用量未知的插件仍保持 null，用于验证「缺失置底」。
    view.lastUsedAt = usageKnown && plugin.usage > 0
      ? new Date(Date.UTC(2026, 11, 14 - (index % 10), 18 - (index % 7), 30 - (index % 25))).toISOString()
      : null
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
  // 轻装自身更新：'self-update' 场景模拟 npm 上出现了适配当前 DSH 的新版本。
  const selfLatestVersion = scenario === 'self-update' ? '0.5.0' : null
  const canDirectUpgrade = isUpgradeScenario(scenario) || scenario === 'self-update'
  const usageTruncated = scenario === 'truncated' || intensityId === 'light'

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      totalPlugins: viewPlugins.length,
      totalSkills: enabledViews.reduce((sum, plugin) => sum + (Number(plugin.skillCount) || 0), 0),
      totalSkillTokens: enabledViews.reduce((sum, plugin) => sum + (Number(plugin.skillTokens) || 0), 0),
      manageablePlugins: manageable.length,
      sleepingPlugins: manageable.filter((plugin) => plugin.status === 'sleeping').length,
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
      toolsSource: degraded ? 'static-fallback' : 'runtime',
      degradedReasons,
      degradedGuidance: degradedReasons.map((reason, index) => ({
        code: index === 0 && degraded ? 'tools-degraded' : 'usage-unknown',
        title: index === 0 && degraded ? '未能读取完整工具列表' : '历史调用记录不可用',
        reason,
        suggestion: '点击「重试读取」重新拉取；若在 DSH 0.3 预发布版持续出现，可复制诊断信息反馈。',
        canRetry: true,
        canReportIssue: true,
      })),
      toolsProbeDetail: degraded ? 'tried: view, layers.global.tools, list; serviceKeys: mock' : null,
      scanIntensity: intensityId,
      sessionLimit: intensity.maxSessions,
      scanBudgets: {
        maxSessions: intensity.maxSessions,
        maxFiles: intensity.maxFiles,
        maxBytes: intensity.maxBytes,
        maxSingleFileBytes: intensity.maxSingleFileBytes,
      },
      usageWindowLabel: usageTruncated ? '最近 ' + intensity.maxSessions + ' 次会话' : '近 30 天',
      usageTruncated,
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
      canDirectUpgrade: canDirectUpgrade,
      canDirectInstallSkill: scenario !== 'readonly' && scenario !== 'degraded',
      directInstallSkillReason: (scenario !== 'readonly' && scenario !== 'degraded') ? 'ok' : 'no-install-method',
      selfVersion: PACKAGE.version,
      selfLatestVersion: selfLatestVersion,
      selfUpdateAvailable: Boolean(selfLatestVersion),
      selfUpdate: {
        packageName: 'dsh-plugin-slim',
        currentVersion: PACKAGE.version,
        latestVersion: selfLatestVersion || PACKAGE.version,
        compatibleLatestVersion: selfLatestVersion || PACKAGE.version,
        targetVersion: selfLatestVersion || PACKAGE.version,
        hasUpdate: Boolean(selfLatestVersion),
        checkedAt: new Date().toISOString(),
        canDirectUpgrade: canDirectUpgrade,
        upgradeCommand: selfLatestVersion ? 'dsh plugin --profile desktop add dsh-plugin-slim@' + selfLatestVersion : null,
      },
      runtimeVersion: scenarioRuntimeVersion(scenario),
      compatIssueCount: compatCounts.bundleSkipped + compatCounts.rowDenied + compatCounts.loadFailed + compatCounts.rcRisk,
      compatCounts,
      releaseCacheCheckedAt,
      milestones: clone(MILESTONES),
      overlapPluginCount: overlapData.counts.overlapPluginCount,
      overlapGroupCount: overlapData.counts.overlapGroupCount,
      toolConflictCount: overlapData.counts.toolConflictCount,
      nativeOverlapCount: overlapData.counts.nativeOverlapCount,
      peerOverlapCount: overlapData.counts.peerOverlapCount,
      overlapReducibleTokens: overlapData.counts.overlapReducibleTokens,
      overlapReducibleSkillTokens: overlapData.groups.reduce((sum, g) => sum + (Number(g.reducibleSkillTokens) || 0), 0),
    },
    plugins: viewPlugins,
    overlapGroups: clone(overlapData.groups),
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
  if (counts.rcRisk > 0) headline += (currentFailures > 0 ? '，另有 ' : '发现 ') + counts.rcRisk + ' 个在 ' + minorVersionOf(scenarioRuntimeVersion(scenario)) + ' 正式版存在失效风险'
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    runtimeVersion: report.summary.runtimeVersion,
    // 实时自身版本号：与体检报告里的 selfVersion 同源，跨版本升级后前端优先显示它。
    selfVersion: PACKAGE.version,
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

  // 慢热重载模拟：仅在显式给了 ?slowToggleMs= 或请求体 slowToggleMs 时延迟，默认瞬间返回，不影响既有行为。
  if (route === 'toggle') {
    let slowToggleMs = slowToggleMsDefault
    try {
      const requested = Number(new URL(request.url, 'http://' + HOST).searchParams.get('slowToggleMs')) || 0
      if (requested > 0) slowToggleMs = requested
    } catch (_) { /* 无查询串时沿用默认值 */ }
    if (typeof body.slowToggleMs !== 'undefined' && Number(body.slowToggleMs) > 0) slowToggleMs = Number(body.slowToggleMs)
    if (slowToggleMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(slowToggleMs, 120000)))
  }

  // Write routes carry the panel's current intensity (task 21 P2-5); keep the
  // mock report at the same tier so preview behaves like the real backend.
  // deep-scan validates its own intensity/mainIntensity pair below.
  if (route !== 'deep-scan' && typeof body.intensity !== 'undefined' && body.intensity !== null) {
    if (typeof body.intensity !== 'string') {
      sendError(response, 400, 'INVALID_INPUT', 'intensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT)
      return
    }
    const writeIntensity = body.intensity.trim().toLowerCase()
    if (writeIntensity !== '' && !Object.hasOwn(SCAN_INTENSITY_TIERS, writeIntensity)) {
      sendError(response, 400, 'INVALID_INPUT', 'intensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT)
      return
    }
    if (writeIntensity !== '') currentIntensity = writeIntensity
  }

  if (route === 'check-releases') {
    if (typeof body.force !== 'undefined' && typeof body.force !== 'boolean') {
      sendError(response, 400, 'INVALID_INPUT', 'force 必须是布尔值')
      return
    }
    if (typeof body.packages !== 'undefined' && (!Array.isArray(body.packages) || body.packages.some((name) => typeof name !== 'string' || !name.trim()))) {
      sendError(response, 400, 'INVALID_INPUT', 'packages 必须是非空包名字符串组成的数组。')
      return
    }
    if (typeof body.lightweight !== 'undefined' && typeof body.lightweight !== 'boolean') {
      sendError(response, 400, 'INVALID_INPUT', 'lightweight 必须是布尔值')
      return
    }
    // 轻量自检：只返回自身版本检查结果，不重跑 listTools / 会话统计 / 整份报告。
    if (body.lightweight === true) {
      await new Promise((resolve) => setTimeout(resolve, 120))
      const selfLatestVersion = scenario === 'self-update' ? '0.5.0' : null
      const canDirectUpgrade = isUpgradeScenario(scenario) || scenario === 'self-update'
      const checkedAt = new Date().toISOString()
      const hasUpdate = Boolean(selfLatestVersion)
      sendJson(response, 200, {
        ok: true,
        lightweight: true,
        checkedAt,
        resolvedCount: 1,
        cachedCount: 0,
        failedCount: 0,
        failedPackages: [],
        warnings: [],
        selfUpdate: {
          packageName: 'dsh-plugin-slim',
          currentVersion: PACKAGE.version,
          latestVersion: selfLatestVersion || PACKAGE.version,
          compatibleLatestVersion: hasUpdate ? selfLatestVersion : null,
          targetVersion: hasUpdate ? selfLatestVersion : null,
          hasUpdate,
          checkedAt,
          canDirectUpgrade,
          upgradeCommand: hasUpdate ? 'dsh plugin --profile desktop add dsh-plugin-slim@' + selfLatestVersion : null,
        },
      })
      return
    }
    const force = body.force === true
    const requestedNames = Array.isArray(body.packages)
      ? new Set(body.packages.map((raw) => {
        const value = raw.trim()
        const at = value.lastIndexOf('@')
        return at > 0 ? value.slice(0, at) : value
      }))
      : null
    const selected = plugins.filter((plugin) => requestedNames ? requestedNames.has(plugin.name) || requestedNames.has(plugin.entryId) : (!plugin.protected && !userProtectedIds.has(plugin.entryId) && !(plugin.compat && plugin.compat.installationBundle === true)))
    await new Promise((resolve) => setTimeout(resolve, 300))
    let resolvedCount = 0
    let cachedCount = 0
    // 'npm-partial' 场景：首次全量核对模拟前 2 个非轻装包超时失败；显式带 packages 重试时全部核对成功。
    const failedPackages = scenario === 'npm-partial' && requestedNames === null
      ? selected.filter((plugin) => plugin.name !== 'dsh-plugin-slim').slice(0, 2).map((plugin) => plugin.name + '@' + plugin.version)
      : []
    const failedSet = new Set(failedPackages)
    selected.forEach((plugin) => {
      const alreadyCached = !force && plugin.releaseDateSource === 'npm' && plugin.publishedAt && plugin.compatibleUpdateStatus && plugin.compatibleUpdateStatus !== 'unchecked'
      if (alreadyCached) {
        cachedCount += 1
        return
      }
      if (failedSet.has(plugin.name + '@' + plugin.version)) return
      const publishedAt = RELEASE_DATES[plugin.entryId]
      if (publishedAt) {
        plugin.publishedAt = publishedAt
        plugin.releaseDateSource = 'npm'
        plugin.eraTags = eraTagsFor(plugin)
      }
      if (!(plugin.compat && plugin.compat.installationBundle === true) && !plugin.protected && !userProtectedIds.has(plugin.entryId)) {
        if (plugin.entryId === 'legacy-reader') {
          plugin.latestVersion = '0.7.0'
          plugin.compatibleUpdateStatus = 'available'
          plugin.compatibleUpdateVersion = '0.7.0'
        } else if (plugin.entryId === 'partial-registry') {
          plugin.latestVersion = '0.5.0'
          plugin.compatibleUpdateStatus = 'none'
          plugin.compatibleUpdateVersion = null
        } else if (plugin.entryId === 'web-screenshot') {
          plugin.latestVersion = '2.2.0'
          plugin.compatibleUpdateStatus = 'none'
          plugin.compatibleUpdateVersion = null
        } else if (plugin.compat && (plugin.compat.status === 'bundle-skipped' || plugin.compat.status === 'row-denied' || plugin.compat.status === 'rc-risk' || plugin.compat.status === 'load-failed')) {
          const parts = String(plugin.version || '0.0.0').split('.').map((n) => Number(n) || 0)
          const nextVer = parts[0] + '.' + (parts[1] + 1) + '.0'
          plugin.latestVersion = nextVer
          plugin.compatibleUpdateStatus = 'available'
          plugin.compatibleUpdateVersion = nextVer
        } else {
          plugin.latestVersion = plugin.version || null
          plugin.compatibleUpdateStatus = 'none'
          plugin.compatibleUpdateVersion = null
        }
      }
      resolvedCount += 1
    })
    releaseCacheCheckedAt = new Date().toISOString()
    sendJson(response, 200, {
      ok: true,
      checkedAt: releaseCacheCheckedAt,
      resolvedCount,
      cachedCount,
      failedCount: failedPackages.length,
      failedPackages,
      warnings: failedPackages.length > 0
        ? failedPackages.map((item) => item + '：npm 元数据暂时取不到（可能超时或该包为本地自研、尚未发布到 npm）')
        : [],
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

  if (route === 'install-skill-slim') {
    if (scenario === 'readonly' || scenario === 'degraded') {
      sendJson(response, 501, {
        ok: false,
        code: 'INSTALL_UNSUPPORTED',
        reason: 'no-install-method',
        runtimeVersion: scenarioRuntimeVersion(scenario),
        error: '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装。',
      })
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 260))
    sendJson(response, 200, {
      ok: true,
      applied: true,
      restartRequired: false,
      packageName: 'dsh-skill-slim',
      version: '0.1.0',
      message: '「轻装 · 技能」已安装并热启用（本地预览演示），切顶部「合体：开」可预览合体效果。',
    })
    return
  }

  if (route === 'upgrade') {
    if (typeof body.entryId !== 'string' || body.entryId.trim() === '') {
      sendError(response, 400, 'INVALID_INPUT', '请指定要升级的插件 entryId。')
      return
    }
    if (!isUpgradeScenario(scenario) && scenario !== 'self-update') {
      sendError(response, 501, 'UPGRADE_UNSUPPORTED', '当前 DSH 版本未提供内置在线升级接口，请使用终端命令升级（升级到 DSH 0.3 及以上后支持面板内一键升级）。')
      return
    }
    const targetId = body.entryId.trim()
    // 轻装自身：允许走在线自更新（只有它被放开，handleToggle / handleSleepIdle 的保护锁完全不动）。
    if (targetId === 'dsh-plugin-slim' || targetId === 'plugin-slim') {
      if (scenario !== 'self-update' && !isUpgradeScenario(scenario)) {
        sendError(response, 501, 'UPGRADE_UNSUPPORTED', '当前演示场景未开启轻装在线自更新，请使用「检查更新」复制官方命令。')
        return
      }
      const rawVersion = typeof body.version === 'string' ? body.version.trim() : ''
      if (rawVersion === '' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(rawVersion)) {
        sendError(response, 400, 'INVALID_INPUT', 'version 必须是合法的具体语义化版本号（如 0.4.0）。')
        return
      }
      const targetVersion = rawVersion
      await new Promise((resolve) => setTimeout(resolve, 450))
      sendJson(response, 200, {
        ok: true,
        entryId: 'dsh-plugin-slim',
        name: 'dsh-plugin-slim',
        from: PACKAGE.version,
        to: targetVersion,
        application: 'applied',
        changed: true,
        hint: '轻装已由 DSH 官方插件管理器更新到 v' + targetVersion + '，请重新加载面板。',
        warnings: [],
        report: buildReport(),
      })
      return
    }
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
    plugin.latestVersion = toVersion
    plugin.compatibleUpdateStatus = 'none'
    plugin.compatibleUpdateVersion = null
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
    let rawDeepIntensity = ''
    if (body.intensity !== undefined && body.intensity !== null) {
      if (typeof body.intensity !== 'string') {
        sendError(response, 400, 'INVALID_INPUT', "intensity 只支持 'deep' 或 'max'")
        return
      }
      rawDeepIntensity = body.intensity.trim().toLowerCase()
      if (rawDeepIntensity !== '' && rawDeepIntensity !== 'deep' && rawDeepIntensity !== 'max') {
        sendError(response, 400, 'INVALID_INPUT', "intensity 只支持 'deep' 或 'max'")
        return
      }
    }
    const deepTier = rawDeepIntensity === 'max' ? 'max' : 'deep'
    let deepMainIntensity = 'standard'
    if (body.mainIntensity !== undefined && body.mainIntensity !== null) {
      if (typeof body.mainIntensity !== 'string') {
        sendError(response, 400, 'INVALID_INPUT', 'mainIntensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT)
        return
      }
      const trimmedMain = body.mainIntensity.trim().toLowerCase()
      if (trimmedMain !== '' && !Object.hasOwn(SCAN_INTENSITY_TIERS, trimmedMain)) {
        sendError(response, 400, 'INVALID_INPUT', 'mainIntensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT)
        return
      }
      if (trimmedMain !== '') deepMainIntensity = trimmedMain
    }
    // 目标预算不得低于主档：主档 ultra + 请求 deep → 按 ultra 预算；主档 max → max；light/standard/plus → deep。
    const effectiveDeepTier = scanIntensityRankOf(deepTier) >= scanIntensityRankOf(deepMainIntensity) ? deepTier : deepMainIntensity
    const hasBatch = typeof body.entryIds !== 'undefined'
    const hasSingle = typeof body.entryId !== 'undefined'
    if (hasBatch && hasSingle) {
      sendError(response, 400, 'INVALID_INPUT', 'entryId 与 entryIds 只能提供一个。')
      return
    }
    let entryIds
    let single = false
    if (hasBatch) {
      if (!Array.isArray(body.entryIds)) {
        sendError(response, 400, 'INVALID_INPUT', 'entryIds 必须是 1–30 个非空字符串组成的数组。')
        return
      }
      const cleaned = body.entryIds.map((value) => (typeof value === 'string' ? value.trim() : ''))
      if (cleaned.length === 0 || cleaned.some((value) => value === '')) {
        sendError(response, 400, 'INVALID_INPUT', 'entryIds 必须是 1–30 个非空字符串组成的数组。')
        return
      }
      entryIds = Array.from(new Set(cleaned))
      if (entryIds.length > 30) {
        sendError(response, 400, 'INVALID_INPUT', '一次最多对 30 个插件执行深度扫描。')
        return
      }
    } else {
      if (typeof body.entryId !== 'string' || body.entryId.trim() === '') {
        sendError(response, 400, 'INVALID_INPUT', 'entryId 必须是非空字符串，或提供 entryIds 数组。')
        return
      }
      entryIds = [body.entryId.trim()]
      single = true
    }
    const targets = []
    for (const entryId of entryIds) {
      const plugin = findManageable(entryId)
      if (!plugin) {
        sendError(response, 404, 'ENTRY_NOT_FOUND', '没有找到插件：' + entryId)
        return
      }
      targets.push(plugin)
    }
    if (targets.some((plugin) => userProtectedIds.has(plugin.entryId) || plugin.userProtected === true)) {
      sendError(response, 409, 'USER_PROTECTED_ENTRY', '该插件已加入保护名单并跳过扫描，请先取消保护后再执行深度扫描。')
      return
    }
    if (deepScanning.size > 0) {
      sendError(response, 409, 'DEEP_SCAN_BUSY', '已有插件正在进行深度扫描，请等待当前操作结束。')
      return
    }
    targets.forEach((plugin) => deepScanning.add(plugin.entryId))
    try {
      await new Promise((resolve) => setTimeout(resolve, 450))
      targets.forEach((plugin) => {
        plugin.scanMode = 'deep'
        plugin.scanReadFailed = false
        if (plugin.deepScanOutcome === 'incomplete') {
          plugin.scanIncomplete = true
          plugin.scanTruncated = true
          plugin.scanReason = deepScanReasonFor(effectiveDeepTier)
        } else {
          plugin.scanIncomplete = false
          plugin.scanTruncated = false
          plugin.scanReason = null
        }
      })
      const report = buildReport(deepMainIntensity)
      const results = entryIds.map((entryId) => {
        const scanned = report.plugins.find((item) => item.entryId === entryId)
        return {
          entryId: scanned.entryId,
          name: scanned.name,
          scanComplete: scanned.scanIncomplete !== true,
          scanTruncated: scanned.scanTruncated === true,
          scanReadFailed: scanned.scanReadFailed === true,
          scanReason: scanned.scanReason || null,
          status: scanned.status,
        }
      })
      const first = results[0]
      const payload = {
        ok: true,
        entryIds: entryIds.slice(),
        results,
        completedCount: results.filter((item) => item.scanComplete).length,
        truncatedCount: results.filter((item) => item.scanTruncated).length,
        failedCount: results.filter((item) => item.scanReadFailed).length,
        report,
      }
      if (single) {
        Object.assign(payload, {
          entryId: first.entryId,
          name: first.name,
          scanMode: 'deep',
          scanComplete: first.scanComplete,
          scanTruncated: first.scanTruncated,
          scanReadFailed: first.scanReadFailed,
          scanReason: first.scanReason,
          status: first.status,
        })
      }
      sendJson(response, 200, payload)
    } finally {
      targets.forEach((plugin) => deepScanning.delete(plugin.entryId))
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
    if (url.searchParams.has('slowToggleMs')) {
      const requestedSlowToggleMs = Number(url.searchParams.get('slowToggleMs'))
      if (Number.isFinite(requestedSlowToggleMs) && requestedSlowToggleMs >= 0) slowToggleMsDefault = requestedSlowToggleMs
    }
    const pathname = decodeURIComponent(url.pathname)
    if (pathname === '/api/plugin-slim/quick-check' && (request.method === 'GET' || request.method === 'HEAD')) {
      settleDelayedHotReload()
      sendJson(response, 200, buildQuickCheck())
      return
    }
    if (pathname === '/api/plugin-slim/report' && (request.method === 'GET' || request.method === 'HEAD')) {
      const rawIntensity = url.searchParams.get('intensity')
      const trimmedIntensity = rawIntensity === null ? '' : rawIntensity.trim().toLowerCase()
      if (trimmedIntensity !== '' && !Object.hasOwn(SCAN_INTENSITY_TIERS, trimmedIntensity)) {
        sendError(response, 400, 'INVALID_INPUT', 'intensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT)
        return
      }
      const requestedIntensity = trimmedIntensity !== '' ? trimmedIntensity : DEFAULT_INTENSITY
      if (url.searchParams.get('reset') === '1') resetDemo()
      const requestedScenario = url.searchParams.get('scenario')
      if (SCENARIOS.includes(requestedScenario)) {
        if (scenario !== requestedScenario) resetDemo(requestedScenario)
      } else if (scenario === 'write-conflict' && writeConflictObserved) {
        writeConflictArmed = false
        writeConflictObserved = false
      }
      settleDelayedHotReload()
      currentIntensity = requestedIntensity
      sendJson(response, 200, buildReport())
      return
    }
    if (pathname === '/api/plugin-slim/github-stars') {
      if (request.method !== 'GET') {
        sendError(response, 405, 'METHOD_NOT_ALLOWED', '这个接口只接受 GET。')
        return
      }
      const repo = 'fanyingnie2163663/dsh-plugin-slim'
      const emptyStars = { ok: true, repo, stars: null, cached: false, stale: false, fetchedAt: null }
      const stale = url.searchParams.get('stale') === '1'
      const cached = stale || url.searchParams.get('cached') === '1'
      const fetchedAt = stale
        ? new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString()
        : new Date().toISOString()
      const rawStars = url.searchParams.get('stars')
      if (rawStars !== null) {
        const trimmedStars = rawStars.trim()
        if (trimmedStars === 'null') {
          sendJson(response, 200, emptyStars)
          return
        }
        if (/^\d+$/.test(trimmedStars)) {
          const stars = Number(trimmedStars)
          if (Number.isSafeInteger(stars)) {
            sendJson(response, 200, { ok: true, repo, stars, cached, stale, fetchedAt })
            return
          }
        }
        sendJson(response, 200, emptyStars)
        return
      }
      if (scenario === 'degraded' || scenario === 'unknown') {
        sendJson(response, 200, emptyStars)
        return
      }
      sendJson(response, 200, { ok: true, repo, stars: 128, cached, stale, fetchedAt })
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
