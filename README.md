# Qiandu（潜读）

面向单人自部署场景的 AI 辅助 PDF 精读工具，围绕**阅读意图**、**原文定位**、**锚定笔记**、**知识图谱**与**间隔复习**构建。

> 本项目采用 [GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE) 协议开源。

## 核心特性

- **双阅读模式**
  - **认知理解**：伴读、检查点与间隔复习（FSRS），围绕论点单元推进理解并可从中断会话恢复。
  - **阅读体悟**：读中零主动打断，首次进入提供非阻塞进入卡，读后可基于真实痕迹（批注、划线或停顿点）发起开放式体悟对话。
- **双轨文字层与可复验锚点**
  - 区分 PDF 原生文字层（`native`）与扫描件 OCR 文字层（`ocr`，支持 PaddleOCR），偏移与坐标互不混算。
  - 划线、批注与体悟卡统一为可复验的锚定笔记，支持整章感想的章级锚点。
- **知识图谱与间隔复习**
  - 提供只读知识图谱视图，按阅读单元与概念关系组织复习队列与配额调度。
- **单人自托管与隐私控制**
  - 基于 SQLite 与本地独立数据卷（`QIANDU_DATA_DIR`）运行，无需外部数据库。
  - 支持按书设置原文外发授权；未授权的书籍仍可完整阅读与记笔记。
  - 敏感凭据（LLM API Key、OCR Key、ACP 凭据等）通过主密钥加密存储。

## 技术栈

- **运行时**：Node.js `>= 24.0.0`、`pnpm 11.7.0`
- **后端**：TypeScript、SQLite（单机嵌入式）、`pdfjs-dist`、`undici`
- **前端**：React 19、Vite 8、Tailwind CSS 4、Radix UI、Lucide、`pdfjs-dist`
- **代码质量**：TypeScript、ESLint、Prettier、Vitest、自定义架构门禁与 Chromium 端到端烟测

## 目录结构

```text
.
├── apps/
│   ├── server/       # HTTP API、SQLite 存储、OCR/LLM/ACP 网关与静态资源托管
│   └── web/          # React + Vite 前端阅读工作台
├── packages/
│   └── shared/       # 前后端共享类型与契约
├── docs/             # API 契约、架构决策记录（ADR）与设计说明
├── scripts/          # 构建、验证、诊断与端到端测试脚本
├── .env.example      # 环境变量示例
└── LICENSE           # AGPL-3.0 协议
```

## 环境要求

- **Node.js**：`>= 24.0.0`
- **pnpm**：`11.7.0`（可通过 Corepack 启用：`corepack enable`）
- **可选系统工具**（扫描 PDF 处理与端到端浏览器测试需要）：
  - `poppler-utils`（提供 `pdftoppm` 等工具）
  - `fonts-noto-cjk`（中文字体支持）

## 快速启动

1. **安装依赖**

   ```bash
   pnpm install --frozen-lockfile
   ```

2. **配置环境变量**

   ```bash
   cp .env.example .env
   ```

   按需修改 `.env` 中的监听地址、端口与数据目录。切勿提交真实 `.env` 或密钥文件。

3. **开发模式**

   ```bash
   pnpm dev
   ```

4. **生产构建与启动**

   ```bash
   pnpm build
   pnpm start
   ```

   默认监听 `http://127.0.0.1:3721`，单端口同时提供 API 与前端页面。

   首次启动在 `QIANDU_AUTH_MODE=password`（默认）且数据库为空时，可通过 Web 页面完成管理员初始化，也可通过环境变量 `QIANDU_OWNER_USERNAME` 与 `QIANDU_OWNER_PASSWORD` 进行无头初始化。

### Docker Compose 自托管

```bash
PUID=$(id -u) PGID=$(id -g) docker compose up -d --build
```

默认监听 `http://localhost:3721`，数据持久化于 `./data:/data`；容器启动时按 `PUID`/`PGID`（默认 `1000:1000`）自动修正宿主机挂载目录属主并设置 `secrets/` 为 `0700`，随后通过 `gosu` 降权为非 root 进程运行。`docker-compose.yml` 默认开启 `QIANDU_AUTH_MODE=password`，首次打开 Web 页面完成管理员密码初始化（或通过 `QIANDU_OWNER_USERNAME` / `QIANDU_OWNER_PASSWORD` 无头注入）。

## 环境变量

常用变量如下（完整示例见 [.env.example](./.env.example)）：

| 变量                    | 默认值      | 说明                                                                                            |
| ----------------------- | ----------- | ----------------------------------------------------------------------------------------------- |
| `QIANDU_HOST`           | `127.0.0.1` | 服务端监听地址                                                                                  |
| `QIANDU_PORT`           | `3721`      | 单端口 HTTP 监听端口                                                                            |
| `QIANDU_DATA_DIR`       | `./data`    | 独立数据目录（包含数据库、书籍、派生数据、密钥与日志）                                          |
| `QIANDU_AUTH_MODE`      | `password`  | `password`（单用户密码，Argon2id）或 `none`（仅限可信内网）                                     |
| `QIANDU_MASTER_KEY`     | 自动生成    | 可选 32 字节 hex/base64 主密钥；省略时首次启动自动生成到 `<QIANDU_DATA_DIR>/secrets/master.key` |
| `QIANDU_OWNER_USERNAME` | 空          | 可选：空库时的无头初始化用户名                                                                  |
| `QIANDU_OWNER_PASSWORD` | 空          | 可选：空库时的无头初始化密码                                                                    |
| `QIANDU_LOG_LEVEL`      | `info`      | 日志级别：`debug` \| `info` \| `warn` \| `error`                                                |

如忘记管理员密码，可使用以下命令生成重置令牌：

```bash
pnpm --filter @qiandu/server auth:reset-token
```

## 常用命令

| 命令                     | 说明                              |
| ------------------------ | --------------------------------- |
| `pnpm dev`               | 并行启动前后端开发服务            |
| `pnpm build`             | 构建 `shared`、`server` 与 `web`  |
| `pnpm start`             | 启动构建后的服务                  |
| `pnpm typecheck`         | 全仓 TypeScript 类型检查          |
| `pnpm lint`              | ESLint 与架构/开源卫生门禁        |
| `pnpm test`              | 运行 Vitest 单元测试              |
| `pnpm check`             | 运行核心验证与构建（CI 默认门禁） |
| `pnpm check:browser`     | 运行 Chromium P0–P3 离线烟测      |
| `pnpm diagnose:network`  | 诊断网络连通性                    |
| `pnpm diagnose:provider` | 诊断模型服务配置                  |
| `pnpm diagnose:ocr`      | 诊断 OCR 服务配置                 |

## 数据与安全

- 请定期备份 `QIANDU_DATA_DIR` 指向的数据目录。如果同时依赖加密存储的 API Key，请务必一并备份主密钥（`secrets/master.key` 或 `QIANDU_MASTER_KEY`）。
- 公开部署前请保持 `QIANDU_AUTH_MODE=password` 并通过反向代理启用 HTTPS。

## 文档

- [API 端点概览](./docs/api-endpoints.md)
- [领域术语表](./GLOSSARY.md)
- [架构决策记录（ADR）](./docs/adr/)

## 许可协议

本项目基于 [AGPL-3.0-only](./LICENSE) 发布。任何修改后的网络服务或再分发版本均需遵循 AGPL-3.0 协议并公开对应源代码。
