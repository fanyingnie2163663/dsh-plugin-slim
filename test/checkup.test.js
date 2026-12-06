import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { attributeTools, packageSegments } from '../lib/attribution.js'
import { buildCheckupReport } from '../lib/checkup.js'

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
  })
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
