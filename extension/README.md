# Steam Batch Seller —— 浏览器扩展版（页面内引擎）

**Microsoft Edge 加载项 / Add-ons：** [简体中文](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=zh-CN) · [English](https://microsoftedge.microsoft.com/addons/detail/lhpdegggfikmhhimiecllojedddpldbf?hl=en-US)

当前源码版本 **v1.5.3 Beta**（Steam 资产中控台：倒余额筛选增强 / 直达入口与密钥保存修复 / 费用明细 / 市场详情 / 账号抽屉 / 收藏 / 全屏模式）。

> **SIM — Steam 库存管理器 / Steam Inventory Manager**：在 Steam 社区市场页面内抓取库存底价并批量出售，完整中英双语，无后端、无 API Key。

**v1.5.3 Beta（倒余额筛选增强）**：倒余额筛选栏支持物品搜索、自定义最小成交量、比例下限、平台价上限、排序（比例 / 成交量 / 平台价 / 到手）与重置，行内显示成交量。
**v1.5.2 Beta（倒余额修复）**：CSQAQ 链接直达官方 ApiToken / 绑定 IP 指南（另附登录入口），SteamDT 链接直达 API 管理页；修复保存 Key 报“浏览器存储不可写”——`storage.sync` 镜像设置 700ms 超时且不影响本地保存，密钥读改写串行化，失败时显式返回错误，本地保存后立即可用。
**v1.5.1 Beta（倒余额模块完整版）**：账号抽屉「倒余额」页签完整接入——CSQAQ 全市场挂刀行情（分页最多 4 页、单 IP 限速 1 次/秒、10 分钟缓存，并发刷新复用同一次抓取）、可选 SteamDT 库存 CS2 报价、公共免 Key 平台（Skinport / Market.CSGO / Waxpeer）三路合并去重，支持平台与最低成交量筛选、CNY 汇率换算钱包币种（含 UAH）；Token 存于版本化 `sim_secret_cfg_v1`（本地 + Chrome 同步镜像、逐字段时间戳、显式清除不被旧值/旧配置复活、留空不覆盖、备份/恢复明文仅在显式操作时导出）；补齐英文界面（保存/清除/收起/平台名）与语言切换即时重绘。
**v1.5 正式版（Steam 资产中控台）**：出售二级面板（初始价 → 挂牌价 → Steam 费/发行商费 → 到手价，附费率条与示例）；卡片「详情」展示 24h / 7日 / 30日涨跌、30日价格区间与成交量、最高求购价、求购数量、在售挂单数、最低在售档、日成交量、中位价与 SVG 几何走势图；头像旁新增账号抽屉（账号/钱包/台账统计、本地成交台账 + 修复后的 Steam 远程历史同步，正确区分买入/卖出并汇总远程卖出入账）；新增收藏（卡片/详情/抽屉筛选，本地持久化）；支持浮窗/页面内全屏模式并联动网格密度与抽屉宽度；主界面移除过时暂停按钮并清理冗余控件；UI 增加网格/菱形/六边形/三角形与费用占比条等几何图形。检查更新改由 background 统一请求 GitHub（绕过页面 CSP/跨域限制），点击检查更新可直接弹窗确认并下载新版本 zip 到本机下载目录；账号抽屉新增独立「倒余额」参考模块：公共平台（Skinport / Market.CSGO / Waxpeer）免 Key 可用，CSQAQ / SteamDT 只需填写一次 Token（本地 + Chrome 同步双写，可备份恢复，详见 docs/BALANCE_FLIP_MODULE.md）。
**v1.4 正式版**：多标签抓价租约与可见标签抢占、后台静默刷新多分类库存、首次抓价提速（并发 6 / orderbook 150→70ms / 首请求立即发出）、页面与后台共享原始价格时间戳；新增多平台公共批量底价（Skinport / Market.CSGO / Waxpeer，多平台取最低价，5 分钟缓存并落 `storage.session` 抵抗 SW 休眠；平台失败 60 秒冷却并跳过，极端离群低价不采用、零挂单过滤），库存加载完成即预取批量表，大库存最多等 1.5s 后开始精准抓价，没有任何平台收录的物品（如小众交易卡牌）逐件走 Steam orderbook → priceoverview 精准抓价；小库存直接逐件抓价。注：Steam 乌克兰区（UAH）市场目前仅支持整数格里夫纳（无 kopiykas），因此 UAH 物品底价显示为 x.00 属 Steam 官方定价规则，插件未做取整。
**v1.3 修订（覆盖原 v1.3，版本号不变）**：修复真实 Steam `/market/orderbook` 的 `{data:{success,data}}` 包装响应解析，解决底价抓取卡 0 进度；搜索扫描改为显式 opt-in（Steam 搜索接口当前返回 404），默认走并发 orderbook 直查；接入 MV3 后台 Service Worker 静默缓存底价（仅 orderbook、`chrome.storage.local`、`alarms`、与页面抓价互斥、按最新分类替换清单，页面抓价自动合并缓存命中零请求）；登录探测禁用陈旧缓存，请求增加 15s 超时保护。
**v1.10（1.3 正式版：抓价提速与非阻塞流程）**：搜索扫描与 orderbook 并发（搜索最多先手 120ms，不再阻塞首屏）；orderbook 并发 4→6、间隔 150→70ms 自适应（每 4 次有效成功降 20ms）；429 不再提前结束整轮，新增 2.5s 突发窗口避免并发 429 把 penalty 叠满，续抓冷却缩短为引擎 1.2/2.5/4s + 面板 3/6s。底价抓取中：卡片逐件实时刷新价格（修复缓存命中不刷新与重复抓价不更新），已取到价物品可立即勾选/打开确认窗/确认上架（确认出售先中止抓价）；库存分类下拉框不再被锁，切换分类立即中断旧抓价、等待收口并加载新分类库存/底价；在途 429/成功结果在 stop 后不再落账。待售物品栏新增排序：默认入库 / 价格从高到低 / 从低到高。新增 `test_v110_e2e.py`（20 checks）与引擎回归，更新版本元数据为 1.3 正式版。

**v1.3 Beta（检查更新可靠性修复）**：检查更新改为优先读取仓库 `version.json`（不占 GitHub API 配额，避开匿名 API 限流），失败时按 Releases 列表 → Tags 回退；修复原 `releases/latest` 忽略预发行版、版本比较不识别 `-beta` 后缀、Tags 只取第一条而非最高版本的问题；当前为预发行版时明确提示可能不稳定，并给出 v1.2 正式版入口；补齐中英文预发行提示。

**v1.9（内部迭代：方向 4 部分接入：批量搜索扫描）**：吸收上传脚本中最有价值的“热门列表批量扫描”思路，与原 orderbook/priceoverview 逐件链路组成两段式抓价。同一分类待抓组数 ≥8 才启用搜索扫描；搜索第 1 页立即请求、最多 8 页（页间自适应 1200→700ms），命中即写价并落缓存；单页新增命中 ≤3 或剩余 ≤3 立即停扫，把剩余交给并发 orderbook，避免逐件精确搜索与单通道降速。搜索异常（非 JSON / 403 / 429）只关闭本次扫描并回退原链路，绝不判登录失效或误判无市场价；多分类按 priority 顺序扫描；小分类直接走原快速链路；中止在途搜索请求不应用该页结果。新增 7 项引擎回归与 `test_v19_search_scan_e2e.py`。

**v1.8（代码审计与逻辑加固）**：全面审计引擎/面板/popup 并修复真实缺陷——HTTP 4xx 响应体不可再伪造成功、欧区点号千分位价格解析、重抓前清理旧价与旧无价标记、缓存无价同步清旧低价、429 队列暂停后 worker 可恢复并发、缺失描述归为物品信息缺失并兼容缺失 `marketable` 字段、非法 `amount` 归一、定价校验不可售/缺失字段、`sell` 不依赖 `this`、跳过项补全进度、`cancel` 参数校验；面板修复筛选无结果计数残留、筛选隐藏不丢已选项、确认窗未编辑行非法输入不生成隐式 override、续抓/弹窗/出售/登录探测竞态、失败件按钮文案刷新混淆、图片观察器内存泄漏、空输入与版本号显示。新增 `test_v18_fixes_e2e.py` 与 8 项引擎回归。

**v1.7（语言完整）**：修复英文界面残留中文——复选框标签、卡片数量/勾选提示、隐藏提示、
登录与更新栏动态文案、确认弹窗、出售/抓取错误日志、全部 `title`/`aria-label`/`placeholder`
提示均中英完整切换；切换语言时清空旧语言日志与更新栏，避免中英混杂；popup 英文回退选项本地化。

**v1.6（方向 3）**：自动发现真实库存分类——从 Steam 库存页 `g_rgAppContextData`
（或同源抓库存页 HTML）读取用户实际拥有且 `asset_count > 0` 的分类，只展示真实非空分类，
不再固定塞入 Dota / CS2 / TF2 / Steam 卡牌；面板内切换分类立即重抓对应库存并自动抓底价，
地址 hash 同步；指向不存在分类的旧链接自动切到真实首个分类；popup 同步动态读取分类（失败回退预设）。
抽屉精简文案（分类 / 仅影响显示，自动收起）。

**v1.5（方向 2 Beta）**：定价与确认上架——主界面新增紧凑「压价」条（按在售最低价批量压价，
直接作用于买家挂牌价）；点出售弹出自家紧凑确认窗，逐行检查/微调买家价、±步进、实时重算
买家共付与到手总计，非法价禁止上架；取消零提交，确认后按同一份价格快照串行上架。

**v1.4**：抓底价引擎重构（方向 1）——429 不再计入熔断，改为不阻塞 worker 的
「端点级退避 + 冷却窗 + 队尾重试」；orderbook 429 不再回落 priceoverview；
orderbook 间隔 200ms 起、每 6 次有效成功降 20ms 至 100ms，并发 4；
库存/出售接口 429 也按 Retry-After 重试；自动补抓条件放开，抓全率与速度同步提升。

**v1.3**：自动化可靠性 + 双语/UI 修复——库存分页中断显式报错；监听 hashchange
在库存页切换游戏自动重抓；修复「检查更新」两段版本号解析；补齐面板文案国际化、
卡片单位与按钮本地化；自动补抓上限 2→3。

**v1.1.3**：自动流程改为「打开库存页 → 抓库存 → 立即抓底价」，不再等筛选确认；
修复 popup「打开库存页」按钮失效（逻辑抽离为外部 `popup.js` 避开 MV3 CSP，改用 `chrome.tabs.create`）；
无 hash 库存页也能按当前游戏自动抓；测试全部静默运行（headless）。

**v1.1.2**：修复 MV3 popup 内联脚本被 CSP 拦截导致按钮无反应；无 hash 库存页自动抓取。

**v1.1.1**：修复 Steam 库存接口反重放（`duplicate ... ignored this time (29)`，HTTP 500）
导致打开库存页后网格为空、筛选后无底价的问题 —— 请求加随机 buster + 命中 duplicate 退避换 URL 重试；
popup 直接提供「选游戏 → 打开库存页」一步入口；面板按库存页地址自动同步游戏并抓库存。

**v1.1.0**：UI 重构 + 双语 + 自动化：
- **中英切换**：面板右上角「中 / EN」按钮即时切换全部界面文案，偏好存 localStorage。
- **自动抓取**：打开所选游戏的库存页时自动完成抓库存 + 抓底价，无需手动点两个按钮。
- **二级筛选抽屉**：分类 / 隐藏开关 / 定价模式收进「筛选 ▾」抽屉，点「应用筛选」后自动收起；默认主界面只保留游戏选择、抓库存/抓底价、物品网格与出售区。
- **进度条**：抓库存按件数、抓底价按百分比实时显示进度，随时了解状态；日志默认收起（点「展开日志」查看）。
- 延续 v1.0.7 的货币显示修复（读 `wallet_currency`，不再固定 UAH）。

**v1.0.6**：为 Edge 商店上架做的合规优化（不影响功能）：manifest 短描述改英文、补 `short_name` / `homepage_url`，
新增 [隐私政策](https://github.com/azurer0xy/SIM-steam-inventory-manager/blob/main/docs/PRIVACY.md)、
[商店提交文案速查](https://github.com/azurer0xy/SIM-steam-inventory-manager/blob/main/docs/STORE_LISTING.md)
与 300×300 logo / 1280×800 商店截图。提交包为扁平 zip（`manifest.json` 在根目录）。

**v1.0.5**：底价提速（orderbook 权威 0 挂单免兜底 / 自适应间隔 / 可视卡片优先 / 渐进渲染 + 进度显示）；
3 轮真实出售验证通过（Revolution Case / SG 553 / MP5-SD 各 1 件上架成功）。

历史版本变更记录：

v1.0.1 相比 v1.0.0 的主要变化（底价可靠性专项）：
- **价格缓存 5 分钟 TTL**：市场价格实时浮动，缓存条目一律带时间戳，过期自动重抓最新价；旧版无时间戳缓存一律视为过期。已抓价格即时保存（sessionStorage），刷新页面不丢。
- **自动续抓**：一轮没抓完（限流失败/熔断/剩余未取到）时，引擎自动冷却（默认 8s→12s→16s→24s，每轮最高 4 轮，可点「停止」随时中止）后续抓剩余物品，直到全部取到或轮次用尽——无需反复手动点「抓底价」；手动再点也只会补抓未取到的。
- **修复熔断误判「无市场价」（真 bug）**：熔断短路响应 `{success:false,__httpStatus:0}` 曾被 priceoverview 分支当成「HTTP 200 业务应答」，把剩余物品**误缓存为"无市场数据"**——这正是「27/139 有价、112 件显示无市场价」的另一个根因。现在熔断短路绝不下「无市场价」结论。

v1.0.0 相比 Beta 的主要变化：
- **底价提速**：同名物品去重（一组只发 1 次请求）、缓存命中不再占用节流槽（Beta 每件都先睡满间隔才查缓存）、常规节流 800→600ms、429 自适应退避（自动加大间隔上限 5s，成功后逐级回落）。
- **物品分类**：新增「仅武器箱 / 排除武器箱 / 全部」筛选（tags `Type=container` + 名称"武器箱"/`Case` 结尾判定）。
- **余额显示**：登录态卡片显示钱包余额（如 `₴123.45`）。
- **图片优化**：库存接口的相对 icon token 自动补全 CDN 域名（Beta 直接用会 404）、96px 缩略图、CDN preconnect 预热、懒加载预取扩到 200px、加载失败换占位符。
- **登录免二跳**：本页全局变量缺失时用 `/profiles/me/?xml=true` 跨标签探测浏览器登录态——浏览器早已登录则一次点击直达库存页；真正未登录时登录成功后自动轮询并打开库存页，无需再点第二次。
- 沿用 v1.8.3 修复：SEE 同款 `/market/orderbook` 双层 `data` 解析；令牌重置后 `market_*_restriction` 历史天数不再误判为冷却（真实上架已验证 `success:true`）。

从零重做的浏览器插件形态：把批量出售引擎直接注入到 `steamcommunity.com` 页面内运行，
所有请求都是页面同源 `fetch`，自动携带你的 Steam 登录 Cookie。没有后端、没有代理、
没有数据中心 IP——就用你自己浏览器的家庭网络，风控最低，与 SEE 插件的运行环境等价。

## 为什么用扩展

| 方案 | 问题 |
|---|---|
| 桌面 exe 内嵌浏览器 | 沙箱/数据中心 IP，社区域被阻断，登录态难复用 |
| iOS PWA | 同源策略限制，无法跨域携带 Steam Cookie / 注入页面 |
| **浏览器扩展** | content script 运行在 Steam 页面内，同源 + 登录态 + 家庭 IP，最直接 |

## 安装（Chrome / Edge）

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`）
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选择本 `extension` 目录
4. 工具栏出现插件图标（Steam 官方图标的**反转色**版本：浅色底 + 深蓝 logo）；
   登录后打开 Steam 市场页面，右下角出现同款圆形 Steam 图标按钮，点开面板

> Firefox 可在 `about:debugging` →「临时载入附加组件」选择 `manifest.json` 测试（MV3 `world:MAIN` 需较新版本）。

## 使用流程

1. 在 Steam 页面登录你的账号
2. 点右下角圆形 Steam 图标打开面板，确认顶部状态卡显示**已登录账号名称 + 头像**、已登录标识、
   steamid、钱包币种与手续费规则（头像取自 Steam 顶部导航；加载失败自动降级为首字母占位）
   想确认是否为最新版，可点顶栏「检查更新」：优先读取 GitHub 仓库 `version.json`，
   失败时回退 Releases/Tags；支持预发行版语义比较，当前为预发行版会提示可能不稳定并引导使用 v1.2 正式版
   （全部失败时给出手动查看入口）
   状态卡下方的**登录/库存按钮**：在**新标签**打开（与你手动打开 Steam 完全一致，不替换当前页、不卡顿）——
   未跳登录时打开 Steam 登录页，`goto` 带上库存绝对 URL，登录后自动回跳；已登录直接打开
   `/my/inventory/#<appid>_<contextid>`
3. 选游戏 →「抓库存」：**自动隐藏不可市场出售 / 不可交易的物品**，日志按原因统计隐藏数量；
   令牌重置后物品会带 `market_marketable_restriction` 历史天数，但与 SEE 一致**不作为不可售判据**（实测 `/market/sellitem/` 仍放行），仅作提示展示，不阻挡出售
4.「抓底价」：同一分类待抓物品 ≥8 种时，先用 `/market/search/render/?norender=1&sort_column=popular` 批量扫热门列表（一页 100 件，命中即落价；命中/剩余太少立刻停扫，剩余交回 orderbook）；搜索非 JSON、403 或 429 仅关闭扫描，不影响下方主链路。小分类与原逻辑一致直接走 orderbook。
   主端点用 `/market/orderbook`（返回整数最小单位，SEE 同款，不易限流），失败才回退 `priceoverview`；
   请求参数与 SEE 完全一致：`qp = JSON.stringify([appid, market_hash_name])`（appid 为数字）。
   **v1.8.1 关键修复**：Steam 真实结构是 `response.data.data.amtMinSellOrder`（两层 `data`），
   旧版只读一层导致主路径永远解析失败、静默走 429 高发的 `priceoverview`——这正是「底价抓不到」的根因；
   现在两层/一层结构都支持，并校验内层 `success`。
   同名堆叠物品在一次会话内只抓一次，价格还写入 `sessionStorage`，刷新页面后继续命中；
   `404 无市场价`不再误触发风控熔断，只有真正成功的响应才清零错误计数。
   抓完后自动隐藏**无市场价**的物品。两个「自动隐藏」开关都**只影响展示**——出售集合始终是「有底价 + 可上架」的物品。
5. 定价模式默认「跟随市场最低价」（压价 0，即按市场在售最低价挂牌）；
   如需更快成交可设压价 1（低 1 个最小单位、排最前）；再设最低到手 →「预览定价」核对汇总
6. 查看**物品堆叠网格**：同种物品（同名 + 同磨损）自动合并为一张卡片，右上角 `×N` 显示数量；
   图片使用 96px 缩略图 + 进入视口才加载，避免大库存卡顿；卡片展示磨损条、缩略图、磨损标签、名称、橙色单价，
   顶部显示「共 X 种 / Y 件」和「已自动隐藏 Z 件不可售」
7. **确认无误后由你本人**点某张卡片的「出售本种 ×N」：**只逐件串行上架该种物品**
   （每件间隔 1.2–1.8 秒，不并发），售出成功的卡片自动移除；过程中可随时点「停止」。
   本版**没有「批量出售全部」按钮**——按种出售更可控。

> 交互说明：为降低触发风控的概率，本版**不做多选、不提供「出售全部」**——不提供勾选框/全选/清空，
> 只能逐卡片「出售本种」，由引擎保证逐件串行 + 随机间隔，避免同时向 Steam 提交多个交易/报价。

## 文件结构

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 清单；content script 以 `world: "MAIN"` 注入社区域 |
| `engine.js` | 页面内引擎（已过 43 项压力测试）：库存/底价（双层 orderbook 主+priceoverview 兜底+同名缓存+5 分钟 TTL+自动续抓）/定价/上架/退避/中止/不可售过滤。暴露 `window.SteamSeller` |
| `panel.js` | 页面内浮动面板（Shadow DOM 隔离），Steam 风格 UI，默认跟随市场最低价出售 |
| `popup.html` | 工具栏弹窗，引导打开 Steam 市场页（Steam 风格） |
| `tests/engine_stress_test.js` | 引擎压力/边界测试（32 项）：价格解析、orderbook 双层/单层主路径/回退、同名缓存与 reset 保留、404 不熔断、手续费、中止语义、节流回归等 |
| `tests/simulation_test.js` | 真实场景模拟（11 场景）：多钱包配置矩阵、完整流程、混合结果、限流恢复 |
| `tests/test_e2e.py` | Playwright 加载真实扩展 + mock Steam 的端到端测试 + UI 风格断言 |
| `tests/test_stacking_e2e.py` | 堆叠 + 单种出售端到端测试（同名合并 ×N / 计数 / 逐种串行上架 / 售出移除） |
| `tests/test_update_e2e.py` | 检查更新端到端测试（version.json/Releases/Tags 三层兜底、预发行警告、中英文提示 + 图标校验） |
| `tests/test_account_e2e.py` | 账号展示端到端测试（名称+头像/加载失败降级/DOM 兜底提取） |
| `tests/test_hidden_e2e.py` | 双开关自动隐藏端到端测试（不可售 / 无底价各自可选，出售集合不受影响） |
| `tests/test_card_actions_e2e.py` | 单种出售 + 图片优化端到端测试（卡片级出售 / 96px 缩略图 / 视口懒加载） |
| `tests/test_login_nav_e2e.py` | 登录/库存跳转端到端测试（未登录跳登录页且 goto 回跳 / 已登录直跳库存 / 自定义 appid） |
| `tests/test_orderbook_e2e.py` | SEE 同款双层 orderbook 端到端测试（真实响应解析 / 零 priceoverview 回退 / 数字 appid / 刷新后缓存命中） |

面板采用 Steam 官方视觉语言：深蓝黑渐变顶栏、蓝色/绿色渐变按钮（对应 Steam 的导航与购买按钮）、
现代化系统字体栈（`-apple-system / Segoe UI / 微软雅黑`，比 Arial 更精致）、方正小圆角、
蓝色分区标题 `#66c0f4`、终端风格日志框与自定义滚动条。
出售区为借鉴 CS2 库存 App 的**两列物品堆叠卡片网格**（磨损条/缩略图/磨损标签/名称/橙色价格/`×N` 角标），
无多选控件、无「出售全部」按钮，只在每张卡片点「出售本种」。UI 全部在 Shadow DOM 内，不污染 Steam 原页面。
扩展图标与悬浮球采用 Steam 官方活塞 logo 的**颜色反转版**（官方深底浅 logo → 浅底深蓝 logo）。

## 定价语义

`market/sellitem` 的 `price` 参数是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。
**默认定价 = 跟随市场在售最低价**：压价 `undercut=0` 时由二分反算得到到手价，使买家挂牌价正好等于
`priceoverview` 的 `lowest_price`（市场在售最低价）；设 `undercut=1` 则低 1 个最小单位、排最前最快成交。
`minReceived`（最低到手）低于此值不卖。手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 币种用 `Math.round`），
反算买家价→到手价用二分逼近。

> 权衡：跟随最低价收益最大，但与现有挂单同价时需排队等前面卖完；压价 1 牺牲极小收益换最快成交。默认取前者。

## 测试

```bash
# 1) 引擎压力/边界测试（32 项，直接读 extension/engine.js）
node extension/tests/engine_stress_test.js

# 2) 真实场景模拟测试（11 场景：多钱包配置/完整流程/混合结果/限流恢复）
node extension/tests/simulation_test.js

# 2b) 第三方批量底价 API 测试（多平台合并/失败冷却/session 缓存/离群保护/UAH 回退）
node extension/tests/api_feed_test.js

# 3) 端到端隔离测试：加载真实扩展 + mock Steam（需 xvfb 提供显示）
xvfb-run -a python3.11 extension/tests/test_e2e.py

# 4) 堆叠 + 单种出售端到端测试（同名合并 ×N / 逐种串行上架 / 售出移除）
xvfb-run -a python3.11 extension/tests/test_stacking_e2e.py

# 5) 检查更新端到端测试（已是最新/发现新版本/失败降级 + 反转色图标）
xvfb-run -a python3.11 extension/tests/test_update_e2e.py

# 6) 账号展示端到端测试（名称+头像/加载失败降级/DOM 提取兜底）
xvfb-run -a python3.11 extension/tests/test_account_e2e.py

# 7) 自动隐藏端到端测试（不可售过滤/无价隐藏/开关/出售集合不受影响）
xvfb-run -a python3.11 extension/tests/test_hidden_e2e.py

# 8) 登录/库存跳转端到端测试（未登录跳登录页 / 已登录跳库存 / 自定义 appid）
xvfb-run -a python3.11 extension/tests/test_login_nav_e2e.py

# 9) 单种出售 + 图片优化端到端测试（卡片级出售 / 96px 缩略图 / 视口懒加载）
xvfb-run -a python3.11 extension/tests/test_card_actions_e2e.py

# 10) SEE 同款 orderbook 端到端测试（双层 data / 零回退 / 数字 appid / 刷新缓存命中）
xvfb-run -a python3.11 extension/tests/test_orderbook_e2e.py

# 11) v1.9 批量搜索扫描端到端测试（8 件搜索命中 + 2 件 orderbook 兜底 / 无需手动点抓底价）
xvfb-run -a python3.11 extension/tests/test_v19_search_scan_e2e.py
```

- **压力测试**（32 项）：价格解析（4 种本地化格式）、orderbook 单层/双层真实结构/
  回退 priceoverview/同名缓存共享/reset 保留缓存/404 不触发熔断、手续费与二分反算、
  钱包发行商费=0 回归、停止语义、可重试/致命错误、429 退避、并发节流不扎堆回归、1000 件大数据量。
- **模拟测试**：USD/EUR/UAH/JPY/KRW/RUB/CNY 多钱包配置下的定价自洽、分页库存→底价→
  定价→混合结果出售全流程、致命错误中止、连续 429 恢复、零小数币种矩阵。
- **端到端测试**（真实 Chromium + 隔离 profile）：扩展加载、MAIN world 注入、面板驱动引擎
  抓库存→抓底价→预览→出售、XSS 转义、固定价模式、有效 sessionid、Steam 风格 UI 计算样式、无 JS 异常。
- **堆叠测试**：同名同磨损合并为 ×N 卡片、种类/件数计数、无多选控件/无出售全部按钮、
  逐种串行上架全部 3 件、售出后网格清空、无 JS 异常。
- **检查更新测试**（80 项）：覆盖 version.json、Releases、Tags 三层兜底，预发行版本提示与稳定版引导，中英文无残留中文，
  并静态校验图标为反转配色（浅底 + 深蓝 logo、四角透明）与悬浮球内联 SVG。
- **账号展示测试**（9 项）：全局变量注入名称+头像、头像加载失败降级首字母占位、
  无注入时从 Steam 顶部导航 DOM 兜底提取账号名。
- **自动隐藏测试**（16 项）：不可市场出售/不可交易/冷却期物品按原因统计、两个开关各自独立切换、
  无底价项延迟到抓底价后隐藏、隐藏不影响预览的出售集合、不可售卡片按钮禁用。
- **登录跳转测试**（19 项）：已登录新标签打开库存锚点、未登录新标签打开登录页且 `goto` 回跳库存绝对 URL、
  当前页不导航、自定义 appid/contextid。
- **单种出售 / 图片测试**：卡片级出售只提交本种 assetid、售出移除、另一种仍可单种出售、无出售全部按钮；
  96px 缩略图替代 360px 大图、占位 src + IntersectionObserver 视口懒加载。
- **orderbook 端到端测试**（10 项）：mock Steam 真实双层响应，验证底价不再回退 `priceoverview`、
  `qp` 携带数字 appid、卡片显示正确换算价、刷新后 sessionStorage 缓存生效且无 JS 异常。

以 SEE（Steam Economy Enhancer）手续费算法为 oracle 的差分校验：数千组输入 0 不一致。

## 安全与合规

- 扩展不含任何账号/密码，登录态完全复用你浏览器里已登录的 Steam 会话
- 出售不可逆，面板有二次确认；请先用「预览定价」核对，再决定是否出售
- 批量自动化上架属 Steam 条款灰色地带，高频操作可能触发风控，请控制数量与频率
- 建议先用 1 件低价物品走通全流程，再逐步放量
