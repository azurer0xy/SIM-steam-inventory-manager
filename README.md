# Steam Inventory Manager

Steam 库存管理工具：库存抓取、筛选统计、估值、批量出售规划与执行。纯 Python，提供 **GUI 桌面软件** 与 CLI 双入口，可离线分析快照。库存网络请求**只走浏览器通道**。

## 桌面软件（exe）

- 构建：`python build_exe.py` → 生成 `dist/SteamInventoryManager.exe`（单文件，双击即用）
- 源码启动：`python app.py`
- 界面四个标签页：
  - **库存总览**：物品图片缩略图列、表格排序、按名称/游戏/稀有度/可出售/价格筛选、双击查看详情、重复堆叠检测、导出 CSV
  - **统计估值**：总估值/物品数/可出售数/已估价 KPI 卡片 + 游戏分布环形图 + 高价值 Top10 条形图 + 明细表（Steam 深色主题）
  - **批量出售**：定价模式（最低价/压价/固定价）、生成出售计划、dry-run 模拟、真实上架（二次确认）
  - **设置**：SteamID64、sessionid、货币、AppIDs、出售间隔、图标尺寸，本地保存
- 本机账号自动发现：读取 Steam 客户端 `config/loginusers.vdf`，列出已登录账号供选择；点「抓取所选账号库存」自动填入 SteamID64 并抓取，无需手填
- **抓取通道（唯一）**：程序启动 Edge/Chrome 调试实例，用页面内 `fetch()` 代替 Python 发起 Steam 请求。真实浏览器的 TLS 栈与会话不会被加速器按 SNI 拦截，实测同一出口 IP 下 Python 直连失败、浏览器返回 HTTP 200。自动按 `start_assetid` 翻页并合并完整库存；设置页可打开浏览器库存页并登录（私密库存需要）
  - 已删除：requests 直连、SNI 绕过 CDN IP、WebAPI `GetPlayerItems`、直连失败自动降级等全部旧路径
  - 仍受 Steam 按 IP 限流约束：游戏之间留出间隔、翻页模拟人工节奏、429 退避重试并读取 `Retry-After`
- **物品图片**：从库存描述的 `icon_url` 生成 Steam 静态 CDN 缩略图，后台线程批量下载并缓存；设置页可调整图标尺寸
- **快照**：抓取成功后自动保存快照到 `%APPDATA%\SteamInventoryManager\inventory_cache_<steamid>.json`，也可手动加载/导出（离线数据，不作为抓取路径）
- 底部运行日志面板；网络操作在后台线程执行，界面不卡顿；全局 Steam 风格深色主题 + QPainter 自绘图表（零额外依赖）

## 功能（CLI）

| 操作 | 命令 | 说明 |
|------|------|------|
| 抓取库存 | `fetch` | 从 Steam Community 拉取多游戏库存并保存快照 |
| 筛选/查询 | `list` | 按 appid、游戏、稀有度、名称、可出售状态、价格区间过滤 |
| 统计估值 | `stats` | 总价值、按游戏/稀有度/类型分布、可出售数量 |
| 重复堆叠 | `dupes` | 找出可批量出售的重复物品 |
| 高价值排序 | `top` | 按堆叠总价值排序 |
| 导出 | `export` | 导出 CSV / JSON 快照 |
| 批量出售 | `sell` | 规划出售价格（最低价 / 压价 / 固定价），支持 dry-run 与限频执行 |

## 快速开始

```bash
pip install -r requirements.txt

# 无账号也能体验：生成演示快照
python examples/make_demo_snapshot.py
python -m steam_inv stats --snapshot demo_snapshot.json
python -m steam_inv top --snapshot demo_snapshot.json
python -m steam_inv sell --snapshot demo_snapshot.json --mode undercut --undercut 1

# 真实账号：复制配置并填入 steamid / sessionid
cp config.example.json config.json
python -m steam_inv --config config.json fetch --snapshot inventory_snapshot.json
python -m steam_inv --snapshot inventory_snapshot.json sell --execute --yes
```

环境变量同样生效：`STEAMID`、`STEAM_SESSIONID`、`STEAM_CURRENCY`。

## 出售安全机制

- `sell` **默认 dry-run**，只生成计划，不提交任何真实上架。
- 真实执行必须同时传 `--execute`（触发执行）与 `--yes`（显式确认）。
- 可通过 `confirm_callback` 注入自定义二次确认。
- 每次提交之间默认间隔 `sell_delay_seconds` 秒，规避限频（429 自动退避重试）。

## 合规与风险声明

- 本项目仅用于管理**你自己合法持有**的 Steam 库存。
- 自动化访问 Steam Community 接口可能违反 Steam 服务条款，请自行评估；因此真实出售默认关闭。
- 请勿用于规避交易限制、刷单、牟利性机器人或其他违反平台规则的行为。
- `sessionid` 属于敏感凭据：仅本地保存，已加入 `.gitignore`，切勿提交或分享。
- 价格数据来自 Steam 市场公开接口，仅作参考，不构成定价建议。

## 测试

```bash
python -m unittest discover -s tests -v
```
