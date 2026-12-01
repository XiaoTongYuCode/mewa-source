# 模型路由与失败降级

聊天及用户委托的后台/浏览器执行使用 `MEWA_AI_*`；主动唤醒、定时检查、记忆维护、点子及成果复核使用 `MEWA_PROACTIVE_AI_*`。2026-11-03 起，两组生产配置统一为 DeepSeek `deepseek-flash`，使用 Chat Completions API，直接访问 DeepSeek 官方地址。两组 `FALLBACK_PROVIDER` 均留空，使所有在线推理保持在 DeepSeek。

两组配置支持独立的 `PROVIDER`（`openai` / `deepseek` / `compatible`）、`MODEL`、`BASE_URL`、`API_KEY`、`PROTOCOL`、认证方式、超时和 token 预算。主动配置全部缺省时继承聊天；仅覆盖模型时共用聊天连接；指定主动厂商、地址或认证方式时需提供完整独立配置。专用 `API_KEY` 优先于厂商密钥；全局 `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` 仅自动发送到对应官方地址。

## 当前生产切换配置

[环境配置示例](../.env.example)列出主模型与可选的主动模型配置。使用同一模型时，填写主模型和 `DEEPSEEK_API_KEY` 即可。独立配置主动模型时，按注释填写相应字段。两组专用 `API_KEY` 留空，由官方 DeepSeek 地址选择 `DEEPSEEK_API_KEY`；OpenAI relay 配置留空。主服务重启后，从实际进程环境重新解析两组配置，并分别完成真实模型请求验证。

这同时覆盖普通聊天、用户委托的后台和浏览器执行、各类主动唤醒、定时检查、记忆维护及点子/成果复核。既有 OpenAI 适配器保留，后续切回时可显式配置。

## 可选 DeepSeek 降级

两组均可配置以下字段，将前缀替换为 `MEWA_AI_` 或 `MEWA_PROACTIVE_AI_`：

```dotenv
MEWA_AI_FALLBACK_PROVIDER=deepseek
MEWA_AI_FALLBACK_MODEL=deepseek-flash
MEWA_AI_FALLBACK_AFTER_MS=15000
MEWA_AI_FALLBACK_COOLDOWN_MS=60000
DEEPSEEK_API_KEY=your-deepseek-key
```

降级也接受 `FALLBACK_BASE_URL`、`FALLBACK_API_KEY`、`FALLBACK_PROTOCOL`、输出及上下文预算。配置必须完整，否则启动失败；不会借用 OpenAI 密钥。未配置降级时保留原来的三次请求重试行为。

启用后，主模型发生网络错误、流中断、无响应超时、401/403、408、429、500/502/503/504、可恢复的 Responses 故障或输出长度截断时，当前推理请求切到 DeepSeek。每次请求的无响应时限默认为 15 秒，实际返回字节会续期；这不是整个任务的时限。该次运行后续轮次继续使用降级模型。故障模型冷却 60 秒，期间新运行直接使用降级模型；冷却结束后新运行重新尝试主模型。

Responses 流中的 `response.failed` / `error` 在缺失错误码或返回新的故障码时按上游故障处理；输出因 `max_output_tokens` / `max_messages` 截断时允许切到已配置的备用模型。备用模型未配置时，上游故障最多尝试三次，输出截断直接给出准确提示。明确的内容拒绝、无效输入、额度限制、取消以及原因未识别的 `response.incomplete` 保留停止状态。流中已经出现拒绝内容时，后续失败继续按拒绝处理。

诊断日志保存受长度和字符集约束的事件类型、错误码、错误类型、未完成原因、响应状态和上游请求 ID，配合本地 sourceId 关联请求。提示词、上游错误正文、密钥和推理内容保留在日志边界之外。错误分类依据 [Responses 响应字段](https://developers.openai.com/api/reference/resources/responses/methods/create) 与 [官方错误码说明](https://developers.openai.com/api/docs/guides/error-codes)。

降级在同一工具循环内发生：保留工具调用 ID、已执行回执、权限检查、预算及去重状态；不从原始用户消息重新执行整轮任务。临时未完成的文字会撤回，OpenAI 私有加密推理不会发送给 DeepSeek。每次物理请求按实际模型记录用量，无法确认的失败用量仍按原有规则处理。

取消、Mewa 账户预算不足、工具/内容校验失败、拒绝回答以及 400/404/413/422 等请求错误不会触发降级。ChatGPT 套餐认证禁止自动转为 API 付费调用。

## ECS 网络转发

```dotenv
MEWA_OPENAI_PROXY_URL=https://google-proxy.mewa.site/api/openai
MEWA_OPENAI_PROXY_SECRET=your-independent-relay-secret
```

两个字段必须同时配置。OpenAI 的 `BASE_URL` 仍保留官方地址；两条 OpenAI 路径共用这个显式转发配置，DeepSeek 走自己的直连路径。转发服务要求独立鉴权，只接受固定 OpenAI 推理接口，保留流式响应、上游状态码及 Retry-After；不自行重试，不缓存提示词或返回内容。

转发服务部署目录是 `services/google-proxy`，Google `/api/proxy` 与 OpenAI `/api/openai` 各自独立。新增转发入口不会自动更新 ECS 主应用或其环境文件。修改 ECS 模型配置后需发布对应代码并重启运行中的服务。

接口依据：[Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)、[Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)、[Vercel Streaming](https://vercel.com/docs/functions/streaming-functions)。
