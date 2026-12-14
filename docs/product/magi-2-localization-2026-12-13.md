# MAGI-2 四个市场的搜索用语与样片

2026 年 12 月 13 日复核。适用页面为 `/magi-2`。主词研究和积分核算分别见 `magi-2-keyword-research-2026-12-12.md` 与 `magi-2-credit-design-2026-12-13.md`。

## 搜索者怎么说

在浏览器中按语言和地区分别查看 Google 品牌词与任务词共 8 组结果。核对网页标题、相关搜索、常见问题和部分落地页的按钮。德、西、法搜索页页脚分别显示 Deutschland、España、France。美国使用英语和美国地区参数，未确认当地 IP。页面内容会随时间、位置和设备变化。样本说明这些表达在结果中出现过，无法据此推断搜索量、排名增长或所有母语者的偏好。

| 市场       | 实际查询                                                         | 样本与观察                                                                                                                                                                        | 页面选择                                                                                                                                            |
| ---------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 美国英语   | `magi 2 ai video generator`、`turn a photo into a video with ai` | Morphic、InVideo、fal、Krea 常用 AI Video Generator 和带声音的 1080p 描述。Adobe 用 Image to Video，讨论区直接问如何将照片做成视频。                                              | 标题先写 MAGI-2，再写 AI Video Generator。短按钮用 Add image。问答使用 How do I turn a photo into a video with AI?                                  |
| 德国德语   | `magi 2 ki video`、`aus einem bild ein video erstellen ki`       | Picsart、insMind 和 OpenArt 使用 KI-Videogenerator、KI-Videos erstellen、mit Ton。Vidu、Adobe 和 ElevenLabs 的图片入口常见 Foto animieren、Bild zu Video。insMind 德语页使用 du。 | 标题用 KI-Videogenerator，主标题用 KI-Videos mit MAGI-2 erstellen。输入区用 du 和 Foto，问题用 aus einem Foto ein Video erstellen。                 |
| 西班牙西语 | `magi 2 vídeo ia`、`crear vídeo a partir de una foto con ia`     | Pollo、OpenArt 西班牙版、SeaDance 常见 generador de vídeo con IA、crea vídeos、plano、prompt。任务词页面常用 de texto o imagen a vídeo、convierte tus fotos en vídeos。           | 主标题用 Generador de vídeos con IA MAGI-2，入口用 Subir foto。沿用西班牙用法 vídeo、vídeos 和 tú。结果也出现 video，本次不把西班牙偏好外推至拉美。 |
| 法国法语   | `magi 2 vidéo ia`、`animer une photo avec ia en vidéo`           | Morphic、Pollo、Magi AI 出现 générateur de vidéos IA、avec son、animez vos images。常见问题用 animer une photo，相关搜索有 transformer photo en vidéo en ligne。                  | 主标题用 Générateur de vidéos IA MAGI-2。正文和按钮使用 vous 对应的动词形式，案例用 plan-séquence、gros plan 等镜头词。                             |

四种语言各自编写标题、描述、示例、按钮、报价提示和问答。搜索中出现 free 或 gratis 时，只说明观看案例、编辑提示词无需积分，真实生成需登录并按报价扣分。英文使用裸路径，其余使用 `?lang=de`、`?lang=es` 和 `?lang=fr`，各自指向自身的规范地址并互相声明语言版本。任务和登录恢复地址不参与索引。

## 展示区的素材依据

观察到 Raphael 使用自有媒体域名的 MP4、一个主播放器和四个缩略图，进入视口后静音循环，示例文字支持展开、复制和套用。本站从 Sand AI 的正式版页面选取对应主题的四条原片。素材比对包括来源栏目、原始分辨率、抽帧及音轨。没有采用 8 月的 Preview 或竞品文件。示例提示词根据画面另写，供用户尝试，不代表原始输入或本站实测输出。

| 代号  | Sand AI 展示标题                       | 所在栏目                                                   | 原片时长和帧率     | 封面取帧 |
| ----- | -------------------------------------- | ---------------------------------------------------------- | ------------------ | -------- |
| art   | Through Five Art Styles                | 11 月 24 日 MAGI-2 正式发布文章，Capabilities and Showcase | 29.80 秒，25 帧/秒 | 3.9 秒   |
| flora | Into the Giant Flower World            | 同一发布文章，Capabilities and Showcase                    | 16.87 秒，30 帧/秒 | 4.5 秒   |
| stage | Cinematic Quality, Close-Up Ready      | 首页 FEATURES 下的 MAGI-2                                  | 16.76 秒，25 帧/秒 | 2.5 秒   |
| skate | Studio-Quality Ads, Without the Studio | 首页 FEATURES 下的 MAGI-2                                  | 10.40 秒，30 帧/秒 | 2.2 秒   |

发布文章为《MAGI-2: A 480B Frontier Video Generation Model》。这四条是展示文件，帧率和时长不能代替 API 的输出合同。原始 1080p 文件保留全部字节。另以 H.264、AAC 和 faststart 制作 720p 播放版，保留各片原始帧率。四个原片合计 37,864,571 字节，四个播放版合计 16,822,219 字节，体积减少 55.6%。实际传输取决于用户观看时长、清晰度、拖动和缓存。

- `magi-2-showcase-2026-12-13.csv` 记录文件名、字节数、SHA-256、原片散列和封面取帧时间。标为 `r2` 的八个 MP4 在私有桶 `ezimageai-media-production` 的 `showcases/magi-2/20261124/` 下。标为 `static` 的八张 WebP 位于 `apps/saas/public/images/magi-2/`。未入选的文件未写入桶或仓库。
- 站长已明确要求自托管并写入 R2。八个对象均以只允许新建的条件写入，分别从生产 R2 完整读回比对 SHA-256，并验证 `bytes=1234-4321` 返回 206 和对应内容。未改变存储桶的公开设置、生命周期或用户资产访问规则。
- Sand AI 站点通用条款对下载、复制和再发布有限制。目前没有查到权利方另行出具的转载许可。公开发布前需核实视频、配乐及封面在商业产品页中的自托管展示权。若未获许可，替换为有明确授权的素材并重新核对清单。此次仅完成私有存储和本地页面接入，未对外发布页面。
