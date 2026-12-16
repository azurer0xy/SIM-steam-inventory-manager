# 内嵌浏览器批量出售（无需插件）

极简独立工具：Python 只做外壳，开一个内嵌 Chromium 加载 Steam；全部业务逻辑用 JS 在 Steam 页面内执行，与 Steam Economy Enhancer / SIH 插件的运行环境等价。

## 为什么这样设计

桌面版通过 CDP 在"页面外部"模拟请求，容错链长、易出 bug。本方案把逻辑放进"页面内部"：

- 页面内 `fetch` 是同源请求，自动带 sessionid cookie 和浏览器原生指纹
- 直接读 `g_rgWalletInfo` / `g_sessionID` 等全局变量，无需解析 HTML
- 手续费模型移植自 SEE（含 2025-12 新规：UAH 等 11 个币种用 `Math.round`）

## 文件

| 文件 | 作用 |
|---|---|
| `engine.js` | 页面内引擎：库存解析、底价抓取、手续费换算、会话管理、批量上架、错误分类与退避重试、中止、429 退避。暴露 `window.SteamSeller` |
| `steam_reader.py` | PySide6 极简外壳：内嵌浏览器 + 控制面板 + 日志；页面就绪后注入引擎，无业务桥接层 |
| `build_exe.py` | 一键打包成独立 exe（处理 PySide6 WebEngine 资源） |

## 用法

```bash
pip install PySide6
python steam_reader.py
```

流程：左侧内嵌页面登录 Steam → 右侧「检查登录」→ 选游戏 →「抓取库存」→「抓取底价」→ 设压价/最低到手 →「预览」核对清单 →「批量出售」。

- **检查登录**：确认 steamid、session、钱包币种与手续费规则
- **预览定价**：先列出每件物品的到手价/买家价和汇总，不提交，核对无误再卖
- **停止**：出售中可随时中止，在当前物品完成后停止（最多等 200ms 响应）
- **登录后自动恢复**：跳转到 Steam 登录页再返回时，检测到 steamcommunity 域会自动重新注入引擎

## 打包

```bash
pip install PySide6 pyinstaller
python build_exe.py
```

产物在 `dist/SteamBatchSeller.exe`（Windows）或 `dist/SteamBatchSeller`（macOS/Linux），约 150–250MB（含 Chromium 内核）。首次运行解压资源稍慢属正常。

## 定价语义（重要）

`market/sellitem` 的 `price` 参数是**卖家到手价**（before fees），Steam 自动加手续费显示给买家。引擎提交的正是到手价：

- `undercut`（压价）在"到手价"基础上减免
- `minReceived`（最低到手）低于此值不卖
- 手续费换算 `listingFromReceived` / `receivedFromListing` 用于压价基准与预览展示

## 手续费实现

移植自 SEE 的 `CalculateAmountToSendForDesiredReceivedAmount`（2025-12 新规）：

```
到手价 r → 买家价 = r + max(round/floor(r×5% + base), minFee)
                  + max(round/floor(r×publisherFee), minFee)
```

- round 币种（11 个）：JPY/IDR/**UAH**/CLP/COP/TWD/KZT/CRC/UYU/KRW/VND
- 反算（买家价→到手价）用 40 次二分逼近，已验证互逆
- UAH(18) 在 round 名单内；旧 floor 规则会算错价

已知限制：价格解析假设货币有 2 位小数（×100 转最小单位）。对 JPY/KRW/VND 这类零小数货币可能差一个数量级，已在源码 `parsePrice` 标注；当前面向 UAH 钱包验证通过。

## 测试

引擎用 Node 的 `vm` 模拟 Steam 页面环境（`window`/`document`/`fetch`/cookie）做端到端测试，不依赖真实账号：

```bash
node tests/engine_stress_test.js     # 13 项压力与边界测试
PYTHONPATH=. python3.11 -m pytest tests/ -q -p no:cacheprovider  # 原项目 44 项单测
```

覆盖：

- 价格解析：`$12.00` / `12,00 ₴` / `1 234,56 ₽` / `￥1,234` 四种本地化格式
- 库存解析（过滤不可售物品）、底价抓取、plan 预览（无底价/最低到手边界）
- UAH round 手续费、二分反算互逆
- **计数恒等式**：`success + failed + skipped === total`（含致命错误中止路径）
- **停止语义**：retry 退避中停止不再提交、物品间长延迟中停止 200ms 内响应
- 可重试错误退避、致命错误中止
- priceoverview 429 退避重试（最多 3 次，与注释一致）、连续 429 不抛异常
- 1000 件大数据量 plan + sell 压力

### 压力测试发现并修复的 bug

1. **停止后仍继续提交**：retry 循环中 `sleepInterruptible()` 被 `stop()` 中断后仍 `continue`，用户点停后又多提交 3 次（风控风险）。修复：每轮重试前与可中断睡眠返回后都复查中止标志。
2. **致命错误计数不守恒**：fatal 那件既不计 `failed` 也不计 `skipped`，导致 `success+failed+skipped < total`。修复：所有非成功项统一计 `failed`，剩余项计 `skipped`。
3. **物品间延迟不可中断**：点停止后仍等满 1.2–1.8s 才响应，与"200ms 响应"承诺不符。修复：改用 `sleepInterruptible()`。
4. **429 重试次数与注释不符**：原实现只重试 1 次。修复：改为计数式退避，最多 3 次。

风险提示：批量自动化上架属 Steam 服务条款灰色地带，高频操作可能触发风控，请控制数量与频率。
