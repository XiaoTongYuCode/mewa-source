# Mewa 本地 Agent 工具、Prompt 与 Markdown 验收（2026-10-30）

本报告区分真实模型/服务实测、自动化受控测试和未实测。**代码中的 79 个工具名不等于 79 项真实外部集成全部通过。** 其中包含 2 个旁聊别名、后台子任务专用工具和内部审核工具；每轮工具由上下文、账户权益与授权共同决定。

本地入口：http://127.0.0.1:4173/__qa/login 。使用独立 PostgreSQL schema、合成账号、本地 Redis、Chromium、Docker Python 和 Docling。模型与公开检索服务是真实调用；Google、真实用户邮箱/日历和钱包未接入此次测试。没有部署到生产。

## 已修复的真实故障

| 触发 | 原因 | 结果 |
|---|---|---|
| 主模型超时后切到 DeepSeek，已有工具历史返回 HTTP 400 | Flash 默认 thinking 模式要求回传 reasoning_content，而 Mewa 的跨模型历史不保存私有推理 | 仅对官方 DeepSeek Flash/Pro 明确关闭 thinking；同样历史请求恢复 200，完整计算→文件→交付通过 |
| 已读取来源，Markdown 表格中的 URL 仍被交付审核拒绝 | URL 抽取把反引号和句末符号当成网址的一部分 | 正确提取链接，保留未知来源拒绝，并指出实际缺失 URL；真实复测保留反引号 URL，一次 publish_artifact 即成功，聊天附上报告卡片 |
| 接到操作任务只回答“我先读取…”便结束 | 开场承诺被当作最终结果 | 对没有任何工具调用的短开场增加一次受限修复；真实重试执行记忆、历史、计划与文档操作 |
| 后台计算完成，工作标记完成后静默，用户没收到结果 | 更新工作状态被当成完成交付 | 用户明确要求返回结果时，完成工具返回待交付义务；禁止静默吞掉结果，并覆盖完成提交后恢复、重复唤醒只投递一次 |
| 关闭浏览器后聊天中的截图链接 404 | 本地截图工具只返回活动会话预览 URL，没有保存图像 | 真正截图并保存到已有 preview 字段；真实关闭后下载 HTTP 200，80517 字节 PNG；保留主人权限和 7 天过期，回归验证越权与过期均 404 |
| 全工具验收后半段找不到已存在的工具 | 描述匹配挤掉精确名称；旧发现工具长期占据有限目录 | 精确名称优先、支持中文逗号/顿号，最新 8 个发现结果优先加载 |
| 文档提交后反复查询 pending，并用 Python sleep 等待 | 当前 managed runner 在前台轮次结束后处理解析队列 | Prompt 禁止无效轮询与 sleep；后续 ready 读取实测通过。仍未实现“解析完成自动恢复原始文档请求” |

Prompt 与 4 个内置技能还统一了：保存≠交付、排队≠执行、清单读取≠独立打开文件、公式缓存≠重算、工具目录≠测试通过。普通失败不阻断无依赖的测试；未配置、未授权、未测和失败分别报告。

## 真实链路结果

| 场景 | 实测结果 | 限制 |
|---|---|---|
| 计算、生成与交付 | 5050 断言通过；XLSX、ZIP 已发布到真实聊天卡片；独立下载并重新打开工作簿，解压 ZIP 后执行脚本也通过 | 工作簿公式保留，但没有 Excel/LibreOffice 公式重算 |
| 网络与来源 | 搜索、抓取、分页恢复完整正文成功 | 修复后保留反引号 URL 的报告一次发布成功；单个公开页面样本不能证明任意网站可用 |
| 记忆、历史、计划 | 偏好保存 revision 2；搜索并读取原消息；更新计划；主动关注关闭 | get_memory 独立回读未做；模型部分 ID 参数曾填错后恢复 |
| 文档 | 真正上传 XLSX → 后台 ready → 正文/关键词/单元格读取；Apples 数量 3；公式缓存为 null | 首轮 pending 需后续读取；PDF OCR 另有真实扫描样本测试，不等同本轮聊天端到端 PDF 验收 |
| 浏览器 | 打开 Example Domain → 读取正文和元素 → 截图 → 关闭 → 最终聊天消息；关闭后下载 HTTP 200，80517 字节 PNG | 点击、填写、下载未对真实外站执行；配置保留本机 DoH 才能避开本地代理 DNS 假 IP |
| 提醒 | 一次提醒真实触发并发送“本地提醒触发验收”，任务最终 completed | 不是长期重复提醒稳定性测试 |
| 后台任务 | 真实 Python 求和得到 2001000、断言通过，最终结果消息送回，工作 completed | 不以排队状态或首次前台答复作为验收依据 |

## 自动验证

最终全套测试 **1354 项通过、0 失败、0 跳过**（114 秒）。最后截图修复另跑浏览器相关 9 项，全部通过；`npm run build` 通过。全套测试使用真实 PostgreSQL、Redis 和本地 Chromium；Google 等外部服务用受控响应验证协议/权限/幂等，不代表真实账户联通。

Docling Python 常规套件 10 通过、1 跳过；另启用扫描 PDF OCR 用例的选定套件 8 项通过。TypeScript、生产构建与 Markdown 安全/结构回归均执行。手机 390px、桌面 1440px 用实际聊天组件验收，没有页面横向溢出。

## 全部工具与逐项效果

“受控回归”表示该类别的本地测试链路有覆盖，**不表示这个工具完成了真实模型端到端实测或所有参数组合都已验证**。下表的测试文件是主要入口，完整测试还涵盖权限、删除来源、取消、版本冲突、分页与恢复。

### 工具发现与运行（4）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `discover_tools` | 实测通过；关键词/名称加载，完整 catalog 与每次 8 项定义分开 | [agent-runtime.test.ts](../server/agent-runtime.test.ts) |
| `calculate` | 实测通过：算术结果与独立 Python 核对 | [agent-runtime.test.ts](../server/agent-runtime.test.ts) |
| `get_current_time` | 实测通过：时间回执用于设置实际提醒 | [agent-runtime.test.ts](../server/agent-runtime.test.ts) |
| `run_code` | 真实 Docker Python 执行，5050 / 500500 断言通过 | [agent-runtime.test.ts](../server/agent-runtime.test.ts) |

### 历史、上下文与身份（9）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `get_memory` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `update_memory` | 真实保存偏好，返回 revision 2；未单独调用 get_memory 回读 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `read_identity` | 真实读取身份字段；未把私有偏好当权限 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `search_chat` | 真实检索 500500，返回两条原消息 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `read_chat_message` | 真实读取检索命中的原始用户消息 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `search_context` | 后台真实调用有回执；独立相关性验收未做 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `read_context_summary` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `search_main_chat` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |
| `read_main_chat_message` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-context-integration.test.ts](../server/agent-context-integration.test.ts) |

### 附件与私有文件（9）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `list_attachments` | 真实列出上传的 qa-input.xlsx | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `read_attachment` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `list_files` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `read_file` | 真实复读文本、Excel/ZIP 清单；一次参数错误后恢复 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `write_file` | 真实保存多版 Markdown 报告；保存与发布分开 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `delete_file` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `create_file` | 真实生成 XLSX、ZIP；另用 openpyxl/zipfile 独立打开 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `publish_artifact` | 真实发布 Excel、ZIP 卡片；修复后带反引号 URL 报告第一次发布即成功 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `begin_private_work` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |

### 计划与技能（4）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `get_plan` | 真实读取当前计划和 revision | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `update_plan` | 真实更新步骤完成状态 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `list_skills` | 实测返回 4 个内置技能 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |
| `load_skill` | 实测读取数据分析技能 | [agent-workspace.test.ts](../server/agent-workspace.test.ts) |

### 资料检索与回执（4）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `web_search` | 真实公开网络搜索 RFC 资料 | [provider-tool-output.test.ts](../server/provider-tool-output.test.ts) |
| `web_fetch` | 真实读取 RFC 2606，8523 字符，原始 truncated=false | [provider-tool-output.test.ts](../server/provider-tool-output.test.ts) |
| `list_tool_results` | 真实读取保存的工具回执目录 | [provider-tool-output.test.ts](../server/provider-tool-output.test.ts) |
| `read_tool_result` | 真实分页恢复网页回执，读至 EOF | [provider-tool-output.test.ts](../server/provider-tool-output.test.ts) |

### 持续工作与后台任务（12）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `create_work` | 真实创建短任务工作记录并关联后台任务 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `list_work` | 真实读取隔离账号工作目录 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `get_work` | 后台唤醒真实读取工作状态 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `update_work` | 后台真实更新完成状态；交付义务另行验证 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `read_work_result` | 后台真实读取 500500 / 2001000 工作结果 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `start_background_task` | 真实排队并执行 Python；排队回执不算完成 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `list_background_tasks` | 真实读取任务目录 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `get_background_task` | 真实查询任务状态 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `read_background_result` | 后台结果分页机制有集成回归；本轮是否实际调用以证据记录为准 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `cancel_background_task` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `delegate_tasks` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |
| `read_task_context` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-work-integration.test.ts](../server/agent-work-integration.test.ts) |

### 提醒、关注与点子（7）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `create_schedule` | 真实创建一次提醒，随后实际触发并投递消息 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |
| `list_schedules` | 真实读取一次提醒配置 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |
| `get_proactivity` | 真实读取主动关注配置 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |
| `set_proactivity` | 真实将隔离账号主动关注关闭 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |
| `list_ideas` | 后台真实读取有回执；点子推荐质量未验收 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |
| `save_idea` | 后台真实调用有回执；独立的发布/拒绝闭环未实测 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |
| `submit_idea_review` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [agent-proactivity.test.ts](../server/agent-proactivity.test.ts) |

### 文档解析（4）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `parse_document` | 真实排队后 Docling 解析 XLSX 到 ready；首轮不能同步完成 | [document-parser.test.ts](../server/document-parser.test.ts) |
| `read_document` | ready 后真实读取；模型曾误填 ID，纠正后成功 | [document-parser.test.ts](../server/document-parser.test.ts) |
| `search_document` | 真实查找 Apples，命中 1 处 | [document-parser.test.ts](../server/document-parser.test.ts) |
| `read_spreadsheet` | 真实读取 Sales!A1:C4，数量 3、公式原文、cachedValue=null | [document-parser.test.ts](../server/document-parser.test.ts) |

### 浏览器（9）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `browser_task` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_open` | 真实 Chromium 打开公开页面，取得标题、正文、元素 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_snapshot` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_click` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_fill` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_scroll` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_screenshot` | 真实截图 1280×800；保存截图后关闭仍可访问，保持主人权限和 7 天有效期 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_download` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [browser-worker.test.ts](../server/browser-worker.test.ts) |
| `browser_close` | 真实关闭，closed=true；最终消息已送回 | [browser-worker.test.ts](../server/browser-worker.test.ts) |

### Google（9）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `google_request_authorization` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_mail_search` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_mail_read` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_mail_attachment` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_mail_prepare` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_calendar_events` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_calendar_freebusy` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_calendar_prepare` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |
| `google_action_status` | 真实 Google 未授权，本轮未实测；受控 API、权限与确认流程回归 | [google-connector.test.ts](../server/google-connector.test.ts) |

### 连接器事件（3）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `watch_connector_events` | 真实 Google 事件未接入；轮询、去重、停止及授权的受控回归 | [connector-events.test.ts](../server/connector-events.test.ts) |
| `list_connector_watches` | 真实 Google 事件未接入；轮询、去重、停止及授权的受控回归 | [connector-events.test.ts](../server/connector-events.test.ts) |
| `stop_connector_watch` | 真实 Google 事件未接入；轮询、去重、停止及授权的受控回归 | [connector-events.test.ts](../server/connector-events.test.ts) |

### 会话交互（5）

| 工具 | 本轮效果 | 主要受控测试入口 |
|---|---|---|
| `ask_user_question` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [provider.test.ts](../server/provider.test.ts) |
| `display_expression` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [provider.test.ts](../server/provider.test.ts) |
| `react_to_message` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [provider.test.ts](../server/provider.test.ts) |
| `send_sticker` | 本轮未做真实模型实测；受控回归覆盖所属链路 | [provider.test.ts](../server/provider.test.ts) |
| `finish_without_reply` | 真实后台中间步骤静默；最终结果不得误静默的回归通过 | [provider.test.ts](../server/provider.test.ts) |

## Markdown 与样式

单个气泡使用 react-markdown + remark-gfm 渲染标题、表格、嵌套列表、引用及代码。HTML 不执行；危险 URL 与带凭据链接不生成可点击链接；按后续用户要求，Markdown 图片直接使用与用户上传图片相同的组件渲染；已有私有截图链接也转换为图片。支持放大、下载和失败重试，远程图片使用 no-referrer，不重复生成网页卡片。代码里的空行和提及不会被再次解析成富文本。

| Before | After | Concept |
|---|---|---|
| 表格直角、重网格 | 12px 圆角外框、浅色表头、仅轻水平分隔，与气泡内边距协调 | [Nested Border Radius](https://craft.gustavofior.com/nested-border-radius) |
| 横向内容缺少剩余范围提示 | 仅有未显示内容的一侧显示柔和渐隐，到边缘自动消失 | [Scroll Fades](https://craft.gustavofior.com/scroll-fades) |
| 表格数字宽度不一致 | 表格启用等宽数字，正文仍使用原字体 | [Tabular Numbers](https://craft.gustavofior.com/tabular-numbers) |
| 链接强调较重 | 细下划线、立即响应 hover | [Hover Restraint](https://craft.gustavofior.com/hover-restraint) |

右侧动态沿用前一提交的有意义事件聚合，不再逐个展示工具调用；内部诊断证据仍保留。参见 [前轮链路与动态报告](agent-chain-verification-20261030.md)。

## 复现与证据

- 启动隔离本地环境：`node --env-file=.env --import tsx scripts/qa-agent-tools.ts`；`--resume` 复用本次隔离账号。需要本机 PostgreSQL、实际模型配置及相应工具服务。
- 提交自定义验收：`node --import tsx scripts/qa-agent-scenario.ts <scenario.json>`，JSON 包含 `id`、`prompt`，可选 `attachmentPath`、`timeoutMs`。
- 首次前台答复只表示该轮结束；浏览器与后台任务还须检查持久结果和后续聊天消息。
- 本地原始回执、测试日志和 UI 截图：`.data/agent-tools-20261030/`（忽略提交）。`session.json`、`launch.json` 有测试凭据，不能分享或提交。
- 主要证据：`optimized-compute-files-result.json`、`binary-check.log`、`live-web-research-result.json`、`optimized-memory-documents-result.json`、`browser-final-evidence.json`、`background-reminder-evidence.json`、`optimized-background-result.json`、`background-final-evidence.json`、`optimized-web-publication-result.json`、`final-live-evidence.json`、`durable-screenshot-check.json`、`browser-final-tests.log`、`markdown-ui.json`、`final-tests.log`。

## 图片展示补充验收

用户指出图片被降成链接后，修正了渲染与图片交付 Prompt。桌面图片宽度 310px、390px 手机上 280px，与用户附件完全一致；旧截图链接和 Markdown 图片均实际加载。点击放大、下载 80517 字节原图、首次 404 后重试成功都已验证，页面无横向溢出或运行错误。证据为 `images-ui.json`、`images-mobile.png`、`image-tests.log`。真实模型也已回复 `![Example Domain 截图](...)`，在实际聊天中加载 1280px 原图并可放大；120 项相关回归、构建通过。证据补充 `live-image-message-result.json` 和 `live-image-ui.json`。这是已有图片/截图的展示能力，未新增图片生成工具。
