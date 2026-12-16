"""Discover locally logged-in Steam accounts from the Steam client config.

Reads Steam's installation path (Windows registry + common locations) and parses
``<Steam>/config/loginusers.vdf``. No credentials are read or stored here; only
SteamID64, persona name and login metadata are exposed for the user to pick.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional

STEAM_ID64_RE = re.compile(r"^765611\d{11}$")


@dataclass
class LocalAccount:
    steamid: str
    account_name: str
    persona_name: str
    auto_login: bool = False
    timestamp: int = 0

    @property
    def label(self) -> str:
        return f"{self.persona_name} ({self.steamid})"


def _from_registry() -> Optional[Path]:
    try:
        import winreg  # type: ignore

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam") as key:
            value, _ = winreg.QueryValueEx(key, "SteamPath")
            path = Path(str(value))
            if path.is_dir():
                return path
    except Exception:
        pass
    return None


def find_steam_path() -> Optional[Path]:
    """Find the Steam installation directory."""
    candidates: List[Path] = []
    reg = _from_registry()
    if reg:
        candidates.append(reg)
    env = os.environ.get("STEAM_PATH")
    if env:
        candidates.append(Path(env))
    for drive in ("C", "D", "E", "F", "G"):
        for sub in ("Steam", "steam", "Program Files (x86)/Steam", "Program Files/Steam",
                   "game/Steam", "Game/Steam", "games/Steam"):
            candidates.append(Path(f"{drive}:/{sub}"))
    for path in candidates:
        if (path / "config" / "loginusers.vdf").is_file():
            return path
    return None


def find_loginusers_path() -> Optional[Path]:
    steam = find_steam_path()
    if steam is None:
        return None
    path = steam / "config" / "loginusers.vdf"
    return path if path.is_file() else None


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        return value[1:-1]
    return value


def parse_loginusers(text: str) -> List[LocalAccount]:
    """Parse VDF loginusers content into LocalAccount list.

    Uses a block-aware regex: each top-level quoted 17-digit key is a SteamID64
    followed by a ``{ ... }`` block of key/value pairs.
    """
    accounts: List[LocalAccount] = []
    pattern = re.compile(
        r'"(\d{17})"\s*\{([^{}]*)\}', re.MULTILINE
    )
    for match in pattern.finditer(text):
        steamid = match.group(1)
        if not STEAM_ID64_RE.match(steamid):
            continue
        body = match.group(2)
        fields: Dict[str, str] = {}
        for kv in re.finditer(r'"([^"]+)"\s+"([^"]*)"', body):
            fields[kv.group(1)] = kv.group(2)
        try:
            timestamp = int(fields.get("timestamp", "0"))
        except ValueError:
            timestamp = 0
        accounts.append(
            LocalAccount(
                steamid=steamid,
                account_name=fields.get("AccountName", ""),
                persona_name=fields.get("PersonaName", "") or fields.get("AccountName", ""),
                auto_login=fields.get("AutoLogin", "0") == "1",
                timestamp=timestamp,
            )
        )
    accounts.sort(key=lambda a: (a.auto_login, a.timestamp), reverse=True)
    return accounts


def list_local_accounts() -> List[LocalAccount]:
    path = find_loginusers_path()
    if path is None:
        return []
    try:
        return parse_loginusers(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return []


def current_account() -> Optional[LocalAccount]:
    """Return the most recently / automatically logged-in account."""
    accounts = list_local_accounts()
    return accounts[0] if accounts else None
