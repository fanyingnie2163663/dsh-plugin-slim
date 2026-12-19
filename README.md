<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/logo-128.png" width="88" height="88" alt="轻装 Plugin Slim">
</p>

<h1 align="center">轻装 · Plugin Slim</h1>

<p align="center">
  <b>装了一堆插件又不敢乱删？看清谁在吃灰、谁在升级后坏了，一键先让它睡一觉，随时能反悔。</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-plugin-slim"><img src="https://img.shields.io/npm/v/dsh-plugin-slim?color=287854&label=npm" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-287854" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-287854" alt="Node >= 20">
  <img src="https://img.shields.io/badge/DSH-0.1.5%2B%20~%200.3.x-287854" alt="DSH 0.1.5+ ~ 0.3.x">
  <img src="https://img.shields.io/badge/Agent%20tools-0-287854" alt="0 Agent tools">
  <a href="https://dshopen.org/zh/plugins/dsh-plugin-slim/"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.polang.workers.dev%2Fbadge%2Fdsh-plugin-slim.json" alt="dshopen 开放插件市场 · 已收录"></a>
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim"><img src="https://img.shields.io/github/stars/fanyingnie2163663/dsh-plugin-slim?style=flat&color=287854" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/star-badge.svg" width="268" height="40" alt="求个 Star · 喜欢轻装？欢迎点亮">
  </a>
</p>

<p align="center">
  已收录于 <a href="https://dshopen.org/zh/plugins/dsh-plugin-slim/">dshopen 开放插件市场</a>（已审查 · 增长快 · 更新勤）
</p>

<p align="center">
  <a href="#10-秒看懂怎么用">10 秒看懂</a> ·
  <a href="#怕搞坏先吃-3-颗定心丸">3 颗定心丸</a> ·
  <a href="#v045-小更新">v0.4.5 小更新</a> ·
  <a href="#v044-更新">v0.4.4 更新</a> ·
  <a href="#v043-修复">v0.4.3 修复</a> ·
  <a href="#v042-同步">v0.4.2 同步</a> ·
  <a href="#v041-修复">v0.4.1 修复</a> ·
  <a href="#v040-核心亮点不止瘦身升级排查一步到位">v0.4.0 核心亮点</a> ·
  <a href="#手把手安装">手把手安装</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#给你的-agent-看技术评估与安全契约">给 Agent 看的安全契约</a>
</p>

---

## 10 秒看懂怎么用

DSH 插件装多了，就算一个月没碰过，只要开着，它们的工具说明每轮都会被塞进 AI 的上下文——既悄悄吃 token，又让 AI 选工具时容易分心。

打开左侧栏 **「轻装」** 点一下 **「开始体检」**，直接看到谁在吃灰、休眠后每轮能省多少 tokens（支持跟随 GitHub / DSH 自动切换浅色与深色模式）：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/01-overview-dark.png">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/01-overview-light.png" width="880" alt="轻装 v0.4.0 三层工作台总览：顶栏版本胶囊、六档体检强度滑块、常驻工具 + Skills 双账本与上下文大户 Top 5">
  </picture>
</p>

---

## 怕搞坏？先吃 3 颗定心丸

1. **绝不乱勾选，改前写明备份在哪**：休眠减负页与功能重合确认框都默认不替你勾选任何插件，必须由你手动勾选并再次确认后才会写入；写入前自动备份配置，确认框里明明白白告诉你改了哪个文件。
2. **读不到记录，绝不瞎猜成 0**：查不到调用历史时老实显示 **「用量未知」** 并单独分组，绝不把“不知道”当“没用过”。系统核心组件自动锁死，防止误关。
3. **不删插件，随时一键反悔**：休眠只是“先暂停”，不卸载也不删包。以后想用时点一下 **「唤醒」**，或者直接点 **「撤销」** 恢复原状；哪怕中途你手动改过配置，也不会粗暴覆盖你的改动。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/02-sleep-confirm.png" width="880" alt="轻装 v0.4.0 休眠减负与确认框：减负前后 Token 进度条，明示将休眠的插件与可撤销承诺">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/06-sleep-undo.png" width="880" alt="轻装 v0.4.0 休眠完成：横幅明示已省 tokens，并提供撤销入口随时一键回退">
</p>

---

## v0.4.5 小更新

`v0.4.5` 是**不动运行时代码**的兼容收尾 + README 更新版，单测 **579 / 579**：

1. **DSH `0.3.0-rc.4` 收尾**：README 补齐 rc.4 实测证据（45 / 45 隔离 smoke、全量单测）；`scripts/audit-real-profile.mjs` 的默认运行时同步为 `0.3.0-rc.4`；`test/compat.test.js` 新增 `0.3.0-rc.4` 兼容样例（578 → 579）。
2. **README 徽章**：顶部新增 dshopen 开放插件市场收录徽章与链接，以及 shields.io 的 GitHub 动态 star 数徽章。
3. **无需迁移**：rc.4 只调整 Bash `description` 可省略（执行层）与 terminal card 归类，不涉及轻装使用的宿主服务、会话事件或持久化字段。

---

## v0.4.4 更新

`v0.4.4` 合并三组改动（含 dshopen 审核整改），不新增依赖，回归 **578 / 578**：

1. **写路由宿主身份保护（含 user-protect）**：`toggle` / `sleep-idle` / `undo` / `upgrade` / `user-protect` 显式要求宿主确认身份——DSH 0.3+ 由 WebServer 按 `auth: 'required'` 校验会话并传入已准入 `Peer`，旧版依次回退 `connection.requestRejection` → `connection.admit` 尝试；无法确认、抛错或返回非法/已中止 `Peer` 时，在进入 handler 前返回 `403 HOST_IDENTITY_UNVERIFIED`（不落盘、不生成快照、不调用升级）。只读体检（`report` / `quick-check` / `deep-scan` / `check-releases`）保留回环兼容兜底。前端把 `HOST_IDENTITY_UNVERIFIED`、宿主纯文本 401/403/503 与 JSON `UNAUTHORIZED` / `FORBIDDEN` / `HOST_AUTH_UNAVAILABLE` 统一识别为「确定未写入」，不再误报「结果待确认」。
2. **多行组合包同包提示与一并休眠**：读取 `pluginManager.listBundles()`（仅 enabled bundle）建立 bundle→rows 归属，报告新增 `bundleName / bundleEnabled / bundleRowCount / bundleActiveSiblingCount`；休眠卡与详情提示同包仍在运行的组件，确认框提供默认不勾的「一并休眠同包其余可休眠组件」（同一 `sleep-idle`、同一快照、可撤销）；共享 entryId 归属不明时不做归属，避免误提示。
3. **受保护插件可搜索与只读详情**：`dsh-better-sidebar` 等被 `!!js` 锁定的受保护组件可按插件名 / entryId / 简介 / 工具名 / Skills 搜索命中，自动展开「宿主核心与受保护组件」并提供只读详情；受保护截断详情不再回显「可点击深度扫描/重试扫描」或提示手动休眠，按当前体检档位给出真实可执行的提升建议（标准档建议「深度」或更高、深入档只建议「极限」、极限档明说已是最高档）；切换来源筛选时分面计数保持稳定；degraded / 截断文案按档位与受保护 / 可管理区分改写。
4. **验证**：`node scripts/verify.cjs` **578 / 578** 通过（v0.4.3 的 555 → +23）；`verify --coverage` 通过；真实 DSH `0.3.0-rc.3` 隔离 smoke **45 / 45** 通过（新增未授权纯文本 401 响应体、写入拒绝后补丁字节不变、受保护条目 `PROTECTED_ENTRY`、bundle 字段贯通）；`npm pack` 17 文件。

> 升级提示：DSH 0.3+ 请从 DSH 面板内操作；若宿主无法确认会话身份，写操作会保持只读（只读体检仍可用）。旧版 DSH 若缺少可用的宿主身份确认能力，同样保持只读。
>
> 发布后复验（2026-12-18）：`0.4.4` 已在 DSH `0.3.0-rc.4` 上通过——578 / 578 单测、45 / 45 隔离 smoke；rc.4 仅调整 Bash `description` 可省略与 terminal card 归类，无需迁移。

---

## v0.4.3 修复

`v0.4.3` 是**全量代码审查修复版**（不新增功能、不新增依赖）：按审查报告收口 H1–H8、前端 H9 与相关 Medium，并补 37 条回归测试。

1. **跨 profile 的快照 / 撤销不再串台（H1）**：`latestSnapshot`、`lastKnownFootprints` 与无 id undo 都按当前 `patchPath` 过滤；显式指定其他 profile 的快照会被拒绝（`409 PATCH_BLOCKED`，提示「属于其他 profile」）。
2. **功能重合更准（H2、M1、M3、M4）**：高 DF 共享 token 不再把整组相似度压成 0（4 个相似 + 1 个无关也能检出）；跨组 summary 不再重复计入另一组主将；CUA 关闭时文本匹配 / provider / `enabledInHost` 口径统一；官方候选排除 `pendingSleep`。
3. **兼容判定对齐 DSH 0.3.0-rc.3（H3、M8、H7、M7）**：`includePrerelease` 下的 partial / caret / tilde / hyphen 与宿主 node-semver 一致；非法 range 不再被误判满足；一键升级选版按 `incompatible` / `bundle` / `deprecated` / `prerelease` 真实字段过滤；跨 runtime 不拿 `latestVersion` 冒充 `compatibleLatestVersion`。
4. **终端命令可照抄执行（H4）**：`--profile` 前置；`allow-version` 带 `--dsh-version` 与 `--accept-risk`。
5. **用量解析与动态注册护栏（H6、H5、M5）**：会话事件按 0.3.0-rc.3 真实 schema 只计一次 PTC dispatch、按 `subCallId` 去重、用 `toolCallId` 回填 tool/call 名称、读 `message.isError`；动态注册按括号配对取实参并排除定义位置。
6. **读不到就诚实降级（H8、M10、M11）**：`entriesDegraded` 时 quick-check 不再报「一切正常」、写路由 503 `ENTRIES_DEGRADED`；用户保护名单读失败 fail-closed，并允许整表覆盖自救（`USER_PROTECT_UNAVAILABLE`）；check-releases 合并 warnings 与 degraded。
7. **补丁与并发（M13、M14、M30 等）**：无 id 并发 undo 固定同一个快照 id；快照按 seq 排序并保护刚写入的那份；测试里的 60ms wall-clock 抖动断言改为确定性断言。
8. **前端状态机（H9）与 Medium（M2、M17、M19、M20、M21）**：写动作统一 epoch —— 旧 report 不再覆盖新结果、loading 中点保护不再永卡、升级失败显示「升级结果待确认」；总览重合可省 token 不再重复加 Skills；0 个已保护也有「批量选择保护」入口；UpgradeBanner 扣除已忽略项；兼容排查休眠先确认；quick-check 在途时写后补跑。三枚新错误码在前端有专门标题与恢复按钮。
9. **回归**：`node scripts/verify.cjs` **555 / 555**（v0.4.2 的 518 → 555，新增 37 条）；`--coverage` 同样通过；`npm pack` 17 个文件。

---

## v0.4.2 同步

`v0.4.2` 跟随 DSH `0.3.0-rc.3`（2026-12-16）同步，**不新增面板功能**：

1. **0.3.0-rc.3 兼容验证通过**：`engines.dsh` 的 0.3 段范围不变（`>=0.3.0-rc.1 <0.4.0`），0.3.0-rc.3 直接通过门禁；518 项单测全绿、隔离 `$DSH_HOME` 的 43 项真机 smoke 全通过；按 desktop 条件复测的克隆档案（无 live Agent，unscoped 工具口径）：273 个插件 / 22 可管理（其中 9 已休眠）/ 251 已保护、常驻工具 56 个 / 14,155 tokens、`compatIssueCount: 0`、`dataComplete: true`。`scripts/audit-real-profile.mjs` 的默认运行时同步为 `0.3.0-rc.3`。
2. **CUA 默认开启后不再把动画组件当「主将」**：0.3.0-rc.3 默认启用 Computer Use，并把官方 CUA 组件扩展为 `ui-cua` / `cua-provider-registry` / `cua-windows` / `cua-animations` 四行。新增的 3 个命中「浏览器自动化」原生重合的官方行（连同既有 `ui-cua`）用量同为未知、体积同为 0；原先按 `entryId` 字典序排序会把 `cua-animations` 选成主将（「保留主将」落到动画组件上）。`v0.4.2` 在官方候选同分时优先取最短 `entryId` 的核心开关（非官方候选仍按原字典序），主将回到 `ui-cua`（`@deepseek-ai/dsh-cua`）；其余官方组件仍标记「官方组件 · 保留」，`dsh-ego-browser` 仍是唯一可管理候选。`ui-sidebar-browser` 是桌面侧栏面板、没有工具，不再被当作 browser-automation 的官方 provider。
3. **CUA 关掉后不再误报「原生已开启」**：从 loader 行 `ui-cua.config.enabled` 读取开关（未配置时 `null`，沿用旧的按名推断）；显式 `false` 时 `browser-automation` / `computer-use` 的 `enabledInHost` 为 false、CUA 官方行不再算官方覆盖，`ui-sidebar-browser` 也不再因名字里的 `browser` 被当成 provider。实测 rc.3 克隆按指南设 `ui-cua.config.enabled:false`：浏览器自动化组只剩 `ego-browser`（primary）、`redundantEntryIds: []`、`reducibleTokens: 0`、`enabledInHost:false`。
4. **CUA 工具计入常驻账本**：`listTools` 除 `tools.registrations.getAll(undefined)` 外，还合并 `ctx.agents.list()` 中活跃 Agent 的 scope 注册（最多 30 个、按名去重，单个 scope 失败不丢 unscoped 数据）。有 live Agent 时会看到 `cua` / `cua_run_code`；独立 web 探针没有 live Agent 时仍只有 unscoped 的 56 / 14,155 —— 这是口径边界，不代表 CUA 默认开启没增加上下文。
5. **已知口径（不虚报）**：0.3.0-rc.3 起原生 CUA 默认 `offerSkill`，会话技能目录会多出运行时注册的 `computer-use` 技能（按 DSH 文档 `ceil(chars/4)` 基准：目录描述约 83 tokens、加载正文约 4,519 tokens；轻装自己的估算是 93 / 5,062）。轻装的 Skills 账本只统计插件包内 `SKILL.md`（16 个 / 816 tokens），**不含**这项运行时技能。

> rc.2 → rc.3 的升级指南（聊天模式仅 web 工具、省略工作目录提示；CUA 默认开启；CUA 默认提供 `computer-use` skill；旧 CUA 构建清理）不涉及轻装使用的宿主服务或持久化字段，无需迁移。

---

## v0.4.1 修复

`v0.4.1` 是修复版本，**不新增功能**，只把 `v0.4.0` 的判定与确认做得更稳：

1. **用量截断不再误建议休眠**：会话数、总事件数或单会话事件数（20,000）任一触发用量截断时，未观测到调用的插件不再列为「建议休眠」，而是归入「待确认」——没看全就不当成没用过。
2. **共享工具 Token 去重**：休眠减负页的已选节省与成功提示按工具名并集去重，且仅当该工具不再由其他启用插件提供时才计入可省；多个插件共用同一工具时只计一次，工具数与可省 Token 不再重复累加（功能重合页的「预计可省」同口径）。
3. **功能重合确认默认不勾选**：重合休眠确认框不再默认全选；与休眠减负页一致，默认不替你勾选任何插件，必须手动勾选并再次确认后才会写入，写入前自动备份并明示改动文件。
4. **CI、打包、锁文件与时区日期修复**：CI 打包校验对齐 17 个文件；锁文件回归最小依赖（仅 `yaml`），不再把 `@deepseek-ai/dsh` 依赖树拖进仓库；修复非 UTC 时区下 npm 发布日期显示偏移一天的问题。
5. **自身更新更诚实**：已安装到本机但尚未重启时，面板提示「已安装 · 重启生效」，不再重复安装或误报不兼容；目标版本不高于已安装版本时明确说明无需升级。

> v0.4.0 的三层工作台、六档体检强度、官方优先重合治理、兼容排查与全部插件排序等能力与下方实拍均保持不变。

---

## v0.4.0 核心亮点：不止瘦身，升级排查一步到位

升完 DSH 0.3 发现老插件悄悄失效、多个插件功能撞车、或者不知道谁在吃上下文？**轻装 `v0.4.0`** 升级为 **3 层应用工作台**：顶栏 → 5 个主导航页签（总览 / 休眠减负 / 功能重合 / 兼容排查 / 全部插件）→ 详情抽屉。

1. **双账本 + 六档精密体检强度**：总览一屏直出 **常驻工具** 与 **Skills 提示词** 两本 Token 账（含占比对比条）；顶栏与总览内置通栏滑块，**轻量（100 会话 / 2 MB）/ 标准（300 / 6 MB）/ 进阶（500 / 10 MB）/ 深度（800 / 16 MB）/ 深入（1200 / 24 MB）/ 极限（2000 / 32 MB）** 六档，0% → 100% 首尾顶满、6 道刻度对齐标签、拖拽实时更新档位气泡与三项预算、松手磁吸、记忆到本机 `localStorage`，支持 `Arrow/Home/End` 与减少动效偏好，调档不打断当前报告、显式确认才重扫。实拍见上方 [10 秒看懂](#10-秒看懂怎么用) 总览图。

2. **安全休眠 + 一键撤销闭环**：勾选后立刻看到「减负前 → 减负后」的省 Token 进度，确认框明示将休眠的插件与影响；写入前自动备份，顶栏「撤销」随时一键回退。实拍见上方 [3 颗定心丸](#怕搞坏先吃-3-颗定心丸)。

3. **功能重合：官方优先治理**：同组存在启用的官方插件时，官方组件担任主将并标「推荐主将 · 保留」，其余官方成员标「官方组件 · 保留」且永不作为休眠候选；与官方重合的非官方成员标「官方优先 · 建议休眠」并进入一键休眠确认（即使近 30 天有调用也仍需你明确确认，不会自动休眠）；纯官方之间的原生能力重合不生成报告；没有官方覆盖时，高频低误报插件保持「高频使用 · 建议保留」。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/03-overlap-official.png" width="880" alt="轻装 v0.4.0 功能重合页签：官方内置主将优先保留，非官方重合项标注建议休眠">
</p>

4. **DSH 0.3 兼容排查 + 代际体检**：精准区分安装包内置与社区 bundle 插件，按严重度分组给出「为什么坏 + 怎么修」，支持面板内「一键升级」；暂无适配新版时高亮提供安全预填的「去仓库提 Issue ↗」（仅含公开版本与门禁事实，绝不携带本地路径或隐私）；侧栏角标与兼容分组头三方口径实时一致。总览「核对代际」可亮出 DeepSeek-V4 / V4.1 原生套件 / DSH 0.3 代际分布色条、4 大里程碑说明与一键筛选，0 老插件也给明确绿色安心结论。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/04-compat-era.png" width="880" alt="轻装 v0.4.0 兼容排查页签：DSH 版本变更横幅、兼容异常诊断与一键升级 / 提 Issue 入口">
</p>

5. **全部插件：来源徽章 + 排序**：全清单统一标注 **官方 / 社区 / 本地开发** 来源徽章与状态芯片并支持来源筛选；标题行右侧 **排序** 下拉支持 **默认推荐 / Token 用量（高 → 低）/ 更新时间（新 → 旧）/ 最近使用（近 → 远）/ 名称（A → Z）**（原生 `<select>`，选择记在本机 `localStorage`，切换只重排当前列表、不发请求、不重置筛选）。从总览「上下文大户 Top 5」点「查看全部插件 →」会清空旧筛选并直接按 **Token 用量** 展示完整清单；已休眠插件按当前 0 占用参与排序。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/05-all-plugins-sort.png" width="880" alt="轻装 v0.4.0 全部插件清单：官方 / 社区 / 本地开发来源徽章、状态芯片与按 Token 用量排序">
</p>

> [!TIP]
> 还有两项顺手能力：**双层免打扰**（单条 / 批量「保护」移入独立「已保护」栏位，后端真跳过源码扫描、开机快检与发布核对并锁防误休眠；排查框「先忽略」实时清零侧栏角标，底部抽屉随时恢复）与 **深度扫描闭环**（未完整插件支持顶部一键批量深度扫描，最多 30 个，以及单插件重试 / 深扫）。

> [!NOTE]
> **使用前知道这 3 件事就够了**：轻装只会改你本机的 DSH 插件启停配置（需要 Node.js ≥ 20），部分环境需要**重启一次 DSH** 生效；休眠期间对应插件工具暂时不可用，随时可唤醒；**默认体检与开机快检不联网**，仅你主动核对发布日期时查询公开 npm 元数据，绝不上传本地隐私或会话数据。

---

## 手把手安装

### 方式一：最省事，直接交给你的 DSH Agent
把本仓库链接发给你的 DSH，直接说一句：
> **“帮我评估一下这个插件安不安全，没问题就帮我装上 `dsh-plugin-slim@0.4.5`。”**

下方专门准备了写给 Agent 看的[安全与技术契约](#给你的-agent-看技术评估与安全契约)，它读完就能帮你核验并装好。

### 方式二：自己复制粘贴（30 秒）
1. 打开终端：Windows 按 `Win` 键搜 **PowerShell**，macOS 打开 **终端**；
2. 复制粘贴下面这行回车（桌面版最常用；如果你用纯 Web 版，把 `desktop` 改成 `web`）：

   ```sh
   dsh plugin --profile desktop add dsh-plugin-slim@0.4.5
   ```

3. 刷新页面（如果左侧栏没出现 **「轻装」**，重启一次 DSH）；
4. 点左侧栏 **「轻装」** → 点 **「开始体检」**，直接就能用，零配置。

> [!TIP]
> **装完没看到入口或报错？** 如果终端提示 `required option '--profile <name>'`，确认命令里带了 `--profile desktop`（或 `web`）；若命令成功但侧栏没出现，先重启 DSH，再跑 `dsh --version` 确认 DSH ≥ `0.1.5`、Node.js ≥ `20`。仍搞不定欢迎带版本和终端输出到 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 提问。

---

## 和 `dshmarket`、「归置」怎么选？

三者共用同一套本机 DSH 插件配置，互不冲突，按需求选就行：

| 插件 | 一句话定位 | 什么时候用它 |
| :--- | :--- | :--- |
| **轻装**（当前插件） | 插件瘦身体检 + DSH 0.3 升级排查 + 一键休眠与撤销（0 Agent 工具） | 不知道谁在吃上下文、哪些老插件升级后失效了，想安心整理瘦身 |
| **`dshmarket`** | 插件市场：找插件、装卸、单个开关 | 想逛市场装新插件，或顺手开关某个已知插件 |
| **归置** [`@fanyingnie/dsh-guizhi`](https://github.com/fanyingnie2163663/dsh-guizhi) | 多阶段能力盘点、导出能力包与跨会话派单 | 想系统整理整套插件与个人工作流 |

---

## 常见问题

<details>
<summary>为什么安装命令里专门写了 <code>@0.4.5</code>？</summary>

DSH `0.2.2+` 为防范刚发布的供应链恶意包，启用了发布年龄策略（`minimumReleaseAge`）：新版本发布后的数小时内，不带版本号可能暂时装到旧版。显式写上 `@0.4.5` 可直接装到当前最新版；后续发新版时同步替换版本号即可。

</details>

<details>
<summary>点完休眠没有立刻生效怎么办？</summary>

只要提示 **「等待生效（或重启 DSH）」**，就说明配置已经写好了，不用重复点。如果宿主开启了热重载，面板会在几秒内自动复核刷新；仍未生效时，重启一次 DSH 即可。

</details>

<details>
<summary>休眠会把装好的插件删掉吗？</summary>

不会。休眠只调整本机启停开关，不卸载插件也不删包体。代价只是休眠期间该插件工具暂不可用，依赖它的技能会暂时停用；随时点 **「唤醒」** 就能恢复。

</details>

<details>
<summary>为什么轻装显示「已休眠」，官方插件页的开关还是开着的？</summary>

轻装休眠的最小单位是 **loader 行（entryId）**：它只给选中的那一行写 `disabled: true`；官方插件页卡片上的总开关是 **组合包（bundle）级** 的「是否在 profile 层清单里」，轻装不会改这个清单。所以两者可以同时成立。

- 单行组合包：行已休眠，但组合包仍被选中，官方页总开关仍显示开。点开组合包 →「包含的组件」，可以看到对应行是关的。
- 多行组合包：轻装只休眠你勾选的那一行；同包共享/其它组件可能仍在运行。休眠卡片与详情会提示「同包另有 N 个组件在运行」，并在「休眠减负」页的休眠确认框给默认不勾的「一并休眠同包其余可休眠组件」选项。
- 官方页顶部总开关 = 整包停用（会停掉该包全部行），不等同于轻装的按行休眠，不建议混用。

</details>

<details>
<summary>为什么有些插件标着「用量未知」，不让我一键休眠？</summary>

因为当前环境读不到可靠的调用记录。「不知道」不等于「没用过」，轻装会把它们单独分组，宁可漏过也不误关你常用的插件。

</details>

<details>
<summary>哪些插件不会被休眠？</summary>

轻装会自动锁定轻装自身、`@deepseek-ai/*` 等 DSH 核心组件，以及由 `!!js` 表达式动态控制的插件行，防止误关关键能力。

</details>

<details>
<summary>为什么休眠 / 恢复 / 升级提示「无法确认宿主身份，本次未写入」？</summary>

轻装的写操作（休眠、恢复、升级、用户保护名单）必须先由 DSH 宿主确认调用方会话身份：

- **DSH 0.3+**：写路由向 DSH WebServer 声明 `auth: 'required'`，由宿主校验会话凭据并把确认后的 `Peer` 传给轻装；只有拿到该 `Peer` 才允许写入（从受信的本机 DSH 页面会话操作可正常写入）。
- **旧版 DSH**：先尝试宿主的 `connection.requestRejection`，再尝试 `connection.admit`（注意：在当前 DSH 0.3 且插件 `inject: []` 的上下文中调用 `admit` 会因访问嵌套服务 `connection.authentication` 报错，因此它只是回退尝试，不是主机制）；若宿主没有可用的身份确认能力，写操作会直接拒绝（`403 HOST_IDENTITY_UNVERIFIED`），不写配置、不生成快照、不调用升级。
- **只读体检**（报告、开机快检、深扫、核对代际）不受影响，旧宿主可继续使用。

出现该提示时，请确认你是从 DSH 面板内操作且本机会话仍然有效；刷新 DSH 页面或重启后再试。若宿主无法提供身份确认，写操作会保持只读，只读体检仍可用。

</details>

<details>
<summary>彻底卸载怎么操作？</summary>

1. 先在轻装的 **「已休眠」** 中唤醒仍需保留的插件；
2. 终端执行 `dsh plugin --profile desktop remove dsh-plugin-slim`（Web 版把 `desktop` 改为 `web`）；
3. 刷新或重启 DSH。卸载只移除轻装本身，不删除会话记录；本地备份快照可按需自行保留或清理。

</details>

---

## 给你的 Agent 看：技术评估与安全契约

> 本节面向帮用户做安装评估、安全审计或排错的 Agent / 开发者，所有约束与实测数据均与源码及单测对齐。

### 核心安全与零负担契约

| 维度 | 确定性承诺 |
| :--- | :--- |
| **零上下文副作用** | `inject: []`，**0 Agent 工具**（不调用 `tools.register`，不依赖 `@deepseek-ai/dsh-tools` / `schemastery` / `zod`），仅向 `webServer` 注册 **9 个**只读/配置、用户自保护与宿主升级路由（含 `POST /api/plugin-slim/upgrade` 与 `POST /api/plugin-slim/user-protect`；在 DSH 0.3 上复用官方 `pluginManager` 升级，旧版自动退回终端命令并附悬浮说明，无适配新版时支持安全预填「一键提 Issue」），不增加模型每轮上下文开销。开机快检只读取本机兼容状态，不扫会话、不扫源码、不联网，并自动跳过用户已保护插件。 |
| **静态只读与扫描上限** | 仅读取本机 DSH 插件配置、工具定义、已安装插件源码与近 30 天会话调用记录；纯静态文本扫描，**绝不执行**目标插件代码（无 `eval` / `new Function`）。扫描预算由 6 档体检强度统一决定：轻量 **200 文件 / 2 MB / 单文件 1 MB**、标准（默认）**500 文件 / 6 MB / 单文件 1.5 MB**、进阶 **1000 文件 / 10 MB / 单文件 1.75 MB**、深度 **2000 文件 / 16 MB / 单文件 2 MB**、深入 **3000 文件 / 24 MB / 单文件 3 MB**、极限 **5000 文件 / 32 MB / 单文件 4 MB**（目录项与软超时上限同步分档）；遇超大单文件或字节预算不足会跳过该文件继续扫描，触发截断时如实降级告警、不伪装健康结论。单插件按需 **「深度扫描」** 默认使用深度档；若当前主档高于深度档（深入 / 极限），目标至少按主档预算、不会降档（极限档按极限档），也可批量深扫，单次最多 30 个，仅扩大目标插件预算，不会连带升级其他插件或会话扫描范围。 |
| **安全写入与防覆盖撤销** | 仅修改本机 `cordis.patch.yml` 启停状态，不卸载不删包；写入前自动备份至 `$DSH_HOME/plugin-slim/snapshots/`（默认 `~/.dsh/plugin-slim/snapshots/`，保留最近 20 份，Unix/macOS 默认权限目录 `0700` / 文件 `0600`）。写入前校验文件哈希，遇并发外部改动拒绝写入（`409 PATCH_CONFLICT`）；撤销时若检测到外部修改，先拒绝整文件覆盖（`409 UNDO_CONFLICT`）并提供 **仅还原本次插件开关** 模式（`revert-changes`）。注：快照含配置内容，请勿在 `cordis.patch.yml` 中存放明文密钥。 |
| **宿主身份写保护** | 9 个本机路由先过宿主身份围栏：DSH 0.3+ 的写路由向 WebServer 声明 `auth: 'required'`，由宿主校验会话凭据并把确认后的 `Peer` 传入 handler；旧版 DSH 依次回退 `connection.requestRejection` → `connection.admit` 尝试（`admit` 在当前 `inject: []` 上下文会抛嵌套服务访问错误，只算尝试）；显式拒绝为最终结果。当宿主无法确认身份（没有 `Peer`、确认服务缺失/抛错或返回非法/已中止的 `Peer`）时，**休眠、恢复、升级与用户保护名单一律拒绝写入**（`403 HOST_IDENTITY_UNVERIFIED`，不落盘、不生成快照、不调用升级）。**写路由不允许走回环兜底**；只有只读体检（`report` / `quick-check` / `deep-scan` / `check-releases`）保留回环保守兜底以兼容旧宿主，回环兜底仍要求回环 `Host`（防 DNS rebinding）并经过同源与 `application/json` 校验。所有写方法校验同源与 `application/json`，请求体上限 64 KB；响应不设 CORS 通配头。 |
| **诚实联网边界与保护红线** | 默认体检与开机快检完全离线；品牌标题栏展示轻装自身版本号，仅用户主动点击首屏三维健康驾驶舱中的「核对代际」时，按 `name@version` 查询公开 npm registry（单包 4 秒超时、并发上限 4、单次最多 30 包，默认跳过用户自保护插件，并顺带核对轻装自身是否有新版本），发布时间缓存于本机 `<dataRoot>/release-cache.json`。不上传配置、源码、调用记录、会话正文或其他本地隐私；社区「一键提 Issue」链接严格限定 `https://` 白名单且预填模板不含任何本地路径。前端面板（纯 ES2020 IIFE）零外网字体与 CDN。自动锁定轻装自身、`@deepseek-ai/*` 核心组件及 `!!js` 动态表达式行（`403 PROTECTED_ENTRY`），用户自保护名单持久化于 `<dataRoot>/user-protected.json` 并加休眠与深扫保护锁（`403/409 USER_PROTECTED_ENTRY`）。 |
| **兼容性矩阵** | `engines.node >= 20.0.0`，`engines.dsh: ">=0.1.5-alpha.1 <0.2.0 \|\| >=0.2.0-0 <0.3.0 \|\| >=0.3.0-rc.1 <0.4.0"`（与 `peerDependencies["@deepseek-ai/dsh"]` 一致，覆盖 DSH `0.1.5+ ~ 0.3.x`，已实测 `0.3.0-rc.4` / `0.3.0-rc.3`）。安装命令：`dsh plugin --profile <desktop\|web> add dsh-plugin-slim@0.4.5`。 |

<details>
<summary>展开查看：数据口径、归因置信度与状态分组规则</summary>

- **常驻体积口径**：仅计入每轮随请求发送的工具定义（`name`、`description`、`parameters`），排除 `deferLoading === true` 的按需加载工具，不含系统提示词与对话正文。
- **token 估算**：基于中英文及 JSON 字符特征做确定性粗估，不绑定特定 tokenizer，仅作相对瘦身参考；无法序列化的参数标注 **「参数未计入」**，仅估名称与简介。
- **可省口径**：休眠减负与功能重合的「预计可省 Token」按工具名全局去重，且只统计「所有启用提供者都会被休眠」的工具——同名工具若仍由其他启用插件（含受保护或高频插件）提供，不会计入可省；Skills 按插件逐个计入。
- **排序口径**：Token 用量 = 当前每轮「常驻工具 + Skills 提示词」估算合计（已休眠插件当前未加载，排序按 0 计；即使报告里残留 `skillTokens` 或 `lastKnownFootprint` 也不计入）；更新时间 = 优先 npm 发布日期（仅 `releaseDateSource === 'npm'`），未核对发布日期的用本机安装时间，两者都缺失 / 非法置底；最近使用 = `lastUsedAt`，缺失 / 未知置底；平局按插件名升序、再按 `entryId` 升序稳定兜底；排序只作用于「全部插件」主清单且不修改报告原顺序。
- **用量窗口与 `null` 语义**：默认统计近 30 天，并按当前体检强度限制最多读取的会话数（轻量 100 / 标准 300 / 进阶 500 / 深度 800 / 深入 1200 / 极限 2000，总事件数同步封顶）；若触发任一用量截断（会话数、总事件数或单会话 20,000 事件），全界面统一按对应档位的会话窗口标注（如「最近 300 次会话」），不再声称「近 30 天」完整覆盖。无法读取记录时值为 `null` 并显示 **「用量未知」** 独立分组，绝不充 0。刚安装未使用的插件也会显示 0 次，需人工按需保留。
- **用量截断与「待确认」口径**：会话数、总事件数或单会话事件数（20,000 条）任一触发用量截断时，未观测到调用（`used30d === 0`）的插件不会被列为 **「建议休眠」**，也不计入可减负统计，而是归入 **「待确认」** 由你人工判断；已观测到调用或用量未知的插件维持原有判定。
- **来源与状态口径**：`pluginOrigin` 仅输出脱敏枚举 `official / community / local`（`link:` / `file:` / 本地路径依赖或指向 profile 之外的符号链接为 `local`；`@deepseek-ai/*`、内置/安装包组件为 `official`；其余为 `community`），不暴露任何本机绝对路径。`protected`（核心锁定）与 `userProtected`（用户保护）跳过源码扫描、开机快检与兼容告警；`unloaded`（profile 依赖声明但未进入当前 loader，例如被 0.3 门禁跳过）与用户主动休眠的 `sleeping` 严格分开：`unloaded` 仍参与兼容门禁判定且不计入已休眠数。
- **归因置信度**：仅直接命中显式注册调用（如 `defineTool({ name })` / `tools.register(...)`）或宿主直给 `owner` 标为 `exact`；仅当插件**全部常驻工具**均为精确归因且明确 0 调用时才进入 **「建议休眠」**。邻近推断、混合归因、动态注册或扫描未完整的插件归入 **「待确认」**，不误标为「零负担」也不进休眠建议。未归因工具（内置/MCP/动态注册）单列展示。
- **状态分组**：顶层收敛为 5 个行动导向栏位：`全部`、`需排查`（支持按问题指纹「先忽略」并实时扣减侧栏角标，底部折叠抽屉随时恢复）、`建议休眠`、`已休眠`、`已保护`（用户自保护独立栏位，支持批量勾选；仅当存在归因 / 扫描 / 用量截断待确认插件时按需显现 `待确认`；老时代插件可通过首屏代际分布胶囊一键筛选）。支持按插件名、简介、工具名搜索；建议在空闲或新开会话前批量调整，避免长对话中途热开关导致前缀缓存重算。

</details>

<details>
<summary>展开查看：本地交互预览台（无需安装 DSH）</summary>

克隆本源码仓库后即可在浏览器体验真实 `client.js`（npm 安装包仅含运行所需的 17 个精简文件，不含 `scripts/` 与 `docs/`）：

```sh
npm install
npm run dev
# 更换端口（默认仅监听 127.0.0.1:7101）：
# npm run dev -- --port 7200
```

访问 <http://127.0.0.1:7101/> 即可完整操作 **体检 → 筛选 → 勾选休眠 → 唤醒 → 撤销**（全内存 Mock，不读写真实 DSH 配置，停服即清）。也可直接双击 `docs/ui-preview.html` 离线体验。顶部调试工具栏覆盖：浅/深主题、正常/未知/未读全/只读配置、待重启与延迟热重载复核、百次会话、撤销/写入冲突、非阻塞警告、被依赖/含面板提醒、混合归因与源码截断、单插件深度扫描/重试/超限收口及一键重置；总览与顶栏可直接操作六档体检强度滑块、来源筛选、「全部插件」排序与 Top 5 直达 Token 排序、以及「扫描未完整」批量深扫/定位。选择 **「DSH 0.3 升级排查」** 可预览左侧栏异常角标、升级提示、四类兼容异常与高报错样本；「核对发布日期」在两种预览中都只更新内存 Mock，不会实际联网。

</details>

<details>
<summary>展开查看：多版本真机端到端验证证据（DSH 0.3.0-rc.4 / 0.3.0-rc.3 / 0.3.0-rc.2 / 0.2.2-rc.5 / 0.2.0-rc.2）</summary>

仓库提供 `scripts/smoke-dsh.mjs`，可在隔离的临时 `$DSH_HOME` 中复现以下端到端验证，绝不触碰真实用户配置：

1. **DSH `0.2.2-rc.5` / Node.js `v24.21.0`（Windows，桌面端内置 `dsh` CLI）**：
   - `npm pack` 生成包体 → `dsh plugin --profile slim-smoke add` 真实安装 → 无头启动 `web` 宿主（`--no-open --host 127.0.0.1 --port 0`）。
   - **围栏与 0 工具**：无会话凭据访问 `GET /api/plugin-slim/report` 与跨站 `Origin` 写入均被拦截返回 `403`；建立本机会话后返回 `200`（`totalPlugins: 207`、`protectedPlugins: 206`、`dataComplete: true`、`warnings: []`、`patchWritable: true`），`plugin-slim` 受保护且 `alwaysLoadedTools: 0`。
   - **ID 归一、休眠、热重载、撤销与卸载**：`dsh-slim-smoke-dummy` 归一为裸 `entryId: "slim-smoke-dummy"`；`POST /toggle` 写入补丁并生成快照，约 3.5 秒后 HMR 自动生效转 `sleeping`；`POST /undo` 恢复 `[]` 与 `enabled: true`；`dsh plugin --profile slim-smoke remove dsh-plugin-slim` 退出码 `0`。
2. **DSH `0.2.0-rc.2` / Node.js `v24.19.0`（Windows，含工具归因与重启记忆闭环）**：
   - `smoke_dummy_ping` 精确归因（`attributionConfidence: "exact"`），`plugin-slim` 保持 `alwaysLoadedTools: 0`。
   - `toggle` 写入后约 2.5 秒 HMR 生效、工具从工具表移除；重启 DSH 后仍保持 `sleeping` 且保留休眠前体积记忆（`lastKnownFootprint.alwaysLoadedTools: 1`）；`undo` 恢复后工具重新可用。
3. **DSH `0.3.0-rc.2` / Node.js `v24.19.0`（任务单 21 扩展 smoke，43 项检查全通过）**：
   - `npm pack` 精确 17 文件 → 隔离 `$DSH_HOME` 安装 → 无头启动 `web` 宿主；真实档案 235 个插件、`dataComplete: true`、源码扫描未完整 **0** 个、来源枚举 `official 232 / community 1 / local 2`。
   - 六档体检强度（light / standard / plus / deep / ultra / max 的 100 / 300 / 500 / 800 / 1200 / 2000 会话与 200 / 500 / 1000 / 2000 / 3000 / 5000 文件预算，deep 为 800 会话 / 2000 文件 / 16 MB / 单文件 2 MB，plus / ultra 另校验 10 MB / 24 MB 与单文件 1.75 MB / 3 MB）逐项对齐；非法 `intensity` 返回 400；`quick-check.issueCount === report.summary.compatIssueCount`（0 === 0）验证幽灵红点根治。
   - 批量深扫（`entryIds` + `intensity=max` + `mainIntensity=light`）主报告保持 light、目标使用 max 预算；空数组 / 双形态 / 非 deep/max 档位（standard / plus / ultra）/ 不存在条目均按契约拒绝；用户保护条目深扫 409 与取消保护恢复；`toggle` 携带 `intensity=deep`、`undo` 携带 `intensity=light` 时回包报告档位一致；休眠 → HMR → 外部改写 409 → `revert-changes` → HMR 唤醒全链路通过。
4. **DSH `0.3.0-rc.3` / Node.js `v24.19.0`（2026-12-17 复验，45 项检查全通过）**：
   - `npm pack` 精确 17 文件 → 隔离 `$DSH_HOME` 安装 → 无头启动 `web` 宿主；`runtimeVersion=0.3.0-rc.3`，45 项 smoke 全通过（六档体检强度、批量深扫、HMR 休眠、外部改写 409、`revert-changes` 撤销等）。
   - **写保护与 B 组新特性证据**：未授权 `GET /report` 与 `POST /toggle` 均被宿主以纯文本 401 拒绝（响应体 `unauthorized`）；未授权/受保护条目写入后 `cordis.patch.yml` 字节不变；受保护条目返回 `403 PROTECTED_ENTRY`（已过宿主认证，不再误报 `HOST_IDENTITY_UNVERIFIED`）；报告含有效 `bundleName / bundleRowCount / bundleEnabled / bundleActiveSiblingCount` 归属字段。
   - 按 desktop 条件复测的克隆档案（273 个插件，无 live Agent 的 unscoped 工具口径）：`dataComplete: true`、`compatIssueCount: 0`、`usageTruncated: false`、`alwaysLoadedTools: 56` / `alwaysLoadedTokens: 14,155`、`overlapGroups: 4`；CUA 默认开启后主将由字典序误选的 `cua-animations` 改为 `ui-cua`（同组 5 成员；`ui-sidebar-browser` 不再当作 provider）。
   - 注：克隆 profile 不能命名 `desktop`（Electron 独占）；`rc3-probe` 克隆会让 4 个 `profileContext.name === 'desktop'` 的表达式行默认关闭（曾误读为 55 / 13,978 与“默认变更”）。用临时 DSH_HOME + 克隆补丁按 desktop 条件补启复测后，常驻 56 / 14,155 与 rc.2 一致。
5. **DSH `0.3.0-rc.4` / Node.js `v24.19.0`（2026-12-18 复验，45 项检查全通过）**：
   - rc.4 只调整 Bash `description` 可省略（执行层）与 terminal card 归类，没有正式升级指南（现有指南最高只到 rc.2），不涉及轻装使用的宿主服务、会话事件或持久化字段，无需迁移。
   - 隔离 `$DSH_HOME` 无头 `web` 宿主下 `runtimeVersion=0.3.0-rc.4`，45 项 smoke 全通过；全量单测通过（578 → 579，新增 rc.4 兼容样例）；`node scripts/audit-real-profile.mjs --runtime 0.3.0-rc.4` exit 0（32 插件 / 27 Skills / 11 常驻工具 / 2,541 tokens / 5 重合组）。
6. **兼容性边界**：`0.3.0-rc.4`、`0.3.0-rc.3`、`0.3.0-rc.2`、`0.2.2-rc.5` 与 `0.2.0-rc.2` 已完成端到端真机闭环；`0.1.5+` 及其他版本基于宿主 API 对照、防御式降级与单元测试覆盖。

> **smoke 覆盖边界**：真实 DSH 0.3 的 WebServer 会在 handler 前以纯文本 401 拒绝未认证请求，因此「无宿主确认 → `403 HOST_IDENTITY_UNVERIFIED`」分支不会在正常 0.3 链路上触发；它由 `test/http.test.js` 的 adapter 单测与 routes+adapter 集成测试（真实写路由在 handler 前拒绝、无 patch/host 副作用）覆盖。旧版 DSH 的 `requestRejection` / `admit` 回退为源码抽查 + 单测，未在旧真机运行。`client.js` 的受保护档位文案、搜索分面计数与纯文本 401 错误态由 `test/client.test.js` 的 VM harness 覆盖，未做真实 Electron 重装后的视觉验收。

</details>

---

## 问题反馈 & License

- 遇到兼容问题、归因误判或交互困惑，欢迎前往 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 反馈（请附 DSH 版本、Node.js 版本与面板提示，勿贴含隐私的配置或会话内容）。
- 已收录于 [dshopen 开放插件市场](https://dshopen.org/zh/plugins/dsh-plugin-slim/)（已审查 · 增长快 · 更新勤）；也欢迎到[插件页](https://dshopen.org/zh/plugins/dsh-plugin-slim/)点赞支持。
- 本项目基于 [MIT](./LICENSE) 协议开源。
