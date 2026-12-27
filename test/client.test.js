import test from 'node:test'

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
// 任务单 21B：前端 6 档契约必须与后端 SSOT 逐档对齐，单测直接 import 后端档位表做对比。
import { SCAN_INTENSITY_TIERS as BACKEND_TIERS, SCAN_INTENSITY_ORDER } from '../lib/attribution.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = await readFile(join(ROOT, 'client.js'), 'utf8')
const STORAGE_KEY = 'plugin-slim:last-report:v1'
const AUTO_QUICK_CHECK_KEY = 'plugin-slim:auto-quick-check:v1'
const RUNTIME_VERSION_KEY = 'plugin-slim:last-runtime:v1'
const QUICK_CHECK_URL = 'api/plugin-slim/quick-check'
// 客户端「开机快检」的启动延迟，必须与 client.js 里的 QUICK_CHECK_DELAY_MS 保持一致。
const QUICK_CHECK_DELAY_MS = 1200
const REPORT_URL = 'api/plugin-slim/report'
// 任务单 21：体检请求带 ?intensity=<tier>，所有 report 匹配统一走「忽略查询串」的口径。
const isReportUrl = (url) => typeof url === 'string' && url.split('?')[0] === REPORT_URL
const RELEASE_URL = 'api/plugin-slim/check-releases'
const UPGRADE_URL = 'api/plugin-slim/upgrade'
const SLEEP_IDLE_URL = 'api/plugin-slim/sleep-idle'
const DISMISSED_OVERLAPS_KEY = 'dsh-plugin-slim:dismissed-overlaps:v1'

/** Collect all plain text from a rendered vnode tree. */
function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object' && node.props && 'children' in node.props) {
    return collectText(node.props.children)
  }
  return ''
}

/** Find all vnodes matching a predicate. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (typeof node === 'object') {
    if (predicate(node)) out.push(node)
    if (node.props && 'children' in node.props) findAll(node.props.children, predicate, out)
  }
  return out
}

/** Find the first vnode matching a predicate. */
function findOne(node, predicate) {
  return findAll(node, predicate)[0] || null
}

/** Minimal synchronous React hook runner for testing client.js Page component. */
function createReactHarness() {
  const Fragment = Symbol('Fragment')
  let active = null

  function nextHook() {
    const idx = active.cursor++
    if (!active.hooks[idx]) active.hooks[idx] = {}
    return { inst: active, hook: active.hooks[idx] }
  }

  function sameDeps(a, b) {
    if (!a || !b || a.length !== b.length) return false
    return a.every((v, i) => Object.is(v, b[i]))
  }

  const React = {
    Fragment,
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children } }
    },
    useState(initial) {
      const { inst, hook } = nextHook()
      if (!('state' in hook)) hook.state = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        const value = typeof next === 'function' ? next(hook.state) : next
        if (Object.is(value, hook.state)) return
        hook.state = value
        inst.render()
      }
      return [hook.state, setState]
    },
    useRef(initial) {
      const { hook } = nextHook()
      if (!('ref' in hook)) hook.ref = { current: initial }
      return hook.ref
    },
    useMemo(factory, deps) {
      const { hook } = nextHook()
      if (!('memo' in hook) || !sameDeps(hook.deps, deps)) {
        hook.memo = factory()
        hook.deps = deps
      }
      return hook.memo
    },
    useEffect(effect, deps) {
      const { inst, hook } = nextHook()
      if (!hook.hasEffect || !sameDeps(hook.deps, deps)) {
        inst.pendingEffects.push({ hook, effect, deps })
      }
    },
  }

  function mount(Component, props = {}) {
    const inst = {
      hooks: [],
      cursor: 0,
      pendingEffects: [],
      tree: null,
      props,
      render() {
        this.cursor = 0
        this.pendingEffects = []
        active = this
        this.tree = Component(this.props)
        active = null
        // Mirror React's Rules of Hooks: the number of hooks called must be
        // identical on every render. This turns conditional/direct hook calls
        // (e.g. opening a popover or switching views) into a hard test failure.
        if (this.hookCount !== undefined && this.cursor !== this.hookCount) {
          throw new Error('Rules of Hooks violation: rendered ' + this.cursor + ' hooks but the previous render used ' + this.hookCount)
        }
        this.hookCount = this.cursor
        const effects = this.pendingEffects.splice(0)
        for (const item of effects) {
          if (typeof item.hook.cleanup === 'function') item.hook.cleanup()
          item.hook.hasEffect = true
          item.hook.deps = item.deps
          item.hook.cleanup = item.effect()
        }
        return this.tree
      },
      unmount() {
        for (const hook of this.hooks) {
          if (typeof hook.cleanup === 'function') hook.cleanup()
        }
      },
    }
    inst.render()
    return inst
  }

  return { React, mount }
}

function createSampleReport(generatedAt, totalPlugins = 2) {
  return {
    generatedAt,
    summary: {
      totalPlugins,
      runtimeVersion: '0.3.0-rc.1',
      alwaysLoadedTools: 5,
      deferredTools: 1,
      alwaysLoadedChars: 1200,
      alwaysLoadedTokens: 320,
      idleHeavyPlugins: 1,
      idleHeavyTools: 3,
      idleHeavyTokens: 200,
      reduciblePercent: 63,
      usageKnown: true,
      usageTruncated: false,
      usageWindowLabel: '近 30 天',
      dataComplete: true,
      patchWritable: true,
      patchPath: '/tmp/cordis.patch.yml',
      maxSnapshots: 20,
      // 真实接口（lib/checkup.js）总会带上自更新快照；缺了它的新版客户端会把缓存判成「旧版缓存」并静默重扫一次。
      selfUpdate: {
        packageName: 'dsh-plugin-slim',
        currentVersion: '',
        installedVersion: '',
        latestVersion: '',
        compatibleLatestVersion: '',
        targetVersion: '',
        hasUpdate: false,
        restartRequired: false,
        checkedAt: null,
        canDirectUpgrade: false,
        upgradeCommand: '',
      },
    },
    plugins: [
      {
        entryId: 'demo-idle',
        name: 'dsh-demo-idle',
        description: '测试吃灰插件',
        enabled: true,
        configuredEnabled: true,
        pendingRestart: false,
        canToggle: true,
        protected: false,
        status: 'idle-heavy',
        alwaysLoadedTools: 3,
        deferredTools: 0,
        alwaysLoadedTokens: 200,
        used30d: 0,
        tools: [],
      },
    ],
    unattributedTools: [],
    warnings: [],
    latestSnapshot: null,
    // 与真实接口保持一致：报告始终带 overlapGroups 数组（没有功能重合就是空数组）。
    overlapGroups: [],
  }
}

function createQuickCheck({ issueCount = 0, severity = 'ok', items = [] } = {}) {
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    runtimeVersion: '0.3.0-rc.1',
    issueCount,
    severity,
    counts: { bundleSkipped: 0, rowDenied: 0, loadFailed: 0, rcRisk: 0, exempted: 0 },
    headline: issueCount > 0 ? '发现 ' + issueCount + ' 个插件异常' : '一切正常',
    items,
  }
}

/** A report that exercises compat badges, era tags, error rates and the diagnosis area. */
function createIssueReport(generatedAt) {
  const report = createSampleReport(generatedAt, 3)
  report.summary.compatIssueCount = 2
  report.summary.compatCounts = {
    bundleSkipped: 1,
    rowDenied: 0,
    loadFailed: 0,
    rcRisk: 1,
    exempted: 0,
    highFriction: 1,
  }
  report.plugins = [
    {
      entryId: 'demo-ok',
      name: 'dsh-demo-ok',
      version: '0.5.7',
      description: '一切正常的插件',
      enabled: true,
      configuredEnabled: true,
      pendingRestart: false,
      canToggle: true,
      protected: false,
      status: 'active-heavy',
      alwaysLoadedTools: 2,
      deferredTools: 0,
      alwaysLoadedTokens: 100,
      used30d: 12,
      tools: [],
      compat: { status: 'ok', layer: 'runtime', installationBundle: false },
      installedAt: '2026-03-05T10:00:00.000Z',
      publishedAt: null,
      releaseDateSource: null,
      eraTags: [{ id: 'pre-ds-v4.1', label: '发布于 V4.1 原生套件前', tone: 'info' }],
      toolErrorCount: 0,
      toolErrorRate: null,
      highFriction: false,
    },
    {
      entryId: 'demo-bundle',
      name: 'dsh-ops',
      version: '0.5.7',
      description: '被门禁跳过的插件',
      enabled: false,
      configuredEnabled: false,
      pendingRestart: false,
      canToggle: true,
      protected: false,
      status: 'sleeping',
      alwaysLoadedTools: 1,
      deferredTools: 0,
      alwaysLoadedTokens: 60,
      used30d: 0,
      tools: [],
      compat: {
        status: 'bundle-skipped',
        layer: 'bundle',
        installationBundle: true,
        reason: 'engines.dsh 要求 >=0.2.2-rc.1 <0.2.3-0，不满足当前 DSH 0.3.0-rc.1',
        repairHint: '升级到声明支持 DSH 0.3 的版本，或直接停用该插件',
        upgradeCommand: 'npm i -g dsh-ops@latest',
        exemptCommand: 'dsh compat exempt dsh-ops',
      },
      installedAt: '2025-02-11T08:00:00.000Z',
      publishedAt: '2025-01-08T00:00:00.000Z',
      releaseDateSource: 'npm',
      eraTags: [
        { id: 'pre-dsh-0.3', label: '不兼容当前 DSH', tone: 'danger' },
        { id: 'pre-ds-v4', label: '发布于 V4 时代前', tone: 'warn' },
      ],
      toolErrorCount: 5,
      toolErrorRate: 0.42,
      highFriction: true,
    },
    {
      entryId: 'demo-rc',
      name: 'dsh-rc-risk',
      version: '1.0.0',
      description: '预发布版运行时可用、正式版有风险的插件',
      enabled: true,
      configuredEnabled: true,
      pendingRestart: false,
      canToggle: true,
      protected: false,
      status: 'active-heavy',
      alwaysLoadedTools: 2,
      deferredTools: 0,
      alwaysLoadedTokens: 80,
      used30d: 4,
      tools: [],
      compat: {
        status: 'rc-risk',
        layer: 'runtime',
        installationBundle: false,
        reason: '当前 0.3.0-rc.1 可用，但 DSH 0.3.0 正式版发布后可能失效',
        repairHint: '关注上游发版，等待官方兼容声明',
        upgradeCommand: null,
        exemptCommand: null,
      },
      installedAt: '2026-09-01T08:00:00.000Z',
      publishedAt: null,
      releaseDateSource: null,
      eraTags: [{ id: 'rc-risk', label: '0.3 正式版前失效风险', tone: 'warn' }],
      toolErrorCount: 0,
      toolErrorRate: null,
      highFriction: false,
    },
  ]
  return report
}

function jsonResponse(payload) {
  return { ok: true, status: 200, json: async () => payload }
}

/** A host-side failure envelope (the client reads data.code / data.error). */
function errorResponse(code, message, status = 409) {
  return { ok: false, status, json: async () => ({ ok: false, code, error: message }) }
}

/**
 * A host-stage rejection mock (C-01): DSH WebServer answers plain text for an
 * unauthenticated/forbidden request. Real fetch exposes text(); a throwing json()
 * mimics the review reproduction where response.json() fails first.
 */
function plainTextErrorResponse(status, text, { jsonOnly = false } = {}) {
  if (jsonOnly) {
    return { ok: false, status, json: async () => { throw new SyntaxError('Unexpected token') } }
  }
  return {
    ok: false,
    status,
    text: async () => text,
    json: async () => { throw new SyntaxError('Unexpected token') },
  }
}

/**
 * One plugin that needs an upgrade, used to exercise the three upgrade branches:
 * installation bundle / built-in one-click upgrade / legacy terminal command.
 */
function createUpgradeReport(generatedAt, {
  canDirectUpgrade = true,
  installationBundle = false,
  upgradeCommand = 'dsh plugin update dsh-ops --profile work',
  exemptCommand = null,
} = {}) {
  const report = createSampleReport(generatedAt, 1)
  report.summary.canDirectUpgrade = canDirectUpgrade
  report.summary.compatIssueCount = 1
  report.summary.idleHeavyPlugins = 0
  report.summary.idleHeavyTools = 0
  report.summary.idleHeavyTokens = 0
  report.summary.reduciblePercent = 0
  report.plugins = [
    {
      entryId: 'demo-ops',
      name: 'dsh-ops',
      version: '0.5.7',
      description: '与当前 DSH 不兼容、需要升级的插件',
      enabled: true,
      configuredEnabled: true,
      pendingRestart: false,
      canToggle: true,
      protected: false,
      status: 'active-heavy',
      alwaysLoadedTools: 2,
      deferredTools: 0,
      alwaysLoadedTokens: 100,
      used30d: 6,
      tools: [],
      compat: {
        status: 'load-failed',
        layer: 'runtime',
        installationBundle,
        reason: 'engines.dsh 要求 >=0.3.0 <0.4.0，不满足当前 DSH 0.3.0-rc.1',
        repairHint: '升级到声明支持 DSH 0.3 的版本，或直接停用该插件',
        upgradeCommand,
        exemptCommand,
      },
      installedAt: '2026-01-05T10:00:00.000Z',
      publishedAt: null,
      releaseDateSource: null,
      eraTags: [],
      toolErrorCount: 0,
      toolErrorRate: null,
      highFriction: false,
    },
  ]
  return report
}

/**
 * Load client.js inside a sandbox.
 * quickCheckInstant shortens the 1200ms auto-quick-check delay so most tests stay fast.
 */
function loadClient({ storageMap = new Map(), fetchImpl, quickCheckInstant = false, githubStarsInstant = false, slotsOptions = {}, ctxExtras = {} } = {}) {
  const harness = createReactHarness()
  let PageComponent = null
  let IconComponent = null
  const clipboardCalls = []
  const documentListeners = new Map()
  const registrations = []
  const slotSubscribers = new Map()
  const localStorage = {
    getItem(key) {
      return storageMap.has(key) ? storageMap.get(key) : null
    },
    setItem(key, value) {
      storageMap.set(key, String(value))
    },
    removeItem(key) {
      storageMap.delete(key)
    },
  }
  const sandbox = {
    window: null,
    document: {
      head: { appendChild() {} },
      querySelector() { return null },
      addEventListener(type, handler) {
        if (typeof handler !== 'function') return
        if (!documentListeners.has(type)) documentListeners.set(type, [])
        const list = documentListeners.get(type)
        if (list.indexOf(handler) === -1) list.push(handler)
      },
      removeEventListener(type, handler) {
        const list = documentListeners.get(type)
        if (!list) return
        const index = list.indexOf(handler)
        if (index !== -1) list.splice(index, 1)
      },
      createElement() { return { setAttribute() {}, textContent: '' } },
    },
    fetch: fetchImpl,
    navigator: {
      clipboard: {
        writeText: async (text) => { clipboardCalls.push(text) },
      },
    },
    console,
    setTimeout(fn, delay) {
      // quickCheckInstant 只压缩「开机快检」的启动延迟（1200ms），让相关用例不必空等 1.2 秒。
      // 其余面向用户的确认/复核定时器（复制确认 2.2s / 3s、热重载复核 2.5s / 5.5s）必须保持真实时长：
      // 一旦被压成 0ms，「已复制 ✓」这类瞬时确认态会在断言前就被清掉，
      // 测的就不是客户端行为了，而是沙箱的假象。
      if (githubStarsInstant && delay === GITHUB_STARS_DELAY_MS) return setTimeout(fn, 0)
      return setTimeout(fn, quickCheckInstant && delay === QUICK_CHECK_DELAY_MS ? 0 : delay)
    },
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Intl,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
    Set,
    Promise,
    URL,
  }
  sandbox.window = sandbox
  sandbox.localStorage = localStorage
  sandbox.__documentListeners = documentListeners
  sandbox.__ModuleLoader__ = {
    load({ factory }) {
      const plugin = factory(() => harness.React)
      plugin.apply({
        ...ctxExtras,
        slots: {
          inject(slot, cb) {
            if (typeof slotsOptions.inject === 'function') return slotsOptions.inject(slot, cb)
            cb()
            return () => {}
          },
          register(meta, component) {
            registrations.push({ meta, component })
            if (slotsOptions.rejectChildren === true && meta && meta.children) {
              throw new Error('Host does not support children slot declarations')
            }
            if (typeof slotsOptions.register === 'function') return slotsOptions.register(meta, component)
            if (meta && meta.name === 'main') PageComponent = component
            if (meta && meta.name === 'sidebar.panellist') IconComponent = component
            return () => {}
          },
          entriesOfSlot(slot) {
            if (typeof slotsOptions.entriesOfSlot === 'function') return slotsOptions.entriesOfSlot(slot)
            return []
          },
          subscribe(slot, cb) {
            if (typeof slotsOptions.subscribe === 'function') return slotsOptions.subscribe(slot, cb)
            if (typeof cb !== 'function') return () => {}
            if (!slotSubscribers.has(slot)) slotSubscribers.set(slot, [])
            const list = slotSubscribers.get(slot)
            list.push(cb)
            return () => {
              const index = list.indexOf(cb)
              if (index !== -1) list.splice(index, 1)
            }
          },
        },
      })
    },
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox)
  assert.equal(typeof PageComponent, 'function', 'client.js must register the main Page component')
  assert.equal(typeof IconComponent, 'function', 'client.js must register the sidebar icon component')
  const emitSlotChange = (slot) => {
    const list = slotSubscribers.get(slot)
    if (!list) return
    for (const cb of list.slice()) cb()
  }
  return { harness, PageComponent, IconComponent, storageMap, clipboardCalls, sandbox, documentListeners, registrations, slotSubscribers, emitSlotChange }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/** Extract the stylesheet text client.js injects (the STYLE_TEXT template literal). */
function extractStyleText(source) {
  const marker = 'var STYLE_TEXT = `'
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, 'client.js must declare STYLE_TEXT')
  const from = start + marker.length
  const end = source.indexOf('`', from)
  assert.notEqual(end, -1, 'STYLE_TEXT must be a closed template literal')
  return source.slice(from, end)
}

/**
 * Return the declaration block of one CSS rule, or null when the rule is missing.
 * 主题变量以 `${THEME_VARS}` 模板插值内联在规则里，插值自带花括号；
 * 找规则结束位置时必须整段跳过插值，否则会把插值的 `}` 当成规则闭合。
 */
function ruleDeclarations(css, selector) {
  const index = css.indexOf(selector + '{')
  if (index === -1) return null
  const start = index + selector.length + 1
  let cursor = start
  while (cursor < css.length) {
    const close = css.indexOf('}', cursor)
    if (close === -1) return null
    const interpolation = css.indexOf('${', cursor)
    if (interpolation !== -1 && interpolation < close) {
      const interpolationEnd = css.indexOf('}', interpolation)
      if (interpolationEnd === -1) return null
      cursor = interpolationEnd + 1
      continue
    }
    return css.slice(start, close)
  }
  return null
}


// ===== 冲突与重合（v0.4）=====

/** 带冲突与重合分组的体检报告：工具撞名、原生能力重合（内置未开启）、同类多装、高频保留。 */
function createOverlapReport(generatedAt) {
  const report = createSampleReport(generatedAt, 7)
  report.summary.idleHeavyPlugins = 3
  report.summary.idleHeavyTools = 9
  report.summary.idleHeavyTokens = 2340
  report.summary.reduciblePercent = 42
  report.summary.compatIssueCount = 0
  report.summary.overlapPluginCount = 7
  report.summary.overlapGroupCount = 4
  report.summary.toolConflictCount = 1
  report.summary.nativeOverlapCount = 1
  report.summary.peerOverlapCount = 2
  report.summary.overlapReducibleTokens = 1980

  function plugin(entryId, name, usage, tokens, tools) {
    return {
      entryId,
      name,
      version: '1.0.0',
      description: '演示用插件',
      enabled: true,
      configuredEnabled: true,
      pendingRestart: false,
      canToggle: true,
      protected: false,
      status: usage === 0 ? 'idle-heavy' : 'active-heavy',
      alwaysLoadedTools: tools,
      deferredTools: 0,
      alwaysLoadedTokens: tokens,
      used30d: usage,
      tools: [],
      overlaps: [],
    }
  }

  const legacyWeb = plugin('demo-legacy-web', 'dsh-demo-legacy-web', 3, 540, 3)
  const webFetcher = plugin('demo-web-fetcher', 'dsh-demo-web-fetcher', 0, 360, 2)
  const cua = plugin('demo-cua', 'dsh-demo-cua', 0, 760, 4)
  const memoryVault = plugin('demo-memory-vault', 'dsh-demo-memory-vault', 42, 1800, 6)
  const memoryHub = plugin('demo-memory-hub', 'dsh-demo-memory-hub', 0, 1620, 5)
  const gitFlow = plugin('demo-git-flow', 'dsh-demo-git-flow', 42, 1240, 6)
  const gitButler = plugin('demo-git-butler', 'dsh-demo-git-butler', 28, 830, 4)

  legacyWeb.overlaps = [{
    id: 'tool-conflict:web-search-fetch',
    kind: 'tool-conflict',
    severity: 'high',
    domainId: 'web-search-fetch',
    domainLabel: '联网搜索与网页抓取',
    title: '与 dsh-demo-web-fetcher 撞名同一工具 web_search',
    reason: '两个插件注册了同名工具 web_search，运行时只会真正生效一个。',
    matchedFeatures: ['web_search', '网页抓取'],
    keepWhen: '若依赖特定付费搜索引擎配额，可继续保留。',
    verdict: 'review',
    nativeTarget: null,
    peer: { entryId: 'demo-web-fetcher', name: 'dsh-demo-web-fetcher', official: false, unattributed: false, enabled: true, pendingSleep: false, used30d: 0, alwaysLoadedTokens: 360, alwaysLoadedTools: 2, toolErrorRate: 0, highFriction: false },
    conflictingTools: ['web_search'],
    extraTokens: 360,
    deferredOnly: false,
  }]
  webFetcher.overlaps = [{
    id: 'tool-conflict:web-search-fetch',
    kind: 'tool-conflict',
    severity: 'high',
    domainId: 'web-search-fetch',
    domainLabel: '联网搜索与网页抓取',
    title: '与 dsh-demo-legacy-web 撞名同一工具 web_search',
    reason: '两个插件注册了同名工具 web_search，运行时只会真正生效一个。',
    matchedFeatures: ['web_search', '联网搜索'],
    keepWhen: '若依赖特定付费搜索引擎配额，可继续保留。',
    verdict: 'likely-redundant',
    nativeTarget: null,
    peer: { entryId: 'demo-legacy-web', name: 'dsh-demo-legacy-web', official: false, unattributed: false, enabled: true, pendingSleep: false, used30d: 3, alwaysLoadedTokens: 540, alwaysLoadedTools: 3, toolErrorRate: 0, highFriction: false },
    conflictingTools: ['web_search'],
    extraTokens: 0,
    deferredOnly: false,
  }]
  cua.overlaps = [{
    id: 'native:computer-use',
    kind: 'native-overlap',
    severity: 'medium',
    domainId: 'computer-use',
    domainLabel: '桌面 GUI 操控',
    title: '与基模及 DSH 0.3 原生 Computer Use 功能重合',
    reason: '功能介绍与工具说明均用于桌面截屏、点击与键鼠自动化。',
    matchedFeatures: ['截屏', 'GUI 点击'],
    keepWhen: '若依赖精确坐标级操作，可继续保留。',
    verdict: 'likely-redundant',
    nativeTarget: { provider: 'dsh', label: 'DeepSeek-V4.1-Flash-1214 + DSH 0.3 内置 Computer Use', enabledInHost: false, note: 'DSH 0.3 已内置，当前未开启，开启后可替代' },
    peer: null,
    conflictingTools: [],
    extraTokens: 760,
    deferredOnly: false,
  }]

  report.plugins = [legacyWeb, webFetcher, cua, memoryVault, memoryHub, gitFlow, gitButler]
  report.overlapGroups = [
    {
      id: 'group:tool-conflict:web-search-fetch',
      kind: 'tool-conflict',
      severity: 'high',
      domainId: 'web-search-fetch',
      domainLabel: '联网搜索与网页抓取',
      title: '联网搜索与网页抓取 · 工具撞名（2 个）',
      summary: '两个插件注册了同名工具 web_search，运行时只会真正生效一个。',
      matchedFeatures: ['web_search', '网页抓取'],
      keepWhen: '若依赖特定付费搜索引擎配额，可继续保留。',
      nativeTarget: null,
      primaryEntryId: 'demo-legacy-web',
      primaryLabel: 'dsh-demo-legacy-web',
      redundantEntryIds: ['demo-web-fetcher'],
      reducibleTokens: 360,
      reducibleTools: 2,
      members: [
        { entryId: 'demo-legacy-web', name: 'dsh-demo-legacy-web', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: true, verdict: 'review', used30d: 3, alwaysLoadedTokens: 540, alwaysLoadedTools: 3, deferredTools: 0, toolErrorRate: 0, highFriction: false, description: '实时联网搜索并抓取网页正文。', matchedFeatures: ['web_search', '网页抓取'] },
        { entryId: 'demo-web-fetcher', name: 'dsh-demo-web-fetcher', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: false, verdict: 'likely-redundant', used30d: 0, alwaysLoadedTokens: 360, alwaysLoadedTools: 2, deferredTools: 0, toolErrorRate: 0, highFriction: false, description: '联网抓取网页正文并返回摘要。', matchedFeatures: ['web_search', '联网搜索'] },
      ],
    },
    {
      id: 'group:native-overlap:computer-use',
      kind: 'native-overlap',
      severity: 'medium',
      domainId: 'computer-use',
      domainLabel: '桌面 GUI 操控',
      title: '桌面 GUI 自动化 · 与基模及 DSH 0.3 原生能力重合',
      summary: '该插件用于截屏、点击与键鼠自动化，与 DSH 0.3 内置的 Computer Use 功能重合。',
      matchedFeatures: ['截屏', 'GUI 点击', '键鼠自动化'],
      keepWhen: '若依赖精确坐标级操作，可继续保留。',
      nativeTarget: { provider: 'dsh', label: 'DeepSeek-V4.1-Flash-1214 + DSH 0.3 内置 Computer Use', enabledInHost: false, note: 'DSH 0.3 已内置，当前未开启，开启后可替代' },
      primaryEntryId: 'demo-cua',
      primaryLabel: 'dsh-demo-cua',
      redundantEntryIds: [],
      reducibleTokens: 0,
      reducibleTools: 0,
      members: [
        { entryId: 'demo-cua', name: 'dsh-demo-cua', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: true, verdict: 'primary', used30d: null, alwaysLoadedTokens: 0, alwaysLoadedTools: 0, deferredTools: 4, toolErrorRate: 0, highFriction: false, description: '截取桌面屏幕并点击 GUI 元素（按需延迟加载）。', matchedFeatures: ['截屏', 'GUI 点击', '键鼠自动化'] },
      ],
    },
    {
      id: 'group:peer-overlap:memory-knowledge',
      kind: 'peer-overlap',
      severity: 'medium',
      domainId: 'memory-knowledge',
      domainLabel: '长期记忆与知识库',
      title: '长期记忆与知识库 · 功能重合（2 个）',
      summary: '两个插件功能介绍高度相似，同时启用会造成重复召回；保留主将后预计每轮可省 1,620 Token。',
      matchedFeatures: ['长期记忆', '知识库', '语义召回'],
      keepWhen: '若对应不同的记忆后端，可以同时保留。',
      nativeTarget: null,
      primaryEntryId: 'demo-memory-vault',
      primaryLabel: 'dsh-demo-memory-vault',
      redundantEntryIds: ['demo-memory-hub'],
      reducibleTokens: 1620,
      reducibleTools: 5,
      members: [
        { entryId: 'demo-memory-vault', name: 'dsh-demo-memory-vault', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: true, verdict: 'active-keep', used30d: 42, alwaysLoadedTokens: 1800, alwaysLoadedTools: 6, deferredTools: 0, toolErrorRate: 0, highFriction: false, description: '长期记忆与知识库语义召回。', matchedFeatures: ['长期记忆', '语义召回'] },
        { entryId: 'demo-memory-hub', name: 'dsh-demo-memory-hub', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: false, verdict: 'likely-redundant', used30d: 0, alwaysLoadedTokens: 1620, alwaysLoadedTools: 5, deferredTools: 0, toolErrorRate: 0, highFriction: false, description: '长期记忆与知识库检索。', matchedFeatures: ['长期记忆', '知识库'] },
      ],
    },
    {
      id: 'group:peer-overlap:git-vcs',
      kind: 'peer-overlap',
      severity: 'info',
      domainId: 'git-vcs',
      domainLabel: 'Git 与代码托管',
      title: 'Git 与代码托管 · 同类功能多装（2 个）',
      summary: '两个插件都提供 Git 提交与 PR 操作；两者近 30 天都在高频使用。',
      matchedFeatures: ['Git 提交', 'PR'],
      keepWhen: '两者都在高频使用，请先人工核对职责边界。',
      nativeTarget: null,
      primaryEntryId: 'demo-git-flow',
      primaryLabel: 'dsh-demo-git-flow',
      redundantEntryIds: [],
      reducibleTokens: 0,
      reducibleTools: 0,
      members: [
        { entryId: 'demo-git-flow', name: 'dsh-demo-git-flow', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: true, verdict: 'active-keep', used30d: 42, alwaysLoadedTokens: 1240, alwaysLoadedTools: 6, deferredTools: 0, toolErrorRate: 0, highFriction: false, description: 'Git 分支、提交与 PR 操作。', matchedFeatures: ['Git 提交', 'PR'] },
        { entryId: 'demo-git-butler', name: 'dsh-demo-git-butler', official: false, unattributed: false, protected: false, userProtected: false, canToggle: true, enabled: true, pendingSleep: false, isPrimary: false, verdict: 'active-keep', used30d: 28, alwaysLoadedTokens: 830, alwaysLoadedTools: 4, deferredTools: 0, toolErrorRate: 0, highFriction: false, description: 'Git 提交历史检索与 PR 评审提醒。', matchedFeatures: ['Git 提交', 'PR'] },
      ],
    },
  ]
  return report
}

// ===== 任务单 18 · 3 层应用工作台：一级视图导航 =====

/** 点击顶栏一级视图导航，切到指定的一级视图（overview / slim / overlaps / compat / all）。 */
function openView(inst, viewId) {
  const tab = findOne(inst.tree, (node) => node.props && node.props.id === 'ps-viewtab-' + viewId)
  assert.ok(tab, 'the ' + viewId + ' view tab must exist')
  tab.props.onClick()
  return tab
}

/** 总览入口卡：className 形如 'ps-entrycard' 或 'ps-entrycard ps-entrycard-ok'。 */
function isEntryCard(node) {
  if (!node || !node.props) return false
  const name = String(node.props.className || '')
  return name === 'ps-entrycard' || name.indexOf('ps-entrycard ') === 0
}

/** 当前处于哪个一级视图（返回 overview / slim / overlaps / compat / all）。 */
function currentViewId(tree) {
  const tabs = findAll(tree, (node) => node.type === 'button' && node.props && typeof node.props.id === 'string' && node.props.id.indexOf('ps-viewtab-') === 0)
  const selected = tabs.filter((tab) => tab.props['aria-selected'] === 'true')
  return selected.length ? selected[0].props.id.slice('ps-viewtab-'.length) : ''
}

/** 把挂载好的面板切到「功能重合」视图。 */
function openOverlapsTab(inst) {
  return openView(inst, 'overlaps')
}

test('client.js: first open does not auto-scan; manual click scans, caches, and shows elapsed time', async (t) => {
  const storageMap = new Map()
  const calls = []
  const nowIso = new Date().toISOString()
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      assert.ok(isReportUrl(url), 'report request must hit /api/plugin-slim/report (intensity query allowed)')
      return jsonResponse(createSampleReport(nowIso, 3))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  assert.equal(calls.length, 0, 'first open must not automatically call /report')
  const idleText = collectText(inst.tree)
  assert.match(idleText, /按需体检/)
  assert.match(idleText, /开始体检/)

  const startButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('开始体检'))
  assert.ok(startButtons.length >= 1, 'should render 开始体检 button')
  startButtons[0].props.onClick()
  await tick(10)

  assert.equal(calls.filter((url) => isReportUrl(url)).length, 1, 'clicking 开始体检 should call /report once')
  assert.ok(storageMap.has(STORAGE_KEY), 'report should be persisted in localStorage')
  const loadedText = collectText(inst.tree)
  assert.match(loadedText, /上次体检：刚刚/)
  assert.match(loadedText, /重新体检/)
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /dsh-demo-idle/, 'the 全部插件 view must list every scanned plugin')

  inst.unmount()
  const inst2 = harness.mount(PageComponent)
  t.after(() => inst2.unmount())
  assert.equal(calls.filter((url) => isReportUrl(url)).length, 1, 'reopening panel must not auto-rescan')
  openView(inst2, 'all')
  assert.match(collectText(inst2.tree), /dsh-demo-idle/)
})

test('client.js: fresh reload restores report from localStorage and shows elapsed minutes until manual rescan', async (t) => {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000 - 5000).toISOString()
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createSampleReport(fiveMinutesAgo, 4))],
  ])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createSampleReport(new Date().toISOString(), 7))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  assert.equal(calls.length, 0, 'reopen from localStorage must not auto-rescan')
  const restoredText = collectText(inst.tree)
  assert.match(restoredText, /上次体检：5 分钟前/)
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /已扫描 4 个插件/)

  const refreshButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重新体检'))
  assert.equal(refreshButtons.length, 1)
  refreshButtons[0].props.onClick()
  await tick(10)

  assert.equal(calls.filter((url) => isReportUrl(url)).length, 1)
  const refreshedText = collectText(inst.tree)
  assert.match(refreshedText, /上次体检：刚刚/)
  assert.match(refreshedText, /已扫描 7 个插件/)
  const stored = JSON.parse(storageMap.get(STORAGE_KEY))
  assert.equal(stored.summary.totalPlugins, 7)
})

test('client.js: idle screen has single 开始体检 CTA and safe GitHub Star/Feedback links', (t) => {
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    fetchImpl: async () => {
      throw new Error('should not fetch on idle mount')
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  const startButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('开始体检'))
  assert.equal(startButtons.length, 1, 'idle screen should have exactly one 开始体检 button (no duplicate in header)')

  const links = findAll(inst.tree, (node) => node.type === 'a')
  const starLink = links.find((node) => node.props && node.props.className === 'ps-starbtn')
  const feedbackLink = links.find((node) => node.props && node.props.className === 'ps-feedbackbtn')
  assert.ok(starLink, 'header should render ps-starbtn link')
  assert.equal(starLink.props.href, 'https://github.com/fanyingnie2163663/dsh-plugin-slim')
  assert.equal(starLink.props.target, '_blank')
  assert.equal(starLink.props.rel, 'noopener noreferrer')
  assert.match(collectText(starLink), /求个 Star/)
  assert.match(collectText(starLink), /喜欢轻装/)

  assert.ok(feedbackLink, 'header should render ps-feedbackbtn link')
  assert.equal(feedbackLink.props.href, 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues')
  assert.equal(feedbackLink.props.target, '_blank')
  assert.equal(feedbackLink.props.rel, 'noopener noreferrer')
  assert.match(collectText(feedbackLink), /反馈/)
})

test('client.js: search input debounces filtering by 180ms and clears immediately on 清空搜索', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createSampleReport(new Date().toISOString(), 2))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createSampleReport(new Date().toISOString(), 2))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /dsh-demo-idle/)

  const searchInputs = findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'search')
  assert.equal(searchInputs.length, 1)

  searchInputs[0].props.onChange({ target: { value: 'no-such-plugin' } })
  assert.match(collectText(inst.tree), /dsh-demo-idle/, 'list should stay unfiltered during 180ms debounce window')

  await tick(220)
  const emptyText = collectText(inst.tree)
  assert.match(emptyText, /没找到和「no-such-plugin」匹配的插件/)
  const clearButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('清空搜索'))
  assert.equal(clearButtons.length, 1)

  clearButtons[0].props.onClick()
  assert.match(collectText(inst.tree), /dsh-demo-idle/, '清空搜索 should restore list synchronously')
})

test('client.js: scan button 400ms cooldown blocks rapid double-clicks and resets on failure', async (t) => {
  const calls = []
  let shouldFail = true
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (shouldFail) throw new Error('network down')
      return jsonResponse(createSampleReport(new Date().toISOString(), 2))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  const startButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('开始体检'))
  assert.equal(startButtons.length, 1)

  startButtons[0].props.onClick()
  startButtons[0].props.onClick()
  assert.equal(calls.filter((url) => isReportUrl(url)).length, 1, 'rapid double-click within 400ms must only fire one request')

  await tick(20)
  shouldFail = false
  const retryButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重试'))
  assert.equal(retryButtons.length, 1)
  retryButtons[0].props.onClick()
  await tick(20)
  assert.equal(calls.filter((url) => isReportUrl(url)).length, 2, 'failed scan must release cooldown so immediate retry succeeds')
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /dsh-demo-idle/)
})

test('client.js: sidebar icon runs a delayed auto quick-check and stays silent when everything is healthy', async (t) => {
  const calls = []
  const { harness, IconComponent } = loadClient({
    storageMap: new Map(),
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 0, severity: 'ok' }))
      throw new Error('unexpected request ' + url)
    },
  })

  const inst = harness.mount(IconComponent)
  t.after(() => inst.unmount())

  assert.equal(calls.length, 0, 'quick check must not fire synchronously on mount')
  assert.equal(findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge')).length, 0)

  await tick(1400)

  assert.equal(calls.filter((url) => url === QUICK_CHECK_URL).length, 1, 'quick check must run once after the startup delay')
  assert.equal(calls[0], QUICK_CHECK_URL, 'quick check must use the document-relative API path')
  const badges = findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge'))
  assert.equal(badges.length, 0, 'a healthy quick check must leave the sidebar icon completely silent')
  const pulses = findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconpulse'))
  assert.equal(pulses.length, 0, 'a healthy quick check must not show the pulse halo')
})

test('client.js: sidebar icon shows a red error badge with count and an accessible label', async (t) => {
  const { harness, IconComponent } = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) {
        return jsonResponse(createQuickCheck({
          issueCount: 3,
          severity: 'error',
          items: [{ entryId: 'dsh-ops', name: 'dsh-ops', version: '0.5.7', compatStatus: 'bundle-skipped', reason: '门禁不通过' }],
        }))
      }
      throw new Error('unexpected request ' + url)
    },
  })

  const inst = harness.mount(IconComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const badges = findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge'))
  assert.equal(badges.length, 1, 'anomalies must light up exactly one badge')
  assert.equal(collectText(badges[0]), '3')
  assert.match(String(badges[0].props.className), /ps-iconbadge-error/)

  const pulses = findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconpulse'))
  assert.equal(pulses.length, 1, 'anomalies must add the breathing halo')
  assert.match(String(pulses[0].props.className), /ps-iconpulse-error/)

  const wrapper = findOne(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconwrap'))
  assert.equal(wrapper.props.title, '轻装：发现 3 个插件异常，点击查看')
  assert.equal(wrapper.props['aria-label'], '轻装：发现 3 个插件异常，点击查看')
})

test('client.js: sidebar icon uses an amber badge for warning-only anomalies and caps the count at 9+', async (t) => {
  const { harness, IconComponent } = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 12, severity: 'warn' }))
      throw new Error('unexpected request ' + url)
    },
  })

  const inst = harness.mount(IconComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const badges = findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge'))
  assert.equal(badges.length, 1)
  assert.equal(collectText(badges[0]), '9+')
  assert.match(String(badges[0].props.className), /ps-iconbadge-warn/)
  const wrapper = findOne(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconwrap'))
  assert.equal(wrapper.props['aria-label'], '轻装：发现 12 个插件风险，点击查看')
})

test('client.js: 开机快检 switch persists the choice and clears the sidebar badge when turned off', async (t) => {
  const storageMap = new Map()
  const { harness, PageComponent, IconComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 2, severity: 'error' }))
      return jsonResponse(createSampleReport(new Date().toISOString(), 2))
    },
  })

  const iconInst = harness.mount(IconComponent)
  t.after(() => iconInst.unmount())
  await tick(20)
  assert.equal(findAll(iconInst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge')).length, 1)

  const pageInst = harness.mount(PageComponent)
  t.after(() => pageInst.unmount())

  const switches = findAll(pageInst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '开机自动快检')
  assert.equal(switches.length, 1, 'header must expose a 开机快检 switch')
  assert.equal(switches[0].props.checked, true, 'auto quick check is on by default')

  switches[0].props.onChange({ target: { checked: false } })
  assert.equal(storageMap.get(AUTO_QUICK_CHECK_KEY), 'off', 'the switch must persist immediately')
  assert.equal(findAll(iconInst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge')).length, 0, 'turning the switch off must clear the sidebar badge')
})

test('client.js: 核对代际 moved into the cockpit, the header no longer carries the old 核对发布日期 button', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createSampleReport(new Date().toISOString(), 2))],
  ])
  const calls = []
  let releaseCalls = 0
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === RELEASE_URL) {
        releaseCalls += 1
        return jsonResponse({
          ok: true,
          checkedAt: new Date().toISOString(),
          resolvedCount: 4,
          cachedCount: 2,
          failedCount: 0,
          warnings: [],
          report: createSampleReport(new Date().toISOString(), 6),
        })
      }
      return jsonResponse(createSampleReport(new Date().toISOString(), 2))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const header = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-appbar')
  assert.ok(header, 'the app bar must be rendered')
  assert.equal(
    findAll(header, (node) => node.type === 'button' && collectText(node).includes('核对发布日期')).length,
    0,
    'the header must not carry the old 核对发布日期 button any more (总规格 §3.1)',
  )
  assert.equal(
    findAll(header, (node) => node.type === 'button' && collectText(node).includes('核对代际')).length,
    0,
    '核对代际 must live in the cockpit, never in the header',
  )

  const buttons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('核对代际'))
  assert.equal(buttons.length, 1, 'the cockpit must expose exactly one 核对代际 button')
  buttons[0].props.onClick()

  assert.match(collectText(inst.tree), /核对中…/, 'the button must show a loading state while checking')

  await tick(20)
  assert.equal(releaseCalls, 1, 'the button must POST api/plugin-slim/check-releases exactly once')
  const releaseCall = calls.find((call) => call.url === RELEASE_URL)
  assert.equal(releaseCall.options.method, 'POST')
  assert.equal(JSON.parse(releaseCall.options.body).intensity, 'standard', '检查更新（非重查）必须携带当前体检强度')
  assert.equal(JSON.parse(releaseCall.options.body).force, undefined)
  assert.match(collectText(inst.tree), /已核对 6 个插件的 npm 发布日期，已永久缓存/)
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /已扫描 6 个插件/, 'the refreshed report must be applied')
})

test('client.js: DSH upgrade banner is rendered on the first screen when the runtime version changed', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createIssueReport(new Date().toISOString()))],
    [RUNTIME_VERSION_KEY, '0.2.2-rc.5'],
  ])
  const { harness, PageComponent, IconComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) {
        return jsonResponse(createQuickCheck({
          issueCount: 2,
          severity: 'error',
          items: [
            { entryId: 'demo-bundle', name: 'dsh-ops', version: '0.5.7', compatStatus: 'bundle-skipped', reason: '门禁跳过' },
            { entryId: 'demo-rc', name: 'dsh-rc-risk', version: '1.0.0', compatStatus: 'rc-risk', reason: '正式版风险' },
          ],
        }))
      }
      return jsonResponse(createIssueReport(new Date().toISOString()))
    },
  })

  const iconInst = harness.mount(IconComponent)
  t.after(() => iconInst.unmount())
  await tick(20)

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const banner = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-upgrade')
  assert.ok(banner, 'an upgrade banner must be rendered')
  const bannerText = collectText(banner)
  assert.match(bannerText, /检测到 DSH 已升级/)
  assert.match(bannerText, /0\.2\.2-rc\.5/)
  assert.match(bannerText, /0\.3\.0-rc\.1/)
  assert.match(bannerText, /dsh-ops/, 'the banner must summarise the failing plugins')
  assert.match(bannerText, /门禁跳过/)
  assert.match(bannerText, /0\.3 正式版风险/)
  assert.match(bannerText, /发现 2 个插件/)

  const root = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-root')
  assert.ok(root, 'the panel root must be rendered')
  const rootKids = root.props.children.filter(Boolean)
  assert.equal(rootKids[0].props.className, 'ps-shell-top', 'the shell top zone must be the first block of the panel')
  const bodyInner = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-shell-body-inner')
  assert.ok(bodyInner, 'the scrolling body zone must be rendered')
  assert.equal(bodyInner.props.children[0].props.className, 'ps-upgrade', 'the banner must be the first content block of the shell body')
})

test('client.js: 需排查 filter counts and isolates plugins that need attention', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createIssueReport(new Date().toISOString()))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createIssueReport(new Date().toISOString()))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const compatTab = findOne(inst.tree, (node) => node.props && node.props.id === 'ps-viewtab-compat')
  assert.ok(compatTab, 'the view nav must expose a 兼容排查 tab')
  assert.match(collectText(compatTab), /兼容排查/)
  assert.match(collectText(compatTab), /2/, 'the 兼容排查 tab must show the anomaly count')
  assert.equal(compatTab.props.id, 'ps-viewtab-compat', 'the 兼容排查 tab must keep its own marker')

  openView(inst, 'all')
  const allText = collectText(inst.tree)
  assert.match(allText, /dsh-demo-ok/)
  assert.match(allText, /dsh-ops/)

  openView(inst, 'compat')
  const filteredText = collectText(inst.tree)
  assert.match(filteredText, /待排查 2 个/, 'the 兼容排查 view must show the pending count')
  assert.match(filteredText, /dsh-ops/, 'issue plugins must stay visible')
  assert.match(filteredText, /dsh-rc-risk/)
  assert.doesNotMatch(filteredText, /dsh-demo-ok/, 'healthy plugins must be filtered out by 兼容排查')
})

test('client.js: plugin cards show version, honest date source, era tags, compat badges and error rate', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createIssueReport(new Date().toISOString()))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createIssueReport(new Date().toISOString()))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')

  const text = collectText(inst.tree)
  assert.match(text, /v0\.5\.7/, 'the card must show the plugin version')
  assert.match(text, /发布于 2025-01-08/, 'npm verified plugins must show the real publish date')
  assert.match(text, /安装于 2026-03-05/, 'plugins without a verified publish date must honestly show the install date')
  assert.doesNotMatch(text, /发布于 2026-03-05/, 'the install date must never be presented as a publish date')

  assert.match(text, /门禁跳过/, 'the compat badge must be distinct from 已休眠')
  assert.match(text, /0\.3 正式版风险/)
  assert.match(text, /高报错摩擦/)
  assert.match(text, /发布于 V4\.1 原生套件前/, 'era tags must be rendered')
  assert.match(text, /发布于 V4 时代前/)
  assert.match(text, /报错 5 次/, 'the error count must be visible')
  assert.match(text, /报错率 42%/, 'the error rate must be visible')
})

test('client.js: 日期口径按 UTC 取日历日，负时区下 2025-01-08 不会早一天，空值/非法值返回空串', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(typeof T.formatDateOnly, 'function', 'formatDateOnly 必须作为纯函数导出以便单测')
  assert.equal(T.formatDateOnly('2025-01-08T00:00:00.000Z'), '2025-01-08', 'UTC 零点必须显示为当天，不能因负时区回退到 01-07')
  assert.equal(T.formatDateOnly('2025-01-08T23:30:00.000-08:00'), '2025-01-09', '带偏移的时间戳按 UTC 日历日展示，与排序口径一致')
  assert.equal(T.formatDateOnly(''), '')
  assert.equal(T.formatDateOnly(null), '')
  assert.equal(T.formatDateOnly(undefined), '')
  assert.equal(T.formatDateOnly('not-a-date'), '')
})

test('client.js: diagnosis area explains the reason and keeps every upgrade entry away from installation-bundle plugins', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createIssueReport(new Date().toISOString()))],
  ])
  const { harness, PageComponent, clipboardCalls } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createIssueReport(new Date().toISOString()))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.ok(diag, 'an issue card must render a diagnosis area')
  const diagText = collectText(diag)
  assert.match(diagText, /engines\.dsh 要求/, 'the diagnosis must show the failure reason')
  assert.match(diagText, /修复建议/, 'the diagnosis must show the repair hint')
  assert.match(diagText, /安装包内置，建议直接停用/, 'installation bundle plugins must be called out')

  const copyButtons = findAll(diag, (node) => node.type === 'button' && collectText(node).includes('一键复制升级命令'))
  assert.equal(copyButtons.length, 0, 'installation bundle plugins must never offer the upgrade command copy button')
  assert.equal(findAll(diag, (node) => node.type === 'button' && collectText(node) === '一键升级').length, 0, 'installation bundle plugins must never offer a one-click upgrade')
  assert.doesNotMatch(diagText, /npm i -g dsh-ops@latest/, 'the upgrade command box must not be rendered for installation bundle plugins')
  assert.deepEqual(clipboardCalls, [], 'nothing may be copied without an explicit click')

  const exempt = findOne(diag, (node) => node.props && node.props.className === 'ps-diag-exempt')
  assert.ok(exempt, 'the exempt command must be folded away, never recommended by default')
  assert.equal(exempt.props.open, undefined)
  assert.match(collectText(exempt), /风险豁免/)
  assert.match(collectText(exempt), /风险提示/)
  assert.match(collectText(exempt), /dsh compat exempt dsh-ops/)
})

test('client.js: sidebar badge refreshes after a panel re-checkup and disappears when issues are cleared', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createSampleReport(new Date().toISOString(), 2))],
  ])
  let quickCheckCount = 0
  const { harness, PageComponent, IconComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) {
        quickCheckCount += 1
        return quickCheckCount === 1
          ? jsonResponse(createQuickCheck({ issueCount: 3, severity: 'error' }))
          : jsonResponse(createQuickCheck({ issueCount: 0, severity: 'ok' }))
      }
      return jsonResponse(createSampleReport(new Date().toISOString(), 2))
    },
  })

  const iconInst = harness.mount(IconComponent)
  t.after(() => iconInst.unmount())
  await tick(20)
  assert.equal(findAll(iconInst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge')).length, 1)

  const pageInst = harness.mount(PageComponent)
  t.after(() => pageInst.unmount())
  const refreshButtons = findAll(pageInst.tree, (node) => node.type === 'button' && collectText(node).includes('重新体检'))
  refreshButtons[0].props.onClick()
  await tick(20)

  assert.ok(quickCheckCount >= 2, 'a re-checkup must refresh the quick check')
  assert.equal(findAll(iconInst.tree, (node) => node.props && String(node.props.className || '').includes('ps-iconbadge')).length, 0, 'the badge must disappear once the anomalies are cleared')
})

test('client.js: canDirectUpgrade=true renders 一键升级, POSTs api/plugin-slim/upgrade and refreshes the report', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))],
  ])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) {
        const upgraded = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
        upgraded.plugins[0].version = '0.6.0'
        upgraded.plugins[0].compat.status = 'ok'
        upgraded.plugins[0].compat.upgradeCommand = null
        return jsonResponse({
          ok: true,
          entryId: 'demo-ops',
          name: 'dsh-ops',
          from: '0.5.7',
          to: '0.6.0',
          hint: '已由 DSH 官方插件管理器完成升级并热应用。',
          report: upgraded,
        })
      }
      return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
  assert.equal(upgradeButtons.length, 1, 'a host with a built-in upgrade service must render exactly one 一键升级 button')
  assert.equal(upgradeButtons[0].props.disabled, false)
  assert.equal(
    findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('一键复制升级命令')).length,
    0,
    'the one-click upgrade branch must not also offer the terminal command copy button',
  )

  upgradeButtons[0].props.onClick()

  const loadingButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '升级中…')
  assert.equal(loadingButtons.length, 1, 'the upgrade button must show 升级中… while the request is in flight')
  assert.equal(loadingButtons[0].props.disabled, true, 'the upgrade button must be disabled while upgrading')

  await tick(20)

  const upgradeCall = calls.find((call) => call.url === UPGRADE_URL)
  assert.ok(upgradeCall, 'the one-click upgrade must POST api/plugin-slim/upgrade')
  assert.equal(upgradeCall.options.method, 'POST')
  assert.equal(upgradeCall.options.body, JSON.stringify({ entryId: 'demo-ops', intensity: 'standard' }), 'the upgrade request must carry the plugin entryId and current intensity')

  const text = collectText(inst.tree)
  assert.match(text, /已将 dsh-ops 从 v0\.5\.7 升级到 v0\.6\.0/, 'a success banner must state the version change')
  assert.match(text, /已由 DSH 官方插件管理器完成升级并热应用/, 'the success banner must show the host hint')
  assert.equal(
    findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级').length,
    0,
    'the refreshed report must replace the card and drop the upgrade entry',
  )

  const upgradeIndex = calls.findIndex((call) => call.url === UPGRADE_URL)
  const quickIndex = calls.findIndex((call) => call.url === QUICK_CHECK_URL)
  assert.ok(quickIndex > upgradeIndex, 'the quick check must re-run after the upgrade so the sidebar badge clears')
})

test('client.js: canDirectUpgrade=false keeps the terminal command, the copy button and the floating explanation popover', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: false }))],
  ])
  const { harness, PageComponent, clipboardCalls } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: false }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.ok(diag, 'an issue card must render a diagnosis area')
  assert.equal(
    findAll(diag, (node) => node.type === 'button' && collectText(node) === '一键升级').length,
    0,
    'an old DSH must never offer the one-click upgrade',
  )

  const commands = findAll(diag, (node) => node.props && node.props.className === 'ps-diag-cmd')
  assert.equal(commands.length, 1, 'the fallback must keep the official terminal command visible')
  assert.equal(collectText(commands[0]), 'dsh plugin update dsh-ops --profile work')

  const copyButtons = findAll(diag, (node) => node.type === 'button' && collectText(node).includes('一键复制升级命令'))
  assert.equal(copyButtons.length, 1, 'the fallback must keep the one-click copy button')
  copyButtons[0].props.onClick()
  await tick(5)
  assert.deepEqual(clipboardCalls, ['dsh plugin update dsh-ops --profile work'], 'the copy button must copy the official terminal command')

  const tipTriggers = findAll(diag, (node) => node.type === 'button' && collectText(node).includes('为什么只能复制？'))
  assert.equal(tipTriggers.length, 1, 'the fallback must explain why it can only copy')
  const tip = findOne(diag, (node) => node.props && node.props.className === 'ps-tip-pop')
  assert.ok(tip, 'the explanation popover must be rendered next to the copy button')
  assert.equal(tip.props.role, 'tooltip')
  assert.equal(tipTriggers[0].props['aria-describedby'], tip.props.id, 'the trigger must point at the explanation')
  const tipText = collectText(tip)
  assert.match(tipText, /当前 DSH 版本未提供内置在线升级接口/)
  assert.match(tipText, /为避免绕过宿主写锁改坏配置/)
  assert.match(tipText, /复制到终端执行即可/)
  assert.match(tipText, /升级到 DSH 0\.3 及以上后支持面板内直接一键升级/)
})

test('client.js: installationBundle=true renders neither an upgrade button nor an upgrade command box', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), {
      canDirectUpgrade: true,
      installationBundle: true,
    }))],
  ])
  const { harness, PageComponent, clipboardCalls } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      return jsonResponse(createUpgradeReport(new Date().toISOString(), {
        canDirectUpgrade: true,
        installationBundle: true,
      }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.ok(diag, 'an issue card must render a diagnosis area')
  const diagText = collectText(diag)
  assert.match(diagText, /安装包内置，建议直接停用/, 'installation bundle plugins keep the blue hint')
  assert.equal(
    findAll(diag, (node) => node.type === 'button' && collectText(node) === '一键升级').length,
    0,
    'installation bundle plugins must never render a one-click upgrade',
  )
  assert.equal(
    findAll(diag, (node) => node.type === 'button' && collectText(node).includes('一键复制升级命令')).length,
    0,
    'installation bundle plugins must never render the copy button',
  )
  assert.equal(
    findAll(diag, (node) => node.props && node.props.className === 'ps-diag-cmd').length,
    0,
    'installation bundle plugins must never render the upgrade command box',
  )
  assert.doesNotMatch(diagText, /dsh plugin update/)
  assert.deepEqual(clipboardCalls, [], 'nothing may be copied without an explicit click')
})

test('client.js: a failed one-click upgrade shows a clear error banner for NO_COMPATIBLE_VERSION', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) return errorResponse('NO_COMPATIBLE_VERSION', '没有找到兼容当前 DSH 的版本')
      return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
  assert.equal(upgradeButtons.length, 1)
  upgradeButtons[0].props.onClick()
  await tick(20)

  const text = collectText(inst.tree)
  assert.match(text, /升级没有完成/, 'a failed upgrade must show an error banner')
  assert.match(text, /暂无适配当前 DSH 的新版本，建议先休眠该插件/, 'NO_COMPATIBLE_VERSION must be explained in plain words')
  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.match(collectText(diag), /暂无适配当前 DSH 的新版本/, 'the card itself must show the failure')
  assert.equal(
    findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级').length,
    1,
    'a failed upgrade must leave the button available for a retry',
  )
})

test('client.js: red lines — plain ES2020 IIFE, relative API paths, no eval/confirm/JSX', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  assert.doesNotMatch(source, /\bimport\s+[^;]*from\b/, 'client.js must not use ESM import')
  assert.doesNotMatch(source, /\bexport\s+(default|const|function|\{)/, 'client.js must not use ESM export')
  assert.doesNotMatch(source, /\beval\s*\(/, 'client.js must not use eval')
  assert.doesNotMatch(source, /new\s+Function\s*\(/, 'client.js must not use new Function')
  assert.doesNotMatch(source, /window\.confirm/, 'client.js must not use window.confirm')
  assert.doesNotMatch(source, /["']\/api\/plugin-slim/, 'requests must use the document-relative API_BASE, never a hardcoded /api path')
  assert.match(source, /var API_BASE = 'api\/plugin-slim\/'/, 'API_BASE must stay document-relative')
  assert.match(source, /request\('quick-check'\)/, 'the quick check must go through the shared request helper')
  assert.match(source, /request\('check-releases'/, 'the release check must go through the shared request helper')
  assert.match(source, /request\('upgrade'/, 'the one-click upgrade must go through the shared request helper')
  assert.doesNotMatch(source, /(?:return|\(|,|=)\s*<[A-Za-z]/, 'client.js must not contain JSX element syntax')
  assert.match(source, /React\.createElement/, 'client.js must build the UI with React.createElement')
})
test('client.js: brand title line shows the panel own version badge and the honest self-update entry', async (t) => {
  const storageMap = new Map()
  const report = createSampleReport(new Date().toISOString(), 2)
  report.summary.selfVersion = '0.1.10'
  report.summary.selfLatestVersion = '0.2.0'
  report.summary.selfUpdateAvailable = true
  report.summary.canDirectUpgrade = true
  report.summary.selfUpdate.latestVersion = '0.2.0'
  report.summary.selfUpdate.targetVersion = '0.2.0'
  report.summary.selfUpdate.hasUpdate = true
  storageMap.set(STORAGE_KEY, JSON.stringify(report))
  const calls = []
  // quickCheckInstant must stay off here: it would collapse the 2s restore timer into 0ms.
  const { harness, PageComponent, clipboardCalls } = loadClient({
    storageMap,
    quickCheckInstant: false,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === UPGRADE_URL) {
        return jsonResponse({
          ok: true, entryId: 'dsh-plugin-slim', name: 'dsh-plugin-slim',
          from: '0.1.10', to: '0.2.0', hint: '已由 DSH 官方插件管理器完成升级。', report,
        })
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine, 'the brand title line must be rendered')

  const badge = findOne(titleLine, (node) => node.props && node.props.className === 'ps-selfversion')
  assert.ok(badge, 'the brand title line must show the panel own version badge')
  assert.equal(collectText(badge), 'v0.1.10')
  assert.match(String(badge.props.title), /轻装自身版本 v0\.1\.10/)
  assert.ok(
    findOne(titleLine, (node) => node.props && node.props.className === 'ps-zerobadge'),
    'the zero-tool badge must stay right next to the version badge',
  )

  const entries = findAll(titleLine, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-updatebtn') !== -1)
  assert.equal(entries.length, 1, 'an available update must render exactly one update entry')
  const entry = entries[0]
  assert.match(collectText(entry), /一键更新到 v0\.2\.0/, 'a DSH 0.3+ host must offer a real one-click update')
  assert.match(String(entry.props.title), /点击一键更新/)

  assert.deepEqual(clipboardCalls, [], 'nothing may be copied without an explicit click')
  entry.props.onClick()
  await tick(20)

  const upgradeCall = calls.find((call) => call.url === UPGRADE_URL)
  assert.ok(upgradeCall, 'the one-click self update must POST api/plugin-slim/upgrade')
  assert.equal(upgradeCall.options.method, 'POST')
  assert.deepEqual(
    JSON.parse(upgradeCall.options.body),
    { entryId: 'dsh-plugin-slim', version: '0.2.0', intensity: 'standard' },
    'the self update must carry the exact target version, never an empty one, plus the current intensity',
  )
  assert.deepEqual(clipboardCalls, [], 'the one-click update must never silently copy or rewrite the installation')
  assert.match(collectText(inst.tree), /已更新到 v0\.2\.0/)
})

test('client.js: an already-installed self version shows the restart pill instead of a one-click update', (t) => {
  const storageMap = new Map()
  const report = createSampleReport(new Date().toISOString(), 1)
  report.summary.selfVersion = '0.3.0'
  report.summary.selfLatestVersion = '0.4.0'
  report.summary.selfUpdateAvailable = false
  report.summary.canDirectUpgrade = true
  report.summary.selfUpdate = {
    packageName: 'dsh-plugin-slim',
    currentVersion: '0.3.0',
    installedVersion: '0.4.0',
    latestVersion: '0.4.0',
    compatibleLatestVersion: '0.4.0',
    targetVersion: '0.4.0',
    hasUpdate: false,
    restartRequired: true,
    checkedAt: new Date().toISOString(),
    canDirectUpgrade: true,
    upgradeCommand: null,
  }
  storageMap.set(STORAGE_KEY, JSON.stringify(report))
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: false,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine, 'the brand title line must be rendered')
  const badge = findOne(titleLine, (node) => node.props && node.props.className === 'ps-selfversion')
  assert.ok(badge)
  assert.equal(collectText(badge), 'v0.3.0', 'the running version stays visible')
  assert.match(String(badge.props.title), /本机已安装 v0\.4\.0/, 'the title explains the pending on-disk version')
  const pill = findOne(titleLine, (node) => node.props && String(node.props.className || '').indexOf('ps-updatebtn-restart') !== -1)
  assert.ok(pill, 'a pending restart must render the restart pill')
  assert.match(collectText(pill), /v0\.4\.0 已安装 · 重启生效/)
  assert.equal(
    findAll(titleLine, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-updatebtn') !== -1).length,
    0,
    'a pending restart must not offer a one-click update or check button',
  )
  assert.doesNotMatch(collectText(inst.tree), /暂无适配当前 DSH 的新版本|升级没有完成/)
})

test('client.js: checking for updates reports an installed-but-not-restarted self version as restart-pending', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  report.summary.selfVersion = '0.3.0'
  report.summary.selfUpdate.currentVersion = '0.3.0'
  report.summary.selfUpdate.hasUpdate = false
  report.summary.canDirectUpgrade = true
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const requests = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, init) => {
      requests.push({ url, body: init && init.body ? JSON.parse(init.body) : null })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === RELEASE_URL) {
        return jsonResponse({
          ok: true,
          lightweight: true,
          resolvedCount: 1,
          cachedCount: 0,
          failedCount: 0,
          failedPackages: [],
          warnings: [],
          selfUpdate: {
            packageName: 'dsh-plugin-slim',
            currentVersion: '0.3.0',
            installedVersion: '0.4.0',
            latestVersion: '0.4.0',
            compatibleLatestVersion: '0.4.0',
            targetVersion: '0.4.0',
            hasUpdate: false,
            restartRequired: true,
            checkedAt: new Date().toISOString(),
            canDirectUpgrade: true,
            upgradeCommand: null,
          },
        })
      }
      if (isReportUrl(url)) return jsonResponse(report)
      return jsonResponse({})
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const checkBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('检查更新'))[0]
  assert.ok(checkBtn, 'the header must offer 检查更新 before the check')
  checkBtn.props.onClick()
  await tick(30)
  const checkReq = requests.find(
    (item) => item.url === RELEASE_URL && item.body && Array.isArray(item.body.packages) && item.body.packages[0] === 'dsh-plugin-slim',
  )
  assert.ok(checkReq, '检查更新 must query dsh-plugin-slim')
  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine)
  const pill = findOne(titleLine, (node) => node.props && String(node.props.className || '').indexOf('ps-updatebtn-restart') !== -1)
  assert.ok(pill, 'the restart-pending check result must render the restart pill')
  assert.match(collectText(pill), /v0\.4\.0 已安装 · 重启生效/)
  assert.doesNotMatch(collectText(titleLine), /一键更新到/, 'a restart-pending self version must not offer another one-click update')
  assert.doesNotMatch(collectText(inst.tree), /升级没有完成|暂无适配当前 DSH 的新版本/, 'restart-pending is not an upgrade failure')
})

test('client.js: a self-upgrade that the host answers with restartRequired shows restart guidance, not a failure', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  report.summary.selfVersion = '0.3.0'
  report.summary.selfLatestVersion = '0.4.0'
  report.summary.selfUpdateAvailable = true
  report.summary.canDirectUpgrade = true
  report.summary.selfUpdate = {
    packageName: 'dsh-plugin-slim',
    currentVersion: '0.3.0',
    installedVersion: '0.3.0',
    latestVersion: '0.4.0',
    compatibleLatestVersion: '0.4.0',
    targetVersion: '0.4.0',
    hasUpdate: true,
    restartRequired: false,
    checkedAt: new Date().toISOString(),
    canDirectUpgrade: true,
    upgradeCommand: 'dsh plugin add dsh-plugin-slim@0.4.0',
  }
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const requests = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: false,
    fetchImpl: async (url, init) => {
      requests.push({ url, body: init && init.body ? JSON.parse(init.body) : null })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === UPGRADE_URL) {
        return jsonResponse({
          ok: true,
          entryId: 'dsh-plugin-slim',
          name: 'dsh-plugin-slim',
          from: '0.3.0',
          to: '0.4.0',
          application: 'restart-required',
          changed: false,
          restartRequired: true,
          hint: '轻装 v0.4.0 已安装在本机（当前运行 v0.3.0），重启 DeepSeek Harness 后生效，无需重复升级。',
          warnings: [],
        })
      }
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  const upgradeBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('一键更新到 v0.4.0'))[0]
  assert.ok(upgradeBtn, 'an available update must still render the one-click button')
  upgradeBtn.props.onClick()
  await tick(20)
  const upgradeReq = requests.find((item) => item.url === UPGRADE_URL)
  assert.ok(upgradeReq)
  assert.deepEqual(upgradeReq.body, { entryId: 'dsh-plugin-slim', version: '0.4.0', intensity: 'standard' })
  const text = collectText(inst.tree)
  assert.doesNotMatch(text, /升级没有完成/, 'a pending restart is not an upgrade failure')
  assert.doesNotMatch(text, /暂无适配当前 DSH 的新版本/, 'an installed target must never be reported as incompatible')
  assert.match(text, /v0\.4\.0 已安装 · 重启生效/)
  assert.match(text, /已安装，重启 DSH 后生效/)
  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine)
  assert.ok(findOne(titleLine, (node) => node.props && String(node.props.className || '').indexOf('ps-updatebtn-restart') !== -1))
})

test('client.js: VERSION_NOT_NEWER is explained as a target-not-newer result, not as no compatible version', async (t) => {
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) return errorResponse('VERSION_NOT_NEWER', '目标版本 0.6.0 不高于当前已安装版本 0.6.0，无需升级', 409)
      return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
  assert.equal(upgradeButtons.length, 1)
  upgradeButtons[0].props.onClick()
  await tick(20)
  const text = collectText(inst.tree)
  assert.match(text, /升级没有完成/)
  assert.match(text, /目标版本不高于当前已安装版本/)
  assert.doesNotMatch(text, /暂无适配当前 DSH 的新版本/)
})

test('client.js: without a checkup report the brand title line shows no version at all', (t) => {
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    fetchImpl: async () => {
      throw new Error('should not fetch on idle mount')
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine)
  assert.equal(
    findAll(titleLine, (node) => node.props && String(node.props.className || '').indexOf('ps-selfversion') !== -1).length,
    0,
    'a missing report must never be replaced by a hardcoded version',
  )
  assert.equal(
    findAll(titleLine, (node) => node.props && String(node.props.className || '').indexOf('ps-selfupdate') !== -1).length,
    0,
    'without a report there is nothing to update',
  )
})

test('client.js: the DSH upgrade banner never claims everything is fine when the checkup data is incomplete', async (t) => {
  const storageMap = new Map([
    [RUNTIME_VERSION_KEY, '0.2.2-rc.5'],
  ])
  const report = createSampleReport(new Date().toISOString(), 2)
  report.summary.dataComplete = false
  report.summary.degradedReasons = ['某个插件的源码目录不可读']
  storageMap.set(STORAGE_KEY, JSON.stringify(report))
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const banner = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-upgrade')
  assert.ok(banner, 'the DSH upgrade banner must still be rendered')
  const bannerText = collectText(banner)
  assert.doesNotMatch(bannerText, /一切正常/, 'an incomplete checkup must never be presented as 一切正常')
  assert.match(bannerText, /当前体检数据未读全，请点击「重新体检」确认升级后的插件状态/)
})

test('client.js: an upgrade that changed nothing never claims a version bump', async (t) => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) {
        return jsonResponse({
          ok: true,
          changed: false,
          entryId: 'demo-ops',
          name: 'dsh-ops',
          from: '0.5.7',
          to: '0.5.7',
          hint: '已经是当前 DSH 适配的最新版本。',
          report: createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }),
        })
      }
      return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
  assert.equal(upgradeButtons.length, 1)
  upgradeButtons[0].props.onClick()
  await tick(20)

  const feedback = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-success') !== -1)
  assert.ok(feedback, 'a successful upgrade must still show a success banner')
  const feedbackText = collectText(feedback)
  assert.match(feedbackText, /dsh-ops 当前已是最新版本，无需升级/)
  assert.doesNotMatch(feedbackText, /从 v0\.5\.7 升级到/, 'a no-op upgrade must never claim a version bump')
  assert.doesNotMatch(feedbackText, /升级到 v0\.5\.7/)
  assert.doesNotMatch(collectText(inst.tree), /已将 dsh-ops 从/)
})

for (const upgradeErrorCode of ['UPGRADE_REFRESH_FAILED', 'UPGRADE_RESULT_UNKNOWN']) {
  test('client.js: ' + upgradeErrorCode + ' never claims the plugin was left untouched', async (t) => {
    const storageMap = new Map([
      [STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))],
    ])
    const { harness, PageComponent } = loadClient({
      storageMap,
      quickCheckInstant: true,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
        if (url === UPGRADE_URL) return errorResponse(upgradeErrorCode, '宿主没有返回可确认的升级结果', 500)
        return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))
      },
    })

    const inst = harness.mount(PageComponent)
    t.after(() => inst.unmount())
    openView(inst, 'compat')

    const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
    assert.equal(upgradeButtons.length, 1)
    upgradeButtons[0].props.onClick()
    await tick(20)

    const text = collectText(inst.tree)
    assert.doesNotMatch(text, /没有被改动/, upgradeErrorCode + ' must never claim the plugin was left untouched')

    const errorBanner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
    assert.ok(errorBanner, 'a failed upgrade must show an error banner')
    const errorText = collectText(errorBanner)
    assert.match(errorText, /升级结果待确认/)
    assert.doesNotMatch(errorText, /没有被改动/)
    assert.match(errorText, /重新体检/, 'the honest hint must offer a 重新体检 action')

    const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
    assert.ok(diag, 'the plugin card must keep the upgrade diagnosis area')
    assert.doesNotMatch(collectText(diag), /没有被改动/, upgradeErrorCode + ' must not claim the plugin was left untouched on the card either')
    assert.match(collectText(diag), /升级结果待确认/)
  })
}

// ===== 任务单 14 · Track B：三维健康驾驶舱 / 免打扰体系 / 社区闭环 =====

const DISMISSED_ISSUES_KEY = 'plugin-slim:dismissed-issues:v1'
const USER_PROTECT_URL = 'api/plugin-slim/user-protect'

/** 直接子 vnode，用于断言驾驶舱三张维度卡的顺序与层级。 */
function childNodes(node) {
  if (!node || !node.props || !Array.isArray(node.props.children)) return []
  return node.props.children.filter((child) => child && typeof child === 'object' && typeof child.type === 'string')
}

/** 当前选中的列表 Tab 的 id（没有选中项时返回空串）。 */
function selectedTabId(tree) {
  const tabs = findAll(tree, (node) => node.type === 'button' && node.props && typeof node.props.id === 'string' && node.props.id.indexOf('ps-tab-') === 0)
  const selected = tabs.filter((tab) => tab.props['aria-selected'] === 'true')
  return selected.length ? selected[0].props.id : ''
}

/** 5 个时代里程碑锚点，与 lib/compat.js 的 MILESTONES 保持一致。 */
const MILESTONES = [
  { id: 'ds-v4.1-flash-1214', kind: 'model', label: 'DeepSeek-V4.1-Flash-1214', date: '2026-12-14', impact: '原生强 Computer Use 与高效并行工具调用，旧桌面 GUI 自动化与低效外挂易冗余' },
  { id: 'dsh-0.3', kind: 'dsh', label: 'DSH 0.3.0', date: '2026-12-13', impact: '启用硬性版本门禁并原生内置多项能力，旧 0.2 插件易失效或重叠' },
  { id: 'ds-v4.1-suite', kind: 'model', label: 'DeepSeek-V4.1 原生套件', date: '2026-11-13', impact: '原生支持多模态视觉、联网搜索与文档解析，同类旧外挂易冗余' },
  { id: 'ds-v4', kind: 'model', label: 'DeepSeek-V4 时代', date: '2026-04-24', impact: '百万上下文与原生推理普及，V3 时代保姆式脚手架插件易降质' },
  { id: 'dsh-0.2', kind: 'dsh', label: 'DSH 0.2.0', date: '2026-01-01', impact: '多 profile 架构分水岭，0.1 时代老插件易路径失配' },
]

/**
 * 带代际信息与保护名单的体检报告。
 * @param {string} generatedAt
 * @param {{era?: object[], checkedAt?: string}} options
 */
function createEraReport(generatedAt, options = {}) {
  const report = createSampleReport(generatedAt, 4)
  report.summary.idleHeavyPlugins = 0
  report.summary.idleHeavyTools = 0
  report.summary.idleHeavyTokens = 0
  report.summary.reduciblePercent = 0
  report.summary.compatIssueCount = 0
  report.summary.compatCounts = { bundleSkipped: 0, rowDenied: 0, loadFailed: 0, rcRisk: 0, exempted: 0, highFriction: 0 }
  report.summary.milestones = MILESTONES.map((item) => ({ ...item }))
  if (options.checkedAt !== null) report.summary.releaseCacheCheckedAt = options.checkedAt || generatedAt
  const era = options.era || []
  report.plugins = era.map((item, index) => ({
    entryId: item.entryId || 'demo-era-' + index,
    name: item.name || 'dsh-demo-era-' + index,
    version: item.version || '1.0.0',
    description: '代际演示插件',
    enabled: true,
    configuredEnabled: true,
    pendingRestart: false,
    canToggle: true,
    protected: false,
    status: 'active-heavy',
    alwaysLoadedTools: 2,
    deferredTools: 0,
    alwaysLoadedTokens: 100,
    used30d: 12,
    tools: [],
    compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    installedAt: '2026-03-05T10:00:00.000Z',
    publishedAt: item.publishedAt || null,
    releaseDateSource: item.publishedAt ? 'npm' : null,
    eraTags: [],
    toolErrorCount: 0,
    toolErrorRate: null,
    highFriction: false,
    userProtected: item.userProtected === true,
    issuesUrl: item.issuesUrl || null,
  }))
  if (options.protectedIds) {
    report.plugins.push({
      entryId: 'demo-protected',
      name: 'dsh-demo-protected',
      version: '2.0.0',
      description: '已加入保护名单的常用插件',
      enabled: true,
      configuredEnabled: true,
      pendingRestart: false,
      canToggle: false,
      protected: false,
      status: 'user-protected',
      alwaysLoadedTools: 3,
      deferredTools: 0,
      alwaysLoadedTokens: 200,
      used30d: 30,
      tools: [],
      compat: { status: 'ok', layer: 'runtime', installationBundle: false },
      installedAt: '2026-03-05T10:00:00.000Z',
      publishedAt: '2026-12-01T00:00:00.000Z',
      releaseDateSource: 'npm',
      eraTags: [],
      toolErrorCount: 0,
      toolErrorRate: null,
      highFriction: false,
      userProtected: true,
      issuesUrl: null,
    })
  }
  return report
}

test('client.js: the first screen is a 2-zone shell whose 总览 is a dual-column command deck — no entry cards, a todo queue and a Top 5 burden ranking', async (t) => {
  const era = [{ entryId: 'demo-old', name: 'dsh-demo-old', publishedAt: '2025-12-19T04:25:00.000Z' }]
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createEraReport(new Date().toISOString(), { era }))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createEraReport(new Date().toISOString(), { era }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const overview = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-view ps-view-overview')
  assert.ok(overview, 'the 总览 view must be rendered on the first screen')
  assert.equal(currentViewId(inst.tree), 'overview', 'the panel must open on the 总览 view')
  assert.match(collectText(overview), /一屏看清/)

  // 壳层：顶区 + 滚动体区，UpgradeBanner 之后才是视图内容。
  const root = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-root')
  const rootKids = root.props.children.filter(Boolean)
  assert.equal(rootKids[0].props.className, 'ps-shell-top')
  assert.equal(rootKids[1].props.className, 'ps-shell-body')

  // 旧的三张重复入口卡必须彻底消失，改为双栏「当前最值得做的事 + 上下文大户 Top 5」。
  assert.equal(findAll(inst.tree, isEntryCard).length, 0, 'the 总览 view must no longer render entry cards')
  const queue = findOne(overview, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  const burdenPanel = findOne(overview, (node) => node.props && node.props.className === 'ps-panel ps-topburden')
  assert.ok(queue, 'the todo queue panel must be rendered')
  assert.ok(burdenPanel, 'the Top 5 burden panel must be rendered')
  assert.match(collectText(queue), /当前最值得做的事/)
  assert.match(collectText(burdenPanel), /上下文大户 Top 5/)

  // 代际维度保留在总览底部的整幅代际带里，绝不丢。
  assert.match(collectText(overview), /代际/, 'the 总览 view must still host the era band')
})

test('client.js: the two-layer cockpit keeps its fixed-height anti-collapse guards and never overflows horizontally', () => {
  const css = extractStyleText(CLIENT_SOURCE)

  // 2 区 Flex 壳层：顶区固定高度、体区独立滚动。
  assert.match(css, /\.ps-shell-top\{[^}]*flex:0 0 auto/, 'the top zone must keep its natural height')
  assert.match(css, /\.ps-root>\.ps-shell-body\{[^}]*flex:1 1 auto[^}]*min-height:0/, 'the body zone must own the remaining height')
  assert.match(css, /\.ps-shell-body\{[^}]*overflow-y:auto/, 'the body zone must scroll vertically')
  assert.match(css, /\.ps-shell-body\{[^}]*overflow-x:hidden/, 'the body zone must never show a horizontal scrollbar')
  assert.match(css, /\.ps-shell-top-inner>\*\{flex-shrink:0\}/, 'top zone blocks must never be squeezed')
  assert.match(css, /\.ps-shell-body-inner>\*\{flex-shrink:0\}/, 'body zone blocks must never be squeezed')
  assert.match(css, /\.ps-root>\*\{[^}]*flex-shrink:0/, 'shell zones must never be squeezed')

  const root = ruleDeclarations(css, '.ps-root')
  assert.ok(/display:flex/.test(root) && /flex-direction:column/.test(root), 'the shell must be a vertical flex column')
  assert.ok(/(^|;)overflow:hidden/.test(root), 'the panel must clip instead of scrolling itself')
})

test('client.js: after 核对代际 the era card becomes a distribution bar with a milestone timeline and a green all-clear conclusion', async (t) => {
  const checkedAt = new Date().toISOString()
  const era = [
    { entryId: 'demo-new', name: 'dsh-demo-new', publishedAt: '2026-12-02T10:05:00.000Z' },
    { entryId: 'demo-new2', name: 'dsh-demo-new2', publishedAt: '2026-11-20T13:35:00.000Z' },
  ]
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createEraReport(new Date().toISOString(), { era, checkedAt: null }))],
  ])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === RELEASE_URL) {
        return jsonResponse({
          ok: true, checkedAt, resolvedCount: 2, cachedCount: 0, failedCount: 0, warnings: [],
          report: createEraReport(checkedAt, { era }),
        })
      }
      return jsonResponse(createEraReport(new Date().toISOString(), { era }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  assert.match(collectText(inst.tree), /对照 DeepSeek-V4 \/ V4\.1 原生套件与 DSH 版本里程碑/, 'the un-checked era card must explain its value')
  const trigger = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('核对代际'))[0]
  assert.ok(trigger)
  trigger.props.onClick()
  assert.match(collectText(inst.tree), /核对中…/, 'the era card must show an in-flight state')
  await tick(20)

  const releaseCall = calls.find((call) => call.url === RELEASE_URL)
  assert.ok(releaseCall, '核对代际 must POST api/plugin-slim/check-releases')
  assert.equal(releaseCall.options.method, 'POST')

  const text = collectText(inst.tree)
  assert.match(text, /已核对插件均发布于 V4\.1 原生套件后，暂无老时代冗余/, 'zero old plugins must get an explicit all-clear conclusion')
  const lead = findOne(inst.tree, (node) => node.props && node.props.id === 'ps-era-conclusion')
  assert.ok(lead)
  assert.match(String(lead.props.className), /ps-dim-ok/, 'the all-clear conclusion must be green')

  const bar = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-erabar')
  assert.ok(bar, 'the era card must render a segmented ratio bar')
  const segments = findAll(bar, (node) => node.props && String(node.props.className || '').indexOf('ps-eraseg') === 0)
  assert.ok(segments.length >= 1, 'the ratio bar must have at least one segment')

  const pills = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-erapill')
  assert.equal(pills.length, 4, 'the era card must expose four filter pills')
  assert.match(collectText(pills[0]), /^V4 时代前/)
  assert.match(collectText(pills[1]), /^V4\.1 原生套件前/)
  assert.match(collectText(pills[2]), /^V4\.1 后新时代/)
  assert.match(collectText(pills[3]), /^未收录\/本地/)

  const milestones = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-milestones')
  assert.ok(milestones, 'the milestone timeline must be rendered')
  const milestoneText = collectText(milestones)
  assert.match(milestoneText, /5 个时代里程碑说明/)
  assert.match(milestoneText, /DeepSeek-V4\.1-Flash-1214/)
  assert.match(milestoneText, /2026-12-14/)
  assert.match(milestoneText, /DeepSeek-V4\.1 原生套件/)
  assert.match(milestoneText, /2026-11-13/)
  assert.match(milestoneText, /旧 0\.2 插件易失效或重叠/)
  assert.match(milestoneText, /百万上下文与原生推理普及/)

  assert.ok(
    findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重新核对')).length >= 1,
    'a light 重新核对 action must stay available after the first check',
  )
})

test('client.js: era pills filter the list, old-era plugins are reported honestly and the filter can be cleared', async (t) => {
  const checkedAt = new Date().toISOString()
  const era = [
    { entryId: 'demo-old', name: 'dsh-demo-old', publishedAt: '2025-12-19T04:25:00.000Z' },
    { entryId: 'demo-mid', name: 'dsh-demo-mid', publishedAt: '2026-08-06T14:40:00.000Z' },
    { entryId: 'demo-new', name: 'dsh-demo-new', publishedAt: '2026-12-02T10:05:00.000Z' },
  ]
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createEraReport(checkedAt, { era }))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(createEraReport(checkedAt, { era }))
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  assert.match(collectText(inst.tree), /发现 2 个旧时代插件可排查冗余/, 'old-era plugins must be reported honestly')

  const pill = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-erapill' && collectText(node).indexOf('V4 时代前') === 0)[0]
  assert.ok(pill, 'the V4 时代前 pill must exist')
  pill.props.onClick()

  const filtered = collectText(inst.tree)
  assert.match(filtered, /代际筛选：V4 时代前/, 'the era filter bar must appear')
  assert.match(filtered, /dsh-demo-old/)
  assert.doesNotMatch(filtered, /dsh-demo-mid/, 'only the selected era may stay in the list')
  assert.doesNotMatch(filtered, /dsh-demo-new/)

  const clear = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '清除代际筛选')[0]
  assert.ok(clear, 'the era filter bar must offer a one-click clear')
  clear.props.onClick()
  assert.doesNotMatch(collectText(inst.tree), /代际筛选：/, 'clearing the era filter must remove the bar')
  assert.match(collectText(inst.tree), /dsh-demo-mid/)
})

test('client.js: 先忽略 stores a fingerprint, drops the 需排查 count and shrinks the sidebar badge to zero', async (t) => {
  const report = createIssueReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent, IconComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) {
        return jsonResponse(createQuickCheck({
          issueCount: 2,
          severity: 'error',
          items: [
            { entryId: 'demo-bundle', name: 'dsh-ops', version: '0.5.7', compatStatus: 'bundle-skipped', reason: '门禁跳过' },
            { entryId: 'demo-rc', name: 'dsh-rc-risk', version: '1.0.0', compatStatus: 'rc-risk', reason: '正式版风险' },
          ],
        }))
      }
      return jsonResponse(report)
    },
  })

  const iconInst = harness.mount(IconComponent)
  t.after(() => iconInst.unmount())
  await tick(20)
  const badge = () => findAll(iconInst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-iconbadge') !== -1)
  assert.equal(badge().length, 1, 'the sidebar badge must show the issue count')
  assert.equal(collectText(badge()[0]), '2')

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  assert.match(collectText(inst.tree), /待排查 2 个/)

  const dismissButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '先忽略')
  assert.ok(dismissButtons.length >= 1, 'every diagnosis box must offer a light 先忽略 action')
  dismissButtons[0].props.onClick()
  await tick(10)

  const stored = JSON.parse(storageMap.get(DISMISSED_ISSUES_KEY))
  assert.ok(Array.isArray(stored), 'the dismissed fingerprints must be stored locally')
  assert.equal(stored.length, 1)
  assert.match(
    stored[0],
    /^demo-(bundle|rc)@[^|]+\|0\.3\.0-rc\.1\|(bundle-skipped|rc-risk)\|[01]$/,
    'the fingerprint must be entryId@version|runtimeVersion|compatStatus|highFriction',
  )

  assert.match(collectText(inst.tree), /待排查 1 个/, 'the 需排查 count must drop immediately')
  assert.equal(collectText(badge()[0]), '1', 'the sidebar badge must shrink in real time')

  const drawer = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-dismissedrawer')
  assert.ok(drawer, 'the 已先忽略 drawer must appear at the bottom of 需排查')
  assert.match(collectText(drawer), /已先忽略（1 个）/)

  const dismissAll = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '全部先忽略')[0]
  assert.ok(dismissAll, '需排查 must offer 全部先忽略 while undismissed items remain')
  dismissAll.props.onClick()
  await tick(10)

  assert.equal(JSON.parse(storageMap.get(DISMISSED_ISSUES_KEY)).length, 2, 'every issue must be fingerprinted')
  assert.equal(badge().length, 0, 'the sidebar badge must disappear once the count reaches zero')
  assert.doesNotMatch(collectText(inst.tree), /待排查 [1-9]\d* 个/, 'every dismissed issue must leave the 需排查 count')

  const restoreAll = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '全部恢复')[0]
  assert.ok(restoreAll, 'the drawer must offer 全部恢复')
  restoreAll.props.onClick()
  await tick(10)
  assert.equal(JSON.parse(storageMap.get(DISMISSED_ISSUES_KEY)).length, 0, 'restoring must clear the fingerprints')
  assert.equal(badge().length, 1, 'the sidebar badge must come back')
})

test('client.js: the 已保护 tab isolates user-protected plugins and batch saving posts user-protect in replace mode', async (t) => {
  const report = createIssueReport(new Date().toISOString())
  report.plugins.push({
    entryId: 'demo-protected',
    name: 'dsh-demo-protected',
    version: '2.0.0',
    description: '已加入保护名单的常用插件',
    enabled: true,
    configuredEnabled: true,
    pendingRestart: false,
    canToggle: false,
    protected: false,
    status: 'user-protected',
    alwaysLoadedTools: 3,
    deferredTools: 0,
    alwaysLoadedTokens: 200,
    used30d: 30,
    tools: [],
    compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    installedAt: '2026-03-05T10:00:00.000Z',
    publishedAt: '2026-12-01T00:00:00.000Z',
    releaseDateSource: 'npm',
    eraTags: [],
    toolErrorCount: 0,
    toolErrorRate: null,
    highFriction: false,
    userProtected: true,
    issuesUrl: null,
  })
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === USER_PROTECT_URL) {
        const body = JSON.parse(options.body)
        return jsonResponse({
          ok: true,
          mode: body.mode || 'update',
          protected: body.protected !== false,
          entryIds: body.entryIds,
          userProtectedIds: body.entryIds,
          changed: true,
          message: '已保存保护名单',
          report,
        })
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')

  const text = collectText(inst.tree)
  assert.match(text, /已保护 1 个插件/)
  assert.match(text, /dsh-demo-protected/)
  assert.match(text, /跳过源码扫描、开机快检与发布核对/)

  const card = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-protectedcard')
  assert.ok(card, 'a protected plugin must get its own compact card')
  assert.match(collectText(card), /已保护/)
  assert.equal(findAll(card, (node) => node.type === 'button' && collectText(node) === '取消保护').length, 1, 'a protected card must offer 取消保护')
  assert.equal(findAll(card, (node) => node.type === 'button' && collectText(node).indexOf('休眠') === 0).length, 0, 'a protected card must not offer 休眠')
  assert.equal(findAll(card, (node) => node.props && node.props.className === 'ps-diag').length, 0, 'a protected card must not show the diagnosis box')

  // 任务单 21 复审：已保护插件只在受保护区出现一次，绝不在可管理主清单重复渲染。
  const mainCards = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-plugin')
  const protectedInList = mainCards.filter((item) => collectText(item).indexOf('dsh-demo-protected') !== -1)
  assert.equal(protectedInList.length, 0, '已保护插件不得在可管理主清单重复出现')
  const protectedCards = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-protectedcard')
  assert.equal(protectedCards.length, 1, '已保护插件在全部插件视图只渲染一次受保护区卡片')
  assert.match(collectText(protectedCards[0]), /已保护/, '受保护区卡片必须标记「已保护」')

  const batch = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '批量选择保护')[0]
  assert.ok(batch, 'the 全部插件 view must offer 批量选择保护')
  batch.props.onClick()

  const panel = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-protectpanel')
  assert.ok(panel, 'the batch panel must expand inline')
  const checkboxes = findAll(panel, (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.ok(checkboxes.length >= 2, 'the batch panel must list the manageable plugins')
  const protectedBox = checkboxes.filter((box) => box.props.checked === true)
  assert.equal(protectedBox.length, 1, 'the already protected plugin must be pre-checked in the batch panel')

  const target = checkboxes.filter((box) => box.props.checked !== true)[0]
  target.props.onChange()

  const save = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('保存保护名单') === 0)[0]
  assert.ok(save, 'the batch panel must offer 保存保护名单')
  save.props.onClick()
  await tick(20)

  const call = calls.find((item) => item.url === USER_PROTECT_URL)
  assert.ok(call, 'saving the batch must POST api/plugin-slim/user-protect')
  assert.equal(call.options.method, 'POST')
  const body = JSON.parse(call.options.body)
  assert.equal(body.mode, 'replace', 'the batch save must use replace mode')
  assert.ok(Array.isArray(body.entryIds))
  assert.ok(body.entryIds.includes('demo-protected'), 'the already protected plugin must not be silently unprotected')
  assert.equal(body.entryIds.length, 2)
  assert.match(collectText(inst.tree), /已保存保护名单/)
})

test('client.js: a normal card offers a restrained 保护 action that posts user-protect in update mode', async (t) => {
  const report = createIssueReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === USER_PROTECT_URL) {
        const body = JSON.parse(options.body)
        return jsonResponse({
          ok: true, mode: 'update', protected: body.protected === true, entryIds: body.entryIds,
          userProtectedIds: body.protected === true ? body.entryIds : [], changed: true, message: '已保护 1 个插件', report,
        })
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')

  const protectButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '保护')
  assert.ok(protectButtons.length >= 1, 'a manageable plugin card must offer a 保护 action')
  protectButtons[0].props.onClick()
  await tick(20)

  const call = calls.find((item) => item.url === USER_PROTECT_URL)
  assert.ok(call, 'protecting a plugin must POST api/plugin-slim/user-protect')
  const body = JSON.parse(call.options.body)
  assert.equal(body.protected, true)
  assert.ok(Array.isArray(body.entryIds) && body.entryIds.length === 1)
  assert.match(collectText(inst.tree), /已保护/)
})

test('client.js: issue links require a valid https repository and NO_COMPATIBLE_VERSION highlights the one-click issue button', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  report.plugins[0].issuesUrl = 'http://insecure.example.com/owner/repo/issues'
  const secure = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  secure.plugins[0].entryId = 'demo-secure'
  secure.plugins[0].name = 'dsh-secure'
  secure.plugins[0].issuesUrl = 'https://github.com/fanyingnie2163663/dsh-secure/issues'

  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === UPGRADE_URL) {
        return errorResponse('NO_COMPATIBLE_VERSION', '暂无适配当前 DSH 的新版本，建议先休眠该插件', 409)
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const insecureLink = findAll(inst.tree, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn') !== -1)
  assert.equal(insecureLink.length, 0, 'an http:// repository must never expose an issue link')

  const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
  assert.equal(upgradeButtons.length, 1)
  upgradeButtons[0].props.onClick()
  await tick(20)

  const text = collectText(inst.tree)
  assert.match(text, /暂无适配当前 DSH 的新版本/, 'the failure must be explained in plain language')
  const issueLink = findAll(inst.tree, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn') !== -1)
  assert.equal(issueLink.length, 0, 'no link may be rendered without a valid https repository')
})

test('client.js: a valid https repository gets a prefilled issue link that carries no local path', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  report.plugins[0].issuesUrl = 'https://github.com/fanyingnie2163663/dsh-ops/issues'
  report.plugins[0].compat.reason = 'engines.dsh 要求 >=0.3.0 <0.4.0，不满足当前 DSH 0.3.0-rc.1'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const issueLink = findAll(inst.tree, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn') !== -1)[0]
  assert.ok(issueLink, 'a community plugin with a valid https repository must get an issue link')
  assert.equal(issueLink.props.target, '_blank')
  assert.equal(issueLink.props.rel, 'noopener noreferrer')
  assert.match(collectText(issueLink), /去仓库提 Issue/)
  assert.match(collectText(issueLink), /↗/)
  assert.match(issueLink.props.href, /^https:\/\/github\.com\/fanyingnie2163663\/dsh-ops\/issues\/new\?title=/)
  assert.match(issueLink.props.href, /body=/)
  const prefilled = decodeURIComponent(issueLink.props.href.split('body=')[1] || '')
  assert.doesNotMatch(prefilled, /[A-Za-z]:[\\/]/, 'the prefilled body must never contain a local path')
  assert.doesNotMatch(prefilled, /\/Users\//, 'the prefilled body must never contain a user path')
  assert.doesNotMatch(prefilled, /\.dsh[\\/]/, 'the prefilled body must never contain a local data path')
  assert.doesNotMatch(prefilled, /Users\\|home\\|root\\/i, 'the prefilled body must never contain a home directory path')
  assert.match(prefilled, /dsh-ops/)
  assert.match(prefilled, /0\.5\.7/)
  assert.match(prefilled, /不含任何本地路径/)
})

test('client.js: NO_COMPATIBLE_VERSION highlights the one-click issue button inside the upgrade result', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  report.plugins[0].issuesUrl = 'https://github.com/fanyingnie2163663/dsh-ops/issues'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === UPGRADE_URL) {
        return errorResponse('NO_COMPATIBLE_VERSION', '暂无适配当前 DSH 的新版本，建议先休眠该插件', 409)
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const upgradeButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')
  assert.equal(upgradeButtons.length, 1)
  upgradeButtons[0].props.onClick()
  await tick(20)

  const result = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-diag-result') !== -1)
  assert.ok(result, 'the upgrade result banner must be rendered')
  const primary = findAll(result, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn-primary') !== -1)[0]
  assert.ok(primary, 'NO_COMPATIBLE_VERSION must highlight the one-click issue button')
  assert.match(collectText(primary), /一键去仓库提适配 Issue/)
  assert.match(collectText(primary), /↗/)
  assert.match(primary.props.href, /^https:\/\/github\.com\/fanyingnie2163663\/dsh-ops\/issues\/new\?title=/)
})

test('client.js: the sidebar badge is a 13px capsule that never covers the icon and warn level has no pulse', async (t) => {
  assert.match(CLIENT_SOURCE, /\.ps-iconwrap \.ps-icon\{width:18px;height:18px\}/, 'the sidebar icon must align with the native DSH icon size')
  assert.match(CLIENT_SOURCE, /\.ps-iconbadge\{[^}]*min-width:13px;height:13px;padding:0 3px/, 'the badge must be a 13px capsule')
  assert.match(CLIENT_SOURCE, /\.ps-iconbadge\{[^}]*font:700 9px\/1 /, 'the badge must use a 9px/1 label')
  assert.match(CLIENT_SOURCE, /\.ps-iconbadge\{[^}]*top:-4px;right:-5px/, 'the badge must sit outside the icon box')
  assert.match(CLIENT_SOURCE, /\.ps-iconbadge\{[^}]*border:1\.5px solid/, 'the badge must keep a thin 1.5px stroke')
  assert.match(CLIENT_SOURCE, /\.ps-iconbadge\{[^}]*box-shadow:none/, 'the badge must not cast an outward glow')
  assert.doesNotMatch(CLIENT_SOURCE, /\.ps-iconbadge\{[^}]*drop-shadow/, 'the badge must not keep an outward drop-shadow')
  assert.match(CLIENT_SOURCE, /\.ps-iconbadge-warn\{[^}]*animation:none/, 'the warn badge must have zero animation')
  assert.match(CLIENT_SOURCE, /\.ps-iconpulse\{position:absolute;inset:-2px/, 'the only pulse must stay inside the icon box')
  assert.match(CLIENT_SOURCE, /\.ps-iconpulse-error\{[^}]*animation:ps-quickpulse/, 'only the error level may pulse')

  const warn = createQuickCheck({
    issueCount: 1,
    severity: 'warn',
    items: [{ entryId: 'demo-rc', name: 'dsh-rc-risk', version: '1.0.0', compatStatus: 'rc-risk', reason: '正式版风险' }],
  })
  const warnClient = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(warn) : jsonResponse(createSampleReport(new Date().toISOString(), 1))),
  })
  const warnIcon = warnClient.harness.mount(warnClient.IconComponent)
  t.after(() => warnIcon.unmount())
  await tick(20)

  const warnBadge = findAll(warnIcon.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-iconbadge') !== -1)
  assert.equal(warnBadge.length, 1, 'a warn quick check must still show the badge')
  assert.match(String(warnBadge[0].props.className), /ps-iconbadge-warn/)
  assert.equal(
    findAll(warnIcon.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-iconpulse') !== -1).length,
    0,
    'the warn badge must not pulse at all',
  )
  assert.match(String(warnIcon.tree.props.className), /ps-iconwrap/, 'the icon wrapper must be rendered')

  const error = createQuickCheck({
    issueCount: 1,
    severity: 'error',
    items: [{ entryId: 'demo-bundle', name: 'dsh-ops', version: '0.5.7', compatStatus: 'bundle-skipped', reason: '门禁跳过' }],
  })
  const errorClient = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(error) : jsonResponse(createSampleReport(new Date().toISOString(), 1))),
  })
  const errorIcon = errorClient.harness.mount(errorClient.IconComponent)
  t.after(() => errorIcon.unmount())
  await tick(20)

  assert.equal(
    findAll(errorIcon.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-iconpulse') !== -1).length,
    1,
    'only the error level may keep the gentle, non-outward pulse',
  )
  assert.match(
    String(findAll(errorIcon.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-iconbadge') !== -1)[0].props.className),
    /ps-iconbadge-error/,
  )
})

test('client.js: the view nav exposes exactly five first-level views and keeps 待确认 inside the 休眠减负 view', async (t) => {
  const clean = createSampleReport(new Date().toISOString(), 2)
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(clean)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(clean)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())

  const tabs = findAll(inst.tree, (node) => node.type === 'button' && node.props && typeof node.props.id === 'string' && node.props.id.indexOf('ps-viewtab-') === 0)
  assert.equal(tabs.length, 5, 'the view nav must keep exactly five first-level views')
  assert.deepEqual(tabs.map((tab) => tab.props.id), ['ps-viewtab-overview', 'ps-viewtab-slim', 'ps-viewtab-overlaps', 'ps-viewtab-compat', 'ps-viewtab-all'])
  assert.deepEqual(
    tabs.map((tab) => collectText(tab).replace(/[0-9]+$/, '')),
    ['总览', '休眠减负', '功能重合', '兼容排查', '全部插件'],
    'the five first-level views must keep their user-facing names',
  )
  assert.equal(tabs.filter((tab) => collectText(tab).indexOf('待确认') === 0).length, 0, '待确认 must never become a first-level view')

  // 没有 heavy-unknown 插件时，休眠减负视图不得凭空造出「用量未知」分组。
  openView(inst, 'slim')
  assert.doesNotMatch(collectText(inst.tree), /用量未知（/, '用量未知 must not appear without heavy-unknown plugins')

  const unknown = createSampleReport(new Date().toISOString(), 2)
  unknown.plugins[0].status = 'heavy-unknown'
  const unknownClient = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(unknown)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(unknown)
    },
  })
  const unknownInst = unknownClient.harness.mount(unknownClient.PageComponent)
  t.after(() => unknownInst.unmount())
  const unknownTabs = findAll(unknownInst.tree, (node) => node.type === 'button' && node.props && typeof node.props.id === 'string' && node.props.id.indexOf('ps-viewtab-') === 0)
  assert.equal(unknownTabs.length, 5, '待确认 belongs to the 休眠减负 view, never to the first-level nav')
  openView(unknownInst, 'slim')
  assert.match(collectText(unknownInst.tree), /用量未知（1）/, '待确认 must appear on demand inside the 休眠减负 view')
})

// ===== 0.4.1 修复 · 休眠减负 Token 去重口径（与后端全局常驻工具表一致）=====

function savingsPlugin(entryId, name, tokens, tools, extras = {}) {
  const list = Array.isArray(tools) ? tools : []
  return Object.assign({
    entryId,
    name,
    version: '1.0.0',
    description: '演示休眠减负口径的插件',
    enabled: true,
    configuredEnabled: true,
    pendingRestart: false,
    canToggle: true,
    protected: false,
    status: 'idle-heavy',
    alwaysLoadedTools: list.filter((tool) => tool && tool.deferred !== true).length,
    deferredTools: list.filter((tool) => tool && tool.deferred === true).length,
    alwaysLoadedTokens: tokens,
    used30d: 0,
    tools: list,
  }, extras)
}

function createSavingsReport(generatedAt, { alwaysLoadedTools, alwaysLoadedTokens, plugins, totalSkillTokens = 0 }) {
  const report = createSampleReport(generatedAt, plugins.length)
  report.overlapGroups = []
  report.summary.alwaysLoadedTools = alwaysLoadedTools
  report.summary.alwaysLoadedTokens = alwaysLoadedTokens
  report.summary.totalSkills = 0
  report.summary.totalSkillTokens = totalSkillTokens
  report.summary.idleHeavyPlugins = plugins.length
  report.summary.idleHeavyTools = alwaysLoadedTools
  report.summary.idleHeavyTokens = alwaysLoadedTokens
  report.plugins = plugins
  return report
}

/** 两个插件注册同名常驻工具：全局总账按 name 只算 24，旧前端却按插件逐行相加成 48。 */
function createSharedToolSavingsReport(generatedAt) {
  return createSavingsReport(generatedAt, {
    alwaysLoadedTools: 1,
    alwaysLoadedTokens: 24,
    plugins: [
      savingsPlugin('demo-shared-a', 'dsh-demo-shared-a', 24, [{ name: 'shared_tool', description: '两个插件共享的常驻工具', chars: 60, estimatedTokens: 24, deferred: false }]),
      savingsPlugin('demo-shared-b', 'dsh-demo-shared-b', 24, [{ name: 'shared_tool', description: '两个插件共享的常驻工具', chars: 60, estimatedTokens: 24, deferred: false }]),
    ],
  })
}

/** 工具名不同：24 + 16 = 40，应按插件正常累加。 */
function createDistinctToolSavingsReport(generatedAt) {
  return createSavingsReport(generatedAt, {
    alwaysLoadedTools: 2,
    alwaysLoadedTokens: 40,
    plugins: [
      savingsPlugin('demo-alpha', 'dsh-demo-alpha', 24, [{ name: 'tool_alpha', estimatedTokens: 24, deferred: false }]),
      savingsPlugin('demo-beta', 'dsh-demo-beta', 16, [{ name: 'tool_beta', estimatedTokens: 16, deferred: false }]),
    ],
  })
}

/** A（idle-heavy）与 B（active-heavy）都启用并共享 shared_tool；P 是受保护的启用插件，同样注册 shared_tool。 */
function createProtectedSharerSavingsReport(generatedAt) {
  return createSavingsReport(generatedAt, {
    alwaysLoadedTools: 1,
    alwaysLoadedTokens: 24,
    plugins: [
      savingsPlugin('demo-slim-a', 'dsh-demo-slim-a', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }]),
      savingsPlugin('demo-slim-b', 'dsh-demo-slim-b', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }], { status: 'active-heavy', used30d: 5 }),
      savingsPlugin('demo-slim-protected', 'dsh-demo-slim-protected', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }], { protected: true, status: 'protected', canToggle: false }),
    ],
  })
}

/** A 与已休眠插件 S 共享 shared_tool：S 未启用，不应阻止 A 的节省。 */
function createSleepingSharerSavingsReport(generatedAt) {
  return createSavingsReport(generatedAt, {
    alwaysLoadedTools: 1,
    alwaysLoadedTokens: 24,
    plugins: [
      savingsPlugin('demo-slim-a', 'dsh-demo-slim-a', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }]),
      savingsPlugin('demo-slim-sleeping', 'dsh-demo-slim-sleeping', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }], { enabled: false, configuredEnabled: false, status: 'sleeping' }),
    ],
  })
}

test('client.js: computeSelectionSavings 按工具名并集去重，不同工具名正常累加，deferred 不计入', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(typeof T.computeSelectionSavings, 'function', 'computeSelectionSavings 必须作为纯函数导出以便单测')

  // 两个插件共享同一个常驻工具：全局总账 24，预计节省只能是 24 / 1 个工具，绝不能是 48。
  const shared = T.computeSelectionSavings([
    savingsPlugin('a', 'dsh-a', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }]),
    savingsPlugin('b', 'dsh-b', 24, [{ name: 'shared_tool', estimatedTokens: 24, deferred: false }]),
  ], 24)
  assert.equal(shared.savedTokens, 24)
  assert.equal(shared.savedTools, 1)
  assert.equal(shared.savedSkillTokens, 0)
  assert.equal(shared.savedTotal, 24)
  assert.equal(shared.afterTokens, 0)
  assert.equal(shared.savedPercent, 100)

  // 工具名不同则正常累加：24 + 16 = 40，2 个工具；总量 80 时省 50%。
  const distinct = T.computeSelectionSavings([
    savingsPlugin('a', 'dsh-a', 24, [{ name: 'tool_alpha', estimatedTokens: 24, deferred: false }]),
    savingsPlugin('b', 'dsh-b', 16, [{ name: 'tool_beta', estimatedTokens: 16, deferred: false }]),
  ], 80)
  assert.equal(distinct.savedTokens, 40)
  assert.equal(distinct.savedTools, 2)
  assert.equal(distinct.savedTotal, 40)
  assert.equal(distinct.afterTokens, 40)
  assert.equal(distinct.savedPercent, 50)

  // 延迟加载（仅 deferred !== true 计入常驻税）不得计入；Skills 仍按插件逐项求和。
  const mixed = T.computeSelectionSavings([
    savingsPlugin('a', 'dsh-a', 24, [
      { name: 'always_tool', estimatedTokens: 24, deferred: false },
      { name: 'lazy_tool', estimatedTokens: 90, deferred: true },
    ], { skillTokens: 10, skills: [{ name: 'skill-a', estimatedTokens: 10 }] }),
    savingsPlugin('b', 'dsh-b', 0, [{ name: 'lazy_only', estimatedTokens: 70, deferred: true }], { skillTokens: 6, skills: [{ name: 'skill-b', estimatedTokens: 6 }] }),
  ], 40)
  assert.equal(mixed.savedTokens, 24, 'deferred 工具不得计入预计节省')
  assert.equal(mixed.savedTools, 1)
  assert.equal(mixed.savedSkillTokens, 16, 'Skills 提示词按插件求和')
  assert.equal(mixed.savedTotal, 40)
  assert.equal(mixed.afterTokens, 0)
  assert.equal(mixed.savedPercent, 100)
})

test('client.js: computeSelectionSavings 保留旧夹具 fallback，并把展示值截断到 beforeTokens', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports

  // tools 缺失/为空的旧夹具：保留旧口径兜底（累加 alwaysLoadedTools/Tokens），不凭空归零。
  const legacy = T.computeSelectionSavings([
    { alwaysLoadedTools: 2, alwaysLoadedTokens: 30, tools: [] },
    { alwaysLoadedTools: 1, alwaysLoadedTokens: 20 },
  ], 100)
  assert.equal(legacy.savedTools, 3)
  assert.equal(legacy.savedTokens, 50)
  assert.equal(legacy.savedTotal, 50)
  assert.equal(legacy.afterTokens, 50)
  assert.equal(legacy.savedPercent, 50)

  // 旧夹具没有逐工具明细，两个插件各报 24、全局总量 24：绝不能显示省 48、休眠后负数或 >100%。
  const capped = T.computeSelectionSavings([
    { alwaysLoadedTools: 1, alwaysLoadedTokens: 24, tools: [] },
    { alwaysLoadedTools: 1, alwaysLoadedTokens: 24, tools: [] },
  ], 24)
  assert.equal(capped.savedTokens, 24, '兜底值超过全局总账时必须截断')
  assert.equal(capped.savedTools, 2)
  assert.equal(capped.savedTotal, 24)
  assert.equal(capped.afterTokens, 0)
  assert.equal(capped.savedPercent, 100)

  // 空选择 / 缺失 summary：0 节省、0%，休眠后不为负。
  const empty = T.computeSelectionSavings([], 24)
  assert.deepEqual({ ...empty }, { savedTools: 0, savedTokens: 0, savedSkillTokens: 0, savedTotal: 0, afterTokens: 24, savedPercent: 0 })
  const noBefore = T.computeSelectionSavings([{ alwaysLoadedTools: 1, alwaysLoadedTokens: 24, tools: [] }], 0)
  assert.equal(noBefore.savedTotal, 0)
  assert.equal(noBefore.afterTokens, 0)
  assert.equal(noBefore.savedPercent, 0)
  assert.ok(noBefore.savedPercent <= 100)
})

test('client.js: computeSelectionSavings 按剩余启用提供者扣减共享工具（含 protected/active/未启用/已休眠）', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  const sharedTool = (tokens = 24) => ({ name: 'shared_tool', estimatedTokens: tokens, deferred: false })
  const a = savingsPlugin('plugin-a', 'dsh-a', 24, [sharedTool()])
  const b = savingsPlugin('plugin-b', 'dsh-b', 24, [sharedTool()])
  const all = [a, b]

  // 只选 A：B 仍启用并提供 shared_tool → 总账 24 不会下降，预计节省必须为 0（绝不是 24 或 48）。
  const onlyA = T.computeSelectionSavings([a], 24, all)
  assert.equal(onlyA.savedTools, 0, '共享工具仍由未选中的启用插件提供时不得计工具数')
  assert.equal(onlyA.savedTokens, 0, '共享工具仍由未选中的启用插件提供时不得计 token')
  assert.equal(onlyA.savedTotal, 0)
  assert.equal(onlyA.afterTokens, 24, '休眠 A 后总账仍是 B 的 ~24 tokens')
  assert.equal(onlyA.savedPercent, 0)

  // 同时选 A+B：剩余启用提供者为空 → 共享工具只省一次 24 / 1 个工具。
  const both = T.computeSelectionSavings([a, b], 24, all)
  assert.equal(both.savedTools, 1)
  assert.equal(both.savedTokens, 24)
  assert.equal(both.savedTotal, 24)
  assert.equal(both.afterTokens, 0)
  assert.equal(both.savedPercent, 100)

  // 未传 allPlugins 时保持旧行为：只在选中插件内部按 name 去重（兼容既有两参调用）。
  const legacyCall = T.computeSelectionSavings([a], 24)
  assert.equal(legacyCall.savedTools, 1)
  assert.equal(legacyCall.savedTokens, 24)
  assert.equal(legacyCall.afterTokens, 0)

  // 未选中的 protected 插件（enabled=true）仍提供同名工具：只选 A、甚至 A+B 都全选，也不能算省下。
  const protectedSharer = savingsPlugin('plugin-protected', 'dsh-protected', 24, [sharedTool()], { protected: true, status: 'protected', canToggle: false })
  const protectedAll = [a, b, protectedSharer]
  const withProtectedA = T.computeSelectionSavings([a], 24, protectedAll)
  assert.equal(withProtectedA.savedTools, 0)
  assert.equal(withProtectedA.savedTokens, 0)
  assert.equal(withProtectedA.afterTokens, 24)
  const withProtectedBoth = T.computeSelectionSavings([a, b], 24, protectedAll)
  assert.equal(withProtectedBoth.savedTools, 0, 'protected 启用插件仍提供 shared_tool，选完 A+B 也省不下')
  assert.equal(withProtectedBoth.savedTokens, 0)
  assert.equal(withProtectedBoth.afterTokens, 24)

  // A 还有独有工具：共享工具不计，但独有工具仍计入节省（独有 24 / 共享 16 / 总账 40 → 省 24，省 60%）。
  const aMixed = savingsPlugin('plugin-mixed', 'dsh-mixed', 40, [
    { name: 'own_tool', estimatedTokens: 24, deferred: false },
    { name: 'shared_tool', estimatedTokens: 16, deferred: false },
  ])
  const bMixed = savingsPlugin('plugin-mixed-peer', 'dsh-mixed-peer', 16, [{ name: 'shared_tool', estimatedTokens: 16, deferred: false }])
  const mixedAll = T.computeSelectionSavings([aMixed], 40, [aMixed, bMixed])
  assert.equal(mixedAll.savedTools, 1, '独有工具仍计 1 个，共享工具不计')
  assert.equal(mixedAll.savedTokens, 24)
  assert.equal(mixedAll.afterTokens, 16)
  assert.equal(mixedAll.savedPercent, 60)

  // 未启用 / 已休眠 / 未加载插件共享同名工具不阻止节省。
  const sleepingSharer = savingsPlugin('plugin-sleeping', 'dsh-sleeping', 24, [sharedTool()], { enabled: false, configuredEnabled: false, status: 'sleeping' })
  const disabledSharer = savingsPlugin('plugin-disabled', 'dsh-disabled', 24, [sharedTool()], { enabled: false, status: 'unloaded' })
  const sleepingAll = T.computeSelectionSavings([a], 24, [a, sleepingSharer, disabledSharer])
  assert.equal(sleepingAll.savedTools, 1, '已休眠/未启用插件共享同名工具不得阻止节省')
  assert.equal(sleepingAll.savedTokens, 24)
  assert.equal(sleepingAll.afterTokens, 0)
  assert.equal(sleepingAll.savedPercent, 100)

  // 即使 fixture 里已休眠插件误留 enabled=true，status=sleeping 也不应视作剩余提供者。
  const oddSleepingSharer = savingsPlugin('plugin-sleeping-odd', 'dsh-sleeping-odd', 24, [sharedTool()], { enabled: true, status: 'sleeping' })
  const oddAll = T.computeSelectionSavings([a], 24, [a, oddSleepingSharer])
  assert.equal(oddAll.savedTools, 1)
  assert.equal(oddAll.savedTokens, 24)
})

test('client.js: SlimView 预计节省按工具名去重：共享工具 24 → 0、工具数 1，绝不出现 48', async (t) => {
  const report = createSharedToolSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const slimView = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-view ps-view-slim')
  const slimCheckboxes = () => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf('选择休眠 ') === 0)
  const figureText = () => collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-figure'))
  const metaText = () => collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbarmeta'))

  assert.equal(slimCheckboxes().length, 2, '休眠减负应列出两个可勾选插件')
  assert.match(figureText(), /~24 tokens → ~24 tokens · 省 ~0 tokens（0%）/, '未勾选时不得凭空显示节省')

  // 勾选两个共享同一常驻工具的插件。
  slimCheckboxes()[0].props.onChange()
  slimCheckboxes()[1].props.onChange()
  await tick(5)

  assert.match(figureText(), /~24 tokens → ~0 tokens/, '休眠共享工具的两个插件后每轮上下文应归零')
  assert.match(figureText(), /省 ~24 tokens（100%）/, '共享工具只能省一次，绝不能显示 48')
  assert.match(metaText(), /常驻工具 1 个 \/ ~24 tokens/, '常驻工具数也必须按 name 去重为 1')
  assert.match(metaText(), /已选 2 \/ 2 个/)
  assert.doesNotMatch(collectText(slimView()), /48/, '休眠减负视图任何位置都不得出现 48')

  const barTrack = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-track')
  assert.match(String(barTrack.props['aria-label']), /已选 2 个插件，预计省下约 24 tokens（100%）/, '无障碍摘要也必须使用去重后的节省金额')

  // 确认框只列每个插件各自的工具数，不得再出现按插件相加的 token 文案。
  const requestConfirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('休眠所选（2）') === 0)[0]
  assert.ok(requestConfirm, '必须提供休眠所选确认入口')
  requestConfirm.props.onClick()
  await tick(5)
  const confirmBox = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-confirm ps-slimconfirm')
  assert.ok(confirmBox, '点击休眠所选必须打开确认框')
  const confirmText = collectText(confirmBox)
  assert.match(confirmText, /确认休眠 2 个插件/)
  assert.match(confirmText, /dsh-demo-shared-a · 1 个常驻工具/)
  assert.match(confirmText, /dsh-demo-shared-b · 1 个常驻工具/)
  assert.doesNotMatch(confirmText, /48/, '确认框不得出现按插件相加的 48')
  assert.doesNotMatch(confirmText, /tokens/, '确认框不得出现按插件相加的 token 文案')
})

test('client.js: SlimView 选中不同工具名的插件时正常累加（24 + 16 = 40）', async (t) => {
  const report = createDistinctToolSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const slimCheckboxes = () => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf('选择休眠 ') === 0)
  slimCheckboxes()[0].props.onChange()
  slimCheckboxes()[1].props.onChange()
  await tick(5)

  const figure = collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-figure'))
  assert.match(figure, /~40 tokens → ~0 tokens/, '不同工具名必须正常累加（24 + 16 = 40）')
  assert.match(figure, /省 ~40 tokens（100%）/, '不同工具名不得被错误去重')
  const meta = collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbarmeta'))
  assert.match(meta, /常驻工具 2 个 \/ ~40 tokens/, '工具数按插件正常累加为 2')
  assert.doesNotMatch(collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-view ps-view-slim')), /48/)
})

test('client.js: SlimView 只勾选共享工具插件 A 时，仍启用的 B 仍提供该工具 → 预计省 0、休眠后仍 ~24、工具数 0', async (t) => {
  const report = createSharedToolSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const slimView = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-view ps-view-slim')
  const checkboxFor = (part) => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf(part) !== -1)[0]
  const figureText = () => collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-figure'))
  const metaText = () => collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbarmeta'))

  // 只勾选 A；B 仍启用并继续提供 shared_tool，总账 24 不会下降。
  checkboxFor('dsh-demo-shared-a').props.onChange()
  await tick(5)
  assert.match(figureText(), /~24 tokens → ~24 tokens · 省 ~0 tokens（0%）/, '另一个启用插件仍提供共享工具时不得显示节省')
  assert.match(metaText(), /常驻工具 0 个 \/ ~0 tokens/, '工具数不得把仍由 B 提供的共享工具算成省下')
  assert.match(metaText(), /已选 1 \/ 2 个/)
  const barTrack = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-track')
  assert.match(String(barTrack.props['aria-label']), /已选 1 个插件，预计省下约 0 tokens（0%）/, 'aria-label 必须使用剩余启用提供者口径')
  assert.doesNotMatch(collectText(slimView()), /省 ~24|省 ~48|~24 tokens（100%）/, '只选 A 时不得出现 24/48 的虚假节省')

  // 确认框沿用同一口径：不出现按插件相加的 token 文案。
  const requestConfirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠所选（1）')[0]
  assert.ok(requestConfirm, '必须提供休眠所选确认入口')
  requestConfirm.props.onClick()
  await tick(5)
  const confirmBox = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-confirm ps-slimconfirm')
  assert.ok(confirmBox, '点击休眠所选必须打开确认框')
  const confirmText = collectText(confirmBox)
  assert.match(confirmText, /dsh-demo-shared-a · 1 个常驻工具/)
  assert.doesNotMatch(confirmText, /省|tokens/, '确认框不得出现按插件相加的 token 文案')
  findAll(confirmBox, (node) => node.type === 'button' && collectText(node) === '取消')[0].props.onClick()
  await tick(5)

  // 再把 B 也选上：剩余启用提供者为空，共享工具只省一次 24 / 1 个工具。
  checkboxFor('dsh-demo-shared-b').props.onChange()
  await tick(5)
  assert.match(figureText(), /~24 tokens → ~0 tokens/, '同时勾选 A+B 后每轮上下文应归零')
  assert.match(figureText(), /省 ~24 tokens（100%）/)
  assert.match(metaText(), /常驻工具 1 个 \/ ~24 tokens/)
})

test('client.js: SlimView 未选中的 protected / 其他启用插件仍提供共享工具时不得算作节省', async (t) => {
  const report = createProtectedSharerSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const slimView = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-view ps-view-slim')
  const checkboxes = () => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf('选择休眠 ') === 0)
  const checkboxFor = (part) => checkboxes().filter((node) => String(node.props['aria-label'] || '').indexOf(part) !== -1)[0]
  const figureText = () => collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-figure'))
  const metaText = () => collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbarmeta'))

  assert.equal(checkboxes().length, 2, '受保护的 P 不得进入休眠减负候选，只列出 A 与 B')

  // B（其他启用插件）仍注册 shared_tool：只选 A 不得算省。
  checkboxFor('dsh-demo-slim-a').props.onChange()
  await tick(5)
  assert.match(figureText(), /~24 tokens → ~24 tokens · 省 ~0 tokens（0%）/, '其他启用插件 B 仍提供 shared_tool，选 A 不得算省')
  assert.match(metaText(), /常驻工具 0 个 \/ ~0 tokens/)

  // 再选上 B：受保护的 P 仍启用并注册 shared_tool，A+B 全选也依旧省 0。
  checkboxFor('dsh-demo-slim-b').props.onChange()
  await tick(5)
  assert.match(figureText(), /~24 tokens → ~24 tokens · 省 ~0 tokens（0%）/, '受保护的启用插件仍提供同名工具，A+B 全选也省不下')
  assert.match(metaText(), /常驻工具 0 个 \/ ~0 tokens/)
  assert.match(metaText(), /已选 2 \/ 2 个/)
  assert.doesNotMatch(collectText(slimView()), /省 ~24|省 ~48|~24 tokens（100%）/, '不得把受保护插件仍提供的共享工具算成节省')
})

test('client.js: SlimView 未启用/已休眠插件共享同名工具不阻止节省（A 仍省 24 / 1 个工具）', async (t) => {
  const report = createSleepingSharerSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const checkboxes = () => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf('选择休眠 ') === 0)
  assert.equal(checkboxes().length, 1, '已休眠插件不在休眠减负候选里')
  checkboxes()[0].props.onChange()
  await tick(5)

  const figure = collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbar-figure'))
  assert.match(figure, /~24 tokens → ~0 tokens/, '已休眠插件不提供工具，选 A 后总账应归零')
  assert.match(figure, /省 ~24 tokens（100%）/, '已休眠同名工具不得阻止节省')
  const meta = collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-slimbarmeta'))
  assert.match(meta, /常驻工具 1 个 \/ ~24 tokens/, '工具数按剩余启用提供者口径计为 1')
})

test('client.js: sleep 成功横幅在 delta=0 且共享工具仍由未选插件提供时按剩余提供者估算为 0（effectiveNow=false）', async (t) => {
  const report = createSharedToolSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, init = {}) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === SLEEP_IDLE_URL) {
        calls.push({ url, body: init.body ? JSON.parse(init.body) : null })
        // 后端返回未变化的报告：before/after 总账 delta=0（effectiveNow=false，重启后才生效）。
        return jsonResponse({ ok: true, snapshotId: 'snap-shared-1', count: 1, changed: true, effectiveNow: false, report })
      }
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const checkboxFor = (part) => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf(part) !== -1)[0]
  checkboxFor('dsh-demo-shared-a').props.onChange()
  await tick(5)
  findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠所选（1）')[0].props.onClick()
  await tick(5)
  const confirmButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠 1 个插件')[0]
  assert.ok(confirmButton, '必须走 SlimView 的显式确认')
  confirmButton.props.onClick()
  await tick(20)

  const sleepCall = calls.filter((call) => call.url === SLEEP_IDLE_URL)[0]
  assert.ok(sleepCall, '必须 POST sleep-idle')
  assert.deepEqual(sleepCall.body.entryIds, ['demo-shared-a'], '只提交明确勾选的 A')
  const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-success') !== -1)
  assert.ok(banner, 'sleep-idle 成功必须展示成功横幅')
  const bannerText = collectText(banner)
  assert.match(bannerText, /已配置休眠 1 个吃灰插件/)
  assert.match(bannerText, /生效后，预计常驻工具减少 0 个，每轮省约 0 tokens/, 'delta=0 且 B 仍启用提供 shared_tool 时，横幅必须按剩余提供者估算为 0')
  assert.doesNotMatch(bannerText, /每轮省约 24 tokens|常驻工具减少 1 个|每轮省约 48 tokens/, '不得回退到逐插件相加的 24/1 虚假节省')
})

test('client.js: sleep 成功横幅在 delta=0（effectiveNow=false）且所选覆盖全部提供者时按 helper 显示预计 24 tokens / 1 个工具', async (t) => {
  const report = createSharedToolSavingsReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === SLEEP_IDLE_URL) return jsonResponse({ ok: true, snapshotId: 'snap-shared-2', count: 2, changed: true, effectiveNow: false, report })
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  const checkboxFor = (part) => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf(part) !== -1)[0]
  checkboxFor('dsh-demo-shared-a').props.onChange()
  checkboxFor('dsh-demo-shared-b').props.onChange()
  await tick(5)
  findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠所选（2）')[0].props.onClick()
  await tick(5)
  const confirmButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠 2 个插件')[0]
  assert.ok(confirmButton)
  confirmButton.props.onClick()
  await tick(20)

  const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-success') !== -1)
  assert.ok(banner, 'sleep-idle 成功必须展示成功横幅')
  const bannerText = collectText(banner)
  assert.match(bannerText, /已配置休眠 2 个吃灰插件/)
  assert.match(bannerText, /生效后，预计常驻工具减少 1 个，每轮省约 24 tokens/, 'effectiveNow=false 尚未生效时也应显示准确预计')
})

test('client.js: sleep 成功横幅在后端 before/after delta 非零时以后端为准，不被前端 helper 覆盖', async (t) => {
  const report = createSharedToolSavingsReport(new Date().toISOString())
  const afterReport = JSON.parse(JSON.stringify(report))
  afterReport.summary.alwaysLoadedTools = 0
  afterReport.summary.alwaysLoadedTokens = 0
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === SLEEP_IDLE_URL) return jsonResponse({ ok: true, snapshotId: 'snap-delta-1', count: 1, changed: true, effectiveNow: true, report: afterReport })
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'slim')

  // 前端 helper 在 B 仍启用时只算出省 0；但后端报告 before/after delta 为 1 个工具 / 24 tokens。
  const checkboxFor = (part) => findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf(part) !== -1)[0]
  checkboxFor('dsh-demo-shared-a').props.onChange()
  await tick(5)
  findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠所选（1）')[0].props.onClick()
  await tick(5)
  findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠 1 个插件')[0].props.onClick()
  await tick(20)

  const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-success') !== -1)
  assert.ok(banner, 'sleep-idle 成功必须展示成功横幅')
  const bannerText = collectText(banner)
  assert.match(bannerText, /常驻工具减少 1 个，每轮省约 24 tokens/, 'delta 非零时以后端总账差值为准')
  assert.doesNotMatch(bannerText, /生效后，预计/, 'effectiveNow=true 时不应走预计文案')
})

test('client.js: the stylesheet keeps the 3D cockpit alive inside a fixed-height host container', () => {
  const css = extractStyleText(CLIENT_SOURCE)

  const root = ruleDeclarations(css, '.ps-root')
  assert.ok(root, 'client.js must declare the .ps-root rule')
  assert.ok(/(^|;)height:100%/.test(root), '.ps-root must fill the fixed-height host container (height:100%)')
  assert.ok(/(^|;)min-height:100%/.test(root), '.ps-root must keep min-height:100% so it still fills a short host')
  assert.ok(/(^|;)max-height:100%/.test(root), '.ps-root must never grow past the host height, otherwise it cannot scroll inside it')
  assert.ok(/(^|;)overflow:hidden/.test(root), '.ps-root must clip; the body zone owns the vertical scroll')
  assert.match(css, /\.ps-shell-body\{[^}]*overflow-y:auto/, '.ps-shell-body must scroll vertically inside the host container')
  assert.match(css, /\.ps-shell-body\{[^}]*overflow-x:hidden/, '.ps-shell-body must never show a horizontal scrollbar')
  const innerChildren = ruleDeclarations(css, '.ps-shell-body-inner>*')
  assert.ok(innerChildren, 'client.js must declare a .ps-shell-body-inner > * rule')
  assert.ok(/flex-shrink:0/.test(innerChildren), 'every block inside the scrolling body must keep its natural height')

  const directChildren = ruleDeclarations(css, '.ps-root>*')
  assert.ok(directChildren, 'client.js must declare a .ps-root > * rule')
  assert.ok(
    /flex-shrink:0/.test(directChildren),
    'every direct child of .ps-root needs flex-shrink:0, otherwise .ps-hero / .ps-upgrade / .ps-details collapse into a 2px line inside a fixed-height flex column',
  )

  const pluginCards = ruleDeclarations(css, '.ps-root .ps-plugins>*')
  assert.ok(pluginCards, 'client.js must declare a .ps-root .ps-plugins > * rule')
  assert.ok(/flex-shrink:0/.test(pluginCards), 'plugin cards must not be squeezed either')
})

test('client.js: after a cross-version upgrade the live version wins and the stale update pill is suppressed', async (t) => {
  const storageMap = new Map()
  // 升级前在 v0.2.0 生成的体检报告，升级后还留在 localStorage 里。
  const staleReport = createSampleReport(new Date().toISOString(), 2)
  staleReport.summary.selfVersion = '0.2.0'
  staleReport.summary.selfLatestVersion = '0.3.0'
  staleReport.summary.selfUpdateAvailable = true
  storageMap.set(STORAGE_KEY, JSON.stringify(staleReport))
  const quick = createQuickCheck()
  quick.selfVersion = '0.3.0'

  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(quick)
      return jsonResponse(staleReport)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine, 'the brand title line must be rendered')
  const badge = findOne(titleLine, (node) => node.props && node.props.className === 'ps-selfversion')
  assert.ok(badge, 'the live self version must win over the stale cached report')
  assert.equal(collectText(badge), 'v0.3.0')
  assert.match(String(badge.props.title), /当前运行版本 v0\.3\.0/)
  const staleEntries = findAll(titleLine, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-updatebtn') !== -1)
  assert.equal(staleEntries.length, 1, 'the title line must still offer an honest 检查更新 entry')
  assert.match(collectText(staleEntries[0]), /检查更新/, 'an outdated update must never claim a new version')
  assert.doesNotMatch(collectText(titleLine), /一键更新到|有新版本/, 'an outdated update entry coming from the stale report must be suppressed')
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /当前运行 v0\.3\.0/)
  assert.match(collectText(inst.tree), /这份体检报告来自 v0\.2\.0/)
})

test('client.js: the live self version shows up before any checkup report exists', async (t) => {
  const quick = createQuickCheck()
  quick.selfVersion = '0.3.0'
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(quick)
      throw new Error('unexpected request ' + url)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine, 'the brand title line must be rendered')
  const badge = findOne(titleLine, (node) => node.props && node.props.className === 'ps-selfversion')
  assert.ok(badge, 'the live self version must be visible without any report')
  assert.equal(collectText(badge), 'v0.3.0')
})

test('client.js: without any self version source the title line stays versionless', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  assert.ok(titleLine, 'the brand title line must be rendered')
  assert.equal(
    findAll(titleLine, (node) => node.props && String(node.props.className || '').indexOf('ps-selfversion') !== -1).length,
    0,
    'a missing version must never be replaced by a hardcoded one',
  )
})

test('client.js: with auto quick-check disabled Page sends zero quick-check requests and falls back honestly', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  report.summary.selfVersion = '0.2.0'
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(report)],
    [AUTO_QUICK_CHECK_KEY, 'off'],
  ])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      return jsonResponse(createQuickCheck())
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  assert.equal(calls.length, 0, 'Page mount must not fire quick-check when 开机快检 is turned off')
  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  const badge = findOne(titleLine, (node) => node.props && node.props.className === 'ps-selfversion')
  assert.ok(badge, 'cached report selfVersion remains visible as fallback')
  assert.equal(collectText(badge), 'v0.2.0')
  assert.match(String(badge.props.title), /上次体检报告/)
})

test('client.js: matching live and report versions keep the self update pill visible without mismatch note', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  report.summary.selfVersion = '0.3.0'
  report.summary.selfLatestVersion = '0.3.1'
  report.summary.selfUpdateAvailable = true
  report.summary.selfUpdate = {
    packageName: 'dsh-plugin-slim',
    currentVersion: '0.3.0',
    latestVersion: '0.3.1',
    compatibleLatestVersion: '0.3.1',
    targetVersion: '0.3.1',
    hasUpdate: true,
    checkedAt: report.generatedAt,
    canDirectUpgrade: true,
    upgradeCommand: 'dsh plugin add dsh-plugin-slim@0.3.1',
  }
  report.summary.canDirectUpgrade = true
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const quick = createQuickCheck()
  quick.selfVersion = '0.3.0'

  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(quick)
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const titleLine = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-titleline')
  const badge = findOne(titleLine, (node) => node.props && node.props.className === 'ps-selfversion')
  const updateButton = findOne(titleLine, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-updatebtn') !== -1)
  assert.equal(collectText(badge), 'v0.3.0')
  assert.ok(updateButton, 'same-version report must keep the self-update entry visible')
  assert.match(collectText(updateButton), /一键更新到 v0\.3\.1/)
  assert.doesNotMatch(collectText(inst.tree), /这份体检报告来自/)
})

/** 一个可做升级检测的社区插件报告：带升级命令、合法 issuesUrl 与可覆盖的升级检测状态。 */
function createUpdateProbeReport(generatedAt, overrides = {}) {
  const report = createUpgradeReport(generatedAt, { canDirectUpgrade: true })
  report.plugins[0].issuesUrl = 'https://github.com/fanyingnie2163663/dsh-ops/issues'
  report.plugins[0].compatibleUpdateStatus = overrides.compatibleUpdateStatus || 'unchecked'
  report.plugins[0].compatibleUpdateVersion = overrides.compatibleUpdateVersion || null
  report.plugins[0].latestVersion = overrides.latestVersion || null
  return report
}

test('client.js: a report cached by an older plugin version is silently refreshed exactly once', async (t) => {
  const staleReport = createSampleReport(new Date().toISOString(), 2)
  staleReport.summary.selfVersion = '0.2.0'
  const freshReport = createSampleReport(new Date().toISOString(), 2)
  freshReport.summary.selfVersion = '0.3.0'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(staleReport)]])
  const quick = createQuickCheck()
  quick.selfVersion = '0.3.0'
  const calls = []
  let releaseRefresh = null
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve })

  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(quick)
      if (isReportUrl(url)) {
        await refreshGate
        return jsonResponse(freshReport)
      }
      throw new Error('unexpected request ' + url)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  assert.equal(calls.filter((url) => isReportUrl(url)).length, 1, 'a stale cross-version report must trigger exactly one silent refresh')

  const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-refresh') !== -1)
  assert.ok(banner, 'the silent refresh must be announced with a clear banner')
  assert.match(collectText(banner), /轻装已更新至 v0\.3\.0/)
  assert.match(collectText(banner), /正在刷新体检与升级检测入口/)

  releaseRefresh()
  await tick(20)
  assert.equal(calls.filter((url) => isReportUrl(url)).length, 1, 'the silent refresh must never loop')
  assert.equal(
    findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-refresh') !== -1).length,
    0,
    'the refresh banner must disappear once the fresh report lands',
  )
})

test('client.js: a report from the same plugin version is never re-scanned automatically', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 2)
  report.summary.selfVersion = '0.3.0'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const quick = createQuickCheck()
  quick.selfVersion = '0.3.0'
  const calls = []

  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(quick)
      if (isReportUrl(url)) return jsonResponse(report)
      throw new Error('unexpected request ' + url)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(30)

  assert.equal(calls.filter((url) => isReportUrl(url)).length, 0, 'the same plugin version must never trigger an automatic re-scan')
  assert.equal(
    findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-refresh') !== -1).length,
    0,
    'no refresh banner may appear without a version mismatch',
  )
})

test('client.js: the diagnosis box walks 查询是否有适配新版 → 正在检测适配新版… → 一键升级到 v0.7.0', async (t) => {
  const report = createUpdateProbeReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const calls = []

  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === RELEASE_URL) {
        const updated = createUpdateProbeReport(new Date().toISOString(), {
          compatibleUpdateStatus: 'available',
          compatibleUpdateVersion: '0.7.0',
          latestVersion: '0.7.0',
        })
        return jsonResponse({
          ok: true,
          checkedAt: new Date().toISOString(),
          resolvedCount: 1,
          cachedCount: 0,
          failedCount: 0,
          warnings: [],
          report: updated,
        })
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.ok(diag, 'an issue card must render a diagnosis area')
  assert.match(collectText(diag), /还没核对过是否有适配新版/, 'the unchecked state must say so honestly')
  const queryButton = findAll(diag, (node) => node.type === 'button' && collectText(node) === '查询是否有适配新版')[0]
  assert.ok(queryButton, 'the unchecked state must offer a one-click 查询是否有适配新版')

  queryButton.props.onClick()
  assert.match(collectText(inst.tree), /正在检测适配新版…/, 'the in-flight state must be visible immediately, never a blank wait')
  assert.match(collectText(inst.tree), /正在查询 npm 公开版本清单/, 'the in-flight state must explain what it is doing')

  const releaseCall = calls.find((call) => call.url === RELEASE_URL)
  assert.ok(releaseCall, 'the query must POST api/plugin-slim/check-releases')
  assert.equal(releaseCall.options.method, 'POST')
  const body = JSON.parse(releaseCall.options.body)
  assert.deepEqual(body.packages, ['dsh-ops'], 'the query must target exactly this one plugin')
  assert.equal(body.force, true, 'the query must bypass the local release cache for a live answer')

  await tick(20)

  const after = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.match(collectText(after), /已检测到适配当前 DSH 的新版/, 'the available state must state the outcome')
  assert.match(collectText(after), /v0\.7\.0/, 'the available state must name the target version')
  const upgradeButton = findAll(after, (node) => node.type === 'button' && collectText(node) === '一键升级到 v0.7.0')[0]
  assert.ok(upgradeButton, 'the available state must offer 一键升级到 v0.7.0')
  assert.ok(
    findAll(after, (node) => node.type === 'button' && collectText(node) === '重新查询')[0],
    'the available state must keep a light 重新查询 entry',
  )
})

test('client.js: when npm has no compatible release the diagnosis box highlights the one-click bilingual issue button', async (t) => {
  const report = createUpdateProbeReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const calls = []

  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === RELEASE_URL) {
        const updated = createUpdateProbeReport(new Date().toISOString(), {
          compatibleUpdateStatus: 'none',
          latestVersion: '0.9.9',
        })
        return jsonResponse({
          ok: true,
          checkedAt: new Date().toISOString(),
          resolvedCount: 0,
          cachedCount: 0,
          failedCount: 0,
          warnings: [],
          report: updated,
        })
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  const queryButton = findAll(diag, (node) => node.type === 'button' && collectText(node) === '查询是否有适配新版')[0]
  assert.ok(queryButton)
  queryButton.props.onClick()
  await tick(20)

  const after = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  const text = collectText(after)
  assert.match(text, /已查询 npm，暂无适配当前 DSH 的新版本/, 'the none state must say the truth in plain words')
  assert.match(text, /当前最新：v0\.9\.9/, 'the none state must report the latest published version')

  const primary = findAll(after, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn-primary') !== -1)[0]
  assert.ok(primary, 'the none state must highlight the one-click issue button instead of making users click a failing upgrade')
  assert.match(collectText(primary), /一键去仓库提适配 Issue/)
  assert.match(collectText(primary), /↗/)
  assert.equal(primary.props.target, '_blank')
  assert.ok(
    findAll(after, (node) => node.type === 'button' && collectText(node) === '重新查询')[0],
    'the none state must keep a light 重新查询 entry',
  )
})

test('client.js: installation bundle plugins never get an update-query entry', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true, installationBundle: true })
  report.plugins[0].issuesUrl = 'https://github.com/fanyingnie2163663/dsh-ops/issues'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const diag = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-diag')
  assert.ok(diag)
  assert.equal(
    findAll(diag, (node) => node.type === 'button' && collectText(node).includes('查询是否有适配新版')).length,
    0,
    'installation bundle plugins must never offer an update query',
  )
  assert.equal(
    findAll(diag, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn') !== -1).length,
    0,
    'installation bundle plugins must never offer an issue link',
  )
})


test('client.js: the milestone timeline title follows the milestone count instead of a hardcoded 4', async (t) => {
  const report = createEraReport(new Date().toISOString(), { era: [{ entryId: 'demo-new', name: 'dsh-demo-new', publishedAt: '2026-12-02T10:05:00.000Z' }] })
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const milestones = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-milestones')
  assert.ok(milestones, 'the milestone timeline must be rendered')
  const milestoneText = collectText(milestones)
  assert.match(milestoneText, /5 个时代里程碑说明/, 'the milestone title must follow the anchor count')
  assert.match(milestoneText, /DeepSeek-V4\.1-Flash-1214/)
  assert.match(milestoneText, /2026-12-14/)

  // 锚点变少时标题必须跟着变，绝不写死。
  const trimmed = createEraReport(new Date().toISOString(), { era: [] })
  trimmed.summary.milestones = trimmed.summary.milestones.slice(0, 2)
  const trimmedMap = new Map([[STORAGE_KEY, JSON.stringify(trimmed)]])
  const second = loadClient({
    storageMap: trimmedMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(trimmed)
    },
  })
  const inst2 = second.harness.mount(second.PageComponent)
  t.after(() => inst2.unmount())
  await tick(20)
  const trimmedMilestones = findOne(inst2.tree, (node) => node.props && node.props.className === 'ps-milestones')
  assert.ok(trimmedMilestones)
  assert.match(collectText(trimmedMilestones), /2 个时代里程碑说明/, 'a shorter anchor list must produce a shorter title')
})

test('client.js: a report cached by an older version without overlap data degrades safely', async (t) => {
  const legacy = createSampleReport(new Date().toISOString(), 2)
  delete legacy.overlapGroups
  delete legacy.summary.overlapGroupCount
  delete legacy.summary.overlapReducibleTokens
  legacy.plugins.forEach((plugin) => { delete plugin.overlaps })
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(legacy)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(legacy)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  openView(inst, 'all')
  const text = collectText(inst.tree)
  assert.match(text, /插件清单/, 'an old cached report must still render the plugin list')
  assert.match(text, /dsh-demo-idle/)

  // 旧报告完全没有重合数据：功能重合视图必须安全降级为空状态，绝不崩、绝不多报。
  openView(inst, 'overlaps')
  const overlapText = collectText(inst.tree)
  assert.match(overlapText, /干净：没有发现功能撞车/, 'an old report without overlap data must degrade to a clean state')
  assert.doesNotMatch(overlapText, /工具撞名/, 'no overlap group may be invented out of thin air')
  const overlapTab = findOne(inst.tree, (node) => node.props && node.props.id === 'ps-viewtab-overlaps')
  assert.ok(overlapTab, 'the 功能重合 view must always exist')
  assert.doesNotMatch(collectText(overlapTab), /[1-9]/, 'the 功能重合 badge must stay empty without overlap data')
})

test('client.js: the 冲突与重合 tab shows up on demand and renders a horizontal group comparison', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  // 一级视图导航固定五个视图；功能重合视图常驻，有重合时直接显示分组数。
  const tabs = findAll(inst.tree, (node) => node.type === 'button' && node.props && typeof node.props.id === 'string' && node.props.id.indexOf('ps-viewtab-') === 0)
  const ids = tabs.map((tab) => tab.props.id)
  assert.ok(ids.indexOf('ps-viewtab-overlaps') !== -1, 'the 功能重合 view must exist')
  assert.equal(ids[ids.indexOf('ps-viewtab-slim') + 1], 'ps-viewtab-overlaps', 'the 功能重合 view must sit right after 休眠减负')
  const overlapTab = findOne(inst.tree, (node) => node.props && node.props.id === 'ps-viewtab-overlaps')
  assert.match(collectText(overlapTab), /功能重合/)
  assert.match(collectText(overlapTab), /4/, 'the 功能重合 view must show the group count')

  // 总览不再有 3 张入口卡：「功能重合」改由「当前最值得做的事」里的真实动作按钮直达。
  assert.equal(findAll(inst.tree, isEntryCard).length, 0, 'the overview must no longer render entry cards')
  const queue = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  assert.ok(queue, 'the todo queue must be rendered')
  assert.match(collectText(queue), /当前最值得做的事/)
  assert.match(collectText(queue), /发现 4 组功能重合/)
  const overlapAction = findAll(queue, (node) => node.type === 'button' && collectText(node) === '去清理重合 →')[0]
  assert.ok(overlapAction, 'the overlap todo must carry a real action button')
  overlapAction.props.onClick()
  assert.equal(currentViewId(inst.tree), 'overlaps', 'the todo action must jump straight to 功能重合')

  openOverlapsTab(inst)
  await tick(5)

  const board = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlboard')
  assert.ok(board, 'the group comparison board must be rendered')
  const groups = findAll(board, (node) => node.props && String(node.props.className || '').indexOf('ps-ovlgroup') === 0)
  assert.equal(groups.length, 4, 'every overlap group must get its own comparison card')

  const boardText = collectText(board)
  assert.match(boardText, /工具撞名冲突/)
  assert.match(boardText, /原生能力重合/)
  assert.match(boardText, /同类功能多装/)
  assert.match(boardText, /web_search/, 'the matched feature pills must be shown')
  assert.match(boardText, /DSH 已内置，但当前未开启/, 'a native capability that is not enabled must be labelled honestly')
  assert.match(boardText, /DeepSeek-V4\.1-Flash-1214 \+ DSH 0\.3 内置 Computer Use/)
  assert.match(boardText, /若依赖精确坐标级操作，可继续保留。/, 'the keepWhen scenario must be shown')
  const primaryBadges = findAll(board, (node) => node.props && node.props.className === 'ps-ovlprimary')
  assert.equal(primaryBadges.length, 4, 'every overlap group must render a real ps-ovlprimary badge node')
  assert.match(boardText, /高频使用 · 建议保留/, 'the active-keep verdict must be rendered')
  assert.match(boardText, /高置信 · 建议淘汰/, 'the likely-redundant verdict must be rendered')
  assert.match(boardText, /近 30 天用量未知/, 'an unknown usage window must never be faked')
  assert.match(boardText, /仅延迟加载 · 0 常驻税/, 'a real deferred-only member must say so')
  assert.match(boardText, /忽略此组提示/)

  const sleepButtons = findAll(board, (node) => node.type === 'button' && collectText(node).indexOf('留主将，休眠其余') === 0)
  assert.equal(sleepButtons.length, 2, 'native-off and active-keep groups must NOT offer a sleep button; only 2 groups have real redundant members')
  assert.match(collectText(board), /留主将，休眠其余 1 个/)
})

test('client.js: 留主将，休眠其余 goes through an inline confirmation and posts to sleep-idle', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === SLEEP_IDLE_URL) {
        return jsonResponse({ ok: true, snapshotId: 'snap-demo-1', count: 1, changed: true, effectiveNow: true, report })
      }
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openOverlapsTab(inst)
  await tick(5)

  const openButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('留主将，休眠其余') === 0)[0]
  assert.ok(openButton, 'the sleep action must be available')
  openButton.props.onClick()
  await tick(5)

  const confirm = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlconfirm')
  assert.ok(confirm, 'an inline confirmation bar must open before anything is written')
  assert.equal(calls.filter((call) => call.url === SLEEP_IDLE_URL).length, 0, 'opening the confirmation must not write anything')
  assert.match(collectText(confirm), /保留主将，休眠其余 1 个插件/)
  assert.match(collectText(confirm), /dsh-demo-web-fetcher/)
  assert.match(collectText(confirm), /默认不勾选，请逐项确认后才会写入/, '重合确认框必须声明默认不勾选')
  assert.doesNotMatch(collectText(confirm), /默认全选/, '任务单 17 红线：绝不再声称默认全选')

  // 任务单 17 红线：打开确认框时默认一个都不勾选，空选择必须拦住提交，绝不偷偷休眠。
  const checkbox = findOne(confirm, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox')
  assert.ok(checkbox)
  assert.notEqual(checkbox.props.checked, true, 'opening the confirmation must leave the redundant member unchecked')
  const blocked = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('请至少选择 1 个插件') === 0)[0]
  assert.ok(blocked, 'an empty selection must block the confirmation')
  assert.equal(blocked.props.disabled, true)
  // 即使绕过 disabled 直接触发确认，空选择也绝不允许 POST。
  blocked.props.onClick()
  await tick(5)
  assert.equal(calls.filter((call) => call.url === SLEEP_IDLE_URL).length, 0, 'an empty selection must never reach the API')

  // 逐项勾选后确认，才允许走既有 sleep-idle 写盘闭环。
  const confirm2 = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlconfirm')
  const checkbox2 = findOne(confirm2, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox')
  assert.notEqual(checkbox2.props.checked, true, 're-render must not silently pre-check anything')
  checkbox2.props.onChange()
  await tick(5)
  const confirmButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('确认休眠 1 个已选插件') === 0)[0]
  assert.ok(confirmButton, 'after explicitly checking one item the confirm button must become callable')
  assert.equal(confirmButton.props.disabled, false)
  confirmButton.props.onClick()
  await tick(20)

  const sleepCall = calls.find((call) => call.url === SLEEP_IDLE_URL)
  assert.ok(sleepCall, 'the confirmation must POST api/plugin-slim/sleep-idle')
  assert.equal(sleepCall.options.method, 'POST')
  assert.deepEqual(JSON.parse(sleepCall.options.body).entryIds, ['demo-web-fetcher'], 'only the confirmed entry may be sent')
  assert.match(collectText(inst.tree), /已配置休眠 1 个重合插件/)
})

test('client.js: 忽略此组提示 stores a stable fingerprint and 恢复显示 brings the group back', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openOverlapsTab(inst)
  await tick(5)

  const dismissButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '忽略此组提示')[0]
  assert.ok(dismissButton)
  dismissButton.props.onClick()
  await tick(10)

  const stored = JSON.parse(storageMap.get(DISMISSED_OVERLAPS_KEY))
  assert.ok(Array.isArray(stored), 'the dismissed groups must be stored in their own localStorage key')
  assert.equal(stored.length, 1)
  assert.match(stored[0], /^group:tool-conflict:web-search-fetch\|demo-legacy-web@/, 'fingerprint must include member version signature')

  // 一级视图计数与总览提示必须从 4 同步降到 3。
  assert.match(collectText(findOne(inst.tree, (node) => node.props && node.props.id === 'ps-viewtab-overlaps')), /3/)
  openView(inst, 'overview')
  const queue = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  assert.ok(queue, 'the overview must keep the todo queue')
  assert.match(collectText(queue), /发现 3 组功能重合/, 'the overview 功能重合 count must drop to 3')

  // 切回「全部插件」视图，确认被忽略组的成员卡片胶囊已真正隐藏（P1-1）。
  openView(inst, 'all')
  await tick(5)
  const cardsAfterDismiss = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-plugin')
  const legacyCard = cardsAfterDismiss.find((card) => collectText(card).indexOf('dsh-demo-legacy-web') !== -1)
  assert.ok(legacyCard)
  assert.equal(
    findAll(legacyCard, (node) => node.props && String(node.props.className || '').indexOf('ps-ovlchip') === 0).length,
    0,
    'dismissing a group must hide the overlap chip on its member plugin card',
  )
  openOverlapsTab(inst)
  await tick(5)

  const board = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlboard')
  assert.equal(
    findAll(board, (node) => node.props && String(node.props.className || '').indexOf('ps-ovlgroup') === 0).length,
    3,
    'a dismissed group must disappear from the comparison board',
  )
  assert.match(collectText(inst.tree), /已忽略 1 组提示/)

  // 成员升级版本号后，旧静默指纹必须失效、分组重新浮出（P1-2）。
  const upgradedReport = createOverlapReport(new Date().toISOString())
  upgradedReport.plugins.find((p) => p.entryId === 'demo-legacy-web').version = '9.9.9'
  const storageMapUpgraded = new Map([
    [STORAGE_KEY, JSON.stringify(upgradedReport)],
    [DISMISSED_OVERLAPS_KEY, JSON.stringify(stored)],
  ])
  const upgraded = loadClient({
    storageMap: storageMapUpgraded,
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(upgradedReport)),
  })
  const instUpgraded = upgraded.harness.mount(upgraded.PageComponent)
  t.after(() => instUpgraded.unmount())
  await tick(20)
  openOverlapsTab(instUpgraded)
  await tick(5)
  const boardUpgraded = findOne(instUpgraded.tree, (node) => node.props && node.props.className === 'ps-ovlboard')
  assert.equal(
    findAll(boardUpgraded, (node) => node.props && String(node.props.className || '').indexOf('ps-ovlgroup') === 0).length,
    4,
    'upgrading a member version must invalidate the old dismissal fingerprint',
  )

  const restore = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '恢复显示')[0]
  assert.ok(restore, 'a restore action must be available')
  restore.props.onClick()
  await tick(10)

  assert.equal(JSON.parse(storageMap.get(DISMISSED_OVERLAPS_KEY)).length, 0)
  const board2 = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlboard')
  assert.equal(
    findAll(board2, (node) => node.props && String(node.props.className || '').indexOf('ps-ovlgroup') === 0).length,
    4,
    'restoring must bring every group back',
  )
})

test('client.js: a plugin card shows one compact overlap chip and an expandable explanation', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'all')

  const chips = findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-ovlchip') === 0)
  assert.ok(chips.length >= 3, 'only the plugins that really overlap may show a chip')
  assert.match(collectText(chips[0]), /功能重合 ×1/)

  assert.equal(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-ovlnote').length, 0, 'the explanation starts collapsed')
  chips[0].props.onClick()
  await tick(5)

  const note = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlnote')
  assert.ok(note, 'clicking the chip must expand the explanation')
  const noteText = collectText(note)
  assert.match(noteText, /工具撞名冲突/)
  assert.match(noteText, /web_search/)
  assert.match(noteText, /若依赖特定付费搜索引擎配额/)
  const jump = findAll(note, (node) => node.type === 'button' && collectText(node) === '查看分组对照')[0]
  assert.ok(jump, 'the note must offer a direct jump into the group comparison')
  jump.props.onClick()
  await tick(5)
  assert.equal(currentViewId(inst.tree), 'overlaps', 'the chip must jump straight into the 功能重合 view')
})

test('client.js: the shareable checkup markdown replaces every local path with <local-path> and leaks no secret', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  report.summary.patchPath = 'C:\\Users\\Alice Smith\\.dsh\\cordis.patch.yml'
  report.summary.snapshotsDir = 'C:\\Users\\Alice Smith\\.dsh\\plugin-slim\\snapshots'
  report.summary.usageWindowLabel = '路径：C:\\Users\\Alice\\.dsh sk-secretwindow1234567890'
  report.overlapGroups[0].summary = '路径：C:\\Users\\Alice Smith\\.dsh\\plugins 与 路径：/Users/alice/x 与 路径：\\\\fileserver\\share\\x 与 路径：~/.dsh'
  report.overlapGroups[0].keepWhen = 'see /Users/Alice Smith/private-notes and \\\\fileserver\\My Share Folder\\notes and [click](https://evil.example) ![px](https://tracker.example/x.png)'
  report.overlapGroups[1].keepWhen = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890SECRETBODY\n-----END RSA PRIVATE KEY-----'
  report.overlapGroups[2].summary = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload.signature123 and api_key = sk-abcdef1234567890abcdef'

  const { sandbox } = loadClient({
    storageMap: new Map(),
    fetchImpl: async () => { throw new Error('the shareable checkup must never hit the network') },
  })
  const exports = sandbox.__pluginSlimTestExports
  assert.ok(exports && typeof exports.buildShareableCheckupMarkdown === 'function', 'the pure markdown builder must be exported for tests')

  const markdown = exports.buildShareableCheckupMarkdown(report)
  assert.match(markdown, /^# 轻装 · 插件体检单/)
  assert.match(markdown, /## 一、运行时与版本/)
  assert.match(markdown, /## 二、常驻 Token 账本/)
  assert.match(markdown, /## 三、DSH 版本兼容排查/)
  assert.match(markdown, /## 四、冲突与重合/)
  assert.match(markdown, /## 五、时代分布/)
  assert.match(markdown, /<local-path>/, 'every local path must be replaced by the placeholder')

  assert.doesNotMatch(markdown, /Alice/)
  assert.doesNotMatch(markdown, /C:\\Users/)
  assert.doesNotMatch(markdown, /\/Users\/alice/i)
  assert.doesNotMatch(markdown, /private-notes/)
  assert.doesNotMatch(markdown, /Share Folder/)
  assert.doesNotMatch(markdown, /fileserver/)
  assert.doesNotMatch(markdown, /~\/\.dsh/)
  assert.doesNotMatch(markdown, /cordis\.patch\.yml/)
  assert.doesNotMatch(markdown, /snapshots/)
  assert.doesNotMatch(markdown, /MIIEowIBAAKCAQEA/)
  assert.doesNotMatch(markdown, /END RSA PRIVATE KEY/)
  assert.doesNotMatch(markdown, /supersecretpayload/)
  assert.doesNotMatch(markdown, /sk-abcdef1234567890abcdef/)
  assert.doesNotMatch(markdown, /sk-secretwindow1234567890/)
  assert.doesNotMatch(markdown, /https:\/\/evil\.example/)
  assert.doesNotMatch(markdown, /https:\/\/tracker\.example/)
  assert.match(markdown, /<redacted>/, 'a leaked credential must be masked')
})

test('client.js: the 复制体检单 button copies the sanitized markdown and confirms for three seconds', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent, clipboardCalls } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const button = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '复制体检单')[0]
  assert.ok(button, 'the header must offer a restrained 复制体检单 action')
  button.props.onClick()
  await tick(20)

  assert.equal(clipboardCalls.length, 1, 'clicking must copy exactly one payload')
  assert.match(clipboardCalls[0], /^# 轻装 · 插件体检单/)
  const copied = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '已复制 ✓')[0]
  assert.ok(copied, 'the button must confirm the copy')

  // 确认态必须真的停留三秒：客户端用 3000ms 定时器复位「已复制 ✓」，
  // 测试沙箱只压缩「开机快检」的启动延迟，不会再把这个复位定时器压成 0ms。
  await tick(1200)
  assert.ok(
    findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '已复制 ✓')[0],
    'the confirmation must survive the first half of the three-second window',
  )

  await tick(2100)
  assert.ok(
    findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '复制体检单')[0],
    'the confirmation must clear itself once the three-second window is over',
  )
})

test('client.js: the community issue template is a tidy English + 中文 bilingual body with real path redaction', async (t) => {
  const report = createUpdateProbeReport(new Date().toISOString())
  // 真实塞入多种危险本地路径（带空格 Windows 盘符、UNC、引号 POSIX、括号 POSIX、~ 家目录），同时保留公开 https 链接与末尾 emoji 截断。
  report.plugins[0].compat.reason =
    'see https://github.com/org/repo open "C:\\Users\\Alice Smith\\.dsh\\cordis.yml" and \\\\fileserver\\share\\secret.txt and \'/Users/alice/.dsh/x\' (/home/bob/cfg) path=/var/log/a ~/.dsh/b'
  report.plugins[0].compat.repairHint = 'a'.repeat(199) + '\uD83D\uDE00'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  const issueLink = findAll(inst.tree, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn') !== -1)[0]
  assert.ok(issueLink, 'a community plugin with a valid https repository must get an issue link')
  const href = issueLink.props.href
  const title = decodeURIComponent(href.split('title=')[1].split('&body=')[0])
  assert.equal(title, '[DSH Compat] dsh-ops@0.5.7 is incompatible with DSH 0.3.0-rc.1 / 暂不适配 DSH 0.3.0-rc.1')

  const prefilled = decodeURIComponent(href.split('body=')[1])
  assert.match(prefilled, /## English\n\n- \*\*Plugin\*\*: dsh-ops/, 'Markdown paragraph spacing must be preserved')
  assert.match(prefilled, /\n\n## 中文\n\n- \*\*插件\*\*：dsh-ops/)
  assert.match(prefilled, /\[local path omitted \/ 本地路径已省略\]/)
  assert.match(prefilled, /https:\/\/github\.com\/org\/repo/, 'public https URLs must not be mangled by drive-letter redaction')
  assert.match(prefilled, /Auto-generated by DSH plugin "Plugin Slim \(轻装\)"/)
  assert.match(prefilled, /不含任何本地路径、配置或会话数据/)

  assert.doesNotMatch(prefilled, /Alice|Smith|fileserver|bob|cordis\.yml|secret\.txt/i, 'usernames, UNC hosts and private filenames must all be redacted')
  assert.doesNotMatch(prefilled, /\/Users\/|\/home\/|\/var\/|~\//i, 'POSIX and home directory paths must be redacted')
  assert.doesNotMatch(prefilled, /\\\\fileserver/i, 'UNC paths must be redacted')
  assert.ok(prefilled.length < 4000, 'the prefilled body must stay short enough for a safe URL')
})

test('client.js: P1 regressions — re-check clears stale upgrade error, empty upgradeCommand never fakes 已复制, and check-update error stays honest', async (t) => {
  const report = createUpdateProbeReport(new Date().toISOString())
  report.plugins[0].compat.upgradeCommand = ''
  report.summary.canDirectUpgrade = false
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'compat')

  assert.equal(findAll(inst.tree, (node) => node.type === 'code' && node.props.className === 'ps-diag-cmd').length, 0, 'empty upgradeCommand must not render an empty code box')
  assert.doesNotMatch(collectText(inst.tree), /已复制 ✓/, 'empty upgradeCommand must never falsely show 已复制 ✓')
  assert.ok(findAll(inst.tree, (node) => node.type === 'a' && String(node.props.className || '').indexOf('ps-issuebtn') !== -1).length >= 1, 'fallback issue link stays accessible')

  // Part 2: stale upgrade error cleared on check-update, and failed check-update does not say 升级没有完成.
  const report2 = createUpdateProbeReport(new Date().toISOString())
  const refreshedReport = createUpdateProbeReport(new Date().toISOString())
  refreshedReport.plugins[0].compatibleUpdateStatus = 'available'
  refreshedReport.plugins[0].compatibleUpdateVersion = '0.7.0'
  let checkCount = 0
  const { harness: h2, PageComponent: Page2 } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report2)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/upgrade') {
        return jsonResponse({ ok: false, code: 'NO_COMPATIBLE_VERSION', error: '暂无适配当前 DSH 的新版本' }, 409)
      }
      if (url === 'api/plugin-slim/check-releases') {
        checkCount += 1
        if (checkCount === 1) return jsonResponse({ ok: true, report: refreshedReport })
        return jsonResponse({ ok: false, code: 'INVALID_INPUT', error: '查询参数异常' }, 400)
      }
      return jsonResponse(report2)
    },
  })
  const inst2 = h2.mount(Page2)
  t.after(() => inst2.unmount())
  await tick(20)
  openView(inst2, 'compat')

  const directBtn = findAll(inst2.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')[0]
  assert.ok(directBtn)
  directBtn.props.onClick()
  await tick(20)
  assert.match(collectText(inst2.tree), /暂无适配当前 DSH 的新版本/)

  const probeBtn = findAll(inst2.tree, (node) => node.type === 'button' && collectText(node) === '查询是否有适配新版')[0]
  assert.ok(probeBtn)
  probeBtn.props.onClick()
  await tick(20)
  assert.match(collectText(inst2.tree), /一键升级到 v0\.7\.0/)
  assert.equal(findAll(inst2.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-diag-result-error') !== -1).length, 0, 'stale upgrade error banner must clear after re-checking')

  const recheckBtn = findAll(inst2.tree, (node) => node.type === 'button' && collectText(node) === '重新查询')[0]
  assert.ok(recheckBtn)
  recheckBtn.props.onClick()
  await tick(20)
  assert.match(collectText(inst2.tree), /查询适配新版没有完成/, 'check-releases error must not blame upgrade')
  assert.doesNotMatch(collectText(inst2.tree), /升级没有完成/)
})

test('client.js: Task 18 CSS & security gates — ps-spin, dark drawer scroll, repoUrl/semver/HTML guard', async () => {
  const { sandbox } = loadClient({})
  const testExports = sandbox.__pluginSlimTestExports
  const css = CLIENT_SOURCE
  assert.match(css, /@keyframes ps-spin\{to\{transform:rotate\(360deg\)\}\}/, 'ps-spin keyframes must exist')
  assert.match(css, /\.ps-drawerhost\{\$\{THEME_VARS\};position:fixed;inset:0;z-index:9000/, 'drawerhost must have valid fixed positioning')
  assert.match(css, /:root\[data-theme="dark"\] \.ps-drawerhost/, 'drawerhost must inherit dark theme vars')
  assert.match(css, /\.ps-drawerhost-body\.ps-root\{[^}]*overflow-y:auto/, 'drawer body must stay vertically scrollable')
  assert.match(css, /\.ps-root>\*\{flex-shrink:0\}/, 'fixed-height anti-collapse guard must stay intact')

  assert.equal(testExports.safeRepoUrl('https://github.com/owner/repo/'), 'https://github.com/owner/repo')
  assert.equal(testExports.repoLinkLabel('https://github.com/owner/repo'), 'GitHub')
  assert.equal(testExports.repoLinkLabel('https://gitlab.com/group/sub/repo'), '仓库')
  assert.equal(testExports.safeRepoUrl('javascript:alert(1)'), '')
  assert.equal(testExports.safeRepoUrl('data:text/html,boom'), '')
  assert.equal(testExports.safeRepoUrl('https://user:pass@github.com/owner/repo'), '')
  assert.equal(testExports.safeRepoUrl('https://evil.example/owner/repo'), '')

  assert.deepEqual({ ...testExports.buildSelfUpgradeRequest('0.4.0') }, { entryId: 'dsh-plugin-slim', version: '0.4.0' })
  assert.equal(testExports.buildSelfUpgradeRequest('https://evil.example/pwn.tgz'), null)
  assert.equal(testExports.buildSelfUpgradeRequest('latest'), null)
  assert.equal(testExports.buildSelfUpgradeRequest(''), null)

  const md = testExports.buildShareableCheckupMarkdown({
    generatedAt: '2026-12-15T00:00:00.000Z',
    summary: { selfVersion: '0.3.0', runtimeVersion: '0.3.0-rc.2', totalPlugins: 1, manageablePlugins: 1, alwaysLoadedTools: 0, alwaysLoadedTokens: 0, totalSkills: 2, totalSkillTokens: 120 },
    plugins: [{ entryId: 'x', name: '<img onerror=alert(1)>', version: '1.0.0', status: 'zero-burden', skillCount: 2, skillTokens: 120 }],
    overlapGroups: [],
  })
  assert.doesNotMatch(md, /<img/, 'shareable markdown must neutralize raw HTML tags')
})

test('client.js: Task 18 drawer, self-update check, failedPackages retry, and single-shot stale cache refresh', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 2)
  report.summary.canDirectUpgrade = true
  report.summary.totalSkills = 2
  report.summary.totalSkillTokens = 96
  report.summary.selfUpdate = {
    packageName: 'dsh-plugin-slim',
    currentVersion: '0.3.0',
    latestVersion: '0.3.0',
    compatibleLatestVersion: '0.3.0',
    targetVersion: '0.3.0',
    hasUpdate: false,
    checkedAt: new Date().toISOString(),
    canDirectUpgrade: true,
    upgradeCommand: 'dsh plugin add dsh-plugin-slim@0.3.0',
  }
  report.plugins[0].repoUrl = 'https://github.com/example/idle-plugin'
  report.plugins[0].hasClientPanel = true
  report.plugins[0].skills = [{ name: 'design-skill', description: 'UI design prompt', chars: 32, estimatedTokens: 18 }]
  report.plugins[0].skillCount = 1
  report.plugins[0].skillTokens = 18
  report.plugins[0].totalContextTokens = (report.plugins[0].alwaysLoadedTokens || 0) + 18
  report.plugins.push({
    entryId: 'primary-design',
    name: 'dsh-primary-design',
    version: '1.0.0',
    description: 'Primary design skill',
    status: 'active-heavy',
    enabled: true,
    configuredEnabled: true,
    canToggle: true,
    protected: false,
    alwaysLoadedTools: 1,
    deferredTools: 0,
    alwaysLoadedTokens: 100,
    skillCount: 1,
    skillTokens: 20,
    totalContextTokens: 120,
    used30d: 10,
    tools: [],
    skills: [{ name: 'primary-skill', description: 'Primary UI skill', chars: 30, estimatedTokens: 20 }],
    repoUrl: 'https://github.com/example/primary-design',
  })
  report.overlapGroups = [
    {
      id: 'group:domain:frontend-design',
      kind: 'peer-overlap',
      title: '前端设计与视觉创作 · 功能重合',
      summary: '2 个插件功能重合',
      reducibleTokens: 18,
      reducibleSkillTokens: 18,
      reducibleTools: 0,
      primaryEntryId: report.plugins[1].entryId,
      redundantEntryIds: [report.plugins[0].entryId],
      matchedFeatures: ['前端设计'],
      members: [
        { entryId: report.plugins[1].entryId, name: report.plugins[1].name, isPrimary: true, verdict: 'primary', used30d: 10, alwaysLoadedTokens: 100, skillCount: 1, skillTokens: 20, canToggle: true, enabled: true },
        { entryId: report.plugins[0].entryId, name: report.plugins[0].name, isPrimary: false, verdict: 'likely-redundant', used30d: 0, alwaysLoadedTokens: 100, skillCount: 1, skillTokens: 18, canToggle: true, enabled: true },
      ],
    },
  ]

  const requests = []
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url, init) => {
      const parsedBody = init && typeof init.body === 'string' ? JSON.parse(init.body) : null
      requests.push({ url, body: parsedBody })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/check-releases') {
        if (parsedBody && Array.isArray(parsedBody.packages) && parsedBody.packages.includes('dsh-plugin-slim')) {
          const next = JSON.parse(JSON.stringify(report))
          next.summary.selfUpdate.hasUpdate = true
          next.summary.selfUpdate.latestVersion = '0.4.0'
          next.summary.selfUpdate.compatibleLatestVersion = '0.4.0'
          next.summary.selfUpdate.targetVersion = '0.4.0'
          next.summary.selfLatestVersion = '0.4.0'
          next.summary.selfUpdateAvailable = true
          return jsonResponse({ ok: true, resolvedCount: 1, cachedCount: 0, failedCount: 0, failedPackages: [], warnings: [], report: next })
        }
        if (parsedBody && Array.isArray(parsedBody.packages) && parsedBody.packages.includes('alpha@1.0.0')) {
          return jsonResponse({ ok: true, resolvedCount: 1, cachedCount: 0, failedCount: 0, failedPackages: [], warnings: [], report })
        }
        return jsonResponse({ ok: true, resolvedCount: 1, cachedCount: 0, failedCount: 1, failedPackages: ['alpha@1.0.0'], warnings: ['timeout'], report })
      }
      if (url === 'api/plugin-slim/upgrade') {
        return jsonResponse({ ok: true, entryId: 'dsh-plugin-slim', from: '0.3.0', to: '0.4.0', application: 'applied', changed: true, report })
      }
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  // 1. Check self-update -> 一键更新到 v0.4.0 -> POST upgrade
  const checkBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('检查更新'))[0]
  assert.ok(checkBtn, 'header should show 检查更新 button')
  checkBtn.props.onClick()
  await tick(20)
  const selfReq = requests.find((r) => r.url === 'api/plugin-slim/check-releases' && r.body && Array.isArray(r.body.packages) && r.body.packages[0] === 'dsh-plugin-slim')
  assert.ok(selfReq && selfReq.body.force === true, 'self update check must force-query dsh-plugin-slim')
  const upgradeSelfBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('一键更新到 v0.4.0'))[0]
  assert.ok(upgradeSelfBtn, 'detected update must show 一键更新到 v0.4.0')
  upgradeSelfBtn.props.onClick()
  await tick(20)
  assert.ok(requests.some((r) => r.url === 'api/plugin-slim/upgrade' && r.body && r.body.entryId === 'dsh-plugin-slim' && r.body.version === '0.4.0'))

  // 2. Partial npm check failure -> 仅重试失败的 1 项 sends failedPackages
  const eraBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('核对代际'))[0]
  assert.ok(eraBtn)
  eraBtn.props.onClick()
  await tick(20)
  const retryFailedBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('仅重试失败的 1 项'))[0]
  assert.ok(retryFailedBtn, 'partial npm failure must expose 仅重试失败的 N 项 button')
  retryFailedBtn.props.onClick()
  await tick(20)
  assert.ok(requests.some((r) => r.url === 'api/plugin-slim/check-releases' && r.body && Array.isArray(r.body.packages) && r.body.packages[0] === 'alpha@1.0.0' && r.body.force === true))

  // 3. Open Detail Drawer -> inspect Skills & GitHub -> dependent/panel confirm -> jump to overlaps closes drawer & highlights group without opening sleep confirm
  openView(inst, 'all')
  const detailBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '详情')[0]
  assert.ok(detailBtn)
  detailBtn.props.onClick()
  await tick(10)
  const drawer = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-drawerhost')[0]
  assert.ok(drawer, 'detail drawer must open')
  assert.match(collectText(drawer), /design-skill/)
  assert.ok(findAll(drawer, (node) => node.type === 'a' && node.props.href === 'https://github.com/example/idle-plugin').length >= 1, 'drawer must show GitHub link')
  const drawerSleepBtn = findAll(drawer, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
  assert.ok(drawerSleepBtn)
  drawerSleepBtn.props.onClick()
  await tick(10)
  assert.match(collectText(inst.tree), /确认休眠/, 'drawer sleep must confirm before disabling a plugin with a client panel')
  const jumpOverlapBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('前端设计与视觉创作'))[0]
  assert.ok(jumpOverlapBtn)
  jumpOverlapBtn.props.onClick()
  await tick(10)
  assert.equal(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-drawerhost').length, 0, 'jumping to overlaps must close drawer')
  assert.equal(findAll(inst.tree, (node) => node.props && String(node.props.className || '').includes('ps-ovlgroup-highlight')).length, 1, 'target overlap group must be highlighted')
  assert.equal(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-ovlconfirm').length, 0, 'jumping from drawer must not open sleep confirm')

  // 4. Stale cached report auto-refreshes AT MOST ONCE even after quick-check resolves liveSelfVersion
  const stale = createSampleReport(new Date().toISOString(), 1)
  delete stale.overlapGroups
  delete stale.summary.selfUpdate
  let reportFetchCount = 0
  const { harness: hStale, PageComponent: PageStale } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(stale)]]),
    quickCheckInstant: false,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      reportFetchCount += 1
      return jsonResponse(stale)
    },
  })
  const instStale = hStale.mount(PageStale)
  t.after(() => instStale.unmount())
  await tick(30)
  assert.equal(reportFetchCount, 1, 'stale cached report must auto-refresh at most once per mount')

  // 5. Task 19 structural visual components: .ps-ledgerbar (Overview), .ps-ovlbarrow (per-member bars in Overlaps), .ps-slimmicro (Slim)
  const instVis = harness.mount(PageComponent)
  t.after(() => instVis.unmount())
  await tick(20)
  assert.ok(findOne(instVis.tree, (n) => n.props && n.props.className === 'ps-ledgerbar'), 'Overview must render dual-ledger stacked bar .ps-ledgerbar')
  openView(instVis, 'overlaps')
  const ovlBarRows = findAll(instVis.tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.split(' ').includes('ps-ovlbarrow'))
  assert.equal(ovlBarRows.length, 2, 'Overlaps view must render one proportional bar row per member')
  openView(instVis, 'slim')
  assert.ok(findAll(instVis.tree, (n) => n.props && n.props.className === 'ps-slimmicro').length >= 1, 'Slim view must render per-row proportional burden micro bar')
})


// ===== 任务单 19 · DS v2 旗舰视觉层守卫（MiniMax-M4）=====
test('client.js: Task 19 DS v2 design system layer — tokens, surfaces, motion and drawer gates', () => {
  const css = extractStyleText(CLIENT_SOURCE)
  assert.ok(css.includes('DS v2'), 'the DS v2 layer must stay in the stylesheet')
  assert.ok(/@keyframes ps-scan-bar\{/.test(css), 'the 2px laser scan bar animation must exist')
  assert.ok(/\.ps-root \.ps-scanbar\{[^}]*height:2px/.test(css), 'the scan bar must stay a 2px hairline')
  assert.ok(/\.ps-root \.ps-viewnav\{[^}]*border-radius:13px/.test(css), 'the segmented nav must stay a rounded pill bar')
  assert.ok(/\.ps-root \.ps-viewtab\[aria-selected="true"\]/.test(css), 'the active segmented tab must keep an elevated state')
  assert.ok(/\.ps-drawerhost\.ps-drawerhost\{[^}]*position:fixed/.test(css), 'the drawer host must stay viewport level')
  assert.ok(/\.ps-drawerhost \.ps-drawerhost-panel\{[^}]*width:min\(440px,100vw\)/.test(css), 'the drawer panel width must stay min(440px,100vw)')
  assert.ok(/backdrop-filter:blur\(4px\)/.test(css), 'the drawer mask must keep a subtle blur')
  assert.ok(/\.ps-drawerhost \.ps-drawerhost-body\{[^}]*overflow-y:auto/.test(css), 'the drawer body must stay independently scrollable')
  assert.ok(/--ps-f-border:rgba\(255,255,255,\.09\)/.test(css), 'dark mode must use a hairline translucent border')
  assert.ok(/tabular-nums/.test(css), 'key numbers must stay tabular')
  assert.ok(/prefers-reduced-motion:reduce/.test(css), 'motion must stay opt-out')
})
// ===== 任务单 20 · Track B 前端彻底重塑回归（2 区 Flex 壳层 / 新总览 / 轻量自更新 / 防卡死 / 品牌绿） =====

test('client.js: 任务单 20 · the shell is a 2-zone flex column and the sticky appbar is gone for good', () => {
  const css = extractStyleText(CLIENT_SOURCE)
  const root = ruleDeclarations(css, '.ps-root')
  assert.ok(/display:flex/.test(root) && /flex-direction:column/.test(root), 'the shell must be a vertical flex column')
  assert.ok(/(^|;)overflow:hidden/.test(root), '.ps-root must clip; only .ps-shell-body scrolls')
  assert.match(css, /\.ps-shell-top\{[^}]*flex:0 0 auto/, 'the top zone must keep its natural height')
  assert.match(css, /\.ps-root>\.ps-shell-body\{[^}]*flex:1 1 auto[^}]*min-height:0/, 'the body zone must own the remaining height')
  assert.match(css, /\.ps-shell-body\{[^}]*overflow-y:auto[^}]*overflow-x:hidden/, 'the body zone owns both scroll axes')
  assert.match(css, /\.ps-shell-body-inner>\*\{flex-shrink:0\}/, 'body blocks must never collapse')
  assert.doesNotMatch(css, /ps-appbar[^{}]*\{[^}]*position:sticky/, 'the deprecated position: sticky appbar must be gone')
})

test('client.js: 任务单 20 · 总览 drops the duplicate entry cards, renders real todo actions and a Top 5 burden ranking', async (t) => {
  // A. 有兼容问题时：待办队列必须给出真实动作按钮，且总览不得同时说「当前没有需要排查的插件」。
  const issueReport = createIssueReport(new Date().toISOString())
  const issueClient = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(issueReport)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(issueReport)),
  })
  const issueInst = issueClient.harness.mount(issueClient.PageComponent)
  t.after(() => issueInst.unmount())
  await tick(20)
  assert.equal(findAll(issueInst.tree, isEntryCard).length, 0, 'the three duplicate entry cards must be gone')
  const issueQueue = findOne(issueInst.tree, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  assert.ok(issueQueue, 'the todo queue must be rendered')
  assert.match(collectText(issueQueue), /当前最值得做的事/)
  const compatAction = findAll(issueQueue, (node) => node.type === 'button' && collectText(node) === '去兼容排查 →')[0]
  assert.ok(compatAction, 'a real compat issue must render a real action button')
  const issueOverview = findOne(issueInst.tree, (node) => node.props && node.props.className === 'ps-view ps-view-overview')
  assert.doesNotMatch(collectText(issueOverview), /当前没有需要排查的插件/, 'the overview must never contradict its own todo queue')
  compatAction.props.onClick()
  assert.equal(currentViewId(issueInst.tree), 'compat', 'the compat todo must jump straight to 兼容排查')

  // B. 上下文大户 Top 5：按 alwaysLoadedTokens + skillTokens 降序，点击可打开右侧详情抽屉。
  const report = createOverlapReport(new Date().toISOString())
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent, sandbox } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report)),
  })
  const T = sandbox.__pluginSlimTestExports
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const queue = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  assert.ok(queue, 'the todo queue must be rendered')
  assert.match(collectText(queue), /当前最值得做的事/)
  const overlapAction = findAll(queue, (node) => node.type === 'button' && collectText(node) === '去清理重合 →')[0]
  assert.ok(overlapAction, 'the overlap todo must render a real action button')
  overlapAction.props.onClick()
  assert.equal(currentViewId(inst.tree), 'overlaps', 'the todo action must jump straight to 功能重合')
  openView(inst, 'overview')

  const panel = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-panel ps-topburden')
  assert.ok(panel, 'the Top 5 burden panel must be rendered')
  assert.match(collectText(panel), /上下文大户 Top 5/)
  const expected = T.topBurdenPlugins(report.plugins, 5)
  assert.ok(expected.length >= 3, 'the overlap sample report must expose real burden rows')
  for (let i = 1; i < expected.length; i += 1) {
    assert.ok(expected[i - 1].totalTokens >= expected[i].totalTokens, 'Top 5 must be sorted by alwaysLoadedTokens + skillTokens desc')
  }
  const rows = findAll(panel, (node) => node.props && String(node.props.className || '').indexOf('ps-burdenrow') === 0)
  assert.equal(rows.length, Math.min(5, expected.length), 'the panel must render at most five rows')
  // 任务单 21：Top 5 每行标题现在带来源徽章，因此改为「名称前缀一致 + 徽章存在」双重断言。
  rows.forEach((row, i) => {
    const nameText = collectText(findOne(row, (node) => node.props && node.props.className === 'ps-burdenname'))
    assert.ok(nameText.indexOf(expected[i].name) === 0, 'the rendered ranking must match the sorted burden list')
    const badge = findOne(row, (node) => node.props && String(node.props.className || '').indexOf('ps-origin') === 0)
    assert.ok(badge, '任务单 21 · Top 5 每行必须渲染来源徽章')
    assert.equal(badge.props['data-origin'], expected[i].pluginOrigin, 'Top 5 来源徽章必须与 pluginOrigin 一致')
  })

  const drawerText = () => findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-drawerhost') === 0).map(collectText).join('')
  const before = drawerText()
  rows[0].props.onClick()
  await tick(10)
  const after = drawerText()
  assert.ok(after.indexOf(expected[0].name) !== -1, 'clicking a Top 5 row must open the right-hand detail drawer')
  assert.ok(after.length >= before.length)
})

test('client.js: 任务单 20 · an all-zero report renders the healthy pass card instead of an empty todo box', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 3)
  report.overlapGroups = []
  report.summary.idleHeavyPlugins = 0
  report.summary.idleHeavyTools = 0
  report.summary.idleHeavyTokens = 0
  report.summary.reduciblePercent = 0
  report.summary.dataComplete = true
  report.summary.compatIssueCount = 0
  report.plugins.forEach((plugin) => {
    plugin.compat = null
    plugin.highFriction = false
    plugin.status = 'zero-burden'
    plugin.alwaysLoadedTokens = 0
    plugin.alwaysLoadedTools = 0
    plugin.skills = []
    plugin.skillTokens = 0
  })
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report)),
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const queue = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  assert.ok(queue, 'the todo queue panel must still be rendered')
  assert.match(collectText(queue), /当前无待办项/, 'an all-zero report must render the healthy pass card')
  assert.equal(findAll(queue, (node) => node.type === 'button').length, 0, 'the healthy card must not fake any action button')
})

test('client.js: 任务单 20 · a static-fallback tools source labels the ledger honestly', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 3)
  report.summary.toolsSource = 'static-fallback'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report)),
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)

  const badge = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-staticbadge')
  assert.ok(badge, 'the ledger must carry a 静态估算 badge when toolsSource is static-fallback')
  assert.match(collectText(badge), /静态估算/)
  assert.ok(String(badge.props.title || '').length > 10, 'the badge must explain itself on hover')
})

test('client.js: 任务单 20 · 检查更新 is a lightweight in-place pill that never locks the page', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 3)
  report.summary.selfUpdate = { hasUpdate: false, currentVersion: '0.9.0', latestVersion: '0.9.0' }
  const calls = []
  let release = null
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent, sandbox } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === RELEASE_URL) {
        await new Promise((resolve) => { release = resolve })
        return jsonResponse({
          ok: true,
          lightweight: true,
          checkedAt: new Date().toISOString(),
          selfUpdate: { hasUpdate: true, targetVersion: '9.9.9', upgradeCommand: 'npm i -g dsh-plugin-slim@9.9.9' },
        })
      }
      return jsonResponse(report)
    },
  })
  const T = sandbox.__pluginSlimTestExports
  const payload = T.buildSelfUpdateCheckRequest()
  assert.equal(payload.lightweight, true, 'the self-update check must be lightweight')
  assert.equal(payload.force, true)

  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openView(inst, 'all')
  await tick(5)

  const checkButton = findAll(inst.tree, (node) => node.type === 'button' && /检查更新/.test(collectText(node)))[0]
  assert.ok(checkButton, 'the title line must expose a 检查更新 entry')
  checkButton.props.onClick()
  await tick(10)

  const call = calls.filter((entry) => entry.url === RELEASE_URL)[0]
  assert.ok(call, 'the check must POST api/plugin-slim/check-releases')
  assert.equal(JSON.parse(call.options.body).lightweight, true)
  assert.equal(findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-scanbar') === 0).length, 0, 'a lightweight check must never open the 3-step scan bar')
  const toggles = findAll(inst.tree, (node) => node.type === 'button' && /^(休眠|唤醒)$/.test(collectText(node).trim()))
  assert.ok(toggles.length > 0, 'plugin cards must still be rendered')
  assert.ok(toggles.every((button) => !button.props.disabled), 'a lightweight check must not lock the global busy state')

  release()
  await tick(20)
  assert.match(collectText(inst.tree), /9\.9\.9/, 'the lightweight response must switch the self-update pill in place to the new target version')

  const latest = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === RELEASE_URL) return jsonResponse({ ok: true, lightweight: true, checkedAt: new Date().toISOString(), selfUpdate: { hasUpdate: false } })
      return jsonResponse(report)
    },
  })
  const latestInst = latest.harness.mount(latest.PageComponent)
  t.after(() => latestInst.unmount())
  await tick(20)
  const latestButton = findAll(latestInst.tree, (node) => node.type === 'button' && /检查更新/.test(collectText(node)))[0]
  assert.ok(latestButton)
  latestButton.props.onClick()
  await tick(20)
  assert.match(collectText(latestInst.tree), /已是最新 ✓/, 'the pill must switch in place to 已是最新 ✓')
})

test('client.js: 任务单 20 · request() carries a timeout guard', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => jsonResponse({}) })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(T.REQUEST_TIMEOUT_MS, 25000)
  assert.equal(T.REQUEST_TIMEOUT_LONG_MS, 45000)
  assert.equal(T.requestTimeoutMs('report', {}), 25000)
  assert.equal(T.requestTimeoutMs('upgrade', {}), 45000)
  assert.equal(T.requestTimeoutMs('check-releases', {}), 45000)
  assert.equal(T.requestTimeoutMs('check-releases', { lightweight: true }), 25000)
  assert.equal(T.requestTimeoutMs('report', { timeoutMs: 1500 }), 1500)
  assert.match(CLIENT_SOURCE, /AbortController/, 'the timeout guard must abort the in-flight request')
  assert.match(CLIENT_SOURCE, /REQUEST_TIMEOUT/, 'a timeout must surface a REQUEST_TIMEOUT error code')
  assert.match(T.disabledReason('toggle:demo', true), /休眠\/唤醒配置并等待 DSH 热重载/)
  assert.equal(T.disabledReason('', false), '补丁文件当前不可写，请点击「重新体检」确认文件权限')
  assert.equal(T.disabledReason('', true), '')
})

test('client.js: 任务单 20 · a failed 留主将，休眠其余 clears busy and the other groups stay clickable', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const calls = []
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, options) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === SLEEP_IDLE_URL) throw new Error('模拟补丁写入失败')
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  openOverlapsTab(inst)
  await tick(5)

  const sleepButtons = () => findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('留主将，休眠其余') === 0)
  assert.equal(sleepButtons().length, 2, 'two groups offer a sleep action')
  sleepButtons()[0].props.onClick()
  await tick(5)
  const confirmBox = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlconfirm')
  assert.ok(confirmBox, 'the inline confirmation must be reachable')
  const defaultCheckbox = findOne(confirmBox, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox')
  assert.ok(defaultCheckbox)
  assert.notEqual(defaultCheckbox.props.checked, true, 'default selection must be empty')
  const emptyConfirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('请至少选择 1 个插件') === 0)[0]
  assert.ok(emptyConfirm, 'an empty selection must block the confirmation')
  assert.equal(emptyConfirm.props.disabled, true)
  emptyConfirm.props.onClick()
  await tick(10)
  assert.equal(calls.filter((entry) => entry.url === SLEEP_IDLE_URL).length, 0, 'an empty selection must never POST sleep-idle')
  // 逐项勾选后再提交：失败路径仍必须清理 busy，且其他组保持可点。
  defaultCheckbox.props.onChange()
  await tick(5)
  const confirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('确认休眠 1 个已选插件') === 0)[0]
  assert.ok(confirm, 'the inline confirmation must become callable after checking an item')
  confirm.props.onClick()
  await tick(30)

  assert.ok(calls.some((entry) => entry.url === SLEEP_IDLE_URL), 'the confirmation must POST sleep-idle')
  const rest = sleepButtons()
  assert.ok(rest.length >= 1, 'the untouched group must keep its own action')
  assert.ok(rest.every((button) => !button.props.disabled), 'a failed operation must never leave busy stuck')
})

test('client.js: 任务单 20 · the brand green is unified through THEME_VARS and the primary button', () => {
  const css = extractStyleText(CLIENT_SOURCE)
  assert.match(CLIENT_SOURCE, /--ps-accent:var\(--ps-f-accent\)/, 'the accent alias must point at the brand green')
  assert.match(CLIENT_SOURCE, /--ps-focus:var\(--ps-f-focus\)/)
  assert.match(css, /\.ps-root \.ps-btn-primary\{[^}]*linear-gradient\(180deg,var\(--ps-f-accent2\),var\(--ps-accent\)\)/, 'the primary button must use the unified brand green')
})

test('client.js: 任务单 20 审计门禁 · STYLE_TEXT braces stay strictly balanced and core shell/overview rules live at top-level depth 0', () => {
  const css = extractStyleText(CLIENT_SOURCE)
  let depth = 0
  let minDepth = 0
  let inComment = false
  let inQuote = ''
  const depths = {}
  const topLevelSelectors = [
    '.ps-shell-top{',
    '.ps-shell-body{',
    '.ps-shell-body-inner{',
    '.ps-overviewgrid{',
    '.ps-root .ps-panel{',
    '.ps-root .ps-burdenrow{',
    '.ps-root .ps-ledgerbar{',
    '.ps-root .ps-view{',
  ]
  const nestedOnlySelectors = [
    '.ps-root .ps-ledger{grid-template-columns:1fr}',
    '.ps-root .ps-ovlcompare{grid-template-columns:1fr}',
  ]
  for (let index = 0; index < css.length; index += 1) {
    const ch = css[index]
    const next = css[index + 1]
    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false
        index += 1
      }
      continue
    }
    if (inQuote) {
      if (ch === '\\') {
        index += 1
        continue
      }
      if (ch === inQuote) inQuote = ''
      continue
    }
    if (ch === '/' && next === '*') {
      inComment = true
      index += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    for (const selector of topLevelSelectors) {
      if (css.startsWith(selector, index)) {
        if (!depths[selector]) depths[selector] = []
        depths[selector].push(depth)
      }
    }
    for (const selector of nestedOnlySelectors) {
      if (css.startsWith(selector, index)) {
        if (!depths[selector]) depths[selector] = []
        depths[selector].push(depth)
      }
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth < minDepth) minDepth = depth
    }
  }
  assert.equal(minDepth, 0, 'STYLE_TEXT must never have an unmatched closing brace')
  assert.equal(depth, 0, 'STYLE_TEXT must end with zero unclosed braces')
  for (const selector of topLevelSelectors) {
    assert.ok(Array.isArray(depths[selector]) && depths[selector].includes(0), selector + ' must live at top-level depth 0 (never swallowed by @media)')
  }
  for (const selector of nestedOnlySelectors) {
    assert.ok(Array.isArray(depths[selector]) && depths[selector].every((d) => d >= 1), selector + ' must stay scoped inside @container / @media')
  }
})

test('client.js: 任务单 20 审计门禁 · offline self-update check stays honest (error, not 已是最新) and idle-screen check honors canDirectUpgrade', async (t) => {
  // Case 1: failedCount > 0 with resolvedCount === 0 must not claim 已是最新 ✓.
  {
    const { harness, PageComponent } = loadClient({
      quickCheckInstant: false,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (url === RELEASE_URL) {
          return jsonResponse({
            ok: true,
            lightweight: true,
            resolvedCount: 0,
            cachedCount: 0,
            failedCount: 1,
            failedPackages: ['dsh-plugin-slim@0.3.0'],
            warnings: ['无法连接 npm（请求超时）'],
            selfUpdate: { hasUpdate: false, canDirectUpgrade: true },
          })
        }
        return jsonResponse(createSampleReport(new Date().toISOString()))
      },
    })
    const inst = harness.mount(PageComponent)
    t.after(() => inst.unmount())
    const btn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('检查更新') !== -1)[0]
    assert.ok(btn, 'idle screen must render 检查更新 button')
    btn.props.onClick()
    await tick(30)
    const text = collectText(inst.tree)
    assert.doesNotMatch(text, /已是最新/, 'a failed npm check must never claim 已是最新')
    assert.match(text, /重试检查更新/, 'a failed npm check must offer 重试检查更新')
  }

  // Case 2: idle screen (report === null) + canDirectUpgrade === true must render 一键更新到 vX.Y.Z, not fallback banner.
  {
    const { harness, PageComponent } = loadClient({
      quickCheckInstant: false,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (url === RELEASE_URL) {
          return jsonResponse({
            ok: true,
            lightweight: true,
            resolvedCount: 1,
            cachedCount: 0,
            failedCount: 0,
            failedPackages: [],
            warnings: [],
            selfUpdate: {
              packageName: 'dsh-plugin-slim',
              currentVersion: '0.3.0',
              latestVersion: '0.4.0',
              compatibleLatestVersion: '0.4.0',
              targetVersion: '0.4.0',
              hasUpdate: true,
              canDirectUpgrade: true,
              upgradeCommand: 'dsh plugin --profile desktop add dsh-plugin-slim@0.4.0',
            },
          })
        }
        return jsonResponse(createSampleReport(new Date().toISOString()))
      },
    })
    const inst = harness.mount(PageComponent)
    t.after(() => inst.unmount())
    const btn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('检查更新') !== -1)[0]
    assert.ok(btn)
    btn.props.onClick()
    await tick(30)
    const text = collectText(inst.tree)
    assert.match(text, /一键更新到 v0\.4\.0/, 'idle-screen self-update check must honor live canDirectUpgrade=true')
    assert.doesNotMatch(text, /未提供内置在线升级接口/, 'must not show legacy fallback banner when canDirectUpgrade=true')
  }
})

// ===== 任务单 21 · Track B Round 3 收口门禁 =====

const INTENSITY_KEY = 'plugin-slim:scan-intensity:v1'
const TICK = String.fromCharCode(96)

/** STYLE_TEXT 由「主模板 + 任务单 21 追加模板」两段组成：门禁必须整段扫描。 */
function extractAllStyleText(source) {
  const chunks = [extractStyleText(source)]
  const marker = 'STYLE_TEXT = STYLE_TEXT + ' + TICK
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, 'client.js must append the 任务单 21 style chunk')
  const from = start + marker.length
  const end = source.indexOf(TICK, from)
  assert.notEqual(end, -1, 'the appended style chunk must be a closed template literal')
  chunks.push(source.slice(from, end))
  return chunks.join('\n')
}

/** 逐字符扫描 CSS：返回最终深度与所有顶层（depth 0）选择器文本。 */
function scanTopLevelRules(css) {
  const clean = css.replace(/\$\{[^}]*\}/g, '')
  const selectors = []
  let depth = 0
  let buffer = ''
  for (const ch of clean) {
    if (ch === '{') {
      if (depth === 0) selectors.push(buffer.trim())
      depth += 1
      buffer = ''
    } else if (ch === '}') {
      depth -= 1
      buffer = ''
    } else if (depth === 0) {
      buffer += ch
    }
  }
  return { depth, selectors }
}

function createTask21Report(generatedAt) {
  const report = createSampleReport(generatedAt, 4)
  report.summary.compatIssueCount = 1
  report.summary.compatCounts = { bundleSkipped: 1, rowDenied: 0, loadFailed: 0, rcRisk: 0, exempted: 0, highFriction: 0 }
  report.plugins = [
    {
      entryId: 't21-incomplete', name: 'dsh-t21-incomplete', version: '1.0.0', description: '常规扫描未完整的插件',
      enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: true, protected: false,
      status: 'active-heavy', alwaysLoadedTools: 4, deferredTools: 0, alwaysLoadedTokens: 320, used30d: 0, tools: [],
      pluginOrigin: 'community', scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
      compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    },
    {
      entryId: 't21-partial', name: 'dsh-t21-partial', version: '1.0.0', description: '部分目录读取失败的插件',
      enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: true, protected: false,
      status: 'active-heavy', alwaysLoadedTools: 2, deferredTools: 0, alwaysLoadedTokens: 160, used30d: 0, tools: [],
      pluginOrigin: 'local', scanIncomplete: true, scanTruncated: false, scanReadFailed: true, scanMode: 'standard',
      compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    },
    {
      entryId: 't21-unloaded', name: 'dsh-ops', version: '0.5.7', description: '被门禁跳过、当前未加载的插件',
      enabled: false, configuredEnabled: true, fromProfileDepsOnly: true, pendingRestart: false, canToggle: true, protected: false,
      status: 'unloaded', alwaysLoadedTools: 0, deferredTools: 0, alwaysLoadedTokens: 0, used30d: 0, tools: [],
      pluginOrigin: 'official',
      compat: {
        status: 'bundle-skipped', layer: 'bundle', installationBundle: true,
        reason: 'engines.dsh 要求 >=0.2.2-rc.1 <0.2.3-0，不满足当前 DSH 0.3.0-rc.1',
        repairHint: '升级到声明支持 DSH 0.3 的版本，或直接停用该插件',
        upgradeCommand: null, exemptCommand: null,
      },
    },
    {
      entryId: 't21-official', name: '@deepseek-ai/t21-official', version: '0.3.0', description: '官方常驻插件',
      enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: true, protected: false,
      status: 'idle-heavy', alwaysLoadedTools: 3, deferredTools: 0, alwaysLoadedTokens: 240, used30d: 0, tools: [],
      pluginOrigin: 'official', compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    },
  ]
  report.overlapGroups = []
  return report
}

function createTask21Fetch(report, calls) {
  return async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null
    calls.push({ url, body })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (url.indexOf('deep-scan') !== -1) {
      const ids = body && Array.isArray(body.entryIds) ? body.entryIds : [body && body.entryId]
      const next = JSON.parse(JSON.stringify(report))
      next.summary.scanIntensity = (body && typeof body.mainIntensity === 'string' && body.mainIntensity) || 'standard'
      next.plugins.forEach((plugin) => {
        if (ids.indexOf(plugin.entryId) !== -1) { plugin.scanIncomplete = false; plugin.scanTruncated = false; plugin.scanMode = 'deep' }
      })
      return jsonResponse({
        ok: true, entryIds: ids,
        results: ids.map((id) => ({ entryId: id, name: id, scanComplete: true, scanTruncated: false, scanReadFailed: false, scanReason: null, status: 'active-heavy' })),
        completedCount: ids.length, truncatedCount: 0, failedCount: 0, report: next,
      })
    }
    if (url.indexOf('toggle') !== -1) {
      const next = JSON.parse(JSON.stringify(report))
      if (body && typeof body.intensity === 'string') next.summary.scanIntensity = body.intensity
      return jsonResponse({ ok: true, entryId: body && body.entryId, disabled: true, report: next })
    }
    if (isReportUrl(url)) {
      const next = JSON.parse(JSON.stringify(report))
      const match = /[?&]intensity=([^&]+)/.exec(url)
      if (match) next.summary.scanIntensity = decodeURIComponent(match[1])
      return jsonResponse(next)
    }
    return jsonResponse({ ok: true })
  }
}

function mountTask21(t, report, calls = [], extraStorage = {}) {
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  for (const [key, value] of Object.entries(extraStorage)) storageMap.set(key, String(value))
  const loaded = loadClient({ storageMap, quickCheckInstant: true, fetchImpl: createTask21Fetch(report, calls) })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  return { inst, storageMap, calls, harness: loaded.harness, PageComponent: loaded.PageComponent, documentListeners: loaded.documentListeners }
}

test('client.js: 任务单 21 · 强度拉条 CSS：花括号逐字符平衡、核心选择器位于顶层 depth 0、拉条不换色不渐变、reduced-motion 关闭连续动画', () => {
  const css = extractAllStyleText(CLIENT_SOURCE)
  const { depth, selectors } = scanTopLevelRules(css)
  assert.equal(depth, 0, 'CSS 花括号必须逐字符平衡（最终深度回到 0）')
  for (const selector of ['.ps-intensity-card', '.ps-intensity-track', '.ps-intensity-rail', '.ps-intensity-thumb', '.ps-intensity-tile', '.ps-origin']) {
    assert.ok(
      selectors.some((text) => text.split(',').some((part) => part.trim().indexOf(selector) === 0)),
      selector + ' 必须位于顶层 depth 0',
    )
  }
  // 体检强度整块样式：除卡片左上角那一层柔光（radial）外，不得再出现任何渐变。
  const block = css.slice(css.indexOf('.ps-intensity{'), css.indexOf('.ps-origin{'))
  assert.ok(block.length > 0, '必须能取到体检强度样式块')
  assert.doesNotMatch(block, /linear-gradient|conic-gradient/, '轨道、填充、抓手、标签、预算格一律不得用线性 / 锥形渐变')
  assert.doesNotMatch(block, /ps-intensity-(stop|shimmer)/, '旧的能量柱 / 流动光效不得残留')
  assert.match(block, /\.ps-intensity-rail\{[^}]*border-radius:999px/, '轨道必须是圆角凹槽')
  assert.match(block, /\.ps-intensity-fill\{[^}]*background:var\(--ps-accent\)/, '填充必须是纯品牌绿')
  assert.match(block, /\.ps-intensity-thumb\{[^}]*border-radius:50%/, '抓手必须是圆形')
  assert.match(block, /\.ps-intensity-thumb::after\{[^}]*background:var\(--ps-accent\)/, '抓手中心必须是强调色圆点')
  assert.match(block, /\.ps-intensity-track\{[^}]*margin:0 calc\(100% \/ 12\)/, '轨道首尾必须内缩 1/12 严格对齐首尾标签中心（0%→100% 无灰尾）')
  assert.match(block, /\.ps-intensity-ticks i\{[^}]*position:absolute/, '6 道精密刻度线必须按 0%–100% 绝对定位在轨道下方')
  assert.match(css, /@keyframes ps-intensity-pulse/, '必须定义 ps-intensity-pulse 呼吸光环')
  assert.match(css, /\.ps-intensity-track:focus-visible\{/, '轨道必须支持键盘焦点环')
  assert.match(css, /\.ps-intensity\.is-dragging \.ps-intensity-track\{cursor:grabbing\}/, '拖拽中必须切换抓手光标')
  assert.match(css, /\.ps-intensity\.is-dragging \.ps-intensity-bubble\{opacity:1/, '拖拽中必须显示档位气泡')
  const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
  for (const selector of ['.ps-intensity-fill', '.ps-intensity-thumb', '.ps-intensity-label', '.ps-intensity-gauge i', '.ps-intensity-dot']) {
    assert.ok(reduced.indexOf(selector) !== -1, 'reduced-motion 必须覆盖 ' + selector)
  }
  assert.match(reduced, /animation:none!important/, 'reduced-motion 必须关闭连续动画')
})

test('client.js: 任务单 21 · ScanIntensitySlider 6 档渲染、点击与键盘切换、localStorage 持久化；调档不自动重扫，显式入口才重扫', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst, storageMap, calls } = mountTask21(t, report)
  const track = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  assert.ok(track, '必须渲染滑块轨道')
  const labels = findAll(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-label') === 0)
  assert.equal(labels.length, 6, '必须渲染 6 个档位按钮')
  assert.equal(storageMap.get(INTENSITY_KEY) || 'standard', 'standard')
  const reportCalls = () => calls.filter((call) => String(call.url || '').indexOf('report?intensity=') !== -1).length
  const before = reportCalls()

  labels[5].props.onClick()
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '点击「极限」必须写入 localStorage')
  assert.equal(reportCalls(), before, '调档绝不能自动触发全量重扫')
  assert.ok(findAll(inst.tree, (node) => node.type === 'button' && /按新档位重新体检/.test(collectText(node)))[0], '所选档位与报告档位不一致时必须给出显式重扫入口')

  const trackNow = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  assert.ok(trackNow(), '重渲染后必须仍能拿到滑块轨道')
  trackNow().props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'ultra', '6 档下 ArrowLeft 必须从极限降到深入')
  trackNow().props.onKeyDown({ key: 'Home', preventDefault() {} })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'light', 'Home 必须回到最低档')
  trackNow().props.onKeyDown({ key: 'End', preventDefault() {} })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', 'End 必须跳到最高档')
  trackNow().props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '最高档再按 ArrowRight 不得越界')
  assert.equal(reportCalls(), before, '整个调档过程都不得触发重扫')

  const rescan = findAll(inst.tree, (node) => node.type === 'button' && /按新档位重新体检/.test(collectText(node)))[0]
  assert.ok(rescan, '必须给出显式重扫入口')
  rescan.props.onClick()
  await tick(20)
  assert.ok(calls.some((call) => call.url === 'api/plugin-slim/report?intensity=max'), '显式重扫必须按 ?intensity=max')
})

test('client.js: 任务单 21 · 顶栏强度胶囊原生渲染在 ps-appbar 内并可展开悬浮滑块面板', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  const header = findOne(inst.tree, (node) => node.type === 'header' && node.props && node.props.className === 'ps-appbar')
  assert.ok(header, '必须渲染 ps-appbar')
  const capsule = findOne(header, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-capsule') !== -1)
  assert.ok(capsule, '强度胶囊必须位于 ps-appbar 内部')
  assert.equal(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-popover'), null, '默认不展开悬浮面板')
  capsule.props.onClick({ preventDefault() {}, stopPropagation() {} })
  const popover = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-popover')
  assert.ok(popover, '点击胶囊必须展开悬浮滑块面板')
  assert.ok(findOne(popover, (node) => node.props && node.props.className === 'ps-intensity-track'), '悬浮面板内必须包含滑块')
})

test('client.js: 任务单 21 · 顶部 NoticeBar 一键批量深扫（entryIds）与「定位未完整插件」激活 scan-incomplete 芯片', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst, calls } = mountTask21(t, report)
  const text = collectText(inst.tree)
  assert.match(text, /有 2 个插件在当前体检强度下扫描未完整/, '必须提示未完整插件数量')
  const batch = findAll(inst.tree, (node) => node.type === 'button' && /一键深度扫描这 2 个插件/.test(collectText(node)))[0]
  assert.ok(batch, '必须渲染一键批量深度扫描按钮')
  const locate = findAll(inst.tree, (node) => node.type === 'button' && /定位未完整插件/.test(collectText(node)))[0]
  assert.ok(locate, '必须渲染「定位未完整插件」')
  locate.props.onClick()
  assert.equal(currentViewId(inst.tree), 'all', '必须切到「全部插件」')
  const chip = findAll(inst.tree, (node) => node.type === 'button' && /扫描未完整/.test(collectText(node)))[0]
  assert.ok(chip, '「扫描未完整」芯片必须存在')
  assert.ok(
    chip.props['aria-pressed'] === 'true' || String(chip.props.className || '').indexOf('is-active') !== -1 || String(chip.props.className || '').indexOf('is-on') !== -1,
    '「扫描未完整」芯片必须处于激活态',
  )

  const batchAgain = findAll(inst.tree, (node) => node.type === 'button' && /一键深度扫描这 2 个插件/.test(collectText(node)))[0] || batch
  batchAgain.props.onClick()
  await tick(30)
  const post = calls.filter((call) => call.url === 'api/plugin-slim/deep-scan').pop()
  assert.ok(post, '必须 POST api/plugin-slim/deep-scan')
  assert.deepEqual(post.body.entryIds.slice().sort(), ['t21-incomplete', 't21-partial'], '批量深扫必须带 entryIds')
  assert.ok(post.body.intensity === 'deep' || post.body.intensity === 'max', '批量深扫必须带 intensity')
  assert.equal(post.body.mainIntensity, 'standard', '批量深扫必须回传当前主档位，保证回包报告与界面一致')
})

test('client.js: 任务单 21 · SlimRow / PluginCard / PluginDetailDrawer 三处单插件深扫入口 + 0 项时芯片自动隐藏', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst, calls } = mountTask21(t, report)

  openView(inst, 'slim')
  assert.ok(findAll(inst.tree, (node) => node.type === 'button' && /深度扫描/.test(collectText(node))).length >= 1, '休眠减负视图必须渲染单插件深度扫描入口')

  openView(inst, 'all')
  assert.ok(findAll(inst.tree, (node) => node.type === 'button' && /深度扫描/.test(collectText(node))).length >= 1, '全部插件卡片必须渲染深度扫描入口')

  const opener = findOne(inst.tree, (node) => node.props && Object.keys(node.props).some((key) => /^on(Open|Show)?Detail/.test(key)))
  if (opener) {
    const key = Object.keys(opener.props).find((name) => /^on(Open|Show)?Detail/.test(name))
    opener.props[key]('t21-incomplete')
  } else {
    const nameButton = findAll(inst.tree, (node) => node.type === 'button' && /dsh-t21-incomplete/.test(collectText(node)))[0]
    assert.ok(nameButton, '必须能找到插件名按钮以打开详情抽屉')
    nameButton.props.onClick()
  }
  const drawerScan = findAll(inst.tree, (node) => node.type === 'button' && /深度扫描/.test(collectText(node)))
  assert.ok(drawerScan.length >= 1, '详情抽屉必须渲染深度扫描入口')
  drawerScan[drawerScan.length - 1].props.onClick()
  await tick(30)
  const post = calls.filter((call) => call.url === 'api/plugin-slim/deep-scan').pop()
  assert.ok(post && typeof post.body.entryId === 'string', '单条深扫必须带 entryId')
  assert.equal(post.body.mainIntensity, 'standard', '单条深扫必须回传当前主档位')

  const clean = createTask21Report(new Date().toISOString())
  clean.plugins.forEach((plugin) => { plugin.scanIncomplete = false; plugin.scanTruncated = false; plugin.scanReadFailed = false })
  const second = mountTask21(t, clean)
  openView(second.inst, 'all')
  assert.equal(
    findAll(second.inst.tree, (node) => node.type === 'button' && /扫描未完整/.test(collectText(node))).length,
    0,
    '0 个未完整插件时「扫描未完整」芯片必须自动隐藏',
  )
})

test('client.js: 任务单 21 · status=unloaded 渲染「未加载」绝不显示「已休眠」，兼容排查卡片「休眠此插件」真实发起 toggle', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst, calls } = mountTask21(t, report)
  openView(inst, 'all')
  const scopes = findAll(inst.tree, (node) => typeof node.type === 'string' && /dsh-ops/.test(collectText(node)) && /未加载/.test(collectText(node)))
  assert.ok(scopes.length >= 1, '未加载插件必须渲染「未加载」')
  scopes.sort((a, b) => collectText(a).length - collectText(b).length)
  assert.doesNotMatch(collectText(scopes[0]), /已休眠/, '未加载插件绝不显示「已休眠」')

  openView(inst, 'compat')
  const sleep = findAll(inst.tree, (node) => node.type === 'button' && /休眠此插件/.test(collectText(node)))[0]
  assert.ok(sleep, '兼容排查必须渲染「休眠此插件」')
  sleep.props.onClick()
  await tick(20)
  if (!calls.some((call) => call.url === 'api/plugin-slim/toggle')) {
    const confirm = findAll(inst.tree, (node) => node.type === 'button' && /确认休眠/.test(collectText(node)))[0]
    assert.ok(confirm, '必须提供二次确认')
    confirm.props.onClick()
    await tick(20)
  }
  const toggle = calls.filter((call) => call.url === 'api/plugin-slim/toggle').pop()
  assert.ok(toggle, '必须 POST api/plugin-slim/toggle')
  assert.equal(toggle.body.disabled, true, '必须真实发起 disabled: true')
})

test('client.js: 任务单 21 · 6 处渲染官方/社区/本地开发来源徽章且「全部插件」来源筛选生效', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  report.plugins.forEach((plugin, i) => { plugin.pluginOrigin = ['official', 'community', 'local'][i % 3] })
  createTask21Report(report.generatedAt).plugins.forEach((plugin) => { report.plugins.push(plugin) })
  const { inst } = mountTask21(t, report)
  const origins = (tree) => findAll(tree, (node) => node.props && typeof node.props['data-origin'] === 'string')

  assert.ok(origins(inst.tree).length >= 1, '总览 Top 5 必须渲染来源徽章')
  openView(inst, 'slim')
  assert.ok(origins(inst.tree).length >= 1, '休眠减负必须渲染来源徽章')
  openView(inst, 'compat')
  assert.ok(origins(inst.tree).length >= 1, '兼容排查必须渲染来源徽章')
  openView(inst, 'overlaps')
  assert.ok(origins(inst.tree).length >= 1, '功能重合对比卡必须渲染来源徽章')
  openView(inst, 'all')
  const allOrigins = origins(inst.tree)
  assert.ok(allOrigins.length >= 1, '全部插件必须渲染来源徽章')
  for (const kind of ['official', 'community', 'local']) {
    assert.ok(allOrigins.some((node) => node.props['data-origin'] === kind), '必须覆盖来源：' + kind)
  }

  const filter = findOne(inst.tree, (node) => node.props && node.props['aria-label'] === '按来源筛选插件')
  assert.ok(filter, '必须渲染来源筛选组')
  const localBtn = findAll(filter, (node) => node.type === 'button' && /本地开发/.test(collectText(node)))[0]
  assert.ok(localBtn, '必须渲染「本地开发」筛选项')
  localBtn.props.onClick()
  const after = collectText(inst.tree)
  assert.match(after, /dsh-t21-partial/, '本地开发插件必须保留')
  assert.doesNotMatch(after, /dsh-t21-incomplete/, '社区插件必须被筛掉')
})

test('client.js: 任务单 21 · OVERLAP_VERDICTS.primary 渲染「推荐主将 · 保留」绝不出现「未裁决」，受保护官方成员展示「官方」+「核心锁定」', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  report.plugins.forEach((plugin) => {
    plugin.pluginOrigin = 'community'
    ;(plugin.overlaps || []).forEach((overlap) => {
      overlap.verdict = 'primary'
      overlap.protected = true
      overlap.official = true
      overlap.pluginOrigin = 'official'
      if (overlap.peer) {
        overlap.peer.verdict = 'primary'
        overlap.peer.protected = true
        overlap.peer.official = true
        overlap.peer.pluginOrigin = 'official'
      }
    })
  })
  ;(report.overlapGroups || []).forEach((group) => {
    ;(group.members || []).forEach((member) => {
      member.verdict = 'primary'
      member.protected = true
      member.official = true
      member.pluginOrigin = 'official'
    })
  })
  const { inst } = mountTask21(t, report)
  openOverlapsTab(inst)
  const text = collectText(inst.tree)
  assert.match(text, /推荐主将 · 保留/, 'primary 必须渲染「推荐主将 · 保留」')
  assert.doesNotMatch(text, /未裁决/, '已知裁决绝不出现「未裁决」')
  assert.match(text, /核心锁定/, '受保护官方成员必须展示「核心锁定」')
  assert.match(text, /官方/, '受保护官方成员必须展示「官方」')
})

// ===== 任务单 21 · 独立前端审计 P0/P1 修复门禁（复审补强） =====

test('client.js: 任务单 21 复审 · Hook 数量在开合胶囊、切换视图与打开抽屉时保持恒定（Rules of Hooks）', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst, documentListeners } = mountTask21(t, report)
  assert.equal(currentViewId(inst.tree), 'overview')
  const capsuleOf = () => findOne(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-capsule') !== -1)
  const popoverOf = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-popover')
  const header = findOne(inst.tree, (node) => node.type === 'header')
  assert.ok(header && findOne(header, (node) => node === capsuleOf()), '强度胶囊必须原生位于 header 内')
  assert.equal(popoverOf(), null, '默认不展开浮层')
  capsuleOf().props.onClick()
  assert.ok(popoverOf(), '打开顶栏胶囊不得触发 Hook 数量变化或崩溃，且浮层必须渲染')
  const keyHandlers = documentListeners.get('keydown') || []
  assert.ok(keyHandlers.length >= 1, '顶栏浮层必须注册 Escape 监听')
  for (const handler of [...keyHandlers]) handler({ key: 'Escape' })
  assert.equal(popoverOf(), null, '按 Escape 必须关闭浮层')
  capsuleOf().props.onClick()
  assert.ok(popoverOf(), '再次点击胶囊必须能重新打开')
  const mouseHandlers = documentListeners.get('mousedown') || []
  assert.ok(mouseHandlers.length >= 1, '顶栏浮层必须注册外部点击监听')
  for (const handler of [...mouseHandlers]) handler({ target: { tagName: 'DIV' } })
  assert.equal(popoverOf(), null, '点击外部必须关闭浮层')
  capsuleOf().props.onClick()
  assert.ok(popoverOf(), '再次点击胶囊必须能重新打开')
  const clickHandlers = documentListeners.get('click') || []
  assert.ok(clickHandlers.length >= 1, '顶栏浮层必须注册外部 click 监听（键盘/程序化触发）')
  for (const handler of [...clickHandlers]) handler({ target: { tagName: 'BUTTON' } })
  assert.equal(popoverOf(), null, '外部 click 必须关闭浮层')
  // 切换全部 5 个一级视图：每次渲染的 Hook 数量必须一致（否则真实 React 直接崩溃）。
  for (const viewId of ['slim', 'overlaps', 'compat', 'all', 'overview']) {
    openView(inst, viewId)
    assert.equal(currentViewId(inst.tree), viewId, '必须切换到 ' + viewId)
  }
  // 打开详情抽屉后再切换视图，仍不得改变 Hook 数量。
  openView(inst, 'all')
  const detailBtn = findAll(inst.tree, (node) => node.type === 'button' && String(node.props && node.props['aria-label'] || '').indexOf('查看 dsh-t21-incomplete 的详情') !== -1)[0]
  assert.ok(detailBtn, '必须能打开未完整插件详情')
  detailBtn.props.onClick()
  await tick(10)
  assert.ok(findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0), '详情抽屉必须打开')
  openView(inst, 'overview')
  assert.equal(currentViewId(inst.tree), 'overview')
})

test('client.js: 任务单 21 复审 · 滑块真实拖拽：拖拽中不发请求、松手吸附并落盘、取消回滚、data-tier 与 aria 同步', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst, storageMap, calls } = mountTask21(t, report)
  const rootOf = () => findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0)
  const trackOf = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  assert.equal(rootOf().props['data-tier'], 'standard', '滑块根节点必须输出 data-tier')
  assert.equal(trackOf().props['aria-valuenow'], '1', '标准档 aria-valuenow 必须为 1')
  function makeTrackNode() {
    const classes = new Set()
    const fill = { style: { width: '20%' } }
    const thumb = { style: { left: '20%' } }
    const bubble = { style: { left: '20%' }, firstChild: { nodeType: 3, nodeValue: '标准', nextSibling: null } }
    const ticks = [0, 1, 2, 3, 4, 5].map(() => ({ classList: { passed: false, toggle(name, on) { if (name === 'is-passed') this.passed = on === true } } }))
    const rootNode = { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name) } } }
    return {
      classes, fill, thumb, bubble, ticks,
      getBoundingClientRect: () => ({ left: 100, width: 400, top: 10, height: 64 }),
      closest: (selector) => selector === '.ps-intensity' ? rootNode : null,
      querySelector: (selector) => selector === '.ps-intensity-fill' ? fill : selector === '.ps-intensity-thumb' ? thumb : selector === '.ps-intensity-bubble' ? bubble : null,
      querySelectorAll: (selector) => selector === '.ps-intensity-ticks i' ? ticks : [],
      setPointerCapture() {},
    }
  }
  const reportsBefore = calls.filter((call) => String(call.url || '').indexOf('report?intensity=') !== -1).length
  const node = makeTrackNode()
  trackOf().props.onPointerDown({ currentTarget: node, clientX: 380, pointerId: 1 })
  assert.ok(node.classes.has('is-dragging'), 'pointerdown 必须加上 is-dragging')
  assert.equal(node.thumb.style.left, '70%', '拖拽中 70% 抓手必须平滑跟手')
  assert.equal(node.fill.style.width, '70%', '填充必须跟到抓手中心')
  assert.equal(node.bubble.firstChild.nodeValue, '深入', '气泡必须写出当前最近档位名')
  assert.equal(node.ticks[4].classList.passed, true, '当前档刻度必须点亮')
  assert.equal(node.ticks[5].classList.passed, false, '最高一档不得提前点亮')
  assert.equal(calls.filter((call) => call.url.indexOf('report?intensity=') === 0).length, reportsBefore, '拖拽中绝不发体检请求')
  trackOf().props.onPointerMove({ currentTarget: node, clientX: 260 })
  assert.equal(node.thumb.style.left, '40%', 'pointermove 必须平滑跟手到 40%')
  assert.equal(node.ticks[3].classList.passed, false, '指针移走后更高的刻度必须熄灭')
  trackOf().props.onPointerUp({ currentTarget: node, clientX: 380 })
  await tick(20)
  assert.equal(node.classes.has('is-dragging'), false, 'pointerup 必须清除 is-dragging')
  assert.equal(node.thumb.style.left, '80%', '松手后必须磁吸落回「深入」刻度（80%）')
  assert.equal(storageMap.get(INTENSITY_KEY), 'ultra', '6 档下 70% 松手应吸附到「深入」（Math.round(0.7×5)=4）')
  assert.equal(calls.filter((call) => String(call.url || '').indexOf('report?intensity=') !== -1).length, reportsBefore, '松手只落盘，绝不能自动重扫')
  assert.equal(trackOf().props['aria-valuenow'], '4', 'aria-valuenow 必须随提交档位更新')
  assert.equal(rootOf().props['data-tier'], 'ultra')
  assert.equal(trackOf().props['aria-valuetext'].indexOf('深入') === 0, true, 'aria-valuetext 必须更新')
  const rescan = findAll(inst.tree, (node) => node.type === 'button' && /按新档位重新体检/.test(collectText(node)))[0]
  assert.ok(rescan, '档位与报告不一致时必须给出显式重扫入口')
  rescan.props.onClick()
  await tick(20)
  assert.ok(calls.some((call) => call.url === 'api/plugin-slim/report?intensity=ultra'), '显式重扫必须按新档位请求')
  // pointercancel 必须回滚，不得改档或发请求。
  const callsBefore = calls.length
  const node2 = makeTrackNode()
  trackOf().props.onPointerDown({ currentTarget: node2, clientX: 380, pointerId: 2 })
  trackOf().props.onPointerMove({ currentTarget: node2, clientX: 380 })
  trackOf().props.onPointerCancel({ currentTarget: node2, clientX: 380 })
  await tick(20)
  assert.equal(node2.classes.has('is-dragging'), false, 'pointercancel 必须清除 is-dragging')
  assert.equal(storageMap.get(INTENSITY_KEY), 'ultra', 'pointercancel 不得改变档位')
  assert.equal(calls.length, callsBefore, 'pointercancel 不得触发新的体检请求')
  assert.equal(node2.thumb.style.left, '80%', 'pointercancel 必须回滚到已提交档位的刻度（80%）')
  assert.equal(node2.ticks[5].classList.passed, false, 'pointercancel 不得点亮未选中的更高档')
})

test('client.js: 任务单 23 · 拖拽实时读数：档位名 / 来源 / 预算 / 标签 / aria 跟手更新，松手吸附归位且不留预览值', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst, storageMap } = mountTask21(t, report)
  const trackOf = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  // 文本节点与真实 DOM 同构：React 持有 firstChild 文本节点，实时读数只改它的 nodeValue。
  function textNode(initial) { return { firstChild: { nodeType: 3, nodeValue: initial, nextSibling: null } } }
  function classSet() {
    const set = new Set()
    return { classList: { toggle(name, on) { if (on) set.add(name); else set.delete(name) }, has: (name) => set.has(name) } }
  }
  function makeNode() {
    const classes = new Set()
    const ticks = [0, 1, 2, 3, 4, 5].map(() => classSet())
    const fill = { style: { width: '25%' } }
    const thumb = { style: { left: '25%' } }
    const bubble = { style: { left: '25%' }, firstChild: { nodeType: 3, nodeValue: '标准', nextSibling: null } }
    const labels = [0, 1, 2, 3, 4, 5].map(() => classSet())
    const tierName = textNode('标准')
    const source = textNode('最近 300 次会话 · 源码 6 MB')
    const metrics = [textNode('300'), textNode('6 MB'), textNode('500')]
    const gauges = [{ style: { width: '15%' } }, { style: { width: '19%' } }, { style: { width: '10%' } }]
    const hint = textNode('均衡推荐，常规插件零截断')
    const attrs = {}
    const rootNode = {
      classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name) } },
      querySelector: (selector) => selector === '.ps-intensity-tiername' ? tierName : selector === '.ps-intensity-source' ? source : selector === '.ps-intensity-hint' ? hint : null,
      querySelectorAll: (selector) => selector === '.ps-intensity-metric' ? metrics : selector === '.ps-intensity-label' ? labels : selector === '.ps-intensity-gauge i' ? gauges : [],
    }
    return {
      classes, ticks, fill, thumb, bubble, labels, tierName, source, metrics, gauges, hint, attrs,
      getBoundingClientRect: () => ({ left: 100, width: 400, top: 10, height: 64 }),
      closest: (selector) => selector === '.ps-intensity' ? rootNode : null,
      querySelector: (selector) => selector === '.ps-intensity-fill' ? fill : selector === '.ps-intensity-thumb' ? thumb : selector === '.ps-intensity-bubble' ? bubble : null,
      querySelectorAll: (selector) => selector === '.ps-intensity-ticks i' ? ticks : [],
      setAttribute: (name, value) => { attrs[name] = value },
      setPointerCapture() {},
    }
  }
  const valuesOf = (nodes) => nodes.map((node) => node.firstChild.nodeValue)
  const widthsOf = (nodes) => nodes.map((node) => node.style.width)

  const node = makeNode()
  // 70% → 最近档是「深入」（Math.round(0.7×5)=4），拖拽中抓手平滑跟手，松手吸附到 80%。
  trackOf().props.onPointerDown({ currentTarget: node, clientX: 380, pointerId: 1 })
  assert.equal(node.tierName.firstChild.nodeValue, '深入', '拖拽中档位名必须跟到指针最近的一档')
  assert.equal(node.source.firstChild.nodeValue, '最近 1200 次会话 · 源码 24 MB', '来源行必须跟手')
  assert.deepEqual(valuesOf(node.metrics), ['1,200', '24 MB', '3,000'], '预算格必须跟手')
  assert.deepEqual(widthsOf(node.gauges), ['60%', '75%', '60%'], '预算细条必须按该档相对最高档的比例跟手')
  assert.equal(node.hint.firstChild.nodeValue, '接近全量，长周期历史与大型打包插件', '档位提示必须跟手')
  assert.equal(node.labels[4].classList.has('is-current'), true, '最近档标签必须高亮')
  assert.equal(node.labels[1].classList.has('is-current'), false, '已提交档标签不得继续高亮')
  assert.equal(node.thumb.style.left, '70%', '拖拽中抓手必须平滑跟手到指针位置')
  assert.equal(node.fill.style.width, '70%', '填充必须跟到抓手中心')
  assert.equal(node.bubble.firstChild.nodeValue, '深入', '气泡必须写出最近档的档位名')
  assert.equal(node.ticks[4].classList.has('is-passed'), true, '最近档的刻度必须点亮')
  assert.equal(node.ticks[5].classList.has('is-passed'), false, '更高的刻度不得提前点亮')
  assert.equal(node.attrs['aria-valuenow'], '4', 'aria-valuenow 必须跟手')
  assert.equal(node.attrs['aria-valuetext'].indexOf('深入') === 0, true, 'aria-valuetext 必须跟手')

  // 拖回原档位再松手：不改档、不重渲染，读数与拉条必须回到已提交档位。
  trackOf().props.onPointerMove({ currentTarget: node, clientX: 180 })
  assert.equal(node.tierName.firstChild.nodeValue, '标准', '拖回标准档时档位名必须回到标准')
  trackOf().props.onPointerUp({ currentTarget: node, clientX: 180 })
  await tick(20)
  assert.equal(findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0).props['data-tier'], 'standard', '拖回原档位不得改档')
  assert.equal(storageMap.get(INTENSITY_KEY), undefined, '未改档时不得写入档位存储')
  assert.equal(node.tierName.firstChild.nodeValue, '标准', '松手后档位名不得停在预览值')
  assert.equal(node.source.firstChild.nodeValue, '最近 300 次会话 · 源码 6 MB', '松手后来源行必须归位')
  assert.deepEqual(valuesOf(node.metrics), ['300', '6 MB', '500'], '松手后预算格必须归位')
  assert.deepEqual(widthsOf(node.gauges), ['15%', '19%', '10%'], '松手后预算细条必须归位')
  assert.equal(node.thumb.style.left, '20%', '松手后抓手必须回到已提交档位的刻度（20%）')
  assert.equal(node.bubble.firstChild.nodeValue, '标准', '松手后气泡必须回到已提交档位')
  assert.equal(node.ticks[2].classList.has('is-passed'), false, '松手后不得残留更高档的点亮')
  assert.equal(node.labels[1].classList.has('is-current'), true, '已提交档标签必须恢复高亮')
  assert.equal(node.attrs['aria-valuenow'], '1', 'aria 读数必须归位')

  // 改档松手：拉条与读数先落到新档，随后由 React 渲染接管。
  trackOf().props.onPointerDown({ currentTarget: node, clientX: 500, pointerId: 2 })
  trackOf().props.onPointerUp({ currentTarget: node, clientX: 500 })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '100% 松手应落到「极限」')
  assert.equal(trackOf().props['aria-valuenow'], '5', 'aria-valuenow 必须随提交档位更新')
  assert.equal(node.thumb.style.left, '100%', '松手后极限档抓手必须顶满 100% 无灰尾')
  assert.equal(node.fill.style.width, '100%', '极限档填充必须顶满 100% 无灰尾')
  assert.equal(node.bubble.firstChild.nodeValue, '极限', '气泡必须与新档位一致')
  assert.equal(node.tierName.firstChild.nodeValue, '极限', '读数必须与新档位一致')
  assert.deepEqual(widthsOf(node.gauges), ['100%', '100%', '100%'], '极限档三项预算细条必须拉满')
})

test('client.js: 任务单 21 复审 · 单插件深扫携带当前 max 档 intensity，deep 模式卡片仍保留「重试扫描」', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins[0].scanMode = 'deep'
  const { inst, calls } = mountTask21(t, report, [], { [INTENSITY_KEY]: 'max' })
  openView(inst, 'all')
  const card = findOne(inst.tree, (node) => node.type === 'article' && String(node.props.className || '').indexOf('ps-plugin') === 0 && collectText(node).indexOf('dsh-t21-incomplete') !== -1)
  assert.ok(card, '未完整插件卡片必须渲染')
  const retry = findAll(card, (node) => node.type === 'button' && collectText(node).indexOf('重试扫描') !== -1)[0]
  assert.ok(retry, 'scanMode=deep 的未完整卡片必须保留「重试扫描」按钮而不是只显示静态文字')
  retry.props.onClick()
  await tick(30)
  const post = calls.filter((call) => call.url === 'api/plugin-slim/deep-scan').pop()
  assert.ok(post, '点击卡片按钮必须 POST deep-scan')
  assert.equal(post.body.entryId, 't21-incomplete')
  assert.equal(post.body.intensity, 'max', '当前为极限档时单插件深扫必须携带 intensity=max')
  assert.equal(post.body.mainIntensity, 'max', '当前为极限档时主报告也必须按 max 档生成')
})

test('client.js: 任务单 21 复审 · 休眠/受保护插件的详情抽屉不出现无响应的深扫死按钮', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins[0].status = 'sleeping'
  report.plugins[0].enabled = false
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const detailBtn = findAll(inst.tree, (node) => node.type === 'button' && String(node.props && node.props['aria-label'] || '').indexOf('查看 dsh-t21-incomplete 的详情') !== -1)[0]
  assert.ok(detailBtn, '必须能打开休眠插件详情')
  detailBtn.props.onClick()
  await tick(10)
  const drawer = findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
  assert.ok(drawer, '详情抽屉必须打开')
  assert.equal(findAll(drawer, (node) => node.type === 'button' && /深度扫描|重试扫描/.test(collectText(node))).length, 0, '休眠且扫描未完整的插件不得出现无响应深扫按钮')
})

test('client.js: 任务单 21 复审 · 定位未完整插件清空来源/搜索筛选，不会落到空列表', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const filterOf = () => findOne(inst.tree, (node) => node.props && node.props['aria-label'] === '按来源筛选插件')
  const localBtn = findAll(filterOf(), (node) => node.type === 'button' && collectText(node).indexOf('本地开发') !== -1)[0]
  localBtn.props.onClick()
  await tick(10)
  assert.equal(collectText(inst.tree).indexOf('dsh-t21-incomplete') === -1, true, '切到本地开发后社区插件必须先被筛掉')
  const search = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  assert.ok(search)
  search.props.onChange({ target: { value: 'zzz-no-match-anywhere' } })
  await tick(240)
  openView(inst, 'overview')
  const locate = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('定位未完整插件') !== -1)[0]
  assert.ok(locate)
  locate.props.onClick()
  await tick(20)
  assert.equal(currentViewId(inst.tree), 'all', '必须切到全部插件')
  const allBtn = findAll(filterOf(), (node) => node.type === 'button' && collectText(node).indexOf('全部来源') !== -1)[0]
  assert.equal(allBtn.props['aria-pressed'], 'true', '来源筛选必须重置为全部来源')
  const searchNow = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  assert.equal(searchNow.props.value, '', '搜索框必须清空')
  assert.ok(collectText(inst.tree).indexOf('dsh-t21-incomplete') !== -1, '定位后未完整社区插件必须重新可见')
  const chip = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('扫描未完整') !== -1)[0]
  assert.equal(chip.props['aria-pressed'], 'true', '扫描未完整芯片必须激活')
})

test('client.js: 任务单 21 复审 · 缺失/未知 verdict 回退「需人工核对」，绝不出现「未裁决」', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  report.overlapGroups[0].members[0].verdict = 'mystery-verdict'
  delete report.overlapGroups[0].members[1].verdict
  const { inst } = mountTask21(t, report)
  openOverlapsTab(inst)
  const text = collectText(inst.tree)
  assert.equal(text.indexOf('未裁决') === -1, true, '未知或缺失 verdict 绝不出现「未裁决」')
  assert.ok(text.indexOf('需人工核对') !== -1, '回退文案必须是「需人工核对」')
})

test('client.js: 任务单 21 复审 · /srv /workspace /data 等任意本机路径与凭据在分享体检单与 Issue 链接中彻底脱敏', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), quickCheckInstant: true, fetchImpl: async () => jsonResponse(createSampleReport(new Date().toISOString())) })
  const T = sandbox.__pluginSlimTestExports
  for (const raw of ['/srv/app/secret.txt', '/workspace/project/config.yml', '/data/home/.dsh/cordis.patch.yml', '/usr/local/lib/x.js', '/Volumes/My Disk/private/key.pem', '/home/alice/.ssh/id_rsa']) {
    const safe = T.sanitizeIssueText(raw)
    assert.equal(safe.indexOf(raw) === -1, true, raw + ' must be redacted, got ' + safe)
    assert.match(safe, /local path omitted|本地路径已省略/)
  }
  for (const url of ['https://github.com/example/repo', 'https://example.com/path/to/doc']) {
    assert.equal(T.sanitizeIssueText(url), url, '公开 https 链接不得被误伤: ' + url)
  }
  const report = createTask21Report(new Date().toISOString())
  const plugin = report.plugins[2]
  plugin.issuesUrl = 'https://github.com/fanyingnie2163663/dsh-ops/issues'
  plugin.compat.reason = 'failed at /srv/app/secret.txt with token=abcd1234 and Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
  const link = T.buildIssueLink(plugin, { runtimeVersion: '0.3.0-rc.1' })
  assert.ok(link && link.href, '合法仓库必须能生成 Issue 链接')
  const decoded = decodeURIComponent(link.href)
  assert.equal(decoded.indexOf('/srv/app/secret.txt') === -1, true, 'Issue 链接不得泄露本机路径')
  assert.equal(decoded.indexOf('abcd1234') === -1, true, 'Issue 链接不得泄露 token')
  assert.equal(decoded.indexOf('eyJhbGciOiJIUzI1NiJ9') === -1, true, 'Issue 链接不得泄露 JWT')
  assert.match(decoded, /local path omitted|本地路径已省略/)
  const markdown = T.buildShareableCheckupMarkdown(report)
  assert.equal(markdown.indexOf('/srv/app/secret.txt') === -1, true, '分享体检单不得泄露 /srv 路径')
  assert.equal(markdown.indexOf('abcd1234') === -1, true, '分享体检单不得泄露 token')
  assert.equal(markdown.indexOf('eyJhbGciOiJIUzI1NiJ9') === -1, true, '分享体检单不得泄露 JWT')
  assert.match(markdown, /<local-path>/)
})

test('client.js: 任务单 21 复审 · 来源徽章内嵌卡片与受保护卡片，来源筛选同步约束受保护区', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins.push({
    entryId: 't21-protected-official', name: '@deepseek-ai/t21-protected', version: '0.3.0', description: '用户保护的官方插件',
    enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: true, protected: false, userProtected: true,
    status: 'user-protected', alwaysLoadedTools: 1, deferredTools: 0, alwaysLoadedTokens: 100, used30d: 10, tools: [],
    pluginOrigin: 'official', compat: { status: 'ok', layer: 'runtime', installationBundle: false },
  })
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const cards = findAll(inst.tree, (node) => node.type === 'article' && String(node.props.className || '').indexOf('ps-plugin') === 0)
  assert.ok(cards.length >= 3, '插件卡片必须渲染')
  for (const card of cards) {
    assert.ok(findOne(card, (node) => node.props && typeof node.props['data-origin'] === 'string'), '每张插件卡片内部必须内嵌来源徽章')
  }
  const protectedCards = findAll(inst.tree, (node) => node.type === 'div' && String(node.props.className || '') === 'ps-protectedcard')
  assert.equal(protectedCards.length, 1, '必须渲染 1 张受保护卡片')
  assert.ok(findOne(protectedCards[0], (node) => node.props && typeof node.props['data-origin'] === 'string'), '受保护卡片内部必须内嵌来源徽章')
  assert.equal(findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-originstrip') === 0).length, 0, '不得再使用卡片外挂的 originstrip 包装层')
  const filter = findOne(inst.tree, (node) => node.props && node.props['aria-label'] === '按来源筛选插件')
  const localBtn = findAll(filter, (node) => node.type === 'button' && collectText(node).indexOf('本地开发') !== -1)[0]
  localBtn.props.onClick()
  await tick(10)
  assert.ok(collectText(inst.tree).indexOf('dsh-t21-partial') !== -1, '本地开发插件必须保留')
  assert.equal(collectText(inst.tree).indexOf('t21-protected') === -1, true, '来源筛选为本地开发时，官方受保护插件必须一并隐藏')
  assert.equal(findAll(inst.tree, (node) => node.type === 'div' && String(node.props.className || '') === 'ps-protectedcard').length, 0, '受保护区必须跟随来源筛选隐藏')
})

test('client.js: 任务单 21 复审 · 一级视图 Tab 支持方向键、Home 与 End 切换', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  const navOf = () => findOne(inst.tree, (node) => node.type === 'nav' && node.props && node.props.role === 'tablist')
  assert.equal(typeof navOf().props.onKeyDown, 'function', 'tablist 必须提供键盘处理')
  let prevented = false
  const eventOf = (key) => ({ key, currentTarget: { querySelectorAll: () => [] }, preventDefault() { prevented = true } })
  navOf().props.onKeyDown(eventOf('ArrowRight'))
  assert.equal(currentViewId(inst.tree), 'slim', 'ArrowRight 切到下一个视图')
  assert.equal(prevented, true)
  navOf().props.onKeyDown(eventOf('End'))
  assert.equal(currentViewId(inst.tree), 'all', 'End 跳到最后一个视图')
  navOf().props.onKeyDown(eventOf('Home'))
  assert.equal(currentViewId(inst.tree), 'overview', 'Home 回到第一个视图')
  navOf().props.onKeyDown(eventOf('ArrowLeft'))
  assert.equal(currentViewId(inst.tree), 'all', 'ArrowLeft 从第一个视图回绕到最后一个')
})

test('client.js: 任务单 21 复审 · unloaded 且带 scanIncomplete 的旧缓存仍稳定显示「未加载」', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const unloaded = report.plugins.find((plugin) => plugin.entryId === 't21-unloaded')
  unloaded.scanIncomplete = true
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const scopes = findAll(inst.tree, (node) => typeof node.type === 'string' && collectText(node).indexOf('dsh-ops') !== -1 && collectText(node).indexOf('未加载') !== -1)
  assert.ok(scopes.length >= 1, '未加载插件必须显示「未加载」')
  scopes.sort((left, right) => collectText(left).length - collectText(right).length)
  assert.equal(collectText(scopes[0]).indexOf('未加载') !== -1, true)
  assert.equal(collectText(scopes[0]).indexOf('已休眠') === -1, true, 'unloaded 绝不显示「已休眠」')
})

test('client.js: 任务单 21 复审 · 暗色来源徽章改用主题变量（不再固定深色文字），滑块拖拽禁用过渡并支持 data-tier', () => {
  const css = extractAllStyleText(CLIENT_SOURCE)
  assert.match(css, /\.ps-origin-official\{color:var\(--ps-f-info\);background:var\(--ps-f-infobg\)/, '官方徽章必须使用主题变量以适配深浅主题')
  assert.match(css, /\.ps-origin-local\{color:var\(--ps-f-warn\);background:var\(--ps-f-warnbg\)/, '本地开发徽章必须使用主题变量')
  assert.match(css, /\.ps-intensity\.is-dragging \.ps-intensity-bubble\{opacity:1/, '拖拽中必须显示档位气泡')
  assert.match(css, /\.ps-intensity-thumb\{[^}]*transition:left/, '抓手必须带位置过渡：换档时滑过去而不是跳过去')
  assert.match(css, /\.ps-intensity-track\{[^}]*user-select:none/, '轨道必须禁止文本选择')
  assert.match(css, /\.ps-intensity-popover\{[^}]*100cqw/, '浮层宽度必须基于容器宽度而非 100vw')
  assert.match(CLIENT_SOURCE, /'data-tier': value/, '滑块根节点必须输出 data-tier 属性')
})

test('client.js: 任务单 21 复审 · 写操作携带当前体检强度，回包报告与滑块档位保持一致', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const reportFor = (tier) => {
    const next = JSON.parse(JSON.stringify(report))
    next.summary.scanIntensity = tier
    next.summary.sessionLimit = tier === 'deep' ? 800 : 300
    return next
  }
  const calls = []
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [INTENSITY_KEY, 'deep']])
  const loaded = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url, init) => {
      const body = init && init.body ? JSON.parse(init.body) : null
      calls.push({ url, body })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/toggle') {
        return jsonResponse({ ok: true, entryId: body.entryId, disabled: true, snapshotId: 'snap-1', changed: true, effectiveNow: false, report: reportFor(body.intensity) })
      }
      if (isReportUrl(url)) return jsonResponse(reportFor('deep'))
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const sleep = findAll(inst.tree, (node) => node.type === 'button' && /休眠此插件/.test(collectText(node)))[0]
  assert.ok(sleep, '兼容排查必须渲染休眠此插件按钮')
  sleep.props.onClick()
  await tick(20)
  const toggle = calls.filter((call) => call.url === 'api/plugin-slim/toggle').pop()
  assert.ok(toggle, '必须 POST api/plugin-slim/toggle')
  assert.equal(toggle.body.intensity, 'deep', '写操作必须携带当前滑块档位 deep')
  const cachedAfter = JSON.parse(storageMap.get(STORAGE_KEY))
  assert.equal(cachedAfter.summary.scanIntensity, 'deep', '写操作返回的报告必须按当前档位生成并写入缓存')
})

test('client.js: 任务单 21 二次复审 · 脱敏管道覆盖反引号/中文紧邻/带空格括号路径/file URI 与下划线环境变量/Cookie', async () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  const cases = [
    ['`/srv/app/secret.txt`', /\/srv\/app\/secret\.txt/],
    ['<code>/srv/app/secret.txt</code>', /\/srv\//],
    ['无法读取/srv/app/secret.txt', /\/srv\//],
    ['[/srv/app/secret.txt]', /\/srv\//],
    ['C:\\Program Files (x86)\\DSH\\secret.yml', /Program Files|\(x86\)|secret\.yml/],
    ['file:///srv/app/secret.txt', /\/srv\//],
    ['DEEPSEEK_API_KEY=abc123def456', /abc123def456/],
    ['DB_PASSWORD=hunter2pass', /hunter2pass/],
    ['access_token=abc123def456', /abc123def456/],
    ['npm_token=abcdef123456', /abcdef123456/],
    ['Cookie: sessionid=abc123def456', /abc123def456/],
  ]
  for (const [input, forbidden] of cases) {
    const out = T.sanitizeIssueText(input, 400)
    assert.doesNotMatch(out, forbidden, JSON.stringify(input) + ' -> ' + out)
  }
  assert.equal(T.sanitizeIssueText('https://github.com/org/repo/issues', 200), 'https://github.com/org/repo/issues', '公开链接不得误伤')
  const spaces = T.sanitizeIssueText('see /Users/Alice Smith/private and \\\\fileserver\\My Share Folder\\notes and /srv/x', 400)
  assert.doesNotMatch(spaces, /Alice|Smith|fileserver|Share Folder|\/srv\//, spaces)
})

// ===== 任务单 21 · 二次前端红队复审（P0 脱敏 / P1 拖拽·错档·写失败·重复·高摩擦·诊断脱敏）=====

test('client.js: 任务单 21 二次复审 · 拖拽中发生 Page 重渲染后仍继续跟踪并在松手时提交 (P1-1)', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { inst, storageMap, calls } = mountTask21(t, report)
  const trackOf = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  const classes = new Set()
  const fill = { style: { width: '25%' } }
  const thumb = { style: { left: '25%' } }
  const bubble = { style: { left: '25%' }, firstChild: { nodeType: 3, nodeValue: '标准', nextSibling: null } }
  const ticks = [0, 1, 2, 3, 4, 5].map(() => ({ classList: { passed: false, toggle(name, on) { if (name === 'is-passed') this.passed = on === true } } }))
  const rootNode = { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name) } } }
  const node = {
    classes, fill, thumb, bubble, ticks,
    getBoundingClientRect: () => ({ left: 100, width: 400, top: 10, height: 64 }),
    closest: (selector) => selector === '.ps-intensity' ? rootNode : null,
    querySelector: (selector) => selector === '.ps-intensity-fill' ? fill : selector === '.ps-intensity-thumb' ? thumb : selector === '.ps-intensity-bubble' ? bubble : null,
    querySelectorAll: (selector) => selector === '.ps-intensity-ticks i' ? ticks : [],
    setPointerCapture() {},
  }
  trackOf().props.onPointerDown({ currentTarget: node, clientX: 160, pointerId: 1 })
  // 模拟自动快检/时钟触发的整页重渲染。
  inst.render()
  const trackAfter = trackOf()
  assert.ok(trackAfter, '重渲染后必须仍能拿到滑块轨道')
  trackAfter.props.onPointerMove({ currentTarget: node, clientX: 300 })
  assert.equal(node.thumb.style.left, '50%', '重渲染后的 pointermove 仍必须驱动抓手跟手到 50%')
  trackAfter.props.onPointerUp({ currentTarget: node, clientX: 300 })
  await tick(30)
  assert.equal(node.thumb.style.left, '60%', '松手后必须磁吸到「深度」（60%）')
  assert.equal(storageMap.get(INTENSITY_KEY), 'deep', '6 档下 50% 松手仍吸附到「深度」（Math.round(0.5×5)=3）')
  assert.equal(calls.filter((call) => String(call.url || '').indexOf('report?intensity=') !== -1).length, 0, '松手只落盘，不得自动重扫')
  assert.equal(node.classes.has('is-dragging'), false, '松手后必须清除拖拽类')
})

test('client.js: 任务单 21 二次复审 · 调档不自动重扫；显式重扫失败保留所选档位并标注差异；挂载保留用户所选档位 (P1-2)', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  let reportCalls = 0
  const loaded = loadClient({
    storageMap, quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/report?intensity=max') { reportCalls += 1; return errorResponse('INTERNAL_ERROR', '体检失败', 500) }
      if (isReportUrl(url)) return jsonResponse(report)
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  const labels = findAll(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-label') === 0)
  labels[5].props.onClick()
  await tick(30)
  assert.equal(reportCalls, 0, '调档不得自动重扫')
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '所选档位必须落盘')
  const rootNow = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0)
  assert.equal(rootNow.props['data-tier'], 'max', '滑块必须停在用户所选档位')

  const rescan = findAll(inst.tree, (node) => node.type === 'button' && /按新档位重新体检/.test(collectText(node)))[0]
  assert.ok(rescan, '必须给出显式重扫入口')
  rescan.props.onClick()
  await tick(30)
  assert.equal(reportCalls, 1, '显式重扫必须真的发起请求')
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '重扫失败不得回滚用户所选档位')
  const rootAfter = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0)
  assert.equal(rootAfter.props['data-tier'], 'max', '失败后滑块仍停在用户所选档位')
  assert.match(collectText(inst.tree), /重新体检失败/, '失败必须可见')
  assert.match(collectText(inst.tree), /当前报告仍是「标准」档/, '必须明确标注报告档位与所选档位的差异')

  const cached = createTask21Report(new Date().toISOString())
  cached.summary.scanIntensity = 'standard'
  const second = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(cached)], [INTENSITY_KEY, 'max']]),
    quickCheckInstant: true,
    fetchImpl: async (url) => url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(cached),
  })
  const inst2 = second.harness.mount(second.PageComponent)
  t.after(() => inst2.unmount())
  const root2 = findOne(inst2.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0)
  assert.equal(root2.props['data-tier'], 'max', '挂载时必须保留用户所选档位')
  assert.equal(second.storageMap.get(INTENSITY_KEY), 'max', '不得把 localStorage 改回报告档位')
  assert.match(collectText(inst2.tree), /当前报告仍是「标准」档/, '挂载时必须标注差异')
})

test('client.js: 任务单 21 二次复审 · 写失败/网络中断诚实提示：保护报告刷新失败与升级/切换网络错误绝不谎称未修改 (P1-3)', async (t) => {
  // 1) user-protect 已保存但报告刷新失败。
  const report = createTask21Report(new Date().toISOString())
  const protectStorage = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const protectLoaded = loadClient({
    storageMap: protectStorage, quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/user-protect') return errorResponse('USER_PROTECT_REPORT_FAILED', '保护名单已保存，但刷新体检报告失败，请点击「重新体检」确认最新状态', 500)
      return jsonResponse(report)
    },
  })
  const protectInst = protectLoaded.harness.mount(protectLoaded.PageComponent)
  t.after(() => protectInst.unmount())
  openView(protectInst, 'all')
  const protectButton = findAll(protectInst.tree, (node) => node.type === 'button' && collectText(node) === '保护')[0]
  assert.ok(protectButton, '必须提供保护按钮')
  protectButton.props.onClick()
  await tick(20)
  const protectBanner = findOne(protectInst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
  assert.ok(protectBanner, '保护失败必须显示错误横幅')
  const protectBannerText = collectText(protectBanner)
  assert.match(protectBannerText, /保护名单已保存/, '必须如实告知名单已保存')
  assert.doesNotMatch(protectBannerText, /本次未修改任何配置/, '已保存时绝不能谎称未修改')

  // 2) 升级网络中断（无 code）→ 待确认，不得说插件仍保持原版本。
  const upgradeStorage = new Map([[STORAGE_KEY, JSON.stringify(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))]])
  const upgradeLoaded = loadClient({
    storageMap: upgradeStorage, quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) throw new Error('network down')
      return jsonResponse(createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true }))
    },
  })
  const upgradeInst = upgradeLoaded.harness.mount(upgradeLoaded.PageComponent)
  t.after(() => upgradeInst.unmount())
  openView(upgradeInst, 'compat')
  const upgradeButton = findAll(upgradeInst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')[0]
  assert.ok(upgradeButton, '必须提供一键升级按钮')
  upgradeButton.props.onClick()
  await tick(20)
  const upgradeText = collectText(upgradeInst.tree)
  assert.doesNotMatch(upgradeText, /没有被改动|仍保持原版本/, '升级网络中断绝不能宣称插件未被改动')
  assert.match(upgradeText, /升级结果待确认/)

  // 3) toggle 网络中断 → 结果待确认，不得宣称本次未修改任何配置。
  const toggleStorage = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const toggleLoaded = loadClient({
    storageMap: toggleStorage, quickCheckInstant: true,
    fetchImpl: async (url, init) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/toggle') throw new Error('network down')
      return jsonResponse(report)
    },
  })
  const toggleInst = toggleLoaded.harness.mount(toggleLoaded.PageComponent)
  t.after(() => toggleInst.unmount())
  openView(toggleInst, 'compat')
  const sleepButton = findAll(toggleInst.tree, (node) => node.type === 'button' && /休眠此插件/.test(collectText(node)))[0]
  assert.ok(sleepButton, '必须提供休眠此插件按钮')
  sleepButton.props.onClick()
  await tick(20)
  const toggleBanner = findOne(toggleInst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
  assert.ok(toggleBanner, 'toggle 失败必须显示错误横幅')
  const toggleBannerText = collectText(toggleBanner)
  assert.match(toggleBannerText, /操作结果待确认/)
  assert.doesNotMatch(toggleBannerText, /本次未修改任何配置/)
})

test('client.js: 任务单 21 二次复审 · 高报错摩擦插件在兼容排查有独立分组，角标计数与列表一致 (P1-7)', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins[0].compat = { status: 'ok', layer: 'runtime', installationBundle: false }
  report.plugins[0].highFriction = true
  report.plugins[0].toolErrorCount = 5
  report.plugins[0].toolErrorRate = 0.5
  report.plugins[0].status = 'active-heavy'
  const { inst } = mountTask21(t, report)
  openView(inst, 'compat')
  const text = collectText(inst.tree)
  assert.match(text, /高报错摩擦/, '兼容排查必须出现高报错摩擦分组')
  assert.doesNotMatch(text, /没有需要排查的插件/, '有高报错摩擦插件时不得显示空态')
  assert.ok(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-compatitem').length >= 1, '高报错摩擦插件必须渲染为兼容排查卡片')
})

test('client.js: 任务单 21 二次复审 · 复制诊断与降级技术详情复用统一脱敏管道，不泄漏路径与凭据 (P1-8)', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.dataComplete = false
  report.summary.degradedReasons = ['读取 /srv/secret/config.yml 失败 access_token=abc123def456']
  report.summary.degradedGuidance = [{ code: 'x', title: '读取 C:\\Users\\Alice Smith\\.dsh\\x 失败', reason: '路径 /home/bob/secret', suggestion: '删除 /srv/secret/x 或重置 npm_token=abcdef123456', canRetry: true, canReportIssue: true }]
  report.summary.toolsProbeDetail = 'C:\\Users\\Alice Smith\\tools\\probe.js tried: tools'
  report.warnings = ['warn at /srv/app/secret.txt']
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const loaded = loadClient({ storageMap, quickCheckInstant: true, fetchImpl: async (url) => url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report) })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  const pageText = collectText(inst.tree)
  assert.doesNotMatch(pageText, /\/srv\/|C:\\Users|Alice Smith|\/home\/bob|abc123def456|abcdef123456/, '降级原因/技术详情不得泄漏路径与凭据')
  const copy = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '复制诊断信息')[0]
  assert.ok(copy, '必须提供复制诊断信息按钮')
  copy.props.onClick()
  await tick(10)
  assert.equal(loaded.clipboardCalls.length, 1)
  const copied = loaded.clipboardCalls[0]
  assert.doesNotMatch(copied, /\/srv\/|C:\\Users|Alice Smith|\/home\/bob|abc123def456|abcdef123456/, copied)
  assert.match(copied, /<local path omitted|\[local path omitted|本地路径已省略/, '必须以脱敏占位符替代路径')
})

test('client.js: 任务单 21 二次复审 · 扫描请求超时随体检档位与批量目标数放宽 (P1-6)', async () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(T.scanRequestTimeoutMs('light'), 45000)
  assert.equal(T.scanRequestTimeoutMs('standard'), 60000)
  assert.equal(T.scanRequestTimeoutMs('plus'), 75000, 'plus 档超时必须为 75 秒')
  assert.equal(T.scanRequestTimeoutMs('deep', 1), 90000)
  assert.equal(T.scanRequestTimeoutMs('ultra', 1), 105000, 'ultra 档超时必须为 105 秒')
  assert.equal(T.scanRequestTimeoutMs('max', 1), 120000)
  assert.equal(T.scanRequestTimeoutMs('standard', 2), 70000)
  assert.equal(T.scanRequestTimeoutMs('plus', 2), 85000, 'plus 批量按 base + 目标数 × 5 秒：75000 + 2 × 5000')
  assert.equal(T.scanRequestTimeoutMs('ultra', 2), 115000, 'ultra 批量按 base + 目标数 × 5 秒：105000 + 2 × 5000')
  assert.equal(T.scanRequestTimeoutMs('max', 30), 300000, '批量上限 30 个目标也不得超过 5 分钟硬上限')
})

// ===== 任务单 21 · 三次复审：外观重做 + 重扫不再锁死 + 调档与扫描解耦 =====

test('client.js: 任务单 21 三次复审 · 档位名用主题文本色（暗色可读），强度拉条结构', async (t) => {
  const css = extractAllStyleText(CLIENT_SOURCE)
  assert.match(css, /\.ps-intensity-tiername\{[^}]*color:var\(--ps-text\)/, '档位名必须用主题文本色，暗色下可读')
  assert.doesNotMatch(css, /\.ps-intensity-badge\{/, '不得再使用易被主题覆盖的渐变徽章')
  assert.match(css, /\.ps-intensity-rail\{[^}]*border-radius:999px/, '强度拉条必须是圆角凹槽轨道')
  assert.match(css, /\.ps-intensity-ticks i\{[^}]*position:absolute/, '6 道刻度线必须精确定位在轨道下方')
  assert.match(css, /\.ps-intensity-label\{[^}]*border:0/, '档位标签不得再是描边按钮')

  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst } = mountTask21(t, report)
  const tierName = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-tiername')
  assert.ok(tierName, '必须渲染档位名')
  assert.equal(collectText(tierName), '标准')
  const track = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  const ticks = findAll(track, (node) => node.type === 'i')
  assert.equal(ticks.length, 6, '必须渲染 6 个刻度')
  assert.ok(findOne(track, (node) => node.props && node.props.className === 'ps-intensity-thumb'), '必须渲染抓手')
  assert.ok(findOne(track, (node) => node.props && node.props.className === 'ps-intensity-fill'), '必须渲染填充')
  assert.ok(findOne(track, (node) => node.props && node.props.className === 'ps-intensity-bubble'), '必须渲染拖拽气泡')
})

test('client.js: 任务单 21 三次复审 · 重扫期间滑块保持可交互（不再锁死），报告落地后标注档位差异', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  let release = null
  const gate = new Promise((resolve) => { release = resolve })
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const loaded = loadClient({
    storageMap, quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (isReportUrl(url)) { await gate; return jsonResponse(report) }
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  const refresh = findAll(inst.tree, (node) => node.type === 'button' && /重新体检/.test(collectText(node)))[0]
  assert.ok(refresh, '必须能找到「重新体检」入口')
  refresh.props.onClick()
  await tick(10)
  const track = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  assert.equal(track.props['aria-disabled'], 'false', '重扫期间滑块不得锁死')
  assert.equal(track.props.tabIndex, 0, '重扫期间滑块必须仍可聚焦')
  assert.match(collectText(inst.tree), /正在按「标准」重扫/, '重扫期间必须给出状态提示')
  const labels = findAll(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-label') === 0)
  labels[5].props.onClick()
  await tick(10)
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '重扫期间仍可调档')
  release()
  await tick(40)
  const root = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0)
  assert.equal(root.props['data-tier'], 'max', '报告落地后不得把用户所选档位改回去')
  assert.match(collectText(inst.tree), /当前报告仍是「标准」档/, '报告档位与所选档位不一致时必须明确标注')
})

test('client.js: 任务单 21 三次复审 · 渲染替换轨道节点导致 lostpointercapture 时不得结束拖拽', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const calls = []
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: createTask21Fetch(report, calls),
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  const trackOf = () => findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-track')
  const makeNode = (connected) => {
    const classes = new Set()
    const fill = { style: { width: '25%' } }
    const thumb = { style: { left: '25%' } }
    const bubble = { style: { left: '25%' }, firstChild: { nodeType: 3, nodeValue: '标准', nextSibling: null } }
    const ticks = [0, 1, 2, 3, 4, 5].map(() => ({ classList: { passed: false, toggle(name, on) { if (name === 'is-passed') this.passed = on === true } } }))
    const rootNode = { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name) } } }
    return {
      classes, fill, thumb, bubble, ticks, isConnected: connected,
      getBoundingClientRect: () => ({ left: 100, width: 400, top: 10, height: 64 }),
      closest: (selector) => selector === '.ps-intensity' ? rootNode : null,
      querySelector: (selector) => selector === '.ps-intensity-fill' ? fill : selector === '.ps-intensity-thumb' ? thumb : selector === '.ps-intensity-bubble' ? bubble : null,
      querySelectorAll: (selector) => selector === '.ps-intensity-ticks i' ? ticks : [],
      setPointerCapture() {},
    }
  }
  const oldNode = makeNode(false)
  const freshNode = makeNode(true)
  loaded.sandbox.document.querySelector = (selector) => selector === '.ps-intensity-track' ? freshNode : null

  trackOf().props.onPointerDown({ currentTarget: oldNode, clientX: 300, pointerId: 1 })
  assert.equal(oldNode.classes.has('is-dragging'), true, 'pointerdown 必须进入拖拽态')
  trackOf().props.onLostPointerCapture({ currentTarget: oldNode })
  assert.equal(freshNode.classes.has('is-dragging'), true, '节点被替换后必须在新轨道上继续拖拽')
  assert.equal(freshNode.thumb.style.left, '50%', '新轨道必须继承拖拽视觉（50% 平滑跟手）')
  assert.equal(loaded.storageMap.get(INTENSITY_KEY) || 'standard', 'standard', 'lostpointercapture 不得提交档位')

  trackOf().props.onPointerUp({ currentTarget: freshNode, clientX: 380 })
  await tick(20)
  assert.equal(loaded.storageMap.get(INTENSITY_KEY), 'ultra', '6 档下 70% 松手仍必须提交到吸附档位「深入」')
  assert.equal(freshNode.classes.has('is-dragging'), false, '松手后清除拖拽类')
})

test('client.js: 重合组无可休眠成员时明确标注仅提示，核心锁定/官方成员不被当作建议淘汰项', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const group = report.overlapGroups[3]
  group.redundantEntryIds = []
  group.reducibleTokens = 0
  group.reducibleTools = 0
  group.members[0].protected = true
  group.members[0].official = true
  group.members[0].pluginOrigin = 'official'
  group.members[0].isPrimary = true
  group.members[0].verdict = 'primary'
  group.members[1].protected = true
  group.members[1].official = true
  group.members[1].pluginOrigin = 'official'
  group.members[1].isPrimary = false
  group.members[1].verdict = 'review'
  group.members[1].used30d = null
  const { inst } = mountTask21(t, report)
  openView(inst, 'overlaps')
  const card = findOne(inst.tree, (node) => node.props && String(node.props.id || '') === 'ps-ovlgroup-' + group.id)
  assert.ok(card, 'must render the overlap group card')
  const text = collectText(card)
  assert.match(text, /其余成员（仅提示）/, '不可休眠的成员必须以中性列名展示')
  assert.match(text, /无需休眠/, '无可休眠成员时必须显式说明无需休眠')
  assert.match(text, /来源（官方\/社区\/本地）不等于能力不重合/, '必须解释官方来源与能力重合无关')
  assert.match(text, /核心锁定/, '核心锁定成员必须保留锁定徽标')
  assert.equal(findAll(card, (node) => node.type === 'button' && /留主将，休眠其余/.test(collectText(node))).length, 0, '没有可休眠成员时绝不能出现休眠按钮')
})

test('client.js: 官方优先 · 官方重合组把非官方重叠项标为「官方优先 · 建议休眠」并保留显式确认步骤', async (t) => {
  const report = createOverlapReport(new Date().toISOString())
  const group = report.overlapGroups[0]
  group.members[0].official = true
  group.members[0].protected = true
  group.members[0].pluginOrigin = 'official'
  group.members[0].verdict = 'primary'
  group.members[0].canToggle = false
  group.members[1].official = false
  group.members[1].verdict = 'official-preferred'
  group.members[1].used30d = 28
  group.members[1].canToggle = true
  group.redundantEntryIds = ['demo-web-fetcher']
  const { inst, calls } = mountTask21(t, report)
  openView(inst, 'overlaps')
  const card = findOne(inst.tree, (node) => node.props && String(node.props.id || '') === 'ps-ovlgroup-' + group.id)
  assert.ok(card, 'must render the official-priority group')
  const text = collectText(card)
  assert.match(text, /官方优先 · 建议休眠/, 'non-official overlap must yield to official priority')
  assert.doesNotMatch(text, /高频使用 · 建议保留/, 'official-priority must override the high-usage keep verdict')
  assert.match(text, /其余成员（含可休眠 1 个）/, 'column heading must show there is a sleep candidate')
  assert.match(text, /官方优先：/, 'group must explain the official-priority rule')
  const sleep = findAll(card, (node) => node.type === 'button' && /留主将，休眠其余 1 个/.test(collectText(node)))[0]
  assert.ok(sleep, 'must offer the explicit sleep confirmation button')
  sleep.props.onClick()
  const confirmTitle = findAll(inst.tree, (node) => node.type === 'p' && /确认：保留主将，休眠其余 1 个插件/.test(collectText(node)))[0]
  assert.ok(confirmTitle, 'must require explicit confirmation before sleeping')
  const hint = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-ovlconfirmhint')
  assert.ok(hint, 'confirmation must explain the default-unchecked rule')
  assert.match(collectText(hint), /默认不勾选，请逐项确认后才会写入/)
  assert.doesNotMatch(collectText(hint), /默认全选/, '任务单 17 红线：官方优先也不得声称默认全选')
  const checkbox = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf('dsh-demo-web-fetcher') !== -1)
  assert.ok(checkbox, 'confirmation must name the non-official overlap item')
  assert.notEqual(checkbox.props.checked, true, '官方优先候选即使近期高频（used30d=28）也必须默认未勾选')
  const emptyConfirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('请至少选择 1 个插件') === 0)[0]
  assert.ok(emptyConfirm, 'nothing may be selected by default')
  assert.equal(emptyConfirm.props.disabled, true)
  emptyConfirm.props.onClick()
  await tick(5)
  assert.equal(calls.filter((call) => call.url === SLEEP_IDLE_URL).length, 0, 'an empty selection must never be written')
  // 用户逐项勾选后才允许提交，并且只提交被明确勾选的成员。
  checkbox.props.onChange()
  await tick(5)
  const confirmButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('确认休眠 1 个已选插件') === 0)[0]
  assert.ok(confirmButton, 'after explicit confirmation the official-preferred item may be submitted')
  assert.equal(confirmButton.props.disabled, false)
  confirmButton.props.onClick()
  await tick(20)
  const sleepCall = calls.find((call) => call.url === SLEEP_IDLE_URL)
  assert.ok(sleepCall, 'explicitly confirmed official-preferred item must POST sleep-idle')
  assert.deepEqual(sleepCall.body.entryIds, ['demo-web-fetcher'], 'only the explicitly checked member may be sent')
})

// ===== 任务单 22 · 全部插件清单排序 + Top 5 直达 Token 排行 =====

const ALL_SORT_KEY = 'plugin-slim:all-sort:v1'

/**
 * 任务单 22 专用 fixture（不改动 createTask21Report / createOverlapReport / createSampleReport 的既有字段与顺序）：
 * 6 个可管理插件 + 1 个用户保护插件，Token / 更新时间 / 最近使用 / 名称 四种顺序互不相同。
 * 覆盖：npm 发布日期优先（与安装时间新旧方向故意相反）、安装时间回退、两者都缺失、非法日期、
 * 最近使用缺失、Token 平局、已休眠（当前占用 0 + lastKnownFootprint）、用户保护插件。
 */
function createSortReport(generatedAt) {
  const report = createSampleReport(generatedAt, 7)
  report.summary.compatIssueCount = 1
  report.summary.compatCounts = { bundleSkipped: 0, rowDenied: 0, loadFailed: 0, rcRisk: 1, exempted: 0, highFriction: 0 }
  report.summary.releaseCacheCheckedAt = '2026-12-14T09:00:00.000Z'
  report.overlapGroups = []
  const base = {
    version: '1.0.0', enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: true,
    protected: false, userProtected: false, tools: [], deferredTools: 0,
    compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    toolErrorCount: 0, toolErrorRate: null, highFriction: false,
  }
  report.plugins = [
    { ...base, entryId: 't22-zeta', name: 'dsh-t22-zeta', description: 'Zeta 演示插件', status: 'active-heavy', alwaysLoadedTools: 6, alwaysLoadedTokens: 800, skillCount: 2, skillTokens: 200, totalContextTokens: 1000, used30d: 12, pluginOrigin: 'community', installedAt: '2026-12-01T08:00:00.000Z', lastUsedAt: '2026-12-10T08:00:00.000Z', compat: { status: 'rc-risk', layer: 'runtime', installationBundle: false, reason: '当前 0.3.0-rc.1 可用，但 DSH 0.3.0 正式版发布后可能失效' } },
    { ...base, entryId: 't22-alpha', name: 'dsh-t22-alpha', description: 'Alpha 演示插件', status: 'active-heavy', alwaysLoadedTools: 3, alwaysLoadedTokens: 300, skillCount: 1, skillTokens: 100, totalContextTokens: 400, used30d: 30, pluginOrigin: 'official', installedAt: '2026-11-20T08:00:00.000Z', publishedAt: '2026-12-05T08:00:00.000Z', releaseDateSource: 'npm', lastUsedAt: '2026-12-12T08:00:00.000Z' },
    { ...base, entryId: 't22-mid', name: 'dsh-t22-mid', description: 'Mid 演示插件', status: 'idle-heavy', alwaysLoadedTools: 1, alwaysLoadedTokens: 50, totalContextTokens: 50, used30d: 0, pluginOrigin: 'local', installedAt: '2026-12-08T08:00:00.000Z', publishedAt: '2026-10-01T08:00:00.000Z', releaseDateSource: 'npm', lastUsedAt: null },
    { ...base, entryId: 't22-sleep', name: 'dsh-t22-sleep', description: 'Sleep 演示插件（报告残留 900 Skills Token）', status: 'sleeping', enabled: false, configuredEnabled: false, alwaysLoadedTools: 0, alwaysLoadedTokens: 0, skills: [{ name: 'sleep-residual-skill', description: '休眠插件残留的 Skills 提示词', chars: 2400, estimatedTokens: 900 }], skillCount: 1, skillTokens: 900, totalContextTokens: 900, used30d: 0, pluginOrigin: 'community', installedAt: '2026-12-10T08:00:00.000Z', lastUsedAt: '2026-12-01T08:00:00.000Z', lastKnownFootprint: { alwaysLoadedTools: 5, alwaysLoadedTokens: 900 } },
    { ...base, entryId: 't22-nodate', name: 'dsh-t22-nodate', description: 'Nodate 演示插件', status: 'active-heavy', alwaysLoadedTools: 2, alwaysLoadedTokens: 200, totalContextTokens: 200, used30d: 5, pluginOrigin: 'local', installedAt: null, publishedAt: null, releaseDateSource: null, lastUsedAt: '2026-12-05T08:00:00.000Z' },
    { ...base, entryId: 't22-baddate', name: 'dsh-t22-baddate', description: 'Baddate 演示插件', status: 'zero-burden', alwaysLoadedTools: 0, alwaysLoadedTokens: 0, totalContextTokens: 0, used30d: 0, pluginOrigin: 'official', installedAt: 'not-a-date', publishedAt: 'not-a-date', releaseDateSource: 'npm', lastUsedAt: 'nope' },
    { ...base, entryId: 't22-guarded', name: 'dsh-t22-guarded', description: 'Guarded 演示插件', status: 'user-protected', userProtected: true, alwaysLoadedTools: 4, alwaysLoadedTokens: 5000, totalContextTokens: 5000, used30d: 40, pluginOrigin: 'official', installedAt: '2026-12-12T08:00:00.000Z', lastUsedAt: '2026-12-13T08:00:00.000Z' },
  ]
  return report
}

// 四种非默认排序的期望顺序（仅主清单，不含受保护区）。
const SORT_ORDER_DEFAULT = ['t22-zeta', 't22-alpha', 't22-mid', 't22-sleep', 't22-nodate', 't22-baddate']
const SORT_ORDER_TOKENS = ['t22-zeta', 't22-alpha', 't22-nodate', 't22-mid', 't22-baddate', 't22-sleep']
const SORT_ORDER_UPDATED = ['t22-sleep', 't22-alpha', 't22-zeta', 't22-mid', 't22-baddate', 't22-nodate']
const SORT_ORDER_RECENT = ['t22-alpha', 't22-zeta', 't22-nodate', 't22-sleep', 't22-baddate', 't22-mid']
const SORT_ORDER_NAME = ['t22-alpha', 't22-baddate', 't22-mid', 't22-nodate', 't22-sleep', 't22-zeta']

const sortSelect = (tree) => findOne(tree, (node) => node && node.props && node.type === 'select' && node.props['aria-label'] === '插件排序方式')
const sortCardIds = (tree) => findAll(tree, (node) => node && node.props && node.type === 'article' && String(node.props.className || '') === 'ps-plugin').map((node) => node.props.key)
const sortNote = (tree) => findOne(tree, (node) => node && node.props && node.props.className === 'ps-sortnote')
const sortOriginGroup = (tree) => findOne(tree, (node) => node && node.props && node.props['aria-label'] === '按来源筛选插件')
const sortChipGroup = (tree) => findOne(tree, (node) => node && node.props && node.props['aria-label'] === '按维度快速筛选插件')
const sortSearchInput = (tree) => findOne(tree, (node) => node && node.props && node.type === 'input' && node.props.type === 'search')
const sortButtonIn = (group, text) => findAll(group, (node) => node && node.props && node.type === 'button' && collectText(node).indexOf(text) !== -1)[0]

test('client.js: 任务单 22 · 排序纯函数：5 种顺序、缺失置底、平局稳定、入参与元素不被修改、非法值回退默认', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(T.ALL_SORT_STORAGE_KEY, ALL_SORT_KEY, '存储键必须与规格一致')
  // 注意：TEST_EXPORTS 里的数组来自 vm 沙箱 realm，断言前统一用 Array.from 转回本 realm，避免跨 realm 原型比较。
  const optionIds = Array.from(T.ALL_SORT_OPTIONS).map((item) => item.id)
  const optionLabels = Array.from(T.ALL_SORT_OPTIONS).map((item) => item.label)
  assert.deepEqual(optionIds, ['default', 'tokens', 'updated', 'recent', 'name'])
  assert.deepEqual(optionLabels, ['默认推荐', 'Token 用量（高 → 低）', '更新时间（新 → 旧）', '最近使用（近 → 远）', '名称（A → Z）'])

  assert.equal(T.normalizeAllSort('tokens'), 'tokens')
  assert.equal(T.normalizeAllSort('  updated  '), 'updated', 'trim 后命中即合法')
  for (const bad of ['', '   ', 'bogus', 'Tokens', 'token', null, undefined, 42, {}, [], true]) {
    assert.equal(T.normalizeAllSort(bad), 'default', '非法值必须回退默认：' + String(bad))
  }

  // 更新时间：npm 优先、安装回退、非法/缺失置底。
  assert.equal(T.pluginUpdatedAtMs({ releaseDateSource: 'npm', publishedAt: '2026-12-05T08:00:00.000Z', installedAt: '2026-11-20T08:00:00.000Z' }), Date.parse('2026-12-05T08:00:00.000Z'))
  assert.equal(T.pluginUpdatedAtMs({ releaseDateSource: 'install', publishedAt: '2026-12-05T08:00:00.000Z', installedAt: '2026-11-20T08:00:00.000Z' }), Date.parse('2026-11-20T08:00:00.000Z'), '非 npm 源绝不能用 publishedAt')
  assert.equal(T.pluginUpdatedAtMs({ publishedAt: '2026-12-05T08:00:00.000Z', installedAt: '2026-11-20T08:00:00.000Z' }), Date.parse('2026-11-20T08:00:00.000Z'), '缺 releaseDateSource 时不得用 publishedAt')
  assert.equal(T.pluginUpdatedAtMs({ releaseDateSource: 'npm', publishedAt: 'not-a-date', installedAt: '2026-11-20T08:00:00.000Z' }), Date.parse('2026-11-20T08:00:00.000Z'), 'npm 日期非法时回退安装时间')
  assert.equal(T.pluginUpdatedAtMs({ installedAt: 'not-a-date' }), null)
  assert.equal(T.pluginUpdatedAtMs({}), null)
  assert.equal(T.pluginUpdatedAtMs(null), null)
  assert.equal(T.pluginLastUsedAtMs({ lastUsedAt: '2026-12-10T08:00:00.000Z' }), Date.parse('2026-12-10T08:00:00.000Z'))
  assert.equal(T.pluginLastUsedAtMs({ lastUsedAt: 'nope' }), null)
  assert.equal(T.pluginLastUsedAtMs({ lastUsedAt: null }), null)
  assert.equal(T.pluginLastUsedAtMs(undefined), null)

  const input = createSortReport(new Date().toISOString()).plugins.filter((plugin) => plugin.userProtected !== true)
  const ids = (list) => Array.from(list).map((plugin) => plugin.entryId)
  assert.deepEqual(ids(input), SORT_ORDER_DEFAULT, 'fixture 自身顺序即后端原顺序')

  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'default')), SORT_ORDER_DEFAULT, '默认排序必须保持后端原顺序')
  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'tokens')), SORT_ORDER_TOKENS, 'Token 降序 + 平局按名称')
  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'updated')), SORT_ORDER_UPDATED, 'npm 优先 / 安装回退 / 缺失置底')
  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'recent')), SORT_ORDER_RECENT, '最近使用降序 + 缺失置底')
  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'name')), SORT_ORDER_NAME, '名称升序')
  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'bogus')), SORT_ORDER_DEFAULT, '非法排序 id 回退默认')

  // 已休眠插件按当前占用（0）参与排序：真实档案里休眠插件的报告仍可能残留 Skills Token
  // （如已休眠的 brooks-lint 仍带 619）与 lastKnownFootprint，二者都不得顶替当前占用。
  // fixture 故意给 t22-sleep 填入 900 Skills Token：若未归零，它会排在 t22-alpha(400) 之前而不是最后。
  const sleeping = input.find((plugin) => plugin.entryId === 't22-sleep')
  assert.equal(T.pluginTotalContextTokens(sleeping), 900, 'fixture 休眠插件报告里必须残留 900 Skills Token')
  assert.equal(T.pluginSkillTokens(sleeping), 900)
  assert.equal(sleeping.lastKnownFootprint.alwaysLoadedTokens, 900)
  const sleepIndex = ids(T.sortPluginsByAllSort(input, 'tokens')).indexOf('t22-sleep')
  assert.equal(sleepIndex, SORT_ORDER_TOKENS.length - 1, '休眠插件必须按当前 0 参与 Token 排序并排到最后，不能凭残留 Skills 或唤醒体积插到活跃插件前')
  assert.deepEqual(ids(T.sortPluginsByAllSort(input, 'tokens')), ['t22-zeta', 't22-alpha', 't22-nodate', 't22-mid', 't22-baddate', 't22-sleep'], '休眠残留 900 Skills 不得插到活跃插件前')
  // 更新/最近使用/名称排序仍可正常读取休眠插件（不受 Token 归零影响）。
  assert.equal(ids(T.sortPluginsByAllSort(input, 'updated')).indexOf('t22-sleep'), 0, '休眠插件仍按更新时间正常排序')

  // 纯函数：返回新数组、入参数组与元素顺序/引用都不被改写。
  const sorted = T.sortPluginsByAllSort(input, 'tokens')
  assert.notEqual(sorted, input, '必须返回新数组')
  assert.deepEqual(ids(input), SORT_ORDER_DEFAULT, '入参数组顺序不得被修改')
  assert.equal(sorted.every((plugin) => input.indexOf(plugin) !== -1), true, '只能重排引用，不得复制或改写元素')
  assert.equal(input.every((plugin) => plugin.entryId && typeof plugin.name === 'string'), true)
  assert.equal(T.sortPluginsByAllSort(null, 'tokens').length, 0, '非数组入参必须安全降级为空数组')
  assert.equal(Array.isArray(T.sortPluginsByAllSort(undefined, 'name')), true, '非数组入参必须仍返回数组')

  // 任何分支都不得产生 NaN。
  for (const plugin of input) {
    assert.equal(Number.isNaN(T.pluginUpdatedAtMs(plugin)), false, '更新时间不得为 NaN：' + plugin.entryId)
    assert.equal(Number.isNaN(T.pluginLastUsedAtMs(plugin)), false, '最近使用不得为 NaN：' + plugin.entryId)
  }
})

test('client.js: 任务单 22 · 排序控件渲染：5 个选项、默认 default、label 绑定、非默认提示行与顺序', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')

  const select = sortSelect(inst.tree)
  assert.ok(select, '全部插件视图必须渲染排序下拉')
  assert.equal(select.props.id, 'ps-all-sort')
  assert.equal(select.props.value, 'default')
  assert.equal(select.props['data-sort'], 'default')
  assert.equal(select.props.className, 'ps-sortselect')
  assert.match(String(select.props.title), /按状态分组展示/, 'title 必须是当前口径')
  const options = findAll(select, (node) => node && node.props && node.type === 'option')
  assert.deepEqual(options.map((node) => node.props.value), ['default', 'tokens', 'updated', 'recent', 'name'])
  assert.deepEqual(options.map((node) => collectText(node)), ['默认推荐', 'Token 用量（高 → 低）', '更新时间（新 → 旧）', '最近使用（近 → 远）', '名称（A → Z）'])
  const label = findOne(inst.tree, (node) => node && node.props && node.type === 'label' && node.props.htmlFor === 'ps-all-sort')
  assert.ok(label, 'label 必须通过 htmlFor 绑定 ps-all-sort')
  assert.match(collectText(label), /排序/)
  assert.equal(sortNote(inst.tree), null, '默认排序不显示口径提示行')
  // 受保护区也用 .ps-plugins 容器（不带 data-sort）；主清单容器必须且只有一个带 data-sort。
  const sortLists = findAll(inst.tree, (node) => node && node.props && node.props.className === 'ps-plugins' && 'data-sort' in node.props)
  assert.equal(sortLists.length, 1, '只有主清单容器带 data-sort，受保护区容器不带')
  assert.equal(sortLists[0].props['data-sort'], 'default')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_DEFAULT, '默认顺序与后端一致')

  const changeSort = (value) => { sortSelect(inst.tree).props.onChange({ target: { value } }) }

  changeSort('tokens')
  assert.equal(sortSelect(inst.tree).props.value, 'tokens')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_TOKENS, '切到 Token 后卡片按 Token 降序')
  const tokensNote = sortNote(inst.tree)
  assert.ok(tokensNote, '非默认排序必须显示口径提示行')
  assert.equal(tokensNote.props.role, 'note')
  assert.equal(tokensNote.props['data-sort-note'], 'tokens')
  assert.match(collectText(tokensNote), /常驻工具 \+ Skills 提示词/)

  changeSort('updated')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_UPDATED, '更新时间：npm 优先 / 安装回退 / 缺失置底')
  const updatedNote = collectText(sortNote(inst.tree))
  assert.match(updatedNote, /npm 发布日期/)
  assert.match(updatedNote, /本机安装时间/)

  changeSort('recent')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_RECENT, '最近使用：缺失置底')
  assert.match(collectText(sortNote(inst.tree)), /从未调用或用量未知的排在最后/)

  changeSort('name')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_NAME, '名称升序')
  assert.match(collectText(sortNote(inst.tree)), /按插件名称升序/)

  changeSort('default')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_DEFAULT, '切回默认必须回到后端原顺序（证明未原地改写入参）')
  assert.equal(sortNote(inst.tree), null)
})

test('client.js: 任务单 22 · Top 5 直达：清空旧筛选 + 落到 Token 排序 + 写入持久化', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst, storageMap } = mountTask21(t, report)

  // 先把代际 / 来源 / 状态芯片 / 搜索全部设上，制造「被旧筛选截断」的现场。
  const eraPill = findAll(inst.tree, (node) => node && node.props && node.props.className === 'ps-erapill' && collectText(node).indexOf('未收录/本地') === 0)[0]
  assert.ok(eraPill, '代际胶囊必须可点（fixture 已带 releaseCacheCheckedAt）')
  eraPill.props.onClick()
  assert.equal(currentViewId(inst.tree), 'all')
  assert.match(collectText(inst.tree), /代际筛选：/)

  sortButtonIn(sortOriginGroup(inst.tree), '本地开发').props.onClick()
  sortButtonIn(sortChipGroup(inst.tree), '含常驻工具').props.onClick()
  sortSearchInput(inst.tree).props.onChange({ target: { value: 'nodate' } })
  await tick(260)
  assert.equal(sortCardIds(inst.tree).length, 1, '旧筛选下只能看到被截断的 1 张卡片')
  assert.equal(sortSearchInput(inst.tree).props.value, 'nodate')

  openView(inst, 'overview')
  const goAll = findAll(inst.tree, (node) => node && node.props && node.type === 'button' && collectText(node) === '查看全部插件 →')[0]
  assert.ok(goAll, '总览 Top 5 必须提供「查看全部插件 →」')
  assert.match(String(goAll.props.title), /按 Token 用量排序查看完整插件清单（会清空当前来源\/状态\/代际\/搜索筛选）/)
  goAll.props.onClick()

  assert.equal(currentViewId(inst.tree), 'all', '必须落到全部插件视图')
  assert.equal(sortSelect(inst.tree).props.value, 'tokens', '排序必须是 Token 用量')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_TOKENS, '卡片按 Token 降序且完整（无旧筛选残留）')
  assert.equal(sortSearchInput(inst.tree).props.value, '', '搜索框必须清空')
  assert.doesNotMatch(collectText(inst.tree), /代际筛选：/, '代际筛选必须清空')
  assert.equal(sortButtonIn(sortOriginGroup(inst.tree), '全部来源').props['aria-pressed'], 'true', '来源筛选必须回到全部来源')
  assert.equal(sortButtonIn(sortChipGroup(inst.tree), '全部').props['aria-pressed'], 'true', '状态芯片必须回到全部')
  assert.equal(storageMap.get(ALL_SORT_KEY), 'tokens', '直达必须把 tokens 写入 localStorage')
})

test('client.js: 任务单 22 · 排序选择持久化：写入、重载沿用、脏值回退默认', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst, storageMap } = mountTask21(t, report)
  openView(inst, 'all')
  sortSelect(inst.tree).props.onChange({ target: { value: 'updated' } })
  assert.equal(storageMap.get(ALL_SORT_KEY), 'updated', '选择必须写入 localStorage')
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_UPDATED)

  // 同一 storageMap 重新挂载一个新实例：排序必须沿用。
  const reloaded = loadClient({ storageMap, quickCheckInstant: true, fetchImpl: createTask21Fetch(report, []) })
  const inst2 = reloaded.harness.mount(reloaded.PageComponent)
  t.after(() => inst2.unmount())
  openView(inst2, 'all')
  assert.equal(sortSelect(inst2.tree).props.value, 'updated', '重载后必须沿用已保存排序')
  assert.deepEqual(sortCardIds(inst2.tree), SORT_ORDER_UPDATED, '重载后顺序必须正确')

  // 脏值（含非字符串）一律回退默认。
  for (const dirty of ['bogus', '', 42, null, undefined]) {
    const dirtyMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [ALL_SORT_KEY, dirty]])
    const loaded = loadClient({ storageMap: dirtyMap, quickCheckInstant: true, fetchImpl: createTask21Fetch(report, []) })
    const dirtyInst = loaded.harness.mount(loaded.PageComponent)
    t.after(() => dirtyInst.unmount())
    openView(dirtyInst, 'all')
    assert.equal(sortSelect(dirtyInst.tree).props.value, 'default', '脏值必须回退默认：' + String(dirty))
    assert.deepEqual(sortCardIds(dirtyInst.tree), SORT_ORDER_DEFAULT)
  }
})

test('client.js: 任务单 22 · 排序不污染其它视图与受保护区', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  await tick(30)

  const rowNames = (tree, className) => findAll(tree, (node) => node && node.props && node.type === 'article' && String(node.props.className || '').indexOf(className) === 0)
    .map((row) => collectText(findOne(row, (node) => node && node.props && node.props.className === 'ps-plugin-name')))
  const top5Ids = (tree) => {
    const list = findOne(tree, (node) => node && node.props && node.props.className === 'ps-burdenlist')
    return list ? findAll(list, (node) => node && node.props && node.type === 'li').map((node) => node.props.key) : []
  }

  openView(inst, 'slim')
  const slimBefore = rowNames(inst.tree, 'ps-slimrow')
  openView(inst, 'compat')
  const compatBefore = rowNames(inst.tree, 'ps-compatitem')
  openView(inst, 'overview')
  const top5Before = top5Ids(inst.tree)
  assert.ok(slimBefore.length >= 2, '休眠减负视图必须有可断言的条目')
  assert.ok(compatBefore.length >= 1, '兼容排查视图必须有可断言的条目')
  assert.ok(top5Before.length >= 2, '总览 Top 5 必须有可断言的条目')

  openView(inst, 'all')
  for (const value of ['tokens', 'updated', 'recent', 'name']) {
    sortSelect(inst.tree).props.onChange({ target: { value } })
    // 受保护区：用户保护插件仍只渲染一次，且不进入主清单。
    const protectedCards = findAll(inst.tree, (node) => node && node.props && node.type === 'div' && String(node.props.className || '') === 'ps-protectedcard')
    assert.equal(protectedCards.length, 1, '受保护区必须始终只渲染 1 张卡片（排序=' + value + '）')
    assert.match(collectText(protectedCards[0]), /dsh-t22-guarded/)
    assert.equal(sortCardIds(inst.tree).indexOf('t22-guarded'), -1, '受保护插件绝不进入主清单排序')
  }

  openView(inst, 'slim')
  assert.deepEqual(rowNames(inst.tree, 'ps-slimrow'), slimBefore, '休眠减负顺序与内容不受排序影响')
  openView(inst, 'compat')
  assert.deepEqual(rowNames(inst.tree, 'ps-compatitem'), compatBefore, '兼容排查顺序与内容不受排序影响')
  openView(inst, 'overview')
  assert.deepEqual(top5Ids(inst.tree), top5Before, '总览 Top 5 顺序不受排序影响')

  openView(inst, 'all')
  sortSelect(inst.tree).props.onChange({ target: { value: 'default' } })
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_DEFAULT, '切回默认必须回到后端原顺序')
})

test('client.js: 任务单 22 · 排序与筛选组合：来源筛选后排序，计数只随筛选变化', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')

  sortButtonIn(sortOriginGroup(inst.tree), '本地开发').props.onClick()
  assert.deepEqual(sortCardIds(inst.tree), ['t22-mid', 't22-nodate'], '来源筛选按后端原顺序')
  const titleOf = () => collectText(findOne(inst.tree, (node) => node && node.props && node.props.className === 'ps-sectiontitle'))
  assert.match(titleOf(), /插件清单（2）/)

  sortSelect(inst.tree).props.onChange({ target: { value: 'tokens' } })
  assert.deepEqual(sortCardIds(inst.tree), ['t22-nodate', 't22-mid'], '筛选后仍按 Token 降序')
  assert.match(titleOf(), /插件清单（2）/, '计数不得因排序变化')
  assert.equal(sortButtonIn(sortOriginGroup(inst.tree), '本地开发').props['aria-pressed'], 'true', '切排序不得重置筛选')
  assert.equal(sortSelect(inst.tree).props['data-sort'], 'tokens')
})

test('client.js: 任务单 22 · 可访问性与静态 CSS：aria-label / title / 焦点环 / 窄屏换行 / 无外链资源', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const select = sortSelect(inst.tree)
  assert.ok(select, '必须渲染排序下拉')
  assert.equal(select.props['aria-label'], '插件排序方式')
  assert.equal(typeof select.props.title, 'string')
  assert.ok(select.props.title.length > 0, 'title 必须给出当前口径')

  const css = extractAllStyleText(CLIENT_SOURCE)
  assert.match(css, /\.ps-root \.ps-sortbar\{/)
  assert.match(css, /\.ps-root \.ps-sortlabel\{/)
  assert.match(css, /\.ps-root \.ps-sortnote\{[^}]*overflow-wrap:anywhere/)
  assert.match(css, /\.ps-root \.ps-listhead-main\{[^}]*min-width:0/)
  assert.match(css, /\.ps-root select:focus-visible\{[^}]*outline:2px solid var\(--ps-focus\)/)
  assert.match(css, /@container plugin-slim \(max-width:720px\)\{[^@]*\.ps-sortbar\{width:100%/, '720px 窄屏必须让排序条换行占满一行')
  assert.match(css, /@container plugin-slim \(max-width:520px\)\{[^@]*\.ps-sortselect\{flex:1 1 auto/, '520px 窄屏必须允许下拉收缩不溢出')
  const declarations = ruleDeclarations(css, '.ps-root .ps-sortselect')
  assert.ok(declarations, '必须存在 .ps-sortselect 规则')
  assert.match(declarations, /min-height:32px/)
  assert.match(declarations, /border:1px solid var\(--ps-border\)/)
  assert.match(declarations, /border-radius:8px/)
  assert.match(declarations, /background:var\(--ps-card\)/)
  assert.match(declarations, /color:var\(--ps-text\)/)
  assert.match(declarations, /font:inherit/)
  assert.match(declarations, /appearance:none/)
  assert.match(declarations, /url\("data:image\/svg\+xml,/, '下拉箭头必须是内联 SVG')
  assert.equal(/url\(\s*["']?https?:/.test(declarations), false, '排序下拉不得引用任何外链资源')
  const { depth } = scanTopLevelRules(css)
  assert.equal(depth, 0, 'CSS 花括号必须逐字符平衡')
})

test('client.js: 任务单 22 · 普通导航不改排序、不清筛选（只有 Top 5 直达才强制 Token 排序）', async (t) => {
  const report = createSortReport(new Date().toISOString())
  const { inst, storageMap } = mountTask21(t, report)
  openView(inst, 'all')
  sortButtonIn(sortOriginGroup(inst.tree), '本地开发').props.onClick()
  sortSelect(inst.tree).props.onChange({ target: { value: 'tokens' } })
  assert.deepEqual(sortCardIds(inst.tree), ['t22-nodate', 't22-mid'])

  openView(inst, 'overview')
  openView(inst, 'all')
  assert.equal(sortSelect(inst.tree).props.value, 'tokens', '导航进全部插件必须沿用当前排序')
  assert.equal(sortButtonIn(sortOriginGroup(inst.tree), '本地开发').props['aria-pressed'], 'true', '导航不得清空来源筛选')
  assert.deepEqual(sortCardIds(inst.tree), ['t22-nodate', 't22-mid'], '导航不得清空筛选')
  assert.equal(storageMap.get(ALL_SORT_KEY), 'tokens')

  // 回到总览再点 Top 5 直达：这一次才强制切到 tokens 并清空筛选（此处排序已是 tokens，验证筛选被清空）。
  openView(inst, 'overview')
  findAll(inst.tree, (node) => node && node.props && node.type === 'button' && collectText(node) === '查看全部插件 →')[0].props.onClick()
  assert.deepEqual(sortCardIds(inst.tree), SORT_ORDER_TOKENS)
  assert.equal(sortButtonIn(sortOriginGroup(inst.tree), '全部来源').props['aria-pressed'], 'true')
})

// ===== 任务单 21B · 体检强度 6 档前端同步（与后端 lib/attribution.js 同版本） =====

const T21B_ORDER = ['light', 'standard', 'plus', 'deep', 'ultra', 'max']
const T21B_LABELS = { light: '轻量', standard: '标准', plus: '进阶', deep: '深度', ultra: '深入', max: '极限' }
const T21B_TIMEOUT_BASE = { light: 45000, standard: 60000, plus: 75000, deep: 90000, ultra: 105000, max: 120000 }

/** 只加载 client.js、不挂载面板：用于纯函数与后端 SSOT 的对比断言。 */
function loadTask21BExports() {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  return sandbox.__pluginSlimTestExports
}

function task21BTrackOf(tree) {
  return findOne(tree, (node) => node.props && node.props.className === 'ps-intensity-track')
}
function task21BRootOf(tree) {
  return findOne(tree, (node) => node.props && String(node.props.className || '').indexOf('ps-intensity ps-intensity-') === 0)
}
function task21BLabelsOf(tree) {
  return findAll(tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-label') === 0)
}
function task21BTicksOf(tree) {
  const track = task21BTrackOf(tree)
  return track ? findAll(track, (node) => node.type === 'i') : []
}
function task21BFillOf(tree) {
  return findOne(tree, (node) => node.props && node.props.className === 'ps-intensity-fill')
}
function task21BThumbOf(tree) {
  return findOne(tree, (node) => node.props && node.props.className === 'ps-intensity-thumb')
}
function task21BReportCalls(calls) {
  return calls.filter((call) => String(call.url || '').indexOf('report?intensity=') !== -1).length
}
function task21BCard(tree, name) {
  return findOne(tree, (node) => node.type === 'article' && String(node.props.className || '').indexOf('ps-plugin') === 0 && collectText(node).indexOf(name) !== -1)
}
function task21BRescanButton(tree) {
  return findAll(tree, (node) => node.type === 'button' && /按新档位重新体检/.test(collectText(node)))[0]
}

/** 6 档轨道节点 mock：与既有拖拽用例同构，填充 / 抓手 / 气泡各带行内位置，6 个刻度各带 is-passed 状态。 */
function makeTask21BTrackNode() {
  const classes = new Set()
  const fill = { style: { width: '25%' } }
  const thumb = { style: { left: '25%' } }
  const bubble = { style: { left: '25%' }, firstChild: { nodeType: 3, nodeValue: '标准', nextSibling: null } }
  const ticks = T21B_ORDER.map(() => ({
    classList: {
      passed: false,
      toggle(name, on) { if (name === 'is-passed') this.passed = on === true },
    },
  }))
  const rootNode = { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name) } } }
  return {
    classes, fill, thumb, bubble, ticks,
    getBoundingClientRect: () => ({ left: 100, width: 400, top: 10, height: 64 }),
    closest: (selector) => selector === '.ps-intensity' ? rootNode : null,
    querySelector: (selector) => selector === '.ps-intensity-fill' ? fill : selector === '.ps-intensity-thumb' ? thumb : selector === '.ps-intensity-bubble' ? bubble : null,
    querySelectorAll: (selector) => selector === '.ps-intensity-ticks i' ? ticks : [],
    setPointerCapture() {},
  }
}

/** 挂载并记录请求超时：给沙箱补一个 AbortController 桩，让 request() 真实走 setTimeout(超时)。 */
function mountTask21BWithTimeoutSpy(t, report, calls, extraStorage) {
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  for (const [key, value] of Object.entries(extraStorage || {})) storageMap.set(key, String(value))
  const loaded = loadClient({ storageMap, quickCheckInstant: true, fetchImpl: createTask21Fetch(report, calls) })
  const delays = []
  const hostSetTimeout = loaded.sandbox.setTimeout
  loaded.sandbox.setTimeout = (fn, delay) => { delays.push(delay); return hostSetTimeout(fn, delay) }
  loaded.sandbox.AbortController = class { constructor() { this.signal = { aborted: false } } abort() { this.signal.aborted = true } }
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  return { inst, storageMap, calls, delays }
}

test('client.js: 任务单 21B · 前端 6 档契约与后端 SSOT 逐档一致（顺序 / label / 会话上限 / 文件上限 / 源码 MB / 归一化 / 超时）', () => {
  const T = loadTask21BExports()
  const tiers = Array.from(T.SCAN_INTENSITY_TIERS)
  assert.deepEqual(tiers.map((tier) => tier.id), T21B_ORDER, '前端档位顺序必须是 light, standard, plus, deep, ultra, max')
  assert.deepEqual(tiers.map((tier) => tier.id), Array.from(SCAN_INTENSITY_ORDER), '前端顺序必须与后端 SCAN_INTENSITY_ORDER 完全一致')

  for (const tier of tiers) {
    const backend = BACKEND_TIERS[tier.id]
    assert.ok(backend, '后端必须存在档位 ' + tier.id)
    assert.equal(tier.label, backend.label, tier.id + ' 档名必须与后端一致')
    assert.equal(tier.label, T21B_LABELS[tier.id])
    assert.equal(tier.sessionLimit, backend.maxSessions, tier.id + ' 会话上限必须等于后端 maxSessions')
    assert.equal(tier.fileLimit, backend.maxFiles, tier.id + ' 文件上限必须等于后端 maxFiles')
    assert.equal(typeof tier.fileLimit, 'number', tier.id + ' fileLimit 必须是数字')
    assert.ok(tier.sourceLabel.indexOf('源码 ') !== -1, tier.id + ' sourceLabel 必须含「源码 」')
    assert.equal(tier.sourceLabel, '最近 ' + backend.maxSessions + ' 次会话 · 源码 ' + Math.round(backend.maxBytes / 1048576) + ' MB', tier.id + ' sourceLabel 必须与后端预算一致')
    assert.equal(tier.sourceLabel.split('源码 ')[1], Math.round(backend.maxBytes / 1048576) + ' MB', tier.id + ' meta 行取到的源码上限必须正确')
    assert.ok(typeof tier.hint === 'string' && tier.hint.length > 0, tier.id + ' 必须有 hint')
  }

  const plus = tiers[2]
  const ultra = tiers[4]
  assert.equal(plus.id, 'plus')
  assert.equal(plus.label, '进阶')
  assert.equal(plus.sessionLimit, 500)
  assert.equal(plus.fileLimit, 1000)
  assert.equal(plus.sourceLabel, '最近 500 次会话 · 源码 10 MB')
  assert.equal(plus.hint, '介于标准与深度之间，插件较多时稳步加深')
  assert.equal(ultra.id, 'ultra')
  assert.equal(ultra.label, '深入')
  assert.equal(ultra.sessionLimit, 1200)
  assert.equal(ultra.fileLimit, 3000)
  assert.equal(ultra.sourceLabel, '最近 1200 次会话 · 源码 24 MB')
  assert.equal(ultra.hint, '接近全量，长周期历史与大型打包插件')

  assert.equal(T.DEFAULT_SCAN_INTENSITY, 'standard')
  assert.equal(T.normalizeScanIntensity('plus'), 'plus')
  assert.equal(T.normalizeScanIntensity('ultra'), 'ultra')
  assert.equal(T.normalizeScanIntensity(' plus '), 'plus', 'trim 后必须精确匹配')
  assert.equal(T.normalizeScanIntensity('bogus'), 'standard', '脏值必须回退 standard')
  assert.equal(T.normalizeScanIntensity(''), 'standard')
  assert.equal(T.normalizeScanIntensity(null), 'standard')
  assert.equal(T.scanIntensityIndex('light'), 0)
  assert.equal(T.scanIntensityIndex('standard'), 1)
  assert.equal(T.scanIntensityIndex('plus'), 2)
  assert.equal(T.scanIntensityIndex('deep'), 3)
  assert.equal(T.scanIntensityIndex('ultra'), 4)
  assert.equal(T.scanIntensityIndex('max'), 5)
  assert.equal(T.scanIntensityIndex('bogus'), 1, '未知值兜底 index 1 仍是 standard')
  assert.equal(T.scanIntensityTier('ultra').label, '深入')
  assert.equal(T.scanIntensityLabelOf('ultra', '深度'), '深入')
  assert.equal(T.scanIntensityLabelOf('max', '深度'), '极限')
  assert.equal(T.scanIntensityLabelOf(' PLUS ', '深度'), '深度', '仅 trim 后精确匹配，不做大小写折叠')
  assert.equal(T.scanIntensityLabelOf(undefined, '深度'), '深度')
  assert.equal(T.scanIntensityLabelOf('bogus', '深度'), '深度')

  for (const id of T21B_ORDER) {
    assert.equal(T.scanRequestTimeoutMs(id), T21B_TIMEOUT_BASE[id], id + ' 单目标超时必须等于 base')
    assert.equal(T.scanRequestTimeoutMs(id, 1), T21B_TIMEOUT_BASE[id])
  }
  assert.equal(T.scanRequestTimeoutMs('plus'), 75000)
  assert.equal(T.scanRequestTimeoutMs('ultra'), 105000)
  assert.equal(T.scanRequestTimeoutMs('plus', 3), 90000, 'plus 批量：75000 + 3 × 5000')
  assert.equal(T.scanRequestTimeoutMs('ultra', 3), 120000, 'ultra 批量：105000 + 3 × 5000')
  assert.equal(T.scanRequestTimeoutMs('max', 30), 300000, '硬上限 300000 不变')
})

test('client.js: 任务单 21B · 拉条 6 档渲染与点击：6 标签 / 6 刻度 / aria-valuemax=5 / 抓手停在当前档刻度；点「进阶」「深入」只落盘 0 请求并给出 pending 文案', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst, storageMap, calls } = mountTask21(t, report)
  assert.deepEqual(task21BLabelsOf(inst.tree).map((node) => collectText(node)), ['轻量', '标准', '进阶', '深度', '深入', '极限'])
  assert.equal(task21BTicksOf(inst.tree).length, 6, '必须渲染 6 个档位刻度')
  assert.deepEqual(task21BTicksOf(inst.tree).map((node) => node.props.className.trim()), ['is-passed', 'is-passed is-active', '', '', '', ''], '标准档必须点亮前 2 个刻度并标出当前档')
  assert.equal(task21BFillOf(inst.tree).props.style.width, '20%', '标准档填充必须停在 20%')
  assert.equal(task21BThumbOf(inst.tree).props.style.left, '20%', '标准档抓手必须停在 20%')
  assert.equal(task21BLabelsOf(inst.tree).some((node) => node.props.style), false, '标签改由 6 等分网格排布，不再靠行内 left / transform 定位')
  const track = task21BTrackOf(inst.tree)
  assert.equal(track.props['aria-valuemin'], '0')
  assert.equal(track.props['aria-valuemax'], '5')
  assert.equal(track.props['aria-valuenow'], '1')
  assert.equal(task21BRootOf(inst.tree).props['data-tier'], 'standard')
  const before = task21BReportCalls(calls)

  task21BLabelsOf(inst.tree)[2].props.onClick()
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'plus', '点「进阶」必须落盘 plus')
  assert.equal(task21BReportCalls(calls), before, '调档 0 请求')
  assert.equal(task21BRootOf(inst.tree).props['data-tier'], 'plus')
  assert.equal(task21BTrackOf(inst.tree).props['aria-valuenow'], '2')
  assert.match(collectText(inst.tree), /已选「进阶」，当前报告仍是「标准」档/)
  assert.ok(task21BRescanButton(inst.tree), '必须给出显式重扫入口')

  task21BLabelsOf(inst.tree)[4].props.onClick()
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'ultra', '点「深入」必须落盘 ultra')
  assert.equal(task21BReportCalls(calls), before, '调档 0 请求')
  assert.equal(task21BRootOf(inst.tree).props['data-tier'], 'ultra')
  assert.equal(task21BTrackOf(inst.tree).props['aria-valuenow'], '4')
  assert.match(collectText(inst.tree), /已选「深入」，当前报告仍是「标准」档/)

  const rescanUltra = task21BRescanButton(inst.tree)
  assert.ok(rescanUltra)
  rescanUltra.props.onClick()
  await tick(20)
  assert.ok(calls.some((call) => call.url === 'api/plugin-slim/report?intensity=ultra'), '显式重扫必须按 ?intensity=ultra')

  task21BLabelsOf(inst.tree)[2].props.onClick()
  await tick(20)
  assert.match(collectText(inst.tree), /已选「进阶」，当前报告仍是「深入」档/, 'pending 文案必须说清报告实际档位')
  // 「重新体检」有 400ms 防连点保护：等保护窗口过去再点，验证 plus 的显式重扫。
  await tick(450)
  const rescanPlus = task21BRescanButton(inst.tree)
  assert.ok(rescanPlus)
  rescanPlus.props.onClick()
  await tick(20)
  assert.ok(calls.some((call) => call.url === 'api/plugin-slim/report?intensity=plus'), '显式重扫必须按 ?intensity=plus')
})

test('client.js: 任务单 21B · 键盘逐档（standard→plus→deep→ultra→max）与 Home / End 边界不越界，0 请求', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst, storageMap, calls } = mountTask21(t, report)
  const press = async (key) => {
    task21BTrackOf(inst.tree).props.onKeyDown({ key, preventDefault() {} })
    await tick(15)
  }
  for (const id of ['plus', 'deep', 'ultra', 'max']) {
    await press('ArrowRight')
    assert.equal(storageMap.get(INTENSITY_KEY), id, 'ArrowRight 必须逐档前进到 ' + id)
  }
  await press('ArrowRight')
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', '最高档再按 ArrowRight 不得越界')
  for (const id of ['ultra', 'deep', 'plus', 'standard', 'light']) {
    await press('ArrowLeft')
    assert.equal(storageMap.get(INTENSITY_KEY), id, 'ArrowLeft 必须逐档后退到 ' + id)
  }
  await press('ArrowLeft')
  assert.equal(storageMap.get(INTENSITY_KEY), 'light', '最低档再按 ArrowLeft 不得越界')
  await press('End')
  assert.equal(storageMap.get(INTENSITY_KEY), 'max', 'End 必须跳到最高档')
  await press('Home')
  assert.equal(storageMap.get(INTENSITY_KEY), 'light', 'Home 必须回到最低档')
  assert.equal(task21BReportCalls(calls), 0, '键盘调档 0 请求')
})

test('client.js: 任务单 21B · 拖拽吸附：80% → ultra、40% → plus（Math.round(pct / 100 × 6 − 0.5)），松手只落盘', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.summary.scanIntensity = 'standard'
  const { inst, storageMap, calls } = mountTask21(t, report)

  const node = makeTask21BTrackNode()
  task21BTrackOf(inst.tree).props.onPointerDown({ currentTarget: node, clientX: 420, pointerId: 1 })
  assert.equal(node.thumb.style.left, '80%', '80% 对应的位置必须是 index 4（80%）')
  assert.equal(node.ticks[3].classList.passed, true, '更低的刻度必须点亮')
  assert.equal(node.ticks[5].classList.passed, false, '100% 的刻度不得提前点亮')
  task21BTrackOf(inst.tree).props.onPointerUp({ currentTarget: node, clientX: 420 })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'ultra', '80% 松手必须吸附到「深入」')
  assert.equal(task21BRootOf(inst.tree).props['data-tier'], 'ultra')
  assert.equal(task21BTrackOf(inst.tree).props['aria-valuenow'], '4')
  assert.equal(node.classes.has('is-dragging'), false, '松手后必须清除拖拽类')

  const node2 = makeTask21BTrackNode()
  task21BTrackOf(inst.tree).props.onPointerDown({ currentTarget: node2, clientX: 260, pointerId: 2 })
  assert.equal(node2.thumb.style.left, '40%', '40% 对应的位置必须是 index 2（40%）')
  assert.equal(node2.ticks[3].classList.passed, false, '40% 不得点亮「深度」')
  task21BTrackOf(inst.tree).props.onPointerUp({ currentTarget: node2, clientX: 260 })
  await tick(20)
  assert.equal(storageMap.get(INTENSITY_KEY), 'plus', '40% 松手必须吸附到「进阶」')
  assert.equal(task21BRootOf(inst.tree).props['data-tier'], 'plus')
  assert.equal(task21BTrackOf(inst.tree).props['aria-valuenow'], '2')
  assert.equal(task21BReportCalls(calls), 0, '拖拽调档 0 请求')
})

test('client.js: 任务单 21B · plus / ultra 的 meta、hint、胶囊、aria-valuetext 与 NoticeBar 档位名不串档', async (t) => {
  const cases = [
    { id: 'plus', label: '进阶', sessions: '500', mb: '10 MB', files: '1,000', source: '最近 500 次会话 · 源码 10 MB', hint: '介于标准与深度之间，插件较多时稳步加深' },
    { id: 'ultra', label: '深入', sessions: '1,200', mb: '24 MB', files: '3,000', source: '最近 1200 次会话 · 源码 24 MB', hint: '接近全量，长周期历史与大型打包插件' },
  ]
  for (const item of cases) {
    const report = createTask21Report(new Date().toISOString())
    report.summary.scanIntensity = item.id
    const { inst } = mountTask21(t, report, [], { [INTENSITY_KEY]: item.id })
    const root = task21BRootOf(inst.tree)
    assert.ok(root, '滑块根节点必须存在')
    assert.equal(root.props['data-tier'], item.id)
    assert.ok(String(root.props.className).indexOf('ps-intensity-' + item.id) !== -1, '根节点必须带 ps-intensity-' + item.id)
    assert.equal(collectText(findOne(root, (node) => node.props && node.props.className === 'ps-intensity-tiername')), item.label)
    assert.equal(collectText(findOne(root, (node) => node.props && node.props.className === 'ps-intensity-source')), item.source)
    const meta = collectText(findOne(root, (node) => node.props && node.props.className === 'ps-intensity-meta'))
    assert.match(meta, new RegExp('会话上限 ' + item.sessions.replace(',', ',?')))
    assert.match(meta, new RegExp('源码上限 ' + item.mb))
    assert.match(meta, new RegExp('文件上限 ' + item.files.replace(',', ',?')))
    assert.ok(meta.indexOf(item.hint) === -1, '提示语已移到档位名下方，不再塞进预算行')
    assert.equal(collectText(findOne(root, (node) => node.props && node.props.className === 'ps-intensity-hint')), item.hint, '必须展示该档 hint')
    assert.equal(meta.indexOf('undefined'), -1, 'meta 不得出现 undefined')
    const track = task21BTrackOf(inst.tree)
    assert.equal(track.props['aria-valuetext'], item.label + ' · ' + item.source + ' · ' + item.hint)
    const currentIndex = item.id === 'plus' ? 2 : 4
    assert.equal(task21BThumbOf(inst.tree).props.style.left, currentIndex === 2 ? '40%' : '80%', '抓手必须停在当前档刻度上（40% / 80%）')
    assert.ok(task21BTicksOf(inst.tree)[currentIndex].props.className.indexOf('is-passed') !== -1, '当前档刻度必须点亮')
    assert.ok(task21BTicksOf(inst.tree)[currentIndex].props.className.indexOf('is-active') !== -1, '当前档刻度必须标记激活态')
    const labels = task21BLabelsOf(inst.tree)
    assert.equal(labels[item.id === 'plus' ? 2 : 4].props['aria-pressed'], 'true', '当前档标签必须 aria-pressed')
    const capsule = findOne(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-capsule') !== -1)
    assert.equal(collectText(capsule), item.label, '胶囊必须显示当前档名')
    assert.equal(capsule.props['aria-label'], '体检强度：' + item.label + '，点击展开调整')
    assert.match(collectText(inst.tree), new RegExp('有 2 个插件在「' + item.label + '」档下扫描未完整'), 'NoticeBar 必须标注报告档位')
  }
})

test('client.js: 任务单 21B · 本地兜底 scanReasonText 按报告实际档位取名（ultra→深入 / max→极限 / deep→深度），缺失才回退「深度」，绝不覆盖服务端文案', async (t) => {
  for (const id of T21B_ORDER) {
    const report = createTask21Report(new Date().toISOString())
    report.summary.scanIntensity = id
    const plugin = report.plugins[0]
    plugin.scanMode = 'deep'
    plugin.scanIncomplete = true
    plugin.scanTruncated = true
    plugin.scanReadFailed = false
    delete plugin.scanReason
    const { inst } = mountTask21(t, report, [], { [INTENSITY_KEY]: id })
    openView(inst, 'all')
    const card = task21BCard(inst.tree, 'dsh-t21-incomplete')
    assert.ok(card, '未完整插件卡片必须渲染')
    const text = collectText(findOne(card, (node) => node.props && node.props.className === 'ps-scannote'))
    assert.ok(text.indexOf('已扩大至' + T21B_LABELS[id] + '扫描上限') !== -1, id + ' 档兜底必须写「已扩大至' + T21B_LABELS[id] + '扫描上限」，实际：' + text)
    for (const other of Object.values(T21B_LABELS)) {
      if (other === T21B_LABELS[id]) continue
      assert.equal(text.indexOf('已扩大至' + other + '扫描上限'), -1, id + ' 档不得串到「' + other + '」')
    }
  }

  // 服务端已返回 scanReason 时绝不覆盖。
  const served = createTask21Report(new Date().toISOString())
  served.summary.scanIntensity = 'ultra'
  served.plugins[0].scanMode = 'deep'
  served.plugins[0].scanReason = '服务端已给出的原文'
  const servedMount = mountTask21(t, served, [], { [INTENSITY_KEY]: 'ultra' })
  openView(servedMount.inst, 'all')
  const servedText = collectText(findOne(task21BCard(servedMount.inst.tree, 'dsh-t21-incomplete'), (node) => node.props && node.props.className === 'ps-scannote'))
  assert.equal(servedText, '服务端已给出的原文', '不得覆盖服务端 scanReason')

  // 旧缓存没有 summary.scanIntensity：才回退「深度」。
  const legacy = createTask21Report(new Date().toISOString())
  delete legacy.summary.scanIntensity
  legacy.plugins[0].scanMode = 'deep'
  delete legacy.plugins[0].scanReason
  const legacyMount = mountTask21(t, legacy, [], { [INTENSITY_KEY]: 'standard' })
  openView(legacyMount.inst, 'all')
  const legacyText = collectText(findOne(task21BCard(legacyMount.inst.tree, 'dsh-t21-incomplete'), (node) => node.props && node.props.className === 'ps-scannote'))
  assert.ok(legacyText.indexOf('已扩大至深度扫描上限') !== -1, '旧缓存必须回退「深度」，实际：' + legacyText)
})

test('client.js: 任务单 21B · 深扫携带 plus / ultra：单插件与批量都是 intensity=deep + mainIntensity=当前档，超时走该档 base；max 主档仍传 max', async (t) => {
  for (const id of ['plus', 'ultra', 'max']) {
    const base = T21B_TIMEOUT_BASE[id]
    const expectedTarget = id === 'max' ? 'max' : 'deep'

    // 单插件深扫
    const singleReport = createTask21Report(new Date().toISOString())
    singleReport.summary.scanIntensity = id
    const singleCalls = []
    const single = mountTask21BWithTimeoutSpy(t, singleReport, singleCalls, { [INTENSITY_KEY]: id })
    openView(single.inst, 'all')
    const card = task21BCard(single.inst.tree, 'dsh-t21-incomplete')
    const scan = findAll(card, (node) => node.type === 'button' && /深度扫描|重试扫描/.test(collectText(node)))[0]
    assert.ok(scan, '未完整卡片必须提供深扫入口')
    scan.props.onClick()
    await tick(30)
    const post = singleCalls.filter((call) => call.url === 'api/plugin-slim/deep-scan').pop()
    assert.ok(post, '必须 POST deep-scan')
    assert.equal(post.body.entryId, 't21-incomplete')
    assert.equal(post.body.intensity, expectedTarget, id + ' 主档单插件深扫目标档必须是 ' + expectedTarget + '（后端不降档，前端不得为 ultra 传 max）')
    assert.equal(post.body.mainIntensity, id, 'mainIntensity 必须原样传当前主档')
    assert.ok(single.delays.includes(base), id + ' 单插件深扫超时必须走 base ' + base + '，实际：' + JSON.stringify(single.delays))

    // 批量深扫
    const batchReport = createTask21Report(new Date().toISOString())
    batchReport.summary.scanIntensity = id
    const batchCalls = []
    const batch = mountTask21BWithTimeoutSpy(t, batchReport, batchCalls, { [INTENSITY_KEY]: id })
    const batchButton = findAll(batch.inst.tree, (node) => node.type === 'button' && /一键深度扫描这 2 个插件/.test(collectText(node)))[0]
    assert.ok(batchButton, 'NoticeBar 必须提供一键批量深扫')
    batchButton.props.onClick()
    await tick(30)
    const batchPost = batchCalls.filter((call) => call.url === 'api/plugin-slim/deep-scan').pop()
    assert.ok(batchPost, '必须 POST deep-scan')
    assert.deepEqual(batchPost.body.entryIds.slice().sort(), ['t21-incomplete', 't21-partial'])
    assert.equal(batchPost.body.intensity, expectedTarget)
    assert.equal(batchPost.body.mainIntensity, id)
    const perTarget = id === 'max' ? 8000 : 5000
    assert.ok(batch.delays.includes(base + 2 * perTarget), id + ' 批量 2 目标超时必须是 ' + (base + 2 * perTarget) + '，实际：' + JSON.stringify(batch.delays))
  }
})

test('client.js: 任务单 21B · 写接口携带 plus / ultra：user-protect / toggle 回包报告按当前档写回缓存，滑块与 report.summary.scanIntensity 一致', async (t) => {
  for (const id of ['plus', 'ultra']) {
    const report = createTask21Report(new Date().toISOString())
    report.summary.scanIntensity = 'standard'
    const reportFor = (tier) => {
      const next = JSON.parse(JSON.stringify(report))
      next.summary.scanIntensity = tier
      next.summary.sessionLimit = tier === 'plus' ? 500 : 1200
      return next
    }
    const calls = []
    const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [INTENSITY_KEY, id]])
    const loaded = loadClient({
      storageMap,
      quickCheckInstant: true,
      fetchImpl: async (url, init) => {
        const body = init && init.body ? JSON.parse(init.body) : null
        calls.push({ url, body })
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (url === 'api/plugin-slim/user-protect') {
          return jsonResponse({ ok: true, entryIds: body.entryIds, protected: body.protected, report: reportFor(body.intensity) })
        }
        if (url === 'api/plugin-slim/toggle') {
          return jsonResponse({ ok: true, entryId: body.entryId, disabled: true, snapshotId: 'snap-1', changed: true, effectiveNow: true, applied: { entryId: body.entryId, name: 'dsh-t21-unloaded', disabled: true }, report: reportFor(body.intensity) })
        }
        if (isReportUrl(url)) {
          const match = /[?&]intensity=([^&]+)/.exec(url)
          return jsonResponse(reportFor(match ? decodeURIComponent(match[1]) : 'standard'))
        }
        return jsonResponse({ ok: true })
      },
    })
    const inst = loaded.harness.mount(loaded.PageComponent)
    t.after(() => inst.unmount())
    const capsuleOf = () => findOne(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-intensity-capsule') !== -1)

    // user-protect
    assert.match(String(capsuleOf().props.title), new RegExp('已选「' + T21B_LABELS[id] + '」，当前报告仍是「标准」档'), '写操作前必须标注档位差异')
    assert.match(collectText(inst.tree), new RegExp('已选「' + T21B_LABELS[id] + '」，当前报告仍是「标准」档'))
    openView(inst, 'all')
    const protectButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '保护')[0]
    assert.ok(protectButton, '必须提供保护按钮')
    protectButton.props.onClick()
    await tick(30)
    const protectCall = calls.filter((call) => call.url === 'api/plugin-slim/user-protect').pop()
    assert.ok(protectCall, '必须 POST user-protect')
    assert.equal(protectCall.body.intensity, id, 'user-protect 必须携带当前档位')
    assert.equal(JSON.parse(storageMap.get(STORAGE_KEY)).summary.scanIntensity, id, '回包报告必须按当前档写回缓存')
    assert.equal(String(capsuleOf().props.title), '体检强度：' + T21B_LABELS[id] + '（点击展开调整）', '回包落地后差异提示必须消失')
    openView(inst, 'overview')
    assert.equal(task21BRootOf(inst.tree).props['data-tier'], id)
    assert.match(collectText(inst.tree), new RegExp('有 2 个插件在「' + T21B_LABELS[id] + '」档下扫描未完整'))

    // toggle
    openView(inst, 'compat')
    const sleep = findAll(inst.tree, (node) => node.type === 'button' && /休眠此插件/.test(collectText(node)))[0]
    assert.ok(sleep, '兼容排查必须渲染「休眠此插件」')
    sleep.props.onClick()
    await tick(20)
    if (!calls.some((call) => call.url === 'api/plugin-slim/toggle')) {
      const confirm = findAll(inst.tree, (node) => node.type === 'button' && /确认休眠/.test(collectText(node)))[0]
      assert.ok(confirm, '必须提供二次确认')
      confirm.props.onClick()
      await tick(20)
    }
    const toggle = calls.filter((call) => call.url === 'api/plugin-slim/toggle').pop()
    assert.ok(toggle, '必须 POST toggle')
    assert.equal(toggle.body.intensity, id, 'toggle 必须携带当前档位')
    assert.equal(JSON.parse(storageMap.get(STORAGE_KEY)).summary.scanIntensity, id, 'toggle 回包报告必须按当前档写回缓存')
    openView(inst, 'overview')
    assert.equal(task21BRootOf(inst.tree).props['data-tier'], id)
    assert.equal(collectText(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-intensity-tiername')), T21B_LABELS[id])
  }
})

test('client.js: 任务单 21B · 6 档视觉 CSS 与可访问性门禁：拉条同色系、当前档高亮、预算细条、reduced-motion、无外链资源、档位名主题色', () => {
  const css = extractAllStyleText(CLIENT_SOURCE)
  const { depth } = scanTopLevelRules(css)
  assert.equal(depth, 0, 'CSS 花括号必须逐字符平衡')

  // 6 档共用同一套品牌绿：填充与抓手中心都是纯强调色，不按档位换渐变。
  for (const id of T21B_ORDER) {
    assert.equal(ruleDeclarations(css, '.ps-intensity-' + id + ' .ps-intensity-fill'), null, id + ' 档不得再有独立填充规则')
    assert.equal(ruleDeclarations(css, '.ps-intensity-' + id + ' .ps-intensity-thumb'), null, id + ' 档不得再有独立抓手规则')
  }
  assert.doesNotMatch(css, /ps-intensity-(stop|shimmer)/, '不得残留能量柱与流动光效')
  assert.match(ruleDeclarations(css, '.ps-intensity-fill'), /background:var\(--ps-accent\)/, '填充必须是纯品牌绿')
  assert.match(ruleDeclarations(css, '.ps-intensity-thumb::after'), /background:var\(--ps-accent\)/, '抓手中心必须是强调色圆点')
  assert.match(ruleDeclarations(css, '.ps-intensity-ticks i.is-passed'), /color-mix\(in srgb,var\(--ps-accent\)/, '已到达的刻度必须是品牌绿的提亮')
  assert.match(ruleDeclarations(css, '.ps-intensity-label.is-current'), /color:var\(--ps-accent\)/, '当前档标签必须用强调色高亮')
  assert.match(ruleDeclarations(css, '.ps-intensity.is-dragging .ps-intensity-tiername'), /color:var\(--ps-accent\)/, '拖拽中档位名必须切到强调色表示实时读数')
  assert.match(ruleDeclarations(css, '.ps-intensity-gauge i'), /background:var\(--ps-accent\)/, '预算细条必须用强调色')
  assert.match(ruleDeclarations(css, '.ps-intensity-meta'), /grid-template-columns:repeat\(3,minmax\(84px,1fr\)\)/, '三项预算必须等分三格')

  const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
  assert.match(reduced, /animation:none!important/, 'reduced-motion 必须关闭连续动画')
  assert.match(reduced, /\.ps-intensity-thumb[^{}]*\{transition:none!important/, 'reduced-motion 必须关闭抓手过渡')
  assert.match(reduced, /\.ps-intensity-fill[^{}]*\{transition:none!important/, 'reduced-motion 必须关闭填充过渡')
  assert.match(reduced, /\.ps-intensity-gauge i[^{}]*\{transition:none!important/, 'reduced-motion 必须关闭预算细条过渡')
  assert.match(reduced, /\.ps-intensity-tiername[^{}]*\{transition:none!important/, 'reduced-motion 必须关闭档位名颜色过渡')

  assert.equal(/url\(\s*["']?https?:/.test(css), false, '不得引用外链字体 / 图片')
  assert.equal(/@import/.test(css), false, '不得 @import 外链样式')
  assert.match(ruleDeclarations(css, '.ps-intensity-tiername'), /color:var\(--ps-text\)/, '档位名必须用主题文本色')
  assert.match(ruleDeclarations(css, '.ps-intensity-label'), /color:var\(--ps-text3\)/, '标签必须用主题变量')
  assert.match(css, /@container ps-intensity \(max-width:600px\)\{\.ps-intensity-main\{grid-template-columns:minmax\(0,1fr\);gap:10px\}/, '窄容器（≤600px，含顶栏浮层）必须改为单列')
  assert.match(css, /@container ps-intensity \(max-width:420px\)\{\.ps-intensity-label\{padding:2px 3px;font-size:11px\}/, '窄容器（≤420px）必须收窄 6 个标签的内边距与字号')
  assert.doesNotMatch(css, /\.ps-intensity-label[^{}]*\{[^}]*display:none/, '任何宽度下都不得隐藏档位标签')
  assert.match(CLIENT_SOURCE, /'data-tier': value/, '滑块根节点必须输出 data-tier')
})

// ===== 任务单 24 · 旧缓存自动复验 + 兼容分组计数口径 + 忙碌态文案 =====

test('client.js: 任务单 24 · 重启后旧 localStorage 缓存与实时快检矛盾时自动复验一次，不死循环', async (t) => {
  const oldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  const cachedReport = createIssueReport(oldTime)
  cachedReport.summary.compatIssueCount = 1
  cachedReport.plugins = [cachedReport.plugins[0]]
  cachedReport.plugins[0].entryId = 'dsh-ops'
  cachedReport.plugins[0].name = 'dsh-ops'
  cachedReport.plugins[0].compat = { status: 'bundle-skipped', layer: 'bundle-gate', reason: 'engines.dsh 不满足' }

  const freshReport = createSampleReport(new Date().toISOString(), 1)
  freshReport.summary.compatIssueCount = 0
  freshReport.plugins[0].entryId = 'dsh-ops'
  freshReport.plugins[0].name = 'dsh-ops'
  freshReport.plugins[0].status = 'sleeping'
  freshReport.plugins[0].enabled = false
  freshReport.plugins[0].configuredEnabled = false
  freshReport.plugins[0].compat = { status: 'sleeping', layer: 'patch', reason: '插件当前处于用户休眠状态' }

  let reportCalls = 0
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(cachedReport)]])
  const loaded = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 0, severity: 'ok', items: [] }))
      if (isReportUrl(url)) {
        reportCalls += 1
        return jsonResponse(freshReport)
      }
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  await tick(60)
  assert.equal(reportCalls, 1, '旧缓存报告与快检 0 问题矛盾时必须自动后台复验 1 次')
  openView(inst, 'compat')
  assert.match(collectText(inst.tree), /没有需要排查的插件/, '复验完成后兼容页必须同步清零，不再残留旧的门禁跳过卡片')
  await tick(60)
  assert.equal(reportCalls, 1, '同步完成后绝不得重复拉取报告')
})

test('client.js: 任务单 24 · 兼容排查分组头口径与已先忽略一致，门禁跳过休眠按钮忙碌文案清晰', async (t) => {
  const report = createIssueReport(new Date().toISOString())
  report.summary.compatIssueCount = 1
  report.plugins = [report.plugins[0]]
  report.plugins[0].entryId = 'dsh-ops'
  report.plugins[0].name = 'dsh-ops'
  report.plugins[0].canToggle = true
  report.plugins[0].configuredEnabled = true
  report.plugins[0].compat = { status: 'bundle-skipped', layer: 'bundle-gate', reason: 'engines.dsh 不满足', installationBundle: false }

  let releaseToggle = null
  const toggleGate = new Promise((resolve) => { releaseToggle = resolve })
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(report)]])
  const loaded = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error', items: [{ entryId: 'dsh-ops', name: 'dsh-ops', compatStatus: 'bundle-skipped' }] }))
      if (url === 'api/plugin-slim/toggle') {
        await toggleGate
        return jsonResponse({ ok: true, report })
      }
      return jsonResponse(report)
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')

  // 门禁跳过插件的休眠按钮文案与提示边界
  const sleepBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠此插件')[0]
  assert.ok(sleepBtn, '必须渲染休眠此插件按钮')
  assert.match(String(sleepBtn.props.title || ''), /不改变 DSH 门禁判定|不会改变 DSH 门禁判定/, '门禁跳过插件的休眠提示必须说明不改变门禁判定')

  // 先忽略后，分组头计数必须显式区分「待排查 0 · 已忽略 1」
  const dismissBtn = findAll(inst.tree, (node) => node.type === 'button' && /先忽略/.test(collectText(node)))[0]
  assert.ok(dismissBtn, '必须渲染先忽略按钮')
  dismissBtn.props.onClick()
  await tick(20)
  const groupHead = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-compatgroup-head')
  assert.ok(groupHead, '必须渲染分组头')
  assert.match(collectText(groupHead), /待排查 0 · 已忽略 1/, '分组头计数必须与顶部待排查/已忽略口径一致')

  // 忙碌态文案改为「正在写入休眠配置…」，不再令人误解为「已休眠」
  const sleepBtn2 = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠此插件')[0]
  sleepBtn2.props.onClick()
  await tick(10)
  assert.match(collectText(inst.tree), /正在写入休眠配置…/, '忙碌态必须显示「正在写入休眠配置…」')
  releaseToggle()
  await tick(30)
})

test('client.js: 任务单 24 Track C-1 复审 · 关闭开机快检时丢弃在途 quick-check 响应（0 报告请求）；同数同 ID 但 compatStatus 变化也触发复验', async (t) => {
  const oldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  const cachedReport = createIssueReport(oldTime)
  cachedReport.summary.compatIssueCount = 1
  cachedReport.plugins = [cachedReport.plugins[0]]
  cachedReport.plugins[0].entryId = 'dsh-ops'
  cachedReport.plugins[0].name = 'dsh-ops'
  cachedReport.plugins[0].compat = { status: 'bundle-skipped', layer: 'bundle-gate', reason: 'engines.dsh 不满足' }

  // 1. 在途 quick-check 尚未返回前用户关闭「开机快检」，响应落地后必须丢弃且绝不发 /report 请求（P1-1）
  let resolveQuick = null
  const quickGate = new Promise((resolve) => { resolveQuick = resolve })
  let reportCalls = 0
  const storageMap = new Map([[STORAGE_KEY, JSON.stringify(cachedReport)]])
  const loaded = loadClient({
    storageMap,
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) {
        await quickGate
        return jsonResponse(createQuickCheck({ issueCount: 0, severity: 'ok', items: [] }))
      }
      if (isReportUrl(url)) {
        reportCalls += 1
        return jsonResponse(cachedReport)
      }
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  await tick(10)
  const quickSwitch = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox')
  assert.ok(quickSwitch, '必须渲染开机快检开关')
  quickSwitch.props.onChange({ target: { checked: false } })
  await tick(10)
  resolveQuick()
  await tick(40)
  assert.equal(reportCalls, 0, '关闭开机快检后，在途 quick-check 响应不得触发自动复验 /report 请求')

  // 2. 纯函数验证：同数同 ID 但 compatStatus 从 bundle-skipped 变为 load-failed 时必须判定失配（P2-1）
  const T = loaded.sandbox.__pluginSlimTestExports
  assert.equal(
    T.isCachedReportOutOfSyncWithQuick(cachedReport, {
      enabled: true,
      status: 'ready',
      checkedAt: new Date().toISOString(),
      data: createQuickCheck({
        issueCount: 1,
        severity: 'error',
        items: [{ entryId: 'dsh-ops', name: 'dsh-ops', compatStatus: 'load-failed' }],
      }),
    }),
    true,
    '同数同 ID 但 compatStatus 变化必须触发复验',
  )
  assert.equal(
    T.isCachedReportOutOfSyncWithQuick(cachedReport, {
      enabled: false,
      status: 'ready',
      checkedAt: new Date().toISOString(),
      data: createQuickCheck({ issueCount: 0, severity: 'ok', items: [] }),
    }),
    false,
    'enabled === false 时绝不判定失配',
  )
})


// ===== 任务单 25 Track B · 前端 H9 与 M2 / M17 / M19 / M20 / M21（2026-12-17） =====

test('client.js: 任务单 25 H9a · a network-failed upgrade is classified as uncertain and never claims nothing was changed', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) throw new Error('network down')
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const upgradeButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')[0]
  assert.ok(upgradeButton)
  upgradeButton.props.onClick()
  await tick(20)
  const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
  assert.ok(banner, 'a failed upgrade must surface the error banner')
  const bannerText = collectText(banner)
  assert.match(bannerText, /升级结果待确认/)
  assert.doesNotMatch(bannerText, /本次未修改任何配置/, 'a network-failed upgrade must not claim nothing changed')
  assert.doesNotMatch(bannerText, /仍保持原版本|没有被改动/)
})

test('client.js: HOST_IDENTITY_UNVERIFIED upgrade refusal is a safe "nothing changed" failure, not uncertain', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) {
        return errorResponse(
          'HOST_IDENTITY_UNVERIFIED',
          '无法确认宿主身份，已拒绝本次写入；请从 DSH 面板内操作，或升级 DSH 后重试。',
          403,
        )
      }
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const upgradeButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')[0]
  assert.ok(upgradeButton)
  upgradeButton.props.onClick()
  await tick(20)
  const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
  assert.ok(banner, 'a host-refused upgrade must surface the error banner')
  const bannerText = collectText(banner)
  assert.match(bannerText, /无法确认宿主身份，本次未写入/)
  assert.match(bannerText, /本次未修改任何配置/)
  assert.doesNotMatch(bannerText, /升级结果待确认/, 'the refusal happens before any write and must not be uncertain')
  assert.match(bannerText, /DSH 面板内操作/)
  const resultNotice = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-diag-result-error') !== -1)
  assert.ok(resultNotice, 'the per-plugin upgrade result must surface the refusal')
  assert.match(collectText(resultNotice), /无法确认宿主身份/)
  assert.match(collectText(resultNotice), /仍保持原版本，没有被改动/, 'a host-refused upgrade is known to leave the plugin untouched')
})

test('client.js: C-01 · 纯文本 401 与 JSON 身份拒绝不会把写操作误报为待确认（toggle）', async (t) => {
  const variants = [
    { name: 'plain-401-text', response: () => plainTextErrorResponse(401, 'unauthorized'), expect: /需要确认宿主会话身份/ },
    { name: 'plain-401-json-throws', response: () => plainTextErrorResponse(401, 'unauthorized', { jsonOnly: true }), expect: /需要确认宿主会话身份/ },
    { name: 'json-401', response: () => errorResponse('UNAUTHORIZED', '需要确认宿主会话身份，请刷新 DSH 页面后重试', 401), expect: /需要确认宿主会话身份/ },
    { name: 'json-403', response: () => errorResponse('FORBIDDEN', '仅允许在本机 DSH 页面内访问轻装接口', 403), expect: /仅允许在本机 DSH 页面内访问轻装接口/ },
    { name: 'json-503', response: () => errorResponse('HOST_AUTH_UNAVAILABLE', '宿主身份校验暂不可用，请稍后重试', 503), expect: /宿主身份校验暂不可用/ },
  ]
  for (const variant of variants) {
    const report = createSampleReport(new Date().toISOString(), 1)
    const loaded = loadClient({
      storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
      quickCheckInstant: true,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (url === 'api/plugin-slim/toggle') return variant.response()
        return jsonResponse(report)
      },
    })
    const inst = loaded.harness.mount(loaded.PageComponent)
    t.after(() => inst.unmount())
    openView(inst, 'all')
    const button = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
    assert.ok(button, variant.name + ' 必须渲染休眠按钮')
    button.props.onClick()
    await tick(20)
    const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
    assert.ok(banner, variant.name + ' 必须显示错误横幅')
    const text = collectText(banner)
    assert.match(text, /无法确认宿主身份，本次未写入/, variant.name + ' 必须是明确未写入')
    assert.match(text, variant.expect, variant.name + ' 必须显示对应原因')
    assert.match(text, /本次未修改任何配置/, variant.name + ' 必须说明未修改配置')
    assert.doesNotMatch(text, /操作结果待确认/, variant.name + ' 不得误报待确认')
  }
})

test('client.js: C-01 · 纯文本 401 与 JSON 身份拒绝不会把升级/保护名单误报为待确认', async (t) => {
  const upgradeVariants = [
    { name: 'upgrade-plain-401', response: () => plainTextErrorResponse(401, 'unauthorized'), expect: /需要确认宿主会话身份/ },
    { name: 'upgrade-json-401', response: () => errorResponse('UNAUTHORIZED', '需要确认宿主会话身份，请刷新 DSH 页面后重试', 401), expect: /需要确认宿主会话身份/ },
  ]
  for (const variant of upgradeVariants) {
    const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
    const loaded = loadClient({
      storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
      quickCheckInstant: true,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
        if (url === UPGRADE_URL) return variant.response()
        return jsonResponse(report)
      },
    })
    const inst = loaded.harness.mount(loaded.PageComponent)
    t.after(() => inst.unmount())
    openView(inst, 'compat')
    const upgradeButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')[0]
    assert.ok(upgradeButton, variant.name + ' 必须渲染一键升级')
    upgradeButton.props.onClick()
    await tick(20)
    const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
    assert.ok(banner, variant.name + ' 必须显示错误横幅')
    const bannerText = collectText(banner)
    assert.match(bannerText, /无法确认宿主身份，本次未写入/, variant.name)
    assert.match(bannerText, variant.expect, variant.name)
    assert.doesNotMatch(bannerText, /升级结果待确认/, variant.name + ' 不得误报升级结果待确认')
    const resultNotice = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-diag-result-error') !== -1)
    assert.ok(resultNotice, variant.name + ' 必须展示单插件升级结果')
    assert.match(collectText(resultNotice), variant.expect, variant.name)
    assert.match(collectText(resultNotice), /仍保持原版本，没有被改动/, variant.name + ' 必须明确原版本未改动')
  }

  const protectVariants = [
    { name: 'protect-plain-401', response: () => plainTextErrorResponse(401, 'unauthorized'), expect: /需要确认宿主会话身份/ },
    { name: 'protect-json-401', response: () => errorResponse('UNAUTHORIZED', '需要确认宿主会话身份，请刷新 DSH 页面后重试', 401), expect: /需要确认宿主会话身份/ },
  ]
  for (const variant of protectVariants) {
    const report = createIssueReport(new Date().toISOString())
    const loaded = loadClient({
      storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
      quickCheckInstant: true,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (url === USER_PROTECT_URL) return variant.response()
        return jsonResponse(report)
      },
    })
    const inst = loaded.harness.mount(loaded.PageComponent)
    t.after(() => inst.unmount())
    openView(inst, 'all')
    const protectButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '保护')[0]
    assert.ok(protectButton, variant.name + ' 必须渲染保护按钮')
    protectButton.props.onClick()
    await tick(20)
    const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
    assert.ok(banner, variant.name + ' 必须显示错误横幅')
    const text = collectText(banner)
    assert.match(text, /无法确认宿主身份，本次未写入/, variant.name)
    assert.match(text, variant.expect, variant.name)
    assert.doesNotMatch(text, /保护名单保存结果待确认/, variant.name + ' 不得误报保护名单结果待确认')
    assert.match(text, /本次未修改任何配置/, variant.name)
  }
})
test('client.js: 任务单 25 H9b · protecting during a loading checkup clears loading and the late report cannot overwrite the protect result', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const protectedReport = JSON.parse(JSON.stringify(report))
  protectedReport.plugins[0].userProtected = true
  protectedReport.plugins[0].status = 'user-protected'
  let resolveReport = null
  const reportGate = new Promise((resolve) => { resolveReport = resolve })
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === USER_PROTECT_URL) return jsonResponse({ ok: true, changed: true, report: protectedReport })
      if (isReportUrl(url)) { await reportGate; return jsonResponse(report) }
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')
  const refresh = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '重新体检')[0]
  assert.ok(refresh)
  refresh.props.onClick()
  await tick(5)
  assert.match(collectText(inst.tree), /体检中…/, 'the loading state must be visible after clicking 重新体检')
  const protectButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '保护')[0]
  assert.ok(protectButton, 'the all view must still render a protect button during loading')
  assert.equal(protectButton.props.disabled, true, 'write buttons should be disabled while a checkup is loading')
  protectButton.props.onClick()
  await tick(20)
  assert.match(collectText(inst.tree), /已保护 1 个插件/)
  assert.doesNotMatch(collectText(inst.tree), /体检中…/, 'loading must be released once the protect action claims the epoch')
  resolveReport()
  await tick(20)
  assert.match(collectText(inst.tree), /已保护 1 个插件/, 'the late stale report must not roll the protect result back')
  assert.equal(JSON.parse(loaded.storageMap.get(STORAGE_KEY)).plugins[0].userProtected, true, 'the cached report must stay on the protect result')
})

test('client.js: 任务单 25 H9c · a successful upgrade during a loading checkup invalidates the old report response', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  const upgraded = JSON.parse(JSON.stringify(report))
  upgraded.generatedAt = new Date().toISOString()
  upgraded.plugins[0].version = '0.6.0'
  upgraded.plugins[0].compat.status = 'ok'
  let resolveReport = null
  const reportGate = new Promise((resolve) => { resolveReport = resolve })
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === UPGRADE_URL) return jsonResponse({ ok: true, changed: true, entryId: 'demo-ops', from: '0.5.7', to: '0.6.0', report: upgraded })
      if (isReportUrl(url)) { await reportGate; return jsonResponse(report) }
      return jsonResponse({ ok: true })
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const refresh = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '重新体检')[0]
  refresh.props.onClick()
  await tick(5)
  const upgradeButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '一键升级')[0]
  assert.ok(upgradeButton, 'the upgrade button must remain rendered while loading')
  assert.equal(upgradeButton.props.disabled, true, 'the upgrade button must be disabled while a checkup is loading')
  upgradeButton.props.onClick()
  await tick(20)
  assert.match(collectText(inst.tree), /已将 dsh-ops 从 v0\.5\.7 升级到 v0\.6\.0/)
  assert.equal(JSON.parse(loaded.storageMap.get(STORAGE_KEY)).plugins[0].version, '0.6.0')
  resolveReport()
  await tick(20)
  assert.equal(JSON.parse(loaded.storageMap.get(STORAGE_KEY)).plugins[0].version, '0.6.0', 'the late stale report must not overwrite the upgraded version in cache')
  assert.match(collectText(inst.tree), /v0\.6\.0/)
})

test('client.js: 任务单 25 H9d · a failed batch deep scan is not misclassified as an upgrade attempt', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/deep-scan') throw new Error('scan boom')
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  const batch = findAll(inst.tree, (node) => node.type === 'button' && /一键深度扫描这 2 个插件/.test(collectText(node)))[0]
  assert.ok(batch)
  batch.props.onClick()
  await tick(20)
  const text = collectText(inst.tree)
  assert.match(text, /这次操作没有完成/)
  assert.doesNotMatch(text, /升级结果待确认/)
  assert.doesNotMatch(text, /升级没有完成/)
})

test('client.js: 任务单 25 M2 · overlap savings use the single backend total once and respect a real zero', async (t) => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  const specs = T.overviewTodoSpecs({ overlapCount: 1, overlapPluginCount: 2, overlapTokens: 40, overlapSkillTokens: 40 })
  assert.match(specs[0].detail, /可省 ~40 tokens\/轮/)
  assert.doesNotMatch(specs[0].detail, /~80/, 'skill tokens are already inside overlapReducibleTokens and must not be added twice')

  const report = createOverlapReport(new Date().toISOString())
  report.summary.overlapReducibleTokens = 0
  report.summary.overlapReducibleSkillTokens = 0
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report),
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  const queue = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-panel ps-actionqueue')
  assert.ok(queue)
  assert.match(collectText(queue), /涉及 7 个插件，可省 ~0 tokens\/轮/, 'a backend-computed zero must not be replaced by a per-member sum')
})

test('client.js: 任务单 25 M17 · zero protected plugins still expose the batch protect entry and its empty state', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report),
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')
  assert.match(collectText(inst.tree), /已保护 0 个插件/)
  const batch = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '批量选择保护')[0]
  assert.ok(batch, '批量选择保护 must be reachable with zero protected plugins')
  batch.props.onClick()
  assert.match(collectText(inst.tree), /还没有任何插件加入保护名单/)
  assert.match(collectText(inst.tree), /保存保护名单（已选 0 个）/)
})

test('client.js: 任务单 25 M19 · UpgradeBanner subtracts dismissed quick-check issues instead of falling back to items.length', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins = report.plugins.filter((plugin) => plugin.entryId === 't21-unloaded')
  report.summary.totalPlugins = 1
  report.summary.compatIssueCount = 1
  report.summary.compatCounts = { bundleSkipped: 1, rowDenied: 0, loadFailed: 0, rcRisk: 0, exempted: 0, highFriction: 0 }
  report.summary.overlapGroupCount = 0
  const quickItems = [{ entryId: 't21-unloaded', name: 'dsh-ops', version: '0.5.7', compatStatus: 'bundle-skipped', layer: 'bundle', reason: 'engines.dsh 不满足' }]
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)], [RUNTIME_VERSION_KEY, '0.2.2-rc.5']]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error', items: quickItems }))
      return jsonResponse(report)
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  let banner = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-upgrade')
  assert.ok(banner)
  assert.match(collectText(banner), /发现 1 个插件/)
  openView(inst, 'compat')
  const dismissButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '先忽略')[0]
  assert.ok(dismissButton)
  dismissButton.props.onClick()
  await tick(5)
  banner = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-upgrade')
  assert.ok(banner)
  const bannerText = collectText(banner)
  assert.doesNotMatch(bannerText, /发现 1 个/, 'a dismissed issue must not be counted again')
  assert.match(bannerText, /没有发现失效或风险插件/)
  assert.equal(findAll(banner, (node) => node.props && node.props.className === 'ps-upgradelist').length, 0)
})

test('client.js: 任务单 25 M20 · compat view sleep goes through the same dependents/panel confirmation', async (t) => {
  const report = createIssueReport(new Date().toISOString())
  const rc = report.plugins.filter((plugin) => plugin.entryId === 'demo-rc')[0]
  assert.ok(rc)
  rc.dependents = [{ entryId: 'dep-x', name: 'dsh-dep-x' }]
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url, init) => {
      calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (url === 'api/plugin-slim/toggle') return jsonResponse({ ok: true, changed: true, report })
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const rcItem = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-compatitem' && collectText(node).indexOf('dsh-rc-risk') !== -1)[0]
  assert.ok(rcItem)
  const sleepBtn = findAll(rcItem, (node) => node.type === 'button' && collectText(node) === '休眠此插件')[0]
  assert.ok(sleepBtn)
  sleepBtn.props.onClick()
  await tick(5)
  assert.equal(calls.filter((call) => call.url === 'api/plugin-slim/toggle').length, 0, 'the compat sleep must not write before confirmation')
  const confirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠')[0]
  assert.ok(confirm, 'compat view must show the sleep confirmation')
  assert.match(collectText(inst.tree), /dsh-dep-x/, 'the confirmation must name the affected dependents')
  confirm.props.onClick()
  await tick(20)
  const toggle = calls.filter((call) => call.url === 'api/plugin-slim/toggle')
  assert.equal(toggle.length, 1)
  assert.equal(toggle[0].body.entryId, 'demo-rc')
})

test('client.js: 任务单 25 M21 · a write-triggered quick check during an in-flight quick check is queued and the stale response is discarded', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  const protectedReport = JSON.parse(JSON.stringify(report))
  protectedReport.plugins[0].userProtected = true
  protectedReport.plugins[0].status = 'user-protected'
  let quickCall = 0
  let resolveFirstQuick = null
  const firstQuickGate = new Promise((resolve) => { resolveFirstQuick = resolve })
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) {
        quickCall += 1
        if (quickCall === 1) {
          await firstQuickGate
          return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error', items: [{ entryId: 'demo-idle', name: 'dsh-demo-idle', version: '1.0.0', compatStatus: 'load-failed' }] }))
        }
        return jsonResponse(createQuickCheck({ issueCount: 0, severity: 'ok', items: [] }))
      }
      if (url === USER_PROTECT_URL) return jsonResponse({ ok: true, changed: true, report: protectedReport })
      return jsonResponse(report)
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  await tick(10)
  assert.equal(quickCall, 1, 'the auto quick check must be in flight')
  openView(inst, 'all')
  const protectButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '保护')[0]
  assert.ok(protectButton)
  protectButton.props.onClick()
  await tick(20)
  assert.equal(quickCall, 1, 'the triggered quick check must wait for the in-flight one')
  resolveFirstQuick()
  await tick(30)
  assert.equal(quickCall, 2, 'the queued quick check must run again after the stale response lands')
  const sw = findOne(inst.tree, (node) => node.props && String(node.props.className || '').split(' ').indexOf('ps-switch') !== -1)
  assert.ok(sw)
  assert.doesNotMatch(String(sw.props.title || ''), /当前发现 1 个插件异常/, 'the stale issue count must not stick')
  assert.match(String(sw.props.title || ''), /当前快检未发现异常/, 'the queued response must win')
})

test('client.js: 任务单 25 · new backend error codes get dedicated titles and recovery actions', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  async function runToggleError(code, message, status) {
    const loaded = loadClient({
      storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
      quickCheckInstant: true,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (url === 'api/plugin-slim/toggle') return errorResponse(code, message, status)
        return jsonResponse(report)
      },
    })
    const inst = loaded.harness.mount(loaded.PageComponent)
    t.after(() => inst.unmount())
    openView(inst, 'all')
    const button = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
    assert.ok(button)
    button.props.onClick()
    await tick(20)
    const banner = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') !== -1)
    assert.ok(banner, code + ' must show the error banner')
    return { inst, banner, text: collectText(banner) }
  }

  const degraded = await runToggleError('ENTRIES_DEGRADED', '未能读取当前插件列表，本次未修改任何配置', 503)
  assert.match(degraded.text, /未能读取插件列表，本次未写入/)
  assert.match(degraded.text, /重新体检/)
  assert.doesNotMatch(degraded.text, /操作结果待确认/, 'ENTRIES_DEGRADED says nothing was written and must not be called uncertain')

  const unavailable = await runToggleError('USER_PROTECT_UNAVAILABLE', '读取用户保护名单失败，无法确认插件是否受保护，本次未修改任何配置。可在「保护名单」里重新保存一次以覆盖损坏的名单文件', 503)
  assert.match(unavailable.text, /保护名单不可用，本次未写入/)
  assert.doesNotMatch(unavailable.text, /操作结果待确认/)
  const recover = findAll(unavailable.banner, (node) => node.type === 'button' && collectText(node) === '去重新保存保护名单')[0]
  assert.ok(recover, 'USER_PROTECT_UNAVAILABLE must offer the re-save recovery entry')
  recover.props.onClick()
  assert.match(collectText(unavailable.inst.tree), /保存保护名单（已选 0 个）/, 'the recovery entry must open the batch protect panel')

  const blocked = await runToggleError('PATCH_BLOCKED', '该操作快照属于其他 profile，与当前配置无关，已拒绝执行，本次未修改任何配置。', 409)
  assert.match(blocked.text, /操作被安全护栏拦下/)
  assert.match(blocked.text, /该操作快照属于其他 profile/)
 assert.doesNotMatch(blocked.text, /操作结果待确认/)
 assert.ok(findAll(blocked.banner, (node) => node.type === 'button' && collectText(node) === '重新体检').length >= 1)

  // Host identity gate: a refused write before the handler must be a definite
  // "nothing was written", never an uncertain outcome.
  const hostUnverified = await runToggleError(
    'HOST_IDENTITY_UNVERIFIED',
    '无法确认宿主身份，已拒绝本次写入；请从 DSH 面板内操作，或升级 DSH 后重试。',
    403,
  )
  assert.match(hostUnverified.text, /无法确认宿主身份，本次未写入/)
  assert.match(hostUnverified.text, /本次未修改任何配置/)
  assert.match(hostUnverified.text, /DSH 面板内操作/)
  assert.doesNotMatch(hostUnverified.text, /操作结果待确认/, 'a refused write must not be reported as uncertain')
})

test('client.js: 任务单 25 H9 · a refresh that supersedes an in-flight self-update check resets the pill instead of sticking on 检测中…', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  let resolveCheck = null
  const checkGate = new Promise((resolve) => { resolveCheck = resolve })
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === RELEASE_URL) { await checkGate; return jsonResponse({ ok: true, resolvedCount: 0, cachedCount: 0, failedCount: 0, warnings: [], selfUpdate: { hasUpdate: false } }) }
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(20)
  const check = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '检查更新')[0]
  assert.ok(check, 'the app bar must expose 检查更新')
  check.props.onClick()
  assert.match(collectText(inst.tree), /检测中…/)
  const refresh = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '重新体检')[0]
  assert.ok(refresh)
  refresh.props.onClick()
  await tick(10)
  resolveCheck()
  await tick(20)
  const text = collectText(inst.tree)
 assert.doesNotMatch(text, /检测中…/, 'a superseded self-update check must not leave the pill stuck')
 assert.match(text, /检查更新/)
})

test('client.js: 任务单 25 H9 · 核对代际 clears pending hot-reload recheck timers so they cannot steal the epoch', async (t) => {
  const report = createSampleReport(new Date().toISOString(), 1)
  let resolveReleases = null
  const releasesGate = new Promise((resolve) => { resolveReleases = resolve })
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: false,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/toggle') return jsonResponse({ ok: true, changed: true, effectiveNow: false, entryId: 'demo-idle', applied: { entryId: 'demo-idle', name: 'dsh-demo-idle', disabled: true }, snapshotId: 'snap-1', report })
      if (url === RELEASE_URL) { await releasesGate; return jsonResponse({ ok: true, resolvedCount: 1, cachedCount: 0, failedCount: 0, warnings: [], report }) }
      return jsonResponse(report)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await tick(10)
  openView(inst, 'all')
  const sleep = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
  assert.ok(sleep)
  sleep.props.onClick()
  await tick(20)
  assert.ok(calls.indexOf('api/plugin-slim/toggle') !== -1)
  openView(inst, 'overview')
  const releases = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '核对代际')[0]
  assert.ok(releases, 'the era check button must be available')
  releases.props.onClick()
  await tick(2700)
  resolveReleases()
  await tick(20)
  const text = collectText(inst.tree)
  assert.match(text, /已核对 1 个插件/, 'the check-releases response must not be dropped by a hot-reload recheck timer')
 assert.equal(calls.filter((url) => isReportUrl(url)).length, 0, 'the pending hot-reload recheck must have been cleared')
})

test('client.js: 任务单 25 · USER_PROTECT_UNAVAILABLE recovery clears filters that hide the protected section', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins[3].userProtected = true
  report.plugins[3].status = 'user-protected'
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (url === 'api/plugin-slim/toggle') return errorResponse('USER_PROTECT_UNAVAILABLE', '读取用户保护名单失败，无法确认插件是否受保护，本次未修改任何配置。', 503)
      return jsonResponse(report)
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'all')
  const searchInput = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'search')
  assert.ok(searchInput)
  searchInput.props.onChange({ target: { value: 'incomplete' } })
  await tick(250)
  assert.doesNotMatch(collectText(inst.tree), /已保护 1 个插件/, 'the filter must hide the protected section for this scenario')
  const sleep = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
  assert.ok(sleep)
  sleep.props.onClick()
  await tick(20)
  const rescue = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '去重新保存保护名单')[0]
  assert.ok(rescue)
  rescue.props.onClick()
  assert.match(collectText(inst.tree), /已保护 1 个插件/)
  assert.match(collectText(inst.tree), /保存保护名单（已选 1 个）/)
})

test('client.js: 全部插件搜索命中受保护且扫描未完整的插件，自动展开受保护组件并可打开详情（dsh-better-sidebar 场景）', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins.push({
    entryId: 'better-sidebar', name: 'dsh-better-sidebar', version: '0.35.1',
    description: '真正更好用的侧边栏与底部工作台', enabled: true, configuredEnabled: true, pendingRestart: false,
    canToggle: false, protected: true, userProtected: false, expressionManaged: true,
    protectReason: '该插件行由 !!js 表达式控制，禁止改写', status: 'protected',
    alwaysLoadedTools: 1, deferredTools: 0, alwaysLoadedTokens: 358, used30d: 1,
    tools: [{ name: 'sidebar_open', description: 'Open a file in the sidebar', chars: 1277, estimatedTokens: 358, deferred: false, attributionConfidence: 'exact' }],
    pluginOrigin: 'community',
    scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
    scanReason: '已扩大至深度扫描上限（最多 2000 文件 / 16 MB 或 5 秒），仍含超大构建产物，请按需手动决定是否休眠',
    compat: { status: 'ok', layer: 'bundle', installationBundle: false },
  })
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')

  const detailsOf = () => findOne(inst.tree, (node) => node.type === 'details' && node.props && node.props.id === 'ps-protected-details')
  const originGroupOf = () => findOne(inst.tree, (node) => node.props && node.props['aria-label'] === '按来源筛选插件')
  const originButton = (name) => findAll(originGroupOf(), (node) => node.type === 'button' && collectText(node).indexOf(name) !== -1)[0]
  const detailButton = () => findAll(inst.tree, (node) => node.type === 'button' && String(node.props && node.props.className || '').indexOf('ps-protecteddetail') !== -1)[0]

  assert.ok(detailsOf(), '受保护组件折叠区必须可定位')
  assert.notEqual(detailsOf().props.open, true, '无搜索词时受保护组件区保持默认折叠')
  assert.ok(detailButton(), '受保护组件行必须提供可点击的详情入口')

  const searchInput = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  searchInput.props.onChange({ target: { value: 'dsh-better-sidebar' } })
  await tick(240)

  const text = collectText(inst.tree)
  assert.match(text, /可管理插件里没找到和「dsh-better-sidebar」匹配的插件/, '空态必须说明可管理清单 0 命中')
  assert.match(text, /搜索匹配 1 个/, '受保护组件摘要必须显示搜索命中')
  assert.match(text, /扫描未完整/, '受保护且未完整的扫描状态必须可见')
  assert.match(text, /插件清单（0）/, '受保护组件不得挤进可管理插件清单计数')
  assert.equal(detailsOf().props.open, true, '搜索命中后受保护组件区必须自动展开')
  assert.equal(findAll(inst.tree, (node) => node.type === 'article' && String(node.props.className || '') === 'ps-plugin' && collectText(node).indexOf('dsh-better-sidebar') !== -1).length, 0, '受保护组件不得混入可管理插件卡片')
  assert.match(collectText(originButton('社区')), /社区 1/, '搜索命中的受保护组件要计入来源分面')
  assert.match(collectText(originButton('全部来源')), /全部来源 1/, '全部来源分面不得仍显示 0')

  // 选「本地开发」后社区受保护命中必须跟着隐藏，不能出现来源与结果矛盾。
  originButton('本地开发').props.onClick()
  await tick(20)
  assert.notEqual(detailsOf().props.open, true, '来源筛选排除命中后受保护组件区不再自动展开')
  assert.match(collectText(inst.tree), /没找到和「dsh-better-sidebar」匹配的插件/)
  assert.doesNotMatch(collectText(inst.tree), /搜索匹配 1 个/)
  originButton('社区').props.onClick()
  await tick(20)
  assert.equal(detailsOf().props.open, true, '切回「社区」后受保护命中恢复')
  assert.match(collectText(inst.tree), /搜索匹配 1 个/)

  detailButton().props.onClick()
  await tick(20)
  const drawer = findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
  assert.ok(drawer, '受保护组件必须能打开详情抽屉')
  const drawerText = collectText(drawer)
  assert.match(drawerText, /已扩大至深度扫描上限/, '受保护未完整插件详情必须仍显示扫描原因')
  assert.match(drawerText, /受保护组件，轻装不会对它发起深度扫描/, '受保护详情必须说明为何没有深扫按钮')
  assert.equal(findAll(drawer, (node) => node.type === 'button' && /深度扫描|重试扫描/.test(collectText(node))).length, 0, '受保护组件的详情不得出现无响应深扫按钮')
  const sleepButton = findAll(drawer, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
  assert.ok(sleepButton && sleepButton.props.disabled === true, '受保护组件仍不可休眠')
})

test('client.js: 受保护截断插件缺少 scanReason 的旧缓存，详情只读说明也不提示点击不存在的深扫按钮', async (t) => {
  const report = createTask21Report(new Date().toISOString())
  report.plugins.push({
    entryId: 'better-sidebar', name: 'dsh-better-sidebar', version: '0.35.1', description: '侧边栏旧缓存样本',
    enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: false, protected: true,
    userProtected: false, expressionManaged: true, protectReason: '该插件行由 !!js 表达式控制，禁止改写',
    status: 'protected', alwaysLoadedTools: 0, deferredTools: 0, alwaysLoadedTokens: 0, used30d: null, tools: [],
    pluginOrigin: 'community', scanIncomplete: true, scanTruncated: true, scanReadFailed: false, scanMode: 'standard',
    compat: { status: 'ok', layer: 'bundle', installationBundle: false },
  })
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const searchInput = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  searchInput.props.onChange({ target: { value: 'DSH-BETTER-SIDEBAR' } })
  await tick(240)
  assert.match(collectText(inst.tree), /搜索匹配 1 个/, '搜索应大小写不敏感')
  const detailBtn = findAll(inst.tree, (node) => node.type === 'button' && String(node.props && node.props.className || '').indexOf('ps-protecteddetail') !== -1)[0]
  assert.ok(detailBtn)
  detailBtn.props.onClick()
  await tick(20)
  const drawer = findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
  assert.ok(drawer)
  const text = collectText(drawer)
  assert.match(text, /该插件是受保护组件，不能单独重试或深度扫描/, '旧缓存无 scanReason 时走受保护只读兜底')
  assert.doesNotMatch(text, /可点击「深度扫描」/, '不得让用户点击不存在的按钮')
  assert.equal(findAll(drawer, (node) => node.type === 'button' && /深度扫描|重试扫描/.test(collectText(node))).length, 0)
})

test('client.js: 受保护截断插件在 light/standard/plus 详情不回显「点击深度扫描」，档位建议随报告档位变化（A-01/A-03）', async (t) => {
  const cases = [
    { intensity: 'light', files: 200, bytes: 2097152, raw: '常规扫描触及上限（最多 200 文件 / 2 MB），可点击「深度扫描」仅对该插件扩大范围', deep: false, hint: /可把顶部体检强度调至「深度」或更高/, forbid: /调至「进阶」|调至「轻量」|调至「标准」|「深入」或「极限」/ },
    { intensity: 'standard', files: 500, bytes: 6291456, raw: '常规扫描触及上限（最多 500 文件 / 6 MB），可点击「深度扫描」仅对该插件扩大范围', deep: false, hint: /可把顶部体检强度调至「深度」或更高/, forbid: /调至「进阶」|调至「轻量」|调至「标准」|「深入」或「极限」/ },
    { intensity: 'plus', files: 1000, bytes: 10485760, raw: '常规扫描触及上限（最多 1000 文件 / 10 MB），可点击「深度扫描」仅对该插件扩大范围', deep: false, hint: /可把顶部体检强度调至「深度」或更高/, forbid: /调至「进阶」|调至「轻量」|调至「标准」|「深入」或「极限」/ },
    { intensity: 'ultra', files: 3000, bytes: 25165824, raw: '已扩大至深入扫描上限（最多 3000 文件 / 24 MB 或 12 秒），仍含超大构建产物，请按需手动决定是否休眠', deep: true, hint: /可把顶部体检强度调至「极限」后重新体检/, forbid: /调至「深入」|「深入」或「极限」/ },
    { intensity: 'max', files: 5000, bytes: 33554432, raw: '已扩大至极限扫描上限（最多 5000 文件 / 32 MB 或 15 秒），仍含超大构建产物，请按需手动决定是否休眠', deep: true, hint: /当前已是最高档位（极限），无法再调高/, forbid: /可把顶部体检强度调至/ },
  ]
  for (const item of cases) {
    const report = createTask21Report(new Date().toISOString())
    report.summary.scanIntensity = item.intensity
    report.summary.scanBudgets = { ...(report.summary.scanBudgets || {}), maxFiles: item.files, maxBytes: item.bytes }
    report.plugins.push({
      entryId: 'better-sidebar', name: 'dsh-better-sidebar', version: '0.35.1', description: '受保护截断样本',
      enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: false, protected: true,
      userProtected: false, expressionManaged: true, protectReason: '该插件行由 !!js 表达式控制，禁止改写',
      status: 'protected', alwaysLoadedTools: 0, deferredTools: 0, alwaysLoadedTokens: 0, used30d: null, tools: [],
      pluginOrigin: 'community', scanIncomplete: true, scanTruncated: true, scanReadFailed: false,
      scanMode: item.deep ? 'deep' : 'standard', scanReason: item.raw,
      compat: { status: 'ok', layer: 'bundle', installationBundle: false },
    })
    const { inst } = mountTask21(t, report)
    openView(inst, 'all')
    const searchInput = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
    searchInput.props.onChange({ target: { value: 'dsh-better-sidebar' } })
    await tick(240)
    const detailBtn = findAll(inst.tree, (node) => node.type === 'button' && String(node.props && node.props.className || '').indexOf('ps-protecteddetail') !== -1)[0]
    assert.ok(detailBtn, item.intensity + ' 必须能打开受保护详情')
    detailBtn.props.onClick()
    await tick(20)
    const drawer = findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
    assert.ok(drawer, item.intensity + ' 详情抽屉必须打开')
    const text = collectText(drawer)
    assert.doesNotMatch(text, /可点击「深度扫描」|仅对该插件扩大范围/, item.intensity + ' 不得回显不存在的深扫指引')
    assert.doesNotMatch(text, /按需手动决定是否休眠/, item.intensity + ' 受保护组件不能提示手动休眠')
    assert.match(text, /该插件是受保护组件/, item.intensity + ' 必须说明受保护只读原因')
    assert.match(text, item.hint, item.intensity + ' 必须按当前档位给出正确建议')
    assert.doesNotMatch(text, item.forbid, item.intensity + ' 不得建议更低/当前档位或旧的写死文案')
    assert.equal(findAll(drawer, (node) => node.type === 'button' && /深度扫描|重试扫描/.test(collectText(node))).length, 0, item.intensity + ' 不得出现不存在的深扫按钮')
  }
})

test('client.js: 切换来源筛选时来源分面计数稳定；仅受保护组件可搜索；双重标记不重复计数（A-02/A-04/A-05）', async (t) => {
  const protectedRow = (entryId, origin, extra = {}) => ({
    entryId, name: entryId, version: '1.0.0', description: '受保护样本', enabled: true, configuredEnabled: true, pendingRestart: false,
    canToggle: false, protected: true, userProtected: false, expressionManaged: true, protectReason: '受保护样本',
    status: 'protected', alwaysLoadedTools: 1, deferredTools: 0, alwaysLoadedTokens: 10, used30d: 0, tools: [],
    pluginOrigin: origin, compat: { status: 'ok', layer: 'bundle', installationBundle: false }, ...extra,
  })
  const originGroupOf = (inst) => findOne(inst.tree, (node) => node.props && node.props['aria-label'] === '按来源筛选插件')
  const originButton = (inst, name) => findAll(originGroupOf(inst), (node) => node.type === 'button' && collectText(node).indexOf(name) !== -1)[0]
  const countText = (inst, name) => collectText(originButton(inst, name))

  // A-02：搜 t21 → 可管理 4（官方 2 / 社区 1 / 本地 1）+ 受保护 2（社区 1 / 官方 1）
  const report = createTask21Report(new Date().toISOString())
  report.plugins.push(protectedRow('t21-protected-community', 'community'), protectedRow('t21-protected-official', 'official'))
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const searchInput = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  searchInput.props.onChange({ target: { value: 't21' } })
  await tick(240)
  const expectStable = () => {
    assert.match(countText(inst, '全部来源'), /全部来源 6/, '全部来源分面应为 6（可管理 4 + 受保护 2）')
    assert.match(countText(inst, '官方'), /官方 3/, '官方分面应为 3')
    assert.match(countText(inst, '社区'), /社区 2/, '社区分面应为 2')
    assert.match(countText(inst, '本地开发'), /本地开发 1/, '本地开发分面应为 1')
  }
  expectStable()
  originButton(inst, '社区').props.onClick()
  await tick(20)
  expectStable()
  originButton(inst, '本地开发').props.onClick()
  await tick(20)
  expectStable()
  originButton(inst, '全部来源').props.onClick()
  await tick(20)
  expectStable()

  // A-04：只有内建受保护组件、没有可管理/用户保护插件时，搜索必须命中受保护组件空态而不是旧空态
  const onlyProtected = createTask21Report(new Date().toISOString())
  onlyProtected.plugins = [protectedRow('only-protected', 'community')]
  const second = mountTask21(t, onlyProtected)
  openView(second.inst, 'all')
  const search2 = findOne(second.inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  search2.props.onChange({ target: { value: 'only-protected' } })
  await tick(240)
  const text2 = collectText(second.inst.tree)
  assert.match(text2, /可管理插件里没找到和「only-protected」匹配的插件/, '只有受保护组件时也必须走搜索命中受保护组件的空态')
  assert.match(text2, /「宿主核心与受保护组件」里有 1 个匹配/, '必须提示受保护组件命中数')
  assert.doesNotMatch(text2, /这里还没有可管理的第三方插件/, '不得被旧空态挡住')

  // A-05：同时 protected + userProtected 的插件只在主清单计 1 次，不重复进受保护搜索集
  const dualReport = createTask21Report(new Date().toISOString())
  dualReport.plugins = [protectedRow('dual-protected', 'community', { userProtected: true, status: 'user-protected' })]
  const third = mountTask21(t, dualReport)
  openView(third.inst, 'all')
  const search3 = findOne(third.inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '搜索插件、简介或工具')
  search3.props.onChange({ target: { value: 'dual-protected' } })
  await tick(240)
  assert.match(collectText(originButton(third.inst, '全部来源')), /全部来源 1/, '双重标记插件只能计 1 次')
  assert.doesNotMatch(collectText(originButton(third.inst, '全部来源')), /全部来源 2/, '不得重复计数')
})
/** 多行组合包场景：主行 claude-design 与同包共享行 claude-artifacts-design。 */
function createBundleGapReport(generatedAt, { sleeping = true } = {}) {
  const report = createSampleReport(generatedAt, 2)
  report.summary.totalPlugins = 2
  report.summary.idleHeavyPlugins = sleeping ? 0 : 1
  report.summary.idleHeavyTools = sleeping ? 0 : 2
  report.summary.idleHeavyTokens = sleeping ? 0 : 200
  report.plugins = [
    {
      entryId: 'claude-design', name: 'dsh-claude-design', version: '2.16.0', description: 'Claude 设计稿主插件',
      enabled: !sleeping, configuredEnabled: !sleeping, pendingRestart: false, canToggle: true,
      protected: false, userProtected: false, status: sleeping ? 'sleeping' : 'idle-heavy',
      alwaysLoadedTools: sleeping ? 0 : 2, deferredTools: 0,
      alwaysLoadedTokens: sleeping ? 0 : 200, used30d: 0, tools: [],
      pluginOrigin: 'community',
      bundleName: 'dsh-claude-design', bundleEnabled: true, bundleRowCount: 2, bundleActiveSiblingCount: 1,
      compat: { status: 'ok', layer: 'runtime', installationBundle: false },
      lastKnownFootprint: { alwaysLoadedTools: 2, alwaysLoadedTokens: 200 },
    },
    {
      entryId: 'claude-artifacts-design', name: 'dsh-claude-artifacts', version: '2.16.0', description: 'Claude 设计稿共享组件',
      enabled: true, configuredEnabled: true, pendingRestart: false, canToggle: true,
      protected: false, userProtected: false, status: 'heavy-unknown',
      alwaysLoadedTools: 0, deferredTools: 0, alwaysLoadedTokens: 0, used30d: null, tools: [],
      pluginOrigin: 'community',
      bundleName: 'dsh-claude-design', bundleEnabled: true, bundleRowCount: 2, bundleActiveSiblingCount: 0,
      compat: { status: 'ok', layer: 'runtime', installationBundle: false },
    },
  ]
  report.overlapGroups = []
  return report
}

test('client.js: 已休眠行显示同包另有组件在运行，详情列出所属组合包与同包组件', async (t) => {
  const report = createBundleGapReport(new Date().toISOString())
  const { inst } = mountTask21(t, report)
  openView(inst, 'all')
  const cards = findAll(inst.tree, (node) => node.type === 'article' && String(node.props && node.props.className || '').indexOf('ps-plugin') !== -1)
  const cardTitle = (node) => collectText(findOne(node, (child) => child.type === 'h3' && String(child.props && child.props.className || '').indexOf('ps-plugin-name') !== -1))
  const sleepingCard = cards.find((node) => cardTitle(node) === 'dsh-claude-design')
  const activeCard = cards.find((node) => cardTitle(node) === 'dsh-claude-artifacts')
  assert.ok(sleepingCard, '休眠主行卡片必须存在')
  assert.ok(activeCard, '同包运行中的组件卡片必须存在')
  assert.match(collectText(sleepingCard), /同包另有 1 个组件在运行/, '休眠行必须提示同包仍有组件在运行')
  assert.match(collectText(sleepingCard), /claude-artifacts-design/, '提示必须点名仍在运行的兄弟行')
  assert.doesNotMatch(collectText(activeCard), /同包另有/, '同包运行中的组件卡不重复显示休眠提示')

  const openButton = findAll(sleepingCard, (node) => node.type === 'button' && /查看 dsh-claude-design 的详情/.test(String(node.props && node.props['aria-label'] || '')))[0]
  assert.ok(openButton, '必须能打开休眠主行详情')
  openButton.props.onClick()
  await tick(20)
  const drawer = findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
  assert.ok(drawer, '详情抽屉必须打开')
  const drawerText = collectText(drawer)
  assert.match(drawerText, /所属组合包/, '详情必须展示组合包归属')
  assert.match(drawerText, /dsh-claude-design/, '详情必须展示组合包名')
  assert.match(drawerText, /2 个组件/, '详情必须展示同包组件数量')
  assert.match(drawerText, /claude-artifacts-design/, '详情必须列出同包兄弟行')
  assert.match(drawerText, /运行中/, '详情必须标明同包组件仍在运行')

  const peerButton = findOne(drawer, (node) => node.type === 'button' && collectText(node).indexOf('claude-artifacts-design') !== -1)
  assert.ok(peerButton, '同包组件必须可点击查看其详情')
  peerButton.props.onClick()
  await tick(20)
  const nextDrawer = findOne(inst.tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
  assert.ok(nextDrawer)
  assert.match(collectText(nextDrawer), /dsh-claude-artifacts/, '点击同包组件后详情应切换到该组件')
})

test('client.js: 休眠确认框默认不勾同包兄弟行，勾选后 sleep-idle 一并提交兄弟行', async (t) => {
  const report = createBundleGapReport(new Date().toISOString(), { sleeping: false })
  const calls = []
  const { inst } = mountTask21(t, report, calls)
  openView(inst, 'slim')
  const check = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '选择休眠 dsh-claude-design')
  assert.ok(check, '休眠减负视图必须列出主行')
  check.props.onChange({ target: { checked: true } })
  await tick(20)
  const requestButton = findAll(inst.tree, (node) => node.type === 'button' && /休眠所选（1）/.test(collectText(node)))[0]
  assert.ok(requestButton, '必须出现休眠所选入口')
  requestButton.props.onClick()
  await tick(20)
  const confirmScope = findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-slimconfirm') !== -1)
  assert.ok(confirmScope, '确认框必须展示')
  assert.match(collectText(confirmScope), /同包另有 1 个组件在运行/, '确认框必须提醒同包仍有共享组件在运行')
  assert.match(collectText(confirmScope), /确认休眠 1 个插件/, '未勾选同包选项时确认数量只含主行')
  const include = findOne(confirmScope, (node) => node.type === 'input' && String(node.props && node.props['aria-label'] || '').indexOf('同包') !== -1)
  assert.ok(include, '必须提供一并休眠同包组件的可选勾选')
  assert.notEqual(include.props.checked, true, '同包兄弟行默认不勾选')
  include.props.onChange({ target: { checked: true } })
  await tick(20)
  assert.match(collectText(findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-slimconfirm') !== -1)), /确认休眠 2 个插件/, '勾选后确认数量必须含同包兄弟行（1+1）')
  const confirm = findOne(findOne(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-slimconfirm') !== -1), (node) => node.type === 'button' && collectText(node) === '确认休眠 2 个插件')
  assert.ok(confirm, '必须仍可确认休眠')
  confirm.props.onClick()
  await tick(40)
  const call = calls.filter((item) => item.url === SLEEP_IDLE_URL).pop()
  assert.ok(call, '必须 POST sleep-idle')
  assert.deepEqual(call.body.entryIds.slice().sort(), ['claude-artifacts-design', 'claude-design'], '勾选后必须把同包兄弟行一并提交')
})

test('client.js: 不勾同包选项只提交主行；protected 同包兄弟行不能一并休眠', async (t) => {
  const first = createBundleGapReport(new Date().toISOString(), { sleeping: false })
  const calls = []
  const firstMount = mountTask21(t, first, calls)
  openView(firstMount.inst, 'slim')
  findOne(firstMount.inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '选择休眠 dsh-claude-design').props.onChange({ target: { checked: true } })
  await tick(20)
  findAll(firstMount.inst.tree, (node) => node.type === 'button' && /休眠所选（1）/.test(collectText(node)))[0].props.onClick()
  await tick(20)
  const plainConfirm = findOne(firstMount.inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠 1 个插件')
  assert.ok(plainConfirm, '默认确认按钮只含主行')
  plainConfirm.props.onClick()
  await tick(40)
  const onlyMain = calls.filter((item) => item.url === SLEEP_IDLE_URL).pop()
  assert.ok(onlyMain, '必须 POST sleep-idle')
  assert.deepEqual(onlyMain.body.entryIds, ['claude-design'], '未勾选同包选项时绝不能自动带上兄弟行')

  const second = createBundleGapReport(new Date().toISOString(), { sleeping: false })
  second.plugins[1].protected = true
  second.plugins[1].status = 'protected'
  second.plugins[1].canToggle = false
  const calls2 = []
  const secondMount = mountTask21(t, second, calls2)
  openView(secondMount.inst, 'slim')
  findOne(secondMount.inst.tree, (node) => node.type === 'input' && node.props && node.props['aria-label'] === '选择休眠 dsh-claude-design').props.onChange({ target: { checked: true } })
  await tick(20)
  findAll(secondMount.inst.tree, (node) => node.type === 'button' && /休眠所选（1）/.test(collectText(node)))[0].props.onClick()
  await tick(20)
  const protectedScope = findOne(secondMount.inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-slimconfirm') !== -1)
  assert.ok(protectedScope, '确认框必须展示')
  assert.match(collectText(protectedScope), /同包另有 1 个组件在运行/, '受保护兄弟行仍应如实列为运行中')
  assert.equal(findAll(protectedScope, (node) => node.type === 'input' && String(node.props && node.props['aria-label'] || '').indexOf('同包') !== -1).length, 0,
    'protected 的同包兄弟行不能出现在一并休眠选项里')
  const onlyMainConfirm = findOne(protectedScope, (node) => node.type === 'button' && collectText(node) === '确认休眠 1 个插件')
  assert.ok(onlyMainConfirm)
  onlyMainConfirm.props.onClick()
  await tick(40)
  const protectedCall = calls2.filter((item) => item.url === SLEEP_IDLE_URL).pop()
  assert.ok(protectedCall, '必须 POST sleep-idle')
  assert.deepEqual(protectedCall.body.entryIds, ['claude-design'], '不能把受保护的同包行混进 sleep-idle')
})

// ===== M3-b · 跨插件合体宿主壳（plugin-slim.tabs）单测 =====
const SLOT_SLIM_TABS = 'plugin-slim.tabs'
const FAMILY_SCAN_MODE_KEY = 'plugin-slim:family-scan-mode:v1'
const FAMILY_OWNER_PROP_KEYS = [
  'slimEmbedded',
  'slimHostVersion',
  'slimSwitchTab',
  'slimSetTopActions',
  'slimHostRevision',
  'slimSyncScanToken',
  'slimScanMode',
  'slimRequestHostRefresh',
]
const FRAMEWORK_RESERVED_PROPS = ['renderSlot', 't', 'usePanelInfo', 'ctx', 'children', 'key', 'ref', 'className', 'style']

function hasClassToken(node, token) {
  if (!node || !node.props) return false
  return String(node.props.className || '').split(/\s+/).indexOf(token) !== -1
}

function findByClassToken(tree, token) {
  return findAll(tree, (node) => hasClassToken(node, token))
}

function createSkillEntry(extraOptions = {}) {
  return { options: { id: 'skills', order: 20, label: () => '技能', ...extraOptions } }
}

function createFamilyReport(generatedAt = new Date().toISOString()) {
  const report = createSampleReport(generatedAt, 1)
  report.summary.selfVersion = '0.4.5'
  return report
}

function createSlotBridge() {
  const calls = []
  let latestProps = null
  let latestOpts = null
  const ownerProps = {
    renderSlot(slot, childOwnerProps, opts) {
      calls.push({ slot, ownerProps: childOwnerProps, opts })
      if (slot === SLOT_SLIM_TABS) {
        latestProps = childOwnerProps
        latestOpts = opts
      }
      return null
    },
  }
  return {
    ownerProps,
    calls,
    latest: () => latestProps,
    latestOpts: () => latestOpts,
    callsFor: (slot) => calls.filter((item) => item.slot === slot),
  }
}

function mountFamilyPage(t, {
  report,
  storageMap,
  fetchImpl,
  slotsOptions,
  ownerProps,
  ctxExtras,
  quickCheckInstant = true,
} = {}) {
  const map = storageMap || new Map()
  if (report && !map.has(STORAGE_KEY)) map.set(STORAGE_KEY, JSON.stringify(report))
  const loaded = loadClient({
    storageMap: map,
    quickCheckInstant,
    fetchImpl: fetchImpl || (async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(report))),
    slotsOptions: slotsOptions || { entriesOfSlot: (slot) => (slot === SLOT_SLIM_TABS ? [createSkillEntry()] : []) },
    ctxExtras,
  })
  const inst = loaded.harness.mount(loaded.PageComponent, ownerProps || {})
  t.after(() => inst.unmount())
  return { ...loaded, inst, storageMap: map }
}

function familyTabButton(tree, key) {
  return findOne(tree, (node) => node.type === 'button' && node.props && node.props.role === 'tab' && node.props['data-key'] === key)
}

function splitMainButton(tree) {
  return findOne(tree, (node) => node.type === 'button' && hasClassToken(node, 'ps-fam-split-main'))
}

function splitCaretButton(tree) {
  return findOne(tree, (node) => node.type === 'button' && hasClassToken(node, 'ps-fam-split-caret'))
}

function pluginDetailDrawer(tree) {
  return findOne(tree, (node) => node.props && node.props.role === 'dialog' && String(node.props.className || '').indexOf('ps-drawerhost') === 0)
}

function searchInputOf(tree) {
  return findOne(tree, (node) => node.type === 'input' && node.props && node.props.type === 'search' && node.props['aria-label'] === '搜索插件、简介或工具')
}

test('client.js: M3-b 纯函数契约 · 槽位/扫描模式/Detent 曲线/owner 匹配/外部 Tab 排序/ownerProps 前缀', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports

  assert.equal(T.SLOT_SLIM_TABS, 'plugin-slim.tabs', '合体槽位名必须是 plugin-slim.tabs')
  assert.equal(T.FAMILY_SCAN_MODE_KEY, 'plugin-slim:family-scan-mode:v1', '扫描模式持久化键必须保持跨版本契约')

  assert.equal(T.normalizeFamilyScanMode('both'), 'both')
  for (const bad of ['current', '', null, undefined, 'bogus', 'BOTH', 0, 1, {}, []]) {
    assert.equal(T.normalizeFamilyScanMode(bad), 'current', '仅 both 合法，其余一律回退 current：' + String(bad))
  }

  const timing = T.buildDetentLinearTiming(40)
  assert.match(timing, /^linear\([^)]+\)$/, 'Detent 曲线必须是合法的 linear(...) 字符串')
  const stops = timing.slice('linear('.length, -1).split(',')
  assert.equal(stops.length, 41, '40 段 linear() 应含 41 个采样点')
  assert.equal(stops[0], '0.0000', '首项必须从 0.0000 起步')
  assert.equal(stops[stops.length - 1], '1.0000', '末项必须落到 1.0000')
  assert.equal(stops[4], '0.1600 10.0%', '10% 采样点必须命中 Detent 顿挫拐点')
  for (const stop of stops) assert.match(stop, /^\d+\.\d{4}( \d+\.\d+%)?$/)

  const exactPlugin = { entryId: 'Target-ID', packageName: '@scope/Target-Pkg', name: 'dsh-Target' }
  assert.equal(T.matchPluginByOwner([exactPlugin], 'target-id'), exactPlugin, 'entryId 精确匹配忽略大小写')
  assert.equal(T.matchPluginByOwner([exactPlugin], '@SCOPE/target-pkg'), exactPlugin, 'packageName 精确匹配忽略大小写')
  assert.equal(T.matchPluginByOwner([exactPlugin], 'DSH-TARGET'), exactPlugin, 'name 精确匹配忽略大小写')

  const scopedPlugin = { entryId: 'scoped-id', packageName: '@scope/foo', name: 'dsh-scoped-display' }
  assert.equal(T.matchPluginByOwner([scopedPlugin], 'foo'), scopedPlugin, 'scope 后缀 /foo 必须命中')
  assert.equal(T.matchPluginByOwner([scopedPlugin], 'FOO'), scopedPlugin, 'scope 后缀匹配必须忽略大小写')

  const prefixPlugin = { entryId: 'prefix-id', packageName: 'foo-bar', name: 'dsh-prefix-display' }
  assert.equal(T.matchPluginByOwner([prefixPlugin], 'foo'), prefixPlugin, '前缀段 foo- 必须命中')

  const unrelated = { entryId: 'foobar-id', packageName: 'foobar', name: 'dsh-unrelated' }
  assert.equal(T.matchPluginByOwner([unrelated], 'bar'), null, '短串 bar 不得反向误命中 foobar')
  assert.equal(T.matchPluginByOwner([unrelated], 'foo'), null, 'foo 不得命中没有连字符前缀段的 foobar')
  assert.equal(T.matchPluginByOwner([unrelated], 'oba'), null)
  for (const badOwner of ['', '   ', null, undefined, 0, 123, {}, [], true]) {
    assert.equal(T.matchPluginByOwner([exactPlugin], badOwner), null, '空串/非字符串 ownerPlugin 必须返回 null')
  }
  assert.equal(T.matchPluginByOwner(null, 'foo'), null)
  assert.equal(T.matchPluginByOwner(undefined, 'foo'), null)

  const legacyEntry = { id: 'legacy', order: 5 }
  const zetaRaw = { options: { id: 'zeta', order: 20, label: () => 'Z' } }
  const alphaRaw = { options: { id: 'alpha', order: 20, label: () => 'A' } }
  const zeroRaw = { options: { id: 'zero', order: 0 } }
  const noOrderRaw = { options: { id: 'no-order' } }
  const badOrderRaw = { options: { id: 'bad-order', order: Number.NaN } }
  const pluginsRaw = { options: { id: 'plugins', order: -100 } }
  const sorted = T.sortExternalTabs([
    null, undefined, 'text', 42, pluginsRaw, zetaRaw, alphaRaw, legacyEntry, noOrderRaw, zeroRaw, badOrderRaw,
  ])
  assert.deepEqual(Array.from(sorted, (item) => item.id), ['zero', 'legacy', 'alpha', 'zeta', 'bad-order', 'no-order'], '按 order 升序，同 order 按 id 字典序')
  assert.equal(sorted[0].raw, zeroRaw, '排序结果必须携带原始条目引用')
  assert.equal(sorted[1].raw, legacyEntry)
  assert.equal(sorted[2].order, 20)
  assert.equal(sorted.find((item) => item.id === 'bad-order').order, 1000, '非法 order 回退默认 1000')
  assert.equal(sorted.find((item) => item.id === 'no-order').order, 1000)
  assert.equal(sorted.some((item) => item.id === 'plugins'), false, '宿主插件页 id=plugins 必须被过滤')

  const switchTab = () => {}
  const setTopActions = () => {}
  const requestHostRefresh = () => {}
  const built = T.buildFamilyTabOwnerProps({
    slimEmbedded: true,
    slimHostVersion: '0.4.5',
    slimSwitchTab: switchTab,
    slimSetTopActions: setTopActions,
    slimHostRevision: 3,
    slimSyncScanToken: 9,
    slimScanMode: 'both',
    slimRequestHostRefresh: requestHostRefresh,
    renderSlot: () => {},
    t: () => {},
    usePanelInfo: () => {},
    ctx: {},
    children: [],
    key: 'k',
    ref: {},
    className: 'x',
    style: {},
  })
  assert.deepEqual(Object.keys(built).sort(), FAMILY_OWNER_PROP_KEYS.slice().sort(), '输出必须严格只包含 8 个 slim* 键')
  assert.equal(built.slimEmbedded, true)
  assert.equal(built.slimHostVersion, '0.4.5')
  assert.equal(built.slimSwitchTab, switchTab)
  assert.equal(built.slimSetTopActions, setTopActions)
  assert.equal(built.slimHostRevision, 3)
  assert.equal(built.slimSyncScanToken, 9)
  assert.equal(built.slimScanMode, 'both')
  assert.equal(built.slimRequestHostRefresh, requestHostRefresh)
  for (const key of Object.keys(built)) assert.ok(key.indexOf('slim') === 0, '所有 ownerProp 必须 slim 前缀：' + key)
  assert.deepEqual(
    Object.keys(built).filter((key) => FRAMEWORK_RESERVED_PROPS.indexOf(key) !== -1),
    [],
    'ownerProps 与框架保留键必须零重叠',
  )
  const defaults = T.buildFamilyTabOwnerProps(null)
  assert.deepEqual({ ...defaults }, {
    slimEmbedded: false,
    slimHostVersion: '',
    slimSwitchTab: null,
    slimSetTopActions: null,
    slimHostRevision: 0,
    slimSyncScanToken: 0,
    slimScanMode: 'current',
    slimRequestHostRefresh: null,
  })
  assert.equal(T.buildFamilyTabOwnerProps({ slimScanMode: 'bogus' }).slimScanMode, 'current', '非法模式必须归一化为 current')
  assert.equal(T.buildFamilyTabOwnerProps({ slimEmbedded: 1 }).slimEmbedded, false, 'slimEmbedded 仅严格 true 才为 true')
  assert.equal(T.buildFamilyTabOwnerProps({ slimHostRevision: '3', slimSyncScanToken: '9' }).slimHostRevision, 0, '非数字 revision 回退 0')
  assert.equal(T.buildFamilyTabOwnerProps({ slimSyncScanToken: '9' }).slimSyncScanToken, 0, '非数字 token 回退 0')
})

test('client.js: M3-b · apply 声明 plugin-slim.tabs 子槽位，旧宿主拒绝 children 时降级普通 main 注册', (t) => {
  const normal = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    slotsOptions: { entriesOfSlot: () => [] },
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(createFamilyReport())),
  })
  const mainRegs = normal.registrations.filter((item) => item.meta && item.meta.name === 'main')
  assert.equal(mainRegs.length, 1, '正常宿主只注册一次 main')
  assert.deepEqual(
    JSON.parse(JSON.stringify(mainRegs[0].meta)),
    { name: 'main', key: 'plugin-slim', children: { 'plugin-slim.tabs': { kind: 'list', scope: 'root' } } },
    'main 注册描述符必须声明 plugin-slim.tabs 子槽位',
  )
  assert.equal(mainRegs[0].component, normal.PageComponent)

  const legacyHost = loadClient({
    storageMap: new Map(),
    quickCheckInstant: true,
    slotsOptions: { rejectChildren: true, entriesOfSlot: () => [] },
    fetchImpl: async (url) => (url === QUICK_CHECK_URL ? jsonResponse(createQuickCheck()) : jsonResponse(createFamilyReport())),
  })
  const attempts = legacyHost.registrations.filter((item) => item.meta && item.meta.name === 'main')
  assert.equal(attempts.length, 2, '旧宿主拒绝 children 后应自动降级为普通 main 注册')
  assert.ok(attempts[0].meta.children, '首次注册尝试必须携带 children 子槽位声明')
  assert.equal(Object.prototype.hasOwnProperty.call(attempts[1].meta, 'children'), false, '降级描述符不得再携带 children')
  assert.equal(attempts[1].meta.name, 'main')
  assert.equal(attempts[1].meta.key, 'plugin-slim')
  assert.equal(legacyHost.PageComponent, attempts[1].component, '降级注册必须仍绑定 Page 组件')
  const inst = legacyHost.harness.mount(legacyHost.PageComponent)
  t.after(() => inst.unmount())
  assert.ok(findByClassToken(inst.tree, 'ps-root').length >= 1, '降级后仍能正常渲染面板，不阻断启动')
})

test('client.js: M3-b · 单装态（plugin-slim.tabs 无外部条目）零额外合体 DOM，结构回退普通面板', async (t) => {
  const bridge = createSlotBridge()
  const loaded = mountFamilyPage(t, {
    report: createFamilyReport(),
    slotsOptions: { entriesOfSlot: () => [] },
    ownerProps: bridge.ownerProps,
  })
  const { inst } = loaded
  await tick(10)
  assert.equal(bridge.calls.length, 0, '单装态不得调用外部槽位 renderSlot')
  assert.equal(findByClassToken(inst.tree, 'ps-fam').length, 0, '单装态不得渲染 .ps-fam 家族切换器')
  assert.equal(findByClassToken(inst.tree, 'ps-viewnav-gate').length, 0, '单装态不得渲染 .ps-viewnav-gate 包装层')
  assert.equal(findByClassToken(inst.tree, 'ps-fam-splitwrap').length, 0, '单装态不得渲染 .ps-fam-splitwrap 扫描菜单')
  assert.equal(findByClassToken(inst.tree, 'ps-slot-host').length, 0, '单装态不得渲染 .ps-slot-host')
  assert.equal(findByClassToken(inst.tree, 'ps-viewnav').length, 1, '单装态保留普通 ViewNav')
  assert.equal(findByClassToken(inst.tree, 'ps-appbar-actions').length, 1, '单装态保留普通顶栏动作区')
  assert.equal(
    findByClassToken(inst.tree, 'ps-root').some((node) => hasClassToken(node, 'is-combo')),
    false,
    '单装态根节点不得带 is-combo',
  )
})

test('client.js: M3-b · 外部 skills Tab 出现后渲染家族切换/扫描菜单，切换折叠 ViewNav 并传入完整 8 个 slim* ownerProps', async (t) => {
  const bridge = createSlotBridge()
  const loaded = mountFamilyPage(t, { report: createFamilyReport(), ownerProps: bridge.ownerProps })
  const { inst } = loaded
  await tick(10)

  assert.equal(findByClassToken(inst.tree, 'ps-fam').length, 1, '存在外部 Tab 时必须渲染 .ps-fam')
  assert.equal(findByClassToken(inst.tree, 'ps-fam-splitwrap').length, 1, '插件页必须渲染 .ps-fam-splitwrap 扫描菜单')
  const pluginsTab = familyTabButton(inst.tree, 'plugins')
  const skillsTab = familyTabButton(inst.tree, 'skills')
  assert.ok(pluginsTab && skillsTab, '家族切换器必须包含 插件 / 技能 两个 tab')
  assert.match(collectText(pluginsTab), /插件/)
  assert.match(collectText(skillsTab), /技能/)
  assert.equal(pluginsTab.props['aria-selected'], 'true')
  assert.equal(skillsTab.props['aria-selected'], 'false')
  const gateBefore = findByClassToken(inst.tree, 'ps-viewnav-gate')[0]
  assert.ok(gateBefore)
  assert.equal(hasClassToken(gateBefore, 'is-collapsed'), false, '插件页闸板保持展开')

  skillsTab.props.onClick()
  const gateAfter = findByClassToken(inst.tree, 'ps-viewnav-gate')[0]
  assert.ok(gateAfter && hasClassToken(gateAfter, 'is-collapsed'), '切到 skills 后 .ps-viewnav-gate 必须出现 is-collapsed')
  assert.equal(familyTabButton(inst.tree, 'skills').props['aria-selected'], 'true')
  const slotCalls = bridge.callsFor(SLOT_SLIM_TABS)
  assert.ok(slotCalls.length >= 1, '切到 skills 必须调用 renderSlot')
  const lastCall = slotCalls[slotCalls.length - 1]
  assert.equal(lastCall.opts && lastCall.opts.only, 'skills', 'renderSlot 必须传 { only: skills }')
  const childProps = bridge.latest()
  assert.ok(childProps, '必须捕获子插件 ownerProps')
  assert.deepEqual(Object.keys(childProps).sort(), FAMILY_OWNER_PROP_KEYS.slice().sort(), '透传 ownerProps 必须恰好 8 个 slim* 键')
  assert.equal(childProps.slimEmbedded, true)
  assert.equal(childProps.slimHostVersion, '0.4.5')
  assert.equal(typeof childProps.slimSwitchTab, 'function')
  assert.equal(typeof childProps.slimSetTopActions, 'function')
  assert.equal(childProps.slimHostRevision, 0)
  assert.equal(childProps.slimSyncScanToken, 0)
  assert.equal(childProps.slimScanMode, 'current')
  assert.equal(typeof childProps.slimRequestHostRefresh, 'function')
  for (const key of Object.keys(childProps)) assert.ok(key.indexOf('slim') === 0)
  assert.deepEqual(
    Object.keys(childProps).filter((key) => FRAMEWORK_RESERVED_PROPS.indexOf(key) !== -1),
    [],
    '透传 ownerProps 不得与框架保留键重叠',
  )

  familyTabButton(inst.tree, 'plugins').props.onClick()
  const gateExpanded = findByClassToken(inst.tree, 'ps-viewnav-gate')[0]
  assert.ok(gateExpanded && hasClassToken(gateExpanded, 'is-collapsed') === false, '点回插件后闸板展开')
  let prevented = false
  familyTabButton(inst.tree, 'plugins').props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true } })
  assert.equal(prevented, true, 'ArrowRight 必须 preventDefault')
  assert.equal(familyTabButton(inst.tree, 'skills').props['aria-selected'], 'true', '键盘 ArrowRight 必须切到 skills')
  assert.ok(hasClassToken(findByClassToken(inst.tree, 'ps-viewnav-gate')[0], 'is-collapsed'), '键盘切换后闸板同样折叠')
  assert.equal(bridge.latestOpts().only, 'skills')
})

test('client.js: M3-b · 旧子插件顶栏留白；v1.1 slimSetTopActions 上报 summary/undo 并过滤重复 refresh', async (t) => {
  const bridge = createSlotBridge()
  const loaded = mountFamilyPage(t, { report: createFamilyReport(), ownerProps: bridge.ownerProps })
  const { inst } = loaded
  await tick(10)
  familyTabButton(inst.tree, 'skills').props.onClick()

  assert.equal(findByClassToken(inst.tree, 'ps-appbar-actions').length, 0, '旧版子插件未上报动作时顶栏右侧必须完全留白')
  assert.equal(findByClassToken(inst.tree, 'ps-fam-summary').length, 0)

  let undoClicks = 0
  let childRefreshClicks = 0
  let duplicateRefreshClicks = 0
  bridge.latest().slimSetTopActions({
    summary: '3 个技能待整理',
    summaryTitle: '技能摘要：3 项建议',
    refresh: () => { childRefreshClicks += 1 },
    actions: [
      { key: 'undo', icon: 'undo', label: '撤销技能改动', title: '撤销上次技能改动', onClick: () => { undoClicks += 1 } },
      { key: 'refresh', icon: 'refresh', label: '刷新技能', title: '子插件刷新', onClick: () => { duplicateRefreshClicks += 1 } },
    ],
  })

  assert.equal(findByClassToken(inst.tree, 'ps-appbar-actions').length, 1, 'v1.1 上报后必须渲染顶栏动作区')
  const summary = findByClassToken(inst.tree, 'ps-fam-summary')[0]
  assert.ok(summary, '顶栏必须渲染 summary')
  assert.equal(collectText(summary), '3 个技能待整理')
  assert.equal(summary.props.title, '技能摘要：3 项建议')
  const undoButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('撤销技能改动') !== -1)[0]
  assert.ok(undoButton, '必须渲染子插件的 undo 动作')
  assert.equal(undoButton.props.title, '撤销上次技能改动')
  undoButton.props.onClick()
  assert.equal(undoClicks, 1, '点击 undo 必须调用子插件回调')
  assert.equal(findAll(inst.tree, (node) => collectText(node).indexOf('刷新技能') !== -1).length, 0, 'actions 里重复的 refresh 按钮必须被过滤')
  const actionContainer = findByClassToken(inst.tree, 'ps-fam-embedded').find((node) => hasClassToken(node, 'ps-fam-splitwrap') === false)
  assert.ok(actionContainer, '必须存在独立的子插件动作容器')
  assert.equal(findAll(actionContainer, (node) => node.type === 'button').length, 1, '过滤重复 refresh 后仅剩 undo 一个按钮')
  assert.equal(duplicateRefreshClicks, 0)
  assert.equal(childRefreshClicks, 0)
})

test('client.js: M3-b · 技能页 current 模式点击宿主「重新体检」只调用子插件 refresh，绝不请求宿主 report', async (t) => {
  const bridge = createSlotBridge()
  const calls = []
  const report = createFamilyReport()
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (isReportUrl(url)) return jsonResponse(report)
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, ownerProps: bridge.ownerProps })
  const { inst } = loaded
  await tick(10)
  familyTabButton(inst.tree, 'skills').props.onClick()
  let childRefreshCalls = 0
  bridge.latest().slimSetTopActions({
    summary: '1 个技能',
    refresh: () => { childRefreshCalls += 1 },
    actions: [{ key: 'refresh', icon: 'refresh', label: '子插件刷新', onClick: () => { assert.fail('重复 refresh 不应被渲染或点击') } }],
  })
  const reportCallsBefore = calls.filter((item) => isReportUrl(item.url)).length
  const main = splitMainButton(inst.tree)
  assert.ok(main)
  assert.match(collectText(main), /重新体检/)
  main.props.onClick()
  await tick(20)
  assert.equal(childRefreshCalls, 1, '技能页 current 模式必须调用子插件 refresh()')
  assert.equal(calls.filter((item) => isReportUrl(item.url)).length, reportCallsBefore, '技能页 current 模式不得发起宿主 report 请求')
})

test('client.js: M3-b · 双模式扫描切换联合体检写入 localStorage，并在重挂载时恢复（脏值降级 current）', async (t) => {
  const report = createFamilyReport()
  const bridge = createSlotBridge()
  const loaded = mountFamilyPage(t, { report, ownerProps: bridge.ownerProps })
  const { inst, storageMap } = loaded
  await tick(10)
  assert.match(collectText(splitMainButton(inst.tree)), /重新体检/)

  splitCaretButton(inst.tree).props.onClick()
  const menu = findByClassToken(inst.tree, 'ps-fam-menu')[0]
  assert.ok(menu, '点击 Split Button 下拉箭头必须展开扫描菜单')
  const jointOption = findAll(menu, (node) => node.type === 'button' && collectText(node).indexOf('联合体检（插件 + 技能）') !== -1)[0]
  assert.ok(jointOption, '菜单必须提供「联合体检（插件 + 技能）」')
  jointOption.props.onClick()
  assert.equal(storageMap.get(FAMILY_SCAN_MODE_KEY), 'both', '切换联合体检必须写入 localStorage')
  assert.match(collectText(splitMainButton(inst.tree)), /联合体检/, '按钮文案应切换为联合体检')
  assert.equal(findByClassToken(inst.tree, 'ps-fam-menu').length, 0, '选择模式后菜单必须关闭')
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(bridge.latest().slimScanMode, 'both', '技能页子插件应收到 slimScanMode=both')

  const bridge2 = createSlotBridge()
  const remounted = mountFamilyPage(t, { report, storageMap, ownerProps: bridge2.ownerProps })
  await tick(10)
  assert.match(collectText(splitMainButton(remounted.inst.tree)), /联合体检/, '重挂载应从 localStorage 恢复 both 模式')
  familyTabButton(remounted.inst.tree, 'skills').props.onClick()
  assert.equal(bridge2.latest().slimScanMode, 'both')

  const dirtyMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [FAMILY_SCAN_MODE_KEY, 'bogus']])
  const bridge3 = createSlotBridge()
  const dirty = mountFamilyPage(t, { report, storageMap: dirtyMap, ownerProps: bridge3.ownerProps })
  await tick(10)
  assert.match(collectText(splitMainButton(dirty.inst.tree)), /重新体检/, '非法模式值必须降级回 current')
  familyTabButton(dirty.inst.tree, 'skills').props.onClick()
  assert.equal(bridge3.latest().slimScanMode, 'current')
})

test('client.js: M3-b · 技能页联合体检同时刷新宿主 report、递增 slimSyncScanToken 并调用子插件 refresh；子插件 slimRequestHostRefresh 触发宿主刷新', async (t) => {
  async function mountForBoth(storageMode) {
    const calls = []
    const report = createFamilyReport()
    const bridge = createSlotBridge()
    const fetchImpl = async (url) => {
      calls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (isReportUrl(url)) return jsonResponse(report)
      return jsonResponse({ ok: true })
    }
    const storageMap = new Map()
    if (storageMode) storageMap.set(FAMILY_SCAN_MODE_KEY, storageMode)
    const loaded = mountFamilyPage(t, { report, storageMap, fetchImpl, ownerProps: bridge.ownerProps })
    const { inst } = loaded
    await tick(10)
    familyTabButton(inst.tree, 'skills').props.onClick()
    let childRefreshCalls = 0
    bridge.latest().slimSetTopActions({
      summary: '技能摘要',
      refresh: () => { childRefreshCalls += 1 },
      actions: [],
    })
    return { calls, bridge, inst, childRefreshCalls: () => childRefreshCalls }
  }

  const mainPath = await mountForBoth('both')
  assert.equal(mainPath.bridge.latest().slimScanMode, 'both')
  const reportBefore = mainPath.calls.filter(isReportUrl).length
  assert.match(collectText(splitMainButton(mainPath.inst.tree)), /联合体检/)
  splitMainButton(mainPath.inst.tree).props.onClick()
  await tick(20)
  assert.equal(mainPath.calls.filter(isReportUrl).length, reportBefore + 1, '联合体检必须触发宿主 report')
  assert.equal(mainPath.childRefreshCalls(), 1, '联合体检必须调用子插件 refresh()')
  assert.equal(mainPath.bridge.latest().slimSyncScanToken, 1, '联合体检必须递增传给子插件的 slimSyncScanToken')

  const menuPath = await mountForBoth('')
  const reportBefore2 = menuPath.calls.filter(isReportUrl).length
  splitCaretButton(menuPath.inst.tree).props.onClick()
  const immediate = findAll(menuPath.inst.tree, (node) => node.type === 'button' && collectText(node) === '立即一并体检插件与技能')[0]
  assert.ok(immediate, '菜单必须提供「立即一并体检插件与技能」')
  immediate.props.onClick()
  await tick(20)
  assert.equal(menuPath.calls.filter(isReportUrl).length, reportBefore2 + 1, '立即一并体检必须同时触发宿主 report')
  assert.equal(menuPath.childRefreshCalls(), 1, '立即一并体检必须调用子插件 refresh()')
  assert.equal(menuPath.bridge.latest().slimSyncScanToken, 1)
  assert.match(collectText(splitMainButton(menuPath.inst.tree)), /重新体检/, '立即一并体检不得改写持久化的 current 模式')

  const requestCalls = []
  const requestReport = createFamilyReport()
  const requestBridge = createSlotBridge()
  const requestLoaded = mountFamilyPage(t, {
    report: requestReport,
    ownerProps: requestBridge.ownerProps,
    fetchImpl: async (url) => {
      requestCalls.push(url)
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (isReportUrl(url)) return jsonResponse(requestReport)
      return jsonResponse({ ok: true })
    },
  })
  await tick(10)
  familyTabButton(requestLoaded.inst.tree, 'skills').props.onClick()
  assert.equal(typeof requestBridge.latest().slimRequestHostRefresh, 'function')
  const beforeRequestRefresh = requestCalls.filter(isReportUrl).length
  requestBridge.latest().slimRequestHostRefresh()
  await tick(20)
  assert.equal(requestCalls.filter(isReportUrl).length, beforeRequestRefresh + 1, '子插件 slimRequestHostRefresh() 必须触发宿主 report 刷新')
})

test('client.js: M3-b · slimHostRevision 仅写操作递增：GET 刷新保持 0，POST toggle 每次严格 +1 并透传技能页', async (t) => {
  const report = createFamilyReport()
  const calls = []
  const bridge = createSlotBridge()
  let toggleCount = 0
  const fetchImpl = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null
    calls.push({ url, method: (init && init.method) || 'GET', body })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (url === 'api/plugin-slim/toggle') {
      toggleCount += 1
      return jsonResponse({
        ok: true,
        changed: true,
        entryId: body && body.entryId,
        disabled: true,
        snapshotId: 'snap-' + toggleCount,
        applied: { entryId: 'demo-idle', name: 'dsh-demo-idle', disabled: true },
        report,
      })
    }
    if (isReportUrl(url)) return jsonResponse(report)
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, ownerProps: bridge.ownerProps })
  const { inst } = loaded
  await tick(10)

  assert.match(collectText(splitMainButton(inst.tree)), /重新体检/)
  splitMainButton(inst.tree).props.onClick()
  await tick(20)
  assert.equal(calls.filter((item) => isReportUrl(item.url)).length, 1, '刷新应发 GET report')
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(bridge.latest().slimHostRevision, 0, '仅 GET 刷新不得递增 slimHostRevision')

  familyTabButton(inst.tree, 'plugins').props.onClick()
  openView(inst, 'all')
  const sleepButton = () => findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠')[0]
  assert.ok(sleepButton(), '插件页必须提供休眠入口')
  sleepButton().props.onClick()
  await tick(40)
  assert.equal(toggleCount, 1, '必须 POST toggle')
  assert.equal(calls.filter((item) => item.url === 'api/plugin-slim/toggle' && item.method === 'POST').length, 1)
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(bridge.latest().slimHostRevision, 1, '写操作成功后 slimHostRevision 必须 +1')

  familyTabButton(inst.tree, 'plugins').props.onClick()
  assert.ok(sleepButton(), '写操作完成后仍可继续操作')
  sleepButton().props.onClick()
  await tick(40)
  assert.equal(toggleCount, 2)
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(bridge.latest().slimHostRevision, 2, '每次写操作成功必须严格 +1')
})

test('client.js: M3-b · sleep-idle 成功返回新报告后 slimHostRevision 严格 +1', async (t) => {
  const report = createFamilyReport()
  const calls = []
  const bridge = createSlotBridge()
  const fetchImpl = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null
    calls.push({ url, method: (init && init.method) || 'GET', body })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (url === SLEEP_IDLE_URL) return jsonResponse({ ok: true, snapshotId: 'snap-sleep', count: body.entryIds.length, changed: true, effectiveNow: false, report })
    if (isReportUrl(url)) return jsonResponse(report)
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, ownerProps: bridge.ownerProps })
  const { inst } = loaded
  await tick(10)
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(bridge.latest().slimHostRevision, 0)
  familyTabButton(inst.tree, 'plugins').props.onClick()
  openView(inst, 'slim')
  const checkbox = findOne(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox' && String(node.props['aria-label'] || '').indexOf('选择休眠 dsh-demo-idle') !== -1)
  assert.ok(checkbox, '休眠减负视图应列出 idle-heavy 插件')
  checkbox.props.onChange({ target: { checked: true } })
  await tick(10)
  const requestConfirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).indexOf('休眠所选（1）') === 0)[0]
  assert.ok(requestConfirm)
  requestConfirm.props.onClick()
  await tick(10)
  const confirm = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠 1 个插件')[0]
  assert.ok(confirm)
  confirm.props.onClick()
  await tick(40)
  const sleepCall = calls.filter((item) => item.url === SLEEP_IDLE_URL && item.method === 'POST').pop()
  assert.ok(sleepCall, '必须 POST sleep-idle')
  assert.deepEqual(sleepCall.body.entryIds, ['demo-idle'])
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(bridge.latest().slimHostRevision, 1, 'sleep-idle 成功返回新报告后 slimHostRevision 必须 +1')
})

test('client.js: M3-b · slimSwitchTab(plugins,{ownerPlugin}) 报告已加载：命中打开详情抽屉并清空旧搜索词；未命中填搜索词', async (t) => {
  const hitBridge = createSlotBridge()
  const hit = mountFamilyPage(t, { report: createFamilyReport(), ownerProps: hitBridge.ownerProps })
  await tick(10)
  openView(hit.inst, 'all')
  const search = searchInputOf(hit.inst.tree)
  assert.ok(search)
  search.props.onChange({ target: { value: 'old-keyword' } })
  await tick(220)
  assert.equal(searchInputOf(hit.inst.tree).props.value, 'old-keyword')
  familyTabButton(hit.inst.tree, 'skills').props.onClick()
  hitBridge.latest().slimSwitchTab('plugins', { ownerPlugin: 'demo-idle' })
  assert.equal(currentViewId(hit.inst.tree), 'all', '命中后必须停在全部插件视图')
  const searchAfter = searchInputOf(hit.inst.tree)
  assert.ok(searchAfter)
  assert.equal(searchAfter.props.value, '', '命中目标后必须清空旧搜索词')
  const drawer = pluginDetailDrawer(hit.inst.tree)
  assert.ok(drawer, '命中目标后必须打开 PluginDetailDrawer')
  assert.equal(drawer.props['aria-label'], 'dsh-demo-idle 插件详情')
  assert.match(collectText(drawer), /dsh-demo-idle/)
  assert.equal(familyTabButton(hit.inst.tree, 'plugins').props['aria-selected'], 'true')

  const missBridge = createSlotBridge()
  const miss = mountFamilyPage(t, { report: createFamilyReport(), ownerProps: missBridge.ownerProps })
  await tick(10)
  openView(miss.inst, 'slim')
  familyTabButton(miss.inst.tree, 'skills').props.onClick()
  missBridge.latest().slimSwitchTab('plugins', { ownerPlugin: 'ghost-plugin' })
  assert.equal(currentViewId(miss.inst.tree), 'all', '未命中时也必须切到全部插件视图')
  assert.equal(pluginDetailDrawer(miss.inst.tree), null, '未命中不应打开详情抽屉')
  const missSearch = searchInputOf(miss.inst.tree)
  assert.ok(missSearch)
  assert.equal(missSearch.props.value, 'ghost-plugin', '未命中时必须把 ownerPlugin 填入搜索框')
})

test('client.js: M3-b · 报告未加载时排队延迟定位：report 返回后命中打开抽屉；中途切回技能页则作废', async (t) => {
  async function mountPending(ownerPlugin) {
    let resolveReport = null
    const reportGate = new Promise((resolve) => { resolveReport = resolve })
    const report = createFamilyReport()
    const bridge = createSlotBridge()
    const loaded = mountFamilyPage(t, {
      ownerProps: bridge.ownerProps,
      fetchImpl: async (url) => {
        if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
        if (isReportUrl(url)) { await reportGate; return jsonResponse(report) }
        return jsonResponse({ ok: true })
      },
    })
    const { inst } = loaded
    await tick(10)
    familyTabButton(inst.tree, 'skills').props.onClick()
    const childProps = bridge.latest()
    childProps.slimSwitchTab('plugins', { ownerPlugin })
    assert.equal(pluginDetailDrawer(inst.tree), null, '报告未加载前不得提前打开抽屉')
    const main = splitMainButton(inst.tree)
    assert.ok(main, '插件页必须仍可触发重新体检')
    main.props.onClick()
    await tick(10)
    return { inst, bridge, childProps, resolveReport }
  }

  const first = await mountPending('demo-idle')
  first.resolveReport()
  await tick(30)
  const drawer = pluginDetailDrawer(first.inst.tree)
  assert.ok(drawer, 'report 返回且仍停留在插件页时必须自动打开目标插件详情')
  assert.equal(drawer.props['aria-label'], 'dsh-demo-idle 插件详情')
  assert.equal(currentViewId(first.inst.tree), 'all')

  const second = await mountPending('demo-idle')
  const secondSkillsTab = familyTabButton(second.inst.tree, 'skills')
  assert.ok(secondSkillsTab, '切回技能页前家族切换器必须可用')
  secondSkillsTab.props.onClick()
  second.resolveReport()
  await tick(30)
  assert.equal(pluginDetailDrawer(second.inst.tree), null, '报告返回前已切回技能页时必须作废延迟定位')
  assert.equal(familyTabButton(second.inst.tree, 'skills').props['aria-selected'], 'true', '应停留在技能页，不得偷偷跳转')
  assert.equal(currentViewId(second.inst.tree), 'overview', '不得偷偷切到全部插件视图')
})

test('client.js: M3-b · 动态卸载外部 Tab 自动回退插件页、清空上报动作并恢复单装 DOM', async (t) => {
  let entries = [createSkillEntry()]
  const slotsOptions = { entriesOfSlot: (slot) => (slot === SLOT_SLIM_TABS ? entries : []) }
  const bridge = createSlotBridge()
  const loaded = mountFamilyPage(t, {
    report: createFamilyReport(),
    slotsOptions,
    ownerProps: bridge.ownerProps,
  })
  const { inst } = loaded
  await tick(10)
  familyTabButton(inst.tree, 'skills').props.onClick()
  bridge.latest().slimSetTopActions({
    summary: '技能摘要：2 项',
    refresh: () => {},
    actions: [{ key: 'undo', icon: 'undo', label: '撤销技能改动', onClick: () => {} }],
  })
  assert.equal(findByClassToken(inst.tree, 'ps-fam-summary').length, 1)
  assert.equal(findByClassToken(inst.tree, 'ps-slot-host').length, 1)
  assert.equal(findByClassToken(inst.tree, 'ps-fam').length, 1)

  entries = []
  loaded.emitSlotChange(SLOT_SLIM_TABS)
  await tick(10)
  assert.equal(findByClassToken(inst.tree, 'ps-fam').length, 0, '外部条目清空后 .ps-fam 必须移除')
  assert.equal(findByClassToken(inst.tree, 'ps-slot-host').length, 0, '外部条目清空后 .ps-slot-host 必须移除')
  assert.equal(findByClassToken(inst.tree, 'ps-viewnav-gate').length, 0, '回退单装后不得保留 .ps-viewnav-gate')
  assert.equal(findByClassToken(inst.tree, 'ps-fam-splitwrap').length, 0, '回退单装后不得保留 .ps-fam-splitwrap')
  assert.equal(findByClassToken(inst.tree, 'ps-fam-summary').length, 0, '已上报动作必须清空')
  assert.equal(findByClassToken(inst.tree, 'ps-appbar-actions').length, 1, '应恢复单装普通顶栏动作区')
  assert.equal(
    findByClassToken(inst.tree, 'ps-root').some((node) => hasClassToken(node, 'is-combo')),
    false,
    '根节点应回到单装非合体态',
  )
  assert.equal(findByClassToken(inst.tree, 'ps-slot-fallback').length, 0, '回退过程不得报错渲染兜底')

  entries = [createSkillEntry()]
  loaded.emitSlotChange(SLOT_SLIM_TABS)
  await tick(10)
  assert.equal(findByClassToken(inst.tree, 'ps-fam').length, 1, '外部 Tab 恢复后应回到合体态')
  familyTabButton(inst.tree, 'skills').props.onClick()
  assert.equal(findByClassToken(inst.tree, 'ps-fam-summary').length, 0, 'embeddedTopActions 必须已清空')
  assert.equal(findByClassToken(inst.tree, 'ps-appbar-actions').length, 0, '旧动作清空后技能页右侧应留白')
})

// ===== M4 · 方案 A「轻装 · 技能」轻量推荐卡单测 =====
const HIDE_SKILL_PROMO_KEY = 'plugin-slim:hide-skill-promo:v1'
const SKILL_SLIM_COMMAND = (profile) => 'dsh plugin --profile ' + profile + ' add dsh-skill-slim'
const SKILL_INSTALL_URL = 'api/plugin-slim/install-skill-slim'

function promoButtonByText(tree, text) {
  return findAll(tree, (node) => node.type === 'button' && collectText(node) === text)
}

function assertNoComboDom(tree, label) {
  for (const token of ['ps-fam', 'ps-viewnav-gate', 'ps-fam-splitwrap', 'ps-slot-host']) {
    assert.equal(findByClassToken(tree, token).length, 0, label + '不得渲染 .' + token)
  }
  assert.equal(
    findByClassToken(tree, 'ps-root').some((node) => hasClassToken(node, 'is-combo')),
    false,
    label + '根节点不得带 is-combo',
  )
}

test('client.js: M4 纯函数与导出 · 推荐卡持久化键与 buildSkillSlimInstallCommand 四层 profile 提取/非法回退', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(T.HIDE_SKILL_PROMO_KEY, 'plugin-slim:hide-skill-promo:v1', '隐藏键必须保持跨版本契约')
  assert.equal(typeof T.buildSkillSlimInstallCommand, 'function', '纯函数 buildSkillSlimInstallCommand 必须导出')
  const build = T.buildSkillSlimInstallCommand

  assert.equal(build({ summary: { profileName: 'work' } }), SKILL_SLIM_COMMAND('work'), '第一层：summary.profileName')
  assert.equal(
    build({ summary: { selfUpdate: { upgradeCommand: 'dsh plugin --profile staging upgrade dsh-plugin-slim' } } }),
    SKILL_SLIM_COMMAND('staging'),
    '第二层：summary.selfUpdate.upgradeCommand 的 --profile',
  )
  assert.equal(
    build({ summary: { patchPath: 'C:\\Users\\tester\\.dsh\\profiles\\win-profile\\cordis.patch.yml' } }),
    SKILL_SLIM_COMMAND('win-profile'),
    '第三层：summary.patchPath 的 profiles/<name>（Windows 反斜杠）',
  )
  assert.equal(
    build({ summary: { patchPath: '/home/tester/.dsh/profiles/linux-profile/cordis.patch.yml' } }),
    SKILL_SLIM_COMMAND('linux-profile'),
    '第三层：summary.patchPath 的 profiles/<name>（POSIX 斜杠）',
  )
  assert.equal(
    build({
      summary: {
        profileName: 'first',
        selfUpdate: { upgradeCommand: 'dsh plugin --profile second upgrade x' },
        patchPath: '/profiles/third/cordis.patch.yml',
      },
    }),
    SKILL_SLIM_COMMAND('first'),
    'profileName 优先级最高',
  )
  assert.equal(
    build({
      summary: {
        selfUpdate: { upgradeCommand: 'dsh plugin --profile second upgrade x' },
        patchPath: '/profiles/third/cordis.patch.yml',
      },
    }),
    SKILL_SLIM_COMMAND('second'),
    'upgradeCommand 优先于 patchPath',
  )
  for (const report of [null, undefined, {}, { summary: null }, { summary: {} }, { summary: { patchPath: '/tmp/cordis.patch.yml' } }]) {
    assert.equal(build(report), SKILL_SLIM_COMMAND('desktop'), '无可用 profile 时必须兜底 desktop')
  }
  for (const bad of ['', '   ', '../bad', '..', '.', '-x', 'bad profile', 'a;rm -rf', 'foo/bar', 'foo\\bar', 'foo..bar', 'work && echo x']) {
    assert.equal(
      build({ summary: { profileName: bad } }),
      SKILL_SLIM_COMMAND('desktop'),
      '非法 profile 名必须退回 desktop：' + JSON.stringify(bad),
    )
  }
  assert.equal(
    build({ summary: { selfUpdate: { upgradeCommand: 'dsh plugin --profile ../bad upgrade x' } } }),
    SKILL_SLIM_COMMAND('desktop'),
    'upgradeCommand 中的非法 profile 也必须退回 desktop',
  )
  assert.equal(
    build({ summary: { patchPath: '/profiles/-x/cordis.patch.yml' } }),
    SKILL_SLIM_COMMAND('desktop'),
    'patchPath 中的非法 profile 也必须退回 desktop',
  )
  assert.equal(
    build({ summary: { profileName: 'work', selfUpdate: { upgradeCommand: 'dsh plugin --profile staging upgrade x' } } }),
    SKILL_SLIM_COMMAND('work'),
  )
})

test('client.js: M4 单装首屏与总览渲染推荐卡 · 文案/命令/按钮齐全且零合体 DOM', async (t) => {
  const first = mountFamilyPage(t, {
    slotsOptions: { entriesOfSlot: () => [] },
    quickCheckInstant: false,
  })
  const firstPromos = findByClassToken(first.inst.tree, 'ps-skillpromo')
  assert.equal(firstPromos.length, 1, '单装首屏必须渲染 .ps-skillpromo')
  assert.ok(findByClassToken(first.inst.tree, 'ps-idle').length >= 1, '首屏 IdleHero 必须存在')
  const firstOrder = findAll(first.inst.tree, () => true)
  assert.ok(
    firstOrder.indexOf(firstPromos[0]) > firstOrder.findIndex((node) => node.props && hasClassToken(node, 'ps-idle')),
    '推荐卡必须位于首屏 IdleHero 下方',
  )
  const firstText = collectText(firstPromos[0])
  assert.match(firstText, /想单独管理本地 \/ 内置 Skill/)
  assert.match(firstText, /轻装 · 技能/)
  const firstCode = findByClassToken(firstPromos[0], 'ps-skillpromo-code')
  assert.equal(firstCode.length, 1, '推荐卡必须包含命令 <code>')
  assert.equal(collectText(firstCode[0]), SKILL_SLIM_COMMAND('desktop'), '无报告时安装命令兜底 desktop')
  assert.equal(promoButtonByText(firstPromos[0], '复制安装命令').length, 1, '首屏必须有「复制安装命令」')
  assert.equal(promoButtonByText(firstPromos[0], '不再提示').length, 1, '首屏必须有「不再提示」')
  assertNoComboDom(first.inst.tree, '单装首屏')

  const report = createFamilyReport()
  report.summary.profileName = 'work'
  const overview = mountFamilyPage(t, { report, slotsOptions: { entriesOfSlot: () => [] } })
  await tick(10)
  assert.equal(currentViewId(overview.inst.tree), 'overview')
  const overviewPromos = findByClassToken(overview.inst.tree, 'ps-skillpromo')
  assert.equal(overviewPromos.length, 1, '单装总览必须渲染 .ps-skillpromo')
  const overviewHero = findOne(overview.inst.tree, (node) => node.props && hasClassToken(node, 'ps-overviewhero'))
  assert.ok(overviewHero, '总览 Hero 卡必须存在')
  const overviewOrder = findAll(overview.inst.tree, () => true)
  assert.ok(
    overviewOrder.indexOf(overviewPromos[0]) > overviewOrder.indexOf(overviewHero),
    '总览推荐卡必须位于双账本 Hero 卡下方',
  )
  assert.match(collectText(overviewPromos[0]), /当前面板负责插件与 Agent 工具常驻开销/)
  assert.equal(
    collectText(findByClassToken(overviewPromos[0], 'ps-skillpromo-code')[0]),
    SKILL_SLIM_COMMAND('work'),
    '总览推荐卡命令必须使用报告中的 profile',
  )
  assert.equal(promoButtonByText(overviewPromos[0], '复制安装命令').length, 1)
  assert.equal(promoButtonByText(overviewPromos[0], '不再提示').length, 1)
  assertNoComboDom(overview.inst.tree, '单装总览')
})

test('client.js: M4 首屏隐藏推荐后可从轻按钮立即恢复且 Hook 数量恒定', async (t) => {
  const loaded = mountFamilyPage(t, {
    slotsOptions: { entriesOfSlot: () => [] },
    quickCheckInstant: false,
  })
  const { inst, storageMap } = loaded
  const hooksBefore = inst.hookCount
  const hideButton = promoButtonByText(inst.tree, '不再提示')[0]
  assert.ok(hideButton, '首屏必须提供「不再提示」')
  hideButton.props.onClick()
  assert.equal(storageMap.get(HIDE_SKILL_PROMO_KEY), '1', '不再提示必须写入持久化键')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo').length, 0, '隐藏后推荐卡必须立即消失')
  const restoreHost = findByClassToken(inst.tree, 'ps-skillpromo-restore')
  assert.equal(restoreHost.length, 1, '首屏隐藏后必须渲染恢复入口')
  const restoreButton = promoButtonByText(restoreHost[0], '显示技能推荐')[0]
  assert.ok(restoreButton, '首屏恢复入口必须是「显示技能推荐」按钮')
  assert.ok(findByClassToken(inst.tree, 'ps-idle').length >= 1, '恢复入口存在时 IdleHero 仍在')
  restoreButton.props.onClick()
  assert.equal(storageMap.has(HIDE_SKILL_PROMO_KEY), false, '恢复后必须清除持久化键')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo').length, 1, '恢复后推荐卡必须立刻重新显示')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-restore').length, 0, '恢复后不得残留恢复入口')
  assert.equal(inst.hookCount, hooksBefore, '隐藏/恢复推荐卡不得改变 Hook 数量')
})

test('client.js: M4 复制安装命令 · 成功写入剪贴板并反馈已复制态', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'
  const loaded = mountFamilyPage(t, { report, slotsOptions: { entriesOfSlot: () => [] } })
  const { inst, clipboardCalls } = loaded
  await tick(10)
  const promo = findByClassToken(inst.tree, 'ps-skillpromo')[0]
  assert.ok(promo)
  const command = SKILL_SLIM_COMMAND('work')
  assert.equal(collectText(findByClassToken(promo, 'ps-skillpromo-code')[0]), command)
  const copyButton = promoButtonByText(promo, '复制安装命令')[0]
  assert.ok(copyButton, '推荐卡必须提供「复制安装命令」')
  copyButton.props.onClick()
  await tick(10)
  assert.deepEqual(clipboardCalls, [command], '点击复制必须调用 navigator.clipboard.writeText(cmd)')
  assert.equal(promoButtonByText(inst.tree, '已复制 ✓').length, 2, '复制成功后顶部横幅与下方卡片按钮必须同步反馈已复制态')
  assert.equal(promoButtonByText(inst.tree, '复制安装命令').length, 0, '复制成功后不再显示初始文案')
})

test('client.js: M4 复制安装命令 · 剪贴板不可用或 writeText 拒绝时降级「请手动选中复制」与提示', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'

  const unavailable = mountFamilyPage(t, { report, slotsOptions: { entriesOfSlot: () => [] } })
  await tick(10)
  unavailable.sandbox.navigator.clipboard = null
  promoButtonByText(unavailable.inst.tree, '复制安装命令')[0].props.onClick()
  assert.equal(
    promoButtonByText(unavailable.inst.tree, '请手动选中复制').length,
    2,
    '剪贴板不可用时上下两处按钮必须同步降级为「请手动选中复制」',
  )
  const unavailableNote = findByClassToken(unavailable.inst.tree, 'ps-skillpromo-note')
  assert.equal(unavailableNote.length, 1, '剪贴板不可用时必须显示提示文案而非静默无响应')
  assert.equal(unavailableNote[0].props.role, 'status')
  assert.match(collectText(unavailableNote[0]), /请手动选中上方命令复制/)

  const rejected = mountFamilyPage(t, { report, slotsOptions: { entriesOfSlot: () => [] } })
  await tick(10)
  rejected.sandbox.navigator.clipboard = { writeText: () => Promise.reject(new Error('clipboard denied')) }
  promoButtonByText(rejected.inst.tree, '复制安装命令')[0].props.onClick()
  await tick(10)
  assert.equal(promoButtonByText(rejected.inst.tree, '请手动选中复制').length, 2, 'writeText 拒绝时上下两处同样降级')
  const rejectedNote = findByClassToken(rejected.inst.tree, 'ps-skillpromo-note')
  assert.equal(rejectedNote.length, 1)
  assert.match(collectText(rejectedNote[0]), /当前环境不支持自动复制/)
})

test('client.js: M4 不再提示持久化与页脚恢复 · 初始隐藏重挂载后恢复会清键并切回总览', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'
  const first = mountFamilyPage(t, { report, slotsOptions: { entriesOfSlot: () => [] } })
  await tick(10)
  assert.equal(findByClassToken(first.inst.tree, 'ps-skillpromo').length, 1)
  const footerLink = findOne(
    first.inst.tree,
    (node) => node.type === 'a' && node.props && String(node.props.href || '').indexOf('dsh-skill-slim') !== -1,
  )
  assert.ok(footerLink, '页脚必须包含 dsh-skill-slim 外链')
  assert.match(footerLink.props.href, /^https:\/\/github\.com\/fanyingnie2163663\/dsh-skill-slim$/)
  assert.equal(footerLink.props.target, '_blank')
  assert.equal(footerLink.props.rel, 'noopener noreferrer')
  assert.match(collectText(footerLink), /轻装 · 技能 dsh-skill-slim/)

  const hooksBefore = first.inst.hookCount
  promoButtonByText(first.inst.tree, '不再提示')[0].props.onClick()
  assert.equal(first.storageMap.get(HIDE_SKILL_PROMO_KEY), '1', '不再提示必须写入 localStorage[HIDE_SKILL_PROMO_KEY]=1')
  assert.equal(findByClassToken(first.inst.tree, 'ps-skillpromo').length, 0, '不再提示后推荐卡必须立刻隐藏')
  assert.equal(findByClassToken(first.inst.tree, 'ps-skillpromo-restore').length, 0, '有报告时恢复入口在页脚而非首屏')
  const footerRestore = promoButtonByText(first.inst.tree, '显示技能推荐')
  assert.equal(footerRestore.length, 1, '隐藏后页脚必须出现「显示技能推荐」轻按钮')
  footerRestore[0].props.onClick()
  assert.equal(first.storageMap.has(HIDE_SKILL_PROMO_KEY), false, '页脚恢复必须清除持久化键')
  assert.equal(findByClassToken(first.inst.tree, 'ps-skillpromo').length, 1, '页脚恢复后推荐卡必须重新显示')
  assert.equal(promoButtonByText(first.inst.tree, '显示技能推荐').length, 0, '恢复后页脚入口必须消失')
  assert.equal(first.inst.hookCount, hooksBefore, '隐藏/恢复推荐卡不得改变 Hook 数量')

  const hiddenMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [HIDE_SKILL_PROMO_KEY, '1']])
  const hidden = mountFamilyPage(t, {
    report,
    storageMap: hiddenMap,
    slotsOptions: { entriesOfSlot: () => [] },
  })
  await tick(10)
  assert.equal(findByClassToken(hidden.inst.tree, 'ps-skillpromo').length, 0, '预置隐藏键重新挂载时推荐卡初始即隐藏')
  const hiddenRestore = promoButtonByText(hidden.inst.tree, '显示技能推荐')
  assert.equal(hiddenRestore.length, 1, '预置隐藏键重新挂载时页脚必须存在恢复入口')
  openView(hidden.inst, 'all')
  assert.equal(currentViewId(hidden.inst.tree), 'all')
  promoButtonByText(hidden.inst.tree, '显示技能推荐')[0].props.onClick()
  assert.equal(hidden.storageMap.has(HIDE_SKILL_PROMO_KEY), false, '恢复必须清除预置的隐藏键')
  assert.equal(currentViewId(hidden.inst.tree), 'overview', '在非总览视图恢复时必须切回 overview')
  assert.equal(findByClassToken(hidden.inst.tree, 'ps-skillpromo').length, 1, '切回总览后推荐卡必须重新显示')
  assert.equal(promoButtonByText(hidden.inst.tree, '显示技能推荐').length, 0)
})

test('client.js: M4 宿主 pluginNavigation.openList 提供时才渲染「打开 DSH 插件页」并触发 openList', async (t) => {
  let openListCalls = 0
  const navigation = { openList: () => { openListCalls += 1 } }
  const report = createFamilyReport()
  report.summary.profileName = 'work'

  const withNav = mountFamilyPage(t, {
    report,
    slotsOptions: { entriesOfSlot: () => [] },
    ctxExtras: { get: (name) => (name === 'pluginNavigation' ? navigation : null) },
  })
  await tick(10)
  const promo = findByClassToken(withNav.inst.tree, 'ps-skillpromo')[0]
  assert.ok(promo)
  const openListButton = promoButtonByText(promo, '打开 DSH 插件页')
  assert.equal(openListButton.length, 1, '宿主提供 openList 时必须渲染「打开 DSH 插件页」')
  openListButton[0].props.onClick()
  assert.equal(openListCalls, 1, '点击「打开 DSH 插件页」必须触发 pluginNavigation.openList()')

  const withoutNav = mountFamilyPage(t, { report, slotsOptions: { entriesOfSlot: () => [] } })
  await tick(10)
  assert.equal(
    promoButtonByText(withoutNav.inst.tree, '打开 DSH 插件页').length,
    0,
    '宿主不提供 pluginNavigation 服务时不得渲染该按钮',
  )
  const partialNav = mountFamilyPage(t, {
    report,
    slotsOptions: { entriesOfSlot: () => [] },
    ctxExtras: { get: () => ({ openList: 'not-a-function' }) },
  })
  await tick(10)
  assert.equal(promoButtonByText(partialNav.inst.tree, '打开 DSH 插件页').length, 0)
})

test('client.js: M4 合体态推荐卡与恢复入口彻底消失（首屏/总览/页脚）', async (t) => {
  const bridge = createSlotBridge()
  const firstCombo = mountFamilyPage(t, {
    ownerProps: bridge.ownerProps,
    quickCheckInstant: false,
  })
  assert.equal(findByClassToken(firstCombo.inst.tree, 'ps-skillpromo').length, 0, '合体首屏不得渲染推荐卡')
  assert.equal(promoButtonByText(firstCombo.inst.tree, '显示技能推荐').length, 0, '合体首屏不得渲染恢复入口')

  const report = createFamilyReport()
  report.summary.profileName = 'work'
  const overviewCombo = mountFamilyPage(t, { report, ownerProps: bridge.ownerProps })
  await tick(10)
  assert.equal(findByClassToken(overviewCombo.inst.tree, 'ps-fam').length, 1, '外部 Tab 存在时必须处于合体态')
  assert.equal(findByClassToken(overviewCombo.inst.tree, 'ps-skillpromo').length, 0, '合体总览不得渲染推荐卡')
  assert.equal(promoButtonByText(overviewCombo.inst.tree, '显示技能推荐').length, 0, '合体总览不得渲染恢复入口')

  const hiddenMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [HIDE_SKILL_PROMO_KEY, '1']])
  const hiddenCombo = mountFamilyPage(t, {
    report,
    storageMap: hiddenMap,
    ownerProps: bridge.ownerProps,
  })
  await tick(10)
  const footer = findByClassToken(hiddenCombo.inst.tree, 'ps-footer')
  assert.ok(footer.length >= 1, '有报告时必须渲染页脚')
  assert.equal(findByClassToken(hiddenCombo.inst.tree, 'ps-skillpromo').length, 0, '合体且预置隐藏时不得渲染推荐卡')
  assert.equal(
    promoButtonByText(footer[0], '显示技能推荐').length,
    0,
    '合体态页脚不得渲染「显示技能推荐」恢复入口',
  )
})

test('client.js: M4 外部 Tab 动态卸载回退单装 · 未隐藏恢复推荐卡 / 已隐藏恢复页脚入口', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'

  let entries = [createSkillEntry()]
  const slotsOptions = { entriesOfSlot: (slot) => (slot === SLOT_SLIM_TABS ? entries : []) }
  const bridge = createSlotBridge()
  const visible = mountFamilyPage(t, { report, slotsOptions, ownerProps: bridge.ownerProps })
  await tick(10)
  assert.equal(findByClassToken(visible.inst.tree, 'ps-skillpromo').length, 0, '合体态不显示推荐卡')
  entries = []
  visible.emitSlotChange(SLOT_SLIM_TABS)
  await tick(10)
  assert.equal(findByClassToken(visible.inst.tree, 'ps-fam').length, 0, '外部 Tab 卸载后应回到单装态')
  assert.equal(findByClassToken(visible.inst.tree, 'ps-skillpromo').length, 1, '未隐藏时回退单装后推荐卡必须恢复展示')

  let entries2 = [createSkillEntry()]
  const slotsOptions2 = { entriesOfSlot: (slot) => (slot === SLOT_SLIM_TABS ? entries2 : []) }
  const bridge2 = createSlotBridge()
  const hiddenMap = new Map([[STORAGE_KEY, JSON.stringify(report)], [HIDE_SKILL_PROMO_KEY, '1']])
  const hidden = mountFamilyPage(t, {
    report,
    storageMap: hiddenMap,
    slotsOptions: slotsOptions2,
    ownerProps: bridge2.ownerProps,
  })
  await tick(10)
  assert.equal(findByClassToken(hidden.inst.tree, 'ps-skillpromo').length, 0)
  assert.equal(promoButtonByText(hidden.inst.tree, '显示技能推荐').length, 0, '合体态页脚不显示恢复入口')
  entries2 = []
  hidden.emitSlotChange(SLOT_SLIM_TABS)
  await tick(10)
  assert.equal(findByClassToken(hidden.inst.tree, 'ps-skillpromo').length, 0, '已隐藏时回退单装仍不显示推荐卡')
  assert.equal(promoButtonByText(hidden.inst.tree, '显示技能推荐').length, 1, '已隐藏时回退单装后页脚必须恢复恢复入口')
  promoButtonByText(hidden.inst.tree, '显示技能推荐')[0].props.onClick()
  assert.equal(hidden.storageMap.has(HIDE_SKILL_PROMO_KEY), false)
  assert.equal(findByClassToken(hidden.inst.tree, 'ps-skillpromo').length, 1, '从页脚恢复后推荐卡必须显示')
})

test('client.js: M4 宽兼容 · buildSkillInstallIssueLink 脱敏、截断且固定官方 Issue 入口', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => { throw new Error('no network') } })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(typeof T.buildSkillInstallIssueLink, 'function', '纯函数 buildSkillInstallIssueLink 必须导出')
  const prefix = 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues/new?'
  const link = T.buildSkillInstallIssueLink({
    runtimeVersion: '0.3.0-rc.4',
    selfVersion: '0.5.0',
    reason: 'no-install-method',
    errorCode: 'INSTALL_FAILED',
  })
  assert.ok(link && typeof link.href === 'string', '必须返回 { href }')
  assert.ok(link.href.startsWith(prefix), 'Issue 链接必须指向官方仓库 /issues/new?')
  const parsed = new URL(link.href)
  assert.equal(parsed.origin + parsed.pathname, 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues/new')
  const title = parsed.searchParams.get('title') || ''
  const body = parsed.searchParams.get('body') || ''
  assert.match(title, /INSTALL_FAILED/, 'Issue 标题必须带错误码')
  assert.ok(body.includes('0.3.0-rc.4'), 'Issue 正文必须包含运行时版本')
  assert.ok(body.includes('v0.5.0'), 'Issue 正文必须包含轻装版本')
  assert.ok(body.includes('no-install-method'), 'Issue 正文必须包含能力探测原因')
  assert.ok(body.includes('INSTALL_FAILED'), 'Issue 正文必须包含错误码')

  const long = '9.9.9-' + 'a'.repeat(120)
  const dirty = T.buildSkillInstallIssueLink({
    runtimeVersion: long,
    selfVersion: long + '-self',
    reason: 'C:\\Users\\alice\\.dsh\\install.log',
    errorCode: 'file:///Users/alice/secret.log',
  })
  assert.ok(dirty && typeof dirty.href === 'string')
  const dirtyParsed = new URL(dirty.href)
  const dirtyTitle = dirtyParsed.searchParams.get('title') || ''
  const dirtyBody = dirtyParsed.searchParams.get('body') || ''
  assert.ok(dirtyBody.includes('…'), '超长输入必须截断并带省略号')
  assert.equal(dirtyBody.includes(long), false, '超长运行时版本不得原样透传')
  assert.equal(dirtyBody.includes(long + '-self'), false, '超长轻装版本不得原样透传')
  assert.ok(dirtyBody.includes('[local path omitted / 本地路径已省略]'), '本地路径必须替换为脱敏占位符')
  for (const leak of ['alice', '/Users/', 'install.log', 'secret.log', 'file://', '.dsh']) {
    assert.equal(dirtyTitle.includes(leak), false, 'Issue 标题不得泄露本地路径：' + leak)
    assert.equal(dirtyBody.includes(leak), false, 'Issue 正文不得泄露本地路径：' + leak)
  }
})

test('client.js: M4 宽兼容 · 单装总览上下双位渲染、共享隐藏与页脚恢复、合体态双位消失', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'
  report.summary.runtimeVersion = '0.3.0-rc.4'
  const fetchImpl = async (url) => {
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (isReportUrl(url)) return jsonResponse(report)
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, slotsOptions: { entriesOfSlot: () => [] } })
  const { inst, storageMap } = loaded
  await tick(10)
  assert.equal(currentViewId(inst.tree), 'overview')
  const strips = findByClassToken(inst.tree, 'ps-skillpromo-strip')
  const cards = findByClassToken(inst.tree, 'ps-skillpromo')
  assert.equal(strips.length, 1, '单装总览顶部必须渲染 .ps-skillpromo-strip')
  assert.equal(cards.length, 1, '单装总览下方必须渲染 .ps-skillpromo')
  assertNoComboDom(inst.tree, '单装总览')
  assert.equal(
    findAll(inst.tree, (node) => node.props && /(^|\s)ps-fam/.test(String(node.props.className || ''))).length,
    0,
    '单装总览不得渲染任何 ps-fam* 节点',
  )
  const order = findAll(inst.tree, () => true)
  const hero = findOne(inst.tree, (node) => node.props && hasClassToken(node, 'ps-overviewhero'))
  assert.ok(hero, '总览 Hero 卡必须存在')
  assert.ok(order.indexOf(strips[0]) < order.indexOf(hero), '顶部横幅必须位于总览 Hero 上方')
  assert.ok(order.indexOf(hero) < order.indexOf(cards[0]), '下方卡片必须位于总览 Hero 下方')

  const hooksBefore = inst.hookCount
  const stripHide = promoButtonByText(strips[0], '不再提示')
  assert.equal(stripHide.length, 1, '顶部横幅必须提供「不再提示」')
  stripHide[0].props.onClick()
  assert.equal(storageMap.get(HIDE_SKILL_PROMO_KEY), '1', '点击顶部横幅「不再提示」必须写入持久化键')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-strip').length, 0, '隐藏后顶部横幅必须消失')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo').length, 0, '隐藏后下方卡片必须同步消失')
  const footer = findByClassToken(inst.tree, 'ps-footer')
  assert.ok(footer.length >= 1, '页脚必须存在')
  const restore = promoButtonByText(footer[0], '显示技能推荐')
  assert.equal(restore.length, 1, '隐藏后页脚必须出现「显示技能推荐」')
  restore[0].props.onClick()
  assert.equal(storageMap.has(HIDE_SKILL_PROMO_KEY), false, '页脚恢复必须清除持久化键')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-strip').length, 1, '页脚恢复后顶部横幅必须恢复')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo').length, 1, '页脚恢复后下方卡片必须恢复')
  assert.equal(inst.hookCount, hooksBefore, '上下双位隐藏/恢复不得改变 Hook 数量')

  const bridge = createSlotBridge()
  const combo = mountFamilyPage(t, { report, fetchImpl, ownerProps: bridge.ownerProps })
  await tick(10)
  assert.equal(findByClassToken(combo.inst.tree, 'ps-fam').length, 1, '外部 Tab 存在时必须处于合体态')
  assert.equal(findByClassToken(combo.inst.tree, 'ps-skillpromo-strip').length, 0, '合体态顶部横幅必须彻底消失')
  assert.equal(findByClassToken(combo.inst.tree, 'ps-skillpromo').length, 0, '合体态下方卡片必须彻底消失')
  assert.equal(promoButtonByText(combo.inst.tree, '显示技能推荐').length, 0, '合体态不得渲染恢复入口')

  const firstCombo = mountFamilyPage(t, { fetchImpl, ownerProps: createSlotBridge().ownerProps, quickCheckInstant: false })
  assert.equal(findByClassToken(firstCombo.inst.tree, 'ps-skillpromo-strip').length, 0, '合体首屏顶部横幅不得渲染')
  assert.equal(findByClassToken(firstCombo.inst.tree, 'ps-skillpromo').length, 0, '合体首屏下方卡片不得渲染')
})

test('client.js: M4 宽兼容 · 一键安装内联二次确认、严格 {} 请求体与在途防重', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'
  report.summary.runtimeVersion = '0.3.0-rc.4'
  report.summary.canDirectInstallSkill = true
  report.summary.directInstallSkillReason = 'ok'
  const calls = []
  let resolveInstall = null
  let confirmCalls = 0
  const gate = new Promise((resolve) => { resolveInstall = resolve })
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body, headers: init.headers || {} })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (isReportUrl(url)) return jsonResponse(report)
    if (url === SKILL_INSTALL_URL) {
      await gate
      return jsonResponse({ ok: true, applied: true, restartRequired: false })
    }
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, slotsOptions: { entriesOfSlot: () => [] } })
  const { inst, sandbox } = loaded
  sandbox.confirm = () => { confirmCalls += 1; return true }
  sandbox.window.confirm = sandbox.confirm
  await tick(10)
  const installPosts = () => calls.filter((call) => call.url === SKILL_INSTALL_URL && call.method === 'POST')
  assert.equal(installPosts().length, 0, '初始不得自动发起安装请求')
  const strip = findByClassToken(inst.tree, 'ps-skillpromo-strip')[0]
  const card = findByClassToken(inst.tree, 'ps-skillpromo')[0]
  assert.ok(strip && card)
  assert.equal(promoButtonByText(strip, '一键安装').length, 1, '顶部横幅必须显示一键安装按钮')
  assert.equal(promoButtonByText(card, '一键安装轻装 · 技能').length, 1, '下方卡片必须显示一键安装按钮')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-confirm').length, 0, '未点击前不得展示确认条')

  promoButtonByText(strip, '一键安装')[0].props.onClick()
  assert.equal(installPosts().length, 0, '点击一键安装只展开确认条，不得直接发请求')
  assert.equal(confirmCalls, 0, '内联确认不得调用 window.confirm')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-confirm').length, 1, '必须展开内联确认条')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-strip-confirm').length, 1, '顶部横幅必须同步展示内联确认提示')
  assert.ok(collectText(findByClassToken(inst.tree, 'ps-skillpromo-confirm')[0]).includes('dsh-skill-slim'))
  assert.equal(promoButtonByText(inst.tree, '确认安装').length, 2, '顶部横幅与下方卡片都应提供确认安装')
  assert.equal(promoButtonByText(inst.tree, '取消').length, 2, '上下两处都应提供取消')
  const confirmButtons = promoButtonByText(inst.tree, '确认安装')
  confirmButtons[0].props.onClick()
  confirmButtons[0].props.onClick()
  assert.equal(installPosts().length, 1, '同步连点确认安装只允许发出 1 次 POST')
  const call = installPosts()[0]
  assert.equal(call.url, SKILL_INSTALL_URL)
  assert.equal(call.method, 'POST')
  assert.equal(call.body, '{}', '请求体必须严格为 {}，不得携带 packageName/spec/version')
  assert.deepEqual(Object.keys(JSON.parse(call.body)), [], '请求体不得包含任何额外字段')
  assert.equal(call.headers['Content-Type'], 'application/json')
  assert.equal(confirmCalls, 0, '整个链路不得触发 window.confirm')
  const installingButtons = promoButtonByText(inst.tree, '正在安装…')
  assert.equal(installingButtons.length, 2, '在途时上下两处主按钮都必须显示正在安装')
  for (const button of installingButtons) assert.equal(button.props.disabled, true, '在途时主按钮必须禁用')
  const hideButtons = promoButtonByText(inst.tree, '不再提示')
  assert.equal(hideButtons.length, 2, '在途时上下两处仍保留不再提示按钮')
  for (const button of hideButtons) {
    assert.equal(button.props.disabled, true, '在途时不再提示必须禁用')
    button.props.onClick()
  }
  assert.equal(installPosts().length, 1, '在途期间再次触发不得发出第二次 POST')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo-strip').length, 1, '在途期间禁用不再提示不得隐藏横幅')
  assert.equal(findByClassToken(inst.tree, 'ps-skillpromo').length, 1, '在途期间禁用不再提示不得隐藏卡片')

  resolveInstall()
  await tick(30)
  assert.equal(installPosts().length, 1, '安装完成后请求总数必须仍为 1')
  const stripResults = findByClassToken(inst.tree, 'ps-skillpromo-strip-result')
  const cardResults = findByClassToken(inst.tree, 'ps-skillpromo-result')
  assert.equal(stripResults.length, 1)
  assert.equal(cardResults.length, 1)
  assert.match(collectText(stripResults[0]), /已安装并启用/)
  assert.match(collectText(cardResults[0]), /已安装并启用/)
  assert.equal(hasClassToken(stripResults[0], 'is-ok'), true)
  assert.equal(hasClassToken(cardResults[0], 'is-ok'), true)
})

test('client.js: M4 宽兼容 · 一键安装成功态 applied 与 restartRequired 分别显示对应提示', async (t) => {
  const cases = [
    { response: { ok: true, applied: true, restartRequired: false }, pattern: /已安装并启用，正在自动合体到顶栏/ },
    { response: { ok: true, applied: false, restartRequired: true }, pattern: /已安装「轻装 · 技能」，重启 DSH 后自动合并到顶栏/ },
  ]
  for (const item of cases) {
    const report = createFamilyReport()
    report.summary.profileName = 'work'
    report.summary.runtimeVersion = '0.3.0-rc.4'
    report.summary.canDirectInstallSkill = true
    report.summary.directInstallSkillReason = 'ok'
    const installCalls = []
    const fetchImpl = async (url, init = {}) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
      if (isReportUrl(url)) return jsonResponse(report)
      if (url === SKILL_INSTALL_URL) {
        installCalls.push({ method: init.method, body: init.body })
        return jsonResponse(item.response)
      }
      return jsonResponse({ ok: true })
    }
    const loaded = mountFamilyPage(t, { report, fetchImpl, slotsOptions: { entriesOfSlot: () => [] } })
    const { inst } = loaded
    await tick(10)
    promoButtonByText(inst.tree, '一键安装轻装 · 技能')[0].props.onClick()
    promoButtonByText(inst.tree, '确认安装')[0].props.onClick()
    await tick(30)
    assert.equal(installCalls.length, 1)
    const stripResult = findByClassToken(inst.tree, 'ps-skillpromo-strip-result')
    const cardResult = findByClassToken(inst.tree, 'ps-skillpromo-result')
    assert.equal(stripResult.length, 1, '顶部横幅必须显示安装结果')
    assert.equal(cardResult.length, 1, '下方卡片必须显示安装结果')
    assert.equal(stripResult[0].props.role, 'status')
    assert.equal(cardResult[0].props.role, 'status')
    assert.match(collectText(stripResult[0]), item.pattern)
    assert.match(collectText(cardResult[0]), item.pattern)
    assert.equal(hasClassToken(stripResult[0], 'is-ok'), true)
    assert.equal(hasClassToken(cardResult[0], 'is-ok'), true)
  }
})

test('client.js: M4 宽兼容 · canDirectInstallSkill=false 时上下两处降级复制命令与 Issue 链接', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'
  report.summary.runtimeVersion = '0.2.2'
  report.summary.selfVersion = '0.5.0'
  report.summary.canDirectInstallSkill = false
  report.summary.directInstallSkillReason = 'no-install-method'
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (isReportUrl(url)) return jsonResponse(report)
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, slotsOptions: { entriesOfSlot: () => [] } })
  const { inst } = loaded
  await tick(10)
  const strip = findByClassToken(inst.tree, 'ps-skillpromo-strip')[0]
  const card = findByClassToken(inst.tree, 'ps-skillpromo')[0]
  assert.ok(strip && card)
  const prefix = 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues/new?'
  for (const [label, node] of [['顶部横幅', strip], ['下方卡片', card]]) {
    assert.equal(promoButtonByText(node, '复制安装命令').length, 1, label + '必须退回复制安装命令按钮')
    assert.equal(promoButtonByText(node, '一键安装').length, 0, label + '不得显示一键安装按钮')
    assert.equal(promoButtonByText(node, '一键安装轻装 · 技能').length, 0, label + '不得显示卡片一键安装按钮')
    assert.ok(collectText(node).includes('0.2.2'), label + '必须显示当前 DSH 0.2.2 版本提示')
    const issue = findOne(node, (child) => child.type === 'a' && collectText(child) === '一键提 Issue ↗')
    assert.ok(issue, label + '必须显示一键提 Issue 链接')
    assert.ok(String(issue.props.href).startsWith(prefix), label + ' Issue 链接必须指向官方 issues/new?')
    assert.equal(issue.props.target, '_blank', label + ' Issue 链接必须新标签页打开')
    assert.equal(issue.props.rel, 'noopener noreferrer', label + ' Issue 链接必须带 noopener noreferrer')
    const parsed = new URL(issue.props.href)
    assert.ok((parsed.searchParams.get('body') || '').includes('0.2.2'), label + ' Issue 正文必须带运行时版本')
  }
  assert.equal(calls.filter((call) => call.url === SKILL_INSTALL_URL).length, 0, '不支持态不得发起安装请求')
})

test('client.js: M4 宽兼容 · 一键安装 502 INSTALL_FAILED 后上下两处失败兜底与 Issue 链接', async (t) => {
  const report = createFamilyReport()
  report.summary.profileName = 'work'
  report.summary.runtimeVersion = '0.3.0-rc.4'
  report.summary.selfVersion = '0.5.0'
  report.summary.canDirectInstallSkill = true
  report.summary.directInstallSkillReason = 'ok'
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body })
    if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck())
    if (isReportUrl(url)) return jsonResponse(report)
    if (url === SKILL_INSTALL_URL) return errorResponse('INSTALL_FAILED', '宿主安装未完成，请稍后重试或改用终端命令', 502)
    return jsonResponse({ ok: true })
  }
  const loaded = mountFamilyPage(t, { report, fetchImpl, slotsOptions: { entriesOfSlot: () => [] } })
  const { inst } = loaded
  await tick(10)
  promoButtonByText(inst.tree, '一键安装')[0].props.onClick()
  promoButtonByText(inst.tree, '确认安装')[0].props.onClick()
  await tick(30)
  assert.equal(calls.filter((call) => call.url === SKILL_INSTALL_URL && call.method === 'POST').length, 1)
  const strip = findByClassToken(inst.tree, 'ps-skillpromo-strip')[0]
  const card = findByClassToken(inst.tree, 'ps-skillpromo')[0]
  assert.ok(strip && card)
  for (const [label, node] of [['顶部横幅', strip], ['下方卡片', card]]) {
    const result = findOne(node, (child) => child.props && (hasClassToken(child, 'ps-skillpromo-strip-result') || hasClassToken(child, 'ps-skillpromo-result')))
    assert.ok(result, label + '必须显示失败结果提示')
    assert.equal(result.props.role, 'status')
    assert.equal(hasClassToken(result, 'is-error'), true, label + '失败提示必须带 is-error')
    assert.match(collectText(result), /宿主安装未完成/)
    assert.equal(promoButtonByText(node, '复制安装命令').length, 1, label + '必须显示复制安装命令兜底按钮')
    const issue = findOne(node, (child) => child.type === 'a' && collectText(child) === '一键提 Issue ↗')
    assert.ok(issue, label + '必须显示一键提 Issue 链接')
    assert.equal(issue.props.target, '_blank')
    assert.equal(issue.props.rel, 'noopener noreferrer')
    const parsed = new URL(issue.props.href)
    assert.ok((parsed.searchParams.get('body') || '').includes('INSTALL_FAILED'), label + ' Issue 正文必须带错误码 INSTALL_FAILED')
  }
})


/** Track B（2026-12-25）：合体切换器边缘流光与深浅双模醒目度升级 —— 源码级样式契约门禁。 */
function familyStyleBlock() {
  const start = CLIENT_SOURCE.indexOf('var FAMILY_STYLE_TEXT = [')
  assert.notEqual(start, -1, 'client.js 必须声明 FAMILY_STYLE_TEXT')
  const end = CLIENT_SOURCE.indexOf('].join(', start)
  assert.notEqual(end, -1, 'FAMILY_STYLE_TEXT 必须是闭合数组')
  return CLIENT_SOURCE.slice(start, end)
}

test('client.js: Track B 合体切换器 · 体量升级且滑块与 offsetLeft 像素级对齐', () => {
  const css = familyStyleBlock()
  assert.ok(/gap:2px;padding:4px/.test(css), '外轨道必须是 gap:2px + padding:4px')
  assert.ok(css.includes('border-radius:12px'), '外轨道圆角必须升到 12px')
  assert.ok(css.includes('isolation:isolate'), '外轨道必须 isolation:isolate 隔离流光层')
  assert.ok(css.includes('min-height:34px;padding:0 16px'), '选项体量必须升到 34px / 16px')
  assert.ok(css.includes('font-size:13px;font-weight:600'), '选项字号字重必须升到 13px / 600')
  assert.ok(css.includes('width:15px;height:15px'), '图标必须同步放大到 15px')
  assert.ok(css.includes('left:0;top:4px;bottom:4px'), '滑块必须 left:0 且上下与 padding:4px 一致')
  assert.ok(css.includes('transform:translateX(var(--ps-fam-x,4px))'), '滑块必须仍用 translateX 定位且兜底 4px')
  assert.ok(css.includes('width:var(--ps-fam-w,calc((100% - 10px) / 2))'), '滑块宽度兜底必须按 padding:4px + gap:2px 计算')
  assert.ok(css.includes('--ps-fam-x:calc(100% + 6px)'), '第二项 translateX 百分比参照滑块自身宽度，兜底必须为 calc(100% + 6px)')
  assert.ok(css.includes('.ps-root .ps-fam-item:focus-visible'), '键盘焦点轮廓必须压过 .ps-root button:focus-visible 且内缩避免被流光层压住')
})

test('client.js: Track B 合体切换器 · 常驻绿×紫边缘流光且不阻挡交互', () => {
  const css = familyStyleBlock()
  assert.ok(css.includes('@property --ps-fam-beam{syntax:"<angle>"'), '必须注册 --ps-fam-beam 角度属性')
  assert.ok(css.includes('@keyframes ps-fam-beam{from{--ps-fam-beam:0deg}to{--ps-fam-beam:360deg}}'), '必须声明 ps-fam-beam 关键帧')
  assert.ok(css.includes('conic-gradient(from var(--ps-fam-beam,0deg)'), '流光必须是 conic-gradient 旋转光束')
  assert.ok(css.includes('mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000)') && css.includes('mask-composite:exclude') && css.includes('-webkit-mask-composite:xor'), '流光必须标准 mask + webkit mask 锁在边框内不外溢')
  assert.ok(css.includes('--ps-fam-beam-dur:6.5s'), '常驻节奏必须约 6.5s（慢于求 Star 的 3.6s）')
  assert.equal(css.includes('animation-duration:3.2s'), false, '悬停不得直接改 animation-duration 以免相位跳变')
  assert.ok(css.includes('--ps-fam-beam-main:var(--ps-fam-beam-green);--ps-fam-beam-tail:var(--ps-fam-beam-violet)'), '插件态必须是翠绿主光 + 兰紫尾光')
  assert.ok(css.includes('--ps-fam-beam-main:var(--ps-fam-beam-violet);--ps-fam-beam-tail:var(--ps-fam-beam-green)'), '技能态必须是兰紫主光 + 翠绿尾光')
  const rings = css.match(/\.ps-fam::(before|after)\{[^}]*\}/g) || []
  const layered = rings.filter((rule) => rule.includes('padding:1.5px'))
  assert.equal(layered.length, 2, '必须恰好两层 1.5px 描边层')
  for (const rule of layered) assert.ok(rule.includes('pointer-events:none'), '流光层必须 pointer-events:none，不阻挡点击与拖拽')
})

test('client.js: Track B 合体切换器 · 深浅双模对比与 reduced-motion 降级', () => {
  const css = familyStyleBlock()
  assert.equal(css.includes('--ps-line'), false, 'FAMILY_STYLE_TEXT 不得再引用未定义的 --ps-line')
  assert.ok(css.includes('--ps-fam-track:#e6ece8'), '浅色轨道必须是清晰凹槽底')
  assert.ok(css.includes('--ps-fam-track:#070b09'), '深色轨道必须比面板卡片更沉')
  assert.ok(css.includes('--ps-fam-thumbface:#1a241f'), '深色滑块必须比轨道更亮')
  assert.ok(css.includes('--ps-fam-hi:rgba(255,255,255,.14)'), '深色顶部高光必须克制为 .14')
  assert.equal(css.includes('inset 0 1px 0 rgba(255,255,255,.9)'), false, '滑块不得再硬编码浅色 .9 白线')
  assert.ok(css.includes('inset 0 1px 0 var(--ps-fam-hi)'), '顶部高光必须走 --ps-fam-hi 变量')
  assert.ok(css.includes('box-shadow:var(--ps-fam-shadow,') && css.includes('0 0 0 4px var(--ps-fam-tint)'), '轨道投影与悬停外晕必须走 --ps-fam-shadow 变量，避免系统深色规则覆盖悬停光晕')
  assert.ok(css.includes('.ps-fam-item:not([aria-selected="true"]):hover'), '悬停反馈必须仅作用于未选中项，不污染已选中滑块')
  assert.ok(css.includes('--ps-fam-glow:rgba(147,64,173,.26)') && css.includes('--ps-fam-glow:rgba(223,166,255,.34)'), '技能态必须使用独立兰紫投影而非翠绿')
  assert.ok(css.includes('.ps-fam[data-active="external"]{--ps-fam-accent:#6fdcab'), '深色模式必须覆盖 external 态')
  for (const sel of [':root[data-theme="dark"] .ps-fam,', ':root.dark .ps-fam,', '.ps-root[data-theme="dark"] .ps-fam{']) {
    assert.ok(css.includes(sel), '深色选择器必须覆盖 ' + sel)
  }
  assert.ok(css.includes('@media (prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-fam{'), '必须覆盖系统深色偏好')
  assert.ok(css.includes('@media (prefers-reduced-motion:reduce){.ps-fam::before,.ps-fam::after{animation:none!important'), 'reduced-motion 必须停掉流光旋转')
  assert.ok(css.includes('.ps-fam::before{opacity:1!important}.ps-fam::after{opacity:0!important}'), 'reduced-motion 必须隐藏静止半圈光斑并保留完整静态双色边')
  assert.ok(css.includes('@media (max-width:720px){.ps-fam-item{padding:0 12px}}'), '窄屏必须收窄选项水平内边距')
  assert.ok(css.includes('@container plugin-slim (max-width:720px)'), '必须覆盖容器窄屏')
})

test('client.js: Track B 合体切换器 · 测量 / 拖拽 / 键盘契约零回归', () => {
  assert.ok(CLIENT_SOURCE.includes('var metrics = { x: btn.offsetLeft || 0, w: btn.offsetWidth || 0 }'), 'measureThumb 必须仍读 offsetLeft / offsetWidth')
  assert.ok(CLIENT_SOURCE.includes("root.style.setProperty('--ps-fam-x', metrics.x + 'px')"), 'measureThumb 必须仍回写 --ps-fam-x')
  assert.ok(CLIENT_SOURCE.includes("familyIcon(tab.id, 15, 'ps-fam-g')"), '切换器图标尺寸必须同步为 15')
  assert.ok(CLIENT_SOURCE.includes("h('div', { className: 'ps-fam-thumb', 'aria-hidden': 'true' })"), '滑块节点契约不得变化')
  assert.ok(CLIENT_SOURCE.includes('onPointerDown: startFamilyDrag'), '拖拽入口不得变化')
  assert.ok(CLIENT_SOURCE.includes("if (key !== 'ArrowLeft' && key !== 'ArrowRight') return"), '键盘切换契约不得变化')
})

// ===== Track B · 顶栏「求个 Star」实时 GitHub Star 数徽章 =====
const GITHUB_STARS_KEY = 'plugin-slim:gh-stars:v1'
const GITHUB_STARS_URL = 'api/plugin-slim/github-stars'
// 必须与 client.js 里的 GITHUB_STARS_DELAY_MS 保持一致。
const GITHUB_STARS_DELAY_MS = 1600
const GITHUB_STARS_TTL_MS = 6 * 60 * 60 * 1000

function starPayload(stars) {
  return { ok: true, repo: 'fanyingnie2163663/dsh-plugin-slim', stars, cached: false, stale: false, fetchedAt: new Date().toISOString() }
}

function starResponse(payload, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => payload }
}

function waitMs(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

function findStarLink(tree) {
  return findAll(tree, (node) => node.type === 'a' && node.props && typeof node.props.className === 'string' && node.props.className.split(' ')[0] === 'ps-starbtn')[0] || null
}

function findStarBadge(tree) {
  return findAll(tree, (node) => node.props && node.props.className === 'ps-starbtn-count')[0] || null
}

test('client.js: Track B · formatStarCount 缩写与边界值（缓存首帧渲染）', (t) => {
  const cases = [[0, '0'], [42, '42'], [999, '999'], [1000, '1k'], [1234, '1.2k'], [12500, '12.5k'], [999949, '999.9k'], [999950, '1M'], [1500000, '1.5M']]
  for (const [stars, text] of cases) {
    const storageMap = new Map([[GITHUB_STARS_KEY, JSON.stringify({ stars, fetchedAt: Date.now() })]])
    const { harness, PageComponent } = loadClient({ storageMap, fetchImpl: async () => { throw new Error('fresh cache must not fetch') } })
    const inst = harness.mount(PageComponent)
    t.after(() => inst.unmount())
    const badge = findStarBadge(inst.tree)
    assert.ok(badge, 'stars=' + stars + ' 必须渲染 .ps-starbtn-count')
    assert.equal(collectText(badge), text, 'stars=' + stars + ' 缩写错误')
    assert.equal(findStarLink(inst.tree).props.className, 'ps-starbtn has-count')
  }
  for (const bad of [null, -1, NaN, 1.5, '128']) {
    const storageMap = new Map([[GITHUB_STARS_KEY, JSON.stringify({ stars: bad, fetchedAt: Date.now() })]])
    const { harness, PageComponent } = loadClient({ storageMap, fetchImpl: async () => { throw new Error('must not fetch') } })
    const inst = harness.mount(PageComponent)
    t.after(() => inst.unmount())
    assert.equal(findStarBadge(inst.tree), null, '非法值 ' + String(bad) + ' 不得渲染计数徽章')
    assert.equal(findStarLink(inst.tree).props.className, 'ps-starbtn', '非法值必须保持原版胶囊类名')
  }
})

test('client.js: Track B · 6h 内有效缓存：挂载即渲染徽章且零请求', async (t) => {
  const calls = []
  const storageMap = new Map([[GITHUB_STARS_KEY, JSON.stringify({ stars: 128, fetchedAt: Date.now() - 60 * 1000 })]])
  const { harness, PageComponent } = loadClient({
    storageMap,
    fetchImpl: async (url) => { calls.push(url); throw new Error('fresh cache must not fetch ' + url) },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  assert.equal(collectText(findStarBadge(inst.tree)), '128')
  await waitMs(40)
  assert.equal(calls.filter((url) => url === GITHUB_STARS_URL).length, 0, 'fresh 缓存必须零请求')
  const link = findStarLink(inst.tree)
  assert.equal(link.props['aria-label'], '在 GitHub 给 dsh-plugin-slim 点个 Star（当前 128 Stars，在新标签页打开）')
  assert.equal(link.props.title, '当前 128 Stars · 点击前往 GitHub 点亮')
  assert.equal(link.props.href, 'https://github.com/fanyingnie2163663/dsh-plugin-slim')
})

test('client.js: Track B · 无缓存：延迟静默拉取成功后渲染徽章并写回缓存', async (t) => {
  const calls = []
  const storageMap = new Map()
  const { harness, PageComponent } = loadClient({
    storageMap,
    githubStarsInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === GITHUB_STARS_URL) return starResponse(starPayload(1234))
      throw new Error('unexpected url ' + url)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  assert.equal(findStarBadge(inst.tree), null, '无缓存时挂载当下不得渲染徽章')
  assert.equal(calls.length, 0, '挂载当下不得立刻发请求')
  await waitMs(60)
  assert.equal(calls.filter((url) => url === GITHUB_STARS_URL).length, 1, '必须请求文档相对路径 github-stars')
  assert.equal(collectText(findStarBadge(inst.tree)), '1.2k')
  const link = findStarLink(inst.tree)
  assert.equal(link.props['aria-label'], '在 GitHub 给 dsh-plugin-slim 点个 Star（当前 1,234 Stars，在新标签页打开）')
  assert.equal(link.props.title, '当前 1,234 Stars · 点击前往 GitHub 点亮')
  const stored = JSON.parse(storageMap.get(GITHUB_STARS_KEY))
  assert.equal(stored.stars, 1234)
  assert.equal(typeof stored.fetchedAt, 'number')
})

test('client.js: Track B · 过期缓存：先显示旧值，静默刷新后更新', async (t) => {
  const storageMap = new Map([[GITHUB_STARS_KEY, JSON.stringify({ stars: 42, fetchedAt: Date.now() - GITHUB_STARS_TTL_MS - 1000 })]])
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap,
    githubStarsInstant: true,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === GITHUB_STARS_URL) return starResponse(starPayload(128))
      throw new Error('unexpected url ' + url)
    },
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  assert.equal(collectText(findStarBadge(inst.tree)), '42', '过期缓存必须先展示旧值（零闪烁）')
  await waitMs(60)
  assert.equal(calls.filter((url) => url === GITHUB_STARS_URL).length, 1)
  assert.equal(collectText(findStarBadge(inst.tree)), '128', '拉回新值后必须刷新')
  assert.equal(JSON.parse(storageMap.get(GITHUB_STARS_KEY)).stars, 128)
})

test('client.js: Track B · 静默降级：stars:null / HTTP 500 / 网络抛错一律保持原版胶囊', async (t) => {
  const variants = [
    async () => starResponse(starPayload(null)),
    async () => starResponse(starPayload(128), false),
    async () => { throw new Error('offline') },
  ]
  for (const impl of variants) {
    const storageMap = new Map()
    const { harness, PageComponent } = loadClient({ storageMap, githubStarsInstant: true, fetchImpl: impl })
    const inst = harness.mount(PageComponent)
    t.after(() => inst.unmount())
    await waitMs(60)
    assert.equal(findStarBadge(inst.tree), null, '降级路径不得渲染计数徽章')
    const link = findStarLink(inst.tree)
    assert.ok(link, '「求个 Star」链接必须保持完整可用')
    assert.equal(link.props.className, 'ps-starbtn')
    assert.equal(link.props['aria-label'], '在 GitHub 给 dsh-plugin-slim 点个 Star（在新标签页打开）')
    assert.equal(link.props.title, undefined, '无计数时不得设置 title')
    assert.match(collectText(link), /求个 Star/)
    assert.equal(findAll(inst.tree, (node) => node.props && node.props.role === 'alert').length, 0, '不得弹出错误横幅')
    assert.equal(storageMap.has(GITHUB_STARS_KEY), false, '失败时不得写入缓存')
  }
})

test('client.js: Track B · 卸载清理：延迟到达前 unmount 绝不发出 github-stars 请求', async (t) => {
  const calls = []
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    githubStarsInstant: true,
    fetchImpl: async (url) => { calls.push(url); return starResponse(starPayload(128)) },
  })
  const inst = harness.mount(PageComponent)
  inst.unmount()
  await waitMs(60)
  assert.equal(calls.filter((url) => url === GITHUB_STARS_URL).length, 0, '卸载后不得发出请求')
})

test('client.js: Track B · 后端 stale 兜底不覆盖为 6h 新鲜且拒绝非安全整数', async (t) => {
  const staleIso = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString()
  const storageMap = new Map()
  const { harness, PageComponent } = loadClient({
    storageMap,
    githubStarsInstant: true,
    fetchImpl: async () => starResponse({
      ok: true,
      repo: 'fanyingnie2163663/dsh-plugin-slim',
      stars: 88,
      cached: true,
      stale: true,
      fetchedAt: staleIso,
    }),
  })
  const inst = harness.mount(PageComponent)
  t.after(() => inst.unmount())
  await waitMs(60)
  assert.equal(collectText(findStarBadge(inst.tree)), '88', 'stale 兜底值仍应展示避免闪烁')
  const saved = JSON.parse(storageMap.get(GITHUB_STARS_KEY))
  assert.equal(saved.stars, 88)
  assert.equal(saved.fetchedAt, Date.parse(staleIso), 'stale 响应必须保留后端旧 fetchedAt，不得刷成 Date.now()')

  // 超出安全整数的值（如 1e27）必须被拒绝，不得渲染科学计数法
  const unsafeStorage = new Map([[GITHUB_STARS_KEY, JSON.stringify({ stars: 1e27, fetchedAt: Date.now() })]])
  const unsafeLoaded = loadClient({
    storageMap: unsafeStorage,
    fetchImpl: async () => { throw new Error('should not fetch immediately') },
  })
  const unsafeInst = unsafeLoaded.harness.mount(unsafeLoaded.PageComponent)
  t.after(() => unsafeInst.unmount())
  assert.equal(findStarBadge(unsafeInst.tree), null, '非安全整数不得渲染计数徽章')
})

// ===== DSH 0.4 文案动态化 + 休眠/热重载期间全页锁定透明化与 8 秒逃生口 =====

test('client.js: runtimeMinorLabel / runtimeStableLabel 从运行时版本提取动态标签', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => jsonResponse({}) })
  const T = sandbox.__pluginSlimTestExports
  assert.equal(T.runtimeMinorLabel('0.4.0-rc.1'), '0.4')
  assert.equal(T.runtimeMinorLabel('0.4.0'), '0.4')
  assert.equal(T.runtimeMinorLabel('0.3.0-rc.1'), '0.3')
  assert.equal(T.runtimeStableLabel('0.4.0-rc.1'), '0.4.0')
  assert.equal(T.runtimeStableLabel('0.3.0-rc.1'), '0.3.0')
  assert.equal(T.runtimeMinorLabel(''), '')
  assert.equal(T.runtimeMinorLabel(undefined), '')
  assert.equal(T.runtimeStableLabel('not-a-version'), '')
  assert.equal(T.runtimeStableLabel(null), '')
  const meta = T.compatBadgeMeta('rc-risk', '0.4.0-rc.1')
  assert.equal(meta.label, '0.4 正式版风险')
  assert.match(meta.hint, /DSH 0\.4\.0 正式版发布后可能失效/)
  assert.equal(T.compatBadgeMeta('rc-risk', '').label, '正式版风险')
  assert.doesNotMatch(CLIENT_SOURCE, /DSH 0\.3 运行时门禁/, 'bundle-skipped 文案不得再写死 0.3')
})

test('client.js: disabledReason 按 busy 键给出精准锁定解释', () => {
  const { sandbox } = loadClient({ storageMap: new Map(), fetchImpl: async () => jsonResponse({}) })
  const T = sandbox.__pluginSlimTestExports
  const toggle = T.disabledReason('toggle:demo', true)
  assert.match(toggle, /休眠\/唤醒配置并等待 DSH 热重载/)
  assert.match(toggle, /其他按钮暂时锁定/)
  assert.match(T.disabledReason('sleep-idle', true), /批量写入休眠配置/)
  assert.match(T.disabledReason('undo', true), /撤销上一步配置写入/)
  assert.match(T.disabledReason('deep-scan:demo', true), /深度扫描/)
  assert.match(T.disabledReason('user-protect', true), /保护名单/)
  assert.notEqual(toggle, T.disabledReason('undo', true))
  assert.notEqual(T.disabledReason('undo', true), T.disabledReason('deep-scan:demo', true))
  assert.equal(T.disabledReason('', false), '补丁文件当前不可写，请点击「重新体检」确认文件权限')
  assert.equal(T.disabledReason('', true), '')
  assert.equal(T.BUSY_ESCAPE_DELAY_MS, 8000)
})

test('client.js: 休眠写入期间顶栏常驻操作状态条 + 卡片就地说明 + 禁用 title，8 秒后出现逃生口并核对真实状态', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  report.summary.runtimeVersion = '0.4.0-rc.1'
  const calls = []
  let resolveToggle = null
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options })
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (String(url).indexOf('api/plugin-slim/toggle') === 0) return new Promise((resolve) => { resolveToggle = resolve })
      return jsonResponse(report)
    },
  })
  const RealDate = Date
  let fakeNow = RealDate.now()
  loaded.sandbox.Date = class extends RealDate { static now() { return fakeNow } }
  loaded.sandbox.AbortController = class {
    constructor() {
      this.signal = { aborted: false, listeners: [], addEventListener(type, fn) { if (type === 'abort') this.listeners.push(fn) } }
    }
    abort() {
      if (this.signal.aborted) return
      this.signal.aborted = true
      this.signal.listeners.slice().forEach((fn) => fn())
    }
  }
  const stoppers = new Map()
  loaded.sandbox.setInterval = (fn) => {
    let alive = true
    const loop = () => { if (!alive) return; fn(); setTimeout(loop, 1) }
    const id = setTimeout(loop, 1)
    stoppers.set(id, () => { alive = false })
    return id
  }
  loaded.sandbox.clearInterval = (id) => {
    const stop = stoppers.get(id)
    if (stop) { stop(); stoppers.delete(id) }
  }

  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const sleepButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠此插件')[0]
  assert.ok(sleepButton, '兼容排查卡片必须提供「休眠此插件」')
  sleepButton.props.onClick()
  const confirmButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠')[0]
  if (confirmButton) confirmButton.props.onClick()
  await tick(10)

  const bar = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-busybar')
  assert.ok(bar, 'busy 期间顶栏必须常驻操作状态条')
  const barText = collectText(bar)
  assert.match(barText, /正在写入休眠\/唤醒配置并等待 DSH 热重载/)
  assert.match(barText, /其他按钮暂时锁定/)
  assert.match(barText, /已等待 0 秒/)
  assert.ok(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-busy-inline-hint').length >= 1, '卡片必须就地说明正在等待热重载')
  const queryButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '查询是否有适配新版')[0]
  assert.ok(queryButton, '诊断区必须提供「查询是否有适配新版」')
  assert.equal(queryButton.props.disabled, true)
  assert.match(queryButton.props.title, /热重载/)
  assert.equal(findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '停止等待并核对状态').length, 0, '未满 8 秒不得出现逃生口')

  fakeNow += 9000
  await tick(40)
  const escapeButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '停止等待并核对状态')[0]
  assert.ok(escapeButton, 'busy 超过 8 秒必须出现「停止等待并核对状态」')
  assert.equal(escapeButton.props.type, 'button')
  const reportsBefore = calls.filter((call) => isReportUrl(call.url)).length
  escapeButton.props.onClick()
  await tick(30)

  assert.equal(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-busybar').length, 0, '逃生后必须释放 busy 锁')
  assert.ok(calls.filter((call) => isReportUrl(call.url)).length > reportsBefore, '逃生后必须重新读取后端真实状态')
  assert.match(collectText(inst.tree), /已核对当前最新状态/)
  assert.equal(findAll(inst.tree, (node) => node.props && String(node.props.className || '').indexOf('ps-banner-error') === 0).length, 0, '逃生不得触发红色报错横幅')

  assert.equal(typeof resolveToggle, 'function', '写请求必须真实发出')
  resolveToggle(jsonResponse({ ok: true, changed: true, applied: { entryId: report.plugins[0].entryId, name: 'dsh-ops', disabled: true }, report }))
  await tick(30)
  assert.doesNotMatch(collectText(inst.tree), /已配置休眠/, '旧请求回包不得覆盖新状态')
  assert.equal(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-busybar').length, 0)
})

test('client.js: P1-1 & P1-4 回归守卫 — 逃生后立即发起操作 B 时旧操作 A 晚归不得解锁 B，且 0.4 运行时徽标动态显示 0.4 正式版风险', async (t) => {
  const report = createIssueReport(new Date().toISOString())
  report.summary.runtimeVersion = '0.4.0-rc.1'
  report.plugins.forEach((p) => { if (p.entryId === 'demo-ops' || p.name === 'dsh-ops') { p.configuredEnabled = true; p.status = 'unloaded' } })
  const toggleResolvers = []
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ runtimeVersion: '0.4.0-rc.1', issueCount: 2, severity: 'error' }))
      if (String(url).indexOf('api/plugin-slim/toggle') === 0) {
        return new Promise((resolve) => { toggleResolvers.push(resolve) })
      }
      return jsonResponse(report)
    },
  })
  const RealDate = Date
  let fakeNow = RealDate.now()
  loaded.sandbox.Date = class extends RealDate { static now() { return fakeNow } }
  const stoppers = new Map()
  loaded.sandbox.setInterval = (fn) => {
    let alive = true
    const loop = () => { if (!alive) return; fn(); setTimeout(loop, 1) }
    const id = setTimeout(loop, 1)
    stoppers.set(id, () => { alive = false })
    return id
  }
  loaded.sandbox.clearInterval = (id) => {
    const stop = stoppers.get(id)
    if (stop) { stop(); stoppers.delete(id) }
  }

  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  assert.match(collectText(inst.tree), /0\.4 正式版风险/, '0.4.0-rc.1 运行时下 CompatBadge 必须动态显示 0.4 正式版风险')

  // 操作 A 启动并超过 8 秒后点击逃生口
  const sleepButtonsA = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠此插件')
  assert.ok(sleepButtonsA.length >= 2)
  sleepButtonsA[0].props.onClick()
  const confirmA = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠')[0]
  if (confirmA) confirmA.props.onClick()
  await tick(10)
  fakeNow += 9000
  await tick(40)
  const escapeBtn = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '停止等待并核对状态')[0]
  assert.ok(escapeBtn)
  escapeBtn.props.onClick()
  await tick(30)

  // 立刻发起操作 B
  const sleepButtonsB = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠此插件')
  sleepButtonsB[1].props.onClick()
  const confirmB = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠')[0]
  if (confirmB) confirmB.props.onClick()
  await tick(10)
  assert.equal(toggleResolvers.length, 2, '操作 A 与操作 B 均已发出')
  assert.ok(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-busybar'), '操作 B 必须持有 busy 锁')

  // 旧操作 A 晚归 settle：绝对不能把操作 B 的 busy 锁清空！
  toggleResolvers[0](jsonResponse({ ok: true, changed: true, applied: { entryId: report.plugins[0].entryId, name: 'dsh-ops', disabled: true }, report }))
  await tick(30)
  assert.ok(findOne(inst.tree, (node) => node.props && node.props.className === 'ps-busybar'), '旧操作 A 晚归绝不能抹掉操作 B 的 busy 锁与状态条')

  // 操作 B 正常返回后释放 busy 锁
  toggleResolvers[1](jsonResponse({ ok: true, changed: true, applied: { entryId: report.plugins[1].entryId, name: 'dsh-rc-risk', disabled: true }, report }))
  await tick(30)
  assert.equal(findAll(inst.tree, (node) => node.props && node.props.className === 'ps-busybar').length, 0, '操作 B 完成后正常释放 busy 锁')
})

test('client.js: 写操作失败进入「操作结果待确认」时只渲染一个「重新体检」按钮', async (t) => {
  const report = createUpgradeReport(new Date().toISOString(), { canDirectUpgrade: true })
  const loaded = loadClient({
    storageMap: new Map([[STORAGE_KEY, JSON.stringify(report)]]),
    quickCheckInstant: true,
    fetchImpl: async (url) => {
      if (url === QUICK_CHECK_URL) return jsonResponse(createQuickCheck({ issueCount: 1, severity: 'error' }))
      if (String(url).indexOf('api/plugin-slim/toggle') === 0) throw new Error('network down')
      return jsonResponse(report)
    },
  })
  const inst = loaded.harness.mount(loaded.PageComponent)
  t.after(() => inst.unmount())
  openView(inst, 'compat')
  const sleepButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '休眠此插件')[0]
  assert.ok(sleepButton)
  sleepButton.props.onClick()
  const confirmButton = findAll(inst.tree, (node) => node.type === 'button' && collectText(node) === '确认休眠')[0]
  if (confirmButton) confirmButton.props.onClick()
  await tick(30)
  const banner = findOne(inst.tree, (node) => node.props && node.props.className === 'ps-banner ps-banner-error')
  assert.ok(banner, '写结果待确认必须渲染报错横幅')
  assert.match(collectText(banner), /操作结果待确认/)
  assert.equal(findAll(banner, (node) => node.type === 'button' && collectText(node) === '重新体检').length, 1, '横幅内必须且只能有一个「重新体检」按钮')
  const recheckBlocks = findAll(inst.tree, (node) => node.props && node.props.className === 'ps-banner-actions' && findAll(node, (child) => child.type === 'button' && collectText(child) === '重新体检').length > 0)
  assert.equal(recheckBlocks.length, 1, '全页只允许一个「重新体检」动作区')
})

