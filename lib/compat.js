/**
 * DSH 0.3 compatibility gate, era labels, repair guidance and the on-demand
 * npm release-date cache.
 *
 * This module is deliberately dependency-free. It implements the subset of
 * semver that the DSH 0.3 bundle gate needs (comparators, caret, tilde,
 * x-ranges, hyphen ranges, `||`, prerelease ordering and the
 * `includePrerelease` switch) instead of pulling a new npm package into the
 * plugin's dependency list.
 *
 * The nine gate rules from the task-12 SSOT are implemented in
 * `evaluatePluginCompatibility()`:
 *  1. the runtime version is supplied by the host adapter (never a shell or a
 *     profile copy);
 *  2. a present top-level `engines.dsh` is authoritative and peerDependencies
 *     are ignored;
 *  3. without `engines.dsh`, every `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*`
 *     peer must pass (other peers are ignored);
 *  4. the real gate uses `{ includePrerelease: true }`; a second check against
 *     the stripped stable version flags an `rc-risk`;
 *  5. `workspace:^` / `workspace:~` / `workspace:*` peers mean the current
 *     runtime version;
 *  6. empty, invalid or `workspace:` engines ranges fail;
 *  7. `dsh.engines` is never used for the gate;
 *  8. a missing `dsh.client.inject` is harmless;
 *  9. sleeping / load-failed / exempted / profile-shadowed states are kept
 *     distinct.
 *
 * @module dsh-plugin-slim/compat
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const NUMERIC_IDENTIFIER = /^\d+$/
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
const PARTIAL_PATTERN =
  /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const CONCRETE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

/** Static milestone anchors used by the era labels. */
export const MILESTONES = Object.freeze([
  {
    id: 'ds-v4.1-flash-1214',
    kind: 'model',
    label: 'DeepSeek-V4.1-Flash-1214',
    date: '2026-12-14',
    impact: '原生强 Computer Use 与高效并行工具调用，旧桌面 GUI 自动化与低效外挂易冗余',
  },
  {
    id: 'dsh-0.3',
    kind: 'dsh',
    label: 'DSH 0.3.0',
    date: '2026-12-13',
    impact: '启用硬性版本门禁并原生内置 Computer Use 等多项能力，旧 0.2 插件易失效或重叠',
  },
  {
    id: 'ds-v4.1-suite',
    kind: 'model',
    label: 'DeepSeek-V4.1 原生套件',
    date: '2026-11-13',
    impact: '原生支持多模态视觉、联网搜索与文档解析，同类旧外挂易冗余',
  },
  {
    id: 'ds-v4',
    kind: 'model',
    label: 'DeepSeek-V4 时代',
    date: '2026-04-24',
    impact: '百万上下文与原生推理普及，V3 时代保姆式脚手架插件易降质',
  },
  {
    id: 'dsh-0.2',
    kind: 'dsh',
    label: 'DSH 0.2.0',
    date: '2026-01-01',
    impact: '多 profile 架构分水岭，0.1 时代老插件易路径失配',
  },
])

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Describe an error without a stack. @param {unknown} error */
function describeError(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = String(error)
  return text === '' ? 'unknown error' : text
}

/**
 * Error carrying the npm-network failure classification used by the single
 * transient retry: only timeouts, network jitter and HTTP 429/5xx retry once;
 * HTTP 404 (not published) and malformed responses fail fast.
 * @param {string} message
 * @param {{ retryable?: boolean, unpublished?: boolean, status?: number }} [flags]
 */
function registryError(message, flags = {}) {
  const error = new Error(message)
  if (flags.retryable === true) error.retryable = true
  if (flags.unpublished === true) error.unpublished = true
  if (typeof flags.status === 'number') error.status = flags.status
  return error
}

/** @param {unknown} error @returns {boolean} */
function isRetryableRegistryError(error) {
  return isRecord(error) && error.retryable === true
}

/** Normalize a date-ish value into an ISO string, or null. @param {unknown} value */
function isoDateOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

/* ------------------------------------------------------------------------- *
 * semver
 * ------------------------------------------------------------------------- */

/** @param {string} a @param {string} b @returns {number} */
function comparePrereleaseIdentifiers(a, b) {
  const aNumeric = NUMERIC_IDENTIFIER.test(a)
  const bNumeric = NUMERIC_IDENTIFIER.test(b)
  if (aNumeric && bNumeric) return Number(a) - Number(b)
  if (aNumeric) return -1
  if (bNumeric) return 1
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/** @param {string[]} a @param {string[]} b @returns {number} */
function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const compared = comparePrereleaseIdentifiers(a[index], b[index])
    if (compared !== 0) return compared
  }
  if (a.length === b.length) return 0
  return a.length < b.length ? -1 : 1
}

/**
 * Parse a complete semantic version (build metadata ignored).
 * @param {unknown} input
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[], raw: string } | null}
 */
function parseVersion(input) {
  if (typeof input !== 'string') return null
  const match = VERSION_PATTERN.exec(input.trim())
  if (match === null) return null
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  if (prerelease.some((identifier) => identifier === '')) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    raw: input.trim(),
  }
}

/** @param {number} major @param {number} minor @param {number} patch @param {string[]} [prerelease] */
function makeVersion(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease: [...prerelease], raw: versionLabel(major, minor, patch, prerelease) }
}

/** @param {number} major @param {number} minor @param {number} patch @param {string[]} [prerelease] */
function versionLabel(major, minor, patch, prerelease = []) {
  const base = major + '.' + minor + '.' + patch
  return prerelease.length > 0 ? base + '-' + prerelease.join('.') : base
}

/** @param {ReturnType<typeof makeVersion>} a @param {ReturnType<typeof makeVersion>} b */
function compareVersions(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  return comparePrerelease(a.prerelease, b.prerelease)
}

/**
 * Compare two complete semantic versions (build metadata ignored, a leading
 * `v` accepted like `satisfiesSemver`). Returns a numeric difference: negative
 * when `left` is older, positive when newer, `0` when equal. Invalid input on
 * either side returns null instead of a misleading ordering.
 * @param {unknown} left @param {unknown} right
 * @returns {number | null}
 */
export function compareSemver(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return null
  return compareVersions(a, b)
}

/** @param {ReturnType<typeof makeVersion>} a @param {ReturnType<typeof makeVersion>} b */
function sameTuple(a, b) {
  return a.major === b.major && a.minor === b.minor && a.patch === b.patch
}

/**
 * Parse a possibly partial version used inside a range. Missing / x / X / *
 * components become null. Returns null for an invalid partial.
 * @param {unknown} input
 */
function parsePartial(input) {
  if (typeof input !== 'string') return null
  const match = PARTIAL_PATTERN.exec(input.trim())
  if (match === null) return null
  const readPart = (part) => {
    if (part === undefined) return null
    if (part === 'x' || part === 'X' || part === '*') return null
    return NUMERIC_IDENTIFIER.test(part) ? Number(part) : null
  }
  const major = readPart(match[1])
  const minor = readPart(match[2])
  const patch = readPart(match[3])
  const wildcardPart = (part) => part === undefined || part === 'x' || part === 'X' || part === '*'
  // `*.1` / `1.x.2` are not meaningful ranges, while `1.x.x` is a normal
  // x-range and must stay valid.
  if (match[2] !== undefined && major === null && !wildcardPart(match[2])) return null
  if (match[3] !== undefined && minor === null && !wildcardPart(match[3])) return null
  let prerelease = []
  if (match[4] !== undefined) {
    if (patch === null) return null
    prerelease = match[4].split('.')
    if (prerelease.some((identifier) => identifier === '')) return null
  }
  return { major, minor, patch, prerelease }
}

/** @param {unknown} raw */
function isWildcardToken(raw) {
  return raw === '*' || raw === 'x' || raw === 'X'
}

/**
 * Expand one comparator into primitive comparison rows, mirroring
 * node-semver's strict range grammar (including `includePrerelease` adding
 * `-0` to partial lower bounds).
 * @param {string} op
 * @param {ReturnType<typeof parsePartial>} partial
 * @param {boolean} [includePrerelease]
 * @returns {Array<{ op: string, version: ReturnType<typeof makeVersion> }> | null}
 */
function expandComparator(op, partial, includePrerelease = false) {
  if (!isRecord(partial)) return null
  const { major, minor, patch, prerelease } = partial
  const z = includePrerelease === true ? ['0'] : []
  if (major === null) {
    if (prerelease.length > 0) return null
    // node-semver: `>x` / `<x` matches nothing; other wildcard forms match any.
    if (op === '>' || op === '<') return [{ op: '<', version: makeVersion(0, 0, 0, ['0']) }]
    return []
  }
  const lowerMinor = minor ?? 0
  const lowerPatch = patch ?? 0
  const lower = makeVersion(major, lowerMinor, lowerPatch, prerelease)
  const lowerZero = makeVersion(major, lowerMinor, lowerPatch, z)
  const nextMajor = makeVersion(major + 1, 0, 0, ['0'])
  const nextMinor = minor === null ? null : makeVersion(major, minor + 1, 0, ['0'])

  switch (op) {
    case '=':
      if (minor === null) return [{ op: '>=', version: lowerZero }, { op: '<', version: nextMajor }]
      if (patch === null) return [{ op: '>=', version: lowerZero }, { op: '<', version: nextMinor }]
      return [{ op: '=', version: lower }]
    case '>=':
      if (minor === null || patch === null) return [{ op: '>=', version: lowerZero }]
      return [{ op: '>=', version: lower }]
    case '>':
      if (minor === null) return [{ op: '>=', version: makeVersion(major + 1, 0, 0, z) }]
      if (patch === null) return [{ op: '>=', version: makeVersion(major, minor + 1, 0, z) }]
      return [{ op: '>', version: lower }]
    case '<':
      if (minor === null) return [{ op: '<', version: makeVersion(major, 0, 0, ['0']) }]
      if (patch === null) return [{ op: '<', version: makeVersion(major, minor, 0, ['0']) }]
      return [{ op: '<', version: lower }]
    case '<=':
      if (minor === null) return [{ op: '<', version: nextMajor }]
      if (patch === null) return [{ op: '<', version: nextMinor }]
      return [{ op: '<=', version: lower }]
    case '^': {
      let upper
      if (minor === null) upper = nextMajor
      else if (major > 0) upper = nextMajor
      else if (minor > 0) upper = makeVersion(0, minor + 1, 0, ['0'])
      else if (patch === null) upper = makeVersion(0, 1, 0, ['0'])
      else upper = makeVersion(0, 0, patch + 1, ['0'])
      const lowerVersion = minor === null || patch === null ? lowerZero : lower
      return [{ op: '>=', version: lowerVersion }, { op: '<', version: upper }]
    }
    case '~': {
      const upper = minor === null ? nextMajor : makeVersion(major, minor + 1, 0, ['0'])
      const lowerVersion = minor === null || patch === null ? lowerZero : lower
      return [{ op: '>=', version: lowerVersion }, { op: '<', version: upper }]
    }
    default:
      return null
  }
}

/**
 * Expand a whole-branch hyphen range (`1.2.3 - 2.3.4`) into primitive
 * comparators. Mirrors node-semver's hyphen replacement, including the
 * `includePrerelease` lower `-0` and exclusive upper bound.
 * @param {string} leftText @param {string} rightText @param {boolean} [includePrerelease]
 */
function expandHyphen(leftText, rightText, includePrerelease = false) {
  const left = parsePartial(leftText)
  const right = parsePartial(rightText)
  if (left === null || right === null) return null
  const inc = includePrerelease === true
  const z = inc ? ['0'] : []
  const comparators = []
  if (left.major !== null) {
    if (left.minor === null) {
      comparators.push({ op: '>=', version: makeVersion(left.major, 0, 0, z) })
    } else if (left.patch === null) {
      comparators.push({ op: '>=', version: makeVersion(left.major, left.minor, 0, z) })
    } else if (left.prerelease.length > 0) {
      comparators.push({
        op: '>=',
        version: makeVersion(left.major, left.minor, left.patch, left.prerelease),
      })
    } else {
      comparators.push({
        op: '>=',
        version: makeVersion(left.major, left.minor, left.patch, z),
      })
    }
  }
  if (right.major !== null) {
    if (right.minor === null) {
      comparators.push({ op: '<', version: makeVersion(right.major + 1, 0, 0, ['0']) })
    } else if (right.patch === null) {
      comparators.push({ op: '<', version: makeVersion(right.major, right.minor + 1, 0, ['0']) })
    } else if (right.prerelease.length > 0) {
      comparators.push({
        op: '<=',
        version: makeVersion(right.major, right.minor, right.patch, right.prerelease),
      })
    } else if (inc) {
      comparators.push({
        op: '<',
        version: makeVersion(right.major, right.minor, right.patch + 1, ['0']),
      })
    } else {
      comparators.push({
        op: '<=',
        version: makeVersion(right.major, right.minor, right.patch, []),
      })
    }
  }
  return comparators
}

/**
 * Parse a whitespace separated comparator list (no `||`, no hyphen, no
 * comma). Invalid tokens fail the whole range like node-semver strict mode.
 * @param {string} source
 * @param {boolean} [includePrerelease]
 * @returns {Array<{ op: string, version: ReturnType<typeof makeVersion> }> | null}
 */
function parseSimpleComparators(source, includePrerelease = false) {
  const tokens = source
    .replace(/(>=|<=|>|<|=|\^|~>|~)\s+/g, '$1')
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '')
  const comparators = []
  for (const token of tokens) {
    if (isWildcardToken(token)) continue
    const match = /^(>=|<=|>|<|=|\^|~>|~)?\s*(.+)$/.exec(token)
    if (match === null) return null
    let op = match[1] ?? '='
    if (op === '~>') op = '~'
    const partial = parsePartial(match[2])
    if (partial === null) return null
    const expanded = expandComparator(op, partial, includePrerelease)
    if (expanded === null) return null
    comparators.push(...expanded)
  }
  return comparators
}

/**
 * Parse one `||` branch. A hyphen range must cover the whole branch; mixing
 * it with other comparators is invalid, matching node-semver's anchored
 * `HYPHENRANGE` grammar.
 * @param {string} source
 * @param {boolean} [includePrerelease]
 * @returns {Array<{ op: string, version: ReturnType<typeof makeVersion> }> | null}
 */
function parseComparatorSet(source, includePrerelease = false) {
  const text = source.trim()
  if (text === '') return []
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text)
  if (hyphen !== null) return expandHyphen(hyphen[1], hyphen[2], includePrerelease)
  return parseSimpleComparators(text, includePrerelease)
}

/** @param {ReturnType<typeof makeVersion>} version @param {{ op: string, version: ReturnType<typeof makeVersion> }} comparator */
function testComparator(version, comparator) {
  const compared = compareVersions(version, comparator.version)
  switch (comparator.op) {
    case '=':
      return compared === 0
    case '>':
      return compared > 0
    case '>=':
      return compared >= 0
    case '<':
      return compared < 0
    case '<=':
      return compared <= 0
    default:
      return false
  }
}

/**
 * @param {ReturnType<typeof makeVersion>} version
 * @param {Array<{ op: string, version: ReturnType<typeof makeVersion> }>} comparators
 * @param {boolean} includePrerelease
 */
function testComparatorSet(version, comparators, includePrerelease) {
  for (const comparator of comparators) {
    if (!testComparator(version, comparator)) return false
  }
  if (includePrerelease === true) return true
  if (version.prerelease.length === 0) return true
  // npm semver: a prerelease version only matches a comparator set that
  // explicitly mentions a prerelease of the same major.minor.patch tuple.
  return comparators.some(
    (comparator) => comparator.version.prerelease.length > 0 && sameTuple(comparator.version, version),
  )
}

/**
 * Whether `version` satisfies `range`.
 *
 * Supports `>= <= > < =`, caret, tilde, `*`/`x`/`X`, partial versions, hyphen
 * ranges, whitespace AND, `||` OR and the npm prerelease gate. The grammar is
 * strict like node-semver: commas and mixed hyphen/comparator ranges are
 * invalid, and any invalid `||` branch invalidates the whole range.
 *
 * @param {unknown} version
 * @param {unknown} range
 * @param {{ includePrerelease?: boolean }} [options]
 * @returns {boolean}
 */
export function satisfiesSemver(version, range, options = {}) {
  const parsedVersion = parseVersion(version)
  if (parsedVersion === null) return false
  if (typeof range !== 'string') return false
  const includePrerelease = isRecord(options) && options.includePrerelease === true
  const branches = range.split('||')
  const parsedBranches = []
  for (const branch of branches) {
    const comparators = parseComparatorSet(branch, includePrerelease)
    if (comparators === null) return false
    parsedBranches.push(comparators)
  }
  for (const comparators of parsedBranches) {
    if (testComparatorSet(parsedVersion, comparators, includePrerelease)) return true
  }
  return false
}

/**
 * Stable `major.minor.patch` of a parseable version (prerelease stripped,
 * e.g. `0.4.0-rc.1` -> `0.4.0`), or null when the version cannot be parsed.
 * @param {unknown} version
 * @returns {string | null}
 */
export function stableVersionOf(version) {
  const parsed = parseVersion(version)
  if (parsed === null) return null
  return parsed.major + '.' + parsed.minor + '.' + parsed.patch
}

/**
 * Dynamic `major.minor` label of a parseable version (e.g. `0.4.0-rc.1` ->
 * `0.4`, `0.3.0-rc.1` -> `0.3`), or null when the version cannot be parsed.
 * @param {unknown} version
 * @returns {string | null}
 */
export function minorLabelOf(version) {
  const parsed = parseVersion(version)
  if (parsed === null) return null
  return parsed.major + '.' + parsed.minor
}

/* ------------------------------------------------------------------------- *
 * DSH gate
 * ------------------------------------------------------------------------- */

/** @param {unknown} value */
function dshPeerEntries(value) {
  if (!isRecord(value)) return []
  const out = []
  for (const [name, range] of Object.entries(value)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
      out.push([name, range])
    }
  }
  return out
}

/** @param {unknown} value */
function isWorkspaceRange(value) {
  return typeof value === 'string' && /^workspace:(?:\^|~|\*)$/.test(value)
}

/**
 * Resolve one peer range. `workspace:^` / `~` / `*` means the current runtime
 * version (rule 5).
 * @param {unknown} range @param {string} runtimeVersion
 */
function peerRangeSatisfied(range, runtimeVersion) {
  if (typeof range !== 'string' || range.trim() === '') return false
  if (isWorkspaceRange(range)) {
    return satisfiesSemver(runtimeVersion, runtimeVersion, { includePrerelease: true })
  }
  return satisfiesSemver(runtimeVersion, range, { includePrerelease: true })
}

/**
 * @param {unknown} range @param {string} runtimeVersion
 * @returns {boolean}
 */
function enginesRangeSatisfied(range, runtimeVersion) {
  if (typeof range !== 'string' || range.trim() === '') return false
  if (range.trim().startsWith('workspace:')) return false
  return satisfiesSemver(runtimeVersion, range, { includePrerelease: true })
}

/**
 * All requirement rows that currently pass. Used for the rc-risk second check.
 * @param {{ type: 'engines' | 'peers', range?: string, peers?: [string, unknown][] }} requirement
 * @param {string} version
 */
function requirementSatisfied(requirement, version) {
  if (requirement.type === 'engines') return enginesRangeSatisfied(requirement.range, version)
  for (const [, range] of requirement.peers) {
    if (!peerRangeSatisfied(range, version)) return false
  }
  return true
}

/**
 * Exemption key/value lookup. `exemptions` is the parsed
 * `<profile>/compatibility.json` object: `{ "name@version": ["runtime"] }`.
 * @param {unknown} exemptions @param {string} name @param {string} version @param {string} runtimeVersion
 */
function isExempted(exemptions, name, version, runtimeVersion) {
  if (name === '' || version === '' || runtimeVersion === '') return false
  const key = name + '@' + version
  let value
  if (exemptions instanceof Map) value = exemptions.get(key)
  else if (isRecord(exemptions)) value = exemptions[key]
  if (Array.isArray(value)) return value.some((entry) => entry === runtimeVersion)
  if (typeof value === 'string') return value === runtimeVersion
  return false
}

/**
 * Whether one plugin row is part of the DSH installation bundle.
 *
 * `dsh.bundle` is a standard Cordis bundle field carried by ordinary community
 * plugins too, so it is deliberately NOT part of this decision. Only explicit
 * installation markers are trusted.
 * @param {Record<string, unknown>} manifest
 * @returns {boolean}
 */
export function installationBundleOf(manifest) {
  if (!isRecord(manifest)) return false
  if (manifest.installationBundle === true) return true
  if (manifest.builtin === true) return true
  if (manifest.origin === 'installation') return true
  if (manifest.source === 'installation') return true
  return false
}

/**
 * Evaluate one plugin manifest against the current DSH runtime.
 *
 * `manifest` may be a package.json-shaped object or a host entry. The optional
 * runtime fields `enabled`, `fiberPhase`, `shadowedByProfile`,
 * `profileVersion`, `installVersion` and `profileName` implement rule 9.
 *
 * @param {unknown} manifest
 * @param {unknown} runtimeVersion
 * @param {unknown} [exemptions]
 * @returns {{
 *   status: 'ok' | 'bundle-skipped' | 'row-denied' | 'load-failed' | 'rc-risk' | 'exempted' | 'sleeping' | 'unknown',
 *   layer: 'bundle' | 'row' | 'runtime' | null,
 *   requirementLabel: string | null,
 *   unmet: Record<string, string>,
 *   shadowedByProfile: boolean,
 *   installationBundle: boolean,
 *   reason: string | null,
 *   repairHint: string | null,
 *   upgradeCommand: string | null,
 *   exemptCommand: string | null,
 *   covers03: boolean,
 *   coversStable: boolean,
 *   originalStatus?: string,
 * }}
 */
export function evaluatePluginCompatibility(manifest, runtimeVersion, exemptions) {
  const row = isRecord(manifest) ? manifest : {}
  const runtime = textOf(runtimeVersion)
  const name = textOf(row.name) || textOf(row.entryId)
  const version = textOf(row.version)
  const installationBundle = installationBundleOf(row)
  const shadowedByProfile = row.shadowedByProfile === true
  const base = {
    status: 'unknown',
    layer: null,
    requirementLabel: null,
    unmet: {},
    shadowedByProfile,
    installationBundle,
    reason: null,
    repairHint: null,
    upgradeCommand: null,
    exemptCommand: null,
    covers03: false,
    coversStable: false,
  }
  if (runtime === '' || parseVersion(runtime) === null) {
    const compat = { ...base, reason: '无法确定当前 DSH 运行时版本，暂不能判定插件兼容性' }
    const guidance = buildRepairGuidance({
      entry: row,
      compat,
      profileName: textOf(row.profileName),
      runtimeVersion: runtime,
    })
    return { ...compat, ...guidance }
  }

  // Rule 9: a plugin the user has actively slept is not a gate failure. The
  // configured state (`configuredEnabled === false`) also covers a just-slept
  // row waiting for a restart. A profile-dependency-only row (discovered
  // because the 0.3 gate skipped it out of the loader view) with a configured
  // enabled state is "unloaded", not user-slept: it must still be evaluated
  // against the gate so it naturally becomes bundle-skipped / row-denied.
  if (row.configuredEnabled === false || (row.enabled === false && row.fromProfileDepsOnly !== true)) {
    const compat = { ...base, status: 'sleeping', reason: '插件当前处于用户休眠状态' }
    const guidance = buildRepairGuidance({
      entry: row,
      compat,
      profileName: textOf(row.profileName),
      runtimeVersion: runtime,
    })
    return { ...compat, ...guidance }
  }

  const engines = isRecord(row.engines) ? row.engines : null
  const hasTopLevelEnginesDsh = engines !== null && engines.dsh !== undefined
  const peers = dshPeerEntries(row.peerDependencies)

  /** @type {{ type: 'engines', range: unknown } | { type: 'peers', peers: [string, unknown][] } | null} */
  let requirement = null
  let layer = null
  let requirementLabel = null
  let unmet = {}
  let satisfied = true

  if (hasTopLevelEnginesDsh) {
    // Rule 2: top-level engines.dsh is authoritative; peerDependencies are
    // completely ignored. Rule 7: dsh.engines is never used.
    requirement = { type: 'engines', range: engines.dsh }
    layer = 'bundle'
    requirementLabel = 'engines.dsh ' + String(engines.dsh ?? '')
    satisfied = enginesRangeSatisfied(engines.dsh, runtime)
    if (!satisfied) unmet = { 'engines.dsh': String(engines.dsh ?? '') }
  } else if (peers.length > 0) {
    // Rule 3: every @deepseek-ai/dsh / @deepseek-ai/dsh-* peer must pass;
    // non-DSH peers such as react or @deepseek-ai/cordis are ignored.
    requirement = { type: 'peers', peers }
    layer = 'row'
    requirementLabel = peers.map(([peerName, range]) => peerName + ' ' + String(range ?? '')).join('; ')
    for (const [peerName, range] of peers) {
      if (!peerRangeSatisfied(range, runtime)) {
        satisfied = false
        unmet[peerName] = String(range ?? '')
      }
    }
  }

  let status = 'ok'
  let reason = null
  if (requirement !== null && !satisfied) {
    status = requirement.type === 'engines' ? 'bundle-skipped' : 'row-denied'
    reason =
      requirement.type === 'engines'
        ? 'engines.dsh 要求 ' + String(requirement.range ?? '') + '，不满足当前 DSH ' + runtime
        : 'peerDependencies 要求 ' + requirementLabel + '，不满足当前 DSH ' + runtime
  }

  // Rule 4: the real gate uses includePrerelease:true. When the current
  // prerelease passes but the stripped stable version would not, the plugin is
  // a timer bomb for the upcoming stable release of this minor line.
  const stable = stableVersionOf(runtime)
  if (status === 'ok' && requirement !== null && stable !== null && !requirementSatisfied(requirement, stable)) {
    const minorLabel = minorLabelOf(stable) || '0.3'
    status = 'rc-risk'
    reason =
      '当前 DSH ' +
      runtime +
      ' 可通过版本门禁，但 ' +
      minorLabel +
      ' 正式版（' +
      stable +
      '）将不满足 ' +
      String(requirementLabel ?? '') +
      '，存在升级后失效风险'
  }

  let originalStatus = null
  // Rule 9: compatibility.json exemption turns a known risk into an explicit,
  // visible exemption instead of silently hiding it.
  if ((status === 'bundle-skipped' || status === 'row-denied' || status === 'rc-risk') && isExempted(exemptions, name, version, runtime)) {
    originalStatus = status
    status = 'exempted'
    reason =
      '该版本已在 compatibility.json 登记风险豁免（' +
      name +
      '@' +
      version +
      ' → ' +
      runtime +
      '）；原始门禁结论：' +
      originalStatus
  }

  // Rule 9: enabled + gate passed + fiberPhase null is a runtime load failure.
  if (status === 'ok' && row.enabled === true && row.fiberPhase === null) {
    status = 'load-failed'
    layer = 'runtime'
    reason = '插件已启用且版本门禁通过，但运行时未激活（fiberPhase 为空）'
  }

  // Rule 9: a profile copy shadowing the install directory is denied at the
  // row layer, unless a more severe gate failure is already known.
  if ((status === 'ok' || status === 'rc-risk') && shadowedByProfile === true) {
    status = 'row-denied'
    layer = 'row'
    const profileVersion = textOf(row.profileVersion)
    const installVersion = textOf(row.installVersion)
    reason =
      'profile 内存在同名包的其他副本，实际加载版本可能不是安装目录版本' +
      (profileVersion !== '' || installVersion !== ''
        ? '（profile ' + (profileVersion || '?') + ' / 安装目录 ' + (installVersion || '?') + '）'
        : '')
  }

  // A request that explicitly asks for 0.3 support is useful even when the
  // current runtime is 0.2.x. `coversStable` checks the current minor line's
  // `.0` stable version (with the historical 0.3.0 fallback below 0.3).
  let covers03 = false
  let coversStable = false
  if (status === 'ok' && requirement !== null) {
    covers03 = requirementSatisfied(requirement, '0.3.0')
    const parsedRuntime = parseVersion(runtime)
    const runtimeComparison = compareSemver(runtime, '0.3.0-0')
    const targetStable =
      parsedRuntime !== null && runtimeComparison !== null && runtimeComparison >= 0
        ? parsedRuntime.major + '.' + parsedRuntime.minor + '.0'
        : '0.3.0'
    coversStable = requirementSatisfied(requirement, targetStable)
  }

  const compat = {
    ...base,
    status,
    layer,
    requirementLabel,
    unmet,
    reason,
    covers03,
    coversStable,
    ...(originalStatus === null ? {} : { originalStatus }),
  }
  const guidance = buildRepairGuidance({
    entry: row,
    compat,
    profileName: textOf(row.profileName),
    runtimeVersion: runtime,
  })
  return { ...compat, ...guidance }
}

/* ------------------------------------------------------------------------- *
 * Era tags and repair guidance
 * ------------------------------------------------------------------------- */

const TONE_ORDER = Object.freeze({ danger: 0, warn: 1, info: 2, ok: 3 })
const V4_DATE = '2026-04-24T00:00:00.000Z'
const V41_DATE = '2026-11-13T00:00:00.000Z'

/**
 * Build at most two era tags for one plugin row.
 *
 * Only a real npm `publishedAt` may produce a date tag; a local install mtime
 * is never passed here as a publication date.
 *
 * @param {{ compat?: object, publishedAt?: unknown, runtimeVersion?: unknown }} input
 * @returns {Array<{ id: string, label: string, tone: 'danger' | 'warn' | 'info' | 'ok' }>}
 */
export function buildEraTags(input = {}) {
  const options = isRecord(input) ? input : {}
  const compat = isRecord(options.compat) ? options.compat : {}
  const runtimeVersion = textOf(options.runtimeVersion) || textOf(compat.runtimeVersion)
  const minorLabel = minorLabelOf(runtimeVersion) || '0.3'
  const candidates = []
  if (compat.status === 'bundle-skipped' || compat.status === 'row-denied') {
    candidates.push({ id: 'pre-dsh-0.3', label: '不兼容当前 DSH', tone: 'danger' })
  }
  if (compat.status === 'rc-risk') {
    candidates.push({ id: 'rc-risk', label: minorLabel + ' 正式版前失效风险', tone: 'warn' })
  }
  const runtimeComparison03 = runtimeVersion === '' ? null : compareSemver(runtimeVersion, '0.3.0-0')
  const atLeast03 = runtimeComparison03 !== null && runtimeComparison03 >= 0
  const readyMinorLabel = atLeast03 ? minorLabel : '0.3'
  const runtimeComparison = runtimeVersion === '' ? null : compareSemver(runtimeVersion, '0.4.0-0')
  const atLeast04 = runtimeComparison !== null && runtimeComparison >= 0
  const readyForCurrentStable = atLeast04
    ? typeof compat.coversStable === 'boolean'
      ? compat.coversStable === true
      : compat.covers03 === true
    : compat.covers03 === true
  if (compat.status === 'ok' && readyForCurrentStable) {
    candidates.push({ id: 'dsh-0.3-ready', label: '已适配 DSH ' + readyMinorLabel, tone: 'ok' })
  }
  const publishedTime = isoDateOf(options.publishedAt)
  if (publishedTime !== null) {
    if (publishedTime < V4_DATE) {
      candidates.push({ id: 'pre-ds-v4', label: '发布于 V4 时代前', tone: 'warn' })
    } else if (publishedTime < V41_DATE) {
      candidates.push({ id: 'pre-ds-v4.1', label: '发布于 V4.1 原生套件前', tone: 'info' })
    }
  }
  candidates.sort((left, right) => {
    const leftRank = TONE_ORDER[left.tone] ?? 9
    const rightRank = TONE_ORDER[right.tone] ?? 9
    if (leftRank !== rightRank) return leftRank - rightRank
    return 0
  })
  return candidates.slice(0, 2)
}

/**
 * Build actionable repair strings for one compatibility result.
 *
 * @param {{ entry?: object, compat?: object, profileName?: unknown }} input
 * @returns {{ repairHint: string | null, upgradeCommand: string | null, exemptCommand: string | null }}
 */
export function buildRepairGuidance(input = {}) {
  const options = isRecord(input) ? input : {}
  const entry = isRecord(options.entry) ? options.entry : {}
  const compat = isRecord(options.compat) ? options.compat : {}
  const profileName = textOf(options.profileName)
  const runtimeVersion =
    textOf(options.runtimeVersion) || textOf(compat.runtimeVersion) || textOf(entry.runtimeVersion)
  const name = textOf(entry.name) || textOf(entry.entryId)
  const version = textOf(entry.version)
  // DSH's `plugin` command enables passThroughOptions + requiredOption('--profile'),
  // so the profile option must come right after `dsh plugin` and before the
  // subcommand/positional arguments.
  const profilePrefix = profileName === '' ? 'dsh plugin ' : 'dsh plugin --profile ' + profileName + ' '
  const actionable =
    compat.status === 'bundle-skipped' || compat.status === 'row-denied' || compat.status === 'rc-risk'
  const runtimeComparison = runtimeVersion === '' ? null : compareSemver(runtimeVersion, '0.3.0-0')
  const supportsAllowVersion = runtimeComparison !== null && runtimeComparison >= 0
  const upgradeCommand =
    actionable && name !== '' && compat.installationBundle !== true
      ? profilePrefix + 'update ' + name
      : null
  const exemptCommand =
    actionable && name !== '' && version !== ''
      ? supportsAllowVersion
        ? profilePrefix +
          'allow-version ' +
          name +
          '@' +
          version +
          (runtimeVersion !== '' ? ' --dsh-version ' + runtimeVersion : '') +
          ' --accept-risk'
        : profilePrefix + 'exempt ' + name + '@' + version
      : null

  let repairHint = null
  switch (compat.status) {
    case 'bundle-skipped':
      repairHint = '当前 DSH 会跳过该插件的安装包：请升级到兼容版本，或在 compatibility.json 登记临时豁免后重启。'
      break
    case 'row-denied':
      repairHint =
        compat.shadowedByProfile === true
          ? 'profile 内存在同名包的旧副本，实际加载的可能不是安装目录版本：请删除或升级 profile/node_modules 中的旧副本后重启。'
          : '当前 DSH 会拒绝加载该插件行：请升级到兼容版本，或在 compatibility.json 登记临时豁免后重启。'
      break
    case 'rc-risk': {
      const stable = stableVersionOf(runtimeVersion)
      const minorLabel = minorLabelOf(stable)
      repairHint =
        stable !== null && minorLabel !== null
          ? '当前预发布版可加载，但 ' +
            minorLabel +
            ' 正式版会因版本范围过窄而失效：请升级到覆盖 ' +
            stable +
            ' 正式版的版本。'
          : '当前预发布版可加载，但正式版会因版本范围过窄而失效：请升级到覆盖对应正式版的版本。'
      break
    }
    case 'load-failed':
      repairHint = '版本门禁通过但运行时未激活：请查看宿主日志中的加载错误并重启 DSH。'
      break
    case 'exempted':
      repairHint = '该版本已登记风险豁免；升级到兼容版本后可移除豁免。'
      break
    case 'sleeping':
      repairHint = '插件当前处于用户休眠状态；唤醒前请确认版本兼容。'
      break
    case 'unknown':
      repairHint = '无法确定当前 DSH 运行时版本，暂不能判定兼容性；请确认宿主版本后重试。'
      break
    default:
      repairHint = null
  }
  return { repairHint, upgradeCommand, exemptCommand }
}

/* ------------------------------------------------------------------------- *
 * npm release-date cache
 * ------------------------------------------------------------------------- */

/**
 * `<dataRoot>/release-cache.json` path. A path ending in `.json` is treated as
 * the cache file itself so tests can pass a temp file directly.
 * @param {unknown} cacheDir
 * @returns {string}
 */
export function releaseCachePath(cacheDir) {
  const root = textOf(cacheDir)
  if (root === '') return ''
  return /\.json$/i.test(root) ? root : join(root, 'release-cache.json')
}

/**
 * Keep only a concrete `x.y.z[-pre]` version. Ranges, tags, `v` prefixes and
 * non-strings are dropped, so callers can trust every preserved value.
 * @param {unknown} value @returns {string | null}
 */
function concreteVersionOf(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || !CONCRETE_VERSION.test(text)) return null
  return parseVersion(text) === null ? null : text
}

/**
 * @param {unknown} value
 * @returns {{
 *   publishedAt: string,
 *   checkedAt: string,
 *   latestVersion?: string,
 *   compatibleLatestVersion?: string | null,
 *   compatibleCheckedRuntime?: string,
 * } | null}
 */
function normalizeReleaseCacheEntry(value) {
  if (!isRecord(value)) return null
  const publishedAt = isoDateOf(value.publishedAt)
  const checkedAt = isoDateOf(value.checkedAt)
  if (publishedAt === null || checkedAt === null) return null
  const entry = { publishedAt, checkedAt }
  // `latestVersion` is optional metadata (self-update hint), never a reason to
  // drop an otherwise valid publication-date row.
  const latestVersion = concreteVersionOf(value.latestVersion)
  if (latestVersion !== null) entry.latestVersion = latestVersion
  // Compatibility result metadata is optional and self-describing: an explicit
  // `null` means "checked, no compatible newer version", while an absent key
  // means "never checked (or legacy cache row)". Invalid shapes are dropped
  // instead of being coerced into either state.
  if (value.compatibleLatestVersion === null) {
    entry.compatibleLatestVersion = null
  } else {
    const compatibleLatestVersion = concreteVersionOf(value.compatibleLatestVersion)
    if (compatibleLatestVersion !== null) entry.compatibleLatestVersion = compatibleLatestVersion
  }
  const compatibleCheckedRuntime = textOf(value.compatibleCheckedRuntime)
  if (compatibleCheckedRuntime !== '') entry.compatibleCheckedRuntime = compatibleCheckedRuntime
  return entry
}

/**
 * Only `name@version -> { publishedAt, checkedAt, latestVersion?,
 * compatibleLatestVersion?, compatibleCheckedRuntime? }` rows survive a read.
 * @param {unknown} value
 * @returns {Record<string, {
 *   publishedAt: string,
 *   checkedAt: string,
 *   latestVersion?: string,
 *   compatibleLatestVersion?: string | null,
 *   compatibleCheckedRuntime?: string,
 * }>}
 */
function normalizeReleaseCache(value) {
  const source = isRecord(value) && isRecord(value.entries) ? value.entries : value
  const cache = {}
  if (!isRecord(source)) return cache
  for (const [key, entry] of Object.entries(source)) {
    if (key === '' || key.lastIndexOf('@') <= 0) continue
    const normalized = normalizeReleaseCacheEntry(entry)
    if (normalized !== null) cache[key] = normalized
  }
  return cache
}

/**
 * Read `<cacheDir>/release-cache.json`; missing/corrupt files degrade to `{}`.
 * @param {unknown} cacheDir
 * @returns {Promise<Record<string, {
 *   publishedAt: string,
 *   checkedAt: string,
 *   latestVersion?: string,
 *   compatibleLatestVersion?: string | null,
 *   compatibleCheckedRuntime?: string,
 * }>>}
 */
export async function readReleaseCache(cacheDir) {
  const path = releaseCachePath(cacheDir)
  if (path === '') return {}
  try {
    return normalizeReleaseCache(JSON.parse(await readFile(path, 'utf8')))
  } catch {
    return {}
  }
}

/**
 * Atomically write only the normalized release cache. Returns false instead of
 * throwing so a read-only data root never breaks a report.
 * @param {unknown} cacheDir
 * @param {unknown} value
 * @returns {Promise<boolean>}
 */
export async function writeReleaseCache(cacheDir, value) {
  const path = releaseCachePath(cacheDir)
  if (path === '') return false
  const cache = normalizeReleaseCache(value)
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp'
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temporary, JSON.stringify(cache, null, 2) + '\n', 'utf8')
    await rename(temporary, path)
    return true
  } catch {
    try {
      await unlink(temporary)
    } catch {
      // Best-effort cleanup of an orphaned temp file.
    }
    return false
  }
}

/* ------------------------------------------------------------------------- *
 * User-protected plugin ids
 * ------------------------------------------------------------------------- */

/** Hard storage limit of the user-protected list. */
export const MAX_USER_PROTECTED = 500

/**
 * `<dataRoot>/user-protected.json` path.
 * @param {unknown} dataRoot
 * @returns {string}
 */
export function userProtectedPath(dataRoot) {
  const root = textOf(dataRoot)
  return root === '' ? '' : join(root, 'user-protected.json')
}

/**
 * Normalize a user-protected id collection: strings only, trimmed, non-empty,
 * de-duplicated, lexicographically sorted and capped at 500 entries.
 *
 * Accepted shapes are a string array, `{ entries: string[] }` (the persisted
 * file shape), a Set, or any other non-string iterable. Corrupt values degrade
 * to an empty list instead of throwing.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeUserProtectedIds(value) {
  let source = []
  if (Array.isArray(value)) {
    source = value
  } else if (isRecord(value) && Array.isArray(value.entries)) {
    source = value.entries
  } else if (
    value !== null &&
    typeof value === 'object' &&
    typeof value[Symbol.iterator] === 'function'
  ) {
    try {
      source = [...value]
    } catch {
      source = []
    }
  }
  const seen = new Set()
  for (const item of source) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
  }
  return [...seen].sort().slice(0, MAX_USER_PROTECTED)
}

/**
 * Read `<dataRoot>/user-protected.json`. Both the versioned object shape and
 * the legacy plain string array are accepted; a missing/not-configured file is
 * a normal empty list, while a read failure or corrupt file throws instead of
 * silently disabling protection.
 * @param {unknown} dataRoot
 * @returns {Promise<string[]>}
 */
export async function readUserProtected(dataRoot) {
  const result = await readUserProtectedResult(dataRoot)
  if (result.ok === true) return result.ids
  throw new Error(result.error)
}

/**
 * Strict user-protected list read that distinguishes "not configured / no
 * file yet" (normal empty list) from a read failure / corrupt file. Routes use
 * this to fail closed on write operations while keeping the lenient
 * `readUserProtected` API for callers that only need a best-effort list.
 * @param {unknown} dataRoot
 * @returns {Promise<{ ok: true, ids: string[] } | { ok: false, error: string }>}
 */
export async function readUserProtectedResult(dataRoot) {
  const path = userProtectedPath(dataRoot)
  if (path === '') return { ok: true, ids: [] }
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return { ok: true, ids: [] }
    return { ok: false, error: '读取保护名单失败：' + describeError(error) }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: '保护名单文件 JSON 已损坏' }
  }
  if (Array.isArray(parsed)) return { ok: true, ids: normalizeUserProtectedIds(parsed) }
  if (isRecord(parsed) && Array.isArray(parsed.entries)) {
    return { ok: true, ids: normalizeUserProtectedIds(parsed.entries) }
  }
  return { ok: false, error: '保护名单文件结构无法识别' }
}

/**
 * Atomically persist the normalized user-protected list.
 *
 * The temporary file is created next to the target (same directory, therefore
 * the same filesystem) and renamed over it. A failure removes the temporary
 * file and returns false instead of throwing.
 * @param {unknown} dataRoot
 * @param {unknown} ids
 * @returns {Promise<boolean>}
 */
export async function writeUserProtected(dataRoot, ids) {
  const path = userProtectedPath(dataRoot)
  if (path === '') return false
  const entries = normalizeUserProtectedIds(ids)
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp'
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temporary, JSON.stringify({ version: 1, entries }, null, 2) + '\n', 'utf8')
    await rename(temporary, path)
    return true
  } catch {
    try {
      await unlink(temporary)
    } catch {
      // Best-effort cleanup of an orphaned temp file.
    }
    return false
  }
}

/** @param {unknown} value @returns {{ name: string, version: string, key: string } | null} */
function normalizePackageRef(value) {
  let name = ''
  let version = ''
  let spec = ''
  if (typeof value === 'string') {
    spec = value.trim()
    if (spec === '' || /^(?:file|link):/i.test(spec)) return null
    const at = spec.lastIndexOf('@')
    if (at > 0) {
      name = spec.slice(0, at).trim()
      version = spec.slice(at + 1).trim()
    } else {
      name = spec
    }
  } else if (isRecord(value)) {
    name = textOf(value.name)
    version = textOf(value.version)
    spec = textOf(value.spec)
  } else {
    return null
  }
  if (name === '' || /^(?:file|link):/i.test(name)) return null
  if (!NPM_PACKAGE_NAME.test(name) || name === '.' || name === '..' || name.includes('..')) return null
  if (/^(?:file|link):/i.test(version) || /^(?:file|link):/i.test(spec)) return null
  if (concreteVersionOf(version) === null) return null
  return { name, version, key: name + '@' + version }
}

/**
 * Run the DSH gate rules (rules 2-4 of evaluatePluginCompatibility) against a
 * remote npm version manifest. Only the manifest's compatibility declaration
 * (`engines.dsh` / `@deepseek-ai/dsh*` peers) is considered: runtime-only row
 * fields (enabled, fiberPhase, profile shadowing...) never exist in an npm
 * packument and must not influence a remote candidate.
 *
 * When `runtimeVersion` is a prerelease, the candidate must also pass the
 * stripped stable version (e.g. 0.3.0 for 0.3.0-rc.2) so a recommended upgrade
 * can never carry the `rc-risk` time bomb.
 * @param {unknown} manifest
 * @param {string} runtimeVersion
 * @returns {boolean}
 */
function remoteManifestPassesGate(manifest, runtimeVersion, stableRuntime = stableVersionOf(runtimeVersion)) {
  if (!isRecord(manifest)) return false
  const engines = isRecord(manifest.engines) ? manifest.engines : null
  const hasTopLevelEnginesDsh = engines !== null && engines.dsh !== undefined
  /** @type {{ type: 'engines', range: unknown } | { type: 'peers', peers: [string, unknown][] }} */
  let requirement
  if (hasTopLevelEnginesDsh) {
    if (typeof engines.dsh === 'string' && /^\s*workspace:/i.test(engines.dsh)) return false
    requirement = { type: 'engines', range: engines.dsh }
  } else {
    const peers = dshPeerEntries(manifest.peerDependencies)
    if (peers.length === 0) return true
    if (peers.some(([, range]) => typeof range === 'string' && /^\s*workspace:/i.test(range))) return false
    requirement = { type: 'peers', peers }
  }
  if (!requirementSatisfied(requirement, runtimeVersion)) return false
  if (stableRuntime !== null && !requirementSatisfied(requirement, stableRuntime)) return false
  return true
}

/**
 * Pick the highest compatible concrete version newer than `currentVersion`.
 *
 * Rules: skip invalid keys, versions not strictly newer, deprecated versions
 * (`deprecated: true` or non-empty string), malformed manifests, and manifests
 * failing the gate. Stable releases always win over prereleases; prereleases
 * are only recommended when no stable candidate passes.
 * @param {Record<string, unknown>} versions
 * @param {unknown} currentVersion
 * @param {string} runtimeVersion
 * @returns {string | null}
 */
function selectCompatibleLatestVersion(versions, currentVersion, runtimeVersion) {
  if (typeof currentVersion !== 'string' || parseVersion(currentVersion) === null) return null
  const stableRuntime = stableVersionOf(runtimeVersion)
  let bestStable = null
  let bestPrerelease = null
  const higher = (candidate, current) => {
    if (current === null) return candidate
    const compared = compareSemver(candidate, current) ?? 0
    if (compared > 0) return candidate
    if (compared === 0 && candidate > current) return candidate
    return current
  }
  for (const [versionKey, manifest] of Object.entries(versions)) {
    if (!isRecord(manifest)) continue
    const candidate = concreteVersionOf(versionKey)
    if (candidate === null) continue
    if ((compareSemver(candidate, currentVersion) ?? 0) <= 0) continue
    if (manifest.deprecated === true || (typeof manifest.deprecated === 'string' && manifest.deprecated !== '')) continue
    if (!remoteManifestPassesGate(manifest, runtimeVersion, stableRuntime)) continue
    const parsed = parseVersion(candidate)
    if (parsed === null) continue
    if (parsed.prerelease.length > 0) bestPrerelease = higher(candidate, bestPrerelease)
    else bestStable = higher(candidate, bestStable)
  }
  return bestStable !== null ? bestStable : bestPrerelease
}

/**
 * Fetch npm publication dates for concrete `name@version` packages.
 *
 * - skip local `file:` / `link:` packages and already-cached keys;
 * - 8 s timeout per package, at most 6 concurrent requests, at most 30 new
 *   packages per call;
 * - HTTP 404 is treated as "not published to npm" and never retried; transient
 *   timeouts / network jitter / HTTP 429 / 5xx get exactly one quick retry
 *   (`retryDelayMs`, default 250 ms, injectable as 0 for instant tests);
 * - merge successful rows into `<cacheDir>/release-cache.json` atomically;
 * - `fetchImpl` is injectable so unit tests stay offline.
 *
 * The registry request is the package packument
 * `https://registry.npmjs.org/<encoded name>` and the date is read from
 * `time[version]`.
 *
 * When `runtimeVersion` is a valid semver and the packument carries a
 * `versions` object, the same response is reused (zero extra network calls) to
 * compute `compatibleLatestVersion` / `compatibleCheckedRuntime` for the
 * current DSH runtime. `force === true` bypasses the disk cache for the
 * requested packages.
 *
 * @param {{
 *   packages?: unknown,
 *   cacheDir?: unknown,
 *   fetchImpl?: Function,
 *   now?: Date | number | string,
 *   timeoutMs?: number,
 *   concurrency?: number,
 *   retryDelayMs?: number,
 *   maxPackages?: number,
 *   runtimeVersion?: string | null,
 *   force?: boolean,
 * }} [input]
 * @returns {Promise<{
 *   cache: Record<string, {
 *     publishedAt: string,
 *     checkedAt: string,
 *     latestVersion?: string,
 *     compatibleLatestVersion?: string | null,
 *     compatibleCheckedRuntime?: string,
 *   }>,
 *   resolvedCount: number,
 *   cachedCount: number,
 *   failedCount: number,
 *   failedPackages: string[],
 *   skippedCount: number,
 *   warnings: string[],
 *   checkedAt: string,
 * }>}
 */
export async function fetchReleaseDates(input = {}) {
  const options = isRecord(input) ? input : {}
  const cacheDir = textOf(options.cacheDir)
  const runtimeVersion = textOf(options.runtimeVersion)
  const hasValidRuntime = runtimeVersion !== '' && parseVersion(runtimeVersion) !== null
  const force = options.force === true
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : 8000
  const concurrency =
    typeof options.concurrency === 'number' && Number.isFinite(options.concurrency) && options.concurrency > 0
      ? Math.max(1, Math.round(options.concurrency))
      : 6
  const retryDelayMs =
    typeof options.retryDelayMs === 'number' && Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
      ? Math.round(options.retryDelayMs)
      : 250
  const maxPackages =
    typeof options.maxPackages === 'number' && Number.isFinite(options.maxPackages) && options.maxPackages > 0
      ? Math.round(options.maxPackages)
      : 30
  let now = new Date()
  if (options.now instanceof Date && Number.isFinite(options.now.getTime())) {
    now = options.now
  } else if (typeof options.now === 'number' || typeof options.now === 'string') {
    const candidate = new Date(options.now)
    if (Number.isFinite(candidate.getTime())) now = candidate
  }
  const checkedAt = now.toISOString()
  const cache = await readReleaseCache(cacheDir)
  /** @type {string[]} */
  const warnings = []
  let cachedCount = 0
  let skippedCount = 0
  const pending = []
  const seen = new Set()
  const requested = Array.isArray(options.packages) ? options.packages : []
  for (const item of requested) {
    const ref = normalizePackageRef(item)
    if (ref === null) {
      skippedCount += 1
      continue
    }
    if (seen.has(ref.key)) continue
    seen.add(ref.key)
    if (force !== true && cache[ref.key] !== undefined) {
      cachedCount += 1
      continue
    }
    pending.push(ref)
  }
  if (pending.length > maxPackages) {
    warnings.push('单次最多核对 ' + maxPackages + ' 个包，已跳过 ' + (pending.length - maxPackages) + ' 个')
    pending.length = maxPackages
  }
  const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  if (pending.length > 0 && typeof fetchFn !== 'function') {
    warnings.push('当前运行环境不提供 fetch，无法核对 npm 发布日期')
    return {
      cache,
      resolvedCount: 0,
      cachedCount,
      failedCount: pending.length,
      failedPackages: pending.map((ref) => ref.key),
      skippedCount,
      warnings,
      checkedAt,
    }
  }

  async function fetchAttempt(ref) {
    const url = 'https://registry.npmjs.org/' + encodeURIComponent(ref.name)
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let timer = null
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (controller !== null) {
          try {
            controller.abort()
          } catch {
            // The race below already rejects with the readable timeout error.
          }
        }
        reject(registryError('请求超时（' + timeoutMs + 'ms）', { retryable: true }))
      }, timeoutMs)
    })
    try {
      const payloadPromise = (async () => {
        let response
        try {
          response = await fetchFn(url, {
            headers: { accept: 'application/json' },
            ...(controller === null ? {} : { signal: controller.signal }),
          })
        } catch (error) {
          throw registryError(describeError(error), { retryable: true })
        }
        if (response === null || typeof response !== 'object') {
          throw registryError('npm registry 响应无效')
        }
        const status =
          typeof response.status === 'number'
            ? response.status
            : typeof response.status === 'string' && /^\d+$/.test(response.status.trim())
              ? Number(response.status.trim())
              : undefined
        const failed = response.ok === false || (response.ok !== true && status !== undefined && status >= 400)
        if (failed) {
          if (status === 404) {
            throw registryError('尚未发布到 npm（多为本地或自研插件）', {
              status,
              unpublished: true,
              retryable: false,
            })
          }
          const retryable = status === 429 || (status !== undefined && status >= 500)
          throw registryError('npm registry 返回 HTTP ' + String(response.status ?? 'error'), { status, retryable })
        }
        if (typeof response.json !== 'function') {
          throw registryError('npm registry 响应缺少 JSON 内容')
        }
        try {
          return await response.json()
        } catch (error) {
          throw registryError('npm registry 响应 JSON 解析失败：' + describeError(error))
        }
      })()
      const metadata = await Promise.race([payloadPromise, timeout])
      const time = isRecord(metadata) && isRecord(metadata.time) ? metadata.time[ref.version] : undefined
      const publishedAt = isoDateOf(time) ?? isoDateOf(isRecord(metadata) ? metadata.publishedAt : undefined)
      if (publishedAt === null) throw registryError('npm 元数据缺少该版本的发布日期')
      // `dist-tags.latest` is the only trustworthy "current newest" signal;
      // keep it only when it is a concrete published version.
      const distTags = isRecord(metadata) && isRecord(metadata['dist-tags']) ? metadata['dist-tags'] : {}
      const latestVersion = concreteVersionOf(distTags.latest)
      const row = latestVersion === null ? { publishedAt, checkedAt } : { publishedAt, checkedAt, latestVersion }
      if (hasValidRuntime && isRecord(metadata) && isRecord(metadata.versions)) {
        row.compatibleLatestVersion = selectCompatibleLatestVersion(metadata.versions, ref.version, runtimeVersion)
        row.compatibleCheckedRuntime = runtimeVersion
      }
      return row
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  async function fetchOne(ref) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await fetchAttempt(ref)
      } catch (error) {
        lastError = error
        if (attempt === 0 && isRetryableRegistryError(error)) {
          if (retryDelayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs))
          continue
        }
        throw error
      }
    }
    throw lastError
  }

  let resolvedCount = 0
  let failedCount = 0
  const failedKeys = new Set()
  let cursor = 0
  async function worker() {
    while (cursor < pending.length) {
      const ref = pending[cursor]
      cursor += 1
      try {
        const row = await fetchOne(ref)
        cache[ref.key] = row
        resolvedCount += 1
      } catch (error) {
        failedCount += 1
        failedKeys.add(ref.key)
        warnings.push('无法核对 ' + ref.key + ' 的 npm 发布日期：' + describeError(error))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()))
  if (resolvedCount > 0) {
    const written = await writeReleaseCache(cacheDir, cache)
    if (!written) warnings.push('发布日期缓存写入失败，本次结果仅在当前进程内有效')
  }
  const failedPackages = pending.map((ref) => ref.key).filter((key) => failedKeys.has(key))
  return {
    cache,
    resolvedCount,
    cachedCount,
    failedCount,
    failedPackages,
    skippedCount,
    warnings,
    checkedAt,
  }
}

/* ------------------------------------------------------------------------- *
 * GitHub star cache
 * ------------------------------------------------------------------------- */

/** Public repository whose live GitHub star count the panel shows. */
export const GITHUB_REPO_SLUG = 'fanyingnie2163663/dsh-plugin-slim'

/** GitHub star count cache TTL: 6 hours. */
export const GITHUB_STARS_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Normalize one cached star row. Only the fixed repo slug, a non-negative safe
 * integer and a parseable timestamp survive.
 * @param {unknown} value
 * @returns {{ repo: string, stars: number, fetchedAt: string } | null}
 */
function normalizeGithubStarsEntry(value) {
  if (!isRecord(value)) return null
  if (value.repo !== GITHUB_REPO_SLUG) return null
  if (typeof value.stars !== 'number' || !Number.isSafeInteger(value.stars) || value.stars < 0) return null
  if (typeof value.fetchedAt !== 'string' || !Number.isFinite(Date.parse(value.fetchedAt))) return null
  return { repo: GITHUB_REPO_SLUG, stars: value.stars, fetchedAt: value.fetchedAt }
}

/**
 * Read `<cacheDir>/github-stars-cache.json`; missing/corrupt files degrade to null.
 * @param {unknown} cacheDir
 * @returns {Promise<{ repo: string, stars: number, fetchedAt: string } | null>}
 */
export async function readGithubStarsCache(cacheDir) {
  const root = textOf(cacheDir)
  if (root === '') return null
  try {
    return normalizeGithubStarsEntry(JSON.parse(await readFile(join(root, 'github-stars-cache.json'), 'utf8')))
  } catch {
    return null
  }
}

/**
 * Atomically write the normalized GitHub star cache. Returns false instead of
 * throwing so a read-only data root never breaks the response.
 * @param {unknown} cacheDir
 * @param {unknown} value
 * @returns {Promise<boolean>}
 */
export async function writeGithubStarsCache(cacheDir, value) {
  const root = textOf(cacheDir)
  if (root === '') return false
  const entry = normalizeGithubStarsEntry(value)
  if (entry === null) return false
  const path = join(root, 'github-stars-cache.json')
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp'
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temporary, JSON.stringify(entry, null, 2) + '\n', 'utf8')
    await rename(temporary, path)
    return true
  } catch {
    try {
      await unlink(temporary)
    } catch {
      // Best-effort cleanup of an orphaned temp file.
    }
    return false
  }
}

/** Resolve an injected clock into a millisecond timestamp. @param {unknown} now */
function nowMsOf(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime()
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (typeof now === 'string') {
    const parsed = Date.parse(now)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

/**
 * Fetch the live GitHub star count of GITHUB_REPO_SLUG with a 6-hour disk TTL
 * cache. The request URL is hard-coded (never caller-supplied), so this helper
 * cannot be turned into an SSRF probe. Every failure degrades gracefully: a
 * stale cache entry is returned with `stale: true`, otherwise `stars: null`.
 * @param {{
 *   cacheDir?: unknown,
 *   fetchImpl?: Function,
 *   now?: Date | number | string,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   force?: boolean,
 * }} [input]
 * @returns {Promise<{ repo: string, stars: number | null, fetchedAt: string | null, cached: boolean, stale: boolean }>}
 */
export async function fetchGithubStars(input = {}) {
  const options = isRecord(input) ? input : {}
  const cacheDir = textOf(options.cacheDir)
  const force = options.force === true
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : 4000
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : GITHUB_STARS_TTL_MS
  const nowMs = nowMsOf(options.now)
  const cachedEntry = await readGithubStarsCache(cacheDir)
  if (force !== true && cachedEntry !== null) {
    const age = nowMs - Date.parse(cachedEntry.fetchedAt)
    if (age >= 0 && age < ttlMs) {
      return {
        repo: GITHUB_REPO_SLUG,
        stars: cachedEntry.stars,
        fetchedAt: cachedEntry.fetchedAt,
        cached: true,
        stale: false,
      }
    }
  }
  const fallback = {
    repo: GITHUB_REPO_SLUG,
    stars: null,
    fetchedAt: null,
    cached: false,
    stale: false,
  }
  const staleFallback =
    cachedEntry === null
      ? fallback
      : {
          repo: GITHUB_REPO_SLUG,
          stars: cachedEntry.stars,
          fetchedAt: cachedEntry.fetchedAt,
          cached: true,
          stale: true,
        }
  const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  if (typeof fetchFn !== 'function') return staleFallback
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  let timer = null
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (controller !== null) {
          try {
            controller.abort()
          } catch {
            // The race below already rejects with the readable timeout error.
          }
        }
        reject(new Error('请求超时（' + timeoutMs + 'ms）'))
      }, timeoutMs)
    })
    const payloadPromise = (async () => {
      const response = await fetchFn('https://api.github.com/repos/' + GITHUB_REPO_SLUG, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-plugin-slim' },
        ...(controller === null ? {} : { signal: controller.signal }),
      })
      if (response === null || typeof response !== 'object') throw new Error('GitHub 响应无效')
      const status =
        typeof response.status === 'number'
          ? response.status
          : typeof response.status === 'string' && /^\d+$/.test(response.status.trim())
            ? Number(response.status.trim())
            : undefined
      const failed =
        response.ok === false || (status !== undefined ? status < 200 || status >= 300 : response.ok !== true)
      if (failed) {
        if (typeof response.body?.cancel === 'function') {
          try {
            await response.body.cancel()
          } catch {
            // Best-effort connection cleanup.
          }
        }
        throw new Error('GitHub API 返回 HTTP ' + String(response.status ?? 'error'))
      }
      const rawLength =
        typeof response.headers?.get === 'function' ? response.headers.get('content-length') : undefined
      if (typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim()) && Number(rawLength.trim()) > 262144) {
        if (typeof response.body?.cancel === 'function') {
          try {
            await response.body.cancel()
          } catch {
            // Best-effort connection cleanup.
          }
        }
        throw new Error('GitHub 响应体积超出上限')
      }
      if (typeof response.json !== 'function') throw new Error('GitHub 响应缺少 JSON 内容')
      const payload = await response.json()
      const stars = isRecord(payload) ? payload.stargazers_count : undefined
      if (typeof stars !== 'number' || !Number.isSafeInteger(stars) || stars < 0) {
        throw new Error('GitHub 响应缺少合法的 stargazers_count')
      }
      return stars
    })()
    const stars = await Promise.race([payloadPromise, timeout])
    const fetchedAt = new Date(nowMs).toISOString()
    try {
      await writeGithubStarsCache(cacheDir, { repo: GITHUB_REPO_SLUG, stars, fetchedAt })
    } catch {
      // A read-only cache directory never changes this live result.
    }
    return { repo: GITHUB_REPO_SLUG, stars, fetchedAt, cached: false, stale: false }
  } catch {
    return staleFallback
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}
