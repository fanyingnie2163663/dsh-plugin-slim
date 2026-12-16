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
 * - every plugin scan uses one of six scan-intensity budgets
 *   (light / standard / plus / deep / ultra / max, see SCAN_INTENSITY_TIERS);
 *   targeted deepScanEntryIds use at least the deep tier and never a narrower
 *   budget than the main tier (so ultra/max main tiers keep their own budget).
 *   Oversized single files and remaining-byte-budget overflows skip that file
 *   and continue scanning; truncation and read failures are reported separately
 *   through stats/warnings (truncatedPlugins vs incompletePlugins);
 * - package.json is read (never executed) to exclude dsh.client front-end
 *   assets and to prioritize server entry files; test/front-end/bundled
 *   directories and files are skipped silently and never counted as truncation;
 * - one single-pass lexer masks comments and string/template literal content so
 *   prose or data can never look like a registration call, and records every
 *   plain string literal by decoded value for O(1) tool-name matching;
 * - registration anchors are split by evidence strength: defineTool /
 *   registerTool / tools.register (and direct assignments of those) stay exact,
 *   while bare register(...) and non-tools-prefixed method assignments only
 *   support heuristic confidence;
 * - an unreadable directory/file degrades to a bounded, deduplicated warning
 *   instead of throwing; such a package is flagged incomplete;
 * - a default-filesystem, bounded (256 packages / 64 MB estimated retained heap)
 *   mtime/size cache reuses scans across requests; any injected io test double
 *   always scans afresh.
 *
 * Output: one row per (tool, matching plugin) pair, so a tool registered by two
 * plugins is reported under both without losing data. Input tool rows are kept
 * whole (parameters, deferLoading and a preset owner are preserved). A preset
 * owner that matches a plugin row is used directly, without a disk scan.
 *
 * @module dsh-plugin-slim/attribution
 */
import { lstat as fsLstat, readFile as fsReadFile, readdir as fsReaddir, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative as pathRelative, resolve, sep } from 'node:path'

/**
 * Six scan-intensity tiers (task 21 SSOT, extended to the 6-tier ladder). The
 * values are part of the front-end/back-end contract and must stay identical to
 * the client slider. The original light/standard/deep/max budgets are unchanged
 * so existing cached reports, tests and behaviour keep working.
 */
export const SCAN_INTENSITY_TIERS = Object.freeze({
  light: Object.freeze({
    id: 'light',
    label: '轻量',
    maxSessions: 100,
    maxTotalEvents: 100000,
    maxFiles: 200,
    maxBytes: 2 * 1024 * 1024,
    maxSingleFileBytes: 1024 * 1024,
    maxWalkEntries: 5000,
    timeBudgetMs: 1500,
  }),
  standard: Object.freeze({
    id: 'standard',
    label: '标准',
    maxSessions: 300,
    maxTotalEvents: 300000,
    maxFiles: 500,
    maxBytes: 6 * 1024 * 1024,
    maxSingleFileBytes: 1.5 * 1024 * 1024,
    maxWalkEntries: 10000,
    timeBudgetMs: 3000,
  }),
  plus: Object.freeze({
    id: 'plus',
    label: '进阶',
    maxSessions: 500,
    maxTotalEvents: 400000,
    maxFiles: 1000,
    maxBytes: 10 * 1024 * 1024,
    maxSingleFileBytes: 1.75 * 1024 * 1024,
    maxWalkEntries: 15000,
    timeBudgetMs: 4000,
  }),
  deep: Object.freeze({
    id: 'deep',
    label: '深度',
    maxSessions: 800,
    maxTotalEvents: 600000,
    maxFiles: 2000,
    maxBytes: 16 * 1024 * 1024,
    maxSingleFileBytes: 2 * 1024 * 1024,
    maxWalkEntries: 20000,
    timeBudgetMs: 5000,
  }),
  ultra: Object.freeze({
    id: 'ultra',
    label: '深入',
    maxSessions: 1200,
    maxTotalEvents: 900000,
    maxFiles: 3000,
    maxBytes: 24 * 1024 * 1024,
    maxSingleFileBytes: 3 * 1024 * 1024,
    maxWalkEntries: 30000,
    timeBudgetMs: 6500,
  }),
  max: Object.freeze({
    id: 'max',
    label: '极限',
    maxSessions: 2000,
    maxTotalEvents: 1200000,
    maxFiles: 5000,
    maxBytes: 32 * 1024 * 1024,
    maxSingleFileBytes: 4 * 1024 * 1024,
    maxWalkEntries: 50000,
    timeBudgetMs: 8000,
  }),
})

/** Ascending intensity order, used for cache precedence. */
export const SCAN_INTENSITY_ORDER = Object.freeze(['light', 'standard', 'plus', 'deep', 'ultra', 'max'])

/**
 * Normalize a caller-supplied intensity to a valid tier id. Missing, empty or
 * unknown values degrade to the default `standard` tier.
 * @param {unknown} value
 * @returns {'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max'}
 */
export function normalizeScanIntensity(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return Object.hasOwn(SCAN_INTENSITY_TIERS, text) ? text : 'standard'
}

/**
 * Rank of one scan-intensity tier in ascending order (light = 0 ... max = 5),
 * used by cache precedence and the scan-reason wording. Missing/unknown values
 * degrade to 0, matching the historical cache helper.
 * @param {unknown} tierId
 * @returns {number}
 */
export function scanIntensityRank(tierId) {
  const text = typeof tierId === 'string' ? tierId.trim().toLowerCase() : ''
  const rank = SCAN_INTENSITY_ORDER.indexOf(text)
  return rank < 0 ? 0 : rank
}

/** Build the internal scan budget for one tier. */
function scanBudgetFor(tierId, deepMode = false) {
  const intensity = normalizeScanIntensity(tierId)
  const tier = SCAN_INTENSITY_TIERS[intensity]
  return Object.freeze({
    mode: deepMode === true ? 'deep' : 'standard',
    intensity,
    maxFiles: tier.maxFiles,
    maxBytes: tier.maxBytes,
    maxWalkEntries: tier.maxWalkEntries,
    maxSingleFileBytes: tier.maxSingleFileBytes,
    timeBudgetMs: tier.timeBudgetMs,
  })
}

const STANDARD_SCAN_BUDGET = scanBudgetFor('standard')

/** Deep mode yields the event loop after this many processed files. */
const DEEP_SCAN_YIELD_EVERY = 10

/** Human-readable MB figure used by the budget warnings. @param {number} bytes */
function formatMegabytes(bytes) {
  const megabytes = bytes / (1024 * 1024)
  // Keep the 1.75 MB plus-tier single-file budget exact in warnings instead of
  // rounding it to 1.8 MB; existing 1.5 MB / integer tiers render unchanged.
  return (Number.isInteger(megabytes) ? String(megabytes) : String(Number(megabytes.toFixed(2)))) + ' MB'
}

/** Cross-request package scan cache bounds (M3 + task 21 P1-5 / P2-E). */
const MAX_CACHED_PACKAGES = 256
/** Estimated heap budget (masked text + literals + alias sets), not just source bytes. */
const MAX_CACHED_BYTES = 64 * 1024 * 1024
/** package.json hint manifest cap: a hostile manifest must never exhaust memory. */
const MAX_MANIFEST_HINT_BYTES = 512 * 1024

/** How far the lexer looks into one registration call's arguments (bounded). */
const MAX_ARGUMENT_SCAN = 4000

/** Only these source extensions are inspected. */
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const NESTED_MODULES = 'node_modules'

/** Directories whose content is test data, not runtime registration. */
const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'fixtures'])
const TEST_FILE_PATTERN = /\.(?:test|spec)\./i

/** Front-end / static artifact directories that never register server tools. */
const FRONTEND_STATIC_DIRECTORIES = new Set([
  'client',
  'assets',
  'public',
  'static',
  'web',
  'ui',
  'docs',
  'examples',
  'demo',
  '.git',
])

/** Common server entry files checked after manifest entries. */
const COMMON_SERVER_ENTRIES = Object.freeze([
  'lib/index.js',
  'dist/index.js',
  'src/index.js',
  'index.js',
  'index.mjs',
  'index.cjs',
])

/** Warning bounds: never grow without limit. */
const MAX_WARNINGS = 20
const MAX_WARNING_CHARS = 500

/** Default readers; tests may inject a subset through { io }. */
const DEFAULT_IO = Object.freeze({
  readFile: fsReadFile,
  readdir: fsReaddir,
  stat: fsStat,
  lstat: fsLstat,
  realpath: fsRealpath,
})

/**
 * Merge an optional injected io with the real defaults. A virtual test io that
 * provides only stat/readFile still gets a working lstat fallback instead of
 * silently falling through to the real filesystem for manifest hints (P2-D).
 * @param {unknown} injectedIo
 */
function resolveIo(injectedIo) {
  const injected = isRecord(injectedIo) ? injectedIo : null
  const io = { ...DEFAULT_IO, ...(injected ?? {}) }
  if (injected !== null && typeof injected.lstat !== 'function' && typeof injected.stat === 'function') {
    io.lstat = injected.stat
  }
  return io
}

/** Bounded cross-request scan cache; only used with the real default filesystem. */
const CROSS_REQUEST_SCAN_CACHE = new Map()

/** Static fallback scan caps: never report more than 60 tools per plugin. */
const MAX_STATIC_TOOLS_PER_PLUGIN = 60
const MAX_STATIC_OBJECT_SCAN_CHARS = 16000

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

/** The template-literal delimiter, kept escaped so the module needs no raw backtick. */
const BACKTICK = '\u0060'

/**
 * Native registration primitives. Only these are trusted as an exact API
 * identity; tools.register is matched structurally in anchorConfidence().
 */
const EXACT_ANCHOR_CALLEES = new Set(['defineTool', 'registerTool'])

/**
 * Bare register(...) is a registration attempt, but it could be any library's
 * register; it may only support heuristic confidence. Non-tools-prefixed
 * assignments (const reg = register / const reg = app.register) join this set.
 */
const HEURISTIC_ANCHOR_CALLEES = new Set(['register'])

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

/**
 * Direct alias assignment. The captured right-hand side decides the confidence:
 * tools.register / defineTool / registerTool stay exact, any other dotted
 * register (register itself, app.register, ...) is heuristic only.
 */
const ALIAS_ASSIGNMENT_PATTERN = new RegExp(
  '(?:const|let|var)[ \\t]+([A-Za-z_$][\\w$]*)[ \\t]*=[ \\t]*((?:[A-Za-z_$][\\w$]*\\.)*(?:defineTool|registerTool|register))\\b',
  'g',
)

/** ASCII identifier-start character (mirrors the anchored call grammar). */
function isIdentifierStartChar(char) {
  if (char === undefined) return false
  const code = char.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || char === '_' || char === '$'
}

/** ASCII identifier-part character. */
function isIdentifierPartChar(char) {
  if (char === undefined) return false
  const code = char.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || char === '_' || char === '$'
}

/** Characters that can appear in a dotted callee (peeled backwards). */
const CALLEE_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$.'.split(''))

/** Characters treated as whitespace while peeling a call expression. */
const WHITESPACE_CHARS = new Set([' ', '\t', '\n', '\r'])

/** Trim trailing ASCII whitespace. @param {string} text */
function trimEndWhitespace(text) {
  let index = text.length - 1
  while (index >= 0 && WHITESPACE_CHARS.has(text[index])) index -= 1
  return text.slice(0, index + 1)
}

/**
 * Whether a dotted callee is a registration anchor: a bare registered name
 * (exact or heuristic) or the tools.register method.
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
 * (defineTool / registerTool / tools.register) or a direct assignment of one,
 * 'heuristic' for a bare register / non-tools method alias / wrapper alias,
 * null when the callee is not a registration anchor at all.
 * @param {string[]} tokens @param {Set<string>} exactAliases @param {Set<string>} heuristicAliases
 * @returns {'exact' | 'heuristic' | null}
 */
function anchorConfidence(tokens, exactAliases, heuristicAliases) {
  if (tokens.length === 0) return null
  const last = tokens[tokens.length - 1]
  if (tokens.length === 1) {
    if (exactAliases.has(last)) return 'exact'
    return heuristicAliases.has(last) ? 'heuristic' : null
  }
  if (last === 'register' && tokens[tokens.length - 2] === 'tools') return 'exact'
  return null
}

/**
 * Peel one call expression from the end of text (a dotted callee followed by an
 * opening parenthesis) and say how confidently it registers a tool: 'exact' for
 * a native/direct-assignment anchor, 'heuristic' for a bare/indirect anchor,
 * else null.
 * @param {string} text @param {Set<string>} exactAliases @param {Set<string>} heuristicAliases
 * @returns {'exact' | 'heuristic' | null}
 */
function peelAnchorCall(text, exactAliases, heuristicAliases) {
  let rest = trimEndWhitespace(text)
  if (!rest.endsWith('(')) return null
  rest = trimEndWhitespace(rest.slice(0, -1))
  let index = rest.length - 1
  while (index >= 0 && CALLEE_CHARS.has(rest[index])) index -= 1
  const callee = rest.slice(index + 1)
  if (callee === '') return null
  return anchorConfidence(callee.split('.'), exactAliases, heuristicAliases)
}

/**
 * Registration confidence when text before a name: key shows a tool definition
 * object passed directly to a registration call: 'exact' for reg({...}) /
 * tools.register(defineTool({...})), 'heuristic' when the object is handed to
 * an inferred wrapper alias, null otherwise.
 * @returns {'exact' | 'heuristic' | null}
 */
function objectArgumentRegistration(tail, exactAliases, heuristicAliases) {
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
    if (ch === "'" || ch === '"' || ch === BACKTICK) {
      quote = ch
      continue
    }
    if (ch === '}') {
      depth += 1
      continue
    }
    if (ch === '{') {
      if (depth === 0) return peelAnchorCall(trimmed.slice(0, index), exactAliases, heuristicAliases)
      depth -= 1
    }
  }
  return null
}

/**
 * Linear scan for dotted calls whose callee is a registration anchor.
 * Regex based scanning backtracks quadratically on long identifier runs, so the
 * hot path is a plain character scan; the visitor returns false to stop early.
 * @param {string} text @param {Set<string>} aliases @param {(argumentStart: number) => boolean | void} visit
 */
function scanAnchorCalls(text, aliases, visit) {
  let index = 0
  while (index < text.length) {
    if (!isIdentifierStartChar(text[index])) {
      index += 1
      continue
    }
    const tokens = []
    let cursor = index
    for (;;) {
      let end = cursor + 1
      while (end < text.length && isIdentifierPartChar(text[end])) end += 1
      tokens.push(text.slice(cursor, end))
      if (text[end] === '.' && isIdentifierStartChar(text[end + 1])) {
        cursor = end + 1
        continue
      }
      cursor = end
      break
    }
    let after = cursor
    while (after < text.length && (text[after] === ' ' || text[after] === '\t')) after += 1
    if (text[after] === '(' && isAnchorCallee(tokens, aliases)) {
      // A function/method definition name followed by its parameter list is
      // not a registration call (e.g. `export function apply(ctx) { ... }`).
      if (!isDefinitionCallPosition(text, index, after)) {
        if (visit(after + 1) === false) return
      }
    }
    index = cursor > index ? cursor : index + 1
  }
}

/** Whether `function` (optionally generator `*`) sits right before a name. */
function isFunctionKeywordBefore(text, nameStart) {
  let cursor = nameStart - 1
  while (cursor >= 0 && isWhitespaceChar(text[cursor])) cursor -= 1
  if (cursor >= 0 && text[cursor] === '*') {
    cursor -= 1
    while (cursor >= 0 && isWhitespaceChar(text[cursor])) cursor -= 1
  }
  if (cursor < 7) return false
  if (text.slice(cursor - 7, cursor + 1) !== 'function') return false
  const beforeIndex = cursor - 8
  return beforeIndex < 0 || !isIdentifierPartChar(text[beforeIndex])
}

/** Whether a callee token at `(` is a function/method definition site. */
function isDefinitionCallPosition(text, nameStart, openParenIndex) {
  if (isFunctionKeywordBefore(text, nameStart)) return true
  const close = findMatchingDelimiter(text, openParenIndex, '(', ')')
  if (close < 0) return false
  // Method shorthand: `apply(ctx) { ... }` (the opening brace on the same line).
  let next = close + 1
  while (next < text.length && (text[next] === ' ' || text[next] === '\t')) next += 1
  return text[next] === '{'
}

/** Whether a text window contains a call to a known anchor. */
function bodyHasAnchorCall(body, aliases) {
  let found = false
  scanAnchorCalls(body, aliases, () => {
    found = true
    return false
  })
  return found
}

/**
 * Split the call names one file treats as registration calls by evidence
 * strength: exactAliases are the primitives, tools.register and direct
 * assignments of those; heuristicAliases are bare register, non-tools-prefixed
 * register assignments and local functions/arrows whose real, bracket-matched
 * body calls an anchor (they only support heuristic confidence).
 * @param {string} text
 * @returns {{ exactAliases: Set<string>, heuristicAliases: Set<string> }}
 */
function registrationAnchorNames(text) {
  const exactAliases = new Set(EXACT_ANCHOR_CALLEES)
  const heuristicAliases = new Set(HEURISTIC_ANCHOR_CALLEES)
  ALIAS_ASSIGNMENT_PATTERN.lastIndex = 0
  let match
  while ((match = ALIAS_ASSIGNMENT_PATTERN.exec(text)) !== null) {
    const alias = match[1]
    const target = match[2]
    if (target === 'defineTool' || target === 'registerTool' || target === 'tools.register') {
      exactAliases.add(alias)
    } else {
      heuristicAliases.add(alias)
    }
  }
  const definitions = []
  ARROW_DEFINITION_PATTERN.lastIndex = 0
  while ((match = ARROW_DEFINITION_PATTERN.exec(text)) !== null) {
    const body = arrowBodyRange(text, match.index + match[0].length)
    if (body !== null) definitions.push({ name: match[1], ...body })
  }
  FUNCTION_DEFINITION_PATTERN.lastIndex = 0
  while ((match = FUNCTION_DEFINITION_PATTERN.exec(text)) !== null) {
    const braceIndex = match.index + match[0].lastIndexOf('{')
    const body = braceBodyRange(text, braceIndex)
    if (body !== null) definitions.push({ name: match[1], ...body })
  }
  // Inference only widens the known call set; every newly traced name is kept in
  // heuristicAliases, so matching through it can never claim 'exact'.
  const aliases = new Set([...exactAliases, ...heuristicAliases])
  for (let pass = 0; pass < ALIAS_MAX_PASSES; pass += 1) {
    let added = false
    for (const definition of definitions) {
      if (aliases.has(definition.name)) continue
      const body = text.slice(definition.bodyStart, definition.bodyEnd)
      if (!bodyHasAnchorCall(body, aliases)) continue
      heuristicAliases.add(definition.name)
      aliases.add(definition.name)
      added = true
    }
    if (!added) break
  }
  return { exactAliases, heuristicAliases }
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

/** Decode one simple backslash escape inside a string/template literal. */
function decodeEscape(char) {
  switch (char) {
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case 'b':
      return '\b'
    case 'f':
      return '\f'
    case 'v':
      return '\v'
    case '0':
      return '\0'
    default:
      return char === undefined ? '' : char
  }
}

/** Record one decoded plain literal and where it sat in the source. */
function addLiteral(literalsByValue, value, start, end) {
  const rows = literalsByValue.get(value)
  if (rows === undefined) literalsByValue.set(value, [{ start, end }])
  else rows.push({ start, end })
}

/** Keywords after which a slash starts a regex literal instead of a division. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

/**
 * Whether the slash at index starts a regex literal (and not a division or a
 * comment). A lexer cannot know value types; this mirrors the common lexical
 * heuristic so regex bodies containing quotes cannot swallow real code.
 * @param {string} source @param {number} index
 * @returns {boolean}
 */
function isRegexAllowedAt(source, index) {
  let cursor = index - 1
  while (cursor >= 0 && WHITESPACE_CHARS.has(source[cursor])) cursor -= 1
  if (cursor < 0) return true
  const char = source[cursor]
  if (char === '+' || char === '-') {
    // Postfix ++ / -- behaves like a value, so a following slash divides.
    return source[cursor - 1] !== char
  }
  if ('([{,;:!&|?=*%^~<>'.includes(char)) return true
  if (isIdentifierPartChar(char)) {
    let start = cursor
    while (start >= 0 && isIdentifierPartChar(source[start])) start -= 1
    return REGEX_PRECEDING_KEYWORDS.has(source.slice(start + 1, cursor + 1))
  }
  return false
}

/**
 * UTF-16 code units used by the lexer's code-unit mask buffer. The lexer never
 * stores one tiny string per character: on a multi-MB artifact that array would
 * cost one string object plus one array slot per character, while a Uint16Array
 * holds two bytes per index with identical character indexes and identical
 * joined output. The deep-scan 2 MB single-file guard bounds the buffer.
 */
const CHAR_SPACE = 32
const CHAR_NEWLINE = 10
const CHAR_BACKTICK = 96
const CHAR_DOLLAR = 36
const CHAR_OPEN_BRACE = 123
const CHAR_CLOSE_BRACE = 125
const CHAR_SINGLE_QUOTE = 39
const CHAR_DOUBLE_QUOTE = 34
/** One fromCharCode call per 8K code units keeps the argument list bounded. */
const MASK_JOIN_CHUNK = 8192

/**
 * Single-pass lexer. Outputs:
 * - maskedText: comments and all string/template static content replaced by
 *   equal-length blanks (newlines kept, opening/closing delimiters kept) so
 *   indexes stay aligned and code inside template expressions stays visible;
 * - literalsByValue: Map<decodedValue, Array<{start, end}>> for every plain
 *   (non-interpolated) string/template literal, used for O(1) name matching.
 * The mask is a bounded Uint16Array: the deep-scan single-file guard (2 MB)
 * caps the temporary buffer, and the joined masked text is character-for-
 * character identical to the former character-array implementation.
 * @param {string} source
 * @returns {{ maskedText: string, literalsByValue: Map<string, Array<{ start: number, end: number }>> }}
 */
function lexSource(source) {
  const length = source.length
  const masked = new Uint16Array(length)
  const literalsByValue = new Map()

  /** Mask one string literal starting at its opening quote; keep the delimiter. */
  const maskString = (start) => {
    const quote = source[start]
    const quoteCode = source.charCodeAt(start)
    masked[start] = quoteCode
    let index = start + 1
    let value = ''
    while (index < length) {
      const char = source[index]
      if (char === '\\') {
        value += decodeEscape(source[index + 1])
        masked[index] = CHAR_SPACE
        if (index + 1 < length) masked[index + 1] = CHAR_SPACE
        index += 2
        continue
      }
      if (char === quote) {
        masked[index] = quoteCode
        return { end: index + 1, value, closed: true }
      }
      if (char === '\n') {
        masked[index] = CHAR_NEWLINE
        return { end: index + 1, value, closed: false }
      }
      masked[index] = CHAR_SPACE
      value += char
      index += 1
    }
    return { end: index, value, closed: false }
  }

  const maskLineComment = (start) => {
    masked[start] = CHAR_SPACE
    masked[start + 1] = CHAR_SPACE
    let index = start + 2
    while (index < length && source[index] !== '\n') {
      masked[index] = CHAR_SPACE
      index += 1
    }
    return index
  }

  const maskBlockComment = (start) => {
    masked[start] = CHAR_SPACE
    masked[start + 1] = CHAR_SPACE
    let index = start + 2
    while (index < length) {
      if (source[index] === '*' && source[index + 1] === '/') {
        masked[index] = CHAR_SPACE
        masked[index + 1] = CHAR_SPACE
        return index + 2
      }
      masked[index] = source.charCodeAt(index) === CHAR_NEWLINE ? CHAR_NEWLINE : CHAR_SPACE
      index += 1
    }
    return index
  }

  /** Mask one regex literal: its body is not registration evidence. */
  const maskRegex = (start) => {
    masked[start] = CHAR_SPACE
    let index = start + 1
    let inClass = false
    while (index < length) {
      const char = source[index]
      if (char === '\\') {
        masked[index] = CHAR_SPACE
        if (index + 1 < length) masked[index + 1] = CHAR_SPACE
        index += 2
        continue
      }
      if (char === '\n') return index
      if (char === '[') inClass = true
      else if (char === ']') inClass = false
      else if (char === '/' && inClass === false) {
        masked[index] = CHAR_SPACE
        index += 1
        while (index < length) {
          const flag = source[index]
          if (!isIdentifierPartChar(flag)) break
          masked[index] = CHAR_SPACE
          index += 1
        }
        return index
      }
      masked[index] = CHAR_SPACE
      index += 1
    }
    return index
  }

  /** Skip one plain string inside a template expression (content already masked). */
  const skipMaskedString = (start) => {
    const quoteCode = masked[start]
    let index = start + 1
    while (index < length) {
      if (masked[index] === quoteCode) return index + 1
      index += 1
    }
    return index
  }

  /** Skip a template literal inside an expression (its static parts are masked). */
  const skipTemplate = (start) => {
    let index = start + 1
    while (index < length) {
      const char = masked[index]
      if (char === CHAR_BACKTICK) return index + 1
      if (char === CHAR_DOLLAR && masked[index + 1] === CHAR_OPEN_BRACE) {
        index = skipTemplateExpression(index + 2)
        continue
      }
      index += 1
    }
    return index
  }

  const skipTemplateExpression = (start) => {
    let depth = 1
    let index = start
    while (index < length) {
      const char = masked[index]
      if (char === CHAR_SINGLE_QUOTE || char === CHAR_DOUBLE_QUOTE) {
        index = skipMaskedString(index)
        continue
      }
      if (char === CHAR_BACKTICK) {
        index = skipTemplate(index)
        continue
      }
      if (char === CHAR_OPEN_BRACE) depth += 1
      else if (char === CHAR_CLOSE_BRACE) {
        depth -= 1
        if (depth === 0) return index + 1
      }
      index += 1
    }
    return index
  }

  /** Mask a template literal; its expression code (dollar-brace) stays visible. */
  const maskTemplate = (start) => {
    masked[start] = CHAR_BACKTICK
    let index = start + 1
    let value = ''
    let dynamic = false
    while (index < length) {
      const char = source[index]
      if (char === '\\') {
        value += decodeEscape(source[index + 1])
        masked[index] = CHAR_SPACE
        if (index + 1 < length) masked[index + 1] = CHAR_SPACE
        index += 2
        continue
      }
      if (char === BACKTICK) {
        masked[index] = CHAR_BACKTICK
        return { end: index + 1, value, dynamic }
      }
      if (char === '$' && source[index + 1] === '{') {
        dynamic = true
        masked[index] = CHAR_DOLLAR
        masked[index + 1] = CHAR_OPEN_BRACE
        index = maskExpression(index + 2)
        continue
      }
      masked[index] = char === '\n' ? CHAR_NEWLINE : CHAR_SPACE
      value += char
      index += 1
    }
    return { end: index, value, dynamic }
  }

  /** Copy one template expression back into maskedText up to its closing brace. */
  const maskExpression = (start) => {
    let depth = 1
    let index = start
    while (index < length) {
      const char = source[index]
      if (char === '/' && source[index + 1] === '/') {
        index = maskLineComment(index)
        continue
      }
      if (char === '/' && source[index + 1] === '*') {
        index = maskBlockComment(index)
        continue
      }
      if (char === '/' && isRegexAllowedAt(source, index)) {
        index = maskRegex(index)
        continue
      }
      if (char === "'" || char === '"') {
        index = maskString(index).end
        continue
      }
      if (char === BACKTICK) {
        index = maskTemplate(index).end
        continue
      }
      if (char === '{') {
        depth += 1
        masked[index] = CHAR_OPEN_BRACE
        index += 1
        continue
      }
      if (char === '}') {
        depth -= 1
        masked[index] = CHAR_CLOSE_BRACE
        index += 1
        if (depth === 0) return index
        continue
      }
      masked[index] = source.charCodeAt(index)
      index += 1
    }
    return index
  }

  let index = 0
  while (index < length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      index = maskLineComment(index)
      continue
    }
    if (char === '/' && next === '*') {
      index = maskBlockComment(index)
      continue
    }
    if (char === '/' && isRegexAllowedAt(source, index)) {
      index = maskRegex(index)
      continue
    }
    if (char === "'" || char === '"') {
      const literal = maskString(index)
      if (literal.closed) addLiteral(literalsByValue, literal.value, index, literal.end)
      index = literal.end
      continue
    }
    if (char === BACKTICK) {
      const literal = maskTemplate(index)
      if (!literal.dynamic) addLiteral(literalsByValue, literal.value, index, literal.end)
      index = literal.end
      continue
    }
    masked[index] = source.charCodeAt(index)
    index += 1
  }

  // Join the code-unit buffer exactly like the former character-array join.
  let maskedText = ''
  for (let offset2 = 0; offset2 < length; offset2 += MASK_JOIN_CHUNK) {
    const end = Math.min(length, offset2 + MASK_JOIN_CHUNK)
    maskedText += String.fromCharCode.apply(null, masked.subarray(offset2, end))
  }
  return { maskedText, literalsByValue }
}

/** @param {string} char */
function isWhitespaceChar(char) {
  return WHITESPACE_CHARS.has(char)
}

/** Whether the text at index starts a name: key of an object literal. */
function isNameKeyAt(text, index) {
  if (text.startsWith('name', index) === false) return false
  const before = index > 0 ? text[index - 1] : ''
  if (/[A-Za-z0-9_$]/.test(before)) return false
  const after = text[index + 4]
  return after === ':' || after === ' ' || after === '\t' || after === '\n' || after === '\r'
}

/** Whether a template literal starting at its backtick contains interpolation. */
function templateHasInterpolation(text, start) {
  let index = start + 1
  while (index < text.length) {
    const char = text[index]
    if (char === BACKTICK) return false
    if (char === '$' && text[index + 1] === '{') return true
    index += 1
  }
  return false
}

/** Skip one masked plain string in maskedText. */
function skipMaskedString(text, start) {
  const quote = text[start]
  let index = start + 1
  while (index < text.length) {
    if (text[index] === quote) return index + 1
    index += 1
  }
  return index
}

/** Skip one masked template literal in maskedText. */
function skipMaskedTemplate(text, start) {
  let index = start + 1
  while (index < text.length) {
    const char = text[index]
    if (char === BACKTICK) return index + 1
    if (char === '$' && text[index + 1] === '{') {
      index = skipMaskedTemplateExpression(text, index + 2)
      continue
    }
    index += 1
  }
  return index
}

/** Skip one interpolated expression inside a masked template literal. */
function skipMaskedTemplateExpression(text, start) {
  let depth = 1
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"') {
      index = skipMaskedString(text, index)
      continue
    }
    if (char === BACKTICK) {
      index = skipMaskedTemplate(text, index)
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index + 1
    }
    index += 1
  }
  return index
}

/** Skip whitespace (including newlines) in masked source. */
function skipMaskedWhitespace(text, start) {
  let index = start
  while (index < text.length && isWhitespaceChar(text[index])) index += 1
  return index
}

/**
 * Real bracket pairing over masked source: comments and literal content are
 * already blanked, and string/template literals are skipped whole. Returns the
 * matching closer index or -1 when unbalanced.
 * @param {string} text @param {number} openIndex @param {string} openChar @param {string} closeChar
 * @returns {number}
 */
function findMatchingDelimiter(text, openIndex, openChar, closeChar) {
  if (openIndex < 0 || openIndex >= text.length || text[openIndex] !== openChar) return -1
  let depth = 0
  let index = openIndex
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"') {
      index = skipMaskedString(text, index)
      continue
    }
    if (char === BACKTICK) {
      index = skipMaskedTemplate(text, index)
      continue
    }
    if (char === openChar) depth += 1
    else if (char === closeChar) {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  return -1
}

/** Body range of a braced function/arrow block starting at its `{`. */
function braceBodyRange(text, braceIndex) {
  if (braceIndex < 0 || text[braceIndex] !== '{') return null
  const close = findMatchingDelimiter(text, braceIndex, '{', '}')
  return { bodyStart: braceIndex + 1, bodyEnd: close < 0 ? text.length : close }
}

/** End of an expression-bodied arrow function at top-level ; / newline / comma. */
function findArrowExpressionEnd(text, start) {
  let parenDepth = 0
  let braceDepth = 0
  let bracketDepth = 0
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"') {
      index = skipMaskedString(text, index)
      continue
    }
    if (char === BACKTICK) {
      index = skipMaskedTemplate(text, index)
      continue
    }
    if (char === '(') parenDepth += 1
    else if (char === ')') {
      if (parenDepth === 0) return index
      parenDepth -= 1
    } else if (char === '{') braceDepth += 1
    else if (char === '}') {
      if (braceDepth === 0) return index
      braceDepth -= 1
    } else if (char === '[') bracketDepth += 1
    else if (char === ']') {
      if (bracketDepth === 0) return index
      bracketDepth -= 1
    } else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (char === ';' || char === ',') return index
      if (char === '\n' || char === '\r') {
        // Keep a wrapped expression body together: a leading member access or
        // binary operator on the next line still belongs to the same arrow.
        const next = skipMaskedWhitespace(text, index + 1)
        const nextChar = text[next]
        const continues =
          nextChar === '.' ||
          nextChar === '(' ||
          nextChar === '[' ||
          (nextChar === '?' && text[next + 1] === '.') ||
          (nextChar !== undefined && '+-*/%&|^!<>=?'.includes(nextChar))
        if (!continues) return index
      }
    }
    index += 1
  }
  return index
}

/** Real body range of an arrow definition whose `=>` ended at bodyStart. */
function arrowBodyRange(text, bodyStart) {
  const start = skipMaskedWhitespace(text, bodyStart)
  if (start >= text.length) return null
  if (text[start] === '{') return braceBodyRange(text, start)
  return { bodyStart: start, bodyEnd: findArrowExpressionEnd(text, start) }
}

/**
 * Whether one registration call's argument list statically determines a tool
 * name: a positional string literal, an object literal with a literal name: key,
 * or a plain template literal without interpolation. Anything else is dynamic.
 * @param {string} text masked source
 * @param {number} start index right after the call's opening parenthesis
 * @returns {boolean}
 */
function argumentHasStaticToolName(text, start) {
  const limit = Math.min(text.length, start + MAX_ARGUMENT_SCAN)
  let index = start
  while (index < limit && isWhitespaceChar(text[index])) index += 1
  if (index >= limit) return false
  const first = text[index]
  if (first === "'" || first === '"') return true
  if (first === BACKTICK) return templateHasInterpolation(text, index) === false
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  let cursor = index
  while (cursor < limit) {
    const char = text[cursor]
    if (char === "'" || char === '"') {
      cursor = skipMaskedString(text, cursor)
      continue
    }
    if (char === BACKTICK) {
      cursor = skipMaskedTemplate(text, cursor)
      continue
    }
    if (char === '(') {
      parenDepth += 1
      cursor += 1
      continue
    }
    if (char === ')') {
      // Closing parenthesis at the call's own level: this registration call's
      // first argument ended without exposing a static name.
      if (parenDepth === 0) return false
      parenDepth -= 1
      cursor += 1
      continue
    }
    if (char === '{') {
      braceDepth += 1
      cursor += 1
      continue
    }
    if (char === '}') {
      braceDepth -= 1
      if (braceDepth < 0) return false
      cursor += 1
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return false
      continue
    }
    if (char === '[') {
      bracketDepth += 1
      cursor += 1
      continue
    }
    if (char === ']') {
      if (bracketDepth > 0) bracketDepth -= 1
      cursor += 1
      continue
    }
    if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && (char === ',' || char === ';')) {
      return false
    }
    if (braceDepth === 1 && isNameKeyAt(text, cursor)) {
      let valueIndex = cursor + 4
      while (valueIndex < limit && isWhitespaceChar(text[valueIndex])) valueIndex += 1
      if (text[valueIndex] !== ':') {
        cursor += 1
        continue
      }
      valueIndex += 1
      while (valueIndex < limit && isWhitespaceChar(text[valueIndex])) valueIndex += 1
      const valueChar = text[valueIndex]
      if (valueChar === "'" || valueChar === '"') return true
      if (valueChar === BACKTICK) return templateHasInterpolation(text, valueIndex) === false
      return false
    }
    cursor += 1
  }
  return false
}

/**
 * Whether this file calls a registration anchor with an argument whose tool name
 * cannot be statically determined (defineTool(variable), tools.register(fn()),
 * registerTool({ name: dynamicExpr }), ...).
 * @param {string} text masked source
 * @param {Set<string>} aliases all registration anchor names of this file
 * @returns {boolean}
 */
function detectDynamicRegistration(text, aliases) {
  let dynamic = false
  scanAnchorCalls(text, aliases, (argumentStart) => {
    if (argumentHasStaticToolName(text, argumentStart)) return true
    dynamic = true
    return false
  })
  return dynamic
}

/**
 * Per-file registration matching context. Comments and literal bodies are
 * masked, both alias sets are known and the dynamic-registration fact is
 * computed once per file.
 * @param {string} source
 */
function registrationContext(source) {
  const { maskedText, literalsByValue } = lexSource(source)
  const { exactAliases, heuristicAliases } = registrationAnchorNames(maskedText)
  const aliases = new Set([...exactAliases, ...heuristicAliases])
  const hasDynamicRegistration = detectDynamicRegistration(maskedText, aliases)
  return { text: maskedText, literalsByValue, exactAliases, heuristicAliases, aliases, hasDynamicRegistration }
}

/**
 * Match one source file against the given tool name and return the attribution
 * confidence ('exact' | 'heuristic' | null).
 * - 'exact': literal is passed directly to a registration anchor or is the
 *   name: property of an object passed directly to an anchor call;
 * - 'heuristic': name: literal with nearby tool-definition keys and anchor
 *   call in the surrounding window, without a direct call-argument match;
 * - null: no registration evidence (plain fetch()/const read = 1 never matches).
 * @param {{ text: string, literalsByValue: Map<string, Array<{ start: number, end: number }>>, exactAliases: Set<string>, heuristicAliases: Set<string>, aliases: Set<string> }} context
 * @param {string} name
 * @returns {'exact' | 'heuristic' | null}
 */
function matchRegisteredToolName(context, name) {
  if (name === '') return null
  const { text, literalsByValue, exactAliases, heuristicAliases, aliases } = context
  const occurrences = literalsByValue.get(name)
  if (occurrences === undefined) return null
  let best = null
  for (const occurrence of occurrences) {
    const start = occurrence.start
    const before = text.slice(Math.max(0, start - ANCHOR_WINDOW), start)
    if (NAME_KEY_SUFFIX.test(before)) {
      const direct = objectArgumentRegistration(before, exactAliases, heuristicAliases)
      if (direct === 'exact') return 'exact'
      if (direct === 'heuristic') best = 'heuristic'
      else if (hasDefinitionSignal(text, start) && hasAnchorNear(text, start, aliases)) best = 'heuristic'
      continue
    }
    const direct = peelAnchorCall(before, exactAliases, heuristicAliases)
    if (direct === 'exact') return 'exact'
    if (direct === 'heuristic') best = 'heuristic'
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

/** Read one file's byte size and modification time through the injected stat. */
async function fileInfo(io, file) {
  const info = await io.stat(file)
  if (!isRecord(info) || typeof info.size !== 'number' || !Number.isFinite(info.size) || info.size < 0) {
    throw new Error('无法读取文件大小')
  }
  const mtimeMs = typeof info.mtimeMs === 'number' && Number.isFinite(info.mtimeMs) ? info.mtimeMs : null
  return { size: info.size, mtimeMs }
}

/** Readable mtime of one stat result, or null when the backend does not expose it. */
function mtimeOfStat(info) {
  if (!isRecord(info)) return null
  return typeof info.mtimeMs === 'number' && Number.isFinite(info.mtimeMs) ? info.mtimeMs : null
}

/** Normalize one package-relative path, rejecting traversal and absolutes. */
function normalizeRelativePackagePath(value) {
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (text === '') return null
  text = text.replace(/\\/g, '/')
  if (text.startsWith('/') || /^[A-Za-z]:\//.test(text)) return null
  const parts = []
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  return parts.length === 0 ? null : parts.join('/')
}

const MAX_MANIFEST_HINT_DEPTH = 8
const MAX_MANIFEST_HINT_PATHS = 64

/** Collect dsh.client front-end paths (string / array / object shape), bounded. */
function collectClientExclusionPaths(value, out, depth = 0) {
  if (depth > MAX_MANIFEST_HINT_DEPTH || out.length >= MAX_MANIFEST_HINT_PATHS) return
  if (typeof value === 'string') {
    const normalized = normalizeRelativePackagePath(value)
    if (normalized !== null) out.push(normalized)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= MAX_MANIFEST_HINT_PATHS) break
      collectClientExclusionPaths(item, out, depth + 1)
    }
    return
  }
  if (!isRecord(value)) return
  for (const key of ['entry', 'path', 'file', 'src', 'dir']) {
    if (out.length >= MAX_MANIFEST_HINT_PATHS) break
    if (Object.hasOwn(value, key)) collectClientExclusionPaths(value[key], out, depth + 1)
  }
}

/** Collect server export target strings from package.json `exports`, bounded. */
function collectExportTargets(value, out, depth = 0) {
  if (depth > MAX_MANIFEST_HINT_DEPTH || out.length >= MAX_MANIFEST_HINT_PATHS) return
  if (typeof value === 'string') {
    const normalized = normalizeRelativePackagePath(value)
    if (normalized !== null) out.push(normalized)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= MAX_MANIFEST_HINT_PATHS) break
      collectExportTargets(item, out, depth + 1)
    }
    return
  }
  if (!isRecord(value)) return
  const conditionKeys = ['default', 'node', 'import', 'require']
  let hasCondition = false
  for (const key of conditionKeys) {
    if (out.length >= MAX_MANIFEST_HINT_PATHS) break
    if (!Object.hasOwn(value, key)) continue
    hasCondition = true
    collectExportTargets(value[key], out, depth + 1)
  }
  for (const [key, nested] of Object.entries(value)) {
    if (out.length >= MAX_MANIFEST_HINT_PATHS) break
    if (conditionKeys.includes(key)) continue
    // Subpath maps (`./tools`) are traversed; browser/type-only targets are not.
    if (key.startsWith('.') || (!hasCondition && key !== 'browser' && key !== 'types' && key !== 'typings')) {
      collectExportTargets(nested, out, depth + 1)
    }
  }
}

/** Normalize one relative package path for case-insensitive matching on Windows. */
function relativePathKey(relative) {
  return process.platform === 'win32' ? String(relative).toLowerCase() : String(relative)
}

/** Whether a normalized relative path is covered by dsh.client exclusions. */
function isManifestPathExcluded(relative, excludedPaths) {
  const relKey = relativePathKey(relative)
  for (const excluded of excludedPaths) {
    const exKey = relativePathKey(excluded)
    if (relKey === exKey || relKey.startsWith(exKey + '/')) return true
  }
  return false
}

/** Directories under which heuristic front-end folder names may live. */
const BUILD_OUTPUT_ROOTS = new Set(['', 'dist', 'build', 'out'])

/** Whether one directory must be skipped for attribution scanning. */
function isExcludedDirectoryName(dirName, relativeDir) {
  if (dirName === NESTED_MODULES || TEST_DIRECTORIES.has(dirName)) {
    return true
  }
  const normalizedParent = relativeDir.toLowerCase()
  if (FRONTEND_STATIC_DIRECTORIES.has(dirName)) {
    // Only apply heuristic front-end/static folder skips at package root or top-level
    // build output folders, so server modules like lib/web/search.js are never dropped.
    if (BUILD_OUTPUT_ROOTS.has(normalizedParent)) return true
  }
  if (dirName === 'scripts' && relativeDir !== '') {
    const parts = normalizedParent.split('/')
    if (parts.length >= 2 && parts[0] === 'skills') return true
  }
  return false
}

/** Whether one file is a test/front-end/bundled artifact to skip silently. */
function isExcludedSourceFile(name) {
  const lower = String(name).toLowerCase()
  if (TEST_FILE_PATTERN.test(lower)) return true
  if (/\.min\.(?:js|mjs|cjs)$/.test(lower)) return true
  if (/\.bundle\.js$/.test(lower)) return true
  if (/^client\.(?:js|mjs|cjs)$/.test(lower)) return true
  if (/^client-[^/]*\.js$/.test(lower)) return true
  if (/^client\.[^/]*\.js$/.test(lower)) return true
  if (/-worker\.(?:js|mjs)$/.test(lower)) return true
  if (/\.worker\.(?:js|mjs)$/.test(lower)) return true
  return false
}

/** Whether an explicit manifest main/exports entry is scannable (only dsh.client excludes it). */
function isExplicitServerEntryScannable(relative, excludedPaths) {
  if (relative === null || relative === '') return false
  if (!SOURCE_EXTENSIONS.has(extname(relative).toLowerCase())) return false
  if (isManifestPathExcluded(relative, excludedPaths)) return false
  return true
}

/** Whether a heuristic common entry path is scannable (not excluded by path patterns). */
function isScannableRelativePath(relative, excludedPaths) {
  if (relative === null || relative === '') return false
  if (!SOURCE_EXTENSIONS.has(extname(relative).toLowerCase())) return false
  if (isManifestPathExcluded(relative, excludedPaths)) return false
  const parts = relative.split('/')
  if (isExcludedSourceFile(parts[parts.length - 1])) return false
  for (let index = 0; index < parts.length - 1; index += 1) {
    const segment = parts[index].toLowerCase()
    const relativeDir = parts.slice(0, index).join('/')
    if (isExcludedDirectoryName(segment, relativeDir)) return false
  }
  return true
}

/** Expand extensionless manifest main/export targets (e.g. "./dist/index"). */
function expandEntryCandidates(candidate) {
  if (extname(candidate) !== '') return [candidate]
  return [candidate + '.js', candidate + '.mjs', candidate + '.cjs', candidate + '/index.js']
}

/**
 * Read package.json hints only from a bounded, non-symlink regular file so a
 * hostile manifest can never follow a symlink or exhaust memory.
 * @param {string} packageDir @param {{ lstat?: Function, stat?: Function, readFile: Function }} io
 * @returns {Promise<string | null>}
 */
async function readManifestHintText(packageDir, io) {
  const manifestPath = join(packageDir, 'package.json')
  const statFn = typeof io.lstat === 'function' ? io.lstat : typeof io.stat === 'function' ? io.stat : null
  if (statFn !== null) {
    let info
    try {
      info = await statFn(manifestPath)
    } catch {
      return null
    }
    if (isRecord(info)) {
      if (typeof info.isSymbolicLink === 'function' && info.isSymbolicLink() === true) return null
      if (typeof info.isFile === 'function' && info.isFile() !== true) return null
      if (typeof info.size === 'number' && info.size > MAX_MANIFEST_HINT_BYTES) return null
    }
  }
  try {
    const text = await readText(io, manifestPath)
    if (typeof text !== 'string' || text.length > MAX_MANIFEST_HINT_BYTES * 2) return null
    return text
  } catch {
    return null
  }
}

/**
 * Read package.json (read-only, zero execution) and extract the dsh.client
 * front-end exclusions plus server entry ordering hints. Missing/malformed
 * manifests degrade to common-entry hints only and never fail the scan.
 * @param {string} packageDir @param {{ readFile: Function }} io
 * @returns {Promise<{ excludedPaths: string[], priorityEntries: string[] }>}
 */
async function readPackageScanHints(packageDir, io) {
  const excludedPaths = []
  /** @type {string[]} */
  const explicitRaw = []
  let manifest = null
  try {
    const manifestText = await readManifestHintText(packageDir, io)
    if (manifestText !== null) {
      const parsed = JSON.parse(manifestText)
      if (isRecord(parsed)) manifest = parsed
    }
  } catch {
    manifest = null
  }
  if (manifest !== null) {
    if (isRecord(manifest.dsh) && Object.hasOwn(manifest.dsh, 'client')) {
      collectClientExclusionPaths(manifest.dsh.client, excludedPaths)
    }
    if (typeof manifest.main === 'string') {
      const normalized = normalizeRelativePackagePath(manifest.main)
      if (normalized !== null) explicitRaw.push(normalized)
    }
    if (manifest.exports !== undefined) collectExportTargets(manifest.exports, explicitRaw)
  }
  const priorityEntries = []
  const seen = new Set()
  for (const raw of explicitRaw) {
    for (const candidate of expandEntryCandidates(raw)) {
      const key = relativePathKey(candidate)
      if (seen.has(key)) continue
      seen.add(key)
      if (!isExplicitServerEntryScannable(candidate, excludedPaths)) continue
      priorityEntries.push(candidate)
    }
  }
  for (const entry of COMMON_SERVER_ENTRIES) {
    const key = relativePathKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    if (!isScannableRelativePath(entry, excludedPaths)) continue
    priorityEntries.push(entry)
  }
  return { excludedPaths, priorityEntries }
}

/** Whether `target` stays within `root` (case-insensitive on Windows). */
function isWithinRealRoot(root, target) {
  const left = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const right = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target)
  const rel = pathRelative(left, right)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep)
}

/**
 * Verify that every path segment inside `root` is a non-symlink regular path
 * and that realpath(target) never escapes realpath(root) (task 21 P1-1).
 */
async function isSafeNonSymlinkEntry(root, relative, io, rootRealRef) {
  const parts = relative.split('/')
  if (typeof io.lstat === 'function') {
    let cursor = root
    for (let index = 0; index < parts.length; index += 1) {
      cursor = join(cursor, parts[index])
      let info
      try {
        info = await io.lstat(cursor)
      } catch {
        return false
      }
      if (isRecord(info) && typeof info.isSymbolicLink === 'function' && info.isSymbolicLink() === true) {
        return false
      }
      if (index === parts.length - 1) {
        if (isRecord(info) && typeof info.isFile === 'function' && info.isFile() !== true) return false
      } else if (isRecord(info) && typeof info.isDirectory === 'function' && info.isDirectory() !== true) {
        return false
      }
    }
  } else if (typeof io.stat === 'function') {
    let info
    try {
      info = await io.stat(join(root, ...parts))
    } catch {
      return false
    }
    if (isRecord(info) && typeof info.isFile === 'function' && info.isFile() !== true) return false
  } else {
    return false
  }
  if (typeof io.realpath === 'function') {
    try {
      if (rootRealRef.value === undefined) rootRealRef.value = await io.realpath(root)
      const targetReal = await io.realpath(join(root, ...parts))
      if (!isWithinRealRoot(rootRealRef.value, targetReal)) return false
    } catch {
      // Custom test doubles may not back realpath; lstat already verified non-symlink.
    }
  }
  return true
}

/**
 * Breadth-first walk of one package root collecting candidate source files.
 * Test/fixture/front-end directories and files are skipped silently (never
 * counted as truncation), nested node_modules is never entered and symlinked
 * entries are never followed. Declared server entries are seeded first so a
 * file-count cap can never starve the real registration file. Stops after
 * maxFiles+1 candidates so a truncated scan is distinguishable from an
 * exact-cap scan.
 * @param {string} root @param {{ readdir: Function, stat?: Function, lstat?: Function, realpath?: Function }} io
 * @param {number} maxFiles @param {number} maxWalkEntries
 * @param {{ excludedPaths?: string[], priorityEntries?: string[] }} [hints]
 * @returns {Promise<{ files: string[], fileLimitHit: boolean, walkLimited: boolean, unreadableDirs: string[], rootUnreadable: boolean, dirs: string[] }>}
 */
async function collectSourceFiles(root, io, maxFiles, maxWalkEntries = STANDARD_SCAN_BUDGET.maxWalkEntries, hints = {}) {
  /** @type {string[]} */
  const files = []
  const seenFiles = new Set()
  /** @type {string[]} */
  const queue = ['']
  /** @type {string[]} */
  const dirs = []
  /** @type {string[]} */
  const unreadableDirs = []
  const excludedPaths = Array.isArray(hints?.excludedPaths) ? hints.excludedPaths : []
  const priorityEntries = Array.isArray(hints?.priorityEntries) ? hints.priorityEntries : []
  const rootRealRef = { value: undefined }
  let rootUnreadable = false
  let entriesSeen = 0
  let fileLimitHit = false
  let walkLimited = false
  // Seed declared server entries first (manifest main/exports + common entries)
  // once the root directory is proven readable; an unreadable root must never
  // be bypassed by priority seeding, and every segment is checked for symlinks.
  let prioritySeeded = false
  const seedPriorityEntries = async () => {
    if (prioritySeeded) return
    prioritySeeded = true
    for (const relative of priorityEntries) {
      const key = relativePathKey(relative)
      if (seenFiles.has(key)) continue
      if (!(await isSafeNonSymlinkEntry(root, relative, io, rootRealRef))) continue
      files.push(relative)
      seenFiles.add(key)
      if (files.length > maxFiles) {
        files.pop()
        seenFiles.delete(key)
        fileLimitHit = true
        break
      }
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const relativeDir = queue[cursor]
    dirs.push(relativeDir)
    const absoluteDir = relativeDir === '' ? root : join(root, ...relativeDir.split('/'))
    let entries
    try {
      entries = await io.readdir(absoluteDir, { withFileTypes: true })
    } catch {
      // The package root itself being unreadable is a read failure (incomplete),
      // never a silently empty package.
      if (relativeDir === '') rootUnreadable = true
      else unreadableDirs.push(relativeDir)
      continue
    }
    if (relativeDir === '') await seedPriorityEntries()
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (typeof entry?.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue
      const childRelative = relativeDir === '' ? entry.name : relativeDir + '/' + entry.name
      if (typeof entry?.isDirectory === 'function' && entry.isDirectory()) {
        const dirName = String(entry.name).toLowerCase()
        if (isExcludedDirectoryName(dirName, relativeDir)) continue
        if (isManifestPathExcluded(childRelative, excludedPaths)) continue
        entriesSeen += 1
        if (entriesSeen > maxWalkEntries) {
          walkLimited = true
          break
        }
        queue.push(childRelative)
        continue
      }
      if (typeof entry?.isFile !== 'function' || !entry.isFile()) continue
      if (isManifestPathExcluded(childRelative, excludedPaths)) continue
      if (isExcludedSourceFile(entry.name)) continue
      entriesSeen += 1
      if (entriesSeen > maxWalkEntries) {
        walkLimited = true
        break
      }
      if (!SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      const childKey = relativePathKey(childRelative)
      if (seenFiles.has(childKey)) continue
      if (files.length >= maxFiles) {
        fileLimitHit = true
        break
      }
      files.push(childRelative)
      seenFiles.add(childKey)
    }
    if (walkLimited || fileLimitHit) break
  }
  return { files, fileLimitHit, walkLimited, unreadableDirs, rootUnreadable, dirs }
}

/** Normalize one package directory into a stable package-scan cache key. */
function packageDirCacheKey(packageDir) {
  const absolute = resolve(packageDir)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Build the mtime/size fingerprint of one package scan: the package directory,
 * its package.json, every walked directory and every source file inspected.
 * Any change (or a null fact) makes the cached scan unusable, so the caller
 * rescans. A package with no readable package.json still gets its directory
 * mtime, which catches file additions/removals.
 * @param {string} packageDir
 * @param {{ stat: Function }} io
 * @param {unknown} rootStat
 * @param {string[]} relativeDirs
 * @param {{ path: string, kind: 'file', size: number, mtimeMs: number | null }[]} fileFacts
 * @returns {Promise<Array<{ path: string, kind: 'dir' | 'file', mtimeMs: number, size?: number }> | null>}
 */
async function buildScanFingerprint(packageDir, io, rootStat, relativeDirs, fileFacts) {
  const facts = []
  const rootMtime = mtimeOfStat(rootStat)
  if (rootMtime === null) return null
  facts.push({ path: packageDir, kind: 'dir', mtimeMs: rootMtime })
  const packageJsonPath = join(packageDir, 'package.json')
  try {
    const info = await io.stat(packageJsonPath)
    const mtimeMs = mtimeOfStat(info)
    const size = typeof info?.size === 'number' ? info.size : null
    if (mtimeMs === null || size === null) return null
    facts.push({ path: packageJsonPath, kind: 'file', mtimeMs, size })
  } catch {
    // Missing package.json is covered by the package directory mtime.
  }
  const seenDirs = new Set([packageDir])
  for (const relativeDir of relativeDirs) {
    if (relativeDir === '') continue
    const absoluteDir = join(packageDir, ...relativeDir.split('/'))
    if (seenDirs.has(absoluteDir)) continue
    seenDirs.add(absoluteDir)
    try {
      const mtimeMs = mtimeOfStat(await io.stat(absoluteDir))
      if (mtimeMs === null) return null
      facts.push({ path: absoluteDir, kind: 'dir', mtimeMs })
    } catch {
      return null
    }
  }
  for (const fact of fileFacts) {
    if (fact.mtimeMs === null) return null
    facts.push(fact)
  }
  return facts
}

/** Whether a stored fingerprint no longer matches the current filesystem facts. */
async function scanFingerprintChanged(io, fingerprint) {
  if (!Array.isArray(fingerprint)) return true
  for (const fact of fingerprint) {
    let info
    try {
      info = await io.stat(fact.path)
    } catch {
      return true
    }
    const mtimeMs = mtimeOfStat(info)
    if (mtimeMs === null || mtimeMs !== fact.mtimeMs) return true
    if (fact.kind === 'file') {
      if (typeof info.size !== 'number' || info.size !== fact.size) return true
    }
  }
  return false
}

/** LRU read of the bounded cross-request package scan cache. */
function crossRequestCacheGet(key) {
  const hit = CROSS_REQUEST_SCAN_CACHE.get(key)
  if (hit === undefined) return undefined
  CROSS_REQUEST_SCAN_CACHE.delete(key)
  CROSS_REQUEST_SCAN_CACHE.set(key, hit)
  return hit
}

/**
 * Estimated retained heap of one cached package scan. `bytesRead` alone badly
 * undercounts: every context keeps an equal-length maskedText plus decoded
 * literals and alias sets (task 21 P2-E).
 */
function scanCacheWeight(scan) {
  if (!isRecord(scan)) return 0
  let weight = 0
  if (Array.isArray(scan.contexts)) {
    for (const context of scan.contexts) {
      if (!isRecord(context)) continue
      if (typeof context.text === 'string') weight += context.text.length * 2
      if (context.literalsByValue instanceof Map) {
        for (const [value, rows] of context.literalsByValue.entries()) {
          if (typeof value === 'string') weight += value.length * 2
          if (Array.isArray(rows)) weight += rows.length * 24
        }
      }
      for (const key of ['exactAliases', 'heuristicAliases', 'aliases']) {
        if (context[key] instanceof Set) weight += context[key].size * 24
      }
    }
  }
  const sourceBytes = typeof scan.bytesRead === 'number' && Number.isFinite(scan.bytesRead) ? scan.bytesRead : 0
  // 1.25 safety factor for object/Map overhead not counted above; a single scan
  // larger than the whole cache budget is never retained (task 21 P2-B).
  return Math.ceil(Math.max(weight, sourceBytes) * 1.25)
}

/** Cache weight of one stored row, falling back to the scan estimate. */
function cacheEntryWeight(entry) {
  const weight = entry?.weight
  if (typeof weight === 'number' && Number.isFinite(weight) && weight > 0) return weight
  return scanCacheWeight(entry?.scan)
}

/** Total estimated cached heap currently held by CROSS_REQUEST_SCAN_CACHE. */
function cachedBytesTotal() {
  let total = 0
  for (const entry of CROSS_REQUEST_SCAN_CACHE.values()) total += cacheEntryWeight(entry)
  return total
}

/** LRU write of the bounded cross-request package scan cache (count + byte cap). */
function crossRequestCacheSet(key, value) {
  // Never retain a single scan that alone exceeds the whole cache budget.
  if (cacheEntryWeight(value) > MAX_CACHED_BYTES) return
  if (CROSS_REQUEST_SCAN_CACHE.has(key)) CROSS_REQUEST_SCAN_CACHE.delete(key)
  CROSS_REQUEST_SCAN_CACHE.set(key, value)
  let totalBytes = cachedBytesTotal()
  while (
    CROSS_REQUEST_SCAN_CACHE.size > MAX_CACHED_PACKAGES ||
    (CROSS_REQUEST_SCAN_CACHE.size > 1 && totalBytes > MAX_CACHED_BYTES)
  ) {
    const oldest = CROSS_REQUEST_SCAN_CACHE.keys().next().value
    if (oldest === undefined) break
    const evicted = CROSS_REQUEST_SCAN_CACHE.get(oldest)
    totalBytes -= cacheEntryWeight(evicted)
    CROSS_REQUEST_SCAN_CACHE.delete(oldest)
  }
}

/** Cache key of one package scan: the tier is part of the key. */
function scanCacheKey(tier, packageKey) {
  return tier + '\0' + packageKey
}

/**
 * Return candidate cached scans for one package from the widest tier (`max`)
 * down to `requestTier`, so a lower tier always prefers a fresh wider scan
 * and never gets stuck behind an earlier stale/truncated entry.
 */
function crossRequestCacheCandidates(packageKey, requestTier) {
  const requestRank = scanIntensityRank(requestTier)
  const candidates = []
  for (let index = SCAN_INTENSITY_ORDER.length - 1; index >= requestRank; index -= 1) {
    const tier = index === requestRank ? requestTier : SCAN_INTENSITY_ORDER[index]
    const hit = crossRequestCacheGet(scanCacheKey(tier, packageKey))
    if (hit !== undefined) candidates.push({ tier, entry: hit })
  }
  return candidates
}

/**
 * Store one cross-request scan under its tier key and evict lower/equal-tier
 * rows for the same package: a newer, wider scan supersedes them.
 */
function crossRequestCacheStore(packageKey, tier, value) {
  const rank = scanIntensityRank(tier)
  for (const key of [...CROSS_REQUEST_SCAN_CACHE.keys()]) {
    const separator = key.indexOf('\0')
    if (separator < 0) continue
    const keyTier = key.slice(0, separator)
    const keyPackage = key.slice(separator + 1)
    if (keyPackage !== packageKey) continue
    if (scanIntensityRank(keyTier) <= rank) CROSS_REQUEST_SCAN_CACHE.delete(key)
  }
  crossRequestCacheSet(scanCacheKey(tier, packageKey), value)
}

/** Call-local scan cache lookup with the same higher-tier reuse rule. */
function callCacheLookup(cache, packageKey, requestTier) {
  const requestRank = scanIntensityRank(requestTier)
  for (let index = requestRank; index < SCAN_INTENSITY_ORDER.length; index += 1) {
    const tier = index === requestRank ? requestTier : SCAN_INTENSITY_ORDER[index]
    const hit = cache.get(scanCacheKey(tier, packageKey))
    if (hit !== undefined) return { tier, scan: hit }
  }
  return undefined
}

/** Call-local scan cache store: wider scans supersede lower-tier rows. */
function callCacheStore(cache, packageKey, tier, scan) {
  const rank = scanIntensityRank(tier)
  for (const key of [...cache.keys()]) {
    const separator = key.indexOf('\0')
    if (separator < 0) continue
    const keyTier = key.slice(0, separator)
    const keyPackage = key.slice(separator + 1)
    if (keyPackage !== packageKey) continue
    if (scanIntensityRank(keyTier) <= rank) cache.delete(key)
  }
  cache.set(scanCacheKey(tier, packageKey), scan)
}

/** Drop every cached cross-request package scan (tests and manual reset). */
export function clearPackageScanCache() {
  CROSS_REQUEST_SCAN_CACHE.clear()
}

/**
 * Scan one installed package once: bounded file walk, per-file registration
 * contexts, byte/truncation/read-failure facts, the dynamic-registration flag,
 * the scan mode and the warnings this package caused.
 *
 * The budget is one of the six scan-intensity tiers (light / standard / plus /
 * deep / ultra / max, see SCAN_INTENSITY_TIERS) or the deep-or-wider budget used
 * for an explicitly targeted deepScanEntryId. Oversized single files and remaining
 * byte-budget overflows skip that file and continue scanning; deep-mode scans
 * yield the event loop every 10 files.
 * @param {string} packageDir
 * @param {{ readFile: Function, readdir: Function, stat: Function }} io
 * @param {string} pluginName
 * @param {boolean} wantFingerprint whether to collect the mtime/size cache facts
 * @param {{ mode: 'standard' | 'deep', intensity?: 'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max', maxFiles: number, maxBytes: number, maxWalkEntries: number, maxSingleFileBytes: number, timeBudgetMs: number }} [budget]
 * @returns {Promise<{
 *   rootExists: boolean,
 *   contexts: any[],
 *   filesRead: number,
 *   bytesRead: number,
 *   truncated: boolean,
 *   incomplete: boolean,
 *   scanMode: 'standard' | 'deep',
 *   hasDynamicRegistration: boolean,
 *   warnings: string[],
 *   fingerprint: Array<{ path: string, kind: 'dir' | 'file', mtimeMs: number, size?: number }> | null,
 * }>}
 */
async function scanPackageSources(packageDir, io, pluginName, wantFingerprint, budget = STANDARD_SCAN_BUDGET) {
  const warnings = []
  let rootStat
  try {
    rootStat = await io.stat(packageDir)
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined
    if (code === undefined || code === 'ENOENT' || code === 'ENOTDIR') {
      // Not installed under this profile: a patch-only row has no scan target.
      return {
        rootExists: false,
        contexts: [],
        filesRead: 0,
        bytesRead: 0,
        truncated: false,
        incomplete: false,
        scanMode: budget.mode,
        hasDynamicRegistration: false,
        warnings,
        fingerprint: null,
      }
    }
    // A permission/IO failure is not "not installed": report it honestly.
    warnings.push('插件 ' + pluginName + ' 目录状态读取失败：' + String(error?.message ?? error))
    return {
      rootExists: true,
      contexts: [],
      filesRead: 0,
      bytesRead: 0,
      truncated: false,
      incomplete: true,
      scanMode: budget.mode,
      hasDynamicRegistration: false,
      warnings,
      fingerprint: null,
    }
  }
  let walk
  try {
    const hints = await readPackageScanHints(packageDir, io)
    walk = await collectSourceFiles(packageDir, io, budget.maxFiles, budget.maxWalkEntries, hints)
  } catch (error) {
    warnings.push('扫描插件 ' + pluginName + ' 失败：' + String(error?.message ?? error))
    return {
      rootExists: true,
      contexts: [],
      filesRead: 0,
      bytesRead: 0,
      truncated: false,
      incomplete: true,
      scanMode: budget.mode,
      hasDynamicRegistration: false,
      warnings,
      fingerprint: null,
    }
  }
  let incomplete = false
  const walkTruncated = walk.fileLimitHit || walk.walkLimited
  if (walk.rootUnreadable) {
    incomplete = true
    warnings.push('插件 ' + pluginName + ' 的源码根目录不可读，已跳过扫描')
  }
  if (walk.unreadableDirs.length > 0) {
    incomplete = true
    warnings.push('插件 ' + pluginName + ' 有 ' + walk.unreadableDirs.length + ' 个子目录不可读，已跳过')
  }
  if (walk.fileLimitHit) warnings.push('插件 ' + pluginName + ' 源文件超过 ' + budget.maxFiles + ' 个，仅扫描前 ' + budget.maxFiles + ' 个')
  if (walk.walkLimited) warnings.push('插件 ' + pluginName + ' 目录项超过 ' + budget.maxWalkEntries + ' 个，扫描已截断')
  const contexts = []
  const fileFacts = []
  let filesRead = 0
  let bytesRead = 0
  let singleFileSkipped = false
  let totalByteLimited = false
  let timeLimited = false
  let hasDynamicRegistration = false
  const scanStartedAt = Date.now()
  let filesProcessed = 0
  for (const relativeFile of walk.files) {
    if (filesProcessed > 0 && filesProcessed % DEEP_SCAN_YIELD_EVERY === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    filesProcessed += 1
    if (budget.timeBudgetMs > 0 && Date.now() - scanStartedAt >= budget.timeBudgetMs) {
      timeLimited = true
      warnings.push('插件 ' + pluginName + ' 扫描超过 ' + budget.timeBudgetMs + ' ms 耗时预算，扫描已截断')
      break
    }
    const absoluteFile = join(packageDir, ...relativeFile.split('/'))
    let info
    try {
      info = await fileInfo(io, absoluteFile)
    } catch (error) {
      incomplete = true
      warnings.push('读取 ' + pluginName + '/' + relativeFile + ' 大小失败：' + String(error?.message ?? error))
      continue
    }
    if (wantFingerprint) fileFacts.push({ path: absoluteFile, kind: 'file', size: info.size, mtimeMs: info.mtimeMs })
    if (budget.maxSingleFileBytes > 0 && info.size > budget.maxSingleFileBytes) {
      // Skip the giant artifact but keep walking: a later small file may hold the
      // real registration, so this must never break the whole package scan.
      singleFileSkipped = true
      warnings.push('插件 ' + pluginName + '/' + relativeFile + ' 单文件超过 ' + formatMegabytes(budget.maxSingleFileBytes) + '，已跳过该文件继续扫描')
      continue
    }
    if (bytesRead + info.size > budget.maxBytes) {
      totalByteLimited = true
      warnings.push('插件 ' + pluginName + '/' + relativeFile + ' 超过剩余源码字节预算，已跳过该文件继续扫描')
      continue
    }
    let text
    try {
      text = await readText(io, absoluteFile)
    } catch (error) {
      incomplete = true
      warnings.push('读取 ' + pluginName + '/' + relativeFile + ' 失败：' + String(error?.message ?? error))
      continue
    }
    bytesRead += info.size
    filesRead += 1
    let context
    try {
      context = registrationContext(text)
    } catch (error) {
      incomplete = true
      warnings.push('解析 ' + pluginName + '/' + relativeFile + ' 失败：' + String(error?.message ?? error))
      continue
    }
    if (context.hasDynamicRegistration === true) hasDynamicRegistration = true
    contexts.push(context)
  }
  const byteLimited = singleFileSkipped || totalByteLimited
  if (totalByteLimited) warnings.push('插件 ' + pluginName + ' 源码超过 ' + formatMegabytes(budget.maxBytes) + '，扫描已截断')
  let fingerprint = null
  if (wantFingerprint) fingerprint = await buildScanFingerprint(packageDir, io, rootStat, walk.dirs, fileFacts)
  // A plugin is truncated once even when both the walk/file cap and the byte
  // cap trip in the same scan (A3): never double-count one truncated plugin.
  return {
    rootExists: true,
    contexts,
    filesRead,
    bytesRead,
    truncated: walkTruncated || byteLimited || timeLimited,
    timeLimited,
    incomplete,
    scanMode: budget.mode,
    hasDynamicRegistration,
    warnings,
    fingerprint,
  }
}

/**
 * Normalize the plugin rows of the static fallback scan: only enabled,
 * manageable, non-sleeping, non-protected, non-user-protected,
 * non-installation-bundle plugins with a safe package name are considered.
 * @param {unknown} plugins
 * @returns {{ entryId: string, name: string, segments: string[] }[]}
 */
function staticToolPluginsOf(plugins) {
  const out = []
  if (!Array.isArray(plugins)) return out
  const seen = new Set()
  for (const row of plugins) {
    if (!isRecord(row)) continue
    if (row.enabled !== true) continue
    if (row.status === 'sleeping') continue
    if (row.protected === true || row.declaredProtected === true) continue
    if (row.userProtected === true) continue
    if (row.installationBundle === true) continue
    if (row.unresolvedName === true) continue
    if (typeof row.protectReason === 'string' && row.protectReason.trim() !== '') continue
    const name = textOf(row.name)
    const entryId = textOf(row.entryId) || textOf(row.id) || name
    if (name === '' && entryId === '') continue
    const key = entryId === '' ? name : entryId
    if (name === 'dsh-plugin-slim' || key === 'dsh-plugin-slim' || key === 'plugin-slim') continue
    const lowerName = name.toLowerCase()
    if (lowerName.startsWith('cordis:') || key.toLowerCase().startsWith('cordis:')) continue
    if (seen.has(key)) continue
    const segments = packageSegments(name === '' ? key : name)
    if (segments === null) continue
    seen.add(key)
    out.push({ entryId: key, name: name === '' ? key : name, segments })
  }
  return out
}

/** Skip ASCII whitespace inside a bounded masked-source window. */
function skipStaticWhitespace(text, index, limit) {
  let cursor = index
  while (cursor < limit && isWhitespaceChar(text[cursor])) cursor += 1
  return cursor
}

/**
 * Skip one value expression in masked source until its top-level comma or the
 * closing brace of the containing object literal. Strings/templates are
 * already masked (delimiters kept) and are skipped without decoding.
 */
function skipStaticValueExpression(text, start, limit) {
  let index = start
  let braceDepth = 0
  let bracketDepth = 0
  let parenDepth = 0
  while (index < limit) {
    const char = text[index]
    if (char === "'" || char === '"') {
      index = skipMaskedString(text, index)
      if (index > limit) return limit
      continue
    }
    if (char === BACKTICK) {
      index = skipMaskedTemplate(text, index)
      if (index > limit) return limit
      continue
    }
    if (char === '{') {
      braceDepth += 1
      index += 1
      continue
    }
    if (char === '}') {
      if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) return index
      if (braceDepth > 0) braceDepth -= 1
      index += 1
      continue
    }
    if (char === '[') {
      bracketDepth += 1
      index += 1
      continue
    }
    if (char === ']') {
      if (bracketDepth > 0) bracketDepth -= 1
      index += 1
      continue
    }
    if (char === '(') {
      parenDepth += 1
      index += 1
      continue
    }
    if (char === ')') {
      if (parenDepth > 0) parenDepth -= 1
      index += 1
      continue
    }
    if (char === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) return index
    index += 1
  }
  return limit
}

/** Read one statically decodable string literal at the current value position. */
function readStaticStringAt(text, literalAtStart, index, limit) {
  const cursor = skipStaticWhitespace(text, index, limit)
  if (cursor >= limit) return null
  const literal = literalAtStart.get(cursor)
  if (literal === undefined || typeof literal.value !== 'string') return null
  return literal.value
}

/** Read a literal `true` / `false` token at the current value position. */
function readStaticBooleanAt(text, index, limit) {
  const cursor = skipStaticWhitespace(text, index, limit)
  if (cursor >= limit) return undefined
  for (const [word, value] of [
    ['true', true],
    ['false', false],
  ]) {
    if (!text.startsWith(word, cursor)) continue
    const after = cursor + word.length
    if (after >= limit || !isIdentifierPartChar(text[after])) return value
  }
  return undefined
}

/**
 * Conservatively measure the source character span of one object-literal
 * parameter block. Masked text keeps the original length (only content is
 * blanked), so the span is a safe static upper-bound-of-shape estimate.
 */
function measureStaticBlockChars(text, index, limit) {
  const cursor = skipStaticWhitespace(text, index, limit)
  if (cursor >= limit) return 0
  const end = skipStaticValueExpression(text, cursor, limit)
  return Math.max(0, end - cursor)
}

/**
 * Parse one object-literal tool definition at `objectStart` (masked source).
 * Only top-level literal fields `name`, `description`, `deferLoading` and the
 * conservative character length of `parameters` / `inputSchema` are read.
 * @returns {{ name: string, description: string, deferLoading: boolean, estimatedParametersChars: number } | null}
 */
function parseStaticToolObject(text, objectStart, limit, literalAtStart) {
  const fields = {
    name: '',
    description: '',
    deferLoading: false,
    estimatedParametersChars: 0,
  }
  let index = objectStart + 1
  let steps = 0
  const maxSteps = limit - objectStart + 16
  while (index < limit && steps < maxSteps) {
    steps += 1
    index = skipStaticWhitespace(text, index, limit)
    if (index >= limit) break
    const char = text[index]
    if (char === ',') {
      index += 1
      continue
    }
    if (char === '}') break
    if (char === '.') {
      if (text.startsWith('...', index)) {
        index = skipStaticValueExpression(text, index + 3, limit)
        continue
      }
      index += 1
      continue
    }
    let key = ''
    let afterKey = index
    if (char === "'" || char === '"' || char === BACKTICK) {
      const literal = literalAtStart.get(index)
      const end = char === BACKTICK ? skipMaskedTemplate(text, index) : skipMaskedString(text, index)
      if (literal === undefined || typeof literal.value !== 'string') {
        index = end
        continue
      }
      key = literal.value
      afterKey = end
    } else if (isIdentifierStartChar(char)) {
      let cursor = index + 1
      while (cursor < limit && isIdentifierPartChar(text[cursor])) cursor += 1
      key = text.slice(index, cursor)
      afterKey = cursor
    } else {
      // Unexpected token inside the object body: skip to the next delimiter.
      const next = skipStaticValueExpression(text, index + 1, limit)
      if (next <= index) index += 1
      else index = next
      continue
    }
    index = skipStaticWhitespace(text, afterKey, limit)
    if (index >= limit) break
    if (text[index] !== ':') {
      // Shorthand property / method: skip to the next delimiter.
      index = skipStaticValueExpression(text, index, limit)
      continue
    }
    index = skipStaticWhitespace(text, index + 1, limit)
    if (index >= limit) break
    if (key === 'name') {
      const value = readStaticStringAt(text, literalAtStart, index, limit)
      if (value !== null && textOf(value) !== '') fields.name = textOf(value)
    } else if (key === 'description') {
      const value = readStaticStringAt(text, literalAtStart, index, limit)
      if (value !== null) fields.description = value
    } else if (key === 'deferLoading') {
      const value = readStaticBooleanAt(text, index, limit)
      if (typeof value === 'boolean') fields.deferLoading = value
    } else if (key === 'parameters' || key === 'inputSchema') {
      const chars = measureStaticBlockChars(text, index, limit)
      if (chars > fields.estimatedParametersChars) fields.estimatedParametersChars = chars
    }
    const end = skipStaticValueExpression(text, index, limit)
    if (end <= index) {
      if (text[index] === '}') break
      index += 1
    } else {
      index = end
    }
  }
  if (fields.name === '') return null
  return fields
}

/**
 * Extract explicit static tool registrations from one already lexed file
 * context: only `tools.register({ ... })`, `defineTool({ ... })` and
 * `registerTool({ ... })` with a direct object-literal argument are matched.
 * @param {{ maskedText: string, literalsByValue: Map<string, Array<{ start: number, end: number }>> }} context
 * @param {number} remaining
 * @returns {{ name: string, description: string, deferLoading: boolean, estimatedParametersChars: number }[]}
 */
function extractStaticToolsFromContext(context, remaining) {
  const out = []
  if (remaining <= 0) return out
  const text = typeof context.text === 'string' ? context.text : context.maskedText
  if (typeof text !== 'string' || text === '') return out
  const literalAtStart = new Map()
  for (const [value, occurrences] of context.literalsByValue.entries()) {
    for (const occurrence of occurrences) {
      if (!isRecord(occurrence) || typeof occurrence.start !== 'number') continue
      if (!literalAtStart.has(occurrence.start)) literalAtStart.set(occurrence.start, { value })
    }
  }
  scanAnchorCalls(text, new Set(['defineTool', 'registerTool']), (argumentStart) => {
    if (out.length >= remaining) return false
    const limit = Math.min(text.length, argumentStart + MAX_STATIC_OBJECT_SCAN_CHARS)
    const start = skipStaticWhitespace(text, argumentStart, limit)
    if (start >= limit || text[start] !== '{') return true
    let fields = null
    try {
      fields = parseStaticToolObject(text, start, limit, literalAtStart)
    } catch {
      fields = null
    }
    if (fields !== null) {
      out.push({
        name: fields.name,
        description: fields.description,
        deferLoading: fields.deferLoading === true,
        estimatedParametersChars: Math.max(0, Math.round(fields.estimatedParametersChars)),
      })
    }
    return true
  })
  return out
}

/**
 * Read-only static tool estimate used only when the live host tools service is
 * degraded and returned zero tools (task 20 A1).
 *
 * Security contract: zero execution, never imports scanned packages, never
 * follows symlinks inside a package, uses the requested scanIntensity tier budget
 * (default standard: 500 files / 6 MB / 1.5 MB per file / 10000 walked entries)
 * and the single-pass lexer, and skips
 * sleeping / protected / user-protected / installation-bundle / disabled
 * plugins. Each returned row is explicitly marked `staticEstimated: true`; the
 * consumer must never present it as a runtime measurement.
 *
 * @param {{
 *   plugins?: unknown,
 *   profilePath?: string,
 *   io?: { readFile?: Function, readdir?: Function, stat?: Function },
 *   scanIntensity?: 'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max',
 * }} [input]
 * @returns {Promise<Array<{
 *   name: string,
 *   description: string,
 *   owner: string,
 *   deferLoading: boolean,
 *   staticEstimated: true,
 *   estimatedParametersChars: number,
 * }>>}
 */
export async function extractStaticToolsForPlugins(input = {}) {
  const options = isRecord(input) ? input : {}
  const injectedIo = isRecord(options.io) ? options.io : null
  const io = resolveIo(injectedIo)
  const profilePath = typeof options.profilePath === 'string' ? options.profilePath.trim() : ''
  if (profilePath === '') return []
  const plugins = staticToolPluginsOf(options.plugins)
  if (plugins.length === 0) return []
  const results = []
  const seen = new Set()
  const scanCache = new Map()
  // Static fallback follows the selected scan tier (default standard) instead
  // of silently using standard caps under deep/max (task 21 P2-G).
  const staticBudget = scanBudgetFor(normalizeScanIntensity(options.scanIntensity), false)
  for (const plugin of plugins) {
    const packageDir = join(profilePath, 'node_modules', ...plugin.segments)
    const cacheKey = packageDirCacheKey(packageDir)
    let scan = scanCache.get(cacheKey)
    if (scan === undefined) {
      try {
        scan = await scanPackageSources(packageDir, io, plugin.name, false, staticBudget)
      } catch {
        scan = null
      }
      scanCache.set(cacheKey, scan)
    }
    if (!isRecord(scan) || scan.rootExists !== true) continue
    let addedForPlugin = 0
    for (const context of Array.isArray(scan.contexts) ? scan.contexts : []) {
      if (addedForPlugin >= MAX_STATIC_TOOLS_PER_PLUGIN) break
      let found = []
      try {
        found = extractStaticToolsFromContext(context, MAX_STATIC_TOOLS_PER_PLUGIN - addedForPlugin)
      } catch {
        found = []
      }
      for (const tool of found) {
        const key = plugin.entryId + '\u0000' + tool.name
        if (seen.has(key)) continue
        seen.add(key)
        results.push({
          name: tool.name,
          description: tool.description,
          owner: plugin.entryId,
          deferLoading: tool.deferLoading === true,
          staticEstimated: true,
          estimatedParametersChars: tool.estimatedParametersChars,
        })
        addedForPlugin += 1
        if (addedForPlugin >= MAX_STATIC_TOOLS_PER_PLUGIN) break
      }
    }
  }
  return results
}

/**
 * Normalize the optional deep-scan target list into one Set of entry ids. Only
 * these plugins get the deep budget; a bare string counts as one id and any
 * non-string / blank row is ignored (the list is caller input, never trusted).
 * @param {unknown} value
 * @returns {Set<string>}
 */
function normalizeDeepScanEntryIds(value) {
  const ids = new Set()
  if (value === undefined || value === null) return ids
  if (typeof value === 'string') {
    const single = value.trim()
    if (single !== '') ids.add(single)
    return ids
  }
  let iterable = false
  try {
    iterable = typeof value[Symbol.iterator] === 'function'
  } catch {
    iterable = false
  }
  if (!iterable) return ids
  try {
    for (const row of value) {
      if (typeof row !== 'string') continue
      const id = row.trim()
      if (id !== '') ids.add(id)
    }
  } catch {
    // A throwing iterable degrades to whatever ids were safely collected.
  }
  return ids
}

/**
 * Attribute registered tools to installed plugins through a bounded static scan.
 *
 * @param {{
 *   tools?: unknown,
 *   plugins?: unknown,
 *   profilePath?: string,
 *   io?: { readFile?: Function, readdir?: Function, stat?: Function },
 *   deepScanEntryIds?: Iterable<string> | string[],
 *   deepScanIntensity?: 'deep' | 'max',
 *   scanIntensity?: 'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max',
 * }} [input]
 * @returns {Promise<{
 *   tools: ToolRecord[],
 *   byTool: Map<string, string[]>,
 *   byPlugin: Map<string, ToolRecord[]>,
 *   byPluginMeta: Map<string, { truncated: boolean, incomplete: boolean, scanMode: 'standard' | 'deep', hasDynamicRegistration: boolean }>,
 *   unattributed: ToolRecord[],
 *   warnings: string[],
 *   stats: { pluginsScanned: number, filesRead: number, bytesRead: number, truncatedPlugins: number, incompletePlugins: number },
 * }>}
 */
export async function attributeTools(input = {}) {
  const options = isRecord(input) ? input : {}
  const injectedIo = isRecord(options.io) ? options.io : null
  const io = resolveIo(injectedIo)
  // Cross-request caching is only safe on the real default filesystem: an
  // injected io test double must always scan afresh, and cannot supply mtimes.
  const useCrossRequestCache = injectedIo === null
  /** @type {string[]} */
  const warnings = []
  const tools = normalizeTools(options.tools, warnings)
  const plugins = normalizePlugins(options.plugins, warnings)
  const profilePath = typeof options.profilePath === 'string' ? options.profilePath : ''
  const deepScanEntryIds = normalizeDeepScanEntryIds(options.deepScanEntryIds)
  const scanIntensity = normalizeScanIntensity(options.scanIntensity)
  const mainBudget = scanBudgetFor(scanIntensity, false)
  // Targeted deep-scan entries may explicitly request 'deep' or 'max' without
  // upgrading the main scanIntensity of unrelated plugins (task 21 P1-4). The
  // target budget is never narrower than the main tier: a deep scan under
  // ultra/max keeps at least that main budget, so a '深度扫描' can never
  // downgrade an already wider report (6-tier ladder follow-up).
  const explicitDeepTier =
    options.deepScanIntensity === 'max' ? 'max' : options.deepScanIntensity === 'deep' ? 'deep' : null
  const requestedDeepTier = explicitDeepTier ?? 'deep'
  const deepTier = scanIntensityRank(scanIntensity) > scanIntensityRank(requestedDeepTier) ? scanIntensity : requestedDeepTier
  const deepBudget = scanBudgetFor(deepTier, true)

  /** @type {Map<string, string[]>} */
  const byTool = new Map()
  /** @type {Map<string, ToolRecord[]>} */
  const byPlugin = new Map()
  /** @type {Map<string, { truncated: boolean, incomplete: boolean, scanMode: 'standard' | 'deep', hasDynamicRegistration: boolean }>} */
  const byPluginMeta = new Map()
  const stats = { pluginsScanned: 0, filesRead: 0, bytesRead: 0, truncatedPlugins: 0, incompletePlugins: 0 }
  /** Call-local package scan cache; never shared across attributeTools calls. */
  const packageScanCache = new Map()
  /** Packages whose scan facts were already accounted in this call. */
  const accountedPackages = new Set()

  const pluginByName = new Map()
  for (const plugin of plugins) {
    byPlugin.set(plugin.key, [])
    byPluginMeta.set(plugin.key, { truncated: false, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false, scanTier: 'standard' })
    pluginByName.set(plugin.key, plugin)
    pluginByName.set(plugin.name, plugin)
  }

  /**
   * Load one package scan through the call-local and (optionally) cross-request
   * caches. Budget selection is strictly per target entryId: targeted plugins
   * use at least the deep tier and never less than the main tier (ultra/max
   * keep their own budget), every other plugin uses the caller's scanIntensity
   * tier.
   */
  const loadPackageScan = async (plugin) => {
    const packageDir = join(profilePath, 'node_modules', ...plugin.segments)
    const packageKey = packageDirCacheKey(packageDir)
    const targeted = deepScanEntryIds.has(plugin.key)
    const requestTier = targeted ? deepTier : scanIntensity
    const requestMode = targeted ? 'deep' : 'standard'
    const budget = targeted ? deepBudget : mainBudget
    const cachedCall = callCacheLookup(packageScanCache, packageKey, requestTier)
    if (cachedCall !== undefined) {
      // A regular request reuses whatever this call already scanned (including
      // a wider tier); a deep request may only reuse a complete deep-mode scan.
      const callCached = cachedCall.scan
      if (requestMode !== 'deep' || (callCached.scanMode === 'deep' && callCached.incomplete !== true)) {
        return { scan: callCached, tier: cachedCall.tier }
      }
    }
    let scan
    let usedTier = requestTier
    if (useCrossRequestCache) {
      const candidates = crossRequestCacheCandidates(packageKey, requestTier)
      for (const cached of candidates) {
        // Lower tiers may reuse a fresh wider scan (preferring widest first).
        // A targeted deep request only accepts a complete deep-mode scan; an
        // incomplete/time-limited cached scan is never reused.
        const reusable =
          cached.entry.scan.incomplete !== true &&
          cached.entry.scan.timeLimited !== true &&
          (requestMode !== 'deep' || cached.entry.scan.scanMode === 'deep')
        if (!reusable) continue
        if (!(await scanFingerprintChanged(io, cached.entry.fingerprint))) {
          scan = cached.entry.scan
          usedTier = cached.tier
          break
        }
      }
    }
    if (scan === undefined) {
      scan = await scanPackageSources(packageDir, io, plugin.name, useCrossRequestCache, budget)
      // Never cache transient IO failures or time-budget aborts (P1-5).
      if (
        useCrossRequestCache &&
        scan.rootExists &&
        scan.incomplete !== true &&
        scan.timeLimited !== true &&
        Array.isArray(scan.fingerprint)
      ) {
        crossRequestCacheStore(packageKey, requestTier, { scan, fingerprint: scan.fingerprint, weight: scanCacheWeight(scan) })
      }
    }
    // Store under the tier that actually produced/reused the scan: storing a
    // reused max/deep scan under a lower request tier would misreport the
    // scanTier of another plugin sharing the same package (task 21 P2-C).
    callCacheStore(packageScanCache, packageKey, usedTier, scan)
    return { scan, tier: usedTier }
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
      const loadedScan = await loadPackageScan(plugin)
      const scan = loadedScan.scan
      const meta = byPluginMeta.get(plugin.key)
      if (scan.rootExists && meta !== undefined) {
        meta.truncated = scan.truncated === true
        meta.incomplete = scan.incomplete === true
        meta.scanMode = scan.scanMode === 'deep' ? 'deep' : 'standard'
        meta.scanTier = loadedScan.tier
        meta.hasDynamicRegistration = scan.hasDynamicRegistration === true
      }
      const packageDir = join(profilePath, 'node_modules', ...plugin.segments)
      const cacheKey = packageDirCacheKey(packageDir)
      if (!accountedPackages.has(cacheKey)) {
        accountedPackages.add(cacheKey)
        if (scan.rootExists) {
          // Package-level scan facts are accounted once per package, not once per
          // loader entry: several entries may resolve to the same packageDir.
          stats.pluginsScanned += 1
          stats.filesRead += scan.filesRead
          stats.bytesRead += scan.bytesRead
          if (scan.truncated) stats.truncatedPlugins += 1
          if (scan.incomplete) stats.incompletePlugins += 1
        }
        if (Array.isArray(scan.warnings) && scan.warnings.length > 0) warnings.push(...scan.warnings)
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
  return { tools, byTool, byPlugin, byPluginMeta, unattributed, warnings: finalizeWarnings(warnings), stats }
}
