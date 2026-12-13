import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { attributeTools, clearPackageScanCache, packageSegments } from '../lib/attribution.js'
import { SELF_VERSION, buildCheckupReport } from '../lib/checkup.js'
import { createHostAdapter } from '../lib/host.js'

const STATUS_ORDER = [
  'idle-heavy',
  'heavy-unknown',
  'active-heavy',
  'sleeping',
  'zero-burden',
  'user-protected',
  'protected',
]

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

test('buildCheckupReport: user-protected plugins are never scanned and never pollute compat/idle counts', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-user-protected-scan-'))
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-protected/index.js',
      "defineTool({ name: 'protected_tool', description: 'protected plugin tool' })\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-visible/index.js',
      "defineTool({ name: 'visible_tool', description: 'visible plugin tool' })\n",
    )
    const entries = [
      {
        entryId: 'protected',
        name: 'pkg-protected',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        issuesUrl: 'https://github.com/owner/protected/issues',
      },
      {
        entryId: 'visible',
        name: 'pkg-visible',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        issuesUrl: 'javascript:alert(1)',
      },
      { entryId: 'zero', name: 'pkg-zero', version: '1.0.0', enabled: true },
      { entryId: 'core', name: '@deepseek-ai/dsh-core', version: '0.3.0', enabled: true },
    ]
    const report = await buildCheckupReport({
      entries,
      tools: [
        { name: 'protected_tool', description: 'protected plugin tool', parameters: { type: 'object' } },
        { name: 'visible_tool', description: 'visible plugin tool', parameters: { type: 'object' } },
      ],
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      userProtectedIds: ['protected'],
      runtimeVersion: '0.3.0-rc.1',
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    const protectedRow = byId.get('protected')
    assert.equal(protectedRow.userProtected, true)
    assert.equal(protectedRow.status, 'user-protected')
    assert.equal(protectedRow.canToggle, false)
    assert.equal(protectedRow.issuesUrl, 'https://github.com/owner/protected/issues')
    // Zero source scan: the tool defined by the protected package is unknown.
    assert.deepEqual(protectedRow.tools, [])
    assert.equal(protectedRow.alwaysLoadedTools, 0)
    assert.equal(protectedRow.used30d, null)
    assert.equal(report.unattributedTools.some((tool) => tool.name === 'protected_tool'), true)
    // The visible plugin is still scanned normally.
    assert.equal(byId.get('visible').tools.some((tool) => tool.name === 'visible_tool'), true)
    // Invalid caller-supplied issuesUrl never reaches the report.
    assert.equal(byId.get('visible').issuesUrl, null)

    // The protected row's bundle-skipped verdict is excluded from every count.
    assert.equal(report.summary.compatCounts.bundleSkipped, 1)
    assert.equal(report.summary.compatIssueCount, 1)
    assert.equal(report.summary.userProtectedPlugins, 1)
    assert.equal(byId.get('zero').status, 'zero-burden')
    assert.equal(byId.get('core').status, 'protected')
    // Only the visible plugin remains in the idle-heavy aggregate.
    assert.equal(report.summary.idleHeavyPlugins, 1)
    assert.equal(report.summary.idleHeavyTools, 1)
    assert.ok(report.summary.idleHeavyChars > 0)
    assert.ok(report.summary.reduciblePercent > 0)
    // Contract ordering: user-protected sits after zero-burden and before protected.
    const statuses = report.plugins.map((plugin) => plugin.status)
    assert.ok(statuses.indexOf('user-protected') > statuses.lastIndexOf('zero-burden'))
    assert.ok(statuses.indexOf('user-protected') < statuses.indexOf('protected'))
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: protected wins over user-protected and custom attribution is ignored', async () => {
  const tool = { name: 'custom_protected_tool', description: 'custom', parameters: { type: 'object' } }
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'both', name: 'pkg-both', enabled: true, protected: true },
      { entryId: 'user-only', name: 'pkg-user-only', enabled: true },
    ],
    tools: [tool],
    usage: { unknown: false, byTool: new Map() },
    userProtectedIds: new Set(['both', 'user-only']),
    attribution: {
      byPlugin: new Map([
        ['both', [tool]],
        ['user-only', [tool]],
      ]),
      byTool: new Map([['custom_protected_tool', ['both', 'user-only']]]),
      warnings: [],
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('both').status, 'protected')
  assert.equal(byId.get('both').userProtected, true)
  assert.equal(byId.get('user-only').status, 'user-protected')
  // Custom attribution must not attach tools to a protected row.
  assert.deepEqual(byId.get('both').tools, [])
  assert.deepEqual(byId.get('user-only').tools, [])
  // Only the non-system user-protected row counts in the summary.
  assert.equal(report.summary.userProtectedPlugins, 1)
  assert.equal(report.summary.protectedPlugins, 1)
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

test('buildCheckupReport: pendingSleepIdle* counts idle-heavy plugins written to sleep and dedupes shared tools', async () => {
  const tools = [
    { name: 'shared_tool', description: '共享工具', parameters: { type: 'object' } },
    { name: 'a_tool', description: 'a 工具', parameters: { type: 'object' } },
    { name: 'b_tool', description: 'b 工具', parameters: { type: 'object' } },
    { name: 'c_tool', description: 'c 工具', parameters: { type: 'object' } },
  ]
  const attributed = (names) =>
    names.map((name) => ({ ...tools.find((tool) => tool.name === name), attributionConfidence: 'exact' }))
  const base = {
    entries: [
      { entryId: 'idle-a', name: 'pkg-idle-a', enabled: true },
      { entryId: 'idle-b', name: 'pkg-idle-b', enabled: true },
      { entryId: 'idle-c', name: 'pkg-idle-c', enabled: true },
    ],
    tools,
    usage: { unknown: false, byTool: new Map() },
    attribution: {
      byPlugin: new Map([
        ['idle-a', attributed(['shared_tool', 'a_tool'])],
        ['idle-b', attributed(['shared_tool', 'b_tool'])],
        ['idle-c', attributed(['c_tool'])],
      ]),
      byTool: new Map([
        ['shared_tool', ['idle-a', 'idle-b']],
        ['a_tool', ['idle-a']],
        ['b_tool', ['idle-b']],
        ['c_tool', ['idle-c']],
      ]),
      warnings: [],
    },
  }
  const tokenOf = (report, entryId, name) =>
    report.plugins.find((plugin) => plugin.entryId === entryId).tools.find((tool) => tool.name === name).estimatedTokens

  // Normal state: no pending write, both aggregates stay 0 while the legacy
  // idleHeavy* totals keep counting every idle-heavy plugin.
  const plain = await buildCheckupReport(base)
  assert.equal(plain.summary.pendingSleepIdlePlugins, 0)
  assert.equal(plain.summary.pendingSleepIdleTokens, 0)
  assert.equal(plain.summary.idleHeavyPlugins, 3)
  assert.equal(plain.summary.idleHeavyTools, 4)

  // Partial pending sleep: only the two written-but-still-running plugins count.
  const partial = await buildCheckupReport({
    ...base,
    configuredDisabled: new Map([
      ['idle-a', true],
      ['idle-b', true],
    ]),
  })
  assert.equal(partial.plugins.filter((plugin) => plugin.pendingRestart === true).length, 2)
  assert.equal(partial.summary.pendingSleepIdlePlugins, 2)
  assert.equal(
    partial.summary.pendingSleepIdleTokens,
    tokenOf(partial, 'idle-a', 'shared_tool') + tokenOf(partial, 'idle-a', 'a_tool') + tokenOf(partial, 'idle-b', 'b_tool'),
  )
  // Compatibility red line: idleHeavyPlugins/Tools/Tokens keep their meaning.
  assert.equal(partial.summary.idleHeavyPlugins, 3)
  assert.equal(partial.summary.idleHeavyTools, 4)

  // All idle-heavy plugins pending sleep: the shared tool must be counted once.
  const all = await buildCheckupReport({
    ...base,
    configuredDisabled: new Map([
      ['idle-a', true],
      ['idle-b', true],
      ['idle-c', true],
    ]),
  })
  assert.equal(all.summary.pendingSleepIdlePlugins, 3)
  const expectedTokens =
    tokenOf(all, 'idle-a', 'shared_tool') +
    tokenOf(all, 'idle-a', 'a_tool') +
    tokenOf(all, 'idle-b', 'b_tool') +
    tokenOf(all, 'idle-c', 'c_tool')
  assert.equal(all.summary.pendingSleepIdleTokens, expectedTokens)
  const naivePerPluginTokens = ['idle-a', 'idle-b', 'idle-c'].reduce(
    (sum, entryId) => sum + all.plugins.find((plugin) => plugin.entryId === entryId).alwaysLoadedTokens,
    0,
  )
  assert.ok(all.summary.pendingSleepIdleTokens < naivePerPluginTokens)
  assert.equal(all.summary.idleHeavyPlugins, 3)
  assert.equal(all.summary.idleHeavyTools, 4)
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

test('attributeTools: unreadable roots/dirs and stat/read failures mark packages incomplete and degrade the report (A2)', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-incomplete-'))
  try {
    await writeFixture(profilePath, 'node_modules/pkg-root-unreadable/index.js', "defineTool({ name: 'root_hidden_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-subdir-unreadable/index.js', "defineTool({ name: 'subdir_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-subdir-unreadable/lib/hidden.js', "defineTool({ name: 'subdir_hidden_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-size-fail/index.js', "defineTool({ name: 'size_fail_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-size-fail/broken-size.js', "defineTool({ name: 'size_tool_never_read' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-read-fail/index.js', "defineTool({ name: 'read_fail_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-read-fail/broken-read.js', "defineTool({ name: 'read_tool_never_seen' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-clean/index.js', "defineTool({ name: 'clean_tool', description: 'clean' })\n")
    const failingIo = {
      readdir: async (target, options) => {
        if (String(target).endsWith('pkg-root-unreadable')) throw new Error('EACCES root')
        if (String(target).endsWith(join('pkg-subdir-unreadable', 'lib'))) throw new Error('EACCES subdir')
        return readdir(target, options)
      },
      stat: async (target, ...rest) => {
        if (String(target).endsWith('broken-size.js')) throw new Error('stat failed')
        return stat(target, ...rest)
      },
      readFile: async (target, ...rest) => {
        if (String(target).endsWith('broken-read.js')) throw new Error('read failed')
        return readFile(target, ...rest)
      },
    }
    const plugins = [
      { entryId: 'pkg-root-unreadable', name: 'pkg-root-unreadable', enabled: true },
      { entryId: 'pkg-subdir-unreadable', name: 'pkg-subdir-unreadable', enabled: true },
      { entryId: 'pkg-size-fail', name: 'pkg-size-fail', enabled: true },
      { entryId: 'pkg-read-fail', name: 'pkg-read-fail', enabled: true },
      { entryId: 'pkg-clean', name: 'pkg-clean', enabled: true },
    ]
    const tools = [
      { name: 'clean_tool', description: 'clean', parameters: { type: 'object' } },
      { name: 'builtin_tool', description: '宿主内置未归因工具', parameters: { type: 'object' } },
    ]
    const attribution = await attributeTools({ tools, plugins, profilePath, io: failingIo })
    assert.equal(attribution.stats.incompletePlugins, 4)
    assert.equal(attribution.stats.truncatedPlugins, 0)
    assert.deepEqual(attribution.byTool.get('clean_tool'), ['pkg-clean'])
    // Per-package meta facts are published once per package, never per entry.
    assert.deepEqual(attribution.byPluginMeta.get('pkg-root-unreadable'), {
      truncated: false,
      incomplete: true,
      scanMode: 'standard',
      hasDynamicRegistration: false,
    })
    assert.equal(attribution.byPluginMeta.get('pkg-clean').incomplete, false)
    const warningText = attribution.warnings.join('\n')
    assert.match(warningText, /根目录不可读/)
    assert.match(warningText, /子目录不可读/)
    assert.match(warningText, /broken-size\.js 大小失败/)
    assert.match(warningText, /broken-read\.js 失败/)

    const report = await buildCheckupReport({
      entries: plugins,
      tools,
      usage: { unknown: false, byTool: new Map() },
      attribution,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    assert.equal(report.summary.dataComplete, false)
    assert.deepEqual(report.summary.degradedReasons, ['有 4 个插件的部分源码目录或文件读取失败，工具归因与统计可能偏低'])
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('pkg-root-unreadable').scanIncomplete, true)
    assert.equal(byId.get('pkg-clean').scanIncomplete, false)
    // A clean plugin keeps its exact idle-heavy verdict even when the host has
    // unattributed built-in tools.
    assert.equal(byId.get('pkg-clean').status, 'idle-heavy')
    // 任务单 10 防短路升级：Nothing was attributed under the unreadable root,
    // but the scan is incomplete, so "attribution unknown" must not be claimed
    // as zero burden.
    assert.equal(byId.get('pkg-root-unreadable').status, 'heavy-unknown')

    // A caller-provided attribution mock without stats stays complete (compat).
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

test('attributeTools: masked strings and comments cannot fake registrations (A3)', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-mask-'))
  try {
    await writeFixture(profilePath, 'node_modules/pkg-masked/index.js', [
      'const fake = "register(\'fake_tool\')"',
      "const fake2 = '// defineTool({ name: \"fake_tool2\" })'",
      'const fake3 = \u0060registerTool({ name: \'fake_tool3\' })\u0060',
      'const fake4 = \u0060name: \'fake_tool4\'\u0060',
      'const fake5 = "const reg = tools.register"',
      // A regex body with quotes must not swallow the following real code, and a
      // division slash must not be confused with a regex literal.
      "const quoteRegex = /['\\\"]/g",
      'const ratio = 10 / 2',
      "defineTool({ name: 'escaped\\'quote', description: 'escaped quote tool' })",
      "defineTool({ name: 'real_tool', description: '真正注册的工具' })",
      "reg('bleed_tool', { description: '字符串里的别名不能生效' })",
      '',
    ].join('\n'))
    const toolNames = ['fake_tool', 'fake_tool2', 'fake_tool3', 'fake_tool4', 'bleed_tool', "escaped'quote", 'real_tool']
    const tools = toolNames.map((name) => ({ name, description: name }))
    const result = await attributeTools({ tools, plugins: [{ entryId: 'pkg-masked', name: 'pkg-masked' }], profilePath })
    assert.deepEqual(result.byTool.get('real_tool'), ['pkg-masked'])
    // Escaped quotes are decoded (the literal is matched by its real value).
    assert.deepEqual(result.byTool.get("escaped'quote"), ['pkg-masked'])
    assert.deepEqual(result.byPlugin.get('pkg-masked').map((tool) => tool.name).sort(), ["escaped'quote", 'real_tool'])
    for (const fake of ['fake_tool', 'fake_tool2', 'fake_tool3', 'fake_tool4', 'bleed_tool']) {
      assert.equal(result.byTool.has(fake), false, fake)
    }
    // The static registration is fully determinate: no dynamic-registration flag.
    assert.equal(result.byPluginMeta.get('pkg-masked').hasDynamicRegistration, false)
    assert.equal(result.stats.incompletePlugins, 0)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('attributeTools: bare register and non-tools aliases only reach heuristic confidence (A3)', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-bare-register-'))
  try {
    await writeFixture(profilePath, 'node_modules/pkg-bare-register/index.js', [
      "register({ name: 'bare_tool', description: '裸 register' })",
      'const reg = register',
      "reg({ name: 'bare_alias_tool', description: '裸别名' })",
      'const appReg = app.register',
      "appReg({ name: 'app_alias_tool', description: 'app 别名' })",
      'const exactReg = tools.register',
      "exactReg('exact_alias_tool', { description: 'tools 别名' })",
      '',
    ].join('\n'))
    const toolNames = ['bare_tool', 'bare_alias_tool', 'app_alias_tool', 'exact_alias_tool']
    const tools = toolNames.map((name) => ({ name, description: name }))
    const result = await attributeTools({ tools, plugins: [{ entryId: 'pkg-bare-register', name: 'pkg-bare-register' }], profilePath })
    const rows = new Map(result.byPlugin.get('pkg-bare-register').map((tool) => [tool.name, tool]))
    assert.equal(rows.get('bare_tool').attributionConfidence, 'heuristic')
    assert.equal(rows.get('bare_alias_tool').attributionConfidence, 'heuristic')
    assert.equal(rows.get('app_alias_tool').attributionConfidence, 'heuristic')
    // tools.register and its direct alias keep the exact contract.
    assert.equal(rows.get('exact_alias_tool').attributionConfidence, 'exact')
    assert.equal(result.unattributed.length, 0)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: scanIncomplete and dynamic facts keep unconfirmed plugins out of idle-heavy (A4)', async () => {
  const tool = (name) => ({ name, description: name, parameters: { type: 'object' } })
  const entries = [
    { entryId: 'scan-partial', name: 'pkg-scan-partial', enabled: true },
    { entryId: 'dynamic', name: 'pkg-dynamic', enabled: true },
    { entryId: 'clean', name: 'pkg-clean', enabled: true },
    { entryId: 'zero-dynamic', name: 'pkg-zero-dynamic', enabled: true },
  ]
  const byPlugin = new Map([
    ['scan-partial', [{ ...tool('partial_tool'), attributionConfidence: 'exact' }]],
    ['dynamic', [{ ...tool('dynamic_tool'), attributionConfidence: 'exact' }]],
    ['clean', [{ ...tool('clean_tool'), attributionConfidence: 'exact' }]],
    ['zero-dynamic', []],
  ])
  const byTool = new Map([
    ['partial_tool', ['scan-partial']],
    ['dynamic_tool', ['dynamic']],
    ['clean_tool', ['clean']],
  ])
  const byPluginMeta = new Map([
    ['scan-partial', { truncated: true, incomplete: false, hasDynamicRegistration: false }],
    ['dynamic', { truncated: false, incomplete: false, hasDynamicRegistration: true }],
    ['clean', { truncated: false, incomplete: false, hasDynamicRegistration: false }],
    ['zero-dynamic', { truncated: false, incomplete: true, hasDynamicRegistration: true }],
  ])
  const report = await buildCheckupReport({
    entries,
    tools: [tool('partial_tool'), tool('dynamic_tool'), tool('clean_tool'), tool('host_builtin_tool')],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin, byTool, byPluginMeta, warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('scan-partial').scanIncomplete, true)
  assert.equal(byId.get('scan-partial').status, 'heavy-unknown')
  assert.equal(byId.get('dynamic').hasDynamicRegistration, true)
  assert.equal(byId.get('dynamic').status, 'heavy-unknown')
  // Clean plugin: no flags, exact attribution, unattributed built-ins present.
  assert.equal(byId.get('clean').scanIncomplete, false)
  assert.equal(byId.get('clean').hasDynamicRegistration, false)
  assert.equal(byId.get('clean').status, 'idle-heavy')
  // 任务单 10 防短路升级：no always-loaded tool used to short-circuit to
  // zero-burden. This scan is incomplete (and dynamically registers tools while
  // built-ins stay unattributed), so the honest verdict is heavy-unknown.
  assert.equal(byId.get('zero-dynamic').alwaysLoadedTools, 0)
  assert.equal(byId.get('zero-dynamic').status, 'heavy-unknown')
  assert.equal(byId.get('zero-dynamic').scanIncomplete, true)
  assert.equal(byId.get('zero-dynamic').hasDynamicRegistration, true)
  assert.equal(report.summary.idleHeavyPlugins, 1)
})

test('buildCheckupReport: zero-tool plugins never short-circuit past unknown scans or dynamic registration (task 10 A2)', async () => {
  const tool = (name, extra = {}) => ({ name, description: name, parameters: { type: 'object' }, ...extra })
  const entries = [
    { entryId: 'zero-scan-incomplete', name: 'pkg-zero-scan-incomplete', enabled: true },
    { entryId: 'zero-dynamic-unattributed', name: 'pkg-zero-dynamic-unattributed', enabled: true },
    { entryId: 'zero-deferred-only', name: 'pkg-zero-deferred-only', enabled: true },
    { entryId: 'live-incomplete', name: 'pkg-live-incomplete', enabled: true },
  ]
  const byPlugin = new Map([
    ['zero-dynamic-unattributed', []],
    ['zero-deferred-only', [{ ...tool('deferred_only_tool'), deferLoading: true, attributionConfidence: 'exact' }]],
    ['live-incomplete', [{ ...tool('live_tool'), attributionConfidence: 'exact' }]],
  ])
  const byTool = new Map([
    ['deferred_only_tool', ['zero-deferred-only']],
    ['live_tool', ['live-incomplete']],
  ])
  const byPluginMeta = new Map([
    ['zero-scan-incomplete', { truncated: true, incomplete: false, hasDynamicRegistration: false }],
    ['zero-dynamic-unattributed', { truncated: false, incomplete: false, hasDynamicRegistration: true }],
    ['zero-deferred-only', { truncated: false, incomplete: false, hasDynamicRegistration: false }],
    ['live-incomplete', { truncated: true, incomplete: false, hasDynamicRegistration: false }],
  ])
  const report = await buildCheckupReport({
    entries,
    tools: [tool('live_tool'), tool('deferred_only_tool'), tool('host_builtin_tool')],
    usage: {
      unknown: false,
      byTool: new Map([['live_tool', { count: 4, lastUsedAt: '2026-12-06T18:00:00.000Z' }]]),
    },
    attribution: { byPlugin, byTool, byPluginMeta, warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))

  // 0 always-loaded tools + incomplete scan: heavy-unknown, never zero-burden
  // and never idle-heavy.
  const truncated = byId.get('zero-scan-incomplete')
  assert.equal(truncated.alwaysLoadedTools, 0)
  assert.equal(truncated.scanIncomplete, true)
  assert.equal(truncated.status, 'heavy-unknown')
  assert.notEqual(truncated.status, 'zero-burden')
  assert.notEqual(truncated.status, 'idle-heavy')

  // 0 always-loaded tools + dynamic registration + unattributed tools: unknown.
  const dynamic = byId.get('zero-dynamic-unattributed')
  assert.equal(dynamic.alwaysLoadedTools, 0)
  assert.equal(dynamic.hasDynamicRegistration, true)
  assert.equal(report.unattributedTools.some((row) => row.name === 'host_builtin_tool'), true)
  assert.equal(dynamic.status, 'heavy-unknown')

  // Observed real calls always stay active-heavy, even for a truncated scan.
  const live = byId.get('live-incomplete')
  assert.equal(live.alwaysLoadedTools, 1)
  assert.equal(live.used30d, 4)
  assert.equal(live.scanIncomplete, true)
  assert.equal(live.status, 'active-heavy')

  // A complete, determinate scan with only deferred tools stays zero-burden.
  const deferred = byId.get('zero-deferred-only')
  assert.equal(deferred.alwaysLoadedTools, 0)
  assert.equal(deferred.deferredTools, 1)
  assert.equal(deferred.scanIncomplete, false)
  assert.equal(deferred.hasDynamicRegistration, false)
  assert.equal(deferred.status, 'zero-burden')

  // Zero-tool unknown rows never leak into the idle-heavy aggregate.
  assert.equal(report.summary.idleHeavyPlugins, 0)
  assert.equal(report.plugins.some((plugin) => plugin.status === 'idle-heavy'), false)

  // The dynamic registration alone is not enough: with every tool attributed and
  // a complete scan the plugin may still honestly claim zero burden.
  const fullyAttributed = await buildCheckupReport({
    entries: [{ entryId: 'zero-dynamic-clean', name: 'pkg-zero-dynamic-clean', enabled: true }],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: {
      byPlugin: new Map(),
      byTool: new Map(),
      byPluginMeta: new Map([
        ['zero-dynamic-clean', { truncated: false, incomplete: false, hasDynamicRegistration: true }],
      ]),
      warnings: [],
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const cleanDynamic = fullyAttributed.plugins.find((plugin) => plugin.entryId === 'zero-dynamic-clean')
  assert.equal(cleanDynamic.alwaysLoadedTools, 0)
  assert.equal(cleanDynamic.scanIncomplete, false)
  assert.equal(cleanDynamic.hasDynamicRegistration, true)
  assert.equal(fullyAttributed.unattributedTools.length, 0)
  assert.equal(cleanDynamic.status, 'zero-burden')
})

test('buildCheckupReport: hasClientPanel is a strict boolean and caller values pass through (task 10 A2)', async () => {
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'panel', name: 'pkg-panel', enabled: true, hasClientPanel: true },
      { entryId: 'plain', name: 'pkg-plain', enabled: true, hasClientPanel: false },
      { entryId: 'missing', name: 'pkg-missing', enabled: true },
      { entryId: 'truthy-string', name: 'pkg-truthy-string', enabled: true, hasClientPanel: 'yes' },
      { entryId: 'truthy-number', name: 'pkg-truthy-number', enabled: true, hasClientPanel: 1 },
    ],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('panel').hasClientPanel, true)
  assert.equal(byId.get('plain').hasClientPanel, false)
  assert.equal(byId.get('missing').hasClientPanel, false)
  // No truthy coercion: only the literal boolean true declares a panel.
  assert.equal(byId.get('truthy-string').hasClientPanel, false)
  assert.equal(byId.get('truthy-number').hasClientPanel, false)
  for (const plugin of report.plugins) assert.equal(typeof plugin.hasClientPanel, 'boolean')
})

test('createHostAdapter.listEntries: package.json dsh.client becomes hasClientPanel (task 10 A1)', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-client-panel-'))
  try {
    const packages = ['pkg-panel', 'pkg-client-false', 'pkg-client-null', 'pkg-client-empty', 'pkg-no-dsh']
    await writeFixture(profilePath, 'package.json', JSON.stringify({
      name: 'slim-profile',
      dependencies: Object.fromEntries(packages.map((name) => [name, '1.0.0'])),
    }))
    await writeFixture(profilePath, 'node_modules/pkg-panel/package.json', JSON.stringify({
      name: 'pkg-panel',
      version: '1.0.0',
      dsh: { client: { platform: 'web' } },
    }))
    await writeFixture(profilePath, 'node_modules/pkg-client-false/package.json', JSON.stringify({
      name: 'pkg-client-false',
      version: '1.0.0',
      dsh: { client: false },
    }))
    await writeFixture(profilePath, 'node_modules/pkg-client-null/package.json', JSON.stringify({
      name: 'pkg-client-null',
      version: '1.0.0',
      dsh: { client: null },
    }))
    await writeFixture(profilePath, 'node_modules/pkg-client-empty/package.json', JSON.stringify({
      name: 'pkg-client-empty',
      version: '1.0.0',
      dsh: { client: '' },
    }))
    await writeFixture(profilePath, 'node_modules/pkg-no-dsh/package.json', JSON.stringify({
      name: 'pkg-no-dsh',
      version: '1.0.0',
    }))

    const adapter = createHostAdapter({ get: () => undefined }, { profilePath })
    const listed = await adapter.listEntries()
    const byName = new Map(listed.entries.map((entry) => [entry.name, entry]))
    assert.equal(byName.get('pkg-panel').hasClientPanel, true)
    for (const name of ['pkg-client-false', 'pkg-client-null', 'pkg-client-empty', 'pkg-no-dsh']) {
      assert.equal(byName.get(name).hasClientPanel, false, name)
    }
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('attributeTools: dynamic registration is flagged and guarded by unattributed tools (A4)', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-dynamic-'))
  try {
    await writeFixture(profilePath, 'node_modules/pkg-dynamic-reg/index.js', [
      "defineTool({ name: 'dynamic_known_tool', description: '静态工具' })",
      'const dynamicSpec = makeDynamicSpec()',
      'defineTool(dynamicSpec)',
      "registerTool({ name: dynamicName, description: '动态 name 表达式' })",
      '',
    ].join('\n'))
    await writeFixture(profilePath, 'node_modules/pkg-clean-reg/index.js', "defineTool({ name: 'clean_known_tool', description: '干净插件' })\n")
    const entries = [
      { entryId: 'pkg-dynamic-reg', name: 'pkg-dynamic-reg', enabled: true },
      { entryId: 'pkg-clean-reg', name: 'pkg-clean-reg', enabled: true },
    ]
    const knownTools = [
      { name: 'dynamic_known_tool', description: '静态工具', parameters: { type: 'object' } },
      { name: 'clean_known_tool', description: '干净插件', parameters: { type: 'object' } },
    ]
    const withBuiltin = await buildCheckupReport({
      entries,
      tools: [...knownTools, { name: 'host_builtin_tool', description: '宿主内置未归因工具' }],
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const byId = new Map(withBuiltin.plugins.map((plugin) => [plugin.entryId, plugin]))
    const dynamic = byId.get('pkg-dynamic-reg')
    assert.equal(dynamic.hasDynamicRegistration, true)
    assert.equal(dynamic.scanIncomplete, false)
    assert.equal(dynamic.attributionConfidence, 'exact')
    assert.equal(dynamic.used30d, 0)
    assert.equal(dynamic.status, 'heavy-unknown')
    const clean = byId.get('pkg-clean-reg')
    assert.equal(clean.hasDynamicRegistration, false)
    assert.equal(clean.scanIncomplete, false)
    assert.equal(clean.status, 'idle-heavy')
    assert.equal(withBuiltin.unattributedTools.length > 0, true)

    // The guard needs BOTH a dynamic registration and remaining unattributed
    // tools: a fully attributed plugin keeps its exact idle-heavy verdict.
    const fullyAttributed = await buildCheckupReport({
      entries,
      tools: knownTools,
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const fullyById = new Map(fullyAttributed.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(fullyById.get('pkg-dynamic-reg').status, 'idle-heavy')
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('host adapter + checkup: package.json dependencies become sorted dependents (A7)', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-dependents-'))
  try {
    await writeFixture(profilePath, 'package.json', JSON.stringify({
      name: 'slim-profile',
      dependencies: { 'dsh-base': '1.0.0', 'dsh-dep-a': '1.0.0', 'dsh-dep-b': '1.0.0', 'dsh-dep-c': '1.0.0' },
    }))
    await writeFixture(profilePath, 'node_modules/dsh-base/package.json', JSON.stringify({ name: 'dsh-base', version: '1.0.0' }))
    await writeFixture(profilePath, 'node_modules/dsh-dep-a/package.json', JSON.stringify({
      name: 'dsh-dep-a',
      version: '1.0.0',
      dependencies: { 'dsh-base': '^1.0.0' },
    }))
    await writeFixture(profilePath, 'node_modules/dsh-dep-b/package.json', JSON.stringify({
      name: 'dsh-dep-b',
      version: '1.0.0',
      peerDependencies: { 'dsh-base': '^1.0.0' },
    }))
    await writeFixture(profilePath, 'node_modules/dsh-dep-c/package.json', JSON.stringify({
      name: 'dsh-dep-c',
      version: '1.0.0',
      dependencies: { 'dsh-base': '^1.0.0' },
      peerDependencies: { 'dsh-base': '^1.0.0' },
    }))
    const adapter = createHostAdapter({ get: () => undefined }, { profilePath })
    const listed = await adapter.listEntries()
    const baseEntry = listed.entries.find((entry) => entry.name === 'dsh-base')
    // A package.json without dependency groups omits the field instead of inventing one.
    assert.equal(baseEntry.declaredDependencies, undefined)
    const entryC = listed.entries.find((entry) => entry.name === 'dsh-dep-c')
    assert.deepEqual(entryC.declaredDependencies.dependencies, ['dsh-base'])
    assert.deepEqual(entryC.declaredDependencies.peerDependencies, ['dsh-base'])
    assert.deepEqual(entryC.declaredDependencies.optionalDependencies, [])

    const report = await buildCheckupReport({
      entries: listed.entries,
      tools: [],
      usage: { unknown: false, byTool: new Map() },
      attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const base = report.plugins.find((plugin) => plugin.name === 'dsh-base')
    assert.deepEqual(base.dependents, [
      { entryId: 'dsh-dep-a', name: 'dsh-dep-a', relation: 'dependencies' },
      { entryId: 'dsh-dep-b', name: 'dsh-dep-b', relation: 'peerDependencies' },
      { entryId: 'dsh-dep-c', name: 'dsh-dep-c', relation: 'dependencies' },
    ])
    // entries without declared dependencies keep the empty default.
    assert.deepEqual(report.plugins.find((plugin) => plugin.name === 'dsh-dep-a').dependents, [])

    const manual = await buildCheckupReport({
      entries: [
        { entryId: 'base', name: 'pkg-base', enabled: true },
        { entryId: 'awake-dep', name: 'pkg-awake-dep', enabled: true, declaredDependencies: { dependencies: ['pkg-base'], peerDependencies: [], optionalDependencies: [] } },
        { entryId: 'sleeping-dep', name: 'pkg-sleeping-dep', enabled: false, declaredDependencies: { dependencies: ['pkg-base'], peerDependencies: [], optionalDependencies: [] } },
        { entryId: 'multi-dep', name: 'pkg-multi-dep', enabled: true, declaredDependencies: { dependencies: [], peerDependencies: ['pkg-base'], optionalDependencies: ['pkg-base'] } },
        { entryId: 'none', name: 'pkg-none', enabled: true },
      ],
      tools: [],
      usage: { unknown: false, byTool: new Map() },
      attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    })
    const manualById = new Map(manual.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.deepEqual(manualById.get('base').dependents, [
      { entryId: 'awake-dep', name: 'pkg-awake-dep', relation: 'dependencies' },
      { entryId: 'multi-dep', name: 'pkg-multi-dep', relation: 'peerDependencies' },
    ])
    assert.deepEqual(manualById.get('none').dependents, [])
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('attributeTools: cross-request scan cache invalidates on source change and clears (A3)', async () => {
  clearPackageScanCache()
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-cross-cache-'))
  try {
    await writeFixture(profilePath, 'node_modules/pkg-crossover/index.js', "defineTool({ name: 'cache_tool_a', description: 'a' })\n")
    const plugins = [{ entryId: 'pkg-crossover', name: 'pkg-crossover' }]
    const toolsA = [{ name: 'cache_tool_a', description: 'a' }]
    const first = await attributeTools({ tools: toolsA, plugins, profilePath })
    assert.deepEqual(first.byTool.get('cache_tool_a'), ['pkg-crossover'])
    // A second request reuses the cached scan and stays correct.
    const second = await attributeTools({ tools: toolsA, plugins, profilePath })
    assert.deepEqual(second.byTool.get('cache_tool_a'), ['pkg-crossover'])
    assert.equal(second.stats.filesRead, first.stats.filesRead)
    // A changed source (mtime/size) invalidates the cached scan.
    await writeFixture(profilePath, 'node_modules/pkg-crossover/index.js', "defineTool({ name: 'cache_tool_b_longer', description: 'b' })\n")
    const toolsB = [{ name: 'cache_tool_b_longer', description: 'b' }]
    const third = await attributeTools({ tools: toolsB, plugins, profilePath })
    assert.deepEqual(third.byTool.get('cache_tool_b_longer'), ['pkg-crossover'])
    const stale = await attributeTools({ tools: toolsA, plugins, profilePath })
    assert.equal(stale.byTool.has('cache_tool_a'), false)
    // clearPackageScanCache() drops every cached package.
    clearPackageScanCache()
    await writeFixture(profilePath, 'node_modules/pkg-crossover/index.js', "defineTool({ name: 'cache_tool_c', description: 'c' })\n")
    const fourth = await attributeTools({ tools: [{ name: 'cache_tool_c', description: 'c' }], plugins, profilePath })
    assert.deepEqual(fourth.byTool.get('cache_tool_c'), ['pkg-crossover'])

    // A cache hit keeps the truncation facts and warnings of the cached scan.
    const truncatedRoot = await mkdtemp(join(tmpdir(), 'slim-cache-trunc-'))
    try {
      const truncatedDir = join(truncatedRoot, 'node_modules', 'pkg-cache-trunc')
      await mkdir(truncatedDir, { recursive: true })
      for (let index = 0; index < 201; index += 1) {
        await writeFile(join(truncatedDir, 'src-' + String(index).padStart(3, '0') + '.js'), 'export {}\n', 'utf8')
      }
      const truncatedPlugins = [{ entryId: 'pkg-cache-trunc', name: 'pkg-cache-trunc' }]
      const firstTruncated = await attributeTools({ tools: [{ name: 'never_tool' }], plugins: truncatedPlugins, profilePath: truncatedRoot })
      const secondTruncated = await attributeTools({ tools: [{ name: 'never_tool' }], plugins: truncatedPlugins, profilePath: truncatedRoot })
      for (const result of [firstTruncated, secondTruncated]) {
        assert.equal(result.stats.truncatedPlugins, 1)
        assert.equal(result.warnings.some((warning) => warning.includes('源文件超过 200 个')), true)
      }
    } finally {
      await rm(truncatedRoot, { recursive: true, force: true })
    }
  } finally {
    clearPackageScanCache()
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: incremental scan fields expose mode/reason with mock-compatible defaults (task 9 A2)', async () => {
  const entries = [
    { entryId: 'std-partial', name: 'pkg-std-partial', enabled: true },
    { entryId: 'deep-partial', name: 'pkg-deep-partial', enabled: true },
    { entryId: 'read-fail', name: 'pkg-read-fail', enabled: true },
    { entryId: 'both-fail', name: 'pkg-both-fail', enabled: true },
    { entryId: 'legacy-meta', name: 'pkg-legacy-meta', enabled: true },
    { entryId: 'no-meta', name: 'pkg-no-meta', enabled: true },
    { entryId: 'clean', name: 'pkg-clean', enabled: true },
  ]
  const byPluginMeta = new Map([
    ['std-partial', { truncated: true, incomplete: false, hasDynamicRegistration: false }],
    ['deep-partial', { truncated: true, incomplete: false, scanMode: 'deep', hasDynamicRegistration: false }],
    ['read-fail', { truncated: false, incomplete: true, hasDynamicRegistration: false }],
    ['both-fail', { truncated: true, incomplete: true, scanMode: 'standard', hasDynamicRegistration: false }],
    ['legacy-meta', { truncated: false, incomplete: false, hasDynamicRegistration: false }],
    ['clean', { truncated: false, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false }],
  ])
  const report = await buildCheckupReport({
    entries,
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), byPluginMeta, warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  const expected = {
    'std-partial': {
      incomplete: true,
      truncated: true,
      readFailed: false,
      mode: 'standard',
      reason: '常规扫描触及上限（最多 200 文件 / 1 MB），可点击「深度扫描」仅对该插件扩大范围',
    },
    'deep-partial': {
      incomplete: true,
      truncated: true,
      readFailed: false,
      mode: 'deep',
      reason: '已扩大至深度扫描上限（最多 2000 文件 / 16 MB 或 3 秒），仍含超大构建产物，请按需手动决定是否休眠',
    },
    'read-fail': {
      incomplete: true,
      truncated: false,
      readFailed: true,
      mode: 'standard',
      reason: '有目录或文件读取失败（权限或占用），可点击「重试扫描」',
    },
    'both-fail': {
      incomplete: true,
      truncated: true,
      readFailed: true,
      mode: 'standard',
      reason: '扫描触发上限且部分目录或文件读取失败，可重试扫描',
    },
    'legacy-meta': { incomplete: false, truncated: false, readFailed: false, mode: 'standard', reason: null },
    'no-meta': { incomplete: false, truncated: false, readFailed: false, mode: 'standard', reason: null },
    clean: { incomplete: false, truncated: false, readFailed: false, mode: 'standard', reason: null },
  }
  for (const [entryId, facts] of Object.entries(expected)) {
    const row = byId.get(entryId)
    assert.ok(row, entryId)
    // The historic flag keeps its exact truncated || incomplete meaning.
    assert.equal(row.scanIncomplete, facts.incomplete, entryId)
    assert.equal(row.scanTruncated, facts.truncated, entryId)
    assert.equal(row.scanReadFailed, facts.readFailed, entryId)
    assert.equal(row.scanMode, facts.mode, entryId)
    assert.equal(row.scanReason, facts.reason, entryId)
  }
})

test('attributeTools: deepScanEntryIds only deep-scans the targeted plugin (task 9 A1)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-isolation-'))
  try {
    for (const [packageName, toolName] of [
      ['pkg-deep-a', 'deep_a_tool'],
      ['pkg-std-b', 'std_b_tool'],
    ]) {
      await writeFixture(root, 'node_modules/' + packageName + '/a-register.js', "defineTool({ name: '" + toolName + "', description: 'x' })\n")
      for (let index = 0; index < 204; index += 1) {
        await writeFixture(root, 'node_modules/' + packageName + '/src-' + String(index).padStart(3, '0') + '.js', 'export {}\n')
      }
    }
    const tools = [
      { name: 'deep_a_tool', description: 'a', parameters: { type: 'object' } },
      { name: 'std_b_tool', description: 'b', parameters: { type: 'object' } },
    ]
    const plugins = [
      { entryId: 'pkg-deep-a', name: 'pkg-deep-a' },
      { entryId: 'pkg-std-b', name: 'pkg-std-b' },
    ]
    const attribution = await attributeTools({ tools, plugins, profilePath: root, deepScanEntryIds: ['pkg-deep-a'] })
    const deepMeta = attribution.byPluginMeta.get('pkg-deep-a')
    const stdMeta = attribution.byPluginMeta.get('pkg-std-b')
    assert.equal(deepMeta.scanMode, 'deep')
    assert.equal(deepMeta.truncated, false)
    assert.equal(stdMeta.scanMode, 'standard')
    assert.equal(stdMeta.truncated, true)
    assert.equal(attribution.stats.truncatedPlugins, 1)
    assert.deepEqual(attribution.byTool.get('deep_a_tool'), ['pkg-deep-a'])
    assert.deepEqual(attribution.byTool.get('std_b_tool'), ['pkg-std-b'])
    const warningText = attribution.warnings.join('\n')
    assert.match(warningText, /pkg-std-b 源文件超过 200 个/)
    assert.equal(warningText.includes('pkg-deep-a 源文件超过 2000 个'), false)
    const report = await buildCheckupReport({
      entries: plugins,
      tools,
      usage: { unknown: false, byTool: new Map() },
      attribution,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('pkg-deep-a').scanIncomplete, false)
    assert.equal(byId.get('pkg-deep-a').scanMode, 'deep')
    assert.equal(byId.get('pkg-deep-a').scanReason, null)
    assert.equal(byId.get('pkg-std-b').scanIncomplete, true)
    assert.equal(byId.get('pkg-std-b').scanMode, 'standard')
    assert.match(byId.get('pkg-std-b').scanReason, /常规扫描触及上限/)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attributeTools: a completed deep scan upgrades the cross-request cache and never regresses (task 9 A1)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-cache-'))
  try {
    await writeFixture(root, 'node_modules/pkg-upgrade/a-register.js', "defineTool({ name: 'upgrade_tool', description: 'x' })\n")
    for (let index = 0; index < 204; index += 1) {
      await writeFixture(root, 'node_modules/pkg-upgrade/src-' + String(index).padStart(3, '0') + '.js', 'export {}\n')
    }
    const plugins = [{ entryId: 'pkg-upgrade', name: 'pkg-upgrade' }]
    const tools = [{ name: 'upgrade_tool', description: 'x' }]
    const standard = await attributeTools({ tools, plugins, profilePath: root })
    assert.equal(standard.byPluginMeta.get('pkg-upgrade').scanMode, 'standard')
    assert.equal(standard.byPluginMeta.get('pkg-upgrade').truncated, true)
    const deep = await attributeTools({ tools, plugins, profilePath: root, deepScanEntryIds: ['pkg-upgrade'] })
    assert.equal(deep.byPluginMeta.get('pkg-upgrade').scanMode, 'deep')
    assert.equal(deep.byPluginMeta.get('pkg-upgrade').truncated, false)
    // A later standard request reuses the fresh deep cache: the deep facts persist.
    const after = await attributeTools({ tools, plugins, profilePath: root })
    assert.equal(after.byPluginMeta.get('pkg-upgrade').scanMode, 'deep')
    assert.equal(after.byPluginMeta.get('pkg-upgrade').truncated, false)
    assert.equal(after.stats.truncatedPlugins, 0)
    // Editing a file invalidates the fingerprint: the standard budget applies again.
    await writeFixture(root, 'node_modules/pkg-upgrade/zz-touch.js', 'export {}\n')
    const rescanned = await attributeTools({ tools, plugins, profilePath: root })
    assert.equal(rescanned.byPluginMeta.get('pkg-upgrade').scanMode, 'standard')
    assert.equal(rescanned.byPluginMeta.get('pkg-upgrade').truncated, true)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attributeTools: deep scan skips a >2 MB file without starving later registrations (task 9 A1)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-giant-'))
  try {
    const packageDir = join(root, 'node_modules', 'pkg-giant')
    await mkdir(packageDir, { recursive: true })
    await writeFile(join(packageDir, 'a-bundle.js'), 'x'.repeat(2 * 1024 * 1024 + 1024), 'utf8')
    await writeFile(join(packageDir, 'z-register.js'), "defineTool({ name: 'giant_tail_tool', description: 'x' })\n", 'utf8')
    const plugins = [{ entryId: 'pkg-giant', name: 'pkg-giant' }]
    const tools = [{ name: 'giant_tail_tool', description: 'x' }]
    const attribution = await attributeTools({ tools, plugins, profilePath: root, deepScanEntryIds: ['pkg-giant'] })
    const meta = attribution.byPluginMeta.get('pkg-giant')
    assert.equal(meta.scanMode, 'deep')
    assert.equal(meta.truncated, true)
    assert.equal(meta.incomplete, false)
    assert.deepEqual(attribution.byTool.get('giant_tail_tool'), ['pkg-giant'])
    assert.equal(attribution.warnings.some((warning) => warning.includes('单文件超过 2 MB')), true)
    assert.equal(attribution.stats.truncatedPlugins, 1)
    const report = await buildCheckupReport({
      entries: plugins,
      tools,
      usage: { unknown: false, byTool: new Map() },
      attribution,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const row = report.plugins[0]
    assert.equal(row.scanTruncated, true)
    assert.equal(row.scanReadFailed, false)
    assert.equal(row.scanMode, 'deep')
    assert.match(row.scanReason, /已扩大至深度扫描上限/)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attributeTools: deep scan honours the 3000 ms soft budget, yields every 10 files and truncates the report (task 9 A1 / P2-2)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-budget-'))
  try {
    for (let index = 0; index < 90; index += 1) {
      await writeFixture(root, 'node_modules/pkg-budget/src-' + String(index).padStart(3, '0') + '.js', 'export {}\n')
    }
    await writeFixture(root, 'node_modules/pkg-budget/a-register.js', "defineTool({ name: 'budget_tool', description: 'x' })\n")
    const plugins = [{ entryId: 'pkg-budget', name: 'pkg-budget' }]
    const tools = [{ name: 'budget_tool', description: 'x' }]
    // Injected slow io: only readFile is delayed (~45 ms per file) so the real
    // 3000 ms production budget trips before this 91-file package is exhausted.
    // Coarse setImmediate accounting records how many files were read when the
    // scanner yielded, without changing the production 3000 ms budget itself.
    const realSetImmediate = globalThis.setImmediate
    const yieldPoints = []
    let reads = 0
    const slowIo = {
      readFile: async (file, encoding) => {
        await new Promise((resolve) => setTimeout(resolve, 45))
        reads += 1
        return readFile(file, encoding)
      },
    }
    globalThis.setImmediate = (callback) => {
      yieldPoints.push(reads)
      return realSetImmediate(callback)
    }
    let attribution
    try {
      attribution = await attributeTools({
        tools,
        plugins,
        profilePath: root,
        deepScanEntryIds: ['pkg-budget'],
        io: slowIo,
      })
    } finally {
      globalThis.setImmediate = realSetImmediate
    }
    const meta = attribution.byPluginMeta.get('pkg-budget')
    assert.equal(meta.scanMode, 'deep')
    assert.equal(meta.truncated, true)
    assert.equal(meta.incomplete, false)
    assert.equal(attribution.stats.truncatedPlugins, 1)
    // Truncation is time-based: the 91-file package was never fully read.
    assert.equal(attribution.stats.filesRead < 91, true)
    assert.equal(attribution.stats.filesRead > 10, true)
    assert.equal(attribution.warnings.some((warning) => warning.includes('耗时预算')), true)
    // The deep loop yields through setImmediate every 10 processed files, so at
    // least three observed yield points must line up with the read counter.
    const perTen = yieldPoints.filter((count) => count > 0 && count % 10 === 0)
    assert.equal(perTen.length >= 3, true, 'expected a setImmediate yield every 10 files, saw ' + yieldPoints.join(','))
    assert.equal(perTen.some((count) => count >= 30), true)
    // The read counter and the yield counter must agree: yields happen after the
    // tenth, twentieth, thirtieth... completed file read.
    assert.equal(yieldPoints.includes(10), true)
    const report = await buildCheckupReport({
      entries: plugins,
      tools,
      usage: { unknown: false, byTool: new Map() },
      attribution,
      now: new Date('2026-12-08T03:00:00.000Z'),
    })
    const row = report.plugins[0]
    assert.equal(row.scanIncomplete, true)
    assert.equal(row.scanTruncated, true)
    assert.equal(row.scanReadFailed, false)
    assert.equal(row.scanMode, 'deep')
    assert.match(row.scanReason, /3 秒/)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('buildCheckupReport: compat summary, era tags, release dates and tool error rates', async () => {
  const entries = [
    {
      entryId: 'bad',
      name: 'dsh-bad',
      version: '1.0.0',
      enabled: true,
      engines: { dsh: '^0.2.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      installationBundle: true,
    },
    {
      entryId: 'rc',
      name: 'dsh-rc',
      version: '2.0.0',
      enabled: true,
      engines: { dsh: '>=0.3.0-rc.1 <0.3.0' },
    },
    {
      entryId: 'exempt',
      name: 'dsh-exempt',
      version: '3.0.0',
      enabled: true,
      engines: { dsh: '^0.2.0' },
    },
    { entryId: 'tool', name: 'dsh-tool', version: '4.0.0', enabled: true },
  ]
  const tool = { name: 'demo_tool', description: 'demo', parameters: { type: 'object' } }
  const report = await buildCheckupReport({
    entries,
    tools: [tool],
    usage: {
      unknown: false,
      byTool: new Map([['demo_tool', { count: 4, errorCount: 2, lastUsedAt: '2026-12-06T00:00:00.000Z' }]]),
    },
    attribution: {
      byPlugin: new Map([['tool', [tool]]]),
      byTool: new Map([['demo_tool', ['tool']]]),
      warnings: [],
    },
    runtimeVersion: '0.3.0-rc.1',
    exemptions: { 'dsh-exempt@3.0.0': ['0.3.0-rc.1'] },
    releaseCache: {
      'dsh-bad@1.0.0': {
        publishedAt: '2026-01-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
      },
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(report.summary.runtimeVersion, '0.3.0-rc.1')
  assert.equal(report.summary.compatIssueCount, 2)
  assert.deepEqual(report.summary.compatCounts, {
    bundleSkipped: 1,
    rowDenied: 0,
    loadFailed: 0,
    rcRisk: 1,
    exempted: 1,
    highFriction: 1,
  })
  assert.equal(report.summary.releaseCacheCheckedAt, '2026-12-07T03:00:00.000Z')
  assert.equal(report.summary.milestones.length, 4)
  assert.deepEqual(
    report.summary.milestones.map((milestone) => milestone.id),
    ['dsh-0.3', 'ds-v4.1-suite', 'ds-v4', 'dsh-0.2'],
  )

  const bad = byId.get('bad')
  assert.equal(bad.compat.status, 'bundle-skipped')
  assert.equal(bad.compat.layer, 'bundle')
  assert.equal(bad.compat.installationBundle, true)
  assert.match(bad.compat.reason, /engines[.]dsh 要求/)
  assert.equal(typeof bad.compat.repairHint, 'string')
  assert.equal(bad.compat.upgradeCommand, null)
  assert.equal(bad.publishedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(bad.releaseDateSource, 'npm')
  assert.equal(bad.eraTags[0].id, 'pre-dsh-0.3')
  assert.equal(bad.eraTags[1].id, 'pre-ds-v4')

  const rc = byId.get('rc')
  assert.equal(rc.compat.status, 'rc-risk')
  assert.equal(rc.eraTags.some((tag) => tag.id === 'rc-risk'), true)

  const exempt = byId.get('exempt')
  assert.equal(exempt.compat.status, 'exempted')

  const toolRow = byId.get('tool')
  assert.equal(toolRow.compat.status, 'ok')
  assert.equal(toolRow.toolErrorCount, 2)
  assert.equal(toolRow.toolErrorRate, 0.5)
  assert.equal(toolRow.highFriction, true)
  assert.equal(toolRow.tools[0].errorCount, 2)
  assert.equal(toolRow.publishedAt, null)
  assert.equal(toolRow.releaseDateSource, null)
})

test('buildCheckupReport: summary carries 轻装 self version and an offline self-update hint', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  }
  const newer = '99.0.0'
  const selfKey = 'dsh-plugin-slim@' + SELF_VERSION

  const plain = await buildCheckupReport(base)
  assert.equal(plain.summary.selfVersion, SELF_VERSION)
  assert.equal(plain.summary.selfLatestVersion, null)
  assert.equal(plain.summary.selfUpdateAvailable, false)

  // The on-demand release cache is the offline source of truth.
  const fromCache = await buildCheckupReport({
    ...base,
    releaseCache: {
      [selfKey]: {
        publishedAt: '2026-06-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: newer,
      },
    },
  })
  assert.equal(fromCache.summary.selfLatestVersion, newer)
  assert.equal(fromCache.summary.selfUpdateAvailable, true)

  // An explicit option wins over the cache (used by tests and future host hints).
  const overridden = await buildCheckupReport({
    ...base,
    selfLatestVersion: '0.0.1',
    releaseCache: {
      [selfKey]: {
        publishedAt: '2026-06-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: newer,
      },
    },
  })
  assert.equal(overridden.summary.selfLatestVersion, '0.0.1')
  assert.equal(overridden.summary.selfUpdateAvailable, false)

  // Invalid cache/option values never turn into a bogus update badge.
  const invalid = await buildCheckupReport({ ...base, selfLatestVersion: 'latest' })
  assert.equal(invalid.summary.selfLatestVersion, null)
  assert.equal(invalid.summary.selfUpdateAvailable, false)
})
