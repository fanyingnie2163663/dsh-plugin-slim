/**
 * Host adapter: the defensive, read-only seam between 轻装 (Plugin Slim) and the
 * DeepSeek Harness services.
 *
 * No service here is mandatory. Every capability probe tries the host contract,
 * and a missing service, a missing method or a throwing call degrades to an
 * empty value plus one warning; nothing in this module throws into the plugin
 * load or a route handler (handoff spec §2.2: DSH 0.1.5+ / 0.2.x wide
 * compatibility).
 *
 * Cross-version degradation chains implemented here:
 * - patch path: options.patchPath -> profileContext.patchPath ->
 *   profileDir/cordis.patch.yml -> dshHome/cordis.patch.yml;
 * - plugin entries: loader.entries() -> pluginInventory.list() -> static read of
 *   the profile package.json and profile cordis.patch.yml;
 * - tool rows: tools.view(undefined).visible (Map / Array / plain object);
 * - usage events: sessionQuery.listSessions() + readSession() -> tool/call
 *   events, otherwise null (the usage summary then honestly reports unknown).
 *
 * @module dsh-plugin-slim/host
 */
import { existsSync, readFileSync } from 'node:fs'
import { lstat, open, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { packageSegments } from './attribution.js'
import {
  compareSemver,
  readReleaseCache,
  readUserProtectedResult,
  writeUserProtected as writeUserProtectedStore,
} from './compat.js'
import { estimateTokensFromText } from './footprint.js'

const PATCH_FILENAME = 'cordis.patch.yml'
const DATA_DIR_NAME = 'plugin-slim'
const DSH_APP_BOOT_PACKAGE = '@deepseek-ai/dsh-app-boot'
const DSH_PACKAGE = '@deepseek-ai/dsh'

/** Strict issues-URL bounds (hostile package.json input gate). */
const MAX_ISSUES_URL_LENGTH = 500
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/
const ISSUE_REPO_HOSTS = new Set(['github.com', 'gitlab.com', 'gitee.com'])
const ISSUE_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/

/** Bounded plugin-skills scan contract. */
const MAX_SKILLS_PER_PLUGIN = 30
const MAX_SKILL_WALK_ENTRIES = 240
const MAX_SKILL_DEPTH = 4
const SKILL_FILE_MAX_BYTES = 4096
const MAX_SKILL_NAME_CHARS = 120
const MAX_SKILL_DESCRIPTION_CHARS = 300
const MAX_TOOLS_PROBE_DETAIL_CHARS = 240
/** Bound on live Agent scopes merged into the tool list (per-agent registrations). */
const MAX_AGENT_TOOL_SCOPES = 30
/** Bounded parallel metadata/skill reads: order stays the entry list order. */
const ENRICH_CONCURRENCY = 8
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** Map items with bounded concurrency while preserving order. */
async function mapWithConcurrency(items, limit, mapper) {
  const list = Array.isArray(items) ? items : []
  const results = new Array(list.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      results[index] = await mapper(list[index], index)
    }
  }
  const workers = Math.max(1, Math.min(Number.isInteger(limit) && limit > 0 ? limit : ENRICH_CONCURRENCY, list.length || 1))
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return results
}

/** A concrete runtime version: ranges, tags and shell versions are rejected. */
const RUNTIME_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * Usage scan bounds per scan-intensity tier (task 21 contract, extended to the
 * 6-tier ladder). This table is intentionally kept independent from
 * SCAN_INTENSITY_TIERS in lib/attribution.js (host.js stays standalone); the
 * consistency test in test/host.test.js guards against drift. `standard` is
 * also the no-options default of sessionEvents().
 */
export const SESSION_INTENSITY_LIMITS = Object.freeze({
  light: Object.freeze({ maxSessions: 100, maxTotalEvents: 100000 }),
  standard: Object.freeze({ maxSessions: 300, maxTotalEvents: 300000 }),
  plus: Object.freeze({ maxSessions: 500, maxTotalEvents: 400000 }),
  deep: Object.freeze({ maxSessions: 800, maxTotalEvents: 600000 }),
  ultra: Object.freeze({ maxSessions: 1200, maxTotalEvents: 900000 }),
  max: Object.freeze({ maxSessions: 2000, maxTotalEvents: 1200000 }),
})

/** Per-session event safety cap (never unbounded). */
const MAX_EVENTS_PER_SESSION = 20000

/** Normalize optional sessionEvents({ maxSessions, maxTotalEvents }) caps (bounded to max tier). */
function sessionLimitsOf(options) {
  const settings = isRecord(options) ? options : {}
  const pick = (value, fallback, ceiling) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback
    return Math.min(ceiling, Math.floor(value))
  }
  return {
    maxSessions: pick(
      settings.maxSessions,
      SESSION_INTENSITY_LIMITS.standard.maxSessions,
      SESSION_INTENSITY_LIMITS.max.maxSessions,
    ),
    maxTotalEvents: pick(
      settings.maxTotalEvents,
      SESSION_INTENSITY_LIMITS.standard.maxTotalEvents,
      SESSION_INTENSITY_LIMITS.max.maxTotalEvents,
    ),
  }
}

/** Rolling usage window; must match lib/usage.js DEFAULT_WINDOW_DAYS. */
const SESSION_WINDOW_DAYS = 30
const MS_PER_DAY = 24 * 60 * 60 * 1000

/** Extra safety margin before a session is treated as "clearly outside" the window. */
const SESSION_SKIP_GRACE_MS = MS_PER_DAY

/** Warning bounds: one adapter instance never accumulates without limit. */
const MAX_WARNINGS = 20
const MAX_WARNING_CHARS = 500

/** Preferred Chinese locale files; they override the English package description. */
const LOCALE_ZH_FILES = Object.freeze(['zh.json', 'zh-CN.json', 'zh-Hans.json'])
const LOCALIZED_KEY_ORDER = Object.freeze(['zh', 'zh-CN', 'zh-Hans', 'en'])

/** Core entry ids that must never be slept (handoff spec §2.4 + 4.1.3). */
const PROTECTED_ENTRY_IDS = new Set([
  // Panel / UI core bundles.
  'ui-chat',
  'ui-settings',
  'ui-layout',
  'ui-sidebar',
  'ui-theme',
  'ui',
  'ui-main',
  'ui-shell',
  // Agent / permission / settings core.
  'agent-default-model',
  'agent-preset-registry',
  'agent',
  'agent-loop',
  'permission',
  'plugin-manager',
  'settings',
  'config',
  // Host infrastructure rows (real DSH loader ids included).
  'web-server',
  'webserver',
  'api-server',
  'host',
  'core',
  'loader',
  'dsh-loader',
  'hmr',
  'dsh-hmr',
  'client',
  'client-hmr',
  'timer',
  'system-prompt',
  'session',
  'session-query',
  'tools',
  'tool-registry',
  'daemon',
  'telemetry',
  'updater',
  // 轻装 itself.
  'plugin-slim',
  'dsh-plugin-slim',
])

/** Package names that are loader/boot infrastructure rather than plugins. */
const PROTECTED_PACKAGE_NAMES = new Set(['cordis', 'dsh', 'dsh-hmr', 'dsh-loader', '@deepseek-ai/dsh'])
const PROTECTED_PACKAGE_PREFIX = '@deepseek-ai/'

/** A concrete dependency version; ranges are not versions. */
const CONCRETE_VERSION = new RegExp('^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][0-9A-Za-z.-]+)?$')

/** The single add-on package the panel may install directly (hard-coded). */
export const SKILL_SLIM_PACKAGE = 'dsh-skill-slim'

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} trimmed string or '' */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @param {unknown} value @returns {string | undefined} */
function optionalText(value) {
  const text = textOf(value)
  return text === '' ? undefined : text
}

/** Keyword bounds of the functional-overlap engine (no extra disk IO). */
const MAX_PACKAGE_KEYWORDS = 20
const MAX_KEYWORD_CHARS = 40

/**
 * Normalize package.json `keywords` into a bounded string array: trimmed,
 * non-empty, de-duplicated, at most 20 items of at most 40 characters.
 * @param {unknown} value
 * @returns {string[] | undefined}
 */
function normalizePackageKeywords(value) {
  if (!Array.isArray(value)) return undefined
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '') continue
    const bounded = text.length <= MAX_KEYWORD_CHARS ? text : text.slice(0, MAX_KEYWORD_CHARS)
    if (seen.has(bounded)) continue
    seen.add(bounded)
    out.push(bounded)
    if (out.length >= MAX_PACKAGE_KEYWORDS) break
  }
  return out
}

/**
 * Strictly validate one candidate URL for the community issue-link feature.
 *
 * The value is hostile input from a third-party package.json: only absolute
 * `https:` URLs with a real host, no embedded credentials, no control
 * characters and at most 500 characters survive. Everything else becomes null.
 * @param {unknown} value
 * @returns {string | null} canonical https URL, or null
 */
export function sanitizeHttpsUrl(value) {
  if (typeof value !== 'string') return null
  // Reject before trimming: an embedded/trailing control character is hostile
  // input, not cosmetic whitespace.
  if (CONTROL_CHARACTER_PATTERN.test(value)) return null
  const candidate = value.trim()
  if (candidate === '') return null
  if (candidate.length > MAX_ISSUES_URL_LENGTH) return null
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.hostname === '') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.href.length > MAX_ISSUES_URL_LENGTH) return null
  return parsed.href
}

/** Canonical issue-tracker host, or null when it is not a supported forge. */
function issueRepoHostOf(hostname) {
  if (typeof hostname !== 'string') return null
  const host = hostname.trim().toLowerCase().replace(/^www[.]/, '')
  return ISSUE_REPO_HOSTS.has(host) ? host : null
}

/**
 * Split a repository path into validated project segments.
 *
 * GitHub/Gitee keep exactly `owner/repo`; GitLab keeps the full namespace so
 * subgroup projects still produce a valid `/-/issues` URL. A trailing `.git`
 * and an explicit `issues` / `- / issues` suffix are stripped.
 * @param {string} rawPath
 * @param {{ allowIssueSuffix?: boolean }} [options]
 * @returns {string[] | null}
 */
function repositorySegmentsOf(rawPath, options = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return null
  let path = rawPath.trim()
  const suffixAt = path.search(/[?#]/)
  if (suffixAt >= 0) path = path.slice(0, suffixAt)
  const segments = path.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return null
  if (options.allowIssueSuffix !== false && segments.length >= 1) {
    const last = segments[segments.length - 1].toLowerCase()
    if (last === 'issues') {
      if (segments.length >= 2 && segments[segments.length - 2] === '-') segments.splice(-2, 2)
      else segments.pop()
    }
  }
  if (segments.length > 0) {
    const last = segments[segments.length - 1]
    if (last.toLowerCase().endsWith('.git')) segments[segments.length - 1] = last.slice(0, -4)
  }
  if (segments.length === 0) return null
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment === '-') return null
    if (!ISSUE_REPO_SEGMENT.test(segment)) return null
  }
  return segments
}

/** Build and re-validate the canonical issues URL of one forge project. */
function issuesUrlForRepositorySegments(host, segments) {
  if (typeof host !== 'string' || !ISSUE_REPO_HOSTS.has(host)) return null
  if (!Array.isArray(segments) || segments.length < 2) return null
  if (host !== 'gitlab.com' && segments.length !== 2) return null
  const project = segments.map((segment) => encodeURIComponent(segment)).join('/')
  const candidate =
    host === 'gitlab.com'
      ? 'https://' + host + '/' + project + '/-/issues'
      : 'https://' + host + '/' + project + '/issues'
  return sanitizeHttpsUrl(candidate)
}

/**
 * Normalize `repository` / `repository.url` into an issues URL. Supports
 * `git+https://...git`, `https://...git`, `git@github.com:owner/repo.git` and
 * the `github:` / `gitlab:` / `gitee:` shorthands.
 * @param {string} value
 * @returns {string | null}
 */
function issuesUrlFromRepositoryValue(value) {
  if (typeof value !== 'string') return null
  if (CONTROL_CHARACTER_PATTERN.test(value)) return null
  const text = value.trim()
  if (text === '' || text.length > MAX_ISSUES_URL_LENGTH) return null

  const shorthand = /^(github|gitlab|gitee):(.+)$/i.exec(text)
  if (shorthand !== null) {
    return issuesUrlForRepositorySegments(
      shorthand[1].toLowerCase() + '.com',
      repositorySegmentsOf(shorthand[2]),
    )
  }

  const ssh = /^git@([A-Za-z0-9.-]+):(.+)$/.exec(text)
  if (ssh !== null) {
    const host = issueRepoHostOf(ssh[1])
    if (host === null) return null
    return issuesUrlForRepositorySegments(host, repositorySegmentsOf(ssh[2]))
  }

  const candidate = /^git\+/i.test(text) ? text.slice(4) : text
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.hostname === '') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.port !== '') return null
  const host = issueRepoHostOf(parsed.hostname)
  if (host === null) return null
  return issuesUrlForRepositorySegments(host, repositorySegmentsOf(parsed.pathname))
}

/**
 * Derive an issues URL from `homepage` only when it is a forge repository root
 * (a trailing `#readme` is tolerated; deeper paths and query strings are not).
 * @param {string} value
 * @returns {string | null}
 */
function issuesUrlFromHomepageValue(value) {
  const href = sanitizeHttpsUrl(value)
  if (href === null) return null
  let parsed
  try {
    parsed = new URL(href)
  } catch {
    return null
  }
  if (parsed.search !== '') return null
  if (parsed.hash !== '' && parsed.hash.toLowerCase() !== '#readme') return null
  const host = issueRepoHostOf(parsed.hostname)
  if (host === null) return null
  return issuesUrlForRepositorySegments(
    host,
    repositorySegmentsOf(parsed.pathname, { allowIssueSuffix: false }),
  )
}

/**
 * Extract a safe community issue-tracker URL from one package.json-shaped
 * object. Priority: `bugs.url` / `bugs` -> `repository.url` / `repository` ->
 * `homepage`. Every candidate passes the strict https whitelist; a present but
 * hostile candidate yields null instead of silently falling through to another
 * field.
 * @param {unknown} pkg
 * @returns {string | null}
 */
export function extractSafeIssuesUrl(pkg) {
  if (!isRecord(pkg)) return null

  const bugs = pkg.bugs
  if (typeof bugs === 'string') {
    if (bugs.trim() !== '') return sanitizeHttpsUrl(bugs)
  } else if (isRecord(bugs) && typeof bugs.url === 'string' && bugs.url.trim() !== '') {
    return sanitizeHttpsUrl(bugs.url)
  }

  const repository = pkg.repository
  const repositoryValue =
    typeof repository === 'string'
      ? repository
      : isRecord(repository) && typeof repository.url === 'string'
        ? repository.url
        : ''
  if (repositoryValue.trim() !== '') return issuesUrlFromRepositoryValue(repositoryValue)

  if (typeof pkg.homepage === 'string' && pkg.homepage.trim() !== '') {
    return issuesUrlFromHomepageValue(pkg.homepage)
  }
  return null
}

/** Build and re-validate the canonical repository homepage of one forge project. */
function repoHomepageForSegments(host, segments) {
  if (typeof host !== 'string' || !ISSUE_REPO_HOSTS.has(host)) return null
  if (!Array.isArray(segments) || segments.length < 2) return null
  if (host !== 'gitlab.com' && segments.length !== 2) return null
  const project = segments.map((segment) => encodeURIComponent(segment)).join('/')
  return sanitizeHttpsUrl('https://' + host + '/' + project)
}

/**
 * Normalize `repository` / `repository.url` into a canonical repository
 * homepage URL. Supports `git+https://...git`, `https://...git`,
 * `git@github.com:owner/repo.git` and the `github:` / `gitlab:` / `gitee:`
 * shorthands.
 * @param {string} value
 * @returns {string | null}
 */
function repoUrlFromRepositoryValue(value) {
  if (typeof value !== 'string') return null
  if (CONTROL_CHARACTER_PATTERN.test(value)) return null
  const text = value.trim()
  if (text === '' || text.length > MAX_ISSUES_URL_LENGTH) return null

  const shorthand = /^(github|gitlab|gitee):(.+)$/i.exec(text)
  if (shorthand !== null) {
    return repoHomepageForSegments(
      shorthand[1].toLowerCase() + '.com',
      repositorySegmentsOf(shorthand[2]),
    )
  }

  const ssh = /^git@([A-Za-z0-9.-]+):(.+)$/.exec(text)
  if (ssh !== null) {
    const host = issueRepoHostOf(ssh[1])
    if (host === null) return null
    return repoHomepageForSegments(host, repositorySegmentsOf(ssh[2]))
  }

  const candidate = /^git\+/i.test(text) ? text.slice(4) : text
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.hostname === '') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.port !== '') return null
  const host = issueRepoHostOf(parsed.hostname)
  if (host === null) return null
  return repoHomepageForSegments(host, repositorySegmentsOf(parsed.pathname))
}

/**
 * Derive a canonical repository homepage from `homepage` only when it is a
 * forge repository root (a trailing `#readme` is tolerated; deeper paths and
 * query strings are not).
 * @param {string} value
 * @returns {string | null}
 */
function repoUrlFromHomepageValue(value) {
  const href = sanitizeHttpsUrl(value)
  if (href === null) return null
  let parsed
  try {
    parsed = new URL(href)
  } catch {
    return null
  }
  if (parsed.port !== '') return null
  if (parsed.search !== '') return null
  if (parsed.hash !== '' && parsed.hash.toLowerCase() !== '#readme') return null
  const host = issueRepoHostOf(parsed.hostname)
  if (host === null) return null
  return repoHomepageForSegments(
    host,
    repositorySegmentsOf(parsed.pathname, { allowIssueSuffix: false }),
  )
}

/**
 * Derive a canonical repository homepage from a validated issues URL by
 * stripping its trailing `/issues` or `/-/issues` suffix.
 * @param {string} value
 * @returns {string | null}
 */
function repoUrlFromIssuesUrl(value) {
  const href = sanitizeHttpsUrl(value)
  if (href === null) return null
  let parsed
  try {
    parsed = new URL(href)
  } catch {
    return null
  }
  if (parsed.port !== '') return null
  if (parsed.search !== '' || parsed.hash !== '') return null
  const host = issueRepoHostOf(parsed.hostname)
  if (host === null) return null
  const rawSegments = parsed.pathname.split('/').filter((segment) => segment !== '')
  if (rawSegments.length < 3) return null
  if (rawSegments[rawSegments.length - 1].toLowerCase() !== 'issues') return null
  rawSegments.pop()
  if (host === 'gitlab.com' && rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === '-') {
    rawSegments.pop()
  }
  const segments = repositorySegmentsOf('/' + rawSegments.join('/'), { allowIssueSuffix: false })
  if (segments === null || segments.length === 0) return null
  return repoHomepageForSegments(host, segments)
}

/**
 * Strictly validate one canonical repository homepage URL: only https, a
 * supported forge host, no credentials, no control characters, no query and
 * at most the repository root path.
 * @param {unknown} value
 * @returns {string | null}
 */
export function sanitizeRepoUrl(value) {
  if (typeof value !== 'string') return null
  return repoUrlFromHomepageValue(value)
}

/**
 * Extract a safe canonical repository homepage URL from one package.json-shaped
 * object. Priority: `repository.url` / `repository` -> `homepage` (supported
 * forge repository roots only) -> derived from `issuesUrl`. Every source passes
 * the strict https + forge whitelist; no legitimate source yields null.
 * @param {unknown} pkg
 * @returns {string | null}
 */
export function extractSafeRepoUrl(pkg) {
  if (!isRecord(pkg)) return null

  const repository = pkg.repository
  const repositoryValue =
    typeof repository === 'string'
      ? repository
      : isRecord(repository) && typeof repository.url === 'string'
        ? repository.url
        : ''
  if (repositoryValue.trim() !== '') {
    const fromRepository = repoUrlFromRepositoryValue(repositoryValue)
    if (fromRepository !== null) return fromRepository
  }

  if (typeof pkg.homepage === 'string' && pkg.homepage.trim() !== '') {
    const fromHomepage = repoUrlFromHomepageValue(pkg.homepage)
    if (fromHomepage !== null) return fromHomepage
  }

  const issuesUrl = extractSafeIssuesUrl(pkg)
  if (issuesUrl !== null) {
    const derived = repoUrlFromIssuesUrl(issuesUrl)
    if (derived !== null) return derived
  }
  return null
}

/** Whether `target` is the same path as `root` or strictly inside it. */
function isWithinRoot(root, target) {
  const rel = relative(root, target)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep)
}

/** Case-normalized containment check for Windows path comparisons. */
function isWithinPathRoot(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || root === '' || target === '') return false
  if (process.platform !== 'win32') return isWithinRoot(root, target)
  return isWithinRoot(root.toLowerCase(), target.toLowerCase())
}

/**
 * Whether one dependency spec points at a local development path rather than
 * an npm registry version.
 * @param {unknown} spec
 * @returns {boolean}
 */
function isLocalDependencySpec(spec) {
  if (typeof spec !== 'string') return false
  const text = spec.trim()
  if (text === '') return false
  if (/^(?:link|file|workspace|portal):/i.test(text)) return true
  if (
    text.startsWith('./') ||
    text.startsWith('../') ||
    text.startsWith('/') ||
    text.startsWith('~/') ||
    text.startsWith('.\\') ||
    text.startsWith('..\\') ||
    text.startsWith('~\\')
  ) {
    return true
  }
  return /^[A-Za-z]:[\\/]/.test(text)
}

/**
 * Whether <profile>/node_modules/<pkg> is a symlink whose real target lies
 * outside both the profile node_modules tree (including pnpm .pnpm) and the
 * DSH installation directory. Strictly read-only; returns false on any error.
 * @param {string} profileDir @param {string} installDir @param {string} name
 * @returns {Promise<boolean>}
 */
async function packageSymlinkIsLocal(profileDir, installDir, name) {
  const segments = packageSegments(name)
  if (segments === null || profileDir === '') return false
  const packagePath = join(profileDir, 'node_modules', ...segments)
  try {
    const info = await lstat(packagePath)
    if (info.isSymbolicLink() !== true) return false
    const real = await realpath(packagePath)
    const nodeModulesRoot = resolve(profileDir, 'node_modules')
    if (isWithinPathRoot(nodeModulesRoot, real)) return false
    try {
      const realNodeModules = await realpath(nodeModulesRoot)
      if (isWithinPathRoot(realNodeModules, real)) return false
    } catch {
      // Missing node_modules root: fall through to the install-dir comparison.
    }
    if (installDir !== '') {
      const installRoot = resolve(installDir)
      if (isWithinPathRoot(installRoot, real)) return false
      try {
        const realInstall = await realpath(installRoot)
        if (isWithinPathRoot(realInstall, real)) return false
      } catch {
        // Missing install dir: a target outside profile node_modules stays local.
      }
    }
    return true
  } catch {
    return false
  }
}

/** Read at most `maxBytes` from the head of a regular file. */
async function readFileHead(file, maxBytes) {
  let handle
  try {
    handle = await open(file, 'r')
    const buffer = Buffer.alloc(maxBytes)
    let total = 0
    while (total < maxBytes) {
      const result = await handle.read(buffer, total, maxBytes - total, total)
      const bytesRead = typeof result?.bytesRead === 'number' ? result.bytesRead : 0
      if (bytesRead <= 0) break
      total += bytesRead
    }
    return buffer.subarray(0, total).toString('utf8')
  } catch {
    return null
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // Best-effort close of a read-only handle.
      }
    }
  }
}

/** Decode one YAML double-quoted scalar body (best-effort, bounded escapes). */
function decodeDoubleQuotedScalar(body) {
  const source = String(body ?? '')
  let out = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = source[index + 1]
    index += 1
    if (next === undefined) break
    switch (next) {
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      case 't':
        out += '\t'
        break
      case 'b':
        out += '\b'
        break
      case 'f':
        out += '\f'
        break
      case '0':
        out += '\0'
        break
      case 'x':
      case 'u':
      case 'U': {
        const digits = next === 'x' ? 2 : next === 'u' ? 4 : 8
        const hex = source.slice(index + 1, index + 1 + digits)
        if (hex.length === digits && /^[0-9A-Fa-f]+$/.test(hex)) {
          const code = Number.parseInt(hex, 16)
          if (Number.isFinite(code) && code <= 0x10ffff) {
            try {
              out += String.fromCodePoint(code)
              index += digits
              break
            } catch {
              // Fall through to the literal escape text.
            }
          }
        }
        out += next + hex
        index += hex.length
        break
      }
      default:
        out += next
        break
    }
  }
  return out
}

/**
 * Restricted line-based frontmatter parser used when the safe YAML document
 * parser rejects unrelated malformed lines. It only extracts top-level `name`
 * and `description`, including quoted values and YAML block scalars (`>` / `|`)
 * with indented continuation lines. It never evaluates tags or expressions.
 * @param {string} yamlText
 * @returns {Record<string, string> | null}
 */
function parseSkillFrontmatterFallback(yamlText) {
  const lines = String(yamlText ?? '').split(/\r?\n/)
  const out = {}
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line)
    if (match === null) {
      index += 1
      continue
    }
    const key = match[1].toLowerCase()
    if (key !== 'name' && key !== 'description') {
      index += 1
      continue
    }
    let rest = match[2].trim()
    index += 1
    if (rest === '') {
      // Empty plain value followed by indented continuation lines.
      const parts = []
      while (index < lines.length && /^[ \t]/.test(lines[index])) {
        const text = lines[index].trim()
        if (text !== '') parts.push(text)
        index += 1
      }
      if (parts.length > 0) out[key] = parts.join(' ')
      continue
    }
    const block = /^([>|])([+-])?[ \t]*(?:#.*)?$/.exec(rest)
    if (block !== null) {
      const folded = block[1] === '>'
      const collected = []
      while (index < lines.length) {
        const next = lines[index]
        if (next.trim() !== '' && !/^[ \t]/.test(next)) break
        collected.push(next)
        index += 1
      }
      const nonEmpty = collected.filter((item) => item.trim() !== '')
      const baseIndent = nonEmpty.reduce((min, item) => {
        const width = /^[ \t]*/.exec(item)?.[0].length ?? 0
        return width < min ? width : min
      }, Number.POSITIVE_INFINITY)
      const indent = Number.isFinite(baseIndent) ? baseIndent : 0
      const normalized = collected.map((item) => item.slice(Math.min(indent, item.length)))
      let value = ''
      if (folded) {
        for (const item of normalized) {
          const text = item.trim()
          if (text === '') {
            if (value !== '' && !value.endsWith('\n')) value += '\n'
            continue
          }
          if (value !== '' && !value.endsWith('\n')) value += ' '
          value += text
        }
      } else {
        value = normalized.join('\n')
      }
      const trimmed = value.trim()
      if (trimmed !== '') out[key] = trimmed
      continue
    }
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quote = rest[0]
      let body = rest.slice(1)
      if (quote === '"') {
        // Collect a possibly multi-line quoted scalar up to its closing quote.
        let close = -1
        for (;;) {
          close = -1
          let escaped = false
          for (let cursor = 0; cursor < body.length; cursor += 1) {
            const char = body[cursor]
            if (escaped) {
              escaped = false
              continue
            }
            if (char === '\\') {
              escaped = true
              continue
            }
            if (char === '"') {
              close = cursor
              break
            }
          }
          if (close >= 0 || index >= lines.length) break
          body += ' ' + lines[index].trim()
          index += 1
        }
        if (close >= 0) {
          const value = decodeDoubleQuotedScalar(body.slice(0, close)).trim()
          if (value !== '') out[key] = value
          continue
        }
      } else {
        let close = -1
        for (;;) {
          close = -1
          for (let cursor = 0; cursor < body.length; cursor += 1) {
            if (body[cursor] !== "'") continue
            if (body[cursor + 1] === "'") {
              cursor += 1
              continue
            }
            close = cursor
            break
          }
          if (close >= 0 || index >= lines.length) break
          body += ' ' + lines[index].trim()
          index += 1
        }
        if (close >= 0) {
          const value = body.slice(0, close).replace(/''/g, "'").trim()
          if (value !== '') out[key] = value
          continue
        }
      }
      // Unterminated quote: keep the raw trimmed text without the quote.
      const raw = rest.replace(/^["']/, '').replace(/["']$/, '').trim()
      if (raw !== '') out[key] = raw
      continue
    }
    // Plain scalar: strip a trailing " # comment" and fold indented
    // continuation lines with a single space.
    rest = rest.replace(/[ \t]#.*$/, '').trim()
    const parts = rest === '' ? [] : [rest]
    while (index < lines.length && /^[ \t]/.test(lines[index])) {
      const text = lines[index].trim()
      if (text !== '' && !text.startsWith('#')) parts.push(text)
      index += 1
    }
    if (parts.length > 0) out[key] = parts.join(' ').trim()
  }
  return Object.keys(out).length > 0 ? out : null
}

/** Parse the YAML frontmatter of one SKILL.md prefix, degrading to null. */
function parseSkillFrontmatter(text) {
  if (typeof text !== 'string' || text === '') return null
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = source.split(/\r?\n/)
  if (lines.length === 0 || lines[0].trim() !== '---') return null
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) return null
  const yamlText = lines.slice(1, end).join('\n')
  try {
    const document = parseDocument(yamlText)
    if (document.errors.length === 0) {
      const parsed = document.toJS({ maxAliasCount: 100 })
      if (isRecord(parsed)) {
        const extracted = {}
        const name = textOf(parsed.name)
        const description = textOf(parsed.description)
        if (name !== '') extracted.name = name
        if (description !== '') extracted.description = description
        if (Object.keys(extracted).length > 0) return extracted
      }
    }
  } catch {
    // Fall through to the bounded line parser.
  }
  return parseSkillFrontmatterFallback(yamlText)
}

/** Read a bounded list of declared skill directories from `dsh.skills`. */
function declaredSkillDirectories(value) {
  const out = []
  const seen = new Set()
  const add = (item) => {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text !== '' && !seen.has(text)) {
        seen.add(text)
        out.push(text)
      }
      return
    }
    if (!isRecord(item)) return
    for (const key of ['path', 'dir', 'directory', 'root', 'src']) {
      if (typeof item[key] === 'string' && item[key].trim() !== '') {
        add(item[key])
        return
      }
    }
  }
  if (typeof value === 'string') add(value)
  else if (Array.isArray(value)) {
    for (const item of value) add(item)
  } else if (isRecord(value)) {
    let direct = false
    for (const key of ['path', 'dir', 'directory', 'root', 'src']) {
      if (typeof value[key] === 'string' && value[key].trim() !== '') direct = true
    }
    if (direct) add(value)
    else {
      let foundCollection = false
      for (const key of ['dirs', 'directories', 'roots', 'paths']) {
        if (Array.isArray(value[key])) {
          foundCollection = true
          for (const item of value[key]) add(item)
        }
      }
      if (!foundCollection) {
        for (const item of Object.values(value)) add(item)
      }
    }
  }
  return out
}

/**
 * Bounded, read-only scan of the SKILL.md files a plugin ships under its
 * `skills/` directory (or a directory declared by package.json `dsh.skills`).
 *
 * Security contract: every directory must resolve strictly inside the
 * realpath'd package root (rejecting `..`, absolute paths and symlink
 * escapes); at most 30 skills, at most 240 walked entries, depth <= 4, and
 * each SKILL.md is only read for its first 4 KB.
 * @param {string} packageDir
 * @param {unknown} rawSkillsField
 * @returns {Promise<Array<{ name: string, description: string, chars: number, estimatedTokens: number }>>}
 */
async function scanPluginSkills(packageDir, rawSkillsField) {
  if (typeof packageDir !== 'string' || packageDir.trim() === '') return []
  let realPackageRoot
  try {
    realPackageRoot = await realpath(packageDir)
    const info = await stat(realPackageRoot)
    if (!info.isDirectory()) return []
  } catch {
    return []
  }
  const declared = declaredSkillDirectories(rawSkillsField)
  const requestedDirs = declared.length > 0 ? declared : ['skills']
  const candidates = []
  const candidateSet = new Set()
  const visitedRoots = new Set()
  let walked = 0

  const walk = async (dirPath, depth) => {
    if (candidates.length >= MAX_SKILLS_PER_PLUGIN || depth > MAX_SKILL_DEPTH || walked >= MAX_SKILL_WALK_ENTRIES) return
    let entries
    try {
      entries = await readdir(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (candidates.length >= MAX_SKILLS_PER_PLUGIN || walked >= MAX_SKILL_WALK_ENTRIES) return
      walked += 1
      if (entry.name === 'node_modules') continue
      const full = join(dirPath, entry.name)
      if (entry.name === 'SKILL.md') {
        if (!candidateSet.has(full)) {
          candidateSet.add(full)
          candidates.push(full)
        }
        continue
      }
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (entry.isSymbolicLink()) {
        let realDir
        try {
          realDir = await realpath(full)
        } catch {
          continue
        }
        if (!isWithinRoot(realPackageRoot, realDir)) continue
        try {
          const info = await stat(realDir)
          if (info.isDirectory()) await walk(realDir, depth + 1)
        } catch {
          // A dangling/unreadable link is skipped.
        }
      }
    }
  }

  for (const requested of requestedDirs) {
    if (candidates.length >= MAX_SKILLS_PER_PLUGIN || walked >= MAX_SKILL_WALK_ENTRIES) break
    if (typeof requested !== 'string' || requested.trim() === '' || isAbsolute(requested)) continue
    const absolute = resolve(packageDir, requested)
    if (absolute === resolve(packageDir)) continue
    if (!isWithinRoot(resolve(packageDir), absolute)) continue
    let realDir
    try {
      realDir = await realpath(absolute)
    } catch {
      continue
    }
    if (realDir === realPackageRoot || !isWithinRoot(realPackageRoot, realDir)) continue
    if (visitedRoots.has(realDir)) continue
    visitedRoots.add(realDir)
    try {
      const info = await stat(realDir)
      if (!info.isDirectory()) continue
    } catch {
      continue
    }
    await walk(realDir, 0)
  }

  const skills = []
  const seenFiles = new Set()
  for (const candidate of candidates) {
    if (skills.length >= MAX_SKILLS_PER_PLUGIN) break
    let realFile
    try {
      realFile = await realpath(candidate)
    } catch {
      continue
    }
    if (!isWithinRoot(realPackageRoot, realFile)) continue
    if (seenFiles.has(realFile)) continue
    try {
      const info = await stat(realFile)
      if (!info.isFile()) continue
    } catch {
      continue
    }
    if (basename(realFile).toLowerCase() !== 'skill.md') continue
    seenFiles.add(realFile)
    const text = await readFileHead(realFile, SKILL_FILE_MAX_BYTES)
    if (text === null) continue
    const frontmatter = parseSkillFrontmatter(text)
    if (frontmatter === null) continue
    const frontmatterName = frontmatter === null ? '' : textOf(frontmatter.name)
    const frontmatterDescription = frontmatter === null ? '' : textOf(frontmatter.description)
    if (frontmatterName === '' && frontmatterDescription === '') continue
    const fallbackName = basename(dirname(candidate))
    const rawName = frontmatterName !== '' ? frontmatterName : fallbackName
    const name = rawName.length <= MAX_SKILL_NAME_CHARS ? rawName : rawName.slice(0, MAX_SKILL_NAME_CHARS)
    if (name === '') continue
    const description =
      frontmatterDescription.length <= MAX_SKILL_DESCRIPTION_CHARS
        ? frontmatterDescription
        : frontmatterDescription.slice(0, MAX_SKILL_DESCRIPTION_CHARS)
    const promptText = description !== '' ? name + ': ' + description : name
    skills.push({
      name,
      description,
      chars: promptText.length,
      estimatedTokens: estimateTokensFromText(promptText),
      _sortKey: candidate,
    })
  }
  skills.sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    if (left._sortKey !== right._sortKey) return left._sortKey < right._sortKey ? -1 : 1
    return 0
  })
  return skills.slice(0, MAX_SKILLS_PER_PLUGIN).map(({ name, description, chars, estimatedTokens }) => ({
    name,
    description,
    chars,
    estimatedTokens,
  }))
}

/**
 * Redact local absolute paths and file:// URIs from free-text diagnostics
 * (warnings, error details, logs) without touching public https:// links. The
 * hard redline forbids exposing local absolute paths through any interface
 * (task 21).
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeDiagnosticText(value) {
  let text = typeof value === 'string' ? value : ''
  if (text === '') return ''
  text = text.replace(/file:\/\/[^\s"'`<>()\[\]{}，。；、]+/gi, '<path>')
  // UNC paths first so their leading backslashes are not split by the drive rule.
  text = text.replace(/\\\\[^\s"'`<>|，。；：、（）【】「」『』《》〈〉,;:)\]}]+/g, '<path>')
  // Windows drive paths, including space/parenthesis segments.
  text = text.replace(
    /(^|[^A-Za-z0-9_])[A-Za-z]:[\\/](?:[^\s\\/"'`<>|，。；：、【】「」『』《》〈〉]+(?:\s+[^\s\\/"'`<>|，。；：、【】「」『』《》〈〉]+){0,4}[\\/])*[^\s"'`<>|，。；：、（）【】「」『』《》〈〉,;:)\]}]*/g,
    (_match, prefix) => prefix + '<path>',
  )
  const segment = '[^\\s"\'`<>|，。；：、（）【】「」『』《》〈〉,;:)\\]}]'
  const posixSegment = segment + '+(?:\\s+' + segment + '+){0,4}'
  const posixRoot = new RegExp(
    '(^|[^A-Za-z0-9_.~%+\\-/])\\/(?:Users|home|root|var|opt|etc|mnt|media|tmp|private|Applications|Library|Volumes|srv|workspace|data|usr|run|proc|sys|boot|dev|nix|snap)' +
      '(?:\\/' + posixSegment + '(?:\\/' + posixSegment + ')*)?',
    'g',
  )
  text = text.replace(posixRoot, (_match, prefix) => prefix + '<path>')
  text = text.replace(new RegExp('(^|[^A-Za-z0-9_.~%+\\-/])~[\\\\/]' + posixSegment + '(?:' + '\\\\/' + posixSegment + ')*', 'g'), (_match, prefix) => prefix + '<path>')
  // Generic multi-segment absolute POSIX path fallback (never matches https:// paths).
  text = text.replace(/(^|[^A-Za-z0-9_.~%+\-/])\/(?:[A-Za-z0-9._~@+-]+\/)+[A-Za-z0-9._~@+-]+/g, (_match, prefix) => prefix + '<path>')
  return text
}

/** Describe an unknown error without a stack, redacting local paths. @param {unknown} error */
export function describeError(error) {
  if (error instanceof Error && error.message !== '') return sanitizeDiagnosticText(error.message)
  const text = String(error)
  return text === '' ? 'unknown error' : sanitizeDiagnosticText(text)
}

/**
 * Read one optional host service without ever throwing. Property access on an
 * un-injected cordis service throws, so use ctx.get and try both the
 * non-strict and the strict form (mirrors the installed plugins).
 * @param {*} ctx @param {string} name
 * @returns {unknown}
 */
export function tryGet(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    const viaNonStrict = ctx.get(name, false)
    if (viaNonStrict !== undefined) return viaNonStrict
  } catch {
    // Fall through to the strict form.
  }
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/**
 * Resolve the harness home directory: explicit override -> $DSH_HOME ->
 * ~/.dsh (documented default).
 * @param {{ home?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function resolveDshHome(options = {}) {
  const settings = isRecord(options) ? options : {}
  if (typeof settings.home === 'string' && settings.home.trim() !== '') return settings.home
  const env = settings.env ?? process.env
  if (typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '') return env.DSH_HOME
  return join(homedir(), '.dsh')
}

/** Read --profile <name> (or --profile=<name>) from a CLI argv. @param {unknown} argv */
function detectProfileName(argv) {
  const args = Array.isArray(argv) ? argv.map((value) => String(value)) : []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--profile') {
      const next = args[index + 1]
      if (next !== undefined && next !== '' && !next.startsWith('-')) return next
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      if (value !== '') return value
    }
  }
  return ''
}

/**
 * Resolve the profile directory in use. profileContext is authoritative when
 * present; the explicit override and env/argv fallbacks keep the adapter
 * testable off a live host. '' means not resolvable.
 * @param {*} ctx
 * @param {{ profilePath?: string, profileName?: string, env?: Record<string, string | undefined>, argv?: string[], home?: string }} [options]
 * @returns {string}
 */
export function resolveProfilePath(ctx, options = {}) {
  const settings = isRecord(options) ? options : {}
  if (typeof settings.profilePath === 'string' && settings.profilePath !== '') return settings.profilePath
  const profileContext = tryGet(ctx, 'profileContext')
  if (isRecord(profileContext) && textOf(profileContext.dir) !== '') return profileContext.dir
  const env = settings.env ?? process.env
  let name = textOf(settings.profileName)
  if (name === '') name = textOf(env?.DSH_PROFILE)
  if (name === '') name = detectProfileName(settings.argv ?? process.argv)
  if (name === '') return ''
  return join(resolveDshHome(settings), 'profiles', name)
}

/**
 * Resolve the write target patch file, DSH 0.1.x global layer and 0.2.x+ profile
 * layer included: options.patchPath -> profileContext.patchPath ->
 * profileDir/cordis.patch.yml -> dshHome/cordis.patch.yml.
 * @param {*} ctx
 * @param {{ patchPath?: string, profilePath?: string, home?: string, env?: Record<string, string | undefined>, argv?: string[] }} [options]
 * @returns {string}
 */
export function resolvePatchPath(ctx, options = {}) {
  const settings = isRecord(options) ? options : {}
  if (typeof settings.patchPath === 'string' && settings.patchPath !== '') return resolve(settings.patchPath)
  const profileContext = tryGet(ctx, 'profileContext')
  const hasProfileContext = isRecord(profileContext)
  if (hasProfileContext && textOf(profileContext.patchPath) !== '') return resolve(profileContext.patchPath)
  const explicitProfilePath = typeof settings.profilePath === 'string' && settings.profilePath !== ''
  // profileContext is authoritative when injected: a context that exposes
  // neither patchPath nor dir cannot tell which profile layer is effective, so
  // return '' instead of guessing a global file this process never loads.
  if (hasProfileContext && !explicitProfilePath && textOf(profileContext.dir) === '') return ''
  const profileDir = explicitProfilePath ? settings.profilePath : resolveProfilePath(ctx, settings)
  if (profileDir !== '') return join(resolve(profileDir), PATCH_FILENAME)
  const dshHome = resolveDshHome(settings)
  const globalPatch = join(dshHome, PATCH_FILENAME)
  // 0.2.x multi-profile installs keep every profile under <dshHome>/profiles;
  // when no profile can be resolved the root cordis.patch.yml is not the active
  // layer, so never write a file the host would not read. A genuine 0.1.x
  // global layout (no profiles/ directory) or an existing global patch file
  // keeps the documented fallback.
  if (!hasProfileContext && existsSync(join(dshHome, 'profiles')) && !existsSync(globalPatch)) return ''
  return globalPatch
}

/**
 * Resolve the plugin data root: dshHomePath('plugin-slim') ->
 * profileContext.home/plugin-slim -> $DSH_HOME/plugin-slim -> ~/.dsh/plugin-slim.
 * @param {*} ctx
 * @param {{ home?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function resolveDataRoot(ctx, options = {}) {
  const settings = isRecord(options) ? options : {}
  const homePath = tryGet(ctx, 'dshHomePath')
  if (typeof homePath === 'function') {
    try {
      const value = homePath(DATA_DIR_NAME)
      if (typeof value === 'string' && value.trim() !== '') return value
    } catch {
      // A throwing host helper degrades to the next source.
    }
  }
  const profileContext = tryGet(ctx, 'profileContext')
  if (isRecord(profileContext) && textOf(profileContext.home) !== '') {
    return join(profileContext.home, DATA_DIR_NAME)
  }
  return join(resolveDshHome(settings), DATA_DIR_NAME)
}

/** Read a JSON file synchronously, degrading to null. @param {string} file */
function readJsonFileSync(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Extract a concrete version from a host value (string, service object or
 * function). Ranges, dist-tags and desktop-shell versions never match.
 * @param {unknown} value
 * @returns {string | undefined}
 */
function versionFromValue(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return RUNTIME_VERSION_PATTERN.test(text) ? text : undefined
  }
  if (isRecord(value)) {
    for (const key of ['version', 'dshVersion', 'runtimeVersion']) {
      const text = optionalText(value[key])
      if (text !== undefined && RUNTIME_VERSION_PATTERN.test(text)) return text
    }
    return undefined
  }
  if (typeof value === 'function') {
    try {
      return versionFromValue(value())
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Ancestor directories of the running DSH entry script (up to 8 levels).
 * The entry script is the first non-flag path-like argument, so launchers that
 * put flags such as --expose-internals before the script still resolve the
 * real desktop layout (.../app.asar/dsh/node_modules/@deepseek-ai/.../index.js).
 */
function entryScriptAncestors(argv) {
  const list = Array.isArray(argv) ? argv : process.argv
  let entryScript = ''
  for (let index = 1; index < list.length; index += 1) {
    const raw = list[index]
    if (typeof raw !== 'string' || raw === '' || raw.startsWith('-')) continue
    if (raw.includes('/') || raw.includes('\\') || /\.(?:[cm]?js|node)$/i.test(raw)) {
      entryScript = raw
      break
    }
  }
  if (entryScript === '') {
    const first = optionalText(list?.[1])
    if (first !== undefined && !first.startsWith('-')) entryScript = first
  }
  const dirs = []
  if (entryScript === '') return dirs
  try {
    let cursor = dirname(resolve(entryScript))
    for (let depth = 0; depth < 8; depth += 1) {
      dirs.push(cursor)
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  } catch {
    // Invalid argv path: no installation root can be inferred.
  }
  return dirs
}

/** Whether dir is a package directory directly inside node_modules (scoped or not). */
function isNodeModulesChildDirectory(dir) {
  try {
    return basename(dirname(dir)) === 'node_modules'
  } catch {
    return false
  }
}

/**
 * Installation-root marker package.json candidates for one ancestor directory.
 * The direct `dsh-app-boot/package.json` layout is only offered when the
 * ancestor is not itself a package directory inside node_modules; otherwise
 * `.../node_modules/@deepseek-ai` would be mistaken for the install root (the
 * sibling packages dsh-desktop-host and dsh-app-boot both live there).
 */
function installRootMarkers(cursor) {
  const markers = [
    join(cursor, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'),
    join(cursor, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  ]
  if (!isNodeModulesChildDirectory(cursor)) markers.push(join(cursor, 'dsh-app-boot', 'package.json'))
  return markers
}

/**
 * Infer the running DSH installation root from argv when $DSH_INSTALL_DIR is
 * not exported (desktop/web hosts launched from app.asar). Used by plugin
 * origin classification; runtimeVersion() walks the same markers.
 */
function detectInstallRootFromArgv(argv) {
  for (const cursor of entryScriptAncestors(argv)) {
    const markers = installRootMarkers(cursor)
    if (existsSync(markers[0]) || existsSync(markers[1])) return cursor
    if (markers.length > 2 && existsSync(markers[2])) {
      const pkg = readJsonFileSync(markers[2])
      if (optionalText(pkg?.name) === DSH_APP_BOOT_PACKAGE) return cursor
    }
  }
  return ''
}

/**
 * Resolve the DSH runtime version.
 *
 * Priority: host ctx -> `<profile>/node_modules/@deepseek-ai/dsh-app-boot/
 * package.json` -> `$DSH_INSTALL_DIR` install tree. It never reads a desktop
 * shell version or a profile copy of an unrelated plugin, and returns null
 * instead of throwing when no candidate is readable.
 *
 * @param {*} ctx
 * @param {{ profilePath?: string, profileName?: string, home?: string, env?: Record<string, string | undefined>, argv?: string[], installDir?: string }} [options]
 * @returns {string | null}
 */
export function runtimeVersion(ctx, options = {}) {
  const settings = isRecord(options) ? options : {}
  const probes = ['runtimeVersion', 'dshRuntime', 'dshApp', 'dsh', 'runtime']
  for (const name of probes) {
    const fromService = versionFromValue(tryGet(ctx, name))
    if (fromService !== undefined) return fromService
  }
  for (const name of probes) {
    try {
      const fromProperty = versionFromValue(ctx?.[name])
      if (fromProperty !== undefined) return fromProperty
    } catch {
      // A throwing ctx property is simply unavailable.
    }
  }

  let profileDir = ''
  try {
    profileDir = resolveProfilePath(ctx, settings)
  } catch {
    profileDir = ''
  }
  const env = settings.env ?? process.env
  const installDir = optionalText(settings.installDir) ?? optionalText(env?.DSH_INSTALL_DIR)
  const candidates = []
  // Rule 1: installation directory is authoritative; never let a stale profile
  // copy override the running DSH installation.
  if (installDir !== undefined) {
    candidates.push(join(installDir, '..', 'dsh-app-boot', 'package.json'))
    candidates.push(join(installDir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))
    candidates.push(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    candidates.push(join(installDir, 'package.json'))
  }
  // When DSH_INSTALL_DIR is not exported (e.g. web/desktop host launched via
  // app.asar), walk up from argv[1] to locate the running @deepseek-ai/dsh-app-boot.
  for (const cursor of entryScriptAncestors(settings.argv)) {
    candidates.push(...installRootMarkers(cursor))
  }
  if (profileDir !== '') {
    candidates.push(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))
    candidates.push(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  for (const file of candidates) {
    if (!existsSync(file)) continue
    const parsed = readJsonFileSync(file)
    if (parsed === null) continue
    const fromPackage = versionFromValue(parsed.version)
    if (fromPackage === undefined) continue
    // A bare install-dir package.json is trusted only when it really is the
    // DSH runtime/app-boot package, not an arbitrary monorepo root.
    if (file === join(installDir ?? '', 'package.json')) {
      const packageName = optionalText(parsed.name)
      if (packageName !== DSH_PACKAGE && packageName !== DSH_APP_BOOT_PACKAGE) continue
    }
    return fromPackage
  }
  return null
}

/**
 * Locate the installation-directory copy of one package for shadow detection.
 * The profile copy is never returned. null means "no separate install copy".
 * @param {string} name @param {string} installDir @param {string} profileDir
 * @returns {string | null}
 */
function resolveInstallPackageJson(name, installDir, profileDir) {
  const segments = packageSegments(name)
  if (segments === null || installDir === '') return null
  const profilePackageJson = profileDir === '' ? '' : resolve(join(profileDir, 'node_modules', ...segments, 'package.json'))
  const candidates = [
    join(installDir, 'node_modules', ...segments, 'package.json'),
    join(installDir, ...segments, 'package.json'),
    join(installDir, 'package.json'),
  ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    if (profilePackageJson !== '' && resolve(candidate) === profilePackageJson) continue
    if (candidate === join(installDir, 'package.json')) {
      const parsed = readJsonFileSync(candidate)
      if (parsed === null || optionalText(parsed.name) !== name) continue
    }
    return candidate
  }
  return null
}

/**
 * DSH 0.2.2+ loader / pluginInventory entry ids carry an include: hierarchy
 * prefix (include:slim-accept-dummy), but cordis.patch.yml matches only the
 * bare entry id (slim-accept-dummy); a prefixed patch row never takes effect.
 * Strip only the leading include: prefix. A bare include row and cordis:*
 * container ids stay unchanged so their protection keeps working.
 * @param {unknown} rawId
 * @returns {string}
 */
export function normalizeEntryId(rawId) {
  const id = textOf(rawId)
  if (id.startsWith('include:') && id.length > 'include:'.length) return id.slice('include:'.length)
  return id
}

/**
 * Every safe spelling of one entry id. DSH 0.2.2+ pluginInventory prefixes
 * entry ids with their include: hierarchy, so include:ui-chat must also be
 * compared as ui-chat while the raw value is kept for exact matching.
 * @param {string} entryId
 * @returns {Set<string>}
 */
function entryIdCandidates(entryId) {
  const candidates = new Set()
  if (entryId === '') return candidates
  candidates.add(entryId)
  if (entryId.startsWith('include:')) candidates.add(entryId.slice('include:'.length))
  if (entryId.includes(':')) candidates.add(entryId.slice(entryId.lastIndexOf(':') + 1))
  candidates.delete('')
  return candidates
}

/**
 * Why an entry must not be toggled, or null when it is manageable. Locked
 * families: 轻装 itself, @deepseek-ai/* official core components, cordis /
 * dsh-hmr / dsh-loader infrastructure, the core entry ids, and any row whose
 * disabled value is a !!js expression rather than a boolean.
 * @param {unknown} entry
 * @returns {string | null}
 */
export function protectReasonFor(entry) {
  if (!isRecord(entry)) return null
  const entryId = textOf(entry.entryId) || textOf(entry.id)
  const name = textOf(entry.name).toLowerCase()
  if (entry.expressionManaged === true) return '该插件行由 !!js 表达式控制，禁止改写'
  // DSH may pass new host core rows through loader/inventory without a known
  // core id: never expose a toggle for a caller-declared builtin/system entry.
  if (entry.builtin === true || entry.system === true) return '宿主内置/系统组件，禁止休眠'
  // DSH 0.2.2-rc.5 virtual containers: cordis:include / cordis:group rows and
  // the root include entry are loader/hot-reload infrastructure. Sleeping one
  // unloads the whole profile, so lock them before any package-name heuristic.
  if (name.startsWith('cordis:') || entryId === 'include') return 'DSH 加载器/热重载基础设施，禁止休眠'
  const idCandidates = entryIdCandidates(entryId)
  // 轻装自身 must be reported as such: check it before the generic core list,
  // which also contains plugin-slim.
  if (
    name === 'dsh-plugin-slim' ||
    name === 'plugin-slim' ||
    idCandidates.has('plugin-slim') ||
    idCandidates.has('dsh-plugin-slim')
  ) {
    return '轻装自身，禁止休眠'
  }
  if (entry.unresolvedName === true) return '无法确认所属包的宿主基础行，禁止休眠'
  for (const candidate of idCandidates) {
    if (PROTECTED_ENTRY_IDS.has(candidate)) return '宿主核心组件，休眠会导致 DSH 功能缺失'
  }
  if (name !== '' && PROTECTED_ENTRY_IDS.has(name)) return '宿主核心组件，休眠会导致 DSH 功能缺失'
  if (name.startsWith(PROTECTED_PACKAGE_PREFIX)) return 'DSH 官方核心组件，禁止休眠'
  if (PROTECTED_PACKAGE_NAMES.has(name)) return 'DSH 加载器/热重载基础设施，禁止休眠'
  return null
}

/**
 * Whether an entry must be locked against sleeping. Accepts either an entry row
 * or a bare package name / entry id string.
 * @param {unknown} entry
 * @returns {boolean}
 */
export function isProtectedEntry(entry) {
  if (typeof entry === 'string') return protectReasonFor({ name: entry, entryId: entry }) !== null
  return protectReasonFor(entry) !== null
}

/** Resolve a plain string or localized { zh, en } object to a trimmed string. */
function resolveLocalizedString(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (!isRecord(value)) return undefined
  const keys = [
    ...LOCALIZED_KEY_ORDER.filter((key) => Object.hasOwn(value, key)),
    ...Object.keys(value).filter((key) => !LOCALIZED_KEY_ORDER.includes(key)),
  ]
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

/** Read a package's Chinese locale description (locale/zh*.json), if any. */
async function readLocalizedDescription(packageDir) {
  for (const fileName of LOCALE_ZH_FILES) {
    try {
      const parsed = JSON.parse(await readFile(join(packageDir, 'locale', fileName), 'utf8'))
      const fromMeta = isRecord(parsed) && isRecord(parsed.meta) ? resolveLocalizedString(parsed.meta.description) : undefined
      if (fromMeta !== undefined) return fromMeta
      const direct = isRecord(parsed) ? resolveLocalizedString(parsed.description) : undefined
      if (direct !== undefined) return direct
    } catch {
      // Missing/malformed locale file degrades to package.json description.
    }
  }
  return undefined
}

/** Parse one timestamp-ish value to epoch milliseconds, or null. */
function timestampOfValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const time = Date.parse(value)
    return Number.isNaN(time) ? null : time
  }
  return null
}

/** Header of one listSessions record. */
function sessionHeaderOf(session) {
  return isRecord(session) && isRecord(session.header) ? session.header : {}
}

/** Latest known activity time of one session (updatedAt/lastEventAt). */
function sessionActivityTime(session) {
  const header = sessionHeaderOf(session)
  const row = isRecord(session) ? session : {}
  return (
    timestampOfValue(header.updatedAt) ??
    timestampOfValue(header.lastEventAt) ??
    timestampOfValue(row.updatedAt) ??
    timestampOfValue(row.lastEventAt)
  )
}

/** Creation time of one session (used for ordering when no activity time exists). */
function sessionCreatedTime(session) {
  const header = sessionHeaderOf(session)
  const row = isRecord(session) ? session : {}
  return timestampOfValue(header.createdAt) ?? timestampOfValue(row.createdAt)
}

/** Ordering key: newest activity first, then creation time. */
function sessionSortTime(session) {
  return sessionActivityTime(session) ?? sessionCreatedTime(session)
}

/** Session id of one listSessions record (real shape: { header: { id } }). */
function sessionIdOf(session) {
  if (typeof session === 'string') return session === '' ? undefined : session
  if (!isRecord(session)) return undefined
  if (isRecord(session.header)) {
    const fromHeader = optionalText(session.header.id)
    if (fromHeader !== undefined) return fromHeader
  }
  return optionalText(session.id) ?? optionalText(session.sessionId)
}

/** Event type spellings of a tool result row. @param {string} type */
function isToolResultType(type) {
  return (
    type === 'tool/result' ||
    type === 'tool_result' ||
    type === 'toolResult' ||
    type === 'tool/error' ||
    type === 'tool_error' ||
    type === 'toolError'
  )
}

/**
 * Whether one tool result row reports an error. Real DSH 0.3.0-rc.3
 * `tool/result` rows carry `data.message.isError === true` (the message object
 * holds role/source/toolCallId/content/isError/id); older/derived shapes with
 * `data.isError`, `data.error`, `data.ok === false` or a failed status are
 * tolerated as well.
 * @param {Record<string, unknown>} row @param {Record<string, unknown>} data @param {string} type
 */
function isToolErrorEvent(row, data, type) {
  if (type === 'tool/error' || type === 'tool_error' || type === 'toolError') return true
  if (row.isError === true || data.isError === true) return true
  if (row.error !== undefined && row.error !== null && row.error !== false && row.error !== '') return true
  if (data.error !== undefined && data.error !== null && data.error !== false && data.error !== '') return true
  if (data.ok === false) return true
  const status = textOf(data.status) || textOf(row.status)
  if (status === 'error' || status === 'failed' || status === 'failure') return true
  for (const nested of [data.message, row.message, data.result]) {
    if (!isRecord(nested)) continue
    if (nested.isError === true) return true
    if (
      nested.error !== undefined &&
      nested.error !== null &&
      nested.error !== false &&
      nested.error !== ''
    ) {
      return true
    }
    if (nested.ok === false) return true
    const nestedStatus = textOf(nested.status)
    if (nestedStatus === 'error' || nestedStatus === 'failed' || nestedStatus === 'failure') return true
  }
  return false
}

/**
 * Extract usage rows from one session event log.
 *
 * Tool calls become `{ tool, at }`; error tool/result rows additionally become
 * `{ tool, at, isError: true }` so lib/usage.js can count per-tool failures
 * without re-reading the session corpus.
 *
 * Real persisted tool/call events carry the tool name in event.data.name and
 * the timestamp in event.time (ms epoch). Real DSH 0.3.0-rc.3 PTC sessions
 * additionally emit `tool/ptc-dispatch-start` and `tool/ptc-dispatch` with the
 * same `data.name`; only `tool/ptc-dispatch` is counted (deduplicated by
 * `subCallId`) so one sub-call is never counted twice. `tool/result` rows
 * carry the tool name only indirectly via `data.message.toolCallId`, resolved
 * through the `tool/call` callId map. Unknown event types are never accepted
 * merely because they contain `data.name`.
 *
 * Per-session truncation is reported, never silent (P0-1): once
 * MAX_EVENTS_PER_SESSION rows are kept, any further qualifying row sets
 * `truncated` so the caller can mark usageTruncated and warn. Reaching exactly
 * the cap loses nothing and therefore stays untruncated, matching the
 * loss-only convention of the maxSessions / maxTotalEvents caps.
 * @param {unknown} log
 * @returns {{ events: object[], truncated: boolean }}
 */
function extractToolCallEvents(log) {
  const rows = Array.isArray(log) ? log : isRecord(log) && Array.isArray(log.events) ? log.events : []
  const events = []
  let truncated = false
  const callToolNames = new Map()
  const seenSubCalls = new Map()
  const pushEvent = (event) => {
    if (events.length >= MAX_EVENTS_PER_SESSION) {
      truncated = true
      return false
    }
    events.push(event)
    return true
  }
  for (const row of rows) {
    if (!isRecord(row)) continue
    const type = textOf(row.type) || textOf(row.kind)
    const typeIndicatesToolCall = type === 'tool/call' || type === 'tool_call' || type === 'toolCall'
    const typeIndicatesToolResult = isToolResultType(type)
    const typeIndicatesPtcDispatch = type === 'tool/ptc-dispatch'
    // Reject session/message/tool-progress/ptc-dispatch-start and every other
    // unknown event type even when it happens to carry data.name.
    if (!typeIndicatesToolCall && !typeIndicatesToolResult && !typeIndicatesPtcDispatch) continue
    const data = isRecord(row.data) ? row.data : isRecord(row.payload) ? row.payload : {}
    const rawTime = row.time ?? row.at ?? row.timestamp ?? row.createdAt
    let at = rawTime
    if (typeof rawTime === 'number' && Number.isFinite(rawTime)) at = new Date(rawTime).toISOString()
    const message = isRecord(data.message) ? data.message : isRecord(row.message) ? row.message : null

    if (typeIndicatesToolCall) {
      const tool =
        optionalText(row.tool) ??
        optionalText(data.tool) ??
        optionalText(data.toolName) ??
        optionalText(data.name)
      const callId =
        optionalText(data.id) ??
        optionalText(data.callId) ??
        optionalText(data.toolCallId) ??
        optionalText(row.id) ??
        optionalText(row.callId)
      if (callId !== undefined && tool !== undefined) callToolNames.set(callId, tool)
      if (tool === undefined) continue
      if (!pushEvent({ tool, at })) break
      continue
    }

    if (typeIndicatesPtcDispatch) {
      const subCallId = optionalText(data.subCallId) ?? optionalText(row.subCallId)
      const isError = isToolErrorEvent(row, data, type)
      const existing = subCallId !== undefined ? seenSubCalls.get(subCallId) : undefined
      if (existing !== undefined) {
        // Same PTC sub-call: never count the call twice. If the duplicate
        // carries the error flag, still surface one error row for the call.
        if (isError && existing.errorEmitted !== true) {
          existing.errorEmitted = true
          if (!pushEvent({ tool: existing.tool, at, isError: true })) break
        }
        continue
      }
      const callId = optionalText(data.callId) ?? optionalText(data.toolCallId) ?? optionalText(data.id)
      const tool =
        optionalText(row.tool) ??
        optionalText(data.tool) ??
        optionalText(data.toolName) ??
        optionalText(data.name) ??
        (callId !== undefined ? callToolNames.get(callId) : undefined)
      if (tool === undefined) continue
      if (subCallId !== undefined) seenSubCalls.set(subCallId, { tool, errorEmitted: isError })
      if (!pushEvent({ tool, at })) break
      if (isError && !pushEvent({ tool, at, isError: true })) break
      continue
    }

    // tool/result family: only error results emit an error row; the call
    // itself was already counted by the matching tool/call event.
    if (!isToolErrorEvent(row, data, type)) continue
    const directTool =
      optionalText(row.tool) ??
      optionalText(data.tool) ??
      optionalText(data.toolName) ??
      optionalText(data.name) ??
      (message !== null ? optionalText(message.name) : undefined)
    const resultCallId =
      (message !== null ? optionalText(message.toolCallId) : undefined) ??
      optionalText(data.toolCallId) ??
      optionalText(data.callId)
    const tool =
      directTool ?? (resultCallId !== undefined ? callToolNames.get(resultCallId) : undefined)
    if (tool === undefined) continue
    if (!pushEvent({ tool, at, isError: true })) break
  }
  return { events, truncated }
}

/**
 * Package-name keys of the dependency groups one package.json declares. Only
 * plain string-keyed records are read (no recursion into transitive deps); a
 * package.json without any dependency group returns undefined so the caller can
 * keep the field absent instead of inventing an empty declaration.
 * @param {Record<string, unknown>} parsed
 * @returns {{ dependencies: string[], peerDependencies: string[], optionalDependencies: string[] } | undefined}
 */
function declaredDependenciesOf(parsed) {
  const out = { dependencies: [], peerDependencies: [], optionalDependencies: [] }
  let found = false
  for (const group of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const value = parsed[group]
    if (!isRecord(value)) continue
    found = true
    for (const name of Object.keys(value)) {
      if (typeof name === 'string' && name !== '') out[group].push(name)
    }
    out[group].sort()
  }
  return found ? out : undefined
}

/**
 * Package names declared by `dsh.profile.bundles`, or null when the field is
 * absent. Used to annotate profile-dependency-only rows that the 0.3 bundle
 * gate skipped.
 * @param {unknown} parsed
 * @returns {Set<string> | null}
 */
function declaredProfileBundleNames(parsed) {
  if (!isRecord(parsed) || !isRecord(parsed.dsh) || !isRecord(parsed.dsh.profile)) return null
  if (!Object.hasOwn(parsed.dsh.profile, 'bundles')) return null
  const bundles = parsed.dsh.profile.bundles
  const names = new Set()
  const add = (value) => {
    if (typeof value === 'string') {
      const text = value.trim()
      if (text !== '') names.add(text)
      return
    }
    if (!isRecord(value)) return
    for (const key of ['name', 'package', 'bundle', 'entryId', 'id']) {
      if (typeof value[key] === 'string' && value[key].trim() !== '') names.add(value[key].trim())
    }
  }
  if (Array.isArray(bundles)) {
    for (const item of bundles) add(item)
  } else if (isRecord(bundles)) {
    for (const [key, value] of Object.entries(bundles)) {
      add(key)
      add(value)
    }
  } else {
    add(bundles)
  }
  return names
}

/**
 * Build the host adapter for one plugin load.
 *
 * Returned adapter (all methods defensive, none throwing):
 * - profilePath(), patchPath(), dataRoot()
 * - readUserProtected() / writeUserProtected(ids) for the persisted protection list;
 * - listEntries() -> { entries, warnings } with protected/protectReason/canToggle
 *   computed locally;
 * - listTools() -> { tools, warnings } rows keeping name/description/parameters/
 *   deferLoading/owner;
 * - sessionEvents() -> AsyncIterable | null (null means usage unknown);
 * - warnings getter / takeWarnings();
 * - getDiagnostics() -> { entriesDegraded, toolsDegraded, usageTruncated, toolsProbeDetail }
 *   (structured facts for the report's dataComplete / usageWindowLabel).
 *
 * @param {*} ctx
 * @param {{ profilePath?: string, patchPath?: string, home?: string, env?: Record<string, string | undefined>, argv?: string[] }} [options]
 * @returns {object}
 */
export function createHostAdapter(ctx, options = {}) {
  const settings = isRecord(options) ? options : {}
  /** @type {string[]} */
  const warnings = []

  const boundedWarning = (message) => {
    const text = String(message ?? '')
    return text.length <= MAX_WARNING_CHARS ? text : text.slice(0, MAX_WARNING_CHARS - 1) + '…'
  }

  const warn = (message) => {
    const bounded = boundedWarning(message)
    if (bounded === '' || warnings.includes(bounded) || warnings.length >= MAX_WARNINGS) return
    warnings.push(bounded)
  }

  /**
   * Per-call warning collector for listEntries/listTools. When a caller passes
   * `{ onWarning }`, warnings stay isolated to that call (task 21 P2-B) instead
   * of racing through the shared warning buffer; legacy callers keep the old
   * shared-buffer behaviour.
   */
  const createCallWarnings = (options) => {
    const onWarning = isRecord(options) && typeof options.onWarning === 'function' ? options.onWarning : null
    const local = []
    const note = (message) => {
      const bounded = boundedWarning(message)
      if (bounded === '' || local.includes(bounded) || local.length >= MAX_WARNINGS) return
      local.push(bounded)
      if (onWarning !== null) onWarning(bounded)
      else warn(bounded)
    }
    return { local, note, isolated: onWarning !== null }
  }

  const snapshotWarnings = () => [...warnings]
  const takeWarnings = () => {
    const out = [...warnings]
    warnings.length = 0
    return out
  }

  /**
   * Structured degradation flags for the latest report cycle. Each list call
   * overwrites its own flag, so getDiagnostics() always describes the facts of
   * the most recent collection instead of accumulated history; usageTruncated is
   * set while the session stream is consumed.
   */
  const diagnostics = {
    entriesDegraded: false,
    toolsDegraded: false,
    usageTruncated: false,
    toolsProbeDetail: null,
  }

  const getDiagnostics = () => ({
    entriesDegraded: diagnostics.entriesDegraded === true,
    toolsDegraded: diagnostics.toolsDegraded === true,
    usageTruncated: diagnostics.usageTruncated === true,
    toolsProbeDetail: typeof diagnostics.toolsProbeDetail === 'string' ? diagnostics.toolsProbeDetail : null,
  })

  const profileDir = () => {
    try {
      return resolveProfilePath(ctx, settings)
    } catch {
      return ''
    }
  }

  const patchFile = () => {
    try {
      return resolvePatchPath(ctx, settings)
    } catch {
      return ''
    }
  }

  const env = settings.env ?? process.env
  const installDir =
    optionalText(settings.installDir) ?? optionalText(env?.DSH_INSTALL_DIR) ?? detectInstallRootFromArgv(settings.argv)

  /** Add protected/protectReason/canToggle plus the shared runtime facts. */
  const withProtection = (entry, context = {}) => {
    const protectReason = protectReasonFor(entry)
    return {
      ...entry,
      protected: protectReason !== null,
      protectReason,
      canToggle: protectReason === null,
      runtimeVersion: context.runtimeVersion ?? null,
      compatibilityExemptions: isRecord(context.exemptions) ? context.exemptions : {},
    }
  }

  /**
   * Read `<profile>/compatibility.json` (`{"name@version": ["runtime"]}`).
   * A missing or malformed file degrades to an empty exemption table.
   * @returns {Promise<Record<string, string[]>>}
   */
  const readCompatibilityExemptions = async () => {
    const dir = profileDir()
    if (dir === '') return {}
    try {
      const parsed = JSON.parse(await readFile(join(dir, 'compatibility.json'), 'utf8'))
      const source = isRecord(parsed) && isRecord(parsed.exemptions) ? parsed.exemptions : parsed
      if (!isRecord(source)) return {}
      const out = {}
      for (const [key, value] of Object.entries(source)) {
        if (key === '') continue
        if (Array.isArray(value)) out[key] = value.filter((entry) => typeof entry === 'string' && entry !== '')
        else if (typeof value === 'string' && value !== '') out[key] = [value]
      }
      return out
    } catch {
      return {}
    }
  }

  /**
   * Read installed package metadata in one package.json pass: version,
   * Chinese-first description, declared dependencies, the DSH client panel
   * marker, top-level engines, DSH peer dependencies, `dsh.bundle`, the safe
   * community `issuesUrl` and the package.json mtime (`installedAt`). It also
   * compares the profile copy with the same package under `$DSH_INSTALL_DIR` to
   * expose profile shadowing and installation-bundle membership.
   */
  const readPackageMeta = async (name, metaCache, profileDeps) => {
    const segments = packageSegments(name)
    const dir = profileDir()
    if (segments === null || (dir === '' && installDir === '')) return undefined
    if (metaCache.has(name)) return metaCache.get(name)
    const rootPackageName = segments.join('/')
    const packageDir = dir !== '' ? join(dir, 'node_modules', ...segments) : ''
    const packageJsonPath = packageDir !== '' ? join(packageDir, 'package.json') : ''
    let version
    let description
    let rawDescription
    let keywords
    let declaredDependencies
    let hasClientPanel
    let engines
    let peerDependencies
    let dsh
    let installedAt
    let profileVersion
    let issuesUrl = null
    let repoUrl = null
    let declaredSkills
    if (packageJsonPath !== '') {
      try {
        const parsed = JSON.parse(await readFile(packageJsonPath, 'utf8'))
        if (isRecord(parsed)) {
          profileVersion = optionalText(parsed.version)
          version = profileVersion
          description = resolveLocalizedString(parsed.description)
          rawDescription = resolveLocalizedString(parsed.description)
          keywords = normalizePackageKeywords(parsed.keywords)
          declaredDependencies = declaredDependenciesOf(parsed)
          engines = isRecord(parsed.engines) ? parsed.engines : undefined
          peerDependencies = isRecord(parsed.peerDependencies) ? parsed.peerDependencies : undefined
          dsh = isRecord(parsed.dsh) ? parsed.dsh : undefined
          issuesUrl = extractSafeIssuesUrl(parsed)
          repoUrl = extractSafeRepoUrl(parsed)
          if (isRecord(parsed.dsh)) declaredSkills = parsed.dsh.skills
          // A panel is declared only by a real, non-empty dsh.client value. false,
          // null, '' and a missing dsh field all mean "no declared panel".
          hasClientPanel =
            isRecord(parsed.dsh) &&
            parsed.dsh.client !== undefined &&
            parsed.dsh.client !== null &&
            parsed.dsh.client !== false &&
            parsed.dsh.client !== ''
        }
        try {
          const info = await stat(packageJsonPath)
          installedAt = info.mtime.toISOString()
        } catch {
          installedAt = undefined
        }
      } catch {
        // Missing package.json degrades silently; locale/zh*.json may still exist.
      }
    }
    const localized = packageDir !== '' ? await readLocalizedDescription(packageDir) : undefined
    const finalDescription = localized ?? description
    const skills = packageDir !== '' ? await scanPluginSkills(packageDir, declaredSkills) : []
    let installVersion
    let shadowedByProfile = false
    const installPackageJson = resolveInstallPackageJson(name, installDir, dir)
    if (installPackageJson !== null) {
      const installedManifest = readJsonFileSync(installPackageJson)
      if (installedManifest !== null) installVersion = optionalText(installedManifest.version)
    }
    if (profileVersion !== undefined && installVersion !== undefined && profileVersion !== installVersion) {
      shadowedByProfile = true
    }
    // A package that physically exists in the DSH installation tree and is NOT
    // a direct dependency of the active profile is an installation bundle. The
    // profile dependency set is scoped to the current listEntries() call so
    // concurrent calls can never pollute each other. A plain third-party plugin
    // carrying the standard Cordis `dsh.bundle` field is definitely not one.
    const installationBundle =
      installPackageJson !== null && !profileDeps.has(name) && !profileDeps.has(rootPackageName)
    if (
      version === undefined &&
      finalDescription === undefined &&
      rawDescription === undefined &&
      keywords === undefined &&
      declaredDependencies === undefined &&
      hasClientPanel === undefined &&
      engines === undefined &&
      peerDependencies === undefined &&
      dsh === undefined &&
      issuesUrl === null &&
      repoUrl === null &&
      skills.length === 0 &&
      installedAt === undefined &&
      installationBundle !== true &&
      installVersion === undefined
    ) {
      return undefined
    }
    const meta = {
      version: version ?? installVersion,
      description: finalDescription,
      rawDescription,
      keywords,
      declaredDependencies,
      hasClientPanel,
      engines,
      peerDependencies,
      dsh,
      installationBundle,
      issuesUrl,
      repoUrl,
      skills,
      installedAt,
      profileVersion,
      installVersion,
      shadowedByProfile,
    }
    metaCache.set(name, meta)
    return meta
  }

  /**
   * Read-only, sanitized plugin origin classification:
   * local (dev spec / local source / symlink escaping node_modules & install) ->
   * official (@deepseek-ai/* or builtin/system/installationBundle) -> community.
   * Only the enum leaves this function; no local path is ever returned.
   */
  const pluginOriginFor = async (entry, profileDepSpecs, symlinkCache) => {
    const entryName = textOf(entry?.name)
    const entryId = textOf(entry?.entryId) || textOf(entry?.id)
    const lookupNames = []
    for (const candidate of [entryName, entryId]) {
      if (candidate === '') continue
      lookupNames.push(candidate)
      const segments = packageSegments(candidate)
      if (segments !== null) lookupNames.push(segments.join('/'))
    }
    for (const candidate of lookupNames) {
      if (isLocalDependencySpec(profileDepSpecs instanceof Map ? profileDepSpecs.get(candidate) : undefined)) {
        return 'local'
      }
    }
    if (entry?.source === 'local') return 'local'
    const packageName = entryName !== '' ? entryName : entryId
    const lowerName = packageName.toLowerCase()
    const isOfficialFlag =
      lowerName.startsWith('@deepseek-ai/') ||
      entry?.builtin === true ||
      entry?.system === true ||
      entry?.installationBundle === true
    // Without a known DSH installDir, an official/builtin symlink pointing into
    // the desktop runtime tree must not be misclassified as a local dev link (P1-6).
    const skipSymlinkLocalCheck =
      isOfficialFlag && (entry?.builtin === true || entry?.system === true || entry?.installationBundle === true || installDir === '')
    if (packageName !== '' && !skipSymlinkLocalCheck) {
      const segments = packageSegments(packageName)
      const rootName = segments !== null ? segments.join('/') : packageName
      // Deduplicate duplicate package names and bound concurrency: the cache
      // stores the in-flight Promise so N entries resolve one symlink once.
      let pendingSymlink = symlinkCache.get(rootName)
      if (pendingSymlink === undefined) {
        pendingSymlink = packageSymlinkIsLocal(profileDir(), installDir, rootName).catch(() => false)
        symlinkCache.set(rootName, pendingSymlink)
      }
      if ((await pendingSymlink) === true) return 'local'
    }
    if (isOfficialFlag) {
      return 'official'
    }
    return 'community'
  }

  const enrich = async (entries, metaCache, profileDeps, profileDepSpecs, symlinkCache) => {
    const metas = new Array(entries.length)
    const pendingByName = new Map()
    let cursor = 0
    const readForEntry = (entry) => {
      const name = entry.name
      let pending = pendingByName.get(name)
      if (pending === undefined) {
        pending = readPackageMeta(name, metaCache, profileDeps).catch(() => undefined)
        pendingByName.set(name, pending)
      }
      return pending
    }
    const worker = async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= entries.length) return
        metas[index] = await readForEntry(entries[index])
      }
    }
    const workers = Math.min(ENRICH_CONCURRENCY, entries.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      const meta = metas[index]
      if (meta === undefined) continue
      if (entry.version === undefined && meta.version !== undefined) entry.version = meta.version
      if (entry.description === undefined && meta.description !== undefined) entry.description = meta.description
      if (entry.rawDescription === undefined && meta.rawDescription !== undefined) entry.rawDescription = meta.rawDescription
      if (entry.keywords === undefined && meta.keywords !== undefined) entry.keywords = meta.keywords
      if (entry.declaredDependencies === undefined && meta.declaredDependencies !== undefined) {
        entry.declaredDependencies = meta.declaredDependencies
      }
      if (entry.hasClientPanel === undefined && meta.hasClientPanel !== undefined) entry.hasClientPanel = meta.hasClientPanel
      if (entry.engines === undefined && meta.engines !== undefined) entry.engines = meta.engines
      if (entry.peerDependencies === undefined && meta.peerDependencies !== undefined) {
        entry.peerDependencies = meta.peerDependencies
      }
      if (entry.dsh === undefined && meta.dsh !== undefined) entry.dsh = meta.dsh
      if (entry.installationBundle === undefined) entry.installationBundle = meta.installationBundle === true
      if (entry.issuesUrl === undefined) entry.issuesUrl = meta.issuesUrl
      if (entry.repoUrl === undefined) entry.repoUrl = meta.repoUrl
      if (!Array.isArray(entry.skills)) entry.skills = meta.skills
      if (entry.installedAt === undefined && meta.installedAt !== undefined) entry.installedAt = meta.installedAt
      if (entry.profileVersion === undefined && meta.profileVersion !== undefined) entry.profileVersion = meta.profileVersion
      if (entry.installVersion === undefined && meta.installVersion !== undefined) entry.installVersion = meta.installVersion
      if (entry.shadowedByProfile !== true) entry.shadowedByProfile = meta.shadowedByProfile === true
    }
    for (const entry of entries) {
      if (entry.repoUrl === undefined) entry.repoUrl = null
      if (!Array.isArray(entry.skills)) entry.skills = []
    }
    await mapWithConcurrency(entries, ENRICH_CONCURRENCY, async (entry) => {
      if (!isRecord(entry)) return
      entry.pluginOrigin = await pluginOriginFor(entry, profileDepSpecs, symlinkCache)
    })
    return entries
  }

  /** Insert one entry, keeping the highest-priority source for a duplicate id. */
  const pushEntry = (entries, entry) => {
    if (!isRecord(entry) || entry.entryId === '') return
    const index = entries.findIndex((existing) => existing.entryId === entry.entryId)
    if (index < 0) {
      entries.push(entry)
      return
    }
    if (entries[index].source !== 'loader' && entry.source === 'loader') entries[index] = entry
  }

  /**
   * Tier 1 row: loader.entries() item. A cordis loader Entry keeps the patch row
   * in entry.options: the module specifier is entry.options.name, the entry id
   * is entry.id. Groups are skipped. When no module specifier can be resolved
   * the row is flagged unresolvedName so protectReasonFor() locks it as a host
   * base row instead of exposing it as a toggleable plugin.
   */
  const normalizeLoaderEntry = (row) => {
    if (!isRecord(row)) return null
    const rowOptions = isRecord(row.options) ? row.options : {}
    const group = rowOptions.group ?? row.group
    if (group !== undefined && group !== null && group !== false && group !== '' && group !== 0) return null
    // The patch-row id (rowOptions.id) is normally already bare; runtime ids may
    // carry the include: hierarchy prefix and must be normalized for the write.
    const entryId = normalizeEntryId(
      optionalText(rowOptions.id) ?? optionalText(row.id) ?? optionalText(row.entryId) ?? optionalText(row.name) ?? '',
    )
    if (entryId === '') return null
    const packageName =
      optionalText(row.name) ??
      optionalText(rowOptions.name) ??
      optionalText(rowOptions.moduleName) ??
      optionalText(rowOptions.package)
    // The runtime Entry keeps the live switch in entry.disabled; options.disabled
    // is only the patch-row config and can be undefined while the entry is slept.
    const runtimeDisabled = row.disabled
    const optionDisabled = rowOptions.disabled
    const enabled = typeof runtimeDisabled === 'boolean' ? !runtimeDisabled : optionDisabled !== true
    const expressionManaged = optionDisabled !== undefined && optionDisabled !== null && typeof optionDisabled !== 'boolean'
    const meta = isRecord(row.meta) ? row.meta : {}
    // New host core rows may arrive without a known core id: keep the host's
    // builtin/system flag so protectReasonFor() can lock them.
    const builtin = row.builtin === true || rowOptions.builtin === true
    const system = row.system === true || rowOptions.system === true
    // An explicit installation marker is authoritative. The ordinary Cordis
    // `dsh.bundle` manifest field is deliberately ignored here (and in
    // lib/compat.js): community bundles are installable, not built-in.
    const explicitInstallationBundle =
      row.installationBundle === true ||
      rowOptions.installationBundle === true ||
      builtin ||
      row.origin === 'installation' ||
      rowOptions.origin === 'installation' ||
      row.source === 'installation'
    const fiberPhase =
      row.fiberPhase !== undefined
        ? row.fiberPhase
        : isRecord(row.meta) && row.meta.fiberPhase !== undefined
          ? row.meta.fiberPhase
          : undefined
    const source = row.source === 'local' || rowOptions.source === 'local' ? 'local' : 'loader'
    return {
      entryId,
      name: packageName ?? entryId,
      version: optionalText(row.version) ?? optionalText(meta.version),
      description: optionalText(row.description) ?? resolveLocalizedString(meta.description),
      enabled,
      expressionManaged,
      ...(builtin ? { builtin: true } : {}),
      ...(system ? { system: true } : {}),
      ...(explicitInstallationBundle ? { installationBundle: true } : {}),
      ...(fiberPhase === undefined ? {} : { fiberPhase }),
      source,
      unresolvedName: packageName === undefined,
    }
  }

  /**
   * Read plugin rows declared by a parsed patch document (insert rows included).
   * Top-level id-only rows (`- id: x` + `disabled: true`) are collected and
   * merged with the insert/name row they target, matching readPatchRowStates().
   * When `knownNames` is supplied (static fallback: installed profile package
   * names), a top-level id-only row that matches no known package and no
   * declared row is ignored so it never becomes a phantom plugin entry.
   */
  const patchEntries = (document, knownNames) => {
    const rows = Array.isArray(document) ? document : isRecord(document) ? [document] : []
    let known = null
    if (knownNames instanceof Map || knownNames instanceof Set) {
      known = new Set()
      for (const key of knownNames.keys()) {
        const text = optionalText(key)
        if (text === undefined) continue
        known.add(normalizeEntryId(text))
        const segments = packageSegments(text)
        if (segments !== null) known.add(normalizeEntryId(segments.join('/')))
      }
    }
    /** @type {{ entryId: string, name: string, packageName?: string, declared: boolean, disabled: unknown }[]} */
    const records = []
    const indexById = new Map()
    const collect = (item, fromInsert) => {
      if (!isRecord(item)) return
      const packageName = optionalText(item.name)
      const rawId = optionalText(item.id)
      if (rawId === undefined && packageName === undefined) return
      const entryId = normalizeEntryId(rawId ?? packageName ?? '')
      if (entryId === '') return
      const name = packageName ?? entryId
      const normalizedName = normalizeEntryId(name)
      const knownMatch =
        packageName === undefined && known !== null && (known.has(entryId) || known.has(normalizedName))
      // Merge strictly by entryId so distinct instances of the same package
      // under different ids are never collapsed or cross-toggled (Track C-2 P1-1).
      let record = indexById.get(entryId)
      if (record === undefined) {
        record = { entryId, name, packageName: packageName ?? (knownMatch ? name : undefined), declared: false, disabled: undefined }
        records.push(record)
        indexById.set(entryId, record)
      } else if (packageName !== undefined) {
        record.name = packageName
        record.packageName = packageName
      } else if (knownMatch && record.packageName === undefined) {
        record.packageName = record.name
      }
      if (packageName !== undefined || fromInsert || knownMatch) record.declared = true
      // Later rows for one entry override the configured state; an insert
      // container row without a `disabled` key never erases an explicit toggle.
      if (Object.hasOwn(item, 'disabled')) record.disabled = item.disabled
    }
    for (const row of rows) {
      if (!isRecord(row)) continue
      const isPureContainer =
        Array.isArray(row.insert) && optionalText(row.name) === undefined && !Object.hasOwn(row, 'disabled')
      if (!isPureContainer && (optionalText(row.id) !== undefined || optionalText(row.name) !== undefined)) {
        collect(row, false)
      }
      if (Array.isArray(row.insert)) for (const inserted of row.insert) collect(inserted, true)
    }
    const out = []
    for (const record of records) {
      if (!record.declared) continue
      const disabled = record.disabled
      out.push({
        entryId: record.entryId,
        name: record.name,
        enabled: disabled !== true,
        expressionManaged: disabled !== undefined && disabled !== null && typeof disabled !== 'boolean',
        configuredEnabled: disabled !== true,
        configuredDisabled: typeof disabled === 'boolean' ? disabled : null,
        source: 'patch',
        unresolvedName: record.packageName === undefined,
      })
    }
    return out
  }

  /**
   * Read the configured `disabled` state of patch rows, keyed by row id, row
   * name and package root name. Used by supplementProfileDependencies so an
   * explicitly disabled package keeps its honest user-slept state instead of
   * being reported only as a bundle-gate skip. Missing/malformed files degrade
   * to an empty map.
   * @returns {Promise<Map<string, { entryId: string, configuredDisabled: boolean | null, expressionManaged: boolean }>>}
   */
  const readPatchRowStates = async () => {
    const states = new Map()
    const file = patchFile()
    if (file === '') return states
    let content
    try {
      content = await readFile(file, 'utf8')
    } catch {
      return states
    }
    if (content.trim() === '') return states
    let document
    try {
      const parsedDocument = parseDocument(content)
      if (parsedDocument.errors.length > 0) return states
      document = parsedDocument.toJS({ maxAliasCount: 100 })
    } catch {
      return states
    }
    const rows = Array.isArray(document) ? document : isRecord(document) ? [document] : []
    /** @type {{ entryId: string, rawId?: string, rawName?: string, disabled: unknown, hasDisabled: boolean }[]} */
    const records = []
    const byId = new Map()
    const addRow = (item) => {
      if (!isRecord(item)) return
      const rawId = optionalText(item.id)
      const rawName = optionalText(item.name)
      if (rawId === undefined && rawName === undefined) return
      const key = normalizeEntryId(rawId ?? rawName ?? '')
      if (key === '') return
      let record = byId.get(key)
      if (record === undefined) {
        record = { entryId: rawId !== undefined ? normalizeEntryId(rawId) : '', rawId, rawName, disabled: undefined, hasDisabled: false }
        records.push(record)
        byId.set(key, record)
      } else {
        if (rawId !== undefined && record.entryId === '') record.entryId = normalizeEntryId(rawId)
        if (rawName !== undefined) record.rawName = rawName
      }
      if (Object.hasOwn(item, 'disabled')) {
        record.disabled = item.disabled
        record.hasDisabled = true
      }
    }
    for (const row of rows) {
      if (!isRecord(row)) continue
      const isPureContainer =
        Array.isArray(row.insert) && optionalText(row.name) === undefined && !Object.hasOwn(row, 'disabled')
      if (!isPureContainer && (optionalText(row.id) !== undefined || optionalText(row.name) !== undefined)) {
        addRow(row)
      }
      if (Array.isArray(row.insert)) {
        for (const inserted of row.insert) addRow(inserted)
      }
    }
    for (const record of records) {
      const disabled = record.hasDisabled ? record.disabled : undefined
      const state = {
        entryId: record.entryId,
        configuredDisabled: typeof disabled === 'boolean' ? disabled : null,
        expressionManaged: disabled !== undefined && disabled !== null && typeof disabled !== 'boolean',
      }
      for (const key of [record.rawId, record.rawName]) {
        if (key !== undefined) states.set(normalizeEntryId(key), state)
      }
      const packageName = record.rawName ?? record.rawId
      const segments = packageName === undefined ? null : packageSegments(packageName)
      if (segments !== null) states.set(segments.join('/'), state)
    }
    return states
  }

  /**
   * After loader / pluginInventory returns a non-empty entry list, merge in
   * profile dependencies that are installed under node_modules but missing
   * from the loader view (e.g. packages skipped by the DSH 0.3 bundle gate so
   * they never became loader rows). Existing names/entryIds always win.
   * @param {object[]} entries
   * @param {Map<string, object>} metaCache
   * @param {Set<string>} profileDeps
   * @param {unknown} parsedProfile
   * @param {string} dir
   */
  const supplementProfileDependencies = async (entries, metaCache, profileDeps, parsedProfile, dir) => {
    if (dir === '' || !isRecord(parsedProfile) || !isRecord(parsedProfile.dependencies)) return
    const seenNames = new Set()
    for (const entry of entries) {
      if (!isRecord(entry)) continue
      for (const value of [entry.name, entry.entryId]) {
        if (typeof value !== 'string' || value === '') continue
        seenNames.add(value)
        const segments = packageSegments(value)
        if (segments !== null) seenNames.add(segments.join('/'))
      }
    }
    const bundleNames = declaredProfileBundleNames(parsedProfile)
    const patchStates = await readPatchRowStates()
    for (const depName of Object.keys(parsedProfile.dependencies)) {
      if (typeof depName !== 'string' || depName === '') continue
      const segments = packageSegments(depName)
      if (segments === null) continue
      const rootName = segments.join('/')
      if (seenNames.has(depName) || seenNames.has(rootName)) continue
      let manifest = null
      try {
        const raw = await readFile(join(dir, 'node_modules', ...segments, 'package.json'), 'utf8')
        const parsed = JSON.parse(raw)
        if (isRecord(parsed)) manifest = parsed
      } catch {
        manifest = null
      }
      if (!isRecord(manifest)) continue
      const spec = parsedProfile.dependencies[depName]
      const version =
        optionalText(manifest.version) ??
        (typeof spec === 'string' && CONCRETE_VERSION.test(spec) ? spec : undefined)
      const patchState = patchStates.get(depName) ?? patchStates.get(rootName)
      if (patchState !== undefined && patchState.configuredDisabled === true) {
        // The user explicitly slept this package in cordis.patch.yml: keep the
        // patch row id, disabled configuration state and the honest sleeping
        // verdict instead of conflating it with a notInBundles gate skip.
        const patchEntryId = patchState.entryId !== '' ? patchState.entryId : depName
        pushEntry(entries, {
          entryId: patchEntryId,
          name: depName,
          version,
          enabled: false,
          configuredEnabled: false,
          configuredDisabled: true,
          expressionManaged: patchState.expressionManaged === true,
          source: 'patch',
          unresolvedName: false,
        })
        seenNames.add(depName)
        seenNames.add(rootName)
        seenNames.add(patchEntryId)
        profileDeps.add(depName)
        continue
      }
      const notInBundles = bundleNames !== null && !bundleNames.has(depName) && !bundleNames.has(rootName)
      pushEntry(entries, {
        entryId: depName,
        name: depName,
        version,
        enabled: false,
        configuredEnabled: true,
        expressionManaged: patchState !== undefined && patchState.expressionManaged === true,
        fromProfileDepsOnly: true,
        ...(notInBundles ? { notInBundles: true } : {}),
        source: 'npm',
        unresolvedName: false,
      })
      seenNames.add(depName)
      seenNames.add(rootName)
      profileDeps.add(depName)
    }
  }

  /**
   * List plugin entries through the cross-version chain:
   * loader.entries() -> pluginInventory.list() -> static profile read.
   * Passing `{ onWarning }` isolates warnings to this call (task 21 P2-B).
   * @param {{ onWarning?: (message: string) => void }} [options]
   * @returns {Promise<{ entries: object[], warnings: string[], diagnostics: { entriesDegraded: boolean }, runtimeVersion: string | null, exemptions: object }>}
   */
  const listEntries = async (options) => {
    const callWarnings = createCallWarnings(options)
    const note = callWarnings.note
    /** @type {object[]} */
    const entries = []
    // Per-call metadata cache and profile dependency set so concurrent
    // listEntries() calls (/quick-check + /report) stay completely isolated.
    const metaCache = new Map()
    const profileDeps = new Set()
    const profileDepSpecs = new Map()
    const pluginOriginSymlinkCache = new Map()
    const dir = profileDir()
    let profilePackageParsed = null
    let profilePackageRead = false
    let profilePackageReadError = ''
    if (dir !== '') {
      try {
        const parsed = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
        profilePackageParsed = parsed
        profilePackageRead = true
        if (isRecord(parsed)) {
          for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
            if (!isRecord(parsed[group])) continue
            for (const [name, spec] of Object.entries(parsed[group])) {
              if (name === '') continue
              profileDeps.add(name)
              if (typeof spec === 'string') {
                const previous = profileDepSpecs.get(name)
                // A local dev spec (link:/file:/workspace:/portal:) from any
                // dependency group must win over a registry version spec
                // (task 21 P2-4).
                if (previous === undefined || (!isLocalDependencySpec(previous) && isLocalDependencySpec(spec))) {
                  profileDepSpecs.set(name, spec)
                }
              }
            }
          }
        }
      } catch (error) {
        profilePackageReadError = describeError(error)
      }
    }
    const runtimeVersionValue = runtimeVersion(ctx, settings)
    const exemptions = await readCompatibilityExemptions()
    const protectionContext = { runtimeVersion: runtimeVersionValue, exemptions }
    // A report that lost its plugin table must say so instead of looking clean.
    // A usable tier (loader list / inventory rows / the static profile) counts as
    // a complete read even when it legitimately returns zero plugins.
    let sawEntrySource = false
    let callEntriesDegraded = false
    // DSH 0.3.0-rc.3 stores the Computer Use switch in ui-cua.config.enabled
    // (default true, volatile) without disabling the ui-cua row. Capture an
    // explicit boolean so the overlap engine can tell "CUA switched off" from
    // "ui-cua row loaded"; null means the host gave no switch evidence.
    let cuaEnabledState = null
    const captureCuaSwitchState = (row, entry) => {
      if (!isRecord(row) || !isRecord(entry)) return
      if (entry.entryId !== 'ui-cua' && entry.name !== '@deepseek-ai/dsh-cua') return
      const rowOptions = isRecord(row.options) ? row.options : {}
      const rawConfig = isRecord(rowOptions.config) ? rowOptions.config : null
      if (rawConfig !== null && typeof rawConfig.enabled === 'boolean') cuaEnabledState = rawConfig.enabled
    }
    /** Single exit for every success path: per-call diagnostics/warnings stay consistent even when loader/inventory return early (task 21 P1-A). */
    const finalizeEntriesResult = () => {
      callEntriesDegraded = !sawEntrySource
      diagnostics.entriesDegraded = callEntriesDegraded
      return {
        entries: entries.map((entry) => withProtection(entry, protectionContext)),
        warnings: callWarnings.isolated ? [] : snapshotWarnings(),
        diagnostics: { entriesDegraded: callEntriesDegraded, cuaEnabled: cuaEnabledState },
        runtimeVersion: runtimeVersionValue,
        exemptions,
      }
    }

    const loader = tryGet(ctx, 'loader')
    if (isRecord(loader)) {
      const read = typeof loader.entries === 'function' ? loader.entries : typeof loader.list === 'function' ? loader.list : null
      if (read !== null) {
        try {
          const rows = await read.call(loader)
          // loader.entries() may hand back a Map/Set/generator instead of an Array.
          const list =
            Array.isArray(rows)
              ? rows
              : rows && typeof rows !== 'string' && typeof rows[Symbol.iterator] === 'function'
                ? [...rows]
                : null
          if (list !== null) {
            sawEntrySource = true
            for (const row of list) {
              const entry = normalizeLoaderEntry(row)
              if (entry !== null) {
                captureCuaSwitchState(row, entry)
                pushEntry(entries, entry)
              }
            }
            if (entries.length > 0) {
              await supplementProfileDependencies(
                entries,
                metaCache,
                profileDeps,
                profilePackageParsed,
                dir,
              )
              await enrich(entries, metaCache, profileDeps, profileDepSpecs, pluginOriginSymlinkCache)
              return finalizeEntriesResult()
            }
          }
        } catch (error) {
          note('读取 loader 插件表失败：' + describeError(error))
        }
      }
    }

    const inventory = tryGet(ctx, 'pluginInventory')
    if (isRecord(inventory) && typeof inventory.list === 'function') {
      try {
        const snapshot = await inventory.list()
        // Real shape: { entries: [{ entryId, moduleName, enabled, fiberPhase, meta }] }.
        const rows = Array.isArray(snapshot)
          ? snapshot
          : isRecord(snapshot) && Array.isArray(snapshot.entries)
            ? snapshot.entries
            : null
        if (rows === null) note('pluginInventory.list() 返回结构无法识别：插件清单按空处理')
        else sawEntrySource = true
        for (const row of rows ?? []) {
          if (!isRecord(row)) continue
          const meta = isRecord(row.meta) ? row.meta : {}
          const packageName = optionalText(row.moduleName) ?? optionalText(row.name)
          const rawEntryId = optionalText(row.entryId) ?? optionalText(row.id) ?? packageName
          if (rawEntryId === undefined) continue
          // Match the cordis.patch.yml id: strip the include: hierarchy prefix.
          const entryId = normalizeEntryId(rawEntryId)
          const disabled = row.disabled
          const builtin = row.builtin === true
          const system = row.system === true
          const explicitInstallationBundle =
            row.installationBundle === true ||
            builtin ||
            row.origin === 'installation' ||
            row.source === 'installation'
          const fiberPhase =
            row.fiberPhase !== undefined
              ? row.fiberPhase
              : isRecord(row.meta) && row.meta.fiberPhase !== undefined
                ? row.meta.fiberPhase
                : undefined
          const source = row.source === 'local' ? 'local' : 'inventory'
          pushEntry(entries, {
            entryId,
            name: packageName ?? entryId,
            version: optionalText(row.version) ?? optionalText(meta.version),
            description: optionalText(row.description) ?? resolveLocalizedString(meta.description),
            enabled: row.enabled !== false && disabled !== true,
            expressionManaged: disabled !== undefined && disabled !== null && typeof disabled !== 'boolean',
            ...(builtin ? { builtin: true } : {}),
            ...(system ? { system: true } : {}),
            ...(explicitInstallationBundle ? { installationBundle: true } : {}),
            ...(fiberPhase === undefined ? {} : { fiberPhase }),
            source,
            unresolvedName: packageName === undefined,
          })
        }
        // A non-empty inventory is authoritative: return before the static
        // profile package.json tier, which would otherwise re-append the same
        // packages under their bare entry ids (dsh-plugin-slim twice).
        if (entries.length > 0) {
          await supplementProfileDependencies(
            entries,
            metaCache,
            profileDeps,
            profilePackageParsed,
            dir,
          )
          await enrich(entries, metaCache, profileDeps, profileDepSpecs, pluginOriginSymlinkCache)
          return finalizeEntriesResult()
        }
      } catch (error) {
        note('读取 pluginInventory 插件表失败：' + describeError(error))
      }
    }

    if (dir !== '') {
      /** Installed-package rows by package name, for the patch-row merge. */
      const npmByName = new Map()
      if (profilePackageRead) {
        const parsed = profilePackageParsed
        // A parsed profile package.json is a usable entry source even when it
        // declares no dependencies.
        sawEntrySource = true
        const dependencies = isRecord(parsed) && isRecord(parsed.dependencies) ? parsed.dependencies : {}
        const devDependencies = isRecord(parsed) && isRecord(parsed.devDependencies) ? parsed.devDependencies : {}
        for (const [name, spec] of Object.entries({ ...dependencies, ...devDependencies })) {
          if (name === '') continue
          const version = typeof spec === 'string' && CONCRETE_VERSION.test(spec) ? spec : undefined
          const row = { entryId: name, name, version, enabled: true, expressionManaged: false, source: 'npm', unresolvedName: false }
          pushEntry(entries, row)
          npmByName.set(name, row)
        }
      } else {
        note('读取 profile package.json 失败：' + profilePackageReadError)
      }
      const file = patchFile()
      if (file !== '') {
        try {
          const content = await readFile(file, 'utf8')
          // parseDocument tolerates unrelated !!js/* tags on other rows exactly
          // like the patch writer does (TAG_RESOLVE_FAILED warnings only, never
          // an error); a real YAML defect skips the patch rows with a warning.
          const parsedDocument = content.trim() === '' ? null : parseDocument(content)
          if (parsedDocument !== null && parsedDocument.errors.length > 0) {
            note('补丁文件 YAML 无法解析，已跳过补丁行：' + String(parsedDocument.errors[0]?.message ?? '').split('\n')[0])
          } else {
            // A readable, syntactically valid patch file is a usable entry
            // source even when it declares no rows.
            sawEntrySource = true
            const document = parsedDocument === null ? [] : parsedDocument.toJSON()
            for (const entry of patchEntries(document, npmByName)) {
              const entrySegments = packageSegments(entry.name)
              const rootName = entrySegments !== null ? entrySegments.join('/') : null
              const matchedKey =
                npmByName.has(entry.name) ? entry.name : rootName !== null && npmByName.has(rootName) ? rootName : null
              const installed = matchedKey !== null ? npmByName.get(matchedKey) : undefined
              if (installed !== undefined) {
                // The patch row carries the authoritative runtime state (and its
                // id is the toggle target). Replace the installed-package
                // placeholder, keeping the patch row's enabled/disabled state
                // and inheriting the installed package version when absent.
                const index = entries.indexOf(installed)
                if (index >= 0) {
                  entries[index] =
                    installed.entryId === entry.entryId
                      ? { ...installed, ...entry, source: 'patch' }
                      : entry.version === undefined && installed.version !== undefined
                        ? { ...entry, version: installed.version }
                        : entry
                }
                if (matchedKey !== null) npmByName.delete(matchedKey)
                continue
              }
              pushEntry(entries, entry)
            }
          }
        } catch (error) {
          note('读取补丁文件插件行失败：' + describeError(error))
        }
      }
    }

    await enrich(entries, metaCache, profileDeps, profileDepSpecs, pluginOriginSymlinkCache)
    return finalizeEntriesResult()
  }

  /** Safe property read that tolerates throwing host proxies. */
  const safeGet = (target, key) => {
    if (target === null || target === undefined) return undefined
    try {
      return target[key]
    } catch {
      return undefined
    }
  }

  const GENERIC_TOOL_SOURCES = new Set([
    'builtin',
    'mcp',
    'plugin',
    'native',
    'global',
    'local',
    'ptc',
    'host',
    'runtime',
    'system',
  ])

  /**
   * Extract one exact plugin/owner clue from a tool wrapper without ever
   * letting a throwing Cordis proxy getter escape. Prefers explicit owner /
   * pluginName, then ctx.fiber.name, then non-generic wrapper source.
   */
  const ownerHintFrom = (target) => {
    if (target === null || target === undefined) return undefined
    if (typeof target !== 'object' && typeof target !== 'function') return undefined
    const direct = optionalText(safeGet(target, 'owner')) ?? optionalText(safeGet(target, 'pluginName'))
    if (direct !== undefined) return direct
    const ctx = safeGet(target, 'ctx')
    if (ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function')) {
      const fiber = safeGet(ctx, 'fiber')
      if (fiber !== null && (typeof fiber === 'object' || typeof fiber === 'function')) {
        const fiberName = optionalText(safeGet(fiber, 'name'))
        if (fiberName !== undefined) return fiberName
      }
    }
    const source = optionalText(safeGet(target, 'source'))
    if (source !== undefined && !GENERIC_TOOL_SOURCES.has(source.toLowerCase())) return source
    return undefined
  }

  /**
   * Normalize one tool record. Supports both direct tool objects and wrapper
   * objects ({ def / definition / tool, name?, owner?, deferLoading? }); a
   * non-empty Map key is used as the name fallback when the record has none.
   */
  const normalizeToolCandidate = (candidate, fallbackName) => {
    if (candidate === null || candidate === undefined) return null
    if (typeof candidate !== 'object' && typeof candidate !== 'function') return null
    if (Array.isArray(candidate)) return null
    let inner = candidate
    let hasWrapper = false
    for (const key of ['def', 'definition', 'tool']) {
      const nested = safeGet(candidate, key)
      if (isRecord(nested)) {
        inner = nested
        hasWrapper = true
        break
      }
    }
    const explicitName = optionalText(safeGet(candidate, 'name')) ?? optionalText(safeGet(inner, 'name'))
    const name = explicitName ?? optionalText(fallbackName)
    if (name === undefined) return null
    const candidateDescription = safeGet(candidate, 'description')
    const innerDescription = safeGet(inner, 'description')
    const candidateOwner = ownerHintFrom(candidate)
    const innerOwner = inner === candidate ? candidateOwner : ownerHintFrom(inner)
    const hasToolSignal =
      explicitName !== undefined ||
      hasWrapper ||
      typeof candidateDescription === 'string' ||
      typeof innerDescription === 'string' ||
      safeGet(inner, 'parameters') !== undefined ||
      safeGet(candidate, 'parameters') !== undefined ||
      safeGet(inner, 'inputSchema') !== undefined ||
      safeGet(candidate, 'inputSchema') !== undefined ||
      typeof safeGet(candidate, 'execute') === 'function' ||
      typeof safeGet(inner, 'execute') === 'function' ||
      typeof safeGet(candidate, 'handler') === 'function' ||
      typeof safeGet(inner, 'handler') === 'function' ||
      safeGet(candidate, 'deferLoading') !== undefined ||
      safeGet(inner, 'deferLoading') !== undefined ||
      safeGet(candidate, 'deferred') !== undefined ||
      safeGet(inner, 'deferred') !== undefined ||
      candidateOwner !== undefined ||
      innerOwner !== undefined ||
      typeof safeGet(candidate, 'when') === 'function'
    if (!hasToolSignal) return null
    let description = ''
    if (typeof candidateDescription === 'string' && candidateDescription !== '') description = candidateDescription
    else if (typeof innerDescription === 'string' && innerDescription !== '') description = innerDescription
    else if (typeof candidateDescription === 'string') description = candidateDescription
    const normalized = { name, description }
    const innerParameters = safeGet(inner, 'parameters') ?? safeGet(inner, 'inputSchema')
    const candidateParameters = safeGet(candidate, 'parameters') ?? safeGet(candidate, 'inputSchema')
    const parameters =
      innerParameters !== undefined && innerParameters !== null ? innerParameters : candidateParameters
    if (parameters !== undefined && parameters !== null) normalized.parameters = parameters
    if (
      safeGet(candidate, 'deferLoading') === true ||
      safeGet(inner, 'deferLoading') === true ||
      safeGet(candidate, 'deferred') === true ||
      safeGet(inner, 'deferred') === true
    ) {
      normalized.deferLoading = true
    }
    const owner = candidateOwner ?? innerOwner
    if (owner !== undefined) normalized.owner = owner
    return normalized
  }

  /**
   * Add one tool candidate (or a nested candidate array, as returned by
   * DSH visible(undefined)) without ever letting a hostile proxy escape.
   */
  const addToolCandidate = (candidate, fallbackName, tools, seen, depth) => {
    if (candidate === null || candidate === undefined) return 0
    if (Array.isArray(candidate)) {
      if (depth > 3) return 0
      let added = 0
      try {
        for (const item of candidate) {
          added += addToolCandidate(item, fallbackName, tools, seen, depth + 1)
        }
      } catch {
        // A hostile proxy array degrades to whatever was safely collected.
      }
      return added
    }
    let tool = null
    try {
      tool = normalizeToolCandidate(candidate, fallbackName)
    } catch {
      tool = null
    }
    if (tool === null) return 0
    if (seen.has(tool.name)) return 0
    seen.add(tool.name)
    tools.push(tool)
    return 1
  }

  /**
   * Flatten one Map / NamedEntries / Set / Array / plain object / wrapper tool
   * collection into normalized, name-deduplicated rows. Returns whether the
   * value was a recognizable tool collection (so callers can fall through on
   * junk).
   *
   * DSH 0.3.0-rc.2 layer.tools is a private `NamedEntries` class (not an
   * `instanceof Map`) exposing `.entries()` / `.values()` / `.keys()`; Set and
   * other duck-typed collections are supported the same way. Plain objects
   * without those methods keep the Object.entries() path, so an ordinary tool
   * definition can never be mistaken for a collection.
   */
  const collectToolsFromValue = (value, tools, seen, depth = 0, allowEmptyObject = false) => {
    if (value === null || value === undefined || depth > 3) return false
    let isMap = false
    try {
      isMap = value instanceof Map
    } catch {
      isMap = false
    }
    if (isMap) {
      try {
        for (const [key, entryValue] of value.entries()) {
          addToolCandidate(entryValue, typeof key === 'string' ? key : undefined, tools, seen, depth + 1)
        }
        return true
      } catch {
        return false
      }
    }
    if (Array.isArray(value)) {
      try {
        for (const entryValue of value) {
          addToolCandidate(entryValue, undefined, tools, seen, depth + 1)
        }
      } catch {
        // A hostile proxy array degrades to whatever was safely collected.
      }
      return true
    }
    if (typeof value === 'string') return false
    if (!isRecord(value)) return false
    for (const wrapperKey of ['visible', 'tools', 'definitions', 'items']) {
      const wrapped = safeGet(value, wrapperKey)
      if (wrapped !== undefined && wrapped !== null) {
        if (collectToolsFromValue(wrapped, tools, seen, depth + 1, true)) return true
      }
    }
    // Duck-typed NamedEntries / Set / custom collection: iterate `.entries()`.
    // Arrays and Map were handled above, so Array.prototype.entries can never
    // be mistaken for a NamedEntries collection here.
    const entriesFn = safeGet(value, 'entries')
    const hasDuckEntries = typeof entriesFn === 'function'
    let duckCollectionRecognized = false
    if (hasDuckEntries) {
      let iterator = null
      try {
        iterator = entriesFn.call(value)
      } catch {
        iterator = null
      }
      if (iterator !== null && iterator !== undefined) {
        duckCollectionRecognized = true
        let iterated = 0
        try {
          for (const pair of iterator) {
            iterated += 1
            let key
            let candidate = pair
            if (Array.isArray(pair) && pair.length >= 2) {
              key = pair[0]
              candidate = pair[1]
            }
            addToolCandidate(
              candidate,
              typeof key === 'string' ? key : undefined,
              tools,
              seen,
              depth + 1,
            )
          }
        } catch {
          // A throwing partial iterator keeps the rows safely collected so far.
        }
        if (iterated > 0) return true
      }
    }
    // Duck-typed `.values()` (Set, NamedEntries, custom iterables).
    const valuesFn = safeGet(value, 'values')
    const hasDuckValues = typeof valuesFn === 'function'
    if (hasDuckValues) {
      let iterator = null
      try {
        iterator = valuesFn.call(value)
      } catch {
        iterator = null
      }
      if (iterator !== null && iterator !== undefined) {
        duckCollectionRecognized = true
        let iterated = 0
        try {
          for (const item of iterator) {
            iterated += 1
            addToolCandidate(item, undefined, tools, seen, depth + 1)
          }
        } catch {
          // A throwing partial iterator keeps the rows safely collected so far.
        }
        if (iterated > 0) return true
        return allowEmptyObject
      }
    }
    if (
      typeof safeGet(value, 'name') === 'string' ||
      isRecord(safeGet(value, 'def')) ||
      isRecord(safeGet(value, 'definition')) ||
      isRecord(safeGet(value, 'tool'))
    ) {
      const tool = normalizeToolCandidate(value, undefined)
      if (tool !== null && !seen.has(tool.name)) {
        seen.add(tool.name)
        tools.push(tool)
      }
      return tool !== null
    }
    // An empty NamedEntries / custom collection is a valid collection only when
    // the caller explicitly allows empty objects (layers / visible / view).
    if (duckCollectionRecognized) return allowEmptyObject
    let entries = []
    try {
      entries = Object.entries(value)
    } catch {
      return false
    }
    let recognized = false
    for (const [key, entryValue] of entries) {
      const before = tools.length
      if (Array.isArray(entryValue)) {
        addToolCandidate(entryValue, key, tools, seen, depth + 1)
        if (tools.length > before || entryValue.length === 0) recognized = true
        continue
      }
      let tool = null
      try {
        tool = normalizeToolCandidate(entryValue, key)
      } catch {
        tool = null
      }
      if (tool !== null && !seen.has(tool.name)) {
        seen.add(tool.name)
        tools.push(tool)
      }
      if (tools.length > before || tool !== null) recognized = true
    }
    if (entries.length === 0) return allowEmptyObject
    return recognized
  }

  /** Unwrap the Cordis original service used by DSH 0.3.0-rc.2. */
  const unwrapCordisOriginal = (service) => {
    if (service === null || service === undefined) return service
    try {
      const original = service[CORDIS_ORIGINAL]
      if (original !== undefined && original !== null) return original
    } catch {
      // A frozen/proxy service without the symbol falls back to itself.
    }
    return service
  }

  /**
   * Collect tools from one layer's `includes` registry collection. DSH
   * 0.3.0-rc.2 `layer.includes` is an `AnonymousEntries` exposing `.values()`
   * (or `[Symbol.iterator]`), and every included registry exposes
   * `getAll(undefined)` / `list()` / `tools` for MCP and built-in registries.
   */
  const collectIncludedLayerTools = async (layer, rows, seen) => {
    const includes = safeGet(layer, 'includes')
    if (includes === null || includes === undefined) return false
    if (typeof includes !== 'object' && typeof includes !== 'function') return false
    if (typeof includes === 'string') return false
    let found = false

    const addRegistry = async (registry) => {
      if (registry === null || registry === undefined) return false
      if (typeof registry !== 'object' && typeof registry !== 'function') return false
      const tryResult = (result) => {
        if (result === undefined || result === null) return false
        return collectToolsFromValue(result, rows, seen, 0, true)
      }
      const getAll = safeGet(registry, 'getAll')
      if (typeof getAll === 'function') {
        try {
          const result = await getAll.call(registry, undefined)
          if (tryResult(result)) return true
        } catch {
          // Fall through to list()/tools.
        }
      }
      const list = safeGet(registry, 'list')
      if (typeof list === 'function') {
        try {
          const result = await list.call(registry)
          if (tryResult(result)) return true
        } catch {
          // Fall through to tools.
        }
      }
      const toolsProp = safeGet(registry, 'tools')
      if (toolsProp !== undefined && toolsProp !== null) {
        if (typeof toolsProp === 'function') {
          try {
            const result = await toolsProp.call(registry)
            if (tryResult(result)) return true
          } catch {
            // Fall through to direct candidate normalization.
          }
        } else if (tryResult(toolsProp)) {
          return true
        }
      }
      return collectToolsFromValue(registry, rows, seen, 0, false)
    }

    const visit = async (item) => {
      if (item === null || item === undefined) return
      if (Array.isArray(item)) {
        for (const child of item) await visit(child)
        return
      }
      if (await addRegistry(item)) found = true
    }

    try {
      if (Array.isArray(includes)) {
        for (const item of includes) await visit(item)
        return found
      }
      const valuesFn = safeGet(includes, 'values')
      if (typeof valuesFn === 'function') {
        try {
          const iterable = valuesFn.call(includes)
          if (iterable !== null && iterable !== undefined) {
            for (const item of iterable) await visit(item)
            return found
          }
        } catch {
          // Fall through to Symbol.iterator / Map.
        }
      }
      const iteratorFn = safeGet(includes, Symbol.iterator)
      if (typeof iteratorFn === 'function') {
        try {
          for (const item of includes) await visit(item)
          return found
        } catch {
          // Fall through to Map.
        }
      }
      if (includes instanceof Map) {
        for (const item of includes.values()) await visit(item)
        return found
      }
    } catch {
      // A throwing includes collection degrades to whatever was collected.
    }
    return found
  }

  /**
   * Collect tools from raw.layers.global.tools plus every other layer that
   * exposes `.tools` or `.includes`, keeping global first and deduplicating by
   * tool name. Supports Map and duck-typed NamedEntries collections.
   */
  const collectToolsFromLayers = async (raw) => {
    const rows = []
    const seen = new Set()
    const layers = safeGet(raw, 'layers')
    if (layers === null || layers === undefined) return { found: false, rows }
    const ordered = []
    try {
      if (layers instanceof Map) {
        if (layers.has('global')) ordered.push(layers.get('global'))
        for (const [key, value] of layers.entries()) {
          if (key !== 'global') ordered.push(value)
        }
      } else if (Array.isArray(layers)) {
        for (const layer of layers) ordered.push(layer)
      } else if (
        isRecord(layers) &&
        typeof safeGet(layers, 'entries') !== 'function' &&
        typeof safeGet(layers, 'values') !== 'function'
      ) {
        const globalLayer = safeGet(layers, 'global')
        if (globalLayer !== undefined) ordered.push(globalLayer)
        let layerKeys = []
        try {
          layerKeys = Object.keys(layers)
        } catch {
          layerKeys = []
        }
        for (const key of layerKeys) {
          if (key === 'global') continue
          const value = safeGet(layers, key)
          if (value !== undefined) ordered.push(value)
        }
      } else {
        // Duck-typed layers collection (NamedEntries entries()/values()).
        const entriesFn = safeGet(layers, 'entries')
        if (typeof entriesFn === 'function') {
          try {
            const iterable = entriesFn.call(layers)
            if (iterable !== null && iterable !== undefined) {
              let globalLayer
              const others = []
              for (const pair of iterable) {
                const key = Array.isArray(pair) ? pair[0] : undefined
                const value = Array.isArray(pair) && pair.length >= 2 ? pair[1] : pair
                if (key === 'global') {
                  globalLayer = value
                } else {
                  others.push(value)
                }
              }
              if (globalLayer !== undefined) ordered.push(globalLayer)
              ordered.push(...others)
            }
          } catch {
            // Fall through to values().
          }
        }
        if (ordered.length === 0) {
          const valuesFn = safeGet(layers, 'values')
          if (typeof valuesFn === 'function') {
            try {
              const iterable = valuesFn.call(layers)
              if (iterable !== null && iterable !== undefined) {
                for (const layer of iterable) ordered.push(layer)
              }
            } catch {
              return { found: false, rows }
            }
          } else {
            return { found: false, rows }
          }
        }
      }
    } catch {
      return { found: false, rows }
    }
    let found = false
    for (const layer of ordered) {
      if (!isRecord(layer)) continue
      const toolsValue = safeGet(layer, 'tools')
      if (toolsValue !== undefined && toolsValue !== null) {
        if (collectToolsFromValue(toolsValue, rows, seen, 0, true)) found = true
      }
      try {
        if (await collectIncludedLayerTools(layer, rows, seen)) found = true
      } catch {
        // A malformed includes collection never breaks the other layer tools.
      }
    }
    return { found, rows }
  }

  /**
   * Probe one object's list/all/getTools/definitions/tools (and optionally
   * view) interfaces, returning the first usable tool collection.
   */
  const probeToolSource = async (source, options) => {
    const prefix = typeof options?.prefix === 'string' ? options.prefix : ''
    const includeView = options?.includeView === true
    const includeGetAll = options?.includeGetAll === true
    const tried = Array.isArray(options?.tried) ? options.tried : []
    const markTried = (label) => {
      if (typeof label === 'string' && label !== '' && !tried.includes(label)) tried.push(label)
    }
    const rows = []
    const seen = new Set()
    if (source === null || source === undefined) return { found: false, rows }
    if (typeof source !== 'object' && typeof source !== 'function') return { found: false, rows }
    if (includeView) {
      markTried(prefix + 'view')
      const view = safeGet(source, 'view')
      if (typeof view === 'function') {
        try {
          const result = await view.call(source, undefined)
          if (result !== undefined && result !== null) {
            if (collectToolsFromValue(result, rows, seen, 0, true)) return { found: true, rows }
          }
        } catch {
          // Fall through to the remaining interfaces.
        }
      }
    }
    const methodNames = includeGetAll ? ['getAll', 'list', 'all', 'getTools'] : ['list', 'all', 'getTools']
    for (const methodName of methodNames) {
      markTried(prefix + methodName)
      const method = safeGet(source, methodName)
      if (typeof method !== 'function') continue
      try {
        const result = methodName === 'getAll' ? await method.call(source, undefined) : await method.call(source)
        if (result !== undefined && result !== null) {
          if (collectToolsFromValue(result, rows, seen)) return { found: true, rows }
        }
      } catch {
        // Fall through to the next method.
      }
    }
    for (const propertyName of ['definitions', 'tools']) {
      markTried(prefix + propertyName)
      let value = safeGet(source, propertyName)
      if (value === undefined || value === null) continue
      if (typeof value === 'function') {
        try {
          value = await value.call(source)
        } catch {
          value = undefined
        }
      }
      if (value !== undefined && value !== null) {
        if (collectToolsFromValue(value, rows, seen)) return { found: true, rows }
      }
    }
    return { found: false, rows }
  }

  /** Sanitized, bounded service key names for the degraded diagnostic line. */
  const sanitizedServiceKeys = (sources) => {
    const out = []
    const seen = new Set()
    for (const source of sources) {
      if (source === null || source === undefined) continue
      if (typeof source !== 'object' && typeof source !== 'function') continue
      let keys = []
      try {
        keys = Object.keys(source)
      } catch {
        keys = []
      }
      for (const key of keys) {
        if (typeof key !== 'string' || key === '') continue
        if (/token|secret|password|credential|auth|cookie|bearer|key|private|session|cert/i.test(key)) continue
        if (!/^[A-Za-z_$][A-Za-z0-9_$-]{0,31}$/.test(key)) continue
        if (seen.has(key)) continue
        seen.add(key)
        out.push(key)
        if (out.length >= 12) return out
      }
    }
    return out
  }

  /**
   * List visible tool rows (name/description/parameters/deferLoading/owner)
   * through the adaptive probe chain implemented for DSH 0.3.0-rc.2:
   *   1. registrations.getAll(undefined) (service, then cordis.original raw);
   *   2. visible(undefined) (service, then raw);
   *   3. view(undefined) (DSH 0.2.x compatibility, service then raw);
   *   4. layers.global.tools + layer.includes + sibling layers;
   *   5. getAll(undefined) / list / all / getTools / definitions / tools;
   *   6. toolRegistry / tool-registry-native / tool-registry-ptc merged.
   * @returns {Promise<{ tools: object[], warnings: string[], diagnostics: { toolsDegraded: boolean, toolsProbeDetail: string | null } }>}
   */
  const listTools = async (options) => {
    const callWarnings = createCallWarnings(options)
    const note = callWarnings.note
    const tried = []
    const markTried = (label) => {
      if (typeof label === 'string' && label !== '' && !tried.includes(label)) tried.push(label)
    }
    const service = tryGet(ctx, 'tools')
    const raw = unwrapCordisOriginal(service)
    const sources = []
    if (service !== null && service !== undefined) sources.push({ source: service, prefix: '' })
    if (raw !== null && raw !== undefined && raw !== service) sources.push({ source: raw, prefix: 'raw.' })
    let tools = []
    let found = false
    let agentRegistrations = null

    // Strategy 1: DSH 0.3.0-rc.2 registrations.getAll(undefined). This is the
    // formal unscoped exit and is not collapsed to run_code by a PTC root; an
    // empty array is still a valid non-degraded read.
    if (!found) {
      for (const { source, prefix } of sources) {
        markTried(prefix + 'registrations.getAll')
        const registrations = safeGet(source, 'registrations')
        if (registrations === null || registrations === undefined) continue
        if (typeof registrations !== 'object' && typeof registrations !== 'function') continue
        const getAll = safeGet(registrations, 'getAll')
        if (typeof getAll !== 'function') continue
        try {
          const result = await getAll.call(registrations, undefined)
          if (Array.isArray(result)) {
            const rows = []
            const seen = new Set()
            collectToolsFromValue(result, rows, seen, 0, false)
            tools = rows
            found = true
            agentRegistrations = { registrations, getAll }
            break
          }
        } catch {
          // Fall through to the next source / interface.
        }
      }
    }

    // DSH 0.3.0-rc.3 registers CUA tools (cua / cua_run_code) in each Agent's
    // scope; registrations.getAll(undefined) only sees the unscoped view. Merge
    // the registrations each live Agent sees, bounded and name-deduped after
    // the unscoped rows. Missing agents/list or a failing scope must not lose
    // the unscoped tool list.
    if (found && agentRegistrations !== null) {
      const agentsService = tryGet(ctx, 'agents')
      let agents = null
      if (agentsService !== null && agentsService !== undefined && typeof agentsService.list === 'function') {
        try {
          agents = await agentsService.list()
        } catch {
          agents = null
        }
      }
      if (Array.isArray(agents) && agents.length > 0) {
        const seen = new Set(tools.map((row) => row.name))
        const bounded = agents.slice(0, MAX_AGENT_TOOL_SCOPES)
        if (agents.length > bounded.length) {
          note('活跃 Agent 数超过 ' + MAX_AGENT_TOOL_SCOPES + ' 个：工具清单只聚合前 ' + MAX_AGENT_TOOL_SCOPES + ' 个作用域')
        }
        for (const agent of bounded) {
          try {
            const result = await agentRegistrations.getAll.call(agentRegistrations.registrations, agent)
            if (Array.isArray(result)) collectToolsFromValue(result, tools, seen, 0, false)
          } catch {
            // One unreadable agent scope must not drop the unscoped rows.
          }
        }
      }
    }

    // Strategy 2: visible(undefined) Map / NamedEntries / candidate arrays.
    if (!found) {
      for (const { source, prefix } of sources) {
        markTried(prefix + 'visible')
        const visible = safeGet(source, 'visible')
        if (typeof visible !== 'function') continue
        try {
          const result = await visible.call(source, undefined)
          if (result !== undefined && result !== null) {
            const rows = []
            const seen = new Set()
            if (collectToolsFromValue(result, rows, seen, 0, true)) {
              tools = rows
              found = true
              break
            }
          }
        } catch {
          // Fall through to the next source / interface.
        }
      }
    }

    // Strategy 3: view(undefined) legacy / compatible hosts.
    if (!found) {
      for (const { source, prefix } of sources) {
        markTried(prefix + 'view')
        const view = safeGet(source, 'view')
        if (typeof view !== 'function') continue
        try {
          const result = await view.call(source, undefined)
          if (result !== undefined && result !== null) {
            const rows = []
            const seen = new Set()
            if (collectToolsFromValue(result, rows, seen, 0, true)) {
              tools = rows
              found = true
              break
            }
          }
        } catch {
          // Fall through to the next source / interface.
        }
      }
    }

    // Strategy 4: raw.layers.global.tools + layer.includes + sibling layers.
    if (!found) {
      markTried('layers.global.tools')
      const layerTargets = []
      if (raw !== null && raw !== undefined) layerTargets.push(raw)
      if (service !== null && service !== undefined && service !== raw) layerTargets.push(service)
      for (const target of layerTargets) {
        try {
          const layerResult = await collectToolsFromLayers(target)
          if (layerResult.found) {
            tools = layerResult.rows
            found = true
            break
          }
        } catch {
          // Fall through to the next layer target / interface.
        }
      }
    }

    // Strategy 5: getAll(undefined) / list / all / getTools / definitions / tools
    // on service and raw (including underlying service properties).
    if (!found) {
      for (const { source, prefix } of sources) {
        const probe = await probeToolSource(source, {
          prefix,
          includeView: false,
          includeGetAll: true,
          tried,
        })
        if (probe.found) {
          tools = probe.rows
          found = true
          break
        }
      }
    }

    // Strategy 6: independent toolRegistry / tool-registry-native /
    // tool-registry-ptc merged fallback.
    if (!found) {
      const mergedRows = []
      const mergedSeen = new Set()
      let anyRegistryFound = false
      const appendRows = (rows) => {
        for (const row of rows) {
          if (!mergedSeen.has(row.name)) {
            mergedSeen.add(row.name)
            mergedRows.push(row)
          }
        }
      }
      for (const registryName of ['toolRegistry', 'tool-registry-native', 'tool-registry-ptc']) {
        markTried(registryName)
        const registry = tryGet(ctx, registryName)
        if (registry === null || registry === undefined) continue
        if (typeof registry !== 'object' && typeof registry !== 'function') continue
        const rawRegistry = unwrapCordisOriginal(registry)
        let layerProbe = { found: false, rows: [] }
        try {
          layerProbe = await collectToolsFromLayers(rawRegistry)
        } catch {
          layerProbe = { found: false, rows: [] }
        }
        if (layerProbe.found) {
          anyRegistryFound = true
          appendRows(layerProbe.rows)
          if (layerProbe.rows.length > 0) continue
        }
        const probe = await probeToolSource(rawRegistry, {
          prefix: registryName + '.',
          includeView: true,
          includeGetAll: true,
          tried,
        })
        if (probe.found) {
          anyRegistryFound = true
          appendRows(probe.rows)
        }
      }
      if (anyRegistryFound) {
        tools = mergedRows
        found = true
      }
    }

    if (!found) {
      const serviceKeys = sanitizedServiceKeys([service, raw])
      const triedText = tried.length > 0 ? tried.join(', ') : 'none'
      const keysText = serviceKeys.length > 0 ? serviceKeys.join(', ') : 'none'
      const detail = 'tried: ' + triedText + '; serviceKeys: ' + keysText
      const toolsProbeDetail =
        detail.length <= MAX_TOOLS_PROBE_DETAIL_CHARS
          ? detail
          : detail.slice(0, MAX_TOOLS_PROBE_DETAIL_CHARS - 1) + '…'
      diagnostics.toolsDegraded = true
      diagnostics.toolsProbeDetail = toolsProbeDetail
      note('tools 服务不可用：工具清单按空处理')
      return {
        tools: [],
        warnings: callWarnings.isolated ? [] : snapshotWarnings(),
        diagnostics: { toolsDegraded: true, toolsProbeDetail },
      }
    }
    diagnostics.toolsDegraded = false
    diagnostics.toolsProbeDetail = null
    return {
      tools,
      warnings: callWarnings.isolated ? [] : snapshotWarnings(),
      diagnostics: { toolsDegraded: false, toolsProbeDetail: null },
    }
  }

  /**
   * Yield { tool, at } usage events read from the session corpus, or null when
   * the service is unavailable (which the usage summary reports as unknown).
   *
   * Real host contract (dsh-session-query): listSessions() records look like
   * { header: { id, createdAt }, live, persisted }; readSession(id) resolves to
   * { events } whose tool/call events carry event.data.name and event.time (ms
   * epoch). A degraded read is thrown out of the generator on purpose so
   * summarizeUsage honestly reports { unknown: true } instead of silently
   * counting 0 calls and mislabelling active plugins as idle.
   * @param {{ maxSessions?: number, maxTotalEvents?: number, onTruncated?: function(): void, onWarning?: function(string): void }} [sessionOptions]
   * @returns {AsyncIterable<{ tool: string, at: unknown }> | null}
   */
  const sessionEvents = (sessionOptions) => {
    const onTruncated = isRecord(sessionOptions) && typeof sessionOptions.onTruncated === 'function' ? sessionOptions.onTruncated : null
    const onWarning = isRecord(sessionOptions) && typeof sessionOptions.onWarning === 'function' ? sessionOptions.onWarning : null
    const recordTruncated = () => {
      if (onTruncated !== null) onTruncated()
      else diagnostics.usageTruncated = true
    }
    // Deduplicate identical warnings within one call: isolated callers push
    // every onWarning message directly, so several truncated sessions must not
    // repeat the same warning (the shared buffer already dedupes in warn()).
    const emittedWarnings = new Set()
    const recordWarning = (message) => {
      if (emittedWarnings.has(message)) return
      emittedWarnings.add(message)
      if (onWarning !== null) onWarning(message)
      else warn(message)
    }
    // Always clear the shared flag at the start of a call: an isolated call must
    // never leave a stale `true` behind for a later fallback read (task 21 P2-A).
    diagnostics.usageTruncated = false
    const limits = sessionLimitsOf(sessionOptions)
    const recordTotalEventTruncated = () => {
      recordTruncated()
      recordWarning('工具事件总数达到上限 ' + limits.maxTotalEvents + ' 个，仅统计前 ' + limits.maxTotalEvents + ' 个')
    }
    const service = tryGet(ctx, 'sessionQuery')
    if (!isRecord(service)) {
      recordWarning('sessionQuery 服务不可用：用量统计降级为未知')
      return null
    }
    const list = typeof service.listSessions === 'function' ? service.listSessions : typeof service.list === 'function' ? service.list : null
    const read = typeof service.readSession === 'function' ? service.readSession : null
    if (list === null || read === null) {
      recordWarning('sessionQuery 缺少 listSessions/readSession：用量统计降级为未知')
      return null
    }
    return (async function* sessionEventStream() {
      let sessions
      try {
        sessions = await list.call(service)
      } catch (error) {
        recordWarning('读取会话列表失败：' + describeError(error))
        throw error
      }
      const rows = Array.isArray(sessions) ? sessions : isRecord(sessions) && Array.isArray(sessions.sessions) ? sessions.sessions : null
      if (rows === null) {
        recordWarning('会话列表结构无法识别：用量统计降级为未知')
        throw new Error('会话列表结构无法识别')
      }
      // Hosts may return sessions in any order (old -> new, alphabetical, ...),
      // so sort by recency before capping: truncating first could drop the
      // newest 30-day sessions and mislabel active plugins as idle. Sessions
      // whose latest known activity is clearly outside the window are skipped.
      const nowMs = Date.now()
      const cutoff = nowMs - SESSION_WINDOW_DAYS * MS_PER_DAY - SESSION_SKIP_GRACE_MS
      const ordered = []
      for (let index = 0; index < rows.length; index += 1) {
        const session = rows[index]
        const activity = sessionActivityTime(session)
        if (activity !== null && activity < cutoff) continue
        ordered.push({ session, index, sortTime: sessionSortTime(session) })
      }
      ordered.sort((left, right) => {
        const leftKey = left.sortTime === null ? Number.NEGATIVE_INFINITY : left.sortTime
        const rightKey = right.sortTime === null ? Number.NEGATIVE_INFINITY : right.sortTime
        if (leftKey !== rightKey) return rightKey - leftKey
        return left.index - right.index
      })
      const limited = ordered.slice(0, limits.maxSessions)
      if (ordered.length > limits.maxSessions) {
        recordTruncated()
        recordWarning('会话数量超过 ' + limits.maxSessions + ' 个，仅统计最近的 ' + limits.maxSessions + ' 个')
      }
      let yielded = 0
      for (const item of limited) {
        const session = item.session
        if (yielded >= limits.maxTotalEvents) {
          recordTotalEventTruncated()
          return
        }
        const id = sessionIdOf(session)
        if (id === undefined) continue
        let log
        try {
          log = await read.call(service, id)
        } catch (error) {
          recordWarning('读取会话事件失败：' + describeError(error))
          throw error
        }
        const extracted = extractToolCallEvents(log)
        if (extracted.truncated) {
          // Never silent (P0-1): a per-session cap would otherwise drop events
          // even on the max tier, whose total-event budget is far above 20,000.
          recordTruncated()
          recordWarning(
            '单个会话的工具事件超过 ' + MAX_EVENTS_PER_SESSION + ' 个，仅统计前 ' + MAX_EVENTS_PER_SESSION + ' 个',
          )
        }
        for (const event of extracted.events) {
          if (yielded >= limits.maxTotalEvents) {
            recordTotalEventTruncated()
            return
          }
          yielded += 1
          yield event
        }
      }
    })()
  }

  /** Runtime capability probe for the panel's fixed skill-slim installer. */
  function probeDirectSkillInstall() {
    const pm = tryGet(ctx, 'pluginManager')
    if (!isRecord(pm)) return { supported: false, reason: 'no-plugin-manager' }
    if (typeof pm.installBundle !== 'function') return { supported: false, reason: 'no-install-method' }
    return { supported: true, reason: 'ok' }
  }

  /** Whether an install error/outcome marks the package as already present. */
  function isAlreadyInstalledError(error) {
    const marker = (value) =>
      isRecord(value) &&
      (textOf(value.problem) === 'already-installed' || textOf(value.code) === 'already-installed')
    if (marker(error)) return true
    if (isRecord(error) && marker(error.error)) return true
    const candidates = []
    if (typeof error === 'string') candidates.push(error)
    else if (isRecord(error)) {
      if (error.message !== undefined) candidates.push(String(error.message))
      if (typeof error.problem === 'string') candidates.push(error.problem)
      if (typeof error.code === 'string') candidates.push(error.code)
      if (isRecord(error.error)) {
        if (error.error.message !== undefined) candidates.push(String(error.error.message))
        if (typeof error.error.problem === 'string') candidates.push(error.error.problem)
        if (typeof error.error.code === 'string') candidates.push(error.error.code)
      }
    } else if (error !== undefined && error !== null) {
      candidates.push(String(error))
    }
    return candidates.some((text) => /already[-_\s]?installed/i.test(text))
  }

  /** Detect an already-installed marker returned (not thrown) by installBundle. */
  function isAlreadyInstalledOutcome(outcome, result) {
    if (isAlreadyInstalledError(outcome)) return true
    if (!isRecord(result)) return false
    if (textOf(result.problem) === 'already-installed' || textOf(result.code) === 'already-installed') return true
    if (isRecord(result.error) && isAlreadyInstalledError(result.error)) return true
    if (typeof result.error === 'string' && /already[-_\s]?installed/i.test(result.error)) return true
    return typeof result.message === 'string' && /already[-_\s]?installed/i.test(result.message)
  }

  /** Redact and bound one host-provided failure reason before returning it. */
  function sanitizeInstallFailureReason(raw) {
    if (typeof raw !== 'string') return ''
    let text = raw.trim()
    if (text === '') return ''
    // Strip JS stack trace frames and any logPath field representations first.
    text = text.replace(/\r?\n\s*at\s+[^\r\n]*/g, ' ')
    text = text.replace(/\bat\s+[^\r\n]*\([^)]*:\d+:\d+\)/g, ' ')
    text = text.replace(/["']?logPath["']?\s*[:=]\s*["']?[^"',\s}]+["']?/gi, ' ')
    text = text.replace(/(?:^|[\s"'(=:])\\(?:Users|Device|Windows|Program Files|AppData)[^\s"'`<>)}\]]*/gi, ' <path>')
    text = text.replace(/(?:^|[\s"'(=:])\/\/[^\s"'`<>)}\]]+/g, ' <path>')
    text = sanitizeDiagnosticText(text)
    text = text.replace(/\s+/g, ' ').trim()
    if (text === '' || text === '<path>') return ''
    return text.length > 200 ? text.slice(0, 200) + '…' : text
  }

  /** Extract a safe short failure reason without ever leaking logPath/output. */
  function installFailureReason(outcome, result) {
    const resError = isRecord(result) ? result.error : undefined
    const outcomeError = isRecord(outcome) ? outcome.error : undefined
    const candidates = []
    if (isRecord(resError)) candidates.push(resError.diagnostic, resError.message, resError.reason)
    else if (typeof resError === 'string') candidates.push(resError)
    if (isRecord(result)) candidates.push(result.message, result.reason)
    if (isRecord(outcomeError)) candidates.push(outcomeError.diagnostic, outcomeError.message, outcomeError.reason)
    else if (typeof outcomeError === 'string') candidates.push(outcomeError)
    if (isRecord(outcome)) candidates.push(outcome.message, outcome.reason)
    for (const candidate of candidates) {
      const safe = sanitizeInstallFailureReason(candidate)
      if (safe !== '') return safe
    }
    return ''
  }

  return {
    profilePath: () => profileDir(),
    patchPath: () => patchFile(),
    runtimeVersion: () => {
      try {
        return runtimeVersion(ctx, settings)
      } catch {
        return null
      }
    },
    readExemptions: async () => {
      try {
        return await readCompatibilityExemptions()
      } catch {
        return {}
      }
    },
    compatibilityExemptions: async () => {
      try {
        return await readCompatibilityExemptions()
      } catch {
        return {}
      }
    },
    releaseCache: async () => {
      try {
        return await readReleaseCache(resolveDataRoot(ctx, settings))
      } catch {
        return {}
      }
    },
    dataRoot: () => {
      try {
        return resolveDataRoot(ctx, settings)
      } catch {
        return ''
      }
    },
    readUserProtected: async () => {
      let root = ''
      try {
        root = resolveDataRoot(ctx, settings)
      } catch {
        root = ''
      }
      const result = await readUserProtectedResult(root)
      if (result.ok === true) return result.ids
      // Propagate read/corrupt failures so routes can fail closed instead of
      // treating a damaged protection list as an empty one.
      throw new Error(result.error)
    },
    writeUserProtected: async (ids) => {
      try {
        return await writeUserProtectedStore(resolveDataRoot(ctx, settings), ids)
      } catch {
        return false
      }
    },
    supportsDirectUpgrade: () => {
      const pm = tryGet(ctx, 'pluginManager')
      return isRecord(pm) && typeof pm.updateBundle === 'function' && typeof pm.listVersions === 'function'
    },
    probeDirectSkillInstall: () => probeDirectSkillInstall(),
    supportsDirectSkillInstall: () => probeDirectSkillInstall().supported === true,
    /** Install the fixed sibling package dsh-skill-slim; ignores any caller argument. */
    installSkillSlim: async () => {
      const probe = probeDirectSkillInstall()
      if (probe.supported !== true) {
        return {
          ok: false,
          code: 'INSTALL_UNSUPPORTED',
          reason: probe.reason,
          error: '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装',
        }
      }
      const pm = tryGet(ctx, 'pluginManager')
      let outcome
      try {
        outcome = await pm.installBundle(SKILL_SLIM_PACKAGE)
      } catch (error) {
        if (isAlreadyInstalledError(error)) {
          return {
            ok: false,
            code: 'ALREADY_INSTALLED',
            error: '本机已安装「轻装 · 技能（dsh-skill-slim）」，请刷新页面或重启 DSH 使合体生效',
          }
        }
        return {
          ok: false,
          code: 'INSTALL_RESULT_UNKNOWN',
          error: '调用宿主安装时发生异常，结果待确认，请刷新页面或用终端命令核对',
        }
      }
      const res = isRecord(outcome?.result) ? outcome.result : isRecord(outcome) ? outcome : {}
      const application = textOf(res.application)
      if (isAlreadyInstalledOutcome(outcome, res)) {
        return {
          ok: false,
          code: 'ALREADY_INSTALLED',
          error: '本机已安装「轻装 · 技能（dsh-skill-slim）」，请刷新页面或重启 DSH 使合体生效',
        }
      }
      if (application === 'failed' || (isRecord(outcome) && outcome.ok === false)) {
        const reason = installFailureReason(outcome, res)
        return {
          ok: false,
          code: 'INSTALL_FAILED',
          error: reason !== '' ? reason : '宿主安装未完成，请稍后重试或改用终端命令',
        }
      }
      const version = optionalText(res.version) ?? null
      if (application === 'restart-required') {
        return {
          ok: true,
          applied: false,
          restartRequired: true,
          packageName: SKILL_SLIM_PACKAGE,
          version,
          message: '已安装「轻装 · 技能」，重启 DSH 后将自动合并到顶栏',
        }
      }
      if (application === 'applied') {
        return {
          ok: true,
          applied: true,
          restartRequired: false,
          packageName: SKILL_SLIM_PACKAGE,
          version,
          message: '「轻装 · 技能」已安装并启用，正在自动合体到顶栏…',
        }
      }
      return {
        ok: false,
        code: 'INSTALL_RESULT_UNKNOWN',
        error: '宿主返回了未知安装结果，请刷新页面或用终端命令核对',
      }
    },
    upgradePlugin: async (packageName, targetVersion, currentVersion) => {
      const pm = tryGet(ctx, 'pluginManager')
      if (!isRecord(pm) || typeof pm.updateBundle !== 'function' || typeof pm.listVersions === 'function' === false) {
        return {
          ok: false,
          code: 'UPGRADE_UNSUPPORTED',
          error: '当前 DSH 版本未提供内置在线升级接口，请使用终端命令升级（DSH 0.3 支持面板内一键升级）',
        }
      }
      const pkg = textOf(packageName)
      if (pkg === '') {
        return { ok: false, code: 'INVALID_INPUT', error: '缺少要升级的插件包名' }
      }
      const installedVersion = optionalText(currentVersion)
      let chosenVersion = optionalText(targetVersion)
      if (chosenVersion === undefined) {
        let listing
        try {
          listing = await pm.listVersions(pkg)
        } catch (error) {
          return { ok: false, code: 'UPGRADE_FAILED', error: '查询可升级版本失败：' + describeError(error) }
        }
        if (!isRecord(listing) || listing.status === 'refused') {
          const problem = isRecord(listing) ? textOf(listing.problem) : ''
          const reason = isRecord(listing) ? textOf(listing.reason) : ''
          return {
            ok: false,
            code: problem === 'not-updatable' ? 'NOT_UPDATABLE' : 'UPGRADE_FAILED',
            error: reason !== '' ? reason : '该插件当前不支持通过插件管理器在线升级',
          }
        }
        const candidates = Array.isArray(listing.versions) ? listing.versions : []
        const hasFlagValue = (value) =>
          value !== undefined && value !== null && value !== false && value !== ''
        const candidateTierOf = (item) => {
          // DSH PluginVersion exposes incompatible/bundle/deprecated/prerelease.
          // Legacy mocks used `compatibility` as the incompatibility marker.
          if (hasFlagValue(item.deprecated)) return 2
          const versionText = item.version.trim()
          const prerelease =
            hasFlagValue(item.prerelease) || /^v?\d+\.\d+\.\d+-/.test(versionText)
          return prerelease ? 1 : 0
        }
        const compatibleNewer = candidates
          .filter((item) => {
            if (!isRecord(item) || typeof item.version !== 'string' || item.version.trim() === '') return false
            if (hasFlagValue(item.incompatible) || hasFlagValue(item.compatibility)) return false
            if (item.bundle === false) return false
            if (installedVersion !== undefined) {
              const cmp = compareSemver(item.version, installedVersion)
              if (cmp === null || cmp <= 0) return false
            } else if (compareSemver(item.version, item.version) === null) {
              return false
            }
            return true
          })
          .sort((a, b) => {
            const tierA = candidateTierOf(a)
            const tierB = candidateTierOf(b)
            if (tierA !== tierB) return tierA - tierB
            return compareSemver(b.version, a.version) ?? 0
          })
        const best = compatibleNewer[0]
        if (best === undefined) {
          return {
            ok: false,
            code: 'NO_COMPATIBLE_VERSION',
            error: '暂无适配当前 DSH 的新版本，建议先休眠该插件',
          }
        }
        chosenVersion = best.version.trim()
      } else {
        if (!CONCRETE_VERSION.test(chosenVersion) || compareSemver(chosenVersion, chosenVersion) === null) {
          return {
            ok: false,
            code: 'INVALID_INPUT',
            error: '目标版本格式无效，必须为具体的语义化版本号（如 0.4.0）',
          }
        }
        if (installedVersion !== undefined && CONCRETE_VERSION.test(installedVersion)) {
          const cmp = compareSemver(chosenVersion, installedVersion)
          if (cmp !== null && cmp <= 0) {
            return {
              ok: false,
              code: 'VERSION_NOT_NEWER',
              error: '目标版本 ' + chosenVersion + ' 不高于当前已安装版本 ' + installedVersion + '，无需升级',
            }
          }
        }
      }
      let outcome
      try {
        outcome = await pm.updateBundle(pkg, chosenVersion)
      } catch (error) {
        return {
          ok: false,
          code: 'UPGRADE_RESULT_UNKNOWN',
          error: '调用宿主升级时发生异常，升级结果待确认，请点击「重新体检」确认当前版本：' + describeError(error),
        }
      }
      const result = isRecord(outcome) && isRecord(outcome.result) ? outcome.result : {}
      const application = textOf(result.application) || 'applied'
      if (application === 'failed') {
        const errObj = isRecord(result.error) ? result.error : {}
        const reason = optionalText(errObj.diagnostic) ?? optionalText(errObj.message) ?? optionalText(result.nextStep)
        return {
          ok: false,
          code: 'UPGRADE_FAILED',
          error: reason !== undefined ? '宿主升级未完成：' + reason : '宿主升级未完成，请稍后重试或改用终端命令',
        }
      }
      return {
        ok: true,
        from: optionalText(outcome?.from) ?? null,
        to: optionalText(outcome?.to) ?? chosenVersion,
        application,
        changed: result.changed !== false,
        warnings: Array.isArray(result.warnings) ? result.warnings.filter((w) => typeof w === 'string' && w !== '') : [],
      }
    },
    listEntries,
    listTools,
    listBundleMembership: async () => {
      const pm = tryGet(ctx, 'pluginManager')
      if (!isRecord(pm) || typeof pm.listBundles !== 'function') return null
      try {
        const raw = await pm.listBundles()
        if (!Array.isArray(raw)) return null
        const out = []
        const seenBundles = new Set()
        for (const bundle of raw) {
          if (!isRecord(bundle)) continue
          // DSH listBundles includes unselected installation bundles whose row
          // ids may also match a live entry of another enabled bundle. Only an
          // enabled bundle's layer actually supplies these rows, so accept it
          // alone and never let a disabled bundle steal another bundle's row.
          if (bundle.enabled !== true) continue
          const name = textOf(bundle.name).trim()
          if (name === '' || seenBundles.has(name)) continue
          const entryIds = []
          const seenEntries = new Set()
          for (const row of Array.isArray(bundle.rows) ? bundle.rows : []) {
            if (!isRecord(row)) continue
            const rawEntryId = textOf(row.entryId)
            if (rawEntryId === '') continue
            const entryId = normalizeEntryId(rawEntryId)
            if (entryId === '' || seenEntries.has(entryId)) continue
            seenEntries.add(entryId)
            entryIds.push(entryId)
          }
          if (entryIds.length === 0) continue
          seenBundles.add(name)
          out.push({ name, enabled: bundle.enabled === true, entryIds })
        }
        // B-02: one live entry can only belong to one enabled bundle. If two
        // enabled bundles claim the same entryId, leave that row unattributed
        // instead of letting list order pick a winner (or showing a sibling
        // hint whose peer list cannot include it).
        const claims = new Map()
        for (const bundle of out) {
          for (const entryId of bundle.entryIds) claims.set(entryId, (claims.get(entryId) || 0) + 1)
        }
        return out
          .map((bundle) => ({ ...bundle, entryIds: bundle.entryIds.filter((entryId) => claims.get(entryId) === 1) }))
          .filter((bundle) => bundle.entryIds.length > 0)
      } catch (error) {
        return { __error: describeError(error) }
      }
    },
    sessionEvents,
    get warnings() {
      return snapshotWarnings()
    },
    takeWarnings,
    getDiagnostics,
  }
}
