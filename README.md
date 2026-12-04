# AFFiNE 知识库（Dopame 迁移版）

把开源知识库 **AFFiNE 0.27.4**（文档 + 白板一体）完整搬进 Dopame：账号、工作区、文档 CRDT 同步、
成员与分享全部由应用自带的后端负责，PostgreSQL、Redis 和 AFFiNE 自带的 Rust N-API 扩展随包分发。
首次打开自动解包运行时、初始化数据库并创建管理员，之后每次打开都复用同一份数据。

- 上游项目：<https://github.com/toeverything/AFFiNE>
- 迁移版本：`0.27.4`（镜像 `ghcr.io/toeverything/affine:0.27.4`）
- 上游许可证：MIT
- 应用 id：`affine`
- 开发/验收工具链：`acdev 1.2.3`

---

## 一、随包内容与架构

| 组件 | 版本 | 说明 |
| --- | --- | --- |
| AFFiNE | 0.27.4 | 前端静态资源 + NestJS 后端 + `dist/server-native.x64.node`（Rust N-API 扩展） |
| Node.js | 随 AFFiNE 镜像 | 运行 AFFiNE 后端（`/usr/local/bin/node`） |
| PostgreSQL | 17.12 | 账号、工作区、文档元数据、快照 |
| pgvector | 0.8.7 | AFFiNE 迁移脚本要求 `CREATE EXTENSION vector` |
| Redis | 7.4.12 | 队列、协作在线状态 |

所有二进制都打进 `public/runtime/rootfs.tar.gz`，应用启动时解包到数据目录，**不需要**用户另外安装
PostgreSQL / Redis / Node。运行时只在首次启动时解包一次。

```mermaid
flowchart LR
  subgraph Dopame 窗口
    B[bootstrap.html<br/>启动/注册/登录]
    A[AFFiNE SPA<br/>文档 + 白板]
  end
  B -- 同源 fetch --> S[server.ts<br/>Bun 后端 :3000]
  A -- /api /graphql /socket.io --> S
  S -- 反向代理 --> W[AFFiNE 后端 :3010]
  W --> P[(PostgreSQL :55432)]
  W --> R[(Redis :56379)]
  W --> F[本地文件存储]
  S -- 首次解包 --> RT[public/runtime/rootfs.tar.gz]
```

- **页面**：`entry = bootstrap.html`，负责启动进度、首次创建管理员、登录、打开 AFFiNE。
- **后端**：`server.ts`（Bun）负责解包运行时、启动/复用 PostgreSQL、Redis、执行 Prisma 迁移、
  启动 AFFiNE，并把页面请求、WebSocket 同源代理到 `127.0.0.1:3010`。
- **通信**：页面只访问 `http://acde.local`（应用后端）；AFFiNE 的 REST、GraphQL、socket.io 全部同源代理。
- **数据**：`$HOME/.local/share/acde/apps/affine/data/`（`runtime/`、`pgdata/`、`redis/`、`storage/`、`logs/`）。
  卸载或重装应用不会删除数据；数据库与文件存储都在这里。

---

## 二、相对上游的改动与原因

1. **入口启动页 `bootstrap.html`**
   - 上游是纯 Web 服务，没有“安装/启动”概念；Dopame 需要一次性安装即可用。
   - 启动页轮询 `/__af/status` 展示解包、建库、迁移、启动进度；后端就绪后自动进入应用。
   - 首次使用展示“创建管理员”表单；之后直接登录（会话由后端保存）。
2. **`server.ts` 编排本地服务**
   - 复用已在运行的 PostgreSQL / Redis / AFFiNE（检测端口），否则解包运行时并启动。
   - 迁移使用 `prisma migrate deploy`（跳过上游 `yarn predeploy` 对构建环境的依赖）。
   - 绕过上游 `predeploy` 的交互式检查，使用 `SERVER_FLAVOR=script` 启动。
3. **同源代理**
   - 把 `Origin`/`Referer` 改写为 `http://acde.local`，转发 Cookie，处理重定向。
   - socket.io 代理会丢弃重复的命名空间连接包（同一 engine.io 连接重复 `40` 会被服务端断开），
     并把上游的保留关闭码（1005/1006/1015）映射为 1000，避免浏览器误报异常断开。
4. **本地优先（Local-first）初始化**
   - AFFiNE 0.27 的云工作区需要根文档（docId = workspaceId）与 `meta.pages`。
   - 后端在首次登录时通过 GraphQL 创建工作区，并用 Yjs 生成根文档更新，经 socket.io
     `space:push-doc-update` 写入；前端在挂载后补齐 `meta.pages`，保证“新建文档”可用。
5. **Worker 兼容层**
   - Dopame 页面里的 Worker 无法联网、也不支持 `MessagePort` transfer。
   - 把 `nbstore` / `workspace-profile` 两个 worker 放到主线程内执行（原生 IndexedDB / fetch / WebSocket 可用），
     并把 socket.io 传输强制为 `websocket`。
6. **布局兼容层**
   - Dopame 的窗口引擎对 BlockSuite 的自定义元素有两处排版缺陷：
     `display:table` 容器在内容高度为 0 时会整列塌陷；`<rich-text>`/`<v-line>` 作为 block 自定义元素不参与行盒。
   - 挂载后对编辑器链路做最小化样式补丁，并用 `MutationObserver` 覆盖新建/切换文档；
     同时按 `data-open` 约定同步工具条浮层的可见性，避免隐藏面板铺在画布上。

---

## 三、核心功能与验收步骤

> 前置：在 Dopame 中安装并打开应用，等待启动页显示“AFFiNE 已就绪”。
> 首次打开会自动进入“创建管理员账号”，创建后自动登录并进入工作区。

### 1. 注册登录

1. 首次打开：填写姓名、邮箱、密码（8–32 位），点“创建并进入”。
2. 应自动登录并进入“All docs”页面；左侧栏显示工作区、账号头像。
3. 关闭再打开应用：应直接进入同一工作区，不需要重新登录。
4. 退出后再次登录：使用同一邮箱密码可重新登录（账号保存在本地 PostgreSQL）。

也提供 Agent actions：`create_admin`、`sign_in`、`get_current_user`、`get_status`、`get_app_info`。

### 2. 新建文档，用块编辑标题、列表、代码块

1. 在“All docs”点右上角“New doc”（或左侧栏 `+`）。
2. 点击文档标题占位“Title”，输入标题（例如 `AFFiNE 迁移验收`）。
3. 在正文输入段落；行首输入 `- ` 回车可生成列表；输入 ``` 回车可生成代码块。
4. 刷新/重新打开应用，标题、列表、代码块都应保留。
5. 返回“All docs”，文档卡片上会显示内容摘要。

### 3. 切到白板模式画图和便签

1. 打开任意文档，点标题栏右侧的“白板/Edgeless”切换按钮（页面/白板图标）。
2. 画布出现后，点顶部工具条中的 Note，在画布上单击放置便签并输入文字。
3. 点 Pen 可在画布上自由绘制；点 Shape 可拖拽画矩形/椭圆等图形。
4. 再次点击切换按钮可回到页面模式，内容仍在。

### 4. 两个窗口协同编辑同一文档

1. 在 Dopame 桌面中把应用再打开一次（应用声明了 `multiple: true`），得到两个窗口。
   - 开发会话（`acdev dev`）默认单窗口：可再启动一个 `acdev dev --headless --force`，
     两个会话会复用同一套本地服务与数据，效果等同两个窗口。
2. 两个窗口打开同一篇文档。
3. 在窗口 A 的标题/正文输入文字，窗口 B 应在 1–2 秒内出现同样内容（CRDT 实时同步）。
4. 在窗口 B 的列表里追加一项，窗口 A 同样实时出现。

> 本仓库验收时使用两个 `acdev dev` 会话连接同一后端，实测窗口 B 的标题会实时出现窗口 A 输入的文字。

### 5. 其他可验证点

- 成员与分享：标题栏“Share”→“Invite members”，生成邀请链接（后端 `workspace` 服务负责）。
- 管理后台：启动页“管理后台”按钮打开 `/admin`。
- 数据持久化：关闭应用、重启电脑后，文档、账号、工作区都还在。

---

## 四、构建与运行

### 1. 安装依赖

```bash
bun install
```

### 2. 生成运行时（Linux x86_64，仅首次）

```bash
python3 scripts/fetch-runtime.py
```

脚本会：
- 从 ghcr 拉取 `toeverything/affine:0.27.4`（含 Node、前端、Rust N-API 扩展）；
- 构建 PostgreSQL 17.12 + pgvector 0.8.7、Redis 7.4.12；
- 输出 `public/runtime/rootfs.tar.gz` 与 `public/runtime/manifest.json`。

如果本机已有可用的运行时目录，可直接复用、跳过下载与编译：

```bash
AFFINE_ROOTFS_SRC=/path/to/rootfs python3 scripts/fetch-runtime.py
```

### 3. 本地开发

```bash
acdev dev --headless     # CI / 无显示器
acdev dev                # 有桌面时
```

### 4. 检查与打包

```bash
acdev check --platform linux
acdev build              # 生成 .acde
acdev install            # 安装到本机
```

### 5. 数据位置与重置

- 数据目录：`$HOME/.local/share/acde/apps/affine/data/`
- 日志：`.../data/logs/`，页面日志也可通过 `acdev console` 查看
- 完全重置：退出应用后删除上述 `data` 目录，下次打开会重新解包并初始化（会清空数据）

---

## 五、已知限制

- 运行时只提供 **linux/amd64**；Windows/macOS 需要重新交叉编译（与上游 Docker 镜像一致）。
- Dopame 窗口引擎与 BlockSuite 的兼容补丁是运行期样式补丁；极少数弹层（颜色选择、右键菜单）
  在切换工具后可能需要再点一次工具条按钮才会重新定位。
- 开发会话默认单窗口；“两个窗口”验收请按上文使用桌面多窗口或两个 `acdev dev` 会话。
- 上游遥测会尝试访问 `app.affine.pro`，在离线环境会有一条 CORS 警告，不影响功能。

---

## 六、AI 工具说明

- **TraeCode / Trae AI Agent（DeepSeek-V4.1-Flash）**：用于环境侦察、镜像分析、代码与文档编写、
  运行期调试（acdev eval / inspect / input / shot）。
- **acdev 1.2.3**：Dopame 官方命令行，用于构建、运行、打包、验收与多会话协同测试。
- 所有 AI 生成的改动都在本仓库中可审阅；上游代码未做侵入式修改，兼容逻辑集中在 `server.ts`、
  `bootstrap.html` 与 `scripts/`。

## 七、第三方许可证

见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
