# Steam Inventory Manager — 本地变更说明

> 用途：交接 / 发给协作者，说明相对线上 v1.0.0 做了哪些改动，以及代码和产物放在哪里。
> 状态：代码已同步到 GitHub，`main` 分支；**未发布新版本**（Release 仍为 v1.0.0）。
> 整理时间：2026-12-16。

---

## 一、项目是什么

Steam 库存管理工具。提供 Windows 桌面软件（PySide6，单文件 exe）和命令行两种入口。
网络请求**只走浏览器通道**：通过 Microsoft Edge 的调试端口，在 Steam 页面内用 `fetch()` 发起请求，没有直连 / SNI / WebAPI / 快照回退等旧路径。

---

## 二、本次改动总览（相对 v1.0.0）

### 1. 价格全部按钱包区域计算
- 登录时自动识别钱包国家与货币代码（实测账号为乌克兰 **UAH / code 18**，不是硬编码的人民币 23）。
- 界面所有价格显示——卡片单价、筛选框前缀、默认单价、改价对话框、出售汇总——统一跟随钱包符号（如 `₴`）。
- 钱包切换后主动刷新所有价格视图，避免卡片委托持有旧币种。

### 2. 市场底价与定价逻辑
- 出售页新增「提取市场底价」，按钱包货币请求 `priceoverview`，解析 `1 281₴`、`1,42₴`、`ARS$ 46.000,32` 等多国格式。
- 明确价格优先级：**用户手动改价 > 市场底价 > 默认单价**。提取底价 / 改默认价只作用于未手动改价的物品。
- 换库存时清理旧的勾选与手动价，避免状态串到新一批物品。

### 3. 同物品堆叠
- 相同 `classid:instanceid` 的物品合并为一张卡片，数量累加显示；保留每个 `assetid` 于 `asset_ids`。
- 上架展开：普通皮肤按 assetid 逐件上架；商品（commodity）用一次 listing + amount；单个 assetid 但 `amount>1` 按实际数量上架，不会少卖。

### 4. 界面美化
- 现代深色主题、大圆角卡片、细窄圆角滚动条、左侧导航 + 顶部状态栏。
- 游戏分类改为横向标签栏：纯文字 + 数量统计，点击切换；不再显示图标。
- 导航用简洁几何图形（网格 / 柱状 / 价签 / 人形 / 钥匙），Steam 标志只保留品牌位，不再重复滥用。
- 个人页显示 Steam 昵称、头像、钱包地区。

### 5. 批量出售加固（核心功能）
- 整批只准备一次库存页会话（导航一次、复用页面 `g_sessionID`），用轮询替代固定 2.5 秒等待，批量耗时不再随件数线性增长。
- 429 按 `Retry-After` 重试；Session mismatch 视为致命错误，立即中止剩余条目并清空会话缓存；恢复登录后强制重新导航。
- 后台任务运行时忽略新的任务启动，防止重复点击导致多个 worker 竞争；关闭窗口时等待 worker 结束，消除 Qt native 崩溃。
- 后台任务失败时错误原因直接显示在报告区，不再空白。

---

## 三、修复的问题（实测复现后修复）

| # | 现象 | 根因 / 修复 |
|---|------|-------------|
| 1 | 提取底价后出售价仍是默认价 | `setdefault` 占位导致写回失效，改为按手动价集合统一重算 |
| 2 | 改默认单价不生效 | 同上，默认价变化后重新计算非手动价格 |
| 3 | 真实出售用了陈旧价 | 出售计划未随价格刷新更新 |
| 4 | 单 assetid 堆叠只上架 1 件（应 4 件） | `execute()` 漏传 `amount`，已补上 |
| 5 | 会话失效后缓存未清，无法恢复 | fatal 时清空 `_listing_session` 并置强制导航标志 |
| 6 | 恢复后不重新导航，会话连不上 | 会话失效后强制重新导航库存页 |
| 7 | 快速重复点击导致 native 崩溃（退出码 127） | 加任务运行互斥 + closeEvent 等待 worker |
| 8 | 换库存后残留旧勾选 / 手动价 | `set_snapshot` 按新物品 id 清理 |
| 9 | 价格单位一律显示「¢ 美分」 | 全部改为钱包货币符号 |

> 说明：原有测试全部用「初始价恰好等于底价」的理想数据，掩盖了上述 1/2/3 等问题。本次改用异常数据和对抗操作才暴露出来。

---

## 四、验证结果

- **单元测试**：`test_all.py` 13 项 + `test_batch_sell.py` 16 项，连续三轮全绿。
- **端到端模拟**：`simulate_usage.py` 注入模拟 Steam 会话，用真实 Qt 鼠标事件走完「勾选 → 提取底价 → 模拟出售 → 真实出售 → 会话失效」，全部断言通过。
- **对抗性压力**：`stress_usage.py` 10 项，覆盖空价、堆叠、会话失效、重复点击等。
- **随机混乱操作**：6 个随机种子 × 30 次随机点击 / 筛选 / 改价 / 出售，无崩溃、无异常、无重复上架、无非法价格。
- **exe 冒烟**：新打包 exe 启动后持续运行无崩溃，测试进程已清理。
- 全程未对真实 Steam 账号发起实际上架；真实上架仍需扫码登录 + 二次确认。

---

## 五、东西放在哪里

### GitHub（代码与文档）
- 仓库：`https://github.com/azurer0xy/steam-inventory-manager`
- 分支：`main`，最新提交 `79d8b39`
- Release：仍为 `v1.0.0`（本次未发布新版本）
- 目录结构：
  - `steam_inv/` — 核心代码（`gui.py` 界面、`market.py` 批量出售、`steam_client.py` 请求与上架、`browser_bridge.py` Edge 通道、`models.py`/`config.py`/`theme.py`/`charts.py`）
  - `steam_inv/resources/` — 图标资源（ico / png）
  - `tests/` — 四套测试脚本
  - `tools/` — 开发辅助脚本（图标生成、市场与上架实测、钱包验证、UI 截图）
  - `ui_preview/` — 五个页面的预览图
  - `build_exe.py` — 打包脚本；`README.md` — 使用说明；本文件 — 变更说明

### 本地（Windows，当前这台电脑）
- 项目根目录：`E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager`
- **可直接运行的 exe**：`dist/SteamInventoryManager.exe`（约 50 MB，已含全部修复，双击即用）
- exe **不入库**；换机器时拉代码后执行 `python build_exe.py` 重新构建
- 配置文件只存非敏感偏好，示例见 `config.example.json`；sessionid 只在进程内存中，不落盘

---

## 六、接手 / 使用方式

```bash
# 1. 拉取代码
git clone https://github.com/azurer0xy/steam-inventory-manager.git
cd steam-inventory-manager

# 2. 安装依赖
pip install -r requirements.txt

# 3. 源码运行
python app.py

# 4. 打包 exe（输出 dist/SteamInventoryManager.exe）
python build_exe.py

# 5. 回归测试
python tests/test_all.py
python tests/test_batch_sell.py
python tests/simulate_usage.py
python tests/stress_usage.py
```

软件内操作流程：Steam 登录页 → 扫码登录 → 点「登录完成」→ 库存总览抓取 → 个人页确认钱包 → 批量出售勾选并出售。

---

## 七、注意事项 / 待办

- 线上 Release 仍是 v1.0.0；如需让协作者直接下载新版 exe，需另行创建 Release 并上传 `dist/SteamInventoryManager.exe`（本次按指示**未发布**）。
- 自动化访问 Steam Community 可能违反其服务条款；本项目仅用于管理自己合法持有的库存，请勿用于规避交易限制或牟利性机器人。
- 价格来自 Steam 市场公开接口，仅作参考。
- 浏览器通道依赖 Microsoft Edge 及其调试端口（默认 9223）；扫码登录窗口与后台抓取共用同一专用 profile。
