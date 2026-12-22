/**
 * Pure-ish report merger: entries + tools + usage + attribution -> one
 * `Report` object shared verbatim by the four panel routes.
 *
 * Honesty rules enforced here (handoff spec §2.3 / §3.1):
 * - footprint counts only always-loaded tools (`deferLoading !== true`); the
 *   summary totals deduplicate tools by name, per-plugin rows do not (a tool
 *   registered by two plugins is shown under both, the global account stays low);
 * - usage unknown never becomes 0: when the usage summary is unknown every
 *   plugin/tool gets `used30d === null`, plugins are classified `heavy-unknown`
 *   (never `idle-heavy`) and every idle-heavy/reducible aggregate is 0;
 * - a truncated usage window is not proof of disuse: with diagnostics
 *   .usageTruncated true, a plugin with zero observed calls stays `heavy-unknown`
 *   (待确认) and never enters idleHeavy* / reduciblePercent, while observed calls
 *   and unknown usage keep their existing verdicts;
 * - the eight plugin statuses and their sort order are exactly the contract:
 *   idle-heavy -> heavy-unknown -> active-heavy -> unloaded -> sleeping ->
 *   zero-burden -> user-protected -> protected (three first groups by
 *   alwaysLoadedChars desc, then name asc);
 * - configured state and runtime state are two separate facts: a written
 *   `disabled` row that the running host has not applied yet is
 *   `pendingRestart`, never silently reported as already in effect;
 * - a degraded read is announced (`dataComplete` / `degradedReasons`), and the
 *   usage window label follows the active scan-intensity session limit when the
 *   corpus was capped.
 *
 * @module dsh-plugin-slim/checkup
 */
import { readFileSync } from 'node:fs'
import {
  SCAN_INTENSITY_TIERS,
  SCAN_INTENSITY_ORDER,
  attributeTools,
  extractStaticToolsForPlugins,
  normalizeScanIntensity,
  scanIntensityRank,
} from './attribution.js'
export { extractStaticToolsForPlugins }
import {
  MILESTONES,
  buildEraTags,
  compareSemver,
  evaluatePluginCompatibility,
  normalizeUserProtectedIds,
} from './compat.js'
import { estimateTokensFromText, estimateToolFootprint, sumFootprints } from './footprint.js'
import { describeError, normalizeEntryId, protectReasonFor, sanitizeDiagnosticText, sanitizeHttpsUrl, sanitizeRepoUrl } from './host.js'
import { analyzeOverlaps } from './overlap.js'
import { MAX_SNAPSHOTS } from './patch.js'

/** Contract order for the eight plugin statuses. */
const STATUS_ORDER = Object.freeze([
  'idle-heavy',
  'heavy-unknown',
  'active-heavy',
  'unloaded',
  'sleeping',
  'zero-burden',
  'user-protected',
  'protected',
])

/** Statuses ordered by burden first, then alphabetically by name. */
const BURDEN_STATUSES = new Set(['idle-heavy', 'heavy-unknown', 'active-heavy'])

/** Warning bounds for one report. */
const MAX_WARNINGS = 20
const MAX_WARNING_CHARS = 500

/** 轻装's own npm package name. */
const SELF_PACKAGE_NAME = 'dsh-plugin-slim'

/** Concrete published version: ranges, tags and a leading `v` are rejected. */
const CONCRETE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** @param {unknown} value @returns {string | null} */
function concreteVersionOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || !CONCRETE_VERSION.test(text)) return null
  return compareSemver(text, text) === null ? null : text
}

/**
 * Read this package's own version from `../package.json`. The panel must never
 * hardcode it; a broken/missing manifest degrades to null instead of throwing.
 * @returns {string | null}
 */
function readSelfVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return isRecord(pkg) ? concreteVersionOf(pkg.version) : null
  } catch {
    return null
  }
}

/**
 * Installed 轻装 version, exported so the routes layer can add the self package
 * to an on-demand release check without duplicating manifest reads.
 */
export const SELF_VERSION = readSelfVersion()

/**
 * Compute the shared self-update state used by both the full report and the
 * lightweight POST /check-releases path. Keeping one implementation is a hard
 * contract: the lightweight route must return a `selfUpdate` object identical
 * to report.summary.selfUpdate.
 * @param {{
 *   releaseCache?: Map<string, object> | Record<string, object>,
 *   runtimeVersion?: string | null,
 *   profileName?: string,
 *   profilePath?: string,
 *   canDirectUpgrade?: boolean,
 *   selfLatestVersion?: unknown,
 *   currentVersion?: unknown,
 *   installedVersion?: unknown,
 * }} [input]
 * @returns {{
 *   selfVersion: string | null,
 *   selfLatestVersion: string | null,
 *   selfUpdateAvailable: boolean,
 *   selfUpdate: object,
 * }}
 */
function computeSelfUpdate(input = {}) {
  const options = isRecord(input) ? input : {}
  const releaseCache = normalizeReleaseCache(options.releaseCache)
  const runtimeVersionValue =
    typeof options.runtimeVersion === 'string' && options.runtimeVersion.trim() !== ''
      ? options.runtimeVersion.trim()
      : null
  const profileName =
    typeof options.profileName === 'string' && options.profileName !== ''
      ? options.profileName
      : profileNameOf(options.profilePath)
  const canDirectUpgrade = options.canDirectUpgrade === true
  // `currentVersion` is the code actually running (module-load SELF_VERSION);
  // `installedVersion` is the copy on disk (entry.version from package.json),
  // which can be newer when an update was installed but DSH has not restarted.
  const selfVersion = Object.hasOwn(options, 'currentVersion') ? concreteVersionOf(options.currentVersion) : SELF_VERSION
  const installedVersion = concreteVersionOf(options.installedVersion)
  const cachedSelfLatestVersion =
    selfVersion === null ? undefined : releaseCache.get(SELF_PACKAGE_NAME + '@' + selfVersion)?.latestVersion
  const selfLatestVersion = concreteVersionOf(
    Object.hasOwn(options, 'selfLatestVersion') ? options.selfLatestVersion : cachedSelfLatestVersion,
  )
  const selfLatestNewer =
    selfVersion !== null &&
    selfLatestVersion !== null &&
    (compareSemver(selfLatestVersion, selfVersion) ?? 0) > 0
  const selfCacheKey = selfVersion === null ? null : SELF_PACKAGE_NAME + '@' + selfVersion
  const selfCacheRow = selfCacheKey === null ? undefined : releaseCache.get(selfCacheKey)
  const explicitSelfLatest = Object.hasOwn(options, 'selfLatestVersion')
  const selfLatestComparable = selfLatestNewer
  let selfCompatibleLatestVersion = null
  let selfCompatKnown = false
  let selfLegacyLatestFallback = false
  // Per-runtime compatibility metadata exists when the cache row was written
  // by a runtime-aware check. Only rows without any of it are legacy rows that
  // may fall back to `latestVersion` as a compatible hint (M7).
  const selfCacheHasRuntimeCompatMetadata =
    selfCacheRow !== undefined &&
    (typeof selfCacheRow.compatibleCheckedRuntime === 'string' ||
      Object.hasOwn(selfCacheRow, 'compatibleLatestVersion'))
  const selfRuntimeMatchesCache =
    typeof runtimeVersionValue === 'string' &&
    runtimeVersionValue !== '' &&
    selfCacheRow !== undefined &&
    selfCacheRow.compatibleCheckedRuntime === runtimeVersionValue
  if (
    explicitSelfLatest !== true &&
    selfRuntimeMatchesCache &&
    Object.hasOwn(selfCacheRow, 'compatibleLatestVersion')
  ) {
    selfCompatKnown = true
    selfCompatibleLatestVersion = concreteVersionOf(selfCacheRow.compatibleLatestVersion)
  } else if (explicitSelfLatest !== true && selfRuntimeMatchesCache) {
    // The row was checked for this exact runtime but carries no valid
    // compatibleLatestVersion conclusion: never promote latestVersion.
    selfCompatKnown = true
    selfCompatibleLatestVersion = null
  } else if (explicitSelfLatest === true || selfCacheHasRuntimeCompatMetadata !== true) {
    // Legacy cache rows without per-runtime compatibility metadata: keep the
    // self-update hint alive but never invent a lower compatible target.
    selfLegacyLatestFallback = true
    if (selfLatestComparable) selfCompatibleLatestVersion = selfLatestVersion
  }
  let selfTargetVersion = null
  if (
    selfCompatibleLatestVersion !== null &&
    selfVersion !== null &&
    (compareSemver(selfCompatibleLatestVersion, selfVersion) ?? 0) > 0
  ) {
    selfTargetVersion = selfCompatibleLatestVersion
  } else if (selfLegacyLatestFallback === true && selfCompatKnown !== true && selfLatestComparable) {
    selfTargetVersion = selfLatestVersion
  }
  // An installed copy newer than the running code means the update already
  // landed on disk: the only remaining step is restarting DSH. Do not offer an
  // install (the host would reject target <= installed as NO_COMPATIBLE_VERSION)
  // unless npm has an even newer compatible target than the installed copy.
  const selfPendingInstalled =
    selfVersion !== null &&
    installedVersion !== null &&
    (compareSemver(installedVersion, selfVersion) ?? 0) > 0
  const selfRestartRequired =
    selfPendingInstalled &&
    (selfTargetVersion === null || (compareSemver(installedVersion, selfTargetVersion) ?? 0) >= 0)
  const selfHasUpdate =
    selfRestartRequired !== true &&
    selfTargetVersion !== null &&
    selfVersion !== null &&
    (compareSemver(selfTargetVersion, selfVersion) ?? 0) > 0
  const selfUpdateAvailable = selfRestartRequired ? false : selfLatestNewer
  const selfUpgradeCommand =
    selfTargetVersion !== null && selfRestartRequired !== true
      ? (profileName !== '' ? 'dsh plugin --profile ' + profileName + ' ' : 'dsh plugin ') +
        'add ' +
        SELF_PACKAGE_NAME +
        '@' +
        selfTargetVersion
      : null
  const selfUpdate = {
    packageName: SELF_PACKAGE_NAME,
    currentVersion: selfVersion,
    installedVersion,
    latestVersion: selfLatestVersion,
    compatibleLatestVersion: selfCompatibleLatestVersion,
    targetVersion: selfTargetVersion,
    hasUpdate: selfHasUpdate,
    restartRequired: selfRestartRequired,
    checkedAt: selfCacheRow !== undefined ? selfCacheRow.checkedAt : null,
    canDirectUpgrade,
    upgradeCommand: selfUpgradeCommand,
  }
  return { selfVersion, selfLatestVersion, selfUpdateAvailable, selfUpdate }
}

/**
 * Build the report-shaped `summary.selfUpdate` object from one release cache.
 * Exported for the lightweight POST /check-releases path so both paths share
 * one version comparison and compatibility decision.
 * @param {Parameters<typeof computeSelfUpdate>[0]} [input]
 * @returns {object}
 */
export function buildSelfUpdate(input = {}) {
  return computeSelfUpdate(input).selfUpdate
}

/**
 * Read the profile-installed 轻装 version from entry rows. `version` is the
 * on-disk package.json version; `profileVersion` and `installVersion` are
 * fallbacks. A foreign row that merely reuses the loader id `plugin-slim` is
 * ignored when it declares another package name.
 * @param {unknown[]} entries
 * @returns {string | null}
 */
export function selfInstalledVersionOf(entries) {
  for (const row of Array.isArray(entries) ? entries : []) {
    if (!isRecord(row)) continue
    const name = textOf(row.name)
    const entryId = textOf(row.entryId) || textOf(row.id)
    const selfRow =
      name === SELF_PACKAGE_NAME ||
      entryId === SELF_PACKAGE_NAME ||
      (entryId === 'plugin-slim' && (name === '' || name === 'plugin-slim'))
    if (!selfRow) continue
    const version =
      concreteVersionOf(row.version) ?? concreteVersionOf(row.profileVersion) ?? concreteVersionOf(row.installVersion)
    if (version !== null) return version
  }
  return null
}

/** Package.json dependency groups in dependent-relationship priority order. */
const DECLARED_DEPENDENCY_GROUPS = ['dependencies', 'peerDependencies', 'optionalDependencies']

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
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

/** Trim, bound and de-duplicate warnings keeping first-seen order. */
function finalizeWarnings(messages) {
  const seen = new Set()
  const out = []
  for (const message of messages) {
    if (typeof message !== 'string' || message === '') continue
    const bounded = message.length <= MAX_WARNING_CHARS ? message : message.slice(0, MAX_WARNING_CHARS - 1) + '…'
    if (seen.has(bounded)) continue
    seen.add(bounded)
    out.push(bounded)
    if (out.length >= MAX_WARNINGS) break
  }
  return out
}

/**
 * Normalize one entry's declared dependency groups (package.json keys read by
 * the host adapter). Returns undefined when the field was never read, so
 * "unknown" stays distinct from "declares nothing".
 * @param {unknown} value
 * @returns {{ dependencies: string[], peerDependencies: string[], optionalDependencies: string[] } | undefined}
 */
function normalizeDeclaredDependencies(value) {
  if (!isRecord(value)) return undefined
  const out = {}
  for (const group of DECLARED_DEPENDENCY_GROUPS) {
    const raw = value[group]
    const names = []
    for (const name of Array.isArray(raw) ? raw : []) {
      if (typeof name === 'string' && name !== '' && !names.includes(name)) names.push(name)
    }
    out[group] = names
  }
  return out
}

/**
 * Reverse dependency rows for one plugin: other enabled plugins that declare
 * this plugin's package name in one of their dependency groups. Priority is
 * dependencies > peerDependencies > optionalDependencies, one row per entryId,
 * sorted by name. Disabled entries and the plugin itself never appear.
 * @param {any[]} entries @param {any} entry
 * @returns {Array<{ entryId: string, name: string, relation: 'dependencies' | 'peerDependencies' | 'optionalDependencies' }>}
 */
function buildDependents(entries, entry) {
  const seen = new Set()
  const out = []
  for (const other of entries) {
    if (other.entryId === entry.entryId) continue
    if (other.enabled !== true) continue
    const declared = other.declaredDependencies
    if (declared === undefined) continue
    let relation = null
    for (const group of DECLARED_DEPENDENCY_GROUPS) {
      if (declared[group].includes(entry.name)) {
        relation = group
        break
      }
    }
    if (relation === null) continue
    if (seen.has(other.entryId)) continue
    seen.add(other.entryId)
    out.push({ entryId: other.entryId, name: other.name, relation })
  }
  out.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return out
}

/** Normalize plugin skill rows (bounded to 30, description <= 300 chars). */
function normalizeSkills(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const rawName = textOf(item.name)
    const rawDescription = typeof item.description === 'string' ? item.description.trim() : ''
    if (rawName === '' && rawDescription === '') continue
    const name = (rawName !== '' ? rawName : rawDescription.slice(0, 60)).slice(0, 120)
    const description =
      rawDescription.length <= 300 ? rawDescription : rawDescription.slice(0, 300)
    const chars =
      typeof item.chars === 'number' && Number.isFinite(item.chars) && item.chars >= 0
        ? Math.round(item.chars)
        : (rawName + ' ' + rawDescription).trim().length
    const estimatedTokens =
      typeof item.estimatedTokens === 'number' &&
      Number.isFinite(item.estimatedTokens) &&
      item.estimatedTokens >= 0
        ? Math.round(item.estimatedTokens)
        : estimateTokensFromText((rawName + ' ' + rawDescription).trim())
    out.push({ name, description, chars, estimatedTokens })
    if (out.length >= 30) break
  }
  return out
}

/** @param {unknown} value @returns {'official' | 'local' | 'community' | null} */
function normalizePluginOriginValue(value) {
  return value === 'official' || value === 'local' || value === 'community' ? value : null
}

/** Whether one version/name/source spec points at a local development path. */
function isLocalOriginSpec(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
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
 * Pass through a valid host-provided pluginOrigin; otherwise derive the same
 * three-way enum from the entry facts so custom attribution/entry mocks stay
 * backwards compatible.
 * @param {Record<string, any>} row
 * @returns {'official' | 'local' | 'community'}
 */
function derivePluginOrigin(row) {
  const explicit = normalizePluginOriginValue(row.pluginOrigin)
  if (explicit !== null) return explicit
  const name = textOf(row.name) || textOf(row.entryId)
  if (
    row.source === 'local' ||
    isLocalOriginSpec(row.version) ||
    isLocalOriginSpec(name) ||
    isLocalOriginSpec(row.entryId)
  ) {
    return 'local'
  }
  if (
    name.toLowerCase().startsWith('@deepseek-ai/') ||
    row.builtin === true ||
    row.system === true ||
    row.installationBundle === true ||
    row.origin === 'installation' ||
    row.source === 'installation'
  ) {
    return 'official'
  }
  return 'community'
}

/** Normalize the host entry rows into the report's plugin skeleton rows. */
function normalizeEntries(entries) {
  const out = []
  const seen = new Set()
  for (const row of Array.isArray(entries) ? entries : []) {
    if (!isRecord(row)) continue
    const entryId = textOf(row.entryId) || textOf(row.id) || textOf(row.name)
    if (entryId === '' || seen.has(entryId)) continue
    seen.add(entryId)
    out.push({
      entryId,
      name: textOf(row.name) || entryId,
      version: typeof row.version === 'string' && row.version !== '' ? row.version : null,
      description: typeof row.description === 'string' ? row.description : '',
      rawDescription: typeof row.rawDescription === 'string' ? row.rawDescription : '',
      keywords: Array.isArray(row.keywords) ? row.keywords.filter((value) => typeof value === 'string') : [],
      enabled: row.enabled !== false && row.disabled !== true,
      configuredEnabled: typeof row.configuredEnabled === 'boolean' ? row.configuredEnabled : undefined,
      expressionManaged: row.expressionManaged === true,
      builtin: row.builtin === true,
      system: row.system === true,
      pluginOrigin: derivePluginOrigin(row),
      origin: typeof row.origin === 'string' && row.origin !== '' ? row.origin : undefined,
      source: typeof row.source === 'string' && row.source !== '' ? row.source : 'unknown',
      unresolvedName: row.unresolvedName === true,
      hasClientPanel: row.hasClientPanel === true,
      declaredProtected: row.protected === true,
      declaredProtectReason: typeof row.protectReason === 'string' ? row.protectReason : null,
      declaredDependencies: normalizeDeclaredDependencies(row.declaredDependencies),
      fiberPhase: row.fiberPhase === undefined ? undefined : row.fiberPhase,
      engines: isRecord(row.engines) ? row.engines : undefined,
      peerDependencies: isRecord(row.peerDependencies) ? row.peerDependencies : undefined,
      dsh: isRecord(row.dsh) ? row.dsh : undefined,
      installationBundle: row.installationBundle === true,
      // Defense in depth: the host already sanitizes package.json URLs, but a
      // report must never echo an unsafe URL supplied by any other caller.
      issuesUrl: sanitizeHttpsUrl(row.issuesUrl),
      repoUrl: sanitizeRepoUrl(row.repoUrl),
      skills: normalizeSkills(row.skills),
      fromProfileDepsOnly: row.fromProfileDepsOnly === true,
      notInBundles: row.notInBundles === true,
      installedAt: isoDateOf(row.installedAt),
      publishedAt: isoDateOf(row.publishedAt),
      profileVersion: typeof row.profileVersion === 'string' && row.profileVersion !== '' ? row.profileVersion : null,
      installVersion: typeof row.installVersion === 'string' && row.installVersion !== '' ? row.installVersion : null,
      shadowedByProfile: row.shadowedByProfile === true,
      compatibilityExemptions: row.compatibilityExemptions ?? row.exemptions,
      runtimeVersion: normalizeRuntimeVersion(row.runtimeVersion),
    })
  }
  return out
}

/** Normalize optional bundle membership rows from the host (entryIds already bare where possible). */
function normalizeBundleMembership(bundles) {
  const out = []
  const seenBundles = new Set()
  for (const bundle of Array.isArray(bundles) ? bundles : []) {
    if (!isRecord(bundle)) continue
    // Only an enabled bundle contributes its layer; disabled bundles in DSH's
    // listBundles may still carry a row entryId borrowed from live entries of
    // another bundle, so they must never establish membership on their own.
    if (bundle.enabled !== true) continue
    const name = textOf(bundle.name).trim()
    if (name === '' || seenBundles.has(name)) continue
    const entryIds = []
    const seenEntries = new Set()
    for (const value of Array.isArray(bundle.entryIds) ? bundle.entryIds : []) {
      if (typeof value !== 'string') continue
      const entryId = normalizeEntryId(value.trim())
      if (entryId === '' || seenEntries.has(entryId)) continue
      seenEntries.add(entryId)
      entryIds.push(entryId)
    }
    if (entryIds.length === 0) continue
    seenBundles.add(name)
    out.push({ name, enabled: bundle.enabled === true, entryIds })
  }
  // B-02: an entryId claimed by more than one enabled bundle is ambiguous.
  // Leave that row unattributed rather than letting array order pick a winner.
  const claims = new Map()
  for (const bundle of out) {
    for (const entryId of bundle.entryIds) claims.set(entryId, (claims.get(entryId) || 0) + 1)
  }
  return out
    .map((bundle) => ({ ...bundle, entryIds: bundle.entryIds.filter((entryId) => claims.get(entryId) === 1) }))
    .filter((bundle) => bundle.entryIds.length > 0)
}

/** Normalize tool rows, keeping model-facing fields intact for footprint sizing. */
function normalizeTools(tools) {
  const out = []
  const seen = new Set()
  for (const row of Array.isArray(tools) ? tools : []) {
    if (!isRecord(row)) continue
    const name = textOf(row.name)
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    const tool = { name, description: typeof row.description === 'string' ? row.description : '' }
    if (row.parameters !== undefined && row.parameters !== null) tool.parameters = row.parameters
    if (row.deferLoading === true) tool.deferLoading = true
    if (typeof row.owner === 'string' && row.owner !== '') tool.owner = row.owner
    if (row.staticEstimated === true) tool.staticEstimated = true
    if (
      typeof row.estimatedParametersChars === 'number' &&
      Number.isFinite(row.estimatedParametersChars) &&
      row.estimatedParametersChars >= 0
    ) {
      tool.estimatedParametersChars = Math.round(row.estimatedParametersChars)
    }
    out.push(tool)
  }
  return out
}

/** Normalize the usage summary ({ byTool: Map | object, unknown }) defensively. */
function normalizeUsage(usage) {
  if (!isRecord(usage)) return { byTool: new Map(), unknown: true }
  const byTool = usage.byTool instanceof Map ? usage.byTool : isRecord(usage.byTool) ? usage.byTool : new Map()
  return { byTool, unknown: usage.unknown === true }
}

/**
 * Per-tool usage facts. Unknown usage is null - never 0 (honesty red line).
 * @returns {{ count: number | null, errorCount: number | null, lastUsedAt: string | null }}
 */
function usageFor(usage, name) {
  if (usage.unknown === true) return { count: null, errorCount: null, lastUsedAt: null }
  const entry =
    usage.byTool instanceof Map
      ? usage.byTool.get(name)
      : isRecord(usage.byTool) && Object.hasOwn(usage.byTool, name)
        ? usage.byTool[name]
        : undefined
  if (!isRecord(entry)) return { count: 0, errorCount: 0, lastUsedAt: null }
  const count = typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count >= 0 ? entry.count : 0
  const errorCount =
    typeof entry.errorCount === 'number' && Number.isFinite(entry.errorCount) && entry.errorCount >= 0
      ? entry.errorCount
      : 0
  const lastUsedAt = typeof entry.lastUsedAt === 'string' && entry.lastUsedAt !== '' ? entry.lastUsedAt : null
  return { count, errorCount, lastUsedAt }
}

/**
 * Normalize one always-loaded footprint record; null when any field is not a
 * finite non-negative number (a corrupt snapshot must not inject junk).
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

/** Normalize the configured `disabled` map (Map or plain object) into a Map. */
function normalizeConfiguredDisabled(value) {
  const map = new Map()
  if (value instanceof Map) {
    for (const [key, row] of value.entries()) {
      if (typeof key === 'string' && key !== '' && typeof row === 'boolean') map.set(key, row)
    }
    return map
  }
  if (isRecord(value)) {
    for (const [key, row] of Object.entries(value)) {
      if (key !== '' && typeof row === 'boolean') map.set(key, row)
    }
  }
  return map
}

/** Normalize the per-entry last-known footprint map (Map or plain object). */
function normalizeFootprintsMap(value) {
  const map = new Map()
  const source = value instanceof Map ? value.entries() : isRecord(value) ? Object.entries(value) : []
  for (const [key, row] of source) {
    if (typeof key !== 'string' || key === '') continue
    const footprint = normalizeFootprint(row)
    if (footprint !== null) map.set(key, footprint)
  }
  return map
}

/** Normalize host degradation flags; anything missing is not degraded. */
function normalizeDiagnostics(value) {
  if (!isRecord(value)) {
    return {
      entriesDegraded: false,
      toolsDegraded: false,
      usageTruncated: false,
      toolsProbeDetail: null,
      cuaEnabled: null,
    }
  }
  const probeDetail =
    typeof value.toolsProbeDetail === 'string' && value.toolsProbeDetail.trim() !== ''
      ? value.toolsProbeDetail.trim().slice(0, 240)
      : null
  return {
    entriesDegraded: value.entriesDegraded === true,
    toolsDegraded: value.toolsDegraded === true,
    usageTruncated: value.usageTruncated === true,
    toolsProbeDetail: probeDetail,
    cuaEnabled: value.cuaEnabled === true ? true : value.cuaEnabled === false ? false : null,
  }
}

/** Normalize a date-ish value to an ISO string, or null. @param {unknown} value */
function isoDateOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

/** @param {unknown} value @returns {string | null} */
function normalizeRuntimeVersion(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Normalize `<profile>/compatibility.json` exemptions. Map and plain-object
 * inputs are accepted; only `name@version -> string[]` rows survive.
 * @param {unknown} value
 * @returns {Record<string, string[]>}
 */
function normalizeExemptions(value) {
  const out = {}
  const source = value instanceof Map ? value.entries() : isRecord(value) ? Object.entries(value) : []
  for (const [key, row] of source) {
    if (typeof key !== 'string' || key === '') continue
    if (Array.isArray(row)) {
      const runtimes = row.filter((entry) => typeof entry === 'string' && entry !== '')
      if (runtimes.length > 0) out[key] = runtimes
    } else if (typeof row === 'string' && row !== '') {
      out[key] = [row]
    }
  }
  return out
}

/**
 * Normalize a release cache (`name@version -> { publishedAt, checkedAt,
 * latestVersion?, compatibleLatestVersion?, compatibleCheckedRuntime? }`). The
 * optional `latestVersion` powers the self-update hint and survives only when
 * it is a concrete version. Compatibility fields are preserved only in their
 * valid shapes: a concrete version string or explicit `null` for the target,
 * and a non-empty string for the runtime it was checked against.
 * @param {unknown} value
 * @returns {Map<string, {
 *   publishedAt: string,
 *   checkedAt: string,
 *   latestVersion?: string,
 *   compatibleLatestVersion?: string | null,
 *   compatibleCheckedRuntime?: string,
 * }>}
 */
function normalizeReleaseCache(value) {
  const out = new Map()
  const source = value instanceof Map ? value.entries() : isRecord(value) ? Object.entries(value) : []
  for (const [key, row] of source) {
    if (typeof key !== 'string' || key === '' || !isRecord(row)) continue
    const publishedAt = isoDateOf(row.publishedAt)
    const checkedAt = isoDateOf(row.checkedAt)
    if (publishedAt === null || checkedAt === null) continue
    const normalized = { publishedAt, checkedAt }
    const latestVersion = concreteVersionOf(row.latestVersion)
    if (latestVersion !== null) normalized.latestVersion = latestVersion
    if (row.compatibleLatestVersion === null) {
      normalized.compatibleLatestVersion = null
    } else {
      const compatibleLatestVersion = concreteVersionOf(row.compatibleLatestVersion)
      if (compatibleLatestVersion !== null) normalized.compatibleLatestVersion = compatibleLatestVersion
    }
    const compatibleCheckedRuntime =
      typeof row.compatibleCheckedRuntime === 'string' ? row.compatibleCheckedRuntime.trim() : ''
    if (compatibleCheckedRuntime !== '') normalized.compatibleCheckedRuntime = compatibleCheckedRuntime
    out.set(key, normalized)
  }
  return out
}

/** Latest `checkedAt` of one normalized release cache, or null. */
function latestCacheCheckedAt(cache) {
  let latest = null
  for (const row of cache.values()) latest = latestTimestamp(latest, row.checkedAt)
  return latest
}

/** Derive the profile name from a profile path (basename, cross-platform). */
function profileNameOf(profilePath) {
  if (typeof profilePath !== 'string' || profilePath.trim() === '') return ''
  const parts = profilePath.split(/[\\/]/).filter((part) => part !== '')
  return parts.length === 0 ? '' : parts[parts.length - 1]
}

/**
 * Non-negative truncated-plugin count announced by the attribution scan.
 * A caller-provided attribution mock may omit `stats`; that is not a
 * degradation (0), which keeps custom mocks backwards compatible.
 * @param {unknown} attribution
 * @returns {number}
 */
function truncatedPluginCount(attribution) {
  if (!isRecord(attribution) || !isRecord(attribution.stats)) return 0
  const value = attribution.stats.truncatedPlugins
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

/**
 * Non-negative incomplete-plugin count announced by the attribution scan
 * (unreadable root/subdirectory, stat or read failure). A caller-provided
 * attribution mock may omit stats; that is not a degradation (0), which keeps
 * custom mocks backwards compatible.
 * @param {unknown} attribution
 * @returns {number}
 */
function incompletePluginCount(attribution) {
  if (!isRecord(attribution) || !isRecord(attribution.stats)) return 0
  const value = attribution.stats.incompletePlugins
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

/** Human-readable MB figure used by the scan-budget wording. @param {number} bytes */
function formatScanMb(bytes) {
  const mb = bytes / (1024 * 1024)
  return (Number.isInteger(mb) ? String(mb) : mb.toFixed(1)) + ' MB'
}

/** Human-readable seconds figure used by the scan-budget wording (6500 ms -> '6.5 秒'). @param {number} ms */
function formatScanSeconds(ms) {
  const seconds = ms / 1000
  return (Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(1)))) + ' 秒'
}

/**
 * Generate the user-facing scan reason from the scan facts. Only an incomplete
 * scan carries a reason; the wording is the shared A/B contract (task 9 §1.3)
 * so the panel can display it verbatim. The scan mode only changes the
 * truncated wording (a deep scan that still hits a cap versus a regular scan
 * that can be retried deeper). Tier labels come from SCAN_INTENSITY_TIERS so
 * the 6-tier ladder never mislabels deeper tiers as '深度'.
 * @param {boolean} scanTruncated
 * @param {boolean} scanReadFailed
 * @param {'standard' | 'deep'} scanMode
 * @param {string} [scanIntensity]
 * @param {'deep' | 'max' | null} [deepScanIntensity]
 * @param {string | null} [actualScanTier]
 * @returns {string | null}
 */
function scanReasonFor(scanTruncated, scanReadFailed, scanMode, scanIntensity = 'standard', deepScanIntensity = null, actualScanTier = null) {
  if (scanReadFailed === true && scanTruncated !== true) return '有目录或文件读取失败（权限或占用），可点击「重试扫描」'
  if (scanReadFailed === true && scanTruncated === true) return '扫描触发上限且部分目录或文件读取失败，可重试扫描'
  // Prefer the budget tier that actually produced this scan (a lower tier may
  // reuse a fresh wider cached scan), then fall back to the requested tier.
  const explicitTier =
    typeof actualScanTier === 'string' && Object.hasOwn(SCAN_INTENSITY_TIERS, actualScanTier) ? actualScanTier : null
  // A targeted deep scan honours its explicit deep/max tier first but never
  // uses a narrower budget than the main tier (matching attributeTools(): an
  // ultra/max main tier keeps its own budget even when deep is requested).
  const deepScanTier = deepScanIntensity === 'max' ? 'max' : 'deep'
  const mainTierId = normalizeScanIntensity(scanIntensity)
  const fallbackDeepTier = scanIntensityRank(mainTierId) > scanIntensityRank(deepScanTier) ? mainTierId : deepScanTier
  const activeTierId = explicitTier ?? (scanMode === 'deep' ? fallbackDeepTier : normalizeScanIntensity(scanIntensity))
  const tier = SCAN_INTENSITY_TIERS[activeTierId] ?? SCAN_INTENSITY_TIERS.standard
  const filesLabel = tier.maxFiles + ' 文件 / ' + formatScanMb(tier.maxBytes)
  const secondsLabel = formatScanSeconds(tier.timeBudgetMs)
  // Only tiers below deep can be widened by a targeted deep scan; deep, ultra
  // and max are already at (or above) the deep budget, so suggesting it would mislead.
  if (scanTruncated === true && scanMode !== 'deep' && scanIntensityRank(activeTierId) < scanIntensityRank('deep')) {
    return '常规扫描触及上限（最多 ' + filesLabel + '），可点击「深度扫描」仅对该插件扩大范围'
  }
  if (scanTruncated === true) {
    return '已扩大至' + tier.label + '扫描上限（最多 ' + filesLabel + ' 或 ' + secondsLabel + '），仍含超大构建产物，请按需手动决定是否休眠'
  }
  return null
}

/**
 * Read one plugin's scan facts published by attributeTools.byPluginMeta. A
 * custom attribution mock without the map (or without the incremental fields)
 * keeps the backwards-compatible defaults false / false / 'standard' / null, so
 * clean plugins are never downgraded by a missing field.
 * @param {unknown} attribution @param {string} entryId
 * @param {'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max'} [scanIntensity]
 * @param {'deep' | 'max' | null} [deepScanIntensity]
 */
function pluginScanFacts(attribution, entryId, scanIntensity = 'standard', deepScanIntensity = null) {
  const metaMap = isRecord(attribution) ? attribution.byPluginMeta : undefined
  let meta
  if (metaMap instanceof Map) meta = metaMap.get(entryId)
  else if (isRecord(metaMap) && Object.hasOwn(metaMap, entryId)) meta = metaMap[entryId]
  if (!isRecord(meta)) {
    return {
      scanIncomplete: false,
      scanTruncated: false,
      scanReadFailed: false,
      scanMode: 'standard',
      scanReason: null,
      hasDynamicRegistration: false,
    }
  }
  const scanTruncated = meta.truncated === true
  const scanReadFailed = meta.incomplete === true
  const scanMode = meta.scanMode === 'deep' ? 'deep' : 'standard'
  const scanIncomplete = scanTruncated || scanReadFailed
  return {
    scanIncomplete,
    scanTruncated,
    scanReadFailed,
    scanMode,
    scanReason: scanIncomplete
      ? scanReasonFor(scanTruncated, scanReadFailed, scanMode, scanIntensity, deepScanIntensity, meta.scanTier ?? null)
      : null,
    hasDynamicRegistration: meta.hasDynamicRegistration === true,
  }
}

/** Latest ISO timestamp of two candidates (null-safe). */
function latestTimestamp(left, right) {
  if (left === null) return right
  if (right === null) return left
  return left >= right ? left : right
}

/**
 * Classify one plugin into the contract's eight statuses. A profile-deps-only
 * row that is not loaded while configured enabled is 'unloaded' (distinct from
 * a truly sleeping row).
 *
 * M2 anti-false-kill guard: an unconfirmed plugin must never be suggested for
 * sleep. A plugin whose own source scan was truncated/unreadable, or that
 * dynamically registers tools while some system tools stay unattributed, is
 * 'heavy-unknown' instead of 'idle-heavy'.
 *
 * Task 10 zero-tool guard: a plugin that attributes no always-loaded tool used
 * to short-circuit to 'zero-burden' before those unknown facts were considered,
 * which turned "attribution unknown" into "zero burden". The zero-tool branch
 * now keeps the same honesty rules: an incomplete scan or unconfirmed dynamic
 * registration is 'heavy-unknown'; only a complete, determinate scan may claim
 * 'zero-burden'. Real observed usage stays 'active-heavy' even when the scan was
 * incomplete, so a heavily used plugin is never downgraded.
 * P0-1 usage-cap guard: when the host truncated the usage corpus (session
 * count, total events or per-session events), zero observed calls only mean
 * "not seen inside the scanned window", never "unused". Such a row stays
 * 'heavy-unknown' (待确认) and contributes nothing to idleHeavy* / reduciblePercent;
 * observed calls (used30d > 0) and unknown usage (used30d === null) keep their
 * existing verdicts.
 * @param {any} plugin @param {boolean} hasUnattributedTools @param {boolean} [usageTruncated]
 */
function classifyStatus(plugin, hasUnattributedTools, usageTruncated = false) {
  if (plugin.protected === true) return 'protected'
  if (plugin.userProtected === true) return 'user-protected'
  if (plugin.enabled !== true) {
    if (plugin.fromProfileDepsOnly === true && plugin.configuredEnabled !== false) return 'unloaded'
    return 'sleeping'
  }
  // Honesty red line (task 20 A1): a plugin whose tools came from the static
  // source fallback must never be suggested for sleep. Even with zero observed
  // usage it stays heavy-unknown (never idle-heavy).
  if (plugin.staticEstimated === true && (plugin.used30d === null || plugin.used30d === 0)) {
    return 'heavy-unknown'
  }
  if (plugin.alwaysLoadedTools === 0) {
    if (plugin.toolsFallbackOnly === true) return 'heavy-unknown'
    if (plugin.scanIncomplete === true) return 'heavy-unknown'
    if (plugin.hasDynamicRegistration === true && hasUnattributedTools === true) return 'heavy-unknown'
    return 'zero-burden'
  }
  if (plugin.used30d === null) return 'heavy-unknown'
  if (plugin.used30d === 0) {
    if (plugin.scanIncomplete === true) return 'heavy-unknown'
    if (plugin.hasDynamicRegistration === true && hasUnattributedTools === true) return 'heavy-unknown'
    // P0-1: a capped usage window may hide every call of this plugin, so zero
    // observations are unconfirmed and must never become a sleep suggestion.
    if (usageTruncated === true) return 'heavy-unknown'
    // Conservative red line: only an all-exact attribution may suggest
    // 'idle-heavy'; heuristic/mixed rows stay 'heavy-unknown' (unconfirmed) and
    // never enter the idleHeavy*/reduciblePercent aggregates.
    return plugin.attributionConfidence === 'exact' ? 'idle-heavy' : 'heavy-unknown'
  }
  return 'active-heavy'
}

/** Contract ordering: burden groups by chars desc, everything else by name. */
function sortPlugins(plugins) {
  return plugins.sort((left, right) => {
    const leftGroup = STATUS_ORDER.indexOf(left.status)
    const rightGroup = STATUS_ORDER.indexOf(right.status)
    if (leftGroup !== rightGroup) return leftGroup - rightGroup
    if (BURDEN_STATUSES.has(left.status) && left.alwaysLoadedChars !== right.alwaysLoadedChars) {
      return right.alwaysLoadedChars - left.alwaysLoadedChars
    }
    if (left.name < right.name) return -1
    if (left.name > right.name) return 1
    return 0
  })
}

/**
 * Public report shape of the newest unrestored snapshot (null when none).
 * `externalModified` tells the user that the file changed after the operator
 * wrote it, so an exact undo can no longer be offered as a blind overwrite.
 * @param {unknown} snapshot @param {boolean} externalModified
 */
function normalizeLatestSnapshot(snapshot, externalModified) {
  if (!isRecord(snapshot) || typeof snapshot.id !== 'string' || snapshot.id === '') return null
  const changes = Array.isArray(snapshot.changes) ? snapshot.changes : []
  return {
    id: snapshot.id,
    createdAt: typeof snapshot.createdAt === 'string' ? snapshot.createdAt : '',
    count: changes.length,
    summary: typeof snapshot.summary === 'string' ? snapshot.summary : '',
    externalModified: externalModified === true,
  }
}

/** Build one per-plugin tool row (footprint + honest usage). */
function buildToolRow(tool, usage) {
  const baseFootprint = estimateToolFootprint(tool)
  const staticEstimated = tool.staticEstimated === true
  const staticParametersChars =
    staticEstimated &&
    typeof tool.estimatedParametersChars === 'number' &&
    Number.isFinite(tool.estimatedParametersChars) &&
    tool.estimatedParametersChars > 0
      ? Math.round(tool.estimatedParametersChars)
      : 0
  // Static fallback parameters are measured as a conservative source block
  // length; add that span to the name/description footprint instead of
  // pretending the block is a runtime schema object.
  const chars = baseFootprint.chars + staticParametersChars
  const estimatedTokens =
    baseFootprint.estimatedTokens + Math.ceil(staticParametersChars * 0.28)
  const usageRow = usageFor(usage, tool.name)
  const attributionConfidence =
    tool.attributionConfidence === 'exact' || tool.attributionConfidence === 'heuristic' ? tool.attributionConfidence : 'exact'
  const row = {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    chars,
    estimatedTokens,
    deferred: baseFootprint.deferred === true,
    schemaMeasured: staticEstimated ? false : baseFootprint.schemaMeasured === true,
    attributionConfidence,
    used30d: usageRow.count,
    errorCount: usageRow.errorCount,
    lastUsedAt: usageRow.lastUsedAt,
  }
  if (staticEstimated) {
    row.staticEstimated = true
    row.estimatedParametersChars = staticParametersChars
  }
  return row
}

/**
 * Conservative plugin-level attribution confidence: only a list made entirely of
 * 'exact' rows stays 'exact'; any 'heuristic' row makes the aggregate 'mixed'
 * (or plain 'heuristic' when nothing is exact); an empty list has no evidence.
 * @param {{ attributionConfidence: 'exact' | 'heuristic' }[]} rows
 * @returns {'exact' | 'mixed' | 'heuristic' | null}
 */
function aggregateAttributionConfidence(rows) {
  if (rows.length === 0) return null
  let exact = 0
  for (const row of rows) {
    if (row.attributionConfidence === 'exact') exact += 1
  }
  if (exact === 0) return 'heuristic'
  return exact === rows.length ? 'exact' : 'mixed'
}

/**
 * Non-deferred tool names still offered by enabled plugins outside `excluded`.
 *
 * P0-2: sleeping one set of plugins only frees a tool when every enabled
 * provider belongs to that set. A tool kept by any other running plugin
 * (active-heavy, heavy-unknown, protected, pending-sleep, ...) stays loaded,
 * so it must not be counted as reducible. Tools shared only inside the set
 * still dedupe to a single name.
 * @param {any[]} plugins
 * @param {Set<any>} excluded
 * @returns {Set<string>}
 */
function toolNamesProvidedOutside(plugins, excluded) {
  const names = new Set()
  for (const plugin of plugins) {
    if (plugin.enabled !== true || excluded.has(plugin)) continue
    for (const tool of plugin.tools) {
      if (tool.deferred !== true) names.add(tool.name)
    }
  }
  return names
}

/**
 * Build the full checkup Report shared by GET /report and every POST response.
 *
 * @param {{
 *   entries?: unknown,
 *   tools?: unknown,
 *   usage?: { byTool?: Map<string, object> | object, unknown?: boolean },
 *   patchPath?: string | null,
 *   patchWritable?: boolean,
 *   latestSnapshot?: unknown,
 *   latestSnapshotExternalModified?: boolean,
 *   configuredDisabled?: Map<string, boolean> | Record<string, boolean>,
 *   snapshotsDir?: string | null,
 *   maxSnapshots?: number,
 *   lastKnownFootprints?: Map<string, object> | Record<string, object>,
 *   diagnostics?: { entriesDegraded?: boolean, toolsDegraded?: boolean, usageTruncated?: boolean },
 *   warnings?: string[],
 *   now?: Date | number | string,
 *   profilePath?: string,
 *   profileName?: string,
 *   runtimeVersion?: string | null,
 *   exemptions?: Map<string, string[]> | Record<string, string[]>,
 *   releaseCache?: Map<string, object> | Record<string, object>,
 *   selfLatestVersion?: string | null,
 *   releaseCacheCheckedAt?: string | null,
 *   deepScanEntryIds?: Iterable<string> | string[],
 *   deepScanIntensity?: 'deep' | 'max',
 *   scanIntensity?: 'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max',
 *   userProtectedIds?: Iterable<string> | string[],
 *   attribution?: {
 *     byPlugin?: Map<string, object[]>,
 *     byTool?: Map<string, string[]>,
 *     byPluginMeta?: Map<string, { truncated?: boolean, incomplete?: boolean, scanMode?: 'standard' | 'deep', hasDynamicRegistration?: boolean, scanTier?: 'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max' }>,
 *     warnings?: string[],
 *     stats?: { truncatedPlugins?: number, incompletePlugins?: number },
 *   },
 * }} [input]
 * @returns {Promise<object>}
 */
export async function buildCheckupReport(input = {}) {
  const options = isRecord(input) ? input : {}
  const nowDate = resolveNow(options.now)
  const scanIntensity = normalizeScanIntensity(options.scanIntensity)
  const scanTier = SCAN_INTENSITY_TIERS[scanIntensity]
  const entries = normalizeEntries(options.entries)
  const usage = normalizeUsage(options.usage)
  const runtimeVersionValue = Object.hasOwn(options, 'runtimeVersion')
    ? normalizeRuntimeVersion(options.runtimeVersion)
    : entries.find((entry) => entry.runtimeVersion !== null)?.runtimeVersion ?? null
  const exemptionSource = Object.hasOwn(options, 'exemptions')
    ? options.exemptions
    : entries.find((entry) => isRecord(entry.compatibilityExemptions))?.compatibilityExemptions
  const exemptions = normalizeExemptions(exemptionSource)
  const releaseCache = normalizeReleaseCache(options.releaseCache)
  const releaseCacheCheckedAt =
    isoDateOf(options.releaseCacheCheckedAt) ?? latestCacheCheckedAt(releaseCache)
  const profileName =
    typeof options.profileName === 'string' && options.profileName !== ''
      ? options.profileName
      : profileNameOf(options.profilePath)
  // P1: the panel shows 轻装's own version and whether npm has a newer latest.
  // Callers may inject `selfLatestVersion` (tests / future host hints); otherwise
  // it comes from the on-demand release cache, so boot stays fully offline.
  const canDirectUpgrade = options.canDirectUpgrade === true
  const canDirectInstallSkill = options.canDirectInstallSkill === true
  const directInstallSkillReasonRaw =
    typeof options.directInstallSkillReason === 'string' ? options.directInstallSkillReason.trim() : ''
  const directInstallSkillReason = canDirectInstallSkill
    ? 'ok'
    : directInstallSkillReasonRaw === 'no-plugin-manager' || directInstallSkillReasonRaw === 'no-install-method'
      ? directInstallSkillReasonRaw
      : 'no-install-method'
  const selfInstalledVersion = selfInstalledVersionOf(entries)
  const selfState = computeSelfUpdate({
    releaseCache,
    runtimeVersion: runtimeVersionValue,
    profileName,
    canDirectUpgrade,
    installedVersion: selfInstalledVersion,
    ...(Object.hasOwn(options, 'selfLatestVersion') ? { selfLatestVersion: options.selfLatestVersion } : {}),
  })
  const { selfVersion, selfLatestVersion, selfUpdateAvailable, selfUpdate } = selfState
  const inputWarnings = Array.isArray(options.warnings) ? options.warnings : []
  let overlapFailureWarning = null
  const configuredDisabledMap = normalizeConfiguredDisabled(options.configuredDisabled)
  const lastKnownMap = normalizeFootprintsMap(options.lastKnownFootprints)
  const diagnostics = normalizeDiagnostics(options.diagnostics)
  // User-protected rows are long-lived user intent: never scan their source and
  // never let them contribute compatibility or idle-burden noise.
  const userProtectedSet = new Set(normalizeUserProtectedIds(options.userProtectedIds))
  // Only enabled, non-user-protected, non-self plugins are source-scanned:
  // sleeping/unloaded rows cannot have live tools, and 轻装 never audits itself.
  const scanEntries = entries.filter(
    (entry) =>
      !userProtectedSet.has(entry.entryId) &&
      entry.enabled === true &&
      entry.name !== 'dsh-plugin-slim' &&
      entry.entryId !== 'dsh-plugin-slim' &&
      entry.entryId !== 'plugin-slim',
  )

  // Task 20 A1 dual insurance: the runtime tools read is always authoritative.
  // Only when it is degraded AND returned zero tools do we read a static source
  // estimate; anything else keeps toolsSource 'runtime'.
  let tools = normalizeTools(options.tools)
  let toolsSource = 'runtime'
  let rawStaticTools = []
  if (diagnostics.toolsDegraded === true && tools.length === 0) {
    const profilePathValue = typeof options.profilePath === 'string' ? options.profilePath.trim() : ''
    let staticTools = []
    if (profilePathValue !== '') {
      try {
        staticTools = await extractStaticToolsForPlugins({
          plugins: scanEntries.map((entry) => ({
            ...entry,
            protected: entry.declaredProtected === true || protectReasonFor(entry) !== null,
            userProtected: userProtectedSet.has(entry.entryId),
          })),
          profilePath: profilePathValue,
          scanIntensity,
          ...(isRecord(options.io) ? { io: options.io } : {}),
        })
      } catch {
        staticTools = []
      }
    }
    if (Array.isArray(staticTools) && staticTools.length > 0) {
      toolsSource = 'static-fallback'
      rawStaticTools = staticTools
      tools = normalizeTools(staticTools)
    } else {
      toolsSource = 'unavailable'
    }
  }

  let attribution
  if (toolsSource === 'static-fallback') {
    // Build per-plugin static attribution BEFORE global name deduplication so
    // two plugins declaring the same tool name both keep their tool row (and
    // tool-conflict overlap detection still sees the collision).
    const staticByPlugin = new Map()
    const staticByTool = new Map()
    for (const entry of scanEntries) staticByPlugin.set(entry.entryId, [])
    for (const rawTool of rawStaticTools) {
      if (!isRecord(rawTool)) continue
      const normalizedRows = normalizeTools([rawTool])
      const tool = normalizedRows[0]
      if (tool === undefined) continue
      const owner = typeof tool.owner === 'string' ? tool.owner : ''
      if (owner === '') continue
      const bucket = staticByPlugin.get(owner)
      if (bucket === undefined) continue
      if (bucket.some((row) => row.name === tool.name)) continue
      bucket.push({ ...tool, attributionConfidence: 'exact' })
      const owners = staticByTool.get(tool.name)
      if (owners === undefined) staticByTool.set(tool.name, [owner])
      else if (!owners.includes(owner)) owners.push(owner)
    }
    attribution = {
      byPlugin: staticByPlugin,
      byTool: staticByTool,
      byPluginMeta: new Map(),
      warnings: [],
      stats: { pluginsScanned: 0, filesRead: 0, bytesRead: 0, truncatedPlugins: 0, incompletePlugins: 0 },
    }
  } else if (isRecord(options.attribution) && options.attribution.byPlugin instanceof Map) {
    attribution = options.attribution
  } else {
    try {
      attribution = await attributeTools({
        tools,
        plugins: scanEntries,
        profilePath: options.profilePath,
        deepScanEntryIds: options.deepScanEntryIds,
        deepScanIntensity: options.deepScanIntensity,
        scanIntensity,
      })
    } catch (error) {
      attribution = {
        byPlugin: new Map(),
        byTool: new Map(),
        byPluginMeta: new Map(),
        warnings: ['工具归因失败，已跳过源码扫描：' + describeError(error)],
        stats: { pluginsScanned: 0, filesRead: 0, bytesRead: 0, truncatedPlugins: 0, incompletePlugins: 0 },
      }
    }
  }
  const byPlugin = attribution.byPlugin instanceof Map ? attribution.byPlugin : new Map()
  const byTool = attribution.byTool instanceof Map ? attribution.byTool : new Map()
  const attributionTruncatedPlugins = truncatedPluginCount(attribution)
  const attributionIncompletePlugins = incompletePluginCount(attribution)

  // Global unique tool table: the honest denominator of the total account.
  const globalTools = []
  const globalSeen = new Set()
  for (const tool of tools) {
    if (globalSeen.has(tool.name)) continue
    globalSeen.add(tool.name)
    globalTools.push(buildToolRow(tool, usage))
  }
  const totals = sumFootprints(globalTools)

  // Computed before classification: the M2 guard needs to know whether any tool
  // in the system stayed unattributed (real hosts do have built-in tools).
  const unattributedTools = globalTools.filter((tool) => !byTool.has(tool.name))
  const hasUnattributedTools = unattributedTools.length > 0

  /** Raw attributed tool rows (with parameters) kept only for overlap analysis. */
  const rawToolsByEntry = new Map()
  const entryByEntryId = new Map(entries.map((entry) => [entry.entryId, entry]))
  const plugins = entries.map((entry) => {
    const isUserProtected = userProtectedSet.has(entry.entryId)
    // A user-protected plugin is never scanned, so even a caller-provided
    // attribution snapshot must not attach tools to it.
    const attributed = isUserProtected ? [] : byPlugin.get(entry.entryId) ?? []
    const rows = []
    const rawRows = []
    const seenTools = new Set()
    for (const row of Array.isArray(attributed) ? attributed : []) {
      if (!isRecord(row) || typeof row.name !== 'string' || row.name === '') continue
      if (seenTools.has(row.name)) continue
      seenTools.add(row.name)
      rawRows.push({
        ...row,
        attributionConfidence:
          row.attributionConfidence === 'heuristic'
            ? 'heuristic'
            : row.attributionConfidence === 'exact'
              ? 'exact'
              : 'exact',
        deferred: row.deferLoading === true,
      })
      rows.push(buildToolRow(row, usage))
    }
    rawToolsByEntry.set(entry.entryId, rawRows)
    const alwaysLoaded = rows.filter((row) => row.deferred !== true)
    // Always-loaded rows decide when present; defer-only plugins fall back to rows.
    const attributionConfidence = aggregateAttributionConfidence(alwaysLoaded.length > 0 ? alwaysLoaded : rows)
    let used30d = null
    let lastUsedAt = null
    if (rows.length > 0 && usage.unknown !== true) {
      used30d = 0
      for (const row of rows) {
        if (typeof row.used30d === 'number') used30d += row.used30d
        lastUsedAt = latestTimestamp(lastUsedAt, row.lastUsedAt)
      }
    }
    let toolErrorCount = null
    if (usage.unknown !== true) {
      toolErrorCount = rows.reduce(
        (sum, row) => sum + (typeof row.errorCount === 'number' && row.errorCount > 0 ? row.errorCount : 0),
        0,
      )
    }
    let toolErrorRate = null
    if (typeof used30d === 'number' && used30d > 0 && typeof toolErrorCount === 'number') {
      toolErrorRate = Math.round(Math.min(1, toolErrorCount / used30d) * 100) / 100
    }
    // Config state vs runtime state: the patch row is what a restart will apply,
    // the host row is what this DSH session currently runs. They disagree exactly
    // while the file has been written but no reload happened yet. The configured
    // state is resolved before compatibility/highFriction so a truly sleeping
    // row (including a just-slept pending restart) is never warned about.
    const configuredDisabled = configuredDisabledMap.has(entry.entryId) ? configuredDisabledMap.get(entry.entryId) : null
    const configuredEnabled =
      configuredDisabled === null
        ? typeof entry.configuredEnabled === 'boolean'
          ? entry.configuredEnabled
          : entry.fromProfileDepsOnly === true
            ? true
            : entry.enabled
        : configuredDisabled !== true
    const isSleepingConfig = configuredEnabled === false || (entry.enabled !== true && entry.fromProfileDepsOnly !== true)
    const highFriction =
      isSleepingConfig === true
        ? false
        : typeof used30d === 'number' && used30d >= 3 && toolErrorRate !== null && toolErrorRate >= 0.35
    const cacheKey = entry.name + '@' + (entry.version ?? '')
    const cachedRelease = releaseCache.get(cacheKey)
    const publishedAt = cachedRelease?.publishedAt ?? entry.publishedAt
    const releaseDateSource = publishedAt !== null ? 'npm' : entry.installedAt !== null ? 'installed' : null
    const compat = evaluatePluginCompatibility(
      { ...entry, profileName, configuredEnabled },
      runtimeVersionValue,
      exemptions,
    )
    const eraTags = buildEraTags({ compat, publishedAt, runtimeVersion: runtimeVersionValue })
    const ownReason = protectReasonFor(entry)
    const protectedRow = entry.declaredProtected === true || ownReason !== null
    // A release-cache compatibility result is only trusted when it was checked
    // against the live runtime, for a row that actually participates in npm
    // checks. Local packages, protected rows and user-protected rows stay
    // 'unchecked' instead of surfacing a stale or meaningless update target.
    const isLocalRelease =
      entry.pluginOrigin === 'local' ||
      (typeof entry.version === 'string' && /^(?:file|link):/i.test(entry.version.trim())) ||
      (typeof entry.name === 'string' && /^(?:file|link):/i.test(entry.name.trim())) ||
      entry.source === 'local'
    const compatCheckSkipped = isUserProtected || protectedRow || isLocalRelease || compat.installationBundle === true
    const cachedCompatibleVersion = cachedRelease?.compatibleLatestVersion
    let compatibleUpdateStatus = 'unchecked'
    let compatibleUpdateVersion = null
    if (
      compatCheckSkipped !== true &&
      concreteVersionOf(entry.version) !== null &&
      runtimeVersionValue !== null &&
      compareSemver(runtimeVersionValue, runtimeVersionValue) !== null &&
      cachedRelease?.compatibleCheckedRuntime === runtimeVersionValue
    ) {
      if (cachedCompatibleVersion === null) {
        compatibleUpdateStatus = 'none'
      } else if (typeof cachedCompatibleVersion === 'string') {
        const compared = compareSemver(cachedCompatibleVersion, entry.version)
        if (compared !== null && compared > 0) {
          compatibleUpdateStatus = 'available'
          compatibleUpdateVersion = cachedCompatibleVersion
        } else if (compared !== null) {
          compatibleUpdateStatus = 'none'
        }
      }
    }
    const scanFacts = isUserProtected
      ? {
          scanIncomplete: false,
          scanTruncated: false,
          scanReadFailed: false,
          scanMode: 'standard',
          scanReason: null,
          hasDynamicRegistration: false,
        }
      : pluginScanFacts(attribution, entry.entryId, scanIntensity, options.deepScanIntensity ?? null)
    const alwaysLoadedChars = alwaysLoaded.reduce((sum, row) => sum + row.chars, 0)
    const alwaysLoadedTokens = alwaysLoaded.reduce((sum, row) => sum + row.estimatedTokens, 0)
    const staticEstimated = rows.some((row) => row.staticEstimated === true)
    const skills = entry.skills
    const skillTokens = skills.reduce((sum, row) => sum + row.estimatedTokens, 0)
    const plugin = {
      entryId: entry.entryId,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      enabled: entry.enabled,
      configuredEnabled,
      pendingRestart: entry.fromProfileDepsOnly === true ? false : configuredEnabled !== entry.enabled,
      hasClientPanel: entry.hasClientPanel === true,
      protected: protectedRow,
      userProtected: isUserProtected,
      protectReason: ownReason ?? entry.declaredProtectReason,
      canToggle: protectedRow !== true && isUserProtected !== true && entry.expressionManaged !== true,
      expressionManaged: entry.expressionManaged,
      source: entry.source,
      pluginOrigin: entry.pluginOrigin,
      issuesUrl: entry.issuesUrl,
      repoUrl: entry.repoUrl,
      skills,
      skillCount: skills.length,
      skillTokens,
      totalContextTokens: alwaysLoadedTokens + skillTokens,
      fromProfileDepsOnly: entry.fromProfileDepsOnly === true,
      ...(entry.notInBundles === true ? { notInBundles: true } : {}),
      // M2 facts: defaults keep the shape stable for custom attribution mocks;
      // the card explains why an unconfirmed plugin is not suggested for sleep.
      scanIncomplete: scanFacts.scanIncomplete,
      scanTruncated: scanFacts.scanTruncated,
      scanReadFailed: scanFacts.scanReadFailed,
      scanMode: scanFacts.scanMode,
      scanReason: scanFacts.scanReason,
      hasDynamicRegistration: scanFacts.hasDynamicRegistration,
      dependents: buildDependents(entries, entry),
      status: 'protected',
      attributionConfidence,
      staticEstimated,
      alwaysLoadedTools: alwaysLoaded.length,
      deferredTools: rows.length - alwaysLoaded.length,
      alwaysLoadedChars,
      alwaysLoadedTokens,
      used30d,
      lastUsedAt,
      toolErrorCount,
      toolErrorRate,
      highFriction,
      compat,
      installedAt: entry.installedAt,
      publishedAt,
      releaseDateSource,
      eraTags,
      latestVersion: cachedRelease?.latestVersion ?? null,
      compatibleUpdateStatus,
      compatibleUpdateVersion,
      // Filled below only for a sleeping plugin with no live tools: the size it
      // had right before sleeping. Never part of the live totals above.
      lastKnownFootprint: null,
      tools: rows,
    }
    plugin.status = classifyStatus(
      toolsSource === 'static-fallback' ? { ...plugin, toolsFallbackOnly: true } : plugin,
      hasUnattributedTools,
      diagnostics.usageTruncated === true,
    )
    plugin.lastKnownFootprint = plugin.status === 'sleeping' && rows.length === 0 ? normalizeFootprint(lastKnownMap.get(entry.entryId)) : null
    return plugin
  })
  // Bundle identity is a presentation aid only: sleep/toggle still targets one
  // loader entry. Keep the facts that let the UI explain when siblings of the
  // same bundle remain active after a row-level sleep.
  const bundleMembership = normalizeBundleMembership(options.bundles)
  if (bundleMembership.length > 0) {
    const pluginByEntryId = new Map(plugins.map((plugin) => [plugin.entryId, plugin]))
    for (const bundle of bundleMembership) {
      const memberIds = bundle.entryIds.filter((entryId) => pluginByEntryId.has(entryId))
      if (memberIds.length === 0) continue
      for (const entryId of memberIds) {
        const plugin = pluginByEntryId.get(entryId)
        plugin.bundleName = bundle.name
        plugin.bundleEnabled = bundle.enabled
        plugin.bundleRowCount = bundle.entryIds.length
        plugin.bundleActiveSiblingCount = memberIds.reduce((count, otherId) => {
          if (otherId === entryId) return count
          const other = pluginByEntryId.get(otherId)
          return count + (other && other.enabled === true ? 1 : 0)
        }, 0)
      }
    }
  }
  sortPlugins(plugins)

  const overlapEntries = plugins.map((plugin) => {
    const sourceEntry = entryByEntryId.get(plugin.entryId)
    return {
      ...plugin,
      rawDescription: sourceEntry?.rawDescription ?? '',
      keywords: sourceEntry?.keywords ?? [],
      installationBundle: sourceEntry?.installationBundle === true,
      builtin: sourceEntry?.builtin === true,
      tools: rawToolsByEntry.get(plugin.entryId) ?? [],
    }
  })
  const rawToolByName = new Map()
  for (const tool of tools) {
    if (!rawToolByName.has(tool.name)) rawToolByName.set(tool.name, tool)
  }
  const overlapUnattributed = unattributedTools.map((row) => {
    const rawTool = rawToolByName.get(row.name)
    if (rawTool === undefined) return { ...row }
    return {
      ...row,
      description: typeof rawTool.description === 'string' ? rawTool.description : row.description,
      ...(rawTool.parameters === undefined ? {} : { parameters: rawTool.parameters }),
    }
  })
  let overlapResult
  try {
    overlapResult = analyzeOverlaps({
      plugins: overlapEntries,
      globalTools,
      unattributedTools: overlapUnattributed,
      runtimeVersion: runtimeVersionValue,
      cuaEnabled: diagnostics.cuaEnabled,
    })
  } catch (error) {
    overlapFailureWarning = '功能重合分析降级：' + describeError(error)
    overlapResult = {
      groups: [],
      overlapsByEntryId: new Map(),
      summary: {
        overlapPluginCount: 0,
        overlapGroupCount: 0,
        toolConflictCount: 0,
        nativeOverlapCount: 0,
        peerOverlapCount: 0,
        overlapReducibleTokens: 0,
        overlapReducibleSkillTokens: 0,
      },
    }
  }
  for (const plugin of plugins) {
    const list = overlapResult.overlapsByEntryId.get(plugin.entryId)
    plugin.overlaps = Array.isArray(list) ? list : []
  }

  const compatCounts = {
    bundleSkipped: 0,
    rowDenied: 0,
    loadFailed: 0,
    rcRisk: 0,
    exempted: 0,
    highFriction: 0,
  }
  for (const plugin of plugins) {
    // Protected / user-protected rows and truly sleeping rows never contribute
    // compatibility noise or high-friction counts.
    if (plugin.protected === true || plugin.userProtected === true) continue
    if (plugin.compat.status === 'sleeping') continue
    switch (plugin.compat.status) {
      case 'bundle-skipped':
        compatCounts.bundleSkipped += 1
        break
      case 'row-denied':
        compatCounts.rowDenied += 1
        break
      case 'load-failed':
        compatCounts.loadFailed += 1
        break
      case 'rc-risk':
        compatCounts.rcRisk += 1
        break
      case 'exempted':
        compatCounts.exempted += 1
        break
      default:
        break
    }
    if (plugin.highFriction === true) compatCounts.highFriction += 1
  }
  const compatIssueCount =
    compatCounts.bundleSkipped + compatCounts.rowDenied + compatCounts.loadFailed + compatCounts.rcRisk

  const idleHeavy = plugins.filter((plugin) => plugin.status === 'idle-heavy')
  const idleHeavySet = new Set(idleHeavy)
  // Deduplicate by tool name: one tool attributed to two idle-heavy plugins must
  // not be counted twice, otherwise reduciblePercent could exceed 100% while the
  // always-loaded denominator is already globally deduplicated.
  const idleToolNames = new Set()
  for (const plugin of idleHeavy) {
    for (const tool of plugin.tools) {
      if (tool.deferred !== true) idleToolNames.add(tool.name)
    }
  }
  // P0-2: a shared tool still provided by any other enabled plugin cannot be
  // saved by sleeping the idle-heavy set, so drop those names before counting.
  for (const name of toolNamesProvidedOutside(plugins, idleHeavySet)) idleToolNames.delete(name)
  const idleHeavyRows = globalTools.filter((tool) => tool.deferred !== true && idleToolNames.has(tool.name))
  const idleHeavyTools = idleHeavyRows.length
  const idleHeavyChars = idleHeavyRows.reduce((sum, tool) => sum + tool.chars, 0)
  const idleHeavyTokens = idleHeavyRows.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  // P1-2: idle-heavy plugins that are already written to sleep but still run
  // (configuredEnabled === false while enabled === true) are a group the user
  // must otherwise discover plugin by plugin. Same global-table dedupe as
  // idleHeavy*: a tool shared by two pending-sleep plugins counts once.
  const pendingSleepIdle = idleHeavy.filter(
    (plugin) => plugin.pendingRestart === true && plugin.configuredEnabled === false,
  )
  const pendingSleepIdleSet = new Set(pendingSleepIdle)
  const pendingSleepIdleToolNames = new Set()
  for (const plugin of pendingSleepIdle) {
    for (const tool of plugin.tools) {
      if (tool.deferred !== true) pendingSleepIdleToolNames.add(tool.name)
    }
  }
  // P0-2: pending sleep only frees a tool once no other running plugin keeps it.
  for (const name of toolNamesProvidedOutside(plugins, pendingSleepIdleSet)) {
    pendingSleepIdleToolNames.delete(name)
  }
  const pendingSleepIdleRows = globalTools.filter(
    (tool) => tool.deferred !== true && pendingSleepIdleToolNames.has(tool.name),
  )
  const pendingSleepIdleTokens = pendingSleepIdleRows.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  const reduciblePercent = totals.alwaysLoadedChars > 0 ? Math.round((idleHeavyChars / totals.alwaysLoadedChars) * 100) : 0

  unattributedTools.sort((left, right) => {
    if (left.chars !== right.chars) return right.chars - left.chars
    if (left.name < right.name) return -1
    if (left.name > right.name) return 1
    return 0
  })

  // 总账口径（handoff spec §2.3）：summary.alwaysLoadedTools 是全局唯一工具表
  // （按 name 去重）的常驻工具数；下面的 protected* / unattributed* 分项各自按
  // name 去重后求和。插件行不按 name 去重（同一工具被两个插件注册会各算一次），
  // 因此「可管理插件逐行求和 + protected + unattributed」只在没有共享工具时严格
  // 等于全局总账；存在共享工具时它会大于全局口径，这是有意的诚实口径，而不是
  // 统计错误。deferred（延迟加载）工具永远不计入任何常驻分项。
  const protectedPlugins = plugins.filter((plugin) => plugin.protected === true)
  // Aggregate exactly like idleHeavy above: dedupe by tool name and read each
  // row from the global table, so two protected plugins sharing one identical
  // tool count it once instead of twice.
  const protectedToolNames = new Set()
  for (const plugin of protectedPlugins) {
    for (const tool of plugin.tools) {
      if (tool.deferred !== true) protectedToolNames.add(tool.name)
    }
  }
  const protectedAlwaysLoadedRows = globalTools.filter((tool) => tool.deferred !== true && protectedToolNames.has(tool.name))
  const protectedAlwaysLoadedTools = protectedAlwaysLoadedRows.length
  const protectedAlwaysLoadedTokens = protectedAlwaysLoadedRows.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  const unattributedAlwaysLoadedRows = unattributedTools.filter((tool) => tool.deferred !== true)
  const unattributedAlwaysLoadedTools = unattributedAlwaysLoadedRows.length
  const unattributedAlwaysLoadedTokens = unattributedAlwaysLoadedRows.reduce((sum, tool) => sum + tool.estimatedTokens, 0)

  // Degradation is announced, never hidden: dataComplete is false whenever a read
  // that feeds the numbers failed. A pure session-count cap is not a read failure,
  // it only changes the honesty label of the usage window.
  const degradedReasons = []
  const degradedGuidance = []
  const addDegraded = (guidance) => {
    degradedReasons.push(guidance.reason)
    degradedGuidance.push(guidance)
  }
  if (diagnostics.entriesDegraded === true) {
    addDegraded({
      code: 'entries-degraded',
      title: '插件清单读取不完整',
      reason: '未能读取完整插件列表，统计结果可能偏低',
      suggestion: '请点击「重新体检」重试；若仍失败，可复制诊断信息并提交兼容性 Issue。',
      canRetry: true,
      canReportIssue: true,
    })
  }
  if (diagnostics.toolsDegraded === true) {
    addDegraded({
      code: 'tools-degraded',
      title: '工具清单读取不完整',
      reason: '未能读取完整工具列表，统计结果可能偏低',
      suggestion: '请点击「重新体检」重试；若仍失败，可展开技术详情并复制诊断信息提交兼容性 Issue。',
      canRetry: true,
      canReportIssue: true,
    })
  }
  if (toolsSource === 'static-fallback') {
    addDegraded({
      code: 'tools-static-fallback',
      title: '工具清单来自插件源码静态估算',
      reason: '运行时工具服务未读到，已启用插件源码静态估算（动态/MCP 工具未计入）',
      suggestion: '请点击「重新体检」重试；若仍失败，可展开技术详情并复制诊断信息提交兼容性 Issue。静态估算的插件不会进入休眠建议。',
      canRetry: true,
      canReportIssue: true,
    })
  }
  if (usage.unknown === true) {
    addDegraded({
      code: 'usage-unknown',
      title: '历史调用记录不可用',
      reason: '未能读取历史会话调用记录，用量按未知处理',
      suggestion: '请确认宿主会话服务可用后点击「重新体检」；当前不会把任何插件误判为吃灰。',
      canRetry: true,
      canReportIssue: true,
    })
  }
  if (attributionTruncatedPlugins > 0) {
    // 受保护组件（如被 !!js 表达式锁定的 dsh-better-sidebar）不在「插件清单」里；
    // 文案必须指向真正可达的入口（全部插件搜索 → 受保护组件匹配 → 详情），否则用户会搜不到。
    const truncatedProtectedCount = plugins.filter((plugin) => plugin.scanTruncated === true && plugin.protected === true).length
    const truncatedManageableCount = plugins.filter((plugin) => plugin.scanTruncated === true && plugin.protected !== true).length
    const currentTierRank = scanIntensityRank(scanIntensity)
    const higherTierLabels = SCAN_INTENSITY_ORDER.filter((id) => scanIntensityRank(id) > currentTierRank).map(
      (id) => '「' + SCAN_INTENSITY_TIERS[id].label + '」',
    )
    const higherTierHint =
      higherTierLabels.length > 0
        ? '也可把体检强度调到' + higherTierLabels.join('或') + '后重新体检。'
        : '当前已是最高档位，可稍后重试或按现有结果手动核对。'
    let truncatedSuggestion
    if (currentTierRank >= scanIntensityRank('deep')) {
      if (truncatedProtectedCount > 0) {
        truncatedSuggestion =
          '当前已使用' + scanTier.label + '档扫描，源码扫描仍触及上限。受影响的受保护组件不在「插件清单」里：在「全部插件」搜索插件名，下方「宿主核心与受保护组件」会自动展开匹配项，可打开详情核对归因' +
          (truncatedManageableCount > 0 ? '；另外 ' + truncatedManageableCount + ' 个可管理插件可在「全部插件」详情里手动核对归因' : '') +
          '；' + higherTierHint
      } else {
        truncatedSuggestion = '当前已使用' + scanTier.label + '档扫描，源码扫描仍触及上限；可在「全部插件」打开对应插件详情手动核对归因，或稍后重试。'
      }
    } else if (truncatedProtectedCount > 0) {
      truncatedSuggestion =
        '受影响的受保护组件不在「插件清单」里：在「全部插件」搜索插件名，下方「宿主核心与受保护组件」会自动展开匹配项，可打开详情核对归因；受保护组件不能单独深度扫描，可把体检强度调到「深度」或更高后重新体检。' +
        (truncatedManageableCount > 0 ? '另有 ' + truncatedManageableCount + ' 个可管理插件可在「全部插件」详情里点击「深度扫描」。' : '')
    } else {
      truncatedSuggestion = '可在「全部插件」打开对应插件详情并点击「深度扫描」扩大扫描范围，确认工具归因。'
    }
    addDegraded({
      code: 'attribution-truncated',
      title: '部分插件源码扫描触及上限',
      reason:
        '有 ' +
        attributionTruncatedPlugins +
        ' 个插件的源码扫描触发上限已截断，工具归因与统计可能偏低',
      suggestion: truncatedSuggestion,
      canRetry: true,
      canReportIssue: false,
    })
  }
  if (attributionIncompletePlugins > 0) {
    addDegraded({
      code: 'attribution-incomplete',
      title: '部分插件源码读取失败',
      reason:
        '有 ' +
        attributionIncompletePlugins +
        ' 个插件的部分源码目录或文件读取失败，工具归因与统计可能偏低',
      suggestion: '请检查插件目录权限或文件占用后点击「重新体检」；若仍失败可提交兼容性 Issue。',
      canRetry: true,
      canReportIssue: true,
    })
  }
  const dataComplete = degradedGuidance.length === 0
  const nonSleepingPlugins = plugins.filter((plugin) => plugin.enabled === true)
  const totalSkills = nonSleepingPlugins.reduce((sum, plugin) => sum + plugin.skillCount, 0)
  const totalSkillTokens = nonSleepingPlugins.reduce((sum, plugin) => sum + plugin.skillTokens, 0)
  const usageTruncated = diagnostics.usageTruncated === true
  const sessionLimit = scanTier.maxSessions
  const scanBudgets = {
    maxSessions: scanTier.maxSessions,
    maxFiles: scanTier.maxFiles,
    maxBytes: scanTier.maxBytes,
    maxSingleFileBytes: scanTier.maxSingleFileBytes,
  }
  const snapshotsDir = typeof options.snapshotsDir === 'string' && options.snapshotsDir !== '' ? options.snapshotsDir : null
  const maxSnapshots =
    typeof options.maxSnapshots === 'number' && Number.isFinite(options.maxSnapshots) && options.maxSnapshots > 0
      ? Math.round(options.maxSnapshots)
      : MAX_SNAPSHOTS

  const reportWarnings = [...inputWarnings]
  if (Array.isArray(attribution.warnings)) reportWarnings.push(...attribution.warnings)
  if (overlapFailureWarning !== null) reportWarnings.push(overlapFailureWarning)
  if (usage.unknown === true) {
    reportWarnings.push('无法读取历史会话调用记录：用量按未知处理，不会把插件误判为吃灰')
  }

  return {
    generatedAt: nowDate.toISOString(),
    summary: {
      totalPlugins: plugins.length,
      manageablePlugins: plugins.filter((plugin) => plugin.protected !== true).length,
      sleepingPlugins: plugins.filter((plugin) => plugin.status === 'sleeping').length,
      protectedPlugins: plugins.filter((plugin) => plugin.protected === true).length,
      userProtectedPlugins: plugins.filter((plugin) => plugin.protected !== true && plugin.userProtected === true).length,
      alwaysLoadedTools: totals.alwaysLoadedTools,
      deferredTools: totals.deferredTools,
      alwaysLoadedChars: totals.alwaysLoadedChars,
      alwaysLoadedTokens: totals.alwaysLoadedTokens,
      totalSkills,
      totalSkillTokens,
      idleHeavyPlugins: idleHeavy.length,
      idleHeavyTools,
      idleHeavyChars,
      idleHeavyTokens,
      overlapPluginCount: overlapResult.summary.overlapPluginCount,
      overlapGroupCount: overlapResult.summary.overlapGroupCount,
      toolConflictCount: overlapResult.summary.toolConflictCount,
      nativeOverlapCount: overlapResult.summary.nativeOverlapCount,
      peerOverlapCount: overlapResult.summary.peerOverlapCount,
      overlapReducibleTokens: overlapResult.summary.overlapReducibleTokens,
      overlapReducibleSkillTokens: overlapResult.summary.overlapReducibleSkillTokens ?? 0,
      pendingSleepIdlePlugins: pendingSleepIdle.length,
      pendingSleepIdleTokens,
      reduciblePercent,
      usageKnown: usage.unknown !== true,
      usageTruncated,
      usageWindowLabel: usageTruncated ? '最近 ' + sessionLimit + ' 次会话' : '近 30 天',
      scanIntensity,
      sessionLimit,
      scanBudgets,
      runtimeVersion: runtimeVersionValue,
      selfVersion,
      selfLatestVersion,
      selfUpdateAvailable,
      selfUpdate,
      compatIssueCount,
      compatCounts,
      releaseCacheCheckedAt,
      milestones: MILESTONES,
      dataComplete,
      degradedReasons,
      degradedGuidance,
      toolsProbeDetail: diagnostics.toolsProbeDetail,
      toolsSource,
      pendingRestartPlugins: plugins.filter((plugin) => plugin.protected !== true && plugin.pendingRestart === true).length,
      protectedAlwaysLoadedTools,
      protectedAlwaysLoadedTokens,
      unattributedAlwaysLoadedTools,
      unattributedAlwaysLoadedTokens,
      snapshotsDir,
      maxSnapshots,
      patchPath: typeof options.patchPath === 'string' && options.patchPath !== '' ? options.patchPath : null,
      patchWritable: options.patchWritable === true,
      canDirectUpgrade,
      canDirectInstallSkill,
      directInstallSkillReason,
    },
    plugins,
    overlapGroups: overlapResult.groups,
    unattributedTools,
    latestSnapshot: normalizeLatestSnapshot(options.latestSnapshot, options.latestSnapshotExternalModified),
    warnings: finalizeWarnings(reportWarnings.map((message) => sanitizeDiagnosticText(message))),
  }
}
