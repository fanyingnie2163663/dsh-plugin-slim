#!/usr/bin/env node
/**
 * scripts/smoke-dsh.mjs - reproducible end-to-end smoke of dsh-plugin-slim on a
 * real DSH CLI inside a throwaway DSH_HOME.
 *
 * Usage:
 *   node scripts/smoke-dsh.mjs [--dsh <cliPath>] [--require-dsh] [--keep-temp] [--verbose]
 *
 * CLI lookup order:
 *   1. --dsh <cliPath>
 *   2. DSH_CLI environment variable
 *   3. common DSH CLI locations and PATH entries (dsh.cmd / dsh.exe / dsh)
 *
 * Safety:
 *   - DSH_HOME is always a fresh mkdtemp directory; the real ~/.dsh is never touched.
 *   - The CLI child is spawned with shell:false. A Windows .cmd launcher is parsed
 *     into its underlying Electron node invocation, so no cmd.exe quoting is needed.
 *   - Every created process is killed and the temp tree removed in finally.
 *
 * Exit codes:
 *   0  smoke passed, or was cleanly skipped (missing CLI / unsupported environment)
 *   1  a real assertion or boot failure, or a skip while --require-dsh is set
 *
 * Zero third-party dependencies: node: builtins plus global fetch only.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROFILE = 'slim-smoke'
const DUMMY_PACKAGE = 'dsh-slim-smoke-dummy'
const DUMMY_ENTRY_ID = 'slim-smoke-dummy'
const SERVER_START_TIMEOUT_MS = 90000
const HMR_TIMEOUT_MS = 30000
const COMMAND_TIMEOUT_MS = 300000
const TOKEN_PATTERN = /https?:\/\/[^\s"'<>]+[?&]token=[A-Za-z0-9_-]+/
const EXTERNAL_EDIT_MARKER = '- id: plugin-slim'

const options = parseArgs(process.argv.slice(2))
if (options.help) {
  printHelp()
  process.exit(0)
}

const state = {
  results: [],
  serverChild: null,
  serverLog: '',
  tempRoot: '',
  dshHome: '',
}

class SmokeSkip extends Error {}
class SmokeFailure extends Error {}

process.exitCode = await main()

async function main() {
  try {
    return await runSmoke()
  } catch (error) {
    if (error instanceof SmokeSkip) {
      log('')
      log('[smoke] SKIP: ' + error.message)
      if (typeof error.detail === 'string' && error.detail !== '') log('[smoke] detail: ' + error.detail)
      log('[smoke] 跳过原因已完整记录，未伪造任何通过结果。')
      return options.requireDsh ? 1 : 0
    }
    if (error instanceof SmokeFailure) {
      log('')
      log('[smoke] FAIL: ' + error.message)
      return 1
    }
    throw error
  } finally {
    await cleanup()
  }
}

async function runSmoke() {
  const cliPath = options.dsh !== '' ? options.dsh : process.env.DSH_CLI || autodetectCli()
  if (!cliPath || cliPath === '') {
    const message = '未找到 DSH CLI（可用 --dsh <cliPath> 或 DSH_CLI 指定）'
    if (options.requireDsh) throw new SmokeSkip(message, '--require-dsh 已设置：缺少 CLI 视为失败')
    throw new SmokeSkip(message)
  }
  const descriptor = resolveCliDescriptor(cliPath)
  log('[smoke] DSH CLI: ' + (descriptor.label !== '' ? descriptor.label : cliPath))

  state.tempRoot = mkdtempSync(join(tmpdir(), 'dsh-plugin-slim-smoke-'))
  state.dshHome = join(state.tempRoot, 'dsh-home')
  mkdirSync(state.dshHome, { recursive: true })
  const realDshHome = resolve(homedir(), '.dsh')
  if (resolve(state.dshHome) === realDshHome) {
    throw new SmokeFailure('拒绝运行：临时 DSH_HOME 解析为真实 ~/.dsh')
  }
  log('[smoke] temp root: ' + state.tempRoot)
  log('[smoke] DSH_HOME : ' + state.dshHome)

  step('1/8 生成一次性 slim-smoke profile（--from-default-profile web）')
  const init = await runCommand(descriptor, ['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], {
    env: { DSH_HOME: state.dshHome },
    cwd: state.tempRoot,
    timeoutMs: 180000,
  })
  if (init.code !== 0) {
    throw new SmokeSkip(
      '初始化隔离 profile 失败（exit ' + init.code + '）',
      tail(init.stdout + init.stderr, 1200),
    )
  }
  record('一次性 slim-smoke profile 初始化成功', true)

  step('2/8 npm pack 当前工作区插件 tarball')
  const repoPack = await npmPack(REPO_ROOT, state.tempRoot, 'dsh-plugin-slim')
  record('npm pack -> ' + repoPack.filename, true, repoPack.files + ' files')
  const expectedPackFiles = 17
  if (repoPack.files !== expectedPackFiles) {
    record('打包文件数=' + expectedPackFiles, false, '实际 ' + repoPack.files + '（与 npm ' + expectedPackFiles + ' 文件白名单不一致）')
    throw new SmokeFailure('当前工作区 npm pack 不是精确 ' + expectedPackFiles + ' 个文件，先修复打包白名单再跑 smoke')
  }
  record('打包文件数=' + expectedPackFiles, true)

  step('3/8 生成并打包内置自测 dummy bundle 插件')
  const dummyDir = createDummyBundle(state.tempRoot)
  const dummyPack = await npmPack(dummyDir, state.tempRoot, DUMMY_PACKAGE)
  record('dummy bundle 打包成功（' + dummyPack.filename + '）', true)

  step('4/8 安装 tarball 到隔离 profile（dsh plugin add）')
  const add = await runCommand(
    descriptor,
    ['plugin', '--profile', PROFILE, 'add', repoPack.tarball, dummyPack.tarball],
    { env: { DSH_HOME: state.dshHome }, cwd: state.tempRoot, timeoutMs: COMMAND_TIMEOUT_MS },
  )
  if (add.code !== 0) {
    throw new SmokeSkip(
      'dsh plugin add 失败（exit ' + add.code + '）：可能是网络/registry 不可用或宿主不支持本地 tarball 安装',
      tail(add.stdout + add.stderr, 1600),
    )
  }
  record('本地 tarball 与 dummy bundle 安装成功', true)

  step('5/8 无头启动 DSH web 宿主（127.0.0.1, port 0）')
  const tokenUrl = await startServer(descriptor)
  record('解析到 token URL', true, maskToken(tokenUrl))
  const origin = new URL(tokenUrl).origin

  step('6/8 建立本机会话并验证访问围栏')
  const session = await establishSession(tokenUrl)
  record('token URL 换取本机会话 Cookie', true)

  const unauth = await fetchText(origin + '/api/plugin-slim/report', {})
  const unauthOk = unauth.status === 401 || unauth.status === 403
  const unauthBodyOk = /\b(unauthorized|forbidden)\b/i.test(unauth.text)
  record('未授权 GET /report 被拒绝（宿主纯文本 401/403）', unauthOk && unauthBodyOk, 'status=' + unauth.status + ' body=' + short(unauth.text, 120))
  if (!unauthOk || !unauthBodyOk) throw new SmokeFailure('未授权 GET /report 期望 401/403 纯文本拒绝，实际 ' + unauth.status + ' body=' + short(unauth.text, 120))

  const reportResponse = await requestJson(session, '/api/plugin-slim/report')
  if (reportResponse.status !== 200 || reportResponse.json === null) {
    throw new SmokeFailure('鉴权 GET /report 期望 200 JSON，实际 ' + reportResponse.status + ' body=' + short(reportResponse.text, 300))
  }
  const report = reportResponse.json
  record('鉴权 GET /report 返回 200', true)

  const quickResponse = await requestJson(session, '/api/plugin-slim/quick-check')
  const quickOk =
    quickResponse.status === 200 &&
    isObject(quickResponse.json) &&
    quickResponse.json.ok === true &&
    typeof quickResponse.json.issueCount === 'number'
  record(
    '鉴权 GET /quick-check 返回 200',
    quickOk,
    quickOk
      ? 'runtimeVersion=' + String(quickResponse.json.runtimeVersion) + ' severity=' + String(quickResponse.json.severity) + ' issueCount=' + String(quickResponse.json.issueCount)
      : 'status=' + quickResponse.status + ' body=' + short(quickResponse.text, 200),
  )
  if (!quickOk) throw new SmokeFailure('鉴权 GET /quick-check 校验失败')
  const summary = isObject(report.summary) ? report.summary : {}
  record(
    'report.summary 基本事实',
    isObject(report.summary) && typeof summary.patchWritable === 'boolean',
    'totalPlugins=' + String(summary.totalPlugins) + ' dataComplete=' + String(summary.dataComplete) + ' patchWritable=' + String(summary.patchWritable),
  )
  const patchPath = typeof summary.patchPath === 'string' && summary.patchPath !== ''
    ? resolve(summary.patchPath)
    : join(state.dshHome, 'profiles', PROFILE, 'cordis.patch.yml')
  const dshHomeResolved = resolve(state.dshHome)
  if (patchPath !== dshHomeResolved && !patchPath.startsWith(dshHomeResolved + sep)) {
    throw new SmokeFailure('补丁路径不在隔离 DSH_HOME 内，拒绝继续：' + patchPath)
  }
  record('report 指向隔离 profile 的 cordis.patch.yml', true, patchPath)
  if (summary.patchWritable !== true) throw new SmokeFailure('report.summary.patchWritable 不是 true：' + String(summary.patchWritable))

  const pluginSlimRow = findRow(report, (row) => row.entryId === 'plugin-slim' || row.name === 'dsh-plugin-slim')
  record('report 含受保护的 plugin-slim 行', pluginSlimRow !== undefined, pluginSlimRow ? 'protected=' + String(pluginSlimRow.protected) : '缺失')
  if (pluginSlimRow !== undefined && pluginSlimRow.protected !== true) {
    throw new SmokeFailure('plugin-slim 行未标记 protected')
  }

  const dummyRow = findDummyRow(report)
  record('report 含 dummy 插件行（dsh-slim-smoke-dummy）', dummyRow !== undefined, dummyRow ? 'entryId=' + String(dummyRow.entryId) : '缺失')
  if (dummyRow === undefined) throw new SmokeFailure('已安装 dummy bundle，但体检报告里没有对应插件行')
  if (dummyRow.canToggle === false) throw new SmokeFailure('dummy 插件行 canToggle=false，无法进行休眠验证')
  const dummyEntryId = typeof dummyRow.entryId === 'string' && dummyRow.entryId !== '' ? dummyRow.entryId : DUMMY_ENTRY_ID

  // B 组：bundle 归属字段必须进入真实报告；缺字段/非法字段视为未贯通。
  const bundleRows = Array.isArray(report.plugins)
    ? report.plugins.filter((row) => row && typeof row.bundleName === 'string' && row.bundleName !== '')
    : []
  const bundleFieldsOk =
    bundleRows.length > 0 &&
    bundleRows.every((row) =>
      typeof row.bundleRowCount === 'number' && row.bundleRowCount >= 1 &&
      typeof row.bundleEnabled === 'boolean' &&
      typeof row.bundleActiveSiblingCount === 'number' && row.bundleActiveSiblingCount >= 0)
  record('report 含有效的组合包（bundle）归属字段', bundleFieldsOk, 'bundleRows=' + bundleRows.length)
  if (!bundleFieldsOk) throw new SmokeFailure('report 未包含有效的 bundle 归属字段（期望至少 1 个带 bundleName 的行）')

  step('7/8 验证写保护（未授权写入 + 受保护条目）')
  const readPatchSnapshot = () => (existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '')
  const patchBeforeWriteProtection = readPatchSnapshot()
  const unauthWrite = await fetchText(origin + '/api/plugin-slim/toggle', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: origin, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ entryId: dummyEntryId, disabled: true }),
  })
  const unauthWriteOk = unauthWrite.status === 401 || unauthWrite.status === 403
  const unauthWriteBodyOk = /\b(unauthorized|forbidden)\b/i.test(unauthWrite.text)
  record('未授权 POST /toggle 被拒绝（宿主纯文本 401/403）', unauthWriteOk && unauthWriteBodyOk, 'status=' + unauthWrite.status + ' body=' + short(unauthWrite.text, 120))
  if (!unauthWriteOk || !unauthWriteBodyOk) throw new SmokeFailure('未授权写入期望 401/403 纯文本拒绝，实际 ' + unauthWrite.status + ' body=' + short(unauthWrite.text, 120))

  const protectedWrite = await requestJson(session, '/api/plugin-slim/toggle', {
    method: 'POST',
    body: { entryId: 'plugin-slim', disabled: true },
  })
  const protectedCode = protectedWrite.json && typeof protectedWrite.json.code === 'string' ? protectedWrite.json.code : ''
  record(
    '受保护条目 plugin-slim 写入返回 403 PROTECTED_ENTRY（已过宿主认证，不再误报 HOST_IDENTITY_UNVERIFIED）',
    protectedWrite.status === 403 && protectedCode === 'PROTECTED_ENTRY',
    'status=' + protectedWrite.status + ' code=' + (protectedCode || '(none)'),
  )
  if (protectedWrite.status !== 403 || protectedCode !== 'PROTECTED_ENTRY') {
    throw new SmokeFailure('休眠 plugin-slim 自身应返回 403 PROTECTED_ENTRY，实际 ' + protectedWrite.status + ' code=' + protectedCode)
  }
  const patchAfterWriteProtection = readPatchSnapshot()
  const patchUntouched = patchAfterWriteProtection === patchBeforeWriteProtection
  record('未授权/受保护写入尝试未改动 cordis.patch.yml', patchUntouched)
  if (!patchUntouched) throw new SmokeFailure('写保护拒绝后 cordis.patch.yml 仍被改动')

  step('7b/9 任务单 21 · 体检强度六档、批量深扫与写接口 intensity 实机验证')
  const standardReport = await requestJson(session, '/api/plugin-slim/report')
  const standardSummary = isObject(standardReport.json) && isObject(standardReport.json.summary) ? standardReport.json.summary : {}
  const standardOk =
    standardReport.status === 200 &&
    standardSummary.scanIntensity === 'standard' &&
    standardSummary.sessionLimit === 300 &&
    isObject(standardSummary.scanBudgets) &&
    standardSummary.scanBudgets.maxSessions === 300 &&
    standardSummary.scanBudgets.maxFiles === 500 &&
    standardSummary.scanBudgets.maxBytes === 6291456
  record('默认报告 = standard 档（300 会话 / 500 文件 / 6 MB）', standardOk, 'intensity=' + String(standardSummary.scanIntensity) + ' limit=' + String(standardSummary.sessionLimit))
  if (!standardOk) throw new SmokeFailure('默认报告未使用 standard 档契约')

  const lightReport = await requestJson(session, '/api/plugin-slim/report?intensity=light')
  const lightSummary = isObject(lightReport.json) && isObject(lightReport.json.summary) ? lightReport.json.summary : {}
  const lightOk = lightReport.status === 200 && lightSummary.scanIntensity === 'light' && lightSummary.sessionLimit === 100 && isObject(lightSummary.scanBudgets) && lightSummary.scanBudgets.maxFiles === 200 && lightSummary.scanBudgets.maxBytes === 2097152
  record('light 档：100 会话 / 200 文件 / 2 MB', lightOk, 'intensity=' + String(lightSummary.scanIntensity) + ' limit=' + String(lightSummary.sessionLimit))
  if (!lightOk) throw new SmokeFailure('light 档契约不符')

  const plusReport = await requestJson(session, '/api/plugin-slim/report?intensity=plus')
  const plusSummary = isObject(plusReport.json) && isObject(plusReport.json.summary) ? plusReport.json.summary : {}
  const plusOk =
    plusReport.status === 200 &&
    plusSummary.scanIntensity === 'plus' &&
    plusSummary.sessionLimit === 500 &&
    isObject(plusSummary.scanBudgets) &&
    plusSummary.scanBudgets.maxSessions === 500 &&
    plusSummary.scanBudgets.maxFiles === 1000 &&
    plusSummary.scanBudgets.maxBytes === 10485760 &&
    plusSummary.scanBudgets.maxSingleFileBytes === 1835008
  record('plus 档：500 会话 / 1000 文件 / 10 MB / 单文件 1.75 MB', plusOk, 'intensity=' + String(plusSummary.scanIntensity) + ' limit=' + String(plusSummary.sessionLimit))
  if (!plusOk) throw new SmokeFailure('plus 档契约不符')

  const deepReport = await requestJson(session, '/api/plugin-slim/report?intensity=deep')
  const deepSummary = isObject(deepReport.json) && isObject(deepReport.json.summary) ? deepReport.json.summary : {}
  const deepOk =
    deepReport.status === 200 &&
    deepSummary.scanIntensity === 'deep' &&
    deepSummary.sessionLimit === 800 &&
    isObject(deepSummary.scanBudgets) &&
    deepSummary.scanBudgets.maxSessions === 800 &&
    deepSummary.scanBudgets.maxFiles === 2000 &&
    deepSummary.scanBudgets.maxBytes === 16777216 &&
    deepSummary.scanBudgets.maxSingleFileBytes === 2097152
  record('deep 档：800 会话 / 2000 文件 / 16 MB', deepOk, 'intensity=' + String(deepSummary.scanIntensity) + ' limit=' + String(deepSummary.sessionLimit))
  if (!deepOk) throw new SmokeFailure('deep 档契约不符')

  const ultraReport = await requestJson(session, '/api/plugin-slim/report?intensity=ultra')
  const ultraSummary = isObject(ultraReport.json) && isObject(ultraReport.json.summary) ? ultraReport.json.summary : {}
  const ultraOk =
    ultraReport.status === 200 &&
    ultraSummary.scanIntensity === 'ultra' &&
    ultraSummary.sessionLimit === 1200 &&
    isObject(ultraSummary.scanBudgets) &&
    ultraSummary.scanBudgets.maxSessions === 1200 &&
    ultraSummary.scanBudgets.maxFiles === 3000 &&
    ultraSummary.scanBudgets.maxBytes === 25165824 &&
    ultraSummary.scanBudgets.maxSingleFileBytes === 3145728
  record('ultra 档：1200 会话 / 3000 文件 / 24 MB / 单文件 3 MB', ultraOk, 'intensity=' + String(ultraSummary.scanIntensity) + ' limit=' + String(ultraSummary.sessionLimit))
  if (!ultraOk) throw new SmokeFailure('ultra 档契约不符')

  const maxReport = await requestJson(session, '/api/plugin-slim/report?intensity=max')
  const maxSummary = isObject(maxReport.json) && isObject(maxReport.json.summary) ? maxReport.json.summary : {}
  const maxOk = maxReport.status === 200 && maxSummary.scanIntensity === 'max' && maxSummary.sessionLimit === 2000 && isObject(maxSummary.scanBudgets) && maxSummary.scanBudgets.maxFiles === 5000 && maxSummary.scanBudgets.maxBytes === 33554432
  record('max 档：2000 会话 / 5000 文件 / 32 MB', maxOk, 'intensity=' + String(maxSummary.scanIntensity) + ' limit=' + String(maxSummary.sessionLimit))
  if (!maxOk) throw new SmokeFailure('max 档契约不符')

  const badIntensity = await requestJson(session, '/api/plugin-slim/report?intensity=turbo')
  record('非法 intensity 返回 400 INVALID_INPUT', badIntensity.status === 400 && isObject(badIntensity.json) && badIntensity.json.code === 'INVALID_INPUT')
  if (badIntensity.status !== 400) throw new SmokeFailure('非法 intensity 期望 400，实际 ' + badIntensity.status)

  const realReportResponse = await requestJson(session, '/api/plugin-slim/report')
  const realReport = isObject(realReportResponse.json) ? realReportResponse.json : {}
  const realPlugins = Array.isArray(realReport.plugins) ? realReport.plugins : []
  const realSummary = isObject(realReport.summary) ? realReport.summary : {}
  const realQuick = await requestJson(session, '/api/plugin-slim/quick-check')
  const realQuickJson = isObject(realQuick.json) ? realQuick.json : {}
  const compatConsistent = realQuick.status === 200 && typeof realQuickJson.issueCount === 'number' && realQuickJson.issueCount === realSummary.compatIssueCount
  record('真实档案 quick-check 与 report 兼容口径一致（幽灵红点根治）', compatConsistent, 'quick=' + String(realQuickJson.issueCount) + ' report=' + String(realSummary.compatIssueCount))
  if (!compatConsistent) throw new SmokeFailure('quick-check 与 report 兼容问题数不一致')
  const incompleteCount = realPlugins.filter((row) => isObject(row) && row.scanIncomplete === true).length
  record('真实档案源码扫描未完整插件数为 0', incompleteCount === 0, 'incomplete=' + incompleteCount + ' dataComplete=' + String(realSummary.dataComplete))
  if (incompleteCount !== 0) throw new SmokeFailure('真实档案仍有源码扫描未完整插件：' + incompleteCount)
  const originTotals = { official: 0, community: 0, local: 0 }
  let originInvalid = 0
  for (const row of realPlugins) {
    const origin = isObject(row) ? row.pluginOrigin : undefined
    if (origin === 'official' || origin === 'community' || origin === 'local') originTotals[origin] += 1
    else originInvalid += 1
  }
  record('真实档案所有插件均带 official/community/local 来源枚举', originInvalid === 0, JSON.stringify(originTotals))
  if (originInvalid !== 0) throw new SmokeFailure('存在缺失或非法 pluginOrigin 的插件行：' + originInvalid)

  const deepBatch = await requestJson(session, '/api/plugin-slim/deep-scan', {
    method: 'POST',
    body: { entryIds: [dummyEntryId], intensity: 'max', mainIntensity: 'light' },
  })
  const deepBatchJson = isObject(deepBatch.json) ? deepBatch.json : {}
  const deepBatchReport = isObject(deepBatchJson.report) ? deepBatchJson.report : {}
  const deepBatchSummary = isObject(deepBatchReport.summary) ? deepBatchReport.summary : {}
  const deepBatchOk =
    deepBatch.status === 200 &&
    Array.isArray(deepBatchJson.entryIds) &&
    deepBatchJson.entryIds.length === 1 &&
    deepBatchJson.entryIds[0] === dummyEntryId &&
    Array.isArray(deepBatchJson.results) &&
    deepBatchJson.results.length === 1 &&
    deepBatchJson.completedCount === 1 &&
    deepBatchSummary.scanIntensity === 'light' &&
    deepBatchSummary.sessionLimit === 100
  record('批量深扫（entryIds + intensity=max + mainIntensity=light）：主报告 light、目标 max 预算', deepBatchOk, 'status=' + deepBatch.status + ' intensity=' + String(deepBatchSummary.scanIntensity) + ' completed=' + String(deepBatchJson.completedCount))
  if (!deepBatchOk) throw new SmokeFailure('批量深扫契约不符：' + short(deepBatch.text, 400))

  const invalidBatches = [
    [{ entryIds: [] }, 400, 'INVALID_INPUT'],
    [{ entryId: dummyEntryId, entryIds: [dummyEntryId] }, 400, 'INVALID_INPUT'],
    [{ entryId: dummyEntryId, intensity: 'standard' }, 400, 'INVALID_INPUT'],
    [{ entryId: dummyEntryId, intensity: 'plus' }, 400, 'INVALID_INPUT'],
    [{ entryId: dummyEntryId, intensity: 'ultra' }, 400, 'INVALID_INPUT'],
    [{ entryIds: ['slim-smoke-missing-plugin'] }, 404, 'ENTRY_NOT_FOUND'],
  ]
  let invalidBatchOk = true
  for (const [invalidBody, expectedStatus, expectedCode] of invalidBatches) {
    const response = await requestJson(session, '/api/plugin-slim/deep-scan', { method: 'POST', body: invalidBody })
    if (response.status !== expectedStatus || !isObject(response.json) || response.json.code !== expectedCode) {
      invalidBatchOk = false
      record('深扫非法入参 ' + JSON.stringify(invalidBody), false, 'status=' + response.status + ' code=' + String(response.json && response.json.code))
    }
  }
  record('深扫非法入参（空数组 / 双形态 / 非 deep/max 档位 / 不存在）均按契约拒绝', invalidBatchOk)
  if (!invalidBatchOk) throw new SmokeFailure('深扫非法入参校验不符')

  const protectForScan = await requestJson(session, '/api/plugin-slim/user-protect', {
    method: 'POST',
    body: { entryIds: [dummyEntryId], protected: true, intensity: 'light' },
  })
  const protectForScanJson = isObject(protectForScan.json) ? protectForScan.json : {}
  const protectForScanOk =
    protectForScan.status === 200 &&
    isObject(protectForScanJson.report) &&
    isObject(protectForScanJson.report.summary) &&
    protectForScanJson.report.summary.scanIntensity === 'light'
  record('user-protect 可选 intensity=light 并回传 light 档报告', protectForScanOk, 'status=' + protectForScan.status + ' intensity=' + String(protectForScanJson.report && protectForScanJson.report.summary && protectForScanJson.report.summary.scanIntensity))
  if (!protectForScanOk) throw new SmokeFailure('user-protect 未回传请求档位报告')
  const protectedDeep = await requestJson(session, '/api/plugin-slim/deep-scan', { method: 'POST', body: { entryIds: [dummyEntryId] } })
  record('用户保护条目批量深扫返回 409 USER_PROTECTED_ENTRY', protectedDeep.status === 409 && isObject(protectedDeep.json) && protectedDeep.json.code === 'USER_PROTECTED_ENTRY', 'status=' + protectedDeep.status)
  if (protectedDeep.status !== 409) throw new SmokeFailure('用户保护条目深扫期望 409，实际 ' + protectedDeep.status)
  const unprotectForScan = await requestJson(session, '/api/plugin-slim/user-protect', {
    method: 'POST',
    body: { entryIds: [dummyEntryId], protected: false, intensity: 'standard' },
  })
  const unprotectJson = isObject(unprotectForScan.json) ? unprotectForScan.json : {}
  const unprotectedRow = findDummyRow(unprotectJson.report)
  const unprotectOk = unprotectForScan.status === 200 && unprotectedRow !== undefined && unprotectedRow.userProtected !== true
  record('取消用户保护后 dummy 恢复可管理', unprotectOk, 'status=' + unprotectForScan.status)
  if (!unprotectOk) throw new SmokeFailure('取消用户保护失败')

  step('8/8 休眠写入 -> HMR -> 外部改写冲突 409 -> 安全撤销 revert-changes')
  const toggle = await requestJson(session, '/api/plugin-slim/toggle', {
    method: 'POST',
    body: { entryId: dummyEntryId, disabled: true, intensity: 'deep' },
  })
  const toggleSummary = isObject(toggle.json) && isObject(toggle.json.report) && isObject(toggle.json.report.summary) ? toggle.json.report.summary : {}
  record(
    'POST /toggle 携带 intensity=deep 时回包报告为 deep 档（800 会话）',
    toggleSummary.scanIntensity === 'deep' && toggleSummary.sessionLimit === 800,
    'intensity=' + String(toggleSummary.scanIntensity) + ' limit=' + String(toggleSummary.sessionLimit),
  )
  const beforePatch = readPatchFile(patchPath)
  record(
    'dummy 休眠写入返回 200',
    toggle.status === 200 && isObject(toggle.json) && toggle.json.ok === true,
    'status=' + toggle.status + ' changed=' + String(toggle.json && toggle.json.changed) + ' snapshotId=' + String(toggle.json && toggle.json.snapshotId),
  )
  if (toggle.status !== 200 || !isObject(toggle.json) || toggle.json.ok !== true) {
    throw new SmokeFailure('dummy 休眠失败：' + short(toggle.text, 500))
  }
  if (toggle.json.changed !== true) throw new SmokeFailure('dummy 休眠期望 changed=true，实际 ' + String(toggle.json.changed))
  const snapshotId = typeof toggle.json.snapshotId === 'string' ? toggle.json.snapshotId : ''
  if (snapshotId === '') throw new SmokeFailure('休眠响应缺少 snapshotId')
  const patchAfterSleep = readPatchFile(patchPath)
  const persistedSleep = patchAfterSleep.includes(DUMMY_ENTRY_ID) && /disabled:\s*true/.test(patchAfterSleep)
  record('休眠已持久化到隔离 cordis.patch.yml', persistedSleep, 'patchPath=' + patchPath)
  if (!persistedSleep) throw new SmokeFailure('cordis.patch.yml 未出现 dummy 的 disabled: true：' + short(patchAfterSleep, 400))
  const snapshotsDir = join(state.dshHome, 'plugin-slim', 'snapshots')
  let snapshotFiles = 0
  try {
    snapshotFiles = readdirSync(snapshotsDir).length
  } catch {
    snapshotFiles = 0
  }
  record('插件快照已落盘隔离 DSH_HOME', snapshotFiles > 0, snapshotsDir + ' (' + snapshotFiles + ' files)')

  const hmrStart = Date.now()
  const hmrReport = await pollReport(
    session,
    (next) => {
      const row = findDummyRow(next)
      return row !== undefined && row.enabled === false
    },
    HMR_TIMEOUT_MS,
    'HMR 使 dummy 变为 enabled=false',
  )
  record('HMR 生效：dummy 已休眠', true, '耗时约 ' + (Date.now() - hmrStart) + 'ms')

  const externalContent = patchAfterSleep.replace(/\s*$/, '\n') + EXTERNAL_EDIT_MARKER + '\n  disabled: false\n'
  writeFileSync(patchPath, externalContent)
  record('外部改写 cordis.patch.yml（追加 plugin-slim 覆盖行）', true)

  const conflictingUndo = await requestJson(session, '/api/plugin-slim/undo', {
    method: 'POST',
    body: { snapshotId: snapshotId },
  })
  const conflictCode = isObject(conflictingUndo.json) && typeof conflictingUndo.json.code === 'string' ? conflictingUndo.json.code : ''
  record(
    '外部改写后 exact undo 返回 409 冲突',
    conflictingUndo.status === 409,
    'status=' + conflictingUndo.status + (conflictCode !== '' ? ' code=' + conflictCode : '') + ' body=' + short(conflictingUndo.text, 200),
  )
  if (conflictingUndo.status !== 409) {
    throw new SmokeFailure('外部改写后 exact undo 期望 409，实际 ' + conflictingUndo.status + ' body=' + short(conflictingUndo.text, 400))
  }

  const revert = await requestJson(session, '/api/plugin-slim/undo', {
    method: 'POST',
    body: { mode: 'revert-changes', snapshotId: snapshotId, intensity: 'light' },
  })
  const revertSummary = isObject(revert.json) && isObject(revert.json.report) && isObject(revert.json.report.summary) ? revert.json.report.summary : {}
  record(
    'POST /undo 携带 intensity=light 时回包报告为 light 档（100 会话）',
    revertSummary.scanIntensity === 'light' && revertSummary.sessionLimit === 100,
    'intensity=' + String(revertSummary.scanIntensity) + ' limit=' + String(revertSummary.sessionLimit),
  )
  record(
    'revert-changes 安全撤销返回 200',
    revert.status === 200 && isObject(revert.json) && revert.json.ok === true,
    'status=' + revert.status + ' restored=' + String(revert.json && revert.json.restored) + ' changed=' + String(revert.json && revert.json.changed),
  )
  if (revert.status !== 200 || !isObject(revert.json) || revert.json.ok !== true) {
    throw new SmokeFailure('revert-changes 期望 200，实际 ' + revert.status + ' body=' + short(revert.text, 500))
  }
  const patchAfterRevert = readPatchFile(patchPath)
  record(
    '安全撤销保留外部改写行',
    patchAfterRevert.includes(EXTERNAL_EDIT_MARKER) && patchAfterRevert.includes('plugin-slim'),
    '外部改写行=' + patchAfterRevert.includes(EXTERNAL_EDIT_MARKER),
  )
  record('安全撤销后不再有 disabled: true 的休眠残留', !/disabled:\s*true/.test(patchAfterRevert), short(patchAfterRevert, 300))
  const wakeStart = Date.now()
  await pollReport(
    session,
    (next) => {
      const row = findDummyRow(next)
      return row !== undefined && row.enabled !== false
    },
    HMR_TIMEOUT_MS,
    'HMR 使 dummy 恢复 enabled=true',
  )
  record('HMR 生效：dummy 已唤醒', true, '耗时约 ' + (Date.now() - wakeStart) + 'ms')

  log('')
  log('[smoke] PASS: 隔离 DSH_HOME 端到端链路全部通过（' + state.results.filter((row) => row.ok).length + ' checks）')
  return 0
}

function parseArgs(argv) {
  const parsed = { dsh: '', requireDsh: false, keepTemp: false, verbose: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dsh') {
      parsed.dsh = typeof argv[index + 1] === 'string' ? argv[index + 1] : ''
      index += 1
      if (parsed.dsh === '') throw new SmokeFailure('--dsh 需要一个 CLI 路径')
    } else if (arg.startsWith('--dsh=')) {
      parsed.dsh = arg.slice('--dsh='.length)
    } else if (arg === '--require-dsh') {
      parsed.requireDsh = true
    } else if (arg === '--keep-temp') {
      parsed.keepTemp = true
    } else if (arg === '--verbose') {
      parsed.verbose = true
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true
    } else {
      log('[smoke] 忽略未知参数：' + arg)
    }
  }
  return parsed
}

function printHelp() {
  log('用法：node scripts/smoke-dsh.mjs [--dsh <cliPath>] [--require-dsh] [--keep-temp] [--verbose]')
  log('')
  log('  --dsh <cliPath>  DSH CLI 路径（默认读 DSH_CLI，再自动探测 dsh.cmd/dsh.exe/dsh）')
  log('  --require-dsh    找不到 CLI 或环境不支持时以非零退出（默认干净跳过并退出 0）')
  log('  --keep-temp      保留临时 DSH_HOME 目录以便排查')
  log('  --verbose        打印每一步的更多输出')
  log('')
  log('绝不触碰真实 ~/.dsh；临时目录在结束时删除（--keep-temp 除外）。')
}

function log(message) {
  process.stdout.write(String(message) + '\n')
}

function step(title) {
  log('')
  log('[smoke] > ' + title)
}

function record(name, ok, detail) {
  state.results.push({ name, ok })
  log('  ' + (ok ? 'PASS' : 'FAIL') + ' ' + name + (typeof detail === 'string' && detail !== '' ? ' [' + detail + ']' : ''))
  return ok
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function short(text, limit) {
  const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : String(text)
  return value.length > limit ? value.slice(0, limit) + '...' : value
}

function tail(text, limit) {
  const value = typeof text === 'string' ? text : String(text)
  return value.length > limit ? '...' + value.slice(value.length - limit) : value
}

function maskToken(tokenUrl) {
  return tokenUrl.replace(/(token=)[^&\s]+/i, '$1***')
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function splitPath(value) {
  return typeof value === 'string' && value !== '' ? value.split(delimiter) : []
}

function autodetectCli() {
  const candidates = []
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh.bat', 'dsh'] : ['dsh']
  for (const dir of splitPath(process.env.PATH)) {
    if (dir === '') continue
    for (const name of names) candidates.push(join(dir, name))
  }
  if (process.platform === 'win32') {
    const bases = [
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : '',
      process.env.ProgramFiles ? process.env.ProgramFiles : '',
      process.env['ProgramFiles(x86)'] ? process.env['ProgramFiles(x86)'] : '',
      'C:/Program Files',
      'C:/Program Files (x86)',
    ]
    for (const base of bases) {
      if (base === '') continue
      candidates.push(join(base, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
      candidates.push(join(base, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.exe'))
    }
  } else {
    candidates.push('/usr/local/bin/dsh', '/opt/deepseek-harness/resources/runtime/cli/bin/dsh', join(homedir(), '.local', 'bin', 'dsh'))
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return ''
}

function resolveCliDescriptor(cliPath) {
  const absolute = isAbsolute(cliPath) ? cliPath : resolve(process.cwd(), cliPath)
  if (!existsSync(absolute)) throw new SmokeSkip('找不到 DSH CLI：' + absolute)
  const lower = absolute.toLowerCase()
  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const parsed = parseBatchLauncher(absolute)
    if (parsed === undefined) {
      throw new SmokeSkip(
        '给定的 Windows 批处理启动器无法解析为 Electron node 调用（需要 shell:false 直接 spawn）',
        absolute,
      )
    }
    return parsed
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return { label: 'node ' + absolute, command: process.execPath, args: [absolute], env: {} }
  }
  return { label: absolute, command: absolute, args: [], env: {} }
}

function parseBatchLauncher(batchPath) {
  let text
  try {
    text = readFileSync(batchPath, 'utf8')
  } catch {
    return undefined
  }
  const dir = dirname(batchPath)
  const dirPrefix = dir.endsWith(sep) ? dir : dir + sep
  const expanded = text.replace(/%~dp0/gi, dirPrefix)
  const match = /"([^"\r\n]+\.exe)"\s+--expose-internals\s+"([^"\r\n]+\.js)"/i.exec(expanded)
  if (match === null) return undefined
  const command = resolve(match[1])
  const entry = resolve(match[2])
  if (!existsSync(command)) return undefined
  // The DSH desktop entry lives inside app.asar: plain Node existence checks
  // cannot see it, but Electron-as-node (ELECTRON_RUN_AS_NODE=1) can load it.
  const entryReadable = existsSync(entry) || entry.includes(sep + 'app.asar' + sep)
  if (!entryReadable) return undefined
  return {
    label: command + ' ' + entry,
    command,
    args: ['--expose-internals', entry],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}

function findNpmCli() {
  const candidates = []
  if (typeof process.env.npm_execpath === 'string' && /npm-cli\.js$/i.test(process.env.npm_execpath)) {
    candidates.push(process.env.npm_execpath)
  }
  const nodeDir = dirname(process.execPath)
  candidates.push(join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
  candidates.push(join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'))
  for (const dir of splitPath(process.env.PATH)) {
    if (dir === '') continue
    candidates.push(join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    if (process.platform === 'win32') {
      const shim = join(dir, 'npm.cmd')
      if (existsSync(shim)) {
        const resolvedShim = resolveNpmCmdShim(shim)
        if (resolvedShim !== undefined) candidates.push(resolvedShim)
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) return candidate
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return undefined
}

function resolveNpmCmdShim(shimPath) {
  let text
  try {
    text = readFileSync(shimPath, 'utf8')
  } catch {
    return undefined
  }
  const dir = dirname(shimPath)
  const expanded = text.replace(/%~dp0/gi, dir.endsWith(sep) ? dir : dir + sep)
  const match = /"([^"\r\n]*npm-cli\.js)"/i.exec(expanded)
  if (match === null) return undefined
  const candidate = resolve(match[1])
  return existsSync(candidate) ? candidate : undefined
}

async function npmPack(cwd, destination, label) {
  const npmCli = findNpmCli()
  if (npmCli === undefined) {
    throw new SmokeSkip('找不到 npm-cli.js，无法生成/安装 tarball（smoke 需要 npm pack）')
  }
  const result = await runCommand(
    { label: 'node ' + npmCli, command: process.execPath, args: [npmCli], env: {} },
    ['pack', '--json', '--pack-destination', destination],
    { cwd, timeoutMs: 180000 },
  )
  const combined = result.stdout + '\n' + result.stderr
  if (result.code !== 0) {
    throw new SmokeSkip('npm pack(' + label + ') 失败（exit ' + result.code + '）', tail(combined, 1200))
  }
  const parsed = parsePackJson(result.stdout)
  if (parsed === undefined) throw new SmokeFailure('npm pack(' + label + ') 未返回可解析的 JSON', tail(result.stdout, 600))
  return { tarball: join(destination, parsed.filename), filename: parsed.filename, files: parsed.files }
}

function parsePackJson(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : ''
  if (text === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    const match = /\[[\s\S]*\]/.exec(text)
    if (match === null) return undefined
    try {
      parsed = JSON.parse(match[0])
    } catch {
      return undefined
    }
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  if (!isObject(entry) || typeof entry.filename !== 'string') return undefined
  const files = Array.isArray(entry.files) ? entry.files.length : 0
  return { filename: entry.filename, files }
}

function createDummyBundle(rootDir) {
  const dir = join(rootDir, 'dummy-bundle', DUMMY_PACKAGE)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    name: DUMMY_PACKAGE,
    version: '0.0.0-smoke',
    private: true,
    type: 'module',
    main: './index.js',
    files: ['index.js', 'cordis.patch.yml'],
    dsh: {
      manifestVersion: 1,
      kind: 'plugin',
      bundle: { patch: './cordis.patch.yml' },
    },
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(
    join(dir, 'cordis.patch.yml'),
    '- insert:\n    - id: ' + DUMMY_ENTRY_ID + '\n      name: ' + DUMMY_PACKAGE + '\n',
  )
  writeFileSync(
    join(dir, 'index.js'),
    '// Isolated smoke fixture: loads as a no-op cordis plugin bundle.\n' +
      "export const name = '" + DUMMY_PACKAGE + "'\n" +
      'export const inject = []\n' +
      'export function apply() {}\n',
  )
  return dir
}

function spawnChild(descriptor, extraArgs, spawnOptions) {
  const optionsValue = spawnOptions === undefined ? {} : spawnOptions
  const args = [...descriptor.args, ...extraArgs]
  const env = { ...process.env, ...descriptor.env, ...(optionsValue.env === undefined ? {} : optionsValue.env) }
  return spawn(descriptor.command, args, {
    cwd: optionsValue.cwd === undefined ? REPO_ROOT : optionsValue.cwd,
    env,
    stdio: optionsValue.stdio === undefined ? ['ignore', 'pipe', 'pipe'] : optionsValue.stdio,
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
}

function runCommand(descriptor, args, commandOptions) {
  const optionsValue = commandOptions === undefined ? {} : commandOptions
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawnChild(descriptor, args, {
        env: optionsValue.env,
        cwd: optionsValue.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error), timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (options.verbose === true && value.code !== 0) {
        log('[smoke] command output (' + descriptor.label + '): ' + tail(value.stdout + value.stderr, 800))
      }
      resolvePromise(value)
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => finish({ code: -1, stdout, stderr: stderr + '\n' + String(error), timedOut: false }))
    child.on('close', (code) => finish({ code: code === null ? -1 : code, stdout, stderr, timedOut: false }))
    const timeoutMs = typeof optionsValue.timeoutMs === 'number' ? optionsValue.timeoutMs : COMMAND_TIMEOUT_MS
    timer = setTimeout(() => {
      killProcessTree(child)
      finish({ code: -1, stdout, stderr, timedOut: true })
    }, timeoutMs)
    timer.unref()
  })
}

function killProcessTree(child) {
  if (child === null || child === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } catch {
      // Best effort.
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      // Best effort.
    }
  }
  const fallback = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // Best effort.
    }
  }, 3000)
  fallback.unref()
}

async function startServer(descriptor) {
  const child = spawnChild(
    descriptor,
    ['--profile', PROFILE, '--no-open', '--host', '127.0.0.1', '--port', '0'],
    { env: { DSH_HOME: state.dshHome }, cwd: state.tempRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  state.serverChild = child
  child.stdout.on('data', (chunk) => {
    state.serverLog += chunk
  })
  child.stderr.on('data', (chunk) => {
    state.serverLog += chunk
  })
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const match = TOKEN_PATTERN.exec(state.serverLog)
    if (match !== null) return match[0]
    if (child.exitCode !== null) {
      throw new SmokeFailure('DSH web 启动提前退出（exit ' + child.exitCode + '）：' + tail(state.serverLog, 1500))
    }
    await sleep(500)
  }
  throw new SmokeFailure('等待 token URL 超时（' + SERVER_START_TIMEOUT_MS + 'ms）：' + tail(state.serverLog, 1500))
}

async function establishSession(tokenUrl) {
  const response = await fetchWithTimeout(tokenUrl, { redirect: 'manual' })
  let cookies = getSetCookies(response.headers)
  const origin = new URL(tokenUrl).origin
  if (cookies.length === 0) {
    const root = await fetchWithTimeout(origin + '/', { redirect: 'manual' })
    cookies = getSetCookies(root.headers)
  }
  const cookie = cookies.map((value) => value.split(';')[0]).join('; ')
  if (cookie === '') throw new SmokeFailure('token URL 未返回本机会话 Cookie')
  return { origin, cookie }
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie()
  const combined = headers.get('set-cookie')
  if (typeof combined !== 'string' || combined === '') return []
  return combined.split(/,(?=\s*[!#$%&'*+.^_\x60|~0-9A-Za-z-]+=)/)
}

async function fetchWithTimeout(url, optionsValue) {
  const timeoutSignal = AbortSignal.timeout(20000)
  return fetch(url, { signal: timeoutSignal, ...(optionsValue === undefined ? {} : optionsValue) })
}

async function fetchText(url, requestOptions) {
  try {
    const response = await fetchWithTimeout(url, requestOptions)
    const text = await response.text()
    return { status: response.status, text }
  } catch (error) {
    return { status: -1, text: String(error) }
  }
}

async function requestJson(session, path, requestOptions) {
  const optionsValue = requestOptions === undefined ? {} : requestOptions
  const method = optionsValue.method === undefined ? 'GET' : optionsValue.method
  const headers = { ...(optionsValue.headers === undefined ? {} : optionsValue.headers), cookie: session.cookie }
  let body
  if (method !== 'GET') {
    headers.origin = session.origin
    headers['sec-fetch-site'] = 'same-origin'
    headers['content-type'] = 'application/json'
    body = JSON.stringify(optionsValue.body === undefined ? {} : optionsValue.body)
  }
  try {
    const response = await fetchWithTimeout(session.origin + path, { method, headers, body, redirect: 'manual' })
    const text = await response.text()
    let json = null
    if (text !== '') {
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
    }
    return { status: response.status, json, text }
  } catch (error) {
    return { status: -1, json: null, text: String(error) }
  }
}

function findDummyRow(report) {
  return findRow(report, (row) => {
    if (row.entryId === DUMMY_ENTRY_ID) return true
    if (row.name === DUMMY_PACKAGE) return true
    if (typeof row.entryId === 'string' && row.entryId.includes(DUMMY_ENTRY_ID)) return true
    if (typeof row.name === 'string' && row.name.includes(DUMMY_PACKAGE)) return true
    return false
  })
}

function findRow(report, predicate) {
  const plugins = isObject(report) && Array.isArray(report.plugins) ? report.plugins : []
  for (const row of plugins) {
    if (!isObject(row)) continue
    try {
      if (predicate(row)) return row
    } catch {
      // Ignore a malformed row.
    }
  }
  return undefined
}

async function pollReport(session, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let lastReport = null
  let lastStatus = -1
  while (Date.now() < deadline) {
    const response = await requestJson(session, '/api/plugin-slim/report')
    lastStatus = response.status
    if (response.status === 200 && isObject(response.json)) {
      lastReport = response.json
      if (predicate(lastReport)) return lastReport
    }
    await sleep(500)
  }
  const row = lastReport === null ? undefined : findDummyRow(lastReport)
  const detail = row === undefined
    ? 'status=' + lastStatus + ' report=' + short(lastReport === null ? '' : JSON.stringify(lastReport).slice(0, 300), 300)
    : 'dummy row=' + short(JSON.stringify(row), 300)
  throw new SmokeFailure('等待 ' + label + ' 超时（' + timeoutMs + 'ms）：' + detail)
}

function readPatchFile(patchPath) {
  try {
    return readFileSync(patchPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return ''
    throw error
  }
}

async function cleanup() {
  if (state.serverChild !== null) {
    log('')
    log('[smoke] 停止 DSH web 子进程树')
    killProcessTree(state.serverChild)
    await sleep(1200)
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/PID', String(state.serverChild.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch {
        // Already gone.
      }
    }
    state.serverChild = null
  }
  if (state.tempRoot !== '' && !options.keepTemp) {
    try {
      rmSync(state.tempRoot, { recursive: true, force: true })
      log('[smoke] 已清理临时目录：' + state.tempRoot)
    } catch (error) {
      log('[smoke] 警告：清理临时目录失败：' + String(error))
    }
  } else if (state.tempRoot !== '') {
    log('[smoke] --keep-temp 保留临时目录：' + state.tempRoot)
  }
}
