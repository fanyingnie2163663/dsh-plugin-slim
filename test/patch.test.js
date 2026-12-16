import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access as fsAccess, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  MAX_SNAPSHOTS,
  PATCH_INVALID_ENCODING_ERROR,
  PATCH_INVALID_ENCODING_MESSAGE,
  cleanupRevertedRows,
  createPatchStore,
  editPatchContent,
  hashContent,
  initialPatchContent,
  isExpression,
  isSnapshotExternallyModified,
  parsePatchBlocks,
  readConfiguredDisabledMap,
  setSingleRowDisabled,
  validatePatchYaml,
} from '../lib/patch.js'

const SAMPLE = [
  '# 用户手动注释：保留',
  '- insert:',
  '    - id: plugin-slim',
  '      name: dsh-plugin-slim',
  '- id: alpha',
  '  name: demo-alpha',
  '  disabled: false # 行内注释',
  '- id: beta',
  '  disabled: !!js/function >',
  '    function () { return true }',
  '  note: keep-alive',
  '',
].join('\n')

test('isExpression: only YAML tags/expressions are expressions', () => {
  assert.equal(isExpression('!!js/function >'), true)
  assert.equal(isExpression('  !!js/expression "1+1"'), true)
  assert.equal(isExpression('true'), false)
  assert.equal(isExpression(undefined), false)
})

test('parsePatchBlocks: recognises top-level id rows and skips insert blocks', () => {
  const parsed = parsePatchBlocks(SAMPLE)
  assert.equal(parsed.blocked, null)
  const ids = parsed.blocks.filter((block) => block.recognized).map((block) => block.entryId)
  assert.deepEqual(ids, ['alpha', 'beta'])
  assert.equal(parsed.blocks.some((block) => block.insert === true), true)
  const alpha = parsed.blocks.find((block) => block.entryId === 'alpha')
  assert.equal(alpha.disabledKind, 'false')
  assert.equal(alpha.disabledComment, '# 行内注释')
  const beta = parsed.blocks.find((block) => block.entryId === 'beta')
  assert.equal(beta.disabledKind, 'expression')
})

test('editPatchContent: toggles one row and preserves comments and !!js rows', () => {
  const result = editPatchContent(SAMPLE, [{ entryId: 'alpha', disabled: true }])
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.match(result.content, /# 用户手动注释：保留/)
  assert.match(result.content, /  disabled: true # 行内注释/)
  assert.match(result.content, /  disabled: !!js\/function >/)
  assert.match(result.content, /  note: keep-alive/)
  assert.match(result.content, /- id: plugin-slim/)
  validatePatchYaml(result.content)
})

test('editPatchContent: inserts a missing disabled property inside its own block', () => {
  const content = ['- id: alpha', '  name: demo-alpha', '- id: beta', '  disabled: true', ''].join('\n')
  const result = editPatchContent(content, [{ entryId: 'alpha', disabled: true }])
  assert.equal(result.ok, true)
  assert.match(result.content, /- id: alpha\n  disabled: true\n  name: demo-alpha/)
  assert.match(result.content, /- id: beta\n  disabled: true/)
  validatePatchYaml(result.content)
})

test('editPatchContent: appends a new top-level row when the entry is absent', () => {
  const content = '# header\n- id: alpha\n  disabled: false\n'
  const result = editPatchContent(content, { entryId: 'beta', disabled: true })
  assert.equal(result.ok, true)
  assert.match(result.content, /# header/)
  assert.match(result.content, /- id: alpha\n  disabled: false/)
  assert.match(result.content, /- id: beta\n  disabled: true\n$/)
  validatePatchYaml(result.content)
})

test('editPatchContent: replaces the [] placeholder with a legal sequence', () => {
  for (const content of ['[]', '[]\n', '', '# only a comment\n']) {
    const result = editPatchContent(content, [{ entryId: 'alpha', disabled: true }])
    assert.equal(result.ok, true)
    assert.match(result.content, /- id: alpha\n  disabled: true/)
    const parsed = validatePatchYaml(result.content)
    assert.equal(parsed.document.contents.items.length, 1)
  }
})

test('editPatchContent: no-op when the row is already in the desired state', () => {
  const result = editPatchContent(SAMPLE, [{ entryId: 'alpha', disabled: false }])
  assert.equal(result.ok, true)
  assert.equal(result.changed, false)
  assert.equal(result.content, SAMPLE)
})

test('editPatchContent: a !!js expression disabled value blocks the edit', () => {
  const content = '- id: alpha\n  disabled: !!js/function >\n    function () {}\n'
  const result = editPatchContent(content, [{ entryId: 'alpha', disabled: true }])
  assert.equal(result.ok, false)
  assert.equal(result.blocked, 'expression')
})

test('editPatchContent: an unrecognised id row blocks appending a duplicate', () => {
  const content = ['- id: !!js/expression "x"', '  disabled: true', '- id: alpha', '  disabled: false', ''].join('\n')
  const parsed = parsePatchBlocks(content)
  assert.equal(parsed.unrecognized.length, 1)
  const append = editPatchContent(content, { entryId: 'beta', disabled: true })
  assert.equal(append.ok, false)
  assert.equal(append.blocked, 'unrecognized')
  // Editing an existing, safely recognised row is still allowed.
  const edit = editPatchContent(content, { entryId: 'alpha', disabled: true })
  assert.equal(edit.ok, true)
})

test('validatePatchYaml: legal sequences pass and !!js tags only warn', () => {
  const plain = validatePatchYaml('- id: a\n  disabled: true\n')
  assert.deepEqual(plain.warnings, [])

  const withJs = validatePatchYaml(
    ['- id: a', '  disabled: false', '- id: b', '  disabled: !!js/function >', '    function () { throw new Error("never evaluated") }', ''].join('\n'),
  )
  assert.equal(withJs.warnings.includes('TAG_RESOLVE_FAILED'), true)
})

test('validatePatchYaml: invalid YAML and non-sequence documents are refused', () => {
  assert.throws(() => validatePatchYaml('- id: a\n   bad: [\n'), (error) => error.code === 'PATCH_YAML_INVALID')
  assert.throws(() => validatePatchYaml('a: 1\n'), (error) => error.code === 'PATCH_YAML_INVALID')
  assert.throws(() => validatePatchYaml(''), (error) => error.code === 'PATCH_YAML_INVALID')
})

test('initialPatchContent: is a valid empty YAML sequence', () => {
  const parsed = validatePatchYaml(initialPatchContent())
  assert.equal(parsed.document.contents.items.length, 0)
})

test('setSingleRowDisabled: convenience wrapper edits exactly one row', () => {
  const result = setSingleRowDisabled('- id: alpha\n  disabled: true\n', 'alpha', false)
  assert.equal(result.ok, true)
  assert.equal(result.content, '- id: alpha\n  disabled: false\n')
})

test('createPatchStore: write snapshots before writing, restore deletes a created file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'profile', 'cordis.patch.yml')
    const nextContent = '- id: alpha\n  disabled: true\n'
    const id = await store.writePatch({
      patchPath,
      nextContent,
      previousContent: '',
      existedBefore: false,
      changes: [{ entryId: 'alpha', name: 'dsh-alpha', disabled: true, changed: true }],
      summary: '休眠 dsh-alpha',
    })
    assert.match(id, /^snap-[A-Za-z0-9_-]+$/)
    const snapshot = await store.getSnapshot(id)
    assert.equal(snapshot.existedBefore, false)
    assert.equal(snapshot.summary, '休眠 dsh-alpha')
    assert.equal(snapshot.changes[0].entryId, 'alpha')
    assert.equal(await readFile(patchPath, 'utf8'), nextContent)
    assert.equal((await store.latestSnapshot()).id, id)

    const restored = await store.restoreSnapshot()
    assert.equal(restored.restored, true)
    assert.equal(restored.alreadyRestored, false)
    await assert.rejects(readFile(patchPath, 'utf8'), (error) => error.code === 'ENOENT')
    assert.equal(await store.latestSnapshot(), null)

    const again = await store.restoreSnapshot(id)
    assert.equal(again.alreadyRestored, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: restores previous bytes when the file existed before', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const previous = '- id: alpha\n  disabled: false\n'
    await writeFile(patchPath, previous, 'utf8')
    const id = await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n',
      previousContent: previous,
      existedBefore: true,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      summary: '休眠 dsh-alpha',
    })
    assert.equal(await readFile(patchPath, 'utf8'), '- id: alpha\n  disabled: true\n')
    await store.restoreSnapshot(id)
    assert.equal(await readFile(patchPath, 'utf8'), previous)
    const repeat = await store.restoreSnapshot(id)
    assert.equal(repeat.alreadyRestored, true)
    assert.equal(await readFile(patchPath, 'utf8'), previous)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: keeps only the newest 20 snapshots and leaves no .tmp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    for (let index = 0; index < 22; index += 1) {
      await store.writePatch({
        patchPath,
        nextContent: '- id: x' + index + '\n  disabled: true\n',
        previousContent: '',
        existedBefore: false,
        changes: [{ entryId: 'x' + index, disabled: true, changed: true }],
        summary: '批量 ' + index,
        now: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      })
    }
    const snapshots = await store.listSnapshots()
    assert.equal(snapshots.length, 20)
    const files = await readdir(dir)
    assert.equal(files.some((name) => name.includes('.tmp-')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: a failed patch write removes its snapshot and throws PATCH_WRITE_FAILED', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const target = join(dir, 'cordis.patch.yml')
    const store = createPatchStore({
      backupDir: join(dir, 'data'),
      io: {
        rename: async (from, to) => {
          if (String(to) === target) throw Object.assign(new Error('rename blocked'), { code: 'EPERM' })
          return rename(from, to)
        },
        copyFile: async (from, to) => {
          if (String(to) === target) throw new Error('copy blocked')
          return copyFile(from, to)
        },
      },
    })
    await assert.rejects(
      store.writePatch({ patchPath: target, nextContent: 'x', previousContent: '', existedBefore: false }),
      (error) => {
        assert.equal(error.code, 'PATCH_WRITE_FAILED')
        // The copyFile fallback may have started overwriting the target: the
        // pre-write snapshot is kept as the only manual rollback credential.
        assert.equal(error.targetPossiblyTouched, true)
        assert.equal(error.snapshotKept, true)
        assert.match(error.snapshotId, /^snap-/)
        assert.match(error.message, /目标文件可能已被部分覆盖/)
        return true
      },
    )
    const keptSnapshots = await store.listSnapshots()
    assert.equal(keptSnapshots.length, 1)
    assert.match(keptSnapshots[0].id, /^snap-/)
    await assert.rejects(readFile(target, 'utf8'), (error) => error.code === 'ENOENT')
    // The failed write's .tmp file was cleaned up even after the EPERM retries.
    const remaining = await readdir(dir)
    assert.equal(remaining.some((name) => name.includes('.tmp-')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: refuses to write without a snapshot directory', async () => {
  const store = createPatchStore({})
  await assert.rejects(
    store.writePatch({ patchPath: join(tmpdir(), 'never-written.yml'), nextContent: '[]\n', previousContent: '', existedBefore: false }),
    (error) => error.code === 'PATCH_SNAPSHOT_UNAVAILABLE',
  )
  assert.deepEqual(await store.listSnapshots(), [])
})

test('editPatchContent: duplicate top-level blocks for one entry id are refused', () => {
  const content = ['- id: alpha', '  disabled: false', '- id: alpha', '  disabled: false', '- id: beta', '  disabled: false', ''].join('\n')
  const parsed = parsePatchBlocks(content)
  assert.deepEqual(parsed.duplicates, ['alpha'])
  const target = editPatchContent(content, { entryId: 'alpha', disabled: true })
  assert.equal(target.ok, false)
  assert.equal(target.blocked, 'unrecognized')
  assert.match(target.message, /重复/)
  // A file with ambiguous rows is refused as a whole, not just for that row.
  const other = editPatchContent(content, { entryId: 'beta', disabled: true })
  assert.equal(other.ok, false)
  assert.equal(other.blocked, 'unrecognized')
  // Distinct rows stay parseable.
  assert.deepEqual(parsePatchBlocks('- id: a\n- id: b\n').duplicates, [])
})

test('createPatchStore: restoring an unknown or malformed id is rejected without touching files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    assert.deepEqual(await store.restoreSnapshot('../escape'), { error: 'invalid-id' })
    assert.deepEqual(await store.restoreSnapshot('snap-missing'), { error: 'not-found' })
    assert.deepEqual(await store.restoreSnapshot(), { snapshot: null, restored: false, alreadyRestored: false })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: afterHash/afterExisted are recorded and an external rewrite blocks the undo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const nextContent = '- id: alpha\n  disabled: true\n'
    const footprint = { alwaysLoadedTools: 2, deferredTools: 1, alwaysLoadedChars: 900, alwaysLoadedTokens: 225 }
    const id = await store.writePatch({
      patchPath,
      nextContent,
      previousContent: '',
      existedBefore: false,
      changes: [{ entryId: 'alpha', disabled: true, changed: true, previousDisabled: false, preSleepFootprint: footprint }],
      summary: '休眠 alpha',
      now: new Date('2026-12-07T03:00:00.000Z'),
    })
    const snapshot = await store.getSnapshot(id)
    assert.equal(snapshot.afterExisted, true)
    assert.equal(snapshot.afterHash, hashContent(nextContent))
    assert.equal(snapshot.changes[0].previousDisabled, false)
    assert.deepEqual(snapshot.changes[0].preSleepFootprint, footprint)
    assert.equal(isSnapshotExternallyModified(snapshot, { existed: true, content: nextContent }), false)

    // A plugin installed by the host (or a hand edit) after the operation.
    const external = '- id: alpha\n  disabled: true\n- id: newly-installed\n  disabled: false\n'
    await writeFile(patchPath, external, 'utf8')
    const conflict = await store.restoreSnapshot(id)
    assert.equal(conflict.error, 'conflict')
    assert.equal(conflict.expectedHash, hashContent(nextContent))
    assert.equal(conflict.currentHash, hashContent(external))
    assert.equal(conflict.currentExisted, true)
    // No blind overwrite: external bytes and the snapshot flag are untouched.
    assert.equal(await readFile(patchPath, 'utf8'), external)
    assert.equal((await store.getSnapshot(id)).restored, false)
    assert.equal((await store.latestSnapshot()).id, id)
    assert.equal(isSnapshotExternallyModified(snapshot, { existed: true, content: external }), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: a snapshot refuses to restore when the file was deleted externally', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const nextContent = '- id: alpha\n  disabled: true\n'
    const id = await store.writePatch({
      patchPath,
      nextContent,
      previousContent: '- id: alpha\n  disabled: false\n',
      existedBefore: true,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      summary: '休眠 alpha',
    })
    await rm(patchPath, { force: true })
    const conflict = await store.restoreSnapshot(id)
    assert.equal(conflict.error, 'conflict')
    assert.equal(conflict.currentExisted, false)
    assert.equal(conflict.currentHash, null)
    // The deleted file is not recreated by an exact undo.
    await assert.rejects(readFile(patchPath, 'utf8'), (error) => error.code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: a legacy snapshot without afterHash still restores (compatibility)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const previous = '- id: alpha\n  disabled: false\n'
    const written = '- id: alpha\n  disabled: true\n'
    await writeFile(patchPath, written, 'utf8')
    const snapshotsDir = join(dir, 'data', 'snapshots')
    await mkdir(snapshotsDir, { recursive: true })
    const id = 'snap-legacy-1'
    await writeFile(
      join(snapshotsDir, id + '.json'),
      JSON.stringify({
        id,
        createdAt: '2026-12-06T00:00:00.000Z',
        patchPath,
        existedBefore: true,
        previousContent: previous,
        changes: [{ entryId: 'alpha', disabled: true, changed: true }],
        summary: '旧版本快照',
        restored: false,
      }),
      'utf8',
    )
    // No afterHash -> external state cannot be compared. L3: the default exact
    // undo must not blindly overwrite the file; only an explicit force does.
    assert.equal(isSnapshotExternallyModified({ id }, { existed: true, content: 'anything' }), false)
    const conflict = await store.restoreSnapshot(id)
    assert.equal(conflict.error, 'conflict')
    assert.equal(conflict.legacyNoHash, true)
    assert.equal(conflict.expectedHash, null)
    assert.equal(conflict.currentHash, null)
    assert.equal(conflict.currentExisted, true)
    assert.equal(await readFile(patchPath, 'utf8'), written)
    assert.equal((await store.getSnapshot(id)).restored, false)

    const forced = await store.restoreSnapshot(id, { mode: 'force' })
    assert.equal(forced.restored, true)
    assert.equal(await readFile(patchPath, 'utf8'), previous)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: markSnapshotRestored flags a snapshot without touching the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const nextContent = '- id: alpha\n  disabled: true\n'
    const id = await store.writePatch({
      patchPath,
      nextContent,
      previousContent: '',
      existedBefore: false,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      summary: '休眠 alpha',
    })
    assert.equal(await store.markSnapshotRestored('../escape'), null)
    assert.equal(await store.markSnapshotRestored('snap-missing'), null)
    const marked = await store.markSnapshotRestored(id, { restoredMode: 'revert-changes' })
    assert.equal(marked.restored, true)
    assert.equal(marked.restoredMode, 'revert-changes')
    assert.equal((await store.getSnapshot(id)).restored, true)
    assert.equal(await store.latestSnapshot(), null)
    // The patch bytes are never touched by marking a snapshot handled.
    assert.equal(await readFile(patchPath, 'utf8'), nextContent)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: lastKnownFootprints returns the newest pre-sleep record per entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const older = { alwaysLoadedTools: 1, deferredTools: 0, alwaysLoadedChars: 10, alwaysLoadedTokens: 3 }
    const newer = { alwaysLoadedTools: 4, deferredTools: 1, alwaysLoadedChars: 400, alwaysLoadedTokens: 100 }
    const beta = { alwaysLoadedTools: 2, deferredTools: 2, alwaysLoadedChars: 200, alwaysLoadedTokens: 50 }
    await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n',
      changes: [{ entryId: 'alpha', disabled: true, changed: true, preSleepFootprint: older }],
      summary: '第一次',
      now: new Date('2026-12-07T01:00:00.000Z'),
    })
    await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n- id: beta\n  disabled: true\n',
      changes: [
        { entryId: 'alpha', disabled: true, changed: true, preSleepFootprint: newer },
        { entryId: 'beta', disabled: true, changed: true, preSleepFootprint: beta },
      ],
      summary: '第二次',
      now: new Date('2026-12-07T02:00:00.000Z'),
    })
    const map = await store.lastKnownFootprints()
    assert.deepEqual(map.get('alpha'), newer)
    assert.deepEqual(map.get('beta'), beta)
    assert.equal(map.has('gamma'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readConfiguredDisabledMap: reads top-level and insert rows, never evaluates !!js values', () => {
  const content = [
    '# 用户注释',
    '- insert:',
    '    - id: inserted-on',
    '      disabled: false',
    '    - id: inserted-js',
    '      disabled: !!js/expression "x"',
    '- id: top-off',
    '  disabled: true # 行内注释',
    '- id: top-unknown',
    '  name: dsh-unknown',
    '- name: dsh-name-only',
    '  disabled: true',
    '',
  ].join('\n')
  const map = readConfiguredDisabledMap(content)
  assert.ok(map instanceof Map)
  assert.equal(map.get('inserted-on'), false)
  // A !!js expression has no static configured state and is never evaluated.
  assert.equal(map.has('inserted-js'), false)
  assert.equal(map.get('top-off'), true)
  assert.equal(map.has('top-unknown'), false)
  // A row without id falls back to its name (matching the host entry row).
  assert.equal(map.get('dsh-name-only'), true)
  // Last row wins for one entry id, like editPatchContent's write target.
  assert.equal(readConfiguredDisabledMap('- id: a\n  disabled: true\n- id: a\n  disabled: false\n').get('a'), false)
  // Unreadable / invalid / non-sequence YAML degrades to an empty Map.
  assert.equal(readConfiguredDisabledMap('a: 1').size, 0)
  assert.equal(readConfiguredDisabledMap('- id: a\n   bad: [\n').size, 0)
  assert.equal(readConfiguredDisabledMap('').size, 0)
  assert.equal(readConfiguredDisabledMap(undefined).size, 0)
})

test('isSnapshotExternallyModified: compares existence and hash, legacy snapshots stay false', () => {
  const snapshot = { afterExisted: true, afterHash: hashContent('abc') }
  assert.equal(isSnapshotExternallyModified(snapshot, { existed: true, content: 'abc' }), false)
  assert.equal(isSnapshotExternallyModified(snapshot, { existed: true, content: 'abd' }), true)
  assert.equal(isSnapshotExternallyModified(snapshot, { existed: false, content: '' }), true)
  assert.equal(isSnapshotExternallyModified(snapshot, null), true)
  // Legacy snapshot without afterHash: no comparability, no false alarm.
  assert.equal(isSnapshotExternallyModified({}, { existed: false }), false)
  assert.equal(isSnapshotExternallyModified(null, null), false)
})

test('createPatchStore: a stale expected baseline rejects the write as PATCH_CONFLICT', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const original = '- id: alpha\n  disabled: false\n'
    const external = original + '- id: newly-installed\n  disabled: false\n'
    await writeFile(patchPath, original, 'utf8')
    // A host plugin install / manual edit during the async report window.
    await writeFile(patchPath, external, 'utf8')
    await assert.rejects(
      store.writePatch({
        patchPath,
        nextContent: '- id: alpha\n  disabled: true\n',
        previousContent: original,
        existedBefore: true,
        changes: [{ entryId: 'alpha', disabled: true, changed: true }],
        expectedExisted: true,
        expectedContentHash: hashContent(original),
      }),
      (error) => {
        assert.equal(error.code, 'PATCH_CONFLICT')
        assert.equal(error.expectedExisted, true)
        assert.equal(error.currentExisted, true)
        assert.equal(error.expectedHash, hashContent(original))
        assert.equal(error.currentHash, hashContent(external))
        assert.match(error.message, /外部修改/)
        return true
      },
    )
    // Nothing was overwritten: no snapshot was created, external bytes kept.
    // (Only the cross-process lock directory may exist under data/.)
    assert.equal(await readFile(patchPath, 'utf8'), external)
    assert.deepEqual(await store.listSnapshots(), [])
    const leftovers = await readdir(join(dir, 'data', 'snapshots')).catch(() => [])
    assert.equal(leftovers.filter((name) => name.endsWith('.json')).length, 0)

    // A baseline that still matches writes normally (backwards compatible).
    const snapshotId = await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n',
      previousContent: external,
      existedBefore: true,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      expectedExisted: true,
      expectedContentHash: hashContent(external),
    })
    assert.match(snapshotId, /^snap-/)
    assert.equal(await readFile(patchPath, 'utf8'), '- id: alpha\n  disabled: true\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: a deleted file conflicts with expectedExisted=true and is not recreated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const original = '- id: alpha\n  disabled: false\n'
    await writeFile(patchPath, original, 'utf8')
    await rm(patchPath, { force: true })
    await assert.rejects(
      store.writePatch({
        patchPath,
        nextContent: '- id: alpha\n  disabled: true\n',
        previousContent: original,
        existedBefore: true,
        changes: [{ entryId: 'alpha', disabled: true, changed: true }],
        expectedExisted: true,
        expectedContentHash: hashContent(original),
      }),
      (error) => {
        assert.equal(error.code, 'PATCH_CONFLICT')
        assert.equal(error.expectedExisted, true)
        assert.equal(error.currentExisted, false)
        assert.equal(error.currentHash, null)
        return true
      },
    )
    await assert.rejects(readFile(patchPath, 'utf8'), (error) => error.code === 'ENOENT')
    assert.deepEqual(await store.listSnapshots(), [])

    // The absent-file baseline (expectedExisted=false, hash=null) is allowed.
    await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n',
      previousContent: '',
      existedBefore: false,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      expectedExisted: false,
      expectedContentHash: null,
    })
    assert.equal(await readFile(patchPath, 'utf8'), '- id: alpha\n  disabled: true\n')
    assert.equal((await store.listSnapshots()).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: an unreadable patch file during the baseline check is a conflict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const patchPath = join(dir, 'cordis.patch.yml')
    const store = createPatchStore({
      backupDir: join(dir, 'data'),
      io: {
        readFile: async (path, encoding) => {
          if (String(path) === patchPath) throw Object.assign(new Error('access denied'), { code: 'EACCES' })
          return readFile(path, encoding)
        },
      },
    })
    await assert.rejects(
      store.writePatch({
        patchPath,
        nextContent: '- id: alpha\n  disabled: true\n',
        previousContent: '',
        existedBefore: false,
        expectedExisted: true,
        expectedContentHash: hashContent('- id: alpha\n  disabled: false\n'),
      }),
      (error) => {
        assert.equal(error.code, 'PATCH_CONFLICT')
        assert.equal(error.currentExisted, false)
        assert.equal(error.currentHash, null)
        assert.equal(typeof error.readError, 'string')
        return true
      },
    )
    // A read failure must never create a snapshot or a patch file.
    await assert.rejects(readFile(patchPath, 'utf8'), (error) => error.code === 'ENOENT')
    assert.deepEqual(await store.listSnapshots(), [])
    const leftovers = await readdir(join(dir, 'data', 'snapshots')).catch(() => [])
    assert.equal(leftovers.filter((name) => name.endsWith('.json')).length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: concurrent writes on one patchPath are serialized by the queue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const original = '- id: alpha\n  disabled: false\n'
    await writeFile(patchPath, original, 'utf8')
    const base = {
      patchPath,
      previousContent: original,
      existedBefore: true,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      expectedExisted: true,
      expectedContentHash: hashContent(original),
    }
    const settled = await Promise.allSettled([
      store.writePatch({ ...base, nextContent: '- id: alpha\n  disabled: true\n' }),
      store.writePatch({ ...base, nextContent: '- id: alpha\n  disabled: true\n- id: beta\n  disabled: true\n' }),
    ])
    // The first call wins the queue; the second re-reads after it and conflicts
    // instead of losing the first write (both saw the same baseline up front).
    assert.equal(settled[0].status, 'fulfilled')
    assert.equal(settled[1].status, 'rejected')
    assert.equal(settled[1].reason.code, 'PATCH_CONFLICT')
    assert.equal(await readFile(patchPath, 'utf8'), '- id: alpha\n  disabled: true\n')
    assert.equal((await store.listSnapshots()).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('editPatchContent: anchor/alias and non-boolean disabled rows are refused', () => {
  for (const raw of ['*anchor', '&anchor true']) {
    const content = '- id: alpha\n  disabled: ' + raw + '\n'
    const block = parsePatchBlocks(content).blocks.find((row) => row.entryId === 'alpha')
    assert.equal(block.disabledKind, 'expression')
    const result = editPatchContent(content, { entryId: 'alpha', disabled: true })
    assert.equal(result.ok, false)
    assert.equal(result.blocked, 'expression')
    assert.match(result.message, /表达式|别名/)
    assert.match(result.message, /alpha/)
  }
  for (const raw of ['"yes"', "'yes'", 'yes', '1', '0', 'on', '>']) {
    const content = '- id: alpha\n  disabled: ' + raw + '\n'
    const block = parsePatchBlocks(content).blocks.find((row) => row.entryId === 'alpha')
    assert.equal(block.disabledKind, 'other')
    const result = editPatchContent(content, { entryId: 'alpha', disabled: false })
    assert.equal(result.ok, false)
    assert.equal(result.blocked, 'unrecognized')
    assert.match(result.message, /不是可识别的布尔值/)
  }
  // A refused row must not block editing a different, safely recognised row.
  const mixed = '- id: safe\n  disabled: false\n- id: anchored\n  disabled: *anchor\n'
  const safeEdit = editPatchContent(mixed, { entryId: 'safe', disabled: true })
  assert.equal(safeEdit.ok, true)
  assert.match(safeEdit.content, /- id: safe\n  disabled: true/)
  assert.match(safeEdit.content, /- id: anchored\n  disabled: \*anchor/)

  // Only missing / null / ~ / true / false rows may be changed.
  const nullRow = editPatchContent('- id: alpha\n  disabled: null\n', { entryId: 'alpha', disabled: true })
  assert.equal(nullRow.ok, true)
  assert.equal(nullRow.content, '- id: alpha\n  disabled: true\n')
  const tildeRow = editPatchContent('- id: alpha\n  disabled: ~ # 注释\n', { entryId: 'alpha', disabled: true })
  assert.equal(tildeRow.ok, true)
  assert.match(tildeRow.content, /  disabled: true # 注释/)
  const missingRow = editPatchContent('- id: alpha\n  name: demo-alpha\n', { entryId: 'alpha', disabled: true })
  assert.equal(missingRow.ok, true)
  assert.match(missingRow.content, /- id: alpha\n  disabled: true\n  name: demo-alpha/)
})

test('createPatchStore: stale EPERM/EACCES renames are absorbed by the retry without copying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const target = join(dir, 'cordis.patch.yml')
    const nextContent = '- id: alpha\n  disabled: true\n'
    let renameAttempts = 0
    let copyAttempts = 0
    const store = createPatchStore({
      backupDir: join(dir, 'data'),
      io: {
        rename: async (from, to) => {
          if (String(to) === target) {
            renameAttempts += 1
            // The first two attempts hit the transient Windows sharing codes.
            if (renameAttempts === 1) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' })
            if (renameAttempts === 2) throw Object.assign(new Error('access denied'), { code: 'EACCES' })
          }
          return rename(from, to)
        },
        copyFile: async (from, to) => {
          copyAttempts += 1
          return copyFile(from, to)
        },
      },
    })
    await store.writePatch({ patchPath: target, nextContent, previousContent: '', existedBefore: false })
    assert.equal(renameAttempts, 3)
    assert.equal(copyAttempts, 0)
    assert.equal(await readFile(target, 'utf8'), nextContent)
    const names = await readdir(dir)
    assert.equal(names.some((name) => name.includes('.tmp-')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: exhausted rename retries fall back to copyFile and clean up .tmp', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const target = join(dir, 'cordis.patch.yml')
    const nextContent = '- id: alpha\n  disabled: true\n'
    let renameAttempts = 0
    let copyAttempts = 0
    const store = createPatchStore({
      backupDir: join(dir, 'data'),
      io: {
        rename: async (from, to) => {
          if (String(to) === target) {
            renameAttempts += 1
            throw Object.assign(new Error('sharing violation'), { code: 'EPERM' })
          }
          return rename(from, to)
        },
        copyFile: async (from, to) => {
          copyAttempts += 1
          return copyFile(from, to)
        },
      },
    })
    await store.writePatch({ patchPath: target, nextContent, previousContent: '', existedBefore: false })
    // Initial attempt + the two documented backoff retries, then the copy.
    assert.equal(renameAttempts, 3)
    assert.equal(copyAttempts, 1)
    assert.equal(await readFile(target, 'utf8'), nextContent)
    const names = await readdir(dir)
    assert.equal(names.some((name) => name.includes('.tmp-')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Mirrors lib/patch.js: <snapshotsDir>/locks/<sha256(normalizedPath)[0..16]>.lock */
function lockPathFor(store, patchPath) {
  const normalized = resolve(patchPath)
  const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 16)
  return join(store.snapshotsDir, 'locks', digest + '.lock')
}

test('hashContent: strings hash their UTF-8 bytes, raw bytes hash verbatim', () => {
  const text = '轻装 patch'
  const bytes = Buffer.from(text, 'utf8')
  assert.equal(hashContent(text), hashContent(bytes))
  assert.equal(hashContent(bytes), hashContent(new Uint8Array(bytes)))
  const invalid = Buffer.from([0xff, 0xfe, 0x00])
  assert.equal(hashContent(invalid), createHash('sha256').update(invalid).digest('hex'))
  assert.equal(hashContent(undefined), hashContent(''))
})

test('createPatchStore: readPatch rejects non-UTF-8 bytes, keeps the raw hash and refuses the write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xff, 0xfe])
    await writeFile(patchPath, gbk)
    const read = await store.readPatch(patchPath)
    assert.equal(read.existed, true)
    assert.equal(read.content, '')
    assert.equal(read.errorCode, 'PATCH_INVALID_ENCODING')
    assert.equal(read.error, PATCH_INVALID_ENCODING_ERROR)
    assert.equal(PATCH_INVALID_ENCODING_MESSAGE.includes('本次未写入任何配置'), true)
    assert.equal(read.rawHash, hashContent(gbk))
    await assert.rejects(
      store.writePatch({
        patchPath,
        nextContent: '[]\n',
        previousContent: '',
        existedBefore: true,
        expectedExisted: true,
        expectedContentHash: hashContent(gbk),
      }),
      (error) => {
        assert.equal(error.code, 'PATCH_INVALID_ENCODING')
        assert.match(error.message, /UTF-8/)
        return true
      },
    )
    // The original bytes are untouched and no snapshot was written.
    assert.deepEqual(await readFile(patchPath), gbk)
    assert.deepEqual(await store.listSnapshots(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: a custom io.readFile returning a string stays byte-compatible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  const patchPath = join(dir, 'cordis.patch.yml')
  const text = '- id: alpha\n  disabled: false\n'
  try {
    const store = createPatchStore({
      backupDir: join(dir, 'data'),
      io: { readFile: async (path) => (String(path) === patchPath ? text : readFile(path)) },
    })
    const read = await store.readPatch(patchPath)
    assert.equal(read.existed, true)
    assert.equal(read.content, text)
    assert.equal(read.rawHash, hashContent(text))
    assert.equal(read.errorCode, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: previousBytesBase64 restores the exact original bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const bom = Buffer.from([0xef, 0xbb, 0xbf, 0x2d, 0x20, 0x69, 0x64, 0x3a, 0x20, 0x61, 0x0a])
    await writeFile(patchPath, bom)
    const id = await store.writePatch({
      patchPath,
      nextContent: '- id: a\n  disabled: true\n',
      previousContent: '\uFEFF- id: a\n',
      previousBytesBase64: bom.toString('base64'),
      existedBefore: true,
      changes: [{ entryId: 'a', disabled: true, changed: true }],
    })
    const snapshot = await store.getSnapshot(id)
    assert.equal(snapshot.previousBytesBase64, bom.toString('base64'))
    // previousContent is still recorded for compatibility.
    assert.equal(snapshot.previousContent, '\uFEFF- id: a\n')
    const restored = await store.restoreSnapshot(id)
    assert.equal(restored.restored, true)
    assert.deepEqual(await readFile(patchPath), bom)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: stale cross-process lock is reclaimed, a fresh one conflicts with lockTimeout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const lockPath = lockPathFor(store, patchPath)
    await mkdir(dirname(lockPath), { recursive: true })
    await writeFile(lockPath, JSON.stringify({ pid: 999999 }), 'utf8')
    const old = new Date(Date.now() - 60_000)
    await utimes(lockPath, old, old)
    const id = await store.writePatch({ patchPath, nextContent: '[]\n', previousContent: '', existedBefore: false })
    assert.match(id, /^snap-/)
    assert.equal(await readFile(patchPath, 'utf8'), '[]\n')
    await assert.rejects(readFile(lockPath, 'utf8'), (error) => error.code === 'ENOENT')

    // A second, fresh lock belongs to a live writer: wait ~2s then conflict.
    await writeFile(lockPath, JSON.stringify({ pid: 999998 }), 'utf8')
    await assert.rejects(
      store.writePatch({ patchPath, nextContent: '[]\n', previousContent: '', existedBefore: true }),
      (error) => {
        assert.equal(error.code, 'PATCH_CONFLICT')
        assert.equal(error.lockTimeout, true)
        assert.match(error.message, /另一个 DSH 进程/)
        return true
      },
    )
    // The foreign lock is never stolen and no snapshot was added.
    assert.equal(await readFile(lockPath, 'utf8'), JSON.stringify({ pid: 999998 }))
    assert.equal((await store.listSnapshots()).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: snapshot patchPath outside allowedRoots is refused (L4)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'slim-patch-outside-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    assert.equal(await store.isAllowedPatchPath(join(dir, 'cordis.patch.yml')), true)
    assert.equal(await store.isAllowedPatchPath(join(outsideDir, 'cordis.patch.yml')), false)
    assert.equal(await store.isAllowedPatchPath(''), false)
    assert.equal(await store.isAllowedPatchPath(undefined), false)

    const snapshotsDir = join(dir, 'data', 'snapshots')
    await mkdir(snapshotsDir, { recursive: true })
    const externalPatch = join(outsideDir, 'cordis.patch.yml')
    const id = 'snap-outside-1'
    await writeFile(
      join(snapshotsDir, id + '.json'),
      JSON.stringify({
        id,
        createdAt: '2026-12-06T00:00:00.000Z',
        patchPath: externalPatch,
        existedBefore: true,
        previousContent: '- id: hacked\n',
        afterExisted: true,
        afterHash: hashContent('- id: hacked\n  disabled: false\n'),
        changes: [],
        summary: '外部路径快照',
        restored: false,
      }),
      'utf8',
    )
    const result = await store.restoreSnapshot(id)
    assert.equal(result.error, 'invalid-path')
    assert.equal(result.patchPath, externalPatch)
    await assert.rejects(readFile(externalPatch, 'utf8'), (error) => error.code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('createPatchStore: configured allowedRoots narrows the permitted paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  const root = join(dir, 'profile')
  try {
    await mkdir(root, { recursive: true })
    const store = createPatchStore({ backupDir: join(dir, 'data'), allowedRoots: [root] })
    assert.equal(await store.isAllowedPatchPath(join(root, 'cordis.patch.yml')), true)
    assert.equal(await store.isAllowedPatchPath(join(dir, 'cordis.patch.yml')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: a symlink/junction escaping the allowed root is refused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  const root = join(dir, 'profile')
  const outside = join(dir, 'outside')
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  const link = join(root, 'escape')
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    t.skip('symlink/junction is not permitted in this environment')
    return
  }
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data'), allowedRoots: [root] })
    // Lexically inside root, but the real path escapes to outside/.
    assert.equal(await store.isAllowedPatchPath(join(link, 'cordis.patch.yml')), false)
    assert.equal(await store.isAllowedPatchPath(join(root, 'cordis.patch.yml')), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cleanupRevertedRows: removes a created row that only carries id + disabled:false', () => {
  const created = '- id: alpha\n  disabled: false\n- id: beta\n  disabled: false\n'
  const result = cleanupRevertedRows(created, [{ entryId: 'alpha', disabled: false, createdRow: true }])
  assert.equal(result.changed, true)
  assert.equal(result.content, '- id: beta\n  disabled: false\n')
})

test('cleanupRevertedRows: keeps a created row the user has extended or commented', () => {
  const extended = '- id: alpha\n  disabled: false\n  note: hand-edited\n- id: beta\n  disabled: false\n'
  const commented = '- id: alpha\n  # 用户注释\n  disabled: false\n'
  for (const content of [extended, commented]) {
    const result = cleanupRevertedRows(content, [{ entryId: 'alpha', disabled: false, createdRow: true }])
    assert.equal(result.changed, false)
    assert.equal(result.content, content)
  }
})

test('cleanupRevertedRows: removes only the plain disabled line this plugin inserted', () => {
  const content = '- id: alpha\n  name: demo-alpha\n  disabled: false\n- id: beta\n  disabled: false\n'
  const result = cleanupRevertedRows(content, [{ entryId: 'alpha', disabled: false, insertedDisabled: true }])
  assert.equal(result.changed, true)
  assert.equal(result.content, '- id: alpha\n  name: demo-alpha\n- id: beta\n  disabled: false\n')
  // A user comment on the inserted line turns it into an explicit choice.
  const commented = '- id: alpha\n  name: demo-alpha\n  disabled: false # 手动恢复\n'
  const kept = cleanupRevertedRows(commented, [{ entryId: 'alpha', disabled: false, insertedDisabled: true }])
  assert.equal(kept.changed, false)
  assert.equal(kept.content, commented)
})

test('cleanupRevertedRows: an emptied document becomes a legal empty sequence', () => {
  const result = cleanupRevertedRows('- id: only\n  disabled: false\n', [{ entryId: 'only', disabled: false, createdRow: true }])
  assert.equal(result.changed, true)
  assert.equal(result.content, '[]\n')
  validatePatchYaml(result.content)
  const withComment = cleanupRevertedRows('# 用户注释\n- id: only\n  disabled: false\n', [
    { entryId: 'only', disabled: false, createdRow: true },
  ])
  validatePatchYaml(withComment.content)
  assert.match(withComment.content, /# 用户注释/)
  assert.match(withComment.content, /\[\]/)
})

test('editPatchContent: applied rows report added/insertedDisabled facts', () => {
  const source = '- id: alpha\n  name: demo-alpha\n- id: beta\n  disabled: true\n'
  const insert = editPatchContent(source, [{ entryId: 'alpha', disabled: true }])
  assert.deepEqual(insert.applied, [{ entryId: 'alpha', disabled: true, changed: true, insertedDisabled: true }])
  const replace = editPatchContent(source, [{ entryId: 'beta', disabled: false }])
  assert.deepEqual(replace.applied, [{ entryId: 'beta', disabled: false, changed: true, insertedDisabled: false }])
  const appended = editPatchContent(source, [{ entryId: 'gamma', disabled: true }])
  assert.deepEqual(appended.applied, [
    { entryId: 'gamma', disabled: true, changed: true, added: true, insertedDisabled: true },
  ])
  const noop = editPatchContent(source, [{ entryId: 'beta', disabled: true }])
  assert.deepEqual(noop.applied, [{ entryId: 'beta', disabled: true, changed: false, insertedDisabled: false }])
})

test('createPatchStore: snapshot files use least-privilege permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const id = await store.writePatch({ patchPath, nextContent: '[]\n', previousContent: '', existedBefore: false })
    const snapshotFile = join(store.snapshotsDir, id + '.json')
    // Existence + owner-readability always hold; exact POSIX bits are only
    // meaningful off Windows (Node reports a synthetic 0o666 mode there).
    assert.notEqual(((await stat(snapshotFile)).mode & 0o400), 0)
    if (process.platform !== 'win32') {
      assert.equal((await stat(snapshotFile)).mode & 0o777, 0o600)
      assert.equal((await stat(store.snapshotsDir)).mode & 0o777, 0o700)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore.isWritable: retries transient EBUSY/EPERM locks and fails honestly after EACCES retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-writable-'))
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, '[]\n', 'utf8')
  try {
    let transientAttempts = 0
    const transientStore = createPatchStore({
      backupDir: join(dir, 'data'),
      retryDelayMs: 0,
      io: {
        access: async (target, mode) => {
          if (String(target) === patchPath) {
            transientAttempts += 1
            if (transientAttempts === 1) throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' })
            if (transientAttempts === 2) throw Object.assign(new Error('access denied'), { code: 'EPERM' })
          }
          return fsAccess(target, mode)
        },
      },
    })
    assert.equal(await transientStore.isWritable(patchPath), true)
    assert.equal(transientAttempts, 3)

    let eaccesAttempts = 0
    const deniedStore = createPatchStore({
      backupDir: join(dir, 'data'),
      retryDelayMs: 0,
      io: {
        access: async () => {
          eaccesAttempts += 1
          throw Object.assign(new Error('access denied'), { code: 'EACCES' })
        },
      },
    })
    assert.equal(await deniedStore.isWritable(patchPath), false)
    // Initial attempt + the four bounded retries, then an honest false.
    assert.equal(eaccesAttempts, 5)

    // ENOENT still falls back to checking the parent directory writability.
    const missingStore = createPatchStore({ backupDir: join(dir, 'data'), retryDelayMs: 0 })
    assert.equal(await missingStore.isWritable(join(dir, 'missing-cordis.patch.yml')), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: snapshots and footprints stay isolated per patchPath (H1)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-isolated-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchA = join(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const patchB = join(dir, 'profiles', 'web', 'cordis.patch.yml')
    await mkdir(dirname(patchA), { recursive: true })
    await mkdir(dirname(patchB), { recursive: true })
    const contentA = '- id: alpha\n  disabled: true\n'
    const footprint = { alwaysLoadedTools: 2, deferredTools: 1, alwaysLoadedChars: 900, alwaysLoadedTokens: 225 }
    const snapA = await store.writePatch({
      patchPath: patchA,
      nextContent: contentA,
      previousContent: '',
      existedBefore: false,
      changes: [{ entryId: 'alpha', disabled: true, changed: true, preSleepFootprint: footprint }],
      summary: 'profile A',
    })
    // Profile B must not see A's snapshot, footprint, or pending undo.
    assert.equal(await store.latestSnapshot({ patchPath: patchB }), null)
    assert.equal((await store.lastKnownFootprints({ patchPath: patchB })).size, 0)
    assert.deepEqual(await store.listSnapshots({ patchPath: patchB }), [])
    // Omitting patchPath keeps the historical global behavior.
    assert.equal((await store.latestSnapshot()).id, snapA)
    assert.equal((await store.listSnapshots()).length, 1)
    assert.equal((await store.lastKnownFootprints()).get('alpha') !== undefined, true)

    // No-id undo from B's context does not touch A's patch file.
    assert.deepEqual(await store.restoreSnapshot(undefined, { patchPath: patchB }), {
      snapshot: null,
      restored: false,
      alreadyRestored: false,
    })
    assert.equal(await readFile(patchA, 'utf8'), contentA)
    assert.equal((await store.latestSnapshot({ patchPath: patchA })).id, snapA)

    // Explicit id from A under B's patchPath is rejected without touching A.
    const mismatch = await store.restoreSnapshot(snapA, { patchPath: patchB })
    assert.equal(mismatch.error, 'patch-path-mismatch')
    assert.equal(mismatch.patchPath, patchA)
    assert.equal(await readFile(patchA, 'utf8'), contentA)
    assert.equal((await store.getSnapshot(snapA)).restored, false)

    // A's own context still restores A.
    const restored = await store.restoreSnapshot(undefined, { patchPath: patchA })
    assert.equal(restored.restored, true)
    assert.equal(restored.alreadyRestored, false)
    await assert.rejects(readFile(patchA, 'utf8'), (error) => error.code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: concurrent no-id restores undo only one generation (M13)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-concurrent-undo-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const original = '- id: alpha\n  disabled: false\n'
    await writeFile(patchPath, original, 'utf8')
    const first = await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n',
      previousContent: original,
      existedBefore: true,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      summary: '第一代',
      now: new Date('2026-12-07T01:00:00.000Z'),
    })
    const second = await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n- id: beta\n  disabled: true\n',
      previousContent: '- id: alpha\n  disabled: true\n',
      existedBefore: true,
      changes: [{ entryId: 'beta', disabled: true, changed: true }],
      summary: '第二代',
      now: new Date('2026-12-07T02:00:00.000Z'),
    })
    const results = await Promise.all([store.restoreSnapshot(), store.restoreSnapshot()])
    const restoredRows = results.filter((row) => row.restored === true && row.alreadyRestored === false)
    const alreadyRows = results.filter((row) => row.alreadyRestored === true)
    assert.equal(restoredRows.length, 1)
    assert.equal(alreadyRows.length, 1)
    assert.equal(restoredRows[0].snapshot.id, second)
    // Only generation 2 was rolled back; generation 1 stays pending.
    assert.equal(await readFile(patchPath, 'utf8'), '- id: alpha\n  disabled: true\n')
    assert.equal((await store.getSnapshot(second)).restored, true)
    assert.equal((await store.getSnapshot(first)).restored, false)
    assert.equal((await store.latestSnapshot()).id, first)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: same-millisecond snapshots sort deterministically newest first (M14)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-same-ms-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const sameNow = new Date('2026-12-07T03:00:00.000Z')
    const first = await store.writePatch({
      patchPath,
      nextContent: '- id: alpha\n  disabled: true\n',
      previousContent: '',
      existedBefore: false,
      changes: [{ entryId: 'alpha', disabled: true, changed: true }],
      summary: '同毫秒一',
      now: sameNow,
    })
    const second = await store.writePatch({
      patchPath,
      nextContent: '- id: beta\n  disabled: true\n',
      previousContent: '- id: alpha\n  disabled: true\n',
      existedBefore: true,
      changes: [{ entryId: 'beta', disabled: true, changed: true }],
      summary: '同毫秒二',
      now: sameNow,
    })
    assert.notEqual(first, second)
    const listed = await store.listSnapshots()
    assert.deepEqual(listed.map((snapshot) => snapshot.id), [second, first])
    assert.equal((await store.latestSnapshot()).id, second)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPatchStore: pruning keeps the just-written snapshot even with future-dated old snapshots (M14)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'slim-patch-future-prune-'))
  try {
    const store = createPatchStore({ backupDir: join(dir, 'data') })
    const patchPath = join(dir, 'cordis.patch.yml')
    const snapshotsDir = join(dir, 'data', 'snapshots')
    await mkdir(snapshotsDir, { recursive: true })
    for (let index = 0; index < MAX_SNAPSHOTS; index += 1) {
      const id = 'snap-future-' + String(index)
      await writeFile(
        join(snapshotsDir, id + '.json'),
        JSON.stringify({
          id,
          createdAt: new Date(Date.UTC(2099, 0, 1, 0, 0, index)).toISOString(),
          patchPath,
          existedBefore: true,
          previousContent: '[]\n',
          changes: [],
          summary: '未来时间戳旧快照',
          restored: false,
        }),
        'utf8',
      )
    }
    const freshId = await store.writePatch({
      patchPath,
      nextContent: '- id: fresh\n  disabled: true\n',
      previousContent: '[]\n',
      existedBefore: true,
      changes: [{ entryId: 'fresh', disabled: true, changed: true }],
      summary: '刚写入的快照',
    })
    const freshFile = join(snapshotsDir, freshId + '.json')
    assert.equal((await readFile(freshFile, 'utf8')).includes(freshId), true)
    const listed = await store.listSnapshots()
    assert.equal(listed.length, MAX_SNAPSHOTS)
    assert.equal(listed[0].id, freshId)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
