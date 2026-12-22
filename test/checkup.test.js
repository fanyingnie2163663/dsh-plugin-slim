import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  SCAN_INTENSITY_TIERS,
  attributeTools,
  clearPackageScanCache,
  packageSegments,
} from '../lib/attribution.js'
import { SELF_VERSION, buildCheckupReport, buildSelfUpdate, selfInstalledVersionOf } from '../lib/checkup.js'
import { createHostAdapter } from '../lib/host.js'

const STATUS_ORDER = [
  'idle-heavy',
  'heavy-unknown',
  'active-heavy',
  'unloaded',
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

test('buildCheckupReport: truncated usage never turns zero observations into idle-heavy (P0-1)', async () => {
  const tool = (name) => ({ name, description: name, parameters: { type: 'object' } })
  const entries = [
    { entryId: 'idle-candidate', name: 'pkg-idle-candidate', enabled: true },
    { entryId: 'active', name: 'pkg-active', enabled: true },
    { entryId: 'sleeping', name: 'pkg-sleeping', enabled: false },
    { entryId: 'scan-partial', name: 'pkg-scan-partial', enabled: true },
    { entryId: 'heuristic', name: 'pkg-heuristic', enabled: true },
  ]
  const byPlugin = new Map([
    ['idle-candidate', [{ ...tool('candidate_tool'), attributionConfidence: 'exact' }]],
    ['active', [{ ...tool('active_tool'), attributionConfidence: 'exact' }]],
    ['scan-partial', [{ ...tool('partial_tool'), attributionConfidence: 'exact' }]],
    ['heuristic', [{ ...tool('heuristic_tool'), attributionConfidence: 'heuristic' }]],
  ])
  const byTool = new Map([
    ['candidate_tool', ['idle-candidate']],
    ['active_tool', ['active']],
    ['partial_tool', ['scan-partial']],
    ['heuristic_tool', ['heuristic']],
  ])
  // scan-partial's own source scan was truncated, so it is unconfirmed even
  // without usage truncation. heuristic is a non-exact attribution row.
  const byPluginMeta = new Map([
    ['scan-partial', { truncated: true, incomplete: false, hasDynamicRegistration: false }],
  ])
  const base = {
    entries,
    tools: [tool('candidate_tool'), tool('active_tool'), tool('partial_tool'), tool('heuristic_tool')],
    usage: {
      unknown: false,
      byTool: new Map([['active_tool', { count: 7, lastUsedAt: '2026-12-06T18:00:00.000Z' }]]),
    },
    attribution: { byPlugin, byTool, byPluginMeta, warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  }

  // Complete usage window: zero observed calls + exact attribution -> idle-heavy.
  const complete = await buildCheckupReport(base)
  const completeById = new Map(complete.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(complete.summary.usageTruncated, false)
  assert.equal(complete.summary.dataComplete, true)
  assert.equal(complete.summary.usageWindowLabel, '近 30 天')
  assert.equal(completeById.get('idle-candidate').status, 'idle-heavy')
  assert.equal(complete.summary.idleHeavyPlugins, 1)
  assert.ok(complete.summary.idleHeavyTools > 0)
  assert.ok(complete.summary.idleHeavyTokens > 0)
  assert.ok(complete.summary.reduciblePercent > 0)
  // Existing red lines are unchanged without usage truncation: an incomplete
  // scan or a heuristic attribution stays heavy-unknown and out of idleHeavy*.
  assert.equal(completeById.get('scan-partial').scanIncomplete, true)
  assert.equal(completeById.get('scan-partial').status, 'heavy-unknown')
  assert.equal(completeById.get('heuristic').status, 'heavy-unknown')

  // Truncated usage window: the very same zero observations are unconfirmed
  // (calls may exist beyond the cap), so the row is heavy-unknown (待确认) and
  // every sleep-suggestion aggregate stays empty.
  const truncated = await buildCheckupReport({ ...base, diagnostics: { usageTruncated: true } })
  const byId = new Map(truncated.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(truncated.summary.usageTruncated, true)
  // A pure usage cap is not a read failure: dataComplete and the degradation
  // list stay untouched, only the usage window label changes (existing contract).
  assert.equal(truncated.summary.dataComplete, true)
  assert.deepEqual(truncated.summary.degradedReasons, [])
  assert.equal(truncated.summary.usageWindowLabel, '最近 300 次会话')
  assert.equal(byId.get('idle-candidate').used30d, 0)
  assert.equal(byId.get('idle-candidate').status, 'heavy-unknown')
  assert.notEqual(byId.get('idle-candidate').status, 'idle-heavy')
  assert.equal(truncated.summary.idleHeavyPlugins, 0)
  assert.equal(truncated.summary.idleHeavyTools, 0)
  assert.equal(truncated.summary.idleHeavyChars, 0)
  assert.equal(truncated.summary.idleHeavyTokens, 0)
  assert.equal(truncated.summary.reduciblePercent, 0)
  assert.equal(truncated.summary.pendingSleepIdlePlugins, 0)
  assert.equal(truncated.summary.pendingSleepIdleTokens, 0)
  assert.equal(truncated.plugins.some((plugin) => plugin.status === 'idle-heavy'), false)
  // Unrelated semantics stay intact: observed calls still win, sleeping stays sleeping.
  assert.equal(byId.get('active').used30d, 7)
  assert.equal(byId.get('active').status, 'active-heavy')
  assert.equal(byId.get('sleeping').status, 'sleeping')
  // Unconfirmed rows stay heavy-unknown under truncation as well.
  assert.equal(byId.get('scan-partial').scanIncomplete, true)
  assert.equal(byId.get('scan-partial').status, 'heavy-unknown')
  assert.equal(byId.get('heuristic').status, 'heavy-unknown')

  // All six scan tiers share the same honesty rule: whatever the session cap,
  // a truncated window + zero observations is heavy-unknown, never idle-heavy.
  for (const [tierId, tier] of Object.entries(SCAN_INTENSITY_TIERS)) {
    const tierReport = await buildCheckupReport({
      ...base,
      scanIntensity: tierId,
      diagnostics: { usageTruncated: true },
    })
    assert.equal(tierReport.summary.usageTruncated, true, tierId)
    assert.equal(tierReport.summary.sessionLimit, tier.maxSessions, tierId)
    assert.equal(tierReport.summary.idleHeavyPlugins, 0, tierId)
    assert.equal(tierReport.plugins.some((plugin) => plugin.status === 'idle-heavy'), false, tierId)
    assert.equal(
      new Map(tierReport.plugins.map((plugin) => [plugin.entryId, plugin])).get('idle-candidate').status,
      'heavy-unknown',
      tierId,
    )
  }

  // Unknown usage stays heavy-unknown whether or not the window was truncated.
  const unknown = await buildCheckupReport({
    ...base,
    usage: { unknown: true, byTool: new Map() },
    diagnostics: { usageTruncated: true },
  })
  assert.equal(unknown.summary.usageKnown, false)
  assert.equal(unknown.summary.idleHeavyPlugins, 0)
  assert.equal(new Map(unknown.plugins.map((plugin) => [plugin.entryId, plugin])).get('idle-candidate').status, 'heavy-unknown')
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

test('buildCheckupReport: shared tools kept by another enabled plugin are not reducible (P0-2)', async () => {
  const tool = (name) => ({ name, description: name, parameters: { type: 'object' } })
  const tools = [
    tool('shared_active_tool'),
    tool('active_only_tool'),
    tool('idle_only_tool'),
    tool('shared_protected_tool'),
    tool('shared_idle_tool'),
  ]
  const exact = (name) => ({ ...tools.find((row) => row.name === name), attributionConfidence: 'exact' })
  const rowOf = (report, entryId, name) =>
    report.plugins.find((plugin) => plugin.entryId === entryId).tools.find((row) => row.name === name)
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'idle-active', name: 'pkg-idle-active', enabled: true },
      { entryId: 'active', name: 'pkg-active', enabled: true },
      { entryId: 'idle-solo', name: 'pkg-idle-solo', enabled: true },
      { entryId: 'idle-protected', name: 'pkg-idle-protected', enabled: true },
      { entryId: 'protected-owner', name: 'pkg-protected-owner', enabled: true, protected: true },
      { entryId: 'idle-share-a', name: 'pkg-idle-share-a', enabled: true },
      { entryId: 'idle-share-b', name: 'pkg-idle-share-b', enabled: true },
    ],
    tools,
    usage: {
      unknown: false,
      byTool: new Map([['active_only_tool', { count: 5, lastUsedAt: '2026-12-06T18:00:00.000Z' }]]),
    },
    attribution: {
      byPlugin: new Map([
        ['idle-active', [exact('shared_active_tool'), exact('idle_only_tool')]],
        ['active', [exact('shared_active_tool'), exact('active_only_tool')]],
        ['idle-solo', [exact('shared_active_tool')]],
        ['idle-protected', [exact('shared_protected_tool')]],
        ['protected-owner', [exact('shared_protected_tool')]],
        ['idle-share-a', [exact('shared_idle_tool')]],
        ['idle-share-b', [exact('shared_idle_tool')]],
      ]),
      byTool: new Map([
        ['shared_active_tool', ['idle-active', 'active']],
        ['active_only_tool', ['active']],
        ['idle_only_tool', ['idle-active']],
        ['shared_protected_tool', ['idle-protected', 'protected-owner']],
        ['shared_idle_tool', ['idle-share-a', 'idle-share-b']],
      ]),
      warnings: [],
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  // Classification is untouched: a zero-usage exact plugin is still idle-heavy
  // even when its only tools stay loaded through another provider.
  assert.equal(byId.get('idle-solo').status, 'idle-heavy')
  assert.equal(byId.get('idle-protected').status, 'idle-heavy')
  assert.equal(byId.get('active').status, 'active-heavy')
  assert.equal(byId.get('protected-owner').status, 'protected')
  assert.equal(byId.get('protected-owner').tools.some((row) => row.name === 'shared_protected_tool'), true)
  assert.equal(report.summary.idleHeavyPlugins, 5)

  // Only tools whose entire enabled provider set is idle-heavy remain reducible:
  // shared_active_tool is still kept by active, shared_protected_tool by the
  // protected provider, and shared_idle_tool is shared inside the idle set once.
  const expectedChars = rowOf(report, 'idle-active', 'idle_only_tool').chars + rowOf(report, 'idle-share-a', 'shared_idle_tool').chars
  const expectedTokens =
    rowOf(report, 'idle-active', 'idle_only_tool').estimatedTokens +
    rowOf(report, 'idle-share-a', 'shared_idle_tool').estimatedTokens
  assert.equal(report.summary.idleHeavyTools, 2)
  assert.equal(report.summary.idleHeavyChars, expectedChars)
  assert.equal(report.summary.idleHeavyTokens, expectedTokens)
  assert.equal(report.summary.reduciblePercent, Math.round((expectedChars / report.summary.alwaysLoadedChars) * 100))
  const perPluginIdleTools = report.plugins
    .filter((plugin) => plugin.status === 'idle-heavy')
    .reduce((sum, plugin) => sum + plugin.alwaysLoadedTools, 0)
  assert.equal(perPluginIdleTools, 6)
  assert.ok(perPluginIdleTools > report.summary.idleHeavyTools)

  // When the idle plugin only holds a tool another enabled plugin keeps, the
  // idle-heavy set frees nothing: tools/tokens/chars/reduciblePercent are 0.
  const solo = await buildCheckupReport({
    entries: [
      { entryId: 'idle-solo', name: 'pkg-idle-solo', enabled: true },
      { entryId: 'active', name: 'pkg-active', enabled: true },
    ],
    tools: [tool('shared_active_tool'), tool('active_only_tool')],
    usage: {
      unknown: false,
      byTool: new Map([['active_only_tool', { count: 5, lastUsedAt: '2026-12-06T18:00:00.000Z' }]]),
    },
    attribution: {
      byPlugin: new Map([
        ['idle-solo', [exact('shared_active_tool')]],
        ['active', [exact('shared_active_tool'), exact('active_only_tool')]],
      ]),
      byTool: new Map([
        ['shared_active_tool', ['idle-solo', 'active']],
        ['active_only_tool', ['active']],
      ]),
      warnings: [],
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  assert.equal(solo.plugins.find((plugin) => plugin.entryId === 'idle-solo').status, 'idle-heavy')
  assert.equal(solo.summary.idleHeavyPlugins, 1)
  assert.equal(solo.summary.idleHeavyTools, 0)
  assert.equal(solo.summary.idleHeavyChars, 0)
  assert.equal(solo.summary.idleHeavyTokens, 0)
  assert.equal(solo.summary.reduciblePercent, 0)
})

test('buildCheckupReport: pendingSleepIdle excludes tools still provided by a non-pending enabled plugin (P0-2)', async () => {
  const tool = (name) => ({ name, description: name, parameters: { type: 'object' } })
  const tools = [tool('pending_shared_tool'), tool('pending_a_only'), tool('pending_b_only')]
  const attributed = (names) =>
    names.map((name) => ({ ...tools.find((row) => row.name === name), attributionConfidence: 'exact' }))
  const tokenOf = (report, entryId, name) =>
    report.plugins.find((plugin) => plugin.entryId === entryId).tools.find((row) => row.name === name).estimatedTokens
  const base = {
    entries: [
      { entryId: 'pending-a', name: 'pkg-pending-a', enabled: true },
      { entryId: 'pending-b', name: 'pkg-pending-b', enabled: true },
    ],
    tools,
    usage: { unknown: false, byTool: new Map() },
    attribution: {
      byPlugin: new Map([
        ['pending-a', attributed(['pending_shared_tool', 'pending_a_only'])],
        ['pending-b', attributed(['pending_shared_tool', 'pending_b_only'])],
      ]),
      byTool: new Map([
        ['pending_shared_tool', ['pending-a', 'pending-b']],
        ['pending_a_only', ['pending-a']],
        ['pending_b_only', ['pending-b']],
      ]),
      warnings: [],
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  }

  // Only pending-a is written to sleep; pending-b stays running and still
  // provides pending_shared_tool, so only pending_a_only is actually freed.
  const partial = await buildCheckupReport({ ...base, configuredDisabled: new Map([['pending-a', true]]) })
  assert.equal(partial.summary.pendingSleepIdlePlugins, 1)
  assert.equal(partial.summary.pendingSleepIdleTokens, tokenOf(partial, 'pending-a', 'pending_a_only'))
  // idleHeavy* still counts the whole idle set (shared tool once).
  assert.equal(partial.summary.idleHeavyPlugins, 2)
  assert.equal(partial.summary.idleHeavyTools, 3)
  assert.equal(
    partial.summary.idleHeavyTokens,
    tokenOf(partial, 'pending-a', 'pending_shared_tool') +
      tokenOf(partial, 'pending-a', 'pending_a_only') +
      tokenOf(partial, 'pending-b', 'pending_b_only'),
  )

  // Both written to sleep: no remaining provider keeps the shared tool, so it
  // counts once in the pending-sleep account again.
  const all = await buildCheckupReport({
    ...base,
    configuredDisabled: new Map([
      ['pending-a', true],
      ['pending-b', true],
    ]),
  })
  assert.equal(all.summary.pendingSleepIdlePlugins, 2)
  assert.equal(
    all.summary.pendingSleepIdleTokens,
    tokenOf(all, 'pending-a', 'pending_shared_tool') +
      tokenOf(all, 'pending-a', 'pending_a_only') +
      tokenOf(all, 'pending-b', 'pending_b_only'),
  )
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
  assert.equal(truncated.summary.usageWindowLabel, '最近 300 次会话')
  assert.deepEqual(truncated.summary.degradedReasons, [])

  const withDirs = await buildCheckupReport({ ...base, snapshotsDir: '/tmp/slim/snapshots', maxSnapshots: 20 })
  assert.equal(withDirs.summary.snapshotsDir, '/tmp/slim/snapshots')
})

test('buildCheckupReport: cuaEnabled diagnostics reaches browser-automation native coverage', async () => {
  const entries = [
    { entryId: 'ui-cua', name: '@deepseek-ai/dsh-cua', enabled: true, source: 'loader', pluginOrigin: 'official' },
    { entryId: 'cua-provider-registry', name: '@deepseek-ai/dsh-computer-use', enabled: true, source: 'loader', pluginOrigin: 'official' },
    { entryId: 'cua-windows', name: '@deepseek-ai/dsh-cua-windows', enabled: true, source: 'loader', pluginOrigin: 'official' },
    { entryId: 'cua-animations', name: '@deepseek-ai/dsh-cua-animations', enabled: true, source: 'loader', pluginOrigin: 'official' },
    { entryId: 'ui-sidebar-browser', name: '@deepseek-ai/dsh-client-ui-sidebar-browser', enabled: true, source: 'loader', pluginOrigin: 'official' },
    { entryId: 'ego-browser', name: 'dsh-ego-browser', enabled: true, source: 'loader', pluginOrigin: 'community', description: 'Agent 浏览器：把浏览器自动化封装为 37 个 ego_* 结构化工具，内置 ego-lite 运行时' },
  ]
  const toolRows = [{ name: 'ego_status', description: 'browser automation helper: playwright, css selector, DOM, chrome devtools' }]
  const attribution = { byPlugin: new Map([['ego-browser', toolRows]]), byTool: new Map([['ego_status', ['ego-browser']]]), warnings: [] }
  const base = { entries, tools: toolRows, attribution, usage: { unknown: false, byTool: new Map() }, runtimeVersion: '0.3.0-rc.3' }

  const on = await buildCheckupReport({ ...base, diagnostics: { cuaEnabled: true } })
  const onGroup = on.overlapGroups.find((group) => group.domainId === 'browser-automation')
  assert.ok(onGroup)
  assert.equal(onGroup.nativeTarget.enabledInHost, true)
  assert.equal(onGroup.primaryEntryId, 'ui-cua')
  assert.deepEqual(onGroup.redundantEntryIds, ['ego-browser'])
  assert.equal(onGroup.members.some((member) => member.entryId === 'ui-sidebar-browser'), false, 'sidebar panel is not a provider')

  const off = await buildCheckupReport({ ...base, diagnostics: { cuaEnabled: false } })
  const offGroup = off.overlapGroups.find((group) => group.domainId === 'browser-automation')
  assert.ok(offGroup)
  assert.equal(offGroup.nativeTarget.enabledInHost, false)
  assert.match(offGroup.nativeTarget.note, /未开启/)
  assert.equal(offGroup.members.some((member) => member.official === true), false)
  assert.equal(offGroup.primaryEntryId, 'ego-browser')
  assert.deepEqual(offGroup.redundantEntryIds, [])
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
    // ... but the package is walked and its source read only once. The missing
    // package.json is probed with lstat (not readFile), so only index.js is read.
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
    // More than 500 source files AND more than 6 MB of source text: both
    // standard-tier caps trip for a single plugin, which must still be counted
    // only once (A3).
    const sourceLine = 'x'.repeat(13000)
    for (let index = 0; index < 505; index += 1) {
      await writeFile(join(packageDir, 'src-' + String(index).padStart(3, '0') + '.js'), sourceLine, 'utf8')
    }
    const tools = [{ name: 'never_registered_tool', description: 'never matched' }]
    const plugins = [{ entryId: 'pkg-truncated', name: 'pkg-truncated', enabled: true }]
    const attribution = await attributeTools({ tools, plugins, profilePath })
    assert.equal(attribution.warnings.some((warning) => warning.includes('源文件超过 500 个')), true)
    assert.equal(attribution.warnings.some((warning) => warning.includes('源码超过 6 MB')), true)
    assert.equal(attribution.stats.truncatedPlugins, 1)
    assert.equal(attribution.stats.filesRead > 0, true)
    assert.equal(attribution.stats.filesRead < 500, true)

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
    assert.deepEqual(adapter.getDiagnostics(), {
      entriesDegraded: true,
      toolsDegraded: false,
      usageTruncated: false,
      toolsProbeDetail: null,
    })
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
      scanTier: 'standard',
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
      for (let index = 0; index < 505; index += 1) {
        await writeFile(join(truncatedDir, 'src-' + String(index).padStart(3, '0') + '.js'), 'export {}\n', 'utf8')
      }
      const truncatedPlugins = [{ entryId: 'pkg-cache-trunc', name: 'pkg-cache-trunc' }]
      const firstTruncated = await attributeTools({ tools: [{ name: 'never_tool' }], plugins: truncatedPlugins, profilePath: truncatedRoot })
      const secondTruncated = await attributeTools({ tools: [{ name: 'never_tool' }], plugins: truncatedPlugins, profilePath: truncatedRoot })
      for (const result of [firstTruncated, secondTruncated]) {
        assert.equal(result.stats.truncatedPlugins, 1)
        assert.equal(result.warnings.some((warning) => warning.includes('源文件超过 500 个')), true)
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
      reason: '常规扫描触及上限（最多 500 文件 / 6 MB），可点击「深度扫描」仅对该插件扩大范围',
    },
    'deep-partial': {
      incomplete: true,
      truncated: true,
      readFailed: false,
      mode: 'deep',
      reason: '已扩大至深度扫描上限（最多 2000 文件 / 16 MB 或 5 秒），仍含超大构建产物，请按需手动决定是否休眠',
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
      for (let index = 0; index < 504; index += 1) {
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
    assert.match(warningText, /pkg-std-b 源文件超过 500 个/)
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
    for (let index = 0; index < 504; index += 1) {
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

test('attributeTools: deep scan honours the 5000 ms soft budget, yields every 10 files and truncates the report (task 9 A1 / P2-2)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-budget-'))
  try {
    for (let index = 0; index < 140; index += 1) {
      await writeFixture(root, 'node_modules/pkg-budget/src-' + String(index).padStart(3, '0') + '.js', 'export {}\n')
    }
    await writeFixture(root, 'node_modules/pkg-budget/a-register.js', "defineTool({ name: 'budget_tool', description: 'x' })\n")
    const plugins = [{ entryId: 'pkg-budget', name: 'pkg-budget' }]
    const tools = [{ name: 'budget_tool', description: 'x' }]
    // Injected slow io: source readFile calls are delayed (~45 ms per file) so
    // the real 5000 ms production budget trips before this 141-file package is
    // exhausted. The manifest probe is answered immediately and not counted.
    // Coarse setImmediate accounting records how many files were read when the
    // scanner yielded, without changing the production 5000 ms budget itself.
    const realSetImmediate = globalThis.setImmediate
    const yieldPoints = []
    let reads = 0
    const slowIo = {
      readFile: async (file, encoding) => {
        if (String(file).endsWith('package.json')) return readFile(file, encoding)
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
    // Truncation is time-based: the 141-file package was never fully read.
    assert.equal(attribution.stats.filesRead < 141, true)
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
    // Task 21: the deep tier now carries a 5000 ms soft budget (was 3000 ms).
    assert.match(row.scanReason, /5 秒/)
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
  assert.equal(report.summary.milestones.length, 5)
  assert.deepEqual(
    report.summary.milestones.map((milestone) => milestone.id),
    ['ds-v4.1-flash-1214', 'dsh-0.3', 'ds-v4.1-suite', 'ds-v4', 'dsh-0.2'],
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

test('buildCheckupReport: compatible update status is per-runtime and honest', async () => {
  const runtimeVersion = '0.3.0-rc.2'
  const entries = [
    { entryId: 'avail', name: 'pkg-avail', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'none-null', name: 'pkg-none-null', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'none-equal', name: 'pkg-none-equal', version: '2.0.0', source: 'npm', enabled: true },
    { entryId: 'none-lower', name: 'pkg-none-lower', version: '2.0.0', source: 'npm', enabled: true },
    { entryId: 'mismatch', name: 'pkg-mismatch', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'legacy', name: 'pkg-legacy', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'no-cache', name: 'pkg-no-cache', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'protected', name: '@deepseek-ai/dsh-core', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'user-protected', name: 'pkg-user-protected', version: '1.0.0', source: 'npm', enabled: true },
    { entryId: 'local', name: 'pkg-local', version: 'file:../pkg-local', source: 'npm', enabled: true },
    { entryId: 'invalid-target', name: 'pkg-invalid-target', version: '1.0.0', source: 'npm', enabled: true },
  ]
  const releaseCache = {
    'pkg-avail@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      latestVersion: '1.5.0',
      compatibleLatestVersion: '1.2.0',
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-none-null@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: null,
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-none-equal@2.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: '2.0.0',
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-none-lower@2.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: '1.9.0',
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-mismatch@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: '1.2.0',
      compatibleCheckedRuntime: '0.2.9',
    },
    'pkg-legacy@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      latestVersion: '2.0.0',
    },
    '@deepseek-ai/dsh-core@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: '2.0.0',
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-user-protected@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: '2.0.0',
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-local@file:../pkg-local': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      compatibleLatestVersion: '2.0.0',
      compatibleCheckedRuntime: runtimeVersion,
    },
    'pkg-invalid-target@1.0.0': {
      publishedAt: '2026-01-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      latestVersion: 'next',
      compatibleLatestVersion: 'latest',
      compatibleCheckedRuntime: runtimeVersion,
    },
  }
  const base = {
    entries,
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    runtimeVersion,
    releaseCache,
    userProtectedIds: ['user-protected'],
    now: new Date('2026-12-07T03:00:00.000Z'),
  }
  const report = await buildCheckupReport(base)
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  const avail = byId.get('avail')
  assert.equal(avail.latestVersion, '1.5.0')
  assert.equal(avail.compatibleUpdateStatus, 'available')
  assert.equal(avail.compatibleUpdateVersion, '1.2.0')
  for (const entryId of ['none-null', 'none-equal', 'none-lower']) {
    const row = byId.get(entryId)
    assert.equal(row.compatibleUpdateStatus, 'none', entryId)
    assert.equal(row.compatibleUpdateVersion, null, entryId)
  }
  assert.equal(byId.get('none-null').latestVersion, null)
  for (const entryId of [
    'mismatch',
    'legacy',
    'no-cache',
    'protected',
    'user-protected',
    'local',
    'invalid-target',
  ]) {
    const row = byId.get(entryId)
    assert.equal(row.compatibleUpdateStatus, 'unchecked', entryId)
    assert.equal(row.compatibleUpdateVersion, null, entryId)
  }
  assert.equal(byId.get('legacy').latestVersion, '2.0.0')
  assert.equal(byId.get('no-cache').latestVersion, null)
  assert.equal(byId.get('invalid-target').latestVersion, null)
  for (const plugin of report.plugins) {
    assert.equal(typeof plugin.latestVersion === 'string' || plugin.latestVersion === null, true)
    assert.equal(['unchecked', 'available', 'none'].includes(plugin.compatibleUpdateStatus), true)
    assert.equal(typeof plugin.compatibleUpdateVersion === 'string' || plugin.compatibleUpdateVersion === null, true)
  }

  // Changing the live DSH runtime invalidates the previous conclusion.
  const changed = await buildCheckupReport({ ...base, runtimeVersion: '0.3.0' })
  const changedAvail = changed.plugins.find((plugin) => plugin.entryId === 'avail')
  assert.equal(changedAvail.compatibleUpdateStatus, 'unchecked')
  assert.equal(changedAvail.compatibleUpdateVersion, null)
  // No runtime at all is also unchecked, never a guessed match.
  const noRuntime = await buildCheckupReport({ ...base, runtimeVersion: null })
  assert.equal(noRuntime.plugins.find((plugin) => plugin.entryId === 'avail').compatibleUpdateStatus, 'unchecked')
})

test('buildCheckupReport: release cache Map input preserves compatibility metadata and drops malformed values', async () => {
  const releaseCache = new Map([
    [
      'pkg-map@1.0.0',
      {
        publishedAt: '2026-05-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: '1.2.0',
        compatibleLatestVersion: '1.2.0',
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    ],
    [
      'pkg-bad@1.0.0',
      {
        publishedAt: '2026-05-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: 'next',
        compatibleLatestVersion: '1.0.0-..',
        compatibleCheckedRuntime: 123,
      },
    ],
  ])
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'map', name: 'pkg-map', version: '1.0.0', source: 'npm', enabled: true },
      { entryId: 'bad', name: 'pkg-bad', version: '1.0.0', source: 'npm', enabled: true },
    ],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    runtimeVersion: '0.3.0-rc.2',
    releaseCache,
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('map').latestVersion, '1.2.0')
  assert.equal(byId.get('map').compatibleUpdateStatus, 'available')
  assert.equal(byId.get('map').compatibleUpdateVersion, '1.2.0')
  assert.equal(byId.get('bad').latestVersion, null)
  assert.equal(byId.get('bad').compatibleUpdateStatus, 'unchecked')
  assert.equal(byId.get('bad').compatibleUpdateVersion, null)
})

test('buildCheckupReport: installation bundles, local semver rows and invalid versions stay unchecked', async () => {
  const releaseCache = new Map([
    [
      'pkg-bundle@1.0.0',
      {
        publishedAt: '2026-05-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        compatibleLatestVersion: '2.0.0',
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    ],
    [
      'pkg-local-semver@1.0.0',
      {
        publishedAt: '2026-05-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        compatibleLatestVersion: '2.0.0',
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    ],
    [
      'pkg-missing-ver@',
      {
        publishedAt: '2026-05-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        compatibleLatestVersion: null,
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    ],
  ])
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'bundle', name: 'pkg-bundle', version: '1.0.0', source: 'npm', enabled: true, installationBundle: true },
      { entryId: 'local-semver', name: 'pkg-local-semver', version: '1.0.0', source: 'local', enabled: true },
      { entryId: 'missing-ver', name: 'pkg-missing-ver', version: null, source: 'npm', enabled: true },
    ],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    runtimeVersion: '0.3.0-rc.2',
    releaseCache,
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('bundle').compatibleUpdateStatus, 'unchecked')
  assert.equal(byId.get('bundle').compatibleUpdateVersion, null)
  assert.equal(byId.get('local-semver').compatibleUpdateStatus, 'unchecked')
  assert.equal(byId.get('local-semver').compatibleUpdateVersion, null)
  assert.equal(byId.get('missing-ver').compatibleUpdateStatus, 'unchecked')
  assert.equal(byId.get('missing-ver').compatibleUpdateVersion, null)
})

test('buildCheckupReport: wires overlapGroups, plugin overlaps, 6 summary counts and never leaks tool parameters', async () => {
  const report = await buildCheckupReport({
    entries: [
      {
        entryId: 'tool-web',
        name: '@deepseek-ai/dsh-tool-web',
        version: '0.3.0-rc.2',
        description: 'DSH 内置联网搜索与网页抓取',
        enabled: true,
        builtin: true,
      },
      {
        entryId: 'legacy-search',
        name: 'dsh-legacy-search',
        version: '0.9.0',
        description: '实时联网搜索互联网网页并抓取内容',
        rawDescription: 'Real-time web search and webpage crawler',
        keywords: ['web-search', 'crawler'],
        enabled: true,
      },
    ],
    tools: [
      {
        name: 'builtin_web_search',
        owner: 'tool-web',
        description: 'Search the web using DeepSeek native search',
        parameters: { type: 'object', properties: { query: { type: 'string', description: 'search query' } } },
      },
      {
        name: 'ask_oracle',
        owner: 'legacy-search',
        description: 'Search the web and fetch webpage snippets',
        parameters: { type: 'object', properties: { query: { type: 'string', description: 'internet search query' } } },
      },
    ],
    usage: { unknown: false, byTool: new Map([['builtin_web_search', { count: 20, errorCount: 0, lastUsedAt: '2026-12-14T10:00:00.000Z' }]]) },
    runtimeVersion: '0.3.0-rc.2',
    now: new Date('2026-12-14T12:00:00.000Z'),
  })
  assert.ok(Array.isArray(report.overlapGroups))
  assert.equal(report.summary.overlapGroupCount, report.overlapGroups.length)
  assert.ok(report.summary.overlapGroupCount >= 1)
  assert.equal(report.summary.nativeOverlapCount, 1)
  assert.equal(report.summary.overlapPluginCount, 1)
  assert.ok(report.summary.overlapReducibleTokens > 0)
  const legacy = report.plugins.find((plugin) => plugin.entryId === 'legacy-search')
  const builtin = report.plugins.find((plugin) => plugin.entryId === 'tool-web')
  assert.ok(legacy.overlaps.length >= 1)
  assert.deepEqual(builtin.overlaps, [], 'official built-in must not receive self-referential native-overlap alert')
  for (const plugin of report.plugins) {
    for (const tool of plugin.tools) {
      assert.equal('parameters' in tool, false, 'serialized report tools must never leak raw parameters')
    }
  }
})

test('buildCheckupReport: repoUrl, skills ledger and totalSkills/totalSkillTokens summary', async () => {
  const tool = { name: 'design_tool', description: 'frontend design helper', parameters: { type: 'object' } }
  const longSkills = Array.from({ length: 31 }, (_, index) => ({
    name: 'long-skill-' + index,
    description: 'x'.repeat(400),
    chars: 400,
    estimatedTokens: 1,
  }))
  const report = await buildCheckupReport({
    entries: [
      {
        entryId: 'active-skill',
        name: 'dsh-frontend-skill',
        version: '1.0.0',
        enabled: true,
        repoUrl: 'https://github.com/owner/repo',
        skills: [
          { name: 'alpha', description: 'Alpha skill', chars: 10, estimatedTokens: 7 },
          { name: 'beta', description: 'Beta skill', chars: 12, estimatedTokens: 5 },
        ],
      },
      {
        entryId: 'sleeping-skill',
        name: 'dsh-sleeping-skill',
        version: '1.0.0',
        enabled: false,
        repoUrl: 'https://gitlab.com/group/sub/repo',
        skills: [{ name: 'sleeping', description: 'Sleeping skill', chars: 5, estimatedTokens: 99 }],
      },
      {
        entryId: 'unsafe-skill',
        name: 'dsh-unsafe-skill',
        version: '1.0.0',
        enabled: true,
        repoUrl: 'javascript:alert(1)',
        skills: longSkills,
      },
    ],
    tools: [tool],
    usage: { unknown: false, byTool: new Map() },
    attribution: {
      byPlugin: new Map([['active-skill', [tool]]]),
      byTool: new Map([['design_tool', ['active-skill']]]),
      warnings: [],
    },
    now: new Date('2026-12-15T00:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  const active = byId.get('active-skill')
  assert.equal(active.repoUrl, 'https://github.com/owner/repo')
  assert.equal(active.skills.length, 2)
  assert.equal(active.skillCount, 2)
  assert.equal(active.skillTokens, 12)
  assert.ok(active.alwaysLoadedTokens > 0)
  assert.equal(active.totalContextTokens, active.alwaysLoadedTokens + 12)

  const sleeping = byId.get('sleeping-skill')
  assert.equal(sleeping.repoUrl, 'https://gitlab.com/group/sub/repo')
  assert.equal(sleeping.skillCount, 1)
  assert.equal(sleeping.skillTokens, 99)

  const unsafe = byId.get('unsafe-skill')
  assert.equal(unsafe.repoUrl, null)
  assert.equal(unsafe.skills.length, 30)
  assert.equal(unsafe.skillCount, 30)
  for (const skill of unsafe.skills) assert.equal(skill.description.length, 300)

  assert.equal(report.summary.totalSkills, 32)
  assert.equal(report.summary.totalSkillTokens, 42)
  assert.equal(report.summary.alwaysLoadedTools, 1)
})

test('buildCheckupReport: summary.selfUpdate is structured and honest across cache states', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
    runtimeVersion: '0.3.0-rc.2',
    profileName: 'desktop',
    canDirectUpgrade: true,
  }
  const selfKey = 'dsh-plugin-slim@' + SELF_VERSION
  const withUpdate = await buildCheckupReport({
    ...base,
    releaseCache: {
      [selfKey]: {
        publishedAt: '2026-06-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: '99.0.0',
        compatibleLatestVersion: '99.0.0',
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    },
  })
  assert.deepEqual(withUpdate.summary.selfUpdate, {
    packageName: 'dsh-plugin-slim',
    currentVersion: SELF_VERSION,
    installedVersion: null,
    latestVersion: '99.0.0',
    compatibleLatestVersion: '99.0.0',
    targetVersion: '99.0.0',
    hasUpdate: true,
    restartRequired: false,
    checkedAt: '2026-12-07T03:00:00.000Z',
    canDirectUpgrade: true,
    upgradeCommand: 'dsh plugin --profile desktop add dsh-plugin-slim@99.0.0',
  })

  const latestButIncompatible = await buildCheckupReport({
    ...base,
    releaseCache: {
      [selfKey]: {
        publishedAt: '2026-06-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: '99.0.0',
        compatibleLatestVersion: null,
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    },
  })
  assert.equal(latestButIncompatible.summary.selfUpdateAvailable, true)
  assert.deepEqual(latestButIncompatible.summary.selfUpdate, {
    packageName: 'dsh-plugin-slim',
    currentVersion: SELF_VERSION,
    installedVersion: null,
    latestVersion: '99.0.0',
    compatibleLatestVersion: null,
    targetVersion: null,
    hasUpdate: false,
    restartRequired: false,
    checkedAt: '2026-12-07T03:00:00.000Z',
    canDirectUpgrade: true,
    upgradeCommand: null,
  })

  const offline = await buildCheckupReport(base)
  assert.deepEqual(offline.summary.selfUpdate, {
    packageName: 'dsh-plugin-slim',
    currentVersion: SELF_VERSION,
    installedVersion: null,
    latestVersion: null,
    compatibleLatestVersion: null,
    targetVersion: null,
    hasUpdate: false,
    restartRequired: false,
    checkedAt: null,
    canDirectUpgrade: true,
    upgradeCommand: null,
  })
})

test('buildSelfUpdate: a target already installed on disk reports restartRequired instead of an update', () => {
  const runtimeVersion = '0.3.0-rc.2'
  const cacheFor = (installed, latest, compatible) => ({
    ['dsh-plugin-slim@' + installed]: {
      publishedAt: '2026-06-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
      latestVersion: latest,
      compatibleLatestVersion: compatible,
      compatibleCheckedRuntime: runtimeVersion,
    },
  })
  const base = { runtimeVersion, profileName: 'desktop', canDirectUpgrade: true, currentVersion: '0.3.0' }

  const restart = buildSelfUpdate({ ...base, releaseCache: cacheFor('0.3.0', '0.4.0', '0.4.0'), installedVersion: '0.4.0' })
  assert.equal(restart.currentVersion, '0.3.0', 'the running version stays reported as 0.3.0')
  assert.equal(restart.installedVersion, '0.4.0', 'the on-disk installed version is reported separately')
  assert.equal(restart.restartRequired, true)
  assert.equal(restart.hasUpdate, false, 'an already-installed target must not offer another install')
  assert.equal(restart.targetVersion, '0.4.0')
  assert.equal(restart.compatibleLatestVersion, '0.4.0')
  assert.equal(restart.upgradeCommand, null, 'a pending restart needs no install command')

  const updateAvailable = buildSelfUpdate({ ...base, releaseCache: cacheFor('0.3.0', '0.4.0', '0.4.0'), installedVersion: '0.3.0' })
  assert.equal(updateAvailable.restartRequired, false)
  assert.equal(updateAvailable.hasUpdate, true)
  assert.equal(updateAvailable.installedVersion, '0.3.0')
  assert.equal(updateAvailable.targetVersion, '0.4.0')
  assert.equal(updateAvailable.upgradeCommand, 'dsh plugin --profile desktop add dsh-plugin-slim@0.4.0')
  const noProfile = buildSelfUpdate({
    releaseCache: cacheFor('0.3.0', '0.4.0', '0.4.0'),
    runtimeVersion,
    canDirectUpgrade: true,
    currentVersion: '0.3.0',
    installedVersion: '0.3.0',
  })
  assert.equal(noProfile.upgradeCommand, 'dsh plugin add dsh-plugin-slim@0.4.0')

  const newerTarget = buildSelfUpdate({ ...base, releaseCache: cacheFor('0.3.0', '0.5.0', '0.5.0'), installedVersion: '0.4.0' })
  assert.equal(newerTarget.restartRequired, false, 'a target newer than the installed copy still wins over restarting')
  assert.equal(newerTarget.hasUpdate, true)
  assert.equal(newerTarget.targetVersion, '0.5.0')

  const equalInstalled = buildSelfUpdate({
    ...base,
    currentVersion: '0.4.0',
    releaseCache: cacheFor('0.4.0', '0.4.0', '0.4.0'),
    installedVersion: '0.4.0',
  })
  assert.equal(equalInstalled.restartRequired, false)
  assert.equal(equalInstalled.hasUpdate, false)
})

test('buildSelfUpdate: cross-runtime cache metadata never promotes latestVersion to compatible (M7)', () => {
  const cachedAt = '2026-12-07T03:00:00.000Z'
  const publishedAt = '2026-06-01T00:00:00.000Z'
  const cacheWithCompat = {
    ['dsh-plugin-slim@0.3.0']: {
      publishedAt,
      checkedAt: cachedAt,
      latestVersion: '0.5.0',
      compatibleLatestVersion: '0.5.0',
      compatibleCheckedRuntime: '0.3.0-rc.2',
    },
  }
  const base = { profileName: 'desktop', canDirectUpgrade: true, currentVersion: '0.3.0' }

  // Cache was checked for 0.3.0-rc.2; the current runtime is 0.4.0-rc.1. The
  // old conclusion must not be presented as compatible for the new runtime.
  const stale = buildSelfUpdate({
    ...base,
    releaseCache: cacheWithCompat,
    runtimeVersion: '0.4.0-rc.1',
  })
  assert.equal(stale.latestVersion, '0.5.0')
  assert.equal(stale.compatibleLatestVersion, null)
  assert.equal(stale.targetVersion, null)
  assert.equal(stale.hasUpdate, false)
  assert.equal(stale.upgradeCommand, null)

  // Same runtime still uses the per-runtime confirmed compatible version.
  const sameRuntime = buildSelfUpdate({
    ...base,
    releaseCache: cacheWithCompat,
    runtimeVersion: '0.3.0-rc.2',
  })
  assert.equal(sameRuntime.compatibleLatestVersion, '0.5.0')
  assert.equal(sameRuntime.targetVersion, '0.5.0')
  assert.equal(sameRuntime.hasUpdate, true)
  assert.equal(sameRuntime.upgradeCommand, 'dsh plugin --profile desktop add dsh-plugin-slim@0.5.0')

  // A runtime-matched row without any compatibleLatestVersion conclusion is
  // also not legacy: latestVersion must not be promoted.
  const noConclusion = buildSelfUpdate({
    ...base,
    releaseCache: {
      ['dsh-plugin-slim@0.3.0']: {
        publishedAt,
        checkedAt: cachedAt,
        latestVersion: '0.5.0',
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    },
    runtimeVersion: '0.3.0-rc.2',
  })
  assert.equal(noConclusion.compatibleLatestVersion, null)
  assert.equal(noConclusion.targetVersion, null)
  assert.equal(noConclusion.hasUpdate, false)

  // A true legacy row (no per-runtime compatibility metadata at all) keeps the
  // historical latestVersion fallback and emits the no-profile command format.
  const legacy = buildSelfUpdate({
    releaseCache: {
      ['dsh-plugin-slim@0.3.0']: { publishedAt, checkedAt: cachedAt, latestVersion: '0.5.0' },
    },
    runtimeVersion: '0.4.0-rc.1',
    profileName: '',
    canDirectUpgrade: false,
    currentVersion: '0.3.0',
  })
  assert.equal(legacy.compatibleLatestVersion, '0.5.0')
  assert.equal(legacy.targetVersion, '0.5.0')
  assert.equal(legacy.hasUpdate, true)
  assert.equal(legacy.upgradeCommand, 'dsh plugin add dsh-plugin-slim@0.5.0')
})

test('buildCheckupReport: a newer self version already on disk reports restartRequired and suppresses the update CTA', async () => {
  const runtimeVersion = '0.3.0-rc.2'
  const diskVersion = '99.0.0'
  const report = await buildCheckupReport({
    entries: [{ entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: diskVersion, enabled: true }],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    runtimeVersion,
    profileName: 'desktop',
    canDirectUpgrade: true,
    releaseCache: {
      ['dsh-plugin-slim@' + SELF_VERSION]: {
        publishedAt: '2026-06-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: diskVersion,
        compatibleLatestVersion: diskVersion,
        compatibleCheckedRuntime: runtimeVersion,
      },
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  assert.equal(report.summary.selfVersion, SELF_VERSION)
  assert.equal(report.summary.selfUpdateAvailable, false, 'an installed pending-restart version is not an installable update')
  assert.equal(report.summary.selfUpdate.installedVersion, diskVersion)
  assert.equal(report.summary.selfUpdate.restartRequired, true)
  assert.equal(report.summary.selfUpdate.hasUpdate, false)
  assert.equal(report.summary.selfUpdate.upgradeCommand, null)
})

test('selfInstalledVersionOf: reads the on-disk self version and ignores foreign plugin-slim rows', () => {
  assert.equal(selfInstalledVersionOf([{ entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: '0.4.0' }]), '0.4.0')
  assert.equal(selfInstalledVersionOf([{ entryId: 'plugin-slim', name: '@deepseek-ai/dsh-core', version: '0.3.0' }]), null)
  assert.equal(selfInstalledVersionOf([{ entryId: 'x', name: 'dsh-plugin-slim', profileVersion: '0.4.1' }]), '0.4.1')
  assert.equal(selfInstalledVersionOf([]), null)
})

test('buildCheckupReport: degradedGuidance provides actionable entries and toolsProbeDetail', async () => {
  const report = await buildCheckupReport({
    entries: [],
    tools: [],
    usage: { unknown: true, byTool: new Map() },
    diagnostics: {
      entriesDegraded: true,
      toolsDegraded: true,
      usageTruncated: false,
      toolsProbeDetail: 'tried: layers.global.tools; serviceKeys: view',
    },
    attribution: {
      byPlugin: new Map(),
      byTool: new Map(),
      warnings: [],
      stats: { truncatedPlugins: 2, incompletePlugins: 1 },
    },
    now: new Date('2026-12-15T00:00:00.000Z'),
  })
  assert.equal(report.summary.toolsProbeDetail, 'tried: layers.global.tools; serviceKeys: view')
  assert.equal(report.summary.dataComplete, false)
  assert.equal(report.summary.degradedGuidance.length, report.summary.degradedReasons.length)
  assert.deepEqual(
    report.summary.degradedGuidance.map((guidance) => guidance.code),
    [
      'entries-degraded',
      'tools-degraded',
      'usage-unknown',
      'attribution-truncated',
      'attribution-incomplete',
    ],
  )
  for (const guidance of report.summary.degradedGuidance) {
    assert.ok(report.summary.degradedReasons.includes(guidance.reason))
    assert.equal(typeof guidance.title, 'string')
    assert.notEqual(guidance.title, '')
    assert.equal(typeof guidance.suggestion, 'string')
    assert.notEqual(guidance.suggestion, '')
    assert.equal(typeof guidance.canRetry, 'boolean')
    assert.equal(typeof guidance.canReportIssue, 'boolean')
  }
  const truncated = report.summary.degradedGuidance.find((guidance) => guidance.code === 'attribution-truncated')
  assert.match(truncated.suggestion, /深度扫描/)
  assert.equal(truncated.canRetry, true)
})

test('buildCheckupReport: toolsSource is runtime normally and static-fallback only on degraded empty tools', async () => {
  const emptyBase = {
    entries: [],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
  }
  const runtime = await buildCheckupReport({ ...emptyBase, diagnostics: { toolsDegraded: false } })
  assert.equal(runtime.summary.toolsSource, 'runtime')
  assert.equal(runtime.summary.dataComplete, true)

  const withRuntimeTools = await buildCheckupReport({
    ...emptyBase,
    tools: [{ name: 'runtime_tool', description: 'runtime read succeeded partially' }],
    diagnostics: { toolsDegraded: true },
  })
  assert.equal(withRuntimeTools.summary.toolsSource, 'runtime')

  const unavailable = await buildCheckupReport({ ...emptyBase, diagnostics: { toolsDegraded: true } })
  assert.equal(unavailable.summary.toolsSource, 'unavailable')
  assert.equal(unavailable.summary.dataComplete, false)
  assert.deepEqual(unavailable.summary.degradedReasons, ['未能读取完整工具列表，统计结果可能偏低'])
})

test('buildCheckupReport: static tool fallback is honest, never idle-heavy and keeps selfUpdate shared', async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-checkup-static-fallback-'))
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-static-tool/package.json',
      JSON.stringify({ name: 'pkg-static-tool', version: '1.0.0' }),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-static-tool/index.js',
      "defineTool({ name: 'static_tool', description: 'Static tool', parameters: { type: 'object', properties: { q: { type: 'string' } } } })\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-sleeping/index.js',
      "defineTool({ name: 'sleeping_tool' })\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-protected/index.js',
      "defineTool({ name: 'protected_tool' })\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-user-protected/index.js',
      "defineTool({ name: 'user_protected_tool' })\n",
    )
    const entries = [
      { entryId: 'static-plugin', name: 'pkg-static-tool', source: 'npm', version: '1.0.0', enabled: true },
      { entryId: 'sleeping-plugin', name: 'pkg-sleeping', source: 'npm', enabled: false },
      { entryId: 'protected-plugin', name: '@deepseek-ai/dsh-web-ui', source: 'npm', enabled: true },
      { entryId: 'user-protected-plugin', name: 'pkg-user-protected', source: 'npm', enabled: true },
    ]
    const report = await buildCheckupReport({
      entries,
      tools: [],
      usage: { unknown: false, byTool: new Map() },
      diagnostics: { toolsDegraded: true },
      profilePath,
      userProtectedIds: ['user-protected-plugin'],
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    assert.equal(report.summary.toolsSource, 'static-fallback')
    assert.equal(report.summary.dataComplete, false)
    assert.equal(report.summary.degradedReasons.includes('未能读取完整工具列表，统计结果可能偏低'), true)
    assert.equal(
      report.summary.degradedReasons.includes('运行时工具服务未读到，已启用插件源码静态估算（动态/MCP 工具未计入）'),
      true,
    )
    const guidance = report.summary.degradedGuidance.find((item) => item.code === 'tools-static-fallback')
    assert.ok(guidance)
    assert.equal(guidance.canRetry, true)
    assert.equal(guidance.canReportIssue, true)
    assert.equal(report.summary.idleHeavyPlugins, 0)
    assert.equal(report.summary.idleHeavyTools, 0)
    assert.equal(report.summary.idleHeavyChars, 0)
    assert.equal(report.summary.idleHeavyTokens, 0)

    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    const staticPlugin = byId.get('static-plugin')
    assert.equal(staticPlugin.status, 'heavy-unknown')
    assert.equal(staticPlugin.staticEstimated, true)
    assert.equal(staticPlugin.alwaysLoadedTools, 1)
    assert.equal(staticPlugin.tools.length, 1)
    assert.equal(staticPlugin.tools[0].name, 'static_tool')
    assert.equal(staticPlugin.tools[0].staticEstimated, true)
    assert.ok(staticPlugin.tools[0].chars > 0)
    assert.ok(staticPlugin.tools[0].estimatedParametersChars > 0)
    assert.equal(byId.get('sleeping-plugin').status, 'sleeping')
    assert.equal(byId.get('protected-plugin').status, 'protected')
    assert.equal(byId.get('user-protected-plugin').status, 'user-protected')
    assert.equal(report.plugins.some((plugin) => plugin.status === 'idle-heavy'), false)
    assert.equal(report.summary.alwaysLoadedTools, 1)
    assert.equal(report.unattributedTools.some((tool) => tool.name === 'static_tool'), false)

    // Both report summary and the lightweight helper share one implementation.
    const releaseCache = {
      ['dsh-plugin-slim@' + SELF_VERSION]: {
        publishedAt: '2026-06-01T00:00:00.000Z',
        checkedAt: '2026-12-07T03:00:00.000Z',
        latestVersion: '99.0.0',
        compatibleLatestVersion: '99.0.0',
        compatibleCheckedRuntime: '0.3.0-rc.2',
      },
    }
    const selfReport = await buildCheckupReport({
      entries: [],
      tools: [],
      usage: { unknown: false, byTool: new Map() },
      attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
      releaseCache,
      runtimeVersion: '0.3.0-rc.2',
      profileName: 'desktop',
      canDirectUpgrade: true,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    assert.deepEqual(
      buildSelfUpdate({
        releaseCache,
        runtimeVersion: '0.3.0-rc.2',
        profileName: 'desktop',
        canDirectUpgrade: true,
      }),
      selfReport.summary.selfUpdate,
    )
    assert.equal(selfReport.summary.selfUpdate.hasUpdate, true)
  } finally {
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: sleeping vs unloaded config semantics, compat noise suppression and highFriction silence', async () => {
  const tool = { name: 'pending_tool', description: 'pending sleep tool', parameters: { type: 'object' } }
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'pending-sleep', name: 'dsh-pending-sleep', enabled: true, engines: { dsh: '^0.2.0' } },
      { entryId: 'slept', name: 'dsh-slept', enabled: false, engines: { dsh: '^0.2.0' } },
      {
        entryId: 'unloaded',
        name: 'dsh-unloaded',
        enabled: false,
        configuredEnabled: true,
        fromProfileDepsOnly: true,
        engines: { dsh: '^0.2.0' },
      },
      {
        entryId: 'unloaded-sleep',
        name: 'dsh-unloaded-sleep',
        enabled: false,
        fromProfileDepsOnly: true,
        engines: { dsh: '^0.2.0' },
      },
      { entryId: 'active-bad', name: 'dsh-active-bad', enabled: true, engines: { dsh: '^0.2.0' } },
      { entryId: 'protected-bad', name: '@deepseek-ai/dsh-web-ui', enabled: true, engines: { dsh: '^0.2.0' } },
      { entryId: 'user-bad', name: 'dsh-user-bad', enabled: true, engines: { dsh: '^0.2.0' } },
    ],
    tools: [tool],
    usage: {
      unknown: false,
      byTool: new Map([['pending_tool', { count: 4, errorCount: 2, lastUsedAt: '2026-12-06T00:00:00.000Z' }]]),
    },
    attribution: {
      byPlugin: new Map([['pending-sleep', [{ ...tool, attributionConfidence: 'exact' }]]]),
      byTool: new Map([['pending_tool', ['pending-sleep']]]),
      warnings: [],
    },
    configuredDisabled: new Map([
      ['pending-sleep', true],
      ['slept', true],
      ['unloaded-sleep', true],
    ]),
    userProtectedIds: ['user-bad'],
    runtimeVersion: '0.3.0-rc.1',
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))

  // Configured-off rows are truly sleeping: compat is silenced and high friction
  // is forced off even while the live tool row still reports errors.
  const pending = byId.get('pending-sleep')
  assert.equal(pending.enabled, true)
  assert.equal(pending.configuredEnabled, false)
  assert.equal(pending.pendingRestart, true)
  assert.equal(pending.compat.status, 'sleeping')
  assert.equal(pending.highFriction, false)
  assert.equal(pending.status, 'active-heavy')

  assert.equal(byId.get('slept').status, 'sleeping')
  assert.equal(byId.get('slept').compat.status, 'sleeping')
  assert.equal(byId.get('unloaded-sleep').status, 'sleeping')
  assert.equal(byId.get('unloaded-sleep').configuredEnabled, false)

  // fromProfileDepsOnly + configured enabled is "unloaded", not sleeping, and
  // keeps its compatibility gate verdict.
  const unloaded = byId.get('unloaded')
  assert.equal(unloaded.status, 'unloaded')
  assert.equal(unloaded.configuredEnabled, true)
  assert.equal(unloaded.compat.status, 'bundle-skipped')

  assert.equal(byId.get('protected-bad').status, 'protected')
  assert.equal(byId.get('user-bad').status, 'user-protected')
  assert.equal(byId.get('protected-bad').compat.status, 'bundle-skipped')
  assert.equal(byId.get('user-bad').compat.status, 'bundle-skipped')

  // Compat counts skip protected rows, user-protected rows and sleeping rows;
  // the unloaded row and the active bad row stay visible (2 bundle-skipped).
  assert.equal(report.summary.compatCounts.bundleSkipped, 2)
  assert.equal(report.summary.compatCounts.rowDenied, 0)
  assert.equal(report.summary.compatCounts.highFriction, 0)
  assert.equal(report.summary.compatIssueCount, 2)
  // sleepingPlugins counts only status === 'sleeping' (never unloaded).
  assert.equal(report.summary.sleepingPlugins, 2)
  const statuses = report.plugins.map((plugin) => plugin.status)
  assert.ok(statuses.indexOf('unloaded') < statuses.indexOf('sleeping'))
})

test('buildCheckupReport: fromProfileDepsOnly rows without configuredEnabled default to unloaded, not sleeping (task 21 P1-7b)', async () => {
  const report = await buildCheckupReport({
    entries: [
      {
        entryId: 'gate-placeholder',
        name: 'dsh-gate-placeholder',
        enabled: false,
        fromProfileDepsOnly: true,
        engines: { dsh: '^0.2.0' },
      },
    ],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    runtimeVersion: '0.3.0-rc.1',
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const row = report.plugins[0]
  assert.equal(row.configuredEnabled, true)
  assert.equal(row.status, 'unloaded')
  assert.equal(row.compat.status, 'bundle-skipped')
  assert.equal(row.highFriction, false)
  assert.equal(report.summary.sleepingPlugins, 0)
  assert.equal(report.summary.compatIssueCount, 1)
})

test('buildCheckupReport: scanEntries skips sleeping, unloaded, user-protected and self packages', async () => {
  clearPackageScanCache()
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-scan-entries-'))
  try {
    for (const [dir, toolName] of [
      ['pkg-enabled', 'enabled_tool'],
      ['pkg-sleeping', 'sleeping_tool'],
      ['pkg-unloaded', 'unloaded_tool'],
      ['pkg-self', 'self_tool'],
      ['pkg-user', 'user_tool'],
    ]) {
      await writeFixture(
        profilePath,
        'node_modules/' + dir + '/index.js',
        "defineTool({ name: '" + toolName + "', description: 'x' })\n",
      )
    }
    const report = await buildCheckupReport({
      entries: [
        { entryId: 'enabled', name: 'pkg-enabled', enabled: true },
        { entryId: 'sleeping', name: 'pkg-sleeping', enabled: false },
        {
          entryId: 'unloaded',
          name: 'pkg-unloaded',
          enabled: false,
          configuredEnabled: true,
          fromProfileDepsOnly: true,
        },
        { entryId: 'plugin-slim', name: 'dsh-plugin-slim', enabled: true },
        { entryId: 'user', name: 'pkg-user', enabled: true },
      ],
      tools: [
        { name: 'enabled_tool', description: 'x' },
        { name: 'sleeping_tool', description: 'x' },
        { name: 'unloaded_tool', description: 'x' },
        { name: 'self_tool', description: 'x' },
        { name: 'user_tool', description: 'x' },
      ],
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      userProtectedIds: ['user'],
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.deepEqual(byId.get('enabled').tools.map((row) => row.name), ['enabled_tool'])
    assert.deepEqual(byId.get('sleeping').tools, [])
    assert.deepEqual(byId.get('unloaded').tools, [])
    assert.deepEqual(byId.get('plugin-slim').tools, [])
    assert.deepEqual(byId.get('user').tools, [])
    assert.equal(byId.get('unloaded').status, 'unloaded')
    assert.equal(report.unattributedTools.some((tool) => tool.name === 'enabled_tool'), false)
    for (const name of ['sleeping_tool', 'unloaded_tool', 'self_tool', 'user_tool']) {
      assert.equal(report.unattributedTools.some((tool) => tool.name === name), true, name)
    }
  } finally {
    clearPackageScanCache()
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: scanIntensity summary contract for all six tiers and dynamic usage label', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    attribution: { byPlugin: new Map(), byTool: new Map(), warnings: [] },
    now: new Date('2026-12-07T03:00:00.000Z'),
  }
  assert.deepEqual(Object.keys(SCAN_INTENSITY_TIERS), ['light', 'standard', 'plus', 'deep', 'ultra', 'max'])
  for (const [tierId, tier] of Object.entries(SCAN_INTENSITY_TIERS)) {
    const report = await buildCheckupReport({
      ...base,
      scanIntensity: tierId,
      diagnostics: { usageTruncated: true },
    })
    assert.equal(report.summary.scanIntensity, tierId)
    assert.equal(report.summary.sessionLimit, tier.maxSessions)
    assert.deepEqual(report.summary.scanBudgets, {
      maxSessions: tier.maxSessions,
      maxFiles: tier.maxFiles,
      maxBytes: tier.maxBytes,
      maxSingleFileBytes: tier.maxSingleFileBytes,
    })
    assert.equal(report.summary.usageWindowLabel, '最近 ' + tier.maxSessions + ' 次会话')
    const untruncated = await buildCheckupReport({ ...base, scanIntensity: tierId })
    assert.equal(untruncated.summary.usageWindowLabel, '近 30 天')
  }
  // Pin the two new tiers explicitly (independent of the table values) so a
  // missing or mis-numbered table row cannot slip through the loop above.
  const plusReport = await buildCheckupReport({
    ...base,
    scanIntensity: 'plus',
    diagnostics: { usageTruncated: true },
  })
  assert.equal(plusReport.summary.scanIntensity, 'plus')
  assert.equal(plusReport.summary.sessionLimit, 500)
  assert.deepEqual(plusReport.summary.scanBudgets, {
    maxSessions: 500,
    maxFiles: 1000,
    maxBytes: 10485760,
    maxSingleFileBytes: 1835008,
  })
  assert.equal(plusReport.summary.usageWindowLabel, '最近 500 次会话')
  const ultraReport = await buildCheckupReport({
    ...base,
    scanIntensity: 'ultra',
    diagnostics: { usageTruncated: true },
  })
  assert.equal(ultraReport.summary.scanIntensity, 'ultra')
  assert.equal(ultraReport.summary.sessionLimit, 1200)
  assert.deepEqual(ultraReport.summary.scanBudgets, {
    maxSessions: 1200,
    maxFiles: 3000,
    maxBytes: 25165824,
    maxSingleFileBytes: 3145728,
  })
  assert.equal(ultraReport.summary.usageWindowLabel, '最近 1200 次会话')
  // Mixed-case/whitespace caller input normalizes to the new tier ids as well.
  const normalizedPlus = await buildCheckupReport({ ...base, scanIntensity: ' PLUS ' })
  assert.equal(normalizedPlus.summary.scanIntensity, 'plus')
  const normalizedUltra = await buildCheckupReport({ ...base, scanIntensity: 'Ultra' })
  assert.equal(normalizedUltra.summary.scanIntensity, 'ultra')
  const defaultReport = await buildCheckupReport(base)
  assert.equal(defaultReport.summary.scanIntensity, 'standard')
  assert.equal(defaultReport.summary.sessionLimit, 300)
  assert.deepEqual(defaultReport.summary.scanBudgets, {
    maxSessions: 300,
    maxFiles: 500,
    maxBytes: 6 * 1024 * 1024,
    maxSingleFileBytes: 1.5 * 1024 * 1024,
  })
  const invalid = await buildCheckupReport({ ...base, scanIntensity: 'bogus' })
  assert.equal(invalid.summary.scanIntensity, 'standard')
})

test('buildCheckupReport: scanIntensity is passed to attributeTools budgets (light skips a 1.2 MB file, standard scans it)', async () => {
  clearPackageScanCache()
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-scan-intensity-plumb-'))
  try {
    const packageDir = join(profilePath, 'node_modules', 'pkg-tier-plumb')
    await mkdir(packageDir, { recursive: true })
    await writeFile(
      join(packageDir, 'index.js'),
      ' '.repeat(1200000) + "\ndefineTool({ name: 'tier_plumb_tool', description: 'plumb' })\n",
      'utf8',
    )
    const entries = [{ entryId: 'tier-plumb', name: 'pkg-tier-plumb', enabled: true }]
    const tools = [{ name: 'tier_plumb_tool', description: 'plumb' }]
    const light = await buildCheckupReport({
      entries,
      tools,
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      scanIntensity: 'light',
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const lightRow = light.plugins.find((plugin) => plugin.entryId === 'tier-plumb')
    assert.deepEqual(lightRow.tools, [])
    assert.equal(lightRow.scanTruncated, true)
    assert.equal(light.summary.scanIntensity, 'light')
    assert.equal(light.unattributedTools.some((tool) => tool.name === 'tier_plumb_tool'), true)

    const standard = await buildCheckupReport({
      entries,
      tools,
      usage: { unknown: false, byTool: new Map() },
      profilePath,
      scanIntensity: 'standard',
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const standardRow = standard.plugins.find((plugin) => plugin.entryId === 'tier-plumb')
    assert.deepEqual(standardRow.tools.map((row) => row.name), ['tier_plumb_tool'])
    assert.equal(standardRow.scanTruncated, false)
    assert.equal(standard.summary.scanIntensity, 'standard')
  } finally {
    clearPackageScanCache()
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: plus/ultra scanIntensity reaches attributeTools budgets (1.6 MB / 2.5 MB files)', async () => {
  clearPackageScanCache()
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-scan-intensity-plumb-new-'))
  try {
    const packageDir = join(profilePath, 'node_modules', 'pkg-tier-plumb-new')
    await mkdir(packageDir, { recursive: true })
    // 1.6 MB: over standard's 1.5 MB single-file guard, under plus's 1.75 MB guard.
    await writeFile(
      join(packageDir, 'a-16.js'),
      ' '.repeat(Math.round(1.6 * 1024 * 1024)) + "\ndefineTool({ name: 'plumb_plus_tool' })\n",
      'utf8',
    )
    // 2.5 MB: over plus's 1.75 MB and deep's 2 MB guards, under ultra's 3 MB guard.
    await writeFile(
      join(packageDir, 'b-25.js'),
      ' '.repeat(2.5 * 1024 * 1024) + "\ndefineTool({ name: 'plumb_ultra_tool' })\n",
      'utf8',
    )
    const entries = [{ entryId: 'tier-plumb-new', name: 'pkg-tier-plumb-new', enabled: true }]
    const tools = [
      { name: 'plumb_plus_tool', description: 'plus' },
      { name: 'plumb_ultra_tool', description: 'ultra' },
    ]
    const build = (scanIntensity) =>
      buildCheckupReport({
        entries,
        tools,
        usage: { unknown: false, byTool: new Map() },
        profilePath,
        scanIntensity,
        now: new Date('2026-12-07T03:00:00.000Z'),
      })
    const rowOf = (report) => report.plugins.find((plugin) => plugin.entryId === 'tier-plumb-new')

    const standard = await build('standard')
    assert.deepEqual(rowOf(standard).tools, [])
    assert.equal(rowOf(standard).scanTruncated, true)

    clearPackageScanCache()
    const plus = await build('plus')
    assert.deepEqual(rowOf(plus).tools.map((row) => row.name), ['plumb_plus_tool'])
    assert.equal(rowOf(plus).scanTruncated, true)
    assert.equal(plus.summary.scanIntensity, 'plus')
    assert.equal(plus.unattributedTools.some((tool) => tool.name === 'plumb_ultra_tool'), true)

    clearPackageScanCache()
    const ultra = await build('ultra')
    assert.deepEqual(rowOf(ultra).tools.map((row) => row.name).sort(), ['plumb_plus_tool', 'plumb_ultra_tool'])
    assert.equal(rowOf(ultra).scanTruncated, false)
    assert.equal(ultra.summary.scanIntensity, 'ultra')
    assert.equal(ultra.unattributedTools.some((tool) => tool.name === 'plumb_ultra_tool'), false)
  } finally {
    clearPackageScanCache()
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: pluginOrigin pass-through/fallback reaches plugins and overlap members', async () => {
  const webA = {
    name: 'ov_web_a',
    description: 'web search and fetch webpage content',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
  }
  const webB = {
    name: 'ov_web_b',
    description: '联网搜索与网页抓取工具',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
  }
  const report = await buildCheckupReport({
    entries: [
      { entryId: 'ov-a', name: 'pkg-ov-a', enabled: true, pluginOrigin: 'community', description: 'web search and fetch webpage content', keywords: ['web-search'] },
      { entryId: 'ov-b', name: 'pkg-ov-b', enabled: true, pluginOrigin: 'local', description: '联网搜索与网页抓取工具', keywords: ['联网搜索'] },
      { entryId: 'explicit-official', name: 'pkg-explicit', enabled: true, pluginOrigin: 'official' },
      { entryId: 'derived-local', name: 'pkg-local', enabled: true, source: 'local' },
      { entryId: 'derived-community', name: 'pkg-community', enabled: true },
      { entryId: 'derived-official', name: 'pkg-builtin', enabled: true, builtin: true, pluginOrigin: 'bogus' },
      { entryId: 'scoped', name: '@deepseek-ai/dsh-derived', enabled: true },
    ],
    tools: [webA, webB],
    usage: { unknown: false, byTool: new Map() },
    attribution: {
      byPlugin: new Map([
        ['ov-a', [webA]],
        ['ov-b', [webB]],
      ]),
      byTool: new Map([
        ['ov_web_a', ['ov-a']],
        ['ov_web_b', ['ov-b']],
      ]),
      warnings: [],
    },
    now: new Date('2026-12-07T03:00:00.000Z'),
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('ov-a').pluginOrigin, 'community')
  assert.equal(byId.get('ov-b').pluginOrigin, 'local')
  assert.equal(byId.get('explicit-official').pluginOrigin, 'official')
  assert.equal(byId.get('derived-local').pluginOrigin, 'local')
  assert.equal(byId.get('derived-community').pluginOrigin, 'community')
  assert.equal(byId.get('derived-official').pluginOrigin, 'official')
  assert.equal(byId.get('scoped').pluginOrigin, 'official')
  const webGroup = report.overlapGroups.find((group) => group.domainId === 'web-search-fetch')
  assert.ok(webGroup)
  const memberById = new Map(webGroup.members.map((member) => [member.entryId, member]))
  assert.equal(memberById.get('ov-a').pluginOrigin, 'community')
  assert.equal(memberById.get('ov-b').pluginOrigin, 'local')
})

test('buildCheckupReport: scanReason uses the actual scan tier and never suggests deep scan for deep/max (task 21 P2-C)', async () => {
  const base = {
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    now: new Date('2026-12-07T03:00:00.000Z'),
    entries: [{ entryId: 'deep-main', name: 'pkg-deep-main', enabled: true }],
  }
  const deepReport = await buildCheckupReport({
    ...base,
    scanIntensity: 'deep',
    attribution: {
      byPlugin: new Map([['deep-main', []]]),
      byTool: new Map(),
      byPluginMeta: new Map([['deep-main', { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false }]]),
      warnings: [],
    },
  })
  const deepRow = deepReport.plugins[0]
  assert.match(deepRow.scanReason, /已扩大至深度扫描上限/)
  assert.doesNotMatch(deepRow.scanReason, /可点击「深度扫描」/)

  // A standard-tier report that reused a fresh max-tier truncated scan must
  // describe the real max budget, not the requested standard budget.
  const reuseReport = await buildCheckupReport({
    ...base,
    scanIntensity: 'standard',
    attribution: {
      byPlugin: new Map([['deep-main', []]]),
      byTool: new Map(),
      byPluginMeta: new Map([['deep-main', { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false, scanTier: 'max' }]]),
      warnings: [],
    },
  })
  const reuseRow = reuseReport.plugins[0]
  assert.match(reuseRow.scanReason, /极限扫描上限（最多 5000 文件 \/ 32 MB 或 8 秒）/)
})

test('buildCheckupReport: scanReason covers plus/ultra tiers, the actual-scan-tier whitelist and max(main, requested) deep-scan fallback (task 21 6-tier / audit P1-1)', async () => {
  const base = {
    tools: [],
    usage: { unknown: false, byTool: new Map() },
    now: new Date('2026-12-07T03:00:00.000Z'),
  }
  const reasonFor = async ({ scanIntensity, meta, deepScanIntensity }) => {
    const report = await buildCheckupReport({
      ...base,
      scanIntensity,
      ...(deepScanIntensity === undefined ? {} : { deepScanIntensity }),
      entries: [{ entryId: 'tier-x', name: 'pkg-tier-x', enabled: true }],
      attribution: {
        byPlugin: new Map([['tier-x', []]]),
        byTool: new Map(),
        byPluginMeta: new Map([['tier-x', meta]]),
        warnings: [],
      },
    })
    return report.plugins[0].scanReason
  }
  const truncatedStandard = { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false }
  const truncatedDeep = { truncated: true, incomplete: false, scanMode: 'deep', hasDynamicRegistration: false }

  // plus: below deep, so a truncated regular scan gets the retry hint with its own
  // 1000 files / 10 MB budget (not standard's 500 / 6 MB).
  const plusReason = await reasonFor({ scanIntensity: 'plus', meta: truncatedStandard })
  assert.equal(
    plusReason,
    '常规扫描触及上限（最多 1000 文件 / 10 MB），可点击「深度扫描」仅对该插件扩大范围',
  )

  // ultra: above deep, so a truncated regular scan is worded as already widened,
  // with the 深入 label / 3000 files / 24 MB / 6.5 s budget and no deep-scan hint.
  const ultraReason = await reasonFor({ scanIntensity: 'ultra', meta: truncatedStandard })
  assert.equal(
    ultraReason,
    '已扩大至深入扫描上限（最多 3000 文件 / 24 MB 或 6.5 秒），仍含超大构建产物，请按需手动决定是否休眠',
  )
  assert.doesNotMatch(ultraReason, /可点击「深度扫描」/)
  assert.doesNotMatch(ultraReason, /深度扫描上限/)
  assert.doesNotMatch(ultraReason, /极限扫描上限/)

  // actualScanTier='plus' on a standard request: the explicitTier whitelist must
  // recognise plus and report the real plus budget + retry hint.
  const actualPlusReason = await reasonFor({
    scanIntensity: 'standard',
    meta: { ...truncatedStandard, scanTier: 'plus' },
  })
  assert.match(actualPlusReason, /^常规扫描触及上限（最多 1000 文件 \/ 10 MB），可点击「深度扫描」/)

  // actualScanTier='ultra' on a standard request: the whitelist must recognise
  // ultra and use the 深入 label instead of falling back to standard.
  const actualUltraReason = await reasonFor({
    scanIntensity: 'standard',
    meta: { ...truncatedStandard, scanTier: 'ultra' },
  })
  assert.match(actualUltraReason, /^已扩大至深入扫描上限（最多 3000 文件 \/ 24 MB 或 6\.5 秒）/)
  assert.doesNotMatch(actualUltraReason, /可点击「深度扫描」/)

  // Main tier ultra + a targeted deep scan (meta has no scanTier): the fallback
  // tier is max(main, requested), so a deep request never narrows ultra and the
  // wording must keep the 深入 label.
  const ultraMainDeep = await reasonFor({
    scanIntensity: 'ultra',
    meta: truncatedDeep,
    deepScanIntensity: 'deep',
  })
  assert.equal(
    ultraMainDeep,
    '已扩大至深入扫描上限（最多 3000 文件 / 24 MB 或 6.5 秒），仍含超大构建产物，请按需手动决定是否休眠',
  )
  assert.doesNotMatch(ultraMainDeep, /深度扫描上限/)
  assert.doesNotMatch(ultraMainDeep, /极限扫描上限/)

  // An omitted deepScanIntensity defaults to the deep request: max(ultra, deep) = ultra.
  const ultraMainDefault = await reasonFor({
    scanIntensity: 'ultra',
    meta: truncatedDeep,
  })
  assert.match(ultraMainDefault, /^已扩大至深入扫描上限（最多 3000 文件 \/ 24 MB 或 6\.5 秒）/)
  assert.doesNotMatch(ultraMainDefault, /深度扫描上限/)
  assert.doesNotMatch(ultraMainDefault, /极限扫描上限/)

  // An explicit max request widens the ultra main tier to max.
  const ultraMainMax = await reasonFor({
    scanIntensity: 'ultra',
    meta: truncatedDeep,
    deepScanIntensity: 'max',
  })
  assert.match(ultraMainMax, /^已扩大至极限扫描上限（最多 5000 文件 \/ 32 MB 或 8 秒）/)
  assert.doesNotMatch(ultraMainMax, /深入扫描上限/)
  assert.doesNotMatch(ultraMainMax, /深度扫描上限/)

  // Main tier max + deepScanIntensity='deep' (or omitted): max(main, deep) = max,
  // so a deep request can never downgrade an already-wider max report.
  for (const options of [{ deepScanIntensity: 'deep' }, {}]) {
    const maxMain = await reasonFor({ scanIntensity: 'max', meta: truncatedDeep, ...options })
    const label = 'max / ' + (options.deepScanIntensity ?? 'omitted')
    assert.match(maxMain, /^已扩大至极限扫描上限（最多 5000 文件 \/ 32 MB 或 8 秒）/, label)
    assert.doesNotMatch(maxMain, /深入扫描上限/, label)
    assert.doesNotMatch(maxMain, /深度扫描上限/, label)
  }

  // Main tiers at or below deep still resolve a targeted deep scan to the deep tier;
  // an explicit max request widens every one of them to the max budget.
  for (const mainTier of ['light', 'standard', 'plus', 'deep']) {
    const deepTarget = await reasonFor({ scanIntensity: mainTier, meta: truncatedDeep, deepScanIntensity: 'deep' })
    assert.match(deepTarget, /^已扩大至深度扫描上限（最多 2000 文件 \/ 16 MB 或 5 秒）/, mainTier)
    assert.doesNotMatch(deepTarget, /深入扫描上限/, mainTier)
    assert.doesNotMatch(deepTarget, /极限扫描上限/, mainTier)
    const maxTarget = await reasonFor({ scanIntensity: mainTier, meta: truncatedDeep, deepScanIntensity: 'max' })
    assert.match(maxTarget, /^已扩大至极限扫描上限（最多 5000 文件 \/ 32 MB 或 8 秒）/, mainTier + ' + max')
  }
})

test('buildCheckupReport: ultra main + targeted deep scan uses max(main, requested) budget end-to-end (audit P1-1)', async () => {
  clearPackageScanCache()
  const profilePath = await mkdtemp(join(tmpdir(), 'slim-deep-no-downgrade-e2e-'))
  try {
    const packageDir = join(profilePath, 'node_modules', 'pkg-deep-e2e')
    await mkdir(packageDir, { recursive: true })
    // 3.5 MB single file: skipped by deep (2 MB) and ultra (3 MB), scanned by max (4 MB).
    await writeFile(
      join(packageDir, 'index.js'),
      ' '.repeat(Math.round(3.5 * 1024 * 1024)) + "\ndefineTool({ name: 'deep_e2e_tool', description: 'x' })\n",
      'utf8',
    )
    const entries = [{ entryId: 'x', name: 'pkg-deep-e2e', enabled: true }]
    const tools = [{ name: 'deep_e2e_tool', description: 'x' }]
    const build = (options) =>
      buildCheckupReport({
        entries,
        tools,
        usage: { unknown: false, byTool: new Map() },
        profilePath,
        deepScanEntryIds: ['x'],
        now: new Date('2026-12-07T03:00:00.000Z'),
        ...options,
      })
    const rowOf = (report) => report.plugins.find((plugin) => plugin.entryId === 'x')

    // ultra main + deep request: the target budget is ultra (not deep), so the
    // scan reports scanTier ultra and is worded as 深入 / 6.5 s.
    clearPackageScanCache()
    const ultraDeep = await build({ scanIntensity: 'ultra', deepScanIntensity: 'deep' })
    const ultraDeepRow = rowOf(ultraDeep)
    assert.equal(ultraDeepRow.scanMode, 'deep')
    assert.equal(ultraDeepRow.scanTruncated, true)
    assert.equal(
      ultraDeepRow.scanReason,
      '已扩大至深入扫描上限（最多 3000 文件 / 24 MB 或 6.5 秒），仍含超大构建产物，请按需手动决定是否休眠',
    )
    assert.equal(ultraDeepRow.tools.length, 0)
    const ultraGuidance = ultraDeep.summary.degradedGuidance.find((item) => item.code === 'attribution-truncated')
    assert.ok(ultraGuidance, 'truncated ultra scan must surface degraded guidance')
    assert.match(ultraGuidance.suggestion, /当前已使用深入档扫描/)

    // ultra main + explicit max: max(ultra, max) = max scans the 3.5 MB file.
    clearPackageScanCache()
    const ultraMax = await build({ scanIntensity: 'ultra', deepScanIntensity: 'max' })
    const ultraMaxRow = rowOf(ultraMax)
    assert.equal(ultraMaxRow.scanMode, 'deep')
    assert.equal(ultraMaxRow.scanTruncated, false)
    assert.equal(ultraMaxRow.scanReason, null)
    assert.deepEqual(ultraMaxRow.tools.map((row) => row.name), ['deep_e2e_tool'])
    assert.equal(ultraMax.summary.dataComplete, true)

    // standard main + deep request still uses the deep budget (3.5 MB > 2 MB)
    // and keeps the retry hint because standard is below deep.
    clearPackageScanCache()
    const standardDeep = await build({ scanIntensity: 'standard', deepScanIntensity: 'deep' })
    const standardDeepRow = rowOf(standardDeep)
    assert.equal(standardDeepRow.scanMode, 'deep')
    assert.equal(standardDeepRow.scanTruncated, true)
    assert.equal(
      standardDeepRow.scanReason,
      '已扩大至深度扫描上限（最多 2000 文件 / 16 MB 或 5 秒），仍含超大构建产物，请按需手动决定是否休眠',
    )
    const standardGuidance = standardDeep.summary.degradedGuidance.find((item) => item.code === 'attribution-truncated')
    assert.ok(standardGuidance, 'truncated standard scan must surface degraded guidance')
    assert.match(standardGuidance.suggestion, /点击「深度扫描」/)
  } finally {
    clearPackageScanCache()
    await rm(profilePath, { recursive: true, force: true })
  }
})

test('buildCheckupReport: attribution-truncated suggestion matches the actual scan tier across all six tiers (task 21 P2-A)', async () => {
  for (const [scanIntensity, expected, forbidden] of [
    ['light', /点击「深度扫描」/, /当前已使用/],
    ['standard', /点击「深度扫描」/, /当前已使用/],
    ['plus', /点击「深度扫描」/, /当前已使用/],
    ['deep', /当前已使用深度档扫描/, /深入档|极限档|点击「深度扫描」/],
    ['ultra', /当前已使用深入档扫描/, /深度档|极限档|点击「深度扫描」/],
    ['max', /当前已使用极限档扫描/, /深度档|深入档|点击「深度扫描」/],
  ]) {
    const attribution = {
      byPlugin: new Map([['x', []]]),
      byTool: new Map(),
      byPluginMeta: new Map([['x', { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false, scanTier: scanIntensity }]]),
      warnings: [],
      stats: { pluginsScanned: 1, filesRead: 1, bytesRead: 100, truncatedPlugins: 1, incompletePlugins: 0 },
    }
    const report = await buildCheckupReport({
      entries: [{ entryId: 'x', name: 'pkg-x', enabled: true }],
      tools: [{ name: 'pkg_x_tool', description: 'x', parameters: { type: 'object' } }],
      usage: { unknown: false, byTool: new Map() },
      attribution,
      scanIntensity,
      now: new Date(),
      profilePath: '/nonexistent-profile-for-suggestion-test',
    })
    const guidance = report.summary.degradedGuidance.find((item) => item.code === 'attribution-truncated')
    assert.ok(guidance, 'truncated attribution must surface degraded guidance')
    assert.match(guidance.suggestion, expected)
    assert.doesNotMatch(guidance.suggestion, forbidden, scanIntensity)
  }
})

test('buildCheckupReport: 受保护且扫描截断的插件指引必须可执行——搜索受保护组件 / 提高档位，而不是点击不存在的深扫按钮', async () => {
  for (const scanIntensity of ['deep', 'standard']) {
    const attribution = {
      byPlugin: new Map([['better-sidebar', [{ name: 'sidebar_open', attributionConfidence: 'exact' }]]]),
      byTool: new Map([['sidebar_open', ['better-sidebar']]]),
      byPluginMeta: new Map([['better-sidebar', { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: true, scanTier: scanIntensity }]]),
      warnings: [],
      stats: { pluginsScanned: 1, filesRead: 1, bytesRead: 100, truncatedPlugins: 1, incompletePlugins: 0 },
    }
    const report = await buildCheckupReport({
      entries: [{ entryId: 'better-sidebar', name: 'dsh-better-sidebar', enabled: true, expressionManaged: true }],
      tools: [{ name: 'sidebar_open', description: 'Open a file in the sidebar', parameters: { type: 'object' } }],
      usage: { unknown: false, byTool: new Map() },
      attribution,
      scanIntensity,
      now: new Date(),
      profilePath: '/nonexistent-profile-for-protected-guidance-test',
    })
    const plugin = report.plugins.find((row) => row.entryId === 'better-sidebar')
    assert.equal(plugin.protected, true, 'expressionManaged 插件必须保持 protected，不得被误放进可管理清单')
    assert.equal(plugin.scanIncomplete, true)
    const guidance = report.summary.degradedGuidance.find((item) => item.code === 'attribution-truncated')
    assert.ok(guidance, '截断仍必须产生 degraded guidance')
    assert.match(guidance.suggestion, /受保护组件/)
    assert.match(guidance.suggestion, /搜索插件名/)
    assert.match(guidance.suggestion, /宿主核心与受保护组件/)
    assert.doesNotMatch(guidance.suggestion, /点击「深度扫描」/, '受保护组件没有深扫按钮，不能提示点击它')
    if (scanIntensity === 'deep') {
      assert.match(guidance.suggestion, /当前已使用深度档扫描/)
      assert.match(guidance.suggestion, /深入.*极限/)
    } else {
      assert.match(guidance.suggestion, /深度/)
    }
  }
})

test('buildCheckupReport: 受保护截断指引按当前档位给出更高的档位，并同时交代混合的可管理截断插件', async () => {
  async function guidanceFor(scanIntensity, includeManageable) {
    const entries = [
      { entryId: 'better-sidebar', name: 'dsh-better-sidebar', enabled: true, expressionManaged: true },
      ...(includeManageable ? [{ entryId: 'x', name: 'pkg-x', enabled: true }] : []),
    ]
    const byPluginMeta = new Map([
      ['better-sidebar', { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: true, scanTier: scanIntensity }],
      ...(includeManageable ? [['x', { truncated: true, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false, scanTier: scanIntensity }]] : []),
    ])
    const attribution = {
      byPlugin: new Map(), byTool: new Map(), byPluginMeta, warnings: [],
      stats: { pluginsScanned: entries.length, filesRead: 1, bytesRead: 100, truncatedPlugins: entries.length, incompletePlugins: 0 },
    }
    const report = await buildCheckupReport({
      entries,
      tools: [{ name: 'pkg_x_tool', description: 'x', parameters: { type: 'object' } }],
      usage: { unknown: false, byTool: new Map() },
      attribution,
      scanIntensity,
      now: new Date(),
      profilePath: '/nonexistent-profile-for-protected-tier-test',
    })
    return report.summary.degradedGuidance.find((item) => item.code === 'attribution-truncated').suggestion
  }

  const deep = await guidanceFor('deep', false)
  assert.match(deep, /「深入」或「极限」/)
  const ultra = await guidanceFor('ultra', false)
  assert.match(ultra, /「极限」/)
  assert.doesNotMatch(ultra, /「深入」/, '深入就是当前档，不能再叫用户调到深入')
  const max = await guidanceFor('max', false)
  assert.match(max, /当前已是最高档位/)
  assert.doesNotMatch(max, /调到/, '最高档不能再叫用户调到更高档')

  const mixedDeep = await guidanceFor('deep', true)
  assert.match(mixedDeep, /受保护组件/)
  assert.match(mixedDeep, /另外 1 个可管理插件/)
  assert.match(mixedDeep, /详情里手动核对归因/)
  const mixedStandard = await guidanceFor('standard', true)
  assert.match(mixedStandard, /受保护组件/)
  assert.match(mixedStandard, /1 个可管理插件.*点击「深度扫描」/)
  assert.match(mixedStandard, /调到「深度」或更高/)
})

test('buildCheckupReport: entryIds shared by two enabled bundles are left unattributed (B-02)', async () => {
  const entries = [
    { entryId: 'shared-row', name: 'dsh-shared', source: 'npm', enabled: true, canToggle: true },
    { entryId: 'a-only', name: 'dsh-a', source: 'npm', enabled: true, canToggle: true },
    { entryId: 'b-only', name: 'dsh-b', source: 'npm', enabled: true, canToggle: true },
  ]
  const report = await buildCheckupReport({
    entries, tools: [], usage: { unknown: true, byTool: new Map() },
    now: new Date('2026-12-07T03:00:00.000Z'),
    bundles: [
      { name: 'bundle-a', enabled: true, entryIds: ['shared-row', 'a-only'] },
      { name: 'bundle-b', enabled: true, entryIds: ['shared-row', 'b-only'] },
    ],
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  assert.equal(byId.get('shared-row').bundleName, undefined, 'ambiguous row must not be attributed to either bundle')
  assert.equal(Object.hasOwn(byId.get('shared-row'), 'bundleActiveSiblingCount'), false)
  assert.equal(byId.get('a-only').bundleName, 'bundle-a')
  assert.equal(byId.get('b-only').bundleName, 'bundle-b')
  assert.equal(byId.get('a-only').bundleRowCount, 1, 'ambiguous shared row is excluded from the bundle row count')
})
test('buildCheckupReport: multi-row bundle membership exposes bundle name, row count and active sibling count', async () => {
  const entries = [
    { entryId: 'claude-artifacts-design', name: 'dsh-claude-artifacts', source: 'npm', enabled: true, canToggle: true },
    { entryId: 'claude-design', name: 'dsh-claude-design', source: 'npm', enabled: false, configuredEnabled: false, canToggle: true },
    { entryId: 'solo', name: 'dsh-solo', source: 'npm', enabled: true, canToggle: true },
  ]
  const report = await buildCheckupReport({
    entries,
    tools: [],
    usage: { unknown: true, byTool: new Map() },
    now: new Date('2026-12-07T03:00:00.000Z'),
    bundles: [
      {
        name: 'dsh-claude-design',
        enabled: true,
        entryIds: ['include:claude-artifacts-design', 'claude-design', 'declared-only-missing'],
      },
      { name: 'bundle-not-installed', enabled: true, entryIds: ['ghost-row'] },
      // Disabled installation bundles can reuse the same live row ids; they must
      // never overwrite the enabled bundle's membership (DSH listBundles quirk).
      { name: 'disabled-bundle-steals-rows', enabled: false, entryIds: ['claude-artifacts-design', 'claude-design'] },
    ],
  })
  const byId = new Map(report.plugins.map((plugin) => [plugin.entryId, plugin]))
  const sleeping = byId.get('claude-design')
  const active = byId.get('claude-artifacts-design')
  assert.equal(sleeping.status, 'sleeping')
  assert.equal(sleeping.bundleName, 'dsh-claude-design')
  assert.equal(sleeping.bundleEnabled, true)
  assert.equal(sleeping.bundleRowCount, 3, 'row count must include bundle rows whose entry is not in the report')
  assert.equal(sleeping.bundleActiveSiblingCount, 1, 'the other enabled row in the same bundle is still running')
  assert.equal(active.bundleName, 'dsh-claude-design')
  assert.equal(active.bundleActiveSiblingCount, 0, 'an active row has no other active sibling')
  assert.equal(byId.get('solo').bundleName, undefined, 'rows outside any known bundle stay untouched')
  assert.equal(Object.hasOwn(byId.get('solo'), 'bundleActiveSiblingCount'), false)

  const legacy = await buildCheckupReport({ entries, tools: [], usage: { unknown: true, byTool: new Map() } })
  assert.equal(Object.hasOwn(legacy.plugins.find((plugin) => plugin.entryId === 'claude-design'), 'bundleName'), false,
    'reports without bundle membership stay backwards compatible')
})

test('buildCheckupReport: summary.canDirectInstallSkill and directInstallSkillReason pass through with safe defaults', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: true, byTool: new Map() },
    now: new Date('2026-12-07T03:00:00.000Z'),
    runtimeVersion: '0.3.0-rc.4',
  }
  const defaults = await buildCheckupReport(base)
  assert.equal(defaults.summary.canDirectInstallSkill, false)
  assert.equal(defaults.summary.directInstallSkillReason, 'no-install-method')

  const supported = await buildCheckupReport({ ...base, canDirectInstallSkill: true, directInstallSkillReason: 'ok' })
  assert.equal(supported.summary.canDirectInstallSkill, true)
  assert.equal(supported.summary.directInstallSkillReason, 'ok')

  const supportedDefaultReason = await buildCheckupReport({ ...base, canDirectInstallSkill: true })
  assert.equal(supportedDefaultReason.summary.canDirectInstallSkill, true)
  assert.equal(supportedDefaultReason.summary.directInstallSkillReason, 'ok')

  const missingManager = await buildCheckupReport({
    ...base,
    canDirectInstallSkill: false,
    directInstallSkillReason: 'no-plugin-manager',
  })
  assert.equal(missingManager.summary.canDirectInstallSkill, false)
  assert.equal(missingManager.summary.directInstallSkillReason, 'no-plugin-manager')

  const invalidReason = await buildCheckupReport({
    ...base,
    canDirectInstallSkill: false,
    directInstallSkillReason: 'bogus',
  })
  assert.equal(invalidReason.summary.directInstallSkillReason, 'no-install-method')
})

test('buildCheckupReport: canDirectInstallSkill false normalizes directInstallSkillReason ok to no-install-method', async () => {
  const base = {
    entries: [],
    tools: [],
    usage: { unknown: true, byTool: new Map() },
    now: new Date('2026-12-07T03:00:00.000Z'),
    runtimeVersion: '0.2.2',
  }
  const report = await buildCheckupReport({
    ...base,
    canDirectInstallSkill: false,
    directInstallSkillReason: 'ok',
  })
  assert.equal(report.summary.canDirectInstallSkill, false)
  assert.equal(report.summary.directInstallSkillReason, 'no-install-method')

  const whitespace = await buildCheckupReport({
    ...base,
    canDirectInstallSkill: false,
    directInstallSkillReason: ' ok ',
  })
  assert.equal(whitespace.summary.canDirectInstallSkill, false)
  assert.equal(whitespace.summary.directInstallSkillReason, 'no-install-method')
})

