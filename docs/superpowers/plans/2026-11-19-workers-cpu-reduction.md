# EzImageAI Workers CPU 降耗实施计划

日期 2026-11-19

**目标** 在维持首屏、编辑、生成、结果交付和支付体验的前提下，减少公开请求执行的 CPU 工作，再降低没有到期工作的后台调度开销。

**方案** 先让四个公开元数据文件通过主域校验后直接从 Static Assets 读取，让统计隐私策略走轻量处理函数。随后提高现有匿名首页缓存的复用率，最后按到期工作减少后台启动。每项独立验证 CPU 和客户路径。

**技术栈** 当前 Next.js App Router、OpenNext、Cloudflare Workers 和 Workflows、PostgreSQL。继续使用现有部署和存储架构。

## 决策依据

| 已核对的范围                                            | 生产数据                                                                                                     | 对实施顺序的影响                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| 网站 Worker，11 月 18 日 12:40 至 19 日 12:40，北京时间 | 约 7,579 次调用，421 万 CPU ms。P50 约 76 ms，平均 555 ms，P99 3.27 秒                                       | 以每条路径的 CPU 总量与每千次调用 CPU 同时评估                                    |
| 同时段的网站日志                                        | 首页与 Create 108 万 ms，目录、游客资格、报价、会话等 82 万 ms，四个公开文件 52 万 ms，三个统计入口 44 万 ms | 第一批四个文件加隐私策略占约 19%。近六天抽样对应约 17%，两者都是改前基线          |
| 同时段的网站 CPU 长尾                                   | 约 25% 的请求消耗至少 1 秒 CPU，贡献约 77% CPU                                                               | 优先削减重请求，保留首屏自动加载和两秒结果恢复                                    |
| 整个 Cloudflare 账号，本账期截至 11 月 19 日            | 9,347 万 CPU ms、33.76 万计费请求、约 24.9 万个 Workflow 步骤，本期用量超额 $1.28                            | 先压超额。评估 Free 时分别检查整个账号的请求、单次 CPU、Workflow 步骤和 Cron 数量 |

路由占比来自含 CPU 字段的 HTTP 日志。账户计费、单 Worker 监控和启动 CPU 分别采用各自口径。费用观察使用 Billable usage 的实际计量。 [站点 Metrics](https://dash.cloudflare.com/?to=/:account/workers/services/view/ezimageai-site-production/production/metrics) · [Billable usage](https://dash.cloudflare.com/?to=/:account/billing/billable-usage) · [Workers 计费](https://developers.cloudflare.com/workers/platform/pricing/)

## 体验与验收

- 公开页保留当前 HTML、同源 URL、canonical、hreflang、sitemap 资格和访问统计。匿名缓存沿用现有资格判定、语言和同意状态边界。
- 首页和 `/create` 保留多模式切换、登录态与上传草稿恢复。游客首次点击上传或生成时体验至少与基线持平。报价、扣费、真实可用性、审核、水印、私有签名结果和重试继续走现有权威入口。
- 首屏用相同设备、地区、会话条件分别测冷、热访问，记录 HTML TTFB、LCP、编辑器可操作时间。对主要导航、首次上传、选择模型、Generate 到首张可用结果及结算，记录等待和失败结果。各阶段遇到稳定复现的变慢、异常 4xx/5xx 或状态丢失时，回退该项改动并复测。
- 在实施前保存前 7 天按日期、路径、版本、请求类型的调用数、CPU 总量及 P50/P95/P99。观察时用相同星期的时段或同一请求样本，同时检查 CPU/千次请求与整站日 CPU。首页文档、RSC 和预取分别看。对比静态迁移路径的可用性与 CPU/千次请求，样本偏少时延长相同口径观察。
- 性能验证使用本地构建、workerd 和合适的浏览器检查。真实支付、付费生成、发布和生产流量切换各按已有授权执行。推送 `main` 会触发生产构建，发布路径以现有 runbook 为准。 [Cloudflare Git 构建](../../operations/cloudflare-automatic-deployment.md)

## 第一批 · 可独立交付的公开读路径

### 1. 主域校验后直读公开元数据

构建在 `apps/saas/cloudflare/build.mjs` 和新增的 `cloudflare/static-metadata.mjs`，运行在 `apps/saas/cloudflare-worker.ts` 中。路由配置同步到 `apps/saas/wrangler.jsonc` 和 `apps/web-host/src/profiles.ts`，最终产物由 `apps/saas/cloudflare/artifact-workerd-smoke.mjs` 验证。

生产网站的 `workers.dev` 支付回调入口仍启用，Cloudflare 区域的 Always Use HTTPS 为关闭状态。现有 Worker 对主域 HTTP 返回 308，对支付入口的普通请求返回 421。四条新资产路由保留 Worker-first，通过 `forwardToWebsite` 检查后，由 `ASSETS.fetch` 直接读取预生成文件。收益来自绕开 OpenNext，验收以每千次调用 CPU 为准。

- [ ] 在构建辅助回归检查里固定白名单 `/sitemap.xml`、`/sitemap-images.xml`、`/robots.txt`、`/icon.png`。仅接受同一构建产出的、manifest 标记为静态的完整条目。覆盖缺文件、非静态条目、目标已有且内容不一致，防止混入旧文件和错误覆盖。
- [ ] 将 `stageStaticMetadata(appDirectory)` 接到 Linux 上的共享 `cloudflare/build.mjs`，放在 OpenNext 成功生成后、打包和 smoke 前。根据同一构建的 manifest 和响应体生成 `.open-next/assets` 下的四个文件，校验 XML 的 canonical origin，复用既有 Next 路由及出版数据。
- [ ] 在 `forwardToWebsite` 回调开头为四条路径加 GET/HEAD 直读。`assets.run_worker_first` 精确覆盖四路由，在 `profiles.ts` 生成的生产配置中核对有效值。资源绑定缺失或返回未找到时使用既有 Next 路径。保留文件类型、缓存和条件请求语义。
- [ ] 对最终产物测 GET/HEAD、典型查询参数和尾斜杠处理，核对响应类型、robots 引用、XML URL、hreflang、lastmod、图片清单及图标字节。测试主域 HTTP 的 308、回调域普通读取的 421、支付 POST 继续进入既有验签入口。按部署版本确认四条路径 CPU/千次显著下降，资源状态和爬虫可读性持平。必要时回退对应 Worker 和资产版本。

已有检查 `pnpm --filter saas exec vitest run app/sitemap.test.ts modules/public-content/lib/image-sitemap.test.ts`。构建变更用 `pnpm cloudflare:web:build` 和最终产物 workerd smoke 验证。Windows 使用现有 Linux 构建入口。小规模变更选择相应的构建辅助检查。 [资产路由](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)

### 2. 统计隐私策略走精确的轻量 GET

涉及 `apps/saas/cloudflare-worker.ts`、新增的 `apps/saas/cloudflare/analytics-policy.ts` 与 `packages/api/modules/analytics/policy.ts`。消费现有 `resolveAnalyticsPolicy(headers, environment)` 的行为。输出同一个 JSON 合约和隐私相关响应头。

- [ ] 从现有 REST 入口取得响应契约，并在 workerd 中加对照测试。覆盖 US、欧盟、未知国家，显式同意及旧版本 Cookie、拒绝、GPC、DNT、同源 CORS、无 Origin、异源、HEAD 和 OPTIONS。检查状态码、三个布尔字段、`Cache-Control: private, no-store`、`Vary`、现行 CORS 和 Set-Cookie 行为。
- [ ] 让 `serveAnalyticsPolicy(request, environment, canonicalOrigin): Response | null` 仅匹配规范源、无查询参数的精确 GET，Origin 为空或为同源。进入 `forwardToWebsite` 后、创建 OpenNext 请求作用域和媒体绑定前返回。用当前可信代理来源和同一套地区配置调用 `resolveAnalyticsPolicy`，两个入口共用结果与隐私响应头约定。HEAD、OPTIONS、异源及 RPC 继续由既有路径处理。
- [ ] 保持浏览器政策加载时点和统计漏斗定义。验证政策不可用时的原有故障行为、撤回同意后的请求以及等价的显示。按照现有 `/health` 与 `/api/health` 的差异，以这条策略 GET 的 CPU/千次下降至少 80% 为目标，同时比较隐私设置加载时间。账期账单变化在实施后核验。

已有检查 `pnpm --filter @repo/api exec vitest run modules/analytics/traffic.test.ts` 和 `pnpm --filter saas exec playwright test --project=public tests/analytics-privacy.public-routes.spec.ts`。实际边缘路径以最终产物 smoke 为准，Next 的 Playwright 负责浏览器同意行为。

## 第二批 · 首页缓存和首屏准备

### 3. 延长匿名首页复用时长并合并过期刷新

涉及 `apps/saas/cloudflare/public-edge.ts`、`apps/saas/cloudflare-worker.ts` 和 `apps/saas/cloudflare/public-edge.test.ts`。先合并已有缓存副本的并发刷新。版本失效和新鲜期调整放在后续小范围验证，试验值为 **5 分钟**。

- [ ] 在现有测试中加入版本切换立即重新取新页面、同版本同变体并发 STALE 只触发一次渲染、刷新失败后保留旧页面并可重试。覆盖登录 Cookie、RSC、`mode/job/videoJob`、追踪参数、Set-Cookie、手动刷新和语言变体，确保缓存范围符合现有索引和隐私约束。
- [ ] 先沿用现有缓存键与 60 秒新鲜期，在同一 isolate 对已有副本的过期刷新使用每键占用标记。由发起请求持有 `waitUntil` 和渲染请求，其他请求返回各自读取的旧副本。刷新结束后释放标记，空缓存和手动刷新走原路径。
- [ ] 再用能区分影响 HTML 的发布版本组成缓存键。只有跨版本首访、资源加载和降级率与基线持平时，才启用 5 分钟新鲜期。否则交付并发刷新合并，沿用原新鲜期。检查同地区冷、热、过期和切换发布时的首页 CPU、TTFB、LCP、首次可操作时间及 `HIT/STALE/MISS`。抽样字段限于路径、分类、缓存状态和用时。

执行 `pnpm --filter saas exec vitest run cloudflare/public-edge.test.ts`。浏览器复用 `tests/customer-performance.public-routes.spec.ts`、`tests/homepage-showcase.public-routes.spec.ts` 与 `tests/indexing.public-seo.spec.ts`。低流量站的 Cache API 处于单个数据中心，新鲜期效果按真实数据中心分布验证。 [Cache API 工作方式](https://developers.cloudflare.com/workers/reference/how-the-cache-works/)

### 4. 保持首个动作速度，按证据减少附加请求

涉及 `apps/saas/modules/landing/components/LandingGenerator.tsx`、`apps/saas/modules/media/lib/public-catalog-query.ts`、`apps/saas/modules/payments/lib/image-pass-offer-query.ts`，以及确认发起自动预取的链接组件。权威数据仍来自现有目录、资格、报价和支付接口。

- [ ] 在本地用不同网络速度对比初次访问、首个点击、返回、重复打开编辑器，以及刷新后恢复草稿。记录哪些请求真正阻塞选模型、上传、首次生成，哪些只为其他动作准备。
- [ ] 优先缩小接口启动工作，沿用 TanStack Query 合并同会话重复读取。复用已加载的公开模型资料，目录变更和实时停用、定价状态分别用旧数据和刷新样本验证。游客资格签发浏览器凭据且依赖地区，先保留首屏并行请求与显式重试。仅在首次操作延迟持平时调整加载时点。
- [ ] 对已证实的 `/pricing` 或 `/image-pass` 链接，按单个入口试验减少视口自动预取。记录链接点击到目标可用的 P95，保留能改善实际导航的预取。仅在相同场景下首次操作持平时保留请求时点调整。
- [ ] 复用 `tests/customer-performance.public-routes.spec.ts`、`tests/guest-conversion.spec.ts`、`tests/payment-checkout-returns.spec.ts` 对应项目检查匿名、注册、已有任务两种入口、结算和回跳。接入的可用性状态变化用受控样本验证，区分真实服务与 mock。

## 第三批 · 按到期工作调度

### 5. EzImageAI 先处理 cleanup 工作流启动

涉及 `apps/workflows/src/workers.ts`、`apps/workflows/src/orchestrator.ts`、`packages/jobs/src/orchestration/registry.ts`、`packages/database/prisma/queries/media/outbox.ts`。每分钟 Cron 和当前的直接提交、回调、主动轮询继续处理现有延迟约束。优先验证 cleanup 与其他恢复的独立性。

- [ ] 记录清理任务的空队列比例、到期工作和最老等待时间。用有界 `EXISTS` 检查复用 `claimOutboxBatch` 的清理类型、保留期暂停过滤、`availableAt`、PENDING 和过期 LEASED 条件及数据库时钟。到期检查与视频恢复独立运行。保留注册表中各项定时过期维护的时点。对比查询代价与原后台执行。
- [ ] 在定时过期维护存在、可领取 cleanup outbox 存在或到期检查失败时启动原 cleanup 工作流。只有确认两类都没有到期待办才略过该分钟的启动。测试并发、租约到期、检查后入队和故障回退。后续扫描继续由既有兜底捕获，前台直接提交不依赖这个判定。
- [ ] 用 `pnpm --filter @repo/workflows exec vitest run src/orchestrator.test.ts src/orchestrator.simulation.test.ts src/workers-routing.test.ts src/workflow.workerd.test.ts` 校验调度，用 `packages/database/prisma/queries/media/outbox.integration.test.ts` 在本地 PostgreSQL 上验证过滤与竞态。验收比较 Workflow 步骤、Cron 和处理器合计 CPU、恢复延迟、Outbox 最老年龄。每分钟支付、媒体恢复及私有资源删除权限仍按现有约束运行。

### 6. EzAiRapVideo 单独评估首页预热

在 EzAiRapVideo 自己的仓库中检查 `vite.config.ts`、`src/tasks/landing-warm.ts`、`src/lib/landing-cache.ts`。分钟级 Cron 已共用媒体及退款恢复。先延长公开首页的新鲜期，测 `/` 和 `/zh` 在空闲后的首次请求。若两者冷启动与降级页表现持平，再给预热加同一发布内的最短间隔或改为发布时预热，媒体和退款仍按现有频率运行。

- [ ] 用 `pnpm exec vitest run src/lib/landing-cache.test.ts src/lib/landing-warm.test.ts` 验证两个语言版本、版本切换及预热失败。观察 Cron CPU、真实首屏和降级率，用同一条调度验证。先从该仓库独立准备与验收。

## 发布节奏和成功标准

1. 第一批各项单独构建、验证和观察，先确认四个文件及策略接口的 CPU 降幅。它们占改前网站 CPU 的 17%–19%。同流量下以约 15% 的网站 CPU 降幅为第一轮量级目标，实际收益以观测为准。下一批从更新后的基线出发。
2. 按现有流程读取发布前的活跃版本、兼容绑定和资产身份。记录跨版本的缓存冷启动。发现回归时回退对应发布，复测静态资源、翻译与登录边界、编辑、生成与支付。后台回退继续按原调度处理待办和已接受任务。
3. 至少用一组同星期和相近流量结构的 7 天观察窗评估持久收益。以账单的 3,000 万 CPU ms/月为长期目标，照当前步幅需降约 78%。整个账号满足 Free 请求、单次 CPU、Workflow 和 Cron 限制后再评估套餐变更。 [Free 与 Paid 限额](https://developers.cloudflare.com/workers/platform/limits/) · [Workflow 限额](https://developers.cloudflare.com/workflows/reference/pricing/)

## 自审结论

| 最可能影响客户的条件                             | 核对和修订结果                                                                                        |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 公共文件在回调备用域或 HTTP 上被资产路由先返回   | 确认生产存在支付回调备用域，改为四条路径先校验主域再直读静态资产，用最终产物检查 308、421 和支付 POST |
| 统计同意或隐私信号被其它会话复用                 | 策略 GET 保持逐请求计算与私有响应，加入地区、拒绝、旧 Cookie、GPC/DNT 和 CORS 对照                    |
| 首页发布后首个用户遇到冷渲染，或 HTML 指向旧素材 | 并发刷新合并独立交付，长新鲜期以跨版本首访、资源和降级率检查为准                                      |
| 用户首点上传或购买时才开始等待资格或报价         | 优先减单次开销，游客资格先保留并行加载，首个动作等待时间作为防回退指标                                |
| 有到期或刚入队的清理被跳过                       | 只读检查复用真实领取规则。到期检查失败沿用原调度，后来到期的工作继续由既有分钟级恢复覆盖              |

建议实施顺序为公开元数据和策略 GET，随后是缓存刷新。首屏加载时点与后台调度要各自用真实等待指标验证。此处的评审依据是源码、已有产物和生产监控，实施后的节省与体验仍以验收数据为准。
