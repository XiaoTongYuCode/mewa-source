# 增量附件与工具正文引用维护（2026-10-28）

本地实现，尚未部署。解决每次 `saveDelta` 又全量扫描附件和工具结果引用的问题；本记录不将 projection 的其他线性工作视为已消除。

- `saveDelta` 和 `save` 可复用基线时按 delta 维护引用。完整导入、没有基线的 full save、启动 backfill、显式正文迁移保留完整对账。
- 附件只取本次修改/删除的 message、principal、workspace ID；desired 查询按源表主键过滤，旧引用删除使用 `source_kind/source_id` 生成列复合索引。空来源数组通过 cardinality guard 跳过整条分支，避免 PostgreSQL 为空数组仍扫描小表。
- 文件引用仍在同一 CAS 事务内完成；保留 `FOR KEY SHARE`、FK、reservation 过期校验、引用提交后的 `claimed_at`。无 desired 文件时不执行插入/claim；ACK 不明后尝试清理仍受已提交引用保护。store 与 file factory 共享文件 schema advisory lock，防止并发初始化 DDL 竞态。
- 工具正文在写前按变更 metadata key 读取旧 ID，合并新 ID 与正文 write set。只校验变更 metadata，只清理这些 ID 中已不被任何 metadata 引用的版本。没有相关变化时不执行工具正文对账 SQL。部分索引 `mewa_result_metadata_body` 支持按正文 ID/version 查引用。
- `DatabaseStore.poolMetrics()` 返回真实 `total/idle/waiting`，不借用连接。worker 每个成功或失败 reply 携带采样，bridge 缓存最近 reply 的副本；worker 不可用时返回 undefined。这是最近 reply 的池状态，不是实时跨线程探针。

## PostgreSQL 17 验证

测试数据库为本地隔离实例，版本与生产一致；每项测试使用随机 schema。

`server/incremental-reference-maintenance.test.ts` 的真实 `EXPLAIN (ANALYZE, BUFFERS)`：

| 场景 | 现有数据 | 实际访问 |
| --- | --- | --- |
| 修改一条带附件消息 | 6,000 消息、6,200 引用、6,001 文件 | 消息 PK 1 行、文件 PK 1 行、来源引用索引 1 行；无工具正文对账 |
| 新纯文字消息 | 同上 | 锁定文件 0 行；无工具正文对账 |
| 替换一条工具结果 | 1,200 工具结果 | 正文 PK 1 行、metadata 表达式索引 1 行 |

另覆盖附件/头像/工作区更新及删除、共享文件不误删、过期 reservation 拒绝、失败回滚、ACK 不明后文件保护、工具 metadata key 改指其他 ID、共享 metadata、正文版本替换、孤立 write set 清理和真实池等待数。

37 项相关实 PG17 回归全部通过，包含既有 `postgres-file-references`、`tool-result-body-repository`、`database-store`、`postgres-state-bridge` 和异步文件 HTTP 测试；类型检查与 `git diff --check` 通过。
