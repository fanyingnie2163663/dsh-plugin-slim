/**
 * Usage facts: summarize local session tool/call events into per-tool call
 * counts and last-used timestamps for a rolling window.
 *
 * Strict degradation rule: when the event source is unavailable or fails
 * mid-stream, the summary is `{ unknown: true }` with an empty Map — never
 * coerced to "zero calls", so newcomer recommendations never falsely accuse
 * active plugins of sitting idle.
 *
 * @module dsh-plugin-slim/usage
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000
const DEFAULT_WINDOW_DAYS = 30

/**
 * @typedef {object} ToolUsage
 * @property {number} count
 * @property {number} errorCount
 * @property {string | null} lastUsedAt
 */

/**
 * @typedef {object} UsageSummary
 * @property {Map<string, ToolUsage>} byTool
 * @property {boolean} unknown
 */

/** @returns {UsageSummary} */
function unknownSummary() {
  return { byTool: new Map(), unknown: true }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {number | null} */
function parseTime(value) {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value !== '') {
    const time = Date.parse(value)
    return Number.isNaN(time) ? null : time
  }
  return null
}

/** @param {unknown} windowDays @returns {number} */
function normalizeWindowDays(windowDays) {
  return Number.isFinite(windowDays) && windowDays >= 0 ? windowDays : DEFAULT_WINDOW_DAYS
}

/** @param {unknown} row @returns {{ tool: string, time: number, isError: boolean } | null} */
function readEvent(row) {
  let event = row
  if (typeof event === 'string') {
    try {
      event = JSON.parse(event)
    } catch {
      return null
    }
  }
  if (!isRecord(event)) return null
  if (typeof event.tool !== 'string' || event.tool === '') return null
  const time = parseTime(event.at)
  if (time === null) return null
  const isError = event.isError === true || event.error === true || event.status === 'error'
  return { tool: event.tool, time, isError }
}

/**
 * Summarize tool usage from a session event iterable.
 * @param {{
 *   events?: (Iterable<unknown> & object) | AsyncIterable<unknown> | null,
 *   now?: Date | string | number,
 *   windowDays?: number,
 * }} [input]
 * @returns {Promise<UsageSummary>}
 */
export async function summarizeUsage(input = {}) {
  const options = isRecord(input) ? input : {}
  const events = options.events
  const now = options.now
  const windowDays = options.windowDays === undefined ? DEFAULT_WINDOW_DAYS : options.windowDays
  const nowMs = parseTime(now)
  if (nowMs === null) return unknownSummary()
  if (events === null || events === undefined || typeof events !== 'object') return unknownSummary()
  let iterable = false
  try {
    iterable =
      typeof events[Symbol.asyncIterator] === 'function' || typeof events[Symbol.iterator] === 'function'
  } catch {
    iterable = false
  }
  if (!iterable) return unknownSummary()

  const cutoff = nowMs - normalizeWindowDays(windowDays) * MS_PER_DAY
  /** @type {Map<string, { count: number, errorCount: number, latest: number }>} */
  const collected = new Map()
  try {
    for await (const row of events) {
      const event = readEvent(row)
      if (event === null) continue
      if (event.time < cutoff || event.time > nowMs) continue
      const entry = collected.get(event.tool)
      if (entry === undefined) {
        collected.set(event.tool, {
          count: event.isError ? 0 : 1,
          errorCount: event.isError ? 1 : 0,
          latest: event.time,
        })
      } else {
        // `count` stays the historical tool/call count; error tool/result rows
        // only add to errorCount so an error can never masquerade as a call.
        if (event.isError) entry.errorCount += 1
        else entry.count += 1
        if (event.time > entry.latest) entry.latest = event.time
      }
    }
  } catch {
    return unknownSummary()
  }

  /** @type {Map<string, ToolUsage>} */
  const byTool = new Map()
  for (const [tool, entry] of collected) {
    byTool.set(tool, {
      count: entry.count,
      errorCount: entry.errorCount,
      lastUsedAt: new Date(entry.latest).toISOString(),
    })
  }
  return { byTool, unknown: false }
}
