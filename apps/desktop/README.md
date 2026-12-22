# 潜读桌面壳（Electron）

独立工作区包 `@qiandu/desktop`，作为薄本地桌面壳加载同一套本地后端进程与同一份 Web 构建产物。桌面壳只负责原生窗口生命周期、单实例锁、便携目录与外部链接转交系统浏览器，不包含任何业务逻辑；`apps/web`、`packages/shared` 与 `apps/server` 均不引入 Electron 依赖或运行时分支（见 [ADR-0002](../../docs/adr/0002-pure-web-frontend-boundary.md)）。

## 便携数据布局

打包版始终以可执行文件所在目录为便携根目录：

- `<exeDir>/data/` — 传给内嵌后端的 `QIANDU_DATA_DIR`（`db`、`books`、`derived`、`secrets`、`logs` 五个业务区）
- `<exeDir>/data/electron-user-data/` — Electron `userData`、`sessionData` 与浏览器缓存
- `<exeDir>/data/logs/desktop.log` — 桌面壳生命周期日志与启动诊断
- `<exeDir>/data/logs/server.log` — 内嵌后端 stdout/stderr 透传日志

开发态默认以仓库根目录作为便携根目录，可用 `QIANDU_DESKTOP_PORTABLE_ROOT` 或启动选项覆盖。

## 启动与退出

- **单实例**：通过 Electron 单实例锁保证只运行一个实例；重复启动会立即退出，并恢复、置顶、聚焦已有主窗口。
- **本地端口**：优先探测 `127.0.0.1:3721`；若被占用则让后端绑定 `QIANDU_PORT=0` 并通过 IPC 上报实际端口，等待 `/v1/health` 返回 200 后再加载 Web UI。
- **访问控制**：本地回环桌面会话默认注入 `QIANDU_AUTH_MODE=none`，双击即可直接打开；在父进程环境中显式设置 `QIANDU_AUTH_MODE`（或 `AUTH_MODE`）可覆盖该默认值。
- **内置 Poppler**：打包资源中检测到 `resources/poppler/pdftoppm(.exe)`、`resources/poppler/bin/pdftoppm(.exe)` 或 `resources/poppler/Library/bin/pdftoppm(.exe)` 时自动注入 `QIANDU_PDFTOPPM_PATH`；未内置时不设置该变量，回退到父进程环境或系统 `PATH`。
- **窗口导航**：同源页面与 hash 路由留在桌面窗口内；外部 `http`/`https` 链接交给系统默认浏览器打开；其他协议一律拦截。
- **关闭即退出**：不常驻系统托盘。关闭主窗口或触发应用退出时，通过 IPC 通知后端优雅停机（收尾 SQLite 与 ACP 子进程），超时后兜底清理进程树（Windows 使用 `taskkill /T /F`，POSIX 终止进程组），随后彻底退出。

## 本地开发

```sh
pnpm install --frozen-lockfile
pnpm build:shared
pnpm build
pnpm --filter @qiandu/desktop build
pnpm --filter @qiandu/desktop exec electron .
```

测试（无需 Electron 图形界面，使用真实进程与本地回环端口）：

```sh
pnpm exec vitest run apps/desktop
```
