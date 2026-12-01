# 静态资源

运行时资源统一放在 [`public/`](../public/)，构建时由 Vite 复制到输出目录。代码使用 `/avatars/…`、`/brand/…` 等站点相对路径，不依赖本机生成目录。

## 品牌与默认头像

| 资源 | 用途与来源记录 |
| --- | --- |
| [`brand/icon.svg`](../public/brand/icon.svg)、[`brand/logo.svg`](../public/brand/logo.svg) | 导航和登录页。蓝色波浪方案由图像生成工具制作初稿，再用 Potrace 将轮廓转为 SVG 路径；文件不嵌入位图或外部字体。 |
| [`brand/wordmark.svg`](../public/brand/wordmark.svg)、[`brand/app-icon.svg`](../public/brand/app-icon.svg) | 独立字标和应用图标，保留为品牌资源。 |
| [`favicon.svg`](../public/favicon.svg) | 浏览器标签页图标。 |
| `avatars/onboard-1.svg` 至 `avatars/onboard-6.svg` | 注册引导和个人资料中的默认头像。文件由基本 SVG 图形组成，不含远程图片、字体或脚本。 |

## 动态 AI 伙伴头像

个人 AI 伙伴统一使用 [Bloub](https://github.com/jeremy-prt/bloub) 动态 SVG 引擎，用户可选择 8 种形状和 12 种颜色。源码固定于 `b4bb3c1b5f93c7b87a2e8d620f667c4093d97749`，保留作者 Jérémy Perret 的 [MIT 许可](../src/lib/bloub/LICENSE)；React 适配与状态行为说明见 [来源记录](../src/lib/bloub/README.md)及[设计约束](design.md)。运行时不请求外部动画服务。

## 身份卡片背景

SOUL 和记忆卡片使用项目自身的 [CSS 渐变与动画](../src/components/agent-details.css)。开启减少动态效果时显示静态图案。

## 历史 AI 图片资源

下列头像在 2026-10-08 使用图像生成工具分别生成，未使用参考图片。原图为 1254 × 1254 像素、不透明背景，界面使用圆形容器裁切。具体生成提示保留在下方。

| AI 伙伴 | 文件 | 外观 |
| --- | --- | --- |
| Corn | [`avatars/corn.png`](../public/avatars/corn.png) | 玉米形象、绿色叶片。 |
| Milo | [`avatars/milo.png`](../public/avatars/milo.png) | 浅紫色圆形形象。 |
| Nova | [`avatars/nova.png`](../public/avatars/nova.png) | 暖橙色星形形象。 |

这些图片仅为历史资源和旧资料字段保留；当前伙伴目录、聊天和新用户引导均显示动态 SVG，不提供个人 AI 图片选择器。

## 演示图片与 README 截图

旧资料使用的四个 JPEG 路径 `avatars/me.jpg`、`xia.jpg`、`chen.jpg`、`kai.jpg` 分别由项目自带的 `onboard-1.svg` 至 `onboard-4.svg` 导出。保留路径可让已有演示消息继续显示头像。

[公园照片](../public/images/weekend.jpg)使用内置 ImageGen 生成，无参考图，导出为 JPEG。生成提示如下。

> A landscape photograph for a fictional weekend park outing in a social chat demo. A quiet grassy lakeshore curving under willow trees, warm late-afternoon light, a little open blue sky and soft hills in the distance. Natural editorial photography, wide landscape composition, no people, signs, text, logos, buildings or recognizable landmarks.

中英文 README 的明暗预览均来自 [本地演示](../scripts/welcome-snapshot/README.md)，内容为虚构对话。

`server/seed.ts` 提供隔离的演示数据。新建认证数据库为空，注册后为每个账号创建一位专属伙伴，不导入演示真人、聊天或消息。

## Corn prompt

```text
Use case: stylized-concept
Asset type: square Agent avatar for a React social chat MVP, designed to remain recognizable in a 36px circular crop.
Primary request: create one adorable warm little corn spirit as a refined clay 3D toy portrait.
Scene/backdrop: quiet cream-sage studio background.
Subject: a rounded upright creamy-yellow corn cob body with simple sculpted kernel texture, two tiny black eyes, small sage-green leaf feet. No human face. Corn is the only subject.
Style/medium: premium minimalist toy photography, delicate matte clay 3D render.
Composition/framing: square full-bleed portrait, large centered subject occupying about 70% of the frame, face and feet safely inside a circular crop. Strong simple silhouette readable at 36px.
Lighting/mood: warm friendly soft studio lighting, subtle grounded shadow.
Materials/textures: fine matte clay with restrained details.
Constraints: no text, no lettering, no logos, no watermark, no extra characters, no human features.
```

## Milo prompt

```text
Use case: stylized-concept
Asset type: square Agent avatar for a React social chat MVP, designed to remain recognizable in a 36px circular crop.
Primary request: create one adorable rounded pale-purple soft spherical creative spirit as a refined clay 3D toy portrait.
Scene/backdrop: quiet lavender-gray studio background.
Subject: a round soft pale lavender ball-shaped creature, two tiny black eyes and a very small gentle smile. Milo is the only subject.
Style/medium: premium minimalist toy photography, delicate matte clay 3D render.
Composition/framing: square full-bleed portrait, large centered subject occupying about 70% of the frame, face safely inside a circular crop. Strong simple silhouette readable at 36px.
Lighting/mood: soft friendly studio lighting, subtle grounded shadow.
Materials/textures: fine matte clay with restrained details and soft curves.
Constraints: no text, no lettering, no logos, no watermark, no extra characters, no human face.
```

## Nova prompt

```text
Use case: stylized-concept
Asset type: square Agent avatar for a React social chat MVP, designed to remain recognizable in a 36px circular crop.
Primary request: create one adorable cream-orange spherical little star spirit as a refined clay 3D toy portrait.
Scene/backdrop: quiet warm peach studio background.
Subject: a rounded creamy-orange ball-shaped star creature with subtle short rounded star points and two tiny black eyes. Nova is the only subject.
Style/medium: premium minimalist toy photography, delicate matte clay 3D render.
Composition/framing: square full-bleed portrait, large centered subject occupying about 70% of the frame, face and star silhouette safely inside a circular crop. Strong simple silhouette readable at 36px.
Lighting/mood: warm friendly soft studio lighting, subtle grounded shadow.
Materials/textures: fine matte clay with restrained details.
Constraints: no text, no lettering, no logos, no watermark, no extra characters, no human face.
```

## 其他图标与插画

邀请页和空聊天的挥手图标由 Phosphor 的 `HandWaving` 导出，随附 [MIT 许可](licenses/phosphor-icons.txt)。点子分类使用五张生成的图标，套餐插画的生成记录见[素材说明](plan-card-art.md)。首页另附 [Bloub](../public/welcome/assets/BLOUB-LICENSE.txt) 和 [Lucide](../public/welcome/assets/lucide-license.txt) 声明。
