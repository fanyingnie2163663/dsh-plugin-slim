/**
 * Surgical cordis.patch.yml editing, YAML validation and reversible snapshots.
 *
 * Every write to the user's patch file must:
 * 1. touch only a single `disabled: true|false` row of the matching top-level
 *    `- id: <entryId>` block, preserving comments, blank lines, inline comments,
 *    !!js expressions and every unrelated config row verbatim;
 * 2. be read back with yaml.parseDocument: any doc.errors or a non-sequence
 *    top level refuses the write. `!!js/function` / `!!js/regexp` tags on other
 *    rows only produce TAG_RESOLVE_FAILED warnings (yaml v2 never evaluates
 *    the JS) and must not block the edit;
 * 3. be snapshotted to <backupDir>/snapshots/<id>.json before the first byte is
 *    written, then written atomically (.tmp + rename, with a copy fallback for
 *    Windows EPERM/EXDEV/EEXIST) and stay restorable, idempotently.
 *
 * @module dsh-plugin-slim/patch
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, copyFile, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isSeq, parseDocument } from 'yaml'

/** Placeholder content used when the patch file is created from scratch. */
const EMPTY_SEQUENCE = '[]\n'

/** How many operation snapshots are retained (mirrored in the report summary). */
export const MAX_SNAPSHOTS = 20

/**
 * SHA-256 (UTF-8 hex) of one text. Snapshot hashes compare the exact bytes the
 * plugin wrote with the current on-disk bytes, so an external edit (a plugin the
 * host just installed, a hand edit) is detectable before an undo overwrites it.
 * @param {unknown} text @returns {string}
 */
export function hashContent(text) {
  return createHash('sha256').update(typeof text === 'string' ? text : '', 'utf8').digest('hex')
}

/** Snapshot ids are used as file names: no path separators, no traversal. */
const SNAPSHOT_ID_PATTERN = new RegExp('^[A-Za-z0-9_-]+$')

/** Entry ids that can be written as a plain YAML scalar. */
const SAFE_ENTRY_ID = new RegExp('^[A-Za-z0-9_.:@/-]+$')

/** A top-level sequence item line (column 0, dash, whitespace or EOL). */
const TOP_LEVEL_ITEM = new RegExp('^-([ \t]|$)')

/** One sequence item's first key: - key: rest */
const ITEM_KEY = new RegExp('^-([ \t]+)([A-Za-z_][A-Za-z0-9_-]*)([ \t]*):(.*)$')

/** A mapping property line inside a block. */
const PROPERTY_LINE = new RegExp('^([ \t]+)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(.*)$')

/** Default readers/writers; tests may inject a subset through { io }. */
const DEFAULT_IO = Object.freeze({
  access,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
})

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function textOf(value) {
  return typeof value === 'string' ? value : ''
}

/** @param {unknown} error @returns {string} */
function errorText(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = String(error)
  return text === '' ? 'unknown error' : text
}

/** @param {unknown} value @returns {Date} */
function resolveNow(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value)
  if (typeof value === 'string' && value !== '') {
    const time = Date.parse(value)
    if (!Number.isNaN(time)) return new Date(time)
  }
  return new Date()
}

/**
 * Whether a raw YAML scalar value is a !!js expression (or any custom tag)
 * rather than a plain boolean: such a row must never be rewritten.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isExpression(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.startsWith('!')
}

/** Strip a trailing plain-scalar comment (" #...") without touching quoted text. */
function stripPlainComment(value) {
  const index = value.search(/[ \t]#/)
  return index < 0 ? value : value.slice(0, index)
}

/**
 * Parse one id value written after "- id:". Returns the id or null when the
 * value cannot be safely recognised (tag/expression, malformed quoting, ...).
 * @param {string} raw
 * @returns {string | null}
 */
function parseEntryIdValue(raw) {
  const value = raw.trim()
  if (value === '' || value.startsWith('!')) return null
  if (value.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"/.exec(value)
    if (match === null) return null
    try {
      const parsed = JSON.parse(match[0])
      return typeof parsed === 'string' && parsed !== '' ? parsed : null
    } catch {
      return null
    }
  }
  if (value.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'/.exec(value)
    if (match === null) return null
    const parsed = match[1].replace(/''/g, "'")
    return parsed === '' ? null : parsed
  }
  const plain = stripPlainComment(value).trim()
  if (plain === '' || /[\s{}\[\],&*?|>]/.test(plain)) return null
  return SAFE_ENTRY_ID.test(plain) ? plain : null
}

/** Classify a disabled property's raw value. @param {string} raw */
function classifyDisabled(raw) {
  const trimmed = raw.trim()
  // An empty value (or one that is only a comment) is YAML null: safe to set.
  if (trimmed === '' || trimmed.startsWith('#')) return 'null'
  if (trimmed.startsWith('!')) return 'expression'
  // YAML aliases (*anchor) and anchors (&anchor) are expressions too: blindly
  // rewriting them would detach the row from the value it references.
  if (trimmed.startsWith('*') || trimmed.startsWith('&')) return 'expression'
  const value = stripPlainComment(trimmed).trim()
  if (value === 'true') return 'true'
  if (value === 'false') return 'false'
  if (value === 'null' || value === '~') return 'null'
  return 'other'
}

/** Current boolean-ish value of a disabled line, or null when absent/unknown. */
function disabledValueOf(kind) {
  if (kind === 'true') return true
  if (kind === 'false') return false
  return null
}

/** Leading whitespace of one line ('' when not indented). */
function indentOf(line) {
  const match = /^[ \t]*/.exec(line)
  return match === null ? '' : match[0]
}

/**
 * Parse a patch document into top-level blocks.
 *
 * A block is one top-level sequence item. Only blocks opened with
 * "- id: <plain id>" are manageable targets; "- insert:" blocks and their
 * nested rows are recognised and skipped. A top-level id line whose value
 * cannot be safely recognised is reported in `unrecognized` so callers can
 * refuse to append a duplicate row.
 *
 * @param {unknown} content
 * @returns {{
 *   eol: string,
 *   lines: string[],
 *   blocks: object[],
 *   unrecognized: { line: number, text: string }[],
 *   blocked: 'unrecognized' | null,
 * }}
 */
export function parsePatchBlocks(content) {
  const text = textOf(content)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r\n|\n/)
  const blocks = []
  const unrecognized = []
  const isTopLevel = (line) => TOP_LEVEL_ITEM.test(line)

  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!isTopLevel(line)) {
      index += 1
      continue
    }
    const headerLine = index
    let endLine = index
    let cursor = index + 1
    while (cursor < lines.length) {
      const next = lines[cursor]
      if (next.trim() === '') {
        cursor += 1
        continue
      }
      if (isTopLevel(next) || !/^[ \t]/.test(next)) break
      cursor += 1
      endLine = cursor - 1
    }
    endLine = Math.max(endLine, headerLine)
    index = cursor

    const keyMatch = ITEM_KEY.exec(line)
    const idLike = new RegExp('^-([ \t]+|)id([ \t]*[:\\s]|$)').test(line)
    if (keyMatch === null) {
      if (idLike) unrecognized.push({ line: headerLine, text: line })
      continue
    }
    const key = keyMatch[2]
    const rest = keyMatch[4]
    if (key === 'insert') {
      blocks.push({ key, insert: true, recognized: false, entryId: '', startLine: headerLine, endLine })
      continue
    }
    if (key !== 'id') continue
    // YAML needs a separator after the colon; "- id:foo" is a scalar, not a row.
    if (rest !== '' && !/^[ \t]/.test(rest)) {
      unrecognized.push({ line: headerLine, text: line })
      continue
    }
    const entryId = parseEntryIdValue(rest)
    if (entryId === null) {
      unrecognized.push({ line: headerLine, text: line })
      continue
    }

    let firstChildIndent = ''
    let disabledLine = null
    let disabledKind = null
    let disabledComment = ''
    for (let cursor2 = headerLine + 1; cursor2 <= endLine; cursor2 += 1) {
      const child = lines[cursor2]
      if (child.trim() === '') continue
      const property = PROPERTY_LINE.exec(child)
      if (property === null) continue
      const indent = property[1]
      if (firstChildIndent === '') firstChildIndent = indent
      if (indent !== firstChildIndent) continue
      if (property[2] === 'disabled' && disabledLine === null) {
        disabledLine = cursor2
        disabledKind = classifyDisabled(property[3])
        if (disabledKind !== 'expression') {
          const commentIndex = property[3].search(/[ \t]#/)
          if (commentIndex >= 0) disabledComment = property[3].slice(commentIndex).trim()
        }
      }
    }

    blocks.push({
      key,
      insert: false,
      recognized: true,
      entryId,
      startLine: headerLine,
      endLine,
      firstChildIndent: firstChildIndent === '' ? '  ' : firstChildIndent,
      disabledLine,
      disabledKind,
      disabledComment,
    })
  }

  // Duplicate top-level rows for one entry id would make a surgical edit
  // ambiguous (a later row silently overrides an earlier one): report them so
  // callers refuse the write instead of guessing.
  const entryCounts = new Map()
  for (const block of blocks) {
    if (!block.recognized) continue
    entryCounts.set(block.entryId, (entryCounts.get(block.entryId) ?? 0) + 1)
  }
  const duplicates = [...entryCounts.entries()].filter(([, count]) => count > 1).map(([entryId]) => entryId)

  return {
    eol,
    lines,
    blocks,
    unrecognized,
    duplicates,
    blocked: unrecognized.length > 0 ? 'unrecognized' : null,
  }
}

/** Normalize the requested changes into [{entryId, disabled}], last one wins. */
function normalizeChanges(changes) {
  const list = []
  const index = new Map()
  const add = (entryId, disabled) => {
    if (typeof entryId !== 'string' || entryId.trim() === '') return
    if (typeof disabled !== 'boolean') return
    if (index.has(entryId)) {
      list[index.get(entryId)] = { entryId, disabled }
      return
    }
    index.set(entryId, list.length)
    list.push({ entryId, disabled })
  }
  if (Array.isArray(changes)) {
    for (const change of changes) {
      if (isRecord(change)) add(change.entryId, change.disabled)
    }
  } else if (isRecord(changes)) {
    add(changes.entryId, changes.disabled)
  }
  return list
}

/**
 * Classify a patch document's body:
 * - 'content': a real sequence or arbitrary config that must be edited in place;
 * - 'placeholder': only `[]` (plus comments/blank lines) - replaced by rows;
 * - 'empty': only comments/blank lines - rows are appended.
 * @param {string[]} lines
 * @returns {'content' | 'placeholder' | 'empty'}
 */
function classifyBody(lines) {
  let sawPlaceholder = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed === '[]') {
      sawPlaceholder = true
      continue
    }
    return 'content'
  }
  return sawPlaceholder ? 'placeholder' : 'empty'
}

/** Format an entry id as a safe YAML plain scalar (quoted when needed). */
function formatEntryId(entryId) {
  return SAFE_ENTRY_ID.test(entryId) ? entryId : JSON.stringify(entryId)
}

/** Apply bottom-up line edits: {replace: index, text} or {insertAfter, texts}. */
function applyLineEdits(lines, edits) {
  const sorted = [...edits].sort((left, right) => {
    const leftAt = left.replace !== undefined ? left.replace : left.insertAfter
    const rightAt = right.replace !== undefined ? right.replace : right.insertAfter
    return rightAt - leftAt
  })
  for (const edit of sorted) {
    if (edit.replace !== undefined) lines[edit.replace] = edit.text
    else lines.splice(edit.insertAfter + 1, 0, ...edit.texts)
  }
  return lines
}

/**
 * Surgically apply one or more disabled toggles to a patch document.
 *
 * @param {unknown} content current file text ('' when the file is absent)
 * @param {Array<{entryId: string, disabled: boolean}> | {entryId: string, disabled: boolean}} changes
 * @returns {{
 *   ok: true,
 *   content: string,
 *   changed: boolean,
 *   applied: { entryId: string, disabled: boolean, changed: boolean }[],
 * } | { ok: false, blocked: 'expression' | 'unrecognized', entryId?: string, message: string }}
 */
export function editPatchContent(content, changes) {
  const source = textOf(content)
  const requested = normalizeChanges(changes)
  if (requested.length === 0) {
    return { ok: true, content: source, changed: false, applied: [] }
  }
  const parsed = parsePatchBlocks(source)
  if (parsed.duplicates.length > 0) {
    return {
      ok: false,
      blocked: 'unrecognized',
      entryId: parsed.duplicates[0],
      message:
        '补丁文件中存在重复的插件行（' + parsed.duplicates[0] + '），无法安全定位要修改的行，已拒绝写入',
    }
  }
  const findBlock = (entryId) => parsed.blocks.find((block) => block.recognized && block.entryId === entryId)

  for (const change of requested) {
    const block = findBlock(change.entryId)
    if (block === undefined) continue
    if (block.disabledKind === 'expression') {
      return {
        ok: false,
        blocked: 'expression',
        entryId: change.entryId,
        message:
          '插件 ' + change.entryId + ' 的休眠开关由表达式或别名控制（!!js、*锚点、&锚点等），已拒绝改写',
      }
    }
    // Anything that is not lexically true/false/null (quoted strings, numbers,
    // block scalars, ...) would be silently coerced: refuse instead.
    if (block.disabledKind === 'other') {
      return {
        ok: false,
        blocked: 'unrecognized',
        entryId: change.entryId,
        message:
          '插件 ' +
          change.entryId +
          ' 的 disabled 行不是可识别的布尔值（仅允许缺失、null/~、true、false），已拒绝改写',
      }
    }
  }

  const mode = classifyBody(parsed.lines)
  const missing = requested.filter((change) => findBlock(change.entryId) === undefined)
  if (mode === 'content' && missing.length > 0 && parsed.blocked === 'unrecognized') {
    return {
      ok: false,
      blocked: 'unrecognized',
      entryId: missing[0].entryId,
      message: '补丁文件中存在无法安全识别的插件行，已拒绝追加重复行',
    }
  }

  const applied = []
  const edits = []
  if (mode === 'content') {
    for (const change of requested) {
      const block = findBlock(change.entryId)
      if (block === undefined) {
        applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true, added: true })
        continue
      }
      if (disabledValueOf(block.disabledKind) === change.disabled) {
        applied.push({ entryId: change.entryId, disabled: change.disabled, changed: false })
        continue
      }
      if (block.disabledLine !== null) {
        const suffix = block.disabledComment === '' ? '' : ' ' + block.disabledComment
        edits.push({
          replace: block.disabledLine,
          text: indentOf(parsed.lines[block.disabledLine]) + 'disabled: ' + String(change.disabled) + suffix,
        })
      } else {
        edits.push({
          insertAfter: block.startLine,
          texts: [block.firstChildIndent + 'disabled: ' + String(change.disabled)],
        })
      }
      applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true })
    }
  } else {
    for (const change of requested) {
      applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true, added: true })
    }
  }

  const lines = mode === 'content' ? [...parsed.lines] : parsed.lines.filter((line) => !(mode === 'placeholder' && line.trim() === '[]'))
  applyLineEdits(lines, edits)

  const additions = applied.filter((row) => row.added === true)
  if (additions.length > 0) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
    for (const addition of additions) {
      lines.push('- id: ' + formatEntryId(addition.entryId))
      lines.push('  disabled: ' + String(addition.disabled))
    }
  }

  const next = lines.join(parsed.eol)
  const endsWithEol = /(?:\r\n|\n)$/.test(next)
  const output = endsWithEol || next === '' ? (next === '' ? '' : next) : next + parsed.eol
  return {
    ok: true,
    content: output,
    changed: applied.some((row) => row.changed === true),
    applied,
  }
}

/**
 * Convenience wrapper for one row: set disabled on a single entry id.
 * @param {unknown} content @param {string} entryId @param {boolean} disabled
 * @returns {ReturnType<typeof editPatchContent>}
 */
export function setSingleRowDisabled(content, entryId, disabled) {
  return editPatchContent(content, [{ entryId, disabled }])
}

/**
 * Read the configured `disabled` state of every patch row without evaluating
 * anything: `!!js` tags and other expressions are skipped (an expression-managed
 * row has no static configured state). Both top-level `- id:` rows and rows
 * nested under `- insert:` are collected; the last row for one entry id wins,
 * matching the surgical write target of editPatchContent. Unreadable or invalid
 * YAML degrades to an empty Map, so a caller can fall back to the runtime state.
 * @param {unknown} content
 * @returns {Map<string, boolean>} entryId -> configured `disabled`
 */
export function readConfiguredDisabledMap(content) {
  const map = new Map()
  let document
  try {
    document = parseDocument(textOf(content))
  } catch {
    return map
  }
  if (document.errors.length > 0) return map
  const collect = (row) => {
    if (!isRecord(row)) return
    const rawId = typeof row.id === 'string' && row.id !== '' ? row.id : typeof row.name === 'string' && row.name !== '' ? row.name : ''
    const entryId = rawId.trim()
    if (entryId === '') return
    // Only a real boolean is a configured state; a !!js expression is skipped
    // (never evaluated, never guessed).
    if (typeof row.disabled === 'boolean') map.set(entryId, row.disabled)
  }
  const items = isSeq(document.contents) ? document.contents.items : []
  for (const node of Array.isArray(items) ? items : []) {
    let row = null
    try {
      row = typeof node?.toJSON === 'function' ? node.toJSON() : null
    } catch {
      row = null
    }
    if (!isRecord(row)) continue
    collect(row)
    if (Array.isArray(row.insert)) for (const inserted of row.insert) collect(inserted)
  }
  return map
}

/** Content for a freshly created patch file: a valid empty YAML sequence. */
export function initialPatchContent() {
  return EMPTY_SEQUENCE
}

/**
 * Validate patch YAML with yaml.parseDocument before any byte is written.
 * `!!js/*` tags on unrelated rows land in doc.warnings (TAG_RESOLVE_FAILED) and
 * are allowed; doc.errors or a non-sequence top level refuse the write.
 * @param {unknown} content
 * @returns {{ ok: true, document: object, warnings: string[] }}
 * @throws {Error & { code: 'PATCH_YAML_INVALID' }}
 */
export function validatePatchYaml(content) {
  const text = textOf(content)
  const document = parseDocument(text)
  if (document.errors.length > 0) {
    const first = String(document.errors[0]?.message ?? 'unknown YAML error')
    const error = new Error('补丁 YAML 校验失败：' + first.split('\n')[0])
    error.code = 'PATCH_YAML_INVALID'
    error.details = document.errors.map((item) => String(item.code ?? 'YAML_ERROR'))
    throw error
  }
  if (!isSeq(document.contents)) {
    const error = new Error('补丁 YAML 顶层必须是数组序列，已拒绝写入')
    error.code = 'PATCH_YAML_INVALID'
    throw error
  }
  return {
    ok: true,
    document,
    warnings: document.warnings.map((item) => String(item.code ?? 'YAML_WARNING')),
  }
}

/**
 * Normalize one always-loaded footprint record. Any missing/non-numeric field
 * makes the whole record invalid, so a corrupt snapshot can never inject junk
 * into the report.
 * @param {unknown} value
 * @returns {{ alwaysLoadedTools: number, deferredTools: number, alwaysLoadedChars: number, alwaysLoadedTokens: number } | null}
 */
function normalizeFootprint(value) {
  if (!isRecord(value)) return null
  const out = {}
  for (const key of ['alwaysLoadedTools', 'deferredTools', 'alwaysLoadedChars', 'alwaysLoadedTokens']) {
    const raw = value[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null
    out[key] = Math.round(raw)
  }
  return out
}

/** Normalize one change row recorded inside a snapshot. */
function normalizeSnapshotChange(change) {
  if (!isRecord(change)) return { entryId: '', disabled: null, changed: false }
  const row = {
    entryId: typeof change.entryId === 'string' ? change.entryId : '',
    disabled: typeof change.disabled === 'boolean' ? change.disabled : null,
    changed: change.changed !== false,
  }
  if (typeof change.name === 'string' && change.name !== '') row.name = change.name
  // Pre-write state used by the revert-changes undo and the sleeping size
  // memory: the exact previous `disabled` value and the pre-sleep footprint.
  // Both are optional and recorded only when known.
  if (typeof change.previousDisabled === 'boolean') row.previousDisabled = change.previousDisabled
  else if (change.previousDisabled === null) row.previousDisabled = null
  const footprint = normalizeFootprint(change.preSleepFootprint)
  if (footprint !== null) row.preSleepFootprint = footprint
  return row
}

/**
 * Whether the on-disk patch file no longer matches what a snapshot recorded as
 * written (`afterHash` / `afterExisted`). Legacy snapshots written by older
 * versions carry no afterHash and degrade to false - never a false alarm.
 * @param {unknown} snapshot @param {{ existed?: boolean, content?: string } | null} current
 * @returns {boolean}
 */
export function isSnapshotExternallyModified(snapshot, current) {
  if (!isRecord(snapshot)) return false
  const afterHash = typeof snapshot.afterHash === 'string' ? snapshot.afterHash : ''
  if (afterHash === '') return false
  const currentExisted = isRecord(current) && current.existed === true
  const afterExisted = snapshot.afterExisted !== false
  if (currentExisted !== afterExisted) return true
  if (!currentExisted) return false
  const currentContent = isRecord(current) && typeof current.content === 'string' ? current.content : ''
  return hashContent(currentContent) !== afterHash
}

/**
 * Build the write-path concurrency conflict error (routes map
 * code === 'PATCH_CONFLICT' to a 409 response). The compare-and-swap baseline
 * fields are attached to the error so the route can render an exact detail.
 * @param {{ expectedHash: string|null, currentHash: string|null, expectedExisted: boolean|null, currentExisted: boolean, readError?: string }} values
 * @returns {Error & { code: 'PATCH_CONFLICT' }}
 */
function createPatchConflictError(values) {
  const error = new Error(
    '配置文件在写入前已被外部修改（例如新装了插件、dshmarket 开关或手动编辑），为防止覆盖新改动，本次未写入任何配置',
  )
  error.code = 'PATCH_CONFLICT'
  error.expectedHash = values.expectedHash
  error.currentHash = values.currentHash
  error.expectedExisted = values.expectedExisted
  error.currentExisted = values.currentExisted
  if (values.readError !== undefined) error.readError = values.readError
  return error
}

/**
 * Create the snapshot-backed patch store.
 *
 * Snapshots live in <backupDir>/snapshots/<id>.json and record
 * { existedBefore, previousContent, changes, summary, restored }, so a restore
 * can recreate the exact pre-operation bytes (or delete a patch file this
 * plugin created) and a repeated restore is idempotent. Only the newest
 * 20 snapshots are kept. Writes go through a .tmp file + rename with a copy
 * fallback for Windows EPERM/EXDEV/EEXIST.
 *
 * @param {{ backupDir?: string, io?: Record<string, Function> }} [input]
 * @returns {{
 *   snapshotsDir: string,
 *   readPatch: (patchPath: string) => Promise<{ existed: boolean, content: string, error: string | null }>,
 *   isWritable: (patchPath: string) => Promise<boolean>,
 *   writePatch: (input: object) => Promise<string>,
 *   listSnapshots: () => Promise<object[]>,
 *   latestSnapshot: () => Promise<object | null>,
 *   getSnapshot: (id: string) => Promise<object | null>,
 *   restoreSnapshot: (snapshotId?: string) => Promise<object>,
 *   pruneSnapshots: () => Promise<void>,
 * }}
 */
export function createPatchStore(input = {}) {
  const settings = isRecord(input) ? input : {}
  const backupDir = typeof settings.backupDir === 'string' ? settings.backupDir : ''
  const snapshotsDir = backupDir === '' ? '' : join(backupDir, 'snapshots')
  const io = { ...DEFAULT_IO, ...(isRecord(settings.io) ? settings.io : {}) }

  const snapshotPath = (id) => join(snapshotsDir, id + '.json')

  /** Remove one temp file, best-effort. */
  const removeQuietly = async (path) => {
    try {
      await io.rm(path, { force: true })
    } catch {
      // Cleanup is best-effort; a stray .tmp must never break the operation.
    }
  }

  /**
   * Write the .tmp file. With the real fs the handle is fsynced before close,
   * so the bytes are durable before the rename; when the caller injected a
   * custom io.writeFile test double, keep its (possibly fake) semantics.
   */
  const writeTempFile = async (tempPath, content) => {
    if (io.writeFile !== writeFile || typeof io.open !== 'function') {
      await io.writeFile(tempPath, content, 'utf8')
      return
    }
    const handle = await io.open(tempPath, 'w')
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  /**
   * Rename .tmp -> target, retrying the transient Windows EPERM/EACCES shares
   * (antivirus/indexer holding the file) twice with a short backoff.
   */
  const renameTempFile = async (tempPath, target) => {
    const retryDelays = [15, 45]
    for (let attempt = 0; ; attempt += 1) {
      try {
        await io.rename(tempPath, target)
        return
      } catch (error) {
        const code = isRecord(error) ? error.code : undefined
        if ((code === 'EPERM' || code === 'EACCES') && attempt < retryDelays.length) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelays[attempt]))
          continue
        }
        throw error
      }
    }
  }

  /** Write one file atomically: fsynced .tmp + rename, copy fallback on Windows errors. */
  const writeFileAtomic = async (target, content) => {
    const tempPath = target + '.tmp-' + randomBytes(4).toString('hex')
    try {
      await writeTempFile(tempPath, content)
    } catch (error) {
      await removeQuietly(tempPath)
      throw error
    }
    try {
      await renameTempFile(tempPath, target)
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined
      if (code === 'EPERM' || code === 'EXDEV' || code === 'EEXIST' || code === 'EACCES') {
        try {
          await io.copyFile(tempPath, target)
        } catch (copyError) {
          await removeQuietly(tempPath)
          throw copyError
        }
        await removeQuietly(tempPath)
        return
      }
      await removeQuietly(tempPath)
      throw error
    }
  }

  /**
   * Per-normalized-patchPath Promise queues. Same-path writes and restores run
   * strictly one after another (closing the read-check-write TOCTOU window);
   * different patch files keep completely independent queues.
   */
  const pathQueues = new Map()

  /** Absolute, case-folded (Windows) key so aliases of one file share a queue. */
  const lockKeyOf = (patchPath) => {
    const raw = typeof patchPath === 'string' && patchPath !== '' ? patchPath : '<missing-patch-path>'
    const normalized = resolve(raw)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }

  /** Run one task inside the mutex for its patch path; always releases. */
  const withPathLock = async (patchPath, task) => {
    const key = lockKeyOf(patchPath)
    const previous = pathQueues.get(key) ?? Promise.resolve()
    let release
    const current = new Promise((resolveGate) => {
      release = resolveGate
    })
    pathQueues.set(key, current)
    try {
      await previous
      return await task()
    } finally {
      release()
      if (pathQueues.get(key) === current) pathQueues.delete(key)
    }
  }

  const writeSnapshotFile = async (snapshot) => {
    await writeFileAtomic(snapshotPath(snapshot.id), JSON.stringify(snapshot, null, 2) + '\n')
  }

  const readSnapshotFile = async (id) => {
    if (snapshotsDir === '' || typeof id !== 'string' || !SNAPSHOT_ID_PATTERN.test(id)) return null
    try {
      const parsed = JSON.parse(await io.readFile(snapshotPath(id), 'utf8'))
      if (!isRecord(parsed) || typeof parsed.id !== 'string' || !SNAPSHOT_ID_PATTERN.test(parsed.id)) return null
      return parsed
    } catch {
      return null
    }
  }

  /** Read the patch file; a missing file is not an error (existedBefore=false). */
  const readPatch = async (patchPath) => {
    if (typeof patchPath !== 'string' || patchPath === '') return { existed: false, content: '', error: '补丁文件路径不可用' }
    try {
      const content = await io.readFile(patchPath, 'utf8')
      return { existed: true, content: typeof content === 'string' ? content : String(content), error: null }
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined
      if (code === 'ENOENT') return { existed: false, content: '', error: null }
      return { existed: false, content: '', error: errorText(error) }
    }
  }

  /** Whether the patch file (or its not-yet-existing directory) is writable. */
  const isWritable = async (patchPath) => {
    if (typeof patchPath !== 'string' || patchPath === '') return false
    try {
      await io.access(patchPath, fsConstants.W_OK)
      return true
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined
      if (code !== 'ENOENT') return false
    }
    try {
      await io.access(dirname(patchPath), fsConstants.W_OK)
      return true
    } catch {
      return false
    }
  }

  /** All readable snapshots, newest first. */
  const listSnapshots = async () => {
    if (snapshotsDir === '') return []
    let names
    try {
      names = await io.readdir(snapshotsDir)
    } catch {
      return []
    }
    const snapshots = []
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name !== 'string' || !name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (!SNAPSHOT_ID_PATTERN.test(id)) continue
      const snapshot = await readSnapshotFile(id)
      if (snapshot !== null) snapshots.push(snapshot)
    }
    snapshots.sort((left, right) => {
      const leftAt = typeof left.createdAt === 'string' ? left.createdAt : ''
      const rightAt = typeof right.createdAt === 'string' ? right.createdAt : ''
      if (leftAt < rightAt) return 1
      if (leftAt > rightAt) return -1
      return 0
    })
    return snapshots
  }

  /** Newest snapshot that has not been restored yet, or null. */
  const latestSnapshot = async () => {
    const snapshots = await listSnapshots()
    return snapshots.find((snapshot) => snapshot.restored !== true) ?? null
  }

  const getSnapshot = async (id) => readSnapshotFile(id)

  /** Keep only the newest MAX_SNAPSHOTS snapshots. */
  const pruneSnapshots = async () => {
    if (snapshotsDir === '') return
    const snapshots = await listSnapshots()
    for (const snapshot of snapshots.slice(MAX_SNAPSHOTS)) {
      try {
        await io.rm(snapshotPath(snapshot.id), { force: true })
      } catch {
        // Pruning is best-effort; an old snapshot staying is harmless.
      }
    }
  }

  /**
   * Snapshot the current bytes, then write the new patch content atomically.
   * Runs inside the per-patchPath critical section. When the caller supplies a
   * compare-and-swap baseline (expectedExisted / expectedContentHash), the
   * current file is re-read before anything is written and the write is
   * refused with PATCH_CONFLICT unless it still matches that baseline: an
   * external edit made while the report was being built is never overwritten.
   * A failed write removes its own snapshot and throws PATCH_WRITE_FAILED.
   * @returns {Promise<string>} snapshot id
   */
  const writePatchLocked = async (patchSettings, patchPath) => {
    const hasExpectedExisted = patchSettings.expectedExisted !== undefined
    const hasExpectedContentHash = patchSettings.expectedContentHash !== undefined
    if (hasExpectedExisted || hasExpectedContentHash) {
      const expectedExisted = hasExpectedExisted ? patchSettings.expectedExisted === true : null
      const expectedHash = hasExpectedContentHash ? patchSettings.expectedContentHash : null
      const current = await readPatch(patchPath)
      const currentExisted = current.existed === true
      const currentHash = currentExisted ? hashContent(current.content) : null
      if (current.error !== null) {
        // Unreadable (non-ENOENT): refuse rather than guess the current state.
        throw createPatchConflictError({
          expectedHash,
          currentHash,
          expectedExisted,
          currentExisted,
          readError: current.error,
        })
      }
      const existedMismatch = hasExpectedExisted && currentExisted !== expectedExisted
      const hashMismatch = hasExpectedContentHash && currentHash !== expectedHash
      if (existedMismatch || hashMismatch) {
        throw createPatchConflictError({ expectedHash, currentHash, expectedExisted, currentExisted })
      }
    }
    const nextContent = typeof patchSettings.nextContent === 'string' ? patchSettings.nextContent : ''
    const createdAt = resolveNow(patchSettings.now)
    const snapshot = {
      id: 'snap-' + createdAt.toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex'),
      createdAt: createdAt.toISOString(),
      patchPath,
      existedBefore: patchSettings.existedBefore === true,
      previousContent: typeof patchSettings.previousContent === 'string' ? patchSettings.previousContent : '',
      // What this operation actually wrote: the undo path compares these with
      // the current bytes and refuses a blind whole-file overwrite on mismatch.
      afterExisted: true,
      afterHash: hashContent(nextContent),
      changes: Array.isArray(patchSettings.changes) ? patchSettings.changes.map(normalizeSnapshotChange) : [],
      summary:
        typeof patchSettings.summary === 'string' && patchSettings.summary !== '' ? patchSettings.summary : '修改补丁配置',
      restored: false,
    }
    if (snapshotsDir !== '') {
      try {
        await io.mkdir(snapshotsDir, { recursive: true })
        await writeSnapshotFile(snapshot)
      } catch (error) {
        const failure = new Error('写入操作快照失败：' + errorText(error))
        failure.code = 'PATCH_WRITE_FAILED'
        throw failure
      }
    }
    try {
      await io.mkdir(dirname(patchPath), { recursive: true })
      await writeFileAtomic(patchPath, nextContent)
    } catch (error) {
      if (snapshotsDir !== '') {
        try {
          await io.rm(snapshotPath(snapshot.id), { force: true })
        } catch {
          // Cleanup is best-effort.
        }
      }
      const failure = new Error('写入补丁文件失败：' + errorText(error))
      failure.code = 'PATCH_WRITE_FAILED'
      throw failure
    }
    await pruneSnapshots()
    return snapshot.id
  }

  /**
   * Serialize per patch file, then write. Same-path writes and undos queue in
   * call order; different patch files never block each other.
   * @returns {Promise<string>} snapshot id
   */
  const writePatch = async (input2 = {}) => {
    const patchSettings = isRecord(input2) ? input2 : {}
    const patchPath = typeof patchSettings.patchPath === 'string' ? patchSettings.patchPath : ''
    if (patchPath === '') {
      const error = new Error('补丁文件路径不可用，无法写入')
      error.code = 'PATCH_PATH_MISSING'
      throw error
    }
    if (snapshotsDir === '') {
      const error = new Error('未配置快照目录，已拒绝写入（所有修改必须可撤销）')
      error.code = 'PATCH_SNAPSHOT_UNAVAILABLE'
      throw error
    }
    return withPathLock(patchPath, () => writePatchLocked(patchSettings, patchPath))
  }

  /** Resolve which snapshot a restore targets without mutating anything. */
  const previewRestoreSnapshot = async (snapshotId) => {
    if (snapshotId !== undefined && snapshotId !== null) {
      if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return { invalid: true }
      const snapshot = await readSnapshotFile(snapshotId)
      if (snapshot === null) return { notFound: true }
      return { snapshot }
    }
    return { snapshot: await latestSnapshot() }
  }

  /**
   * Restore one snapshot (explicit id or the latest unrestored one), inside the
   * critical section of its patch path.
   * Idempotent: restoring an already-restored snapshot reports
   * alreadyRestored=true without touching the file again. When the patch file
   * did not exist before the operation, the created file is deleted.
   * @returns {Promise<object>}
   */
  const restoreSnapshotLocked = async (snapshotId, settings2) => {
    const target = await previewRestoreSnapshot(snapshotId)
    if (target.invalid === true) return { error: 'invalid-id' }
    if (target.notFound === true) return { error: 'not-found' }
    const snapshot = target.snapshot
    if (snapshot === null) return { snapshot: null, restored: false, alreadyRestored: false }
    if (snapshot.restored === true) return { snapshot, restored: true, alreadyRestored: true }
    // A snapshot describes the exact bytes it wrote. When the file changed since
    // (a plugin was installed, a row was hand-edited, the file was removed),
    // overwriting it wholesale would silently destroy those changes: refuse and
    // let the caller offer the surgical 'revert-changes' mode instead.
    if (settings2.mode !== 'force') {
      const expectedHash = typeof snapshot.afterHash === 'string' && snapshot.afterHash !== '' ? snapshot.afterHash : null
      // Legacy snapshot without afterHash: keep the old compatible behaviour.
      if (expectedHash !== null) {
        const current = await readPatch(snapshot.patchPath)
        const currentExisted = current.existed === true
        const afterExisted = snapshot.afterExisted !== false
        const currentHash = currentExisted ? hashContent(current.content) : null
        if (afterExisted !== currentExisted || currentHash !== expectedHash) {
          return { error: 'conflict', snapshot, expectedHash, currentHash, currentExisted, expectedExisted: afterExisted }
        }
      }
    }
    try {
      if (snapshot.existedBefore === true) {
        await io.mkdir(dirname(snapshot.patchPath), { recursive: true })
        await writeFileAtomic(snapshot.patchPath, typeof snapshot.previousContent === 'string' ? snapshot.previousContent : '')
      } else {
        await io.rm(snapshot.patchPath, { force: true })
      }
    } catch (error) {
      const failure = new Error('恢复补丁文件失败：' + errorText(error))
      failure.code = 'PATCH_WRITE_FAILED'
      throw failure
    }
    snapshot.restored = true
    snapshot.restoredAt = new Date().toISOString()
    if (snapshotsDir !== '') {
      try {
        await writeSnapshotFile(snapshot)
      } catch {
        // The file restore already succeeded; a stale flag only repeats a no-op restore.
      }
    }
    return { snapshot, restored: true, alreadyRestored: false }
  }

  /**
   * Restore one snapshot (explicit id or the latest unrestored one). Serialized
   * with writePatch on the same patch path so a write and an undo cannot
   * interleave; different patch files restore independently.
   * @param {string} [snapshotId]
   * @returns {Promise<object>}
   */
  const restoreSnapshot = async (snapshotId, restoreOptions) => {
    const settings2 = isRecord(restoreOptions) ? restoreOptions : {}
    const target = await previewRestoreSnapshot(snapshotId)
    if (target.invalid === true) return { error: 'invalid-id' }
    if (target.notFound === true) return { error: 'not-found' }
    if (target.snapshot === null) return { snapshot: null, restored: false, alreadyRestored: false }
    return withPathLock(target.snapshot.patchPath, () => restoreSnapshotLocked(snapshotId, settings2))
  }

  /**
   * Latest pre-sleep footprint recorded for each entry id (newest snapshot
   * first). Lets the report show a sleeping plugin's last known size after a
   * DSH restart, when its live tools no longer exist.
   * @returns {Promise<Map<string, { alwaysLoadedTools: number, deferredTools: number, alwaysLoadedChars: number, alwaysLoadedTokens: number }>>}
   */
  const lastKnownFootprints = async () => {
    const map = new Map()
    const snapshots = await listSnapshots()
    for (const snapshot of snapshots) {
      for (const change of Array.isArray(snapshot.changes) ? snapshot.changes : []) {
        if (!isRecord(change)) continue
        const entryId = typeof change.entryId === 'string' ? change.entryId : ''
        if (entryId === '' || map.has(entryId)) continue
        const footprint = normalizeFootprint(change.preSleepFootprint)
        if (footprint !== null) map.set(entryId, footprint)
      }
    }
    return map
  }

  /**
   * Mark one snapshot as handled without touching the patch file. Used by the
   * revert-changes undo, whose surgical write is itself a new snapshot: the
   * original must stop being offered as the pending undo.
   * @param {string} id @param {{ restoredMode?: string }} [extra]
   * @returns {Promise<object | null>}
   */
  const markSnapshotRestored = async (id, extra) => {
    if (typeof id !== 'string' || !SNAPSHOT_ID_PATTERN.test(id)) return null
    const snapshot = await readSnapshotFile(id)
    if (snapshot === null) return null
    snapshot.restored = true
    snapshot.restoredAt = new Date().toISOString()
    if (isRecord(extra) && typeof extra.restoredMode === 'string' && extra.restoredMode !== '') {
      snapshot.restoredMode = extra.restoredMode
    }
    try {
      await writeSnapshotFile(snapshot)
    } catch {
      // Best-effort: an unmarked snapshot only re-offers the same undo.
    }
    return snapshot
  }

  return {
    snapshotsDir,
    readPatch,
    isWritable,
    writePatch,
    listSnapshots,
    latestSnapshot,
    getSnapshot,
    restoreSnapshot,
    pruneSnapshots,
    lastKnownFootprints,
    markSnapshotRestored,
  }
}

