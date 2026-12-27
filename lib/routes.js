/**
 * The eleven /api/plugin-slim/* payload handlers (handoff spec §3, the SSOT).
 *
 * Handlers never throw for an expected business failure: they resolve to
 * { status, json } and let lib/http.js serialize. Error codes and statuses are
 * exactly the contract:
 * - 400 INVALID_INPUT / INVALID_SNAPSHOT_ID
 * - 403 PROTECTED_ENTRY
 * - 404 ENTRY_NOT_FOUND / SNAPSHOT_NOT_FOUND
 * - 409 PATCH_BLOCKED / UNDO_CONFLICT (the file changed after the snapshot)
 * - 409 DEEP_SCAN_BUSY (a read-only deep scan is already running)
 * - 500 PATCH_WRITE_FAILED / 503 PATCH_UNAVAILABLE
 *
 * Error envelopes keep `error` as user-facing Chinese and put the technical
 * fact (absolute path, underlying error, hashes) in the optional `detail`.
 *
 * Security invariant: toggle and sleep-idle re-read host.listEntries() before
 * writing and validate isProtectedEntry + canToggle against that live state;
 * the browser's view of a plugin is never authoritative. sleep-idle validates
 * every entry before touching the patch file, so one bad id rejects the whole
 * batch without a partial write, and writes one snapshot + one atomic patch
 * update that undo can reverse in a single step.
 *
 * Absolute route paths are mounted on the host origin; the browser half calls
 * them document-relative (api/plugin-slim/...) so a sub-path deployment works.
 *
 * @module dsh-plugin-slim/routes
 */
import { resolve as resolvePath } from 'node:path'
import { SELF_VERSION, buildCheckupReport, buildSelfUpdate, selfInstalledVersionOf } from './checkup.js'
import { SCAN_INTENSITY_TIERS, normalizeScanIntensity } from './attribution.js'
import {
  MAX_USER_PROTECTED,
  compareSemver,
  GITHUB_REPO_SLUG,
  evaluatePluginCompatibility,
  fetchGithubStars,
  fetchReleaseDates,
  installationBundleOf,
  minorLabelOf,
  normalizeUserProtectedIds,
  readUserProtectedResult,
  writeUserProtected,
} from './compat.js'
import { SESSION_INTENSITY_LIMITS, SKILL_SLIM_PACKAGE, describeError, isProtectedEntry, protectReasonFor, sanitizeDiagnosticText } from './host.js'
import {
  MAX_SNAPSHOTS,
  PATCH_INVALID_ENCODING_MESSAGE,
  cleanupRevertedRows,
  editPatchContent,
  hashContent,
  isSnapshotExternallyModified,
  readConfiguredDisabledMap,
  validatePatchYaml,
} from './patch.js'
import { summarizeUsage } from './usage.js'

/** Route paths shared by the mount code, the tests and the client contract. */
export const ROUTE_PATHS = Object.freeze({
  report: '/api/plugin-slim/report',
  deepScan: '/api/plugin-slim/deep-scan',
  toggle: '/api/plugin-slim/toggle',
  sleepIdle: '/api/plugin-slim/sleep-idle',
  undo: '/api/plugin-slim/undo',
  quickCheck: '/api/plugin-slim/quick-check',
  checkReleases: '/api/plugin-slim/check-releases',
  upgrade: '/api/plugin-slim/upgrade',
  installSkillSlim: '/api/plugin-slim/install-skill-slim',
  userProtect: '/api/plugin-slim/user-protect',
  githubStars: '/api/plugin-slim/github-stars',
})

/** Rolling usage window; must match lib/usage.js DEFAULT_WINDOW_DAYS. */
const USAGE_WINDOW_DAYS = 30

/** Compatibility statuses that count as a live issue in quick-check. */
const ISSUE_COMPAT_STATUSES = Object.freeze(['bundle-skipped', 'row-denied', 'load-failed', 'rc-risk'])

/** Batch deep-scan request bounds. */
const MAX_DEEP_SCAN_BATCH = 30
// Targeted deep scans still accept only deep/max after the 6-tier main ladder:
// plus/ultra are main-report tiers, and the panel requests max only when its
// main tier is max (otherwise deep). Product decision in the ladder change
// list item 9: keep this whitelist and its message unchanged.
const DEEP_SCAN_INTENSITIES = new Set(['deep', 'max'])

/** Accepted intensity ids rendered from the SSOT tier table, e.g. 'light' / 'standard' / ... */
const SCAN_INTENSITY_IDS_TEXT = Object.keys(SCAN_INTENSITY_TIERS)
  .map((id) => "'" + id + "'")
  .join(' / ')

/** 400 message for an invalid intensity field, derived from SCAN_INTENSITY_TIERS. */
function invalidIntensityMessage(field) {
  return field + ' 只支持 ' + SCAN_INTENSITY_IDS_TEXT
}

/** 轻装's own npm package name, checked on-demand for its self-update hint. */
const SELF_PACKAGE_NAME = 'dsh-plugin-slim'

/** Snapshot ids double as file names: reject traversal before any read. */
const SNAPSHOT_ID_PATTERN = new RegExp('^[A-Za-z0-9_-]+$')

/** User-facing effect hints: no host/HMR jargon, only what really happened. */
const HINT_NO_CHANGE = '配置里本来就是目标状态，本次没有写入文件。'
const HINT_EFFECTIVE = '配置已更新并在当前会话生效。'
const HINT_RESTART = '配置已写入并自动备份；若宿主启用了实时重载，通常数秒内自动生效，否则重启 DSH 后生效。'
/** P1-3: the write only erased a not-yet-applied difference. */
const HINT_CANCELLED_PENDING = '已取消待生效配置，保持当前运行状态，无需重启 DSH。'
/** Undo family: the file already held the pre-modification state. */
const HINT_UNDO_NO_CHANGE = '配置已处于修改前的状态，本次没有写入文件。'
/** Nothing to undo at all (no pending snapshot). */
const HINT_NOTHING_TO_UNDO = '当前没有需要撤销的修改，配置未被改动。'

/** Exact safety-lock messages of the user-protected list (SSOT §2.3). */
const USER_PROTECTED_TOGGLE_MESSAGE = '该插件已加入你的保护名单，无法直接切换休眠；请先取消保护后再操作'
const USER_PROTECTED_SCAN_MESSAGE = '该插件已加入保护名单并跳过扫描，请先取消保护后再执行深度扫描'

/** Exact contract hint for a toggle / sleep-idle write. */
function writeHint(changed, effectiveNow) {
  if (changed !== true) return HINT_NO_CHANGE
  return effectiveNow === true ? HINT_EFFECTIVE : HINT_RESTART
}

/** Exact contract hint for the undo family. */
function undoHint(changed, effectiveNow) {
  if (changed !== true) return HINT_UNDO_NO_CHANGE
  return effectiveNow === true ? HINT_EFFECTIVE : HINT_RESTART
}

/** The UNDO_CONFLICT user sentence from the interface contract. */
const UNDO_CONFLICT_MESSAGE =
  '自上次轻装操作后，配置文件曾被外部修改（例如新装了插件或手动编辑）。直接整文件撤销会覆盖这些改动，本次未修改任何配置。'

/** The 409 UNDO_CONFLICT sentence for a legacy snapshot without afterHash. */
const LEGACY_UNDO_CONFLICT_MESSAGE =
  '该快照由早期版本生成，缺少写后校验哈希，为防覆盖后续修改，已阻止整文件覆盖；请改用「仅还原本次插件开关」。'

/** The 409 PATCH_BLOCKED sentence for a snapshot path outside the allowed roots. */
const SNAPSHOT_PATH_BLOCKED_MESSAGE = '快照记录的补丁路径不在允许的 DSH 目录范围内，已拒绝执行以防误写外部文件。'

/** The 409 PATCH_BLOCKED sentence for a snapshot from another profile/patch file. */
const CROSS_PROFILE_SNAPSHOT_MESSAGE =
  '该操作快照属于其他 profile，与当前配置无关，已拒绝执行，本次未修改任何配置。'

/** The 409 PATCH_CONFLICT user sentence from the shared interface contract. */
const PATCH_CONFLICT_MESSAGE =
  '配置文件在写入前已被外部修改（例如新装了插件、dshmarket 开关或手动编辑），为防止覆盖新改动，本次未写入任何配置。请先点击「重新体检」刷新状态后再试。'

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize a clock dependency (Date | number | string | function) to a Date. */
function resolveNow(value) {
  const candidate = typeof value === 'function' ? value() : value
  if (candidate instanceof Date && Number.isFinite(candidate.getTime())) return candidate
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return new Date(candidate)
  if (typeof candidate === 'string' && candidate !== '') {
    const time = Date.parse(candidate)
    if (!Number.isNaN(time)) return new Date(time)
  }
  return new Date()
}

/** A 200 success envelope. @param {unknown} json */
function ok(json) {
  return { status: 200, json }
}

/**
 * A contract error envelope. `error` is user-facing Chinese; `detail` is only
 * emitted when non-empty, so existing { code, error } shapes stay intact.
 * @param {number} status @param {string} code @param {string} message @param {string} [detail]
 */
function fail(status, code, message, detail) {
  // Error text and detail leave the backend: redact local absolute paths even if
  // a caller embedded one (task 21 redline / P1-C).
  const json = { ok: false, code, error: sanitizeDiagnosticText(message) }
  if (typeof detail === 'string' && detail !== '') json.detail = sanitizeDiagnosticText(detail)
  return { status, json }
}

/**
 * Failure envelope for the fixed skill installer: keeps the standard code /
 * error fields and attaches the redacted reason and runtime version so the
 * panel can pre-fill a safe issue report.
 * @param {number} status @param {string} code @param {string} message
 * @param {{ reason?: unknown, runtimeVersion?: unknown }} [extra]
 */
function installFailureResponse(status, code, message, extra = {}) {
  const response = fail(status, code, message)
  const reason = isRecord(extra) ? extra.reason : undefined
  if (typeof reason === 'string' && reason.trim() !== '') {
    response.json.reason = sanitizeDiagnosticText(reason.trim())
  }
  const runtimeVersion = isRecord(extra) ? extra.runtimeVersion : undefined
  response.json.runtimeVersion =
    typeof runtimeVersion === 'string' && runtimeVersion.trim() !== ''
      ? sanitizeDiagnosticText(runtimeVersion.trim())
      : null
  return response
}

/** Stable entry id of one host row ('' when absent). */
function entryIdOf(entry) {
  if (!isRecord(entry)) return ''
  for (const key of ['entryId', 'id', 'name']) {
    if (typeof entry[key] === 'string' && entry[key].trim() !== '') return entry[key].trim()
  }
  return ''
}

/** Display name of one host row. */
function nameOf(entry) {
  if (isRecord(entry) && typeof entry.name === 'string' && entry.name !== '') return entry.name
  return entryIdOf(entry)
}

/** Normalized comparison key of a patch path ('' when absent). */
function patchPathKeyOf(value) {
  if (typeof value !== 'string' || value === '') return ''
  const resolved = resolvePath(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Whether two patch paths refer to the same file after normalization. */
function samePatchPathValue(left, right) {
  const leftKey = patchPathKeyOf(left)
  if (leftKey === '') return false
  return leftKey === patchPathKeyOf(right)
}

/** Merge warning lists de-duplicated, preserving first-seen order. */
function mergeWarningLists(...lists) {
  const seen = new Set()
  const out = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const message of list) {
      if (typeof message !== 'string' || message === '' || seen.has(message)) continue
      seen.add(message)
      out.push(message)
    }
  }
  return out
}

/** A concrete semantic version: ranges, tags and a leading `v` are rejected. */
const CONCRETE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** Normalize one concrete version, or return null. @param {unknown} value @returns {string | null} */
function concreteVersionOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || !CONCRETE_VERSION.test(text)) return null
  return compareSemver(text, text) === null ? null : text
}

/**
 * Normalize a request id array. Returns null when any element is not a
 * non-empty string; duplicates are removed in first-seen order. An empty array
 * is a valid value (it clears a replace list).
 * @param {unknown} raw
 * @returns {string[] | null}
 */
function normalizedRequestIds(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  const seen = new Set()
  for (const value of raw) {
    if (typeof value !== 'string' || value.trim() === '') return null
    const id = value.trim()
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Build the eleven panel routes.
 *
 * `hostIdentity` is enforced in lib/http.js: state-changing routes
 * (toggle / sleep-idle / undo / upgrade / install-skill-slim / user-protect) require a host-confirmed
 * caller and fail closed with 403 HOST_IDENTITY_UNVERIFIED when the host cannot
 * confirm it. Read-only checkup routes - including the two POST checkup routes
 * deep-scan and check-releases - keep the loopback compatibility fallback and
 * are marked optional so they do not write DSH configuration.
 *
 * @param {{
 *   host?: object,
 *   patchStore?: object,
 *   now?: Date | number | string | (() => unknown),
 *   fetchImpl?: Function,
 *   releaseTimeoutMs?: number,
 *   githubStarsTimeoutMs?: number,
 *   githubStarsTtlMs?: number,
 * }} [input]
 * @returns {{ method: 'GET' | 'POST', path: string, handler: (payload?: unknown) => Promise<object>, hostIdentity: 'required' | 'optional' }[]}
 */
export function createRoutes(input = {}) {
  const options = isRecord(input) ? input : {}
  const host = isRecord(options.host) ? options.host : {}
  const patchStore = isRecord(options.patchStore) ? options.patchStore : null
  const clock = options.now
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined

  const nowDate = () => resolveNow(clock)

  /**
   * Single-instance single-flight lock of the read-only deep scan (task 9). It
   * is set before the first await and released in the handler's finally block,
   * so a failed scan can never leave the route permanently busy.
   */
  let deepScanInFlight = false

  /**
   * Short-lived single-flight promise of the read-only GET /report collection.
   * Concurrent panel refreshes share one disk scan; it is released as soon as
   * the collection settles so no stale cache survives, and every mutation
   * invalidates any overlapping collection.
   */
  const reportInFlight = new Map()

  /**
   * Single-flight promise of the read-only GitHub star count lookup. Concurrent
   * requests share one upstream request; it is cleared in finally so a failed
   * lookup can never leave the route stuck.
   */
  let githubStarsInFlight = null
  /** Short in-memory failure backoff so offline/rate-limited states cannot amplify upstream calls. */
  let githubStarsCooldownUntil = 0
  let githubStarsCooldownPayload = null
  const githubStarsFailureCooldownMs =
    typeof options.githubStarsFailureCooldownMs === 'number' &&
    Number.isFinite(options.githubStarsFailureCooldownMs) &&
    options.githubStarsFailureCooldownMs >= 0 &&
    options.githubStarsFailureCooldownMs <= 24 * 60 * 60 * 1000
      ? Math.round(options.githubStarsFailureCooldownMs)
      : 10 * 60 * 1000

  const invalidateReportInFlight = () => {
    reportInFlight.clear()
  }

  /**
   * Serializes the read-modify-write cycle of the user-protected list inside
   * this route instance. The file write itself is atomic, but two concurrent
   * updates would otherwise both read the same baseline and lose one change.
   */
  let userProtectTail = Promise.resolve()

  /** @param {() => Promise<object>} task */
  function withUserProtectLock(task) {
    const result = userProtectTail.then(task, task)
    userProtectTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Read one optional host capability, degrading to an empty value. */
  async function callHost(method, fallback, options) {
    if (typeof host[method] !== 'function') return fallback
    try {
      return options === undefined ? await host[method]() : await host[method](options)
    } catch (error) {
      return { __error: describeError(error) }
    }
  }

  /** Resolve the runtime version from the host method, listEntries result or entry. */
  async function resolveRuntimeVersion(entryResult) {
    if (typeof host.runtimeVersion === 'function') {
      try {
        const value = await host.runtimeVersion()
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
      } catch {
        // Fall through to the entry result.
      }
    }
    if (isRecord(entryResult) && typeof entryResult.runtimeVersion === 'string' && entryResult.runtimeVersion !== '') {
      return entryResult.runtimeVersion
    }
    if (isRecord(entryResult) && Array.isArray(entryResult.entries)) {
      for (const entry of entryResult.entries) {
        if (isRecord(entry) && typeof entry.runtimeVersion === 'string' && entry.runtimeVersion !== '') {
          return entry.runtimeVersion
        }
      }
    }
    return null
  }

  /** Resolve the compatibility.json exemption table from the host. */
  async function resolveExemptions(entryResult) {
    for (const method of ['readExemptions', 'compatibilityExemptions']) {
      if (typeof host[method] !== 'function') continue
      try {
        const value = await host[method]()
        if (value instanceof Map || isRecord(value)) return value
      } catch {
        // Fall through to the listEntries payload.
      }
    }
    if (isRecord(entryResult) && (entryResult.exemptions instanceof Map || isRecord(entryResult.exemptions))) {
      return entryResult.exemptions
    }
    if (isRecord(entryResult) && Array.isArray(entryResult.entries)) {
      for (const entry of entryResult.entries) {
        if (isRecord(entry) && (entry.compatibilityExemptions instanceof Map || isRecord(entry.compatibilityExemptions))) {
          return entry.compatibilityExemptions
        }
      }
    }
    return {}
  }

  /** Resolve the persisted release-date cache from the host. */
  async function resolveReleaseCache() {
    if (typeof host.releaseCache === 'function') {
      try {
        const value = await host.releaseCache()
        if (value instanceof Map || isRecord(value)) return value
      } catch {
        // Degrade to an empty cache.
      }
    }
    return {}
  }

  /** Resolve the data root used by the user-protected fallback store. */
  async function resolveUserProtectedRoot() {
    if (typeof host.dataRoot === 'function') {
      try {
        const value = await host.dataRoot()
        if (typeof value === 'string' && value !== '') return value
      } catch {
        // Fall through to "unavailable".
      }
    }
    return ''
  }

  /**
   * Strict user-protected list read: distinguishes a normal missing/empty
   * list from a read/corrupt failure so callers can fail closed on writes and
   * degrade with a warning on read-only reports.
   * @returns {Promise<{ ok: true, ids: string[] } | { ok: false, error: string }>}
   */
  async function readUserProtectedStrict() {
    if (typeof host.readUserProtected === 'function') {
      try {
        const value = await host.readUserProtected()
        if (Array.isArray(value)) return { ok: true, ids: normalizeUserProtectedIds(value) }
        return { ok: false, error: '保护名单读取结果格式无效' }
      } catch (error) {
        return { ok: false, error: describeError(error) }
      }
    }
    const root = await resolveUserProtectedRoot()
    try {
      const result = await readUserProtectedResult(root)
      if (!isRecord(result)) return { ok: false, error: '保护名单读取结果无效' }
      if (result.ok === true) return { ok: true, ids: normalizeUserProtectedIds(result.ids) }
      return {
        ok: false,
        error: typeof result.error === 'string' && result.error !== '' ? result.error : '读取保护名单失败',
      }
    } catch (error) {
      return { ok: false, error: describeError(error) }
    }
  }

  /** Serialized strict read: shares the user-protect queue so no write sees a stale list. */
  async function readUserProtectedLocked() {
    return withUserProtectLock(() => readUserProtectedStrict())
  }

  /** Current patch path of the host (string or null). */
  function currentPatchPathValue() {
    if (typeof host.patchPath !== 'function') return null
    try {
      const value = host.patchPath()
      if (typeof value === 'string' && value !== '') return value
    } catch {
      // No usable patch path.
    }
    return null
  }

  /** Whether live plugin entries could not be read for this request. */
  function entriesUnavailable(state) {
    return (
      isRecord(state) &&
      (state.entriesReadFailed === true ||
        (isRecord(state.diagnostics) && state.diagnostics.entriesDegraded === true))
    )
  }

  /** 503 response shared by write routes that need live plugin entries. */
  function entriesDegradedResponse(state) {
    const detail =
      isRecord(state) && Array.isArray(state.warnings) && state.warnings.length > 0
        ? state.warnings.join('; ')
        : 'listEntries entriesDegraded'
    return fail(503, 'ENTRIES_DEGRADED', '未能读取当前插件列表，本次未修改任何配置', detail)
  }

  /** 503 response for write routes when the protection list cannot be read. */
  function userProtectedUnavailableResponse(error) {
    return fail(
      503,
      'USER_PROTECT_UNAVAILABLE',
      '读取用户保护名单失败，无法确认插件是否受保护，本次未修改任何配置。可在「保护名单」里重新保存一次以覆盖损坏的名单文件',
      typeof error === 'string' && error !== '' ? error : 'user-protected read failed',
    )
  }

  /**
   * Persist the normalized user-protected ids. Returns false on any failure so
   * the handler can emit the contract 500 without throwing.
   * @param {string[]} ids
   * @returns {Promise<boolean>}
   */
  async function persistUserProtectedIds(ids) {
    const normalized = normalizeUserProtectedIds(ids)
    if (typeof host.writeUserProtected === 'function') {
      try {
        return (await host.writeUserProtected(normalized)) === true
      } catch {
        return false
      }
    }
    const root = await resolveUserProtectedRoot()
    if (root === '') return false
    try {
      return (await writeUserProtected(root, normalized)) === true
    } catch {
      return false
    }
  }

  /** Derive the active profile name from the host profile path. */
  function resolveProfileName() {
    if (typeof host.profileName === 'function') {
      try {
        const value = host.profileName()
        if (typeof value === 'string' && value !== '') return value
      } catch {
        // Fall through to the path basename.
      }
    }
    if (typeof host.profilePath === 'function') {
      try {
        const value = host.profilePath()
        if (typeof value === 'string' && value !== '') {
          const parts = value.split(/[\\/]/).filter((part) => part !== '')
          if (parts.length > 0) return parts[parts.length - 1]
        }
      } catch {
        // No profile name is available.
      }
    }
    return ''
  }

  /** Whether the host offers direct plugin upgrade interfaces (never throws). */
  function hostSupportsDirectUpgrade() {
    if (typeof host.supportsDirectUpgrade !== 'function') return false
    try {
      return host.supportsDirectUpgrade() === true
    } catch {
      return false
    }
  }

  /** Runtime capability probe for panel one-click skill-slim installation. */
  function hostDirectSkillInstallProbe() {
    if (typeof host.probeDirectSkillInstall === 'function') {
      try {
        const probe = host.probeDirectSkillInstall()
        if (isRecord(probe)) {
          const supported = probe.supported === true
          if (supported) return { supported: true, reason: 'ok' }
          const rawReason = typeof probe.reason === 'string' ? probe.reason.trim() : ''
          const reason =
            rawReason === 'no-plugin-manager' || rawReason === 'no-install-method'
              ? rawReason
              : 'no-install-method'
          return { supported: false, reason }
        }
      } catch {
        // Fall through to the legacy boolean probe.
      }
    }
    if (typeof host.supportsDirectSkillInstall === 'function') {
      try {
        const supported = host.supportsDirectSkillInstall() === true
        return { supported, reason: supported ? 'ok' : 'no-install-method' }
      } catch {
        return { supported: false, reason: 'no-install-method' }
      }
    }
    return { supported: false, reason: 'no-install-method' }
  }

  /** Read a synchronous runtime version for early failure envelopes. */
  function peekRuntimeVersion() {
    if (typeof host.runtimeVersion === 'function') {
      try {
        const value = host.runtimeVersion()
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
      } catch {
        // Unknown runtime version stays null.
      }
    }
    return null
  }

  /**
   * Quick-check state: entries + runtime + exemptions only. It deliberately
   * never calls listTools(), sessionEvents() or any source scan, so the route
   * stays local and millisecond-fast.
   */
  async function collectQuickState() {
    /** @type {string[]} */
    const warnings = []
    let entries = []
    let entriesReadFailed = false
    // Task 21 P2-B: per-call warning callback keeps concurrent requests isolated.
    const onWarning = (message) => {
      if (typeof message === 'string' && message !== '') warnings.push(message)
    }
    const entryResult = await callHost('listEntries', { entries: [], warnings: [] }, { onWarning })
    const entryDiagnostics = isRecord(entryResult) && isRecord(entryResult.diagnostics) ? entryResult.diagnostics : null
    if (isRecord(entryResult) && typeof entryResult.__error === 'string') {
      warnings.push('读取插件列表失败：' + entryResult.__error)
      entriesReadFailed = true
    } else if (isRecord(entryResult)) {
      if (Array.isArray(entryResult.entries)) entries = entryResult.entries
      if (Array.isArray(entryResult.warnings)) warnings.push(...entryResult.warnings)
      if (entryDiagnostics !== null && entryDiagnostics.entriesDegraded === true) {
        entriesReadFailed = true
      }
    }
    const runtimeVersion = await resolveRuntimeVersion(entryResult)
    const exemptions = await resolveExemptions(entryResult)
    let userProtectedIds = []
    let userProtectedReadFailed = false
    let userProtectedError = null
    const protectedResult = await readUserProtectedStrict()
    if (protectedResult.ok === true) {
      userProtectedIds = protectedResult.ids
    } else {
      userProtectedReadFailed = true
      userProtectedError = protectedResult.error
      warnings.push('读取用户保护名单失败：' + protectedResult.error)
    }
    // Pure local configured-state read: no tools, no sessions, no network.
    const patchPath = currentPatchPathValue()
    let configuredDisabled = new Map()
    if (patchPath !== null && patchStore !== null && typeof patchStore.readPatch === 'function') {
      try {
        const read = await patchStore.readPatch(patchPath)
        if (isRecord(read) && read.error === null && typeof read.content === 'string') {
          configuredDisabled = readConfiguredDisabledMap(read.content)
        }
      } catch {
        configuredDisabled = new Map()
      }
    }
    try {
      if (typeof host.takeWarnings === 'function') {
        const drained = host.takeWarnings()
        if (Array.isArray(drained)) warnings.push(...drained)
      }
    } catch {
      // Warning collection must never fail quick-check.
    }
    return {
      entries,
      entriesReadFailed,
      runtimeVersion,
      exemptions,
      userProtectedIds,
      userProtectedReadFailed,
      userProtectedError,
      configuredDisabled,
      warnings,
    }
  }

  /**
   * Collect the live facts one report needs. Live means re-read per request:
   * the write handlers must validate against host.listEntries(), never against
   * a value the client sent.
   */
  async function collectState(input = {}) {
    const scanIntensity = normalizeScanIntensity(isRecord(input) ? input.scanIntensity : undefined)
    /** @type {string[]} */
    const warnings = []

    let entries = []
    let entriesReadFailed = false
    const onWarning = (message) => {
      if (typeof message === 'string' && message !== '') warnings.push(message)
    }
    const entryResult = await callHost('listEntries', { entries: [], warnings: [] }, { onWarning })
    const entryDiagnostics = isRecord(entryResult) && isRecord(entryResult.diagnostics) ? entryResult.diagnostics : null
    if (isRecord(entryResult) && typeof entryResult.__error === 'string') {
      warnings.push('读取插件列表失败：' + entryResult.__error)
      entriesReadFailed = true
    } else if (isRecord(entryResult)) {
      if (Array.isArray(entryResult.entries)) entries = entryResult.entries
      if (Array.isArray(entryResult.warnings)) warnings.push(...entryResult.warnings)
      if (entryDiagnostics !== null && entryDiagnostics.entriesDegraded === true) {
        entriesReadFailed = true
      }
    }

    // Optional bundle membership (multi-row bundles): only used to explain which
    // sibling rows of the same bundle remain active after a row-level sleep.
    // A host without listBundleMembership keeps the old report shape exactly.
    let bundles = []
    const bundleResult = await callHost('listBundleMembership', null)
    if (Array.isArray(bundleResult)) bundles = bundleResult
    else if (isRecord(bundleResult) && typeof bundleResult.__error === 'string') {
      warnings.push('读取组合包归属失败：' + bundleResult.__error)
    }

    let tools = []
    let toolsReadFailed = false
    const toolResult = await callHost('listTools', { tools: [], warnings: [] }, { onWarning })
    const toolDiagnostics = isRecord(toolResult) && isRecord(toolResult.diagnostics) ? toolResult.diagnostics : null
    if (isRecord(toolResult) && typeof toolResult.__error === 'string') {
      warnings.push('读取工具清单失败：' + toolResult.__error)
      toolsReadFailed = true
    } else if (isRecord(toolResult)) {
      if (Array.isArray(toolResult.tools)) tools = toolResult.tools
      if (Array.isArray(toolResult.warnings)) warnings.push(...toolResult.warnings)
    }

    let usage
    // Task 21 P1-2: per-call callbacks keep usage truncation and warnings
    // isolated to this request, so concurrent GET /report?intensity=... calls
    // never race on the shared host diagnostics / warning buffer.
    let sessionTruncatedLocal = false
    let sessionCallbacksHit = false
    try {
      const sessionLimits = SESSION_INTENSITY_LIMITS[scanIntensity]
      const events =
        typeof host.sessionEvents === 'function'
          ? await host.sessionEvents({
              ...sessionLimits,
              onTruncated: () => {
                sessionTruncatedLocal = true
                sessionCallbacksHit = true
              },
              onWarning: (message) => {
                sessionCallbacksHit = true
                if (typeof message === 'string' && message !== '') warnings.push(message)
              },
            })
          : null
      usage = await summarizeUsage({ events, now: nowDate(), windowDays: USAGE_WINDOW_DAYS })
    } catch (error) {
      warnings.push('读取用量失败：' + describeError(error))
      usage = { byTool: new Map(), unknown: true }
    }

    // Surface adapter degradation warnings (usage read failures included) in the
    // report instead of dropping them silently.
    try {
      if (typeof host.takeWarnings === 'function') {
        const drained = host.takeWarnings()
        if (Array.isArray(drained)) warnings.push(...drained)
      } else if (Array.isArray(host.warnings)) {
        warnings.push(...host.warnings)
      }
    } catch {
      // Warning collection must never fail a report.
    }

    const patchPath = currentPatchPathValue()

    let patchWritable = false
    if (patchStore !== null && patchPath !== null && typeof patchStore.isWritable === 'function') {
      try {
        patchWritable = (await patchStore.isWritable(patchPath)) === true
      } catch {
        patchWritable = false
      }
    }

    let latestSnapshot = null
    if (patchStore !== null && typeof patchStore.latestSnapshot === 'function') {
      try {
        latestSnapshot = await patchStore.latestSnapshot({ patchPath })
      } catch {
        latestSnapshot = null
      }
    }

    // Compare the snapshot's recorded write with the current bytes so the panel
    // can warn before an exact undo would overwrite external changes.
    let latestSnapshotExternalModified = false
    if (latestSnapshot !== null && patchStore !== null && typeof patchStore.readPatch === 'function') {
      const snapshotPath = typeof latestSnapshot.patchPath === 'string' ? latestSnapshot.patchPath : ''
      if (snapshotPath !== '') {
        try {
          latestSnapshotExternalModified = isSnapshotExternallyModified(latestSnapshot, await patchStore.readPatch(snapshotPath))
        } catch {
          latestSnapshotExternalModified = false
        }
      }
    }

    // Configured state (the patch file) is a separate fact from runtime state:
    // a row written but not applied by this session is pendingRestart.
    let configuredDisabled = new Map()
    if (patchPath !== null && patchStore !== null && typeof patchStore.readPatch === 'function') {
      try {
        const read = await patchStore.readPatch(patchPath)
        if (isRecord(read) && read.error === null && typeof read.content === 'string') {
          configuredDisabled = readConfiguredDisabledMap(read.content)
        }
      } catch {
        configuredDisabled = new Map()
      }
    }

    // Sleeping size memory: the latest pre-sleep footprint per entry id.
    let lastKnownFootprints = new Map()
    if (patchStore !== null && typeof patchStore.lastKnownFootprints === 'function') {
      try {
        const value = await patchStore.lastKnownFootprints({ patchPath })
        if (value instanceof Map) lastKnownFootprints = value
      } catch {
        lastKnownFootprints = new Map()
      }
    }

    // Structured host diagnostics (missing plugin table / tool list / capped
    // usage corpus). An older host without getDiagnostics is not degraded.
    const diagnostics = {
      entriesDegraded: entriesReadFailed || (entryDiagnostics !== null && entryDiagnostics.entriesDegraded === true),
      toolsDegraded: toolsReadFailed || (toolDiagnostics !== null && toolDiagnostics.toolsDegraded === true),
      usageTruncated: sessionTruncatedLocal,
      toolsProbeDetail: null,
      cuaEnabled: entryDiagnostics !== null && typeof entryDiagnostics.cuaEnabled === 'boolean' ? entryDiagnostics.cuaEnabled : null,
    }
    if (toolDiagnostics !== null && typeof toolDiagnostics.toolsProbeDetail === 'string' && toolDiagnostics.toolsProbeDetail.trim() !== '') {
      diagnostics.toolsProbeDetail = toolDiagnostics.toolsProbeDetail.trim()
    }
    if (typeof host.getDiagnostics === 'function') {
      try {
        const value = host.getDiagnostics()
        if (isRecord(value)) {
          // Fallback only for older hosts / mocks that do not return per-call
          // diagnostics; a current adapter's per-call facts are authoritative.
          if (entryDiagnostics === null && value.entriesDegraded === true) diagnostics.entriesDegraded = true
          if (toolDiagnostics === null && value.toolsDegraded === true) diagnostics.toolsDegraded = true
          // Prefer the per-call isolated flag above when the real host adapter
          // used callbacks; keep the fallback for simple test mocks.
          if (!sessionCallbacksHit && value.usageTruncated === true) diagnostics.usageTruncated = true
          if (toolDiagnostics === null && diagnostics.toolsProbeDetail === null && typeof value.toolsProbeDetail === 'string' && value.toolsProbeDetail.trim() !== '') {
            diagnostics.toolsProbeDetail = value.toolsProbeDetail.trim()
          }
        }
      } catch {
        // Diagnostics must never fail a report.
      }
    }

    const snapshotsDir =
      patchStore !== null && typeof patchStore.snapshotsDir === 'string' && patchStore.snapshotsDir !== '' ? patchStore.snapshotsDir : null

    let profilePath = ''
    if (typeof host.profilePath === 'function') {
      try {
        const value = host.profilePath()
        if (typeof value === 'string') profilePath = value
      } catch {
        profilePath = ''
      }
    }

    const runtimeVersion = await resolveRuntimeVersion(entryResult)
    const exemptions = await resolveExemptions(entryResult)
    const releaseCache = await resolveReleaseCache()
    const profileName = resolveProfileName()
    let userProtectedIds = []
    let userProtectedReadFailed = false
    let userProtectedError = null
    const protectedResult = await readUserProtectedStrict()
    if (protectedResult.ok === true) {
      userProtectedIds = protectedResult.ids
    } else {
      userProtectedReadFailed = true
      userProtectedError = protectedResult.error
      warnings.push('读取用户保护名单失败：' + protectedResult.error)
    }

    return {
      entries,
      tools,
      usage,
      patchPath,
      patchWritable,
      latestSnapshot,
      latestSnapshotExternalModified,
      configuredDisabled,
      lastKnownFootprints,
      snapshotsDir,
      diagnostics,
      entriesReadFailed,
      warnings: warnings.map((message) => sanitizeDiagnosticText(message)),
      profilePath,
      runtimeVersion,
      exemptions,
      releaseCache,
      profileName,
      userProtectedIds,
      userProtectedReadFailed,
      userProtectedError,
      scanIntensity,
      bundles,
    }
  }

  /**
   * Merge one collected state into the shared Report object.
   * @param {object} state @param {{ deepScanEntryIds?: string[], scanIntensity?: 'light' | 'standard' | 'plus' | 'deep' | 'ultra' | 'max', deepScanIntensity?: 'deep' | 'max' }} [reportOptions]
   */
  async function buildReport(state, reportOptions = {}) {
    const skillInstallProbe = hostDirectSkillInstallProbe()
    return buildCheckupReport({
      entries: state.entries,
      tools: state.tools,
      usage: state.usage,
      patchPath: state.patchPath,
      patchWritable: state.patchWritable,
      latestSnapshot: state.latestSnapshot,
      latestSnapshotExternalModified: state.latestSnapshotExternalModified === true,
      configuredDisabled: state.configuredDisabled,
      lastKnownFootprints: state.lastKnownFootprints,
      snapshotsDir: state.snapshotsDir,
      maxSnapshots: MAX_SNAPSHOTS,
      diagnostics: state.diagnostics,
      warnings: state.warnings,
      now: nowDate(),
      profilePath: state.profilePath,
      profileName: state.profileName,
      runtimeVersion: state.runtimeVersion,
      exemptions: state.exemptions,
      userProtectedIds: state.userProtectedIds,
      bundles: state.bundles,
      scanIntensity:
        isRecord(reportOptions) && typeof reportOptions.scanIntensity === 'string'
          ? reportOptions.scanIntensity
          : typeof state.scanIntensity === 'string'
            ? state.scanIntensity
            : 'standard',
      releaseCache:
        isRecord(reportOptions) && (reportOptions.releaseCache instanceof Map || isRecord(reportOptions.releaseCache))
          ? reportOptions.releaseCache
          : state.releaseCache,
      deepScanEntryIds: isRecord(reportOptions) ? reportOptions.deepScanEntryIds : undefined,
      deepScanIntensity: isRecord(reportOptions) ? reportOptions.deepScanIntensity : undefined,
      canDirectUpgrade: hostSupportsDirectUpgrade(),
      canDirectInstallSkill: skillInstallProbe.supported,
      directInstallSkillReason: skillInstallProbe.reason,
    })
  }

  /**
   * Windows HMR may hold cordis.patch.yml for a few milliseconds right after a
   * successful write, flipping the immediate collectState().patchWritable to
   * false. Re-check isWritable once asynchronously and repair the state before
   * buildReport() so a transient lock never disables every panel button.
   * A genuinely read-only file keeps patchWritable false.
   */
  async function recheckPatchWritable(state, targetPatchPath) {
    if (!isRecord(state) || state.patchWritable === true) return state
    const target =
      typeof targetPatchPath === 'string' && targetPatchPath !== ''
        ? targetPatchPath
        : typeof state.patchPath === 'string'
          ? state.patchPath
          : ''
    if (target === '' || patchStore === null || typeof patchStore.isWritable !== 'function') return state
    try {
      if ((await patchStore.isWritable(target)) === true) state.patchWritable = true
    } catch {
      // A failed re-check keeps the honest false state.
    }
    return state
  }

  /**
   * Whether every target plugin has already reached the requested runtime state
   * in the fresh report (pendingRestart === false everywhere).
   * @param {object} report @param {string[]} entryIds
   */
  function effectiveNowFor(report, entryIds) {
    const ids = Array.isArray(entryIds) ? entryIds.filter((entryId) => typeof entryId === 'string' && entryId !== '') : []
    if (ids.length === 0) return true
    const rows = new Map()
    for (const plugin of Array.isArray(report?.plugins) ? report.plugins : []) {
      if (isRecord(plugin) && typeof plugin.entryId === 'string') rows.set(plugin.entryId, plugin)
    }
    for (const entryId of ids) {
      const row = rows.get(entryId)
      if (!isRecord(row) || row.pendingRestart !== false) return false
    }
    return true
  }

  /** Pre-write always-loaded footprint of one report row (null when unknown). */
  function footprintOf(report, entryId) {
    const plugins = Array.isArray(report?.plugins) ? report.plugins : []
    const row = plugins.find((plugin) => isRecord(plugin) && plugin.entryId === entryId)
    if (!isRecord(row)) return null
    const footprint = {
      alwaysLoadedTools: row.alwaysLoadedTools,
      deferredTools: row.deferredTools,
      alwaysLoadedChars: row.alwaysLoadedChars,
      alwaysLoadedTokens: row.alwaysLoadedTokens,
    }
    for (const value of Object.values(footprint)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
    }
    return footprint
  }

  /** Find one live entry by entry id. */
  function findEntry(entries, entryId) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entryIdOf(entry) === entryId) return entry
    }
    return null
  }

  /**
   * Protection guard against the live host row. Returns a readable reason, or
   * null when the entry may be toggled.
   */
  function guardEntry(entry) {
    const reason = protectReasonFor(entry)
    if (reason !== null) return reason
    if (isProtectedEntry(entry)) return '该插件受保护，禁止休眠或唤醒'
    if (isRecord(entry) && entry.protected === true) return '该插件受保护，禁止休眠或唤醒'
    if (isRecord(entry) && entry.canToggle === false) return '该插件当前不可切换'
    return null
  }

  /**
   * Resolve the patch write target and current bytes. Returns a contract error
   * response (status/code) when the file cannot be located or written.
   */
  async function prepareWrite(state) {
    const patchPath = typeof state.patchPath === 'string' && state.patchPath !== '' ? state.patchPath : ''
    if (patchPath === '' || patchStore === null) {
      return fail(503, 'PATCH_UNAVAILABLE', '找不到补丁文件 cordis.patch.yml，本次未修改任何配置', 'patchPath unavailable (empty path or no patch store)')
    }
    if (state.patchWritable !== true) {
      return fail(503, 'PATCH_UNAVAILABLE', '补丁文件不可写（可能没有写权限），本次未修改任何配置', 'patchPath: ' + patchPath)
    }
    let read
    try {
      read = await patchStore.readPatch(patchPath)
    } catch (error) {
      return fail(503, 'PATCH_UNAVAILABLE', '读取补丁文件失败，本次未修改任何配置', 'patchPath: ' + patchPath + '; ' + describeError(error))
    }
    if (isRecord(read) && read.errorCode === 'PATCH_INVALID_ENCODING') {
      return fail(
        409,
        'PATCH_BLOCKED',
        PATCH_INVALID_ENCODING_MESSAGE,
        'patchPath: ' + patchPath + '; errorCode: PATCH_INVALID_ENCODING',
      )
    }
    if (isRecord(read) && read.error) {
      return fail(503, 'PATCH_UNAVAILABLE', '读取补丁文件失败，本次未修改任何配置', 'patchPath: ' + patchPath + '; ' + String(read.error))
    }
    return {
      patchPath,
      content: isRecord(read) && typeof read.content === 'string' ? read.content : '',
      existedBefore: isRecord(read) && read.existed === true,
      rawBytes: isRecord(read) && read.rawBytes instanceof Uint8Array ? read.rawBytes : null,
    }
  }

  /** Base64 of the exact pre-write bytes, so the snapshot can restore byte-for-byte. */
  function previousBytesBase64Of(prepared) {
    if (!isRecord(prepared) || !(prepared.rawBytes instanceof Uint8Array)) return undefined
    return Buffer.from(prepared.rawBytes).toString('base64')
  }

  /** Map a blocked surgical edit to the 409 contract error. */
  function patchBlocked(edit, patchPath) {
    const message =
      isRecord(edit) && typeof edit.message === 'string' && edit.message !== ''
        ? edit.message
        : '补丁文件存在无法安全识别的行块（例如动态表达式），本次未修改任何配置'
    const facts = []
    if (typeof patchPath === 'string' && patchPath !== '') facts.push('patchPath: ' + patchPath)
    if (isRecord(edit) && typeof edit.blocked === 'string') facts.push('blocked: ' + edit.blocked)
    if (isRecord(edit) && typeof edit.entryId === 'string') facts.push('entryId: ' + edit.entryId)
    return fail(409, 'PATCH_BLOCKED', message, facts.length > 0 ? facts.join('; ') : 'blocked edit')
  }

  /** Render one technical fact of a PATCH_CONFLICT error (missing value -> null). */
  function conflictFact(value) {
    return value === undefined || value === null ? 'null' : String(value)
  }

  /**
   * Map a write-time PATCH_CONFLICT (the file changed between this handler's
   * read and writePatch's critical section) to the shared 409 contract error.
   * The technical facts come from the error raised by patchStore.writePatch.
   */
  function patchConflict(error, fallbackPatchPath) {
    const errorPatchPath =
      isRecord(error) && typeof error.patchPath === 'string' && error.patchPath !== '' ? error.patchPath : fallbackPatchPath
    const facts = [
      'patchPath: ' + errorPatchPath,
      'expectedExisted: ' + conflictFact(isRecord(error) ? error.expectedExisted : undefined),
      'currentExisted: ' + conflictFact(isRecord(error) ? error.currentExisted : undefined),
      'expectedHash: ' + conflictFact(isRecord(error) ? error.expectedHash : undefined),
      'currentHash: ' + conflictFact(isRecord(error) ? error.currentHash : undefined),
    ]
    if (isRecord(error) && error.lockTimeout === true) facts.push('lockTimeout: true')
    return fail(409, 'PATCH_CONFLICT', PATCH_CONFLICT_MESSAGE, facts.join('; '))
  }

  /** Validate the edited document; undefined when it is writable, else 409. */
  function validateEdit(content, patchPath) {
    try {
      validatePatchYaml(content)
      return undefined
    } catch (error) {
      const detail = (typeof patchPath === 'string' && patchPath !== '' ? 'patchPath: ' + patchPath + '; ' : '') + describeError(error)
      return fail(409, 'PATCH_BLOCKED', '补丁文件内容存在无法安全识别的写法（例如动态表达式），本次未修改任何配置', detail)
    }
  }

  /**
   * GET /api/plugin-slim/quick-check: compatibility facts only. No session
   * corpus, no source scan, no network. Sleeping and exempted plugins are not
   * counted as issues; rc-risk stays a warning until the 0.3 stable release.
   */
  async function handleQuickCheck() {
    try {
      const state = await collectQuickState()
      const counts = {
        bundleSkipped: 0,
        rowDenied: 0,
        loadFailed: 0,
        rcRisk: 0,
        exempted: 0,
      }
      const items = []
      const userProtected = new Set(state.userProtectedIds)
      const configuredDisabled = state.configuredDisabled instanceof Map ? state.configuredDisabled : new Map()
      const seenEntryIds = new Set()
      for (const entry of state.entries) {
        if (!isRecord(entry)) continue
        const entryId = entryIdOf(entry)
        if (entryId === '' || seenEntryIds.has(entryId)) continue
        seenEntryIds.add(entryId)
        if (userProtected.has(entryId)) continue
        if (entry.protected === true || isProtectedEntry(entry) || protectReasonFor(entry) !== null) continue
        const configured = configuredDisabled.get(entryId)
        const configuredEnabled =
          typeof configured === 'boolean'
            ? configured !== true
            : typeof entry.configuredEnabled === 'boolean'
              ? entry.configuredEnabled
              : entry.fromProfileDepsOnly === true
                ? true
                : entry.enabled !== false && entry.disabled !== true
        const compat = evaluatePluginCompatibility(
          { ...entry, configuredEnabled },
          state.runtimeVersion,
          state.exemptions,
        )
        switch (compat.status) {
          case 'bundle-skipped':
            counts.bundleSkipped += 1
            break
          case 'row-denied':
            counts.rowDenied += 1
            break
          case 'load-failed':
            counts.loadFailed += 1
            break
          case 'rc-risk':
            counts.rcRisk += 1
            break
          case 'exempted':
            counts.exempted += 1
            break
          default:
            break
        }
        if (!ISSUE_COMPAT_STATUSES.includes(compat.status)) continue
        items.push({
          entryId: entryIdOf(entry),
          name: nameOf(entry),
          version: typeof entry.version === 'string' ? entry.version : null,
          compatStatus: compat.status,
          layer: compat.layer,
          reason: compat.reason,
        })
      }
      items.sort((left, right) => {
        const leftRank = ISSUE_COMPAT_STATUSES.indexOf(left.compatStatus)
        const rightRank = ISSUE_COMPAT_STATUSES.indexOf(right.compatStatus)
        if (leftRank !== rightRank) return leftRank - rightRank
        return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
      })
      const anomalies = counts.bundleSkipped + counts.rowDenied + counts.loadFailed
      const issueCount = anomalies + counts.rcRisk
      const entriesDegraded = state.entriesReadFailed === true
      const severity = anomalies > 0 ? 'error' : counts.rcRisk > 0 || entriesDegraded ? 'warn' : 'ok'
      const runtimeLabel =
        typeof state.runtimeVersion === 'string' && state.runtimeVersion !== '' ? state.runtimeVersion : '运行时'
      const minorLabel = minorLabelOf(state.runtimeVersion) || '0.3'
      let headline
      if (anomalies > 0 && counts.rcRisk > 0) {
        headline =
          '发现 ' +
          anomalies +
          ' 个插件在当前 DSH ' +
          runtimeLabel +
          ' 异常，另有 ' +
          counts.rcRisk +
          ' 个在 ' +
          minorLabel +
          ' 正式版存在失效风险'
      } else if (anomalies > 0) {
        headline = '发现 ' + anomalies + ' 个插件在当前 DSH ' + runtimeLabel + ' 异常'
      } else if (counts.rcRisk > 0) {
        headline = '发现 ' + counts.rcRisk + ' 个插件在 ' + minorLabel + ' 正式版存在失效风险'
      } else if (entriesDegraded) {
        headline = '未能读取插件列表，快速自检结果不完整'
      } else {
        headline = '当前 DSH ' + runtimeLabel + ' 未发现插件兼容异常'
      }
      const responseDegraded = entriesDegraded || state.userProtectedReadFailed === true
      const includeWarnings =
        entriesDegraded || (Array.isArray(state.warnings) && state.warnings.length > 0)
      return ok({
        ok: true,
        selfVersion: SELF_VERSION,
        checkedAt: nowDate().toISOString(),
        runtimeVersion: state.runtimeVersion,
        issueCount,
        severity,
        counts,
        headline,
        items,
        ...(responseDegraded ? { degraded: true } : {}),
        ...(includeWarnings ? { warnings: state.warnings } : {}),
      })
    } catch (error) {
      return fail(500, 'QUICK_CHECK_FAILED', '快速自检失败，请稍后重试', describeError(error))
    }
  }

  /**
   * Resolve the package list of POST /check-releases. Omitted packages mean
   * every manageable installed plugin with a concrete version, plus 轻装's own
   * version so the self-update hint refreshes on the same on-demand request
   * (never at boot: this route is only reached by an explicit user click).
   * @param {unknown} payload @param {object[]} entries @param {string[]} warnings
   * @param {string[]} userProtectedIds
   * @returns {{ ok: true, packages: Array<{ name: string, version: string }> } | { ok: false, response: object }}
   */
  function releasePackagesOf(payload, entries, warnings, userProtectedIds) {
    const userProtected = new Set(Array.isArray(userProtectedIds) ? userProtectedIds : [])
    const byName = new Map()
    for (const entry of entries) {
      if (!isRecord(entry)) continue
      const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : entryIdOf(entry)
      if (name !== '') byName.set(name, entry)
      const entryId = entryIdOf(entry)
      if (entryId !== '') byName.set(entryId, entry)
    }
    const toPackage = (entry) => {
      if (!isRecord(entry)) return null
      const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : entryIdOf(entry)
      const version = typeof entry.version === 'string' ? entry.version : ''
      if (name === '' || version === '') return null
      return { name, version }
    }
    const withSelfPackage = (packages) => {
      if (SELF_VERSION === null) return packages
      const alreadyListed = packages.some(
        (item) => item.name === SELF_PACKAGE_NAME && item.version === SELF_VERSION,
      )
      if (!alreadyListed) packages.push({ name: SELF_PACKAGE_NAME, version: SELF_VERSION })
      return packages
    }
    if (payload === undefined || payload === null) {
      const packages = []
      for (const entry of entries) {
        if (!isRecord(entry) || entry.protected === true || userProtected.has(entryIdOf(entry)) || installationBundleOf(entry)) continue
        const item = toPackage(entry)
        if (item !== null) packages.push(item)
      }
      return { ok: true, packages: withSelfPackage(packages) }
    }
    if (!isRecord(payload)) {
      return { ok: false, response: fail(400, 'INVALID_INPUT', '请求体必须是 JSON 对象') }
    }
    if (payload.packages === undefined) {
      const packages = []
      for (const entry of entries) {
        if (!isRecord(entry) || entry.protected === true || userProtected.has(entryIdOf(entry)) || installationBundleOf(entry)) continue
        const item = toPackage(entry)
        if (item !== null) packages.push(item)
      }
      return { ok: true, packages: withSelfPackage(packages) }
    }
    if (!Array.isArray(payload.packages) || payload.packages.some((value) => typeof value !== 'string' || value.trim() === '')) {
      return { ok: false, response: fail(400, 'INVALID_INPUT', 'packages 必须是非空字符串数组') }
    }
    const packages = []
    const addSelfPackage = () => {
      if (SELF_VERSION === null) return false
      if (!packages.some((item) => item.name === SELF_PACKAGE_NAME && item.version === SELF_VERSION)) {
        packages.push({ name: SELF_PACKAGE_NAME, version: SELF_VERSION })
      }
      return true
    }
    for (const raw of payload.packages) {
      const value = raw.trim()
      if (/^(?:file|link):/i.test(value)) continue
      if (value === SELF_PACKAGE_NAME || value === 'plugin-slim') {
        if (!addSelfPackage()) warnings.push('无法确定轻装自身版本，已跳过发布日期核对')
        continue
      }
      const at = value.lastIndexOf('@')
      if (at > 0) {
        const pkgName = value.slice(0, at)
        const pkgVersion = value.slice(at + 1)
        if (pkgName === SELF_PACKAGE_NAME) {
          if (/^(?:file|link):/i.test(pkgVersion)) {
            if (!addSelfPackage()) warnings.push('无法确定轻装自身版本，已跳过发布日期核对')
          } else {
            packages.push({ name: pkgName, version: pkgVersion })
          }
          continue
        }
        const installed = byName.get(pkgName)
        if (installed === undefined) {
          warnings.push('未找到已安装插件：' + pkgName + '，已跳过发布日期核对')
          continue
        }
        packages.push({ name: pkgName, version: pkgVersion })
        continue
      }
      const entry = byName.get(value)
      const item = toPackage(entry)
      if (item === null) {
        warnings.push('未找到已安装插件：' + value + '，已跳过发布日期核对')
        continue
      }
      packages.push(item)
    }
    return { ok: true, packages }
  }

  /**
   * POST /api/plugin-slim/check-releases: on-demand npm publication dates,
   * persisted in `<dataRoot>/release-cache.json`, then the latest full report.
   */
  async function handleCheckReleases(payload) {
    try {
      const body = payload === undefined || payload === null ? undefined : payload
      if (body !== undefined && !isRecord(body)) {
        return fail(400, 'INVALID_INPUT', '请求体必须是 JSON 对象')
      }
      if (body !== undefined && body.force !== undefined && typeof body.force !== 'boolean') {
        return fail(400, 'INVALID_INPUT', 'force 必须是布尔值')
      }
      if (body !== undefined && body.lightweight !== undefined && typeof body.lightweight !== 'boolean') {
        return fail(400, 'INVALID_INPUT', 'lightweight 必须是布尔值')
      }
      const writeIntensityParsed = parseWriteIntensity(body)
      if (writeIntensityParsed.ok !== true) {
        return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
      }
      const writeIntensity = writeIntensityParsed.intensity
      const lightweight = body?.lightweight === true
      const quick = await collectQuickState()
      const warnings = Array.isArray(quick.warnings) ? [...quick.warnings] : []
      const quickDegraded = quick.entriesReadFailed === true
      const selection = releasePackagesOf(body, quick.entries, warnings, quick.userProtectedIds)
      if (selection.ok !== true) return selection.response
      let cacheDir = ''
      if (typeof host.dataRoot === 'function') {
        try {
          const value = await host.dataRoot()
          if (typeof value === 'string') cacheDir = value
        } catch {
          cacheDir = ''
        }
      }
      const fetched = await fetchReleaseDates({
        packages: selection.packages,
        cacheDir,
        fetchImpl,
        now: nowDate(),
        runtimeVersion: quick.runtimeVersion,
        force: body?.force === true,
        ...(typeof options.releaseTimeoutMs === 'number' ? { timeoutMs: options.releaseTimeoutMs } : {}),
      })
      invalidateReportInFlight()
      if (lightweight) {
        // Lightweight path: never call collectState(), listTools(),
        // sessionEvents(), analyzeOverlaps() or buildReport(). Only the self
          // package's release metadata and the shared selfUpdate computation run.
        const selfUpdate = buildSelfUpdate({
          releaseCache: fetched.cache,
          runtimeVersion: quick.runtimeVersion,
          profileName: resolveProfileName(),
          canDirectUpgrade: hostSupportsDirectUpgrade(),
          installedVersion: selfInstalledVersionOf(quick.entries),
        })
        return ok({
          ok: true,
          lightweight: true,
          checkedAt: fetched.checkedAt,
          resolvedCount: fetched.resolvedCount,
          cachedCount: fetched.cachedCount,
          failedCount: fetched.failedCount,
          failedPackages: Array.isArray(fetched.failedPackages) ? fetched.failedPackages : [],
          warnings: mergeWarningLists(warnings, fetched.warnings),
          ...(quickDegraded ? { degraded: true } : {}),
          selfUpdate,
        })
      }
      const state = await collectState({ scanIntensity: writeIntensity })
      const report = await buildReport(state, { releaseCache: fetched.cache, scanIntensity: writeIntensity })
      return ok({
        ok: true,
        checkedAt: fetched.checkedAt,
        resolvedCount: fetched.resolvedCount,
        cachedCount: fetched.cachedCount,
        failedCount: fetched.failedCount,
        failedPackages: Array.isArray(fetched.failedPackages) ? fetched.failedPackages : [],
        warnings: mergeWarningLists(warnings, fetched.warnings),
        ...(quickDegraded ? { degraded: true } : {}),
        report,
      })
    } catch (error) {
      return fail(500, 'RELEASE_CHECK_FAILED', '核对 npm 发布日期失败，请稍后重试', describeError(error))
    }
  }

  /**
   * POST /api/plugin-slim/user-protect.
   *
   * Modes:
   * - update (default): `{ entryIds, protected }` or `{ entryId, protected }`;
   * - replace: `{ entryIds, mode: 'replace' }` (an empty array clears the list).
   *
   * The live host list is the authority for "does this entry exist" and for the
   * system-core guard. Removing ids is deliberately allowed to clean up stale
   * entries of uninstalled plugins.
   */
  async function handleUserProtectUnlocked(payload) {
    let persisted = false
    try {
      if (!isRecord(payload)) return fail(400, 'INVALID_INPUT', '请求体必须是 JSON 对象')
      const writeIntensityParsed = parseWriteIntensity(payload)
      if (writeIntensityParsed.ok !== true) {
        return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
      }
      const writeIntensity = writeIntensityParsed.intensity
      const mode = payload.mode === undefined ? 'update' : payload.mode
      if (mode !== 'update' && mode !== 'replace') {
        return fail(400, 'INVALID_INPUT', "mode 只支持 'update' 或 'replace'")
      }

      let requested
      let protectValue = null
      if (mode === 'replace') {
        requested = normalizedRequestIds(payload.entryIds)
        if (requested === null) return fail(400, 'INVALID_INPUT', 'entryIds 必须是非空字符串数组')
      } else {
        if (payload.entryIds !== undefined) {
          requested = normalizedRequestIds(payload.entryIds)
          if (requested === null || requested.length === 0) {
            return fail(400, 'INVALID_INPUT', 'entryIds 必须是非空字符串数组')
          }
        } else if (typeof payload.entryId === 'string' && payload.entryId.trim() !== '') {
          requested = [payload.entryId.trim()]
        } else {
          return fail(400, 'INVALID_INPUT', '缺少非空字符串 entryId 或 entryIds')
        }
        if (typeof payload.protected !== 'boolean') {
          return fail(400, 'INVALID_INPUT', 'protected 必须是布尔值')
        }
        protectValue = payload.protected
      }
      if (requested.length > MAX_USER_PROTECTED) {
        return fail(400, 'INVALID_INPUT', '保护名单最多 ' + MAX_USER_PROTECTED + ' 个插件')
      }

      let current
      let currentSet
      // A replace overwrites the whole list, so it is the one write allowed when
      // the stored list is unreadable/corrupt: it is the in-panel recovery path
      // (otherwise every write would stay fail-closed until a manual file edit).
      let forceRewrite = false
      // Existence and system-core checks run against the live host list, never
      // against a list supplied by the browser.
      if (mode === 'replace' || protectValue === true) {
        const quick = await collectQuickState()
        if (quick.entriesReadFailed === true) return entriesDegradedResponse(quick)
        if (quick.userProtectedReadFailed === true) {
          if (mode !== 'replace') return userProtectedUnavailableResponse(quick.userProtectedError)
          forceRewrite = true
        }
        current = forceRewrite ? [] : quick.userProtectedIds
        currentSet = new Set(current)
        for (const entryId of requested) {
          const entry = findEntry(quick.entries, entryId)
          if (entry === null) {
            // A stale id already in the list may be removed/kept without a
            // current host row; a genuinely new id must exist.
            if (mode === 'replace' && currentSet.has(entryId)) continue
            return fail(404, 'ENTRY_NOT_FOUND', '未找到插件：' + entryId)
          }
          const guard = guardEntry(entry)
          if (guard !== null) return fail(403, 'PROTECTED_ENTRY', guard)
        }
      } else {
        const currentResult = await readUserProtectedStrict()
        if (currentResult.ok !== true) return userProtectedUnavailableResponse(currentResult.error)
        current = currentResult.ids
        currentSet = new Set(current)
      }

      const nextSet = new Set(current)
      if (mode === 'replace') {
        nextSet.clear()
        for (const entryId of requested) nextSet.add(entryId)
      } else if (protectValue === true) {
        for (const entryId of requested) nextSet.add(entryId)
      } else {
        for (const entryId of requested) nextSet.delete(entryId)
      }
      if (nextSet.size > MAX_USER_PROTECTED) {
        return fail(400, 'INVALID_INPUT', '保护名单最多 ' + MAX_USER_PROTECTED + ' 个插件')
      }
      const next = normalizeUserProtectedIds(nextSet)
      const changed =
        forceRewrite ||
        current.length !== next.length ||
        current.some((entryId, index) => entryId !== next[index])
      if (changed) {
        invalidateReportInFlight()
        persisted = true
        const written = await persistUserProtectedIds(next)
        if (written !== true) {
          return fail(500, 'USER_PROTECT_WRITE_FAILED', '保存保护名单失败，本次未修改任何配置')
        }
        invalidateReportInFlight()
      }

      let state
      try {
        state = await collectState({ scanIntensity: writeIntensity })
      } catch (error) {
        return fail(
          500,
          'USER_PROTECT_REPORT_FAILED',
          '保护名单已保存，但刷新体检报告失败，请点击「重新体检」确认最新状态',
          describeError(error),
        )
      }
      const report = await buildReport(state, { scanIntensity: writeIntensity })
      const message =
        mode === 'replace'
          ? '保护名单已更新，共 ' + next.length + ' 个插件'
          : protectValue === true
            ? '已保护 ' + requested.length + ' 个插件，后续体检与快检将自动跳过'
            : '已取消保护 ' + requested.length + ' 个插件'
      return ok({
        ok: true,
        mode,
        protected: mode === 'update' ? protectValue : null,
        entryIds: normalizeUserProtectedIds(requested),
        userProtectedIds: next,
        changed,
        message,
        report,
      })
    } catch (error) {
      if (persisted) {
        return fail(
          500,
          'USER_PROTECT_REPORT_FAILED',
          '保护名单已保存，但刷新体检报告失败，请点击「重新体检」确认最新状态',
          describeError(error),
        )
      }
      return fail(500, 'USER_PROTECT_WRITE_FAILED', '保存保护名单失败，本次未修改任何配置', describeError(error))
    }
  }

  /** Serialized entry point of the user-protect mutation. */
  async function handleUserProtect(payload) {
    return withUserProtectLock(() => handleUserProtectUnlocked(payload))
  }

  /** Parse and validate the optional `intensity` query parameter of GET /report. */
  function parseReportIntensity(payload) {
    const raw = isRecord(payload) ? payload.intensity : undefined
    if (raw === undefined || raw === null) return { ok: true, intensity: 'standard' }
    if (typeof raw !== 'string') return { ok: false }
    const trimmed = raw.trim()
    if (trimmed === '') return { ok: true, intensity: 'standard' }
    const lower = trimmed.toLowerCase()
    if (!Object.hasOwn(SCAN_INTENSITY_TIERS, lower)) return { ok: false }
    return { ok: true, intensity: lower }
  }

  /**
   * Optional `intensity` for write endpoints (task 21 P2-5): the panel sends its
   * current slider tier so the returned report matches it. Missing/blank falls
   * back to 'standard' (backward compatible); invalid values are rejected
   * before any write work happens.
   */
  function parseWriteIntensity(payload) {
    return parseReportIntensity(payload)
  }

  /** GET /api/plugin-slim/report?intensity=light|standard|plus|deep|ultra|max */
  async function handleReport(payload) {
    const parsed = parseReportIntensity(payload)
    if (parsed.ok !== true) {
      return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
    }
    const scanIntensity = parsed.intensity
    const existing = reportInFlight.get(scanIntensity)
    if (existing !== undefined) return existing
    const task = (async () => {
      const state = await collectState({ scanIntensity })
      return ok(await buildReport(state, { scanIntensity }))
    })()
    reportInFlight.set(scanIntensity, task)
    try {
      return await task
    } finally {
      if (reportInFlight.get(scanIntensity) === task) reportInFlight.delete(scanIntensity)
    }
  }

  /**
   * POST /api/plugin-slim/deep-scan (task 9 / task 21): scan one live entry
   * (`{ entryId }`) or a batch (`{ entryIds }`, 1..30 after dedupe) with the
   * deep (or max) budget. It never writes cordis.patch.yml or creates snapshots
   * (only reads current patch/snapshot state via collectState() to build the
   * full report), and never requires patchWritable - a read-only config still
   * allows the scan. A single-instance single-flight lock rejects a concurrent
   * request with 409 DEEP_SCAN_BUSY and is always released in the finally block.
   */
  async function handleDeepScan(payload) {
    if (!isRecord(payload)) return fail(400, 'INVALID_INPUT', '请求体必须是 JSON 对象')
    const hasEntryId = payload.entryId !== undefined
    const hasEntryIds = payload.entryIds !== undefined
    if (hasEntryId && hasEntryIds) {
      return fail(400, 'INVALID_INPUT', 'entryId 与 entryIds 不能同时提供')
    }
    let entryIds
    let single = false
    if (hasEntryIds) {
      if (!Array.isArray(payload.entryIds) || payload.entryIds.length === 0) {
        return fail(400, 'INVALID_INPUT', 'entryIds 必须是非空字符串数组（1-' + MAX_DEEP_SCAN_BATCH + ' 个）')
      }
      const unique = []
      const seen = new Set()
      for (const value of payload.entryIds) {
        if (typeof value !== 'string' || value.trim() === '') {
          return fail(400, 'INVALID_INPUT', 'entryIds 必须是非空字符串数组（1-' + MAX_DEEP_SCAN_BATCH + ' 个）')
        }
        const id = value.trim()
        if (seen.has(id)) continue
        seen.add(id)
        unique.push(id)
      }
      if (unique.length > MAX_DEEP_SCAN_BATCH) {
        return fail(400, 'INVALID_INPUT', '单次最多深度扫描 ' + MAX_DEEP_SCAN_BATCH + ' 个插件')
      }
      entryIds = unique
    } else {
      const entryId = typeof payload.entryId === 'string' ? payload.entryId.trim() : ''
      if (entryId === '') return fail(400, 'INVALID_INPUT', '缺少非空字符串 entryId')
      entryIds = [entryId]
      single = true
    }
    let deepScanIntensity = 'deep'
    const rawIntensity = payload.intensity
    if (rawIntensity !== undefined && rawIntensity !== null) {
      if (typeof rawIntensity !== 'string') {
        return fail(400, 'INVALID_INPUT', "intensity 只支持 'deep' 或 'max'")
      }
      const trimmed = rawIntensity.trim()
      if (trimmed !== '') {
        const lower = trimmed.toLowerCase()
        if (!DEEP_SCAN_INTENSITIES.has(lower)) {
          return fail(400, 'INVALID_INPUT', "intensity 只支持 'deep' 或 'max'")
        }
        deepScanIntensity = lower
      }
    }
    // Optional main-report tier (task 21 follow-up): the panel sends its current
    // slider tier so the returned report stays consistent with the UI, while the
    // targeted deep-scan tier above stays independent. Omitted -> standard (the
    // audited P1-4 contract: an explicit intensity alone never upgrades the main
    // report or the session scan).
    let mainIntensity = 'standard'
    if (payload.mainIntensity !== undefined && payload.mainIntensity !== null) {
      if (typeof payload.mainIntensity !== 'string') {
        return fail(400, 'INVALID_INPUT', invalidIntensityMessage('mainIntensity'))
      }
      const trimmedMain = payload.mainIntensity.trim()
      if (trimmedMain !== '') {
        const lowerMain = trimmedMain.toLowerCase()
        if (!Object.hasOwn(SCAN_INTENSITY_TIERS, lowerMain)) {
          return fail(400, 'INVALID_INPUT', invalidIntensityMessage('mainIntensity'))
        }
        mainIntensity = lowerMain
      }
    }
    // The safety lock is checked before taking the single-flight slot: a
    // protected plugin must be skipped without any scan work.
    const protectedLookup = await readUserProtectedLocked()
    if (protectedLookup.ok !== true) {
      return userProtectedUnavailableResponse(protectedLookup.error)
    }
    const protectedIds = protectedLookup.ids
    if (entryIds.some((entryId) => protectedIds.includes(entryId))) {
      return fail(409, 'USER_PROTECTED_ENTRY', USER_PROTECTED_SCAN_MESSAGE)
    }
    if (deepScanInFlight === true) {
      return fail(409, 'DEEP_SCAN_BUSY', '当前已有插件正在深度扫描，请等待完成后再试')
    }
    deepScanInFlight = true
    invalidateReportInFlight()
    try {
      // Keep the main tier independent from the targeted deep-scan tier: the
      // default main tier is standard (300 sessions, standard scan for
      // unrelated plugins) while ONLY the targeted entryIds are elevated to
      // deepScanIntensity ('deep' or 'max') (task 21 P1-4). Callers may opt into
      // their own main tier via mainIntensity so the returned report matches
      // the panel's current slider; target budgets are at least the deep tier
      // and never narrower than that main tier (ultra/max keep their budget).
      // Live authority: every entry must exist in host.listEntries() right now.
      const state = await collectState({ scanIntensity: mainIntensity })
      if (entriesUnavailable(state)) return entriesDegradedResponse(state)
      if (state.userProtectedReadFailed === true) {
        return userProtectedUnavailableResponse(state.userProtectedError)
      }
      for (const entryId of entryIds) {
        const entry = findEntry(state.entries, entryId)
        if (entry === null) return fail(404, 'ENTRY_NOT_FOUND', '未找到插件：' + entryId)
        if (protectedIds.includes(entryId) || state.userProtectedIds.includes(entryId)) {
          return fail(409, 'USER_PROTECTED_ENTRY', USER_PROTECTED_SCAN_MESSAGE)
        }
      }
      const report = await buildReport(state, {
        deepScanEntryIds: entryIds,
        scanIntensity: mainIntensity,
        deepScanIntensity,
      })
      const results = entryIds.map((entryId) => {
        const entry = findEntry(state.entries, entryId)
        const targetPlugin = Array.isArray(report.plugins)
          ? report.plugins.find((plugin) => isRecord(plugin) && plugin.entryId === entryId)
          : undefined
        const row = isRecord(targetPlugin) ? targetPlugin : null
        return {
          entryId,
          name: entry === null ? entryId : nameOf(entry),
          scanMode: 'deep',
          // Contract: scanComplete is targetPlugin.scanIncomplete !== true.
          scanComplete: row === null || row.scanIncomplete !== true,
          scanTruncated: row !== null && row.scanTruncated === true,
          scanReadFailed: row !== null && row.scanReadFailed === true,
          scanReason: row !== null && typeof row.scanReason === 'string' ? row.scanReason : null,
          status: row !== null && typeof row.status === 'string' ? row.status : null,
        }
      })
      const completedCount = results.filter((row) => row.scanComplete === true).length
      const truncatedCount = results.filter((row) => row.scanTruncated === true).length
      const failedCount = results.filter((row) => row.scanReadFailed === true).length
      const unified = {
        entryIds,
        results,
        completedCount,
        truncatedCount,
        failedCount,
        report,
      }
      if (single) {
        const first = results[0]
        return ok({
          ok: true,
          entryId: first.entryId,
          name: first.name,
          scanMode: first.scanMode,
          scanComplete: first.scanComplete,
          scanTruncated: first.scanTruncated,
          scanReadFailed: first.scanReadFailed,
          scanReason: first.scanReason,
          status: first.status,
          ...unified,
        })
      }
      return ok({ ok: true, ...unified })
    } finally {
      deepScanInFlight = false
    }
  }

  /** POST /api/plugin-slim/toggle */
  async function handleToggle(payload) {
    return withUserProtectLock(() => handleToggleLocked(payload))
  }

  async function handleToggleLocked(payload) {
    if (!isRecord(payload)) return fail(400, 'INVALID_INPUT', '请求体必须是 JSON 对象')
    const entryId = typeof payload.entryId === 'string' ? payload.entryId.trim() : ''
    if (entryId === '') return fail(400, 'INVALID_INPUT', '缺少非空字符串 entryId')
    if (typeof payload.disabled !== 'boolean') return fail(400, 'INVALID_INPUT', 'disabled 必须是布尔值')
    const writeIntensityParsed = parseWriteIntensity(payload)
    if (writeIntensityParsed.ok !== true) {
      return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
    }
    const writeIntensity = writeIntensityParsed.intensity

    // Live authority: never trust the client's view of a plugin.
    invalidateReportInFlight()
    const state = await collectState({ scanIntensity: writeIntensity })
    if (entriesUnavailable(state)) return entriesDegradedResponse(state)
    if (state.userProtectedReadFailed === true) {
      return userProtectedUnavailableResponse(state.userProtectedError)
    }
    const entry = findEntry(state.entries, entryId)
    if (entry === null) return fail(404, 'ENTRY_NOT_FOUND', '未找到插件：' + entryId)
    const guard = guardEntry(entry)
    if (guard !== null) return fail(403, 'PROTECTED_ENTRY', guard)
    if (state.userProtectedIds.includes(entryId)) {
      return fail(403, 'USER_PROTECTED_ENTRY', USER_PROTECTED_TOGGLE_MESSAGE)
    }

    const prepared = await prepareWrite(state)
    if (isRecord(prepared) && typeof prepared.status === 'number') return prepared

    const disabled = payload.disabled
    // P1-3: the patch row is the pre-write truth. When it already disagrees with
    // the runtime state and this write moves the config back to that same runtime
    // state, the user is cancelling a pending toggle, not sleeping/waking.
    const hadConfiguredState = state.configuredDisabled.has(entryId)
    // Task 21 P1-8a: an unloaded (fromProfileDepsOnly) row is disabled at runtime
    // yet enabled in config, so sleeping it must record previousDisabled=false
    // to keep safe revert-changes able to restore it.
    const previousConfiguredDisabled = hadConfiguredState
      ? state.configuredDisabled.get(entryId)
      : typeof entry.configuredEnabled === 'boolean'
        ? !entry.configuredEnabled
        : entry.fromProfileDepsOnly === true
          ? false
          : entry.enabled !== true
    const cancellingPending =
      hadConfiguredState &&
      previousConfiguredDisabled === entry.enabled &&
      disabled !== previousConfiguredDisabled &&
      disabled === (entry.enabled !== true)
    const edit = editPatchContent(prepared.content, [{ entryId, disabled }])
    if (edit.ok !== true) return patchBlocked(edit, prepared.patchPath)
    const invalid = validateEdit(edit.content, prepared.patchPath)
    if (invalid !== undefined) return invalid
    const cancelledPending = edit.changed === true && cancellingPending
    const appliedRow = Array.isArray(edit.applied)
      ? edit.applied.find((row) => isRecord(row) && row.entryId === entryId)
      : undefined

    let snapshotId = null
    if (edit.changed === true) {
      // Remember the pre-write facts: the sleeping plugin's footprint (its card
      // can still show a size after a restart) and the exact previous `disabled`
      // value used by the safe revert-changes undo.
      const preReport = await buildReport(state)
      const preSleepFootprint = disabled === true ? footprintOf(preReport, entryId) : null
      try {
        snapshotId = await patchStore.writePatch({
          patchPath: prepared.patchPath,
          nextContent: edit.content,
          previousContent: prepared.content,
          previousBytesBase64: previousBytesBase64Of(prepared),
          existedBefore: prepared.existedBefore,
          // Concurrency baseline: writePatch re-reads inside its critical section
          // and refuses to overwrite bytes that changed after this handler read them.
          expectedExisted: prepared.existedBefore,
          expectedContentHash: prepared.existedBefore ? hashContent(prepared.content) : null,
          changes: [
            {
              entryId,
              name: nameOf(entry),
              disabled,
              changed: true,
              createdRow: isRecord(appliedRow) && appliedRow.added === true,
              insertedDisabled: isRecord(appliedRow) && appliedRow.insertedDisabled === true,
              // Prefer the pre-write patch state: without HMR an earlier write
              // is not visible in entry.enabled yet, so a sleep -> wake pair
              // would otherwise record a stale runtime value and make the later
              // revert-changes target drift.
              previousDisabled: previousConfiguredDisabled,
              ...(preSleepFootprint === null ? {} : { preSleepFootprint }),
            },
          ],
          summary:
            (cancelledPending ? (disabled ? '取消待唤醒 ' : '取消待休眠 ') : disabled ? '休眠 ' : '唤醒 ') + nameOf(entry),
          now: nowDate(),
        })
      } catch (error) {
        if (isRecord(error) && error.code === 'PATCH_INVALID_ENCODING') {
          return fail(
            409,
            'PATCH_BLOCKED',
            PATCH_INVALID_ENCODING_MESSAGE,
            'patchPath: ' + prepared.patchPath + '; errorCode: PATCH_INVALID_ENCODING',
          )
        }
        if (isRecord(error) && error.code === 'PATCH_CONFLICT') return patchConflict(error, prepared.patchPath)
        return fail(500, 'PATCH_WRITE_FAILED', '写入补丁失败，本次未修改任何配置', 'patchPath: ' + prepared.patchPath + '; ' + describeError(error))
      }
      invalidateReportInFlight()
    }

    const nextState = await collectState({ scanIntensity: writeIntensity })
    if (edit.changed === true) await recheckPatchWritable(nextState, prepared.patchPath)
    const report = await buildReport(nextState, { scanIntensity: writeIntensity })
    const effectiveNow = effectiveNowFor(report, [entryId])
    return ok({
      ok: true,
      snapshotId,
      applied: { entryId, name: nameOf(entry), disabled, cancelledPending },
      changed: edit.changed === true,
      effectiveNow,
      hotReloadHint:
        cancelledPending && effectiveNow === true ? HINT_CANCELLED_PENDING : writeHint(edit.changed === true, effectiveNow),
      report,
    })
  }

  /** POST /api/plugin-slim/sleep-idle */
  async function handleSleepIdle(payload) {
    return withUserProtectLock(() => handleSleepIdleLocked(payload))
  }

  async function handleSleepIdleLocked(payload) {
    if (!isRecord(payload) || !Array.isArray(payload.entryIds) || payload.entryIds.length === 0) {
      return fail(400, 'INVALID_INPUT', 'entryIds 必须是非空字符串数组')
    }
    const entryIds = []
    const seen = new Set()
    for (const value of payload.entryIds) {
      if (typeof value !== 'string' || value.trim() === '') {
        return fail(400, 'INVALID_INPUT', 'entryIds 必须是非空字符串数组')
      }
      const entryId = value.trim()
      if (seen.has(entryId)) continue
      seen.add(entryId)
      entryIds.push(entryId)
    }
    const writeIntensityParsed = parseWriteIntensity(payload)
    if (writeIntensityParsed.ok !== true) {
      return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
    }
    const writeIntensity = writeIntensityParsed.intensity

    // Validate every entry against the live host state before any write:
    // one protected/missing entry rejects the whole batch (no partial write).
    invalidateReportInFlight()
    const state = await collectState({ scanIntensity: writeIntensity })
    if (entriesUnavailable(state)) return entriesDegradedResponse(state)
    if (state.userProtectedReadFailed === true) {
      return userProtectedUnavailableResponse(state.userProtectedError)
    }
    const targets = []
    const userProtected = new Set(state.userProtectedIds)
    for (const entryId of entryIds) {
      const entry = findEntry(state.entries, entryId)
      if (entry === null) return fail(404, 'ENTRY_NOT_FOUND', '未找到插件：' + entryId + '（整批未写入）')
      const guard = guardEntry(entry)
      if (guard !== null) return fail(403, 'PROTECTED_ENTRY', guard + '（整批未写入）')
      if (userProtected.has(entryId)) {
        return fail(403, 'USER_PROTECTED_ENTRY', USER_PROTECTED_TOGGLE_MESSAGE)
      }
      targets.push(entry)
    }

    const prepared = await prepareWrite(state)
    if (isRecord(prepared) && typeof prepared.status === 'number') return prepared

    const changes = targets.map((entry) => ({ entryId: entryIdOf(entry), disabled: true }))
    const edit = editPatchContent(prepared.content, changes)
    if (edit.ok !== true) return patchBlocked(edit, prepared.patchPath)
    const invalid = validateEdit(edit.content, prepared.patchPath)
    if (invalid !== undefined) return invalid

    const appliedRows = Array.isArray(edit.applied) ? edit.applied : []
    const appliedByEntry = new Map()
    for (const row of appliedRows) {
      if (isRecord(row) && typeof row.entryId === 'string') appliedByEntry.set(row.entryId, row)
    }
    const changedIds = new Set(appliedRows.filter((row) => isRecord(row) && row.changed === true).map((row) => row.entryId))
    const changedTargets = targets.filter((entry) => changedIds.has(entryIdOf(entry)))

    let snapshotId = null
    if (edit.changed === true) {
      // One pre-write report for the whole batch: every footprint and every
      // previous `disabled` value describes the state before this write.
      const preReport = await buildReport(state)
      try {
        snapshotId = await patchStore.writePatch({
          patchPath: prepared.patchPath,
          nextContent: edit.content,
          previousContent: prepared.content,
          previousBytesBase64: previousBytesBase64Of(prepared),
          existedBefore: prepared.existedBefore,
          // Concurrency baseline: one atomic batch write only over the bytes this
          // handler validated, even though buildReport() widened the window.
          expectedExisted: prepared.existedBefore,
          expectedContentHash: prepared.existedBefore ? hashContent(prepared.content) : null,
          changes: changedTargets.map((entry) => {
            const targetId = entryIdOf(entry)
            const preSleepFootprint = footprintOf(preReport, targetId)
            const appliedRow = appliedByEntry.get(targetId)
            return {
              entryId: targetId,
              name: nameOf(entry),
              disabled: true,
              changed: true,
              createdRow: isRecord(appliedRow) && appliedRow.added === true,
              insertedDisabled: isRecord(appliedRow) && appliedRow.insertedDisabled === true,
              // Same rule as toggle: the patch file is the pre-write truth when
              // it declares this row's state.
              previousDisabled: state.configuredDisabled.has(targetId)
                ? state.configuredDisabled.get(targetId)
                : typeof entry.configuredEnabled === 'boolean'
                  ? !entry.configuredEnabled
                  : entry.fromProfileDepsOnly === true
                    ? false
                    : entry.enabled !== true,
              ...(preSleepFootprint === null ? {} : { preSleepFootprint }),
            }
          }),
          summary: '批量休眠 ' + changedTargets.length + ' 个插件',
          now: nowDate(),
        })
      } catch (error) {
        if (isRecord(error) && error.code === 'PATCH_INVALID_ENCODING') {
          return fail(
            409,
            'PATCH_BLOCKED',
            PATCH_INVALID_ENCODING_MESSAGE,
            'patchPath: ' + prepared.patchPath + '; errorCode: PATCH_INVALID_ENCODING',
          )
        }
        if (isRecord(error) && error.code === 'PATCH_CONFLICT') return patchConflict(error, prepared.patchPath)
        return fail(500, 'PATCH_WRITE_FAILED', '写入补丁失败，本次未修改任何配置', 'patchPath: ' + prepared.patchPath + '; ' + describeError(error))
      }
      invalidateReportInFlight()
    }

    const nextState = await collectState({ scanIntensity: writeIntensity })
    if (edit.changed === true) await recheckPatchWritable(nextState, prepared.patchPath)
    const report = await buildReport(nextState, { scanIntensity: writeIntensity })
    const effectiveNow = effectiveNowFor(
      report,
      changedTargets.map((entry) => entryIdOf(entry)),
    )
    return ok({
      ok: true,
      snapshotId,
      count: changedTargets.length,
      applied: changedTargets.map((entry) => ({ entryId: entryIdOf(entry), name: nameOf(entry), disabled: true })),
      changed: edit.changed === true,
      effectiveNow,
      hotReloadHint: writeHint(edit.changed === true, effectiveNow),
      report,
    })
  }

  /** Empty-undo response: there is no pending snapshot to restore. */
  function undoNothing(report, mode = 'exact') {
    return {
      ok: true,
      restored: false,
      alreadyRestored: false,
      snapshotId: null,
      mode,
      message: '当前没有可撤销的操作快照',
      effectiveNow: true,
      hotReloadHint: HINT_NOTHING_TO_UNDO,
      report,
    }
  }

  /**
   * Resolve the snapshot an exact undo would target without touching any file.
   * Compatibility: a minimal patchStore without getSnapshot/latestSnapshot
   * returns null, so the read-only pre-check is skipped.
   * @param {string | undefined} snapshotId
   * @returns {Promise<object | null>}
   */
  async function resolveUndoSnapshotForWritability(snapshotId) {
    if (patchStore === null) return null
    const patchPath = currentPatchPathValue()
    try {
      if (snapshotId !== undefined) {
        if (typeof patchStore.getSnapshot !== 'function') return null
        const snapshot = await patchStore.getSnapshot(snapshotId)
        return isRecord(snapshot) ? snapshot : null
      }
      if (typeof patchStore.latestSnapshot !== 'function') return null
      const snapshot = await patchStore.latestSnapshot({ patchPath })
      return isRecord(snapshot) ? snapshot : null
    } catch {
      return null
    }
  }

  /** Whether a snapshot belongs to the active patch file (unknown paths -> allow). */
  function snapshotMatchesCurrentPatch(snapshot, currentPatchPath) {
    const snapshotPatchPath =
      isRecord(snapshot) && typeof snapshot.patchPath === 'string' && snapshot.patchPath !== ''
        ? snapshot.patchPath
        : ''
    if (snapshotPatchPath === '' || typeof currentPatchPath !== 'string' || currentPatchPath === '') return true
    return samePatchPathValue(snapshotPatchPath, currentPatchPath)
  }

  /** 409 response for an explicit snapshot from another profile/patch file. */
  function crossProfileSnapshotResponse(snapshot, snapshotId) {
    const patchPath = isRecord(snapshot) && typeof snapshot.patchPath === 'string' ? snapshot.patchPath : ''
    return fail(
      409,
      'PATCH_BLOCKED',
      CROSS_PROFILE_SNAPSHOT_MESSAGE,
      'snapshotId: ' +
        String(snapshotId ?? (isRecord(snapshot) && snapshot.id !== undefined ? snapshot.id : '')) +
        '; patchPath: ' +
        patchPath,
    )
  }

  /** Whether a snapshot patchPath may be restored (unknown checker -> allow). */
  async function isUndoPatchPathAllowed(patchPath) {
    if (patchStore === null || typeof patchStore.isAllowedPatchPath !== 'function') return true
    try {
      return (await patchStore.isAllowedPatchPath(patchPath)) === true
    } catch {
      return false
    }
  }

  /**
   * P2-4 read-only guard, shared by the exact and revert-changes undo paths:
   * one uniform 503 before any restore/edit when the patch file cannot be
   * written. A patchStore without isWritable keeps the old fallback (the write
   * itself reports the failure), so minimal test doubles stay compatible.
   * @param {string} patchPath
   * @returns {Promise<object | null>} a 503 response, or null when writable/unknown
   */
  async function checkUndoWritable(patchPath) {
    if (patchStore === null || typeof patchStore.isWritable !== 'function') return null
    let writable = false
    try {
      writable = (await patchStore.isWritable(patchPath)) === true
    } catch {
      writable = false
    }
    if (writable === true) return null
    return fail(
      503,
      'PATCH_UNAVAILABLE',
      '补丁文件不可写（可能没有写权限），本次未修改任何配置',
      'patchPath: ' + patchPath,
    )
  }

  /**
   * Reverse the rows one snapshot touched, expressed as a surgical edit against
   * the CURRENT file (never a whole-file overwrite). `previousDisabled` is the
   * exact pre-write value; older snapshots without it fall back to the opposite
   * of what the operation wrote.
   * @param {unknown} snapshot
   * @returns {{ entryId: string, disabled: boolean }[]}
   */
  function reverseChangesOf(snapshot) {
    const changes = isRecord(snapshot) && Array.isArray(snapshot.changes) ? snapshot.changes : []
    const reverse = []
    const seen = new Set()
    for (const change of changes) {
      if (!isRecord(change) || typeof change.entryId !== 'string' || change.entryId === '') continue
      if (seen.has(change.entryId)) continue
      seen.add(change.entryId)
      const target =
        typeof change.previousDisabled === 'boolean' ? change.previousDisabled : change.disabled === true ? false : true
      reverse.push({ entryId: change.entryId, disabled: target })
    }
    return reverse
  }

  /**
   * Safe undo: revert only the entries a snapshot touched, keeping every change
   * made to the file since (a newly installed plugin, a hand-edited row). The
   * surgical write is itself snapshotted, and the original snapshot is marked as
   * handled so it cannot keep hanging on the panel.
   * @param {string | undefined} snapshotId
   */
  async function handleRevertChanges(snapshotId, writeIntensity = 'standard') {
    let snapshot = null
    try {
      if (snapshotId !== undefined) {
        snapshot = typeof patchStore.getSnapshot === 'function' ? await patchStore.getSnapshot(snapshotId) : null
      } else {
        snapshot = await patchStore.latestSnapshot({ patchPath: currentPatchPathValue() })
      }
    } catch {
      snapshot = null
    }
    if (snapshotId !== undefined && !isRecord(snapshot)) {
      return fail(404, 'SNAPSHOT_NOT_FOUND', '未找到操作快照，本次未修改任何配置', 'snapshotId: ' + String(snapshotId))
    }
    if (!isRecord(snapshot)) {
      const state = await collectState({ scanIntensity: writeIntensity })
      return ok(undoNothing(await buildReport(state, { scanIntensity: writeIntensity }), 'revert-changes'))
    }
    const reverse = reverseChangesOf(snapshot)
    const restoredIds = reverse.map((row) => row.entryId)
    const currentPatchPath = currentPatchPathValue()
    if (snapshot.restored === true) {
      if (!snapshotMatchesCurrentPatch(snapshot, currentPatchPath)) {
        return crossProfileSnapshotResponse(snapshot, snapshot.id)
      }
      const state = await collectState({ scanIntensity: writeIntensity })
      const report = await buildReport(state, { scanIntensity: writeIntensity })
      return ok({
        ok: true,
        restored: true,
        alreadyRestored: true,
        changed: false,
        mode: 'revert-changes',
        snapshotId: typeof snapshot.id === 'string' ? snapshot.id : null,
        revertedSnapshotId: typeof snapshot.id === 'string' ? snapshot.id : null,
        effectiveNow: effectiveNowFor(report, restoredIds),
        message: '这份快照已经处理过，无需重复撤销',
        hotReloadHint: HINT_UNDO_NO_CHANGE,
        report,
      })
    }

    const patchPath = typeof snapshot.patchPath === 'string' && snapshot.patchPath !== '' ? snapshot.patchPath : ''
    if (patchPath === '' || typeof patchStore.readPatch !== 'function' || typeof patchStore.writePatch !== 'function') {
      return fail(503, 'PATCH_UNAVAILABLE', '找不到补丁文件 cordis.patch.yml，本次未修改任何配置', 'snapshot patchPath unavailable')
    }
    if (typeof patchStore.isAllowedPatchPath === 'function') {
      let allowed = false
      try {
        allowed = (await patchStore.isAllowedPatchPath(patchPath)) === true
      } catch {
        allowed = false
      }
      if (!allowed) {
        return fail(
          409,
          'PATCH_BLOCKED',
          SNAPSHOT_PATH_BLOCKED_MESSAGE,
          'patchPath: ' + patchPath + '; snapshotId: ' + String(snapshot.id ?? ''),
        )
      }
    }
    if (!snapshotMatchesCurrentPatch(snapshot, currentPatchPath)) {
      return crossProfileSnapshotResponse(snapshot, snapshot.id)
    }
    // P2-4: a read-only patch file must fail before any edit/restore attempt.
    // alreadyRestored / 404 / 403 / 409 boundaries above are untouched.
    const unavailable = await checkUndoWritable(patchPath)
    if (unavailable !== null) return unavailable
    let read
    try {
      read = await patchStore.readPatch(patchPath)
    } catch (error) {
      return fail(503, 'PATCH_UNAVAILABLE', '读取补丁文件失败，本次未修改任何配置', 'patchPath: ' + patchPath + '; ' + describeError(error))
    }
    if (isRecord(read) && read.errorCode === 'PATCH_INVALID_ENCODING') {
      return fail(
        409,
        'PATCH_BLOCKED',
        PATCH_INVALID_ENCODING_MESSAGE,
        'patchPath: ' + patchPath + '; errorCode: PATCH_INVALID_ENCODING',
      )
    }
    if (isRecord(read) && read.error) {
      return fail(503, 'PATCH_UNAVAILABLE', '读取补丁文件失败，本次未修改任何配置', 'patchPath: ' + patchPath + '; ' + String(read.error))
    }

    const currentContent = isRecord(read) && typeof read.content === 'string' ? read.content : ''
    const readExisted = isRecord(read) && read.existed === true
    let changed = false
    let newSnapshotId = null
    if (reverse.length > 0) {
      const edit = editPatchContent(currentContent, reverse)
      if (edit.ok !== true) return patchBlocked(edit, patchPath)
      // L1: remove the rows/lines this operation itself created, so a restored
      // default `disabled: false` does not linger as a no-op YAML row.
      const reverseTargets = new Map(reverse.map((row) => [row.entryId, row.disabled]))
      const cleanupRows = []
      for (const change of Array.isArray(snapshot.changes) ? snapshot.changes : []) {
        if (!isRecord(change) || typeof change.entryId !== 'string') continue
        if (reverseTargets.get(change.entryId) !== false) continue
        cleanupRows.push({
          entryId: change.entryId,
          disabled: false,
          createdRow: change.createdRow === true,
          insertedDisabled: change.insertedDisabled === true,
        })
      }
      const cleaned =
        cleanupRows.length > 0 ? cleanupRevertedRows(edit.content, cleanupRows) : { content: edit.content, changed: false }
      const nextContent = cleaned.changed === true ? cleaned.content : edit.content
      const invalid = validateEdit(nextContent, patchPath)
      if (invalid !== undefined) return invalid
      changed = edit.changed === true || cleaned.changed === true
      if (changed === true) {
        try {
          newSnapshotId = await patchStore.writePatch({
            patchPath,
            nextContent,
            previousContent: currentContent,
            previousBytesBase64:
              isRecord(read) && read.rawBytes instanceof Uint8Array ? Buffer.from(read.rawBytes).toString('base64') : undefined,
            existedBefore: readExisted,
            // Concurrency baseline: revert only the rows this snapshot touched,
            // and only over the bytes this handler just read.
            expectedExisted: readExisted,
            expectedContentHash: readExisted ? hashContent(currentContent) : null,
            changes: reverse.map((row) => ({ entryId: row.entryId, disabled: row.disabled, changed: true })),
            summary: '安全撤销：仅恢复受影响插件',
            now: nowDate(),
          })
        } catch (error) {
          if (isRecord(error) && error.code === 'PATCH_INVALID_ENCODING') {
            return fail(
              409,
              'PATCH_BLOCKED',
              PATCH_INVALID_ENCODING_MESSAGE,
              'patchPath: ' + patchPath + '; errorCode: PATCH_INVALID_ENCODING',
            )
          }
          if (isRecord(error) && error.code === 'PATCH_CONFLICT') return patchConflict(error, patchPath)
          return fail(500, 'PATCH_WRITE_FAILED', '写入补丁失败，本次未修改任何配置', 'patchPath: ' + patchPath + '; ' + describeError(error))
        }
      }
    }
    // Handled: the surgical undo was written (or the file already held the
    // target rows), so this snapshot must stop being offered on the panel.
    if (typeof patchStore.markSnapshotRestored === 'function' && typeof snapshot.id === 'string') {
      try {
        await patchStore.markSnapshotRestored(snapshot.id, { restoredMode: 'revert-changes' })
      } catch {
        // A stale flag only re-offers the same undo; the write already succeeded.
      }
    }
    invalidateReportInFlight()
    const nextState = await collectState({ scanIntensity: writeIntensity })
    if (changed === true) await recheckPatchWritable(nextState, patchPath)
    const report = await buildReport(nextState, { scanIntensity: writeIntensity })
    const effectiveNow = effectiveNowFor(report, restoredIds)
    return ok({
      ok: true,
      restored: true,
      alreadyRestored: false,
      changed,
      mode: 'revert-changes',
      snapshotId: newSnapshotId,
      revertedSnapshotId: typeof snapshot.id === 'string' ? snapshot.id : null,
      entries: reverse.map((row) => ({ entryId: row.entryId, disabled: row.disabled })),
      effectiveNow,
      message: changed === true ? '已只恢复受影响插件的配置，其他外部修改保持原样' : '配置已处于修改前的状态，本次没有写入文件',
      hotReloadHint: undoHint(changed, effectiveNow),
      report,
    })
  }

  /** POST /api/plugin-slim/undo */
  async function handleUndo(payload) {
    const body = isRecord(payload) ? payload : {}
    const mode = body.mode === undefined || body.mode === null ? 'exact' : body.mode
    if (mode !== 'exact' && mode !== 'revert-changes') {
      return fail(400, 'INVALID_INPUT', 'mode 只支持 exact 或 revert-changes', 'mode: ' + String(mode))
    }
    let snapshotId
    if (body.snapshotId !== undefined && body.snapshotId !== null) {
      if (typeof body.snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(body.snapshotId)) {
        return fail(400, 'INVALID_SNAPSHOT_ID', '快照编号格式不正确（仅允许 A-Z a-z 0-9 _ -）')
      }
      snapshotId = body.snapshotId
    }
    const writeIntensityParsed = parseWriteIntensity(body)
    if (writeIntensityParsed.ok !== true) {
      return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
    }
    const writeIntensity = writeIntensityParsed.intensity

    invalidateReportInFlight()
    if (patchStore === null) {
      const state = await collectState({ scanIntensity: writeIntensity })
      return ok(undoNothing(await buildReport(state, { scanIntensity: writeIntensity }), mode))
    }

    if (mode === 'revert-changes') return handleRevertChanges(snapshotId, writeIntensity)

    const currentPatchPath = currentPatchPathValue()
    // P2-4: refuse a whole-file restore up front when the patch store already
    // knows the file is not writable. Resolve the pending snapshot first so the
    // existing 400/404/409 priorities and the idempotent already-restored path
    // stay exactly as before; a store without getSnapshot/latestSnapshot falls
    // through to restoreSnapshot() unchanged.
    const pendingUndo = await resolveUndoSnapshotForWritability(snapshotId)
    if (isRecord(pendingUndo)) {
      const pendingPatchPath = typeof pendingUndo.patchPath === 'string' ? pendingUndo.patchPath : ''
      if (pendingPatchPath !== '') {
        if (!(await isUndoPatchPathAllowed(pendingPatchPath))) {
          return fail(
            409,
            'PATCH_BLOCKED',
            SNAPSHOT_PATH_BLOCKED_MESSAGE,
            'patchPath: ' + pendingPatchPath + '; snapshotId: ' + String(snapshotId ?? pendingUndo.id ?? ''),
          )
        }
        if (!snapshotMatchesCurrentPatch(pendingUndo, currentPatchPath)) {
          return crossProfileSnapshotResponse(pendingUndo, snapshotId)
        }
        if (pendingUndo.restored !== true) {
          const unavailable = await checkUndoWritable(pendingPatchPath)
          if (unavailable !== null) return unavailable
        }
      }
    }

    let result
    try {
      result = await patchStore.restoreSnapshot(snapshotId, { patchPath: currentPatchPath })
    } catch (error) {
      return fail(500, 'PATCH_WRITE_FAILED', '恢复配置失败，本次未修改任何配置', describeError(error))
    }
    if (isRecord(result) && result.error === 'invalid-id') {
      return fail(400, 'INVALID_SNAPSHOT_ID', '快照编号格式不正确（仅允许 A-Z a-z 0-9 _ -）')
    }
    if (isRecord(result) && result.error === 'not-found') {
      return fail(404, 'SNAPSHOT_NOT_FOUND', '未找到操作快照，本次未修改任何配置', 'snapshotId: ' + String(snapshotId ?? ''))
    }
    if (isRecord(result) && result.error === 'patch-path-mismatch') {
      return fail(
        409,
        'PATCH_BLOCKED',
        CROSS_PROFILE_SNAPSHOT_MESSAGE,
        'snapshotId: ' + String(snapshotId ?? '') + '; patchPath: ' + String(result.patchPath ?? ''),
      )
    }
    if (isRecord(result) && result.error === 'invalid-path') {
      return fail(
        409,
        'PATCH_BLOCKED',
        SNAPSHOT_PATH_BLOCKED_MESSAGE,
        'patchPath: ' + String(result.patchPath ?? '') + '; snapshotId: ' + String(snapshotId ?? ''),
      )
    }
    if (isRecord(result) && result.error === 'invalid-encoding') {
      return fail(
        409,
        'PATCH_BLOCKED',
        PATCH_INVALID_ENCODING_MESSAGE,
        'patchPath: ' + String(result.patchPath ?? '') + '; errorCode: PATCH_INVALID_ENCODING',
      )
    }
    if (isRecord(result) && result.error === 'conflict') {
      const conflictId = isRecord(result.snapshot) && typeof result.snapshot.id === 'string' ? result.snapshot.id : null
      if (result.legacyNoHash === true) {
        return {
          status: 409,
          json: {
            ok: false,
            code: 'UNDO_CONFLICT',
            error: LEGACY_UNDO_CONFLICT_MESSAGE,
            detail: 'snapshotId: ' + String(conflictId ?? snapshotId ?? '') + '; legacyNoHash: true',
            snapshotId: conflictId,
            canRevertChanges: true,
          },
        }
      }
      // Refuse a whole-file overwrite that would destroy the external change;
      // the user can still ask for the surgical revert-changes mode.
      const detail = [
        'snapshotId: ' + String(conflictId ?? snapshotId ?? ''),
        'expectedHash: ' + String(result.expectedHash ?? '-'),
        'currentHash: ' + String(result.currentHash ?? 'null'),
        'currentExisted: ' + String(result.currentExisted === true),
      ].join('; ')
      return {
        status: 409,
        json: {
          ok: false,
          code: 'UNDO_CONFLICT',
          error: UNDO_CONFLICT_MESSAGE,
          detail,
          snapshotId: conflictId,
          canRevertChanges: true,
        },
      }
    }

    invalidateReportInFlight()
    const state = await collectState({ scanIntensity: writeIntensity })
    const resultSnapshot = isRecord(result) && isRecord(result.snapshot) ? result.snapshot : null
    if (isRecord(result) && result.restored === true) {
      const targetPatchPath =
        resultSnapshot !== null && typeof resultSnapshot.patchPath === 'string' && resultSnapshot.patchPath !== ''
          ? resultSnapshot.patchPath
          : typeof pendingUndo?.patchPath === 'string' && pendingUndo.patchPath !== ''
            ? pendingUndo.patchPath
            : ''
      await recheckPatchWritable(state, targetPatchPath)
    }
    const report = await buildReport(state, { scanIntensity: writeIntensity })
    if (resultSnapshot === null) {
      return ok(undoNothing(report))
    }
    const snapshot = resultSnapshot
    const summary =
      typeof snapshot.summary === 'string' && snapshot.summary !== '' ? snapshot.summary : '上次操作'
    const alreadyRestored = result.alreadyRestored === true
    const restoredEntries = reverseChangesOf(snapshot)
    const effectiveNow = effectiveNowFor(
      report,
      restoredEntries.map((row) => row.entryId),
    )
    return ok({
      ok: true,
      restored: true,
      alreadyRestored,
      // P2-1: the exact undo reports the same facts as handleRevertChanges so the
      // client can run its bounded HMR re-check loop after an exact undo too.
      // A repeated (idempotent) restore never changed the file.
      changed: alreadyRestored !== true,
      mode: 'exact',
      snapshotId: typeof snapshot.id === 'string' ? snapshot.id : null,
      entries: restoredEntries.map((row) => ({ entryId: row.entryId, disabled: row.disabled })),
      effectiveNow,
      message: alreadyRestored ? '快照「' + summary + '」此前已恢复，无需重复撤销' : '已撤销「' + summary + '」',
      hotReloadHint: undoHint(alreadyRestored !== true, effectiveNow),
      report,
    })
  }

  let upgradeInFlight = false
  let installSkillInFlight = false

  /**
   * POST /api/plugin-slim/upgrade: upgrade one non-protected, non-installation
   * plugin directly through the DSH 0.3 host `pluginManager` service.
   */
  async function handleUpgrade(payload) {
    if (!isRecord(payload) || typeof payload.entryId !== 'string' || payload.entryId.trim() === '') {
      return fail(400, 'INVALID_INPUT', '请指定要升级的插件 entryId')
    }
    if (payload.version !== undefined) {
      const rawVer = typeof payload.version === 'string' ? payload.version.trim() : ''
      if (concreteVersionOf(rawVer) === null) {
        return fail(400, 'INVALID_INPUT', 'version 必须是合法的具体语义化版本号（如 0.4.0）')
      }
    }
    const writeIntensityParsed = parseWriteIntensity(payload)
    if (writeIntensityParsed.ok !== true) {
      return fail(400, 'INVALID_INPUT', invalidIntensityMessage('intensity'))
    }
    const writeIntensity = writeIntensityParsed.intensity
    if (upgradeInFlight || installSkillInFlight) {
      return fail(409, 'UPGRADE_BUSY', '另一个插件正在升级中，请稍候完成后再试')
    }
    if (hostSupportsDirectUpgrade() !== true || typeof host.upgradePlugin !== 'function') {
      return fail(
        501,
        'UPGRADE_UNSUPPORTED',
        '当前 DSH 版本未提供内置在线升级接口，请使用终端命令升级（升级到 DSH 0.3+ 后支持面板内一键升级）',
      )
    }
    const entryId = payload.entryId.trim()
    const targetVersion = typeof payload.version === 'string' ? payload.version.trim() : undefined
    upgradeInFlight = true
    invalidateReportInFlight()
    try {
      const quick = await collectQuickState()
      if (quick.entriesReadFailed === true) return entriesDegradedResponse(quick)
      let entry = findEntry(quick.entries, entryId)
      const selfAlias = entryId === SELF_PACKAGE_NAME || entryId === 'plugin-slim'
      if (entry === null && selfAlias) {
        entry =
          quick.entries.find(
            (candidate) =>
              isRecord(candidate) &&
              (nameOf(candidate) === SELF_PACKAGE_NAME ||
                ((entryIdOf(candidate) === 'plugin-slim' || entryIdOf(candidate) === SELF_PACKAGE_NAME) &&
                  (nameOf(candidate) === '' || nameOf(candidate) === 'plugin-slim'))),
          ) ?? null
      }
      if (entry === null) {
        return fail(404, 'ENTRY_NOT_FOUND', '未找到该插件：' + entryId)
      }
      const entryPkgName = nameOf(entry)
      const selfUpgradeTarget =
        entry.expressionManaged !== true &&
        (entryPkgName === SELF_PACKAGE_NAME ||
          ((entryIdOf(entry) === 'plugin-slim' || entryIdOf(entry) === SELF_PACKAGE_NAME) &&
            (entryPkgName === '' || entryPkgName === 'plugin-slim')))
      if (!selfUpgradeTarget) {
        const protectedReason = guardEntry(entry)
        if (protectedReason !== null) {
          return fail(403, 'PROTECTED_ENTRY', protectedReason)
        }
      }
      const compat = evaluatePluginCompatibility(entry, quick.runtimeVersion, quick.exemptions)
      if (!selfUpgradeTarget && compat.installationBundle === true) {
        return fail(409, 'NOT_UPDATABLE', '该插件由 DSH 安装包内置，无法单独升级，建议直接休眠/停用')
      }
      const upgradePkgName = selfUpgradeTarget ? SELF_PACKAGE_NAME : entryPkgName
      const concreteEntryVer = concreteVersionOf(entry.version)
      const installedVer = selfUpgradeTarget ? (concreteEntryVer ?? SELF_VERSION ?? entry.version) : entry.version
      if (selfUpgradeTarget) {
        // The running module version (SELF_VERSION) and the on-disk package.json
        // version (entry.version) diverge when an update was installed but DSH
        // has not restarted. If the disk copy is already newer than the running
        // copy, there is nothing to install: restarting is the only step left.
        const runningSelfVersion = concreteVersionOf(SELF_VERSION)
        const diskSelfVersion = concreteEntryVer
        const targetVsDisk =
          targetVersion !== undefined && diskSelfVersion !== null ? compareSemver(targetVersion, diskSelfVersion) : null
        if (
          diskSelfVersion !== null &&
          runningSelfVersion !== null &&
          (compareSemver(diskSelfVersion, runningSelfVersion) ?? 0) > 0 &&
          (targetVersion === undefined || (targetVsDisk !== null && targetVsDisk <= 0))
        ) {
          return ok({
            ok: true,
            entryId,
            name: nameOf(entry),
            from: runningSelfVersion,
            to: diskSelfVersion,
            application: 'restart-required',
            changed: false,
            restartRequired: true,
            installedVersion: diskSelfVersion,
            hint:
              '轻装 v' +
              diskSelfVersion +
              ' 已安装在本机（当前运行 v' +
              runningSelfVersion +
              '），重启 DeepSeek Harness 后生效，无需重复升级。',
            warnings: [],
          })
        }
        if (targetVersion !== undefined && targetVsDisk !== null && targetVsDisk <= 0) {
          const currentVersion = runningSelfVersion ?? diskSelfVersion
          return ok({
            ok: true,
            entryId,
            name: nameOf(entry),
            from: currentVersion,
            to: currentVersion,
            application: 'applied',
            changed: false,
            restartRequired: false,
            installedVersion: diskSelfVersion,
            hint: '目标版本 v' + targetVersion + ' 不高于当前版本 v' + currentVersion + '，无需升级。',
            warnings: [],
          })
        }
      }
      const result = await host.upgradePlugin(upgradePkgName, targetVersion, installedVer)
      invalidateReportInFlight()
      if (!isRecord(result) || result.ok !== true) {
        const code = isRecord(result) && typeof result.code === 'string' ? result.code : 'UPGRADE_FAILED'
        const status =
          code === 'INVALID_INPUT'
            ? 400
            : code === 'UPGRADE_UNSUPPORTED'
              ? 501
              : code === 'NO_COMPATIBLE_VERSION' || code === 'VERSION_NOT_NEWER' || code === 'NOT_UPDATABLE'
                ? 409
                : 500
        return fail(status, code, isRecord(result) && typeof result.error === 'string' ? result.error : '插件升级失败，请稍后重试')
      }
      const fromVersion = typeof result.from === 'string' && result.from !== '' ? result.from : installedVer ?? null
      const toVersion = typeof result.to === 'string' && result.to !== '' ? result.to : targetVersion ?? null
      let report
      try {
        const state = await collectState({ scanIntensity: writeIntensity })
        report = await buildReport(state, { scanIntensity: writeIntensity })
      } catch (refreshError) {
        return fail(
          500,
          'UPGRADE_REFRESH_FAILED',
          '宿主已完成升级（' + nameOf(entry) + (toVersion ? ' → v' + toVersion : '') + '），但刷新体检报告失败，请点击「重新体检」确认最新状态',
          describeError(refreshError),
        )
      }
      const applied = result.application === 'applied'
      const changed = result.changed !== false
      const reportSelfUpdate =
        report && report.summary && report.summary.selfUpdate && typeof report.summary.selfUpdate === 'object'
          ? report.summary.selfUpdate
          : null
      const restartRequired =
        selfUpgradeTarget === true &&
        (result.application === 'restart-required' || (reportSelfUpdate !== null && reportSelfUpdate.restartRequired === true))
      return ok({
        ok: true,
        entryId,
        name: nameOf(entry),
        from: fromVersion,
        to: toVersion,
        application: result.application ?? 'applied',
        changed,
        restartRequired,
        hint: !changed
          ? '当前已是最新版本，无需升级。'
          : restartRequired
            ? '轻装' + (toVersion ? ' v' + toVersion : '') + ' 已安装，请重启 DeepSeek Harness 后生效。'
            : applied
              ? '已由 DSH 官方插件管理器完成升级并热应用；若侧栏界面未刷新，重载一次窗口即可。'
              : '升级已提交，请重启 DSH 生效。',
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
        report,
      })
    } catch (error) {
      return fail(500, 'UPGRADE_FAILED', '插件升级失败，请稍后重试', describeError(error))
    } finally {
      upgradeInFlight = false
    }
  }

  /**
   * POST /api/plugin-slim/install-skill-slim: install the fixed companion
   * package dsh-skill-slim through the host pluginManager. The request body is
   * ignored on purpose: packageName/spec from the client can never choose a
   * different target package.
   */
  async function handleInstallSkillSlim() {
    const runtimeVersion = peekRuntimeVersion()
    const probe = hostDirectSkillInstallProbe()
    if (installSkillInFlight || upgradeInFlight) {
      return installFailureResponse(409, 'INSTALL_BUSY', '另一个安装或升级操作正在进行，请稍候完成后再试', {
        reason: 'busy',
        runtimeVersion,
      })
    }
    if (typeof host.installSkillSlim !== 'function') {
      return installFailureResponse(
        501,
        'INSTALL_UNSUPPORTED',
        '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装',
        { reason: probe.reason, runtimeVersion },
      )
    }
    installSkillInFlight = true
    try {
      const result = await host.installSkillSlim()
      invalidateReportInFlight()
      if (!isRecord(result) || result.ok !== true) {
        const code =
          isRecord(result) && typeof result.code === 'string' && result.code.trim() !== ''
            ? result.code.trim()
            : 'INSTALL_FAILED'
        const status =
          code === 'INSTALL_UNSUPPORTED'
            ? 501
            : code === 'ALREADY_INSTALLED' || code === 'INSTALL_BUSY'
              ? 409
              : code === 'INSTALL_FAILED'
                ? 502
                : 500
        const error =
          isRecord(result) && typeof result.error === 'string' && result.error.trim() !== ''
            ? result.error
            : code === 'INSTALL_UNSUPPORTED'
              ? '当前 DSH 版本暂不支持面板内一键安装，请复制命令到终端安装'
              : code === 'ALREADY_INSTALLED'
                ? '本机已安装「轻装 · 技能（dsh-skill-slim）」，请刷新页面或重启 DSH 使合体生效'
                : code === 'INSTALL_BUSY'
                  ? '另一个安装或升级操作正在进行，请稍候完成后再试'
                  : code === 'INSTALL_RESULT_UNKNOWN'
                    ? '调用宿主安装时发生异常，结果待确认，请刷新页面或用终端命令核对'
                    : '宿主安装未完成，请稍后重试或改用终端命令'
        const fallbackReason =
          code === 'INSTALL_UNSUPPORTED'
            ? probe.reason
            : code === 'ALREADY_INSTALLED'
              ? 'already-installed'
              : code === 'INSTALL_BUSY'
                ? 'busy'
                : code === 'INSTALL_FAILED'
                  ? 'install-failed'
                  : 'result-unknown'
        const rawReason =
          isRecord(result) && typeof result.reason === 'string' ? result.reason.trim() : ''
        const allowedReasons = new Set([
          'ok',
          'no-plugin-manager',
          'no-install-method',
          'busy',
          'already-installed',
          'install-failed',
          'result-unknown',
        ])
        const reason = allowedReasons.has(rawReason) ? rawReason : fallbackReason
        return installFailureResponse(status, code, error, { reason, runtimeVersion })
      }
      const restartRequired = result.restartRequired === true
      const rawVersion = typeof result.version === 'string' ? result.version.trim() : ''
      const safeVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(rawVersion) ? rawVersion : null
      return ok({
        ok: true,
        packageName: SKILL_SLIM_PACKAGE,
        applied: result.applied === true,
        restartRequired,
        version: safeVersion,
        message:
          typeof result.message === 'string' && result.message.trim() !== ''
            ? sanitizeDiagnosticText(result.message)
            : restartRequired
              ? '已安装「轻装 · 技能」，重启 DSH 后将自动合并到顶栏'
              : '「轻装 · 技能」已安装并启用，正在自动合体到顶栏…',
      })
    } catch (error) {
      invalidateReportInFlight()
      return installFailureResponse(
        500,
        'INSTALL_RESULT_UNKNOWN',
        '调用宿主安装时发生异常，结果待确认，请刷新页面或用终端命令核对',
        { reason: 'result-unknown', runtimeVersion },
      )
    } finally {
      installSkillInFlight = false
    }
  }

  /**
   * GET /api/plugin-slim/github-stars: live GitHub star count of this repo with
   * a 6-hour disk TTL cache. Always answers HTTP 200 so a missing network or
   * rate limit can never disturb the panel.
   */
  async function handleGithubStars() {
    if (githubStarsInFlight !== null) return githubStarsInFlight
    const requestNow = nowDate()
    const requestNowMs = requestNow.getTime()
    if (
      githubStarsFailureCooldownMs > 0 &&
      githubStarsCooldownPayload !== null &&
      requestNowMs < githubStarsCooldownUntil
    ) {
      return ok({ ...githubStarsCooldownPayload })
    }
    const task = (async () => {
      try {
        let cacheDir = ''
        if (typeof host.dataRoot === 'function') {
          try {
            const value = await host.dataRoot()
            if (typeof value === 'string') cacheDir = value
          } catch {
            cacheDir = ''
          }
        }
        const timeoutOpt =
          typeof options.githubStarsTimeoutMs === 'number' &&
          Number.isFinite(options.githubStarsTimeoutMs) &&
          options.githubStarsTimeoutMs >= 1 &&
          options.githubStarsTimeoutMs <= 60000
            ? { timeoutMs: Math.round(options.githubStarsTimeoutMs) }
            : {}
        const ttlOpt =
          typeof options.githubStarsTtlMs === 'number' &&
          Number.isFinite(options.githubStarsTtlMs) &&
          options.githubStarsTtlMs >= 0 &&
          options.githubStarsTtlMs <= 30 * 24 * 60 * 60 * 1000
            ? { ttlMs: Math.round(options.githubStarsTtlMs) }
            : {}
        const result = await fetchGithubStars({
          cacheDir,
          fetchImpl,
          now: requestNow,
          ...timeoutOpt,
          ...ttlOpt,
        })
        const payload = {
          ok: true,
          repo: result.repo,
          stars: result.stars,
          cached: result.cached,
          stale: result.stale,
          fetchedAt: result.fetchedAt,
        }
        if (result.stars === null || result.stale === true) {
          if (githubStarsFailureCooldownMs > 0) {
            githubStarsCooldownUntil = requestNowMs + githubStarsFailureCooldownMs
            githubStarsCooldownPayload = payload
          }
        } else {
          githubStarsCooldownUntil = 0
          githubStarsCooldownPayload = null
        }
        return ok(payload)
      } catch {
        const fallbackPayload = {
          ok: true,
          repo: GITHUB_REPO_SLUG,
          stars: null,
          cached: false,
          stale: false,
          fetchedAt: null,
        }
        if (githubStarsFailureCooldownMs > 0) {
          githubStarsCooldownUntil = requestNowMs + githubStarsFailureCooldownMs
          githubStarsCooldownPayload = fallbackPayload
        }
        return ok(fallbackPayload)
      }
    })()
    githubStarsInFlight = task
    try {
      return await task
    } finally {
      if (githubStarsInFlight === task) githubStarsInFlight = null
    }
  }

  return [
    // Read-only checkup: loopback fallback kept for hosts that cannot confirm identity.
    { method: 'GET', path: ROUTE_PATHS.report, handler: handleReport, hostIdentity: 'optional' },
    // State-changing routes: sleep, restore, upgrade and the user-protection list
    // must have a host-confirmed caller before any write (fail closed).
    { method: 'POST', path: ROUTE_PATHS.toggle, handler: handleToggle, hostIdentity: 'required' },
    { method: 'POST', path: ROUTE_PATHS.sleepIdle, handler: handleSleepIdle, hostIdentity: 'required' },
    { method: 'POST', path: ROUTE_PATHS.undo, handler: handleUndo, hostIdentity: 'required' },
    // Read-only POST routes: scan / npm release lookup only; no DSH config write.
    { method: 'POST', path: ROUTE_PATHS.deepScan, handler: handleDeepScan, hostIdentity: 'optional' },
    { method: 'GET', path: ROUTE_PATHS.quickCheck, handler: handleQuickCheck, hostIdentity: 'optional' },
    { method: 'POST', path: ROUTE_PATHS.checkReleases, handler: handleCheckReleases, hostIdentity: 'optional' },
    { method: 'POST', path: ROUTE_PATHS.upgrade, handler: handleUpgrade, hostIdentity: 'required' },
    { method: 'POST', path: ROUTE_PATHS.installSkillSlim, handler: handleInstallSkillSlim, hostIdentity: 'required' },
    { method: 'POST', path: ROUTE_PATHS.userProtect, handler: handleUserProtect, hostIdentity: 'required' },
    { method: 'GET', path: ROUTE_PATHS.githubStars, handler: handleGithubStars, hostIdentity: 'optional' },
  ]
}
