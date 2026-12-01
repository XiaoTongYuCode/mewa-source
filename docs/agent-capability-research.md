# Muse、Grok Bot 与 Mewa Agent 能力研究

核实日期：2026-10-11（Asia/Shanghai）。本文研究 Meta 的个人智能体 **Muse** 与 x.ai/bot 的 **Grok Bot**。Muse Spark 是模型，Muse Code 是编程产品；普通 Grok 聊天、xAI 模型 API、同名开源项目都不能直接代表这两个产品的运行能力。

文中“官方确认”表示公开产品/技术文档确实描述该能力，并非本次实际登录验证；“建议”是 Mewa 的工程设计，不是竞争产品内部 API；“基线”记录本次研究开始时的代码，不作为本轮开发完成清单。

## 最值得移植的结论

Mewa 应把伙伴从一次性回复扩展成有持久状态、工具、可追踪成果与后台任务的执行者。身份和记忆常驻数据库，计算只在工作发生时占用。工具覆盖率、权限语义与失败恢复比先给每位伙伴一台桌面更重要。

一个直接影响成本的事实：**Grok Bot 的个人 Bots 按账号共用一台持久云电脑**，共享文件、浏览器登录和命令行凭证；每个 Bot 的独立 screen 不是安全边界。因此，“一个 Agent 一台 VM”并非复刻这些体验的前提。[Grok Bot computer and apps](https://docs.x.ai/grok-bot/computer-and-apps)

Mewa 特有的难点是“别人的伙伴也能加入我的私聊/群聊”。执行身份必须由发起人和会话授权决定，不能把伙伴主人的记忆、附件或账号权限一并带给其他聊天。

## 官方能力矩阵

| 能力 | Muse 已公开内容 | Grok Bot 已公开内容 | Mewa 的适配方向 |
| --- | --- | --- | --- |
| 持久身份与角色 | 名字、头像、个性；主聊天与 side chats。[设计](https://introducing.muse.ai/) | 有名字、职责和独立上下文的长期 Bot。[角色](https://docs.x.ai/grok-bot/bots) | 保留现有伙伴资料；把角色、任务指令、用户数据分开 |
| 长期记忆 | 可查看、编辑记忆文件。[设计](https://introducing.muse.ai/) | 保留偏好、事实和工作摘要；变化中的事实仍需回查来源。[角色](https://docs.x.ai/grok-bot/bots) | 带来源和版本的记忆；明确遗忘；按会话访问范围检索 |
| 主动推进目标 | Goals、后台多任务、定时/事件唤醒；有意义的变化才通知。[设计](https://introducing.muse.ai/) | 关闭客户端仍工作；上下文持续积累。[概览](https://docs.x.ai/grok-bot/overview) | 目标、步骤、状态、下一次唤醒、成果与停止条件持久化 |
| 调度和事件 | 见上一行，具体完整调度协议未公开 | skill 与 routine 分离；routine 支持日程及受支持的外部事件。[调度](https://docs.x.ai/grok-bot/skills-routines-and-automations) | 扩展现有定时任务；用签名 webhook/增量游标接事件 |
| 网页与电脑 | 浏览器访问、填表、预订等行动。[发布](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/) | 浏览器、终端、文件和云电脑。[概览](https://docs.x.ai/grok-bot/overview) | 先做受控搜索/正文读取；需要交互再按需租用浏览器 |
| 编程和自建工具 | Linux 环境可编译代码、开发 skills、自建 API/CLI connector。[安全架构](https://research.meta.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse) | 可将编程任务交给 Cloud Agent，并回传成果。[成果](https://docs.x.ai/grok-bot/files-and-results) | 增加执行器接口；独立沙箱完成短作业；不要直接开放宿主 shell |
| 可复用技能 | 工具能力不限于固定内置项，见上一行 | 成功流程可保存 skill，含输入、步骤、验证、输出与审批条件；可从演示学习。[技能](https://docs.x.ai/grok-bot/skills-routines-and-automations) | 先持久化可编辑的文字 skill，逐步增加受控脚本包 |
| 连接器生态 | 已公布 Asana、Box、Canva、Dropbox、Figma、Notion、Shopify、Slack、Stripe、Zoom 等及 Meta 商业账号。[小企业](https://about.fb.com/news/2026/09/introducing-muse-small-business/) | 支持 Cursor 的 MCP、plugins、skills，以及同服务多账号。[官方指南](https://x.ai/bot/guides/grok-bot-101) | 统一工具注册表、服务端授权和连接状态；按任务加载需要的工具 |
| 多 Agent 协作 | 支持并发 subagents。[安全架构](https://research.meta.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse) | 异步 Bot 消息唤醒、群聊内交接、进行中可接新指令。[协作](https://docs.x.ai/grok-bot/chat-and-collaboration) | 先支持有限的子任务委派；深度、轮数、并发和预算要有上限 |
| 文件与成果 | 文档、PDF、网页和交互 Artifacts。[设计](https://introducing.muse.ai/) | 支持多种文档/表格/媒体输入及可预览成果卡片。[成果](https://docs.x.ai/grok-bot/files-and-results) | 从鉴权文本附件读取、Markdown/CSV/JSON 成果开始，再接 PDF/Office |
| 审批与可观测 | 发送、购买等关键行动可审查；活动轨迹对用户可见。[发布](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/) | 提议动作、审批卡、Auto Review 及 ask/allow 规则。[审批](https://docs.x.ai/grok-bot/approvals-security-and-privacy) | 工具结果、具体提议、最终动作分开存储；UI 展示准确状态 |
| 团队与隐私 | 本次未找到同等完整的 Team Bot 隔离协议 | Team Bot 区分团队记忆和个人笔记；私聊私有；OAuth 使用提问者账号。[Team Bots](https://docs.x.ai/grok-bot/team-bots) | 伙伴可共享，私人记忆和凭证不能跟随共享 |
| 语音与本机 | 官方介绍语音交互；Muse for Mac 的电脑操作需授权。[Connect](https://about.fb.com/es/news/2026/09/todo-lo-que-hemos-anunciado-en-meta-connect-2026/) | 听写、语音通话、语音消息；本机执行单独控制。[协作](https://docs.x.ai/grok-bot/chat-and-collaboration)、[审批](https://docs.x.ai/grok-bot/approvals-security-and-privacy) | 语音为独立适配器；本地 agent 通过显式配对和任务授权接入 |
| 商品交易 | 平台对敏感写入要求逐次批准。[连接器规范](https://muse.ai/platform/docs) | 有人工接管和支付确认边界。[审批](https://docs.x.ai/grok-bot/approvals-security-and-privacy) | 后期按具体商家接入；“生成订单建议”和“订单已确认”不能混淆 |

Muse 的自有邮箱、眼镜与部分支付/旅行合作在发布材料中使用未来或逐步推出表述；不要当成所有账号已经可用。[Connect 英文公告](https://about.fb.com/news/2026/09/the-biggest-news-from-connect-2026)

## 两个产品真正可借鉴的机制

### Muse：权限在执行边界生效

Muse 公开架构把执行环境、凭证服务和 Sentinel 分开；真实凭证在网络边界注入，模型看不到。权限绑定具体目标与用途，受控浏览器支持人工接管。未来 Confidential VM 的计划不能当成当下已兑现的保密保证。[技术说明](https://research.meta.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse)

连接器规范区分 read、write、sensitive write；混合读写按写处理。授权后目标、价格或收件人变化需要重新批准；结果需区分 pending、confirmed、failed 等状态，重试前查状态。[Connector guidelines](https://muse.ai/platform/docs)

Mewa 可借鉴其职责划分，无须先复制整套 VM：服务端工具代理负责权限，凭证不进 prompt、memory 或审计正文；Agent 只提交类型化参数。即使模型错误理解网页，执行层仍拒绝超范围操作。

### Grok Bot：角色、共享资源与执行身份分开

Grok 的企业文档明确每个用户一个 Firecracker microVM，账号内所有 Bots 共用，另有独立编程 Cloud Agent；OAuth token 存在连接器后端。其动作记录和会话内容导出也是不同开关。[企业架构](https://docs.x.ai/grok-bot/teams-and-enterprises)

Team Bot 私聊使用交谈者电脑；共享频道可使用该 Team Bot 的独立电脑。团队公共资料、个人笔记和个人 OAuth 权限具有不同范围。这提供了“同一角色服务多人”的参考，而不是把主人电脑共享出去。[Team Bots](https://docs.x.ai/grok-bot/team-bots)

Mewa 应建模 `actorUserId`、`agentId`、`conversationId`、`ownerId`、`grantId`，避免只靠 `agentId` 决定能读什么。审计也应记录实际发起人，不能把朋友触发的工作记成主人主动授权。

## 研究开始时的 Mewa 基线

以下依据本地源码 `server/provider.ts`、`server/agent-workspace.ts`、`server/app.ts`、`server/attachments.ts`、`src/agent-details-types.ts`；仓库已有未提交工作，本文未改动它们。

| 层 | 已有 | 主要缺口 |
| --- | --- | --- |
| 模型调用 | OpenAI 兼容 Chat Completions；上下文和身份拼装；全轮次超时 | 工具定义耦合在 provider；有限轮次；缺通用能力发现 |
| 现有工具 | `display_expression`、`update_memory`、`create_schedule` | 缺历史搜索、附件正文、联网、文件成果、skill、目标与通用连接器 |
| 私人工作区 | 主提示、soul、memory、revision；仅主人私聊注入私人内容 | 记忆为整段文本；没有来源粒度或分区检索 |
| 调度 | once/daily/interval；IANA 时区；审批；运行和恢复逻辑 | 定时任务当前只做文字回复；尚无事件触发与通用工作流 |
| 审批 | 创建计划的结构化提议，可过期/批准/拒绝 | 缺通用外部动作草稿、参数快照、执行结果绑定 |
| 附件 | 鉴权下载与配额；本地/OSS 存储适配 | 模型只收到文件名，不能读取正文 |
| 协作 | 人与伙伴群聊；真人消息显式 @ 触发，AI 不递归触发 | 没有受控的 Agent 委派协议；不可直接把防循环机制删除 |
| 持久层 | JSON 原子写入；单进程调度；活动历史有界 | 多 worker 需要事务、租约和独立队列，不能多进程共同写 JSON |

## 推荐的工具抽象

以下名称是 **Mewa 设计建议**，不是从 Muse/Grok 私有系统提取的 API，也不表示已全部实现。先用真实数据打通每个工具的权限、执行、持久化和可见结果，再扩大工具数量。

| 工具族 | 建议接口 | 实际价值 | 最低执行环境 |
| --- | --- | --- | --- |
| 时间与精确计算 | `current_time`、`calculate` | 时区转换、时间差、预算和数量计算 | 普通服务；计算用解析器，禁止 `eval` |
| 当前聊天知识 | `search_history`、`read_attachment` | 找旧约定、读当前会话上传的文本/CSV/JSON | 服务端权限查询和限长文本提取 |
| 长期记忆 | `memory_search`、`memory_upsert`、`memory_forget` | 按主题读取稳定偏好；纠错和遗忘 | 数据库；检索只在允许范围内 |
| 成果与文件 | `artifact_list`、`artifact_read`、`artifact_write` | 保存可修改的清单、报告、表格、代码片段 | 数据库/对象存储；私有下载 |
| 技能库 | `skill_list`、`skill_read`、`skill_save` | 将一次成功流程转为下次可用方法 | 文字和元数据；保存版本 |
| 目标与任务 | `goal_create`、`goal_update`、`task_list` | 分解目标、标记阻塞、展示完成证据 | 数据库；不需要后台空转 |
| 日程与触发 | `schedule_list`、`schedule_propose`、`schedule_update`、`event_subscribe` | 持久提醒、日报、状态变化通知 | 有界 worker、持久队列 |
| 公开网络 | `web_search`、`fetch_url` | 实时研究、比对来源和跟踪变化 | 隔离网络代理；搜索服务按配置启用 |
| 连接器 | `discover_tools`、具体 typed connector tools | 邮箱、日历、文件、任务系统的真实读写 | API/MCP broker；凭证由服务端绑定 |
| 委派协作 | `delegate_task`、`get_task_status`、`cancel_task` | 让研究、整理、校验专长并行 | 按任务模型调用；资源预算共用 |
| 代码与转换 | `run_code`、`convert_document` | 数据分析、PDF/Office 输出、代码验证 | 短生命周期容器/受限 sandbox |
| 浏览器与电脑 | `browser_open`、`browser_snapshot`、`browser_action`、`request_takeover` | 无 API 的网站交互、视觉检查 | 按需独立浏览器/桌面执行器 |
| 人工输入与外部写入 | `request_input`、`propose_action`、`get_action_status` | 收件人和内容可审阅；阻塞后继续 | 可信 UI + 服务端审批记录 |

工具注册表至少声明：输入 schema、输出 schema、权限范围、读写类别、是否需要执行器、超时、输出上限、幂等策略。能力发现返回当前真正可执行项；缺密钥、连接未授权、服务失败均返回准确原因，不降级成虚构成功。

MCP 是接入协议，不代替授权。xAI 的 Remote MCP API 当前明确不支持 Responses API 的 `require_approval` 参数；不能以“接了 MCP”推断写入已有人审。若 Mewa 以后采用该路径，审批仍须由 Mewa 自己执行。[Remote MCP Tools](https://docs.x.ai/developers/tools/remote-mcp)

## 避免“每 Agent 一台常驻 VM”的方案

推荐把**身份状态、执行资源、密钥权限**分成三个对象。伙伴的长期存在由持久数据表示，不由运行中的操作系统表示。

```text
Mewa 私聊 / 群聊 / 计划 / 事件
               │
               ▼
    调度器 + Run 状态 + 权限检查
               │
       ┌───────┼────────┐
       ▼       ▼        ▼
   类型化工具  浏览器池   代码/文档沙箱池
   API/MCP     按需租约   按任务创建和回收
       │       │        │
       └───────┼────────┘
               ▼
      成果 / 活动 / 审批 / 通知

持久数据库：身份、记忆、技能、目标、Run、授权
私有对象存储：附件、成果、必要的执行状态
凭证服务：授权账号、加密 token、撤销与短期凭证
```

| 方案 | 适合任务 | 成本特点 | 边界 |
| --- | --- | --- | --- |
| 类型化 API 工具 | 聊天历史、记忆、文件、搜索、日历、邮件 | 无每 Agent 常驻 CPU/内存；最适合当前 Mewa | 每次调用都鉴权，外部输入视作数据 |
| 按需浏览器 | 登录后查资料、填表、无 API 网站 | 按活跃任务数扩容；可闲置回收 | 同一账号会话可复用，跨用户 cookie/profile 必须隔离 |
| 短作业 sandbox | Python/JS 分析、文档生成、用户代码 | 为真实运行时间付资源成本 | 限 CPU、内存、进程、时间、文件和网络；执行器不挂宿主密钥 |
| 每用户休眠环境 | 经常用桌面、需完整 Linux 状态 | 多 Agent 摊薄同一用户环境；仍有持久磁盘/唤醒成本 | Agent 不是隔离边界；适合后续高阶能力 |
| 自带本机执行器 | 用户已有电脑/开发机 | 云端只承担协调；重任务由本机承担 | 电脑离线即不能执行；显式配对和授权；不暴露公网远程 shell |
| 每 Agent 常驻 VM | 少量确实需要独立 OS/权限域的任务 | 空闲资源随 Agent 数量增长 | 可作为专用档位，不应是所有伙伴的默认 |

建议分三档：基础伙伴默认 API 工具；需要浏览器或代码时从池中拿独立租约；确有持久桌面需求的用户再选择常驻环境。不要让多个不互信用户共享有登录态的浏览器，也不要把浏览器 context 当成任意恶意代码的完整隔离边界。

成本核算用真实使用量：

```text
月成本 = 基础服务与数据库
       + 模型输入/输出与重复上下文
       + 搜索/连接器调用
       + 浏览器活跃分钟
       + 沙箱活跃秒数
       + 持久存储和流量
```

例如 1,000 个用户各有 3 个逻辑伙伴，并不意味着需要 3,000 个运行环境；池大小应由同时执行浏览器/代码的任务峰值决定。这个例子只说明容量关系，不是供应商报价，也未假设实际并发率。早期应先测：每种任务成功率、平均工具调用数、模型 token、P95 延迟、浏览器分钟与队列等待，再定容量。

## 运行、记忆与审批的具体设计

### 可恢复的工作

采用 `queued → running → waiting_input / waiting_approval → running → completed / failed / cancelled`。每一步持久化 `runId`、`stepId`、`toolCallId`、输入摘要、真实结果与来源；等待用户时释放 worker。取消必须传递到模型、HTTP 和执行器，取消后的返回值不得写回已结束任务。

外部副作用先写意图，再调用；使用服务商幂等键，超时后先查动作状态。不要宣称通用的 exactly-once：对不支持幂等/查状态的服务，未知结果应留作待确认，不能盲目重试。单纯用模型生成的 tool call ID 去重也不足以覆盖进程重启后重新规划产生的新 ID。

### 可用而不混淆的记忆

记忆记录建议包含 `scope`、`subject`、`content`、`sourceMessageId`、`updatedAt`、`revision`。至少区分 owner-private、当前会话和显式共享知识；群聊不得检索 owner-private。临时任务状态属于 Run/Goal，不属于长期人格。个人纠正覆盖旧版本；遗忘应同步移除索引和后续检索入口。

先用结构化记录加关键词检索；数据量和任务准确率确实需要时再加 embedding。不能把“引入向量数据库”等同于“已有可靠记忆”。读取记忆时仍返回来源和日期，以便知道哪些信息要重新确认。

### 草稿、审批和执行分离

审批记录应绑定发起人、会话、工具名、目标、不可变参数摘要、有效期及一次性消费状态。只通过经过认证的 UI/API 批准；普通聊天文字或网页不能伪造批准。批准前展示具体内容，批准后只执行该参数版本；参数变化产生新提议。

可逆的内部整理和明确允许的读取不必每次打断用户。外部发送、公开发布、删除、购买和权限扩大走具体动作授权；授权可以来自当前明确请求或用户已有精确规则，不能从“认识这个伙伴”推导出无限代操作权。提议、已经安排、正在执行、已成功分别展示。

### 主动工作保持安静

计划关联具体目标与来源，结果保存 lastSeen/version/contentHash。无变化只更新运行记录；只在新发现、完成、失败或需要用户行动时通知。用退避、到期时间、单目标并发锁与总预算防止无限循环；用户手动发来的请求优先于后台检查。

## 推荐落地顺序和验收

| 阶段 | 可交付行为 | 验收证据 |
| --- | --- | --- |
| A：不新增 VM 的实用工具 | 时间/计算；授权历史与文本附件；持久成果；可复用文字 skills；目标与任务查询 | 用真实聊天/附件产出带来源的结果；刷新/重启后仍存在；跨用户读被拒绝 |
| B：联网研究和更完整调度 | 搜索/页面读取；定时任务可调用同一批准工具集；有变化才通知 | 公网可读，私网/本机/元数据地址及跳转被阻止；超时/大响应有界；无变化不重复发消息 |
| C：连接器和可审阅动作 | 先选一个邮箱/日历/文档服务，完成 read → draft → approve → execute → receipt | 有实际连接身份；取消或过期不执行；重启/重试不重复发送；撤销授权立即阻断 |
| D：技能与协作增强 | skill 版本、委派和结果合并、有限事件订阅 | 同一任务只分配一次；循环/深度/预算受限；朋友伙伴不继承主人秘密 |
| E：按需计算机 | 代码/文档 sandbox、浏览器租约、截图/成果、人工接管 | 租约结束后清理；会话隔离；运行中可取消；验证码/登录交给用户；无宿主凭证泄漏 |

每阶段都应让 UI 的能力清单来自服务端实际注册和配置结果。只有测试替身完成的流程必须标注为测试；未接入真实搜索、邮件、浏览器或沙箱时，不展示“已联网”“已发出”“电脑正在工作”。

## 已确认与未公开的边界

- 公开资料足以确认上述产品级能力，但没有给出可直接复制的完整私有工具 schema、任务状态机、默认 prompt、所有并发/保留/速率限制。本文不使用网上泄露 prompt 作为规范。
- Grok Bot 的公开文档存在 rollout、计划和地域条件；具体账号是否开通仍需产品内验证。Muse 发布公告里的未来功能也需要逐项复核。
- 产品拥有某项能力，不表示买同厂商模型 API 会自动拥有它。模型负责推理/生成调用；Mewa 仍须实现工具、权限、持久化、调度与成果展示。
- 两者的“自动审查”不是无条件可靠的安全证明。Mewa 应把模型判断作为辅助，最小权限和服务端验证作为执行条件。
- 本文提出的工具名、分阶段方案和成本模型属于 Mewa 的设计建议；本轮真正实现、测试通过及尚未提供的能力应以代码和交付说明为准。

## 第二阶段实现记录（2026-10-11）

按用户选择，已追加 Playwright、Google、Docling、PostgreSQL + pg-boss 四个模块。架构、真实工具名称、授权边界、资源配额和部署见 [共享执行平台](agent-platform.md)。上文的竞品研究与通用建议保留为设计背景；当前实现以平台指南及源码为准，未把未公开的竞品内部工具当作已复刻。
