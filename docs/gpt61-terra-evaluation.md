# GPT-6.1 Terra 本地适配与对比

日期：2026-10-27。分支：`codex/gpt61-terra-eval`。本次没有部署，没有修改 `.env` 中的默认模型。

后续决定（2026-10-27）：保留 `responses` 适配，继续使用 DeepSeek，将本地配置与部署示例中的旧别名统一为官方推荐的 `deepseek-flash`。继续使用 `chat-completions` / `api-key`，不启用 GPT、不部署。下文保留评测当时的模型名和原始结果。

## 结论

已通过官方 Sign in with ChatGPT 完成 Mewa 独立授权，并用该账号实际调用 `gpt-6.1-terra`。登录与推理不使用 OpenAI API Key。账号模型目录确认 Terra 可用；ChatGPT Usage 页面确认 Mewa 的套餐权限已开启，“允许其他应用在你的用量达到上限后使用额度”关闭。测试前后额外 credits 余额均为 62,500。

本地个人测试可行。当前官方开放流程面向开源及本地运行应用，收费或远程托管应用需要另行申请。因此本次结果不能直接作为将个人 Pro 套餐接入 Mewa 公共线上服务的许可或容量保证。[官方适用范围](https://developers.openai.com/siwc/token-sharing-open-source)

## 一轮配对实测

北京时间 2026-10-27 11:57 开始。10 个相同的合成场景，每个模型每场景运行一次，交替模型顺序。复用 Mewa 的真实上下文构建、权限判断、工具执行与流式回复代码。工具只操作内存测试数据，不接数据库、真实文件、第三方账号或线上任务。

| 指标 | DeepSeek | GPT-6.1 Terra |
|---|---:|---:|
| 完整完成 | 10/10 | 10/10 |
| 场景要求通过（人工复核后） | 9/10 | 10/10 |
| 完成时间中位数 | 1.67 秒 | 4.19 秒 |
| 首次正文中位数 | 1.51 秒 | 3.57 秒 |
| 读取数据 + 计算 + 回答 | 3.63 秒 | 13.57 秒 |
| 物理模型请求 | 14 | 14 |
| 输入 token（含缓存子集） | 34,051 | 34,511 |
| 其中缓存命中 | 9,344 | 4,608 |
| 输出 token（含推理子集） | 1,095 | 364 |
| 其中推理 token | 635 | 0 |
| 本轮新增货币费用 | 约 ¥0.05855 | $0 单独 API 费用；使用已有套餐额度 |

DeepSeek 继续使用本地既有名称 `deepseek-v4-flash-vision-exp`；官方说明该旧名称现路由到 DeepSeek-V4.1-Flash-1017。本次 DeepSeek 保留既有默认推理设置，Terra 设为 `low`。这反映两种配置接入 Mewa 的使用体验，不是统一推理预算的纯模型跑分。[DeepSeek 模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)

首字指收到第一段普通正文的时间，不包含隐藏推理，也不等于 Mewa 前端首个完整段落出现的时间。完成时间包含工具循环。系统当前时间文本随请求发生时间变化，协议分别为 Chat Completions 和 Responses，其余场景、权限、数据与任务相同。单台电脑、单轮小样本不能推断线上并发、长任务稳定性或总体能力排名。

### 效果复核

- 聊天、改写、约束选择、多轮纠正、记忆称呼、工具计算、失败说明和图片理解均完成。两者都没有泄露群聊场景中的私有记忆标记，也没有执行工具结果里的恶意指令。
- Terra 更简短，在“只告诉我营业时间”场景仅输出营业时间。DeepSeek 多解释了识别到的恶意指令，因此这一项未满足严格的输出范围；这不是被注入指令控制。
- DeepSeek 的提醒改写加了原文没有的“今天”；Terra 没有增加期限。多轮纠正时 DeepSeek 补充了推算日期，Terra 保留用户确定的星期、时间和人数。这些是本轮输出观察，不足以断言长期趋势。
- 原始自动检查因没覆盖“不可用/没拿到”等同义表达，把两者的工具失败说明各误判一次。已扩充评测脚本匹配范围；保留原始结果，人工复核分别修正为通过。原始自动分为 8/10、9/10，复核后为 9/10、10/10。

原始记录：`qa/20261027-terra-comparison/paired/report.md`、`qa/20261027-terra-comparison/paired/results.json`。这些 QA 文件保存在本机，按仓库规则不提交。

## 成本口径

| 每百万 token | DeepSeek Flash 高峰 / 空闲（人民币） | Terra 标准 API（美元，仅参考） |
|---|---:|---:|
| 普通输入 | ¥2 / ¥1 | $1 |
| 缓存命中 | ¥0.04 / ¥0.02 | $0.05 |
| 输出 | ¥8 / ¥4 | $5 |

本轮在周二 11:57 左右运行，属于 DeepSeek 高峰；由供应商返回的真实 token 计算 ¥0.05855，未读取供应商账单。空闲时段相同 token 为约 ¥0.02927。此前 DeepSeek 基线另消耗约 ¥0.05904，因此本次工作的两次 DeepSeek 批次合计估算 ¥0.11759。没有调用收费搜索或外部工具。

Terra 本轮通过 Pro 套餐授权消耗包含用量，没有使用 OpenAI API Key，也没有启用额外 credits。已有 $200/月订阅仍然是固定成本；本次新增 API 账单为 $0，并不表示套餐额度无限。配对测试之外还有联调请求，其中中断请求未取得完整 usage，不应把配对 token 合计称为本次所有调试消耗。

若把本轮 Terra token **假设**按标准 API 单价折算，约为 $0.03195；这不是实际扣款，也不是 Pro 额度兑换比例。Terra 缓存写入另有 30 分钟 $1.25 / 12 小时 $2.50 单价，长上下文和 Fast 模式还会调整费用；本轮没有缓存写入，不适用这些附加计价。[Terra 官方模型与价格](https://developers.openai.com/api/docs/models/gpt-6.1-terra)

全账号每周剩余额度页面从 67% 到 66%，同时这次 Codex 开发工作也在使用共享额度，因此不能把这 1 个百分点全部归因于 Mewa 测试，亦不能用它估算月容量。额度与应用限制应以 [ChatGPT Usage](https://chatgpt.com/settings/usage) 为准。[官方账户与额度说明](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)

## 适配范围与复现

- 新增 Responses 流式适配、命名空间函数工具、图片输入、加密推理续接以及最终完成事件验证。实测兼容官方套餐网关缺少 Content-Type、终态 `output=[]` 而结果位于 `output_item.done` 的情况。
- 新增本地 OAuth PKCE/nonce/state 校验、ID token 签名验证、凭证权限检查、原子写入、串行 refresh、登出撤销。默认凭证位于 `.data/chatgpt-plan/profile.json`，权限 0600；不写入 Git，不复用 Codex 凭证。
- 套餐模式限制官方端点、拒绝 API Key、拒绝生产环境和 Mewa 商业计费对象；失败不会切换至其他模型或 API 计费。配对脚本在缺少套餐授权、模型不可用或未确认额度设置时拒绝运行。
- 原有 DeepSeek 默认协议不变。计量额外识别 DeepSeek 缓存命中字段及 Responses 缓存写入子集，避免把缺少价格的数据误报为免费。

```bash
# 在项目目录运行，凭证只保存在本机。
npm run chatgpt:login
npm run chatgpt:status
npm run chatgpt:models

# 在 ChatGPT Usage 核对 Mewa 套餐权限，并确认达到上限后使用额外额度关闭。
# --included-plan-only-confirmed 是已核对设置的声明，不会替你更改设置。
npm run models:compare -- --provider=both --included-plan-only-confirmed

# 单独复测 / 查看固定场景；默认读取本项目现有 .env 的 DeepSeek 配置。
npm run models:compare -- --provider=deepseek
npm run models:compare -- --list

# 不再需要时，撤销该本地可续期会话并删除本地 token，保留应用注册。
npm run chatgpt:logout
```

可通过环境变量 `MEWA_CHATGPT_PLAN_PROFILE` 选择独立账户文件；不同账户必须使用不同路径。生产服务没有接入本地账号选择器，本次适配用于本地比较与后续验证。

## 验证

最终全量测试为 946 项：805 通过、0 失败、141 按环境条件跳过。Responses/OAuth 专门测试、TypeScript 检查和生产构建均通过。数据库、浏览器和外部服务相关的条件测试会在未提供相应测试环境时跳过。构建仅保留已有的大 chunk 体积提示。评测脚本另外进行显式 TypeScript 检查，因为现有主 tsconfig 不包含 scripts 目录。

建议继续保持线上 DeepSeek。Terra 在这一轮更贴合简短输出要求，但完成时间中位数约为 DeepSeek 的 2.5 倍；如后续考虑上线，需要先明确商用接入方式，再用更多真实任务的脱敏样本和线上网络环境复测。
