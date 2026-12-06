#!/usr/bin/env node
'use strict'
/**
 * 轻装 (Plugin Slim) backend verification entry.
 *
 * Usage:
 *   node scripts/verify.cjs               # syntax check + unit tests
 *   node scripts/verify.cjs --syntax-only # syntax check only
 *   node scripts/verify.cjs --coverage    # syntax check + tests with coverage
 *
 * Syntax check runs `node --check` over every real source file: lib/*.js,
 * scripts/*.cjs, test/*.test.js and client.js once Track B has delivered it.
 * A missing client.js is reported clearly but never blocks the backend unit
 * tests. No dependency is installed and no network request is made.
 */
const { existsSync, readdirSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = resolve(__dirname, '..')
const ARGS = process.argv.slice(2)
const SYNTAX_ONLY = ARGS.includes('--syntax-only')
const COVERAGE = ARGS.includes('--coverage')

/** List regular files directly inside `relativeDir` matching `predicate`. */
function listFiles(relativeDir, predicate) {
  const absoluteDir = join(ROOT, relativeDir)
  if (!existsSync(absoluteDir)) return []
  return readdirSync(absoluteDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && predicate(entry.name))
    .map((entry) => join(relativeDir, entry.name))
    .sort()
}

/** Every real source file this repository ships or verifies. */
function collectSources() {
  const files = [
    ...listFiles('lib', (name) => /\.(?:js|mjs|cjs)$/.test(name)),
    ...listFiles('scripts', (name) => /\.(?:js|mjs|cjs)$/.test(name)),
    ...listFiles('test', (name) => /\.test\.(?:js|mjs|cjs)$/.test(name)),
  ]
  if (existsSync(join(ROOT, 'client.js'))) files.push('client.js')
  return files
}

/** Collect the unit-test files (only test/*.test.js). */
function collectTests() {
  return listFiles('test', (name) => name.endsWith('.test.js'))
}

/** Run `node --check` on one file. */
function checkSyntax(relativeFile) {
  const result = spawnSync(process.execPath, ['--check', join(ROOT, relativeFile)], { encoding: 'utf8' })
  return {
    ok: result.status === 0,
    output: [result.stdout, result.stderr].filter((text) => typeof text === 'string' && text.trim() !== '').join('\n').trim(),
  }
}

function main() {
  console.log('[plugin-slim] 语法检查（node --check）')

  const sources = collectSources()
  if (sources.length === 0) {
    console.error('[plugin-slim] 未找到任何源码文件，请检查项目结构。')
    process.exit(1)
  }
  let syntaxFailures = 0
  for (const file of sources) {
    const result = checkSyntax(file)
    if (result.ok) {
      console.log('  ✔ ' + file)
    } else {
      syntaxFailures += 1
      console.error('  ✖ ' + file)
      if (result.output !== '') console.error(result.output.replace(/^/gm, '    '))
    }
  }
  if (!existsSync(join(ROOT, 'client.js'))) {
    console.log('[plugin-slim] 提示：client.js 尚未由 Track B 交付，已跳过前端语法检查；后端单测不受影响。')
  }
  if (syntaxFailures > 0) {
    console.error('[plugin-slim] 语法检查失败：' + syntaxFailures + ' 个文件未通过。')
    process.exit(1)
  }
  console.log('[plugin-slim] 语法检查通过：' + sources.length + ' 个文件。')

  if (SYNTAX_ONLY) {
    console.log('[plugin-slim] --syntax-only：跳过单元测试。')
    return
  }

  const tests = collectTests()
  if (tests.length === 0) {
    console.error('[plugin-slim] 未找到 test/*.test.js，无法执行单元测试。')
    process.exit(1)
  }
  console.log('[plugin-slim] 单元测试（node --test' + (COVERAGE ? ' --experimental-test-coverage' : '') + '）：' + tests.length + ' 个测试文件')
  const testArgs = ['--test']
  if (COVERAGE) testArgs.push('--experimental-test-coverage')
  for (const file of tests) testArgs.push(join(ROOT, file))
  const result = spawnSync(process.execPath, testArgs, { cwd: ROOT, stdio: 'inherit' })
  if (result.error) {
    console.error('[plugin-slim] 启动单元测试失败：' + String(result.error.message || result.error))
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error('[plugin-slim] 单元测试失败（exit code ' + String(result.status) + '）。')
    process.exit(result.status === null ? 1 : result.status)
  }
  console.log('[plugin-slim] 单元测试全部通过。')
}

main()
