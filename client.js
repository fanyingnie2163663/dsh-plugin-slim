/*
 * 轻装 · Plugin Slim — DSH browser panel.
 * Plain ES2020, no build step, no JSX and no third-party UI runtime.
 */
(function () {
  'use strict'

  var PANEL_ID = 'plugin-slim'
  var STYLE_MARKER = 'data-plugin-slim-style'
  var API_BASE = 'api/plugin-slim/'
  var REPO_URL = 'https://github.com/fanyingnie2163663/dsh-plugin-slim'
  var ISSUES_URL = REPO_URL + '/issues'
  var REPORT_STORAGE_KEY = 'plugin-slim:last-report:v1'
  var AUTO_QUICK_CHECK_KEY = 'plugin-slim:auto-quick-check:v1'
  var RUNTIME_VERSION_KEY = 'plugin-slim:last-runtime:v1'
  // 「先忽略」按问题指纹静默：key 与指纹格式都是跨版本契约，勿随意改动。
  var DISMISSED_ISSUES_KEY = 'plugin-slim:dismissed-issues:v1'
  // 「冲突与重合」分组静默：与诊断框忽略分开键名，两套忽略互不干扰。
  var DISMISSED_OVERLAPS_KEY = 'dsh-plugin-slim:dismissed-overlaps:v1'
  // 「冲突与重合」按需 Tab 的 id。
  var OVERLAP_FILTER_ID = 'overlaps'
  // 分享体检单里统一使用的本地路径占位符：短、醒目、绝不会与真实路径混淆。
  var SHAREABLE_PATH_TOKEN = '<local-path>'
  var QUICK_CHECK_DELAY_MS = 1200
  // ===== Track B · 顶栏「求个 Star」实时 GitHub Star 数（本地缓存 + 静默拉取） =====
  var GITHUB_STARS_STORAGE_KEY = 'plugin-slim:gh-stars:v1'
  var GITHUB_STARS_TTL_MS = 6 * 60 * 60 * 1000
  var GITHUB_STARS_DELAY_MS = 1600

  function isValidStarCount(count) {
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
  }

  function formatStarCount(count) {
    if (!isValidStarCount(count)) return ''
    var normalized = count === 0 ? 0 : count
    if (normalized < 1000) return String(normalized)
    if (normalized >= 999950) return (normalized / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
    return (normalized / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  }

  function formatExactStarCount(count) {
    if (!isValidStarCount(count)) return ''
    var normalized = count === 0 ? 0 : count
    try { return normalized.toLocaleString('en-US') } catch (_) { return String(normalized) }
  }

  function readGithubStarsCache(nowMs) {
    try {
      var store = typeof window !== 'undefined' && window ? window.localStorage : null
      if (!store || typeof store.getItem !== 'function') return null
      var raw = store.getItem(GITHUB_STARS_STORAGE_KEY)
      if (!raw) return null
      var parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return null
      if (!isValidStarCount(parsed.stars)) return null
      var fetchedAt = parsed.fetchedAt
      if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt)) return null
      var now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
      var age = now - fetchedAt
      return { stars: parsed.stars, fresh: age >= 0 && age < GITHUB_STARS_TTL_MS }
    } catch (_) { return null }
  }

  function writeGithubStarsCache(stars, fetchedAtMs) {
    try {
      if (!isValidStarCount(stars)) return
      var store = typeof window !== 'undefined' && window ? window.localStorage : null
      if (!store || typeof store.setItem !== 'function') return
      var fetchedAt = typeof fetchedAtMs === 'number' && Number.isFinite(fetchedAtMs) ? fetchedAtMs : Date.now()
      store.setItem(GITHUB_STARS_STORAGE_KEY, JSON.stringify({ stars: stars, fetchedAt: fetchedAt }))
    } catch (_) { /* 只读 / 禁用存储：静默忽略，绝不影响顶栏。 */ }
  }
  var SLOT_PANEL_LIST = 'sidebar.panellist'
  var SLOT_MAIN = 'main'
  // ===== M3-a Track B · 跨插件嵌入协议 v1.1（合体槽位 / 家族切换器 / Split-Flap 顶栏）=====
  var SLOT_SLIM_TABS = 'plugin-slim.tabs'
  var FAMILY_SCAN_MODE_KEY = 'plugin-slim:family-scan-mode:v1'
  var DETENT_POINTS = [[0, 0], [0.10, 0.16], [0.52, 0.80], [0.66, 0.895], [0.74, 0.925], [0.86, 1.03], [0.93, 0.995], [1, 1]]
  var FAMILY_STYLE_MARKER = 'data-plugin-slim-family-style'
  var detentTimingCache = ''

  function normalizeFamilyScanMode(value) {
    return value === 'both' ? 'both' : 'current'
  }

  function readFamilyScanMode() {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return 'current'
      return normalizeFamilyScanMode(localStorage.getItem(FAMILY_SCAN_MODE_KEY))
    } catch (_) { return 'current' }
  }

  function writeFamilyScanMode(mode) {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return
      localStorage.setItem(FAMILY_SCAN_MODE_KEY, normalizeFamilyScanMode(mode))
    } catch (_) { /* 只读宿主：忽略即可。 */ }
  }

  function detentAt(p) {
    var pts = DETENT_POINTS
    for (var i = 1; i < pts.length; i++) {
      if (p <= pts[i][0]) {
        var a = pts[i - 1]
        var b = pts[i]
        var span = b[0] - a[0]
        var t = span > 0 ? (p - a[0]) / span : 0
        return a[1] + (b[1] - a[1]) * t
      }
    }
    return 1
  }

  /** 生成 Detent Snap 顿挫曲线（默认 40 段 linear()），仅纯计算。 */
  function buildDetentLinearTiming(segments) {
    var n = typeof segments === 'number' && segments > 1 ? Math.floor(segments) : 40
    var out = []
    for (var i = 0; i <= n; i++) {
      var p = i / n
      out.push(detentAt(p).toFixed(4) + (i === 0 || i === n ? '' : ' ' + (p * 100).toFixed(1) + '%'))
    }
    return 'linear(' + out.join(',') + ')'
  }

  function familyDetentTiming() {
    if (!detentTimingCache) detentTimingCache = buildDetentLinearTiming(40)
    return detentTimingCache
  }

  /** 跨 Tab 跳转定位：精确 entryId → packageName → name（忽略大小写），再退到包名后缀/子串。 */
  function matchPluginByOwner(plugins, ownerPlugin) {
    var list = Array.isArray(plugins) ? plugins : []
    var target = typeof ownerPlugin === 'string' ? ownerPlugin.trim() : ''
    if (!target) return null
    var lower = target.toLowerCase()
    var fields = ['entryId', 'packageName', 'name']
    for (var f = 0; f < fields.length; f++) {
      for (var i = 0; i < list.length; i++) {
        var plugin = list[i]
        var value = plugin && typeof plugin[fields[f]] === 'string' ? plugin[fields[f]] : ''
        if (value && value.toLowerCase() === lower) return plugin
      }
    }
    for (var j = 0; j < list.length; j++) {
      var candidate = list[j]
      var pkg = candidate && typeof candidate.packageName === 'string' ? candidate.packageName.toLowerCase() : ''
      if (!pkg) continue
      // 只认 scope 后缀（…/name）与前缀段（name-…），禁止短包名反向 indexOf 误命中。
      if (pkg.length > lower.length && pkg.slice(-(lower.length + 1)) === '/' + lower) return candidate
      if (pkg.indexOf(lower + '-') === 0) return candidate
    }
    return null
  }

  /** 外部注入 Tab：过滤无效条目，按 order 升序 + id 稳定排序（纯函数）。 */
  function sortExternalTabs(entries) {
    var list = Array.isArray(entries) ? entries : []
    var mapped = []
    for (var i = 0; i < list.length; i++) {
      var entry = list[i]
      if (!entry || typeof entry !== 'object') continue
      var options = entry.options && typeof entry.options === 'object' ? entry.options : entry
      var id = typeof options.id === 'string' ? options.id : (typeof entry.id === 'string' ? entry.id : '')
      if (!id || id === 'plugins') continue
      var order = typeof options.order === 'number' && isFinite(options.order) ? options.order : 1000
      mapped.push({ id: id, order: order, raw: entry })
    }
    return mapped.sort(function (a, b) {
      return a.order !== b.order ? a.order - b.order : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    })
  }

  var RESERVED_SLOT_PROPS = ['renderSlot', 't', 'usePanelInfo', 'ctx', 'children', 'key', 'ref', 'className', 'style']
  /** ownerProps 统一 slim 前缀；一旦混入框架保留键立即抛错（对齐 DSH assertNoPropOverlap）。 */
  function buildFamilyTabOwnerProps(input) {
    var source = input && typeof input === 'object' ? input : {}
    var props = {
      slimEmbedded: source.slimEmbedded === true,
      slimHostVersion: typeof source.slimHostVersion === 'string' ? source.slimHostVersion : '',
      slimSwitchTab: typeof source.slimSwitchTab === 'function' ? source.slimSwitchTab : null,
      slimSetTopActions: typeof source.slimSetTopActions === 'function' ? source.slimSetTopActions : null,
      slimHostRevision: typeof source.slimHostRevision === 'number' ? source.slimHostRevision : 0,
      slimSyncScanToken: typeof source.slimSyncScanToken === 'number' ? source.slimSyncScanToken : 0,
      slimScanMode: normalizeFamilyScanMode(source.slimScanMode),
      slimRequestHostRefresh: typeof source.slimRequestHostRefresh === 'function' ? source.slimRequestHostRefresh : null,
    }
    var keys = Object.keys(props)
    for (var i = 0; i < keys.length; i++) {
      if (RESERVED_SLOT_PROPS.indexOf(keys[i]) !== -1) throw new Error('SlotAssemblyError: ownerProps key conflicts with framework prop: ' + keys[i])
    }
    return props
  }

  function readExternalTabEntries(slots) {
    if (!slots || typeof slots.entriesOfSlot !== 'function') return []
    try { return sortExternalTabs(slots.entriesOfSlot(SLOT_SLIM_TABS)) } catch (_) { return [] }
  }

  function prefersReducedMotion() {
    try {
      return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
    } catch (_) { return false }
  }

  var FAMILY_STYLE_TEXT = [
    '.ps-fam-bar{display:flex;align-items:center;gap:10px;flex:0 0 auto}',
    '.ps-fam{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;align-items:center;gap:2px;padding:4px;margin:0;border:0;border-radius:12px;box-sizing:border-box;background:var(--ps-fam-track,#e6ece8);box-shadow:var(--ps-fam-shadow,inset 0 1px 2px rgba(16,28,22,.10),inset 0 0 0 1px rgba(16,28,22,.05));isolation:isolate;--ps-fam-dur:260ms;--ps-fam-ease:cubic-bezier(.3,.9,.4,1.06);--ps-fam-accent:var(--ps-accent,#287854);--ps-fam-tint:rgba(40,120,84,.14);--ps-fam-line:rgba(40,120,84,.46);--ps-fam-track:#e6ece8;--ps-fam-shadow:inset 0 1px 2px rgba(16,28,22,.10),inset 0 0 0 1px rgba(16,28,22,.05);--ps-fam-thumbface:var(--ps-card,#fff);--ps-fam-hi:rgba(255,255,255,.9);--ps-fam-glow:rgba(40,120,84,.24);--ps-fam-active-text:var(--ps-text,#1c2923);--ps-fam-idle:var(--ps-text2,#4d5c55);--ps-fam-icon:var(--ps-text3,#6b7a72);--ps-fam-hover:rgba(16,28,22,.06);--ps-fam-hover-skills:#9340ad;--ps-fam-hover-plugins:#287854;--ps-fam-edge-a:rgba(40,120,84,.58);--ps-fam-edge-b:rgba(147,64,173,.52);--ps-fam-edge-o:.78;--ps-fam-beam-green:#1f9d68;--ps-fam-beam-violet:#9c44c9;--ps-fam-beam-main:var(--ps-fam-beam-green);--ps-fam-beam-tail:var(--ps-fam-beam-violet);--ps-fam-beam-dur:6.5s;--ps-fam-x:4px;--ps-fam-w:calc((100% - 10px) / 2)}',
    '.ps-fam[data-active="plugins"]{--ps-fam-accent:#287854;--ps-fam-tint:rgba(40,120,84,.14);--ps-fam-line:rgba(40,120,84,.46);--ps-fam-glow:rgba(40,120,84,.24);--ps-fam-beam-main:var(--ps-fam-beam-green);--ps-fam-beam-tail:var(--ps-fam-beam-violet)}',
    '.ps-fam[data-active="skills"]{--ps-fam-accent:#9340ad;--ps-fam-tint:rgba(147,64,173,.14);--ps-fam-line:rgba(147,64,173,.44);--ps-fam-glow:rgba(147,64,173,.26);--ps-fam-beam-main:var(--ps-fam-beam-violet);--ps-fam-beam-tail:var(--ps-fam-beam-green)}',
    '.ps-fam[data-active="external"]{--ps-fam-accent:var(--ps-accent,#287854);--ps-fam-tint:rgba(40,120,84,.12);--ps-fam-line:rgba(40,120,84,.40);--ps-fam-glow:rgba(40,120,84,.22);--ps-fam-beam-main:var(--ps-fam-accent);--ps-fam-beam-tail:var(--ps-fam-beam-violet)}',
    ':root[data-theme="dark"] .ps-fam[data-active="plugins"]{--ps-fam-accent:#6fdcab;--ps-fam-tint:rgba(111,220,171,.18);--ps-fam-line:rgba(111,220,171,.58);--ps-fam-glow:rgba(111,220,171,.32)}',
    ':root[data-theme="dark"] .ps-fam[data-active="skills"]{--ps-fam-accent:#dfa6ff;--ps-fam-tint:rgba(223,166,255,.20);--ps-fam-line:rgba(223,166,255,.58);--ps-fam-glow:rgba(223,166,255,.34)}',
    ':root[data-theme="dark"] .ps-fam[data-active="external"]{--ps-fam-accent:#6fdcab;--ps-fam-tint:rgba(111,220,171,.16);--ps-fam-line:rgba(111,220,171,.50);--ps-fam-glow:rgba(111,220,171,.28)}',
    '.ps-fam-thumb{position:absolute;z-index:0;left:0;top:4px;bottom:4px;box-sizing:border-box;width:var(--ps-fam-w,calc((100% - 10px) / 2));transform:translateX(var(--ps-fam-x,4px));border-radius:8px;border:1.5px solid var(--ps-fam-line);background-color:var(--ps-fam-thumbface,var(--ps-card,#fff));background-image:linear-gradient(180deg,var(--ps-fam-tint),var(--ps-fam-tint));box-shadow:0 1px 1.5px rgba(16,28,22,.10),0 6px 14px -6px var(--ps-fam-glow),inset 0 1px 0 var(--ps-fam-hi);pointer-events:none;transition:transform var(--ps-fam-dur) var(--ps-fam-ease),width var(--ps-fam-dur) var(--ps-fam-ease),border-color 220ms ease,box-shadow 220ms ease,scale 110ms ease-out}',
    '.ps-fam-thumb::after{content:"";position:absolute;left:16%;right:16%;bottom:2px;height:2px;border-radius:2px;background:var(--ps-fam-accent);opacity:.85;pointer-events:none}',
    '.ps-fam.is-press .ps-fam-thumb{scale:.98}',
    '.ps-fam.is-drag .ps-fam-thumb{transition:none}',
    '.ps-fam-item{position:relative;z-index:1;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:34px;padding:0 16px;margin:0;border:0;border-radius:8px;background:transparent;color:var(--ps-fam-idle,var(--ps-text2,#4d5c55));font:inherit;font-size:13px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:color 180ms ease,background-color 180ms ease}',
    '.ps-fam-item:focus{outline:none}',
    '.ps-root .ps-fam-item:focus-visible,.ps-fam-item:focus-visible{outline:2px solid var(--ps-fam-accent);outline-offset:-2px;z-index:3}',
    '.ps-fam-item[aria-selected="true"]{color:var(--ps-fam-active-text,var(--ps-text,#1c2923));font-weight:700}',
    '.ps-fam-in{display:inline-flex;align-items:center;gap:6px}',
    '.ps-fam .ps-fam-g{display:block;flex:0 0 auto;width:15px;height:15px;color:var(--ps-fam-icon,var(--ps-text3,#6b7a72));transition:color 180ms ease}',
    '.ps-brandicon{display:block;flex:0 0 auto;width:20px;height:20px;color:inherit}',
    '.ps-fam-item[aria-selected="true"] .ps-fam-g{color:var(--ps-fam-accent)}',
    '.ps-titletail{display:inline-flex;align-items:center;gap:2px;margin-left:5px;font-size:15px;font-weight:700;color:var(--ps-fam-accent,#287854);transition:color 220ms ease}',
    '.ps-titletail.is-skills{color:#9340ad}',
    '.ps-titletail-dot{margin-right:3px;color:var(--ps-text3,#8a9099);font-weight:600}',
    '.ps-flap{position:relative;display:inline-block;width:1.18em;height:1.36em;line-height:1.36em;text-align:center;perspective:260px;vertical-align:middle;border-radius:4px}',
    '.ps-flap.is-static{display:inline-block;overflow:visible}',
    '.ps-flap.is-flipping{background:var(--ps-card,#fff);box-shadow:inset 0 0 0 1px rgba(16,28,22,.12)}',
    '.ps-flap.is-flipping::after{content:"";position:absolute;left:0;right:0;top:50%;height:1px;z-index:4;background:rgba(16,28,22,.22);pointer-events:none}',
    '.ps-flap-half{position:absolute;left:0;right:0;height:50%;overflow:hidden;backface-visibility:hidden;background:var(--ps-card,#fff)}',
    '.ps-flap-top-static,.ps-flap-top-flip{top:0;border-radius:4px 4px 0 0;transform-origin:50% 100%}',
    '.ps-flap-bottom-static,.ps-flap-bottom-flip{top:50%;border-radius:0 0 4px 4px;transform-origin:50% 0}',
    '.ps-flap-top-static{z-index:1}.ps-flap-bottom-static{z-index:1}',
    '.ps-flap-top-flip{z-index:3;animation:ps-flap-top 185ms cubic-bezier(.55,0,.85,.45) both;animation-delay:var(--ps-flap-delay,0ms);box-shadow:0 1px 3px rgba(16,28,22,.18)}',
    '.ps-flap-bottom-flip{z-index:2;animation:ps-flap-bottom 235ms cubic-bezier(.2,.9,.35,1.08) both;animation-delay:calc(var(--ps-flap-delay,0ms) + 165ms);box-shadow:0 -1px 3px rgba(16,28,22,.14)}',
    '.ps-flap-in{display:block;height:1.36em;line-height:1.36em}',
    '.ps-flap-bottom-static .ps-flap-in,.ps-flap-bottom-flip .ps-flap-in{transform:translateY(-50%)}',
    '@keyframes ps-flap-top{0%{transform:rotateX(0deg);filter:brightness(1)}68%{transform:rotateX(-86deg);filter:brightness(.68)}100%{transform:rotateX(-90deg);filter:brightness(.6);opacity:0}}',
    '@keyframes ps-flap-bottom{0%{transform:rotateX(90deg);filter:brightness(1.22);opacity:1}58%{transform:rotateX(-3.5deg);filter:brightness(1.06);opacity:1}80%{transform:rotateX(1.5deg);filter:brightness(1);opacity:1}100%{transform:rotateX(0deg);filter:brightness(1);opacity:1}}',
    '.ps-brandmark.is-combo{position:relative;overflow:visible;transition:color 220ms ease,background-color 220ms ease,border-color 220ms ease}',
    '.ps-brandmark.is-skills{color:#9340ad;background:rgba(147,64,173,.11)}',
    ':root[data-theme="dark"] .ps-brandmark.is-skills,:root[data-theme="dark"] .ps-titletail.is-skills{color:#dfa6ff}',
    ':root[data-theme="dark"] .ps-brandmark.is-skills{background:rgba(223,166,255,.15)}',
    ':root[data-theme="dark"] .ps-flap.is-flipping::after{background:rgba(0,0,0,.45)}',
    '.ps-brandflip{position:relative;display:block;width:30px;height:30px;perspective:260px;border-radius:9px}',
    '.ps-brandflip.is-static{display:grid;place-items:center;width:20px;height:20px}',
    '.ps-brandflip-half{position:absolute;left:0;right:0;height:50%;overflow:hidden;backface-visibility:hidden}',
    '.ps-brandflip-top-static,.ps-brandflip-top-flip{top:0;border-radius:9px 9px 0 0;transform-origin:50% 100%}',
    '.ps-brandflip-bottom-static,.ps-brandflip-bottom-flip{top:50%;border-radius:0 0 9px 9px;transform-origin:50% 0}',
    '.ps-brandflip-top-static,.ps-brandflip-bottom-static{z-index:1}',
    '.ps-brandflip-top-flip{z-index:3;animation:ps-brandflip-top 190ms cubic-bezier(.55,0,.85,.45) both;box-shadow:0 1px 4px rgba(16,28,22,.2)}',
    '.ps-brandflip-bottom-flip{z-index:2;animation:ps-brandflip-bottom 245ms cubic-bezier(.2,.9,.35,1.08) both;animation-delay:170ms;box-shadow:0 -1px 4px rgba(16,28,22,.14)}',
    '.ps-brandflip-in{display:grid;place-items:center;width:30px;height:30px;border-radius:9px}',
    '.ps-brandflip-in.is-plugins{color:#287854;background:#e6f2ec}',
    '.ps-brandflip-in.is-skills{color:#9340ad;background:#f3e8f8}',
    ':root[data-theme="dark"] .ps-brandflip-in.is-plugins,:root.dark .ps-brandflip-in.is-plugins{color:#6fdcab;background:#192c23}',
    ':root[data-theme="dark"] .ps-brandflip-in.is-skills,:root.dark .ps-brandflip-in.is-skills{color:#dfa6ff;background:#291c33}',
    '.ps-brandflip-bottom-static .ps-brandflip-in,.ps-brandflip-bottom-flip .ps-brandflip-in{transform:translateY(-50%)}',
    '@keyframes ps-brandflip-top{0%{transform:rotateX(0deg);filter:brightness(1)}68%{transform:rotateX(-86deg);filter:brightness(.7)}100%{transform:rotateX(-90deg);filter:brightness(.6);opacity:0}}',
    '@keyframes ps-brandflip-bottom{0%{transform:rotateX(90deg);filter:brightness(1.2);opacity:1}58%{transform:rotateX(-3.5deg);opacity:1}80%{transform:rotateX(1.5deg);opacity:1}100%{transform:rotateX(0deg);filter:brightness(1);opacity:1}}',
    '.ps-appbar.is-combo{justify-content:flex-start;gap:10px 12px}',
    '.ps-appbar.is-combo .ps-appbar-brand{flex:0 0 auto}',
    '.ps-appbar.is-combo .ps-scanage,.ps-appbar.is-combo .ps-zerobadge{display:none}',
    '.ps-appbar.is-combo .ps-appbar-meta{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto}',
    '.ps-appbar.is-combo.is-external .ps-appbar-meta{display:none}',
    '.ps-appbar.is-combo > .ps-fam{flex:0 0 auto;align-self:center;margin:0 0 0 auto}',
    '.ps-appbar.is-combo .ps-appbar-actions{flex:1 0 100%;margin-left:0;gap:6px}',
    '.ps-appbar-actions.is-blank{display:none}',
    '.ps-viewnav-gate{overflow:hidden;max-height:120px;opacity:1;visibility:visible;transition:max-height 240ms cubic-bezier(.3,.9,.4,1),opacity 180ms ease,visibility 0s}',
    '.ps-viewnav-gate.is-collapsed{max-height:0;opacity:0;pointer-events:none;visibility:hidden;transition:max-height 240ms cubic-bezier(.3,.9,.4,1),opacity 180ms ease,visibility 0s linear 220ms}',
    '.ps-viewnav-gate.is-closing{animation:ps-gate-close 240ms cubic-bezier(.3,.9,.4,1) both}',
    '.ps-viewnav-gate.is-opening{animation:ps-gate-open 240ms cubic-bezier(.3,.9,.4,1) both}',
    '@keyframes ps-gate-close{0%{max-height:56px;opacity:1;visibility:visible}99%{max-height:0;opacity:0;visibility:visible}100%{max-height:0;opacity:0;visibility:hidden}}',
    '@keyframes ps-gate-open{0%{max-height:0;opacity:0}100%{max-height:56px;opacity:1}}',
    '.ps-appbar-actions.is-combo > .ps-host-refresh{display:none}',
    '.ps-appbar-actions.is-external > *:not(.ps-fam-embedded){display:none}',
    '.ps-fam-embedded{display:inline-flex;align-items:center;gap:6px}',
    '.ps-fam-splitwrap{position:relative}',
    '.ps-fam-splitgroup{display:inline-flex;align-items:stretch;gap:0}',
    '.ps-fam-splitgroup > .ps-btn{margin:0}',
    '.ps-fam-split-main{border-top-right-radius:0;border-bottom-right-radius:0}',
    '.ps-fam-split-caret{border-top-left-radius:0;border-bottom-left-radius:0;padding:0 6px;margin-left:-1px}',
    '.ps-fam-summary{font-size:12px;color:var(--ps-text2,#5b6b63);white-space:nowrap}',
    '.ps-fam-menu{position:absolute;z-index:40;right:0;top:calc(100% + 6px);min-width:220px;padding:4px;border:1px solid rgba(16,28,22,.12);border-radius:9px;background:var(--ps-card,#fff);box-shadow:0 10px 28px -12px rgba(16,28,22,.35)}',
    '.ps-fam-menuitem{display:flex;align-items:center;gap:6px;width:100%;padding:7px 9px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer}',
    '.ps-fam-menuitem:hover{background:var(--ps-soft,rgba(16,28,22,.06))}',
    '.ps-fam-menuitem.is-checked::before{content:"\u2713";color:var(--ps-fam-accent)}',
    '.ps-fam-menuitem:not(.is-checked)::before{content:"";width:1em}',
    '.ps-fam-menusep{height:1px;margin:4px 2px;background:rgba(16,28,22,.12)}',
    '.ps-shell-body.is-external{overflow:hidden;display:flex;flex-direction:column}',
    '.ps-shell-body.is-external > .ps-shell-body-inner{display:none}',
    '.ps-slot-host{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden}',
    '.ps-slot-fallback{padding:16px;font-size:12px;color:var(--ps-text2,#5b6b63)}',
    '.ps-shell-body.is-external{animation:ps-stage-fade 180ms ease-out both}',
    '@keyframes ps-stage-fade{0%{opacity:.35}100%{opacity:1}}',
    '@media (prefers-reduced-motion:reduce){.ps-flap-top-flip,.ps-flap-bottom-flip,.ps-brandflip-top-flip,.ps-brandflip-bottom-flip,.ps-viewnav-gate.is-closing,.ps-viewnav-gate.is-opening,.ps-shell-body.is-external{animation:none!important}.ps-fam-thumb,.ps-viewnav-gate{transition:none!important}}',
    '@media (max-height:580px),(max-width:720px){.ps-fam-bar{flex-wrap:wrap}.ps-slot-host{overflow-y:auto}}',
    '.ps-fam{touch-action:pan-y;user-select:none;-webkit-user-select:none}',
    '.ps-fam[data-active="skills"],.ps-fam[data-active="external"]{--ps-fam-x:calc(100% + 6px);--ps-fam-w:calc((100% - 10px) / 2)}',
    ':root[data-theme="dark"] .ps-fam,:root.dark .ps-fam,.ps-root[data-theme="dark"] .ps-fam{--ps-fam-track:#070b09;--ps-fam-shadow:inset 0 1px 3px rgba(0,0,0,.55),inset 0 0 0 1px rgba(255,255,255,.06);--ps-fam-thumbface:#1a241f;--ps-fam-hi:rgba(255,255,255,.14);--ps-fam-active-text:#f4faf6;--ps-fam-idle:#b4c3bb;--ps-fam-icon:#95a89e;--ps-fam-hover:rgba(255,255,255,.08);--ps-fam-hover-skills:#dfa6ff;--ps-fam-hover-plugins:#6fdcab;--ps-fam-edge-a:rgba(111,220,171,.82);--ps-fam-edge-b:rgba(223,166,255,.78);--ps-fam-edge-o:.92;--ps-fam-beam-green:#4ce8a5;--ps-fam-beam-violet:#d89eff}',
    ':root.dark .ps-fam[data-active="plugins"],.ps-root[data-theme="dark"] .ps-fam[data-active="plugins"]{--ps-fam-accent:#6fdcab;--ps-fam-tint:rgba(111,220,171,.18);--ps-fam-line:rgba(111,220,171,.58);--ps-fam-glow:rgba(111,220,171,.32)}',
    ':root.dark .ps-fam[data-active="skills"],.ps-root[data-theme="dark"] .ps-fam[data-active="skills"]{--ps-fam-accent:#dfa6ff;--ps-fam-tint:rgba(223,166,255,.20);--ps-fam-line:rgba(223,166,255,.58);--ps-fam-glow:rgba(223,166,255,.34)}',
    ':root.dark .ps-fam[data-active="external"],.ps-root[data-theme="dark"] .ps-fam[data-active="external"]{--ps-fam-accent:#6fdcab;--ps-fam-tint:rgba(111,220,171,.16);--ps-fam-line:rgba(111,220,171,.50);--ps-fam-glow:rgba(111,220,171,.28)}',
    ':root.dark .ps-brandmark.is-skills,.ps-root[data-theme="dark"] .ps-brandmark.is-skills,:root.dark .ps-titletail.is-skills,.ps-root[data-theme="dark"] .ps-titletail.is-skills{color:#dfa6ff}',
    ':root.dark .ps-brandmark.is-skills,.ps-root[data-theme="dark"] .ps-brandmark.is-skills{background:rgba(223,166,255,.15)}',
    '@media (prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-fam{--ps-fam-track:#070b09;--ps-fam-shadow:inset 0 1px 3px rgba(0,0,0,.55),inset 0 0 0 1px rgba(255,255,255,.06);--ps-fam-thumbface:#1a241f;--ps-fam-hi:rgba(255,255,255,.14);--ps-fam-active-text:#f4faf6;--ps-fam-idle:#b4c3bb;--ps-fam-icon:#95a89e;--ps-fam-hover:rgba(255,255,255,.08);--ps-fam-hover-skills:#dfa6ff;--ps-fam-hover-plugins:#6fdcab;--ps-fam-edge-a:rgba(111,220,171,.82);--ps-fam-edge-b:rgba(223,166,255,.78);--ps-fam-edge-o:.92;--ps-fam-beam-green:#4ce8a5;--ps-fam-beam-violet:#d89eff}:root:not([data-theme="light"]):not(.light) .ps-fam[data-active="plugins"]{--ps-fam-accent:#6fdcab;--ps-fam-tint:rgba(111,220,171,.18);--ps-fam-line:rgba(111,220,171,.58);--ps-fam-glow:rgba(111,220,171,.32)}:root:not([data-theme="light"]):not(.light) .ps-fam[data-active="skills"]{--ps-fam-accent:#dfa6ff;--ps-fam-tint:rgba(223,166,255,.20);--ps-fam-line:rgba(223,166,255,.58);--ps-fam-glow:rgba(223,166,255,.34)}:root:not([data-theme="light"]):not(.light) .ps-fam[data-active="external"]{--ps-fam-accent:#6fdcab;--ps-fam-tint:rgba(111,220,171,.16);--ps-fam-line:rgba(111,220,171,.50);--ps-fam-glow:rgba(111,220,171,.28)}:root:not([data-theme="light"]):not(.light) .ps-brandmark.is-skills,:root:not([data-theme="light"]):not(.light) .ps-titletail.is-skills{color:#dfa6ff}:root:not([data-theme="light"]):not(.light) .ps-brandmark.is-skills{background:rgba(223,166,255,.15)}}',
    '@property --ps-fam-beam{syntax:"<angle>";inherits:false;initial-value:0deg}',
    '@keyframes ps-fam-beam{from{--ps-fam-beam:0deg}to{--ps-fam-beam:360deg}}',
    '.ps-fam::before{content:"";position:absolute;inset:0;z-index:2;border-radius:inherit;padding:1.5px;pointer-events:none;background:linear-gradient(118deg,var(--ps-fam-edge-a,rgba(40,120,84,.58)) 0%,var(--ps-fam-edge-b,rgba(147,64,173,.52)) 50%,var(--ps-fam-edge-a,rgba(40,120,84,.58)) 100%);mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000);-webkit-mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000);-webkit-mask-composite:xor;mask-composite:exclude;opacity:var(--ps-fam-edge-o,.78);transition:opacity .25s ease}',
    '.ps-fam::after{content:"";position:absolute;inset:0;z-index:2;border-radius:inherit;padding:1.5px;pointer-events:none;background:conic-gradient(from var(--ps-fam-beam,0deg),rgba(0,0,0,0) 0deg,var(--ps-fam-beam-main,#1f9d68) 46deg,rgba(0,0,0,0) 98deg,var(--ps-fam-beam-tail,#9c44c9) 136deg,rgba(0,0,0,0) 182deg,rgba(0,0,0,0) 360deg);mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000);-webkit-mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000);-webkit-mask-composite:xor;mask-composite:exclude;opacity:.92;animation:ps-fam-beam var(--ps-fam-beam-dur,6.5s) linear infinite;transition:opacity .25s ease}',
    '.ps-fam:hover::before,.ps-fam:focus-within::before{opacity:1}',
    '.ps-fam:hover::after,.ps-fam:focus-within::after{opacity:1}',
    '.ps-fam:hover,.ps-fam:focus-within{box-shadow:var(--ps-fam-shadow,inset 0 1px 2px rgba(16,28,22,.10),inset 0 0 0 1px rgba(16,28,22,.05)),0 0 0 4px var(--ps-fam-tint)}',
    '.ps-fam-item:not([aria-selected="true"]):hover{background:var(--ps-fam-hover,rgba(16,28,22,.06));color:var(--ps-fam-active-text,var(--ps-text,#1c2923))}',
    '.ps-fam-item:not([aria-selected="true"])[data-key="skills"]:hover .ps-fam-g{color:var(--ps-fam-hover-skills,#9340ad)}',
    '.ps-fam-item:not([aria-selected="true"])[data-key="plugins"]:hover .ps-fam-g{color:var(--ps-fam-hover-plugins,#287854)}',
    '@media (max-width:720px){.ps-fam-item{padding:0 12px}}',
    '@container plugin-slim (max-width:720px){.ps-fam-item{padding:0 12px}}',
    '@media (prefers-reduced-motion:reduce){.ps-fam::before,.ps-fam::after{animation:none!important;transition:none!important}.ps-fam::before{opacity:1!important}.ps-fam::after{opacity:0!important}}',
  ].join('\n')

  function ensureFamilyStyle() {
    if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') return
    try {
      if (document.querySelector('style[' + FAMILY_STYLE_MARKER + ']')) return
      var style = document.createElement('style')
      style.setAttribute(FAMILY_STYLE_MARKER, '1')
      style.textContent = FAMILY_STYLE_TEXT
      document.head.appendChild(style)
    } catch (_) { /* 样式注入失败不影响主面板。 */ }
  }
  var cachedReport = null
  var upgradeNotice = null
  var quickCheckAutoRan = false
  var quickCheckInFlight = false
  // 在途 quick-check 期间又来了新的补跑请求：等旧响应落地后丢弃它，再立刻重拉一次（M21）。
  var quickCheckQueued = false
  var selfUpdateCheckInFlight = false
  var quickCheckListeners = []
  var quickCheckState = {
    status: 'idle',
    data: null,
    issueCount: 0,
    severity: 'ok',
    checkedAt: null,
    error: null,
  }

  var STATUS = {
    'idle-heavy': { label: '建议休眠', className: 'warning' },
    'heavy-unknown': { label: '用量未知', className: 'info' },
    'active-heavy': { label: '常用工具', className: 'success' },
    sleeping: { label: '已休眠', className: 'muted' },
    unloaded: { label: '未加载', className: 'warning' },
    'zero-burden': { label: '零工具负担 · 放心留着', className: 'muted' },
    protected: { label: '受保护', className: 'muted' },
    'user-protected': { label: '已保护', className: 'info' },
  }

  var COMPAT_BADGES = {
    'bundle-skipped': { label: '门禁跳过', tone: 'danger', hint: 'DSH 运行时门禁判定不通过，该插件被直接跳过（通常根本不会加载）。' },
    'row-denied': { label: '行被禁用', tone: 'danger', hint: 'DSH 插件清单里的这一行被显式禁用，插件不会被加载。' },
    'load-failed': { label: '加载未激活', tone: 'danger', hint: '门禁通过且处于启用状态，但运行时没能真正激活（通常是插件自身加载失败）。' },
    'rc-risk': { label: '正式版风险', tone: 'warn', hint: '当前预发布运行时还能用，但对应正式版发布后可能失效。' },
    'exempted': { label: '已风险豁免', tone: 'info', hint: '你已在 DSH 兼容性清单里显式豁免了这个插件的风险。' },
  }

  // 兼容门禁状态 → 中英对照的一句话解释。社区 Issue 模板只描述公开事实，不夹带任何本机信息。
  var COMPAT_GATE_EXPLANATIONS = {
    'bundle-skipped': {
      en: 'the DSH runtime gate rejected this plugin, so it is skipped entirely and never loads',
      zh: 'DSH 运行时门禁判定不通过，该插件被直接跳过（通常根本不会加载）',
    },
    'row-denied': {
      en: 'this plugin row is explicitly disabled in the DSH plugin manifest, so it never loads',
      zh: 'DSH 插件清单里的这一行被显式禁用，插件不会被加载',
    },
    'load-failed': {
      en: 'the compatibility gate passed but the plugin never reached the active state at runtime',
      zh: '门禁通过且处于启用状态，但运行时没能真正激活（通常是插件自身加载失败）',
    },
    'rc-risk': {
      en: 'it still runs on the current pre-release runtime but may break once the matching DSH stable release ships',
      zh: '当前预发布运行时还能用，但对应正式版发布后可能失效',
    },
    'exempted': {
      en: 'the compatibility risk was explicitly exempted in the local DSH compatibility list',
      zh: '你已在 DSH 兼容性清单里显式豁免了这个插件的风险',
    },
    'ok': {
      en: 'the plugin passed the current DSH compatibility gate',
      zh: '该插件已通过当前 DSH 的兼容门禁判定',
    },
  }

  // 社区 Issue 预填正文的长度上限：保证拼出来的 URL 长度安全可控。
  var ISSUE_BODY_MAX_CHARS = 3600

  // 旧版 DSH 没有内置在线升级接口时的降级说明（悬浮/聚焦小窗里逐字展示）。
  var UPGRADE_FALLBACK_EXPLANATION = '当前 DSH 版本未提供内置在线升级接口。为避免绕过宿主写锁改坏配置，轻装改为提供官方终端升级命令，复制到终端执行即可（升级到 DSH 0.3 及以上后支持面板内直接一键升级）。'

  // 宿主升级接口的错误码 → 人话提示。已知错误码用这里的文案，避免直接把接口原文丢给用户。
  var UPGRADE_ERROR_MESSAGES = {
    NO_COMPATIBLE_VERSION: '暂无适配当前 DSH 的新版本，建议先休眠该插件；也可点下方按钮去仓库提一个适配 Issue，让作者跟进。',
    VERSION_NOT_NEWER: '目标版本不高于当前已安装版本，无需升级；如刚更新过，重启 DSH 后生效。',
    NOT_UPDATABLE: '该插件无法单独升级（通常由 DSH 安装包内置），建议直接停用',
    UPGRADE_UNSUPPORTED: '当前 DSH 版本未提供内置在线升级接口，请改用官方终端命令升级',
    UPGRADE_BUSY: '另一个插件正在升级中，请稍候完成后再试',
    ENTRY_NOT_FOUND: '未找到该插件，可能已被卸载，请点击「重新体检」确认当前状态',
    PROTECTED_ENTRY: '该插件受保护，无法单独升级',
    UPGRADE_FAILED: '插件升级失败，请稍后重试',
    UPGRADE_REFRESH_FAILED: '升级动作已执行，但体检数据刷新失败，插件当前版本需要重新确认',
    UPGRADE_RESULT_UNKNOWN: '升级过程中出现异常，插件当前版本无法确认',
    INVALID_INPUT: '升级请求参数不完整，请点击「重新体检」后重试',
  }

  // 这些错误码能确定「升级动作尚未改动插件」；其余（网络中断、超时、
  // UPGRADE_FAILED、UNKNOWN 等）一律视为结果待确认，绝不能对外宣称「没有被改动」。
  var SAFE_UPGRADE_UNCHANGED_CODES = {
    UPGRADE_UNSUPPORTED: true,
    NO_COMPATIBLE_VERSION: true,
    VERSION_NOT_NEWER: true,
    NOT_UPDATABLE: true,
    UPGRADE_BUSY: true,
    ENTRY_NOT_FOUND: true,
    PROTECTED_ENTRY: true,
    INVALID_INPUT: true,
    // 任务单 25 后端新增：这两码都明确「未修改任何配置」，升级尝试也不能误报待确认。
    ENTRIES_DEGRADED: true,
    USER_PROTECT_UNAVAILABLE: true,
    PATCH_BLOCKED: true,
    // Host identity gate: the server refused the write before any state change.
    HOST_IDENTITY_UNVERIFIED: true,
    // 宿主准入层拒绝（WebServer 纯文本或 adapter JSON 401/403/503）同样发生在 handler 之前。
    UNAUTHORIZED: true,
    FORBIDDEN: true,
    HOST_AUTH_UNAVAILABLE: true,
  }

  // 升级结果不可信时的统一诚实提示（Kimi 审计 P1-3 / 任务单 21 红队 P1-3）。
  var UNCERTAIN_UPGRADE_HINT = '升级结果待确认，请点击「重新体检」查看当前版本。'

  // 写操作可确定「不会/没有改动配置」的错误码；其余（网络中断、超时、未知
  // 服务端错误）一律按「结果待确认」提示，绝不谎称未修改（红队 P1-3）。
  var SAFE_WRITE_UNCHANGED_CODES = {
    PATCH_CONFLICT: true,
    PATCH_BLOCKED: true,
    PATCH_UNAVAILABLE: true,
    PATCH_WRITE_FAILED: true,
    ENTRY_NOT_FOUND: true,
    PROTECTED_ENTRY: true,
    USER_PROTECTED_ENTRY: true,
    INVALID_INPUT: true,
    USER_PROTECT_WRITE_FAILED: true,
    UNDO_CONFLICT: true,
    UPGRADE_UNSUPPORTED: true,
    NO_COMPATIBLE_VERSION: true,
    VERSION_NOT_NEWER: true,
    NOT_UPDATABLE: true,
    UPGRADE_BUSY: true,
    // 任务单 25 后端新增的三个「本次未修改任何配置」失败码（H8 / M10 / H1 跨 profile）。
    ENTRIES_DEGRADED: true,
    USER_PROTECT_UNAVAILABLE: true,
    // 宿主身份无法确认时，写路由在进入 handler 前就被拒绝，配置与保护名单均未改动。
    HOST_IDENTITY_UNVERIFIED: true,
    // 宿主准入层拒绝（WebServer 纯文本或 adapter JSON 401/403/503）：写入一定未发生。
    UNAUTHORIZED: true,
    FORBIDDEN: true,
    HOST_AUTH_UNAVAILABLE: true,
  }

  // 宿主身份/来源准入拒绝：全部发生在 handler 执行之前（或轻装自己的围栏），写入一定未发生。
  var HOST_AUTH_ERROR_CODES = {
    HOST_IDENTITY_UNVERIFIED: true,
    UNAUTHORIZED: true,
    FORBIDDEN: true,
    HOST_AUTH_UNAVAILABLE: true,
  }

  // 轻装自身（插件本体）的 npm 包名与官方更新命令。
  var SELF_PACKAGE_NAME = 'dsh-plugin-slim'

  /** 读取已知升级错误码的人话提示；未知码返回空串。 @param {unknown} code */
  function upgradeErrorMessage(code) {
    if (typeof code !== 'string' || code === '') return ''
    if (!Object.prototype.hasOwnProperty.call(UPGRADE_ERROR_MESSAGES, code)) return ''
    return UPGRADE_ERROR_MESSAGES[code]
  }

  /** 升级结果不可信（无法断言插件未被改动）时返回 true。 @param {unknown} code */
  function isUncertainUpgrade(code) {
    if (typeof code !== 'string' || code === '') return true
    if (code === 'REQUEST_TIMEOUT') return true
    return !Object.prototype.hasOwnProperty.call(SAFE_UPGRADE_UNCHANGED_CODES, code)
  }

  /** 生成轻装自身的官方升级命令；没有合法版本号时返回空串。 @param {unknown} version */
  function selfUpdateCommand(version) {
    if (typeof version !== 'string') return ''
    var value = version.trim()
    if (!value) return ''
    return 'dsh plugin --profile desktop add ' + SELF_PACKAGE_NAME + '@' + value
  }

  /**
   * 解析轻装自身的版本号。
   * 实时快检（GET /api/plugin-slim/quick-check）返回的 selfVersion 优先，
   * 其次才是体检报告 summary 里的 selfVersion；两者都拿不到时返回空串，绝不硬编码假版本。
   * reportFromOlderSelf 表示缓存报告来自旧版轻装（升级后 localStorage 里还留着旧报告），
   * 此时报告里的 selfUpdateAvailable 已经过期，必须抑制这个更新提示。
   * @param {object} quick 快检快照
   * @param {object} report 体检报告
   */
  function resolveSelfVersions(quick, report) {
    var liveSelfVersion = quick && quick.data && typeof quick.data.selfVersion === 'string' ? quick.data.selfVersion.trim() : ''
    var reportSelfVersion = report && report.summary && typeof report.summary.selfVersion === 'string' ? report.summary.selfVersion.trim() : ''
    return {
      liveSelfVersion: liveSelfVersion,
      reportSelfVersion: reportSelfVersion,
      selfVersion: liveSelfVersion || reportSelfVersion,
      reportFromOlderSelf: liveSelfVersion !== '' && reportSelfVersion !== '' && liveSelfVersion !== reportSelfVersion,
    }
  }

  var ERA_HINTS = {
    'pre-dsh-0.3': '该插件的版本要求不满足当前 DSH 运行时，升级插件或停用它。',
    'rc-risk': '当前预发布运行时可用，但对应正式版发布后可能失效。',
    'dsh-0.3-ready': '该插件已显式声明适配当前 DSH 版本。',
    'pre-ds-v4.1': '发布时间早于 DeepSeek-V4.1 原生套件，同类旧外挂可能已经冗余。',
    'pre-ds-v4': '发布时间早于 DeepSeek-V4 时代，属于旧模型时代的脚手架。',
  }

  // 用户自保护（user-protect）接口的人话错误码。已知错误码一律用这里的文案。
  var PROTECT_ERROR_MESSAGES = {
    USER_PROTECTED_ENTRY: '该插件已加入你的保护名单，无法直接切换休眠；请先取消保护后再操作。',
    PROTECTED_ENTRY: '该组件是 DSH 核心受保护插件，不能加入用户保护名单。',
    ENTRY_NOT_FOUND: '未找到该插件，可能已被卸载，请点击「重新体检」确认当前状态。',
    INVALID_INPUT: '保护名单参数不完整，请点击「重新体检」后重试。',
    USER_PROTECT_WRITE_FAILED: '保护名单写入失败，请稍后重试。',
    USER_PROTECT_REPORT_FAILED: '保护名单已保存，但刷新体检报告失败，请点击「重新体检」确认最新状态。',
  }

  /** 读取用户自保护接口的错误码对应的人话提示；未知码返回空串。 @param {unknown} code */
  function protectErrorMessage(code) {
    if (typeof code !== 'string' || code === '') return ''
    if (!Object.prototype.hasOwnProperty.call(PROTECT_ERROR_MESSAGES, code)) return ''
    return PROTECT_ERROR_MESSAGES[code]
  }

  // ===== 「先忽略」：按问题指纹静默 =====
  // 指纹格式：entryId@version|runtimeVersion|compatStatus|highFriction
  // quick-check 条目没有 highFriction 一段，按前缀 entryId@version|runtimeVersion|compatStatus 匹配。
  var dismissedCache = null

  /** 读取本机已静默的问题指纹列表。 @returns {string[]} */
  function readDismissedFingerprints() {
    if (dismissedCache) return dismissedCache
    var list = []
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        var raw = window.localStorage.getItem(DISMISSED_ISSUES_KEY)
        if (raw) {
          var parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            parsed.forEach(function (item) {
              if (typeof item === 'string' && item && list.indexOf(item) === -1) list.push(item)
            })
          }
        }
      } catch (_) {
        list = []
      }
    }
    dismissedCache = list
    return dismissedCache
  }

  /** 写入本机已静默的问题指纹列表（去重）。 @param {string[]} list @returns {string[]} */
  function writeDismissedFingerprints(list) {
    var clean = []
    var source = Array.isArray(list) ? list : []
    source.forEach(function (item) {
      if (typeof item === 'string' && item && clean.indexOf(item) === -1) clean.push(item)
    })
    dismissedCache = clean
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.setItem(DISMISSED_ISSUES_KEY, JSON.stringify(clean))
      } catch (_) {
        // Storage may be unavailable; the in-memory set still works for this session.
      }
    }
    return clean
  }

  /** 报告里一个插件问题的完整指纹。 @param {object} plugin @param {string} runtimeVersion */
  function pluginIssueFingerprint(plugin, runtimeVersion) {
    var compat = plugin && plugin.compat && typeof plugin.compat === 'object' ? plugin.compat : null
    var status = compat && typeof compat.status === 'string' ? compat.status : ''
    return String((plugin && plugin.entryId) || '') + '@' + String((plugin && plugin.version) || '') + '|' + String(runtimeVersion || '') + '|' + status + '|' + (plugin && plugin.highFriction === true ? '1' : '0')
  }

  /** quick-check 条目的短指纹（无 highFriction 段）。 @param {object} item @param {string} runtimeVersion */
  function quickIssueFingerprint(item, runtimeVersion) {
    return String((item && item.entryId) || '') + '@' + String((item && item.version) || '') + '|' + String(runtimeVersion || '') + '|' + String((item && item.compatStatus) || '')
  }

  /** 两个指纹是否指向同一个问题（允许长短指纹互为前缀）。 @param {string} left @param {string} right */
  function fingerprintMatches(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false
    if (!left || !right) return false
    if (left === right) return true
    if (left.length < right.length && right.indexOf(left + '|') === 0) return true
    if (right.length < left.length && left.indexOf(right + '|') === 0) return true
    return false
  }

  /** 该问题指纹是否已被「先忽略」静默。 @param {string} fingerprint */
  function isFingerprintDismissed(fingerprint) {
    if (typeof fingerprint !== 'string' || !fingerprint) return false
    var list = readDismissedFingerprints()
    for (var index = 0; index < list.length; index += 1) {
      if (fingerprintMatches(fingerprint, list[index])) return true
    }
    return false
  }

  // ===== 时代代际分桶 =====

  /** 从 report.summary.milestones 取出 V4 / V4.1 锚点时间戳。 @param {object} summary */
  function milestoneThresholds(summary) {
    var list = summary && Array.isArray(summary.milestones) ? summary.milestones : []
    var v4 = 0
    var v41 = 0
    list.forEach(function (milestone) {
      if (!milestone || typeof milestone.date !== 'string' || !milestone.date) return
      var time = new Date(milestone.date + 'T00:00:00.000Z').getTime()
      if (isNaN(time)) return
      if (milestone.id === 'ds-v4') v4 = time
      if (milestone.id === 'ds-v4.1-suite') v41 = time
    })
    return {
      v4: v4 || Date.UTC(2026, 3, 24),
      v41: v41 || Date.UTC(2026, 10, 13),
    }
  }

  /** 判断一个插件属于哪个代际分桶。 @param {object} plugin @param {{v4:number,v41:number}} thresholds */
  function eraBucketOf(plugin, thresholds) {
    var source = plugin && typeof plugin.releaseDateSource === 'string' ? plugin.releaseDateSource : ''
    var published = plugin && typeof plugin.publishedAt === 'string' ? plugin.publishedAt : ''
    if (!published || source !== 'npm') return 'unknown'
    var time = new Date(published).getTime()
    if (isNaN(time)) return 'unknown'
    if (time < thresholds.v4) return 'pre-v4'
    if (time < thresholds.v41) return 'pre-v41'
    return 'post-v41'
  }

  // ===== 社区插件「一键提 Issue」=====

  /**
   * 二次安全校验：只有 https、主机非空、无用户名密码、无控制字符的地址才允许展示。
   * 返回 { href, host } 或 null。
   * @param {unknown} value
   */
  function safeIssuesUrl(value) {
    if (typeof value !== 'string') return null
    if (/[\u0000-\u001F\u007F]/.test(value)) return null
    var raw = value.trim()
    if (!raw || raw.length > 500) return null
    if (raw.indexOf('https://') !== 0) return null
    var rest = raw.slice(8)
    if (!rest || rest.charAt(0) === '/') return null
    var authority = rest.split('/')[0].split('?')[0].split('#')[0]
    if (!authority || authority.indexOf('@') !== -1) return null
    var host = authority.split(':')[0].toLowerCase()
    if (!host || host.indexOf('.') === -1) return null
    if (typeof URL === 'function') {
      try {
        var parsed = new URL(raw)
        if (parsed.protocol !== 'https:' || !parsed.hostname) return null
        if (parsed.username || parsed.password || parsed.port) return null
        host = parsed.hostname.toLowerCase()
      } catch (_) {
        return null
      }
    }
    if (!Object.prototype.hasOwnProperty.call(REPO_HOST_LABELS, host)) return null
    return { href: raw, host: host }
  }

  /** 按 Unicode 码点安全截断并剥离孤立代理项，避免 encodeURIComponent 抛 URIError。 */
  function safeCodePointSlice(text, max) {
    var chars = Array.from(typeof text === 'string' ? text : '')
    var sliced = typeof max === 'number' && max > 0 && chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('')
    // 清除任何输入本身携带的孤立高低代理项，保证 URI 编码永不抛错。
    return sliced.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, function (match) {
      return match.length === 2 ? match.charAt(0) : ''
    })
  }

  var REDACTED_PATH = '[local path omitted / 本地路径已省略]'

  /**
   * 去掉可能出现在宿主文案里的本地路径（含 Windows 盘符、带空格路径、UNC、POSIX 与 ~ 家目录）与控制字符，绝不误伤 https:// 公开链接。
   * @param {unknown} value
   * @param {number} [limit]
   * @param {string} [placeholder] 路径占位符（默认用于社区 Issue 正文；分享体检单用 <local-path>）。
   */
  function sanitizeIssueText(value, limit, placeholder) {
    var text = typeof value === 'string' ? value : ''
    var token = typeof placeholder === 'string' && placeholder ? placeholder : REDACTED_PATH
    text = text.replace(/[\u0000-\u001F\u007F]/g, ' ')
    // 1. file:// 本地文件 URI：绝不能带出本机路径（https:// 不受影响）。
    text = text.replace(/file:\/\/[^\s"'`<>()\[\]{}，。；、]+/gi, token)
    // 2. 引号/反引号包裹的完整本地路径（含空格、括号目录名，如 'C:\\Program Files (x86)\\DSH'）。
    var localStart = '(?:[A-Za-z]:[\\\\/]|\\\\\\\\[^\\s\\\\/"\'`]+[\\\\/]|~[\\\\/]|\\/(?:Users|home|root|var|opt|etc|mnt|media|tmp|private|Applications|Library|Volumes|srv|workspace|data|usr|run|proc|sys|boot|dev|nix|snap)(?:\\/|$))'
    var quotedPath = new RegExp('(["\'`])' + localStart + '[\\s\\S]*?\\1', 'g')
    text = text.replace(quotedPath, function (_match, quote) { return quote + token + quote })
    // 3. UNC 路径（\\\\server\\share...）。
    text = text.replace(/\\\\[A-Za-z0-9._~@$%+=#!-]+(?:\\(?:[A-Za-z0-9._~@$%+=#!-]+(?:\s+[A-Za-z0-9._~@$%+=#!-]+){0,4}))*/g, token)
    // 4. Windows 盘符路径（允许带空格/括号的目录段，如 C:\\Program Files (x86)\\DSH\\secret.yml）。
    //    前缀排除字母数字下划线，避免误伤 URL/普通单词；https:// 不受影响。
    var winPath = /(^|[^A-Za-z0-9_])[A-Za-z]:[\\/](?:[^\s\\/"'`<>|，。；：、【】「」『』《》〈〉]+(?:\s+[^\s\\/"'`<>|，。；：、【】「」『』《》〈〉]+){0,4}[\\/])*[^\s"'`<>|，。；：、（）【】「」『』《》〈〉,;:)\]}]*/g
    text = text.replace(winPath, function (_match, prefix) { return prefix + token })
    // 5. 家目录 ~ 路径与 POSIX 敏感根路径（segment 允许空格，覆盖 /Users/Alice Smith/private）。
    var seg = '[^\\s"\'`<>|，。；：、（）【】「」『』《》〈〉,;:)\\]}]+'
    var posixSeg = seg + '(?:\\s+' + seg + '){0,4}'
    var posixRoot = /(^|[^A-Za-z0-9_.~%+\-/])\/(?:Users|home|root|var|opt|etc|mnt|media|tmp|private|Applications|Library|Volumes|srv|workspace|data|usr|run|proc|sys|boot|dev|nix|snap)(?:\/(?:SEG)(?:\/SEG)*)?/g
    text = text.replace(new RegExp(posixRoot.source.replace(/SEG/g, posixSeg)), function (_match, prefix) { return prefix + token })
    var homePath = new RegExp('(^|[^A-Za-z0-9_.~%+\\-/])~[\\\\/]' + posixSeg + '(?:' + '\\\\/' + posixSeg + ')*', 'g')
    text = text.replace(homePath, function (_match, prefix) { return prefix + token })
    // 6. 兜底：任意由「非 URL 字符 + /」开头的多段绝对 POSIX 路径（如 /app/secret、/srv/app/x）。
    //    前缀排除字母数字、点、波浪号、百分号、加号、减号和斜杠，因此 https:// 域名内的 /path 永不命中。
    text = text.replace(/(^|[^A-Za-z0-9_.~%+\-/])\/(?:[A-Za-z0-9._~@+-]+\/)+[A-Za-z0-9._~@+-]+/g, '$1' + token)
    // 7. 统一抹掉疑似凭据：Issue 预填与分享体检单共用同一脱敏管道，绝不让 token/Bearer/私钥带出。
    text = redactSecrets(text)
    text = text.replace(/\s+/g, ' ').trim()
    var max = typeof limit === 'number' && limit > 0 ? limit : 240
    return safeCodePointSlice(text, max)
  }

  /**
   * 生成「去仓库提 Issue」链接：GitHub / Gitee 用 /new?title=&body=，GitLab 用 /-/issues/new?issue[title]=&issue[description]=，
   * 其他 https 地址直接打开原链接。
   * 标题与正文均为 English + 中文双语对照，排版利落、信息精准，
   * 只包含公开的包名 / 版本号 / 兼容门禁事实，绝不含本地路径、配置或会话隐私。
   * @param {object} plugin
   * @param {object} context
   */
  function buildIssueLink(plugin, context) {
    var safe = safeIssuesUrl(plugin && plugin.issuesUrl)
    if (!safe) return null
    var settings = context || {}
    var runtimeVersion = sanitizeIssueText(settings.runtimeVersion || '', 40)
    var name = sanitizeIssueText((plugin && plugin.name) || (plugin && plugin.entryId) || 'plugin', 80)
    var version = sanitizeIssueText((plugin && plugin.version) || '', 40) || 'unknown'
    var compat = plugin && plugin.compat && typeof plugin.compat === 'object' ? plugin.compat : null
    var compatStatus = sanitizeIssueText((compat && compat.status) || '', 40) || 'unknown'
    var reason = sanitizeIssueText((compat && compat.reason) || '', 240)
    var repairHint = sanitizeIssueText((compat && compat.repairHint) || '', 200)
    var runtimeEn = runtimeVersion || 'unknown'
    var runtimeZh = runtimeVersion || '未知运行时'
    var gate = COMPAT_GATE_EXPLANATIONS[compatStatus] || null
    var gateEn = gate ? gate.en : 'the plugin did not pass the current DSH compatibility gate'
    var gateZh = gate ? gate.zh : '该插件未通过当前 DSH 的兼容门禁判定'
    var title = '[DSH Compat] ' + name + '@' + version + ' is incompatible with DSH ' + runtimeEn + ' / 暂不适配 DSH ' + runtimeZh
    var bodyLines = [
      '## English',
      '',
      '- **Plugin**: ' + name,
      '- **Current Version**: ' + version,
      '- **DSH Runtime**: ' + runtimeEn,
      '- **Compatibility Gate**: ' + compatStatus + ' — ' + gateEn,
      reason ? '- **Details**: ' + reason : null,
      '- **Expected**: Please update `engines.dsh` / the compatibility range to support DSH ' + runtimeEn + ' (including the stable release if applicable).',
      '',
      '## 中文',
      '',
      '- **插件**：' + name,
      '- **当前版本**：' + version,
      '- **DSH 运行时**：' + runtimeZh,
      '- **兼容门禁结论**：' + compatStatus + ' — ' + gateZh,
      reason ? '- **详情**：' + reason : null,
      '- **修复建议**：' + (repairHint || ('请更新 `engines.dsh` / 兼容区间以支持 DSH ' + runtimeZh + '（若适用，请一并包含正式版）。')),
      '',
      '---',
      '',
      'Auto-generated by DSH plugin "Plugin Slim (轻装)". Contains only public package metadata and compatibility gate results — no local paths, configs, or session data.',
      '',
      '本 Issue 由 DSH 插件「轻装」自动生成，仅包含公开的包名、版本号与兼容门禁判定结果，不含任何本地路径、配置或会话数据。',
    ]
    var body = bodyLines.filter(function (line) { return line !== null }).join('\n')
    // 总 URL 长度安全可控：按码点截断正文并剥离孤立代理项，绝不抛 URIError 或撑爆地址栏。
    if (Array.from(body).length > ISSUE_BODY_MAX_CHARS) body = safeCodePointSlice(body, ISSUE_BODY_MAX_CHARS)
    else body = safeCodePointSlice(body)
    var href = safe.href
    var isGitHubLike = safe.host === 'github.com' || safe.host === 'gitee.com'
    var isGitLab = safe.host === 'gitlab.com'
    if (isGitHubLike) {
      var repoRoot = href.replace(/\/issues(\/new)?\/?$/, '').replace(/\/new\/?$/, '')
      href = repoRoot + '/issues/new?title=' + encodeURIComponent(title) + '&body=' + encodeURIComponent(body)
    } else if (isGitLab) {
      var gitlabRoot = href.replace(/\/-\/issues(\/new)?\/?$/, '').replace(/\/new\/?$/, '')
      href = gitlabRoot + '/-/issues/new?issue[title]=' + encodeURIComponent(title) + '&issue[description]=' + encodeURIComponent(body)
    }
    return { href: href, title: title, body: body, host: safe.host, prefilled: isGitHubLike || isGitLab }
  }

  // ===== 功能性冲突与重合（v0.4）：前端只读展示层 =====
  // 三类重合的展示口径。判定与证据链全部由 lib/overlap.js 负责，前端绝不二次推断。
  var OVERLAP_KINDS = {
    'tool-conflict': { label: '工具撞名冲突', tone: 'danger', hint: '两个插件注册了同名工具，运行时可能互相顶掉。' },
    'native-overlap': { label: '原生能力重合', tone: 'warn', hint: '与基模或 DSH 内置的原生能力功能重合。' },
    'peer-overlap': { label: '同类功能多装', tone: 'info', hint: '功能介绍高度相似，同时装了多个同类插件。' },
  }

  // 四维证据链裁决 → 展示徽标。verdict 完全来自后端，前端只做文案映射，绝不自行升级或降级。
  var OVERLAP_VERDICTS = {
    'active-keep': { label: '高频使用 · 建议保留', tone: 'ok', hint: '近 30 天高频使用且没有明显报错，建议保留。' },
    'likely-redundant': { label: '高置信 · 建议淘汰', tone: 'danger', hint: '证据链支持淘汰：零调用、高报错，或与已开启的原生能力重合。' },
    'primary': { label: '推荐主将 · 保留', tone: 'ok', hint: '综合来源、活跃度与上下文体积，推荐保留为主将。' },
    'official-keep': { label: '官方组件 · 保留', tone: 'ok', hint: '官方发行组件在功能重合时优先保留；核心组件同时受锁定保护，不可休眠。' },
    'official-preferred': { label: '官方优先 · 建议休眠', tone: 'warn', hint: '同组官方组件已覆盖同类能力；轻装优先保留官方，该非官方重叠项可在确认影响后休眠。' },
    'review': { label: '需人工核对', tone: 'warn', hint: '证据不足（例如用量未知），需要你人工确认后再决定。' },
  }

  /**
   * 取体检报告里的冲突与重合分组。旧版缓存报告没有这个字段时安全降级为空数组，绝不报错。
   * @param {unknown} report
   * @returns {object[]}
   */
  function safeOverlapGroups(report) {
    if (!report || typeof report !== 'object') return []
    var groups = report.overlapGroups
    if (!Array.isArray(groups)) return []
    var list = []
    groups.forEach(function (group) {
      if (group && typeof group === 'object') list.push(group)
    })
    return list
  }

  /**
   * 取单个插件的重合提示。旧版报告缺 plugin.overlaps 时安全降级为空数组。
   * @param {unknown} plugin
   * @returns {object[]}
   */
  function safePluginOverlaps(plugin) {
    if (!plugin || typeof plugin !== 'object') return []
    var list = plugin.overlaps
    if (!Array.isArray(list)) return []
    var out = []
    list.forEach(function (item) {
      if (item && typeof item === 'object') out.push(item)
    })
    return out
  }

  /** 取分组内的成员列表（兼容缺失成员字段的旧数据）。 @param {unknown} group */
  function overlapGroupMembers(group) {
    if (!group || typeof group !== 'object') return []
    if (!Array.isArray(group.members)) return []
    var list = []
    group.members.forEach(function (member) {
      if (member && typeof member === 'object') list.push(member)
    })
    return list
  }

  /** 取分组内「建议淘汰」的成员 id 列表。 @param {unknown} group @returns {string[]} */
  function overlapRedundantIds(group) {
    if (!group || typeof group !== 'object') return []
    if (!Array.isArray(group.redundantEntryIds)) return []
    var list = []
    group.redundantEntryIds.forEach(function (id) {
      if (typeof id === 'string' && id && list.indexOf(id) === -1) list.push(id)
    })
    return list
  }

  /**
   * 从 report.plugins 提取 entryId -> version 映射表，供分组静默指纹加入成员版本签名。
   * @param {unknown} report
   * @returns {Record<string, string>}
   */
  function pluginVersionsMap(report) {
    var map = {}
    var list = report && Array.isArray(report.plugins) ? report.plugins : []
    list.forEach(function (plugin) {
      if (!plugin || typeof plugin !== 'object') return
      var id = typeof plugin.entryId === 'string' ? plugin.entryId.trim() : ''
      var ver = typeof plugin.version === 'string' ? plugin.version.trim() : ''
      if (id && ver) map[id] = ver
    })
    return map
  }

  /**
   * 分组静默指纹：group.id + 成员@版本签名。
   * 成员集合或任意成员版本变化都当新的一组，避免升级后引入的新重合被旧静默吞掉。
   * @param {unknown} group
   * @param {Record<string, string> | unknown} [versionSource] versionByEntryId 映射表或完整 report
   * @returns {string}
   */
  function overlapGroupFingerprint(group, versionSource) {
    if (!group || typeof group !== 'object') return ''
    var id = typeof group.id === 'string' ? group.id.trim() : ''
    if (!id) return ''
    var versions = versionSource && typeof versionSource === 'object'
      ? (Array.isArray(versionSource.plugins) ? pluginVersionsMap(versionSource) : versionSource)
      : {}
    var members = overlapGroupMembers(group)
      .map(function (member) {
        var entryId = String(member.entryId || '').trim()
        if (!entryId) return ''
        var ver = (typeof member.version === 'string' && member.version.trim()) || (typeof versions[entryId] === 'string' ? versions[entryId] : '')
        return ver ? entryId + '@' + ver : entryId
      })
      .filter(function (entryId) { return entryId })
      .sort()
    var unique = []
    members.forEach(function (entryId) { if (unique.indexOf(entryId) === -1) unique.push(entryId) })
    if (!unique.length) return id
    return id + '|' + unique.join(',')
  }

  var dismissedOverlapsCache = null

  /**
   * 读取本机已静默的重合分组指纹列表。
   * @returns {string[]}
   */
  function readDismissedOverlaps() {
    if (dismissedOverlapsCache) return dismissedOverlapsCache
    var list = []
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        var raw = window.localStorage.getItem(DISMISSED_OVERLAPS_KEY)
        if (raw) {
          var parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            parsed.forEach(function (item) {
              if (typeof item === 'string' && item && list.indexOf(item) === -1) list.push(item)
            })
          }
        }
      } catch (_) {
        list = []
      }
    }
    dismissedOverlapsCache = list
    return dismissedOverlapsCache
  }

  /**
   * 写入本机已静默的重合分组指纹列表（去重）。
   * @param {string[]} list
   * @returns {string[]}
   */
  function writeDismissedOverlaps(list) {
    var clean = []
    var source = Array.isArray(list) ? list : []
    source.forEach(function (item) {
      if (typeof item === 'string' && item && clean.indexOf(item) === -1) clean.push(item)
    })
    dismissedOverlapsCache = clean
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.setItem(DISMISSED_OVERLAPS_KEY, JSON.stringify(clean))
      } catch (_) {
        // Storage may be unavailable; the in-memory set still works for this session.
      }
    }
    return clean
  }

  /**
   * 该重合分组是否已被静默。
   * @param {unknown} group
   * @returns {boolean}
   */
  function isOverlapGroupDismissed(group) {
    var fingerprint = overlapGroupFingerprint(group)
    if (!fingerprint) return false
    var list = readDismissedOverlaps()
    return list.indexOf(fingerprint) !== -1
  }

  // 分享体检单里的敏感信息兜底：路径由 sanitizeIssueText 处理，这里再彻底抹掉私钥块、Bearer/JWT 与疑似密钥载荷。
  var SECRET_PATTERNS = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
    /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    /\bauthorization\b\s*[:=]\s*["']?(?:bearer\s+)?[^\s"',;\n]{4,}/gi,
    /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{12,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    // 变量名可带前缀/后缀与下划线（DEEPSEEK_API_KEY=、DB_PASSWORD=、access_token=、npm_token=）。
    /\b[A-Za-z0-9_-]*(?:api[_-]?key|apikey|secret|password|passwd|token|credential|private[_-]?key|access[_-]?key|session[_-]?id)[A-Za-z0-9_-]*\s*[:=]\s*["']?[^\s"',;\n]{4,}/gi,
    // Cookie / Set-Cookie 头与 cookie 赋值（sessionid=... 等）。
    /\b(?:set-cookie|cookie)\s*[:=]\s*[^\n]+/gi,
    /\b(?:sessionid|session_id|sid)\s*[:=]\s*["']?[^\s"',;\n]{4,}/gi,
  ]

  /**
   * 抹掉疑似密钥/令牌片段，让体检单可以放心外发。
   * @param {string} text
   * @returns {string}
   */
  function redactSecrets(text) {
    var value = typeof text === 'string' ? text : ''
    SECRET_PATTERNS.forEach(function (pattern) {
      value = value.replace(pattern, '<redacted>')
    })
    return value
  }

  /**
   * 中和自由文本里的 Markdown 链接与图片语法，防止分享体检单粘贴到外部平台时产生外链或追踪像素注入。
   * @param {string} text
   * @returns {string}
   */
  function stripMarkdownLinks(text) {
    var value = typeof text === 'string' ? text : ''
    return value
      .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, '$1')
      .replace(/\[([^\]]+)\]\(([^)]*)\)/g, '$1')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/&lt;local-path&gt;/g, '<local-path>')
      .replace(/&lt;redacted&gt;/g, '<redacted>')
  }

  // ===== 仓库链接：只放行受支持的代码托管域名 =====
  // 前后端都只认 https；拒绝带凭据、控制字符与超长 URL，绝不把任意 href 塞进 DOM。
  var REPO_HOST_LABELS = {
    'github.com': 'GitHub',
    'gitlab.com': '仓库',
    'gitee.com': '仓库',
  }

  /**
   * 规范化插件仓库链接；不合法时返回空串（调用方据此不渲染链接）。
   * @param {unknown} value
   * @returns {string}
   */
  function safeRepoUrl(value) {
    if (typeof value !== 'string') return ''
    var trimmed = value.trim()
    if (!trimmed || trimmed.length > 300) return ''
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) return ''
    var parsed
    try { parsed = new URL(trimmed) } catch (_) { return '' }
    if (parsed.protocol !== 'https:') return ''
    if (parsed.username || parsed.password) return ''
    var host = parsed.hostname.toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(REPO_HOST_LABELS, host)) return ''
    var path = parsed.pathname.replace(/\/+$/, '')
    if (!path || path === '/') return ''
    return 'https://' + host + path
  }

  /**
   * 仓库链接的展示文案：GitHub 显示「GitHub ↗」，GitLab / Gitee 显示「仓库 ↗」。
   * @param {unknown} value
   * @returns {string}
   */
  function repoLinkLabel(value) {
    var safe = safeRepoUrl(value)
    if (!safe) return '仓库'
    var host = safe.slice(8).split('/')[0]
    return REPO_HOST_LABELS[host] || '仓库'
  }

  /**
   * 轻装自身的「检查更新」请求体：固定只查 dsh-plugin-slim 一个包，强制刷新 npm packument。
   * @returns {{ packages: string[], force: boolean }}
   */
  function buildSelfUpdateCheckRequest() {
    return { packages: [SELF_PACKAGE_NAME], force: true, lightweight: true }
  }

  /** 总览「当前最值得做的事」：只产出真正 > 0 的待办项；全 0 时返回空数组（绝不用空黑框凑数）。 */
  function overviewTodoSpecs(data) {
    var d = data || {}
    var items = []
    var issueCount = number(d.issueCount)
    var overlapCount = number(d.overlapCount)
    var idle = number(d.idleHeavyPlugins)
    if (issueCount > 0) {
      var names = Array.isArray(d.issueNames) ? d.issueNames.filter(Boolean) : []
      items.push({
        id: 'compat', tone: 'danger', action: '去兼容排查 →',
        title: '有 ' + formatNumber(issueCount) + ' 个插件存在 DSH 兼容问题',
        detail: names.length ? '涉及：' + names.slice(0, 2).join('、') + (issueCount > 2 ? ' 等' : '') : '点击进入兼容排查，查看逐项原因与解法。',
      })
    }
    if (overlapCount > 0) {
      items.push({
        id: 'overlaps', tone: 'warn', action: '去清理重合 →',
        title: '发现 ' + formatNumber(overlapCount) + ' 组功能重合',
        // M2：后端 overlapReducibleTokens 已含 skillTokens；只加它一次，绝不重复计。
        detail: '涉及 ' + formatNumber(d.overlapPluginCount) + ' 个插件，可省 ~' + formatNumber(number(d.overlapTokens)) + ' tokens/轮。',
      })
    }
    if (idle > 0) {
      items.push({
        id: 'slim', tone: 'warn', action: '去休眠减负 →',
        title: '有 ' + formatNumber(idle) + ' 个吃灰插件近期 0 次调用',
        detail: '休眠后可省 ~' + formatNumber(d.idleHeavyTokens) + ' tokens/轮（' + formatNumber(d.idleHeavyTools) + ' 个常驻工具）。',
      })
    }
    if (d.dataComplete === false) {
      items.push({
        id: 'refresh', tone: 'info', action: '重新体检',
        title: '本次体检未读全数据',
        detail: '统计数字可能偏低；轻装不会把读不到的数据当成 0，也不会改动你的任何插件。',
      })
    }
    return items
  }

  /** 上下文大户 Top N：仅启用中插件，按 alwaysLoadedTokens + skillTokens 降序，过滤 0 负担。 */
  function topBurdenPlugins(plugins, limit) {
    var rows = (Array.isArray(plugins) ? plugins : []).filter(function (plugin) {
      return Boolean(plugin) && plugin.status !== 'sleeping' && pluginTotalContextTokens(plugin) > 0
    }).map(function (plugin) {
      return {
        entryId: plugin.entryId,
        name: plugin.name || plugin.entryId,
        toolTokens: number(plugin.alwaysLoadedTokens),
        skillTokens: pluginSkillTokens(plugin),
        totalTokens: pluginTotalContextTokens(plugin),
        tools: number(plugin.alwaysLoadedTools),
        skills: pluginSkillCount(plugin),
        pluginOrigin: resolvePluginOrigin(plugin),
        protected: plugin.protected === true || plugin.status === 'protected',
      }
    })
    rows.sort(function (a, b) { return b.totalTokens - a.totalTokens || String(a.name).localeCompare(String(b.name)) })
    var max = typeof limit === 'number' && limit > 0 ? limit : 5
    return rows.slice(0, max)
  }

  /** 写配置 + 热重载的按前预期说明（确认框 / 视图顶部统一口径）。 */
  var HOT_RELOAD_EXPECTATION = '执行后会写入配置文件并触发 DSH 热重载，期间其他按钮会暂时锁定数秒防冲突，完成后自动恢复。'
  var HOT_RELOAD_SHORT_NOTE = '会写入配置文件并触发 DSH 热重载，期间其他按钮暂锁数秒，完成后自动恢复'
  /** busy 持续达到该阈值时显现「停止等待并核对状态」逃生口。 */
  var BUSY_ESCAPE_DELAY_MS = 8000

  /** 从运行时版本号提取 minor 标签：'0.4.0-rc.1' → '0.4'；缺失/非法 → ''。 */
  function runtimeMinorLabel(runtimeVersion) {
    var matched = /^(\d+)\.(\d+)\.\d+/.exec(typeof runtimeVersion === 'string' ? runtimeVersion.trim() : '')
    return matched ? matched[1] + '.' + matched[2] : ''
  }

  /** 从运行时版本号提取对应的稳定版标签：'0.4.0-rc.1' → '0.4.0'；缺失/非法 → ''。 */
  function runtimeStableLabel(runtimeVersion) {
    var matched = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof runtimeVersion === 'string' ? runtimeVersion.trim() : '')
    return matched ? matched[1] + '.' + matched[2] + '.' + matched[3] : ''
  }

  /** 兼容徽标元数据：rc-risk 在拿到 runtimeVersion 时显示动态版本号，否则保持通用文案。 */
  function compatBadgeMeta(status, runtimeVersion) {
    var meta = COMPAT_BADGES[status]
    if (!meta || status !== 'rc-risk') return meta
    var minor = runtimeMinorLabel(runtimeVersion)
    var stable = runtimeStableLabel(runtimeVersion)
    if (!minor || !stable) return meta
    return Object.assign({}, meta, {
      label: minor + ' 正式版风险',
      hint: '当前预发布运行时还能用，但 DSH ' + stable + ' 正式版发布后可能失效。',
    })
  }

  /** busy 键 → 人话说明：正在做什么 + 为什么其他按钮暂时锁定。 */
  function busyExplain(busy) {
    var key = typeof busy === 'string' ? busy : ''
    var writeWhy = '为避免并发改写配置文件冲突，其他按钮暂时锁定几秒，完成后自动恢复。'
    if (key.indexOf('toggle:') === 0) return { title: '正在写入休眠/唤醒配置并等待 DSH 热重载…', why: writeWhy }
    if (key === 'sleep-idle') return { title: '正在批量写入休眠配置并等待 DSH 热重载…', why: writeWhy }
    if (key === 'undo') return { title: '正在撤销上一步配置写入并等待 DSH 热重载…', why: writeWhy }
    if (key.indexOf('deep-scan:') === 0 || key === 'batch-deep-scan') return { title: '正在执行深度扫描…', why: '扫描期间占用同一个任务锁，其他按钮暂时锁定，完成后自动恢复。' }
    if (key.indexOf('upgrade:') === 0 || key === 'upgrade-self') return { title: '正在升级插件并等待 DSH 热重载…', why: '升级期间为避免并发改动插件与配置，其他按钮暂时锁定，完成后自动恢复。' }
    if (key.indexOf('check-update:') === 0 || key === 'check-releases') return { title: '正在查询 npm 公开版本清单…', why: '查询期间占用同一个任务锁，其他按钮暂时锁定，完成后自动恢复。' }
    if (key === 'user-protect' || key.indexOf('user-protect:') === 0 || key.indexOf('protect:') === 0) return { title: '正在写入保护名单…', why: writeWhy }
    if (key === 'install-skill-slim') return { title: '正在安装技能包…', why: '安装期间为避免并发改动，其他按钮暂时锁定，完成后自动恢复。' }
    return { title: '正在执行上一项操作…', why: writeWhy }
  }

  /** 按钮被 busy 锁定时的具体原因（按 busy 类型给出精准解释）。 */
  function busyLockReason(busy) {
    var info = busyExplain(busy)
    return info.title.replace(/…$/, '') + '，请稍候数秒…（' + info.why + '）'
  }

  /** busy / loading 锁定原因；未锁定返回 ''。 */
  function actionLockReason(busy, loading) {
    if (busy) return busyLockReason(busy)
    if (loading === true) return '正在重新体检，读取完成前按钮暂时锁定，完成后自动恢复'
    return ''
  }

  /** 按钮禁用原因：让用户永远知道「为什么点不动」。 */
  function disabledReason(busy, patchWritable) {
    if (busy) return busyLockReason(busy)
    if (patchWritable === false) return '补丁文件当前不可写，请点击「重新体检」确认文件权限'
    return ''
  }

  /**
   * 休眠前是否需要二次确认（M20）：已启用且会影响到依赖插件或带界面面板时先确认。
   * PluginCard、详情抽屉、兼容排查三处必须共用这一份判定，避免口径分叉。
   */
  function needsSleepConfirm(plugin) {
    if (!plugin || plugin.pendingRestart === true) return false
    var configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled === true
    if (plugin.enabled !== true && configuredEnabled !== true) return false
    var dependents = Array.isArray(plugin.dependents) ? plugin.dependents : []
    return dependents.length > 0 || plugin.hasClientPanel === true
  }
  var CONCRETE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

  /**
   * 轻装自身的「一键自更新」请求体。版本号缺失或非具体 semver 时返回 null，绝不构造非法升级请求。
   * @param {unknown} version
   * @returns {{ entryId: string, version: string } | null}
   */
  function buildSelfUpgradeRequest(version) {
    if (typeof version !== 'string') return null
    var value = version.trim()
    if (!value || !CONCRETE_SEMVER_RE.test(value)) return null
    return { entryId: SELF_PACKAGE_NAME, version: value }
  }

  /**
   * 「仅重试失败项」的核对请求体：只带上失败包名，绝不重查已成功的条目。
   * @param {unknown} failedPackages
   * @returns {{ packages: string[], force: boolean } | null}
   */
  function buildFailedRetryRequest(failedPackages) {
    if (!Array.isArray(failedPackages)) return null
    var list = []
    failedPackages.forEach(function (item) {
      if (typeof item !== 'string') return
      var value = item.trim()
      if (!value || list.indexOf(value) !== -1) return
      list.push(value)
    })
    if (!list.length) return null
    return { packages: list, force: true }
  }

  /**
   * 旧版缓存报告判定：缺 overlapGroups / 缺 summary.selfUpdate / 自身版本号变更时都算过期。
   * @param {unknown} report
   * @param {unknown} liveSelfVersion
   * @returns {boolean}
   */
  function isStaleCachedReport(report, liveSelfVersion) {
    if (!report || typeof report !== 'object') return false
    if (!Array.isArray(report.overlapGroups)) return true
    if (!report.summary || typeof report.summary !== 'object') return true
    if (!report.summary.selfUpdate || typeof report.summary.selfUpdate !== 'object') return true
    var reportVersion = typeof report.summary.selfVersion === 'string' ? report.summary.selfVersion.trim() : ''
    var live = typeof liveSelfVersion === 'string' ? liveSelfVersion.trim() : ''
    if (live && reportVersion && live !== reportVersion) return true
    return false
  }

  /**
   * 兼容状态口径与后端 quick-check 一致（4 种门禁/风险状态）。
   * 仅当缓存报告比本次快检早至少 3 秒且实时快检结果与缓存报告矛盾时才触发一次后台复验，
   * 解决「休眠/改配置重启后，侧栏角标已归零而兼容页仍渲染旧 localStorage 缓存」的脱节问题。
   * @param {unknown} report
   * @param {unknown} quick
   * @returns {boolean}
   */
  function isCachedReportOutOfSyncWithQuick(report, quick) {
    if (!report || typeof report !== 'object' || !Array.isArray(report.plugins)) return false
    if (!quick || typeof quick !== 'object' || quick.enabled === false || quick.status !== 'ready') return false
    var data = quick.data
    if (!data || typeof data !== 'object' || data.degraded === true) return false
    var reportMs = typeof report.generatedAt === 'string' ? Date.parse(report.generatedAt) : NaN
    var quickIso = (typeof data.checkedAt === 'string' && data.checkedAt) || (typeof quick.checkedAt === 'string' ? quick.checkedAt : '')
    var quickMs = quickIso ? Date.parse(quickIso) : NaN
    if (!isFinite(reportMs) || !isFinite(quickMs) || quickMs - reportMs < 3000) return false
    var summary = report.summary && typeof report.summary === 'object' ? report.summary : {}
    var reportRuntime = typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion.trim() : ''
    var quickRuntime = typeof data.runtimeVersion === 'string' ? data.runtimeVersion.trim() : ''
    if (reportRuntime && quickRuntime && reportRuntime !== quickRuntime) return true
    var quickCount = typeof data.issueCount === 'number' && isFinite(data.issueCount) ? Math.max(0, Math.floor(data.issueCount)) : null
    if (quickCount === null) return false
    var liveCompatStatuses = { 'bundle-skipped': true, 'row-denied': true, 'load-failed': true, 'rc-risk': true }
    var reportIssueKeys = []
    report.plugins.forEach(function (plugin) {
      if (!plugin || typeof plugin !== 'object') return
      if (plugin.protected === true || plugin.status === 'protected' || plugin.userProtected === true || plugin.status === 'user-protected') return
      var st = plugin.compat && typeof plugin.compat.status === 'string' ? plugin.compat.status : ''
      if (liveCompatStatuses[st] === true) reportIssueKeys.push(String(plugin.entryId || plugin.name || '') + '|' + st)
    })
    if (quickCount !== reportIssueKeys.length) return true
    if (quickCount > 0 && Array.isArray(data.items) && data.items.length >= quickCount) {
      var quickKeys = data.items.map(function (item) {
        return String((item && (item.entryId || item.name)) || '') + '|' + String((item && item.compatStatus) || '')
      }).sort()
      var cachedKeys = reportIssueKeys.slice().sort()
      if (quickKeys.length !== cachedKeys.length) return true
      for (var i = 0; i < quickKeys.length; i += 1) {
        if (quickKeys[i] !== cachedKeys[i]) return true
      }
    }
    return false
  }

  /**
   * 插件的 Skills 清单；旧报告缺字段时安全降级为空数组。
   * @param {unknown} plugin
   * @returns {object[]}
   */
  function safeSkills(plugin) {
    if (!plugin || typeof plugin !== 'object') return []
    var list = plugin.skills
    if (!Array.isArray(list)) return []
    return list.filter(function (item) { return item && typeof item === 'object' && typeof item.name === 'string' })
  }

  /**
   * 搜索匹配唯一口径：插件名 / entryId / 简介 / 工具名 / Skills 名称与描述。
   * 「全部插件」的可管理清单与受保护组件搜索必须同源，避免出现
   * 「提示去全部插件看详情，但搜索框根本搜不到受保护插件」的断层。
   * @param {unknown} plugin
   * @param {string} needle 已 trim + toLocaleLowerCase 的关键词
   * @returns {boolean}
   */
  function pluginMatchesSearch(plugin, needle) {
    if (!needle) return true
    if (!plugin || typeof plugin !== 'object') return false
    var tools = Array.isArray(plugin.tools) ? plugin.tools.map(function (tool) { return (tool && tool.name) || '' }).join(' ') : ''
    var skills = safeSkills(plugin).map(function (skill) { return skill.name + ' ' + (skill.description || '') }).join(' ')
    return String(plugin.name || '').toLocaleLowerCase().indexOf(needle) !== -1 ||
      String(plugin.entryId || '').toLocaleLowerCase().indexOf(needle) !== -1 ||
      String(plugin.description || '').toLocaleLowerCase().indexOf(needle) !== -1 ||
      tools.toLocaleLowerCase().indexOf(needle) !== -1 ||
      skills.toLocaleLowerCase().indexOf(needle) !== -1
  }

  /**
   * 同包（DSH 组合包）的其它 loader 行。只用于解释「已休眠」是行级：
   * 同一组合包的共享行/其它组件可能仍启用；旧报告没有 bundleName 时返回 []。
   */
  function bundleSiblingPeers(plugin, allPlugins) {
    if (!plugin || typeof plugin !== 'object') return []
    var bundleName = typeof plugin.bundleName === 'string' ? plugin.bundleName : ''
    if (bundleName === '' || !Array.isArray(allPlugins)) return []
    return allPlugins.filter(function (other) {
      return other && other.entryId !== plugin.entryId && other.bundleName === bundleName
    })
  }

  function bundleActiveSiblingPeers(plugin, allPlugins) {
    return bundleSiblingPeers(plugin, allPlugins).filter(function (other) { return other.enabled === true })
  }

  function bundleActiveSiblingCountOf(plugin, allPlugins) {
    var count = bundleActiveSiblingPeers(plugin, allPlugins).length
    var reported = number(plugin && plugin.bundleActiveSiblingCount)
    return reported > count ? reported : count
  }

  function isBundleSleepablePeer(peer) {
    return Boolean(peer) && peer.protected !== true && peer.userProtected !== true && peer.canToggle !== false &&
      peer.status !== 'protected' && peer.status !== 'user-protected'
  }

  function bundlePeerLabel(peer) {
    if (!peer) return '未命名组件'
    var name = peer.name || peer.entryId || '未命名组件'
    if (peer.entryId && peer.entryId !== name) return name + '（' + peer.entryId + '）'
    return name
  }

  function bundlePeerStateLabel(peer) {
    if (!peer) return '未知'
    if (peer.enabled === true) return '运行中'
    if (peer.status === 'sleeping') return '已休眠'
    if (peer.status === 'unloaded') return '未加载'
    var meta = STATUS[peer.status]
    return meta && meta.label ? meta.label : '未运行'
  }

  /** 选中插件所在同包、仍启用的兄弟行并集（已排除被选中的行）。 */
  function bundleActiveSiblingPeersFor(selected, allPlugins) {
    var chosenIds = {}
    ;(Array.isArray(selected) ? selected : []).forEach(function (plugin) {
      if (plugin && typeof plugin.entryId === 'string' && plugin.entryId !== '') chosenIds[plugin.entryId] = true
    })
    var seen = {}
    var peers = []
    ;(Array.isArray(selected) ? selected : []).forEach(function (plugin) {
      bundleActiveSiblingPeers(plugin, allPlugins).forEach(function (peer) {
        if (!peer || typeof peer.entryId !== 'string' || peer.entryId === '' || chosenIds[peer.entryId] === true || seen[peer.entryId] === true) return
        seen[peer.entryId] = true
        peers.push(peer)
      })
    })
    return peers
  }

  /** 选中插件所在同包、仍启用且可休眠的兄弟行（用于确认框的可选一并休眠）。 */
  function bundleSleepExtrasFor(selected, allPlugins) {
    return bundleActiveSiblingPeersFor(selected, allPlugins).filter(isBundleSleepablePeer)
  }

  /**
   * 插件的 Skills 提示词 Token 估算；旧报告缺字段时按清单实时求和兜底。
   * @param {unknown} plugin
   * @returns {number}
   */
  function pluginSkillTokens(plugin) {
    if (!plugin || typeof plugin !== 'object') return 0
    if (typeof plugin.skillTokens === 'number' && isFinite(plugin.skillTokens)) return Math.max(0, plugin.skillTokens)
    return safeSkills(plugin).reduce(function (sum, skill) {
      return sum + (typeof skill.estimatedTokens === 'number' && isFinite(skill.estimatedTokens) ? Math.max(0, skill.estimatedTokens) : 0)
    }, 0)
  }

  /**
   * 插件的 Skills 数量；旧报告缺字段时按清单长度兜底。
   * @param {unknown} plugin
   * @returns {number}
   */
  function pluginSkillCount(plugin) {
    if (!plugin || typeof plugin !== 'object') return 0
    if (typeof plugin.skillCount === 'number' && isFinite(plugin.skillCount)) return Math.max(0, plugin.skillCount)
    return safeSkills(plugin).length
  }

  /**
   * 插件的上下文总量（常驻工具 Token + Skills 提示词 Token）。
   * @param {unknown} plugin
   * @returns {number}
   */
  function pluginTotalContextTokens(plugin) {
    if (!plugin || typeof plugin !== 'object') return 0
    if (typeof plugin.totalContextTokens === 'number' && isFinite(plugin.totalContextTokens)) return Math.max(0, plugin.totalContextTokens)
    return number(plugin.alwaysLoadedTokens) + pluginSkillTokens(plugin)
  }

  /**
   * 休眠减负视图与 sleep 成功横幅共用的「预计节省」口径：按「剩余启用提供者」精确计算共享工具。
   *
   * 后端的 summary.alwaysLoadedTools / alwaysLoadedTokens 是全局唯一工具表（lib/checkup.js 的 globalTools 按 name 去重）：
   * 两个插件注册同名工具时只算一次。旧前端按插件把 alwaysLoadedTools/Tokens 逐行相加，
   * 共享工具会被重复计税（总量 24、两个插件各报 24 → 显示省 48 → 休眠后 0），与总账口径冲突。
   *
   * 口径：
   * - 先从 allPlugins 收集「未选中且仍在启用」的插件（enabled === true，含 protected/active/heavy-unknown 等）
   *   所注册的非 deferred 工具名作为 remainingToolNames：这些工具休眠后仍由其他启用插件提供，
   *   全局总账不会下降，因此不计入节省（只选共享对中一个时省 0，而不是 24/48）；
   * - 选中插件的 tools 里 deferred !== true 的工具，跳过 remainingToolNames 与已计过的同名工具后
   *   累加 estimatedTokens 与工具数；未传 allPlugins（或非数组）时保持旧行为，只在选中插件内部按 name 去重；
   * - tools 缺失/为空的旧报告或测试夹具回退旧口径（累加 alwaysLoadedTools/Tokens 兜底）；
   * - Skills 提示词仍按插件逐项求和（不同插件的 Skills 不共享）；
   * - 兜底口径可能把共享工具加两遍：展示值一律截断到 beforeTokens，
   *   保证 afterTokens ≥ 0、savedPercent ≤ 100，绝不出现「省 48 > 总量 24」。
   *
   * @param {unknown} chosen 选中的插件列表
   * @param {number} beforeTokens 减负前每轮上下文总量（常驻工具 + Skills）
   * @param {unknown} [allPlugins] 全量插件列表（report.plugins）；传入后按剩余启用提供者精确扣减共享工具
   * @returns {{ savedTools: number, savedTokens: number, savedSkillTokens: number, savedTotal: number, afterTokens: number, savedPercent: number }}
   */
  function computeSelectionSavings(chosen, beforeTokens, allPlugins) {
    var before = Math.max(0, number(beforeTokens))
    var list = Array.isArray(chosen) ? chosen.filter(function (plugin) { return plugin && typeof plugin === 'object' }) : []
    var selectedIds = {}
    list.forEach(function (plugin) {
      if (typeof plugin.entryId === 'string' && plugin.entryId) selectedIds[plugin.entryId] = true
    })
    // 剩余启用提供者：未选中、仍在运行（enabled === true）且不是已休眠/未加载的插件。
    // 它们注册的同名工具在休眠所选插件后仍留在全局总账里，不能算成省下。
    var remainingToolNames = {}
    if (Array.isArray(allPlugins)) {
      allPlugins.forEach(function (plugin) {
        if (!plugin || typeof plugin !== 'object' || plugin.enabled !== true) return
        if (plugin.status === 'sleeping' || plugin.status === 'unloaded') return
        if (list.indexOf(plugin) !== -1) return
        if (typeof plugin.entryId === 'string' && plugin.entryId && selectedIds[plugin.entryId] === true) return
        var tools = Array.isArray(plugin.tools) ? plugin.tools : []
        tools.forEach(function (tool) {
          if (!tool || tool.deferred === true) return
          var name = typeof tool.name === 'string' ? tool.name : ''
          if (name) remainingToolNames[name] = true
        })
      })
    }
    var seenToolNames = {}
    var savedTools = 0
    var savedTokens = 0
    var savedSkillTokens = 0
    list.forEach(function (plugin) {
      savedSkillTokens += Math.max(0, pluginSkillTokens(plugin))
      var tools = Array.isArray(plugin.tools) ? plugin.tools : []
      if (tools.length === 0) {
        // 旧夹具/mock 没有逐工具明细：保留旧口径兜底，不凭空归零。
        savedTools += Math.max(0, number(plugin.alwaysLoadedTools))
        savedTokens += Math.max(0, number(plugin.alwaysLoadedTokens))
        return
      }
      tools.forEach(function (tool) {
        if (!tool || tool.deferred === true) return
        var name = typeof tool.name === 'string' ? tool.name : ''
        if (!name || Object.prototype.hasOwnProperty.call(seenToolNames, name)) return
        if (Object.prototype.hasOwnProperty.call(remainingToolNames, name)) return
        seenToolNames[name] = true
        savedTools += 1
        savedTokens += Math.max(0, number(tool.estimatedTokens))
      })
    })
    // 兜底口径或异常数据下逐插件之和可能超过全局总账：截断到 beforeTokens，绝不显示负数或 >100%。
    savedTokens = Math.min(savedTokens, before)
    var savedTotal = Math.min(savedTokens + savedSkillTokens, before)
    var afterTokens = Math.max(0, before - savedTotal)
    var savedPercent = before > 0 ? Math.min(100, Math.round((savedTotal / before) * 1000) / 10) : 0
    return {
      savedTools: savedTools,
      savedTokens: savedTokens,
      savedSkillTokens: savedSkillTokens,
      savedTotal: savedTotal,
      afterTokens: afterTokens,
      savedPercent: savedPercent,
    }
  }

  /**
   * 生成「可分享的脱敏体检单」Markdown。
   * 纯函数：不读 DOM、不读 localStorage、不发任何网络请求。
   * 所有自由文本一律经过 sanitizeIssueText 脱敏 + 密钥兜底，绝不外泄本地路径与凭据。
   * @param {unknown} report 体检报告
   * @param {object} [options] { generatedAt, maxIssues, maxGroups }
   * @returns {string}
   */
  function buildShareableCheckupMarkdown(report, options) {
    var settings = options && typeof options === 'object' ? options : {}
    var source = report && typeof report === 'object' ? report : null
    var summary = source && source.summary && typeof source.summary === 'object' ? source.summary : {}
    var plugins = source && Array.isArray(source.plugins) ? source.plugins : []
    var groups = safeOverlapGroups(source)
    var maxIssues = typeof settings.maxIssues === 'number' && settings.maxIssues > 0 ? settings.maxIssues : 12
    var maxGroups = typeof settings.maxGroups === 'number' && settings.maxGroups > 0 ? settings.maxGroups : 8

    function clean(value, limit) {
      var pre = redactSecrets(typeof value === 'string' ? value : '')
      var safe = stripMarkdownLinks(sanitizeIssueText(pre, limit, SHAREABLE_PATH_TOKEN))
      return redactSecrets(safe)
    }
    var label = clean(windowLabel(summary), 40) || '近 30 天'

    function line(text) { lines.push(text) }

    var lines = []
    line('# 轻装 · 插件体检单')
    line('')
    line('> 本体检单由 dsh-plugin-slim 在本机纯本地生成：不含任何本地路径、用户名、配置内容或密钥，全程零网络请求。')
    line('')

    // ===== 一、运行时与版本 =====
    line('## 一、运行时与版本')
    line('')
    line('- DSH 运行时：' + (clean(summary.runtimeVersion, 40) || '未知'))
    line('- 轻装版本：' + (clean(summary.selfVersion, 40) ? 'v' + clean(summary.selfVersion, 40) : '未知'))
    var stamp = typeof settings.generatedAt === 'string' && settings.generatedAt
      ? settings.generatedAt
      : (source && typeof source.generatedAt === 'string' ? source.generatedAt : '')
    if (stamp) line('- 体检时间：' + clean(stamp, 40))
    line('')

    // ===== 二、常驻 Token 账本 =====
    line('## 二、常驻 Token 账本')
    line('')
    line('- 当前每轮常驻工具：' + formatNumber(summary.alwaysLoadedTools) + ' 个（约 ' + formatNumber(summary.alwaysLoadedTokens) + ' tokens）')
    line('- 其中按需加载：' + formatNumber(summary.deferredTools) + ' 个（不占每轮常驻上下文）')
    line('- 建议休眠可省：' + formatNumber(summary.idleHeavyPlugins) + ' 个吃灰插件 / ' + formatNumber(summary.idleHeavyTools) + ' 个常驻工具（约 ' + formatNumber(summary.idleHeavyTokens) + ' tokens，约 ' + formatNumber(summary.reduciblePercent) + '%）')
    line('')

    // ===== 二之二、Skills 提示词账本（与常驻工具并列的第二本账） =====
    var summarySkills = typeof summary.totalSkills === 'number' && isFinite(summary.totalSkills) ? Math.max(0, summary.totalSkills) : 0
    var summarySkillTokens = typeof summary.totalSkillTokens === 'number' && isFinite(summary.totalSkillTokens) ? Math.max(0, summary.totalSkillTokens) : 0
    if (!summarySkills && !summarySkillTokens) {
      plugins.forEach(function (plugin) {
        if (!plugin || typeof plugin !== 'object') return
        if (plugin.status === 'sleeping') return
        summarySkills += pluginSkillCount(plugin)
        summarySkillTokens += pluginSkillTokens(plugin)
      })
    }
    line('### Skills 提示词账本')
    line('')
    line('- 插件 Skills 总数：' + formatNumber(summarySkills) + ' 个')
    line('- Skills 提示词体积：约 ' + formatNumber(summarySkillTokens) + ' tokens（SKILL.md frontmatter 每轮注入）')
    line('- 双账本合计（常驻工具 + Skills 提示词）：约 ' + formatNumber(number(summary.alwaysLoadedTokens) + summarySkillTokens) + ' tokens')
    var skillPlugins = plugins.filter(function (plugin) {
      return plugin && typeof plugin === 'object' && pluginSkillCount(plugin) > 0
    })
    if (skillPlugins.length) {
      line('- 含 Skills 的插件：' + skillPlugins.slice(0, 8).map(function (plugin) {
        return (clean(plugin.name || plugin.entryId, 80) || '未命名插件') + '（' + formatNumber(pluginSkillCount(plugin)) + ' 个 / 约 ' + formatNumber(pluginSkillTokens(plugin)) + ' tokens）'
      }).join('、') + (skillPlugins.length > 8 ? ' 等 ' + formatNumber(skillPlugins.length) + ' 个' : ''))
    }
    line('')

    // ===== 三、DSH 版本兼容排查 =====
    line('## 三、DSH 版本兼容排查')
    line('')
    var compatIssueCount = number(summary.compatIssueCount)
    line('- 需排查插件：' + formatNumber(compatIssueCount) + ' 个（门禁跳过、加载未激活、正式版风险）')
    var issueRows = []
    plugins.forEach(function (plugin) {
      if (!plugin || typeof plugin !== 'object') return
      var compat = plugin.compat && typeof plugin.compat === 'object' ? plugin.compat : null
      var status = compat && typeof compat.status === 'string' ? compat.status : ''
      if (!status || status === 'ok' || status === 'sleeping') return
      var meta = compatBadgeMeta(status, summary && summary.runtimeVersion)
      var reason = clean(compat.reason, 200)
      issueRows.push('- ' + (clean(plugin.name || plugin.entryId, 80) || '未命名插件') + ' · ' + (meta ? meta.label : clean(status, 40)) + (reason ? '：' + reason : ''))
    })
    if (issueRows.length) {
      issueRows.slice(0, maxIssues).forEach(function (row) { line(row) })
      if (issueRows.length > maxIssues) line('- …… 另有 ' + formatNumber(issueRows.length - maxIssues) + ' 个同类问题已省略')
    } else {
      line('- 当前未发现需要排查的兼容性问题。')
    }
    line('')

    // ===== 四、冲突与重合 =====
    line('## 四、冲突与重合')
    line('')
    if (!groups.length) {
      line('- 未发现工具撞名、原生能力重合或同类功能多装。')
    } else {
      var toolConflict = groups.filter(function (group) { return group.kind === 'tool-conflict' }).length
      var nativeOverlap = groups.filter(function (group) { return group.kind === 'native-overlap' }).length
      var peerOverlap = groups.filter(function (group) { return group.kind === 'peer-overlap' }).length
      line('- 共 ' + formatNumber(groups.length) + ' 组（工具撞名 ' + formatNumber(toolConflict) + ' · 原生能力重合 ' + formatNumber(nativeOverlap) + ' · 同类功能多装 ' + formatNumber(peerOverlap) + '）')
      groups.slice(0, maxGroups).forEach(function (group) {
        var kind = OVERLAP_KINDS[group.kind]
        var title = clean(group.title, 120) || (kind ? kind.label : '功能重合')
        line('')
        line('### ' + title)
        var summaryText = clean(group.summary, 240)
        if (summaryText) line('- 概述：' + summaryText)
        var features = Array.isArray(group.matchedFeatures) ? group.matchedFeatures : []
        if (features.length) {
          line('- 共同命中功能点：' + features.slice(0, 5).map(function (item) { return clean(item, 40) }).filter(Boolean).join('、'))
        }
        var native = group.nativeTarget && typeof group.nativeTarget === 'object' ? group.nativeTarget : null
        if (native) {
          var nativeLabel = clean(native.label, 120) || '原生能力'
          if (native.enabledInHost === true) {
            line('- 原生能力状态：当前已开启（' + nativeLabel + '）')
          } else {
            var note = clean(native.note, 160)
            line('- 原生能力状态：DSH 已内置但当前未开启（' + nativeLabel + '）' + (note ? ' · ' + note : ''))
          }
        }
        var keepWhen = clean(group.keepWhen, 240)
        if (keepWhen) line('- 保留场景：' + keepWhen)
      })
      if (groups.length > maxGroups) line('')
      if (groups.length > maxGroups) line('- …… 另有 ' + formatNumber(groups.length - maxGroups) + ' 组重合已省略')
    }
    line('')

    // ===== 五、时代分布 =====
    line('## 五、时代分布')
    line('')
    var eraCounts = { 'pre-v4': 0, 'pre-v41': 0, 'post-v41': 0, unknown: 0 }
    var thresholds = milestoneThresholds(summary)
    var eraRows = plugins.filter(function (plugin) {
      return plugin && plugin.protected !== true && plugin.status !== 'protected' && plugin.userProtected !== true && plugin.status !== 'user-protected'
    })
    eraRows.forEach(function (plugin) {
      var bucket = eraBucketOf(plugin, thresholds)
      eraCounts[bucket] = (eraCounts[bucket] || 0) + 1
    })
    ERA_BUCKETS.forEach(function (bucket) {
      line('- ' + bucket.label + '：' + formatNumber(eraCounts[bucket.id] || 0) + ' 个')
    })
    var milestones = Array.isArray(summary.milestones) ? summary.milestones : []
    if (milestones.length) {
      line('')
      line('- 时代锚点：' + milestones.map(function (milestone) {
        return (milestone && clean(milestone.label, 60) || '未命名') + '（' + (milestone && clean(milestone.date, 20) || '') + '）'
      }).join('、'))
    }
    line('')
    line('---')
    line('')
    line('本单仅包含公开版本号、统计数字与功能描述；不含任何本地路径、配置文件内容、会话数据或密钥。统计口径：' + label + '。')
    return lines.join('\n')
  }

  // 顶层只保留 5 个「行动导向」Tab；「待确认」仅在真有 heavy-unknown 时按需出现。
  // 常年挂 0 的标签一律不渲染，避免满屏噪音。
  var FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'issues', label: '需排查' },
    { id: 'idle', label: '建议休眠' },
    { id: 'sleeping', label: '已休眠' },
    { id: 'protected', label: '已保护' },
  ]

  // 「待确认」按需插入到「建议休眠」之后。
  var OPTIONAL_FILTERS = [
    { id: 'unknown', label: '待确认' },
  ]

  // ===== 任务单 18 · 3 层工作台的模块级常量（视图名由用户亲自拍板，严禁改动） =====
  // 5 个一级视图导航。
  var WORKBENCH_VIEWS = [
    { id: 'overview', label: '总览' },
    { id: 'slim', label: '休眠减负' },
    { id: 'overlaps', label: '功能重合' },
    { id: 'compat', label: '兼容排查' },
    { id: 'all', label: '全部插件' },
  ]

  // 体检/核对全过程动效的分阶段文案（执行单 + 总规格两套措辞都保留）。
  var SCAN_STAGE_TEXTS = [
    { text: '正在读取插件、工具与 Skills 清单…', detail: '正在读取插件、工具与 Skills 清单' },
    { text: '正在检测功能重合与版本兼容…', detail: '正在分析功能重合与版本兼容' },
    { text: '正在生成体检结论…', detail: '正在汇总体检报告' },
  ]

  // 兼容排查视图的严重度分组。
  var COMPAT_VIEW_GROUPS = [
    { id: 'incompatible', label: '不兼容当前 DSH', tone: 'danger', statuses: ['bundle-skipped', 'row-denied'] },
    { id: 'load-failed', label: '加载未激活', tone: 'danger', statuses: ['load-failed'] },
    { id: 'rc-risk', label: '正式版风险', tone: 'warn', statuses: ['rc-risk'] },
    { id: 'exempted', label: '已风险豁免', tone: 'info', statuses: ['exempted'] },
    // 高报错摩擦的插件即使门禁状态为 ok 也算待排查；单独成组，避免角标计数与列表不一致（红队 P1-7）。
    { id: 'friction', label: '高报错摩擦', tone: 'warn', statuses: [], highFriction: true },
  ]

  // 全部插件视图的多维快速筛选胶囊。
  var ALL_PLUGIN_CHIPS = [
    { id: 'all', label: '全部' },
    { id: 'enabled', label: '已启用' },
    { id: 'sleeping', label: '已休眠' },
    { id: 'tools', label: '含常驻工具' },
    { id: 'skills', label: '含 Skills' },
    { id: 'protected', label: '已保护' },
  ]

  // 时代代际分桶：与 lib/compat.js 的 MILESTONES 锚点一一对应。
  var ERA_BUCKETS = [
    { id: 'pre-v4', label: 'V4 时代前', tone: 'danger', hint: '发布于 DeepSeek-V4 时代之前，属于旧模型时代的脚手架。' },
    { id: 'pre-v41', label: 'V4.1 原生套件前', tone: 'warn', hint: '发布于 DeepSeek-V4.1 原生套件之前，同类旧外挂可能已被原生能力覆盖。' },
    { id: 'post-v41', label: 'V4.1 后新时代', tone: 'ok', hint: '发布于 V4.1 原生套件之后，属于新时代的插件。' },
    { id: 'unknown', label: '未收录/本地', tone: 'info', hint: '未收录到 npm 公开发布时间（多为本地安装或自研插件），不参与代际判定。' },
  ]

    // 主题变量：面板根容器与右侧抽屉容器共用同一套变量，保证抽屉配色与面板完全一致。
  var THEME_VARS = '--ps-f-bg:#f6f8f7;--ps-f-card:#fff;--ps-f-soft:#f0f4f1;--ps-f-text:#1c2923;--ps-f-text2:#5b6b63;--ps-f-text3:#617168;--ps-f-border:#dce4df;--ps-f-accent:#287854;--ps-f-accent2:#1f6244;--ps-f-onaccent:#fff;--ps-f-focus:#3b956d;--ps-f-warn:#9a5a08;--ps-f-warnbg:#fff6e5;--ps-f-warnline:#eed8ae;--ps-f-info:#326c9b;--ps-f-infobg:#eef6fc;--ps-f-success:#23724d;--ps-f-successbg:#edf8f1;--ps-f-danger:#a13f3f;--ps-f-dangerbg:#fff2f1;--ps-f-brandtint:rgba(40,120,84,.12);--ps-f-brandline:rgba(40,120,84,.34);--ps-bg:var(--bg-primary,var(--dsw-alias-bg-base,var(--ps-f-bg)));--ps-card:var(--bg-secondary,var(--ps-f-card));--ps-soft:var(--bg-tertiary,var(--ps-f-soft));--ps-text:var(--text-primary,var(--dsw-alias-label-primary,var(--ps-f-text)));--ps-text2:var(--text-secondary,var(--dsw-alias-label-secondary,var(--ps-f-text2)));--ps-text3:var(--text-tertiary,var(--dsw-alias-label-tertiary,var(--ps-f-text3)));--ps-border:var(--border-color,var(--dsw-alias-border-l2,var(--ps-f-border)));--ps-accent:var(--ps-f-accent);--ps-focus:var(--ps-f-focus);--ps-f-sheen:rgba(255,255,255,.72);--ps-f-glow:rgba(40,120,84,.26);--ps-f-beam:rgba(20,102,66,.62);--ps-f-flow1:rgba(40,120,84,.22);--ps-f-flow2:rgba(196,138,24,.18);--ps-f-shadow:rgba(14,30,22,.22);--ps-sheen:var(--ps-f-sheen);--ps-glow:var(--ps-f-glow);--ps-hair:rgba(16,28,22,.08);--ps-hair2:rgba(16,28,22,.16);--ps-elev:0 1px 2px rgba(16,28,22,.04),0 10px 26px -14px rgba(16,28,22,.20);--ps-elev-hi:0 2px 5px rgba(16,28,22,.07),0 22px 44px -18px rgba(16,28,22,.30);--ps-inner:inset 0 1px 0 rgba(255,255,255,.7);--ps-ease:cubic-bezier(.2,.8,.2,1)'

  var STYLE_TEXT = `.ps-root{${THEME_VARS};display:flex;flex-direction:column;gap:16px;box-sizing:border-box;width:100%;max-width:none;min-width:0;height:100%;min-height:100%;max-height:100%;margin:0;padding:0;gap:0;color:var(--ps-text);background:var(--ps-bg);font:13px/1.55 var(--font-family,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif));container-type:inline-size;container-name:plugin-slim;overflow:hidden;--ps-hair:rgba(16,28,22,.08);--ps-hair2:rgba(16,28,22,.16);--ps-elev:0 1px 2px rgba(16,28,22,.04),0 10px 26px -14px rgba(16,28,22,.20);--ps-elev-hi:0 2px 5px rgba(16,28,22,.07),0 22px 44px -18px rgba(16,28,22,.30);--ps-inner:inset 0 1px 0 rgba(255,255,255,.7);--ps-ease:cubic-bezier(.2,.8,.2,1)}
/* ===== 真实宿主防坍缩：定高弹性容器里所有直接子项都禁止被压缩 ===== */
/* DSH Desktop 的 SLOT_MAIN 是固定视口高度的弹性容器。.ps-hero（三维健康驾驶舱）/.ps-upgrade/.ps-details 自身 overflow:hidden，min-height:auto 会退化成 0，在定高列容器里会被弹性压成 2px 细线。 */
.ps-root>*{flex-shrink:0}
/* 插件清单是列向 flex 容器，卡片同样 overflow:hidden，一并禁止被压缩。 */
.ps-root .ps-plugins>*{flex-shrink:0}
:root[data-theme="dark"] .ps-root,:root.dark .ps-root,.ps-root[data-theme="dark"],:root[data-theme="dark"] .ps-drawerhost,:root.dark .ps-drawerhost,.ps-drawerhost[data-theme="dark"]{--ps-f-bg:#111713;--ps-f-card:#18201b;--ps-f-soft:#202a23;--ps-f-text:#e5ede8;--ps-f-text2:#a8b8ae;--ps-f-text3:#8fa096;--ps-f-border:#344239;--ps-f-accent:#79c9a1;--ps-f-accent2:#9bdcb9;--ps-f-onaccent:#10271b;--ps-f-focus:#8fd7b2;--ps-f-warn:#efbe6a;--ps-f-warnbg:#302719;--ps-f-warnline:#66502a;--ps-f-info:#8abde4;--ps-f-infobg:#1b2a36;--ps-f-success:#8bd2ac;--ps-f-successbg:#1b2d23;--ps-f-danger:#efa3a0;--ps-f-dangerbg:#352220;--ps-f-brandtint:rgba(121,201,161,.14);--ps-f-brandline:rgba(121,201,161,.36);--ps-f-sheen:rgba(255,255,255,.18);--ps-f-glow:rgba(121,201,161,.20);--ps-f-beam:rgba(121,201,161,.52);--ps-f-flow1:rgba(121,201,161,.26);--ps-f-flow2:rgba(239,190,106,.20);--ps-f-shadow:rgba(0,0,0,.55)}
.ps-root *{box-sizing:border-box}
.ps-root button,.ps-root input{font:inherit}
.ps-root button{cursor:pointer}
.ps-root button:disabled{cursor:not-allowed;opacity:.55}
.ps-root button:focus-visible,.ps-root input:focus-visible,.ps-root summary:focus-visible,.ps-root a:focus-visible,.ps-root [tabindex]:focus-visible{outline:2px solid var(--ps-focus);outline-offset:2px}
.ps-root a{color:var(--ps-accent);text-decoration:none}
.ps-root a:hover{text-decoration:underline}
.ps-root .ps-icon{display:block;flex:0 0 auto}
.ps-root .ps-header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:nowrap}
.ps-root .ps-brand{display:flex;align-items:flex-start;gap:12px;min-width:0}
.ps-root .ps-titleline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ps-root .ps-subtitle{margin:4px 0 0;color:var(--ps-text2);font-size:12px}
.ps-root .ps-zerobadge:before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}
.ps-root .ps-headactions{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;justify-content:flex-end}
.ps-root .ps-scanage{color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ps-root .ps-eyebrow{display:flex;align-items:center;gap:8px;margin-bottom:8px;color:var(--ps-accent);font-size:12px;font-weight:700;letter-spacing:.08em}
.ps-root .ps-heronote{margin:8px 0 0;color:var(--ps-text2);font-size:12px}
.ps-root .ps-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:20px}
.ps-root .ps-statlabel{color:var(--ps-text2);font-size:12px}
.ps-root .ps-statvalue{margin-top:4px;font-size:30px;line-height:1.25;font-weight:720;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.ps-root .ps-statvalue small{font-size:12px;font-weight:550;letter-spacing:0}
.ps-root .ps-statnote{margin-top:4px;color:var(--ps-text2);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.ps-root .ps-primaryaction{margin-top:16px}
.ps-root .ps-primaryaction .ps-btn{min-height:40px;padding:10px 16px;font-weight:650}
.ps-root .ps-degraded{margin-bottom:18px;padding:12px 14px;border:1px solid var(--ps-f-warnline);border-radius:10px;background:var(--ps-f-warnbg)}
.ps-root .ps-degraded-title{margin:0;color:var(--ps-f-warn);font-weight:700}
.ps-root .ps-degraded ul{margin:6px 0 0;padding-left:20px;color:var(--ps-text2);font-size:12px}
.ps-root .ps-degraded details{margin-top:6px;color:var(--ps-text2);font-size:12px}
.ps-root .ps-degraded summary{cursor:pointer}
.ps-root .ps-degraded pre{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.55 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace)}
.ps-root .ps-confirm{padding:16px 20px;border-top:1px solid var(--ps-f-warnline);background:var(--ps-f-warnbg)}
.ps-root .ps-confirm-title{margin:0 0 4px;color:var(--ps-f-warn);font-weight:700}
.ps-root .ps-confirm p{margin:4px 0;color:var(--ps-text2);font-size:12px}
.ps-root .ps-confirmlist{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.ps-root .ps-confirmitem{display:inline-flex;align-items:center;gap:7px;padding:6px 9px;border:1px solid var(--ps-f-warnline);border-radius:8px;background:var(--ps-card);color:var(--ps-text);font-size:12px;cursor:pointer}
.ps-root .ps-confirmitem:has(input:not(:checked)){opacity:.65}
.ps-root .ps-confirmitem input{width:15px;height:15px;margin:0;accent-color:var(--ps-accent)}
.ps-root .ps-confirmfacts{margin:10px 0;padding:10px 12px;border-radius:8px;background:var(--ps-card)}
.ps-root .ps-confirmfacts p{overflow-wrap:anywhere}
.ps-root .ps-confirmactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
.ps-root .ps-confirmselection{font-weight:650;color:var(--ps-text)}
.ps-root .ps-banner{display:flex;align-items:flex-start;gap:8px;padding:12px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card);color:var(--ps-text2)}
.ps-root .ps-banner-success{border-color:var(--ps-border);background:var(--ps-f-successbg)}
.ps-root .ps-banner-error{border-color:var(--ps-f-danger);background:var(--ps-f-dangerbg);color:var(--ps-f-danger)}
.ps-root .ps-banner-refresh{border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint);color:var(--ps-accent)}
.ps-root .ps-banner-refresh .ps-banner-title{color:var(--ps-accent)}
.ps-root .ps-banner-refresh>.ps-icon{margin-top:1px;animation:ps-ps-spin 1.5s linear infinite}
@keyframes ps-ps-spin{to{transform:rotate(360deg)}}
.ps-root .ps-banner-body{flex:1;min-width:0}
.ps-root .ps-banner-title{color:var(--ps-text);font-weight:650}
.ps-root .ps-banner-error .ps-banner-title{color:var(--ps-f-danger)}
.ps-root .ps-banner-hint{margin-top:4px;font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-banner details{margin-top:6px;font-size:12px}
.ps-root .ps-banner summary{cursor:pointer}
.ps-root .ps-banner pre{white-space:pre-wrap;overflow-wrap:anywhere}
.ps-root .ps-banner .ps-btn{flex:0 0 auto}
.ps-root .ps-path{display:inline-block;max-width:100%;margin:4px 0;padding:3px 6px;border-radius:5px;background:var(--ps-soft);color:var(--ps-text);font:12px/1.5 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere;user-select:text}
.ps-root .ps-banner-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.ps-root .ps-warninglist{margin:0;padding-left:20px;color:var(--ps-f-warn);font-size:12px}
.ps-root .ps-listhead{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-top:0}
.ps-root .ps-sectiontitle{margin:0;font-size:15px}
.ps-root .ps-sectionnote{margin:4px 0 0;color:var(--ps-text2);font-size:12px}
.ps-root .ps-search{position:relative;flex:0 1 260px;min-width:180px}
.ps-root .ps-search .ps-icon{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:var(--ps-text3);pointer-events:none}
.ps-root .ps-search input::placeholder{color:var(--ps-text3)}
.ps-root .ps-tab:hover{background:var(--ps-card);color:var(--ps-text)}
.ps-root .ps-count{display:inline-block;margin-left:4px;color:var(--ps-text3);font-variant-numeric:tabular-nums}
.ps-root .ps-plugins{display:flex;flex-direction:column;gap:8px}
.ps-root .ps-plugin-info{flex:1;min-width:0}
.ps-root .ps-plugin-topline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ps-root .ps-plugin-name{margin:0;font-size:14px;font-weight:680;overflow-wrap:anywhere}
.ps-root .ps-status{display:inline-flex;align-items:center;min-height:20px;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:650;white-space:nowrap}
.ps-root .ps-status-warning{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-status-neutral{color:var(--ps-text2);background:var(--ps-soft)}
.ps-root .ps-status-info{color:var(--ps-f-info);background:var(--ps-f-infobg)}
.ps-root .ps-status-muted{color:var(--ps-text2);background:var(--ps-soft)}
.ps-root .ps-status-success{color:var(--ps-f-success);background:var(--ps-f-successbg)}
.ps-root .ps-description{margin:8px 0 0;color:var(--ps-text2);font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-dependency{margin:8px 0 0;padding:6px 9px;border-radius:7px;color:var(--ps-f-info);background:var(--ps-f-infobg);font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-bundlehint{margin:8px 0 0;padding:6px 9px;border-radius:7px;color:var(--ps-f-warn);background:var(--ps-f-warnbg);font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-bundleconfirm{margin:10px 0;padding:8px 10px;border:1px solid var(--ps-f-warnline);border-radius:7px;background:var(--ps-f-warnbg)}
.ps-root .ps-bundleopt{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12px;color:var(--ps-text2);cursor:pointer}
.ps-root .ps-scannote{margin:8px 0 0;padding:7px 10px;border-left:2px solid var(--ps-f-info);border-radius:6px;color:var(--ps-f-info);background:var(--ps-f-infobg);font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-btn-inline:hover:not(:disabled){border-color:var(--ps-f-info);background:var(--ps-soft)}
.ps-root .ps-btn-inline:active:not(:disabled){transform:translateY(1px)}
.ps-root .ps-scanlimit{white-space:normal}
.ps-root .ps-metrics{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums}
.ps-root .ps-metrics>span+span:before{content:"·";margin-right:8px;color:var(--ps-text3)}
.ps-root .ps-plugin-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.ps-root .ps-plugin-actions .ps-btn{min-width:66px}
.ps-root .ps-tooltoggle{display:inline-flex;align-items:center;gap:4px;margin-top:8px;padding:0;border:0;background:none;color:var(--ps-accent);font-size:12px}
.ps-root .ps-tooltoggle .ps-icon{transition:transform .16s ease}
.ps-root .ps-tooltoggle[aria-expanded="true"] .ps-icon{transform:rotate(180deg)}
.ps-root .ps-tools{border-top:1px solid var(--ps-border);background:var(--ps-soft);padding:4px 16px}
.ps-root .ps-tool{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--ps-border)}
.ps-root .ps-tool:last-child{border-bottom:0}
.ps-root .ps-tool-main{flex:1;min-width:0}
.ps-root .ps-tool-name{display:block;font:12px/1.45 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere}
.ps-root .ps-tool-desc{margin-top:4px;color:var(--ps-text2);font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-tool-meta{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;color:var(--ps-text2);font-size:12px;text-align:right}
.ps-root .ps-loadbadge{padding:4px 8px;border:1px solid var(--ps-border);border-radius:5px;white-space:nowrap}
.ps-root .ps-healthymark{display:flex;justify-content:center;margin:0 auto 12px;color:var(--ps-f-accent);opacity:.25}
.ps-root .ps-empty strong{display:block;margin-bottom:4px;color:var(--ps-text)}
.ps-root .ps-empty .ps-btn{margin-top:12px}
.ps-root .ps-details{overflow:hidden;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card)}
.ps-root .ps-details summary{display:flex;align-items:center;gap:8px;padding:12px 16px;cursor:pointer;color:var(--ps-text2);list-style:none}
.ps-root .ps-details summary::-webkit-details-marker{display:none}
.ps-root .ps-details summary:after{content:"›";margin-left:auto;transform:rotate(90deg);transition:transform .16s ease}
.ps-root .ps-details:not([open]) summary:after{transform:rotate(0deg)}
.ps-root .ps-details-body{padding:0 16px 12px;color:var(--ps-text2);font-size:12px}
.ps-root .ps-protectedrow{display:flex;align-items:flex-start;gap:8px;padding:10px 0;border-top:1px solid var(--ps-border)}
.ps-root .ps-protectedname{flex:0 1 38%;color:var(--ps-text);overflow-wrap:anywhere}
.ps-root .ps-protectedmetrics{flex:0 0 auto;color:var(--ps-text2);font-variant-numeric:tabular-nums}
.ps-root .ps-protectreason{flex:1;min-width:0;overflow-wrap:anywhere}
.ps-root .ps-protecteddetail{flex:0 0 auto}
.ps-root .ps-unattributed{display:flex;flex-direction:column;gap:6px}
.ps-root .ps-unattributedrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 9px;border-radius:6px;background:var(--ps-soft)}
.ps-root .ps-unattributed code{color:var(--ps-text);font-size:12px;overflow-wrap:anywhere}
.ps-root .ps-unattributedmeta{color:var(--ps-text2);font-size:12px}
.ps-root .ps-footer{padding-top:4px;color:var(--ps-text3);font-size:12px;line-height:1.75}
.ps-root .ps-footer p{margin:0}
.ps-root .ps-footerlinks{display:flex;gap:12px;flex-wrap:wrap;margin-top:4px}
.ps-root .ps-glossary{margin-top:6px;color:var(--ps-text2)}
.ps-root .ps-glossary summary{cursor:pointer;color:var(--ps-accent)}
.ps-root .ps-glossary dl{display:grid;grid-template-columns:max-content 1fr;gap:5px 12px;margin:8px 0 0}
.ps-root .ps-glossary dt{font-weight:650;color:var(--ps-text)}
.ps-root .ps-glossary dd{margin:0}
.ps-root .ps-skeleton{position:relative;overflow:hidden;background:var(--ps-soft);border-radius:7px;color:transparent!important}
.ps-root .ps-skeleton:after{content:"";position:absolute;inset:0;transform:translateX(-100%);background:linear-gradient(90deg,transparent,rgba(255,255,255,.32),transparent);animation:ps-shimmer 1.4s infinite}
.ps-root .ps-skeleton-title{width:min(90%,620px);height:52px}
.ps-root .ps-skeleton-stat{height:105px}
.ps-root .ps-loadingnote{margin-top:16px;color:var(--ps-text2);font-size:12px}
@keyframes ps-shimmer{to{transform:translateX(100%)}}
@container plugin-slim (max-width:980px){.ps-root .ps-header{flex-wrap:wrap}.ps-root .ps-headactions{flex-wrap:wrap;justify-content:flex-start}}
/* ===== 首屏 IdleHero（MiniMax 亲自操刀版） ===== */
.ps-root .ps-idle{position:relative;overflow:hidden;text-align:center}
.ps-root .ps-idleglow{position:absolute;left:50%;top:-140px;width:600px;height:460px;margin-left:-300px;border-radius:50%;background:radial-gradient(56% 56% at 50% 46%,var(--ps-f-brandtint) 0%,rgba(0,0,0,0) 72%);pointer-events:none}
.ps-root .ps-idlebody{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:min(560px,52vh);padding:52px 28px 34px}
.ps-root .ps-idleart{position:relative;display:grid;place-items:center;width:156px;height:156px;margin:0 auto}
.ps-root .ps-idleart:before{content:"";position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 50% 46%,var(--ps-f-brandtint) 0%,rgba(0,0,0,0) 68%);opacity:.9;pointer-events:none}
.ps-root .ps-illus{display:block;width:144px;height:144px;margin:0 auto;color:var(--ps-f-accent);animation:ps-float 6s ease-in-out infinite}
.ps-root .ps-illus-spark{transform-box:fill-box;transform-origin:center;animation:ps-illus-twinkle 4.6s ease-in-out infinite}
.ps-root .ps-illus-spark-2{animation-delay:1.2s}
.ps-root .ps-illus-spark-3{animation-delay:2.4s}
.ps-root .ps-illus-lifted{animation:ps-illus-lift 5.4s ease-in-out infinite}
.ps-root .ps-idleeyebrow{display:inline-flex;align-items:center;gap:6px;margin:20px 0 0;padding:5px 13px;border:1px solid var(--ps-border);border-radius:999px;color:var(--ps-accent);background:var(--ps-f-brandtint);font-size:12px;font-weight:700;letter-spacing:.08em;line-height:1.5}
.ps-root .ps-idletitle{margin:16px 0 0;max-width:16em;font-size:26px;line-height:1.4;font-weight:750;letter-spacing:.01em;color:var(--ps-text);text-wrap:balance;line-break:strict;overflow-wrap:break-word}
.ps-root .ps-idlenote{margin:12px auto 0;max-width:34em;color:var(--ps-text2);font-size:13px;line-height:1.85;text-wrap:balance;line-break:strict}
.ps-root .ps-idlenote-line{display:block;margin:0}
.ps-root .ps-idleaction{display:flex;flex-direction:column;align-items:center;gap:9px;margin-top:26px}
.ps-root .ps-idlehint{display:flex;align-items:center;gap:5px;margin:0;color:var(--ps-text3);font-size:11.5px;line-height:1.5}
.ps-root .ps-idlehint .ps-icon{width:12px;height:12px}
.ps-root .ps-btn-lg{min-height:46px;padding:12px 30px;border-radius:13px;font-size:15px;font-weight:700;gap:9px;box-shadow:0 6px 18px var(--ps-glow);transition:background .16s ease,border-color .16s ease,transform .16s ease,box-shadow .16s ease}
.ps-root .ps-btn-lg:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 12px 26px var(--ps-glow)}
.ps-root .ps-btn-lg:active:not(:disabled){transform:translateY(1px);box-shadow:0 2px 8px var(--ps-glow)}
.ps-root .ps-idlefeatures{position:relative;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;width:100%;max-width:840px;margin:34px auto 0;padding-top:24px;text-align:left}
.ps-root .ps-idlefeatures:before{content:"";position:absolute;left:0;right:0;top:0;height:1px;background:linear-gradient(90deg,rgba(0,0,0,0),var(--ps-border) 16%,var(--ps-border) 84%,rgba(0,0,0,0))}
.ps-root .ps-idlefeature{display:flex;gap:11px;align-items:flex-start;padding:13px 14px;border:1px solid var(--ps-border);border-radius:13px;background:var(--ps-soft)}
.ps-root .ps-idlefeatureicon{flex:0 0 auto;display:grid;place-items:center;width:28px;height:28px;border-radius:9px;color:var(--ps-accent);background:var(--ps-f-brandtint)}
.ps-root .ps-idlefeatureicon .ps-icon{width:17px;height:17px}
.ps-root .ps-idlefeaturetitle{margin:0;font-size:12.5px;font-weight:700;color:var(--ps-text);line-height:1.5}
.ps-root .ps-idlefeaturetext{margin:3px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.7}
@keyframes ps-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
@keyframes ps-illus-twinkle{0%,100%{opacity:.2;transform:scale(.72)}50%{opacity:.92;transform:scale(1.06)}}
@keyframes ps-illus-lift{0%,100%{transform:translateY(0)}50%{transform:translateY(-3.5px)}}
/* ===== 空状态 ===== */
.ps-root .ps-empty{display:flex;flex-direction:column;align-items:center;padding:36px 20px;border:1px dashed var(--ps-border);border-radius:14px;text-align:center;color:var(--ps-text2);background:var(--ps-card)}
.ps-root .ps-emptyicon{display:flex;justify-content:center;margin-bottom:14px;color:var(--ps-f-accent);opacity:.42}
.ps-root .ps-emptyicon .ps-illus{width:64px;height:64px;margin:0;animation:none}
.ps-root .ps-empty .ps-emptytitle{display:block;margin:0 0 6px;color:var(--ps-text);font-size:14px;font-weight:700;line-height:1.55}
.ps-root .ps-empty .ps-emptytext{margin:0;max-width:42ch;color:var(--ps-text2);font-size:12px;line-height:1.8}
.ps-root .ps-emptyaction{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:16px}
.ps-root .ps-emptyaction .ps-btn{margin-top:0}
/* ===== Header：求 Star & 反馈 ===== */
.ps-root .ps-ghgroup{position:relative;z-index:30;display:flex;align-items:center;gap:8px;flex:0 0 auto}
.ps-root .ps-ghdivider{width:1px;height:20px;flex:0 0 auto;background:var(--ps-border)}
.ps-root .ps-starbtn{position:relative;display:inline-flex;align-items:center;gap:7px;min-height:32px;padding:5px 14px 5px 9px;border:0;border-radius:999px;color:var(--ps-accent);font-size:12px;font-weight:650;line-height:1.35;text-decoration:none;isolation:isolate;transition:transform .18s ease}
.ps-root .ps-starbtn:hover{text-decoration:none;transform:translateY(-1px)}
.ps-root .ps-starbtn:active{transform:translateY(0)}
.ps-root .ps-starbtn-core{position:absolute;inset:0;z-index:2;border:1px solid var(--ps-accent);border-radius:inherit;background-color:var(--ps-card);background-image:linear-gradient(110deg,var(--ps-f-brandtint) 0%,var(--ps-f-brandtint) 100%);box-shadow:0 4px 16px -6px var(--ps-glow);overflow:hidden;transition:border-color .2s ease,box-shadow .2s ease}
.ps-root .ps-starbtn:hover .ps-starbtn-core,.ps-root .ps-starbtn:focus-visible .ps-starbtn-core{border-color:var(--ps-accent);background-image:linear-gradient(112deg,var(--ps-f-brandtint) 0%,var(--ps-f-flow1) 28%,var(--ps-f-flow2) 52%,var(--ps-f-flow1) 76%,var(--ps-f-brandtint) 100%);background-size:240% 100%;animation:ps-starflow 2.4s ease-in-out infinite;box-shadow:0 8px 22px -6px var(--ps-glow)}
.ps-root .ps-starbtn-ring{position:absolute;inset:-2px;z-index:1;border-radius:inherit;pointer-events:none;opacity:.92;background:conic-gradient(from var(--ps-beam,0deg),rgba(0,0,0,0) 0deg,var(--ps-f-beam) 52deg,rgba(0,0,0,0) 128deg,rgba(0,0,0,0) 360deg);animation:ps-starbeam 3.6s linear infinite;transition:opacity .25s ease}
.ps-root .ps-starbtn:hover .ps-starbtn-ring,.ps-root .ps-starbtn:focus-visible .ps-starbtn-ring{opacity:1;animation:ps-starbeam 2.2s linear infinite}
.ps-root .ps-starbtn-sheen{position:absolute;top:-30%;bottom:-30%;left:0;width:44%;pointer-events:none;opacity:0;background:linear-gradient(104deg,rgba(0,0,0,0) 0%,var(--ps-sheen) 48%,rgba(0,0,0,0) 100%);transform:translateX(-140%) skewX(-10deg);animation:ps-sheen-idle 3.8s ease-in-out infinite}
.ps-root .ps-starbtn:hover .ps-starbtn-sheen,.ps-root .ps-starbtn:focus-visible .ps-starbtn-sheen{animation:ps-sheen .62s cubic-bezier(.22,.61,.36,1) 1}
.ps-root .ps-starbtn-star{position:relative;z-index:3;display:grid;place-items:center;width:20px;height:20px;flex:0 0 auto;color:var(--ps-f-warn);transform:translateZ(0)}
.ps-root .ps-starbtn-star:before{content:"";position:absolute;inset:-7px;border-radius:50%;pointer-events:none;opacity:.65;background:radial-gradient(circle,var(--ps-f-glow) 0%,rgba(0,0,0,0) 70%);transition:opacity .25s ease}
.ps-root .ps-starbtn:hover .ps-starbtn-star:before,.ps-root .ps-starbtn:focus-visible .ps-starbtn-star:before{opacity:1}
.ps-root .ps-starbadge{display:block;width:20px;height:20px;animation:ps-staridle 3.6s ease-in-out infinite;transition:transform .34s cubic-bezier(.34,1.56,.64,1)}
.ps-root .ps-starbtn:hover .ps-starbadge,.ps-root .ps-starbtn:focus-visible .ps-starbadge{animation:none;transform:rotate(-14deg) scale(1.16)}
.ps-root .ps-starbtn:active .ps-starbadge{animation:none;transform:rotate(-7deg) scale(1.05)}
.ps-root .ps-starbadge-core{fill:currentColor;fill-opacity:.42;transition:fill-opacity .22s ease}
.ps-root .ps-starbtn:hover .ps-starbadge-core,.ps-root .ps-starbtn:focus-visible .ps-starbadge-core{fill-opacity:1}
.ps-root .ps-spark{fill:currentColor;stroke:none;opacity:.55;transform-box:fill-box;transform-origin:center;transform:scale(.82) rotate(0);animation:ps-twinkle 3.2s ease-in-out infinite;transition:opacity .22s ease,transform .34s cubic-bezier(.34,1.56,.64,1)}
.ps-root .ps-spark-3{animation:ps-twinkle 2.8s ease-in-out .9s infinite}
.ps-root .ps-starbtn:hover .ps-spark,.ps-root .ps-starbtn:focus-visible .ps-spark{animation:none;opacity:.95;transform:scale(1.05) rotate(0)}
.ps-root .ps-starbtn:hover .ps-spark-3,.ps-root .ps-starbtn:focus-visible .ps-spark-3{animation:none}
.ps-root .ps-starbtn-label{position:relative;z-index:3;letter-spacing:.02em;white-space:nowrap;transform:translateZ(0)}
/* ===== 实时 Star 数徽章：暖金内嵌小胶囊，浮在 core / sheen 之上，绝不破坏 4 层动效 ===== */
.ps-root .ps-starbtn-count{--ps-star-hi:rgba(255,255,255,.55);--ps-star-hi-hover:rgba(255,255,255,.72);--ps-star-glow:0 1px 2px -1px rgba(120,84,20,.16);--ps-star-ring:0 0 0 1px var(--ps-f-warnline);position:relative;z-index:3;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;margin-left:-2px;padding:1px 6px;border:1px solid var(--ps-f-warnline);border-radius:999px;color:var(--ps-f-warn);background-color:var(--ps-f-warnbg);font-size:11px;font-weight:700;line-height:1.4;letter-spacing:.01em;font-variant-numeric:tabular-nums;white-space:nowrap;box-shadow:inset 0 1px 0 var(--ps-star-hi),var(--ps-star-glow);transform:translateZ(0);transition:border-color .2s ease,box-shadow .2s ease,background-color .2s ease,transform .22s cubic-bezier(.34,1.56,.64,1)}
.ps-root .ps-starbtn:hover .ps-starbtn-count,.ps-root .ps-starbtn:focus-visible .ps-starbtn-count{border-color:var(--ps-f-warn);box-shadow:inset 0 1px 0 var(--ps-star-hi-hover),var(--ps-star-ring),0 3px 12px -5px var(--ps-f-glow);transform:translateY(-.5px)}
/* ===== 有 Star 计数：外胶囊与内嵌徽章同心嵌套（32px 外 / 22px 内 → 上下 5px ≈ 右侧 6px），右侧不再留 14px 空白 ===== */
.ps-root .ps-starbtn.has-count{padding:4px 6px 4px 9px}
.ps-root .ps-starbtn.has-count .ps-starbtn-count{min-height:22px;padding:0 7px}
@media (max-width:620px){.ps-root .ps-starbtn.has-count{padding:4px 5px 4px 8px}.ps-root .ps-starbtn.has-count .ps-starbtn-count{min-height:22px;padding:0 6px}}
/* ===== 主题调校：深色把徽章顶部内高光柔化为低饱和暖金微光，hover 只做柔和提亮 ===== */
:root[data-theme="dark"] .ps-root .ps-starbtn-count,:root.dark .ps-root .ps-starbtn-count,.ps-root[data-theme="dark"] .ps-starbtn-count{--ps-star-hi:rgba(255,224,160,.14);--ps-star-hi-hover:rgba(255,224,160,.22);--ps-star-glow:0 1px 2px -1px rgba(0,0,0,.42);--ps-star-ring:0 0 0 1px rgba(242,196,124,.16)}
:root[data-theme="dark"] .ps-root .ps-starbtn:hover .ps-starbtn-count,:root[data-theme="dark"] .ps-root .ps-starbtn:focus-visible .ps-starbtn-count,:root.dark .ps-root .ps-starbtn:hover .ps-starbtn-count,:root.dark .ps-root .ps-starbtn:focus-visible .ps-starbtn-count,.ps-root[data-theme="dark"] .ps-starbtn:hover .ps-starbtn-count,.ps-root[data-theme="dark"] .ps-starbtn:focus-visible .ps-starbtn-count{border-color:rgba(242,196,124,.52);color:#f6d59e;background-color:rgba(242,196,124,.16)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-root .ps-starbtn-count{--ps-star-hi:rgba(255,224,160,.14);--ps-star-hi-hover:rgba(255,224,160,.22);--ps-star-glow:0 1px 2px -1px rgba(0,0,0,.42);--ps-star-ring:0 0 0 1px rgba(242,196,124,.16)}:root:not([data-theme="light"]):not(.light) .ps-root .ps-starbtn:hover .ps-starbtn-count,:root:not([data-theme="light"]):not(.light) .ps-root .ps-starbtn:focus-visible .ps-starbtn-count{border-color:rgba(242,196,124,.52);color:#f6d59e;background-color:rgba(242,196,124,.16)}}
/* ===== 求 Star 按钮 · 4 层丝滑动效（玻璃扫光 / 流光描边 / 星标呼吸 / 四芒星错拍） ===== */
.ps-root .ps-starbtn{transition:transform .32s cubic-bezier(.34,1.56,.64,1)}
.ps-root .ps-starbtn:hover{transform:translateY(-1.5px) scale(1.02)}
.ps-root .ps-starbtn:active{transform:translateY(0) scale(.985)}
.ps-root .ps-starbtn-core{border-color:transparent;background-image:linear-gradient(110deg,var(--ps-f-brandtint) 0%,var(--ps-f-flow1) 30%,var(--ps-f-flow2) 52%,var(--ps-f-flow1) 74%,var(--ps-f-brandtint) 100%);background-size:220% 100%;animation:ps-starflow 6.4s cubic-bezier(.45,0,.25,1) infinite}
.ps-root .ps-starbtn-core:after{content:"";position:absolute;inset:0;border-radius:inherit;padding:1px;background:linear-gradient(112deg,var(--ps-accent) 0%,var(--ps-f-warn) 48%,var(--ps-accent) 100%);-webkit-mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000);-webkit-mask-composite:xor;mask-composite:exclude;opacity:.85;pointer-events:none}
.ps-root .ps-starbtn-sheen{width:52%;background:linear-gradient(104deg,rgba(0,0,0,0) 0%,rgba(255,255,255,.10) 26%,rgba(255,255,255,.26) 50%,rgba(255,255,255,.10) 74%,rgba(0,0,0,0) 100%);transform:translateX(-150%) skewX(-20deg);animation:ps-sheen-idle 4.2s cubic-bezier(.22,1,.36,1) infinite}
.ps-root .ps-starbtn:hover .ps-starbtn-sheen,.ps-root .ps-starbtn:focus-visible .ps-starbtn-sheen{animation:ps-sheen .9s cubic-bezier(.22,1,.36,1) 1}
.ps-root .ps-starbadge{animation:ps-staridle 3.6s cubic-bezier(.45,0,.55,1) infinite}
.ps-root .ps-starbadge-core{animation:ps-starcore 3.6s ease-in-out infinite}
.ps-root .ps-starbtn-star:before{animation:ps-starhalo 3.6s ease-in-out infinite}
.ps-root .ps-spark{animation:ps-twinkle 2.9s ease-in-out infinite}
.ps-root .ps-spark-2{animation:ps-twinkle-b 3.7s ease-in-out .5s infinite}
.ps-root .ps-spark-3{animation:ps-twinkle-c 3.1s ease-in-out 1.3s infinite}
@keyframes ps-starcore{0%,100%{opacity:.55;transform:scale(.92)}50%{opacity:1;transform:scale(1.06)}}
@keyframes ps-starhalo{0%,100%{opacity:.45;transform:scale(.9)}50%{opacity:1;transform:scale(1.1)}}
@keyframes ps-twinkle-b{0%,100%{opacity:.2;transform:scale(.72) rotate(0)}55%{opacity:.95;transform:scale(1.06) rotate(-18deg)}}
@keyframes ps-twinkle-c{0%,100%{opacity:.15;transform:scale(.5) rotate(0)}40%{opacity:.95;transform:scale(1.22) rotate(28deg)}}
.ps-root .ps-feedbackbtn{position:relative;display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:5px 11px;border:1px solid transparent;border-radius:999px;color:var(--ps-text2);background:transparent;font-size:12px;font-weight:600;line-height:1.35;text-decoration:none;transition:color .18s ease,background .18s ease,border-color .18s ease}
.ps-root .ps-feedbackbtn:hover{color:var(--ps-accent);border-color:var(--ps-border);background:var(--ps-soft);text-decoration:none}
.ps-root .ps-feedbackicon{width:15px;height:15px;flex:0 0 auto;transition:transform .22s cubic-bezier(.34,1.56,.64,1)}
.ps-root .ps-feedbackbtn:hover .ps-feedbackicon{transform:translateY(-1px) scale(1.08)}
.ps-root .ps-ghslide{position:relative;z-index:3;display:grid;grid-template-columns:0fr;margin-left:-7px;opacity:0;transform:translateZ(0);transition:grid-template-columns .28s cubic-bezier(.22,1,.36,1),margin-left .28s cubic-bezier(.22,1,.36,1),opacity .18s ease}
.ps-root .ps-feedbackbtn .ps-ghslide{margin-left:-6px}
.ps-root .ps-ghslide-inner{overflow:hidden;white-space:nowrap;color:var(--ps-text2);font-weight:500}
.ps-root .ps-starbtn:hover .ps-ghslide,.ps-root .ps-starbtn:focus-visible .ps-ghslide,.ps-root .ps-feedbackbtn:hover .ps-ghslide,.ps-root .ps-feedbackbtn:focus-visible .ps-ghslide{grid-template-columns:1fr;margin-left:0;opacity:1}
/* ===== 有 Star 计数时提示文案永久收起：胶囊宽度 0px 漂移，1280px 单行顶栏 hover 不再跳行（无计数时原版展开 100% 保留） ===== */
.ps-root .ps-starbtn.has-count .ps-ghslide,.ps-root .ps-starbtn.has-count:hover .ps-ghslide,.ps-root .ps-starbtn.has-count:focus-visible .ps-ghslide{display:none}
@property --ps-beam{syntax:"<angle>";inherits:false;initial-value:0deg}
@keyframes ps-starbeam{from{--ps-beam:0deg}to{--ps-beam:360deg}}
@keyframes ps-starflow{0%{background-position:100% 50%}50%{background-position:0% 50%}100%{background-position:100% 50%}}
@keyframes ps-sheen{0%{transform:translateX(-140%) skewX(-10deg);opacity:0}18%{opacity:1}100%{transform:translateX(340%) skewX(-10deg);opacity:0}}
@keyframes ps-sheen-idle{0%,62%{transform:translateX(-140%) skewX(-10deg);opacity:0}72%{opacity:.95}96%,100%{transform:translateX(340%) skewX(-10deg);opacity:0}}
@keyframes ps-staridle{0%,100%{transform:translateY(0) rotate(0) scale(1)}50%{transform:translateY(-1.5px) rotate(-6deg) scale(1.06)}}
@keyframes ps-twinkle{0%,100%{opacity:.22;transform:scale(.7)}50%{opacity:.95;transform:scale(1.05)}}
/* ===== 降低动态效果：完整关闭动画与位移 ===== */
@supports not (text-wrap:balance){.ps-root .ps-idletitle{max-width:6.2em}
.ps-root .ps-idlenote{text-wrap:pretty}}
/* ===== 侧栏开机快检角标（全局生效，不限定在 .ps-root 内） ===== */
.ps-iconwrap{position:relative;display:inline-grid;place-items:center;line-height:0}
.ps-iconwrap .ps-icon{width:18px;height:18px}
.ps-iconwrap-alert{filter:none}
.ps-iconbadge{position:absolute;top:-4px;right:-5px;z-index:3;display:inline-flex;align-items:center;justify-content:center;min-width:13px;height:13px;padding:0 3px;border:1.5px solid var(--bg-primary,var(--dsw-alias-bg-base,#fff));border-radius:999px;font:700 9px/1 var(--font-family,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif));font-variant-numeric:tabular-nums;letter-spacing:0;white-space:nowrap;color:#fff;box-shadow:none;transition:transform .18s ease}
.ps-iconbadge-error{background:linear-gradient(180deg,#f0655a,#bd2418);box-shadow:inset 0 0 0 1px rgba(255,255,255,.2)}
.ps-iconbadge-warn{background:linear-gradient(180deg,#f9c852,#d08608);color:#3d2600;box-shadow:inset 0 0 0 1px rgba(255,255,255,.28);animation:none}
.ps-iconpulse{position:absolute;inset:-2px;z-index:1;border-radius:999px;pointer-events:none;opacity:0}
.ps-iconpulse-error{box-shadow:inset 0 0 0 1.5px rgba(226,64,54,.45);animation:ps-quickpulse 2.8s ease-out infinite}
@keyframes ps-quickpulse{0%{transform:scale(.94);opacity:.7}70%{transform:scale(1.06);opacity:0}100%{transform:scale(1.06);opacity:0}}
@media(prefers-reduced-motion:reduce){.ps-root *{scroll-behavior:auto!important;animation:none!important;transition:none!important}
.ps-root .ps-illus{animation:none!important;transform:none!important}
.ps-root .ps-illus .ps-illus-spark,.ps-root .ps-illus .ps-illus-lifted{animation:none!important}
.ps-root .ps-starbtn-core{animation:none!important}
.ps-root .ps-starbtn-sheen{animation:none!important;opacity:0!important;transform:translateX(-140%) skewX(-10deg)!important}
.ps-root .ps-starbtn-ring{animation:none!important;opacity:0!important}
.ps-root .ps-starbadge{animation:none!important;transform:none!important}
.ps-root .ps-starbtn:hover .ps-starbadge,.ps-root .ps-starbtn:focus-visible .ps-starbadge,.ps-root .ps-starbtn:active .ps-starbadge{transform:none!important}
.ps-root .ps-starbtn:hover .ps-starbadge-core,.ps-root .ps-starbtn:focus-visible .ps-starbadge-core{fill-opacity:.16!important}
.ps-root .ps-spark,.ps-root .ps-spark-3{animation:none!important;opacity:0!important;transform:none!important}
.ps-root .ps-starbtn-star:before{opacity:0!important}
.ps-root .ps-starbtn:hover,.ps-root .ps-starbtn:active{transform:none!important}
.ps-root .ps-starbadge-core,.ps-root .ps-starbtn-star:before{animation:none!important;opacity:1!important;transform:none!important}
.ps-root .ps-feedbackbtn:hover .ps-feedbackicon{transform:none!important}
.ps-root .ps-ghslide{transition:none!important}
.ps-root .ps-starbtn-count{transition:none!important;transform:none!important}
.ps-root .ps-btn-lg:hover:not(:disabled),.ps-root .ps-btn-lg:active:not(:disabled){transform:none!important}
.ps-iconpulse{animation:none!important;opacity:.4!important}}
/* ===== 顶栏：开机快检开关 / 核对发布日期 ===== */
.ps-root .ps-switch{position:relative;display:inline-flex;align-items:center;gap:8px;min-height:32px;padding:4px 12px 4px 8px;border:1px solid var(--ps-border);border-radius:999px;color:var(--ps-text2);background:var(--ps-card);font-size:12px;font-weight:650;line-height:1.35;cursor:pointer;transition:border-color .18s ease,color .18s ease,background .18s ease}
.ps-root .ps-switch:hover{border-color:var(--ps-text3);color:var(--ps-text)}
.ps-root .ps-switch.is-on{border-color:var(--ps-accent);color:var(--ps-text);background:var(--ps-f-brandtint)}
.ps-root .ps-switch input{position:absolute;top:0;left:0;width:1px;height:1px;margin:0;padding:0;border:0;opacity:0;pointer-events:none}
.ps-root .ps-switchtrack{position:relative;width:30px;height:17px;flex:0 0 auto;border:1px solid var(--ps-border);border-radius:999px;background:var(--ps-soft);transition:background .18s ease,border-color .18s ease}
.ps-root .ps-switchthumb{position:absolute;top:1px;left:1px;width:13px;height:13px;border-radius:50%;background:var(--ps-text3);transition:transform .2s cubic-bezier(.34,1.3,.64,1),background .18s ease}
.ps-root .ps-switch input:checked+.ps-switchtrack{background:var(--ps-accent);border-color:var(--ps-accent)}
.ps-root .ps-switch input:checked+.ps-switchtrack .ps-switchthumb{transform:translateX(13px);background:var(--ps-f-onaccent)}
.ps-root .ps-switch input:focus-visible+.ps-switchtrack{outline:2px solid var(--ps-focus);outline-offset:2px}
.ps-root .ps-switchlabel{white-space:nowrap}
/* ===== DSH 升级欢迎 / 排查横幅 ===== */
.ps-root .ps-upgrade{position:relative;overflow:hidden;border:1px solid var(--ps-accent);border-radius:16px;background:var(--ps-card);box-shadow:0 12px 32px -18px var(--ps-glow)}
.ps-root .ps-upgradeglow{position:absolute;inset:-50% -12% auto -12%;height:190%;background:radial-gradient(58% 58% at 22% 34%,var(--ps-f-brandtint) 0%,rgba(0,0,0,0) 72%);pointer-events:none}
.ps-root .ps-upgradebody{position:relative;padding:18px 20px}
.ps-root .ps-upgradeeyebrow{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;color:var(--ps-f-onaccent);background:var(--ps-accent);font-size:11.5px;font-weight:700;letter-spacing:.06em}
.ps-root .ps-upgradetitle{margin:12px 0 0;font-size:19px;line-height:1.4;font-weight:750;letter-spacing:.01em;overflow-wrap:anywhere}
.ps-root .ps-upgradenote{margin:8px 0 0;color:var(--ps-text2);font-size:13px;line-height:1.75}
.ps-root .ps-upgradelist{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 0;padding:0;list-style:none}
.ps-root .ps-upgradelist li{display:inline-flex;align-items:center;gap:7px;max-width:100%;padding:5px 10px;border:1px solid var(--ps-border);border-radius:9px;background:var(--ps-soft);font-size:12px}
.ps-root .ps-upgradeitemname{font-weight:650;overflow-wrap:anywhere}
.ps-root .ps-upgradeitemtag{padding:1px 7px;border-radius:999px;font-size:11px;font-weight:650;white-space:nowrap}
.ps-root .ps-upgrade .ps-btn{margin-top:14px}
/* ===== 卡片元信息行 / 兼容徽章 / 代际标签 ===== */
.ps-root .ps-plugin-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}
.ps-root .ps-metaitem{color:var(--ps-text3);font-size:12px;font-variant-numeric:tabular-nums}
.ps-root .ps-metaitem-date{color:var(--ps-text2)}
.ps-root .ps-compat{white-space:nowrap}
.ps-root .ps-compat-danger{color:var(--ps-f-danger);background:var(--ps-f-dangerbg)}
.ps-root .ps-compat-info{color:var(--ps-f-info);background:var(--ps-f-infobg)}
.ps-root .ps-erarow{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.ps-root .ps-era{display:inline-flex;align-items:center;min-height:20px;padding:2px 8px;border:1px solid transparent;border-radius:6px;font-size:11.5px;font-weight:650;white-space:nowrap}
.ps-root .ps-era-danger{color:var(--ps-f-danger);background:var(--ps-f-dangerbg);border-color:rgba(161,63,63,.3)}
.ps-root .ps-era-warn{color:var(--ps-f-warn);background:var(--ps-f-warnbg);border-color:var(--ps-f-warnline)}
.ps-root .ps-era-info{color:var(--ps-f-info);background:var(--ps-f-infobg);border-color:rgba(50,108,155,.24)}
.ps-root .ps-era-ok{color:var(--ps-f-success);background:var(--ps-f-successbg);border-color:rgba(35,114,77,.24)}
/* ===== 报错次数 / 报错率 ===== */
.ps-root .ps-metric-error{color:var(--ps-text2)}
.ps-root .ps-metric-alert{color:var(--ps-f-danger);font-weight:700}
/* ===== 异常插件诊断说明区 ===== */
.ps-root .ps-diag-title{margin:0 0 6px;color:var(--ps-f-warn);font-size:12px;font-weight:700;letter-spacing:.04em}
.ps-root .ps-diag-reason{margin:0;color:var(--ps-text);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-hint{margin:6px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-bundle{margin:6px 0 0;color:var(--ps-f-info);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px}
.ps-root .ps-diag-exempt{margin-top:9px}
.ps-root .ps-diag-exempt summary{cursor:pointer;color:var(--ps-text2);font-size:12px}
.ps-root .ps-diag-exemptbody{margin-top:7px;padding:9px 10px;border:1px dashed var(--ps-f-warnline);border-radius:8px;background:var(--ps-card)}
.ps-root .ps-diag-risk{margin:0 0 7px;color:var(--ps-f-danger);font-size:12px;line-height:1.7}
/* ===== 升级操作区：一键升级 / 终端命令 + 悬浮解释小窗（MiniMax） ===== */
.ps-root .ps-diag-upgrade{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px}
.ps-root .ps-btn-upgrade{min-height:32px;padding:6px 15px;border-radius:9px;font-weight:650;box-shadow:0 5px 16px var(--ps-glow);transition:background .16s ease,border-color .16s ease,transform .16s ease,box-shadow .16s ease}
.ps-root .ps-btn-upgrade:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 8px 22px var(--ps-glow)}
.ps-root .ps-diag-upgradenote{flex:1 1 200px;min-width:0;color:var(--ps-text2);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-result{margin:9px 0 0;padding:9px 11px;border-radius:9px;font-size:12px;line-height:1.75;overflow-wrap:anywhere}
.ps-root .ps-diag-result-ok{border:1px solid var(--ps-f-success);background:var(--ps-f-successbg);color:var(--ps-f-success);font-weight:600}
.ps-root .ps-diag-result-error{border:1px solid var(--ps-f-danger);background:var(--ps-f-dangerbg);color:var(--ps-f-danger);font-weight:600}
.ps-root .ps-diag-resultdetail{display:block;margin-top:3px;color:var(--ps-text2);font-weight:400}
.ps-root .ps-diag-result .ps-diag-cmd{margin-top:6px}
.ps-root .ps-tip{position:relative;display:inline-flex;align-items:center;vertical-align:middle}
.ps-root .ps-tip-trigger{display:inline-flex;align-items:center;gap:5px;min-height:26px;padding:3px 10px;border:1px dashed var(--ps-f-info);border-radius:999px;color:var(--ps-f-info);background:transparent;font-size:12px;font-weight:600;line-height:1.35;white-space:nowrap;transition:background .16s ease,border-color .16s ease}
.ps-root .ps-tip-trigger:hover{background:var(--ps-f-infobg);border-color:var(--ps-f-info)}
.ps-root .ps-tip-badge{display:inline-grid;place-items:center;width:15px;height:15px;border-radius:50%;background:var(--ps-f-infobg);color:var(--ps-f-info);font-size:10px;font-weight:700;line-height:1}
.ps-root .ps-tip-pop{position:absolute;left:50%;bottom:calc(100% + 10px);z-index:40;width:max-content;max-width:min(290px,74vw);padding:10px 12px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card);color:var(--ps-text2);box-shadow:0 14px 34px var(--ps-f-shadow);font-size:12px;line-height:1.8;text-align:left;opacity:0;pointer-events:none;transform:translate(-50%,6px);transition:opacity .18s ease,transform .18s ease}
.ps-root .ps-tip-arrow{position:absolute;left:50%;bottom:-6px;width:11px;height:11px;margin-left:-6px;border-right:1px solid var(--ps-border);border-bottom:1px solid var(--ps-border);background:var(--ps-card);transform:rotate(45deg)}
.ps-root .ps-tip:hover .ps-tip-pop,.ps-root .ps-tip:focus-within .ps-tip-pop,.ps-root .ps-tip.ps-tip-open .ps-tip-pop{opacity:1;pointer-events:auto;transform:translate(-50%,0)}
.ps-root .ps-plugin:has(.ps-tip:hover),.ps-root .ps-plugin:has(.ps-tip:focus-within),.ps-root .ps-plugin:has(.ps-tip-open){overflow:visible}
.ps-root .ps-tools:last-child,.ps-root .ps-confirm:last-child{border-radius:0 0 11px 11px}
.ps-root .ps-btn-inline-danger{color:var(--ps-f-danger);background:var(--ps-f-dangerbg);border-color:var(--ps-f-warnline)}
.ps-root .ps-btn-inline-danger:hover:not(:disabled){border-color:var(--ps-f-danger);background:var(--ps-card)}
/* ===== 需排查筛选计数高亮 ===== */
.ps-root .ps-count-alert-error{color:var(--ps-f-danger);font-weight:700}
.ps-root .ps-count-alert-warn{color:var(--ps-f-warn);font-weight:700}
.ps-root .ps-tab-alert{color:var(--ps-f-danger)}
.ps-root .ps-tab-alert[aria-selected="true"]{color:var(--ps-text)}
/* ===== 品牌标题栏：轻装自身版本号 + 版本更新提示（MiniMax） ===== */
.ps-root .ps-selfversion{display:inline-flex;align-items:center;padding:1px 7px;border:1px solid var(--ps-border);border-radius:7px;color:var(--ps-text3);background:var(--ps-soft);font:11px/1.65 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);letter-spacing:.02em;white-space:nowrap}
.ps-root .ps-selfupdate{position:relative;display:inline-flex;align-items:center;gap:6px;padding:2px 10px 2px 9px;border:1px solid var(--ps-accent);border-radius:999px;color:var(--ps-accent);background:var(--ps-f-brandtint);font-size:12px;font-weight:650;line-height:1.5;white-space:nowrap;transition:background .16s ease,border-color .16s ease,transform .16s ease,box-shadow .16s ease}
.ps-root .ps-selfupdate:hover{transform:translateY(-1px);box-shadow:0 6px 16px -7px var(--ps-glow)}
.ps-root .ps-selfupdate:active{transform:translateY(0);box-shadow:none}
.ps-root .ps-selfupdate.is-copied{border-color:var(--ps-f-success);color:var(--ps-f-success);background:var(--ps-f-successbg);box-shadow:none}
.ps-root .ps-selfupdatedot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:currentColor;animation:ps-selfpulse 2.8s ease-in-out infinite}
.ps-root .ps-selfupdatearrow{width:11px;height:11px;flex:0 0 11px;opacity:.7}
.ps-root .ps-selfupdateerr{color:var(--ps-f-danger);font-size:11.5px;line-height:1.5}
@keyframes ps-selfpulse{0%,100%{box-shadow:0 0 0 0 rgba(40,120,84,0)}50%{box-shadow:0 0 0 4px var(--ps-f-brandtint)}}
/* ===== 双层健康驾驶舱：第一层「上下文减负 + DSH 兼容健康」紧凑双列 · 第二层「时代代际体检」通栏横向宽带 ===== */
/* 第一层两张卡用等宽网格 + 底部对齐的行动区，保证左右视觉密度对称、零废空白。 */
.ps-root .ps-cockpit{display:flex;flex-direction:column;gap:12px;margin-top:18px}
.ps-root .ps-dim{display:flex;flex-direction:column;min-width:0;padding:13px 14px 12px;border:1px solid var(--ps-border);border-radius:14px;background:var(--ps-soft);transition:border-color .18s ease,background .18s ease,box-shadow .18s ease}
.ps-root .ps-dim-main{display:flex;flex-direction:column;align-items:flex-start;width:100%;padding:0;border:0;border-radius:10px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ps-root .ps-dim-main:focus-visible{outline:2px solid var(--ps-focus);outline-offset:4px}
.ps-root button.ps-dim-main:hover .ps-dim-value{color:var(--ps-accent)}
.ps-root .ps-dim-head{display:flex;align-items:center;gap:7px;width:100%;min-width:0}
.ps-root .ps-dimicon{display:grid;place-items:center;width:24px;height:24px;flex:0 0 24px;border-radius:8px;color:var(--ps-accent);background:var(--ps-f-brandtint)}
.ps-root .ps-dimicon .ps-icon{width:14px;height:14px}
.ps-root .ps-dim-eyebrow{color:var(--ps-text2);font-size:12px;font-weight:650;letter-spacing:.02em;white-space:nowrap}
.ps-root .ps-dim-chip{margin-left:auto;padding:2px 8px;border:1px solid var(--ps-border);border-radius:999px;color:var(--ps-text3);background:var(--ps-card);font-size:11px;font-weight:600;line-height:1.65;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ps-root .ps-dim-value{margin-top:9px;color:var(--ps-text);font-size:25px;line-height:1.15;font-weight:720;letter-spacing:-.02em;font-variant-numeric:tabular-nums;transition:color .18s ease}
.ps-root .ps-dim-value small{font-size:12px;font-weight:550;letter-spacing:0;color:var(--ps-text2)}
.ps-root .ps-dim-note{margin-top:5px;color:var(--ps-text2);font-size:12px;line-height:1.65;overflow-wrap:anywhere}
.ps-root .ps-dim-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:auto;padding-top:11px}
.ps-root .ps-dim-foot .ps-btn{min-height:30px;padding:4px 11px;font-size:12px}
.ps-root .ps-dim-ok{color:var(--ps-f-success)}
.ps-root .ps-dim-warn{color:var(--ps-f-warn)}
.ps-root .ps-dim-danger{color:var(--ps-f-danger)}
.ps-root .ps-dim-alert{border-color:var(--ps-f-warnline);background:var(--ps-f-warnbg)}
.ps-root .ps-dim-alert .ps-dim-value{color:var(--ps-f-warn)}
.ps-root .ps-dim-alert .ps-dimicon{color:var(--ps-f-warn);background:rgba(154,90,8,.12)}
.ps-root .ps-dim-brand{border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint)}
.ps-root .ps-dim-brand .ps-dim-value{font-size:15px;line-height:1.55;font-weight:650;letter-spacing:0}
.ps-root .ps-dim-lead{color:var(--ps-text);font-size:13px;line-height:1.75;font-weight:600}
/* ===== 第二层：时代代际体检通栏宽带（顶行结论+按钮 / 中行色条+胶囊 / 底行里程碑折叠） ===== */
.ps-root .ps-cockpit-era{display:flex;flex-direction:column;min-width:0;padding:14px 16px 12px;border:1px solid var(--ps-border);border-radius:16px;background:var(--ps-card);box-shadow:0 8px 26px rgba(24,48,35,.045)}
.ps-root .ps-erahead{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}
.ps-root .ps-erahead-main{flex:1 1 340px;min-width:0}
.ps-root .ps-erahead-title{display:flex;align-items:center;gap:8px;min-width:0}
.ps-root .ps-erahead-title .ps-dimicon{width:26px;height:26px;flex:0 0 26px;border-radius:9px}
.ps-root .ps-erahead-title .ps-dimicon .ps-icon{width:15px;height:15px}
.ps-root .ps-erahead-name{color:var(--ps-text);font-size:13.5px;font-weight:700;letter-spacing:.01em;white-space:nowrap}
.ps-root .ps-erahead-lead{margin-top:7px;color:var(--ps-text);font-size:13px;line-height:1.7;font-weight:600;overflow-wrap:anywhere}
.ps-root .ps-erahead-lead.ps-dim-ok{color:var(--ps-f-success)}
.ps-root .ps-erahead-lead.ps-dim-warn{color:var(--ps-f-warn)}
.ps-root .ps-erahead-note{margin-top:4px;color:var(--ps-text2);font-size:12px;line-height:1.65;overflow-wrap:anywhere}
.ps-root .ps-erahead-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;flex:0 0 auto;max-width:100%}
.ps-root .ps-erahead-actions .ps-btn{min-height:32px;padding:5px 13px;font-size:12.5px}
.ps-root .ps-erahead-actions .ps-scanage{font-size:11.5px}
/* ===== 时代代际分布：通栏比例色条 + 4 个横向舒展的筛选胶囊 ===== */
.ps-root .ps-erabar{display:flex;width:100%;height:10px;margin-top:14px;overflow:hidden;border-radius:999px;background:var(--ps-soft);box-shadow:inset 0 0 0 1px var(--ps-border)}
.ps-root .ps-eraseg{height:100%;min-width:0;transition:width .32s cubic-bezier(.22,1,.36,1)}
.ps-root .ps-eraseg-pre-v4{background:var(--ps-f-danger)}
.ps-root .ps-eraseg-pre-v41{background:var(--ps-f-warn)}
.ps-root .ps-eraseg-post-v41{background:var(--ps-f-success)}
.ps-root .ps-eraseg-unknown{background:var(--ps-border)}
.ps-root .ps-erapill:hover:not(:disabled){color:var(--ps-text);border-color:var(--ps-text3)}
.ps-root .ps-erapill[aria-pressed="true"]{border-color:var(--ps-accent);color:var(--ps-accent);background:var(--ps-f-brandtint);box-shadow:0 5px 14px -9px var(--ps-glow)}
.ps-root .ps-erapilllabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ps-root .ps-eradot{width:7px;height:7px;flex:0 0 7px;border-radius:50%}
.ps-root .ps-eradot-pre-v4{background:var(--ps-f-danger)}
.ps-root .ps-eradot-pre-v41{background:var(--ps-f-warn)}
.ps-root .ps-eradot-post-v41{background:var(--ps-f-success)}
.ps-root .ps-eradot-unknown{background:var(--ps-text3)}
.ps-root .ps-erabar-filter{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;padding:7px 11px;border:1px solid var(--ps-f-brandline);border-radius:9px;background:var(--ps-f-brandtint);color:var(--ps-text2);font-size:12px}
.ps-root .ps-erabar-filter strong{color:var(--ps-text);font-weight:650}
.ps-root .ps-cockpit-top{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.ps-root .ps-erapills{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin-top:12px;gap:8px}
@container plugin-slim (max-width:780px){.ps-root .ps-cockpit-top{grid-template-columns:1fr;gap:10px}.ps-root .ps-erahead{gap:12px}.ps-root .ps-erahead-actions{width:100%;justify-content:flex-start}.ps-root .ps-erapills{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container plugin-slim (max-width:520px){.ps-root .ps-erapills{grid-template-columns:1fr}.ps-root .ps-cockpit-era{padding:12px 12px 10px}}
/* ===== 4 个时代里程碑时间轴（通栏宽带底行的极简折叠条） ===== */
.ps-root .ps-milestones{margin-top:12px;border:1px solid var(--ps-border);border-radius:10px;background:var(--ps-soft);overflow:hidden}
.ps-root .ps-milestones summary{display:flex;align-items:center;gap:7px;padding:9px 12px;cursor:pointer;color:var(--ps-text2);font-size:12px;font-weight:650;list-style:none}
.ps-root .ps-milestones summary::-webkit-details-marker{display:none}
.ps-root .ps-milestones summary:after{content:"›";margin-left:auto;transform:rotate(90deg);transition:transform .16s ease}
.ps-root .ps-milestones:not([open]) summary:after{transform:rotate(0deg)}
.ps-root .ps-milestonebody{padding:0 12px 11px}
.ps-root .ps-milestone{position:relative;padding:8px 0 8px 15px;border-left:2px solid var(--ps-border)}
.ps-root .ps-milestone:last-child{border-left-color:transparent}
.ps-root .ps-milestone:before{content:"";position:absolute;left:-4px;top:14px;width:6px;height:6px;border-radius:50%;background:var(--ps-accent)}
.ps-root .ps-milestonetitle{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.ps-root .ps-milestonelabel{color:var(--ps-text);font-size:12.5px;font-weight:700}
.ps-root .ps-milestonedate{color:var(--ps-text3);font-size:11.5px;font-variant-numeric:tabular-nums}
.ps-root .ps-milestoneimpact{margin-top:3px;color:var(--ps-text2);font-size:12px;line-height:1.7}
/* ===== 排查诊断框：透明升级检测状态机（先查新版 → 正在检测 → 升级 / 暂无新版提 Issue） ===== */
.ps-root .ps-diag-state{display:flex;flex-direction:column;gap:0;margin-top:9px;padding:10px 11px;border:1px solid var(--ps-border);border-radius:10px;background:var(--ps-card)}
.ps-root .ps-diag-statehead{display:flex;align-items:flex-start;gap:8px;min-width:0}
.ps-root .ps-diag-stateicon{display:grid;place-items:center;width:22px;height:22px;flex:0 0 22px;border-radius:7px;color:var(--ps-f-info);background:var(--ps-f-infobg)}
.ps-root .ps-diag-stateicon .ps-icon{width:13px;height:13px}
.ps-root .ps-diag-statetitle{color:var(--ps-text);font-size:12.5px;font-weight:700;line-height:1.6;overflow-wrap:anywhere}
.ps-root .ps-diag-statenote{margin-top:3px;color:var(--ps-text2);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-stateversion{font-variant-numeric:tabular-nums;font-weight:750}
.ps-root .ps-diag-state-busy .ps-diag-stateicon{animation:ps-selfpulse 1.6s ease-in-out infinite}
.ps-root .ps-diag-state-ok{border-color:var(--ps-f-success);background:var(--ps-f-successbg)}
.ps-root .ps-diag-state-ok .ps-diag-stateicon{color:var(--ps-f-success);background:rgba(35,114,77,.13)}
.ps-root .ps-diag-state-ok .ps-diag-statetitle{color:var(--ps-f-success)}
.ps-root .ps-diag-state-none{border-color:var(--ps-f-warnline);background:var(--ps-f-warnbg)}
.ps-root .ps-diag-state-none .ps-diag-stateicon{color:var(--ps-f-warn);background:rgba(154,90,8,.14)}
.ps-root .ps-diag-state-none .ps-diag-statetitle{color:var(--ps-f-warn)}
.ps-root .ps-diag-state-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.ps-root .ps-diag-state-actions .ps-btn{min-height:30px;padding:5px 12px;font-size:12.5px}
.ps-root .ps-diag-state-actions .ps-btn-primary{box-shadow:0 5px 16px -8px var(--ps-glow)}
.ps-root .ps-diag-state-actions .ps-btn-inline{min-height:30px;padding:4px 10px}
.ps-root .ps-diag-recheck{margin-left:auto}
/* ===== 「已保护」栏位与批量保护 ===== */
.ps-root .ps-protectbar{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;padding:12px 14px;border:1px solid var(--ps-f-brandline,var(--ps-border));border-radius:12px;background:var(--ps-f-brandtint)}
.ps-root .ps-protectbar-main{flex:1 1 260px;min-width:0}
.ps-root .ps-protectbar-title{color:var(--ps-text);font-size:13px;font-weight:700}
.ps-root .ps-protectbar-note{margin-top:3px;color:var(--ps-text2);font-size:12px;line-height:1.7}
.ps-root .ps-protectpanel{margin-top:10px;padding:12px 14px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-card)}
.ps-root .ps-protectlist{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;margin-top:10px}
.ps-root .ps-protectitem{display:flex;align-items:center;gap:9px;padding:8px 10px;border:1px solid var(--ps-border);border-radius:9px;background:var(--ps-soft)}
.ps-root .ps-protectitem input{width:15px;height:15px;margin:0;flex:0 0 15px;accent-color:var(--ps-accent)}
.ps-root .ps-protectitemmain{flex:1;min-width:0}
.ps-root .ps-protectitemname{color:var(--ps-text);font-size:12.5px;font-weight:650;overflow-wrap:anywhere}
.ps-root .ps-protectitemmeta{color:var(--ps-text3);font-size:11.5px;font-variant-numeric:tabular-nums}
.ps-root .ps-protectedcard{display:flex;align-items:center;gap:14px;padding:13px 16px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-card)}
.ps-root .ps-protectedcard-info{flex:1;min-width:0}
.ps-root .ps-protectedcard-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:5px;color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums}
/* ===== 「先忽略」徽标与抽屉 ===== */
.ps-root .ps-dismissed-badge{display:inline-flex;align-items:center;gap:5px;min-height:22px;padding:2px 9px;border:1px solid var(--ps-border);border-radius:999px;color:var(--ps-text3);background:var(--ps-soft);font-size:11.5px;font-weight:600;line-height:1.4;white-space:nowrap;transition:color .16s ease,border-color .16s ease}
.ps-root .ps-dismissed-badge:hover{color:var(--ps-text2);border-color:var(--ps-text3)}
.ps-root .ps-dismissedrawer{margin-top:10px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-soft);overflow:hidden}
.ps-root .ps-dismissedrawer summary{display:flex;align-items:center;gap:8px;padding:10px 14px;cursor:pointer;color:var(--ps-text2);font-size:12.5px;font-weight:650;list-style:none}
.ps-root .ps-dismissedrawer summary::-webkit-details-marker{display:none}
.ps-root .ps-dismissedrow{display:flex;align-items:flex-start;gap:10px;padding:10px 14px;border-top:1px solid var(--ps-border)}
.ps-root .ps-dismissedrow-main{flex:1;min-width:0}
.ps-root .ps-dismissedrow-name{color:var(--ps-text);font-size:12.5px;font-weight:650;overflow-wrap:anywhere}
.ps-root .ps-dismissedrow-reason{margin-top:3px;color:var(--ps-text2);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-dismissedrow-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
/* ===== 社区插件一键提 Issue ===== */
.ps-root .ps-issuearea{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px}
.ps-root .ps-issuebtn{display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:4px 11px;border:1px solid var(--ps-border);border-radius:8px;color:var(--ps-text2);background:var(--ps-card);font-size:12px;font-weight:600;line-height:1.35;text-decoration:none;white-space:nowrap;transition:border-color .16s ease,color .16s ease,background .16s ease}
.ps-root .ps-issuebtn:hover{color:var(--ps-accent);border-color:var(--ps-accent);background:var(--ps-f-brandtint);text-decoration:none}
.ps-root .ps-issuebtn-primary{border-color:var(--ps-accent);color:var(--ps-f-onaccent);background:var(--ps-accent);box-shadow:0 5px 16px var(--ps-glow)}
.ps-root .ps-issuebtn-primary:hover{color:var(--ps-f-onaccent);border-color:var(--ps-f-accent2);background:var(--ps-f-accent2)}
.ps-root .ps-issuearrow{font-size:11px;opacity:.75}
/* ===== 冲突与重合：分组对照视图 + 插件卡片轻量提示 ===== */
.ps-root .ps-dim-overlap{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:9px;padding:7px 10px;border:1px solid var(--ps-f-brandline);border-radius:9px;background:var(--ps-f-brandtint);color:var(--ps-text2);font-size:11.5px;line-height:1.6}
.ps-root .ps-dim-overlapicon{display:grid;place-items:center;width:18px;height:18px;flex:0 0 18px;border-radius:6px;color:var(--ps-accent);background:var(--ps-card)}
.ps-root .ps-dim-overlapicon .ps-icon{width:11px;height:11px}
.ps-root .ps-dim-overlaptext{flex:1 1 130px;min-width:0;color:var(--ps-text);font-weight:650;overflow-wrap:anywhere}
.ps-root .ps-ovlboard{display:flex;flex-direction:column;gap:12px;margin-top:10px}
.ps-root .ps-ovlboard>*{flex-shrink:0}
.ps-root .ps-ovlgroup{overflow:hidden;border:1px solid var(--ps-border);border-radius:14px;background:var(--ps-card)}
.ps-root .ps-ovlgroup-danger{border-color:rgba(161,63,63,.32)}
.ps-root .ps-ovlgroup-warn{border-color:var(--ps-f-warnline)}
.ps-root .ps-ovlgroup-info{border-color:rgba(50,108,155,.26)}
.ps-root .ps-ovlhead{padding:14px 16px 12px;border-bottom:1px solid var(--ps-border)}
.ps-root .ps-ovlkind{display:inline-flex;align-items:center;min-height:21px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:700;letter-spacing:.02em;white-space:nowrap}
.ps-root .ps-ovlkind-danger{color:var(--ps-f-danger);background:var(--ps-f-dangerbg)}
.ps-root .ps-ovlkind-warn{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-ovlkind-info{color:var(--ps-f-info);background:var(--ps-f-infobg)}
.ps-root .ps-ovltitle{margin:8px 0 0;color:var(--ps-text);font-size:14.5px;font-weight:700;letter-spacing:.01em;overflow-wrap:anywhere}
.ps-root .ps-ovlsummary{margin:5px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.75;overflow-wrap:anywhere}
.ps-root .ps-ovlfeatures{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:9px}
.ps-root .ps-ovlfeature{max-width:100%;padding:2px 8px;border:1px solid var(--ps-border);border-radius:999px;color:var(--ps-text2);background:var(--ps-soft);font-size:11.5px;line-height:1.6;white-space:normal;overflow-wrap:anywhere}
.ps-root .ps-ovlnative{display:flex;align-items:flex-start;gap:7px;margin-top:9px;padding:7px 10px;border-radius:9px;font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-ovlnative .ps-icon{width:13px;height:13px;flex:0 0 13px;margin-top:2px}
.ps-root .ps-ovlnative-on{color:var(--ps-f-success);background:var(--ps-f-successbg)}
.ps-root .ps-ovlnative-off{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-ovlnative-label{font-weight:700}
.ps-root .ps-ovlkeep{margin:8px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.75;overflow-wrap:anywhere}
.ps-root .ps-ovlkeep strong{color:var(--ps-text);font-weight:650}
.ps-root .ps-ovl-nosleep{margin-top:6px;padding:7px 10px;border-radius:9px;background:var(--ps-soft);color:var(--ps-text2);font-size:12px;line-height:1.7}
.ps-root .ps-ovl-nosleep strong{color:var(--ps-text);font-weight:650}
.ps-root .ps-ovlmembers{display:grid;grid-template-columns:repeat(auto-fit,minmax(212px,1fr));gap:8px;padding:12px 16px}
.ps-root .ps-ovlmember{display:flex;flex-direction:column;gap:7px;min-width:0;padding:11px 12px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-soft)}
.ps-root .ps-ovlmember-primary{border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint)}
.ps-root .ps-ovlmemberhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ps-root .ps-ovlprimary{padding:1px 7px;border-radius:999px;color:var(--ps-f-onaccent);background:var(--ps-accent);font-size:11px;font-weight:700;white-space:nowrap}
.ps-root .ps-ovlname{color:var(--ps-text);font-size:12.5px;font-weight:650;overflow-wrap:anywhere}
.ps-root .ps-ovlmetrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:0}
.ps-root .ps-ovlmetric{min-width:0}
.ps-root .ps-ovlmetric dt{margin:0;color:var(--ps-text3);font-size:11px;line-height:1.5}
.ps-root .ps-ovlmetric dd{margin:2px 0 0;color:var(--ps-text);font-size:12px;font-weight:650;line-height:1.5;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.ps-root .ps-ovlmetric-alert dd{color:var(--ps-f-danger)}
.ps-root .ps-ovlfoot{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ps-root .ps-ovlverdict{display:inline-flex;align-items:center;min-height:20px;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:650;white-space:nowrap}
.ps-root .ps-ovlverdict-ok{color:var(--ps-f-success);background:var(--ps-f-successbg)}
.ps-root .ps-ovlverdict-warn{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-ovlverdict-danger{color:var(--ps-f-danger);background:var(--ps-f-dangerbg)}
.ps-root .ps-ovlpending{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border:1px solid var(--ps-f-warnline);border-radius:999px;color:var(--ps-f-warn);background:var(--ps-f-warnbg);font-size:11px;font-weight:600;white-space:nowrap}
.ps-root .ps-ovlactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 16px 14px}
.ps-root .ps-ovlconfirm{margin:0 16px 14px;padding:12px 14px;border:1px solid var(--ps-f-warnline);border-radius:11px;background:var(--ps-f-warnbg)}
.ps-root .ps-ovlconfirmtitle{margin:0;color:var(--ps-f-warn);font-size:12.5px;font-weight:700}
.ps-root .ps-ovlconfirmlist{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.ps-root .ps-ovlconfirmitem{display:inline-flex;align-items:center;gap:7px;padding:6px 9px;border:1px solid var(--ps-f-warnline);border-radius:8px;background:var(--ps-card);color:var(--ps-text);font-size:12px;cursor:pointer}
.ps-root .ps-ovlconfirmitem:has(input:not(:checked)){opacity:.6}
.ps-root .ps-ovlconfirmitem input{width:15px;height:15px;margin:0;accent-color:var(--ps-accent)}
.ps-root .ps-ovlconfirmactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.ps-root .ps-ovlconfirmhint{margin:6px 0 0;color:var(--ps-text2);font-size:11.5px;line-height:1.7}
.ps-root .ps-ovldismissed{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;padding:8px 12px;border:1px solid var(--ps-border);border-radius:10px;background:var(--ps-soft);color:var(--ps-text2);font-size:12px}
.ps-root .ps-ovlempty{padding:26px 16px;border:1px dashed var(--ps-border);border-radius:12px;text-align:center;color:var(--ps-text2);background:var(--ps-card)}
.ps-root .ps-ovlempty strong{display:block;margin-bottom:4px;color:var(--ps-text)}
.ps-root .ps-ovlchip{display:inline-flex;align-items:center;gap:5px;min-height:22px;padding:2px 9px;border:1px solid var(--ps-f-brandline);border-radius:999px;color:var(--ps-accent);background:var(--ps-f-brandtint);font-size:11.5px;font-weight:650;white-space:nowrap;cursor:pointer;transition:background .16s ease,color .16s ease}
.ps-root .ps-ovlchip:hover{background:var(--ps-card)}
.ps-root .ps-ovlchip-danger{border-color:rgba(161,63,63,.32);color:var(--ps-f-danger);background:var(--ps-f-dangerbg)}
.ps-root .ps-ovlchip-warn{border-color:var(--ps-f-warnline);color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-ovlchip-info{border-color:rgba(50,108,155,.26);color:var(--ps-f-info);background:var(--ps-f-infobg)}
.ps-root .ps-ovlnote{margin:9px 0 0;padding:9px 11px;border:1px solid var(--ps-border);border-left:3px solid var(--ps-accent);border-radius:9px;background:var(--ps-soft);color:var(--ps-text2);font-size:12px;line-height:1.75;overflow-wrap:anywhere}
.ps-root .ps-ovlnote p{margin:0}
.ps-root .ps-ovlnote p+p{margin-top:5px}
.ps-root .ps-ovlnotefeat{display:inline-block;margin-right:6px;padding:1px 7px;border-radius:999px;color:var(--ps-text3);background:var(--ps-card);font-size:11px;white-space:nowrap}
.ps-root .ps-checkupbtn.is-copied{border-color:var(--ps-f-success);color:var(--ps-f-success);background:var(--ps-f-successbg)}
@container plugin-slim (max-width:650px){.ps-root .ps-ovlmembers{grid-template-columns:1fr}.ps-root .ps-ovlmetrics{grid-template-columns:repeat(2,minmax(0,1fr))}.ps-root .ps-ovlactions,.ps-root .ps-ovlconfirmactions{flex-direction:column;align-items:stretch}.ps-root .ps-ovlactions .ps-btn,.ps-root .ps-ovlconfirmactions .ps-btn{width:100%}}
/* ===== 任务单 18 · 3 层应用工作台（旗舰重构） ===== */
/* --- 顶部常驻 App Bar --- */
.ps-root .ps-appbar-id{min-width:0}
.ps-root .ps-appbar-actions{position:relative;display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:0 1 auto}
.ps-root .ps-appbar .ps-titleline{gap:8px}
.ps-root .ps-updatebtn{display:inline-flex;align-items:center;gap:6px;min-height:26px;padding:3px 10px;border:1px solid var(--ps-border);border-radius:999px;background:var(--ps-card);color:var(--ps-text2);font-size:12px;font-weight:650;line-height:1.35;cursor:pointer;transition:border-color .18s ease,color .18s ease,background .18s ease}
.ps-root .ps-updatebtn:hover:not(:disabled){border-color:var(--ps-f-brandline);color:var(--ps-accent)}
.ps-root .ps-updatebtn:disabled{opacity:.6;cursor:default}
.ps-root .ps-updatebtn-ok{border-color:rgba(35,114,77,.34);color:var(--ps-f-success);background:var(--ps-f-successbg)}
.ps-root .ps-updatebtn-restart{border-color:var(--ps-f-warnline);color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-updatebtn-primary{border-color:var(--ps-accent);color:var(--ps-f-onaccent);background:var(--ps-accent);box-shadow:0 4px 14px -6px var(--ps-glow)}
.ps-root .ps-updatebtn-primary:hover:not(:disabled){color:var(--ps-f-onaccent);background:var(--ps-f-accent2)}
.ps-root .ps-updatebtn .ps-icon{width:13px;height:13px}
.ps-root .ps-icon-spin{animation:ps-spin 1s linear infinite}
.ps-root .ps-spin{animation:ps-spin 1s linear infinite}
@keyframes ps-spin{to{transform:rotate(360deg)}}
/* --- 2px 流光扫描进度条 --- */
/* --- 分阶段状态提示条 --- */
.ps-root .ps-stagestrip-step.is-done{color:var(--ps-f-success)}
.ps-root .ps-stagestrip-step.is-active{color:var(--ps-accent);font-weight:700}
/* --- 5 视图一级导航（名称由用户亲自拍板，严禁改动） --- */
.ps-root .ps-viewtab[aria-selected="true"]{background:var(--ps-card);color:var(--ps-text);box-shadow:0 1px 5px rgba(20,40,28,.10)}
.ps-root .ps-viewtab[aria-selected="true"] .ps-viewbadge{background:var(--ps-f-brandtint);color:var(--ps-accent)}
/* --- 视图容器与淡入过渡 --- */
@keyframes ps-view-enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ps-root .ps-viewhead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.ps-root .ps-viewtitle{margin:0;font-size:17px;font-weight:750;letter-spacing:.01em}
.ps-root .ps-viewnote{margin:4px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.75}
.ps-root .ps-backlink{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border:1px solid var(--ps-border);border-radius:999px;background:var(--ps-card);color:var(--ps-text2);font-size:12px;cursor:pointer}
.ps-root .ps-backlink:hover{color:var(--ps-accent);border-color:var(--ps-f-brandline)}
/* --- 统一可操作通知栏（消灭只报错不给解法） --- */
.ps-root .ps-noticebar-head{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700}
.ps-root .ps-noticebar-body{display:flex;flex-direction:column;gap:7px}
.ps-root .ps-noticebar-reason{margin:0;color:var(--ps-text2);font-size:12px;line-height:1.75;overflow-wrap:anywhere}
.ps-root .ps-noticebar-suggest{margin:0;padding:8px 10px;border-radius:9px;background:var(--ps-card);color:var(--ps-text);font-size:12px;line-height:1.75}
.ps-root .ps-noticebar-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.ps-root .ps-noticebar details{font-size:12px}
.ps-root .ps-noticebar summary{cursor:pointer;color:var(--ps-accent)}
.ps-root .ps-noticebar pre{overflow:auto;max-height:220px;margin:6px 0 0;padding:9px;border-radius:8px;background:var(--ps-soft);color:var(--ps-text2);font-size:11.5px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere}
/* --- 总览：双账本结论卡 + 3 张等高入口卡 --- */
.ps-root .ps-ledger{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ps-root .ps-ledgeritem{padding:12px 14px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-soft)}
.ps-root .ps-ledgerlabel{display:block;color:var(--ps-text2);font-size:12px}
.ps-root .ps-ledgervalue{display:block;margin-top:3px;font-size:21px;font-weight:750;font-variant-numeric:tabular-nums}
.ps-root .ps-ledgernote{display:block;margin-top:3px;color:var(--ps-text3);font-size:11.5px;line-height:1.6}
.ps-root .ps-pulse{animation:ps-pulse 2.6s ease-in-out infinite}
@keyframes ps-pulse{0%,100%{box-shadow:0 0 0 0 rgba(40,120,84,0)}50%{box-shadow:0 0 0 7px rgba(40,120,84,.12)}}
/* --- 休眠减负：减负前 → 减负后 实时进度条 --- */
.ps-root .ps-slimbar{display:flex;flex-direction:column;gap:9px;padding:14px 16px;border:1px solid var(--ps-border);border-radius:13px;background:var(--ps-card)}
.ps-root .ps-slimbar-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ps-root .ps-slimbar-title{font-size:13px;font-weight:700}
.ps-root .ps-slimbar-figure{font-size:13px;font-variant-numeric:tabular-nums;color:var(--ps-text2)}
.ps-root .ps-slimbar-figure b{font-size:19px;color:var(--ps-text);font-weight:750}
.ps-root .ps-slimbar-track{position:relative;height:10px;border-radius:999px;background:var(--ps-soft);overflow:hidden}
.ps-root .ps-slimbar-fill{position:absolute;inset:0 auto 0 0;border-radius:999px;background:linear-gradient(90deg,var(--ps-accent),rgba(40,120,84,.55));transition:width .38s cubic-bezier(.22,1,.36,1)}
.ps-root .ps-slimbarmeta{display:flex;gap:14px;flex-wrap:wrap;color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums}
.ps-root .ps-slimbarmeta b{color:var(--ps-text)}
/* --- 功能重合：多栏并排对比 --- */
.ps-root .ps-ovlcompare{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px;align-items:start}
.ps-root .ps-ovlcompare-head{display:flex;align-items:center;gap:7px;padding:7px 11px;border-radius:9px;background:var(--ps-soft);color:var(--ps-text2);font-size:12px;font-weight:700}
.ps-root .ps-ovlcompare-head-primary{background:var(--ps-f-brandtint);color:var(--ps-accent)}
.ps-root .ps-ovlbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 13px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-soft)}
.ps-root .ps-tokenbar{position:relative;height:8px;border-radius:999px;background:var(--ps-soft);overflow:hidden;min-width:90px;flex:1 1 90px}
.ps-root .ps-tokenbar-fill{position:absolute;inset:0 auto 0 0;border-radius:999px;background:var(--ps-accent)}
/* --- 全部插件：快速筛选胶囊 + 仓库直达 --- */
.ps-root .ps-chip[aria-pressed="true"]{background:var(--ps-card);color:var(--ps-text);box-shadow:0 1px 4px rgba(20,40,28,.08)}
.ps-root .ps-chip .ps-count{color:var(--ps-text3)}
.ps-root .ps-repolink{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--ps-border);border-radius:999px;background:var(--ps-card);color:var(--ps-text2);font-size:11.5px;font-weight:600;text-decoration:none;white-space:nowrap;transition:color .16s ease,border-color .16s ease}
.ps-root .ps-repolink:hover{color:var(--ps-accent);border-color:var(--ps-f-brandline);text-decoration:none}
/* --- 插件详情抽屉（视口级 fixed + 独立内部滚动，不撑破布局） --- */
.ps-drawerhost{${THEME_VARS};position:fixed;inset:0;z-index:9000;color:var(--ps-text);font:13px/1.55 var(--font-family,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif))}
.ps-drawerhost-mask{position:absolute;inset:0;background:rgba(12,22,17,.44);animation:ps-fade-in .18s ease both}
.ps-drawerhost-panel{position:absolute;top:0;right:0;bottom:0;display:flex;flex-direction:column;width:min(440px,100vw);background:var(--ps-card);color:var(--ps-text);border-left:1px solid var(--ps-border);box-shadow:-20px 0 48px -24px var(--ps-f-shadow);animation:ps-drawer-in .26s cubic-bezier(.22,1,.36,1) both}
@keyframes ps-fade-in{from{opacity:0}to{opacity:1}}
.ps-drawerhost-head{flex:0 0 auto;display:flex;align-items:flex-start;gap:10px;padding:16px 18px 12px;border-bottom:1px solid var(--ps-border)}
.ps-drawerhost-headmain{flex:1 1 auto;min-width:0}
.ps-drawerhost-title{margin:0;font-size:16px;font-weight:750;overflow-wrap:anywhere}
.ps-drawerhost-sub{margin:5px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-drawerhost-close{flex:0 0 auto;display:grid;place-items:center;width:30px;height:30px;border:1px solid var(--ps-border);border-radius:9px;background:var(--ps-card);color:var(--ps-text2);cursor:pointer}
.ps-drawerhost-close:hover{color:var(--ps-accent);border-color:var(--ps-f-brandline)}
.ps-drawerhost-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;padding:14px 18px 18px}
/* 抽屉正文复用 .ps-root 的作用域样式（徽章、链接、按钮等），保持独立纵向滚动与内边距，避免撑破宿主。 */
.ps-drawerhost-body.ps-root{display:block;width:auto;max-width:none;height:auto;min-height:0;max-height:none;margin:0;padding:14px 18px 18px;gap:0;overflow-x:hidden;overflow-y:auto;container-type:normal;background:transparent;border:0}
.ps-drawerhost-head.ps-root{display:flex;flex-direction:row;align-items:flex-start;flex-wrap:nowrap;gap:10px;width:auto;max-width:none;height:auto;min-height:0;margin:0;padding:16px 18px 12px;overflow:visible;container-type:normal;background:transparent;border:0;border-bottom:1px solid var(--ps-border)}
.ps-drawerhost-foot.ps-root{display:flex;flex-direction:row;align-items:center;flex-wrap:wrap;gap:8px;width:auto;max-width:none;height:auto;min-height:0;margin:0;padding:12px 18px;overflow:visible;container-type:normal;background:var(--ps-soft);border:0;border-top:1px solid var(--ps-border)}
.ps-drawerhost-foot{flex:0 0 auto;display:flex;gap:8px;flex-wrap:wrap;padding:12px 18px;border-top:1px solid var(--ps-border);background:var(--ps-soft)}
.ps-drawerhost-section{margin-bottom:16px}
.ps-drawerhost-sectiontitle{display:flex;align-items:center;gap:6px;margin:0 0 8px;font-size:12px;font-weight:700;color:var(--ps-text)}
.ps-drawerhost-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 0;border-top:1px solid var(--ps-border)}
.ps-drawerhost-row:first-of-type{border-top:0}
.ps-drawerhost-rowname{flex:1 1 140px;min-width:0;font-size:12px;overflow-wrap:anywhere}
.ps-drawerhost-rowmeta{flex:0 0 auto;color:var(--ps-text2);font-size:11.5px;font-variant-numeric:tabular-nums}
.ps-drawerhost-empty{padding:12px;border:1px dashed var(--ps-border);border-radius:10px;color:var(--ps-text3);font-size:12px;text-align:center}
.ps-drawerhost-skill{padding:9px 10px;border:1px solid var(--ps-border);border-radius:10px;background:var(--ps-soft)}
.ps-drawerhost-skill+.ps-drawerhost-skill{margin-top:7px}
.ps-drawerhost-skillname{font:12px/1.5 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere}
.ps-drawerhost-skilldesc{margin:4px 0 0;color:var(--ps-text2);font-size:11.5px;line-height:1.65;overflow-wrap:anywhere}
.ps-drawerhost-skillmeta{margin-top:4px;color:var(--ps-text3);font-size:11px}
/* --- 窄屏自适应（移至基础规则之后由容器查询统一生效） --- */
/* --- 休眠减负：紧凑行 --- */
.ps-root .ps-slimrow{display:flex;align-items:flex-start;gap:12px;padding:13px 15px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-card);transition:border-color .16s ease,background .16s ease}
.ps-root .ps-slimrow.is-selected{border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint)}
.ps-root .ps-slimrow-check{flex:0 0 auto;display:grid;place-items:center;padding-top:2px}
.ps-root .ps-slimrow-main{flex:1 1 auto;min-width:0}
.ps-root .ps-slimrow-actions{flex:0 0 auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ps-root .ps-slimrows{display:flex;flex-direction:column;gap:8px}
.ps-root .ps-slimgroup{margin-top:14px}
.ps-root .ps-slimgrouphead{margin-bottom:8px}
.ps-root .ps-slimactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
.ps-root .ps-slimconfirm{margin-top:12px}
/* --- 兼容排查：条目 --- */
.ps-root .ps-compatbar{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:10px 13px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-soft);color:var(--ps-text2);font-size:12px}
.ps-root .ps-compatgroup{margin-top:14px}
.ps-root .ps-compatitems{display:flex;flex-direction:column;gap:10px}
.ps-root .ps-compatitem-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ps-root .ps-compatitem-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
/* --- 全部插件：搜索栏 --- */
.ps-root .ps-allsearchbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.ps-root .ps-allsearchbar .ps-search{flex:1 1 260px;min-width:200px}
/* --- 插件名作为详情入口 --- */
.ps-root .ps-pluginnamelink{padding:0;border:0;background:none;color:var(--ps-text);font:inherit;text-align:left;cursor:pointer}
.ps-root .ps-pluginnamelink:hover{color:var(--ps-accent);text-decoration:underline}
/* --- 其它 --- */
.ps-root .ps-ovlmetricmeta{color:var(--ps-text2);font-size:11.5px;font-variant-numeric:tabular-nums}
.ps-root .ps-cleanstate{padding:26px 20px;text-align:center}
.ps-root .ps-selfupdatefallback{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-soft);color:var(--ps-text2);font-size:12px}
.ps-root .ps-selfupdatefallback .ps-diag-cmd{flex:1 1 220px}
/* ===== DS v2 · 旗舰视觉层（任务单 19 / MiniMax-M4）===== */
.ps-root.ps-root{scrollbar-width:thin;scrollbar-color:var(--ps-f-text3) transparent;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.ps-root.ps-root ::-webkit-scrollbar{width:8px;height:8px}
.ps-root.ps-root ::-webkit-scrollbar-thumb{border:2px solid transparent;border-radius:999px;background:color-mix(in srgb,var(--ps-text3) 45%,transparent);background-clip:content-box}
.ps-root.ps-root ::-webkit-scrollbar-track{background:transparent}
/* --- 深色优先：3 级表面 + 1px 微亮描边 + 柔和内高光 --- */
:root[data-theme="dark"] .ps-root.ps-root,:root.dark .ps-root.ps-root,.ps-root[data-theme="dark"].ps-root,:root[data-theme="dark"] .ps-drawerhost.ps-drawerhost,:root.dark .ps-drawerhost.ps-drawerhost,.ps-drawerhost[data-theme="dark"].ps-drawerhost{--ps-f-bg:#0b100d;--ps-f-card:#121915;--ps-f-soft:#19221d;--ps-f-text:#eaf1ec;--ps-f-text2:#a9b8af;--ps-f-text3:#7d8f86;--ps-f-border:rgba(255,255,255,.09);--ps-f-accent:#6fdcab;--ps-f-accent2:#93e9c0;--ps-f-onaccent:#05231a;--ps-f-focus:#8fe6bf;--ps-f-warn:#f2c47c;--ps-f-warnbg:rgba(242,196,124,.12);--ps-f-warnline:rgba(242,196,124,.30);--ps-f-info:#8fc6ec;--ps-f-infobg:rgba(143,198,236,.12);--ps-f-success:#7fd9aa;--ps-f-successbg:rgba(127,217,170,.12);--ps-f-danger:#f4a59f;--ps-f-dangerbg:rgba(244,165,159,.12);--ps-f-brandtint:rgba(111,220,171,.13);--ps-f-brandline:rgba(111,220,171,.34);--ps-f-glow:rgba(111,220,171,.22);--ps-f-beam:rgba(111,220,171,.62);--ps-f-shadow:rgba(0,0,0,.62);--ps-hair:rgba(255,255,255,.07);--ps-hair2:rgba(255,255,255,.14);--ps-elev:0 1px 0 rgba(255,255,255,.04),0 14px 30px -18px rgba(0,0,0,.75);--ps-elev-hi:0 1px 0 rgba(255,255,255,.06),0 26px 52px -20px rgba(0,0,0,.85);--ps-inner:inset 0 1px 0 rgba(255,255,255,.05)}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-root,:root:not([data-theme="light"]):not(.light) .ps-drawerhost{--ps-f-bg:#111713;--ps-f-card:#18201b;--ps-f-soft:#202a23;--ps-f-text:#e5ede8;--ps-f-text2:#a8b8ae;--ps-f-text3:#8fa096;--ps-f-border:#344239;--ps-f-accent:#79c9a1;--ps-f-accent2:#9bdcb9;--ps-f-onaccent:#10271b;--ps-f-focus:#8fd7b2;--ps-f-warn:#efbe6a;--ps-f-warnbg:#302719;--ps-f-warnline:#66502a;--ps-f-info:#8abde4;--ps-f-infobg:#1b2a36;--ps-f-success:#8bd2ac;--ps-f-successbg:#1b2d23;--ps-f-danger:#efa3a0;--ps-f-dangerbg:#352220;--ps-f-brandtint:rgba(121,201,161,.14);--ps-f-brandline:rgba(121,201,161,.36);--ps-f-sheen:rgba(255,255,255,.18);--ps-f-glow:rgba(121,201,161,.20);--ps-f-beam:rgba(121,201,161,.52);--ps-f-flow1:rgba(121,201,161,.26);--ps-f-flow2:rgba(239,190,106,.20);--ps-f-shadow:rgba(0,0,0,.55)}
:root:not([data-theme="light"]):not(.light) .ps-root.ps-root,:root:not([data-theme="light"]):not(.light) .ps-drawerhost.ps-drawerhost{--ps-f-bg:#0b100d;--ps-f-card:#121915;--ps-f-soft:#19221d;--ps-f-text:#eaf1ec;--ps-f-text2:#a9b8af;--ps-f-text3:#7d8f86;--ps-f-border:rgba(255,255,255,.09);--ps-f-accent:#6fdcab;--ps-f-accent2:#93e9c0;--ps-f-onaccent:#05231a;--ps-f-focus:#8fe6bf;--ps-f-warn:#f2c47c;--ps-f-warnbg:rgba(242,196,124,.12);--ps-f-warnline:rgba(242,196,124,.30);--ps-f-info:#8fc6ec;--ps-f-infobg:rgba(143,198,236,.12);--ps-f-success:#7fd9aa;--ps-f-successbg:rgba(127,217,170,.12);--ps-f-danger:#f4a59f;--ps-f-dangerbg:rgba(244,165,159,.12);--ps-f-brandtint:rgba(111,220,171,.13);--ps-f-brandline:rgba(111,220,171,.34);--ps-f-glow:rgba(111,220,171,.22);--ps-f-beam:rgba(111,220,171,.62);--ps-f-shadow:rgba(0,0,0,.62);--ps-hair:rgba(255,255,255,.07);--ps-hair2:rgba(255,255,255,.14);--ps-elev:0 1px 0 rgba(255,255,255,.04),0 14px 30px -18px rgba(0,0,0,.75);--ps-elev-hi:0 1px 0 rgba(255,255,255,.06),0 26px 52px -20px rgba(0,0,0,.85);--ps-inner:inset 0 1px 0 rgba(255,255,255,.05)}}
/* --- 数字与排版比例尺 --- */
.ps-root h1{margin:0;line-height:1.25;font-size:20px;font-weight:700;letter-spacing:.01em}
.ps-root .ps-conclusion{max-width:900px;margin:0;font-size:18px;line-height:1.6;font-weight:680;letter-spacing:-.005em;text-wrap:pretty}
/* --- 顶栏外壳：常驻、分层、细微高光 --- */
.ps-root .ps-appbar-brand{display:flex;min-width:0;flex:1 1 320px;gap:10px;align-items:center}
.ps-root .ps-brandmark{display:grid;place-items:center;flex:0 0 32px;border:0;color:var(--ps-f-accent);background:var(--ps-f-brandtint);width:30px;height:30px;flex-basis:30px;border-radius:9px;box-shadow:var(--ps-inner),0 0 0 1px var(--ps-f-brandline) inset}
.ps-root .ps-version{color:var(--ps-text3);font-variant-numeric:tabular-nums;padding:2px 7px;border:1px solid var(--ps-hair);border-radius:999px;background:var(--ps-soft);font-size:11.5px;font-weight:600}
.ps-root .ps-zerobadge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;color:var(--ps-f-success);background:var(--ps-f-successbg);font-size:12px;font-weight:650;box-shadow:var(--ps-inner)}
/* --- 分段导航：Segmented Tab Bar --- */
.ps-root .ps-viewnav{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:4px;border:1px solid var(--ps-hair);border-radius:13px;background:var(--ps-soft);box-shadow:var(--ps-inner)}
.ps-root .ps-viewtab{line-height:1.4;cursor:pointer;position:relative;display:inline-flex;align-items:center;gap:7px;min-height:34px;padding:6px 14px;border:0;border-radius:9px;background:transparent;color:var(--ps-text2);font-size:13px;font-weight:600;letter-spacing:.01em;transition:color .18s var(--ps-ease),background .18s var(--ps-ease),box-shadow .18s var(--ps-ease),transform .18s var(--ps-ease)}
.ps-root .ps-viewtab:hover{color:var(--ps-text);background:color-mix(in srgb,var(--ps-card) 60%,transparent)}
.ps-root .ps-viewtab[aria-selected="true"],.ps-root .ps-viewtab.is-active{color:var(--ps-text);background:var(--ps-card);box-shadow:var(--ps-inner),0 1px 2px rgba(0,0,0,.10),0 6px 14px -8px rgba(0,0,0,.28)}
.ps-root .ps-viewtab[aria-selected="true"]:after,.ps-root .ps-viewtab.is-active:after{content:"";position:absolute;left:14px;right:14px;bottom:3px;height:2px;border-radius:2px;background:linear-gradient(90deg,transparent,var(--ps-accent),transparent);opacity:.9}
.ps-root .ps-viewbadge{font-variant-numeric:tabular-nums;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--ps-hair);color:var(--ps-text2);font-size:11px;font-weight:700}
.ps-root .ps-viewbadge-warn{background:var(--ps-f-warnbg);color:var(--ps-f-warn)}
.ps-root .ps-viewbadge-danger{background:var(--ps-f-dangerbg);color:var(--ps-f-danger)}
/* --- 体检动效：2px 流光扫描条 + 阶段胶囊 + 呼吸脉冲 --- */
@keyframes ps-scan-bar{0%{background-position:0 0}100%{background-position:200% 0}}
@keyframes ps-view-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes ps-pulse-ring{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ps-accent) 26%,transparent)}50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--ps-accent) 0%,transparent)}}
.ps-root .ps-scanbar{position:relative;height:2px;border-radius:2px;overflow:hidden;background:var(--ps-hair)}
.ps-root .ps-scanbar-fill{position:absolute;inset:0;border-radius:999px;background:linear-gradient(90deg,transparent 0%,var(--ps-accent) 35%,var(--ps-f-accent2) 50%,var(--ps-accent) 65%,transparent 100%);background-size:200% 100%;animation:ps-scan-bar 1.6s linear infinite}
.ps-root .ps-stagestrip{color:var(--ps-text2);font-size:12px;line-height:1.6;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border:1px solid var(--ps-hair);border-radius:12px;background:var(--ps-soft);box-shadow:var(--ps-inner)}
.ps-root .ps-stagestrip-step{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;background:var(--ps-card);color:var(--ps-text2);font-size:12px;font-weight:600;box-shadow:var(--ps-inner)}
.ps-root .ps-stagestrip-arrow{color:var(--ps-text3)}
.ps-root .ps-view{display:flex;flex-direction:column;gap:14px;animation:ps-view-in .26s var(--ps-ease) both}
.ps-root .ps-view>*{flex-shrink:0}
/* --- 卡片面：统一圆角/描边/阴影/悬浮微抬 --- */
.ps-root .ps-hero{overflow:hidden;border:1px solid var(--ps-hair);background:var(--ps-card);border-radius:18px}
.ps-root .ps-herobody{padding:26px 28px}
.ps-root .ps-stat{min-width:0;border:1px solid var(--ps-hair);background:var(--ps-soft);border-radius:14px;padding:14px 16px}
.ps-root .ps-plugin{overflow:hidden;border:1px solid var(--ps-hair);background:var(--ps-card);border-radius:14px}
.ps-root .ps-plugin-main{display:flex;align-items:center;gap:16px;padding:16px 18px}
/* --- 按钮：精炼、克制、聚焦环 --- */
.ps-root .ps-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--ps-border);color:var(--ps-text);background:var(--ps-card);line-height:1.35;min-height:34px;padding:7px 13px;border-color:var(--ps-hair);border-radius:10px;font-weight:600;box-shadow:var(--ps-inner);transition:background .16s var(--ps-ease),border-color .16s var(--ps-ease),transform .12s var(--ps-ease),box-shadow .16s var(--ps-ease)}
.ps-root .ps-btn:hover:not(:disabled){border-color:var(--ps-hair2);background:var(--ps-soft);box-shadow:var(--ps-inner),0 4px 12px -6px rgba(0,0,0,.28)}
.ps-root .ps-btn-primary{border-color:transparent;background:linear-gradient(180deg,var(--ps-f-accent2),var(--ps-accent));color:var(--ps-f-onaccent);box-shadow:var(--ps-inner),0 1px 2px rgba(0,0,0,.18),0 8px 20px -10px var(--ps-glow)}
.ps-root .ps-btn-primary:hover:not(:disabled){border-color:var(--ps-f-accent2);background:linear-gradient(180deg,var(--ps-f-accent2),var(--ps-f-accent2));box-shadow:var(--ps-inner),0 1px 2px rgba(0,0,0,.2),0 12px 26px -10px var(--ps-glow)}
.ps-root .ps-btn-quiet{border-color:transparent;background:transparent;color:var(--ps-text2);box-shadow:none}
.ps-root .ps-btn-small{padding:4px 12px;font-size:12px;min-height:30px;border-radius:9px}
.ps-root .ps-btn-inline{display:inline-flex;align-items:center;justify-content:center;padding:3px 9px;border:1px solid var(--ps-border);color:var(--ps-f-info);background:var(--ps-f-infobg);font-size:12px;line-height:1.35;white-space:nowrap;transition:background .16s ease,border-color .16s ease,transform .16s ease;min-height:26px;border-color:var(--ps-hair);border-radius:8px;font-weight:600}
.ps-root .ps-btn:active:not(:disabled){transform:scale(.98)}
/* --- 胶囊 / 徽章 / 筛选 Chip --- */
.ps-root .ps-status,.ps-root .ps-ovlkind,.ps-root .ps-ovlverdict,.ps-root .ps-era,.ps-root .ps-chip{min-height:21px;padding:2px 9px;border:1px solid transparent;border-radius:999px;font-size:11.5px;font-weight:650;letter-spacing:.01em;box-shadow:var(--ps-inner)}
.ps-root .ps-chips{display:flex;flex-wrap:wrap;padding:4px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-soft);gap:6px}
.ps-root .ps-chip{display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:4px 11px;border:1px solid var(--ps-hair);border-radius:8px;font-size:12px;font-weight:600;background:var(--ps-card);color:var(--ps-text2);cursor:pointer;transition:background .16s var(--ps-ease),border-color .16s var(--ps-ease),color .16s var(--ps-ease)}
.ps-root .ps-chip:hover{background:var(--ps-card);border-color:var(--ps-hair2);color:var(--ps-text)}
.ps-root .ps-chip[aria-pressed="true"],.ps-root .ps-chip.is-active{border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint);color:var(--ps-accent)}
.ps-root .ps-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;padding:4px;border:1px solid var(--ps-border);border-color:var(--ps-hair);border-radius:12px;background:var(--ps-soft);box-shadow:var(--ps-inner)}
.ps-root .ps-tab{min-height:32px;padding:4px 12px;border:0;background:transparent;color:var(--ps-text2);font-size:12px;border-radius:9px;font-weight:600;transition:background .16s var(--ps-ease),color .16s var(--ps-ease)}
.ps-root .ps-tab[aria-selected="true"]{background:var(--ps-card);color:var(--ps-text);font-weight:650;box-shadow:var(--ps-inner),0 1px 2px rgba(0,0,0,.10),0 6px 14px -9px rgba(0,0,0,.35)}
/* --- 进度 / 比例条：细轨 + 渐变填充 --- */
.ps-root .ps-tokenbar,.ps-root .ps-slimbar-track,.ps-root .ps-erabar{height:8px;border-radius:999px;background:var(--ps-hair);overflow:hidden}
.ps-root .ps-tokenbar-fill,.ps-root .ps-slimbar-fill{background:linear-gradient(90deg,var(--ps-accent),var(--ps-f-accent2));border-radius:999px;transition:width .42s var(--ps-ease),flex-basis .42s var(--ps-ease)}
.ps-root .ps-eraseg{transition:width .42s var(--ps-ease),flex-basis .42s var(--ps-ease)}
.ps-root .ps-tokenbar-fill-alt{background:linear-gradient(90deg,var(--ps-f-info),color-mix(in srgb,var(--ps-f-info) 55%,#fff))}
.ps-root .ps-erapill{display:flex;align-items:center;gap:7px;min-width:0;min-height:34px;padding:5px 11px;color:var(--ps-text2);font-size:12px;font-weight:600;line-height:1.35;text-align:left;border:1px solid var(--ps-hair);border-radius:12px;background:var(--ps-card);box-shadow:var(--ps-inner);transition:border-color .18s var(--ps-ease),transform .18s var(--ps-ease)}
.ps-root .ps-erapill:hover{border-color:var(--ps-hair2);transform:translateY(-1px)}
/* --- 功能重合：主将微光描边 --- */
.ps-root .ps-ovlcompare-col{display:flex;flex-direction:column;gap:10px;min-width:0;border:1px solid var(--ps-hair);border-radius:14px;background:var(--ps-soft)}
.ps-root .ps-ovlcompare-head-primary,.ps-root .ps-ovlmember-primary{border-color:var(--ps-f-brandline);background:linear-gradient(180deg,var(--ps-f-brandtint),transparent 70%),var(--ps-card);box-shadow:var(--ps-inner),0 0 0 1px var(--ps-f-brandline) inset,0 10px 26px -16px var(--ps-glow)}
.ps-root .ps-ovlgroup-highlight{border-color:var(--ps-accent);box-shadow:var(--ps-inner),0 0 0 2px var(--ps-accent),0 18px 40px -18px var(--ps-glow)}
/* --- 兼容排查：严重度分组层次 --- */
.ps-root .ps-compatgroup-head{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.ps-root .ps-compatitem{border:1px solid var(--ps-hair);background:var(--ps-card);border-radius:14px;padding:15px 17px}
.ps-root .ps-compatitem-danger,.ps-root .ps-compat-danger{border-left:3px solid var(--ps-f-danger)}
.ps-root .ps-compat-warn{color:var(--ps-f-warn);background:var(--ps-f-warnbg);border-left:3px solid var(--ps-f-warn)}
.ps-root .ps-compat-ok{color:var(--ps-f-success);background:var(--ps-f-successbg);border-left:3px solid var(--ps-f-success)}
.ps-root .ps-diag{margin-top:10px;padding:12px 13px;border:1px solid var(--ps-hair);border-left:3px solid var(--ps-f-warn);border-radius:12px;background:var(--ps-soft);box-shadow:var(--ps-inner)}
.ps-root .ps-diag-cmd{display:inline-block;max-width:100%;padding:5px 8px;color:var(--ps-text);font:12px/1.5 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere;user-select:text;border:1px solid var(--ps-hair);border-radius:8px;background:var(--ps-card);font-family:var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace)}
/* --- 通知栏：低噪点单卡 --- */
.ps-root .ps-noticebar{display:flex;flex-direction:column;gap:9px;padding:12px 14px;border:1px solid var(--ps-hair);border-radius:14px;background:var(--ps-card);box-shadow:var(--ps-inner),var(--ps-elev)}
.ps-root .ps-noticebar-warn{border-color:var(--ps-f-warnline);background:linear-gradient(180deg,var(--ps-f-warnbg),transparent 120%),var(--ps-card)}
.ps-root .ps-noticebar-info{border-color:var(--ps-f-brandline);background:linear-gradient(180deg,var(--ps-f-brandtint),transparent 120%),var(--ps-card)}
/* --- 搜索框 --- */
.ps-root .ps-search input{width:100%;padding:8px 12px 8px 36px;border:1px solid var(--ps-border);color:var(--ps-text);outline:none;height:36px;border-color:var(--ps-hair);border-radius:10px;background:var(--ps-card);box-shadow:var(--ps-inner);transition:border-color .16s var(--ps-ease),box-shadow .16s var(--ps-ease)}
.ps-root .ps-search input:focus{border-color:var(--ps-accent);box-shadow:var(--ps-inner),0 0 0 3px var(--ps-f-brandtint)}
/* --- 右侧插件详情抽屉（视口级）--- */
.ps-drawerhost.ps-drawerhost{position:fixed;inset:0;z-index:9000;display:flex;justify-content:flex-end}
.ps-drawerhost .ps-drawerhost-mask{position:absolute;inset:0;background:rgba(6,10,8,.46);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);animation:ps-mask-in .22s var(--ps-ease) both}
@keyframes ps-mask-in{from{opacity:0}to{opacity:1}}
@keyframes ps-drawer-in{from{transform:translateX(24px);opacity:.4}to{transform:none;opacity:1}}
.ps-drawerhost .ps-drawerhost-panel{position:relative;width:min(440px,100vw);max-width:100vw;height:100%;display:flex;flex-direction:column;border-left:1px solid var(--ps-hair);background:var(--ps-card);box-shadow:-24px 0 60px -24px rgba(0,0,0,.55);animation:ps-drawer-in .28s var(--ps-ease) both}
.ps-drawerhost .ps-drawerhost-head{position:sticky;top:0;z-index:2;padding:16px 20px 14px;border-bottom:1px solid var(--ps-hair);background:color-mix(in srgb,var(--ps-card) 88%,transparent);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
.ps-drawerhost .ps-drawerhost-body{flex:1 1 auto;min-height:0;padding:16px 20px;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin}
.ps-drawerhost .ps-drawerhost-foot{flex:0 0 auto;padding:12px 20px 14px;border-top:1px solid var(--ps-hair);background:var(--ps-card)}
.ps-drawerhost .ps-drawerhost-section{margin-top:18px}
.ps-drawerhost .ps-drawerhost-section:first-child{margin-top:0}
.ps-drawerhost .ps-drawerhost-sectiontitle{display:flex;align-items:center;gap:8px;margin:0 0 10px;color:var(--ps-text3);font-size:11.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.ps-drawerhost .ps-drawerhost-skill,.ps-drawerhost .ps-drawerhost-row{padding:9px 11px;margin-bottom:6px;border:1px solid var(--ps-hair);border-radius:12px;background:var(--ps-soft);box-shadow:var(--ps-inner);transition:border-color .18s var(--ps-ease),transform .18s var(--ps-ease)}
.ps-drawerhost .ps-drawerhost-row:hover,.ps-drawerhost .ps-drawerhost-skill:hover{border-color:var(--ps-hair2);transform:translateY(-1px)}
.ps-drawerhost .ps-drawerhost-close{border-radius:9px;transition:background .16s var(--ps-ease)}
@media (prefers-reduced-motion:reduce){.ps-root .ps-scanbar-fill,.ps-root .ps-icon-spin,.ps-root .ps-spin,.ps-root .ps-pulse,.ps-root .ps-view{animation:none!important}
.ps-drawerhost *{animation:none!important;transition:none!important}}
.ps-root .ps-ledgerbar{margin-top:14px;padding:12px 14px;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-soft)}
.ps-root .ps-ledgerbar-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--ps-text2)}
.ps-root .ps-ledgerbar-title{font-weight:700;color:var(--ps-text);font-size:12.5px}
.ps-root .ps-ledgerbar-total{font-variant-numeric:tabular-nums}
.ps-root .ps-ledgerbar-total b{color:var(--ps-text);font-size:15px;font-weight:750}
.ps-root .ps-ledgerbar-track{display:flex;height:12px;margin-top:9px;border-radius:999px;background:var(--ps-hair);overflow:hidden}
.ps-root .ps-ledgerbar-seg{display:block;height:100%;transition:flex-basis .42s var(--ps-ease),width .42s var(--ps-ease)}
.ps-root .ps-ledgerbar-seg-tools{background:linear-gradient(90deg,#1f9d6b,#34c38f)}
.ps-root .ps-ledgerbar-seg-skills{background:linear-gradient(90deg,#2f9fd0,#6cc5f0)}
.ps-root .ps-ledgerbar-legend{display:flex;gap:16px;flex-wrap:wrap;margin-top:9px;font-size:12px;color:var(--ps-text2);font-variant-numeric:tabular-nums}
.ps-root .ps-ledgerbar-legend span{display:inline-flex;align-items:center;gap:6px}
.ps-root .ps-ledgerbar-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
.ps-root .ps-ledgerbar-dot-tools{background:#34c38f}
.ps-root .ps-ledgerbar-dot-skills{background:#6cc5f0}
.ps-root .ps-ledgerbar-legend b{color:var(--ps-text)}
.ps-root .ps-ovlbars{display:flex;flex-direction:column;gap:9px;margin-top:10px;width:100%}
.ps-root .ps-ovlbarrow{display:flex;flex-direction:column;gap:4px}
.ps-root .ps-ovlbarrow-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px 8px;flex-wrap:wrap;font-size:11.5px;color:var(--ps-text2)}
.ps-root .ps-ovlbarrow-name{font-weight:650;color:var(--ps-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ps-root .ps-ovlbarrow-meta{font-variant-numeric:tabular-nums;white-space:nowrap}
.ps-root .ps-ovlbarrow-track{height:7px;border-radius:999px;background:var(--ps-hair);overflow:hidden}
.ps-root .ps-ovlbarrow-fill{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#d99a2b,#f0c36a);transition:width .42s var(--ps-ease)}
.ps-root .ps-ovlbarrow-fill-primary{background:linear-gradient(90deg,#1f9d6b,#34c38f)}
.ps-root .ps-slimmicro{height:4px;margin-top:7px;border-radius:999px;background:var(--ps-hair);overflow:hidden}
.ps-root .ps-slimmicro-fill{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--ps-accent),var(--ps-f-accent2));transition:width .42s var(--ps-ease)}
@media (max-width:640px){.ps-root .ps-ledgerbar-legend{gap:10px}}
.ps-root>*{flex-shrink:0}
.ps-root>.ps-shell-body{flex:1 1 auto;min-height:0}
.ps-shell-top{flex:0 0 auto;position:relative;z-index:10;border-bottom:1px solid var(--ps-hair);background:var(--ps-bg)}
.ps-shell-top-inner{max-width:1120px;margin:0 auto;padding:12px 24px 10px;display:flex;flex-direction:column;gap:8px}
.ps-shell-top-inner>*{flex-shrink:0}
.ps-busybar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 12px;border-radius:10px;border:1px solid var(--ps-border,rgba(127,127,127,.3));background:var(--ps-surface-2,rgba(127,127,127,.1));color:var(--ps-text,inherit);font-size:13px;line-height:1.5}
.ps-busybar-dot{width:8px;height:8px;border-radius:50%;background:var(--ps-accent,#4f8cff);flex:0 0 auto;animation:ps-busypulse 1.2s ease-in-out infinite}
.ps-busybar-body{flex:1 1 220px;min-width:0}
.ps-busybar-title{font-weight:600}
.ps-busybar-hint{opacity:.82;font-size:12px}
.ps-busybar-timer{font-variant-numeric:tabular-nums;opacity:.9;white-space:nowrap}
.ps-busybar-escape{flex:0 0 auto}
.ps-busy-inline-hint{display:inline-block;margin-left:8px;font-size:12px;opacity:.85}
@keyframes ps-busypulse{0%,100%{opacity:.35}50%{opacity:1}}
.ps-shell-top .ps-appbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:0;padding:0;border:0;background:none}
.ps-shell-top .ps-appbar-brand{flex:1 1 auto;min-width:0;gap:9px}
.ps-shell-top .ps-subtitle{display:none}
.ps-shell-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
.ps-shell-body-inner{max-width:1120px;margin:0 auto;padding:18px 24px 32px;display:flex;flex-direction:column;gap:16px}
.ps-shell-body-inner>*{flex-shrink:0}
.ps-root .ps-plugins>*{flex-shrink:0}
.ps-root .ps-staticbadge{display:inline-flex;align-items:center;margin-left:6px;padding:1px 7px;border:1px solid var(--ps-f-warnline);border-radius:999px;background:var(--ps-f-warnbg);color:var(--ps-f-warn);font-size:10.5px;font-weight:700}
.ps-root .ps-overviewgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:start}
.ps-root .ps-panel{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--ps-hair);border-radius:14px;background:var(--ps-card);box-shadow:var(--ps-inner),var(--ps-elev)}
.ps-root .ps-panelhead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.ps-root .ps-paneltitle{margin:0;color:var(--ps-text);font-size:13.5px;font-weight:720}
.ps-root .ps-panelcount{color:var(--ps-text3);font-size:11.5px;font-variant-numeric:tabular-nums}
.ps-root .ps-panellink{padding:0;border:0;background:none;color:var(--ps-accent);font-size:12px;font-weight:650;cursor:pointer}
.ps-root .ps-panellink:hover{text-decoration:underline}
.ps-root .ps-todolist{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.ps-root .ps-todo{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid var(--ps-hair);border-left:3px solid var(--ps-accent);border-radius:11px;background:var(--ps-soft)}
.ps-root .ps-todo-danger{border-left-color:var(--ps-f-danger)}
.ps-root .ps-todo-warn{border-left-color:var(--ps-f-warn)}
.ps-root .ps-todo-info{border-left-color:var(--ps-f-info)}
.ps-root .ps-todo-body{min-width:0}
.ps-root .ps-todo-title{margin:0;color:var(--ps-text);font-size:13px;font-weight:700;line-height:1.45}
.ps-root .ps-todo-detail{margin:3px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.55}
.ps-root .ps-todo .ps-btn{flex:0 0 auto;white-space:nowrap}
.ps-root .ps-healthycard{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:14px;border:1px solid var(--ps-f-brandline);border-radius:12px;background:var(--ps-f-brandtint)}
.ps-root .ps-healthyicon{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;color:var(--ps-f-onaccent);background:var(--ps-accent)}
.ps-root .ps-healthytitle{margin:4px 0 0;color:var(--ps-text);font-size:13px;font-weight:720}
.ps-root .ps-healthynote{margin:0;color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums}
.ps-root .ps-burdenlist{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}
.ps-root .ps-burdenrow{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;border:1px solid transparent;border-radius:11px;background:none;color:var(--ps-text);text-align:left;cursor:pointer;transition:border-color .16s var(--ps-ease),background .16s var(--ps-ease),transform .16s var(--ps-ease)}
.ps-root .ps-burdenrow:hover,.ps-root .ps-burdenrow:focus-visible{border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint);transform:translateX(2px)}
.ps-root .ps-burdenrank{flex:0 0 26px;color:var(--ps-text3);font-size:12px;font-weight:700;font-variant-numeric:tabular-nums}
.ps-root .ps-burdenrow.is-top .ps-burdenrank{color:var(--ps-accent)}
.ps-root .ps-burdenmain{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:5px}
.ps-root .ps-burdenname{display:flex;align-items:center;gap:5px;min-width:0;font-size:12.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ps-root .ps-burdenlock{display:inline-flex;color:var(--ps-accent)}
.ps-root .ps-burdenbar{display:flex;height:5px;border-radius:999px;background:var(--ps-hair);overflow:hidden}
.ps-root .ps-burdenbar-tools{display:block;height:100%;background:var(--ps-accent)}
.ps-root .ps-burdenbar-skills{display:block;height:100%;background:var(--ps-f-info)}
.ps-root .ps-burdenmeta{flex:0 0 auto;display:flex;flex-direction:column;align-items:flex-end;gap:2px;font-variant-numeric:tabular-nums}
.ps-root .ps-burdenvalue{color:var(--ps-text);font-size:12.5px;font-weight:700}
.ps-root .ps-burdenhint{color:var(--ps-text3);font-size:11px}
.ps-root .ps-burdenarrow{flex:0 0 auto;color:var(--ps-text3);font-size:15px;line-height:1}
.ps-root .ps-burdenempty{margin:0;color:var(--ps-text2);font-size:12px}
@container plugin-slim (max-width:720px){.ps-root .ps-ledger{grid-template-columns:1fr}.ps-root .ps-ovlcompare{grid-template-columns:1fr}.ps-root .ps-appbar-actions{width:100%}.ps-root .ps-viewnav{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin}.ps-root .ps-viewtab{flex:0 0 auto}.ps-root .ps-slimrow{flex-wrap:wrap}.ps-root .ps-slimrow-actions{width:100%}.ps-root .ps-allsearchbar .ps-search{width:100%;min-width:0}}
@media (max-width:820px){.ps-root .ps-overviewgrid{grid-template-columns:1fr}}
@media (max-height:580px),(max-width:720px){.ps-root{height:100%;max-height:100%;overflow-y:auto}.ps-root>.ps-shell-body{flex:0 0 auto;min-height:0;overflow:visible}.ps-shell-top-inner,.ps-shell-body-inner{padding-left:14px;padding-right:14px}}
`


  // ===== 任务单 21 · 体检强度滑块 / 来源徽章 / 批量深扫 样式（花括号严格平衡、顶层 depth 0） =====
  STYLE_TEXT = STYLE_TEXT + `.ps-intensity{display:flex;flex-direction:column;gap:14px;padding:16px 18px;border:1px solid var(--ps-border);border-radius:16px;background:var(--ps-card);box-shadow:var(--ps-elev);container-type:inline-size;container-name:ps-intensity}
.ps-intensity-panel{margin:0 0 14px}
.ps-intensity-card{position:relative;overflow:hidden;padding:16px 18px;border:1px solid var(--ps-border);border-radius:16px;background:var(--ps-card);box-shadow:var(--ps-elev)}
.ps-intensity-card::before{content:"";position:absolute;inset:0;pointer-events:none;border-radius:inherit;background:radial-gradient(110% 130% at 0% 0%,var(--ps-f-brandtint),transparent 58%);opacity:.42}
.ps-intensity-card>.ps-intensity{position:relative;z-index:1;border:0;background:transparent;box-shadow:none;padding:0}
.ps-intensity-popover>.ps-intensity{border:0;box-shadow:none;padding:14px 16px;gap:12px}
/* 顶行：左侧档位读数与说明 + 右侧紧凑三格预算条，消灭宽屏死空与卡片虚胖；窄容器（≤600px）自动折成单列。 */
.ps-intensity-main{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;gap:12px 20px}
.ps-intensity-info{min-width:0}
.ps-intensity-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:18px}
.ps-intensity-title{font-size:11.5px;font-weight:650;letter-spacing:.08em;color:var(--ps-text3)}
.ps-intensity-status{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--ps-accent)}
.ps-intensity-spin{width:10px;height:10px;border-radius:50%;border:2px solid var(--ps-f-brandline);border-top-color:var(--ps-accent);animation:ps-intensity-pulse 1s linear infinite}
.ps-intensity-headline{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-top:2px}
.ps-intensity-tiername{font-size:24px;font-weight:800;line-height:1.15;letter-spacing:.03em;color:var(--ps-text);transition:color .18s var(--ps-ease)}
.ps-intensity-hint{margin:0;color:var(--ps-text3);font-size:12px;line-height:1.45}
.ps-intensity-source{margin:4px 0 0;color:var(--ps-text2);font-size:11.5px;line-height:1.45;font-variant-numeric:tabular-nums}
/* 右侧紧凑预算读数条：三格等宽，与顶行平齐，拖拽实时跳动。 */
.ps-intensity-meta{display:grid;grid-template-columns:repeat(3,minmax(84px,1fr));gap:8px;flex:0 1 auto}
.ps-intensity-tile{min-width:0;padding:7px 11px 8px;border-radius:10px;background:color-mix(in srgb,var(--ps-soft) 78%,transparent);box-shadow:inset 0 0 0 1px var(--ps-hair)}
.ps-intensity-tile-label{display:block;font-size:10.5px;letter-spacing:.03em;color:var(--ps-text3);line-height:1.3}
.ps-intensity-metric{display:block;margin-top:2px;font-size:14px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums;color:var(--ps-text)}
.ps-intensity-gauge{display:block;height:2.5px;margin-top:6px;border-radius:999px;background:var(--ps-hair2);overflow:hidden}
.ps-intensity-gauge i{display:block;height:100%;border-radius:inherit;background:var(--ps-accent);transition:width .24s var(--ps-ease)}
.ps-intensity.is-dragging .ps-intensity-gauge i{transition:none}
/* 中段主角：通栏精密滑轨，轨道内缩 1/12 严格对齐首尾标签中心（0% 轻量 → 100% 极限严丝合缝，无灰尾）。 */
.ps-intensity-control{min-width:0;padding-top:22px}
.ps-intensity-track{position:relative;height:28px;margin:0 calc(100% / 12);cursor:pointer;touch-action:none;outline:none;user-select:none;-webkit-user-select:none}
.ps-intensity-track:focus-visible{outline:2px solid var(--ps-focus);outline-offset:6px;border-radius:10px}
.ps-intensity.is-dragging .ps-intensity-track{cursor:grabbing}
.ps-intensity-rail{position:absolute;left:0;right:0;top:50%;height:6px;margin-top:-3px;border-radius:999px;background:color-mix(in srgb,var(--ps-text3) 18%,var(--ps-soft));box-shadow:inset 0 0 0 1px var(--ps-hair),inset 0 1px 2px rgba(16,28,22,.14)}
.ps-intensity-fill{position:absolute;left:0;top:0;bottom:0;border-radius:999px;background:var(--ps-accent);box-shadow:0 0 10px -2px var(--ps-glow);transition:width .2s var(--ps-ease)}
.ps-intensity.is-dragging .ps-intensity-fill{transition:none}
/* 精密刻度线：置于轨道正下方，不污染轨道本体；已到达档位微亮，当前档位拉长点亮。 */
.ps-intensity-ticks{position:absolute;left:0;right:0;top:calc(50% + 13px);height:7px;pointer-events:none}
.ps-intensity-ticks i{position:absolute;top:0;width:2px;height:5px;margin-left:-1px;border-radius:999px;background:color-mix(in srgb,var(--ps-text3) 34%,transparent);transition:background-color .18s var(--ps-ease),height .18s var(--ps-ease)}
.ps-intensity-ticks i.is-passed{background:color-mix(in srgb,var(--ps-accent) 72%,var(--ps-text2))}
.ps-intensity-ticks i.is-active{height:7px;background:var(--ps-accent)}
/* 精工双环抓手：表面跟随主题卡片色，暗色不刺眼、浅色通透；品牌色外环 + 内芯，拖拽轻浮带柔光。 */
.ps-intensity-thumb{position:absolute;top:50%;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:50%;background:var(--ps-card);border:2.5px solid var(--ps-accent);box-shadow:0 0 0 3px var(--ps-card),0 2px 8px var(--ps-f-shadow);pointer-events:none;transition:left .2s var(--ps-ease),transform .16s var(--ps-ease),box-shadow .16s var(--ps-ease)}
.ps-intensity-thumb::after{content:"";position:absolute;inset:4px;border-radius:50%;background:var(--ps-accent)}
.ps-intensity-track:hover .ps-intensity-thumb{transform:scale(1.1);box-shadow:0 0 0 3px var(--ps-card),0 0 0 6px var(--ps-f-brandtint),0 3px 10px var(--ps-f-shadow)}
.ps-intensity.is-dragging .ps-intensity-thumb{transition:transform .16s var(--ps-ease),box-shadow .16s var(--ps-ease);transform:scale(1.16);box-shadow:0 0 0 3px var(--ps-card),0 0 0 8px var(--ps-f-brandtint),0 4px 14px var(--ps-f-shadow)}
/* 拖拽气泡：跟着抓手顺滑移动，松手吸附归位。 */
.ps-intensity-bubble{position:absolute;left:0;bottom:calc(100% + 6px);height:24px;padding:0 10px;border-radius:999px;background:var(--ps-text);color:var(--ps-card);font-size:11.5px;font-weight:700;line-height:24px;white-space:nowrap;opacity:0;pointer-events:none;box-shadow:0 4px 12px -4px var(--ps-f-shadow);transform:translate(-50%,4px);transition:left .2s var(--ps-ease),opacity .14s var(--ps-ease),transform .14s var(--ps-ease)}
.ps-intensity-bubble::after{content:"";position:absolute;left:50%;top:100%;margin-left:-4px;border:4px solid transparent;border-top-color:var(--ps-text)}
.ps-intensity.is-dragging .ps-intensity-bubble{opacity:1;transform:translate(-50%,0);transition:opacity .14s var(--ps-ease),transform .14s var(--ps-ease)}
.ps-intensity.is-loading .ps-intensity-fill{animation:ps-intensity-dim 1.6s ease-in-out infinite}
.ps-intensity-labels{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));margin-top:12px}
.ps-intensity-label{justify-self:center;padding:2px 8px;border:0;border-radius:999px;background:transparent;color:var(--ps-text3);font:inherit;font-size:11.5px;line-height:1.45;white-space:nowrap;cursor:pointer;transition:color .18s var(--ps-ease),background .18s var(--ps-ease)}
.ps-intensity-label:hover{color:var(--ps-text);background:var(--ps-soft)}
.ps-intensity-label.is-current{color:var(--ps-accent);font-weight:700;background:var(--ps-f-brandtint)}
.ps-intensity-label:focus-visible{outline:2px solid var(--ps-focus);outline-offset:1px}
/* 拖拽中档位名切到强调色：表示这是跟随指针的实时读数，松手后才落盘。 */
.ps-intensity.is-dragging .ps-intensity-tiername{color:var(--ps-accent)}
/* 窄容器（≤600px，含顶栏浮层）：顶行折成单列，预算条铺满；≤420px 收窄 6 个标签内边距与字号，绝不隐藏标签。 */
@container ps-intensity (max-width:600px){.ps-intensity-main{grid-template-columns:minmax(0,1fr);gap:10px}.ps-intensity-meta{width:100%;grid-template-columns:repeat(3,minmax(0,1fr))}}
@container ps-intensity (max-width:420px){.ps-intensity-label{padding:2px 3px;font-size:11px}.ps-intensity-meta{gap:6px}.ps-intensity-tile{padding:6px 8px 7px}.ps-intensity-metric{font-size:13px}}
.ps-intensity.is-disabled{opacity:.62}
.ps-intensity.is-disabled .ps-intensity-track,.ps-intensity.is-disabled .ps-intensity-thumb,.ps-intensity.is-disabled .ps-intensity-label{cursor:not-allowed}
.ps-intensity-pending{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 12px;border:1px solid var(--ps-f-brandline);border-radius:10px;background:var(--ps-f-brandtint);font-size:12px;line-height:1.5;color:var(--ps-text)}
.ps-intensity-pending-text{min-width:0}
.ps-intensity-capsule.is-dirty{border-color:var(--ps-accent)}
.ps-intensity-capsule.is-dirty .ps-intensity-dot{animation:ps-intensity-pulse 1.6s ease-in-out infinite}
.ps-intensity-capsule-wrap{position:static;display:flex;justify-content:flex-end;padding:0}
.ps-intensity-capsule{display:inline-flex;align-items:center;gap:7px;padding:4px 11px;border:1px solid var(--ps-f-brandline);border-radius:999px;background:var(--ps-f-brandtint);color:var(--ps-text);font:inherit;font-size:12px;font-weight:650;cursor:pointer}
.ps-intensity-capsule:focus-visible{outline:2px solid var(--ps-focus);outline-offset:2px}
.ps-intensity-dot{width:8px;height:8px;border-radius:50%;background:var(--ps-accent);box-shadow:0 0 0 0 var(--ps-f-brandtint);animation:ps-intensity-breathe 2.4s ease-in-out infinite}
.ps-intensity-popover{position:absolute;right:0;top:calc(100% + 6px);z-index:40;width:min(420px,calc(100vw - 32px));width:min(420px,calc(100cqw - 32px));max-width:100%;padding:4px;border-radius:16px;background:var(--ps-card);box-shadow:var(--ps-elev-hi)}
.ps-origin{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:650;letter-spacing:.02em;white-space:nowrap}
.ps-origin-official{color:var(--ps-f-info);background:var(--ps-f-infobg);box-shadow:inset 0 0 0 1px rgba(50,108,155,.34)}
.ps-origin-local{color:var(--ps-f-warn);background:var(--ps-f-warnbg);box-shadow:inset 0 0 0 1px rgba(154,90,8,.34)}
.ps-origin-community{color:var(--ps-text2);background:var(--ps-soft);box-shadow:inset 0 0 0 1px var(--ps-hair2)}
.ps-corelock{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:650;color:var(--ps-f-info);background:var(--ps-f-infobg);box-shadow:inset 0 0 0 1px rgba(50,108,155,.3)}
.ps-originfilter{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}
.ps-originstrip{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:6px 0 0}
.ps-originstrip-item{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ps-text2)}
.ps-originstrip-drawer{position:fixed;right:22px;bottom:22px;z-index:40;padding:6px 10px;border-radius:999px;background:var(--ps-card);box-shadow:var(--ps-elev)}
.ps-originstrip-card{margin:0 0 8px;padding-left:2px}
.ps-root .ps-noticebar-stack{display:flex;flex-direction:column;gap:10px}
.ps-root .ps-noticebar.ps-noticebar-scan{flex-direction:row;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-color:var(--ps-f-brandline);background:var(--ps-f-brandtint);box-shadow:var(--ps-inner)}
.ps-root .ps-noticebar.ps-noticebar-scan .ps-noticebar-text{margin-right:auto;font-size:12.5px;font-weight:600;color:var(--ps-text)}
.ps-pendingnote{font-size:12px;color:var(--ps-text2)}
@keyframes ps-intensity-breathe{0%,100%{opacity:.45;transform:scale(1)}50%{opacity:.95;transform:scale(1.08)}}
@keyframes ps-intensity-pulse{0%,100%{opacity:.32;transform:scale(1)}50%{opacity:.9;transform:scale(1.22)}}
@keyframes ps-intensity-dim{0%,100%{opacity:.55}50%{opacity:1}}
/* ===== 任务单 22 · 全部插件清单排序（花括号严格平衡、顶层 depth 0、不引任何外链资源） ===== */
.ps-root .ps-listhead{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px;margin-top:0}
.ps-root .ps-listhead-main{min-width:0;flex:1 1 200px}
.ps-root .ps-sortbar{display:flex;align-items:center;gap:8px;flex:0 0 auto;max-width:100%;min-height:32px}
.ps-root .ps-sortlabel{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto;color:var(--ps-text2);font-size:12px;font-weight:600;white-space:nowrap}
.ps-root .ps-sortselect{appearance:none;-webkit-appearance:none;min-height:32px;max-width:100%;padding:5px 28px 5px 10px;border:1px solid var(--ps-border);border-radius:8px;background:var(--ps-card) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 10 10'%3E%3Cpath d='M2 3.5l3 3 3-3' fill='none' stroke='%2378867e' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") no-repeat right 9px center / 10px 10px;color:var(--ps-text);font:inherit;font-size:12px;font-weight:600;line-height:1.4;cursor:pointer}
.ps-root .ps-sortselect:hover{border-color:var(--ps-f-brandline);background-color:var(--ps-soft)}
.ps-root select:focus-visible{outline:2px solid var(--ps-focus);outline-offset:2px}
.ps-root .ps-sortnote{margin:0;padding-left:9px;border-left:2px solid var(--ps-f-brandline);color:var(--ps-text2);font-size:12px;line-height:1.6;overflow-wrap:anywhere}
@container plugin-slim (max-width:720px){.ps-root .ps-listhead{align-items:flex-start}.ps-root .ps-sortbar{width:100%;justify-content:flex-start}.ps-root .ps-protectedrow{flex-wrap:wrap}}
@container plugin-slim (max-width:520px){.ps-root .ps-sortbar{gap:6px}.ps-root .ps-sortselect{flex:1 1 auto;min-width:0}}
@media (prefers-reduced-motion: reduce){.ps-intensity-fill,.ps-intensity-thumb,.ps-intensity-ticks i,.ps-intensity-bubble,.ps-intensity-label,.ps-intensity-tiername,.ps-intensity-gauge i{transition:none!important;animation:none!important}.ps-intensity-spin,.ps-intensity-dot{animation:none!important}}`

  function isValidReport(value) {
    return Boolean(
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Array.isArray(value.plugins) &&
      value.summary &&
      typeof value.summary === 'object'
    )
  }

  function loadCachedReport() {
    if (isValidReport(cachedReport)) return cachedReport
    if (typeof window === 'undefined' || !window.localStorage) return null
    try {
      var raw = window.localStorage.getItem(REPORT_STORAGE_KEY)
      if (!raw) return null
      var parsed = JSON.parse(raw)
      if (!isValidReport(parsed)) return null
      cachedReport = parsed
      return parsed
    } catch (_) {
      return null
    }
  }

  function saveCachedReport(value) {
    if (!isValidReport(value)) return
    cachedReport = value
    if (typeof window === 'undefined' || !window.localStorage) return
    try {
      window.localStorage.setItem(REPORT_STORAGE_KEY, JSON.stringify(value))
    } catch (_) {
      // Storage may be unavailable or full; in-memory cache still works for this session.
    }
  }

  function readAutoQuickCheckEnabled() {
    if (typeof window === 'undefined' || !window.localStorage) return true
    try {
      var raw = window.localStorage.getItem(AUTO_QUICK_CHECK_KEY)
      return !(raw === 'off' || raw === 'false' || raw === '0')
    } catch (_) {
      return true
    }
  }

  function writeAutoQuickCheckEnabled(enabled) {
    if (typeof window === 'undefined' || !window.localStorage) return
    try {
      window.localStorage.setItem(AUTO_QUICK_CHECK_KEY, enabled === true ? 'on' : 'off')
    } catch (_) {
      // Storage may be unavailable; the in-memory state still applies for this session.
    }
  }

  /**
   * 扣除「先忽略」后的真实角标计数。
   * 只有当 quick-check 的 items 覆盖了全部 issueCount 时才敢逐条过滤；
   * 否则（例如条目被裁剪）保守地沿用原始计数，绝不谎报「一切正常」。
   * @param {object|null} data
   * @param {number} issueCount
   * @param {string} severity
   * @returns {{ count: number, severity: string }}
   */
  function effectiveQuickIssueState(data, issueCount, severity) {
    var total = number(issueCount)
    var items = data && Array.isArray(data.items) ? data.items : null
    // items 一并回传：UpgradeBanner 必须用（与 count 同口径的）已过滤条目，不能拿原始 data.items 自己再算一遍。
    if (!items || items.length < total) return { count: total, severity: severity, items: items || [] }
    var runtimeVersion = data && typeof data.runtimeVersion === 'string' ? data.runtimeVersion : ''
    var remaining = items.filter(function (item) {
      return !isFingerprintDismissed(quickIssueFingerprint(item, runtimeVersion))
    })
    if (remaining.length === 0) return { count: 0, severity: 'ok', items: remaining }
    var next = 'ok'
    remaining.forEach(function (item) {
      var meta = item && COMPAT_BADGES[item.compatStatus]
      if (meta && meta.tone === 'danger') next = 'error'
      else if (next !== 'error' && meta && meta.tone === 'warn') next = 'warn'
    })
    if (next === 'ok') next = severity === 'error' ? 'error' : severity === 'warn' ? 'warn' : 'warn'
    return { count: remaining.length, severity: next, items: remaining }
  }

  function getQuickCheckSnapshot() {
    var effective = effectiveQuickIssueState(quickCheckState.data, quickCheckState.issueCount, quickCheckState.severity)
    return {
      enabled: readAutoQuickCheckEnabled(),
      status: quickCheckState.status,
      data: quickCheckState.data,
      issueCount: effective.count,
      severity: effective.severity,
      checkedAt: quickCheckState.checkedAt,
    }
  }

  function subscribeQuickCheck(listener) {
    if (typeof listener !== 'function') return function () {}
    quickCheckListeners.push(listener)
    return function () {
      var index = quickCheckListeners.indexOf(listener)
      if (index !== -1) quickCheckListeners.splice(index, 1)
    }
  }

  function emitQuickCheck() {
    var snapshot = getQuickCheckSnapshot()
    quickCheckListeners.slice().forEach(function (listener) {
      try { listener(snapshot) } catch (_) { /* A broken listener must never break the panel. */ }
    })
  }

  function resetQuickCheckState() {
    quickCheckState.status = 'idle'
    quickCheckState.data = null
    quickCheckState.issueCount = 0
    quickCheckState.severity = 'ok'
    quickCheckState.error = null
  }

  /**
   * 开机自动快检：整个面板生命周期内只跑一次。
   * 侧栏图标与主面板共用这一个入口，避免同一轮开机发出两次请求；
   * 「开机快检」开关关闭时直接返回，不发任何请求（既有契约不变）。
   */
  function runAutoQuickCheckOnce() {
    if (quickCheckAutoRan) return
    if (!readAutoQuickCheckEnabled()) return
    quickCheckAutoRan = true
    runQuickCheck()
  }

  function runQuickCheck() {
    if (!readAutoQuickCheckEnabled()) {
      quickCheckQueued = false
      resetQuickCheckState()
      emitQuickCheck()
      return Promise.resolve(null)
    }
    if (quickCheckInFlight) {
      // M21：在途快检不能吞掉写操作后的补跑。记下 queued，等旧响应落地后丢弃它并立刻重拉一次。
      quickCheckQueued = true
      return Promise.resolve(null)
    }
    quickCheckInFlight = true
    quickCheckState.status = 'loading'
    emitQuickCheck()
    return request('quick-check').then(function (data) {
      quickCheckInFlight = false
      if (!readAutoQuickCheckEnabled()) {
        quickCheckQueued = false
        resetQuickCheckState()
        emitQuickCheck()
        return null
      }
      if (quickCheckQueued) {
        quickCheckQueued = false
        return runQuickCheck()
      }
      var count = number(data && data.issueCount)
      var severity = data && typeof data.severity === 'string' ? data.severity : 'ok'
      quickCheckState.status = 'ready'
      quickCheckState.data = data && typeof data === 'object' ? data : null
      quickCheckState.issueCount = count
      quickCheckState.severity = count === 0 ? 'ok' : (severity === 'error' || severity === 'warn' ? severity : 'warn')
      quickCheckState.checkedAt = (data && typeof data.checkedAt === 'string' && data.checkedAt) ? data.checkedAt : new Date().toISOString()
      quickCheckState.error = null
      emitQuickCheck()
      return data
    }).catch(function (error) {
      quickCheckInFlight = false
      if (!readAutoQuickCheckEnabled()) {
        quickCheckQueued = false
        resetQuickCheckState()
        emitQuickCheck()
        return null
      }
      if (quickCheckQueued) {
        quickCheckQueued = false
        return runQuickCheck()
      }
      quickCheckState.status = 'error'
      quickCheckState.data = null
      quickCheckState.issueCount = 0
      quickCheckState.severity = 'ok'
      quickCheckState.error = error
      emitQuickCheck()
      return null
    })
  }

  function setAutoQuickCheckEnabled(enabled) {
    var next = enabled === true
    writeAutoQuickCheckEnabled(next)
    if (!next) {
      quickCheckQueued = false
      resetQuickCheckState()
      emitQuickCheck()
      return false
    }
    runQuickCheck()
    return true
  }

  function readLastRuntimeVersion() {
    if (typeof window === 'undefined' || !window.localStorage) return ''
    try {
      var raw = window.localStorage.getItem(RUNTIME_VERSION_KEY)
      return typeof raw === 'string' ? raw.trim() : ''
    } catch (_) {
      return ''
    }
  }

  function writeLastRuntimeVersion(value) {
    if (typeof window === 'undefined' || !window.localStorage) return
    try {
      window.localStorage.setItem(RUNTIME_VERSION_KEY, typeof value === 'string' ? value : '')
    } catch (_) {
      // Storage may be unavailable; the upgrade banner still works for this session.
    }
  }

  function observeRuntimeVersion(value) {
    if (!isValidReport(value)) return null
    var summary = value.summary || {}
    var current = typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion.trim() : ''
    if (!current) return null
    var previous = readLastRuntimeVersion()
    if (!previous) {
      writeLastRuntimeVersion(current)
      return null
    }
    if (previous === current) return null
    writeLastRuntimeVersion(current)
    return { from: previous, to: current }
  }

  function getUpgradeNotice() {
    if (upgradeNotice) return upgradeNotice
    var report = loadCachedReport()
    if (!isValidReport(report)) return null
    var notice = observeRuntimeVersion(report)
    if (notice) upgradeNotice = notice
    return upgradeNotice
  }

  // 日期口径：npm 发布日期 / 本机安装时间都是绝对时间戳，按 UTC 日历日展示；
  // 若用本地 getMonth/getDate，在 America/Los_Angeles 等负时区会把 2025-01-08T00:00:00Z 显示成 2025-01-07。
  // 仅用于「发布于 / 安装于」这类日期；「上次体检 17:49:32」等本地时刻仍由 lastUsedParts / toLocaleTimeString 按本地时区展示。
  function formatDateOnly(value) {
    if (!value) return ''
    var date = new Date(value)
    if (isNaN(date.getTime())) return ''
    var month = String(date.getUTCMonth() + 1)
    var day = String(date.getUTCDate())
    if (month.length < 2) month = '0' + month
    if (day.length < 2) day = '0' + day
    return date.getUTCFullYear() + '-' + month + '-' + day
  }

  function ensureStyle() {
    if (typeof document === 'undefined' || !document.head) return
    if (document.querySelector('style[' + STYLE_MARKER + ']') !== null) return
    var style = document.createElement('style')
    style.setAttribute(STYLE_MARKER, '')
    style.textContent = STYLE_TEXT
    document.head.appendChild(style)
  }

  function readableError(error, fallback) {
    if (error && typeof error.message === 'string' && error.message) return error.message
    if (typeof error === 'string' && error) return error
    return fallback || '网络连接失败，请确认 DSH 正在运行后再试。'
  }

  /**
   * 宿主准入层（DSH WebServer / connection）在认证或来源检查阶段可能返回纯文本
   * 401/403/503（例如 DSH 0.3 未认证写返回 `401 unauthorized`），不经过轻装 JSON 适配器。
   * 这类拒绝发生在任何 handler 执行之前，必须映射为明确的「未写入」错误；否则
   * response.json() 解析失败会丢掉 code，被误判为「结果待确认」（C-01）。
   */
  function hostRejectionFromStatus(status, rawText) {
    var code = ''
    var message = ''
    if (status === 401) {
      code = 'UNAUTHORIZED'
      message = '需要确认宿主会话身份，请刷新 DSH 页面后重试。'
    } else if (status === 403) {
      code = 'FORBIDDEN'
      message = '宿主拒绝了本次请求，请确认你正在 DSH 面板内操作。'
    } else if (status === 503) {
      code = 'HOST_AUTH_UNAVAILABLE'
      message = '宿主身份校验暂不可用，请稍后重试。'
    }
    if (!code) return null
    var error = new Error(message)
    error.code = code
    var text = typeof rawText === 'string' ? rawText.trim() : ''
    error.detail = text !== '' ? text.slice(0, 160) : ('http ' + status)
    return error
  }

  /** 读取响应体：真实 fetch 用 text()（兼容纯文本拒绝）；仅实现 json() 的 mock 回退。 */
  function readResponseBody(response) {
    if (response && typeof response.text === 'function') {
      return response.text().then(function (raw) {
        if (typeof raw !== 'string' || raw.trim() === '') return { data: null, raw: raw }
        try {
          return { data: JSON.parse(raw), raw: raw }
        } catch (_) {
          return { data: null, raw: raw }
        }
      }, function () {
        return { data: null, raw: '' }
      })
    }
    if (response && typeof response.json === 'function') {
      return response.json().then(function (data) {
        return { data: data === undefined ? null : data, raw: '' }
      }, function () {
        return { data: null, raw: '' }
      })
    }
    return Promise.resolve({ data: null, raw: '' })
  }

  var REQUEST_TIMEOUT_MS = 25000
  var REQUEST_TIMEOUT_LONG_MS = 45000

  // 任务单 21 复审：扫描/写操作超时按体检强度与深扫目标数放宽，避免后端仍在扫描时前端先超时
  // 造成「弹窗报失败但配置实际已改/深扫仍占锁」的错觉（红队 P1-6）。
  var SCAN_TIMEOUT_BASE_MS = { light: 45000, standard: 60000, plus: 75000, deep: 90000, ultra: 105000, max: 120000 }
  function scanRequestTimeoutMs(intensity, targetCount) {
    var tier = normalizeScanIntensity(intensity)
    var base = SCAN_TIMEOUT_BASE_MS[tier] || 60000
    var count = typeof targetCount === 'number' && targetCount > 1 ? targetCount : 0
    if (count === 0) return base
    var perTarget = tier === 'max' ? 8000 : 5000
    return Math.min(300000, base + count * perTarget)
  }

  /** 请求超时：默认 25s；升级与非轻量 npm 核对放宽到 45s；options.timeoutMs 可覆盖。 */
  function requestTimeoutMs(path, init) {
    if (init && typeof init.timeoutMs === 'number' && init.timeoutMs > 0) return init.timeoutMs
    var name = typeof path === 'string' ? path : ''
    if (name === 'upgrade' || name === 'install-skill-slim') return REQUEST_TIMEOUT_LONG_MS
    if (name === 'check-releases' && !(init && init.lightweight === true)) return REQUEST_TIMEOUT_LONG_MS
    return REQUEST_TIMEOUT_MS
  }

  function request(path, options) {
    var init = options || {}
    var headers = { Accept: 'application/json' }
    if (init.body) headers['Content-Type'] = 'application/json'
    var fetchInit = {
      method: init.method || 'GET', headers: headers, body: init.body,
      cache: 'no-store', credentials: 'same-origin',
    }
    var controller = null
    var timer = null
    var timedOut = false
    var cancelled = false
    var externalSignal = init.signal && typeof init.signal === 'object' ? init.signal : null
    var onExternalAbort = null
    function makeTimeoutError() {
      var timeoutError = new Error('请求超时（DSH 可能正在热重载），请点击「重新体检」确认最新状态。')
      timeoutError.code = 'REQUEST_TIMEOUT'
      return timeoutError
    }
    function makeCancelledError() {
      var cancelledError = new Error('已停止等待本次操作响应。')
      cancelledError.code = 'USER_CANCELLED'
      cancelledError.cancelled = true
      return cancelledError
    }
    if (externalSignal && externalSignal.aborted === true) {
      return Promise.reject(makeCancelledError())
    }
    if (typeof AbortController === 'function') {
      try { controller = new AbortController(); fetchInit.signal = controller.signal } catch (_) { controller = null }
    }
    if (externalSignal && typeof externalSignal.addEventListener === 'function') {
      onExternalAbort = function () {
        cancelled = true
        if (controller) { try { controller.abort() } catch (_) { /* 已结束 */ } }
      }
      externalSignal.addEventListener('abort', onExternalAbort)
    }
    if (controller && typeof setTimeout === 'function') {
      timer = setTimeout(function () {
        timedOut = true
        try { controller.abort() } catch (_) { /* abort 失败也必须走超时报错分支 */ }
      }, requestTimeoutMs(path, init))
    }
    function clearTimer() {
      if (timer !== null) { clearTimeout(timer); timer = null }
      if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === 'function') {
        try { externalSignal.removeEventListener('abort', onExternalAbort) } catch (_) { /* ignore */ }
      }
      onExternalAbort = null
    }
    return fetch(API_BASE + path, fetchInit).then(function (response) {
      return readResponseBody(response).then(function (body) {
        clearTimer()
        var data = body.data
        var status = response && typeof response.status === 'number' ? response.status : 0
        if (timedOut && data === null) throw makeTimeoutError()
        if (!response.ok || (data && data.ok === false)) {
          if (!data) {
            // 非 JSON 拒绝（如 DSH WebServer 的纯文本 401 unauthorized）：按状态码映射为宿主拒绝。
            var hostRejection = hostRejectionFromStatus(status, body.raw)
            if (hostRejection) throw hostRejection
            throw new Error('操作未完成（HTTP ' + status + '），请稍后重试。')
          }
          var error = new Error(data && data.error ? data.error : '操作未完成（HTTP ' + status + '），请稍后重试。')
          error.code = data.code || ''
          error.detail = data.detail || ''
          error.snapshotId = data.snapshotId || null
          error.canRevertChanges = data.canRevertChanges === true
          throw error
        }
        if (data === null || typeof data === 'undefined') {
          throw new Error('服务返回了无法识别的内容，请重新体检。')
        }
        return data
      }, function (err) {
        clearTimer()
        throw err
      })
    }, function () {
      clearTimer()
      if (timedOut) throw makeTimeoutError()
      throw new Error('无法连接轻装服务，请确认 DSH 正在运行，或稍后重试。')
    }).then(function (data) {
      if (cancelled) throw makeCancelledError()
      return data
    }, function (err) {
      if (cancelled) throw makeCancelledError()
      throw err
    })
  }

  function number(value) {
    return typeof value === 'number' && isFinite(value) ? value : 0
  }

  function formatNumber(value) {
    try { return new Intl.NumberFormat('zh-CN').format(number(value)) } catch (_) { return String(number(value)) }
  }

  function formatTokens(value) { return '~' + formatNumber(value) + ' tokens' }

  function windowLabel(summary) {
    return summary && typeof summary.usageWindowLabel === 'string' && summary.usageWindowLabel.trim()
      ? summary.usageWindowLabel.trim() : '近 30 天'
  }

  function usageText(plugin, summary) {
    if (plugin.status === 'zero-burden' && number(plugin.alwaysLoadedTools) === 0) return '无常驻工具（无需统计）'
    if (plugin.status === 'sleeping') return '已休眠（当前不启用）'
    if (plugin.status === 'heavy-unknown' && number(plugin.alwaysLoadedTools) === 0 && (plugin.scanIncomplete === true || plugin.hasDynamicRegistration === true)) return '归因未完成，暂无法确认用量'
    if (plugin.used30d === null || typeof plugin.used30d === 'undefined') return windowLabel(summary) + '用量未知'
    return windowLabel(summary) + ' ' + formatNumber(plugin.used30d) + ' 次'
  }

  function lastUsedParts(value, nowMs) {
    if (!value) return null
    var date = new Date(value)
    if (isNaN(date.getTime())) return null
    var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now()
    var elapsed = Math.max(0, now - date.getTime())
    var relative = '刚刚'
    if (elapsed >= 60 * 1000 && elapsed < 60 * 60 * 1000) relative = Math.floor(elapsed / 60000) + ' 分钟前'
    else if (elapsed >= 60 * 60 * 1000 && elapsed < 24 * 60 * 60 * 1000) relative = Math.floor(elapsed / 3600000) + ' 小时前'
    else if (elapsed >= 24 * 60 * 60 * 1000) relative = Math.floor(elapsed / 86400000) + ' 天前'
    return { relative: relative, full: date.toLocaleString('zh-CN', { hour12: false }) }
  }

  function renderBrandIcon(React, size) {
    var h = React.createElement
    return h('svg', {
      className: 'ps-icon', width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
    },
    h('path', { d: 'M8 18.8C7.8 13 10.6 7 18.5 5.1c1.2-.3 1.8.4 1.6 1.6-1.2 7.9-6.3 11.7-12.1 12.1Z', fill: 'currentColor', fillOpacity: 0.16 }),
    h('path', { d: 'M7.5 19.2c2.6-3.2 5.4-6.3 8.8-9.3' }),
    h('path', { d: 'M3.2 13.8h2.6M2.2 16.8h2.6', opacity: 0.6 }))
  }

  function createIcon(React) {
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef
    return function Icon() {
      var snapshotState = useState(function () { return getQuickCheckSnapshot() }), snapshot = snapshotState[0], setSnapshot = snapshotState[1]
      var alive = useRef(true)
      useEffect(function () {
        alive.current = true
        var unsubscribe = subscribeQuickCheck(function (next) { if (alive.current) setSnapshot(next) })
        var timer = setTimeout(function () {
          if (!alive.current) return
          runAutoQuickCheckOnce()
        }, QUICK_CHECK_DELAY_MS)
        return function () {
          alive.current = false
          clearTimeout(timer)
          unsubscribe()
        }
      }, [])
      var enabled = snapshot.enabled !== false
      var count = number(snapshot.issueCount)
      var severity = snapshot.severity === 'error' ? 'error' : snapshot.severity === 'warn' ? 'warn' : 'ok'
      var alerting = enabled && count > 0 && severity !== 'ok'
      var label = alerting
        ? '轻装：发现 ' + formatNumber(count) + ' 个插件' + (severity === 'error' ? '异常' : '风险') + '，点击查看'
        : '轻装：插件体检'
      // 零像素遮挡：角标只做精致小胶囊，warn 级彻底零动画零光环，只有 error 级保留不外溢的微弱提示。
      var pulse = alerting && severity === 'error'
      return h('span', {
        className: 'ps-iconwrap' + (alerting ? ' ps-iconwrap-alert ps-iconwrap-' + severity : ''),
        role: 'img',
        'aria-label': label,
        title: label,
      },
        renderBrandIcon(React, 18),
        pulse ? h('span', { className: 'ps-iconpulse ps-iconpulse-error', 'aria-hidden': 'true' }) : null,
        alerting ? h('span', { className: 'ps-iconbadge ps-iconbadge-' + severity, 'aria-hidden': 'true' }, count > 9 ? '9+' : formatNumber(count)) : null)
    }
  }

  // ===== 任务单 21B · 体检强度 6 档（与后端 lib/attribution.js 严格一致） =====
  // 顺序必须与后端 SCAN_INTENSITY_ORDER 相同：light, standard, plus, deep, ultra, max。
  // sourceLabel 必须保留「源码 X MB」格式（meta 行按 '源码 ' 切分取值）。
  var SCAN_INTENSITY_STORAGE_KEY = 'plugin-slim:scan-intensity:v1'
  var SCAN_INTENSITY_TIERS = [
    { id: 'light', label: '轻量', sessionLimit: 100, fileLimit: 200, sourceLabel: '最近 100 次会话 · 源码 2 MB', hint: '极速低占用，适合日常快速巡检' },
    { id: 'standard', label: '标准', sessionLimit: 300, fileLimit: 500, sourceLabel: '最近 300 次会话 · 源码 6 MB', hint: '均衡推荐，常规插件零截断' },
    { id: 'plus', label: '进阶', sessionLimit: 500, fileLimit: 1000, sourceLabel: '最近 500 次会话 · 源码 10 MB', hint: '介于标准与深度之间，插件较多时稳步加深' },
    { id: 'deep', label: '深度', sessionLimit: 800, fileLimit: 2000, sourceLabel: '最近 800 次会话 · 源码 16 MB', hint: '穿透大型打包插件与长周期历史' },
    { id: 'ultra', label: '深入', sessionLimit: 1200, fileLimit: 3000, sourceLabel: '最近 1200 次会话 · 源码 24 MB', hint: '接近全量，长周期历史与大型打包插件' },
    { id: 'max', label: '极限', sessionLimit: 2000, fileLimit: 5000, sourceLabel: '最近 2000 次会话 · 源码 32 MB', hint: '全量拉满，彻底排查无盲区' },
  ]
  var DEFAULT_SCAN_INTENSITY = 'standard'

  function scanIntensityIndex(value) {
    for (var i = 0; i < SCAN_INTENSITY_TIERS.length; i += 1) {
      if (SCAN_INTENSITY_TIERS[i].id === value) return i
    }
    return 1
  }

  function scanIntensityTier(value) {
    return SCAN_INTENSITY_TIERS[scanIntensityIndex(value)]
  }

  /**
   * 纯函数：按档位 id 取展示名；缺失 / 脏值一律回退给定兜底文案，绝不串档。
   * 用于本地兜底文案（例如旧缓存没有 summary.scanIntensity 时回退「深度」）。
   */
  function scanIntensityLabelOf(value, fallbackLabel) {
    if (typeof value !== 'string') return fallbackLabel
    var trimmed = value.trim()
    for (var i = 0; i < SCAN_INTENSITY_TIERS.length; i += 1) {
      if (SCAN_INTENSITY_TIERS[i].id === trimmed) return SCAN_INTENSITY_TIERS[i].label
    }
    return fallbackLabel
  }

  /** 非法值一律兜底为 standard，绝不把脏值透传给后端。 */
  function normalizeScanIntensity(value) {
    if (typeof value !== 'string') return DEFAULT_SCAN_INTENSITY
    var trimmed = value.trim()
    for (var i = 0; i < SCAN_INTENSITY_TIERS.length; i += 1) {
      if (SCAN_INTENSITY_TIERS[i].id === trimmed) return trimmed
    }
    return DEFAULT_SCAN_INTENSITY
  }

  /** 只读 localStorage：纯函数，0 模块级可变状态。 */
  function readScanIntensity() {
    var stored = null
    try {
      if (typeof localStorage !== 'undefined') stored = localStorage.getItem(SCAN_INTENSITY_STORAGE_KEY)
    } catch (_) { stored = null }
    return normalizeScanIntensity(stored)
  }

  /** 写入 localStorage 并返回归一化后的档位；React state 由 Page 持有。 */
  function applyScanIntensity(value) {
    var next = normalizeScanIntensity(value)
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(SCAN_INTENSITY_STORAGE_KEY, next)
    } catch (_) { /* 只读宿主存储：忽略即可。 */ }
    return next
  }

  /** 纯函数：当前强度下扫描未完整、且仍可深度扫描的插件（休眠 / 未加载一律排除）。 */
  function filterIncompletePlugins(plugins) {
    return (Array.isArray(plugins) ? plugins : []).filter(function (plugin) {
      if (!plugin || plugin.scanIncomplete !== true) return false
      return plugin.status !== 'sleeping' && plugin.status !== 'unloaded'
    })
  }

  // ===== 任务单 21 · 官方 / 社区 / 本地开发 三色来源 =====
  var ORIGIN_META = {
    official: { label: '官方', hint: 'DSH 官方或 @deepseek-ai 发布的插件。' },
    local: { label: '本地开发', hint: '通过 link: / file: 等本地路径加载的自研插件。' },
    community: { label: '社区', hint: '社区发布的第三方插件。' },
  }
  var ORIGIN_FILTERS = [
    { id: 'all', label: '全部来源' },
    { id: 'official', label: '官方' },
    { id: 'community', label: '社区' },
    { id: 'local', label: '本地开发' },
  ]

  /** 来源判定：优先后端 pluginOrigin；旧版缓存缺失时安全兜底，绝不猜错。 */
  function resolvePluginOrigin(plugin) {
    if (!plugin || typeof plugin !== 'object') return 'community'
    var raw = typeof plugin.pluginOrigin === 'string' ? plugin.pluginOrigin.trim() : ''
    if (raw === 'official' || raw === 'local' || raw === 'community') return raw
    // Old cached reports lack pluginOrigin: only trust explicit, unambiguous
    // signals; never infer 'official' from protected alone.
    if (plugin.source === 'local') return 'local'
    var name = typeof plugin.name === 'string' ? plugin.name : ''
    if (name.indexOf('@deepseek-ai/') === 0 || plugin.official === true || plugin.installationBundle === true || plugin.source === 'builtin') return 'official'
    return 'community'
  }

  // ===== 任务单 22 · 全部插件清单排序 =====
  var ALL_SORT_STORAGE_KEY = 'plugin-slim:all-sort:v1'
  var DEFAULT_ALL_SORT = 'default'
  var ALL_SORT_OPTIONS = [
    { id: 'default', label: '默认推荐', hint: '按状态分组展示：建议休眠、待确认、活跃、已休眠、零负担。' },
    { id: 'tokens', label: 'Token 用量（高 → 低）', hint: '按「常驻工具 + Skills 提示词」每轮估算合计降序；已休眠插件当前占用为 0。' },
    { id: 'updated', label: '更新时间（新 → 旧）', hint: '优先按 npm 发布日期，未核对发布日期的按本机安装时间；两者都没有的排在最后。' },
    { id: 'recent', label: '最近使用（近 → 远）', hint: '按最近一次调用时间由近到远；从未调用或用量未知的排在最后。' },
    { id: 'name', label: '名称（A → Z）', hint: '按插件名称升序（中文按本地化排序规则）。' },
  ]

  /** 非法值（含空串、脏值、非字符串）一律回退默认排序，绝不把脏值透传给界面。 */
  function normalizeAllSort(value) {
    if (typeof value !== 'string') return DEFAULT_ALL_SORT
    var trimmed = value.trim()
    for (var i = 0; i < ALL_SORT_OPTIONS.length; i += 1) {
      if (ALL_SORT_OPTIONS[i].id === trimmed) return trimmed
    }
    return DEFAULT_ALL_SORT
  }

  /** 只读 localStorage：纯函数，0 模块级可变状态；宿主存储不可用/抛错时静默回退默认。 */
  function readAllSort() {
    var stored = null
    try {
      if (typeof localStorage !== 'undefined') stored = localStorage.getItem(ALL_SORT_STORAGE_KEY)
    } catch (_) { stored = null }
    return normalizeAllSort(stored)
  }

  /** 写入 localStorage 并返回归一化后的排序；React state 由 Page 持有。 */
  function applyAllSort(value) {
    var next = normalizeAllSort(value)
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(ALL_SORT_STORAGE_KEY, next)
    } catch (_) { /* 只读宿主存储：忽略即可。 */ }
    return next
  }

  /** 时间戳解析：只认非空字符串与有限数字，其余（null / 布尔 / 对象 / 非法日期）一律视为缺失，绝不产生 NaN。 */
  function parseTimestampMs(value) {
    if (typeof value === 'string') { if (value === '') return null }
    else if (typeof value !== 'number' || !isFinite(value)) return null
    var ms = new Date(value).getTime()
    return typeof ms === 'number' && isFinite(ms) ? ms : null
  }

  /**
   * 「更新时间」唯一口径：与卡片 releaseDateText 完全同源（同一份判定，杜绝口径分叉）。
   * 只有 releaseDateSource === 'npm' 且 publishedAt 可解析时才用发布日期；否则回退本机安装时间；两者都缺失/非法 → null。
   */
  function releaseDateInfo(plugin) {
    if (!plugin || typeof plugin !== 'object') return null
    var source = typeof plugin.releaseDateSource === 'string' ? plugin.releaseDateSource : ''
    if (source === 'npm' && typeof plugin.publishedAt === 'string') {
      var publishedMs = parseTimestampMs(plugin.publishedAt)
      if (publishedMs !== null) return { ms: publishedMs, source: 'npm', raw: plugin.publishedAt }
    }
    if (typeof plugin.installedAt === 'string') {
      var installedMs = parseTimestampMs(plugin.installedAt)
      if (installedMs !== null) return { ms: installedMs, source: 'installed', raw: plugin.installedAt }
    }
    return null
  }

  /** 排序用的「更新时间」毫秒；缺失/非法一律 null（置底），绝不伪装成 0 或最新。 */
  function pluginUpdatedAtMs(plugin) {
    var info = releaseDateInfo(plugin)
    return info ? info.ms : null
  }

  /** 排序用的「最近使用」毫秒；从未调用或用量未知一律 null（置底）。 */
  function pluginLastUsedAtMs(plugin) {
    if (!plugin || typeof plugin !== 'object') return null
    return parseTimestampMs(plugin.lastUsedAt)
  }

  /**
   * 「Token 用量」排序键：当前每轮上下文占用，与 Top 5 同口径。
   * 已休眠插件当前未加载、不占每轮上下文；真实档案里休眠插件的报告仍可能残留 Skills 提示词 Token
   * （如已休眠的 brooks-lint 仍带 619），若不归零会排在活跃插件前，与「已休眠插件当前占用为 0」
   * 的提示及 Top 5（排除 sleeping）自相矛盾。故休眠插件一律按 0 参与排序，绝不用残留 Skills 或
   * lastKnownFootprint 顶替当前占用。
   */
  function pluginSortTokens(plugin) {
    if (!plugin || typeof plugin !== 'object') return 0
    if (plugin.status === 'sleeping') return 0
    return pluginTotalContextTokens(plugin)
  }

  /**
   * 全部插件清单排序：纯函数，返回新数组，绝不修改入参（防止污染其它视图与报告原顺序）。
   * 主键相等（含同为缺失）时统一按「名称升序 → entryId 升序」稳定兜底，任何分支都不得产生 NaN。
   */
  function sortPluginsByAllSort(plugins, sortId) {
    var list = Array.isArray(plugins) ? plugins.slice() : []
    var id = normalizeAllSort(sortId)
    if (id === 'default') return list
    function nameOf(plugin) { return String((plugin && (plugin.name || plugin.entryId)) || '') }
    function entryOf(plugin) { return String((plugin && plugin.entryId) || '') }
    function byNameThenEntry(a, b) {
      var byName = nameOf(a).localeCompare(nameOf(b))
      if (byName !== 0) return byName
      return entryOf(a).localeCompare(entryOf(b))
    }
    if (id === 'name') {
      list.sort(byNameThenEntry)
      return list
    }
    if (id === 'tokens') {
      // 已休眠插件按当前占用（0）参与排序，绝不用残留 Skills / lastKnownFootprint 顶替当前占用。
      list.sort(function (a, b) {
        var diff = pluginSortTokens(b) - pluginSortTokens(a)
        if (diff !== 0) return diff
        return byNameThenEntry(a, b)
      })
      return list
    }
    var keyOf = id === 'updated' ? pluginUpdatedAtMs : pluginLastUsedAtMs
    list.sort(function (a, b) {
      var left = keyOf(a)
      var right = keyOf(b)
      if (left === null && right === null) return byNameThenEntry(a, b)
      if (left === null) return 1
      if (right === null) return -1
      if (left !== right) return right - left
      return byNameThenEntry(a, b)
    })
    return list
  }

  // 「扫描未完整」筛选芯片：仅在存在未完整插件或已被选中时才出现（由视图层决定是否渲染）。
  if (Array.isArray(ALL_PLUGIN_CHIPS) && !ALL_PLUGIN_CHIPS.some(function (chip) { return chip && chip.id === 'scan-incomplete' })) {
    ALL_PLUGIN_CHIPS.push({ id: 'scan-incomplete', label: '扫描未完整' })
  }

  // ===== M4 · 方案 A 轻量「轻装 · 技能」推荐卡：持久化键 + 只读安全读写 + 纯函数 =====
  var HIDE_SKILL_PROMO_KEY = 'plugin-slim:hide-skill-promo:v1'
  var SAFE_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

  function readSkillPromoHidden() {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return false
      return localStorage.getItem(HIDE_SKILL_PROMO_KEY) === '1'
    } catch (_) { return false }
  }

  function writeSkillPromoHidden(hidden) {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return
      if (hidden === true) localStorage.setItem(HIDE_SKILL_PROMO_KEY, '1')
      else localStorage.removeItem(HIDE_SKILL_PROMO_KEY)
    } catch (_) { /* 只读宿主：忽略即可。 */ }
  }

  function safeProfileName(raw) {
    if (typeof raw !== 'string') return ''
    var value = raw.trim()
    if (!value || value === '.' || value === '..' || value.indexOf('..') !== -1) return ''
    return SAFE_PROFILE_RE.test(value) ? value : ''
  }

  /** 纯函数：从体检报告推断 profile，生成 dsh-skill-slim 安装命令（只拼字符串，绝不执行、绝不联网）。 */
  function buildSkillSlimInstallCommand(report) {
    var summary = report && typeof report === 'object' && report.summary && typeof report.summary === 'object' ? report.summary : {}
    var profile = safeProfileName(summary.profileName)
    if (!profile && summary.selfUpdate && typeof summary.selfUpdate.upgradeCommand === 'string') {
      var commandMatch = summary.selfUpdate.upgradeCommand.match(/--profile\s+([^\s]+)/)
      if (commandMatch) profile = safeProfileName(commandMatch[1])
    }
    if (!profile && typeof summary.patchPath === 'string') {
      var pathMatch = summary.patchPath.match(/profiles[/\\]([^/\\]+)/)
      if (pathMatch) profile = safeProfileName(pathMatch[1])
    }
    if (!profile) profile = 'desktop'
    return 'dsh plugin --profile ' + profile + ' add dsh-skill-slim'
  }

  /**
   * 纯函数：构造「轻装 · 技能」面板内一键安装的脱敏 Issue 链接。
   * 只带 DSH 运行时版本、轻装版本、能力探测原因码与错误码，绝不含本机路径或任何隐私。
   * @param {{ runtimeVersion?: string, selfVersion?: string, reason?: string, errorCode?: string }} [options]
   * @returns {{ href: string }}
   */
  function buildSkillInstallIssueLink(options) {
    var safeBase = safeIssuesUrl(ISSUES_URL)
    if (!safeBase || !safeBase.href) return null
    var opts = options && typeof options === 'object' ? options : {}
    var runtimeVersion = sanitizeIssueText(opts.runtimeVersion || '', 40) || '未知'
    var selfVersion = sanitizeIssueText(opts.selfVersion || '', 40) || '未知'
    var reason = sanitizeIssueText(opts.reason || '', 60) || 'unknown'
    var errorCode = sanitizeIssueText(opts.errorCode || '', 60) || 'unknown'
    var title = '面板内一键安装「轻装 · 技能」失败（' + errorCode + '）'
    var body = [
      '### 环境',
      '- DSH 运行时：' + runtimeVersion,
      '- 轻装版本：v' + selfVersion,
      '',
      '### 能力探测',
      '- directInstallSkillReason：' + reason,
      '- 错误码：' + errorCode,
      '',
      '### 复现说明',
      '在轻装面板「轻装 · 技能」推荐卡点击一键安装后返回上述错误码，请帮忙适配此 DSH 版本。',
      '',
      '> 本 Issue 由轻装面板一键生成，只含脱敏版本号与错误码，不含任何本机路径或隐私信息。',
    ].join('\n')
    return { href: safeBase.href + '/new?title=' + encodeURIComponent(title) + '&body=' + encodeURIComponent(body) }
  }

  function createPage(React, ctx) {
    function resolveCtx() { return ctx && ctx.current ? ctx.current : ctx }
    function resolveSlots() { var c = resolveCtx(); return c && c.slots ? c.slots : null }
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useLayoutEffect = React.useLayoutEffect || React.useEffect
    var useMemo = React.useMemo
    var useRef = React.useRef

    function glyph(name, size, extraClass) {
      var paths = []
      if (name === 'refresh') paths = [h('path', { key: 'a', d: 'M19 12a7 7 0 1 1-2.05-4.95' }), h('path', { key: 'b', d: 'M19 4v5h-5' })]
      else if (name === 'undo') paths = [h('path', { key: 'a', d: 'M9 7 4 12l5 5' }), h('path', { key: 'b', d: 'M5 12h8a6 6 0 0 1 6 6v1' })]
      else if (name === 'search') paths = [h('circle', { key: 'a', cx: 10.5, cy: 10.5, r: 6.5 }), h('path', { key: 'b', d: 'm16 16 4 4' })]
      else if (name === 'chevron') paths = [h('path', { key: 'a', d: 'm7 10 5 5 5-5' })]
      else if (name === 'lock') paths = [h('rect', { key: 'a', x: 5, y: 10, width: 14, height: 10, rx: 2 }), h('path', { key: 'b', d: 'M8 10V7a4 4 0 0 1 8 0v3' })]
      else if (name === 'check') paths = [h('path', { key: 'a', d: 'm5 12 4 4L19 6' })]
      else if (name === 'spark') paths = [h('path', { key: 'a', d: 'm12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z' }), h('path', { key: 'b', d: 'm19 16 .7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16Z' })]
      else if (name === 'star') paths = [h('path', { key: 'a', d: 'M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.9-5.4 2.9 1-6L3.2 9.6l6.1-.9L12 3.2Z' })]
      else if (name === 'feedback') paths = [h('path', { key: 'a', d: 'M4.5 5.5h15a1.5 1.5 0 0 1 1.5 1.5v7.5a1.5 1.5 0 0 1-1.5 1.5H10l-4.6 3.7a.6.6 0 0 1-1-.45V16H4.5A1.5 1.5 0 0 1 3 14.5V7A1.5 1.5 0 0 1 4.5 5.5Z' })]
      else if (name === 'shield') paths = [h('path', { key: 'a', d: 'M12 3.2 19 6v5.4c0 4.2-2.9 7.6-7 9.4-4.1-1.8-7-5.2-7-9.4V6l7-2.8Z' }), h('path', { key: 'b', d: 'M9 12.2l2.2 2.2 4-4.4' })]
      else if (name === 'external') paths = [h('path', { key: 'a', d: 'M14 4h6v6' }), h('path', { key: 'b', d: 'M20 4 11 13' }), h('path', { key: 'c', d: 'M18 14v5a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 19V9a1.5 1.5 0 0 1 1.5-1.5H11' })]
      else if (name === 'close') paths = [h('path', { key: 'a', d: 'm6.5 6.5 11 11' }), h('path', { key: 'b', d: 'M17.5 6.5 6.5 17.5' })]
      else if (name === 'back') paths = [h('path', { key: 'a', d: 'M14.5 5.5 8 12l6.5 6.5' })]
      else if (name === 'scan') paths = [h('path', { key: 'a', d: 'M4 8.5V6a2 2 0 0 1 2-2h2.5' }), h('path', { key: 'b', d: 'M15.5 4H18a2 2 0 0 1 2 2v2.5' }), h('path', { key: 'c', d: 'M20 15.5V18a2 2 0 0 1-2 2h-2.5' }), h('path', { key: 'd', d: 'M8.5 20H6a2 2 0 0 1-2-2v-2.5' })]
      else if (name === 'github') paths = [h('path', { key: 'a', fill: 'currentColor', stroke: 'none', d: 'M12 2.6a9.4 9.4 0 0 0-2.98 18.32c.47.09.64-.2.64-.45v-1.62c-2.61.57-3.16-1.25-3.16-1.25-.43-1.08-1.04-1.37-1.04-1.37-.85-.58.06-.57.06-.57.94.07 1.43.97 1.43.97.84 1.43 2.2 1.02 2.74.78.08-.61.33-1.02.6-1.26-2.07-.24-4.25-1.04-4.25-4.61 0-1.02.36-1.85.95-2.5-.1-.24-.41-1.19.09-2.48 0 0 .78-.25 2.55.95a8.8 8.8 0 0 1 4.65 0c1.77-1.2 2.55-.95 2.55-.95.5 1.29.19 2.24.09 2.48.6.65.95 1.48.95 2.5 0 3.57-2.19 4.36-4.27 4.59.34.29.64.86.64 1.72v2.55c0 .25.17.55.65.45A9.4 9.4 0 0 0 12 2.6Z' })]
      else if (name === 'clock') paths = [h('circle', { key: 'a', cx: 12, cy: 12, r: 8 }), h('path', { key: 'b', d: 'M12 7.4V12l3.2 2' })]
      // 任务单 22 · 排序双箭头（升/降各一支），与现有图标同一套描边风格。
      else if (name === 'sort') paths = [h('path', { key: 'a', d: 'M7 20V4M4 7l3-3 3 3' }), h('path', { key: 'b', d: 'M17 4v16M14 17l3 3 3-3' })]
      return h('svg', { className: extraClass ? extraClass : 'ps-icon', width: size || 15, height: size || 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, paths)
    }

    function statusBadge(plugin) {
      var status = plugin && plugin.status
      var confidence = plugin && plugin.attributionConfidence
      if (status !== 'sleeping' && status !== 'unloaded' && plugin.scanIncomplete === true) {
        return h('span', {
          className: 'ps-status ps-status-info',
          title: '该插件源码扫描触发上限或存在不可读目录/文件，暂不列入建议休眠',
        }, '扫描未完整')
      }
      if (status === 'heavy-unknown' && plugin.hasDynamicRegistration === true && (plugin.used30d === 0 || number(plugin.alwaysLoadedTools) === 0)) {
        return h('span', {
          className: 'ps-status ps-status-info',
          title: '检测到该插件可能动态注册工具，在存在未归因工具时为防误关暂不列入建议休眠',
        }, '含动态注册')
      }
      if (status === 'heavy-unknown' && (confidence === 'heuristic' || confidence === 'mixed') && plugin.used30d !== null && typeof plugin.used30d !== 'undefined') {
        return h('span', {
          className: 'ps-status ps-status-info',
          title: confidence === 'mixed'
            ? '该插件仅部分工具看到直接注册调用，其余为源码静态推断；为防误休眠在用插件，暂不自动列入建议休眠'
            : '工具归属仅通过源码邻近特征静态推断，置信度较低，因此不自动列入建议休眠',
        }, '归因待确认')
      }
      var meta = STATUS[status] || { label: status || '状态未知', className: 'neutral' }
      return h('span', { className: 'ps-status ps-status-' + meta.className }, meta.label)
    }

    function compatMeta(plugin, runtimeVersion) {
      var compat = plugin && plugin.compat
      if (!compat || typeof compat.status !== 'string') return null
      var meta = compatBadgeMeta(compat.status, runtimeVersion)
      if (!meta) return null
      return { label: meta.label, tone: meta.tone, hint: (typeof compat.reason === 'string' && compat.reason) ? compat.reason : meta.hint }
    }

    function CompatBadge(plugin, runtimeVersion) {
      var meta = compatMeta(plugin, runtimeVersion)
      if (!meta) return null
      return h('span', { className: 'ps-status ps-compat ps-compat-' + meta.tone, title: meta.hint }, meta.label)
    }

    function FrictionBadge(plugin) {
      if (!plugin || plugin.highFriction !== true) return null
      return h('span', {
        className: 'ps-status ps-compat ps-compat-warn',
        title: '近期调用里报错次数多、报错率偏高，建议先排查再决定是否继续使用。',
      }, '高报错摩擦')
    }

    function EraTags(plugin) {
      var tags = plugin && Array.isArray(plugin.eraTags) ? plugin.eraTags : []
      var nodes = tags.filter(function (tag) { return tag && typeof tag.label === 'string' && tag.label }).map(function (tag, index) {
        var tone = tag.tone === 'danger' || tag.tone === 'warn' || tag.tone === 'info' || tag.tone === 'ok' ? tag.tone : 'info'
        var hint = ERA_HINTS[tag.id] || tag.label
        return h('span', { className: 'ps-era ps-era-' + tone, key: (tag.id || 'era') + '-' + index, title: hint }, tag.label)
      })
      if (!nodes.length) return null
      return h('span', { className: 'ps-erarow' }, nodes)
    }

    function releaseDateText(plugin) {
      // 与「更新时间」排序共用同一份判定（releaseDateInfo），卡片文案与排序口径永不各写一套。
      var info = releaseDateInfo(plugin)
      if (!info) return null
      var dateText = formatDateOnly(info.raw)
      if (!dateText) return null
      return info.source === 'npm'
        ? { text: '发布于 ' + dateText, hint: '来自 npm 公开元数据的真实发布日期。' }
        : { text: '安装于 ' + dateText, hint: '这是本机安装时间，不是 npm 发布日期（尚未核对 npm 发布日期）。' }
    }

    function toolErrorText(plugin) {
      var count = number(plugin && plugin.toolErrorCount)
      if (count <= 0) return null
      var rate = plugin && typeof plugin.toolErrorRate === 'number' && isFinite(plugin.toolErrorRate) ? plugin.toolErrorRate : null
      var text = '报错 ' + formatNumber(count) + ' 次'
      if (rate !== null) text += '（报错率 ' + Math.round(rate * 100) + '%）'
      return { text: text, alert: plugin.highFriction === true }
    }

    function isIssuePlugin(plugin) {
      if (!plugin) return false
      var meta = compatMeta(plugin)
      if (meta && (meta.tone === 'danger' || meta.tone === 'warn')) return true
      if (plugin.highFriction === true) return true
      return false
    }

    function issueSeverityOf(plugins) {
      var hasError = false
      var hasWarn = false
      plugins.forEach(function (plugin) {
        var meta = compatMeta(plugin)
        if (meta && meta.tone === 'danger') hasError = true
        else if (meta && meta.tone === 'warn') hasWarn = true
        else if (plugin.highFriction === true) hasWarn = true
      })
      return hasError ? 'error' : hasWarn ? 'warn' : 'ok'
    }

    function errorDetails(error) {
      return error && error.detail ? h('details', null, h('summary', null, '查看技术详情'), h('pre', null, String(error.detail))) : null
    }

    // ===== 顶部常驻 App Bar =====
    // 左侧：Logo + 轻装 + 版本胶囊 + 检查更新 + 0 常驻工具徽章
    // 右侧：重新体检 / 复制体检单 / 撤销 / 开机快检 / 求个 Star / 反馈
    function AppBar(options) {
      // ===== 任务单 21 · 顶栏体检强度胶囊：原生渲染在 .ps-appbar-actions 内，状态全部来自 Page props =====
      var intensityValue = normalizeScanIntensity(options.scanIntensity)
      var intensityTier = scanIntensityTier(intensityValue)
      var intensityOpen = options.intensityMenuOpen === true
      // 重扫中不锁滑块：调档只是选档，是否重扫由用户显式决定（不再与扫描硬绑定）。
      var intensityLocked = Boolean(options.busy)
      var intensityDirty = options.intensityDirty === true
      var intensityReportLabel = typeof options.reportIntensityLabel === 'string' ? options.reportIntensityLabel : ''
      // The outside-click / Escape listener lives in Page's unconditional
      // useEffect (see capsuleRef) so AppBar stays a hook-free render function.
      var capsuleRef = options.capsuleRef || null
      var report = options.report
      var loading = options.loading
      var busy = options.busy
      var scanAge = options.scanAge
      var quick = options.quick || {}
      var onRefresh = options.onRefresh
      var onUndo = options.onUndo
      var onToggleQuickCheck = options.onToggleQuickCheck
      var onCopyCheckup = options.onCopyCheckup
      var onCheckSelfUpdate = options.onCheckSelfUpdate
      var onUpgradeSelf = options.onUpgradeSelf
      var onCopySelfUpdate = options.onCopySelfUpdate
      var checkupCopied = options.checkupCopied === true
      // 实时 Star 数：仅在拿到合法非负整数时才渲染徽章，否则顶栏 100% 保持原版「求个 Star」胶囊。
      var starCountText = formatStarCount(options.starCount)
      var hasStarCount = starCountText !== ''
      var starExact = hasStarCount ? formatExactStarCount(options.starCount) : ''
      var starLinkProps = {
        className: hasStarCount ? 'ps-starbtn has-count' : 'ps-starbtn',
        href: REPO_URL, target: '_blank', rel: 'noopener noreferrer',
        'aria-label': hasStarCount
          ? '在 GitHub 给 dsh-plugin-slim 点个 Star（当前 ' + starExact + ' Stars，在新标签页打开）'
          : '在 GitHub 给 dsh-plugin-slim 点个 Star（在新标签页打开）',
      }
      if (hasStarCount) starLinkProps.title = '当前 ' + starExact + ' Stars · 点击前往 GitHub 点亮'
      var selfUpdate = options.selfUpdate || {}
      var snapshot = report && report.latestSnapshot
      var snapshotSummary = snapshot && snapshot.summary ? snapshot.summary : '最近一次配置修改'
      var undoTitle = '仅撤最近一次修改，最多保留 ' + formatNumber(report && report.summary && report.summary.maxSnapshots || 20) + ' 份快照。'
      var patchWritable = !report || !report.summary || report.summary.patchWritable !== false
      if (!patchWritable) undoTitle += ' 配置文件当前不可写，暂不可撤销。'
      if (snapshot && snapshot.externalModified === true) undoTitle += ' 检测到配置文件曾被外部修改；撤销时若发生冲突，可选择只还原插件开关。'
      var quickEnabled = quick.enabled !== false
      var quickIssueCount = number(quick.issueCount)
      var quickDegraded = Boolean(quick.data && quick.data.degraded === true)
      var quickStatusNote = quickIssueCount > 0
        ? '当前发现 ' + formatNumber(quickIssueCount) + ' 个插件异常。'
        : quick.status === 'error'
          ? '上次快检未完成，可点击「重新体检」确认。'
          : quickDegraded
            ? '快检未能读全插件清单，统计可能偏低。'
            : quick.status === 'ready'
              ? '当前快检未发现异常。'
              : '等待或尚未执行快检。'
      var quickTitle = quickEnabled
        ? '开机后自动跑一次本地快检：纯本地毫秒级、0 token、不联网、不上传任何数据。' + quickStatusNote
        : '开机自动快检已关闭：左侧栏图标不会亮起告警角标。重新打开后可再次自动快检。'
      var selfSummary = report && report.summary ? report.summary : {}
      var selfVersions = resolveSelfVersions(quick, report)
      var selfVersion = selfVersions.selfVersion
      var reportSelfVersion = selfVersions.reportSelfVersion
      var reportFromOlderSelf = selfVersions.reportFromOlderSelf
      var selfInfo = selfSummary.selfUpdate && typeof selfSummary.selfUpdate === 'object' ? selfSummary.selfUpdate : null
      var selfLatestVersion = ''
      if (selfInfo && typeof selfInfo.targetVersion === 'string' && selfInfo.targetVersion.trim()) selfLatestVersion = selfInfo.targetVersion.trim()
      if (!selfLatestVersion && selfInfo && typeof selfInfo.compatibleLatestVersion === 'string' && selfInfo.compatibleLatestVersion.trim()) selfLatestVersion = selfInfo.compatibleLatestVersion.trim()
      if (!selfLatestVersion && selfInfo && typeof selfInfo.latestVersion === 'string' && selfInfo.latestVersion.trim()) selfLatestVersion = selfInfo.latestVersion.trim()
      if (!selfLatestVersion && typeof selfSummary.selfLatestVersion === 'string') selfLatestVersion = selfSummary.selfLatestVersion.trim()
      var reportHasSelfUpdate = selfInfo && typeof selfInfo.hasUpdate === 'boolean'
        ? selfInfo.hasUpdate === true
        : selfSummary.selfUpdateAvailable === true
      // 「已安装但未重启」：运行版本(vX) 与磁盘已安装版本(vY) 不一致，且目标版本已装好。
      // 此时不能再给「一键更新」（后端会判目标版本不高于已安装版本），只需提示重启。
      var selfRestartRequired = reportFromOlderSelf ? false : Boolean(selfInfo && selfInfo.restartRequired === true)
      var selfInstalledVersion = selfRestartRequired && selfInfo && typeof selfInfo.installedVersion === 'string' && selfInfo.installedVersion.trim()
        ? selfInfo.installedVersion.trim()
        : ''
      if (selfRestartRequired && !selfInstalledVersion) selfInstalledVersion = selfLatestVersion
      var selfUpdateAvailable = reportFromOlderSelf || selfRestartRequired
        ? false
        : (reportHasSelfUpdate && buildSelfUpgradeRequest(selfLatestVersion) !== null)
      var selfVersionTitle = reportFromOlderSelf
        ? '轻装当前运行版本 v' + selfVersion + '（缓存体检报告来自 v' + reportSelfVersion + '，已忽略报告中的更新提示）'
        : selfRestartRequired
          ? '轻装当前运行版本 v' + selfVersion + '（本机已安装 v' + selfInstalledVersion + '，重启 DSH 后生效）'
          : selfVersions.liveSelfVersion === '' && reportSelfVersion !== ''
            ? '轻装自身版本 v' + selfVersion + '（版本号来自上次体检报告，当前未执行实时快检）'
            : '轻装自身版本 v' + selfVersion + '（版本号来自本机安装包，不联网查询）'

      // ===== 轻装一键自更新按钮状态机 =====
      var selfStatus = typeof selfUpdate.status === 'string' ? selfUpdate.status : 'idle'
      var selfTargetVersion = typeof selfUpdate.targetVersion === 'string' ? selfUpdate.targetVersion.trim() : ''
      var selfError = typeof selfUpdate.error === 'string' ? selfUpdate.error : ''
      var selfCommand = typeof selfUpdate.command === 'string' ? selfUpdate.command : ''
      var selfCopied = selfUpdate.copied === true
      var selfUpdateInstalled = typeof selfUpdate.installedVersion === 'string' ? selfUpdate.installedVersion.trim() : ''
      var canDirectUpgrade = typeof selfUpdate.canDirectUpgrade === 'boolean'
        ? selfUpdate.canDirectUpgrade
        : (typeof selfSummary.canDirectUpgrade === 'boolean'
          ? selfSummary.canDirectUpgrade
          : Boolean(selfInfo && selfInfo.canDirectUpgrade))
      // 「有新版本」有两种来源：报告自带（selfUpdateAvailable）或刚查过 npm（status=available）。
      // 旧版 DSH 没有内置在线升级接口，两种来源都只能给「复制官方命令」出口，绝不能谎称一键能升级。
      var selfShowRestart = selfStatus === 'restart'
        ? reportFromOlderSelf !== true
        : (selfRestartRequired && selfStatus !== 'available')
      var selfRestartVersion = selfInstalledVersion || selfUpdateInstalled || selfTargetVersion || selfLatestVersion
      var selfPendingVersion = selfShowRestart ? '' : (selfTargetVersion || (selfUpdateAvailable ? selfLatestVersion : ''))
      var reportUpgradeCommand = selfInfo && typeof selfInfo.upgradeCommand === 'string' && selfInfo.upgradeCommand.trim()
        ? selfInfo.upgradeCommand.trim()
        : ''
      var selfCommandText = selfCommand || reportUpgradeCommand || (selfPendingVersion ? selfUpdateCommand(selfPendingVersion) : '')
      var selfButton = null
      if (selfStatus === 'checking') {
        selfButton = h('button', {
          type: 'button', className: 'ps-updatebtn', disabled: true, 'aria-busy': 'true',
          title: '正在查询 npm 公开版本清单…',
        }, glyph('refresh', 13, 'ps-icon-spin'), '检测中…')
      } else if (selfStatus === 'upgrading') {
        selfButton = h('button', {
          type: 'button', className: 'ps-updatebtn ps-updatebtn-primary', disabled: true, 'aria-busy': 'true',
          title: '正在升级轻装自身…',
        }, glyph('refresh', 13, 'ps-icon-spin'), '正在更新…')
      } else if (selfShowRestart) {
        selfButton = h('span', {
          className: 'ps-updatebtn ps-updatebtn-restart', role: 'status',
          title: '轻装' + (selfRestartVersion ? ' v' + selfRestartVersion : '') + ' 已安装在本机（当前运行 v' + (selfVersion || '未知') + '），重启 DeepSeek Harness 后生效。',
        }, glyph('spark', 13), selfRestartVersion ? 'v' + selfRestartVersion + ' 已安装 · 重启生效' : '新版本已安装 · 重启生效')
      } else if (selfStatus === 'done') {
        selfButton = h('span', { className: 'ps-updatebtn ps-updatebtn-ok', role: 'status', title: selfUpdate.message || '轻装已升级到最新版本。' },
          glyph('check', 13), selfUpdate.message || '已是最新 ✓')
      } else if (selfStatus === 'latest') {
        selfButton = h('span', { className: 'ps-updatebtn ps-updatebtn-ok', role: 'status', title: '轻装已经是最新版本。' },
          glyph('check', 13), '已是最新 ✓')
      } else if (selfStatus === 'available' && selfTargetVersion) {
        // 宿主支持在线升级（DSH 0.3+）→ 真正的一键更新；否则降级为「复制官方命令」出口。
        selfButton = canDirectUpgrade
          ? h('button', {
            type: 'button', className: 'ps-updatebtn ps-updatebtn-primary',
            onClick: onUpgradeSelf,
            disabled: loading || Boolean(busy),
            title: '由 DSH 官方插件管理器把轻装升级到 v' + selfTargetVersion + '（需要 DSH 0.3 及以上）',
            'aria-label': '一键更新轻装到 v' + selfTargetVersion,
          }, glyph('spark', 13), '一键更新到 v' + selfTargetVersion)
          : h('span', {
            className: 'ps-updatebtn ps-updatebtn-primary', role: 'status',
            title: '轻装有新版本 v' + selfTargetVersion + '；当前 DSH 未提供在线升级接口，请在下方复制官方命令后到终端执行',
          }, glyph('spark', 13), '有新版本 v' + selfTargetVersion)
      } else if (selfStatus === 'error') {
        selfButton = h('button', {
          type: 'button', className: 'ps-updatebtn', onClick: onCheckSelfUpdate,
          disabled: loading || Boolean(busy),
          title: selfError || '检测更新失败，点击重试',
        }, glyph('refresh', 13), '重试检查更新')
      } else if (selfUpdateAvailable && selfLatestVersion) {
        selfButton = canDirectUpgrade
          ? h('button', {
            type: 'button', className: 'ps-updatebtn ps-updatebtn-primary',
            onClick: onUpgradeSelf,
            disabled: loading || Boolean(busy),
            title: '轻装有新版本 v' + selfLatestVersion + '，点击一键更新',
            'aria-label': '一键更新轻装到 v' + selfLatestVersion,
          }, glyph('spark', 13), '一键更新到 v' + selfLatestVersion)
          : h('span', {
            className: 'ps-updatebtn ps-updatebtn-primary', role: 'status',
            title: '轻装有新版本 v' + selfLatestVersion + '；当前 DSH 未提供在线升级接口，请在下方复制官方命令后到终端执行',
          }, glyph('spark', 13), '有新版本 v' + selfLatestVersion)
      } else {
        selfButton = h('button', {
          type: 'button', className: 'ps-updatebtn',
          onClick: onCheckSelfUpdate,
          disabled: loading || Boolean(busy),
          title: '查询 npm 上轻装的最新版本（只发送包名 dsh-plugin-slim，不上传任何本机数据）',
          'aria-label': '检查轻装是否有新版本',
        }, glyph('refresh', 13), '检查更新')
      }

      return h('header', { className: 'ps-appbar' + (options.combo ? ' is-combo' : '') + (options.comboExternal ? ' is-external' : '') },
        h('div', { className: 'ps-appbar-brand' },
          h('div', { className: 'ps-brandmark' + (options.brandClass || '') }, options.brandIcon || renderBrandIcon(React, 20)),
          h('div', { className: 'ps-appbar-id' },
            h('div', { className: 'ps-titleline' },
              h('h1', null, '轻装'),
              options.familyTitleTail || null,
              !options.combo && selfVersion ? h('span', { className: 'ps-selfversion', title: selfVersionTitle }, 'v' + selfVersion) : null,
              !options.combo ? selfButton : null,
              !options.combo && selfError && selfStatus !== 'error' ? h('span', { className: 'ps-selfupdateerr', role: 'status' }, selfError) : null,
              h('span', { className: 'ps-zerobadge', title: '轻装面板自身不注册 Agent 工具，不额外占用模型每轮上下文' }, '0 常驻工具')),
            h('p', { className: 'ps-subtitle' }, '插件上下文体检与一键休眠'))),
        options.combo ? h('div', { className: 'ps-appbar-meta' },
          selfVersion ? h('span', { className: 'ps-selfversion', title: selfVersionTitle }, 'v' + selfVersion) : null,
          selfButton,
          selfError && selfStatus !== 'error' ? h('span', { className: 'ps-selfupdateerr', role: 'status' }, selfError) : null) : null,
        options.familySwitcher || null,
        options.blankActions ? null : h('div', { className: 'ps-appbar-actions' + (options.actionsClass || '') },
          options.embeddedActions || null,
          scanAge ? h('span', { className: 'ps-scanage', title: '上次体检时间：' + scanAge.full }, '上次体检：' + scanAge.relative) : null,
          h('div', { className: 'ps-intensity-capsule-wrap', ref: capsuleRef },
            h('button', {
              type: 'button', className: 'ps-intensity-capsule' + (intensityDirty ? ' is-dirty' : ''), 'aria-expanded': intensityOpen ? 'true' : 'false',
              'aria-haspopup': 'dialog', 'aria-controls': intensityOpen ? 'ps-intensity-popover' : undefined,
              'aria-label': '体检强度：' + intensityTier.label + '，点击展开调整',
              title: intensityDirty
                ? '已选「' + intensityTier.label + '」，当前报告仍是「' + (intensityReportLabel || '上一档') + '」档（点击展开调整）'
                : '体检强度：' + intensityTier.label + '（点击展开调整）',
              onClick: function () { if (typeof options.onToggleIntensityMenu === 'function') options.onToggleIntensityMenu() },
            },
              h('span', { className: 'ps-intensity-dot', 'aria-hidden': 'true' }),
              h('span', { className: 'ps-intensity-capsule-text' }, intensityTier.label)),
            intensityOpen ? h('div', { className: 'ps-intensity-popover', id: 'ps-intensity-popover', role: 'dialog', 'aria-label': '调整体检强度' },
              ScanIntensitySlider({
                value: intensityValue, disabled: intensityLocked,
                loading: loading === true, pending: intensityDirty, reportLabel: intensityReportLabel,
                onRescan: options.onRescanIntensity,
                dragRef: options.intensityDragRef,
                onChange: function (next) { if (typeof options.onIntensityChange === 'function') options.onIntensityChange(next) },
              })) : null),
          report ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-small' + (options.combo ? ' ps-host-refresh' : ''), onClick: onRefresh, disabled: loading || Boolean(busy),
            title: '重新读取插件、工具与 Skills 清单并重新体检',
          }, glyph('refresh', 14, loading ? 'ps-icon-spin' : ''), loading ? '体检中…' : '重新体检') : null,
          report ? h('button', {
            type: 'button',
            className: 'ps-btn ps-btn-small ps-checkupbtn' + (checkupCopied ? ' is-copied' : ''),
            onClick: onCopyCheckup,
            disabled: loading || Boolean(busy),
            title: '复制一份脱敏体检单（Markdown）：只含公开版本号、统计数字与功能描述，绝不含任何本地路径、用户名或密钥',
          }, checkupCopied ? '已复制 ✓' : '复制体检单') : null,
          snapshot ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: onUndo, disabled: loading || Boolean(busy) || !patchWritable, title: undoTitle },
            glyph('undo', 14), busy === 'undo' ? '撤销中…' : '撤销：' + snapshotSummary) : null,
          h('label', { className: 'ps-switch' + (quickEnabled ? ' is-on' : ''), title: quickTitle },
            h('input', {
              type: 'checkbox', checked: quickEnabled,
              onChange: function (event) { onToggleQuickCheck(event && event.target ? event.target.checked === true : !quickEnabled) },
              'aria-label': '开机自动快检',
            }),
            h('span', { className: 'ps-switchtrack', 'aria-hidden': 'true' }, h('span', { className: 'ps-switchthumb' })),
            h('span', { className: 'ps-switchlabel' }, '开机快检')),
          report ? h('span', { className: 'ps-ghdivider', 'aria-hidden': 'true' }) : null,
          h('div', { className: 'ps-ghgroup' },
            h('a', starLinkProps,
              h('span', { className: 'ps-starbtn-ring', 'aria-hidden': 'true' }),
              h('span', { className: 'ps-starbtn-core', 'aria-hidden': 'true' },
                h('span', { className: 'ps-starbtn-sheen', 'aria-hidden': 'true' })),
              h('span', { className: 'ps-starbtn-star', 'aria-hidden': 'true' }, starBadge()),
              h('span', { className: 'ps-starbtn-label' }, '求个 Star'),
              hasStarCount ? h('span', { className: 'ps-starbtn-count' }, starCountText) : null,
              h('span', { className: 'ps-ghslide', 'aria-hidden': 'true' },
                h('span', { className: 'ps-ghslide-inner' }, '· 喜欢轻装？欢迎点亮'))),
            h('a', {
              className: 'ps-feedbackbtn', href: ISSUES_URL, target: '_blank', rel: 'noopener noreferrer',
              'aria-label': '在 GitHub 提交问题反馈（在新标签页打开）',
            }, glyph('feedback', 15, 'ps-feedbackicon'), h('span', null, '反馈'),
              h('span', { className: 'ps-ghslide', 'aria-hidden': 'true' },
                h('span', { className: 'ps-ghslide-inner' }, '· 提个 Issue'))))),
        // 旧版宿主没有内置在线升级接口时，展开一键复制命令的降级出口。
        !canDirectUpgrade && selfPendingVersion
          ? h('div', { className: 'ps-selfupdatefallback', role: 'note' },
            h('span', null, '当前 DSH 版本未提供内置在线升级接口，请复制命令到终端执行：'),
            h('code', { className: 'ps-diag-cmd' }, selfCommandText),
            h('button', {
              type: 'button', className: 'ps-btn-inline',
              onClick: function () { onCopySelfUpdate(selfCommandText) },
              disabled: !selfCommandText,
            }, selfCopied ? '已复制 ✓' : '一键复制升级命令'))
          : null)
    }

    function ScanProgress(options) {
      var active = options.active === true
      var stages = Array.isArray(options.stages) ? options.stages : []
      if (!active && !stages.length) return null
      return h(React.Fragment, null,
        h('div', { className: 'ps-scanbar' + (active ? ' is-active' : ''), 'aria-hidden': 'true' },
          active ? h('span', { className: 'ps-scanbar-fill' }) : null),
        stages.length ? h('div', { className: 'ps-stagestrip', role: 'status', 'aria-live': 'polite' },
          stages.map(function (stage, index) {
            var state = stage && typeof stage.state === 'string' ? stage.state : 'pending'
            return h(React.Fragment, { key: 'ps-stage-' + index },
              index > 0 ? h('span', { className: 'ps-stagestrip-arrow', 'aria-hidden': 'true' }, '→') : null,
              h('span', {
                className: 'ps-stagestrip-step' + (state === 'done' ? ' is-done' : state === 'active' ? ' is-active' : ''),
                title: stage && stage.detail ? stage.detail : '',
              }, state === 'done' ? glyph('check', 12) : null, stage && stage.text ? stage.text : ''))
          })) : null)
    }

    /** 顶栏常驻操作状态条：busy 非空且 ScanProgress 未显示时，绝不让全页静默变灰。 */
    function BusyBar(options) {
      var busyKey = typeof options.busy === 'string' ? options.busy : ''
      if (!busyKey || options.scanning === true) return null
      var info = busyExplain(busyKey)
      var elapsedMs = number(options.elapsedMs)
      var seconds = Math.max(0, Math.floor(elapsedMs / 1000))
      var canEscape = elapsedMs >= BUSY_ESCAPE_DELAY_MS
      return h('div', { className: 'ps-busybar', role: 'status', 'aria-live': 'polite' },
        h('span', { className: 'ps-busybar-dot', 'aria-hidden': 'true' }),
        h('div', { className: 'ps-busybar-body' },
          h('div', { className: 'ps-busybar-title' }, info.title),
          h('div', { className: 'ps-busybar-hint' }, info.why)),
        h('span', { className: 'ps-busybar-timer' }, '已等待 ' + seconds + ' 秒'),
        canEscape ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-busybar-escape', onClick: options.onEscape }, '停止等待并核对状态') : null)
    }

    function ViewNav(options) {
      var view = options.view
      var badges = options.badges || {}
      function onTabKeyDown(event) {
        if (!event || !event.key) return
        var currentIndex = 0
        for (var i = 0; i < WORKBENCH_VIEWS.length; i += 1) {
          if (WORKBENCH_VIEWS[i].id === view) { currentIndex = i; break }
        }
        var nextIndex = null
        var lastIndex = WORKBENCH_VIEWS.length - 1
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = currentIndex >= lastIndex ? 0 : currentIndex + 1
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = currentIndex <= 0 ? lastIndex : currentIndex - 1
        else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = lastIndex
        if (nextIndex === null) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        var nextId = WORKBENCH_VIEWS[nextIndex].id
        if (typeof options.onChange === 'function') options.onChange(nextId)
        function focusNextTab() {
          if (typeof document === 'undefined') return
          var target = null
          if (typeof document.getElementById === 'function') target = document.getElementById('ps-viewtab-' + nextId)
          if (!target && event.currentTarget && typeof event.currentTarget.querySelectorAll === 'function') {
            var tabs = event.currentTarget.querySelectorAll('[role="tab"]')
            target = tabs && tabs[nextIndex]
          }
          if (target && typeof target.focus === 'function') {
            try { target.focus() } catch (_) { /* 忽略焦点失败 */ }
          }
        }
        // Focus right away (real React keeps the same DOM node across the
        // commit, and hosts that restore focus by id follow it) and once more
        // after the commit for hosts that replace nodes during render.
        focusNextTab()
        setTimeout(focusNextTab, 0)
      }
      return h('nav', { className: 'ps-viewnav', role: 'tablist', 'aria-label': '一级视图导航', onKeyDown: onTabKeyDown },
        WORKBENCH_VIEWS.map(function (item) {
          var badge = badges[item.id]
          var tone = ''
          if (badge && typeof badge.count === 'number' && badge.count > 0) tone = badge.tone ? ' ps-viewbadge-' + badge.tone : ''
          return h('button', {
            key: item.id,
            type: 'button',
            className: 'ps-viewtab',
            role: 'tab',
            id: 'ps-viewtab-' + item.id,
            'aria-selected': view === item.id ? 'true' : 'false',
            'aria-controls': 'ps-viewpanel',
            tabIndex: view === item.id ? 0 : -1,
            onClick: function () { if (typeof options.onChange === 'function') options.onChange(item.id) },
          }, item.label,
            badge && typeof badge.count === 'number' && badge.count > 0
              ? h('span', { className: 'ps-viewbadge' + tone }, formatNumber(badge.count))
              : null)
        }))
    }

    // ===== 统一可操作通知栏（彻底消灭「只报错不给解法」） =====
    function NoticeBar(options) {
      var degraded = options.degraded || null
      var release = options.release || null
      var blocks = []
      // ===== 任务单 21 · 扫描未完整通知：数据来自 Page 的 incompletePlugins（首屏缓存报告即生效） =====
      var incompletePlugins = Array.isArray(options.incompletePlugins) ? options.incompletePlugins : []
      // 文案必须说清「这份报告是哪一档扫出来的」，避免用户已选新档却把旧报告当成新档结果。
      var reportIntensityLabel = typeof options.reportIntensityLabel === 'string' ? options.reportIntensityLabel : ''
      if (incompletePlugins.length) {
        var batchIds = incompletePlugins.slice(0, 30).map(function (plugin) { return plugin.entryId })
        var batchLabel = incompletePlugins.length > 30
          ? '一键深度扫描前 ' + formatNumber(batchIds.length) + ' 个（共 ' + formatNumber(incompletePlugins.length) + ' 个）'
          : '一键深度扫描这 ' + formatNumber(incompletePlugins.length) + ' 个插件'
        blocks.push(h('div', { className: 'ps-noticebar ps-noticebar-scan', key: 'ps-scan-incomplete' },
          h('div', { className: 'ps-noticebar-text', role: 'status' }, '有 ' + formatNumber(incompletePlugins.length) + ' 个插件' + (reportIntensityLabel ? '在「' + reportIntensityLabel + '」档' : '在当前体检强度') + '下扫描未完整。'),
          h('div', { className: 'ps-noticebar-actions' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary',
              disabled: options.disabled === true,
              onClick: function () {
                if (typeof options.onBatchDeepScan !== 'function') return
                options.onBatchDeepScan(batchIds)
              },
            }, batchLabel),
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-small',
              onClick: function () { if (typeof options.onLocateIncomplete === 'function') options.onLocateIncomplete() },
            }, '定位未完整插件'))))
      }
      if (degraded && degraded.active) {
        var reasons = Array.isArray(degraded.reasons) ? degraded.reasons : []
        var guidance = Array.isArray(degraded.guidance) ? degraded.guidance : []
        var technical = []
        if (typeof degraded.probeDetail === 'string' && degraded.probeDetail.trim()) technical.push('工具探测诊断：' + degraded.probeDetail.trim())
        if (Array.isArray(degraded.warnings) && degraded.warnings.length) technical.push(degraded.warnings.map(String).join('\n'))
        var canRetryDegraded = !guidance.length || guidance.some(function (item) { return !item || item.canRetry !== false })
        var canReportDegraded = !guidance.length || guidance.some(function (item) { return !item || item.canReportIssue !== false })
        blocks.push(h('div', { className: 'ps-noticebar ps-noticebar-warn' },
          h('div', { className: 'ps-noticebar-head' }, glyph('shield', 14), '部分数据没读到，但轻装给出了解法'),
          h('div', { className: 'ps-noticebar-body' },
            reasons.length
              ? h('p', { className: 'ps-noticebar-reason' }, '原因：' + reasons.join('；'))
              : h('p', { className: 'ps-noticebar-reason' }, '原因：本次体检没有读全部分插件与工具数据。'),
            guidance.length
              ? h('div', { className: 'ps-noticebar-suggest' }, h('b', null, '解法建议：'), h('span', null, guidance.map(function (item) {
                return item && typeof item.suggestion === 'string' && item.suggestion
                  ? item.title ? item.title + '：' + item.suggestion : item.suggestion
                  : ''
              }).filter(Boolean).join('；')))
              : h('div', { className: 'ps-noticebar-suggest' }, h('b', null, '解法建议：'), h('span', null, '点击「重试读取」重新拉取完整清单；轻装不会把读不到的数据当成 0，也不会因此改动你的任何插件。')),
            h('div', { className: 'ps-noticebar-actions' },
              canRetryDegraded ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: options.onRetry, disabled: options.disabled === true }, glyph('refresh', 13), '重试读取') : null,
              h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: options.onCopyDiagnostics, disabled: options.disabled === true }, '复制诊断信息'),
              options.copyStatus ? h('span', { className: 'ps-scanage', role: 'status' }, options.copyStatus) : null,
              canReportDegraded ? h('a', {
                className: 'ps-issuebtn', href: ISSUES_URL, target: '_blank', rel: 'noopener noreferrer',
                title: '在新标签页打开社区 Issue 页面；预填内容只含公开的运行时与降级类型，不含任何本机路径',
              }, '提交兼容性 Issue ', h('span', { className: 'ps-issuearrow', 'aria-hidden': 'true' }, '↗')) : null),
            technical.length
              ? h('details', { className: 'ps-noticebar-details' },
                h('summary', null, '查看技术详情'),
                h('pre', null, technical.join('\n\n')))
              : null)))
      }
      if (release && release.failed > 0) {
        var failedPackages = Array.isArray(release.failedPackages) ? release.failedPackages : []
        var warnings = Array.isArray(release.warnings) ? release.warnings : []
        blocks.push(h('div', { className: 'ps-noticebar ps-noticebar-info' },
          h('div', { className: 'ps-noticebar-head' }, glyph('clock', 14), 'npm 核对部分失败'),
          h('div', { className: 'ps-noticebar-body' },
            h('p', { className: 'ps-noticebar-reason' }, '已核对 ' + formatNumber(release.checked) + ' 个，另有 ' + formatNumber(release.failed) + ' 个暂未取得（可能超时或本地自研未发布）。'),
            h('div', { className: 'ps-noticebar-suggest' }, h('b', null, '解法建议：'), h('span', null, '只重试失败的条目即可，已成功的不会重复查询；也可以稍后再试一次，或在「兼容排查」里直接提 Issue。')),
            h('div', { className: 'ps-noticebar-actions' },
              h('button', {
                type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary',
                onClick: function () { if (typeof options.onRetryFailed === 'function') options.onRetryFailed(failedPackages) },
                disabled: options.disabled === true || !failedPackages.length,
                title: '只对失败的包名重新查询 npm 公开版本清单（packages: failedPackages, force: true）',
              }, '仅重试失败的 ' + formatNumber(release.failed) + ' 项')),
            warnings.length
              ? h('details', { className: 'ps-noticebar-details' },
                h('summary', null, '查看失败明细（' + formatNumber(warnings.length) + ' 条）'),
                h('pre', null, warnings.map(String).join('\n')))
              : null)))
      }
      if (!blocks.length) return null
      return h('div', { className: 'ps-noticebar-stack' }, blocks)
    }

    // ===== 仓库直达链接（GitHub / GitLab / Gitee 白名单 + https） =====
    function RepoLink(url, pluginName) {
      var safe = safeRepoUrl(url)
      if (!safe) return null
      return h('a', {
        className: 'ps-repolink',
        href: safe,
        target: '_blank',
        rel: 'noreferrer noopener',
        title: '在新标签页打开代码仓库：' + safe,
        'aria-label': (pluginName ? pluginName + ' 的代码仓库' : '代码仓库') + '（在新标签页打开）',
      }, repoLinkLabel(url), h('span', { 'aria-hidden': 'true' }, '↗'))
    }

    function starBadge() {
      return h('svg', {
        className: 'ps-starbadge', width: 24, height: 24, viewBox: '0 0 32 32', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('g', { transform: 'scale(1.3333)' },
          h('path', { className: 'ps-starbadge-core', d: 'M12 3.4l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8L12 3.4Z' })),
        h('path', { className: 'ps-spark ps-spark-1', d: 'M26.5 3.2 Q27.2 5.8 29.8 6.5 Q27.2 7.2 26.5 9.8 Q25.8 7.2 23.2 6.5 Q25.8 5.8 26.5 3.2 Z' }),
        h('path', { className: 'ps-spark ps-spark-2', d: 'M5.2 7.8 Q5.7 9.5 7.4 10 Q5.7 10.5 5.2 12.2 Q4.7 10.5 3 10 Q4.7 9.5 5.2 7.8 Z' }),
        h('path', { className: 'ps-spark ps-spark-3', d: 'M26.4 22.6 Q26.9 24.1 28.4 24.6 Q26.9 25.1 26.4 26.6 Q25.9 25.1 24.4 24.6 Q25.9 24.1 26.4 22.6 Z' }))
    }

    // 首屏插画：等轴测敞口收纳盒 —— 盒内竖着几张插件卡片，其中一枚被取出、伴着月牙进入休眠
    function idleIllustration() {
      function card(x, y, width, height, rx, fillOpacity) {
        return h('rect', {
          x: x, y: y, width: width, height: height, rx: rx,
          fill: 'currentColor', fillOpacity: fillOpacity,
          stroke: 'currentColor', strokeWidth: 2, strokeLinejoin: 'round',
        })
      }

      function sparkle(cx, cy, size, opacity, extraClass) {
        return h('g', { transform: 'translate(' + cx + ' ' + cy + ') scale(' + (size / 6).toFixed(3) + ')' },
          h('path', {
            className: 'ps-illus-spark' + (extraClass ? ' ' + extraClass : ''),
            d: 'M0 -6 Q1.4 -1.4 6 0 Q1.4 1.4 0 6 Q-1.4 1.4 -6 0 Q-1.4 -1.4 0 -6 Z',
            fill: 'currentColor', opacity: opacity,
          }))
      }

      return h('svg', {
        className: 'ps-illus', width: 144, height: 144, viewBox: '0 0 120 120', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('circle', { cx: 60, cy: 62, r: 52, fill: 'currentColor', fillOpacity: 0.035 }),
        h('circle', { cx: 60, cy: 62, r: 40, fill: 'currentColor', fillOpacity: 0.05 }),
        h('ellipse', { cx: 60, cy: 97, rx: 32, ry: 4.6, fill: 'currentColor', fillOpacity: 0.07 }),
        h('path', { d: 'M26 51 L60 34 L94 51 L94 75 L60 58 L26 75 Z', fill: 'currentColor', fillOpacity: 0.04, stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round', opacity: 0.6 }),
        card(32, 42, 13, 26, 3.4, 0.08),
        card(50, 46, 13, 24, 3.4, 0.05),
        card(68, 44, 13, 24, 3.4, 0.08),
        h('path', { d: 'M26 51 L60 68 L60 92 L26 75 Z', fill: 'currentColor', fillOpacity: 0.085, stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M60 68 L94 51 L94 75 L60 92 Z', fill: 'currentColor', fillOpacity: 0.045, stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('circle', { cx: 84, cy: 30, r: 17, fill: 'currentColor', fillOpacity: 0.045 }),
        h('g', { transform: 'rotate(-9 84 30)' },
          h('g', { className: 'ps-illus-lifted' },
            card(74, 20, 20, 20, 4.6, 0.09),
            h('circle', { cx: 80.5, cy: 26.5, r: 1.7, fill: 'currentColor', fillOpacity: 0.5 }),
            h('path', { d: 'M78.5 32.5 H89.5', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', opacity: 0.38 }))),
        h('path', { d: 'M105.36 8.5 A7 7 0 1 0 105.36 17.5', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', opacity: 0.5 }),
        sparkle(16, 30, 4.8, 0.32, ''),
        sparkle(106, 44, 3.7, 0.26, 'ps-illus-spark-2'),
        sparkle(46, 12, 3, 0.22, 'ps-illus-spark-3'))
    }


    /** 方案 A 轻量推荐卡：纯渲染函数，零 Hooks（状态全部由 Page 顶层无条件持有后经 props 传入）。 */
    function SkillPromoCard(options) {
      var opts = options || {}
      var command = typeof opts.command === 'string' && opts.command ? opts.command : buildSkillSlimInstallCommand(opts.report)
      var copied = Boolean(command) && opts.copied === command
      var copyFailed = opts.copied === '__copy_failed__'
      var canDirectInstall = opts.canDirectInstall === true
      var installing = opts.installing === true
      var confirmOpen = opts.confirmOpen === true
      var result = opts.result && typeof opts.result === 'object' ? opts.result : null
      var failed = result !== null && result.ok === false
      var copyLabel = copied ? '已复制 ✓' : (copyFailed ? '请手动选中复制' : '复制安装命令')
      var issueLink = opts.issueHref
        ? h('a', { className: 'ps-skillpromo-issue', href: opts.issueHref, target: '_blank', rel: 'noopener noreferrer' }, '一键提 Issue ↗')
        : null
      return h('section', { className: 'ps-skillpromo', 'aria-label': '轻装 · 技能 推荐' },
        h('span', { className: 'ps-skillpromo-badge', 'aria-hidden': 'true' }, opts.icon || null),
        h('div', { className: 'ps-skillpromo-body' },
          h('p', { className: 'ps-skillpromo-title' }, '想单独管理本地 / 内置 Skill？搭配「轻装 · 技能（dsh-skill-slim）」'),
          h('p', { className: 'ps-skillpromo-text' }, '当前面板负责插件与 Agent 工具常驻开销；轻装 · 技能专门盘点每个 Skill 的每轮常驻与按需正文体积，支持本地 Skill 免重启常驻休眠，安装后自动合并进当前「轻装」顶栏。'),
          h('div', { className: 'ps-skillpromo-cmd' },
            h('code', { className: 'ps-skillpromo-code' }, command),
            h('div', { className: 'ps-skillpromo-actions' },
              canDirectInstall && !failed
                ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: opts.onRequestInstall, disabled: installing || confirmOpen }, installing ? '正在安装…' : '一键安装轻装 · 技能')
                : h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: opts.onCopy }, copyLabel),
              opts.canOpenPluginList ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: opts.onOpenPluginList }, '打开 DSH 插件页') : null,
              h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: opts.onHide, disabled: installing }, '不再提示'))),
          confirmOpen ? h('div', { className: 'ps-skillpromo-confirm', role: 'group', 'aria-label': '确认安装轻装 · 技能' },
            h('p', { className: 'ps-skillpromo-confirmtext' }, '将通过 DSH 官方插件管理器安装 dsh-skill-slim（0 Agent 工具），可随时卸载。'),
            h('div', { className: 'ps-skillpromo-actions' },
              h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: opts.onConfirmInstall, disabled: installing }, installing ? '正在安装…' : '确认安装'),
              h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: opts.onCancelInstall, disabled: installing }, '取消'))) : null,
          result ? h('p', { className: 'ps-skillpromo-result' + (failed ? ' is-error' : ' is-ok'), role: 'status' }, result.message) : null,
          failed ? h('p', { className: 'ps-skillpromo-fallback' }, '可复制上方命令到终端安装；也欢迎把这次失败反馈给我们：', issueLink) : null,
          !canDirectInstall && opts.hasReport === true
            ? h('p', { className: 'ps-skillpromo-fallback' },
              '当前 DSH（' + (opts.runtimeVersion || '未知版本') + '）暂不支持面板内一键安装，可复制上方命令到终端安装，也欢迎反馈适配此版本', issueLink)
            : null,
          copyFailed ? h('p', { className: 'ps-skillpromo-note', role: 'status' }, '当前环境不支持自动复制，请手动选中上方命令复制。') : null))
    }

    /** 上方单行轻横幅：零 Hooks 纯渲染，与下方完整卡共享同一组 Page 顶层状态。 */
    function SkillPromoStrip(options) {
      var opts = options || {}
      var command = typeof opts.command === 'string' && opts.command ? opts.command : buildSkillSlimInstallCommand(opts.report)
      var copied = Boolean(command) && opts.copied === command
      var copyFailed = opts.copied === '__copy_failed__'
      var copyLabel = copied ? '已复制 ✓' : (copyFailed ? '请手动选中复制' : '复制安装命令')
      var canDirectInstall = opts.canDirectInstall === true
      var installing = opts.installing === true
      var confirmOpen = opts.confirmOpen === true
      var result = opts.result && typeof opts.result === 'object' ? opts.result : null
      var failed = result !== null && result.ok === false
      var runtimeLabel = opts.runtimeVersion || '未知版本'
      return h('div', { className: 'ps-skillpromo-strip', 'aria-label': '轻装 · 技能 推荐' },
        h('span', { className: 'ps-skillpromo-strip-badge', 'aria-hidden': 'true' }, opts.icon || null),
        h('span', { className: 'ps-skillpromo-strip-text' },
          canDirectInstall ? '搭配「轻装 · 技能」：面板内一键安装，装好自动合体到顶栏' : ('搭配「轻装 · 技能」：当前 DSH（' + runtimeLabel + '）暂不支持面板内一键安装')),
        h('span', { className: 'ps-skillpromo-strip-actions' },
          canDirectInstall && !failed
            ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: opts.onRequestInstall, disabled: installing || confirmOpen }, installing ? '正在安装…' : '一键安装')
            : h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: opts.onCopy }, copyLabel),
          confirmOpen ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: opts.onConfirmInstall, disabled: installing }, installing ? '正在安装…' : '确认安装') : null,
          confirmOpen ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: opts.onCancelInstall, disabled: installing }, '取消') : null,
          (!canDirectInstall || failed) && opts.issueHref
            ? h('a', { className: 'ps-skillpromo-issue', href: opts.issueHref, target: '_blank', rel: 'noopener noreferrer' }, '一键提 Issue ↗')
            : null,
          h('button', { type: 'button', className: 'ps-btn-inline', onClick: opts.onHide, disabled: installing }, '不再提示')),
        confirmOpen ? h('span', { className: 'ps-skillpromo-strip-confirm' }, '将通过 DSH 官方插件管理器安装 dsh-skill-slim（0 Agent 工具），可随时卸载') : null,
        result ? h('span', { className: 'ps-skillpromo-strip-result' + (failed ? ' is-error' : ' is-ok'), role: 'status' }, result.message) : null)
    }

    function IdleHero(onStart, busy) {
      return h('section', { className: 'ps-hero ps-idle', 'aria-labelledby': 'ps-idle-title' },
        h('div', { className: 'ps-idleglow', 'aria-hidden': 'true' }),
        h('div', { className: 'ps-idlebody' },
          h('div', { className: 'ps-idleart' }, idleIllustration()),
          h('p', { className: 'ps-idleeyebrow' }, glyph('spark', 13), '按需体检'),
          h('h2', { className: 'ps-idletitle', id: 'ps-idle-title' }, '点一下，看看谁在闲置占位'),
          h('p', { className: 'ps-idlenote' },
            h('span', { className: 'ps-idlenote-line' }, '轻装只读扫描本机插件和它们的常驻工具，告诉你谁在闲置占位。'),
            h('span', { className: 'ps-idlenote-line' }, '全程不改你的任何配置，看完再决定要不要让谁休息一下。')),
          h('div', { className: 'ps-idleaction' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-primary ps-btn-lg', onClick: onStart,
              disabled: Boolean(busy),
            }, glyph('refresh', 15), '开始体检'),
            h('p', { className: 'ps-idlehint' }, glyph('lock', 12), '扫描在本机完成，不上传任何数据')),
          h('div', { className: 'ps-idlefeatures' },
            idleFeature('shield', '只读体检 · 不改配置', '只读取插件清单和近期调用记录，不写入任何配置文件。'),
            idleFeature('clock', '结果保留 · 重开秒开', '体检结果存在本机，下次打开直接显示，不用重复等待。'),
            idleFeature('undo', '20 份自动备份 · 一键撤销', '每次调整都会先备份，最多保留 20 份，随时可以撤销回退。'))))
    }


    function idleFeature(iconName, title, text) {
      return h('div', { className: 'ps-idlefeature' },
        h('span', { className: 'ps-idlefeatureicon', 'aria-hidden': 'true' }, glyph(iconName, 16)),
        h('div', null,
          h('p', { className: 'ps-idlefeaturetitle' }, title),
          h('p', { className: 'ps-idlefeaturetext' }, text)))
    }


    function emptyIllustration(variant) {
      var common = { className: 'ps-illus', width: 64, height: 64, viewBox: '0 0 64 64', fill: 'none', 'aria-hidden': 'true', focusable: 'false' }
      if (variant === 'none') {
        return h('svg', common,
          h('circle', { cx: 32, cy: 34, r: 25, fill: 'currentColor', fillOpacity: 0.06 }),
          h('g', { transform: 'translate(21.9 7.1) scale(0.9)' },
            h('path', { d: 'M8 18.8C7.8 13 10.6 7 18.5 5.1c1.2-.3 1.8.4 1.6 1.6-1.2 7.9-6.3 11.7-12.1 12.1Z', fill: 'currentColor', fillOpacity: 0.16 }),
            h('path', { d: 'M7.5 19.2c2.6-3.2 5.4-6.3 8.8-9.3', stroke: 'currentColor', strokeWidth: 1.85, strokeLinecap: 'round' }),
            h('path', { d: 'M3.2 13.8h2.6M2.2 16.8h2.6', stroke: 'currentColor', strokeWidth: 1.85, strokeLinecap: 'round', opacity: 0.6 })),
          h('path', { d: 'M15 30v-3a3 3 0 0 1 3-3h28a3 3 0 0 1 3 3v3', stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('rect', { x: 12, y: 30, width: 40, height: 20, rx: 5, stroke: 'currentColor', strokeWidth: 2.1 }),
          h('path', { d: 'M32 30v20', stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round', opacity: 0.5 }))
      }
      if (variant === 'category') {
        return h('svg', common,
          h('circle', { cx: 32, cy: 34, r: 25, fill: 'currentColor', fillOpacity: 0.06 }),
          h('circle', { cx: 22, cy: 11, r: 1.6, fill: 'currentColor', fillOpacity: 0.35 }),
          h('circle', { cx: 32, cy: 8, r: 1.6, fill: 'currentColor', fillOpacity: 0.35 }),
          h('circle', { cx: 42, cy: 12, r: 1.6, fill: 'currentColor', fillOpacity: 0.35 }),
          h('path', { d: 'M12 17H52L35 35.5V47.5L29 51.5V35.5L12 17Z', stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round', strokeLinejoin: 'round' }))
      }
      return h('svg', common,
        h('circle', { cx: 32, cy: 34, r: 25, fill: 'currentColor', fillOpacity: 0.06 }),
        h('circle', { cx: 27, cy: 27, r: 12.5, stroke: 'currentColor', strokeWidth: 2.1 }),
        h('path', { d: 'M36.5 36.5 45 45', stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round' }),
        h('path', { d: 'M23.6 24.8c0-1.9 1.5-3.3 3.5-3.3 2 0 3.5 1.2 3.5 3.1 0 1.4-.8 2.2-2 2.9-.9.6-1.4 1.1-1.4 2.1', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
        h('circle', { cx: 27.6, cy: 32.9, r: 1.1, fill: 'currentColor', fillOpacity: 0.6 }))
    }

    function EmptyState(options) {
      return h('div', { className: 'ps-empty ps-empty--' + options.variant, style: options.style || null },
        h('div', { className: 'ps-emptyicon', 'aria-hidden': 'true' }, emptyIllustration(options.variant)),
        h('strong', { className: 'ps-emptytitle' }, options.title),
        h('p', { className: 'ps-emptytext' }, options.text),
        options.action ? h('div', { className: 'ps-emptyaction' }, options.action) : null)
    }

    function LoadingHero() {
      return h('section', { className: 'ps-hero', 'aria-label': '正在体检', 'aria-busy': 'true' },
        h('div', { className: 'ps-herobody' },
          h('div', { className: 'ps-eyebrow' }, glyph('spark', 14), '正在读取插件与工具定义'),
          h('div', { className: 'ps-skeleton ps-skeleton-title' }, '正在生成体检结论'),
          h('div', { className: 'ps-stats' }, h('div', { className: 'ps-skeleton ps-skeleton-stat' }), h('div', { className: 'ps-skeleton ps-skeleton-stat' }), h('div', { className: 'ps-skeleton ps-skeleton-stat' })),
          h('div', { className: 'ps-loadingnote' }, '正在读取本机插件信息与近期调用记录，请稍候。')))
    }

    function DegradedNotice(report, dataComplete) {
      if (dataComplete) return null
      var summary = report.summary || {}
      var warnings = Array.isArray(report.warnings) ? report.warnings : []
      var reasons = Array.isArray(summary.degradedReasons) && summary.degradedReasons.length ? summary.degradedReasons : warnings
      if (!reasons.length && summary.usageKnown === false) reasons = ['历史调用记录不可用；用量未知不会被当成 0 次。']
      return h('div', { className: 'ps-degraded', role: 'note' },
        h('p', { className: 'ps-degraded-title' }, '本次体检有 ' + formatNumber(Math.max(reasons.length, 1)) + ' 项数据没读到（不会改动你的插件）'),
        reasons.length ? h('ul', null, reasons.map(function (reason, index) { return h('li', { key: index }, String(reason)) })) : null,
        warnings.length ? h('details', null, h('summary', null, '查看技术详情'), h('pre', null, warnings.map(String).join('\n'))) : null)
    }

    function SupplementalWarnings(report, dataComplete) {
      var warnings = Array.isArray(report.warnings) ? report.warnings : []
      if (!dataComplete || warnings.length === 0) return null
      return h('details', { className: 'ps-details' },
        h('summary', null, '体检附带 ' + formatNumber(warnings.length) + ' 条说明（不影响总账，点击查看）'),
        h('div', { className: 'ps-details-body' }, h('ul', { className: 'ps-warninglist' }, warnings.map(function (warning, index) {
          return h('li', { key: index }, String(warning))
        }))))
    }

    function pendingIdleTotals(summary, plugins) {
      var pending = plugins.filter(function (plugin) {
        return plugin.status === 'idle-heavy' && plugin.pendingRestart === true && plugin.configuredEnabled === false
      })
      var fallbackTokens = pending.reduce(function (sum, plugin) {
        var tools = Array.isArray(plugin.tools) ? plugin.tools : []
        if (tools.length === 0) return sum + number(plugin.alwaysLoadedTokens)
        var names = new Set()
        var tokens = 0
        tools.forEach(function (tool, index) {
          if (!tool || tool.deferred === true) return
          var name = typeof tool.name === 'string' && tool.name ? tool.name : '__tool_' + index
          if (names.has(name)) return
          names.add(name)
          tokens += number(tool.estimatedTokens)
        })
        return sum + tokens
      }, 0)
      return {
        count: typeof summary.pendingSleepIdlePlugins === 'number' && isFinite(summary.pendingSleepIdlePlugins) ? summary.pendingSleepIdlePlugins : pending.length,
        tools: pending.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTools) }, 0),
        tokens: typeof summary.pendingSleepIdleTokens === 'number' && isFinite(summary.pendingSleepIdleTokens) ? summary.pendingSleepIdleTokens : fallbackTokens,
      }
    }

    // ===== 时代代际体检带（通栏） =====
    function EraBand(options) {
      var summary = options.summary
      var plugins = options.plugins
      var thresholds = options.thresholds
      var nowMs = options.nowMs
      var eraRows = plugins.filter(function (plugin) {
        return plugin.protected !== true && plugin.status !== 'protected' && plugin.userProtected !== true && plugin.status !== 'user-protected'
      })
      var eraCounts = {}
      ERA_BUCKETS.forEach(function (bucket) { eraCounts[bucket.id] = 0 })
      eraRows.forEach(function (plugin) {
        var bucket = eraBucketOf(plugin, thresholds)
        eraCounts[bucket] = (eraCounts[bucket] || 0) + 1
      })
      var eraTotal = eraRows.length
      var oldEraCount = (eraCounts['pre-v4'] || 0) + (eraCounts['pre-v41'] || 0)
      var verifiedEraCount = Math.max(0, eraTotal - (eraCounts.unknown || 0))
      var eraCheckedAt = typeof summary.releaseCacheCheckedAt === 'string' ? summary.releaseCacheCheckedAt : ''
      var eraChecked = eraCheckedAt !== ''
      var eraCheckedParts = eraChecked ? lastUsedParts(eraCheckedAt, nowMs) : null
      var milestones = Array.isArray(summary.milestones) ? summary.milestones : []
      var busy = options.busy
      var checking = options.checkingReleases === true
      return h('section', { className: 'ps-cockpit-era', key: 'dim-era', 'aria-labelledby': 'ps-era-title' },
        h('div', { className: 'ps-erahead' },
          h('div', { className: 'ps-erahead-main' },
            h('div', { className: 'ps-erahead-title' },
              h('span', { className: 'ps-dimicon', 'aria-hidden': 'true' }, glyph('clock', 15)),
              h('span', { className: 'ps-erahead-name', id: 'ps-era-title' }, '时代代际体检带')),
            eraChecked ? h(React.Fragment, null,
              h('p', { className: 'ps-erahead-lead' + (verifiedEraCount === 0 ? '' : oldEraCount === 0 ? ' ps-dim-ok' : ' ps-dim-warn'), id: 'ps-era-conclusion' },
                verifiedEraCount === 0
                  ? '本次未获取到公开 npm 发布日期（多为本地或未收录插件），暂不做代际判定。'
                  : oldEraCount === 0
                    ? '已核对插件均发布于 V4.1 原生套件后，暂无老时代冗余。'
                    : '发现 ' + formatNumber(oldEraCount) + ' 个旧时代插件可排查冗余。'),
              eraCounts.unknown > 0 ? h('p', { className: 'ps-erahead-note' }, '另有 ' + formatNumber(eraCounts.unknown) + ' 个未收录/本地（多为自研或本地安装），未参与代际判定。') : null)
            : h('p', { className: 'ps-erahead-lead' }, '对照 DeepSeek-V4 / V4.1 原生套件与 DSH 版本里程碑，揪出可能已被原生能力替代的老外挂。')),
          h('div', { className: 'ps-erahead-actions' },
            h('button', {
              type: 'button',
              className: eraChecked ? 'ps-btn' : 'ps-btn ps-btn-primary',
              onClick: options.onCheckReleases,
              disabled: Boolean(busy) || checking || options.loading === true,
              'aria-busy': checking ? 'true' : 'false',
              title: '按需查询 npm 公开元数据，核对每个插件的真实发布日期；结果按 name@version 永久缓存在本机，不上传任何本地数据',
            }, glyph('clock', 13, checking ? 'ps-icon-spin' : ''), checking ? '核对中…' : eraChecked ? '重新核对' : '核对代际'),
            eraChecked && eraCheckedParts ? h('span', { className: 'ps-scanage', title: '上次核对 npm 发布日期时间：' + eraCheckedParts.full }, '上次核对：' + eraCheckedParts.relative) : null)),
        eraChecked ? h(React.Fragment, null,
          h('span', {
            className: 'ps-erabar', role: 'img',
            'aria-label': '代际分布：' + ERA_BUCKETS.map(function (bucket) { return bucket.label + ' ' + formatNumber(eraCounts[bucket.id] || 0) + ' 个' }).join('，'),
          }, ERA_BUCKETS.filter(function (bucket) { return (eraCounts[bucket.id] || 0) > 0 }).map(function (bucket) {
            return h('span', {
              key: bucket.id,
              className: 'ps-eraseg ps-eraseg-' + bucket.id,
              style: { width: (eraTotal > 0 ? Math.round((eraCounts[bucket.id] / eraTotal) * 1000) / 10 : 0) + '%' },
              title: bucket.label + ' ' + formatNumber(eraCounts[bucket.id] || 0) + ' 个',
            })
          })),
          h('div', { className: 'ps-erapills' }, ERA_BUCKETS.map(function (bucket) {
            var bucketCount = eraCounts[bucket.id] || 0
            var active = options.eraFilter === bucket.id
            return h('button', {
              key: bucket.id,
              type: 'button',
              className: 'ps-erapill',
              'aria-pressed': active ? 'true' : 'false',
              disabled: bucketCount === 0 && !active,
              title: bucket.hint + '（点击跳到「全部插件」并筛选这一代）',
              onClick: function () { options.onEraJump(bucket.id) },
            },
              h('span', { className: 'ps-eradot ps-eradot-' + bucket.id, 'aria-hidden': 'true' }),
              h('span', { className: 'ps-erapilllabel' }, bucket.label),
              h('span', { className: 'ps-count' }, formatNumber(bucketCount)))
          })),
          h('details', { className: 'ps-milestones' },
            h('summary', null, formatNumber(milestones.length) + ' 个时代里程碑说明'),
            h('div', { className: 'ps-milestonebody' },
              h('p', { className: 'ps-milestoneimpact' }, '为什么看这 ' + formatNumber(milestones.length) + ' 个时间点？它们是轻装贴代际标签的锚点：早于锚点的插件，很可能已被新一代模型或新一代运行时原生能力覆盖。'),
              milestones.map(function (milestone, index) {
                return h('div', { className: 'ps-milestone', key: (milestone && milestone.id) || 'ms-' + index },
                  h('div', { className: 'ps-milestonetitle' },
                    h('span', { className: 'ps-milestonelabel' }, (milestone && milestone.label) || '未命名里程碑'),
                    h('span', { className: 'ps-milestonedate' }, (milestone && milestone.date) || '')),
                  h('p', { className: 'ps-milestoneimpact' }, (milestone && milestone.impact) || ''))
              })))) : null)
    }

    // ===== 总览视图：双账本驾驶舱 + 实战指挥区（待办队列 + 上下文大户 Top 5）+ 代际带 =====
    function OverviewView(options) {
      var report = options.report
      var summary = options.summary
      var plugins = options.plugins
      var label = windowLabel(summary)
      var dataComplete = typeof summary.dataComplete === 'boolean' ? summary.dataComplete : summary.usageKnown !== false
      var totalSkills = number(summary.totalSkills)
      var totalSkillTokens = number(summary.totalSkillTokens)
      if (!totalSkills && !totalSkillTokens) {
        plugins.forEach(function (plugin) {
          if (!plugin || plugin.enabled !== true) return
          totalSkills += pluginSkillCount(plugin)
          totalSkillTokens += pluginSkillTokens(plugin)
        })
      }
      var overlapCount = number(options.overlapCount)
      var overlapTokens = number(options.overlapTokens)
      var scanning = options.scanning === true
      var issueCount = number(options.issueCount)
      var dismissedCount = number(options.dismissedCount)
      var runtimeVersion = typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion.trim() : ''
      var staticFallback = summary.toolsSource === 'static-fallback'
      var conclusion
      if (!dataComplete) {
        conclusion = '本次体检未读全数据，统计数字可能偏低（不会改动你的任何插件）。'
      } else if (number(summary.idleHeavyPlugins) > 0) {
        conclusion = '其中 ' + formatNumber(summary.idleHeavyPlugins) + ' 个插件' + label + '未调用，休眠它们可减少 ' + formatNumber(summary.idleHeavyTools) + ' 个常驻工具，每轮约省 ' + formatTokens(summary.idleHeavyTokens) + '。'
      } else {
        conclusion = '当前常驻工具很清爽，' + label + '未发现高负担吃灰插件。'
      }
      var scannedCount = number(summary.totalPlugins)
      var toolTokens = number(summary.alwaysLoadedTokens)
      var ledgerTotal = toolTokens + totalSkillTokens
      var toolPct = ledgerTotal > 0 ? Math.round((toolTokens / ledgerTotal) * 1000) / 10 : 0
      var skillPct = ledgerTotal > 0 ? Math.round((totalSkillTokens / ledgerTotal) * 1000) / 10 : 0
      var sleepingCount = plugins.filter(function (plugin) { return plugin && plugin.status === 'sleeping' }).length
      var issueNames = Array.isArray(options.activeIssuePlugins)
        ? options.activeIssuePlugins.map(function (plugin) { return plugin.name || plugin.entryId })
        : plugins.filter(function (plugin) {
          if (!plugin || plugin.protected === true || plugin.userProtected === true) return false
          var meta = plugin.compat ? compatMeta(plugin) : null
          return Boolean(meta && (meta.tone === 'danger' || meta.tone === 'warn')) || plugin.highFriction === true
        }).map(function (plugin) { return plugin.name || plugin.entryId })
      var todos = overviewTodoSpecs({
        issueCount: issueCount, issueNames: issueNames,
        overlapCount: overlapCount, overlapPluginCount: number(options.overlapPluginCount),
        overlapTokens: overlapTokens,
        idleHeavyPlugins: number(summary.idleHeavyPlugins), idleHeavyTokens: number(summary.idleHeavyTokens),
        idleHeavyTools: number(summary.idleHeavyTools), dataComplete: dataComplete,
      })
      var todoActions = { compat: options.onGoCompat, overlaps: options.onGoOverlaps, slim: options.onGoSlim, refresh: options.onRefresh }
      var burden = topBurdenPlugins(plugins, 5)
      var topMax = burden.length ? burden[0].totalTokens : 0

      return h('section', { className: 'ps-view ps-view-overview', id: 'ps-viewpanel', role: 'tabpanel', 'aria-labelledby': 'ps-viewtab-overview' },
        options.skillPromoStripNode || null,
        h('section', { className: 'ps-intensity-panel ps-intensity-card', 'aria-label': '体检强度' },
          ScanIntensitySlider({
            value: normalizeScanIntensity(options.scanIntensity),
            disabled: Boolean(options.busy),
            loading: options.loading === true,
            pending: options.intensityDirty === true,
            reportLabel: typeof options.reportIntensityLabel === 'string' ? options.reportIntensityLabel : '',
            onRescan: options.onRescanIntensity,
            dragRef: options.intensityDragRef,
            onChange: function (next) { if (typeof options.onIntensityChange === 'function') options.onIntensityChange(next) },
          })),
        h('div', { className: 'ps-viewhead' },
          h('div', null,
            h('h2', { className: 'ps-viewtitle' }, '总览'),
            h('p', { className: 'ps-viewnote' }, '一屏看清：上下文还能减多少、功能有没有撞车、运行时是否健康。'))),
        h('div', { className: 'ps-hero ps-overviewhero' + (scanning ? ' ps-pulse' : '') },
          h('div', { className: 'ps-herobody' },
            h('div', { className: 'ps-eyebrow' }, glyph('spark', 14), '本次体检结论'),
            h('p', { className: 'ps-conclusion' }, conclusion),
            h('div', { className: 'ps-ledger' },
              h('div', { className: 'ps-ledgeritem' },
                h('span', { className: 'ps-ledgerlabel' }, '常驻工具 Token 账本',
                  staticFallback ? h('span', {
                    className: 'ps-staticbadge',
                    title: '运行时工具服务暂不可用，以下为插件源码静态只读估算，动态/MCP 工具未计入，不会自动列入建议休眠',
                  }, '静态估算') : null),
                h('span', { className: 'ps-ledgervalue' }, formatTokens(summary.alwaysLoadedTokens)),
                h('span', { className: 'ps-ledgernote' }, formatNumber(summary.alwaysLoadedTools) + ' 个常驻工具 · ' + formatNumber(summary.deferredTools) + ' 个按需加载')),
              h('div', { className: 'ps-ledgeritem' },
                h('span', { className: 'ps-ledgerlabel' }, 'Skills 提示词 Token 账本'),
                h('span', { className: 'ps-ledgervalue' }, formatTokens(totalSkillTokens)),
                h('span', { className: 'ps-ledgernote' }, formatNumber(totalSkills) + ' 个 SKILL.md · 零工具插件也会占用这一本账'))),
            h('div', { className: 'ps-ledgerbar' },
              h('div', { className: 'ps-ledgerbar-head' },
                h('span', { className: 'ps-ledgerbar-title' }, '双账本占比 · 上下文到底消耗在哪'),
                h('span', { className: 'ps-ledgerbar-total' }, '合计每轮 ', h('b', null, formatTokens(ledgerTotal)))),
              h('div', {
                className: 'ps-ledgerbar-track', role: 'img',
                'aria-label': '常驻工具 ' + formatTokens(toolTokens) + ' 占 ' + toolPct + '%，Skills 提示词 ' + formatTokens(totalSkillTokens) + ' 占 ' + skillPct + '%',
              },
                h('span', { className: 'ps-ledgerbar-seg ps-ledgerbar-seg-tools', style: { flexBasis: toolPct + '%' } }),
                h('span', { className: 'ps-ledgerbar-seg ps-ledgerbar-seg-skills', style: { flexBasis: skillPct + '%' } })),
              h('div', { className: 'ps-ledgerbar-legend' },
                h('span', null, h('i', { className: 'ps-ledgerbar-dot ps-ledgerbar-dot-tools' }), '常驻工具 ', h('b', null, formatTokens(toolTokens)), ' · ', h('b', null, toolPct + '%')),
                h('span', null, h('i', { className: 'ps-ledgerbar-dot ps-ledgerbar-dot-skills' }), 'Skills 提示词 ', h('b', null, formatTokens(totalSkillTokens)), ' · ', h('b', null, skillPct + '%')))),
            h('div', { className: 'ps-metrics' },
              h('span', null, '可减负 ' + formatNumber(summary.idleHeavyPlugins) + ' 个插件'),
              h('span', null, '功能重合 ' + formatNumber(overlapCount) + ' 组'),
              h('span', null, '已休眠 ' + formatNumber(sleepingCount) + ' 个')),
            h('p', { className: 'ps-heronote' }, '体积只估算常驻工具与 Skills 提示词的定义，不含系统提示词与对话正文。' + (runtimeVersion ? ' 运行时 DSH ' + runtimeVersion + '。' : '') + (dismissedCount > 0 ? ' 已先忽略 ' + formatNumber(dismissedCount) + ' 项。' : '')))),
        options.skillPromoNode || null,
        h('div', { className: 'ps-overviewgrid' },
          h('section', { className: 'ps-panel ps-actionqueue', 'aria-label': '当前最值得做的事' },
            h('header', { className: 'ps-panelhead' },
              h('h3', { className: 'ps-paneltitle' }, '当前最值得做的事'),
              h('span', { className: 'ps-panelcount' }, todos.length ? formatNumber(todos.length) + ' 项待办' : '0 待办')),
            todos.length
              ? h('ul', { className: 'ps-todolist' }, todos.map(function (item) {
                var onAction = todoActions[item.id]
                return h('li', { key: item.id, className: 'ps-todo ps-todo-' + item.tone },
                  h('div', { className: 'ps-todo-body' },
                    h('p', { className: 'ps-todo-title' }, item.title),
                    h('p', { className: 'ps-todo-detail' }, item.detail)),
                  typeof onAction === 'function'
                    ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: onAction }, item.action)
                    : null)
              }))
              : h('div', { className: 'ps-healthycard', role: 'status' },
                h('span', { className: 'ps-healthyicon', 'aria-hidden': 'true' }, glyph('check', 18)),
                h('p', { className: 'ps-healthytitle' }, '当前无待办项 · 上下文与运行时均健康'),
                h('p', { className: 'ps-healthynote' }, '已巡检 ' + formatNumber(scannedCount) + ' 个插件 · 已休眠 ' + formatNumber(sleepingCount) + ' 个 · 0 冲突'))),
          h('section', { className: 'ps-panel ps-topburden', 'aria-label': '上下文大户 Top 5' },
            h('header', { className: 'ps-panelhead' },
              h('h3', { className: 'ps-paneltitle' }, '上下文大户 Top 5'),
              typeof options.onGoAll === 'function'
                ? h('button', {
                  type: 'button', className: 'ps-panellink', onClick: options.onGoAll,
                  title: '按 Token 用量排序查看完整插件清单（会清空当前来源/状态/代际/搜索筛选）',
                }, '查看全部插件 →')
                : null),
            burden.length
              ? h('ol', { className: 'ps-burdenlist' }, burden.map(function (row, index) {
                var toolWidth = topMax > 0 ? Math.round((row.toolTokens / topMax) * 1000) / 10 : 0
                var skillWidth = topMax > 0 ? Math.round((row.skillTokens / topMax) * 1000) / 10 : 0
                return h('li', { key: row.entryId || index },
                  h('button', {
                    type: 'button', className: 'ps-burdenrow' + (index < 3 ? ' is-top' : ''),
                    onClick: function () { if (typeof options.onOpenDetail === 'function') options.onOpenDetail(row.entryId) },
                    title: '点击查看「' + row.name + '」的工具与 Skills 明细',
                    'aria-label': '第 ' + (index + 1) + ' 名 ' + row.name + '，约 ' + formatNumber(row.totalTokens) + ' tokens/轮，点击查看详情',
                  },
                    h('span', { className: 'ps-burdenrank' }, '#' + (index + 1)),
                    h('span', { className: 'ps-burdenmain' },
                      h('span', { className: 'ps-burdenname' }, row.name,
                        OriginBadge({ pluginOrigin: row.pluginOrigin }),
                        row.protected ? h('span', { className: 'ps-burdenlock', title: '受保护核心插件' }, glyph('shield', 12)) : null),
                      h('span', { className: 'ps-burdenbar', 'aria-hidden': 'true' },
                        h('span', { className: 'ps-burdenbar-tools', style: { width: toolWidth + '%' } }),
                        h('span', { className: 'ps-burdenbar-skills', style: { width: skillWidth + '%' } }))),
                    h('span', { className: 'ps-burdenmeta' },
                      h('span', { className: 'ps-burdenvalue' }, formatTokens(row.totalTokens) + '/轮'),
                      h('span', { className: 'ps-burdenhint' }, formatNumber(row.tools) + ' 工具 · ' + formatNumber(row.skills) + ' Skills')),
                    h('span', { className: 'ps-burdenarrow', 'aria-hidden': 'true' }, '›')))
              }))
              : h('p', { className: 'ps-burdenempty' }, '当前所有启用插件均为零上下文负担。'))),
        EraBand({
          summary: summary, plugins: plugins, thresholds: options.thresholds, nowMs: options.nowMs,
          eraFilter: options.eraFilter, busy: options.busy, checkingReleases: options.checkingReleases,
          onCheckReleases: options.onCheckReleases, onEraJump: options.onEraJump,
        }))
    }
    function ToolList(plugin, summary) {
      var tools = Array.isArray(plugin.tools) ? plugin.tools : []
      var label = windowLabel(summary)
      return h('div', { className: 'ps-tools', id: 'ps-tools-' + plugin.entryId }, tools.map(function (tool, index) {
        var used = lastUsedParts(tool.lastUsedAt)
        var toolUsage = plugin.status === 'sleeping' ? '已休眠（当前不启用）' : plugin.status === 'zero-burden' && number(plugin.alwaysLoadedTools) === 0 ? '无常驻工具（无需统计）' : tool.used30d === null || typeof tool.used30d === 'undefined' ? label + '用量未知' : label + ' ' + formatNumber(tool.used30d) + ' 次'
        return h('div', { className: 'ps-tool', key: tool.name || index },
          h('div', { className: 'ps-tool-main' }, h('code', { className: 'ps-tool-name' }, tool.name || '未命名工具'), tool.description ? h('div', { className: 'ps-tool-desc' }, tool.description) : null),
          h('div', { className: 'ps-tool-meta' },
            h('span', { className: 'ps-loadbadge' }, tool.deferred === true ? '按需加载' : '常驻'),
            tool.attributionConfidence === 'heuristic' ? h('span', { className: 'ps-loadbadge', title: '通过源码邻近特征静态推断，可能存在偏差' }, '静态推断') : null,
            tool.schemaMeasured === false ? h('span', { className: 'ps-loadbadge', title: '该工具参数结构含循环引用或特殊类型，仅估算工具名称与简介体积' }, '参数未计入') : null,
            h('span', null, formatNumber(tool.chars) + ' 字符 / ' + formatTokens(tool.estimatedTokens)),
            h('span', null, toolUsage),
            used ? h('span', { title: used.full }, '上次 ' + used.relative) : null))
      }))
    }

    /**
     * 受保护组件不能单独重试/深度扫描时，按当前报告档位给出真正可执行的建议（A-03）。
     * - 低于「深度」档：至少建议「深度」或更高，不拿仍低于深度的档位充数；
     * - 「深度」档：建议「深入」或更高（「极限」）；
     * - 「深入」档：只建议「极限」；
     * - 已是「极限」档：明说无法再调高，不再建议调档；
     * - 缺失/脏档位：退回通用「调至更高档位」。
     */
    function protectedScanTierHint(summary) {
      var raw = summary && typeof summary.scanIntensity === 'string' ? summary.scanIntensity.trim() : ''
      var currentIndex = -1
      var deepIndex = 0
      for (var i = 0; i < SCAN_INTENSITY_TIERS.length; i += 1) {
        if (SCAN_INTENSITY_TIERS[i].id === raw) currentIndex = i
        if (SCAN_INTENSITY_TIERS[i].id === 'deep') deepIndex = i
      }
      if (currentIndex < 0) return '可把顶部体检强度调到更高档位后重新体检，覆盖超大文件后再核对工具归因。'
      if (currentIndex >= SCAN_INTENSITY_TIERS.length - 1) {
        return '当前已是最高档位（' + SCAN_INTENSITY_TIERS[currentIndex].label + '），无法再调高；仍无法覆盖时请按现有结果手动核对。'
      }
      var start = Math.max(currentIndex + 1, deepIndex)
      var labels = []
      for (var j = start; j < SCAN_INTENSITY_TIERS.length; j += 1) labels.push('「' + SCAN_INTENSITY_TIERS[j].label + '」')
      if (labels.length === 1) return '可把顶部体检强度调至' + labels[0] + '后重新体检，覆盖超大文件后再核对工具归因。'
      return '可把顶部体检强度调至' + labels[0] + '或更高（' + labels.slice(1).join(' / ') + '）后重新体检，覆盖超大文件后再核对工具归因。'
    }

    /**
     * 受保护组件的只读扫描原因（A-01）：报告里的 scanReason 是面向可管理插件生成的，
     * 可能包含「可点击深度扫描/重试扫描」或「按需手动决定是否休眠」等受保护组件无法执行的指引。
     * 详情里不能原样回显，否则会同时出现「点深度扫描」与「不会对它发起深度扫描」。
     */
    function protectedScanReason(plugin, summary) {
      var raw = typeof plugin.scanReason === 'string' ? plugin.scanReason.trim() : ''
      var budgets = summary && typeof summary.scanBudgets === 'object' && summary.scanBudgets ? summary.scanBudgets : null
      var files = budgets && typeof budgets.maxFiles === 'number' && budgets.maxFiles > 0 ? budgets.maxFiles : 500
      var bytes = budgets && typeof budgets.maxBytes === 'number' && budgets.maxBytes > 0 ? budgets.maxBytes : 6291456
      var truncated = plugin.scanTruncated === true || /触及(?:当前体检强度)?上限|扩大至/.test(raw)
      var readFailed = plugin.scanReadFailed === true || /读取失败/.test(raw)
      var deep = plugin.scanMode === 'deep' || /已扩大至|仍含超大/.test(raw)
      var base
      if (readFailed && truncated) base = '源码扫描触及当前体检强度上限，且部分目录或文件读取失败'
      else if (readFailed) base = '部分源码目录或文件读取失败，未完整统计工具'
      else if (deep) base = '已扩大至' + scanIntensityLabelOf(summary && summary.scanIntensity, '深度') + '扫描上限仍含超大内置文件，未能完全覆盖'
      else base = '常规扫描触及当前体检强度上限（最多 ' + formatNumber(files) + ' 文件 / ' + formatBytesLabel(bytes) + '）'
      return base + '；该插件是受保护组件，不能单独重试或深度扫描；' + protectedScanTierHint(summary)
    }

    function scanReasonText(plugin, summary, allowDeepScan) {
      // allowDeepScan === false：受保护组件在详情里只读展示原因，按受保护口径重写，
      // 绝不回显「可点击深度扫描/重试扫描」等不存在的操作入口。
      if (allowDeepScan === false) return protectedScanReason(plugin, summary)
      if (typeof plugin.scanReason === 'string' && plugin.scanReason.trim()) return plugin.scanReason.trim()
      if (plugin.scanReadFailed === true) return '部分源码目录或文件读取失败，未完整统计工具，可点击「重试扫描」。'
      // 6 档下深扫兜底必须说清「扩大到哪一档的上限」：按报告实际档位取名，
      // 旧缓存没有 summary.scanIntensity 时才回退「深度」，绝不把 ultra / max 说成深度。
      if (plugin.scanMode === 'deep') return '已扩大至' + scanIntensityLabelOf(summary && summary.scanIntensity, '深度') + '扫描上限仍含超大内置文件，未能完全覆盖；可对照已知工具按需手动决定是否休眠。'
      var budgets = summary && typeof summary.scanBudgets === 'object' && summary.scanBudgets ? summary.scanBudgets : null
      var files = budgets && typeof budgets.maxFiles === 'number' && budgets.maxFiles > 0 ? budgets.maxFiles : 500
      var bytes = budgets && typeof budgets.maxBytes === 'number' && budgets.maxBytes > 0 ? budgets.maxBytes : 6291456
      return '常规扫描触及当前体检强度上限（最多 ' + formatNumber(files) + ' 文件 / ' + formatBytesLabel(bytes) + '），可点击「深度扫描」仅对该插件扩大扫描范围。'
    }

    function formatBytesLabel(bytes) {
      var value = number(bytes)
      if (value >= 1048576) return (Math.round((value / 1048576) * 10) / 10) + ' MB'
      if (value >= 1024) return Math.round(value / 1024) + ' KB'
      return value + ' B'
    }

    // ===== 任务单 21 · 来源徽章（官方 / 社区 / 本地开发） =====
    function OriginBadge(plugin) {
      var origin = resolvePluginOrigin(plugin)
      var meta = ORIGIN_META[origin]
      return h('span', {
        className: 'ps-origin ps-origin-' + origin,
        title: meta.hint,
        'data-origin': origin,
      }, meta.label)
    }

    // ===== 任务单 21 · 体检强度滑块（真实拖拽 + 刻度直达 + 完整键盘） =====
    function ScanIntensitySlider(options) {
      var settings = options || {}
      var value = normalizeScanIntensity(settings.value)
      var disabled = settings.disabled === true
      var onChange = typeof settings.onChange === 'function' ? settings.onChange : function () {}
      // 重扫中只给状态提示，绝不锁死交互：调档不再自动重扫，锁死只会让人以为滑块坏了。
      var loading = settings.loading === true
      var pending = settings.pending === true
      var reportLabel = typeof settings.reportLabel === 'string' ? settings.reportLabel : ''
      var onRescan = typeof settings.onRescan === 'function' ? settings.onRescan : null
      var last = SCAN_INTENSITY_TIERS.length - 1
      var index = scanIntensityIndex(value)
      var tier = SCAN_INTENSITY_TIERS[index]
      // Hook-free by design: ScanIntensitySlider is called as a plain function
      // from both the AppBar popover and the overview panel, so it must never
      // own React hooks (Rules of Hooks). Transient drag visuals are applied
      // imperatively to the track DOM; the committed tier still flows through
      // Page's React state via onChange.
      var basePct = (index / last) * 100
      // The drag state lives in a stable Page ref: auto quick-check / clock
      // re-renders recreate this function closure, but an in-flight gesture must
      // keep tracking the same pointer (task 21 red-team P1-1).
      var dragRef = settings.dragRef && typeof settings.dragRef === 'object' ? settings.dragRef : null
      var drag = dragRef && dragRef.current && typeof dragRef.current === 'object'
        ? dragRef.current
        : { active: false, pct: basePct, track: null }
      if (dragRef) dragRef.current = drag

      function pctFromNode(node, event) {
        if (!node || typeof node.getBoundingClientRect !== 'function') return null
        var rect = node.getBoundingClientRect()
        if (!rect || !(rect.width > 0)) return null
        var x = null
        if (event && typeof event.clientX === 'number') x = event.clientX
        else if (event && event.touches && event.touches[0] && typeof event.touches[0].clientX === 'number') x = event.touches[0].clientX
        if (typeof x !== 'number') return null
        return Math.max(0, Math.min(100, ((x - rect.left) / rect.width) * 100))
      }

      function indexFromPct(value2) {
        // 轨道首尾分别对齐第 0 档（0%）和末档（100%），按 5 段等距就近吸附。
        return Math.max(0, Math.min(last, Math.round((value2 / 100) * last)))
      }
      function commit(nextIndex) {
        var next = SCAN_INTENSITY_TIERS[nextIndex]
        if (next && next.id !== value) onChange(next.id)
      }
      function rootOf(node) {
        return node && typeof node.closest === 'function' ? node.closest('.ps-intensity') : null
      }
      // 档位预算：渲染与拖拽实时读数共用同一份拼装，避免两处口径漂移。
      // ratio = 该预算相对最高档的比例（0–100），只决定格内细条长度，不参与任何文案。
      function tierMetrics(item) {
        var top = SCAN_INTENSITY_TIERS[SCAN_INTENSITY_TIERS.length - 1]
        function sourceMb(tier) {
          var matched = /源码\s+(\d+(?:\.\d+)?)/.exec(tier.sourceLabel)
          return matched ? Number(matched[1]) : 0
        }
        function ratio(value, max) { return max > 0 ? Math.max(0, Math.min(100, Math.round((value / max) * 100))) : 0 }
        return [
          { label: '会话上限', value: formatNumber(item.sessionLimit), ratio: ratio(item.sessionLimit, top.sessionLimit) },
          { label: '源码上限', value: item.sourceLabel.split('源码 ')[1], ratio: ratio(sourceMb(item), sourceMb(top)) },
          { label: '文件上限', value: formatNumber(item.fileLimit), ratio: ratio(item.fileLimit, top.fileLimit) },
        ]
      }
      // 档位在轨道上的位置：0% → 20% → 40% → 60% → 80% → 100%，首尾顶满无多余灰尾。
      function tierPct(i) { return last > 0 ? Math.round((i / last) * 10000) / 100 : 0 }
      // 实时读数只改写 React 已持有的文本节点（nodeValue），绝不替换节点：
      // textContent 会换掉节点，React 下次提交会写到已脱离文档的旧节点上，档位名会永久停在拖拽时的预览值。
      function setLiveText(el, text) {
        if (!el || typeof text !== 'string') return
        var child = el.firstChild
        if (!child || child.nodeType !== 3 || child.nextSibling) return
        if (child.nodeValue !== text) child.nodeValue = text
      }
      // 拖拽中把档位名 / 来源行 / 提示 / 预算格同步到指针最近的一档：抓手在动的同时，「这一档扫多深」必须跟着变。
      function applyLiveTier(root, nearestIndex) {
        var item = SCAN_INTENSITY_TIERS[nearestIndex]
        if (!item || !root || typeof root.querySelector !== 'function') return
        setLiveText(root.querySelector('.ps-intensity-tiername'), item.label)
        setLiveText(root.querySelector('.ps-intensity-source'), item.sourceLabel)
        setLiveText(root.querySelector('.ps-intensity-hint'), item.hint)
        if (typeof root.querySelectorAll !== 'function') return
        var metrics = tierMetrics(item)
        var values = root.querySelectorAll('.ps-intensity-metric')
        var gauges = root.querySelectorAll('.ps-intensity-gauge i')
        for (var m = 0; m < metrics.length; m += 1) {
          setLiveText(values[m], metrics[m].value)
          if (gauges[m] && gauges[m].style) gauges[m].style.width = metrics[m].ratio + '%'
        }
      }
      function applyLiveLabels(root, nearestIndex) {
        if (!root || typeof root.querySelectorAll !== 'function') return
        var labels = root.querySelectorAll('.ps-intensity-label')
        for (var i = 0; i < labels.length; i += 1) {
          if (labels[i] && labels[i].classList) labels[i].classList.toggle('is-current', i === nearestIndex)
        }
      }
      // 拖拽中抓手与填充平滑跟手（传入 rawPct），松手时吸附落回精确刻度（不传 rawPct）。
      function applyDragVisual(node, nearestIndex, rawPct) {
        if (!node || typeof node.querySelector !== 'function') return
        var item = SCAN_INTENSITY_TIERS[nearestIndex]
        var pct = typeof rawPct === 'number' && isFinite(rawPct) ? Math.round(rawPct * 100) / 100 : tierPct(nearestIndex)
        var fill = node.querySelector('.ps-intensity-fill')
        var thumb = node.querySelector('.ps-intensity-thumb')
        var bubble = node.querySelector('.ps-intensity-bubble')
        if (fill && fill.style) fill.style.width = pct + '%'
        if (thumb && thumb.style) thumb.style.left = pct + '%'
        if (bubble && bubble.style) bubble.style.left = pct + '%'
        if (bubble && item) setLiveText(bubble, item.label)
        if (typeof node.querySelectorAll === 'function') {
          var ticks = node.querySelectorAll('.ps-intensity-ticks i')
          for (var i = 0; i < ticks.length; i += 1) {
            if (ticks[i] && ticks[i].classList) {
              ticks[i].classList.toggle('is-passed', i <= nearestIndex)
              ticks[i].classList.toggle('is-active', i === nearestIndex)
            }
          }
        }
        var root = rootOf(node)
        applyLiveLabels(root, nearestIndex)
        applyLiveTier(root, nearestIndex)
        // aria 读数跟手：读屏用户在拖拽中就能听到当前档位，而不是松手后才知道。
        if (typeof node.setAttribute === 'function') {
          node.setAttribute('aria-valuenow', String(nearestIndex))
          if (item) node.setAttribute('aria-valuetext', item.label + ' · ' + item.sourceLabel + ' · ' + item.hint)
        }
      }
      function setDragClass(node, active) {
        var root = rootOf(node)
        if (root && root.classList) root.classList.toggle('is-dragging', active)
      }
      function currentTrack(event) {
        var node = drag.track
        var target = event && event.currentTarget ? event.currentTarget : null
        // Hosts that replace DOM nodes on render (the local preview shim) hand
        // us the fresh node via currentTarget; adopt it instead of using the
        // detached old node.
        if (node && node.isConnected === false && target) {
          node = target
          drag.track = target
        }
        return node || target
      }
      function liveTrack() {
        var node = drag.track
        if (node && node.isConnected !== false) return node
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
          var candidate = document.querySelector('.ps-intensity-track')
          if (candidate) { drag.track = candidate; return candidate }
        }
        return node || null
      }
      function reapply() {
        if (!drag.active) return
        var node = liveTrack()
        if (!node) return
        setDragClass(node, true)
        applyDragVisual(node, indexFromPct(drag.pct), drag.pct)
      }
      // 文档级兜底：指针捕获被释放（整树替换 DOM 的宿主、弹层接管等）后，仍能继续跟踪并提交，
      // 不会出现「拖到一半没反应」或「松手不生效」。
      function bindFallback() {
        if (drag.bound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
        drag.bound = true
        drag.onDocMove = function (event) {
          if (drag.active) onPointerMove({ currentTarget: liveTrack(), clientX: event.clientX, touches: event.touches })
        }
        drag.onDocUp = function (event) {
          if (drag.active) finishDrag({ currentTarget: liveTrack(), clientX: event.clientX, touches: event.touches }, false)
        }
        drag.onDocCancel = function () {
          if (drag.active) finishDrag({ currentTarget: liveTrack() }, true)
        }
        document.addEventListener('pointermove', drag.onDocMove, true)
        document.addEventListener('pointerup', drag.onDocUp, true)
        document.addEventListener('pointercancel', drag.onDocCancel, true)
      }
      function unbindFallback() {
        if (!drag.bound || typeof document === 'undefined' || typeof document.removeEventListener !== 'function') return
        drag.bound = false
        document.removeEventListener('pointermove', drag.onDocMove, true)
        document.removeEventListener('pointerup', drag.onDocUp, true)
        document.removeEventListener('pointercancel', drag.onDocCancel, true)
        drag.onDocMove = null; drag.onDocUp = null; drag.onDocCancel = null
      }
      function onPointerDown(event) {
        if (disabled) return
        var node = event && event.currentTarget ? event.currentTarget : null
        var next = pctFromNode(node, event)
        if (next === null) return
        drag.active = true
        drag.track = node
        drag.pct = next
        drag.reapply = reapply
        bindFallback()
        setDragClass(node, true)
        applyDragVisual(node, indexFromPct(next), next)
        if (node && typeof node.setPointerCapture === 'function' && event && typeof event.pointerId === 'number') {
          try { node.setPointerCapture(event.pointerId) } catch (_) { /* 合成事件无指针捕获：忽略。 */ }
        }
      }
      function onPointerMove(event) {
        if (!drag.active || disabled) return
        var node = currentTrack(event)
        var next = pctFromNode(node, event)
        if (next === null) return
        drag.pct = next
        applyDragVisual(node, indexFromPct(next), next)
      }
      function finishDrag(event, cancelled) {
        if (!drag.active) return
        var node = currentTrack(event)
        drag.active = false
        drag.track = null
        drag.reapply = null
        unbindFallback()
        setDragClass(node, false)
        var finalPct = cancelled ? null : (event ? pctFromNode(node, event) : null)
        var finalIndex = cancelled ? index : indexFromPct(finalPct !== null ? finalPct : drag.pct)
        // 松手把拉条与读数吸附落回最终档位：拖回原档位不会触发重渲染，不归位的话读数会停在预览值。
        applyDragVisual(node, finalIndex)
        if (!cancelled) commit(finalIndex)
      }
      function onPointerUp(event) { finishDrag(event, false) }
      function onPointerCancel(event) { finishDrag(event, true) }
      function onLostPointerCapture() {
        if (!drag.active) return
        // 失去指针捕获不等于用户松手（宿主渲染替换节点时浏览器会立刻派发该事件）：
        // 继续跟踪，由轨道自身或文档级兜底监听完成提交。
        reapply()
      }
      function onKeyDown(event) {
        if (disabled || !event) return
        var key = event.key
        var nextIndex = null
        if (key === 'ArrowLeft' || key === 'ArrowDown') nextIndex = Math.max(0, index - 1)
        else if (key === 'ArrowRight' || key === 'ArrowUp') nextIndex = Math.min(last, index + 1)
        else if (key === 'Home') nextIndex = 0
        else if (key === 'End') nextIndex = last
        if (nextIndex === null) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        commit(nextIndex)
      }

      return h('div', { className: 'ps-intensity ps-intensity-' + value + (disabled ? ' is-disabled' : '') + (loading ? ' is-loading' : ''), 'data-tier': value },
        h('div', { className: 'ps-intensity-main' },
          h('div', { className: 'ps-intensity-info' },
            h('div', { className: 'ps-intensity-head' },
              h('span', { className: 'ps-intensity-title' }, '体检强度'),
              loading ? h('span', { className: 'ps-intensity-status', role: 'status' },
                h('span', { className: 'ps-intensity-spin', 'aria-hidden': 'true' }),
                '正在按「' + tier.label + '」重扫…') : null),
            h('div', { className: 'ps-intensity-headline' },
              h('div', { className: 'ps-intensity-tiername' }, tier.label),
              h('p', { className: 'ps-intensity-hint' }, tier.hint)),
            h('p', { className: 'ps-intensity-source' }, tier.sourceLabel)),
          h('div', { className: 'ps-intensity-meta' }, tierMetrics(tier).map(function (metric, i) {
            // 标签与数值之间保留一个空格文本节点：视觉上被块级布局折叠，复制 / 读屏时仍是「会话上限 2,000」。
            return h('div', { className: 'ps-intensity-tile', key: 'metric-' + i },
              h('span', { className: 'ps-intensity-tile-label' }, metric.label), ' ',
              h('span', { className: 'ps-intensity-metric' }, metric.value),
              h('span', { className: 'ps-intensity-gauge', 'aria-hidden': 'true' }, h('i', { style: { width: metric.ratio + '%' } })))
          }))),
        h('div', { className: 'ps-intensity-control' },
          h('div', {
            className: 'ps-intensity-track', role: 'slider',
            tabIndex: disabled ? -1 : 0,
            'aria-label': '体检强度',
            'aria-valuemin': '0', 'aria-valuemax': String(last),
            'aria-valuenow': String(index),
            'aria-valuetext': tier.label + ' · ' + tier.sourceLabel + ' · ' + tier.hint,
            'aria-disabled': disabled ? 'true' : 'false',
            onPointerDown: onPointerDown, onPointerMove: onPointerMove,
            onPointerUp: onPointerUp, onPointerCancel: onPointerCancel,
            onLostPointerCapture: onLostPointerCapture, onKeyDown: onKeyDown,
          },
            h('span', { className: 'ps-intensity-rail', 'aria-hidden': 'true' },
              h('span', { className: 'ps-intensity-fill', style: { width: tierPct(index) + '%' } })),
            h('span', { className: 'ps-intensity-ticks', 'aria-hidden': 'true' }, SCAN_INTENSITY_TIERS.map(function (item, i) {
              // 6 道精密刻度线：置于轨道正下方，0% → 100% 严格对齐下方 6 个档位标签。
              return h('i', {
                key: item.id,
                className: (i <= index ? 'is-passed' : '') + (i === index ? ' is-active' : ''),
                style: { left: tierPct(i) + '%' },
              })
            })),
            h('span', { className: 'ps-intensity-thumb', 'aria-hidden': 'true', style: { left: tierPct(index) + '%' } }),
            h('span', { className: 'ps-intensity-bubble', 'aria-hidden': 'true', style: { left: tierPct(index) + '%' } }, tier.label)),
          h('div', { className: 'ps-intensity-labels', role: 'group', 'aria-label': '按档位直达' }, SCAN_INTENSITY_TIERS.map(function (item, i) {
            return h('button', {
              key: item.id, type: 'button', className: 'ps-intensity-label' + (i === index ? ' is-current' : ''),
              'aria-pressed': i === index ? 'true' : 'false', disabled: disabled,
              title: item.label + ' · ' + item.sourceLabel,
              onClick: function () { commit(i) },
            }, item.label)
          }))),
        pending ? h('div', { className: 'ps-intensity-pending' },
          h('span', { className: 'ps-intensity-pending-text' }, '已选「' + tier.label + '」，当前报告仍是「' + (reportLabel || '上一档') + '」档。'),
          onRescan ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', disabled: disabled,
            onClick: function () { onRescan() },
          }, '按新档位重新体检') : null) : null)
    }

    function CompatDiagnosis(plugin, options) {
      var compat = plugin && plugin.compat
      if (!compat) return null
      var meta = compatMeta(plugin)
      var hasIssue = (meta && (meta.tone === 'danger' || meta.tone === 'warn')) || plugin.highFriction === true
      if (!hasIssue) return null
      var settings = options || {}
      var copied = typeof settings.copiedCommand === 'string' ? settings.copiedCommand : ''
      var upgradeCommand = typeof compat.upgradeCommand === 'string' && compat.upgradeCommand.trim() ? compat.upgradeCommand.trim() : ''
      var exemptCommand = typeof compat.exemptCommand === 'string' && compat.exemptCommand.trim() ? compat.exemptCommand.trim() : ''
      var isBundle = compat.installationBundle === true
      var canDirectUpgrade = settings.canDirectUpgrade === true
      var upgradeBusy = settings.upgradeBusy === true
      var checkingUpdate = settings.checkingUpdate === true
      var notice = settings.upgradeNotice && typeof settings.upgradeNotice === 'object' ? settings.upgradeNotice : null
      var name = (plugin && plugin.name) || (plugin && plugin.entryId) || '插件'
      var tipId = 'ps-tip-' + ((plugin && plugin.entryId) || 'plugin')
      var runtimeVersion = typeof settings.runtimeVersion === 'string' ? settings.runtimeVersion.trim() : ''
      function copy(command) {
        if (typeof settings.onCopyCommand === 'function') settings.onCopyCommand(command)
      }

      // 社区插件「一键提 Issue」：安装包内置不给入口；其余插件必须通过 https 二次校验才展示。
      var issueLink = !isBundle ? buildIssueLink(plugin, { runtimeVersion: runtimeVersion }) : null
      var noCompatibleVersion = Boolean(notice && notice.code === 'NO_COMPATIBLE_VERSION')

      // ===== 升级检测状态机：unchecked（还没查）→ checking（正在检测）→ available（有适配新版）/ none（暂无适配新版） =====
      var updateStatus = plugin.compatibleUpdateStatus === 'available' || plugin.compatibleUpdateStatus === 'none'
        ? plugin.compatibleUpdateStatus
        : 'unchecked'
      var updateVersion = typeof plugin.compatibleUpdateVersion === 'string' ? plugin.compatibleUpdateVersion.trim() : ''
      var latestVersion = typeof plugin.latestVersion === 'string' ? plugin.latestVersion.trim() : ''
      if (updateStatus === 'available' && !updateVersion) updateStatus = 'unchecked'
      // 安装包内置的插件不给任何升级/查询入口；社区插件必须有包名与升级命令才展示升级检测状态机。
      var pluginPkgName = plugin && typeof plugin.name === 'string' ? plugin.name.trim() : ''
      var canQueryUpdate = !isBundle && pluginPkgName !== '' && upgradeCommand !== '' && plugin.protected !== true && plugin.userProtected !== true && plugin.status !== 'protected' && plugin.status !== 'user-protected'

      function upgradeButton(label, className, targetVersion) {
        var busyText = targetVersion ? '正在升级到 v' + targetVersion + '…' : '升级中…'
        var ariaText = targetVersion ? '一键升级 ' + name + ' 到 v' + targetVersion : '一键升级 ' + name
        return h('button', {
          type: 'button',
          className: className || 'ps-btn ps-btn-primary ps-btn-upgrade',
          onClick: function () { if (typeof settings.onUpgrade === 'function') settings.onUpgrade(plugin) },
          disabled: upgradeBusy || Boolean(settings.busy) || settings.loading === true,
          'aria-busy': upgradeBusy ? 'true' : 'false',
          'aria-label': ariaText,
          title: actionLockReason(settings.busy, settings.loading) || '由 DSH 官方插件管理器直接升级到最新适配版本（需要 DSH 0.3 及以上）',
        }, upgradeBusy ? busyText : label)
      }

      function commandArea() {
        if (!upgradeCommand) return null
        return h('div', { className: 'ps-diag-actions' },
          h('code', { className: 'ps-diag-cmd' }, upgradeCommand),
          h('button', { type: 'button', className: 'ps-btn-inline', onClick: function () { copy(upgradeCommand) } }, upgradeCommand !== '' && copied === upgradeCommand ? '已复制 ✓' : '一键复制升级命令'),
          h('span', { className: 'ps-tip' },
            h('button', {
              type: 'button',
              className: 'ps-tip-trigger',
              'aria-describedby': tipId,
              'aria-expanded': 'false',
              onClick: function (event) {
                var node = event && event.currentTarget
                var wrap = node && node.parentNode
                if (!wrap || !wrap.classList) return
                var open = !wrap.classList.contains('ps-tip-open')
                if (open) wrap.classList.add('ps-tip-open')
                else wrap.classList.remove('ps-tip-open')
                if (typeof node.setAttribute === 'function') node.setAttribute('aria-expanded', open ? 'true' : 'false')
              },
            }, h('span', { className: 'ps-tip-badge', 'aria-hidden': 'true' }, '?'), '为什么只能复制？'),
            h('span', { className: 'ps-tip-pop', id: tipId, role: 'tooltip' },
              h('span', { className: 'ps-tip-arrow', 'aria-hidden': 'true' }),
              h('span', null, UPGRADE_FALLBACK_EXPLANATION))))
      }

      function issueButton(label, primary) {
        if (!issueLink) return null
        return h('a', {
          className: 'ps-issuebtn' + (primary ? ' ps-issuebtn-primary' : ''),
          href: issueLink.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          title: '在新标签页打开该插件的公开 Issue 页面；预填内容只含公开版本与兼容门禁信息，不含任何本地路径',
        }, label, h('span', { className: 'ps-issuearrow', 'aria-hidden': 'true' }, '↗'))
      }

      function queryUpdate(className) {
        return h('button', {
          type: 'button',
          className: className || 'ps-btn ps-btn-primary',
          onClick: function () { if (typeof settings.onCheckUpdate === 'function') settings.onCheckUpdate(plugin) },
          disabled: Boolean(settings.busy) || settings.loading === true,
          title: actionLockReason(settings.busy, settings.loading) || '实时查询 npm 公开版本清单，核对是否存在适配当前 DSH 的新版（只发送包名，不上传任何本机数据）',
        }, '查询是否有适配新版')
      }

      function recheckButton() {
        return h('button', {
          type: 'button',
          className: 'ps-btn-inline ps-diag-recheck',
          onClick: function () { if (typeof settings.onCheckUpdate === 'function') settings.onCheckUpdate(plugin) },
          disabled: Boolean(settings.busy) || settings.loading === true,
          title: actionLockReason(settings.busy, settings.loading) || '重新查询 npm 公开版本清单，实时核验是否出现了适配当前 DSH 的新版',
        }, '重新查询')
      }

      // ===== 状态机渲染 =====
      var stateBox = null
      if (canQueryUpdate) {
        if (checkingUpdate) {
          stateBox = h('div', { className: 'ps-diag-state ps-diag-state-busy', role: 'status' },
            h('div', { className: 'ps-diag-statehead' },
              h('span', { className: 'ps-diag-stateicon', 'aria-hidden': 'true' }, glyph('clock', 13)),
              h('div', null,
                h('p', { className: 'ps-diag-statetitle' }, '正在检测适配新版…'),
                h('p', { className: 'ps-diag-statenote' }, '正在查询 npm 公开版本清单，核对是否存在适配当前 DSH 的新版…'))),
            h('div', { className: 'ps-diag-state-actions' },
              h('button', { type: 'button', className: 'ps-btn ps-btn-primary', disabled: true, 'aria-busy': 'true' }, '正在检测适配新版…')))
        } else if (updateStatus === 'available') {
          stateBox = h('div', { className: 'ps-diag-state ps-diag-state-ok', role: 'status' },
            h('div', { className: 'ps-diag-statehead' },
              h('span', { className: 'ps-diag-stateicon', 'aria-hidden': 'true' }, glyph('check', 13)),
              h('div', null,
                h('p', { className: 'ps-diag-statetitle' }, '已检测到适配当前 DSH 的新版 ', h('span', { className: 'ps-diag-stateversion' }, 'v' + updateVersion)),
                h('p', { className: 'ps-diag-statenote' }, '已按当前 DSH 运行时 ' + (runtimeVersion || '未知') + ' 的兼容门禁核对 npm 公开版本清单。'))),
            h('div', { className: 'ps-diag-state-actions' },
              canDirectUpgrade ? upgradeButton('一键升级到 v' + updateVersion, null, updateVersion) : null,
              !canDirectUpgrade ? commandArea() : null,
              recheckButton()))
        } else if (updateStatus === 'none') {
          stateBox = h('div', { className: 'ps-diag-state ps-diag-state-none', role: 'status' },
            h('div', { className: 'ps-diag-statehead' },
              h('span', { className: 'ps-diag-stateicon', 'aria-hidden': 'true' }, glyph('shield', 13)),
              h('div', null,
                h('p', { className: 'ps-diag-statetitle' }, '已查询 npm，暂无适配当前 DSH 的新版本'),
                h('p', { className: 'ps-diag-statenote' }, '当前最新：' + (latestVersion ? 'v' + latestVersion : '未知') + '（未适配当前 DSH ' + (runtimeVersion || '未知') + '），建议先休眠该插件，或直接向作者反馈。'))),
            h('div', { className: 'ps-diag-state-actions' },
              issueButton('一键去仓库提适配 Issue ', true),
              recheckButton(),
              canDirectUpgrade ? h('button', {
                type: 'button',
                className: 'ps-btn-inline',
                onClick: function () { if (typeof settings.onUpgrade === 'function') settings.onUpgrade(plugin) },
                disabled: upgradeBusy || Boolean(settings.busy) || settings.loading === true,
                title: actionLockReason(settings.busy, settings.loading) || '仍尝试由 DSH 官方插件管理器升级到最新适配版本（需要 DSH 0.3 及以上）',
              }, upgradeBusy ? '升级中…' : '仍尝试一键升级') : null,
              !canDirectUpgrade ? commandArea() : null))
        } else {
          stateBox = h('div', { className: 'ps-diag-state ps-diag-state-idle' },
            h('div', { className: 'ps-diag-statehead' },
              h('span', { className: 'ps-diag-stateicon', 'aria-hidden': 'true' }, glyph('clock', 13)),
              h('div', null,
                h('p', { className: 'ps-diag-statetitle' }, '还没核对过是否有适配新版'),
                h('p', { className: 'ps-diag-statenote' }, '轻装可以实时查询 npm 公开版本清单，确认是否存在适配当前 DSH 的新版；只发送包名，不上传任何本机数据。'))),
            h('div', { className: 'ps-diag-state-actions' },
              queryUpdate(),
              canDirectUpgrade ? upgradeButton('一键升级', 'ps-btn ps-btn-quiet') : null,
              !canDirectUpgrade ? commandArea() : null,
              issueLink && !noCompatibleVersion ? issueButton('去仓库提 Issue ', false) : null))
        }
      }

      // 升级结果横幅：就地带在卡片里，用户盯着按钮就能看到成败。
      var resultBanner = null
      if (!isBundle && notice) {
        if (notice.status === 'success') {
          resultBanner = h('div', { className: 'ps-diag-result ps-diag-result-ok', role: 'status' },
            notice.message,
            notice.hint ? h('span', { className: 'ps-diag-resultdetail' }, notice.hint) : null)
        } else if (notice.status === 'error') {
          resultBanner = h('div', { className: 'ps-diag-result ps-diag-result-error', role: 'alert' },
            notice.message,
            notice.hint ? h('span', { className: 'ps-diag-resultdetail' }, notice.hint) : null,
            canDirectUpgrade && upgradeCommand ? h('code', { className: 'ps-diag-cmd' }, upgradeCommand) : null,
            noCompatibleVersion && issueLink ? h('div', { className: 'ps-issuearea' },
              issueButton('一键去仓库提适配 Issue ', true)) : null)
        }
      }

      var fallbackIssueArea = !canQueryUpdate && !isBundle && issueLink && !noCompatibleVersion
        ? h('div', { className: 'ps-issuearea' }, issueButton('去仓库提 Issue ', false))
        : null

      return h('div', { className: 'ps-diag', role: 'note' },
        h('p', { className: 'ps-diag-title' }, '为什么需要排查'),
        compat.reason ? h('p', { className: 'ps-diag-reason' }, compat.reason) : null,
        compat.repairHint ? h('p', { className: 'ps-diag-hint' }, '修复建议：' + compat.repairHint) : null,
        isBundle ? h('p', { className: 'ps-diag-bundle' }, '安装包内置，建议直接停用：它由 DSH 安装包自带，通常不需要你单独维护。') : null,
        stateBox,
        fallbackIssueArea,
        resultBanner,
        !stateBox && issueLink && !noCompatibleVersion ? h('div', { className: 'ps-issuearea' }, issueButton('去仓库提 Issue ', false)) : null,
        typeof settings.onDismiss === 'function' ? h('div', { className: 'ps-diag-actions' },
          h('button', {
            type: 'button', className: 'ps-btn-inline',
            onClick: settings.onDismiss,
            title: '按问题指纹静默这条提醒：侧栏角标与「需排查」计数会立刻扣减，随时可以在「需排查」页底部恢复',
          }, '先忽略')) : null,
        exemptCommand ? h('details', { className: 'ps-diag-exempt' },
          h('summary', null, '风险豁免（不推荐，仅在你清楚后果时使用）'),
          h('div', { className: 'ps-diag-exemptbody' },
            h('p', { className: 'ps-diag-risk' }, '风险提示：豁免会强制放行与当前 DSH 不兼容的插件，可能导致当前 DSH 启动报错或插件行为异常。轻装不会替你执行这条命令，请自行确认后再手动运行。'),
            h('code', { className: 'ps-diag-cmd' }, exemptCommand),
            h('button', { type: 'button', className: 'ps-btn-inline ps-btn-inline-danger', onClick: function () { copy(exemptCommand) } }, copied === exemptCommand ? '已复制 ✓' : '复制豁免命令'))) : null)
    }

    function PluginCard(plugin, summary, busy, loading, expanded, sleepConfirmOpen, onToggle, onDeepScan, onExpand, onCancelSleepConfirm, onConfirmSleep, cardOptions) {
      var options = cardOptions || {}
      var enabled = plugin.enabled === true
      var configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : enabled
      var pending = plugin.pendingRestart === true
      var tools = Array.isArray(plugin.tools) ? plugin.tools : []
      var toolCount = tools.length
      var busyThis = busy === 'toggle:' + plugin.entryId
      var sleeping = plugin.status === 'sleeping'
      var footprint = plugin.lastKnownFootprint && typeof plugin.lastKnownFootprint === 'object' ? plugin.lastKnownFootprint : null
      if (!footprint && sleeping && number(plugin.alwaysLoadedTools) > 0) footprint = plugin
      var used = lastUsedParts(plugin.lastUsedAt)
      var quiet = enabled && (plugin.status === 'active-heavy' || plugin.status === 'zero-burden')
      var name = plugin.name || plugin.entryId
      var actionName = pending ? (configuredEnabled ? '取消待唤醒 ' : '取消待休眠 ') : configuredEnabled ? '休眠 ' : '唤醒 '
      var buttonText = busyThis ? (pending ? '取消中…' : configuredEnabled ? '休眠中…' : '唤醒中…') : pending ? (configuredEnabled ? '取消待唤醒' : '取消待休眠') : configuredEnabled ? '休眠' : '唤醒'
      var dependents = Array.isArray(plugin.dependents) ? plugin.dependents : []
      var showDependents = (enabled || configuredEnabled) && dependents.length > 0
      var dependentNames = dependents.slice(0, 3).map(function (dependent) { return dependent && (dependent.name || dependent.entryId) || '未命名插件' })
      var allDependentNames = dependents.map(function (dependent) { return dependent && (dependent.name || dependent.entryId) || '未命名插件' }).join('、')
      var dependencyText = '被 ' + formatNumber(dependents.length) + ' 个已启用插件声明依赖：' + dependentNames.join('、') + (dependents.length > 3 ? ' 等 ' + formatNumber(dependents.length) + ' 个' : '') + '（休眠可能影响它们）'
      var bundleActiveSiblings = bundleActiveSiblingPeers(plugin, options.allPlugins)
      var bundleActiveSiblingCount = bundleActiveSiblingCountOf(plugin, options.allPlugins)
      var bundleSiblingNames = bundleActiveSiblings.map(bundlePeerLabel).join('、')
      var toggleTitle = pending ? '取消刚才尚未生效的配置更改，恢复为当前运行状态' : plugin.canToggle === false ? '此组件已锁定，不能切换' : summary.patchWritable === false ? '补丁配置不可写，请先检查文件权限' : configuredEnabled ? '暂时停用，不卸载；之后可随时唤醒' : '恢复这个插件'
      if (!pending && configuredEnabled && showDependents && plugin.canToggle !== false && summary.patchWritable !== false) toggleTitle += '；' + dependencyText
      if (plugin.canToggle !== false && summary.patchWritable !== false) toggleTitle += '；' + HOT_RELOAD_SHORT_NOTE
      // 禁用态必须自解释：组件锁定时保留「此组件已锁定」原说明，其余情况把 disabledReason() 顶到最前。
      var toggleDisabledReason = plugin.canToggle === false ? '' : disabledReason(busy, summary.patchWritable)
      if (toggleDisabledReason) toggleTitle = toggleDisabledReason + '；' + toggleTitle
      var sleepConfirmId = 'ps-sleep-confirm-' + plugin.entryId
      var showScanAction = plugin.scanIncomplete === true && !sleeping && plugin.status !== 'unloaded' && plugin.protected !== true && plugin.userProtected !== true
      var scanRetry = plugin.scanReadFailed === true
      var scanBusy = busy === 'deep-scan:' + plugin.entryId
      var scanActionName = scanRetry || plugin.scanMode === 'deep' ? '重试扫描' : '深度扫描'
      var scanTitle = scanRetry ? '仅重试该插件的静态只读扫描，不执行代码，不影响其他插件' : '仅对该插件扩大静态扫描范围（按当前体检强度对应的深度上限，纯只读不执行代码，不影响其他插件）'
      var releaseDate = releaseDateText(plugin)
      var errorMetric = toolErrorText(plugin)
      var dismissed = options.dismissed === true
      var protectBusy = busy === 'protect:' + plugin.entryId
      var showProtect = options.canProtect !== false && plugin.protected !== true && plugin.userProtected !== true && plugin.status !== 'protected' && plugin.status !== 'user-protected'
      // 插件卡片上的轻量重合提示：只在真的有重合、且对应分组未被忽略时出现，绝不刷屏。
      var rawOverlaps = safePluginOverlaps(plugin)
      var overlaps = options.overlapsHidden === true
        ? []
        : (Array.isArray(options.visibleOverlaps) ? options.visibleOverlaps : rawOverlaps)
      var overlapOpen = options.overlapOpen === true
      var overlapTone = 'info'
      overlaps.forEach(function (item) {
        if (item.severity === 'high') overlapTone = 'danger'
        else if (item.severity === 'medium' && overlapTone !== 'danger') overlapTone = 'warn'
      })
      var overlapHead = overlaps[0] || null
      var overlapTitle = overlapHead && overlapHead.title ? overlapHead.title : '与原生能力或同类插件存在功能重合'
      var overlapHint = overlapHead && overlapHead.reason ? overlapHead.reason : '点击展开精简的重合说明'
      return h('article', { className: 'ps-plugin', key: plugin.entryId || plugin.name },
        h('div', { className: 'ps-plugin-main' },
          h('div', { className: 'ps-plugin-info' },
            h('div', { className: 'ps-plugin-topline' }, h('h3', { className: 'ps-plugin-name' },
              typeof options.onOpenDetail === 'function'
                ? h('button', {
                  type: 'button', className: 'ps-pluginnamelink',
                  onClick: function () { options.onOpenDetail(plugin.entryId) },
                  title: '查看 ' + name + ' 的详情',
                  'aria-label': '查看 ' + name + ' 的详情',
                }, name)
                : name), statusBadge(plugin), OriginBadge(plugin), CompatBadge(plugin, summary && summary.runtimeVersion), FrictionBadge(plugin),
              showScanAction ? h('button', {
                type: 'button', className: 'ps-btn-inline', onClick: onDeepScan,
                disabled: loading || Boolean(busy), 'aria-label': scanActionName + ' ' + name,
                'aria-busy': scanBusy ? 'true' : 'false', title: loading || busy ? '请等待当前操作结束' : scanTitle,
              }, scanBusy ? scanActionName + '中…' : scanActionName) : null,
              pending ? h('span', { className: 'ps-status ps-status-info' }, configuredEnabled ? '已配置唤醒 · 等待生效（或重启 DSH）' : '已配置休眠 · 等待生效（或重启 DSH）') : null,
              overlaps.length ? h('button', {
                type: 'button', className: 'ps-ovlchip ps-ovlchip-' + overlapTone,
                onClick: options.onToggleOverlap,
                'aria-expanded': overlapOpen ? 'true' : 'false',
                title: overlapTitle + '（点击展开精简说明）',
              }, '功能重合 ×' + formatNumber(overlaps.length)) : null),
            h('p', { className: 'ps-description' }, plugin.description || '这个插件没有填写简介。'),
            h('div', { className: 'ps-plugin-meta' },
              plugin.version ? h('span', { className: 'ps-metaitem ps-version' }, 'v' + plugin.version) : null,
              releaseDate ? h('span', { className: 'ps-metaitem ps-metaitem-date', title: releaseDate.hint }, releaseDate.text) : null,
              EraTags(plugin)),
            plugin.scanIncomplete === true ? h('p', { className: 'ps-scannote', role: 'note' },
              showScanAction
                ? scanReasonText(plugin, summary)
                : sleeping
                  ? '该插件已休眠，暂不执行源码扫描；唤醒后再重新体检即可。'
                  : plugin.status === 'unloaded'
                    ? '该插件当前未加载，暂不执行源码扫描；待重新加载后再体检。'
                    : '该插件受保护，已跳过源码扫描；取消保护后再重新体检即可。') : null,
            showDependents ? h('p', { className: 'ps-dependency' }, dependencyText) : null,
            bundleActiveSiblingCount > 0 && plugin.protected !== true && plugin.userProtected !== true && (sleeping || configuredEnabled === false) ? h('p', { className: 'ps-bundlehint', role: 'note', 'data-bundle-hint': 'true' },
              h('strong', null, '同包另有 ' + formatNumber(bundleActiveSiblingCount) + ' 个组件在运行'),
              bundleSiblingNames ? '：' + bundleSiblingNames : '',
              '。轻装只休眠这一行（' + plugin.entryId + '）；同包其它组件仍会加载，点「详情」可看「所属组合包」。') : null,
            (enabled || configuredEnabled) && plugin.hasClientPanel === true && plugin.protected !== true && plugin.status !== 'zero-burden' ? h('p', { className: 'ps-dependency' }, '含界面面板：休眠后侧栏/页面入口也会同步停用（不仅停用工具）。') : null,
            sleeping ? h('div', { className: 'ps-metrics' },
              footprint ? h('span', null, '唤醒后约占 ' + formatNumber(footprint.alwaysLoadedTools) + ' 个常驻工具 / ' + formatTokens(footprint.alwaysLoadedTokens) + '/轮（当前不占每轮）') : h('span', null, '休眠中未加载，暂无法测算唤醒体积'),
              h('span', null, usageText(plugin, summary)),
              errorMetric ? h('span', {
                className: 'ps-metric-error' + (errorMetric.alert ? ' ps-metric-alert' : ''),
                title: errorMetric.alert
                  ? '近期调用报错次数多、报错率偏高，建议先排查再决定是否继续使用。'
                  : '近期调用中记录到的工具报错次数与报错率。',
              }, errorMetric.text) : null) : h('div', { className: 'ps-metrics' },
              h('span', null, formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具' + (number(plugin.deferredTools) > 0 ? '（+' + formatNumber(plugin.deferredTools) + ' 按需加载）' : '')),
              h('span', null, formatTokens(plugin.alwaysLoadedTokens) + '/轮'),
              pluginSkillCount(plugin) > 0 ? h('span', null, formatNumber(pluginSkillCount(plugin)) + ' 个 Skills / ' + formatTokens(pluginSkillTokens(plugin)) + '/轮') : null,
              h('span', null, usageText(plugin, summary)),
              errorMetric ? h('span', {
                className: 'ps-metric-error' + (errorMetric.alert ? ' ps-metric-alert' : ''),
                title: errorMetric.alert
                  ? '近期调用报错次数多、报错率偏高，建议先排查再决定是否继续使用。'
                  : '近期调用中记录到的工具报错次数与报错率。',
              }, errorMetric.text) : null,
              used ? h('span', { title: used.full }, '上次 ' + used.relative) : null),
            overlapOpen && overlaps.length ? h('div', { className: 'ps-ovlnote', role: 'note' },
              overlaps.map(function (item, index) {
                var itemKind = OVERLAP_KINDS[item.kind] || { label: '功能重合' }
                var itemFeatures = Array.isArray(item.matchedFeatures) ? item.matchedFeatures : []
                var itemNative = item.nativeTarget && typeof item.nativeTarget === 'object' ? item.nativeTarget : null
                var itemPeer = item.peer && typeof item.peer === 'object' ? item.peer : null
                var compare = ''
                if (itemNative) compare = itemNative.enabledInHost === true ? ('原生能力「' + (itemNative.label || '') + '」当前已开启') : ('原生能力「' + (itemNative.label || '') + '」DSH 已内置但当前未开启')
                else if (itemPeer) compare = '同类插件：' + (itemPeer.name || itemPeer.entryId || '未命名插件')
                return h('p', { key: 'ps-ovl-' + index },
                  h('span', { className: 'ps-ovlnotefeat' }, itemKind.label),
                  item.title ? h('strong', null, item.title + '：') : null,
                  item.reason || '',
                  itemFeatures.length ? h('span', null, '（命中：' + itemFeatures.slice(0, 4).map(String).join('、') + '）') : null,
                  compare ? h('span', null, ' ' + compare) : null,
                  item.keepWhen ? h('span', null, ' 保留场景：' + item.keepWhen) : null)
              }),
              h('button', {
                type: 'button', className: 'ps-btn-inline', onClick: options.onJumpToOverlaps,
                title: '跳到「冲突与重合」分组对照视图',
              }, '查看分组对照')) : null,
            dismissed ? h('button', {
              type: 'button', className: 'ps-dismissed-badge',
              onClick: options.onRestore,
              title: '这条问题已被「先忽略」静默：点击可恢复提醒',
            }, '已先忽略 · 点击恢复') : CompatDiagnosis(plugin, Object.assign({}, options, {
              canDirectUpgrade: Boolean(summary) && summary.canDirectUpgrade === true,
              upgradeBusy: busy === 'upgrade:' + plugin.entryId,
              checkingUpdate: busy === 'check-update:' + plugin.entryId,
              busy: busy,
              loading: loading,
              runtimeVersion: summary && typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion : '',
              onDismiss: options.onDismiss,
            })),
            toolCount > 0 ? h('button', { type: 'button', className: 'ps-tooltoggle', onClick: onExpand, 'aria-expanded': expanded ? 'true' : 'false', 'aria-controls': 'ps-tools-' + plugin.entryId }, glyph('chevron', 13), expanded ? '收起工具详情' : '查看 ' + toolCount + ' 个工具') : null),
          h('div', { className: 'ps-plugin-actions' }, h('button', {
            type: 'button', className: 'ps-btn' + (quiet ? ' ps-btn-quiet' : ''), onClick: onToggle,
            disabled: loading || Boolean(busy) || plugin.canToggle === false || summary.patchWritable === false,
            'aria-label': actionName + name,
            title: toggleTitle,
          }, buttonText),
          busyThis ? h('span', { className: 'ps-busy-inline-hint', role: 'status' }, '正在等待 DSH 热重载，其他按钮暂锁数秒…') : null,
          showProtect ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet', onClick: options.onProtect,
            disabled: loading || Boolean(busy) || protectBusy,
            'aria-label': '保护 ' + name,
            title: '加入保护名单：后续体检、开机快检与发布核对都会跳过它，并锁防误休眠',
          }, protectBusy ? '保护中…' : '保护') : null,
          RepoLink(plugin.repoUrl, name),
          typeof options.onOpenDetail === 'function' ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet', onClick: function () { options.onOpenDetail(plugin.entryId) },
            'aria-label': '查看 ' + name + ' 的详情',
            title: '滑出右侧详情抽屉：工具、Skills、重合组与依赖关系',
          }, '详情') : null)),
        sleepConfirmOpen ? h('div', { className: 'ps-confirm', role: 'group', 'aria-labelledby': sleepConfirmId },
          h('p', { className: 'ps-confirm-title', id: sleepConfirmId }, '确认休眠 ' + name),
          dependents.length > 0 ? h('p', null, '受影响的已启用依赖插件：' + allDependentNames) : null,
          plugin.hasClientPanel === true ? h('p', null, '该插件包含界面面板，休眠后侧栏/页面入口将同步停用，可随时唤醒恢复。') : null,
          bundleActiveSiblingCount > 0 && plugin.protected !== true && plugin.userProtected !== true ? h('p', null, '同包另有 ' + formatNumber(bundleActiveSiblingCount) + ' 个组件在运行' + (bundleSiblingNames ? '：' + bundleSiblingNames : '') + '；轻装只休眠当前插件行，同包其它组件会继续运行。') : null,
          h('p', null, '休眠期间该插件工具不可用，依赖它的插件或技能可能暂时无法运行；可随时唤醒恢复。'),
          h('p', null, '调整时机：建议在空闲或新开会话前批量调整；长对话中途频繁开关工具会让上下文前缀缓存失效并重新计算。'),
          h('p', null, HOT_RELOAD_EXPECTATION),
          h('div', { className: 'ps-confirmactions' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: onConfirmSleep, disabled: loading || Boolean(busy) || summary.patchWritable === false, title: disabledReason(busy, summary.patchWritable) }, busyThis ? '正在休眠…' : '确认休眠'),
            h('button', { type: 'button', className: 'ps-btn', onClick: onCancelSleepConfirm, disabled: Boolean(busy) }, '取消'))) : null,
        expanded && toolCount > 0 ? ToolList(plugin, summary) : null)
    }

    // ===== 「已保护」栏位：说明条 + 批量勾选面板 + 简洁卡片 =====
    function ProtectedSection(options) {
      var plugins = options.plugins || []
      var candidates = options.candidates || []
      var selection = options.selection || {}
      var busy = options.busy
      var loading = options.loading === true
      var selectedCount = candidates.filter(function (plugin) { return selection[plugin.entryId] === true }).length
      return h(React.Fragment, null,
        h('div', { className: 'ps-protectbar' },
          h('div', { className: 'ps-protectbar-main' },
            h('div', { className: 'ps-protectbar-title' }, '已保护 ' + formatNumber(plugins.length) + ' 个插件'),
            h('div', { className: 'ps-protectbar-note' }, '保护名单里的插件会跳过源码扫描、开机快检与发布核对，并锁定防误休眠；常用或自研插件放进来最省心。')),
          h('button', {
            type: 'button', className: 'ps-btn' + (options.open ? '' : ' ps-btn-primary'), onClick: options.onTogglePanel,
            disabled: Boolean(busy), 'aria-expanded': options.open ? 'true' : 'false',
          }, options.open ? '收起批量选择' : '批量选择保护')),
        options.open ? h('div', { className: 'ps-protectpanel' },
          h('p', { className: 'ps-sectionnote' }, '勾选要保护的插件（可多选），再点「保存保护名单」一次写入；取消勾选同样生效。DSH 核心组件已锁定，不需要也不能加入。'),
          h('div', { className: 'ps-protectlist' }, candidates.map(function (plugin) {
            var name = plugin.name || plugin.entryId
            var meta = plugin.version ? 'v' + plugin.version : '本地安装'
            return h('label', { className: 'ps-protectitem', key: plugin.entryId || name },
              h('input', {
                type: 'checkbox',
                checked: selection[plugin.entryId] === true,
                onChange: function () { options.onToggle(plugin.entryId) },
                'aria-label': '保护 ' + name,
              }),
              h('span', { className: 'ps-protectitemmain' },
                h('span', { className: 'ps-protectitemname' }, name),
                h('span', { className: 'ps-protectitemmeta' }, meta + ' · ' + formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具')))
          })),
          h('div', { className: 'ps-confirmactions' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: options.onSave, disabled: loading || Boolean(busy) }, busy === 'user-protect' ? '保存中…' : '保存保护名单（已选 ' + formatNumber(selectedCount) + ' 个）'),
            h('button', { type: 'button', className: 'ps-btn', onClick: options.onTogglePanel, disabled: Boolean(busy) }, '取消'))) : null,
        plugins.length > 0
          ? h('div', { className: 'ps-plugins', style: { marginTop: '10px' } }, plugins.map(function (plugin) {
            var name = plugin.name || plugin.entryId
            var protectBusy = busy === 'protect:' + plugin.entryId
            return h('div', { className: 'ps-protectedcard', key: plugin.entryId || name },
              h('div', { className: 'ps-protectedcard-info' },
                h('div', { className: 'ps-plugin-topline' },
                  h('h3', { className: 'ps-plugin-name' }, name),
                  h('span', { className: 'ps-status ps-status-info' }, '已保护'),
                  OriginBadge(plugin),
                  plugin.version ? h('span', { className: 'ps-version' }, 'v' + plugin.version) : null),
                h('div', { className: 'ps-protectedcard-meta' },
                  h('span', null, formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具'),
                  h('span', null, formatTokens(plugin.alwaysLoadedTokens) + '/轮'),
                  h('span', null, plugin.description || '这个插件没有填写简介。'))),
              h('button', {
                type: 'button', className: 'ps-btn', onClick: function () { options.onUnprotect(plugin) },
                disabled: loading || Boolean(busy) || protectBusy,
                'aria-label': '取消保护 ' + name,
                title: '取消保护后，它会重新纳入体检、开机快检与休眠建议',
              }, protectBusy ? '取消中…' : '取消保护'))
          }))
          : h('div', { style: { marginTop: '10px' } }, EmptyState({
            variant: 'none',
            title: '还没有任何插件加入保护名单',
            text: '保护名单里的插件会被跳过体检扫描与开机快检，也不会被误休眠。点击上方「批量选择保护」即可加入。',
          })))
    }

    // ===== 「已先忽略」抽屉：默认折叠，可单条恢复或全部恢复 =====
    function DismissedDrawer(options) {
      var plugins = options.plugins || []
      return h('details', {
        className: 'ps-dismissedrawer',
        open: options.open === true,
      },
        h('summary', {
          onClick: function (event) { if (event && typeof event.preventDefault === 'function') event.preventDefault(); options.onToggleOpen() },
        }, '已先忽略（' + formatNumber(plugins.length) + ' 个）'),
        h('div', null,
          plugins.map(function (plugin) {
            var name = plugin.name || plugin.entryId
            var meta = compatMeta(plugin)
            var reason = (plugin.compat && typeof plugin.compat.reason === 'string' && plugin.compat.reason) ? plugin.compat.reason : '近期调用报错率偏高，建议先排查再决定是否继续使用。'
            return h('div', { className: 'ps-dismissedrow', key: plugin.entryId || name },
              h('div', { className: 'ps-dismissedrow-main' },
                h('div', { className: 'ps-dismissedrow-name' }, name + ' · ' + (meta ? meta.label : '需排查')),
                h('div', { className: 'ps-dismissedrow-reason' }, reason)),
              h('div', { className: 'ps-dismissedrow-actions' },
                h('button', { type: 'button', className: 'ps-btn-inline', onClick: function () { options.onRestore(plugin) } }, '恢复提醒')))
          }),
          plugins.length > 0 ? h('div', { className: 'ps-dismissedrow' },
            h('div', { className: 'ps-dismissedrow-main' },
              h('div', { className: 'ps-dismissedrow-reason' }, '恢复后这些插件会重新计入「需排查」与左侧栏角标；DSH 升级或问题恶化时它们也会自动重新浮出。')),
            h('div', { className: 'ps-dismissedrow-actions' },
              h('button', { type: 'button', className: 'ps-btn-inline', onClick: options.onRestoreAll }, '全部恢复'))) : null))
    }

    // ===== 「冲突与重合」按需 Tab：分组横向对照视图 =====
    // 设计原则：先说清楚「是什么冲突」，再横向对照「谁该留、谁该退」，
    // 每一格都给出可核验的数字（用量 / 常驻 Token / 报错率）与裁决徽标，绝不只给结论。
    function overlapMemberTokens(member) {
      var alwaysTools = number(member && member.alwaysLoadedTools)
      var deferredTools = number(member && member.deferredTools)
      var tokens = number(member && member.alwaysLoadedTokens)
      if (alwaysTools === 0) return deferredTools > 0 ? '仅延迟加载 · 0 常驻税' : '无常驻工具 · 0 常驻税'
      return '~' + formatNumber(tokens) + ' /轮'
    }

    function overlapMemberUsage(member, label) {
      var used = member && member.used30d
      if (used === null || typeof used === 'undefined') return label + '用量未知'
      return label + ' ' + formatNumber(used) + ' 次'
    }

    function overlapMemberErrorRate(member) {
      var rate = member && typeof member.toolErrorRate === 'number' && isFinite(member.toolErrorRate) ? member.toolErrorRate : null
      if (rate === null) return '无报错记录'
      return Math.round(rate * 100) + '%'
    }

    function overlapMemberCard(member, label) {
      var verdict = OVERLAP_VERDICTS[member.verdict] || OVERLAP_VERDICTS.review
      var errorRate = member && typeof member.toolErrorRate === 'number' && isFinite(member.toolErrorRate) ? member.toolErrorRate : null
      var alert = errorRate !== null && errorRate >= 0.2
      return h('div', { className: 'ps-ovlmember' + (member.isPrimary === true ? ' ps-ovlmember-primary' : '') },
        h('div', { className: 'ps-ovlmemberhead' },
          member.isPrimary === true ? h('span', { className: 'ps-ovlprimary' }, '主将') : null,
          h('span', { className: 'ps-ovlname' }, (member.name || member.entryId || '未命名插件'))),
        h('dl', { className: 'ps-ovlmetrics' },
          h('div', { className: 'ps-ovlmetric' }, h('dt', null, label), h('dd', null, overlapMemberUsage(member, label))),
          h('div', { className: 'ps-ovlmetric' }, h('dt', null, '常驻 Token'), h('dd', null, overlapMemberTokens(member))),
          h('div', { className: 'ps-ovlmetric' + (alert ? ' ps-ovlmetric-alert' : '') }, h('dt', null, '报错率'), h('dd', null, overlapMemberErrorRate(member)))),
        h('div', { className: 'ps-ovlfoot' },
          h('span', { className: 'ps-ovlverdict ps-ovlverdict-' + verdict.tone, title: verdict.hint }, verdict.label),
          member.pendingSleep === true ? h('span', { className: 'ps-ovlpending', title: '该插件已配置休眠，重启 DSH 后生效' }, '已设休眠，重启后解除冲突') : null))
    }

    function overlapGroupCard(group, options) {
      var kind = OVERLAP_KINDS[group.kind] || { label: '功能重合', tone: 'info', hint: '功能层面存在重合。' }
      var label = windowLabel(options.summary || {})
      var members = overlapGroupMembers(group).slice()
      // 主将排最前：横向对照时先看到「该留谁」，再看到「该退谁」。
      members.sort(function (left, right) {
        if (left.isPrimary === right.isPrimary) return 0
        return left.isPrimary === true ? -1 : 1
      })
      var redundantIds = overlapRedundantIds(group)
      var groupId = String(group.id || 'group')
      var confirmOpen = String(options.confirmGroupId || '') !== '' && String(options.confirmGroupId || '') === groupId
      var selection = options.selection || {}
      var chosen = redundantIds.filter(function (entryId) { return selection[entryId] === true })
      var nameById = {}
      members.forEach(function (member) {
        if (member && member.entryId) nameById[member.entryId] = member.name || member.entryId
      })
      var features = Array.isArray(group.matchedFeatures) ? group.matchedFeatures : []
      var native = group.nativeTarget && typeof group.nativeTarget === 'object' ? group.nativeTarget : null
      var hasMemberPrimary = members.some(function (member) { return member && member.isPrimary === true })
      var virtualPrimaryLabel = !hasMemberPrimary && typeof group.primaryLabel === 'string' && group.primaryLabel ? group.primaryLabel : ''
      var canDismissGroup = Boolean(overlapGroupFingerprint(group, options.versionMap))
      var busy = options.busy
      return h('article', { className: 'ps-ovlgroup ps-ovlgroup-' + kind.tone, key: groupId },
        h('div', { className: 'ps-ovlhead' },
          h('span', { className: 'ps-ovlkind ps-ovlkind-' + kind.tone, title: kind.hint }, kind.label),
          h('h3', { className: 'ps-ovltitle' }, group.title || kind.label),
          group.summary ? h('p', { className: 'ps-ovlsummary' }, group.summary) : null,
          features.length ? h('div', { className: 'ps-ovlfeatures' }, features.slice(0, 6).map(function (feature, index) {
            return h('span', { className: 'ps-ovlfeature', key: 'f-' + index }, String(feature))
          })) : null,
          native ? (native.enabledInHost === true
            ? h('div', { className: 'ps-ovlnative ps-ovlnative-on' },
              glyph('check', 13),
              virtualPrimaryLabel ? h('span', { className: 'ps-ovlprimary' }, '主将') : null,
              h('span', { className: 'ps-ovlnative-label' }, '原生能力当前已开启'),
              h('span', null, ' · ' + (virtualPrimaryLabel || native.label || '')))
            : h('div', { className: 'ps-ovlnative ps-ovlnative-off' },
              glyph('shield', 13),
              h('span', { className: 'ps-ovlnative-label' }, 'DSH 已内置，但当前未开启'),
              h('span', null, ' · ' + (native.label || '') + (native.note ? ' · ' + native.note : '')))) : null,
          group.keepWhen ? h('p', { className: 'ps-ovlkeep' }, h('strong', null, '保留场景：'), group.keepWhen) : null),
        h('div', { className: 'ps-ovlmembers' }, members.map(function (member, index) {
          return overlapMemberCard(member, label, index)
        })),
        h('div', { className: 'ps-ovlactions' },
          redundantIds.length > 0 ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-primary',
            onClick: function () { options.onOpenConfirm(group) },
            disabled: Boolean(busy) || options.loading === true || (options.summary && options.summary.patchWritable === false),
            title: disabledReason(busy, options.summary && options.summary.patchWritable) || '保留主将，把组内其余可管理插件设为休眠；默认不勾选，可逐项勾选确认，确认后写入并支持一键撤销；' + HOT_RELOAD_SHORT_NOTE,
          }, '留主将，休眠其余 ' + formatNumber(redundantIds.length) + ' 个') : null,
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet',
            onClick: function () { options.onDismiss(group) },
            disabled: Boolean(busy) || !canDismissGroup,
            title: canDismissGroup ? '把这组提示在本机静默；随时可以在「冲突与重合」页顶部恢复显示' : '缺少分组标识，暂不支持静默',
          }, '忽略此组提示'),
          group.reducibleTokens > 0 ? h('span', { className: 'ps-scanage' },
            '预计可省 ' + formatTokens(group.reducibleTokens) + '/轮' +
            (number(group.reducibleTools) > 0 || number(group.reducibleSkillTokens) > 0
              ? '（' + [
                number(group.reducibleTools) > 0 ? '工具 ' + formatNumber(group.reducibleTools) + ' 个' : '',
                number(group.reducibleSkillTokens) > 0 ? 'Skills ' + formatTokens(group.reducibleSkillTokens) : '',
              ].filter(Boolean).join(' + ') + '）'
              : '')) : null),
        confirmOpen ? h('div', { className: 'ps-ovlconfirm', role: 'group', 'aria-labelledby': 'ps-ovlconfirm-' + groupId },
          h('p', { className: 'ps-ovlconfirmtitle', id: 'ps-ovlconfirm-' + groupId }, '确认：保留主将，休眠其余 ' + formatNumber(redundantIds.length) + ' 个插件'),
          h('p', { className: 'ps-ovlconfirmhint' }, '默认不勾选，请逐项确认后才会写入；休眠只是暂时停用，不会卸载插件；写入前自动备份，随后可在面板顶部「撤销」一键回退。'),
          h('div', { className: 'ps-ovlconfirmlist' }, redundantIds.map(function (entryId) {
            return h('label', { className: 'ps-ovlconfirmitem', key: entryId },
              h('input', {
                type: 'checkbox', checked: selection[entryId] === true,
                onChange: function () { options.onToggleSelection(entryId) },
                'aria-label': '选择休眠 ' + (nameById[entryId] || entryId),
              }),
              h('span', null, nameById[entryId] || entryId))
          })),
          h('div', { className: 'ps-ovlconfirmactions' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-primary',
              onClick: function () { options.onConfirm(group, chosen) }, title: options.disabledTitle || '',
              disabled: Boolean(busy) || chosen.length === 0 || (options.summary && options.summary.patchWritable === false),
            }, busy === 'sleep-idle' ? '正在休眠…' : chosen.length ? '确认休眠 ' + formatNumber(chosen.length) + ' 个已选插件' : '请至少选择 1 个插件'),
            h('button', { type: 'button', className: 'ps-btn', onClick: options.onCancelConfirm, disabled: Boolean(busy) }, '取消'))) : null)
    }

    function OverlapBoard(options) {
      var groups = Array.isArray(options.groups) ? options.groups : []
      var dismissedCount = number(options.dismissedCount)
      var busy = options.busy
      var dismissedBar = dismissedCount > 0 ? h('div', { className: 'ps-ovldismissed' },
        h('span', null, '已忽略 ' + formatNumber(dismissedCount) + ' 组提示'),
        h('button', {
          type: 'button', className: 'ps-btn-inline', onClick: options.onRestoreAll, disabled: Boolean(busy),
          title: '恢复所有被忽略的分组提示',
        }, '恢复显示')) : null
      if (!groups.length) {
        return h('div', { className: 'ps-ovlboard' },
          dismissedBar,
          h('div', { className: 'ps-ovlempty' },
            h('strong', null, dismissedCount > 0 ? '当前没有待处理的冲突与重合' : '当前没有待处理的冲突与重合'),
            h('p', null, dismissedCount > 0
              ? '你忽略过的分组已在本机静默，随时可以点上方「恢复显示」找回。'
              : '本次体检没有发现工具撞名、与基模/DSH 原生能力重合，也没有同类功能多装。轻装只按功能介绍与工具语义比对，不会因为名字相似就下结论。')))
      }
      return h('div', { className: 'ps-ovlboard' },
        dismissedBar,
        groups.map(function (group) { return overlapGroupCard(group, options) }))
    }

    function ProtectedDetails(report, options) {
      var settings = options && typeof options === 'object' ? options : {}
      var summary = report.summary || {}
      var plugins = Array.isArray(report.plugins) ? report.plugins : []
      var protectedPlugins = plugins.filter(function (plugin) { return plugin.protected === true || plugin.status === 'protected' })
      var unattributed = Array.isArray(report.unattributedTools) ? report.unattributedTools : []
      var protectedTools = protectedPlugins.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTools) }, 0)
      var protectedTokens = protectedPlugins.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTokens) }, 0)
      if (typeof summary.protectedAlwaysLoadedTools === 'number') protectedTools = summary.protectedAlwaysLoadedTools
      if (typeof summary.protectedAlwaysLoadedTokens === 'number') protectedTokens = summary.protectedAlwaysLoadedTokens
      var alwaysUnattributed = unattributed.filter(function (tool) { return tool.deferred !== true })
      var unattributedTools = typeof summary.unattributedAlwaysLoadedTools === 'number' ? summary.unattributedAlwaysLoadedTools : alwaysUnattributed.length
      var unattributedTokens = typeof summary.unattributedAlwaysLoadedTokens === 'number' ? summary.unattributedAlwaysLoadedTokens : alwaysUnattributed.reduce(function (sum, tool) { return sum + number(tool.estimatedTokens) }, 0)
      // 受保护组件默认折叠，但同样吃「全部插件」的搜索词：搜索命中时自动展开并只列匹配项，
      // 让「扫描未完整」等提示里说的「打开对应插件详情」真正可达（受保护组件不在可管理清单里）。
      var needle = typeof settings.query === 'string' ? settings.query.trim().toLocaleLowerCase() : ''
      var queryText = typeof settings.query === 'string' ? settings.query.trim() : ''
      var originFilter = typeof settings.originFilter === 'string' ? settings.originFilter : 'all'
      var filteredProtected = needle !== ''
        ? protectedPlugins.filter(function (plugin) { return pluginMatchesSearch(plugin, needle) && (originFilter === 'all' || resolvePluginOrigin(plugin) === originFilter) })
        : protectedPlugins
      return h(React.Fragment, null,
        protectedPlugins.length > 0 ? h('details', {
          className: 'ps-details', id: 'ps-protected-details',
          open: needle !== '' && filteredProtected.length > 0 ? true : undefined,
        },
          h('summary', null, glyph('lock', 14), '宿主核心与受保护组件（' + protectedPlugins.length + ' 个 · ' + formatNumber(protectedTools) + ' 个常驻工具 · ' + formatTokens(protectedTokens) + '/轮，已锁定防误关）' + (needle !== '' ? ' · 搜索匹配 ' + formatNumber(filteredProtected.length) + ' 个' : '')),
          h('div', { className: 'ps-details-body' },
            needle !== '' && filteredProtected.length === 0
              ? h('p', { className: 'ps-protectedempty', role: 'note' }, '受保护组件中没有匹配「' + queryText + '」的插件。')
              : null,
            filteredProtected.map(function (plugin, index) {
              var name = plugin.name || plugin.entryId
              return h('div', { className: 'ps-protectedrow', key: plugin.entryId || index },
                h('span', { className: 'ps-protectedname' }, name),
                OriginBadge(plugin),
                plugin.scanIncomplete === true ? h('span', { className: 'ps-status ps-status-info', title: '该受保护组件的源码扫描未完整；打开详情可查看原因' }, '扫描未完整') : null,
                h('span', { className: 'ps-protectedmetrics' }, formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具 · ' + formatTokens(plugin.alwaysLoadedTokens) + '/轮'),
                h('span', { className: 'ps-protectreason' }, plugin.protectReason || '核心组件或轻装自保护，已锁定'),
                h('button', {
                  type: 'button', className: 'ps-btn-inline ps-protecteddetail',
                  onClick: function () { if (typeof settings.onOpenDetail === 'function') settings.onOpenDetail(plugin.entryId) },
                  'aria-label': '查看 ' + name + ' 的详情',
                  title: '只读查看该受保护组件的详情；受保护组件不可休眠',
                }, '详情'))
            }))) : null,
        unattributed.length > 0 ? h('details', { className: 'ps-details' },
          h('summary', null, '另有 ' + unattributed.length + ' 个未归因工具（含 ' + formatNumber(unattributedTools) + ' 个常驻 · ' + formatTokens(unattributedTokens) + '/轮）'),
          h('div', { className: 'ps-details-body' },
            h('p', null, '可能是 DSH 内置工具，或由 MCP / 动态注册引入（静态扫描仅识别显式注册的工具）。它们不参与「吃灰插件」建议。'),
            h('div', { className: 'ps-unattributed' }, unattributed.map(function (tool, index) {
              var used = lastUsedParts(tool.lastUsedAt)
              return h('div', { className: 'ps-unattributedrow', key: tool.name || index },
                h('code', { title: tool.description || tool.name }, tool.name || '未命名工具'),
                h('span', { className: 'ps-unattributedmeta' }, tool.deferred === true ? '按需加载' : '常驻'),
                tool.schemaMeasured === false ? h('span', { className: 'ps-unattributedmeta', title: '该工具参数结构含循环引用或特殊类型，仅估算工具名称与简介体积' }, '参数未计入') : null,
                h('span', { className: 'ps-unattributedmeta' }, formatTokens(tool.estimatedTokens)),
                h('span', { className: 'ps-unattributedmeta' }, tool.used30d === null || typeof tool.used30d === 'undefined' ? windowLabel(summary) + '用量未知' : windowLabel(summary) + ' ' + formatNumber(tool.used30d) + ' 次'),
                used ? h('span', { className: 'ps-unattributedmeta', title: used.full }, '上次 ' + used.relative) : null)
            })))) : null)
    }

    // ===== 休眠减负视图：实时「减负前 → 减负后」省 Token 进度条 + 勾选清单 =====
    function SlimRow(plugin, options) {
      var summary = options.summary
      var selected = options.selection[plugin.entryId] === true
      var name = plugin.name || plugin.entryId
      var skillCount = pluginSkillCount(plugin)
      var skillTokens = pluginSkillTokens(plugin)
      var rowTokens = number(plugin.alwaysLoadedTokens) + skillTokens
      var rowShare = options.maxTokens > 0 ? Math.round((rowTokens / options.maxTokens) * 1000) / 10 : 0
      return h('article', { className: 'ps-slimrow' + (selected ? ' is-selected' : '') },
        h('label', { className: 'ps-slimrow-check' },
          h('input', {
            type: 'checkbox', checked: selected,
            onChange: function () { options.onToggle(plugin.entryId) },
            'aria-label': '选择休眠 ' + name,
            disabled: plugin.canToggle === false,
          })),
        h('div', { className: 'ps-slimrow-main' },
          h('div', { className: 'ps-plugin-topline' },
            h('h3', { className: 'ps-plugin-name' }, name),
            statusBadge(plugin),
            OriginBadge(plugin),
            plugin.version ? h('span', { className: 'ps-version' }, 'v' + plugin.version) : null),
          h('p', { className: 'ps-description' }, plugin.description || '这个插件没有填写简介。'),
          h('div', { className: 'ps-metrics' },
            h('span', null, formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具'),
            h('span', null, formatTokens(plugin.alwaysLoadedTokens) + '/轮'),
            skillCount > 0 ? h('span', null, formatNumber(skillCount) + ' 个 Skills / ' + formatTokens(skillTokens) + '/轮') : null,
            h('span', null, usageText(plugin, summary))),
          h('div', {
            className: 'ps-slimmicro', role: 'img',
            'aria-label': '体积占比 ' + rowShare + '%（工具 ' + formatTokens(number(plugin.alwaysLoadedTokens)) + ' + Skills ' + formatTokens(skillTokens) + '）',
          }, h('span', { className: 'ps-slimmicro-fill', style: { width: rowShare + '%' } }))),
        h('div', { className: 'ps-slimrow-actions' },
          RepoLink(plugin.repoUrl, name),
          plugin.scanIncomplete === true && plugin.status !== 'sleeping' && plugin.status !== 'unloaded' && plugin.protected !== true && typeof options.onDeepScan === 'function'
            ? h('button', {
              type: 'button', className: 'ps-btn ps-btn-quiet',
              onClick: function () { options.onDeepScan(plugin) },
              disabled: options.loading === true || Boolean(options.busy),
              title: scanReasonText(plugin, summary),
            }, options.busy === 'deep-scan:' + plugin.entryId ? '深度扫描中…' : (plugin.scanMode === 'deep' ? '重试扫描' : '深度扫描')) : null,
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet', onClick: function () { options.onOpenDetail(plugin.entryId) },
            'aria-label': '查看 ' + name + ' 的详情',
          }, '详情')))
    }

    function SlimView(options) {
      var summary = options.summary
      var selection = options.selection
      var busy = options.busy
      var plugins = options.plugins
      var totalSkillTokens = options.totalSkillTokens
      var beforeTokens = number(summary.alwaysLoadedTokens) + totalSkillTokens
      var maxRowTokens = plugins.reduce(function (max, plugin) {
        var value = number(plugin.alwaysLoadedTokens) + pluginSkillTokens(plugin)
        return value > max ? value : max
      }, 0)
      var chosen = plugins.filter(function (plugin) { return selection[plugin.entryId] === true })
      var chosenBundleActiveSiblings = bundleActiveSiblingPeersFor(chosen, options.allPlugins)
      var chosenBundleExtras = chosenBundleActiveSiblings.filter(isBundleSleepablePeer)
      var includeSiblings = options.includeSiblings === true
      var confirmCount = chosen.length + (includeSiblings ? chosenBundleExtras.length : 0)
      // 与后端全局总账同口径：共享工具按 name 去重，且仍被未选中启用插件提供的工具不算省下（24 → 0，而非 48）。
      // SlimView 只拿到 slimCandidates，必须把 report.plugins 全量传进来才能看见 protected/active 等剩余提供者。
      var savings = computeSelectionSavings(chosen, beforeTokens, options.allPlugins)
      var savedTools = savings.savedTools
      var savedTokens = savings.savedTokens
      var savedSkillTokens = savings.savedSkillTokens
      var savedTotal = savings.savedTotal
      var afterTokens = savings.afterTokens
      var savedPercent = savings.savedPercent
      var confirmOpen = options.confirmOpen === true
      var label = windowLabel(summary)
      var groups = [
        { id: 'idle-heavy', label: '吃灰插件', hint: label + '明确 0 次调用，休眠它们最安全。' },
        { id: 'active-heavy', label: '常用但占上下文', hint: '仍在使用，但常驻体积可观；可按需挑选休眠。' },
        { id: 'heavy-unknown', label: '用量未知', hint: '数据没读全，轻装不会替你判断，请人工确认。' },
      ]
      return h('section', { className: 'ps-view ps-view-slim', id: 'ps-viewpanel', role: 'tabpanel', 'aria-labelledby': 'ps-viewtab-slim' },
        h('div', { className: 'ps-viewhead' },
          h('div', null,
            h('h2', { className: 'ps-viewtitle' }, '休眠减负'),
            h('p', { className: 'ps-viewnote' }, '勾一项就能实时看到「减负前 → 减负后」的省 Token 进度；确认后写入配置，随时可一键撤销。')),
          h('button', { type: 'button', className: 'ps-backlink', onClick: options.onBack }, glyph('back', 13), '返回总览')),
        h('div', { className: 'ps-slimbar' },
          h('div', { className: 'ps-slimbar-head' },
            h('span', { className: 'ps-slimbar-title' }, '减负前 → 减负后（每轮上下文）'),
            h('span', { className: 'ps-slimbar-figure' },
              h('b', null, formatTokens(beforeTokens)), ' → ', h('b', null, formatTokens(afterTokens)),
              ' · 省 ', h('b', null, formatTokens(savedTotal)), '（', h('b', null, savedPercent + '%'), '）')),
          h('div', {
            className: 'ps-slimbar-track', role: 'img',
            'aria-label': '已选 ' + chosen.length + ' 个插件，预计省下约 ' + formatNumber(savedTokens) + ' tokens（' + formatNumber(savedPercent) + '%）',
          }, h('span', { className: 'ps-slimbar-fill', style: { width: savedPercent + '%' } })),
          h('div', { className: 'ps-slimbarmeta' },
            h('span', null, '常驻工具 ', h('b', null, formatNumber(savedTools)), ' 个 / ', h('b', null, formatTokens(savedTokens))),
            h('span', null, 'Skills 提示词 ', h('b', null, formatTokens(savedSkillTokens))),
            h('span', null, '已选 ', h('b', null, formatNumber(chosen.length)), ' / ', formatNumber(plugins.length), ' 个'))),
        h('div', { className: 'ps-slimactions' },
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-primary',
            onClick: options.onRequestConfirm,
            disabled: Boolean(busy) || options.loading === true || chosen.length === 0 || summary.patchWritable === false,
            title: disabledReason(busy, summary.patchWritable) || (chosen.length === 0 ? '请先勾选至少 1 个需要休眠的插件' : '只休眠当前勾选的插件；写入前自动备份，写完可一键撤销；' + HOT_RELOAD_SHORT_NOTE),
          }, '休眠所选（' + formatNumber(chosen.length) + '）'),
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet', onClick: options.onSelectAll,
            disabled: Boolean(busy) || plugins.length === 0,
          }, '全选'),
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet', onClick: options.onClear,
            disabled: Boolean(busy) || chosen.length === 0,
          }, '清空勾选')),
        confirmOpen ? h('div', { className: 'ps-confirm ps-slimconfirm', role: 'group', 'aria-labelledby': 'ps-slimconfirm-title' },
          h('p', { className: 'ps-confirm-title', id: 'ps-slimconfirm-title' }, '确认休眠 ' + formatNumber(confirmCount) + ' 个插件'),
          h('p', null, '休眠只是暂时停用，不会卸载插件；写入前自动备份，随后可在顶栏「撤销」一键回退。'),
          h('p', null, HOT_RELOAD_EXPECTATION),
          h('div', { className: 'ps-confirmlist' }, chosen.map(function (plugin) {
            var name = plugin.name || plugin.entryId
            return h('div', { className: 'ps-confirmitem', key: plugin.entryId },
              h('span', null, name + ' · ' + formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具' + (pluginSkillCount(plugin) > 0 ? ' · ' + formatNumber(pluginSkillCount(plugin)) + ' 个 Skills' : '')))
          })),
          chosenBundleActiveSiblings.length > 0 ? h('div', { className: 'ps-bundleconfirm', 'data-bundle-confirm': 'true' },
            h('p', null, '同包另有 ' + formatNumber(chosenBundleActiveSiblings.length) + ' 个组件在运行：' + chosenBundleActiveSiblings.map(bundlePeerLabel).join('、') + '。轻装默认只休眠你勾选的主行' + (chosenBundleExtras.length > 0 ? '；若要让同包一起停，勾选下方选项（默认不勾）。' : '；这些同包组件当前不可由轻装休眠。')),
            chosenBundleExtras.length > 0 ? h('label', { className: 'ps-bundleopt' },
              h('input', {
                type: 'checkbox', checked: includeSiblings,
                onChange: function (event) { if (typeof options.onToggleIncludeSiblings === 'function') options.onToggleIncludeSiblings(event && event.target ? event.target.checked === true : false) },
                disabled: Boolean(busy) || options.loading === true,
                'aria-label': '一并休眠同包其余 ' + formatNumber(chosenBundleExtras.length) + ' 个可休眠组件',
              }),
              ' 一并休眠同包其余 ' + formatNumber(chosenBundleExtras.length) + ' 个可休眠组件') : null) : null,
          h('div', { className: 'ps-confirmactions' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-primary', onClick: options.onConfirmSleep,
              disabled: Boolean(busy) || options.loading === true || chosen.length === 0 || summary.patchWritable === false,
              title: disabledReason(busy, summary.patchWritable) || (chosen.length === 0 ? '请先勾选至少 1 个插件' : '确认将所选插件写入休眠配置；' + HOT_RELOAD_SHORT_NOTE),
            }, busy === 'sleep-idle' ? '正在休眠…' : '确认休眠 ' + formatNumber(confirmCount) + ' 个插件'),
            h('button', { type: 'button', className: 'ps-btn', onClick: options.onCancelConfirm, disabled: Boolean(busy) }, '取消'))) : null,
        groups.map(function (group) {
          var rows = plugins.filter(function (plugin) { return plugin.status === group.id })
          if (!rows.length) return null
          return h('section', { className: 'ps-slimgroup', key: 'slim-' + group.id },
            h('div', { className: 'ps-slimgrouphead' },
              h('h3', { className: 'ps-sectiontitle' }, group.label + '（' + formatNumber(rows.length) + '）'),
              h('p', { className: 'ps-sectionnote' }, group.hint)),
            h('div', { className: 'ps-slimrows' }, rows.map(function (plugin) {
              return SlimRow(plugin, {
                summary: summary, selection: selection, busy: busy, maxTokens: maxRowTokens,
                onToggle: options.onToggle, onOpenDetail: options.onOpenDetail,
                onDeepScan: options.onDeepScan, loading: options.loading,
              })
            })))
        }),
        plugins.length === 0 ? h('div', { style: { marginTop: '10px' } }, EmptyState({
          variant: 'none',
          title: '当前没有可减负的插件',
          text: '没有检测到吃灰、常驻体积偏大或用量未知的插件。装好新插件后点「重新体检」就能看到。',
        })) : null)
    }

    // ===== 功能重合视图：主将卡 vs 重叠项卡 多栏并排对比 =====
    function OverlapMemberCard(member, label, options) {
      var verdict = OVERLAP_VERDICTS[member.verdict] || OVERLAP_VERDICTS.review
      var errorRate = member && typeof member.toolErrorRate === 'number' && isFinite(member.toolErrorRate) ? member.toolErrorRate : null
      var alert = errorRate !== null && errorRate >= 0.2
      var skillCount = number(member.skillCount)
      var skillTokens = number(member.skillTokens)
      var pluginById = options && options.pluginById ? options.pluginById : {}
      var matchedPlugin = member && member.entryId ? pluginById[member.entryId] : null
      var resolvedRepoUrl = (member && member.repoUrl) || (matchedPlugin && matchedPlugin.repoUrl) || null
      var canOpenDetail = Boolean(matchedPlugin) && member.unattributed !== true
      var name = member.name || member.entryId || '未命名插件'
      return h('div', { className: 'ps-ovlmember' + (member.isPrimary === true ? ' ps-ovlmember-primary' : '') },
        h('div', { className: 'ps-ovlmemberhead' },
          member.isPrimary === true ? h('span', { className: 'ps-ovlprimary' }, '主将') : null,
          h('span', { className: 'ps-ovlname' }, name),
          OriginBadge(member),
          member.protected === true ? h('span', { className: 'ps-corelock', title: 'DSH 核心组件，锁定不可休眠' }, '核心锁定') : null),
        h('dl', { className: 'ps-ovlmetrics' },
          h('div', { className: 'ps-ovlmetric' }, h('dt', null, label), h('dd', null, overlapMemberUsage(member, label))),
          h('div', { className: 'ps-ovlmetric' }, h('dt', null, '常驻 Token'), h('dd', null, overlapMemberTokens(member))),
          h('div', { className: 'ps-ovlmetric' }, h('dt', null, 'Skills'), h('dd', null, skillCount > 0 ? formatNumber(skillCount) + ' 个 / ' + formatTokens(skillTokens) : '无')),
          h('div', { className: 'ps-ovlmetric' + (alert ? ' ps-ovlmetric-alert' : '') }, h('dt', null, '报错率'), h('dd', null, overlapMemberErrorRate(member)))),
        h('div', { className: 'ps-ovlfoot' },
          h('span', { className: 'ps-ovlverdict ps-ovlverdict-' + verdict.tone, title: verdict.hint }, verdict.label),
          member.pendingSleep === true ? h('span', { className: 'ps-ovlpending', title: '该插件已配置休眠，重启 DSH 后生效' }, '已设休眠，重启后解除冲突') : null),
        h('div', { className: 'ps-ovlmemberactions' },
          RepoLink(resolvedRepoUrl, name),
          canOpenDetail ? h('button', {
            type: 'button', className: 'ps-btn-inline', onClick: function () { options.onOpenDetail(member.entryId) },
            'aria-label': '查看 ' + name + ' 的详情',
          }, '详情') : null))
    }

    function OverlapCompareCard(group, options) {
      var kind = OVERLAP_KINDS[group.kind] || { label: '功能重合', tone: 'info', hint: '功能层面存在重合。' }
      var label = windowLabel(options.summary || {})
      var members = overlapGroupMembers(group).slice()
      members.sort(function (left, right) {
        if (left.isPrimary === right.isPrimary) return 0
        return left.isPrimary === true ? -1 : 1
      })
      var primary = members.filter(function (member) { return member && member.isPrimary === true })
      var others = members.filter(function (member) { return !(member && member.isPrimary === true) })
      var redundantIds = overlapRedundantIds(group)
      var groupId = String(group.id || 'group')
      var confirmOpen = String(options.confirmGroupId || '') !== '' && String(options.confirmGroupId || '') === groupId
      var selection = options.selection || {}
      var chosen = redundantIds.filter(function (entryId) { return selection[entryId] === true })
      var nameById = {}
      members.forEach(function (member) { if (member && member.entryId) nameById[member.entryId] = member.name || member.entryId })
      var features = Array.isArray(group.matchedFeatures) ? group.matchedFeatures : []
      var native = group.nativeTarget && typeof group.nativeTarget === 'object' ? group.nativeTarget : null
      var busy = options.busy
      var maxTokens = members.reduce(function (max, member) {
        var value = number(member.alwaysLoadedTokens) + number(member.skillTokens)
        return value > max ? value : max
      }, 0)
      var virtualPrimaryLabel = !primary.length && typeof group.primaryLabel === 'string' && group.primaryLabel ? group.primaryLabel : ''
      var isHighlighted = String(options.highlightGroupId || '') !== '' && String(options.highlightGroupId || '') === groupId
      return h('article', {
        className: 'ps-ovlgroup ps-ovlgroup-' + kind.tone + (isHighlighted ? ' ps-ovlgroup-highlight' : ''),
        id: 'ps-ovlgroup-' + groupId,
        key: groupId,
      },
        h('div', { className: 'ps-ovlhead' },
          h('span', { className: 'ps-ovlkind ps-ovlkind-' + kind.tone, title: kind.hint }, kind.label),
          h('h3', { className: 'ps-ovltitle' }, group.title || kind.label),
          group.summary ? h('p', { className: 'ps-ovlsummary' }, group.summary) : null,
          features.length ? h('div', { className: 'ps-ovlfeatures' }, features.slice(0, 6).map(function (feature, index) {
            return h('span', { className: 'ps-ovlfeature', key: 'f-' + index }, String(feature))
          })) : null,
          native ? (native.enabledInHost === true
            ? h('div', { className: 'ps-ovlnative ps-ovlnative-on' }, glyph('check', 13),
              virtualPrimaryLabel ? h('span', { className: 'ps-ovlprimary' }, '主将') : null,
              h('span', { className: 'ps-ovlnative-label' }, '原生能力当前已开启'),
              h('span', null, ' · ' + (virtualPrimaryLabel || native.label || '')))
            : h('div', { className: 'ps-ovlnative ps-ovlnative-off' }, glyph('shield', 13),
              h('span', { className: 'ps-ovlnative-label' }, 'DSH 已内置，但当前未开启'),
              h('span', null, ' · ' + (native.label || '') + (native.note ? ' · ' + native.note : '')))) : null,
          group.keepWhen ? h('p', { className: 'ps-ovlkeep' }, h('strong', null, '保留场景：'), group.keepWhen) : null,
          redundantIds.length === 0 && others.length > 0
            ? h('p', { className: 'ps-ovlkeep ps-ovl-nosleep' },
              h('strong', null, '无需休眠：'),
              '来源（官方/社区/本地）不等于能力不重合；核心锁定、高频使用或需人工核对的成员不会被建议休眠，本组仅作对照提示。')
            : null,
          redundantIds.length > 0 && primary.length > 0 && primary[0].official === true && others.some(function (member) { return member && member.verdict === 'official-preferred' })
            ? h('p', { className: 'ps-ovlkeep ps-ovl-nosleep' },
              h('strong', null, '官方优先：'),
              '本组优先保留官方组件；非官方重叠项即使近期有调用，也会作为建议休眠候选，需你确认后才会写入休眠。')
            : null),
        h('div', { className: 'ps-ovlcompare' },
          h('div', { className: 'ps-ovlcompare-col' },
            h('div', { className: 'ps-ovlcompare-head ps-ovlcompare-head-primary' }, '主将（建议保留）'),
            primary.length
              ? primary.map(function (member) { return OverlapMemberCard(member, label, options) })
              : h('div', { className: 'ps-drawerhost-empty' }, native ? (virtualPrimaryLabel || native.label || 'DSH 原生能力') : '本组暂无明确主将，请按成员证据人工核对'),
            native ? h('div', { className: 'ps-ovlbar' },
              h('span', null, '原生能力 Token 对比'),
              h('span', { className: 'ps-tokenbar' }, h('span', { className: 'ps-tokenbar-fill ps-tokenbar-fill-alt', style: { width: '100%' } })),
              h('span', { className: 'ps-ovlmetricmeta' }, native.enabledInHost === true ? '已开启 · 0 插件常驻税' : '未开启 · 0 插件常驻税')) : null),
          h('div', { className: 'ps-ovlcompare-col' },
            h('div', { className: 'ps-ovlcompare-head', title: '来源不代表能力不重合；只有可管理、未锁定且证据支持休眠的成员才会被建议休眠' },
              redundantIds.length > 0 ? '其余成员（含可休眠 ' + formatNumber(redundantIds.length) + ' 个）' : '其余成员（仅提示）'),
            others.length
              ? others.map(function (member) { return OverlapMemberCard(member, label, options) })
              : h('div', { className: 'ps-drawerhost-empty' }, '本组没有其他成员'),
            h('div', { className: 'ps-ovlbar' },
              h('span', null, '成员 Token 占比对比（工具 + Skills）'),
              h('div', { className: 'ps-ovlbars' }, members.map(function (member, index) {
                var memberToolTokens = number(member && member.alwaysLoadedTokens)
                var memberSkillTokens = number(member && member.skillTokens)
                var memberTotal = memberToolTokens + memberSkillTokens
                var memberWidth = maxTokens > 0 ? Math.round((memberTotal / maxTokens) * 1000) / 10 : 0
                var isPrimaryMember = Boolean(member && member.isPrimary === true)
                return h('div', {
                  className: 'ps-ovlbarrow' + (isPrimaryMember ? ' ps-ovlbarrow-primary' : ''),
                  key: member && member.entryId ? member.entryId : 'member-' + index,
                },
                  h('div', { className: 'ps-ovlbarrow-head' },
                    h('span', { className: 'ps-ovlbarrow-name' }, ((member && member.name) || (member && member.entryId) || '未命名') + (isPrimaryMember ? ' · 主将' : '')),
                    h('span', { className: 'ps-ovlbarrow-meta' }, formatTokens(memberTotal) + '（工具 ' + formatTokens(memberToolTokens) + ' + Skills ' + formatTokens(memberSkillTokens) + '）')),
                  h('div', { className: 'ps-ovlbarrow-track' }, h('span', {
                    className: 'ps-ovlbarrow-fill' + (isPrimaryMember ? ' ps-ovlbarrow-fill-primary' : ''),
                    style: { width: memberWidth + '%' },
                  })))
              }))))),
        h('div', { className: 'ps-ovlactions' },
          redundantIds.length > 0 ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-primary',
            onClick: function () { options.onOpenConfirm(group) },
            disabled: Boolean(busy) || options.loading === true || (options.summary && options.summary.patchWritable === false),
            title: disabledReason(busy, options.summary && options.summary.patchWritable) || '保留主将，把组内其余可管理插件设为休眠；默认不勾选，可逐项勾选确认，确认后写入并支持一键撤销；' + HOT_RELOAD_SHORT_NOTE,
          }, '留主将，休眠其余 ' + formatNumber(redundantIds.length) + ' 个') : null,
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-quiet', onClick: function () { options.onDismiss(group) },
            disabled: Boolean(busy),
            title: '把这组提示在本机静默；随时可以在「功能重合」页顶部恢复显示',
          }, '忽略此组提示'),
          group.reducibleTokens > 0 ? h('span', { className: 'ps-scanage' },
            '预计可省 ' + formatTokens(group.reducibleTokens) + '/轮' +
            (number(group.reducibleTools) > 0 || number(group.reducibleSkillTokens) > 0
              ? '（' + [
                number(group.reducibleTools) > 0 ? '工具 ' + formatNumber(group.reducibleTools) + ' 个' : '',
                number(group.reducibleSkillTokens) > 0 ? 'Skills ' + formatTokens(group.reducibleSkillTokens) : '',
              ].filter(Boolean).join(' + ') + '）'
              : '')) : null),
        confirmOpen ? h('div', { className: 'ps-ovlconfirm', role: 'group', 'aria-labelledby': 'ps-ovlconfirm-' + groupId },
          h('p', { className: 'ps-ovlconfirmtitle', id: 'ps-ovlconfirm-' + groupId }, '确认：保留主将，休眠其余 ' + formatNumber(redundantIds.length) + ' 个插件'),
          h('p', { className: 'ps-ovlconfirmhint' }, '默认不勾选，请逐项确认后才会写入；休眠只是暂时停用，不会卸载插件；写入前自动备份，随后可在顶栏「撤销」一键回退。' + HOT_RELOAD_EXPECTATION),
          h('div', { className: 'ps-ovlconfirmlist' }, redundantIds.map(function (entryId) {
            return h('label', { className: 'ps-ovlconfirmitem', key: entryId },
              h('input', {
                type: 'checkbox', checked: selection[entryId] === true,
                onChange: function () { options.onToggleSelection(entryId) },
                'aria-label': '选择休眠 ' + (nameById[entryId] || entryId),
              }),
              h('span', null, nameById[entryId] || entryId))
          })),
          h('div', { className: 'ps-ovlconfirmactions' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-primary', onClick: function () { options.onConfirm(group, chosen) },
              disabled: Boolean(busy) || options.loading === true || chosen.length === 0 || (options.summary && options.summary.patchWritable === false),
              title: disabledReason(busy, options.summary && options.summary.patchWritable) || (chosen.length === 0 ? '请至少选择 1 个插件' : '确认将所选重叠插件写入休眠配置；' + HOT_RELOAD_SHORT_NOTE),
            }, busy === 'sleep-idle' ? '正在休眠…' : chosen.length ? '确认休眠 ' + formatNumber(chosen.length) + ' 个已选插件' : '请至少选择 1 个插件'),
            h('button', { type: 'button', className: 'ps-btn', onClick: options.onCancelConfirm, disabled: Boolean(busy) }, '取消'))) : null)
    }

    function OverlapsView(options) {
      var groups = Array.isArray(options.groups) ? options.groups : []
      var dismissedCount = number(options.dismissedCount)
      var busy = options.busy
      var scannedCount = number(options.scannedCount)
      var dismissedBar = dismissedCount > 0 ? h('div', { className: 'ps-ovldismissed' },
        h('span', null, '已忽略 ' + formatNumber(dismissedCount) + ' 组提示'),
        h('button', { type: 'button', className: 'ps-btn-inline', onClick: options.onRestoreAll, disabled: Boolean(busy), title: '恢复所有被忽略的分组提示' }, '恢复显示')) : null
      return h('section', { className: 'ps-view ps-view-overlaps', id: 'ps-viewpanel', role: 'tabpanel', 'aria-labelledby': 'ps-viewtab-overlaps' },
        h('div', { className: 'ps-viewhead' },
          h('div', null,
            h('h2', { className: 'ps-viewtitle' }, '功能重合'),
            h('p', { className: 'ps-viewnote' }, '左右并排对照「谁该留、谁该退」，每一格都给出可核验的 Token 与用量数字，绝不只给结论。')),
          h('button', { type: 'button', className: 'ps-backlink', onClick: options.onBack }, glyph('back', 13), '返回总览')),
        dismissedBar,
        groups.length
          ? h('div', { className: 'ps-ovlboard' }, groups.map(function (group) { return OverlapCompareCard(group, options) }))
          : h('div', { className: 'ps-ovlboard' },
            h('div', { className: 'ps-ovlempty ps-cleanstate' },
              h('strong', null, dismissedCount > 0 ? '当前没有待处理的功能重合' : '干净：没有发现功能撞车'),
              h('p', null, dismissedCount > 0
                ? '你忽略过的分组已在本机静默，随时可以点上方「恢复显示」找回。'
                : '已扫描 ' + formatNumber(scannedCount) + ' 个插件（含 Tools + Skills）与 DeepSeek-V4.1-Flash 原生能力，未发现功能撞车。轻装只按功能介绍与工具语义比对，不会因为名字相似就下结论。'))))
    }

    function CompatItem(plugin, options) {
      var name = plugin.name || plugin.entryId
      var summary = options.summary
      var busy = options.busy
      var dismissed = options.dismissed === true
      var loading = options.loading === true
      var dependents = Array.isArray(plugin.dependents) ? plugin.dependents : []
      var allDependentNames = dependents.map(function (dependent) { return dependent && (dependent.name || dependent.entryId) || '未命名插件' }).join('、')
      return h('article', { className: 'ps-compatitem' },
        h('div', { className: 'ps-compatitem-head' },
          h('h3', { className: 'ps-plugin-name' }, name),
          statusBadge(plugin),
          OriginBadge(plugin),
          CompatBadge(plugin, summary && summary.runtimeVersion),
          FrictionBadge(plugin),
          plugin.version ? h('span', { className: 'ps-version' }, 'v' + plugin.version) : null),
        h('p', { className: 'ps-description' }, plugin.description || '这个插件没有填写简介。'),
        h('div', { className: 'ps-plugin-meta' },
          plugin.compat && plugin.compat.reason ? h('span', { className: 'ps-metaitem' }, plugin.compat.reason) : null,
          EraTags(plugin)),
        dismissed ? h('button', {
          type: 'button', className: 'ps-dismissed-badge', onClick: options.onRestore,
          title: '这条问题已被「先忽略」静默：点击可恢复提醒',
        }, '已先忽略 · 点击恢复') : CompatDiagnosis(plugin, {
          canDirectUpgrade: Boolean(summary) && summary.canDirectUpgrade === true,
          upgradeBusy: busy === 'upgrade:' + plugin.entryId,
          checkingUpdate: busy === 'check-update:' + plugin.entryId,
          busy: busy,
          loading: options.loading === true,
          copiedCommand: options.copiedCommand,
          runtimeVersion: summary && typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion : '',
          onCopyCommand: options.onCopyCommand,
          onUpgrade: options.onUpgrade,
          onCheckUpdate: options.onCheckUpdate,
          onDismiss: options.onDismiss,
          upgradeNotice: options.upgradeNotices ? options.upgradeNotices[plugin.entryId] : null,
        }),
        h('div', { className: 'ps-compatitem-actions' },
          RepoLink(plugin.repoUrl, name),
          plugin.canToggle !== false && plugin.configuredEnabled !== false && typeof options.onSleep === 'function' ? h('button', {
            type: 'button', className: 'ps-btn-inline', onClick: function () { options.onSleep(plugin) },
            disabled: loading || Boolean(busy) || disabledReason(busy, summary && summary.patchWritable !== false) !== '',
            title: disabledReason(busy, summary && summary.patchWritable !== false) || (plugin.compat && (plugin.compat.status === 'bundle-skipped' || plugin.compat.status === 'row-denied')
              ? '仅写入休眠配置以静默告警，不会改变 DSH 门禁判定；' + HOT_RELOAD_SHORT_NOTE
              : '立即把该插件写入休眠配置，解除兼容告警；' + HOT_RELOAD_SHORT_NOTE),
          }, busy === 'toggle:' + plugin.entryId ? '正在写入休眠配置…' : '休眠此插件') : null,
          busy === 'toggle:' + plugin.entryId ? h('span', { className: 'ps-busy-inline-hint', role: 'status' }, '正在等待 DSH 热重载，其他按钮暂锁数秒…') : null,
          plugin.configuredEnabled === false && plugin.pendingRestart === true
            ? h('span', { className: 'ps-pendingnote' }, '已配置休眠 · 重启后静默') : null,
          h('button', {
            type: 'button', className: 'ps-btn-inline', onClick: function () { options.onOpenDetail(plugin.entryId) },
            'aria-label': '查看 ' + name + ' 的详情',
          }, '详情')),
        options.sleepConfirm === true ? h('div', { className: 'ps-confirm', role: 'group', 'aria-label': '确认休眠 ' + name },
          h('p', { className: 'ps-confirm-title' }, '确认休眠 ' + name),
          h('p', null, HOT_RELOAD_EXPECTATION),
          dependents.length > 0 ? h('p', null, '受影响的已启用依赖插件：' + allDependentNames) : null,
          plugin.hasClientPanel === true ? h('p', null, '该插件包含界面面板，休眠后侧栏/页面入口将同步停用，可随时唤醒恢复。') : null,
          h('p', null, '休眠期间该插件工具不可用，依赖它的插件或技能可能暂时无法运行；可随时唤醒恢复。'),
          h('div', { className: 'ps-confirmactions' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-primary ps-btn-small',
              onClick: function () { options.onConfirmSleep(plugin) },
              disabled: loading || Boolean(busy) || (summary && summary.patchWritable === false),
              title: actionLockReason(busy, loading) || (summary && summary.patchWritable === false ? '补丁文件当前不可写' : '确认写入休眠配置；' + HOT_RELOAD_SHORT_NOTE),
            }, busy === 'toggle:' + plugin.entryId ? '正在休眠…' : '确认休眠'),
            h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: options.onCancelSleepConfirm, disabled: Boolean(busy) }, '取消'))) : null)
    }

    function CompatView(options) {
      var summary = options.summary
      var plugins = options.plugins
      var busy = options.busy
      var loading = options.loading === true
      var dismissedPlugins = options.dismissedPlugins || []
      var runtimeVersion = typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion.trim() : ''
      return h('section', { className: 'ps-view ps-view-compat', id: 'ps-viewpanel', role: 'tabpanel', 'aria-labelledby': 'ps-viewtab-compat' },
        h('div', { className: 'ps-viewhead' },
          h('div', null,
            h('h2', { className: 'ps-viewtitle' }, '兼容排查'),
            h('p', { className: 'ps-viewnote' }, '按严重度分组给出「为什么坏 + 怎么修」：查询适配新版 → 一键升级，或提一个写好的中英对照 Issue。'),
            h('p', { className: 'ps-viewnote' }, HOT_RELOAD_EXPECTATION)),
          h('button', { type: 'button', className: 'ps-backlink', onClick: options.onBack }, glyph('back', 13), '返回总览')),
        h('div', { className: 'ps-compatbar' },
          h('span', { className: 'ps-scanage' }, '运行时 ' + (runtimeVersion || '未知')),
          options.freshness ? h('span', { className: 'ps-scanage' }, options.freshness) : null,
          h('span', null, '待排查 ' + formatNumber(options.issueCount) + ' 个'),
          h('span', null, '已忽略 ' + formatNumber(dismissedPlugins.length) + ' 个'),
          // 批量静默出口：3 层工作台重构时误删，这里补回，绝不让用户只能一个一个「先忽略」。
          options.canDismissAll ? h('button', {
            type: 'button', className: 'ps-btn-inline', onClick: options.onDismissAll, disabled: Boolean(busy),
            title: '把当前所有待排查项在本机静默；随时可以在本页底部的「已先忽略」抽屉里恢复',
          }, '全部先忽略') : null),
        COMPAT_VIEW_GROUPS.map(function (group) {
          var rows = plugins.filter(function (plugin) {
            var status = plugin.compat && typeof plugin.compat.status === 'string' ? plugin.compat.status : ''
            if (group.highFriction === true) {
              if (plugin.highFriction !== true) return false
              // 已归入其它兼容分组的插件不重复列卡片。
              return !COMPAT_VIEW_GROUPS.some(function (other) {
                return other.highFriction !== true && other.statuses.indexOf(status) !== -1
              })
            }
            return group.statuses.indexOf(status) !== -1
          })
          if (!rows.length) return null
          var groupDismissed = rows.filter(function (plugin) { return options.isDismissed(plugin) }).length
          var groupActive = rows.length - groupDismissed
          var groupCountLabel = groupDismissed > 0
            ? '待排查 ' + formatNumber(groupActive) + ' · 已忽略 ' + formatNumber(groupDismissed)
            : formatNumber(groupActive)
          return h('section', { className: 'ps-compatgroup', key: 'compat-' + group.id },
            h('div', { className: 'ps-compatgroup-head' },
              h('span', { className: 'ps-ovlkind ps-ovlkind-' + group.tone }, group.label),
              h('span', { className: 'ps-count' }, groupCountLabel)),
            h('div', { className: 'ps-compatitems' }, rows.map(function (plugin) {
              return CompatItem(plugin, {
                summary: summary, busy: busy,
                loading: loading,
                dismissed: options.isDismissed(plugin),
                onDismiss: function () { options.onDismiss(plugin) },
                onRestore: function () { options.onRestore(plugin) },
                onCopyCommand: options.onCopyCommand,
                copiedCommand: options.copiedCommand,
                onUpgrade: options.onUpgrade,
                onCheckUpdate: options.onCheckUpdate,
                upgradeNotices: options.upgradeNotices,
                onSleep: options.onSleep,
                sleepConfirm: options.sleepConfirm === plugin.entryId,
                onConfirmSleep: options.onConfirmSleep,
                onCancelSleepConfirm: options.onCancelSleepConfirm,
                onOpenDetail: options.onOpenDetail,
              })
            })))
        }),
        plugins.length === 0 ? h('div', { style: { marginTop: '10px' } }, EmptyState({
          variant: 'none',
          title: '没有需要排查的插件',
          text: '当前所有插件都通过了 DSH 兼容门禁判定，没有门禁跳过、加载未激活或正式版风险项。',
        })) : null,
        dismissedPlugins.length > 0 ? DismissedDrawer({
          plugins: dismissedPlugins,
          open: options.dismissedDrawerOpen === true,
          onToggleOpen: options.onToggleDismissedDrawer,
          onRestore: options.onRestore,
          onRestoreAll: options.onRestoreAll,
        }) : null)
    }

    function AllPluginsView(options) {
      var summary = options.summary
      var busy = options.busy
      var loading = options.loading
      var allVisible = Array.isArray(options.visible) ? options.visible : []
      var originFilter = typeof options.originFilter === 'string' ? options.originFilter : 'all'
      // 搜索命中的受保护组件也计入来源分面（它们不在可管理清单里，但页面上已以匹配结果展示）。
      // 分面计数必须使用不随当前来源筛选变化的受保护命中集（A-02），否则切来源时数字会漂移。
      var protectedSearchMatches = Array.isArray(options.protectedSearchMatches) ? options.protectedSearchMatches : []
      var protectedSearchMatchesAll = Array.isArray(options.protectedSearchMatchesAll) ? options.protectedSearchMatchesAll : protectedSearchMatches
      var originCounts = { all: allVisible.length + protectedSearchMatchesAll.length, official: 0, community: 0, local: 0 }
      allVisible.forEach(function (plugin) { originCounts[resolvePluginOrigin(plugin)] += 1 })
      protectedSearchMatchesAll.forEach(function (plugin) { originCounts[resolvePluginOrigin(plugin)] += 1 })
      // 用户保护插件只在受保护区渲染一次；主清单与标题计数绝不重复包含它们（红队 P1-4）。
      function inProtectedSection(plugin) { return plugin.userProtected === true || plugin.status === 'user-protected' }
      var allManageableVisible = allVisible.filter(function (plugin) { return !inProtectedSection(plugin) })
      var visible = originFilter === 'all' ? allManageableVisible : allManageableVisible.filter(function (plugin) { return resolvePluginOrigin(plugin) === originFilter })
      // ===== 任务单 22 · 排序只作用于主清单（受保护区 / 核心折叠详情顺序一律不动）=====
      var sort = normalizeAllSort(options.sort)
      var sortOption = ALL_SORT_OPTIONS.filter(function (item) { return item.id === sort })[0] || ALL_SORT_OPTIONS[0]
      var sortedVisible = sortPluginsByAllSort(visible, sort)
      // 受保护区同样受来源 / 搜索 / 状态芯片 / 代际筛选约束，保证计数与列表一致。
      var protectedPlugins = Array.isArray(options.protectedPlugins) ? options.protectedPlugins : []
      var visibleProtected = protectedPlugins.filter(function (plugin) {
        return allVisible.indexOf(plugin) !== -1 && (originFilter === 'all' || resolvePluginOrigin(plugin) === originFilter)
      })
      var chip = options.chip
      var counts = options.chipCounts || {}
      var eraFilter = options.eraFilter
      var eraLabel = options.eraLabel
      return h('section', { className: 'ps-view ps-view-all', id: 'ps-viewpanel', role: 'tabpanel', 'aria-labelledby': 'ps-viewtab-all' },
        h('div', { className: 'ps-viewhead' },
          h('div', null,
            h('h2', { className: 'ps-viewtitle' }, '全部插件'),
            h('p', { className: 'ps-viewnote' }, '搜索、多维筛选与代际筛选都在这里；每款插件都能直达 GitHub 仓库或滑出详情抽屉。')),
          h('button', { type: 'button', className: 'ps-backlink', onClick: options.onBack }, glyph('back', 13), '返回总览')),
        h('div', { className: 'ps-originfilter', role: 'group', 'aria-label': '按来源筛选插件' }, ORIGIN_FILTERS.map(function (item) {
          return h('button', {
            key: item.id, type: 'button',
            className: 'ps-chip' + (originFilter === item.id ? ' is-active' : ''),
            'aria-pressed': originFilter === item.id ? 'true' : 'false',
            onClick: function () { if (typeof options.onOriginFilter === 'function') options.onOriginFilter(item.id) },
          }, item.label + ' ' + formatNumber(originCounts[item.id]))
        })),
        h('div', { className: 'ps-allsearchbar' },
          h('label', { className: 'ps-search' }, glyph('search', 15), h('input', {
            type: 'search', value: options.query, placeholder: '搜索插件、简介或工具',
            'aria-label': '搜索插件、简介或工具', onChange: function (event) { options.onQuery(event.target.value) },
          })),
          h('div', { className: 'ps-chips', role: 'group', 'aria-label': '按维度快速筛选插件' }, ALL_PLUGIN_CHIPS.filter(function (item) {
            return item.id !== 'scan-incomplete' || number(counts['scan-incomplete']) > 0 || chip === 'scan-incomplete'
          }).map(function (item) {
            return h('button', {
              key: item.id, type: 'button', className: 'ps-chip',
              'aria-pressed': chip === item.id ? 'true' : 'false',
              onClick: function () { options.onChip(item.id) },
            }, item.label, counts[item.id] ? h('span', { className: 'ps-count' }, formatNumber(counts[item.id])) : null)
          }))),
        eraFilter ? h('div', { className: 'ps-erabar-filter' },
          h('strong', null, '代际筛选：' + eraLabel),
          h('span', null, '只显示这一代的插件'),
          h('button', { type: 'button', className: 'ps-btn-inline', onClick: options.onClearEra }, '清除代际筛选')) : null,
        // M17：0 个已保护时也要渲染 ProtectedSection，否则「批量选择保护」入口与它的空态永远不可达。
        // 有已保护插件但被当前筛选隐藏时，仍按原行为不渲染（避免把被筛选隐藏的已有保护显示成 0 个）。
        visibleProtected.length > 0 || protectedPlugins.length === 0 ? ProtectedSection({
          plugins: visibleProtected,
          candidates: options.protectCandidates,
          selection: options.protectSelection,
          open: options.protectPanelOpen === true,
          busy: busy,
          loading: loading === true,
          onTogglePanel: options.onToggleProtectPanel,
          onToggle: options.onToggleProtect,
          onSave: options.onSaveProtect,
          onUnprotect: options.onUnprotect,
        }) : null,
        h('div', { className: 'ps-listhead' },
          h('div', { className: 'ps-listhead-main' },
            h('h3', { className: 'ps-sectiontitle' }, '插件清单（' + formatNumber(visible.length) + '）'),
            h('p', { className: 'ps-sectionnote' }, options.freshness + '。建议休眠仅表示' + windowLabel(summary) + '明确 0 次；刚安装尚未使用的新插件也会显示 0 次，请按需保留。')),
          h('div', { className: 'ps-sortbar' },
            h('label', { className: 'ps-sortlabel', htmlFor: 'ps-all-sort' }, glyph('sort', 13), '排序'),
            h('select', {
              id: 'ps-all-sort',
              className: 'ps-sortselect',
              value: sort,
              'aria-label': '插件排序方式',
              'data-sort': sort,
              title: sortOption.hint,
              onChange: function (event) { if (typeof options.onSort === 'function') options.onSort(event.target.value) },
            }, ALL_SORT_OPTIONS.map(function (item) {
              return h('option', { key: item.id, value: item.id }, item.label)
            })))),
        sort !== 'default' ? h('p', { className: 'ps-sortnote', role: 'note', 'data-sort-note': sort }, sortOption.hint) : null,
        visible.length > 0
          ? h('div', { className: 'ps-plugins', 'data-sort': sort }, sortedVisible.map(function (plugin) {
            return options.renderCard(plugin)
          }))
          : options.emptyNode())
    }

    // ===== 全局右侧滑出「插件详情抽屉」 =====
    function PluginDetailDrawer(options) {
      var plugin = options.plugin
      if (!plugin) return null
      var summary = options.summary
      var busy = options.busy
      var loading = options.loading === true
      var name = plugin.name || plugin.entryId
      var tools = Array.isArray(plugin.tools) ? plugin.tools : []
      var alwaysTools = tools.filter(function (tool) { return tool && tool.deferred !== true })
      var deferredTools = tools.filter(function (tool) { return tool && tool.deferred === true })
      var skills = safeSkills(plugin)
      var skillCount = pluginSkillCount(plugin)
      var skillTokens = pluginSkillTokens(plugin)
      var dependents = Array.isArray(plugin.dependents) ? plugin.dependents : []
      var groups = Array.isArray(options.overlapGroups) ? options.overlapGroups : []
      var enabled = plugin.enabled === true
      var configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : enabled
      var userProtected = plugin.userProtected === true || plugin.status === 'user-protected'
      var isSelf = plugin.entryId === 'dsh-plugin-slim' || plugin.entryId === 'plugin-slim'
      var updateStatus = plugin.compatibleUpdateStatus === 'available' || plugin.compatibleUpdateStatus === 'none'
        ? plugin.compatibleUpdateStatus : 'unchecked'
      var updateVersion = typeof plugin.compatibleUpdateVersion === 'string' ? plugin.compatibleUpdateVersion.trim() : ''
      var canDirectUpgrade = Boolean(summary) && summary.canDirectUpgrade === true
      var upgradeNotice = options.upgradeNotices ? options.upgradeNotices[plugin.entryId] : null
      var canQueryUpdate = !isSelf && typeof plugin.name === 'string' && plugin.name.trim() !== '' && plugin.compat && plugin.compat.installationBundle !== true && plugin.protected !== true && plugin.userProtected !== true && plugin.status !== 'protected' && plugin.status !== 'user-protected'
      var canDeepScan = plugin.scanIncomplete === true && plugin.status !== 'sleeping' && plugin.status !== 'unloaded' && plugin.protected !== true && plugin.userProtected !== true && typeof options.onDeepScan === 'function'
      // 受保护且扫描未完整的插件仍要展示「扫描完整度」与原因（只读），但绝不出现不可用的深扫按钮。
      var showScanSection = canDeepScan || (plugin.protected === true && plugin.scanIncomplete === true && plugin.status !== 'sleeping' && plugin.status !== 'unloaded')
      var bundlePeers = plugin.bundleName ? bundleSiblingPeers(plugin, options.allPlugins) : []
      var bundleRowCount = number(plugin.bundleRowCount) > 0 ? number(plugin.bundleRowCount) : bundlePeers.length + 1
      var bundleActiveSiblingCount = bundleActiveSiblingCountOf(plugin, options.allPlugins)
      var showBundleSection = Boolean(plugin.bundleName) && plugin.protected !== true && plugin.userProtected !== true && bundleRowCount > 1
      function sectionTitle(text, icon) {
        return h('h3', { className: 'ps-drawerhost-sectiontitle' }, icon ? h('span', { 'aria-hidden': 'true' }, glyph(icon, 13)) : null, text)
      }
      return h('div', { className: 'ps-drawerhost', role: 'dialog', 'aria-modal': 'true', 'aria-label': name + ' 插件详情' },
        h('div', { className: 'ps-drawerhost-mask', onClick: options.onClose, 'aria-hidden': 'true' }),
        h('div', { className: 'ps-drawerhost-panel' },
          h('div', { className: 'ps-drawerhost-head ps-root' },
            h('div', { className: 'ps-drawerhost-headmain' },
              h('h2', { className: 'ps-drawerhost-title' }, name),
              h('div', { className: 'ps-plugin-topline' },
                plugin.version ? h('span', { className: 'ps-version' }, 'v' + plugin.version) : null,
                statusBadge(plugin), OriginBadge(plugin), CompatBadge(plugin, summary && summary.runtimeVersion), FrictionBadge(plugin), EraTags(plugin)),
              h('p', { className: 'ps-drawerhost-sub' }, plugin.description || '这个插件没有填写简介。')),
            h('button', {
              type: 'button', className: 'ps-drawerhost-close', onClick: options.onClose, 'aria-label': '关闭插件详情',
            }, glyph('close', 15))),
          h('div', { className: 'ps-drawerhost-body ps-root' },
            showBundleSection ? h('section', { className: 'ps-drawerhost-section', 'data-bundle-section': 'true' },
              sectionTitle('所属组合包'),
              h('p', { className: 'ps-drawerhost-rowmeta' }, '组合包 ' + plugin.bundleName + ' · ' + (plugin.bundleEnabled === true ? '已启用' : '未启用') + ' · 共 ' + formatNumber(bundleRowCount) + ' 个组件'),
              bundlePeers.length ? h('div', null, bundlePeers.map(function (peer, index) {
                return h('div', { className: 'ps-drawerhost-row', key: 'bundle-peer-' + (peer && peer.entryId || index) },
                  peer && peer.entryId && typeof options.onOpenDetail === 'function'
                    ? h('button', { type: 'button', className: 'ps-btn-inline', onClick: function () { options.onOpenDetail(peer.entryId) } }, bundlePeerLabel(peer))
                    : h('span', { className: 'ps-drawerhost-rowname' }, bundlePeerLabel(peer)),
                  h('span', { className: 'ps-drawerhost-rowmeta' }, bundlePeerStateLabel(peer)))
              })) : null,
              bundleActiveSiblingCount > 0 && plugin.enabled !== true
                ? h('p', { className: 'ps-bundlehint', role: 'note', 'data-bundle-hint': 'true' }, '同包另有 ' + formatNumber(bundleActiveSiblingCount) + ' 个组件在运行；轻装只休眠了本插件行，同包其它组件仍会加载。')
                : null) : null,
            showScanSection ? h('section', { className: 'ps-drawerhost-section' },
              sectionTitle('扫描完整度', 'spark'),
              h('p', { className: 'ps-scannote', role: 'note' }, scanReasonText(plugin, summary, canDeepScan)),
              canDeepScan
                ? h('div', { className: 'ps-drawerhost-row' },
                  h('button', {
                    type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary',
                    onClick: function () { options.onDeepScan(plugin) },
                    disabled: Boolean(busy) || options.loading === true,
                  }, busy === 'deep-scan:' + plugin.entryId ? '深度扫描中…' : (plugin.scanMode === 'deep' ? '重试扫描' : '深度扫描')))
                : h('p', { className: 'ps-drawerhost-rowmeta', role: 'note' }, '该插件是受保护组件，轻装不会对它发起深度扫描；扫描档位建议见上方说明。')) : null,
            h('section', { className: 'ps-drawerhost-section' },
              sectionTitle('仓库与更新', 'external'),
              h('div', { className: 'ps-drawerhost-row' },
                RepoLink(plugin.repoUrl, name),
                plugin.repoUrl ? null : h('span', { className: 'ps-drawerhost-rowmeta' }, '该插件未提供公开仓库链接'),
                canQueryUpdate ? h('button', {
                  type: 'button', className: 'ps-btn-inline',
                  onClick: function () { options.onCheckUpdate(plugin) },
                  disabled: loading || Boolean(busy),
                  title: '查询 npm 公开版本清单，核对是否存在适配当前 DSH 的新版（只发送包名）',
                }, busy === 'check-update:' + plugin.entryId ? '检测中…' : '检查该插件更新') : null,
                canQueryUpdate && updateStatus === 'available' && updateVersion && canDirectUpgrade ? h('button', {
                  type: 'button', className: 'ps-btn-inline ps-btn-inline-danger',
                  onClick: function () { options.onUpgrade(plugin) },
                  disabled: loading || Boolean(busy),
                }, busy === 'upgrade:' + plugin.entryId ? '升级中…' : '一键升级到 v' + updateVersion) : null,
                canQueryUpdate && updateStatus === 'none' ? h('a', {
                  className: 'ps-issuebtn', href: buildIssueLink(plugin, { runtimeVersion: summary && summary.runtimeVersion }) ? buildIssueLink(plugin, { runtimeVersion: summary && summary.runtimeVersion }).href : ISSUES_URL,
                  target: '_blank', rel: 'noopener noreferrer',
                  title: '暂无适配当前 DSH 的新版本：一键生成写好的中英对照 Issue',
                }, '提中英对照 Issue ', h('span', { className: 'ps-issuearrow', 'aria-hidden': 'true' }, '↗')) : null),
              upgradeNotice ? h('p', { className: 'ps-drawerhost-rowmeta', role: 'status' }, upgradeNotice.message) : null),
            h('section', { className: 'ps-drawerhost-section' },
              sectionTitle('上下文账本', 'spark'),
              h('div', { className: 'ps-drawerhost-row' },
                h('span', { className: 'ps-drawerhost-rowname' }, '常驻工具'),
                h('span', { className: 'ps-drawerhost-rowmeta' }, formatNumber(plugin.alwaysLoadedTools) + ' 个 / ' + formatTokens(plugin.alwaysLoadedTokens) + '/轮')),
              h('div', { className: 'ps-drawerhost-row' },
                h('span', { className: 'ps-drawerhost-rowname' }, '按需工具'),
                h('span', { className: 'ps-drawerhost-rowmeta' }, formatNumber(plugin.deferredTools) + ' 个 / 不占每轮常驻')),
              h('div', { className: 'ps-drawerhost-row' },
                h('span', { className: 'ps-drawerhost-rowname' }, 'Skills（SKILL.md）'),
                h('span', { className: 'ps-drawerhost-rowmeta' }, formatNumber(skillCount) + ' 个 / ' + formatTokens(skillTokens) + '/轮')),
              h('div', { className: 'ps-drawerhost-row' },
                h('span', { className: 'ps-drawerhost-rowname' }, '上下文合计'),
                h('span', { className: 'ps-drawerhost-rowmeta' }, formatTokens(pluginTotalContextTokens(plugin)) + '/轮')),
              alwaysTools.length ? h('div', null, alwaysTools.map(function (tool, index) {
                return h('div', { className: 'ps-drawerhost-row', key: 'at-' + (tool.name || index) },
                  h('span', { className: 'ps-drawerhost-rowname' }, h('code', null, tool.name || '未命名工具')),
                  h('span', { className: 'ps-drawerhost-rowmeta' }, formatTokens(tool.estimatedTokens)))
              })) : null,
              deferredTools.length ? h('div', null, deferredTools.map(function (tool, index) {
                return h('div', { className: 'ps-drawerhost-row', key: 'dt-' + (tool.name || index) },
                  h('span', { className: 'ps-drawerhost-rowname' }, h('code', null, tool.name || '未命名工具')),
                  h('span', { className: 'ps-drawerhost-rowmeta' }, '按需加载'))
              })) : null),
            h('section', { className: 'ps-drawerhost-section' },
              sectionTitle('Skills（SKILL.md）清单', 'spark'),
              skills.length
                ? h('div', null, skills.map(function (skill, index) {
                  return h('div', { className: 'ps-drawerhost-skill', key: 'sk-' + (skill.name || index) },
                    h('div', { className: 'ps-drawerhost-skillname' }, skill.name || '未命名技能'),
                    skill.description ? h('p', { className: 'ps-drawerhost-skilldesc' }, skill.description) : null,
                    h('div', { className: 'ps-drawerhost-skillmeta' }, formatNumber(skill.chars || 0) + ' 字符 / ' + formatTokens(skill.estimatedTokens || 0)))
                }))
                : h('div', { className: 'ps-drawerhost-empty' }, '这个插件没有内置 SKILL.md 技能提示词。')),
            h('section', { className: 'ps-drawerhost-section' },
              sectionTitle('参与的功能重合组', 'shield'),
              groups.length
                ? h('div', null, groups.map(function (group, index) {
                  return h('button', {
                    key: 'g-' + (group.id || index), type: 'button', className: 'ps-btn-inline',
                    onClick: function () { options.onOpenOverlaps(group) },
                    title: '点击直达「功能重合」视图并定位这一组',
                  }, (group.title || (OVERLAP_KINDS[group.kind] || { label: '功能重合' }).label) + ' →')
                }))
                : h('div', { className: 'ps-drawerhost-empty' }, '未参与任何功能重合组。')),
            h('section', { className: 'ps-drawerhost-section' },
              sectionTitle('依赖关系', 'lock'),
              dependents.length
                ? h('div', null, dependents.map(function (dependent, index) {
                  return h('div', { className: 'ps-drawerhost-row', key: 'dp-' + index },
                    h('span', { className: 'ps-drawerhost-rowname' }, (dependent && (dependent.name || dependent.entryId)) || '未命名插件'),
                    h('span', { className: 'ps-drawerhost-rowmeta' }, '已启用且依赖它'))
                }))
                : h('div', { className: 'ps-drawerhost-empty' }, '没有已启用插件依赖它。'))),
          options.drawerSleepConfirm === true
            ? h('div', { className: 'ps-confirm', role: 'group', 'aria-label': '确认休眠此插件' },
              h('p', { className: 'ps-confirm-title' }, '确认休眠 ' + name + '？'),
              h('p', null, dependents.length > 0 ? '当前有 ' + formatNumber(dependents.length) + ' 个已启用插件依赖它，休眠后它们可能受影响。' : '该插件带有界面面板，休眠后对应页面也会暂时关闭。'),
              h('p', null, HOT_RELOAD_EXPECTATION),
              h('div', { className: 'ps-confirmactions' },
                h('button', { type: 'button', className: 'ps-btn ps-btn-primary ps-btn-small', onClick: function () { options.onConfirmDrawerSleep(plugin) }, disabled: loading || Boolean(busy), title: actionLockReason(busy, loading) || ('确认写入休眠配置；' + HOT_RELOAD_SHORT_NOTE) }, '确认休眠'),
                h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: options.onCancelDrawerSleep, disabled: Boolean(busy) }, '取消')))
            : null,
          h('div', { className: 'ps-drawerhost-foot ps-root' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-primary', onClick: function () { options.onToggle(plugin) },
              disabled: loading || Boolean(busy) || plugin.canToggle === false || summary.patchWritable === false || isSelf,
              title: isSelf
                ? '轻装自身受保护，不能休眠'
                : plugin.canToggle === false
                  ? '此组件已锁定，不能切换'
                  : disabledReason(busy, summary.patchWritable)
                    ? disabledReason(busy, summary.patchWritable) + '；休眠只是暂时停用，不会卸载插件'
                    : '休眠只是暂时停用，不会卸载插件',
            }, configuredEnabled ? '休眠' : '唤醒'),
            busy === 'toggle:' + plugin.entryId ? h('span', { className: 'ps-busy-inline-hint', role: 'status' }, '正在等待 DSH 热重载，其他按钮暂锁数秒…') : null,
            h('button', {
              type: 'button', className: 'ps-btn', onClick: function () { options.onProtect(plugin, !userProtected) },
              disabled: loading || Boolean(busy) || plugin.protected === true || isSelf,
              title: isSelf
                ? '轻装自身受保护，不能修改保护状态'
                : plugin.protected === true
                  ? '系统受保护组件，不能修改保护状态'
                  : actionLockReason(busy, loading) || (userProtected ? '取消永不休眠保护' : '设为永不休眠保护'),
            }, userProtected ? '取消永不休眠保护' : '设为永不休眠保护'))))
    }

    function Footer(options) {
      var footerOptions = options || {}
      return h('footer', { className: 'ps-footer' },
        h('p', null, '休眠可减少常驻工具数量、降低模型选工具干扰，并精简每轮工具定义。建议在空闲或新开会话前批量调整；长对话中途频繁开关工具会让上下文前缀缓存失效并重新计算。'),
        h('p', null, '估算仅计常驻工具定义体积，不含系统提示词与对话正文；体积按中英文字符特征粗估，与各模型实际 tokenizer 可能存在偏差，仅供参考，不是精确账单。所有修改自动备份（保留最近 20 次），支持撤销。'),
        h('div', { className: 'ps-footerlinks' }, h('span', null, '如需按工作流整理能力包，可使用完整版 ', h('a', { href: 'https://github.com/fanyingnie2163663/dsh-guizhi', target: '_blank', rel: 'noopener noreferrer' }, '归置 dsh-guizhi ↗'), '。'), h('span', null, '管 Skill 用 ', h('a', { href: 'https://github.com/fanyingnie2163663/dsh-skill-slim', target: '_blank', rel: 'noopener noreferrer' }, '轻装 · 技能 dsh-skill-slim ↗')), footerOptions.canRestorePromo ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: footerOptions.onRestorePromo }, '显示技能推荐') : null, h('a', { href: 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues', target: '_blank', rel: 'noopener noreferrer' }, '问题反馈 ↗')),
        h('details', { className: 'ps-glossary' }, h('summary', null, '名词解释'), h('dl', null,
          h('dt', null, '常驻工具'), h('dd', null, '每轮对话都会把定义带给模型的工具，会持续占用上下文。'),
          h('dt', null, '按需加载'), h('dd', null, '需要时才读取定义的工具，平时不占每轮常驻上下文。'),
          h('dt', null, 'tokens'), h('dd', null, '模型处理文字时使用的大致计量单位；这里按中英文及 JSON 字符特征粗估工具定义体积，与各模型实际 tokenizer 可能存在偏差，仅供参考，不是精确账单。'),
          h('dt', null, '静态推断 / 归因待确认'), h('dd', null, '仅当插件全部常驻工具均为精确归因且明确 0 调用时才会进入建议休眠；含静态推断的工具会标为归因待确认，不会自动列入建议。'),
          h('dt', null, '动态注册 / 扫描未完整'), h('dd', null, '检测到动态注册且存在未归因工具，或源码扫描触发上限、存在不可读文件时，为防误关不会自动列入建议休眠。可对单个扫描未完整的插件触发「深度扫描」，仅扩大该插件的静态只读扫描上限，不会重扫其他插件。'),
          h('dt', null, '未归因工具'), h('dd', null, '无法可靠对应到某个已安装插件的工具，可能来自 DSH、MCP 或动态注册。'),
          h('dt', null, '受保护组件'), h('dd', null, 'DSH 核心或轻装自身等关键组件，已锁定以防误关。'))))
    }

    function UpgradeBanner(notice, quick, manageablePlugins, onFocusIssues, report) {
      if (!notice || !notice.from || !notice.to) return null
      var snapshot = quick || {}
      var data = snapshot.data && typeof snapshot.data === 'object' ? snapshot.data : null
      var quickReady = snapshot.status === 'ready' && data !== null && data.degraded !== true
      // 诚实性闸门（Kimi 审计 P1-2）：只有「快检完成且未降级」或「完整报告 dataComplete === true」才允许说一切正常。
      var reportSummary = report && report.summary ? report.summary : null
      var reportComplete = Boolean(reportSummary && reportSummary.dataComplete === true)
      var items = []
      var count = 0
      var verified = false
      if (quickReady) {
        // M19：用 effectiveQuickIssueState 的「已扣先忽略」口径拿 items/count，
        // 不再用 items.length 兜底（issueCount === 0 时会把唯一已忽略的问题又报成 1 个）。
        var quickEffective = effectiveQuickIssueState(data, number(data.issueCount), data.severity)
        items = quickEffective.items || []
        count = quickEffective.count
        verified = true
      } else if (Array.isArray(manageablePlugins) && manageablePlugins.length > 0) {
        var fallbackRuntime = reportSummary && typeof reportSummary.runtimeVersion === 'string' ? reportSummary.runtimeVersion : ''
        items = manageablePlugins.filter(isIssuePlugin).filter(function (p) {
          return !isFingerprintDismissed(pluginIssueFingerprint(p, fallbackRuntime))
        }).map(function (p) {
          return { entryId: p.entryId, name: p.name, compatStatus: p.compat && p.compat.status ? p.compat.status : 'unknown', reason: p.compat && p.compat.reason ? p.compat.reason : '' }
        })
        count = items.length
        verified = reportComplete
      }
      var incompleteNote = '当前体检数据未读全，请点击「重新体检」确认升级后的插件状态。'
      var note = count > 0
        ? '轻装已按新运行时重新体检，发现 ' + formatNumber(count) + ' 个插件在当前 DSH 下失效或存在风险。' + (verified ? '' : incompleteNote)
        : verified
          ? '轻装已按新运行时重新体检，没有发现失效或风险插件，一切正常。'
          : incompleteNote + '（开机快检尚未完成或已关闭时，轻装无法确认升级后的插件健康度。）'
      return h('section', { className: 'ps-upgrade', role: 'status', 'aria-labelledby': 'ps-upgrade-title' },
        h('div', { className: 'ps-upgradeglow', 'aria-hidden': 'true' }),
        h('div', { className: 'ps-upgradebody' },
          h('div', { className: 'ps-upgradeeyebrow' }, glyph('spark', 13), 'DSH 版本变更'),
          h('h2', { className: 'ps-upgradetitle', id: 'ps-upgrade-title' }, '检测到 DSH 已升级（' + notice.from + ' → ' + notice.to + '）'),
          h('p', { className: 'ps-upgradenote' }, note),
          items.length ? h('ul', { className: 'ps-upgradelist' }, items.slice(0, 6).map(function (item, index) {
            var bannerRuntime = (notice && notice.to) || (data && data.runtimeVersion) || (reportSummary && reportSummary.runtimeVersion) || ''
            var meta = item && compatBadgeMeta(item.compatStatus, bannerRuntime)
            var label = meta ? meta.label : (item && item.compatStatus ? item.compatStatus : '状态未知')
            var tone = meta ? meta.tone : 'info'
            return h('li', { key: (item && item.entryId ? item.entryId : 'item') + '-' + index, title: (item && item.reason) || '' },
              h('span', { className: 'ps-upgradeitemname' }, (item && (item.name || item.entryId)) || '未命名插件'),
              h('span', { className: 'ps-upgradeitemtag ps-compat-' + tone }, label))
          })) : null,
          count > 0 ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: onFocusIssues }, '查看需排查的 ' + formatNumber(count) + ' 个插件') : null))
    }

    return function Page(ownerProps) {
      var reportState = useState(function () { return loadCachedReport() }), report = reportState[0], setReport = reportState[1]
      var loadingState = useState(false), loading = loadingState[0], setLoading = loadingState[1]
      var nowState = useState(function () { return Date.now() }), nowMs = nowState[0], setNowMs = nowState[1]
      var loadErrorState = useState(null), loadError = loadErrorState[0], setLoadError = loadErrorState[1]
      // ===== Track B · 实时 Star 数：Page 顶层无条件 Hook（Rules of Hooks），首帧同步读缓存、零网络阻塞 =====
      var starCountState = useState(function () {
        var cachedStars = readGithubStarsCache(Date.now())
        return cachedStars ? cachedStars.stars : null
      }), starCount = starCountState[0], setStarCount = starCountState[1]
      var actionErrorState = useState(null), actionError = actionErrorState[0], setActionError = actionErrorState[1]
      var busyState = useState(''), busy = busyState[0], setBusy = busyState[1]
      var feedbackState = useState(null), feedback = feedbackState[0], setFeedback = feedbackState[1]
      var confirmState = useState(false), confirmOpen = confirmState[0], setConfirmOpen = confirmState[1]
      var sleepConfirmState = useState(''), sleepConfirm = sleepConfirmState[0], setSleepConfirm = sleepConfirmState[1]
      var selectedState = useState({}), selected = selectedState[0], setSelected = selectedState[1]
      var queryState = useState(''), query = queryState[0], setQuery = queryState[1]
      var debouncedQueryState = useState(''), debouncedQuery = debouncedQueryState[0], setDebouncedQuery = debouncedQueryState[1]
      var expandedState = useState({}), expanded = expandedState[0], setExpanded = expandedState[1]
      var copyState = useState(''), copyStatus = copyState[0], setCopyStatus = copyState[1]
      var quickState = useState(function () { return getQuickCheckSnapshot() }), quick = quickState[0], setQuick = quickState[1]
      var upgradeState = useState(function () { return getUpgradeNotice() }), upgrade = upgradeState[0], setUpgrade = upgradeState[1]
      var copiedState = useState(''), copiedCommand = copiedState[0], setCopiedCommand = copiedState[1]
      var selfUpdateState = useState({ status: 'idle', error: '', targetVersion: '', installedVersion: '', command: '', message: '', copied: false }), selfUpdate = selfUpdateState[0], setSelfUpdate = selfUpdateState[1]
      var upgradeNoticeState = useState({}), upgradeNotices = upgradeNoticeState[0], setUpgradeNotices = upgradeNoticeState[1]
      var eraFilterState = useState(''), eraFilter = eraFilterState[0], setEraFilter = eraFilterState[1]
      var dismissedState = useState(function () { return readDismissedFingerprints().slice() }), dismissedFingerprints = dismissedState[0], setDismissedFingerprints = dismissedState[1]
      var dismissedDrawerState = useState(false), dismissedDrawerOpen = dismissedDrawerState[0], setDismissedDrawerOpen = dismissedDrawerState[1]
      var dismissedOverlapsState = useState(function () { return readDismissedOverlaps().slice() }), dismissedOverlaps = dismissedOverlapsState[0], setDismissedOverlaps = dismissedOverlapsState[1]
      var overlapConfirmState = useState(''), overlapConfirmGroupId = overlapConfirmState[0], setOverlapConfirmGroupId = overlapConfirmState[1]
      var overlapSelectionState = useState({}), overlapSelection = overlapSelectionState[0], setOverlapSelection = overlapSelectionState[1]
      var overlapDetailState = useState({}), overlapDetail = overlapDetailState[0], setOverlapDetail = overlapDetailState[1]
      var checkupCopiedState = useState(false), checkupCopied = checkupCopiedState[0], setCheckupCopied = checkupCopiedState[1]
      var protectPanelState = useState(false), protectPanelOpen = protectPanelState[0], setProtectPanelOpen = protectPanelState[1]
      var protectSelectionState = useState({}), protectSelectionOverrides = protectSelectionState[0], setProtectSelectionOverrides = protectSelectionState[1]
      // ===== 任务单 18 · 3 层工作台状态 =====
      var viewState = useState('overview'), view = viewState[0], setView = viewState[1]
      // ===== M3-a Track B · 合体态（仅当 plugin-slim.tabs 有外部注入时才生效；单装零额外 UI）=====
      var externalTabsState = useState(function () { return readExternalTabEntries(resolveSlots()) }), externalTabs = externalTabsState[0], setExternalTabs = externalTabsState[1]
      var familyTabState = useState('plugins'), activeFamilyTab = familyTabState[0], setActiveFamilyTab = familyTabState[1]
      var embeddedActionsState = useState(null), embeddedTopActions = embeddedActionsState[0], setEmbeddedTopActions = embeddedActionsState[1]
      var hostRevisionState = useState(0), hostRevision = hostRevisionState[0], setHostRevision = hostRevisionState[1]
      var syncScanTokenState = useState(0), syncScanToken = syncScanTokenState[0], setSyncScanToken = syncScanTokenState[1]
      var familyScanModeState = useState(function () { return readFamilyScanMode() }), familyScanMode = familyScanModeState[0], setFamilyScanModeState = familyScanModeState[1]
      var scanMenuState = useState(false), scanMenuOpen = scanMenuState[0], setScanMenuOpen = scanMenuState[1]
      var famRootRef = useRef(null), scanMenuWrapRef = useRef(null), suppressClickRef = useRef(false), dragCleanupRef = useRef(null), pendingOwnerRef = useRef('')
      var thumbMetricsRef = useRef(null), prevThumbMetricsRef = useRef(null), lastAnimatedSeqRef = useRef(0), seatAnimRef = useRef(null), suppressClickTimerRef = useRef(null), flipTimerRef = useRef(null)
      var flippingState = useState(false), isFlipping = flippingState[0], setIsFlipping = flippingState[1]
      var switchSeqState = useState(0), switchSeq = switchSeqState[0], setSwitchSeq = switchSeqState[1]
      var prevFamilyTabState = useState('plugins'), prevFamilyTab = prevFamilyTabState[0], setPrevFamilyTab = prevFamilyTabState[1]
      var hasFamilyTabs = externalTabs.length > 0
      // 渲染期兜底：激活 Tab 不在 externalTabs 里就立刻回退「插件」，绝不读到已卸载 Tab。
      var effectiveActiveTab = (activeFamilyTab === 'plugins' || externalTabs.some(function (tab) { return tab.id === activeFamilyTab })) ? activeFamilyTab : 'plugins'
      var comboExternal = hasFamilyTabs && effectiveActiveTab !== 'plugins'
      // ===== M4 · 方案 A 推荐卡状态：Hooks 必须无条件放在 Page 顶层（Rules of Hooks）=====
      var skillPromoHiddenState = useState(function () { return readSkillPromoHidden() }), skillPromoHidden = skillPromoHiddenState[0], setSkillPromoHidden = skillPromoHiddenState[1]
      var skillPromoCopiedState = useState(''), skillPromoCopied = skillPromoCopiedState[0], setSkillPromoCopied = skillPromoCopiedState[1]
      var skillPromoTimerRef = useRef(null)
      var skillPromoConfirmState = useState(false), skillPromoConfirmOpen = skillPromoConfirmState[0], setSkillPromoConfirmOpen = skillPromoConfirmState[1]
      var skillPromoInstallingState = useState(false), skillPromoInstalling = skillPromoInstallingState[0], setSkillPromoInstalling = skillPromoInstallingState[1]
      var skillPromoResultState = useState(null), skillPromoResult = skillPromoResultState[0], setSkillPromoResult = skillPromoResultState[1]
      var skillPromoInFlightRef = useRef(false)

      function clearSkillPromoTimer() {
        if (skillPromoTimerRef.current) {
          clearTimeout(skillPromoTimerRef.current)
          skillPromoTimerRef.current = null
        }
      }

      function scheduleSkillPromoCopied(value, delayMs) {
        clearSkillPromoTimer()
        setSkillPromoCopied(value)
        skillPromoTimerRef.current = setTimeout(function () {
          skillPromoTimerRef.current = null
          if (!alive.current) return
          setSkillPromoCopied(function (current) { return current === value ? '' : current })
        }, delayMs)
      }

      function skillPromoPluginListOpener() {
        try {
          var hostCtx = ctx && ctx.current ? ctx.current : null
          if (!hostCtx || typeof hostCtx.get !== 'function') return null
          var navigation = hostCtx.get('pluginNavigation')
          if (!navigation || typeof navigation.openList !== 'function') return null
          return function () { try { navigation.openList() } catch (_) { /* 宿主导航异常不拖垮面板。 */ } }
        } catch (_) { return null }
      }

      function copySkillPromoCommand(command) {
        if (!command) return
        if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          scheduleSkillPromoCopied('__copy_failed__', 3200)
          return
        }
        try {
          var pending = navigator.clipboard.writeText(command)
          if (pending && typeof pending.then === 'function') {
            pending.then(function () {
              if (!alive.current) return
              scheduleSkillPromoCopied(command, 2200)
            }).catch(function () {
              if (!alive.current) return
              scheduleSkillPromoCopied('__copy_failed__', 3200)
            })
          } else {
            scheduleSkillPromoCopied(command, 2200)
          }
        } catch (_) {
          scheduleSkillPromoCopied('__copy_failed__', 3200)
        }
      }

      function hideSkillPromo() {
        if (skillPromoInFlightRef.current || skillPromoInstalling) return
        clearSkillPromoTimer(); setSkillPromoCopied('')
        setSkillPromoConfirmOpen(false); setSkillPromoResult(null)
        writeSkillPromoHidden(true); setSkillPromoHidden(true)
      }
      function showSkillPromo() { writeSkillPromoHidden(false); setSkillPromoHidden(false); if (report && view !== 'overview') goView('overview') }

      var skillPromoCommand = buildSkillSlimInstallCommand(report)
      var skillPromoOpenList = skillPromoPluginListOpener()
      var skillPromoSummary = report && typeof report === 'object' && report.summary && typeof report.summary === 'object' ? report.summary : null
      // 三层宽兼容：只看 summary.canDirectInstallSkill，绝不判断版本号。
      var skillPromoCanDirectInstall = Boolean(skillPromoSummary && skillPromoSummary.canDirectInstallSkill === true)
      var skillPromoRuntimeVersion = skillPromoSummary && typeof skillPromoSummary.runtimeVersion === 'string' ? skillPromoSummary.runtimeVersion.trim() : ''
      var skillPromoSelfVersion = skillPromoSummary && typeof skillPromoSummary.selfVersion === 'string' ? skillPromoSummary.selfVersion.trim() : ''
      var skillPromoIssue = buildSkillInstallIssueLink({
        runtimeVersion: skillPromoRuntimeVersion,
        selfVersion: skillPromoSelfVersion,
        reason: skillPromoSummary && typeof skillPromoSummary.directInstallSkillReason === 'string' ? skillPromoSummary.directInstallSkillReason : '',
        errorCode: skillPromoResult && typeof skillPromoResult.code === 'string' ? skillPromoResult.code : '',
      })

      function requestSkillInstall() { if (skillPromoInFlightRef.current || skillPromoInstalling) return; setSkillPromoResult(null); setSkillPromoConfirmOpen(true) }
      function cancelSkillInstall() { if (skillPromoInFlightRef.current || skillPromoInstalling) return; setSkillPromoConfirmOpen(false) }
      function confirmSkillInstall() {
        if (skillPromoInFlightRef.current || skillPromoInstalling) return
        skillPromoInFlightRef.current = true
        setSkillPromoInstalling(true); setSkillPromoConfirmOpen(false); setSkillPromoResult(null)
        var finish = function () { skillPromoInFlightRef.current = false; if (alive.current) setSkillPromoInstalling(false) }
        try {
          request('install-skill-slim', { method: 'POST', body: '{}' }).then(function (data) {
            if (!alive.current) { skillPromoInFlightRef.current = false; return }
            var restartRequired = Boolean(data) && data.restartRequired === true
            var message = data && typeof data.message === 'string' && data.message ? sanitizeIssueText(data.message, 200) : ''
            setSkillPromoResult({
              ok: true,
              message: restartRequired ? '已安装「轻装 · 技能」，重启 DSH 后自动合并到顶栏' : (message || '已安装并启用，正在自动合体到顶栏…'),
            })
            finish()
            if (!restartRequired && typeof refresh === 'function') { try { refresh() } catch (_) { /* 静默刷新失败不影响安装结果提示。 */ } }
          }).catch(function (error) {
            if (!alive.current) { skillPromoInFlightRef.current = false; return }
            var code = error && typeof error.code === 'string' && error.code ? error.code : 'INSTALL_FAILED'
            var text = error && typeof error.message === 'string' && error.message ? sanitizeIssueText(error.message, 200) : '安装未完成，请稍后重试'
            if (code === 'ALREADY_INSTALLED') text = '本机已安装「轻装 · 技能」，请刷新页面或重启 DSH 使合体生效'
            setSkillPromoResult({ ok: false, code: code, message: text })
            finish()
          })
        } catch (_) {
          setSkillPromoResult({ ok: false, code: 'INSTALL_RESULT_UNKNOWN', message: '调用宿主安装时发生异常，结果待确认，请刷新页面或用终端命令核对' })
          finish()
        }
      }

      // 合体后（hasFamilyTabs === true）或已隐藏时，上下双位同时彻底消失。
      var skillPromoShared = {
        report: report, command: skillPromoCommand, copied: skillPromoCopied,
        icon: familyIcon('skills', 18, 'ps-skillpromo-icon'),
        onCopy: function () { copySkillPromoCommand(skillPromoCommand) },
        canOpenPluginList: Boolean(skillPromoOpenList), onOpenPluginList: skillPromoOpenList,
        onHide: hideSkillPromo,
        hasReport: Boolean(report), canDirectInstall: skillPromoCanDirectInstall,
        runtimeVersion: skillPromoRuntimeVersion, issueHref: skillPromoIssue ? skillPromoIssue.href : null,
        confirmOpen: skillPromoConfirmOpen, installing: skillPromoInstalling, result: skillPromoResult,
        onRequestInstall: requestSkillInstall, onCancelInstall: cancelSkillInstall, onConfirmInstall: confirmSkillInstall,
      }
      var skillPromoNode = (!hasFamilyTabs && !skillPromoHidden) ? SkillPromoCard(skillPromoShared) : null
      var skillPromoStripNode = (!hasFamilyTabs && !skillPromoHidden) ? SkillPromoStrip(skillPromoShared) : null

      function refreshExternalTabs() { setExternalTabs(readExternalTabEntries(resolveSlots())) }

      function locateOwnerPlugin(ownerPlugin) {
        var plugins = report && Array.isArray(report.plugins) ? report.plugins : null
        if (!plugins) { pendingOwnerRef.current = ownerPlugin; return }
        var matched = matchPluginByOwner(plugins, ownerPlugin)
        setAllChip('all'); setOriginFilter('all'); setEraFilter('')
        if (matched && typeof matched.entryId === 'string' && matched.entryId) {
          // 命中目标：同步清空搜索词，避免详情抽屉背后残留一个搜不到的降级关键词。
          setQuery(''); setDebouncedQuery('')
          goView('all')
          openDetail(matched.entryId)
          return
        }
        goView('all')
        setQuery(ownerPlugin); setDebouncedQuery(ownerPlugin)
      }

      function switchFamilyTab(tabId, opts) {
        var target = typeof tabId === 'string' && tabId ? tabId : 'plugins'
        if (target !== 'plugins' && !externalTabs.some(function (tab) { return tab.id === target })) target = 'plugins'
        if (target !== effectiveActiveTab) {
          // 切 Tab 前快照旧滑块位置，确保即使宿主/预览重建 DOM 也能从旧位顿挫滑到新位。
          prevThumbMetricsRef.current = thumbMetricsRef.current ? Object.assign({}, thumbMetricsRef.current) : null
          setPrevFamilyTab(effectiveActiveTab)
          setSwitchSeq(function (current) { return current + 1 })
          setIsFlipping(true)
          setActiveFamilyTab(target)
          setEmbeddedTopActions(null)
        }
        // 切离插件 Tab：作废任何还挂着的跨 Tab 定位请求。
        if (target !== 'plugins') pendingOwnerRef.current = ''
        var ownerPlugin = opts && typeof opts.ownerPlugin === 'string' ? opts.ownerPlugin : ''
        if (target === 'plugins' && ownerPlugin) locateOwnerPlugin(ownerPlugin)
      }

      function handleSetEmbeddedTopActions(descriptor) {
        setEmbeddedTopActions(descriptor && typeof descriptor === 'object' ? descriptor : null)
      }

      function requestHostRefresh() { if (typeof refresh === 'function') refresh() }

      /** 子插件上报的刷新回调：优先 descriptor.refresh，其次 actions 里 icon/key 为 refresh 的那一项。 */
      function embeddedRefreshAction() {
        if (!comboExternal || !embeddedTopActions) return null
        if (typeof embeddedTopActions.refresh === 'function') return embeddedTopActions.refresh
        var items = Array.isArray(embeddedTopActions.actions) ? embeddedTopActions.actions : []
        for (var i = 0; i < items.length; i++) {
          var item = items[i]
          if (!item || typeof item !== 'object') continue
          if ((item.icon === 'refresh' || item.key === 'refresh') && typeof item.onClick === 'function') return item.onClick
        }
        return null
      }

      /** 按页分流：技能页绝不调宿主 refresh()；联合体检两边都刷且必递增 syncScanToken；子插件在途写盘时不打断。 */
      function runFamilyScan(mode) {
        var next = normalizeFamilyScanMode(mode)
        var onPlugins = effectiveActiveTab === 'plugins'
        var childBusy = Boolean(comboExternal && embeddedTopActions && Boolean(embeddedTopActions.busy))
        var childRefresh = childBusy ? null : embeddedRefreshAction()
        if (next === 'both') {
          if (typeof refresh === 'function') refresh()
          setSyncScanToken(function (current) { return current + 1 })
          if (childRefresh) { try { childRefresh() } catch (_) { /* 子插件刷新异常不拖垮宿主。 */ } }
          return
        }
        if (onPlugins) { if (typeof refresh === 'function') refresh(); return }
        if (childBusy) return
        if (childRefresh) { try { childRefresh() } catch (_) { /* 子插件刷新异常不拖垮宿主。 */ } return }
        setSyncScanToken(function (current) { return current + 1 })
      }

      function changeFamilyScanMode(mode) {
        var next = normalizeFamilyScanMode(mode)
        setFamilyScanModeState(next)
        writeFamilyScanMode(next)
        setScanMenuOpen(false)
      }

      function familyTabLabel(tab) {
        var raw = tab && tab.raw ? tab.raw : null
        var options = raw && raw.options && typeof raw.options === 'object' ? raw.options : {}
        var label = options.label
        if (typeof label === 'function') { try { label = label() } catch (_) { label = '' } }
        if (typeof label !== 'string' || !label) label = tab && tab.id === 'skills' ? '技能' : String(tab && tab.id || '')
        return label
      }

      function familyTabList() {
        var tabs = [{ id: 'plugins', label: '插件' }]
        for (var i = 0; i < externalTabs.length; i++) tabs.push({ id: externalTabs[i].id, label: familyTabLabel(externalTabs[i]) })
        return tabs
      }

      function familyCharsOf(tabId) {
        if (!hasFamilyTabs) return []
        if (tabId === 'plugins') return ['插', '件']
        var tab = externalTabs.filter(function (item) { return item.id === tabId })[0]
        var label = tab ? familyTabLabel(tab) : ''
        return label ? label.split('') : []
      }

      function familyTitleChars() { return familyCharsOf(effectiveActiveTab) }

      function familyIcon(tabId, size, className) {
        var px = size || 14
        var cls = typeof className === 'string' && className ? className : 'ps-fam-g'
        // 原版双图标：插件 = 叶 + 双风纹；技能 = 叶 + 左上星芒（逐字符 path，禁止改写）。
        var paths = tabId === 'skills'
          ? [h('path', { key: 'a', d: 'M9 20.5C8.5 14.5 12 10.2 20.2 8.6C20.8 15.2 17.4 20 9 20.5Z' }), h('path', { key: 'b', d: 'M6.4 3.2l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1Z' })]
          : [h('path', { key: 'a', d: 'M8.06 17.81C7.88 12.38 10.5 6.75 17.81 5.06c1.13-.28 1.69.38 1.5 1.5-1.13 7.31-5.81 10.88-11.25 11.25Z' }), h('path', { key: 'b', d: 'M3.3 13.3h2.9M2.7 16.3h3.4' })]
        return h('svg', { className: cls, width: px, height: px, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, paths)
      }

      /** 真·机械四片 Split-Flap：底层上=新字、底层下=旧字；上翻片=旧字下翻露出新字上半，下翻片=新字啪嗒拍落盖住旧字下半。 */
      function FlapChar(nextCh, prevCh, index, seq) {
        return h('span', { className: 'ps-flap is-flipping', key: 'flap-' + index + '-' + seq, style: { '--ps-flap-delay': (index * 55) + 'ms' } },
          h('span', { className: 'ps-flap-half ps-flap-top-static' }, h('span', { className: 'ps-flap-in' }, nextCh)),
          h('span', { className: 'ps-flap-half ps-flap-bottom-static' }, h('span', { className: 'ps-flap-in' }, prevCh)),
          h('span', { className: 'ps-flap-half ps-flap-top-flip' }, h('span', { className: 'ps-flap-in' }, prevCh)),
          h('span', { className: 'ps-flap-half ps-flap-bottom-flip' }, h('span', { className: 'ps-flap-in' }, nextCh)))
      }

      function familyTitleTail() {
        if (!hasFamilyTabs) return null
        var nextChars = familyCharsOf(effectiveActiveTab)
        var prevChars = familyCharsOf(prevFamilyTab)
        var animated = isFlipping && switchSeq > 0 && !prefersReducedMotion()
        var chars = nextChars.map(function (ch, index) {
          if (!animated) return h('span', { className: 'ps-flap is-static', key: 'flap-static-' + index }, ch)
          return FlapChar(ch, prevChars[index] || ch, index, switchSeq)
        })
        return h('span', { className: 'ps-titletail' + (effectiveActiveTab === 'skills' ? ' is-skills' : ''), key: 'ps-titletail' },
          h('span', { className: 'ps-titletail-dot', 'aria-hidden': 'true' }, '·'),
          chars)
      }

      /** 品牌徽章：静止渲染 20px 图标；切换瞬间整枚 30px 徽章上下半片机械 3D 翻面（翠绿叶 ↔ 紫星芒）。 */
      function brandIconNode() {
        var icon = function (tabId) { return familyIcon(tabId, 20, 'ps-brandicon') }
        var faceClass = function (tabId) { return 'ps-brandflip-in ' + (tabId === 'skills' ? 'is-skills' : 'is-plugins') }
        if (!isFlipping || switchSeq <= 0 || prefersReducedMotion()) {
          return h('span', { className: 'ps-brandflip is-static', key: 'ps-brand-' + effectiveActiveTab + '-static' }, icon(effectiveActiveTab))
        }
        return h('span', { className: 'ps-brandflip', key: 'ps-brand-' + effectiveActiveTab + '-' + switchSeq },
          h('span', { className: 'ps-brandflip-half ps-brandflip-top-static' }, h('span', { className: faceClass(effectiveActiveTab) }, icon(effectiveActiveTab))),
          h('span', { className: 'ps-brandflip-half ps-brandflip-bottom-static' }, h('span', { className: faceClass(prevFamilyTab) }, icon(prevFamilyTab))),
          h('span', { className: 'ps-brandflip-half ps-brandflip-top-flip' }, h('span', { className: faceClass(prevFamilyTab) }, icon(prevFamilyTab))),
          h('span', { className: 'ps-brandflip-half ps-brandflip-bottom-flip' }, h('span', { className: faceClass(effectiveActiveTab) }, icon(effectiveActiveTab))))
      }

      /** 测当前选中项的真实 x / w，同步回 root.style 与 thumbMetricsRef（重渲染重建节点时也回写）。 */
      function measureThumb() {
        var root = famRootRef.current
        if (!root || typeof root.querySelector !== 'function') return null
        var btn = root.querySelector('.ps-fam-item.is-active')
        if (!btn) return null
        var metrics = { x: btn.offsetLeft || 0, w: btn.offsetWidth || 0 }
        thumbMetricsRef.current = metrics
        if (root.style && typeof root.style.setProperty === 'function') {
          root.style.setProperty('--ps-fam-x', metrics.x + 'px')
          root.style.setProperty('--ps-fam-w', metrics.w + 'px')
        }
        return metrics
      }

      /** 落位轻沉提亮：只写 translate / filter 独立属性，严禁写 transform；仅 switchSeq > 0 时播放。 */
      function seatThumb(seq) {
        if (!(seq > 0)) return
        var root = famRootRef.current
        if (!root || typeof root.querySelector !== 'function' || prefersReducedMotion()) return
        var thumb = root.querySelector('.ps-fam-thumb')
        if (!thumb || typeof thumb.animate !== 'function') return
        if (seatAnimRef.current && typeof seatAnimRef.current.cancel === 'function') { try { seatAnimRef.current.cancel() } catch (_) { /* 取消上一次动画失败不影响本次。 */ } }
        try {
          seatAnimRef.current = thumb.animate([
            { translate: '0 0', filter: 'brightness(1)' },
            { translate: '0 1px', filter: 'brightness(1.16)', offset: 0.38 },
            { translate: '0 0', filter: 'brightness(1)' },
          ], { duration: 140, delay: 215, easing: 'ease-out' })
        } catch (_) { /* 动画失败不影响切换。 */ }
      }

      function startFamilyDrag(event) {
        var root = famRootRef.current
        var btn = event && event.currentTarget
        if (!root || !btn || typeof event.clientX !== 'number') return
        // 只认主键：右键 / 中键一律不进入拖拽。
        if (event && typeof event.button === 'number' && event.button > 0) return
        var items = root.querySelectorAll ? root.querySelectorAll('.ps-fam-item') : []
        var tabs = familyTabList()
        var startX = event.clientX
        var width = btn.offsetWidth || 0
        var minX = items.length ? items[0].offsetLeft : 0
        var maxX = items.length ? items[items.length - 1].offsetLeft : 0
        // 起点读滑块当前真实 x（优先 --ps-fam-x，其次 DOMMatrixReadOnly），避免从按钮左缘起跳。
        var baseX = btn.offsetLeft || 0
        try {
          var rawX = root.style && typeof root.style.getPropertyValue === 'function' ? root.style.getPropertyValue('--ps-fam-x') : ''
          var parsedX = parseFloat(rawX)
          if (isFinite(parsedX) && parsedX > 0) baseX = parsedX
          else {
            var thumbEl = root.querySelector('.ps-fam-thumb')
            if (thumbEl && typeof window !== 'undefined' && typeof window.DOMMatrixReadOnly === 'function' && typeof window.getComputedStyle === 'function') {
              var matrix = new window.DOMMatrixReadOnly(window.getComputedStyle(thumbEl).transform)
              if (matrix && isFinite(matrix.m41)) baseX = matrix.m41
            }
          }
        } catch (_) { /* 读不到就退回按钮左缘。 */ }
        var moved = false
        var lastClampedX = baseX
        var detached = false
        try { if (typeof btn.setPointerCapture === 'function' && event.pointerId != null) btn.setPointerCapture(event.pointerId) } catch (_) { /* 捕获失败退回 window 监听。 */ }
        if (root.classList) root.classList.add('is-press')
        var onMove = function (moveEvent) {
          var dx = (moveEvent && typeof moveEvent.clientX === 'number' ? moveEvent.clientX : startX) - startX
          if (!moved && Math.abs(dx) < 3) return
          if (!moved && root.classList) { moved = true; root.classList.add('is-drag'); root.classList.remove('is-press') }
          var next = baseX + dx
          if (next < minX) next = minX - Math.min((minX - next) * 0.1, 3)
          else if (next > maxX) next = maxX + Math.min((next - maxX) * 0.1, 3)
          lastClampedX = next
          root.style.setProperty('--ps-fam-x', next + 'px')
          root.style.setProperty('--ps-fam-w', width + 'px')
        }
        var detach = function () {
          if (detached) return
          detached = true
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('pointermove', onMove, true)
            window.removeEventListener('pointerup', onUp, true)
            window.removeEventListener('pointercancel', onCancel, true)
          }
          if (root.classList) { root.classList.remove('is-press'); root.classList.remove('is-drag') }
          try { if (typeof btn.releasePointerCapture === 'function' && event.pointerId != null) btn.releasePointerCapture(event.pointerId) } catch (_) { /* 释放失败不影响。 */ }
          if (suppressClickTimerRef.current) { clearTimeout(suppressClickTimerRef.current); suppressClickTimerRef.current = null }
          suppressClickRef.current = false
          dragCleanupRef.current = null
        }
        var resetThumb = function () {
          var activeBtn = root.querySelector('.ps-fam-item.is-active')
          if (!activeBtn || !root.style || typeof root.style.setProperty !== 'function') return
          root.style.setProperty('--ps-fam-x', (activeBtn.offsetLeft || 0) + 'px')
          root.style.setProperty('--ps-fam-w', (activeBtn.offsetWidth || 0) + 'px')
        }
        /** 纯清理：移监听、清 class、释放捕获、清点击抑制计时、复位滑块；绝不提交切换、绝不 setState。 */
        var cancelDrag = function () { detach(); resetThumb() }
        var onCancel = function () { cancelDrag() }
        var onUp = function () {
          detach()
          if (!moved) return
          suppressClickRef.current = true
          suppressClickTimerRef.current = setTimeout(function () { suppressClickRef.current = false; suppressClickTimerRef.current = null }, 80)
          // 用限位后的 lastClampedX 算中线，按最近中线吸附并严格 clamp 到 [0, len-1]。
          var center = lastClampedX + width / 2
          var targetIndex = 0
          var best = Infinity
          for (var k = 0; k < items.length; k++) {
            var mid = (items[k].offsetLeft || 0) + (items[k].offsetWidth || 0) / 2
            var dist = Math.abs(center - mid)
            if (dist < best) { best = dist; targetIndex = k }
          }
          var maxIndex = Math.max(0, tabs.length - 1)
          if (targetIndex < 0) targetIndex = 0
          if (targetIndex > maxIndex) targetIndex = maxIndex
          var targetId = tabs[targetIndex] ? tabs[targetIndex].id : 'plugins'
          if (targetId === effectiveActiveTab) { resetThumb(); return }
          switchFamilyTab(targetId)
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('pointermove', onMove, true)
          window.addEventListener('pointerup', onUp, true)
          window.addEventListener('pointercancel', onCancel, true)
        }
        dragCleanupRef.current = cancelDrag
      }

      function FamilySwitcher() {
        var tabs = familyTabList()
        var activeKey = effectiveActiveTab === 'plugins' ? 'plugins' : (effectiveActiveTab === 'skills' ? 'skills' : 'external')
        var metrics = thumbMetricsRef.current
        // 已测值直接进内联 style：重建 DOM 节点时滑块也不会坍缩；未测前不写 0px，交给 CSS 兜底。
        var rootStyle = metrics && typeof metrics.x === 'number' && typeof metrics.w === 'number' && metrics.w > 0
          ? { '--ps-fam-x': metrics.x + 'px', '--ps-fam-w': metrics.w + 'px' } : undefined
        return h('div', { className: 'ps-fam', role: 'tablist', 'aria-label': '轻装家族切换', 'data-active': activeKey, ref: famRootRef, style: rootStyle },
          h('div', { className: 'ps-fam-thumb', 'aria-hidden': 'true' }),
          tabs.map(function (tab) {
            var selected = tab.id === effectiveActiveTab
            return h('button', {
              key: tab.id, type: 'button', role: 'tab', id: 'ps-fam-tab-' + tab.id,
              className: 'ps-fam-item' + (selected ? ' is-active' : ''),
              'data-key': tab.id, 'aria-selected': selected ? 'true' : 'false',
              tabIndex: selected ? 0 : -1,
              onClick: function () {
                if (suppressClickRef.current) { suppressClickRef.current = false; return }
                switchFamilyTab(tab.id)
              },
              onPointerDown: startFamilyDrag,
              onKeyDown: function (event) {
                var key = event && event.key
                if (key !== 'ArrowLeft' && key !== 'ArrowRight') return
                if (event.preventDefault) event.preventDefault()
                var idx = 0
                for (var i = 0; i < tabs.length; i++) { if (tabs[i].id === effectiveActiveTab) idx = i }
                var next = key === 'ArrowLeft' ? (idx - 1 + tabs.length) % tabs.length : (idx + 1) % tabs.length
                switchFamilyTab(tabs[next].id)
                var root = famRootRef.current
                var nextBtn = root && root.querySelector ? root.querySelector('[data-key="' + tabs[next].id + '"]') : null
                if (nextBtn && typeof nextBtn.focus === 'function') { try { nextBtn.focus() } catch (_) { /* 聚焦失败不影响切换。 */ } }
              },
            }, h('span', { className: 'ps-fam-in' }, familyIcon(tab.id, 15, 'ps-fam-g'), h('span', null, tab.label)))
          }))
      }

      function embeddedActionsNode() {
        if (!comboExternal) return null
        var descriptor = embeddedTopActions
        if (!descriptor) return null
        var items = Array.isArray(descriptor.actions) ? descriptor.actions : []
        return h('div', { className: 'ps-fam-embedded', key: 'ps-fam-embedded-actions' },
          descriptor.summary ? h('span', { className: 'ps-fam-summary', title: typeof descriptor.summaryTitle === 'string' ? descriptor.summaryTitle : '' }, String(descriptor.summary)) : null,
          items.map(function (item, index) {
            if (!item || typeof item !== 'object') return null
            // 刷新已由宿主 Split Button 统一接管：全页只留 1 个「重新体检」。
            if (item.icon === 'refresh' || item.key === 'refresh') return null
            return h('button', {
              key: item.key || ('ps-embedded-' + index), type: 'button',
              className: 'ps-btn ps-btn-small' + (item.primary ? ' ps-btn-primary' : ''),
              disabled: item.disabled === true || loading || Boolean(busy),
              title: typeof item.title === 'string' ? item.title : '',
              onClick: function () { if (typeof item.onClick === 'function') { try { item.onClick() } catch (_) { /* 子插件动作异常不拖垮宿主。 */ } } },
            }, item.icon === 'undo' ? glyph('undo', 14) : item.icon === 'refresh' ? glyph('refresh', 14) : null, String(item.label || '动作'))
          }))
      }

      function scanSplitNode() {
        if (!hasFamilyTabs) return null
        var both = familyScanMode === 'both'
        var childLoading = Boolean(comboExternal && embeddedTopActions && embeddedTopActions.loading === true)
        var childBusy = Boolean(comboExternal && embeddedTopActions && (embeddedTopActions.loading === true || Boolean(embeddedTopActions.busy)))
        var scanLoading = loading || childLoading
        var scanDisabled = loading || Boolean(busy) || childBusy
        var menu = scanMenuOpen ? h('div', { className: 'ps-fam-menu', role: 'menu', key: 'ps-fam-menu' },
          h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': both ? 'false' : 'true', className: 'ps-fam-menuitem' + (both ? '' : ' is-checked'), onClick: function () { changeFamilyScanMode('current') } }, '仅体检当前页'),
          h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': both ? 'true' : 'false', className: 'ps-fam-menuitem' + (both ? ' is-checked' : ''), onClick: function () { changeFamilyScanMode('both') } }, '联合体检（插件 + 技能）'),
          h('div', { className: 'ps-fam-menusep', role: 'separator' }),
          h('button', { type: 'button', role: 'menuitem', className: 'ps-fam-menuitem', onClick: function () { setScanMenuOpen(false); runFamilyScan('both') } }, '立即一并体检插件与技能')) : null
        return h('div', { className: 'ps-fam-embedded ps-fam-splitwrap', key: 'ps-fam-scan', ref: scanMenuWrapRef },
          h('div', { className: 'ps-fam-splitgroup' },
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-small ps-fam-split-main',
              onClick: function () { runFamilyScan(familyScanMode) },
              disabled: scanDisabled,
              title: both ? '联合体检：同时刷新插件与技能两边账本' : '仅体检当前页（速度最快，互不拖慢）',
            }, glyph('refresh', 14, scanLoading ? 'ps-icon-spin' : ''), scanLoading ? '体检中…' : (both ? '联合体检' : '重新体检')),
            h('button', {
              type: 'button', className: 'ps-btn ps-btn-small ps-fam-split-caret',
              'aria-haspopup': 'menu', 'aria-expanded': scanMenuOpen ? 'true' : 'false', 'aria-label': '选择体检模式',
              onClick: function () { setScanMenuOpen(!scanMenuOpen) },
            }, glyph('chevron', 13))),
          menu)
      }

      function renderFamilySlot() {
        var render = ownerProps && typeof ownerProps.renderSlot === 'function' ? ownerProps.renderSlot : null
        if (!render) return h('div', { className: 'ps-slot-fallback' }, '当前宿主不支持扩展槽渲染，外部页面暂不可用。')
        try {
          return render(SLOT_SLIM_TABS, buildFamilyTabOwnerProps({
            slimEmbedded: true,
            slimHostVersion: selfVersions && selfVersions.selfVersion ? String(selfVersions.selfVersion) : '',
            slimSwitchTab: switchFamilyTab,
            slimSetTopActions: handleSetEmbeddedTopActions,
            slimHostRevision: hostRevision,
            slimSyncScanToken: syncScanToken,
            slimScanMode: familyScanMode,
            slimRequestHostRefresh: requestHostRefresh,
          }), { only: effectiveActiveTab })
        } catch (error) {
          return h('div', { className: 'ps-slot-fallback', role: 'alert' }, '外部页面加载失败：' + ((error && error.message) || '未知错误'))
        }
      }

      // 订阅扩展槽变化（存在性检查 + try/catch + 卸载彻底清理）。
      useEffect(function () {
        var slots = resolveSlots()
        if (!slots || typeof slots.subscribe !== 'function') return undefined
        var dispose = null
        try { dispose = slots.subscribe(SLOT_SLIM_TABS, function () { refreshExternalTabs() }) } catch (_) { return undefined }
        return function () { if (typeof dispose === 'function') { try { dispose() } catch (_) { /* 宿主清理异常不影响卸载。 */ } } }
      }, [])

      // 激活的外部 Tab 被动态卸载：自动切回插件态并清空已上报动作。
      useEffect(function () {
        if (!hasFamilyTabs) { if (activeFamilyTab !== 'plugins') { setActiveFamilyTab('plugins'); setEmbeddedTopActions(null) } setScanMenuOpen(false); return }
        if (activeFamilyTab !== 'plugins' && !externalTabs.some(function (tab) { return tab.id === activeFamilyTab })) {
          setActiveFamilyTab('plugins')
          setEmbeddedTopActions(null)
        }
      }, [hasFamilyTabs, activeFamilyTab, externalTabs])

      // 翻牌动效完成后自动归于干净静止态（不留中缝、不因后续重渲染重播）。
      useEffect(function () {
        if (!isFlipping) return undefined
        if (flipTimerRef.current) clearTimeout(flipTimerRef.current)
        flipTimerRef.current = setTimeout(function () {
          flipTimerRef.current = null
          setIsFlipping(false)
        }, 500)
        return function () {
          if (flipTimerRef.current) { clearTimeout(flipTimerRef.current); flipTimerRef.current = null }
        }
      }, [isFlipping, switchSeq])

      // 滑块位置 / 尺寸重算 + 真 Detent 顿挫滑动 + 落位轻沉提亮 + 卸载清理。
      useEffect(function () {
        if (!hasFamilyTabs) return undefined
        var root = famRootRef.current
        if (!root || typeof root.querySelector !== 'function' || !root.style) return undefined
        var apply = function () { measureThumb() }
        // 仅在真正支持 linear() 时写入 --ps-fam-ease，否则保留 CSS 里的贝塞尔兜底。
        var supportsLinear = false
        try { supportsLinear = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('transition-timing-function', 'linear(0, 1)') } catch (_) { supportsLinear = false }
        if (supportsLinear) { try { root.style.setProperty('--ps-fam-ease', familyDetentTiming()) } catch (_) { /* 写入失败保留 CSS 兜底。 */ } }
        var shouldSlide = switchSeq > 0 && lastAnimatedSeqRef.current !== switchSeq && !prefersReducedMotion()
        var fromMetrics = shouldSlide ? prevThumbMetricsRef.current : null
        var btn = root.querySelector('.ps-fam-item.is-active')
        var thumb = root.querySelector('.ps-fam-thumb')
        if (shouldSlide && btn && thumb && fromMetrics && typeof fromMetrics.x === 'number' && fromMetrics.w > 0) {
          var nextX = btn.offsetLeft || 0
          var nextW = btn.offsetWidth || 0
          lastAnimatedSeqRef.current = switchSeq
          prevThumbMetricsRef.current = null
          thumbMetricsRef.current = { x: nextX, w: nextW }
          if (fromMetrics.x !== nextX) {
            // 先把滑块置回旧位并强制 reflow，再切目标位：真 React 与重建 DOM 预览台均完整播放 260ms Detent 滑动！
            thumb.style.transition = 'none'
            root.style.setProperty('--ps-fam-x', fromMetrics.x + 'px')
            root.style.setProperty('--ps-fam-w', fromMetrics.w + 'px')
            void thumb.offsetWidth
            thumb.style.transition = ''
            root.style.setProperty('--ps-fam-x', nextX + 'px')
            root.style.setProperty('--ps-fam-w', nextW + 'px')
            seatThumb(switchSeq)
          } else {
            apply()
          }
        } else {
          if (switchSeq > 0) lastAnimatedSeqRef.current = switchSeq
          apply()
        }
        var timer = setTimeout(apply, 60)
        var onResize = function () { apply() }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('resize', onResize)
        var observer = null
        if (typeof ResizeObserver === 'function') { try { observer = new ResizeObserver(apply); observer.observe(root) } catch (_) { observer = null } }
        return function () {
          clearTimeout(timer)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('resize', onResize)
          if (observer && typeof observer.disconnect === 'function') { try { observer.disconnect() } catch (_) { /* 忽略。 */ } }
        }
      }, [hasFamilyTabs, effectiveActiveTab, externalTabs, switchSeq])

      // 卸载只走 cancelDrag()：纯清理，绝不提交切换、绝不在卸载后 setState。
      useEffect(function () {
        return function () {
          if (typeof dragCleanupRef.current === 'function') { try { dragCleanupRef.current() } catch (_) { /* 忽略。 */ } }
          if (suppressClickTimerRef.current) { clearTimeout(suppressClickTimerRef.current); suppressClickTimerRef.current = null }
        }
      }, [])

      useEffect(function () {
        if (!scanMenuOpen) return undefined
        var onKey = function (event) { if (event && event.key === 'Escape') setScanMenuOpen(false) }
        var onDown = function (event) {
          var wrap = scanMenuWrapRef.current
          if (wrap && event && event.target && typeof wrap.contains === 'function' && wrap.contains(event.target)) return
          setScanMenuOpen(false)
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('mousedown', onDown, true)
        return function () {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('mousedown', onDown, true)
        }
      }, [scanMenuOpen])

      // 报告迟到时补做一次跨 Tab 定位。
      useEffect(function () {
        // 延迟定位只在插件页执行：切到外部 Tab 期间不得偷偷跳视图。
        if (effectiveActiveTab !== 'plugins') return
        if (!pendingOwnerRef.current || !report || !Array.isArray(report.plugins)) return
        var ownerPlugin = pendingOwnerRef.current
        pendingOwnerRef.current = ''
        locateOwnerPlugin(ownerPlugin)
      }, [report, effectiveActiveTab])
      var detailState = useState(''), detailEntryId = detailState[0], setDetailEntryId = detailState[1]
      var drawerSleepConfirmState = useState(false), drawerSleepConfirm = drawerSleepConfirmState[0], setDrawerSleepConfirm = drawerSleepConfirmState[1]
      var highlightGroupState = useState(''), highlightOverlapGroupId = highlightGroupState[0], setHighlightOverlapGroupId = highlightGroupState[1]
      var slimSelectionState = useState({}), slimSelection = slimSelectionState[0], setSlimSelection = slimSelectionState[1]
      var slimConfirmState = useState(false), slimConfirmOpen = slimConfirmState[0], setSlimConfirmOpen = slimConfirmState[1]
      var slimIncludeSiblingsState = useState(false), slimIncludeSiblings = slimIncludeSiblingsState[0], setSlimIncludeSiblings = slimIncludeSiblingsState[1]
      var allChipState = useState('all'), allChip = allChipState[0], setAllChip = allChipState[1]
      // ===== 任务单 22 · 全部插件清单排序：Page 顶层无条件 Hook，懒初始化只读一次本机选择 =====
      var allSortState = useState(function () { return readAllSort() }), allSort = allSortState[0], setAllSort = allSortState[1]
      // ===== 任务单 21 · 体检强度 / 顶栏浮层 / 来源筛选：标准 React state，0 模块级可变状态 =====
      // 档位是「用户的选择」，报告是「后端按某一档扫出来的结果」，两者分开记账：
      // 调档只改选择并落盘，绝不自动重扫；差异由界面明确提示并给出显式重扫入口。
      var scanIntensityState = useState(function () { return normalizeScanIntensity(readScanIntensity()) }), scanIntensity = scanIntensityState[0], setScanIntensity = scanIntensityState[1]
      var reportIntensityState = useState(function () {
        var cached = loadCachedReport()
        if (cached && cached.summary && typeof cached.summary.scanIntensity === 'string') return normalizeScanIntensity(cached.summary.scanIntensity)
        return ''
      }), reportIntensity = reportIntensityState[0], setReportIntensity = reportIntensityState[1]
      var intensityMenuState = useState(false), intensityMenuOpen = intensityMenuState[0], setIntensityMenuOpen = intensityMenuState[1]
      var originFilterState = useState('all'), originFilter = originFilterState[0], setOriginFilter = originFilterState[1]
      var releaseState = useState({ checked: 0, failed: 0, failedPackages: [], warnings: [] }), releaseInfo = releaseState[0], setReleaseInfo = releaseState[1]
      var stageStepState = useState(0), stageStep = stageStepState[0], setStageStep = stageStepState[1]
      var alive = useRef(true), requestSerial = useRef(0), confirmRef = useRef(null), feedbackRef = useRef(null), actionErrorRef = useRef(null)
      var recheckTimersRef = useRef([])
      var busyAbortRef = useRef(null)
      var busyElapsedState = useState(0), busyElapsedMs = busyElapsedState[0], setBusyElapsedMs = busyElapsedState[1]
      // 仅在 busy 期间跑计时器；busy 清空或卸载时立刻 clearInterval，绝不泄漏。
      useEffect(function () {
        if (!busy) { setBusyElapsedMs(0); return undefined }
        var startedAt = Date.now()
        setBusyElapsedMs(0)
        if (typeof setInterval !== 'function') return undefined
        var elapsedTimer = setInterval(function () {
          if (alive.current) setBusyElapsedMs(Date.now() - startedAt)
        }, 1000)
        return function () { clearInterval(elapsedTimer) }
      }, [busy])
      var bodyScrollRef = useRef(null)
      var lastScanAtRef = useRef(0)
      var selfUpdateTimerRef = useRef(null)
      var checkupTimerRef = useRef(null)
      // 跨版本自动刷新去重表：key = 'liveVersion<-reportVersion'，同一对版本只自动刷新一次，绝不循环。
      var autoRefreshPairsRef = useRef({})
      var capsuleRef = useRef(null)
      var intensityDragRef = useRef(null)
      // 区分「从 localStorage 恢复的旧报告」与「本会话刚拉取的新报告」：仅对前者在快检口径矛盾时自动后台复验。
      var reportFromCacheRef = useRef(Boolean(report))

      function applyReport(nextReport, producedAt, opts) {
        // 仅在写操作成功回调显式传 { bumpHostRevision: true } 时递增 slimHostRevision；绝不靠闭包 busy 推断。
        if (opts && opts.bumpHostRevision === true) setHostRevision(function (current) { return current + 1 })
        reportFromCacheRef.current = false
        saveCachedReport(nextReport)
        var notice = observeRuntimeVersion(nextReport)
        if (notice) setUpgrade(notice)
        setReport(nextReport)
        setNowMs(Date.now())
        var sum = nextReport && nextReport.summary
        var tier = sum && typeof sum.scanIntensity === 'string'
          ? normalizeScanIntensity(sum.scanIntensity)
          : normalizeScanIntensity(producedAt || scanIntensity)
        setReportIntensity(tier)
      }

      /**
       * H9：任何会写入 / 覆盖 report 的动作（写路由、升级、深扫、保护、发布核对……）
       * 都先抢占同一个 epoch 并释放 loading：
       *  - 旧的在途 loadReport 因 serial 不匹配被丢弃，不会迟到覆盖新结果；
       *  - loading 有明确归属，不会因为旧响应被丢弃而永久卡住。
       */
      function claimActionEpoch() {
        requestSerial.current += 1
        setLoading(false)
        return requestSerial.current
      }

      /** 8 秒逃生口：中止在途写请求、作废旧请求编号、释放 busy 锁，并重新读取后端真实状态。 */
      function escapeBusyWait() {
        var pending = busyAbortRef.current
        busyAbortRef.current = null
        var isReadOnlyBusy = typeof busy === 'string' && (busy.indexOf('deep-scan:') === 0 || busy === 'batch-deep-scan' || busy.indexOf('check-update:') === 0 || busy === 'check-releases')
        claimActionEpoch()
        if (pending && typeof pending.abort === 'function') {
          try { pending.abort() } catch (_) { /* 请求已结束 */ }
        }
        setBusy('')
        setFeedback({
          kind: 'escape',
          message: isReadOnlyBusy ? '已停止等待当前任务响应' : '已停止等待热重载响应',
          hint: isReadOnlyBusy ? '正在重新读取当前最新体检状态…' : '配置文件可能已写入，正在重新读取当前真实状态…',
          benefit: '',
          snapshotId: null,
        })
        loadReport()
      }

      /** 旧 epoch 的回包不得再改界面；只有自己的 busy key 才清空，避免误清新动作的 busy。 */
      function releaseBusyKey(busyKey) {
        setBusy(function (current) { return current === busyKey ? '' : current })
      }

      function clearRecheckTimers() {
        recheckTimersRef.current.forEach(function (timer) { clearTimeout(timer) })
        recheckTimersRef.current.length = 0
      }

      /** 任务单 21 · 「定位未完整插件」：切到全部插件并激活「扫描未完整」芯片。 */
      function locateIncomplete() {
        // Clear other filters so the incomplete plugin set is never hidden by a
        // previously selected origin / era / search filter.
        setOriginFilter('all')
        setEraFilter('')
        setQuery('')
        setDebouncedQuery('')
        setAllChip('scan-incomplete')
        goView('all')
      }

      /** 任务单 25 · USER_PROTECT_UNAVAILABLE 自救：清空会隐藏保护区的筛选，再打开批量选择保护面板。 */
      function openProtectRescue() {
        setAllChip('all')
        setOriginFilter('all')
        setEraFilter('')
        setQuery('')
        setDebouncedQuery('')
        setProtectPanelOpen(true)
        goView('all')
      }

      /** 任务单 22 · 切换排序：只改本机状态并落盘，绝不发请求、不重置筛选、不重跑体检。 */
      function changeAllSort(next) {
        setAllSort(applyAllSort(next))
      }

      /** 任务单 22 · 总览 Top 5「查看全部插件 →」：清空旧筛选 + 直达 Token 用量排序。 */
      function goAllByTokens() {
        setAllChip('all')
        setOriginFilter('all')
        setEraFilter('')
        setQuery('')
        setDebouncedQuery('')
        setAllSort(applyAllSort('tokens'))
        goView('all')
      }

      /** 任务单 21 · 调整体检强度：只记录用户的选择并落盘，绝不自动触发全量重扫。 */
      function changeScanIntensity(next) {
        var tier = normalizeScanIntensity(next)
        setIntensityMenuOpen(false)
        if (tier === scanIntensity) return
        setScanIntensity(applyScanIntensity(tier))
      }

      function loadReport(overrideIntensity) {
        var tier = normalizeScanIntensity(typeof overrideIntensity === 'string' ? overrideIntensity : scanIntensity)
        if (tier !== scanIntensity) setScanIntensity(applyScanIntensity(tier))
        clearRecheckTimers()
        var serial = ++requestSerial.current
        setLoading(true); setLoadError(null)
        request('report?intensity=' + encodeURIComponent(tier), { timeoutMs: scanRequestTimeoutMs(tier) }).then(function (data) {
          if (!alive.current || serial !== requestSerial.current) return
          // 以后端实际产出的档位为准：老后端忽略 ?intensity 时恒为 standard，
          // 此时档位跟随实际结果，绝不出现「滑块显示极限、报告其实是标准」（红队 P1-2）。
          var actualTier = data && data.summary && typeof data.summary.scanIntensity === 'string'
            ? normalizeScanIntensity(data.summary.scanIntensity)
            : 'standard'
          if (actualTier !== tier) setScanIntensity(applyScanIntensity(actualTier))
          applyReport(data, actualTier); setLoading(false); setConfirmOpen(false); setSleepConfirm(''); setActionError(null); setCopyStatus(''); setUpgradeNotices({})
          setOverlapConfirmGroupId(''); setOverlapSelection({}); setSlimConfirmOpen(false)
          setFeedback(function (current) {
            return current && current.kind === 'escape'
              ? Object.assign({}, current, { message: '已核对当前最新状态', hint: '页面已同步到当前 DSH 的真实配置与运行状态。' })
              : current
          })
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current || serial !== requestSerial.current) return
          lastScanAtRef.current = 0
          // 重扫失败时保留用户所选档位；报告仍是旧档，界面会明确标注两者差异。
          setLoadError(error); setLoading(false)
          setOverlapConfirmGroupId(''); setOverlapSelection({}); setSlimConfirmOpen(false)
          setFeedback(function (current) { return current && current.kind === 'escape' ? null : current })
        })
      }

      useEffect(function () {
        alive.current = true
        return function () { alive.current = false; clearRecheckTimers(); clearSkillPromoTimer(); if (selfUpdateTimerRef.current) clearTimeout(selfUpdateTimerRef.current); if (checkupTimerRef.current) clearTimeout(checkupTimerRef.current) }
      }, [])
      useEffect(function () {
        // 面板自己也要能拿到实时 selfVersion：跨版本升级后标题栏立刻显示当前运行版本。
        // 「开机快检」开关关闭时不会发出任何请求，既有契约不变。
        var timer = setTimeout(function () {
          if (!alive.current) return
          runAutoQuickCheckOnce()
        }, QUICK_CHECK_DELAY_MS)
        return function () { clearTimeout(timer) }
      }, [])
      useEffect(function () {
        // 实时 Star 数：缓存 fresh 时零请求；否则延迟一次静默拉取，失败 / 离线 / stars:null 一律完全静默。
        var cachedStars = readGithubStarsCache(Date.now())
        if (cachedStars && cachedStars.fresh === true) return undefined
        var cancelled = false
        var timer = setTimeout(function () {
          if (cancelled) return
          var request = null
          try {
            request = fetch(API_BASE + 'github-stars', { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } })
          } catch (_) { return }
          if (!request || typeof request.then !== 'function') return
          request.then(function (response) {
            if (!response || response.ok !== true) return null
            return response.json()
          }).then(function (payload) {
            if (cancelled) return
            if (!payload || payload.ok !== true || !isValidStarCount(payload.stars)) return
            var nowTs = Date.now()
            var serverTs = typeof payload.fetchedAt === 'string' ? Date.parse(payload.fetchedAt) : NaN
            var cacheTs = payload.stale === true
              ? (Number.isFinite(serverTs) ? serverTs : 0)
              : (Number.isFinite(serverTs) ? Math.min(serverTs, nowTs) : nowTs)
            setStarCount(payload.stars)
            writeGithubStarsCache(payload.stars, cacheTs)
          }).catch(function () { /* 静默忽略：绝不设 error、绝不弹横幅、绝不清空已有缓存值。 */ })
        }, GITHUB_STARS_DELAY_MS)
        return function () { cancelled = true; clearTimeout(timer) }
      }, [])
      useEffect(function () {
        var unsubscribe = subscribeQuickCheck(function (next) { if (alive.current) setQuick(next) })
        return function () { unsubscribe() }
      }, [])
      useEffect(function () {
        if (!report || !report.generatedAt) return
        setNowMs(Date.now())
        var timer = setInterval(function () {
          if (alive.current) setNowMs(Date.now())
        }, 30000)
        return function () { clearInterval(timer) }
      }, [report && report.generatedAt])
      useEffect(function () { if (confirmOpen && confirmRef.current && typeof confirmRef.current.focus === 'function') confirmRef.current.focus() }, [confirmOpen])
      useEffect(function () {
        if (!feedback || !feedbackRef.current) return
        var node = feedbackRef.current
        if (typeof node.focus === 'function') node.focus()
        if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }, [feedback])
      useEffect(function () {
        if (!actionError || !actionErrorRef.current) return
        var node = actionErrorRef.current
        if (typeof node.focus === 'function') node.focus()
        if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }, [actionError])
      useEffect(function () {
        if (!query) { setDebouncedQuery(''); return }
        var timer = setTimeout(function () { setDebouncedQuery(query) }, 180)
        return function () { clearTimeout(timer) }
      }, [query])
      // 详情抽屉：Escape 关闭（遮罩点击与 × 关闭由组件自身处理）。
      useEffect(function () {
        if (!detailEntryId) return
        function onKeyDown(event) {
          if (event && event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            setDetailEntryId('')
          }
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
        document.addEventListener('keydown', onKeyDown)
        return function () { document.removeEventListener('keydown', onKeyDown) }
      }, [detailEntryId])
      // 顶栏体检强度浮层：点击外部或按 Escape 关闭（监听挂在无条件执行的 Page
      // 层，避免任何组件在条件分支里调用 Hook）。
      useEffect(function () {
        if (!intensityMenuOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        function onDocDown(event) {
          var node = capsuleRef.current
          var target = event && event.target
          // 整树替换 DOM 的宿主（本地预览 shim）会在同一次点击继续冒泡到 document
          // 之前完成重渲染：此时 target 已脱离文档，绝不是「点击外部」，忽略即可。
          if (target && target.isConnected === false) return
          if (node && target && typeof node.contains === 'function' && node.contains(target)) return
          setIntensityMenuOpen(false)
        }
        function onKeyDown(event) {
          if (event && event.key === 'Escape') {
            setIntensityMenuOpen(false)
            // Escape 属键盘操作：把焦点还给胶囊按钮，避免焦点掉进松散的浮层里。
            var raw = capsuleRef.current
            var button = raw && typeof raw.querySelector === 'function' ? raw.querySelector('.ps-intensity-capsule') : null
            if (button && typeof button.focus === 'function') {
              try { button.focus() } catch (_) { /* 忽略焦点失败 */ }
            }
          }
        }
        document.addEventListener('mousedown', onDocDown)
        document.addEventListener('click', onDocDown)
        document.addEventListener('keydown', onKeyDown)
        return function () {
          document.removeEventListener('mousedown', onDocDown)
          document.removeEventListener('click', onDocDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [intensityMenuOpen])
      // Re-apply an in-flight slider drag after every Page re-render (auto
      // quick-check / 30s clock). Layout effect avoids a one-frame flash in real
      // React; hosts without useLayoutEffect fall back to useEffect.
      useLayoutEffect(function () {
        var drag = intensityDragRef.current
        if (drag && drag.active && typeof drag.reapply === 'function') drag.reapply()
      })

      function guardScanClick() {
        var now = Date.now()
        if (now - lastScanAtRef.current < 400) return false
        lastScanAtRef.current = now
        return true
      }

      function refresh() {
        if (!guardScanClick()) return
        clearRecheckTimers(); setFeedback(null); setSleepConfirm(''); setCopyStatus(''); loadReport()
      }

      function recheckEntryIds(kind, payload, data) {
        var source = kind === 'toggle' ? [payload.entryId] : kind === 'sleep-idle' ? payload.entryIds : kind === 'undo' ? (Array.isArray(data.entries) ? data.entries : data.applied) : []
        if (!Array.isArray(source)) return []
        return source.map(function (entry) { return typeof entry === 'string' ? entry : entry && entry.entryId }).filter(function (entryId, index, ids) {
          return typeof entryId === 'string' && entryId && ids.indexOf(entryId) === index
        })
      }

      function recheckHotReload(entryIds) {
        var serial = ++requestSerial.current
        request('report?intensity=' + encodeURIComponent(scanIntensity)).then(function (nextReport) {
          if (!alive.current || serial !== requestSerial.current) return
          var nextPlugins = Array.isArray(nextReport.plugins) ? nextReport.plugins : []
          var settled = entryIds.every(function (entryId) {
            var plugin = nextPlugins.filter(function (item) { return item.entryId === entryId })[0]
            return Boolean(plugin) && plugin.pendingRestart !== true
          })
          if (!settled) return
          clearRecheckTimers()
          applyReport(nextReport); setActionError(null)
          setFeedback(function (current) {
            if (!current) return current
            var benefit = typeof current.benefit === 'string' ? current.benefit.replace('生效后，预计常驻工具减少 ', '常驻工具已减少 ') : current.benefit
            return Object.assign({}, current, { hint: '配置已在当前会话自动热生效，无需重启 DSH（建议新开会话以获得更佳前缀缓存命中）。', benefit: benefit })
          })
        }).catch(function () { /* 静默复核失败不打断当前反馈，剩余一次仍会按原计划执行。 */ })
      }

      function scheduleHotReloadRechecks(entryIds) {
        if (!entryIds.length) return
        ;[2500, 5500].forEach(function (delay) {
          var timer = setTimeout(function () {
            var index = recheckTimersRef.current.indexOf(timer)
            if (index !== -1) recheckTimersRef.current.splice(index, 1)
            recheckHotReload(entryIds)
          }, delay)
          recheckTimersRef.current.push(timer)
        })
      }

      function operate(kind, payload, busyKey, options) {
        var settings = options && typeof options === 'object' ? options : {}
        if (busy) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var beforeReport = report
        setBusy(busyKey); setActionError(null)
        // Carry the current slider tier so the write response report matches it.
        var wirePayload = Object.assign({}, payload, { intensity: scanIntensity })
        var abortHandle = null
        if (typeof AbortController === 'function') {
          try { abortHandle = new AbortController() } catch (_) { abortHandle = null }
        }
        busyAbortRef.current = abortHandle
        request(kind, { method: 'POST', body: JSON.stringify(wirePayload), timeoutMs: scanRequestTimeoutMs(scanIntensity), signal: abortHandle ? abortHandle.signal : undefined }).then(function (data) {
          if (!alive.current || serial !== requestSerial.current) return
          if (data.report) applyReport(data.report, undefined, { bumpHostRevision: true })
          var message = data.message || '操作已完成'
          var benefit = ''
          if (kind === 'toggle' && data.applied) {
            var toggleBeforePlugins = beforeReport && Array.isArray(beforeReport.plugins) ? beforeReport.plugins : []
            var beforePlugin = toggleBeforePlugins.filter(function (plugin) { return plugin.entryId === data.applied.entryId })[0]
            var cancelledPending = data.applied.cancelledPending === true
            if (typeof data.applied.cancelledPending === 'undefined' && beforePlugin) {
              cancelledPending = beforePlugin.pendingRestart === true && data.applied.disabled === (beforePlugin.enabled !== true)
            }
            message = data.changed === false ? data.applied.name + ' 的配置里本来就是目标状态，本次没有写入文件' : cancelledPending ? data.applied.name + (data.applied.disabled ? ' 已取消待唤醒配置' : ' 已取消待休眠配置') : data.applied.name + (data.applied.disabled ? ' 已配置休眠' : ' 已配置唤醒')
          } else if (kind === 'sleep-idle') {
            var beforeSummary = beforeReport && beforeReport.summary || {}
            var afterSummary = data.report && data.report.summary || {}
            var beforePlugins = beforeReport && Array.isArray(beforeReport.plugins) ? beforeReport.plugins : []
            var selectedPlugins = beforePlugins.filter(function (plugin) { return payload.entryIds.indexOf(plugin.entryId) !== -1 })
            var tools = Math.max(0, number(beforeSummary.alwaysLoadedTools) - number(afterSummary.alwaysLoadedTools))
            var tokens = Math.max(0, number(beforeSummary.alwaysLoadedTokens) - number(afterSummary.alwaysLoadedTokens))
            if (!tools || !tokens) {
              // 后端 before/after delta 为 0 时（共享工具仍由未选中启用插件提供，或 effectiveNow=false 尚未生效），
              // 不再按插件逐行相加 alwaysLoaded*；用与休眠减负视图一致的口径按「剩余启用提供者」精确估算。
              // delta 非零仍以后端总账差值为准，不覆盖后端结论。
              var estimated = computeSelectionSavings(selectedPlugins, number(beforeSummary.alwaysLoadedTokens), beforePlugins)
              if (!tools) tools = estimated.savedTools
              if (!tokens) tokens = estimated.savedTokens
            }
            message = '已配置休眠 ' + formatNumber(data.count) + ' 个' + (settings.label || '吃灰插件')
            benefit = (data.effectiveNow === false ? '生效后，预计常驻工具减少 ' : '常驻工具减少 ') + formatNumber(tools) + ' 个，每轮省约 ' + formatNumber(tokens) + ' tokens'
          }
          setFeedback({ kind: kind, message: message, hint: data.hotReloadHint || '', benefit: benefit, snapshotId: kind === 'undo' ? null : data.snapshotId || null })
          setConfirmOpen(false); setSleepConfirm(''); setSlimConfirmOpen(false)
          setOverlapConfirmGroupId(''); setOverlapSelection({}); setBusy('')
          runQuickCheck()
          if (data.changed === true && data.effectiveNow === false) scheduleHotReloadRechecks(recheckEntryIds(kind, payload, data))
        }).catch(function (error) {
          if (!alive.current || serial !== requestSerial.current) return
          if (busyAbortRef.current === abortHandle) busyAbortRef.current = null
          if (error && error.code === 'USER_CANCELLED') { releaseBusyKey(busyKey); return }
          if (error && typeof error === 'object') error.operation = kind
          setActionError(error); releaseBusyKey(busyKey)
        }).then(function () {
          if (busyAbortRef.current === abortHandle) busyAbortRef.current = null
          if (alive.current && serial === requestSerial.current) releaseBusyKey(busyKey)
        }, function () {
          if (busyAbortRef.current === abortHandle) busyAbortRef.current = null
          if (alive.current && serial === requestSerial.current) releaseBusyKey(busyKey)
        })
      }

      function deepScan(plugin) {
        if (busy || !plugin || plugin.scanIncomplete !== true || plugin.status === 'sleeping' || plugin.status === 'unloaded' || plugin.protected === true || plugin.userProtected === true) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var name = plugin.name || plugin.entryId
        setActionError(null); setFeedback(null); setSleepConfirm(''); setConfirmOpen(false)
        setBusy('deep-scan:' + plugin.entryId)
        // max 档下单插件深扫与批量深扫保持一致，避免被后端默认降回 deep 档。
        var targetTier = scanIntensity === 'max' ? 'max' : 'deep'
        request('deep-scan', { method: 'POST', body: JSON.stringify({ entryId: plugin.entryId, intensity: targetTier, mainIntensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity, 1) }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('deep-scan:' + plugin.entryId); return }
          var nextSummary = data.report && data.report.summary || summary
          var message
          if (data.scanComplete === true && data.status === 'idle-heavy') {
            message = name + ' 已完成深度扫描，确认' + windowLabel(nextSummary) + ' 0 次调用，已纳入「建议休眠」'
          } else if (data.scanComplete === true && data.status === 'active-heavy') {
            message = name + ' 已完成深度扫描，识别到近期有调用记录，已归入「常用工具」'
          } else if (data.scanComplete === true) {
            message = name + ' 已完成深度扫描，源码扫描已完整'
          } else {
            message = name + ' 已执行深度扫描，但仍存在未覆盖文件：' + (data.scanReason || '请按需手动决定是否休眠')
          }
          if (data.report) applyReport(data.report)
          else loadReport()
          setFeedback({ kind: 'deep-scan', message: message, hint: '', benefit: '', snapshotId: null })
          setBusy('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current) return
          if (serial === requestSerial.current) setActionError(error)
          releaseBusyKey('deep-scan:' + plugin.entryId)
        })
      }

      /** 任务单 21 · 顶部一键批量深度扫描（复用既有 deep-scan 路由，0 新增路由）。 */
      function batchDeepScan(entryIds) {
        if (busy || !Array.isArray(entryIds) || !entryIds.length) return
        var ids = []
        entryIds.forEach(function (id) { if (typeof id === 'string' && id && ids.indexOf(id) === -1 && ids.length < 30) ids.push(id) })
        if (!ids.length) return
        var tier = scanIntensity === 'max' ? 'max' : 'deep'
        clearRecheckTimers()
        var serial = claimActionEpoch()
        setBusy('deep-scan:batch'); setActionError(null)
        request('deep-scan', {
          method: 'POST', body: JSON.stringify({ entryIds: ids, intensity: tier, mainIntensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity, ids.length),
        }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('deep-scan:batch'); return }
          if (data && data.report) applyReport(data.report)
          else loadReport()
          var done = number(data && data.completedCount)
          var truncated = number(data && data.truncatedCount)
          var failed = number(data && data.failedCount)
          var message = '已完成 ' + formatNumber(ids.length) + ' 个插件的深度扫描：完整 ' + formatNumber(done) + ' 个'
          if (truncated) message += '，仍有 ' + formatNumber(truncated) + ' 个含超大文件未覆盖'
          if (failed) message += '，失败 ' + formatNumber(failed) + ' 个'
          setFeedback({ kind: 'deep-scan', message: message, hint: '', benefit: '', snapshotId: null })
          setBusy('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current) return
          if (serial === requestSerial.current) {
            if (error && typeof error === 'object') error.operation = 'deep-scan'
            setActionError(error)
          }
          releaseBusyKey('deep-scan:batch')
        })
      }

      // 一键升级：走宿主内置的 pluginManager.updateBundle，成功后刷新面板并重跑快检（自动消掉左侧角标）。
      function upgradePlugin(plugin) {
        if (busy || !plugin || typeof plugin.entryId !== 'string' || !plugin.entryId) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var entryId = plugin.entryId
        var name = plugin.name || entryId
        var fromVersion = typeof plugin.version === 'string' && plugin.version ? plugin.version : '未知版本'
        setBusy('upgrade:' + entryId)
        setActionError(null)
        request('upgrade', { method: 'POST', body: JSON.stringify({ entryId: entryId, intensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity, 1) + 30000 }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('upgrade:' + entryId); return }
          var toVersion = typeof data.to === 'string' && data.to
            ? data.to
            : typeof data.version === 'string' && data.version ? data.version : '新版本'
          // changed === false 代表宿主明确告知「本次没有任何改动」，此时绝不能再拼「已从 vA 升级到 vB」（Kimi 审计 P1-1）。
          var unchanged = data.changed === false
          var message = unchanged
            ? name + ' 当前已是最新版本，无需升级'
            : '已将 ' + name + ' 从 v' + fromVersion + ' 升级到 v' + toVersion
          var hint = typeof data.hint === 'string' ? data.hint : ''
          if (data.report) applyReport(data.report, undefined, { bumpHostRevision: true })
          setUpgradeNotices(function (current) {
            var next = Object.assign({}, current)
            next[entryId] = { status: 'success', message: message, hint: hint }
            return next
          })
          setFeedback({ kind: 'upgrade', message: message, hint: hint, benefit: '', snapshotId: null })
          setBusy('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('upgrade:' + entryId); return }
          // H9：失败也必须带上 operation，错误分类才认得出这是一次升级尝试（否则会谎称「未修改任何配置」）。
          if (error && typeof error === 'object') error.operation = 'upgrade'
          var code = error && typeof error.code === 'string' ? error.code : ''
          var reason = upgradeErrorMessage(code) || readableError(error, '插件升级失败，请稍后重试')
          // 刷新失败 / 结果未知时，轻装无法断言插件仍是原版本，只能诚实地说「待确认」（Kimi 审计 P1-3）。
          var uncertain = isUncertainUpgrade(code)
          setUpgradeNotices(function (current) {
            var next = Object.assign({}, current)
            next[entryId] = { status: 'error', code: code, message: reason, hint: uncertain ? UNCERTAIN_UPGRADE_HINT : '插件仍保持原版本，没有被改动。' }
            return next
          })
          setActionError(error)
          setBusy('')
        })
      }

      // 单插件升级检测：强制向 npm 重新拉一次 packument，实时判定是否存在适配当前 DSH 的新版。
      function checkPluginUpdate(plugin) {
        if (busy || !plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var entryId = plugin.entryId
        var name = plugin.name.trim()
        setBusy('check-update:' + entryId)
        setActionError(null)
        setUpgradeNotices(function (current) {
          if (!current || !Object.prototype.hasOwnProperty.call(current, entryId)) return current
          var next = Object.assign({}, current)
          delete next[entryId]
          return next
        })
        request('check-releases', { method: 'POST', body: JSON.stringify({ packages: [name], force: true, intensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity) }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('check-update:' + entryId); return }
          if (data && data.report) applyReport(data.report)
          var nextReport = (data && data.report) || report
          var nextPlugins = nextReport && Array.isArray(nextReport.plugins) ? nextReport.plugins : []
          var target = nextPlugins.filter(function (item) { return item.entryId === entryId })[0]
          var status = target && typeof target.compatibleUpdateStatus === 'string' ? target.compatibleUpdateStatus : 'unchecked'
          var version = target && typeof target.compatibleUpdateVersion === 'string' ? target.compatibleUpdateVersion : ''
          var message = status === 'available'
            ? name + ' 存在适配当前 DSH 的新版 v' + version
            : status === 'none'
              ? name + ' 暂无适配当前 DSH 的新版本，建议先休眠或直接向作者反馈'
              : name + ' 的新版查询暂未给出明确结论，可稍后重试'
          var hint = status === 'available'
            ? '点击「一键升级到 v' + version + '」即可由 DSH 官方插件管理器完成升级。'
            : status === 'none'
              ? '诊断框里已高亮「一键去仓库提适配 Issue ↗」，点开就是写好的中英对照 Issue。'
              : ''
          setFeedback({ kind: 'check-update', message: message, hint: hint, benefit: '', snapshotId: null })
          setBusy('')
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('check-update:' + entryId); return }
          if (error && typeof error === 'object') error.operation = 'check-update'
          setActionError(error)
          setBusy('')
        })
      }

      function undo(snapshotId, mode) {
        var payload = {}
        if (snapshotId) payload.snapshotId = snapshotId
        if (mode) payload.mode = mode
        operate('undo', payload, 'undo')
      }

      function copyPatchPath(path) {
        if (!path) return
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(path).then(function () { setCopyStatus('路径已复制') }).catch(function () { setCopyStatus('复制失败，请手动选中下方路径复制') })
        } else setCopyStatus('请手动选中下方路径复制')
      }

      function copyCommand(command) {
        if (!command) return
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(command).then(function () {
            setCopiedCommand(command)
            setTimeout(function () {
              setCopiedCommand(function (current) { return current === command ? '' : current })
            }, 2200)
          }).catch(function () { setCopyStatus('复制失败，请手动选中上方命令复制') })
        } else setCopyStatus('复制失败，请手动选中上方命令复制')
      }

      // 一键复制轻装自身的官方更新命令：只复制，绝不静默自毁、不动正在运行的自身。
      function copySelfUpdateCommand(command) {
        var target = command || (typeof selfUpdate.command === 'string' ? selfUpdate.command : '') || selfUpdateCommand(selfUpdate.targetVersion)
        if (!target) return
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(target).then(function () {
            setSelfUpdate(function (current) { return Object.assign({}, current, { copied: true, error: '' }) })
            if (selfUpdateTimerRef.current) clearTimeout(selfUpdateTimerRef.current)
            selfUpdateTimerRef.current = setTimeout(function () {
              setSelfUpdate(function (current) { return Object.assign({}, current, { copied: false }) })
            }, 2000)
          }).catch(function () { setSelfUpdate(function (current) { return Object.assign({}, current, { copied: false, error: '复制失败，请手动复制升级命令' }) }) })
        } else setSelfUpdate(function (current) { return Object.assign({}, current, { copied: false, error: '当前环境不支持自动复制，请手动复制升级命令' }) })
      }

      function toggleQuickCheck(nextEnabled) {
        setAutoQuickCheckEnabled(nextEnabled === true)
        setQuick(getQuickCheckSnapshot())
      }

      // ===== npm 核对：统一收敛成一个入口，同时服务「核对代际」与「检查轻装更新」 =====
      function applyReleasePayload(data) {
        var resolved = number(data && data.resolvedCount)
        var cached = number(data && data.cachedCount)
        var failed = number(data && data.failedCount)
        var failedPackages = Array.isArray(data && data.failedPackages) ? data.failedPackages : []
        var warnings = Array.isArray(data && data.warnings) ? data.warnings.filter(function (w) { return typeof w === 'string' && w.trim() !== '' }) : []
        var checked = resolved + cached
        setReleaseInfo({ checked: checked, failed: failed, failedPackages: failedPackages, warnings: warnings })
        // checked 必须一起回传：少了它，提示语会把「已核对 N 个插件」永远显示成 0。
        return { checked: checked, resolved: resolved, cached: cached, failed: failed, failedPackages: failedPackages, warnings: warnings }
      }

      // 「仅重试失败的 Y 项」：只把失败包名交给 check-releases，已成功的绝不重复查询。
      function retryFailedPackages(failedPackages) {
        var payload = Object.assign({}, buildFailedRetryRequest(failedPackages), { intensity: scanIntensity })
        if (!payload) return
        if (busy) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        setBusy('check-releases')
        setActionError(null)
        request('check-releases', { method: 'POST', body: JSON.stringify(payload), timeoutMs: scanRequestTimeoutMs(scanIntensity) }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('check-releases'); return }
          if (data && data.report) applyReport(data.report)
          var info = applyReleasePayload(data)
          setFeedback({
            kind: 'check-releases',
            message: '已重试 ' + formatNumber(payload.packages.length) + ' 个失败项',
            hint: info.failed > 0 ? '仍有 ' + formatNumber(info.failed) + ' 个暂未取得元数据，可稍后再试。' : '全部失败项都已核对完成。',
            benefit: '', snapshotId: null,
          })
          setBusy('')
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('check-releases'); return }
          setActionError(error); setBusy('')
        })
      }

      function checkReleases() {
        if (busy) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var isRecheck = Boolean(report && report.summary && report.summary.releaseCacheCheckedAt)
        setBusy('check-releases')
        setActionError(null)
        request('check-releases', { method: 'POST', body: JSON.stringify(isRecheck ? { force: true, intensity: scanIntensity } : { intensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity) }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('check-releases'); return }
          if (data && data.report) applyReport(data.report)
          var info = applyReleasePayload(data)
          var cacheWriteFailed = info.warnings.some(function (w) { return w.indexOf('写入失败') >= 0 })
          var hints = []
          if (info.failed > 0) hints.push('另有 ' + formatNumber(info.failed) + ' 个插件暂时没能从 npm 取到元数据（可能未发布到 npm 或网络受限），可点上方「仅重试失败的 N 项」。')
          else if (info.checked === 0) hints.push('当前没有可核对的插件。')
          if (info.warnings.length > 0) hints.push(info.warnings.join('；'))
          var cacheNote = cacheWriteFailed ? '（本地缓存写入失败，本次结果仅在当前进程内有效）' : '，已永久缓存'
          setFeedback({ kind: 'check-releases', message: '已核对 ' + formatNumber(info.checked) + ' 个插件的 npm 发布日期' + cacheNote, hint: hints.join(' '), benefit: '', snapshotId: null })
          setBusy('')
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('check-releases'); return }
          setActionError(error); setBusy('')
        })
      }

      // ===== 轻装一键自更新：检查更新 → 一键升级到 vX.Y.Z =====
      function checkSelfUpdate() {
        if (selfUpdateCheckInFlight) return
        selfUpdateCheckInFlight = true
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var payload = Object.assign({}, buildSelfUpdateCheckRequest(), { intensity: scanIntensity })
        // 轻量自检：只锁顶栏那一个小胶囊，绝不设全局 busy、绝不弹 3 步体检进度条、绝不让全页卡片脉冲。
        setSelfUpdate(function (current) { return Object.assign({}, current, { status: 'checking', error: '' }) })
        // 检查更新不占 busy：等待期间用户点「重新体检」会 bump epoch。此时要退掉 checking 状态，
        // 否则顶栏胶囊会永远停在「检测中…」。
        function resetSelfUpdateAfterStaleEpoch() {
          setSelfUpdate(function (current) {
            return current && current.status === 'checking' ? Object.assign({}, current, { status: 'idle', error: '' }) : current
          })
        }
        request('check-releases', { method: 'POST', body: JSON.stringify(payload), lightweight: true, timeoutMs: REQUEST_TIMEOUT_LONG_MS }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { resetSelfUpdateAfterStaleEpoch(); return }
          if (data && data.report) {
            applyReport(data.report)
          } else if (data && data.selfUpdate) {
            // 静默合并：使用函数式更新避免并发写操作被旧闭包覆盖，同步更新缓存。
            setReport(function (current) {
              if (!current || !current.summary) return current
              var nextSummary = Object.assign({}, current.summary, { selfUpdate: data.selfUpdate })
              if (typeof data.selfUpdate.latestVersion === 'string' && data.selfUpdate.latestVersion) {
                nextSummary.selfLatestVersion = data.selfUpdate.latestVersion
              }
              if (typeof data.selfUpdate.hasUpdate === 'boolean') {
                nextSummary.selfUpdateAvailable = data.selfUpdate.hasUpdate
              }
              if (typeof data.selfUpdate.canDirectUpgrade === 'boolean') {
                nextSummary.canDirectUpgrade = data.selfUpdate.canDirectUpgrade
              }
              var merged = Object.assign({}, current, { summary: nextSummary })
              try { saveCachedReport(merged) } catch (_) { /* 缓存写失败不影响界面 */ }
              return merged
            })
          }
          var nextReport = (data && data.report) || report
          var info = (data && data.selfUpdate) || (nextReport && nextReport.summary && nextReport.summary.selfUpdate)
          info = info && typeof info === 'object' ? info : null
          var canDirect = info && typeof info.canDirectUpgrade === 'boolean' ? info.canDirectUpgrade : undefined
          var failedCount = number(data && data.failedCount)
          var resolvedCount = number(data && data.resolvedCount)
          var firstWarning = Array.isArray(data && data.warnings) && typeof data.warnings[0] === 'string' && data.warnings[0].trim()
            ? data.warnings[0].trim()
            : ''
          if (info && info.restartRequired === true) {
            var installedVersion = typeof info.installedVersion === 'string' && info.installedVersion.trim()
              ? info.installedVersion.trim()
              : (typeof info.targetVersion === 'string' && info.targetVersion.trim()
                ? info.targetVersion.trim()
                : (typeof info.latestVersion === 'string' ? info.latestVersion.trim() : ''))
            setSelfUpdate({
              status: 'restart', error: '', targetVersion: installedVersion, installedVersion: installedVersion,
              canDirectUpgrade: canDirect,
              command: '',
              message: installedVersion ? 'v' + installedVersion + ' 已安装，重启 DSH 生效' : '新版本已安装，重启 DSH 生效',
              copied: false,
            })
          } else if (info && info.hasUpdate === true) {
            var targetVersion = typeof info.targetVersion === 'string' ? info.targetVersion.trim() : ''
            if (!targetVersion && typeof info.compatibleLatestVersion === 'string') targetVersion = info.compatibleLatestVersion.trim()
            setSelfUpdate({
              status: 'available', error: '', targetVersion: targetVersion,
              canDirectUpgrade: canDirect,
              command: typeof info.upgradeCommand === 'string' ? info.upgradeCommand : selfUpdateCommand(targetVersion),
              message: '', copied: false,
            })
          } else if (failedCount > 0 && resolvedCount === 0) {
            setSelfUpdate({
              status: 'error',
              error: firstWarning || '无法连接 npm 检查更新，请稍后重试',
              targetVersion: '',
              canDirectUpgrade: canDirect,
              command: '',
              message: '',
              copied: false,
            })
          } else {
            setSelfUpdate({ status: 'latest', error: '', targetVersion: '', canDirectUpgrade: canDirect, command: '', message: '已是最新 ✓', copied: false })
          }
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { resetSelfUpdateAfterStaleEpoch(); return }
          var message = readableError(error, '检查轻装更新失败，请稍后重试')
          setSelfUpdate(function (current) { return Object.assign({}, current, { status: 'error', error: message }) })
        }).then(function () { selfUpdateCheckInFlight = false }, function () { selfUpdateCheckInFlight = false })
      }
      function upgradeSelf() {
        if (busy) return
        clearRecheckTimers()
        var targetVersion = typeof selfUpdate.targetVersion === 'string' ? selfUpdate.targetVersion.trim() : ''
        // 用户没点过「检查更新」时，顶栏也可能直接依据报告里的 selfUpdate 亮起「一键更新到 vX.Y.Z」。
        // 此时目标版本必须从报告里取，绝不允许构造一个空版本升级请求。
        if (!targetVersion) {
          var reportInfo = report && report.summary && report.summary.selfUpdate
          if (reportInfo && typeof reportInfo === 'object') {
            var candidate = typeof reportInfo.targetVersion === 'string' && reportInfo.targetVersion.trim()
              ? reportInfo.targetVersion.trim()
              : typeof reportInfo.compatibleLatestVersion === 'string' && reportInfo.compatibleLatestVersion.trim()
                ? reportInfo.compatibleLatestVersion.trim()
                : typeof reportInfo.latestVersion === 'string' ? reportInfo.latestVersion.trim() : ''
            if (candidate && reportInfo.hasUpdate !== false) targetVersion = candidate
          } else if (report && report.summary && report.summary.selfUpdateAvailable === true && typeof report.summary.selfLatestVersion === 'string') {
            targetVersion = report.summary.selfLatestVersion.trim()
          }
        }
        var payload = Object.assign({}, buildSelfUpgradeRequest(targetVersion), { intensity: scanIntensity })
        if (!payload) {
          setSelfUpdate(function (current) { return Object.assign({}, current, { status: 'error', error: '没有可用的目标版本号，请先点「检查更新」。' }) })
          return
        }
        var serial = claimActionEpoch()
        setBusy('upgrade-self')
        setActionError(null)
        setSelfUpdate(function (current) { return Object.assign({}, current, { status: 'upgrading', error: '' }) })
        request('upgrade', { method: 'POST', body: JSON.stringify(payload), timeoutMs: scanRequestTimeoutMs(scanIntensity, 1) + 30000 }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('upgrade-self'); return }
          if (data && data.report) applyReport(data.report, undefined, { bumpHostRevision: true })
          var toVersion = typeof data.to === 'string' && data.to ? data.to : targetVersion
          var reportRestart = Boolean(data && data.report && data.report.summary && data.report.summary.selfUpdate && data.report.summary.selfUpdate.restartRequired === true)
          if ((data && data.restartRequired === true) || reportRestart) {
            // The target is already on disk (e.g. installed earlier without a
            // DSH restart). Restarting is the only remaining step — never call
            // this an upgrade failure or an incompatible version.
            var restartVersion = typeof data.installedVersion === 'string' && data.installedVersion ? data.installedVersion : toVersion
            var runningVersion = typeof data.from === 'string' && data.from ? data.from : selfVersions.selfVersion
            setSelfUpdate({
              status: 'restart', error: '', targetVersion: restartVersion, installedVersion: restartVersion,
              command: '', copied: false,
              message: 'v' + restartVersion + ' 已安装，重启 DSH 生效',
            })
            setFeedback({
              kind: 'self-upgrade',
              message: '轻装 v' + restartVersion + ' 已安装，重启 DSH 后生效',
              hint: '当前运行 v' + (runningVersion || '未知') + '；请重启 DeepSeek Harness（不是只刷新面板）以加载新版本。',
              benefit: '', snapshotId: null,
            })
            setBusy('')
            runQuickCheck()
            return
          }
          if (data && data.changed === false) {
            setSelfUpdate({ status: 'latest', error: '', targetVersion: '', installedVersion: '', command: '', message: '已是最新 ✓', copied: false })
            setFeedback({ kind: 'self-upgrade', message: '轻装当前已是最新版本，无需升级', hint: typeof data.hint === 'string' ? data.hint : '', benefit: '', snapshotId: null })
            setBusy('')
            runQuickCheck()
            return
          }
          setSelfUpdate({
            status: 'done', error: '', targetVersion: toVersion, command: '', copied: false,
            message: '已更新到 v' + toVersion + '，请重载面板',
          })
          setFeedback({ kind: 'self-upgrade', message: '轻装已更新到 v' + toVersion, hint: '请重新加载 DSH 面板以使用新版本。', benefit: '', snapshotId: null })
          setBusy('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('upgrade-self'); return }
          var message = readableError(error, '轻装自更新失败，请稍后重试')
          if (error && typeof error === 'object') error.operation = 'self-upgrade'
          setSelfUpdate(function (current) { return Object.assign({}, current, { status: 'error', error: message }) })
          setActionError(error)
          setBusy('')
        })
      }

      // 复制诊断信息：只含公开运行时版本与降级类型，绝不含任何本地路径或凭据。
      function copyDiagnostics() {
        var info = degradedInfo
        var lines = [
          '# 轻装 · 体检诊断信息',
          '',
          '- DSH 运行时：' + sanitizeIssueText(runtimeVersion || '未知', 40),
          '- 轻装版本：v' + sanitizeIssueText(selfVersions.selfVersion || '未知', 40),
          '- 数据完整性：' + (info.dataComplete === false ? '未读全' : '完整'),
        ]
        if (info.reasons.length) lines.push('- 降级原因：' + info.reasons.join('；'))
        if (info.guidance.length) lines.push('- 解法建议：' + info.guidance.map(function (item) { return item && item.suggestion ? item.suggestion : '' }).filter(Boolean).join('；'))
        if (info.probeDetail) lines.push('- 工具探测指纹：' + info.probeDetail)
        var text = lines.join('\n')
        if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          setCopyStatus('当前环境不支持自动复制，请手动复制诊断信息')
          return
        }
        navigator.clipboard.writeText(text).then(function () {
          setCopyStatus('诊断信息已复制')
          setFeedback({ kind: 'copy-diagnostics', message: '诊断信息已复制', hint: '内容只含公开的运行时版本与降级类型，不含任何本地路径。', benefit: '', snapshotId: null })
        }).catch(function () {
          setCopyStatus('复制失败，请手动复制诊断信息')
        })
      }

      // 用户自保护插件单独进「已保护」栏位；「全部插件」视图只留真正可管理的插件，清净到底。
      var manageable = useMemo(function () {
        if (!report || !Array.isArray(report.plugins)) return []
        return report.plugins.filter(function (plugin) {
          return plugin.protected !== true && plugin.status !== 'protected' && plugin.userProtected !== true && plugin.status !== 'user-protected'
        })
      }, [report])

      var protectedPlugins = useMemo(function () {
        if (!report || !Array.isArray(report.plugins)) return []
        return report.plugins.filter(function (plugin) {
          return plugin.userProtected === true || plugin.status === 'user-protected'
        })
      }, [report])

      var protectSelection = useMemo(function () {
        var next = {}
        protectedPlugins.forEach(function (plugin) { next[plugin.entryId] = true })
        Object.keys(protectSelectionOverrides).forEach(function (entryId) {
          if (protectSelectionOverrides[entryId] === true) next[entryId] = true
          else delete next[entryId]
        })
        return next
      }, [protectedPlugins, protectSelectionOverrides])

      var summary = report && report.summary || {}
      var runtimeVersion = typeof summary.runtimeVersion === 'string' ? summary.runtimeVersion : ''
      var selfVersions = resolveSelfVersions(quick, report)

      // 跨版本升级后，本机 localStorage 里还留着旧版轻装生成的体检报告。
      useEffect(function () {
        if (!report || !selfVersions.reportFromOlderSelf) return
        var live = selfVersions.liveSelfVersion
        var cached = selfVersions.reportSelfVersion
        if (!live || !cached) return
        if (loading || busy) return
        var key = live + '<-' + cached
        if (autoRefreshPairsRef.current[key]) return
        autoRefreshPairsRef.current[key] = true
        loadReport()
      }, [report, selfVersions.reportFromOlderSelf, selfVersions.liveSelfVersion, selfVersions.reportSelfVersion, loading, busy])

      // 旧版缓存自动升级：缺 overlapGroups / 缺 summary.selfUpdate 时静默刷新 1 次（固定 key 防二次触发）。
      useEffect(function () {
        if (!report) return
        if (selfVersions.reportFromOlderSelf) return
        if (loading || busy) return
        if (!isStaleCachedReport(report, selfVersions.liveSelfVersion)) return
        var key = 'stale:schema'
        if (autoRefreshPairsRef.current[key]) return
        autoRefreshPairsRef.current[key] = true
        loadReport()
      }, [report, loading, busy, selfVersions.liveSelfVersion, selfVersions.reportFromOlderSelf])

      // 跨重启/外部改配置旧缓存自动复验：当本会话加载的是 localStorage 旧报告且实时快检与缓存口径矛盾时，
      // 静默重拉 1 次完整报告，避免侧栏角标与兼容排查页长期脱节（例如休眠后重启仍渲染旧门禁跳过卡片）。
      useEffect(function () {
        if (!report || !reportFromCacheRef.current) return
        if (selfVersions.reportFromOlderSelf || isStaleCachedReport(report, selfVersions.liveSelfVersion)) return
        if (loading || busy) return
        if (!quick || quick.enabled !== true) return
        if (!isCachedReportOutOfSyncWithQuick(report, quick)) return
        var key = 'quick-sync:' + String(report.generatedAt || '') + '->' + String((quick && quick.checkedAt) || '')
        if (autoRefreshPairsRef.current[key]) return
        autoRefreshPairsRef.current[key] = true
        loadReport()
      }, [report, quick, loading, busy, selfVersions.reportFromOlderSelf, selfVersions.liveSelfVersion])

      function fingerprintOf(plugin) {
        return pluginIssueFingerprint(plugin, runtimeVersion)
      }

      function matchesAnyFingerprint(list, fingerprint) {
        if (!Array.isArray(list) || !fingerprint) return false
        for (var index = 0; index < list.length; index += 1) {
          if (fingerprintMatches(fingerprint, list[index])) return true
        }
        return false
      }

      function isDismissedPlugin(plugin) {
        return matchesAnyFingerprint(dismissedFingerprints, fingerprintOf(plugin))
      }

      var pluginVersionMap = useMemo(function () { return pluginVersionsMap(report) }, [report])
      var overlapGroups = useMemo(function () { return safeOverlapGroups(report) }, [report])
      var visibleOverlapGroups = useMemo(function () {
        return overlapGroups.filter(function (group) { return dismissedOverlaps.indexOf(overlapGroupFingerprint(group, pluginVersionMap)) === -1 })
      }, [overlapGroups, dismissedOverlaps, pluginVersionMap])
      var dismissedOverlapCount = useMemo(function () {
        var count = 0
        overlapGroups.forEach(function (group) {
          if (dismissedOverlaps.indexOf(overlapGroupFingerprint(group, pluginVersionMap)) !== -1) count += 1
        })
        return count
      }, [overlapGroups, dismissedOverlaps, pluginVersionMap])
      var visibleOverlapMetaByEntryId = useMemo(function () {
        var map = {}
        visibleOverlapGroups.forEach(function (group) {
          var key = String(group.kind || '') + '|' + String(group.domainId || '')
          overlapGroupMembers(group).forEach(function (member) {
            if (!member || !member.entryId) return
            if (!map[member.entryId]) map[member.entryId] = { any: true, keys: {} }
            map[member.entryId].keys[key] = true
          })
        })
        return map
      }, [visibleOverlapGroups])
      var hasAnyOverlapGroups = overlapGroups.length > 0

      var counts = useMemo(function () {
        var issuePlugins = manageable.filter(isIssuePlugin)
        var activeIssues = issuePlugins.filter(function (plugin) { return !matchesAnyFingerprint(dismissedFingerprints, fingerprintOf(plugin)) })
        return {
          all: manageable.length,
          issues: activeIssues.length,
          issuesTotal: issuePlugins.length,
          idle: manageable.filter(function (p) { return p.status === 'idle-heavy' }).length,
          sleeping: manageable.filter(function (p) { return p.status === 'sleeping' }).length,
          unknown: manageable.filter(function (p) { return p.status === 'heavy-unknown' }).length,
          protected: protectedPlugins.length,
          overlaps: visibleOverlapGroups.length,
        }
      }, [manageable, protectedPlugins, dismissedFingerprints, runtimeVersion, visibleOverlapGroups])

      function matches(plugin, needle) {
        return pluginMatchesSearch(plugin, needle)
      }

      function matchesChip(plugin, chipId) {
        if (chipId === 'protected') return plugin.userProtected === true || plugin.status === 'user-protected'
        if (chipId === 'enabled') return plugin.enabled === true
        if (chipId === 'sleeping') return plugin.status === 'sleeping'
        if (chipId === 'scan-incomplete') return plugin.scanIncomplete === true && plugin.status !== 'sleeping' && plugin.status !== 'unloaded' && plugin.protected !== true && plugin.userProtected !== true
        if (chipId === 'tools') return number(plugin.alwaysLoadedTools) > 0
        if (chipId === 'skills') return pluginSkillCount(plugin) > 0
        return true
      }

      var eraThresholds = useMemo(function () { return milestoneThresholds(summary) }, [runtimeVersion])

      function inEraFilter(plugin) {
        if (!eraFilter) return true
        return eraBucketOf(plugin, eraThresholds) === eraFilter
      }

      var incompletePlugins = useMemo(function () { return filterIncompletePlugins(manageable) }, [manageable])
      var listPool = useMemo(function () { return manageable.concat(protectedPlugins) }, [manageable, protectedPlugins])

      var needle = useMemo(function () { return debouncedQuery.trim().toLocaleLowerCase() }, [debouncedQuery])
      var allVisible = useMemo(function () {
        return listPool.filter(function (plugin) { return matchesChip(plugin, allChip) && inEraFilter(plugin) && matches(plugin, needle) })
      }, [listPool, allChip, needle, eraFilter, eraThresholds])
      // 受保护组件不进入 listPool（不可管理、不可休眠），但「全部插件」的搜索框必须也能搜到它们，
      // 否则带「扫描未完整」提示的受保护插件（如 !!js 表达式锁定的 dsh-better-sidebar）永远不可见。
      var protectedSearchAll = useMemo(function () {
        if (!needle) return []
        var rows = report && Array.isArray(report.plugins) ? report.plugins : []
        return rows.filter(function (plugin) {
          if (!plugin || !plugin.entryId) return false
          if (plugin.protected !== true && plugin.status !== 'protected') return false
          // A-05：同时被用户保护的条目只留在「已保护」栏位，避免与受保护区重复计数。
          if (plugin.userProtected === true || plugin.status === 'user-protected') return false
          return pluginMatchesSearch(plugin, needle)
        })
      }, [report, needle])
      var protectedSearchMatches = useMemo(function () {
        if (originFilter === 'all') return protectedSearchAll
        return protectedSearchAll.filter(function (plugin) { return resolvePluginOrigin(plugin) === originFilter })
      }, [protectedSearchAll, originFilter])
      var chipCounts = useMemo(function () {
        return {
          all: listPool.length,
          enabled: listPool.filter(function (p) { return p.enabled === true }).length,
          sleeping: listPool.filter(function (p) { return p.status === 'sleeping' }).length,
          tools: listPool.filter(function (p) { return number(p.alwaysLoadedTools) > 0 }).length,
          skills: listPool.filter(function (p) { return pluginSkillCount(p) > 0 }).length,
          protected: protectedPlugins.length,
          'scan-incomplete': listPool.filter(function (p) { return matchesChip(p, 'scan-incomplete') }).length,
        }
      }, [listPool, protectedPlugins])
      var initialFailure = !report && !loading && loadError
      var issueSeverity = issueSeverityOf(manageable)

      // 休眠减负视图的候选：吃灰 / 常用但占上下文 / 用量未知。
      var slimCandidates = useMemo(function () {
        return manageable.filter(function (plugin) {
          if (plugin.enabled !== true) return false
          if (plugin.canToggle === false) return false
          return plugin.status === 'idle-heavy' || plugin.status === 'active-heavy' || plugin.status === 'heavy-unknown'
        })
      }, [manageable])

      // 全局 Skills 账本（第二本账）：只统计未休眠插件。
      var totalSkills = useMemo(function () {
        var count = number(summary.totalSkills)
        if (count) return count
        return listPool.reduce(function (sum, plugin) {
          if (plugin.status === 'sleeping') return sum
          return sum + pluginSkillCount(plugin)
        }, 0)
      }, [listPool, summary.totalSkills])
      var totalSkillTokens = useMemo(function () {
        var tokens = number(summary.totalSkillTokens)
        if (tokens) return tokens
        return listPool.reduce(function (sum, plugin) {
          if (plugin.status === 'sleeping') return sum
          return sum + pluginSkillTokens(plugin)
        }, 0)
      }, [listPool, summary.totalSkillTokens])

      // 兼容排查视图的候选：带兼容状态的插件 + 高报错摩擦的插件。
      var compatCandidates = useMemo(function () {
        return manageable.filter(function (plugin) {
          if (plugin.highFriction === true) return true
          var status = plugin.compat && typeof plugin.compat.status === 'string' ? plugin.compat.status : ''
          return COMPAT_VIEW_GROUPS.some(function (group) { return group.statuses.indexOf(status) !== -1 })
        })
      }, [manageable])

      var degradedInfo = useMemo(function () {
        var sum = report && report.summary ? report.summary : {}
        // Sanitize every free-text field once so both the technical-details UI and
        // 复制诊断信息 share the same redaction pipeline (task 21 red-team P1-8).
        var reasons = (Array.isArray(sum.degradedReasons) ? sum.degradedReasons : []).map(function (text) { return sanitizeIssueText(text, 400) }).filter(Boolean)
        var guidance = (Array.isArray(sum.degradedGuidance) ? sum.degradedGuidance : []).map(function (item) {
          if (!item || typeof item !== 'object') return item
          return Object.assign({}, item, {
            title: sanitizeIssueText(item.title, 160),
            reason: sanitizeIssueText(item.reason, 400),
            suggestion: sanitizeIssueText(item.suggestion, 400),
          })
        })
        var probeDetail = sanitizeIssueText(typeof sum.toolsProbeDetail === 'string' ? sum.toolsProbeDetail : '', 400)
        var warnings = (Array.isArray(report && report.warnings) ? report.warnings : []).map(function (text) { return sanitizeIssueText(String(text), 400) }).filter(Boolean)
        var active = sum.dataComplete === false || reasons.length > 0 || guidance.length > 0 || probeDetail !== ''
        return { active: active, reasons: reasons, guidance: guidance, probeDetail: probeDetail, warnings: warnings, dataComplete: sum.dataComplete !== false }
      }, [report])

      function clearSearch() {
        setQuery('')
        setDebouncedQuery('')
      }

      function scrollToProtectedDetails() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return
        var el = document.getElementById('ps-protected-details')
        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }

      function emptyStateNode() {
        var current = debouncedQuery.trim()
        var primaryAction = function (label, onClick) {
          return h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: onClick, disabled: loading || Boolean(busy) }, label)
        }
        if (current) {
          if (protectedSearchMatches.length > 0) {
            return EmptyState({
              variant: 'search',
              title: '可管理插件里没找到和「' + current + '」匹配的插件',
              text: '「宿主核心与受保护组件」里有 ' + formatNumber(protectedSearchMatches.length) + ' 个匹配，已在下方展开；受保护组件不可休眠，但可以打开详情。',
              action: h(React.Fragment, null,
                primaryAction('清空搜索', clearSearch),
                h('button', { type: 'button', className: 'ps-btn', onClick: scrollToProtectedDetails }, '查看受保护组件')),
            })
          }
          return EmptyState({
            variant: 'search',
            title: '没找到和「' + current + '」匹配的插件',
            text: '换个关键词，或者清空搜索看看全部插件。',
            action: primaryAction('清空搜索', clearSearch),
          })
        }
        // A-04：先处理搜索词，再判断「完全没有插件」，否则只有内建受保护组件时
        // 搜中受保护组件的提示会被旧空态挡住。
        if (manageable.length === 0 && protectedPlugins.length === 0) {
          return EmptyState({
            variant: 'none',
            style: { marginTop: '10px' },
            title: '这里还没有可管理的第三方插件',
            text: '目前只装了 DSH 自带的核心组件，它们已锁定保护，不需要你处理。装好新插件后点「重新体检」就能看到。',
            action: primaryAction(loading ? '体检中…' : '再体检一次', refresh),
          })
        }
        return EmptyState({
          variant: 'category',
          title: '这个筛选下暂时没有插件',
          text: '换个筛选条件看看，或者回「总览」看看整体情况。',
          action: primaryAction('回到总览', function () { setAllChip('all'); setEraFilter(''); setView('overview') }),
        })
      }

      // ===== 「先忽略」：按问题指纹静默，并实时扣减侧栏角标与「需排查」计数 =====
      var dismissedPlugins = useMemo(function () {
        return manageable.filter(function (plugin) {
          return isIssuePlugin(plugin) && matchesAnyFingerprint(dismissedFingerprints, fingerprintOf(plugin))
        })
      }, [manageable, dismissedFingerprints, runtimeVersion])

      function dismissIssue(plugin) {
        if (!plugin) return
        var fingerprint = fingerprintOf(plugin)
        var next = dismissedFingerprints.slice()
        if (next.indexOf(fingerprint) === -1) next.push(fingerprint)
        var saved = writeDismissedFingerprints(next)
        setDismissedFingerprints(saved.slice())
        emitQuickCheck()
        setFeedback({
          kind: 'dismiss',
          message: (plugin.name || plugin.entryId) + ' 的问题已先忽略',
          hint: '侧栏角标与「需排查」计数已实时扣减；需要时可在「兼容排查」页底部随时恢复。',
          benefit: '',
          snapshotId: null,
        })
      }

      function restoreIssue(plugin) {
        if (!plugin) return
        var fingerprint = fingerprintOf(plugin)
        var next = dismissedFingerprints.filter(function (item) { return !fingerprintMatches(fingerprint, item) })
        var saved = writeDismissedFingerprints(next)
        setDismissedFingerprints(saved.slice())
        emitQuickCheck()
      }

      function dismissAllIssues() {
        var next = dismissedFingerprints.slice()
        var targets = manageable.filter(isIssuePlugin)
        targets.forEach(function (plugin) {
          var fingerprint = fingerprintOf(plugin)
          if (next.indexOf(fingerprint) === -1) next.push(fingerprint)
        })
        var saved = writeDismissedFingerprints(next)
        setDismissedFingerprints(saved.slice())
        emitQuickCheck()
        setFeedback({
          kind: 'dismiss',
          message: '已先忽略 ' + formatNumber(targets.length) + ' 个待排查插件',
          hint: '侧栏角标已归零；这些提醒仍可在「兼容排查」页底部恢复。',
          benefit: '',
          snapshotId: null,
        })
      }

      function restoreAllIssues() {
        var saved = writeDismissedFingerprints([])
        setDismissedFingerprints(saved.slice())
        emitQuickCheck()
        setFeedback({ kind: 'dismiss', message: '已恢复全部先忽略的提醒', hint: '它们会重新计入「需排查」与左侧栏角标。', benefit: '', snapshotId: null })
      }

      // ===== 冲突与重合：分组静默、二次确认休眠与体检单复制 =====
      function dismissOverlapGroup(group) {
        var fingerprint = overlapGroupFingerprint(group, pluginVersionMap)
        if (!fingerprint) return
        var next = dismissedOverlaps.slice()
        if (next.indexOf(fingerprint) === -1) next.push(fingerprint)
        var saved = writeDismissedOverlaps(next)
        setDismissedOverlaps(saved.slice())
        setOverlapConfirmGroupId('')
        setOverlapSelection({})
        setFeedback({
          kind: 'dismiss-overlap',
          message: '已忽略这组重合提示',
          hint: '它不再出现在「功能重合」页与插件卡片上；随时可以在页顶部「恢复显示」找回。',
          benefit: '',
          snapshotId: null,
        })
      }

      function restoreAllOverlaps() {
        var saved = writeDismissedOverlaps([])
        setDismissedOverlaps(saved.slice())
        setFeedback({ kind: 'dismiss-overlap', message: '已恢复全部被忽略的重合分组', hint: '它们会重新出现在「功能重合」页与插件卡片上。', benefit: '', snapshotId: null })
      }

      function openOverlapConfirm(group) {
        // 任务单 17 红线：重合/冲突插件永不自作主张默认勾选，必须由用户逐项确认后才会写入。
        setOverlapSelection({})
        setOverlapConfirmGroupId(String((group && group.id) || ''))
      }

      function cancelOverlapConfirm() {
        setOverlapConfirmGroupId('')
        setOverlapSelection({})
      }

      function toggleOverlapSelection(entryId) {
        setOverlapSelection(function (current) {
          var next = Object.assign({}, current)
          next[entryId] = next[entryId] !== true
          return next
        })
      }

      function confirmOverlapSleep(group, entryIds) {
        var ids = (Array.isArray(entryIds) ? entryIds : []).filter(function (entryId) {
          return typeof entryId === 'string' && entryId
        })
        if (!ids.length) return
        setOverlapConfirmGroupId('')
        setOverlapSelection({})
        operate('sleep-idle', { entryIds: ids }, 'sleep-idle', { label: '重合插件' })
      }

      function toggleOverlapDetail(entryId) {
        setOverlapDetail(function (current) {
          var next = Object.assign({}, current)
          next[entryId] = next[entryId] !== true
          return next
        })
      }

      // 一键复制脱敏体检单：纯前端生成 Markdown，全程零网络请求，绝不外发任何本机信息。
      function copyCheckupMarkdown() {
        if (!report) return
        var markdown = buildShareableCheckupMarkdown(report)
        if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          if (typeof console !== 'undefined' && typeof console.info === 'function') console.info('[plugin-slim] 脱敏体检单：\n' + markdown)
          setFeedback({ kind: 'copy-checkup', message: '当前环境不支持自动复制', hint: '已将脱敏体检单输出到开发者控制台，可手动复制。', benefit: '', snapshotId: null })
          return
        }
        navigator.clipboard.writeText(markdown).then(function () {
          setCheckupCopied(true)
          if (checkupTimerRef.current) clearTimeout(checkupTimerRef.current)
          checkupTimerRef.current = setTimeout(function () { setCheckupCopied(false) }, 3000)
        }).catch(function () {
          setCheckupCopied(false)
          setFeedback({ kind: 'copy-checkup', message: '复制失败，请手动复制体检单', hint: '当前浏览器拒绝了剪贴板写入权限。', benefit: '', snapshotId: null })
        })
      }

      // ===== 用户自保护名单 =====
      function protectPlugin(plugin, protectedFlag) {
        if (busy || !plugin || typeof plugin.entryId !== 'string' || !plugin.entryId) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var name = plugin.name || plugin.entryId
        setBusy('protect:' + plugin.entryId)
        setActionError(null)
        request('user-protect', { method: 'POST', body: JSON.stringify({ entryIds: [plugin.entryId], protected: protectedFlag === true, intensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity) }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('protect:' + plugin.entryId); return }
          if (data && data.report) applyReport(data.report, undefined, { bumpHostRevision: true })
          setProtectSelectionOverrides({})
          setFeedback({
            kind: 'user-protect',
            message: protectedFlag === true ? '已保护 ' + name : '已取消保护 ' + name,
            hint: protectedFlag === true ? '后续体检、开机快检与发布核对都会跳过它，并锁防误休眠。' : '它已重新纳入体检、开机快检与休眠建议。',
            benefit: '',
            snapshotId: null,
          })
          setBusy('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('protect:' + plugin.entryId); return }
          if (error && typeof error === 'object') error.operation = 'user-protect'
          setActionError(error)
          setBusy('')
        })
      }

      function saveProtectList(entryIds) {
        if (busy) return
        clearRecheckTimers()
        var serial = claimActionEpoch()
        var ids = Array.isArray(entryIds) ? entryIds : []
        setBusy('user-protect')
        setActionError(null)
        request('user-protect', { method: 'POST', body: JSON.stringify({ entryIds: ids, mode: 'replace', intensity: scanIntensity }), timeoutMs: scanRequestTimeoutMs(scanIntensity) }).then(function (data) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('user-protect'); return }
          if (data && data.report) applyReport(data.report, undefined, { bumpHostRevision: true })
          setProtectSelectionOverrides({})
          setProtectPanelOpen(false)
          setFeedback({
            kind: 'user-protect',
            message: '已保存保护名单（' + formatNumber(ids.length) + ' 个插件）',
            hint: '名单里的插件会跳过源码扫描、开机快检与发布核对，并锁防误休眠。',
            benefit: '',
            snapshotId: null,
          })
          setBusy('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current) return
          if (serial !== requestSerial.current) { releaseBusyKey('user-protect'); return }
          if (error && typeof error === 'object') error.operation = 'user-protect'
          setActionError(error)
          setBusy('')
        })
      }

      function eraBucketLabel(id) {
        var found = ERA_BUCKETS.filter(function (bucket) { return bucket.id === id })[0]
        return found ? found.label : '全部代际'
      }

      var generated = report && report.generatedAt ? new Date(report.generatedAt) : null
      var scanAge = report && report.generatedAt ? lastUsedParts(report.generatedAt, nowMs) : null
      var freshness = generated && !isNaN(generated.getTime())
        ? '上次体检 ' + (scanAge ? scanAge.relative : '刚刚') + '（' + generated.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) + '）· 已扫描 ' + formatNumber(summary.totalPlugins) + ' 个插件'
        : ''
      var selfVersionNote = selfVersions.reportFromOlderSelf
        ? '当前运行 v' + selfVersions.selfVersion + '，这份体检报告来自 v' + selfVersions.reportSelfVersion + '，点「重新体检」即可刷新。'
        : ''

      // ===== 视图切换：淡入过渡 + 回到顶部 + 关闭抽屉 =====
      function goView(next) {
        setView(next)
        setDetailEntryId('')
        setDrawerSleepConfirm(false)
        setSleepConfirm('')
        setSlimConfirmOpen(false)
        if (next !== 'overlaps') setHighlightOverlapGroupId('')
        var body = bodyScrollRef && bodyScrollRef.current
        if (body) {
          try { body.scrollTo({ top: 0, behavior: 'smooth' }) } catch (_) { body.scrollTop = 0 }
          if (typeof body.scrollTo !== 'function') body.scrollTop = 0
        }
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          try { window.scrollTo({ top: 0, behavior: 'smooth' }) } catch (_) { window.scrollTo(0, 0) }
        }
      }

      function goEra(bucketId) {
        setEraFilter(bucketId || '')
        // 代际跳转必须清掉会隐藏目标的其它筛选，界面上写「只显示这一代」就必须真只按代际过滤。
        setAllChip('all')
        setOriginFilter('all')
        setQuery('')
        setDebouncedQuery('')
        goView('all')
      }

      function openDetail(entryId) {
        if (typeof entryId !== 'string' || !entryId) return
        setDrawerSleepConfirm(false)
        setDetailEntryId(entryId)
      }

      function closeDetail() {
        setDrawerSleepConfirm(false)
        setDetailEntryId('')
      }

      // ===== 扫描动效：进行中时推进阶段指示 =====
      var scanning = loading || busy === 'check-releases' || busy === 'upgrade-self'
      useEffect(function () {
        if (!scanning) { setStageStep(0); return }
        var timer = setInterval(function () {
          setStageStep(function (current) { return current >= 2 ? 2 : current + 1 })
        }, 900)
        return function () { clearInterval(timer) }
      }, [scanning])

      function stageList() {
        var upgrading = busy === 'upgrade-self'
        var texts = upgrading
          ? ['正在下载并安装轻装新版…', '正在校验安装结果…', '正在刷新体检数据…']
          : [SCAN_STAGE_TEXTS[0].text, SCAN_STAGE_TEXTS[1].text, SCAN_STAGE_TEXTS[2].text]
        return texts.map(function (text, index) {
          var state = 'pending'
          if (index < stageStep) state = 'done'
          else if (index === stageStep) state = 'active'
          var source = upgrading ? null : (SCAN_STAGE_TEXTS[index] || null)
          return { text: text, detail: source ? source.detail : text, state: state }
        })
      }

      var errorCode = actionError && typeof actionError.code === 'string' ? actionError.code : ''
      var errorOp = actionError && typeof actionError.operation === 'string' ? actionError.operation : ''
      var isCheckUpdateError = errorOp === 'check-update' || errorOp === 'check-releases'
      var isWriteOp = errorOp === 'toggle' || errorOp === 'sleep-idle' || errorOp === 'undo' || errorOp === 'upgrade' || errorOp === 'self-upgrade' || errorOp === 'user-protect'
      var isUpgradeAttempt = errorOp === 'upgrade' || errorOp === 'self-upgrade'
      var protectSavedReportFailed = errorOp === 'user-protect' && errorCode === 'USER_PROTECT_REPORT_FAILED'
      var isUpgradeError = !isCheckUpdateError && upgradeErrorMessage(errorCode) !== ''
      var isProtectError = !isCheckUpdateError && protectErrorMessage(errorCode) !== ''
      var uncertainUpgrade = !isCheckUpdateError && (isUpgradeAttempt
        ? isUncertainUpgrade(errorCode)
        : errorCode === 'UPGRADE_REFRESH_FAILED' || errorCode === 'UPGRADE_RESULT_UNKNOWN' || errorCode === 'UPGRADE_FAILED')
      var writeOutcomeUnknown = isWriteOp && !Object.prototype.hasOwnProperty.call(SAFE_WRITE_UNCHANGED_CODES, errorCode)
  var showRecheckAction = errorCode === 'PATCH_CONFLICT' || errorCode === 'ENTRIES_DEGRADED' || errorCode === 'PATCH_BLOCKED' || uncertainUpgrade || writeOutcomeUnknown
      var isHostIdentityError = typeof errorCode === 'string' && Object.prototype.hasOwnProperty.call(HOST_AUTH_ERROR_CODES, errorCode)
      var actionErrorTitle = isCheckUpdateError
        ? '查询适配新版没有完成'
        : protectSavedReportFailed
          ? '保护名单已保存，报告待刷新'
          : isHostIdentityError
            ? '无法确认宿主身份，本次未写入'
            : uncertainUpgrade
              ? '升级结果待确认'
              : writeOutcomeUnknown
                ? (errorOp === 'user-protect' ? '保护名单保存结果待确认' : '操作结果待确认')
                : isUpgradeError
                  ? '升级没有完成'
                  : isProtectError
                    ? '保护名单没有更新'
                    : errorCode === 'ENTRIES_DEGRADED'
                      ? '未能读取插件列表，本次未写入'
                      : errorCode === 'USER_PROTECT_UNAVAILABLE'
                        ? '保护名单不可用，本次未写入'
                        : errorCode === 'PATCH_BLOCKED'
                          ? '操作被安全护栏拦下'
                          : errorCode === 'PATCH_CONFLICT'
                      ? '配置文件刚被其他操作修改，本次未写入'
                      : '这次操作没有完成'
      var actionErrorHint = isCheckUpdateError
        ? readableError(actionError, '查询 npm 公开版本清单失败，请稍后重试') + '；本次未修改任何插件或配置。'
        : protectSavedReportFailed
          ? protectErrorMessage(errorCode) + '；保护名单本身已经保存，无需重复操作；当前页面数据可能仍是旧值，请点击「重新体检」刷新。'
          : isHostIdentityError
            ? readableError(actionError, '无法确认宿主身份，已拒绝本次写入。') + '本次未修改任何配置，请确认你正在 DSH 面板内操作；若会话已失效可刷新 DSH 页面后重试；宿主无法确认身份时写操作将保持只读，只读体检仍可用。'
            : uncertainUpgrade
              ? (upgradeErrorMessage(errorCode) || readableError(actionError, '升级请求没有返回明确结果')) + '；' + UNCERTAIN_UPGRADE_HINT + '轻装无法确认插件当前是否已被改动，也不会替你猜测。'
              : writeOutcomeUnknown
                ? readableError(actionError, '写操作请求没有返回明确结果') + (errorOp === 'user-protect'
                  ? '；轻装无法确认保护名单是否已经写入，请点击「重新体检」确认当前状态后再决定是否重试。'
                  : '；轻装无法确认这次操作是否已经生效，请点击「重新体检」确认当前状态后再决定是否重试。')
                : isUpgradeError
                  ? upgradeErrorMessage(errorCode) + '；插件仍保持原版本，没有被改动。'
                  : isProtectError
                    ? protectErrorMessage(errorCode) + '；本次未修改任何保护名单，可点击「重新体检」确认当前状态。'
                    : errorCode === 'ENTRIES_DEGRADED'
                      ? readableError(actionError, '未能读取当前插件列表，本次未修改任何配置') + '；请点击「重新体检」重新读取插件清单后再试。'
                      : errorCode === 'USER_PROTECT_UNAVAILABLE'
                        ? readableError(actionError, '读取用户保护名单失败，本次未修改任何配置') + '；请到「全部插件 → 批量选择保护」重新保存一次名单（整表覆盖），再点击「重新体检」。'
                        : errorCode === 'PATCH_BLOCKED'
                          ? readableError(actionError, '操作被安全护栏拦下，本次未修改任何配置') + '；可点击「重新体检」确认当前状态后再决定是否操作。'
                          : errorCode === 'PATCH_CONFLICT'
                      ? '刚才配置文件在写入前被其他操作修改（例如新装了插件、dshmarket 开关或手动编辑），为避免覆盖新改动，本次未写入任何配置。请点击「重新体检」获取最新状态后再决定是否操作。'
                      : errorCode === 'UNDO_CONFLICT'
                        ? readableError(actionError, '自上次轻装操作后，配置文件曾被外部修改，直接整文件撤销会覆盖新改动，本次未修改任何配置。')
                        : readableError(actionError) + '；本次未修改任何配置，可点击「重新体检」确认当前状态。'

      // ===== 插件卡片渲染（5 个视图共用） =====
      function renderPluginCard(plugin) {
        return PluginCard(plugin, summary, busy, loading, expanded[plugin.entryId] === true, sleepConfirm === plugin.entryId, function () {
          var configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled === true
          if (needsSleepConfirm(plugin)) {
            setConfirmOpen(false); setSleepConfirm(plugin.entryId)
            return
          }
          setSleepConfirm('')
          operate('toggle', { entryId: plugin.entryId, disabled: configuredEnabled }, 'toggle:' + plugin.entryId)
        }, function () { deepScan(plugin) }, function () {
          var next = Object.assign({}, expanded); next[plugin.entryId] = !next[plugin.entryId]; setExpanded(next)
        }, function () { setSleepConfirm('') }, function () {
          setSleepConfirm('')
          operate('toggle', { entryId: plugin.entryId, disabled: true }, 'toggle:' + plugin.entryId)
        }, {
          allPlugins: Array.isArray(report.plugins) ? report.plugins : [],
          onCopyCommand: copyCommand,
          copiedCommand: copiedCommand,
          onUpgrade: upgradePlugin,
          onCheckUpdate: checkPluginUpdate,
          upgradeNotice: upgradeNotices[plugin.entryId],
          dismissed: isDismissedPlugin(plugin),
          onDismiss: function () { dismissIssue(plugin) },
          onRestore: function () { restoreIssue(plugin) },
          onProtect: function () { protectPlugin(plugin, true) },
          onOpenDetail: function () { openDetail(plugin.entryId) },
          overlapOpen: overlapDetail[plugin.entryId] === true,
          overlapsHidden: hasAnyOverlapGroups && !visibleOverlapMetaByEntryId[plugin.entryId],
          visibleOverlaps: hasAnyOverlapGroups
            ? safePluginOverlaps(plugin).filter(function (item) {
              var meta = visibleOverlapMetaByEntryId[plugin.entryId]
              if (!meta) return false
              var key = String(item.kind || '') + '|' + String(item.domainId || '')
              return meta.keys[key] === true || (item.kind === 'tool-conflict' && meta.keys['tool-conflict|tool-conflict'] === true) || Object.keys(meta.keys).length > 0 && !item.domainId
            })
            : safePluginOverlaps(plugin),
          onToggleOverlap: function () { toggleOverlapDetail(plugin.entryId) },
          onJumpToOverlaps: function () { goView('overlaps') },
        })
      }

      var pluginById = useMemo(function () {
        var map = {}
        if (report && Array.isArray(report.plugins)) {
          report.plugins.forEach(function (plugin) {
            if (plugin && plugin.entryId) map[plugin.entryId] = plugin
          })
        }
        return map
      }, [report])

      var detailPlugin = useMemo(function () {
        if (!detailEntryId) return null
        return pluginById[detailEntryId] || null
      }, [detailEntryId, pluginById])

      var detailOverlapGroups = useMemo(function () {
        if (!detailPlugin) return []
        return visibleOverlapGroups.filter(function (group) {
          return overlapGroupMembers(group).some(function (member) { return member && member.entryId === detailPlugin.entryId })
        })
      }, [visibleOverlapGroups, detailPlugin])

      var overlapPluginCount = useMemo(function () {
        var ids = {}
        visibleOverlapGroups.forEach(function (group) {
          overlapGroupMembers(group).forEach(function (member) { if (member && member.entryId) ids[member.entryId] = true })
        })
        return Object.keys(ids).length
      }, [visibleOverlapGroups])

      var overlapReducibleTokens = useMemo(function () {
        // M2：字段存在（哪怕是后端真实算出的 0）就以服务端总账为准，绝不因 value=0 回退成逐成员相加。
        // 只有老报告完全缺这个字段时才走兼容估算。
        if (typeof summary.overlapReducibleTokens === 'number' && isFinite(summary.overlapReducibleTokens)) return summary.overlapReducibleTokens
        var seen = {}
        var total = 0
        visibleOverlapGroups.forEach(function (group) {
          var byId = {}
          overlapGroupMembers(group).forEach(function (member) { if (member && member.entryId) byId[member.entryId] = member })
          overlapRedundantIds(group).forEach(function (entryId) {
            if (seen[entryId]) return
            seen[entryId] = true
            var member = byId[entryId]
            if (member) total += number(member.alwaysLoadedTokens) + number(member.skillTokens)
          })
        })
        return total
      }, [visibleOverlapGroups, summary.overlapReducibleTokens])

      var viewBadges = {
        overview: null,
        slim: { count: counts.idle, tone: 'warn' },
        overlaps: { count: counts.overlaps, tone: 'warn' },
        compat: { count: counts.issues, tone: issueSeverity === 'error' ? 'danger' : 'warn' },
        all: { count: listPool.length, tone: '' },
      }

      // 所选档位与当前报告档位不一致时，界面必须说清差异并给出显式重扫入口。
      var intensityDirty = reportIntensity !== '' && reportIntensity !== scanIntensity
      var reportIntensityLabel = reportIntensity ? scanIntensityTier(reportIntensity).label : ''
      // 仅合体态按需注入家族样式：单装插件版 DOM 与 <head> 零增量。
      if (hasFamilyTabs) ensureFamilyStyle()

      return h(React.Fragment, null,
        h('main', { className: 'ps-root' + (hasFamilyTabs ? ' is-combo' : ''), 'data-ps-family': hasFamilyTabs ? effectiveActiveTab : undefined },
          h('div', { className: 'ps-shell-top' },
            h('div', { className: 'ps-shell-top-inner' },
          loading && selfVersions.reportFromOlderSelf ? h('div', { className: 'ps-banner ps-banner-refresh', role: 'status' },
            glyph('refresh', 16),
            h('div', { className: 'ps-banner-body' },
              h('div', { className: 'ps-banner-title' }, '轻装已更新至 v' + selfVersions.liveSelfVersion + '，正在刷新体检与升级检测入口…'),
              h('div', { className: 'ps-banner-hint' }, '这份体检报告来自 v' + selfVersions.reportSelfVersion + '，其中「安装包内置」「暂无适配新版」等判定可能已经过期。轻装会静默刷新一次，刷新失败也不会改动你的任何配置。'))) : null,
          AppBar({
            report: report, loading: loading, busy: busy, scanAge: scanAge, nowMs: nowMs,
            starCount: starCount,
            quick: quick,
            scanIntensity: scanIntensity,
            intensityMenuOpen: intensityMenuOpen,
            intensityDirty: intensityDirty,
            reportIntensityLabel: reportIntensityLabel,
            onRescanIntensity: refresh,
            combo: hasFamilyTabs,
            comboExternal: comboExternal,
            brandClass: hasFamilyTabs ? (' is-combo' + (effectiveActiveTab === 'skills' ? ' is-skills' : '')) : '',
            brandIcon: hasFamilyTabs ? brandIconNode() : null,
            familyTitleTail: familyTitleTail(),
            familySwitcher: hasFamilyTabs ? FamilySwitcher() : null,
            actionsClass: hasFamilyTabs ? (' is-combo' + (comboExternal ? ' is-external' : '')) : '',
            // 旧版子插件（未上报顶栏动作）：右侧完全留白，不渲染任何按钮。
            blankActions: comboExternal && !embeddedTopActions,
            embeddedActions: !hasFamilyTabs ? null : (comboExternal && !embeddedTopActions ? null : [scanSplitNode(), embeddedActionsNode()]),
            capsuleRef: capsuleRef,
            intensityDragRef: intensityDragRef,
            onToggleIntensityMenu: function () { setIntensityMenuOpen(!intensityMenuOpen) },
            onCloseIntensityMenu: function () { setIntensityMenuOpen(false) },
            onIntensityChange: changeScanIntensity,
            onRefresh: refresh, onUndo: function () { undo(null) },
            onToggleQuickCheck: toggleQuickCheck,
            onCopyCheckup: copyCheckupMarkdown, checkupCopied: checkupCopied,
            onCheckSelfUpdate: checkSelfUpdate, onUpgradeSelf: upgradeSelf,
            onCopySelfUpdate: copySelfUpdateCommand,
            selfUpdate: selfUpdate,
          }),
              // 单装（无外部 Tab）直接渲染 ViewNav，绝不包 .ps-viewnav-gate。
              hasFamilyTabs ? h('div', {
                className: 'ps-viewnav-gate' + (comboExternal ? ' is-collapsed' : '') + (isFlipping ? (comboExternal ? ' is-closing' : ' is-opening') : ''),
                key: 'ps-viewnav-gate',
              }, ViewNav({ view: view, badges: viewBadges, onChange: goView })) : ViewNav({ view: view, badges: viewBadges, onChange: goView }),
              ScanProgress({ active: scanning, stages: scanning ? stageList() : [] }),
              BusyBar({ busy: busy, scanning: scanning, elapsedMs: busyElapsedMs, onEscape: escapeBusyWait }))),
          h('div', { className: 'ps-shell-body' + (comboExternal ? ' is-external' : ''), ref: bodyScrollRef },
            comboExternal ? h('div', { className: 'ps-slot-host', key: 'ps-slot-host' }, renderFamilySlot()) : null,
            h('div', { className: 'ps-shell-body-inner' },
              UpgradeBanner(upgrade, quick, report ? manageable : null, function () { goView('compat') }, report),
              NoticeBar({
            degraded: degradedInfo,
            copyStatus: copyStatus,
            incompletePlugins: incompletePlugins,
            reportIntensityLabel: reportIntensityLabel,
            onBatchDeepScan: batchDeepScan,
            onLocateIncomplete: locateIncomplete,
            release: releaseInfo.failed > 0 ? releaseInfo : null,
            onRetry: refresh,
            onCopyDiagnostics: copyDiagnostics,
            onRetryFailed: retryFailedPackages,
            disabled: loading || Boolean(busy),
          }),
          loadError && report ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert' }, h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, '重新体检失败'), h('div', { className: 'ps-banner-hint' }, readableError(loadError)), errorDetails(loadError)), h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: refresh }, '重试')) : null,
          actionError ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert', ref: actionErrorRef, tabIndex: -1 },
            h('div', { className: 'ps-banner-body' },
              h('div', { className: 'ps-banner-title' }, actionErrorTitle),
              h('div', { className: 'ps-banner-hint' }, actionErrorHint),
              errorDetails(actionError),
              showRecheckAction ? h('div', { className: 'ps-banner-actions' },
                h('button', { type: 'button', className: 'ps-btn ps-btn-small', disabled: loading || Boolean(busy), onClick: refresh }, glyph('refresh', 14), loading ? '体检中…' : '重新体检')) : null,
              errorCode === 'USER_PROTECT_UNAVAILABLE' ? h('div', { className: 'ps-banner-actions' },
                 h('button', { type: 'button', className: 'ps-btn ps-btn-small', disabled: loading || Boolean(busy), onClick: openProtectRescue }, '去重新保存保护名单')) : null,
               errorCode === 'UNDO_CONFLICT' && actionError.canRevertChanges ? h('div', { className: 'ps-banner-actions' }, h('button', { type: 'button', className: 'ps-btn ps-btn-small', disabled: loading || Boolean(busy), onClick: function () { undo(actionError.snapshotId, 'revert-changes') } }, '仅还原本次插件开关（保留外部修改）')) : null),
            h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { setActionError(null) } }, '知道了')) : null,
          feedback ? h('div', { className: 'ps-banner ps-banner-success', role: 'status', ref: feedbackRef, tabIndex: -1 }, glyph('check', 17), h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, feedback.message), feedback.benefit ? h('div', { className: 'ps-banner-hint' }, feedback.benefit) : null, feedback.hint ? h('div', { className: 'ps-banner-hint' }, feedback.hint) : null), feedback.snapshotId ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { undo(feedback.snapshotId) }, disabled: loading || Boolean(busy) || summary.patchWritable === false, title: summary.patchWritable === false ? '配置文件当前不可写，暂不可撤销' : '' }, busy === 'undo' ? '撤销中…' : '撤销') : null, h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { setFeedback(null) }, 'aria-label': '关闭操作成功提示' }, '关闭')) : null,
          loading && !report ? LoadingHero() : null,
          !report && !loading && !loadError ? IdleHero(refresh, busy) : null,
          !report && !loading && !loadError ? (skillPromoNode || (!hasFamilyTabs && skillPromoHidden ? h('div', { className: 'ps-skillpromo-restore' }, h('button', { type: 'button', className: 'ps-footlink', onClick: showSkillPromo }, '显示技能推荐')) : null)) : null,
          initialFailure ? h('section', { className: 'ps-hero' }, h('div', { className: 'ps-herobody' }, h('div', { className: 'ps-eyebrow' }, '暂时无法完成体检'), h('p', { className: 'ps-conclusion' }, '轻装没有拿到插件报告，未对你的配置做任何修改。'), h('p', { className: 'ps-heronote' }, readableError(loadError)), errorDetails(loadError), h('div', { className: 'ps-primaryaction' }, h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: refresh }, '重试')))) : null,
          report ? h(React.Fragment, null,
            summary.patchWritable === false ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert' }, h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, '配置文件当前不可写，休眠与唤醒暂不可用'), h('div', { className: 'ps-banner-hint' }, '请确认该文件未被只读锁定或设为可写，然后点击右上角「重新体检」。'), h('code', { className: 'ps-path', tabIndex: 0 }, summary.patchPath || 'DSH 补丁配置文件'), h('div', { className: 'ps-banner-actions' }, h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { copyPatchPath(summary.patchPath) }, disabled: !summary.patchPath }, '复制路径'), copyStatus ? h('span', { role: 'status' }, copyStatus) : null))) : null,
            view === 'overview' ? OverviewView({
              report: report, summary: summary, plugins: Array.isArray(report.plugins) ? report.plugins : [],
              thresholds: eraThresholds, nowMs: nowMs, busy: busy, scanning: scanning,
              scanIntensity: scanIntensity, loading: loading, onIntensityChange: changeScanIntensity,
              intensityDirty: intensityDirty, reportIntensityLabel: reportIntensityLabel,
              onRescanIntensity: refresh,
              intensityDragRef: intensityDragRef,
              checkingReleases: busy === 'check-releases',
              onCheckReleases: checkReleases,
              eraFilter: eraFilter, onEraJump: goEra,
              overlapCount: counts.overlaps, overlapPluginCount: overlapPluginCount,
              overlapTokens: overlapReducibleTokens,
              issueCount: counts.issues, dismissedCount: dismissedPlugins.length,
              activeIssuePlugins: manageable.filter(function (plugin) { return isIssuePlugin(plugin) && !isDismissedPlugin(plugin) }),
              onGoSlim: function () { goView('slim') },
              onGoOverlaps: function () { goView('overlaps') },
              onGoCompat: function () { goView('compat') },
              onGoAll: goAllByTokens,
              onOpenDetail: openDetail,
              onRefresh: refresh,
              skillPromoNode: skillPromoNode,
              skillPromoStripNode: skillPromoStripNode,
            }) : null,
            view === 'slim' ? SlimView({
              summary: summary, plugins: slimCandidates, selection: slimSelection, busy: busy,
              onDeepScan: deepScan, loading: loading,
              totalSkillTokens: totalSkillTokens,
              allPlugins: Array.isArray(report.plugins) ? report.plugins : [],
              confirmOpen: slimConfirmOpen,
              includeSiblings: slimIncludeSiblings,
              onToggleIncludeSiblings: function (value) { setSlimIncludeSiblings(value === true) },
              onToggle: function (entryId) {
                setSlimIncludeSiblings(false)
                setSlimSelection(function (current) {
                  var next = Object.assign({}, current)
                  next[entryId] = next[entryId] !== true
                  return next
                })
              },
              onSelectAll: function () {
                var next = {}
                slimCandidates.forEach(function (plugin) { next[plugin.entryId] = true })
                setSlimSelection(next)
                setSlimIncludeSiblings(false)
              },
              onClear: function () { setSlimSelection({}); setSlimIncludeSiblings(false) },
              onRequestConfirm: function () { setSlimIncludeSiblings(false); setSlimConfirmOpen(true) },
              onCancelConfirm: function () { setSlimIncludeSiblings(false); setSlimConfirmOpen(false) },
              onConfirmSleep: function () {
                var chosen = slimCandidates.filter(function (plugin) { return slimSelection[plugin.entryId] === true })
                var ids = chosen.map(function (plugin) { return plugin.entryId })
                if (!ids.length) return
                if (slimIncludeSiblings) {
                  bundleSleepExtrasFor(chosen, report && Array.isArray(report.plugins) ? report.plugins : []).forEach(function (peer) {
                    if (ids.indexOf(peer.entryId) === -1) ids.push(peer.entryId)
                  })
                }
                operate('sleep-idle', { entryIds: ids }, 'sleep-idle')
              },
              onOpenDetail: openDetail,
              onBack: function () { goView('overview') },
            }) : null,
            view === 'overlaps' ? OverlapsView({
              groups: visibleOverlapGroups,
              dismissedCount: dismissedOverlapCount,
              versionMap: pluginVersionMap,
              pluginById: pluginById,
              highlightGroupId: highlightOverlapGroupId,
              busy: busy,
              loading: loading,
              summary: summary,
              scannedCount: number(summary.totalPlugins),
              confirmGroupId: overlapConfirmGroupId,
              selection: overlapSelection,
              onOpenConfirm: openOverlapConfirm,
              onCancelConfirm: cancelOverlapConfirm,
              onToggleSelection: toggleOverlapSelection,
              onConfirm: confirmOverlapSleep,
              onDismiss: dismissOverlapGroup,
              onRestoreAll: restoreAllOverlaps,
              onOpenDetail: openDetail,
              onBack: function () { goView('overview') },
            }) : null,
            view === 'compat' ? CompatView({
              summary: summary, plugins: compatCandidates, busy: busy,
              loading: loading,
              issueCount: counts.issues,
              freshness: freshness,
              dismissedPlugins: dismissedPlugins,
              dismissedDrawerOpen: dismissedDrawerOpen,
              isDismissed: isDismissedPlugin,
              onDismiss: dismissIssue,
              onRestore: restoreIssue,
              onRestoreAll: restoreAllIssues,
              onDismissAll: dismissAllIssues,
              canDismissAll: counts.issues > 0,
              onToggleDismissedDrawer: function () { setDismissedDrawerOpen(!dismissedDrawerOpen) },
              onCopyCommand: copyCommand,
              copiedCommand: copiedCommand,
              onUpgrade: upgradePlugin,
              onCheckUpdate: checkPluginUpdate,
              upgradeNotices: upgradeNotices,
              sleepConfirm: sleepConfirm,
              onSleep: function (plugin) {
                if (needsSleepConfirm(plugin)) { setConfirmOpen(false); setSleepConfirm(plugin.entryId); return }
                setSleepConfirm('')
                operate('toggle', { entryId: plugin.entryId, disabled: true }, 'toggle:' + plugin.entryId)
              },
              onConfirmSleep: function (plugin) { setSleepConfirm(''); operate('toggle', { entryId: plugin.entryId, disabled: true }, 'toggle:' + plugin.entryId) },
              onCancelSleepConfirm: function () { setSleepConfirm('') },
              onOpenDetail: openDetail,
              onBack: function () { goView('overview') },
            }) : null,
            view === 'all' ? h(React.Fragment, null,
              AllPluginsView({
                summary: summary, busy: busy, loading: loading,
                visible: allVisible,
                originFilter: originFilter,
                protectedSearchMatches: protectedSearchMatches,
                protectedSearchMatchesAll: protectedSearchAll,
                onOriginFilter: setOriginFilter,
                chip: allChip,
                chipCounts: chipCounts,
                sort: allSort,
                onSort: changeAllSort,
                query: query,
                onQuery: setQuery,
                onChip: function (chipId) { setAllChip(chipId) },
                eraFilter: eraFilter,
                eraLabel: eraBucketLabel(eraFilter),
                onClearEra: function () { setEraFilter('') },
                protectedCount: protectedPlugins.length,
                protectedPlugins: protectedPlugins,
                protectCandidates: listPool,
                protectSelection: protectSelection,
                protectPanelOpen: protectPanelOpen,
                onToggleProtectPanel: function () { setProtectPanelOpen(!protectPanelOpen) },
                onToggleProtect: function (entryId) {
                  var next = Object.assign({}, protectSelectionOverrides)
                  next[entryId] = protectSelection[entryId] !== true
                  setProtectSelectionOverrides(next)
                },
                onSaveProtect: function () {
                  var ids = Object.keys(protectSelection).filter(function (entryId) { return protectSelection[entryId] === true })
                  saveProtectList(ids)
                },
                onUnprotect: function (plugin) { protectPlugin(plugin, false) },
                freshness: freshness + (selfVersionNote ? ' ' + selfVersionNote : ''),
                renderCard: renderPluginCard,
                emptyNode: emptyStateNode,
                onBack: function () { goView('overview') },
              }),
              ProtectedDetails(report, { query: debouncedQuery, originFilter: originFilter, onOpenDetail: openDetail })) : null,
            Footer({ canRestorePromo: !hasFamilyTabs && skillPromoHidden, onRestorePromo: showSkillPromo })) : null))),
        PluginDetailDrawer({
          plugin: detailPlugin,
          summary: summary,
          busy: busy,
          onDeepScan: deepScan,
          loading: loading,
          allPlugins: report && Array.isArray(report.plugins) ? report.plugins : [],
          onOpenDetail: openDetail,
          overlapGroups: detailOverlapGroups,
          upgradeNotices: upgradeNotices,
          drawerSleepConfirm: drawerSleepConfirm,
          onClose: closeDetail,
          onToggle: function (plugin) {
            var configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled === true
            if (needsSleepConfirm(plugin)) {
              setDrawerSleepConfirm(true)
              return
            }
            setDrawerSleepConfirm(false)
            operate('toggle', { entryId: plugin.entryId, disabled: configuredEnabled }, 'toggle:' + plugin.entryId)
          },
          onCancelDrawerSleep: function () { setDrawerSleepConfirm(false) },
          onConfirmDrawerSleep: function (plugin) {
            setDrawerSleepConfirm(false)
            operate('toggle', { entryId: plugin.entryId, disabled: true }, 'toggle:' + plugin.entryId)
          },
          onProtect: protectPlugin,
          onCheckUpdate: checkPluginUpdate,
          onUpgrade: upgradePlugin,
          onDeepScan: deepScan,
          onOpenOverlaps: function (group) {
            var targetGroupId = String((group && group.id) || '')
            setEraFilter('')
            setHighlightOverlapGroupId(targetGroupId)
            goView('overlaps')
            if (targetGroupId && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
              setTimeout(function () {
                var el = document.getElementById('ps-ovlgroup-' + targetGroupId)
                if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }, 40)
            }
          },
        }))
    }

  }

  function createPanelPlugin(React) {
    var ctxRef = { current: null }
    var Icon = createIcon(React), Page = createPage(React, ctxRef)
    return {
      name: 'dsh-plugin-slim', inject: ['slots'],
      apply: function (ctx) {
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') { console.warn('[plugin-slim] slots service missing'); return }
        ctxRef.current = ctx
        ensureStyle()
        var disposers = []
        try {
          disposers.push(ctx.slots.inject(SLOT_PANEL_LIST, function () { return ctx.slots.register({ name: SLOT_PANEL_LIST, id: PANEL_ID, order: 21, label: function () { return '轻装' } }, Icon) }))
          disposers.push(ctx.slots.inject(SLOT_MAIN, function () {
            // 声明 plugin-slim.tabs 扩展子槽位；旧宿主拒绝 children 时退回普通面板注册（单装零回退）。
            var descriptor = { name: SLOT_MAIN, key: PANEL_ID, children: {} }
            descriptor.children[SLOT_SLIM_TABS] = { kind: 'list', scope: 'root' }
            try { return ctx.slots.register(descriptor, Page) } catch (error) {
              console.warn('[plugin-slim] children slot declaration rejected, falling back to plain panel', error)
              return ctx.slots.register({ name: SLOT_MAIN, key: PANEL_ID }, Page)
            }
          }))
        } catch (error) { console.warn('[plugin-slim] panel registration failed', error) }
        if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { disposers.forEach(function (dispose) { if (typeof dispose === 'function') { try { dispose() } catch (_) { /* Host cleanup must stay isolated. */ } } }); disposers.length = 0 } })
      },
    }
  }

  // ===== 测试导出对象 =====
  // 只挂载纯函数：供 test/client.test.js 直接断言脱敏体检单与重合辅助函数，
  // 绝不暴露任何会改动宿主状态的内部能力。
  // ===== M4 · 方案 A 推荐卡样式（暮山兰紫轻点缀；仅 .ps-skillpromo*，单装态零合体类）=====
  var SKILL_PROMO_STYLE_TEXT = [
    '.ps-root .ps-skillpromo{--ps-sp-accent:#9340ad;--ps-sp-tint:rgba(147,64,173,.07);--ps-sp-line:rgba(147,64,173,.24);display:flex;align-items:flex-start;gap:12px;flex:0 0 auto;flex-shrink:0;padding:12px 14px;border:1px solid var(--ps-sp-line);border-radius:12px;background:var(--ps-sp-tint);color:var(--ps-text)}',
    '.ps-root .ps-skillpromo-badge{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:28px;height:28px;border-radius:9px;border:1px solid var(--ps-sp-line);background:var(--ps-card);color:var(--ps-sp-accent)}',
    '.ps-root .ps-skillpromo-icon{width:18px;height:18px;flex:0 0 auto}',
    '.ps-root .ps-skillpromo-body{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1 1 auto}',
    '.ps-root .ps-skillpromo-title{margin:0;font-size:13px;font-weight:700;line-height:1.45;color:var(--ps-text)}',
    '.ps-root .ps-skillpromo-text{margin:0;font-size:12px;line-height:1.6;color:var(--ps-text2)}',
    '.ps-root .ps-skillpromo-cmd{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
    '.ps-root .ps-skillpromo-code{flex:1 1 260px;min-width:0;padding:6px 9px;border:1px solid var(--ps-border);border-radius:8px;background:var(--ps-card);color:var(--ps-text);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.5;overflow-wrap:anywhere;user-select:text}',
    '.ps-root .ps-skillpromo-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.ps-root .ps-skillpromo-note{margin:0;font-size:11.5px;line-height:1.5;color:var(--ps-text2)}',
    '.ps-root .ps-skillpromo-restore{display:flex;justify-content:center;flex:0 0 auto;flex-shrink:0}',
    ':root[data-theme="dark"] .ps-root .ps-skillpromo,:root.dark .ps-root .ps-skillpromo,.ps-root[data-theme="dark"] .ps-skillpromo{--ps-sp-accent:#dfa6ff;--ps-sp-tint:rgba(223,166,255,.10);--ps-sp-line:rgba(223,166,255,.30)}',
    '@media (prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-root .ps-skillpromo{--ps-sp-accent:#dfa6ff;--ps-sp-tint:rgba(223,166,255,.10);--ps-sp-line:rgba(223,166,255,.30)}}',
    '@container plugin-slim (max-width:560px){.ps-root .ps-skillpromo{flex-wrap:wrap}.ps-root .ps-skillpromo-actions{width:100%}}',
    '.ps-root .ps-skillpromo-confirm{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid var(--ps-sp-line);border-radius:10px;background:var(--ps-card)}',
    '.ps-root .ps-skillpromo-confirmtext{margin:0;font-size:12px;line-height:1.55;color:var(--ps-text)}',
    '.ps-root .ps-skillpromo-result{margin:0;font-size:12px;line-height:1.55;color:var(--ps-text)}',
    '.ps-root .ps-skillpromo-result.is-error{color:var(--ps-danger,var(--ps-text))}',
    '.ps-root .ps-skillpromo-fallback{margin:0;font-size:11.5px;line-height:1.6;color:var(--ps-text2)}',
    '.ps-root .ps-skillpromo-issue{margin-left:6px;color:var(--ps-sp-accent);font-size:11.5px;font-weight:650;text-decoration:none;white-space:nowrap}',
    '.ps-root .ps-skillpromo-issue:hover{text-decoration:underline}',
    '.ps-root .ps-skillpromo-strip{--ps-sp-accent:#9340ad;--ps-sp-tint:rgba(147,64,173,.07);--ps-sp-line:rgba(147,64,173,.24);display:flex;align-items:center;gap:8px;flex:0 0 auto;flex-shrink:0;flex-wrap:wrap;padding:7px 12px;border:1px solid var(--ps-sp-line);border-radius:999px;background:var(--ps-sp-tint);color:var(--ps-text);font-size:12px;line-height:1.5;min-width:0}',
    '.ps-root .ps-skillpromo-strip-badge{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:20px;height:20px;color:var(--ps-sp-accent)}',
    '.ps-root .ps-skillpromo-strip-text{flex:1 1 200px;min-width:0;overflow-wrap:anywhere;font-weight:600}',
    '.ps-root .ps-skillpromo-strip-actions{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;flex-wrap:wrap}',
    '.ps-root .ps-skillpromo-strip-confirm{flex:1 1 100%;font-size:11.5px;color:var(--ps-text2)}',
    '.ps-root .ps-skillpromo-strip-result{flex:1 1 100%;font-size:11.5px;color:var(--ps-text2)}',
    ':root[data-theme="dark"] .ps-root .ps-skillpromo-strip,:root.dark .ps-root .ps-skillpromo-strip,.ps-root[data-theme="dark"] .ps-skillpromo-strip{--ps-sp-accent:#dfa6ff;--ps-sp-tint:rgba(223,166,255,.10);--ps-sp-line:rgba(223,166,255,.30)}',
    '@media (prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-root .ps-skillpromo-strip{--ps-sp-accent:#dfa6ff;--ps-sp-tint:rgba(223,166,255,.10);--ps-sp-line:rgba(223,166,255,.30)}}',
    '@container plugin-slim (max-width:560px){.ps-root .ps-skillpromo-strip{border-radius:12px}.ps-root .ps-skillpromo-strip-actions{width:100%}}',
  ].join('')
  STYLE_TEXT = STYLE_TEXT + SKILL_PROMO_STYLE_TEXT

  var TEST_EXPORTS = {
    buildShareableCheckupMarkdown: buildShareableCheckupMarkdown,
    sanitizeIssueText: sanitizeIssueText,
    buildIssueLink: buildIssueLink,
    safeOverlapGroups: safeOverlapGroups,
    safePluginOverlaps: safePluginOverlaps,
    overlapGroupFingerprint: overlapGroupFingerprint,
    overlapRedundantIds: overlapRedundantIds,
    OVERLAP_KINDS: OVERLAP_KINDS,
    OVERLAP_VERDICTS: OVERLAP_VERDICTS,
    // ===== 任务单 21 · 体检强度与来源 =====
    SCAN_INTENSITY_TIERS: SCAN_INTENSITY_TIERS,
    SCAN_INTENSITY_STORAGE_KEY: SCAN_INTENSITY_STORAGE_KEY,
    DEFAULT_SCAN_INTENSITY: DEFAULT_SCAN_INTENSITY,
    normalizeScanIntensity: normalizeScanIntensity,
    scanIntensityIndex: scanIntensityIndex,
    scanIntensityTier: scanIntensityTier,
    scanIntensityLabelOf: scanIntensityLabelOf,
    resolvePluginOrigin: resolvePluginOrigin,
    ORIGIN_META: ORIGIN_META,
    ORIGIN_FILTERS: ORIGIN_FILTERS,
    STATUS: STATUS,
    // ===== 任务单 22 · 全部插件清单排序（只挂载纯函数，绝不暴露会改宿主状态的能力）=====
    ALL_SORT_OPTIONS: ALL_SORT_OPTIONS,
    ALL_SORT_STORAGE_KEY: ALL_SORT_STORAGE_KEY,
    DEFAULT_ALL_SORT: DEFAULT_ALL_SORT,
    normalizeAllSort: normalizeAllSort,
    pluginUpdatedAtMs: pluginUpdatedAtMs,
    pluginLastUsedAtMs: pluginLastUsedAtMs,
    sortPluginsByAllSort: sortPluginsByAllSort,
    // ===== 任务单 18 · 3 层工作台新增的纯函数 =====
    safeRepoUrl: safeRepoUrl,
    repoLinkLabel: repoLinkLabel,
    buildSelfUpdateCheckRequest: buildSelfUpdateCheckRequest,
    buildSelfUpgradeRequest: buildSelfUpgradeRequest,
    buildFailedRetryRequest: buildFailedRetryRequest,
    isStaleCachedReport: isStaleCachedReport,
    isCachedReportOutOfSyncWithQuick: isCachedReportOutOfSyncWithQuick,
    safeSkills: safeSkills,
    pluginSkillCount: pluginSkillCount,
    pluginSkillTokens: pluginSkillTokens,
    pluginTotalContextTokens: pluginTotalContextTokens,
    // ===== 0.4.1 修复：休眠减负按工具名去重 + UTC 日期口径（只挂纯函数）=====
    computeSelectionSavings: computeSelectionSavings,
    formatDateOnly: formatDateOnly,
    WORKBENCH_VIEWS: WORKBENCH_VIEWS,
    SCAN_STAGE_TEXTS: SCAN_STAGE_TEXTS,
    COMPAT_VIEW_GROUPS: COMPAT_VIEW_GROUPS,
    ALL_PLUGIN_CHIPS: ALL_PLUGIN_CHIPS,
    overviewTodoSpecs: overviewTodoSpecs,
    topBurdenPlugins: topBurdenPlugins,
    disabledReason: disabledReason,
    runtimeMinorLabel: runtimeMinorLabel,
    runtimeStableLabel: runtimeStableLabel,
    compatBadgeMeta: compatBadgeMeta,
    busyExplain: busyExplain,
    busyLockReason: busyLockReason,
    actionLockReason: actionLockReason,
    BUSY_ESCAPE_DELAY_MS: BUSY_ESCAPE_DELAY_MS,
    HOT_RELOAD_EXPECTATION: HOT_RELOAD_EXPECTATION,
    requestTimeoutMs: requestTimeoutMs,
    scanRequestTimeoutMs: scanRequestTimeoutMs,
    REQUEST_TIMEOUT_MS: REQUEST_TIMEOUT_MS,
    REQUEST_TIMEOUT_LONG_MS: REQUEST_TIMEOUT_LONG_MS,
    SLOT_SLIM_TABS: SLOT_SLIM_TABS,
    // ===== M4 · 方案 A 推荐卡（只挂纯函数与常量）=====
    HIDE_SKILL_PROMO_KEY: HIDE_SKILL_PROMO_KEY,
    buildSkillSlimInstallCommand: buildSkillSlimInstallCommand,
    buildSkillInstallIssueLink: buildSkillInstallIssueLink,
    FAMILY_SCAN_MODE_KEY: FAMILY_SCAN_MODE_KEY,
    normalizeFamilyScanMode: normalizeFamilyScanMode,
    buildDetentLinearTiming: buildDetentLinearTiming,
    matchPluginByOwner: matchPluginByOwner,
    sortExternalTabs: sortExternalTabs,
    buildFamilyTabOwnerProps: buildFamilyTabOwnerProps,
    STYLE_TEXT: STYLE_TEXT,
    THEME_VARS: THEME_VARS,
  }
  if (typeof window !== 'undefined') {
    try { window.__pluginSlimTestExports = TEST_EXPORTS } catch (_) { /* 只读宿主窗口：忽略即可。 */ }
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({ id: 'dsh-plugin-slim', factory: function (require) { return createPanelPlugin(require('react')) } })
  }
})()
