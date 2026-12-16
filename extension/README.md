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
6. 在**物品卡片网格**里点击多选（默认全选，可「清空」后逐张点选，或用「全选」）
   ——卡片借鉴 CS2 库存 App 风格：磨损条、缩略图、磨损标签、名称、橙色价格，选中高亮
7. **确认无误后由你本人**点底部常驻的「一键出售选中」；只上架被选中的物品，
   售出成功的卡片自动移除；过程中可随时点「停止」

## 文件结构

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 清单；content script 以 `world: "MAIN"` 注入社区域 |
| `engine.js` | 页面内引擎（已过 23 项压力测试）：库存/底价/定价/上架/退避/中止。暴露 `window.SteamSeller` |
| `panel.js` | 页面内浮动面板（Shadow DOM 隔离），Steam 风格 UI，直接调用引擎 |
| `popup.html` | 工具栏弹窗，引导打开 Steam 市场页（Steam 风格） |
| `tests/engine_stress_test.js` | 引擎压力/边界测试（23 项）：价格解析、手续费、中止语义、熔断、节流回归等 |
| `tests/simulation_test.js` | 真实场景模拟（11 场景）：多钱包配置矩阵、完整流程、混合结果、限流恢复 |
| `tests/test_e2e.py` | Playwright 加载真实扩展 + mock Steam 的端到端测试 + UI 风格断言 |
| `tests/test_multiselect_e2e.py` | 多选交互端到端测试（卡片多选/全选/清空/一键出售选中项） |

面板采用 Steam 官方视觉语言：深蓝黑渐变顶栏、蓝色/绿色渐变按钮（对应 Steam 的导航与购买按钮）、
Arial 字体、方正小圆角、蓝色分区标题 `#66c0f4`、终端风格日志框与自定义滚动条，整体与 Steam 页面一致。
出售区改为借鉴 CS2 库存 App 的**两列物品卡片网格**（磨损条/缩略图/磨损标签/名称/橙色价格/选中高亮），
出售按钮区 sticky 常驻底部，支持点击多选后一键出售选中项。
UI 全部在 Shadow DOM 内，样式不污染 Steam 原页面。

## 定价语义

`market/sellitem` 的 `price` 参数是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。
`undercut`（压价）在到手价基础上减免，`minReceived`（最低到手）低于此值不卖。
手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 币种用 `Math.round`），
反算买家价→到手价用二分逼近。

## 测试

```bash
# 1) 引擎压力/边界测试（23 项，直接读 extension/engine.js）
node extension/tests/engine_stress_test.js

# 2) 真实场景模拟测试（11 场景：多钱包配置/完整流程/混合结果/限流恢复）
node extension/tests/simulation_test.js

# 3) 端到端隔离测试：加载真实扩展 + mock Steam（需 xvfb 提供显示）
xvfb-run -a python3.11 extension/tests/test_e2e.py

# 4) 多选交互端到端测试（卡片多选/全选/清空/一键出售选中项）
xvfb-run -a python3.11 extension/tests/test_multiselect_e2e.py
```

- **压力测试**：价格解析（4 种本地化格式）、手续费与二分反算、钱包发行商费=0 回归、
  停止语义、可重试/致命错误、429 退避、并发节流不扎堆回归、1000 件大数据量。
- **模拟测试**：USD/EUR/UAH/JPY/KRW/RUB/CNY 多钱包配置下的定价自洽、分页库存→底价→
  定价→混合结果出售全流程、致命错误中止、连续 429 恢复、零小数币种矩阵。
- **端到端测试**（真实 Chromium + 隔离 profile）：扩展加载、MAIN world 注入、面板驱动引擎
  抓库存→抓底价→预览→出售、XSS 转义、固定价模式、有效 sessionid、Steam 风格 UI 计算样式、无 JS 异常。

以 SEE（Steam Economy Enhancer）手续费算法为 oracle 的差分校验：数千组输入 0 不一致。

## 安全与合规

- 扩展不含任何账号/密码，登录态完全复用你浏览器里已登录的 Steam 会话
- 出售不可逆，面板有二次确认；请先用「预览定价」核对，再决定是否出售
- 批量自动化上架属 Steam 条款灰色地带，高频操作可能触发风控，请控制数量与频率
- 建议先用 1 件低价物品走通全流程，再逐步放量
