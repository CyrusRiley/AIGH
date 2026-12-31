
# 可视化多 Agent 科研工作台

Windows 本地科研工作台，当前交付第四阶段。两类 React Flow 画布共用 SQLite 账本。工作流可以组合版本化数据、固定程序、模拟 Agent 和复合组件，并从已提交的活动继续运行。真实程序验收使用本地 Python 和 CLI。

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
4. Loop 和 Map 从检查器选择固定的循环体组件，循环体应提供记录类型 `value` 输入与输出。Loop 最多 8 次，按轮传值。Map 最多 16 项，按可用并发槽调度，输出保留输入顺序。节点库同时提供人工审批和预设模拟审批。
5. **保存草稿** 写入本浏览器，**导入** 与 **导出** 交换 JSON。发布版本、身份模板版本及历史运行持久保存在 SQLite。运行和历史界面可查看内部活动路径、配置、耗时和输出。

### 新版视觉与事件检查

- 在工作流 A 打开 **多输入汇合示例** 并执行。展开 **运行事件**，点击事件序号查看该时刻的节点和连线，点 **返回实时** 恢复最新状态。未抵达是双轨，交付中是双轨加中间虚线，目标接收后是单实线。短小的本地值交付可直接在事件记录中检查。
- **CRT 滤镜**、**减少动效**、**端口类型**和**显示备注**独立于执行。选中节点并打开检查器可编辑或删除实例备注。备注随画布布局保存。中键或空格加拖拽平移，Ctrl 加滚轮缩放，左下角可适配全图或恢复到 100%。
- **结构解读**接受对象、列表或 JSON 文本。展开电池的 **参数与运行**，按 JSON Pointer 定义输出字段的名称和类型。已连接字段的类型变更或删除需先处理原连线。**数据引用**电池校验与传递 DataRef 元数据，实际原位读取按第 3 阶段推进。
- 视觉来源和验收依据见 [GH4AI 视觉导则](./GH4AI-Visual-Design-Spec.md) 与 [离线视觉 Demo](./GH4AI-Workflow-Visual-Acceptance.html)。点阵图标来自 Pixelarticons，MIT 许可随前端资产保留，并可在检查器中查看。[图标来源](https://github.com/halfmage/pixelarticons)

### 本地数据与固定程序

1. 在工作流 A 单击 **本地 CSV 求和示例**，登记示例 CSV、发布固定的 Python 求和工具并生成四个节点。单击 **运行草稿**，预期得到 3 行、合计 9。选中程序电池并打开检查器，可查看工具版本、本地日志、输入和成果的真实路径及版本。
2. 点击 **返回草稿** 再次运行。程序证据显示 **缓存命中** 和被复用的尝试 ID。改动程序的 `multiplier` 或登记并绑定新的数据版本后，重新运行受影响的分支。
3. 在 **本地数据** 中选择已配置的根目录，填写相对路径，登记文件、目录或文件组。登记保存指纹与清单。文件组逐项填写相对成员路径。CSV 选择器可用 `{"table":"csv"}`。数据引用电池可从目录选择并绑定固定版本。目录还提供完整复核、影响范围预览、路径和引用复制及版本保护。
4. 在 **工具库** 用关键词、类型或标签查找固定修订。已发布工具可拖入 A 或 B，也可点击 **放入画布**。停用阻止新的执行，历史固定修订仍可检查。缓存清理入口只列出可清理的索引，成果和历史保留。

最小系统自身无需 Python。发布与执行 CSV 工具时，服务使用 PATH 上的 Python 3，也可用 `WORKBENCH_PYTHON` 指定其绝对路径。现有根别名 `examples` 指向随附样本，`data` 指向工作区内的 `workspace/data`。管理员可以在启动前通过环境变量配置数据根和解释器。

```powershell
$env:WORKBENCH_DATA_ROOTS = '{"examples":"examples/stage3","data":"workspace/data"}'
$env:WORKBENCH_PYTHON = 'C:/path/to/python.exe'
```

随附的 CSV 工具通过 stdin 接收只读文件流。受审查的 CLI/Python 入口可用 `TrustedTool` 注册，将固定合同、环境校验、启动参数数组和成果验证封装为适配器。需要文件路径的程序使用私有暂存副本，初版上限 64 MiB。子进程写入运行库旁的 `<数据库名>.artifacts`，执行成果校验后发布。

流式工具的确定性缓存会复核原位输入和托管成果。外部文件被覆盖后旧版本可能无法读取，其历史身份和血缘仍保留。固定引用、字段投影及同资产清单差量可通过图合同使用。差量描述成员变化，由下游决定如何处理。

### 安全暂停、审批与继续

1. 在工作流 A 打开 **持久调度示例** 并运行。Python 求和完成后等待审批。审批通过后启动下游模拟 Agent。审批记录包含操作人提交的决定和备注。
2. **暂停** 会停止派发，让已启动的活动正常结算。看到 **已暂停** 后，可关闭浏览器或重启工作台。重新从运行历史打开同一运行并点 **继续**，已提交的节点会复用原尝试。没有程序内检查点的本地任务可正常完成，或在支持中断时取消并显式重试。
3. 在草稿或进行中的运行选中节点，点 **设为断点**。实际执行到该实例时停住，点 **继续** 跨过本次断点。检查器可调整草稿节点的启动优先级，**调度设置** 可设置 1 至 4 的并发上限。固定本地程序沿用串行资源锁。
4. **调度设置** 和 **调度监测** 提供模拟额度。低于阈值或读数未知时，模拟 Agent 进入等待。更新可用窗口后点 **继续**。现阶段使用显式更新的模拟读数。
5. 在失败或待核对的历史中，可查看活动路径及尝试，核对已有成果，或按提示重试、跳过。选中已结束运行的主画布节点可执行 **强制重算选中**，由原固定图创建新运行并跳过所选节点的缓存。

## 工程结构

| 目录 | 职责 |
|---|---|
| `contracts/` | TypeScript 与 Ajv Draft 7 共享合同、持久化与事件版本 |
| `backend/graph/` | Graphlib 编译、端口类型、固定修订与组件边界校验 |
| `backend/executors/` | 执行器接口、确定性内置节点与模拟 Agent |
| `backend/local/`、`examples/stage3/` | 数据目录、固定工具、缓存、真实 Python 程序和合成样本 |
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
| `POST /api/runs/:id/control` | 安全暂停、继续、断点、人工审批、模拟额度、取消及故障处理 |
| `POST /api/runs/:id/force` | 从固定图重新运行所选节点及依赖，对所选节点跳过缓存 |
| `GET /api/local`、`GET/POST /api/data`、`GET /api/data/:id` | 根映射、目录查询、版本登记和路径观察 |
| `POST /api/data/:id/verify`、`GET /api/data/:id/impact`、`POST /api/data/:id/pin` | 完整复核、血缘影响与保护 |
| `GET/POST /api/tools`、`GET /api/tools/:id/:revision` | 检索、发布已审查入口和查看固定工具合同 |
| `GET /api/programs/:id`、`GET /api/programs/:id/log`、`GET /api/cache/preview` | 程序、缓存来源、本地日志和清理预览 |

小 JSON 请求限制为 64 KiB，单张图限 80 个节点及 256 条连线，单次预览最多 500 个活动。每次提交生成独立的运行和工作流修订 UUID。逻辑图、布局和激活版本分别保存。节点身份与端口 ID 在修订之间可保持稳定。复合节点合同以组件 ID 和修订 ID 固定依赖；内部激活记录实例路径、父激活、父尝试和迭代身份。DataRef 分开表示对象、修订、相对位置、选择器和版本证据。

合同使用 `schemaVersion: 1`，目前拒绝未知版本。后续兼容新增字段时保留 v1 的读取语义和测试；不兼容变更使用新版本解码器和显式转换，旧运行继续读取原始修订。数据库使用独立的 `PRAGMA user_version` 和事务式追加迁移。遇到高于本程序版本的数据库会停止启动。值 Schema 采用受限 Draft 7 子集，仅使用 `contracts/model.ts` 列出的类型、枚举、范围、数组和对象规则。静态连线按类别、语义 ID 和可确认的 Schema 兼容性判断，运行再验证实际值。

## 验证及边界

```powershell
npm.cmd test
npm.cmd run test:browser
```

浏览器测试需要已构建页面及本机 Chrome 或 Edge，也可用 `WORKBENCH_CHROMIUM` 指向 Chromium 可执行文件。测试使用独立的临时数据库和浏览器配置目录。

运行依赖、画布和待审批记录保存在 SQLite。重启后可核对落盘的程序成果回执。请求已提交但证据不足的尝试保持待核对，后继等待。程序成果回执保存在运行数据库旁的 `.artifacts/receipts`。当前验证覆盖节点级恢复，程序进程内的计算检查点需由相应工具提供。自动和定时触发未启用。真实 Codex 执行按任务书在第五阶段开展。阶段结果和需求索引见 [STATUS.md](./STATUS.md)。
