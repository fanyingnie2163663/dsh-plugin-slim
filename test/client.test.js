import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = await readFile(join(ROOT, 'client.js'), 'utf8')
const STORAGE_KEY = 'plugin-slim:last-report:v1'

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

function loadClient({ storageMap = new Map(), fetchImpl }) {
  const harness = createReactHarness()
  let PageComponent = null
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
    console,
    setTimeout,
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
            return () => {}
          },
        },
      })
    },
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox)
  assert.equal(typeof PageComponent, 'function', 'client.js must register the main Page component')
  return { harness, PageComponent, storageMap }
}

test('client.js: first open does not auto-scan; manual click scans, caches, and shows elapsed time', async () => {
  const storageMap = new Map()
  let fetchCalls = 0
  const nowIso = new Date().toISOString()
  const { harness, PageComponent } = loadClient({
    storageMap,
    fetchImpl: async (url) => {
      fetchCalls += 1
      assert.equal(url, 'api/plugin-slim/report')
      return {
        ok: true,
        status: 200,
        json: async () => createSampleReport(nowIso, 3),
      }
    },
  })

  const inst = harness.mount(PageComponent)
  assert.equal(fetchCalls, 0, 'first open must not automatically call /report')
  const idleText = collectText(inst.tree)
  assert.match(idleText, /按需体检/)
  assert.match(idleText, /开始体检/)

  // Click the primary "开始体检" button.
  const startButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('开始体检'))
  assert.ok(startButtons.length >= 1, 'should render 开始体检 button')
  startButtons[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(fetchCalls, 1, 'clicking 开始体检 should call /report once')
  assert.ok(storageMap.has(STORAGE_KEY), 'report should be persisted in localStorage')
  const loadedText = collectText(inst.tree)
  assert.match(loadedText, /上次体检：刚刚/)
  assert.match(loadedText, /重新体检/)
  assert.match(loadedText, /dsh-demo-idle/)

  // Unmount and remount in same session: must reuse cached report without fetching.
  inst.unmount()
  const inst2 = harness.mount(PageComponent)
  assert.equal(fetchCalls, 1, 'reopening panel must not auto-rescan')
  assert.match(collectText(inst2.tree), /dsh-demo-idle/)
  inst2.unmount()
})

test('client.js: fresh reload restores report from localStorage and shows elapsed minutes until manual rescan', async () => {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000 - 5000).toISOString()
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createSampleReport(fiveMinutesAgo, 4))],
  ])
  let fetchCalls = 0
  const { harness, PageComponent } = loadClient({
    storageMap,
    fetchImpl: async () => {
      fetchCalls += 1
      return {
        ok: true,
        status: 200,
        json: async () => createSampleReport(new Date().toISOString(), 7),
      }
    },
  })

  const inst = harness.mount(PageComponent)
  assert.equal(fetchCalls, 0, 'reopen from localStorage must not auto-rescan')
  const restoredText = collectText(inst.tree)
  assert.match(restoredText, /上次体检：5 分钟前/)
  assert.match(restoredText, /已扫描 4 个插件/)

  // Manual click on "重新体检" triggers a fresh scan and updates the cache.
  const refreshButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重新体检'))
  assert.equal(refreshButtons.length, 1)
  refreshButtons[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(fetchCalls, 1)
  const refreshedText = collectText(inst.tree)
  assert.match(refreshedText, /上次体检：刚刚/)
  assert.match(refreshedText, /已扫描 7 个插件/)
  const stored = JSON.parse(storageMap.get(STORAGE_KEY))
  assert.equal(stored.summary.totalPlugins, 7)
  inst.unmount()
})

test('client.js: idle screen has single 开始体检 CTA and safe GitHub Star/Feedback links', () => {
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    fetchImpl: async () => {
      throw new Error('should not fetch on idle mount')
    },
  })

  const inst = harness.mount(PageComponent)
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
  inst.unmount()
})

test('client.js: search input debounces filtering by 180ms and clears immediately on 清空搜索', async () => {
  const storageMap = new Map([
    [STORAGE_KEY, JSON.stringify(createSampleReport(new Date().toISOString(), 2))],
  ])
  const { harness, PageComponent } = loadClient({
    storageMap,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => createSampleReport(new Date().toISOString(), 2) }),
  })

  const inst = harness.mount(PageComponent)
  assert.match(collectText(inst.tree), /dsh-demo-idle/)

  const searchInputs = findAll(inst.tree, (node) => node.type === 'input' && node.props && node.props.type === 'search')
  assert.equal(searchInputs.length, 1)

  // Type a non-matching query: plugin list must NOT filter immediately before 180ms.
  searchInputs[0].props.onChange({ target: { value: 'no-such-plugin' } })
  assert.match(collectText(inst.tree), /dsh-demo-idle/, 'list should stay unfiltered during 180ms debounce window')

  // Wait past 180ms debounce window: unified empty state appears with 清空搜索 action.
  await new Promise((resolve) => setTimeout(resolve, 220))
  const emptyText = collectText(inst.tree)
  assert.match(emptyText, /没找到和「no-such-plugin」匹配的插件/)
  const clearButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('清空搜索'))
  assert.equal(clearButtons.length, 1)

  // Clicking 清空搜索 restores the list immediately (no 180ms delay).
  clearButtons[0].props.onClick()
  assert.match(collectText(inst.tree), /dsh-demo-idle/, '清空搜索 should restore list synchronously')
  inst.unmount()
})

test('client.js: scan button 400ms cooldown blocks rapid double-clicks and resets on failure', async () => {
  let fetchCalls = 0
  let shouldFail = true
  const { harness, PageComponent } = loadClient({
    storageMap: new Map(),
    fetchImpl: async () => {
      fetchCalls += 1
      if (shouldFail) throw new Error('network down')
      return {
        ok: true,
        status: 200,
        json: async () => createSampleReport(new Date().toISOString(), 2),
      }
    },
  })

  const inst = harness.mount(PageComponent)
  const startButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('开始体检'))
  assert.equal(startButtons.length, 1)

  // Rapid double-click within 400ms triggers only 1 request.
  startButtons[0].props.onClick()
  startButtons[0].props.onClick()
  assert.equal(fetchCalls, 1, 'rapid double-click within 400ms must only fire one request')

  // Wait for the failed promise to settle: cooldown resets so Retry works immediately.
  await new Promise((resolve) => setTimeout(resolve, 20))
  shouldFail = false
  const retryButtons = findAll(inst.tree, (node) => node.type === 'button' && collectText(node).includes('重试'))
  assert.equal(retryButtons.length, 1)
  retryButtons[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fetchCalls, 2, 'failed scan must release cooldown so immediate retry succeeds')
  assert.match(collectText(inst.tree), /dsh-demo-idle/)
  inst.unmount()
})
