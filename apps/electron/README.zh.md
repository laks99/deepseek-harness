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

## 状态

未签名的开发者外壳，仅支持 macOS。没有代码签名身份，没有公证，也没有已打包的 `.app` 可分发产物——只能通过 `electron .` 从源码检出运行。

## 测试

`src/launch.ts` 以纯函数形式承载这个外壳所做的每一个决策（就绪行解析、启动器派生命令、窗口与菜单配置），并配有单元测试——`pnpm vitest run apps/electron` 对它们的语句/行/函数覆盖率均达到 100%。`main.ts` 只是把这些辅助函数接入 Electron 生命周期事件，自身不携带任何需要单独做单元测试的逻辑。

真正打开一个窗口（即 `pnpm run demo:mac` 启动冒烟测试）需要真实的显示器和已下载的 Electron 二进制文件，因此它**不属于**任何自动化关卡——修改 `main.ts` 或窗口／菜单相关辅助函数后，请手动验证。辅助函数的单元测试才是本包在 CI 中可验证的部分。

## 已知局限与后续工作

- 没有代码签名或公证——需要付费的 Apple 开发者证书；与本包的代码无关。
- 没有进程内 host 启动——每次启动都会把 CLI 的源码启动器作为子进程派生出来，而不是直接在 Electron 主进程中挂载 harness 的 Cordis 树。
- 没有自动更新机制。
- 没有 Dock 徽标或原生通知。
- 没有已打包、可分发的 `.app`——仅支持源码检出方式（`electron .`），与上文未签名外壳的状态一致。
- 启动冒烟测试为手动执行（见「测试」一节）——目前还没有无头显示的 CI 通道来实际运行 `BrowserWindow`。
