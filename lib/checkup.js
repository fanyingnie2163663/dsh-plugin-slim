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
 * - the seven plugin statuses and their sort order are exactly the contract:
 *   idle-heavy -> heavy-unknown -> active-heavy -> sleeping -> zero-burden ->
 *   user-protected -> protected (three first groups by alwaysLoadedChars desc,
 *   then name asc);
 * - configured state and runtime state are two separate facts: a written
 *   `disabled` row that the running host has not applied yet is
 *   `pendingRestart`, never silently reported as already in effect;
 * - a degraded read is announced (`dataComplete` / `degradedReasons`), and the
 *   usage window label switches to '最近 100 次会话' when the corpus was capped.
 *
 * @module dsh-plugin-slim/checkup
 */
import { readFileSync } from 'node:fs'
import { attributeTools } from './attribution.js'
import {
  MILESTONES,
  buildEraTags,
  buildRepairGuidance,
  compareSemver,
  evaluatePluginCompatibility,
  normalizeUserProtectedIds,
} from './compat.js'
import { estimateToolFootprint, sumFootprints } from './footprint.js'
import { protectReasonFor, sanitizeHttpsUrl } from './host.js'
import { MAX_SNAPSHOTS } from './patch.js'

/** Contract order for the seven plugin statuses. */
const STATUS_ORDER = Object.freeze([
  'idle-heavy',
  'heavy-unknown',
  'active-heavy',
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
  return text !== '' && CONCRETE_VERSION.test(text) ? text : null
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
      enabled: row.enabled !== false && row.disabled !== true,
      expressionManaged: row.expressionManaged === true,
      builtin: row.builtin === true,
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
  const entry = usage.byTool instanceof Map ? usage.byTool.get(name) : isRecord(usage.byTool) ? usage.byTool[name] : undefined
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
  if (!isRecord(value)) return { entriesDegraded: false, toolsDegraded: false, usageTruncated: false }
  return {
    entriesDegraded: value.entriesDegraded === true,
    toolsDegraded: value.toolsDegraded === true,
    usageTruncated: value.usageTruncated === true,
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
 * latestVersion? }`). The optional `latestVersion` powers the self-update hint
 * and survives only when it is a concrete version.
 * @param {unknown} value
 * @returns {Map<string, { publishedAt: string, checkedAt: string, latestVersion?: string }>}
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

/**
 * Generate the user-facing scan reason from the scan facts. Only an incomplete
 * scan carries a reason; the wording is the shared A/B contract (task 9 §1.3)
 * so the panel can display it verbatim. The scan mode only changes the
 * truncated wording (a deep scan that still hits a cap versus a regular scan
 * that can be retried deeper).
 * @param {boolean} scanTruncated @param {boolean} scanReadFailed @param {'standard' | 'deep'} scanMode
 * @returns {string | null}
 */
function scanReasonFor(scanTruncated, scanReadFailed, scanMode) {
  if (scanReadFailed === true && scanTruncated !== true) return '有目录或文件读取失败（权限或占用），可点击「重试扫描」'
  if (scanReadFailed === true && scanTruncated === true) return '扫描触发上限且部分目录或文件读取失败，可重试扫描'
  if (scanTruncated === true && scanMode !== 'deep') return '常规扫描触及上限（最多 200 文件 / 1 MB），可点击「深度扫描」仅对该插件扩大范围'
  if (scanTruncated === true) return '已扩大至深度扫描上限（最多 2000 文件 / 16 MB 或 3 秒），仍含超大构建产物，请按需手动决定是否休眠'
  return null
}

/**
 * Read one plugin's scan facts published by attributeTools.byPluginMeta. A
 * custom attribution mock without the map (or without the incremental fields)
 * keeps the backwards-compatible defaults false / false / 'standard' / null, so
 * clean plugins are never downgraded by a missing field.
 * @param {unknown} attribution @param {string} entryId
 * @returns {{
 *   scanIncomplete: boolean,
 *   scanTruncated: boolean,
 *   scanReadFailed: boolean,
 *   scanMode: 'standard' | 'deep',
 *   scanReason: string | null,
 *   hasDynamicRegistration: boolean,
 * }}
 */
function pluginScanFacts(attribution, entryId) {
  const metaMap = isRecord(attribution) ? attribution.byPluginMeta : undefined
  let meta
  if (metaMap instanceof Map) meta = metaMap.get(entryId)
  else if (isRecord(metaMap)) meta = metaMap[entryId]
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
    scanReason: scanIncomplete ? scanReasonFor(scanTruncated, scanReadFailed, scanMode) : null,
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
 * Classify one plugin into the contract's seven statuses.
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
 * @param {any} plugin @param {boolean} hasUnattributedTools
 */
function classifyStatus(plugin, hasUnattributedTools) {
  if (plugin.protected === true) return 'protected'
  if (plugin.userProtected === true) return 'user-protected'
  if (plugin.enabled !== true) return 'sleeping'
  if (plugin.alwaysLoadedTools === 0) {
    if (plugin.scanIncomplete === true) return 'heavy-unknown'
    if (plugin.hasDynamicRegistration === true && hasUnattributedTools === true) return 'heavy-unknown'
    return 'zero-burden'
  }
  if (plugin.used30d === null) return 'heavy-unknown'
  if (plugin.used30d === 0) {
    if (plugin.scanIncomplete === true) return 'heavy-unknown'
    if (plugin.hasDynamicRegistration === true && hasUnattributedTools === true) return 'heavy-unknown'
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
  const footprint = estimateToolFootprint(tool)
  const usageRow = usageFor(usage, tool.name)
  const attributionConfidence =
    tool.attributionConfidence === 'exact' || tool.attributionConfidence === 'heuristic' ? tool.attributionConfidence : 'exact'
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    chars: footprint.chars,
    estimatedTokens: footprint.estimatedTokens,
    deferred: footprint.deferred === true,
    schemaMeasured: footprint.schemaMeasured === true,
    attributionConfidence,
    used30d: usageRow.count,
    errorCount: usageRow.errorCount,
    lastUsedAt: usageRow.lastUsedAt,
  }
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
 *   userProtectedIds?: Iterable<string> | string[],
 *   attribution?: {
 *     byPlugin?: Map<string, object[]>,
 *     byTool?: Map<string, string[]>,
 *     byPluginMeta?: Map<string, { truncated?: boolean, incomplete?: boolean, scanMode?: 'standard' | 'deep', hasDynamicRegistration?: boolean }>,
 *     warnings?: string[],
 *     stats?: { truncatedPlugins?: number, incompletePlugins?: number },
 *   },
 * }} [input]
 * @returns {Promise<object>}
 */
export async function buildCheckupReport(input = {}) {
  const options = isRecord(input) ? input : {}
  const nowDate = resolveNow(options.now)
  const entries = normalizeEntries(options.entries)
  const tools = normalizeTools(options.tools)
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
  // P1: the panel shows 轻装's own version and whether npm has a newer latest.
  // Callers may inject `selfLatestVersion` (tests / future host hints); otherwise
  // it comes from the on-demand release cache, so boot stays fully offline.
  const selfVersion = SELF_VERSION
  const cachedSelfLatestVersion =
    selfVersion === null ? undefined : releaseCache.get(SELF_PACKAGE_NAME + '@' + selfVersion)?.latestVersion
  const selfLatestVersion = concreteVersionOf(
    Object.hasOwn(options, 'selfLatestVersion') ? options.selfLatestVersion : cachedSelfLatestVersion,
  )
  const selfUpdateAvailable =
    selfVersion !== null &&
    selfLatestVersion !== null &&
    (compareSemver(selfLatestVersion, selfVersion) ?? 0) > 0
  const profileName =
    typeof options.profileName === 'string' && options.profileName !== ''
      ? options.profileName
      : profileNameOf(options.profilePath)
  const inputWarnings = Array.isArray(options.warnings) ? options.warnings : []
  const configuredDisabledMap = normalizeConfiguredDisabled(options.configuredDisabled)
  const lastKnownMap = normalizeFootprintsMap(options.lastKnownFootprints)
  const diagnostics = normalizeDiagnostics(options.diagnostics)
  // User-protected rows are long-lived user intent: never scan their source and
  // never let them contribute compatibility or idle-burden noise.
  const userProtectedSet = new Set(normalizeUserProtectedIds(options.userProtectedIds))
  const scanEntries = entries.filter((entry) => !userProtectedSet.has(entry.entryId))

  let attribution
  if (isRecord(options.attribution) && options.attribution.byPlugin instanceof Map) {
    attribution = options.attribution
  } else {
    attribution = await attributeTools({
      tools,
      plugins: scanEntries,
      profilePath: options.profilePath,
      deepScanEntryIds: options.deepScanEntryIds,
    })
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

  const plugins = entries.map((entry) => {
    const isUserProtected = userProtectedSet.has(entry.entryId)
    // A user-protected plugin is never scanned, so even a caller-provided
    // attribution snapshot must not attach tools to it.
    const attributed = isUserProtected ? [] : byPlugin.get(entry.entryId) ?? []
    const rows = []
    const seenTools = new Set()
    for (const row of Array.isArray(attributed) ? attributed : []) {
      if (!isRecord(row) || typeof row.name !== 'string' || row.name === '') continue
      if (seenTools.has(row.name)) continue
      seenTools.add(row.name)
      rows.push(buildToolRow(row, usage))
    }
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
    const highFriction = typeof used30d === 'number' && used30d >= 3 && toolErrorRate !== null && toolErrorRate >= 0.35
    const cacheKey = entry.name + '@' + (entry.version ?? '')
    const cachedRelease = releaseCache.get(cacheKey)
    const publishedAt = cachedRelease?.publishedAt ?? entry.publishedAt
    const releaseDateSource = publishedAt !== null ? 'npm' : entry.installedAt !== null ? 'installed' : null
    const compat = evaluatePluginCompatibility(
      { ...entry, profileName },
      runtimeVersionValue,
      exemptions,
    )
    const guidance = buildRepairGuidance({ entry, compat, profileName })
    compat.repairHint = guidance.repairHint
    compat.upgradeCommand = guidance.upgradeCommand
    compat.exemptCommand = guidance.exemptCommand
    const eraTags = buildEraTags({ compat, publishedAt, runtimeVersion: runtimeVersionValue })
    const ownReason = protectReasonFor(entry)
    const protectedRow = entry.declaredProtected === true || ownReason !== null
    // Config state vs runtime state: the patch row is what a restart will apply,
    // the host row is what this DSH session currently runs. They disagree exactly
    // while the file has been written but no reload happened yet.
    const configuredDisabled = configuredDisabledMap.has(entry.entryId) ? configuredDisabledMap.get(entry.entryId) : null
    const configuredEnabled = configuredDisabled === null ? entry.enabled : configuredDisabled !== true
    const scanFacts = isUserProtected
      ? {
          scanIncomplete: false,
          scanTruncated: false,
          scanReadFailed: false,
          scanMode: 'standard',
          scanReason: null,
          hasDynamicRegistration: false,
        }
      : pluginScanFacts(attribution, entry.entryId)
    const plugin = {
      entryId: entry.entryId,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      enabled: entry.enabled,
      configuredEnabled,
      pendingRestart: configuredEnabled !== entry.enabled,
      hasClientPanel: entry.hasClientPanel === true,
      protected: protectedRow,
      userProtected: isUserProtected,
      protectReason: ownReason ?? entry.declaredProtectReason,
      canToggle: protectedRow !== true && isUserProtected !== true && entry.expressionManaged !== true,
      expressionManaged: entry.expressionManaged,
      source: entry.source,
      issuesUrl: entry.issuesUrl,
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
      alwaysLoadedTools: alwaysLoaded.length,
      deferredTools: rows.length - alwaysLoaded.length,
      alwaysLoadedChars: alwaysLoaded.reduce((sum, row) => sum + row.chars, 0),
      alwaysLoadedTokens: alwaysLoaded.reduce((sum, row) => sum + row.estimatedTokens, 0),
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
      // Filled below only for a sleeping plugin with no live tools: the size it
      // had right before sleeping. Never part of the live totals above.
      lastKnownFootprint: null,
      tools: rows,
    }
    plugin.status = classifyStatus(plugin, hasUnattributedTools)
    plugin.lastKnownFootprint = plugin.status === 'sleeping' && rows.length === 0 ? normalizeFootprint(lastKnownMap.get(entry.entryId)) : null
    return plugin
  })
  sortPlugins(plugins)

  const compatCounts = {
    bundleSkipped: 0,
    rowDenied: 0,
    loadFailed: 0,
    rcRisk: 0,
    exempted: 0,
    highFriction: 0,
  }
  for (const plugin of plugins) {
    // User-protected rows are intentionally exempt from compatibility noise.
    if (plugin.userProtected === true && plugin.protected !== true) continue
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
  // Deduplicate by tool name: one tool attributed to two idle-heavy plugins must
  // not be counted twice, otherwise reduciblePercent could exceed 100% while the
  // always-loaded denominator is already globally deduplicated.
  const idleToolNames = new Set()
  for (const plugin of idleHeavy) {
    for (const tool of plugin.tools) {
      if (tool.deferred !== true) idleToolNames.add(tool.name)
    }
  }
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
  const pendingSleepIdleToolNames = new Set()
  for (const plugin of pendingSleepIdle) {
    for (const tool of plugin.tools) {
      if (tool.deferred !== true) pendingSleepIdleToolNames.add(tool.name)
    }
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
  if (diagnostics.entriesDegraded === true) degradedReasons.push('未能读取完整插件列表，统计结果可能偏低')
  if (diagnostics.toolsDegraded === true) degradedReasons.push('未能读取完整工具列表，统计结果可能偏低')
  if (usage.unknown === true) degradedReasons.push('未能读取历史会话调用记录，用量按未知处理')
  if (attributionTruncatedPlugins > 0) degradedReasons.push('有 ' + attributionTruncatedPlugins + ' 个插件的源码扫描触发上限已截断，工具归因与统计可能偏低')
  if (attributionIncompletePlugins > 0) degradedReasons.push('有 ' + attributionIncompletePlugins + ' 个插件的部分源码目录或文件读取失败，工具归因与统计可能偏低')
  const dataComplete = degradedReasons.length === 0
  const usageTruncated = diagnostics.usageTruncated === true
  const snapshotsDir = typeof options.snapshotsDir === 'string' && options.snapshotsDir !== '' ? options.snapshotsDir : null
  const maxSnapshots =
    typeof options.maxSnapshots === 'number' && Number.isFinite(options.maxSnapshots) && options.maxSnapshots > 0
      ? Math.round(options.maxSnapshots)
      : MAX_SNAPSHOTS

  const reportWarnings = [...inputWarnings]
  if (Array.isArray(attribution.warnings)) reportWarnings.push(...attribution.warnings)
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
      idleHeavyPlugins: idleHeavy.length,
      idleHeavyTools,
      idleHeavyChars,
      idleHeavyTokens,
      pendingSleepIdlePlugins: pendingSleepIdle.length,
      pendingSleepIdleTokens,
      reduciblePercent,
      usageKnown: usage.unknown !== true,
      usageTruncated,
      usageWindowLabel: usageTruncated ? '最近 100 次会话' : '近 30 天',
      runtimeVersion: runtimeVersionValue,
      selfVersion,
      selfLatestVersion,
      selfUpdateAvailable,
      compatIssueCount,
      compatCounts,
      releaseCacheCheckedAt,
      milestones: MILESTONES,
      dataComplete,
      degradedReasons,
      pendingRestartPlugins: plugins.filter((plugin) => plugin.protected !== true && plugin.pendingRestart === true).length,
      protectedAlwaysLoadedTools,
      protectedAlwaysLoadedTokens,
      unattributedAlwaysLoadedTools,
      unattributedAlwaysLoadedTokens,
      snapshotsDir,
      maxSnapshots,
      patchPath: typeof options.patchPath === 'string' && options.patchPath !== '' ? options.patchPath : null,
      patchWritable: options.patchWritable === true,
      canDirectUpgrade: options.canDirectUpgrade === true,
    },
    plugins,
    unattributedTools,
    latestSnapshot: normalizeLatestSnapshot(options.latestSnapshot, options.latestSnapshotExternalModified),
    warnings: finalizeWarnings(reportWarnings),
  }
}
