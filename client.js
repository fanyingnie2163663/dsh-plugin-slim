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
  var QUICK_CHECK_DELAY_MS = 1200
  var SLOT_PANEL_LIST = 'sidebar.panellist'
  var SLOT_MAIN = 'main'
  var cachedReport = null
  var upgradeNotice = null
  var quickCheckAutoRan = false
  var quickCheckInFlight = false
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
    'zero-burden': { label: '零工具负担 · 放心留着', className: 'muted' },
    protected: { label: '受保护', className: 'muted' },
  }

  var COMPAT_BADGES = {
    'bundle-skipped': { label: '门禁跳过', tone: 'danger', hint: 'DSH 0.3 运行时门禁判定不通过，该插件被直接跳过（通常根本不会加载）。' },
    'row-denied': { label: '行被禁用', tone: 'danger', hint: 'DSH 插件清单里的这一行被显式禁用，插件不会被加载。' },
    'load-failed': { label: '加载未激活', tone: 'danger', hint: '门禁通过且处于启用状态，但运行时没能真正激活（通常是插件自身加载失败）。' },
    'rc-risk': { label: '0.3 正式版风险', tone: 'warn', hint: '当前预发布运行时还能用，但 DSH 0.3.0 正式版发布后可能失效。' },
    'exempted': { label: '已风险豁免', tone: 'info', hint: '你已在 DSH 兼容性清单里显式豁免了这个插件的风险。' },
  }

  // 旧版 DSH 没有内置在线升级接口时的降级说明（悬浮/聚焦小窗里逐字展示）。
  var UPGRADE_FALLBACK_EXPLANATION = '当前 DSH 版本未提供内置在线升级接口。为避免绕过宿主写锁改坏配置，轻装改为提供官方终端升级命令，复制到终端执行即可（升级到 DSH 0.3 后支持面板内直接一键升级）。'

  // 宿主升级接口的错误码 → 人话提示。已知错误码用这里的文案，避免直接把接口原文丢给用户。
  var UPGRADE_ERROR_MESSAGES = {
    NO_COMPATIBLE_VERSION: '暂无适配当前 DSH 的新版本，建议先休眠该插件',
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

  // 这两个错误码意味着「轻装无法确认插件当前是否已被改动」，绝不能对外宣称「没有被改动」。
  var UNCERTAIN_UPGRADE_CODES = {
    UPGRADE_REFRESH_FAILED: true,
    UPGRADE_RESULT_UNKNOWN: true,
  }

  // 升级结果不可信时的统一诚实提示（Kimi 审计 P1-3）。
  var UNCERTAIN_UPGRADE_HINT = '升级结果待确认，请点击「重新体检」查看当前版本。'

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
    if (typeof code !== 'string' || code === '') return false
    return Object.prototype.hasOwnProperty.call(UNCERTAIN_UPGRADE_CODES, code)
  }

  /** 生成轻装自身的官方升级命令；没有合法版本号时返回空串。 @param {unknown} version */
  function selfUpdateCommand(version) {
    if (typeof version !== 'string') return ''
    var value = version.trim()
    if (!value) return ''
    return 'dsh plugin --profile desktop add ' + SELF_PACKAGE_NAME + '@' + value
  }

  var ERA_HINTS = {
    'pre-dsh-0.3': '该插件的版本要求不满足当前 DSH 运行时，升级插件或停用它。',
    'rc-risk': '当前预发布运行时可用，但 DSH 0.3.0 正式版发布后可能失效。',
    'dsh-0.3-ready': '该插件已显式声明适配 DSH 0.3。',
    'pre-ds-v4.1': '发布时间早于 DeepSeek-V4.1 原生套件，同类旧外挂可能已经冗余。',
    'pre-ds-v4': '发布时间早于 DeepSeek-V4 时代，属于旧模型时代的脚手架。',
  }

  var FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'issues', label: '需排查' },
    { id: 'idle', label: '建议休眠' },
    { id: 'active', label: '常用工具' },
    { id: 'unknown', label: '待确认' },
    { id: 'zero', label: '零负担' },
    { id: 'sleeping', label: '已休眠' },
  ]

  var STYLE_TEXT = `
.ps-root{--ps-f-bg:#f6f8f7;--ps-f-card:#fff;--ps-f-soft:#f0f4f1;--ps-f-text:#1c2923;--ps-f-text2:#5b6b63;--ps-f-text3:#617168;--ps-f-border:#dce4df;--ps-f-accent:#287854;--ps-f-accent2:#1f6244;--ps-f-onaccent:#fff;--ps-f-focus:#3b956d;--ps-f-warn:#9a5a08;--ps-f-warnbg:#fff6e5;--ps-f-warnline:#eed8ae;--ps-f-info:#326c9b;--ps-f-infobg:#eef6fc;--ps-f-success:#23724d;--ps-f-successbg:#edf8f1;--ps-f-danger:#a13f3f;--ps-f-dangerbg:#fff2f1;--ps-f-brandtint:rgba(40,120,84,.12);--ps-bg:var(--bg-primary,var(--dsw-alias-bg-base,var(--ps-f-bg)));--ps-card:var(--bg-secondary,var(--ps-f-card));--ps-soft:var(--bg-tertiary,var(--ps-f-soft));--ps-text:var(--text-primary,var(--dsw-alias-label-primary,var(--ps-f-text)));--ps-text2:var(--text-secondary,var(--dsw-alias-label-secondary,var(--ps-f-text2)));--ps-text3:var(--text-tertiary,var(--dsw-alias-label-tertiary,var(--ps-f-text3)));--ps-border:var(--border-color,var(--dsw-alias-border-l2,var(--ps-f-border)));--ps-accent:var(--accent-color,var(--dsw-alias-state-business-primary,var(--ps-f-accent)));--ps-focus:var(--focus-ring-color,var(--ps-f-focus));--ps-f-sheen:rgba(255,255,255,.72);--ps-f-glow:rgba(40,120,84,.26);--ps-f-beam:rgba(20,102,66,.62);--ps-f-flow1:rgba(40,120,84,.22);--ps-f-flow2:rgba(196,138,24,.18);--ps-f-shadow:rgba(14,30,22,.22);--ps-sheen:var(--ps-f-sheen);--ps-glow:var(--ps-f-glow);display:flex;flex-direction:column;gap:16px;box-sizing:border-box;width:100%;max-width:1120px;min-width:0;min-height:100%;margin:0 auto;padding:24px;color:var(--ps-text);background:var(--ps-bg);font:13px/1.55 var(--font-family,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif));container-type:inline-size;container-name:plugin-slim;overflow-x:hidden}
:root[data-theme="dark"] .ps-root,:root.dark .ps-root,.ps-root[data-theme="dark"]{--ps-f-bg:#111713;--ps-f-card:#18201b;--ps-f-soft:#202a23;--ps-f-text:#e5ede8;--ps-f-text2:#a8b8ae;--ps-f-text3:#8fa096;--ps-f-border:#344239;--ps-f-accent:#79c9a1;--ps-f-accent2:#9bdcb9;--ps-f-onaccent:#10271b;--ps-f-focus:#8fd7b2;--ps-f-warn:#efbe6a;--ps-f-warnbg:#302719;--ps-f-warnline:#66502a;--ps-f-info:#8abde4;--ps-f-infobg:#1b2a36;--ps-f-success:#8bd2ac;--ps-f-successbg:#1b2d23;--ps-f-danger:#efa3a0;--ps-f-dangerbg:#352220;--ps-f-brandtint:rgba(121,201,161,.14);--ps-f-sheen:rgba(255,255,255,.18);--ps-f-glow:rgba(121,201,161,.20);--ps-f-beam:rgba(121,201,161,.52);--ps-f-flow1:rgba(121,201,161,.26);--ps-f-flow2:rgba(239,190,106,.20);--ps-f-shadow:rgba(0,0,0,.55)}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-root{--ps-f-bg:#111713;--ps-f-card:#18201b;--ps-f-soft:#202a23;--ps-f-text:#e5ede8;--ps-f-text2:#a8b8ae;--ps-f-text3:#8fa096;--ps-f-border:#344239;--ps-f-accent:#79c9a1;--ps-f-accent2:#9bdcb9;--ps-f-onaccent:#10271b;--ps-f-focus:#8fd7b2;--ps-f-warn:#efbe6a;--ps-f-warnbg:#302719;--ps-f-warnline:#66502a;--ps-f-info:#8abde4;--ps-f-infobg:#1b2a36;--ps-f-success:#8bd2ac;--ps-f-successbg:#1b2d23;--ps-f-danger:#efa3a0;--ps-f-dangerbg:#352220;--ps-f-brandtint:rgba(121,201,161,.14);--ps-f-sheen:rgba(255,255,255,.18);--ps-f-glow:rgba(121,201,161,.20);--ps-f-beam:rgba(121,201,161,.52);--ps-f-flow1:rgba(121,201,161,.26);--ps-f-flow2:rgba(239,190,106,.20);--ps-f-shadow:rgba(0,0,0,.55)}}
.ps-root *{box-sizing:border-box}.ps-root button,.ps-root input{font:inherit}.ps-root button{cursor:pointer}.ps-root button:disabled{cursor:not-allowed;opacity:.55}.ps-root button:focus-visible,.ps-root input:focus-visible,.ps-root summary:focus-visible,.ps-root a:focus-visible,.ps-root [tabindex]:focus-visible{outline:2px solid var(--ps-focus);outline-offset:2px}.ps-root a{color:var(--ps-accent);text-decoration:none}.ps-root a:hover{text-decoration:underline}.ps-root .ps-icon{display:block;flex:0 0 auto}.ps-root .ps-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.ps-root .ps-brand{display:flex;align-items:flex-start;gap:12px;min-width:0}.ps-root .ps-brandmark{display:grid;place-items:center;width:32px;height:32px;flex:0 0 32px;border:0;border-radius:9px;color:var(--ps-f-accent);background:var(--ps-f-brandtint)}.ps-root .ps-titleline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.ps-root h1{margin:0;font-size:21px;line-height:1.25;letter-spacing:.02em}.ps-root .ps-subtitle{margin:4px 0 0;color:var(--ps-text2);font-size:12px}.ps-root .ps-zerobadge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;color:var(--ps-f-success);background:var(--ps-f-successbg);font-size:12px;font-weight:650}.ps-root .ps-zerobadge:before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}.ps-root .ps-headactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}.ps-root .ps-scanage{color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}.ps-root .ps-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:36px;padding:8px 12px;border:1px solid var(--ps-border);border-radius:9px;color:var(--ps-text);background:var(--ps-card);font-weight:600;line-height:1.35;transition:background .16s ease,border-color .16s ease,transform .16s ease}.ps-root .ps-btn:hover:not(:disabled){background:var(--ps-soft);border-color:var(--ps-f-text3)}.ps-root .ps-btn:active:not(:disabled){transform:translateY(1px)}.ps-root .ps-btn-primary{border-color:var(--ps-accent);color:var(--ps-f-onaccent);background:var(--ps-accent)}.ps-root .ps-btn-primary:hover:not(:disabled){border-color:var(--ps-f-accent2);background:var(--ps-f-accent2)}.ps-root .ps-btn-quiet{border-color:transparent;background:transparent;color:var(--ps-text2)}.ps-root .ps-btn-small{min-height:32px;padding:4px 12px;font-size:12px}.ps-root .ps-hero{overflow:hidden;border:1px solid var(--ps-border);border-radius:16px;background:var(--ps-card);box-shadow:0 8px 26px rgba(24,48,35,.045)}.ps-root .ps-herobody{padding:24px}.ps-root .ps-eyebrow{display:flex;align-items:center;gap:8px;margin-bottom:8px;color:var(--ps-accent);font-size:12px;font-weight:700;letter-spacing:.08em}.ps-root .ps-conclusion{max-width:900px;margin:0;font-size:17px;line-height:1.65;font-weight:650;letter-spacing:.01em}.ps-root .ps-heronote{margin:8px 0 0;color:var(--ps-text2);font-size:12px}.ps-root .ps-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:20px}.ps-root .ps-stat{min-width:0;padding:12px 16px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-soft)}.ps-root .ps-statlabel{color:var(--ps-text2);font-size:12px}.ps-root .ps-statvalue{margin-top:4px;font-size:30px;line-height:1.25;font-weight:720;font-variant-numeric:tabular-nums;letter-spacing:-.02em}.ps-root .ps-statvalue small{font-size:12px;font-weight:550;letter-spacing:0}.ps-root .ps-statnote{margin-top:4px;color:var(--ps-text2);font-size:12px;line-height:1.5;overflow-wrap:anywhere}.ps-root .ps-primaryaction{margin-top:16px}.ps-root .ps-primaryaction .ps-btn{min-height:40px;padding:10px 16px;font-weight:650}.ps-root .ps-degraded{margin-bottom:18px;padding:12px 14px;border:1px solid var(--ps-f-warnline);border-radius:10px;background:var(--ps-f-warnbg)}.ps-root .ps-degraded-title{margin:0;color:var(--ps-f-warn);font-weight:700}.ps-root .ps-degraded ul{margin:6px 0 0;padding-left:20px;color:var(--ps-text2);font-size:12px}.ps-root .ps-degraded details{margin-top:6px;color:var(--ps-text2);font-size:12px}.ps-root .ps-degraded summary{cursor:pointer}.ps-root .ps-degraded pre{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.55 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace)}.ps-root .ps-confirm{padding:16px 20px;border-top:1px solid var(--ps-f-warnline);background:var(--ps-f-warnbg)}.ps-root .ps-confirm-title{margin:0 0 4px;color:var(--ps-f-warn);font-weight:700}.ps-root .ps-confirm p{margin:4px 0;color:var(--ps-text2);font-size:12px}.ps-root .ps-confirmlist{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}.ps-root .ps-confirmitem{display:inline-flex;align-items:center;gap:7px;padding:6px 9px;border:1px solid var(--ps-f-warnline);border-radius:8px;background:var(--ps-card);color:var(--ps-text);font-size:12px;cursor:pointer}.ps-root .ps-confirmitem:has(input:not(:checked)){opacity:.65}.ps-root .ps-confirmitem input{width:15px;height:15px;margin:0;accent-color:var(--ps-accent)}.ps-root .ps-confirmfacts{margin:10px 0;padding:10px 12px;border-radius:8px;background:var(--ps-card)}.ps-root .ps-confirmfacts p{overflow-wrap:anywhere}.ps-root .ps-confirmactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}.ps-root .ps-confirmselection{font-weight:650;color:var(--ps-text)}.ps-root .ps-banner{display:flex;align-items:flex-start;gap:8px;padding:12px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card);color:var(--ps-text2)}.ps-root .ps-banner-success{border-color:var(--ps-border);background:var(--ps-f-successbg)}.ps-root .ps-banner-error{border-color:var(--ps-f-danger);background:var(--ps-f-dangerbg);color:var(--ps-f-danger)}.ps-root .ps-banner-body{flex:1;min-width:0}.ps-root .ps-banner-title{color:var(--ps-text);font-weight:650}.ps-root .ps-banner-error .ps-banner-title{color:var(--ps-f-danger)}.ps-root .ps-banner-hint{margin-top:4px;font-size:12px;overflow-wrap:anywhere}.ps-root .ps-banner details{margin-top:6px;font-size:12px}.ps-root .ps-banner summary{cursor:pointer}.ps-root .ps-banner pre{white-space:pre-wrap;overflow-wrap:anywhere}.ps-root .ps-banner .ps-btn{flex:0 0 auto}.ps-root .ps-path{display:inline-block;max-width:100%;margin:4px 0;padding:3px 6px;border-radius:5px;background:var(--ps-soft);color:var(--ps-text);font:12px/1.5 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere;user-select:text}.ps-root .ps-banner-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.ps-root .ps-warninglist{margin:0;padding-left:20px;color:var(--ps-f-warn);font-size:12px}.ps-root .ps-listhead{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-top:0}.ps-root .ps-sectiontitle{margin:0;font-size:15px}.ps-root .ps-sectionnote{margin:4px 0 0;color:var(--ps-text2);font-size:12px}.ps-root .ps-search{position:relative;flex:0 1 260px;min-width:180px}.ps-root .ps-search .ps-icon{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:var(--ps-text3);pointer-events:none}.ps-root .ps-search input{width:100%;height:36px;padding:8px 12px 8px 36px;border:1px solid var(--ps-border);border-radius:9px;color:var(--ps-text);background:var(--ps-card);outline:none}.ps-root .ps-search input::placeholder{color:var(--ps-text3)}.ps-root .ps-search input:focus{border-color:var(--ps-focus)}.ps-root .ps-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;padding:4px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-soft)}.ps-root .ps-tab{min-height:32px;padding:4px 12px;border:0;border-radius:7px;background:transparent;color:var(--ps-text2);font-size:12px}.ps-root .ps-tab:hover{background:var(--ps-card);color:var(--ps-text)}.ps-root .ps-tab[aria-selected="true"]{background:var(--ps-card);color:var(--ps-text);font-weight:650;box-shadow:0 1px 4px rgba(20,40,28,.08)}.ps-root .ps-count{display:inline-block;margin-left:4px;color:var(--ps-text3);font-variant-numeric:tabular-nums}.ps-root .ps-plugins{display:flex;flex-direction:column;gap:8px}.ps-root .ps-plugin{overflow:hidden;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-card)}.ps-root .ps-plugin-main{display:flex;align-items:center;gap:16px;padding:16px}.ps-root .ps-plugin-info{flex:1;min-width:0}.ps-root .ps-plugin-topline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.ps-root .ps-plugin-name{margin:0;font-size:14px;font-weight:680;overflow-wrap:anywhere}.ps-root .ps-version{color:var(--ps-text3);font-size:12px;font-variant-numeric:tabular-nums}.ps-root .ps-status{display:inline-flex;align-items:center;min-height:20px;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:650;white-space:nowrap}.ps-root .ps-status-warning{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}.ps-root .ps-status-neutral{color:var(--ps-text2);background:var(--ps-soft)}.ps-root .ps-status-info{color:var(--ps-f-info);background:var(--ps-f-infobg)}.ps-root .ps-status-muted{color:var(--ps-text2);background:var(--ps-soft)}.ps-root .ps-status-success{color:var(--ps-f-success);background:var(--ps-f-successbg)}.ps-root .ps-description{margin:8px 0 0;color:var(--ps-text2);font-size:12px;overflow-wrap:anywhere}.ps-root .ps-dependency{margin:8px 0 0;padding:6px 9px;border-radius:7px;color:var(--ps-f-info);background:var(--ps-f-infobg);font-size:12px;overflow-wrap:anywhere}.ps-root .ps-scannote{margin:8px 0 0;padding:7px 10px;border-left:2px solid var(--ps-f-info);border-radius:6px;color:var(--ps-f-info);background:var(--ps-f-infobg);font-size:12px;overflow-wrap:anywhere}.ps-root .ps-btn-inline{display:inline-flex;align-items:center;justify-content:center;min-height:26px;padding:3px 9px;border:1px solid var(--ps-border);border-radius:7px;color:var(--ps-f-info);background:var(--ps-f-infobg);font-size:12px;font-weight:600;line-height:1.35;white-space:nowrap;transition:background .16s ease,border-color .16s ease,transform .16s ease}.ps-root .ps-btn-inline:hover:not(:disabled){border-color:var(--ps-f-info);background:var(--ps-soft)}.ps-root .ps-btn-inline:active:not(:disabled){transform:translateY(1px)}.ps-root .ps-scanlimit{white-space:normal}.ps-root .ps-metrics{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;color:var(--ps-text2);font-size:12px;font-variant-numeric:tabular-nums}.ps-root .ps-metrics>span+span:before{content:"·";margin-right:8px;color:var(--ps-text3)}.ps-root .ps-plugin-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}.ps-root .ps-plugin-actions .ps-btn{min-width:66px}.ps-root .ps-tooltoggle{display:inline-flex;align-items:center;gap:4px;margin-top:8px;padding:0;border:0;background:none;color:var(--ps-accent);font-size:12px}.ps-root .ps-tooltoggle .ps-icon{transition:transform .16s ease}.ps-root .ps-tooltoggle[aria-expanded="true"] .ps-icon{transform:rotate(180deg)}.ps-root .ps-tools{border-top:1px solid var(--ps-border);background:var(--ps-soft);padding:4px 16px}.ps-root .ps-tool{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--ps-border)}.ps-root .ps-tool:last-child{border-bottom:0}.ps-root .ps-tool-main{flex:1;min-width:0}.ps-root .ps-tool-name{display:block;font:12px/1.45 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere}.ps-root .ps-tool-desc{margin-top:4px;color:var(--ps-text2);font-size:12px;overflow-wrap:anywhere}.ps-root .ps-tool-meta{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;color:var(--ps-text2);font-size:12px;text-align:right}.ps-root .ps-loadbadge{padding:4px 8px;border:1px solid var(--ps-border);border-radius:5px;white-space:nowrap}.ps-root .ps-empty{padding:32px 16px;border:1px dashed var(--ps-border);border-radius:12px;text-align:center;color:var(--ps-text2);background:var(--ps-card)}.ps-root .ps-emptyicon{display:flex;justify-content:center;margin-bottom:12px;color:var(--ps-f-accent);opacity:.25}.ps-root .ps-healthymark{display:flex;justify-content:center;margin:0 auto 12px;color:var(--ps-f-accent);opacity:.25}.ps-root .ps-empty strong{display:block;margin-bottom:4px;color:var(--ps-text)}.ps-root .ps-empty .ps-btn{margin-top:12px}.ps-root .ps-details{overflow:hidden;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card)}.ps-root .ps-details summary{display:flex;align-items:center;gap:8px;padding:12px 16px;cursor:pointer;color:var(--ps-text2);list-style:none}.ps-root .ps-details summary::-webkit-details-marker{display:none}.ps-root .ps-details summary:after{content:"›";margin-left:auto;transform:rotate(90deg);transition:transform .16s ease}.ps-root .ps-details:not([open]) summary:after{transform:rotate(0deg)}.ps-root .ps-details-body{padding:0 16px 12px;color:var(--ps-text2);font-size:12px}.ps-root .ps-protectedrow{display:flex;align-items:flex-start;gap:8px;padding:10px 0;border-top:1px solid var(--ps-border)}.ps-root .ps-protectedname{flex:0 1 38%;color:var(--ps-text);overflow-wrap:anywhere}.ps-root .ps-protectedmetrics{flex:0 0 auto;color:var(--ps-text2);font-variant-numeric:tabular-nums}.ps-root .ps-protectreason{flex:1;min-width:0;overflow-wrap:anywhere}.ps-root .ps-unattributed{display:flex;flex-direction:column;gap:6px}.ps-root .ps-unattributedrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 9px;border-radius:6px;background:var(--ps-soft)}.ps-root .ps-unattributed code{color:var(--ps-text);font-size:12px;overflow-wrap:anywhere}.ps-root .ps-unattributedmeta{color:var(--ps-text2);font-size:12px}.ps-root .ps-footer{padding-top:4px;color:var(--ps-text3);font-size:12px;line-height:1.75}.ps-root .ps-footer p{margin:0}.ps-root .ps-footerlinks{display:flex;gap:12px;flex-wrap:wrap;margin-top:4px}.ps-root .ps-glossary{margin-top:6px;color:var(--ps-text2)}.ps-root .ps-glossary summary{cursor:pointer;color:var(--ps-accent)}.ps-root .ps-glossary dl{display:grid;grid-template-columns:max-content 1fr;gap:5px 12px;margin:8px 0 0}.ps-root .ps-glossary dt{font-weight:650;color:var(--ps-text)}.ps-root .ps-glossary dd{margin:0}.ps-root .ps-skeleton{position:relative;overflow:hidden;background:var(--ps-soft);border-radius:7px;color:transparent!important}.ps-root .ps-skeleton:after{content:"";position:absolute;inset:0;transform:translateX(-100%);background:linear-gradient(90deg,transparent,rgba(255,255,255,.32),transparent);animation:ps-shimmer 1.4s infinite}.ps-root .ps-skeleton-title{width:min(90%,620px);height:52px}.ps-root .ps-skeleton-stat{height:105px}.ps-root .ps-loadingnote{margin-top:16px;color:var(--ps-text2);font-size:12px}@keyframes ps-shimmer{to{transform:translateX(100%)}}@media(prefers-reduced-motion:reduce){.ps-root *{scroll-behavior:auto!important;animation:none!important;transition:none!important}}
@container plugin-slim (max-width:650px){.ps-root{padding:16px 12px 24px;gap:16px}.ps-root .ps-header{flex-direction:column;gap:12px}.ps-root .ps-headactions{width:100%;justify-content:flex-start}.ps-root .ps-herobody{padding:16px}.ps-root .ps-conclusion{font-size:15px}.ps-root .ps-stats{grid-template-columns:1fr;gap:8px}.ps-root .ps-stat{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;padding:12px}.ps-root .ps-statvalue{grid-row:1/3;grid-column:2;margin:0 0 0 12px;font-size:24px;text-align:right}.ps-root .ps-statnote{margin-top:4px}.ps-root .ps-listhead{align-items:stretch;flex-direction:column}.ps-root .ps-search{flex:auto;min-width:0;width:100%}.ps-root .ps-tabs{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin}.ps-root .ps-tab{flex:0 0 auto}.ps-root .ps-plugin-main{align-items:flex-start;gap:12px;padding:12px}.ps-root .ps-plugin-actions{flex-direction:column-reverse;align-items:stretch}.ps-root .ps-plugin-actions .ps-btn{min-width:60px;padding-left:8px;padding-right:8px}.ps-root .ps-tool{align-items:flex-start;flex-direction:column;gap:8px}.ps-root .ps-tool-meta{justify-content:flex-start;text-align:left}.ps-root .ps-confirm{padding:12px}.ps-root .ps-protectedrow{flex-direction:column;gap:4px}.ps-root .ps-protectedname{flex:auto}.ps-root .ps-banner{flex-wrap:wrap}.ps-root .ps-banner .ps-btn{margin-left:24px}.ps-root .ps-glossary dl{grid-template-columns:1fr;gap:2px}.ps-root .ps-glossary dd{margin-bottom:6px}.ps-root .ps-switch{padding:4px 10px 4px 7px}.ps-root .ps-plugin-meta{gap:6px}.ps-root .ps-upgradebody{padding:15px 14px}.ps-root .ps-upgradetitle{font-size:17px}.ps-root .ps-diag{padding:10px 11px}.ps-root .ps-diag-cmd{width:100%}}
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
.ps-root .ps-feedbackbtn{position:relative;display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:5px 11px;border:1px solid transparent;border-radius:999px;color:var(--ps-text2);background:transparent;font-size:12px;font-weight:600;line-height:1.35;text-decoration:none;transition:color .18s ease,background .18s ease,border-color .18s ease}
.ps-root .ps-feedbackbtn:hover{color:var(--ps-accent);border-color:var(--ps-border);background:var(--ps-soft);text-decoration:none}
.ps-root .ps-feedbackicon{width:15px;height:15px;flex:0 0 auto;transition:transform .22s cubic-bezier(.34,1.56,.64,1)}
.ps-root .ps-feedbackbtn:hover .ps-feedbackicon{transform:translateY(-1px) scale(1.08)}
.ps-root .ps-ghslide{position:relative;z-index:3;display:grid;grid-template-columns:0fr;margin-left:-7px;opacity:0;transform:translateZ(0);transition:grid-template-columns .28s cubic-bezier(.22,1,.36,1),margin-left .28s cubic-bezier(.22,1,.36,1),opacity .18s ease}
.ps-root .ps-feedbackbtn .ps-ghslide{margin-left:-6px}
.ps-root .ps-ghslide-inner{overflow:hidden;white-space:nowrap;color:var(--ps-text2);font-weight:500}
.ps-root .ps-starbtn:hover .ps-ghslide,.ps-root .ps-starbtn:focus-visible .ps-ghslide,.ps-root .ps-feedbackbtn:hover .ps-ghslide,.ps-root .ps-feedbackbtn:focus-visible .ps-ghslide{grid-template-columns:1fr;margin-left:0;opacity:1}
@property --ps-beam{syntax:"<angle>";inherits:false;initial-value:0deg}
@keyframes ps-starbeam{from{--ps-beam:0deg}to{--ps-beam:360deg}}
@keyframes ps-starflow{0%{background-position:100% 50%}50%{background-position:0% 50%}100%{background-position:100% 50%}}
@keyframes ps-sheen{0%{transform:translateX(-140%) skewX(-10deg);opacity:0}18%{opacity:1}100%{transform:translateX(340%) skewX(-10deg);opacity:0}}
@keyframes ps-sheen-idle{0%,62%{transform:translateX(-140%) skewX(-10deg);opacity:0}72%{opacity:.95}96%,100%{transform:translateX(340%) skewX(-10deg);opacity:0}}
@keyframes ps-staridle{0%,100%{transform:translateY(0) rotate(0) scale(1)}50%{transform:translateY(-1.5px) rotate(-6deg) scale(1.06)}}
@keyframes ps-twinkle{0%,100%{opacity:.22;transform:scale(.7)}50%{opacity:.95;transform:scale(1.05)}}
/* ===== 降低动态效果：完整关闭动画与位移 ===== */
@media(prefers-reduced-motion:reduce){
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
.ps-root .ps-feedbackbtn:hover .ps-feedbackicon{transform:none!important}
.ps-root .ps-ghslide{transition:none!important}
.ps-root .ps-btn-lg:hover:not(:disabled),.ps-root .ps-btn-lg:active:not(:disabled){transform:none!important}
}
@container plugin-slim (max-width:650px){
.ps-root .ps-idlebody{min-height:auto;padding:30px 16px 24px}
.ps-root .ps-idleart{width:120px;height:120px}
.ps-root .ps-illus{width:108px;height:108px}
.ps-root .ps-idleeyebrow{margin-top:16px}
.ps-root .ps-idletitle{margin-top:12px;font-size:21px}
.ps-root .ps-idlenote{margin-top:10px;font-size:12.5px;line-height:1.8}
.ps-root .ps-idleaction{margin-top:20px}
.ps-root .ps-btn-lg{min-height:42px;padding:10px 22px;font-size:14px}
.ps-root .ps-idlefeatures{grid-template-columns:1fr;gap:9px;margin-top:24px;padding-top:18px}
.ps-root .ps-idlefeature{padding:11px 12px}
.ps-root .ps-ghgroup{width:100%;justify-content:flex-start;padding-top:8px;border-top:1px solid var(--ps-border)}
.ps-root .ps-ghslide{display:none}
.ps-root .ps-ghdivider{display:none}
.ps-root .ps-empty{padding:28px 16px}
.ps-root .ps-emptyicon .ps-illus{width:56px;height:56px}
}
@supports not (text-wrap:balance){.ps-root .ps-idletitle{max-width:6.2em}.ps-root .ps-idlenote{text-wrap:pretty}}

/* ===== 侧栏开机快检角标（全局生效，不限定在 .ps-root 内） ===== */
.ps-iconwrap{position:relative;display:inline-grid;place-items:center;line-height:0}
.ps-iconwrap-alert{filter:drop-shadow(0 2px 6px rgba(20,30,25,.2))}
.ps-iconbadge{position:absolute;top:-7px;right:-10px;z-index:3;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;border-radius:999px;font:700 11px/1 var(--font-family,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif));font-variant-numeric:tabular-nums;letter-spacing:0;white-space:nowrap;color:#fff}
.ps-iconbadge-error{background:linear-gradient(180deg,#f0655a,#bd2418);box-shadow:0 0 0 2px var(--bg-primary,var(--dsw-alias-bg-base,#fff)),0 2px 10px rgba(189,36,24,.55)}
.ps-iconbadge-warn{background:linear-gradient(180deg,#f9c852,#d08608);box-shadow:0 0 0 2px var(--bg-primary,var(--dsw-alias-bg-base,#fff)),0 2px 10px rgba(208,134,8,.5);color:#3d2600}
.ps-iconpulse{position:absolute;inset:-5px;z-index:1;border-radius:999px;pointer-events:none;opacity:0}
.ps-iconpulse-error{box-shadow:0 0 0 2px rgba(226,64,54,.6),0 0 14px rgba(226,64,54,.38);animation:ps-quickpulse 2.6s ease-out infinite}
.ps-iconpulse-warn{box-shadow:0 0 0 2px rgba(240,178,60,.55),0 0 14px rgba(240,178,60,.32);animation:ps-quickpulse 3s ease-out infinite}
@keyframes ps-quickpulse{0%{transform:scale(.7);opacity:.9}70%{transform:scale(1.35);opacity:0}100%{transform:scale(1.35);opacity:0}}
@media(prefers-reduced-motion:reduce){.ps-iconpulse{animation:none!important;opacity:.45!important}}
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
.ps-root .ps-releaseage{color:var(--ps-text3)}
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
.ps-root .ps-compat-warn{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}
.ps-root .ps-compat-info{color:var(--ps-f-info);background:var(--ps-f-infobg)}
.ps-root .ps-compat-ok{color:var(--ps-f-success);background:var(--ps-f-successbg)}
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
.ps-root .ps-diag{margin-top:10px;padding:12px 13px;border:1px solid var(--ps-f-warnline);border-left:3px solid var(--ps-f-warn);border-radius:10px;background:var(--ps-f-warnbg)}
.ps-root .ps-diag-title{margin:0 0 6px;color:var(--ps-f-warn);font-size:12px;font-weight:700;letter-spacing:.04em}
.ps-root .ps-diag-reason{margin:0;color:var(--ps-text);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-hint{margin:6px 0 0;color:var(--ps-text2);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-bundle{margin:6px 0 0;color:var(--ps-f-info);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.ps-root .ps-diag-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px}
.ps-root .ps-diag-cmd{display:inline-block;max-width:100%;padding:5px 8px;border:1px solid var(--ps-border);border-radius:7px;background:var(--ps-card);color:var(--ps-text);font:12px/1.5 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere;user-select:text}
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
`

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

  function getQuickCheckSnapshot() {
    return {
      enabled: readAutoQuickCheckEnabled(),
      status: quickCheckState.status,
      data: quickCheckState.data,
      issueCount: quickCheckState.issueCount,
      severity: quickCheckState.severity,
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

  function runQuickCheck() {
    if (!readAutoQuickCheckEnabled()) {
      resetQuickCheckState()
      emitQuickCheck()
      return Promise.resolve(null)
    }
    if (quickCheckInFlight) return Promise.resolve(null)
    quickCheckInFlight = true
    quickCheckState.status = 'loading'
    emitQuickCheck()
    return request('quick-check').then(function (data) {
      quickCheckInFlight = false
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

  function formatDateOnly(value) {
    if (!value) return ''
    var date = new Date(value)
    if (isNaN(date.getTime())) return ''
    var month = String(date.getMonth() + 1)
    var day = String(date.getDate())
    if (month.length < 2) month = '0' + month
    if (day.length < 2) day = '0' + day
    return date.getFullYear() + '-' + month + '-' + day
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

  function request(path, options) {
    var init = options || {}
    var headers = { Accept: 'application/json' }
    if (init.body) headers['Content-Type'] = 'application/json'
    return fetch(API_BASE + path, {
      method: init.method || 'GET', headers: headers, body: init.body,
      cache: 'no-store', credentials: 'same-origin',
    }).then(function (response) {
      return response.json().catch(function () {
        throw new Error('服务返回了无法识别的内容，请重新体检。')
      }).then(function (data) {
        if (!response.ok || (data && data.ok === false)) {
          var error = new Error(data && data.error ? data.error : '操作未完成（HTTP ' + response.status + '），请稍后重试。')
          if (data) {
            error.code = data.code || ''
            error.detail = data.detail || ''
            error.snapshotId = data.snapshotId || null
            error.canRevertChanges = data.canRevertChanges === true
          }
          throw error
        }
        return data
      })
    }, function () {
      throw new Error('无法连接轻装服务，请确认 DSH 正在运行，或稍后重试。')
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
          if (quickCheckAutoRan) return
          quickCheckAutoRan = true
          runQuickCheck()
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
      return h('span', {
        className: 'ps-iconwrap' + (alerting ? ' ps-iconwrap-alert ps-iconwrap-' + severity : ''),
        role: 'img',
        'aria-label': label,
        title: label,
      },
        renderBrandIcon(React, 22),
        alerting ? h('span', { className: 'ps-iconpulse ps-iconpulse-' + severity, 'aria-hidden': 'true' }) : null,
        alerting ? h('span', { className: 'ps-iconbadge ps-iconbadge-' + severity, 'aria-hidden': 'true' }, count > 9 ? '9+' : formatNumber(count)) : null)
    }
  }

  function createPage(React) {
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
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
      else if (name === 'clock') paths = [h('circle', { key: 'a', cx: 12, cy: 12, r: 8 }), h('path', { key: 'b', d: 'M12 7.4V12l3.2 2' })]
      return h('svg', { className: extraClass ? extraClass : 'ps-icon', width: size || 15, height: size || 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, paths)
    }

    function statusBadge(plugin) {
      var status = plugin && plugin.status
      var confidence = plugin && plugin.attributionConfidence
      if (status !== 'sleeping' && plugin.scanIncomplete === true) {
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

    function compatMeta(plugin) {
      var compat = plugin && plugin.compat
      if (!compat || typeof compat.status !== 'string') return null
      var meta = COMPAT_BADGES[compat.status]
      if (!meta) return null
      return { label: meta.label, tone: meta.tone, hint: (typeof compat.reason === 'string' && compat.reason) ? compat.reason : meta.hint }
    }

    function CompatBadge(plugin) {
      var meta = compatMeta(plugin)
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
      var source = plugin && typeof plugin.releaseDateSource === 'string' ? plugin.releaseDateSource : ''
      var published = plugin && typeof plugin.publishedAt === 'string' ? plugin.publishedAt : ''
      if (source === 'npm' && published) {
        var publishedDate = formatDateOnly(published)
        if (publishedDate) return { text: '发布于 ' + publishedDate, hint: '来自 npm 公开元数据的真实发布日期。' }
      }
      var installed = plugin && typeof plugin.installedAt === 'string' ? plugin.installedAt : ''
      if (installed) {
        var installedDate = formatDateOnly(installed)
        if (installedDate) return { text: '安装于 ' + installedDate, hint: '这是本机安装时间，不是 npm 发布日期（尚未核对 npm 发布日期）。' }
      }
      return null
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

    function Header(options) {
      var report = options.report
      var loading = options.loading
      var busy = options.busy
      var scanAge = options.scanAge
      var quick = options.quick || {}
      var checkingReleases = options.checkingReleases === true
      var onRefresh = options.onRefresh
      var onUndo = options.onUndo
      var onToggleQuickCheck = options.onToggleQuickCheck
      var onCheckReleases = options.onCheckReleases
      var onCopySelfUpdate = options.onCopySelfUpdate
      var selfUpdateCopied = options.selfUpdateCopied === true
      var selfUpdateError = typeof options.selfUpdateError === 'string' ? options.selfUpdateError : ''
      var snapshot = report && report.latestSnapshot
      var snapshotSummary = snapshot && snapshot.summary ? snapshot.summary : '最近一次配置修改'
      var undoTitle = '仅撤最近一次修改，最多保留 ' + formatNumber(report && report.summary && report.summary.maxSnapshots || 20) + ' 份快照。'
      var patchWritable = !report || !report.summary || report.summary.patchWritable !== false
      if (!patchWritable) undoTitle += ' 配置文件当前不可写，暂不可撤销。'
      if (snapshot && snapshot.externalModified === true) undoTitle += ' 检测到配置文件曾被外部修改；撤销时若发生冲突，可选择只还原插件开关。'
      var quickEnabled = quick.enabled !== false
      var quickIssueCount = number(quick.issueCount)
      var quickDegraded = Boolean(quick.data && quick.data.degraded === true)
      var releaseCheckedAt = report && report.summary && typeof report.summary.releaseCacheCheckedAt === 'string' ? report.summary.releaseCacheCheckedAt : ''
      var releaseParts = releaseCheckedAt ? lastUsedParts(releaseCheckedAt, options.nowMs) : null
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
      // 轻装自身版本号与更新提示：全部来自体检报告里的 summary 字段，没有报告时宁可不显示，也不硬编码假版本。
      var selfSummary = report && report.summary ? report.summary : {}
      var selfVersion = typeof selfSummary.selfVersion === 'string' ? selfSummary.selfVersion.trim() : ''
      var selfLatestVersion = typeof selfSummary.selfLatestVersion === 'string' ? selfSummary.selfLatestVersion.trim() : ''
      var selfUpdateAvailable = selfSummary.selfUpdateAvailable === true && selfLatestVersion !== ''
      return h('header', { className: 'ps-header' },
        h('div', { className: 'ps-brand' },
          h('div', { className: 'ps-brandmark' }, renderBrandIcon(React, 20)),
          h('div', null,
            h('div', { className: 'ps-titleline' },
              h('h1', null, '轻装'),
              selfVersion ? h('span', { className: 'ps-selfversion', title: '轻装自身版本 v' + selfVersion + '（版本号来自本机安装包，不联网查询）' }, 'v' + selfVersion) : null,
              selfUpdateAvailable ? h('button', {
                type: 'button',
                className: 'ps-selfupdate' + (selfUpdateCopied ? ' is-copied' : ''),
                onClick: onCopySelfUpdate,
                title: selfUpdateError || ('轻装有新版本 v' + selfLatestVersion + '，点击复制升级命令，在终端运行即可更新'),
                'aria-label': '轻装有新版本 v' + selfLatestVersion + '，点击复制升级命令，在终端运行即可更新',
              }, h('span', { className: 'ps-selfupdatedot', 'aria-hidden': 'true' }),
                selfUpdateCopied ? '已复制更新命令 ✓' : '有新版本 v' + selfLatestVersion,
                h('svg', { className: 'ps-selfupdatearrow', width: 11, height: 11, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
                  h('path', { d: 'M12 19V6' }), h('path', { d: 'm6 12 6-6 6 6' }))) : null,
              selfUpdateError ? h('span', { className: 'ps-selfupdateerr', role: 'status' }, selfUpdateError) : null,
              h('span', { className: 'ps-zerobadge', title: '轻装面板自身不注册 Agent 工具，不额外占用模型每轮上下文' }, '轻装自身 · 0 个常驻工具')),
            h('p', { className: 'ps-subtitle' }, '插件上下文体检与一键休眠'))),
        h('div', { className: 'ps-headactions' },
          scanAge ? h('span', { className: 'ps-scanage', title: '上次体检时间：' + scanAge.full }, '上次体检：' + scanAge.relative) : null,
          releaseParts ? h('span', { className: 'ps-scanage ps-releaseage', title: '上次核对 npm 发布日期时间：' + releaseParts.full }, '上次核对发布日期：' + releaseParts.relative) : null,
          h('label', { className: 'ps-switch' + (quickEnabled ? ' is-on' : ''), title: quickTitle },
            h('input', {
              type: 'checkbox', checked: quickEnabled,
              onChange: function (event) { onToggleQuickCheck(event && event.target ? event.target.checked === true : !quickEnabled) },
              'aria-label': '开机自动快检',
            }),
            h('span', { className: 'ps-switchtrack', 'aria-hidden': 'true' }, h('span', { className: 'ps-switchthumb' })),
            h('span', { className: 'ps-switchlabel' }, '开机快检')),
          h('button', {
            type: 'button', className: 'ps-btn ps-btn-small', onClick: onCheckReleases,
            disabled: loading || Boolean(busy) || checkingReleases,
            title: '按需查询 npm 公开元数据，核对每个插件的真实发布日期；结果按 name@version 永久缓存在本机，不上传任何本地数据',
          }, glyph('clock', 14), checkingReleases ? '核对中…' : '核对发布日期'),
          snapshot ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: onUndo, disabled: loading || Boolean(busy) || !patchWritable, title: undoTitle },
            glyph('undo', 14), busy === 'undo' ? '撤销中…' : '撤销：' + snapshotSummary) : null,
          report ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: onRefresh, disabled: loading || Boolean(busy) }, glyph('refresh', 14), loading ? '体检中…' : '重新体检') : null,
          report ? h('span', { className: 'ps-ghdivider', 'aria-hidden': 'true' }) : null,
          h('div', { className: 'ps-ghgroup' },
            h('a', {
              className: 'ps-starbtn', href: REPO_URL, target: '_blank', rel: 'noreferrer',
              'aria-label': '在 GitHub 给 dsh-plugin-slim 点个 Star（在新标签页打开）',
            },
              h('span', { className: 'ps-starbtn-ring', 'aria-hidden': 'true' }),
              h('span', { className: 'ps-starbtn-core', 'aria-hidden': 'true' },
                h('span', { className: 'ps-starbtn-sheen', 'aria-hidden': 'true' })),
              h('span', { className: 'ps-starbtn-star', 'aria-hidden': 'true' }, starBadge()),
              h('span', { className: 'ps-starbtn-label' }, '求个 Star'),
              h('span', { className: 'ps-ghslide', 'aria-hidden': 'true' },
                h('span', { className: 'ps-ghslide-inner' }, '· 喜欢轻装？欢迎点亮'))),
            h('a', {
              className: 'ps-feedbackbtn', href: ISSUES_URL, target: '_blank', rel: 'noreferrer',
              'aria-label': '在 GitHub 提交问题反馈（在新标签页打开）',
            }, glyph('feedback', 15, 'ps-feedbackicon'), h('span', null, '反馈'),
              h('span', { className: 'ps-ghslide', 'aria-hidden': 'true' },
                h('span', { className: 'ps-ghslide-inner' }, '· 提个 Issue'))))))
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

    function Hero(report, confirmOpen, busy, onOpenConfirm, onCancelConfirm, onConfirm, selected, onSelectedChange, confirmRef) {
      var summary = report.summary || {}
      var plugins = Array.isArray(report.plugins) ? report.plugins : []
      var warnings = Array.isArray(report.warnings) ? report.warnings : []
      var dataComplete = typeof summary.dataComplete === 'boolean' ? summary.dataComplete : summary.usageKnown !== false && warnings.length === 0
      var label = windowLabel(summary)
      var idle = plugins.filter(function (plugin) { return plugin.status === 'idle-heavy' && plugin.enabled && plugin.pendingRestart !== true && plugin.canToggle !== false })
      var pendingIdle = pendingIdleTotals(summary, plugins)
      var pendingIdleCount = pendingIdle.count
      var pendingIdleTools = pendingIdle.tools
      var pendingIdleTokens = pendingIdle.tokens
      var remainingIdleCount = idle.length
      var chosen = idle.filter(function (plugin) { return selected[plugin.entryId] === true })
      var selectedTools = chosen.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTools) }, 0)
      var selectedTokens = chosen.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTokens) }, 0)
      var conclusion
      var note = '体积只估算常驻工具的定义，不含系统提示词与对话正文。'
      var idleNote = '可减少 ' + formatNumber(summary.idleHeavyTools) + ' 个常驻工具（降低选工具干扰）· 每轮约省 ' + formatTokens(summary.idleHeavyTokens) + '（约 ' + formatNumber(summary.reduciblePercent) + '%）· 仅统计' + label + '明确未调用的插件'
      if (!dataComplete) {
        conclusion = '本次体检未读全数据，统计数字可能偏低（不会改动你的任何插件）。'
        note = '未知不等于没用过；数据不完整时，轻装不会把未知插件列入「建议休眠」。'
      } else if (number(summary.idleHeavyPlugins) > 0) {
        note = '当前每轮固定携带 ' + formatNumber(summary.alwaysLoadedTools) + ' 个常驻工具，定义体积估算约 ' + formatNumber(summary.alwaysLoadedTokens) + ' tokens。'
        if (remainingIdleCount === 0 && pendingIdleCount > 0) {
          conclusion = '已配置休眠 ' + formatNumber(pendingIdleCount) + ' 个吃灰插件，生效后预计减少 ' + formatNumber(pendingIdleTools) + ' 个常驻工具（降低模型选工具干扰），每轮约省 ' + formatTokens(pendingIdleTokens) + '（约 ' + formatNumber(summary.reduciblePercent) + '% 工具上下文负担）。'
          idleNote = '已全部配置休眠，等待生效（或重启 DSH）；生效后将减少常驻工具干扰并释放每轮上下文。'
        } else {
          conclusion = '其中 ' + formatNumber(summary.idleHeavyPlugins) + ' 个插件' + label + '未调用。休眠它们可减少 ' + formatNumber(summary.idleHeavyTools) + ' 个常驻工具（降低模型选工具干扰），每轮约省 ' + formatTokens(summary.idleHeavyTokens) + '（约 ' + formatNumber(summary.reduciblePercent) + '% 工具上下文负担）。'
          if (remainingIdleCount > 0 && pendingIdleCount > 0) {
            var pendingNote = '其中 ' + formatNumber(pendingIdleCount) + ' 个已配置休眠待生效，还有 ' + formatNumber(remainingIdleCount) + ' 个尚未处理'
            note = pendingNote + '。' + note
            idleNote = pendingNote + ' · ' + idleNote
          }
        }
      } else {
        conclusion = '当前常驻工具很清爽，' + label + '未发现高负担吃灰插件。'
      }
      return h('section', { className: 'ps-hero', 'aria-labelledby': 'ps-conclusion' },
        h('div', { className: 'ps-herobody' },
          DegradedNotice(report, dataComplete),
          dataComplete && number(summary.idleHeavyPlugins) === 0 ? h('div', { className: 'ps-healthymark', 'aria-hidden': 'true' }, renderBrandIcon(React, 40)) : null,
          h('div', { className: 'ps-eyebrow' }, glyph('spark', 14), '本次体检结论'),
          h('p', { className: 'ps-conclusion', id: 'ps-conclusion' }, conclusion),
          h('p', { className: 'ps-heronote' }, note),
          h('div', { className: 'ps-stats' },
            h('div', { className: 'ps-stat' }, h('div', { className: 'ps-statlabel' }, '系统当前常驻工具'), h('div', { className: 'ps-statvalue' }, formatNumber(summary.alwaysLoadedTools), ' ', h('small', null, '个')), h('div', { className: 'ps-statnote' }, '含 DSH 内置与受保护组件；另有 ' + formatNumber(summary.deferredTools) + ' 个按需加载，不占每轮上下文')),
            h('div', { className: 'ps-stat' }, h('div', { className: 'ps-statlabel' }, '每轮定义体积'), h('div', { className: 'ps-statvalue' }, '~' + formatNumber(summary.alwaysLoadedTokens), ' ', h('small', null, 'tokens')), h('div', { className: 'ps-statnote' }, formatNumber(summary.alwaysLoadedChars) + ' 字符 · 仅工具定义估算')),
            h('div', { className: 'ps-stat' }, h('div', { className: 'ps-statlabel' }, '吃灰可减负'),
              summary.usageKnown === false ? h('div', { className: 'ps-statvalue' }, '用量未知') : h('div', { className: 'ps-statvalue' }, formatNumber(summary.idleHeavyPlugins), ' ', h('small', null, '个插件')),
              h('div', { className: 'ps-statnote' }, summary.usageKnown === false ? '历史调用记录不可用，不做吃灰推断' : idleNote))),
          number(summary.idleHeavyPlugins) > 0 && idle.length > 0 ? h('div', { className: 'ps-primaryaction' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: onOpenConfirm, disabled: Boolean(busy) || summary.patchWritable === false }, '选择并休眠 ' + idle.length + ' 个吃灰插件')) : null),
        confirmOpen && idle.length > 0 ? h('div', { className: 'ps-confirm', role: 'group', 'aria-labelledby': 'ps-confirm-title', ref: confirmRef, tabIndex: -1 },
          h('p', { className: 'ps-confirm-title', id: 'ps-confirm-title' }, '确认休眠选中的插件'),
          h('p', null, '仅无依赖、不含界面面板且已查满 30 天的吃灰插件默认勾选；其余项默认不勾选，可按需手动选择。不会卸载插件，之后可逐个唤醒或撤销整批操作。'),
          summary.usageTruncated === true ? h('p', null, '当前仅统计了最近 100 次会话，为避免误关低频刚需插件，本次所有条目默认未勾选，请人工确认后勾选。') : null,
          h('p', null, '注：刚安装尚未使用的新插件也会显示 0 次，请按需保留。'),
          h('div', { className: 'ps-confirmlist' }, idle.map(function (plugin) {
            var dependentCount = Array.isArray(plugin.dependents) ? plugin.dependents.length : 0
            var reasons = []
            if (dependentCount > 0) reasons.push('被 ' + formatNumber(dependentCount) + ' 个已启用插件依赖')
            if (plugin.hasClientPanel === true) reasons.push('含界面面板（休眠同步停用入口）')
            if (summary.usageTruncated === true) reasons.push('仅查近 100 次会话')
            return h('label', { className: 'ps-confirmitem', key: plugin.entryId },
              h('input', { type: 'checkbox', checked: selected[plugin.entryId] === true, onChange: function () { onSelectedChange(plugin.entryId) }, 'aria-label': '选择休眠 ' + (plugin.name || plugin.entryId) }),
              h('span', null, (plugin.name || plugin.entryId) + ' · ' + formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具' + (reasons.length ? '（' + reasons.join(' · ') + ' · 默认未勾选）' : '')))
          })),
          h('p', { className: 'ps-confirmselection', role: 'status' }, '已选 ' + chosen.length + ' 个，合计可减少 ' + formatNumber(selectedTools) + ' 个常驻工具（降低选工具干扰）/ ' + formatTokens(selectedTokens) + '/轮'),
          h('div', { className: 'ps-confirmfacts' },
            h('p', null, '修改文件：', h('code', { className: 'ps-path' }, summary.patchPath || 'DSH 补丁配置文件')),
            h('p', null, '备份位置：写入前自动备份到 ' + (summary.snapshotsDir || 'DSH 数据目录下的 snapshots 文件夹') + '（保留最近 ' + formatNumber(summary.maxSnapshots || 20) + ' 次），可通过「撤销」恢复。'),
            h('p', null, '使用影响：休眠期间该插件工具不可用，依赖它的技能可能暂时无法运行；写盘后若宿主已启用热重载，通常会自动生效，面板会在数秒内复核，也可重启 DSH；随时可唤醒恢复。'),
            h('p', null, '调整时机：建议在空闲或新开会话前批量调整；长对话中途频繁开关工具会让上下文前缀缓存失效并重新计算。')),
          h('div', { className: 'ps-confirmactions' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: function () { onConfirm(chosen) }, disabled: Boolean(busy) || chosen.length === 0 }, busy === 'sleep-idle' ? '正在休眠…' : chosen.length ? '确认休眠 ' + chosen.length + ' 个已选插件' : '请至少选择 1 个插件'),
            h('button', { type: 'button', className: 'ps-btn', onClick: onCancelConfirm, disabled: Boolean(busy) }, '取消'))) : null)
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

    function scanReasonText(plugin) {
      if (typeof plugin.scanReason === 'string' && plugin.scanReason.trim()) return plugin.scanReason.trim()
      if (plugin.scanReadFailed === true) return '部分源码目录或文件读取失败，未完整统计工具，可点击「重试扫描」。'
      if (plugin.scanMode === 'deep') return '已扩大至深度扫描上限仍含超大内置文件，未能完全覆盖；可对照已知工具按需手动决定是否休眠。'
      return '常规扫描触及上限（最多 200 文件 / 1 MB），可点击「深度扫描」仅对该插件扩大扫描范围。'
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
      var notice = settings.upgradeNotice && typeof settings.upgradeNotice === 'object' ? settings.upgradeNotice : null
      var name = (plugin && plugin.name) || (plugin && plugin.entryId) || '插件'
      var tipId = 'ps-tip-' + ((plugin && plugin.entryId) || 'plugin')
      function copy(command) {
        if (typeof settings.onCopyCommand === 'function') settings.onCopyCommand(command)
      }

      // 升级入口三选一：安装包内置一律不给升级入口；宿主支持内置升级给「一键升级」；旧版 DSH 退回终端命令 + 复制 + 悬浮解释小窗。
      var upgradeArea = null
      if (!isBundle && upgradeCommand) {
        if (canDirectUpgrade) {
          upgradeArea = h('div', { className: 'ps-diag-upgrade' },
            h('button', {
              type: 'button',
              className: 'ps-btn ps-btn-primary ps-btn-upgrade',
              onClick: function () { if (typeof settings.onUpgrade === 'function') settings.onUpgrade(plugin) },
              disabled: upgradeBusy || Boolean(settings.busy),
              'aria-busy': upgradeBusy ? 'true' : 'false',
              'aria-label': '一键升级 ' + name,
              title: '由 DSH 官方插件管理器直接升级到最新适配版本（需要 DSH 0.3 及以上）',
            }, upgradeBusy ? '升级中…' : '一键升级'),
            h('span', { className: 'ps-diag-upgradenote' }, '由 DSH 官方插件管理器直接升级到最新适配版本，无需手动敲命令。'))
        } else {
          upgradeArea = h('div', { className: 'ps-diag-actions' },
            h('code', { className: 'ps-diag-cmd' }, upgradeCommand),
            h('button', { type: 'button', className: 'ps-btn-inline', onClick: function () { copy(upgradeCommand) } }, copied === upgradeCommand ? '已复制 ✓' : '一键复制升级命令'),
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
      }

      // 升级结果横幅：就地带在卡片里，用户盯着按钮就能看到成败。
      var resultBanner = null
      if (!isBundle && notice) {
        if (notice.status === 'success') {
          resultBanner = h('p', { className: 'ps-diag-result ps-diag-result-ok', role: 'status' },
            notice.message,
            notice.hint ? h('span', { className: 'ps-diag-resultdetail' }, notice.hint) : null)
        } else if (notice.status === 'error') {
          resultBanner = h('p', { className: 'ps-diag-result ps-diag-result-error', role: 'alert' },
            notice.message,
            notice.hint ? h('span', { className: 'ps-diag-resultdetail' }, notice.hint) : null,
            canDirectUpgrade && upgradeCommand ? h('code', { className: 'ps-diag-cmd' }, upgradeCommand) : null)
        }
      }

      return h('div', { className: 'ps-diag', role: 'note' },
        h('p', { className: 'ps-diag-title' }, '为什么需要排查'),
        compat.reason ? h('p', { className: 'ps-diag-reason' }, compat.reason) : null,
        compat.repairHint ? h('p', { className: 'ps-diag-hint' }, '修复建议：' + compat.repairHint) : null,
        isBundle ? h('p', { className: 'ps-diag-bundle' }, '安装包内置，建议直接停用：它由 DSH 安装包自带，通常不需要你单独维护。') : null,
        upgradeArea,
        resultBanner,
        exemptCommand ? h('details', { className: 'ps-diag-exempt' },
          h('summary', null, '风险豁免（不推荐，仅在你清楚后果时使用）'),
          h('div', { className: 'ps-diag-exemptbody' },
            h('p', { className: 'ps-diag-risk' }, '风险提示：豁免会强制放行与当前 DSH 不兼容的插件，可能导致 DSH 0.3 启动报错或插件行为异常。轻装不会替你执行这条命令，请自行确认后再手动运行。'),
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
      var toggleTitle = pending ? '取消刚才尚未生效的配置更改，恢复为当前运行状态' : plugin.canToggle === false ? '此组件已锁定，不能切换' : summary.patchWritable === false ? '补丁配置不可写，请先检查文件权限' : configuredEnabled ? '暂时停用，不卸载；之后可随时唤醒' : '恢复这个插件'
      if (!pending && configuredEnabled && showDependents && plugin.canToggle !== false && summary.patchWritable !== false) toggleTitle += '；' + dependencyText
      var sleepConfirmId = 'ps-sleep-confirm-' + plugin.entryId
      var showScanAction = plugin.scanIncomplete === true && !sleeping && plugin.protected !== true
      var scanRetry = plugin.scanReadFailed === true
      var scanBusy = busy === 'deep-scan:' + plugin.entryId
      var scanActionName = scanRetry ? '重试扫描' : '深度扫描'
      var scanTitle = scanRetry ? '仅重试该插件的静态只读扫描，不执行代码，不影响其他插件' : '仅对该插件扩大静态扫描范围（最多 2000 文件 / 16 MB，纯只读不执行代码，不影响其他插件）'
      var releaseDate = releaseDateText(plugin)
      var errorMetric = toolErrorText(plugin)
      return h('article', { className: 'ps-plugin', key: plugin.entryId || plugin.name },
        h('div', { className: 'ps-plugin-main' },
          h('div', { className: 'ps-plugin-info' },
            h('div', { className: 'ps-plugin-topline' }, h('h3', { className: 'ps-plugin-name' }, name), statusBadge(plugin), CompatBadge(plugin), FrictionBadge(plugin),
              showScanAction ? (scanRetry || plugin.scanMode !== 'deep' ? h('button', {
                type: 'button', className: 'ps-btn-inline', onClick: onDeepScan,
                disabled: loading || Boolean(busy), 'aria-label': scanActionName + ' ' + name,
                'aria-busy': scanBusy ? 'true' : 'false', title: loading || busy ? '请等待当前操作结束' : scanTitle,
              }, scanBusy ? scanActionName + '中…' : scanActionName) : h('span', { className: 'ps-status ps-status-neutral ps-scanlimit' }, '已达深度扫描上限')) : null,
              pending ? h('span', { className: 'ps-status ps-status-info' }, configuredEnabled ? '已配置唤醒 · 等待生效（或重启 DSH）' : '已配置休眠 · 等待生效（或重启 DSH）') : null),
            h('p', { className: 'ps-description' }, plugin.description || '这个插件没有填写简介。'),
            h('div', { className: 'ps-plugin-meta' },
              plugin.version ? h('span', { className: 'ps-metaitem ps-version' }, 'v' + plugin.version) : null,
              releaseDate ? h('span', { className: 'ps-metaitem ps-metaitem-date', title: releaseDate.hint }, releaseDate.text) : null,
              EraTags(plugin)),
            plugin.scanIncomplete === true ? h('p', { className: 'ps-scannote', role: 'note' }, scanReasonText(plugin)) : null,
            showDependents ? h('p', { className: 'ps-dependency' }, dependencyText) : null,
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
              h('span', null, usageText(plugin, summary)),
              errorMetric ? h('span', {
                className: 'ps-metric-error' + (errorMetric.alert ? ' ps-metric-alert' : ''),
                title: errorMetric.alert
                  ? '近期调用报错次数多、报错率偏高，建议先排查再决定是否继续使用。'
                  : '近期调用中记录到的工具报错次数与报错率。',
              }, errorMetric.text) : null,
              used ? h('span', { title: used.full }, '上次 ' + used.relative) : null),
            CompatDiagnosis(plugin, Object.assign({}, options, {
              canDirectUpgrade: Boolean(summary) && summary.canDirectUpgrade === true,
              upgradeBusy: busy === 'upgrade:' + plugin.entryId,
              busy: busy,
            })),
            toolCount > 0 ? h('button', { type: 'button', className: 'ps-tooltoggle', onClick: onExpand, 'aria-expanded': expanded ? 'true' : 'false', 'aria-controls': 'ps-tools-' + plugin.entryId }, glyph('chevron', 13), expanded ? '收起工具详情' : '查看 ' + toolCount + ' 个工具') : null),
          h('div', { className: 'ps-plugin-actions' }, h('button', {
            type: 'button', className: 'ps-btn' + (quiet ? ' ps-btn-quiet' : ''), onClick: onToggle,
            disabled: Boolean(busy) || plugin.canToggle === false || summary.patchWritable === false,
            'aria-label': actionName + name,
            title: toggleTitle,
          }, buttonText))),
        sleepConfirmOpen ? h('div', { className: 'ps-confirm', role: 'group', 'aria-labelledby': sleepConfirmId },
          h('p', { className: 'ps-confirm-title', id: sleepConfirmId }, '确认休眠 ' + name),
          dependents.length > 0 ? h('p', null, '受影响的已启用依赖插件：' + allDependentNames) : null,
          plugin.hasClientPanel === true ? h('p', null, '该插件包含界面面板，休眠后侧栏/页面入口将同步停用，可随时唤醒恢复。') : null,
          h('p', null, '休眠期间该插件工具不可用，依赖它的插件或技能可能暂时无法运行；可随时唤醒恢复。'),
          h('p', null, '调整时机：建议在空闲或新开会话前批量调整；长对话中途频繁开关工具会让上下文前缀缓存失效并重新计算。'),
          h('div', { className: 'ps-confirmactions' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: onConfirmSleep, disabled: Boolean(busy) || summary.patchWritable === false }, busyThis ? '正在休眠…' : '确认休眠'),
            h('button', { type: 'button', className: 'ps-btn', onClick: onCancelSleepConfirm, disabled: Boolean(busy) }, '取消'))) : null,
        expanded && toolCount > 0 ? ToolList(plugin, summary) : null)
    }

    function ProtectedDetails(report) {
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
      return h(React.Fragment, null,
        protectedPlugins.length > 0 ? h('details', { className: 'ps-details' },
          h('summary', null, glyph('lock', 14), '宿主核心与受保护组件（' + protectedPlugins.length + ' 个 · ' + formatNumber(protectedTools) + ' 个常驻工具 · ' + formatTokens(protectedTokens) + '/轮，已锁定防误关）'),
          h('div', { className: 'ps-details-body' }, protectedPlugins.map(function (plugin, index) {
            return h('div', { className: 'ps-protectedrow', key: plugin.entryId || index },
              h('span', { className: 'ps-protectedname' }, plugin.name || plugin.entryId),
              h('span', { className: 'ps-protectedmetrics' }, formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具 · ' + formatTokens(plugin.alwaysLoadedTokens) + '/轮'),
              h('span', { className: 'ps-protectreason' }, plugin.protectReason || '核心组件或轻装自保护，已锁定'))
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

    function Footer() {
      return h('footer', { className: 'ps-footer' },
        h('p', null, '休眠可减少常驻工具数量、降低模型选工具干扰，并精简每轮工具定义。建议在空闲或新开会话前批量调整；长对话中途频繁开关工具会让上下文前缀缓存失效并重新计算。'),
        h('p', null, '估算仅计常驻工具定义体积，不含系统提示词与对话正文；体积按中英文字符特征粗估，与各模型实际 tokenizer 可能存在偏差，仅供参考，不是精确账单。所有修改自动备份（保留最近 20 次），支持撤销。'),
        h('div', { className: 'ps-footerlinks' }, h('span', null, '如需按工作流整理能力包，可使用完整版 ', h('a', { href: 'https://github.com/fanyingnie2163663/dsh-guizhi', target: '_blank', rel: 'noreferrer' }, '归置 dsh-guizhi ↗'), '。'), h('a', { href: 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues', target: '_blank', rel: 'noreferrer' }, '问题反馈 ↗')),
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
        items = Array.isArray(data.items) ? data.items : []
        count = number(snapshot.issueCount) || items.length
        verified = true
      } else if (Array.isArray(manageablePlugins) && manageablePlugins.length > 0) {
        items = manageablePlugins.filter(isIssuePlugin).map(function (p) {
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
            var meta = item && COMPAT_BADGES[item.compatStatus]
            var label = meta ? meta.label : (item && item.compatStatus ? item.compatStatus : '状态未知')
            var tone = meta ? meta.tone : 'info'
            return h('li', { key: (item && item.entryId ? item.entryId : 'item') + '-' + index, title: (item && item.reason) || '' },
              h('span', { className: 'ps-upgradeitemname' }, (item && (item.name || item.entryId)) || '未命名插件'),
              h('span', { className: 'ps-upgradeitemtag ps-compat-' + tone }, label))
          })) : null,
          count > 0 ? h('button', { type: 'button', className: 'ps-btn ps-btn-small ps-btn-primary', onClick: onFocusIssues }, '查看需排查的 ' + formatNumber(count) + ' 个插件') : null))
    }

    return function Page() {
      var reportState = useState(function () { return loadCachedReport() }), report = reportState[0], setReport = reportState[1]
      var loadingState = useState(false), loading = loadingState[0], setLoading = loadingState[1]
      var nowState = useState(function () { return Date.now() }), nowMs = nowState[0], setNowMs = nowState[1]
      var loadErrorState = useState(null), loadError = loadErrorState[0], setLoadError = loadErrorState[1]
      var actionErrorState = useState(null), actionError = actionErrorState[0], setActionError = actionErrorState[1]
      var busyState = useState(''), busy = busyState[0], setBusy = busyState[1]
      var feedbackState = useState(null), feedback = feedbackState[0], setFeedback = feedbackState[1]
      var confirmState = useState(false), confirmOpen = confirmState[0], setConfirmOpen = confirmState[1]
      var sleepConfirmState = useState(''), sleepConfirm = sleepConfirmState[0], setSleepConfirm = sleepConfirmState[1]
      var selectedState = useState({}), selected = selectedState[0], setSelected = selectedState[1]
      var filterState = useState('all'), filter = filterState[0], setFilter = filterState[1]
      var queryState = useState(''), query = queryState[0], setQuery = queryState[1]
      var debouncedQueryState = useState(''), debouncedQuery = debouncedQueryState[0], setDebouncedQuery = debouncedQueryState[1]
      var expandedState = useState({}), expanded = expandedState[0], setExpanded = expandedState[1]
      var copyState = useState(''), copyStatus = copyState[0], setCopyStatus = copyState[1]
      var quickState = useState(function () { return getQuickCheckSnapshot() }), quick = quickState[0], setQuick = quickState[1]
      var upgradeState = useState(function () { return getUpgradeNotice() }), upgrade = upgradeState[0], setUpgrade = upgradeState[1]
      var copiedState = useState(''), copiedCommand = copiedState[0], setCopiedCommand = copiedState[1]
      var selfUpdateState = useState({ copied: false, error: '' }), selfUpdate = selfUpdateState[0], setSelfUpdate = selfUpdateState[1]
      var upgradeNoticeState = useState({}), upgradeNotices = upgradeNoticeState[0], setUpgradeNotices = upgradeNoticeState[1]
      var alive = useRef(true), requestSerial = useRef(0), confirmRef = useRef(null), feedbackRef = useRef(null), actionErrorRef = useRef(null)
      var recheckTimersRef = useRef([])
      var lastScanAtRef = useRef(0)
      var selfUpdateTimerRef = useRef(null)

      function applyReport(nextReport) {
        saveCachedReport(nextReport)
        var notice = observeRuntimeVersion(nextReport)
        if (notice) setUpgrade(notice)
        setReport(nextReport)
        setNowMs(Date.now())
      }

      function clearRecheckTimers() {
        recheckTimersRef.current.forEach(function (timer) { clearTimeout(timer) })
        recheckTimersRef.current.length = 0
      }

      function loadReport() {
        var serial = ++requestSerial.current
        setLoading(true); setLoadError(null)
        request('report').then(function (data) {
          if (!alive.current || serial !== requestSerial.current) return
          applyReport(data); setLoading(false); setConfirmOpen(false); setSleepConfirm(''); setActionError(null); setCopyStatus('')
          runQuickCheck()
        }).catch(function (error) {
          if (!alive.current || serial !== requestSerial.current) return
          lastScanAtRef.current = 0
          setLoadError(error); setLoading(false)
        })
      }

      useEffect(function () {
        alive.current = true
        return function () { alive.current = false; clearRecheckTimers(); if (selfUpdateTimerRef.current) clearTimeout(selfUpdateTimerRef.current) }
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
        request('report').then(function (nextReport) {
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

      function operate(kind, payload, busyKey) {
        if (busy) return
        clearRecheckTimers()
        requestSerial.current += 1
        setLoading(false)
        var beforeReport = report
        setBusy(busyKey); setActionError(null)
        request(kind, { method: 'POST', body: JSON.stringify(payload) }).then(function (data) {
          if (!alive.current) return
          if (data.report) applyReport(data.report)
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
            if (!tools) tools = selectedPlugins.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTools) }, 0)
            if (!tokens) tokens = selectedPlugins.reduce(function (sum, plugin) { return sum + number(plugin.alwaysLoadedTokens) }, 0)
            message = '已配置休眠 ' + formatNumber(data.count) + ' 个吃灰插件'
            benefit = (data.effectiveNow === false ? '生效后，预计常驻工具减少 ' : '常驻工具减少 ') + formatNumber(tools) + ' 个，每轮省约 ' + formatNumber(tokens) + ' tokens'
          }
          setFeedback({ kind: kind, message: message, hint: data.hotReloadHint || '', benefit: benefit, snapshotId: kind === 'undo' ? null : data.snapshotId || null })
          setConfirmOpen(false); setSleepConfirm(''); setBusy('')
          runQuickCheck()
          if (data.changed === true && data.effectiveNow === false) scheduleHotReloadRechecks(recheckEntryIds(kind, payload, data))
        }).catch(function (error) {
          if (!alive.current) return
          setActionError(error); setBusy('')
        })
      }

      function deepScan(plugin) {
        if (busy || !plugin || plugin.scanIncomplete !== true || plugin.status === 'sleeping' || plugin.protected === true) return
        clearRecheckTimers()
        requestSerial.current += 1
        var name = plugin.name || plugin.entryId
        setActionError(null); setFeedback(null); setSleepConfirm(''); setConfirmOpen(false)
        setBusy('deep-scan:' + plugin.entryId)
        request('deep-scan', { method: 'POST', body: JSON.stringify({ entryId: plugin.entryId }) }).then(function (data) {
          if (!alive.current) return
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
          setActionError(error); setBusy('')
        })
      }

      // 一键升级：走宿主内置的 pluginManager.updateBundle，成功后刷新面板并重跑快检（自动消掉左侧角标）。
      function upgradePlugin(plugin) {
        if (busy || !plugin || typeof plugin.entryId !== 'string' || !plugin.entryId) return
        var entryId = plugin.entryId
        var name = plugin.name || entryId
        var fromVersion = typeof plugin.version === 'string' && plugin.version ? plugin.version : '未知版本'
        setBusy('upgrade:' + entryId)
        setActionError(null)
        request('upgrade', { method: 'POST', body: JSON.stringify({ entryId: entryId }) }).then(function (data) {
          if (!alive.current) return
          var toVersion = typeof data.to === 'string' && data.to
            ? data.to
            : typeof data.version === 'string' && data.version ? data.version : '新版本'
          // changed === false 代表宿主明确告知「本次没有任何改动」，此时绝不能再拼「已从 vA 升级到 vB」（Kimi 审计 P1-1）。
          var unchanged = data.changed === false
          var message = unchanged
            ? name + ' 当前已是最新版本，无需升级'
            : '已将 ' + name + ' 从 v' + fromVersion + ' 升级到 v' + toVersion
          var hint = typeof data.hint === 'string' ? data.hint : ''
          if (data.report) applyReport(data.report)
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
          var code = error && typeof error.code === 'string' ? error.code : ''
          var reason = upgradeErrorMessage(code) || readableError(error, '插件升级失败，请稍后重试')
          // 刷新失败 / 结果未知时，轻装无法断言插件仍是原版本，只能诚实地说「待确认」（Kimi 审计 P1-3）。
          var uncertain = isUncertainUpgrade(code)
          setUpgradeNotices(function (current) {
            var next = Object.assign({}, current)
            next[entryId] = { status: 'error', message: reason, hint: uncertain ? UNCERTAIN_UPGRADE_HINT : '插件仍保持原版本，没有被改动。' }
            return next
          })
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
        } else setCopyStatus('请手动选中上方命令复制')
      }

      // 一键复制轻装自身的官方更新命令：只复制，绝不静默自毁、不动正在运行的自身。
      function copySelfUpdateCommand() {
        var currentSummary = report && report.summary ? report.summary : {}
        var version = typeof currentSummary.selfLatestVersion === 'string' ? currentSummary.selfLatestVersion.trim() : ''
        var command = selfUpdateCommand(version)
        if (!command) return
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(command).then(function () {
            setSelfUpdate({ copied: true, error: '' })
            if (selfUpdateTimerRef.current) clearTimeout(selfUpdateTimerRef.current)
            selfUpdateTimerRef.current = setTimeout(function () { setSelfUpdate({ copied: false, error: '' }) }, 2000)
          }).catch(function () { setSelfUpdate({ copied: false, error: '复制失败，请手动复制升级命令' }) })
        } else setSelfUpdate({ copied: false, error: '当前环境不支持自动复制，请手动复制升级命令' })
      }

      function toggleQuickCheck(nextEnabled) {
        setAutoQuickCheckEnabled(nextEnabled === true)
        setQuick(getQuickCheckSnapshot())
      }

      function checkReleases() {
        if (busy) return
        setBusy('check-releases')
        setActionError(null)
        request('check-releases', { method: 'POST', body: JSON.stringify({}) }).then(function (data) {
          if (!alive.current) return
          if (data && data.report) applyReport(data.report)
          var resolved = number(data && data.resolvedCount)
          var cached = number(data && data.cachedCount)
          var failed = number(data && data.failedCount)
          var releaseWarnings = Array.isArray(data && data.warnings) ? data.warnings.filter(function (w) { return typeof w === 'string' && w.trim() !== '' }) : []
          var cacheWriteFailed = releaseWarnings.some(function (w) { return w.indexOf('写入失败') >= 0 })
          var checked = resolved + cached
          var hints = []
          if (failed > 0) hints.push('另有 ' + formatNumber(failed) + ' 个插件暂时没能从 npm 取到元数据（可能未发布到 npm 或网络受限），可稍后重试。')
          else if (checked === 0) hints.push('当前没有可核对的插件。')
          if (releaseWarnings.length > 0) hints.push(releaseWarnings.join('；'))
          var cacheNote = cacheWriteFailed ? '（本地缓存写入失败，本次结果仅在当前进程内有效）' : '，已永久缓存'
          setFeedback({ kind: 'check-releases', message: '已核对 ' + formatNumber(checked) + ' 个插件的 npm 发布日期' + cacheNote, hint: hints.join(' '), benefit: '', snapshotId: null })
          setBusy('')
        }).catch(function (error) {
          if (!alive.current) return
          setActionError(error); setBusy('')
        })
      }

      var manageable = useMemo(function () {
        if (!report || !Array.isArray(report.plugins)) return []
        return report.plugins.filter(function (plugin) { return plugin.protected !== true && plugin.status !== 'protected' })
      }, [report])

      var counts = useMemo(function () {
        return {
          all: manageable.length,
          issues: manageable.filter(isIssuePlugin).length,
          idle: manageable.filter(function (p) { return p.status === 'idle-heavy' }).length,
          active: manageable.filter(function (p) { return p.status === 'active-heavy' }).length,
          unknown: manageable.filter(function (p) { return p.status === 'heavy-unknown' }).length,
          zero: manageable.filter(function (p) { return p.status === 'zero-burden' }).length,
          sleeping: manageable.filter(function (p) { return p.status === 'sleeping' }).length,
        }
      }, [manageable])

      function matches(plugin, needle) {
        if (!needle) return true
        var tools = Array.isArray(plugin.tools) ? plugin.tools.map(function (tool) { return tool.name || '' }).join(' ') : ''
        return String(plugin.name || '').toLocaleLowerCase().indexOf(needle) !== -1 || String(plugin.description || '').toLocaleLowerCase().indexOf(needle) !== -1 || tools.toLocaleLowerCase().indexOf(needle) !== -1
      }

      function inFilter(plugin, id) {
        if (id === 'all') return true
        if (id === 'issues') return isIssuePlugin(plugin)
        return (id === 'idle' && plugin.status === 'idle-heavy') || (id === 'active' && plugin.status === 'active-heavy') || (id === 'unknown' && plugin.status === 'heavy-unknown') || (id === 'zero' && plugin.status === 'zero-burden') || (id === 'sleeping' && plugin.status === 'sleeping')
      }

      var needle = useMemo(function () { return debouncedQuery.trim().toLocaleLowerCase() }, [debouncedQuery])
      var visible = useMemo(function () { return manageable.filter(function (plugin) { return inFilter(plugin, filter) && matches(plugin, needle) }) }, [manageable, filter, needle])
      var allMatchCount = useMemo(function () { return manageable.filter(function (plugin) { return matches(plugin, needle) }).length }, [manageable, needle])
      var initialFailure = !report && !loading && loadError
      var summary = report && report.summary || {}
      var activeFilter = FILTERS.filter(function (item) { return item.id === filter })[0] || FILTERS[0]
      var issueSeverity = issueSeverityOf(manageable)

      function clearSearch() {
        setQuery('')
        setDebouncedQuery('')
      }

      function emptyStateNode() {
        var needle = debouncedQuery.trim()
        var primaryAction = function (label, onClick) {
          return h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: onClick, disabled: loading || Boolean(busy) }, label)
        }
        if (manageable.length === 0) {
          return EmptyState({
            variant: 'none',
            style: { marginTop: '10px' },
            title: '这里还没有可管理的第三方插件',
            text: '目前只装了 DSH 自带的核心组件，它们已锁定保护，不需要你处理。装好新插件后点「重新体检」就能看到。',
            action: primaryAction(loading ? '体检中…' : '再体检一次', refresh),
          })
        }
        if (needle && filter !== 'all') {
          return EmptyState({
            variant: 'search',
            title: '「' + activeFilter.label + '」里没有和「' + needle + '」匹配的插件',
            text: allMatchCount > 0 ? '「全部」中有 ' + allMatchCount + ' 个匹配结果。' : '「全部」里也没有匹配结果，换个关键词试试。',
            action: allMatchCount > 0
              ? primaryAction('在「全部」中查看', function () { setSleepConfirm(''); setFilter('all') })
              : primaryAction('清空搜索', clearSearch),
          })
        }
        if (needle) {
          return EmptyState({
            variant: 'search',
            title: '没找到和「' + needle + '」匹配的插件',
            text: '换个关键词，或者清空搜索看看全部插件。',
            action: primaryAction('清空搜索', clearSearch),
          })
        }
        return EmptyState({
          variant: 'category',
          title: '「' + activeFilter.label + '」这一类现在没有插件',
          text: '换个分类看看，或者回「全部」里翻翻。',
          action: primaryAction('查看全部插件', function () { setSleepConfirm(''); setFilter('all') }),
        })
      }

      var generated = report && report.generatedAt ? new Date(report.generatedAt) : null
      var scanAge = report && report.generatedAt ? lastUsedParts(report.generatedAt, nowMs) : null
      var freshness = generated && !isNaN(generated.getTime())
        ? '上次体检 ' + (scanAge ? scanAge.relative : '刚刚') + '（' + generated.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) + '）· 已扫描 ' + formatNumber(summary.totalPlugins) + ' 个插件'
        : ''

      function tabKeyDown(event, index) {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        var next = (index + (event.key === 'ArrowRight' ? 1 : -1) + FILTERS.length) % FILTERS.length
        setSleepConfirm('')
        setFilter(FILTERS[next].id)
        if (typeof document !== 'undefined') {
          var tab = document.getElementById('ps-tab-' + FILTERS[next].id)
          if (tab && typeof tab.focus === 'function') tab.focus()
        }
      }

      var errorCode = actionError && typeof actionError.code === 'string' ? actionError.code : ''
      var isUpgradeError = upgradeErrorMessage(errorCode) !== ''
      // 刷新失败 / 结果未知：轻装无法断言插件仍是原版本，只能诚实地说「待确认」（Kimi 审计 P1-3）。
      var uncertainUpgrade = isUncertainUpgrade(errorCode)
      var actionErrorTitle = uncertainUpgrade ? '升级结果待确认' : isUpgradeError ? '升级没有完成' : errorCode === 'PATCH_CONFLICT' ? '配置文件刚被其他操作修改，本次未写入' : '这次操作没有完成'
      var actionErrorHint = uncertainUpgrade
        ? upgradeErrorMessage(errorCode) + '；' + UNCERTAIN_UPGRADE_HINT + '轻装无法确认插件当前是否已被改动，也不会替你猜测。'
        : isUpgradeError
          ? upgradeErrorMessage(errorCode) + '；插件仍保持原版本，没有被改动。'
          : errorCode === 'PATCH_CONFLICT'
            ? '刚才配置文件在写入前被其他操作修改（例如新装了插件、dshmarket 开关或手动编辑），为避免覆盖新改动，本次未写入任何配置。请点击「重新体检」获取最新状态后再决定是否操作。'
            : errorCode === 'UNDO_CONFLICT'
              ? readableError(actionError, '自上次轻装操作后，配置文件曾被外部修改，直接整文件撤销会覆盖新改动，本次未修改任何配置。')
              : readableError(actionError) + '；本次未修改任何配置，可点击「重新体检」确认当前状态。'

      return h('main', { className: 'ps-root' },
        UpgradeBanner(upgrade, quick, report ? manageable : null, function () { setSleepConfirm(''); setFilter('issues') }, report),
        Header({
          report: report, loading: loading, busy: busy, scanAge: scanAge, nowMs: nowMs,
          quick: quick, checkingReleases: busy === 'check-releases',
          onRefresh: refresh, onUndo: function () { undo(null) },
          onToggleQuickCheck: toggleQuickCheck, onCheckReleases: checkReleases,
          onCopySelfUpdate: copySelfUpdateCommand, selfUpdateCopied: selfUpdate.copied, selfUpdateError: selfUpdate.error,
        }),
        loadError && report ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert' }, h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, '重新体检失败'), h('div', { className: 'ps-banner-hint' }, readableError(loadError)), errorDetails(loadError)), h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: refresh }, '重试')) : null,
        actionError ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert', ref: actionErrorRef, tabIndex: -1 },
          h('div', { className: 'ps-banner-body' },
            h('div', { className: 'ps-banner-title' }, actionErrorTitle),
            h('div', { className: 'ps-banner-hint' }, actionErrorHint),
            errorDetails(actionError),
            errorCode === 'PATCH_CONFLICT' ? h('div', { className: 'ps-banner-actions' },
              h('button', { type: 'button', className: 'ps-btn ps-btn-small', disabled: loading || Boolean(busy), onClick: refresh }, glyph('refresh', 14), loading ? '体检中…' : '重新体检')) : null,
            uncertainUpgrade ? h('div', { className: 'ps-banner-actions' },
              h('button', { type: 'button', className: 'ps-btn ps-btn-small', disabled: loading || Boolean(busy), onClick: refresh }, glyph('refresh', 14), loading ? '体检中…' : '重新体检')) : null,
            errorCode === 'UNDO_CONFLICT' && actionError.canRevertChanges ? h('div', { className: 'ps-banner-actions' }, h('button', { type: 'button', className: 'ps-btn ps-btn-small', disabled: Boolean(busy), onClick: function () { undo(actionError.snapshotId, 'revert-changes') } }, '仅还原本次插件开关（保留外部修改）')) : null),
          h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { setActionError(null) } }, '知道了')) : null,
        feedback ? h('div', { className: 'ps-banner ps-banner-success', role: 'status', ref: feedbackRef, tabIndex: -1 }, glyph('check', 17), h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, feedback.message), feedback.benefit ? h('div', { className: 'ps-banner-hint' }, feedback.benefit) : null, feedback.hint ? h('div', { className: 'ps-banner-hint' }, feedback.hint) : null), feedback.snapshotId ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { undo(feedback.snapshotId) }, disabled: Boolean(busy) || summary.patchWritable === false, title: summary.patchWritable === false ? '配置文件当前不可写，暂不可撤销' : '' }, busy === 'undo' ? '撤销中…' : '撤销') : null, h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { setFeedback(null) }, 'aria-label': '关闭操作成功提示' }, '关闭')) : null,
        loading && !report ? LoadingHero() : null,
        !report && !loading && !loadError ? IdleHero(refresh, busy) : null,
        initialFailure ? h('section', { className: 'ps-hero' }, h('div', { className: 'ps-herobody' }, h('div', { className: 'ps-eyebrow' }, '暂时无法完成体检'), h('p', { className: 'ps-conclusion' }, '轻装没有拿到插件报告，未对你的配置做任何修改。'), h('p', { className: 'ps-heronote' }, readableError(loadError)), errorDetails(loadError), h('div', { className: 'ps-primaryaction' }, h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: refresh }, '重试')))) : null,
        report ? h(React.Fragment, null,
          summary.patchWritable === false ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert' }, h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, '配置文件当前不可写，休眠与唤醒暂不可用'), h('div', { className: 'ps-banner-hint' }, '请确认该文件未被只读锁定或设为可写，然后点击右上角「重新体检」。'), h('code', { className: 'ps-path', tabIndex: 0 }, summary.patchPath || 'DSH 补丁配置文件'), h('div', { className: 'ps-banner-actions' }, h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { copyPatchPath(summary.patchPath) }, disabled: !summary.patchPath }, '复制路径'), copyStatus ? h('span', { role: 'status' }, copyStatus) : null))) : null,
          Hero(report, confirmOpen, busy, function () {
            var next = {}
            manageable.filter(function (plugin) { return plugin.status === 'idle-heavy' && plugin.enabled && plugin.pendingRestart !== true && plugin.canToggle !== false }).forEach(function (plugin) {
              next[plugin.entryId] = !(Array.isArray(plugin.dependents) && plugin.dependents.length > 0) && plugin.hasClientPanel !== true && summary.usageTruncated !== true
            })
            setSelected(next); setSleepConfirm(''); setConfirmOpen(true)
          }, function () { setConfirmOpen(false) }, function (idle) { operate('sleep-idle', { entryIds: idle.map(function (plugin) { return plugin.entryId }) }, 'sleep-idle') }, selected, function (entryId) {
            var next = Object.assign({}, selected); next[entryId] = next[entryId] !== true; setSelected(next)
          }, confirmRef),
          SupplementalWarnings(report, summary.dataComplete === true),
          h('section', { 'aria-labelledby': 'ps-list-title' },
            h('div', { className: 'ps-listhead' }, h('div', null, h('h2', { className: 'ps-sectiontitle', id: 'ps-list-title' }, '插件清单'), h('p', { className: 'ps-sectionnote' }, freshness + '。只列可管理插件；受保护核心已折叠并锁定。'), h('p', { className: 'ps-sectionnote' }, '建议休眠仅表示' + windowLabel(summary) + '明确 0 次；刚安装尚未使用的新插件也会显示 0 次，请按需保留。')), manageable.length > 0 ? h('label', { className: 'ps-search' }, glyph('search', 15), h('input', { type: 'search', value: query, placeholder: '搜索插件、简介或工具', 'aria-label': '搜索插件、简介或工具', onChange: function (event) { setQuery(event.target.value) } })) : null),
            manageable.length > 0 ? h('div', { className: 'ps-tabs', role: 'tablist', 'aria-label': '按状态筛选插件' }, FILTERS.map(function (item, index) {
              return h('button', { key: item.id, id: 'ps-tab-' + item.id, type: 'button', className: 'ps-tab' + (item.id === 'issues' && counts.issues > 0 ? ' ps-tab-alert' : ''), role: 'tab', 'aria-selected': filter === item.id ? 'true' : 'false', 'aria-controls': 'ps-tabpanel', tabIndex: filter === item.id ? 0 : -1, onClick: function () { setSleepConfirm(''); setFilter(item.id) }, onKeyDown: function (event) { tabKeyDown(event, index) } }, item.label, h('span', { className: 'ps-count' + (item.id === 'issues' && counts.issues > 0 ? (issueSeverity === 'error' ? ' ps-count-alert-error' : ' ps-count-alert-warn') : '') }, counts[item.id]))
            })) : null,
            manageable.length === 0 ? emptyStateNode() : h('div', { className: 'ps-plugins', id: 'ps-tabpanel', role: 'tabpanel', 'aria-labelledby': 'ps-tab-' + filter, style: { marginTop: '10px' } }, visible.length > 0 ? visible.map(function (plugin) {
              return PluginCard(plugin, summary, busy, loading, expanded[plugin.entryId] === true, sleepConfirm === plugin.entryId, function () {
                var configuredEnabled = typeof plugin.configuredEnabled === 'boolean' ? plugin.configuredEnabled : plugin.enabled === true
                var dependents = Array.isArray(plugin.dependents) ? plugin.dependents : []
                if (plugin.pendingRestart !== true && (plugin.enabled === true || configuredEnabled) && (dependents.length > 0 || plugin.hasClientPanel === true)) {
                  setConfirmOpen(false); setSleepConfirm(plugin.entryId)
                  return
                }
                setSleepConfirm('')
                operate('toggle', { entryId: plugin.entryId, disabled: configuredEnabled }, 'toggle:' + plugin.entryId)
              }, function () { deepScan(plugin) }, function () { var next = Object.assign({}, expanded); next[plugin.entryId] = !next[plugin.entryId]; setExpanded(next) }, function () { setSleepConfirm('') }, function () {
                setSleepConfirm('')
                operate('toggle', { entryId: plugin.entryId, disabled: true }, 'toggle:' + plugin.entryId)
              }, { onCopyCommand: copyCommand, copiedCommand: copiedCommand, onUpgrade: upgradePlugin, upgradeNotice: upgradeNotices[plugin.entryId] })
            }) : emptyStateNode())),
          ProtectedDetails(report), Footer()) : null)
    }
  }

  function createPanelPlugin(React) {
    var Icon = createIcon(React), Page = createPage(React)
    return {
      name: 'dsh-plugin-slim', inject: ['slots'],
      apply: function (ctx) {
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') { console.warn('[plugin-slim] slots service missing'); return }
        ensureStyle()
        var disposers = []
        try {
          disposers.push(ctx.slots.inject(SLOT_PANEL_LIST, function () { return ctx.slots.register({ name: SLOT_PANEL_LIST, id: PANEL_ID, order: 21, label: function () { return '轻装' } }, Icon) }))
          disposers.push(ctx.slots.inject(SLOT_MAIN, function () { return ctx.slots.register({ name: SLOT_MAIN, key: PANEL_ID }, Page) }))
        } catch (error) { console.warn('[plugin-slim] panel registration failed', error) }
        if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { disposers.forEach(function (dispose) { if (typeof dispose === 'function') { try { dispose() } catch (_) { /* Host cleanup must stay isolated. */ } } }); disposers.length = 0 } })
      },
    }
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({ id: 'dsh-plugin-slim', factory: function (require) { return createPanelPlugin(require('react')) } })
  }
})()
