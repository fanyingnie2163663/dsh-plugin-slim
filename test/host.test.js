import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SCAN_INTENSITY_TIERS } from '../lib/attribution.js'
import { evaluatePluginCompatibility } from '../lib/compat.js'
import {
  SESSION_INTENSITY_LIMITS,
  createHostAdapter,
  describeError,
  extractSafeRepoUrl,
  sanitizeDiagnosticText,
  sanitizeRepoUrl,
} from '../lib/host.js'
import { summarizeUsage } from '../lib/usage.js'

async function writeFixture(root, relativePath, content) {
  const target = join(root, ...relativePath.split('/'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

function fakeContext(services) {
  return { get: (name) => (Object.hasOwn(services, name) ? services[name] : undefined) }
}

test('host listTools: unwraps cordis.original and reads layers.global.tools + sibling layers', async () => {
  const original = {
    layers: {
      global: {
        tools: new Map([
          [
            'key_fallback',
            { definition: { description: 'from definition wrapper' }, owner: 'pkg-a' },
          ],
          [
            'named_tool',
            { def: { name: 'defined_tool', description: 'from def', parameters: { type: 'object' } }, owner: 'pkg-a' },
          ],
        ]),
      },
      extra: {
        tools: [
          { name: 'defined_tool', description: 'duplicate must lose' },
          { name: 'direct_tool', description: 'direct', deferLoading: true },
          { tool: { name: 'wrapped_tool', description: 'wrapped' }, deferLoading: true, owner: 'pkg-b' },
        ],
      },
      objectLayer: {
        tools: {
          object_tool: { description: 'from plain object key fallback' },
        },
      },
    },
  }
  const service = { [Symbol.for('cordis.original')]: original }
  const adapter = createHostAdapter(fakeContext({ tools: service }), { home: join(tmpdir(), 'slim-host-tools') })
  const result = await adapter.listTools()
  const byName = new Map(result.tools.map((tool) => [tool.name, tool]))
  assert.equal(result.tools.length, 5)
  assert.deepEqual(
    result.tools.map((tool) => tool.name).sort(),
    ['defined_tool', 'direct_tool', 'key_fallback', 'object_tool', 'wrapped_tool'].sort(),
  )
  assert.equal(byName.get('key_fallback').owner, 'pkg-a')
  assert.equal(byName.get('key_fallback').description, 'from definition wrapper')
  assert.equal(byName.get('defined_tool').description, 'from def')
  assert.equal(byName.get('defined_tool').owner, 'pkg-a')
  assert.deepEqual(byName.get('defined_tool').parameters, { type: 'object' })
  assert.equal(byName.get('direct_tool').deferLoading, true)
  assert.equal(byName.get('wrapped_tool').deferLoading, true)
  assert.equal(byName.get('wrapped_tool').owner, 'pkg-b')
  assert.equal(byName.get('object_tool').description, 'from plain object key fallback')
  assert.deepEqual(adapter.getDiagnostics(), {
    entriesDegraded: false,
    toolsDegraded: false,
    usageTruncated: false,
    toolsProbeDetail: null,
  })
})

test('host listTools: adaptive fallback chain covers view, raw methods, registry and honest degradation', async () => {
  const viewAdapter = createHostAdapter(
    fakeContext({
      tools: {
        view: async () => ({
          visible: new Map([['view_tool', { name: 'view_tool', description: 'view' }]]),
        }),
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools') },
  )
  const viewed = await viewAdapter.listTools()
  assert.deepEqual(viewed.tools.map((tool) => tool.name), ['view_tool'])

  const throwingView = createHostAdapter(
    fakeContext({
      tools: {
        view: async () => {
          throw new Error('old view removed')
        },
        layers: { global: { tools: { fallback_tool: { description: 'fallback' } } } },
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools') },
  )
  const recovered = await throwingView.listTools()
  assert.deepEqual(recovered.tools.map((tool) => tool.name), ['fallback_tool'])
  assert.equal(throwingView.getDiagnostics().toolsDegraded, false)

  const listAdapter = createHostAdapter(
    fakeContext({
      tools: {
        list: async () => new Map([['map_key', { description: 'map key fallback' }]]),
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools') },
  )
  const listed = await listAdapter.listTools()
  assert.deepEqual(listed.tools.map((tool) => tool.name), ['map_key'])

  const registryAdapter = createHostAdapter(
    fakeContext({
      tools: {},
      toolRegistry: {
        getTools: () => [
          { name: 'registry_tool', description: 'registry', owner: 'pkg-reg' },
          { name: 'registry_tool', description: 'duplicate' },
        ],
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools') },
  )
  const registered = await registryAdapter.listTools()
  assert.deepEqual(registered.tools.map((tool) => tool.name), ['registry_tool'])
  assert.equal(registered.tools[0].owner, 'pkg-reg')

  const nativeRegistryAdapter = createHostAdapter(
    fakeContext({
      tools: { definitions: null },
      'tool-registry-native': {
        all: async () => [
          { definition: { name: 'native_registry_tool', description: 'native registry' } },
        ],
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools') },
  )
  const nativeRegistry = await nativeRegistryAdapter.listTools()
  assert.deepEqual(nativeRegistry.tools.map((tool) => tool.name), ['native_registry_tool'])

  const degradedAdapter = createHostAdapter(
    fakeContext({
      tools: {
        token: 'must-not-leak',
        '/abs/secret/path': 'x',
        layers: { global: {} },
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools') },
  )
  const degraded = await degradedAdapter.listTools()
  assert.deepEqual(degraded.tools, [])
  const diagnostics = degradedAdapter.getDiagnostics()
  assert.equal(diagnostics.toolsDegraded, true)
  assert.equal(typeof diagnostics.toolsProbeDetail, 'string')
  assert.match(diagnostics.toolsProbeDetail, /^tried: /)
  assert.match(diagnostics.toolsProbeDetail, /layers[.]global[.]tools/)
  assert.ok(diagnostics.toolsProbeDetail.length <= 240)
  assert.equal(diagnostics.toolsProbeDetail.includes('/'), false)
  assert.equal(diagnostics.toolsProbeDetail.includes('token'), false)
  assert.equal(diagnostics.toolsProbeDetail.includes('\n'), false)
})

test('host repoUrl: canonical forge homepage extraction with hostile-input gate', () => {
  assert.equal(
    extractSafeRepoUrl({ repository: { url: 'git+https://github.com/owner/repo.git' } }),
    'https://github.com/owner/repo',
  )
  assert.equal(extractSafeRepoUrl({ repository: 'github:owner/repo' }), 'https://github.com/owner/repo')
  assert.equal(
    extractSafeRepoUrl({ repository: 'git@gitlab.com:group/sub/repo.git' }),
    'https://gitlab.com/group/sub/repo',
  )
  assert.equal(extractSafeRepoUrl({ repository: 'gitee:owner/repo' }), 'https://gitee.com/owner/repo')
  assert.equal(
    extractSafeRepoUrl({ repository: 'https://github.com/owner/repo/issues' }),
    'https://github.com/owner/repo',
  )
  assert.equal(
    extractSafeRepoUrl({ homepage: 'https://github.com/owner/repo#readme' }),
    'https://github.com/owner/repo',
  )
  assert.equal(extractSafeRepoUrl({ homepage: 'https://github.com/owner/repo/tree/main' }), null)
  assert.equal(extractSafeRepoUrl({ homepage: 'https://example.com/owner/repo' }), null)
  assert.equal(
    extractSafeRepoUrl({ bugs: { url: 'https://github.com/owner/repo/issues' } }),
    'https://github.com/owner/repo',
  )
  assert.equal(
    extractSafeRepoUrl({ bugs: { url: 'https://gitlab.com/group/sub/repo/-/issues' } }),
    'https://gitlab.com/group/sub/repo',
  )
  for (const hostile of [
    'javascript:alert(1)',
    'http://github.com/owner/repo',
    'https://user:pass@github.com/owner/repo',
    'https://github.com/owner/repo\u0000',
    'https://github.com/owner/repo\n',
    'https://evil.example/owner/repo',
    'git@evil.example:owner/repo.git',
    'github:../repo',
    'https://' + 'a'.repeat(600),
  ]) {
    assert.equal(extractSafeRepoUrl({ repository: hostile }), null, JSON.stringify(hostile))
    assert.equal(extractSafeRepoUrl({ homepage: hostile }), null, JSON.stringify(hostile))
    assert.equal(sanitizeRepoUrl(hostile), null, JSON.stringify(hostile))
  }
  assert.equal(sanitizeRepoUrl('https://github.com/owner/repo'), 'https://github.com/owner/repo')
  assert.equal(sanitizeRepoUrl('https://github.com/owner/repo/issues'), null)
})

test('host Skills scan: bounded SKILL.md frontmatter, 4KB read, 30-skill cap and path containment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-skills-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'node_modules/pkg-skills/package.json',
      JSON.stringify({
        name: 'pkg-skills',
        version: '1.0.0',
        description: 'skills plugin',
        repository: 'github:owner/pkg-skills',
        dsh: { skills: 'custom-skills' },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-skills/custom-skills/alpha/SKILL.md',
      [
        '---',
        'name: alpha-skill',
        'description: Alpha description',
        '---',
        '# Alpha',
        'body',
      ].join('\n'),
    )
    const longDescription = 'd'.repeat(500)
    await writeFixture(
      profileDir,
      'node_modules/pkg-skills/custom-skills/beta/SKILL.md',
      ['---', 'name: beta-skill', 'description: ' + longDescription, '---', 'x'.repeat(5000)].join('\n'),
    )
    // Default skills/ is ignored when package.json dsh.skills is declared.
    await writeFixture(
      profileDir,
      'node_modules/pkg-skills/skills/ignored/SKILL.md',
      ['---', 'name: ignored-skill', 'description: ignored', '---'].join('\n'),
    )
    // Path escape via dsh.skills is rejected too.
    await writeFixture(
      profileDir,
      'outside/evil/SKILL.md',
      ['---', 'name: evil-skill', 'description: escape', '---'].join('\n'),
    )

    const inventory = {
      list: async () => ({
        entries: [{ entryId: 'pkg-skills', moduleName: 'pkg-skills', enabled: true, fiberPhase: 'active' }],
      }),
    }
    const adapter = createHostAdapter(
      fakeContext({ pluginInventory: inventory }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    const entry = listed.entries.find((row) => row.entryId === 'pkg-skills')
    assert.equal(entry.repoUrl, 'https://github.com/owner/pkg-skills')
    assert.equal(entry.skills.length, 2)
    assert.deepEqual(entry.skills.map((skill) => skill.name), ['alpha-skill', 'beta-skill'])
    const beta = entry.skills.find((skill) => skill.name === 'beta-skill')
    assert.equal(beta.description.length, 300)
    // Per-turn prompt footprint measures injected frontmatter (name + description), not 4KB Markdown body.
    assert.equal(beta.chars, ('beta-skill: ' + beta.description).length)
    assert.ok(beta.estimatedTokens > 0 && beta.estimatedTokens < 400)
    const alpha = entry.skills.find((skill) => skill.name === 'alpha-skill')
    assert.equal(alpha.description, 'Alpha description')
    assert.ok(alpha.chars > 0)
    assert.ok(alpha.estimatedTokens > 0)

    // More than 30 SKILL.md files are capped at 30.
    await writeFixture(
      profileDir,
      'node_modules/pkg-many/package.json',
      JSON.stringify({ name: 'pkg-many', version: '1.0.0' }),
    )
    for (let index = 0; index < 35; index += 1) {
      const padded = String(index).padStart(2, '0')
      await writeFixture(
        profileDir,
        'node_modules/pkg-many/skills/skill-' + padded + '/SKILL.md',
        ['---', 'name: skill-' + padded, 'description: d', '---'].join('\n'),
      )
    }
    const manyAdapter = createHostAdapter(
      fakeContext({
        pluginInventory: {
          list: async () => ({
            entries: [{ entryId: 'pkg-many', moduleName: 'pkg-many', enabled: true, fiberPhase: 'active' }],
          }),
        },
      }),
      { profilePath: profileDir, env: {} },
    )
    const manyListed = await manyAdapter.listEntries()
    assert.equal(manyListed.entries[0].skills.length, 30)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host Skills scan: rejects ../ declared dirs and symlink escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-skills-escape-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'outside/SKILL.md',
      ['---', 'name: outside-skill', 'description: outside', '---'].join('\n'),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-escape/package.json',
      JSON.stringify({ name: 'pkg-escape', version: '1.0.0', dsh: { skills: '../outside' } }),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-escape/skills/inside/SKILL.md',
      ['---', 'name: inside-skill', 'description: inside', '---'].join('\n'),
    )
    const adapter = createHostAdapter(
      fakeContext({
        pluginInventory: {
          list: async () => ({
            entries: [{ entryId: 'pkg-escape', moduleName: 'pkg-escape', enabled: true, fiberPhase: 'active' }],
          }),
        },
      }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    assert.deepEqual(listed.entries[0].skills, [])

    // A symlink inside skills/ pointing outside the package root is rejected.
    await writeFixture(
      profileDir,
      'node_modules/pkg-link/package.json',
      JSON.stringify({ name: 'pkg-link', version: '1.0.0' }),
    )
    await mkdir(join(profileDir, 'node_modules', 'pkg-link', 'skills'), { recursive: true })
    let symlinkCreated = false
    try {
      await symlink(
        join(profileDir, 'outside'),
        join(profileDir, 'node_modules', 'pkg-link', 'skills', 'escaped'),
        'dir',
      )
      symlinkCreated = true
    } catch (error) {
      if (!['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error?.code)) throw error
    }
    if (symlinkCreated) {
      const linkAdapter = createHostAdapter(
        fakeContext({
          pluginInventory: {
            list: async () => ({
              entries: [{ entryId: 'pkg-link', moduleName: 'pkg-link', enabled: true, fiberPhase: 'active' }],
            }),
          },
        }),
        { profilePath: profileDir, env: {} },
      )
      const linkListed = await linkAdapter.listEntries()
      assert.deepEqual(linkListed.entries[0].skills, [])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host entries: profile dependency supplement catches bundle-skipped packages without duplicates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-bundle-skip-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'desktop',
        dependencies: {
          'dsh-ops': '0.5.7',
          'active-plugin': '1.0.0',
          'missing-pkg': '1.0.0',
        },
        dsh: { profile: { bundles: ['active-plugin'] } },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/dsh-ops/package.json',
      JSON.stringify({
        name: 'dsh-ops',
        version: '0.5.7',
        engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/active-plugin/package.json',
      JSON.stringify({
        name: 'active-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
      }),
    )
    const inventory = {
      list: async () => ({
        entries: [
          {
            entryId: 'include:active',
            moduleName: 'active-plugin',
            enabled: true,
            fiberPhase: 'active',
          },
        ],
      }),
    }
    const adapter = createHostAdapter(
      fakeContext({ pluginInventory: inventory, runtimeVersion: '0.3.0-rc.2' }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    const byName = new Map(listed.entries.map((entry) => [entry.name, entry]))
    assert.equal(listed.entries.length, 2)
    assert.equal(byName.has('active-plugin'), true)
    assert.equal(byName.has('missing-pkg'), false)
    const ops = byName.get('dsh-ops')
    assert.ok(ops)
    assert.equal(ops.fromProfileDepsOnly, true)
    assert.equal(ops.enabled, false)
    assert.equal(ops.configuredEnabled, true)
    assert.equal(ops.notInBundles, true)
    assert.equal(ops.version, '0.5.7')
    assert.equal(ops.protected, false)
    const compat = evaluatePluginCompatibility(ops, listed.runtimeVersion, listed.exemptions)
    assert.equal(compat.status, 'bundle-skipped')
    assert.equal(
      compat.exemptCommand,
      'dsh plugin allow-version dsh-ops@0.5.7 --dsh-version 0.3.0-rc.2 --accept-risk',
    )

    // The loader tier gets the same supplement and never duplicates a row that
    // already appears under a different entryId.
    const loaderAdapter = createHostAdapter(
      fakeContext({
        loader: {
          entries: async () => [
            { id: 'active-row', options: { name: 'active-plugin' } },
          ],
        },
        runtimeVersion: '0.3.0-rc.2',
      }),
      { profilePath: profileDir, env: {} },
    )
    const loaderListed = await loaderAdapter.listEntries()
    assert.equal(loaderListed.entries.filter((entry) => entry.name === 'active-plugin').length, 1)
    assert.equal(loaderListed.entries.some((entry) => entry.name === 'dsh-ops'), true)
    assert.equal(loaderListed.entries.some((entry) => entry.name === 'missing-pkg'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host Skills scan: YAML folded/literal block scalars and quoted multi-line descriptions parse safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-skills-yaml-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'node_modules/pkg-yaml/package.json',
      JSON.stringify({ name: 'pkg-yaml', version: '1.0.0', description: 'yaml skills' }),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-yaml/skills/folded/SKILL.md',
      [
        '---',
        'name: folded-skill',
        'description: >',
        '  Line one of the folded',
        '  Line two 中文描述',
        '---',
        '# Folded body',
      ].join('\n'),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-yaml/skills/literal/SKILL.md',
      [
        '---',
        'name: literal-skill',
        'description: |',
        '  First line',
        '  Second line 中文',
        '---',
        'body',
      ].join('\n'),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-yaml/skills/quoted/SKILL.md',
      [
        '---',
        'name: quoted-skill',
        'description: "引号 \\"quoted\\" 描述"',
        '---',
        'body',
      ].join('\n'),
    )
    // An unrelated malformed line makes the YAML parser fail, exercising the
    // restricted fallback block-scalar parser.
    await writeFixture(
      profileDir,
      'node_modules/pkg-yaml/skills/fallback/SKILL.md',
      [
        '---',
        'name: fallback-skill',
        'description: >',
        '  多行折叠描述',
        '  第二行说明',
        'broken: [unclosed',
        '---',
        'body',
      ].join('\n'),
    )
    const adapter = createHostAdapter(
      fakeContext({
        pluginInventory: {
          list: async () => ({
            entries: [{ entryId: 'pkg-yaml', moduleName: 'pkg-yaml', enabled: true, fiberPhase: 'active' }],
          }),
        },
      }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    const entry = listed.entries.find((row) => row.entryId === 'pkg-yaml')
    const byName = new Map(entry.skills.map((skill) => [skill.name, skill]))
    assert.equal(entry.skills.length, 4)
    assert.equal(byName.get('folded-skill').description, 'Line one of the folded Line two 中文描述')
    assert.equal(byName.get('literal-skill').description, 'First line\nSecond line 中文')
    assert.equal(byName.get('quoted-skill').description, '引号 "quoted" 描述')
    assert.equal(byName.get('fallback-skill').description, '多行折叠描述 第二行说明')
    for (const skill of entry.skills) {
      assert.notEqual(skill.description, '>')
      assert.notEqual(skill.description, '|')
      assert.equal(skill.chars, (skill.name + ': ' + skill.description).length)
      assert.ok(skill.estimatedTokens > 0)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host listTools: tool-registry-ptc fallback and owner clues from wrapper/pluginName/source/ctx.fiber.name', async () => {
  const throwingProxy = new Proxy(
    { name: 'proxy_tool', description: 'proxy safe', owner: 'pkg-proxy' },
    {
      get(target, property) {
        if (property in target) return target[property]
        throw new Error('cannot get property without inject')
      },
    },
  )
  const original = {
    layers: {
      global: {
        tools: new Map([
          [
            'fiber_key',
            {
              definition: { name: 'fiber_tool', description: 'fiber owner' },
              ctx: { fiber: { name: 'pkg-fiber' } },
            },
          ],
          [
            'source_key',
            { tool: { name: 'source_tool', description: 'source owner' }, source: 'pkg-source' },
          ],
          ['plugin_key', { name: 'plugin_tool', description: 'plugin owner', pluginName: 'pkg-plugin' }],
          ['proxy_key', throwingProxy],
        ]),
      },
    },
  }
  const service = new Proxy(original, {
    get(target, property) {
      if (property === Symbol.for('cordis.original')) return target
      if (property in target) return target[property]
      throw new Error('cannot get property without inject')
    },
  })
  const adapter = createHostAdapter(fakeContext({ tools: service }), {
    home: join(tmpdir(), 'slim-host-tools-owner'),
  })
  const result = await adapter.listTools()
  const byName = new Map(result.tools.map((tool) => [tool.name, tool]))
  assert.equal(byName.size, 4)
  assert.equal(byName.get('fiber_tool').owner, 'pkg-fiber')
  assert.equal(byName.get('source_tool').owner, 'pkg-source')
  assert.equal(byName.get('plugin_tool').owner, 'pkg-plugin')
  assert.equal(byName.get('proxy_tool').owner, 'pkg-proxy')
  assert.equal(adapter.getDiagnostics().toolsDegraded, false)

  const ptcAdapter = createHostAdapter(
    fakeContext({
      tools: {},
      'tool-registry-ptc': {
        all: async () => [
          { def: { name: 'ptc_tool', description: 'ptc registry' }, owner: 'pkg-ptc' },
        ],
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools-ptc') },
  )
  const ptcResult = await ptcAdapter.listTools()
  assert.deepEqual(ptcResult.tools.map((tool) => tool.name), ['ptc_tool'])
  assert.equal(ptcResult.tools[0].owner, 'pkg-ptc')
})

test('host entries: bounded concurrent enrich keeps deterministic entry/metadata/skill order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-enrich-order-'))
  const profileDir = join(root, 'profile')
  try {
    const packages = []
    for (let index = 0; index < 12; index += 1) {
      const padded = String(index).padStart(2, '0')
      const packageName = 'pkg-order-' + padded
      packages.push(packageName)
      await writeFixture(
        profileDir,
        'node_modules/' + packageName + '/package.json',
        JSON.stringify({ name: packageName, version: '1.' + index + '.0', description: 'desc-' + padded }),
      )
      await writeFixture(
        profileDir,
        'node_modules/' + packageName + '/skills/skill-' + padded + '/SKILL.md',
        ['---', 'name: skill-' + padded, 'description: skill desc ' + padded, '---'].join('\n'),
      )
    }
    const order = [5, 0, 11, 3, 8, 1, 9, 2, 7, 10, 4, 6]
    const inventory = {
      list: async () => ({
        entries: order.map((index) => {
          const padded = String(index).padStart(2, '0')
          return {
            entryId: 'entry-' + padded,
            moduleName: 'pkg-order-' + padded,
            enabled: true,
            fiberPhase: 'active',
          }
        }),
      }),
    }
    const adapter = createHostAdapter(fakeContext({ pluginInventory: inventory }), {
      profilePath: profileDir,
      env: {},
    })
    const listed = await adapter.listEntries()
    assert.deepEqual(
      listed.entries.map((entry) => entry.entryId),
      order.map((index) => 'entry-' + String(index).padStart(2, '0')),
    )
    for (const entry of listed.entries) {
      const padded = entry.entryId.slice(-2)
      assert.equal(entry.name, 'pkg-order-' + padded)
      assert.equal(entry.version, '1.' + Number(padded) + '.0')
      assert.equal(entry.description, 'desc-' + padded)
      assert.deepEqual(entry.skills.map((skill) => skill.name), ['skill-' + padded])
      assert.equal(entry.skills[0].description, 'skill desc ' + padded)
    }
    assert.equal(packages.length, 12)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host entries: explicitly disabled cordis.patch.yml dependency stays an honest sleeping state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-patch-disabled-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'desktop',
        dependencies: { 'dsh-ops': '0.5.7', 'active-plugin': '1.0.0' },
        dsh: { profile: { bundles: ['active-plugin'] } },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/dsh-ops/package.json',
      JSON.stringify({
        name: 'dsh-ops',
        version: '0.5.7',
        engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' },
      }),
    )
    await writeFixture(
      profileDir,
      'cordis.patch.yml',
      ['- id: ops-entry', '  name: dsh-ops', '  disabled: true', ''].join('\n'),
    )
    const inventory = {
      list: async () => ({
        entries: [{ entryId: 'include:active', moduleName: 'active-plugin', enabled: true, fiberPhase: 'active' }],
      }),
    }
    const adapter = createHostAdapter(
      fakeContext({ pluginInventory: inventory, runtimeVersion: '0.3.0-rc.2' }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    const ops = listed.entries.find((entry) => entry.name === 'dsh-ops')
    assert.ok(ops)
    assert.equal(ops.entryId, 'ops-entry')
    assert.equal(ops.source, 'patch')
    assert.equal(ops.enabled, false)
    assert.equal(ops.configuredEnabled, false)
    assert.notEqual(ops.fromProfileDepsOnly, true)
    assert.notEqual(ops.notInBundles, true)
    const compat = evaluatePluginCompatibility(ops, listed.runtimeVersion, listed.exemptions)
    assert.equal(compat.status, 'sleeping')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host entries: static fallback treats an id-only disabled patch row as sleeping, not bundle-skipped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-static-patch-id-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'desktop',
        dependencies: { 'dsh-ops': '0.5.7', 'active-plugin': '1.0.0' },
        dsh: { profile: { bundles: ['active-plugin'] } },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/dsh-ops/package.json',
      JSON.stringify({
        name: 'dsh-ops',
        version: '0.5.7',
        engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/active-plugin/package.json',
      JSON.stringify({
        name: 'active-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
      }),
    )
    await writeFixture(
      profileDir,
      'cordis.patch.yml',
      ['- id: dsh-ops', '  disabled: true', ''].join('\n'),
    )
    // No loader / pluginInventory: this exercises the static profile fallback.
    const adapter = createHostAdapter(fakeContext({ runtimeVersion: '0.3.0-rc.2' }), {
      profilePath: profileDir,
      env: {},
    })
    const listed = await adapter.listEntries()
    assert.equal(listed.entries.length, 2)
    const ops = listed.entries.find((entry) => entry.name === 'dsh-ops')
    assert.ok(ops)
    assert.equal(ops.entryId, 'dsh-ops')
    assert.equal(ops.source, 'patch')
    assert.equal(ops.enabled, false)
    assert.equal(ops.configuredEnabled, false)
    assert.equal(ops.configuredDisabled, true)
    assert.equal(ops.expressionManaged, false)
    assert.equal(ops.unresolvedName, false)
    assert.equal(ops.protected, false)
    assert.notEqual(ops.fromProfileDepsOnly, true)
    assert.notEqual(ops.notInBundles, true)
    const compat = evaluatePluginCompatibility(ops, listed.runtimeVersion, listed.exemptions)
    assert.equal(compat.status, 'sleeping')
    assert.notEqual(compat.status, 'bundle-skipped')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host entries: static fallback keeps insert/name rows and merges id-only toggles without phantoms', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-static-patch-regression-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'desktop',
        dependencies: {
          'inserted-plugin': '1.0.0',
          'named-plugin': '2.0.0',
          'expr-plugin': '3.0.0',
        },
        dsh: { profile: { bundles: [] } },
      }),
    )
    for (const [name, version] of [
      ['inserted-plugin', '1.0.0'],
      ['named-plugin', '2.0.0'],
      ['expr-plugin', '3.0.0'],
    ]) {
      await writeFixture(
        profileDir,
        'node_modules/' + name + '/package.json',
        JSON.stringify({ name, version, engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } }),
      )
    }
    await writeFixture(
      profileDir,
      'cordis.patch.yml',
      [
        '- insert:',
        '    - id: inserted-row',
        '      name: inserted-plugin',
        '- id: inserted-row',
        '  disabled: true',
        '- id: named-row',
        '  name: named-plugin',
        '  disabled: false',
        '- id: expr-row',
        '  name: expr-plugin',
        '  disabled: !!js/expression "true"',
        '- id: unknown-row',
        '  disabled: true',
        '',
      ].join('\n'),
    )
    const adapter = createHostAdapter(fakeContext({ runtimeVersion: '0.3.0-rc.2' }), {
      profilePath: profileDir,
      env: {},
    })
    const listed = await adapter.listEntries()
    // The unknown id-only row declares no package and matches no installed
    // dependency, so it must not become a phantom entry.
    assert.equal(listed.entries.some((entry) => entry.entryId === 'unknown-row'), false)
    assert.equal(listed.entries.length, 3)
    const inserted = listed.entries.find((entry) => entry.name === 'inserted-plugin')
    assert.ok(inserted)
    assert.equal(inserted.entryId, 'inserted-row')
    assert.equal(inserted.source, 'patch')
    assert.equal(inserted.enabled, false)
    assert.equal(inserted.configuredEnabled, false)
    assert.equal(inserted.configuredDisabled, true)
    assert.equal(inserted.unresolvedName, false)
    assert.equal(inserted.version, '1.0.0')
    const named = listed.entries.find((entry) => entry.name === 'named-plugin')
    assert.ok(named)
    assert.equal(named.entryId, 'named-row')
    assert.equal(named.source, 'patch')
    assert.equal(named.enabled, true)
    assert.equal(named.configuredEnabled, true)
    assert.equal(named.configuredDisabled, false)
    assert.equal(named.unresolvedName, false)
    const expr = listed.entries.find((entry) => entry.name === 'expr-plugin')
    assert.ok(expr)
    assert.equal(expr.entryId, 'expr-row')
    assert.equal(expr.enabled, true)
    assert.equal(expr.expressionManaged, true)
    assert.equal(expr.configuredDisabled, null)
    assert.equal(expr.protected, true)
    assert.equal(expr.canToggle, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host entries: Track C-2 P1 fixes — multi-instance ids stay distinct, two-step insert+toggle survives supplementProfileDependencies, and subpath exports deduplicate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-slim-host-c2-'))
  try {
    const profileDir = join(root, 'desktop')
    await writeFixture(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'desktop',
        dependencies: {
          'multi-pkg': '1.0.0',
          'subpath-pkg': '2.3.4',
          'dsh-ops': '0.5.7',
        },
        dsh: { profile: { bundles: ['multi-pkg', 'subpath-pkg'] } },
      }),
    )
    for (const [name, version, engines] of [
      ['multi-pkg', '1.0.0', '>=0.3.0-rc.1 <0.4.0'],
      ['subpath-pkg', '2.3.4', '>=0.3.0-rc.1 <0.4.0'],
      ['dsh-ops', '0.5.7', '>=0.2.2-rc.3 <0.3.0'],
    ]) {
      await writeFixture(
        profileDir,
        'node_modules/' + name + '/package.json',
        JSON.stringify({ name, version, engines: { dsh: engines } }),
      )
    }
    await writeFixture(
      profileDir,
      'cordis.patch.yml',
      [
        '- id: container-wrapper',
        '  insert:',
        '    - id: multi-a',
        '      name: multi-pkg',
        '      disabled: false',
        '    - id: multi-b',
        '      name: multi-pkg',
        '      disabled: true',
        '    - id: ops-entry',
        '      name: dsh-ops',
        '- id: ops-entry',
        '  disabled: true',
        '- id: ops-entry',
        '  config: {}',
        '- id: sub-row',
        '  name: subpath-pkg/server',
        '  disabled: true',
        '',
      ].join('\n'),
    )
    // 1. Static fallback: multi-a and multi-b stay distinct; subpath-pkg/server replaces subpath-pkg without duplicate
    const staticAdapter = createHostAdapter(fakeContext({ runtimeVersion: '0.3.0-rc.2' }), {
      profilePath: profileDir,
      env: {},
    })
    const staticListed = await staticAdapter.listEntries()
    assert.equal(staticListed.entries.some((e) => e.entryId === 'container-wrapper'), false, 'pure container id must not become an entry')
    const multiA = staticListed.entries.find((e) => e.entryId === 'multi-a')
    const multiB = staticListed.entries.find((e) => e.entryId === 'multi-b')
    assert.ok(multiA && multiB, 'distinct instances of multi-pkg must both survive')
    assert.equal(multiA.enabled, true)
    assert.equal(multiB.enabled, false)
    const subRows = staticListed.entries.filter((e) => e.name === 'subpath-pkg' || e.name === 'subpath-pkg/server')
    assert.equal(subRows.length, 1, 'subpath export row must replace base package placeholder without duplication')
    assert.equal(subRows[0].entryId, 'sub-row')
    assert.equal(subRows[0].version, '2.3.4')
    assert.equal(subRows[0].enabled, false)

    // 2. Real loader + supplementProfileDependencies: two-step insert + id-only toggle (followed by config-only row) keeps dsh-ops sleeping
    const loaderCtx = fakeContext({
      runtimeVersion: '0.3.0-rc.2',
      loader: {
        entries: async () => [{ id: 'multi-a', name: 'multi-pkg', enabled: true }],
      },
    })
    const liveAdapter = createHostAdapter(loaderCtx, { profilePath: profileDir, env: {} })
    const liveListed = await liveAdapter.listEntries()
    const ops = liveListed.entries.find((e) => e.name === 'dsh-ops')
    assert.ok(ops, 'dsh-ops must be supplemented')
    assert.equal(ops.entryId, 'ops-entry')
    assert.equal(ops.configuredDisabled, true)
    assert.equal(ops.enabled, false)
    assert.equal(ops.source, 'patch')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host listTools: DSH 0.3.0-rc.2 registrations.getAll(undefined) wins over a PTC-collapsed getAll', async () => {
  const scopes = []
  const original = {
    registrations: {
      getAll: async (scope) => {
        scopes.push(scope)
        return [
          { name: 'full_tool_one', description: 'unscoped registration', parameters: { type: 'object' } },
          { name: 'full_tool_two', description: 'deferred registration', deferLoading: true },
        ]
      },
    },
    getAll: async () => [{ name: 'run_code', description: 'PTC root only exposes run_code' }],
    layers: { global: { tools: new Map([['ignored_layer_tool', { name: 'ignored_layer_tool' }]]) } },
  }
  const service = { [Symbol.for('cordis.original')]: original }
  const adapter = createHostAdapter(fakeContext({ tools: service }), {
    home: join(tmpdir(), 'slim-host-tools-registrations'),
  })
  const result = await adapter.listTools()
  assert.deepEqual(result.tools.map((tool) => tool.name), ['full_tool_one', 'full_tool_two'])
  assert.equal(result.tools.some((tool) => tool.name === 'run_code'), false)
  assert.equal(result.tools[1].deferLoading, true)
  assert.deepEqual(scopes, [undefined])
  assert.equal(adapter.getDiagnostics().toolsDegraded, false)
  assert.equal(adapter.getDiagnostics().toolsProbeDetail, null)

  // An empty registrations.getAll array is still a valid non-degraded read and
  // must not fall through to stale layers.
  const emptyAdapter = createHostAdapter(
    fakeContext({
      tools: {
        registrations: { getAll: async () => [] },
        layers: { global: { tools: new Map([['ignored', { name: 'ignored' }]]) } },
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools-empty-registrations') },
  )
  const empty = await emptyAdapter.listTools()
  assert.deepEqual(empty.tools, [])
  assert.equal(emptyAdapter.getDiagnostics().toolsDegraded, false)
  assert.equal(emptyAdapter.getDiagnostics().toolsProbeDetail, null)
})

test('host listTools: merges per-Agent registrations for scoped CUA tools (bounded, deduped, defensive)', async () => {
  const scopes = []
  const agentA = { sessionId: 'a' }
  const agentB = { sessionId: 'b' }
  const original = {
    registrations: {
      getAll: async (scope) => {
        scopes.push(scope)
        if (scope === undefined) return [{ name: 'base_tool', description: 'unscoped' }]
        if (scope === agentA) {
          return [
            { name: 'base_tool', description: 'must not duplicate' },
            { name: 'cua', description: 'agent A cua tool' },
            { name: 'cua_run_code', description: 'agent A cua program' },
          ]
        }
        if (scope === agentB) {
          return [
            { name: 'cua', description: 'agent B duplicate loses' },
            { name: 'agent_b_only', description: 'agent B only' },
          ]
        }
        return []
      },
    },
  }
  const service = { [Symbol.for('cordis.original')]: original }
  const adapter = createHostAdapter(
    fakeContext({ tools: service, agents: { list: () => [agentA, agentB] } }),
    { home: join(tmpdir(), 'slim-host-tools-agent-scope') },
  )
  const result = await adapter.listTools()
  assert.deepEqual(result.tools.map((tool) => tool.name), ['base_tool', 'cua', 'cua_run_code', 'agent_b_only'])
  assert.equal(result.tools.find((tool) => tool.name === 'cua').description, 'agent A cua tool')
  assert.deepEqual(scopes, [undefined, agentA, agentB])
  assert.equal(adapter.getDiagnostics().toolsDegraded, false)

  // An agents.list failure must not lose the unscoped rows.
  const throwing = createHostAdapter(
    fakeContext({ tools: service, agents: { list: () => { throw new Error('agents list failed') } } }),
    { home: join(tmpdir(), 'slim-host-tools-agent-scope-throw') },
  )
  const throwingResult = await throwing.listTools()
  assert.deepEqual(throwingResult.tools.map((tool) => tool.name), ['base_tool'])

  // The per-Agent merge is bounded: at most 30 live scopes are queried.
  const many = Array.from({ length: 31 }, (_, index) => ({ sessionId: 'agent-' + index }))
  const capScopes = []
  const capAdapter = createHostAdapter(
    fakeContext({
      tools: {
        registrations: {
          getAll: async (scope) => {
            capScopes.push(scope)
            if (scope === undefined) return [{ name: 'base_tool' }]
            return [{ name: 'scoped_' + scope.sessionId }]
          },
        },
      },
      agents: { list: () => many },
    }),
    { home: join(tmpdir(), 'slim-host-tools-agent-scope-cap') },
  )
  const capped = await capAdapter.listTools()
  assert.equal(capScopes.length, 31, 'one unscoped read plus at most 30 Agent scopes')
  assert.equal(capped.tools.some((tool) => tool.name === 'scoped_agent-29'), true)
  assert.equal(capped.tools.some((tool) => tool.name === 'scoped_agent-30'), false)
})

test('host listEntries: ui-cua.config.enabled is captured as per-call cuaEnabled diagnostics', async () => {
  const adapterFor = (config) => {
    const row = { id: 'ui-cua', options: { id: 'ui-cua', name: '@deepseek-ai/dsh-cua' } }
    if (config !== undefined) row.options.config = config
    return createHostAdapter(fakeContext({ loader: { entries: async () => [row] }, runtimeVersion: '0.3.0-rc.3' }), {
      home: join(tmpdir(), 'slim-host-cua-switch'),
    })
  }
  assert.equal((await adapterFor({ enabled: false }).listEntries()).diagnostics.cuaEnabled, false)
  assert.equal((await adapterFor({ enabled: true }).listEntries()).diagnostics.cuaEnabled, true)
  assert.equal((await adapterFor(undefined).listEntries()).diagnostics.cuaEnabled, null)
  assert.equal((await adapterFor({ blockSystemInput: false }).listEntries()).diagnostics.cuaEnabled, null)

  // A config.enabled on some other plugin must not be misread as the CUA switch.
  const other = createHostAdapter(
    fakeContext({
      loader: {
        entries: async () => [
          { id: 'not-cua', options: { id: 'not-cua', name: 'some-other-plugin', config: { enabled: false } } },
        ],
      },
      runtimeVersion: '0.3.0-rc.3',
    }),
    { home: join(tmpdir(), 'slim-host-cua-switch-other') },
  )
  assert.equal((await other.listEntries()).diagnostics.cuaEnabled, null)
})

test('host listTools: DSH 0.3.0-rc.2 visible(undefined) Map / candidate arrays / wrappers normalize safely', async () => {
  const scopes = []
  const original = {
    visible: async (scope) => {
      scopes.push(scope)
      return new Map([
        ['visible_one', { definition: { name: 'visible_one', description: 'from definition' } }],
        [
          'candidate_array_key',
          [
            { name: 'candidate_one', description: 'first candidate' },
            { tool: { name: 'candidate_two', description: 'second candidate' } },
          ],
        ],
        ['wrapped_key', { def: { name: 'wrapped_visible', description: 'wrapped def' } }],
      ])
    },
  }
  const service = { [Symbol.for('cordis.original')]: original }
  const adapter = createHostAdapter(fakeContext({ tools: service }), {
    home: join(tmpdir(), 'slim-host-tools-visible'),
  })
  const result = await adapter.listTools()
  assert.deepEqual(
    result.tools.map((tool) => tool.name).sort(),
    ['candidate_one', 'candidate_two', 'visible_one', 'wrapped_visible'].sort(),
  )
  assert.deepEqual(scopes, [undefined])
  assert.equal(adapter.getDiagnostics().toolsDegraded, false)
})

test('host listTools: NamedEntries layers plus layer.includes.values() registries aggregate tools', async () => {
  class NamedEntries {
    constructor(entries) {
      this._entries = entries
    }
    entries() {
      return this._entries[Symbol.iterator]()
    }
    values() {
      return this._entries.map(([, value]) => value)[Symbol.iterator]()
    }
    keys() {
      return this._entries.map(([key]) => key)[Symbol.iterator]()
    }
  }
  const includeScopes = []
  const globalLayer = {
    tools: new NamedEntries([
      ['layer_key', { definition: { name: 'layer_tool_a', description: 'layer named entries' } }],
    ]),
    includes: {
      values: () =>
        [
          {
            getAll: async (scope) => {
              includeScopes.push(scope)
              return [{ name: 'mcp_include_tool', description: 'MCP registry getAll' }]
            },
          },
          {
            list: () => [{ name: 'builtin_include_tool', description: 'builtin registry list' }],
          },
          {
            tools: [{ name: 'tools_prop_include_tool', description: 'registry tools property' }],
          },
        ][Symbol.iterator](),
    },
  }
  const siblingLayer = {
    tools: new NamedEntries([['sibling_key', { tool: { name: 'sibling_tool', description: 'sibling' } }]]),
  }
  const original = { layers: { global: globalLayer, sibling: siblingLayer } }
  const service = { [Symbol.for('cordis.original')]: original }
  const adapter = createHostAdapter(fakeContext({ tools: service }), {
    home: join(tmpdir(), 'slim-host-tools-named-entries'),
  })
  const result = await adapter.listTools()
  assert.deepEqual(
    result.tools.map((tool) => tool.name).sort(),
    ['layer_tool_a', 'mcp_include_tool', 'builtin_include_tool', 'tools_prop_include_tool', 'sibling_tool'].sort(),
  )
  assert.deepEqual(includeScopes, [undefined])
  assert.equal(adapter.getDiagnostics().toolsDegraded, false)
})

test('host listTools: getAll(undefined), toolRegistry.getAll and throwing Cordis proxies stay defensive', async () => {
  const getAllScopes = []
  const getAllAdapter = createHostAdapter(
    fakeContext({
      tools: {
        getAll: async (scope) => {
          getAllScopes.push(scope)
          return [{ name: 'get_all_tool', description: 'getAll undefined' }]
        },
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools-getall') },
  )
  const all = await getAllAdapter.listTools()
  assert.deepEqual(all.tools.map((tool) => tool.name), ['get_all_tool'])
  assert.deepEqual(getAllScopes, [undefined])

  const registryScopes = []
  const registryAdapter = createHostAdapter(
    fakeContext({
      tools: {},
      toolRegistry: {
        getAll: async (scope) => {
          registryScopes.push(scope)
          return [{ name: 'registry_get_all_tool', description: 'toolRegistry.getAll' }]
        },
      },
    }),
    { home: join(tmpdir(), 'slim-host-tools-registry-getall') },
  )
  const registry = await registryAdapter.listTools()
  assert.deepEqual(registry.tools.map((tool) => tool.name), ['registry_get_all_tool'])
  assert.deepEqual(registryScopes, [undefined])

  const hostileProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('cannot get property without inject')
      },
    },
  )
  const hostileAdapter = createHostAdapter(fakeContext({ tools: hostileProxy }), {
    home: join(tmpdir(), 'slim-host-tools-hostile-proxy'),
  })
  const hostile = await hostileAdapter.listTools()
  assert.deepEqual(hostile.tools, [])
  const diagnostics = hostileAdapter.getDiagnostics()
  assert.equal(diagnostics.toolsDegraded, true)
  assert.match(diagnostics.toolsProbeDetail, /^tried: /)
  assert.ok(diagnostics.toolsProbeDetail.length <= 240)
})

test('host entries: pluginOrigin classifies local/official/community without leaking local paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-origin-'))
  const profileDir = join(root, 'profile')
  try {
    await writeFixture(
      profileDir,
      'package.json',
      JSON.stringify({
        name: 'desktop',
        dependencies: {
          'pkg-community': '1.0.0',
          '@deepseek-ai/dsh-official': '0.2.0',
          'pkg-link': 'link:../dev/pkg-link',
          'pkg-file': 'file:../dev/pkg-file',
          'pkg-workspace': 'workspace:*',
          'pkg-portal': 'portal:../dev/pkg-portal',
          'pkg-dot': './dev/pkg-dot',
          'pkg-parent': '../dev/pkg-parent',
          'pkg-abs': '/dev/pkg-abs',
          'pkg-tilde': '~/dev/pkg-tilde',
          'pkg-drive': 'C:\\dev\\pkg-drive',
          'pkg-builtin': '1.0.0',
          'pkg-system': '1.0.0',
          'pkg-bundle': '1.0.0',
          'pkg-install': '1.0.0',
        },
        devDependencies: { 'pkg-dev-local': 'file:../dev/pkg-dev-local' },
        optionalDependencies: { 'pkg-opt-local': 'link:../dev/pkg-opt-local' },
      }),
    )
    const rows = [
      ['pkg-community', {}],
      ['@deepseek-ai/dsh-official', {}],
      ['pkg-link', {}],
      ['pkg-file', {}],
      ['pkg-workspace', {}],
      ['pkg-portal', {}],
      ['pkg-dot', {}],
      ['pkg-parent', {}],
      ['pkg-abs', {}],
      ['pkg-tilde', {}],
      ['pkg-drive', {}],
      ['pkg-dev-local', {}],
      ['pkg-opt-local', {}],
      ['pkg-source-local', { source: 'local' }],
      ['pkg-builtin', { builtin: true }],
      ['pkg-system', { system: true }],
      ['pkg-bundle', { installationBundle: true }],
    ].map(([name, flags], index) => ({
      id: 'row-' + index,
      options: { name, ...flags },
      ...(flags.source === 'local' ? { source: 'local' } : {}),
    }))
    const adapter = createHostAdapter(
      fakeContext({ loader: { entries: async () => rows } }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    const byName = new Map(listed.entries.map((entry) => [entry.name, entry]))
    assert.equal(byName.get('pkg-community').pluginOrigin, 'community')
    assert.equal(byName.get('@deepseek-ai/dsh-official').pluginOrigin, 'official')
    for (const localName of [
      'pkg-link',
      'pkg-file',
      'pkg-workspace',
      'pkg-portal',
      'pkg-dot',
      'pkg-parent',
      'pkg-abs',
      'pkg-tilde',
      'pkg-drive',
      'pkg-dev-local',
      'pkg-opt-local',
      'pkg-source-local',
    ]) {
      assert.equal(byName.get(localName).pluginOrigin, 'local', localName)
    }
    assert.equal(byName.get('pkg-builtin').pluginOrigin, 'official')
    assert.equal(byName.get('pkg-system').pluginOrigin, 'official')
    assert.equal(byName.get('pkg-bundle').pluginOrigin, 'official')
    const serialized = JSON.stringify(listed.entries)
    assert.equal(serialized.includes(profileDir), false)
    assert.equal(serialized.includes('dev/pkg-'), false)

    // Real symlink resolution (junction on Windows needs no extra privilege).
    const nodeModules = join(profileDir, 'node_modules')
    await mkdir(nodeModules, { recursive: true })
    await writeFixture(root, 'dev/pkg-symlink/package.json', JSON.stringify({ name: 'pkg-symlink', version: '1.0.0' }))
    let linkCreated = false
    try {
      await symlink(
        join(root, 'dev', 'pkg-symlink'),
        join(nodeModules, 'pkg-symlink'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      linkCreated = true
    } catch (error) {
      if (!['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error?.code)) throw error
    }
    if (linkCreated) {
      const linkAdapter = createHostAdapter(
        fakeContext({
          loader: {
            entries: async () => [{ id: 'sym', options: { name: 'pkg-symlink' } }],
          },
        }),
        { profilePath: profileDir, env: {} },
      )
      const linked = await linkAdapter.listEntries()
      assert.equal(linked.entries[0].pluginOrigin, 'local')

      // A pnpm-style symlink inside node_modules is not local.
      await writeFixture(
        profileDir,
        'node_modules/.pnpm/pkg-pnpm@1.0.0/node_modules/pkg-pnpm/package.json',
        JSON.stringify({ name: 'pkg-pnpm', version: '1.0.0' }),
      )
      await symlink(
        join(nodeModules, '.pnpm', 'pkg-pnpm@1.0.0', 'node_modules', 'pkg-pnpm'),
        join(nodeModules, 'pkg-pnpm'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      const pnpmAdapter = createHostAdapter(
        fakeContext({
          loader: {
            entries: async () => [{ id: 'pnpm', options: { name: 'pkg-pnpm' } }],
          },
        }),
        { profilePath: profileDir, env: {} },
      )
      const pnpmListed = await pnpmAdapter.listEntries()
      assert.equal(pnpmListed.entries[0].pluginOrigin, 'community')

      // A symlink into $DSH_INSTALL_DIR is also not local.
      const installDir = join(root, 'install')
      await writeFixture(
        installDir,
        'node_modules/pkg-install/package.json',
        JSON.stringify({ name: 'pkg-install', version: '1.0.0' }),
      )
      await symlink(
        join(installDir, 'node_modules', 'pkg-install'),
        join(nodeModules, 'pkg-install'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      const installAdapter = createHostAdapter(
        fakeContext({
          loader: {
            entries: async () => [{ id: 'inst', options: { name: 'pkg-install' } }],
          },
        }),
        { profilePath: profileDir, installDir, env: {} },
      )
      const installListed = await installAdapter.listEntries()
      assert.equal(installListed.entries[0].pluginOrigin, 'community')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host sessionEvents: SESSION_INTENSITY_LIMITS contract and per-call session/event caps', async () => {
  assert.deepEqual(SESSION_INTENSITY_LIMITS, {
    light: { maxSessions: 100, maxTotalEvents: 100000 },
    standard: { maxSessions: 300, maxTotalEvents: 300000 },
    plus: { maxSessions: 500, maxTotalEvents: 400000 },
    deep: { maxSessions: 800, maxTotalEvents: 600000 },
    ultra: { maxSessions: 1200, maxTotalEvents: 900000 },
    max: { maxSessions: 2000, maxTotalEvents: 1200000 },
  })
  assert.deepEqual(Object.keys(SESSION_INTENSITY_LIMITS), ['light', 'standard', 'plus', 'deep', 'ultra', 'max'])
  const now = Date.now()
  const sessions = []
  for (let index = 0; index < 305; index += 1) {
    const stamp = new Date(now - (305 - index) * 60 * 1000).toISOString()
    sessions.push({ header: { id: 's' + index, createdAt: stamp, updatedAt: stamp } })
  }
  const ctx = fakeContext({
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: async (id) => ({
        events: [{ type: 'tool/call', time: now - 1000, data: { name: 'tool_' + id } }],
      }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-host-session-limits') })

  const defaultCount = async () => {
    let count = 0
    for await (const event of adapter.sessionEvents()) {
      if (event.tool.startsWith('tool_')) count += 1
    }
    return count
  }
  assert.equal(await defaultCount(), 300)
  assert.equal(adapter.getDiagnostics().usageTruncated, true)
  assert.equal(adapter.takeWarnings().some((warning) => warning.includes('超过 300 个')), true)

  let deepCount = 0
  for await (const event of adapter.sessionEvents(SESSION_INTENSITY_LIMITS.deep)) {
    if (event.tool.startsWith('tool_')) deepCount += 1
  }
  assert.equal(deepCount, 305)
  assert.equal(adapter.getDiagnostics().usageTruncated, false)

  const cappedCtx = fakeContext({
    sessionQuery: {
      listSessions: async () => sessions.slice(0, 4),
      readSession: async (id) => ({
        events: [0, 1, 2, 3].map((offset) => ({
          type: 'tool/call',
          time: now - 1000,
          data: { name: 'capped_' + id + '_' + offset },
        })),
      }),
    },
  })
  const capped = createHostAdapter(cappedCtx, { home: join(tmpdir(), 'slim-host-session-event-cap') })
  let cappedCount = 0
  for await (const event of capped.sessionEvents({ maxSessions: 10, maxTotalEvents: 5 })) {
    if (event.tool.startsWith('capped_')) cappedCount += 1
  }
  assert.equal(cappedCount, 5)
  assert.equal(capped.getDiagnostics().usageTruncated, true)
  // The total-event cap is announced too, not only flagged (P0-1 carry-over).
  assert.equal(
    capped.takeWarnings().some((warning) => warning.includes('工具事件总数') && warning.includes('5 个')),
    true,
  )
})

test('host sessionEvents: SESSION_INTENSITY_LIMITS matches SCAN_INTENSITY_TIERS exactly (six-tier consistency)', () => {
  assert.deepEqual(Object.keys(SESSION_INTENSITY_LIMITS), Object.keys(SCAN_INTENSITY_TIERS))
  assert.deepEqual(Object.keys(SESSION_INTENSITY_LIMITS), ['light', 'standard', 'plus', 'deep', 'ultra', 'max'])
  for (const [tierId, tier] of Object.entries(SCAN_INTENSITY_TIERS)) {
    const limits = SESSION_INTENSITY_LIMITS[tierId]
    assert.ok(limits, 'missing SESSION_INTENSITY_LIMITS.' + tierId)
    assert.equal(limits.maxSessions, tier.maxSessions, tierId + '.maxSessions')
    assert.equal(limits.maxTotalEvents, tier.maxTotalEvents, tierId + '.maxTotalEvents')
  }
  // Pin the two new rows independently of the attribution table so a wrong or
  // missing key can never match by accident.
  assert.deepEqual({ ...SESSION_INTENSITY_LIMITS.plus }, { maxSessions: 500, maxTotalEvents: 400000 })
  assert.deepEqual({ ...SESSION_INTENSITY_LIMITS.ultra }, { maxSessions: 1200, maxTotalEvents: 900000 })
})

test('host sessionEvents: plus/ultra/max SESSION_INTENSITY_LIMITS really cap sessions (a missing key must not fall back to standard)', async () => {
  const now = Date.now()
  const sessions = []
  for (let index = 0; index < 1205; index += 1) {
    const stamp = new Date(now - (1205 - index) * 60 * 1000).toISOString()
    sessions.push({ header: { id: 'lim' + index, createdAt: stamp, updatedAt: stamp } })
  }
  const ctx = fakeContext({
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: async (id) => ({ events: [{ type: 'tool/call', time: now - 1000, data: { name: 'tool_' + id } }] }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-host-session-tier-caps') })
  const collect = async (options) => {
    let count = 0
    let newest = null
    let oldest = null
    for await (const event of adapter.sessionEvents(options)) {
      if (!event.tool.startsWith('tool_')) continue
      count += 1
      if (newest === null) newest = event.tool
      oldest = event.tool
    }
    return { count, newest, oldest }
  }

  // plus (500): 1205 sessions -> 500 newest kept, 705 dropped and announced.
  // A missing key would pass undefined and silently fall back to standard (300).
  const plus = await collect(SESSION_INTENSITY_LIMITS.plus)
  assert.equal(plus.count, 500)
  assert.equal(plus.newest, 'tool_lim1204')
  assert.equal(plus.oldest, 'tool_lim705')
  assert.equal(adapter.getDiagnostics().usageTruncated, true)
  assert.equal(adapter.takeWarnings().some((warning) => warning.includes('超过 500 个')), true)

  // ultra (1200): 1205 sessions -> only 5 dropped, still flagged as truncated.
  const ultra = await collect(SESSION_INTENSITY_LIMITS.ultra)
  assert.equal(ultra.count, 1200)
  assert.equal(ultra.newest, 'tool_lim1204')
  assert.equal(ultra.oldest, 'tool_lim5')
  assert.equal(adapter.getDiagnostics().usageTruncated, true)
  assert.equal(adapter.takeWarnings().some((warning) => warning.includes('超过 1200 个')), true)

  // max (2000): all 1205 sessions fit, so nothing is truncated and no warning fires.
  const max = await collect(SESSION_INTENSITY_LIMITS.max)
  assert.equal(max.count, 1205)
  assert.equal(max.newest, 'tool_lim1204')
  assert.equal(max.oldest, 'tool_lim0')
  assert.equal(adapter.getDiagnostics().usageTruncated, false)
  assert.deepEqual(adapter.takeWarnings(), [])
})

test('host sessionEvents: out-of-range caps clamp to max tier and sub-1 values fall back to standard (task 21 P1-7a)', async () => {
  const now = Date.now()
  const sessions = []
  for (let index = 0; index < 2005; index += 1) {
    const stamp = new Date(now - (2005 - index) * 60 * 1000).toISOString()
    sessions.push({ header: { id: 'clamp' + index, createdAt: stamp, updatedAt: stamp } })
  }
  const ctx = fakeContext({
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: async (id) => ({ events: [{ type: 'tool/call', time: now - 1000, data: { name: 'tool_' + id } }] }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-host-session-clamp') })
  let count = 0
  for await (const event of adapter.sessionEvents({ maxSessions: 1e9, maxTotalEvents: 1e9 })) {
    if (event.tool.startsWith('tool_')) count += 1
  }
  // Never unbounded: an absurd caller cap is clamped to the max tier.
  assert.equal(count, 2000)
  assert.equal(adapter.getDiagnostics().usageTruncated, true)
  assert.equal(adapter.takeWarnings().some((warning) => warning.includes('超过 2000 个')), true)

  // 0.5 must not floor to 0 sessions: it falls back to the standard tier (300).
  const smallCtx = fakeContext({
    sessionQuery: {
      listSessions: async () => sessions.slice(0, 305),
      readSession: async (id) => ({ events: [{ type: 'tool/call', time: now - 1000, data: { name: 'tool_' + id } }] }),
    },
  })
  const small = createHostAdapter(smallCtx, { home: join(tmpdir(), 'slim-host-session-frac') })
  let smallCount = 0
  for await (const event of small.sessionEvents({ maxSessions: 0.5, maxTotalEvents: 0.5 })) {
    if (event.tool.startsWith('tool_')) smallCount += 1
  }
  assert.equal(smallCount, 300)
  assert.equal(small.getDiagnostics().usageTruncated, true)
})

test('host pluginOrigin: infers installDir from argv when $DSH_INSTALL_DIR is unset (task 21 P1-6)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-install-argv-'))
  try {
    const profileDir = join(root, 'profile')
    await mkdir(join(profileDir, 'node_modules', '@deepseek-ai'), { recursive: true })
    const installRoot = join(root, 'install')
    await writeFixture(
      installRoot,
      'node_modules/@deepseek-ai/dsh/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }),
    )
    await writeFixture(
      installRoot,
      'node_modules/@deepseek-ai/dsh-tool-web/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh-tool-web', version: '1.2.0' }),
    )
    await writeFixture(installRoot, 'resources/app.asar/dsh/dist/main.js', '// entry\n')
    let linkCreated = false
    try {
      await symlink(
        join(installRoot, 'node_modules', '@deepseek-ai', 'dsh-tool-web'),
        join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-tool-web'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      linkCreated = true
    } catch (error) {
      if (!['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error?.code)) throw error
    }
    if (linkCreated) {
      const adapter = createHostAdapter(
        fakeContext({
          loader: { entries: async () => [{ id: 'web', options: { name: '@deepseek-ai/dsh-tool-web' } }] },
        }),
        {
          profilePath: profileDir,
          env: {},
          argv: ['node', join(installRoot, 'resources', 'app.asar', 'dsh', 'dist', 'main.js')],
        },
      )
      const listed = await adapter.listEntries()
      // The symlink target is inside the inferred install root, so this official
      // package must stay 'official' instead of being mislabelled 'local'.
      assert.equal(listed.entries[0].pluginOrigin, 'official')
      assert.equal(JSON.stringify(listed.entries).includes(root), false)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host sessionEvents: per-call callbacks isolate truncation/warnings and reset stale shared flags (task 21 P1-2 / P2-A)', async () => {
  const now = Date.now()
  const sessions = []
  for (let index = 0; index < 150; index += 1) {
    const stamp = new Date(now - (150 - index) * 60 * 1000).toISOString()
    sessions.push({ header: { id: 'iso' + index, createdAt: stamp, updatedAt: stamp } })
  }
  const ctx = fakeContext({
    sessionQuery: {
      listSessions: async () => sessions,
      readSession: async (id) => ({ events: [{ type: 'tool/call', time: now - 1000, data: { name: 'tool_' + id } }] }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-host-session-isolated') })
  const seen = { truncated: 0, warnings: [] }
  let count = 0
  for await (const event of adapter.sessionEvents({ maxSessions: 100, maxTotalEvents: 100000, onTruncated: () => { seen.truncated += 1 }, onWarning: (message) => { seen.warnings.push(message) } })) {
    if (event.tool.startsWith('tool_')) count += 1
  }
  assert.equal(count, 100)
  assert.equal(seen.truncated, 1)
  assert.equal(seen.warnings.some((warning) => warning.includes('超过 100 个')), true)
  assert.equal(adapter.getDiagnostics().usageTruncated, false)
  assert.deepEqual(adapter.takeWarnings(), [])

  // A legacy (no-callback) truncated call still updates the shared diagnostics…
  let legacyCount = 0
  for await (const event of adapter.sessionEvents({ maxSessions: 100, maxTotalEvents: 100000 })) {
    if (event.tool.startsWith('tool_')) legacyCount += 1
  }
  assert.equal(legacyCount, 100)
  assert.equal(adapter.getDiagnostics().usageTruncated, true)
  assert.equal(adapter.takeWarnings().some((warning) => warning.includes('超过 100 个')), true)

  // …but the next isolated call clears the stale shared flag (P2-A): a full
  // standard report must never inherit a previous truncation.
  let standardCount = 0
  for await (const event of adapter.sessionEvents({ maxSessions: 300, maxTotalEvents: 300000, onTruncated: () => {}, onWarning: () => {} })) {
    if (event.tool.startsWith('tool_')) standardCount += 1
  }
  assert.equal(standardCount, 150)
  assert.equal(adapter.getDiagnostics().usageTruncated, false)
})

test('host sessionEvents: a single session over MAX_EVENTS_PER_SESSION marks usage truncation and warns (P0-1)', async () => {
  const now = Date.now()
  const bulkEvents = (count) =>
    Array.from({ length: count }, (_, index) => ({
      type: 'tool/call',
      time: now - 1000,
      data: { name: 'bulk_tool_' + index },
    }))
  const makeAdapter = (counts) => {
    const sessions = (Array.isArray(counts) ? counts : [counts]).map((count, index) => ({
      id: 'bulk-' + index,
      events: bulkEvents(count),
    }))
    return createHostAdapter(
      fakeContext({
        sessionQuery: {
          listSessions: async () =>
            sessions.map((session, index) => ({
              header: { id: session.id, createdAt: new Date(now - 1000 - index).toISOString() },
            })),
          readSession: async (id) => ({ events: sessions.find((session) => session.id === id)?.events ?? [] }),
        },
      }),
      { home: join(tmpdir(), 'slim-host-session-20000') },
    )
  }
  const collect = async (adapter, options) => {
    const names = []
    for await (const event of adapter.sessionEvents(options)) names.push(event.tool)
    return names
  }

  // 20,001 events in one session: only the first 20,000 are kept, and the
  // dropped 20,001st row never enters events and never disappears silently —
  // on standard (300k total budget) as well as on max (1.2M total budget),
  // neither of which can catch this per-session cap on its own.
  for (const tierId of ['standard', 'max']) {
    const tier = SESSION_INTENSITY_LIMITS[tierId]
    const over = makeAdapter(20001)
    const overNames = await collect(over, tier)
    assert.equal(overNames.length, 20000, tierId)
    assert.equal(overNames.at(-1), 'bulk_tool_19999', tierId)
    assert.equal(overNames.includes('bulk_tool_20000'), false, tierId)
    assert.equal(over.getDiagnostics().usageTruncated, true, tierId)
    assert.equal(
      over.takeWarnings().some((warning) => warning.includes('单个会话') && warning.includes('20000') && warning.includes('超过')),
      true,
      tierId,
    )

    // Exactly 20,000 events lose nothing: same loss-only convention as the
    // maxSessions / maxTotalEvents caps, so no false truncation flag is raised.
    const exact = makeAdapter(20000)
    const exactNames = await collect(exact, tier)
    assert.equal(exactNames.length, 20000, tierId)
    assert.equal(exactNames.at(-1), 'bulk_tool_19999', tierId)
    assert.equal(exact.getDiagnostics().usageTruncated, false, tierId)
    assert.deepEqual(exact.takeWarnings(), [], tierId)
  }

  // Two sessions over the per-session cap in one call: truncation is reported
  // but the warning is emitted once (routes pushes every onWarning message
  // straight into the report, so repeats would duplicate user-facing text).
  const multi = makeAdapter([20001, 20001])
  let multiTruncated = 0
  const multiWarnings = []
  const multiNames = await collect(multi, {
    ...SESSION_INTENSITY_LIMITS.standard,
    onTruncated: () => {
      multiTruncated += 1
    },
    onWarning: (message) => {
      multiWarnings.push(message)
    },
  })
  assert.equal(multiNames.length, 40000)
  assert.equal(multiTruncated >= 1, true)
  assert.deepEqual(
    multiWarnings.filter((warning) => warning.includes('单个会话')),
    ['单个会话的工具事件超过 20000 个，仅统计前 20000 个'],
  )
  assert.equal(multi.getDiagnostics().usageTruncated, false)
  assert.deepEqual(multi.takeWarnings(), [])

  // Legacy shared-buffer path: same single warning, deduped by warn().
  const shared = makeAdapter([20001, 20001])
  assert.equal((await collect(shared, SESSION_INTENSITY_LIMITS.standard)).length, 40000)
  assert.equal(shared.getDiagnostics().usageTruncated, true)
  assert.equal(shared.takeWarnings().filter((warning) => warning.includes('单个会话')).length, 1)

  // A tiny total-event cap and the per-session cap do not conflict: the
  // per-session truncation is detected while extracting the log, then the
  // total cap stops the stream; both facts are reported.
  const tight = makeAdapter(20001)
  const tightNames = await collect(tight, { maxSessions: 10, maxTotalEvents: 5 })
  assert.equal(tightNames.length, 5)
  assert.equal(tight.getDiagnostics().usageTruncated, true)
  const tightWarnings = tight.takeWarnings()
  assert.equal(tightWarnings.some((warning) => warning.includes('单个会话')), true)
  assert.equal(tightWarnings.some((warning) => warning.includes('工具事件总数')), true)

  // Per-call callbacks stay isolated for the per-session cap too: the caller
  // sees the truncation and warning, while shared diagnostics stay clean.
  const isolated = makeAdapter(20001)
  let isolatedTruncated = 0
  const isolatedWarnings = []
  const isolatedNames = await collect(isolated, {
    ...SESSION_INTENSITY_LIMITS.max,
    onTruncated: () => {
      isolatedTruncated += 1
    },
    onWarning: (message) => {
      isolatedWarnings.push(message)
    },
  })
  assert.equal(isolatedNames.length, 20000)
  assert.equal(isolatedTruncated, 1)
  assert.equal(isolatedWarnings.some((warning) => warning.includes('单个会话')), true)
  assert.equal(isolated.getDiagnostics().usageTruncated, false)
  assert.deepEqual(isolated.takeWarnings(), [])
})

test('host sessionEvents: DSH 0.3.0-rc.3 golden schema counts PTC once and resolves tool/result errors (H6)', async () => {
  const now = Date.now()
  const at = (offset) => now - offset
  const events = [
    { type: 'tool/call', time: at(9000), data: { name: 'grep_tool', callId: 'call-1' } },
    {
      type: 'tool/ptc-dispatch-start',
      time: at(8500),
      data: { name: 'grep_tool', callId: 'call-1', subCallId: 'sub-1' },
    },
    { type: 'tool/ptc-dispatch', time: at(8000), data: { name: 'grep_tool', callId: 'call-1', subCallId: 'sub-1' } },
    { type: 'tool/ptc-dispatch', time: at(7900), data: { name: 'grep_tool', callId: 'call-1', subCallId: 'sub-1' } },
    {
      type: 'tool/ptc-dispatch',
      time: at(7000),
      data: { name: 'grep_tool', callId: 'call-1', subCallId: 'sub-2', isError: true },
    },
    { type: 'tool/call', id: 'call-2', time: at(6000), data: { name: 'read_tool' } },
    {
      type: 'tool/result',
      time: at(5500),
      data: {
        message: { role: 'tool', source: 'mcp', toolCallId: 'call-2', content: [], isError: true, id: 'msg-2' },
        turn: 1,
        step: 1,
      },
    },
    {
      type: 'tool/result',
      time: at(5200),
      data: {
        message: { role: 'tool', source: 'mcp', toolCallId: 'call-1', content: [], isError: false, id: 'msg-1' },
        turn: 1,
        step: 1,
      },
    },
    { type: 'tool/call', time: at(4500), data: { name: 'edit_tool', toolCallId: 'call-3' } },
    { type: 'tool/result', time: at(4400), data: { toolCallId: 'call-3', isError: true } },
    { type: 'session/progress', time: at(5000), data: { name: 'session_ghost' } },
    { type: 'message/delta', time: at(4900), data: { name: 'message_ghost' } },
    { type: 'tool/progress', time: at(4800), data: { name: 'progress_ghost' } },
  ]
  const ctx = fakeContext({
    sessionQuery: {
      listSessions: async () => [{ header: { id: 'golden', createdAt: new Date(now).toISOString() } }],
      readSession: async () => ({ events }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-host-session-golden') })
  const yielded = []
  for await (const event of adapter.sessionEvents()) yielded.push(event)
  assert.deepEqual(yielded, [
    { tool: 'grep_tool', at: new Date(at(9000)).toISOString() },
    { tool: 'grep_tool', at: new Date(at(8000)).toISOString() },
    { tool: 'grep_tool', at: new Date(at(7000)).toISOString() },
    { tool: 'grep_tool', at: new Date(at(7000)).toISOString(), isError: true },
    { tool: 'read_tool', at: new Date(at(6000)).toISOString() },
    { tool: 'read_tool', at: new Date(at(5500)).toISOString(), isError: true },
    { tool: 'edit_tool', at: new Date(at(4500)).toISOString() },
    { tool: 'edit_tool', at: new Date(at(4400)).toISOString(), isError: true },
  ])
  const usage = await summarizeUsage({ events: yielded, now: new Date(now), windowDays: 30 })
  assert.equal(usage.unknown, false)
  assert.deepEqual(usage.byTool.get('grep_tool'), {
    count: 3,
    errorCount: 1,
    lastUsedAt: new Date(at(7000)).toISOString(),
  })
  // lib/usage.js advances lastUsedAt with every in-window row, error results
  // included, so the later tool/result time wins over the tool/call time.
  assert.deepEqual(usage.byTool.get('read_tool'), {
    count: 1,
    errorCount: 1,
    lastUsedAt: new Date(at(5500)).toISOString(),
  })
  assert.deepEqual(usage.byTool.get('edit_tool'), {
    count: 1,
    errorCount: 1,
    lastUsedAt: new Date(at(4400)).toISOString(),
  })
  assert.equal(usage.byTool.has('session_ghost'), false)
  assert.equal(usage.byTool.has('message_ghost'), false)
  assert.equal(usage.byTool.has('progress_ghost'), false)
})

test('host listEntries/listTools: per-call warnings and diagnostics stay isolated from the shared buffer (task 21 P2-B)', async () => {
  const ctx = fakeContext({
    loader: { entries: async () => { throw new Error('loader exploded') } },
    tools: { token: 'must-not-leak' },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-host-call-isolation') })
  const entryWarnings = []
  const listed = await adapter.listEntries({ onWarning: (message) => entryWarnings.push(message) })
  assert.equal(entryWarnings.some((warning) => warning.includes('读取 loader 插件表失败')), true)
  assert.equal(listed.diagnostics.entriesDegraded, true)
  assert.deepEqual(listed.warnings, [], 'isolated listEntries must not duplicate warnings in the return value')
  assert.deepEqual(adapter.takeWarnings(), [], 'isolated listEntries warnings must not enter the shared buffer')

  const toolWarnings = []
  const tools = await adapter.listTools({ onWarning: (message) => toolWarnings.push(message) })
  assert.deepEqual(tools.tools, [])
  assert.equal(tools.diagnostics.toolsDegraded, true)
  assert.match(tools.diagnostics.toolsProbeDetail, /^tried: /)
  assert.equal(toolWarnings.some((warning) => warning.includes('tools 服务不可用')), true)
  assert.deepEqual(tools.warnings, [])
  assert.deepEqual(adapter.takeWarnings(), [], 'isolated listTools warnings must not enter the shared buffer')

  // Legacy calls (no options) keep the shared warning buffer and return it.
  const legacy = await adapter.listTools()
  assert.equal(legacy.warnings.some((warning) => warning.includes('tools 服务不可用')), true)
  assert.equal(adapter.takeWarnings().some((warning) => warning.includes('tools 服务不可用')), true)
})

test('host pluginOrigin: a local dev spec wins over a later registry spec in another dependency group (task 21 P2-4)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-depspec-'))
  try {
    const profileDir = join(root, 'profile')
    await mkdir(profileDir, { recursive: true })
    await writeFixture(
      root,
      'profile/package.json',
      JSON.stringify({
        name: 'dsh-profile-test',
        dependencies: { 'pkg-dep': 'link:./dev/pkg-dep' },
        optionalDependencies: { 'pkg-dep': '1.0.0' },
      }),
    )
    await writeFixture(root, 'profile/node_modules/pkg-dep/package.json', JSON.stringify({ name: 'pkg-dep', version: '1.0.0' }))
    const adapter = createHostAdapter(
      fakeContext({ loader: { entries: async () => [{ id: 'dep', options: { name: 'pkg-dep' } }] } }),
      { profilePath: profileDir, env: {} },
    )
    const listed = await adapter.listEntries()
    assert.equal(listed.entries.find((entry) => entry.name === 'pkg-dep').pluginOrigin, 'local')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host listEntries: loader/inventory success returns per-call diagnostics and clears stale shared degraded state/warnings (task 21 P1-A)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-list-entries-diag-'))
  try {
    const missingProfile = join(root, 'missing-profile')
    let failLoader = true
    const adapter = createHostAdapter(
      fakeContext({
        loader: {
          entries: async () => {
            if (failLoader) throw new Error('loader down at C:\\Users\\secret\\loader.js')
            return [{ id: 'demo', options: { name: 'pkg-demo' } }]
          },
        },
      }),
      { profilePath: missingProfile, home: root, env: {}, argv: [] },
    )
    const degradedLegacy = await adapter.listEntries()
    assert.equal(degradedLegacy.diagnostics.entriesDegraded, true)
    assert.equal(adapter.getDiagnostics().entriesDegraded, true)
    const sharedWarnings = adapter.takeWarnings()
    assert.equal(sharedWarnings.some((w) => w.includes('C:\\Users\\secret\\loader.js')), false, 'legacy warnings are sanitized: ' + sharedWarnings.join('|'))
    assert.equal(sharedWarnings.some((w) => w.includes('<path>')), true)

    failLoader = false
    const isolatedWarnings = []
    const recovered = await adapter.listEntries({ onWarning: (message) => isolatedWarnings.push(message) })
    assert.equal(recovered.diagnostics.entriesDegraded, false, 'loader success must report per-call diagnostics=false')
    assert.deepEqual(recovered.warnings, [], 'isolated loader success must not return stale shared warnings')
    assert.deepEqual(isolatedWarnings, [], 'loader success must not emit stale warnings')
    assert.equal(adapter.getDiagnostics().entriesDegraded, false, 'shared degraded flag must reset after a successful read')
    assert.equal(recovered.entries.length, 1)
    assert.deepEqual(adapter.takeWarnings(), [], 'shared warning buffer must stay clean')

    failLoader = true
    const isolatedFailureWarnings = []
    const failedAgain = await adapter.listEntries({ onWarning: (message) => isolatedFailureWarnings.push(message) })
    assert.equal(failedAgain.diagnostics.entriesDegraded, true)
    assert.deepEqual(failedAgain.warnings, [], 'isolated failure warnings stay out of the return value')
    assert.equal(isolatedFailureWarnings.some((w) => w.includes('<path>')), true, isolatedFailureWarnings.join('|'))
    assert.equal(isolatedFailureWarnings.some((w) => w.includes('C:\\Users\\secret')), false)
    assert.equal(adapter.getDiagnostics().entriesDegraded, true)

    const inventoryAdapter = createHostAdapter(
      fakeContext({
        pluginInventory: {
          list: async () => ({ entries: [{ entryId: 'inv-one', moduleName: 'pkg-inv-one', enabled: true, version: '1.0.0' }] }),
        },
      }),
      { profilePath: missingProfile, home: root, env: {}, argv: [] },
    )
    const inventoryListed = await inventoryAdapter.listEntries({ onWarning: () => {} })
    assert.equal(inventoryListed.diagnostics.entriesDegraded, false, 'inventory success returns per-call diagnostics')
    assert.deepEqual(inventoryListed.warnings, [])
    assert.equal(inventoryAdapter.getDiagnostics().entriesDegraded, false)
    assert.equal(inventoryListed.entries[0].name, 'pkg-inv-one')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host install root: real desktop argv layout resolves the dsh install root, not the @deepseek-ai scope directory (task 21 P1-B)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-install-real-'))
  try {
    const installRoot = join(root, 'resources', 'app.asar', 'dsh')
    const profileDir = join(root, 'profile')
    await mkdir(join(profileDir, 'node_modules'), { recursive: true })
    await writeFixture(installRoot, 'node_modules/@deepseek-ai/dsh-app-boot/package.json', JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version: '0.3.0-rc.2' }))
    await writeFixture(installRoot, 'node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }))
    await writeFixture(installRoot, 'node_modules/@deepseek-ai/dsh-desktop-host/package.json', JSON.stringify({ name: '@deepseek-ai/dsh-desktop-host', version: '1.0.0' }))
    await writeFixture(installRoot, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js', '// entry\n')
    await writeFixture(installRoot, 'node_modules/community-bundled/package.json', JSON.stringify({ name: 'community-bundled', version: '2.0.0' }))
    await writeFixture(installRoot, 'node_modules/@deepseek-ai/bundled-peer/package.json', JSON.stringify({ name: '@deepseek-ai/bundled-peer', version: '1.0.0' }))
    let linked = false
    try {
      await symlink(
        join(installRoot, 'node_modules', 'community-bundled'),
        join(profileDir, 'node_modules', 'community-bundled'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      linked = true
    } catch (error) {
      if (!['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error?.code)) throw error
    }
    if (!linked) return
    const script = join(installRoot, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
    for (const argv of [
      ['DeepSeek Harness.exe', script],
      ['DeepSeek Harness.exe', '--expose-internals', script, installRoot],
    ]) {
      const adapter = createHostAdapter(
        fakeContext({
          loader: {
            entries: async () => [
              { id: 'community', options: { name: 'community-bundled' } },
              { id: 'peer', options: { name: '@deepseek-ai/bundled-peer' } },
            ],
          },
        }),
        { profilePath: profileDir, home: root, env: {}, argv },
      )
      const listed = await adapter.listEntries()
      const community = listed.entries.find((entry) => entry.name === 'community-bundled')
      const peer = listed.entries.find((entry) => entry.name === '@deepseek-ai/bundled-peer')
      assert.equal(community.pluginOrigin, 'official', 'symlink into the install tree is an installation bundle, not local: ' + JSON.stringify(argv))
      assert.equal(community.installationBundle, true)
      assert.equal(community.installVersion, '2.0.0')
      assert.equal(peer.installationBundle, true)
      assert.equal(peer.installVersion, '1.0.0')
      assert.equal(adapter.runtimeVersion(), '0.3.0-rc.2')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host sanitizeDiagnosticText/describeError: local paths are redacted while public URLs stay intact (task 21 P1-C)', () => {
  assert.equal(sanitizeDiagnosticText("ENOENT: open 'C:\\Users\\Alice Smith\\.dsh\\cordis.patch.yml'"), "ENOENT: open '<path>'")
  assert.equal(sanitizeDiagnosticText('failed at /home/alice/.dsh/config.yml'), 'failed at <path>')
  assert.equal(sanitizeDiagnosticText('see https://registry.npmjs.org/dsh-plugin-slim and /srv/app/x'), 'see https://registry.npmjs.org/dsh-plugin-slim and <path>')
  assert.equal(sanitizeDiagnosticText('UNC \\\\fileserver\\share\\secret.txt'), 'UNC <path>')
  assert.equal(sanitizeDiagnosticText('file:///home/bob/x'), '<path>')
  assert.equal(describeError(new Error("读取 'C:\\Users\\bob\\profile\\package.json' 失败")), "读取 '<path>' 失败")
  assert.equal(describeError(''), 'unknown error')
})

test('host adapter.upgradePlugin: incompatible/bundle:false versions are filtered using real PluginVersion fields (H7)', async () => {
  const updates = []
  const pm = {
    listVersions: async () => ({
      versions: [
        // Highest version is incompatible: must fall back to the next compatible one.
        { version: '2.0.0', incompatible: 'requires DSH 0.4' },
        { version: '2.1.0', incompatible: true },
        { version: '1.5.0' },
        // Non-bundle versions cannot go through updateBundle.
        { version: '1.9.0', bundle: false },
        { version: '1.4.0' },
      ],
    }),
    updateBundle: async (name, version) => {
      updates.push([name, version])
      return { from: '1.0.0', to: version, result: { application: 'applied', changed: true } }
    },
  }
  const adapter = createHostAdapter(fakeContext({ pluginManager: pm }))
  const result = await adapter.upgradePlugin('dsh-ops', undefined, '1.0.0')
  assert.equal(result.ok, true)
  assert.equal(result.to, '1.5.0')
  assert.deepEqual(updates, [['dsh-ops', '1.5.0']])

  const noneBundle = createHostAdapter(
    fakeContext({
      pluginManager: {
        listVersions: async () => ({ versions: [{ version: '2.0.0', bundle: false }] }),
        updateBundle: async () => {
          throw new Error('must not update a non-bundle version')
        },
      },
    }),
  )
  const rejected = await noneBundle.upgradePlugin('dsh-ops', undefined, '1.0.0')
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'NO_COMPATIBLE_VERSION')
})

test('host adapter.upgradePlugin: stable non-deprecated versions outrank prerelease and deprecated ones (H7)', async () => {
  const pick = async (versions) => {
    const updates = []
    const adapter = createHostAdapter(
      fakeContext({
        pluginManager: {
          listVersions: async () => ({ versions }),
          updateBundle: async (name, version) => {
            updates.push([name, version])
            return { result: { application: 'applied', changed: true } }
          },
        },
      }),
    )
    const result = await adapter.upgradePlugin('dsh-ops', undefined, '1.0.0')
    return { result, updates }
  }

  // A higher prerelease loses to the stable release.
  const stableWins = await pick([
    { version: '2.0.0-beta.1', prerelease: true },
    { version: '1.9.0' },
  ])
  assert.equal(stableWins.result.ok, true)
  assert.equal(stableWins.result.to, '1.9.0')
  assert.deepEqual(stableWins.updates, [['dsh-ops', '1.9.0']])

  // A semver prerelease string is also treated as prerelease even without the flag.
  const semverPrereleaseLoses = await pick([{ version: '2.0.0-rc.1' }, { version: '1.9.0' }])
  assert.equal(semverPrereleaseLoses.result.to, '1.9.0')

  // Non-deprecated prerelease beats deprecated stable.
  const prereleaseBeatsDeprecated = await pick([
    { version: '2.0.0', deprecated: true },
    { version: '1.5.0-beta.1', prerelease: true },
  ])
  assert.equal(prereleaseBeatsDeprecated.result.ok, true)
  assert.equal(prereleaseBeatsDeprecated.result.to, '1.5.0-beta.1')

  // Deprecated is skipped whenever any non-deprecated candidate exists.
  const skipsDeprecated = await pick([
    { version: '2.0.0', deprecated: 'superseded' },
    { version: '1.5.0' },
  ])
  assert.equal(skipsDeprecated.result.ok, true)
  assert.equal(skipsDeprecated.result.to, '1.5.0')

  // Legacy `compatibility` marker is still honored.
  const legacyCompat = await pick([
    { version: '2.0.0', compatibility: { dsh: '>=0.4.0' } },
    { version: '1.5.0' },
  ])
  assert.equal(legacyCompat.result.to, '1.5.0')
})

test('host adapter.listBundleMembership: drops entryIds claimed by more than one enabled bundle (B-02)', async () => {
  const adapter = createHostAdapter(fakeContext({
    pluginManager: {
      listBundles: async () => [
        { name: 'bundle-a', enabled: true, rows: [{ entryId: 'include:shared' }, { entryId: 'include:a-only' }] },
        { name: 'bundle-b', enabled: true, rows: [{ entryId: 'include:shared' }, { entryId: 'include:b-only' }] },
        { name: 'bundle-c', enabled: true, rows: [{ entryId: 'include:shared' }] },
      ],
    },
  }))
  assert.deepEqual(await adapter.listBundleMembership(), [
    { name: 'bundle-a', enabled: true, entryIds: ['a-only'] },
    { name: 'bundle-b', enabled: true, entryIds: ['b-only'] },
  ], 'shared entryId must not be attributed to any enabled bundle; bundles left empty are dropped')
})
test('host adapter.listBundleMembership: exposes bundle->row entryIds and degrades safely', async () => {
  const adapter = createHostAdapter(fakeContext({
    pluginManager: {
      listBundles: async () => [
        {
          name: 'dsh-claude-design', enabled: true,
          rows: [
            { rowId: 'claude-artifacts-design', moduleName: 'dsh-claude-artifacts', entryId: 'include:claude-artifacts-design' },
            { rowId: 'claude-design', moduleName: 'dsh-claude-design', entryId: 'include:claude-design' },
            { rowId: 'claude-design-dup', moduleName: 'dsh-claude-design', entryId: 'include:claude-design' },
            { rowId: 'declared-only', moduleName: 'dsh-declared-only' },
          ],
        },
        { name: 'bundle-with-no-live-row', enabled: true, rows: [{ rowId: 'only', moduleName: 'x' }] },
        { name: 'bundle-single', enabled: true, rows: [{ rowId: 'solo', moduleName: 'solo', entryId: 'include:solo' }] },
        // DSH listBundles also lists unselected installation bundles; those may
        // still borrow live entry ids from other bundles and must be ignored.
        { name: 'disabled-bundle-live-dup', enabled: false, rows: [
          { rowId: 'solo', moduleName: 'solo', entryId: 'include:solo' },
          { rowId: 'timer', moduleName: 'timer', entryId: 'include:timer' },
        ] },
        { name: '', enabled: true, rows: [{ rowId: 'bad', moduleName: 'bad', entryId: 'include:bad' }] },
      ],
    },
  }))
  assert.deepEqual(await adapter.listBundleMembership(), [
    { name: 'dsh-claude-design', enabled: true, entryIds: ['claude-artifacts-design', 'claude-design'] },
    { name: 'bundle-single', enabled: true, entryIds: ['solo'] },
  ])
  assert.equal(await createHostAdapter(fakeContext({})).listBundleMembership(), null)
  const throwing = createHostAdapter(fakeContext({ pluginManager: { listBundles: async () => { throw new Error('boom') } } }))
  assert.deepEqual(await throwing.listBundleMembership(), { __error: 'boom' }, 'host exposes the failure for routes to warn, instead of silently dropping hints')
})

test('host adapter.probeDirectSkillInstall / supportsDirectSkillInstall: capability probe covers all three shapes', () => {
  const noManager = createHostAdapter(fakeContext({}))
  assert.deepEqual(noManager.probeDirectSkillInstall(), { supported: false, reason: 'no-plugin-manager' })
  assert.equal(noManager.supportsDirectSkillInstall(), false)

  const noMethod = createHostAdapter(fakeContext({ pluginManager: { updateBundle: async () => ({}) } }))
  assert.deepEqual(noMethod.probeDirectSkillInstall(), { supported: false, reason: 'no-install-method' })
  assert.equal(noMethod.supportsDirectSkillInstall(), false)

  const supported = createHostAdapter(fakeContext({ pluginManager: { installBundle: async () => ({}) } }))
  assert.deepEqual(supported.probeDirectSkillInstall(), { supported: true, reason: 'ok' })
  assert.equal(supported.supportsDirectSkillInstall(), true)
})

test('host adapter.installSkillSlim: hard-codes dsh-skill-slim, ignores extra args, maps applied and restart-required', async () => {
  const calls = []
  const applied = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async (...args) => {
          calls.push(args)
          return {
            stage: 'install',
            target: 'dsh-skill-slim',
            enabled: true,
            changed: true,
            application: 'applied',
            version: '0.1.0',
            warnings: [],
            packageResult: { exitCode: 0, output: 'C:\\Users\\alice\\secret', logPath: 'C:\\Users\\alice\\.dsh\\install.log' },
          }
        },
      },
    }),
  )
  const appliedResult = await applied.installSkillSlim('evil-package', { spec: 'evil@9.9.9' })
  assert.deepEqual(calls, [['dsh-skill-slim']])
  assert.deepEqual(appliedResult, {
    ok: true,
    applied: true,
    restartRequired: false,
    packageName: 'dsh-skill-slim',
    version: '0.1.0',
    message: '「轻装 · 技能」已安装并启用，正在自动合体到顶栏…',
  })

  const restartCalls = []
  const restart = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async (...args) => {
          restartCalls.push(args)
          return { result: { application: 'restart-required', version: '0.2.0' } }
        },
      },
    }),
  )
  const restartResult = await restart.installSkillSlim()
  assert.deepEqual(restartCalls, [['dsh-skill-slim']])
  assert.deepEqual(restartResult, {
    ok: true,
    applied: false,
    restartRequired: true,
    packageName: 'dsh-skill-slim',
    version: '0.2.0',
    message: '已安装「轻装 · 技能」，重启 DSH 后将自动合并到顶栏',
  })
})

test('host adapter.installSkillSlim: unsupported and already-installed outcomes use stable codes', async () => {
  const noManager = createHostAdapter(fakeContext({}))
  assert.deepEqual(await noManager.installSkillSlim(), {
    ok: false,
    code: 'INSTALL_UNSUPPORTED',
    reason: 'no-plugin-manager',
    error: '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装',
  })

  const noMethod = createHostAdapter(fakeContext({ pluginManager: {} }))
  assert.deepEqual(await noMethod.installSkillSlim(), {
    ok: false,
    code: 'INSTALL_UNSUPPORTED',
    reason: 'no-install-method',
    error: '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装',
  })

  const thrownCode = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => {
          const error = new Error('install failed')
          error.code = 'already-installed'
          throw error
        },
      },
    }),
  )
  const fromThrow = await thrownCode.installSkillSlim()
  assert.equal(fromThrow.ok, false)
  assert.equal(fromThrow.code, 'ALREADY_INSTALLED')

  const thrownMessage = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => {
          throw new Error('bundle already_installed: dsh-skill-slim')
        },
      },
    }),
  )
  assert.equal((await thrownMessage.installSkillSlim()).code, 'ALREADY_INSTALLED')

  const returned = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => ({ ok: false, code: 'already-installed' }),
      },
    }),
  )
  assert.equal((await returned.installSkillSlim()).code, 'ALREADY_INSTALLED')

  const nested = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => ({ result: { application: 'failed', error: { problem: 'already-installed' } } }),
      },
    }),
  )
  assert.equal((await nested.installSkillSlim()).code, 'ALREADY_INSTALLED')
})

test('host adapter.installSkillSlim: failures redact local paths and never expose logPath, throws stay unknown', async () => {
  const failed = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => ({
          ok: true,
          application: 'failed',
          error: { message: 'npm failed at C:\\Users\\Alice\\AppData\\log.txt', diagnostic: 'see /Users/alice/.dsh/install.log' },
          packageResult: { exitCode: 1, output: 'C:\\Users\\alice\\secret', logPath: 'C:\\Users\\alice\\.dsh\\install.log' },
        }),
      },
    }),
  )
  const failedResult = await failed.installSkillSlim()
  assert.equal(failedResult.ok, false)
  assert.equal(failedResult.code, 'INSTALL_FAILED')
  assert.ok(failedResult.error.length > 0)
  assert.equal(/logPath|install\.log/i.test(failedResult.error), false, 'failure reason must not leak logPath')
  assert.equal(/[A-Za-z]:\\/.test(failedResult.error), false, 'failure reason must not leak Windows paths')
  assert.equal(/\/Users\//.test(failedResult.error), false, 'failure reason must not leak POSIX paths')
  assert.equal(failedResult.error.includes('C:\\Users'), false)
  assert.equal(failedResult.error.includes('/Users/'), false)

  const logOnly = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => ({
          application: 'failed',
          packageResult: { exitCode: 1, output: 'C:\\Users\\alice\\secret', logPath: 'C:\\Users\\alice\\.dsh\\install.log' },
        }),
      },
    }),
  )
  const logOnlyResult = await logOnly.installSkillSlim()
  assert.equal(logOnlyResult.code, 'INSTALL_FAILED')
  assert.equal(logOnlyResult.error, '宿主安装未完成，请稍后重试或改用终端命令')
  assert.equal(logOnlyResult.error.includes('install.log'), false)

  const throwing = createHostAdapter(
    fakeContext({
      pluginManager: {
        installBundle: async () => {
          throw new Error('boom at C:\\Users\\alice\\.dsh\\install.log')
        },
      },
    }),
  )
  const unknown = await throwing.installSkillSlim()
  assert.deepEqual(unknown, {
    ok: false,
    code: 'INSTALL_RESULT_UNKNOWN',
    error: '调用宿主安装时发生异常，结果待确认，请刷新页面或用终端命令核对',
  })
})

test('host adapter.installSkillSlim: Track C3 redacts stack frames, JSON logPath, single-backslash and // paths', async () => {
  const cases = [
    {
      label: 'stack-frame',
      raw: '安装失败\n    at Object.install (/Users/alice/x.js:10:5)',
      leaks: ['Object.install', 'x.js', '/Users/', 'alice'],
    },
    {
      label: 'json-logPath',
      raw: '宿主安装失败: {"logPath":"C:\\\\Users\\\\alice\\\\.dsh\\\\install.log"}',
      leaks: ['logPath', 'Users', 'alice', 'install.log', '.dsh'],
    },
    {
      label: 'windows-backslash',
      raw: '错误 \\Users\\alice\\.dsh\\log 详情',
      leaks: ['Users', 'alice', '.dsh', '\\log'],
    },
    {
      label: 'double-slash',
      raw: '读取 //server/share/secret 失败',
      leaks: ['server', 'share', 'secret', '//'],
    },
  ]
  for (const item of cases) {
    const adapter = createHostAdapter(
      fakeContext({
        pluginManager: {
          installBundle: async () => ({ application: 'failed', error: { message: item.raw } }),
        },
      }),
    )
    const result = await adapter.installSkillSlim()
    assert.equal(result.ok, false, item.label + ' 必须返回失败')
    assert.equal(result.code, 'INSTALL_FAILED', item.label + ' 必须映射 INSTALL_FAILED')
    assert.equal(typeof result.error, 'string', item.label + ' 必须带错误文案')
    assert.ok(result.error.length > 0, item.label + ' 错误文案不得为空')
    for (const leak of item.leaks) {
      assert.equal(result.error.includes(leak), false, item.label + ' 脱敏后不得泄露：' + leak + ' => ' + result.error)
    }
  }
})

test('host adapter.installSkillSlim: Track C3 host undefined or ok-without-application never reports success', async () => {
  const outcomes = [
    ['undefined', undefined],
    ['{ ok: true }', { ok: true }],
  ]
  for (const [label, outcome] of outcomes) {
    const adapter = createHostAdapter(
      fakeContext({
        pluginManager: { installBundle: async () => outcome },
      }),
    )
    const result = await adapter.installSkillSlim()
    assert.equal(result.ok, false, label + ' 不得误报成功')
    assert.equal(result.code, 'INSTALL_RESULT_UNKNOWN', label + ' 必须返回 INSTALL_RESULT_UNKNOWN')
    assert.equal(result.error, '宿主返回了未知安装结果，请刷新页面或用终端命令核对', label)
    assert.equal(Object.hasOwn(result, 'applied'), false, label + ' 不得携带 applied 字段')
  }
})

