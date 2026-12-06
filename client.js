/*
 * 轻装 · Plugin Slim — DSH browser panel.
 * Plain ES2020, no build step, no JSX and no third-party UI runtime.
 */
(function () {
  'use strict'

  var PANEL_ID = 'plugin-slim'
  var STYLE_MARKER = 'data-plugin-slim-style'
  var API_BASE = 'api/plugin-slim/'
  var SLOT_PANEL_LIST = 'sidebar.panellist'
  var SLOT_MAIN = 'main'

  var STATUS = {
    'idle-heavy': { label: '建议休眠', className: 'warning' },
    'heavy-unknown': { label: '用量未知', className: 'info' },
    'active-heavy': { label: '常用工具', className: 'success' },
    sleeping: { label: '已休眠', className: 'muted' },
    'zero-burden': { label: '零工具负担 · 放心留着', className: 'muted' },
    protected: { label: '受保护', className: 'muted' },
  }

  var FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'idle', label: '建议休眠' },
    { id: 'active', label: '常用工具' },
    { id: 'zero', label: '零负担' },
    { id: 'sleeping', label: '已休眠' },
  ]

  var STYLE_TEXT = `
.ps-root{--ps-f-bg:#f6f8f7;--ps-f-card:#fff;--ps-f-soft:#f0f4f1;--ps-f-text:#1c2923;--ps-f-text2:#5b6b63;--ps-f-text3:#617168;--ps-f-border:#dce4df;--ps-f-accent:#287854;--ps-f-accent2:#1f6244;--ps-f-onaccent:#fff;--ps-f-focus:#3b956d;--ps-f-warn:#9a5a08;--ps-f-warnbg:#fff6e5;--ps-f-warnline:#eed8ae;--ps-f-info:#326c9b;--ps-f-infobg:#eef6fc;--ps-f-success:#23724d;--ps-f-successbg:#edf8f1;--ps-f-danger:#a13f3f;--ps-f-dangerbg:#fff2f1;--ps-f-brandtint:rgba(40,120,84,.12);--ps-bg:var(--bg-primary,var(--dsw-alias-bg-base,var(--ps-f-bg)));--ps-card:var(--bg-secondary,var(--ps-f-card));--ps-soft:var(--bg-tertiary,var(--ps-f-soft));--ps-text:var(--text-primary,var(--dsw-alias-label-primary,var(--ps-f-text)));--ps-text2:var(--text-secondary,var(--dsw-alias-label-secondary,var(--ps-f-text2)));--ps-text3:var(--text-tertiary,var(--dsw-alias-label-tertiary,var(--ps-f-text3)));--ps-border:var(--border-color,var(--dsw-alias-border-l2,var(--ps-f-border)));--ps-accent:var(--accent-color,var(--dsw-alias-state-business-primary,var(--ps-f-accent)));--ps-focus:var(--focus-ring-color,var(--ps-f-focus));display:flex;flex-direction:column;gap:16px;box-sizing:border-box;width:100%;max-width:1120px;min-width:0;min-height:100%;margin:0 auto;padding:24px;color:var(--ps-text);background:var(--ps-bg);font:13px/1.55 var(--font-family,var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif));container-type:inline-size;container-name:plugin-slim;overflow-x:hidden}
:root[data-theme="dark"] .ps-root,:root.dark .ps-root,.ps-root[data-theme="dark"]{--ps-f-bg:#111713;--ps-f-card:#18201b;--ps-f-soft:#202a23;--ps-f-text:#e5ede8;--ps-f-text2:#a8b8ae;--ps-f-text3:#8fa096;--ps-f-border:#344239;--ps-f-accent:#79c9a1;--ps-f-accent2:#9bdcb9;--ps-f-onaccent:#10271b;--ps-f-focus:#8fd7b2;--ps-f-warn:#efbe6a;--ps-f-warnbg:#302719;--ps-f-warnline:#66502a;--ps-f-info:#8abde4;--ps-f-infobg:#1b2a36;--ps-f-success:#8bd2ac;--ps-f-successbg:#1b2d23;--ps-f-danger:#efa3a0;--ps-f-dangerbg:#352220;--ps-f-brandtint:rgba(121,201,161,.14)}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]):not(.light) .ps-root{--ps-f-bg:#111713;--ps-f-card:#18201b;--ps-f-soft:#202a23;--ps-f-text:#e5ede8;--ps-f-text2:#a8b8ae;--ps-f-text3:#8fa096;--ps-f-border:#344239;--ps-f-accent:#79c9a1;--ps-f-accent2:#9bdcb9;--ps-f-onaccent:#10271b;--ps-f-focus:#8fd7b2;--ps-f-warn:#efbe6a;--ps-f-warnbg:#302719;--ps-f-warnline:#66502a;--ps-f-info:#8abde4;--ps-f-infobg:#1b2a36;--ps-f-success:#8bd2ac;--ps-f-successbg:#1b2d23;--ps-f-danger:#efa3a0;--ps-f-dangerbg:#352220;--ps-f-brandtint:rgba(121,201,161,.14)}}
.ps-root *{box-sizing:border-box}.ps-root button,.ps-root input{font:inherit}.ps-root button{cursor:pointer}.ps-root button:disabled{cursor:not-allowed;opacity:.55}.ps-root button:focus-visible,.ps-root input:focus-visible,.ps-root summary:focus-visible,.ps-root a:focus-visible{outline:2px solid var(--ps-focus);outline-offset:2px}.ps-root a{color:var(--ps-accent);text-decoration:none}.ps-root a:hover{text-decoration:underline}.ps-root .ps-icon{display:block;flex:0 0 auto}.ps-root .ps-header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.ps-root .ps-brand{display:flex;align-items:flex-start;gap:12px;min-width:0}.ps-root .ps-brandmark{display:grid;place-items:center;width:32px;height:32px;flex:0 0 32px;border:0;border-radius:9px;color:var(--ps-f-accent);background:var(--ps-f-brandtint)}.ps-root .ps-titleline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.ps-root h1{margin:0;font-size:21px;line-height:1.25;letter-spacing:.02em}.ps-root .ps-subtitle{margin:4px 0 0;color:var(--ps-text2);font-size:12px}.ps-root .ps-zerobadge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;color:var(--ps-f-success);background:var(--ps-f-successbg);font-size:11px;font-weight:650}.ps-root .ps-zerobadge:before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}.ps-root .ps-headactions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}.ps-root .ps-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:36px;padding:8px 12px;border:1px solid var(--ps-border);border-radius:9px;color:var(--ps-text);background:var(--ps-card);font-weight:600;line-height:1.35;transition:background .16s ease,border-color .16s ease,transform .16s ease}.ps-root .ps-btn:hover:not(:disabled){background:var(--ps-soft);border-color:var(--ps-f-text3)}.ps-root .ps-btn:active:not(:disabled){transform:translateY(1px)}.ps-root .ps-btn-primary{border-color:var(--ps-accent);color:var(--ps-f-onaccent);background:var(--ps-accent)}.ps-root .ps-btn-primary:hover:not(:disabled){border-color:var(--ps-f-accent2);background:var(--ps-f-accent2)}.ps-root .ps-btn-quiet{border-color:transparent;background:transparent;color:var(--ps-text2)}.ps-root .ps-btn-small{min-height:32px;padding:4px 12px;font-size:12px}.ps-root .ps-hero{overflow:hidden;border:1px solid var(--ps-border);border-radius:16px;background:var(--ps-card);box-shadow:0 8px 26px rgba(24,48,35,.045)}.ps-root .ps-herobody{padding:24px}.ps-root .ps-eyebrow{display:flex;align-items:center;gap:8px;margin-bottom:8px;color:var(--ps-accent);font-size:11px;font-weight:700;letter-spacing:.12em}.ps-root .ps-conclusion{max-width:850px;margin:0;font-size:17px;line-height:1.65;font-weight:650;letter-spacing:.01em}.ps-root .ps-heronote{margin:8px 0 0;color:var(--ps-text2);font-size:12px}.ps-root .ps-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:20px}.ps-root .ps-stat{min-width:0;padding:12px 16px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-soft)}.ps-root .ps-statlabel{color:var(--ps-text2);font-size:11px}.ps-root .ps-statvalue{margin-top:4px;font-size:30px;line-height:1.25;font-weight:720;font-variant-numeric:tabular-nums;letter-spacing:-.02em}.ps-root .ps-statvalue small{font-size:12px;font-weight:550;letter-spacing:0}.ps-root .ps-statnote{margin-top:4px;color:var(--ps-text2);font-size:11px;line-height:1.5;overflow-wrap:anywhere}.ps-root .ps-primaryaction{margin-top:16px}.ps-root .ps-primaryaction .ps-btn{min-height:40px;padding:10px 16px;font-weight:650}.ps-root .ps-confirm{padding:16px 20px;border-top:1px solid var(--ps-f-warnline);background:var(--ps-f-warnbg)}.ps-root .ps-confirm-title{margin:0 0 4px;color:var(--ps-f-warn);font-weight:700}.ps-root .ps-confirm p{margin:0;color:var(--ps-text2);font-size:12px}.ps-root .ps-confirmlist{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}.ps-root .ps-confirmitem{padding:4px 8px;border:1px solid var(--ps-f-warnline);border-radius:7px;background:var(--ps-card);color:var(--ps-text);font-size:12px}.ps-root .ps-confirmactions{display:flex;gap:8px;flex-wrap:wrap}.ps-root .ps-banner{display:flex;align-items:flex-start;gap:8px;padding:12px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card);color:var(--ps-text2)}.ps-root .ps-banner-success{border-color:var(--ps-border);background:var(--ps-f-successbg)}.ps-root .ps-banner-error{border-color:var(--ps-f-danger);background:var(--ps-f-dangerbg);color:var(--ps-f-danger)}.ps-root .ps-banner-body{flex:1;min-width:0}.ps-root .ps-banner-title{color:var(--ps-text);font-weight:650}.ps-root .ps-banner-error .ps-banner-title{color:var(--ps-f-danger)}.ps-root .ps-banner-hint{margin-top:4px;font-size:12px;overflow-wrap:anywhere}.ps-root .ps-banner .ps-btn{flex:0 0 auto}.ps-root .ps-warninglist{margin:0;padding-left:20px;color:var(--ps-f-warn);font-size:12px}.ps-root .ps-listhead{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-top:0}.ps-root .ps-sectiontitle{margin:0;font-size:15px}.ps-root .ps-sectionnote{margin:4px 0 0;color:var(--ps-text2);font-size:11px}.ps-root .ps-search{position:relative;flex:0 1 260px;min-width:180px}.ps-root .ps-search .ps-icon{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:var(--ps-text3);pointer-events:none}.ps-root .ps-search input{width:100%;height:36px;padding:8px 12px 8px 36px;border:1px solid var(--ps-border);border-radius:9px;color:var(--ps-text);background:var(--ps-card);outline:none}.ps-root .ps-search input::placeholder{color:var(--ps-text3)}.ps-root .ps-search input:focus{border-color:var(--ps-focus)}.ps-root .ps-tabs{display:flex;gap:4px;flex-wrap:wrap;margin-top:8px;padding:4px;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-soft)}.ps-root .ps-tab{min-height:32px;padding:4px 12px;border:0;border-radius:7px;background:transparent;color:var(--ps-text2);font-size:12px}.ps-root .ps-tab:hover{background:var(--ps-card);color:var(--ps-text)}.ps-root .ps-tab[aria-selected="true"]{background:var(--ps-card);color:var(--ps-text);font-weight:650;box-shadow:0 1px 4px rgba(20,40,28,.08)}.ps-root .ps-count{display:inline-block;margin-left:4px;color:var(--ps-text3);font-variant-numeric:tabular-nums}.ps-root .ps-plugins{display:flex;flex-direction:column;gap:8px}.ps-root .ps-plugin{overflow:hidden;border:1px solid var(--ps-border);border-radius:12px;background:var(--ps-card)}.ps-root .ps-plugin-main{display:flex;align-items:center;gap:16px;padding:16px}.ps-root .ps-plugin-info{flex:1;min-width:0}.ps-root .ps-plugin-topline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.ps-root .ps-plugin-name{margin:0;font-size:14px;font-weight:680;overflow-wrap:anywhere}.ps-root .ps-version{color:var(--ps-text3);font-size:11px;font-variant-numeric:tabular-nums}.ps-root .ps-status{display:inline-flex;align-items:center;min-height:20px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:650;white-space:nowrap}.ps-root .ps-status-warning{color:var(--ps-f-warn);background:var(--ps-f-warnbg)}.ps-root .ps-status-neutral{color:var(--ps-text2);background:var(--ps-soft)}.ps-root .ps-status-info{color:var(--ps-f-info);background:var(--ps-f-infobg)}.ps-root .ps-status-muted{color:var(--ps-text2);background:var(--ps-soft)}.ps-root .ps-status-success{color:var(--ps-f-success);background:var(--ps-f-successbg)}.ps-root .ps-description{margin:8px 0 0;color:var(--ps-text2);font-size:12px;overflow-wrap:anywhere}.ps-root .ps-metrics{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;color:var(--ps-text2);font-size:11px;font-variant-numeric:tabular-nums}.ps-root .ps-metricsep{color:var(--ps-text3)}.ps-root .ps-plugin-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}.ps-root .ps-plugin-actions .ps-btn{min-width:66px}.ps-root .ps-tooltoggle{display:inline-flex;align-items:center;gap:4px;margin-top:8px;padding:0;border:0;background:none;color:var(--ps-accent);font-size:11px}.ps-root .ps-tooltoggle .ps-icon{transition:transform .16s ease}.ps-root .ps-tooltoggle[aria-expanded="true"] .ps-icon{transform:rotate(180deg)}.ps-root .ps-tools{border-top:1px solid var(--ps-border);background:var(--ps-soft);padding:4px 16px}.ps-root .ps-tool{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--ps-border)}.ps-root .ps-tool:last-child{border-bottom:0}.ps-root .ps-tool-main{flex:1;min-width:0}.ps-root .ps-tool-name{display:block;font:12px/1.45 var(--font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);overflow-wrap:anywhere}.ps-root .ps-tool-desc{margin-top:4px;color:var(--ps-text2);font-size:11px;overflow-wrap:anywhere}.ps-root .ps-tool-meta{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;color:var(--ps-text2);font-size:10px;text-align:right}.ps-root .ps-loadbadge{padding:4px 8px;border:1px solid var(--ps-border);border-radius:5px;white-space:nowrap}.ps-root .ps-empty{padding:32px 16px;border:1px dashed var(--ps-border);border-radius:12px;text-align:center;color:var(--ps-text2);background:var(--ps-card)}.ps-root .ps-emptyicon{display:flex;justify-content:center;margin-bottom:12px;color:var(--ps-f-accent);opacity:.25}.ps-root .ps-healthymark{display:flex;justify-content:center;margin:0 auto 12px;color:var(--ps-f-accent);opacity:.25}.ps-root .ps-empty strong{display:block;margin-bottom:4px;color:var(--ps-text)}.ps-root .ps-details{overflow:hidden;border:1px solid var(--ps-border);border-radius:11px;background:var(--ps-card)}.ps-root .ps-details summary{display:flex;align-items:center;gap:8px;padding:12px 16px;cursor:pointer;color:var(--ps-text2);list-style:none}.ps-root .ps-details summary::-webkit-details-marker{display:none}.ps-root .ps-details summary:after{content:"›";margin-left:auto;transform:rotate(90deg);transition:transform .16s ease}.ps-root .ps-details:not([open]) summary:after{transform:rotate(0deg)}.ps-root .ps-details-body{padding:0 16px 12px;color:var(--ps-text2);font-size:12px}.ps-root .ps-protectedrow{display:flex;align-items:flex-start;gap:8px;padding:8px 0;border-top:1px solid var(--ps-border)}.ps-root .ps-protectedname{flex:0 1 46%;color:var(--ps-text);overflow-wrap:anywhere}.ps-root .ps-protectreason{flex:1;min-width:0;overflow-wrap:anywhere}.ps-root .ps-unattributed{display:flex;gap:6px;flex-wrap:wrap}.ps-root .ps-unattributed code{padding:2px 8px;border-radius:4px;background:var(--ps-soft);color:var(--ps-text2);font-size:10px}.ps-root .ps-footer{padding-top:4px;color:var(--ps-text3);font-size:11px;line-height:1.75}.ps-root .ps-footer p{margin:0}.ps-root .ps-footerlinks{display:flex;gap:12px;flex-wrap:wrap;margin-top:4px}.ps-root .ps-skeleton{position:relative;overflow:hidden;background:var(--ps-soft);border-radius:7px;color:transparent!important}.ps-root .ps-skeleton:after{content:"";position:absolute;inset:0;transform:translateX(-100%);background:linear-gradient(90deg,transparent,rgba(255,255,255,.32),transparent);animation:ps-shimmer 1.4s infinite}.ps-root .ps-skeleton-title{width:min(90%,620px);height:52px}.ps-root .ps-skeleton-stat{height:105px}.ps-root .ps-loadingnote{margin-top:16px;color:var(--ps-text2);font-size:12px}@keyframes ps-shimmer{to{transform:translateX(100%)}}@media(prefers-reduced-motion:reduce){.ps-root *{scroll-behavior:auto!important;animation:none!important;transition:none!important}}
@container plugin-slim (max-width:650px){.ps-root{padding:16px 12px 24px;gap:16px}.ps-root .ps-header{flex-direction:column;gap:12px}.ps-root .ps-headactions{width:100%;justify-content:flex-start}.ps-root .ps-herobody{padding:16px}.ps-root .ps-conclusion{font-size:15px}.ps-root .ps-stats{grid-template-columns:1fr;gap:8px}.ps-root .ps-stat{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;padding:12px}.ps-root .ps-statvalue{grid-row:1/3;grid-column:2;margin:0 0 0 12px;font-size:24px;text-align:right}.ps-root .ps-statnote{margin-top:4px}.ps-root .ps-listhead{align-items:stretch;flex-direction:column}.ps-root .ps-search{flex:auto;min-width:0;width:100%}.ps-root .ps-tabs{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin}.ps-root .ps-tab{flex:0 0 auto}.ps-root .ps-plugin-main{align-items:flex-start;gap:12px;padding:12px}.ps-root .ps-plugin-actions{flex-direction:column-reverse;align-items:stretch}.ps-root .ps-plugin-actions .ps-btn{min-width:60px;padding-left:8px;padding-right:8px}.ps-root .ps-tool{align-items:flex-start;flex-direction:column;gap:8px}.ps-root .ps-tool-meta{justify-content:flex-start;text-align:left}.ps-root .ps-confirm{padding:12px}.ps-root .ps-protectedrow{flex-direction:column;gap:4px}.ps-root .ps-protectedname{flex:auto}.ps-root .ps-banner{flex-wrap:wrap}.ps-root .ps-banner .ps-btn{margin-left:24px}}
`

  function ensureStyle() {
    if (typeof document === 'undefined' || !document.head) return
    if (document.querySelector('style[' + STYLE_MARKER + ']') !== null) return
    var style = document.createElement('style')
    style.setAttribute(STYLE_MARKER, '')
    style.textContent = STYLE_TEXT
    document.head.appendChild(style)
  }

  function readableError(error) {
    if (error && typeof error.message === 'string' && error.message) return error.message
    return '网络连接失败，请确认 DSH 正在运行后再试。'
  }

  function request(path, options) {
    var init = options || {}
    var headers = { Accept: 'application/json' }
    if (init.body) headers['Content-Type'] = 'application/json'
    return fetch(API_BASE + path, {
      method: init.method || 'GET',
      headers: headers,
      body: init.body,
      cache: 'no-store',
      credentials: 'same-origin',
    }).then(function (response) {
      return response.json().catch(function () {
        throw new Error('服务返回了无法识别的内容，请重新体检。')
      }).then(function (data) {
        if (!response.ok || (data && data.ok === false)) {
          throw new Error(data && data.error ? data.error : '操作未完成（HTTP ' + response.status + '），请稍后重试。')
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
    try {
      return new Intl.NumberFormat('zh-CN').format(number(value))
    } catch (_) {
      return String(number(value))
    }
  }

  function formatTokens(value) {
    return '~' + formatNumber(value) + ' tokens'
  }

  function renderBrandIcon(React, size) {
    var h = React.createElement
    return h('svg', {
      className: 'ps-icon', width: size, height: size, viewBox: '0 0 24 24',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.85,
      strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
    },
    h('path', {
      d: 'M8 18.8C7.8 13 10.6 7 18.5 5.1c1.2-.3 1.8.4 1.6 1.6-1.2 7.9-6.3 11.7-12.1 12.1Z',
      fill: 'currentColor', fillOpacity: 0.16,
    }),
    h('path', { d: 'M7.5 19.2c2.6-3.2 5.4-6.3 8.8-9.3' }),
    h('path', { d: 'M3.2 13.8h2.6M2.2 16.8h2.6', opacity: 0.6 }))
  }

  function createIcon(React) {
    return function Icon() {
      return renderBrandIcon(React, 22)
    }
  }

  function createPage(React) {
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useMemo = React.useMemo
    var useRef = React.useRef

    function glyph(name, size) {
      var paths = []
      if (name === 'refresh') {
        paths = [h('path', { key: 'a', d: 'M19 12a7 7 0 1 1-2.05-4.95' }), h('path', { key: 'b', d: 'M19 4v5h-5' })]
      } else if (name === 'undo') {
        paths = [h('path', { key: 'a', d: 'M9 7 4 12l5 5' }), h('path', { key: 'b', d: 'M5 12h8a6 6 0 0 1 6 6v1' })]
      } else if (name === 'search') {
        paths = [h('circle', { key: 'a', cx: 10.5, cy: 10.5, r: 6.5 }), h('path', { key: 'b', d: 'm16 16 4 4' })]
      } else if (name === 'chevron') {
        paths = [h('path', { key: 'a', d: 'm7 10 5 5 5-5' })]
      } else if (name === 'lock') {
        paths = [h('rect', { key: 'a', x: 5, y: 10, width: 14, height: 10, rx: 2 }), h('path', { key: 'b', d: 'M8 10V7a4 4 0 0 1 8 0v3' })]
      } else if (name === 'check') {
        paths = [h('path', { key: 'a', d: 'm5 12 4 4L19 6' })]
      } else if (name === 'spark') {
        paths = [h('path', { key: 'a', d: 'm12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z' }), h('path', { key: 'b', d: 'm19 16 .7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7L19 16Z' })]
      }
      return h('svg', {
        className: 'ps-icon', width: size || 15, height: size || 15, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, paths)
    }

    function statusBadge(status) {
      var meta = STATUS[status] || { label: status || '状态未知', className: 'neutral' }
      return h('span', { className: 'ps-status ps-status-' + meta.className }, meta.label)
    }

    function usageText(value) {
      return value === null || typeof value === 'undefined' ? '近 30 天用量未知' : '近 30 天 ' + formatNumber(value) + ' 次'
    }

    function Header(report, loading, busy, onRefresh, onUndo) {
      var snapshot = report && report.latestSnapshot
      return h('header', { className: 'ps-header' },
        h('div', { className: 'ps-brand' },
          h('div', { className: 'ps-brandmark' }, renderBrandIcon(React, 20)),
          h('div', null,
            h('div', { className: 'ps-titleline' }, h('h1', null, '轻装'), h('span', { className: 'ps-zerobadge' }, '0 常驻工具')),
            h('p', { className: 'ps-subtitle' }, '插件上下文体检与一键休眠'))),
        h('div', { className: 'ps-headactions' },
          snapshot ? h('button', {
            type: 'button', className: 'ps-btn ps-btn-small', onClick: onUndo,
            disabled: loading || Boolean(busy), title: snapshot.summary || '撤销最近一次配置修改',
          }, glyph('undo', 14), busy === 'undo' ? '撤销中…' : '撤销上次操作') : null,
          h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: onRefresh, disabled: loading || Boolean(busy) },
            glyph('refresh', 14), loading ? '体检中…' : '重新体检')))
    }

    function LoadingHero() {
      return h('section', { className: 'ps-hero', 'aria-label': '正在体检', 'aria-busy': 'true' },
        h('div', { className: 'ps-herobody' },
          h('div', { className: 'ps-eyebrow' }, glyph('spark', 14), '正在读取插件与工具定义'),
          h('div', { className: 'ps-skeleton ps-skeleton-title' }, '正在生成体检结论'),
          h('div', { className: 'ps-stats' },
            h('div', { className: 'ps-skeleton ps-skeleton-stat' }),
            h('div', { className: 'ps-skeleton ps-skeleton-stat' }),
            h('div', { className: 'ps-skeleton ps-skeleton-stat' })),
          h('div', { className: 'ps-loadingnote' }, '第一次体检需要读取本机插件信息，请稍候。')))
    }

    function Hero(report, confirmOpen, busy, onOpenConfirm, onCancelConfirm, onConfirm) {
      var summary = report.summary || {}
      var plugins = Array.isArray(report.plugins) ? report.plugins : []
      var idle = plugins.filter(function (plugin) { return plugin.status === 'idle-heavy' && plugin.enabled && plugin.canToggle !== false })
      var conclusion
      var note = '体积只估算常驻工具的定义，不含系统提示词与对话正文。'
      if (summary.usageKnown === false) {
        conclusion = '当前无法读取历史调用记录，已保留用量未知插件不被误判；仍可按每轮工具定义体积决定是否休眠。'
        note = '未知不等于没用过，因此不会把用量未知插件列为「建议休眠」。'
      } else if (number(summary.idleHeavyPlugins) > 0) {
        conclusion = '每轮对话固定携带 ' + formatNumber(summary.alwaysLoadedTools) + ' 个常驻工具（定义体积估算约 ' + formatNumber(summary.alwaysLoadedTokens) + ' tokens）。其中 ' + formatNumber(summary.idleHeavyPlugins) + ' 个吃灰插件近 30 天未调用，休眠它们可减少约 ' + formatNumber(summary.reduciblePercent) + '% 工具上下文负担。'
      } else {
        conclusion = '当前常驻工具很清爽，近 30 天未发现高负担吃灰插件。'
      }
      return h('section', { className: 'ps-hero', 'aria-labelledby': 'ps-conclusion' },
        h('div', { className: 'ps-herobody' },
          summary.usageKnown !== false && number(summary.idleHeavyPlugins) === 0 ? h('div', { className: 'ps-healthymark', 'aria-hidden': 'true' }, renderBrandIcon(React, 40)) : null, h('div', { className: 'ps-eyebrow' }, glyph('spark', 14), '本次体检结论'),
          h('p', { className: 'ps-conclusion', id: 'ps-conclusion' }, conclusion),
          h('p', { className: 'ps-heronote' }, note),
          h('div', { className: 'ps-stats' },
            h('div', { className: 'ps-stat' },
              h('div', { className: 'ps-statlabel' }, '常驻工具'),
              h('div', { className: 'ps-statvalue' }, formatNumber(summary.alwaysLoadedTools), ' ', h('small', null, '个')),
              h('div', { className: 'ps-statnote' }, '另有 ' + formatNumber(summary.deferredTools) + ' 个延迟加载，不占每轮上下文')),
            h('div', { className: 'ps-stat' },
              h('div', { className: 'ps-statlabel' }, '每轮定义体积'),
              h('div', { className: 'ps-statvalue' }, '~' + formatNumber(summary.alwaysLoadedTokens), ' ', h('small', null, 'tokens')),
              h('div', { className: 'ps-statnote' }, formatNumber(summary.alwaysLoadedChars) + ' 字符 · 仅工具定义估算')),
            h('div', { className: 'ps-stat' },
              h('div', { className: 'ps-statlabel' }, '吃灰可减负'),
              summary.usageKnown === false
                ? h('div', { className: 'ps-statvalue' }, '用量未知')
                : h('div', { className: 'ps-statvalue' }, formatNumber(summary.idleHeavyPlugins), ' ', h('small', null, '个插件 / 约 ' + formatNumber(summary.reduciblePercent) + '%')),
              h('div', { className: 'ps-statnote' }, summary.usageKnown === false ? '历史调用记录不可用，不做吃灰推断' : '只统计明确近 30 天未调用的常驻工具插件'))),
          number(summary.idleHeavyPlugins) > 0 && idle.length > 0 ? h('div', { className: 'ps-primaryaction' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: onOpenConfirm, disabled: Boolean(busy) || summary.patchWritable === false },
              '一键休眠 ' + idle.length + ' 个吃灰插件'),
            summary.patchWritable === false ? h('p', { className: 'ps-heronote' }, '当前补丁配置不可写，请检查文件权限后再试。') : null) : null),
        confirmOpen && idle.length > 0 ? h('div', { className: 'ps-confirm', role: 'group', 'aria-label': '确认批量休眠' },
          h('p', { className: 'ps-confirm-title' }, '确认让这 ' + idle.length + ' 个插件暂时休息？'),
          h('p', null, '不会卸载插件。写入前自动备份；想恢复时，逐个点「唤醒」或撤销整批操作即可。'),
          h('div', { className: 'ps-confirmlist' }, idle.map(function (plugin) {
            return h('span', { className: 'ps-confirmitem', key: plugin.entryId }, plugin.name + ' · ' + formatNumber(plugin.alwaysLoadedTools) + ' 个工具')
          })),
          h('div', { className: 'ps-confirmactions' },
            h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: function () { onConfirm(idle) }, disabled: Boolean(busy) }, busy === 'sleep-idle' ? '正在休眠…' : '确认休眠（自动备份，随时可恢复）'),
            h('button', { type: 'button', className: 'ps-btn', onClick: onCancelConfirm, disabled: Boolean(busy) }, '取消'))) : null)
    }

    function ToolList(plugin) {
      var tools = Array.isArray(plugin.tools) ? plugin.tools : []
      return h('div', { className: 'ps-tools' }, tools.map(function (tool, index) {
        return h('div', { className: 'ps-tool', key: tool.name || index },
          h('div', { className: 'ps-tool-main' },
            h('code', { className: 'ps-tool-name' }, tool.name || '未命名工具'),
            tool.description ? h('div', { className: 'ps-tool-desc' }, tool.description) : null),
          h('div', { className: 'ps-tool-meta' },
            h('span', { className: 'ps-loadbadge' }, tool.deferred === true ? '延迟加载' : '常驻'),
            h('span', null, formatNumber(tool.chars) + ' 字符 / ~' + formatNumber(tool.estimatedTokens) + ' tokens'),
            h('span', null, tool.used30d === null || typeof tool.used30d === 'undefined' ? '近 30 天：未知' : '近 30 天：' + formatNumber(tool.used30d) + ' 次')))
      }))
    }

    function PluginCard(plugin, busy, expanded, onToggle, onExpand, patchWritable) {
      var enabled = plugin.enabled === true
      var toolCount = Array.isArray(plugin.tools) ? plugin.tools.length : 0
      var busyThis = busy === 'toggle:' + plugin.entryId
      return h('article', { className: 'ps-plugin', key: plugin.entryId || plugin.name },
        h('div', { className: 'ps-plugin-main' },
          h('div', { className: 'ps-plugin-info' },
            h('div', { className: 'ps-plugin-topline' },
              h('h3', { className: 'ps-plugin-name' }, plugin.name || plugin.entryId),
              plugin.version ? h('span', { className: 'ps-version' }, 'v' + plugin.version) : null,
              statusBadge(plugin.status)),
            h('p', { className: 'ps-description' }, plugin.description || '这个插件没有填写简介。'),
            h('div', { className: 'ps-metrics' },
              h('span', null, formatNumber(plugin.alwaysLoadedTools) + ' 个常驻工具'),
              h('span', { className: 'ps-metricsep', 'aria-hidden': 'true' }, '·'),
              h('span', null, formatTokens(plugin.alwaysLoadedTokens) + '/轮'),
              h('span', { className: 'ps-metricsep', 'aria-hidden': 'true' }, '·'),
              h('span', null, usageText(plugin.used30d))),
            toolCount > 0 ? h('button', { type: 'button', className: 'ps-tooltoggle', onClick: onExpand, 'aria-expanded': expanded ? 'true' : 'false' },
              glyph('chevron', 13), expanded ? '收起工具详情' : '查看 ' + toolCount + ' 个工具') : null),
          h('div', { className: 'ps-plugin-actions' },
            h('button', {
              type: 'button', className: 'ps-btn',
              onClick: onToggle, disabled: Boolean(busy) || plugin.canToggle === false || patchWritable === false,
              title: plugin.canToggle === false ? '此组件由宿主锁定，不能切换' : patchWritable === false ? '补丁配置不可写，请先检查文件权限' : enabled ? '暂时停用，不卸载；之后可随时唤醒' : '恢复这个插件',
            }, busyThis ? (enabled ? '休眠中…' : '唤醒中…') : enabled ? '休眠' : '唤醒'))),
        expanded && toolCount > 0 ? ToolList(plugin) : null)
    }

    function ProtectedDetails(report) {
      var plugins = Array.isArray(report.plugins) ? report.plugins : []
      var protectedPlugins = plugins.filter(function (plugin) { return plugin.protected === true || plugin.status === 'protected' })
      var unattributed = Array.isArray(report.unattributedTools) ? report.unattributedTools : []
      return h(React.Fragment, null,
        protectedPlugins.length > 0 ? h('details', { className: 'ps-details' },
          h('summary', null, glyph('lock', 14), '宿主核心与受保护组件（' + protectedPlugins.length + ' 个，已锁定防误关）'),
          h('div', { className: 'ps-details-body' }, protectedPlugins.map(function (plugin, index) {
            return h('div', { className: 'ps-protectedrow', key: plugin.entryId || index },
              h('span', { className: 'ps-protectedname' }, plugin.name || plugin.entryId),
              h('span', { className: 'ps-protectreason' }, plugin.protectReason || '宿主核心或轻装自保护，已锁定'))
          }))) : null,
        unattributed.length > 0 ? h('details', { className: 'ps-details' },
          h('summary', null, '另有 ' + unattributed.length + ' 个未归因工具（多为宿主内置工具）'),
          h('div', { className: 'ps-details-body' },
            h('p', null, '它们无法可靠对应到某个已安装插件，因此单列说明，不参与「吃灰插件」建议。'),
            h('div', { className: 'ps-unattributed' }, unattributed.map(function (tool, index) {
              return h('code', { key: tool.name || index, title: tool.description || tool.name }, tool.name || '未命名工具')
            })))) : null)
    }

    function Footer() {
      return h('footer', { className: 'ps-footer' },
        h('p', null, '估算仅计常驻工具 schema 定义体积，不含系统提示词与对话正文；所有修改自动备份，可随时撤销。'),
        h('div', { className: 'ps-footerlinks' },
          h('span', null, '如需按工作流整理能力包，可使用完整版「归置 dsh-guizhi」。'),
          h('a', { href: 'https://github.com/fanyingnie2163663/dsh-plugin-slim/issues', target: '_blank', rel: 'noreferrer' }, '问题反馈 ↗')))
    }

    return function Page() {
      var reportState = useState(null)
      var report = reportState[0]
      var setReport = reportState[1]
      var loadingState = useState(true)
      var loading = loadingState[0]
      var setLoading = loadingState[1]
      var errorState = useState('')
      var loadError = errorState[0]
      var setLoadError = errorState[1]
      var actionErrorState = useState('')
      var actionError = actionErrorState[0]
      var setActionError = actionErrorState[1]
      var busyState = useState('')
      var busy = busyState[0]
      var setBusy = busyState[1]
      var feedbackState = useState(null)
      var feedback = feedbackState[0]
      var setFeedback = feedbackState[1]
      var confirmState = useState(false)
      var confirmOpen = confirmState[0]
      var setConfirmOpen = confirmState[1]
      var filterState = useState('all')
      var filter = filterState[0]
      var setFilter = filterState[1]
      var queryState = useState('')
      var query = queryState[0]
      var setQuery = queryState[1]
      var expandedState = useState({})
      var expanded = expandedState[0]
      var setExpanded = expandedState[1]
      var alive = useRef(true)
      var requestSerial = useRef(0)

      function loadReport() {
        var serial = ++requestSerial.current
        setLoading(true)
        setLoadError('')
        request('report').then(function (data) {
          if (!alive.current || serial !== requestSerial.current) return
          setReport(data)
          setLoading(false)
          setConfirmOpen(false)
          setActionError('')
        }).catch(function (error) {
          if (!alive.current || serial !== requestSerial.current) return
          setLoadError(readableError(error))
          setLoading(false)
        })
      }

      useEffect(function () {
        alive.current = true
        loadReport()
        return function () { alive.current = false }
      }, [])

      function refresh() {
        setFeedback(null)
        loadReport()
      }

      function operate(kind, payload, busyKey) {
        if (busy) return
        setBusy(busyKey)
        setActionError('')
        request(kind, { method: 'POST', body: JSON.stringify(payload) }).then(function (data) {
          if (!alive.current) return
          if (data.report) setReport(data.report)
          var message = data.message || '操作已完成'
          if (kind === 'toggle' && data.applied) {
            message = data.changed === false
              ? data.applied.name + ' 的状态没有变化'
              : data.applied.name + (data.applied.disabled ? ' 已休眠' : ' 已唤醒')
          } else if (kind === 'sleep-idle') {
            message = '已休眠 ' + formatNumber(data.count) + ' 个吃灰插件'
          }
          setFeedback({
            kind: kind,
            message: message,
            hint: data.hotReloadHint || '',
            snapshotId: kind === 'undo' ? null : data.snapshotId || null,
          })
          setConfirmOpen(false)
          setBusy('')
        }).catch(function (error) {
          if (!alive.current) return
          setActionError(readableError(error))
          setBusy('')
        })
      }

      function undo(snapshotId) {
        operate('undo', snapshotId ? { snapshotId: snapshotId } : {}, 'undo')
      }

      var manageable = useMemo(function () {
        if (!report || !Array.isArray(report.plugins)) return []
        return report.plugins.filter(function (plugin) { return plugin.protected !== true && plugin.status !== 'protected' })
      }, [report])

      var counts = useMemo(function () {
        return {
          all: manageable.length,
          idle: manageable.filter(function (p) { return p.status === 'idle-heavy' }).length,
          active: manageable.filter(function (p) { return p.status === 'active-heavy' || p.status === 'heavy-unknown' }).length,
          zero: manageable.filter(function (p) { return p.status === 'zero-burden' }).length,
          sleeping: manageable.filter(function (p) { return p.status === 'sleeping' }).length,
        }
      }, [manageable])

      var visible = useMemo(function () {
        var needle = query.trim().toLocaleLowerCase()
        return manageable.filter(function (plugin) {
          var inFilter = filter === 'all'
            || (filter === 'idle' && plugin.status === 'idle-heavy')
            || (filter === 'active' && (plugin.status === 'active-heavy' || plugin.status === 'heavy-unknown'))
            || (filter === 'zero' && plugin.status === 'zero-burden')
            || (filter === 'sleeping' && plugin.status === 'sleeping')
          if (!inFilter) return false
          if (!needle) return true
          var tools = Array.isArray(plugin.tools) ? plugin.tools.map(function (tool) { return tool.name || '' }).join(' ') : ''
          return String(plugin.name || '').toLocaleLowerCase().indexOf(needle) !== -1
            || String(plugin.description || '').toLocaleLowerCase().indexOf(needle) !== -1
            || tools.toLocaleLowerCase().indexOf(needle) !== -1
        })
      }, [manageable, filter, query])

      var initialFailure = !report && !loading && loadError
      return h('main', { className: 'ps-root' },
        Header(report, loading, busy, refresh, function () { undo(null) }),
        loadError && report ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert' },
          h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, '重新体检失败'), h('div', { className: 'ps-banner-hint' }, loadError)),
          h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: refresh }, '重试')) : null,
        actionError ? h('div', { className: 'ps-banner ps-banner-error', role: 'alert' },
          h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, '这次操作没有完成'), h('div', { className: 'ps-banner-hint' }, actionError + '；可点击「重新体检」确认当前状态。')),
          h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { setActionError('') } }, '知道了')) : null,
        feedback ? h('div', { className: 'ps-banner ps-banner-success', role: 'status' },
          glyph('check', 17),
          h('div', { className: 'ps-banner-body' }, h('div', { className: 'ps-banner-title' }, feedback.message), feedback.hint ? h('div', { className: 'ps-banner-hint' }, feedback.hint) : null),
          feedback.snapshotId ? h('button', { type: 'button', className: 'ps-btn ps-btn-small', onClick: function () { undo(feedback.snapshotId) }, disabled: Boolean(busy) }, busy === 'undo' ? '撤销中…' : '撤销') : null) : null,
        loading && !report ? LoadingHero() : null,
        initialFailure ? h('section', { className: 'ps-hero' }, h('div', { className: 'ps-herobody' },
          h('div', { className: 'ps-eyebrow' }, '暂时无法完成体检'),
          h('p', { className: 'ps-conclusion' }, '轻装没有拿到插件报告，未对你的配置做任何修改。'),
          h('p', { className: 'ps-heronote' }, loadError),
          h('div', { className: 'ps-primaryaction' }, h('button', { type: 'button', className: 'ps-btn ps-btn-primary', onClick: refresh }, '重试')))) : null,
        report ? h(React.Fragment, null,
          Hero(report, confirmOpen, busy, function () { setConfirmOpen(true) }, function () { setConfirmOpen(false) }, function (idle) {
            operate('sleep-idle', { entryIds: idle.map(function (plugin) { return plugin.entryId }) }, 'sleep-idle')
          }),
          report.summary && report.summary.patchWritable === false ? h('div', { className: 'ps-banner ps-banner-error' }, '当前补丁配置不可写，休眠与唤醒暂不可用；请先检查配置文件的写入权限。') : null,
          Array.isArray(report.warnings) && report.warnings.length > 0 ? h('div', { className: 'ps-banner' }, h('ul', { className: 'ps-warninglist' }, report.warnings.map(function (warning, index) { return h('li', { key: index }, String(warning)) }))) : null,
          h('section', { 'aria-labelledby': 'ps-list-title' },
            h('div', { className: 'ps-listhead' },
              h('div', null, h('h2', { className: 'ps-sectiontitle', id: 'ps-list-title' }, '插件清单'), h('p', { className: 'ps-sectionnote' }, '只列可管理插件；受保护核心已默认折叠并锁定。')),
              h('label', { className: 'ps-search' }, glyph('search', 15), h('input', { type: 'search', value: query, placeholder: '搜索插件、简介或工具', 'aria-label': '搜索插件、简介或工具', onChange: function (event) { setQuery(event.target.value) } }))),
            h('div', { className: 'ps-tabs', role: 'tablist', 'aria-label': '按状态筛选插件' }, FILTERS.map(function (item) {
              return h('button', { key: item.id, type: 'button', className: 'ps-tab', role: 'tab', 'aria-selected': filter === item.id ? 'true' : 'false', onClick: function () { setFilter(item.id) } }, item.label, h('span', { className: 'ps-count' }, counts[item.id]))
            })),
            h('div', { className: 'ps-plugins', role: 'tabpanel', style: { marginTop: '10px' } }, visible.length > 0 ? visible.map(function (plugin) {
              return PluginCard(plugin, busy, expanded[plugin.entryId] === true, function () {
                operate('toggle', { entryId: plugin.entryId, disabled: plugin.enabled === true }, 'toggle:' + plugin.entryId)
              }, function () {
                var next = Object.assign({}, expanded)
                next[plugin.entryId] = !next[plugin.entryId]
                setExpanded(next)
              }, report.summary && report.summary.patchWritable)
            }) : h('div', { className: 'ps-empty' }, h('div', { className: 'ps-emptyicon', 'aria-hidden': 'true' }, renderBrandIcon(React, 40)), h('strong', null, query ? '没有找到匹配的插件' : '这个分类现在是空的'), query ? '换个关键词试试，或清空搜索。' : '可以切到「全部」查看其他插件。'))),
          ProtectedDetails(report),
          Footer()) : null)
    }
  }

  function createPanelPlugin(React) {
    var Icon = createIcon(React)
    var Page = createPage(React)
    return {
      name: 'dsh-plugin-slim',
      inject: ['slots'],
      apply: function (ctx) {
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
          console.warn('[plugin-slim] slots service missing')
          return
        }
        ensureStyle()
        var disposers = []
        try {
          disposers.push(ctx.slots.inject(SLOT_PANEL_LIST, function () {
            return ctx.slots.register({
              name: SLOT_PANEL_LIST, id: PANEL_ID, order: 21,
              label: function () { return '轻装' },
            }, Icon)
          }))
          disposers.push(ctx.slots.inject(SLOT_MAIN, function () {
            return ctx.slots.register({ name: SLOT_MAIN, key: PANEL_ID }, Page)
          }))
        } catch (error) {
          console.warn('[plugin-slim] panel registration failed', error)
        }
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              disposers.forEach(function (dispose) {
                if (typeof dispose === 'function') {
                  try { dispose() } catch (_) { /* Host cleanup must stay isolated. */ }
                }
              })
              disposers.length = 0
            }
          })
        }
      },
    }
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: 'dsh-plugin-slim',
      factory: function (require) {
        return createPanelPlugin(require('react'))
      },
    })
  }
})()
