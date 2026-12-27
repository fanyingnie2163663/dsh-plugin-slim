import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { analyzeOverlaps } from '../lib/overlap.js'

function overlapsOf(result, entryId) {
  return result.overlapsByEntryId.get(entryId) ?? []
}

function makeFeishuTablePlugin(entryId) {
  const toolSuffix = entryId.replace(/[^a-z0-9]/gi, '_')
  return {
    entryId,
    name: 'dsh-' + entryId,
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '飞书多维表格协作与记录同步',
    rawDescription: 'Feishu Bitable spreadsheet sync helper',
    keywords: ['feishu', 'bitable', 'spreadsheet', '多维表格'],
    tools: [
      {
        name: 'rows_' + toolSuffix,
        description: '同步飞书多维表格记录到多维表格',
        parameters: {
          type: 'object',
          properties: {
            bitable_token: { type: 'string', description: '多维表格 token' },
          },
        },
      },
    ],
  }
}

test('functional overlap: different names, both web search, reports bilingual matched features', () => {
  const radar = {
    entryId: 'radar-search',
    name: 'dsh-radar-search',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '实时联网搜索互联网网页并抓取网页内容',
    rawDescription: 'online internet search engine and web fetch helper',
    keywords: ['联网搜索', 'web-search'],
    tools: [
      {
        name: 'radar_query',
        description: '执行联网搜索并抓取网页内容',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            url: { type: 'string', description: '目标网页链接' },
          },
        },
      },
    ],
  }
  const harbor = {
    entryId: 'harbor-net',
    name: 'dsh-harbor-net',
    enabled: true,
    used30d: 12,
    canToggle: true,
    description: 'Web search and fetch webpage content',
    rawDescription: 'web search engine and web fetch toolkit',
    keywords: ['web-search', 'web-fetch'],
    tools: [
      {
        name: 'harbor_fetch',
        description: 'search the web and fetch url content',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'search keywords' },
            url: { type: 'string', description: 'target url' },
          },
        },
      },
    ],
  }

  const result = analyzeOverlaps({ plugins: [radar, harbor] })
  const group = result.groups.find((row) => row.domainId === 'web-search-fetch')
  assert.ok(group, 'web-search-fetch overlap group must be detected')
  assert.equal(group.kind, 'native-overlap')
  assert.equal(group.members.length, 2)
  assert.equal(group.primaryEntryId, 'native:web-search-fetch')
  // Chinese + English functional features are both surfaced.
  assert.ok(group.matchedFeatures.includes('联网搜索'))
  assert.ok(group.matchedFeatures.includes('网页抓取'))
  assert.ok(group.matchedFeatures.some((feature) => /web search/i.test(feature)))
  assert.ok(group.matchedFeatures.some((feature) => /web fetch/i.test(feature)))

  for (const entryId of ['radar-search', 'harbor-net']) {
    const overlap = overlapsOf(result, entryId).find((row) => row.domainId === 'web-search-fetch')
    assert.ok(overlap, entryId + ' must receive the overlap row')
    assert.equal(overlap.kind, 'native-overlap')
    assert.equal(overlap.severity, 'high')
    assert.ok(overlap.matchedFeatures.length > 0)
    assert.ok(overlap.keepWhen.length > 0)
    assert.ok(overlap.nativeTarget)
    assert.equal(overlap.nativeTarget.enabledInHost, true)
  }
  assert.deepEqual(group.redundantEntryIds, ['radar-search'])
})

test('functional overlap: different names, both Feishu Bitable, detected by IDF similarity', () => {
  const hive = {
    entryId: 'hive-sheet',
    name: 'dsh-hive-sheet',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '飞书多维表格协作与记录同步',
    rawDescription: 'Feishu Bitable spreadsheet sync helper',
    keywords: ['feishu', 'bitable', 'spreadsheet', '多维表格'],
    tools: [
      {
        name: 'hive_rows',
        description: '同步飞书多维表格记录到多维表格',
        parameters: {
          type: 'object',
          properties: {
            bitable_token: { type: 'string', description: '多维表格 token' },
          },
        },
      },
    ],
  }
  const grid = {
    entryId: 'lark-grid',
    name: 'dsh-lark-grid',
    enabled: true,
    used30d: 3,
    canToggle: true,
    description: 'Lark 多维表格数据同步与表格记录管理',
    rawDescription: 'Lark Bitable spreadsheet sync',
    keywords: ['lark', 'bitable', 'spreadsheet', '多维表格'],
    tools: [
      {
        name: 'lark_rows',
        description: '同步 Lark 多维表格记录',
        parameters: {
          type: 'object',
          properties: {
            bitable_token: { type: 'string', description: '多维表格 token' },
          },
        },
      },
    ],
  }

  const result = analyzeOverlaps({ plugins: [hive, grid] })
  assert.equal(result.groups.length, 1)
  const group = result.groups[0]
  assert.equal(group.kind, 'peer-overlap')
  assert.equal(group.domainId, 'peer-similarity')
  assert.deepEqual(
    group.members.map((member) => member.entryId).sort(),
    ['hive-sheet', 'lark-grid'],
  )
  const featureText = group.matchedFeatures.join(' ')
  assert.match(featureText, /飞书|Lark/)
  assert.match(featureText, /多维表格|表格|spreadsheet/i)
  assert.ok(group.matchedFeatures.length >= 2)
  assert.ok(!group.matchedFeatures.includes('格同'), 'must not leak cross-word CJK boundary fragments')
  assert.equal(typeof group.summary, 'string')

  for (const entryId of ['hive-sheet', 'lark-grid']) {
    const overlap = overlapsOf(result, entryId).find((row) => row.kind === 'peer-overlap')
    assert.ok(overlap, entryId + ' must receive a peer-overlap row')
    assert.equal(overlap.domainId, 'peer-similarity')
    assert.ok(overlap.peer)
    assert.ok(overlap.matchedFeatures.length > 0)
  }
})

test('anti-false-kill: 0-tool pure UI skin plugins never trigger any overlap', () => {
  const claudeStyle = {
    entryId: 'claude-style',
    name: 'dsh-claude-style',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Claude 风格 UI 主题皮肤，桌面 desktop interface 美化与 image 背景',
    rawDescription: 'claude style ui skin desktop theme and image background',
    keywords: ['ui', 'theme', 'skin', 'desktop'],
    tools: [],
  }
  const slim = {
    entryId: 'plugin-slim',
    name: 'dsh-plugin-slim',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '轻装插件界面与桌面 UI image 展示优化',
    rawDescription: 'plugin slim ui desktop layout helper',
    keywords: ['ui', 'desktop', 'image'],
    tools: [],
  }

  const result = analyzeOverlaps({ plugins: [claudeStyle, slim] })
  assert.deepEqual(result.groups, [])
  assert.deepEqual(overlapsOf(result, 'claude-style'), [])
  assert.deepEqual(overlapsOf(result, 'plugin-slim'), [])
  assert.equal(result.summary.overlapGroupCount, 0)
  assert.equal(result.summary.overlapPluginCount, 0)
})

test('anti-false-kill: image generation (Flux / 文生图) never reports vision-doc-ocr', () => {
  const flux = {
    entryId: 'flux-art',
    name: 'dsh-flux-art',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Flux 文生图与 AI 绘画插件，根据提示词生成图片',
    rawDescription: 'Flux text-to-image generation helper, generate image from prompt',
    keywords: ['flux', 'text-to-image', '文生图'],
    tools: [
      {
        name: 'flux_generate',
        description: 'Flux 生图模型，输入 prompt 生成图片',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'image prompt' },
          },
        },
      },
    ],
  }

  const result = analyzeOverlaps({ plugins: [flux] })
  assert.equal(result.groups.some((group) => group.domainId === 'vision-doc-ocr'), false)
  assert.deepEqual(result.groups, [])
  assert.deepEqual(overlapsOf(result, 'flux-art'), [])
})

test('anti-false-kill: local code search never reports web-search-fetch', () => {
  const codeHunter = {
    entryId: 'code-hunter',
    name: 'dsh-code-hunter',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '本地代码检索与工作区搜索，支持 ripgrep 与语法树符号搜索',
    rawDescription: 'local codebase search with ripgrep, ast symbol search in workspace',
    keywords: ['ripgrep', 'codebase', 'symbol'],
    tools: [
      {
        name: 'ripgrep_search',
        description: '在本地代码库中搜索文本与符号',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'regex pattern' },
            path: { type: 'string', description: 'workspace path' },
          },
        },
      },
    ],
  }

  const result = analyzeOverlaps({ plugins: [codeHunter] })
  assert.equal(result.groups.some((group) => group.domainId === 'web-search-fetch'), false)
  assert.deepEqual(result.groups, [])
  assert.deepEqual(overlapsOf(result, 'code-hunter'), [])
})

test('anti-false-kill: SQL explain_plan never reports agent-orchestration', () => {
  const sqlInsight = {
    entryId: 'sql-insight',
    name: 'dsh-sql-insight',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'SQL 查询优化插件，使用 explain_plan 分析查询计划与执行计划',
    rawDescription: 'SQL explain plan analyzer for query execution plan',
    keywords: ['sql', 'explain_plan', 'query plan'],
    tools: [
      {
        name: 'explain_plan',
        description: '解释 SQL 查询计划与执行计划',
        parameters: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: 'SQL statement' },
          },
        },
      },
    ],
  }

  const result = analyzeOverlaps({ plugins: [sqlInsight] })
  assert.equal(result.groups.some((group) => group.domainId === 'agent-orchestration'), false)
  assert.deepEqual(result.groups, [])
  assert.deepEqual(overlapsOf(result, 'sql-insight'), [])
})

test('anti-false-kill: github:search vs notion:search strips to a single generic verb and never conflicts', () => {
  const githubPlugin = {
    entryId: 'gh-tools',
    name: 'dsh-gh-tools',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'GitHub 仓库与拉取请求管理',
    tools: [{ name: 'github:search', description: '搜索 GitHub 仓库与 PR' }],
  }
  const notionPlugin = {
    entryId: 'notion-tools',
    name: 'dsh-notion-tools',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Notion 笔记与页面管理',
    tools: [{ name: 'notion:search', description: '搜索 Notion 页面笔记' }],
  }

  const result = analyzeOverlaps({ plugins: [githubPlugin, notionPlugin] })
  assert.equal(result.groups.some((group) => group.kind === 'tool-conflict'), false)
  assert.deepEqual(result.groups, [])
  assert.equal(result.summary.toolConflictCount, 0)
})

test('anti-false-kill: direct dependents base + extension are skipped across all three layers', () => {
  const base = {
    entryId: 'memory-base',
    name: 'dsh-memory-base',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '长期记忆与知识库回忆插件的底座',
    rawDescription: 'long-term memory knowledge base persistent memory store',
    keywords: ['memory', 'knowledge-base'],
    tools: [{ name: 'memory_recall', description: '从长期记忆知识库中回忆内容' }],
    dependents: [{ entryId: 'memory-ext', name: 'dsh-memory-ext', relation: 'dependency' }],
  }
  const extension = {
    entryId: 'memory-ext',
    name: 'dsh-memory-ext',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '长期记忆与知识库扩展',
    rawDescription: 'long-term memory knowledge base extension',
    keywords: ['memory', 'knowledge-base'],
    tools: [{ name: 'memory_recall', description: '记忆检索扩展' }],
  }

  const result = analyzeOverlaps({ plugins: [base, extension] })
  assert.deepEqual(result.groups, [])
  assert.deepEqual(overlapsOf(result, 'memory-base'), [])
  assert.deepEqual(overlapsOf(result, 'memory-ext'), [])
})

test('anti-false-kill: heuristic shared tool name is not a runtime hard conflict', () => {
  const heuristicPlugin = {
    entryId: 'heur-one',
    name: 'dsh-heur-one',
    enabled: true,
    used30d: 0,
    canToggle: true,
    tools: [{ name: 'shared_lookup', description: '', attributionConfidence: 'heuristic' }],
  }
  const exactPlugin = {
    entryId: 'exact-two',
    name: 'dsh-exact-two',
    enabled: true,
    used30d: 0,
    canToggle: true,
    tools: [{ name: 'shared_lookup', description: '', attributionConfidence: 'exact' }],
  }

  const heuristicResult = analyzeOverlaps({ plugins: [heuristicPlugin, exactPlugin] })
  assert.equal(heuristicResult.groups.some((group) => group.kind === 'tool-conflict'), false)
  assert.deepEqual(heuristicResult.groups, [])

  // Contrast: two exact registrations of the same raw name are a real conflict.
  const exactResult = analyzeOverlaps({
    plugins: [
      { ...heuristicPlugin, tools: [{ name: 'shared_lookup', description: '', attributionConfidence: 'exact' }] },
      exactPlugin,
    ],
  })
  const conflict = exactResult.groups.find((group) => group.kind === 'tool-conflict')
  assert.ok(conflict)
  assert.ok(conflict.matchedFeatures.includes('shared_lookup'))
  // Non-official ties keep the pre-existing lexical entryId order: the rc.3
  // official-candidate length tie-break must not flip them (exact-two < heur-one
  // is lexical, while heur-one is shorter).
  assert.equal(conflict.primaryEntryId, 'exact-two')
  assert.deepEqual(conflict.redundantEntryIds, ['heur-one'])
  const exactOverlap = overlapsOf(exactResult, 'exact-two').find((row) => row.kind === 'tool-conflict')
  assert.ok(exactOverlap)
  assert.deepEqual(exactOverlap.conflictingTools, ['shared_lookup'])
})

test('tool conflict: unattributed MCP web_search collides with plugin web-search and marks peer.unattributed', () => {
  const consumer = {
    entryId: 'mcp-consumer',
    name: 'dsh-mcp-consumer',
    enabled: true,
    used30d: 2,
    canToggle: true,
    description: 'MCP 工具消费者',
    tools: [{ name: 'web-search', description: 'search tool' }],
  }

  const result = analyzeOverlaps({
    plugins: [consumer],
    unattributedTools: [{ name: 'web_search', description: 'MCP web search', used30d: 0, estimatedTokens: 200 }],
  })
  const conflict = result.groups.find((group) => group.kind === 'tool-conflict')
  assert.ok(conflict, 'tool-conflict group must be detected')
  assert.equal(conflict.severity, 'high')
  assert.equal(conflict.domainId, 'tool-conflict')
  assert.ok(conflict.matchedFeatures.includes('web-search'))
  assert.ok(conflict.matchedFeatures.includes('web_search'))
  const unattributedMember = conflict.members.find((member) => member.unattributed === true)
  assert.ok(unattributedMember)
  assert.equal(unattributedMember.entryId, 'unattributed:web_search')

  const pluginOverlap = overlapsOf(result, 'mcp-consumer').find((row) => row.kind === 'tool-conflict')
  assert.ok(pluginOverlap)
  assert.deepEqual(pluginOverlap.conflictingTools, ['web-search', 'web_search'])
  assert.match(pluginOverlap.reason, /未归因|MCP/)
  assert.ok(pluginOverlap.peer)
  assert.equal(pluginOverlap.peer.unattributed, true)
  assert.equal(pluginOverlap.peer.entryId, 'unattributed:web_search')
})

test('native Computer Use: enabledInHost and note honestly differ when builtin is off vs on', () => {
  const makeDesktopPlugin = () => ({
    entryId: 'desktop-gui',
    name: 'dsh-desktop-gui',
    enabled: true,
    used30d: 1,
    canToggle: true,
    description: '桌面 GUI 操控插件：控制鼠标键盘、自动点击屏幕并截图',
    rawDescription: 'desktop automation helper to control mouse and keyboard, click screen and take screenshot',
    keywords: ['computer-use', 'desktop-automation'],
    tools: [
      {
        name: 'desktop_click',
        description: '控制鼠标键盘并自动点击屏幕',
        parameters: {
          type: 'object',
          properties: {
            x: { type: 'number', description: 'screen x' },
            y: { type: 'number', description: 'screen y' },
            coordinates: { type: 'string', description: 'coordinates' },
          },
        },
      },
    ],
  })

  const offResult = analyzeOverlaps({
    plugins: [
      makeDesktopPlugin(),
      { entryId: 'cua-official', name: '@deepseek-ai/dsh-cua', official: true, enabled: false, tools: [] },
    ],
  })
  const offGroup = offResult.groups.find((group) => group.domainId === 'computer-use')
  assert.ok(offGroup)
  assert.equal(offGroup.nativeTarget.enabledInHost, false)
  assert.match(offGroup.nativeTarget.note, /未开启/)
  const offOverlap = overlapsOf(offResult, 'desktop-gui').find((row) => row.domainId === 'computer-use')
  assert.ok(offOverlap)
  assert.equal(offOverlap.nativeTarget.enabledInHost, false)
  assert.match(offOverlap.nativeTarget.note, /未开启/)

  const onResult = analyzeOverlaps({
    plugins: [
      makeDesktopPlugin(),
      {
        entryId: 'cua-official',
        name: '@deepseek-ai/dsh-cua',
        official: true,
        enabled: true,
        used30d: 5,
        tools: [{ name: 'cua_click', description: 'native computer use click' }],
      },
    ],
  })
  const onGroup = onResult.groups.find((group) => group.domainId === 'computer-use')
  assert.ok(onGroup)
  assert.equal(onGroup.nativeTarget.enabledInHost, true)
  assert.equal(onGroup.nativeTarget.note, null)
  assert.equal(onGroup.primaryEntryId, 'cua-official')
  const onOverlap = overlapsOf(onResult, 'desktop-gui').find((row) => row.domainId === 'computer-use')
  assert.ok(onOverlap)
  assert.equal(onOverlap.nativeTarget.enabledInHost, true)
  assert.equal(onOverlap.nativeTarget.note, null)
  assert.notDeepEqual(offGroup.nativeTarget, onGroup.nativeTarget)
})

test('verdict: high-frequency low-error plugin is active-keep and never enters redundantEntryIds', () => {
  const makeWebPlugin = (entryId, toolName, used30d) => ({
    entryId,
    name: 'dsh-' + entryId,
    enabled: true,
    used30d,
    highFriction: false,
    canToggle: true,
    description: '实时联网搜索与网页抓取',
    tools: [{ name: toolName, description: '联网搜索与抓取网页' }],
  })
  const idle = makeWebPlugin('idle-plugin', 'idle_search', 0)
  const keep = makeWebPlugin('keep-plugin', 'keep_search', 20)
  const top = makeWebPlugin('top-plugin', 'top_search', 100)

  const result = analyzeOverlaps({ plugins: [idle, keep, top] })
  const group = result.groups.find((row) => row.domainId === 'web-search-fetch')
  assert.ok(group)
  assert.equal(group.primaryEntryId, 'native:web-search-fetch')

  const keepMember = group.members.find((member) => member.entryId === 'keep-plugin')
  assert.ok(keepMember)
  assert.equal(keepMember.verdict, 'active-keep')
  assert.equal(group.redundantEntryIds.includes('keep-plugin'), false)
  assert.equal(group.redundantEntryIds.includes('top-plugin'), false)
  assert.deepEqual(group.redundantEntryIds, ['idle-plugin'])

  const keepOverlap = overlapsOf(result, 'keep-plugin').find((row) => row.domainId === 'web-search-fetch')
  assert.ok(keepOverlap)
  assert.equal(keepOverlap.verdict, 'active-keep')
})

test('pendingSleep: pendingRestart + configuredEnabled=false is marked and excluded from redundantEntryIds', () => {
  const pending = {
    entryId: 'pending-plugin',
    name: 'dsh-pending-plugin',
    enabled: true,
    configuredEnabled: false,
    pendingRestart: true,
    used30d: 0,
    canToggle: true,
    description: '长期记忆与知识库检索',
    tools: [{ name: 'pending_memory', description: '从长期记忆知识库中检索' }],
  }
  const live = {
    entryId: 'live-plugin',
    name: 'dsh-live-plugin',
    enabled: true,
    used30d: 8,
    canToggle: true,
    description: '长期记忆与知识库检索',
    tools: [{ name: 'live_memory', description: '从长期记忆知识库中检索' }],
  }

  const result = analyzeOverlaps({ plugins: [pending, live] })
  const group = result.groups.find((row) => row.domainId === 'memory-knowledge')
  assert.ok(group)
  assert.equal(group.kind, 'peer-overlap')
  assert.equal(group.primaryEntryId, 'live-plugin')

  const pendingMember = group.members.find((member) => member.entryId === 'pending-plugin')
  assert.ok(pendingMember)
  assert.equal(pendingMember.pendingSleep, true)
  assert.equal(pendingMember.verdict, 'likely-redundant')
  assert.equal(group.redundantEntryIds.includes('pending-plugin'), false)
  assert.deepEqual(group.redundantEntryIds, [])

  const pendingOverlap = overlapsOf(result, 'pending-plugin').find((row) => row.domainId === 'memory-knowledge')
  assert.ok(pendingOverlap)
  // The peer snapshot from the primary also exposes the pending-sleep state.
  const liveOverlap = overlapsOf(result, 'live-plugin').find((row) => row.domainId === 'memory-knowledge')
  assert.ok(liveOverlap)
  assert.equal(liveOverlap.peer.pendingSleep, true)
})

test('sleeping plugin never participates in pairwise conflicts', () => {
  const active = {
    entryId: 'memory-active',
    name: 'dsh-memory-active',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '长期记忆与知识库检索',
    tools: [{ name: 'memory_shared', description: '记忆检索知识库' }],
  }
  const sleeping = {
    entryId: 'memory-sleeping',
    name: 'dsh-memory-sleeping',
    enabled: false,
    used30d: 0,
    canToggle: true,
    description: '长期记忆与知识库检索',
    tools: [{ name: 'memory_shared', description: '记忆检索知识库' }],
  }

  const sleepingResult = analyzeOverlaps({ plugins: [active, sleeping] })
  assert.deepEqual(sleepingResult.groups, [])
  assert.deepEqual(overlapsOf(sleepingResult, 'memory-active'), [])
  assert.deepEqual(overlapsOf(sleepingResult, 'memory-sleeping'), [])

  // Contrast: when both are awake, the identical tool name is a real conflict.
  const awakeResult = analyzeOverlaps({
    plugins: [active, { ...sleeping, enabled: true }],
  })
  assert.ok(awakeResult.groups.some((group) => group.kind === 'tool-conflict'))
})

test('tool conflict reducible account excludes tools still provided outside the sleep set (P0-2)', () => {
  // Two plugins register the exact same tool name; keeping the primary
  // (active-keep) means the redundant row frees nothing for that shared tool.
  const primary = {
    entryId: 'conflict-primary',
    name: 'dsh-conflict-primary',
    enabled: true,
    canToggle: true,
    used30d: 5,
    alwaysLoadedTokens: 400,
    alwaysLoadedTools: 1,
    description: '',
    tools: [{ name: 'shared_conflict_tool', description: '' }],
  }
  const redundant = {
    entryId: 'conflict-redundant',
    name: 'dsh-conflict-redundant',
    enabled: true,
    canToggle: true,
    used30d: 0,
    alwaysLoadedTokens: 400,
    alwaysLoadedTools: 1,
    description: '',
    tools: [{ name: 'shared_conflict_tool', description: '' }],
  }
  const sharedOnly = analyzeOverlaps({
    plugins: [primary, redundant],
    globalTools: [{ name: 'shared_conflict_tool', estimatedTokens: 400, deferred: false }],
  })
  const sharedOnlyGroup = sharedOnly.groups.find((group) => group.kind === 'tool-conflict')
  assert.ok(sharedOnlyGroup, 'two exact registrations of one tool name must conflict')
  assert.equal(sharedOnlyGroup.primaryEntryId, 'conflict-primary')
  assert.deepEqual(sharedOnlyGroup.redundantEntryIds, ['conflict-redundant'])
  assert.equal(sharedOnlyGroup.reducibleTools, 0, 'the primary still provides the shared tool')
  assert.equal(sharedOnlyGroup.reducibleTokens, 0)
  assert.equal(sharedOnly.summary.overlapReducibleTokens, 0, 'summary must not re-count the kept tool')

  // When the redundant plugin also owns a non-shared tool, only that unique
  // tool is reducible; the shared tool stays loaded through the primary.
  const redundantWithUnique = {
    ...redundant,
    alwaysLoadedTools: 2,
    alwaysLoadedTokens: 700,
    tools: [
      { name: 'shared_conflict_tool', description: '' },
      { name: 'unique_redundant_tool', description: '' },
    ],
  }
  const withUnique = analyzeOverlaps({
    plugins: [primary, redundantWithUnique],
    globalTools: [
      { name: 'shared_conflict_tool', estimatedTokens: 400, deferred: false },
      { name: 'unique_redundant_tool', estimatedTokens: 300, deferred: false },
    ],
  })
  const uniqueGroup = withUnique.groups.find((group) => group.kind === 'tool-conflict')
  assert.ok(uniqueGroup)
  assert.equal(uniqueGroup.primaryEntryId, 'conflict-primary')
  assert.deepEqual(uniqueGroup.redundantEntryIds, ['conflict-redundant'])
  assert.equal(uniqueGroup.reducibleTools, 1)
  assert.equal(uniqueGroup.reducibleTokens, 300)
  assert.equal(withUnique.summary.overlapReducibleTokens, 300)
})

test('safety bounds: cyclic parameters, deep nesting and oversized text never throw or hang', () => {
  const cyclic = { type: 'object', properties: {} }
  cyclic.properties.self = cyclic

  let deep = { type: 'object', description: 'deep leaf' }
  for (let index = 0; index < 50; index += 1) {
    deep = {
      type: 'object',
      description: 'nested level ' + index,
      properties: { ['level' + index]: deep },
    }
  }

  const plugins = [
    {
      entryId: 'cyclic',
      name: 'dsh-cyclic',
      enabled: true,
      tools: [{ name: 'c' + 'y'.repeat(5000), description: 'x'.repeat(5000), parameters: cyclic }],
    },
    {
      entryId: 'deep',
      name: 'dsh-deep',
      enabled: true,
      tools: [{ name: 'd' + 'e'.repeat(5000), description: 'z'.repeat(5000), parameters: deep }],
    },
  ]
  const result = analyzeOverlaps({ plugins })
  assert.ok(Array.isArray(result.groups))
  assert.equal(typeof result.summary.overlapGroupCount, 'number')
})

test('stress: 100 plugins with 1000 tools / 500 skills produce bounded deterministic output', { timeout: 30000 }, () => {
  const plugins = []
  for (let pluginIndex = 0; pluginIndex < 100; pluginIndex += 1) {
    const uid = 'p' + pluginIndex.toString(36)
    const tools = []
    for (let toolIndex = 0; toolIndex < 10; toolIndex += 1) {
      const toolId = uid + 'tool' + toolIndex
      tools.push({
        name: toolId,
        description: toolId + ' ' + uid + 'act' + toolIndex + ' ' + uid + 'obj' + toolIndex,
        parameters: {
          type: 'object',
          properties: {
            [uid + 'param' + toolIndex]: {
              type: 'string',
              description: uid + 'desc' + toolIndex,
            },
          },
        },
      })
    }
    const skills = []
    for (let skillIndex = 0; skillIndex < 5; skillIndex += 1) {
      const skillId = uid + 'skill' + skillIndex
      skills.push({
        name: skillId,
        description: skillId + ' ' + uid + 'note' + skillIndex + ' ' + uid + 'guide' + skillIndex,
        chars: 60,
        estimatedTokens: 12,
      })
    }
    plugins.push({
      entryId: 'stress-' + pluginIndex,
      name: 'dsh-stress-' + pluginIndex,
      enabled: true,
      used30d: pluginIndex % 7,
      canToggle: true,
      description: uid + 'lab ' + uid + 'zone ' + uid + 'craft',
      rawDescription: uid + 'raw ' + uid + 'flow ' + uid + 'mesh',
      keywords: [uid + 'key'],
      skillCount: skills.length,
      skills,
      tools,
    })
  }
  const input = { plugins }
  assert.equal(input.plugins.length, 100)
  assert.equal(input.plugins.reduce((sum, plugin) => sum + plugin.tools.length, 0), 1000)
  assert.equal(input.plugins.reduce((sum, plugin) => sum + plugin.skills.length, 0), 500)

  // Deterministic structure/boundary checks instead of a tight wall-clock
  // assertion: V8 coverage instrumentation adds enough overhead to make a
  // 60 ms threshold flaky, so verify the scaled fixture's complete output and
  // determinism across repeated runs (the 30 s timeout guards against hangs).
  const first = analyzeOverlaps(input)
  assert.equal(first.groups.length, 0)
  assert.equal(first.summary.overlapGroupCount, 0)
  assert.equal(first.summary.overlapPluginCount, 0)
  assert.equal(first.summary.overlapReducibleTokens, 0)
  assert.equal(first.summary.overlapReducibleSkillTokens, 0)
  assert.equal(first.overlapsByEntryId.size, 100)
  for (const plugin of plugins) {
    assert.deepEqual(first.overlapsByEntryId.get(plugin.entryId), [], plugin.entryId)
  }

  const second = analyzeOverlaps(input)
  assert.deepEqual(second.summary, first.summary)
  assert.deepEqual(second.groups, first.groups)
  assert.deepEqual(
    [...second.overlapsByEntryId.entries()],
    [...first.overlapsByEntryId.entries()],
  )

  // Dense shared vocabulary across all 100 plugins must stay bounded by the
  // deterministic pair/operation caps and return valid, deterministic output
  // without hanging or fabricating overlap groups from generic tokens.
  const sharedTokens = Array.from({ length: 100 }, (_, index) => 'v' + index.toString(36))
  const denseDescription = sharedTokens.slice(0, 50).join(' ')
  const denseRawDescription = sharedTokens.slice(50).join(' ')
  const densePlugins = []
  for (let index = 0; index < 100; index += 1) {
    densePlugins.push({
      entryId: 'dense-' + index,
      name: 'dsh-dense-' + index,
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: denseDescription + ' uniq' + index,
      rawDescription: denseRawDescription,
      tools: [{ name: 'dense_tool_' + index, description: '' }],
    })
  }
  const denseResult = analyzeOverlaps({ plugins: densePlugins })
  assert.equal(denseResult.groups.length, 0)
  assert.equal(denseResult.summary.overlapGroupCount, 0)
  assert.equal(denseResult.overlapsByEntryId.size, 100)
  for (const plugin of densePlugins) {
    assert.deepEqual(denseResult.overlapsByEntryId.get(plugin.entryId), [], plugin.entryId)
  }
})

test('Track C1 regressions: English "not", weather vs stock, WeChat/News verticals, !!js official guard, pendingSleep primary, bounded anyOf & global dedupe', () => {
  // P0-1: "not" must never collide with "notes" into memory-knowledge
  const calc = {
    entryId: 'calc-tool',
    name: 'dsh-calc-tool',
    enabled: true,
    used30d: 10,
    canToggle: true,
    description: 'Offline scientific calculator. Does not require internet access.',
    tools: [{ name: 'eval_formula', description: 'Evaluate math formulas without storing data', parameters: { type: 'object', properties: { format: { type: 'string' }, output: { type: 'string' } } } }],
  }
  const weather = {
    entryId: 'weather-tool',
    name: 'dsh-weather-tool',
    enabled: true,
    used30d: 4,
    canToggle: true,
    description: 'Forecast meteorological rainfall. Does not store user location while creating format output report.',
    tools: [{ name: 'forecast_rain', description: 'Return temperature and wind speed', parameters: { type: 'object', properties: { format: { type: 'string' }, output: { type: 'string' } } } }],
  }
  const stock = {
    entryId: 'stock-tool',
    name: 'dsh-stock-tool',
    enabled: true,
    used30d: 3,
    canToggle: true,
    description: 'Equity market ticker quotes. Creating format output report for portfolio value.',
    tools: [{ name: 'quote_equity', description: 'Return stock ticker candles', parameters: { type: 'object', properties: { format: { type: 'string' }, output: { type: 'string' } } } }],
  }
  const unrelatedResult = analyzeOverlaps({ plugins: [calc, weather, stock] })
  assert.deepEqual(unrelatedResult.groups, [], 'unrelated English plugins with "not"/schema boilerplate must not overlap')

  // P1-6: Chinese verticals containing action chars (微信消息 / 新闻阅读) must be recalled
  const wxA = {
    entryId: 'wx-bot-a',
    name: 'dsh-wx-a',
    enabled: true,
    used30d: 12,
    canToggle: true,
    description: '微信群消息自动回复与公众号推送助手',
    tools: [{ name: 'send_wx_msg', description: '向微信好友和微信群发送消息通知' }],
  }
  const wxB = {
    entryId: 'wx-bot-b',
    name: 'dsh-wx-b',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '企业微信与个人微信群消息推送插件',
    tools: [{ name: 'push_wechat_notice', description: '转发公众号推送与微信群消息' }],
  }
  const wxResult = analyzeOverlaps({ plugins: [wxA, wxB] })
  assert.ok(wxResult.groups.some((group) => group.kind === 'peer-overlap'), 'WeChat plugins must trigger layer-2 functional overlap')

  // P0-2: !!js protected community plugin must NOT masquerade as official built-in
  const exprCua = {
    entryId: 'expr-cua',
    name: 'dsh-community-cua',
    enabled: true,
    protected: true,
    protectReason: '该插件行由 !!js 表达式控制，禁止改写',
    canToggle: false,
    used30d: 1,
    description: 'Desktop GUI computer use automation clicking mouse and keyboard',
    tools: [{ name: 'cua_click', description: 'Click desktop coordinates on screen' }],
  }
  const userCua = {
    entryId: 'user-cua',
    name: 'dsh-user-cua',
    enabled: true,
    canToggle: true,
    used30d: 0,
    description: 'Desktop GUI automation taking screenshots and clicking coordinates',
    tools: [{ name: 'screen_tap', description: 'Capture desktop screen and click coordinates' }],
  }
  const cuaResult = analyzeOverlaps({ plugins: [exprCua, userCua], runtimeVersion: '0.3.0-rc.2' })
  const cuaGroup = cuaResult.groups.find((group) => group.domainId === 'computer-use')
  assert.ok(cuaGroup)
  assert.equal(cuaGroup.nativeTarget.enabledInHost, false, '!!js community plugin must not fake enabledInHost=true')
  const exprMember = cuaGroup.members.find((m) => m.entryId === 'expr-cua')
  assert.equal(exprMember.official, false)

  // P1-2: pendingSleep plugin must NOT be selected as primary over active peer
  const oldMem = {
    entryId: 'old-mem',
    name: 'dsh-old-mem',
    enabled: true,
    configuredEnabled: false,
    pendingRestart: true,
    canToggle: true,
    used30d: 20,
    description: 'Long-term memory store and knowledge base vector search',
    tools: [{ name: 'recall_old', description: 'Retrieve persistent memory entries' }],
  }
  const newMem = {
    entryId: 'new-mem',
    name: 'dsh-new-mem',
    enabled: true,
    configuredEnabled: true,
    pendingRestart: false,
    canToggle: true,
    used30d: 2,
    description: 'Persistent memory management and RAG knowledge base retrieval',
    tools: [{ name: 'recall_new', description: 'Search long-term memory store' }],
  }
  const memResult = analyzeOverlaps({ plugins: [oldMem, newMem] })
  const memGroup = memResult.groups.find((group) => group.domainId === 'memory-knowledge')
  assert.ok(memGroup)
  assert.equal(memGroup.primaryEntryId, 'new-mem', 'active plugin must win primary over pendingSleep plugin')
  assert.deepEqual(memGroup.redundantEntryIds, [], 'pendingSleep peer must not be in redundantEntryIds')

  // P0-3: massive anyOf schema must stay bounded and fast
  const hugeAnyOf = Array.from({ length: 50000 }, (_, i) => ({ type: 'string', description: 'branch ' + i }))
  const startHuge = performance.now()
  analyzeOverlaps({
    plugins: [
      {
        entryId: 'huge-schema',
        name: 'dsh-huge-schema',
        enabled: true,
        tools: [{ name: 'huge_tool', description: 'test', parameters: { anyOf: hugeAnyOf } }],
      },
    ],
  })
  assert.ok(performance.now() - startHuge < 100, 'massive anyOf schema must be bounded')

  // Global deduped reducibleTokens + deferredOnly + usageKnown=false (used30d=null -> review)
  const webA = {
    entryId: 'web-a',
    name: 'dsh-web-a',
    enabled: true,
    canToggle: true,
    used30d: 10,
    alwaysLoadedTokens: 500,
    alwaysLoadedTools: 1,
    description: '实时联网搜索与网页抓取工具',
    tools: [{ name: 'alpha_search', description: 'Search the web and fetch webpage content' }],
  }
  const webB = {
    entryId: 'web-b',
    name: 'dsh-web-b',
    enabled: true,
    canToggle: true,
    used30d: null,
    alwaysLoadedTokens: 900,
    alwaysLoadedTools: 1,
    description: '联网搜索互联网网页内容',
    tools: [{ name: 'shared_web_tool', description: 'Web search and webpage crawler' }],
  }
  const webC = {
    entryId: 'web-c',
    name: 'dsh-web-c',
    enabled: true,
    canToggle: true,
    used30d: 0,
    alwaysLoadedTokens: 0,
    alwaysLoadedTools: 0,
    deferredTools: 1,
    description: '互联网搜索与网页抓取插件',
    tools: [{ name: 'deferred_web_tool', description: 'Search the web online', deferred: true }],
  }
  const webResult = analyzeOverlaps({
    plugins: [webA, webB, webC],
    globalTools: [
      { name: 'alpha_search', estimatedTokens: 500, deferred: false },
      { name: 'shared_web_tool', estimatedTokens: 900, deferred: false },
      { name: 'deferred_web_tool', estimatedTokens: 700, deferred: true },
    ],
  })
  const webGroup = webResult.groups.find((group) => group.domainId === 'web-search-fetch')
  assert.ok(webGroup)
  assert.equal(webGroup.reducibleTokens, 900, 'deferred tools must not count in reducibleTokens')
  assert.equal(webResult.summary.overlapReducibleTokens, 900)
  const webBOverlap = overlapsOf(webResult, 'web-b').find((row) => row.domainId === 'web-search-fetch')
  assert.equal(webBOverlap.verdict, 'review', 'unknown usage must yield review')
  const webCOverlap = overlapsOf(webResult, 'web-c').find((row) => row.domainId === 'web-search-fetch')
  assert.equal(webCOverlap.deferredOnly, true)
})

test('new domains: frontend-design, code-review, plugin-marketplace, skill-management and workflow-methodology', () => {
  const designA = {
    entryId: 'frontend-design-a',
    name: 'dsh-frontend-design',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '前端设计 Skill，支持设计系统与设计稿产出',
    skills: [
      {
        name: 'frontend-design',
        description: 'Design system and artboard workflow',
        chars: 120,
        estimatedTokens: 40,
      },
    ],
    tools: [],
  }
  const designB = {
    entryId: 'web-artifact-b',
    name: 'dsh-web-artifact-designer',
    enabled: true,
    used30d: 1,
    canToggle: true,
    description: 'Web artifact designer generating visual mockups',
    skills: [
      {
        name: 'web-artifact',
        description: 'Create HTML/SVG artboards and motion skill',
        chars: 150,
        estimatedTokens: 50,
      },
    ],
    tools: [],
  }
  const designResult = analyzeOverlaps({ plugins: [designA, designB] })
  const designGroup = designResult.groups.find((group) => group.domainId === 'frontend-design')
  assert.ok(designGroup)
  assert.equal(designGroup.kind, 'peer-overlap')
  assert.deepEqual(
    designGroup.members.map((member) => member.entryId).sort(),
    ['frontend-design-a', 'web-artifact-b'],
  )
  for (const member of designGroup.members) {
    assert.equal(typeof member.skillCount, 'number')
    assert.equal(typeof member.skillTokens, 'number')
    assert.equal(typeof member.totalContextTokens, 'number')
    assert.equal(member.skillCount, 1)
    assert.equal(member.totalContextTokens, member.skillTokens)
  }
  assert.ok(designGroup.reducibleSkillTokens > 0)
  assert.ok(designGroup.reducibleTokens >= designGroup.reducibleSkillTokens)

  const reviewA = {
    entryId: 'stardust-review',
    name: '@stardustlc/dsh-review',
    enabled: true,
    used30d: 2,
    canToggle: true,
    description: 'Automatic code review of pull requests with diff analysis',
    tools: [{ name: 'review_diff', description: 'Review code changes and pull request diffs' }],
  }
  const reviewB = {
    entryId: 'brooks-lint',
    name: 'brooks-lint',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Architecture lint and static analysis for code quality review',
    tools: [{ name: 'lint_repo', description: 'Run static analysis and lint on source code' }],
  }
  const reviewResult = analyzeOverlaps({ plugins: [reviewA, reviewB] })
  const reviewGroup = reviewResult.groups.find((group) => group.domainId === 'code-review')
  assert.ok(reviewGroup)
  assert.deepEqual(
    reviewGroup.members.map((member) => member.name).sort(),
    ['@stardustlc/dsh-review', 'brooks-lint'],
  )

  const marketA = {
    entryId: 'dshmarket',
    name: 'dshmarket',
    enabled: true,
    used30d: 4,
    canToggle: true,
    description: 'Browse, search, and one-click install community plugins',
    tools: [{ name: 'market_search', description: 'Search plugin marketplace and install community plugins' }],
  }
  const marketB = {
    entryId: 'official-market',
    name: '@deepseek-ai/dsh-experimental-plugin-market-bundle',
    official: true,
    enabled: true,
    used30d: 1,
    canToggle: true,
    description: 'Official plugin marketplace for discovering and installing plugins',
    tools: [{ name: 'browse_plugin_market', description: 'Browse plugin market and install plugin' }],
  }
  const marketResult = analyzeOverlaps({ plugins: [marketA, marketB] })
  const marketGroup = marketResult.groups.find((group) => group.domainId === 'plugin-marketplace')
  assert.ok(marketGroup)
  assert.deepEqual(
    marketGroup.members.map((member) => member.name).sort(),
    ['@deepseek-ai/dsh-experimental-plugin-market-bundle', 'dshmarket'],
  )

  const skillA = {
    entryId: 'skill-manager-a',
    name: 'dsh-skill-center',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Skill center to browse loaded skills and manage skill library',
    skills: [{ name: 'skill-center', description: 'Browse loaded skills and capability-pack 归置', chars: 80, estimatedTokens: 20 }],
    tools: [],
  }
  const skillB = {
    entryId: 'skill-manager-b',
    name: 'dsh-capability-pack',
    enabled: true,
    used30d: 1,
    canToggle: true,
    description: '能力包管理与技能归置',
    skills: [{ name: 'capability-pack', description: '归置能力包与技能清单', chars: 60, estimatedTokens: 15 }],
    tools: [],
  }
  assert.equal(
    analyzeOverlaps({ plugins: [skillA] }).groups.some((group) => group.domainId === 'skill-management'),
    false,
    'single skill-management plugin must not produce a group',
  )
  const skillResult = analyzeOverlaps({ plugins: [skillA, skillB] })
  assert.ok(skillResult.groups.some((group) => group.domainId === 'skill-management'))

  const methodA = {
    entryId: 'superpowers-dsh',
    name: 'superpowers-dsh',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Test-driven development and systematic debugging workflow methodology',
    skills: [{ name: 'tdd', description: 'Red-green-refactor TDD workflow', chars: 50, estimatedTokens: 12 }],
    tools: [],
  }
  const methodB = {
    entryId: 'methodology-b',
    name: 'dsh-methodology',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '研发方法论：测试驱动开发与系统化调试',
    skills: [{ name: 'methodology', description: '规划工作流与脑暴方法论', chars: 50, estimatedTokens: 12 }],
    tools: [],
  }
  assert.equal(
    analyzeOverlaps({ plugins: [methodA] }).groups.some((group) => group.domainId === 'workflow-methodology'),
    false,
    'single workflow-methodology plugin must not produce a group',
  )
  const methodResult = analyzeOverlaps({ plugins: [methodA, methodB] })
  assert.ok(methodResult.groups.some((group) => group.domainId === 'workflow-methodology'))
})

test('anti-false-kill: pure host theme/sidebar/widget skins and 轻装 itself stay at 0 overlaps', () => {
  const skins = [
    {
      entryId: 'claude-style',
      name: 'dsh-claude-style',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: 'Claude 风格 UI 主题皮肤，桌面 desktop interface 美化',
      rawDescription: 'claude style ui skin desktop theme appearance',
      keywords: ['ui', 'theme', 'skin', 'desktop'],
      skills: [{ name: 'theme-skin', description: 'Desktop theme and sidebar appearance skin', chars: 80, estimatedTokens: 20 }],
      tools: [],
    },
    {
      entryId: 'whale-widget',
      name: 'dsh-whale-widget',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: '桌面挂件与侧边栏小组件美化',
      rawDescription: 'whale widget sidebar appearance theme',
      keywords: ['widget', 'sidebar', 'theme'],
      tools: [],
    },
    {
      entryId: 'better-sidebar',
      name: 'dsh-better-sidebar',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: 'Better sidebar and desktop theme skin',
      rawDescription: 'web gui theme sidebar widget skin',
      keywords: ['sidebar', 'theme', 'widget'],
      tools: [],
    },
    {
      entryId: 'plugin-slim',
      name: 'dsh-plugin-slim',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: '轻装插件界面与桌面 UI image 展示优化',
      rawDescription: 'plugin slim ui desktop layout helper',
      keywords: ['ui', 'desktop', 'image'],
      tools: [],
    },
  ]
  const result = analyzeOverlaps({ plugins: skins })
  assert.deepEqual(result.groups, [])
  for (const skin of skins) {
    assert.deepEqual(overlapsOf(result, skin.entryId), [], skin.entryId)
  }

  // Even alongside two legitimate frontend-design skill plugins, the skins
  // never join the frontend-design group.
  const designA = {
    entryId: 'design-a',
    name: 'dsh-design-a',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '前端设计设计系统 Skill',
    tools: [],
  }
  const designB = {
    entryId: 'design-b',
    name: 'dsh-design-b',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Frontend design and design system skill',
    tools: [],
  }
  const mixed = analyzeOverlaps({ plugins: [...skins, designA, designB] })
  for (const group of mixed.groups) {
    for (const member of group.members) {
      assert.equal(
        ['dsh-claude-style', 'dsh-whale-widget', 'dsh-better-sidebar', 'dsh-plugin-slim'].includes(member.name),
        false,
        group.id + ' must not include skin ' + member.name,
      )
    }
  }
})

test('Chinese-English concept bridge: Layer 2 clusters pure Chinese and pure English context-management plugins', () => {
  const chinese = {
    entryId: 'cn-context',
    name: 'dsh-context-cn',
    enabled: true,
    used30d: 3,
    canToggle: true,
    description: '上下文管理工具，查看上下文占用情况',
    rawDescription: '上下文管理与上下文洞察',
    keywords: ['上下文管理'],
    tools: [],
  }
  const english = {
    entryId: 'en-context',
    name: 'dsh-context-en',
    enabled: true,
    used30d: 2,
    canToggle: true,
    description: 'Manage context insight and context window usage',
    rawDescription: 'context-management and context-insight viewer',
    keywords: ['context-insight'],
    tools: [],
  }
  const result = analyzeOverlaps({ plugins: [chinese, english] })
  const similarity = result.groups.find(
    (group) =>
      group.kind === 'peer-overlap' &&
      group.domainId === 'peer-similarity' &&
      group.members.some((member) => member.entryId === 'cn-context') &&
      group.members.some((member) => member.entryId === 'en-context'),
  )
  assert.ok(similarity, 'Chinese and English plugins must cluster through the concept bridge')
  assert.ok(
    similarity.matchedFeatures.some((feature) => /上下文管理|Context Management/i.test(feature)) ||
      similarity.matchedFeatures.length > 0,
  )
})

test('anti-false-kill: a broad multi-skill toolkit is downgraded to review and never marked redundant by one vertical skill', () => {
  const generalSkills = [
    { name: 'tdd-workflow', description: 'Red-green-refactor TDD workflow', chars: 40, estimatedTokens: 12 },
    { name: 'systematic-debugging', description: 'Systematic debugging workflow', chars: 40, estimatedTokens: 12 },
    { name: 'brainstorming', description: 'Brainstorming and implementation planning', chars: 40, estimatedTokens: 12 },
    { name: 'planning', description: 'Planning workflow for engineering tasks', chars: 40, estimatedTokens: 12 },
    { name: 'collaboration', description: 'Collaboration workflow for teams', chars: 40, estimatedTokens: 12 },
    { name: 'refactoring', description: 'Code refactoring workflow', chars: 40, estimatedTokens: 12 },
    { name: 'testing', description: 'Write tests first methodology', chars: 40, estimatedTokens: 12 },
    { name: 'release', description: 'Release checklist and engineering workflow', chars: 40, estimatedTokens: 12 },
    { name: 'docs', description: 'Documentation planning workflow', chars: 40, estimatedTokens: 12 },
    { name: 'review-prep', description: 'Prepare changes for human review', chars: 40, estimatedTokens: 12 },
    { name: 'commits', description: 'Commit and branch planning workflow', chars: 40, estimatedTokens: 12 },
    { name: 'retro', description: 'Retrospective workflow methodology', chars: 40, estimatedTokens: 12 },
    { name: 'handoff', description: 'Task handoff planning workflow', chars: 40, estimatedTokens: 12 },
  ]
  const superpowers = {
    entryId: 'superpowers-dsh',
    name: 'superpowers-dsh',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Comprehensive developer workflow toolkit with TDD, systematic debugging and planning',
    rawDescription: 'General purpose engineering workflow methodology bundle for day-to-day development',
    keywords: ['workflow', 'tdd', 'debugging', 'planning'],
    skillCount: 15,
    skills: [
      { name: 'code-review', description: 'Code review checklist for pull request changes', chars: 60, estimatedTokens: 16 },
      { name: 'requesting-code-review', description: 'Request code review and review code diffs', chars: 60, estimatedTokens: 16 },
      ...generalSkills,
    ],
    tools: [],
  }
  const review = {
    entryId: 'stardust-review',
    name: '@stardustlc/dsh-review',
    enabled: true,
    used30d: 2,
    canToggle: true,
    description: 'Automatic code review of pull requests with diff analysis',
    tools: [{ name: 'review_diff', description: 'Review code changes and pull request diffs' }],
  }
  const lint = {
    entryId: 'brooks-lint',
    name: 'brooks-lint',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Architecture lint and static analysis for code quality review',
    tools: [{ name: 'lint_repo', description: 'Run static analysis and lint on source code' }],
  }
  const result = analyzeOverlaps({ plugins: [superpowers, review, lint] })
  const group = result.groups.find((row) => row.domainId === 'code-review')
  assert.ok(group, 'code-review vertical group must still exist for the dedicated plugins')
  const member = group.members.find((row) => row.entryId === 'superpowers-dsh')
  assert.ok(member)
  assert.equal(member.verdict, 'review')
  assert.notEqual(member.verdict, 'likely-redundant')
  assert.equal(group.redundantEntryIds.includes('superpowers-dsh'), false)
  const overlap = overlapsOf(result, 'superpowers-dsh').find((row) => row.domainId === 'code-review')
  assert.ok(overlap)
  assert.equal(overlap.verdict, 'review')
  assert.notEqual(overlap.severity, 'high')

  // The other dedicated review plugin is still reported normally.
  assert.equal(group.redundantEntryIds.includes('brooks-lint'), true)
})

test('pluginOrigin: overlap members preserve explicit origins and derive fallbacks for plugins/unattributed', () => {
  const community = {
    entryId: 'web-community',
    name: 'pkg-web-community',
    enabled: true,
    used30d: 1,
    canToggle: true,
    pluginOrigin: 'community',
    description: 'web search and fetch webpage content',
    tools: [
      {
        name: 'web_community_tool',
        description: 'search the web and fetch url content',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
  }
  const local = {
    entryId: 'web-local',
    name: 'pkg-web-local',
    enabled: true,
    used30d: 0,
    canToggle: true,
    pluginOrigin: 'local',
    description: '联网搜索与网页抓取工具',
    tools: [
      {
        name: 'web_local_tool',
        description: '执行联网搜索并抓取网页内容',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
  }
  const result = analyzeOverlaps({ plugins: [community, local] })
  const group = result.groups.find((row) => row.domainId === 'web-search-fetch')
  assert.ok(group)
  const members = new Map(group.members.map((member) => [member.entryId, member]))
  assert.equal(members.get('web-community').pluginOrigin, 'community')
  assert.equal(members.get('web-local').pluginOrigin, 'local')

  // Tool-conflict group: fallbacks derive official/community and unattributed
  // members stay explicitly null (unknown origin, never a fake badge).
  const conflict = analyzeOverlaps({
    plugins: [
      {
        entryId: 'tool-community',
        name: 'pkg-tool-community',
        enabled: true,
        canToggle: true,
        tools: [{ name: 'dup_tool', description: 'dup community' }],
      },
      {
        entryId: 'tool-official',
        name: '@deepseek-ai/dsh-tool-official',
        enabled: true,
        canToggle: true,
        tools: [{ name: 'dup_tool', description: 'dup official' }],
      },
    ],
    unattributedTools: [{ name: 'dup_tool', description: 'dup unattributed mcp' }],
  })
  const conflictGroup = conflict.groups.find((row) => row.kind === 'tool-conflict')
  assert.ok(conflictGroup)
  const conflictMembers = new Map(conflictGroup.members.map((member) => [member.entryId, member]))
  assert.equal(conflictMembers.get('tool-community').pluginOrigin, 'community')
  assert.equal(conflictMembers.get('tool-official').pluginOrigin, 'official')
  const unattributedMember = conflictGroup.members.find((member) => member.unattributed === true)
  assert.ok(unattributedMember)
  assert.equal(unattributedMember.pluginOrigin, null)
})

test('official priority: official plugins are kept first; overlapping high-usage community plugins become sleep suggestions', () => {
  const community = {
    entryId: 'ego-browser', name: 'dsh-ego-browser', enabled: true, used30d: 4700, highFriction: false, canToggle: true,
    description: '桌面 GUI 操控插件：控制鼠标键盘、自动点击屏幕并截图',
    tools: [{ name: 'ego_click', description: '控制鼠标键盘并自动点击屏幕' }],
  }
  const cua = {
    entryId: 'dsh-cua', name: '@deepseek-ai/dsh-cua', official: true, protected: true, enabled: true, used30d: null, canToggle: false,
    description: '桌面 GUI 操控：控制鼠标键盘与点击屏幕', tools: [],
  }
  const sidebar = {
    entryId: 'dsh-sidebar-browser', name: '@deepseek-ai/dsh-client-ui-sidebar-browser', official: true, protected: true, enabled: true, used30d: null, canToggle: false,
    description: '桌面 GUI 操控插件：控制鼠标键盘、自动点击屏幕并截图',
    rawDescription: 'computer use desktop gui automation click screen screenshot', keywords: ['computer-use'],
    tools: [{ name: 'sidebar_click', description: '控制鼠标键盘并自动点击屏幕' }],
  }
  const result = analyzeOverlaps({ plugins: [community, cua, sidebar] })
  const group = result.groups.find((row) => row.domainId === 'computer-use')
  assert.ok(group, 'official + community native overlap group must exist')
  assert.equal(group.primaryEntryId, 'dsh-cua', 'an enabled official plugin is always the primary')
  const members = new Map(group.members.map((member) => [member.entryId, member]))
  assert.equal(members.get('dsh-cua').verdict, 'primary')
  assert.equal(members.get('dsh-sidebar-browser').verdict, 'official-keep', 'other official members are locked-kept')
  assert.equal(members.get('ego-browser').verdict, 'official-preferred', 'high-usage community overlap yields to official priority')
  assert.deepEqual(group.redundantEntryIds, ['ego-browser'], 'only the manageable community member is a sleep candidate')
  assert.equal(group.redundantEntryIds.includes('dsh-cua'), false)
  assert.equal(group.redundantEntryIds.includes('dsh-sidebar-browser'), false)

  // An official member is never a sleep candidate, even when it is technically manageable.
  const manageableOfficial = {
    entryId: 'official-tool', name: '@deepseek-ai/dsh-official-tool', official: true, protected: false, enabled: true, used30d: 0, canToggle: true,
    description: '桌面 GUI 操控：控制鼠标键盘', tools: [{ name: 'official_click', description: '控制鼠标键盘并点击屏幕' }],
  }
  const communityIdle = {
    entryId: 'community-idle', name: 'dsh-community-idle', enabled: true, used30d: 0, highFriction: false, canToggle: true,
    description: '桌面 GUI 操控插件：控制鼠标键盘、自动点击屏幕并截图',
    tools: [{ name: 'community_click', description: '控制鼠标键盘并自动点击屏幕' }],
  }
  const result2 = analyzeOverlaps({ plugins: [communityIdle, manageableOfficial, cua] })
  const group2 = result2.groups.find((row) => row.domainId === 'computer-use')
  assert.ok(group2)
  assert.equal(group2.primaryEntryId, 'official-tool')
  const members2 = new Map(group2.members.map((member) => [member.entryId, member]))
  assert.equal(members2.get('official-tool').verdict, 'primary')
  assert.equal(members2.get('dsh-cua').verdict, 'official-keep')
  assert.equal(group2.redundantEntryIds.includes('official-tool'), false, 'official components are never suggested for sleep')
  assert.equal(group2.redundantEntryIds.includes('dsh-cua'), false)
  assert.deepEqual(group2.redundantEntryIds, ['community-idle'])
})

test('DSH 0.3.0-rc.3 CUA default components: the short core switch ui-cua is primary, not an auxiliary row', () => {
  // 0.3.0-rc.3 enables CUA by default: ui-cua, cua-provider-registry,
  // cua-animations and cua-windows all match browser-automation and have the
  // same null usage / zero footprint. Before the tie-break fix the lexically
  // smallest entryId (cua-animations) was crowned primary. ui-sidebar-browser
  // is a desktop panel without tools and must not count as a provider.
  const officialComponents = [
    { entryId: 'cua-animations', name: '@deepseek-ai/dsh-cua-animations', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'cua-provider-registry', name: '@deepseek-ai/dsh-computer-use', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'ui-cua', name: '@deepseek-ai/dsh-cua', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'cua-windows', name: '@deepseek-ai/dsh-cua-windows', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
  ]
  const sidebarRow = { entryId: 'ui-sidebar-browser', name: '@deepseek-ai/dsh-client-ui-sidebar-browser', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] }
  const ego = {
    entryId: 'ego-browser', name: 'dsh-ego-browser', enabled: true, used30d: 2074, highFriction: false, canToggle: true,
    description: 'Agent 浏览器：把浏览器自动化封装为 37 个 ego_* 结构化工具，内置 ego-lite 运行时',
    tools: [{ name: 'ego_status', description: 'browser automation helper: playwright, css selector, DOM, chrome devtools' }],
  }
  const result = analyzeOverlaps({ plugins: [...officialComponents, sidebarRow, ego], runtimeVersion: '0.3.0-rc.3' })
  const group = result.groups.find((row) => row.domainId === 'browser-automation')
  assert.ok(group)
  assert.equal(group.primaryEntryId, 'ui-cua', 'the short core switch must win the official tie-break')
  assert.match(group.primaryLabel, /@deepseek-ai\/dsh-cua（官方内置）$/)
  const members = new Map(group.members.map((member) => [member.entryId, member]))
  assert.equal(members.get('ui-cua').verdict, 'primary')
  for (const entryId of ['cua-animations', 'cua-provider-registry', 'cua-windows']) {
    assert.equal(members.get(entryId).verdict, 'official-keep')
  }
  assert.equal(members.get('ui-sidebar-browser'), undefined, 'sidebar browser panel is not a browser-automation provider')
  assert.equal(members.get('ego-browser').verdict, 'official-preferred')
  assert.deepEqual(group.redundantEntryIds, ['ego-browser'])
})

test('browser-automation: an explicit cuaEnabled=false has no native coverage and no CUA official candidates', () => {
  const cuaRows = [
    { entryId: 'cua-animations', name: '@deepseek-ai/dsh-cua-animations', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'cua-provider-registry', name: '@deepseek-ai/dsh-computer-use', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'ui-cua', name: '@deepseek-ai/dsh-cua', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'cua-windows', name: '@deepseek-ai/dsh-cua-windows', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
    { entryId: 'ui-sidebar-browser', name: '@deepseek-ai/dsh-client-ui-sidebar-browser', official: true, protected: true, enabled: true, used30d: null, canToggle: false, tools: [] },
  ]
  const ego = {
    entryId: 'ego-browser', name: 'dsh-ego-browser', enabled: true, used30d: 2074, highFriction: false, canToggle: true,
    description: 'Agent 浏览器：把浏览器自动化封装为 37 个 ego_* 结构化工具，内置 ego-lite 运行时',
    tools: [{ name: 'ego_status', description: 'browser automation helper: playwright, css selector, DOM, chrome devtools' }],
  }
  const result = analyzeOverlaps({ plugins: [...cuaRows, ego], runtimeVersion: '0.3.0-rc.3', cuaEnabled: false })
  const group = result.groups.find((row) => row.domainId === 'browser-automation')
  assert.ok(group, 'the community browser plugin still gets its honest native-target note')
  assert.equal(group.nativeTarget.enabledInHost, false)
  assert.match(group.nativeTarget.note, /未开启/)
  assert.equal(group.members.some((member) => member.official === true), false, 'switched-off ui-cua rows are not official coverage')
  assert.equal(group.primaryEntryId, 'ego-browser')
  assert.deepEqual(group.redundantEntryIds, [], 'no sleep suggestion while the native CUA switch is off')
  assert.equal(group.reducibleTokens, 0)
})

test('H2 regression: 4 highly similar plugins plus 1 unrelated plugin still form a peer-similarity cluster', () => {
  const similarIds = ['feishu-table-a', 'feishu-table-b', 'feishu-table-c', 'feishu-table-d']
  const unrelated = {
    entryId: 'unrelated-calc',
    name: 'dsh-unrelated-calc',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '离线科学计算器，求导与矩阵运算',
    rawDescription: 'offline scientific calculator symbolic derivative matrix algebra',
    keywords: ['calculator', 'math'],
    tools: [
      {
        name: 'calc_eval_formula',
        description: 'evaluate arithmetic expression and integral',
      },
    ],
  }
  const plugins = [...similarIds.map(makeFeishuTablePlugin), unrelated]
  const result = analyzeOverlaps({ plugins })
  const similarityGroups = result.groups.filter((group) => group.domainId === 'peer-similarity')
  assert.ok(similarityGroups.length > 0, '4 similar + 1 unrelated must still detect peer similarity')
  const covered = new Set()
  for (const group of similarityGroups) {
    for (const member of group.members) covered.add(member.entryId)
  }
  for (const entryId of similarIds) {
    assert.ok(covered.has(entryId), entryId + ' must remain covered by a peer-similarity group')
  }
  assert.equal(
    similarityGroups.some((group) => group.members.some((member) => member.entryId === unrelated.entryId)),
    false,
    'the unrelated plugin must not join the cluster',
  )
  assert.deepEqual(overlapsOf(result, unrelated.entryId), [])
})

test('H2 regression: 5 highly similar plugins still form peer-similarity groups', () => {
  const similarIds = ['feishu-table-a', 'feishu-table-b', 'feishu-table-c', 'feishu-table-d', 'feishu-table-e']
  const result = analyzeOverlaps({ plugins: similarIds.map(makeFeishuTablePlugin) })
  const similarityGroups = result.groups.filter((group) => group.domainId === 'peer-similarity')
  assert.ok(similarityGroups.length > 0, '5 similar plugins must still detect peer similarity')
  const covered = new Set()
  for (const group of similarityGroups) {
    for (const member of group.members) covered.add(member.entryId)
  }
  for (const entryId of similarIds) {
    assert.ok(covered.has(entryId), entryId + ' must be covered by a peer-similarity group')
  }
})

test('H2 anti-false-positive: unrelated plugins sharing only common generic vocabulary do not overlap', () => {
  const shared = 'modern seamless productivity intuitive versatile reliable'
  const uniqueWords = ['meteorology', 'candlestick', 'algebra', 'traceroute', 'tarball']
  const names = ['weather-suite', 'equity-suite', 'math-suite', 'network-suite', 'archive-suite']
  const plugins = names.map((entryId, index) => ({
    entryId,
    name: 'dsh-' + entryId,
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: shared + ' ' + uniqueWords[index],
    rawDescription: shared + ' ' + uniqueWords[index],
    keywords: [uniqueWords[index]],
    tools: [
      {
        name: entryId.replace(/-/g, '_') + '_tool',
        description: shared + ' ' + uniqueWords[index],
        parameters: {
          type: 'object',
          properties: {
            ['arg_' + index]: { type: 'string', description: uniqueWords[index] },
          },
        },
      },
    ],
  }))
  const result = analyzeOverlaps({ plugins })
  assert.deepEqual(result.groups, [])
  for (const plugin of plugins) {
    assert.deepEqual(overlapsOf(result, plugin.entryId), [], plugin.entryId)
  }
})

test('M1 regression: cross-group summary excludes any plugin kept as primary in another group', () => {
  const p1Web = {
    entryId: 'p1-web',
    name: 'dsh-p1-web',
    enabled: true,
    used30d: 7,
    canToggle: true,
    alwaysLoadedTokens: 100,
    description: '实时联网搜索与网页抓取',
    rawDescription: 'web search and web fetch toolkit',
    keywords: ['web-search', 'web-fetch'],
    tools: [
      {
        name: 'web_alpha_search',
        description: 'search the web and fetch webpage content',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            url: { type: 'string' },
          },
        },
      },
    ],
  }
  const p2Both = {
    entryId: 'p2-both',
    name: 'dsh-p2-both',
    enabled: true,
    used30d: 0,
    canToggle: true,
    alwaysLoadedTokens: 100,
    description: '长期记忆知识库检索与实时联网搜索网页抓取',
    rawDescription: 'long-term memory knowledge base retrieval and web search webpage fetch',
    keywords: ['memory', 'web-search'],
    tools: [
      {
        name: 'both_web_search',
        description: '联网搜索并抓取网页内容',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            url: { type: 'string' },
          },
        },
      },
      {
        name: 'both_memory_recall',
        description: '从长期记忆知识库中检索记录',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
  }
  const p3Memory = {
    entryId: 'p3-memory',
    name: 'dsh-p3-memory',
    enabled: true,
    used30d: 0,
    canToggle: true,
    alwaysLoadedTokens: 300,
    description: '长期记忆与知识库检索',
    rawDescription: 'long-term memory store and knowledge base vector search',
    keywords: ['memory', 'knowledge-base'],
    tools: [
      {
        name: 'memory_beta_recall',
        description: '从长期记忆知识库中检索',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
  }
  const result = analyzeOverlaps({
    plugins: [p1Web, p2Both, p3Memory],
    globalTools: [
      { name: 'web_alpha_search', estimatedTokens: 100, deferred: false },
      { name: 'both_web_search', estimatedTokens: 200, deferred: false },
      { name: 'both_memory_recall', estimatedTokens: 300, deferred: false },
      { name: 'memory_beta_recall', estimatedTokens: 400, deferred: false },
    ],
  })
  const webGroup = result.groups.find((group) => group.domainId === 'web-search-fetch')
  const memoryGroup = result.groups.find((group) => group.domainId === 'memory-knowledge')
  assert.ok(webGroup, 'web-search-fetch group must exist')
  assert.ok(memoryGroup, 'memory-knowledge group must exist')
  assert.equal(memoryGroup.primaryEntryId, 'p2-both')
  assert.ok(webGroup.redundantEntryIds.includes('p2-both'))
  assert.ok(memoryGroup.redundantEntryIds.includes('p3-memory'))
  assert.equal(webGroup.reducibleTokens, 500)
  assert.equal(memoryGroup.reducibleTokens, 400)
  assert.equal(
    result.summary.overlapReducibleTokens,
    400,
    'summary must not count p2-both, which is a primary in the memory-knowledge group',
  )
  assert.equal(result.summary.overlapReducibleSkillTokens, 0)
})

test('M3 regression: cuaEnabled=false excludes an official ui-cua row with tools/description from effective official primacy', () => {
  const uiCua = {
    entryId: 'ui-cua',
    name: '@deepseek-ai/dsh-cua',
    official: true,
    protected: true,
    enabled: true,
    used30d: 0,
    canToggle: false,
    description: '桌面 GUI 操控：控制鼠标键盘与点击屏幕',
    rawDescription: 'computer use desktop gui automation click screen screenshot',
    keywords: ['computer-use', 'desktop-automation'],
    tools: [{ name: 'cua_click', description: 'control mouse and keyboard click screen' }],
  }
  const community = {
    entryId: 'community-cua',
    name: 'dsh-community-cua',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '桌面 GUI 操控插件：控制鼠标键盘、自动点击屏幕并截图',
    rawDescription: 'desktop automation helper to control mouse and keyboard, click screen and take screenshot',
    keywords: ['computer-use', 'desktop-automation'],
    tools: [{ name: 'desktop_tap', description: '控制鼠标键盘并自动点击屏幕' }],
  }
  const result = analyzeOverlaps({
    plugins: [uiCua, community],
    runtimeVersion: '0.3.0-rc.3',
    cuaEnabled: false,
  })
  const group = result.groups.find((row) => row.domainId === 'computer-use')
  assert.ok(group)
  assert.equal(group.nativeTarget.enabledInHost, false)
  assert.match(group.nativeTarget.note, /未开启/)
  assert.equal(group.primaryEntryId, 'community-cua')
  assert.equal(
    group.members.some((member) => member.entryId === 'ui-cua' || member.official === true),
    false,
    'switched-off ui-cua must not act as an effective official member/primary',
  )
  assert.deepEqual(group.redundantEntryIds, [])
  assert.equal(group.reducibleTokens, 0)
  const communityOverlap = overlapsOf(result, 'community-cua').find((row) => row.domainId === 'computer-use')
  assert.ok(communityOverlap)
  assert.equal(communityOverlap.nativeTarget.enabledInHost, false)
  assert.notEqual(communityOverlap.verdict, 'official-preferred')
})

test('M4 regression: a pendingSleep official row is not chosen as active primary over a live community plugin', () => {
  const pendingOfficial = {
    entryId: 'official-memory-pending',
    name: '@deepseek-ai/dsh-memory',
    official: true,
    protected: true,
    enabled: true,
    configuredEnabled: false,
    pendingRestart: true,
    used30d: 20,
    canToggle: false,
    alwaysLoadedTokens: 100,
    description: '长期记忆与知识库检索',
    rawDescription: 'long-term memory store and knowledge base vector search',
    keywords: ['memory', 'knowledge-base'],
    tools: [{ name: 'official_memory_recall', description: '从长期记忆知识库中检索' }],
  }
  const community = {
    entryId: 'community-memory',
    name: 'dsh-community-memory',
    enabled: true,
    configuredEnabled: true,
    pendingRestart: false,
    used30d: 1,
    canToggle: true,
    alwaysLoadedTokens: 200,
    description: '长期记忆与知识库检索',
    rawDescription: 'long-term memory store and knowledge base vector search',
    keywords: ['memory', 'knowledge-base'],
    tools: [{ name: 'community_memory_recall', description: '从长期记忆知识库中检索' }],
  }
  const result = analyzeOverlaps({ plugins: [pendingOfficial, community] })
  const group = result.groups.find((row) => row.domainId === 'memory-knowledge')
  assert.ok(group)
  assert.equal(group.primaryEntryId, 'community-memory')
  assert.deepEqual(group.redundantEntryIds, [])
  const members = new Map(group.members.map((member) => [member.entryId, member]))
  assert.equal(members.get('official-memory-pending').pendingSleep, true)
  assert.equal(members.get('community-memory').verdict, 'primary')
  const communityOverlap = overlapsOf(result, 'community-memory').find((row) => row.domainId === 'memory-knowledge')
  assert.ok(communityOverlap)
  assert.notEqual(communityOverlap.verdict, 'official-preferred')
})

function makeDocParserPlugin() {
  return {
    entryId: 'doc-parser',
    name: 'dsh-doc-parser',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'PDF 与 Word 文档解析提取工具',
    rawDescription: 'parse pdf and docx document extraction parser',
    keywords: ['pdf-parse', 'document-parser'],
    tools: [
      {
        name: 'parse_pdf',
        description: 'parse pdf document and extract text 解析 PDF 文档',
        parameters: {
          type: 'object',
          properties: { file: { type: 'string', description: 'document file' } },
        },
      },
    ],
  }
}

test('DSH 0.4 document-parse providers: document / office packages become the official primary, documentpreview stays a UI panel', () => {
  const officialNames = [
    '@deepseek-ai/dsh-tool-document',
    '@deepseek-ai/dsh-office-kit',
    '@deepseek-ai/dsh-skill-office',
  ]
  for (const name of officialNames) {
    const entryId = name.split('/').pop()
    const result = analyzeOverlaps({
      plugins: [
        makeDocParserPlugin(),
        { entryId, name, official: true, enabled: true, used30d: 3, tools: [] },
      ],
    })
    const group = result.groups.find((row) => row.domainId === 'document-parse')
    assert.ok(group, name + ' must form a document-parse group')
    assert.equal(group.primaryEntryId, entryId, name + ' must be the official primary')
    assert.equal(group.members.some((member) => member.entryId === entryId), true)
    assert.equal(group.members.some((member) => member.entryId === 'doc-parser'), true)
  }

  const preview = {
    entryId: 'dsh-sidebar-documentpreview',
    name: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
    official: true,
    enabled: true,
    used30d: 0,
    tools: [],
  }
  const previewOnly = analyzeOverlaps({ plugins: [preview] })
  assert.equal(previewOnly.groups.some((row) => row.domainId === 'document-parse'), false)

  const mixed = analyzeOverlaps({ plugins: [makeDocParserPlugin(), preview] })
  const mixedGroup = mixed.groups.find((row) => row.domainId === 'document-parse')
  assert.ok(mixedGroup)
  assert.equal(mixedGroup.primaryEntryId, 'native:document-parse')
  assert.equal(mixedGroup.members.some((member) => member.entryId === 'dsh-sidebar-documentpreview'), false)
})

function makeCronPlugin() {
  return {
    entryId: 'cron-helper',
    name: 'dsh-cron-helper',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '定时任务与周期任务调度，支持 cron 表达式与会话提醒',
    rawDescription: 'scheduled task cron job scheduler with cron expression and session reminder',
    keywords: ['cron', 'scheduled-task', 'reminder'],
    tools: [
      {
        name: 'schedule_create',
        description: 'create a scheduled task with cron expression 创建定时任务',
        parameters: {
          type: 'object',
          properties: {
            cron: { type: 'string', description: 'cron expression' },
            schedule_id: { type: 'string', description: 'schedule id' },
            remind_at: { type: 'string', description: 'remind at' },
          },
        },
      },
    ],
  }
}

test('scheduled-tasks domain: third-party cron/reminder plugins overlap DSH schedule and report enabledInHost honestly', () => {
  const officialTool = {
    entryId: 'tool-schedule',
    name: '@deepseek-ai/dsh-tool-schedule',
    official: true,
    enabled: true,
    used30d: 4,
    tools: [{ name: 'schedule_create', description: 'create scheduled task' }],
  }
  const offline = { ...officialTool, enabled: false, tools: [] }
  const offResult = analyzeOverlaps({ plugins: [makeCronPlugin(), offline] })
  const offGroup = offResult.groups.find((row) => row.domainId === 'scheduled-tasks')
  assert.ok(offGroup)
  assert.equal(offGroup.nativeTarget.provider, 'dsh')
  assert.equal(offGroup.nativeTarget.enabledInHost, false)
  assert.match(offGroup.nativeTarget.note, /未开启/)
  assert.match(offGroup.nativeTarget.note, /DSH 0[.]4\+ 已内置定时任务/)

  const onResult = analyzeOverlaps({ plugins: [makeCronPlugin(), officialTool] })
  const onGroup = onResult.groups.find((row) => row.domainId === 'scheduled-tasks')
  assert.ok(onGroup)
  assert.equal(onGroup.nativeTarget.enabledInHost, true)
  assert.equal(onGroup.nativeTarget.note, null)
  assert.equal(onGroup.primaryEntryId, 'tool-schedule')
  const onOverlap = overlapsOf(onResult, 'cron-helper').find((row) => row.domainId === 'scheduled-tasks')
  assert.ok(onOverlap)
  assert.equal(onOverlap.nativeTarget.enabledInHost, true)
  assert.equal(onOverlap.nativeTarget.note, null)

  // Unattributed schedule tools also prove the host built-in is active.
  const toolResult = analyzeOverlaps({
    plugins: [makeCronPlugin()],
    unattributedTools: [{ name: 'schedule_list', description: 'list scheduled tasks' }],
  })
  const toolGroup = toolResult.groups.find((row) => row.domainId === 'scheduled-tasks')
  assert.ok(toolGroup)
  assert.equal(toolGroup.nativeTarget.enabledInHost, true)
  assert.equal(toolGroup.nativeTarget.note, null)
})

test('scheduled-tasks anti-false-kill: timers, debounce helpers, UI themes and CI plugins never report the domain', () => {
  const cases = [
    {
      entryId: 'cordis-timer',
      name: 'cordis-plugin-timer',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: 'Lightweight timer utility built on cordis timer',
      rawDescription: 'setTimeout setInterval timer helper for cordis-plugin-timer',
      keywords: ['timer'],
      tools: [{ name: 'timer_set', description: 'setTimeout and setInterval timer helper' }],
    },
    {
      entryId: 'debounce-helper',
      name: 'dsh-debounce-helper',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: '防抖与节流工具，debounce throttle utility',
      rawDescription: 'debounce and throttle helper 防抖 节流',
      keywords: ['debounce', 'throttle'],
      tools: [{ name: 'debounce_call', description: 'debounce and throttle function calls 防抖节流' }],
    },
    {
      entryId: 'ui-theme',
      name: 'dsh-better-sidebar',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: '侧边栏与主题界面美化',
      rawDescription: 'custom sidebar widget and theme styling 样式 主题 界面美化',
      keywords: ['theme', 'sidebar'],
      tools: [{ name: 'theme_apply', description: 'apply widget theme 侧边栏主题样式' }],
    },
    {
      entryId: 'ci-helper',
      name: 'dsh-ci-helper',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: 'GitHub Actions 与 CI pipeline 辅助（含 cron job 触发检查）',
      rawDescription: 'github actions ci pipeline build pipeline helper for cron job and scheduled task workflows',
      keywords: ['ci'],
      tools: [{ name: 'ci_status', description: 'inspect github actions build pipeline cron expression triggers' }],
    },
    {
      entryId: 'cordis-timer-adv',
      name: 'cordis-plugin-timer-adv',
      enabled: true,
      used30d: 0,
      canToggle: true,
      description: 'setTimeout / setInterval task scheduler utility for cordis-plugin-timer',
      rawDescription: 'cordis-plugin-timer setTimeout debounce task scheduler helper',
      keywords: ['timer'],
      tools: [{ name: 'timer_delay', description: 'setTimeout task scheduler wrapper' }],
    },
  ]
  for (const plugin of cases) {
    const result = analyzeOverlaps({ plugins: [plugin] })
    assert.equal(
      result.groups.some((row) => row.domainId === 'scheduled-tasks'),
      false,
      plugin.entryId + ' must not hit scheduled-tasks',
    )
  }
})

test('DSH 0.4 optional vision and git official packages only act as primary when enabled', () => {
  const speechPlugin = {
    entryId: 'speech-helper',
    name: 'dsh-speech-helper',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: '本地语音转文字与语音合成工具',
    rawDescription: 'speech to text transcription and text to speech synthesis with ocr image recognition',
    keywords: ['speech-to-text', 'tts', 'ocr'],
    tools: [
      {
        name: 'transcribe_audio',
        description: 'speech to text transcribe audio and read aloud',
        parameters: { type: 'object', properties: { audio: { type: 'string' } } },
      },
    ],
  }
  const makeSpeechOfficial = (enabled) => ({
    entryId: 'speech-to-text-deepseek',
    name: '@deepseek-ai/dsh-speech-to-text-deepseek',
    official: true,
    enabled,
    used30d: 2,
    tools: [],
  })
  const speechOff = analyzeOverlaps({ plugins: [speechPlugin, makeSpeechOfficial(false)] })
  const speechOffGroup = speechOff.groups.find((row) => row.domainId === 'vision-doc-ocr')
  assert.ok(speechOffGroup)
  assert.equal(speechOffGroup.primaryEntryId, 'native:vision-doc-ocr')
  assert.equal(speechOffGroup.members.some((member) => member.entryId === 'speech-to-text-deepseek'), false)

  const speechOn = analyzeOverlaps({ plugins: [speechPlugin, makeSpeechOfficial(true)] })
  const speechOnGroup = speechOn.groups.find((row) => row.domainId === 'vision-doc-ocr')
  assert.ok(speechOnGroup)
  assert.equal(speechOnGroup.primaryEntryId, 'speech-to-text-deepseek')
  assert.equal(speechOnGroup.members.some((member) => member.entryId === 'speech-to-text-deepseek'), true)

  const speechWithSenseVoice = analyzeOverlaps({
    plugins: [
      speechPlugin,
      {
        entryId: 'sensevoice',
        name: '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice',
        official: true,
        enabled: true,
        used30d: 1,
        tools: [],
      },
    ],
  })
  assert.equal(
    speechWithSenseVoice.groups.find((row) => row.domainId === 'vision-doc-ocr').primaryEntryId,
    'sensevoice',
  )

  const gitCommunity = {
    entryId: 'git-helper',
    name: 'dsh-git-helper',
    enabled: true,
    used30d: 0,
    canToggle: true,
    description: 'Git 操作与代码托管辅助',
    rawDescription: 'git version control and pull request helper for github gitlab',
    keywords: ['git', 'github'],
    tools: [
      {
        name: 'git_commit',
        description: 'git commit message and pull request helper',
        parameters: { type: 'object', properties: { message: { type: 'string' } } },
      },
    ],
  }
  const makeForge = (enabled) => ({
    entryId: 'forge-github',
    name: '@deepseek-ai/dsh-forge-github',
    official: true,
    enabled,
    used30d: 1,
    tools: [],
  })
  const gitOff = analyzeOverlaps({ plugins: [gitCommunity, makeForge(false)] })
  assert.equal(gitOff.groups.some((row) => row.domainId === 'git-vcs'), false)

  const gitOn = analyzeOverlaps({ plugins: [gitCommunity, makeForge(true)] })
  const gitGroup = gitOn.groups.find((row) => row.domainId === 'git-vcs')
  assert.ok(gitGroup)
  assert.equal(gitGroup.kind, 'peer-overlap')
  assert.equal(gitGroup.primaryEntryId, 'forge-github')

  const worktreeOn = analyzeOverlaps({
    plugins: [
      gitCommunity,
      {
        entryId: 'tool-worktree',
        name: '@deepseek-ai/dsh-experimental-tool-worktree',
        official: true,
        enabled: true,
        used30d: 1,
        tools: [],
      },
    ],
  })
  const worktreeGroup = worktreeOn.groups.find((row) => row.domainId === 'git-vcs')
  assert.ok(worktreeGroup)
  assert.equal(worktreeGroup.kind, 'peer-overlap')
  assert.equal(worktreeGroup.primaryEntryId, 'tool-worktree')

  // P1-3 regression guard: enabling multiple official optional Git packages
  // with zero community Git plugins must never report official-vs-official peer overlap.
  const officialOnlyGit = analyzeOverlaps({
    plugins: [
      makeForge(true),
      {
        entryId: 'forge-gitlab',
        name: '@deepseek-ai/dsh-forge-gitlab',
        official: true,
        enabled: true,
        used30d: 0,
        canToggle: true,
        tools: [],
      },
      {
        entryId: 'tool-worktree',
        name: '@deepseek-ai/dsh-experimental-tool-worktree',
        official: true,
        enabled: true,
        used30d: 0,
        canToggle: true,
        tools: [],
      },
    ],
  })
  assert.equal(
    officialOnlyGit.groups.some((row) => row.domainId === 'git-vcs'),
    false,
    'multiple official Git packages alone must never report peer-overlap',
  )
})
