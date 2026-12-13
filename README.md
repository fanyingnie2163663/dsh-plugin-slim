<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/logo-128.png" width="96" height="96" alt="轻装 Plugin Slim">
</p>

<h1 align="center">轻装 · Plugin Slim</h1>

<p align="center">看清哪些 DSH 插件每轮都在占上下文，一键休眠，随时恢复。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-plugin-slim"><img src="https://img.shields.io/npm/v/dsh-plugin-slim?color=287854&label=npm" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-287854" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-287854" alt="Node >= 20">
  <img src="https://img.shields.io/badge/DSH-0.1.5%2B%20~%200.2.x-287854" alt="DSH 0.1.5+ ~ 0.2.x">
  <img src="https://img.shields.io/badge/Agent%20tools-0-287854" alt="0 Agent tools">
</p>

<p align="center">
  <a href="https://github.com/fanyingnie2163663/dsh-plugin-slim">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/star-badge.svg" width="268" height="40" alt="求个 Star · 喜欢轻装？欢迎点亮">
  </a>
</p>

**用量未知，绝不充 0。** 读不到历史调用记录时，轻装会明说“未知”，不会把“不知道”当成“没用过”，更不会因此建议休眠。

开始前请知道这些边界与代价：轻装会修改**本机 DSH 插件启停配置**，需要 **Node.js ≥ 20**；部分环境要**重启 DSH 才能生效**。休眠期间对应工具不可用，但可随时唤醒或撤销，也能彻底卸载。只处理本机数据，**不联网上传**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/screenshot-dark.png">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/screenshot-light.png" width="840" alt="轻装插件体检、可省 tokens 与一键休眠界面">
  </picture>
</p>

## 30 秒看懂

| 1. 体检 | 2. 选择并休眠 | 3. 恢复 |
| :--- | :--- | :--- |
| 自动盘点系统当前常驻工具、每轮定义体积与用量窗口。 | 对明确长期未使用的插件，可逐项取消勾选后再确认。 | 单项点 **「唤醒」**，或点 **「撤销」** 恢复最近一次操作。 |

“常驻工具”是每轮都会把定义带给模型的工具；“按需加载”则只在需要时读取。轻装自身不注册 Agent 工具，不额外占用模型每轮上下文。

## 安心承诺

| 承诺 | 具体含义 |
| :--- | :--- |
| **用量未知绝不充 0** | 无法读取调用记录时显示 **「用量未知」** 并独立分组，不进入一键休眠建议。零工具插件和已休眠插件也不会被误标为“用量未知”。 |
| **休眠优先，随时撤销** | 不卸载插件、不删除已安装包体；写入前自动备份，支持单项唤醒与整批撤销。**写入前**会校验文件是否刚被外部修改，冲突时拒绝写入并提示重新体检；**撤销时**若检测到外部改动，也会先阻止整文件覆盖，并支持只还原本次插件开关。 |
| **只读本机必要数据** | 只读取本机 DSH 插件配置、工具定义、已安装插件源码（单插件上限 200 文件 / 1 MB，纯静态扫描不执行代码）与近 30 天工具调用记录；若实际扫描窗口被截断，会明确显示为“最近 100 次会话”等真实口径。 |
| **绝不联网上传** | 不把你的插件配置、插件源码、调用记录、会话正文或工具定义上传到外部服务。面板运行也不依赖外网字体或 CDN。 |
| **关键组件防误关** | 自动锁定轻装自身、`@deepseek-ai/*` 等 DSH 核心组件，以及由 `!!js` 表达式动态控制的插件行。`engines.dsh` 兼容 `0.1.5+ ~ 0.2.x` 与 Node.js `>= 20`（实测版本见下方真机验证）。 |

## 安装：照做 4 步

1. 打开系统终端：Windows 使用 **PowerShell**，macOS 使用 **终端**。
2. 执行（DSH `0.2.x` 需要显式指定 `--profile`：桌面版常用 `desktop`，Web 版使用 `web`）：

   ```sh
   # DSH 桌面端（最常用；显式指定版本可避免新版本在发布年龄策略窗口内被解析为旧版）
   dsh plugin --profile desktop add dsh-plugin-slim@0.1.10

   # 如使用纯 Web 版，请改用：
   # dsh plugin --profile web add dsh-plugin-slim@0.1.10
   ```

   DSH `0.2.2+` 的安装路径启用了供应链发布年龄策略（`minimumReleaseAge`）：新版本刚发布数小时内，不带 `@版本号` 可能装到早期版本。显式写 `@0.1.10`（或通过包管理器核对版本）可确保拿到最新加固版；后续发版升版时，本文命令中的版本号也需同步替换。

3. 刷新 DSH 页面；如果入口仍未出现，重启 DSH。
4. 点击左侧栏 **「轻装」**。看到 **「本次体检结论」** 即安装成功，无需额外配置。

**若侧栏没出现入口或报错怎么办：**如果终端提示 `required option '--profile <name>'`，按上面命令补上 `--profile desktop`（或 `--profile web`）即可；若命令成功但侧栏没出现入口，先重启 DSH，再执行 `dsh --version` 确认 DSH 为 `0.1.5` 或更高版本、Node.js 为 `20` 或更高版本。仍不显示时，带上命令输出与版本信息到 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 反馈。

## 怎么用

### 1. 先看体检结论

首屏展示系统当前常驻工具数、每轮工具定义体积，以及可减少的常驻工具数（降低模型选工具干扰）和约省 tokens。顶部数字包含可管理插件、受保护组件和未归因工具；展开底部两处折叠区即可逐笔核对。休眠兼顾减少工具干扰与上下文瘦身，建议在空闲或新开会话前批量调整，避免长对话中途频繁热开关导致前缀缓存重算。

如果数据没读全，页面会直说 **「本次体检未读全数据，统计数字可能偏低」**，不会用绿色健康结论掩盖问题。这不仅包括读取失败：插件源码扫描触发上限（200 文件 / 1 MB / 5000 目录项）而截断时，页首也会明确提示工具归因与统计可能偏低。刚安装、尚未使用的新插件也会显示 0 次，请按需保留。

对显示 **「扫描未完整」** 的单个插件，可点击 **「深度扫描」**（读取失败时为「重试扫描」），仅把该插件的只读静态扫描上限扩大到 **2000 文件 / 16 MB / 3 秒**，不会重扫其他插件。整个过程不执行插件代码、不写配置文件；若达到深度上限仍未覆盖完整，卡片会静态提示「已达深度扫描上限」，避免无意义反复扫描。

扫描未完整或含动态注册但未识别出工具的插件会归入 **「待确认」**，显示“归因未完成，暂无法确认用量”，不会被误标为「零负担」。

### 2. 勾选后再休眠

点击 **「选择并休眠…」**，仅无依赖、不含界面面板且已查满 30 天的吃灰插件默认勾选；含界面面板或仅统计最近 100 次会话的条目默认不勾选，可人工选择。单卡休眠含面板插件会先内联二次确认，提示侧栏/页面入口将同步停用。休眠前也会检测已启用插件的显式依赖并提醒。页面会动态合计已选数量、常驻工具数与每轮可省 tokens，并明确展示：

- 将修改哪个配置文件；
- 自动备份保存到哪里、保留多少份；
- 休眠期间工具不可用，依赖它的插件或技能可能暂时无法运行。

确认后若界面显示 **「等待生效（或重启 DSH）」**，说明配置已经写好，不需要反复点击。若宿主已开启热重载，面板会在数秒内自动复核并刷新生效状态；若复核后仍未生效，重启 DSH 即可。

### 3. 随时恢复

- **恢复单个插件**：切到 **「已休眠」**，点击对应插件的 **「唤醒」**；卡片会尽量显示唤醒后的工具体积。
- **撤销最近一次操作**：使用成功提示里的 **「撤销」**，或顶栏带操作摘要的撤销按钮。
- **配置有外部改动**：轻装不会直接覆盖整份文件；可选择 **「仅还原本次插件开关（保留外部修改）」**。

你可以按 **「建议休眠 / 常用工具 / 待确认 / 零负担 / 已休眠」** 筛选，也可搜索插件名、简介和工具名。子分类没有结果时，页面会提示是否应切回「全部」查看。

## 数字怎么理解？

> [!IMPORTANT]
> **体积是估算，不是完整 token 账单；用量未知绝不充 0。**

- **常驻体积口径**：只计算每轮都会加载的工具定义，包括工具名、简介和参数说明（代码字段为 `name`、`description`、`parameters`）；排除标记为按需加载的工具（`deferLoading === true`），不含系统提示词与对话正文。
- **token 估算误差**：按中英文及 JSON 字符特征做确定性粗估，未绑定特定模型 tokenizer；不同模型或复杂参数结构的实际结果可能存在偏差，仅作相对瘦身参考，不是精确账单。若个别工具参数无法序列化，会标记「参数未计入」，此时仅估算工具名称与简介。
- **用量口径**：默认统计近 30 天；若只能读取最近 100 次会话，卡片和工具行都会统一改成这个窗口。`null` 会显示为“未知”，绝不会显示成 0。
- **归因置信度**：直接匹配到注册调用（如 `defineTool({ name })` / `tools.register(...)`）或宿主直给 `owner` 时标为精确归因。仅当插件**全部常驻工具**均为精确归因且明确 0 调用时，才会进入建议休眠；仅靠邻近特征推断或混合归因的插件会标为「归因待确认」，不会自动列入休眠建议。
- **未归因工具**：可能是 DSH 内置工具，也可能由 MCP 或动态注册引入。静态扫描只能识别显式注册的工具，因此这类工具会单列，不参与吃灰建议。

## 常见疑问（FAQ）

<details>
<summary>为什么不带版本号安装，装出来的不是最新版本？</summary>

DSH `0.2.2+` 为避免刚发布的供应链恶意包被立即安装，会使用发布年龄策略（`minimumReleaseAge`）：新版本发布后的数小时内，不带版本号的安装命令可能暂时解析到较早版本，并不是安装命令写错了。可执行 `dsh plugin --profile desktop add dsh-plugin-slim@0.1.10` 明确安装或升级到当前基线版（Web 版把 `desktop` 改为 `web`），再通过包管理器核对已安装版本；后续版本发布时，将命令中的版本号换成目标版本即可。

</details>

<details>
<summary>休眠后没有立刻生效怎么办？</summary>

先看成功提示：如果显示等待生效，说明配置已经写入，不需要重复操作。若环境已启用实时重载，面板会在数秒内自动复核并刷新状态；仍未生效时，重启 DSH 即可。

</details>

<details>
<summary>休眠会删掉我装好的插件吗？</summary>

不会。休眠只调整本机启停配置，不卸载插件、不删除包体。代价是休眠期间该插件工具不可用，依赖它的技能可能暂时无法运行；唤醒后即可恢复。

</details>

<details>
<summary>为什么有些插件显示「用量未知」而不进休眠建议？</summary>

因为当前环境无法可靠读取调用记录。未知不等于没用过，轻装会把它们独立分组，避免误判常用插件。

</details>

<details>
<summary>哪些插件不能被休眠？</summary>

轻装会自动锁定轻装自身、`@deepseek-ai/*` 等 DSH 核心组件，以及由 `!!js` 表达式动态控制的插件行，防止误关关键能力。

</details>

<details>
<summary>操作前的备份快照保存在哪里？</summary>

写入前会备份到 **DSH 数据目录（默认 `~/.dsh`，若设置了 `DSH_HOME` 则为 `$DSH_HOME`）下的 `plugin-slim/snapshots` 文件夹**，默认如 `~/.dsh/plugin-slim/snapshots/`；实际完整路径以批量确认区展示的 `snapshotsDir` 为准，默认保留最近 20 份。Unix/macOS 下快照目录默认权限为 `0700`、快照文件默认权限为 `0600`，仅当前用户可读。快照会保存配置内容，因此请不要在 `cordis.patch.yml` 中直接存放敏感密钥。

</details>

## 彻底卸载

1. 打开轻装，在 **「已休眠」** 中唤醒仍需保留的插件，避免卸载管理面板后留下非预期停用的配置。
2. 在系统终端执行（如当初装在 `web` 环境，请把 `desktop` 改为 `web`）：

   ```sh
   dsh plugin --profile desktop remove dsh-plugin-slim
   ```

3. 刷新页面或重启 DSH。卸载只移除轻装本身，不会上传或删除你的会话记录；已生成的本地备份可按需自行保留或清理。

## 本地交互预览

无需安装到 DSH，也可以先在浏览器体验真实 `client.js`。**`npm run dev` 需先克隆 GitHub 源码仓库后使用**；通过 npm 安装的插件包仅含运行所需的 15 个文件，不包含 `scripts/` 与 `docs/` 预览台目录。

```sh
npm install
npm run dev
```

打开 <http://127.0.0.1:7101/>。无需外网 CDN 或前端构建，顶部工具栏支持：

- 浅色 / 深色主题；
- 正常用量、用量未知、数据未读全、配置只读；
- 待重启、延迟热重载自动复核、最近 100 次会话、撤销冲突、写入并发冲突；
- 健康报告附带非阻塞警告、被依赖/含面板插件提醒与批量默认不勾选；
- 混合归因徽章、0 归因扫描未完整样例、参数未计入标记，以及源码扫描截断降级提示；
- 单插件深度扫描、读取失败重试，以及深度扫描后仍超限的静态收口提示；
- 重置演示状态（保留当前主题，恢复为正常场景并清空操作记录）。

你可以完整走一遍 **体检 → 筛选 → 勾选休眠 → 唤醒 → 撤销**。所有演示数据仅存放在内存中，不读取或修改真实 DSH 配置，停止服务即清空。直接双击 `docs/ui-preview.html` 也可使用内置离线 Mock 演示单插件深度扫描，无需启动服务或访问网络。

如需更换端口（默认仅监听 `127.0.0.1`）：

```sh
npm run dev -- --port 7200
```

## 和 `dshmarket`、完整版「归置」怎么选？

三者操作同一套本机 DSH 插件配置，互不冲突，侧重点不同：

| 插件 | 核心定位 | 适合场景 |
| :--- | :--- | :--- |
| **轻装**（当前插件） | 上下文体积体检、近 30 天吃灰识别、勾选批量休眠与防覆盖安全撤销（0 Agent 工具） | 想知道「到底是谁在吃上下文、哪些插件长期没用」，并一键安心瘦身 |
| **`dshmarket`** | 插件市场发现、安装升级与单个插件启停开关 | 找新插件、装卸插件或顺手开关单个已知插件（若已装 `dshmarket`，也可交叉验证开关状态） |
| **归置** [`@fanyingnie/dsh-guizhi`](https://github.com/fanyingnie2163663/dsh-guizhi) | 按多阶段工作流盘点能力缺口、导出能力包、跨会话派单 | 想进一步系统整理整套插件与工作方式 |

## 真机生效验证

已在隔离的临时 `$DSH_HOME` 中分别完成以下两个 DSH 版本的真机端到端验证：

### 1. DSH `0.2.2-rc.5`（当前桌面端基线 install smoke）

- **验证环境**：DSH `0.2.2-rc.5` / Node.js `v24.21.0`（Windows，使用桌面端内置 `dsh` CLI 与隔离 `$DSH_HOME` 一次性 `slim-smoke` profile）；通过 `npm pack` 生成安装包并执行 `dsh plugin --profile slim-smoke add` 真实安装、`--no-open --host 127.0.0.1 --port 0` 无头启动 `web` 宿主。
- **访问围栏与 0 Agent 工具实测**：未携带会话凭据访问 `GET /api/plugin-slim/report` 与跨站 `Origin` 写入请求均被宿主 `connection` 围栏拦截返回 `403`；建立本机会话后，`GET /api/plugin-slim/report` 返回 `200`（`totalPlugins: 207`、`protectedPlugins: 206`、`dataComplete: true`、`warnings: []`、`patchWritable: true` 且 `patchPath` 指向 `profiles/slim-smoke/cordis.patch.yml`）。`plugin-slim` 行受保护（`protected: true`、`canToggle: false`）、`alwaysLoadedTools: 0`、`tools: []`。
- **ID 归一、休眠写入与热重载生效**：同批安装的测试插件 `dsh-slim-smoke-dummy` 正确归一为裸 `entryId: "slim-smoke-dummy"`（无 `include:` 前缀）；调用 `POST /api/plugin-slim/toggle`（`disabled: true`）后，补丁文件写入 `- id: slim-smoke-dummy` 与 `disabled: true` 并在 `$DSH_HOME/plugin-slim/snapshots/` 生成快照，约 3.5 秒后宿主 HMR 自动生效，状态转为 `enabled: false`（`sleeping`）。
- **撤销恢复与干净卸载**：调用 `POST /api/plugin-slim/undo` 后补丁恢复为 `[]`，测试插件恢复 `enabled: true`；停止宿主后执行 `dsh plugin --profile slim-smoke remove dsh-plugin-slim` 成功卸载（退出码 `0`），随后清理一次性临时 `$DSH_HOME`。

### 2. DSH `0.2.0-rc.2`（完整工具归因 + 重启记忆闭环）

- **验证环境**：DSH `0.2.0-rc.2` / Node.js `v24.19.0`（Windows）；通过 `npm pack` 生成安装包并由 `dsh plugin --profile smoke add` 真实安装启动（含工具测试插件 `dsh-slim-smoke-dummy`）。
- **0 Agent 工具与归因实测**：`GET /api/plugin-slim/report` 返回 `plugin-slim` 行受保护（`protected: true`）、`alwaysLoadedTools: 0`、`tools: []`；测试插件工具 `smoke_dummy_ping` 被精确归因（`attributionConfidence: "exact"`），基线总常驻工具数为 `1`。
- **休眠写入、重启记忆与撤销恢复**：`POST /api/plugin-slim/toggle`（`disabled: true`）写入 `cordis.patch.yml` 并生成快照，约 2.5 秒后宿主 HMR 生效，`smoke_dummy_ping` 从工具表消失；重启 DSH 后仍保持 `sleeping` 且保留休眠前体积记忆（`lastKnownFootprint.alwaysLoadedTools: 1`）；`POST /api/plugin-slim/undo` 恢复后 `smoke_dummy_ping` 重新可用。

- **兼容性边界**：`0.2.0-rc.2` 与 `0.2.2-rc.5` 均已完成端到端真机闭环验证；`0.1.5+` 及其他未逐一真机实测的版本主要基于宿主 API 对照、防御式降级与单元测试覆盖。

源码仓库提供 `scripts/smoke-dsh.mjs`，可在隔离的 `$DSH_HOME` 中复现上述真机安装、写入、热重载、撤销与卸载验证，不会使用真实用户配置。

## 问题反馈

遇到兼容问题、归因误判或交互困惑，欢迎前往 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 反馈。请附上 DSH 版本、Node.js 版本及面板错误提示，不要贴出包含隐私的配置文件或会话内容。

## License

[MIT](./LICENSE)
