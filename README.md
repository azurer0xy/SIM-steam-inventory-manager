# Steam Inventory Manager

批量出售 Steam 库存的**浏览器扩展版**：引擎直接注入 `steamcommunity.com` 页面内运行，同源请求自带登录态，无需后端、代理或桌面程序。

> 本项目已重构为纯浏览器扩展形态，全部代码与文档见 [`extension/`](extension/README.md)。

## 快速开始

1. Chrome / Edge 打开 `chrome://extensions` → 开启「开发者模式」
2. 点「加载已解压的扩展程序」，选择本仓库的 `extension/` 目录
3. 打开 [Steam 市场](https://steamcommunity.com/market/) 并登录，点页面右下角圆形 **S** 按钮
4. 选游戏 → 抓库存 → 抓底价 → 预览定价 →（核对后由本人）点卡片「出售本种」逐种出售

## 结构

| 路径 | 说明 |
|---|---|
| `extension/manifest.json` | Manifest V3 清单，`world:"MAIN"` 注入社区域 |
| `extension/engine.js` | 页面内引擎：库存/底价/定价/上架/退避/中止 |
| `extension/panel.js` | 页面内浮动面板（Shadow DOM 隔离） |
| `extension/popup.html` | 工具栏引导页 |
| `extension/tests/` | 端到端测试 + 引擎压力测试 |

## 测试

```bash
node extension/tests/engine_stress_test.js             # 32 项引擎压力/边界测试
xvfb-run -a python3.11 extension/tests/test_e2e.py     # 浏览器扩展端到端测试
xvfb-run -a python3.11 extension/tests/test_orderbook_e2e.py  # SEE 同款双层 orderbook 底价测试
```

## 声明

出售不可逆，请先用「预览定价」核对，再决定是否出售。批量自动化上架属 Steam 条款灰色地带，高频操作可能触发风控，请控制数量与频率。
