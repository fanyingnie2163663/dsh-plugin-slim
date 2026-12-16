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
import { access, chmod, copyFile, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isSeq, parseDocument } from 'yaml'

/** Placeholder content used when the patch file is created from scratch. */
const EMPTY_SEQUENCE = '[]\n'

/** How many operation snapshots are retained (mirrored in the report summary). */
export const MAX_SNAPSHOTS = 20

/**
 * Last sequence number issued by this process. Snapshot files persist their
 * own seq; the in-memory high-water mark plus a scan of existing files keeps
 * the numbering monotonic across instances and process restarts.
 */
let lastSnapshotSequence = 0

/**
 * Bounded retry backoff for Windows transient sharing locks on the patch file
 * (DSH HMR opens cordis.patch.yml milliseconds after a write). The initial
 * access attempt plus these four retries covers a short HMR window without
 * ever hanging the request; tests inject retryDelayMs: 0.
 */
const WRITABLE_RETRY_DELAYS_MS = Object.freeze([25, 50, 100, 150])
const TRANSIENT_ACCESS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE'])

/**
 * SHA-256 (UTF-8 hex) of one text. Snapshot hashes compare the exact bytes the
 * plugin wrote with the current on-disk bytes, so an external edit (a plugin the
 * host just installed, a hand edit) is detectable before an undo overwrites it.
 * @param {unknown} text @returns {string}
 */
export function hashContent(input) {
  const hash = createHash('sha256')
  if (typeof input === 'string') hash.update(input, 'utf8')
  else if (input instanceof Uint8Array) hash.update(input)
  // Anything that is neither text nor raw bytes contributes nothing (legacy
  // callers passed undefined to mean "hash of the empty text").
  else hash.update('', 'utf8')
  return hash.digest('hex')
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

/** A top-level row whose first key looks like an id (even if malformed). */
const ID_LIKE_ITEM = new RegExp('^-([ \t]+|)id([ \t]*[:\\s]|$)')

/** Default readers/writers; tests may inject a subset through { io }. */
const DEFAULT_IO = Object.freeze({
  access,
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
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

/**
 * Compare two patch paths with the same normalization as the path whitelist:
 * path.resolve(), case-insensitive on Windows. Empty/non-string values never
 * match anything, so callers can treat them as "no filter".
 * @param {unknown} left @param {unknown} right @returns {boolean}
 */
export function samePatchPath(left, right) {
  if (typeof left !== 'string' || left === '' || typeof right !== 'string' || right === '') return false
  const leftResolved = resolve(left)
  const rightResolved = resolve(right)
  if (process.platform === 'win32') return leftResolved.toLowerCase() === rightResolved.toLowerCase()
  return leftResolved === rightResolved
}

/** Normalized comparison key for an optional patchPath filter ('' when absent). */
function patchPathFilterKey(value) {
  if (typeof value !== 'string' || value === '') return ''
  const resolvedPath = resolve(value)
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath
}

/** Persisted monotonic sequence of one snapshot, or null for legacy files. */
function snapshotSequenceOf(snapshot) {
  if (!isRecord(snapshot)) return null
  return typeof snapshot.seq === 'number' && Number.isFinite(snapshot.seq) ? snapshot.seq : null
}

/**
 * Deterministic newest-first snapshot ordering. Seq'd snapshots rank above
 * legacy snapshots without seq; equal timestamps fall back to id descending so
 * readdir order can never decide "latest".
 */
function compareSnapshotsNewestFirst(left, right) {
  const leftSeq = snapshotSequenceOf(left)
  const rightSeq = snapshotSequenceOf(right)
  if (leftSeq !== null && rightSeq !== null) {
    if (leftSeq !== rightSeq) return rightSeq - leftSeq
  } else if (leftSeq !== null) {
    return -1
  } else if (rightSeq !== null) {
    return 1
  }
  const leftAt = isRecord(left) && typeof left.createdAt === 'string' ? left.createdAt : ''
  const rightAt = isRecord(right) && typeof right.createdAt === 'string' ? right.createdAt : ''
  if (leftAt < rightAt) return 1
  if (leftAt > rightAt) return -1
  const leftId = isRecord(left) && typeof left.id === 'string' ? left.id : ''
  const rightId = isRecord(right) && typeof right.id === 'string' ? right.id : ''
  if (leftId < rightId) return 1
  if (leftId > rightId) return -1
  return 0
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

/** Strict UTF-8 decoder: illegal bytes throw instead of degrading to U+FFFD. */
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** User-facing sentence for a non-UTF-8 patch file (shared by read/write/undo). */
export const PATCH_INVALID_ENCODING_MESSAGE =
  '补丁文件不是有效的 UTF-8 编码，为防止损坏原文件或丢失非 UTF-8 字符，本次未写入任何配置。'

/** readPatch()'s own error sentence: the read/write refusal itself. */
export const PATCH_INVALID_ENCODING_ERROR = '补丁文件不是有效的 UTF-8 编码，已拒绝读取和写入以防字符损坏'

/** Decode bytes as strict UTF-8; null when the byte stream is not valid UTF-8. */
function decodeUtf8Strict(bytes) {
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return null
  }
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
    const idLike = ID_LIKE_ITEM.test(line)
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
        applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true, added: true, insertedDisabled: true })
        continue
      }
      if (disabledValueOf(block.disabledKind) === change.disabled) {
        applied.push({ entryId: change.entryId, disabled: change.disabled, changed: false, insertedDisabled: false })
        continue
      }
      if (block.disabledLine !== null) {
        const suffix = block.disabledComment === '' ? '' : ' ' + block.disabledComment
        edits.push({
          replace: block.disabledLine,
          text: indentOf(parsed.lines[block.disabledLine]) + 'disabled: ' + String(change.disabled) + suffix,
        })
        applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true, insertedDisabled: false })
      } else {
        edits.push({
          insertAfter: block.startLine,
          texts: [block.firstChildIndent + 'disabled: ' + String(change.disabled)],
        })
        applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true, insertedDisabled: true })
      }
    }
  } else {
    for (const change of requested) {
      applied.push({ entryId: change.entryId, disabled: change.disabled, changed: true, added: true, insertedDisabled: true })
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
  const output = next === '' ? '' : endsWithEol ? next : next + parsed.eol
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

/** Whether a block only contains its `- id` header plus one plain `disabled:` row. */
function isDisposableSingleRow(lines, block) {
  const header = lines[block.startLine]
  // A user comment anywhere in the row (including the header's inline comment)
  // means the row is no longer an untouched row created by this plugin.
  if (typeof header !== 'string' || header.includes('#')) return false
  for (let index = block.startLine + 1; index <= block.endLine; index += 1) {
    const line = lines[index]
    if (typeof line !== 'string') return false
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('#')) return false
    const property = PROPERTY_LINE.exec(line)
    if (property === null) return false
    if (property[2] !== 'disabled') return false
    if (classifyDisabled(property[3]) !== 'false') return false
  }
  return true
}

/** Whether one line is exactly the plain boolean row this plugin inserted. */
function isPlainDisabledLine(line) {
  return typeof line === 'string' && /^[ \t]+disabled:[ \t]*false[ \t]*$/.test(line)
}

/**
 * Remove the YAML rows/lines that revert-changes itself created, so a restored
 * `disabled: false` does not linger as a no-op default row. Only rows whose
 * snapshot recorded `createdRow` / `insertedDisabled` are candidates; a row the
 * user has since extended (other keys or comments) is left intact and simply
 * keeps `disabled: false`.
 * @param {unknown} content
 * @param {Array<{ entryId: string, disabled?: boolean | null, createdRow?: boolean, insertedDisabled?: boolean }>} changes
 * @returns {{ content: string, changed: boolean }}
 */
export function cleanupRevertedRows(content, changes) {
  const source = textOf(content)
  const rows = Array.isArray(changes) ? changes.filter(isRecord) : []
  if (rows.length === 0 || source === '') return { content: source, changed: false }
  const parsed = parsePatchBlocks(source)
  const lines = [...parsed.lines]
  const targets = []
  for (const change of rows) {
    if (change.disabled !== false) continue
    if (typeof change.entryId !== 'string' || change.entryId === '') continue
    const block = parsed.blocks.find((candidate) => candidate.recognized && candidate.entryId === change.entryId)
    if (block === undefined) continue
    targets.push({ change, block })
  }
  if (targets.length === 0) return { content: source, changed: false }
  // Bottom-up keeps the recorded line indexes valid.
  targets.sort((left, right) => right.block.startLine - left.block.startLine)
  let changed = false
  for (const { change, block } of targets) {
    if (change.createdRow === true) {
      if (!isDisposableSingleRow(lines, block)) continue
      lines.splice(block.startLine, block.endLine - block.startLine + 1)
      changed = true
      continue
    }
    if (change.insertedDisabled === true && block.disabledLine !== null && isPlainDisabledLine(lines[block.disabledLine])) {
      lines.splice(block.disabledLine, 1)
      changed = true
    }
  }
  if (!changed) return { content: source, changed: false }
  const eol = parsed.eol
  let next = lines.join(eol)
  const remaining = parsePatchBlocks(next)
  if (remaining.blocks.length === 0) {
    // An empty body must stay a legal YAML sequence; keep user comments above it.
    const comments = lines.filter((line) => line.trim().startsWith('#'))
    next = comments.length > 0 ? comments.join(eol) + eol + '[]' + eol : '[]' + eol
  } else if (!/(?:\r\n|\n)$/.test(next)) {
    next += eol
  }
  return { content: next, changed: true }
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
  // Facts recorded only when this operation created the row / inserted its
  // disabled line: revert-changes uses them to remove its own no-op residue.
  if (typeof change.createdRow === 'boolean') row.createdRow = change.createdRow
  if (typeof change.insertedDisabled === 'boolean') row.insertedDisabled = change.insertedDisabled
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
 *   listSnapshots: (options?: { patchPath?: string }) => Promise<object[]>,
 *   latestSnapshot: (options?: { patchPath?: string }) => Promise<object | null>,
 *   getSnapshot: (id: string) => Promise<object | null>,
 *   restoreSnapshot: (snapshotId?: string, options?: { patchPath?: string, mode?: string }) => Promise<object>,
 *   pruneSnapshots: (keepId?: string) => Promise<void>,
 *   lastKnownFootprints: (options?: { patchPath?: string }) => Promise<Map<string, object>>,
 * }}
 */
export function createPatchStore(input = {}) {
  const settings = isRecord(input) ? input : {}
  const backupDir = typeof settings.backupDir === 'string' ? settings.backupDir : ''
  const snapshotsDir = backupDir === '' ? '' : join(backupDir, 'snapshots')
  const configuredRetryDelayMs =
    typeof settings.retryDelayMs === 'number' && Number.isFinite(settings.retryDelayMs) && settings.retryDelayMs >= 0
      ? settings.retryDelayMs
      : null
  const writableRetryDelays =
    configuredRetryDelayMs === null
      ? WRITABLE_RETRY_DELAYS_MS
      : WRITABLE_RETRY_DELAYS_MS.map(() => configuredRetryDelayMs)
  const allowedRoots = (() => {
    const configured = Array.isArray(settings.allowedRoots)
      ? settings.allowedRoots.filter((root) => typeof root === 'string' && root !== '').map((root) => resolve(root))
      : []
    if (configured.length > 0) return configured
    return backupDir === '' ? [] : [resolve(dirname(backupDir))]
  })()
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
  const writeTempFile = async (tempPath, content, mode) => {
    if (io.writeFile !== writeFile || typeof io.open !== 'function') {
      if (typeof content === 'string') await io.writeFile(tempPath, content, 'utf8')
      else await io.writeFile(tempPath, content)
      return
    }
    const handle = await io.open(tempPath, 'w', mode)
    try {
      // A Buffer/Uint8Array is written verbatim: a snapshot restore must never
      // re-encode the bytes it saved.
      if (typeof content === 'string') await handle.writeFile(content, 'utf8')
      else await handle.writeFile(content)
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

  /**
   * Write one file atomically: fsynced .tmp + rename, copy fallback on Windows
   * errors. `content` may be a string, Buffer or Uint8Array; `writeOptions.mode`
   * is applied only to internal files (snapshot/lock), never to the user patch.
   */
  const writeFileAtomic = async (target, content, writeOptions) => {
    const options = isRecord(writeOptions) ? writeOptions : {}
    const mode = typeof options.mode === 'number' ? options.mode : undefined
    const tempPath = target + '.tmp-' + randomBytes(4).toString('hex')
    try {
      await writeTempFile(tempPath, content, mode)
      await chmodQuietly(tempPath, mode)
    } catch (error) {
      await removeQuietly(tempPath)
      throw error
    }
    try {
      await renameTempFile(tempPath, target)
      await chmodQuietly(target, mode)
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined
      if (code === 'EPERM' || code === 'EXDEV' || code === 'EEXIST' || code === 'EACCES') {
        try {
          await io.copyFile(tempPath, target)
        } catch (copyError) {
          // copyFile may have started overwriting the target: the caller must
          // keep the snapshot as the only manual rollback credential.
          if (isRecord(copyError)) copyError.targetPossiblyTouched = true
          else Object.assign(copyError, { targetPossiblyTouched: true })
          await removeQuietly(tempPath)
          throw copyError
        }
        await chmodQuietly(target, mode)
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

  /** Best-effort chmod: unavailable on injected io doubles and harmless when it fails. */
  const chmodQuietly = async (path, mode) => {
    if (typeof mode !== 'number' || typeof io.chmod !== 'function') return
    try {
      await io.chmod(path, mode)
    } catch {
      // Permission minimisation is best-effort; the write itself must succeed.
    }
  }

  /** Lexical containment check (Windows case folding is handled by path.relative). */
  const isWithinRoot = (root, target) => {
    const relativePath = relative(root, target)
    if (relativePath === '') return true
    return relativePath !== '..' && !relativePath.startsWith('..' + sep) && !isAbsolute(relativePath)
  }

  const realpathOrNull = async (value) => {
    if (typeof io.realpath !== 'function') return null
    try {
      return await io.realpath(value)
    } catch {
      return null
    }
  }

  /** Real path of the target or of its nearest existing ancestor. */
  const realpathNearestExisting = async (value) => {
    let current = resolve(value)
    for (let depth = 0; depth < 64; depth += 1) {
      const real = await realpathOrNull(current)
      if (real !== null) return real
      const parent = dirname(current)
      if (parent === current) return null
      current = parent
    }
    return null
  }

  /**
   * Whether a patch path stays inside the allowed DSH roots. Lexical containment
   * is checked first, then the real path (symlink escape) when io.realpath exists.
   * @param {unknown} targetPath
   * @returns {Promise<boolean>}
   */
  const isAllowedPatchPath = async (targetPath) => {
    if (typeof targetPath !== 'string' || targetPath === '' || allowedRoots.length === 0) return false
    const target = resolve(targetPath)
    if (!allowedRoots.some((root) => isWithinRoot(root, target))) return false
    const realTarget = await realpathNearestExisting(target)
    if (realTarget === null) return true
    for (const root of allowedRoots) {
      const realRoot = (await realpathOrNull(root)) ?? root
      if (isWithinRoot(realRoot, realTarget)) return true
    }
    return false
  }

  // --- Cross-process lock -------------------------------------------------
  // The in-process queue below only serialises one DSH process. A second DSH
  // process (or a host hot reload) editing the same patch file would still race,
  // so a lock file lives under <snapshotsDir>/locks and is created with O_EXCL.
  const locksDir = snapshotsDir === '' ? '' : join(snapshotsDir, 'locks')
  const LOCK_STALE_MS = 30_000
  const LOCK_TIMEOUT_MS = 2_000
  const sleepDelay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

  const ensureLocksDir = async () => {
    if (locksDir === '' || typeof io.mkdir !== 'function') return false
    try {
      await io.mkdir(locksDir, { recursive: true, mode: 0o700 })
      await chmodQuietly(locksDir, 0o700)
      return true
    } catch {
      return false
    }
  }

  const lockPathOf = (patchPath) => {
    const digest = createHash('sha256').update(lockKeyOf(patchPath)).digest('hex').slice(0, 16)
    return join(locksDir, digest + '.lock')
  }

  /** Remove a lock file older than LOCK_STALE_MS (dead process); never throws. */
  const removeStaleLock = async (lockPath) => {
    if (typeof io.stat !== 'function') return
    try {
      const info = await io.stat(lockPath)
      const mtimeMs = isRecord(info) && typeof info.mtimeMs === 'number' ? info.mtimeMs : null
      if (mtimeMs !== null && Date.now() - mtimeMs > LOCK_STALE_MS) await io.rm(lockPath, { force: true })
    } catch {
      // The lock vanished or stat is unsupported: the next open() retries.
    }
  }

  /**
   * Acquire the cross-process lock file. Returns a release callback, or null when
   * the caller injected an io without open() (legacy tests) so only the
   * in-process queue is used.
   */
  const acquireFileLock = async (patchPath) => {
    if (locksDir === '' || typeof io.open !== 'function') return null
    const lockPath = lockPathOf(patchPath)
    if (!(await ensureLocksDir())) return null
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let delay = 15
    for (;;) {
      let handle = null
      try {
        handle = await io.open(lockPath, 'wx', 0o600)
      } catch (error) {
        const code = isRecord(error) ? error.code : undefined
        if (code !== 'EEXIST') return null
        await removeStaleLock(lockPath)
        if (Date.now() >= deadline) {
          const failure = new Error('另一个 DSH 进程正在写入同一份补丁文件，等待超时，本次未修改任何配置')
          failure.code = 'PATCH_CONFLICT'
          failure.lockTimeout = true
          throw failure
        }
        await sleepDelay(delay)
        delay = Math.min(120, Math.round(delay * 1.5))
        continue
      }
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }))
        await handle.close()
      } catch (error) {
        try {
          await handle.close()
        } catch {
          // Closing twice is harmless.
        }
        try {
          await io.rm(lockPath, { force: true })
        } catch {
          // Stale-lock reclamation will clean it up.
        }
        throw error
      }
      await chmodQuietly(lockPath, 0o600)
      let released = false
      return async () => {
        if (released) return
        released = true
        try {
          await io.rm(lockPath, { force: true })
        } catch {
          // A leftover lock becomes stale after LOCK_STALE_MS and is reclaimed.
        }
      }
    }
  }

  /** Run one task under both the in-process queue and the cross-process lock. */
  const withFileLock = async (patchPath, task) => {
    const release = await acquireFileLock(patchPath)
    try {
      return await task()
    } finally {
      if (typeof release === 'function') await release()
    }
  }

  const writeSnapshotFile = async (snapshot) => {
    await writeFileAtomic(snapshotPath(snapshot.id), JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 })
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

  /**
   * Read the patch file as raw bytes and decode it strictly as UTF-8.
   * A missing file is not an error. Any illegal UTF-8 byte sequence is reported
   * as PATCH_INVALID_ENCODING instead of degrading to U+FFFD, so a GBK/Shift-JIS
   * file can never be silently rewritten into mojibake.
   */
  const readPatch = async (patchPath) => {
    const invalid = (rawHash, rawBytes) => ({
      existed: true,
      content: '',
      rawHash,
      rawBytes,
      error: PATCH_INVALID_ENCODING_ERROR,
      errorCode: 'PATCH_INVALID_ENCODING',
    })
    if (typeof patchPath !== 'string' || patchPath === '') {
      return { existed: false, content: '', rawHash: null, rawBytes: null, error: '补丁文件路径不可用', errorCode: null }
    }
    let raw
    try {
      // No 'utf8' here: the raw bytes are needed for byte-faithful hashes.
      raw = await io.readFile(patchPath)
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined
      if (code === 'ENOENT') return { existed: false, content: '', rawHash: null, rawBytes: null, error: null, errorCode: null }
      return { existed: false, content: '', rawHash: null, rawBytes: null, error: errorText(error), errorCode: null }
    }
    const isStringDouble = typeof raw === 'string'
    const rawBytes = isStringDouble
      ? Buffer.from(raw, 'utf8')
      : raw instanceof Uint8Array
        ? Buffer.from(raw)
        : Buffer.from(String(raw ?? ''), 'utf8')
    const rawHash = hashContent(rawBytes)
    if (isStringDouble) return { existed: true, content: raw, rawHash, rawBytes, error: null, errorCode: null }
    const content = decodeUtf8Strict(rawBytes)
    if (content === null) return invalid(rawHash, rawBytes)
    return { existed: true, content, rawHash, rawBytes, error: null, errorCode: null }
  }

  /**
   * One W_OK access probe with bounded retries for Windows transient sharing
   * lock codes (EBUSY / EPERM / EACCES / EMFILE). ENOENT is never retried: the
   * caller then checks the parent directory as before.
   * @param {string} target
   * @returns {Promise<{ ok: boolean, code: string | undefined }>}
   */
  const accessWithTransientRetry = async (target) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await io.access(target, fsConstants.W_OK)
        return { ok: true, code: undefined }
      } catch (error) {
        const code = isRecord(error) ? error.code : undefined
        if (
          typeof code === 'string' &&
          TRANSIENT_ACCESS_CODES.has(code) &&
          attempt < writableRetryDelays.length
        ) {
          const delay = writableRetryDelays[attempt]
          if (typeof delay === 'number' && delay > 0) await sleepDelay(delay)
          continue
        }
        return { ok: false, code }
      }
    }
  }

  /**
   * Whether the patch file (or its not-yet-existing directory) is writable.
   * Windows HMR may hold cordis.patch.yml for a few milliseconds right after a
   * write, so transient sharing-lock error codes are retried with a bounded
   * short backoff before honestly reporting false.
   */
  const isWritable = async (patchPath) => {
    if (typeof patchPath !== 'string' || patchPath === '') return false
    const direct = await accessWithTransientRetry(patchPath)
    if (direct.ok) return true
    if (direct.code !== 'ENOENT') return false
    const parent = await accessWithTransientRetry(dirname(patchPath))
    return parent.ok
  }

  /**
   * All readable snapshots, newest first. With a non-empty options.patchPath
   * only snapshots belonging to that normalized patch file are returned;
   * omitting/blanking the option keeps the historical global listing.
   * @param {{ patchPath?: string }} [options]
   */
  const listSnapshots = async (options) => {
    if (snapshotsDir === '') return []
    const filterKey = patchPathFilterKey(isRecord(options) ? options.patchPath : undefined)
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
      if (snapshot === null) continue
      if (filterKey !== '' && patchPathFilterKey(snapshot.patchPath) !== filterKey) continue
      snapshots.push(snapshot)
    }
    snapshots.sort(compareSnapshotsNewestFirst)
    return snapshots
  }

  /** Newest unrestored snapshot (optionally for one patchPath), or null. */
  const latestSnapshot = async (options) => {
    const snapshots = await listSnapshots(options)
    return snapshots.find((snapshot) => snapshot.restored !== true) ?? null
  }

  const getSnapshot = async (id) => readSnapshotFile(id)

  /** Allocate the next persisted monotonic snapshot sequence. */
  const nextSnapshotSequence = async () => {
    const snapshots = await listSnapshots()
    let highest = lastSnapshotSequence
    for (const snapshot of snapshots) {
      const seq = snapshotSequenceOf(snapshot)
      if (seq !== null && seq > highest) highest = seq
    }
    lastSnapshotSequence = highest + 1
    return lastSnapshotSequence
  }

  /**
   * Keep only the newest MAX_SNAPSHOTS snapshots. A keepId (the snapshot just
   * written) is never pruned even if clock skew / future-dated legacy files
   * would otherwise push it past the limit.
   * @param {string} [keepId]
   */
  const pruneSnapshots = async (keepId) => {
    if (snapshotsDir === '') return
    const snapshots = await listSnapshots()
    if (snapshots.length <= MAX_SNAPSHOTS) return
    const keepIds = new Set()
    if (typeof keepId === 'string' && keepId !== '' && snapshots.some((snapshot) => snapshot.id === keepId)) {
      keepIds.add(keepId)
    }
    for (const snapshot of snapshots) {
      if (keepIds.size >= MAX_SNAPSHOTS) break
      keepIds.add(snapshot.id)
    }
    for (const snapshot of snapshots) {
      if (keepIds.has(snapshot.id)) continue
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
    const hasExpectedRawHash = typeof patchSettings.expectedRawHash === 'string'
    const hasExpectedContentHash = patchSettings.expectedContentHash !== undefined
    if (hasExpectedExisted || hasExpectedRawHash || hasExpectedContentHash) {
      const expectedExisted = hasExpectedExisted ? patchSettings.expectedExisted === true : null
      const expectedHash = hasExpectedRawHash
        ? patchSettings.expectedRawHash
        : hasExpectedContentHash
          ? patchSettings.expectedContentHash
          : null
      const current = await readPatch(patchPath)
      const currentExisted = current.existed === true
      // Always compare the raw on-disk bytes. The legacy expectedContentHash of
      // the decoded text is byte-identical for valid UTF-8, so both baselines
      // keep working while a non-UTF-8 file can never be silently overwritten.
      const currentHash = currentExisted ? current.rawHash : null
      if (isRecord(current) && current.errorCode === 'PATCH_INVALID_ENCODING') {
        const failure = new Error(PATCH_INVALID_ENCODING_MESSAGE)
        failure.code = 'PATCH_INVALID_ENCODING'
        failure.patchPath = patchPath
        throw failure
      }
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
      const hashMismatch = (hasExpectedRawHash || hasExpectedContentHash) && currentHash !== expectedHash
      if (existedMismatch || hashMismatch) {
        throw createPatchConflictError({ expectedHash, currentHash, expectedExisted, currentExisted })
      }
    }
    const nextContent = typeof patchSettings.nextContent === 'string' ? patchSettings.nextContent : ''
    const createdAt = resolveNow(patchSettings.now)
    const sequence = await nextSnapshotSequence()
    const previousContent = typeof patchSettings.previousContent === 'string' ? patchSettings.previousContent : ''
    // Byte-faithful rollback target: prefer the caller's raw bytes, otherwise the
    // UTF-8 bytes of the text the handler actually read before this write.
    let previousBytesBase64 =
      typeof patchSettings.previousBytesBase64 === 'string' && patchSettings.previousBytesBase64 !== ''
        ? patchSettings.previousBytesBase64
        : previousContent !== ''
          ? Buffer.from(previousContent, 'utf8').toString('base64')
          : ''
    const snapshot = {
      id: 'snap-' + createdAt.toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex'),
      seq: sequence,
      createdAt: createdAt.toISOString(),
      patchPath,
      existedBefore: patchSettings.existedBefore === true,
      previousContent,
      ...(previousBytesBase64 === '' ? {} : { previousBytesBase64 }),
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
        await io.mkdir(snapshotsDir, { recursive: true, mode: 0o700 })
        await chmodQuietly(snapshotsDir, 0o700)
        await writeSnapshotFile(snapshot)
      } catch (error) {
        const failure = new Error('写入操作快照失败：' + errorText(error))
        failure.code = 'PATCH_WRITE_FAILED'
        throw failure
      }
    }
    try {
      await io.mkdir(dirname(patchPath), { recursive: true })
      // No mode here: the user's cordis.patch.yml permission bits stay untouched.
      await writeFileAtomic(patchPath, nextContent)
    } catch (error) {
      const targetPossiblyTouched = isRecord(error) && error.targetPossiblyTouched === true
      if (snapshotsDir !== '' && !targetPossiblyTouched) {
        try {
          await io.rm(snapshotPath(snapshot.id), { force: true })
        } catch {
          // Cleanup is best-effort.
        }
      }
      // A half-applied copyFile fallback may have started overwriting the
      // target: keep the just-created snapshot as the only manual rollback
      // credential and expose its id in the error.
      const kept = snapshotsDir !== '' && targetPossiblyTouched
      const failure = new Error(
        '写入补丁文件失败：' +
          errorText(error) +
          (kept ? '（目标文件可能已被部分覆盖，已保留操作快照 ' + snapshot.id + ' 供手动回滚）' : ''),
      )
      failure.code = 'PATCH_WRITE_FAILED'
      if (kept) {
        failure.snapshotId = snapshot.id
        failure.snapshotKept = true
        failure.targetPossiblyTouched = true
      }
      throw failure
    }
    await pruneSnapshots(snapshot.id)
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
    return withPathLock(patchPath, () => withFileLock(patchPath, () => writePatchLocked(patchSettings, patchPath)))
  }

  /** Resolve which snapshot a restore targets without mutating anything. */
  const previewRestoreSnapshot = async (snapshotId, options) => {
    if (snapshotId !== undefined && snapshotId !== null) {
      if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return { invalid: true }
      const snapshot = await readSnapshotFile(snapshotId)
      if (snapshot === null) return { notFound: true }
      return { snapshot }
    }
    return { snapshot: await latestSnapshot(options) }
  }

  /**
   * Restore one snapshot (explicit id or the latest unrestored one), inside the
   * critical section of its patch path.
   * Idempotent: restoring an already-restored snapshot reports
   * alreadyRestored=true without touching the file again. When the patch file
   * did not exist before the operation, the created file is deleted.
   * @returns {Promise<object>}
   */
  const restoreSnapshotLocked = async (snapshotId, settings2, wantedPatchKey) => {
    const target = await previewRestoreSnapshot(snapshotId)
    if (target.invalid === true) return { error: 'invalid-id' }
    if (target.notFound === true) return { error: 'not-found' }
    const snapshot = target.snapshot
    if (snapshot === null) return { snapshot: null, restored: false, alreadyRestored: false }
    if (wantedPatchKey !== '' && patchPathFilterKey(snapshot.patchPath) !== wantedPatchKey) {
      return { error: 'patch-path-mismatch', patchPath: snapshot.patchPath }
    }
    if (snapshot.restored === true) return { snapshot, restored: true, alreadyRestored: true }
    // L4: never read or write outside the allowed DSH roots, even when a crafted
    // or copied snapshot file records an external patchPath.
    if (!(await isAllowedPatchPath(snapshot.patchPath))) {
      return { error: 'invalid-path', patchPath: snapshot.patchPath }
    }
    // A snapshot describes the exact bytes it wrote. When the file changed since
    // (a plugin was installed, a row was hand-edited, the file was removed),
    // overwriting it wholesale would silently destroy those changes: refuse and
    // let the caller offer the surgical 'revert-changes' mode instead.
    if (settings2.mode !== 'force') {
      const expectedHash = typeof snapshot.afterHash === 'string' && snapshot.afterHash !== '' ? snapshot.afterHash : null
      // L3: a legacy snapshot without afterHash cannot prove the file is still
      // what it wrote, so refuse the blind whole-file overwrite (mode:'force'
      // still restores it for an explicit recovery).
      if (expectedHash === null) {
        return {
          error: 'conflict',
          legacyNoHash: true,
          snapshot,
          expectedHash: null,
          currentHash: null,
          currentExisted: true,
          expectedExisted: true,
        }
      }
      const current = await readPatch(snapshot.patchPath)
      if (isRecord(current) && current.errorCode === 'PATCH_INVALID_ENCODING') {
        return { error: 'invalid-encoding', snapshot, patchPath: snapshot.patchPath }
      }
      const currentExisted = current.existed === true
      const afterExisted = snapshot.afterExisted !== false
      const currentHash = currentExisted ? current.rawHash : null
      if (afterExisted !== currentExisted || currentHash !== expectedHash) {
        return {
          error: 'conflict',
          snapshot,
          expectedHash,
          currentHash,
          currentExisted,
          expectedExisted: afterExisted,
          ...(current.error !== null ? { readError: current.error } : {}),
        }
      }
    }
    try {
      if (snapshot.existedBefore === true) {
        await io.mkdir(dirname(snapshot.patchPath), { recursive: true })
        // Prefer the saved raw bytes: restoring a pre-UTF-8 migration file must
        // be byte-exact, not a re-encoded approximation.
        const previousBytes =
          typeof snapshot.previousBytesBase64 === 'string' && snapshot.previousBytesBase64 !== ''
            ? Buffer.from(snapshot.previousBytesBase64, 'base64')
            : typeof snapshot.previousContent === 'string'
              ? snapshot.previousContent
              : ''
        await writeFileAtomic(snapshot.patchPath, previousBytes)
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
    const wantedPatchKey = patchPathFilterKey(settings2.patchPath)
    const target = await previewRestoreSnapshot(snapshotId, settings2)
    if (target.invalid === true) return { error: 'invalid-id' }
    if (target.notFound === true) return { error: 'not-found' }
    if (target.snapshot === null) return { snapshot: null, restored: false, alreadyRestored: false }
    if (wantedPatchKey !== '' && patchPathFilterKey(target.snapshot.patchPath) !== wantedPatchKey) {
      return { error: 'patch-path-mismatch', patchPath: target.snapshot.patchPath }
    }
    // M13: pin the snapshot id resolved outside the lock; the locked body still
    // re-reads that exact snapshot and enforces idempotency + patchPath checks.
    const fixedSnapshotId = target.snapshot.id
    return withPathLock(target.snapshot.patchPath, () =>
      withFileLock(target.snapshot.patchPath, () =>
        restoreSnapshotLocked(fixedSnapshotId, settings2, wantedPatchKey),
      ),
    )
  }

  /**
   * Latest pre-sleep footprint recorded for each entry id (newest snapshot
   * first). Lets the report show a sleeping plugin's last known size after a
   * DSH restart, when its live tools no longer exist.
   * @returns {Promise<Map<string, { alwaysLoadedTools: number, deferredTools: number, alwaysLoadedChars: number, alwaysLoadedTokens: number }>>}
   */
  const lastKnownFootprints = async (options) => {
    const map = new Map()
    const snapshots = await listSnapshots(options)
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
    isAllowedPatchPath,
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
