import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = await readFile(join(ROOT, 'client.js'), 'utf8')
const STORAGE_KEY = 'plugin-slim:last-report:v1'
const AUTO_QUICK_CHECK_KEY = 'plugin-slim:auto-quick-check:v1'
const RUNTIME_VERSION_KEY = 'plugin-slim:last-runtime:v1'
const QUICK_CHECK_URL = 'api/plugin-slim/quick-check'
const REPORT_URL = 'api/plugin-slim/report'
const RELEASE_URL = 'api/plugin-slim/check-releases'
const UPGRADE_URL = 'api/plugin-slim/upgrade'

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

  function mount(Component) {
    const inst = {
      hooks: [],
      cursor: 0,
      pendingEffects: [],
      tree: null,
      render() {
        this.cursor = 0
        this.pendingEffects = []
        active = this
        this.tree = Component({})
        active = null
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
function loadClient({ storageMap = new Map(), fetchImpl, quickCheckInstant = false } = {}) {
  const harness = createReactHarness()
  let PageComponent = null
  let IconComponent = null
  const clipboardCalls = []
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
      return setTimeout(fn, quickCheckInstant && delay >= 1000 ? 0 : delay)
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
  }
  sandbox.window = sandbox
  sandbox.localStorage = localStorage
  sandbox.__ModuleLoader__ = {
    load({ factory }) {
      const plugin = factory(() => harness.React)
      plugin.apply({
        slots: {
          inject(slot, cb) {
            cb()
            return () => {}
          },
          register(meta, component) {
            if (meta && meta.name === 'main') PageComponent = component
            if (meta && meta.name === 'sidebar.panellist') IconComponent = component
            return () => {}
          },
        },
      })
    },
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox)
  assert.equal(typeof PageComponent, 'function', 'client.js must register the main Page component')
  assert.equal(typeof IconComponent, 'function', 'client.js must register the sidebar icon component')
  return { harness, PageComponent, IconComponent, storageMap, clipboardCalls }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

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
      assert.equal(url, REPORT_URL)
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

  assert.equal(calls.filter((url) => url === REPORT_URL).length, 1, 'clicking 开始体检 should call /report once')
  assert.ok(storageMap.has(STORAGE_KEY), 'report should be persisted in localStorage')
  const loadedText = collectText(inst.tree)
  assert.match(loadedText, /上次体检：刚刚/)
  assert.match(loadedText, /重新体检/)
  assert.match(loadedText, /dsh-demo-idle/)

  inst.unmount()
  const inst2 = harness.mount(PageComponent)
  t.after(() => inst2.unmount())
  assert.equal(calls.filter((url) => url === REPORT_URL).length, 1, 'reopening panel must not auto-rescan')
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
  assert.match(restoredText, /已扫描 4 个插件/)

  const refreshButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重新体检'))
  assert.equal(refreshButtons.length, 1)
  refreshButtons[0].props.onClick()
  await tick(10)

  assert.equal(calls.filter((url) => url === REPORT_URL).length, 1)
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
  assert.equal(starLink.props.rel, 'noreferrer')
  assert.match(collectText(starLink), /求个 Star/)
  assert.match(collectText(starLink), /喜欢轻装/)

  assert.ok(feedbackLink, 'header should render ps-feedbackbtn link')
  assert.equal(feedbackLink.props.href, 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues')
  assert.equal(feedbackLink.props.target, '_blank')
  assert.equal(feedbackLink.props.rel, 'noreferrer')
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
  assert.equal(calls.filter((url) => url === REPORT_URL).length, 1, 'rapid double-click within 400ms must only fire one request')

  await tick(20)
  shouldFail = false
  const retryButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重试'))
  assert.equal(retryButtons.length, 1)
  retryButtons[0].props.onClick()
  await tick(20)
  assert.equal(calls.filter((url) => url === REPORT_URL).length, 2, 'failed scan must release cooldown so immediate retry succeeds')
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

test('client.js: 核对发布日期 button posts to check-releases, shows loading, then reports the cached count', async (t) => {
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

  const buttons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('核对发布日期'))
  assert.equal(buttons.length, 1, 'header must expose a 核对发布日期 button')
  buttons[0].props.onClick()

  assert.match(collectText(inst.tree), /核对中…/, 'the button must show a loading state while checking')

  await tick(20)
  assert.equal(releaseCalls, 1, 'the button must POST api/plugin-slim/check-releases exactly once')
  const releaseCall = calls.find((call) => call.url === RELEASE_URL)
  assert.equal(releaseCall.options.method, 'POST')
  assert.equal(releaseCall.options.body, JSON.stringify({}))
  assert.match(collectText(inst.tree), /已核对 6 个插件的 npm 发布日期，已永久缓存/)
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

  const root = inst.tree
  assert.equal(root.props.children[0].props.className, 'ps-upgrade', 'the banner must be the first block of the page')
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

  const issueTab = findOne(inst.tree, (node) => node.props && node.props.id === 'ps-tab-issues')
  assert.ok(issueTab, 'the filter bar must expose a 需排查 tab')
  assert.match(collectText(issueTab), /需排查/)
  assert.match(collectText(issueTab), /2/, 'the 需排查 tab must show the anomaly count')
  assert.match(String(issueTab.props.className), /ps-tab-alert/, 'the 需排查 tab must be highlighted when anomalies exist')

  const allText = collectText(inst.tree)
  assert.match(allText, /dsh-demo-ok/)
  assert.match(allText, /dsh-ops/)

  issueTab.props.onClick()
  const filteredText = collectText(inst.tree)
  assert.match(filteredText, /dsh-ops/, 'issue plugins must stay visible')
  assert.match(filteredText, /dsh-rc-risk/)
  assert.doesNotMatch(filteredText, /dsh-demo-ok/, 'healthy plugins must be filtered out by 需排查')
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
  assert.equal(upgradeCall.options.body, JSON.stringify({ entryId: 'demo-ops' }), 'the upgrade request must carry the plugin entryId')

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
  assert.match(tipText, /升级到 DSH 0\.3 后支持面板内直接一键升级/)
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
test('client.js: brand title line shows the panel own version badge and copies the official update command', async (t) => {
  const storageMap = new Map()
  const report = createSampleReport(new Date().toISOString(), 2)
  report.summary.selfVersion = '0.1.10'
  report.summary.selfLatestVersion = '0.2.0'
  report.summary.selfUpdateAvailable = true
  storageMap.set(STORAGE_KEY, JSON.stringify(report))
  // quickCheckInstant must stay off here: it would collapse the 2s restore timer into 0ms.
  const { harness, PageComponent, clipboardCalls } = loadClient({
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
  assert.ok(badge, 'the brand title line must show the panel own version badge')
  assert.equal(collectText(badge), 'v0.1.10')
  assert.match(String(badge.props.title), /轻装自身版本 v0\.1\.10/)
  assert.ok(
    findOne(titleLine, (node) => node.props && node.props.className === 'ps-zerobadge'),
    'the zero-tool badge must stay right next to the version badge',
  )

  const pills = findAll(titleLine, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-selfupdate') !== -1)
  assert.equal(pills.length, 1, 'an available update must render exactly one update pill')
  const pill = pills[0]
  assert.match(collectText(pill), /有新版本 v0\.2\.0/)
  assert.match(String(pill.props.title), /点击复制升级命令，在终端运行即可更新/)

  assert.deepEqual(clipboardCalls, [], 'nothing may be copied without an explicit click')
  pill.props.onClick()
  await tick(5)
  assert.deepEqual(clipboardCalls, ['dsh plugin --profile desktop add dsh-plugin-slim@0.2.0'], 'the update pill must copy the official update command')

  const copiedPill = findOne(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-selfupdate') !== -1)
  assert.match(collectText(copiedPill), /已复制更新命令 ✓/, 'the pill must switch to the copied state in place')
  assert.match(String(copiedPill.props.className), /is-copied/)

  await tick(2100)
  const restoredPill = findOne(inst.tree, (node) => node.type === 'button' && String(node.props.className || '').indexOf('ps-selfupdate') !== -1)
  assert.match(collectText(restoredPill), /有新版本 v0\.2\.0/, 'the pill must go back to its idle label after 2 seconds')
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

