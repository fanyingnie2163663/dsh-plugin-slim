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
</p>

<p align="center">
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/star-badge.svg" width="268" height="40" alt="求个 Star · 喜欢轻装？欢迎点亮">
  </a>
</p>

<p align="center">
  <a href="#10-秒看懂怎么用">10 秒看懂</a> ·
  <a href="#怕搞坏先吃-3-颗定心丸">3 颗定心丸</a> ·
  <a href="#不止瘦身dsh-升级后帮你盯着坏插件">DSH 0.3 体检</a> ·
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
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/01-checkup-dark.png">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/01-checkup-light.png" width="840" alt="轻装 v0.2.0 体检结论界面：一眼看清吃灰插件与每轮可省 tokens">
  </picture>
</p>

---

## 怕搞坏？先吃 3 颗定心丸

1. **绝不乱勾选，改前写明备份在哪**：只有无依赖、不含侧栏面板、且近 30 天明确 0 调用的插件才会默认勾选；写入前自动备份配置，确认框里明明白白告诉你改了哪个文件。
2. **读不到记录，绝不瞎猜成 0**：查不到调用历史时老实显示 **「用量未知」** 并单独分组，绝不把“不知道”当“没用过”。系统核心组件自动锁死，防止误关。
3. **不删插件，随时一键反悔**：休眠只是“先暂停”，不卸载也不删包。以后想用时点一下 **「唤醒」**，或者直接点 **「撤销」** 恢复原状；哪怕中途你手动改过配置，也不会粗暴覆盖你的改动。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/02-safe-confirm.png" width="840" alt="确认休眠界面：仅默认勾选安全项，明示修改文件、备份路径与影响">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/03-sleep-undo.png" width="840" alt="休眠成功：顶栏与横幅双撤销入口，随时一键恢复">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/04-wake-list.png" width="840" alt="随时反悔：在已休眠列表中单项点击唤醒即可恢复">
</p>

---

## 不止瘦身：DSH 升级后帮你盯着坏插件

升完 DSH 0.3 发现有些老插件悄悄失效、或者提示消不掉很烦躁？**轻装 `v0.3.0`** 升级为 **三维健康驾驶舱 + 双层免打扰体系**：

- **首屏三维健康驾驶舱**：一屏直出 **上下文减负 / DSH 兼容健康 / 时代代际体检** 三张联动卡；点 **「核对代际」** 直接亮出 DeepSeek-V4 / V4.1 原生套件 / DSH 0.3 代际分布色条、4 大里程碑说明与一键筛选，0 老插件也给明确绿色安心结论。
- **双层免打扰 + 精致侧栏角标**：支持单条/批量 **「保护」** 移入独立 `已保护` 栏位（后端真跳过源码扫描、开机快检与发布核对并锁防误休眠），也支持排查框 **「先忽略」** 实时清零侧栏角标并随时在底部抽屉恢复；侧栏角标瘦身至 `13px` 零遮挡，`warn` 级去脉冲更克制。
- **DSH 0.3 兼容升级 + 社区一键提 Issue**：精准区分真实安装包内置与社区 bundle 插件，支持面板内 **「一键升级」**；暂无适配新版时高亮提供安全预填的 **「去仓库提 Issue ↗」**（仅含公开版本与门禁事实，绝不携带本地路径或隐私）。

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/05-dsh03-rail-badge.png" width="840" alt="v0.2.0 开机快检与左侧栏异常角标提醒">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/readme/06-dsh03-compat.png" width="840" alt="DSH 0.3 兼容体检、代际标签与一键升级按钮">
</p>

> [!NOTE]
> **使用前知道这 3 件事就够了**：轻装只会改你本机的 DSH 插件启停配置（需要 Node.js ≥ 20），部分环境需要**重启一次 DSH** 生效；休眠期间对应插件工具暂时不可用，随时可唤醒；**默认体检与开机快检不联网**，仅你主动核对发布日期时查询公开 npm 元数据，绝不上传本地隐私或会话数据。

---

## 手把手安装

### 方式一：最省事，直接交给你的 DSH Agent
把本仓库链接发给你的 DSH，直接说一句：
> **“帮我评估一下这个插件安不安全，没问题就帮我装上 `dsh-plugin-slim@0.3.0`。”**

下方专门准备了写给 Agent 看的[安全与技术契约](#给你的-agent-看技术评估与安全契约)，它读完就能帮你核验并装好。

### 方式二：自己复制粘贴（30 秒）
1. 打开终端：Windows 按 `Win` 键搜 **PowerShell**，macOS 打开 **终端**；
2. 复制粘贴下面这行回车（桌面版最常用；如果你用纯 Web 版，把 `desktop` 改成 `web`）：

   ```sh
   dsh plugin --profile desktop add dsh-plugin-slim@0.3.0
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
<summary>为什么安装命令里专门写了 <code>@0.3.0</code>？</summary>

DSH `0.2.2+` 为防范刚发布的供应链恶意包，启用了发布年龄策略（`minimumReleaseAge`）：新版本发布后的数小时内，不带版本号可能暂时装到旧版。显式写上 `@0.3.0` 可直接装到当前最新版；后续发新版时同步替换版本号即可。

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
<summary>为什么有些插件标着「用量未知」，不让我一键休眠？</summary>

因为当前环境读不到可靠的调用记录。「不知道」不等于「没用过」，轻装会把它们单独分组，宁可漏过也不误关你常用的插件。

</details>

<details>
<summary>哪些插件不会被休眠？</summary>

轻装会自动锁定轻装自身、`@deepseek-ai/*` 等 DSH 核心组件，以及由 `!!js` 表达式动态控制的插件行，防止误关关键能力。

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
| **静态只读与扫描上限** | 仅读取本机 DSH 插件配置、工具定义、已安装插件源码与近 30 天会话调用记录；纯静态文本扫描，**绝不执行**目标插件代码（无 `eval` / `new Function`）。单插件默认扫描上限 **200 文件 / 1 MB / 5000 目录项**；触发截断时降级告警，不伪装健康结论。单插件按需 **「深度扫描」** 上限为 **2000 文件 / 16 MB / 3 秒**（单次仅扫目标插件，超限后静态收口）。 |
| **安全写入与防覆盖撤销** | 仅修改本机 `cordis.patch.yml` 启停状态，不卸载不删包；写入前自动备份至 `$DSH_HOME/plugin-slim/snapshots/`（默认 `~/.dsh/plugin-slim/snapshots/`，保留最近 20 份，Unix/macOS 默认权限目录 `0700` / 文件 `0600`）。写入前校验文件哈希，遇并发外部改动拒绝写入（`409 PATCH_CONFLICT`）；撤销时若检测到外部修改，先拒绝整文件覆盖（`409 UNDO_CONFLICT`）并提供 **仅还原本次插件开关** 模式（`revert-changes`）。注：快照含配置内容，请勿在 `cordis.patch.yml` 中存放明文密钥。 |
| **诚实联网边界与保护红线** | 默认体检与开机快检完全离线；品牌标题栏展示轻装自身版本号，仅用户主动点击首屏三维健康驾驶舱中的「核对代际」时，按 `name@version` 查询公开 npm registry（单包 4 秒超时、并发上限 4、单次最多 30 包，默认跳过用户自保护插件，并顺带核对轻装自身是否有新版本），发布时间缓存于本机 `<dataRoot>/release-cache.json`。不上传配置、源码、调用记录、会话正文或其他本地隐私；社区「一键提 Issue」链接严格限定 `https://` 白名单且预填模板不含任何本地路径。前端面板（纯 ES2020 IIFE）零外网字体与 CDN。自动锁定轻装自身、`@deepseek-ai/*` 核心组件及 `!!js` 动态表达式行（`403 PROTECTED_ENTRY`），用户自保护名单持久化于 `<dataRoot>/user-protected.json` 并加休眠与深扫保护锁（`403/409 USER_PROTECTED_ENTRY`）。 |
| **兼容性矩阵** | `engines.node >= 20.0.0`，`engines.dsh: ">=0.1.5-alpha.1 <0.2.0 \|\| >=0.2.0-0 <0.3.0 \|\| >=0.3.0-rc.1 <0.4.0"`（与 `peerDependencies["@deepseek-ai/dsh"]` 一致，覆盖 DSH `0.1.5+ ~ 0.3.x`）。安装命令：`dsh plugin --profile <desktop\|web> add dsh-plugin-slim@0.3.0`。 |

<details>
<summary>展开查看：数据口径、归因置信度与状态分组规则</summary>

- **常驻体积口径**：仅计入每轮随请求发送的工具定义（`name`、`description`、`parameters`），排除 `deferLoading === true` 的按需加载工具，不含系统提示词与对话正文。
- **token 估算**：基于中英文及 JSON 字符特征做确定性粗估，不绑定特定 tokenizer，仅作相对瘦身参考；无法序列化的参数标注 **「参数未计入」**，仅估名称与简介。
- **用量窗口与 `null` 语义**：默认统计近 30 天；若宿主仅可读取最近 100 次会话，全界面统一标注该真实窗口。无法读取记录时值为 `null` 并显示 **「用量未知」** 独立分组，绝不充 0。刚安装未使用的插件也会显示 0 次，需人工按需保留。
- **归因置信度**：仅直接命中显式注册调用（如 `defineTool({ name })` / `tools.register(...)`）或宿主直给 `owner` 标为 `exact`；仅当插件**全部常驻工具**均为精确归因且明确 0 调用时才进入 **「建议休眠」**。邻近推断、混合归因、动态注册或扫描未完整的插件归入 **「待确认」**，不误标为「零负担」也不进休眠建议。未归因工具（内置/MCP/动态注册）单列展示。
- **状态分组**：顶层收敛为 5 个行动导向栏位：`全部`、`需排查`（支持按问题指纹「先忽略」并实时扣减侧栏角标，底部折叠抽屉随时恢复）、`建议休眠`、`已休眠`、`已保护`（用户自保护独立栏位，支持批量勾选；仅当存在归因/扫描待确认插件时按需显现 `待确认`；老时代插件可通过首屏代际分布胶囊一键筛选）。支持按插件名、简介、工具名搜索；建议在空闲或新开会话前批量调整，避免长对话中途热开关导致前缀缓存重算。

</details>

<details>
<summary>展开查看：本地交互预览台（无需安装 DSH）</summary>

克隆本源码仓库后即可在浏览器体验真实 `client.js`（npm 安装包仅含运行所需的 16 个精简文件，不含 `scripts/` 与 `docs/`）：

```sh
npm install
npm run dev
# 更换端口（默认仅监听 127.0.0.1:7101）：
# npm run dev -- --port 7200
```

访问 <http://127.0.0.1:7101/> 即可完整操作 **体检 → 筛选 → 勾选休眠 → 唤醒 → 撤销**（全内存 Mock，不读写真实 DSH 配置，停服即清）。也可直接双击 `docs/ui-preview.html` 离线体验。顶部调试工具栏覆盖：浅/深主题、正常/未知/未读全/只读配置、待重启与延迟热重载复核、最近 100 次会话、撤销/写入冲突、非阻塞警告、被依赖/含面板提醒、混合归因与源码截断、单插件深度扫描/重试/超限收口及一键重置。选择 **「DSH 0.3 升级排查」** 可预览左侧栏异常角标、升级提示、四类兼容异常与高报错样本；「核对发布日期」在两种预览中都只更新内存 Mock，不会实际联网。

</details>

<details>
<summary>展开查看：双版本真机端到端验证证据（DSH 0.2.2-rc.5 & 0.2.0-rc.2）</summary>

仓库提供 `scripts/smoke-dsh.mjs`，可在隔离的临时 `$DSH_HOME` 中复现以下端到端验证，绝不触碰真实用户配置：

1. **DSH `0.2.2-rc.5` / Node.js `v24.21.0`（Windows，桌面端内置 `dsh` CLI）**：
   - `npm pack` 生成包体 → `dsh plugin --profile slim-smoke add` 真实安装 → 无头启动 `web` 宿主（`--no-open --host 127.0.0.1 --port 0`）。
   - **围栏与 0 工具**：无会话凭据访问 `GET /api/plugin-slim/report` 与跨站 `Origin` 写入均被拦截返回 `403`；建立本机会话后返回 `200`（`totalPlugins: 207`、`protectedPlugins: 206`、`dataComplete: true`、`warnings: []`、`patchWritable: true`），`plugin-slim` 受保护且 `alwaysLoadedTools: 0`。
   - **ID 归一、休眠、热重载、撤销与卸载**：`dsh-slim-smoke-dummy` 归一为裸 `entryId: "slim-smoke-dummy"`；`POST /toggle` 写入补丁并生成快照，约 3.5 秒后 HMR 自动生效转 `sleeping`；`POST /undo` 恢复 `[]` 与 `enabled: true`；`dsh plugin --profile slim-smoke remove dsh-plugin-slim` 退出码 `0`。
2. **DSH `0.2.0-rc.2` / Node.js `v24.19.0`（Windows，含工具归因与重启记忆闭环）**：
   - `smoke_dummy_ping` 精确归因（`attributionConfidence: "exact"`），`plugin-slim` 保持 `alwaysLoadedTools: 0`。
   - `toggle` 写入后约 2.5 秒 HMR 生效、工具从工具表移除；重启 DSH 后仍保持 `sleeping` 且保留休眠前体积记忆（`lastKnownFootprint.alwaysLoadedTools: 1`）；`undo` 恢复后工具重新可用。
3. **兼容性边界**：`0.2.0-rc.2` 与 `0.2.2-rc.5` 已完成端到端真机闭环；`0.1.5+` 及其他版本基于宿主 API 对照、防御式降级与单元测试覆盖。

</details>

---

## 问题反馈 & License

- 遇到兼容问题、归因误判或交互困惑，欢迎前往 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 反馈（请附 DSH 版本、Node.js 版本与面板提示，勿贴含隐私的配置或会话内容）。
- 本项目基于 [MIT](./LICENSE) 协议开源。
