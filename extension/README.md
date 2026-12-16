# Steam Batch Seller —— 浏览器扩展版（页面内引擎）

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
4. 工具栏出现插件图标；登录后打开 Steam 市场页面，右下角出现圆形 **S** 按钮，点开面板

> Firefox 可在 `about:debugging` →「临时载入附加组件」选择 `manifest.json` 测试（MV3 `world:MAIN` 需较新版本）。

## 使用流程

1. 在 Steam 页面登录你的账号
2. 点右下角 **S** 打开面板，确认顶部状态为「✅ 已登录」（含 steamid、钱包币种、手续费规则）
3. 选游戏 →「抓库存」（自动过滤不可上架物品）
4.「抓底价」（并发抓 `priceoverview`，本地化价格解析）
5. 设压价 / 最低到手 →「预览定价」核对到手价与汇总
6. **确认无误后由你本人**点「批量出售」；过程中可随时点「停止」

## 文件结构

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 清单；content script 以 `world: "MAIN"` 注入社区域 |
| `engine.js` | 页面内引擎（源自 `embedded/engine.js`，已过 13 项压力测试）：库存/底价/定价/上架/退避/中止。暴露 `window.SteamSeller` |
| `panel.js` | 页面内浮动面板（Shadow DOM 隔离），直接调用引擎 |
| `popup.html` | 工具栏弹窗，引导打开 Steam 市场页 |
| `tests/test_e2e.py` | Playwright 加载真实扩展 + mock Steam 的端到端测试 |

## 定价语义

`market/sellitem` 的 `price` 参数是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。
`undercut`（压价）在到手价基础上减免，`minReceived`（最低到手）低于此值不卖。
手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 币种用 `Math.round`），
反算买家价→到手价用二分逼近。

## 测试

```bash
# 端到端：加载真实扩展 + mock Steam 页面/接口（需 xvfb 提供显示）
xvfb-run -a python3.11 extension/tests/test_e2e.py

# 引擎压力/边界测试（与 embedded 共用同一引擎）
node tests/engine_stress_test.js
```

端到端测试覆盖：扩展被浏览器加载、MAIN world 注入、面板驱动引擎完成
抓库存（过滤不可售）→ 抓底价（价格解析）→ 预览 → 出售提交，且无 JS 异常。

## 安全与合规

- 扩展不含任何账号/密码，登录态完全复用你浏览器里已登录的 Steam 会话
- 出售不可逆，面板有二次确认；请先用「预览定价」核对，再决定是否出售
- 批量自动化上架属 Steam 条款灰色地带，高频操作可能触发风控，请控制数量与频率
- 建议先用 1 件低价物品走通全流程，再逐步放量
