/**
 * Static tool-owner attribution for installed plugins (read-only, zero execution).
 *
 * The host tools service exposes only model-facing fields (name/description/
 * parameters), never the registering plugin, so this module reads the installed
 * package sources under <profilePath>/node_modules and looks for a literal
 * occurrence of each registered tool name inside .js/.mjs/.cjs files.
 *
 * Safety contract:
 * - read-only: it never writes, never executes scanned code and never imports a
 *   scanned package;
 * - the package root may be a symlink (pnpm layout) and is followed on purpose;
 *   nested node_modules, test/tests/tests__/fixtures directories, *.test.* /
 *   *.spec.* files and symlinked entries inside a package are skipped;
 * - every plugin scan is bounded to 200 source files, 1 MB of source text and
 *   5000 walked directory entries; truncation is reported through stats/warnings;
 * - an unreadable directory/file or an out-of-bounds plugin name degrades to a
 *   bounded, deduplicated warning instead of throwing.
 *
 * Output: one row per (tool, matching plugin) pair, so a tool registered by two
 * plugins is reported under both without losing data. Input tool rows are kept
 * whole (parameters, deferLoading and a preset owner are preserved). A preset
 * owner that matches a plugin row is used directly, without a disk scan.
 *
 * @module dsh-plugin-slim/attribution
 */
import { readFile as fsReadFile, readdir as fsReaddir, stat as fsStat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'

/** Per-plugin scan caps (handoff spec 4.1.1). */
const MAX_SCAN_FILES = 200
const MAX_SCAN_BYTES = 1024 * 1024
const MAX_WALK_ENTRIES = 5000

/** Only these source extensions are inspected. */
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const NESTED_MODULES = 'node_modules'

/** Directories whose content is test data, not runtime registration. */
const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'fixtures'])
const TEST_FILE_PATTERN = /\.(?:test|spec)\./i

/** Warning bounds: never grow without limit. */
const MAX_WARNINGS = 20
const MAX_WARNING_CHARS = 500

/** Default readers; tests may inject a subset through { io }. */
const DEFAULT_IO = Object.freeze({ readFile: fsReadFile, readdir: fsReaddir, stat: fsStat })

/**
 * @typedef {object} ToolRecord
 * @property {string} name
 * @property {string} description
 * @property {unknown} [parameters]
 * @property {boolean} [deferLoading]
 * @property {string} [owner]
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Bound one warning to a single readable line. @param {string} message */
function boundWarning(message) {
  const text = String(message ?? '')
  return text.length <= MAX_WARNING_CHARS ? text : text.slice(0, MAX_WARNING_CHARS - 1) + '…'
}

/**
 * De-duplicate and bound warnings while keeping first-seen order.
 * @param {string[]} messages
 * @returns {string[]}
 */
function finalizeWarnings(messages) {
  const seen = new Set()
  const out = []
  for (const message of messages) {
    if (typeof message !== 'string' || message === '') continue
    const bounded = boundWarning(message)
    if (seen.has(bounded)) continue
    seen.add(bounded)
    out.push(bounded)
    if (out.length >= MAX_WARNINGS) break
  }
  return out
}

/**
 * Split an installed package name into safe node_modules path segments.
 * Refuses traversal, absolute paths, backslashes and over-long names.
 * A scoped package needs at least two segments and the first starts with @.
 * Subpath exports resolve to the package root (dsh-demo/tools -> dsh-demo).
 * @param {unknown} name
 * @returns {string[] | null}
 */
export function packageSegments(name) {
  if (typeof name !== 'string' || name.trim() === '') return null
  const text = name.trim()
  if (text.includes('\\') || text.startsWith('/') || text.includes('..')) return null
  if (text.includes(':')) return null
  const parts = text.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  const scoped = parts[0].startsWith('@')
  if (scoped) {
    if (parts.length < 2 || !/^@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[0])) return null
  }
  for (let index = scoped ? 1 : 0; index < parts.length; index += 1) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[index])) return null
  }
  return scoped ? parts.slice(0, 2) : [parts[0]]
}

/** Fixed-point passes when tracing same-file registration wrapper aliases. */
const ALIAS_MAX_PASSES = 6

/** How far before a quoted literal its name: key / anchor call may sit. */
const ANCHOR_WINDOW = 240

/** How far around a name literal its tool-definition signal may sit. */
const SIGNAL_WINDOW = 400

/** How far into a candidate wrapper body an anchor call is looked for. */
const ALIAS_BODY_WINDOW = 600

/** Registration primitives; aliases of these are traced per source file. */
const ANCHOR_CALLEES = new Set(['defineTool', 'registerTool', 'register'])

/** A quoted tool-name literal as the value of a name: key. */
const NAME_KEY_SUFFIX = new RegExp('(?:^|[^A-Za-z0-9_$])name[ \\t]*:[ \\t]*$')

/** Tool-definition keys that prove a name: literal is a tool definition. */
const TOOL_DEFINITION_SIGNAL = new RegExp('\\b(?:description|execute|parameters|output|isConcurrencySafe)[ \\t]*[:(]')

/** Arrow/function definitions whose body may wrap a registration call. */
const ARROW_DEFINITION_PATTERN = new RegExp(
  '(?:const|let|var)[ \\t]+([A-Za-z_$][\\w$]*)[ \\t]*=[ \\t]*(?:async[ \\t]+)?(?:\\([^()]*\\)|[A-Za-z_$][\\w$]*)[ \\t]*=>',
  'g',
)
const FUNCTION_DEFINITION_PATTERN = new RegExp('function[ \\t]+([A-Za-z_$][\\w$]*)[ \\t]*\\([^()]*\\)[ \\t]*\\{', 'g')

/** Direct alias assignment: const reg = tools.register / defineTool. */
const ALIAS_ASSIGNMENT_PATTERN = new RegExp(
  '(?:const|let|var)[ \\t]+([A-Za-z_$][\\w$]*)[ \\t]*=[ \\t]*(?:[A-Za-z_$][\\w$]*\\.)?(?:defineTool|registerTool|register)\\b',
  'g',
)

/** One call expression's dotted callee. */
const CALL_PATTERN = new RegExp('([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)[ \\t]*\\(', 'g')

/** Characters that can appear in a dotted callee (peeled backwards). */
const CALLEE_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$.')

/** Characters treated as whitespace while peeling a call expression. */
const WHITESPACE_CHARS = new Set([' ', '\t', '\n', '\r'])

/** Trim trailing ASCII whitespace. @param {string} text */
function trimEndWhitespace(text) {
  let index = text.length - 1
  while (index >= 0 && WHITESPACE_CHARS.has(text[index])) index -= 1
  return text.slice(0, index + 1)
}

/**
 * Whether a dotted callee is a registration anchor: a primitive bare call
 * (defineTool / registerTool / register / a traced wrapper alias), or the
 * tools.register method.
 * @param {string[]} tokens @param {Set<string>} aliases
 */
function isAnchorCallee(tokens, aliases) {
  if (tokens.length === 0) return false
  const last = tokens[tokens.length - 1]
  if (tokens.length === 1) return aliases.has(last)
  return last === 'register' && tokens[tokens.length - 2] === 'tools'
}

/**
 * Registration confidence of one dotted callee: 'exact' for a native anchor
 * (defineTool / registerTool / register / tools.register) or a direct-assignment
 * alias, 'heuristic' for a wrapper alias inferred from a body window, null when
 * the callee is not a registration anchor at all.
 * @param {string[]} tokens @param {Set<string>} exactAliases @param {Set<string>} wrapperAliases
 * @returns {'exact' | 'heuristic' | null}
 */
function anchorConfidence(tokens, exactAliases, wrapperAliases) {
  if (tokens.length === 0) return null
  const last = tokens[tokens.length - 1]
  if (tokens.length === 1) {
    if (exactAliases.has(last)) return 'exact'
    return wrapperAliases.has(last) ? 'heuristic' : null
  }
  if (last === 'register' && tokens[tokens.length - 2] === 'tools') return 'exact'
  return null
}

/**
 * Peel one call expression from the end of text (a dotted callee followed by an
 * opening parenthesis) and say how confidently it registers a tool: 'exact' for
 * a native/direct-assignment anchor, 'heuristic' for a wrapper alias, else null.
 * @param {string} text @param {Set<string>} exactAliases @param {Set<string>} wrapperAliases
 * @returns {'exact' | 'heuristic' | null}
 */
function peelAnchorCall(text, exactAliases, wrapperAliases) {
  let rest = trimEndWhitespace(text)
  if (!rest.endsWith('(')) return null
  rest = trimEndWhitespace(rest.slice(0, -1))
  let index = rest.length - 1
  while (index >= 0 && CALLEE_CHARS.has(rest[index])) index -= 1
  const callee = rest.slice(index + 1)
  if (callee === '') return null
  return anchorConfidence(callee.split('.'), exactAliases, wrapperAliases)
}

/**
 * Registration confidence when text before a name: key shows a tool definition
 * object passed directly to a registration call: 'exact' for reg({...}) /
 * tools.register(defineTool({...})), 'heuristic' when the object is handed to
 * an inferred wrapper alias, null otherwise.
 * @returns {'exact' | 'heuristic' | null}
 */
function objectArgumentRegistration(tail, exactAliases, wrapperAliases) {
  const trimmed = trimEndWhitespace(tail)
  const nameKey = NAME_KEY_SUFFIX.exec(trimmed)
  if (nameKey === null) return null
  let depth = 0
  let quote = ''
  for (let index = nameKey.index - 1; index >= 0; index -= 1) {
    const ch = trimmed[index]
    if (quote !== '') {
      if (ch === quote) {
        let backslashes = 0
        for (let pos = index - 1; pos >= 0 && trimmed[pos] === '\\'; pos -= 1) backslashes += 1
        if (backslashes % 2 === 0) quote = ''
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '}') {
      depth += 1
      continue
    }
    if (ch === '{') {
      if (depth === 0) return peelAnchorCall(trimmed.slice(0, index), exactAliases, wrapperAliases)
      depth -= 1
    }
  }
  return null
}

/** Whether a text window contains a call to a known anchor. */
function bodyHasAnchorCall(body, aliases) {
  CALL_PATTERN.lastIndex = 0
  let match
  while ((match = CALL_PATTERN.exec(body)) !== null) {
    if (isAnchorCallee(match[1].split('.'), aliases)) return true
  }
  return false
}

/**
 * Split the call names one file treats as registration calls by evidence
 * strength: exactAliases are the primitives, tools.register and direct
 * assignments (const reg = tools.register); wrapperAliases are local functions/
 * arrows whose bounded body window calls an anchor and only support 'heuristic'.
 * @param {string} text
 * @returns {{ exactAliases: Set<string>, wrapperAliases: Set<string> }}
 */
function registrationAnchorNames(text) {
  const exactAliases = new Set(ANCHOR_CALLEES)
  ALIAS_ASSIGNMENT_PATTERN.lastIndex = 0
  let match
  while ((match = ALIAS_ASSIGNMENT_PATTERN.exec(text)) !== null) exactAliases.add(match[1])
  const wrapperAliases = new Set()
  const definitions = []
  ARROW_DEFINITION_PATTERN.lastIndex = 0
  while ((match = ARROW_DEFINITION_PATTERN.exec(text)) !== null) {
    definitions.push({ name: match[1], bodyStart: match.index + match[0].length })
  }
  FUNCTION_DEFINITION_PATTERN.lastIndex = 0
  while ((match = FUNCTION_DEFINITION_PATTERN.exec(text)) !== null) {
    definitions.push({ name: match[1], bodyStart: match.index + match[0].length })
  }
  // Inference only widens the known call set; every newly traced name is kept in
  // wrapperAliases, so matching through it can never claim 'exact'.
  const aliases = new Set(exactAliases)
  for (let pass = 0; pass < ALIAS_MAX_PASSES; pass += 1) {
    let added = false
    for (const definition of definitions) {
      if (aliases.has(definition.name)) continue
      const body = text.slice(definition.bodyStart, definition.bodyStart + ALIAS_BODY_WINDOW)
      if (!bodyHasAnchorCall(body, aliases)) continue
      wrapperAliases.add(definition.name)
      aliases.add(definition.name)
      added = true
    }
    if (!added) break
  }
  return { exactAliases, wrapperAliases }
}

/** Whether a registration anchor sits near one literal (name-not-first fallback). */
function hasAnchorNear(text, index, aliases) {
  const start = Math.max(0, index - ANCHOR_WINDOW)
  const window = text.slice(start, Math.min(text.length, index + SIGNAL_WINDOW))
  return bodyHasAnchorCall(window, aliases)
}

/** Whether tool-definition keys sit near one name literal. */
function hasDefinitionSignal(text, index) {
  const start = Math.max(0, index - SIGNAL_WINDOW)
  return TOOL_DEFINITION_SIGNAL.test(text.slice(start, index + SIGNAL_WINDOW))
}

/**
 * Remove // and /*-*\/ comments while keeping filesystem length and string
 * literals intact, so prose in a comment can never look like a registration.
 * @param {string} text
 * @returns {string}
 */
function stripComments(text) {
  let out = ''
  let mode = 'code'
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = index + 1 < text.length ? text[index + 1] : ''
    if (mode === 'code') {
      if (char === '/' && next === '/') {
        mode = 'line'
        out += '  '
        index += 1
        continue
      }
      if (char === '/' && next === '*') {
        mode = 'block'
        out += '  '
        index += 1
        continue
      }
      if (char === "'") mode = 'single'
      else if (char === '"') mode = 'double'
      else if (char === '`') mode = 'template'
      out += char
      continue
    }
    if (mode === 'line') {
      if (char === '\n') {
        mode = 'code'
        out += '\n'
      } else {
        out += ' '
      }
      continue
    }
    if (mode === 'block') {
      if (char === '*' && next === '/') {
        mode = 'code'
        out += '  '
        index += 1
        continue
      }
      out += char === '\n' ? '\n' : ' '
      continue
    }
    // Inside a string/template: keep content, honour escapes, close on the quote.
    out += char
    if (char === '\\') {
      if (next !== '') {
        out += next
        index += 1
      }
      continue
    }
    if ((mode === 'single' && char === "'") || (mode === 'double' && char === '"') || (mode === 'template' && char === '`')) {
      mode = 'code'
    }
  }
  return out
}

/** Per-file registration matching context (comments stripped, both alias sets known). */
function registrationContext(source) {
  const text = stripComments(source)
  const { exactAliases, wrapperAliases } = registrationAnchorNames(text)
  return { text, exactAliases, wrapperAliases, aliases: new Set([...exactAliases, ...wrapperAliases]) }
}

/**
 * Match one source file against the given tool name and return the attribution
 * confidence ('exact' | 'heuristic' | null).
 * - 'exact': literal is passed directly to a registration anchor or is the
 *   `name:` property of an object passed directly to an anchor call;
 * - 'heuristic': `name:` literal with nearby tool-definition keys and anchor
 *   call in the surrounding window, without a direct call-argument match;
 * - null: no registration evidence (plain fetch()/const read = 1 never matches).
 * @param {{ text: string, exactAliases: Set<string>, wrapperAliases: Set<string>, aliases: Set<string> }} context
 * @param {string} name
 * @returns {'exact' | 'heuristic' | null}
 */
function matchRegisteredToolName(context, name) {
  if (name === '') return null
  const { text, exactAliases, wrapperAliases, aliases } = context
  let best = null
  for (const quote of ["'", '"', '`']) {
    const needle = quote + name + quote
    let from = 0
    for (;;) {
      const index = text.indexOf(needle, from)
      if (index < 0) break
      from = index + 1
      const before = text.slice(Math.max(0, index - ANCHOR_WINDOW), index)
      if (NAME_KEY_SUFFIX.test(before)) {
        const direct = objectArgumentRegistration(before, exactAliases, wrapperAliases)
        if (direct === 'exact') return 'exact'
        if (direct === 'heuristic') best = 'heuristic'
        else if (hasDefinitionSignal(text, index) && hasAnchorNear(text, index, aliases)) best = 'heuristic'
        continue
      }
      const direct = peelAnchorCall(before, exactAliases, wrapperAliases)
      if (direct === 'exact') return 'exact'
      if (direct === 'heuristic') best = 'heuristic'
    }
  }
  return best
}

/**
 * Normalize host tool rows while preserving every model-facing field the
 * footprint estimator and the report need.
 * @param {unknown} tools @param {string[]} warnings
 * @returns {ToolRecord[]}
 */
function normalizeTools(tools, warnings) {
  const rows = []
  if (tools === undefined || tools === null) return rows
  if (!Array.isArray(tools)) {
    warnings.push('tools 不是数组：按空工具清单处理')
    return rows
  }
  let invalid = 0
  for (const row of tools) {
    if (!isRecord(row) || textOf(row.name) === '') {
      invalid += 1
      continue
    }
    rows.push({ ...row })
  }
  if (invalid > 0) warnings.push('忽略 ' + invalid + ' 条无效工具行（缺少 name）')
  return rows
}

/**
 * Normalize plugin rows to one scannable descriptor per entry.
 * @param {unknown} plugins @param {string[]} warnings
 * @returns {{ key: string, name: string, segments: string[] | null }[]}
 */
function normalizePlugins(plugins, warnings) {
  const out = []
  if (plugins === undefined || plugins === null) return out
  if (!Array.isArray(plugins)) {
    warnings.push('plugins 不是数组：按空插件清单处理')
    return out
  }
  const seen = new Set()
  for (const row of plugins) {
    if (!isRecord(row)) continue
    const name = textOf(row.name)
    const entryId = textOf(row.entryId) || textOf(row.id) || name
    if (name === '' && entryId === '') continue
    const key = entryId === '' ? name : entryId
    if (seen.has(key)) continue
    seen.add(key)
    // Virtual loader rows (cordis:include, ...) and rows whose module name could
    // not be resolved have no install directory under node_modules; skip them
    // silently instead of emitting a first-screen warning.
    const lowerName = name.toLowerCase()
    if (row.unresolvedName === true || lowerName.startsWith('cordis:') || key.toLowerCase().startsWith('cordis:')) {
      continue
    }
    const segments = packageSegments(name === '' ? key : name)
    if (segments === null) {
      warnings.push('跳过无法安全定位安装目录的插件名：' + boundWarning(key).slice(0, 80))
      continue
    }
    out.push({ key, name: name === '' ? key : name, segments })
  }
  return out
}

/** Read one file as UTF-8 text regardless of reader return type. */
async function readText(io, file) {
  const raw = await io.readFile(file, 'utf8')
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  return String(raw)
}

/** Read one file's byte size through the injected stat. */
async function fileSize(io, file) {
  const info = await io.stat(file)
  if (!isRecord(info) || typeof info.size !== 'number' || !Number.isFinite(info.size) || info.size < 0) {
    throw new Error('无法读取文件大小')
  }
  return info.size
}

/**
 * Breadth-first walk of one package root collecting candidate source files.
 * Test/fixture directories and files are skipped, nested node_modules is never
 * entered and symlinked entries are never followed. Stops after maxFiles+1
 * candidates so a truncated scan is distinguishable from an exact-cap scan.
 * @param {string} root @param {{ readdir: Function }} io @param {number} maxFiles
 * @returns {Promise<{ files: string[], fileLimitHit: boolean, walkLimited: boolean, unreadableDirs: string[] }>}
 */
async function collectSourceFiles(root, io, maxFiles) {
  /** @type {string[]} */
  const files = []
  /** @type {string[]} */
  const queue = ['']
  /** @type {string[]} */
  const unreadableDirs = []
  let entriesSeen = 0
  let fileLimitHit = false
  let walkLimited = false
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const relativeDir = queue[cursor]
    const absoluteDir = relativeDir === '' ? root : join(root, ...relativeDir.split('/'))
    let entries
    try {
      entries = await io.readdir(absoluteDir, { withFileTypes: true })
    } catch {
      if (relativeDir !== '') unreadableDirs.push(relativeDir)
      continue
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      entriesSeen += 1
      if (entriesSeen > MAX_WALK_ENTRIES) {
        walkLimited = true
        break
      }
      if (typeof entry?.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue
      const childRelative = relativeDir === '' ? entry.name : relativeDir + '/' + entry.name
      if (typeof entry?.isDirectory === 'function' && entry.isDirectory()) {
        const dirName = String(entry.name).toLowerCase()
        if (dirName === NESTED_MODULES || TEST_DIRECTORIES.has(dirName)) continue
        queue.push(childRelative)
        continue
      }
      if (typeof entry?.isFile !== 'function' || !entry.isFile()) continue
      if (TEST_FILE_PATTERN.test(entry.name)) continue
      if (!SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      files.push(childRelative)
      if (files.length > maxFiles) {
        files.pop()
        fileLimitHit = true
        break
      }
    }
    if (walkLimited || fileLimitHit) break
  }
  return { files, fileLimitHit, walkLimited, unreadableDirs }
}

/** Normalize one package directory into a stable package-scan cache key. */
function packageDirCacheKey(packageDir) {
  const absolute = resolve(packageDir)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Scan one installed package once: bounded file walk, per-file registration
 * contexts, byte/truncation facts and the warnings this package caused.
 * attributeTools caches the result per normalized packageDir, so several loader
 * entries pointing at one package never re-walk or re-read the same sources.
 * @param {string} packageDir
 * @param {{ readFile: Function, readdir: Function, stat: Function }} io
 * @param {string} pluginName
 * @param {string[]} warnings
 * @returns {Promise<{ rootExists: boolean, contexts: object[], filesRead: number, bytesRead: number, truncated: boolean }>}
 */
async function scanPackageSources(packageDir, io, pluginName, warnings) {
  try {
    await io.stat(packageDir)
  } catch {
    // Not installed under this profile: a patch-only row has no scan target.
    return { rootExists: false, contexts: [], filesRead: 0, bytesRead: 0, truncated: false }
  }
  let walk
  try {
    walk = await collectSourceFiles(packageDir, io, MAX_SCAN_FILES)
  } catch (error) {
    warnings.push('扫描插件 ' + pluginName + ' 失败：' + String(error?.message ?? error))
    return { rootExists: true, contexts: [], filesRead: 0, bytesRead: 0, truncated: false }
  }
  const walkTruncated = walk.fileLimitHit || walk.walkLimited
  if (walk.fileLimitHit) warnings.push('插件 ' + pluginName + ' 源文件超过 ' + MAX_SCAN_FILES + ' 个，仅扫描前 ' + MAX_SCAN_FILES + ' 个')
  if (walk.walkLimited) warnings.push('插件 ' + pluginName + ' 目录项超过 ' + MAX_WALK_ENTRIES + ' 个，扫描已截断')
  if (walk.unreadableDirs.length > 0) warnings.push('插件 ' + pluginName + ' 有 ' + walk.unreadableDirs.length + ' 个子目录不可读，已跳过')
  const contexts = []
  let filesRead = 0
  let bytesRead = 0
  let byteLimited = false
  for (const relativeFile of walk.files) {
    const absoluteFile = join(packageDir, ...relativeFile.split('/'))
    let size = 0
    try {
      size = await fileSize(io, absoluteFile)
    } catch {
      continue
    }
    if (bytesRead + size > MAX_SCAN_BYTES) {
      byteLimited = true
      break
    }
    let text
    try {
      text = await readText(io, absoluteFile)
    } catch (error) {
      warnings.push('读取 ' + pluginName + '/' + relativeFile + ' 失败：' + String(error?.message ?? error))
      continue
    }
    bytesRead += size
    filesRead += 1
    contexts.push(registrationContext(text))
  }
  if (byteLimited) warnings.push('插件 ' + pluginName + ' 源码超过 1 MB，扫描已截断')
  // A plugin is truncated once even when both the walk/file cap and the byte cap
  // trip in the same scan (A3): never double-count one truncated plugin.
  return { rootExists: true, contexts, filesRead, bytesRead, truncated: walkTruncated || byteLimited }
}

/**
 * Attribute registered tools to installed plugins through a bounded static scan.
 *
 * @param {{
 *   tools?: unknown,
 *   plugins?: unknown,
 *   profilePath?: string,
 *   io?: { readFile?: Function, readdir?: Function, stat?: Function },
 * }} [input]
 * @returns {Promise<{
 *   tools: ToolRecord[],
 *   byTool: Map<string, string[]>,
 *   byPlugin: Map<string, ToolRecord[]>,
 *   unattributed: ToolRecord[],
 *   warnings: string[],
 *   stats: { pluginsScanned: number, filesRead: number, bytesRead: number, truncatedPlugins: number },
 * }>}
 */
export async function attributeTools(input = {}) {
  const options = isRecord(input) ? input : {}
  const io = { ...DEFAULT_IO, ...(isRecord(options.io) ? options.io : {}) }
  /** @type {string[]} */
  const warnings = []
  const tools = normalizeTools(options.tools, warnings)
  const plugins = normalizePlugins(options.plugins, warnings)
  const profilePath = typeof options.profilePath === 'string' ? options.profilePath : ''

  /** @type {Map<string, string[]>} */
  const byTool = new Map()
  /** @type {Map<string, ToolRecord[]>} */
  const byPlugin = new Map()
  const stats = { pluginsScanned: 0, filesRead: 0, bytesRead: 0, truncatedPlugins: 0 }
  /** Call-local package scan cache; never shared across attributeTools calls. */
  const packageScanCache = new Map()

  const pluginByName = new Map()
  for (const plugin of plugins) {
    byPlugin.set(plugin.key, [])
    pluginByName.set(plugin.key, plugin)
    pluginByName.set(plugin.name, plugin)
  }

  /** Record one attribution, keeping tool rows whole (parameters/deferLoading/owner). */
  const attribute = (tool, plugin, confidence = 'exact') => {
    const bucket = byPlugin.get(plugin.key)
    if (bucket === undefined) return
    const existing = bucket.find((row) => row.name === tool.name)
    if (existing !== undefined) {
      if (confidence === 'exact' && existing.attributionConfidence !== 'exact') {
        existing.attributionConfidence = 'exact'
      }
      return
    }
    bucket.push({ ...tool, attributionConfidence: confidence })
    const owners = byTool.get(tool.name)
    if (owners === undefined) byTool.set(tool.name, [plugin.key])
    else if (!owners.includes(plugin.key)) owners.push(plugin.key)
  }

  /** Preset owner (host-provided) wins over the static scan when it resolves. */
  const unresolved = []
  for (const tool of tools) {
    const owner = textOf(tool.owner)
    if (owner === '') {
      unresolved.push(tool)
      continue
    }
    const plugin = pluginByName.get(owner)
    if (plugin === undefined) {
      unresolved.push(tool)
      continue
    }
    attribute(tool, plugin, 'exact')
  }

  if (profilePath !== '' && unresolved.length > 0) {
    for (const plugin of plugins) {
      const packageDir = join(profilePath, 'node_modules', ...plugin.segments)
      const cacheKey = packageDirCacheKey(packageDir)
      let scan = packageScanCache.get(cacheKey)
      if (scan === undefined) {
        const packageWarnings = []
        scan = await scanPackageSources(packageDir, io, plugin.name, packageWarnings)
        warnings.push(...packageWarnings)
        packageScanCache.set(cacheKey, scan)
        if (scan.rootExists) {
          // Package-level scan facts are accounted once per package, not once per
          // loader entry: several entries may resolve to the same packageDir.
          stats.pluginsScanned += 1
          stats.filesRead += scan.filesRead
          stats.bytesRead += scan.bytesRead
          if (scan.truncated) stats.truncatedPlugins += 1
        }
      }
      if (!scan.rootExists) continue
      for (const context of scan.contexts) {
        for (const tool of unresolved) {
          const confidence = matchRegisteredToolName(context, tool.name)
          if (confidence !== null) attribute(tool, plugin, confidence)
        }
      }
    }
  }

  const unattributed = unresolved.filter((tool) => !byTool.has(tool.name))
  return { tools, byTool, byPlugin, unattributed, warnings: finalizeWarnings(warnings), stats }
}
