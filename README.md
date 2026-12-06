<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/logo-128.png" width="96" height="96" alt="轻装 Plugin Slim">
</p>

<h1 align="center">轻装 · Plugin Slim</h1>

<p align="center">
  一眼揪出吃灰又占上下文的 DSH 插件，一键休眠，随时恢复。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-plugin-slim"><img src="https://img.shields.io/npm/v/dsh-plugin-slim?color=287854&label=npm" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-287854" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-287854" alt="Node >= 20">
  <img src="https://img.shields.io/badge/DSH-0.1.5%20%7C%200.2.x%20%7C%200.3.x-287854" alt="DSH compatibility">
  <img src="https://img.shields.io/badge/Agent%20tools-0-287854" alt="0 Agent tools">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/screenshot-dark.png">
    <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/screenshot-light.png" width="840" alt="轻装插件体检与一键休眠界面">
  </picture>
</p>

<!-- 如补充了交互动图，可取消下方注释 -->
<!--
<p align="center">
  <img src="https://raw.githubusercontent.com/fanyingnie2163663/dsh-plugin-slim/main/assets/demo.gif" width="800" alt="体检、一键休眠与撤销演示">
</p>
-->

一上来装了一堆插件，发现模型越跑越慢、token 越烧越快？**轻装**帮你看清哪些插件的工具每轮都在占上下文、哪些已经近 30 天没用过；确认后一键休眠减负，不满意再按一下即可恢复。

## 30 秒看懂

| 1. 体检 | 2. 休眠 | 3. 恢复 |
| :--- | :--- | :--- |
| 打开侧栏自动盘点常驻工具数、估算 token 负担与近 30 天用量。 | 发现高负担吃灰插件后，确认即可一键休眠减负。 | 在「已休眠」中单项 **「唤醒」**，或一键 **「撤销」** 整批操作。 |

## 安心承诺

| 承诺 | 具体含义 |
| :--- | :--- |
| **0 个 Agent 工具** | 轻装本身不注册任何 Agent 工具，不增加模型每轮的常驻工具定义。 |
| **休眠优先，随时撤销** | 不卸载插件、不动已安装包体；改写前自动备份快照，支持单项 **「唤醒」** 与整批 **「撤销」**。 |
| **宽版本兼容与安全锁定** | 支持 DSH `0.1.5+`、`0.2.x`、`0.3.x`（需 Node.js `>= 20`）；自动锁定轻装自身、DSH 官方核心及表达式控制组件，防止误关宿主关键能力。 |

## 安装

在 DSH 中执行：

```sh
dsh plugin add dsh-plugin-slim
```

安装后打开左侧栏的 **「轻装」**，面板会自动开始体检，无需任何前置配置。

## 怎么用

### 1. 先看体检结论

首屏会直接给出三项核心结论：

- 当前共有多少个 **常驻工具**；
- 这些工具定义每轮大约占用多少 tokens；
- 是否有近 30 天明确未调用、可安全减负的吃灰插件。

### 2. 一键休眠吃灰插件

如果发现高负担吃灰插件，点击 **「一键休眠 M 个吃灰插件」**。卡片下方会列出本次将要操作的插件与工具数，确认后才会执行。

休眠不是卸载：宿主启用热重载时通常会自动生效；若未自动生效，按界面提示重启 DSH 即可。

### 3. 随时恢复

- **恢复单个插件**：切到 **「已休眠」** 分类，点击对应插件的 **「唤醒」**。
- **撤销整批操作**：点击操作成功提示里的 **「撤销」**，或点击顶栏 **「撤销上次操作」**。

你也可以按 **「建议休眠 / 常用工具 / 零负担 / 已休眠」** 筛选，或按插件名、简介和工具名搜索；展开任意插件卡片，即可查看每个工具的常驻状态、定义体积与近 30 天用量。

## 数字怎么理解？

> [!NOTE]
> **体积是估算，不是完整 token 账单；用量未知绝不充 0。**

- **常驻体积口径**：仅计算 `deferLoading !== true` 的常驻工具 `{ name, description, parameters }` 定义，不含系统提示词与对话正文，也不会把延迟加载工具算进每轮常驻负担。
- **用量未知处理**：当 DSH 当前无法提供历史调用记录时，轻装会显示 **「未知」** 并将相关插件标为 **「用量未知」**，绝不会把未知当成 0 次调用，更不会将其塞进一键休眠建议。
- **未归因工具**：通常是宿主内置工具，因无法可靠对应到单个插件，会单独折叠展示，不参与吃灰建议。

## 常见疑问（FAQ）

<details>
<summary>休眠后没有立刻生效怎么办？</summary>

当宿主开启热重载时，配置变更通常会自动生效；如果当前环境未触发自动重载，按页面提示重启 DSH 即可生效。

</details>

<details>
<summary>休眠会删掉我装好的插件吗？</summary>

不会。休眠只对配置做可逆调整，不卸载插件、不动已安装的包体；再次点击 **「唤醒」** 或 **「撤销」** 即可恢复原状。

</details>

<details>
<summary>为什么有些插件显示「未知」而不进休眠建议？</summary>

当当前版本或会话环境无法读取最近 30 天的工具调用记录时，轻装会诚实标记为 **「未知」** / **「用量未知」**，避免在缺少依据的情况下误判常用插件为吃灰。

</details>

<details>
<summary>哪些插件不能被休眠？</summary>

轻装会自动锁定以下三类组件并禁止休眠：轻装自身、`@deepseek-ai/*` 等 DSH 核心系统组件、以及由 `!!js` 表达式动态控制的插件行，防止误关宿主关键能力。

</details>

<details>
<summary>操作前的备份快照保存在哪里？</summary>

每次修改配置前都会在宿主数据目录 `<dataRoot>/snapshots/` 下落盘一份自动快照，默认保留最近 20 份，支持幂等撤销。

</details>

## 本地交互预览

无需安装到 DSH，也可以先在本地浏览器体验完整界面与操作流程：

```sh
npm install
npm run dev
```

打开 <http://127.0.0.1:7101/>。预览页直接运行真实的 `client.js`，无需外网 CDN 或前端构建。顶部工具栏支持切换：

- 浅色 / 深色主题；
- 正常用量 / 用量未知场景；
- 重置演示状态。

你可以完整走一遍 **体检 → 筛选 → 一键休眠 → 单行唤醒 → 撤销**。所有演示数据仅存放在内存中，不读取也不修改真实 DSH 配置，停止服务即清空。

如需更换端口（默认仅监听 `127.0.0.1`），支持 `--port` 参数或 `PORT` 环境变量：

```sh
npm run dev -- --port 7200
```

## 和完整版「归置」怎么选？

| 版本 | 核心定位 | 适合场景 |
| :--- | :--- | :--- |
| **轻装**（当前插件） | 快速体检、识别高负担吃灰插件、一键休眠减负 | 想立刻看清上下文负担并安心瘦身 |
| **归置** [`@fanyingnie/dsh-guizhi`](https://github.com/fanyingnie2163663/dsh-guizhi) | 按多阶段工作流盘点能力缺口、导出能力包、跨会话派单 | 想进一步系统整理整套插件与工作方式 |

## 问题反馈

遇到兼容问题、归因误判或交互困惑，欢迎前往 [GitHub Issues](https://github.com/fanyingnie2163663/dsh-plugin-slim/issues) 反馈。提交时请附上 DSH 版本、Node.js 版本及面板错误提示，请勿贴出包含隐私的配置文件或会话内容。

## License

[MIT](./LICENSE)
