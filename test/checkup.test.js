import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { attributeTools, packageSegments } from '../lib/attribution.js'
import { buildCheckupReport } from '../lib/checkup.js'
import { createHostAdapter } from '../lib/host.js'

const STATUS_ORDER = ['idle-heavy', 'heavy-unknown', 'active-heavy', 'sleeping', 'zero-burden', 'protected']

async function writeFixture(root, relativePath, content) {
  const target = join(root, ...relativePath.split('/'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

/** Build a fake profile with installed plugin packages (real files, real scan). */
async function makeProfile() {
  const root = await mkdtemp(join(tmpdir(), 'slim-checkup-'))
  await writeFixture(root, 'node_modules/dsh-demo-heavy-idle/package.json', JSON.stringify({ name: 'dsh-demo-heavy-idle', version: '1.2.0', description: '演示吃灰插件' }))
  await writeFixture(root, 'node_modules/dsh-demo-heavy-idle/index.js', "registerTool({ name: 'demo_search_all', description: '检索外部数据库记录' })\n")
  // test/ and nested node_modules/ are never scanned.
  await writeFixture(root, 'node_modules/dsh-demo-heavy-idle/test/leak.js', "registerTool({ name: 'hidden_tool' })\n")
  await writeFixture(root, 'node_modules/dsh-demo-heavy-idle/node_modules/evil/index.js', "registerTool({ name: 'nested_tool' })\n")
  await writeFixture(root, 'node_modules/dsh-demo-active/index.js', "defineTool({ name: 'demo_translate' })\n")
  await writeFixture(root, 'node_modules/pkg-zero/index.js', "defineTool({ name: 'demo_deferred_only', deferLoading: true })\n")
  await writeFixture(root, 'node_modules/pkg-one/index.js', "defineTool({ name: 'demo_shared' })\n")
  await writeFixture(root, 'node_modules/pkg-two/index.js', "defineTool({ name: 'demo_shared' })\n")
  return root
}

function makeEntries() {
  return [
    { entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', source: 'npm', enabled: true, version: '1.2.0', description: '演示吃灰插件' },
    { entryId: 'demo-active', name: 'dsh-demo-active', source: 'npm', enabled: true },
    { entryId: 'demo-zero', name: 'pkg-zero', source: 'npm', enabled: true },
    { entryId: 'demo-sleeping', name: 'dsh-demo-sleeping', source: 'npm', enabled: false },
    { entryId: 'demo-protected', name: '@deepseek-ai/dsh-web-ui', source: 'npm', enabled: true },
    { entryId: 'demo-expression', name: 'dsh-demo-expression', source: 'npm', enabled: true, expressionManaged: true },
    { entryId: 'demo-shared-one', name: 'pkg-one', source: 'npm', enabled: true },
    { entryId: 'demo-shared-two', name: 'pkg-two', source: 'npm', enabled: true },
  ]
}

function makeTools() {
  return [
    { name: 'demo_search_all', description: '检索外部数据库记录', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
    { name: 'demo_translate', description: '翻译文本', parameters: { type: 'object' } },
    { name: 'demo_deferred_only', description: '延迟加载工具', deferLoading: true },
    { name: 'demo_shared', description: '共享工具', parameters: { type: 'object' } },
    { name: 'builtin_read_file', description: '读取文件', parameters: { type: 'object' } },
    { name: 'system_tool', description: '未归因工具' },
    { name: 'hidden_tool', description: '测试目录工具' },
    { name: 'nested_tool', description: '嵌套依赖工具' },
  ]
}

function makeUsage() {
  return {
    unknown: false,
    byTool: new Map([
      ['demo_translate', { count: 5, lastUsedAt: '2026-12-06T18:00:00.000Z' }],
      ['builtin_read_file', { count: 120, lastUsedAt: '2026-12-06T18:00:00.000Z' }],
    ]),
  }
}

test('buildCheckupReport: classifies the six statuses and merges attributed tools', async () => {
  const profilePath = await makeProfile()
  try {
    const report = await buildCheckupReport({
      entries: makeEntries(),
      tools: makeTools(),
      usage: makeUsage(),
      patchPath: join(profilePath, 'cordis.patch.yml'),
      patchWritable: true,
      now: new Date('2026-12-07T03:00:00.000Z'),
      profilePath,
    })
    assert.equal(report.generatedAt, '2026-12-07T03:00:00.000Z')
    assert.equal(report.summary.totalPlugins, 8)
    assert.equal(report.summary.usageKnown, true)
    assert.equal(report.summary.patchWritable, true)

    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('demo-heavy-idle').status, 'idle-heavy')
    assert.equal(byId.get('demo-heavy-idle').version, '1.2.0')
    assert.equal(byId.get('demo-heavy-idle').description, '演示吃灰插件')
    assert.equal(byId.get('demo-heavy-idle').alwaysLoadedTools, 1)
    assert.equal(byId.get('demo-heavy-idle').used30d, 0)
    assert.equal(byId.get('demo-active').status, 'active-heavy')
    assert.equal(byId.get('demo-active').used30d, 5)
    assert.equal(byId.get('demo-zero').status, 'zero-burden')
    assert.equal(byId.get('demo-zero').alwaysLoadedTools, 0)
    assert.equal(byId.get('demo-zero').deferredTools, 1)
    assert.equal(byId.get('demo-sleeping').status, 'sleeping')
    assert.equal(byId.get('demo-protected').status, 'protected')
    assert.equal(byId.get('demo-protected').protectReason.length > 0, true)
    assert.equal(byId.get('demo-expression').status, 'protected')
    assert.equal(byId.get('demo-expression').expressionManaged, true)
    assert.equal(byId.get('demo-expression').canToggle, false)
    assert.equal(byId.get('demo-shared-one').status, 'idle-heavy')
    assert.equal(byId.get('demo-shared-two').status, 'idle-heavy')
    assert.equal(byId.get('demo-shared-one').tools[0].name, 'demo_shared')
    assert.equal(byId.get('demo-shared-two').tools[0].name, 'demo_shared')

    // Ordering: contract group order, burden groups by alwaysLoadedChars desc.
    const groups = report.plugins.map((plugin) => STATUS_ORDER.indexOf(plugin.status))
    for (let index = 1; index < groups.length; index += 1) assert.ok(groups[index] >= groups[index - 1])
    for (const status of ['idle-heavy', 'heavy-unknown', 'active-heavy']) {
      const chars = report.plugins.filter((plugin) => plugin.status === status).map((plugin) => plugin.alwaysLoadedChars)
      for (let index = 1; index < chars.length; index += 1) assert.ok(chars[index] <= chars[index - 1])
    }

    // summary总账按去重后的全局工具表：一个工具被两个插件注册只计一次。
    assert.equal(report.summary.alwaysLoadedTools, 7)
    assert.equal(report.summary.deferredTools, 1)
    const perPluginTools = report.plugins.reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0)
    assert.equal(perPluginTools, 4)
    // idleHeavy aggregates deduplicate shared tools, so the reducible ratio can
    // never exceed 100% even when one tool belongs to two idle-heavy plugins.
    const toolRows = new Map()
    const idleToolNames = new Set()
    for (const plugin of report.plugins) {
      for (const tool of plugin.tools) {
        if (!toolRows.has(tool.name)) toolRows.set(tool.name, tool)
      }
      if (plugin.status !== 'idle-heavy') continue
      for (const tool of plugin.tools) {
        if (tool.deferred !== true) idleToolNames.add(tool.name)
      }
    }
    let idleHeavyChars = 0
    let idleHeavyTokens = 0
    for (const name of idleToolNames) {
      const tool = toolRows.get(name)
      if (tool === undefined || tool.deferred === true) continue
      idleHeavyChars += tool.chars
      idleHeavyTokens += tool.estimatedTokens
    }
    assert.equal(report.summary.idleHeavyTools, idleToolNames.size)
    assert.equal(report.summary.idleHeavyChars, idleHeavyChars)
    assert.equal(report.summary.idleHeavyTokens, idleHeavyTokens)
    assert.equal(report.summary.reduciblePercent, Math.round((idleHeavyChars / report.summary.alwaysLoadedChars) * 100))
    assert.ok(report.summary.reduciblePercent <= 100)
    assert.ok(report.summary.idleHeavyTools <= report.summary.alwaysLoadedTools)
    const perPluginIdleTools = report.plugins
      .filter((plugin) => plugin.status === 'idle-heavy')
      .reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0)
    assert.ok(perPluginIdleTools > report.summary.idleHeavyTools, 'shared idle tool must be deduplicated in the summary')

    // 测试目录 / 嵌套 node_modules 中的工具名不得被归因。
    const unattributedNames = report.unattributedTools.map((tool) => tool.name).sort()
    assert.deepEqual(unattributedNames, ['builtin_read_file', 'hidden_tool', 'nested_tool', 'system_tool'])
    const builtin = report.unattributedTools.find((tool) => tool.name === 'builtin_read_file')
    assert.equal(builtin.used30d, 120)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: usage unknown never becomes 0 and never yields idle-heavy', async () => {
  const profilePath = await makeProfile()
  try {
    const report = await buildCheckupReport({
      entries: makeEntries(),
      tools: makeTools(),
      usage: { unknown: true, byTool: new Map() },
      patchPath: join(profilePath, 'cordis.patch.yml'),
      patchWritable: false,
      now: new Date('2026-12-07T03:00:00.000Z'),
      profilePath,
    })
    assert.equal(report.summary.usageKnown, false)
    assert.equal(report.summary.idleHeavyPlugins, 0)
    assert.equal(report.summary.idleHeavyTools, 0)
    assert.equal(report.summary.idleHeavyChars, 0)
    assert.equal(report.summary.idleHeavyTokens, 0)
    assert.equal(report.summary.reduciblePercent, 0)
    assert.equal(report.plugins.some((plugin) => plugin.status === 'idle-heavy'), false)
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('demo-heavy-idle').status, 'heavy-unknown')
    assert.equal(byId.get('demo-heavy-idle').used30d, null)
    assert.equal(byId.get('demo-heavy-idle').tools[0].used30d, null)
    assert.equal(byId.get('demo-active').status, 'heavy-unknown')
    assert.equal(byId.get('demo-active').used30d, null)
    assert.equal(report.unattributedTools.every((tool) => tool.used30d === null), true)
    assert.equal(report.warnings.some((warning) => warning.includes('用量') && warning.includes('未知')), true)
    assert.equal(report.summary.patchWritable, false)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: latestSnapshot is normalized and null when absent', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    patchPath: null,
    patchWritable: false,
    now: new Date('2026-12-07T03:00:00.000Z'),
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
  }
  const empty = await buildCheckupReport(base)
  assert.equal(empty.latestSnapshot, null)
  assert.equal(empty.summary.totalPlugins, 0)
  assert.equal(empty.summary.patchPath, null)

  const withSnapshot = await buildCheckupReport({
    ...base,
    latestSnapshot: {
      id: 'snap-2026-12-07T03-02-00-000Z-9a8b7c',
      createdAt: '2026-12-07T03:02:00.000Z',
      changes: [{ entryId: 'a' }, { entryId: 'b' }],
      summary: '批量休眠 2 个插件',
      restored: false,
      previousContent: 'secret-previous-bytes',
    },
  })
  assert.deepEqual(withSnapshot.latestSnapshot, {
    id: 'snap-2026-12-07T03-02-00-000Z-9a8b7c',
    createdAt: '2026-12-07T03:02:00.000Z',
    count: 2,
    summary: '批量休眠 2 个插件',
    externalModified: false,
  })

  // An external edit since the snapshot write is surfaced, never hidden.
  const modified = await buildCheckupReport({
    ...base,
    latestSnapshot: { id: 'snap-external', createdAt: '2026-12-07T03:02:00.000Z', changes: [], summary: '' },
    latestSnapshotExternalModified: true,
  })
  assert.equal(modified.latestSnapshot.externalModified, true)
})

test('buildCheckupReport: an unresolved host base row is protected, never idle-heavy', async () => {
  const report = await buildCheckupReport({
    entries: [{ entryId: 'webserver', name: 'webserver', enabled: true, unresolvedName: true }],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  assert.equal(report.plugins[0].status, 'protected')
  assert.equal(report.plugins[0].canToggle, false)
  assert.match(report.plugins[0].protectReason, /宿主基础行/)
  assert.equal(report.summary.idleHeavyPlugins, 0)
})

test('buildCheckupReport: a tool with a preset owner is attributed without a disk scan', async () => {
  const report = await buildCheckupReport({
    entries: [{ entryId: 'owned', name: 'dsh-owned', source: 'npm', enabled: true }],
    tools: [{ name: 'owned_tool', description: 'x', owner: 'dsh-owned' }],
    usage: { unknown: false, byTool: new Map([['owned_tool', { count: 3, lastUsedAt: '2026-12-06T00:00:00.000Z' }]]) },
    profilePath: '',
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  assert.equal(report.plugins[0].status, 'active-heavy')
  assert.equal(report.plugins[0].used30d, 3)
  assert.equal(report.plugins[0].tools[0].name, 'owned_tool')
  assert.equal(report.unattributedTools.length, 0)
})

test('attributeTools: only quoted name literals at a registration anchor count', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-attribution-'))
  try {
    // Negative, no leading comment: these lines are read verbatim (comment
    // stripping must not wipe real code) and still must not attribute.
    await writeFixture(root, 'node_modules/pkg-ui-plain/index.js', [
      "fetch('/api/data')",
      'const read = 1',
      "const label = 'search'",
      'const table = { fetch: 1 }',
      'export function mount() { return read }',
      '',
    ].join('\n'))
    // Negative: same content preceded by a line comment.
    await writeFixture(root, 'node_modules/pkg-ui/index.js', [
      "// registerTool({ name: 'fetch' })",
      'const read = 1',
      "fetch('/api/data')",
      "const label = 'search'",
      'const table = { fetch: 1 }',
      'export function mount() { return read }',
      '',
    ].join('\n'))
    await writeFixture(root, 'node_modules/pkg-comment/index.js', [
      "// defineTool({ name: 'fetch' })",
      "/* register('read', {}) */",
      '',
    ].join('\n'))
    // Positive: object argument, first argument, wrapper alias.
    await writeFixture(root, 'node_modules/pkg-real/index.js', "defineTool({ name: 'fetch', description: 'fetch tool' })\n")
    await writeFixture(root, 'node_modules/pkg-firstarg/index.js', "tools.register('search', { description: 'search tool' })\n")
    await writeFixture(root, 'node_modules/pkg-wrapper/index.js', [
      'const registerSafe = (definition) => tools.register(definition)',
      "registerSafe({ name: 'read', description: 'read tool' })",
      '',
    ].join('\n'))
    // Positive: real registration AFTER leading // and /* block */ comments.
    // The old double-escaped stripComments turned every char after a // into a
    // space, so this case is the regression lock for that P0.
    await writeFixture(root, 'node_modules/pkg-after-comment/index.js', [
      '// header comment before the real registration',
      '/* block',
      '   comment */',
      "defineTool({ name: 'after-comment', description: 'registered after comments' })",
      '',
    ].join('\n'))
    // Positive: multi-line call whose first argument is the name literal.
    await writeFixture(root, 'node_modules/pkg-multiline/index.js', [
      'tools.register(',
      "  'multiline',",
      "  { description: 'multi line first argument' },",
      ')',
      '',
    ].join('\n'))
    // Positive: multi-line defineTool object with name on its own line.
    await writeFixture(root, 'node_modules/pkg-multiline-object/index.js', [
      'defineTool({',
      "  name: 'multi-object',",
      "  description: 'name on the next line',",
      '})',
      '',
    ].join('\n'))

    const tools = ['fetch', 'read', 'search', 'after-comment', 'multiline', 'multi-object'].map((name) => ({ name, description: name }))
    const pluginNames = [
      'pkg-ui-plain',
      'pkg-ui',
      'pkg-comment',
      'pkg-real',
      'pkg-firstarg',
      'pkg-wrapper',
      'pkg-after-comment',
      'pkg-multiline',
      'pkg-multiline-object',
    ]
    const plugins = pluginNames.map((name) => ({ entryId: name, name }))
    const result = await attributeTools({ tools, plugins, profilePath: root })

    assert.deepEqual(result.byTool.get('fetch'), ['pkg-real'])
    assert.deepEqual(result.byTool.get('search'), ['pkg-firstarg'])
    assert.deepEqual(result.byTool.get('read'), ['pkg-wrapper'])
    // A wrapper alias still attributes the tool, but only at heuristic confidence.
    assert.equal(result.byPlugin.get('pkg-wrapper')[0].attributionConfidence, 'heuristic')
    assert.equal(result.byPlugin.get('pkg-firstarg')[0].attributionConfidence, 'exact')
    // Registration after leading comments is still detected.
    assert.deepEqual(result.byTool.get('after-comment'), ['pkg-after-comment'])
    // Multi-line call / multi-line object spellings are still detected.
    assert.deepEqual(result.byTool.get('multiline'), ['pkg-multiline'])
    assert.deepEqual(result.byTool.get('multi-object'), ['pkg-multiline-object'])
    // Pure UI plugins are never attributed, with or without leading comments.
    assert.deepEqual(result.byPlugin.get('pkg-ui-plain'), [])
    assert.deepEqual(result.byPlugin.get('pkg-ui'), [])
    assert.deepEqual(result.byPlugin.get('pkg-comment'), [])
    assert.equal(result.unattributed.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('packageSegments: subpath exports resolve to the package root and traversal stays rejected', () => {
  assert.deepEqual(packageSegments('@deepseek-ai/dsh-plugin-manager/tools'), ['@deepseek-ai', 'dsh-plugin-manager'])
  assert.deepEqual(packageSegments('@deepseek-ai/dsh-web-app/startup'), ['@deepseek-ai', 'dsh-web-app'])
  assert.deepEqual(packageSegments('dsh-demo/tools'), ['dsh-demo'])
  assert.deepEqual(packageSegments('@scope/pkg'), ['@scope', 'pkg'])
  assert.deepEqual(packageSegments('pkg'), ['pkg'])
  for (const name of ['@scope/pkg/../evil', 'pkg/..', 'cordis:include', '../pkg', 'pkg\\sub', '/pkg', 'pkg//sub', '@scope', '']) {
    assert.equal(packageSegments(name), null, JSON.stringify(name))
  }
})

test('attributeTools: cordis virtual rows and unresolved host base rows are skipped silently', async () => {
  const result = await attributeTools({
    tools: [],
    plugins: [
      { entryId: 'include', name: 'cordis:include', enabled: true },
      { entryId: 'include:tool-plugin-manager', name: 'include:tool-plugin-manager', enabled: true, unresolvedName: true },
      { entryId: 'include:web-startup', name: 'include:web-startup', enabled: true, unresolvedName: true },
    ],
    profilePath: '',
  })
  assert.deepEqual(result.warnings, [])
  assert.equal(result.byPlugin.size, 0)
  assert.deepEqual(result.tools, [])
  assert.deepEqual(result.unattributed, [])
})

test('buildCheckupReport: configured state is separate from runtime state (pendingRestart)', async () => {
  const base = {
    entries: [
      { entryId: 'awake', name: 'dsh-awake', enabled: true },
      { entryId: 'slept', name: 'dsh-slept', enabled: false },
      { entryId: 'core', name: '@deepseek-ai/dsh-web-ui', enabled: true },
    ],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
  }
  // The file says "sleep all three"; the running session has applied only the
  // second one (it was already sleeping), so the other two need a restart.
  const configuredDisabled = new Map([
    ['awake', true],
    ['slept', true],
    ['core', true],
  ])
  const report = await buildCheckupReport({ ...base, configuredDisabled })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('awake').enabled, true)
  assert.equal(byId.get('awake').configuredEnabled, false)
  assert.equal(byId.get('awake').pendingRestart, true)
  assert.equal(byId.get('slept').enabled, false)
  assert.equal(byId.get('slept').configuredEnabled, false)
  assert.equal(byId.get('slept').pendingRestart, false)
  assert.equal(byId.get('core').pendingRestart, true)
  // Only manageable plugins count; a protected host row never inflates the badge.
  assert.equal(report.summary.pendingRestartPlugins, 1)

  // No configured map (unreadable/absent patch file): mirror the runtime state.
  const plain = await buildCheckupReport(base)
  assert.equal(plain.plugins.every((plugin) => plugin.configuredEnabled === plugin.enabled), true)
  assert.equal(plain.plugins.every((plugin) => plugin.pendingRestart === false), true)
  assert.equal(plain.summary.pendingRestartPlugins, 0)

  // Expression-managed rows simply have no configured boolean entry.
  const expression = await buildCheckupReport({
    ...base,
    configuredDisabled: { slept: true },
  })
  assert.equal(expression.plugins.find((plugin) => plugin.entryId === 'awake').pendingRestart, false)
  assert.equal(expression.summary.pendingRestartPlugins, 0)
})

test('buildCheckupReport: degraded reads make dataComplete false with readable reasons', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
  }
  const complete = await buildCheckupReport(base)
  assert.equal(complete.summary.dataComplete, true)
  assert.deepEqual(complete.summary.degradedReasons, [])
  assert.equal(complete.summary.usageTruncated, false)
  assert.equal(complete.summary.usageWindowLabel, '近 30 天')
  assert.equal(complete.summary.snapshotsDir, null)
  assert.equal(complete.summary.maxSnapshots, 20)

  const entriesDegraded = await buildCheckupReport({ ...base, diagnostics: { entriesDegraded: true } })
  assert.equal(entriesDegraded.summary.dataComplete, false)
  assert.deepEqual(entriesDegraded.summary.degradedReasons, ['未能读取完整插件列表，统计结果可能偏低'])

  const toolsDegraded = await buildCheckupReport({ ...base, diagnostics: { toolsDegraded: true } })
  assert.equal(toolsDegraded.summary.dataComplete, false)
  assert.deepEqual(toolsDegraded.summary.degradedReasons, ['未能读取完整工具列表，统计结果可能偏低'])

  const usageUnknown = await buildCheckupReport({ ...base, usage: { unknown: true, byTool: new Map() } })
  assert.equal(usageUnknown.summary.dataComplete, false)
  assert.deepEqual(usageUnknown.summary.degradedReasons, ['未能读取历史会话调用记录，用量按未知处理'])

  // A pure session-count cap is not a read failure: the data is complete, only
  // the honesty label of the usage window changes.
  const truncated = await buildCheckupReport({ ...base, diagnostics: { usageTruncated: true } })
  assert.equal(truncated.summary.dataComplete, true)
  assert.equal(truncated.summary.usageTruncated, true)
  assert.equal(truncated.summary.usageWindowLabel, '最近 100 次会话')
  assert.deepEqual(truncated.summary.degradedReasons, [])

  const withDirs = await buildCheckupReport({ ...base, snapshotsDir: '/tmp/slim/snapshots', maxSnapshots: 20 })
  assert.equal(withDirs.summary.snapshotsDir, '/tmp/slim/snapshots')
})

test('buildCheckupReport: protected/unattributed always-loaded aggregates keep the global account honest', async () => {
  const tools = [
    { name: 'core_tool', description: '受保护常驻工具', parameters: { type: 'object' } },
    { name: 'core_deferred', description: '受保护延迟工具', deferLoading: true },
    { name: 'slim_tool', description: '可管理常驻工具', parameters: { type: 'object' } },
    { name: 'orphan_tool', description: '未归因常驻工具', parameters: { type: 'object' } },
    { name: 'orphan_deferred', description: '未归因延迟工具', deferLoading: true },
  ]
  const entries = [
    { entryId: 'core', name: '@deepseek-ai/dsh-web-ui', enabled: true },
    { entryId: 'slim', name: 'dsh-slim-demo', enabled: true },
  ]
  const byPlugin = new Map([
    ['core', [tools[0], tools[1]]],
    ['slim', [tools[2]]],
  ])
  const byTool = new Map([
    ['core_tool', ['core']],
    ['core_deferred', ['core']],
    ['slim_tool', ['slim']],
  ])
  const report = await buildCheckupReport({
    entries,
    tools,
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin, byTool, warnings: [] },
  })
  const core = report.plugins.find((plugin) => plugin.entryId === 'core')
  const slim = report.plugins.find((plugin) => plugin.entryId === 'slim')
  assert.equal(core.protected, true)
  assert.equal(core.alwaysLoadedTools, 1)
  assert.equal(core.deferredTools, 1)
  assert.equal(report.summary.protectedAlwaysLoadedTools, 1)
  assert.equal(report.summary.protectedAlwaysLoadedTokens, core.alwaysLoadedTokens)
  assert.equal(report.summary.unattributedAlwaysLoadedTools, 1)
  assert.equal(
    report.summary.unattributedAlwaysLoadedTokens,
    report.unattributedTools.find((tool) => tool.name === 'orphan_tool').estimatedTokens,
  )
  // Deferred tools never enter a footprint aggregate.
  assert.equal(
    report.unattributedTools.filter((tool) => tool.deferred !== true).map((tool) => tool.name).sort().join(','),
    'orphan_tool',
  )
  // Without shared tools: manageable rows + protected + unattributed === global
  // deduplicated account. With a shared tool the per-plugin sum exceeds the
  // global account by design (documented in checkup.js, not a bug).
  const manageable = report.plugins
    .filter((plugin) => plugin.protected !== true)
    .reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0)
  assert.equal(
    manageable + report.summary.protectedAlwaysLoadedTools + report.summary.unattributedAlwaysLoadedTools,
    report.summary.alwaysLoadedTools,
  )
  assert.equal(manageable, slim.alwaysLoadedTools)
  assert.equal(report.summary.alwaysLoadedTools, 3)
})

test('buildCheckupReport: a sleeping plugin with no live tools shows its last known footprint only', async () => {
  const footprint = { alwaysLoadedTools: 2, deferredTools: 1, alwaysLoadedChars: 900, alwaysLoadedTokens: 225 }
  const entries = [
    { entryId: 'slept', name: 'dsh-slept', enabled: false },
    { entryId: 'slept-live', name: 'dsh-slept-live', enabled: false },
    { entryId: 'awake', name: 'dsh-awake', enabled: true },
  ]
  const tools = [
    { name: 'slept_live_tool', description: '休眠但仍有运行时工具', parameters: { type: 'object' } },
  ]
  const byPlugin = new Map([
    ['slept', []],
    ['slept-live', [tools[0]]],
    ['awake', []],
  ])
  const byTool = new Map([['slept_live_tool', ['awake']]])
  const report = await buildCheckupReport({
    entries,
    tools,
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin, byTool, warnings: [] },
    lastKnownFootprints: new Map([
      ['slept', footprint],
      ['slept-live', footprint],
      ['awake', footprint],
    ]),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('slept').status, 'sleeping')
  assert.equal(byId.get('slept').tools.length, 0)
  assert.deepEqual(byId.get('slept').lastKnownFootprint, footprint)
  // Never counted into the live account.
  assert.equal(byId.get('slept').alwaysLoadedTools, 0)
  assert.equal(byId.get('slept').alwaysLoadedTokens, 0)
  // The global account counts only the one live tool: the remembered footprint
  // of the sleeping plugin adds nothing.
  assert.equal(report.summary.alwaysLoadedTools, 1)
  // A sleeping plugin that still has runtime tools keeps null (live truth wins).
  assert.equal(byId.get('slept-live').lastKnownFootprint, null)
  // A live plugin never shows a memory.
  assert.equal(byId.get('awake').lastKnownFootprint, null)

  const withoutRecord = await buildCheckupReport({
    entries,
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
  })
  assert.equal(withoutRecord.plugins.find((plugin) => plugin.entryId === 'slept').lastKnownFootprint, null)
})

test('buildCheckupReport: a corrupt footprint record degrades to null instead of junk numbers', async () => {
  const report = await buildCheckupReport({
    entries: [{ entryId: 'slept', name: 'dsh-slept', enabled: false }],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    lastKnownFootprints: new Map([['slept', { alwaysLoadedTools: 'two', deferredTools: 1, alwaysLoadedChars: 1, alwaysLoadedTokens: 1 }]]),
  })
  assert.equal(report.plugins[0].status, 'sleeping')
  assert.equal(report.plugins[0].lastKnownFootprint, null)
})

test('buildCheckupReport: two protected plugins sharing one tool are counted once', async () => {
  const shared = { name: 'shared_core_tool', description: '两个核心组件共用的常驻工具', parameters: { type: 'object' } }
  const sharedDeferred = { name: 'shared_core_deferred', description: '共用的延迟工具', deferLoading: true }
  const entries = [
    { entryId: 'core-a', name: 'dsh-core-a', enabled: true, protected: true },
    { entryId: 'core-b', name: 'dsh-core-b', enabled: true, protected: true },
  ]
  const byPlugin = new Map([
    ['core-a', [shared, sharedDeferred]],
    ['core-b', [shared, sharedDeferred]],
  ])
  const byTool = new Map([
    ['shared_core_tool', ['core-a', 'core-b']],
    ['shared_core_deferred', ['core-a', 'core-b']],
  ])
  const report = await buildCheckupReport({
    entries,
    tools: [shared, sharedDeferred],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin, byTool, warnings: [] },
  })
  assert.equal(report.summary.protectedPlugins, 2)
  // Per-plugin rows stay un-deduplicated (the existing plugin-row contract) ...
  assert.equal(
    report.plugins.reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0),
    2,
  )
  // ... but the summary aggregate dedupes by tool name from the global table,
  // exactly like idleHeavy, so one shared tool is counted once.
  const once = report.plugins[0].tools.find((tool) => tool.name === 'shared_core_tool')
  assert.equal(report.summary.protectedAlwaysLoadedTools, 1)
  assert.equal(report.summary.protectedAlwaysLoadedTokens, once.estimatedTokens)
  // Deferred tools never enter a footprint aggregate, and with no other
  // always-loaded tools the protected share equals the global account.
  assert.equal(report.summary.protectedAlwaysLoadedTools, report.summary.alwaysLoadedTools)
  assert.equal(report.summary.unattributedAlwaysLoadedTools, 0)
})

test('attribution confidence: exact non-first property matches idle-heavy; heuristic fallback does not', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-confidence-'))
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-desc-first/index.js',
      [
        'defineTool({',
        "  description: 'desc comes first',",
        "  parameters: { type: 'object', properties: { q: { type: 'string' } } },",
        "  name: 'desc_first_tool',",
        '})',
        '',
      ].join('\n'),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-heuristic/index.js',
      [
        "const spec = { name: 'loose_tool', description: 'proximity fallback only' }",
        'register(otherSpec)',
        '',
      ].join('\n'),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-mixed/index.js',
      [
        "registerTool({ name: 'mixed_exact', description: 'direct registration' })",
        "const extra = { name: 'mixed_heuristic', description: 'fallback' }; defineTool(extra)",
        '',
      ].join('\n'),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-upgraded/a.js',
      "const spec = { name: 'upgraded_tool', description: 'heuristic in first file' }; register(spec)\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-upgraded/b.js',
      "defineTool({ description: 'exact in second file', name: 'upgraded_tool' })\n",
    )

    const entries = [
      { entryId: 'pkg-desc-first', name: 'pkg-desc-first', enabled: true },
      { entryId: 'pkg-heuristic', name: 'pkg-heuristic', enabled: true },
      { entryId: 'pkg-mixed', name: 'pkg-mixed', enabled: true },
      { entryId: 'pkg-upgraded', name: 'pkg-upgraded', enabled: true },
    ]
    const tools = [
      { name: 'desc_first_tool', description: 'desc first', parameters: { type: 'object' } },
      { name: 'loose_tool', description: 'heuristic only', parameters: { type: 'object' } },
      { name: 'mixed_exact', description: 'mixed exact', parameters: { type: 'object' } },
      { name: 'mixed_heuristic', description: 'mixed heuristic', parameters: { type: 'object' } },
      { name: 'upgraded_tool', description: 'upgraded', parameters: { type: 'object' } },
    ]
    const report = await buildCheckupReport({
      entries,
      tools,
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))

    const descFirst = byId.get('pkg-desc-first')
    assert.equal(descFirst.attributionConfidence, 'exact')
    assert.equal(descFirst.status, 'idle-heavy')
    assert.equal(descFirst.tools[0].attributionConfidence, 'exact')

    const heuristic = byId.get('pkg-heuristic')
    assert.equal(heuristic.attributionConfidence, 'heuristic')
    assert.equal(heuristic.used30d, 0)
    assert.equal(heuristic.status, 'heavy-unknown')
    assert.equal(heuristic.tools[0].attributionConfidence, 'heuristic')

    const mixed = byId.get('pkg-mixed')
    // exact + heuristic rows aggregate conservatively to 'mixed': never idle-heavy.
    assert.equal(mixed.attributionConfidence, 'mixed')
    assert.equal(mixed.status, 'heavy-unknown')
    assert.equal(mixed.tools.find((tool) => tool.name === 'mixed_exact').attributionConfidence, 'exact')
    assert.equal(mixed.tools.find((tool) => tool.name === 'mixed_heuristic').attributionConfidence, 'heuristic')

    const upgraded = byId.get('pkg-upgraded')
    assert.equal(upgraded.attributionConfidence, 'exact')
    assert.equal(upgraded.status, 'idle-heavy')
    assert.equal(upgraded.tools[0].attributionConfidence, 'exact')

    // Heuristic/mixed plugins must not enter idle-heavy aggregates: only the two
    // all-exact plugins (pkg-desc-first, pkg-upgraded) stay there.
    assert.equal(report.summary.idleHeavyPlugins, 2)
    assert.equal(report.summary.idleHeavyTools, 2)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})


test('attributeTools: wrapper aliases downgrade to heuristic, direct assignment aliases stay exact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-alias-'))
  try {
    await writeFixture(root, 'node_modules/pkg-wrapper-alias/index.js', [
      'const wrapRegister = (definition) => defineTool(definition)',
      "wrapRegister({ name: 'wrapped_alias_tool', description: 'registered through a wrapper' })",
      '',
    ].join('\n'))
    await writeFixture(root, 'node_modules/pkg-direct-alias/index.js', [
      'const reg = tools.register',
      "reg('direct_alias_tool', { description: 'registered through a direct alias' })",
      '',
    ].join('\n'))
    const tools = [
      { name: 'wrapped_alias_tool', description: 'wrapper' },
      { name: 'direct_alias_tool', description: 'direct alias' },
    ]
    const plugins = [
      { entryId: 'pkg-wrapper-alias', name: 'pkg-wrapper-alias' },
      { entryId: 'pkg-direct-alias', name: 'pkg-direct-alias' },
    ]
    const result = await attributeTools({ tools, plugins, profilePath: root })
    const wrapped = result.byPlugin.get('pkg-wrapper-alias').find((tool) => tool.name === 'wrapped_alias_tool')
    const direct = result.byPlugin.get('pkg-direct-alias').find((tool) => tool.name === 'direct_alias_tool')
    assert.deepEqual(result.byTool.get('wrapped_alias_tool'), ['pkg-wrapper-alias'])
    assert.deepEqual(result.byTool.get('direct_alias_tool'), ['pkg-direct-alias'])
    // A wrapper alias still attributes the tool, but only at heuristic confidence.
    assert.equal(wrapped.attributionConfidence, 'heuristic')
    assert.equal(direct.attributionConfidence, 'exact')
    assert.equal(result.unattributed.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution confidence: a mixed plugin aggregates to mixed and stays out of idle-heavy aggregates', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-mixed-agg-'))
  try {
    await writeFixture(profilePath, 'node_modules/pkg-mixed-agg/index.js', [
      "registerTool({ name: 'agg_exact_tool', description: 'direct registration' })",
      "const looseSpec = { name: 'agg_loose_tool', description: 'proximity fallback only' }",
      'defineTool(looseSpec)',
      '',
    ].join('\n'))
    await writeFixture(profilePath, 'node_modules/pkg-pure-exact/index.js', [
      "defineTool({ description: 'pure exact', name: 'pure_exact_tool' })",
      '',
    ].join('\n'))
    const entries = [
      { entryId: 'pkg-mixed-agg', name: 'pkg-mixed-agg', enabled: true },
      { entryId: 'pkg-pure-exact', name: 'pkg-pure-exact', enabled: true },
    ]
    const tools = [
      { name: 'agg_exact_tool', description: 'exact half', parameters: { type: 'object' } },
      { name: 'agg_loose_tool', description: 'heuristic half', parameters: { type: 'object' } },
      { name: 'pure_exact_tool', description: 'pure exact', parameters: { type: 'object' } },
    ]
    const report = await buildCheckupReport({
      entries,
      tools,
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    const mixed = byId.get('pkg-mixed-agg')
    assert.equal(mixed.attributionConfidence, 'mixed')
    assert.equal(mixed.used30d, 0)
    assert.equal(mixed.status, 'heavy-unknown')
    assert.equal(mixed.tools.find((tool) => tool.name === 'agg_exact_tool').attributionConfidence, 'exact')
    assert.equal(mixed.tools.find((tool) => tool.name === 'agg_loose_tool').attributionConfidence, 'heuristic')
    const pure = byId.get('pkg-pure-exact')
    assert.equal(pure.attributionConfidence, 'exact')
    assert.equal(pure.status, 'idle-heavy')
    // Only the all-exact plugin enters idleHeavy*/reduciblePercent.
    assert.equal(report.summary.idleHeavyPlugins, 1)
    assert.equal(report.summary.idleHeavyTools, 1)
    assert.equal(report.summary.reduciblePercent > 0, true)
    assert.equal(report.summary.idleHeavyTools <= report.summary.alwaysLoadedTools, true)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('attributeTools: entries pointing at one package share one call-local scan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-cache-'))
  try {
    await writeFixture(root, 'node_modules/pkg-cached/index.js', "defineTool({ name: 'cached_tool', description: 'cached' })\n")
    const counts = { readdir: 0, readFile: 0, stat: 0 }
    const countingIo = {
      readdir: async (...args) => {
        counts.readdir += 1
        return readdir(...args)
      },
      readFile: async (...args) => {
        counts.readFile += 1
        return readFile(...args)
      },
      stat: async (...args) => {
        counts.stat += 1
        return stat(...args)
      },
    }
    const tools = [{ name: 'cached_tool', description: 'cached' }]
    const plugins = [
      { entryId: 'cached-a', name: 'pkg-cached' },
      { entryId: 'cached-b', name: 'pkg-cached' },
    ]
    const first = await attributeTools({ tools, plugins, profilePath: root, io: countingIo })
    // Both loader entries are attributed ...
    assert.deepEqual(first.byTool.get('cached_tool'), ['cached-a', 'cached-b'])
    assert.equal(first.byPlugin.get('cached-a').length, 1)
    assert.equal(first.byPlugin.get('cached-b').length, 1)
    // ... but the package is walked and its source read only once.
    assert.equal(first.stats.pluginsScanned, 1)
    assert.equal(first.stats.filesRead, 1)
    assert.equal(counts.readdir, 1)
    assert.equal(counts.readFile, 1)
    // The cache is call-local: a new attributeTools call scans the package again.
    const second = await attributeTools({ tools, plugins, profilePath: root, io: countingIo })
    assert.equal(counts.readdir, 2)
    assert.equal(counts.readFile, 2)
    assert.deepEqual(second.byTool.get('cached_tool'), ['cached-a', 'cached-b'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution scan caps: one truncated plugin is counted once and degrades the report', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-truncated-'))
  try {
    const packageDir = join(profilePath, 'node_modules', 'pkg-truncated')
    await mkdir(packageDir, { recursive: true })
    // More than 200 source files AND more than 1 MB of source text: both caps
    // trip for a single plugin, which must still be counted only once (A3).
    const sourceLine = 'x'.repeat(6000)
    for (let index = 0; index < 201; index += 1) {
      await writeFile(join(packageDir, 'src-' + String(index).padStart(3, '0') + '.js'), sourceLine, 'utf8')
    }
    const tools = [{ name: 'never_registered_tool', description: 'never matched' }]
    const plugins = [{ entryId: 'pkg-truncated', name: 'pkg-truncated', enabled: true }]
    const attribution = await attributeTools({ tools, plugins, profilePath })
    assert.equal(attribution.warnings.some((warning) => warning.includes('源文件超过 200 个')), true)
    assert.equal(attribution.warnings.some((warning) => warning.includes('源码超过 1 MB')), true)
    assert.equal(attribution.stats.truncatedPlugins, 1)
    assert.equal(attribution.stats.filesRead > 0, true)
    assert.equal(attribution.stats.filesRead < 200, true)

    const report = await buildCheckupReport({
      entries: plugins,
      tools,
      usage: { unknown: false, byTool: new Map() },
      attribution,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    assert.equal(report.summary.dataComplete, false)
    assert.deepEqual(report.summary.degradedReasons, ['有 1 个插件的源码扫描触发上限已截断，工具归因与统计可能偏低'])

    // A caller-provided attribution mock without stats stays backwards compatible.
    const compatible = await buildCheckupReport({
      entries: [],
      tools: [],
      usage: { unknown: false, byTool: new Map() },
      attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    })
    assert.equal(compatible.summary.dataComplete, true)
    assert.deepEqual(compatible.summary.degradedReasons, [])
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('host adapter: Tier 3 package.json and cordis.patch.yml read failure degrades the entry table', async () => {
  // A profile directory that exists but has neither entry source: the report
  // must say the plugin table is incomplete instead of looking clean.
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-tier3-empty-'))
  try {
    const adapter = createHostAdapter({ get: () => undefined }, { profilePath })
    const result = await adapter.listEntries()
    assert.deepEqual(result.entries, [])
    assert.deepEqual(adapter.getDiagnostics(), { entriesDegraded: true, toolsDegraded: false, usageTruncated: false })
    assert.equal(result.warnings.some((warning) => warning.includes('package.json')), true)
    assert.equal(result.warnings.some((warning) => warning.includes('补丁文件')), true)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }

  // One readable entry source is enough: a valid patch file alone is a complete
  // read even though package.json is missing.
  const patchOnlyPath = await mkdtemp(join(tmpdir(), 'slim-tier3-patch-only-'))
  try {
    await writeFile(join(patchOnlyPath, 'cordis.patch.yml'), ['- id: demo-row', '  name: dsh-demo-row', ''].join('\n'), 'utf8')
    const adapter = createHostAdapter({ get: () => undefined }, { profilePath: patchOnlyPath })
    const result = await adapter.listEntries()
    assert.equal(result.entries.length, 1)
    assert.equal(adapter.getDiagnostics().entriesDegraded, false)
  } finally {
    await rm(patchOnlyPath, { recursive: true, force: true })
  }
})
