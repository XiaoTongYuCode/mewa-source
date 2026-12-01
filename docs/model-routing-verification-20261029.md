# 模型路由、降级与转发验收 — 2026-10-29

实现提交：`103aed4c7104b63cf458326cf2680153f01d1658`。

## 已完成

- 本地 `.env`：聊天 OpenAI `gpt-6.1-terra`，主动检查 OpenAI `gpt-6-luna`；两组独立配置，并启用 DeepSeek `deepseek-flash` 降级。密钥仅在忽略文件中，未进入源码或浏览器构建。
- 失败降级发生在同一工具循环的单次推理请求上。保留已经完成的回执、工具 ID、权限与预算状态；切换后不重新执行原始整轮请求。支持无响应超时、网络/断流、401/403、408、429 和指定 5xx；校验错误、拒绝、用户取消及 Mewa 预算限制不切换。
- 独立 OpenAI 流式转发路由 `/api/openai` 已发布至现有 `mewa-google-proxy` Vercel 项目，原 Google `/api/proxy` 保持正常。

## Vercel 发布

- 团队：`team_QubjDgv6pVqWb3yq71TR63U5`。
- 项目：`prj_MiYPRfy2W9Xz7RBRyZomOI9wXXpK`，`mewa-google-proxy`。
- 新部署：`dpl_5xfq6cHZnGmeotHRKgAkBevPabAG`，`sin1`，READY。
- 来源：从实现提交导出的 `services/google-proxy` 子目录，在独立临时目录构建上传；不包含 Mewa 主站或本地环境文件。
- 正式入口：`https://google-proxy.mewa.site/api/openai`。插件已回读确认自定义域名指向新部署。
- 回退部署：`dpl_2wthmLCyxw74xzxPiyjhRvq9wWMk`。
- Vercel 仅新增独立的 `MEWA_OPENAI_PROXY_SECRET`（Secret 类型）。OpenAI API key 由调用端逐次传入，不存储在 Vercel 环境中。

## 实测结果

| 检查 | 结果 |
| --- | --- |
| ECS 直连 OpenAI `/v1/models` | 12,042 ms 超时，未使用 API 密钥 |
| ECS 直连 DeepSeek `/models` | 186 ms 返回 401，确认网络可达 |
| ECS 访问 Vercel 临时 `*.vercel.app` 域名 | 不可达，因此正式调用使用现有自定义域名 |
| ECS → 自定义域名 → Terra | HTTP 200、完整 Responses SSE、验证文字正确，2,505 ms |
| ECS → 自定义域名 → Luna | HTTP 200、完整 Responses SSE、验证文字正确，2,492 ms |
| ECS 原 Google 凭据 → Google 公共 JWKS | HTTP 200，返回有效 keys 数组 |
| 本地通过新转发调用 Terra / Luna | 两者均完成一次真实工具调用及最终回复；验收时禁用降级以排除假阳性 |
| 人为断开主模型连接 → 真实 DeepSeek | 自动降级，工具执行一次，返回 `DEEPSEEK_FALLBACK_OK` |

这些是本次时间点的连通性与功能验收，不代表持续可用性承诺。

## 测试

- TypeScript 检查、生产构建、Vercel 两个入口的独立类型检查通过。
- 完整回归：1,025 通过、253 跳过、0 失败；跳过项依赖额外集成环境。
- 最终降级专项：5 项通过，包含断流后保留工具回执、厂商凭据隔离、状态码分类、冷却恢复、流中服务错误和无响应超时。
- 本地详细回执保存在 `.data/verification/`，由 Git 忽略；其中 `.env` 类文件为私密配置，不是可共享的报告。

## 发布边界

本次只发布 Vercel 转发服务，没有修改或重启 ECS 主应用。ECS 回读仍为 `deepseek-flash`、`https://api.deepseek.com`、`chat-completions`。

要让线上主应用使用 Terra/Luna 和失败降级，需要另行发布本实现提交，并在 ECS 配置 OpenAI key、两组模型及降级配置、`MEWA_OPENAI_PROXY_URL` 和独立转发密钥。不能仅修改 `BASE_URL` 指向转发域名。
