# 减少动态效果下的菜单修复

最终实现保留稳定挂载的 MotionProvider、reduced-motion 下的极短单次 animation，以及原来的 `transition:none`。后者必须保留：全局正数 transition 时长会意外启用默认 `transition-property:all`，破坏弹层同步定位。最终受控浏览器验证为 7 项通过；以下保留三轮定位和反事实证据。

2026-10-28，CI #152 的真实浏览器回归发现旁聊菜单首次点击后不可见。8 倍 CPU 节流下，旧生产包可复现相同状态：菜单仍处于打开状态，项目已获得 active 类，但弹层停在 `ant-slide-up-appear-active`，透明度为 0。全局 reduced-motion CSS 禁用了动画，原来的零时长 token 没有关闭组件动画生命周期，组件因此收不到结束事件。

`UIProvider` 改用始终挂载的 `@rc-component/motion` Provider，通过 `motion` 属性响应系统偏好；AntD 的 `token.motion` 保持稳定。这同时避免动态插入 Provider 导致页面重挂和草稿丢失，普通模式继续使用原有动画。旁聊菜单仍按需加载。

直接依赖固定为已存在的 `@rc-component/motion@1.3.3`，没有升级传递依赖。其 `Provider` 为正式导出；Node 解析路径和 esbuild 模块图均确认应用与 AntD 共用一份 context。`npm install --package-lock-only --ignore-scripts --offline --no-audit --no-fund` 校验通过，lockfile 只增加根依赖声明。

针对性验证命令：`node --import tsx scripts/qa-reduced-motion-menu.ts`。脚本加载实际 `UIProvider`、`CompanionSidebar`、`FilledSelect` 和产品 CSS，不复制这些组件的行为；单 Chromium、8 倍 CPU 节流，6 项通过：

- reduced-motion 模式首次点击后菜单可见且无动画。
- 键盘打开、激活操作、Escape 关闭和焦点恢复。
- 下拉选择器可见且可选择。
- 普通模式实际触发菜单动画。
- 菜单打开时切换系统偏好，菜单恢复稳定可见，组件挂载数和草稿不变。
- 打包图中只有一份 motion context。

反事实验证使用完全相同的脚本，只在 esbuild 输入中换回 `d98e88a03f30e7c68eede9e12ba0815000d6ef2f` 的 `UIProvider`。首次点击在原定 3 秒期限内失败，项目为 hidden 且 active，与 CI 故障一致。修复后的脚本没有加长该期限或重试点击；键盘操作等待真实焦点，媒体切换等待实际 motion 类清理，均没有固定 sleep。

CI `browser-regressions` 增加顺序执行的独立步骤，限时 2 分钟。该轮本地只运行叶组件浏览器验证，没有重装依赖、完整 Vite 构建或 Docker 构建；后续 Linux CI 验证记录见文末，不将当时运行的旧镜像长测作为此修复的验证。

已验证源文件 SHA-256：

- `src/components/UIProvider.tsx`：`aed6252536e559aa6cd092f51b5c0afea6c397b6618be1a469943b4a9096b0c8`
- `scripts/qa-reduced-motion-menu.ts`：`7c7ac7ebca467443245b59f9ae5d83e18af3f4620da3692584c7f65b0b9d4271`

后续 CI #154（`7b42b71`）中，完整生产包的路由/菜单测试已通过，但偏好切换测试暴露第二个边界。上述首次本地测试没有固定切换发生时的动画阶段；如果正常动画尚未结束，切换 reduced-motion 会发出 `animationcancel`，而 motion 1.3.3 对已经 ACTIVE 的状态只等待 `animationend` / `transitionend`，不会因 context 的 `motion=false` 自动结束。3 秒后仍 `open=true`、active 项存在，但菜单透明度为 0、高度为 0，因此不是仅等待一次 React 更新即可解决。

第二次最小修复保留 MotionProvider，把全局 reduced-motion 中的 `animation/transition:none` 改为 `0.01ms` 时长、零延迟、动画单次执行，让进行中的动画发出结束事件。普通偏好的 CSS 不变，初始 reduced-motion 仍由 Provider 阻止菜单动画启动。

测试现在在真实 `animationstart` 处暂停 CSSAnimation，切换媒体偏好后仅恢复仍处于暂停状态的动画，确保每次都覆盖进行中的状态。8 倍 CPU、相同 3 秒期限内，修复后的 6 项通过，并明确断言收到 reduced-motion 下的 `animationend`、菜单高度大于 0、透明度为 1、motion 类清理以及键盘/草稿/组件挂载数正确。实测菜单高度为 44px。失败时脚本会记录媒体偏好、打开状态、焦点、动画事件和计算样式，并保存截图。

完全相同的最终脚本仅换回 `7b42b71` 的 CSS，再次确定复现取消事件后永久隐藏的失败。反事实[截图](results/reduced-motion-switch-before-20261028.png)和完整计算样式轨迹保存在[结果 JSON](results/reduced-motion-menu-20261028.json)中。此轮没有改动后端或 Docker 镜像；后续完整生产包的 Linux CI 验证记录见文末。

第二次验证的源文件 SHA-256：

- `src/styles.css`：`fb06a551d48691a06a57883bf3ec6e0c55ddc1a7a05823434e820674a705a607`
- `scripts/qa-reduced-motion-menu.ts`：`79f63f751b976354b4b41f0da58e0d29153af754dbe2286edb880b62bef7ac93`

CI #156（`29e1a08`）随后在额外的选择器鼠标点击处报选项超出视口。进一步几何诊断确认，这是上一轮全局极短 transition 时长引入的 CSS 回归，不能只通过调整夹具布局绕过：1280×720 视口中，触发器位于 `(0,384)`，但弹层在 `(12800,7620)`，选项在 `(12816,7661)`。纯 DOM 对照中，把 `left/top` 从 `-1000vw/-1000vh` 写为 0 后，同步读到的坐标仍为 `(-12800,-7200)`；计算样式为 `transition-property:all; transition-duration:1e-05s`。只关闭 transition，立即读到 `(0,0)`。这与 rc-trigger 临时归零坐标后同步测量的方式相冲突。

最终修复仅恢复原全局 `transition:none!important`，继续保留极短 animation，未修改组件或夹具布局。测试显式固定原本的 1280×720 视口，补充同步定位约束、弹层及选项在视口内的几何断言、实际鼠标选择后状态变成 `second` 的断言；失败记录也包含触发器/弹层/选项的边界、视口、offsetParent、transition 属性和滚动祖先。没有 forceClick、点击重试、扩大视口或延长期限。

最终同一本地命令 7 项通过：选择器弹层为 `(0,420,70.27×72)`，选项为 `(16,461,38.27×22)`，受控进行中菜单动画切换后仍为 `opacity=1`、高度 44px。同一最终测试仅换回 `29e1a08` CSS，稳定在同步定位断言失败（`-12800 !== 0`）。这些本地反事实不因后续 CI 通过而改变，也不作为后端长测或镜像验证。

最终源文件 SHA-256：

- `src/styles.css`：`41b20e5b0121dcbd3af9e8ccfbad5989fb1bb0fecd24ab0ea7dadd4c4a5ba80d`
- `scripts/qa-reduced-motion-menu.ts`：`23246605940ee362fe4bc93b71b5e75031648980488e4ef07e80ec469949c09b`

最终前端修复已有 Linux CI 实际通过证据：提交 `dfc7ee5` 的 browser job `122900968174`（run `40712431372`）通过额度提示、请求性能、历史、完整生产包路由以及受控 reduced-motion 五个脚本；后续提交 `bbe1e41` 的 browser job `122912796366` 也已通过。前一个 run 当时存在独立的后端测试失败，因此这里只确认前端 job 成功，不称整个 workflow 通过。生产包及冷缓存数据见 [Linux 构建记录](results/frontend-route-bundles-linux-final-20261028.json)；上述本地反事实、截图和源文件版本边界继续保留。
