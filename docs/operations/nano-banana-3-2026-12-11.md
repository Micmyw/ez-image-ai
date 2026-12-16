# Nano Banana 3 专页、搜索用词与生成接入

2026 年 12 月 11 日，EzPic 本地实现。公开入口为 `/nano-banana-3`。英语使用无参数地址，德语、西语和法语分别使用 `?lang=de`、`?lang=es` 和 `?lang=fr`。

## 四个语言市场实际搜到了什么

按语言和国家分别查询了 Google 搜索联想。第一轮搜索完整型号和相关种子词，第二轮查询费用、对比、修图和输出格式。另查同地区的 Google 新闻搜索，核对当地媒体实际使用的措辞。下列联想保留原文。它们能说明这些表达确实出现过，月搜索量、排名和转化率仍未知。

| 市场                         | 完整型号的 Google 联想                                                                            | 相邻需求和来源                                                                                                                                                                                                                                           | 专页如何回应                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 英语，美国                   | `nano banana 3 image generator`、`nano banana 3 cost`、`nano banana 3 vs 2`                       | 搜 `nano banana product photography` 得到 `nano banana product photography prompt`。搜 `nano banana transparent background` 得到 `nano banana transparent background prompt` 和 `nano banana transparent png`。                                          | 标题直接写 Image Generator。杯子原图和真实提示词可一起查看，另设透明 PNG 提示词。FAQ 用尺寸和输出格式比较 3 与 2。          |
| 德语，德国                   | `nano banana 3 kosten`、`nano banana 3 preis`、`nano banana 3 prompts`                            | 搜 `nano banana bilder` 得到 `nano banana bilder erstellen` 和 `nano banana bilder bearbeiten`。搜 `bildhintergrund ändern` 得到 `bildhintergrund ändern mit ki`。GoogleWatchBlog 在报道中使用了“KI-Bildgenerator”。                                     | H1 用“KI-Bilder … erstellen”。价格表排在示例前，解答是否必须订阅。示例说明如何更换产品照背景并保留原来的投影。              |
| 西语，西班牙，并以墨西哥复核 | 西班牙的 `nano banana 3 es gratuito`、`nano banana 3 novedades` 和墨西哥的 `nano banana 3 gratis` | 西班牙搜 `restaurar fotos antiguas con nano banana` 得到 `prompt para restaurar fotos antiguas con nano banana`。墨西哥同样出现 `nano banana restaurar fotos antiguas`。西班牙媒体 20 Minutos 使用“edición de imágenes”。                                | 入口用“Crea imágenes y edita fotos”。价格表靠前并明确付费条件。第一条示例让用户处理旧照片的划痕，同时保留面容、颗粒和原色。 |
| 法语，法国                   | `nano banana 3 prix`                                                                              | 搜 `modifier une photo avec nano banana` 得到 `modifier une image avec nano banana` 和 `retouche photo avec nano banana`。搜 `image fond transparent` 得到 `image fond transparent format`。Le Monde Informatique 的报道使用“retouche d’images par IA”。 | 以 retouche photo 切入，提示词举例更换杯釉颜色并保留反光。FAQ 解释编辑如何计费，以及怎样导出能叠加到其他素材上的透明 PNG。  |

复核特性时又查了四地 Google 联想。英语有 `nano banana transparent background prompt`，德语有 `text in bild ändern ki` 和 `hintergrund transparent machen`，西语有 `cambiar texto en una imagen con ia` 和 `quitar fondo de una imagen`，法语有 `modifier le texte d une image` 和 `rendre le fond d une image transparent`。在德语、西语、法语以型号加“图层”搜索时没得到联想。页面解释图层是为了回答格式和后续编辑问题，搜索量未知。

## Raphael、模型与样图

- 查看了 Raphael 的 Nano Banana 3 专页、提示词入口和站点地图。它把编辑器放在首屏，下面接入 22 条提示词、能力示例、型号比较、定价和 FAQ。EzPic 采用“首屏可操作、示例可回填”的做法，使用自己的图片、文案和价格。
- Google DeepMind 和 Google AI Studio 列出 Nano Banana 3，Google 模型标识为 `gemini-nano-banana-3`。本站调用 Kie 普通任务接口，供应商模型标识为 `nano-banana-3`。文本和参考图共用创建接口，参考图参数为 `image_input`。本站编辑器一次接收一张私有参考图，最多 10,000 字符。
- Kie 普通请求支持 1K、2K、4K 和 8K。Auto 背景支持 JPEG、PNG 和 WebP 参考图，指定透明或不透明背景时使用 PNG 或 JPEG。透明输出使用 PNG。模型的普通调用未提供思考深度控制。
- 杯子原图来自站长的 EZimg 项目，生成记录中的提示词为 “A single pale green ceramic teacup on a cream tabletop, soft window light, square still-life product photo. No words or lettering.” 原始 JPEG 为 1024 × 1024，与该项目的 `sites/ezimg.app/assets/banana3-studio-cup-original.jpg` 逐字节相同。SHA-256 为 `b1e232101ffeddcbdd08abf9b74c6c58467ebd8ec60052ed2e6a9edcb43123f2`。网页展示 768 × 768 WebP，并提供完整 JPEG。其余可回填的提示词是新编写的练习。

- 2026-12-12 为模型页使用 ImageGen 新制了四张视觉示意图，存放在 `apps/saas/public/images/models/nano-banana-3/`。主视觉 `glass-banana.webp` 为 1200 × 800，人像 `prism-portrait.webp`、浮岛 `sakura-island.webp` 和跑鞋 `aqua-runner.webp` 各为 540 × 360，四张共 196,676 字节。配套提示词供用户在编辑器中继续改写，使用 3:2、1K 和 JPEG。图片未经本站 Nano Banana 3 生成验收，不能作为该模型的实测结果。茶杯仍沿用上面的原图、原始提示词及 1:1 构图。

## 模型特性复核

Google DeepMind 的《Nano Banana 3》用局部改图、按十六进制色值指定颜色、换文字保留排版和在上一张图上继续修改来说明精细编辑。本站给出的操作是上传一张参考图，用文字指定改动和需要保留的部分，再用结果做下一次编辑。四语分别示范肥皂标签改字、蜂蜜标签纠错、还原海报上的西语重音，以及把工作室海报标题改成法语并保持单行排版。

Google Flow 可把画面拆成背景、物体和文字，导出保留可编辑文字的分层 SVG。本站的 Kie 普通生成任务交付一张 PNG 或 JPEG。透明 PNG 能让底色从物体周围和镂空处透出，图内文字仍是像素。Kie 的 `nano-banana-3-layer-decomposition` 是独立接口，按实际输出的图层数计费，含一张补全背景和各元素的透明 PNG。`nano-banana-3-upscale` 也是独立接口。本站的四档积分适用于普通生成。

Kie 普通接口文档把 1:1 的 8K 定义为 8192 × 8192 像素，其他宽高比的边长不同。本站 Nano Banana 2 最高 4K，1K、2K、4K 的积分与三代对应档位相同。

## 积分和启用条件

| 输出 | EzPic 积分 / 张 | Kie 公布的成本 / 张 |
| ---- | --------------: | ------------------: |
| 1K   |               9 |           USD 0.020 |
| 2K   |              13 |           USD 0.030 |
| 4K   |              19 |           USD 0.045 |
| 8K   |              38 |           USD 0.090 |

用户已在本次任务中确认四档积分。文生图和改图同价。沿用订阅积分、有效购买积分和符合条件的 2.99 美元 Image Pass，免费赠送积分和游客试用沿用原有适用范围。新通行证权益版本为 `image-pass-all-image-models-2026-12-11-v1`，历史报价继续按自己的权益版本处理。8K 输出沿用现有 25 MiB 的图片交付上限。

普通图片沿用站内的输入与输出审核、原子预留和结算。运行开关是 `MEDIA_NANO_BANANA_3_ENABLED`，缺省关闭。Cloudflare 的独立构建开关为 `MEDIA_NANO_BANANA_3_BUILD_ENABLED`。生产启用前，先让网站、任务执行与恢复进程都能识别新增 SKU、派发路由和权益版本，再开放新任务。本次未改生产设置。

## 本地验证

- 四档的文生图和参考图编辑均通过报价及 Kie 请求格式测试。检查了积分、供应商成本、单张结算上限、透明 PNG 和参考图类型。通行证测试覆盖当前权益、旧版权益和历史购买记录。
- 配置、模型适配器、API、数据库查询、任务执行和 Cloudflare 构建配置的定向测试通过。SaaS 的编辑器、草稿、付费返回、模型导航及公开路由也通过了定向测试。相关工作区的 TypeScript 检查通过。
- 本地 Chromium 的五项验收全部通过。四语直达页分别核对了搜索标题、摘要、首条示例、FAQ、价格、规范地址、语言标记及站点地图。通过语言菜单依次切换英语、德语、西语、法语，再回到英语，地址和正文同步更新。
- 四语特性区逐页检查了本地改字示例、Google Flow 的分层 SVG、本站的单张 PNG 或 JPEG，以及 8K 方图尺寸和二代的 4K 上限。四语在 320 像素宽度下均无横向溢出。这些是页面与操作验证，示例提示词未另发付费任务。
- 浏览器验证了法语透明 PNG 提示词、8K 的 38 积分、登录跳转时保留的草稿，以及模型关闭时的提交拦截。桌面 1440 像素、手机 390 和 320 像素均检查了编辑器、完整型号和页面宽度。
- 浏览器使用本地模型目录，Kie 请求使用模拟响应。本轮未发起真实 Kie 付费任务、账户扣款、第三方登录或生产部署。
