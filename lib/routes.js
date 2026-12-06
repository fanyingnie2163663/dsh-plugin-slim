/**
 * The four /api/plugin-slim/* payload handlers (handoff spec §3, the SSOT).
 *
 * Handlers never throw for an expected business failure: they resolve to
 * { status, json } and let lib/http.js serialize. Error codes and statuses are
 * exactly the contract:
 * - 400 INVALID_INPUT / INVALID_SNAPSHOT_ID
 * - 403 PROTECTED_ENTRY
 * - 404 ENTRY_NOT_FOUND / SNAPSHOT_NOT_FOUND
 * - 409 PATCH_BLOCKED
 * - 500 PATCH_WRITE_FAILED / 503 PATCH_UNAVAILABLE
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
import { buildCheckupReport } from './checkup.js'
import { describeError, isProtectedEntry, protectReasonFor } from './host.js'
import { editPatchContent, validatePatchYaml } from './patch.js'
import { summarizeUsage } from './usage.js'

/** Route paths shared by the mount code, the tests and the client contract. */
export const ROUTE_PATHS = Object.freeze({
  report: '/api/plugin-slim/report',
  toggle: '/api/plugin-slim/toggle',
  sleepIdle: '/api/plugin-slim/sleep-idle',
  undo: '/api/plugin-slim/undo',
})

/** Rolling usage window; must match lib/usage.js DEFAULT_WINDOW_DAYS. */
const USAGE_WINDOW_DAYS = 30

/** Snapshot ids double as file names: reject traversal before any read. */
const SNAPSHOT_ID_PATTERN = new RegExp('^[A-Za-z0-9_-]+$')

const HOT_RELOAD_HINT_SINGLE = '已写入补丁配置；若宿主启用了热重载（HMR）将自动生效，否则重启 DSH 后生效。'
const HOT_RELOAD_HINT_BATCH = '已批量写入补丁并自动备份；若宿主启用了热重载将自动生效，否则重启 DSH 后生效。'
const HOT_RELOAD_HINT_UNDO = '已恢复修改前的配置；若未自动热生效，重启 DSH 即可。'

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

/** A contract error envelope. @param {number} status @param {string} code @param {string} message */
function fail(status, code, message) {
  return { status, json: { ok: false, code, error: message } }
}

/** Stable entry id of one host row ('' when absent). */
function entryIdOf(entry) {
  if (!isRecord(entry)) return ''
  if (typeof entry.entryId === 'string' && entry.entryId !== '') return entry.entryId
  if (typeof entry.id === 'string' && entry.id !== '') return entry.id
  return ''
}

/** Display name of one host row. */
function nameOf(entry) {
  if (isRecord(entry) && typeof entry.name === 'string' && entry.name !== '') return entry.name
  return entryIdOf(entry)
}

/**
 * Build the four panel routes.
 *
 * @param {{
 *   host?: object,
 *   patchStore?: object,
 *   now?: Date | number | string | (() => unknown),
 * }} [input]
 * @returns {{ method: 'GET' | 'POST', path: string, handler: (payload?: unknown) => Promise<object> }[]}
 */
export function createRoutes(input = {}) {
  const options = isRecord(input) ? input : {}
  const host = isRecord(options.host) ? options.host : {}
  const patchStore = isRecord(options.patchStore) ? options.patchStore : null
  const clock = options.now

  const nowDate = () => resolveNow(clock)

  /** Read one optional host capability, degrading to an empty value. */
  async function callHost(method, fallback) {
    if (typeof host[method] !== 'function') return fallback
    try {
      return await host[method]()
    } catch (error) {
      return { __error: describeError(error) }
    }
  }

  /**
   * Collect the live facts one report needs. Live means re-read per request:
   * the write handlers must validate against host.listEntries(), never against
   * a value the client sent.
   */
  async function collectState() {
    /** @type {string[]} */
    const warnings = []

    let entries = []
    const entryResult = await callHost('listEntries', { entries: [], warnings: [] })
    if (isRecord(entryResult) && typeof entryResult.__error === 'string') {
      warnings.push('读取插件列表失败：' + entryResult.__error)
    } else if (isRecord(entryResult)) {
      if (Array.isArray(entryResult.entries)) entries = entryResult.entries
      if (Array.isArray(entryResult.warnings)) warnings.push(...entryResult.warnings)
    }

    let tools = []
    const toolResult = await callHost('listTools', { tools: [], warnings: [] })
    if (isRecord(toolResult) && typeof toolResult.__error === 'string') {
      warnings.push('读取工具清单失败：' + toolResult.__error)
    } else if (isRecord(toolResult)) {
      if (Array.isArray(toolResult.tools)) tools = toolResult.tools
      if (Array.isArray(toolResult.warnings)) warnings.push(...toolResult.warnings)
    }

    let usage
    try {
      const events = typeof host.sessionEvents === 'function' ? await host.sessionEvents() : null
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

    let patchPath = null
    if (typeof host.patchPath === 'function') {
      try {
        const value = host.patchPath()
        if (typeof value === 'string' && value !== '') patchPath = value
      } catch {
        patchPath = null
      }
    }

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
        latestSnapshot = await patchStore.latestSnapshot()
      } catch {
        latestSnapshot = null
      }
    }

    let profilePath = ''
    if (typeof host.profilePath === 'function') {
      try {
        const value = host.profilePath()
        if (typeof value === 'string') profilePath = value
      } catch {
        profilePath = ''
      }
    }

    return { entries, tools, usage, patchPath, patchWritable, latestSnapshot, warnings, profilePath }
  }

  /** Merge one collected state into the shared Report object. */
  async function buildReport(state) {
    return buildCheckupReport({
      entries: state.entries,
      tools: state.tools,
      usage: state.usage,
      patchPath: state.patchPath,
      patchWritable: state.patchWritable,
      latestSnapshot: state.latestSnapshot,
      warnings: state.warnings,
      now: nowDate(),
      profilePath: state.profilePath,
    })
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
      return fail(503, 'PATCH_UNAVAILABLE', '无法定位补丁文件 cordis.patch.yml，已拒绝写入')
    }
    if (state.patchWritable !== true) {
      return fail(503, 'PATCH_UNAVAILABLE', '补丁文件不可写：' + patchPath)
    }
    let read
    try {
      read = await patchStore.readPatch(patchPath)
    } catch (error) {
      return fail(503, 'PATCH_UNAVAILABLE', '读取补丁文件失败：' + describeError(error))
    }
    if (isRecord(read) && read.error) {
      return fail(503, 'PATCH_UNAVAILABLE', '读取补丁文件失败：' + String(read.error))
    }
    return {
      patchPath,
      content: isRecord(read) && typeof read.content === 'string' ? read.content : '',
      existedBefore: isRecord(read) && read.existed === true,
    }
  }

  /** Map a blocked surgical edit to the 409 contract error. */
  function patchBlocked(edit) {
    const message =
      isRecord(edit) && typeof edit.message === 'string' && edit.message !== '' ? edit.message : '补丁文件存在无法安全识别的行块，已拒绝写入'
    return fail(409, 'PATCH_BLOCKED', message)
  }

  /** Validate the edited document; undefined when it is writable, else 409. */
  function validateEdit(content) {
    try {
      validatePatchYaml(content)
      return undefined
    } catch (error) {
      return fail(409, 'PATCH_BLOCKED', describeError(error))
    }
  }

  /** GET /api/plugin-slim/report */
  async function handleReport() {
    const state = await collectState()
    return ok(await buildReport(state))
  }

  /** POST /api/plugin-slim/toggle */
  async function handleToggle(payload) {
    if (!isRecord(payload)) return fail(400, 'INVALID_INPUT', '请求体必须是 JSON 对象')
    const entryId = typeof payload.entryId === 'string' ? payload.entryId.trim() : ''
    if (entryId === '') return fail(400, 'INVALID_INPUT', '缺少非空字符串 entryId')
    if (typeof payload.disabled !== 'boolean') return fail(400, 'INVALID_INPUT', 'disabled 必须是布尔值')

    // Live authority: never trust the client's view of a plugin.
    const state = await collectState()
    const entry = findEntry(state.entries, entryId)
    if (entry === null) return fail(404, 'ENTRY_NOT_FOUND', '未找到插件：' + entryId)
    const guard = guardEntry(entry)
    if (guard !== null) return fail(403, 'PROTECTED_ENTRY', guard)

    const prepared = await prepareWrite(state)
    if (isRecord(prepared) && typeof prepared.status === 'number') return prepared

    const disabled = payload.disabled
    const edit = editPatchContent(prepared.content, [{ entryId, disabled }])
    if (edit.ok !== true) return patchBlocked(edit)
    const invalid = validateEdit(edit.content)
    if (invalid !== undefined) return invalid

    let snapshotId = null
    if (edit.changed === true) {
      try {
        snapshotId = await patchStore.writePatch({
          patchPath: prepared.patchPath,
          nextContent: edit.content,
          previousContent: prepared.content,
          existedBefore: prepared.existedBefore,
          changes: [{ entryId, name: nameOf(entry), disabled, changed: true }],
          summary: (disabled ? '休眠 ' : '唤醒 ') + nameOf(entry),
          now: nowDate(),
        })
      } catch (error) {
        return fail(500, 'PATCH_WRITE_FAILED', '写入补丁失败：' + describeError(error))
      }
    }

    const nextState = await collectState()
    return ok({
      ok: true,
      snapshotId,
      applied: { entryId, name: nameOf(entry), disabled },
      changed: edit.changed === true,
      hotReloadHint: HOT_RELOAD_HINT_SINGLE,
      report: await buildReport(nextState),
    })
  }

  /** POST /api/plugin-slim/sleep-idle */
  async function handleSleepIdle(payload) {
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

    // Validate every entry against the live host state before any write:
    // one protected/missing entry rejects the whole batch (no partial write).
    const state = await collectState()
    const targets = []
    for (const entryId of entryIds) {
      const entry = findEntry(state.entries, entryId)
      if (entry === null) return fail(404, 'ENTRY_NOT_FOUND', '未找到插件：' + entryId + '（整批未写入）')
      const guard = guardEntry(entry)
      if (guard !== null) return fail(403, 'PROTECTED_ENTRY', guard + '（整批未写入）')
      targets.push(entry)
    }

    const prepared = await prepareWrite(state)
    if (isRecord(prepared) && typeof prepared.status === 'number') return prepared

    const changes = targets.map((entry) => ({ entryId: entryIdOf(entry), disabled: true }))
    const edit = editPatchContent(prepared.content, changes)
    if (edit.ok !== true) return patchBlocked(edit)
    const invalid = validateEdit(edit.content)
    if (invalid !== undefined) return invalid

    const appliedRows = Array.isArray(edit.applied) ? edit.applied : []
    const changedIds = new Set(appliedRows.filter((row) => isRecord(row) && row.changed === true).map((row) => row.entryId))
    const changedTargets = targets.filter((entry) => changedIds.has(entryIdOf(entry)))

    let snapshotId = null
    if (edit.changed === true) {
      try {
        snapshotId = await patchStore.writePatch({
          patchPath: prepared.patchPath,
          nextContent: edit.content,
          previousContent: prepared.content,
          existedBefore: prepared.existedBefore,
          changes: changedTargets.map((entry) => ({
            entryId: entryIdOf(entry),
            name: nameOf(entry),
            disabled: true,
            changed: true,
          })),
          summary: '批量休眠 ' + changedTargets.length + ' 个插件',
          now: nowDate(),
        })
      } catch (error) {
        return fail(500, 'PATCH_WRITE_FAILED', '写入补丁失败：' + describeError(error))
      }
    }

    const nextState = await collectState()
    return ok({
      ok: true,
      snapshotId,
      count: changedTargets.length,
      applied: changedTargets.map((entry) => ({ entryId: entryIdOf(entry), name: nameOf(entry), disabled: true })),
      changed: edit.changed === true,
      hotReloadHint: HOT_RELOAD_HINT_BATCH,
      report: await buildReport(nextState),
    })
  }

  /** POST /api/plugin-slim/undo */
  async function handleUndo(payload) {
    const body = isRecord(payload) ? payload : {}
    let snapshotId
    if (body.snapshotId !== undefined && body.snapshotId !== null) {
      if (typeof body.snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(body.snapshotId)) {
        return fail(400, 'INVALID_SNAPSHOT_ID', '非法的 snapshotId 格式（仅允许 A-Z a-z 0-9 _ -）')
      }
      snapshotId = body.snapshotId
    }

    if (patchStore === null) {
      const state = await collectState()
      return ok({
        ok: true,
        restored: false,
        alreadyRestored: false,
        snapshotId: null,
        message: '当前没有可撤销的操作快照',
        hotReloadHint: HOT_RELOAD_HINT_UNDO,
        report: await buildReport(state),
      })
    }

    let result
    try {
      result = await patchStore.restoreSnapshot(snapshotId)
    } catch (error) {
      return fail(500, 'PATCH_WRITE_FAILED', '恢复快照失败：' + describeError(error))
    }
    if (isRecord(result) && result.error === 'invalid-id') {
      return fail(400, 'INVALID_SNAPSHOT_ID', '非法的 snapshotId 格式（仅允许 A-Z a-z 0-9 _ -）')
    }
    if (isRecord(result) && result.error === 'not-found') {
      return fail(404, 'SNAPSHOT_NOT_FOUND', '未找到操作快照：' + String(snapshotId ?? ''))
    }

    const state = await collectState()
    const report = await buildReport(state)
    if (!isRecord(result) || !isRecord(result.snapshot)) {
      return ok({
        ok: true,
        restored: false,
        alreadyRestored: false,
        snapshotId: null,
        message: '当前没有可撤销的操作快照',
        hotReloadHint: HOT_RELOAD_HINT_UNDO,
        report,
      })
    }
    const snapshot = result.snapshot
    const summary =
      typeof snapshot.summary === 'string' && snapshot.summary !== '' ? snapshot.summary : '上次操作'
    const alreadyRestored = result.alreadyRestored === true
    return ok({
      ok: true,
      restored: true,
      alreadyRestored,
      snapshotId: typeof snapshot.id === 'string' ? snapshot.id : null,
      message: alreadyRestored ? '快照「' + summary + '」此前已恢复，无需重复撤销' : '已撤销「' + summary + '」',
      hotReloadHint: HOT_RELOAD_HINT_UNDO,
      report,
    })
  }

  return [
    { method: 'GET', path: ROUTE_PATHS.report, handler: handleReport },
    { method: 'POST', path: ROUTE_PATHS.toggle, handler: handleToggle },
    { method: 'POST', path: ROUTE_PATHS.sleepIdle, handler: handleSleepIdle },
    { method: 'POST', path: ROUTE_PATHS.undo, handler: handleUndo },
  ]
}

