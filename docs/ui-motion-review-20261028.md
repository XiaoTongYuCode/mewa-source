# Mewa 界面动效与细节评审 · 2026-10-28

本记录包含实现与本地验证；线上状态以发布回执为准。评审覆盖点子/目标、聊天文件、公共按钮与弹窗、朋友/伙伴、账号与登录、套餐、管理后台和公共网站。使用 craft-design-engineering 与 transitions-dev；按钮默认高度采用用户指定的 **32px**，不额外扩展成 40/44px 点击区。内容行、头像、表单输入和手势把手按各自内容布局。

后续按用户批注恢复导航按钮组原有比例：桌面主导航 48px 按钮、26px 图标、12px 间距；底部按钮 44px / 24px 图标；移动导航恢复 44px。导航仍无 hover 图标位移、旋转或缩放，其他标准按钮保留 32px 默认值。

第二轮浏览器批注已落实：

| Before | After | Concept |
| --- | --- | --- |
| 单聊详情显示在线状态和 AI 伙伴标签，名称与资料链接之间留白偏大 | 移除该状态行，名称和资料链接的额外 margin 归零；群聊成员计数保留 | 用户批注；减少重复信息 |
| 新建群聊包含重复说明文案 | 去掉“邀请朋友和 AI 伙伴一起聊天。” | 用户批注 |
| 成员选择行至少 64px，长名字继续撑高 | 40px 单行列表、28px 头像、长名字省略；完整名字保留在标签与 title 中 | 用户批注；紧凑列表与溢出处理 |
| 群聊名称、邀请朋友标签与下方控件间距偏小 | 两处间距统一为 16px | 用户追加批注 |
| “朋友 / AI 伙伴”切换组的内层 32px 加外层 padding，整体高于搜索框 | 整组高度固定为 32px，内部选项 26px、内边距 3px，与搜索框对齐 | 用户追加批注 |
| Modal 底部的单个操作按钮铺满内容区 | 使用内容宽度并靠右，保持 32px 高度；覆盖新建群聊、成员操作、退出登录、设定保存、目标开始和伙伴编辑表单 | 用户追加批注 |
| 大量成员依靠长列表查找 | 超过 8 位显示搜索；列表最大高度 280px，内部滚动，选择在筛选后保留；名称、计数和创建按钮留在滚动区外；极低窗口允许整体滚动 | 用户批注；内容约束与可达性 |
| 邀请链接区显示“7 天内有效”提示 | 移除提示文字，链接有效期逻辑保持原状 | 用户批注 |

此轮验证：生产构建通过；Chromium / WebKit 在 937×1344、390×844、320×568、937×450、390×400 中分别验证 1 位和 1,000 位候选人，共 20 组。检查 40px 行高、长名字截断、无横向溢出、内部滚动、筛选后保留选择、键盘焦点滚动以及创建按钮可见。结果与截图保存在 `docs/qa/ui-motion-20261028/social-comments-results.json` 和 `comments-*.png`。

| Before | After | Concept |
| --- | --- | --- |
| 点子获取完成或新增时直接出现 | 新条目从下方 12px 浮入，400ms 淡入并清晰；React key 保留原条目，后台刷新不重播已有条目 | [Interruptibility](https://craft.gustavofior.com/interruptibility)；transitions-dev Panel reveal |
| 点子/目标详情直接出现、关闭立即消失 | 250ms 缩放淡入、150ms 退出；退出时保留 DOM，重开会反向继续；关闭时恢复原条目焦点，兼容 Safari 点击不自动聚焦 | [Interruptibility](https://craft.gustavofior.com/interruptibility)；transitions-dev Modal |
| 会话中的文件卡片打开后，右侧预览和聊天布局瞬间切换；导航宽度从 72px 变成 64px | 右侧栏 400ms 展开、350ms 收回，聊天宽度与列宽同步过渡；保持 72px 导航；可在退出过程中再次打开 | [Interruptibility](https://craft.gustavofior.com/interruptibility)；transitions-dev Panel reveal |
| 文件拖动、全屏、关闭与重复选择没有统一的焦点和过渡处理 | 拖动时关闭尺寸缓动以跟手；关闭恢复文件卡片焦点；同一文件再次点击仍进入侧栏；保留移动端/全屏焦点约束，支持 Home/End 调整宽度 | [Interruptibility](https://craft.gustavofior.com/interruptibility)；键盘处理采用一般可访问性判断 |
| Ant Design 默认 40px，多处公共按钮为 40–52px；一些 32px 按钮通过透明伪元素扩大点击区 | 公共高度变量和 Ant Design 默认均为 32px；修正登录、点子、工具栏、套餐、社交、后台和公共网站标准按钮；移除相关伪元素扩展 | 用户明确要求；32px 不归因于 Craft 的点击尺寸建议 |
| 按钮 hover 颜色普遍延迟，导航图标悬停时旋转/上浮 | 导航 hover 即时反馈，移除频繁交互中的图标位移；公共按压改为 100ms、0.97，大面积卡片只缩到 0.99 | [Hover Restraint](https://craft.gustavofior.com/hover-restraint)、[Button Press](https://craft.gustavofior.com/button-press) |
| 文件卡片外圆角 16px、内圆角 12px，间距 5px | 内圆角调整为 11px，使内外曲线保持一致间距 | [Nested Border Radius](https://craft.gustavofior.com/nested-border-radius) |
| 公共首页未显式设置 html 画布背景 | 根画布使用页面背景，减少过度滚动时出现异色边缘 | [HTML Background](https://craft.gustavofior.com/html-background) |
| 减少动态效果只取消动画时长，部分按压仍缩放 | 关闭新增位移、模糊和按压缩放；退出计时同步读取 CSS，运行中开启减少动态效果可立即完成退出 | [Button Press](https://craft.gustavofior.com/button-press)、[Interruptibility](https://craft.gustavofior.com/interruptibility) |

共享 Modal 为所有使用方提供入场过渡；双向退出接入点子与目标详情的受控 open 状态。其余使用条件卸载的弹窗保留原关闭语义。已有 tooltip、侧栏翻页、加载占位和状态动画保留；未按数字接近程度批量替换无关动画时长。

## 验证

- 2026-10-28 发布前使用 Node 24.22.1 重新构建，并执行完整 `npm test`：819 通过、142 个环境相关跳过、0 失败；生产依赖审计 0 漏洞。单按钮页脚在 Chromium / WebKit 的桌面、320px 窄屏和 300px 低高度窗口均为内容宽度、右对齐、32px 高度。
- `npm run build`：通过（含 TypeScript）；保留已有的产物大小提示。
- `node --import tsx --test src/lib/*.test.ts`：157/157 通过。
- `node --import tsx scripts/qa-ui-motion.ts`：Chromium + WebKit，分别覆盖 1280px 正常动效、390px 深色正常动效、1280px 深色减少动效、320px 减少动效，共 8 组通过。检查只新增条目入场、旧条目保留、详情快速重开、侧栏宽度中间帧、关闭/重开、同文件重选、键盘尺寸调整、全屏、移动端 Tab 循环、焦点恢复、失败重试、32px 控件和横向溢出。
- `QA_SUITE=social node --import tsx scripts/qa-mobile-ui.ts docs/qa/ui-motion-20261028/social`：72 项通过，涵盖两种浏览器、三种尺寸的社交弹窗与输入区行为。
- `QA_ONLY=ideas,artifact,auth-login,billing-plans,goals,details node --import tsx scripts/qa-loading.ts`：18 组加载前后布局一致、无横向溢出。
- `QA_ONLY=admin-users,admin-activity,admin-usage,admin-plans,admin-commerce node --import tsx scripts/qa-loading.ts`：10 组管理后台加载布局检查通过。
- 首页、关于、隐私、条款页面：1280px / 320px 共 8 组检查通过，标准 CTA 和语言按钮为 32px，无横向溢出，语言菜单可打开。
- `git diff --check`：通过。

浏览器验证使用真实组件与本地虚构数据。专用动效演示的传输层不使用 fetch/WebSocket，服务拒绝 API 写入；没有调用真实模型、购买、发送消息或修改线上数据。截图与结果位于 `docs/qa/ui-motion-20261028/`；交互演示录屏为同目录 `ui-motion-demo.mp4`。

## 本地演示

运行 `node --import tsx scripts/qa-ui-motion.ts --serve`，然后打开 `http://127.0.0.1:4198/ideas`。点击左侧聊天图标可进入文件预览场景。该页面为独立演示，不是实际账号数据。
