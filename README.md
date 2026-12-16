# Steam Inventory Manager

Steam 库存管理工具：库存抓取、筛选统计、估值、批量出售规划与执行。纯 Python，CLI 驱动，可离线分析快照。

## 功能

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

环境变量同样生效：`STEAMID`、`STEAM_API_KEY`、`STEAM_SESSIONID`、`STEAM_CURRENCY`。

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
