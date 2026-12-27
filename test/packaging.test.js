import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSeq, parseDocument } from 'yaml'
import * as plugin from '../lib/index.js'
import { createRoutes } from '../lib/routes.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Forbidden tool-SDK identifiers anywhere in shipped source or the manifest. */
const FORBIDDEN_TOKENS = Object.freeze(['@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery', 'schemastery', 'typert'])

/** Dynamic-code red lines (built from strings so the patterns stay readable). */
const FORBIDDEN_DYNAMIC = Object.freeze([
  new RegExp('window[.]confirm'),
  new RegExp('new[ \t]+Function'),
  new RegExp('eval[ \t]*[(]'),
])

async function readText(relativePath) {
  return readFile(join(ROOT, relativePath), 'utf8')
}

function fileExists(relativePath) {
  return existsSync(join(ROOT, relativePath))
}

/** Every real production source file (no test files). */
async function listProductionSources() {
  const files = []
  for (const dir of ['lib', 'scripts']) {
    const absolute = join(ROOT, dir)
    if (!existsSync(absolute)) continue
    for (const name of await readdir(absolute)) {
      if (/\.(?:js|mjs|cjs)$/.test(name)) files.push(dir + '/' + name)
    }
  }
  if (fileExists('client.js')) files.push('client.js')
  return files.sort()
}

test('package.json: standalone ESM manifest with only yaml and a wide DSH range', async () => {
  const manifest = JSON.parse(await readText('package.json'))
  assert.equal(manifest.name, 'dsh-plugin-slim')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.main, './lib/index.js')
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), ['yaml'])

  const dependencyNames = Object.keys({
    ...(manifest.dependencies ?? {}),
    ...(manifest.devDependencies ?? {}),
    ...(manifest.peerDependencies ?? {}),
    ...(manifest.optionalDependencies ?? {}),
  })
  for (const forbidden of FORBIDDEN_TOKENS) {
    assert.equal(dependencyNames.includes(forbidden), false, 'manifest must not depend on ' + forbidden)
  }

  assert.match(String(manifest.engines?.node ?? ''), />=\s*20\.0\.0/)
  const dshRange = String(manifest.engines?.dsh ?? '')
  const peerRange = String(manifest.peerDependencies?.['@deepseek-ai/dsh'] ?? '')
  assert.equal(peerRange, dshRange, 'peerDependencies["@deepseek-ai/dsh"] must mirror engines.dsh')
  assert.equal(
    dshRange,
    '>=0.1.5-alpha.1 <0.2.0 || >=0.2.0-0 <0.3.0 || >=0.3.0-rc.1 <0.4.0 || >=0.4.0-0 <0.5.0',
  )
  assert.ok(dshRange.includes('>=0.1.5-alpha.1 <0.2.0'), 'engines.dsh must cover the 0.1.5 line: ' + dshRange)
  assert.ok(dshRange.includes('>=0.2.0-0 <0.3.0'), 'engines.dsh must cover the 0.2.x line: ' + dshRange)
  assert.ok(dshRange.includes('>=0.3.0-rc.1 <0.4.0'), 'engines.dsh must cover the verified 0.3.x line: ' + dshRange)
  assert.ok(dshRange.includes('>=0.4.0-0 <0.5.0'), 'engines.dsh must cover the 0.4.x line: ' + dshRange)

  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.equal(manifest.scripts?.verify, 'node scripts/verify.cjs')
  assert.equal(manifest.scripts?.test, 'node --test test/*.test.js')
})

test('npm files: the packed file list is exactly the contract set', async () => {
  const manifest = JSON.parse(await readText('package.json'))
  assert.deepEqual([...manifest.files].sort(), ['LICENSE', 'README.md', 'client.js', 'cordis.patch.yml', 'icon.svg', 'lib'].sort())
})

test('release hygiene: .npmrc and pnpm-lock.yaml keep the DSH peer tree out', async () => {
  const npmrcText = await readText('.npmrc')
  assert.match(npmrcText, /^auto-install-peers=false\r?$/m, '.npmrc must disable pnpm peer auto-install')

  const lockText = await readText('pnpm-lock.yaml')
  const lock = parseDocument(lockText).toJSON()
  assert.equal(lock.lockfileVersion, '9.0')
  assert.equal(lock.settings?.autoInstallPeers, false)
  assert.deepEqual(Object.keys(lock.importers ?? {}), ['.'])
  assert.deepEqual(Object.keys(lock.importers['.'].dependencies ?? {}), ['yaml'])
  assert.deepEqual(Object.keys(lock.packages ?? {}), ['yaml@2.9.1'])
  assert.deepEqual(Object.keys(lock.snapshots ?? {}), ['yaml@2.9.1'])
  assert.equal(lockText.includes('@deepseek-ai'), false, 'lockfile must not drag in the DSH dependency tree')

  // pnpm 10+ ignores auto-install-peers in .npmrc; pinning lets local pnpm
  // delegate to the CI version (9.15.9) instead of rejecting the frozen lockfile.
  const manifest = JSON.parse(await readText('package.json'))
  assert.equal(manifest.packageManager, 'pnpm@9.15.9')
})

test('cordis.patch.yml: a legal sequence inserting exactly the plugin row without inject', async () => {
  const text = await readText('cordis.patch.yml')
  const document = parseDocument(text)
  assert.deepEqual(document.errors, [])
  assert.equal(isSeq(document.contents), true)
  assert.equal(document.warnings.length, 0)

  const rows = document.toJSON()
  const inserted = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (Array.isArray(row?.insert)) inserted.push(...row.insert)
  }
  const pluginRow = inserted.find((row) => row?.id === 'plugin-slim')
  assert.ok(pluginRow, 'plugin-slim row must be inserted')
  assert.equal(pluginRow.name, 'dsh-plugin-slim')
  assert.equal(Object.hasOwn(pluginRow, 'inject'), false)
  assert.equal(inserted.length, 1)
})

test('lib/index.js: inject=[] , apply() mounts exactly eleven exact routes and zero Agent tools', async () => {
  assert.equal(plugin.name, 'dsh-plugin-slim')
  assert.deepEqual(plugin.inject, [])
  assert.equal(typeof plugin.apply, 'function')

  const registrations = []
  const fakeScope = {
    webServer: {
      register(definition) {
        registrations.push(definition)
        return () => {}
      },
    },
    effect(mount) {
      mount()
    },
  }
  const fakeCtx = {
    get: () => undefined,
    inject(dependencies, callback) {
      if (Array.isArray(dependencies) && dependencies.includes('webServer')) callback(fakeScope)
    },
  }
  plugin.apply(fakeCtx, {})
  assert.equal(registrations.length, 11)
  assert.deepEqual(
    registrations.map((definition) => definition.kind + ' ' + definition.path),
    [
      'exact /api/plugin-slim/report',
      'exact /api/plugin-slim/toggle',
      'exact /api/plugin-slim/sleep-idle',
      'exact /api/plugin-slim/undo',
      'exact /api/plugin-slim/deep-scan',
      'exact /api/plugin-slim/quick-check',
      'exact /api/plugin-slim/check-releases',
      'exact /api/plugin-slim/upgrade',
      'exact /api/plugin-slim/install-skill-slim',
      'exact /api/plugin-slim/user-protect',
      'exact /api/plugin-slim/github-stars',
    ],
  )
  for (const definition of registrations) {
    assert.equal(typeof definition.handler, 'function')
    assert.equal(Object.hasOwn(definition, 'tool'), false)
  }
  // Write routes declare host-required auth explicitly; read-only checkup routes
  // keep the host default (which is required on DSH 0.3 and older-host compat elsewhere).
  assert.deepEqual(
    registrations.filter((definition) => definition.auth === 'required').map((definition) => definition.path).sort(),
    [
      '/api/plugin-slim/install-skill-slim',
      '/api/plugin-slim/sleep-idle',
      '/api/plugin-slim/toggle',
      '/api/plugin-slim/undo',
      '/api/plugin-slim/upgrade',
      '/api/plugin-slim/user-protect',
    ],
  )
  assert.equal(registrations.filter((definition) => definition.auth === 'required').length, 6)

  const indexText = await readText('lib/index.js')
  assert.equal(indexText.includes('tools.register'), false)
  assert.equal(/\bctx\.tools\b|\bscope\.tools\b/.test(indexText), false)
  assert.match(indexText, /ctx\.inject\(\['webServer'\]/)
  assert.match(indexText, /export const inject = \[\]/)
})

test('lib/index.js: a remount without scope.effect releases the previous routes on the same webServer', () => {
  let releaseCount = 0
  let registrations = 0
  const webServer = {
    register() {
      registrations += 1
      return () => {
        releaseCount += 1
      }
    },
  }
  const disposeHooks = []
  const makeCtx = (withEffect) => {
    const scope = { webServer }
    const ctx = {
      get: () => undefined,
      inject(dependencies, callback) {
        if (Array.isArray(dependencies) && dependencies.includes('webServer')) callback(scope)
      },
    }
    if (withEffect) {
      ctx.effect = (callback) => {
        const cleanup = callback()
        disposeHooks.push(cleanup)
      }
    } else {
      scope.on = (event, handler) => {
        if (event === 'dispose') disposeHooks.push(handler)
      }
    }
    return ctx
  }

  // First mount: eleven routes, nothing to release yet; cleanup goes through
  // scope.on('dispose') because this host has no effect channel.
  plugin.apply(makeCtx(false), {})
  assert.equal(registrations, 11)
  assert.equal(releaseCount, 0)
  assert.equal(disposeHooks.length, 1)

  plugin.apply(makeCtx(false), {})
  assert.equal(releaseCount, 11)
  assert.equal(registrations, 22)

  disposeHooks[0]()
  assert.equal(releaseCount, 11)
  disposeHooks[1]()
  assert.equal(releaseCount, 22)

  plugin.apply(makeCtx(true), {})
  assert.equal(registrations, 33)
  assert.equal(disposeHooks.length, 3)
  disposeHooks[2]()
  assert.equal(releaseCount, 33)
})

test('lib/routes.js: the runtime route table is the eleven contract routes', () => {
  const routes = createRoutes({ host: {}, patchStore: null })
  assert.equal(routes.length, 11)
  assert.deepEqual(
    routes.map((route) => route.method + ' ' + route.path),
    [
      'GET /api/plugin-slim/report',
      'POST /api/plugin-slim/toggle',
      'POST /api/plugin-slim/sleep-idle',
      'POST /api/plugin-slim/undo',
      'POST /api/plugin-slim/deep-scan',
      'GET /api/plugin-slim/quick-check',
      'POST /api/plugin-slim/check-releases',
      'POST /api/plugin-slim/upgrade',
      'POST /api/plugin-slim/install-skill-slim',
      'POST /api/plugin-slim/user-protect',
      'GET /api/plugin-slim/github-stars',
    ],
  )
})

test('red lines: shipped sources reference no forbidden Agent-tool SDK or dynamic code', async () => {
  const files = await listProductionSources()
  assert.ok(files.includes('lib/index.js'))
  assert.ok(files.includes('lib/routes.js'))
  for (const file of files) {
    const text = await readText(file)
    for (const token of FORBIDDEN_TOKENS) {
      assert.equal(text.includes(token), false, file + ' must not reference ' + token)
    }
    for (const pattern of FORBIDDEN_DYNAMIC) {
      assert.equal(pattern.test(text), false, file + ' must not contain ' + String(pattern))
    }
    assert.equal(/from\s+['"]zod['"]/.test(text), false, file + ' must not import zod')
  }
})

test('client.js (existing-only): pure ES2020 IIFE that speaks the relative API contract', async () => {
  if (!fileExists('client.js')) {
    assert.ok(true, 'client.js not delivered yet by Track B - skipped by design')
    return
  }
  const text = await readText('client.js')
  assert.equal(/^\s*import\s/m.test(text), false, 'client.js must not use ESM import')
  assert.equal(/^\s*export\s/m.test(text), false, 'client.js must not use ESM export')
  assert.match(text, /__ModuleLoader__/)
  assert.match(text, /createPanelPlugin/)
  assert.match(text, /sidebar\.panellist/)
  assert.match(text, /name: 'main'|name: SLOT_MAIN/)
  assert.match(text, /'api\/plugin-slim\//, 'client.js must use a document-relative API base')
  for (const endpoint of ['report', 'toggle', 'sleep-idle', 'undo', 'deep-scan']) {
    // Task 21: report is requested with a dynamic ?intensity= query string, so
    // match the API call itself rather than a bare quoted endpoint token.
    const pattern = endpoint === 'report'
      ? /request\('report(?:\?|')/
      : new RegExp("'" + endpoint + "'")
    assert.match(text, pattern, 'client.js must call the ' + endpoint + ' endpoint')
  }
  assert.match(text, /fetch\(API_BASE \+ path/, 'client.js must fetch relative to API_BASE')
  assert.equal(/fetch\(\s*['"]\/api\//.test(text), false, 'client.js fetches must be document-relative')
})

test('README.md (existing-only): delivered as a non-empty newcomer README', async () => {
  if (!fileExists('README.md')) {
    assert.ok(true, 'README.md not delivered yet by Track B - skipped by design')
    return
  }
  const text = await readText('README.md')
  assert.ok(text.length > 200, 'README.md must be a real document')
  assert.match(text, /轻装/)
})
