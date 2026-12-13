import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  MILESTONES,
  buildEraTags,
  buildRepairGuidance,
  compareSemver,
  evaluatePluginCompatibility,
  fetchReleaseDates,
  installationBundleOf,
  normalizeUserProtectedIds,
  readReleaseCache,
  readUserProtected,
  satisfiesSemver,
  userProtectedPath,
  writeUserProtected,
} from '../lib/compat.js'
import { createHostAdapter, extractSafeIssuesUrl } from '../lib/host.js'
import { summarizeUsage } from '../lib/usage.js'

const SLIM_RANGE = '>=0.1.5-alpha.1 <0.2.0 || >=0.2.0-0 <0.3.0 || >=0.3.0-rc.1 <0.4.0'

async function writeFixture(root, relativePath, content) {
  const target = join(root, ...relativePath.split('/'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

function manifestOf(name, version, extra = {}) {
  return { name, version, ...extra }
}

test('satisfiesSemver: comparators, caret, tilde, x-ranges and partial versions', () => {
  const cases = [
    ['1.2.3', '1.2.3', true],
    ['1.2.3', '=1.2.3', true],
    ['1.2.4', '=1.2.3', false],
    ['1.2.3', '>=1.2.3', true],
    ['1.2.2', '>=1.2.3', false],
    ['1.2.3', '>1.2.3', false],
    ['1.2.4', '>1.2.3', true],
    ['1.2.3', '<1.2.4', true],
    ['1.2.4', '<1.2.3', false],
    ['1.2.3', '<=1.2.3', true],
    ['1.2.4', '<=1.2.3', false],
    ['1.9.0', '^1.2.3', true],
    ['2.0.0', '^1.2.3', false],
    ['0.2.9', '^0.2.3', true],
    ['0.3.0', '^0.2.3', false],
    ['0.0.3', '^0.0.3', true],
    ['0.0.4', '^0.0.3', false],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['1.9.9', '~1', true],
    ['2.0.0', '~1', false],
    ['1.2.9', '1.2.x', true],
    ['1.3.0', '1.2.x', false],
    ['1.9.9', '1.x', true],
    ['2.0.0', '1.x', false],
    ['0.0.1', '*', true],
    ['0.0.1', 'x', true],
    ['0.0.1', 'X', true],
    ['1.2.3', '1.2', true],
    ['1.2.3', '1', true],
    ['1.2.3', '>=1.2.0 <2.0.0', true],
    ['2.0.0', '>=1.2.0 <2.0.0', false],
    ['1.2.3', '>=1.0.0, <2.0.0', true],
    ['1.2.3', 'not-a-range', false],
    ['not-a-version', '^1.2.3', false],
  ]
  for (const [version, range, expected] of cases) {
    assert.equal(satisfiesSemver(version, range), expected, version + ' vs ' + range)
  }
})

test('satisfiesSemver: hyphen ranges, OR branches and build metadata', () => {
  const cases = [
    ['1.2.3', '1.2.3 - 2.3.4', true],
    ['2.3.4', '1.2.3 - 2.3.4', true],
    ['2.3.5', '1.2.3 - 2.3.4', false],
    ['1.2.0', '1.2 - 2.3', true],
    ['2.3.9', '1.2 - 2.3', true],
    ['2.4.0', '1.2 - 2.3', false],
    ['1.2.3', '1.2.3 || 2.0.0', true],
    ['2.0.0', '1.2.3 || 2.0.0', true],
    ['2.0.1', '1.2.3 || 2.0.0', false],
    ['1.2.3+build.7', '1.2.3', true],
    ['1.2.3', '1.2.3+build.7', true],
  ]
  for (const [version, range, expected] of cases) {
    assert.equal(satisfiesSemver(version, range), expected, version + ' vs ' + range)
  }
})

test('satisfiesSemver: prerelease gate and includePrerelease switch', () => {
  assert.equal(satisfiesSemver('1.2.3-beta.1', '>=1.2.3-alpha'), true)
  assert.equal(satisfiesSemver('1.2.3-beta.2', '>=1.2.3-beta.1 <1.3.0'), true)
  assert.equal(satisfiesSemver('1.2.4-beta.1', '>=1.2.3-alpha'), false)
  assert.equal(satisfiesSemver('1.2.4-beta.1', '>=1.2.3-alpha', { includePrerelease: true }), true)
  assert.equal(satisfiesSemver('0.3.0-rc.1', '>=0.2.0-0 <0.3.0'), false)
  assert.equal(satisfiesSemver('0.3.0-rc.1', '>=0.2.0-0 <0.3.0', { includePrerelease: true }), true)
  assert.equal(satisfiesSemver('0.3.0-rc.1', '>=0.3.0-rc.1 <0.4.0'), true)
  assert.equal(satisfiesSemver('0.3.0', '>=0.3.0-rc.1 <0.4.0'), true)
  assert.equal(satisfiesSemver('0.4.0-rc.1', '>=0.3.0-rc.1 <0.4.0'), false)
  assert.equal(satisfiesSemver('0.4.0-rc.1', '>=0.3.0-rc.1 <0.4.0', { includePrerelease: true }), true)
  assert.equal(satisfiesSemver('1.2.3-rc.1', '*'), false)
  assert.equal(satisfiesSemver('1.2.3-rc.1', '*', { includePrerelease: true }), true)
})

test('MILESTONES: the four core anchors are exactly the SSOT rows', () => {
  assert.deepEqual(MILESTONES, [
    {
      id: 'dsh-0.3',
      kind: 'dsh',
      label: 'DSH 0.3.0',
      date: '2026-12-13',
      impact: '启用硬性版本门禁并原生内置多项能力，旧 0.2 插件易失效或重叠',
    },
    {
      id: 'ds-v4.1-suite',
      kind: 'model',
      label: 'DeepSeek-V4.1 原生套件',
      date: '2026-11-13',
      impact: '原生支持多模态视觉、联网搜索与文档解析，同类旧外挂易冗余',
    },
    {
      id: 'ds-v4',
      kind: 'model',
      label: 'DeepSeek-V4 时代',
      date: '2026-04-24',
      impact: '百万上下文与原生推理普及，V3 时代保姆式脚手架插件易降质',
    },
    {
      id: 'dsh-0.2',
      kind: 'dsh',
      label: 'DSH 0.2.0',
      date: '2026-01-01',
      impact: '多 profile 架构分水岭，0.1 时代老插件易路径失配',
    },
  ])
})

test('evaluatePluginCompatibility: real DSH 0.3.0-rc.1 matrix', () => {
  const runtime = '0.3.0-rc.1'
  const ops = evaluatePluginCompatibility(
    manifestOf('dsh-ops', '0.5.7', {
      engines: { dsh: '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    runtime,
  )
  assert.equal(ops.status, 'bundle-skipped')
  assert.equal(ops.layer, 'bundle')
  // dsh.bundle is a standard Cordis field, not an installation marker.
  assert.equal(ops.installationBundle, false)
  assert.deepEqual(ops.unmet, { 'engines.dsh': '>=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2' })
  assert.match(ops.reason, /engines[.]dsh 要求/)

  const sidebar = evaluatePluginCompatibility(
    manifestOf('dsh-better-sidebar', '0.33.0', {
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.0' },
    }),
    runtime,
  )
  assert.equal(sidebar.status, 'row-denied')
  assert.equal(sidebar.layer, 'row')

  const guide = evaluatePluginCompatibility(
    manifestOf('dsh-plugin-guide', '0.5.12', {
      peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0-0 <0.3.0' },
    }),
    runtime,
  )
  assert.equal(guide.status, 'rc-risk')
  assert.equal(guide.layer, 'row')

  const marketOld = evaluatePluginCompatibility(
    manifestOf('dshmarket', '1.87.1', {
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.0' },
    }),
    runtime,
  )
  assert.equal(marketOld.status, 'row-denied')

  const marketNew = evaluatePluginCompatibility(
    manifestOf('dshmarket', '1.88.1', {
      peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0-0 <0.4.0' },
    }),
    runtime,
  )
  assert.equal(marketNew.status, 'ok')
  assert.equal(marketNew.covers03, true)

  const slim = evaluatePluginCompatibility(
    manifestOf('dsh-plugin-slim', '0.1.10', {
      engines: { dsh: SLIM_RANGE },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    runtime,
  )
  assert.equal(slim.status, 'ok')
  assert.equal(slim.covers03, true)

  const worktree = evaluatePluginCompatibility(
    manifestOf('worktree', '0.2.2-rc.5', {
      engines: { dsh: '>=0.2.2-rc.5 <0.3.0' },
    }),
    runtime,
  )
  assert.equal(worktree.status, 'rc-risk')
  assert.match(worktree.reason, /0[.]3[.]0/)
})

test('evaluatePluginCompatibility: nine gate rules stay strict', () => {
  const runtime = '0.3.0-rc.1'

  // Rule 2: a present top-level engines.dsh ignores peerDependencies.
  const enginesWins = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', {
      engines: { dsh: '^0.3.0-rc.1' },
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.0' },
    }),
    runtime,
  )
  assert.equal(enginesWins.status, 'ok')

  // Rule 3: every dsh peer must pass; non-dsh peers are ignored.
  const peerFailure = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', {
      peerDependencies: {
        '@deepseek-ai/dsh': '^0.3.0-rc.1',
        '@deepseek-ai/dsh-app-boot': '^0.2.0',
        '@deepseek-ai/cordis': '^9.0.0',
        react: '^18.0.0',
      },
    }),
    runtime,
  )
  assert.equal(peerFailure.status, 'row-denied')
  assert.deepEqual(peerFailure.unmet, { '@deepseek-ai/dsh-app-boot': '^0.2.0' })
  const nonDshOnly = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', {
      peerDependencies: { '@deepseek-ai/cordis': '^9.0.0', react: '^18.0.0' },
    }),
    runtime,
  )
  assert.equal(nonDshOnly.status, 'ok')

  // Rule 5: workspace protocols mean the current runtime version.
  for (const protocol of ['workspace:^', 'workspace:~', 'workspace:*']) {
    const workspace = evaluatePluginCompatibility(
      manifestOf('pkg', '1.0.0', { peerDependencies: { '@deepseek-ai/dsh': protocol } }),
      runtime,
    )
    assert.equal(workspace.status, 'ok', protocol)
  }
  const badWorkspace = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { peerDependencies: { '@deepseek-ai/dsh': 'workspace:foo' } }),
    runtime,
  )
  assert.equal(badWorkspace.status, 'row-denied')

  // Rule 6: empty, invalid and workspace: engines ranges fail.
  for (const range of ['', 'not-a-range', 'workspace:^']) {
    const broken = evaluatePluginCompatibility(
      manifestOf('pkg', '1.0.0', { engines: { dsh: range } }),
      runtime,
    )
    assert.equal(broken.status, 'bundle-skipped', JSON.stringify(range))
  }

  // Rule 7: dsh.engines.dsh is never used.
  const dshEnginesIgnored = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { dsh: { engines: { dsh: '>=9.0.0' } } }),
    runtime,
  )
  assert.equal(dshEnginesIgnored.status, 'ok')

  // Rule 8: a missing dsh.client.inject is harmless.
  const noInject = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { dsh: { client: { platform: 'web' } } }),
    runtime,
  )
  assert.equal(noInject.status, 'ok')

  // Rule 1: an unknown runtime never fabricates a verdict.
  const unknownRuntime = evaluatePluginCompatibility(manifestOf('pkg', '1.0.0'), null)
  assert.equal(unknownRuntime.status, 'unknown')

  // Rule 9: sleeping, load-failed, exempted and shadowed stay distinct.
  const sleeping = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { enabled: false, engines: { dsh: '^0.2.0' } }),
    runtime,
  )
  assert.equal(sleeping.status, 'sleeping')
  const loadFailed = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { enabled: true, fiberPhase: null }),
    runtime,
  )
  assert.equal(loadFailed.status, 'load-failed')
  assert.equal(loadFailed.layer, 'runtime')
  const active = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { enabled: true, fiberPhase: 'active' }),
    runtime,
  )
  assert.equal(active.status, 'ok')
  const exempted = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', { engines: { dsh: '^0.2.0' } }),
    runtime,
    { 'pkg@1.0.0': ['0.3.0-rc.1'] },
  )
  assert.equal(exempted.status, 'exempted')
  assert.equal(exempted.originalStatus, 'bundle-skipped')
  const shadowed = evaluatePluginCompatibility(
    manifestOf('pkg', '1.0.0', {
      engines: { dsh: '^0.3.0-rc.1' },
      enabled: true,
      fiberPhase: 'active',
      shadowedByProfile: true,
      profileVersion: '0.9.0',
      installVersion: '1.0.0',
    }),
    runtime,
  )
  assert.equal(shadowed.status, 'row-denied')
  assert.equal(shadowed.shadowedByProfile, true)
  assert.match(shadowed.reason, /profile/)
})

test('installationBundleOf: only explicit installation markers count (dsh.bundle is not one)', () => {
  const bundle = { dsh: { bundle: { patch: './cordis.patch.yml' } } }
  assert.equal(installationBundleOf(bundle), false)
  assert.equal(installationBundleOf({ ...bundle, dsh: { bundle: true } }), false)
  assert.equal(installationBundleOf({ installationBundle: true }), true)
  assert.equal(installationBundleOf({ builtin: true }), true)
  assert.equal(installationBundleOf({ origin: 'installation' }), true)
  assert.equal(installationBundleOf({ source: 'installation' }), true)
  // Truthy non-boolean values never unlock an installation verdict.
  assert.equal(installationBundleOf({ installationBundle: 'yes', builtin: 1, origin: 1, source: 1 }), false)
  assert.equal(installationBundleOf(null), false)

  const community = evaluatePluginCompatibility(
    manifestOf('dsh-client-ui-weave', '1.0.0', {
      engines: { dsh: '^0.2.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    '0.3.0-rc.1',
  )
  assert.equal(community.installationBundle, false)
  assert.equal(community.upgradeCommand, 'dsh plugin update dsh-client-ui-weave')
  const builtin = evaluatePluginCompatibility(
    manifestOf('@deepseek-ai/dsh-web-ui', '0.3.0', { dsh: { bundle: true }, builtin: true }),
    '0.3.0-rc.1',
  )
  assert.equal(builtin.installationBundle, true)
})

test('buildEraTags: severity-first, at most two tags, npm date only', () => {
  const incompatible = buildEraTags({
    compat: { status: 'bundle-skipped' },
    publishedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.deepEqual(incompatible, [
    { id: 'pre-dsh-0.3', label: '不兼容当前 DSH', tone: 'danger' },
    { id: 'pre-ds-v4', label: '发布于 V4 时代前', tone: 'warn' },
  ])
  const rcRisk = buildEraTags({ compat: { status: 'rc-risk' }, publishedAt: null })
  assert.deepEqual(rcRisk, [{ id: 'rc-risk', label: '0.3 正式版前失效风险', tone: 'warn' }])
  const ready = buildEraTags({
    compat: { status: 'ok', covers03: true },
    publishedAt: '2026-12-01T00:00:00.000Z',
  })
  assert.deepEqual(ready, [{ id: 'dsh-0.3-ready', label: '已适配 DSH 0.3', tone: 'ok' }])
  const preV41 = buildEraTags({
    compat: { status: 'ok', covers03: true },
    publishedAt: '2026-05-01T00:00:00.000Z',
  })
  assert.deepEqual(preV41, [
    { id: 'pre-ds-v4.1', label: '发布于 V4.1 原生套件前', tone: 'info' },
    { id: 'dsh-0.3-ready', label: '已适配 DSH 0.3', tone: 'ok' },
  ])
  assert.equal(
    buildEraTags({
      compat: { status: 'ok', covers03: true },
      publishedAt: '2026-01-01T00:00:00.000Z',
    }).length,
    2,
  )
  assert.deepEqual(buildEraTags({ compat: { status: 'ok', covers03: true }, publishedAt: null }), [
    { id: 'dsh-0.3-ready', label: '已适配 DSH 0.3', tone: 'ok' },
  ])
  assert.deepEqual(buildEraTags({ compat: { status: 'sleeping' }, publishedAt: 'not-a-date' }), [])
})

test('buildRepairGuidance: actionable commands and shadow-specific hint', () => {
  const skipped = buildRepairGuidance({
    entry: { name: 'dsh-ops', version: '0.5.7' },
    compat: { status: 'bundle-skipped', shadowedByProfile: false },
    profileName: 'work',
  })
  assert.equal(skipped.upgradeCommand, 'dsh plugin update dsh-ops --profile work')
  assert.equal(skipped.exemptCommand, 'dsh plugin exempt dsh-ops@0.5.7 --profile work')
  assert.match(skipped.repairHint, /兼容/)

  const shadowed = buildRepairGuidance({
    entry: { name: 'pkg', version: '1.0.0' },
    compat: { status: 'row-denied', shadowedByProfile: true },
    profileName: 'default',
  })
  assert.match(shadowed.repairHint, /旧副本/)

  const healthy = buildRepairGuidance({
    entry: { name: 'pkg', version: '1.0.0' },
    compat: { status: 'ok' },
    profileName: 'default',
  })
  assert.deepEqual(healthy, { repairHint: null, upgradeCommand: null, exemptCommand: null })
})

test('host adapter: runtimeVersion, package metadata, exemptions, fiberPhase and shadow detection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-compat-host-'))
  const profileDir = join(root, 'profile')
  const installDir = join(root, 'install')
  try {
    await writeFixture(
      profileDir,
      'node_modules/@deepseek-ai/dsh-app-boot/package.json',
      JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version: '0.3.0-rc.1' }),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-compat/package.json',
      JSON.stringify({
        name: 'pkg-compat',
        version: '1.0.0',
        engines: { dsh: '^0.3.0-rc.1' },
        peerDependencies: { '@deepseek-ai/dsh': 'workspace:^' },
        dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
      }),
    )
    await writeFixture(
      profileDir,
      'node_modules/pkg-exempt/package.json',
      JSON.stringify({ name: 'pkg-exempt', version: '1.0.0', engines: { dsh: '^0.2.0' } }),
    )
    await writeFixture(
      profileDir,
      'compatibility.json',
      JSON.stringify({ 'pkg-exempt@1.0.0': ['0.3.0-rc.1'] }),
    )
    await writeFixture(
      installDir,
      'node_modules/pkg-compat/package.json',
      JSON.stringify({ name: 'pkg-compat', version: '0.9.0' }),
    )
    const inventory = {
      list: async () => ({
        entries: [
          { entryId: 'compat-load', moduleName: 'pkg-compat', enabled: true, fiberPhase: null, meta: {} },
          { entryId: 'compat-shadow', moduleName: 'pkg-compat', enabled: true, fiberPhase: 'active', meta: {} },
          { entryId: 'exempt-row', moduleName: 'pkg-exempt', enabled: true, fiberPhase: 'active', meta: {} },
        ],
      }),
    }
    const ctx = {
      get: (name) => (name === 'pluginInventory' ? inventory : undefined),
    }
    const adapter = createHostAdapter(ctx, { profilePath: profileDir, installDir, env: {} })
    assert.equal(adapter.runtimeVersion(), '0.3.0-rc.1')
    const listed = await adapter.listEntries()
    assert.equal(listed.runtimeVersion, '0.3.0-rc.1')
    assert.deepEqual(listed.exemptions, { 'pkg-exempt@1.0.0': ['0.3.0-rc.1'] })
    assert.equal(listed.entries.length, 3)
    for (const entry of listed.entries) {
      assert.deepEqual(entry.compatibilityExemptions, { 'pkg-exempt@1.0.0': ['0.3.0-rc.1'] })
      assert.equal(entry.runtimeVersion, '0.3.0-rc.1')
    }
    const loadEntry = listed.entries.find((entry) => entry.entryId === 'compat-load')
    assert.equal(loadEntry.fiberPhase, null)
    assert.equal(loadEntry.engines.dsh, '^0.3.0-rc.1')
    assert.equal(loadEntry.installationBundle, true)
    assert.match(loadEntry.installedAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(loadEntry.shadowedByProfile, true)
    assert.equal(loadEntry.profileVersion, '1.0.0')
    assert.equal(loadEntry.installVersion, '0.9.0')

    const loadCompat = evaluatePluginCompatibility(loadEntry, listed.runtimeVersion, listed.exemptions)
    assert.equal(loadCompat.status, 'load-failed')
    const shadowEntry = listed.entries.find((entry) => entry.entryId === 'compat-shadow')
    const shadowCompat = evaluatePluginCompatibility(shadowEntry, listed.runtimeVersion, listed.exemptions)
    assert.equal(shadowCompat.status, 'row-denied')
    const exemptEntry = listed.entries.find((entry) => entry.entryId === 'exempt-row')
    const exemptCompat = evaluatePluginCompatibility(exemptEntry, listed.runtimeVersion, listed.exemptions)
    assert.equal(exemptCompat.status, 'exempted')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host adapter: installationBundle needs a real install copy outside profile dependencies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-install-bundle-'))
  const profileDir = join(root, 'profile')
  const installDir = join(root, 'install')
  try {
    await writeFixture(profileDir, 'package.json', JSON.stringify({
      name: 'slim-profile',
      dependencies: {
        'dsh-client-ui-weave': '1.0.0',
        'dsh-plugin-guide': '1.0.0',
        'dsh-explicit-install': '1.0.0',
        'dsh-origin-install': '1.0.0',
      },
    }))
    // Community bundle: carries dsh.bundle AND has an install-dir copy, but it
    // is a direct profile dependency, so it is not an installation bundle.
    await writeFixture(profileDir, 'node_modules/dsh-client-ui-weave/package.json', JSON.stringify({
      name: 'dsh-client-ui-weave',
      version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      bugs: { url: 'https://github.com/weave/weave/issues' },
    }))
    await writeFixture(installDir, 'node_modules/dsh-client-ui-weave/package.json', JSON.stringify({
      name: 'dsh-client-ui-weave',
      version: '1.0.0',
    }))
    // Community bundle without an install-dir copy: definitely not built-in.
    await writeFixture(profileDir, 'node_modules/dsh-plugin-guide/package.json', JSON.stringify({
      name: 'dsh-plugin-guide',
      version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      repository: 'github:guide/guide',
    }))
    // True installation copy: present under installDir, absent from profile deps.
    await writeFixture(profileDir, 'node_modules/@deepseek-ai/dsh-builtin/package.json', JSON.stringify({
      name: '@deepseek-ai/dsh-builtin',
      version: '0.3.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFixture(installDir, 'node_modules/@deepseek-ai/dsh-builtin/package.json', JSON.stringify({
      name: '@deepseek-ai/dsh-builtin',
      version: '0.3.0',
    }))
    // Explicit host markers survive even when the package IS a profile dep.
    await writeFixture(profileDir, 'node_modules/dsh-explicit-install/package.json', JSON.stringify({
      name: 'dsh-explicit-install',
      version: '1.0.0',
    }))
    await writeFixture(profileDir, 'node_modules/dsh-origin-install/package.json', JSON.stringify({
      name: 'dsh-origin-install',
      version: '1.0.0',
    }))

    const inventory = {
      list: async () => ({
        entries: [
          { entryId: 'weave', moduleName: 'dsh-client-ui-weave', enabled: true, fiberPhase: 'active', meta: {} },
          { entryId: 'guide', moduleName: 'dsh-plugin-guide', enabled: true, fiberPhase: 'active', meta: {} },
          { entryId: 'builtin', moduleName: '@deepseek-ai/dsh-builtin', enabled: true, fiberPhase: 'active', meta: {} },
          {
            entryId: 'explicit',
            moduleName: 'dsh-explicit-install',
            enabled: true,
            fiberPhase: 'active',
            installationBundle: true,
            meta: {},
          },
          {
            entryId: 'origin',
            moduleName: 'dsh-origin-install',
            enabled: true,
            fiberPhase: 'active',
            origin: 'installation',
            meta: {},
          },
        ],
      }),
    }
    const adapter = createHostAdapter(
      { get: (name) => (name === 'pluginInventory' ? inventory : undefined) },
      { profilePath: profileDir, installDir, env: {} },
    )
    const listed = await adapter.listEntries()
    const byId = new Map(listed.entries.map((entry) => [entry.entryId, entry]))
    assert.equal(byId.get('weave').installationBundle, false)
    assert.equal(byId.get('guide').installationBundle, false)
    assert.equal(byId.get('builtin').installationBundle, true)
    assert.equal(byId.get('explicit').installationBundle, true)
    assert.equal(byId.get('origin').installationBundle, true)
    assert.equal(byId.get('weave').issuesUrl, 'https://github.com/weave/weave/issues')
    assert.equal(byId.get('guide').issuesUrl, 'https://github.com/guide/guide/issues')
    assert.equal(byId.get('builtin').issuesUrl, null)

    // Loader rows keep their explicit builtin / origin markers too; the plain
    // community bundle with dsh.bundle stays installable.
    await writeFixture(profileDir, 'node_modules/pkg-loader-community/package.json', JSON.stringify({
      name: 'pkg-loader-community',
      version: '1.0.0',
      dsh: { bundle: true },
    }))
    const loaderCtx = {
      get: (name) =>
        name === 'loader'
          ? {
              entries: async () => [
                {
                  id: 'loader-community',
                  options: { name: 'pkg-loader-community' },
                },
                { id: 'loader-builtin', builtin: true, options: { name: 'pkg-loader-builtin' } },
                { id: 'loader-origin', options: { name: 'pkg-loader-origin', origin: 'installation' } },
              ],
            }
          : undefined,
    }
    const loaderAdapter = createHostAdapter(loaderCtx, { profilePath: profileDir, installDir, env: {} })
    const loaderListed = await loaderAdapter.listEntries()
    const loaderById = new Map(loaderListed.entries.map((entry) => [entry.entryId, entry]))
    assert.equal(loaderById.get('loader-community').installationBundle, false)
    assert.equal(loaderById.get('loader-builtin').installationBundle, true)
    assert.equal(loaderById.get('loader-origin').installationBundle, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('host adapter: readUserProtected/writeUserProtected use the resolved data root', async () => {
  const home = await mkdtemp(join(tmpdir(), 'slim-user-protected-host-'))
  try {
    const adapter = createHostAdapter({ get: () => undefined }, { home, env: {} })
    assert.deepEqual(await adapter.readUserProtected(), [])
    assert.equal(await adapter.writeUserProtected(['b', 'a', 'b']), true)
    assert.deepEqual(await adapter.readUserProtected(), ['a', 'b'])
    assert.deepEqual(
      JSON.parse(await readFile(join(home, 'plugin-slim', 'user-protected.json'), 'utf8')),
      { version: 1, entries: ['a', 'b'] },
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('host adapter: tool/result error rows feed usage.errorCount without inflating call count', async () => {
  const now = Date.now()
  const events = [
    { type: 'tool/call', data: { name: 'demo_tool' }, time: now - 5000 },
    { type: 'tool/result', data: { name: 'demo_tool', isError: true }, time: now - 4000 },
    { type: 'tool/result', data: { name: 'demo_tool', isError: false }, time: now - 3000 },
    { type: 'tool/call', data: { name: 'other_tool' }, time: now - 2000 },
    { type: 'tool/result', data: { name: 'other_tool', error: 'boom' }, time: now - 1000 },
  ]
  const ctx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined
      return {
        listSessions: async () => [{ header: { id: 'session-1', updatedAt: new Date(now).toISOString() } }],
        readSession: async () => ({ events }),
      }
    },
  }
  const adapter = createHostAdapter(ctx, { profilePath: '', env: {} })
  const usage = await summarizeUsage({ events: adapter.sessionEvents(), now: new Date(now), windowDays: 30 })
  assert.equal(usage.unknown, false)
  assert.deepEqual(usage.byTool.get('demo_tool'), {
    count: 1,
    errorCount: 1,
    lastUsedAt: new Date(now - 4000).toISOString(),
  })
  assert.equal(usage.byTool.get('other_tool').count, 1)
  assert.equal(usage.byTool.get('other_tool').errorCount, 1)
})

test('compareSemver: orders stable/prerelease/build metadata and rejects invalid input', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0)
  assert.ok(compareSemver('1.2.4', '1.2.3') > 0)
  assert.ok(compareSemver('1.2.3', '1.3.0') < 0)
  assert.ok(compareSemver('2.0.0', '1.9.9') > 0)
  // A stable release is newer than any prerelease of the same tuple.
  assert.ok(compareSemver('1.0.0', '1.0.0-rc.1') > 0)
  assert.ok(compareSemver('1.0.0-rc.1', '1.0.0-beta.2') > 0)
  // Numeric prerelease identifiers compare numerically, not lexically.
  assert.ok(compareSemver('1.0.0-beta.2', '1.0.0-beta.10') < 0)
  // Same tolerance as satisfiesSemver: leading `v` allowed, build metadata ignored.
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0)
  assert.equal(compareSemver('1.2.3+build.9', '1.2.3'), 0)
  // Any invalid side returns null instead of an ordering.
  assert.equal(compareSemver('1.2', '1.2.3'), null)
  assert.equal(compareSemver('latest', '1.2.3'), null)
  assert.equal(compareSemver('1.2.3', null), null)
  assert.equal(compareSemver(undefined, '1.2.3'), null)
})

test('fetchReleaseDates: dist-tags.latest is cached only when it is a concrete version', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-release-latest-'))
  try {
    const packuments = {
      'dsh-plugin-slim': {
        time: { '0.1.10': '2026-06-01T00:00:00.000Z' },
        'dist-tags': { latest: '99.0.0' },
      },
      'pkg-tag': {
        time: { '1.0.0': '2026-05-01T00:00:00.000Z' },
        'dist-tags': { latest: 'latest' },
      },
      'pkg-range': {
        time: { '1.0.0': '2026-05-01T00:00:00.000Z' },
        'dist-tags': { latest: '^2.0.0' },
      },
      'pkg-v': {
        time: { '1.0.0': '2026-05-01T00:00:00.000Z' },
        'dist-tags': { latest: 'v2.0.0' },
      },
    }
    const fetchImpl = async (url) => {
      const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
      return { ok: true, json: async () => packuments[name] }
    }
    const fetched = await fetchReleaseDates({
      packages: ['dsh-plugin-slim@0.1.10', 'pkg-tag@1.0.0', 'pkg-range@1.0.0', 'pkg-v@1.0.0'],
      cacheDir: dataRoot,
      fetchImpl,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    assert.equal(fetched.resolvedCount, 4)
    assert.equal(fetched.failedCount, 0)
    const cache = await readReleaseCache(dataRoot)
    assert.equal(cache['dsh-plugin-slim@0.1.10'].latestVersion, '99.0.0')
    assert.equal('latestVersion' in cache['pkg-tag@1.0.0'], false)
    assert.equal('latestVersion' in cache['pkg-range@1.0.0'], false)
    assert.equal('latestVersion' in cache['pkg-v@1.0.0'], false)

    // A hand-written cache keeps only concrete versions on read.
    await writeFile(
      join(dataRoot, 'release-cache.json'),
      JSON.stringify({
        'pkg-ok@1.0.0': {
          publishedAt: '2026-05-01T00:00:00.000Z',
          checkedAt: '2026-12-07T03:00:00.000Z',
          latestVersion: '2.0.0',
        },
        'pkg-bad@1.0.0': {
          publishedAt: '2026-05-01T00:00:00.000Z',
          checkedAt: '2026-12-07T03:00:00.000Z',
          latestVersion: 'next',
        },
      }),
      'utf8',
    )
    const normalized = await readReleaseCache(dataRoot)
    assert.equal(normalized['pkg-ok@1.0.0'].latestVersion, '2.0.0')
    assert.equal('latestVersion' in normalized['pkg-bad@1.0.0'], false)
  } finally {
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('fetchReleaseDates: cache, scoped URLs, local skips, dedupe and failures', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-release-cache-'))
  try {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
      const versions = { 'pkg-a': '1.0.0', '@scope/pkg': '2.0.0' }
      const version = versions[name]
      return {
        ok: true,
        json: async () => ({ time: { [version]: '2026-05-01T00:00:00.000Z' } }),
      }
    }
    const first = await fetchReleaseDates({
      packages: ['pkg-a@1.0.0', { name: '@scope/pkg', version: '2.0.0' }, 'local@file:../x', 'linkpkg@link:../y', 'pkg-a@1.0.0'],
      cacheDir: dataRoot,
      fetchImpl,
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    assert.equal(first.resolvedCount, 2)
    assert.equal(first.cachedCount, 0)
    assert.equal(first.failedCount, 0)
    assert.equal(first.skippedCount, 2)
    assert.deepEqual(calls.sort(), ['https://registry.npmjs.org/%40scope%2Fpkg', 'https://registry.npmjs.org/pkg-a'])
    const cache = await readReleaseCache(dataRoot)
    assert.deepEqual(Object.keys(cache).sort(), ['@scope/pkg@2.0.0', 'pkg-a@1.0.0'])
    assert.deepEqual(Object.keys(cache['pkg-a@1.0.0']).sort(), ['checkedAt', 'publishedAt'])
    const raw = JSON.parse(await readFile(join(dataRoot, 'release-cache.json'), 'utf8'))
    assert.deepEqual(Object.keys(raw).sort(), ['@scope/pkg@2.0.0', 'pkg-a@1.0.0'])

    const second = await fetchReleaseDates({
      packages: ['pkg-a@1.0.0', '@scope/pkg@2.0.0'],
      cacheDir: dataRoot,
      fetchImpl,
    })
    assert.equal(second.resolvedCount, 0)
    assert.equal(second.cachedCount, 2)
    assert.equal(calls.length, 2)

    const failed = await fetchReleaseDates({
      packages: ['bad@1.0.0'],
      cacheDir: dataRoot,
      fetchImpl: async () => ({ ok: false, status: 500 }),
    })
    assert.equal(failed.failedCount, 1)
    assert.equal(failed.resolvedCount, 0)
    assert.equal(failed.warnings.some((warning) => warning.includes('bad@1.0.0')), true)

    const timedOut = await fetchReleaseDates({
      packages: ['slow@1.0.0'],
      cacheDir: dataRoot,
      timeoutMs: 20,
      fetchImpl: () => new Promise(() => {}),
    })
    assert.equal(timedOut.failedCount, 1)
    assert.equal(timedOut.warnings.some((warning) => warning.includes('超时')), true)
  } finally {
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('readReleaseCache: missing and corrupt cache files degrade to an empty table', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-release-corrupt-'))
  try {
    assert.deepEqual(await readReleaseCache(dataRoot), {})
    await writeFile(join(dataRoot, 'release-cache.json'), '{not json', 'utf8')
    assert.deepEqual(await readReleaseCache(dataRoot), {})
    await writeFile(
      join(dataRoot, 'release-cache.json'),
      JSON.stringify({
        'pkg@1.0.0': { publishedAt: '2026-05-01T00:00:00.000Z', checkedAt: '2026-12-07T03:00:00.000Z' },
        'broken@1.0.0': { publishedAt: 'not-a-date', checkedAt: '2026-12-07T03:00:00.000Z' },
        'extra@1.0.0': { publishedAt: '2026-05-01T00:00:00.000Z', checkedAt: '2026-12-07T03:00:00.000Z', junk: true },
      }),
      'utf8',
    )
    const cache = await readReleaseCache(dataRoot)
    assert.deepEqual(Object.keys(cache).sort(), ['extra@1.0.0', 'pkg@1.0.0'])
    assert.deepEqual(cache['extra@1.0.0'], {
      publishedAt: '2026-05-01T00:00:00.000Z',
      checkedAt: '2026-12-07T03:00:00.000Z',
    })
    const stats = await stat(join(dataRoot, 'release-cache.json'))
    assert.equal(stats.isFile(), true)
  } finally {
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('extractSafeIssuesUrl: priority, forge normalization and the hostile-input gate', () => {
  // Direct bugs URLs keep their exact safe target.
  assert.equal(
    extractSafeIssuesUrl({ bugs: { url: 'https://github.com/owner/repo/issues' } }),
    'https://github.com/owner/repo/issues',
  )
  assert.equal(
    extractSafeIssuesUrl({ bugs: 'https://gitee.com/owner/repo/issues' }),
    'https://gitee.com/owner/repo/issues',
  )
  // repository normalization: git+https, https, SSH, shorthands and subgroups.
  const repositoryCases = [
    ['git+https://github.com/owner/repo.git', 'https://github.com/owner/repo/issues'],
    ['https://github.com/owner/repo.git', 'https://github.com/owner/repo/issues'],
    ['git@github.com:owner/repo.git', 'https://github.com/owner/repo/issues'],
    ['github:owner/repo', 'https://github.com/owner/repo/issues'],
    ['gitlab:group/sub/repo', 'https://gitlab.com/group/sub/repo/-/issues'],
    ['gitee:owner/repo', 'https://gitee.com/owner/repo/issues'],
    ['https://gitlab.com/group/sub/repo.git', 'https://gitlab.com/group/sub/repo/-/issues'],
    ['https://github.com/owner/repo/issues', 'https://github.com/owner/repo/issues'],
  ]
  for (const [repository, expected] of repositoryCases) {
    assert.equal(extractSafeIssuesUrl({ repository }), expected, repository)
    assert.equal(extractSafeIssuesUrl({ repository: { url: repository } }), expected, repository + ' (object)')
  }
  // homepage: only a repository root, with #readme tolerated.
  assert.equal(extractSafeIssuesUrl({ homepage: 'https://github.com/owner/repo#readme' }), 'https://github.com/owner/repo/issues')
  assert.equal(
    extractSafeIssuesUrl({ homepage: 'https://gitlab.com/group/sub/repo#readme' }),
    'https://gitlab.com/group/sub/repo/-/issues',
  )
  assert.equal(extractSafeIssuesUrl({ homepage: 'https://github.com/owner/repo/tree/main' }), null)
  assert.equal(extractSafeIssuesUrl({ homepage: 'https://github.com/owner/repo/issues' }), null)
  assert.equal(extractSafeIssuesUrl({ homepage: 'https://github.com/owner/repo?tab=readme' }), null)
  assert.equal(extractSafeIssuesUrl({ homepage: 'https://example.com/owner/repo' }), null)
  assert.equal(extractSafeIssuesUrl({ homepage: 'https://github.com/owner/repo#install' }), null)

  // Priority: bugs wins over repository and homepage.
  assert.equal(
    extractSafeIssuesUrl({
      bugs: 'https://example.com/issues',
      repository: 'github:owner/repo',
      homepage: 'https://github.com/owner/other',
    }),
    'https://example.com/issues',
  )
  // A present hostile bugs value is a hard null, never a silent fallback.
  assert.equal(extractSafeIssuesUrl({ bugs: 'javascript:alert(1)', repository: 'github:owner/repo' }), null)

  const hostile = [
    'javascript:alert(1)',
    'http://github.com/owner/repo/issues',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'https://user:pass@github.com/owner/repo/issues',
    'https://github.com/owner/repo/issues\n',
    'https://github.com/owner/repo/issues\u0000',
    'https://' + 'a'.repeat(500),
  ]
  for (const value of hostile) {
    assert.equal(extractSafeIssuesUrl({ bugs: value }), null, JSON.stringify(value))
    assert.equal(extractSafeIssuesUrl({ repository: value }), null, JSON.stringify(value))
    assert.equal(extractSafeIssuesUrl({ homepage: value }), null, JSON.stringify(value))
  }
  assert.equal(extractSafeIssuesUrl({ repository: 'git@evil.example:owner/repo.git' }), null)
  assert.equal(extractSafeIssuesUrl({ repository: 'github:../repo' }), null)
  assert.equal(extractSafeIssuesUrl({ repository: 'https://github.com/owner' }), null)
  assert.equal(extractSafeIssuesUrl(null), null)
})

test('user-protected store: normalization, legacy shape, atomic write and failure cleanup', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-user-protected-'))
  const blockedRoot = await mkdtemp(join(tmpdir(), 'slim-user-protected-blocked-'))
  try {
    assert.equal(userProtectedPath(''), '')
    assert.equal(userProtectedPath(dataRoot), join(dataRoot, 'user-protected.json'))
    assert.deepEqual(normalizeUserProtectedIds([' b ', 'a', 'a', '', 1, '  ']), ['a', 'b'])
    assert.deepEqual(normalizeUserProtectedIds({ entries: ['z', 'a', 'z'] }), ['a', 'z'])
    assert.deepEqual(normalizeUserProtectedIds(new Set(['c', 'a'])), ['a', 'c'])
    assert.deepEqual(normalizeUserProtectedIds(null), [])
    assert.equal(
      normalizeUserProtectedIds(Array.from({ length: 600 }, (_, index) => 'entry-' + index)).length,
      500,
    )

    // Missing and corrupt files degrade to [].
    assert.deepEqual(await readUserProtected(dataRoot), [])
    await writeFile(join(dataRoot, 'user-protected.json'), '{not json', 'utf8')
    assert.deepEqual(await readUserProtected(dataRoot), [])
    // Legacy plain array is accepted.
    await writeFile(join(dataRoot, 'user-protected.json'), JSON.stringify(['b', 'a', 'a', '']), 'utf8')
    assert.deepEqual(await readUserProtected(dataRoot), ['a', 'b'])

    // Versioned write round-trip.
    assert.equal(await writeUserProtected(dataRoot, ['z', 'a', 'z']), true)
    assert.deepEqual(JSON.parse(await readFile(join(dataRoot, 'user-protected.json'), 'utf8')), {
      version: 1,
      entries: ['a', 'z'],
    })
    assert.deepEqual(await readUserProtected(dataRoot), ['a', 'z'])

    // Invalid root and a rename failure both return false and clean the temp file.
    assert.equal(await writeUserProtected('', ['a']), false)
    await mkdir(join(blockedRoot, 'user-protected.json'), { recursive: true })
    await writeFile(join(blockedRoot, 'user-protected.json', 'keep.txt'), 'x', 'utf8')
    assert.equal(await writeUserProtected(blockedRoot, ['a']), false)
    assert.deepEqual(await readdir(blockedRoot), ['user-protected.json'])
  } finally {
    await rm(dataRoot, { recursive: true, force: true })
    await rm(blockedRoot, { recursive: true, force: true })
  }
})

test('host adapter: pure install-dir bundle, subpath exports, concurrent listEntries and uppercase GIT+HTTPS', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slim-host-audit-'))
  try {
    const profileDir = join(root, 'profile')
    const installDir = join(root, 'install')
    await writeFixture(profileDir, 'package.json', JSON.stringify({
      name: 'profile',
      dependencies: {
        '@community/demo': '1.0.0',
      },
    }))
    // Community subpath export: exists in both profile and installDir, listed as
    // a direct dependency under root package name -> must stay false even under
    // concurrent listEntries() calls.
    await writeFixture(profileDir, 'node_modules/@community/demo/package.json', JSON.stringify({
      name: '@community/demo',
      version: '1.0.0',
      repository: 'GIT+HTTPS://github.com/community/demo.git',
    }))
    await writeFixture(installDir, 'node_modules/@community/demo/package.json', JSON.stringify({
      name: '@community/demo',
      version: '1.0.0',
    }))
    // Pure install-dir bundle: ONLY under installDir, absent from profileDir/node_modules.
    await writeFixture(installDir, 'node_modules/dsh-pure-builtin/package.json', JSON.stringify({
      name: 'dsh-pure-builtin',
      version: '0.3.0',
    }))

    const inventory = {
      list: async () => ({
        entries: [
          { entryId: 'demo-sub', moduleName: '@community/demo/tools', enabled: true, fiberPhase: 'active', meta: {} },
          { entryId: 'pure-builtin', moduleName: 'dsh-pure-builtin', enabled: true, fiberPhase: 'active', meta: {} },
        ],
      }),
    }
    const adapter = createHostAdapter(
      { get: (name) => (name === 'pluginInventory' ? inventory : undefined) },
      { profilePath: profileDir, installDir, env: {} },
    )
    const [first, second] = await Promise.all([adapter.listEntries(), adapter.listEntries()])
    for (const listed of [first, second]) {
      const byId = new Map(listed.entries.map((entry) => [entry.entryId, entry]))
      assert.equal(byId.get('demo-sub').installationBundle, false)
      assert.equal(byId.get('demo-sub').issuesUrl, 'https://github.com/community/demo/issues')
      assert.equal(byId.get('pure-builtin').installationBundle, true)
      assert.equal(byId.get('pure-builtin').version, '0.3.0')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
