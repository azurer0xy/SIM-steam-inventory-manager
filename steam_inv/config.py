"""Configuration loading (env vars + optional JSON file).

Steam identity is never stored here: it is read from the silent browser
session at runtime.  Only non-sensitive UI/runtime preferences are persisted.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Dict, Optional


DEFAULTS: Dict[str, Any] = {
    "language": "english",
    "currency": 23,  # 1 = USD, 23 = CNY
    "appids": [730, 440, 570, 753],
    "contextid": "2",
    "max_retries": 3,
    "sell_delay_seconds": 1.5,
    "browser_headless": True,  # 静默运行，无窗口/弹窗
    "browser_port": 9223,
    "icon_size": 96,
    # Steam market fee config. Populated from the live wallet at runtime; the
    # defaults (5% Steam + 10% publisher, min 1 minor unit) match CS2/Dota/TF2.
    "fee_percent": 0.05,
    "publisher_fee": 0.10,
    "minimum_fee": 1,
    "fee_base": 0,
    # Transient-error retry policy (mirrors Steam Economy Enhancer).
    "sell_retries": 2,
    "retry_wait_seconds": 30.0,
}


@dataclass
class Config:
    # 运行时由浏览器会话填充，不写入配置文件
    steamid: str = ""
    sessionid: str = ""
    language: str = "english"
    currency: int = 23  # auto-detected from the wallet at runtime (see SteamClient)
    wallet_country: str = ""
    appids: Any = None
    contextid: str = "2"
    max_retries: int = 3
    sell_delay_seconds: float = 1.5
    browser_headless: bool = True
    browser_port: int = 9223
    icon_size: int = 96
    fee_percent: float = 0.05
    publisher_fee: float = 0.10
    minimum_fee: int = 1
    fee_base: int = 0
    sell_retries: int = 2
    retry_wait_seconds: float = 30.0

    def __post_init__(self) -> None:
        if self.appids is None:
            self.appids = list(DEFAULTS["appids"])

    @classmethod
    def load(cls, path: Optional[str] = None) -> "Config":
        raw: Dict[str, Any] = dict(DEFAULTS)
        if path and Path(path).exists():
            with open(path, "r", encoding="utf-8") as f:
                saved = json.load(f)
            for key in DEFAULTS:
                if key in saved:
                    raw[key] = saved[key]
        env_map = {
            "STEAM_LANGUAGE": "language",
            "STEAM_CURRENCY": "currency",
            "STEAM_SELL_DELAY": "sell_delay_seconds",
        }
        for env_key, field_name in env_map.items():
            if os.environ.get(env_key):
                value: Any = os.environ[env_key]
                if field_name in ("currency", "sell_delay_seconds"):
                    value = float(value) if field_name == "sell_delay_seconds" else int(value)
                raw[field_name] = value
        allowed = {k: raw[k] for k in DEFAULTS if k in raw}
        return cls(**allowed)

    def to_dict(self) -> Dict[str, Any]:
        data = asdict(self)
        # 账号与凭据仅存在于当前进程，避免落盘
        data.pop("steamid", None)
        data.pop("sessionid", None)
        return data
