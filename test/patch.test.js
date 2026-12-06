import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createPatchStore,
  editPatchContent,
  initialPatchContent,
  isExpression,
  parsePatchBlocks,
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
      (error) => error.code === 'PATCH_WRITE_FAILED',
    )
    assert.deepEqual(await store.listSnapshots(), [])
    await assert.rejects(readFile(target, 'utf8'), (error) => error.code === 'ENOENT')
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
