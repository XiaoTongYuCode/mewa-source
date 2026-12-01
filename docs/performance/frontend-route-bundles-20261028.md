# 聊天首屏包体与按需页面验证

2026-10-28，下表为初次本地 macOS 生产 Vite 构建、真实 Chromium 冷缓存、合成登录账号与 HTTP/WS 数据的前后对照。相同页面包含主要聊天、已有旁聊、额度耗尽消息。浏览器直接测量实际下载完成的文件；该轮 gzip 统一使用 level 6，避免构建报告与服务器压缩配置不同造成误差。不是 ECS 延迟或容量结论。后续 Linux 最终构建单独记录在文末。

| 指标 | 改造前 | 改造后 | 减少 |
| --- | ---: | ---: | ---: |
| app 主包 | 1,003,216 B | 426,480 B | 57.5% |
| 首次聊天全部 JS | 1,338,050 B | 880,708 B | 34.2% |
| 首次聊天全部 JS gzip | 419,063 B | 287,354 B | 31.4% |
| 首次聊天全部 CSS | 246,148 B | 166,077 B | 32.5% |
| 首次聊天全部静态资源 | 1,594,159 B | 1,056,746 B | 33.7% |
| 首次聊天全部静态资源 gzip | 469,395 B | 324,533 B | 30.9% |

全部静态资源含 JS、CSS、本地图标和 analytics loader，不含 HTML 文档、API/WS 数据；localhost 不加载线上 Umami。JS 请求由 2 个变为 3 个，全部静态资源由 7 个变为 8 个。没有提高 chunk warning 阈值；所有最终 JS chunk 均小于默认 500 KB。改造后 CSS 同时包含本轮独立的手机输入框对齐修复。

## 实现边界

- `BillingPage`、`InitiativePage`、`SocialViews`、`AgentDetailsPanel` 和账号设置按实际路由加载。页面组件、URL、表单、账号 key 和既有 API 骨架屏保持原样。
- 旁聊列表的 Dropdown 仅在旁聊菜单实际展开时加载；已有但隐藏的旁聊不会把 Dropdown/Select 带进首屏。保留原组件库与交互。
- 模块下载期间显示现有 AppLoading，导航及详情关闭入口继续可用；下载失败提供重新加载入口，避免整页空白。
- 管理控制台原本拥有独立 `admin.html` 入口，没有把它误计为聊天首屏代码。模块图验证非首屏页面、Dropdown、Select 不在首聊实际加载模块中。
- 新增独立的会话查询生命周期。旧聊天页卸载只取消聊天查询，不再误取消 AuthGate 正在发出的新账号 `/auth/session`；明确登录、退出、引导完成仍会取消旧会话查询。AuthGate 每次检查主动取消上一检查，确保换账号后不会合并到旧 Cookie 发出的在途请求，并继续使用请求序号拒绝过期结果。

## 验证

`node --import tsx scripts/qa-route-bundles.ts --expect-deferred` 自动生产构建并启动隔离的本地 fixture。验证额度消息升级跳转、阻塞套餐 chunk 时换账号（仅新账号请求账单）、点子/目标、朋友/伙伴详情、账号语言设置、旁聊菜单、真实 chunk 下载失败后重试，以及首屏不请求隐藏页面数据。另有受控旧 `/auth/session` 延迟响应：外部账号切换并广播后必须实际新发一次请求，释放旧响应后仍仅挂载新账号。该用例在修复前生产产物 `app-H1lWDGf8.js` 上失败，在该轮改造后产物通过。

该轮本地 `qa-message-billing-notice`、`qa-frontend-performance`、`qa-message-history` 共 27 项浏览器检查通过；相关路由/查询/状态单测 56/56 通过，包含显式 verify/logout/onboard 对旧会话查询的隔离。类型检查、`npm run build` 和 `git diff --check` 通过。该轮标准构建主包为 `app-CQSZPWqY.js`，与浏览器测量产物一致；Vite 报告 gzip 133.10 KB，其压缩参数不同于表内统一 level 6。

完整对照与各 chunk 最大模块：

- [改造前](results/frontend-route-bundles-before-20261028.json)
- [改造后](results/frontend-route-bundles-after-20261028.json)

后续变化可运行脚本重新测量；使用 `--dist DIR` 可验证已有生产产物，`--report FILE` 保存报告。此项减少的是首屏下载、解析和求值工作；首次打开被延迟的页面仍需要下载该页面模块。

## Linux 最终构建记录

提交 `dfc7ee5d51753e5f4a6113ba30f4d37fad6862ad` 的 Linux 前端 browser job `122900968174`（run `40712431372`）实际通过，生产主包为 `assets/app-CNgja8jv.js`。该次冷缓存测量如下，完整文件与请求清单见 [Linux 结果](results/frontend-route-bundles-linux-final-20261028.json)。

| 指标 | 原始字节 | gzip 字节 |
| --- | ---: | ---: |
| app 主包 | 426,443 B | 132,081 B |
| 首次聊天全部 JS | 880,674 B | 288,368 B |
| 首次聊天全部静态资源 | 1,056,789 B | 325,336 B |

这是一份独立 Linux 测量，不与上面的 macOS 数据合并为同次运行，也不以跨环境的精确 gzip 差值计算代码收益；运行环境与压缩实现会影响压缩字节数。升级路由、换账号隔离、隐藏页面不加载、点子/目标、详情/设置、旁聊菜单、chunk 失败恢复和旧会话响应竞态检查均通过。

该 job 同时通过额度提示、请求性能、历史、路由和 reduced-motion 五个脚本。该 run 当时另有后端测试失败，因此这里只确认前端 job 通过，不表示整个 workflow 成功。后续提交 `bbe1e41` 的前端 browser job `122912796366` 也已通过；未将其未单独记录的包体测量混入上述 `dfc7ee5` 数据。
