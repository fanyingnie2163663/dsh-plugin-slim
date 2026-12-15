/**
 * Tool context footprint estimation (pure, zero I/O).
 *
 * Estimates the prompt-context weight of registered tools from their model-facing
 * fields (`name`, `description`, `parameters`) and distinguishes always-loaded
 * tools from deferred tools (`deferLoading === true`).
 *
 * @module dsh-plugin-slim/footprint
 */

/** Whether a UTF-16 code unit is CJK/fullwidth/Kana/Hangul (same ranges as before). */
function isCjkOrFullwidthCode(code) {
  return (
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3130 && code <= 0x318f) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

/** @param {unknown} value @returns {boolean} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Deterministic token estimate for mixed Chinese/English JSON/prose strings.
 * Not tied to any specific tokenizer; clearly presented in UI as an estimate.
 * @param {unknown} text
 * @returns {number}
 */
export function estimateTokensFromText(text) {
  if (typeof text !== 'string' || text === '') return 0
  let cjkCount = 0
  for (let index = 0; index < text.length; index += 1) {
    if (isCjkOrFullwidthCode(text.charCodeAt(index))) cjkCount += 1
  }
  const otherCount = Math.max(0, text.length - cjkCount)
  return Math.ceil(cjkCount * 0.7 + otherCount * 0.28)
}

/**
 * Safely serialize `{ name, description, parameters }` for character/token sizing.
 * Circular references or BigInt values degrade to `{ name, description }` with
 * `schemaMeasured: false` instead of throwing.
 * @param {{ name?: unknown, description?: unknown, parameters?: unknown }} tool
 * @returns {{ serialized: string, schemaMeasured: boolean }}
 */
function serializeToolFace(tool) {
  const name = typeof tool?.name === 'string' ? tool.name : ''
  const description = typeof tool?.description === 'string' ? tool.description : ''
  const parameters = tool?.parameters
  const hasParameters = parameters !== undefined && parameters !== null

  if (hasParameters) {
    try {
      const serialized = JSON.stringify({ name, description, parameters })
      if (typeof serialized === 'string') return { serialized, schemaMeasured: true }
    } catch {
      // Fall back to name + description when parameters contain circular refs or BigInt.
    }
  }

  const fallback = JSON.stringify({ name, description })
  return {
    serialized: typeof fallback === 'string' ? fallback : '{"name":"","description":""}',
    schemaMeasured: !hasParameters,
  }
}

/**
 * Estimate the per-turn definition footprint of a single tool.
 * @param {unknown} tool
 * @returns {{ chars: number, estimatedTokens: number, deferred: boolean, schemaMeasured: boolean }}
 */
export function estimateToolFootprint(tool) {
  if (!isRecord(tool)) {
    return { chars: 0, estimatedTokens: 0, deferred: false, schemaMeasured: false }
  }
  const { serialized, schemaMeasured } = serializeToolFace(tool)
  return {
    chars: serialized.length,
    estimatedTokens: estimateTokensFromText(serialized),
    deferred: tool.deferLoading === true,
    schemaMeasured,
  }
}

/**
 * Aggregate tool footprints, keeping always-loaded and deferred tools separate.
 * Only `deferred === false` tools consume prompt context on every turn.
 * @param {Array<{ chars?: number, estimatedTokens?: number, deferred?: boolean }>} footprints
 * @returns {{
 *   alwaysLoadedTools: number,
 *   deferredTools: number,
 *   alwaysLoadedChars: number,
 *   alwaysLoadedTokens: number,
 *   deferredChars: number,
 *   deferredTokens: number,
 * }}
 */
export function sumFootprints(footprints) {
  let alwaysLoadedTools = 0
  let deferredTools = 0
  let alwaysLoadedChars = 0
  let alwaysLoadedTokens = 0
  let deferredChars = 0
  let deferredTokens = 0

  if (!Array.isArray(footprints)) {
    return {
      alwaysLoadedTools,
      deferredTools,
      alwaysLoadedChars,
      alwaysLoadedTokens,
      deferredChars,
      deferredTokens,
    }
  }

  for (const item of footprints) {
    if (!isRecord(item)) continue
    const chars = Number.isFinite(item.chars) && item.chars >= 0 ? item.chars : 0
    const tokens = Number.isFinite(item.estimatedTokens) && item.estimatedTokens >= 0 ? item.estimatedTokens : 0
    if (item.deferred === true) {
      deferredTools += 1
      deferredChars += chars
      deferredTokens += tokens
    } else {
      alwaysLoadedTools += 1
      alwaysLoadedChars += chars
      alwaysLoadedTokens += tokens
    }
  }

  return {
    alwaysLoadedTools,
    deferredTools,
    alwaysLoadedChars,
    alwaysLoadedTokens,
    deferredChars,
    deferredTokens,
  }
}
