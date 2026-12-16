# Steam Inventory Manager

Steam 库存管理工具：浏览器实时抓取、筛选统计、勾选一键出售。提供 **GUI 桌面软件** 与 CLI 双入口。库存网络请求**只走浏览器通道**，没有直连 / SNI / WebAPI 路径。

## 桌面软件（exe）

- 构建：`python build_exe.py` → 生成 `dist/SteamInventoryManager.exe`（单文件，双击即用）
- 源码启动：`python app.py`
- 左侧导航五个页面（现代深色卡片式布局）：
  - **库存总览**：卡片网格（磨损徽章 / 大图 / 磨损条 / 名称 / 橙色价格）与表格双视图切换；名称/游戏/稀有度/可出售/价格筛选、重复堆叠检测、导出 CSV
  - **统计估值**：总估值/物品数/可出售数/已估价 KPI 卡片 + 游戏分布环形图 + 高价值 Top10 条形图 + 明细表
  - **批量出售**：勾选物品、直接改单价、**一键出售**（二次确认）；支持模拟出售
  - **个人**：Steam 昵称、头像、钱包地区（国家/币种），随抓取自动刷新
  - **Steam 登录**：唯一的账号入口；默认扫码登录，也可用账号密码
- **登录与静默浏览器**：点「扫码登录 Steam」会用 Microsoft Edge 打开 Steam 登录页（CDP 通道）；扫码后点「登录完成」，之后抓取/出售在**无窗口后台 Edge** 中进行，不弹窗。SteamID 和 sessionid 从该浏览器会话读取，不写入配置文件
- **抓取通道（唯一）**：浏览器页面内 `fetch()` 代替 Python 发起 Steam 请求，自动按 `start_assetid` 翻页并合并完整库存。已删除 requests 直连、SNI 绕过 CDN IP、WebAPI、本机账号发现、快照加载/导出与缓存回退等全部旧路径
- 仍受 Steam 按 IP 限流约束：游戏之间留出间隔、翻页模拟人工节奏、429 退避重试并读取 `Retry-After`
- **物品图片**：从库存描述的 `icon_url` 生成 Steam 静态 CDN 缩略图，后台线程批量加载并缓存
- 顶部状态胶囊 + 底部状态栏反馈进度；所有网络操作在后台线程执行，界面不卡顿
- 统一视觉体系：深色现代主题、大圆角卡片、左侧导航、橙色价格徽章、QPainter 自绘图表、细窄圆角滚动条；导航图标为简洁几何图形，Steam 标志仅保留品牌位；游戏分类标签栏为纯文字（不显示图标）
- 所有价格按**钱包区域**计算：登录时自动识别钱包国家与货币代码（如乌克兰 UAH / code 18），界面币种符号、默认单价、筛选前缀、卡片单价均与钱包同步，不再硬编码人民币

## 功能（CLI）

CLI 保留离线快照分析能力；实时抓取同样从浏览器会话读取账号，无需配置 SteamID。

| 操作 | 命令 | 说明 |
|------|------|------|
| 抓取库存 | `fetch` | 从 Steam Community 拉取多游戏库存并保存快照 |
| 筛选/查询 | `list` | 按 appid、游戏、稀有度、名称、可出售状态过滤 |
| 统计估值 | `stats` | 总价值、按游戏/稀有度/类型分布、可出售数量 |
| 重复堆叠 | `dupes` | 找出可批量出售的重复物品 |
| 高价值排序 | `top` | 按堆叠总价值排序 |
| 导出 | `export` | 导出 CSV / JSON 快照 |
| 批量出售 | `sell` | 规划出售价格，支持 dry-run 与限频执行 |

## 快速开始

1. 启动软件 → 「Steam 登录」→「扫码登录 Steam」→ 用手机 Steam App 扫码（或账号密码登录）→「登录完成」
2. 回到「库存总览」→「抓取实时库存」
3. 「个人」页确认昵称/头像/钱包地区；「批量出售」勾选物品并一键出售

配置文件只保存非敏感偏好（货币、默认 AppIDs、静默浏览器端口）。示例见 `config.example.json`。

环境变量：`STEAM_LANGUAGE`、`STEAM_CURRENCY`、`STEAM_SELL_DELAY`。

## 出售安全机制

- GUI 一键出售会弹窗显示数量与预计收入，需显式确认；默认提供模拟出售按钮。
- CLI `sell` 默认 dry-run，需同时传 `--execute` 与 `--yes` 才真实提交。
- 每次提交之间默认间隔 `sell_delay_seconds` 秒，规避限频。

## 合规与风险声明

- 本项目仅用于管理**你自己合法持有**的 Steam 库存。
- 自动化访问 Steam Community 接口可能违反 Steam 服务条款，请自行评估。
- 请勿用于规避交易限制、刷单、牟利性机器人或其他违反平台规则的行为。
- sessionid 来自浏览器 Cookie，仅存在于当前进程内存，不写入配置文件；切勿分享。
- 价格数据来自 Steam 市场公开接口，仅作参考，不构成定价建议。

## 批量出售实现要点

- **堆叠合并**：相同 `classid:instanceid` 的物品合并为一张卡，保留每个 `assetid` 于 `asset_ids`；普通皮肤按 assetid 逐件上架，商品（commodity）用一次 listing + amount，单 assetid 但 `amount>1` 也按实际数量上架
- **价格优先级**：用户手动改价 > 市场底价 > 默认单价；提取底价/改默认价只作用于未手动改价的物品，换库存时清理旧勾选与手动价
- **会话复用**：整批只准备一次库存页会话（导航一次、复用页面 `g_sessionID`），用轮询替代固定等待；429 按 `Retry-After` 重试；Session mismatch / 交易限制视为致命错误立即中止并清空会话缓存，恢复登录后强制重新导航
- **手续费与真实到手价**（参考 Steam Inventory Helper 与 [Steam Economy Enhancer](https://github.com/Nuklon/Steam-Economy-Enhancer) 的手续费模型）：`sellitem.price` 与 `priceoverview.lowest_price` 都是**买家挂牌价**；界面「预计到手」用 Steam 的真实费率（登录时从市场页解析 `wallet_fee_percent` / `wallet_publisher_fee_percent_default` 等，解析不到则用 CS2/Dota/TF2 的 5%+10% 默认值）扣除手续费后计算，不再把挂牌价当收入虚高约 15%。已适配 **2025-12 Steam 市场规则**：JPY/IDR/**UAH**/CLP/COP/TWD/KZT/CRC/UYU/KRW/VND 等币种的手续费改为 `Math.round`（四舍五入）而非 `floor`，发行商费最小值提高到 $0.01 等值（旧规则对 UAH 账号会算错价）。压价保底到钱包最低挂牌价，避免低价被 Steam 直接拒绝
- **上架参数**：`sellitem` 同时发送 `assetid` 与 `itemid`（当前 Steam 与主流客户端以 `assetid` 为准），兼容旧接口；价格低于最低挂牌价在本地拦截并给出明确原因，不再空耗一次请求
- **筛选一致性**：筛选结果为空时出售列表也为空，不再回退显示整仓物品；状态标志 `_filter_applied` 区分「未筛选」与「筛选为零」
- **防重复点击**：后台任务运行时忽略新的任务启动；关闭窗口时等待 worker 结束，避免 Qt native 崩溃

## 测试

```bash
# 核心单元测试（13 项）
python tests/test_all.py
# 批量出售专项（16 项）
python tests/test_batch_sell.py
# 手续费 / 上架参数 / 最低价回归（10 项）
python tests/test_fee_and_params.py
# 端到端模拟使用（注入模拟 Steam 会话，真实 Qt 鼠标事件）
python tests/simulate_usage.py
# 对抗性压力测试（异常数据 / 会话失效 / 重复点击）
python tests/stress_usage.py
```

`tools/` 下保留图标生成、市场/上架实测、钱包验证、UI 截图等开发辅助脚本；`ui_preview/` 为各页面预览图。本地构建产物 `dist/` 不入库。

## 当前进展

- 线上 GitHub Release 仍为 **v1.0.0**；此后所有 UI 美化、钱包定价、堆叠、分类栏与批量出售修复均为本地改动，本次仅同步源码，不发布新版本。
- `dist/SteamInventoryManager.exe` 已包含全部修复（约 50 MB），本地可直接双击运行；exe 不上传仓库，需要时按 `python build_exe.py` 重新构建。
