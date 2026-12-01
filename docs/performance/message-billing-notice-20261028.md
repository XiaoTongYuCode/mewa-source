# 消息内额度不足提示与验证记录（2026-10-28）

额度不足导致 Agent 无法启动或中途停止时，受影响账号在消息气泡内看到“您的额度已用完，您可以在 … 后继续使用，或 升级套餐”。“升级套餐”使用固定站内套餐路由，打开当前登录账号的套餐页，并保留返回原聊天的路径。已有经过检查的后台成果可随提示一并交付。

## 时间与文案

- `resetAt` 来自实际扣费账号当前账期的 `ends_at`；不推测为次日、自然月第一天或套餐整体到期时间。服务端只保留有效的带时区时间，并规范化为 UTC ISO 字符串。
- 前端使用当前界面语言和浏览器本地时区显示年月日、时分及短时区名。它不固定使用北京时间。例如 `2026-11-01T04:15:00.000Z` 在 `Asia/Shanghai` 显示为当天 12:15。
- 缺失或无效时间时显示“您的额度已用完，您可以等待额度恢复后继续使用，或 升级套餐”，不承诺未知的恢复时刻。两种文案均有英文翻译。
- 普通模型错误、共享 token 预算耗尽等不冒充账号额度不足。安静的点子整理、发现任务和记忆维护保持安静；用户要求的后台执行、定时任务和相应续接可显示提示。

## 受信合同与群聊保护

`Message.billingNotice` 只有 `{ type: 'credit_insufficient', resetAt?: string }`。它由服务端识别结构化 `CREDIT_INSUFFICIENT` 错误后创建；不解析模型文字，不接受模型提供的升级 URL、HTML 或动作。消息持久化正文使用通用占位“本次回复暂未完成。”，受影响账号的 UI 用额度提示替换该占位。

内部 `billingNoticeOwnerId` 记录实际付款账号：普通前台模型调用使用源消息发送者，后台任务、唤醒和浏览器操作使用各自已授权记录中的 owner。群聊里不能根据 Agent 的主人或正在查看消息的人重新推断付款账号。

所有公开消息 DTO 都去掉内部 owner 标记；只有付款账号能收到 notice 和恢复时间，其他可见成员仅收到通用占位。覆盖完整/窗口 bootstrap、WebSocket 增量、历史变更、分页与引用、会话摘要、reaction/delete/replay 响应及官方消息管理视图。群聊成员资格与异步查询后的身份重新校验继续生效。客户端切换账号清理请求、快照与历史缓存，迟到响应不能写入新账号的界面。

## 执行与重试

- 启动前额度预留被拒绝时，不发送模型请求；执行期间被拒绝时，结束后续付费轮次，并保存结构化失败提示。
- 浏览器工具返回的安全 notice 转为模型异常时保留已验证的恢复时间。后台浏览器或任务完成回调可直接投递提示，无需为解释额度不足再调用模型。
- PostgreSQL 任务表的 nullable `billing_notice` 与失败状态同次更新，只存 type/resetAt；重启后 delivery 仍能读取。子任务额度不足会向父任务传播失败，阻止继续付费综合。
- 提示使用稳定运行 ID 去重。唤醒失败状态与提示在同一个状态命令中保存；持久化失败保留待保存结果，重试存储，不重新执行模型。提交失败不提前清理重试缓冲或确认通知。
- 唤醒领取任务失败时保持已发布的 pending 状态并释放忙碌标记；不把命令内可撤销草稿保存到外部变量。

## 已运行的验证

| 验证 | 覆盖 |
| --- | --- |
| `server/message-billing-notice-http.test.ts` | 真实 HTTP/WS：首次额度预留失败、第二模型轮次失败，实际模型调用数分别为 0/1；单条持久消息、群聊付款人/其他成员在 bootstrap 与历史分页中的隔离 |
| `server/message-billing-notice-background.test.ts` | 请求型唤醒、安静任务、手动复查、后台任务与浏览器直接投递、幂等与不新增付费解释调用 |
| `server/agent-wake-commands.test.ts` | 真实 COW 状态命令：领取提交失败后恢复；额度提示提交失败后重试，不重复模型或气泡 |
| `server/agent-task-queue.test.ts` | 真实 PostgreSQL 17：启动检查失败、运行失败、子任务传播、普通错误无 notice、重启后 delivery、ACK 与账号隔离 |
| `server/provider.test.ts` | 额度中断保留已观察进度；检查点写入失败不隐藏额度错误；浏览器工具恢复时间传播与停止下一付费轮次 |
| `server/billing-notice.test.ts`、`server/chat-queries.test.ts` | 严格字段挑选、时间校验、付款人隔离、删除/未知类型关闭提示、分页/引用/摘要/历史增量及 PostgreSQL 查询 |
| `scripts/qa-message-billing-notice.ts` | 真实 React + Chromium：单个消息气泡、中文本地时间、英文、未知时间降级、点击到真实 BillingPage 并读取当前账号、普通文字不生成套餐动作、删除后不显示链接 |

本轮针对性验证已通过：Provider 全文件 99 项、PostgreSQL 队列全文件 15 项、唤醒与后台集成 11 项；另通过前台 HTTP、i18n、路由及 Chromium 脚本。`npm run typecheck` 和 `git diff --check` 通过。这是本地合成数据和隔离 PostgreSQL 的证据，不表示已经部署至 ECS。

现已有实际 Linux CI 通过记录：提交 `dfc7ee5` 的前端 browser job `122900968174`（run `40712431372`）顺序通过 `qa-message-billing-notice.ts`、`qa-frontend-performance.ts`、`qa-message-history.ts`、`qa-route-bundles.ts`、`qa-reduced-motion-menu.ts` 五个脚本；后续提交 `bbe1e41` 的同类 job `122912796366` 也已通过。前一个 run 当时另有后端测试失败，因此这里明确记录 job 级通过，不声称整个 workflow 成功或已部署 ECS。

该 Linux job 安装锁定依赖及 `npx playwright install --with-deps chromium`，脚本自建本地随机端口，无需生产服务、数据库或模型密钥。性能脚本使用明确阻塞的刷新响应证明 ACK 不等待刷新，并由 Playwright 时钟推进 reconciliation/reconnect 定时器，不以共享 runner 的绝对延迟作为正确性门槛。历史脚本等待删除增量到达后才释放旧页面，按响应、加载状态和渲染帧检查滚动位置；重连等待实际 around 响应，不依赖短暂的 offline 状态。
