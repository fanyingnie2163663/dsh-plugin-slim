import test from 'node:test'
import assert from 'node:assert/strict'
import { estimateTokensFromText, estimateToolFootprint, sumFootprints } from '../lib/footprint.js'

test('estimateTokensFromText: empty and non-string input is 0', () => {
  assert.equal(estimateTokensFromText(''), 0)
  assert.equal(estimateTokensFromText(null), 0)
  assert.equal(estimateTokensFromText(undefined), 0)
  assert.equal(estimateTokensFromText(42), 0)
})

test('estimateTokensFromText: CJK is estimated heavier than ASCII per character', () => {
  assert.equal(estimateTokensFromText('abcdefghij'), Math.ceil(10 * 0.28))
  assert.equal(estimateTokensFromText('一二三四五六七八九十'), Math.ceil(10 * 0.7))
  assert.equal(estimateTokensFromText('abc中文'), Math.ceil(3 * 0.28 + 2 * 0.7))
  assert.ok(estimateTokensFromText('中文中文') > estimateTokensFromText('abcd'))
})

test('estimateTokensFromText: Hangul syllables and jamo use CJK weight', () => {
  assert.equal(estimateTokensFromText('한글'), Math.ceil(2 * 0.7))
  assert.equal(estimateTokensFromText('ㄱㄴㄷ'), Math.ceil(3 * 0.7))
  assert.equal(estimateTokensFromText('\u1100\u1161'), Math.ceil(2 * 0.7))
  assert.equal(estimateTokensFromText('abc한글'), Math.ceil(3 * 0.28 + 2 * 0.7))
  assert.ok(estimateTokensFromText('한글한글') > estimateTokensFromText('abcd'))
})

test('estimateToolFootprint: measures the name+description+parameters JSON', () => {
  const tool = { name: 'demo', description: '读取文件', parameters: { type: 'object' } }
  const footprint = estimateToolFootprint(tool)
  assert.equal(footprint.deferred, false)
  assert.equal(footprint.schemaMeasured, true)
  const serialized = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })
  assert.equal(footprint.chars, serialized.length)
  assert.equal(footprint.estimatedTokens, estimateTokensFromText(serialized))
})

test('estimateToolFootprint: deferLoading=true is reported as deferred', () => {
  const footprint = estimateToolFootprint({ name: 'slow', description: 'x', deferLoading: true })
  assert.equal(footprint.deferred, true)
  assert.equal(footprint.schemaMeasured, true)
})

test('estimateToolFootprint: a tool without parameters still measures name+description', () => {
  const footprint = estimateToolFootprint({ name: 'n', description: 'd' })
  assert.equal(footprint.schemaMeasured, true)
  assert.equal(footprint.chars, JSON.stringify({ name: 'n', description: 'd' }).length)
})

test('estimateToolFootprint: circular parameters degrade without throwing', () => {
  const parameters = {}
  parameters.self = parameters
  const footprint = estimateToolFootprint({ name: 'loop', description: 'd', parameters })
  assert.equal(footprint.schemaMeasured, false)
  assert.equal(footprint.chars, JSON.stringify({ name: 'loop', description: 'd' }).length)
})

test('estimateToolFootprint: BigInt parameters degrade without throwing', () => {
  const footprint = estimateToolFootprint({ name: 'big', description: 'd', parameters: { n: 1n } })
  assert.equal(footprint.schemaMeasured, false)
})

test('estimateToolFootprint: non-record input is a zero footprint', () => {
  assert.deepEqual(estimateToolFootprint(null), {
    chars: 0,
    estimatedTokens: 0,
    deferred: false,
    schemaMeasured: false,
  })
})

test('sumFootprints: splits always-loaded tools from deferred tools', () => {
  const totals = sumFootprints([
    { chars: 100, estimatedTokens: 30, deferred: false },
    { chars: 200, estimatedTokens: 60, deferred: true },
    { chars: 50, estimatedTokens: 15 },
  ])
  assert.deepEqual(totals, {
    alwaysLoadedTools: 2,
    deferredTools: 1,
    alwaysLoadedChars: 150,
    alwaysLoadedTokens: 45,
    deferredChars: 200,
    deferredTokens: 60,
  })
})

test('sumFootprints: invalid input degrades to zero totals', () => {
  const zeros = {
    alwaysLoadedTools: 0,
    deferredTools: 0,
    alwaysLoadedChars: 0,
    alwaysLoadedTokens: 0,
    deferredChars: 0,
    deferredTokens: 0,
  }
  assert.deepEqual(sumFootprints(null), zeros)
  assert.equal(sumFootprints([{ chars: -5, estimatedTokens: NaN }]).alwaysLoadedChars, 0)
  assert.equal(sumFootprints([null, 'x', 3]).alwaysLoadedTools, 0)
})
