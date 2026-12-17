# SIM — Steam Inventory Manager

> 批量出售 Steam 库存的浏览器扩展。引擎直接注入 `steamcommunity.com` 页面内运行，同源请求自带登录态 —— **无后端、无代理、无 API Key、无桌面程序**，就用你自己浏览器的家庭网络。

![version](https://img.shields.io/badge/version-1.0.7-blue)
![platform](https://img.shields.io/badge/platform-Chrome%20%7C%20Edge%20%7C%20Firefox-7289da)
![manifest](https://img.shields.io/badge/manifest-V3-orange)

---

## 能做什么

| 能力 | 说明 |
|---|---|
| **同源抓库存** | 复用浏览器已登录的 Steam 会话，自动隐藏不可售/不可交易物品并按原因统计 |
| **抓市场底价** | `/market/orderbook` 双层解析为主、`priceoverview` 兜底；同名堆叠只抓一次；失败不误判为"无市场价" |
| **底价不丢不旧** | 已抓价格实时写入 `sessionStorage`，刷新不丢；5 分钟 TTL，过期自动重抓最新价 |
| **自动续抓** | 一次抓不完自动冷却续抓剩余（15s→25s→40s→60s），可随时停止；再点只补抓未取到的 |
| **多选批量上架** | 勾选多张卡片「一键出售选中」，或单卡「出售本种」；每卡可自定义出售数量；全程逐件串行 + 随机间隔 |
| **跟随市场定价** | 默认按市场在售最低价挂牌（压价 0），可调压价与最低到手价；手续费算法对齐 SEE |
| **物品网格** | 同名同磨损合并为 `×N` 卡片，展示磨损条/标签/单价/钱包余额，96px 缩略图 + 视口懒加载 |
| **筛选与辅助** | 「仅武器箱 / 排除武器箱 / 全部」筛选；账号头像与名称、steamid、币种手续费规则展示；检查 GitHub 更新 |

> 出售不可逆。所有出售动作均由你本人点击触发，面板有二次确认，并可用「预览定价」先核对。

## 截图预览

物品网格 + 底价抓取（堆叠角标 `×N`、单价、磨损标签、钱包余额）：

![物品网格与底价](docs/screenshots/panel_items_prices.png)

「仅武器箱」分类筛选（自动隐藏非武器箱物品）：

![仅武器箱筛选](docs/screenshots/panel_cases_filter.png)

逐件串行上架，成功发起出售请求的实时日志：

![成功发起出售请求](docs/screenshots/panel_sell_success.png)

## 为什么用浏览器扩展

| 方案 | 问题 |
|---|---|
| 桌面 exe + 内嵌浏览器 | 沙箱/数据中心 IP，社区域易被阻断，登录态难复用 |
| iOS / PWA | 同源策略限制，无法跨域携带 Steam Cookie 或注入页面 |
| **浏览器扩展** | 内容脚本运行在 Steam 页面内，同源 + 登录态 + 家庭 IP，最接近 SEE 的运行环境，风控最低 |

## 快速开始

1. Chrome / Edge 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启「开发者模式」
2. 点「加载已解压的扩展程序」，选择本仓库的 `extension/` 目录
   - Firefox：`about:debugging` →「临时载入附加组件」选择 `manifest.json`（MV3 `world:MAIN` 需较新版本）
3. 打开 [Steam 市场](https://steamcommunity.com/market/) 并登录，点页面右下角圆形 **S** 按钮打开面板
4. 确认顶部状态卡显示已登录账号 → 选游戏 → 抓库存 → 抓底价 → 预览定价 → 勾选卡片「一键出售选中」或单卡「出售本种」

> 首次加载后若面板未出现，刷新 Steam 页面即可。工具栏弹窗会引导你打开 Steam 市场页。

## 使用流程

1. **登录**：点状态卡下方按钮，在新标签打开 Steam（不替换当前页、不卡顿）；未登录时 `goto` 携带库存 URL，登录后自动回跳
2. **抓库存**：自动过滤不可售物品；令牌重置带来的 `market_marketable_restriction` 历史天数不作为禁售判据（实测 `/market/sellitem/` 仍放行）
3. **抓底价**：orderbook 权威 `0 挂单` 直接判定无市场价、免兜底请求；限流自动退避;抓完自动隐藏无底价项。隐藏开关只影响展示，不影响出售集合
4. **定价**：默认压价 0（跟随市场在售最低价）；可调压价（低 1 个最小单位排最前、成交更快）与最低到手价
5. **出售**：勾选多卡一键出售，或单卡出售；堆叠卡可设「出售数量」。引擎逐件串行上架（间隔 1.2–1.8 秒），售出卡片自动移除，随时可「停止」

## 定价语义

`market/sellitem` 的 `price` 是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。

- **默认定价 = 跟随市场在售最低价**：`undercut=0` 时二分反算到手价，使买家挂牌价正好等于 `lowest_price`
- `undercut=1`：低 1 个最小单位、排最前、最快成交（牺牲极小收益）
- `minReceived`（最低到手）低于此值不卖
- 手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 币种用 `Math.round`）；以 SEE 为 oracle 差分校验，数千组输入 0 不一致

> 权衡：跟随最低价收益最大，但与现有挂单同价需排队；压价 1 牺牲极小收益换最快成交。默认取前者。

## 项目结构

| 路径 | 说明 |
|---|---|
| `extension/manifest.json` | Manifest V3 清单，content script 以 `world: "MAIN"` 注入社区域 |
| `extension/engine.js` | 页面内引擎（暴露 `window.SteamSeller`）：库存/底价/定价/上架/退避/中止/过滤 |
| `extension/panel.js` | 页面内浮动面板，Shadow DOM 隔离，Steam 风格 UI |
| `extension/popup.html` | 工具栏引导页 |
| `extension/icons/` | 扩展图标（Steam logo 反转色：浅底 + 深蓝 logo） |
| `extension/tests/` | 引擎压力/模拟测试 + 端到端测试 |
| `docs/` | [隐私政策](docs/PRIVACY.md)、[商店提交文案](docs/STORE_LISTING.md)、商店素材、截图 |

完整功能与参数说明见 [`extension/README.md`](extension/README.md)，优化细节见 [`OPTIMIZATION_REPORT.md`](OPTIMIZATION_REPORT.md)。

## 测试

```bash
node extension/tests/engine_stress_test.js     # 引擎压力/边界测试（49 项）
node extension/tests/simulation_test.js        # 真实场景模拟（11 场景）
python3 extension/tests/test_e2e.py            # 端到端：加载扩展 + mock Steam
python3 extension/tests/test_stacking_e2e.py   # 堆叠合并 + 逐种串行出售
python3 extension/tests/test_card_actions_e2e.py  # 卡片级出售 + 图片优化
python3 extension/tests/test_orderbook_e2e.py  # 双层 orderbook 底价
# 其余：test_update / test_account / test_hidden / test_login_nav / test_v190
```

引擎层覆盖：价格解析（4 种本地化格式）、orderbook 双层/单层主路径与回退、同名缓存与 TTL 过期、失败不缓存、429 退避与熔断重置、优先级调度、提速阶梯、可中止语义、1000 件大数据量。端到端层覆盖真实 Chromium + 隔离 profile 下从抓库存到出售的全流程、XSS 转义、Steam 风格 UI 断言。

## 隐私与安全

- 扩展**不含任何账号/密码**，也不上传任何个人数据；登录态完全复用你浏览器已登录的 Steam 会话
- 无后端、无代理、无远程代码；价格缓存仅存于 `sessionStorage` 且 5 分钟过期（详见 [隐私政策](docs/PRIVACY.md)）
- 出售不可逆：批量自动化上架属 Steam 条款灰色地带，高频操作可能触发风控，请控制数量与频率
- 建议先用 1 件低价物品走通全流程，再逐步放量
