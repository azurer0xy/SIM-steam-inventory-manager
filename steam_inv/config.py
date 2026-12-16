"""Configuration loading (env vars + optional JSON file)."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Dict, Optional


DEFAULTS: Dict[str, Any] = {
    "steamid": "",
    "api_key": "",
    "sessionid": "",
    "language": "english",
    "currency": 1,  # 1 = USD, 23 = CNY
    "appids": [730, 440, 570, 753],  # CS2, TF2, Dota 2, Steam
    "contextid": "2",
    "request_timeout": 15,
    "max_retries": 3,
    "sell_delay_seconds": 1.5,
    "cache_ttl_seconds": 900,
}


@dataclass
class Config:
    steamid: str = ""
    api_key: str = ""
    sessionid: str = ""
    language: str = "english"
    currency: int = 1
    appids: Any = None
    contextid: str = "2"
    request_timeout: int = 15
    max_retries: int = 3
    sell_delay_seconds: float = 1.5
    cache_ttl_seconds: int = 900

    def __post_init__(self) -> None:
        if self.appids is None:
            self.appids = list(DEFAULTS["appids"])

    @classmethod
    def load(cls, path: Optional[str] = None) -> "Config":
        raw: Dict[str, Any] = dict(DEFAULTS)
        if path and Path(path).exists():
            with open(path, "r", encoding="utf-8") as f:
                raw.update(json.load(f))
        env_map = {
            "STEAMID": "steamid",
            "STEAM_API_KEY": "api_key",
            "STEAM_SESSIONID": "sessionid",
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

    @property
    def is_configured(self) -> bool:
        return bool(self.steamid)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)
