import test from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  SCAN_INTENSITY_ORDER,
  SCAN_INTENSITY_TIERS,
  attributeTools,
  clearPackageScanCache,
  extractStaticToolsForPlugins,
  normalizeScanIntensity,
  scanIntensityRank,
} from '../lib/attribution.js'

async function writeFixture(root, relativePath, content) {
  const target = join(root, ...relativePath.split('/'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

test('extractStaticToolsForPlugins: extracts tools.register / defineTool / registerTool literal fields only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-static-tools-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-register/index.js',
      [
        "tools.register({ name: 'register_tool', description: '来自 tools.register', parameters: { type: 'object', properties: { q: { type: 'string' } } } })",
        // Duplicate registration for the same plugin must be de-duplicated.
        "tools.register({ name: 'register_tool', description: 'duplicate' })",
        '',
      ].join('\n'),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-define/index.js',
      "defineTool({ name: 'define_tool', description: '来自 defineTool', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, deferLoading: true })\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-register-tool/index.js',
      "registerTool({ name: `register_tool_name`, description: '来自 registerTool' })\n",
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-masked/index.js',
      [
        "// tools.register({ name: 'commented_tool' })",
        "const text = \"defineTool({ name: 'string_tool' })\"",
        "tools.register({ name: dynamicToolName, description: 'dynamic name' })",
        "registerTool(someFactory())",
        '',
      ].join('\n'),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-sleep/index.js',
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
    await writeFixture(
      profilePath,
      'node_modules/pkg-bundle/index.js',
      "defineTool({ name: 'bundle_tool' })\n",
    )
    const plugins = [
      { entryId: 'reg', name: 'pkg-register', enabled: true },
      { entryId: 'define', name: 'pkg-define', enabled: true },
      { entryId: 'reg-tool', name: 'pkg-register-tool', enabled: true },
      { entryId: 'masked', name: 'pkg-masked', enabled: true },
      { entryId: 'sleeping', name: 'pkg-sleep', enabled: false },
      { entryId: 'sleeping-status', name: 'pkg-sleep', enabled: true, status: 'sleeping' },
      { entryId: 'protected', name: 'pkg-protected', enabled: true, protected: true },
      { entryId: 'user-protected', name: 'pkg-user-protected', enabled: true, userProtected: true },
      { entryId: 'bundle', name: 'pkg-bundle', enabled: true, installationBundle: true },
      { entryId: 'missing', name: 'pkg-not-installed', enabled: true },
    ]
    const tools = await extractStaticToolsForPlugins({ plugins, profilePath })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ['define_tool', 'register_tool', 'register_tool_name'].sort(),
    )
    for (const tool of tools) {
      assert.equal(tool.staticEstimated, true)
      assert.equal(typeof tool.description, 'string')
      assert.equal(typeof tool.deferLoading, 'boolean')
      assert.equal(typeof tool.estimatedParametersChars, 'number')
      assert.ok(tool.estimatedParametersChars >= 0)
      assert.equal(typeof tool.owner, 'string')
    }
    const register = byName.get('register_tool')
    assert.equal(register.owner, 'reg')
    assert.equal(register.description, '来自 tools.register')
    assert.ok(register.estimatedParametersChars > 0)
    const define = byName.get('define_tool')
    assert.equal(define.owner, 'define')
    assert.equal(define.deferLoading, true)
    assert.ok(define.estimatedParametersChars > 0)
    const registerTool = byName.get('register_tool_name')
    assert.equal(registerTool.owner, 'reg-tool')
    assert.equal(registerTool.deferLoading, false)
    assert.equal(registerTool.estimatedParametersChars, 0)
    for (const absent of [
      'commented_tool',
      'string_tool',
      'dynamic',
      'sleeping_tool',
      'protected_tool',
      'user_protected_tool',
      'bundle_tool',
    ]) {
      assert.equal(byName.has(absent), false, absent)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('extractStaticToolsForPlugins: bounded to 60 tools per plugin and skips package symlink entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-static-tools-bounds-'))
  const profilePath = join(root, 'profile')
  try {
    const manyLines = []
    for (let index = 0; index < 70; index += 1) {
      manyLines.push("registerTool({ name: 'many_tool_" + String(index).padStart(2, '0') + "' })")
    }
    await writeFixture(profilePath, 'node_modules/pkg-many/index.js', manyLines.join('\n') + '\n')

    const pkgLinkDir = join(profilePath, 'node_modules', 'pkg-link')
    await writeFixture(pkgLinkDir, 'index.js', "defineTool({ name: 'owned_tool' })\n")
    await writeFixture(pkgLinkDir, 'linked/index.js', "defineTool({ name: 'symlink_escape_tool' })\n")
    // Deterministic symlink-directory simulation: the real directory contents
    // exist, but readdir reports the entry as a symbolic link. The scan must
    // never follow it (tests stay portable even where symlinks need privileges).
    const symlinkAwareIo = {
      readdir: async (target, options) => {
        const entries = await readdir(target, options)
        if (String(target) === pkgLinkDir) {
          return entries.map((entry) =>
            entry.name === 'linked'
              ? {
                  name: entry.name,
                  isSymbolicLink: () => true,
                  isDirectory: () => false,
                  isFile: () => false,
                }
              : entry,
          )
        }
        return entries
      },
    }

    const tools = await extractStaticToolsForPlugins({
      plugins: [
        { entryId: 'many', name: 'pkg-many', enabled: true },
        { entryId: 'link', name: 'pkg-link', enabled: true },
      ],
      profilePath,
      io: symlinkAwareIo,
    })
    const manyTools = tools.filter((tool) => tool.owner === 'many')
    assert.equal(manyTools.length, 60)
    assert.equal(new Set(manyTools.map((tool) => tool.name)).size, 60)
    assert.deepEqual(
      tools.filter((tool) => tool.owner === 'link').map((tool) => tool.name),
      ['owned_tool'],
    )
    assert.equal(tools.some((tool) => tool.name === 'symlink_escape_tool'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('extractStaticToolsForPlugins: empty/invalid inputs degrade to an empty array and never throw', async () => {
  assert.deepEqual(await extractStaticToolsForPlugins(), [])
  assert.deepEqual(await extractStaticToolsForPlugins({ profilePath: '' }), [])
  assert.deepEqual(
    await extractStaticToolsForPlugins({
      plugins: [null, { entryId: 'x', name: '../escape', enabled: true }],
      profilePath: join(tmpdir(), 'slim-static-tools-missing'),
    }),
    [],
  )
})

test('SCAN_INTENSITY_TIERS: six exact contract tiers, labels and normalizeScanIntensity defaults', () => {
  assert.deepEqual(Object.keys(SCAN_INTENSITY_TIERS), ['light', 'standard', 'plus', 'deep', 'ultra', 'max'])
  const expected = {
    light: [100, 100000, 200, 2097152, 1048576, 5000, 1500],
    standard: [300, 300000, 500, 6291456, 1572864, 10000, 3000],
    plus: [500, 400000, 1000, 10485760, 1835008, 15000, 4000],
    deep: [800, 600000, 2000, 16777216, 2097152, 20000, 5000],
    ultra: [1200, 900000, 3000, 25165824, 3145728, 30000, 6500],
    max: [2000, 1200000, 5000, 33554432, 4194304, 50000, 8000],
  }
  const labels = {
    light: '轻量',
    standard: '标准',
    plus: '进阶',
    deep: '深度',
    ultra: '深入',
    max: '极限',
  }
  assert.deepEqual(Object.keys(expected), Object.keys(SCAN_INTENSITY_TIERS))
  assert.deepEqual(Object.keys(labels), Object.keys(SCAN_INTENSITY_TIERS))
  for (const [tierId, values] of Object.entries(expected)) {
    const tier = SCAN_INTENSITY_TIERS[tierId]
    assert.equal(tier.id, tierId, tierId)
    assert.equal(tier.label, labels[tierId], tierId)
    assert.deepEqual(
      [
        tier.maxSessions,
        tier.maxTotalEvents,
        tier.maxFiles,
        tier.maxBytes,
        tier.maxSingleFileBytes,
        tier.maxWalkEntries,
        tier.timeBudgetMs,
      ],
      values,
      tierId,
    )
  }
  assert.equal(normalizeScanIntensity(undefined), 'standard')
  assert.equal(normalizeScanIntensity(''), 'standard')
  assert.equal(normalizeScanIntensity('  DEEP  '), 'deep')
  assert.equal(normalizeScanIntensity('MAX'), 'max')
  assert.equal(normalizeScanIntensity('PLUS'), 'plus')
  assert.equal(normalizeScanIntensity(' Ultra '), 'ultra')
  assert.equal(normalizeScanIntensity('bogus'), 'standard')
})

test('SCAN_INTENSITY_ORDER and scanIntensityRank: frozen ascending ladder with unknown fallback', () => {
  assert.deepEqual(SCAN_INTENSITY_ORDER, ['light', 'standard', 'plus', 'deep', 'ultra', 'max'])
  assert.deepEqual(SCAN_INTENSITY_ORDER, Object.keys(SCAN_INTENSITY_TIERS))
  assert.equal(Object.isFrozen(SCAN_INTENSITY_ORDER), true)
  assert.equal(Object.isFrozen(SCAN_INTENSITY_TIERS), true)
  for (const [index, tierId] of SCAN_INTENSITY_ORDER.entries()) {
    assert.equal(scanIntensityRank(tierId), index, tierId)
  }
  assert.equal(SCAN_INTENSITY_ORDER.length, 6)
  assert.equal(scanIntensityRank('light'), 0)
  assert.equal(scanIntensityRank('plus'), 2)
  assert.equal(scanIntensityRank('ultra'), 4)
  assert.equal(scanIntensityRank('max'), 5)
  // Case/whitespace normalization is reused, and missing/unknown ids fall back to 0.
  assert.equal(scanIntensityRank('MAX'), 5)
  assert.equal(scanIntensityRank(' Ultra '), 4)
  assert.equal(scanIntensityRank('bogus'), 0)
  assert.equal(scanIntensityRank(undefined), 0)
  assert.equal(scanIntensityRank(null), 0)
  assert.equal(scanIntensityRank(''), 0)
})

test('attribution exclusions: dsh.client, front-end/static dirs and bundled files are skipped without truncation', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-static-exclusions-'))
  const profilePath = join(root, 'profile')
  const packageDir = 'node_modules/pkg-frontend'
  try {
    await writeFixture(
      profilePath,
      packageDir + '/package.json',
      JSON.stringify({
        name: 'pkg-frontend',
        version: '1.0.0',
        main: 'lib/main.js',
        exports: {
          '.': {
            import: './lib/esm.mjs',
            require: './lib/cjs.cjs',
          },
        },
        dsh: {
          client: {
            entry: './dist/client-app.js',
            path: ['./widgets/panel.js', { file: './theme/skin.js' }],
          },
        },
      }),
    )
    await writeFixture(profilePath, packageDir + '/lib/main.js', "defineTool({ name: 'main_tool' })\n")
    await writeFixture(profilePath, packageDir + '/lib/esm.mjs', "defineTool({ name: 'esm_tool' })\n")
    await writeFixture(profilePath, packageDir + '/lib/cjs.cjs', "defineTool({ name: 'cjs_tool' })\n")
    await writeFixture(profilePath, packageDir + '/lib/other.js', "defineTool({ name: 'other_tool' })\n")
    const excludedFiles = [
      ['dist/client-app.js', 'client_declared_tool'],
      ['widgets/panel.js', 'panel_declared_tool'],
      ['theme/skin.js', 'skin_declared_tool'],
      ['client/index.js', 'client_dir_tool'],
      ['assets/a.js', 'asset_tool'],
      ['public/p.js', 'public_tool'],
      ['static/s.js', 'static_tool'],
      ['web/w.js', 'web_tool'],
      ['ui/u.js', 'ui_tool'],
      ['docs/d.js', 'docs_tool'],
      ['examples/e.js', 'example_tool'],
      ['demo/de.js', 'demo_tool'],
      ['.git/g.js', 'git_tool'],
      ['skills/demo/scripts/helper.js', 'skill_script_tool'],
      ['lib/index.min.js', 'min_tool'],
      ['lib/index.bundle.js', 'bundle_tool'],
      ['lib/client.js', 'client_file_tool'],
      ['lib/client-extra.js', 'client_dash_tool'],
      ['lib/client.part.js', 'client_dot_tool'],
      ['lib/foo-worker.js', 'dash_worker_tool'],
      ['lib/foo.worker.mjs', 'dot_worker_tool'],
    ]
    for (const [relative, toolName] of excludedFiles) {
      await writeFixture(
        profilePath,
        packageDir + '/' + relative,
        "defineTool({ name: '" + toolName + "', description: 'excluded' })\n",
      )
    }
    const toolNames = [
      'main_tool',
      'esm_tool',
      'cjs_tool',
      'other_tool',
      ...excludedFiles.map(([, name]) => name),
    ]
    const tools = toolNames.map((name) => ({ name, description: name }))
    const plugins = [{ entryId: 'front', name: 'pkg-frontend', enabled: true }]
    const result = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'light' })
    assert.deepEqual(
      result.byPlugin.get('front').map((tool) => tool.name).sort(),
      ['cjs_tool', 'esm_tool', 'main_tool', 'other_tool'],
    )
    for (const [, excludedTool] of excludedFiles) {
      assert.equal(result.byTool.has(excludedTool), false, excludedTool)
    }
    assert.equal(result.stats.truncatedPlugins, 0)
    assert.equal(result.stats.incompletePlugins, 0)
    assert.equal(result.stats.filesRead, 4)

    // The static fallback scanner shares the same manifest hints and exclusions.
    const staticTools = await extractStaticToolsForPlugins({ plugins, profilePath })
    const staticNames = staticTools.map((tool) => tool.name).sort()
    assert.deepEqual(staticNames, ['cjs_tool', 'esm_tool', 'main_tool', 'other_tool'])
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution P1-1: manifest priority entries never follow package symlinks (lstat + realpath fence)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-priority-symlink-'))
  const profilePath = join(root, 'profile')
  const packageDir = join(profilePath, 'node_modules', 'pkg-priority-link')
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-priority-link/package.json',
      JSON.stringify({
        name: 'pkg-priority-link',
        version: '1.0.0',
        main: 'linked.js',
        exports: { '.': './nested-real.js' },
      }),
    )
    await writeFixture(profilePath, 'node_modules/pkg-priority-link/linked.js', "defineTool({ name: 'symlink_priority_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-priority-link/nested-real.js', "defineTool({ name: 'real_priority_tool' })\n")
    await writeFixture(root, 'outside/secret.js', "defineTool({ name: 'outside_secret_tool' })\n")
    const linkedPath = join(packageDir, 'linked.js')
    const io = {
      lstat: async (target) => {
        if (String(target) === linkedPath) {
          return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false }
        }
        return lstat(target)
      },
      readdir: async (target, options) => {
        const entries = await readdir(target, options)
        if (String(target) === packageDir) {
          return entries.map((entry) =>
            entry.name === 'linked.js'
              ? { name: 'linked.js', isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }
              : entry,
          )
        }
        return entries
      },
    }
    const tools = [
      { name: 'symlink_priority_tool', description: 'x' },
      { name: 'real_priority_tool', description: 'x' },
      { name: 'outside_secret_tool', description: 'x' },
    ]
    const result = await attributeTools({
      tools,
      plugins: [{ entryId: 'p', name: 'pkg-priority-link', enabled: true }],
      profilePath,
      io,
    })
    assert.deepEqual(result.byPlugin.get('p').map((tool) => tool.name), ['real_priority_tool'])
    assert.equal(result.byTool.has('symlink_priority_tool'), false)
    assert.equal(result.byTool.has('outside_secret_tool'), false)
    assert.equal(result.stats.truncatedPlugins, 0)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution P1-3: manifest server entries and nested lib/web modules survive front-end heuristics', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-server-heuristics-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-server/package.json',
      JSON.stringify({
        name: 'pkg-server',
        version: '1.0.0',
        main: 'lib/client-bridge.js',
        exports: { '.': { node: './lib/web/server.js' } },
        dsh: { client: { entry: './dist/client-app.js' } },
      }),
    )
    await writeFixture(profilePath, 'node_modules/pkg-server/lib/client-bridge.js', "defineTool({ name: 'bridge_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-server/lib/web/server.js', "defineTool({ name: 'web_server_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-server/lib/index.js', "defineTool({ name: 'index_tool' })\n")
    await writeFixture(profilePath, 'node_modules/pkg-server/dist/client-app.js', "defineTool({ name: 'client_app_tool' })\n")
    const toolNames = ['bridge_tool', 'web_server_tool', 'index_tool', 'client_app_tool']
    const result = await attributeTools({
      tools: toolNames.map((name) => ({ name, description: name })),
      plugins: [{ entryId: 'srv', name: 'pkg-server', enabled: true }],
      profilePath,
    })
    assert.deepEqual(
      result.byPlugin.get('srv').map((tool) => tool.name).sort(),
      ['bridge_tool', 'index_tool', 'web_server_tool'],
    )
    // dsh.client declared front-end assets are still excluded.
    assert.equal(result.byTool.has('client_app_tool'), false)
    assert.equal(result.stats.truncatedPlugins, 0)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution P1-5: a complete wider cache is preferred over a truncated narrower scan', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-cache-wider-'))
  const profilePath = join(root, 'profile')
  try {
    // 3 MB single file: scanned by max (4 MB guard), skipped by deep (2 MB guard).
    await writeFixture(
      profilePath,
      'node_modules/pkg-cache/index.js',
      ' '.repeat(3 * 1024 * 1024) + "\ndefineTool({ name: 'cache_tool' })\n",
    )
    const tools = [{ name: 'cache_tool', description: 'x' }]
    const plugins = [{ entryId: 'cache', name: 'pkg-cache', enabled: true }]

    // 1) Main max report: complete standard-mode scan cached under the max tier.
    const maxRun = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'max' })
    assert.deepEqual(maxRun.byPlugin.get('cache').map((tool) => tool.name), ['cache_tool'])

    // 2) Targeted deep scan: 3 MB skipped -> truncated deep-mode scan cached.
    const deepRun = await attributeTools({
      tools,
      plugins,
      profilePath,
      scanIntensity: 'standard',
      deepScanEntryIds: ['cache'],
      deepScanIntensity: 'deep',
    })
    assert.equal(deepRun.byPlugin.get('cache').length, 0)
    assert.equal(deepRun.stats.truncatedPlugins, 1)

    // 3) A deep-tier report must prefer the fresh wider max scan over the
    // truncated deep entry instead of stopping at the first narrower hit.
    const deepReport = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'deep' })
    assert.deepEqual(deepReport.byPlugin.get('cache').map((tool) => tool.name), ['cache_tool'])
    assert.equal(deepReport.stats.truncatedPlugins, 0)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution priority entries: manifest main/exports are scanned first even under a tight file cap', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-priority-entries-'))
  const profilePath = join(root, 'profile')
  const packageDir = 'node_modules/pkg-priority'
  try {
    await writeFixture(
      profilePath,
      packageDir + '/package.json',
      JSON.stringify({
        name: 'pkg-priority',
        version: '1.0.0',
        main: './zz-main.js',
        exports: {
          '.': {
            node: {
              import: './zz-esm.mjs',
              require: './zz-cjs.cjs',
            },
          },
        },
      }),
    )
    await writeFixture(profilePath, packageDir + '/zz-main.js', "defineTool({ name: 'priority_main_tool' })\n")
    await writeFixture(profilePath, packageDir + '/zz-esm.mjs', "defineTool({ name: 'priority_esm_tool' })\n")
    await writeFixture(profilePath, packageDir + '/zz-cjs.cjs', "defineTool({ name: 'priority_cjs_tool' })\n")
    for (let index = 0; index < 210; index += 1) {
      await writeFixture(
        profilePath,
        packageDir + '/a-' + String(index).padStart(3, '0') + '.js',
        'export {}\n',
      )
    }
    const tools = ['priority_main_tool', 'priority_esm_tool', 'priority_cjs_tool'].map((name) => ({
      name,
      description: name,
    }))
    const result = await attributeTools({
      tools,
      plugins: [{ entryId: 'priority', name: 'pkg-priority', enabled: true }],
      profilePath,
      scanIntensity: 'light',
    })
    const attributed = result.byPlugin.get('priority').map((tool) => tool.name).sort()
    assert.deepEqual(attributed, ['priority_cjs_tool', 'priority_esm_tool', 'priority_main_tool'])
    assert.equal(result.stats.truncatedPlugins, 1)
    assert.equal(result.warnings.some((warning) => warning.includes('源文件超过 200 个')), true)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution budgets: oversized single files and remaining-byte skips continue to later small files', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-budget-continue-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-single/a-big.js',
      ' '.repeat(1050000),
    )
    await writeFixture(
      profilePath,
      'node_modules/pkg-single/z-register.js',
      "defineTool({ name: 'after_single_skip_tool', description: 'x' })\n",
    )
    const singleTools = [{ name: 'after_single_skip_tool', description: 'x' }]
    const singleResult = await attributeTools({
      tools: singleTools,
      plugins: [{ entryId: 'single', name: 'pkg-single', enabled: true }],
      profilePath,
      scanIntensity: 'light',
    })
    assert.deepEqual(singleResult.byTool.get('after_single_skip_tool'), ['single'])
    assert.equal(singleResult.stats.truncatedPlugins, 1)
    assert.equal(
      singleResult.warnings.some((warning) => warning.includes('单文件超过 1 MB') && warning.includes('继续扫描')),
      true,
    )

    await writeFixture(profilePath, 'node_modules/pkg-bytes/a-900k.js', ' '.repeat(900 * 1024))
    await writeFixture(profilePath, 'node_modules/pkg-bytes/b-900k.js', ' '.repeat(900 * 1024))
    await writeFixture(profilePath, 'node_modules/pkg-bytes/c-900k.js', ' '.repeat(900 * 1024))
    await writeFixture(
      profilePath,
      'node_modules/pkg-bytes/z-register.js',
      "defineTool({ name: 'after_byte_skip_tool', description: 'x' })\n",
    )
    const byteTools = [{ name: 'after_byte_skip_tool', description: 'x' }]
    const byteResult = await attributeTools({
      tools: byteTools,
      plugins: [{ entryId: 'bytes', name: 'pkg-bytes', enabled: true }],
      profilePath,
      scanIntensity: 'light',
    })
    assert.deepEqual(byteResult.byTool.get('after_byte_skip_tool'), ['bytes'])
    assert.equal(byteResult.stats.truncatedPlugins, 1)
    assert.equal(byteResult.warnings.some((warning) => warning.includes('剩余源码字节预算')), true)
    assert.equal(byteResult.warnings.some((warning) => warning.includes('源码超过 2 MB')), true)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution cache: tier is part of the cross-request key so a high tier never reuses a truncated low-tier scan', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-tier-cache-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(
      profilePath,
      'node_modules/pkg-tier-cache/index.js',
      ' '.repeat(1100000) + "\ndefineTool({ name: 'tier_cache_tool', description: 'x' })\n",
    )
    const plugins = [{ entryId: 'tier-cache', name: 'pkg-tier-cache', enabled: true }]
    const tools = [{ name: 'tier_cache_tool', description: 'x' }]
    const low = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'light' })
    assert.equal(low.byTool.has('tier_cache_tool'), false)
    assert.equal(low.byPluginMeta.get('tier-cache').truncated, true)
    assert.equal(low.warnings.some((warning) => warning.includes('单文件超过 1 MB')), true)

    // Same package unchanged: the high tier must rescan instead of reusing the
    // light-tier truncated cache entry.
    const higher = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'standard' })
    assert.deepEqual(higher.byTool.get('tier_cache_tool'), ['tier-cache'])
    assert.equal(higher.byPluginMeta.get('tier-cache').truncated, false)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution cache: clean ultra scan is reused by plus/deep while a truncated plus scan never satisfies ultra (SCAN_INTENSITY_ORDER)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-ultra-cache-'))
  const profilePath = join(root, 'profile')
  try {
    // 2.5 MB single file: skipped by plus (1.75 MB) and deep (2 MB), scanned by ultra (3 MB).
    await writeFixture(
      profilePath,
      'node_modules/pkg-ultra-cache/index.js',
      ' '.repeat(2.5 * 1024 * 1024) + "\ndefineTool({ name: 'ultra_cache_tool', description: 'x' })\n",
    )
    const plugins = [{ entryId: 'ultra-cache', name: 'pkg-ultra-cache', enabled: true }]
    const tools = [{ name: 'ultra_cache_tool', description: 'x' }]

    const ultraRun = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'ultra' })
    assert.deepEqual(ultraRun.byTool.get('ultra_cache_tool'), ['ultra-cache'])
    assert.equal(ultraRun.byPluginMeta.get('ultra-cache').scanTier, 'ultra')
    assert.equal(ultraRun.byPluginMeta.get('ultra-cache').truncated, false)
    assert.equal(ultraRun.stats.truncatedPlugins, 0)

    // plus (rank 2) prefers the fresh wider ultra scan over its own 1.75 MB budget.
    const plusRun = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'plus' })
    assert.deepEqual(plusRun.byTool.get('ultra_cache_tool'), ['ultra-cache'])
    assert.equal(plusRun.byPluginMeta.get('ultra-cache').scanTier, 'ultra')
    assert.equal(plusRun.stats.truncatedPlugins, 0)

    // deep (rank 3) sits between plus and ultra and must also reuse the ultra scan.
    const deepRun = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'deep' })
    assert.deepEqual(deepRun.byTool.get('ultra_cache_tool'), ['ultra-cache'])
    assert.equal(deepRun.byPluginMeta.get('ultra-cache').scanTier, 'ultra')
    assert.equal(deepRun.stats.truncatedPlugins, 0)

    // Fresh cache: a truncated plus scan must never satisfy a later ultra scan.
    clearPackageScanCache()
    const plusTruncated = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'plus' })
    assert.equal(plusTruncated.byTool.has('ultra_cache_tool'), false)
    assert.equal(plusTruncated.byPluginMeta.get('ultra-cache').truncated, true)
    assert.equal(plusTruncated.byPluginMeta.get('ultra-cache').scanTier, 'plus')
    assert.equal(plusTruncated.stats.truncatedPlugins, 1)
    assert.equal(plusTruncated.warnings.some((warning) => warning.includes('单文件超过 1.75 MB')), true)

    const ultraAfterPlus = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'ultra' })
    assert.deepEqual(ultraAfterPlus.byTool.get('ultra_cache_tool'), ['ultra-cache'])
    assert.equal(ultraAfterPlus.byPluginMeta.get('ultra-cache').scanTier, 'ultra')
    assert.equal(ultraAfterPlus.byPluginMeta.get('ultra-cache').truncated, false)
    assert.equal(ultraAfterPlus.stats.truncatedPlugins, 0)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution budgets: plus sits between standard and deep (1.6 MB file scanned by plus, 1.9 MB file scanned by deep)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-plus-budget-'))
  const profilePath = join(root, 'profile')
  try {
    // 1.6 MB: over standard's 1.5 MB single-file guard, under plus's 1.75 MB guard.
    await writeFixture(
      profilePath,
      'node_modules/pkg-plus-16/index.js',
      ' '.repeat(Math.round(1.6 * 1024 * 1024)) + "\ndefineTool({ name: 'plus_16_tool', description: 'x' })\n",
    )
    // 1.9 MB: over plus's 1.75 MB guard, under deep's 2 MB guard.
    await writeFixture(
      profilePath,
      'node_modules/pkg-plus-19/index.js',
      ' '.repeat(Math.round(1.9 * 1024 * 1024)) + "\ndefineTool({ name: 'plus_19_tool', description: 'x' })\n",
    )
    const plugins = [
      { entryId: 'plus-16', name: 'pkg-plus-16', enabled: true },
      { entryId: 'plus-19', name: 'pkg-plus-19', enabled: true },
    ]
    const tools = [
      { name: 'plus_16_tool', description: 'x' },
      { name: 'plus_19_tool', description: 'x' },
    ]

    const standard = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'standard' })
    assert.equal(standard.byTool.has('plus_16_tool'), false)
    assert.equal(standard.byTool.has('plus_19_tool'), false)
    assert.equal(standard.byPluginMeta.get('plus-16').truncated, true)
    assert.equal(standard.byPluginMeta.get('plus-16').scanTier, 'standard')
    assert.equal(standard.stats.truncatedPlugins, 2)

    clearPackageScanCache()
    const plus = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'plus' })
    assert.deepEqual(plus.byTool.get('plus_16_tool'), ['plus-16'])
    assert.equal(plus.byPluginMeta.get('plus-16').truncated, false)
    assert.equal(plus.byPluginMeta.get('plus-16').scanTier, 'plus')
    assert.equal(plus.byTool.has('plus_19_tool'), false)
    assert.equal(plus.byPluginMeta.get('plus-19').truncated, true)
    assert.equal(plus.byPluginMeta.get('plus-19').scanTier, 'plus')
    assert.equal(plus.stats.truncatedPlugins, 1)
    assert.equal(
      plus.warnings.some((warning) => warning.includes('pkg-plus-19') && warning.includes('单文件超过 1.75 MB')),
      true,
    )

    clearPackageScanCache()
    const deep = await attributeTools({ tools, plugins, profilePath, scanIntensity: 'deep' })
    assert.deepEqual(deep.byTool.get('plus_16_tool'), ['plus-16'])
    assert.deepEqual(deep.byTool.get('plus_19_tool'), ['plus-19'])
    assert.equal(deep.byPluginMeta.get('plus-16').truncated, false)
    assert.equal(deep.byPluginMeta.get('plus-19').truncated, false)
    assert.equal(deep.byPluginMeta.get('plus-19').scanTier, 'deep')
    assert.equal(deep.stats.truncatedPlugins, 0)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution deep scan target tier is max(main, requested): ultra/max main never downgrade (audit P1-1)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-no-downgrade-wide-'))
  const profilePath = join(root, 'profile')
  try {
    // 2.5 MB single file: skipped by deep (2 MB guard), scanned by ultra (3 MB) and max (4 MB).
    await writeFixture(
      profilePath,
      'node_modules/pkg-deep-target/index.js',
      ' '.repeat(2.5 * 1024 * 1024) + "\ndefineTool({ name: 'deep_target_tool', description: 'x' })\n",
    )
    const plugins = [{ entryId: 'x', name: 'pkg-deep-target', enabled: true }]
    const tools = [{ name: 'deep_target_tool', description: 'x' }]
    const targeted = async (options) => {
      clearPackageScanCache()
      return attributeTools({ tools, plugins, profilePath, deepScanEntryIds: ['x'], ...options })
    }

    // ultra main + explicit deep request: target budget is max(ultra, deep) = ultra,
    // scanMode stays deep and the reported tier is ultra (never downgraded to deep).
    const ultraWithDeep = await targeted({ scanIntensity: 'ultra', deepScanIntensity: 'deep' })
    assert.deepEqual(ultraWithDeep.byTool.get('deep_target_tool'), ['x'])
    const ultraMeta = ultraWithDeep.byPluginMeta.get('x')
    assert.equal(ultraMeta.scanMode, 'deep')
    assert.equal(ultraMeta.scanTier, 'ultra')
    assert.equal(ultraMeta.truncated, false)
    assert.equal(ultraWithDeep.stats.truncatedPlugins, 0)
    assert.equal(ultraWithDeep.warnings.some((warning) => warning.includes('单文件超过')), false)

    // max main + explicit deep request: max wins over deep; the 2.5 MB file is scanned.
    const maxWithDeep = await targeted({ scanIntensity: 'max', deepScanIntensity: 'deep' })
    assert.deepEqual(maxWithDeep.byTool.get('deep_target_tool'), ['x'])
    assert.equal(maxWithDeep.byPluginMeta.get('x').scanMode, 'deep')
    assert.equal(maxWithDeep.byPluginMeta.get('x').scanTier, 'max')
    assert.equal(maxWithDeep.byPluginMeta.get('x').truncated, false)
    assert.equal(maxWithDeep.stats.truncatedPlugins, 0)

    // max main + omitted deepScanIntensity: the implicit deep request still resolves to max.
    const maxDefault = await targeted({ scanIntensity: 'max' })
    assert.deepEqual(maxDefault.byTool.get('deep_target_tool'), ['x'])
    assert.equal(maxDefault.byPluginMeta.get('x').scanMode, 'deep')
    assert.equal(maxDefault.byPluginMeta.get('x').scanTier, 'max')
    assert.equal(maxDefault.byPluginMeta.get('x').truncated, false)

    // ultra main + explicit max request: max(ultra, max) = max.
    const ultraWithMax = await targeted({ scanIntensity: 'ultra', deepScanIntensity: 'max' })
    assert.deepEqual(ultraWithMax.byTool.get('deep_target_tool'), ['x'])
    assert.equal(ultraWithMax.byPluginMeta.get('x').scanMode, 'deep')
    assert.equal(ultraWithMax.byPluginMeta.get('x').scanTier, 'max')
    assert.equal(ultraWithMax.byPluginMeta.get('x').truncated, false)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution deep scan target tier is max(main, requested): light/standard/plus/deep main stay on deep unless max is requested (audit P1-1)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-deep-no-downgrade-narrow-'))
  const profilePath = join(root, 'profile')
  try {
    // 2.5 MB single file: skipped by deep (2 MB guard), scanned by max (4 MB).
    await writeFixture(
      profilePath,
      'node_modules/pkg-deep-target/index.js',
      ' '.repeat(2.5 * 1024 * 1024) + "\ndefineTool({ name: 'deep_target_tool', description: 'x' })\n",
    )
    const plugins = [{ entryId: 'x', name: 'pkg-deep-target', enabled: true }]
    const tools = [{ name: 'deep_target_tool', description: 'x' }]
    const targeted = async (options) => {
      clearPackageScanCache()
      return attributeTools({ tools, plugins, profilePath, deepScanEntryIds: ['x'], ...options })
    }

    for (const mainTier of ['light', 'standard', 'plus', 'deep']) {
      // Explicit deep and an omitted request both resolve to the deep tier.
      for (const options of [{ deepScanIntensity: 'deep' }, {}]) {
        const result = await targeted({ scanIntensity: mainTier, ...options })
        const label = mainTier + ' / ' + (options.deepScanIntensity ?? 'omitted')
        assert.equal(result.byTool.has('deep_target_tool'), false, label)
        const meta = result.byPluginMeta.get('x')
        assert.equal(meta.scanMode, 'deep', label)
        assert.equal(meta.scanTier, 'deep', label)
        assert.equal(meta.truncated, true, label)
        assert.equal(result.stats.truncatedPlugins, 1, label)
        assert.equal(result.warnings.some((warning) => warning.includes('单文件超过 2 MB')), true, label)
      }
      // Explicit max still widens the target to the max budget.
      const widened = await targeted({ scanIntensity: mainTier, deepScanIntensity: 'max' })
      const widenedLabel = mainTier + ' / max'
      assert.deepEqual(widened.byTool.get('deep_target_tool'), ['x'], widenedLabel)
      assert.equal(widened.byPluginMeta.get('x').scanMode, 'deep', widenedLabel)
      assert.equal(widened.byPluginMeta.get('x').scanTier, 'max', widenedLabel)
      assert.equal(widened.byPluginMeta.get('x').truncated, false, widenedLabel)
      assert.equal(widened.stats.truncatedPlugins, 0, widenedLabel)
    }
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('extractStaticToolsForPlugins: skips the 轻装 self package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-static-self-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(
      profilePath,
      'node_modules/dsh-plugin-slim/index.js',
      "defineTool({ name: 'self_static_tool' })\n",
    )
    const tools = await extractStaticToolsForPlugins({
      plugins: [{ entryId: 'plugin-slim', name: 'dsh-plugin-slim', enabled: true }],
      profilePath,
    })
    assert.deepEqual(tools, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution manifest hints: oversized or symlinked package.json is ignored (task 21 hardening)', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-manifest-guard-'))
  const profilePath = join(root, 'profile')
  try {
    const makePackage = async (name, manifestJson) => {
      await writeFixture(profilePath, 'node_modules/' + name + '/package.json', manifestJson)
      await writeFixture(profilePath, 'node_modules/' + name + '/zz-main.js', "defineTool({ name: '" + name + "_main_tool' })\n")
      for (let index = 0; index < 210; index += 1) {
        await writeFixture(profilePath, 'node_modules/' + name + '/a-' + String(index).padStart(3, '0') + '.js', 'export {}\n')
      }
    }
    // Small manifest: main is prioritized, so the tool is found under light (200 files).
    await makePackage('pkg-small', JSON.stringify({ name: 'pkg-small', version: '1.0.0', main: 'zz-main.js' }))
    const small = await attributeTools({
      tools: [{ name: 'pkg-small_main_tool', description: 'x' }],
      plugins: [{ entryId: 'small', name: 'pkg-small', enabled: true }],
      profilePath,
      scanIntensity: 'light',
    })
    assert.deepEqual(small.byPlugin.get('small').map((tool) => tool.name), ['pkg-small_main_tool'])
    // Oversized manifest (> 512 KB): hints are ignored, zz-main.js is never reached.
    const bigManifest = JSON.stringify({ name: 'pkg-big', version: '1.0.0', main: 'zz-main.js' }) + ' '.repeat(600 * 1024)
    await makePackage('pkg-big', bigManifest)
    const big = await attributeTools({
      tools: [{ name: 'pkg-big_main_tool', description: 'x' }],
      plugins: [{ entryId: 'big', name: 'pkg-big', enabled: true }],
      profilePath,
      scanIntensity: 'light',
    })
    assert.equal(big.byTool.has('pkg-big_main_tool'), false)
    // A symlinked package.json is also ignored, even with a small valid manifest.
    await makePackage('pkg-link-manifest', JSON.stringify({ name: 'pkg-link-manifest', version: '1.0.0', main: 'zz-main.js' }))
    const pkgDir = join(profilePath, 'node_modules', 'pkg-link-manifest')
    const io = {
      lstat: async (target) => {
        if (String(target) === join(pkgDir, 'package.json')) {
          return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false }
        }
        return lstat(target)
      },
    }
    const linked = await attributeTools({
      tools: [{ name: 'pkg-link-manifest_main_tool', description: 'x' }],
      plugins: [{ entryId: 'linkm', name: 'pkg-link-manifest', enabled: true }],
      profilePath,
      scanIntensity: 'light',
      io,
    })
    assert.equal(linked.byTool.has('pkg-link-manifest_main_tool'), false)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution H5: a later static defineTool cannot lend its name to an earlier dynamic registration', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-h5-dynamic-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(profilePath, 'node_modules/pkg-h5-dynamic/index.js', [
      'for (const n of names) tools.register(buildDef(n))',
      "defineTool({ name: 'static_tool', description: 'later static registration' })",
      '',
    ].join('\n'))
    const result = await attributeTools({
      tools: [
        { name: 'static_tool', description: 'later static registration' },
        { name: 'dyn_tool', description: 'dynamic' },
      ],
      plugins: [{ entryId: 'h5', name: 'pkg-h5-dynamic', enabled: true }],
      profilePath,
    })
    assert.equal(result.byPluginMeta.get('h5').hasDynamicRegistration, true)
    assert.deepEqual(result.byTool.get('static_tool'), ['h5'])
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution M5: export function apply definition is not treated as a dynamic registration call', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-m5-apply-'))
  const profilePath = join(root, 'profile')
  try {
    await writeFixture(profilePath, 'node_modules/pkg-m5-apply/index.js', [
      'export function apply(ctx) {',
      "  tools.register({ name: 'real_tool', description: 'registered inside apply' })",
      '}',
      '',
    ].join('\n'))
    const result = await attributeTools({
      tools: [{ name: 'real_tool', description: 'registered inside apply' }],
      plugins: [{ entryId: 'm5-apply', name: 'pkg-m5-apply', enabled: true }],
      profilePath,
    })
    assert.equal(result.byPluginMeta.get('m5-apply').hasDynamicRegistration, false)
    assert.deepEqual(result.byTool.get('real_tool'), ['m5-apply'])
    const row = result.byPlugin.get('m5-apply').find((tool) => tool.name === 'real_tool')
    assert.equal(row.attributionConfidence, 'exact')
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})

test('attribution M5: a nearby unrelated function definition is not inferred as a registration alias', async () => {
  clearPackageScanCache()
  const root = await mkdtemp(join(tmpdir(), 'slim-m5-neighbor-'))
  const profilePath = join(root, 'profile')
  try {
    const farAway = '// ' + 'x'.repeat(900) + '\n'
    await writeFixture(profilePath, 'node_modules/pkg-m5-neighbor/index.js', [
      'function unrelated(value) { return value }',
      "tools.register({ name: 'real_tool', description: 'real registration' })",
      farAway,
      "unrelated({ name: 'neighbor_tool', description: 'should not be attributed' })",
      '',
    ].join('\n'))
    const result = await attributeTools({
      tools: [
        { name: 'real_tool', description: 'real registration' },
        { name: 'neighbor_tool', description: 'should not be attributed' },
      ],
      plugins: [{ entryId: 'm5-neighbor', name: 'pkg-m5-neighbor', enabled: true }],
      profilePath,
    })
    assert.deepEqual(
      result.byPlugin.get('m5-neighbor').map((tool) => tool.name),
      ['real_tool'],
    )
    assert.equal(result.byTool.has('neighbor_tool'), false)
  } finally {
    clearPackageScanCache()
    await rm(root, { recursive: true, force: true })
  }
})
