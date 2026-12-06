/**
 * 轻装 (Plugin Slim) · host half.
 *
 * The plugin row inserted by cordis.patch.yml loads this module. It exports
 * `inject = []`: no hard service dependency, so a host without webServer (a CLI
 * session) or on any DSH 0.1.5+ / 0.2.x / 0.3.x still loads the plugin with a
 * warning instead of failing the profile boot.
 *
 * What it mounts: the four exact /api/plugin-slim/* routes through
 * webServer.register inside a scope.effect, with the node http adapter
 * (loopback / connection fence, CSRF checks, JSON body cap) in lib/http.js.
 *
 * What it never does: register an Agent tool. This plugin adds zero always-
 * loaded tools and imports no third-party Agent-tool SDK. That
 * "0 Agent tools" promise is asserted by test/packaging.test.js.
 *
 * Data root: dshHomePath('plugin-slim') -> profileContext.home -> $DSH_HOME ->
 * ~/.dsh, resolved by lib/host.js resolveDataRoot. Snapshots are written under
 * <dataRoot>/snapshots by lib/patch.js.
 *
 * Degradation policy: a missing service, a failed route registration or an
 * unbuildable state layer is announced with a warning and skipped - never
 * silently and never by throwing into the profile boot.
 *
 * @module dsh-plugin-slim
 */
import { createHostAdapter, describeError, resolveDataRoot, tryGet } from './host.js'
import { createHttpHandler } from './http.js'
import { createPatchStore } from './patch.js'
import { createRoutes } from './routes.js'

/** Cordis plugin name (the package specifier lives in cordis.patch.yml). */
export const name = 'dsh-plugin-slim'

/**
 * No mandatory dependency: webServer is mounted through the optional
 * ctx.inject([...], cb) form. inject stays empty so the cordis row needs no
 * inject list and the client panel (dsh.client) is loaded by the host itself.
 */
export const inject = []

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Warn through the host logger, falling back to console: a degraded capability
 * is always announced, never silently dropped.
 * @param {*} ctx @param {string} message
 */
function warn(ctx, message) {
  const text = '[plugin-slim] ' + message
  try {
    if (ctx && typeof ctx.logger?.warn === 'function') ctx.logger.warn(text)
    else if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(text)
  } catch {
    // Logging must never break plugin load.
  }
}

/**
 * Register the four panel routes on the host web server. A partial mount
 * releases everything this attempt already registered before it warns.
 * @param {*} ctx @param {{ method: string, path: string, handler: Function }[]} routes
 */
function mountRoutes(ctx, routes) {
  if (typeof ctx?.inject !== 'function') {
    warn(ctx, 'ctx.inject 不可用：面板 HTTP 路由未注册（宿主不提供 webServer 注入）')
    return
  }
  // Probe first so a host that never provides webServer still leaves a warning
  // instead of silently mounting nothing (inject callbacks wait for services).
  if (tryGet(ctx, 'webServer') === undefined) {
    warn(ctx, 'webServer 服务暂未提供：等待宿主注入面板路由（缺失时仅影响面板，不阻断启动）')
  }
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        if (!isObject(scope?.webServer) || typeof scope.webServer.register !== 'function') {
          warn(ctx, 'webServer 服务不可用：面板 HTTP 路由未注册')
          return
        }
        const mount = () => {
          const releases = []
          try {
            for (const route of routes) {
              releases.push(scope.webServer.register({ kind: 'exact', path: route.path, handler: createHttpHandler(ctx, route) }))
            }
          } catch (error) {
            for (const release of releases.splice(0)) {
              try {
                release()
              } catch (inner) {
                warn(ctx, '回滚部分面板路由失败：' + describeError(inner))
              }
            }
            throw error
          }
          return () => {
            for (const release of releases.splice(0)) {
              try {
                release()
              } catch (error) {
                warn(ctx, '注销面板路由失败：' + describeError(error))
              }
            }
          }
        }
        if (typeof scope.effect === 'function') {
          scope.effect(mount, 'plugin-slim: panel routes')
        } else {
          warn(ctx, 'scope.effect 不可用：面板路由无法随插件卸载回收')
          mount()
        }
      } catch (error) {
        warn(ctx, '注册面板路由失败：' + describeError(error))
      }
    })
  } catch (error) {
    warn(ctx, 'webServer 注入失败：' + describeError(error))
  }
}

/**
 * Mount the 轻装 host half on one plugin load.
 * @param {*} ctx cordis plugin context
 * @param {{ profilePath?: string, patchPath?: string, home?: string }} [config] optional patch-row overrides
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const options = isObject(config) ? config : {}
  let host
  let patchStore
  let routes
  try {
    host = createHostAdapter(ctx, {
      ...(typeof options.profilePath === 'string' && options.profilePath !== '' ? { profilePath: options.profilePath } : {}),
      ...(typeof options.patchPath === 'string' && options.patchPath !== '' ? { patchPath: options.patchPath } : {}),
      ...(typeof options.home === 'string' && options.home !== '' ? { home: options.home } : {}),
    })
    const dataRoot = resolveDataRoot(ctx, {
      ...(typeof options.home === 'string' && options.home !== '' ? { home: options.home } : {}),
    })
    patchStore = createPatchStore({ backupDir: dataRoot })
    routes = createRoutes({ host, patchStore, now: () => new Date() })
  } catch (error) {
    warn(ctx, '轻装初始化失败，面板路由降级为不注册：' + describeError(error))
    return
  }
  // 0 Agent tools: this plugin registers nothing in the host tools service.
  mountRoutes(ctx, routes)
}
