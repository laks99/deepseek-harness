# `@deepseek-ai/dsh-app-electron`

[English](README.md) | 中文

这是一个未签名的开发者预览版 Electron 外壳，用于在原生 macOS 窗口中打开 `dsh web` UI。它不会运行自己的一份 harness 副本：启动时，它会把当前检出的 `dsh web --port 0` 源码启动器作为子进程派生出来，等待其打印出就绪 URL，并在该处打开一个 `BrowserWindow`。关闭窗口或退出应用会停止该子进程。进程内 host 启动（不派生子进程）是已记录的后续工作，不属于本包范围。

本包是私有且不发布的——它是本地开发用的载体，不是可分发的应用。

## 运行

在仓库根目录下，使用完整检出：

```sh
pnpm install
pnpm run build   # builds packages/*/*/lib and the apps/web frontend dist
pnpm run demo:mac
```

`pnpm run build` 是必需的：启动器会提供已构建的 `apps/web` 前端 `dist/`；如果它缺失，启动器会以自身的错误信息（`web-app: frontend dist not built; run pnpm run build from the repository root first`）大声失败。本包不会再自行添加一次 dist 存在性检查——该失败已经由启动器负责。

`pnpm run demo:mac` 会运行 `pnpm --dir apps/electron start`，后者运行 `electron .`。Electron 的主进程无法直接执行 TypeScript，因此本包的 `main` 入口 `bootstrap.mjs` 会在加载 `main.ts` 之前，以进程内方式注册 `tsx` 的 ESM 加载器钩子——具体为何与 CLI 及其测试所用的 `node --import tsx/esm` 调用方式不同，请参见 `bootstrap.mjs` 中的注释。

### 安装故障排查：`Electron failed to install correctly`

如果 `pnpm run demo:mac` 一启动就报错 `Error: Electron failed to install correctly, please delete node_modules/electron and try installing again`，说明 postinstall 下载二进制文件时，在本地 `@electron/get` 缓存（macOS 上是 `~/Library/Caches/electron`）中留下了一个被截断的 zip 文件。`install.js` 会直接信任已缓存的压缩包，不会重新校验，因此每次重新运行都会静默复用这个被截断的文件，并以退出码 0 结束，但从未写入 `dist/version` 或 `path.txt`——而这两个文件正是 Electron 自身加载器所需要的，也正是该错误信息所指出的症状。请清除缓存条目并重新安装：

```sh
rm -rf ~/Library/Caches/electron
pnpm --dir apps/electron install
```

CI 完全不会下载该二进制文件——没有任何任务会打开窗口——因此其工作流设置了 `ELECTRON_SKIP_BINARY_DOWNLOAD`。

## 状态

未签名的开发者外壳，仅支持 macOS。没有代码签名身份，没有公证，也没有已打包的 `.app` 可分发产物——只能通过 `electron .` 从源码检出运行。

## 安全

该窗口加载的是一个实时、面向网络的 `dsh web` 页面，其中包含渲染出的 agent/模型输出，这些内容并非完全可信。`windowOptions()` 禁用了 Node 集成、隔离了 preload 上下文，并启用了 Chromium 的渲染器沙箱（见"测试"一节）。`main.ts` 还会拒绝所有 `window.open` 式弹窗，将顶层页面导航限制在已加载的 `dsh web` 源上——页面自身的 `loadURL` 调用不受该同源检查约束，因为只有在此之后的页内导航（点击链接、脚本设置 `location.href`）才可能指向别处——并把同一检查应用到 `will-redirect`，因为对同源导航作出响应的重定向不会再次触发 `will-navigate`。窗口所属的 session 还会拒绝所有权限请求（摄像头、麦克风、地理位置、通知），而 Electron 默认是放行这些请求的。

任何被拒绝的目标都会在系统浏览器中打开，而不会替换外壳窗口的内容，但前提是它必须是 `http:` 或 `https:` URL。`shell.openExternal` 会把其他任何 scheme 交给操作系统上注册处理该 scheme 的程序，因此页面内容中的 `file:`、`smb:` 或自定义 scheme 链接会读取本地文件、挂载远程共享，或启动第三方应用；这类目标会被丢弃，并在 stderr 上留下一行记录。

## 测试

`src/launch.ts` 以纯函数形式承载这个外壳所做的每一个决策（就绪行解析、启动器派生命令、等待并停止启动器子进程、同源与外部 URL 导航检查、窗口与菜单配置），并配有单元测试——`pnpm vitest run apps/electron` 对它们的语句/分支/行/函数覆盖率均达到 100%。这个数字是本地测量的，并非由关卡强制：CI 的覆盖率关卡覆盖的是 `packages/*/*/src`，而 `apps/` 不在其中。`main.ts` 只是把这些辅助函数接入 Electron 生命周期事件，自身不携带任何需要单独做单元测试的逻辑。

真正打开一个窗口（即 `pnpm run demo:mac` 启动冒烟测试）需要真实的显示器和已下载的 Electron 二进制文件，因此它**不属于**任何自动化关卡——修改 `main.ts` 或窗口／菜单相关辅助函数后，请手动验证：确认启动器子进程出现在进程列表中、其端口能响应 HTTP 请求、存在一个 `Electron Helper (Renderer)` 进程，并且向 Electron 进程发送 `SIGTERM` 会在其五秒优雅关闭窗口内让整棵进程树（包括启动器子进程——普通 `child_process` 不会在父进程退出时向孤儿进程传播信号）一并退出。辅助函数的单元测试才是本包在 CI 中可验证的部分。

## 已知局限与后续工作

- 没有代码签名或公证——需要付费的 Apple 开发者证书；与本包的代码无关。
- 没有进程内 host 启动——每次启动都会把 CLI 的源码启动器作为子进程派生出来，而不是直接在 Electron 主进程中挂载 harness 的 Cordis 树。
- 没有自动更新机制。
- 没有 Dock 徽标或原生通知。
- 没有已打包、可分发的 `.app`——仅支持源码检出方式（`electron .`），与上文未签名外壳的状态一致。
- 启动冒烟测试为手动执行（见「测试」一节）——目前还没有无头显示的 CI 通道来实际运行 `BrowserWindow`。
