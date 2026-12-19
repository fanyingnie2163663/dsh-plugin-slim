#!/usr/bin/env node
/**
 * Read-only local verification gate for a real DSH profile.
 *
 * Usage:
 *   node scripts/audit-real-profile.mjs
 *   node scripts/audit-real-profile.mjs --profile-dir <path> --runtime <ver>
 *
 * It only reads the profile package.json, cordis.patch.yml and node_modules
 * (including skills/<name>/SKILL.md) through the same host + compat + overlap +
 * checkup modules used by the panel. No network, no writes, no installs.
 * Exits non-zero when the false-positive guard is hit or a required
 * compatibility row disappeared from the report.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { buildCheckupReport } from '../lib/checkup.js'
import { createHostAdapter } from '../lib/host.js'

const DEFAULT_RUNTIME = '0.3.0-rc.4'
const FALSE_POSITIVE_GUARDS = Object.freeze([
  'dsh-claude-style',
  'dsh-whale-widget',
  'dsh-better-sidebar',
  'dsh-plugin-slim',
])
const COMPAT_ISSUE_STATUSES = new Set(['bundle-skipped', 'row-denied', 'load-failed', 'rc-risk'])

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : []
  let profileDir = join(homedir(), '.dsh', 'profiles', 'desktop')
  let runtime = DEFAULT_RUNTIME
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--profile-dir' || arg === '--runtime') {
      const value = args[index + 1]
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error('缺少 ' + arg + ' 的值')
      }
      if (arg === '--profile-dir') profileDir = value.trim()
      else runtime = value.trim()
      index += 1
      continue
    }
    if (arg.startsWith('--profile-dir=')) {
      const value = arg.slice('--profile-dir='.length).trim()
      if (value === '') throw new Error('--profile-dir 不能为空')
      profileDir = value
      continue
    }
    if (arg.startsWith('--runtime=')) {
      const value = arg.slice('--runtime='.length).trim()
      if (value === '') throw new Error('--runtime 不能为空')
      runtime = value
      continue
    }
    if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/audit-real-profile.mjs [--profile-dir <path>] [--runtime <ver>]')
      process.exit(0)
    }
    throw new Error('未知参数: ' + arg)
  }
  if (profileDir === '~') profileDir = homedir()
  else if (profileDir.startsWith('~/') || profileDir.startsWith('~\\')) {
    profileDir = join(homedir(), profileDir.slice(2))
  }
  return { profileDir, runtime }
}

function isGuardPlugin(plugin, guardName) {
  if (!plugin || typeof plugin !== 'object') return false
  if (plugin.name === guardName) return true
  if (guardName === 'dsh-plugin-slim') {
    return plugin.entryId === 'plugin-slim' || plugin.entryId === 'dsh-plugin-slim'
  }
  return plugin.entryId === guardName
}

async function main() {
  const { profileDir, runtime } = parseArgs(process.argv.slice(2))
  if (!existsSync(join(profileDir, 'package.json'))) {
    console.error('未找到档案 package.json: ' + join(profileDir, 'package.json'))
    process.exitCode = 1
    return
  }
  let profilePackage
  try {
    profilePackage = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
  } catch (error) {
    console.error('读取档案 package.json 失败: ' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
    return
  }
  const dependencies =
    profilePackage && typeof profilePackage === 'object' && profilePackage.dependencies && typeof profilePackage.dependencies === 'object'
      ? profilePackage.dependencies
      : {}

  const ctx = {
    get(name) {
      if (name === 'runtimeVersion' || name === 'dshRuntime' || name === 'dshApp') return runtime
      return undefined
    },
  }
  const adapter = createHostAdapter(ctx, {
    profilePath: profileDir,
    profileName: profileDir.split(/[\\/]/).filter((part) => part !== '').pop() ?? '',
    env: {},
    argv: [],
  })
  const startedAt = performance.now()
  const listed = await adapter.listEntries()
  const entriesMs = performance.now() - startedAt
  const toolsStartedAt = performance.now()
  const toolResult = await adapter.listTools()
  const toolsMs = performance.now() - toolsStartedAt
  const reportStartedAt = performance.now()
  const report = await buildCheckupReport({
    entries: listed.entries,
    tools: toolResult.tools,
    usage: { unknown: true, byTool: new Map() },
    diagnostics: adapter.getDiagnostics(),
    warnings: [...(listed.warnings ?? []), ...(toolResult.warnings ?? [])],
    now: new Date(),
    profilePath: profileDir,
    runtimeVersion: runtime,
    exemptions: listed.exemptions ?? {},
    deepScanEntryIds: [],
  })
  const reportMs = performance.now() - reportStartedAt
  const totalMs = performance.now() - startedAt

  const plugins = Array.isArray(report.plugins) ? report.plugins : []
  const groups = Array.isArray(report.overlapGroups) ? report.overlapGroups : []
  const pluginsWithSkills = plugins.filter((plugin) => (plugin.skillCount ?? 0) > 0)
  const repoUrlCount = plugins.filter((plugin) => typeof plugin.repoUrl === 'string' && plugin.repoUrl !== '').length
  const compatIssues = plugins.filter(
    (plugin) => plugin.compat && COMPAT_ISSUE_STATUSES.has(plugin.compat.status),
  )
  const exempted = plugins.filter((plugin) => plugin.compat && plugin.compat.status === 'exempted')
  const allSkills = plugins.flatMap((plugin) => (Array.isArray(plugin.skills) ? plugin.skills : []))
  const blockMarkerSkills = allSkills.filter((skill) => /^[>|][+-]?$/.test(String(skill.description ?? '').trim()))
  const describedSkills = allSkills.filter((skill) => {
    const text = String(skill.description ?? '').trim()
    return text !== '' && !/^[>|][+-]?$/.test(text)
  })
  const skillDescriptionRate = allSkills.length === 0 ? 1 : describedSkills.length / allSkills.length

  console.log('=== 轻装 · 真实档案只读验真 ===')
  console.log('档案目录: ' + profileDir)
  console.log('模拟运行时: ' + runtime)
  console.log(
    '耗时: 读取插件 ' +
      entriesMs.toFixed(1) +
      ' ms / 读取工具 ' +
      toolsMs.toFixed(1) +
      ' ms / 报告与重合 ' +
      reportMs.toFixed(1) +
      ' ms / 总计 ' +
      totalMs.toFixed(1) +
      ' ms',
  )
  console.log('插件总数: ' + plugins.length)
  console.log(
    '含 Skills 插件数: ' +
      pluginsWithSkills.length +
      ' / Skills 总数: ' +
      (report.summary.totalSkills ?? 0),
  )
  console.log(
    'Skill 描述非空率: ' +
      (skillDescriptionRate * 100).toFixed(1) +
      '% (' +
      describedSkills.length +
      '/' +
      allSkills.length +
      ')',
  )
  console.log('repoUrl 覆盖: ' + repoUrlCount + '/' + plugins.length)
  console.log('常驻工具: ' + (report.summary.alwaysLoadedTools ?? 0) + ' / Token: ' + (report.summary.alwaysLoadedTokens ?? 0))
  console.log('Skills Token: ' + (report.summary.totalSkillTokens ?? 0))
  console.log('')

  console.log('重合组 (' + groups.length + '):')
  if (groups.length === 0) {
    console.log('  - 未发现功能重合组')
  } else {
    for (const group of groups) {
      const members = Array.isArray(group.members) ? group.members : []
      console.log(
        '  - [' +
          group.kind +
          '] ' +
          group.title +
          (group.domainId ? ' (' + group.domainId + ')' : ''),
      )
      console.log(
        '    成员: ' +
          members
            .map((member) => member.name || member.entryId)
            .join(', '),
      )
      console.log('    功能点: ' + (Array.isArray(group.matchedFeatures) ? group.matchedFeatures.join(', ') : ''))
      console.log(
        '    可减负: ' +
          (group.reducibleTokens ?? 0) +
          ' Token（其中 Skills ' +
          (group.reducibleSkillTokens ?? 0) +
          ' Token）',
      )
    }
  }
  console.log('')

  console.log('兼容问题插件 (' + compatIssues.length + (exempted.length > 0 ? '，另有豁免 ' + exempted.length : '') + '):')
  if (compatIssues.length === 0) {
    console.log('  - 无')
  } else {
    for (const plugin of compatIssues) {
      console.log(
        '  - ' +
          plugin.name +
          '@' +
          (plugin.version ?? '?') +
          ' [' +
          plugin.compat.status +
          '] ' +
          (plugin.compat.reason ?? ''),
      )
    }
  }
  for (const plugin of exempted) {
    console.log('  - (豁免) ' + plugin.name + '@' + (plugin.version ?? '?') + ' [' + plugin.compat.status + ']')
  }
  console.log('')

  const violations = []

  // Multi-line YAML block scalars must never be truncated to a literal ">"/"|"
  // marker or leave the whole skill inventory without usable descriptions.
  if (blockMarkerSkills.length > 0) {
    violations.push('有 ' + blockMarkerSkills.length + ' 个 Skill 的描述被截断为 YAML 块标记（> / |）')
  }
  if (allSkills.length > 0 && skillDescriptionRate < 0.5) {
    violations.push(
      'Skill 描述非空率过低（' +
        (skillDescriptionRate * 100).toFixed(1) +
        '%），可能存在多行 frontmatter 解析失效',
    )
  }
  for (const group of groups) {
    if (group.domainId !== 'code-review') continue
    const redundantIds = Array.isArray(group.redundantEntryIds) ? group.redundantEntryIds : []
    const superpowers = plugins.filter(
      (plugin) => plugin.name === 'superpowers-dsh' || plugin.entryId === 'superpowers-dsh',
    )
    for (const plugin of superpowers) {
      if (redundantIds.includes(plugin.entryId)) {
        violations.push('superpowers-dsh 被单条 code review 技能误判为垂直域冗余副本')
      }
    }
  }

  // False-positive guard: pure host theme / sidebar / widget plugins and 轻装
  // itself must never appear in any overlap group.
  console.log('误报守卫:')
  for (const guardName of FALSE_POSITIVE_GUARDS) {
    const matches = plugins.filter((plugin) => isGuardPlugin(plugin, guardName))
    const overlapCounts = matches.filter((plugin) => Array.isArray(plugin.overlaps) && plugin.overlaps.length > 0)
    if (overlapCounts.length > 0) {
      violations.push(guardName + ' 命中功能重合误报')
    }
    console.log(
      '  - ' +
        guardName +
        ': ' +
        (matches.length === 0 ? '未安装' : '已扫描 ' + matches.length + ' 条') +
        '，重合 ' +
        overlapCounts.length +
        ' 条',
    )
  }
  for (const group of groups) {
    for (const member of Array.isArray(group.members) ? group.members : []) {
      if (member.unattributed === true) continue
      for (const guardName of FALSE_POSITIVE_GUARDS) {
        if (isGuardPlugin(member, guardName)) {
          const message = guardName + ' 出现在重合组 ' + group.id + ' 中'
          if (!violations.includes(guardName + ' 命中功能重合误报')) violations.push(message)
        }
      }
    }
  }

  // Gate-skipped dependency coverage: a profile dependency skipped out of the
  // loader view must still be present and evaluated honestly.
  if (Object.hasOwn(dependencies, 'dsh-ops')) {
    const opsPlugins = plugins.filter(
      (plugin) => plugin.name === 'dsh-ops' || plugin.entryId === 'dsh-ops',
    )
    if (opsPlugins.length === 0) {
      violations.push('档案依赖 dsh-ops 未出现在体检报告中（bundle 跳过补齐失效）')
    } else {
      const ops = opsPlugins[0]
      const runtimeIs03 = /^0[.]3[.]/.test(runtime)
      if (
        ops.version === '0.5.7' &&
        runtimeIs03 &&
        !COMPAT_ISSUE_STATUSES.has(ops.compat?.status) &&
        ops.compat?.status !== 'exempted' &&
        !(ops.compat?.status === 'sleeping' && ops.configuredEnabled === false)
      ) {
        violations.push('dsh-ops@0.5.7 未落入兼容问题（当前状态: ' + String(ops.compat?.status) + '）')
      }
      console.log(
        '  - dsh-ops@' +
          (ops.version ?? '?') +
          ': 已检出，兼容状态 ' +
          String(ops.compat?.status ?? 'unknown'),
      )
    }
  }
  console.log('')

  if (violations.length > 0) {
    console.error('验真失败:')
    for (const violation of violations) console.error('  - ' + violation)
    process.exitCode = 1
    return
  }
  console.log('验真通过：误报守卫 0 命中，兼容问题与功能重合已如实检出。')
}

main().catch((error) => {
  console.error('验真脚本异常: ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
