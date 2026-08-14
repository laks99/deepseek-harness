# Agent Note: dsh web UI 的 Electron 外壳载体

Status: proposed

[English](2026-08-14-electron-shell-carrier.md) | 中文

## 问题

dsh 提供了一个本地 Web UI（`dsh web`），但没有桌面应用程序。如今，想要一个常驻、在 Dock 中可见、具有原生观感窗口的用户，必须让一个终端持续运行着 `dsh web`，并让浏览器标签页指向其打印出的 URL——这里没有单一的可启动应用，没有原生窗口外框，也没有菜单栏集成。

完全原生重写——即让 Electron 主进程直接在进程内启动 harness 的 Cordis 树，而不再另外派生一个 `dsh web` 子进程——超出了首个载体的范围：在这套启动、关闭和端口选择逻辑还没有第一个原生消费方来验证之前，就在第二个入口点中重复实现它，是不合适的。

## 提案

新增 `apps/electron`：一个私有、不发布、未签名的开发者预览版 Electron 外壳（`@deepseek-ai/dsh-app-electron`），它包裹*现有*产品，而不重新实现其中任何部分：启动时，它会把当前检出自身的 `dsh web --port 0` 源码启动器（`node --import tsx/esm apps/cli/src/bin.ts web --port 0`，与根目录 `dsh` 这条 pnpm 脚本一致）作为子进程派生出来，扫描其 stdout 以寻找 `dsh web: <url>` 就绪行，并在该 URL 上打开一个 `BrowserWindow`。关闭窗口、退出应用，或进程级别的 `SIGTERM`/`SIGINT`（来自监督进程、`pkill`，或终端 Ctrl+C）都会汇入同一条优雅关闭路径：向子进程发送 SIGTERM，并等待最多五秒钟启动器自身文档记录的关闭过程，超时后再发送 SIGKILL。

这个外壳所做的每一个决策——就绪行解析、派生命令、等待并停止启动器子进程、同源导航检查、窗口安全选项和菜单模板——都是 `src/launch.ts` 中的一个纯函数，独立于 Electron 进行单元测试。`waitForReadyUrl` 和子进程关闭控制器（`createChildStopper`）接收的是一个最小化的 `ChildProcessLike` 接口，而不是真正的 `child_process.ChildProcess`，因此它们的测试可以用一个伪造进程来驱动跨分片边界的就绪行、超时、退出、错误，以及并发／重复的关闭调用，而无需真正派生任何进程。`main.ts` 只负责把这些函数接入 Electron 的生命周期事件（`app.requestSingleInstanceLock`、`whenReady`、`window-all-closed`、`before-quit`、`SIGTERM`/`SIGINT`、子进程事件），自身不携带任何决策逻辑。

Electron 无法直接执行 TypeScript，而且其 CLI 并不能可靠地把 Node 的 `--import` 加载器标志转发给它所启动的内置 Node 运行时。该包的 `main` 入口 `bootstrap.mjs` 通过一种变通方式解决这个问题：在动态导入 `main.ts` 之前，先调用 tsx 提供的编程式 API `tsx/esm/api` 中的 `register()` 函数——这是官方文档记录的、在没有 CLI 标志控制能力的宿主进程（Electron 主进程正是如此）中嵌入 tsx 加载器的方式。这一点现已经过端到端验证（见"风险"一节）：启动冒烟测试确实能打开真实窗口、提供 harness 服务，并干净地完成关闭。

第一次真正的启动冒烟测试（在修复了沙箱环境的 Electron 安装之后——见"风险"一节）暴露出三个正确性缺陷和一项缺失的安全控制，均已在同一变更中修复：

- `dialog.showErrorBox`没有关闭回调，而未处理的原生对话框可能会在 macOS 上无限期推迟 `app.quit()`——致命的启动失败会弹出一个没有人去点击的对话框，导致进程挂起而不是退出。现在，每条致命路径都会无条件地把原因写入 stderr（这样无头调用方无论对话框是否存在都能看到原因），然后通过统一的 `reportFatal` 辅助函数，在一个有限的 3 秒窗口后用 `app.exit()`（而不是 `app.quit()`）强制退出。
- Node 对 `SIGTERM`/`SIGINT` 的默认处理方式是立即终止，这会完全跳过 `before-quit`，并让启动器子进程变成孤儿进程（普通 `child_process` 不会在父进程退出时向孤儿进程传播信号）。`main.ts` 现在会把这两个信号都路由到 `app.quit()`，与 CLI 自身的 SIGINT/SIGTERM 处理方式保持一致。
- 该窗口此前没有任何导航防护：渲染出的 agent/模型输出并非完全可信，而默认允许弹窗或允许顶层导航到攻击者可控的源，正是 Electron 安全检查清单明确指出的疏漏。现在 `setWindowOpenHandler` 会拒绝所有弹窗（转而在系统浏览器中打开目标），并且一个 `will-navigate` 防护会把顶层导航限制在已加载的 `dsh web` 源上（`isSameOrigin`，已做单元测试），任何其他源同样会在系统浏览器中打开。
- `openConfig` 此前用 `process.env.DSH_HOME ?? join(homedir(), '.dsh')` 来解析 `$DSH_HOME`，这会把空字符串形式的覆盖值原样传给 `shell.openPath('')`，而不是把它当作未设置处理。现已改为使用 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome()`——harness 自身对这一优先级（显式覆盖、其次是非空白的 `$DSH_HOME`、最后是 `~/.dsh`）的唯一权威实现——如今它是一个真正的运行时依赖，而非开发依赖，因此不会与任务简介中 `electron`+`vitest` 的开发依赖列表冲突。
- 在 `mainWindow` 仍为 undefined 期间（即第一个窗口出现之前长达数秒的启动窗口期），`second-instance` 此前是一个静默的空操作——在启动期间进行第二次启动不会带来任何前置效果。现在它会立即调用 `app.focus({ steal: true })`，并设置一个待处理的聚焦标志位，`boot()` 一旦创建出窗口就会消费该标志位，因此"第二次启动会聚焦窗口"这一要求在整个启动期间都成立，而不仅仅是启动成功之后。

## 考虑过的替代方案

**在 Electron 主进程内部以进程内方式启动 harness。** v1 不予采用：这要求 Electron 主进程挂载与 CLI 相同的 Cordis 树、端口选择和关闭逻辑，而目前并没有第二个已存在的原生消费方，能证明有必要先把这套逻辑从 `apps/cli` 中拆分出来。已在 `apps/electron/README.md` 中记录为后续工作。

**让 Electron 的 `main` 字段直接指向 `main.ts`，并依赖 `NODE_OPTIONS=--import tsx/esm` 或 `electron --import tsx/esm .` 来加载它。** 不予采用：Electron 主进程是否会把 Node 的 `--import` 标志（无论通过 argv 还是 `NODE_OPTIONS`）转发给其内置的 Node 运行时，取决于具体版本——Electron 官方文档只说明了主进程对 `"type": "module"` ESM 的支持，并未涉及 TypeScript 加载。`tsx/esm/api` 提供的编程式 `register()` 正是官方文档记录、专门用于在没有 CLI 标志控制能力的宿主进程中嵌入 tsx 的方式，从而彻底消除这一依赖，如今也已验证可正常工作。

**发布打包构建产物（tsc/esbuild 输出），而不是直接运行 TypeScript 源码。** v1 不予采用：这是面向一个已经需要 `pnpm install` 和 `pnpm run build`（为其自身前端 `dist/`）的检出的开发者预览版载体；在还没有已打包、已签名的可分发产物来证明其必要性之前，再新增一条 Electron 专用的打包流水线为时过早。`bootstrap.mjs` 让外壳继续从源码运行，与 CLI 自身的源码执行路径保持一致。

**让 `window-all-closed` 遵循 macOS 惯例，把应用留在 Dock 中继续运行。** 不予采用：这个外壳只有一个窗口，一旦关闭就没有任何后台用途，点击 Dock 图标激活也不会重新打开窗口。在 `window-all-closed` 时退出，可以避免留下一个无法恢复的无头进程。

**通过 `process.execPath` 搭配 `ELECTRON_RUN_AS_NODE=1` 来派生启动器，而不是依赖从 `PATH` 解析出的字面命令 `'node'`。** 在调查下文的 PATH 风险时曾考虑过这个方案（Electron 自身的二进制文件总是存在，可以彻底消除 PATH 依赖），但随后基于实测证据予以否决：Electron 33.4.11 内置的是 Node v20.18.3（`ELECTRON_RUN_AS_NODE=1 <electron 二进制文件> --version`），低于本仓库 `^22.19.0 || >=24.0.0` 的 engines 要求。在不受支持的旧版 Node 下运行 harness，等于是用一个已被证实的版本兼容性问题，去换取一个假设性的 PATH 问题。

**把 `waitForReadyUrl` 和子进程关闭逻辑保留在 `main.ts` 内联实现。** 审查后予以否决：对话框／退出挂起问题，以及超时路径上的 stdout 监听器泄漏，正是藏在这里，之所以未被发现，是因为 `main.ts` 中没有任何单元测试。现已通过 `ChildProcessLike` 接口把两者抽取到 `src/launch.ts` 中，使它们都可以用伪造进程直接测试；监听器泄漏（超时分支没有像退出／错误／成功路径那样调用共享的清理函数）是被一个"超时触发后应剩零个监听器"的断言测试发现的，而不是靠代码审查看出来的。

## 验收标准

- `apps/electron/src/launch.ts` 以纯函数／可测试函数的形式导出 `parseWebUrlLine`、`dshSpawnArgs`、`windowOptions`、`menuTemplate`、`waitForReadyUrl`、`createChildStopper` 和 `isSameOrigin`，并配有单元测试，覆盖：就绪行格式（包括 LAN 后缀）与垃圾输入；解析出的派生命令与脚本路径；三项与安全相关的 `webPreferences`；菜单的结构与动作派发；跨分片边界及跨无关行的就绪判定；带监听器移除断言的超时；就绪前退出；派生／运行时错误事件；并发与重复调用下的关闭幂等性；优雅关闭后升级为 SIGKILL；以及同源／跨源导航目标。
- 在 `pnpm install && pnpm run build` 成功之后，`pnpm run demo:mac`（即 `pnpm --dir apps/electron start`）会在启动器打印出的 URL 上打开一个窗口；启动器子进程的端口通过 HTTP 提供应用服务；退出应用、关闭窗口，或向 Electron 进程发送 `SIGTERM`，都会在五秒优雅关闭窗口内停止所派生的 `dsh web` 子进程，且不留下任何孤儿进程。
- `apps/electron/README.md` 说明了构建前提条件、未签名外壳的状态、窗口打开／导航方面的安全控制，以及已知局限与后续工作（不含签名／公证、不含进程内 host 启动、不含自动更新、暂无 Dock 徽标／通知、启动冒烟测试为手动执行）。

## 风险

该外壳依赖派生子进程环境中的 `PATH` 能够解析出 `node`，因为 `dshSpawnArgs` 返回的是字面命令 `'node'`，而不是一个已解析好的解释器路径（上文的 `ELECTRON_RUN_AS_NODE` 替代方案是基于实测证据被否决的，而不仅仅是被考虑过）；如果某台机器只通过版本管理器安装了 `node`，而该管理器没有把它导出到由 GUI 启动的 Electron 进程的 `PATH` 中，派生就会失败，并给出一个清晰但较晚出现（即尝试打开窗口之后）的错误。对于一个仅供开发使用、其用户本就会在终端中运行 `pnpm install`／`pnpm run build` 的外壳而言，这是可以接受的，但这确实是一个真实的缺口，前文提到延后实现的进程内 host 启动能够彻底消除它。

启动冒烟测试如今已经过端到端验证，包括本节最初无法排除的那种失败模式。沙箱环境最初的 `electron` 安装虽然完整解压出了 `dist/Electron.app`，却从未写入 `dist/version`／`path.txt`——这是 `install.js` 最后写入的两个文件——原因是本地 `@electron/get` 缓存（`~/Library/Caches/electron`）中的一个被截断的 zip 文件被直接信任而未重新校验，导致每次重新运行 `install.js` 都会静默复用这个被截断的压缩包，并以退出码 0 结束却未真正完成安装。清除该缓存条目并重新安装后，问题得到修复（`apps/electron/README.md` 已将确切症状与修复方法记录为一条安装故障排查说明）。在拥有可用二进制文件之后，多次运行 `pnpm run demo:mac` 并在进程级别进行了验证：启动器子进程出现在进程列表中，其端口以 HTTP 200 响应并返回真实的应用外壳；一个 `Electron Helper (Renderer)` 进程证明了确实存在真实的 `BrowserWindow`；向 Electron 进程发送 `SIGTERM` 会在一秒内（远低于五秒的宽限窗口）让整棵进程树——包括启动器子进程——一并退出，且不留下孤儿进程。
