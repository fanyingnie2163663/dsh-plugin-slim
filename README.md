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
  <img src="https://img.shields.io/badge/DSH-0.1.5%2B%20~%200.4.x-287854" alt="DSH 0.1.5+ ~ 0.4.x">
  <img src="https://img.shields.io/badge/Agent%20tools-0-287854" alt="0 Agent tools">
  <a href="https://dshopen.org/zh/plugins/dsh-plugin-slim/"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.polang.workers.dev%2Fbadge%2Fdsh-plugin-slim.json" alt="dshopen 开放插件市场 · 已收录"></a>
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim"><img src="https://img.shields.io/github/stars/fanyingnie2163663/dsh-plugin-slim?style=flat&color=287854" alt="GitHub stars"></a>
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim/issues"><img src="https://img.shields.io/github/issues/fanyingnie2163663/dsh-plugin-slim?style=flat&color=287854&label=issues" alt="GitHub issues"></a>
</p>

<p align="center">
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/star-badge.svg" width="284" height="42" alt="求个 Star · 喜欢轻装？欢迎点亮">
  </a>
</p>

<p align="center">
  已收录于 <a href="https://dshopen.org/zh/plugins/dsh-plugin-slim/">dshopen 开放插件市场</a>（已审查 · 增长快 · 更新勤）
</p>

<p align="center">
  <a href="#10-秒看懂怎么用">10 秒看懂</a> ·
  <a href="#怕搞坏先吃-3-颗定心丸">3 颗定心丸</a> ·
  <a href="#v060-新特性dsh-04-适配查重升级与热重载防卡死">v0.6.0 新特性</a> ·
  <a href="#v050-新特性双插件合体工作台">双插件合体</a> ·
  <a href="#核心能力不止瘦身升级排查一步到位">核心能力</a> ·
  <a href="#手把手安装">手把手安装</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#历史版本更新">历史版本更新</a> ·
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

## v0.6.0 新特性：DSH 0.4 适配、查重升级与热重载防卡死

1. **完整适配 DSH `0.4.x` 与动态版本文案**：兼容范围扩展至 `>=0.4.0-0 <0.5.0`（同步放行 `0.4.0-rc.1` 与即将发布的 `0.4.0` 正式版），全面清理前端、兼容诊断与快速自检中写死的 `DSH 0.3` / `0.3 正式版` 文案，自动按当前宿主版本动态显示（如 `0.4 正式版风险`、`已适配 DSH 0.4`），同时向后兼容 `0.2.x` / `0.3.x`。
2. **查重引擎跟进 DSH 0.4 原生能力**：
   - 文档解析域（`document-parse`）补认 DSH 0.4 默认内置的 `tool-document` / `office-kit` / `skill-office` 为官方主将（严格排除侧边栏只读预览 `ui-sidebar-documentpreview`）；
   - 新增「定时任务与日程提醒（`scheduled-tasks`）」原生能力域，覆盖 DSH 0.4 转正内置的 `schedule` / `tool-schedule`，配严格负向排除词防误杀；
   - 语音（ASR/TTS）与 Git（Forge/Worktree）官方可选包仅在用户主动开启时识别为主将，默认关闭绝不误报，多官方包同开亦不内部互搏。
3. **休眠/热重载期间全页锁定透明化与 8 秒逃生口**：按前明确预告写入配置与热重载锁定数秒；写入期间顶部吸顶区常驻操作状态条（实时说明锁定原因与等待秒数），卡片操作行就地附紧凑提示，所有受锁按钮悬停可见精准原因；等待满 **8 秒**自动出现 **「停止等待并核对状态」** 逃生按钮，中止等待、释放锁定并重新拉取真实状态，旧请求晚归经编号隔离绝不误解锁新操作；补齐写结果未明横幅中的「重新体检」按钮。

---

## v0.5.0 新特性：双插件合体工作台

`v0.5.0` 把「插件」与「技能」两侧的瘦身合进同一个工作台：轻装声明 `plugin-slim.tabs` 子槽位，只要同时装了 **轻装 · 技能（[`dsh-skill-slim`](https://github.com/fanyingnie2163663/dsh-skill-slim)）**，两侧栏就会自动合并为 **唯一的「轻装」入口**，不再各占一个侧栏图标。

1. **与「轻装 · 技能」自动合体**：同时安装两款插件即自动合并为侧栏唯一的「轻装」入口，顶部提供精致的家族切换器（**支持点击与拖拽切换**）；单排顶栏动作接力，「仅体检当前页 / 联合体检」双模式扫描任你选；写操作静默联动刷新（插件侧写完，技能页自动跟上）；在技能页点「去插件管理停用」可 **一键跨 Tab 精准定位** 到插件详情抽屉。

2. **单装态清爽推荐 + 宽兼容一键安装**：没装 `dsh-skill-slim` 时依旧保持单装体验，**没有多余占位 Tab**；仅在总览顶部提供一条单行暮山兰紫轻横幅，并在首屏与双账本下方保留完整推荐卡——宿主支持官方 `pluginManager.installBundle` 时可经**内联确认后一键安装 `dsh-skill-slim`** 并热合体（后端写死单包白名单、绝不接受任意包名）；旧版或不兼容宿主自动退回「复制安装命令」并附脱敏 **「一键提 Issue ↗」** 反馈入口；两处共享同一个「不再提示」持久化开关（后续升级绝不重弹），页脚「显示技能推荐」随时恢复，**一旦合体自动彻底消失**。

3. **热插拔与兼容**：不依赖安装顺序；在线卸载其中一款也能自动回退单装，不白屏、不留残影。完整兼容 DSH `0.1.5+` / `0.2.x` / `0.3.x` / `0.4.x`，已在 `0.3.0-rc.4` / `0.3.0-rc.5` 上跑通隔离双装 5 矩阵冒烟，并在 `0.4.0-rc.1` 上通过 45 项端到端隔离冒烟。

---

## 核心能力：不止瘦身，升级排查一步到位

升完 DSH 0.3 / 0.4 发现老插件悄悄失效、多个插件功能撞车、或者不知道谁在吃上下文？轻装把这些排查与瘦身动作收进 **3 层应用工作台**：顶栏 → 5 个主导航页签（总览 / 休眠减负 / 功能重合 / 兼容排查 / 全部插件）→ 详情抽屉。

1. **双账本 + 六档精密体检强度**：总览一屏直出 **常驻工具** 与 **Skills 提示词** 两本 Token 账（含占比对比条）；顶栏与总览内置通栏滑块，**轻量（100 会话 / 2 MB）/ 标准（300 / 6 MB）/ 进阶（500 / 10 MB）/ 深度（800 / 16 MB）/ 深入（1200 / 24 MB）/ 极限（2000 / 32 MB）** 六档，0% → 100% 首尾顶满、6 道刻度对齐标签、拖拽实时更新档位气泡与三项预算、松手磁吸、记忆到本机 `localStorage`，支持 `Arrow/Home/End` 与减少动效偏好，调档不打断当前报告、显式确认才重扫。实拍见上方 [10 秒看懂](#10-秒看懂怎么用) 总览图。

2. **安全休眠 + 一键撤销闭环**：勾选后立刻看到「减负前 → 减负后」的省 Token 进度，确认框明示将休眠的插件与影响；写入前自动备份，顶栏「撤销」随时一键回退。实拍见上方 [3 颗定心丸](#怕搞坏先吃-3-颗定心丸)。

3. **功能重合：官方优先治理**：同组存在启用的官方插件时，官方组件担任主将并标「推荐主将 · 保留」，其余官方成员标「官方组件 · 保留」且永不作为休眠候选；与官方重合的非官方成员标「官方优先 · 建议休眠」并进入一键休眠确认（即使近 30 天有调用也仍需你明确确认，不会自动休眠）；纯官方之间的原生能力重合不生成报告；没有官方覆盖时，高频低误报插件保持「高频使用 · 建议保留」。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/03-overlap-official.png" width="880" alt="轻装 v0.4.0 功能重合页签：官方内置主将优先保留，非官方重合项标注建议休眠">
</p>

4. **DSH 版本兼容排查 + 代际体检**：精准区分安装包内置与社区 bundle 插件，按严重度分组给出「为什么坏 + 怎么修」，支持面板内「一键升级」；暂无适配新版时高亮提供安全预填的「去仓库提 Issue ↗」（仅含公开版本与门禁事实，绝不携带本地路径或隐私）；侧栏角标与兼容分组头三方口径实时一致。总览「核对代际」可亮出 DeepSeek-V4 / V4.1 原生套件与 DSH 版本代际分布色条、里程碑说明与一键筛选，0 老插件也给明确绿色安心结论。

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
> **“帮我评估一下这个插件安不安全，没问题就帮我装上 `dsh-plugin-slim@0.6.0`。”**

下方专门准备了写给 Agent 看的[安全与技术契约](#给你的-agent-看技术评估与安全契约)，它读完就能帮你核验并装好。

### 方式二：自己复制粘贴（30 秒）
1. 打开终端：Windows 按 `Win` 键搜 **PowerShell**，macOS 打开 **终端**；
2. 复制粘贴下面这行回车（桌面版最常用；如果你用纯 Web 版，把 `desktop` 改成 `web`）：

   ```sh
   dsh plugin --profile desktop add dsh-plugin-slim@0.6.0
   ```

3. 刷新页面（如果左侧栏没出现 **「轻装」**，重启一次 DSH）；
4. 点左侧栏 **「轻装」** → 点 **「开始体检」**，直接就能用，零配置。

> [!TIP]
> **装完没看到入口或报错？** 如果终端提示 `required option '--profile <name>'`，确认命令里带了 `--profile desktop`（或 `web`）；若命令成功但侧栏没出现，先重启 DSH，再跑 `dsh --version` 确认 DSH ≥ `0.1.5`、Node.js ≥ `20`。仍搞不定欢迎带版本和终端输出到 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 提问。

---

## 和 `dshmarket`、「归置」怎么选？

四者共用同一套本机 DSH 插件配置，互不冲突，按需求选就行：

| 插件 | 一句话定位 | 什么时候用它 |
| :--- | :--- | :--- |
| **轻装**（当前插件） | 插件瘦身体检 + DSH 0.3/0.4 升级排查 + 一键休眠与撤销（0 Agent 工具） | 不知道谁在吃上下文、哪些老插件升级后失效了，想安心整理瘦身 |
| **轻装 · 技能** [`dsh-skill-slim`](https://github.com/fanyingnie2163663/dsh-skill-slim) | Skill 双体积（每轮常驻目录 vs 按需正文）体检与免重启常驻休眠；与轻装同时安装时自动合体为同一个「轻装」侧栏入口 | 想知道哪些 Skill 提示词在占上下文，或想在同一个工作台里管插件与技能 |
| **`dshmarket`** | 插件市场：找插件、装卸、单个开关 | 想逛市场装新插件，或顺手开关某个已知插件 |
| **归置** [`@fanyingnie/dsh-guizhi`](https://github.com/fanyingnie2163663/dsh-guizhi) | 多阶段能力盘点、导出能力包与跨会话派单 | 想系统整理整套插件与个人工作流 |

---

## 常见问题

<details>
<summary>为什么安装命令里专门写了 <code>@0.6.0</code>？</summary>

DSH `0.2.2+` 为防范刚发布的供应链恶意包，启用了发布年龄策略（`minimumReleaseAge`）：新版本发布后的数小时内，不带版本号可能暂时装到旧版。显式写上 `@0.6.0` 可直接装到当前最新版；后续发新版时同步替换版本号即可。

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

## 历史版本更新

> 完整更新记录见 [GitHub Releases](https://github.com/fanyingnie2163663/dsh-plugin-slim/releases) 与仓库内 `docs/CHANGELOG.md`；以下历史版本说明默认折叠，点击展开查看。

<details>
<summary>v0.5.2（2026-12-26）— 顶栏实时 GitHub Star 数徽章与只读缓存路由</summary>

- 新增第 11 条只读路由 `GET /api/plugin-slim/github-stars`（单仓硬编码、6h 磁盘与浏览器缓存、4s 超时与 10min 失败冷却），顶栏「求个 Star」内置同心嵌套暖金实时 Star 计数徽章，离线/限流静默降级；全量单测 **637 / 637**。

</details>

<details>
<summary>v0.5.1（2026-12-25）— 合体双行顶栏与常驻边缘流光切换器</summary>

- 合体态顶栏收敛为上下双行结构，家族切换器体量升级并引入常驻绿×紫慢速边缘流光（Border Beam），完整适配深浅色与 `prefers-reduced-motion`；全量单测 **625 / 625**。

</details>

<details>
<summary>v0.4.5（2026-12-20）— DSH 0.3.0-rc.4 兼容收尾 + README 徽章</summary>

`v0.4.5` 是**不动运行时代码**的兼容收尾 + README 更新版，单测 **579 / 579**：

1. **DSH `0.3.0-rc.4` 收尾**：补齐 rc.4 实测证据（45 / 45 隔离 smoke、全量单测）；`scripts/audit-real-profile.mjs` 默认运行时同步为 `0.3.0-rc.4`；`test/compat.test.js` 新增 `0.3.0-rc.4` 兼容样例（578 → 579）。
2. **README 徽章**：顶部新增 dshopen 开放插件市场收录徽章与链接，以及 shields.io 的 GitHub 动态 star 数徽章。
3. **无需迁移**：rc.4 只调整 Bash `description` 可省略（执行层）与 terminal card 归类，不涉及轻装使用的宿主服务、会话事件或持久化字段。

</details>

<details>
<summary>v0.4.4（2026-12-17）— 写路由宿主身份保护、多行组合包同包休眠、受保护插件可搜索</summary>

`v0.4.4` 合并三组改动（含 dshopen 审核整改），不新增依赖，回归 **578 / 578**：

1. **写路由宿主身份保护（含 user-protect）**：`toggle` / `sleep-idle` / `undo` / `upgrade` / `user-protect` 显式要求宿主确认身份——DSH 0.3+ 由 WebServer 按 `auth: 'required'` 校验会话并传入已准入 `Peer`，旧版依次回退 `connection.requestRejection` → `connection.admit` 尝试；无法确认时返回 `403 HOST_IDENTITY_UNVERIFIED`（不落盘、不生成快照、不调用升级）。只读体检保留回环兼容兜底。前端统一将宿主 401/403/503 与 `HOST_IDENTITY_UNVERIFIED` 识别为「确定未写入」。
2. **多行组合包同包提示与一并休眠**：读取 `pluginManager.listBundles()` 建立 bundle→rows 归属，报告新增 `bundleName / bundleEnabled / bundleRowCount / bundleActiveSiblingCount`；确认框提供默认不勾的「一并休眠同包其余可休眠组件」（同一快照、可撤销）。
3. **受保护插件可搜索与只读详情**：`!!js` 锁定等受保护组件可搜索命中并提供只读详情，按当前体检档位给出真实可执行的提升建议。

</details>

<details>
<summary>v0.4.3（2026-12-17）— 全量代码审查修复（H1–H9 + Medium，单测 555 / 555）</summary>

`v0.4.3` 是**全量代码审查修复版**（不新增功能、不新增依赖），按审查报告收口 H1–H9 与相关 Medium，补 37 条回归测试：

1. **跨 profile 快照/撤销不再串台（H1）**：按当前 `patchPath` 过滤并拒绝跨 profile 快照（`409 PATCH_BLOCKED`）。
2. **功能重合更准（H2、M1、M3、M4）**：高 DF 共享 token 不再压零相似度；跨组 summary 不重复计入；官方候选排除 `pendingSleep`。
3. **兼容判定对齐 DSH 0.3.0-rc.3（H3、H7、M7、M8）**：semver 预发布判定对齐宿主，升级选版按真实字段过滤。
4. **终端命令、用量解析与降级护栏（H4–H6、H8、M10–M11）**：`--profile` 前置；PTC dispatch 按 `subCallId` 去重；`entriesDegraded` 与保护名单读失败 fail-closed。
5. **前端状态机（H9）与并发（M13–M14）**：写动作统一 epoch，旧 report 不覆盖新结果，三枚新错误码具备专门标题与恢复按钮。

</details>

<details>
<summary>v0.4.2（2026-12-16）— DSH 0.3.0-rc.3 兼容同步与 CUA 重合/账本修正</summary>

`v0.4.2` 跟随 DSH `0.3.0-rc.3` 同步，**不新增面板功能**：

1. **0.3.0-rc.3 兼容验证通过**：518 项单测全绿、隔离 `$DSH_HOME` 43 项真机 smoke 全通过。
2. **CUA 主将与开关识别**：官方同分优先取最短 `entryId` 的核心开关（`ui-cua` 不再被 `cua-animations` 抢主将）；读取 `ui-cua.config.enabled` 避免显式关闭时误报「原生已开启」。
3. **CUA 工具计入常驻账本**：`listTools` 合并 `ctx.agents.list()` 活跃 Agent scope 注册（按名去重、单个 scope 失败不丢 unscoped 数据）。

</details>

<details>
<summary>v0.4.1（2026-12-15）— 用量截断保护、共享工具去重与功能重合确认加固</summary>

`v0.4.1` 是修复版本，**不新增功能**：

1. **用量截断不再误建议休眠**：任一用量截断触发时，未观测到调用的插件归入「待确认」而非「建议休眠」。
2. **共享工具 Token 去重**：休眠减负与功能重合按工具名并集去重，仅所有提供者均休眠时才计入可省。
3. **功能重合确认默认不勾选**：与休眠减负页一致，默认不替用户勾选任何插件。
4. **打包、锁文件与自更新修正**：对齐 17 文件门禁、回归最小依赖、修复非 UTC 时区日期偏移与「已安装 · 重启生效」诚实提示。

</details>

<details>
<summary>v0.4.0（2026-12-15）— 三层应用工作台、六档体检强度、官方优先重合治理与全部插件排序</summary>

- 升级为 3 层应用工作台（顶栏 → 5 主导航页签 → 详情抽屉），内置常驻工具 + Skills 双账本、6 档体检强度滑块、官方优先功能重合治理、DSH 0.3 兼容排查 + 代际体检、全部插件来源徽章与 5 项排序，以及用户自保护与批量深度扫描闭环（详见上方 [核心能力](#核心能力不止瘦身升级排查一步到位)）。

</details>

---

## 给你的 Agent 看：技术评估与安全契约

> 本节面向帮用户做安装评估、安全审计或排错的 Agent / 开发者，所有约束与实测数据均与源码及单测对齐。

### 核心安全与零负担契约

| 维度 | 确定性承诺 |
| :--- | :--- |
| **零上下文副作用** | `inject: []`，**0 Agent 工具**（不调用 `tools.register`，不依赖 `@deepseek-ai/dsh-tools` / `schemastery` / `zod`），仅向 `webServer` 注册 **11 个**只读/配置、用户自保护、宿主升级、配套技能安装与本仓 Star 数查询路由（含 `POST /api/plugin-slim/upgrade`、`POST /api/plugin-slim/install-skill-slim`、`POST /api/plugin-slim/user-protect` 与 `GET /api/plugin-slim/github-stars`；其中一键安装路由在后端写死单包白名单 `'dsh-skill-slim'` 且需前端内联确认，按运行时能力特征探测宿主 `pluginManager.installBundle`，旧版自动退回终端命令与脱敏「一键提 Issue」），不增加模型每轮上下文开销。开机快检只读取本机兼容状态，不扫会话、不扫源码、不联网，并自动跳过用户已保护插件。 |
| **静态只读与扫描上限** | 仅读取本机 DSH 插件配置、工具定义、已安装插件源码与近 30 天会话调用记录；纯静态文本扫描，**绝不执行**目标插件代码（无 `eval` / `new Function`）。扫描预算由 6 档体检强度统一决定：轻量 **200 文件 / 2 MB / 单文件 1 MB**、标准（默认）**500 文件 / 6 MB / 单文件 1.5 MB**、进阶 **1000 文件 / 10 MB / 单文件 1.75 MB**、深度 **2000 文件 / 16 MB / 单文件 2 MB**、深入 **3000 文件 / 24 MB / 单文件 3 MB**、极限 **5000 文件 / 32 MB / 单文件 4 MB**（目录项与软超时上限同步分档）；遇超大单文件或字节预算不足会跳过该文件继续扫描，触发截断时如实降级告警、不伪装健康结论。单插件按需 **「深度扫描」** 默认使用深度档；若当前主档高于深度档（深入 / 极限），目标至少按主档预算、不会降档（极限档按极限档），也可批量深扫，单次最多 30 个，仅扩大目标插件预算，不会连带升级其他插件或会话扫描范围。 |
| **安全写入与防覆盖撤销** | 仅修改本机 `cordis.patch.yml` 启停状态，不卸载不删包；写入前自动备份至 `$DSH_HOME/plugin-slim/snapshots/`（默认 `~/.dsh/plugin-slim/snapshots/`，保留最近 20 份，Unix/macOS 默认权限目录 `0700` / 文件 `0600`）。写入前校验文件哈希，遇并发外部改动拒绝写入（`409 PATCH_CONFLICT`）；撤销时若检测到外部修改，先拒绝整文件覆盖（`409 UNDO_CONFLICT`）并提供 **仅还原本次插件开关** 模式（`revert-changes`）。注：快照含配置内容，请勿在 `cordis.patch.yml` 中存放明文密钥。 |
| **宿主身份写保护** | 11 个本机路由先过宿主身份围栏：DSH 0.3+ 的 6 条写路由（`toggle` / `sleep-idle` / `undo` / `upgrade` / `install-skill-slim` / `user-protect`）向 WebServer 声明 `auth: 'required'`，由宿主校验会话凭据并把确认后的 `Peer` 传入 handler；旧版 DSH 依次回退 `connection.requestRejection` → `connection.admit` 尝试（`admit` 在当前 `inject: []` 上下文会抛嵌套服务访问错误，只算尝试）；显式拒绝为最终结果。当宿主无法确认身份（没有 `Peer`、确认服务缺失/抛错或返回非法/已中止的 `Peer`）时，**休眠、恢复、升级、一键安装与用户保护名单一律拒绝写入**（`403 HOST_IDENTITY_UNVERIFIED`，不落盘、不生成快照、不调用升级/安装）。**写路由不允许走回环兜底**；只有只读路由（`report` / `quick-check` / `deep-scan` / `check-releases` / `github-stars`）保留回环保守兜底以兼容旧宿主，回环兜底仍要求回环 `Host`（防 DNS rebinding）并经过同源与 `application/json` 校验。所有写方法校验同源与 `application/json`，请求体上限 64 KB；响应不设 CORS 通配头。 |
| **诚实联网边界与保护红线** | 默认体检与开机快检完全离线；品牌标题栏展示轻装自身版本号，顶栏「求个 Star」胶囊经只读路由 `GET /api/plugin-slim/github-stars` 查询唯一硬编码单仓公开 GitHub Star 数（6 小时本地磁盘与浏览器缓存、4 秒超时、256 KB 体积上限、10 分钟失败冷却，离线或限流时静默回退原版胶囊）；仅用户主动点击首屏三维健康驾驶舱中的「核对代际」时，按 `name@version` 查询公开 npm registry（单包 4 秒超时、并发上限 4、单次最多 30 包，默认跳过用户自保护插件，并顺带核对轻装自身是否有新版本），发布时间缓存于本机 `<dataRoot>/release-cache.json`。不上传配置、源码、调用记录、会话正文或其他本地隐私；社区「一键提 Issue」链接严格限定 `https://` 白名单且预填模板不含任何本地路径。前端面板（纯 ES2020 IIFE）零外网字体与 CDN。自动锁定轻装自身、`@deepseek-ai/*` 核心组件及 `!!js` 动态表达式行（`403 PROTECTED_ENTRY`），用户自保护名单持久化于 `<dataRoot>/user-protected.json` 并加休眠与深扫保护锁（`403/409 USER_PROTECTED_ENTRY`）。 |
| **兼容性矩阵** | `engines.node >= 20.0.0`，`engines.dsh: ">=0.1.5-alpha.1 <0.2.0 \|\| >=0.2.0-0 <0.3.0 \|\| >=0.3.0-rc.1 <0.4.0 \|\| >=0.4.0-0 <0.5.0"`（与 `peerDependencies["@deepseek-ai/dsh"]` 一致，覆盖 DSH `0.1.5+ ~ 0.4.x`，已实测 `0.4.0-rc.1` / `0.3.0-rc.5` / `0.3.0-rc.4` / `0.3.0-rc.3`）。安装命令：`dsh plugin --profile <desktop\|web> add dsh-plugin-slim@0.6.0`。 |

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
<summary>展开查看：多版本真机端到端验证证据（DSH 0.4.0-rc.1 / 0.3.0-rc.5 / 0.3.0-rc.4 / 0.3.0-rc.3 / 0.3.0-rc.2 / 0.2.2-rc.5 / 0.2.0-rc.2，含双装矩阵）</summary>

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
6. **轻装 `0.5.0` × `dsh-skill-slim` 双装 / DSH `0.3.0-rc.4`（2026-12-22 复验）**：
   - 隔离 `$DSH_HOME` 下执行 `dsh-skill-slim/scripts/smoke-combo.mjs`：**5 / 5 矩阵、62 / 62 检查全通过**（双装合体、单装回退、安装顺序互换、在线热卸载其中一款、写联动刷新）。
   - 真实 DSH `0.3.0-rc.4` 浏览器 5 矩阵实渲染全通过：**0 控制台报错**，含在线热卸载后自动回退独立侧栏、不白屏；单装态确认 0 额外槽位 DOM，合体后技能推荐卡自动消失。
7. **DSH `0.4.0-rc.1` / Node.js `v24.19.0`（2026-12-27 `v0.6.0` 复验，45 项检查全通过）**：
   - `npm pack` 精确 17 文件 → 隔离 `$DSH_HOME` 安装 → 无头启动 `web` 宿主；`runtimeVersion=0.4.0-rc.1`，`totalPlugins=248`、`dataComplete=true`、`patchWritable=true`、`issueCount=0`，45 / 45 端到端链路全通过；全量单测 **650 / 650** 全绿；本机真实档案只读审计 `node scripts/audit-real-profile.mjs --runtime 0.4.0-rc.1` 退出码 0（误报守卫 0 命中，`rc-risk` 动态输出 `0.4 正式版（0.4.0）`）。
8. **兼容性边界**：`0.4.0-rc.1`、`0.3.0-rc.5`、`0.3.0-rc.4`、`0.3.0-rc.3`、`0.3.0-rc.2`、`0.2.2-rc.5` 与 `0.2.0-rc.2` 已完成端到端真机闭环；`0.1.5+` 及其他版本基于宿主 API 对照、防御式降级与单元测试覆盖。

> **smoke 覆盖边界**：真实 DSH 0.3 的 WebServer 会在 handler 前以纯文本 401 拒绝未认证请求，因此「无宿主确认 → `403 HOST_IDENTITY_UNVERIFIED`」分支不会在正常 0.3 链路上触发；它由 `test/http.test.js` 的 adapter 单测与 routes+adapter 集成测试（真实写路由在 handler 前拒绝、无 patch/host 副作用）覆盖。旧版 DSH 的 `requestRejection` / `admit` 回退为源码抽查 + 单测，未在旧真机运行。`client.js` 的受保护档位文案、搜索分面计数与纯文本 401 错误态由 `test/client.test.js` 的 VM harness 覆盖，未做真实 Electron 重装后的视觉验收。

</details>

---

## 轻装系列（独立安装，按需搭配）

| 插件 | 负责的事 | 关系说明 |
| :--- | :--- | :--- |
| **轻装 · 插件（`dsh-plugin-slim`，本插件）** | 盘点插件与 Agent 工具常驻开销、一键可逆休眠、查重与 DSH 版本兼容排查 | 翠绿叶，主工作台 |
| **轻装 · 技能（[`dsh-skill-slim`](https://github.com/fanyingnie2163663/dsh-skill-slim)）** | 算清 Skill 每轮常驻目录与按需正文双体积、触发分析与常驻休眠 | 暮山兰紫；与本插件同装自动合体进同一个「轻装」顶栏 |
| **轻装 · 安检（[`dsh-safe-check`](https://github.com/fanyingnie2163663/dsh-safe-check)）** | 100% 纯只读零写盘不联网体检：查裸奔本地接口、明文凭据、能力不符、Skill 提示词注入与暗藏广告，以及发版前隐私自检 | 深海警盾蓝；独立侧栏运行，互不捆绑 |

---

## 问题反馈 & License

- 遇到兼容问题、归因误判或交互困惑，欢迎前往 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 反馈（请附 DSH 版本、Node.js 版本与面板提示，勿贴含隐私的配置或会话内容）。
- 已收录于 [dshopen 开放插件市场](https://dshopen.org/zh/plugins/dsh-plugin-slim/)（已审查 · 增长快 · 更新勤）；也欢迎到[插件页](https://dshopen.org/zh/plugins/dsh-plugin-slim/)点赞支持。
- 本项目基于 [MIT](./LICENSE) 协议开源。
