# Agent Note: dsh web UI 的 Electron 外壳载体

Status: proposed

[English](2026-08-14-electron-shell-carrier.md) | 中文

## 问题

dsh 提供了一个本地 Web UI（`dsh web`），但没有桌面应用程序。如今，想要一个常驻、在 Dock 中可见、具有原生观感窗口的用户，必须让一个终端持续运行着 `dsh web`，并让浏览器标签页指向其打印出的 URL——这里没有单一的可启动应用，没有原生窗口外框，也没有菜单栏集成。

完全原生重写——即让 Electron 主进程直接在进程内启动 harness 的 Cordis 树，而不再另外派生一个 `dsh web` 子进程——超出了首个载体的范围：在这套启动、关闭和端口选择逻辑还没有第一个原生消费方来验证之前，就在第二个入口点中重复实现它，是不合适的。

## 提案

新增 `apps/electron`：一个私有、不发布、未签名的开发者预览版 Electron 外壳（`@deepseek-ai/dsh-app-electron`），它包裹*现有*产品，而不重新实现其中任何部分：启动时，它会把当前检出自身的 `dsh web --port 0` 源码启动器（`node --import tsx/esm apps/cli/src/bin.ts web --port 0`，与根目录 `dsh` 这条 pnpm 脚本一致）作为子进程派生出来，扫描其 stdout 以寻找 `dsh web: <url>` 就绪行，并在该 URL 上打开一个 `BrowserWindow`。关闭窗口或退出应用会向子进程发送 SIGTERM，并等待启动器自身文档记录的五秒优雅关闭窗口，超时后再发送 SIGKILL。

这个外壳所做的每一个决策——就绪行解析、派生命令、窗口安全选项和菜单模板——都是 `src/launch.ts` 中的一个纯函数，独立于 Electron 进行单元测试。`main.ts` 只负责把这些函数接入 Electron 的生命周期事件（`app.requestSingleInstanceLock`、`whenReady`、`window-all-closed`、`before-quit`、子进程事件），自身不携带任何决策逻辑。

Electron 无法直接执行 TypeScript，而且其 CLI 并不能可靠地把 Node 的 `--import` 加载器标志转发给它所启动的内置 Node 运行时。该包的 `main` 入口 `bootstrap.mjs` 通过一种变通方式解决这个问题：在动态导入 `main.ts` 之前，先调用 tsx 提供的编程式 API `tsx/esm/api` 中的 `register()` 函数——这是官方文档记录的、在没有 CLI 标志控制能力的宿主进程（Electron 主进程正是如此）中嵌入 tsx 加载器的方式。

## 考虑过的替代方案

**在 Electron 主进程内部以进程内方式启动 harness。** v1 不予采用：这要求 Electron 主进程挂载与 CLI 相同的 Cordis 树、端口选择和关闭逻辑，而目前并没有第二个已存在的原生消费方，能证明有必要先把这套逻辑从 `apps/cli` 中拆分出来。已在 `apps/electron/README.md` 中记录为后续工作。

**让 Electron 的 `main` 字段直接指向 `main.ts`，并依赖 `NODE_OPTIONS=--import tsx/esm` 或 `electron --import tsx/esm .` 来加载它。** 不予采用：Electron 主进程是否会把 Node 的 `--import` 标志（无论通过 argv 还是 `NODE_OPTIONS`）转发给其内置的 Node 运行时，取决于具体版本，且在本环境中未经验证——Electron 官方文档只说明了主进程对 `"type": "module"` ESM 的支持，并未涉及 TypeScript 加载。`tsx/esm/api` 提供的编程式 `register()` 正是官方文档记录、专门用于在没有 CLI 标志控制能力的宿主进程中嵌入 tsx 的方式，从而彻底消除这一依赖。

**发布打包构建产物（tsc/esbuild 输出），而不是直接运行 TypeScript 源码。** v1 不予采用：这是面向一个已经需要 `pnpm install` 和 `pnpm run build`（为其自身前端 `dist/`）的检出的开发者预览版载体；在还没有已打包、已签名的可分发产物来证明其必要性之前，再新增一条 Electron 专用的打包流水线为时过早。`bootstrap.mjs` 让外壳继续从源码运行，与 CLI 自身的源码执行路径保持一致。

**让 `window-all-closed` 遵循 macOS 惯例，把应用留在 Dock 中继续运行。** 不予采用：这个外壳只有一个窗口，一旦关闭就没有任何后台用途，点击 Dock 图标激活也不会重新打开窗口。在 `window-all-closed` 时退出，可以避免留下一个无法恢复的无头进程。

## 验收标准

- `apps/electron/src/launch.ts` 以纯函数形式导出 `parseWebUrlLine`、`dshSpawnArgs`、`windowOptions` 和 `menuTemplate`，并配有单元测试，覆盖就绪行格式（包括 LAN 后缀）与垃圾输入、解析出的派生命令与脚本路径、三项与安全相关的 `webPreferences`，以及菜单的结构与动作派发。
- 在 `pnpm install && pnpm run build` 成功之后，`pnpm run demo:mac`（即 `pnpm --dir apps/electron start`）会在启动器打印出的 URL 上打开一个窗口；退出应用或关闭窗口会在五秒优雅关闭窗口内，停止所派生的 `dsh web` 子进程。
- `apps/electron/README.md` 说明了构建前提条件、未签名外壳的状态，以及已知局限与后续工作（不含签名／公证、不含进程内 host 启动、不含自动更新、暂无 Dock 徽标／通知、启动冒烟测试为手动执行）。

## 风险

该外壳依赖派生子进程环境中的 `PATH` 能够解析出 `node`，因为 `dshSpawnArgs` 返回的是字面命令 `'node'`，而不是一个已解析好的解释器路径；如果某台机器只通过版本管理器安装了 `node`，而该管理器没有把它导出到由 GUI 启动的 Electron 进程的 `PATH` 中，派生就会失败，并给出一个清晰但较晚出现（即尝试打开窗口之后）的错误。对于一个仅供开发使用、其用户本就会在终端中运行 `pnpm install`／`pnpm run build` 的外壳而言，这是可以接受的，但这确实是一个真实的缺口，前文提到延后实现的进程内 host 启动能够彻底消除它。

`bootstrap.mjs` 中编程式的 tsx 注册在本环境中尚未经过端到端验证：沙箱环境无法为新增的 `electron` 开发依赖完成 `pnpm install`（受限于网络的 postinstall 二进制下载），因此启动冒烟测试（`pnpm run demo:mac` 实际打开一个窗口）尚未运行过。纯函数辅助工具的单元测试不受影响，均已通过；`apps/electron/README.md` 记录了这项人工验证缺口。
