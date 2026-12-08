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
 * - every plugin scan uses a budget: the standard budget (200 source files, 1 MB
 *   of source text, 5000 walked directory entries) by default, and the deep
 *   budget (2000 files, 16 MB, 20000 entries, a 2 MB single-file skip guard and
 *   a 3 s soft time budget) only for the entryIds a caller explicitly targets;
 *   truncation and read failures are reported separately through stats/warnings
 *   (truncatedPlugins vs incompletePlugins);
 * - one single-pass lexer masks comments and string/template literal content so
 *   prose or data can never look like a registration call, and records every
 *   plain string literal by decoded value for O(1) tool-name matching;
 * - registration anchors are split by evidence strength: defineTool /
 *   registerTool / tools.register (and direct assignments of those) stay exact,
 *   while bare register(...) and non-tools-prefixed method assignments only
 *   support heuristic confidence;
 * - an unreadable directory/file degrades to a bounded, deduplicated warning
 *   instead of throwing; such a package is flagged incomplete;
 * - a default-filesystem, bounded (256 package) mtime/size cache reuses scans
 *   across requests; any injected io test double always scans afresh.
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

/**
 * Standard per-plugin scan caps (handoff spec 4.1.1). The default budget for
 * every plugin that was not explicitly targeted by a deep-scan request.
 */
const STANDARD_SCAN_BUDGET = Object.freeze({
  mode: 'standard',
  maxFiles: 200,
  maxBytes: 1024 * 1024,
  maxWalkEntries: 5000,
  maxSingleFileBytes: 0,
  timeBudgetMs: 0,
})

/**
 * Deep single-plugin scan caps (task 9 A1). Only used for the entryIds carried
 * by `deepScanEntryIds`; every other plugin keeps the standard budget above.
 * A giant single file is skipped (not `break`ed) so later small files that may
 * hold real registrations are still scanned; the soft time budget and the
 * per-10-file event-loop yield keep one deep scan from freezing the host.
 */
const DEEP_MAX_SCAN_FILES = 2000
const DEEP_MAX_SCAN_BYTES = 16 * 1024 * 1024
const DEEP_MAX_WALK_ENTRIES = 20000
const DEEP_MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024
const DEEP_SCAN_TIME_BUDGET_MS = 3000
const DEEP_SCAN_BUDGET = Object.freeze({
  mode: 'deep',
  maxFiles: DEEP_MAX_SCAN_FILES,
  maxBytes: DEEP_MAX_SCAN_BYTES,
  maxWalkEntries: DEEP_MAX_WALK_ENTRIES,
  maxSingleFileBytes: DEEP_MAX_SINGLE_FILE_BYTES,
  timeBudgetMs: DEEP_SCAN_TIME_BUDGET_MS,
})

/** Deep mode yields the event loop after this many processed files. */
const DEEP_SCAN_YIELD_EVERY = 10

/** Human-readable MB figure used by the budget warnings. @param {number} bytes */
function formatMegabytes(bytes) {
  const megabytes = bytes / (1024 * 1024)
  return (Number.isInteger(megabytes) ? String(megabytes) : megabytes.toFixed(1)) + ' MB'
}

/** Cross-request package scan cache bound (M3). */
const MAX_CACHED_PACKAGES = 256

/** How far the lexer looks into one registration call's arguments (bounded). */
const MAX_ARGUMENT_SCAN = 4000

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

/** Bounded cross-request scan cache; only used with the real default filesystem. */
const CROSS_REQUEST_SCAN_CACHE = new Map()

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
      if (visit(after + 1) === false) return
    }
    index = cursor > index ? cursor : index + 1
  }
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
 * register assignments and local functions/arrows whose bounded body window
 * calls an anchor (they only support heuristic confidence).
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
    definitions.push({ name: match[1], bodyStart: match.index + match[0].length })
  }
  FUNCTION_DEFINITION_PATTERN.lastIndex = 0
  while ((match = FUNCTION_DEFINITION_PATTERN.exec(text)) !== null) {
    definitions.push({ name: match[1], bodyStart: match.index + match[0].length })
  }
  // Inference only widens the known call set; every newly traced name is kept in
  // heuristicAliases, so matching through it can never claim 'exact'.
  const aliases = new Set([...exactAliases, ...heuristicAliases])
  for (let pass = 0; pass < ALIAS_MAX_PASSES; pass += 1) {
    let added = false
    for (const definition of definitions) {
      if (aliases.has(definition.name)) continue
      const body = text.slice(definition.bodyStart, definition.bodyStart + ALIAS_BODY_WINDOW)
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
  let depth = 0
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
    if (char === '{') {
      depth += 1
      cursor += 1
      continue
    }
    if (char === '}') {
      depth -= 1
      cursor += 1
      if (depth <= 0) return false
      continue
    }
    if (depth === 1 && isNameKeyAt(text, cursor)) {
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

/**
 * Breadth-first walk of one package root collecting candidate source files.
 * Test/fixture directories and files are skipped, nested node_modules is never
 * entered and symlinked entries are never followed. Stops after maxFiles+1
 * candidates so a truncated scan is distinguishable from an exact-cap scan.
 * @param {string} root @param {{ readdir: Function }} io @param {number} maxFiles @param {number} maxWalkEntries
 * @returns {Promise<{ files: string[], fileLimitHit: boolean, walkLimited: boolean, unreadableDirs: string[], rootUnreadable: boolean, dirs: string[] }>}
 */
async function collectSourceFiles(root, io, maxFiles, maxWalkEntries = STANDARD_SCAN_BUDGET.maxWalkEntries) {
  /** @type {string[]} */
  const files = []
  /** @type {string[]} */
  const queue = ['']
  /** @type {string[]} */
  const dirs = []
  /** @type {string[]} */
  const unreadableDirs = []
  let rootUnreadable = false
  let entriesSeen = 0
  let fileLimitHit = false
  let walkLimited = false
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
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      entriesSeen += 1
      if (entriesSeen > maxWalkEntries) {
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

/** LRU write of the bounded cross-request package scan cache. */
function crossRequestCacheSet(key, value) {
  if (CROSS_REQUEST_SCAN_CACHE.has(key)) CROSS_REQUEST_SCAN_CACHE.delete(key)
  CROSS_REQUEST_SCAN_CACHE.set(key, value)
  while (CROSS_REQUEST_SCAN_CACHE.size > MAX_CACHED_PACKAGES) {
    const oldest = CROSS_REQUEST_SCAN_CACHE.keys().next().value
    if (oldest === undefined) break
    CROSS_REQUEST_SCAN_CACHE.delete(oldest)
  }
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
 * The budget decides the caps: the standard budget keeps the historic 200
 * files / 1 MB / 5000 entries behaviour, while the deep budget (only for an
 * explicitly targeted entryId) raises them to 2000 files / 16 MB / 20000
 * entries, skips any single file over 2 MB instead of breaking, stops after a
 * 3 s soft time budget and yields the event loop every 10 files.
 * @param {string} packageDir
 * @param {{ readFile: Function, readdir: Function, stat: Function }} io
 * @param {string} pluginName
 * @param {boolean} wantFingerprint whether to collect the mtime/size cache facts
 * @param {{ mode: 'standard' | 'deep', maxFiles: number, maxBytes: number, maxWalkEntries: number, maxSingleFileBytes: number, timeBudgetMs: number }} [budget]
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
  const deep = budget.mode === 'deep'
  let rootStat
  try {
    rootStat = await io.stat(packageDir)
  } catch {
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
      warnings: [],
      fingerprint: null,
    }
  }
  const warnings = []
  let walk
  try {
    walk = await collectSourceFiles(packageDir, io, budget.maxFiles, budget.maxWalkEntries)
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
  let byteLimited = false
  let timeLimited = false
  let hasDynamicRegistration = false
  const scanStartedAt = Date.now()
  let filesProcessed = 0
  for (const relativeFile of walk.files) {
    if (deep && filesProcessed > 0 && filesProcessed % DEEP_SCAN_YIELD_EVERY === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    filesProcessed += 1
    if (deep && budget.timeBudgetMs > 0 && Date.now() - scanStartedAt >= budget.timeBudgetMs) {
      timeLimited = true
      warnings.push('插件 ' + pluginName + ' 深度扫描超过 ' + budget.timeBudgetMs + ' ms 耗时预算，扫描已截断')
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
    if (deep && budget.maxSingleFileBytes > 0 && info.size > budget.maxSingleFileBytes) {
      // Skip the giant artifact but keep walking: a later small file may hold the
      // real registration, so this must never break the whole package scan.
      byteLimited = true
      warnings.push('插件 ' + pluginName + '/' + relativeFile + ' 单文件超过 ' + formatMegabytes(budget.maxSingleFileBytes) + '，已跳过该文件继续扫描')
      continue
    }
    if (bytesRead + info.size > budget.maxBytes) {
      byteLimited = true
      break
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
    const context = registrationContext(text)
    if (context.hasDynamicRegistration === true) hasDynamicRegistration = true
    contexts.push(context)
  }
  if (byteLimited) warnings.push('插件 ' + pluginName + ' 源码超过 ' + formatMegabytes(budget.maxBytes) + '，扫描已截断')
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
    incomplete,
    scanMode: budget.mode,
    hasDynamicRegistration,
    warnings,
    fingerprint,
  }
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
  if (typeof value[Symbol.iterator] !== 'function') return ids
  for (const row of value) {
    if (typeof row !== 'string') continue
    const id = row.trim()
    if (id !== '') ids.add(id)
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
  const io = { ...DEFAULT_IO, ...(injectedIo ?? {}) }
  // Cross-request caching is only safe on the real default filesystem: an
  // injected io test double must always scan afresh, and cannot supply mtimes.
  const useCrossRequestCache = injectedIo === null
  /** @type {string[]} */
  const warnings = []
  const tools = normalizeTools(options.tools, warnings)
  const plugins = normalizePlugins(options.plugins, warnings)
  const profilePath = typeof options.profilePath === 'string' ? options.profilePath : ''
  const deepScanEntryIds = normalizeDeepScanEntryIds(options.deepScanEntryIds)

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
    byPluginMeta.set(plugin.key, { truncated: false, incomplete: false, scanMode: 'standard', hasDynamicRegistration: false })
    pluginByName.set(plugin.key, plugin)
    pluginByName.set(plugin.name, plugin)
  }

  /**
   * Load one package scan through the call-local and (optionally) cross-request
   * caches. Budget selection is strictly per target entryId: only a plugin whose
   * entryId is in deepScanEntryIds may scan with the deep budget; every other
   * plugin keeps the standard budget and the historic cache behaviour.
   */
  const loadPackageScan = async (plugin) => {
    const packageDir = join(profilePath, 'node_modules', ...plugin.segments)
    const cacheKey = packageDirCacheKey(packageDir)
    const requestMode = deepScanEntryIds.has(plugin.key) ? 'deep' : 'standard'
    const budget = requestMode === 'deep' ? DEEP_SCAN_BUDGET : STANDARD_SCAN_BUDGET
    const callCached = packageScanCache.get(cacheKey)
    if (callCached !== undefined) {
      // A standard request reuses whatever this call already scanned; a deep
      // request may only reuse an already-deep, non-incomplete package scan.
      if (requestMode !== 'deep' || (callCached.scanMode === 'deep' && callCached.incomplete !== true)) return callCached
      packageScanCache.delete(cacheKey)
    }
    let scan
    if (useCrossRequestCache) {
      const cached = crossRequestCacheGet(cacheKey)
      if (cached !== undefined) {
        // Standard requests accept any fresh cache entry, including a deep one:
        // a deep scan must never fall back to 'scan incomplete' on a later
        // report. Deep requests only accept a complete deep scan; a standard or
        // incomplete cached scan is bypassed and overwritten by this deep scan.
        const reusable = requestMode !== 'deep' || (cached.scan.scanMode === 'deep' && cached.scan.incomplete !== true)
        if (reusable && !(await scanFingerprintChanged(io, cached.fingerprint))) scan = cached.scan
      }
    }
    if (scan === undefined) {
      scan = await scanPackageSources(packageDir, io, plugin.name, useCrossRequestCache, budget)
      if (useCrossRequestCache && scan.rootExists && Array.isArray(scan.fingerprint)) {
        crossRequestCacheSet(cacheKey, { scan, fingerprint: scan.fingerprint })
      }
    }
    packageScanCache.set(cacheKey, scan)
    return scan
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
      const scan = await loadPackageScan(plugin)
      const meta = byPluginMeta.get(plugin.key)
      if (scan.rootExists && meta !== undefined) {
        meta.truncated = scan.truncated === true
        meta.incomplete = scan.incomplete === true
        meta.scanMode = scan.scanMode === 'deep' ? 'deep' : 'standard'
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
