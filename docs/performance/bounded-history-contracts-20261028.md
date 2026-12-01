# 有界消息历史、点子和目标查询合同（2026-10-28）

这是本地实现与回归记录；不表示已发布到 ECS 或已验证生产容量。

## 客户端与服务端合同

- 新客户端 bootstrap 和 WebSocket 使用 `history=window-v1&conversationId=...`。快照只携带当前会话最近 50 条持久消息、当前生成状态、跨会话轻量摘要，以及同会话一层引用。未指定会话按主要私聊选择；无权查看指定会话时不返回该窗口。
- WebSocket 另协商 `protocol=delta-v1`。首帧为全量基线，后续按连接 sequence/baseSequence 合并增量；缺帧或乱序重连获取新基线。旧客户端继续使用完整 snapshot。
- `GET /api/conversations/:id/messages` 支持 `before`、`after`、`around` 或 `q`，默认 50 条，最大 100 条，按 `(createdAt,id)` 稳定排列。游标绑定 actor、会话、查询词。返回该 SQL 快照的 revision、双向游标、同会话引用及其公开发送人信息；外部查询结束后重新检查登录和成员资格。
- `MessageHistoryPublisher` 收集已提交消息的修改和删除，默认最多 500 项、2 MiB。溢出或连接版本落后必须 reset。不可变消息引用未变化时不重新编码历史正文。
- 浏览器仅保留当前身份/会话历史；切换身份或撤权清空。重新连接时重新获取完整窗口，并以阅读锚点按需恢复旧页。前插历史保持滚动位置。
- 浏览器按行 revision 合并分页和增量。未加载消息的修改暂存为不可见的有界版本屏障（500 项、2 MiB）；迟到页面采用更新后的消息或 tombstone，不能复活已删除文字。屏障溢出后拒绝较老页面并重新读取。
- 点子和目标列表显式传 `limit=20`，最大 50。列表只返回卡片，详情展开后读取独立 detail。游标绑定授权范围、过滤条件和内容版本；列表改变后旧游标返回 `PAGE_STALE`，客户端重载首屏。目标历史与进行中列表使用独立范围。
- 旁聊搜索使用 `GET /api/conversations/search?q=...&parentId=...`。仅返回可见会话 ID，最多 100 个，并明确返回 `truncated`；前端提示缩小搜索范围。查询防抖、取消旧请求，结果按身份和父会话隔离。

## PostgreSQL 搜索与迁移

`CHAT_QUERY_SCHEMA` 在 schema advisory lock 下兼容添加 `created_at`、`search_text` 生成列和时间/ID 游标索引。`search_text` 使用 immutable 的文本拼接、JSON 字段提取及 coalesce，包含正文、附件名称、已清理附件名称和群聊通知中的参与人名称。

消息搜索和旁聊搜索各用一条带 ACL 的 SQL 读取生成列，不将全库正文加载到应用再分页。任意子串搜索的 GIN 索引必须通过显式性能迁移安装；`performance-migration.ts` 的 `installMessageSearchIndex` 和 CLI `install-search-index` 负责安装，API 启动不会自动安装扩展。迁移读取扩展实际 schema，校验 GIN 列与索引状态，并记录版本校验信息。

## 已运行验证

- `npm run typecheck`。
- `node --import tsx scripts/qa-frontend-performance.ts`：真实 React StrictMode + Chromium + HTTP/WS。验证初载去重、持久化成功后先返回 ACK、后台 reconciliation、相同 revision 临时增量、缺帧恢复、旧协议与身份隔离。
- `node --import tsx scripts/qa-message-history.ts`：真实 React + Chromium，220 条合成历史初始只接收 50 条；前插 50 条后锚点位移 0 px；验证迟到旧页遇到删除、已加载旧消息 tombstone、around 不跨空洞拼接尾页、断线恢复、向后分页、旧附件名搜索、卡片 20→40 与按需详情、旁聊历史搜索、撤权与账号切换。
- `MEWA_TEST_DATABASE_URL=... node --import tsx --test server/message-history-http.test.ts`：独立随机 PostgreSQL schema，实际 async 服务的 HTTP 与 WS；验证窗口/旧客户端兼容、双向和 around 分页、ACL、附件名称搜索、旁聊范围、卡片/detail、历史游标隔离和窗口外删除广播。
- `server/chat-queries.test.ts` 覆盖真实 PostgreSQL 与本地 fallback 一致性、生成列随附件改名更新、搜索通配字符按字面处理、引用隔离、摘要去重字段、游标范围、变更环溢出。
- `src/lib/message-pages.test.ts` 与 `src/lib/snapshot-delta.test.ts` 覆盖迟到消息/引用删除、按行版本屏障、数量/字节溢出、around 空洞、身份与撤权、协议字段校验。

上述浏览器脚本的网络环境是本地合成数据；PostgreSQL HTTP 测试是本地隔离实例。生产迁移与容量验证由发布流程单独执行。
