"""Browser-backed HTTP bridge via the Chrome DevTools Protocol.

Steam's community endpoints are frequently blocked for Python clients by TLS
SNI interception (ConnectionResetError 10054) or rate-limited by出口 IP (HTTP
429).  A real browser uses its own TLS stack and session cookies, so routing
the same requests through a hidden/visible Edge or Chrome tab avoids both.

Only requests to steamcommunity.com are supported (same-origin fetch from the
inventory page).  websocket-client is required: pip install websocket-client
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Mapping, Optional


class BrowserBridgeError(RuntimeError):
    """Raised when the browser channel is unavailable or a request fails."""


@dataclass
class BrowserResponse:
    status_code: int
    text: str
    headers: Dict[str, str] = field(default_factory=dict)

    @property
    def content(self) -> bytes:
        return self.text.encode("utf-8")

    def json(self) -> Any:
        return json.loads(self.text)

    def raise_for_status(self) -> None:
        if not (200 <= self.status_code < 300):
            raise BrowserBridgeError(f"HTTP {self.status_code}")


def _browser_executable() -> Optional[str]:
    candidates = []
    for env in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(env)
        if base:
            candidates += [
                os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
                os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"),
            ]
    for name in ("msedge.exe", "msedge", "chrome.exe", "chrome"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    for path in candidates:
        if path and Path(path).exists():
            return path
    return None


class BrowserBridge:
    """Keep one browser tab open and use its fetch() as an HTTP transport."""

    def __init__(
        self,
        *,
        port: int = 9223,
        headless: bool = False,
        profile_dir: Optional[str] = None,
        browser_path: Optional[str] = None,
        timeout: float = 45.0,
    ) -> None:
        self.port = int(port)
        self.headless = bool(headless)
        self.timeout = timeout
        self.browser_path = browser_path or _browser_executable()
        default_profile = Path(os.environ.get("LOCALAPPDATA", ".")) / "SteamInventoryManager" / "browser-profile"
        self.profile_dir = profile_dir or str(default_profile)
        self._proc: Optional[subprocess.Popen] = None
        self._ws: Any = None
        self._seq = 0
        self._target_url = "https://steamcommunity.com/"

    # ---------- lifecycle ----------
    def _debugger_ready(self) -> bool:
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{self.port}/json/version", timeout=2
            ) as resp:
                return resp.status == 200
        except Exception:
            return False

    def _start_browser(self) -> None:
        if not self.browser_path:
            raise BrowserBridgeError(
                "未找到 Edge/Chrome 浏览器，无法使用浏览器通道"
            )
        Path(self.profile_dir).mkdir(parents=True, exist_ok=True)
        args = [
            self.browser_path,
            f"--remote-debugging-port={self.port}",
            f"--user-data-dir={self.profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-background-networking",
        ]
        if self.headless:
            args.append("--headless=new")
        args.append(self._target_url)
        flags = 0
        if os.name == "nt":
            flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        self._proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags)
        deadline = time.time() + 25
        while time.time() < deadline:
            if self._debugger_ready():
                return
            time.sleep(0.4)
        raise BrowserBridgeError("浏览器调试端口启动超时")

    def _connect(self) -> None:
        try:
            import websocket  # type: ignore
        except ImportError as exc:  # pragma: no cover - dependency guard
            raise BrowserBridgeError(
                "浏览器通道需要 websocket-client：pip install websocket-client"
            ) from exc
        if not self._debugger_ready():
            self._start_browser()
        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.port}/json", timeout=5
        ) as resp:
            targets = json.load(resp)
        page = next(
            (t for t in targets if t.get("type") == "page"),
            None,
        )
        if page is None:
            raise BrowserBridgeError("浏览器中没有可复用的页面标签")
        self._ws = websocket.create_connection(
            page["webSocketDebuggerUrl"],
            timeout=self.timeout,
            suppress_origin=True,
        )
        # Keep the bridge tab on about:blank. Steam's inventory endpoint sends
        # permissive CORS headers, so fetch() works from any origin and this
        # avoids a fragile page navigation before every request.

    def _command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if self._ws is None:
            raise BrowserBridgeError("浏览器通道尚未连接")
        self._seq += 1
        ident = self._seq
        self._ws.send(
            json.dumps({"id": ident, "method": method, "params": params or {}})
        )
        deadline = time.time() + self.timeout
        while time.time() < deadline:
            msg = json.loads(self._ws.recv())
            if msg.get("id") == ident:
                if "error" in msg:
                    raise BrowserBridgeError(str(msg["error"]))
                return msg.get("result", {})
        raise BrowserBridgeError(f"浏览器调试命令超时: {method}")

    def ensure(self) -> None:
        if self._ws is None:
            self._connect()

    def open_inventory(self, steamid: str, appid: int = 730, contextid: str = "2") -> None:
        """Navigate the bridge tab to a Steam inventory page (for login/manual check)."""
        self.ensure()
        if not steamid:
            raise BrowserBridgeError("请先配置 SteamID64")
        url = f"https://steamcommunity.com/profiles/{steamid}/inventory"
        self._command("Page.navigate", {"url": url})

    def close(self) -> None:
        if self._ws is not None:
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None
        if self._proc is not None:
            try:
                self._proc.terminate()
            except Exception:
                pass
            self._proc = None

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    # ---------- HTTP ----------
    def request(
        self,
        url: str,
        *,
        params: Optional[Mapping[str, Any]] = None,
        method: str = "GET",
        headers: Optional[Mapping[str, str]] = None,
        body: Optional[str] = None,
    ) -> BrowserResponse:
        self.ensure()
        if params:
            parts = urllib.parse.urlsplit(url)
            query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
            query += [(str(k), str(v)) for k, v in params.items()]
            url = urllib.parse.urlunsplit(
                (parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(query), parts.fragment)
            )
        js = r"""
        (async function(){
          try {
            const r = await fetch(%s, {
              method: %s,
              credentials: 'include',
              headers: %s,
              body: %s,
              redirect: 'follow',
              cache: 'no-store'
            });
            const h = {}; r.headers.forEach(function(v,k){ h[k] = v; });
            return JSON.stringify({status: r.status, headers: h, body: await r.text()});
          } catch (e) {
            return JSON.stringify({error: String(e)});
          }
        })()
        """ % (
            json.dumps(url),
            json.dumps(method.upper()),
            json.dumps(dict(headers or {})),
            json.dumps(body),
        )
        result = self._command(
            "Runtime.evaluate",
            {"expression": js, "awaitPromise": True, "returnByValue": True},
        )
        if "exceptionDetails" in result:
            raise BrowserBridgeError(
                str(result["exceptionDetails"].get("text", "浏览器执行失败"))
            )
        raw = result.get("result", {}).get("value")
        if not raw:
            raise BrowserBridgeError("浏览器通道未返回数据")
        data = json.loads(raw)
        if data.get("error"):
            raise BrowserBridgeError(str(data["error"]))
        return BrowserResponse(
            status_code=int(data.get("status", 0)),
            text=data.get("body", ""),
            headers=data.get("headers", {}),
        )
