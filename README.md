
# 可视化多 Agent 科研工作台

Windows 本地科研工作台，当前交付第二阶段。小型合成 JSON 可在两类 React Flow 画布中搭建、编译和执行。固定程序、模拟 Agent、复合组件和有界控制节点共享 SQLite 运行账本，真实模型调用为 0。

## 启动

在项目根目录打开 PowerShell。使用 Node 24 LTS，验证版本为 24.24.0，npm 为 11.11.1。

```powershell
node --version
npm.cmd ci
npm.cmd run diagnose
npm.cmd run build
npm.cmd start
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)，在启动终端按 Ctrl+C 停止服务。运行在服务端，关闭页面后继续执行。默认数据库为 `workspace/database/workbench.sqlite`。首次启动会自动创建 SQLite 数据库、执行迁移并检查 WAL、事务、外键和两种 FTS5 tokenizer。

当前开发机的系统命令 `npm.cmd` 会调用同目录的 Node 25。本次验证用工作区内的 Node 24。若继续使用这份本地运行时，可在项目根目录直接执行：

```powershell
$env:Path = (Join-Path (Get-Location) '.local/node24/bin') + ';' + $env:Path
$npmCli = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm/bin/npm-cli.js'
node $npmCli ci
node $npmCli run diagnose
node $npmCli run build
node $npmCli start
```

可选配置只影响当前服务进程：

```powershell
$env:WORKBENCH_PORT = '4318'
$env:WORKBENCH_DB = 'workspace/database/sandbox.sqlite'
npm.cmd start
```

服务只监听 `127.0.0.1`，浏览器通过同源会话访问 API。同一数据库同时由一个工作台进程持有。数据库必须位于工作区的本地文件系统；使用不同端口和数据库可以单独试验。依赖精确版本在 `package.json` 和 `package-lock.json`。

## 操作

1. 打开页面，点击 **运行草稿**。示例依次执行 JSON 输入、字段计数、模拟 Agent 和运行结果。观察节点状态、连线交付、事件序号和结果 JSON。
2. 点击 **返回草稿**，在 **图定义 JSON** 中修改 `input` 节点的 `config.value`。点击 **验证并预览** 会在服务端编译图，合法时刷新画布。点击 **运行草稿** 会再次校验并创建固定修订。
3. 在一次运行中用 **断开**、**连接** 验证事件补发。刷新页面后从 **运行历史** 重新打开固定修订、结果和事件。侧栏显示最近 100 次，REST 详情支持按运行 ID 查询。
4. 可删除示例的 Agent 节点并将 `transform.value` 接到 `output.value`，运行纯程序工作流。节点库支持点击放入或拖放。可拖拽端口建立连线，使用 Shift 或 Ctrl 多选，再复制、分组、禁用、封装或执行选中节点。局部运行纳入上游依赖。

### 发布与切换组件

1. 打开 **组件构建 B**，选择 **新建双 Agent 组件**。示例是可编辑的两块 Agent 与一块字段计数节点。边界电池通过连线映射到内部端口。检查器可以编辑外部端口和公开参数绑定。
2. 点击 **发布修订**，再打开 **返回草稿**。选中主画布的 Agent，在检查器的 **Agent 实现** 中选择刚发布的修订。兼容切换保留现有连线，双击节点打开固定内部子图。库中任一固定修订均可通过 **编辑为新修订** 另发版本。
3. 从节点库加入 **文本配置**，在节点的 **参数与运行** 内填写 `value`，将配置输出拖到 Agent 的 `label`、`model` 或 `effort`。**提示词配置** 可连到 `prompt`。样例复合 Agent 将公开配置值传给两块内部 Agent。身份模板先提供默认参数，实例设置随后覆盖，运行时连线值最后生效。
4. Loop 和 Map 从检查器选择固定的循环体组件，循环体应提供记录类型 `value` 输入与输出。Loop 最多 8 次，Map 最多 16 项，按顺序模拟。Human Gate 使用运行前设定的模拟结果。真实人工等待、并行调度和持久暂停在第 4 阶段推进。
5. **保存草稿** 写入本浏览器，**导入** 与 **导出** 交换 JSON。发布版本、身份模板版本及历史运行持久保存在 SQLite。运行和历史界面可查看内部活动路径、配置、耗时和输出。

## 工程结构

| 目录 | 职责 |
|---|---|
| `contracts/` | TypeScript 与 Ajv Draft 7 共享合同、持久化与事件版本 |
| `backend/graph/` | Graphlib 编译、端口类型、固定修订与组件边界校验 |
| `backend/executors/` | 执行器接口、确定性内置节点与模拟 Agent |
| `backend/engine/`、`backend/ledger/` | 串行调度、运行记录、原子事件、启动对账标记 |
| `backend/` | 同源 REST、SSE、配置和服务入口 |
| `frontend/` | React Flow 画布、JSON 编辑、检查器和历史 |
| `node_templates/` | 合成示例工作流和独立布局 |
| `migrations/`、`tests/`、`scripts/` | SQLite 迁移、定向验收和诊断 |
| `workspace/`、`.local/` | 本机运行数据与测试/工具临时数据，已忽略 |

## API 与版本约定

| 接口 | 行为 |
|---|---|
| `GET /` | 返回应用并初始化本地会话 cookie |
| `GET /api/health`、`GET /api/bootstrap` | SQLite 自检结果、初始图、节点目录和能力状态 |
| `POST /api/compile` | 校验 `{ workflow, layout? }`，返回执行顺序或结构化错误 |
| `POST /api/runs` | 提交同样的载荷，返回 202 和固定修订对应的新运行 |
| `GET /api/runs`、`GET /api/runs/:id` | 运行列表和详情，包括修订、激活、尝试及结果 |
| `GET /api/library`、`POST /api/components`、`POST /api/identities` | 读取组件和身份库、发布组件固定修订、保存身份模板版本 |
| `POST /api/compatibility` | 对比两个实例实现的端口与公开语义契约；兼容才允许 UI 保持原连线切换 |
| `GET /api/runs/:id/events` | SSE 补发和实时事件，支持 `Last-Event-ID` 及查询参数 `after` |

小 JSON 请求限制为 64 KiB，单张图限 80 个节点及 256 条连线，单次预览最多 500 个活动。每次提交生成独立的运行和工作流修订 UUID。逻辑图、布局和激活版本分别保存。节点身份与端口 ID 在修订之间可保持稳定。复合节点合同以组件 ID 和修订 ID 固定依赖；内部激活记录实例路径、父激活、父尝试和迭代身份。DataRef 分开表示对象、修订、相对位置、选择器和版本证据。

合同使用 `schemaVersion: 1`，目前拒绝未知版本。后续兼容新增字段时保留 v1 的读取语义和测试；不兼容变更使用新版本解码器和显式转换，旧运行继续读取原始修订。数据库使用独立的 `PRAGMA user_version` 和事务式追加迁移。遇到高于本程序版本的数据库会停止启动。值 Schema 采用受限 Draft 7 子集，仅使用 `contracts/model.ts` 列出的类型、枚举、范围、数组和对象规则。静态连线按类别、语义 ID 和可确认的 Schema 兼容性判断，运行再验证实际值。

## 验证及边界

```powershell
npm.cmd test
npm.cmd run test:browser
```

浏览器测试需要已构建页面及本机 Chrome 或 Edge，也可用 `WORKBENCH_CHROMIUM` 指向 Chromium 可执行文件。测试使用独立的临时数据库和浏览器配置目录。

当前使用串行预览调度。异常退出时未确认运行标记为待核对。DataRef 和 ToolManifest 的原位解析、专业程序、缓存、真实 Codex 执行和持久暂停续跑按任务书后续阶段开展。阶段结果和需求索引见 [STATUS.md](./STATUS.md)。
