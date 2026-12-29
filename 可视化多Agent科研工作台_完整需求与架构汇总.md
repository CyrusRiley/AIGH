# 可视化多 Agent 科研工作台｜完整需求与架构汇总（V3）

2026-12-29｜最新讨论汇总与实施依据｜本文件不是已开发系统

## 0. 定位与设计决策

构建一个独立于科研对象、可视化定义、由确定性程序调度、以本地数据为中心的通用人机协作工作台。Agent 是其中一类节点，不是整个系统的控制中心。系统面向长时间、可能间断的任务；数据大、数量多、类型有限且常需专业软件。复用现有程序和资料，避免搬运大文件、重复注入上下文、重复生成代码及隐藏模型调用。

本文件整合此前 V1/V2、七个方向的开源技术研究、可视化前台十类功能、Agent 身份模板、参数连线、双画布、统一 Agent 选项及复合智能计算组件的全部设计讨论，作为配套《可视化多Agent科研工作台_分阶段执行任务书.md》的需求基线。此前研究报告与 V1/V2 保留为技术来源和设计演进记录；冲突处以本文件最新用户决定为准。不是复刻 Grasshopper 界面，也不依赖 Rhino。示例中的社区网络仅为验证用途。

已认可的原则：
- 用户在画布定义角色、提示词、任务、端口、连接、执行条件和循环；引擎不得暗中生成 Agent、修改研究协议或调度模型作常规判断。
- 原位数据 + 版本化引用；专业工具在数据所在机器处理；大文件不经过 HTTP、SQLite 正文或模型上下文传递。
- 确定性计算优先复用成熟程序；AI 负责难以形式化的理解、方法探索、语义判断、解释、代码开发和审查。
- 已完成的可形式化工作沉淀为可调用工具；复用成熟工具不用再次读源码、重写或让 AI 重审。
- 工作流可暂停、持久化恢复、追踪实际资料来源及资源使用；不保证外部副作用恰好一次或模型内部推理精确续传。
- Windows 单机、用户本地已有 Codex 认证；不要求 Docker、WSL、外部数据库或额外云 API 密钥。
- 最新确认：双画布、统一 Agent 电池（基础及复合是不同实现选项）、参数可通过连线设置、复合子图可包含模型和算法、控制和数据电池；层次化复用同时保留全部内部运行可见性。角色身份模板可从配置保存，不需要专用后端。
- 前台必须支持直接可视化编程和电池内输入输出设置、内部组件及参数设置、耗时/token、数据完整路径/版本、状态、结果概览与评析的展示，不仅是一个后台监控面板。

工程默认值由本方案提出，并非用户已逐项确认：采用 React Flow、Graphlib、SQLite、Codex App Server；确定性任务可自动复用有效缓存，Agent 结果默认不自动复用；单账户默认模型并发 1、剩余额度 5% 安全暂停（可调整）；默认只读原件、写入暂存成果；有限循环；备份目标另行指定。当前不进行验证或程序开发。

## 1. 总体架构及控制权

~~~text
用户 —— 主工作流画布 / Agent组件构建画布 / 运行与管理视图
                 │ WorkflowRevision / REST / SSE
                 ▼
         本地 TypeScript 后端（统一服务）
                 │
    ┌────────────┴────────────┐
    │ 持久化图执行引擎          │ 数据与计算能力基础设施
    │ 编译·依赖·队列·循环·状态 │ DataRef·版本·索引·缓存·溯源
    │ 检查点·配额·资源锁         │ Component·Memory·Tool Registry
    └────────────┬────────────┘
                 │ 统一执行接口
      ┌──────────┼──────────┐
      ▼          ▼          ▼
  Codex Agent   Program    Data / Control / Human
  模型+工具     CLI/Python  确定性代码/人工输入
      └──────────┴──────────┘
                 │ 文件引用 / 工具适配器
                 ▼
 原位科研文件与已有专业工具 / 暂存 / 受管理成果 / 独立备份
~~~

用户定义：图拓扑、节点/端口及类型、项目和输入版本、Agent 模型与 effort、提示词、Skills、工具和权限、会话及知识范围、数据映射、循环条件及上限、缓存和失败处理、人工审批、最大并发及额度策略。前端可编辑，正式运行绑定不可变配置版本；运行中暂停/中断可触发，修改逻辑则新建修订并显式续接，不改写历史。

引擎决定：依赖是否满足、按既定规则选取就绪任务、类型兼容、缓存是否有效、何时获得资源锁、如何传输引用、如何登记状态及恢复。不决定科学结论、方法或角色职责，不自行增加若干审查者。需要自主规划时，必须作为一个显式 Agent 节点，并经预先声明的计划执行规则和权限控制；首版不执行任意模型生成图。

## 2. 全部模块和最终技术栈

| 模块 | 选用技术 | 职责 / 核心机制 | 是否调用模型 |
|---|---|---|---|
| 双画布 / 工作流编辑 | React + TypeScript + Vite + React Flow | 多端口、自定义节点、配置连线、组件内联参数及检查器 | 否 |
| 组件注册与层次化编译 | SQLite + ComponentDefinition JSON + Graphlib | 固定版本、端口边界映射、参数暴露、嵌套依赖及同一引擎 | 否 |
| 后端 | Node.js 24 LTS 支持补丁 + Fastify | 本地 REST、事件、权限、执行服务 | 否 |
| 共享合同 | TypeScript + JSON Schema Draft 7 受限子集 + Ajv | 图、端口、工具、DataRef、返回值校验 | 否 |
| 图解析 | @dagrejs/graphlib | 有向多重图、拓扑/环检测、邻接关系 | 否 |
| 图调度 | 自定义确定性状态机、依赖计数、持久化 ready queue | 分支、并行、汇合、有界循环 | 否 |
| 运行账本 | SQLite（node:sqlite 启动自检）+ WAL | 事务、活动尝试、事件、检查点、资源锁 | 否 |
| AI 执行器 | Codex App Server stdio JSON-RPC | thread/turn/item、审批、原生工具及用量 | 是，仅 Agent 任务 |
| 程序执行器 | Node child_process + 固定 CLI/指定 Python 环境 | 受控参数、进程/取消、manifest | 否 |
| 专业处理 | 用户已有 ArcGIS/ArcPy、GDAL、Python 算法等 | 原位读写专用格式；不改造现有业务算法 | 否 |
| 数据目录 | SQLite + 路径注册 | DataAsset、DataRevision、locators、权限 | 否 |
| 数据本体 | 现有本地文件系统 + 暂存/托管成果目录 | 不强制复制原数据；小成果可用 CAS | 否 |
| 版本指纹 | Node crypto SHA-256、规范化 manifest | 文件/数据集版本、变化核验 | 否 |
| 数据查询 | DuckDB（表格按需启用）+ 已有工具 | 选择列、行、聚合、空间子集 | 否 |
| 确定性缓存 | SQLite 索引 + SHA-256 依赖签名 + 文件成果 | 命中、失效、去重、可回收 | 否 |
| 工具注册库 | SQLite + JSON Manifest + JSON Schema | 工具 ID/版本/入口/适用条件/测试 | 否 |
| 工具检索 | SQLite 精确匹配、类型/标签过滤、FTS5 BM25 | 延迟读取完整描述、限定候选 | 默认否 |
| 动态工具接入 | 已登记 CLI；必要时本地 MCP | search/describe/run/read，最小权限 | Agent 发起时是 |
| 代码版本与验证 | Git + 源码/依赖指纹 + 现有测试；pytest/Hypothesis 可选 | 发布已验证工具，不重复审查 | 生成/语义审查时是 |
| 上下文组装 | 索引、字段映射、版本去重、预算控制 | 仅按需提供任务相关材料 | 默认否 |
| 记忆和知识 | SQLite FTS5、Markdown/JSON + 关系表 | versioned scope、引用、批准/撤销 | 提炼/判断时是，显式节点 |
| 溯源及贡献 | W3C PROV 概念 + SQLite 关系/递归查询 | USED/GENERATED/DERIVED_FROM/ATTRIBUTED_TO | 记录否；科学价值判断是 |
| 实时监控 | SSE + 持久化 seq 事件、重连补发 | 状态、日志、回放、真实用量 | 否 |
| 独立备份 | Restic 候选 + SQLite online backup | 去重快照、完整性及恢复检查 | 否 |
| 部署 | Windows 原生本地 HTTP + 启动器 | 浏览器界面，关闭浏览器不结束后端 | 否 |

初版不是把上述同类框架全部装在一起；唯一控制平面为本地引擎及 SQLite 账本；唯一 Agent 运行时优先 Codex。MCP、DuckDB、Restic、专业工具依任务或部署需要启用，不阻塞基础流程启动。node:sqlite、FTS5 及 Windows 接口尚待日后实际检测，不先锁死未测试的包补丁版本。

## 3. 前台、双画布与统一组件协议

### 3.1 两类画布与独立管理视图（最新已认可设计）

- **科研工作流画布 A（主画布）**：使用统一电池定义实际科研任务、数据流、控制流、调用范围；内含普通基础电池以及统一 Agent 电池。像 Grasshopper 一样以连线编程，但采用独立的原创界面，不复制其专有视觉设计。支持拖入、连接、移动、复制、禁用、删除、搜索、分组、批注、缩放、撤销重做、保存、导入导出、模板和项目切换；编辑不默认触发高成本模型重跑。
- **Agent/组件构建画布 B**：新建任意数量的组件定义，各自有可打开编辑的内部子图、输入输出边界和公开参数。单 Agent、多个 Agent 串并联、带算法组件、数据处理、条件、循环、人工审查的子网均可封装；内部组件可再次引用已有复合组件。支持从一组已选节点封装、发布、复制、版本升级、展开查看和显式修改。主画布双击组件进入对应内部定义/实例，保留导航路径。两个画布复用同一编辑器、节点注册表、共享合同和同一后端运行引擎；不是两套调度系统。
- 基础 Agent 和复合 Agent 是主画布**同一 Agent 电池的可切换实现选项**；不强制为 Reviewer/Writer/Researcher 等开发专用后端，也不将基础和复合 Agent 设成两类不同的必选电池。基础选项可选择 model、effort、prompt 等配置；复合选项来自 B 画布发布的预设，通过接口兼容筛选，切换后保留兼容的外部连线。允许普通计算类组件也采用同样的子图封装机制，不把无模型纯计算错误标成必须消耗 Token 的 Agent。
- 左侧电池库/搜索，中央画布，右侧详细检查器，底部实时事件/时间轴/统计；独立的数据资产与血缘、计算能力与 Agent 预设、记忆知识、会话、资源、备份管理视图。节点本体必须能够直接承载重要操作和信息；不能用侧栏取代用户指定的电池内显示与编辑。较长信息可折叠、悬停或展开；建议默认路径简写并显示版本，用户能展开/复制/打开完整实际路径，连线提示与状态不只依赖颜色。长列表局部渲染；保留节点固定布局不影响计算逻辑。

### 3.2 电池本体功能清单

| 电池上的信息 | 可见与可操作要求 |
|---|---|
| 组件身份 | 名称、实现选项/版本，基础/复合类型；模型、推理强度及 prompt 等参数原地选择或编辑 |
| 输入输出设置 | 具名多进多出端口、类别与 Schema、必需/默认值、多个来源合并规则、可连接参数；允许增删调整并提示不兼容连接 |
| 内部组件设置 | 双击/打开子图；暴露的内部参数可在外部电池直接改或连线驱动；可查看内部各节点的实际配置和版本 |
| 路径及版本 | 显示输入输出数据的实际路径/引用/选择器、版本、访问模式；展开全文、预览、定位原件；未生成数据明确等待 |
| 运行状态 | 未运行、等依赖、就绪、执行、暂停请求、暂停、额度等待、人工等待、成功、缓存、跳过、失败、中断、未知、过期 |
| 时间与资源 | 本次墙钟、排队/等待、执行耗时、累计耗时；模型 input/cached/output 及可观察 reasoning（不重复计入），带来源与口径；普通纯代码电池显示模型调用 0 或未知而非假值 |
| 结果概览 | 数量、关键指标、摘要、数据预览、输出清单及证据；大型结果保持引用，概览可按类型配置 |
| 结果评析 | 呈现已有确定性检验、自评、独立 Agent 评价或人工反馈；来源/时间/针对成果版本/待解决问题可见；没有评析显示尚未评析，不为显示而额外调用 AI |
| 操作 | 执行节点/子图（必要依赖显式纳入）、安全暂停/继续、可支持的中断、重试/跳过规则、强制重算、人工断点、历史回放 |

模型及运行信息只显示接口可观察的实际值，不虚构百分比或不可见推理。复合电池聚合所有内部活动的真实 token（按 attempt 去重），汇总公开输出和评析、内部状态、失败原因及墙钟时间；并行内部耗时合计不同于外部墙钟时间。内部路径可点击逐层追溯到具体节点版本/重试/循环轮次。

### 3.3 统一基础电池库

- Agent：统一电池，选择基础模型执行实现或接口兼容的已发布复合实现；研究者、编码者、审查者、写作者、验证者为身份/配置预设，不是独立后端。
- Program：调用固定版本已登记程序，含分析算法、专业查询、绘图、测试；无模型任务直接执行。
- Data：路径/文件/值输入，选择、筛选、列表/字段/类型映射、合并、引用、校验、输出等；按需扩展简单数学/逻辑和格式转换，借鉴成熟视觉编程操作而非整套重新发明。复合纯计算组件也使用统一封装。
- Control：Start/End、Branch、Fork/Join、显式 Map 批处理、Loop 有限循环、Human Gate 人工审批及输入；支持断点节点、触发方式（手动为默认，自动/定时的明确规则及接口预留，后阶段验证）。
- Config：模型、推理强度、prompt、任务、工具集、会话、记忆范围、上下文预算、输出要求等参数电池；统一连线驱动多个 Agent。值输入、常量、列表、选择器等通用电池同样可用于配置。
- Memory/Knowledge：显式读写、搜索、候选提交、批准；智能提炼只能在可见 Agent 中进行。

端口类别 scalar、record、list<T>、artifact/DataRef、control、configuration。语义类别可声明 Task、Data、Context、Feedback、Control、配置及 Result、Artifact、Evidence、Findings、Evaluation、Status；这些为可调整的建议端口预设，不能强制每个 Agent 采用某科研 Schema。具名稳定 port_id；数据线、控制线、配置线语义明确；单值端口多个上游必须声明合并，缺少必需值报错。连线可独立检查传递方式、实际值/引用、字段映射、版本策略（固定/启动前解析已批准最新版本）、传递及观察到消费的状态；delta 只有共同基线才成立。可视化工作流与后端编译输入同一份逻辑 JSON，layout 单独保存。

### 3.4 模板、实例、组件定义与外部接口

外部接口与内部实现分离：主画布统一 Agent 可在兼容契约范围内切换基础执行或任意受支持的复合子图；组件库本身也可包含纯算法子图。

必须区分：Agent 基础执行组件（底层单一运行接口）、身份模板（角色/Prompt/模型、effort、Skills、工具、权限、记忆/会话及默认端口）、发布的组件定义（任意子图或 primitive）、画布实例（参数/链接/项目）、运行激活（实际 attempt/会话/输入输出版本）。算法、身份、复合工作流是三类可长期积累和导入导出的资产。

ComponentDefinition 最小合同（逻辑示意）：component_id、revision_id、kind、display_name、semantic_contract、input_ports、output_ports、config_fields、exposed_param_bindings、implementation（primitive/op 或子图引用）、boundary_input/output_mapping、dependencies（固定组件版本）、permissions_ceiling、runtime_policy、summary/evaluation_rule、validation_status。外部端口通过显式边界电池、稳定 port_id 及 mapping 接入内部。外部公开参数可绑定一个或多个内部节点；内部未公开参数只能通过进入子图修改。输入输出一致不只看数量/JSON 类型，也看字段意义、单位、必需性、前后适用条件、权限及副作用。自动类型判断不能证明科学方法语义等价；语义契约由用户/组件维护者确认。兼容实现才允许无缝切换；不兼容边明确标记并要求映射或拒绝，不静默丢线。

配置优先级：模板默认 → 实例局部覆盖 → 本次配置端口解析。未连线才取默认，显式 null 不等于未连接；权限优先始终由平台/项目/组件/用户授权边界约束，动态输入不能扩大权限。模型、prompt、算法参数等非授权特权配置可以选择内设或暴露成端口，解决用户要求的 B 方式。编译/启动时解析不可缺的配置和组件版本；依数据产生的参数在节点启动时固定到 attempt，纳入缓存键；运行中不得以草稿暗中改写。结构性实现选择在发布/创建新 run 或显式续接时固定；首版不允许运行任意动态模型生成的子图。参数分发不产生模型调用。

发布组件生成独立修订，旧工作流及 run pin 旧版；实例新建独立 session/attempt，多个相同模板实例不共享隐式状态。修改内部定义应生成新修订，可选升级实例、比较接口，未改的历史不变；变更内部或实现后相关输出按依赖标 stale，不默认重算。组件引用图禁止递归引用和循环依赖；允许有界嵌套和局部 DAG + 显式 Loop。实现展开或分层执行均必须保留外部实例—内部 activation 的层级身份和版本映射；引擎只有一份调度账本，不能把复合 Agent 外包给不可观察的另一个调度器。

### 3.5 运行控制与管理接口

- 全局/节点/子图运行、禁用、重试、人工断点、暂停、继续、确认终止、强制重算、历史运行、比较、导出；依赖约束与不安全跳过均需校验，运行中改变后续任务先暂停并创建修订/续接，不改变历史。
- 数据管理独立视图：登记路径/移动映射、版本比较/恢复可能性、数据预览（专业格式适配器）、权限、数据血缘、影响范围提示、缓存 pin/清理预览、备份范围/目标/周期/保留。
- 工具与预设管理：技术能力、身份模板、复合组件发布、版本、适用条件、验证记录、调用次数、失败、权限、缓存；可以从画布拖入已审核工具，直接运行不必须启动模型。
- 上下文、记忆、知识、会话分别管理：查看平台实际提交/可访问材料，指定 scope/必读/按需/预算，排除或修订、写入批准、标注冲突，独立会话/恢复及项目隔离。
- 监控：任务图、数据谱系图、知识关系图三类不同关系；实际是否访问的信息来源有证据等级；模型/节点/流程 token、耗时、缓存、额度、错误、数据读取/复制（可观察范围）、代码开发/调用成本；CPU/内存/磁盘及 GPU 仅显示实际接口可读指标，预留采集器。
- 后端拓展接口：NodeRegistry、ComponentRegistry、ModelAdapter（provider 特有参数可扩展且能力协商）、Executor、ToolRegistry、DataAdapter、CachePolicy、MemoryProvider、Event/TelemetryProvider、ResourcePolicy、WorkflowSchema/Migration、BackupProvider；预留职责和契约，不为未来想象提前部署服务。前端配置不能绕开后端校验及权限。

## 4. 持久化执行引擎

Graphlib 仅处理图结构和算法，不充当持久队列；采用 Kahn 类依赖计数调度，顶层和每个 Loop body 都是显式 DAG。编译时检查入口出口、节点/端口及版本、数据与控制联合依赖、路径可达性、必需数据、无非法跨域回边、并行汇合及权限。拒绝非法图且定位错误，不调用模型修复图。

一次正式运行绑定 workflow_revision、project、固定输入版本和配置，以及可递归解析的全部组件/工具/身份修订。生成稳定 activation_id（run/component_instance_path/node/scope/iteration），每次外部调用有递增 attempt_id。ready 队列按用户优先级和稳定序号入队；必需输入/控制条件均符合、资源空闲才运行。分支未选节点 SKIPPED，Join 等待实际应执行的分支；缺失必需值不能用空字符串替代。Branch 为 JSON Pointer + 白名单比较逻辑（eq/gt/exist/and 等）；禁止 eval 任意代码。Loop/Map 有资源和次数上限。按需运行目标子图时只纳入它的必要依赖；禁止因编辑画布自动触发高成本 Agent。

复合组件采用分层运行或展开编译机制，保留稳定的组件实例路径、父子 attempt 关系、输入/输出和公开参数映射、局部作用域及状态聚合。引擎不发起额外 LLM 调度，也不重复加总父子 Token。复合组件内失败、断点、循环、嵌套暂停均能追溯到内部节点，并依据外部 run 的策略处理；普通图与内部图共用执行器与资源限制。

统一执行接口的逻辑形式：prepare(config, inputs, context) → start(attempt) → status/events → finish(output_manifest)；另有 requestCancel 和 reconcile。不同执行器能力不同，不能虚构暂停功能。启动前以短事务登记状态、锁、外部请求 ID；执行期间不占用数据库长事务；结束校验并提交数据版本、血缘、终态、用量与后继队列。文件与数据库无法天然跨资源原子提交：先落盘/提交成果 manifest 后事务登记；崩溃依 manifest 和 attempt 对账，未登记孤儿不直接交给下游。锁按数据资源及工具限制管理，读写冲突不并行；人工或外部软件文件锁由对应适配器核验。

状态（示意）：run CREATED/RUNNING/PAUSE_REQUESTED/PAUSED_MANUAL/PAUSED_QUOTA/WAITING_HUMAN/NEEDS_RECONCILIATION/COMPLETED/FAILED/CANCELLED；activity WAITING/READY/RUNNING/CACHED/COMPLETED/SKIPPED/FAILED/INTERRUPTED/UNKNOWN。科研 PASS/REVISE 属节点业务输出，不等同平台 COMPLETE/FAIL。

暂停/恢复：
1. 安全暂停默认：阻止新节点启动，等当前任务正常提交，或由用户请求中断。
2. Agent 中断：调用可用的 turn/interrupt，并记录确认/部分输出；不能恢复隐藏推理步骤或撤销已发生的修改。
3. Program 暂停：仅支持主动检查点的程序可真正续算；否则安全完成或终止后重算该阶段，不冻结占有文件锁的进程。
4. 额度暂停：保存 run、输入版本及原生 thread/turn；下一次真实可用额度确认后方可继续。
5. 崩溃恢复：已提交节点不重复执行；未发送的 READY 可继续；外部已发送但终态未知先对账，不能确认则 UNKNOWN、人工核查，禁止盲重试。用户可对特定已知失败尝试重试，非幂等写入需额外确认。
6. 工具或软件确实支持检查点时登记进度、数据版本、恢复参数；模型会话恢复和程序计算检查点不混同。

后台可独立于浏览器长时运行；电脑睡眠或关机时不保证计算仍在运行。持久状态在重新启动后恢复。额度窗口未知或服务侧事件不一致时暂停，不产生重试风暴。

## 5. 数据资产、版本与 DataRef

### 5.1 数据原位保存

平台移动元数据和数据引用，专业工具按需读取本地数据。数据资产可以是一张表、图层、文件组、目录、数据库的子集；ID 与路径分离，根路径别名变更不需重做工作流。引用指向固定 revision，不指向“随时最新”的可变文件，否则不能保证重跑使用同样材料。

~~~json
{
  "objectId": "road_network",
  "revisionId": "rev_003",
  "kind": "artifact",
  "schemaId": "geo/filegdb@1",
  "locator": {
    "type": "external",
    "rootId": "project_data",
    "relativePath": "network.gdb",
    "selector": {"layer": "centerline"}
  },
  "fingerprint": {"algorithm": "sha256-manifest", "value": "..."},
  "versionStatus": "verified_external",
  "access": "read_only",
  "origin": {"runId": "run_01", "attemptId": "attempt_14"}
}
~~~

示例不是已有文件或验证记录。完整合同可含 bytes/mediaType、范围、时间、schema 版本、权限和来源。路径解析后做允许根目录、访问权限及 symlink/junction 越界检查；平台不把 URL/任意 shell 字符串当作可信路径。小型 scalar/record 可直接按值传递；大数据 reference 为默认，select 使用字段映射，delta 只有固定 baseline 才成立。模型摘要显式生成独立版本，不隐式替代原始证据。

### 5.2 三层版本及专业类型

- 外部引用：原位路径 + 版本证据，成本低；外部文件被覆盖即失去旧版，不能声称可恢复。
- 托管不可变成果：重要输入快照/正式成果写入独立位置，保护旧版本；小型适合采用 SHA-256 CAS，大成果保留专业格式和目录，不能为 CAS 强制搬移。
- 独立备份：其他物理设备/经授权备份目标保存不可替代资料、重要版本及 DB 快照，可恢复而非只记录 hash。

快速变化检测采用大小、mtime 等观察信息，非严格完整性证明。已验证且受保护的不变对象可复用指纹；关键入口、提交或来源变化时才完整 hash。文件组采用排序的相对路径与逐文件哈希构成 manifest、包含旁车文件，排除临时文件须由格式适配器明确。对可变外部数据，执行前后核验、获得适当锁或专用快照；不能保证快照/写入隔离时标记限制，不自动命中缓存或宣称严格可复现。

专业格式：
| 数据 | 默认处理 |
|---|---|
| Markdown/TXT/JSON | 本地文本/字段校验；FTS 只索引需要的字段 |
| CSV/Parquet | DuckDB/既有 Python；选择列、过滤、聚合，不统一转换 |
| SHP | 文件组注册、GDAL/GeoPandas/ArcGIS；不遗漏 DBF/SHX 等 |
| GeoPackage/FileGDB | 图层/表 selector；使用专业工具管理，避免活动写入时复制数据库 |
| 图像/栅格 | 原位文件/区域引用，GDAL 或用户工具 |
| 程序及环境 | Git/受管源码指纹，固定运行环境入口 |
| 其他 | artifact + manifest；有专用工具再注册 |

## 6. 程序与 Agent 执行器

### 6.1 本地程序

登记可执行文件、入口、环境、参数 Schema、成立假设、输入输出、最大耗时/权限、并行约束、是否支持 checkpoint、幂等/缓存策略。调用使用参数数组和确定路径，不拼接未审查 shell。ArcPy 等使用已安装的正确解释器，不安装覆盖既有 GIS 依赖。复杂计算由专业工具原位完成并返回 manifest，小统计值可内联。默认在靠近源数据的独立暂存位置写结果，不覆盖原件；权限需要真实强制或确认，不依赖提示词承诺。对于外部软件可能写入原目录/锁文件的操作，事先定义工具约束。

### 6.2 AI

App Server 使用安装版本生成/匹配 TypeScript/JSON Schema 协议：initialize，thread/start 或 thread/resume，turn/start，item/turn 事件，tokenUsage，rateLimits，turn/interrupt；支持且明确操作时 turn/steer。模型及 effort 从本机能力确认，旧项目 GPT-6.2 Sol/Medium、GPT-6.3 Astra 仅默认候选，不硬编码或偷偷升级。CLI 非交互模式 --json 作为有限后备，不假装具备同等中途控制。

Agent 输入：固定角色提示词、任务、明确的输入端口值、DataRef manifest、必要反馈、经授权的知识命中值；稳定前缀优先，平台主动注入正文可默认 32 KiB UTF-8 可调（不是 Token 上限），必需材料超额提示用户调整，不静默截断科学证据。原生工具输出和会话历史另计。每个角色/任务按配置 fresh 或 resume-within-task；独立审查默认 fresh、证据固定且不读取对方结论。跨角色、项目、权限或提示词修订时不隐式共享 thread。原生日志中未公开的内部思考及隐藏模型 prompt 不可见；记录实际提交、工具事件、数据产物和用量。

Agent 输出必须通过约定 Schema 或文件 manifest，原生 completed 事件不直接等同科研成功。额度错误/未知终态需识别、核对，而非看到 completed 即启动下游。

## 7. 计算能力注册中心及 AI/程序分工

三条分析路线：
A. AI 直接处理语义判断、定性材料、探索和解释；必要时按需查询数据。
B. AI 设计方法 → 已有工具查找/缺口判断 → AI 编写代码 → 独立审查与确定性测试 → 程序执行 → 科研结果解释/审查 → 经授权注册正式工具。审查程度随风险调整；不能让 AI PASS 取代测试。
C. 已登记程序：固定版本直接调用 → 自动校验 → 输出，需要语义解释时显式追加 Agent。固定程序电池本身 0 次模型调用。

ToolRegistry 是可执行能力库，不是不断让 Agent 读源码的代码堆。每个工具有稳定 ID/版本，描述、标签、输入输出 Schema、适用/不适用条件、实现入口、运行环境指纹、代码版本、参数默认值、文件读写能力、资源约束、测试及验证状态、来源。状态 draft/tested/approved/deprecated 等，未验证不标可生产使用。源代码及测试保存原处或 Git；改变工具形成新版本，历史 run 保持锁定旧版。代码不是自动运行的任意文本，新增工具需权限及发布规则。

复用优先级：
1. 已绑定 tool_id@version：跳过模型检索、阅读及重新审查；按 Schema 校验后执行。
2. 未绑定：先用类型/版本/权限/标签/精确关键词过滤，FTS5 BM25 搜索少量候选，AI 仅必要时判断语义适用性；按需读一个完整 manifest。无候选或不确定时返回可见状态，不在后台开 Agent 寻找。
3. 仅当现有工具不满足需求，显式进入开发/修改工作流。新工具生成代码、验证及注册，复用旧有算法优先；不要为普通参数变化修改代码。

工具接口返回简要状态、必要结构化数值、输出 DataRef、错误摘要；完整日志、表格、图像在本地，支持按需查询。MCP 若启用，提供有限的 search/describe/run/read，动态范围、调用数和预算；不把全部工具说明注入每个 Agent。项目平台调用不依赖未经本机验证的特定 Responses API tool_search。可批处理同质案例以减少模型启动；独立评价任务不为省 Token 强行合并会话。

方法正确性、实现正确性、数值验证、科学结论是四种不同审查：研究者/AI 可判断方法和结论；代码审查配合已有测试；pytest/Hypothesis、已知答案、数学性质、独立基准、异常输入由确定性程序验证。首次验证是投入，不默认每次调用重复模型审核；数据 Schema、版本、运行环境变化时再判断重验范围。

资源账本记录首次开发/验证成本、工具检索/使用/调试成本、执行与解释成本、重复执行次数。以相同输入条件及成果质量比较直接分析、首次开发和后续复用。累计复用 token = 开发验证 token + 各次实际调用 token；直接分析为各次实际消耗，不将本地计算时间/人工或订阅额度直接等价 Token。没有实测节省比例。

## 8. 缓存、依赖失效与保存

分离文件信息缓存、解析/索引缓存、确定性计算结果缓存、Agent 已验证成果复用、服务端 prompt cache。不同对象的生命周期不能混为“备份”。
确定性缓存键采用 canonical JSON SHA-256（确切输入 revision + executable/source fingerprint + args + relevant environment/dependencies + seed + schema/version + 必要外部条件）；列表顺序不随意重排。缓存命中仍检查目标数据存在、版本/指纹及权限；不可稳定描述外部依赖或具有不可控随机性/副作用的任务禁用自动结果缓存。LLM 结果默认不自动复用，可显式引用旧产物并标注来源，不冒充独立新运行。
通过实际 USED/GENERATED/DERIVED_FROM 关系递归/BFS 失效下游，把结果标 STALE 而非删除；旧 run 固定输入不被最新文件替换。只对用户明确执行的依赖范围重算，移动画布布局不失效。保留 cache hit 来源及节省的实际已知记录，不虚构估算。
版本和成果可标记 pin，待确认活动、重要数据、正式研究成果不能被缓存 GC 清除；清理先列出范围和可恢复性，批准后执行。大型数据不默认建立硬链接用于写入：NTFS 硬链接修改同一文件，不是备份；ReFS block clone 仅支持时考虑，不要求更换磁盘格式。

## 9. 记忆、上下文与知识共享

区分三个东西：Codex thread（会话连续性）、工作流 checkpoint（流程连续性）、长期知识记忆（独立数据对象）。记忆分 agent-private/task/project/global，默认项目隔离，跨项目发布需显式配置。候选记忆有 title/body/tags/scope/source/evidence_refs/status/supersedes；系统只做精确去重、版本和 schema 管理，不后台语义抽取或删除冲突知识。语义提炼、修订判断、摘要由可见 Agent 节点承担，结果可人工批准/拒绝。
SQLite FTS5：权限、作用域、版本及 status 过滤；显式 ID/钉选优先；英文 unicode61、中文 trigram BM25；短查询参数化 substring；必要时 RRF 合并排序（k=60 初始），不直接混合不同 BM25 分值；默认 top 8 小结果，可配置及按需追加。文本分章/记录边界索引和引用，GIS/大型表格走专业查询，不默认全库嵌入向量化。
知识共享采用 blackboard 思想：发布共享知识及关系，而非共享所有聊天；来源、时间、有效性、支持/反驳/修订边可用 SQLite 关系表；不把冲突自动折叠为一个答案。Mem0/Letta/Graphiti/LLMLingua 暂不引入，若实际检索或上下文问题证明需要，再作为独立可见组件。

## 10. 数据谱系、信息溯源、信息贡献、运行监控

W3C PROV：DataRevision/Entity、Attempt/Activity、AgentSpec/Agent；USED、GENERATED、DERIVED_FROM、ATTRIBUTED_TO。记录端口传输、工具可见访问、用户/Agent 声明及 locator；明确“已传输”“可访问”“实际观察到读取”“声明使用”的不同，不推断模型内部究竟吸收了什么。SQLite recursive CTE/BFS/DFS 查询来源与下游版本，范围/深度限制并处理语义环。
贡献可观察指标：新成果/版本、下游消费次数、实际引用、已批准记忆、独立验证、重复字节、资源用量；科学价值需研究者或配置的显式 Agent 审查，不将引用次数变成综合科学评分。可支持去节点/A-B 对照，但非默认额外模型任务。
每条事件有 seq/run/attempt/type/timestamp/payload reference；SSE 带重连 cursor，先补齐持久事件再实时推送。记录真实状态、排队/额度/人工等待时间、工具运行、Token、可显示公开计划/工具调用。输入 token 含 cached 时不重复相加，reasoning 是否包含于 output 以提供方定义为准；累计通知按权威最终值或差额聚合，不逐条相加；未知用量显示未知。全局额度差额可能包括其他账号操作，不归因到单个节点。
App Server account/rateLimits/read/updated 以真实返回适用窗口为准，建议剩余 5% 暂停、新运行前检查；查询不可靠暂停，resetAt 只作为下次检查提示，不保证恢复；事件优先、轮询退避；默认并发 1，可调。不可自动充值/切换付费 API。关闭浏览器不停止后端；电脑停机后依账本恢复。

## 11. 数据库逻辑结构、文件组织与备份

单个本地 SQLite 逻辑表组（实际可合并）：
- config: projects、workflow_revisions、agent_specs/identity_template_revisions、component_definitions/revisions、schema_registry、component_dependencies、boundary/param_binding。
- run: runs、activations（含 parent_instance_path）、attempts、events、usage、quota_snapshots、sessions、resource_locks。
- data: data_assets、data_revisions、locators、blobs/manifests、transfers、provenance。
- reuse: tool_versions、tool_validations、cache_entries、checkpoints。
- knowledge: memories、knowledge_links、search_indexes。
- retention: pinned_revisions、backup_records、restore_records。
FK/唯一键、外键启用、schema migrations、短事务、WAL；运行与数据关系的权威记录在同库。SQLite DB 仅本机文件系统，不在网络共享上开启 WAL。DB 在线备份 API，不裸复制正在写入的主库当作完整备份。

逻辑目录（不强制迁移已有科研目录，不为每个项目生成平台代码）：
~~~text
workbench/
  frontend/
  backend/
    graph/
    components/
    engine/
    executors/
    data/
    tools/
    memory/
    monitoring/
  contracts/
  node_templates/  # 身份模板、组件定义与工作流模板（可导入导出）
  migrations/
  tests/
  workspace/
    projects/       # 根路径映射、项目配置
    workflows/      # 定义及修订
    database/       # SQLite
    staging/        # 亦可按项目配置同盘位置
    artifacts/      # 受管理版本，原资料仍在原处
    cache/          # 可重算成果/索引
~~~
独立 Restic 备份库放在另一个设备/明确备份目标，不与源盘单纯重复保存；首次备份和后续去重有各自成本。备份重要版本、源资料、项目配置、DB 一致快照；不默认复制所有中间缓存。Windows VSS 可选，专业数据库优先应用级一致复制，VSS 不保证所有应用一致。备份检查及恢复测试必要但本阶段未做。备份周期、保留期限和目标由用户指定，未指定时不执行真实复制或删除。
安全：loopback、访问 token/同源检查；账号凭证沿用本机，不进图/日志/备份配置；工具与文件根路径授权、只读原件、受控暂存；用户知悉模型工具读取的必要数据可能经模型服务处理，不将“数据在本地”误表述为模型推理也完全离线。不得承诺未实测 Windows sandbox 对所有专业软件写操作有效。数据迁移、外部写入、不可逆删除和备份清除均单独授权。

## 12. 开源成果采用方式和不采用原因

| 技术 | 本版处理 |
|---|---|
| React Flow、Graphlib、SQLite、Ajv、Codex 接口 | 直接依赖，职责单一 |
| Python/ArcGIS/ArcPy、GDAL、DuckDB、Git、Restic | 现有/按需工具；专业数据不强制转换或迁移 |
| Rete.js、LiteGraph.js、Dynamo | 借鉴多端口、数据流/控制流、按需计算；不并行运行第二套图引擎 |
| ComfyUI | 借鉴输入签名、惰性求值、拓扑与缓存；不直接复制 GPL 源码进未知许可证项目 |
| Node-RED、Apache NiFi | 借鉴消息、队列、反压、FlowFile 与血缘；不部署为第二控制平面 |
| Temporal、Prefect | 借鉴 durable event/heartbeat/幂等/暂停；单机首版不增加完整服务，复杂跨机需求再评估 |
| Dagster、DVC | 借鉴资产与内容版本、失效；不强制迁移全部大型数据入缓存 |
| LangGraph、AutoGen | 借鉴状态与角色隔离；不另建 Agent runtime 或 checkpoint 账本 |
| Letta/MemGPT、Mem0、Graphiti、LLMLingua | 分层记忆、时序知识、压缩思想；不默认调用额外模型/向量服务 |
| W3C PROV、Blackboard、Flowcept | 采用溯源概念和共享知识设计，不部署完整平台 |
| Langfuse、MLflow | 借鉴追踪与实验留痕；可后续导出，不维护重复运行记录 |
| n8n | 旧流程及成果保留，只读迁移有用部分；不让 n8n 再中转此平台 |

原因：避免多套图、缓存、状态、数据合同和资源统计；不按开源框架的数量衡量系统质量。若将来出现分布式多用户、复杂可靠调度或更强语义检索需求，应通过现有合同替换有限部件，不能在后台再叠加隐形工作流。

## 13. 整体运行示例

案例 A，新分析方法：Data 输入固定版本 → AI 方法设计 → 工具检索 → 若缺口则显式开发/验证子图 → Program 执行 → 确定性校验 → AI 解释 → 独立审查（如需） → Human Gate → 保存成果和候选工具。没有隐藏 reviewer。

案例 B，重复分析：DataRef → 固定 Program 工具版本（有界 Map 可按案例组执行）→ 汇总 → 输出。数据不变且缓存有效则复用；仅一个样本变动时按实际依赖失效，不默认重算全部。可全过程零模型调用。

案例 C，文献综述：PDF/Markdown 引用 → 可选专业提取/检索 → Agent 分析 → 显式知识写入 → 解释/审查；不绑定 GIS。

案例 D，复合 Agent 替换：主图审查 Agent 选择单模型实现，或切换为在构建画布定义的「方法审查并行证据审查 + 程序检验 + 汇总」或「双 Agent 串联」；相同外部语义和 Schema 时保留连线，配置/实现修订变化后失效并形成新 run。双击查看内部节点、时间、token、结果及循环。

案例 E，中断：运行至某 Agent 出现额度不足，账本保存前三个已完成节点及当前 attempt、版本和 thread；暂停队列；确认实际额度恢复且状态核验后续接；不重新执行完成节点，不假定模型私有推理恢复。

## 14. 完整性要求索引、实施边界及待定项

以下索引与独立阶段任务书对应，用于逐项追踪，不是新增功能：

| ID | 需求组 | 主要章节 |
|---|---|---|
| R01 | 通用项目解耦、纯代码调度、Windows 轻量部署 | 0–2, 11–12 |
| R02 | 两类画布、连线编程、普通电池、全局控制 | 3.1–3.3, 3.5 |
| R03 | 电池内可见可调、路径、状态、时间、Token、结果概览和评析 | 3.2, 10 |
| R04 | 统一 Agent 实现选项、身份模板及实例、连线配置、权限 | 3.3–3.4, 6 |
| R05 | 可替换接口、复合组件嵌套、算法与循环封装、公开参数 | 3.4, 4 |
| R06 | 图编译、依赖、条件/并行/循环、批处理、人工断点 | 4 |
| R07 | 本地大型数据原位引用、数据版本/类型/选择器及专业工具 | 5–6 |
| R08 | 文件安全、版本/cache 区分、增量计算、失效、备份恢复 | 5, 8, 11 |
| R09 | 程序电池、算法登记及测试、渐进披露、代码复用边际成本 | 6–7 |
| R10 | Codex 接入、会话、事件、真实额度、可更换模型接口 | 6, 10 |
| R11 | 持久化状态、暂停/恢复、未知副作用对账、资源锁 | 4, 10 |
| R12 | 上下文、记忆、共享知识显式管理及作用域 | 9 |
| R13 | 信息来源/贡献、数据谱系及知识关系、运行监测 | 10 |
| R14 | 前台、工具、数据、记忆及执行器扩展接口 | 2, 3.5, 11 |
| R15 | 实际资源效率、独立备份、可操作部署、旧成果迁移及通用验证 | 7–8, 10–13 |

本轮只汇总需求并编写计划，没有运行程序验证、安装、修改旧工作流或科研数据。分阶段执行任务书明确构建次序、阶段交付物、验收门和失败停止规则；以实际功能通过为准而不是报告写成即视为实现。
仍未确认的用户偏好：允许写入/运行的项目目录和工具权限、账号额度余量与自动恢复、备份目标/周期/保留，以及首个真实验证项目。合理默认值可配置，真实写入备份/迁移涉及授权时暂停询问。模型供应、协议字段、文件系统、专业软件可用性由实施者实测，不让用户猜测。首版不支持无限递归运行、任意模型生成动态执行图、分布式/多用户，不保证专业程序任意指令级暂停、外部副作用 exactly-once 或模型内部推理恢复。没有实测速度、Token 节省比例或产品部署兼容性。前台不预设必须提供不可观测的指标；接口预留不作为功能已实现，默认呈现未启用/未知。
旧 n8n 工作流、旧代码和历史成果保留不覆盖；其中已验证的调用/运行记录可作为参考，不能整份生搬科研调度逻辑。通过不改变后端领域代码运行科研网络及至少一个不同领域工作流验证去科研对象绑定；正式迁移另行授权。

## 15. 核查来源（前期调查的代表性官方文档、源码与问题记录）

本轮为整合此前已调查材料及后来经用户确认的界面/组件设计，不宣称重新核查所有版本。后续实现前核验具体依赖版本。

- React Flow: https://reactflow.dev/learn/customization/handles
- Graphlib (MIT): https://github.com/dagrejs/graphlib
- Rete.js Engine: https://retejs.org/docs/concepts/engine/ ；混合模式 https://retejs.org/docs/guides/processing/hybrid/
- ComfyUI 源码: https://github.com/Comfy-Org/ComfyUI/blob/master/execution.py ；https://github.com/Comfy-Org/ComfyUI/blob/master/comfy_execution/graph.py ；https://github.com/Comfy-Org/ComfyUI/blob/master/comfy_execution/caching.py
- NiFi 数据流及谱系: https://nifi.apache.org/docs/nifi-docs/html/overview.html ；https://nifi.apache.org/nifi-docs/nifi-in-depth.html
- DVC 大数据: https://doc.dvc.org/user-guide/data-management/large-dataset-optimization ；外部引用 https://doc.dvc.org/command-reference/import ；历史社区问题 https://github.com/treeverse/dvc/issues/6977 和 https://github.com/treeverse/dvc/issues/7681
- Dagster 资产版本: https://github.com/dagster-io/dagster/blob/master/docs/docs/guides/build/assets/asset-versioning-and-caching.md
- Temporal 活动与恢复: https://docs.temporal.io/durable-execution ；https://docs.temporal.io/activity-definition ；https://docs.temporal.io/develop/typescript/workflows/cancellation
- Prefect 缓存和暂停: https://github.com/PrefectHQ/prefect/blob/main/docs/v3/concepts/caching.mdx ；https://github.com/PrefectHQ/prefect/blob/main/docs/v3/advanced/interactive.mdx ；历史 Windows issue https://github.com/PrefectHQ/prefect/issues/17585
- Codex App Server: https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md ；https://developers.openai.com/codex/app-server ；历史额度问题 https://github.com/openai/codex/issues/47728 （仅说明需核验版本和错误状态，不代表当前全部版本仍有该问题）
- SQLite: https://sqlite.org/wal.html ；https://www.sqlite.org/backup.html ；https://sqlite.org/fts5.html ；Node SQLite https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html
- DuckDB 按需读取: https://duckdb.org/docs/data/parquet
- GDAL Shapefile: https://gdal.org/en/stable/drivers/vector/shapefile.html
- ArcGIS FileGDB 管理: https://pro.arcgis.com/en/pro-app/3.6/help/data/geodatabases/manage-file-gdb/file-geodatabases-and-windows-explorer.htm
- Windows hard links: https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions
- Restic: https://github.com/restic/restic/blob/master/doc/040_backup.rst ；https://restic.readthedocs.io/en/stable/manual_rest.html
- W3C PROV-DM: https://www.w3.org/TR/prov-dm/
- OpenAI 渐进加载 Skill 概念: https://developers.openai.com/blog/skills-agents-sdk ；API tool search https://developers.openai.com/api/docs/guides/tools-tool-search （不等价于本机 CLI 已具备相同能力）
- 其他初始研究出处见《多Agent数据管理_开源技术研究报告.md》和 V1 的核查入口。
