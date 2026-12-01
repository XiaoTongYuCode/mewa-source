# Mewa 宣传页验收

日期：2026-10-19；分支 `codex/mewa-welcome-onfus`，起点 `fe749faa71d08e6fba78e8ef31d27a4a11420ee3`。

## 当前产品展示

- `product-stage halftone` 使用真实 App 渲染后的静态快照。直接导入未经修改的 `src/App.tsx`、现有组件和正式样式；独立开发入口仅以离线示例替代数据传输层。
- 桌面与手机分别以 1280×900、390×920 视口及 2 倍像素导出。页面 picture 在 700px 及以下选择手机版，实际检查 currentSrc 正确、图片加载完整。
- 分享图内产品使用 900×900 视口、2 倍像素导出，确保真实标题区和消息不被错误截断。收尾 CTA 同步使用真实桌面快照。
- 原手写演示的 demo.js / demo.css 已移除。宣传页 iframe 数为 0，不提供图片内的假交互；现有 demo.html 仅保留静态图片预览与应用链接。
- 对话为编写的示例；按用户要求，正式落地页、图片替代文本、FAQ 和分享图不添加测试说明。没有访问用户账号、真实会话或发送真实 AI 消息。
- 快照开发入口不进入生产构建。当前 dist 中没有 fixture、示例身份 ID、4381 地址或快照模块。开发端 client 无网络传输，未知操作拒绝；CSP 禁止连接，服务器拒绝 /api 与 /ws。

## 浏览器

- Chrome 1440px：真实桌面快照完整落在蓝色展示台内，界面无变形；Hero、功能、FAQ、收尾 CTA、页脚均保留共同阅读轴。
- 当前快照版 390 / 320px：document.scrollWidth 为375 /305，均不超过视口；选择780×1840手机图片，未发现水平溢出。768px平板布局也已检查。
- 导航锚点避开65px固定导航；CTA进入现有 /chat。小屏隐藏收尾 CTA 产品图。
- 减少动态效果模式下正常呈现；没有自动播放或循环动画。
- 真实 App 快照环境无浏览器警告或错误；页面图片均加载完整。导出时临时隐藏浏览器翻译扩展浮标，随后恢复。
- 当前版本截图位于 `docs/design-references/onfus/`：`mewa-real-product.png`、`mewa-real-product-mobile.png` 为展示区重点验收，其他 mewa-* 文件记录整页及页脚。

## 分享与服务端

| PNG | 像素尺寸 | 文件字节 |
| --- | --- | --- |
| product-preview.png | 2560×1800 | 225710 |
| product-mobile.png | 780×1840 | 142719 |
| product-social.png | 1800×1800 | 213904 |
| mewa-social.png | 1200×630 | 224445 |

实际 PNG 文件头、尺寸与摘要已记录在 `snapshot-manifest.json`。产品图为 2 倍像素，最终 OG 卡片为 1 倍像素。首页与宣传页具有字面量 OG/Twitter 标题、说明与绝对图片地址。

当前快照版本完成以下检查：

- `npm run build`：通过，包含 TypeScript 检查。现有应用主包893.94kB的体积提示仍存在。
- `node --import tsx --test server/indexing.test.ts`：6/6通过。覆盖分享图MIME、PNG头和尺寸；宣传路由200/308/404；参数页noindex；遗留demo路由的同源嵌入规则；应用/API维持DENY；匿名API与WebSocket仍受保护。
- `git diff --check`：通过。
- Vite开发入口：`http://127.0.0.1:4380/welcome/`。

## 视觉规则与复用

- 用户标注的 hero 眉题、右侧口号、产品下方说明条、全大写区块标签、01/02/03功能标签、收尾眉题均移除，没有以其他装饰补位。
- 导航65px，文本共享24px左内距。收尾CTA为380px高、左右各半；产品图直立自然裁切。手机FAQ为单列，正文14px。
- 页脚为品牌、两行说明、真实邮箱入口、紧凑法律链接、向上渐隐的原创蓝色地景；邮箱来自现有 about/privacy/terms 页面。
- 复用 skill `~/.codex/skills/quiet-product-ui/SKILL.md` 及 `agents/openai.yaml` 已创建，skill-creator 的 quick_validate 通过。
- 重拍方法见 `scripts/welcome-snapshot/README.md`。快照不会随生产UI改动自动更新，修改相关组件后需要重新导出。

## 状态边界

本文记录本地验收；生产发布状态以 Git 提交、CI 和 ECS 发布校验结果为准。社交平台抓图缓存由平台刷新。对话内容为示例，图片内界面不接受交互。参考站素材仅存于研究文件夹；运行页面不请求Onfus、外部字体或追踪服务。

## 最新群聊 Header 同步

2026-10-19：基于当前提交 `dccfa43` 重新渲染三份产品 PNG 与最终 OG。群聊标题不再包含成员计数和在线状态，实际 DOM 对应节点数为0，浏览器错误和警告为空。桌面、手机、分享图均目视检查；宣传页产品窗口仍无投影。此处记录此前 Header 同步；对话随后按用户选择更新，见下一节。

## 今晚不早睡与点阵修正

2026-10-19：用户选定「今晚不早睡」。离线 fixture 已替换为八条海龟汤示例消息，三份实际 App 截图和最终 OG 已重新导出。群聊继续使用当前 App 的标题与头像组件，每次需要 AI 回答的问题保留 @。截图视口增高，以容纳完整开场、猜谜和末句；没有改动正式 App 或压缩其消息间距。

- `#how` 分隔带改用独立 `divider-halftone.svg`：明确白底、蓝色圆点，以点径变化呈现中间浅、两侧深的起伏。
- 页脚重新生成远、中、近景与前景山脊，通过点径、密度和浅雾区分层次。参考用户提供的图片，输出为原创 SVG。产品展示区及收尾 CTA 的原蓝底纹理未更改。
- 浏览器检查 320、500、768、1440 px：未发现水平溢出；手机选择 780×1840，桌面选择 2560×1800；所有图片加载完成；产品窗口阴影为 none。
- 真实 App 的桌面/手机截图在完整消息区均无需滚动即可显示八条消息；分享卡片采用相同对话的局部产品构图。
- 最终浏览器错误/警告列表为空；构建通过，分享及索引检查 6/6 通过。
- 新验收图：`mewa-blue-dot-divider.png`、`mewa-blue-dot-divider-mobile.png`、`mewa-layered-footer.png`、`mewa-layered-footer-mobile.png`、`mewa-tonight-product-mobile.png`，均位于 `docs/design-references/onfus/`。
- 仅本地页面与静态素材更新，未提交或部署；用户当前预览已刷新。


## 正式首页入口

首页按有效会话分流：游客看到静态落地页；“试一试”、登录、开始聊天进入 `/chat` 登录界面；已登录者回到应用。邀请、Google 回调、支付返回、会话直达保留原流程。首页不共享缓存。`/welcome/` 保留预览入口并统一使用根路径 canonical。

标题更新为“ 一起聊想更多 / 您的AI与朋友社区 ”，桌面52px，手机随视口缩小，移除“看看怎么聊”。分享图同步标题并移除说明标签。

发布前本地检查：Node 24 构建通过；完整测试 779 项，654 通过、125 环境相关跳过、0 失败；Python 部署测试 3 项通过，生产依赖审计 0 漏洞。首页专用路由测试 7 项通过。浏览器逐项点击试一试、登录、开始聊天，均打开现有邮箱登录页；320/390/768/1440px 标题两行且无横向溢出。普通请求与 Googlebot UA 的只读索引检查均通过。

### Homepage language support — 2026-10-20

- Header login link replaced with the installed Lucide Languages icon and a Chinese/English menu. Start-chat actions still enter `/chat`.
- Locale negotiation matches the app's `mewa-language` preference, including regional browser languages, persistence, cross-tab storage events, and blocked storage fallback. Actual browser checks covered English-first navigation, system-language changes, manual switching, reload and another tab's preference.
- English covers hero, features, decorative conversation fragments, FAQ, footer, metadata and accessible labels. Screenshots render actual production components with authored English fixture records, including “Not sleeping yet”. Static crawler/no-JavaScript content remains Chinese.
- Browser layout checks passed at 320, 390, 500, 768 and 1280 CSS pixels. No horizontal overflow; language control remains reachable at every width. Dark-system emulation retains `color-scheme: only light`, white background and the fixed dark wordmark.
- Keyboard menu open, Home/Enter selection, focus return and selected-language state verified. Build and 656 local tests passed; 125 environment-dependent tests skipped. CI supplies PostgreSQL integration coverage separately.

### Public information pages and shared texture — 2026-10-20

- About, Privacy Policy and Terms of Service use the same language controller and menu as the homepage. Authored English covers all paragraphs, navigation, page titles, descriptions and accessibility labels. Existing policy dates, Google anchor, links and Chinese wording remain intact.
- Browser verified homepage → About → Privacy `#google` → Terms with English preserved; selecting Chinese on Terms and going back updates the restored Privacy page. Public reading pages also use the fixed light wordmark and light color scheme.
- The product stage reuses `footer-halftone.svg` at 116% height, crops at 50% / 42%, and maps its luminance to pale dots over cobalt via a contained CSS blend. Desktop and mobile renders show the same variable-density landscape as the footer rather than a separate uniform pattern.
- `.wave-divider` computed height is 64px at 320, 390, 768 and 1280 CSS pixels; no horizontal overflow. The mobile override was removed.

### Capability illustration and consistent avatars — 2026-10-20

- Group illustration uses three 44px avatar frames. The companion SVG is cropped within the same frame so its internal whitespace does not make it appear smaller or larger than the human avatars.
- Replaced the abstract idea/plan illustration with a report-checking request and four product capabilities: web search, browser operation, code execution and file reading. Both language catalogs cover the new copy. The illustration is static and decorative; capability meaning is also present in the accessible paragraph.
- Divider stays 64px high, with a 6px dot grid instead of 4px. Generation remains deterministic; footer and product-background assets are unchanged.
- Browser verified Chinese and English at 320, 605, 900 and 1440px: no horizontal overflow, all avatars 44px, all capability rows fit within their scene. Desktop Chinese and mobile English compositions reviewed under dark-system and reduced-motion emulation. Production build and existing language coverage tests passed.
