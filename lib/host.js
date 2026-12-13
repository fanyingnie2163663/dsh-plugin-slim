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
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import { packageSegments } from './attribution.js'
import {
  compareSemver,
  readReleaseCache,
  readUserProtected as readUserProtectedStore,
  writeUserProtected as writeUserProtectedStore,
} from './compat.js'

const PATCH_FILENAME = 'cordis.patch.yml'
const DATA_DIR_NAME = 'plugin-slim'
const DSH_APP_BOOT_PACKAGE = '@deepseek-ai/dsh-app-boot'
const DSH_PACKAGE = '@deepseek-ai/dsh'

/** Strict issues-URL bounds (hostile package.json input gate). */
const MAX_ISSUES_URL_LENGTH = 500
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/
const ISSUE_REPO_HOSTS = new Set(['github.com', 'gitlab.com', 'gitee.com'])
const ISSUE_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/

/** A concrete runtime version: ranges, tags and shell versions are rejected. */
const RUNTIME_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** Usage scan bounds: a wide report, not an unbounded record read. */
const MAX_SESSIONS = 100
const MAX_EVENTS_PER_SESSION = 20000
const MAX_TOTAL_EVENTS = 100000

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

/** Describe an unknown error without a stack. @param {unknown} error */
export function describeError(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = String(error)
  return text === '' ? 'unknown error' : text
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
  const entryScript = optionalText((settings.argv ?? process.argv)?.[1])
  if (entryScript !== undefined) {
    let cursor = dirname(resolve(entryScript))
    for (let depth = 0; depth < 8; depth += 1) {
      candidates.push(join(cursor, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))
      candidates.push(join(cursor, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      candidates.push(join(cursor, 'dsh-app-boot', 'package.json'))
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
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
 * Whether one tool result row reports an error. Real persisted rows carry
 * `data.isError`, `data.error`, `data.ok === false` or a failed status; the
 * defensive branches tolerate the older/derived shapes as well.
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
  if (isRecord(data.result)) {
    if (data.result.isError === true) return true
    if (
      data.result.error !== undefined &&
      data.result.error !== null &&
      data.result.error !== false &&
      data.result.error !== ''
    ) {
      return true
    }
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
 * the timestamp in event.time (ms epoch); older/derived shapes are tolerated.
 * @param {unknown} log
 */
function extractToolCallEvents(log) {
  const rows = Array.isArray(log) ? log : isRecord(log) && Array.isArray(log.events) ? log.events : []
  const events = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const type = textOf(row.type) || textOf(row.kind)
    const typeIndicatesToolCall = type === 'tool/call' || type === 'tool_call' || type === 'toolCall'
    const typeIndicatesToolResult = isToolResultType(type)
    const data = isRecord(row.data) ? row.data : isRecord(row.payload) ? row.payload : {}
    const explicitTool =
      optionalText(row.tool) ?? optionalText(data.tool) ?? optionalText(data.toolName) ?? optionalText(data.name)
    if (!typeIndicatesToolCall && !typeIndicatesToolResult && explicitTool === undefined) continue
    if (typeIndicatesToolResult && !isToolErrorEvent(row, data, type)) continue
    const tool = explicitTool ?? optionalText(data.name)
    if (tool === undefined) continue
    const rawTime = row.time ?? row.at ?? row.timestamp ?? row.createdAt
    let at = rawTime
    if (typeof rawTime === 'number' && Number.isFinite(rawTime)) at = new Date(rawTime).toISOString()
    events.push(typeIndicatesToolResult ? { tool, at, isError: true } : { tool, at })
    if (events.length >= MAX_EVENTS_PER_SESSION) break
  }
  return events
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
 * - getDiagnostics() -> { entriesDegraded, toolsDegraded, usageTruncated }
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

  const warn = (message) => {
    const text = String(message ?? '')
    const bounded = text.length <= MAX_WARNING_CHARS ? text : text.slice(0, MAX_WARNING_CHARS - 1) + '…'
    if (bounded === '' || warnings.includes(bounded) || warnings.length >= MAX_WARNINGS) return
    warnings.push(bounded)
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
  }

  const getDiagnostics = () => ({
    entriesDegraded: diagnostics.entriesDegraded === true,
    toolsDegraded: diagnostics.toolsDegraded === true,
    usageTruncated: diagnostics.usageTruncated === true,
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
  const installDir = optionalText(settings.installDir) ?? optionalText(env?.DSH_INSTALL_DIR) ?? ''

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
    let declaredDependencies
    let hasClientPanel
    let engines
    let peerDependencies
    let dsh
    let installedAt
    let profileVersion
    let issuesUrl = null
    if (packageJsonPath !== '') {
      try {
        const parsed = JSON.parse(await readFile(packageJsonPath, 'utf8'))
        if (isRecord(parsed)) {
          profileVersion = optionalText(parsed.version)
          version = profileVersion
          description = resolveLocalizedString(parsed.description)
          declaredDependencies = declaredDependenciesOf(parsed)
          engines = isRecord(parsed.engines) ? parsed.engines : undefined
          peerDependencies = isRecord(parsed.peerDependencies) ? parsed.peerDependencies : undefined
          dsh = isRecord(parsed.dsh) ? parsed.dsh : undefined
          issuesUrl = extractSafeIssuesUrl(parsed)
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
      declaredDependencies === undefined &&
      hasClientPanel === undefined &&
      engines === undefined &&
      peerDependencies === undefined &&
      dsh === undefined &&
      issuesUrl === null &&
      installedAt === undefined &&
      installationBundle !== true &&
      installVersion === undefined
    ) {
      return undefined
    }
    const meta = {
      version: version ?? installVersion,
      description: finalDescription,
      declaredDependencies,
      hasClientPanel,
      engines,
      peerDependencies,
      dsh,
      installationBundle,
      issuesUrl,
      installedAt,
      profileVersion,
      installVersion,
      shadowedByProfile,
    }
    metaCache.set(name, meta)
    return meta
  }

  const enrich = async (entries, metaCache, profileDeps) => {
    for (const entry of entries) {
      const meta = await readPackageMeta(entry.name, metaCache, profileDeps)
      if (meta === undefined) continue
      if (entry.version === undefined && meta.version !== undefined) entry.version = meta.version
      if (entry.description === undefined && meta.description !== undefined) entry.description = meta.description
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
      if (entry.installedAt === undefined && meta.installedAt !== undefined) entry.installedAt = meta.installedAt
      if (entry.profileVersion === undefined && meta.profileVersion !== undefined) entry.profileVersion = meta.profileVersion
      if (entry.installVersion === undefined && meta.installVersion !== undefined) entry.installVersion = meta.installVersion
      if (entry.shadowedByProfile !== true) entry.shadowedByProfile = meta.shadowedByProfile === true
    }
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
      source: 'loader',
      unresolvedName: packageName === undefined,
    }
  }

  /** Read plugin rows declared by a parsed patch document (insert rows included). */
  const patchEntries = (document) => {
    const rows = Array.isArray(document) ? document : isRecord(document) ? [document] : []
    const out = []
    const collect = (item) => {
      if (!isRecord(item)) return
      const packageName = optionalText(item.name)
      const entryId = optionalText(item.id) ?? packageName
      if (entryId === undefined) return
      const disabled = item.disabled
      out.push({
        entryId,
        name: packageName ?? entryId,
        enabled: disabled !== true,
        expressionManaged: disabled !== undefined && disabled !== null && typeof disabled !== 'boolean',
        source: 'patch',
        unresolvedName: packageName === undefined,
      })
    }
    for (const row of rows) {
      if (!isRecord(row)) continue
      if (optionalText(row.name) !== undefined) collect(row)
      if (Array.isArray(row.insert)) for (const inserted of row.insert) collect(inserted)
    }
    return out
  }

  /**
   * List plugin entries through the cross-version chain:
   * loader.entries() -> pluginInventory.list() -> static profile read.
   * @returns {Promise<{ entries: object[], warnings: string[] }>}
   */
  const listEntries = async () => {
    /** @type {object[]} */
    const entries = []
    // Per-call metadata cache and profile dependency set so concurrent
    // listEntries() calls (/quick-check + /report) stay completely isolated.
    const metaCache = new Map()
    const profileDeps = new Set()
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
            for (const name of Object.keys(parsed[group])) {
              if (name !== '') profileDeps.add(name)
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
    diagnostics.entriesDegraded = false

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
              if (entry !== null) pushEntry(entries, entry)
            }
            if (entries.length > 0) {
              await enrich(entries, metaCache, profileDeps)
              return {
                entries: entries.map((entry) => withProtection(entry, protectionContext)),
                warnings: snapshotWarnings(),
                runtimeVersion: runtimeVersionValue,
                exemptions,
              }
            }
          }
        } catch (error) {
          warn('读取 loader 插件表失败：' + describeError(error))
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
        if (rows === null) warn('pluginInventory.list() 返回结构无法识别：插件清单按空处理')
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
            source: 'inventory',
            unresolvedName: packageName === undefined,
          })
        }
        // A non-empty inventory is authoritative: return before the static
        // profile package.json tier, which would otherwise re-append the same
        // packages under their bare entry ids (dsh-plugin-slim twice).
        if (entries.length > 0) {
          await enrich(entries, metaCache, profileDeps)
          return {
            entries: entries.map((entry) => withProtection(entry, protectionContext)),
            warnings: snapshotWarnings(),
            runtimeVersion: runtimeVersionValue,
            exemptions,
          }
        }
      } catch (error) {
        warn('读取 pluginInventory 插件表失败：' + describeError(error))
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
        warn('读取 profile package.json 失败：' + profilePackageReadError)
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
            warn('补丁文件 YAML 无法解析，已跳过补丁行：' + String(parsedDocument.errors[0]?.message ?? '').split('\n')[0])
          } else {
            // A readable, syntactically valid patch file is a usable entry
            // source even when it declares no rows.
            sawEntrySource = true
            const document = parsedDocument === null ? [] : parsedDocument.toJSON()
            for (const entry of patchEntries(document)) {
              const installed = npmByName.get(entry.name)
              if (installed !== undefined) {
                // The patch row carries the authoritative runtime state (and its
                // id is the toggle target). Replace the installed-package
                // placeholder, keeping the patch row's enabled/disabled state
                // even when the ids are equal.
                const index = entries.indexOf(installed)
                if (index >= 0) {
                  entries[index] =
                    installed.entryId === entry.entryId ? { ...installed, ...entry, source: 'patch' } : entry
                }
                npmByName.delete(entry.name)
                continue
              }
              pushEntry(entries, entry)
            }
          }
        } catch (error) {
          warn('读取补丁文件插件行失败：' + describeError(error))
        }
      }
    }

    await enrich(entries, metaCache, profileDeps)
    diagnostics.entriesDegraded = !sawEntrySource
    return {
      entries: entries.map((entry) => withProtection(entry, protectionContext)),
      warnings: snapshotWarnings(),
      runtimeVersion: runtimeVersionValue,
      exemptions,
    }
  }

  /** Normalize one tools.view() row. */
  const normalizeToolRow = (row) => {
    if (!isRecord(row)) return null
    const name = optionalText(row.name)
    if (name === undefined) return null
    const normalized = { name, description: typeof row.description === 'string' ? row.description : '' }
    if (row.parameters !== undefined && row.parameters !== null) normalized.parameters = row.parameters
    if (row.deferLoading === true) normalized.deferLoading = true
    const owner = optionalText(row.owner)
    if (owner !== undefined) normalized.owner = owner
    return normalized
  }

  /** Flatten a Map / Array / plain object tool collection into rows. */
  const iterateToolRows = (visible) => {
    const out = []
    if (visible === undefined || visible === null) return out
    if (visible instanceof Map) {
      for (const value of visible.values()) out.push(value)
      return out
    }
    if (Array.isArray(visible)) {
      for (const value of visible) out.push(value)
      return out
    }
    if (isRecord(visible)) {
      if (typeof visible.name === 'string') {
        out.push(visible)
        return out
      }
      for (const value of Object.values(visible)) out.push(value)
    }
    return out
  }

  /**
   * List visible tool rows (name/description/parameters/deferLoading/owner).
   * @returns {Promise<{ tools: object[], warnings: string[] }>}
   */
  const listTools = async () => {
    /** @type {object[]} */
    const tools = []
    diagnostics.toolsDegraded = false
    const service = tryGet(ctx, 'tools')
    if (!isRecord(service) || typeof service.view !== 'function') {
      warn('tools 服务不可用：工具清单按空处理')
      diagnostics.toolsDegraded = true
      return { tools, warnings: snapshotWarnings() }
    }
    let result
    try {
      result = await service.view(undefined)
    } catch (error) {
      warn('读取工具清单失败：' + describeError(error))
      diagnostics.toolsDegraded = true
      return { tools, warnings: snapshotWarnings() }
    }
    const visible = isRecord(result) && result.visible !== undefined ? result.visible : result
    for (const row of iterateToolRows(visible)) {
      const tool = normalizeToolRow(row)
      if (tool !== null) tools.push(tool)
    }
    return { tools, warnings: snapshotWarnings() }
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
   * @returns {AsyncIterable<{ tool: string, at: unknown }> | null}
   */
  const sessionEvents = () => {
    diagnostics.usageTruncated = false
    const service = tryGet(ctx, 'sessionQuery')
    if (!isRecord(service)) {
      warn('sessionQuery 服务不可用：用量统计降级为未知')
      return null
    }
    const list = typeof service.listSessions === 'function' ? service.listSessions : typeof service.list === 'function' ? service.list : null
    const read = typeof service.readSession === 'function' ? service.readSession : null
    if (list === null || read === null) {
      warn('sessionQuery 缺少 listSessions/readSession：用量统计降级为未知')
      return null
    }
    return (async function* sessionEventStream() {
      let sessions
      try {
        sessions = await list.call(service)
      } catch (error) {
        warn('读取会话列表失败：' + describeError(error))
        throw error
      }
      const rows = Array.isArray(sessions) ? sessions : isRecord(sessions) && Array.isArray(sessions.sessions) ? sessions.sessions : null
      if (rows === null) {
        warn('会话列表结构无法识别：用量统计降级为未知')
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
      const limited = ordered.slice(0, MAX_SESSIONS)
      if (ordered.length > MAX_SESSIONS) {
        diagnostics.usageTruncated = true
        warn('会话数量超过 ' + MAX_SESSIONS + ' 个，仅统计最近的 ' + MAX_SESSIONS + ' 个')
      }
      let yielded = 0
      for (const item of limited) {
        const session = item.session
        if (yielded >= MAX_TOTAL_EVENTS) {
          diagnostics.usageTruncated = true
          return
        }
        const id = sessionIdOf(session)
        if (id === undefined) continue
        let log
        try {
          log = await read.call(service, id)
        } catch (error) {
          warn('读取会话事件失败：' + describeError(error))
          throw error
        }
        for (const event of extractToolCallEvents(log)) {
          if (yielded >= MAX_TOTAL_EVENTS) {
            diagnostics.usageTruncated = true
            return
          }
          yielded += 1
          yield event
        }
      }
    })()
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
      try {
        return await readUserProtectedStore(resolveDataRoot(ctx, settings))
      } catch {
        return []
      }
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
        const compatibleNewer = candidates
          .filter((item) => {
            if (!isRecord(item) || typeof item.version !== 'string' || item.version.trim() === '') return false
            if (item.compatibility !== undefined) return false
            if (installedVersion !== undefined) {
              const cmp = compareSemver(item.version, installedVersion)
              if (cmp === null || cmp <= 0) return false
            } else if (compareSemver(item.version, item.version) === null) {
              return false
            }
            return true
          })
          .sort((a, b) => (compareSemver(b.version, a.version) ?? 0))
        const best = compatibleNewer[0]
        if (best === undefined) {
          return {
            ok: false,
            code: 'NO_COMPATIBLE_VERSION',
            error: '暂无适配当前 DSH 的新版本，建议先休眠该插件',
          }
        }
        chosenVersion = best.version.trim()
      } else if (installedVersion !== undefined) {
        const cmp = compareSemver(chosenVersion, installedVersion)
        if (cmp !== null && cmp <= 0) {
          return {
            ok: false,
            code: 'NO_COMPATIBLE_VERSION',
            error: '目标版本 ' + chosenVersion + ' 不高于当前版本 ' + installedVersion + '，无需升级',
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
    sessionEvents,
    get warnings() {
      return snapshotWarnings()
    },
    takeWarnings,
    getDiagnostics,
  }
}
