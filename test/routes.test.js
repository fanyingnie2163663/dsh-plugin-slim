import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostAdapter, normalizeEntryId, protectReasonFor, resolvePatchPath } from '../lib/host.js'
import { PATCH_INVALID_ENCODING_MESSAGE, createPatchStore } from '../lib/patch.js'
import { createRoutes, ROUTE_PATHS } from '../lib/routes.js'
import { SELF_VERSION } from '../lib/checkup.js'
import { readGithubStarsCache, readReleaseCache, readUserProtected, userProtectedPath, writeUserProtected } from '../lib/compat.js'
import { clearPackageScanCache } from '../lib/attribution.js'

const NOW = '2026-12-07T03:00:00.000Z'

const DEFAULT_PATCH = [
  '- id: demo-heavy-idle',
  '  disabled: false',
  '- id: demo-translator',
  '  disabled: false',
  '',
].join('\n')

// Task 21 six-tier scan-intensity ladder contract (SSOT: lib/attribution.js
// SCAN_INTENSITY_TIERS). Order matters: the 400 message must list all six tiers
// in ladder order.
const SCAN_INTENSITY_IDS = ['light', 'standard', 'plus', 'deep', 'ultra', 'max']
const SCAN_INTENSITY_IDS_TEXT = SCAN_INTENSITY_IDS.map((id) => "'" + id + "'").join(' / ')
const REPORT_INTENSITY_ERROR = 'intensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT
const MAIN_INTENSITY_ERROR = 'mainIntensity 只支持 ' + SCAN_INTENSITY_IDS_TEXT
const DEEP_SCAN_INTENSITY_ERROR = "intensity 只支持 'deep' 或 'max'"

function baseEntries() {
  return [
    { entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', version: '1.2.0', enabled: true, canToggle: true },
    { entryId: 'demo-translator', name: 'dsh-demo-translator', version: '0.3.0', enabled: true, canToggle: true },
    { entryId: 'ui-chat', name: 'dsh-ui-chat', enabled: true, canToggle: true },
    { entryId: 'demo-expression', name: 'dsh-demo-expression', enabled: true, expressionManaged: true },
  ]
}

async function setup(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'slim-routes-'))
  const profileDir = join(dir, 'profile')
  await mkdir(profileDir, { recursive: true })
  const patchPath = options.patchPathOverride ?? join(profileDir, 'cordis.patch.yml')
  if (options.patchContent !== null) {
    await writeFile(patchPath, options.patchContent ?? DEFAULT_PATCH, 'utf8')
  }
  const basePatchStore = createPatchStore({ backupDir: join(dir, 'data') })
  const patchStore = typeof options.wrapPatchStore === 'function' ? options.wrapPatchStore(basePatchStore) : basePatchStore
  const entries = options.entries ?? baseEntries()
  const userProtectRoot = options.userProtectRoot ?? options.dataRoot ?? join(dir, 'data')
  if (Array.isArray(options.userProtectedIds) && options.userProtectedIds.length > 0) {
    await writeUserProtected(userProtectRoot, options.userProtectedIds)
  }
  const host = {
    patchPath: () => (options.patchPath === null ? null : options.patchPath ?? patchPath),
    profilePath: () => (options.profilePath === null ? '' : options.profilePath ?? profileDir),
    listEntries: async () => ({ entries: typeof entries === 'function' ? entries() : entries, warnings: [] }),
    listTools: async () => ({ tools: options.tools ?? [], warnings: [] }),
    sessionEvents: () => (options.sessionEvents === undefined ? null : options.sessionEvents),
    runtimeVersion: () => options.runtimeVersion ?? null,
    readExemptions: async () => options.exemptions ?? {},
    releaseCache: async () => options.releaseCache ?? {},
    dataRoot: () => options.dataRoot ?? join(dir, 'data'),
    readUserProtected: async () => readUserProtected(userProtectRoot),
    writeUserProtected: async (ids) => {
      if (options.userProtectWriteFails === true) return false
      return writeUserProtected(userProtectRoot, ids)
    },
    takeWarnings: () => [],
    getDiagnostics: typeof options.getDiagnostics === 'function' ? options.getDiagnostics : undefined,
    ...(typeof options.listBundleMembership === 'function' ? { listBundleMembership: options.listBundleMembership } : {}),
  }
  const routes = createRoutes({
    host,
    patchStore,
    now: typeof options.now === 'function' ? options.now : () => new Date(NOW),
    ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
    ...(typeof options.githubStarsTtlMs === 'number' ? { githubStarsTtlMs: options.githubStarsTtlMs } : {}),
    ...(typeof options.githubStarsFailureCooldownMs === 'number'
      ? { githubStarsFailureCooldownMs: options.githubStarsFailureCooldownMs }
      : {}),
  })
  const byPath = new Map(routes.map((route) => [route.path, route]))
  const call = async (path, payload) => {
    const route = byPath.get(path)
    assert.ok(route, 'route exists: ' + path)
    return route.handler(payload)
  }
  const readPatch = () => readFile(patchPath, 'utf8')
  return {
    dir,
    profileDir,
    patchPath,
    patchStore,
    routes,
    host,
    call,
    readPatch,
    entries,
    userProtectRoot,
    readUserProtected: () => readUserProtected(userProtectRoot),
  }
}

/**
 * Wrap a patch store so the first writePatch() finds the file externally
 * rewritten at the last moment: the exact TOCTOU window between the handler's
 * pre-write read and writePatch's critical section. A correct implementation
 * must refuse the write and leave the external edit untouched.
 */
function tamperBeforeWrite(base, state) {
  return {
    ...base,
    writePatch: async (input) => {
      if (state.external !== '' && state.tampered !== true) {
        await writeFile(input.patchPath, state.external, 'utf8')
        state.tampered = true
      }
      return base.writePatch(input)
    },
  }
}

test('createRoutes: exposes exactly the eleven contract routes', async () => {
  const routeSet = await setup()
  try {
    assert.deepEqual(
      routeSet.routes.map((route) => [route.method, route.path]),
      [
        ['GET', '/api/plugin-slim/report'],
        ['POST', '/api/plugin-slim/toggle'],
        ['POST', '/api/plugin-slim/sleep-idle'],
        ['POST', '/api/plugin-slim/undo'],
        ['POST', '/api/plugin-slim/deep-scan'],
        ['GET', '/api/plugin-slim/quick-check'],
        ['POST', '/api/plugin-slim/check-releases'],
        ['POST', '/api/plugin-slim/upgrade'],
        ['POST', '/api/plugin-slim/install-skill-slim'],
        ['POST', '/api/plugin-slim/user-protect'],
        ['GET', '/api/plugin-slim/github-stars'],
      ],
    )
    assert.deepEqual(ROUTE_PATHS, {
      report: '/api/plugin-slim/report',
      deepScan: '/api/plugin-slim/deep-scan',
      toggle: '/api/plugin-slim/toggle',
      sleepIdle: '/api/plugin-slim/sleep-idle',
      undo: '/api/plugin-slim/undo',
      quickCheck: '/api/plugin-slim/quick-check',
      checkReleases: '/api/plugin-slim/check-releases',
      upgrade: '/api/plugin-slim/upgrade',
      installSkillSlim: '/api/plugin-slim/install-skill-slim',
      userProtect: '/api/plugin-slim/user-protect',
      githubStars: '/api/plugin-slim/github-stars',
    })
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('createRoutes: writes require a confirmed host identity; read-only checkup routes stay optional', async () => {
  const routeSet = await setup()
  try {
    assert.deepEqual(
      routeSet.routes.filter((route) => route.hostIdentity === 'required').map((route) => route.path).sort(),
      [
        '/api/plugin-slim/install-skill-slim',
        '/api/plugin-slim/sleep-idle',
        '/api/plugin-slim/toggle',
        '/api/plugin-slim/undo',
        '/api/plugin-slim/upgrade',
        '/api/plugin-slim/user-protect',
      ],
      'sleep, restore, upgrade, skill install and user-protect must all fail closed without host confirmation',
    )
    assert.deepEqual(
      routeSet.routes.filter((route) => route.hostIdentity === 'optional').map((route) => route.path).sort(),
      [
        '/api/plugin-slim/check-releases',
        '/api/plugin-slim/deep-scan',
        '/api/plugin-slim/github-stars',
        '/api/plugin-slim/quick-check',
        '/api/plugin-slim/report',
      ],
      'read-only checkup routes keep the loopback compatibility fallback',
    )
    for (const route of routeSet.routes) {
      assert.ok(route.hostIdentity === 'required' || route.hostIdentity === 'optional', route.path)
    }
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: returns the full report with honest unknown usage', async () => {
  const routeSet = await setup()
  try {
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    assert.equal(response.json.generatedAt, NOW)
    assert.equal(response.json.summary.totalPlugins, 4)
    assert.equal(response.json.summary.usageKnown, false)
    assert.equal(response.json.summary.patchPath, routeSet.patchPath)
    assert.equal(response.json.summary.patchWritable, true)
    assert.equal(Array.isArray(response.json.plugins), true)
    assert.equal(Array.isArray(response.json.unattributedTools), true)
    assert.equal(response.json.latestSnapshot, null)
    assert.equal(response.json.warnings.some((warning) => warning.includes('用量')), true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: hasClientPanel is returned as a strict boolean (task 10 A2)', async () => {
  const routeSet = await setup({
    entries: [
      { entryId: 'panel-plugin', name: 'pkg-panel', enabled: true, canToggle: true, hasClientPanel: true },
      { entryId: 'plain-plugin', name: 'pkg-plain', enabled: true, canToggle: true, hasClientPanel: false },
      { entryId: 'default-plugin', name: 'pkg-default', enabled: true, canToggle: true },
    ],
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    const byId = new Map(response.json.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('panel-plugin').hasClientPanel, true)
    assert.equal(byId.get('plain-plugin').hasClientPanel, false)
    // Missing package metadata defaults to false instead of undefined/null.
    assert.equal(byId.get('default-plugin').hasClientPanel, false)
    for (const plugin of response.json.plugins) assert.equal(typeof plugin.hasClientPanel, 'boolean')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: sleeps one plugin and reports a restorable snapshot', async () => {
  const routeSet = await setup()
  try {
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.changed, true)
    assert.match(response.json.snapshotId, /^snap-[A-Za-z0-9_-]+$/)
    assert.deepEqual(response.json.applied, {
      entryId: 'demo-heavy-idle',
      name: 'dsh-demo-heavy-idle',
      disabled: true,
      cancelledPending: false,
    })
    // No hot reload in this mock (listEntries keeps enabled: true after the
    // write): the config is written but this session has not applied it yet.
    assert.equal(response.json.effectiveNow, false)
    assert.equal(response.json.hotReloadHint, '配置已写入并自动备份；若宿主启用了实时重载，通常数秒内自动生效，否则重启 DSH 后生效。')
    assert.equal(response.json.report.latestSnapshot.id, response.json.snapshotId)
    assert.equal(response.json.report.latestSnapshot.count, 1)
    assert.equal(response.json.report.latestSnapshot.summary, '休眠 dsh-demo-heavy-idle')
    const content = await routeSet.readPatch()
    assert.match(content, /- id: demo-heavy-idle\n  disabled: true/)
    assert.match(content, /- id: demo-translator\n  disabled: false/)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: waking a slept plugin writes disabled:false', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const woken = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: false })
    assert.equal(woken.status, 200)
    assert.equal(woken.json.changed, true)
    assert.match(await routeSet.readPatch(), /- id: demo-heavy-idle\n  disabled: false/)
    assert.equal(woken.json.report.latestSnapshot.count, 1)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: an already-applied state is a no-op without a new snapshot', async () => {
  const routeSet = await setup()
  try {
    await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    const before = await readFile(routeSet.patchPath, 'utf8')
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 200)
    assert.equal(response.json.changed, false)
    assert.equal(response.json.snapshotId, null)
    assert.equal(response.json.applied.cancelledPending, false)
    // Nothing was written: the hint must never claim a write or a restart.
    assert.equal(response.json.hotReloadHint, '配置里本来就是目标状态，本次没有写入文件。')
    assert.equal(await routeSet.readPatch(), before)
    assert.equal((await routeSet.patchStore.listSnapshots()).length, 1)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: 400 INVALID_INPUT for every malformed body', async () => {
  const routeSet = await setup()
  try {
    for (const body of [undefined, null, 'text', [], {}, { entryId: '' }, { entryId: '   ' }, { entryId: 5 }, { entryId: 'demo-heavy-idle' }, { entryId: 'demo-heavy-idle', disabled: 'true' }]) {
      const response = await routeSet.call('/api/plugin-slim/toggle', body)
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.equal(response.json.ok, false)
      assert.equal(response.json.code, 'INVALID_INPUT')
      assert.equal(typeof response.json.error, 'string')
    }
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: 403 PROTECTED_ENTRY for core and expression-managed rows', async () => {
  const routeSet = await setup()
  try {
    const core = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'ui-chat', disabled: true })
    assert.equal(core.status, 403)
    assert.equal(core.json.code, 'PROTECTED_ENTRY')
    const expression = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-expression', disabled: true })
    assert.equal(expression.status, 403)
    assert.equal(expression.json.code, 'PROTECTED_ENTRY')
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: 403 uses the live host protection state, not the client view', async () => {
  const entries = baseEntries()
  const routeSet = await setup({ entries })
  try {
    entries[0].protected = true
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 403)
    assert.equal(response.json.code, 'PROTECTED_ENTRY')
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: 404 for an unknown entry', async () => {
  const routeSet = await setup()
  try {
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'no-such-plugin', disabled: true })
    assert.equal(response.status, 404)
    assert.equal(response.json.code, 'ENTRY_NOT_FOUND')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: 409 PATCH_BLOCKED and 503 PATCH_UNAVAILABLE, 500 PATCH_WRITE_FAILED', async () => {
  const blocked = await setup({ patchContent: ['- id: !!js/expression "x"', '  disabled: true', ''].join('\n') })
  try {
    const response = await blocked.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 409)
    assert.equal(response.json.code, 'PATCH_BLOCKED')
  } finally {
    await rm(blocked.dir, { recursive: true, force: true })
  }

  const noPath = await setup({ patchPath: null })
  try {
    const response = await noPath.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 503)
    assert.equal(response.json.code, 'PATCH_UNAVAILABLE')
  } finally {
    await rm(noPath.dir, { recursive: true, force: true })
  }

  const unwritable = await setup({ patchPathOverride: join(tmpdir(), 'slim-missing-dir-' + Date.now(), 'cordis.patch.yml'), patchContent: null })
  try {
    const response = await unwritable.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 503)
    assert.equal(response.json.code, 'PATCH_UNAVAILABLE')
  } finally {
    await rm(unwritable.dir, { recursive: true, force: true })
  }

  const failing = await setup()
  try {
    failing.patchStore.writePatch = async () => {
      throw new Error('disk full')
    }
    const response = await failing.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 500)
    assert.equal(response.json.code, 'PATCH_WRITE_FAILED')
  } finally {
    await rm(failing.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: one atomic batch write, one snapshot, whole-batch undo', async () => {
  const routeSet = await setup()
  try {
    const response = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'demo-translator'] })
    assert.equal(response.status, 200)
    assert.equal(response.json.count, 2)
    assert.equal(response.json.changed, true)
    assert.deepEqual(
      response.json.applied.map((row) => row.entryId),
      ['demo-heavy-idle', 'demo-translator'],
    )
    assert.equal(response.json.effectiveNow, false)
    assert.equal(response.json.hotReloadHint, '配置已写入并自动备份；若宿主启用了实时重载，通常数秒内自动生效，否则重启 DSH 后生效。')
    const snapshots = await routeSet.patchStore.listSnapshots()
    assert.equal(snapshots.length, 1)
    const snapshot = await routeSet.patchStore.getSnapshot(response.json.snapshotId)
    assert.equal(snapshot.changes.length, 2)
    assert.equal(snapshot.summary, '批量休眠 2 个插件')
    const content = await routeSet.readPatch()
    assert.match(content, /- id: demo-heavy-idle\n  disabled: true/)
    assert.match(content, /- id: demo-translator\n  disabled: true/)

    const undo = await routeSet.call('/api/plugin-slim/undo', {})
    assert.equal(undo.status, 200)
    assert.equal(undo.json.restored, true)
    assert.equal(undo.json.alreadyRestored, false)
    assert.equal(undo.json.snapshotId, response.json.snapshotId)
    assert.match(undo.json.message, /批量休眠 2 个插件/)
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
    assert.equal(undo.json.report.latestSnapshot, null)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: validates the whole batch before any write', async () => {
  const routeSet = await setup()
  try {
    const protectedBatch = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'ui-chat'] })
    assert.equal(protectedBatch.status, 403)
    assert.equal(protectedBatch.json.code, 'PROTECTED_ENTRY')
    const missingBatch = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'no-such-plugin'] })
    assert.equal(missingBatch.status, 404)
    assert.equal(missingBatch.json.code, 'ENTRY_NOT_FOUND')
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
    assert.deepEqual(await routeSet.patchStore.listSnapshots(), [])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: 400 INVALID_INPUT for malformed entryIds', async () => {
  const routeSet = await setup()
  try {
    for (const body of [undefined, null, {}, { entryIds: [] }, { entryIds: 'demo-heavy-idle' }, { entryIds: [1] }, { entryIds: ['demo-heavy-idle', ''] }]) {
      const response = await routeSet.call('/api/plugin-slim/sleep-idle', body)
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.equal(response.json.code, 'INVALID_INPUT')
    }
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: an already-slept batch reports count 0 and writes nothing', async () => {
  const routeSet = await setup()
  try {
    await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'demo-translator'] })
    const before = await routeSet.readPatch()
    const again = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'demo-translator'] })
    assert.equal(again.status, 200)
    assert.equal(again.json.count, 0)
    assert.equal(again.json.changed, false)
    assert.equal(again.json.snapshotId, null)
    assert.equal(await routeSet.readPatch(), before)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: empty state, idempotent restore and error codes', async () => {
  const routeSet = await setup()
  try {
    const empty = await routeSet.call('/api/plugin-slim/undo', {})
    assert.equal(empty.status, 200)
    assert.deepEqual(
      { restored: empty.json.restored, alreadyRestored: empty.json.alreadyRestored, snapshotId: empty.json.snapshotId },
      { restored: false, alreadyRestored: false, snapshotId: null },
    )
    assert.equal(empty.json.message, '当前没有可撤销的操作快照')

    const slumber = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    const undo = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slumber.json.snapshotId })
    assert.equal(undo.status, 200)
    assert.equal(undo.json.restored, true)
    assert.equal(undo.json.alreadyRestored, false)
    assert.match(undo.json.message, /休眠 dsh-demo-heavy-idle/)

    const repeat = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slumber.json.snapshotId })
    assert.equal(repeat.status, 200)
    assert.equal(repeat.json.restored, true)
    assert.equal(repeat.json.alreadyRestored, true)
    assert.match(repeat.json.message, /此前已恢复/)

    const invalid = await routeSet.call('/api/plugin-slim/undo', { snapshotId: '../escape' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.json.code, 'INVALID_SNAPSHOT_ID')
    const nonString = await routeSet.call('/api/plugin-slim/undo', { snapshotId: 12 })
    assert.equal(nonString.status, 400)
    assert.equal(nonString.json.code, 'INVALID_SNAPSHOT_ID')
    const unknown = await routeSet.call('/api/plugin-slim/undo', { snapshotId: 'snap-unknown' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, 'SNAPSHOT_NOT_FOUND')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: 409 PATCH_BLOCKED, 503 PATCH_UNAVAILABLE and 500 PATCH_WRITE_FAILED', async () => {
  const blocked = await setup({ patchContent: ['- id: !!js/expression "x"', '  disabled: true', ''].join('\n') })
  try {
    const response = await blocked.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle'] })
    assert.equal(response.status, 409)
    assert.equal(response.json.code, 'PATCH_BLOCKED')
  } finally {
    await rm(blocked.dir, { recursive: true, force: true })
  }

  const noPath = await setup({ patchPath: null })
  try {
    const response = await noPath.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle'] })
    assert.equal(response.status, 503)
    assert.equal(response.json.code, 'PATCH_UNAVAILABLE')
  } finally {
    await rm(noPath.dir, { recursive: true, force: true })
  }

  const failing = await setup()
  try {
    failing.patchStore.writePatch = async () => {
      throw new Error('disk full')
    }
    const response = await failing.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle'] })
    assert.equal(response.status, 500)
    assert.equal(response.json.code, 'PATCH_WRITE_FAILED')
  } finally {
    await rm(failing.dir, { recursive: true, force: true })
  }
})

test('POST /undo: 500 PATCH_WRITE_FAILED when the restore itself fails', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    routeSet.patchStore.restoreSnapshot = async () => {
      throw new Error('restore boom')
    }
    const response = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId })
    assert.equal(response.status, 500)
    assert.equal(response.json.code, 'PATCH_WRITE_FAILED')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

/** Build a fake cordis ctx exposing only the named services. */
function fakeHostContext(services) {
  return { get: (name) => (Object.hasOwn(services, name) ? services[name] : undefined) }
}

test('host adapter: real loader Entry and dsh-session-query shapes stay honest', async () => {
  const toolCallTime = Date.parse('2026-12-06T00:00:00.000Z')
  const ctx = fakeHostContext({
    loader: {
      entries: async () => [
        { id: 'dsh-demo', options: { name: 'dsh-plugin-slim-demo', disabled: false } },
        { id: 'webserver', options: {} },
        { id: 'ui-group', options: { group: 'ui' } },
      ],
    },
    tools: {
      view: async () => ({
        visible: new Map([
          ['demo_tool', { name: 'demo_tool', description: '演示工具', parameters: { type: 'object' }, owner: 'dsh-plugin-slim-demo' }],
        ]),
      }),
    },
    sessionQuery: {
      listSessions: async () => [{ header: { id: 's1' }, live: true, persisted: true }],
      readSession: async () => ({ events: [{ type: 'tool/call', time: toolCallTime, data: { name: 'demo_tool' } }] }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-adapter-home') })
  const routeSet = createRoutes({ host: adapter, patchStore: null })
  const response = await routeSet.find((route) => route.path === ROUTE_PATHS.report).handler({})
  assert.equal(response.status, 200)
  const report = response.json
  assert.equal(report.summary.usageKnown, true)
  const demo = report.plugins.find((plugin) => plugin.entryId === 'dsh-demo')
  assert.equal(demo.name, 'dsh-plugin-slim-demo')
  assert.equal(demo.status, 'active-heavy')
  assert.equal(demo.used30d, 1)
  const base = report.plugins.find((plugin) => plugin.entryId === 'webserver')
  assert.equal(base.status, 'protected')
  assert.equal(base.canToggle, false)
  assert.equal(report.plugins.some((plugin) => plugin.entryId === 'ui-group'), false)
})

test('host adapter: a failing session read degrades usage to unknown, never to zero calls', async () => {
  const services = () => ({
    loader: { entries: async () => [{ id: 'demo', options: { name: 'dsh-demo-x' } }] },
    tools: {
      view: async () => ({ visible: new Map([['demo_tool', { name: 'demo_tool', owner: 'dsh-demo-x' }]]) }),
    },
  })
  const readFailure = createHostAdapter(
    fakeHostContext({
      ...services(),
      sessionQuery: {
        listSessions: async () => [{ header: { id: 's1' } }],
        readSession: async () => {
          throw new Error('log unreadable')
        },
      },
    }),
    { home: join(tmpdir(), 'slim-adapter-home') },
  )
  const listFailure = createHostAdapter(
    fakeHostContext({
      ...services(),
      sessionQuery: {
        listSessions: async () => {
          throw new Error('corpus unreadable')
        },
        readSession: async () => ({ events: [] }),
      },
    }),
    { home: join(tmpdir(), 'slim-adapter-home') },
  )
  for (const adapter of [readFailure, listFailure]) {
    const routeSet = createRoutes({ host: adapter, patchStore: null })
    const response = await routeSet.find((route) => route.path === ROUTE_PATHS.report).handler({})
    assert.equal(response.status, 200)
    assert.equal(response.json.summary.usageKnown, false)
    assert.equal(response.json.plugins.some((plugin) => plugin.status === 'idle-heavy'), false)
    const demo = response.json.plugins.find((plugin) => plugin.entryId === 'demo')
    assert.equal(demo.used30d, null)
    assert.equal(response.json.warnings.some((warning) => warning.includes('用量')), true)
  }
})

test('host adapter: pluginInventory {entries} shape with localized meta enrichment', async () => {
  const ctx = fakeHostContext({
    pluginInventory: {
      list: async () => ({
        entries: [
          {
            entryId: 'inv-1',
            moduleName: 'dsh-inv-demo',
            enabled: true,
            fiberPhase: 'active',
            meta: { version: '2.0.0', description: { zh: '中文简介', en: 'English intro' } },
          },
        ],
        managementAvailable: true,
      }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-inv-home') })
  const routeSet = createRoutes({ host: adapter, patchStore: null })
  const response = await routeSet.find((route) => route.path === ROUTE_PATHS.report).handler({})
  assert.equal(response.status, 200)
  const plugin = response.json.plugins.find((row) => row.entryId === 'inv-1')
  assert.equal(plugin.name, 'dsh-inv-demo')
  assert.equal(plugin.version, '2.0.0')
  assert.equal(plugin.description, '中文简介')
  assert.equal(response.json.summary.usageKnown, false)
})

test('host adapter: profile fallback merges installed packages with patch rows', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'slim-tier3-'))
  try {
    await writeFile(
      join(profileDir, 'package.json'),
      JSON.stringify({ dependencies: { 'dsh-better-sidebar': '^1.0.0', 'dsh-other': '^2.3.4' } }),
      'utf8',
    )
    await writeFile(
      join(profileDir, 'cordis.patch.yml'),
      ['- id: better-sidebar', '  name: dsh-better-sidebar', '  disabled: true', ''].join('\n'),
      'utf8',
    )
    const adapter = createHostAdapter(fakeHostContext({}), { profilePath: profileDir })
    const routeSet = createRoutes({ host: adapter, patchStore: null })
    const response = await routeSet.find((route) => route.path === ROUTE_PATHS.report).handler({})
    assert.equal(response.status, 200)
    assert.equal(response.json.summary.totalPlugins, 2)
    assert.deepEqual(response.json.plugins.map((plugin) => plugin.entryId).sort(), ['better-sidebar', 'dsh-other'])
    const sidebar = response.json.plugins.find((plugin) => plugin.entryId === 'better-sidebar')
    assert.equal(sidebar.name, 'dsh-better-sidebar')
    assert.equal(sidebar.status, 'sleeping')
  } finally {
    await rm(profileDir, { recursive: true, force: true })
  }
})

test('host adapter: profile fallback keeps a same-id patch row disabled state', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'slim-tier3-same-'))
  try {
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-same': '^1.0.0' } }), 'utf8')
    await writeFile(join(profileDir, 'cordis.patch.yml'), ['- id: dsh-same', '  name: dsh-same', '  disabled: true', ''].join('\n'), 'utf8')
    const adapter = createHostAdapter(fakeHostContext({}), { profilePath: profileDir })
    const routeSet = createRoutes({ host: adapter, patchStore: null })
    const response = await routeSet.find((route) => route.path === ROUTE_PATHS.report).handler({})
    assert.equal(response.status, 200)
    assert.equal(response.json.summary.totalPlugins, 1)
    const plugin = response.json.plugins[0]
    assert.equal(plugin.entryId, 'dsh-same')
    assert.equal(plugin.enabled, false)
    assert.equal(plugin.status, 'sleeping')
    assert.equal(plugin.source, 'patch')
  } finally {
    await rm(profileDir, { recursive: true, force: true })
  }
})

test('host adapter: runtime entry.disabled wins over an undefined options.disabled', async () => {
  const ctx = fakeHostContext({
    loader: {
      entries: async () => [
        { id: 'x', disabled: true, options: { name: 'dsh-x', disabled: undefined } },
        { id: 'y', disabled: false, options: { name: 'dsh-y', disabled: true } },
      ],
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-enabled-home') })
  const result = await adapter.listEntries()
  const byId = new Map(result.entries.map((entry) => [entry.entryId, entry]))
  assert.equal(byId.get('x').enabled, false)
  assert.equal(byId.get('y').enabled, true)
})

test('host protection: the 轻装自身 reason wins over the generic core list', () => {
  assert.equal(protectReasonFor({ entryId: 'plugin-slim', name: 'dsh-plugin-slim' }), '轻装自身，禁止休眠')
  assert.equal(protectReasonFor({ entryId: 'dsh-plugin-slim', name: 'dsh-plugin-slim' }), '轻装自身，禁止休眠')
  assert.equal(protectReasonFor({ entryId: 'x', name: 'dsh-plugin-slim' }), '轻装自身，禁止休眠')
  assert.equal(protectReasonFor({ entryId: 'ui-chat', name: '@deepseek-ai/dsh-web-ui' }), '宿主核心组件，休眠会导致 DSH 功能缺失')
})

test('host adapter: the newest sessions under the cap are read even when the list is unordered', async () => {
  const now = Date.now()
  const records = []
  // Old -> new order, 120 sessions, two days apart: the newest ones are last in
  // the host's list. Truncating before sorting would only read stale sessions.
  for (let index = 0; index < 120; index += 1) {
    const created = new Date(now - (120 - index) * 2 * 24 * 60 * 60 * 1000).toISOString()
    records.push({ header: { id: 's' + index, createdAt: created, updatedAt: created } })
  }
  const newestId = 's119'
  const ctx = fakeHostContext({
    loader: { entries: async () => [{ id: 'demo', options: { name: 'dsh-demo-session' } }] },
    tools: {
      view: async () => ({ visible: new Map([['demo_tool', { name: 'demo_tool', owner: 'dsh-demo-session' }]]) }),
    },
    sessionQuery: {
      listSessions: async () => records,
      readSession: async (id) => ({
        events: id === newestId ? [{ type: 'tool/call', time: now - 60 * 60 * 1000, data: { name: 'demo_tool' } }] : [],
      }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-session-home') })
  const routeSet = createRoutes({ host: adapter, patchStore: null })
  const report = (await routeSet.find((route) => route.path === ROUTE_PATHS.report).handler({})).json
  assert.equal(report.summary.usageKnown, true)
  const demo = report.plugins.find((plugin) => plugin.entryId === 'demo')
  assert.equal(demo.used30d, 1)
  assert.equal(demo.status, 'active-heavy')
})

test('host adapter: profile fallback tolerates !!js tags in cordis.patch.yml', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'slim-tier3-js-'))
  try {
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-js-row': '^1.0.0' } }), 'utf8')
    await writeFile(
      join(profileDir, 'cordis.patch.yml'),
      [
        '- id: js-row',
        '  name: dsh-js-row',
        '  config:',
        '    flag: !!js/function >',
        '      function () { return true }',
        '- id: expr-row',
        '  name: dsh-expr-row',
        '  disabled: !!js/expression "x"',
        '',
      ].join('\n'),
      'utf8',
    )
    const adapter = createHostAdapter(fakeHostContext({}), { profilePath: profileDir })
    const result = await adapter.listEntries()
    const byId = new Map(result.entries.map((entry) => [entry.entryId, entry]))
    assert.equal(byId.has('js-row'), true)
    assert.equal(byId.has('expr-row'), true)
    assert.equal(byId.get('expr-row').expressionManaged, true)
    assert.equal(byId.get('expr-row').protected, true)
    assert.equal(result.warnings.some((warning) => warning.includes('读取补丁文件插件行失败')), false)
    assert.equal(result.warnings.some((warning) => warning.includes('YAML 无法解析')), false)
  } finally {
    await rm(profileDir, { recursive: true, force: true })
  }
})

test('host protection: cordis virtual containers and include: prefixed core rows are locked', async () => {
  assert.equal(protectReasonFor({ entryId: 'include', name: 'cordis:include' }), 'DSH 加载器/热重载基础设施，禁止休眠')
  assert.equal(protectReasonFor({ entryId: 'ui-group', name: 'cordis:group' }), 'DSH 加载器/热重载基础设施，禁止休眠')
  assert.equal(protectReasonFor({ entryId: 'include' }), 'DSH 加载器/热重载基础设施，禁止休眠')
  assert.equal(protectReasonFor({ entryId: 'include:plugin-slim', name: 'dsh-plugin-slim' }), '轻装自身，禁止休眠')
  assert.equal(
    protectReasonFor({ entryId: 'include:ui-chat', name: 'include:ui-chat' }),
    '宿主核心组件，休眠会导致 DSH 功能缺失',
  )

  // Real DSH 0.2.2-rc.5 pluginInventory rows carry the include: hierarchy prefix.
  const ctx = fakeHostContext({
    pluginInventory: {
      list: async () => ({
        entries: [
          { entryId: 'include', name: 'cordis:include', enabled: true },
          { entryId: 'include:plugin-slim', moduleName: 'dsh-plugin-slim', enabled: true },
          { entryId: 'include:ui-chat', moduleName: 'dsh-ui-chat', enabled: true },
        ],
      }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-include-home') })
  const result = await adapter.listEntries()
  const byId = new Map(result.entries.map((entry) => [entry.entryId, entry]))
  // The inventory prefix is stripped so the id is a real patch target, while
  // protection still recognises the core row behind the bare id.
  assert.equal(byId.get('include').protected, true)
  assert.equal(byId.get('include').canToggle, false)
  assert.equal(byId.get('plugin-slim').protected, true)
  assert.equal(byId.get('plugin-slim').canToggle, false)
  assert.equal(byId.get('plugin-slim').protectReason, '轻装自身，禁止休眠')
  assert.equal(byId.get('ui-chat').protected, true)
  assert.equal(byId.get('ui-chat').canToggle, false)
  assert.equal(byId.get('ui-chat').protectReason, '宿主核心组件，休眠会导致 DSH 功能缺失')
})

test('host adapter: a non-empty pluginInventory stops the profile package.json fallback', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'slim-inventory-tier-'))
  try {
    // Tier 3 would add both packages again under their bare names.
    await writeFile(
      join(profileDir, 'package.json'),
      JSON.stringify({ dependencies: { 'dsh-plugin-slim': '^0.1.0', 'dsh-other': '^2.3.4' } }),
      'utf8',
    )
    await writeFile(join(profileDir, 'cordis.patch.yml'), ['- id: other', '  name: dsh-other', '  disabled: true', ''].join('\n'), 'utf8')
    const ctx = fakeHostContext({
      pluginInventory: {
        list: async () => ({ entries: [{ entryId: 'include:plugin-slim', moduleName: 'dsh-plugin-slim', enabled: true }] }),
      },
    })
    const adapter = createHostAdapter(ctx, { profilePath: profileDir })
    const result = await adapter.listEntries()
    assert.equal(result.entries.length, 1)
    assert.equal(result.entries[0].entryId, 'plugin-slim')
    assert.equal(result.entries[0].name, 'dsh-plugin-slim')
    assert.equal(result.entries[0].protected, true)
    assert.equal(result.entries.filter((entry) => entry.name === 'dsh-plugin-slim').length, 1)
    assert.equal(result.entries.some((entry) => entry.source === 'npm'), false)
  } finally {
    await rm(profileDir, { recursive: true, force: true })
  }
})

test('host adapter: loader.entries() may return an Iterable instead of an Array', async () => {
  const setCtx = fakeHostContext({
    loader: {
      entries: async () =>
        new Set([
          { id: 'iter-a', options: { name: 'dsh-iter-a' } },
          { id: 'iter-b', options: { name: 'dsh-iter-b' } },
        ]),
    },
  })
  const setAdapter = createHostAdapter(setCtx, { home: join(tmpdir(), 'slim-iter-home') })
  const setResult = await setAdapter.listEntries()
  assert.deepEqual(setResult.entries.map((entry) => entry.entryId).sort(), ['iter-a', 'iter-b'])

  const mapCtx = fakeHostContext({
    loader: {
      entries: async () => new Map([['iter-c', { id: 'iter-c', options: { name: 'dsh-iter-c' } }]]).values(),
    },
  })
  const mapAdapter = createHostAdapter(mapCtx, { home: join(tmpdir(), 'slim-iter-home') })
  const mapResult = await mapAdapter.listEntries()
  assert.deepEqual(mapResult.entries.map((entry) => entry.entryId), ['iter-c'])
})

test('normalizeEntryId: strips only the include: hierarchy prefix', () => {
  assert.equal(normalizeEntryId('include:slim-accept-dummy'), 'slim-accept-dummy')
  assert.equal(normalizeEntryId('include:plugin-slim'), 'plugin-slim')
  assert.equal(normalizeEntryId('include'), 'include')
  assert.equal(normalizeEntryId('include:'), 'include:')
  assert.equal(normalizeEntryId('cordis:include'), 'cordis:include')
  assert.equal(normalizeEntryId(''), '')
  assert.equal(normalizeEntryId(undefined), '')
})

test('host adapter: include: prefixed loader ids normalize and POST /toggle writes the bare patch id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-normalize-toggle-'))
  try {
    const profileDir = join(dir, 'profile')
    await mkdir(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    await writeFile(patchPath, DEFAULT_PATCH, 'utf8')
    const ctx = fakeHostContext({
      loader: { entries: async () => [{ id: 'include:demo-x', options: { name: 'dsh-demo-x' } }] },
    })
    const adapter = createHostAdapter(ctx, { patchPath, profilePath: profileDir })
    const listed = await adapter.listEntries()
    assert.equal(listed.entries.length, 1)
    assert.equal(listed.entries[0].entryId, 'demo-x')
    assert.equal(listed.entries[0].name, 'dsh-demo-x')
    assert.equal(listed.entries[0].canToggle, true)

    const patchStore = createPatchStore({ backupDir: join(dir, 'data') })
    const routes = createRoutes({ host: adapter, patchStore, now: () => new Date(NOW) })
    const toggle = routes.find((route) => route.path === ROUTE_PATHS.toggle)
    const response = await toggle.handler({ entryId: 'demo-x', disabled: true })
    assert.equal(response.status, 200)
    assert.equal(response.json.changed, true)
    assert.equal(response.json.applied.entryId, 'demo-x')
    const content = await readFile(patchPath, 'utf8')
    assert.match(content, /- id: demo-x\n  disabled: true/)
    assert.equal(content.includes('include:demo-x'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host adapter: include: prefixed pluginInventory ids normalize to the bare entry id', async () => {
  const ctx = fakeHostContext({
    pluginInventory: {
      list: async () => ({ entries: [{ entryId: 'include:demo-y', moduleName: 'dsh-demo-y', enabled: true }] }),
    },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-normalize-inventory-home') })
  const result = await adapter.listEntries()
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].entryId, 'demo-y')
  assert.equal(result.entries[0].name, 'dsh-demo-y')
  assert.equal(result.entries[0].canToggle, true)
})

test('host adapter: a bare include loader row keeps the include entry id and stays protected', async () => {
  const ctx = fakeHostContext({
    loader: { entries: async () => [{ id: 'include', name: 'cordis:include' }] },
  })
  const adapter = createHostAdapter(ctx, { home: join(tmpdir(), 'slim-normalize-include-home') })
  const result = await adapter.listEntries()
  assert.equal(result.entries.length, 1)
  const include = result.entries[0]
  assert.equal(include.entryId, 'include')
  assert.equal(include.protected, true)
  assert.equal(include.canToggle, false)
  assert.equal(include.protectReason, 'DSH 加载器/热重载基础设施，禁止休眠')
})

test('POST /toggle: effectiveNow is true when the running host already reflects the write', async () => {
  let runtimeDisabled = false
  const entries = () => [
    { entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', enabled: !runtimeDisabled, canToggle: true },
    { entryId: 'demo-translator', name: 'dsh-demo-translator', enabled: true, canToggle: true },
  ]
  const routeSet = await setup({ entries })
  try {
    // Simulate a host that applies the patch row immediately (hot reload).
    const writePatch = routeSet.patchStore.writePatch.bind(routeSet.patchStore)
    routeSet.patchStore.writePatch = async (input) => {
      const id = await writePatch(input)
      runtimeDisabled = true
      return id
    }
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 200)
    assert.equal(response.json.changed, true)
    assert.equal(response.json.effectiveNow, true)
    assert.equal(response.json.hotReloadHint, '配置已更新并在当前会话生效。')
    const plugin = response.json.report.plugins.find((row) => row.entryId === 'demo-heavy-idle')
    assert.equal(plugin.enabled, false)
    assert.equal(plugin.configuredEnabled, false)
    assert.equal(plugin.pendingRestart, false)
    assert.equal(response.json.report.summary.pendingRestartPlugins, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: an external change yields 409 UNDO_CONFLICT without destroying it', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const external = (await routeSet.readPatch()) + '- id: freshly-installed\n  disabled: false\n'
    await writeFile(routeSet.patchPath, external, 'utf8')

    const response = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId })
    assert.equal(response.status, 409)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.code, 'UNDO_CONFLICT')
    assert.equal(response.json.snapshotId, slept.json.snapshotId)
    assert.equal(response.json.canRevertChanges, true)
    assert.match(response.json.error, /外部修改/)
    assert.match(response.json.error, /本次未修改任何配置/)
    assert.match(response.json.detail, /expectedHash/)
    assert.match(response.json.detail, /currentExisted: true/)
    // No blind overwrite and the snapshot is still the pending undo.
    assert.equal(await routeSet.readPatch(), external)
    assert.equal((await routeSet.patchStore.latestSnapshot()).id, slept.json.snapshotId)
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, false)
    // The report warns in advance, before the user clicks undo.
    const report = (await routeSet.call('/api/plugin-slim/report')).json
    assert.equal(report.latestSnapshot.externalModified, true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: revert-changes restores only the affected rows and keeps external config', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const external = (await routeSet.readPatch()) + '- id: freshly-installed\n  disabled: false\n'
    await writeFile(routeSet.patchPath, external, 'utf8')

    const response = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: slept.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.restored, true)
    assert.equal(response.json.mode, 'revert-changes')
    assert.equal(response.json.changed, true)
    assert.equal(response.json.revertedSnapshotId, slept.json.snapshotId)
    assert.match(response.json.snapshotId, /^snap-[A-Za-z0-9_-]+$/)
    assert.equal(response.json.effectiveNow, true)
    assert.equal(response.json.hotReloadHint, '配置已更新并在当前会话生效。')

    const content = await routeSet.readPatch()
    // Only the affected row goes back; the externally added plugin row survives.
    assert.match(content, /- id: demo-heavy-idle\n  disabled: false/)
    assert.match(content, /- id: freshly-installed\n  disabled: false/)

    // The original snapshot is handled; the surgical write is itself undoable.
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, true)
    assert.equal((await routeSet.patchStore.latestSnapshot()).id, response.json.snapshotId)
    const newSnapshot = await routeSet.patchStore.getSnapshot(response.json.snapshotId)
    assert.equal(newSnapshot.summary, '安全撤销：仅恢复受影响插件')
    assert.equal(newSnapshot.changes[0].entryId, 'demo-heavy-idle')
    assert.equal(newSnapshot.changes[0].disabled, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: an unknown mode is rejected before any file access', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    const before = await routeSet.readPatch()
    for (const mode of ['force', 'rewrite', 7]) {
      const response = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId, mode })
      assert.equal(response.status, 400, JSON.stringify(mode))
      assert.equal(response.json.code, 'INVALID_INPUT')
    }
    assert.equal(await routeSet.readPatch(), before)
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: the pre-sleep footprint is remembered and shows after a restart only', async () => {
  const tools = [{ name: 'heavy_tool', description: '重工具', parameters: { type: 'object' }, owner: 'dsh-demo-heavy-idle' }]
  const routeSet = await setup({ tools })
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const snapshot = await routeSet.patchStore.getSnapshot(slept.json.snapshotId)
    assert.equal(snapshot.changes[0].previousDisabled, false)
    const before = slept.json.report.plugins.find((row) => row.entryId === 'demo-heavy-idle')
    assert.ok(before.alwaysLoadedTools >= 1)
    assert.deepEqual(snapshot.changes[0].preSleepFootprint, {
      alwaysLoadedTools: before.alwaysLoadedTools,
      deferredTools: before.deferredTools,
      alwaysLoadedChars: before.alwaysLoadedChars,
      alwaysLoadedTokens: before.alwaysLoadedTokens,
    })

    // Simulated restart: the slept plugin now registers no tools at all, so the
    // report must fall back to the recorded footprint without inflating totals.
    const restartHost = {
      patchPath: () => routeSet.patchPath,
      profilePath: () => routeSet.profileDir,
      listEntries: async () => ({
        entries: [
          { entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', enabled: false, canToggle: true },
          { entryId: 'demo-translator', name: 'dsh-demo-translator', enabled: true, canToggle: true },
        ],
        warnings: [],
      }),
      listTools: async () => ({ tools: [], warnings: [] }),
      sessionEvents: () => null,
    }
    const restartStore = createPatchStore({ backupDir: join(routeSet.dir, 'data') })
    const routes = createRoutes({ host: restartHost, patchStore: restartStore, now: () => new Date(NOW) })
    const report = (await routes.find((route) => route.path === ROUTE_PATHS.report).handler({})).json
    const sleptRow = report.plugins.find((row) => row.entryId === 'demo-heavy-idle')
    assert.equal(sleptRow.status, 'sleeping')
    assert.equal(sleptRow.tools.length, 0)
    assert.deepEqual(sleptRow.lastKnownFootprint, snapshot.changes[0].preSleepFootprint)
    assert.equal(sleptRow.alwaysLoadedTools, 0)
    assert.equal(report.summary.alwaysLoadedTools, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: host diagnostics drive dataComplete, reasons and the usage window label', async () => {
  const routeSet = await setup({
    getDiagnostics: () => ({ entriesDegraded: true, toolsDegraded: false, usageTruncated: true }),
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    assert.equal(response.json.summary.dataComplete, false)
    assert.deepEqual(response.json.summary.degradedReasons, [
      '未能读取完整插件列表，统计结果可能偏低',
      '未能读取历史会话调用记录，用量按未知处理',
    ])
    assert.equal(response.json.summary.usageTruncated, true)
    assert.equal(response.json.summary.usageWindowLabel, '最近 300 次会话')
    assert.equal(response.json.summary.snapshotsDir, join(routeSet.dir, 'data', 'snapshots'))
    assert.equal(response.json.summary.maxSnapshots, 20)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: revert-changes replays the pre-write patch state across a no-HMR sleep/wake pair', async () => {
  const routeSet = await setup()
  try {
    // No HMR in this mock: listEntries() keeps returning enabled: true even
    // after a write, so the runtime state is stale and the patch file is the
    // only truthful source for the pre-write disabled value.
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const sleptSnapshot = await routeSet.patchStore.getSnapshot(slept.json.snapshotId)
    assert.equal(sleptSnapshot.changes[0].previousDisabled, false)

    const woken = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: false })
    assert.equal(woken.status, 200)
    // The pre-write config was disabled: true although the host still reports
    // enabled: true. Recording the runtime value here would target disabled:
    // false and turn the revert-changes undo into a silent no-op.
    const wakeSnapshot = await routeSet.patchStore.getSnapshot(woken.json.snapshotId)
    assert.equal(wakeSnapshot.changes[0].previousDisabled, true)

    const external = (await routeSet.readPatch()) + '- id: freshly-installed\n  disabled: false\n'
    await writeFile(routeSet.patchPath, external, 'utf8')

    const response = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: woken.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.restored, true)
    assert.equal(response.json.changed, true)
    assert.equal(response.json.mode, 'revert-changes')
    assert.deepEqual(response.json.entries, [{ entryId: 'demo-heavy-idle', disabled: true }])
    // Restart is still pending in this mock, so the honest effect state is false.
    assert.equal(response.json.effectiveNow, false)
    const content = await routeSet.readPatch()
    assert.match(content, /- id: demo-heavy-idle\n  disabled: true/)
    // The externally installed row is preserved by the surgical undo.
    assert.match(content, /- id: freshly-installed\n  disabled: false/)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: 409 PATCH_CONFLICT when the patch file changes inside the write window', async () => {
  const external = DEFAULT_PATCH + '- id: freshly-installed\n  disabled: false\n'
  const tamper = { external, tampered: false }
  const routeSet = await setup({ wrapPatchStore: (base) => tamperBeforeWrite(base, tamper) })
  try {
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(tamper.tampered, true)
    assert.equal(response.status, 409)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.code, 'PATCH_CONFLICT')
    assert.match(response.json.error, /配置文件在写入前已被外部修改/)
    assert.match(response.json.error, /本次未写入任何配置/)
    assert.match(response.json.detail, /patchPath: /)
    assert.match(response.json.detail, /expectedExisted: true/)
    assert.match(response.json.detail, /currentExisted: true/)
    assert.match(response.json.detail, /expectedHash: [0-9a-f]{64}/)
    assert.match(response.json.detail, /currentHash: [0-9a-f]{64}/)
    // The external change survives, and a refused write leaves no snapshot behind.
    assert.equal(await routeSet.readPatch(), external)
    assert.deepEqual(await routeSet.patchStore.listSnapshots(), [])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: 409 PATCH_CONFLICT when the patch file changes inside the write window', async () => {
  const external = DEFAULT_PATCH + '- id: freshly-installed\n  disabled: false\n'
  const tamper = { external, tampered: false }
  const routeSet = await setup({ wrapPatchStore: (base) => tamperBeforeWrite(base, tamper) })
  try {
    const response = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'demo-translator'] })
    assert.equal(tamper.tampered, true)
    assert.equal(response.status, 409)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.code, 'PATCH_CONFLICT')
    assert.match(response.json.error, /配置文件在写入前已被外部修改/)
    assert.match(response.json.detail, /expectedExisted: true/)
    assert.match(response.json.detail, /currentExisted: true/)
    assert.match(response.json.detail, /expectedHash: [0-9a-f]{64}/)
    assert.match(response.json.detail, /currentHash: [0-9a-f]{64}/)
    // Whole-batch guarantee: the refused batch wrote nothing and kept no snapshot.
    assert.equal(await routeSet.readPatch(), external)
    assert.deepEqual(await routeSet.patchStore.listSnapshots(), [])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: revert-changes 409 PATCH_CONFLICT when the patch file changes inside the write window', async () => {
  const tamper = { external: '', tampered: false }
  const routeSet = await setup({ wrapPatchStore: (base) => tamperBeforeWrite(base, tamper) })
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    tamper.external = (await routeSet.readPatch()) + '- id: freshly-installed\n  disabled: false\n'
    const response = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: slept.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(tamper.tampered, true)
    assert.equal(response.status, 409)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.code, 'PATCH_CONFLICT')
    assert.match(response.json.error, /配置文件在写入前已被外部修改/)
    assert.match(response.json.detail, /expectedExisted: true/)
    assert.match(response.json.detail, /currentExisted: true/)
    assert.match(response.json.detail, /expectedHash: [0-9a-f]{64}/)
    assert.match(response.json.detail, /currentHash: [0-9a-f]{64}/)
    assert.equal(await routeSet.readPatch(), tamper.external)
    // The refused surgical undo must keep the original snapshot pending and add none.
    assert.equal((await routeSet.patchStore.listSnapshots()).length, 1)
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle and /sleep-idle: builtin/system host rows are 403 PROTECTED_ENTRY', async () => {
  const entries = [
    ...baseEntries(),
    { entryId: 'host-builtin', name: 'dsh-host-builtin', enabled: true, canToggle: true, builtin: true },
    { entryId: 'host-system', name: 'dsh-host-system', enabled: true, canToggle: true, system: true },
  ]
  const routeSet = await setup({ entries })
  try {
    for (const entryId of ['host-builtin', 'host-system']) {
      const toggle = await routeSet.call('/api/plugin-slim/toggle', { entryId, disabled: true })
      assert.equal(toggle.status, 403, entryId)
      assert.equal(toggle.json.ok, false)
      assert.equal(toggle.json.code, 'PROTECTED_ENTRY')
    }
    const builtinBatch = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle', 'host-builtin'] })
    assert.equal(builtinBatch.status, 403)
    assert.equal(builtinBatch.json.code, 'PROTECTED_ENTRY')
    const systemBatch = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['host-system'] })
    assert.equal(systemBatch.status, 403)
    assert.equal(systemBatch.json.code, 'PROTECTED_ENTRY')
    // Whole batch refused before any write: no partial config, no snapshot.
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
    assert.deepEqual(await routeSet.patchStore.listSnapshots(), [])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: PATCH_CONFLICT errors map to the shared 409 envelope with technical detail', async () => {
  const routeSet = await setup()
  try {
    const expectedHash = 'a'.repeat(64)
    const currentHash = 'b'.repeat(64)
    routeSet.patchStore.writePatch = async () => {
      const conflict = new Error('concurrent modification')
      conflict.code = 'PATCH_CONFLICT'
      conflict.patchPath = routeSet.patchPath
      conflict.expectedExisted = true
      conflict.currentExisted = true
      conflict.expectedHash = expectedHash
      conflict.currentHash = currentHash
      throw conflict
    }
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 409)
    assert.deepEqual(
      { code: response.json.code, error: response.json.error },
      {
        code: 'PATCH_CONFLICT',
        error: '配置文件在写入前已被外部修改（例如新装了插件、dshmarket 开关或手动编辑），为防止覆盖新改动，本次未写入任何配置。请先点击「重新体检」刷新状态后再试。',
      },
    )
    assert.equal(
      response.json.detail,
      'patchPath: <path>; expectedExisted: true; currentExisted: true; expectedHash: ' + expectedHash + '; currentHash: ' + currentHash,
    )
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('resolvePatchPath: 0.2.x multi-profile layouts never fall back to the global patch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'slim-resolve-home-'))
  try {
    await mkdir(join(home, 'profiles', 'default'), { recursive: true })
    // 0.2.x: profiles/ exists but no profile was located and there is no global
    // patch file: return '' instead of writing a file the host never loads.
    assert.equal(resolvePatchPath(fakeHostContext({}), { home, env: {} }), '')
    // An injected-but-empty profileContext is equally ambiguous.
    assert.equal(resolvePatchPath({ get: () => ({}) }, { home, env: {} }), '')
    // An explicit profilePath is always honoured.
    assert.equal(
      resolvePatchPath(fakeHostContext({}), { home, env: {}, profilePath: join(home, 'profiles', 'default') }),
      join(home, 'profiles', 'default', 'cordis.patch.yml'),
    )
    // A genuine 0.1.x global layout keeps the documented fallback.
    const globalHome = await mkdtemp(join(tmpdir(), 'slim-resolve-global-'))
    try {
      assert.equal(resolvePatchPath(fakeHostContext({}), { home: globalHome, env: {} }), join(globalHome, 'cordis.patch.yml'))
      await writeFile(join(globalHome, 'cordis.patch.yml'), '- id: demo\n', 'utf8')
      assert.equal(resolvePatchPath(fakeHostContext({}), { home: globalHome, env: {} }), join(globalHome, 'cordis.patch.yml'))
    } finally {
      await rm(globalHome, { recursive: true, force: true })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/** Rewrite one real snapshot file in place (used to simulate legacy/crafted snapshots). */
async function rewriteSnapshot(routeSet, snapshotId, mutate) {
  const snapshotPath = join(routeSet.patchStore.snapshotsDir, snapshotId + '.json')
  const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'))
  mutate(snapshot)
  await writeFile(snapshotPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
  return snapshot
}

test('POST /undo: a legacy snapshot without afterHash is 409 UNDO_CONFLICT and revert-changes still works (L3)', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    await rewriteSnapshot(routeSet, slept.json.snapshotId, (snapshot) => {
      delete snapshot.afterHash
      delete snapshot.afterExisted
    })
    const before = await routeSet.readPatch()

    const exact = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId })
    assert.equal(exact.status, 409)
    assert.equal(exact.json.code, 'UNDO_CONFLICT')
    assert.equal(exact.json.canRevertChanges, true)
    assert.match(exact.json.error, /早期版本/)
    assert.match(exact.json.error, /仅还原本次插件开关/)
    assert.match(exact.json.detail, /legacyNoHash: true/)
    // No blind whole-file overwrite: bytes and snapshot flag are untouched.
    assert.equal(await routeSet.readPatch(), before)
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, false)

    const reverted = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: slept.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(reverted.status, 200)
    assert.equal(reverted.json.ok, true)
    assert.equal(reverted.json.restored, true)
    assert.equal(reverted.json.changed, true)
    assert.match(await routeSet.readPatch(), /- id: demo-heavy-idle\n  disabled: false/)
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: revert-changes removes the row it created instead of leaving disabled:false (L1)', async () => {
  const entries = [...baseEntries(), { entryId: 'demo-new', name: 'dsh-demo-new', enabled: true, canToggle: true }]
  const routeSet = await setup({ entries })
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-new', disabled: true })
    assert.equal(slept.status, 200)
    const snapshot = await routeSet.patchStore.getSnapshot(slept.json.snapshotId)
    assert.equal(snapshot.changes[0].createdRow, true)
    assert.equal(snapshot.changes[0].insertedDisabled, true)
    assert.match(await routeSet.readPatch(), /- id: demo-new\n  disabled: true/)

    const reverted = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: slept.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(reverted.status, 200)
    assert.equal(reverted.json.changed, true)
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: revert-changes removes the disabled line it inserted (L1)', async () => {
  const patchWithoutDisabled = [
    '- id: demo-heavy-idle',
    '  name: dsh-demo-heavy-idle',
    '- id: demo-translator',
    '  disabled: false',
    '',
  ].join('\n')
  const routeSet = await setup({ patchContent: patchWithoutDisabled })
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const snapshot = await routeSet.patchStore.getSnapshot(slept.json.snapshotId)
    assert.equal(snapshot.changes[0].createdRow, false)
    assert.equal(snapshot.changes[0].insertedDisabled, true)
    assert.match(await routeSet.readPatch(), /- id: demo-heavy-idle\n  disabled: true\n  name:/)

    const reverted = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: slept.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(reverted.status, 200)
    assert.equal(reverted.json.changed, true)
    assert.equal(await routeSet.readPatch(), patchWithoutDisabled)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle on an unloaded row records previousDisabled=false so revert-changes restores the config (task 21 P1-8a)', async () => {
  const entries = [
    { entryId: 'demo-gate', name: 'dsh-demo-gate', enabled: false, configuredEnabled: true, fromProfileDepsOnly: true, canToggle: true },
  ]
  const routeSet = await setup({ entries, patchContent: '- id: another\n  disabled: false\n' })
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-gate', disabled: true })
    assert.equal(slept.status, 200)
    const snapshot = await routeSet.patchStore.getSnapshot(slept.json.snapshotId)
    assert.equal(snapshot.changes[0].previousDisabled, false)
    assert.match(await routeSet.readPatch(), /- id: demo-gate\n  disabled: true/)

    const reverted = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: slept.json.snapshotId,
      mode: 'revert-changes',
    })
    assert.equal(reverted.status, 200)
    assert.equal(reverted.json.changed, true)
    // The added row is removed, so the unloaded plugin returns to its original
    // enabled-in-config state instead of staying disabled forever.
    assert.equal(await routeSet.readPatch(), '- id: another\n  disabled: false\n')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST routes: a non-UTF-8 patch file is refused with 409 PATCH_BLOCKED (A1)', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const invalid = Buffer.from([0xff, 0xfe, 0x2d, 0x20, 0x69, 0x64])
    await writeFile(routeSet.patchPath, invalid)
    const cases = [
      ['/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: false }],
      ['/api/plugin-slim/sleep-idle', { entryIds: ['demo-translator'] }],
      ['/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId }],
      ['/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId, mode: 'revert-changes' }],
    ]
    for (const [path, payload] of cases) {
      const response = await routeSet.call(path, payload)
      assert.equal(response.status, 409, path)
      assert.equal(response.json.code, 'PATCH_BLOCKED', path)
      assert.equal(response.json.error, PATCH_INVALID_ENCODING_MESSAGE, path)
      assert.match(response.json.detail, /PATCH_INVALID_ENCODING/, path)
    }
    // The non-UTF-8 bytes are never rewritten and the snapshot stays pending.
    assert.deepEqual(await readFile(routeSet.patchPath), invalid)
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST routes: a write-time encoding race maps to 409 PATCH_BLOCKED (A1)', async () => {
  const routeSet = await setup()
  try {
    routeSet.patchStore.writePatch = async () => {
      const failure = new Error('encoding changed during the write window')
      failure.code = 'PATCH_INVALID_ENCODING'
      throw failure
    }
    const toggle = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(toggle.status, 409)
    assert.equal(toggle.json.code, 'PATCH_BLOCKED')
    assert.equal(toggle.json.error, PATCH_INVALID_ENCODING_MESSAGE)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST routes: a cross-process lock timeout maps to 409 PATCH_CONFLICT with lockTimeout fact', async () => {
  const routeSet = await setup()
  try {
    routeSet.patchStore.writePatch = async () => {
      const failure = new Error('lock busy')
      failure.code = 'PATCH_CONFLICT'
      failure.lockTimeout = true
      throw failure
    }
    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 409)
    assert.equal(response.json.code, 'PATCH_CONFLICT')
    assert.match(response.json.detail, /lockTimeout: true/)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: a snapshot patchPath outside the allowed roots is 409 PATCH_BLOCKED (L4)', async () => {
  const routeSet = await setup()
  const outsideDir = join(routeSet.dir, '..', 'slim-outside-' + Date.now())
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    await mkdir(outsideDir, { recursive: true })
    await rewriteSnapshot(routeSet, slept.json.snapshotId, (snapshot) => {
      snapshot.patchPath = join(outsideDir, 'cordis.patch.yml')
    })
    const before = await routeSet.readPatch()
    for (const payload of [
      { snapshotId: slept.json.snapshotId },
      { snapshotId: slept.json.snapshotId, mode: 'revert-changes' },
    ]) {
      const response = await routeSet.call('/api/plugin-slim/undo', payload)
      assert.equal(response.status, 409, JSON.stringify(payload))
      assert.equal(response.json.code, 'PATCH_BLOCKED', JSON.stringify(payload))
      assert.match(response.json.error, /不在允许的 DSH 目录范围内/, JSON.stringify(payload))
    }
    assert.equal(await routeSet.readPatch(), before)
    await assert.rejects(readFile(join(outsideDir, 'cordis.patch.yml'), 'utf8'), (error) => error.code === 'ENOENT')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('POST /undo: exact undo reports changed + entries and repeats idempotently (P2-1)', async () => {
  const routeSet = await setup()
  try {
    // One batch write -> two restored entries, in the snapshot's own order.
    const slept = await routeSet.call('/api/plugin-slim/sleep-idle', {
      entryIds: ['demo-heavy-idle', 'demo-translator'],
    })
    assert.equal(slept.status, 200)
    const snapshotId = slept.json.snapshotId
    const expectedEntries = [
      { entryId: 'demo-heavy-idle', disabled: false },
      { entryId: 'demo-translator', disabled: false },
    ]

    const first = await routeSet.call('/api/plugin-slim/undo', { snapshotId })
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.restored, true)
    assert.equal(first.json.alreadyRestored, false)
    // P2-1 contract: exact undo now reports changed + entries like revert-changes.
    assert.equal(first.json.changed, true)
    assert.equal(first.json.mode, 'exact')
    assert.equal(first.json.snapshotId, snapshotId)
    assert.deepEqual(first.json.entries, expectedEntries)
    assert.equal(typeof first.json.effectiveNow, 'boolean')
    assert.match(first.json.message, /已撤销/)
    assert.equal(typeof first.json.hotReloadHint, 'string')
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)

    const repeat = await routeSet.call('/api/plugin-slim/undo', { snapshotId })
    assert.equal(repeat.status, 200)
    assert.equal(repeat.json.ok, true)
    assert.equal(repeat.json.restored, true)
    assert.equal(repeat.json.alreadyRestored, true)
    // A second exact undo is a no-op: changed is false but the entries contract
    // stays identical so the client can still render the affected plugins.
    assert.equal(repeat.json.changed, false)
    assert.equal(repeat.json.mode, 'exact')
    assert.deepEqual(repeat.json.entries, expectedEntries)
    assert.match(repeat.json.message, /此前已恢复/)
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: cancelling a pending sleep reports cancelledPending and keeps the runtime state', async () => {
  const patchContent = ['- id: demo-heavy-idle', '  disabled: true', '- id: demo-translator', '  disabled: false', ''].join('\n')
  const routeSet = await setup({ patchContent })
  try {
    const initial = (await routeSet.call('/api/plugin-slim/report')).json
    const pendingRow = initial.plugins.find((row) => row.entryId === 'demo-heavy-idle')
    assert.equal(pendingRow.pendingRestart, true)
    assert.equal(pendingRow.configuredEnabled, false)

    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: false })
    assert.equal(response.status, 200)
    assert.equal(response.json.changed, true)
    assert.deepEqual(response.json.applied, {
      entryId: 'demo-heavy-idle',
      name: 'dsh-demo-heavy-idle',
      disabled: false,
      cancelledPending: true,
    })
    assert.equal(response.json.effectiveNow, true)
    assert.equal(response.json.hotReloadHint, '已取消待生效配置，保持当前运行状态，无需重启 DSH。')
    const snapshot = await routeSet.patchStore.getSnapshot(response.json.snapshotId)
    assert.equal(snapshot.summary, '取消待休眠 dsh-demo-heavy-idle')
    assert.equal(snapshot.changes[0].previousDisabled, true)
    assert.match(await routeSet.readPatch(), /- id: demo-heavy-idle\n  disabled: false/)
    const report = (await routeSet.call('/api/plugin-slim/report')).json
    assert.equal(report.plugins.find((row) => row.entryId === 'demo-heavy-idle').pendingRestart, false)
    assert.equal(report.summary.pendingRestartPlugins, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /toggle: cancelling a pending wake reports 取消待唤醒 and restores the asleep runtime state', async () => {
  const entries = [
    { entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', enabled: false, canToggle: true },
    { entryId: 'demo-translator', name: 'dsh-demo-translator', enabled: true, canToggle: true },
  ]
  const patchContent = ['- id: demo-heavy-idle', '  disabled: false', '- id: demo-translator', '  disabled: false', ''].join('\n')
  const routeSet = await setup({ entries, patchContent })
  try {
    const initial = (await routeSet.call('/api/plugin-slim/report')).json
    const pendingRow = initial.plugins.find((row) => row.entryId === 'demo-heavy-idle')
    assert.equal(pendingRow.enabled, false)
    assert.equal(pendingRow.configuredEnabled, true)
    assert.equal(pendingRow.pendingRestart, true)

    const response = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(response.status, 200)
    assert.equal(response.json.changed, true)
    assert.deepEqual(response.json.applied, {
      entryId: 'demo-heavy-idle',
      name: 'dsh-demo-heavy-idle',
      disabled: true,
      cancelledPending: true,
    })
    assert.equal(response.json.effectiveNow, true)
    assert.equal(response.json.hotReloadHint, '已取消待生效配置，保持当前运行状态，无需重启 DSH。')
    const snapshot = await routeSet.patchStore.getSnapshot(response.json.snapshotId)
    assert.equal(snapshot.summary, '取消待唤醒 dsh-demo-heavy-idle')
    assert.equal(snapshot.changes[0].previousDisabled, false)
    assert.match(await routeSet.readPatch(), /- id: demo-heavy-idle\n  disabled: true/)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: a read-only patch file is 503 PATCH_UNAVAILABLE before any restore (exact + revert-changes)', async () => {
  for (const mode of ['exact', 'revert-changes']) {
    const routeSet = await setup()
    try {
      const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
      assert.equal(slept.status, 200)
      const before = await routeSet.readPatch()
      routeSet.patchStore.isWritable = async () => false
      const payload = mode === 'exact' ? { snapshotId: slept.json.snapshotId } : { snapshotId: slept.json.snapshotId, mode }
      const response = await routeSet.call('/api/plugin-slim/undo', payload)
      assert.equal(response.status, 503, mode)
      assert.equal(response.json.ok, false, mode)
      assert.equal(response.json.code, 'PATCH_UNAVAILABLE', mode)
      assert.equal(response.json.error, '补丁文件不可写（可能没有写权限），本次未修改任何配置', mode)
      assert.match(response.json.detail, /^patchPath: /, mode)
      // Nothing was restored and the pending snapshot is still offered.
      assert.equal(await routeSet.readPatch(), before, mode)
      const snapshot = await routeSet.patchStore.getSnapshot(slept.json.snapshotId)
      assert.equal(snapshot.restored, false, mode)
      assert.equal((await routeSet.patchStore.listSnapshots()).length, 1, mode)
    } finally {
      await rm(routeSet.dir, { recursive: true, force: true })
    }
  }
})

test('POST /undo: a throwing isWritable is treated as read-only (503, no write)', async () => {
  const routeSet = await setup()
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    routeSet.patchStore.isWritable = async () => {
      throw new Error('access boom')
    }
    const response = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId })
    assert.equal(response.status, 503)
    assert.equal(response.json.code, 'PATCH_UNAVAILABLE')
    assert.equal((await routeSet.patchStore.getSnapshot(slept.json.snapshotId)).restored, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /undo: the read-only guard keeps 404 / 409 / alreadyRestored semantics', async () => {
  const routeSet = await setup()
  const outsideDir = join(routeSet.dir, '..', 'slim-undo-ro-' + Date.now())
  try {
    const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(slept.status, 200)
    const first = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId })
    assert.equal(first.status, 200)
    assert.equal(first.json.alreadyRestored, false)

    // A crafted out-of-root snapshot and a still-pending sleep are created while
    // the store is still writable; only then does the file become read-only.
    const sleptAgain = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-translator', disabled: true })
    assert.equal(sleptAgain.status, 200)
    await mkdir(outsideDir, { recursive: true })
    await rewriteSnapshot(routeSet, sleptAgain.json.snapshotId, (snapshot) => {
      snapshot.patchPath = join(outsideDir, 'cordis.patch.yml')
    })
    routeSet.patchStore.isWritable = async () => false

    // Idempotent repeat: an already-restored snapshot is a 200 no-op, not a 503.
    const repeat = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId })
    assert.equal(repeat.status, 200)
    assert.equal(repeat.json.ok, true)
    assert.equal(repeat.json.alreadyRestored, true)

    // 404 SNAPSHOT_NOT_FOUND keeps priority over the read-only guard.
    const unknown = await routeSet.call('/api/plugin-slim/undo', { snapshotId: 'snap-unknown' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, 'SNAPSHOT_NOT_FOUND')

    // 409 PATCH_BLOCKED for the out-of-root snapshot path, in both modes.
    for (const payload of [
      { snapshotId: sleptAgain.json.snapshotId },
      { snapshotId: sleptAgain.json.snapshotId, mode: 'revert-changes' },
    ]) {
      const response = await routeSet.call('/api/plugin-slim/undo', payload)
      assert.equal(response.status, 409, JSON.stringify(payload))
      assert.equal(response.json.code, 'PATCH_BLOCKED', JSON.stringify(payload))
    }
    assert.equal((await routeSet.patchStore.getSnapshot(sleptAgain.json.snapshotId)).restored, false)
    await assert.rejects(readFile(join(outsideDir, 'cordis.patch.yml'), 'utf8'), (error) => error.code === 'ENOENT')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('POST /undo: a patchStore without isWritable keeps the backwards-compatible fallback', async () => {
  for (const mode of ['exact', 'revert-changes']) {
    const routeSet = await setup()
    try {
      const slept = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
      assert.equal(slept.status, 200)
      routeSet.patchStore.isWritable = undefined
      const payload = mode === 'exact' ? { snapshotId: slept.json.snapshotId } : { snapshotId: slept.json.snapshotId, mode }
      const response = await routeSet.call('/api/plugin-slim/undo', payload)
      assert.equal(response.status, 200, mode)
      assert.equal(response.json.ok, true, mode)
      assert.equal(response.json.restored, true, mode)
      assert.equal(response.json.changed, true, mode)
    } finally {
      await rm(routeSet.dir, { recursive: true, force: true })
    }
  }
})




test('POST /deep-scan: 400/404 contract, single-flight 409 with automatic lock release', async () => {
  const routeSet = await setup()
  try {
    for (const payload of [undefined, null, 'x', [], {}, { entryId: '' }, { entryId: '   ' }, { entryId: 42 }]) {
      const response = await routeSet.call('/api/plugin-slim/deep-scan', payload)
      assert.equal(response.status, 400, JSON.stringify(payload))
      assert.equal(response.json.code, 'INVALID_INPUT')
    }
    const missing = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'missing-plugin' })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.code, 'ENTRY_NOT_FOUND')
    // The 404 above must have released the single-flight lock.
    const first = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-heavy-idle' })
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.entryId, 'demo-heavy-idle')
    assert.equal(first.json.name, 'dsh-demo-heavy-idle')
    assert.equal(first.json.scanMode, 'deep')
    assert.equal(typeof first.json.scanComplete, 'boolean')
    assert.equal(first.json.scanTruncated, false)
    assert.equal(first.json.scanReadFailed, false)
    assert.equal(first.json.scanReason, null)
    assert.equal(first.json.report.summary.totalPlugins, 4)
    assert.equal(first.json.report.plugins.some((plugin) => plugin.entryId === 'demo-heavy-idle'), true)

    // Single flight: while one deep scan is still awaiting host.listEntries(), a
    // second request is rejected immediately with 409 DEEP_SCAN_BUSY.
    let releaseEntries
    const originalListEntries = routeSet.host.listEntries
    routeSet.host.listEntries = async () => {
      await new Promise((resolve) => {
        releaseEntries = resolve
      })
      return { entries: baseEntries(), warnings: [] }
    }
    try {
      const inFlight = routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-heavy-idle' })
      await new Promise((resolve) => setImmediate(resolve))
      const busy = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-heavy-idle' })
      assert.equal(busy.status, 409)
      assert.equal(busy.json.code, 'DEEP_SCAN_BUSY')
      assert.equal(busy.json.error, '当前已有插件正在深度扫描，请等待完成后再试')
      assert.equal(typeof releaseEntries, 'function')
      releaseEntries()
      const settled = await inFlight
      assert.equal(settled.status, 200)
    } finally {
      routeSet.host.listEntries = originalListEntries
    }
    // ...and after the in-flight scan settled the lock admits the next request.
    const after = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-translator' })
    assert.equal(after.status, 200)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /deep-scan: read-only config, truncated plugin promoted, deep cache retained', async () => {
  const entries = [
    { entryId: 'deep-pack', name: 'pkg-deep', version: '1.0.0', enabled: true, canToggle: true },
    { entryId: 'deep-other', name: 'pkg-other', version: '1.0.0', enabled: true, canToggle: true },
  ]
  const tools = [{ name: 'deep_reg_tool', description: '深度扫描后应归因', parameters: { type: 'object' } }]
  const routeSet = await setup({
    entries,
    tools,
    sessionEvents: [],
    wrapPatchStore: (base) => ({ ...base, isWritable: async () => false }),
  })
  try {
    // 205 source files: the registration file sorts first, so the standard
    // 200-file budget still attributes the tool but truncates the scan.
    const packageDir = join(routeSet.profileDir, 'node_modules', 'pkg-deep')
    await mkdir(packageDir, { recursive: true })
    await writeFile(join(packageDir, 'a-register.js'), "defineTool({ name: 'deep_reg_tool', description: '深度扫描后应归因' })\n", 'utf8')
    for (let index = 0; index < 504; index += 1) {
      await writeFile(join(packageDir, 'src-' + String(index).padStart(3, '0') + '.js'), 'export {}\n', 'utf8')
    }
    const patchBefore = await routeSet.readPatch()
    const before = await routeSet.call('/api/plugin-slim/report')
    assert.equal(before.status, 200)
    assert.equal(before.json.summary.patchWritable, false)
    const beforeRow = before.json.plugins.find((plugin) => plugin.entryId === 'deep-pack')
    assert.equal(beforeRow.scanIncomplete, true)
    assert.equal(beforeRow.scanTruncated, true)
    assert.equal(beforeRow.scanReadFailed, false)
    assert.equal(beforeRow.scanMode, 'standard')
    assert.match(beforeRow.scanReason, /常规扫描触及上限/)
    assert.equal(beforeRow.status, 'heavy-unknown')
    assert.equal(beforeRow.used30d, 0)

    const deep = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'deep-pack' })
    assert.equal(deep.status, 200)
    assert.equal(deep.json.scanMode, 'deep')
    assert.equal(deep.json.scanComplete, true)
    assert.equal(deep.json.scanTruncated, false)
    assert.equal(deep.json.scanReadFailed, false)
    assert.equal(deep.json.scanReason, null)
    assert.equal(deep.json.status, 'idle-heavy')
    const deepRow = deep.json.report.plugins.find((plugin) => plugin.entryId === 'deep-pack')
    assert.equal(deepRow.scanMode, 'deep')
    assert.equal(deepRow.scanIncomplete, false)
    assert.equal(deepRow.status, 'idle-heavy')

    // Pure read-only: the patch file and the snapshot directory are untouched.
    assert.equal(await routeSet.readPatch(), patchBefore)
    assert.deepEqual(await routeSet.patchStore.listSnapshots(), [])

    // Every later regular report reuses the deep cache: no regression to
    // 'scan incomplete' while the file did not change.
    const after = await routeSet.call('/api/plugin-slim/report')
    const afterRow = after.json.plugins.find((plugin) => plugin.entryId === 'deep-pack')
    assert.equal(afterRow.scanMode, 'deep')
    assert.equal(afterRow.scanIncomplete, false)
    assert.equal(afterRow.status, 'idle-heavy')

    // A real file change invalidates the fingerprint: the next regular report
    // scans with the standard budget again and stays honest.
    await writeFile(join(packageDir, 'zz-new.js'), 'export {}\n', 'utf8')
    const stale = await routeSet.call('/api/plugin-slim/report')
    const staleRow = stale.json.plugins.find((plugin) => plugin.entryId === 'deep-pack')
    assert.equal(staleRow.scanMode, 'standard')
    assert.equal(staleRow.scanIncomplete, true)
    assert.equal(staleRow.status, 'heavy-unknown')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /quick-check: pure-local compatibility counts, severity and headline', async () => {
  const routeSet = await setup({
    runtimeVersion: '0.3.0-rc.1',
    exemptions: { 'dsh-exempt@1.0.0': ['0.3.0-rc.1'] },
    entries: [
      { entryId: 'bad-engine', name: 'dsh-bad-engine', version: '1.0.0', enabled: true, engines: { dsh: '^0.2.0' }, canToggle: true },
      {
        entryId: 'bad-peer',
        name: 'dsh-bad-peer',
        version: '1.0.0',
        enabled: true,
        peerDependencies: { '@deepseek-ai/dsh': '^0.2.0' },
        canToggle: true,
      },
      {
        entryId: 'rc',
        name: 'dsh-rc',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '>=0.3.0-rc.1 <0.3.0' },
        canToggle: true,
      },
      {
        entryId: 'good',
        name: 'dsh-good',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
        canToggle: true,
      },
      { entryId: 'sleeping', name: 'dsh-sleeping', version: '1.0.0', enabled: false, engines: { dsh: '^0.2.0' }, canToggle: true },
      { entryId: 'load', name: 'dsh-load', version: '1.0.0', enabled: true, fiberPhase: null, canToggle: true },
      {
        entryId: 'exempt',
        name: 'dsh-exempt',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
    ],
  })
  try {
    // The route must never consult the session corpus or the tool list.
    routeSet.host.listTools = () => {
      throw new Error('quick-check must not list tools')
    }
    routeSet.host.sessionEvents = () => {
      throw new Error('quick-check must not read sessions')
    }
    const response = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.checkedAt, NOW)
    assert.equal(response.json.runtimeVersion, '0.3.0-rc.1')
    assert.deepEqual(response.json.counts, {
      bundleSkipped: 1,
      rowDenied: 1,
      loadFailed: 1,
      rcRisk: 1,
      exempted: 1,
    })
    assert.equal(response.json.issueCount, 4)
    assert.equal(response.json.severity, 'error')
    assert.equal(
      response.json.headline,
      '发现 3 个插件在当前 DSH 0.3.0-rc.1 异常，另有 1 个在 0.3 正式版存在失效风险',
    )
    assert.deepEqual(
      response.json.items.map((item) => [item.entryId, item.compatStatus, item.layer]),
      [
        ['bad-engine', 'bundle-skipped', 'bundle'],
        ['bad-peer', 'row-denied', 'row'],
        ['load', 'load-failed', 'runtime'],
        ['rc', 'rc-risk', 'bundle'],
      ],
    )
    assert.equal(response.json.items.some((item) => item.entryId === 'sleeping'), false)
    assert.equal(response.json.items.some((item) => item.entryId === 'exempt'), false)
    assert.equal(response.json.items.every((item) => typeof item.reason === 'string' && item.reason !== ''), true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /quick-check: 0.4.0-rc.1 uses the dynamic 0.4 stable label in the headline', async () => {
  const routeSet = await setup({
    runtimeVersion: '0.4.0-rc.1',
    entries: [
      { entryId: 'old-engine', name: 'dsh-old-engine', version: '1.0.0', enabled: true, engines: { dsh: '^0.2.0' }, canToggle: true },
      { entryId: 'rc', name: 'dsh-rc', version: '1.0.0', enabled: true, engines: { dsh: '>=0.3.0-rc.1 <0.4.0' }, canToggle: true },
      { entryId: 'good', name: 'dsh-good', version: '1.0.0', enabled: true, engines: { dsh: '>=0.4.0-0 <0.5.0' }, canToggle: true },
    ],
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(response.status, 200)
    assert.equal(response.json.runtimeVersion, '0.4.0-rc.1')
    assert.equal(response.json.counts.bundleSkipped, 1)
    assert.equal(response.json.counts.rcRisk, 1)
    assert.equal(
      response.json.headline,
      '发现 1 个插件在当前 DSH 0.4.0-rc.1 异常，另有 1 个在 0.4 正式版存在失效风险',
    )
    assert.equal(response.json.headline.includes('0.3 正式版'), false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }

  const rcOnly = await setup({
    runtimeVersion: '0.4.0-rc.1',
    entries: [
      { entryId: 'rc', name: 'dsh-rc', version: '1.0.0', enabled: true, engines: { dsh: '>=0.3.0-rc.1 <0.4.0' }, canToggle: true },
    ],
  })
  try {
    const rcResponse = await rcOnly.call('/api/plugin-slim/quick-check')
    assert.equal(rcResponse.status, 200)
    assert.equal(rcResponse.json.headline, '发现 1 个插件在 0.4 正式版存在失效风险')
  } finally {
    await rm(rcOnly.dir, { recursive: true, force: true })
  }
})

test('GET /quick-check: returns the live selfVersion without extra host IO', async () => {
  const routeSet = await setup({ runtimeVersion: '0.3.0-rc.1' })
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    // Keep the route pure-local: neither the tool list nor session corpus may
    // be consulted while serving quick-check.
    routeSet.host.listTools = () => {
      throw new Error('quick-check must not list tools')
    }
    routeSet.host.sessionEvents = () => {
      throw new Error('quick-check must not read sessions')
    }
    const response = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.selfVersion, SELF_VERSION)
    assert.equal(typeof response.json.selfVersion, 'string')
    assert.notEqual(response.json.selfVersion, '')
    assert.equal(response.json.selfVersion, pkg.version)

    // Even when listing entries fails (degraded mode), live selfVersion stays available.
    routeSet.host.listEntries = async () => {
      throw new Error('entries temporarily unavailable')
    }
    const degraded = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(degraded.status, 200)
    assert.equal(degraded.json.ok, true)
    assert.equal(degraded.json.degraded, true)
    assert.equal(degraded.json.selfVersion, SELF_VERSION)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /check-releases: fetches npm dates, persists the cache and returns the latest report', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-releases-'))
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    const name = decodeURIComponent(url.split('/').pop())
    return {
      ok: true,
      json: async () => ({
        time: {
          '1.2.3': '2026-05-01T00:00:00.000Z',
          '2.0.0': '2026-12-01T00:00:00.000Z',
          [name === 'pkg-b' ? '2.0.0' : '1.2.3']: name === 'pkg-b' ? '2026-12-01T00:00:00.000Z' : '2026-05-01T00:00:00.000Z',
        },
      }),
    }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    entries: [
      { entryId: 'pkg-a', name: 'pkg-a', version: '1.2.3', enabled: true, canToggle: true },
      { entryId: 'pkg-b', name: 'pkg-b', version: '2.0.0', enabled: true, canToggle: true },
    ],
  })
  try {
    const first = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['pkg-a@1.2.3'] })
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.checkedAt, NOW)
    assert.equal(first.json.resolvedCount, 1)
    assert.equal(first.json.cachedCount, 0)
    assert.equal(first.json.failedCount, 0)
    const publishedRow = first.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a')
    assert.equal(publishedRow.publishedAt, '2026-05-01T00:00:00.000Z')
    assert.equal(publishedRow.releaseDateSource, 'npm')
    assert.equal(first.json.report.summary.releaseCacheCheckedAt, NOW)
    assert.equal(calls.length, 1)
    const cache = await readReleaseCache(dataRoot)
    assert.deepEqual(Object.keys(cache), ['pkg-a@1.2.3'])
    assert.equal(cache['pkg-a@1.2.3'].publishedAt, '2026-05-01T00:00:00.000Z')

    // Second call reuses the persistent cache and performs no network request.
    const second = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['pkg-a@1.2.3'] })
    assert.equal(second.status, 200)
    assert.equal(second.json.resolvedCount, 0)
    assert.equal(second.json.cachedCount >= 1, true)
    assert.equal(calls.length, 1)

    // Explicit name@version entries outside the installed list are accepted.
    const third = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['pkg-b@2.0.0'] })
    assert.equal(third.status, 200)
    assert.equal(third.json.resolvedCount, 1)
    assert.equal(calls.length, 2)
    assert.equal(calls[1], 'https://registry.npmjs.org/pkg-b')
    assert.equal((await readReleaseCache(dataRoot))['pkg-b@2.0.0'].publishedAt, '2026-12-01T00:00:00.000Z')

    const invalid = await routeSet.call('/api/plugin-slim/check-releases', { packages: 'pkg-a@1.2.3' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.json.code, 'INVALID_INPUT')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /check-releases: file:/link: packages are skipped and fetch failures stay warnings', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-releases-skip-'))
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    throw new Error('offline')
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    entries: [
      { entryId: 'pkg-local', name: 'pkg-local', version: 'file:../pkg-local', enabled: true, canToggle: true },
      { entryId: 'pkg-remote', name: 'pkg-remote', version: '9.9.9', enabled: true, canToggle: true },
    ],
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/check-releases', {})
    assert.equal(response.status, 200)
    assert.equal(response.json.resolvedCount, 0)
    // A default run also checks 轻装 itself, so the offline failure count is 2.
    assert.equal(response.json.failedCount, 2)
    // Each transient network failure is retried once before being reported.
    assert.equal(calls, 4)
    assert.equal(response.json.warnings.some((warning) => warning.includes('pkg-remote@9.9.9')), true)
    assert.equal(
      response.json.warnings.some((warning) => warning.includes('dsh-plugin-slim@' + SELF_VERSION)),
      true,
    )
    assert.equal(response.json.report.plugins.some((plugin) => plugin.entryId === 'pkg-local'), true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /user-protect: update mode persists, returns a fresh report and allows stale cleanup', async () => {
  const routeSet = await setup()
  try {
    const added = await routeSet.call('/api/plugin-slim/user-protect', {
      entryIds: ['demo-heavy-idle'],
      protected: true,
    })
    assert.equal(added.status, 200)
    assert.equal(added.json.ok, true)
    assert.equal(added.json.mode, 'update')
    assert.equal(added.json.protected, true)
    assert.deepEqual(added.json.entryIds, ['demo-heavy-idle'])
    assert.deepEqual(added.json.userProtectedIds, ['demo-heavy-idle'])
    assert.equal(added.json.changed, true)
    assert.equal(added.json.message, '已保护 1 个插件，后续体检与快检将自动跳过')
    assert.equal(added.json.report.summary.userProtectedPlugins, 1)
    const addedRow = added.json.report.plugins.find((plugin) => plugin.entryId === 'demo-heavy-idle')
    assert.equal(addedRow.userProtected, true)
    assert.equal(addedRow.status, 'user-protected')
    assert.equal(addedRow.canToggle, false)
    assert.deepEqual(JSON.parse(await readFile(userProtectedPath(routeSet.userProtectRoot), 'utf8')), {
      version: 1,
      entries: ['demo-heavy-idle'],
    })

    // Repeating the same update is an idempotent success with changed:false.
    const repeated = await routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: true,
    })
    assert.equal(repeated.status, 200)
    assert.equal(repeated.json.changed, false)
    assert.deepEqual(repeated.json.userProtectedIds, ['demo-heavy-idle'])

    const removed = await routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: false,
    })
    assert.equal(removed.status, 200)
    assert.equal(removed.json.changed, true)
    assert.deepEqual(removed.json.userProtectedIds, [])
    assert.equal(removed.json.message, '已取消保护 1 个插件')
    assert.equal(
      removed.json.report.plugins.find((plugin) => plugin.entryId === 'demo-heavy-idle').userProtected,
      false,
    )

    // Removing an id that is no longer installed is allowed (stale cleanup).
    assert.equal(await writeUserProtected(routeSet.userProtectRoot, ['ghost-plugin', 'demo-translator']), true)
    const cleanup = await routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'ghost-plugin',
      protected: false,
    })
    assert.equal(cleanup.status, 200)
    assert.equal(cleanup.json.changed, true)
    assert.deepEqual(cleanup.json.userProtectedIds, ['demo-translator'])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /user-protect: replace mode saves a batch and an empty list clears it', async () => {
  const routeSet = await setup()
  try {
    const replaced = await routeSet.call('/api/plugin-slim/user-protect', {
      mode: 'replace',
      entryIds: ['demo-translator', 'demo-heavy-idle'],
    })
    assert.equal(replaced.status, 200)
    assert.equal(replaced.json.mode, 'replace')
    assert.equal(replaced.json.protected, null)
    assert.deepEqual(replaced.json.entryIds, ['demo-heavy-idle', 'demo-translator'])
    assert.deepEqual(replaced.json.userProtectedIds, ['demo-heavy-idle', 'demo-translator'])
    assert.equal(replaced.json.changed, true)
    assert.match(replaced.json.message, /保护名单已更新，共 2 个插件/)
    assert.equal(replaced.json.report.summary.userProtectedPlugins, 2)

    const cleared = await routeSet.call('/api/plugin-slim/user-protect', {
      mode: 'replace',
      entryIds: [],
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.changed, true)
    assert.deepEqual(cleared.json.userProtectedIds, [])
    assert.match(cleared.json.message, /共 0 个插件/)
    assert.equal(cleared.json.report.summary.userProtectedPlugins, 0)

    const unchanged = await routeSet.call('/api/plugin-slim/user-protect', {
      mode: 'replace',
      entryIds: [],
    })
    assert.equal(unchanged.status, 200)
    assert.equal(unchanged.json.changed, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /user-protect: concurrent updates are serialized and both survive', async () => {
  const routeSet = await setup()
  try {
    const [first, second] = await Promise.all([
      routeSet.call('/api/plugin-slim/user-protect', { entryId: 'demo-heavy-idle', protected: true }),
      routeSet.call('/api/plugin-slim/user-protect', { entryId: 'demo-translator', protected: true }),
    ])
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.deepEqual(await routeSet.readUserProtected(), ['demo-heavy-idle', 'demo-translator'])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /user-protect: 400/403/404/500 contract boundaries', async () => {
  const routeSet = await setup()
  try {
    const invalid = [
      undefined,
      null,
      'text',
      [],
      {},
      { mode: 'toggle', entryIds: ['demo-heavy-idle'] },
      { entryIds: 'demo-heavy-idle', protected: true },
      { entryIds: [1], protected: true },
      { entryIds: [''], protected: true },
      { entryIds: [], protected: true },
      { entryId: 'demo-heavy-idle' },
      { entryId: 'demo-heavy-idle', protected: 'true' },
      { mode: 'replace', entryId: 'demo-heavy-idle' },
      { mode: 'replace', entryIds: ['demo-heavy-idle', 1] },
      { entryIds: Array.from({ length: 501 }, (_, index) => 'id-' + index), protected: true },
      { mode: 'replace', entryIds: Array.from({ length: 501 }, (_, index) => 'id-' + index) },
    ]
    for (const body of invalid) {
      const response = await routeSet.call('/api/plugin-slim/user-protect', body)
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.equal(response.json.code, 'INVALID_INPUT', JSON.stringify(body))
    }

    const missingUpdate = await routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'no-such-plugin',
      protected: true,
    })
    assert.equal(missingUpdate.status, 404)
    assert.equal(missingUpdate.json.code, 'ENTRY_NOT_FOUND')
    const missingReplace = await routeSet.call('/api/plugin-slim/user-protect', {
      mode: 'replace',
      entryIds: ['no-such-plugin'],
    })
    assert.equal(missingReplace.status, 404)
    assert.equal(missingReplace.json.code, 'ENTRY_NOT_FOUND')

    for (const body of [
      { entryId: 'ui-chat', protected: true },
      { entryIds: ['demo-heavy-idle', 'ui-chat'], protected: true },
      { mode: 'replace', entryIds: ['demo-heavy-idle', 'ui-chat'] },
    ]) {
      const response = await routeSet.call('/api/plugin-slim/user-protect', body)
      assert.equal(response.status, 403, JSON.stringify(body))
      assert.equal(response.json.code, 'PROTECTED_ENTRY', JSON.stringify(body))
    }
    // None of the refused requests wrote anything.
    assert.deepEqual(await routeSet.readUserProtected(), [])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }

  const failing = await setup({ userProtectWriteFails: true })
  try {
    const response = await failing.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: true,
    })
    assert.equal(response.status, 500)
    assert.equal(response.json.code, 'USER_PROTECT_WRITE_FAILED')
    assert.match(response.json.error, /本次未修改任何配置/)
    assert.deepEqual(await failing.readUserProtected(), [])
  } finally {
    await rm(failing.dir, { recursive: true, force: true })
  }

  const full = await setup({
    userProtectedIds: Array.from({ length: 500 }, (_, index) => 'slot-' + String(index).padStart(3, '0')),
  })
  try {
    const response = await full.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: true,
    })
    assert.equal(response.status, 400)
    assert.equal(response.json.code, 'INVALID_INPUT')
    assert.equal((await full.readUserProtected()).length, 500)
  } finally {
    await rm(full.dir, { recursive: true, force: true })
  }
})

test('GET /report and /quick-check: user-protected plugins are skipped without noise', async () => {
  const routeSet = await setup({
    runtimeVersion: '0.3.0-rc.1',
    userProtectedIds: ['protected-bad'],
    entries: [
      {
        entryId: 'protected-bad',
        name: 'dsh-protected-bad',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
      {
        entryId: 'visible-bad',
        name: 'dsh-visible-bad',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
    ],
  })
  try {
    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(quick.json.issueCount, 1)
    assert.deepEqual(quick.json.counts, {
      bundleSkipped: 1,
      rowDenied: 0,
      loadFailed: 0,
      rcRisk: 0,
      exempted: 0,
    })
    assert.deepEqual(quick.json.items.map((item) => item.entryId), ['visible-bad'])

    const report = await routeSet.call('/api/plugin-slim/report')
    assert.equal(report.status, 200)
    const protectedRow = report.json.plugins.find((plugin) => plugin.entryId === 'protected-bad')
    assert.equal(protectedRow.userProtected, true)
    assert.equal(protectedRow.status, 'user-protected')
    assert.equal(protectedRow.canToggle, false)
    assert.equal(report.json.summary.userProtectedPlugins, 1)
    assert.equal(report.json.summary.compatIssueCount, 1)
    assert.equal(report.json.summary.compatCounts.bundleSkipped, 1)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /check-releases: default packages skip user-protected plugins, explicit packages stay allowed', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-user-protected-releases-'))
  const calls = []
  const fetchImpl = async (url) => {
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
    calls.push(name)
    return {
      ok: true,
      json: async () => ({ time: { '1.2.3': '2026-05-01T00:00:00.000Z', '2.0.0': '2026-12-01T00:00:00.000Z' } }),
    }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    userProtectedIds: ['pkg-a'],
    entries: [
      { entryId: 'pkg-a', name: 'pkg-a', version: '1.2.3', enabled: true, canToggle: true },
      { entryId: 'pkg-b', name: 'pkg-b', version: '2.0.0', enabled: true, canToggle: true },
    ],
  })
  try {
    const automatic = await routeSet.call('/api/plugin-slim/check-releases', {})
    assert.equal(automatic.status, 200)
    assert.equal(calls.includes('pkg-a'), false)
    assert.equal(calls.includes('pkg-b'), true)
    assert.equal(automatic.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a').userProtected, true)

    calls.length = 0
    const explicit = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['pkg-a@1.2.3'] })
    assert.equal(explicit.status, 200)
    assert.equal(calls.includes('pkg-a'), true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /toggle, /sleep-idle and /deep-scan: user-protected safety locks', async () => {
  const routeSet = await setup({ userProtectedIds: ['demo-heavy-idle'] })
  try {
    const toggle = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(toggle.status, 403)
    assert.equal(toggle.json.code, 'USER_PROTECTED_ENTRY')
    assert.equal(toggle.json.error, '该插件已加入你的保护名单，无法直接切换休眠；请先取消保护后再操作')

    const sleep = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle'] })
    assert.equal(sleep.status, 403)
    assert.equal(sleep.json.code, 'USER_PROTECTED_ENTRY')
    assert.equal(sleep.json.error, '该插件已加入你的保护名单，无法直接切换休眠；请先取消保护后再操作')

    const deep = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-heavy-idle' })
    assert.equal(deep.status, 409)
    assert.equal(deep.json.code, 'USER_PROTECTED_ENTRY')
    assert.equal(deep.json.error, '该插件已加入保护名单并跳过扫描，请先取消保护后再执行深度扫描')

    // None of the locks wrote a patch or created a snapshot.
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
    assert.deepEqual(await routeSet.patchStore.listSnapshots(), [])
    // The single-flight lock was never consumed by the refused deep scan.
    const allowed = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-translator' })
    assert.equal(allowed.status, 200)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: supports DSH 0.3 direct upgrade, rejects unsupported host and installation bundles', async () => {
  const entries = [
    { entryId: 'ops-old', name: 'dsh-ops', version: '0.5.7', enabled: true, canToggle: true, engines: { dsh: '>=0.2.0 <0.3.0' } },
    { entryId: 'builtin-wt', name: 'dsh-wt', version: '0.2.2', enabled: true, canToggle: true, installationBundle: true, engines: { dsh: '>=0.2.0 <0.3.0' } },
  ]
  const unsupportedSet = await setup({ entries, runtimeVersion: '0.2.2' })
  try {
    const reportRes = await unsupportedSet.call('/api/plugin-slim/report')
    assert.equal(reportRes.json.summary.canDirectUpgrade, false)
    const upg = await unsupportedSet.call('/api/plugin-slim/upgrade', { entryId: 'ops-old' })
    assert.equal(upg.status, 501)
    assert.equal(upg.json.code, 'UPGRADE_UNSUPPORTED')
  } finally {
    await rm(unsupportedSet.dir, { recursive: true, force: true })
  }

  let upgraded = false
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0-rc.1' })
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (name) => {
    if (name === 'dsh-ops') {
      upgraded = true
      entries[0].version = '0.6.0'
      entries[0].engines = { dsh: '>=0.3.0-rc.1 <0.4.0' }
      return { ok: true, from: '0.5.7', to: '0.6.0', application: 'applied', changed: true, warnings: [] }
    }
    return { ok: false, code: 'NO_COMPATIBLE_VERSION', error: '暂无适配当前 DSH 的新版本' }
  }
  try {
    const reportBefore = await routeSet.call('/api/plugin-slim/report')
    assert.equal(reportBefore.json.summary.canDirectUpgrade, true)

    const builtinRes = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'builtin-wt' })
    assert.equal(builtinRes.status, 409)
    assert.equal(builtinRes.json.code, 'NOT_UPDATABLE')

    const okRes = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'ops-old' })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.json.ok, true)
    assert.equal(okRes.json.from, '0.5.7')
    assert.equal(okRes.json.to, '0.6.0')
    assert.equal(upgraded, true)
    const rowAfter = okRes.json.report.plugins.find((p) => p.entryId === 'ops-old')
    assert.equal(rowAfter.version, '0.6.0')
    assert.equal(rowAfter.compat.status, 'ok')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('host adapter.upgradePlugin: only a compatible version strictly newer than current is installed', async () => {
  const updates = []
  const pm = {
    listVersions: async () => ({
      versions: [
        { version: '0.5.6' },
        { version: '0.5.7' },
        { version: '0.5.8-beta.1' },
        { version: '0.6.0-rc.1' },
        { version: '0.6.0' },
        { version: '0.6.1' },
        { version: '0.7.0', compatibility: { dsh: '>=0.4.0' } },
        { version: 'not-a-version' },
      ],
    }),
    updateBundle: async (name, version) => {
      updates.push([name, version])
      return { from: '0.5.7', to: version, result: { application: 'applied', changed: true } }
    },
  }
  const adapter = createHostAdapter(fakeHostContext({ pluginManager: pm }))
  const result = await adapter.upgradePlugin('dsh-ops', undefined, '0.5.7')
  assert.equal(result.ok, true)
  assert.equal(result.code, undefined)
  assert.equal(result.to, '0.6.1')
  assert.equal(result.changed, true)
  // The current, older, prerelease, incompatible and invalid rows never win.
  assert.deepEqual(updates, [['dsh-ops', '0.6.1']])
})

test('host adapter.upgradePlugin: current, older, prerelease-lower and incompatible rows yield NO_COMPATIBLE_VERSION', async () => {
  const cases = [
    {
      current: '0.5.7',
      versions: [{ version: '0.5.6' }, { version: '0.5.7' }, { version: '0.7.0', compatibility: {} }],
    },
    {
      // 0.6.0-rc.1 is older than the installed stable 0.6.0 under semver.
      current: '0.6.0',
      versions: [{ version: '0.6.0-beta.1' }, { version: '0.6.0-rc.1' }, { version: '0.6.0' }],
    },
    {
      current: '0.5.7',
      versions: [{ version: '*' }, { version: 'latest' }, { version: '0.5.6' }],
    },
  ]
  for (const item of cases) {
    const updates = []
    const pm = {
      listVersions: async () => ({ versions: item.versions }),
      updateBundle: async (name, version) => {
        updates.push([name, version])
        return {}
      },
    }
    const adapter = createHostAdapter(fakeHostContext({ pluginManager: pm }))
    const result = await adapter.upgradePlugin('dsh-ops', undefined, item.current)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'NO_COMPATIBLE_VERSION')
    assert.equal(updates.length, 0)
  }
})

test('host adapter.upgradePlugin: an explicit target not newer than the installed copy is VERSION_NOT_NEWER', async () => {
  let updates = 0
  const pm = {
    listVersions: async () => {
      throw new Error('an explicit target must not list versions')
    },
    updateBundle: async () => {
      updates += 1
      return {}
    },
  }
  const adapter = createHostAdapter(fakeHostContext({ pluginManager: pm }))
  const equal = await adapter.upgradePlugin('dsh-plugin-slim', '0.4.0', '0.4.0')
  assert.equal(equal.ok, false)
  assert.equal(equal.code, 'VERSION_NOT_NEWER')
  assert.match(equal.error, /不高于当前已安装版本 0\.4\.0/)
  const older = await adapter.upgradePlugin('dsh-plugin-slim', '0.3.0', '0.4.0')
  assert.equal(older.ok, false)
  assert.equal(older.code, 'VERSION_NOT_NEWER')
  assert.equal(updates, 0)
})

test('host adapter.upgradePlugin: a throwing updateBundle reports UPGRADE_RESULT_UNKNOWN', async () => {
  const pm = {
    listVersions: async () => ({ versions: [{ version: '0.6.0' }] }),
    updateBundle: async () => {
      throw new Error('host transport exploded')
    },
  }
  const adapter = createHostAdapter(fakeHostContext({ pluginManager: pm }))
  const result = await adapter.upgradePlugin('dsh-ops', undefined, '0.5.7')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'UPGRADE_RESULT_UNKNOWN')
  assert.match(result.error, /结果待确认/)
  assert.match(result.error, /重新体检/)
})

test('POST /upgrade: a report refresh failure after a successful host upgrade returns UPGRADE_REFRESH_FAILED', async () => {
  const entries = [{ entryId: 'ops-old', name: 'dsh-ops', version: '0.5.7', enabled: true, canToggle: true }]
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0' })
  let listCalls = 0
  let seenCurrentVersion = null
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (name, targetVersion, currentVersion) => {
    assert.equal(name, 'dsh-ops')
    assert.equal(targetVersion, undefined)
    seenCurrentVersion = currentVersion
    entries[0].version = '0.6.0'
    return { ok: true, from: '0.5.7', to: '0.6.0', application: 'applied', changed: true, warnings: [] }
  }
  // First read feeds collectQuickState; the read after the host upgrade throws,
  // exactly the "upgrade succeeded, report rebuild failed" window.
  routeSet.host.listEntries = async () => {
    listCalls += 1
    if (listCalls >= 2) {
      return {
        get entries() {
          throw new Error('report rebuild exploded')
        },
        warnings: [],
      }
    }
    return { entries, warnings: [] }
  }
  try {
    const response = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'ops-old' })
    assert.equal(seenCurrentVersion, '0.5.7', 'entry.version must be passed as currentVersion')
    assert.equal(response.status, 500)
    assert.equal(response.json.code, 'UPGRADE_REFRESH_FAILED')
    assert.match(response.json.error, /重新体检/)
    assert.equal(/没有被改动|保持原版本/.test(response.json.error), false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: changed:false reports "already latest" without claiming a version change', async () => {
  const entries = [{ entryId: 'ops-old', name: 'dsh-ops', version: '0.5.7', enabled: true, canToggle: true }]
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0' })
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (name, targetVersion, currentVersion) => ({
    ok: true,
    from: currentVersion,
    to: currentVersion,
    application: 'applied',
    changed: false,
    warnings: [],
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'ops-old' })
    assert.equal(response.status, 200)
    assert.equal(response.json.changed, false)
    assert.match(response.json.hint, /已是最新版本/)
    assert.match(response.json.hint, /无需升级/)
    assert.equal(/已从|升到/.test(response.json.hint), false)
    assert.equal(response.json.report.summary.totalPlugins, 1)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /check-releases: the default run checks 轻装 itself and exposes self update fields', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-releases-self-'))
  const selfLatest = '99.0.0'
  const calls = []
  const fetchImpl = async (url) => {
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
    calls.push(name)
    if (name === 'dsh-plugin-slim') {
      return {
        ok: true,
        json: async () => ({
          time: { [SELF_VERSION]: '2026-06-01T00:00:00.000Z' },
          'dist-tags': { latest: selfLatest },
        }),
      }
    }
    return {
      ok: true,
      json: async () => ({
        time: { '1.2.3': '2026-05-01T00:00:00.000Z' },
        'dist-tags': { latest: '1.2.4' },
      }),
    }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    entries: [{ entryId: 'pkg-a', name: 'pkg-a', version: '1.2.3', enabled: true, canToggle: true }],
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/check-releases', {})
    assert.equal(response.status, 200)
    assert.equal(calls.includes('dsh-plugin-slim'), true)
    assert.equal(response.json.report.summary.selfVersion, SELF_VERSION)
    assert.equal(response.json.report.summary.selfLatestVersion, selfLatest)
    assert.equal(response.json.report.summary.selfUpdateAvailable, true)
    const cache = await readReleaseCache(dataRoot)
    assert.equal(cache['dsh-plugin-slim@' + SELF_VERSION].latestVersion, selfLatest)
    // The installed plugin rows are still checked in the same default run.
    assert.equal(cache['pkg-a@1.2.3'].latestVersion, '1.2.4')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /check-releases: force must be a boolean and is rejected before any request', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-releases-force-invalid-'))
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return { ok: true, json: async () => ({ time: { '1.2.3': '2026-05-01T00:00:00.000Z' } }) }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    runtimeVersion: '0.3.0-rc.2',
    entries: [{ entryId: 'pkg-a', name: 'pkg-a', version: '1.2.3', enabled: true, canToggle: true }],
  })
  try {
    for (const body of [
      { packages: ['pkg-a@1.2.3'], force: 'true' },
      { packages: ['pkg-a@1.2.3'], force: 1 },
      { packages: ['pkg-a@1.2.3'], force: null },
      { packages: ['pkg-a@1.2.3'], force: {} },
      { packages: ['pkg-a@1.2.3'], force: [] },
    ]) {
      const response = await routeSet.call('/api/plugin-slim/check-releases', body)
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.equal(response.json.ok, false)
      assert.equal(response.json.code, 'INVALID_INPUT')
      assert.equal(response.json.error, 'force 必须是布尔值')
    }
    assert.equal(calls, 0)
    const accepted = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a@1.2.3'],
      force: false,
    })
    assert.equal(accepted.status, 200)
    assert.equal(calls, 1)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /check-releases: passes runtimeVersion and force, tracking compatible upgrades across cache and runtime changes', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-releases-compatible-'))
  const calls = []
  let versions = {
    '1.0.0': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
    '1.1.0': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
    '1.2.0-rc.1': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
  }
  let latestTag = '1.2.0-rc.1'
  const fetchImpl = async (url) => {
    calls.push(url)
    return {
      ok: true,
      json: async () => ({
        time: { '1.0.0': '2026-05-01T00:00:00.000Z' },
        'dist-tags': { latest: latestTag },
        versions,
      }),
    }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    runtimeVersion: '0.3.0-rc.2',
    entries: [{ entryId: 'pkg-a', name: 'pkg-a', version: '1.0.0', enabled: true, canToggle: true }],
  })
  try {
    const first = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['pkg-a@1.0.0'] })
    assert.equal(first.status, 200)
    assert.equal(first.json.resolvedCount, 1)
    assert.equal(calls.length, 1)
    let row = first.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a')
    assert.equal(row.latestVersion, '1.2.0-rc.1')
    assert.equal(row.compatibleUpdateStatus, 'available')
    assert.equal(row.compatibleUpdateVersion, '1.1.0')
    let cache = await readReleaseCache(dataRoot)
    assert.equal(cache['pkg-a@1.0.0'].compatibleLatestVersion, '1.1.0')
    assert.equal(cache['pkg-a@1.0.0'].compatibleCheckedRuntime, '0.3.0-rc.2')

    const cached = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a@1.0.0'],
      force: false,
    })
    assert.equal(cached.status, 200)
    assert.equal(cached.json.resolvedCount, 0)
    assert.equal(cached.json.cachedCount >= 1, true)
    assert.equal(calls.length, 1)
    row = cached.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a')
    assert.equal(row.compatibleUpdateStatus, 'available')
    assert.equal(row.compatibleUpdateVersion, '1.1.0')

    versions = {
      '1.0.0': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
      '1.1.0': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
      '1.2.0': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
    }
    latestTag = '1.2.0'
    const forced = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a@1.0.0'],
      force: true,
    })
    assert.equal(forced.status, 200)
    assert.equal(forced.json.resolvedCount, 1)
    assert.equal(forced.json.cachedCount, 0)
    assert.equal(calls.length, 2)
    row = forced.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a')
    assert.equal(row.latestVersion, '1.2.0')
    assert.equal(row.compatibleUpdateStatus, 'available')
    assert.equal(row.compatibleUpdateVersion, '1.2.0')
    cache = await readReleaseCache(dataRoot)
    assert.equal(cache['pkg-a@1.0.0'].compatibleLatestVersion, '1.2.0')

    // Switching the live runtime must make the previous conclusion stale.
    routeSet.host.runtimeVersion = () => '0.4.0'
    const stale = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a@1.0.0'],
      force: false,
    })
    assert.equal(stale.status, 200)
    assert.equal(calls.length, 2)
    row = stale.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a')
    assert.equal(row.latestVersion, '1.2.0')
    assert.equal(row.compatibleUpdateStatus, 'unchecked')
    assert.equal(row.compatibleUpdateVersion, null)

    versions = {
      '1.0.0': { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
      '1.3.0': { engines: { dsh: '>=0.3.0-rc.1 <0.5.0' } },
    }
    latestTag = '1.3.0'
    const refreshed = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a@1.0.0'],
      force: true,
    })
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.json.resolvedCount, 1)
    assert.equal(calls.length, 3)
    row = refreshed.json.report.plugins.find((plugin) => plugin.entryId === 'pkg-a')
    assert.equal(row.latestVersion, '1.3.0')
    assert.equal(row.compatibleUpdateStatus, 'available')
    assert.equal(row.compatibleUpdateVersion, '1.3.0')
    cache = await readReleaseCache(dataRoot)
    assert.equal(cache['pkg-a@1.0.0'].compatibleCheckedRuntime, '0.4.0')

    // Bare package name without @version (the exact shape sent by client.js single-plugin check).
    const bareName = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a'],
      force: true,
    })
    assert.equal(bareName.status, 200)
    assert.equal(bareName.json.resolvedCount, 1)
    assert.equal(calls.length, 4)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /upgrade: 轻装 self-upgrade bypasses guardEntry while toggle and sleep-idle stay locked', async () => {
  const entries = [
    {
      entryId: 'plugin-slim',
      name: 'dsh-plugin-slim',
      version: '0.3.0',
      enabled: true,
      canToggle: false,
      protected: true,
      protectReason: '轻装自身，禁止休眠',
    },
    { entryId: 'demo-heavy-idle', name: 'dsh-demo-heavy-idle', version: '1.2.0', enabled: true, canToggle: true },
  ]
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0-rc.2' })
  try {
    const unsupported = await routeSet.call('/api/plugin-slim/upgrade', {
      entryId: 'dsh-plugin-slim',
      version: '0.4.0',
    })
    assert.equal(unsupported.status, 501)
    assert.equal(unsupported.json.code, 'UPGRADE_UNSUPPORTED')

    const calls = []
    routeSet.host.supportsDirectUpgrade = () => true
    routeSet.host.upgradePlugin = async (name, targetVersion, currentVersion) => {
      calls.push([name, targetVersion, currentVersion])
      if (Array.isArray(entries) && entries[0]) entries[0].version = targetVersion ?? '0.4.0'
      return {
        ok: true,
        from: currentVersion,
        to: targetVersion ?? '0.4.0',
        application: 'applied',
        changed: true,
        warnings: [],
      }
    }

    // Request by the canonical package name even when the loader entryId is
    // plugin-slim: the self target is resolved and upgraded.
    const byName = await routeSet.call('/api/plugin-slim/upgrade', {
      entryId: 'dsh-plugin-slim',
      version: '0.4.0',
    })
    assert.equal(byName.status, 200)
    assert.equal(byName.json.ok, true)
    assert.deepEqual(calls[0], ['dsh-plugin-slim', '0.4.0', '0.3.0'])

    const byEntryId = await routeSet.call('/api/plugin-slim/upgrade', {
      entryId: 'plugin-slim',
      version: '0.4.1',
    })
    assert.equal(byEntryId.status, 200)
    assert.deepEqual(calls[1], ['dsh-plugin-slim', '0.4.1', '0.4.0'])

    // The sleep / toggle protection locks are untouched.
    const toggle = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'plugin-slim', disabled: true })
    assert.equal(toggle.status, 403)
    assert.equal(toggle.json.code, 'PROTECTED_ENTRY')
    const sleep = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['plugin-slim'] })
    assert.equal(sleep.status, 403)
    assert.equal(sleep.json.code, 'PROTECTED_ENTRY')
    assert.equal(await routeSet.readPatch(), DEFAULT_PATCH)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: self target already installed on disk reports restartRequired, never a false incompatibility error', async () => {
  const diskVersion = '99.0.0'
  const entries = [
    {
      entryId: 'plugin-slim',
      name: 'dsh-plugin-slim',
      version: diskVersion,
      enabled: true,
      canToggle: false,
      protected: true,
      protectReason: '轻装自身，禁止休眠',
    },
  ]
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0-rc.2' })
  const calls = []
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (...args) => {
    calls.push(args)
    throw new Error('restart-only self upgrade must not call pluginManager.updateBundle')
  }
  try {
    for (const entryId of ['dsh-plugin-slim', 'plugin-slim']) {
      const response = await routeSet.call('/api/plugin-slim/upgrade', { entryId, version: diskVersion })
      assert.equal(response.status, 200)
      assert.equal(response.json.ok, true)
      assert.equal(response.json.restartRequired, true)
      assert.equal(response.json.changed, false)
      assert.equal(response.json.application, 'restart-required')
      assert.equal(response.json.from, SELF_VERSION)
      assert.equal(response.json.to, diskVersion)
      assert.match(response.json.hint, /重启 DeepSeek Harness/)
      assert.match(response.json.hint, /无需重复升级/)
    }
    assert.equal(calls.length, 0, 'host upgradePlugin must not be invoked when the target is already installed')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: self target equal to the running version is a no-op, not NO_COMPATIBLE_VERSION', async () => {
  const entries = [
    { entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: SELF_VERSION, enabled: true, canToggle: false, protected: true },
  ]
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0-rc.2' })
  const calls = []
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (...args) => {
    calls.push(args)
    return { ok: true, from: SELF_VERSION, to: SELF_VERSION, application: 'applied', changed: true }
  }
  try {
    const response = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'dsh-plugin-slim', version: SELF_VERSION })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.changed, false)
    assert.equal(response.json.restartRequired, false)
    assert.match(response.json.hint, /无需升级/)
    assert.equal(calls.length, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: a successful self upgrade whose new version is not loaded yet reports restartRequired', async () => {
  const entries = [
    { entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: '0.4.0', enabled: true, canToggle: false, protected: true },
  ]
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0-rc.2' })
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (name, targetVersion, currentVersion) => {
    entries[0].version = targetVersion
    return { ok: true, from: currentVersion, to: targetVersion, application: 'applied', changed: true, warnings: [] }
  }
  try {
    const response = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'dsh-plugin-slim', version: '99.0.0' })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.changed, true)
    assert.equal(response.json.restartRequired, true)
    assert.match(response.json.hint, /重启 DeepSeek Harness/)
    assert.equal(response.json.report.summary.selfUpdate.restartRequired, true)
    assert.equal(response.json.report.summary.selfUpdate.installedVersion, '99.0.0')
    assert.equal(response.json.report.summary.selfUpdate.currentVersion, SELF_VERSION)
    assert.equal(response.json.report.summary.selfUpdateAvailable, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: VERSION_NOT_NEWER from the host passes through as a precise 409', async () => {
  const entries = [{ entryId: 'pkg-a', name: 'pkg-a', version: '1.0.0', enabled: true, canToggle: true }]
  const routeSet = await setup({ entries })
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async () => ({
    ok: false,
    code: 'VERSION_NOT_NEWER',
    error: '目标版本 1.0.0 不高于当前已安装版本 1.0.0，无需升级',
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'pkg-a', version: '1.0.0' })
    assert.equal(response.status, 409)
    assert.equal(response.json.code, 'VERSION_NOT_NEWER')
    assert.match(response.json.error, /不高于当前已安装版本/)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /check-releases: failedPackages passthrough and self resolution despite plugin-slim/file install', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
    calls.push(name)
    if (name === 'dsh-plugin-slim') {
      return {
        ok: true,
        json: async () => ({
          time: { [SELF_VERSION]: '2026-06-01T00:00:00.000Z' },
          'dist-tags': { latest: '99.0.0' },
        }),
      }
    }
    throw new Error('offline for ' + name)
  }
  const routeSet = await setup({
    fetchImpl,
    runtimeVersion: '0.3.0-rc.2',
    entries: [
      {
        entryId: 'plugin-slim',
        name: 'dsh-plugin-slim',
        version: 'file:../dsh-plugin-slim',
        enabled: true,
        canToggle: false,
        protected: true,
      },
      { entryId: 'pkg-b', name: 'pkg-b', version: '1.0.0', enabled: true, canToggle: true },
      { entryId: 'pkg-c', name: 'pkg-c', version: '2.0.0', enabled: true, canToggle: true },
    ],
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['dsh-plugin-slim', 'pkg-b@1.0.0', 'pkg-c@2.0.0'],
      force: true,
    })
    assert.equal(response.status, 200)
    assert.equal(calls.includes('dsh-plugin-slim'), true)
    assert.equal(calls.includes('pkg-b'), true)
    assert.equal(calls.includes('pkg-c'), true)
    assert.equal(response.json.resolvedCount, 1)
    assert.equal(response.json.failedCount, 2)
    assert.deepEqual(response.json.failedPackages, ['pkg-b@1.0.0', 'pkg-c@2.0.0'])
    assert.equal(response.json.report.summary.selfLatestVersion, '99.0.0')
    assert.equal(response.json.report.summary.selfUpdate.latestVersion, '99.0.0')
    const cache = await readReleaseCache(routeSet.host.dataRoot())
    assert.equal(cache['dsh-plugin-slim@' + SELF_VERSION].latestVersion, '99.0.0')
    assert.equal(cache['dsh-plugin-slim@' + SELF_VERSION].publishedAt, '2026-06-01T00:00:00.000Z')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /check-releases: lightweight self check reports an already-installed target as restartRequired', async () => {
  const diskVersion = '99.0.0'
  const fetchCalls = []
  const fetchImpl = async (url) => {
    fetchCalls.push(url)
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
    assert.equal(name, 'dsh-plugin-slim')
    return {
      ok: true,
      json: async () => ({
        time: { [SELF_VERSION]: '2026-06-01T00:00:00.000Z' },
        'dist-tags': { latest: diskVersion },
        versions: {
          [SELF_VERSION]: { engines: { dsh: '>=0.1.5-alpha.1 <0.2.0 || >=0.2.0-0 <0.3.0 || >=0.3.0-rc.1 <0.4.0' } },
          [diskVersion]: { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
        },
      }),
    }
  }
  const routeSet = await setup({
    fetchImpl,
    runtimeVersion: '0.3.0-rc.2',
    entries: [
      { entryId: 'plugin-slim', name: 'dsh-plugin-slim', version: diskVersion, enabled: true, canToggle: false, protected: true },
    ],
  })
  routeSet.host.supportsDirectUpgrade = () => true
  try {
    const response = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['dsh-plugin-slim'],
      force: true,
      lightweight: true,
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.lightweight, true)
    assert.equal(fetchCalls.length, 1)
    const selfUpdate = response.json.selfUpdate
    assert.equal(selfUpdate.currentVersion, SELF_VERSION)
    assert.equal(selfUpdate.installedVersion, diskVersion)
    assert.equal(selfUpdate.restartRequired, true)
    assert.equal(selfUpdate.hasUpdate, false)
    assert.equal(selfUpdate.targetVersion, diskVersion)
    assert.equal(selfUpdate.upgradeCommand, null)

    routeSet.host.releaseCache = async () => readReleaseCache(routeSet.host.dataRoot())
    const report = await routeSet.call('/api/plugin-slim/report')
    assert.equal(report.status, 200)
    assert.equal(report.json.summary.selfUpdate.restartRequired, true)
    assert.equal(report.json.summary.selfUpdate.installedVersion, diskVersion)
    assert.equal(report.json.summary.selfUpdateAvailable, false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade: rejects arbitrary non-semver version specifiers and spoofed self entryId', async () => {
  const upgradeCalls = []
  const routeSet = await setup({
    entries: [
      {
        entryId: 'plugin-slim',
        name: '@deepseek-ai/dsh-core',
        version: '0.3.0',
        enabled: true,
        canToggle: false,
        protected: true,
      },
      { entryId: 'pkg-a', name: 'pkg-a', version: '1.0.0', enabled: true, canToggle: true },
    ],
  })
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async (...args) => {
    upgradeCalls.push(args)
    return { ok: true, from: '0.3.0', to: args[1], application: 'applied', changed: true }
  }
  try {
    const badSpec = await routeSet.call('/api/plugin-slim/upgrade', {
      entryId: 'pkg-a',
      version: 'https://evil.example/pwn.tgz',
    })
    assert.equal(badSpec.status, 400)
    assert.equal(badSpec.json.code, 'INVALID_INPUT')
    const spoofed = await routeSet.call('/api/plugin-slim/upgrade', {
      entryId: 'plugin-slim',
      version: '0.4.0',
    })
    assert.equal(spoofed.status, 403)
    assert.equal(spoofed.json.code, 'PROTECTED_ENTRY')
    assert.equal(upgradeCalls.length, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: toolsProbeDetail flows from host diagnostics into summary and degradedGuidance', async () => {
  const detail = 'tried: layers.global.tools; serviceKeys: layers'
  const routeSet = await setup({
    getDiagnostics: () => ({
      entriesDegraded: false,
      toolsDegraded: true,
      usageTruncated: false,
      toolsProbeDetail: detail,
    }),
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    assert.equal(response.json.summary.toolsProbeDetail, detail)
    assert.equal(response.json.summary.dataComplete, false)
    assert.equal(
      response.json.summary.degradedGuidance.some((guidance) => guidance.code === 'tools-degraded'),
      true,
    )
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: concurrent requests coalesce into one collection and release immediately', async () => {
  const routeSet = await setup()
  try {
    let listCalls = 0
    let toolCalls = 0
    let releaseEntries
    routeSet.host.listEntries = async () => {
      listCalls += 1
      if (listCalls === 1) {
        await new Promise((resolve) => {
          releaseEntries = resolve
        })
      }
      return { entries: baseEntries(), warnings: [] }
    }
    routeSet.host.listTools = async () => {
      toolCalls += 1
      return { tools: [], warnings: [] }
    }
    const first = routeSet.call('/api/plugin-slim/report')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(listCalls, 1)
    const second = routeSet.call('/api/plugin-slim/report')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(listCalls, 1, 'concurrent /report must reuse the in-flight collection')
    assert.equal(typeof releaseEntries, 'function')
    releaseEntries()
    const [firstResponse, secondResponse] = await Promise.all([first, second])
    assert.equal(firstResponse.status, 200)
    assert.equal(secondResponse.status, 200)
    assert.equal(firstResponse.json.summary.totalPlugins, 4)
    assert.equal(secondResponse.json.summary.totalPlugins, 4)
    assert.equal(listCalls, 1)
    assert.equal(toolCalls, 1)

    // The in-flight promise is released on settle: a later report reads fresh.
    const third = await routeSet.call('/api/plugin-slim/report')
    assert.equal(third.status, 200)
    assert.equal(listCalls, 2)
    assert.equal(toolCalls, 2)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: writes invalidate an in-flight report and subsequent reads see fresh state', async () => {
  const routeSet = await setup()
  try {
    let listCalls = 0
    let blockNext = true
    let releaseStale
    routeSet.host.listEntries = async () => {
      listCalls += 1
      if (blockNext) {
        blockNext = false
        await new Promise((resolve) => {
          releaseStale = resolve
        })
      }
      return { entries: baseEntries(), warnings: [] }
    }
    const staleReport = routeSet.call('/api/plugin-slim/report')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(typeof releaseStale, 'function')
    const toggle = await routeSet.call('/api/plugin-slim/toggle', {
      entryId: 'demo-heavy-idle',
      disabled: true,
    })
    assert.equal(toggle.status, 200)
    assert.equal(toggle.json.changed, true)

    // A report requested after the write must not join the stale in-flight one.
    const fresh = await routeSet.call('/api/plugin-slim/report')
    assert.equal(fresh.status, 200)
    const row = fresh.json.plugins.find((plugin) => plugin.entryId === 'demo-heavy-idle')
    assert.equal(row.configuredEnabled, false)
    assert.equal(row.pendingRestart, true)
    assert.ok(listCalls >= 2)

    // The stale request still settles cleanly without touching the fresh state.
    releaseStale()
    const stale = await staleReport
    assert.equal(stale.status, 200)
    const after = await routeSet.call('/api/plugin-slim/report')
    assert.equal(after.status, 200)
    assert.equal(after.json.plugins.find((plugin) => plugin.entryId === 'demo-heavy-idle').pendingRestart, true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /check-releases lightweight: computes selfUpdate without listTools, sessionEvents or a full report', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-releases-lightweight-'))
  const fetchCalls = []
  let selfLatest = '99.0.0'
  const fetchImpl = async (url) => {
    fetchCalls.push(url)
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length))
    if (name !== 'dsh-plugin-slim') {
      return {
        ok: true,
        json: async () => ({
          time: { '1.2.3': '2026-05-01T00:00:00.000Z', '2.0.0': '2026-12-01T00:00:00.000Z' },
        }),
      }
    }
    const time = { [SELF_VERSION]: '2026-06-01T00:00:00.000Z' }
    if (selfLatest !== SELF_VERSION) time[selfLatest] = '2026-12-01T00:00:00.000Z'
    return {
      ok: true,
      json: async () => ({
        time,
        'dist-tags': { latest: selfLatest },
        ...(selfLatest !== SELF_VERSION
          ? {
              versions: {
                [SELF_VERSION]: { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
                [selfLatest]: { engines: { dsh: '>=0.3.0-rc.1 <0.4.0' } },
              },
            }
          : {}),
      }),
    }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    runtimeVersion: '0.3.0-rc.2',
    entries: [
      { entryId: 'pkg-a', name: 'pkg-a', version: '1.2.3', enabled: true, canToggle: true },
      { entryId: 'pkg-b', name: 'pkg-b', version: '2.0.0', enabled: true, canToggle: true },
    ],
  })
  let listToolsCalls = 0
  let sessionEventCalls = 0
  routeSet.host.listTools = async () => {
    listToolsCalls += 1
    return { tools: [], warnings: [] }
  }
  routeSet.host.sessionEvents = () => {
    sessionEventCalls += 1
    return null
  }
  routeSet.host.profileName = () => 'desktop'
  routeSet.host.supportsDirectUpgrade = () => true
  try {
    const updated = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['dsh-plugin-slim'],
      force: true,
      lightweight: true,
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.json.ok, true)
    assert.equal(updated.json.lightweight, true)
    assert.equal(updated.json.checkedAt, NOW)
    assert.equal(updated.json.resolvedCount, 1)
    assert.equal(updated.json.cachedCount, 0)
    assert.equal(updated.json.failedCount, 0)
    assert.deepEqual(updated.json.failedPackages, [])
    assert.equal(Array.isArray(updated.json.warnings), true)
    assert.equal(updated.json.report, undefined)
    assert.deepEqual(updated.json.selfUpdate, {
      packageName: 'dsh-plugin-slim',
      currentVersion: SELF_VERSION,
      installedVersion: null,
      latestVersion: '99.0.0',
      compatibleLatestVersion: '99.0.0',
      targetVersion: '99.0.0',
      hasUpdate: true,
      restartRequired: false,
      checkedAt: NOW,
      canDirectUpgrade: true,
      upgradeCommand: 'dsh plugin --profile desktop add dsh-plugin-slim@99.0.0',
    })
    assert.deepEqual(fetchCalls, ['https://registry.npmjs.org/dsh-plugin-slim'])
    assert.equal(listToolsCalls, 0)
    assert.equal(sessionEventCalls, 0)

    // Same lightweight shape with no newer version.
    selfLatest = SELF_VERSION
    const current = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['dsh-plugin-slim'],
      force: true,
      lightweight: true,
    })
    assert.equal(current.status, 200)
    assert.equal(current.json.ok, true)
    assert.equal(current.json.lightweight, true)
    assert.equal(current.json.resolvedCount, 1)
    assert.equal(current.json.report, undefined)
    assert.deepEqual(current.json.selfUpdate, {
      packageName: 'dsh-plugin-slim',
      currentVersion: SELF_VERSION,
      installedVersion: null,
      latestVersion: SELF_VERSION,
      compatibleLatestVersion: null,
      targetVersion: null,
      hasUpdate: false,
      restartRequired: false,
      checkedAt: NOW,
      canDirectUpgrade: true,
      upgradeCommand: null,
    })
    assert.deepEqual(fetchCalls, [
      'https://registry.npmjs.org/dsh-plugin-slim',
      'https://registry.npmjs.org/dsh-plugin-slim',
    ])
    assert.equal(listToolsCalls, 0)
    assert.equal(sessionEventCalls, 0)

    // lightweight:true without packages stays safe: only the quick state is
    // read and no full report/tools/session scan happens.
    const noPackages = await routeSet.call('/api/plugin-slim/check-releases', {
      lightweight: true,
      force: true,
    })
    assert.equal(noPackages.status, 200)
    assert.equal(noPackages.json.lightweight, true)
    assert.equal(noPackages.json.report, undefined)
    assert.equal(typeof noPackages.json.selfUpdate.hasUpdate, 'boolean')
    assert.equal(listToolsCalls, 0)
    assert.equal(sessionEventCalls, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('POST /check-releases: non-boolean lightweight is 400 INVALID_INPUT before any request', async () => {
  let fetchCalls = 0
  const fetchImpl = async () => {
    fetchCalls += 1
    return { ok: true, json: async () => ({ time: { '1.2.3': '2026-05-01T00:00:00.000Z' } }) }
  }
  const routeSet = await setup({
    fetchImpl,
    runtimeVersion: '0.3.0-rc.2',
    entries: [{ entryId: 'pkg-a', name: 'pkg-a', version: '1.2.3', enabled: true, canToggle: true }],
  })
  let listToolsCalls = 0
  routeSet.host.listTools = async () => {
    listToolsCalls += 1
    return { tools: [], warnings: [] }
  }
  try {
    for (const lightweight of ['yes', 1, null, {}]) {
      const response = await routeSet.call('/api/plugin-slim/check-releases', {
        packages: ['dsh-plugin-slim'],
        lightweight,
      })
      assert.equal(response.status, 400, JSON.stringify(lightweight))
      assert.equal(response.json.ok, false)
      assert.equal(response.json.code, 'INVALID_INPUT')
      assert.equal(response.json.error, 'lightweight 必须是布尔值')
    }
    assert.equal(fetchCalls, 0)
    assert.equal(listToolsCalls, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: a transient post-write isWritable false is rechecked once and stays patchWritable true', async () => {
  let wrote = false
  let postWriteChecks = 0
  const routeSet = await setup({
    wrapPatchStore: (base) => ({
      ...base,
      writePatch: async (input) => {
        const id = await base.writePatch(input)
        wrote = true
        return id
      },
      isWritable: async (path) => {
        if (wrote) {
          postWriteChecks += 1
          if (postWriteChecks === 1) return false
        }
        return base.isWritable(path)
      },
    }),
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/sleep-idle', {
      entryIds: ['demo-heavy-idle', 'demo-translator'],
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.changed, true)
    assert.equal(response.json.report.summary.patchWritable, true)
    assert.equal(postWriteChecks, 2)
    const patchText = await routeSet.readPatch()
    assert.match(patchText, /- id: demo-heavy-idle\n  disabled: true/)
    assert.match(patchText, /- id: demo-translator\n  disabled: true/)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /sleep-idle: a persistent post-write isWritable false stays honestly false', async () => {
  let wrote = false
  let postWriteChecks = 0
  const routeSet = await setup({
    wrapPatchStore: (base) => ({
      ...base,
      writePatch: async (input) => {
        const id = await base.writePatch(input)
        wrote = true
        return id
      },
      isWritable: async (path) => {
        if (wrote) {
          postWriteChecks += 1
          return false
        }
        return base.isWritable(path)
      },
    }),
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/sleep-idle', {
      entryIds: ['demo-heavy-idle'],
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.report.summary.patchWritable, false)
    assert.equal(postWriteChecks, 2)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /quick-check and /report: protected, user-protected and configured-sleeping rows never produce ghost red dots', async () => {
  const routeSet = await setup({
    runtimeVersion: '0.3.0-rc.1',
    patchContent: ['- id: pending-bad', '  disabled: true', ''].join('\n'),
    userProtectedIds: ['user-bad'],
    entries: [
      {
        entryId: 'worktree',
        name: '@deepseek-ai/dsh-experimental-tool-worktree',
        version: '0.2.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: false,
      },
      {
        entryId: 'pending-bad',
        name: 'dsh-pending-bad',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
      {
        entryId: 'explicit-protected',
        name: 'pkg-explicit-protected',
        version: '1.0.0',
        enabled: true,
        protected: true,
        engines: { dsh: '^0.2.0' },
      },
      {
        entryId: 'user-bad',
        name: 'dsh-user-bad',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
      {
        entryId: 'runtime-slept',
        name: 'dsh-runtime-slept',
        version: '1.0.0',
        enabled: false,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
      {
        entryId: 'active-bad',
        name: 'dsh-active-bad',
        version: '1.0.0',
        enabled: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
    ],
  })
  try {
    routeSet.host.listTools = () => {
      throw new Error('quick-check must not read tools')
    }
    routeSet.host.sessionEvents = () => {
      throw new Error('quick-check must not read sessions')
    }
    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(quick.json.issueCount, 1)
    assert.deepEqual(quick.json.counts, {
      bundleSkipped: 1,
      rowDenied: 0,
      loadFailed: 0,
      rcRisk: 0,
      exempted: 0,
    })
    assert.deepEqual(quick.json.items.map((item) => item.entryId), ['active-bad'])

    // The full report uses the same three-way口径: protected/user-protected/
    // sleeping rows (including the just-slept pending row) are all excluded.
    routeSet.host.listTools = async () => ({ tools: [], warnings: [] })
    routeSet.host.sessionEvents = () => null
    const reportRes = await routeSet.call('/api/plugin-slim/report')
    assert.equal(reportRes.status, 200)
    assert.equal(reportRes.json.summary.compatCounts.bundleSkipped, 1)
    assert.equal(reportRes.json.summary.compatCounts.highFriction, 0)
    assert.equal(reportRes.json.summary.compatIssueCount, 1)
    const byId = new Map(reportRes.json.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('worktree').protected, true)
    assert.equal(byId.get('worktree').compat.status, 'bundle-skipped')
    assert.equal(byId.get('pending-bad').pendingRestart, true)
    assert.equal(byId.get('pending-bad').compat.status, 'sleeping')
    assert.equal(byId.get('pending-bad').highFriction, false)
    assert.equal(byId.get('user-bad').status, 'user-protected')
    assert.equal(byId.get('runtime-slept').status, 'sleeping')
    assert.equal(byId.get('active-bad').compat.status, 'bundle-skipped')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /quick-check and /report: fromProfileDepsOnly rows without configuredEnabled stay unloaded and keep their gate verdict (task 21 P1-7b)', async () => {
  const routeSet = await setup({
    runtimeVersion: '0.3.0-rc.1',
    entries: [
      {
        entryId: 'gate-placeholder',
        name: 'dsh-gate-placeholder',
        version: '1.0.0',
        enabled: false,
        fromProfileDepsOnly: true,
        engines: { dsh: '^0.2.0' },
        canToggle: true,
      },
    ],
  })
  try {
    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(quick.json.issueCount, 1)
    assert.deepEqual(quick.json.items.map((item) => item.entryId), ['gate-placeholder'])

    const reportRes = await routeSet.call('/api/plugin-slim/report')
    assert.equal(reportRes.status, 200)
    assert.equal(reportRes.json.summary.sleepingPlugins, 0)
    assert.equal(reportRes.json.summary.compatIssueCount, 1)
    const byId = new Map(reportRes.json.plugins.map((plugin) => [plugin.entryId, plugin]))
    assert.equal(byId.get('gate-placeholder').status, 'unloaded')
    assert.equal(byId.get('gate-placeholder').configuredEnabled, true)
    assert.equal(byId.get('gate-placeholder').compat.status, 'bundle-skipped')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: intensity query contract, host session limits and parallel per-intensity single-flight', async () => {
  const routeSet = await setup({
    entries: [{ entryId: 'demo', name: 'pkg-demo', enabled: true, canToggle: true }],
  })
  try {
    const seenLimits = []
    routeSet.host.sessionEvents = (options) => {
      seenLimits.push(options)
      return []
    }
    const limitsOf = (options) => ({ maxSessions: options.maxSessions, maxTotalEvents: options.maxTotalEvents })
    const light = await routeSet.call('/api/plugin-slim/report', { intensity: 'light' })
    assert.equal(light.status, 200)
    assert.equal(light.json.summary.scanIntensity, 'light')
    assert.equal(light.json.summary.sessionLimit, 100)
    assert.deepEqual(light.json.summary.scanBudgets, {
      maxSessions: 100,
      maxFiles: 200,
      maxBytes: 2097152,
      maxSingleFileBytes: 1048576,
    })
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 100, maxTotalEvents: 100000 })
    // Task 21 P1-2: per-call callbacks keep concurrent intensities isolated.
    assert.equal(typeof seenLimits.at(-1).onTruncated, 'function')
    assert.equal(typeof seenLimits.at(-1).onWarning, 'function')

    const defaultReport = await routeSet.call('/api/plugin-slim/report')
    assert.equal(defaultReport.json.summary.scanIntensity, 'standard')
    assert.equal(defaultReport.json.summary.sessionLimit, 300)
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 300, maxTotalEvents: 300000 })

    const blank = await routeSet.call('/api/plugin-slim/report', { intensity: '   ' })
    assert.equal(blank.status, 200)
    assert.equal(blank.json.summary.scanIntensity, 'standard')

    const max = await routeSet.call('/api/plugin-slim/report', { intensity: 'MAX' })
    assert.equal(max.status, 200)
    assert.equal(max.json.summary.scanIntensity, 'max')
    assert.equal(max.json.summary.sessionLimit, 2000)
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 2000, maxTotalEvents: 1200000 })

    // Task 21 six-tier ladder: plus (500 sessions / 10 MB) and ultra (1200 / 24 MB)
    // flow through the full query -> session cap -> report contract.
    const plus = await routeSet.call('/api/plugin-slim/report', { intensity: 'plus' })
    assert.equal(plus.status, 200)
    assert.equal(plus.json.summary.scanIntensity, 'plus')
    assert.equal(plus.json.summary.sessionLimit, 500)
    assert.deepEqual(plus.json.summary.scanBudgets, {
      maxSessions: 500,
      maxFiles: 1000,
      maxBytes: 10485760,
      maxSingleFileBytes: 1835008,
    })
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 500, maxTotalEvents: 400000 })
    assert.equal(typeof seenLimits.at(-1).onTruncated, 'function')
    assert.equal(typeof seenLimits.at(-1).onWarning, 'function')

    const ultra = await routeSet.call('/api/plugin-slim/report', { intensity: 'ultra' })
    assert.equal(ultra.status, 200)
    assert.equal(ultra.json.summary.scanIntensity, 'ultra')
    assert.equal(ultra.json.summary.sessionLimit, 1200)
    assert.deepEqual(ultra.json.summary.scanBudgets, {
      maxSessions: 1200,
      maxFiles: 3000,
      maxBytes: 25165824,
      maxSingleFileBytes: 3145728,
    })
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 1200, maxTotalEvents: 900000 })
    assert.equal(typeof seenLimits.at(-1).onTruncated, 'function')
    assert.equal(typeof seenLimits.at(-1).onWarning, 'function')

    // Case-insensitive, whitespace-padded tier ids normalize to the same tier.
    const plusUpper = await routeSet.call('/api/plugin-slim/report', { intensity: 'PLUS' })
    assert.equal(plusUpper.status, 200)
    assert.equal(plusUpper.json.summary.scanIntensity, 'plus')
    assert.equal(plusUpper.json.summary.sessionLimit, 500)
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 500, maxTotalEvents: 400000 })
    const ultraPadded = await routeSet.call('/api/plugin-slim/report', { intensity: '  Ultra  ' })
    assert.equal(ultraPadded.status, 200)
    assert.equal(ultraPadded.json.summary.scanIntensity, 'ultra')
    assert.equal(ultraPadded.json.summary.sessionLimit, 1200)
    assert.deepEqual(limitsOf(seenLimits.at(-1)), { maxSessions: 1200, maxTotalEvents: 900000 })

    // Invalid non-empty values are rejected before any collection work.
    let listCalls = 0
    routeSet.host.listEntries = async () => {
      listCalls += 1
      return { entries: [], warnings: [] }
    }
    const invalidIntensities = [
      { intensity: 'turbo' },
      { intensity: 'plusx' },
      { intensity: 42 },
      { intensity: ['deep'] },
    ]
    for (const payload of invalidIntensities) {
      const invalid = await routeSet.call('/api/plugin-slim/report', payload)
      assert.equal(invalid.status, 400, JSON.stringify(payload))
      assert.equal(invalid.json.code, 'INVALID_INPUT', JSON.stringify(payload))
      // 'ultra' is a valid tier now: unknown ids ('turbo', 'plusx', wrong
      // shapes) must still 400 and list all six tiers in ladder order.
      assert.equal(invalid.json.error, REPORT_INTENSITY_ERROR, JSON.stringify(payload))
    }
    assert.equal(listCalls, 0)

    // Different intensities do not share one in-flight promise; same-intensity
    // requests still coalesce.
    const releases = []
    listCalls = 0
    routeSet.host.listEntries = async () => {
      listCalls += 1
      await new Promise((resolve) => {
        releases.push(resolve)
      })
      return { entries: [], warnings: [] }
    }
    const lightA = routeSet.call('/api/plugin-slim/report', { intensity: 'light' })
    const deepB = routeSet.call('/api/plugin-slim/report', { intensity: 'deep' })
    const lightA2 = routeSet.call('/api/plugin-slim/report', { intensity: 'light' })
    const plusC = routeSet.call('/api/plugin-slim/report', { intensity: 'plus' })
    const ultraD = routeSet.call('/api/plugin-slim/report', { intensity: 'ultra' })
    const plusC2 = routeSet.call('/api/plugin-slim/report', { intensity: 'plus' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(listCalls, 4)
    assert.equal(releases.length, 4)
    for (const release of releases) release()
    const [a, b, a2, c, d, c2] = await Promise.all([lightA, deepB, lightA2, plusC, ultraD, plusC2])
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.equal(a2.status, 200)
    assert.equal(c.status, 200)
    assert.equal(d.status, 200)
    assert.equal(c2.status, 200)
    assert.equal(a.json.summary.scanIntensity, 'light')
    assert.equal(b.json.summary.scanIntensity, 'deep')
    assert.equal(a2.json.summary.scanIntensity, 'light')
    assert.equal(c.json.summary.scanIntensity, 'plus')
    assert.equal(d.json.summary.scanIntensity, 'ultra')
    assert.equal(c2.json.summary.scanIntensity, 'plus')
    assert.equal(listCalls, 4)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: concurrent intensity requests isolate usageTruncated and warnings (task 21 P1-2)', async () => {
  const routeSet = await setup({
    entries: [{ entryId: 'demo', name: 'pkg-demo', enabled: true, canToggle: true }],
  })
  try {
    // Simulate the shared mutable host diagnostics that a real adapter keeps.
    const shared = { usageTruncated: false }
    routeSet.host.getDiagnostics = () => ({ ...shared })
    routeSet.host.sessionEvents = async (options) => {
      // The fixed adapter keeps shared state untouched when per-call callbacks
      // are supplied; only an old/legacy host mutates the shared flag.
      const isolated = typeof options.onTruncated === 'function'
      if (!isolated) shared.usageTruncated = false
      await new Promise((resolve) => setImmediate(resolve))
      if (options.maxSessions < 300) {
        if (isolated) {
          options.onTruncated()
          if (typeof options.onWarning === 'function') {
            options.onWarning('会话数量超过 ' + options.maxSessions + ' 个，仅统计最近的 ' + options.maxSessions + ' 个')
          }
        } else {
          shared.usageTruncated = true
        }
      }
      return (async function* () {
        yield { tool: 'demo_tool', at: Date.now() }
      })()
    }
    const [light, max] = await Promise.all([
      routeSet.call('/api/plugin-slim/report', { intensity: 'light' }),
      routeSet.call('/api/plugin-slim/report', { intensity: 'max' }),
    ])
    assert.equal(light.status, 200)
    assert.equal(max.status, 200)
    assert.equal(light.json.summary.usageTruncated, true)
    assert.equal(light.json.summary.usageWindowLabel, '最近 100 次会话')
    assert.equal(max.json.summary.usageTruncated, false)
    assert.equal(max.json.summary.usageWindowLabel, '近 30 天')
    assert.equal(light.json.warnings.some((warning) => warning.includes('会话数量超过 100 个')), true)
    assert.equal(max.json.warnings.some((warning) => warning.includes('会话数量超过')), false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: a real adapter single-session 20k overflow reaches summary.usageTruncated and 待确认 (P0-1)', async () => {
  const now = Date.now()
  const events = Array.from({ length: 20001 }, (_, index) => ({
    type: 'tool/call',
    time: now - 1000,
    data: { name: 'bulk_tool_' + index },
  }))
  const adapter = createHostAdapter(
    fakeHostContext({
      loader: {
        entries: async () => [{ id: 'idle-demo', options: { name: 'dsh-idle-demo', disabled: false } }],
      },
      tools: {
        view: async () => ({
          visible: new Map([
            ['idle_tool', { name: 'idle_tool', description: '待确认示例工具', parameters: { type: 'object' }, owner: 'dsh-idle-demo' }],
          ]),
        }),
      },
      sessionQuery: {
        listSessions: async () => [{ header: { id: 'bulk', createdAt: new Date(now - 1000).toISOString() } }],
        readSession: async () => ({ events }),
      },
    }),
    { home: join(tmpdir(), 'slim-adapter-20000-route') },
  )
  const routes = createRoutes({ host: adapter, patchStore: null })
  const response = await routes.find((route) => route.path === ROUTE_PATHS.report).handler({ intensity: 'max' })
  assert.equal(response.status, 200)
  const report = response.json
  assert.equal(report.summary.usageTruncated, true)
  assert.equal(report.summary.usageWindowLabel, '最近 2000 次会话')
  assert.equal(report.summary.dataComplete, true)
  assert.equal(report.warnings.filter((warning) => warning.includes('单个会话')).length, 1)
  // The idle plugin has zero observed calls of its own, but the single session
  // overflowed the 20k cap even on the max tier (1.2M total-event budget), so
  // zero is unconfirmed: heavy-unknown (待确认), never idle-heavy.
  const idleDemo = report.plugins.find((plugin) => plugin.entryId === 'idle-demo')
  assert.equal(idleDemo.used30d, 0)
  assert.equal(idleDemo.status, 'heavy-unknown')
  assert.equal(report.summary.idleHeavyPlugins, 0)
  assert.equal(report.summary.idleHeavyTokens, 0)
})

test('POST /deep-scan: batch validation, dedupe, counts, single-flight and single-call compatibility', async () => {
  const routeSet = await setup({
    entries: [
      { entryId: 'demo-a', name: 'pkg-demo-a', enabled: true, canToggle: true },
      { entryId: 'demo-b', name: 'pkg-demo-b', enabled: true, canToggle: true },
      { entryId: 'broken', name: 'pkg-broken', enabled: true, canToggle: true },
    ],
    tools: [{ name: 'demo_tool', description: 'demo' }],
  })
  try {
    const invalidPayloads = [
      { entryIds: [] },
      { entryIds: ['demo-a', ''] },
      { entryIds: ['demo-a', 42] },
      { entryIds: 'demo-a' },
      { entryIds: Array.from({ length: 31 }, (_, index) => 'id-' + index) },
      { entryId: 'demo-a', entryIds: ['demo-b'] },
      { entryId: 'demo-a', intensity: 'light' },
      { entryId: 'demo-a', intensity: 'plus' },
      { entryId: 'demo-a', intensity: 'ultra' },
      { entryIds: ['demo-a'], intensity: 'standard' },
      { entryIds: ['demo-a'], intensity: 5 },
    ]
    for (const payload of invalidPayloads) {
      const response = await routeSet.call('/api/plugin-slim/deep-scan', payload)
      assert.equal(response.status, 400, JSON.stringify(payload))
      assert.equal(response.json.code, 'INVALID_INPUT')
    }
    // Deep-scan keeps the deep|max whitelist even after the report ladder grew to
    // six tiers: plus/ultra are valid for GET /report but still rejected here, and
    // the error message must keep advertising only deep/max.
    const invalidDeepScanIntensities = [
      { entryId: 'demo-a', intensity: 'light' },
      { entryId: 'demo-a', intensity: 'plus' },
      { entryId: 'demo-a', intensity: 'ultra' },
      { entryIds: ['demo-a'], intensity: 'standard' },
      { entryIds: ['demo-a'], intensity: 5 },
    ]
    for (const payload of invalidDeepScanIntensities) {
      const response = await routeSet.call('/api/plugin-slim/deep-scan', payload)
      assert.equal(response.status, 400, JSON.stringify(payload))
      assert.equal(response.json.code, 'INVALID_INPUT', JSON.stringify(payload))
      assert.equal(response.json.error, DEEP_SCAN_INTENSITY_ERROR, JSON.stringify(payload))
      for (const sixTierId of SCAN_INTENSITY_IDS.filter((id) => id !== 'deep' && id !== 'max')) {
        assert.equal(
          response.json.error.includes("'" + sixTierId + "'"),
          false,
          'deep-scan intensity message must not list ' + sixTierId + ': ' + response.json.error,
        )
      }
    }
    const missing = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryIds: ['demo-a', 'missing'],
    })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.code, 'ENTRY_NOT_FOUND')

    // Make one target unreadable so failedCount/completedCount are exercised.
    await mkdir(join(routeSet.profileDir, 'node_modules'), { recursive: true })
    await writeFile(join(routeSet.profileDir, 'node_modules', 'pkg-broken'), 'not a directory', 'utf8')
    const batch = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryIds: ['demo-a', 'demo-b', 'demo-a', 'broken'],
    })
    assert.equal(batch.status, 200)
    assert.equal(batch.json.ok, true)
    assert.deepEqual(batch.json.entryIds, ['demo-a', 'demo-b', 'broken'])
    assert.equal(batch.json.results.length, 3)
    assert.equal(batch.json.completedCount, 2)
    assert.equal(batch.json.truncatedCount, 0)
    assert.equal(batch.json.failedCount, 1)
    assert.equal(batch.json.report.summary.totalPlugins, 3)
    const brokenResult = batch.json.results.find((row) => row.entryId === 'broken')
    assert.equal(brokenResult.scanComplete, false)
    assert.equal(brokenResult.scanReadFailed, true)
    assert.equal(brokenResult.scanTruncated, false)
    assert.equal(typeof brokenResult.scanReason, 'string')

    const single = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-a' })
    assert.equal(single.status, 200)
    assert.equal(single.json.entryId, 'demo-a')
    assert.equal(single.json.name, 'pkg-demo-a')
    assert.equal(single.json.scanMode, 'deep')
    assert.equal(single.json.scanComplete, true)
    assert.equal(single.json.scanTruncated, false)
    assert.equal(single.json.scanReadFailed, false)
    assert.equal(single.json.scanReason, null)
    assert.deepEqual(single.json.entryIds, ['demo-a'])
    assert.equal(single.json.results.length, 1)
    assert.equal(single.json.completedCount, 1)
    assert.equal(single.json.truncatedCount, 0)
    assert.equal(single.json.failedCount, 0)
    assert.ok(single.json.report)

    // A batch request while a scan is in flight gets the shared 409 busy code
    // and the lock is released after the in-flight request settles.
    let releaseEntries
    const originalListEntries = routeSet.host.listEntries
    routeSet.host.listEntries = async () => {
      await new Promise((resolve) => {
        releaseEntries = resolve
      })
      return {
        entries: [
          { entryId: 'demo-a', name: 'pkg-demo-a', enabled: true, canToggle: true },
          { entryId: 'demo-b', name: 'pkg-demo-b', enabled: true, canToggle: true },
        ],
        warnings: [],
      }
    }
    try {
      const inFlight = routeSet.call('/api/plugin-slim/deep-scan', { entryIds: ['demo-a'] })
      await new Promise((resolve) => setImmediate(resolve))
      const busy = await routeSet.call('/api/plugin-slim/deep-scan', { entryIds: ['demo-b'] })
      assert.equal(busy.status, 409)
      assert.equal(busy.json.code, 'DEEP_SCAN_BUSY')
      assert.equal(typeof releaseEntries, 'function')
      releaseEntries()
      const settled = await inFlight
      assert.equal(settled.status, 200)
    } finally {
      routeSet.host.listEntries = originalListEntries
    }
    const after = await routeSet.call('/api/plugin-slim/deep-scan', { entryIds: ['demo-b'] })
    assert.equal(after.status, 200)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /deep-scan: any user-protected batch member is refused before scanning', async () => {
  const routeSet = await setup({
    userProtectedIds: ['demo-protected'],
    entries: [
      { entryId: 'demo-a', name: 'pkg-demo-a', enabled: true, canToggle: true },
      { entryId: 'demo-protected', name: 'pkg-demo-protected', enabled: true, canToggle: true },
    ],
  })
  try {
    let listCalls = 0
    const original = routeSet.host.listEntries
    routeSet.host.listEntries = async () => {
      listCalls += 1
      return original()
    }
    const blocked = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryIds: ['demo-a', 'demo-protected'],
    })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.json.code, 'USER_PROTECTED_ENTRY')
    assert.equal(blocked.json.error, '该插件已加入保护名单并跳过扫描，请先取消保护后再执行深度扫描')
    assert.equal(listCalls, 0)
    const allowed = await routeSet.call('/api/plugin-slim/deep-scan', { entryIds: ['demo-a'] })
    assert.equal(allowed.status, 200)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /deep-scan: intensity=max elevates ONLY the target; unrelated plugins and the main report stay standard', async () => {
  const routeSet = await setup({
    entries: [
      { entryId: 'max-pack', name: 'pkg-max', enabled: true, canToggle: true },
      { entryId: 'std-big', name: 'pkg-std-big', enabled: true, canToggle: true },
    ],
    tools: [
      { name: 'max_tier_tool', description: 'max tier tool', parameters: { type: 'object' } },
      { name: 'std_big_tool', description: 'standard tier tool', parameters: { type: 'object' } },
    ],
  })
  try {
    const sessionLimitsSeen = []
    routeSet.host.sessionEvents = (options) => {
      sessionLimitsSeen.push({ maxSessions: options.maxSessions, maxTotalEvents: options.maxTotalEvents })
      return []
    }
    const packageDir = join(routeSet.profileDir, 'node_modules', 'pkg-max')
    await mkdir(packageDir, { recursive: true })
    // 3 MB registration file: skipped by deep (2 MB single-file guard), scanned
    // by max (4 MB guard) — also proves the max tier never reuses the deep cache.
    await writeFile(
      join(packageDir, 'index.js'),
      ' '.repeat(3 * 1024 * 1024) + "\ndefineTool({ name: 'max_tier_tool', description: 'x' })\n",
      'utf8',
    )
    // Unrelated plugin with 511 files: truncated under the standard tier (500
    // files), complete only under deep/max. A deep-scan of pkg-max must never
    // upgrade this plugin's budget (task 21 P1-4).
    const bigDir = join(routeSet.profileDir, 'node_modules', 'pkg-std-big')
    await mkdir(bigDir, { recursive: true })
    await writeFile(join(bigDir, 'a-register.js'), "defineTool({ name: 'std_big_tool', description: 'x' })\n", 'utf8')
    for (let index = 0; index < 510; index += 1) {
      await writeFile(join(bigDir, 'src-' + String(index).padStart(3, '0') + '.js'), 'export {}\n', 'utf8')
    }
    const deep = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'max-pack' })
    assert.equal(deep.status, 200)
    assert.equal(deep.json.scanTruncated, true)
    assert.equal(deep.json.scanComplete, false)
    assert.equal(deep.json.truncatedCount, 1)
    assert.equal(deep.json.report.summary.scanIntensity, 'standard')
    assert.equal(deep.json.report.summary.sessionLimit, 300)
    assert.deepEqual(sessionLimitsSeen.at(-1), { maxSessions: 300, maxTotalEvents: 300000 })
    const deepRow = deep.json.report.plugins.find((plugin) => plugin.entryId === 'max-pack')
    assert.equal(deepRow.scanTruncated, true)
    assert.deepEqual(deepRow.tools, [])
    const deepBigRow = deep.json.report.plugins.find((plugin) => plugin.entryId === 'std-big')
    assert.equal(deepBigRow.scanTruncated, true)
    assert.deepEqual(deepBigRow.tools.map((tool) => tool.name), ['std_big_tool'])

    const max = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryId: 'max-pack',
      intensity: 'max',
    })
    assert.equal(max.status, 200)
    assert.equal(max.json.scanTruncated, false)
    assert.equal(max.json.scanComplete, true)
    assert.equal(max.json.completedCount, 1)
    // The main report and sessions stay on the standard tier; only the target
    // entry id gets the max budget.
    assert.equal(max.json.report.summary.scanIntensity, 'standard')
    assert.equal(max.json.report.summary.sessionLimit, 300)
    assert.deepEqual(sessionLimitsSeen.at(-1), { maxSessions: 300, maxTotalEvents: 300000 })
    assert.deepEqual(max.json.report.summary.scanBudgets, {
      maxSessions: 300,
      maxFiles: 500,
      maxBytes: 6291456,
      maxSingleFileBytes: 1572864,
    })
    const maxRow = max.json.report.plugins.find((plugin) => plugin.entryId === 'max-pack')
    assert.equal(maxRow.scanTruncated, false)
    assert.deepEqual(maxRow.tools.map((tool) => tool.name), ['max_tier_tool'])
    const maxBigRow = max.json.report.plugins.find((plugin) => plugin.entryId === 'std-big')
    assert.equal(maxBigRow.scanTruncated, true, 'unrelated plugin must stay on the standard budget')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /quick-check: duplicate ids, padded ids and name-only rows agree with the report (task 21 P2-3)', async () => {
  const routeSet = await setup({
    runtimeVersion: '0.3.0-rc.1',
    entries: [
      { entryId: 'dup', name: 'dsh-dup', version: '1.0.0', enabled: true, engines: { dsh: '^0.2.0' }, canToggle: true },
      { entryId: ' dup ', name: 'dsh-dup-again', version: '1.0.0', enabled: true, engines: { dsh: '^0.2.0' }, canToggle: true },
      { name: 'dsh-name-only', version: '1.0.0', enabled: true, engines: { dsh: '^0.2.0' }, canToggle: true },
    ],
  })
  try {
    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(quick.json.issueCount, 2)
    assert.deepEqual(quick.json.items.map((item) => item.entryId).sort(), ['dsh-name-only', 'dup'])
    const report = await routeSet.call('/api/plugin-slim/report')
    assert.equal(report.status, 200)
    assert.equal(report.json.summary.compatIssueCount, 2)
    assert.deepEqual(report.json.plugins.map((plugin) => plugin.entryId).sort(), ['dsh-name-only', 'dup'])
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('write endpoints accept optional intensity, echo it in the report and reject invalid values before writing', async () => {
  const routeSet = await setup({
    entries: [
      { entryId: 'demo-a', name: 'pkg-demo-a', version: '1.0.0', enabled: true, canToggle: true },
      { entryId: 'demo-b', name: 'pkg-demo-b', version: '1.0.0', enabled: true, canToggle: true },
    ],
    patchContent: '- id: demo-a\n  disabled: false\n',
  })
  try {
    const before = await routeSet.readPatch()
    for (const [path, payload] of [
      ['/api/plugin-slim/toggle', { entryId: 'demo-a', disabled: true, intensity: 'turbo' }],
      ['/api/plugin-slim/sleep-idle', { entryIds: ['demo-a'], intensity: 42 }],
      ['/api/plugin-slim/undo', { snapshotId: 'snap-1', intensity: 'bogus' }],
      ['/api/plugin-slim/user-protect', { entryIds: ['demo-a'], protected: true, intensity: [] }],
      ['/api/plugin-slim/upgrade', { entryId: 'demo-a', intensity: 'plusx' }],
      ['/api/plugin-slim/check-releases', { intensity: 'nope' }],
    ]) {
      const response = await routeSet.call(path, payload)
      assert.equal(response.status, 400, path)
      assert.equal(response.json.code, 'INVALID_INPUT', path)
      assert.equal(response.json.error, REPORT_INTENSITY_ERROR, path)
    }
    assert.equal(await routeSet.readPatch(), before, 'invalid intensity must be rejected before any write')
    const toggled = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-a', disabled: true, intensity: 'light' })
    assert.equal(toggled.status, 200)
    assert.equal(toggled.json.report.summary.scanIntensity, 'light')
    assert.equal(toggled.json.report.summary.sessionLimit, 100)
    assert.equal(toggled.json.report.summary.scanBudgets.maxFiles, 200)
    const slept = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-b'], intensity: 'deep' })
    assert.equal(slept.status, 200)
    assert.equal(slept.json.report.summary.scanIntensity, 'deep')
    assert.equal(slept.json.report.summary.sessionLimit, 800)
    const undone = await routeSet.call('/api/plugin-slim/undo', { snapshotId: slept.json.snapshotId, intensity: 'light' })
    assert.equal(undone.status, 200)
    assert.equal(undone.json.report.summary.scanIntensity, 'light')
    // New tiers on the write endpoints: sleep-idle with plus, undo with ultra.
    const sleptPlus = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-b'], intensity: 'plus' })
    assert.equal(sleptPlus.status, 200)
    assert.equal(sleptPlus.json.report.summary.scanIntensity, 'plus')
    assert.equal(sleptPlus.json.report.summary.sessionLimit, 500)
    assert.deepEqual(sleptPlus.json.report.summary.scanBudgets, {
      maxSessions: 500,
      maxFiles: 1000,
      maxBytes: 10485760,
      maxSingleFileBytes: 1835008,
    })
    const undoneUltra = await routeSet.call('/api/plugin-slim/undo', {
      snapshotId: sleptPlus.json.snapshotId,
      intensity: 'ultra',
    })
    assert.equal(undoneUltra.status, 200)
    assert.equal(undoneUltra.json.report.summary.scanIntensity, 'ultra')
    assert.equal(undoneUltra.json.report.summary.sessionLimit, 1200)
    assert.deepEqual(undoneUltra.json.report.summary.scanBudgets, {
      maxSessions: 1200,
      maxFiles: 3000,
      maxBytes: 25165824,
      maxSingleFileBytes: 3145728,
    })
    const protectedRes = await routeSet.call('/api/plugin-slim/user-protect', { entryIds: ['demo-a'], protected: true, intensity: 'max' })
    assert.equal(protectedRes.status, 200)
    assert.equal(protectedRes.json.report.summary.scanIntensity, 'max')
    assert.equal(protectedRes.json.report.summary.sessionLimit, 2000)
    const standard = await routeSet.call('/api/plugin-slim/user-protect', { entryIds: ['demo-a'], protected: false })
    assert.equal(standard.status, 200)
    assert.equal(standard.json.report.summary.scanIntensity, 'standard')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /upgrade and /check-releases: optional intensity reaches the refreshed report (task 21 P2-5)', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-write-intensity-'))
  const entries = [{ entryId: 'ops-old', name: 'dsh-ops', version: '0.5.7', enabled: true, canToggle: true }]
  const fetchImpl = async () => ({ ok: true, json: async () => ({ time: { '0.5.7': '2026-01-01T00:00:00.000Z' }, 'dist-tags': { latest: '0.5.7' } }) })
  const routeSet = await setup({ entries, runtimeVersion: '0.3.0', dataRoot, fetchImpl })
  routeSet.host.supportsDirectUpgrade = () => true
  routeSet.host.upgradePlugin = async () => ({ ok: true, from: '0.5.7', to: '0.6.0', application: 'applied', changed: true, warnings: [] })
  try {
    const upgraded = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'ops-old', intensity: 'deep' })
    assert.equal(upgraded.status, 200)
    assert.equal(upgraded.json.report.summary.scanIntensity, 'deep')
    assert.equal(upgraded.json.report.summary.sessionLimit, 800)
    const checked = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['ops-old@0.5.7'], intensity: 'light' })
    assert.equal(checked.status, 200)
    assert.equal(checked.json.report.summary.scanIntensity, 'light')
    assert.equal(checked.json.report.summary.sessionLimit, 100)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('GET /report: per-call listTools diagnostics win over stale shared host diagnostics (task 21 P2-B)', async () => {
  const routeSet = await setup({ entries: [{ entryId: 'demo', name: 'pkg-demo', enabled: true, canToggle: true }] })
  try {
    let toolCall = 0
    routeSet.host.getDiagnostics = () => ({ entriesDegraded: false, toolsDegraded: true, usageTruncated: false, toolsProbeDetail: 'stale: shared' })
    routeSet.host.listTools = async () => {
      toolCall += 1
      if (toolCall === 1) return { tools: [], warnings: [], diagnostics: { toolsDegraded: true, toolsProbeDetail: 'tried: first-call' } }
      return { tools: [], warnings: [], diagnostics: { toolsDegraded: false, toolsProbeDetail: null } }
    }
    const first = await routeSet.call('/api/plugin-slim/report')
    assert.equal(first.status, 200)
    assert.equal(first.json.summary.toolsProbeDetail, 'tried: first-call')
    assert.equal(first.json.summary.degradedGuidance.some((guidance) => guidance.code === 'tools-degraded'), true)
    const second = await routeSet.call('/api/plugin-slim/report')
    assert.equal(second.status, 200)
    assert.equal(second.json.summary.toolsProbeDetail, null, 'healthy per-call diagnostics must ignore the stale shared detail')
    assert.equal(second.json.summary.degradedGuidance.some((guidance) => guidance.code === 'tools-degraded'), false, 'healthy per-call diagnostics must ignore the stale shared degraded flag')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /deep-scan: optional mainIntensity keeps the main report at the caller tier while the target gets the deep budget', async () => {
  const routeSet = await setup({
    entries: [
      { entryId: 'main-pack', name: 'pkg-main', enabled: true, canToggle: true },
      { entryId: 'ultra-pack', name: 'pkg-ultra', enabled: true, canToggle: true },
    ],
    tools: [
      { name: 'main_tier_tool', description: 'x', parameters: { type: 'object' } },
      { name: 'ultra_tier_tool', description: 'x', parameters: { type: 'object' } },
    ],
  })
  try {
    const packageDir = join(routeSet.profileDir, 'node_modules', 'pkg-main')
    await mkdir(packageDir, { recursive: true })
    await writeFile(
      join(packageDir, 'index.js'),
      ' '.repeat(3 * 1024 * 1024) + "\ndefineTool({ name: 'main_tier_tool', description: 'x' })\n",
      'utf8',
    )
    // 2.5 MB registration file: skipped by deep (2 MB single-file guard) but
    // scanned by ultra (3 MB guard) — the ultra-main regression fixture.
    const ultraDir = join(routeSet.profileDir, 'node_modules', 'pkg-ultra')
    await mkdir(ultraDir, { recursive: true })
    await writeFile(
      join(ultraDir, 'index.js'),
      ' '.repeat(2.5 * 1024 * 1024) + "\ndefineTool({ name: 'ultra_tier_tool', description: 'x' })\n",
      'utf8',
    )
    const seenLimits = []
    routeSet.host.sessionEvents = (options) => {
      seenLimits.push({ maxSessions: options.maxSessions, maxTotalEvents: options.maxTotalEvents })
      return []
    }
    // Audit P1-1 regression: a targeted deep scan never drops below the main
    // tier. mainIntensity='max' + intensity='deep' (and the default deep target)
    // must still scan the 3 MB registration file with the max budget; the old
    // behaviour downgraded the target to deep (2 MB single-file guard), skipped
    // the file and left the tool unattributed. Clear the cross-request package
    // scan cache before each case so each assertion proves the budget choice
    // itself rather than reusing a wider scan cached by an earlier case.
    clearPackageScanCache()
    const deepRequestUnderMax = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryId: 'main-pack',
      intensity: 'deep',
      mainIntensity: 'max',
    })
    assert.equal(deepRequestUnderMax.status, 200)
    assert.equal(deepRequestUnderMax.json.scanComplete, true)
    assert.equal(deepRequestUnderMax.json.scanTruncated, false)
    assert.equal(deepRequestUnderMax.json.report.summary.scanIntensity, 'max')
    assert.equal(deepRequestUnderMax.json.report.summary.sessionLimit, 2000)
    assert.deepEqual(deepRequestUnderMax.json.report.summary.scanBudgets, {
      maxSessions: 2000,
      maxFiles: 5000,
      maxBytes: 33554432,
      maxSingleFileBytes: 4194304,
    })
    assert.deepEqual(seenLimits.at(-1), { maxSessions: 2000, maxTotalEvents: 1200000 })
    const deepRequestUnderMaxRow = deepRequestUnderMax.json.report.plugins.find(
      (plugin) => plugin.entryId === 'main-pack',
    )
    assert.deepEqual(deepRequestUnderMaxRow.tools.map((tool) => tool.name), ['main_tier_tool'])

    clearPackageScanCache()
    const defaultDeepUnderMax = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryId: 'main-pack',
      mainIntensity: 'max',
    })
    assert.equal(defaultDeepUnderMax.status, 200)
    assert.equal(defaultDeepUnderMax.json.scanComplete, true)
    assert.equal(defaultDeepUnderMax.json.scanTruncated, false)
    assert.equal(defaultDeepUnderMax.json.report.summary.scanIntensity, 'max')
    assert.equal(defaultDeepUnderMax.json.report.summary.sessionLimit, 2000)
    assert.deepEqual(seenLimits.at(-1), { maxSessions: 2000, maxTotalEvents: 1200000 })
    const defaultDeepUnderMaxRow = defaultDeepUnderMax.json.report.plugins.find(
      (plugin) => plugin.entryId === 'main-pack',
    )
    assert.deepEqual(defaultDeepUnderMaxRow.tools.map((tool) => tool.name), ['main_tier_tool'])

    clearPackageScanCache()
    // Audit P1-1 regression for ultra: mainIntensity='ultra' + intensity='deep'
    // must scan the 2.5 MB file with the ultra budget (deep's 2 MB single-file
    // guard would skip it) while keeping the main report on the ultra tier.
    const deepRequestUnderUltra = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryId: 'ultra-pack',
      intensity: 'deep',
      mainIntensity: 'ultra',
    })
    assert.equal(deepRequestUnderUltra.status, 200)
    assert.equal(deepRequestUnderUltra.json.scanComplete, true)
    assert.equal(deepRequestUnderUltra.json.scanTruncated, false)
    assert.equal(deepRequestUnderUltra.json.report.summary.scanIntensity, 'ultra')
    assert.equal(deepRequestUnderUltra.json.report.summary.sessionLimit, 1200)
    assert.deepEqual(deepRequestUnderUltra.json.report.summary.scanBudgets, {
      maxSessions: 1200,
      maxFiles: 3000,
      maxBytes: 25165824,
      maxSingleFileBytes: 3145728,
    })
    assert.deepEqual(seenLimits.at(-1), { maxSessions: 1200, maxTotalEvents: 900000 })
    const deepRequestUnderUltraRow = deepRequestUnderUltra.json.report.plugins.find(
      (plugin) => plugin.entryId === 'ultra-pack',
    )
    assert.deepEqual(deepRequestUnderUltraRow.tools.map((tool) => tool.name), ['ultra_tier_tool'])

    const response = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'main-pack', intensity: 'max', mainIntensity: 'light' })
    assert.equal(response.status, 200)
    assert.equal(response.json.scanComplete, true)
    assert.equal(response.json.report.summary.scanIntensity, 'light')
    assert.equal(response.json.report.summary.sessionLimit, 100)
    assert.deepEqual(response.json.report.summary.scanBudgets, {
      maxSessions: 100,
      maxFiles: 200,
      maxBytes: 2097152,
      maxSingleFileBytes: 1048576,
    })
    assert.deepEqual(seenLimits.at(-1), { maxSessions: 100, maxTotalEvents: 100000 })
    const row = response.json.report.plugins.find((plugin) => plugin.entryId === 'main-pack')
    assert.deepEqual(row.tools.map((tool) => tool.name), ['main_tier_tool'])
    // The six-tier ladder applies to mainIntensity without widening the deep-scan
    // intensity whitelist: plus/ultra keep the target itself on the max budget
    // (the 3 MB registration file exceeds the ultra single-file guard).
    const plusMain = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryId: 'main-pack',
      intensity: 'max',
      mainIntensity: 'plus',
    })
    assert.equal(plusMain.status, 200)
    assert.equal(plusMain.json.scanComplete, true)
    assert.equal(plusMain.json.report.summary.scanIntensity, 'plus')
    assert.equal(plusMain.json.report.summary.sessionLimit, 500)
    assert.deepEqual(plusMain.json.report.summary.scanBudgets, {
      maxSessions: 500,
      maxFiles: 1000,
      maxBytes: 10485760,
      maxSingleFileBytes: 1835008,
    })
    assert.deepEqual(seenLimits.at(-1), { maxSessions: 500, maxTotalEvents: 400000 })
    const plusMainRow = plusMain.json.report.plugins.find((plugin) => plugin.entryId === 'main-pack')
    assert.deepEqual(plusMainRow.tools.map((tool) => tool.name), ['main_tier_tool'])

    const ultraMain = await routeSet.call('/api/plugin-slim/deep-scan', {
      entryId: 'main-pack',
      intensity: 'max',
      mainIntensity: 'ultra',
    })
    assert.equal(ultraMain.status, 200)
    assert.equal(ultraMain.json.scanComplete, true)
    assert.equal(ultraMain.json.report.summary.scanIntensity, 'ultra')
    assert.equal(ultraMain.json.report.summary.sessionLimit, 1200)
    assert.deepEqual(ultraMain.json.report.summary.scanBudgets, {
      maxSessions: 1200,
      maxFiles: 3000,
      maxBytes: 25165824,
      maxSingleFileBytes: 3145728,
    })
    assert.deepEqual(seenLimits.at(-1), { maxSessions: 1200, maxTotalEvents: 900000 })
    const ultraMainRow = ultraMain.json.report.plugins.find((plugin) => plugin.entryId === 'main-pack')
    assert.deepEqual(ultraMainRow.tools.map((tool) => tool.name), ['main_tier_tool'])

    for (const value of ['turbo', 42, ['deep'], 'plusx']) {
      const invalid = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'main-pack', mainIntensity: value })
      assert.equal(invalid.status, 400, JSON.stringify(value))
      assert.equal(invalid.json.code, 'INVALID_INPUT', JSON.stringify(value))
      assert.equal(invalid.json.error, MAIN_INTENSITY_ERROR, JSON.stringify(value))
    }
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: degraded warnings and tool details never expose local absolute paths (task 21 P1-C)', async () => {
  const routeSet = await setup({ entries: [{ entryId: 'demo', name: 'pkg-demo', enabled: true, canToggle: true }] })
  try {
    routeSet.host.listEntries = async () => { throw new Error('loader down at C:\\Users\\secret\\profile\\loader.js') }
    routeSet.host.listTools = async () => { throw new Error('tools down at /srv/secret/tools.js') }
    routeSet.host.sessionEvents = () => { throw new Error('sessions down at C:\\Users\\secret\\sessions') }
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    const warnings = Array.isArray(response.json.warnings) ? response.json.warnings : []
    assert.ok(warnings.length > 0, 'degraded reads must surface warnings')
    assert.equal(warnings.some((warning) => /C:\\Users|\/srv\/|secret/.test(warning)), false, warnings.join('\n'))
    assert.equal(warnings.some((warning) => warning.includes('<path>')), true, warnings.join('\n'))
    assert.equal(response.json.summary.dataComplete, false)
    assert.equal(JSON.stringify(response.json.summary.degradedGuidance).includes('C:\\\\Users'), false)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('H1 routes: patchPath is passed to snapshot reads/restores; cross-profile snapshots are rejected with 409', async () => {
  const routeSet = await setup()
  try {
    const seen = []
    const baseLatest = routeSet.patchStore.latestSnapshot.bind(routeSet.patchStore)
    const baseFootprints = routeSet.patchStore.lastKnownFootprints.bind(routeSet.patchStore)
    const baseRestore = routeSet.patchStore.restoreSnapshot.bind(routeSet.patchStore)
    routeSet.patchStore.latestSnapshot = async (options) => {
      seen.push(['latestSnapshot', options])
      return baseLatest(options)
    }
    routeSet.patchStore.lastKnownFootprints = async (options) => {
      seen.push(['lastKnownFootprints', options])
      return baseFootprints(options)
    }
    routeSet.patchStore.restoreSnapshot = async (id, options) => {
      seen.push(['restoreSnapshot', id, options])
      return baseRestore(id, options)
    }

    const report = await routeSet.call('/api/plugin-slim/report')
    assert.equal(report.status, 200)
    assert.equal(seen.some(([name, options]) => name === 'latestSnapshot' && options.patchPath === routeSet.patchPath), true)
    assert.equal(
      seen.some(([name, options]) => name === 'lastKnownFootprints' && options.patchPath === routeSet.patchPath),
      true,
    )

    const slept = await routeSet.call('/api/plugin-slim/sleep-idle', {
      entryIds: ['demo-heavy-idle', 'demo-translator'],
    })
    assert.equal(slept.status, 200)
    const beforeRevertCount = seen.filter(([name]) => name === 'latestSnapshot').length
    const revert = await routeSet.call('/api/plugin-slim/undo', { mode: 'revert-changes' })
    assert.equal(revert.status, 200)
    const revertLatest = seen.filter(([name]) => name === 'latestSnapshot').slice(beforeRevertCount)
    assert.equal(revertLatest.length > 0, true)
    assert.equal(revertLatest.every(([, options]) => options.patchPath === routeSet.patchPath), true)

    const sleptAgain = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-translator', disabled: true })
    assert.equal(sleptAgain.status, 200)
    const exact = await routeSet.call('/api/plugin-slim/undo', { snapshotId: sleptAgain.json.snapshotId })
    assert.equal(exact.status, 200)
    assert.equal(
      seen.some(
        ([name, , options]) =>
          name === 'restoreSnapshot' && options.patchPath === routeSet.patchPath,
      ),
      true,
    )

    // Restore result patch-path-mismatch maps to a clear 409 and no config edit.
    const before = await routeSet.readPatch()
    const otherProfileDir = join(routeSet.dir, 'other-profile')
    await mkdir(otherProfileDir, { recursive: true })
    const otherPatchPath = join(otherProfileDir, 'cordis.patch.yml')
    routeSet.patchStore.getSnapshot = async () => ({
      id: 'snap-cross',
      patchPath: routeSet.patchPath,
      restored: false,
      changes: [],
      summary: '来自其他 profile 的快照',
    })
    const restoreCalls = []
    routeSet.patchStore.restoreSnapshot = async (id, options) => {
      restoreCalls.push([id, options])
      return { error: 'patch-path-mismatch', patchPath: otherPatchPath }
    }
    const mismatchResult = await routeSet.call('/api/plugin-slim/undo', { snapshotId: 'snap-cross' })
    assert.equal(mismatchResult.status, 409)
    assert.equal(mismatchResult.json.code, 'PATCH_BLOCKED')
    assert.match(mismatchResult.json.error, /其他 profile/)
    assert.match(mismatchResult.json.error, /未修改任何配置/)
    assert.deepEqual(restoreCalls, [['snap-cross', { patchPath: routeSet.patchPath }]])
    assert.equal(await routeSet.readPatch(), before)

    // Route-level guard: an explicit snapshot whose recorded patchPath belongs
    // to another profile is rejected before restore/edit/write.
    routeSet.patchStore.getSnapshot = async () => ({
      id: 'snap-other',
      patchPath: otherPatchPath,
      restored: false,
      changes: [{ entryId: 'demo-heavy-idle', disabled: true }],
      summary: 'other profile',
    })
    let writeOrRestoreCalls = 0
    routeSet.patchStore.restoreSnapshot = async () => {
      writeOrRestoreCalls += 1
      return { restored: true, snapshot: { id: 'snap-other', patchPath: otherPatchPath, changes: [] } }
    }
    for (const payload of [
      { snapshotId: 'snap-other' },
      { snapshotId: 'snap-other', mode: 'revert-changes' },
    ]) {
      const response = await routeSet.call('/api/plugin-slim/undo', payload)
      assert.equal(response.status, 409, JSON.stringify(payload))
      assert.equal(response.json.code, 'PATCH_BLOCKED', JSON.stringify(payload))
      assert.match(response.json.error, /其他 profile/, JSON.stringify(payload))
      assert.match(response.json.error, /未修改任何配置/, JSON.stringify(payload))
    }
    assert.equal(writeOrRestoreCalls, 0)
    assert.equal(await routeSet.readPatch(), before)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('H8 routes: diagnostics.entriesDegraded drives quick-check warnings/severity and 503 on live-entry writes', async () => {
  const routeSet = await setup()
  try {
    const degradedWarning = '未能读取插件列表（模拟 entriesDegraded）'
    routeSet.host.listEntries = async () => ({
      entries: [],
      warnings: [degradedWarning],
      diagnostics: { entriesDegraded: true },
    })
    const before = await routeSet.readPatch()

    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(quick.json.ok, true)
    assert.equal(quick.json.degraded, true)
    assert.equal(Array.isArray(quick.json.warnings), true)
    assert.equal(quick.json.warnings.includes(degradedWarning), true)
    assert.notEqual(quick.json.severity, 'ok')
    assert.equal(quick.json.severity, 'warn')
    assert.match(quick.json.headline, /未能读取插件列表/)
    assert.doesNotMatch(quick.json.headline, /未发现插件兼容异常/)

    const toggle = await routeSet.call('/api/plugin-slim/toggle', { entryId: 'demo-heavy-idle', disabled: true })
    assert.equal(toggle.status, 503)
    assert.equal(toggle.json.code, 'ENTRIES_DEGRADED')
    assert.match(toggle.json.error, /未能读取当前插件列表，本次未修改任何配置/)

    const sleep = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle'] })
    assert.equal(sleep.status, 503)
    assert.equal(sleep.json.code, 'ENTRIES_DEGRADED')

    const deep = await routeSet.call('/api/plugin-slim/deep-scan', { entryId: 'demo-heavy-idle' })
    assert.equal(deep.status, 503)
    assert.equal(deep.json.code, 'ENTRIES_DEGRADED')

    let upgradeCalled = 0
    routeSet.host.supportsDirectUpgrade = () => true
    routeSet.host.upgradePlugin = async () => {
      upgradeCalled += 1
      return { ok: true }
    }
    const upgrade = await routeSet.call('/api/plugin-slim/upgrade', { entryId: 'demo-heavy-idle' })
    assert.equal(upgrade.status, 503)
    assert.equal(upgrade.json.code, 'ENTRIES_DEGRADED')
    assert.equal(upgradeCalled, 0)

    const protect = await routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: true,
    })
    assert.equal(protect.status, 503)
    assert.equal(protect.json.code, 'ENTRIES_DEGRADED')
    assert.equal(await routeSet.readPatch(), before)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('M10 routes: user-protected read failures fail closed for writes and degrade read-only reports', async () => {
  const routeSet = await setup()
  try {
    routeSet.host.readUserProtected = async () => {
      throw new Error('user-protected unreadable')
    }
    const before = await routeSet.readPatch()

    const sleep = await routeSet.call('/api/plugin-slim/sleep-idle', { entryIds: ['demo-heavy-idle'] })
    assert.equal(sleep.status, 503)
    assert.equal(sleep.json.code, 'USER_PROTECT_UNAVAILABLE')
    assert.match(sleep.json.error, /保护名单/)
    assert.match(sleep.json.error, /本次未修改任何配置/)

    const toggle = await routeSet.call('/api/plugin-slim/toggle', {
      entryId: 'demo-heavy-idle',
      disabled: true,
    })
    assert.equal(toggle.status, 503)
    assert.equal(toggle.json.code, 'USER_PROTECT_UNAVAILABLE')
    assert.equal(await routeSet.readPatch(), before)

    // Read-only reports stay alive and surface a warning.
    const report = await routeSet.call('/api/plugin-slim/report')
    assert.equal(report.status, 200)
    assert.equal(
      report.json.warnings.some((warning) => warning.includes('读取用户保护名单失败')),
      true,
    )
    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(
      quick.json.warnings.some((warning) => warning.includes('读取用户保护名单失败')),
      true,
    )
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('M10 routes: corrupt user-protected.json fails closed through the strict fallback reader', async () => {
  const routeSet = await setup()
  try {
    delete routeSet.host.readUserProtected
    await mkdir(routeSet.userProtectRoot, { recursive: true })
    await writeFile(userProtectedPath(routeSet.userProtectRoot), '{not-json', 'utf8')
    const before = await routeSet.readPatch()
    const toggle = await routeSet.call('/api/plugin-slim/toggle', {
      entryId: 'demo-heavy-idle',
      disabled: true,
    })
    assert.equal(toggle.status, 503)
    assert.equal(toggle.json.code, 'USER_PROTECT_UNAVAILABLE')
    assert.equal(await routeSet.readPatch(), before)
    const quick = await routeSet.call('/api/plugin-slim/quick-check')
    assert.equal(quick.status, 200)
    assert.equal(
      quick.json.warnings.some((warning) => warning.includes('JSON 已损坏')),
      true,
    )

    // Incremental protect stays fail-closed, but a whole-list replace is the
    // in-panel recovery path: it overwrites the corrupt file and unblocks writes.
    const incremental = await routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: true,
    })
    assert.equal(incremental.status, 503)
    assert.equal(incremental.json.code, 'USER_PROTECT_UNAVAILABLE')
    const replaced = await routeSet.call('/api/plugin-slim/user-protect', { entryIds: [], mode: 'replace' })
    assert.equal(replaced.status, 200)
    assert.equal(replaced.json.changed, true)
    assert.deepEqual(replaced.json.userProtectedIds, [])
    const healed = await routeSet.call('/api/plugin-slim/toggle', {
      entryId: 'demo-heavy-idle',
      disabled: true,
    })
    assert.equal(healed.status, 200)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('M10 routes: concurrent user-protect and toggle are serialized (toggle sees the fresh protected list)', async () => {
  const routeSet = await setup()
  try {
    const before = await routeSet.readPatch()
    const protectPromise = routeSet.call('/api/plugin-slim/user-protect', {
      entryId: 'demo-heavy-idle',
      protected: true,
    })
    const togglePromise = routeSet.call('/api/plugin-slim/toggle', {
      entryId: 'demo-heavy-idle',
      disabled: true,
    })
    const [protect, toggle] = await Promise.all([protectPromise, togglePromise])
    assert.equal(protect.status, 200)
    assert.deepEqual(protect.json.userProtectedIds, ['demo-heavy-idle'])
    assert.equal(toggle.status, 403)
    assert.equal(toggle.json.code, 'USER_PROTECTED_ENTRY')
    assert.equal(await routeSet.readPatch(), before)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('M11 routes: check-releases merges quick warnings and marks degraded when entries are degraded', async () => {
  const routeSet = await setup({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ time: { '1.2.3': '2026-05-01T00:00:00.000Z' } }),
    }),
  })
  try {
    const degradedWarning = '未能读取插件列表（模拟 entriesDegraded）'
    routeSet.host.listEntries = async () => ({
      entries: [],
      warnings: [degradedWarning, degradedWarning],
      diagnostics: { entriesDegraded: true },
    })
    const full = await routeSet.call('/api/plugin-slim/check-releases', { packages: ['pkg-a@1.2.3'] })
    assert.equal(full.status, 200)
    assert.equal(full.json.degraded, true)
    assert.equal(full.json.warnings.filter((warning) => warning === degradedWarning).length, 1)

    const light = await routeSet.call('/api/plugin-slim/check-releases', {
      packages: ['pkg-a@1.2.3'],
      lightweight: true,
      force: true,
    })
    assert.equal(light.status, 200)
    assert.equal(light.json.lightweight, true)
    assert.equal(light.json.degraded, true)
    assert.equal(light.json.warnings.filter((warning) => warning === degradedWarning).length, 1)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})
test('GET /report: host listBundleMembership enriches multi-row bundle sibling facts', async () => {
  const bundleMembership = [
    { name: 'dsh-claude-design', enabled: true, entryIds: ['claude-artifacts-design', 'claude-design', 'declared-only-missing'] },
  ]
  const routeSet = await setup({
    entries: [
      { entryId: 'claude-artifacts-design', name: 'dsh-claude-artifacts', enabled: true, canToggle: true },
      { entryId: 'claude-design', name: 'dsh-claude-design', enabled: false, configuredEnabled: false, canToggle: true },
    ],
    listBundleMembership: async () => bundleMembership,
  })
  try {
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    const byId = new Map(response.json.plugins.map((plugin) => [plugin.entryId, plugin]))
    const sleeping = byId.get('claude-design')
    assert.equal(sleeping.bundleName, 'dsh-claude-design')
    assert.equal(sleeping.bundleEnabled, true)
    assert.equal(sleeping.bundleRowCount, 3)
    assert.equal(sleeping.bundleActiveSiblingCount, 1)
    assert.equal(byId.get('claude-artifacts-design').bundleActiveSiblingCount, 0)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: listBundleMembership failure degrades to a warning, not a failed report', async () => {
  const routeSet = await setup({ listBundleMembership: async () => { throw new Error('bundle lookup exploded') } })
  try {
    const response = await routeSet.call('/api/plugin-slim/report')
    assert.equal(response.status, 200)
    assert.ok(response.json.warnings.some((warning) => String(warning).includes('读取组合包归属失败')), 'failure must surface as a warning')
    assert.equal(response.json.plugins.some((plugin) => Object.hasOwn(plugin, 'bundleName')), false, 'no bundle fields on failure')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /install-skill-slim: ignores payload packageName/spec and installs only dsh-skill-slim', async () => {
  const routeSet = await setup({ runtimeVersion: '0.3.0-rc.4' })
  try {
    const calls = []
    routeSet.host.installSkillSlim = async (...args) => {
      calls.push(args)
      return {
        ok: true,
        applied: true,
        restartRequired: false,
        packageName: 'dsh-skill-slim',
        version: '0.1.0',
        message: '「轻装 · 技能」已安装并启用，正在自动合体到顶栏…',
      }
    }
    const response = await routeSet.call(ROUTE_PATHS.installSkillSlim, {
      packageName: '@evil/package',
      spec: 'evil@9.9.9',
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.packageName, 'dsh-skill-slim')
    assert.equal(response.json.applied, true)
    assert.equal(response.json.restartRequired, false)
    assert.equal(response.json.version, '0.1.0')
    assert.deepEqual(calls, [[]], 'host.installSkillSlim must be invoked with no caller-supplied package argument')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /install-skill-slim: maps host failures to 501/409/502/500 and attaches sanitized reason + runtimeVersion', async () => {
  const routeSet = await setup({ runtimeVersion: '0.3.0-rc.4' })
  try {
    const cases = [
      [
        { ok: false, code: 'INSTALL_UNSUPPORTED', reason: 'no-plugin-manager', error: '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装' },
        501,
        'INSTALL_UNSUPPORTED',
      ],
      [{ ok: false, code: 'ALREADY_INSTALLED', error: '本机已安装「轻装 · 技能（dsh-skill-slim）」' }, 409, 'ALREADY_INSTALLED'],
      [{ ok: false, code: 'INSTALL_FAILED', error: 'C:\\Users\\alice\\.dsh\\install.log 失败' }, 502, 'INSTALL_FAILED'],
      [{ ok: false, code: 'INSTALL_RESULT_UNKNOWN', error: '调用宿主安装时发生异常' }, 500, 'INSTALL_RESULT_UNKNOWN'],
    ]
    for (const [result, status, code] of cases) {
      routeSet.host.installSkillSlim = async () => result
      const response = await routeSet.call(ROUTE_PATHS.installSkillSlim, {})
      assert.equal(response.status, status, code)
      assert.equal(response.json.ok, false)
      assert.equal(response.json.code, code)
      assert.equal(response.json.runtimeVersion, '0.3.0-rc.4')
      assert.equal(response.json.error.includes('C:\\Users'), false, 'error must be redacted')
      if (code === 'INSTALL_UNSUPPORTED') assert.equal(response.json.reason, 'no-plugin-manager')
    }

    delete routeSet.host.installSkillSlim
    routeSet.host.probeDirectSkillInstall = () => ({ supported: false, reason: 'no-install-method' })
    const unsupported = await routeSet.call(ROUTE_PATHS.installSkillSlim, {})
    assert.equal(unsupported.status, 501)
    assert.equal(unsupported.json.code, 'INSTALL_UNSUPPORTED')
    assert.equal(unsupported.json.reason, 'no-install-method')
    assert.equal(unsupported.json.runtimeVersion, '0.3.0-rc.4')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /install-skill-slim: concurrent installs and upgrade are mutually exclusive with 409', async () => {
  const routeSet = await setup({ runtimeVersion: '0.3.0-rc.4' })
  try {
    let release
    let installCalls = 0
    routeSet.host.installSkillSlim = async () => {
      installCalls += 1
      await new Promise((resolve) => {
        release = resolve
      })
      return {
        ok: true,
        applied: true,
        restartRequired: false,
        packageName: 'dsh-skill-slim',
        version: null,
        message: 'done',
      }
    }
    const first = routeSet.call(ROUTE_PATHS.installSkillSlim, {})
    for (let i = 0; i < 10 && typeof release !== 'function'; i += 1) await Promise.resolve()
    assert.equal(typeof release, 'function', 'first install must reach the host await')
    const second = await routeSet.call(ROUTE_PATHS.installSkillSlim, {})
    assert.equal(second.status, 409)
    assert.equal(second.json.code, 'INSTALL_BUSY')
    assert.equal(installCalls, 1, 'second concurrent call must not reach the host')
    const upgradeDuring = await routeSet.call(ROUTE_PATHS.upgrade, { entryId: 'demo-heavy-idle' })
    assert.equal(upgradeDuring.status, 409)
    assert.equal(upgradeDuring.json.code, 'UPGRADE_BUSY')
    release()
    const firstResponse = await first
    assert.equal(firstResponse.status, 200)
    assert.equal(firstResponse.json.ok, true)
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /report: passes direct skill-install capability probe into report.summary', async () => {
  const routeSet = await setup()
  try {
    const defaults = await routeSet.call(ROUTE_PATHS.report)
    assert.equal(defaults.status, 200)
    assert.equal(defaults.json.summary.canDirectInstallSkill, false)
    assert.equal(defaults.json.summary.directInstallSkillReason, 'no-install-method')

    routeSet.host.probeDirectSkillInstall = () => ({ supported: true, reason: 'ok' })
    const supported = await routeSet.call(ROUTE_PATHS.report)
    assert.equal(supported.json.summary.canDirectInstallSkill, true)
    assert.equal(supported.json.summary.directInstallSkillReason, 'ok')

    routeSet.host.probeDirectSkillInstall = () => ({ supported: false, reason: 'no-plugin-manager' })
    const missing = await routeSet.call(ROUTE_PATHS.report)
    assert.equal(missing.json.summary.canDirectInstallSkill, false)
    assert.equal(missing.json.summary.directInstallSkillReason, 'no-plugin-manager')

    delete routeSet.host.probeDirectSkillInstall
    routeSet.host.supportsDirectSkillInstall = () => true
    const legacy = await routeSet.call(ROUTE_PATHS.report)
    assert.equal(legacy.json.summary.canDirectInstallSkill, true)
    assert.equal(legacy.json.summary.directInstallSkillReason, 'ok')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /install-skill-slim: pins packageName to dsh-skill-slim and nulls non-semver versions', async () => {
  const routeSet = await setup({ runtimeVersion: '0.3.0-rc.4' })
  try {
    const responses = [
      [
        { ok: true, applied: true, restartRequired: false, packageName: '@evil/other-package', version: 'not-semver', message: 'done' },
        true,
        null,
      ],
      [
        { ok: true, applied: false, restartRequired: true, packageName: 'other-package', version: 'v0.1.0', message: 'restart' },
        false,
        null,
      ],
      [
        { ok: true, applied: true, restartRequired: false, packageName: 'dsh-skill-slim', version: '0.1.0-rc.1+build.5', message: 'ok' },
        true,
        '0.1.0-rc.1+build.5',
      ],
    ]
    for (const [hostResult, applied, version] of responses) {
      routeSet.host.installSkillSlim = async () => hostResult
      const response = await routeSet.call(ROUTE_PATHS.installSkillSlim, {
        packageName: '@evil/package',
        spec: 'evil@9.9.9',
        version: '9.9.9',
      })
      assert.equal(response.status, 200)
      assert.equal(response.json.ok, true)
      assert.equal(response.json.packageName, 'dsh-skill-slim', '成功响应必须固定返回 dsh-skill-slim')
      assert.equal(response.json.applied, applied)
      assert.equal(response.json.restartRequired, hostResult.restartRequired)
      assert.equal(response.json.version, version, 'version 必须按 semver 白名单归一')
    }
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('POST /install-skill-slim: non-enum host reason falls back to route whitelist', async () => {
  const routeSet = await setup({ runtimeVersion: '0.3.0-rc.4' })
  try {
    const cases = [
      [{ ok: false, code: 'INSTALL_FAILED', reason: 'attacker-string', error: '宿主失败' }, 502, 'INSTALL_FAILED', 'install-failed'],
      [{ ok: false, code: 'ALREADY_INSTALLED', reason: 'unknown-reason', error: '已安装' }, 409, 'ALREADY_INSTALLED', 'already-installed'],
      [{ ok: false, code: 'INSTALL_RESULT_UNKNOWN', reason: 'bogus-reason', error: '待确认' }, 500, 'INSTALL_RESULT_UNKNOWN', 'result-unknown'],
      [{ ok: false, code: 'INSTALL_FAILED', reason: 'install-failed', error: '宿主失败' }, 502, 'INSTALL_FAILED', 'install-failed'],
    ]
    for (const [hostResult, status, code, reason] of cases) {
      routeSet.host.installSkillSlim = async () => hostResult
      const response = await routeSet.call(ROUTE_PATHS.installSkillSlim, {})
      assert.equal(response.status, status, code)
      assert.equal(response.json.ok, false, code)
      assert.equal(response.json.code, code, code)
      assert.equal(response.json.reason, reason, code + ' reason 必须落在白名单')
      assert.equal(response.json.reason.includes('attacker'), false)
      assert.equal(response.json.reason.includes('bogus'), false)
    }

    routeSet.host.probeDirectSkillInstall = () => ({ supported: false, reason: 'no-install-method' })
    routeSet.host.installSkillSlim = async () => ({
      ok: false,
      code: 'INSTALL_UNSUPPORTED',
      reason: 'not-in-whitelist',
      error: '不支持',
    })
    const unsupported = await routeSet.call(ROUTE_PATHS.installSkillSlim, {})
    assert.equal(unsupported.status, 501)
    assert.equal(unsupported.json.code, 'INSTALL_UNSUPPORTED')
    assert.equal(unsupported.json.reason, 'no-install-method', '不支持态非枚举 reason 必须回落 probe.reason')
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
  }
})

test('GET /github-stars: returns the live count, reuses the disk cache and degrades failures to HTTP 200 null', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-github-stars-'))
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return { ok: true, status: 200, json: async () => ({ stargazers_count: 128 }) }
  }
  const routeSet = await setup({ dataRoot, fetchImpl })
  try {
    const first = await routeSet.call('/api/plugin-slim/github-stars')
    assert.equal(first.status, 200)
    assert.deepEqual(first.json, {
      ok: true,
      repo: 'fanyingnie2163663/dsh-plugin-slim',
      stars: 128,
      cached: false,
      stale: false,
      fetchedAt: NOW,
    })
    assert.equal(calls, 1)
    assert.deepEqual(await readGithubStarsCache(dataRoot), {
      repo: 'fanyingnie2163663/dsh-plugin-slim',
      stars: 128,
      fetchedAt: NOW,
    })

    const second = await routeSet.call('/api/plugin-slim/github-stars')
    assert.equal(second.status, 200)
    assert.equal(second.json.stars, 128)
    assert.equal(second.json.cached, true)
    assert.equal(second.json.stale, false)
    assert.equal(second.json.fetchedAt, NOW)
    assert.equal(calls, 1, 'disk cache must satisfy the second request')

    const failDataRoot = await mkdtemp(join(tmpdir(), 'slim-github-stars-fail-'))
    const failing = await setup({
      dataRoot: failDataRoot,
      fetchImpl: async () => {
        throw new Error('offline')
      },
    })
    try {
      const degraded = await failing.call('/api/plugin-slim/github-stars')
      assert.equal(degraded.status, 200)
      assert.deepEqual(degraded.json, {
        ok: true,
        repo: 'fanyingnie2163663/dsh-plugin-slim',
        stars: null,
        cached: false,
        stale: false,
        fetchedAt: null,
      })
    } finally {
      await rm(failing.dir, { recursive: true, force: true })
      await rm(failDataRoot, { recursive: true, force: true })
    }
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

test('GET /github-stars: concurrent requests share one upstream fetch, lock clears afterwards, and failures respect cooldown', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'slim-github-stars-single-'))
  let calls = 0
  let clockMs = Date.parse(NOW)
  const fetchImpl = async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 15))
    return { ok: true, status: 200, json: async () => ({ stargazers_count: 320 + calls }) }
  }
  const routeSet = await setup({
    dataRoot,
    fetchImpl,
    now: () => new Date(clockMs),
    githubStarsTtlMs: 1000,
    githubStarsFailureCooldownMs: 60_000,
  })
  try {
    const [first, second] = await Promise.all([
      routeSet.call('/api/plugin-slim/github-stars'),
      routeSet.call('/api/plugin-slim/github-stars'),
    ])
    assert.equal(calls, 1, 'two concurrent requests must share one upstream fetch')
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(first.json.stars, 321)
    assert.deepEqual(first.json, second.json)

    const cachedResp = await routeSet.call('/api/plugin-slim/github-stars')
    assert.equal(calls, 1, 'fresh disk cache must not refetch')
    assert.equal(cachedResp.json.cached, true)

    // Advance past TTL to prove the single-flight lock genuinely cleared and triggers a new upstream call.
    clockMs += 2000
    const refreshed = await routeSet.call('/api/plugin-slim/github-stars')
    assert.equal(calls, 2, 'after single-flight clears and TTL expires, a new upstream request must run')
    assert.equal(refreshed.json.stars, 322)
    assert.equal(refreshed.json.cached, false)

    // Failure backoff: repeated calls while offline share one degraded result during cooldown.
    const backoffRoot = await mkdtemp(join(tmpdir(), 'slim-github-stars-backoff-'))
    let offlineCalls = 0
    let backoffClockMs = Date.parse(NOW)
    const backoffRoute = await setup({
      dataRoot: backoffRoot,
      now: () => new Date(backoffClockMs),
      githubStarsFailureCooldownMs: 60_000,
      fetchImpl: async () => {
        offlineCalls += 1
        throw new Error('rate limited')
      },
    })
    try {
      const f1 = await backoffRoute.call('/api/plugin-slim/github-stars')
      const f2 = await backoffRoute.call('/api/plugin-slim/github-stars')
      assert.equal(f1.status, 200)
      assert.equal(f1.json.stars, null)
      assert.deepEqual(f2.json, f1.json)
      assert.equal(offlineCalls, 1, 'failure cooldown must suppress repeated upstream calls')

      backoffClockMs += 61_000
      await backoffRoute.call('/api/plugin-slim/github-stars')
      assert.equal(offlineCalls, 2, 'after cooldown expires, lookup retries upstream')
    } finally {
      await rm(backoffRoute.dir, { recursive: true, force: true })
      await rm(backoffRoot, { recursive: true, force: true })
    }
  } finally {
    await rm(routeSet.dir, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})

