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
 * - the six plugin statuses and their sort order are exactly the contract:
 *   idle-heavy -> heavy-unknown -> active-heavy -> sleeping -> zero-burden ->
 *   protected (three first groups by alwaysLoadedChars desc, then name asc).
 *
 * @module dsh-plugin-slim/checkup
 */
import { attributeTools } from './attribution.js'
import { estimateToolFootprint, sumFootprints } from './footprint.js'
import { protectReasonFor } from './host.js'

/** Contract order for the six plugin statuses. */
const STATUS_ORDER = Object.freeze(['idle-heavy', 'heavy-unknown', 'active-heavy', 'sleeping', 'zero-burden', 'protected'])

/** Statuses ordered by burden first, then alphabetically by name. */
const BURDEN_STATUSES = new Set(['idle-heavy', 'heavy-unknown', 'active-heavy'])

/** Warning bounds for one report. */
const MAX_WARNINGS = 20
const MAX_WARNING_CHARS = 500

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
      source: typeof row.source === 'string' && row.source !== '' ? row.source : 'unknown',
      unresolvedName: row.unresolvedName === true,
      declaredProtected: row.protected === true,
      declaredProtectReason: typeof row.protectReason === 'string' ? row.protectReason : null,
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
 * @returns {{ count: number | null, lastUsedAt: string | null }}
 */
function usageFor(usage, name) {
  if (usage.unknown === true) return { count: null, lastUsedAt: null }
  const entry = usage.byTool instanceof Map ? usage.byTool.get(name) : isRecord(usage.byTool) ? usage.byTool[name] : undefined
  if (!isRecord(entry)) return { count: 0, lastUsedAt: null }
  const count = typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count >= 0 ? entry.count : 0
  const lastUsedAt = typeof entry.lastUsedAt === 'string' && entry.lastUsedAt !== '' ? entry.lastUsedAt : null
  return { count, lastUsedAt }
}

/** Latest ISO timestamp of two candidates (null-safe). */
function latestTimestamp(left, right) {
  if (left === null) return right
  if (right === null) return left
  return left >= right ? left : right
}

/** Classify one plugin into the contract's six statuses. */
function classifyStatus(plugin) {
  if (plugin.protected === true) return 'protected'
  if (plugin.enabled !== true) return 'sleeping'
  if (plugin.alwaysLoadedTools === 0) return 'zero-burden'
  if (plugin.used30d === 0) return 'idle-heavy'
  if (plugin.used30d === null) return 'heavy-unknown'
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

/** Public report shape of the newest unrestored snapshot (null when none). */
function normalizeLatestSnapshot(snapshot) {
  if (!isRecord(snapshot) || typeof snapshot.id !== 'string' || snapshot.id === '') return null
  const changes = Array.isArray(snapshot.changes) ? snapshot.changes : []
  return {
    id: snapshot.id,
    createdAt: typeof snapshot.createdAt === 'string' ? snapshot.createdAt : '',
    count: changes.length,
    summary: typeof snapshot.summary === 'string' ? snapshot.summary : '',
  }
}

/** Build one per-plugin tool row (footprint + honest usage). */
function buildToolRow(tool, usage) {
  const footprint = estimateToolFootprint(tool)
  const usageRow = usageFor(usage, tool.name)
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    chars: footprint.chars,
    estimatedTokens: footprint.estimatedTokens,
    deferred: footprint.deferred === true,
    schemaMeasured: footprint.schemaMeasured === true,
    used30d: usageRow.count,
    lastUsedAt: usageRow.lastUsedAt,
  }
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
 *   warnings?: string[],
 *   now?: Date | number | string,
 *   profilePath?: string,
 *   attribution?: { byPlugin?: Map<string, object[]>, byTool?: Map<string, string[]>, warnings?: string[] },
 * }} [input]
 * @returns {Promise<object>}
 */
export async function buildCheckupReport(input = {}) {
  const options = isRecord(input) ? input : {}
  const nowDate = resolveNow(options.now)
  const entries = normalizeEntries(options.entries)
  const tools = normalizeTools(options.tools)
  const usage = normalizeUsage(options.usage)
  const inputWarnings = Array.isArray(options.warnings) ? options.warnings : []

  let attribution
  if (isRecord(options.attribution) && options.attribution.byPlugin instanceof Map) {
    attribution = options.attribution
  } else {
    attribution = await attributeTools({ tools, plugins: entries, profilePath: options.profilePath })
  }
  const byPlugin = attribution.byPlugin instanceof Map ? attribution.byPlugin : new Map()
  const byTool = attribution.byTool instanceof Map ? attribution.byTool : new Map()

  // Global unique tool table: the honest denominator of the total account.
  const globalTools = []
  const globalSeen = new Set()
  for (const tool of tools) {
    if (globalSeen.has(tool.name)) continue
    globalSeen.add(tool.name)
    globalTools.push(buildToolRow(tool, usage))
  }
  const totals = sumFootprints(globalTools)

  const plugins = entries.map((entry) => {
    const attributed = byPlugin.get(entry.entryId) ?? []
    const rows = []
    const seenTools = new Set()
    for (const row of Array.isArray(attributed) ? attributed : []) {
      if (!isRecord(row) || typeof row.name !== 'string' || row.name === '') continue
      if (seenTools.has(row.name)) continue
      seenTools.add(row.name)
      rows.push(buildToolRow(row, usage))
    }
    const alwaysLoaded = rows.filter((row) => row.deferred !== true)
    let used30d = null
    let lastUsedAt = null
    if (rows.length > 0 && usage.unknown !== true) {
      used30d = 0
      for (const row of rows) {
        if (typeof row.used30d === 'number') used30d += row.used30d
        lastUsedAt = latestTimestamp(lastUsedAt, row.lastUsedAt)
      }
    }
    const ownReason = protectReasonFor(entry)
    const protectedRow = entry.declaredProtected === true || ownReason !== null
    const plugin = {
      entryId: entry.entryId,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      enabled: entry.enabled,
      protected: protectedRow,
      protectReason: ownReason ?? entry.declaredProtectReason,
      canToggle: protectedRow !== true && entry.expressionManaged !== true,
      expressionManaged: entry.expressionManaged,
      source: entry.source,
      status: 'protected',
      alwaysLoadedTools: alwaysLoaded.length,
      deferredTools: rows.length - alwaysLoaded.length,
      alwaysLoadedChars: alwaysLoaded.reduce((sum, row) => sum + row.chars, 0),
      alwaysLoadedTokens: alwaysLoaded.reduce((sum, row) => sum + row.estimatedTokens, 0),
      used30d,
      lastUsedAt,
      tools: rows,
    }
    plugin.status = classifyStatus(plugin)
    return plugin
  })
  sortPlugins(plugins)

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
  const reduciblePercent = totals.alwaysLoadedChars > 0 ? Math.round((idleHeavyChars / totals.alwaysLoadedChars) * 100) : 0

  const unattributedTools = globalTools.filter((tool) => !byTool.has(tool.name))
  unattributedTools.sort((left, right) => {
    if (left.chars !== right.chars) return right.chars - left.chars
    if (left.name < right.name) return -1
    if (left.name > right.name) return 1
    return 0
  })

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
      alwaysLoadedTools: totals.alwaysLoadedTools,
      deferredTools: totals.deferredTools,
      alwaysLoadedChars: totals.alwaysLoadedChars,
      alwaysLoadedTokens: totals.alwaysLoadedTokens,
      idleHeavyPlugins: idleHeavy.length,
      idleHeavyTools,
      idleHeavyChars,
      idleHeavyTokens,
      reduciblePercent,
      usageKnown: usage.unknown !== true,
      patchPath: typeof options.patchPath === 'string' && options.patchPath !== '' ? options.patchPath : null,
      patchWritable: options.patchWritable === true,
    },
    plugins,
    unattributedTools,
    latestSnapshot: normalizeLatestSnapshot(options.latestSnapshot),
    warnings: finalizeWarnings(reportWarnings),
  }
}

