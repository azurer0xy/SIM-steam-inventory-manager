# 内嵌浏览器批量出售（无需插件）

一个极简的独立工具：Python 只做外壳，开一个内嵌 Chromium 加载 Steam；全部业务逻辑用 JS 在 Steam 页面内执行，与 Steam Economy Enhancer / SIH 插件的运行环境等价。

## 为什么这样设计

桌面版通过 CDP 在"页面外部"模拟请求，容错链长、易出 bug。本方案把逻辑放进"页面内部"：

- 页面内 `fetch` 是同源请求，自动带 sessionid cookie 和浏览器原生指纹
- 直接读 `g_rgWalletInfo` / `g_sessionID` 等全局变量，无需解析 HTML
- 手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 个币种用 round）

## 文件

- `engine.js` — 页面内引擎：库存解析、底价抓取、手续费换算、会话管理、批量上架、错误分类与退避重试。暴露 `window.SteamSeller`。
- `steam_reader.py` — PySide6 极简外壳：内嵌浏览器 + 控制面板 + 日志。页面就绪后注入 engine.js，无业务桥接层。

## 用法

```bash
pip install PySide6
python embedded/steam_reader.py
```

左侧内嵌页面登录 Steam → 右侧「检查登录」→ 选游戏 → 「抓取库存」→「抓取底价」→ 设压价 →「批量出售」。

打包 exe（engine.js 作为数据文件一起打进去）：

```bat
pyinstaller -F -w --add-data "engine.js;." steam_reader.py
```

## 定价语义（重要）

`market/sellitem` 的 `price` 参数是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。引擎提交的正是到手价：

- `undercut` 在"到手价"基础上减免
- 界面"最低到手"低于此值不卖
- 手续费换算 `listingFromReceived` / `receivedFromListing` 仅用于展示和压价基准

## 验证

引擎逻辑已用 Node 模拟浏览器环境做端到端测试：库存解析（过滤不可售）、底价解析、UAH round 手续费、二分反算互逆、可重试错误退避、致命错误中止整批——全部通过。
