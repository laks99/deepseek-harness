# Agent Note: dsh web UI 的 Electron 外壳载体

Status: implemented

[English](2026-08-14-electron-shell-carrier.md) | 中文

## 问题

dsh 提供了一个本地 Web UI（`dsh web`），但没有桌面应用程序。如今，想要一个常驻、在 Dock 中可见、具有原生观感窗口的用户，必须让一个终端持续运行着 `dsh web`，并让浏览器标签页指向其打印出的 URL——这里没有单一的可启动应用，没有原生窗口外框，也没有菜单栏集成。

完全原生重写——即让 Electron 主进程直接在进程内启动 harness 的 Cordis 树，而不再另外派生一个 `dsh web` 子进程——超出了首个载体的范围：在这套启动、关闭和端口选择逻辑还没有第一个原生消费方来验证之前，就在第二个入口点中重复实现它，是不合适的。

## 决策

`apps/electron`（`@deepseek-ai/dsh-app-electron`）是一个私有、不发布、未签名的开发者预览版 Electron 外壳，它包裹*现有*产品，而不重新实现其中任何部分：启动时，它会把当前检出自身的 `dsh web --port 0` 源码启动器（`node --import tsx/esm apps/cli/src/bin.ts web --port 0`，与根目录 `dsh` 这条 pnpm 脚本一致）作为子进程派生出来，扫描其 stdout 以寻找 `dsh web: <url>` 就绪行，并在该 URL 上打开一个 `BrowserWindow`。关闭窗口、退出应用，或进程级别的 `SIGTERM`/`SIGINT`（来自监督进程、`pkill`，或终端 Ctrl+C）都会汇入同一条优雅关闭路径：向子进程发送 SIGTERM，并等待最多五秒钟启动器自身文档记录的关闭过程，超时后再发送 SIGKILL。

这个外壳所做的每一个决策——就绪行解析、派生命令、等待并停止启动器子进程、同源与外部 URL 导航检查、窗口安全选项和菜单模板——都是 `src/launch.ts` 中的一个纯函数，独立于 Electron 进行单元测试。`waitForReadyUrl` 和子进程关闭控制器（`createChildStopper`）接收的是一个最小化的 `ChildProcessLike` 接口，而不是真正的 `child_process.ChildProcess`，因此它们的测试可以用一个伪造进程来驱动跨分片边界的就绪行、超时、退出、错误，以及并发／重复的关闭调用，而无需真正派生任何进程。`main.ts` 只负责把这些函数接入 Electron 的生命周期事件（`app.requestSingleInstanceLock`、`whenReady`、`window-all-closed`、`before-quit`、`SIGTERM`/`SIGINT`、子进程事件），自身不携带任何决策逻辑。

Electron 无法直接执行 TypeScript，而且其 CLI 并不能可靠地把 Node 的 `--import` 加载器标志转发给它所启动的内置 Node 运行时。该包的 `main` 入口 `bootstrap.mjs` 会在动态导入 `main.ts` 之前，先调用 tsx 提供的编程式 API `tsx/esm/api` 中的 `register()`——这是官方文档记录的、在没有 CLI 标志控制能力的宿主进程中嵌入 tsx 加载器的方式。

### 窗口安全

该窗口加载的是一个实时、面向网络的页面，其内容包含渲染出的 agent／模型输出，并非完全可信。渲染进程以 `contextIsolation`、禁用 Node 集成、启用 Chromium 沙箱的方式运行；而在 Electron 默认放行的每一处，`webContents` 都改为默认拒绝：`setWindowOpenHandler` 拒绝所有弹窗；`will-navigate` 与 `will-redirect` 共用同一个防护，把顶层导航限制在已加载的 `dsh web` 源上（对同源导航作出响应的重定向不会再次触发 `will-navigate`，因此只防护后者会让重定向目标在外壳窗口中加载）；窗口所属 session 的权限请求处理器拒绝所有摄像头、麦克风、地理位置和通知请求。

被拒绝的目标会交给系统浏览器打开，但必须先通过 `isSafeExternalUrl`，它只接受 `http:` 和 `https:`。`shell.openExternal` 会把其他任何 scheme 交给操作系统上注册处理该 scheme 的程序，因此页面内容中一个未经过滤的 `file:`、`smb:` 或自定义 scheme 链接会读取本地文件、挂载远程共享，或启动第三方应用；这类目标改为被丢弃，并在 stderr 上留下一行记录。

### 致命路径与退出

`reportFatal` 是唯一的致命路径：它无条件地把原因写入 stderr，随即设定一个有上限的 `app.exit(1)` 期限，启动子进程的关闭流程，最后才显示错误对话框。这个顺序本身就是全部保证所在。`dialog.showErrorBox` 没有关闭回调，会一直阻塞到被关闭为止，而未处理的原生对话框可能在 macOS 上无限期推迟 `app.quit()`；因此若在对话框之后才设定期限，倒计时要等到有人关闭对话框才开始——而这恰恰是它本该覆盖的场景；若在对话框之后才启动关闭流程，只要对话框无人理会，启动器子进程就会一直运行下去。出于同样的原因，这里使用 `app.exit()` 而不是 `app.quit()`。

对称地，退出永远不会被报告成一次失败。启动过程中退出会向启动器子进程发送 SIGTERM，从而使待完成的就绪等待与待完成的 `loadURL` 被拒绝；启动失败路径、启动后的子进程退出处理器，以及最外层的 `whenReady().then(boot).catch(...)` 都会先检查同一个 `quitting` 标志位，因此一次干净的退出既不会弹出错误对话框，也不会以非零码退出。

### 发布族成员资格

`dsh` 发布族会整体 glob 匹配 `apps/*`，因此一个私有载体包本会被发现为可发布成员，并在 `release:pack` 时因载荷策略（发布源码、缺少 `files` 字段）而失败，而不是因为它本就不属于该族而被排除。`ReleaseFamily.members()` 会丢弃每一个声明了 `"private": true` 的清单，这一点无需任何名单来解释：npm 根本无法发布私有包。反向的约束由 `scripts/check-workspace-constraints.ts` 负责，它通过具名的 `privateAppPackages` 名单，继续充当"本应发布的包不得声明为私有"这一要求的显式失败关卡。

## 考虑过的替代方案

**在 Electron 主进程内部以进程内方式启动 harness。** v1 不予采用：这要求 Electron 主进程挂载与 CLI 相同的 Cordis 树、端口选择和关闭逻辑，而目前并没有第二个已存在的原生消费方，能证明有必要先把这套逻辑从 `apps/cli` 中拆分出来。已在 `apps/electron/README.md` 中记录为后续工作。

**让 Electron 的 `main` 字段直接指向 `main.ts`，并依赖 `NODE_OPTIONS=--import tsx/esm` 或 `electron --import tsx/esm .` 来加载它。** 不予采用：Electron 主进程是否会把 Node 的 `--import` 标志（无论通过 argv 还是 `NODE_OPTIONS`）转发给其内置的 Node 运行时，取决于具体版本——Electron 官方文档只说明了主进程对 `"type": "module"` ESM 的支持，并未涉及 TypeScript 加载。`tsx/esm/api` 提供的编程式 `register()` 正是官方文档记录、专门用于在没有 CLI 标志控制能力的宿主进程中嵌入 tsx 的方式，从而彻底消除这一依赖，并已验证可正常工作。

**发布打包构建产物（tsc/esbuild 输出），而不是直接运行 TypeScript 源码。** v1 不予采用：这是面向一个已经需要 `pnpm install` 和 `pnpm run build`（为其自身前端 `dist/`）的检出的开发者预览版载体；在还没有已打包、已签名的可分发产物来证明其必要性之前，再新增一条 Electron 专用的打包流水线为时过早。`bootstrap.mjs` 让外壳继续从源码运行，与 CLI 自身的源码执行路径保持一致。

**让 `window-all-closed` 遵循 macOS 惯例，把应用留在 Dock 中继续运行。** 不予采用：这个外壳只有一个窗口，一旦关闭就没有任何后台用途，点击 Dock 图标激活也不会重新打开窗口。在 `window-all-closed` 时退出，可以避免留下一个无法恢复的无头进程。

**通过 `process.execPath` 搭配 `ELECTRON_RUN_AS_NODE=1` 来派生启动器，而不是依赖从 `PATH` 解析出的字面命令 `'node'`。** 此处未采用，但已不再被否证：在 Electron 33 上，这一方案因实测证据而失败，因为那条版本线内置的是 Node v20.18.3，低于本仓库 `^22.19.0 || >=24.0.0` 的 engines 要求。Electron 43 内置的是 v24.18.1，满足该要求，因此这一替换如今会消除下文的 `PATH` 风险，而不再是用它换取一个版本兼容性问题。之所以延后而不是并入这次版本升级：更换运行 harness 的解释器是一项行为变更，理应有属于它自己的冒烟证据，而不是作为一次开发依赖范围调整的副作用。

**在发布族中用名单排除 `@deepseek-ai/dsh-app-electron`，仿照 `check-workspace-constraints.ts` 的 `privateAppPackages`。** 不予采用：按名字维护的名单必须随每一个未来的私有载体包一起更新，而且完全说明不了该包*为什么*被排除。`"private": true` 已经在清单中承载了这一事实，npm 也会强制执行它，因此发布族改为直接读取清单。

**把 `waitForReadyUrl` 和子进程关闭逻辑保留在 `main.ts` 内联实现。** 审查后予以否决：对话框／退出挂起问题，以及超时路径上的 stdout 监听器泄漏，正是藏在这里，之所以未被发现，是因为 `main.ts` 中没有任何单元测试。现已通过 `ChildProcessLike` 接口把两者抽取到 `src/launch.ts` 中，使它们都可以用伪造进程直接测试；监听器泄漏（超时分支没有像退出／错误／成功路径那样调用共享的清理函数）是被一个"超时触发后应剩零个监听器"的断言测试发现的，而不是靠代码审查看出来的。

## 后果

`src/launch.ts` 承载了全部可测试面——`parseWebUrlLine`、`dshSpawnArgs`、`windowOptions`、`menuTemplate`、`waitForReadyUrl`、`createChildStopper`、`isSameOrigin`、`isSafeExternalUrl`——语句、分支、行与函数覆盖率均为 100%；由于 `apps/` 不在受约束的 `packages/*/*/src` 覆盖率关卡范围内，这一数字是本地测量的，而非由关卡强制。`main.ts` 按设计没有单元测试：其中每一行要么是生命周期接线，要么是对上述辅助函数的调用。

这样留下未被固定的，正是只有真实显示器才能验证的那部分。打开窗口是一次手动启动冒烟测试（`pnpm run demo:mac`），已在进程级别验证：启动器子进程出现在进程列表中，其由操作系统分配的端口以 HTTP 200 响应并返回真实的应用外壳；一个 `Electron Helper (Renderer)` 进程证明了确实存在真实的 `BrowserWindow`；向 Electron 进程发送 `SIGTERM` 会在一秒内让整棵进程树——包括启动器子进程，且不留孤儿进程——一并退出，远在五秒宽限窗口之内。目前没有无头显示的 CI 通道，因此在修改 `main.ts` 或窗口与菜单辅助函数之后，需要手动重新执行这项验证。

该外壳依赖派生子进程环境中的 `PATH` 能够解析出 `node`，因为 `dshSpawnArgs` 返回的是字面命令 `'node'`。如果某台机器只通过版本管理器安装了 `node`，而该管理器没有把它导出到由 GUI 启动的 Electron 进程的 `PATH` 中，派生就会失败，并给出一个清晰但较晚出现（即尝试打开窗口之后）的错误。对于一个仅供开发使用、其用户本就会在终端中运行 `pnpm install`／`pnpm run build` 的外壳而言，这是可以接受的；而上文的 `ELECTRON_RUN_AS_NODE` 替换方案一旦被采纳，就能消除这一风险。

Electron 二进制文件是一个约 100 MB、按平台下载的产物，由 postinstall 拉取，而 CI 从不需要它——没有任何 CI 任务会打开窗口——因此 CI 设置了 `ELECTRON_SKIP_BINARY_DOWNLOAD`。在本地，这次下载有一个值得认识的已知故障：`install.js` 会直接信任 `~/Library/Caches/electron` 中的缓存压缩包而不重新校验，因此一个被先前中断的下载截断的 zip 会在每次重新运行时被静默复用，以退出码 0 结束却从未写入 `dist/version` 或 `path.txt`——这正是 Electron 自身加载器所需的两个文件。其症状是 `Error: Electron failed to install correctly`；清除该缓存条目并重新安装即可修复，此方法已记录在 `apps/electron/README.md` 中。
