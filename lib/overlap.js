/**
 * Functional conflict and overlap analysis engine (纯本地确定性 ESM，零外部依赖).
 *
 * Design goals (task-17 Track A SSOT):
 * - anti-false-kill first: functional descriptions, tool descriptions and
 *   parameter semantics are the primary signals; plugin names are never used
 *   to guess a capability domain;
 * - three layers:
 *   1. ten bilingual capability domains with negative exclusions and honest
 *      native-capability state detection;
 *   2. IDF-weighted cosine similarity over functional introductions with
 *      bilingual tokenization, synonym normalization and an inverted index;
 *   3. runtime tool-name hard conflicts (including unattributed MCP/dynamic
 *      tools) with generic-verb, heuristic-attribution and dependency guards;
 * - safety: no nested-quantifier regular expressions, bounded parameter
 *   traversal (depth <= 4, at most 40 fields), bounded tool/description text,
 *   and no disk or network IO;
 * - explainability: every overlap carries matched features, keepWhen advice, a
 *   four-dimensional verdict, an explicit primary owner and a global-deduped
 *   reducible-token account.
 *
 * @module dsh-plugin-slim/overlap
 */

import { estimateTokensFromText } from './footprint.js'

const MAX_TOOL_NAME_CHARS = 128
const MAX_DESCRIPTION_CHARS = 500
const MAX_PARAM_DEPTH = 4
const MAX_PARAM_FIELDS = 40
const MAX_PARAM_NODES = 200
const MAX_KEYWORDS = 20
const MAX_KEYWORD_CHARS = 40
const MAX_PROFILE_TOOLS = 200
const MAX_PROFILE_CHARS = 60000
const MAX_SKILLS_PER_PLUGIN = 30
const MAX_SKILL_NAME_CHARS = 120
const MAX_SKILL_DESCRIPTION_CHARS = 300
const MAX_MEMBER_FEATURES = 6
const MAX_GROUP_FEATURES = 8
const MAX_SIMILARITY_FEATURES = 5
const SIMILARITY_THRESHOLD = 0.32
const MIN_SHARED_FEATURES = 2
const MAX_PAIR_OPERATIONS = 400000
const MAX_CANDIDATE_PAIRS = 20000

const SEVERITY_ORDER = Object.freeze({ high: 0, medium: 1, info: 2 })
const KIND_ORDER = Object.freeze({ 'tool-conflict': 0, 'native-overlap': 1, 'peer-overlap': 2 })

const GENERIC_TOOL_VERBS = new Set([
  'search',
  'query',
  'read',
  'write',
  'create',
  'delete',
  'list',
  'get',
  'set',
  'update',
  'run',
  'exec',
  'open',
  'fetch',
  'send',
  'help',
  'status',
  'info',
  'ping',
])

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @param {unknown} value @param {number} max @returns {string} */
function boundText(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max)
}

/** @param {unknown} value @returns {number} */
function nonNegInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}

/** @param {unknown} value @returns {number | null} */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** @param {string} left @param {string} right @returns {number} */
function compareStrings(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** @param {unknown} value @returns {string[]} */
function normalizeKeywords(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    const text = boundText(item, MAX_KEYWORD_CHARS)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= MAX_KEYWORDS) break
  }
  return out
}

/** CJK Unified Ideographs + Extension A + compatibility ideographs. */
function isCjkCode(code) {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  )
}

/** @param {string} text @returns {boolean} */
function containsCjk(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (isCjkCode(text.charCodeAt(index))) return true
  }
  return false
}

/** @param {string} text @returns {string} */
function normalizeIdentifierText(text) {
  return ' ' + text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' '
}

/**
 * Compile one literal term into a matcher friendly representation. No dynamic
 * regular expression is ever built from input data.
 * @param {unknown} term
 * @returns {{ kind: 'en' | 'cjk', padded: string, raw: string, compact: string }}
 */
function compileTerm(term) {
  const lower = String(term).toLowerCase()
  if (containsCjk(lower)) {
    const raw = lower.replace(/[ \t\r\n]+/g, ' ').trim()
    const compact = lower.replace(/[^a-z0-9\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g, '')
    return { kind: 'cjk', raw, compact }
  }
  const normalized = lower.replace(/[^a-z0-9]+/g, ' ').trim()
  const singleWord = !normalized.includes(' ')
  const stem = singleWord ? stemEnglish(normalized) : undefined
  return {
    kind: 'en',
    padded: ' ' + normalized + ' ',
    raw: normalized,
    compact: normalized.replace(/[ \t]+/g, ''),
    stem,
  }
}

/** @param {unknown} list @returns {ReturnType<typeof compileTerm>[]} */
function compileTerms(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const term of list) {
    if (typeof term !== 'string' || term.trim() === '') continue
    out.push(compileTerm(term))
  }
  return out
}

/** @param {object} profile @param {ReturnType<typeof compileTerm>} term */
function termMatchesProfile(profile, term) {
  if (term.kind === 'en') {
    if (term.stem !== undefined) {
      if (profile.englishWords.has(term.raw)) return true
      return profile.englishStems.has(term.stem)
    }
    return profile.englishText.includes(term.padded)
  }
  return profile.lowerText.includes(term.raw) || profile.compactText.includes(term.compact)
}

/** @param {object} functional @param {ReturnType<typeof compileTerm>} term */
function termMatchesFunctional(functional, term) {
  if (term.kind === 'en') {
    if (term.stem !== undefined) {
      if (functional.englishWords.has(term.raw)) return true
      return functional.englishStems.has(term.stem)
    }
    return functional.englishText.includes(term.padded)
  }
  return functional.lowerText.includes(term.raw) || functional.compactText.includes(term.compact)
}

/**
 * Bounded JSON-schema parameter extraction: property keys and `description`
 * strings up to depth 4, at most 40 extracted fields, cycle-safe.
 * @param {unknown} parameters
 * @returns {{ texts: string[], keys: string[] }}
 */
function extractParameterFeatures(parameters) {
  const texts = []
  const keys = []
  if (parameters === null || typeof parameters !== 'object') return { texts, keys }
  const seen = new WeakSet()
  const queue = [{ value: parameters, depth: 0 }]
  let cursor = 0
  let visited = 0
  const keySeen = new Set()
  const pushText = (text) => {
    if (texts.length >= MAX_PARAM_FIELDS) return
    texts.push(text)
  }
  const enqueue = (child, depth) => {
    if (child === null || typeof child !== 'object') return false
    if (depth > MAX_PARAM_DEPTH) return false
    if (queue.length >= MAX_PARAM_NODES) return false
    queue.push({ value: child, depth })
    return true
  }
  while (cursor < queue.length && texts.length < MAX_PARAM_FIELDS && visited < MAX_PARAM_NODES) {
    const item = queue[cursor]
    cursor += 1
    const value = item.value
    if (value === null || typeof value !== 'object') continue
    if (item.depth > MAX_PARAM_DEPTH) continue
    if (seen.has(value)) continue
    seen.add(value)
    visited += 1
    if (Array.isArray(value)) {
      for (const child of value) {
        if (queue.length >= MAX_PARAM_NODES) break
        enqueue(child, item.depth + 1)
      }
      continue
    }
    if (typeof value.description === 'string') {
      const description = boundText(value.description, MAX_DESCRIPTION_CHARS)
      if (description !== '') pushText(description)
    }
    if (isRecord(value.properties)) {
      for (const key of Object.keys(value.properties)) {
        if (texts.length >= MAX_PARAM_FIELDS) break
        const boundedKey = boundText(key, MAX_TOOL_NAME_CHARS)
        if (boundedKey !== '') {
          pushText(boundedKey)
          const lower = boundedKey.toLowerCase()
          if (!keySeen.has(lower)) {
            keySeen.add(lower)
            keys.push(lower)
          }
        }
        enqueue(value.properties[key], item.depth + 1)
      }
    }
    enqueue(value.items, item.depth + 1)
    for (const combiner of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(value[combiner])) {
        for (const child of value[combiner]) {
          if (queue.length >= MAX_PARAM_NODES) break
          enqueue(child, item.depth + 1)
        }
      }
    }
    enqueue(value.additionalProperties, item.depth + 1)
  }
  return { texts, keys }
}

/** @param {string} text @returns {string} */
function compactOf(text) {
  return text.replace(/[^a-z0-9\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g, '')
}

/** @param {string} text @returns {string} */
function englishOf(text) {
  return ' ' + text.replace(/[^a-z0-9]+/g, ' ').trim() + ' '
}

/** @param {string} text @returns {{ words: Set<string>, stems: Set<string> }} */
function englishWordSetsOf(text) {
  const words = new Set()
  const stems = new Set()
  const parts = text.replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
  for (const word of parts) {
    if (word === '') continue
    words.add(word)
    stems.add(stemEnglish(word))
  }
  return { words, stems }
}

/** Build the lowercase text-derived matching profile of one segment list. */
function functionalProfileOf(lowerText) {
  const wordSets = englishWordSetsOf(lowerText)
  return {
    lowerText,
    compactText: compactOf(lowerText),
    englishText: englishOf(lowerText),
    englishWords: wordSets.words,
    englishStems: wordSets.stems,
  }
}

/** @param {object} plugin @returns {number} */
function totalToolCount(plugin) {
  const listed = Array.isArray(plugin.tools) ? plugin.tools.length : 0
  const accounted = nonNegInt(plugin.alwaysLoadedTools) + nonNegInt(plugin.deferredTools)
  return Math.max(listed, accounted)
}

/**
 * Build the bounded functional profile of one plugin:
 * description + rawDescription + keywords + tool names + tool descriptions +
 * parameter keys/descriptions. Tool names are only part of the full profile;
 * the layer-2 functional corpus excludes them to avoid heuristic attribution
 * noise.
 * @param {object} plugin
 */
function buildProfile(plugin) {
  const fullSegments = []
  const functionalSegments = []
  const baseSegments = []
  const toolNames = []
  const paramKeys = new Set()
  const skills = Array.isArray(plugin.skills) ? plugin.skills.slice(0, MAX_SKILLS_PER_PLUGIN) : []
  const skillCount = Math.max(nonNegInt(plugin.skillCount), skills.length)
  const needsComprehensiveGuard = skillCount >= 6
  let fullChars = 0
  let functionalChars = 0
  let baseChars = 0
  const addFull = (text) => {
    if (text === '' || fullChars >= MAX_PROFILE_CHARS) return
    const room = MAX_PROFILE_CHARS - fullChars
    const bounded = text.length <= room ? text : text.slice(0, room)
    fullSegments.push(bounded)
    fullChars += bounded.length + 1
  }
  const addFunctional = (text) => {
    if (text === '' || functionalChars >= MAX_PROFILE_CHARS) return
    const room = MAX_PROFILE_CHARS - functionalChars
    const bounded = text.length <= room ? text : text.slice(0, room)
    functionalSegments.push(bounded)
    functionalChars += bounded.length + 1
  }
  const addBase = (text) => {
    if (!needsComprehensiveGuard || text === '' || baseChars >= MAX_PROFILE_CHARS) return
    const room = MAX_PROFILE_CHARS - baseChars
    const bounded = text.length <= room ? text : text.slice(0, room)
    baseSegments.push(bounded)
    baseChars += bounded.length + 1
  }
  const addBoth = (text, includeInBase = true) => {
    addFull(text)
    addFunctional(text)
    if (includeInBase) addBase(text)
  }
  addBoth(boundText(plugin.description, MAX_DESCRIPTION_CHARS))
  addBoth(boundText(plugin.rawDescription, MAX_DESCRIPTION_CHARS))
  for (const keyword of plugin.keywords) addBoth(boundText(keyword, MAX_KEYWORD_CHARS))
  for (const skill of skills) {
    const name = boundText(skill?.name, MAX_SKILL_NAME_CHARS)
    const description = boundText(skill?.description, MAX_SKILL_DESCRIPTION_CHARS)
    if (name !== '') addBoth(name, false)
    if (description !== '') addBoth(description, false)
  }
  const tools = Array.isArray(plugin.tools) ? plugin.tools.slice(0, MAX_PROFILE_TOOLS) : []
  for (const tool of tools) {
    const name = boundText(tool?.name, MAX_TOOL_NAME_CHARS)
    if (name !== '') {
      toolNames.push(name)
      // Tool names never alone drive domain matching when heuristically guessed;
      // only exact-attributed tool names are kept in fullSegments as secondary
      // context while layer-1 primary matching uses functional text.
      if (tool?.attributionConfidence !== 'heuristic') addFull(name)
    }
    const description = boundText(tool?.description, MAX_DESCRIPTION_CHARS)
    if (description !== '') addBoth(description)
    const parameter = extractParameterFeatures(tool?.parameters)
    for (const text of parameter.texts) addBoth(text)
    for (const key of parameter.keys) paramKeys.add(key)
  }
  const lowerText = fullSegments.join('\n').toLowerCase()
  const functionalLowerText = functionalSegments.join('\n').toLowerCase()
  const fullFunctional = functionalProfileOf(lowerText)
  const functional = functionalProfileOf(functionalLowerText)
  const baseFunctional = needsComprehensiveGuard
    ? functionalProfileOf(baseSegments.join('\n').toLowerCase())
    : functional
  const skillProfiles = needsComprehensiveGuard
    ? skills
        .map((skill) => {
          const name = boundText(skill?.name, MAX_SKILL_NAME_CHARS)
          const description = boundText(skill?.description, MAX_SKILL_DESCRIPTION_CHARS)
          const text = (name + ' ' + description).toLowerCase()
          return text.trim() === '' ? null : functionalProfileOf(text)
        })
        .filter((profile) => profile !== null)
    : null
  return {
    ...fullFunctional,
    functional,
    baseFunctional,
    skillCount,
    skillProfiles,
    toolNames,
    paramKeys,
    hasTools: totalToolCount(plugin) > 0,
    hasSkills: skillCount > 0,
    hasClientPanel: plugin.hasClientPanel === true,
  }
}

/* ------------------------------------------------------------------------- *
 * Layer 1: bilingual capability domain fingerprints
 * ------------------------------------------------------------------------- */

const DOMAIN_DEFINITIONS = [
  {
    id: 'computer-use',
    label: '桌面 GUI 操控',
    kind: 'native',
    title: '与 DeepSeek-V4.1-Flash-1214 / DSH 0.3+ 内置 Computer Use 桌面操控能力重合',
    reason: '与 DeepSeek-V4.1-Flash-1214 原生 Computer Use 及 DSH 0.3+ 内置 Computer Use 重合。',
    keepWhen: '若需要录制专用宏、批量 GUI 脚本或宿主尚未开启内置 Computer Use，可保留；开启 DSH 0.3+ 内置 Computer Use 后通常可替代。',
    native: { provider: 'dsh', label: 'DeepSeek-V4.1-Flash-1214 + DSH 0.3+ 内置 Computer Use' },
    features: [
      {
        label: '桌面 GUI 操控',
        weight: 2,
        terms: [
          'computer use',
          'computer-use',
          'computer_use',
          'cua',
          'desktop automation',
          'desktop control',
          'gui automation',
          'gui control',
          'control desktop',
          'control mouse',
          'control keyboard',
          'mouse control',
          'keyboard control',
          'click screen',
          'screen click',
          '桌面操控',
          '桌面控制',
          '桌面自动化',
          '电脑操控',
          '电脑控制',
          'gui自动化',
          'gui操控',
          '控制鼠标',
          '控制键盘',
          '键鼠自动化',
          '模拟鼠标',
          '模拟键盘',
          '自动点击',
          '点击屏幕',
          '截屏点击',
          '屏幕操控',
          '屏幕控制',
          '操作电脑',
          '操控电脑',
        ],
      },
      {
        label: '鼠标键盘动作',
        weight: 1,
        terms: [
          'mouse',
          'keyboard',
          'click',
          'type text',
          'hotkey',
          '鼠标',
          '键盘',
          '点击',
          '按键',
          '拖拽',
          '滚动',
        ],
      },
      {
        label: '截屏 / 屏幕识别',
        weight: 1,
        terms: [
          'screenshot',
          'screen capture',
          'take screenshot',
          'screen shot',
          'capture screen',
          '截屏',
          '截图',
          '屏幕截图',
          '屏幕捕获',
        ],
      },
    ],
    paramHints: [{ label: '参数 x / y', keys: ['x', 'y', 'coordinates'] }],
  },
  {
    id: 'web-search-fetch',
    label: '联网搜索与网页抓取',
    kind: 'native',
    title: '与基模及 DSH 0.3+ 原生联网能力功能重合',
    reason: '与 DeepSeek-V4.1 原生 Search/Fetch 及内置 tool-web 重合。',
    keepWhen: '若依赖特定付费搜索引擎（如 Tavily/Brave 私有配额）、内网搜索源或定制抓取规则，可继续保留。',
    native: { provider: 'model', label: 'DeepSeek-V4.1 原生搜索 + DSH 内置 tool-web' },
    features: [
      {
        label: '联网搜索',
        weight: 2,
        terms: [
          'web search',
          'web-search',
          'web_search',
          'search the web',
          'search web',
          'internet search',
          'online search',
          'search engine',
          'search internet',
          'tavily',
          'brave search',
          'google search',
          'bing search',
          'serp',
          'searx',
          '联网搜索',
          '网络搜索',
          '在线搜索',
          '互联网搜索',
          '网页搜索',
          '实时搜索',
          '搜索互联网',
          '搜索网页',
          '联网查询',
          '网络查询',
        ],
      },
      {
        label: '网页抓取',
        weight: 2,
        terms: [
          'web fetch',
          'web-fetch',
          'web_fetch',
          'fetch webpage',
          'fetch web page',
          'url fetch',
          'url_fetch',
          'crawl',
          'crawler',
          'scraping',
          'scraper',
          'web scraping',
          'read webpage',
          'read web page',
          'visit webpage',
          '网页抓取',
          '抓取网页',
          '抓取链接',
          '网页采集',
          '网页爬取',
          '爬虫',
          '读取网页',
          '打开网页',
          '获取网页内容',
          '网页内容提取',
          '页面抓取',
          '网址抓取',
        ],
      },
    ],
    negatives: [
      'ripgrep',
      'grep',
      'codebase',
      'workspace',
      'ast',
      'symbol',
      'symbols',
      'local code',
      'source code',
      'code search',
      'file search',
      'file',
      'local file',
      '代码检索',
      '代码搜索',
      '代码查找',
      '本地代码',
      '本地搜索',
      '文件搜索',
      '工作区搜索',
      '符号搜索',
      '语法树',
    ],
    overrideTerms: [
      'web search',
      'web_search',
      'search the web',
      'web fetch',
      'web_fetch',
      '联网搜索',
      '网络搜索',
      '在线搜索',
      '互联网搜索',
      '爬虫',
      'scraper',
      '网页抓取',
      '抓取网页',
    ],
    paramHints: [
      { label: '参数 query', keys: ['query', 'q', 'search_query', 'keyword', 'keywords', 'term'] },
      { label: '参数 url', keys: ['url', 'uri', 'link', 'href'] },
    ],
  },
  {
    id: 'vision-doc-ocr',
    label: '视觉识图与语音转写',
    kind: 'native',
    title: '与 DeepSeek-V4.1 原生多模态识别能力重合',
    reason: '与 DeepSeek-V4.1 原生套件的多模态视觉、OCR 与语音能力重合。',
    keepWhen: '若需要本地离线 OCR、特定语种语音模型或更高精度转写，可继续保留。',
    native: { provider: 'model', label: 'DeepSeek-V4.1 原生套件（视觉 / OCR / 语音）' },
    hardNegatives: [
      'image generation',
      'image-generation',
      'image_generation',
      'generate image',
      'generate images',
      'generate an image',
      'text to image',
      'text-to-image',
      'text_to_image',
      'create image',
      'create images',
      'image gen',
      'image-gen',
      'image_gen',
      'flux',
      'stable diffusion',
      'stable-diffusion',
      'midjourney',
      'dall-e',
      'dalle',
      '文生图',
      '生图',
      '生成图片',
      '生成图像',
      '图片生成',
      '图像生成',
      'ai绘画',
      'ai 绘画',
      '出图',
      '图生图',
    ],
    negatives: [
      'draw',
      'paint',
      'drawing',
      'painting',
      '画图',
      '绘图',
      'theme',
      'skin',
      'bubble',
      'wallpaper',
      'avatar',
      '主题',
      '皮肤',
      '气泡',
      '样式',
      '美化',
    ],
    overrideTerms: [
      'ocr',
      'optical character recognition',
      'image understanding',
      'image recognition',
      'speech to text',
      'speech-to-text',
      'text to speech',
      'text-to-speech',
      '光学字符识别',
      '文字识别',
      '图片识别',
      '识图',
      '语音识别',
      '语音转文字',
      '语音合成',
    ],
    features: [
      {
        label: '图片理解 / 视觉识图',
        weight: 2,
        terms: [
          'image understanding',
          'image recognition',
          'image analysis',
          'analyze image',
          'describe image',
          'image caption',
          'image captioning',
          'view image',
          'read image',
          'image to text',
          'image-to-text',
          'image_to_text',
          'vision analysis',
          'vision understanding',
          'visual understanding',
          'visual recognition',
          'recognize image',
          '识图',
          '图片理解',
          '图像理解',
          '视觉理解',
          '图片识别',
          '图像识别',
          '图片分析',
          '图像分析',
          '看图',
          '看图片',
          '视觉分析',
          '图像描述',
          '描述图片',
        ],
      },
      {
        label: 'OCR 文字识别',
        weight: 2,
        terms: [
          'ocr',
          'optical character recognition',
          'text recognition',
          'extract text from image',
          'image text extraction',
          '文字识别',
          '图片文字提取',
          '图片转文字',
          '图像转文字',
          '截图识字',
          '识别文字',
        ],
      },
      {
        label: '语音转写 / 合成 ASR・TTS',
        weight: 2,
        terms: [
          'speech to text',
          'speech-to-text',
          'speech recognition',
          'transcribe',
          'transcription',
          'asr',
          'whisper',
          'voice recognition',
          'text to speech',
          'text-to-speech',
          'speech synthesis',
          'tts',
          'read aloud',
          '语音转文字',
          '语音识别',
          '语音转写',
          '转写',
          '听写',
          '语音合成',
          '语音播报',
          '语音朗读',
          '文字转语音',
        ],
      },
    ],
    paramHints: [{ label: '参数 image', keys: ['image', 'image_url', 'image_path', 'file'] }],
  },
  {
    id: 'document-parse',
    label: '文档解析与提取',
    kind: 'native',
    title: '与 DeepSeek-V4.1 原生套件 + DSH 内置文档 / Office 工具重合',
    reason: '与 DeepSeek-V4.1 原生套件文件输入与文档解析能力及 DSH 内置文档 / Office 工具（tool-document / office-kit / skill-office）重合。',
    keepWhen: '若需要生成/导出文档等写入能力，或依赖特定版式解析库，可保留。',
    native: { provider: 'model', label: 'DeepSeek-V4.1 原生套件 + DSH 内置文档 / Office 工具' },
    features: [
      {
        label: 'PDF / Word / Excel / PPT 解析',
        weight: 2,
        terms: [
          'pdf parse',
          'pdf parsing',
          'parse pdf',
          'extract pdf',
          'read pdf',
          'pdf reader',
          'pdf extraction',
          'document parser',
          'document parsing',
          'document extraction',
          'document reader',
          'extract document',
          'parse document',
          'parse docx',
          'read docx',
          'extract docx',
          'parse xlsx',
          'read excel',
          'parse excel',
          'extract spreadsheet',
          'parse pptx',
          'read ppt',
          'read pptx',
          'parse ppt',
          '文件解析',
          '文档解析',
          '解析pdf',
          '解析 pdf',
          '解析文档',
          '文档提取',
          '文档内容提取',
          '提取文档',
          '读取pdf',
          '读取 pdf',
          '读取文档',
          '提取pdf',
          '提取 pdf',
          'pdf解析',
          'pdf 解析',
          'word解析',
          'excel解析',
          'ppt解析',
          '解析word',
          '解析excel',
          '解析ppt',
          '表格解析',
          '解析表格',
          '幻灯片解析',
          '提取pdf内容',
        ],
      },
      {
        label: '文档格式识别',
        weight: 1,
        terms: [
          'pdf',
          'word',
          'docx',
          'excel',
          'xlsx',
          'powerpoint',
          'pptx',
          'spreadsheet',
          '文档',
          '电子表格',
          '幻灯片',
        ],
      },
      {
        label: '表格 / 页面内容提取',
        weight: 1,
        terms: [
          'table extraction',
          'extract table',
          'extract text',
          'text extraction',
          'page extraction',
          '表格提取',
          '内容提取',
          '文本提取',
        ],
      },
    ],
    negatives: [
      'generate document',
      'create document',
      'write document',
      'document generation',
      'generate pdf',
      'create pdf',
      'export pdf',
      'render pdf',
      'generate ppt',
      'generate slides',
      'write',
      'generate',
      'create',
      'export',
      'compose',
      'draft',
      'render',
      '生成文档',
      '生成pdf',
      '创建文档',
      '写入文档',
      '导出文档',
      '导出pdf',
      '制作ppt',
      '生成报告',
      '写文档',
      '生成文件',
      '输出文档',
    ],
    overrideTerms: [
      'pdf parse',
      'parse pdf',
      'extract pdf',
      'read pdf',
      'pdf extraction',
      'document parsing',
      'document extraction',
      'read document',
      'parse docx',
      'read docx',
      'extract docx',
      'parse excel',
      'parse xlsx',
      'read excel',
      'parse pptx',
      'parse ppt',
      '文件解析',
      '文档解析',
      '解析pdf',
      '解析文档',
      '文档提取',
      '提取文档',
      '读取文档',
      '读取pdf',
      '提取pdf',
      'pdf解析',
      'word解析',
      'excel解析',
      'ppt解析',
      '解析word',
      '解析excel',
      '解析ppt',
      '表格解析',
      '解析表格',
    ],
    paramHints: [{ label: '参数 file', keys: ['file', 'path', 'file_path', 'document'] }],
  },
  {
    id: 'scheduled-tasks',
    label: '定时任务与日程提醒',
    kind: 'native',
    title: '与 DSH 内置定时任务 / 日程提醒能力重合',
    reason: '与 DSH 内置 schedule / tool-schedule（定时触发、周期任务与会话提醒）能力重合。',
    keepWhen: '若需要对接外部日历系统（如 Google Calendar / 飞书日历）、分布式集群调度或复杂工作流编排，可保留。',
    native: { provider: 'dsh', label: 'DSH 内置 schedule / tool-schedule' },
    features: [
      {
        label: '定时任务 / Cron 调度',
        weight: 2,
        terms: [
          'cron job',
          'cronjob',
          'cron schedule',
          'cron expression',
          'scheduled task',
          'scheduled tasks',
          'recurring task',
          'schedule_create',
          'schedule_list',
          'schedule_edit',
          'schedule_view',
          'task scheduler',
          'job scheduler',
          '定时任务',
          '周期任务',
          '计划任务',
          '定时调度',
          'cron 表达式',
          '定时触发',
        ],
      },
      {
        label: '提醒 / 闹钟日程',
        weight: 2,
        terms: [
          'set reminder',
          'create reminder',
          'session reminder',
          'daily reminder',
          'alarm reminder',
          '定时提醒',
          '日程提醒',
          '闹钟提醒',
          '到点提醒',
          '会话提醒',
        ],
      },
    ],
    negatives: [
      'settimeout',
      'setinterval',
      'debounce',
      'throttle',
      'animation frame',
      'css transition',
      'cordis timer',
      'cordis-plugin-timer',
      'github actions',
      'gitlab ci',
      'ci pipeline',
      'build pipeline',
      'theme',
      'sidebar',
      'widget',
      '样式',
      '侧边栏',
      '主题',
      '界面美化',
      '防抖',
      '节流',
    ],
    overrideTerms: [
      'schedule_create',
      'schedule_list',
      'schedule_edit',
      'schedule_view',
      'session reminder',
      '日程提醒',
      '会话提醒',
    ],
    paramHints: [
      {
        label: '参数 cron / schedule',
        keys: ['cron', 'cron_expression', 'schedule', 'schedule_id', 'remind_at', 'run_at'],
      },
    ],
  },
  {
    id: 'browser-automation',
    label: '浏览器自动化',
    kind: 'native',
    title: '与 DeepSeek-V4.1-Flash-1214 Computer Use 浏览器操控能力重合',
    reason: '与 DeepSeek-V4.1-Flash-1214 原生 Computer Use 的浏览器操控能力重合。',
    keepWhen: '需精确 DOM 选择器、登录态复现、批量抓取脚本或复杂页面交互时仍值得保留。',
    native: { provider: 'model', label: 'DeepSeek-V4.1-Flash-1214 Computer Use' },
    features: [
      {
        label: '浏览器自动化框架',
        weight: 2,
        terms: [
          'playwright',
          'puppeteer',
          'selenium',
          'webdriver',
          'chrome devtools',
          'cdp',
          'headless browser',
          'browser automation',
          'browser-automation',
          'browser control',
          'control browser',
          'automate browser',
          'browser_click',
          'browser_navigate',
          'browser_open',
          'browser_type',
          'page click',
          'page.goto',
          'dom automation',
          '浏览器自动化',
          '浏览器操控',
          '操控浏览器',
          '自动化浏览器',
          '无头浏览器',
          '页面自动化',
          '控制浏览器',
          '浏览器控制',
          'dom 操作',
          'dom操作',
          '页面元素操作',
          '自动填写表单',
          '自动填表',
          '自动翻页',
        ],
      },
      {
        label: '页面交互 / DOM',
        weight: 1,
        terms: [
          'dom',
          'css selector',
          'xpath',
          'selector',
          'click element',
          'fill form',
          'navigate page',
          'open page',
          'headless',
          'chromium',
          '网页自动化',
          '页面交互',
          '元素定位',
          '选择器',
          '填写表单',
          '点击元素',
        ],
      },
    ],
    paramHints: [{ label: '参数 selector / url', keys: ['selector', 'url', 'href', 'xpath'] }],
  },
  {
    id: 'agent-orchestration',
    label: '多 Agent 与任务编排',
    kind: 'native',
    title: '与 DSH 0.3+ 内置 Todo / Plan / Goal / Subagent 编排能力重合',
    reason: '与 DSH 0.3+ 内置 tool-todo / plan-mode / goal / subagent / agent-team 能力重合。',
    keepWhen: '若使用自定义编排框架、跨会话持久工作流或团队协作协议，可保留。',
    native: { provider: 'dsh', label: 'DSH 0.3+ 内置 tool-todo / plan-mode / goal / subagent / agent-team' },
    features: [
      {
        label: '任务 / 待办规划',
        weight: 2,
        terms: [
          'todo list',
          'todo-list',
          'todo_write',
          'todo_read',
          'task planning',
          'task plan',
          'plan mode',
          'plan-mode',
          'plan_mode',
          'task decomposition',
          'break down tasks',
          '待办清单',
          '待办事项',
          '待办管理',
          '任务规划',
          '任务清单',
          '计划模式',
          '任务拆解',
          '任务分解',
          '任务计划',
        ],
      },
      {
        label: '目标 / 子代理 / 多 Agent 编排',
        weight: 2,
        terms: [
          'subagent',
          'sub-agent',
          'sub agent',
          'subagents',
          'multi agent',
          'multi-agent',
          'agent team',
          'agent-team',
          'agent_team',
          'agent orchestration',
          'orchestrate agents',
          'workflow orchestration',
          'spawn agent',
          '子代理',
          '子任务',
          '多智能体',
          '多 agent',
          '多agent',
          '智能体编排',
          '智能体协作',
          '工作流编排',
          '任务编排',
          '代理编排',
          '代理团队',
        ],
      },
      {
        label: 'Goal 管理',
        weight: 2,
        terms: [
          'goal management',
          'manage goal',
          'create goal',
          'create_goal',
          'update goal',
          'update_goal',
          'goal tracking',
          '目标管理',
          '目标追踪',
          '长期目标',
          '创建目标',
          '更新目标',
        ],
      },
    ],
    negatives: [
      'explain_plan',
      'explain plan',
      'query plan',
      'execution plan',
      'sql plan',
      'explain query',
      '查询计划',
      '执行计划',
      'sql 计划',
      '数据库计划',
    ],
    overrideTerms: [
      'subagent',
      'sub-agent',
      'todo',
      'agent team',
      'workflow orchestration',
      '智能体',
      '子代理',
      '待办',
      '任务规划',
      '工作流编排',
    ],
  },
  {
    id: 'context-compaction',
    label: '上下文压缩与摘要',
    kind: 'native',
    title: '与 DeepSeek-V4 百万上下文及原生压缩能力重合',
    reason: '与 DeepSeek-V4 百万上下文窗口及 @deepseek-ai/dsh-compaction-* 原生压缩能力重合。',
    keepWhen: '若需要项目级自定义压缩策略（例如保留特定代码片段或定制摘要模板），可保留。',
    native: { provider: 'model', label: 'DeepSeek-V4 百万上下文 + @deepseek-ai/dsh-compaction-*' },
    features: [
      {
        label: '上下文压缩 / 历史裁剪',
        weight: 2,
        terms: [
          'context compression',
          'context compaction',
          'compact context',
          'compress context',
          'context summarizer',
          'context summarization',
          'conversation compaction',
          'conversation compression',
          'history compaction',
          'history trimming',
          'trim history',
          'prune history',
          'message compaction',
          'session compaction',
          'history summary',
          'conversation summary',
          '上下文压缩',
          '上下文裁剪',
          '压缩上下文',
          '历史裁剪',
          '压缩历史',
          '对话压缩',
          '会话压缩',
          '上下文瘦身',
          '上下文摘要',
          '上下文管理',
          '会话摘要',
          '历史摘要',
        ],
      },
      {
        label: 'Token 瘦身 / 摘要',
        weight: 1,
        terms: [
          'token compression',
          'token reduction',
          'summarize conversation',
          'summarize history',
          'compaction',
          '摘要瘦身',
          'token 压缩',
          'token压缩',
          '压缩对话',
          '上下文优化',
        ],
      },
    ],
  },
  {
    id: 'memory-knowledge',
    label: '长期记忆与知识库',
    kind: 'peer',
    title: '与同类长期记忆 / 知识库插件功能重合',
    reason: '与本机其他长期记忆 / 知识库 / 笔记检索插件功能重合。',
    keepWhen: '若分别服务于不同资料源或知识库，可自行保留；否则建议只保留一套主库。',
    features: [
      {
        label: '长期记忆',
        weight: 2,
        terms: [
          'long-term memory',
          'long term memory',
          'persistent memory',
          'memory store',
          'memory recall',
          'memory system',
          'memory management',
          'memory retrieval',
          'remember user',
          'agent memory',
          'cross-session memory',
          '长期记忆',
          '持久记忆',
          '记忆管理',
          '记忆存储',
          '记忆检索',
          '记忆系统',
          '跨会话记忆',
          '记住用户',
          '记忆库',
        ],
      },
      {
        label: '知识库 / RAG / 笔记检索',
        weight: 2,
        terms: [
          'knowledge base',
          'knowledge-base',
          'knowledgebase',
          'knowledge graph',
          'rag',
          'retrieval augmented generation',
          'retrieval-augmented',
          'vector store',
          'vector search',
          'embedding search',
          'semantic search',
          'note taking',
          'note-taking',
          'obsidian',
          'notion',
          'second brain',
          '知识库',
          '知识图谱',
          '向量检索',
          '向量数据库',
          '语义检索',
          '笔记检索',
          '笔记管理',
          '第二大脑',
          '文档问答',
          '知识管理',
        ],
      },
    ],
    negatives: [
      'memory usage',
      'memory monitor',
      'memory leak',
      'ram usage',
      '内存监控',
      '内存占用',
      '内存泄漏',
    ],
    overrideTerms: [
      'long-term memory',
      'persistent memory',
      'memory store',
      'knowledge base',
      'vector store',
      '长期记忆',
      '持久记忆',
      '记忆管理',
      '知识库',
      '笔记',
    ],
  },
  {
    id: 'git-vcs',
    label: 'Git 与代码托管',
    kind: 'peer',
    title: '与同类 Git / 代码托管插件功能重合',
    reason: '与本机其他 Git / 代码托管 / PR 操作插件功能重合。',
    keepWhen: '若分别服务于不同代码托管平台或工作流，可自行保留。',
    features: [
      {
        label: 'Git 操作',
        weight: 2,
        terms: [
          'git',
          'version control',
          'commit message',
          'git操作',
          'git 操作',
          'git管理',
          'git 管理',
          '版本控制',
          '分支管理',
          '提交代码',
          '代码提交',
          '拉取代码',
          '推送代码',
        ],
      },
      {
        label: 'PR / 代码托管',
        weight: 2,
        terms: [
          'pull request',
          'merge request',
          'github',
          'gitlab',
          'gitee',
          'bitbucket',
          'issue tracker',
          '代码托管',
          '合并请求',
          '拉取请求',
          '创建 pr',
          '创建pr',
        ],
      },
    ],
  },
  {
    id: 'db-sql',
    label: '数据库 SQL 查询与管理',
    kind: 'peer',
    title: '与同类数据库 SQL 插件功能重合',
    reason: '与本机其他数据库 SQL 查询与管理插件功能重合。',
    keepWhen: '若分别连接不同数据库或环境，可自行保留。',
    features: [
      {
        label: 'SQL 查询',
        weight: 2,
        terms: [
          'sql',
          'sql query',
          'sql-query',
          'execute sql',
          'run sql',
          'query sql',
          'database query',
          'query database',
          'database client',
          'sql client',
          'sqlite',
          'postgres',
          'postgresql',
          'mysql',
          'mariadb',
          'sql server',
          'sql查询',
          'sql 查询',
          '查询数据库',
          '数据库查询',
          '数据库管理',
          '数据库客户端',
          '执行sql',
          '执行 sql',
          'sql语句',
          'sql 语句',
          '关系型数据库',
        ],
      },
      {
        label: '数据表 / 数据库管理',
        weight: 2,
        terms: [
          'table query',
          'list tables',
          'schema inspection',
          'database schema',
          'database management',
          '数据库表',
          '数据表',
          '建表',
          '表结构',
          '表结构查询',
          '数据库表管理',
          'mongodb',
        ],
      },
    ],
    negatives: ['vector database', 'vector store', '向量数据库', '向量库'],
    overrideTerms: ['sql', 'sqlite', 'postgres', 'postgresql', 'mysql', 'mariadb', 'mongodb', '数据库查询', '数据库表', '关系型数据库'],
  },
  {
    id: 'frontend-design',
    label: '前端设计与视觉创作',
    kind: 'peer',
    title: '与同类前端设计 / 设计系统 Skill 插件功能重合',
    reason: '与同类前端设计、设计系统与视觉稿能力 Skill 插件功能重合。',
    keepWhen: '若分别覆盖不同设计体系（如 Web / 移动端 / 品牌视觉）或需要并存不同设计语言，可保留；否则建议只保留主将。',
    features: [
      {
        label: '前端设计与设计系统',
        weight: 2,
        terms: [
          'frontend design',
          'frontend-design',
          'frontend_design',
          'front-end design',
          'front end design',
          'web design',
          'web-design',
          'ui design',
          'ux design',
          'design system',
          'design-system',
          'design_system',
          'claude design',
          'claude-design',
          'canvas design',
          'canvas-design',
          'web artifact',
          'web-artifact',
          'web_artifact',
          'artboard',
          'html design',
          'svg design',
          'html/svg design',
          'html svg design',
          'visual design',
          '前端设计',
          '界面设计',
          '视觉设计',
          '网页设计',
          '设计系统',
          '设计稿',
          '设计规范',
          '视觉稿',
          '视觉创作',
        ],
      },
      {
        label: '视觉 Artifact / 画布产出',
        weight: 2,
        terms: [
          'artifact designer',
          'artifact-designer',
          'artifact design',
          'artifact-design',
          'web artifact designer',
          'artboard',
          'wireframe',
          'design mockup',
          'mockup',
          'visual artifact',
          'html artifact',
          '视觉稿',
          '设计稿',
          '原型图',
          '原型设计',
          '高保真',
          '设计产出',
        ],
      },
      {
        label: '画布与原型辅助词',
        weight: 1,
        terms: ['canvas', 'prototype', '画布'],
      },
      {
        label: '动效 / Motion Skill',
        weight: 2,
        terms: [
          'motion skill',
          'motion design',
          'motion-design',
          'animation skill',
          '动效 skill',
          '动效设计',
          '交互动效',
        ],
      },
    ],
    hardNegatives: [
      'desktop theme',
      'desktop-theme',
      'web gui theme',
      'gui theme',
      'appearance theme',
      'ui theme',
      'ui skin',
      '主题皮肤',
      '桌面外观',
      '界面主题',
    ],
    negatives: [
      'theme',
      'skin',
      'wallpaper',
      'sidebar',
      'widget',
      'widgets',
      'host ui',
      '皮肤',
      '主题',
      '侧边栏',
      '挂件',
      '界面美化',
      '外观美化',
      '配色皮肤',
      '暗黑主题',
    ],
    overrideTerms: [
      'frontend design',
      'frontend-design',
      'web artifact',
      'web-artifact',
      'web artifact designer',
      'canvas design',
      'canvas-design',
      'claude design',
      'claude-design',
      'design system',
      'design-system',
      'artboard',
      'html design',
      'svg design',
      'html/svg design',
      'html svg design',
      '前端设计',
      '设计系统',
      '设计稿',
      '视觉稿',
      '视觉设计',
      '动效设计',
      '界面设计',
    ],
  },
  {
    id: 'code-review',
    label: '代码审阅与质量审查',
    kind: 'peer',
    title: '与同类代码审阅 / 质量审查插件功能重合',
    reason: '与同类代码审阅、静态分析与缺陷审查插件功能重合。',
    keepWhen: '若分别覆盖不同语言、不同审查规则或接入不同 CI 平台，可保留；否则建议只保留主将。',
    features: [
      {
        label: '代码审阅 / Code Review',
        weight: 2,
        terms: [
          'code-review',
          'code review',
          'code_review',
          'code quality review',
          'code-quality',
          'code quality',
          'auto-review',
          'auto review',
          'auto_review',
          'review code',
          'review code changes',
          'automatically review code',
          'automated code review',
          'pull-request review',
          'pull request review',
          'pr review',
          'pr-review',
          'git-diff review',
          'git diff review',
          'review diffs',
          'review pull request',
          '代码审阅',
          '代码审查',
          '代码评审',
          '代码质量审查',
          '代码质量',
          '代码走查',
          '审查代码',
          '评审代码',
          '缺陷发现',
          '缺陷审查',
          '架构审查',
          '架构评审',
        ],
      },
      {
        label: '静态分析与 Lint',
        weight: 2,
        terms: [
          'static-analysis',
          'static analysis',
          'static_analysis',
          'linter',
          'lint',
          'linting',
          'eslint',
          'tslint',
          'biome',
          'ruff',
          'stylelint',
          'brooks-lint',
          'architecture lint',
          'quality gate',
          'code smell',
          'complexity analysis',
          '缺陷检测',
          '静态分析',
          '代码检查',
          '规范检查',
          '质量检查',
        ],
      },
      {
        label: 'Git Diff / 变更审查',
        weight: 1,
        terms: [
          'git-diff',
          'git diff',
          'diff review',
          'changed files review',
          '变更审查',
          'diff 审查',
        ],
      },
    ],
    negatives: ['image review', 'photo review', 'design review', '设计评审', '简历审查', '合同审查'],
    overrideTerms: [
      'code-review',
      'code review',
      'code quality review',
      'auto-review',
      'static-analysis',
      'static analysis',
      '代码审阅',
      '代码审查',
      '代码评审',
      '架构审查',
      '缺陷发现',
    ],
  },
  {
    id: 'plugin-marketplace',
    label: '插件市场与发现安装',
    kind: 'peer',
    title: '与同类插件市场 / 发现安装插件功能重合',
    reason: '与同类插件市场、发现与一键安装插件功能重合。',
    keepWhen: '若分别接入不同来源或企业私有市场，可保留；否则建议只保留主将。',
    features: [
      {
        label: '插件市场 / Marketplace',
        weight: 2,
        terms: [
          'plugin-market',
          'plugin market',
          'plugin_market',
          'plugin marketplace',
          'plugin-marketplace',
          'marketplace',
          'browse, search, and one-click install community plugins',
          'browse and install plugins',
          'discover plugins',
          'plugin discovery',
          'plugin store',
          'install community plugins',
          '插件市场',
          '插件商店',
          '插件发现',
          '插件安装',
          '发现插件',
          '一键安装插件',
          '安装社区插件',
          '浏览插件',
        ],
      },
      {
        label: '插件搜索与一键安装',
        weight: 1,
        terms: [
          'community plugins',
          'one-click install',
          'browse plugins',
          'search plugins',
          'install plugin',
          'one-click install plugin',
          '插件搜索',
          '搜索插件',
          '安装插件',
        ],
      },
    ],
    negatives: ['skill marketplace', 'skill market', '技能市场', '模型市场', 'model marketplace'],
    overrideTerms: [
      'plugin-market',
      'plugin market',
      'plugin marketplace',
      'plugin-marketplace',
      'marketplace',
      'community plugins',
      '插件市场',
      '插件商店',
      '插件发现',
      '一键安装插件',
    ],
  },
  {
    id: 'skill-management',
    label: '技能浏览与管理',
    kind: 'peer',
    title: '与同类技能管理 / 归置插件功能重合',
    reason: '与同类技能浏览、归置与能力包管理插件功能重合。',
    keepWhen: '若分别服务于不同技能来源或不同团队能力包，可保留；否则建议只保留主将。',
    features: [
      {
        label: '技能中心 / 浏览与管理',
        weight: 2,
        terms: [
          'skill center',
          'skill-center',
          'skill management',
          'skill-management',
          'skill manager',
          'browse loaded skills',
          'loaded skills',
          'manage skills',
          'list skills',
          'skill library',
          'skill browser',
          'skill organizer',
          'skill registry',
          'skills management',
          '技能中心',
          '技能管理',
          '技能浏览',
          '浏览技能',
          '技能库',
          '技能清单',
          '管理技能',
          '技能归置',
        ],
      },
      {
        label: '能力包 / Skill 归置',
        weight: 2,
        terms: [
          'capability-pack',
          'capability pack',
          'capability_pack',
          '能力包',
          '归置',
          '能力归置',
          '技能归置',
          '技能包',
          '能力集合',
          'skill pack',
        ],
      },
    ],
    negatives: ['plugin marketplace', '插件市场'],
    overrideTerms: [
      'skill center',
      'skill-center',
      'skill management',
      'browse loaded skills',
      '能力包',
      'capability-pack',
      '技能管理',
      '技能浏览',
      '归置',
    ],
  },
  {
    id: 'workflow-methodology',
    label: '研发方法论与工作流',
    kind: 'peer',
    title: '与同类研发方法论 / 工作流 Skill 插件功能重合',
    reason: '与同类 TDD、规划、调试与研发方法论 Skill 插件功能重合。',
    keepWhen: '若分别覆盖不同方法论或不同阶段（规划 / 调试 / 重构），可保留；否则建议只保留主将。',
    features: [
      {
        label: 'TDD / 测试驱动研发流程',
        weight: 2,
        terms: [
          'test-driven development',
          'test driven development',
          'tdd',
          'red-green-refactor',
          'red green refactor',
          'write tests first',
          'testing methodology',
          '测试驱动开发',
          '测试驱动',
          'tdd 流程',
          '先写测试',
          '研发方法论',
        ],
      },
      {
        label: '规划 / 调试 / 头脑风暴方法论',
        weight: 2,
        terms: [
          'brainstorming',
          'brainstorm',
          'systematic debugging',
          'debugging workflow',
          'planning workflow',
          'workflow methodology',
          'development methodology',
          'engineering workflow',
          'implementation planning',
          'code refactoring workflow',
          '系统化调试',
          '调试工作流',
          '规划工作流',
          '工作流方法论',
          '头脑风暴',
          '实施方案规划',
          '工程方法论',
          '研发流程',
          '方法论',
        ],
      },
    ],
    negatives: [
      'workflow engine',
      'task automation',
      'ci workflow',
      'github actions',
      '工作流引擎',
      '自动化流程',
    ],
    overrideTerms: [
      'superpowers',
      'test-driven development',
      'tdd',
      'systematic debugging',
      '研发方法论',
      '工作流方法论',
    ],
  },
]

const DOMAINS = DOMAIN_DEFINITIONS.map((definition) => ({
  ...definition,
  features: definition.features.map((feature) => ({
    label: feature.label,
    weight: typeof feature.weight === 'number' ? feature.weight : 1,
    terms: compileTerms(feature.terms),
  })),
  negatives: compileTerms(definition.negatives ?? []),
  overrideTerms: compileTerms(definition.overrideTerms ?? []),
  hardNegatives: compileTerms(definition.hardNegatives ?? []),
  paramHints: (definition.paramHints ?? []).map((hint) => ({
    label: hint.label,
    keys: hint.keys.map((key) => key.toLowerCase()),
  })),
}))

const MANIFEST_ONLY_DOMAINS = new Set([
  'frontend-design',
  'code-review',
  'plugin-marketplace',
  'skill-management',
  'workflow-methodology',
])
/** Shared immutable stand-ins for per-skill domain probing. */
const EMPTY_PARAM_KEYS = new Set()
const EMPTY_TOOL_NAMES = Object.freeze([])

/**
 * Match one profile against one capability domain.
 * @param {object} domain
 * @param {object} profile
 * @returns {{ features: string[], labels: string[], score: number } | null}
 */
function matchDomain(domain, profile) {
  // Primary domain evaluation uses functional description/keywords/tool
  // descriptions/parameter semantics rather than bare tool names.
  const source = profile.functional
  for (const term of domain.hardNegatives) {
    if (termMatchesFunctional(source, term)) return null
  }
  if (domain.negatives.length > 0) {
    let negativeMatched = false
    for (const term of domain.negatives) {
      if (termMatchesFunctional(source, term)) {
        negativeMatched = true
        break
      }
    }
    if (negativeMatched) {
      let overridden = false
      for (const term of domain.overrideTerms) {
        if (termMatchesFunctional(source, term)) {
          overridden = true
          break
        }
      }
      if (!overridden) return null
    }
  }
  const matchedFeatures = []
  let score = 0
  let strong = false
  for (const feature of domain.features) {
    let evidence = null
    for (const term of feature.terms) {
      if (termMatchesFunctional(source, term)) {
        evidence = term
        break
      }
    }
    if (evidence !== null) {
      matchedFeatures.push({ feature, evidence })
      score += feature.weight
      if (feature.weight >= 2) strong = true
    }
  }
  if (matchedFeatures.length === 0) return null
  if (!strong) return null
  if (score < 2) return null

  const result = []
  const addResult = (value) => {
    if (typeof value !== 'string' || value === '') return
    if (result.includes(value) || result.length >= MAX_MEMBER_FEATURES) return
    result.push(value)
  }
  for (const match of matchedFeatures) addResult(match.feature.label)
  for (const match of matchedFeatures) {
    if (match.evidence.kind !== 'en') continue
    const evidenceText = match.evidence.padded.trim()
    if (
      evidenceText !== '' &&
      evidenceText !== match.feature.label.toLowerCase() &&
      !match.feature.label.toLowerCase().includes(evidenceText)
    ) {
      addResult(evidenceText)
    }
  }
  for (const hint of domain.paramHints) {
    if (hint.keys.some((key) => profile.paramKeys.has(key))) addResult(hint.label)
  }
  if (result.length < MAX_MEMBER_FEATURES) {
    const matchedTerms = []
    for (const match of matchedFeatures) {
      for (const term of match.feature.terms) matchedTerms.push(term)
    }
    for (const toolName of profile.toolNames.slice(0, 60)) {
      if (result.length >= MAX_MEMBER_FEATURES) break
      const lower = toolName.toLowerCase()
      const compact = compactOf(lower)
      const english = englishOf(lower)
      let hit = false
      for (const term of matchedTerms) {
        if (term.kind === 'en') {
          if (english.includes(term.padded)) {
            hit = true
            break
          }
        } else if (lower.includes(term.raw) || compact.includes(term.compact)) {
          hit = true
          break
        }
      }
      if (hit) addResult(toolName)
    }
  }
  if (result.length === 0) result.push(domain.label)
  return { features: result, labels: matchedFeatures.map((match) => match.feature.label), score }
}

/* ------------------------------------------------------------------------- *
 * Layer 2: bilingual tokenizer, synonyms and IDF-weighted cosine similarity
 * ------------------------------------------------------------------------- */

const ENGLISH_STOPWORDS = new Set([
  'plugin',
  'plugins',
  'tool',
  'tools',
  'helper',
  'helpers',
  'support',
  'supports',
  'supported',
  'provide',
  'provides',
  'provided',
  'allow',
  'allows',
  'get',
  'gets',
  'set',
  'sets',
  'run',
  'runs',
  'list',
  'lists',
  'read',
  'reads',
  'write',
  'writes',
  'create',
  'creates',
  'update',
  'updates',
  'delete',
  'deletes',
  'check',
  'checks',
  'status',
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'from',
  'by',
  'at',
  'as',
  'is',
  'are',
  'be',
  'been',
  'being',
  'was',
  'were',
  'do',
  'does',
  'did',
  'can',
  'could',
  'will',
  'would',
  'should',
  'may',
  'might',
  'must',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'your',
  'you',
  'we',
  'our',
  'i',
  'me',
  'my',
  'he',
  'she',
  'they',
  'them',
  'their',
  'not',
  'no',
  'yes',
  'use',
  'used',
  'using',
  'uses',
  'via',
  'based',
  'make',
  'makes',
  'made',
  'enable',
  'enables',
  'enabled',
  'feature',
  'features',
  'function',
  'functions',
  'ability',
  'abilities',
  'capability',
  'capabilities',
  'service',
  'services',
  'system',
  'systems',
  'data',
  'file',
  'files',
  'manage',
  'management',
  'manager',
  'handle',
  'handles',
  'handling',
  'process',
  'processing',
  'query',
  'queries',
  'dsh',
  'deepseek',
  'harness',
  'api',
  'sdk',
  'cli',
  'mcp',
  'http',
  'https',
  'json',
  'yaml',
  'simple',
  'easy',
  'fast',
  'quick',
  'local',
  'remote',
  'format',
  'formats',
  'name',
  'names',
  'output',
  'outputs',
  'input',
  'inputs',
  'target',
  'targets',
  'type',
  'types',
  'value',
  'values',
  'report',
  'reports',
  'string',
  'object',
  'array',
  'number',
  'boolean',
  'result',
  'results',
  'response',
  'responses',
  'request',
  'requests',
  'return',
  'returns',
  'option',
  'options',
  'param',
  'params',
  'parameter',
  'parameters',
  'item',
  'items',
  'field',
  'fields',
  'text',
  'content',
  'contents',
  'info',
  'detail',
  'details',
  'current',
  'default',
  'custom',
  'auto',
  'mode',
  'level',
  'count',
  'limit',
  'max',
  'min',
  'size',
  'time',
  'date',
  'path',
  'id',
  'key',
  'keys',
  'tag',
  'tags',
  'label',
  'labels',
  'title',
  'desc',
  'description',
  'message',
  'messages',
  'error',
  'errors',
  'code',
  'action',
  'actions',
  'task',
  'tasks',
  'user',
  'users',
  'client',
  'server',
  'app',
  'help',
  'version',
  'config',
  'setting',
  'settings',
  'store',
  'stores',
  'storing',
  'require',
  'requires',
  'requiring',
  'creating',
  'updating',
  'deleting',
  'getting',
  'setting',
  'running',
  'reading',
  'writing',
  'listing',
  'checking',
  'managing',
  'fetching',
  'sending',
  'syncing',
  'show',
  'shows',
  'open',
  'opens',
  'close',
  'closes',
  'start',
  'starts',
  'stop',
  'stops',
  'add',
  'adds',
  'remove',
  'removes',
  'find',
  'finds',
  'load',
  'loads',
  'save',
  'saves',
  'parse',
  'parses',
  'export',
  'exports',
  'import',
  'imports',
  'view',
  'views',
  'edit',
  'edits',
  'search',
  'searches',
  'fetch',
  'fetches',
  'send',
  'sends',
  'sync',
  'syncs',
])

const CHINESE_STOPWORDS = new Set([
  '插件',
  '工具',
  '支持',
  '提供',
  '功能',
  '助手',
  '系统',
  '数据',
  '文件',
  '管理',
  '操作',
  '读写',
  '记录',
  '处理',
  '读取',
  '写入',
  '查询',
  '获取',
  '添加',
  '删除',
  '修改',
  '创建',
  '更新',
  '查看',
  '浏览',
  '编辑',
  '保存',
  '导出',
  '导入',
  '执行',
  '运行',
  '调用',
  '请求',
  '返回',
  '结果',
  '内容',
  '信息',
  '服务',
  '能力',
  '方式',
  '方法',
  '场景',
  '问题',
  '用户',
  '使用',
  '可用',
  '负责',
  '用于',
  '通过',
  '可以',
  '能够',
  '自动',
  '快速',
  '简单',
  '方便',
  '本地',
  '远程',
  '以及',
  '并且',
  '或者',
  '一个',
  '这个',
  '那个',
  '我们',
  '你们',
  '他们',
  '所有',
  '部分',
  '相关',
  '对应',
  '进行',
  '实现',
  '帮助',
  '允许',
  '需要',
  '应该',
  '包括',
  '例如',
  '比如',
  '如果',
  '那么',
  '然后',
  '因此',
  '所以',
  '但是',
  '而且',
  '同时',
  '直接',
  '完整',
  '高效',
  '轻量',
])

const CJK_FUNCTION_CHARS = new Set(
  '的了与和及或在是为对把将被让等中上下个种并而且可能会有无不是很更最以于从到向由就都也还又再只这那其之者们我你他她它'.split(''),
)

const SYNONYM_RAW = [
  ['feishu', '飞书 / Lark', ['飞书', 'feishu', 'lark']],
  ['wechat', '微信 / WeChat', ['微信', 'wechat', 'weixin', '企微', '企业微信']],
  ['email', '邮件 / Email', ['邮件', '邮箱', 'email', 'mail', 'gmail', 'outlook']],
  ['calendar', '日历 / Calendar', ['日历', 'calendar', 'calendars']],
  ['schedule', '日程 / Schedule', ['日程', 'schedule', 'ical', '会议']],
  [
    'spreadsheet',
    '表格 / 多维表格',
    ['多维表格', '电子表格', 'spreadsheet', 'excel', 'bitable', 'airtable'],
  ],
  ['screenshot', '截图 / Screenshot', ['截图', '截屏', '屏幕截图', 'screenshot', 'screencapture', 'screen capture']],
  ['memory', '记忆 / Memory', ['长期记忆', '持久记忆', '记忆库', 'memory store', 'long-term memory']],
  ['translate', '翻译 / Translate', ['翻译', '译文', 'translate', 'translation', 'translator']],
  ['speech', '语音 / Speech', ['语音识别', '语音合成', '语音转写', 'speech to text', 'text to speech', 'tts', 'asr']],
  ['invoice', '发票 / Invoice', ['发票', '账单', 'invoice', 'receipt']],
  ['notion', 'Notion', ['notion']],
  ['obsidian', 'Obsidian', ['obsidian']],
  ['jira', 'Jira', ['jira']],
  ['slack', 'Slack', ['slack']],
  ['news', '新闻 / RSS', ['新闻', '资讯', 'rss', 'headline', 'headlines']],
  ['video', '视频 / Video', ['视频', 'video', 'youtube', 'bilibili']],
  ['music', '音乐 / Music', ['音乐', '歌曲', 'music', 'song', 'spotify']],
  ['database', '数据库 / Database', ['数据库', 'database', 'sql', 'sqlite', 'postgres', 'postgresql', 'mysql', 'mongodb']],
  ['knowledge', '知识库 / Knowledge Base', ['知识库', 'knowledge base', 'knowledgebase', 'rag', 'wiki']],
  ['browser', '浏览器 / Browser', ['浏览器', 'browser', 'playwright', 'puppeteer', 'selenium']],
  ['compaction', '压缩 / Summary', ['上下文压缩', '历史裁剪', 'compaction', 'summarize', '摘要']],
  ['notify', '通知 / Notify', ['推送通知', '消息提醒', 'notification', 'webhook']],
]

/**
 * Lightweight cross-language concept normalizer (Layer 2). Matching either a
 * Chinese or an English alias emits the same concept token so a pure-Chinese
 * plugin and a pure-English plugin can share TF-IDF features.
 */
const CONCEPT_RAW = [
  [
    'frontend_design',
    '前端设计 / Frontend Design',
    [
      '前端设计',
      'frontend design',
      'frontend-design',
      'web design',
      'web-design',
      'design system',
      '设计系统',
      'web artifact',
      'web-artifact',
      'claude-design',
      'canvas-design',
      '设计稿',
    ],
  ],
  [
    'code_review',
    '代码审阅 / Code Review',
    [
      '代码审阅',
      '代码审查',
      '代码评审',
      'code review',
      'code-review',
      'code quality review',
      '代码质量审查',
    ],
  ],
  [
    'plugin_market',
    '插件市场 / Plugin Marketplace',
    [
      '插件市场',
      '插件商店',
      'plugin market',
      'plugin-market',
      'plugin marketplace',
      'marketplace',
    ],
  ],
  [
    'browser_auto',
    '浏览器自动化 / Browser Automation',
    [
      '浏览器自动化',
      '浏览器操控',
      'browser automation',
      'browser-automation',
      'playwright',
      'puppeteer',
      '自动化浏览器',
    ],
  ],
  [
    'context_mgmt',
    '上下文管理 / Context Management',
    [
      '上下文管理',
      '上下文洞察',
      'context management',
      'context-management',
      'context insight',
      'context-insight',
    ],
  ],
  [
    'skill_mgmt',
    '技能管理 / Skill Management',
    [
      '技能管理',
      '技能中心',
      '技能浏览',
      'skill management',
      'skill-management',
      'skill center',
      'browse loaded skills',
    ],
  ],
  [
    'workflow_method',
    '研发方法论 / Workflow Methodology',
    [
      '研发方法论',
      '工作流方法论',
      '测试驱动开发',
      'test-driven development',
      'workflow methodology',
      'systematic debugging',
      '系统化调试',
    ],
  ],
]

/** English stemmer (light, deterministic, safe against notes->not collisions). */
function stemEnglish(word) {
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y'
  if (word.length > 5 && word.endsWith('ing')) {
    const base = word.slice(0, -3)
    if (base.length >= 3) return base
  }
  if (word.length > 5 && word.endsWith('ed')) {
    const base = word.slice(0, -2)
    if (base.length >= 3) return base
  }
  if (
    word.length > 4 &&
    (word.endsWith('ches') ||
      word.endsWith('shes') ||
      word.endsWith('xes') ||
      word.endsWith('zes') ||
      word.endsWith('sses'))
  ) {
    return word.slice(0, -2)
  }
  if (
    word.length > 3 &&
    word.endsWith('s') &&
    !word.endsWith('ss') &&
    !word.endsWith('us') &&
    !word.endsWith('is')
  ) {
    return word.slice(0, -1)
  }
  return word
}

const ENGLISH_STOPWORD_STEMS = new Set()
for (const word of ENGLISH_STOPWORDS) {
  ENGLISH_STOPWORD_STEMS.add(word)
  ENGLISH_STOPWORD_STEMS.add(stemEnglish(word))
}

const SYNONYM_GROUPS = SYNONYM_RAW.map(([key, label, aliases]) => ({
  key,
  label,
  terms: compileTerms(aliases),
}))
const SYNONYM_LABEL_BY_TOKEN = new Map(SYNONYM_GROUPS.map((group) => ['syn:' + group.key, group.label]))
const CONCEPT_GROUPS = CONCEPT_RAW.map(([key, label, aliases]) => ({
  token: '__concept_' + key + '__',
  label,
  terms: compileTerms(aliases),
}))
const CONCEPT_LABEL_BY_TOKEN = new Map(CONCEPT_GROUPS.map((group) => [group.token, group.label]))
const ALIAS_ENGLISH_STEMS = new Set()
const ALIAS_CHINESE_BIGRAMS = new Set()
for (const [, , aliases] of SYNONYM_RAW) {
  for (const alias of aliases) {
    const lower = alias.toLowerCase()
    if (containsCjk(lower)) {
      const compact = compactOf(lower)
      for (let index = 0; index < compact.length - 1; index += 1) {
        ALIAS_CHINESE_BIGRAMS.add(compact.slice(index, index + 2))
      }
      continue
    }
    const normalized = lower.replace(/[^a-z0-9]+/g, ' ').trim()
    if (normalized === '' || normalized.includes(' ')) continue
    ALIAS_ENGLISH_STEMS.add(stemEnglish(normalized))
  }
}

const UI_TERMS = compileTerms([
  'ui',
  'ux',
  'theme',
  'skin',
  'style',
  'styles',
  'appearance',
  'layout',
  'wallpaper',
  'background',
  'bubble',
  'icon',
  'icons',
  'font',
  'fonts',
  'css',
  'widget',
  'widgets',
  'component',
  'components',
  'interface',
  'sidebar',
  'dark',
  'panel',
  'markdown',
  '界面',
  '皮肤',
  '主题',
  '美化',
  '样式',
  '布局',
  '外观',
  '图标',
  '气泡',
  '字体',
  '背景',
  '挂件',
  '组件',
  '侧边栏',
  '暗黑',
  '配色',
  '弹窗',
])

/** Strong host-theme/skin signals that must never enter Layer 2 clustering. */
const HOST_UI_SKIN_TERMS = compileTerms([
  'desktop theme',
  'desktop-theme',
  'web gui theme',
  'gui theme',
  'appearance theme',
  'ui theme',
  'ui skin',
  'theme',
  'skin',
  'wallpaper',
  'sidebar',
  'widget',
  'widgets',
  '皮肤',
  '主题',
  '侧边栏',
  '挂件',
  '桌面外观',
  '界面美化',
  '主题皮肤',
])

const FUNCTIONAL_HINTS = compileTerms([
  'search',
  'manage',
  'sync',
  'translate',
  'parse',
  'convert',
  'compress',
  'summarize',
  'remind',
  'notify',
  'track',
  'monitor',
  'generate',
  'analyze',
  'recognize',
  'recognise',
  'test',
  'deploy',
  'backup',
  'export',
  'import',
  'integrate',
  'connect',
  'send',
  'receive',
  'store',
  'retrieve',
  'index',
  'automate',
  'schedule',
  'organize',
  'organise',
  '搜索',
  '检索',
  '翻译',
  '解析',
  '转换',
  '识别',
  '管理',
  '查询',
  '同步',
  '监控',
  '提醒',
  '通知',
  '追踪',
  '压缩',
  '总结',
  '摘要',
  '生成',
  '分析',
  '备份',
  '部署',
  '测试',
  '连接',
  '集成',
  '发送',
  '接收',
  '记录',
  '存储',
  '读写',
  '自动化',
  '定时',
  '日历',
  '邮件',
  '发票',
  '笔记',
  '记忆',
  '表格',
  '文档',
  '图片',
  '语音',
  '视频',
  '音乐',
  '整理',
  '分类',
])

/** @param {string} text @returns {boolean} */
function isAllDigits(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return text.length > 0
}

/**
 * Tokenize the functional profile: English stems + Chinese bigrams + canonical
 * bilingual synonym tokens (weighted 2 so a synonym match survives prose noise).
 * @param {object} profile
 * @returns {Map<string, number>}
 */
function tokenizeProfile(profile) {
  const tokens = new Map()
  const add = (token, weight) => {
    if (token === '') return
    const existing = tokens.get(token)
    if (existing === undefined || weight > existing) tokens.set(token, weight)
  }
  const functional = profile.functional
  const matchedCjkSpans = []
  for (const group of SYNONYM_GROUPS) {
    for (const term of group.terms) {
      if (termMatchesFunctional(functional, term)) {
        add('syn:' + group.key, 2)
        for (const alias of group.terms) {
          if (alias.kind === 'cjk' && alias.raw.length >= 2) matchedCjkSpans.push(alias.raw)
        }
        break
      }
    }
  }
  for (const group of CONCEPT_GROUPS) {
    for (const term of group.terms) {
      if (termMatchesFunctional(functional, term)) {
        add(group.token, 4)
        break
      }
    }
  }
  const text = functional.lowerText
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      let end = index + 1
      while (end < text.length) {
        const next = text.charCodeAt(end)
        if ((next >= 97 && next <= 122) || (next >= 48 && next <= 57)) end += 1
        else break
      }
      const rawWord = text.slice(index, end)
      index = end
      if (rawWord.length < 2 || isAllDigits(rawWord)) continue
      const stem = stemEnglish(rawWord)
      if (stem.length < 2) continue
      if (ENGLISH_STOPWORD_STEMS.has(stem) || ENGLISH_STOPWORDS.has(rawWord)) continue
      if (ALIAS_ENGLISH_STEMS.has(stem)) continue
      add(stem, 1)
      continue
    }
    index += 1
  }
  // Mask matched CJK synonym phrases with spaces before bigramming so cross-word
  // boundary fragments like "格同" from "表格同步" never leak into matchedFeatures.
  let cjkText = text
  for (const span of matchedCjkSpans) {
    if (cjkText.includes(span)) cjkText = cjkText.split(span).join(' ')
  }
  index = 0
  while (index < cjkText.length) {
    if (!isCjkCode(cjkText.charCodeAt(index))) {
      index += 1
      continue
    }
    let end = index + 1
    while (end < cjkText.length && isCjkCode(cjkText.charCodeAt(end))) end += 1
    for (let cursor = index; cursor < end - 1; cursor += 1) {
      const charA = cjkText[cursor]
      const charB = cjkText[cursor + 1]
      if (CJK_FUNCTION_CHARS.has(charA) || CJK_FUNCTION_CHARS.has(charB)) continue
      const bigram = charA + charB
      if (CHINESE_STOPWORDS.has(bigram)) continue
      if (ALIAS_CHINESE_BIGRAMS.has(bigram)) continue
      add(bigram, 1)
    }
    index = end
  }
  return tokens
}

/** @param {object} profile @returns {boolean} */
function isUiSkinProfile(profile) {
  for (const term of UI_TERMS) {
    if (termMatchesProfile(profile, term)) return true
  }
  return false
}

/** @param {object} profile @returns {boolean} */
function isHostUiSkinProfile(profile) {
  for (const term of HOST_UI_SKIN_TERMS) {
    if (termMatchesProfile(profile, term)) return true
  }
  return false
}

/** @param {object} profile @returns {boolean} */
function hasExplicitFunctionalText(profile) {
  for (const term of FUNCTIONAL_HINTS) {
    if (termMatchesFunctional(profile.functional, term)) return true
  }
  return false
}

/** @param {string} token @returns {string} */
function displayToken(token) {
  if (token.startsWith('syn:')) return SYNONYM_LABEL_BY_TOKEN.get(token) ?? token.slice(4)
  if (CONCEPT_LABEL_BY_TOKEN.has(token)) return CONCEPT_LABEL_BY_TOKEN.get(token)
  return token
}

/* ------------------------------------------------------------------------- *
 * Layer 3: tool-name hard conflicts
 * ------------------------------------------------------------------------- */

/**
 * Strip a namespace prefix (`github:search`, `mcp__server__web_search`) and
 * normalize case / `-` / `_`.
 * @param {string} name
 * @returns {string}
 */
function normalizeToolName(name) {
  let base = name
  const colon = base.lastIndexOf(':')
  if (colon >= 0 && colon < base.length - 1) base = base.slice(colon + 1)
  const doubleUnderscore = base.lastIndexOf('__')
  if (doubleUnderscore >= 0 && doubleUnderscore < base.length - 2) base = base.slice(doubleUnderscore + 2)
  const slash = base.lastIndexOf('/')
  if (slash >= 0 && slash < base.length - 1) base = base.slice(slash + 1)
  const dot = base.lastIndexOf('.')
  if (dot >= 0 && dot < base.length - 1) base = base.slice(dot + 1)
  return base.toLowerCase().replace(/[-_\s]/g, '')
}

/* ------------------------------------------------------------------------- *
 * Shared grouping / verdict / reducible-account helpers
 * ------------------------------------------------------------------------- */

/** @param {object} plugin */
function isOfficialPlugin(plugin) {
  if (plugin.name === 'dsh-plugin-slim' || plugin.name === 'plugin-slim' || plugin.entryId === 'plugin-slim') return false
  if (plugin.declaredOfficial === true) return true
  if (plugin.name.startsWith('@deepseek-ai/')) return true
  if (plugin.installationBundle === true) return true
  if (plugin.builtin === true) return true
  return false
}

/** @param {object} plugin @returns {boolean} */
function isPendingSleepPlugin(plugin) {
  return plugin.pendingRestart === true && plugin.configuredEnabled === false
}

/** @param {unknown} value @returns {'official' | 'local' | 'community' | null} */
function normalizePluginOriginValue(value) {
  return value === 'official' || value === 'local' || value === 'community' ? value : null
}

/** @param {unknown} value @returns {boolean} */
function isLocalOriginText(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '') return false
  if (/^(?:link|file|workspace|portal):/i.test(text)) return true
  if (
    text.startsWith('./') ||
    text.startsWith('../') ||
    text.startsWith('/') ||
    text.startsWith('~/') ||
    text.startsWith('.\\') ||
    text.startsWith('..\\') ||
    text.startsWith('~\\')
  ) {
    return true
  }
  return /^[A-Za-z]:[\\/]/.test(text)
}

/** Derive/pass through the three-way plugin origin enum for overlap members. */
function pluginOriginOf(raw) {
  const explicit = normalizePluginOriginValue(raw.pluginOrigin)
  if (explicit !== null) return explicit
  const name = textOf(raw.name) || textOf(raw.entryId)
  if (
    raw.source === 'local' ||
    isLocalOriginText(raw.version) ||
    isLocalOriginText(name) ||
    isLocalOriginText(raw.entryId)
  ) {
    return 'local'
  }
  if (
    name.toLowerCase().startsWith('@deepseek-ai/') ||
    raw.builtin === true ||
    raw.system === true ||
    raw.installationBundle === true ||
    raw.origin === 'installation' ||
    raw.source === 'installation'
  ) {
    return 'official'
  }
  return 'community'
}

/** @param {object} plugin */
function normalizeDependents(value) {
  const ids = new Set()
  if (!Array.isArray(value)) return ids
  for (const row of value) {
    if (!isRecord(row)) continue
    const entryId = textOf(row.entryId)
    const name = textOf(row.name)
    if (entryId !== '') ids.add(entryId)
    if (name !== '') ids.add(name)
  }
  return ids
}

/** @param {unknown} raw @param {string} entryId */
function normalizePluginInput(raw, entryId) {
  const tools = []
  const seenTools = new Set()
  for (const row of Array.isArray(raw.tools) ? raw.tools : []) {
    if (!isRecord(row)) continue
    const name = boundText(row.name, MAX_TOOL_NAME_CHARS)
    if (name === '' || seenTools.has(name)) continue
    seenTools.add(name)
    const deferred = row.deferLoading === true || row.deferred === true
    tools.push({
      name,
      description: typeof row.description === 'string' ? row.description : '',
      parameters: row.parameters,
      deferLoading: deferred,
      deferred,
      attributionConfidence: row.attributionConfidence === 'heuristic' ? 'heuristic' : 'exact',
    })
  }
  const skills = []
  for (const row of (Array.isArray(raw.skills) ? raw.skills : []).slice(0, MAX_SKILLS_PER_PLUGIN)) {
    if (!isRecord(row)) continue
    const name = boundText(row.name, MAX_SKILL_NAME_CHARS)
    const description = boundText(row.description, MAX_SKILL_DESCRIPTION_CHARS)
    if (name === '' && description === '') continue
    const chars = nonNegInt(row.chars)
    const estimatedTokens =
      typeof row.estimatedTokens === 'number' && Number.isFinite(row.estimatedTokens) && row.estimatedTokens >= 0
        ? Math.round(row.estimatedTokens)
        : estimateTokensFromText((name + ' ' + description).trim())
    skills.push({
      name: name !== '' ? name : 'skill',
      description,
      chars,
      estimatedTokens,
    })
  }
  const keywords = normalizeKeywords(raw.keywords)
  const protectedFlag = raw.protected === true
  const userProtected = raw.userProtected === true
  let alwaysLoadedTools = nonNegInt(raw.alwaysLoadedTools)
  let deferredTools = nonNegInt(raw.deferredTools)
  if (raw.alwaysLoadedTools === undefined && raw.deferredTools === undefined && tools.length > 0) {
    alwaysLoadedTools = tools.filter((tool) => tool.deferred !== true).length
    deferredTools = tools.length - alwaysLoadedTools
  }
  const alwaysLoadedTokens = nonNegInt(raw.alwaysLoadedTokens)
  const skillCount =
    typeof raw.skillCount === 'number' && Number.isFinite(raw.skillCount) && raw.skillCount >= 0
      ? Math.max(Math.round(raw.skillCount), skills.length)
      : skills.length
  const skillTokens =
    typeof raw.skillTokens === 'number' && Number.isFinite(raw.skillTokens) && raw.skillTokens >= 0
      ? Math.round(raw.skillTokens)
      : skills.reduce((sum, skill) => sum + skill.estimatedTokens, 0)
  const totalContextTokens =
    typeof raw.totalContextTokens === 'number' &&
    Number.isFinite(raw.totalContextTokens) &&
    raw.totalContextTokens >= 0
      ? Math.round(raw.totalContextTokens)
      : alwaysLoadedTokens + skillTokens
  return {
    entryId,
    name: textOf(raw.name) || entryId,
    repoUrl: typeof raw.repoUrl === 'string' && raw.repoUrl.trim() !== '' ? raw.repoUrl.trim() : null,
    description: typeof raw.description === 'string' ? raw.description : '',
    rawDescription: typeof raw.rawDescription === 'string' ? raw.rawDescription : '',
    keywords,
    skills,
    skillCount,
    skillTokens,
    totalContextTokens,
    tools,
    enabled: raw.enabled !== false && raw.disabled !== true,
    configuredEnabled: raw.configuredEnabled === false ? false : raw.configuredEnabled === true ? true : undefined,
    pendingRestart: raw.pendingRestart === true,
    protected: protectedFlag,
    userProtected,
    pluginOrigin: pluginOriginOf(raw),
    canToggle: raw.canToggle === undefined ? protectedFlag !== true && userProtected !== true : raw.canToggle === true,
    protectReason: typeof raw.protectReason === 'string' ? raw.protectReason : '',
    declaredOfficial: raw.official === true,
    installationBundle: raw.installationBundle === true,
    builtin: raw.builtin === true,
    hasClientPanel: raw.hasClientPanel === true,
    dependentIds: normalizeDependents(raw.dependents),
    alwaysLoadedTokens,
    alwaysLoadedTools,
    deferredTools,
    used30d: numberOrNull(raw.used30d),
    toolErrorRate: numberOrNull(raw.toolErrorRate),
    highFriction: raw.highFriction === true,
  }
}

/** @param {object} plugin */
function makePluginOwner(plugin) {
  return {
    kind: 'plugin',
    key: 'p:' + plugin.entryId,
    entryId: plugin.entryId,
    repoUrl: plugin.repoUrl ?? null,
    name: plugin.name,
    official: isOfficialPlugin(plugin),
    unattributed: false,
    plugin,
    enabled: plugin.enabled === true,
    pendingSleep: isPendingSleepPlugin(plugin),
    configuredEnabled: plugin.configuredEnabled,
    protected: plugin.protected === true,
    userProtected: plugin.userProtected === true,
    pluginOrigin: plugin.pluginOrigin ?? null,
    canToggle: plugin.canToggle === true,
    used30d: plugin.used30d,
    alwaysLoadedTokens: plugin.alwaysLoadedTokens,
    skillCount: plugin.skillCount,
    skillTokens: plugin.skillTokens,
    totalContextTokens: plugin.totalContextTokens,
    alwaysLoadedTools: plugin.alwaysLoadedTools,
    deferredTools: plugin.deferredTools,
    toolErrorRate: plugin.toolErrorRate,
    highFriction: plugin.highFriction === true,
    hasClientPanel: plugin.hasClientPanel === true,
    description: boundText(plugin.description, MAX_DESCRIPTION_CHARS),
    dependentIds: plugin.dependentIds,
    toolNames: new Set(plugin.tools.map((tool) => tool.name)),
  }
}

/** @param {object} owner */
function makeUnattributedOwner(toolRow) {
  const rawName = boundText(toolRow.name, MAX_TOOL_NAME_CHARS)
  const used30d = numberOrNull(toolRow.used30d)
  const errorCount = numberOrNull(toolRow.errorCount)
  let toolErrorRate = null
  if (used30d !== null && used30d > 0 && errorCount !== null) {
    toolErrorRate = Math.round(Math.min(1, errorCount / used30d) * 100) / 100
  }
  const highFriction = used30d !== null && used30d >= 3 && toolErrorRate !== null && toolErrorRate >= 0.35
  const deferred = toolRow.deferred === true
  const tokens = nonNegInt(toolRow.estimatedTokens)
  return {
    kind: 'unattributed',
    key: 'u:' + rawName,
    entryId: 'unattributed:' + rawName,
    name: rawName,
    official: false,
    unattributed: true,
    plugin: null,
    enabled: true,
    pendingSleep: false,
    configuredEnabled: true,
    protected: false,
    userProtected: false,
    pluginOrigin: null,
    canToggle: false,
    used30d,
    alwaysLoadedTokens: deferred ? 0 : tokens,
    skillCount: 0,
    skillTokens: 0,
    totalContextTokens: deferred ? 0 : tokens,
    alwaysLoadedTools: deferred ? 0 : 1,
    deferredTools: deferred ? 1 : 0,
    toolErrorRate,
    highFriction,
    hasClientPanel: false,
    description: boundText(toolRow.description, MAX_DESCRIPTION_CHARS),
    dependentIds: new Set(),
    toolNames: new Set([rawName]),
  }
}

/** @param {object} owner @param {boolean} nativeEnabledOfficial @returns {'active-keep' | 'likely-redundant' | 'review'} */
function computeVerdict(owner, nativeEnabledOfficial) {
  if (owner.used30d !== null && owner.used30d >= 5 && owner.highFriction !== true) return 'active-keep'
  if (owner.used30d === 0) return 'likely-redundant'
  if (owner.highFriction === true) return 'likely-redundant'
  if (nativeEnabledOfficial && owner.used30d !== null && owner.used30d <= 2) return 'likely-redundant'
  return 'review'
}

/**
 * Tie-break among otherwise equal official candidates. DSH 0.3.0-rc.3+ enables
 * Computer Use by default as a family of official rows (ui-cua,
 * cua-provider-registry, cua-windows, cua-animations). Every component has
 * null usage and a zero footprint, so a lexicographic entryId tie-break would
 * crown an auxiliary component (cua-animations) as the group's primary. The
 * family's core switch has the shortest entryId, so prefer length before
 * lexical order. This is applied to the official-candidate pool only; the
 * non-official pool keeps its existing lexical tie-break.
 * @param {object} left @param {object} right
 * @returns {number}
 */
function comparePrimaryTieBreak(left, right) {
  const leftId = textOf(left.entryId)
  const rightId = textOf(right.entryId)
  if (leftId.length !== rightId.length) return leftId.length - rightId.length
  return compareStrings(leftId, rightId)
}

/** @param {object[]} pool @param {boolean} [preferCoreOfficial] */
function chooseFromPool(pool, preferCoreOfficial = false) {
  if (pool.length === 0) return null
  const activePool = pool.filter((owner) => owner.enabled === true && owner.pendingSleep !== true && owner.configuredEnabled !== false)
  const effectivePool = activePool.length > 0 ? activePool : pool
  const usable = effectivePool.filter(
    (owner) => owner.enabled === true && owner.used30d !== null && owner.used30d >= 0 && owner.highFriction !== true,
  )
  if (usable.length > 0) {
    usable.sort((left, right) => {
      if (left.used30d !== right.used30d) return right.used30d - left.used30d
      if (left.alwaysLoadedTokens !== right.alwaysLoadedTokens) {
        return left.alwaysLoadedTokens - right.alwaysLoadedTokens
      }
      if (left.totalContextTokens !== right.totalContextTokens) {
        return left.totalContextTokens - right.totalContextTokens
      }
      return preferCoreOfficial === true
        ? comparePrimaryTieBreak(left, right)
        : compareStrings(left.entryId, right.entryId)
    })
    return usable[0]
  }
  const candidates = effectivePool.filter((owner) => owner.enabled === true)
  const sorted = (candidates.length > 0 ? candidates : [...effectivePool]).sort((left, right) => {
    if (left.alwaysLoadedTokens !== right.alwaysLoadedTokens) {
      return left.alwaysLoadedTokens - right.alwaysLoadedTokens
    }
    if (left.totalContextTokens !== right.totalContextTokens) {
      return left.totalContextTokens - right.totalContextTokens
    }
    const leftUsed = left.used30d === null ? -1 : left.used30d
    const rightUsed = right.used30d === null ? -1 : right.used30d
    if (leftUsed !== rightUsed) return rightUsed - leftUsed
    return preferCoreOfficial === true
      ? comparePrimaryTieBreak(left, right)
      : compareStrings(left.entryId, right.entryId)
  })
  return sorted[0]
}

/** @param {object} left @param {object} right @returns {boolean} */
function ownersDependent(left, right) {
  return (
    left.dependentIds.has(right.entryId) ||
    left.dependentIds.has(right.name) ||
    right.dependentIds.has(left.entryId) ||
    right.dependentIds.has(left.name)
  )
}

/** @param {object} owner @param {Set<string>} enabledOwnerIds @returns {boolean} */
function hasEnabledDependent(owner, enabledOwnerIds) {
  if (!(enabledOwnerIds instanceof Set) || owner.dependentIds.size === 0) return false
  for (const dep of owner.dependentIds) {
    if (enabledOwnerIds.has(dep)) return true
  }
  return false
}

/** @param {object} owner @param {Set<string>} [enabledOwnerIds] */
function peerSnapshot(owner, enabledOwnerIds) {
  return {
    entryId: owner.entryId,
    name: owner.name,
    official: owner.official === true,
    unattributed: owner.unattributed === true,
    enabled: owner.enabled === true,
    pendingSleep: owner.pendingSleep === true,
    pluginOrigin: owner.pluginOrigin ?? null,
    used30d: owner.used30d,
    alwaysLoadedTokens: owner.alwaysLoadedTokens,
    skillCount: owner.skillCount ?? 0,
    skillTokens: owner.skillTokens ?? 0,
    totalContextTokens: owner.totalContextTokens ?? owner.alwaysLoadedTokens ?? 0,
    alwaysLoadedTools: owner.alwaysLoadedTools,
    toolErrorRate: owner.toolErrorRate,
    highFriction: owner.highFriction === true,
    hasClientPanel: owner.hasClientPanel === true,
    hasEnabledDependent: hasEnabledDependent(owner, enabledOwnerIds),
  }
}

/** @param {object} state */
function buildGlobalToolMap(globalTools, plugins) {
  const map = new Map()
  if (Array.isArray(globalTools)) {
    for (const row of globalTools) {
      if (!isRecord(row)) continue
      const name = textOf(row.name)
      if (name === '' || map.has(name)) continue
      map.set(name, {
        name,
        estimatedTokens: nonNegInt(row.estimatedTokens),
        deferred: row.deferred === true || row.deferLoading === true,
      })
    }
    return map
  }
  for (const plugin of plugins) {
    for (const tool of plugin.tools) {
      if (tool.name === '' || map.has(tool.name)) continue
      const deferred = tool.deferLoading === true || tool.deferred === true
      map.set(tool.name, { name: tool.name, estimatedTokens: 0, deferred })
    }
  }
  return map
}

/**
 * Global-name deduplicated reducible account of a set of entry ids, using the
 * same `globalTools` source of truth as `idleHeavyTokens`.
 * @param {string[]} entryIds
 * @param {Map<string, object>} pluginByEntryId
 * @param {Map<string, { name: string, estimatedTokens: number, deferred: boolean }>} globalToolMap
 */
function reducibleFor(entryIds, pluginByEntryId, globalToolMap) {
  const entrySet = new Set(entryIds)
  const toolNames = new Set()
  let skillTokens = 0
  for (const entryId of entryIds) {
    const plugin = pluginByEntryId.get(entryId)
    if (plugin === undefined) continue
    skillTokens += nonNegInt(plugin.skillTokens)
    for (const tool of plugin.tools) {
      if (tool.deferLoading === true || tool.deferred === true) continue
      const row = globalToolMap.get(tool.name)
      if (row !== undefined && row.deferred === true) continue
      toolNames.add(tool.name)
    }
  }
  // P0-2: a tool name still offered by any enabled plugin outside the sleeping
  // set (the primary, another group, a protected plugin, ...) stays loaded, so
  // it is not reducible context. Names shared only inside the set still count
  // once (name dedupe above); skill tokens stay a per-plugin sum.
  const stillProvidedNames = new Set()
  for (const [entryId, plugin] of pluginByEntryId) {
    if (entrySet.has(entryId) || plugin.enabled !== true) continue
    for (const tool of plugin.tools) {
      if (tool.deferLoading === true || tool.deferred === true) continue
      stillProvidedNames.add(tool.name)
    }
  }
  for (const name of stillProvidedNames) toolNames.delete(name)
  let tokens = 0
  for (const name of toolNames) {
    const row = globalToolMap.get(name)
    if (row !== undefined && row.deferred !== true) tokens += row.estimatedTokens
  }
  return { tokens: tokens + skillTokens, tools: toolNames.size, skillTokens }
}

/**
 * Finalize one overlap group: select primary, evaluate verdicts, compute
 * redundant entry ids and the global-deduped reducible account, and emit one
 * plugin.overlaps row per participating plugin.
 */
function finalizeGroup(config, state) {
  const deduped = new Map()
  for (const entry of config.entries) {
    if (entry === null || entry === undefined) continue
    if (!isRecord(entry.owner) || typeof entry.owner.key !== 'string') continue
    if (!deduped.has(entry.owner.key)) deduped.set(entry.owner.key, entry)
  }
  const entries = [...deduped.values()]
  if (entries.length === 0) return null

  const officialCandidates = entries
    .map((entry) => entry.owner)
    .filter(
      (owner) =>
        owner.official === true &&
        owner.enabled === true &&
        owner.pendingSleep !== true &&
        owner.configuredEnabled !== false,
    )
  let primary
  if (officialCandidates.length > 0) {
    const owner = chooseFromPool(officialCandidates, true)
    primary = { type: 'owner', owner, entryId: owner.entryId, label: primaryLabelFor(owner) }
  } else if (config.virtualPrimary && config.virtualPrimary.entryId) {
    primary = {
      type: 'virtual',
      owner: null,
      entryId: config.virtualPrimary.entryId,
      label: config.virtualPrimary.label,
    }
  } else {
    const nonGuarded = entries.filter((entry) => entry.guardNoRedundant !== true).map((entry) => entry.owner)
    const owner = chooseFromPool(nonGuarded.length > 0 ? nonGuarded : entries.map((entry) => entry.owner))
    primary = { type: 'owner', owner, entryId: owner.entryId, label: primaryLabelFor(owner) }
  }

  const nativeEnabled = config.kind === 'native-overlap' && config.nativeTarget !== null && config.nativeTarget.enabledInHost === true
  // Product rule (user directive): official plugins always win retention in an
  // overlap group. An enabled official owner makes the primary official; other
  // official members are locked-kept, and non-official members only get the
  // 'official-preferred' suggestion when they actually become a legal sleep
  // candidate below (protected / dependent / locked rows keep their honest
  // verdict and stay out of redundantEntryIds).
  const officialCoverage = primary.type === 'owner' && primary.owner !== null && primary.owner.official === true
  for (const entry of entries) {
    let verdict = computeVerdict(entry.owner, nativeEnabled)
    if (entry.guardNoRedundant === true && verdict === 'likely-redundant') verdict = 'review'
    if (officialCoverage && entry.owner.official === true) verdict = 'official-keep'
    entry.verdict = verdict
  }
  const redundantEntryIds = []
  for (const entry of entries) {
    // Broad multi-skill toolkits guarded from a single-skill vertical match are
    // never suggested for sleep by that group.
    if (entry.guardNoRedundant === true) continue
    const owner = entry.owner
    if (owner.kind !== 'plugin') continue
    if (primary.type === 'owner' && owner.key === primary.owner.key) continue
    if (primary.type === 'owner' && ownersDependent(owner, primary.owner)) continue
    if (owner.dependentIds.size > 0 && hasEnabledDependent(owner, state.enabledOwnerIds)) continue
    if (owner.protected === true || owner.userProtected === true) continue
    // Official components are never sleep candidates; they are kept first by policy.
    if (owner.official === true) continue
    if (owner.canToggle !== true) continue
    if (owner.enabled !== true) continue
    if (owner.configuredEnabled === false || owner.pendingSleep === true) continue
    if (entry.verdict === 'official-keep') continue
    if (entry.verdict === 'active-keep') {
      // No official coverage: high usage stays active-keep. With official
      // coverage the user explicitly prefers keeping the official plugin, so
      // the overlapping non-official member becomes an explicit sleep suggestion.
      if (officialCoverage !== true) continue
      entry.verdict = 'official-preferred'
    } else if (entry.verdict === 'review' && officialCoverage === true) {
      entry.verdict = 'official-preferred'
    }
    redundantEntryIds.push(owner.entryId)
  }
  redundantEntryIds.sort(compareStrings)
  const reducible = reducibleFor(redundantEntryIds, state.pluginByEntryId, state.globalToolMap)
  const severity = severityFor(config.kind, redundantEntryIds.length)

  const memberByOwnerKey = new Map()
  for (const entry of entries) {
    const owner = entry.owner
    const isPrimary = primary.type === 'owner' && primary.owner.key === owner.key
    const member = {
      entryId: owner.entryId,
      name: owner.name,
      repoUrl: owner.repoUrl ?? null,
      official: owner.official === true,
      unattributed: owner.unattributed === true,
      protected: owner.protected === true,
      userProtected: owner.userProtected === true,
      pluginOrigin: owner.pluginOrigin ?? null,
      canToggle: owner.canToggle === true,
      enabled: owner.enabled === true,
      pendingSleep: owner.pendingSleep === true,
      hasClientPanel: owner.hasClientPanel === true,
      hasEnabledDependent: hasEnabledDependent(owner, state.enabledOwnerIds),
      isPrimary,
      verdict: isPrimary ? 'primary' : entry.verdict,
      used30d: owner.used30d,
      alwaysLoadedTokens: owner.alwaysLoadedTokens,
      skillCount: owner.skillCount ?? 0,
      skillTokens: owner.skillTokens ?? 0,
      totalContextTokens:
        owner.totalContextTokens ?? (nonNegInt(owner.alwaysLoadedTokens) + nonNegInt(owner.skillTokens)),
      alwaysLoadedTools: owner.alwaysLoadedTools,
      deferredTools: owner.deferredTools,
      toolErrorRate: owner.toolErrorRate,
      highFriction: owner.highFriction === true,
      description: owner.description,
      matchedFeatures: [...entry.matchedFeatures].slice(0, MAX_MEMBER_FEATURES),
    }
    memberByOwnerKey.set(owner.key, member)
  }
  const members = [...memberByOwnerKey.values()].sort((left, right) => {
    if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1
    const byName = compareStrings(left.name, right.name)
    return byName !== 0 ? byName : compareStrings(left.entryId, right.entryId)
  })

  const groupMatchedFeatures = []
  const addGroupFeature = (value) => {
    if (typeof value !== 'string' || value === '') return
    if (groupMatchedFeatures.includes(value) || groupMatchedFeatures.length >= MAX_GROUP_FEATURES) return
    groupMatchedFeatures.push(value)
  }
  for (const value of config.matchedFeatures ?? []) addGroupFeature(value)
  if (groupMatchedFeatures.length === 0) {
    for (const entry of entries) {
      for (const feature of entry.matchedFeatures) addGroupFeature(feature)
    }
  }

  const group = {
    id: config.id,
    kind: config.kind,
    severity,
    domainId: config.domainId,
    title: typeof config.title === 'function' ? config.title(members.length) : config.title,
    summary:
      typeof config.summarize === 'function'
        ? config.summarize({
            memberCount: members.length,
            redundantCount: redundantEntryIds.length,
            reducibleTokens: reducible.tokens,
            reducibleTools: reducible.tools,
            entries,
          })
        : defaultGroupSummary(
            config.kind,
            config.domainLabel,
            members.length,
            entries,
            redundantEntryIds.length,
            reducible.tokens,
          ),
    matchedFeatures: groupMatchedFeatures,
    keepWhen: config.keepWhen,
    nativeTarget: config.nativeTarget === null || config.nativeTarget === undefined ? null : { ...config.nativeTarget },
    primaryEntryId: primary.entryId,
    primaryLabel: primary.label,
    redundantEntryIds,
    reducibleTokens: reducible.tokens,
    reducibleSkillTokens: reducible.skillTokens,
    reducibleTools: reducible.tools,
    members,
  }

  for (const entry of entries) {
    const owner = entry.owner
    if (owner.kind !== 'plugin' || owner.plugin === null) continue
    // Official built-in providers must not receive a self-referential "native-overlap" alert.
    if (config.kind === 'native-overlap' && owner.official === true) continue
    const member = memberByOwnerKey.get(owner.key)
    const peerOwner =
      typeof config.peerFor === 'function'
        ? config.peerFor(owner, primary, entries)
        : defaultPeerFor(owner, primary, entries, config.peerMode)
    const overlapId =
      typeof config.overlapIdFor === 'function'
        ? config.overlapIdFor(owner, peerOwner, primary)
        : buildOverlapId(config.kind, owner, config.domainId, peerOwner, config.overlapKey)
    const overlap = {
      id: overlapId,
      kind: config.kind,
      severity,
      domainId: config.domainId,
      domainLabel: config.domainLabel,
      title: typeof config.overlapTitle === 'function' ? config.overlapTitle(owner, member) : config.overlapTitle,
      reason: typeof config.reasonFor === 'function' ? config.reasonFor(owner, member) : '',
      matchedFeatures: [...member.matchedFeatures],
      keepWhen: config.keepWhen,
      verdict: entry.verdict,
      nativeTarget:
        config.nativeTarget === null || config.nativeTarget === undefined ? null : { ...config.nativeTarget },
      peer: peerOwner === null || peerOwner === undefined ? null : peerSnapshot(peerOwner, state.enabledOwnerIds),
      conflictingTools: Array.isArray(config.conflictingTools) ? [...config.conflictingTools] : [],
      extraTokens: member.isPrimary
        ? 0
        : owner.totalContextTokens ?? (nonNegInt(owner.alwaysLoadedTokens) + nonNegInt(owner.skillTokens)),
      skillCount: owner.skillCount ?? 0,
      skillTokens: owner.skillTokens ?? 0,
      totalContextTokens:
        owner.totalContextTokens ?? (nonNegInt(owner.alwaysLoadedTokens) + nonNegInt(owner.skillTokens)),
      deferredOnly: owner.alwaysLoadedTools === 0 && owner.deferredTools > 0,
    }
    const list = state.overlapsByEntryId.get(owner.entryId)
    if (list !== undefined) list.push(overlap)
  }
  return group
}

/** @param {object} owner @returns {string} */
function primaryLabelFor(owner) {
  if (owner.official === true) return owner.name + '（官方内置）'
  if (owner.unattributed === true) return owner.name + '（未归因工具）'
  return owner.name
}

/** @param {string} kind @param {number} redundantCount @returns {'high' | 'medium' | 'info'} */
function severityFor(kind, redundantCount) {
  if (kind === 'tool-conflict') return 'high'
  if (kind === 'native-overlap') return redundantCount > 0 ? 'high' : 'medium'
  return redundantCount > 0 ? 'medium' : 'info'
}

/** @param {string} kind @param {string} domainLabel @param {number} memberCount @param {object[]} entries @param {number} redundantCount @param {number} tokens */
function defaultGroupSummary(kind, domainLabel, memberCount, entries, redundantCount, tokens) {
  let prefix
  if (kind === 'tool-conflict') {
    prefix = '发现 ' + memberCount + ' 个来源注册了同名工具，'
  } else if (kind === 'native-overlap') {
    const assessable = entries.filter(
      (entry) => entry.owner.kind === 'plugin' && entry.owner.protected !== true && entry.owner.userProtected !== true,
    ).length
    prefix = '发现 ' + (assessable > 0 ? assessable : memberCount) + ' 个可评估插件与原生' + domainLabel + '能力重合，'
  } else {
    const assessable = entries.filter(
      (entry) => entry.owner.kind === 'plugin' && entry.owner.protected !== true && entry.owner.userProtected !== true,
    ).length
    prefix = '发现 ' + (assessable > 0 ? assessable : memberCount) + ' 个同类' + domainLabel + '插件功能重合，'
  }
  if (redundantCount > 0) return prefix + '保留主将后预计每轮可省 ' + tokens + ' Token。'
  return prefix + '暂未发现可安全休眠的冗余插件，请人工核对。'
}

/** @param {object} owner @param {{ type: string, owner?: object }} primary @param {object[]} entries @param {string} [mode] */
function defaultPeerFor(owner, primary, entries, mode) {
  if (mode === 'native') {
    if (
      primary.type === 'owner' &&
      primary.owner.key !== owner.key &&
      primary.owner.kind === 'plugin'
    ) {
      return primary.owner
    }
    return null
  }
  if (primary.type === 'owner' && primary.owner.key !== owner.key) return primary.owner
  for (const entry of entries) {
    if (entry.owner.key !== owner.key) return entry.owner
  }
  return null
}

/** @param {string} kind @param {object} owner @param {string} domainId @param {object | null} peerOwner @param {string | undefined} overlapKey */
function buildOverlapId(kind, owner, domainId, peerOwner, overlapKey) {
  if (kind === 'native-overlap') return 'native:' + owner.entryId + ':' + domainId
  if (kind === 'tool-conflict') {
    return 'tool-conflict:' + owner.entryId + ':' + (overlapKey ?? domainId)
  }
  if (peerOwner !== null && peerOwner !== undefined) {
    return 'peer:' + owner.entryId + ':' + peerOwner.entryId + ':' + (overlapKey ?? domainId)
  }
  return 'peer:' + owner.entryId + ':' + (overlapKey ?? domainId)
}

/* ------------------------------------------------------------------------- *
 * Native capability state detection
 * ------------------------------------------------------------------------- */

/** @param {object} plugin @param {string[]} phrases */
function identifierHits(plugin, phrases) {
  const identifiers = [plugin.entryId, plugin.name]
  const idText = normalizeIdentifierText(identifiers.join(' '))
  for (const phrase of phrases) {
    if (idText.includes(' ' + phrase + ' ')) return true
  }
  for (const tool of plugin.tools) {
    const toolText = normalizeIdentifierText(tool.name)
    for (const phrase of phrases) {
      if (toolText.includes(' ' + phrase + ' ')) return true
    }
  }
  return false
}

/** @param {object} plugin @param {string} domainId */
function officialProviderMatches(domainId, plugin) {
  if (plugin.enabled !== true || !isOfficialPlugin(plugin)) return false
  switch (domainId) {
    case 'computer-use':
      return identifierHits(plugin, ['cua', 'computer use', 'computeruse'])
    case 'web-search-fetch':
      return identifierHits(plugin, ['tool web', 'web search', 'web fetch', 'websearch'])
    case 'vision-doc-ocr':
      return identifierHits(plugin, [
        'vision',
        'ocr',
        'multimodal',
        'image understanding',
        'speech to text',
        'text to speech',
        'read aloud',
        'sensevoice',
      ])
    case 'document-parse':
      return identifierHits(plugin, [
        'document parse',
        'pdf parse',
        'document parser',
        'file parse',
        'doc parse',
        'tool document',
        'office kit',
        'skill office',
      ])
    case 'scheduled-tasks':
      return identifierHits(plugin, ['tool schedule', 'dsh schedule', 'schedule create', 'schedule list', 'schedule edit', 'schedule view'])
    case 'browser-automation':
      // Bare 'browser' is not automation: the desktop-only ui-sidebar-browser
      // panel has no tools and must not count as an enabled CUA provider.
      return identifierHits(plugin, ['browser automation', 'browser use', 'cua', 'computer use', 'computeruse', 'playwright'])
    case 'agent-orchestration':
      return identifierHits(plugin, ['todo', 'tool todo', 'plan mode', 'subagent', 'agent team', 'goal'])
    case 'context-compaction':
      return identifierHits(plugin, ['compaction', 'compact context', 'context compaction'])
    case 'plugin-marketplace':
      return identifierHits(plugin, ['plugin market', 'plugin marketplace', 'plugin market bundle'])
    case 'code-review':
      return identifierHits(plugin, ['auto review', 'code review'])
    case 'git-vcs':
      return identifierHits(plugin, ['forge github', 'forge gitlab', 'experimental forge', 'tool worktree', 'dsh forge'])
    default:
      return false
  }
}

/**
 * A CUA switch row stays loaded and enabled even when ui-cua.config.enabled is
 * false, but it is not an effective official provider then. Such rows must not
 * enter any layer (domain text matching, provider injection or native target).
 * @param {object} plugin
 * @param {boolean | null} cuaEnabled
 * @returns {boolean}
 */
function isSwitchedOffCuaOfficial(plugin, cuaEnabled) {
  if (cuaEnabled !== false || plugin.enabled !== true || !isOfficialPlugin(plugin)) return false
  return officialProviderMatches('computer-use', plugin) || officialProviderMatches('browser-automation', plugin)
}

/** @param {unknown} runtimeVersion @returns {boolean} */
function runtimeAtLeast03(runtimeVersion) {
  const text = textOf(runtimeVersion)
  if (text === '') return false
  const dot = text.indexOf('.')
  if (dot <= 0) return false
  let majorText = text.slice(0, dot)
  let minorText = text.slice(dot + 1)
  for (const separator of ['-', '+', '.']) {
    const at = minorText.indexOf(separator)
    if (at >= 0) minorText = minorText.slice(0, at)
  }
  for (const separator of ['-', '+']) {
    const at = majorText.indexOf(separator)
    if (at >= 0) majorText = majorText.slice(0, at)
  }
  if (!isAllDigits(majorText) || !isAllDigits(minorText)) return false
  const major = Number(majorText)
  const minor = Number(minorText)
  return major > 0 || (major === 0 && minor >= 3)
}

/**
 * Build the honest native target object for one domain.
 * @param {object} domain
 * @param {{ officialPlugins: object[], unattributedTools: object[], runtimeVersion: string, cuaEnabled?: boolean | null }} context
 */
function buildNativeTarget(domain, context) {
  const native = domain.native
  if (!native) return null
  // ui-cua.config.enabled=false keeps the ui-cua row loaded. That explicit
  // switch evidence wins over name-based provider matching for CUA domains.
  const cuaSwitchedOff = context.cuaEnabled === false
  if (domain.id === 'computer-use') {
    const provider = cuaSwitchedOff ? undefined : context.officialPlugins.find((plugin) => officialProviderMatches(domain.id, plugin))
    let enabledInHost = !cuaSwitchedOff && provider !== undefined
    if (!enabledInHost && !cuaSwitchedOff) {
      for (const tool of context.unattributedTools) {
        const toolText = normalizeIdentifierText(textOf(tool.name))
        if (toolText.includes(' cua ') || toolText.includes(' computer use ') || toolText.includes(' computeruse ')) {
          enabledInHost = true
          break
        }
      }
    }
    return {
      provider: native.provider,
      label: native.label,
      enabledInHost,
      note: enabledInHost ? null : 'DSH 已内置，当前未开启，开启后可替代',
    }
  }
  if (domain.id === 'browser-automation') {
    const provider = cuaSwitchedOff ? undefined : context.officialPlugins.find((plugin) => officialProviderMatches('browser-automation', plugin))
    let enabledInHost = !cuaSwitchedOff && provider !== undefined
    if (!enabledInHost && !cuaSwitchedOff) {
      for (const tool of context.unattributedTools) {
        const toolText = normalizeIdentifierText(textOf(tool.name))
        if (toolText.includes(' cua ') || toolText.includes(' computer use ') || toolText.includes(' computeruse ')) {
          enabledInHost = true
          break
        }
      }
    }
    return {
      provider: native.provider,
      label: native.label,
      enabledInHost,
      note: enabledInHost ? null : 'DSH 已内置 Computer Use，当前未开启，开启后可替代',
    }
  }
  if (domain.id === 'scheduled-tasks') {
    const provider = context.officialPlugins.find((plugin) => officialProviderMatches(domain.id, plugin))
    let enabledInHost = provider !== undefined
    if (!enabledInHost) {
      for (const tool of context.unattributedTools) {
        const toolText = normalizeIdentifierText(textOf(tool.name))
        if (
          toolText.includes(' schedule create ') ||
          toolText.includes(' schedule list ') ||
          toolText.includes(' schedule edit ') ||
          toolText.includes(' schedule view ')
        ) {
          enabledInHost = true
          break
        }
      }
    }
    return {
      provider: native.provider,
      label: native.label,
      enabledInHost,
      note: enabledInHost ? null : 'DSH 0.4+ 已内置定时任务，当前未开启，开启后可替代',
    }
  }
  if (domain.id === 'agent-orchestration') {
    const provider = context.officialPlugins.find((plugin) => officialProviderMatches(domain.id, plugin))
    let enabledInHost = provider !== undefined
    if (!enabledInHost) {
      for (const tool of context.unattributedTools) {
        const toolText = normalizeIdentifierText(textOf(tool.name))
        if (
          toolText.includes(' todo ') ||
          toolText.includes(' todo write ') ||
          toolText.includes(' plan mode ') ||
          toolText.includes(' goal ') ||
          toolText.includes(' create goal ') ||
          toolText.includes(' update goal ') ||
          toolText.includes(' subagent ') ||
          toolText.includes(' spawn agent ') ||
          toolText.includes(' agent team ')
        ) {
          enabledInHost = true
          break
        }
      }
    }
    return {
      provider: native.provider,
      label: native.label,
      enabledInHost,
      note: enabledInHost ? null : 'DSH 已内置，当前未开启，开启后可替代',
    }
  }
  return {
    provider: native.provider,
    label: native.label,
    enabledInHost: true,
    note: null,
  }
}

/* ------------------------------------------------------------------------- *
 * Public engine
 * ------------------------------------------------------------------------- */

/**
 * Analyze functional overlaps and conflicts for one report.
 *
 * @param {{
 *   plugins?: unknown,
 *   globalTools?: unknown,
 *   unattributedTools?: unknown,
 *   runtimeVersion?: unknown,
 *   cuaEnabled?: boolean | null,
 * }} [input]
 * @returns {{
 *   groups: object[],
 *   overlapsByEntryId: Map<string, object[]>,
 *   summary: {
 *     overlapPluginCount: number,
 *     overlapGroupCount: number,
 *     toolConflictCount: number,
 *     nativeOverlapCount: number,
 *     peerOverlapCount: number,
 *     overlapReducibleTokens: number,
 *   },
 * }}
 */
export function analyzeOverlaps(input = {}) {
  const options = isRecord(input) ? input : {}
  const rawPlugins = Array.isArray(options.plugins) ? options.plugins : []
  const rawUnattributed = Array.isArray(options.unattributedTools) ? options.unattributedTools : []
  const runtimeVersion = textOf(options.runtimeVersion)
  // null/undefined = no switch evidence (legacy hosts): keep the old name-based
  // provider inference. false = ui-cua.config.enabled is explicitly off.
  const cuaEnabled = options.cuaEnabled === true ? true : options.cuaEnabled === false ? false : null

  const plugins = []
  const pluginByEntryId = new Map()
  const ownerByEntryId = new Map()
  const overlapsByEntryId = new Map()
  for (const raw of rawPlugins) {
    if (!isRecord(raw)) continue
    const entryId = textOf(raw.entryId) || textOf(raw.id) || textOf(raw.name)
    if (entryId === '' || pluginByEntryId.has(entryId)) continue
    const plugin = normalizePluginInput(raw, entryId)
    plugins.push(plugin)
    pluginByEntryId.set(entryId, plugin)
    ownerByEntryId.set(entryId, makePluginOwner(plugin))
    overlapsByEntryId.set(entryId, [])
  }
  const globalToolMap = buildGlobalToolMap(options.globalTools, plugins)
  const enabledOwnerIds = new Set()
  for (const plugin of plugins) {
    if (plugin.enabled !== true || plugin.configuredEnabled === false) continue
    enabledOwnerIds.add(plugin.entryId)
    enabledOwnerIds.add(plugin.name)
  }
  const state = { overlapsByEntryId, pluginByEntryId, globalToolMap, enabledOwnerIds }
  const groups = []

  /* ---------------- Layer 1: capability domains ---------------- */
  const enabledPlugins = plugins.filter(
    (plugin) => plugin.enabled === true && !isSwitchedOffCuaOfficial(plugin, cuaEnabled),
  )
  const profileByEntryId = new Map()
  for (const plugin of enabledPlugins) {
    profileByEntryId.set(plugin.entryId, buildProfile(plugin))
  }
  const domainMatches = new Map(DOMAINS.map((domain) => [domain.id, new Map()]))
  const matchedDomainsByEntry = new Map()
  const baseDomainCountByEntry = new Map()
  const baseDomainCountOf = (entryId, profile) => {
    if (baseDomainCountByEntry.has(entryId)) return baseDomainCountByEntry.get(entryId)
    const baseProfile = {
      functional: profile.baseFunctional,
      paramKeys: profile.paramKeys,
      toolNames: profile.toolNames,
    }
    let count = 0
    for (const otherDomain of DOMAINS) {
      if (otherDomain.kind === 'native' && !profile.hasTools) continue
      if (!profile.hasTools && !profile.hasSkills && !MANIFEST_ONLY_DOMAINS.has(otherDomain.id)) continue
      if (matchDomain(otherDomain, baseProfile) !== null) {
        count += 1
        if (count >= 2) break
      }
    }
    baseDomainCountByEntry.set(entryId, count)
    return count
  }
  const addMatchedDomain = (entryId, domainId) => {
    let set = matchedDomainsByEntry.get(entryId)
    if (set === undefined) {
      set = new Set()
      matchedDomainsByEntry.set(entryId, set)
    }
    set.add(domainId)
  }
  for (const plugin of enabledPlugins) {
    const profile = profileByEntryId.get(plugin.entryId)
    for (const domain of DOMAINS) {
      if (domain.kind === 'native' && !profile.hasTools) continue
      if (
        !profile.hasTools &&
        !profile.hasSkills &&
        !MANIFEST_ONLY_DOMAINS.has(domain.id)
      ) {
        continue
      }
      const matched = matchDomain(domain, profile)
      if (matched === null) continue
      // A broad multi-skill toolkit must not be marked redundant just because
      // one or two of its many skills touch a vertical domain while its own
      // package description/keywords do not. Downgrade the verdict to review
      // and never let it enter redundantEntryIds.
      let guardNoRedundant = false
      if (profile.skillCount >= 6 && Array.isArray(profile.skillProfiles) && profile.skillProfiles.length > 0) {
        const baseMatch = matchDomain(domain, {
          functional: profile.baseFunctional,
          paramKeys: profile.paramKeys,
          toolNames: profile.toolNames,
        })
        const baseDoesNotFrontDomain = baseMatch === null || baseDomainCountOf(plugin.entryId, profile) >= 2
        if (baseDoesNotFrontDomain) {
          let touchedSkills = 0
          for (const skillFunctional of profile.skillProfiles) {
            const skillMatch = matchDomain(domain, {
              functional: skillFunctional,
              paramKeys: EMPTY_PARAM_KEYS,
              toolNames: EMPTY_TOOL_NAMES,
            })
            if (skillMatch === null) continue
            touchedSkills += 1
            if (touchedSkills > 2) break
          }
          if (touchedSkills > 0 && touchedSkills <= 2 && touchedSkills * 2 < profile.skillCount) {
            guardNoRedundant = true
          }
        }
      }
      domainMatches.get(domain.id).set(plugin.entryId, {
        plugin,
        features: matched.features,
        labels: matched.labels,
        guardNoRedundant,
      })
      addMatchedDomain(plugin.entryId, domain.id)
    }
  }

  const officialPlugins = enabledPlugins.filter((plugin) => isOfficialPlugin(plugin))
  const nativeContext = { officialPlugins, unattributedTools: rawUnattributed, runtimeVersion, cuaEnabled }
  for (const domain of DOMAINS) {
    const matches = domainMatches.get(domain.id)
    if (
      domain.kind === 'native' ||
      domain.id === 'plugin-marketplace' ||
      domain.id === 'code-review' ||
      domain.id === 'git-vcs'
    ) {
      for (const provider of officialPlugins) {
        if (!officialProviderMatches(domain.id, provider)) continue
        // A switched-off Computer Use has no native provider coverage, even
        // though the ui-cua switch row stays loaded and still has a cua name.
        if (cuaEnabled === false && (domain.id === 'computer-use' || domain.id === 'browser-automation')) continue
        if (matches.has(provider.entryId)) continue
        matches.set(provider.entryId, {
          plugin: provider,
          features: ['官方原生能力', domain.label],
          labels: ['官方原生能力'],
        })
        addMatchedDomain(provider.entryId, domain.id)
      }
    }
  }

  for (const domain of DOMAINS) {
    const matches = domainMatches.get(domain.id)
    if (matches.size === 0) continue
    const nativeTarget = domain.kind === 'native' ? buildNativeTarget(domain, nativeContext) : null
    const rawEntries = []
    for (const match of matches.values()) {
      const owner = ownerByEntryId.get(match.plugin.entryId)
      if (owner === undefined || owner.enabled !== true) continue
      rawEntries.push({
        owner,
        matchedFeatures: match.features,
        ...(match.guardNoRedundant === true ? { guardNoRedundant: true } : {}),
      })
    }
    if (rawEntries.length === 0) continue
    // Direct dependency base+extension pairs never report against each other:
    // drop any owner that appears in another matched owner's `dependents`.
    const rawOwners = rawEntries.map((entry) => entry.owner)
    const dependencyDependentKeys = new Set()
    for (const base of rawOwners) {
      for (const other of rawOwners) {
        if (other === base) continue
        if (base.dependentIds.has(other.entryId) || base.dependentIds.has(other.name)) {
          dependencyDependentKeys.add(other.key)
        }
      }
    }
    const entries = rawEntries.filter((entry) => !dependencyDependentKeys.has(entry.owner.key))
    if (entries.length === 0) continue
    // Official plugins matching alone (whether native or multi-package peer
    // capabilities such as forge-github + forge-gitlab) never report internal
    // redundancy against each other.
    if (entries.every((entry) => entry.owner.official === true)) continue
    if (domain.kind !== 'native' && entries.length < 2) continue
    const virtualPrimary =
      domain.kind === 'native' && nativeTarget !== null && nativeTarget.enabledInHost === true
        ? { entryId: 'native:' + domain.id, label: nativeTarget.label + '（官方原生）' }
        : null
    const group = finalizeGroup(
      {
        id: 'group:domain:' + domain.id,
        kind: domain.kind === 'native' ? 'native-overlap' : 'peer-overlap',
        domainId: domain.id,
        domainLabel: domain.label,
        entries,
        title: (memberCount) => domain.label + ' · 功能重合（' + memberCount + ' 个）',
        matchedFeatures: [],
        keepWhen: domain.keepWhen,
        nativeTarget,
        virtualPrimary,
        peerMode: domain.kind === 'native' ? 'native' : 'peer',
        overlapTitle: domain.title,
        overlapKey: domain.id,
        reasonFor: (owner, member) => {
          const shown = member.matchedFeatures.slice(0, 4).join('、')
          if (domain.kind === 'native') {
            const target = nativeTarget
            const status =
              target !== null && target.enabledInHost === true
                ? ''
                : '（当前未开启：' + (target !== null && target.note !== null ? target.note : '') + '）'
            return '功能介绍与工具说明命中「' + shown + '」，' + domain.reason + status
          }
          return '功能介绍与工具说明命中「' + shown + '」，' + domain.reason
        },
        summarize: ({ memberCount, redundantCount, reducibleTokens, entries: groupEntries }) => {
          const assessable = groupEntries.filter(
            (entry) =>
              entry.owner.kind === 'plugin' &&
              entry.owner.protected !== true &&
              entry.owner.userProtected !== true,
          ).length
          const count = assessable > 0 ? assessable : memberCount
          const prefix =
            domain.kind === 'native'
              ? '发现 ' + count + ' 个可评估插件与原生' + domain.label + '能力重合，'
              : '发现 ' + count + ' 个同类' + domain.label + '插件功能重合，'
          if (redundantCount > 0) return prefix + '保留主将后预计每轮可省 ' + reducibleTokens + ' Token。'
          return prefix + '暂未发现可安全休眠的冗余插件，请人工核对。'
        },
      },
      state,
    )
    if (group !== null) groups.push(group)
  }

  /* ---------------- Layer 2: functional IDF cosine ---------------- */
  const docs = []
  for (const plugin of enabledPlugins) {
    if (plugin.protected === true || plugin.userProtected === true) continue
    if (plugin.canToggle !== true) continue
    const profile = profileByEntryId.get(plugin.entryId)
    if (profile === undefined) continue
    if (isHostUiSkinProfile(profile) && profile.hasTools !== true) continue
    const tokens = tokenizeProfile(profile)
    if (tokens.size === 0) continue
    let hasConceptToken = false
    for (const token of tokens.keys()) {
      if (token.startsWith('__concept_')) {
        hasConceptToken = true
        break
      }
    }
    if (!profile.hasTools) {
      if (profile.hasClientPanel === true) continue
      if (isUiSkinProfile(profile) && profile.hasSkills !== true) continue
      if (profile.hasSkills !== true && !hasExplicitFunctionalText(profile) && !hasConceptToken) continue
    }
    if (!profile.hasTools && profile.hasSkills !== true && tokens.size < 2 && !hasConceptToken) continue
    docs.push({ plugin, profile, tokens, norm: 0 })
  }
  if (docs.length >= 2) {
    const docCount = docs.length
    const postings = new Map()
    for (let docIndex = 0; docIndex < docCount; docIndex += 1) {
      const doc = docs[docIndex]
      for (const [token, base] of doc.tokens) {
        let list = postings.get(token)
        if (list === undefined) {
          list = []
          postings.set(token, list)
        }
        list.push({ docIndex, base })
      }
    }
    const highDfLimit = docCount <= 4 ? docCount : Math.max(2, Math.ceil(0.5 * docCount))
    // Keep one effective weight per token for BOTH the norm and the dot
    // product. High-DF tokens used to be dropped from pair matching while
    // still contributing to doc.norm, so a tight cluster larger than half the
    // document set (e.g. 4 similar plugins + 1 unrelated plugin) lost all its
    // shared features from the numerator and its similarity collapsed to 0.
    // Dampen high-DF tokens instead of dropping them: uniform scaling keeps
    // identical/large clusters intact while down-weighting generic boilerplate
    // shared by unrelated plugins.
    const weightByToken = new Map()
    for (const [token, list] of postings) {
      let idf = Math.log((docCount + 1) / (list.length + 1)) + 1
      if (list.length > highDfLimit) {
        const ratio = highDfLimit / list.length
        idf *= ratio * ratio
      }
      weightByToken.set(token, idf)
    }
    for (const doc of docs) {
      let normSquared = 0
      for (const [token, base] of doc.tokens) {
        const weight = base * weightByToken.get(token)
        normSquared += weight * weight
      }
      doc.norm = Math.sqrt(normSquared)
    }
    // Visit discriminative (rare) tokens first so common tokens cannot exhaust
    // the deterministic pair/operation budget before real features are scored.
    const postingEntries = [...postings.entries()].sort((left, right) => {
      if (left[1].length !== right[1].length) return left[1].length - right[1].length
      return compareStrings(left[0], right[0])
    })
    const pairs = new Map()
    let operations = 0
    let capped = false
    for (const [token, list] of postingEntries) {
      if (capped) break
      if (list.length < 2) continue
      const idf = weightByToken.get(token)
      const highDiscriminative = token.length >= 2
      for (let leftIndex = 0; leftIndex < list.length && !capped; leftIndex += 1) {
        const left = list[leftIndex]
        const leftWeight = left.base * idf
        for (let rightIndex = leftIndex + 1; rightIndex < list.length; rightIndex += 1) {
          operations += 1
          if (operations > MAX_PAIR_OPERATIONS) {
            capped = true
            break
          }
          const right = list[rightIndex]
          const first = left.docIndex < right.docIndex ? left.docIndex : right.docIndex
          const second = left.docIndex < right.docIndex ? right.docIndex : left.docIndex
          const key = first + ':' + second
          let pair = pairs.get(key)
          if (pair === undefined) {
            if (pairs.size >= MAX_CANDIDATE_PAIRS) {
              capped = true
              break
            }
            pair = { a: first, b: second, dot: 0, sharedHigh: 0, hasConcept: false, features: [] }
            pairs.set(key, pair)
          }
          const contribution = leftWeight * (right.base * idf)
          pair.dot += contribution
          if (highDiscriminative) {
            pair.sharedHigh += 1
            if (token.startsWith('__concept_')) pair.hasConcept = true
            if (pair.features.length < 12) {
              pair.features.push({ token, weight: contribution })
            }
          }
        }
      }
    }
    for (const pair of pairs.values()) {
      const docA = docs[pair.a]
      const docB = docs[pair.b]
      if (docA.norm === 0 || docB.norm === 0) continue
      const similarity = pair.dot / (docA.norm * docB.norm)
      if (similarity < SIMILARITY_THRESHOLD) continue
      if (pair.sharedHigh < MIN_SHARED_FEATURES && pair.hasConcept !== true) continue
      const pluginA = docA.plugin
      const pluginB = docB.plugin
      if (pluginA.entryId === pluginB.entryId) continue
      if (ownersDependent(ownerByEntryId.get(pluginA.entryId), ownerByEntryId.get(pluginB.entryId))) continue
      const domainsA = matchedDomainsByEntry.get(pluginA.entryId)
      const domainsB = matchedDomainsByEntry.get(pluginB.entryId)
      if (domainsA !== undefined && domainsB !== undefined) {
        let sharedDomain = false
        for (const domainId of domainsA) {
          if (domainsB.has(domainId)) {
            sharedDomain = true
            break
          }
        }
        if (sharedDomain) continue
      }
      const sharedFeatures = pair.features
        .slice()
        .sort((left, right) => {
          if (left.weight !== right.weight) return right.weight - left.weight
          return compareStrings(left.token, right.token)
        })
        .slice(0, MAX_SIMILARITY_FEATURES)
        .map((feature) => displayToken(feature.token))
      const uniqueFeatures = []
      for (const feature of sharedFeatures) {
        if (!uniqueFeatures.includes(feature)) uniqueFeatures.push(feature)
      }
      const orderedIds = [pluginA.entryId, pluginB.entryId].sort(compareStrings)
      const groupId = 'group:similarity:' + orderedIds[0] + ':' + orderedIds[1]
      const entries = [
        {
          owner: ownerByEntryId.get(pluginA.entryId),
          matchedFeatures: uniqueFeatures.length > 0 ? uniqueFeatures : ['功能介绍相似'],
        },
        {
          owner: ownerByEntryId.get(pluginB.entryId),
          matchedFeatures: uniqueFeatures.length > 0 ? uniqueFeatures : ['功能介绍相似'],
        },
      ]
      const group = finalizeGroup(
        {
          id: groupId,
          kind: 'peer-overlap',
          domainId: 'peer-similarity',
          domainLabel: '跨插件功能相似',
          entries,
          title: (memberCount) =>
            (uniqueFeatures[0] !== undefined ? uniqueFeatures[0] : '功能相似') +
            ' · 功能介绍重合（' +
            memberCount +
            ' 个）',
          matchedFeatures: uniqueFeatures,
          keepWhen: '若两个插件分别服务于不同数据源或工作流，可保留；若功能确实重复，建议只保留主将。',
          nativeTarget: null,
          peerMode: 'peer',
          overlapTitle: '与同类插件功能介绍重合',
          overlapKey: 'similarity-' + orderedIds[0] + '-' + orderedIds[1],
          reasonFor: () => {
            const shown = uniqueFeatures.slice(0, 4).join('、')
            const percent = Math.round(similarity * 100)
            return '功能介绍余弦相似度 ' + percent + '%，共同命中功能特征「' + shown + '」，属于跨插件功能重合。'
          },
        },
        state,
      )
      if (group !== null) groups.push(group)
    }
  }

  /* ---------------- Layer 3: tool-name hard conflicts ---------------- */
  const buckets = new Map()
  const addOccurrence = (rawName, owner, confidence) => {
    const normalized = normalizeToolName(rawName)
    if (normalized === '') return
    let bucket = buckets.get(normalized)
    if (bucket === undefined) {
      bucket = new Map()
      buckets.set(normalized, bucket)
    }
    let ownerEntry = bucket.get(owner.key)
    if (ownerEntry === undefined) {
      ownerEntry = { owner, occurrences: [] }
      bucket.set(owner.key, ownerEntry)
    }
    ownerEntry.occurrences.push({ rawName, confidence })
  }
  for (const plugin of enabledPlugins) {
    const owner = ownerByEntryId.get(plugin.entryId)
    for (const tool of plugin.tools) {
      addOccurrence(tool.name, owner, tool.attributionConfidence === 'heuristic' ? 'heuristic' : 'exact')
    }
  }
  const unattributedOwners = new Map()
  for (const row of rawUnattributed) {
    if (!isRecord(row)) continue
    const rawName = boundText(row.name, MAX_TOOL_NAME_CHARS)
    if (rawName === '') continue
    const owner = makeUnattributedOwner(row)
    unattributedOwners.set(owner.key, owner)
    addOccurrence(rawName, owner, 'exact')
  }
  const componentCounterByKey = new Map()
  for (const [normalized, bucket] of buckets) {
    if (bucket.size < 2) continue
    if (normalized.length < 3) continue
    if (GENERIC_TOOL_VERBS.has(normalized)) continue
    const ownerEntries = [...bucket.values()]
    if (ownerEntries.length < 2) continue
    const parent = new Map()
    const findRoot = (key) => {
      let root = key
      while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)
      let cursor = key
      while (parent.has(cursor) && parent.get(cursor) !== cursor && cursor !== root) {
        const next = parent.get(cursor)
        parent.set(cursor, root)
        cursor = next
      }
      return root
    }
    const union = (leftKey, rightKey) => {
      if (!parent.has(leftKey)) parent.set(leftKey, leftKey)
      if (!parent.has(rightKey)) parent.set(rightKey, rightKey)
      const leftRoot = findRoot(leftKey)
      const rightRoot = findRoot(rightKey)
      if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot)
    }
    const validEdges = []
    const recordEdge = (leftKey, rightKey, rawNames) => {
      union(leftKey, rightKey)
      validEdges.push({ leftKey, rightKey, rawNames: [...rawNames] })
    }
    for (let leftIndex = 0; leftIndex < ownerEntries.length; leftIndex += 1) {
      const left = ownerEntries[leftIndex]
      for (let rightIndex = leftIndex + 1; rightIndex < ownerEntries.length; rightIndex += 1) {
        const right = ownerEntries[rightIndex]
        if (left.owner.entryId === right.owner.entryId) continue
        if (ownersDependent(left.owner, right.owner)) continue
        let exactValid = false
        let normalizedValid = false
        const edgeTools = new Set()
        for (const leftOccurrence of left.occurrences) {
          for (const rightOccurrence of right.occurrences) {
            if (leftOccurrence.rawName === rightOccurrence.rawName) {
              if (leftOccurrence.confidence !== 'heuristic' && rightOccurrence.confidence !== 'heuristic') {
                exactValid = true
                edgeTools.add(leftOccurrence.rawName)
              }
              continue
            }
            // Two purely heuristic guesses must not trigger a runtime hard conflict.
            if (leftOccurrence.confidence === 'heuristic' && rightOccurrence.confidence === 'heuristic') {
              continue
            }
            normalizedValid = true
            edgeTools.add(leftOccurrence.rawName)
            edgeTools.add(rightOccurrence.rawName)
          }
        }
        if (!exactValid && !normalizedValid) continue
        recordEdge(left.owner.key, right.owner.key, edgeTools)
      }
    }
    const components = new Map()
    for (const entry of ownerEntries) {
      if (!parent.has(entry.owner.key)) continue
      const root = findRoot(entry.owner.key)
      let list = components.get(root)
      if (list === undefined) {
        list = []
        components.set(root, list)
      }
      list.push(entry)
    }
    for (const component of components.values()) {
      if (component.length < 2) continue
      const componentKeys = new Set(component.map((entry) => entry.owner.key))
      const edgeTools = new Set()
      for (const edge of validEdges) {
        if (componentKeys.has(edge.leftKey) && componentKeys.has(edge.rightKey)) {
          for (const rawName of edge.rawNames) edgeTools.add(rawName)
        }
      }
      const conflictingTools = [...edgeTools].sort(compareStrings)
      const memberFeatures = []
      for (const rawName of conflictingTools) {
        if (memberFeatures.length >= MAX_MEMBER_FEATURES) break
        if (!memberFeatures.includes(rawName)) memberFeatures.push(rawName)
      }
      if (memberFeatures.length < MAX_MEMBER_FEATURES && conflictingTools.length > 1) {
        memberFeatures.push('归一化名 ' + normalized)
      }
      const groupFeatureList = []
      for (const rawName of conflictingTools) {
        if (groupFeatureList.length >= MAX_GROUP_FEATURES) break
        if (!groupFeatureList.includes(rawName)) groupFeatureList.push(rawName)
      }
      if (groupFeatureList.length < MAX_GROUP_FEATURES && conflictingTools.length > 1) {
        groupFeatureList.push('归一化名 ' + normalized)
      }
      const isExact = conflictingTools.length === 1
      const titleName =
        conflictingTools.length <= 2
          ? conflictingTools.join(' / ')
          : conflictingTools.slice(0, 2).join(' / ') + ' 等'
      const groupIdBase = 'group:tool:' + normalized
      const count = componentCounterByKey.get(groupIdBase) ?? 0
      componentCounterByKey.set(groupIdBase, count + 1)
      const groupId = count === 0 ? groupIdBase : groupIdBase + ':' + (count + 1)
      const entries = component.map((entry) => ({ owner: entry.owner, matchedFeatures: memberFeatures }))
      const hasUnattributed = component.some((entry) => entry.owner.unattributed === true)
      const group = finalizeGroup(
        {
          id: groupId,
          kind: 'tool-conflict',
          domainId: 'tool-conflict',
          domainLabel: '工具名冲突',
          entries,
          title: (memberCount) => titleName + ' · 工具撞名冲突（' + memberCount + ' 个）',
          matchedFeatures: groupFeatureList,
          keepWhen: '若确认两个来源不会在运行时同时注册该工具名，可忽略；否则建议休眠其中一方以避免工具注册冲突。',
          nativeTarget: null,
          peerMode: 'peer',
          overlapTitle: '工具名注册冲突',
          overlapKey: normalized,
          conflictingTools,
          reasonFor: (owner, member) => {
            const names = member.matchedFeatures.slice(0, 4).join('、')
            const origin = hasUnattributed ? '撞名来源包含未归因的 MCP / 动态注册工具；' : ''
            const head = isExact ? '多个来源注册了完全相同的工具名' : '工具名归一化后相同'
            return head + '（' + names + '）；' + origin + '休眠非主将可避免运行时工具注册冲突。'
          },
          summarize: ({ memberCount, redundantCount, reducibleTokens }) => {
            const prefix = '发现 ' + memberCount + ' 个来源注册了同名工具 ' + titleName + '，'
            if (redundantCount > 0) return prefix + '保留主将后预计每轮可省 ' + reducibleTokens + ' Token。'
            return prefix + '暂未发现可安全休眠的冗余插件，请手动核对来源。'
          },
        },
        state,
      )
      if (group !== null) groups.push(group)
    }
  }

  /* ---------------- Finalize, sort, summarize ---------------- */
  const sortBySeverityKindId = (left, right) => {
    const severityCompare = (SEVERITY_ORDER[left.severity] ?? 9) - (SEVERITY_ORDER[right.severity] ?? 9)
    if (severityCompare !== 0) return severityCompare
    const kindCompare = (KIND_ORDER[left.kind] ?? 9) - (KIND_ORDER[right.kind] ?? 9)
    if (kindCompare !== 0) return kindCompare
    return compareStrings(left.id, right.id)
  }
  groups.sort(sortBySeverityKindId)
  for (const list of overlapsByEntryId.values()) {
    list.sort(sortBySeverityKindId)
  }

  let overlapPluginCount = 0
  for (const plugin of plugins) {
    if (plugin.enabled !== true || plugin.protected === true || plugin.userProtected === true) continue
    const list = overlapsByEntryId.get(plugin.entryId)
    if (list !== undefined && list.length > 0) overlapPluginCount += 1
  }
  const summary = {
    overlapPluginCount,
    overlapGroupCount: groups.length,
    toolConflictCount: groups.filter((group) => group.kind === 'tool-conflict').length,
    nativeOverlapCount: groups.filter((group) => group.kind === 'native-overlap').length,
    peerOverlapCount: groups.filter((group) => group.kind === 'peer-overlap').length,
    overlapReducibleTokens: 0,
  }
  // Cross-group summary must not promise savings for an entry that another
  // group keeps as its primary: the user keeps that plugin awake for the
  // other group, so it is not actually sleepable. Exclude every primary id.
  const primaryEntryIds = new Set()
  for (const group of groups) {
    if (typeof group.primaryEntryId === 'string' && group.primaryEntryId !== '') {
      primaryEntryIds.add(group.primaryEntryId)
    }
  }
  const allRedundantEntryIds = new Set()
  for (const group of groups) {
    for (const entryId of group.redundantEntryIds) {
      if (primaryEntryIds.has(entryId)) continue
      allRedundantEntryIds.add(entryId)
    }
  }
  const allReducible = reducibleFor([...allRedundantEntryIds], pluginByEntryId, globalToolMap)
  summary.overlapReducibleTokens = allReducible.tokens
  summary.overlapReducibleSkillTokens = allReducible.skillTokens
  return { groups, overlapsByEntryId, summary }
}
