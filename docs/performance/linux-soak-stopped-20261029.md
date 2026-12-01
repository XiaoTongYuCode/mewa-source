# Linux 长测主动停止回执 — 2026-10-29

用户要求停止测试后，已取消 这次 GitHub Actions 测试。GitHub 最终状态为 **cancelled**，不是完成两小时测试或性能验收通过。没有重跑或修改在途 harness。

本次只保留取消前已经产生的观测。完整聚合记录见 [停止时的部分结果](results/container-linux-7b42b71-stopped.json)。这份记录与较早的本机 `88d38ad5…` 两小时基线独立，不能混用版本或验证结论。

## 版本和运行环境

- 固定提交：`7b42b714616e02c2168d5747478807b60ee305bb`；workflow attempt 1，job `122880928645`。
- 镜像：`sha256:0c36f5a22857d5704ddd95e26fdbb1b8b2599c3b13378c109949e9cbe923a7dc`；OCI revision 与固定提交一致。
- 逐文件核对了镜像内 118 个 Git 跟踪的服务端源文件和 4 个挂载的 harness 文件，均与固定提交一致。镜像另包含构建产物 `postgres-state-worker.mjs`，其摘要保留在 manifest 中；没有把生成产物冒充 Git 源文件。
- 镜像 119 文件 manifest SHA-256：`66db2370d3e748c678a74b339f579fac3c9daa4564b0ac8b22a1f4bbece333cf`。Harness SHA-256：`1a53202547acde4850c2695b7b54dc29035d344d6ebbc6885e44b1ad8127f832`。
- Linux x64，kernel `7.0.0-1017-azure`，2 logical CPUs，Intel Xeon Platinum 8573C，主机内存 8,315,998,208 bytes；Docker 29.4.2。Runner Node 24.21.0，应用镜像 Node 24.22.1。
- API、worker 各限制 512 MiB 和 1 CPU，`--memory-swap=512m` 禁止额外 swap；PG 限制 768 MiB、40 connections；Redis 限制 128 MiB、dataset 64 MiB。独立 internal network，无公开端口。Utility 容器独立执行造数和负载，不属于应用内存统计。

## 取消前已观察到的部分负载

计划为 7,200 秒、16 用户、固定 20 次/秒、共 144,000 次到达。任务暂停，仅写入人与人聊天消息；没有模型调用、真实 WebSocket 客户端、浏览器任务、支付或上传负载。

最后一条进度日志在 **2026-10-28 16:00:19 UTC**，记录负载 4,980 秒（83 分钟）：99,601 offered、99,601 admitted、0 admission drops、0 HTTP failures，19,920 个客户端消息 ACK。这是取消前的进度截面，没有最终 drain；不能把客户端 ACK 写成已逐 ID 独立查询 PostgreSQL 的 durable ACK 数。

| 操作 | 已完成响应 | P50 / P95 / P99，ms | 最大值，ms |
| --- | ---: | ---: | ---: |
| 点子 | 19,921 | 7.40 / 46.97 / 108.61 | 373.26 |
| 工作 | 19,920 | 2.29 / 21.76 / 97.24 | 358.29 |
| 状态 | 19,920 | 18.71 / 69.10 / 141.90 | 444.43 |
| 消息 ACK | 19,920 | 26.99 / 102.30 / 213.21 | 1,498.04 |
| Health | 19,920 | 0.62 / 14.24 / 66.80 | 352.14 |

以上是 dispatch 到完整响应的累计客户端延迟。聚合 JSON 同时保留 scheduled-arrival 延迟，避免把生成器排队时间隐去。消息 ACK 在这个部分区间内的 P95/P99 低于原方案 150/500 ms 目标，但这不能替代未完成的全程验收。

造数日志确认写入了 700 份正文、1,468,006,400 bytes。**停止发生在最终正文读回和每条 ACK 对账之前**，因此本次没有完整正文 SHA 校验或最终 durable ACK 回执。

## 累计指标和资源范围

事件循环使用不 reset 的独立原生直方图，以下为真实累计分位，不是窗口分位的平均值。它们包含应用启动后的 warmup 和截至采样时的负载；由于主动取消，未覆盖最后一小段进度、最终核验或 close。

| 指标 | API | Worker |
| --- | ---: | ---: |
| 累计起点 UTC | 14:37:06.582 | 14:37:14.425 |
| 最后采样 UTC | 16:00:06.753 | 16:00:14.975 |
| 累计采样时长，秒 | 4,980.170 | 4,980.549 |
| 直方图样本数 | 423,743 | 426,401 |
| 累计 loop P50 / P95 / P99，ms | 10.08 / 20.64 / 46.24 | 10.08 / 11.26 / 60.56 |
| 累计最大 loop delay，ms | 402.92 | 449.84 |
| 已保留进度截面的 PID1 RSS 峰值，MiB | 402.80 | 368.01 |
| cgroup `memory.peak`，MiB | 383.11 | 333.99 |
| 已观察到的 current / peak / max swap，bytes | 0 / 0 / 0 | 0 / 0 / 0 |
| 已观察到的 OOM / OOM kill 计数 | 0 / 0 | 0 / 0 |

API 与 worker 的累计 loop P99 均高于原方案 20 ms 目标；这份部分数据不能标为该目标通过。最后 API 指标覆盖 19,870 次消息响应，少于客户端最后进度的 19,920 次 ACK，因此最后一个累计样本不能代表全部取消前响应。RSS 仅统计保留下来的进度截面，不能代称完整 5 秒采样序列；cgroup peak 则是各容器内核保留的累计水位。PG 连接在这些截面内最高 17 个，包含采样连接。

最后 API query-cache 为 39,773 次请求、29,801 hits（约 74.93%）；worker 累计命令 lease 为 2 次。Redis 有少量 timeout / fallback，记录在 JSON 中；同期保留的 HTTP 进度没有业务失败。这些是该区间的事实，不构成所有降级路径的故障注入验收。

生产 Compose 将 worker 周期 HEALTHCHECK 覆盖为 `127.0.0.1:8788/api/ready`。本次直接 `docker run` 的 frozen harness 沿用 Dockerfile 的 `8787`，只在启动时手动正确探测了 worker 的 `8788`：最后指标中 API readiness 为 166 次、worker 为 1 次。**本次没有验证生产 worker 的周期 readiness 检查**；进程、业务指标和启动探测不能替代这一范围。

这是一台约 7.74 GiB Linux runner 上的隔离合成负载。单服务 512 MiB 上限不能当作整机预算，也不能证明既有 2 GiB ECS 能承载 PG、系统、API、worker、Redis、Docling 与其他服务的重叠峰值。部署仍需遵循已有资源门槛。

## 取消与材料保留

取消请求在 2026-10-28 16:00:16 UTC 提交，16:00:37 UTC 负载步骤确认取消。`always()` artifact 上传步骤成功；artifact `12829849523`、66,257 bytes，GitHub 发布的 ZIP SHA-256 为 `47cbe2e8e5cb467ab56a2b8a468294a4e68351a12210c03da8673141d220d787`。

实际 artifact 只有 allowlist 内四个文件：`runtime-inventory.json`、`report.json.image-source-manifest.json`、`report.json.api.log`、`report.json.worker.log`。缺少 `report.json`，所以没有最终 graceful application exit 或 harness owned-resource cleanup 回执；GitHub 的 orphan-process cleanup 日志不能替代容器、network、volume 逐项移除证明。

原始 artifact 保存在本地 `/tmp/mewa-performance-20261028/linux-soak-7b42b71`（目录 0700、文件 0600），额外只读下载的 job 日志另存受限 `/tmp` 文件。仓库只保存脱敏聚合结果，不包含 env、cookie、私密 fixture、备份或访问链接。未启动新测试，未因这次取消操作任何生产环境。
