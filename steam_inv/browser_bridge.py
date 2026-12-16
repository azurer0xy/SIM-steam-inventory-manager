"""Browser-backed HTTP bridge using Microsoft Edge over CDP.

A dedicated Edge profile acts as the HTTP/session transport: page-internal
``fetch()`` calls run inside a real, logged-in Steam session, so no direct HTTP,
SNI workaround or WebAPI fallback is required.  Background operations use a
headless Edge window with no popups; login uses a separate visible Edge window
against the same profile, and the two never run at the same time.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Tuple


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
    """Resolve Microsoft Edge.  Edge is the only supported transport."""
    override = os.environ.get("SIM_EDGE_PATH", "").strip()
    if override and Path(override).exists():
        return override

    candidates: List[str] = []
    for env in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(env)
        if base:
            candidates.append(
                os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe")
            )
    found = shutil.which("msedge.exe") or shutil.which("msedge")
    if found:
        candidates.append(found)
    for path in candidates:
        if path and Path(path).exists():
            return path
    return None


def _profile_processes(profile_dir: str) -> List[Tuple[int, str]]:
    """Find Edge processes bound to this app's dedicated profile only."""
    if os.name != "nt":
        return []
    ps_script = (
        "$procs = Get-CimInstance Win32_Process -Filter \"name='msedge.exe'\"; "
        "$path = $env:SIM_PROFILE.ToLowerInvariant(); "
        "$procs | Where-Object { $_.CommandLine -and "
        "$_.CommandLine.ToLowerInvariant().Contains('--user-data-dir=') -and "
        "$_.CommandLine.ToLowerInvariant().Contains($path) } | "
        "ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"
    )
    env = dict(os.environ)
    env["SIM_PROFILE"] = str(Path(profile_dir).resolve())
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=15,
            env=env,
            check=False,
        )
        out: List[Tuple[int, str]] = []
        for line in result.stdout.splitlines():
            if "\t" not in line:
                continue
            pid_text, command = line.split("\t", 1)
            if pid_text.strip().isdigit():
                out.append((int(pid_text.strip()), command))
        return out
    except Exception:
        return []


class BrowserBridge:
    """CDP-backed transport for Microsoft Edge."""

    def __init__(
        self,
        *,
        port: int = 9223,
        headless: bool = True,
        profile_dir: Optional[str] = None,
        browser_path: Optional[str] = None,
        timeout: float = 45.0,
    ) -> None:
        self.port = int(port)
        self.headless = bool(headless)
        self.timeout = timeout
        self.browser_path = browser_path or _browser_executable()
        base = Path(os.environ.get("LOCALAPPDATA", ".")) / "SteamInventoryManager"
        self.profile_dir = profile_dir or str(base / "browser-profile")
        self._proc: Optional[subprocess.Popen] = None
        self._ws: Any = None
        self._seq = 0
        self._owns_browser = True
        self._target_url = "https://steamcommunity.com/"

    # ---------- lifecycle ----------
    def _debugger_ready_port(self, port: int) -> bool:
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/json/version", timeout=2
            ) as resp:
                return resp.status == 200
        except Exception:
            return False

    def _debugger_ready(self) -> bool:
        return self._debugger_ready_port(self.port)

    def _existing_profile_port(self) -> Optional[int]:
        """Reuse an already-running login window instead of fighting its profile lock."""
        for _pid, command in _profile_processes(self.profile_dir):
            match = re.search(r"--remote-debugging-port=(\d+)", command)
            if match and self._debugger_ready_port(int(match.group(1))):
                return int(match.group(1))
        return None

    @staticmethod
    def _terminate_pid_tree(pid: int) -> None:
        if os.name != "nt":
            return
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                check=False,
            )
        except Exception:
            pass

    def _clear_stale_profile_processes(self) -> None:
        for pid, _command in _profile_processes(self.profile_dir):
            self._terminate_pid_tree(pid)
        time.sleep(0.5)

    def _start_browser(self) -> None:
        if not self.browser_path:
            raise BrowserBridgeError("未找到 Microsoft Edge，无法使用浏览器通道")

        # A visible login window may already own this profile.  Reuse its CDP
        # port rather than trying to open a second process on the same lock.
        existing_port = self._existing_profile_port()
        if existing_port:
            self.port = existing_port
            self._owns_browser = False
            return
        self._owns_browser = True
        self._clear_stale_profile_processes()

        profile = Path(self.profile_dir)
        profile.mkdir(parents=True, exist_ok=True)
        args = [
            self.browser_path,
            f"--remote-debugging-port={self.port}",
            f"--user-data-dir={profile}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-background-networking",
        ]
        if self.headless:
            args += ["--headless=new", "--disable-gpu", "--disable-popup-blocking"]
        else:
            args.append("--new-window")
        args.append(self._target_url)

        flags = 0
        if os.name == "nt":
            flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        stderr_path = profile / "edge-stderr.log"
        with stderr_path.open("wb") as se:
            self._proc = subprocess.Popen(
                args, stdout=subprocess.DEVNULL, stderr=se, creationflags=flags
            )
        deadline = time.time() + max(25.0, float(self.timeout))
        while time.time() < deadline:
            if self._debugger_ready():
                return
            if self._proc is not None and self._proc.poll() is not None:
                break
            time.sleep(0.4)
        detail = ""
        try:
            detail = stderr_path.read_text(encoding="utf-8", errors="replace")[-600:].strip()
        except Exception:
            pass
        suffix = f"\nEdge 输出: {detail}" if detail else ""
        raise BrowserBridgeError(
            f"Edge 调试端口启动超时（端口 {self.port}，配置目录 {profile}）。"
            "已自动清理同一配置目录的残留进程；若登录窗口仍开着，请先点「登录完成」。"
            + suffix
        )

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
        pages = [t for t in targets if t.get("type") == "page"]
        page = next(
            (t for t in pages if "steamcommunity.com" in t.get("url", "")),
            pages[0] if pages else None,
        )
        if page is None:
            raise BrowserBridgeError("Edge 中没有可复用的页面标签")
        self._ws = websocket.create_connection(
            page["webSocketDebuggerUrl"], timeout=self.timeout, suppress_origin=True
        )

    def _command(self, method: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if self._ws is None:
            raise BrowserBridgeError("浏览器通道尚未连接")
        self._seq += 1
        ident = self._seq
        self._ws.send(json.dumps({"id": ident, "method": method, "params": params or {}}))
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

    def current_url(self) -> str:
        """Return the active tab URL, used to avoid redundant navigations."""
        self.ensure()
        return self._eval("location.href")

    def _eval(self, expression: str) -> str:
        result = self._command(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True},
        )
        if "exceptionDetails" in result:
            return ""
        value = result.get("result", {}).get("value")
        return "" if value is None else str(value)

    def _cookies(self) -> List[Dict[str, Any]]:
        self.ensure()
        self._command("Network.enable")
        result = self._command(
            "Network.getCookies", {"urls": ["https://steamcommunity.com/"]}
        )
        return list(result.get("cookies", []))

    def cookie_value(self, name: str) -> str:
        for cookie in self._cookies():
            if cookie.get("name") == name:
                return str(cookie.get("value", ""))
        return ""

    # ---------- identity ----------
    def current_steamid(self) -> str:
        """Return the SteamID64 of the account logged into this Edge profile."""
        self.ensure()
        href = self._eval("location.href")
        if "steamcommunity.com" not in href:
            self._command("Page.navigate", {"url": self._target_url})
        deadline = time.time() + 10
        while time.time() < deadline:
            value = self._eval("String(typeof g_steamID !== 'undefined' ? g_steamID : '')")
            if value.isdigit() and len(value) >= 10:
                return value
            time.sleep(0.5)
        login_cookie = urllib.parse.unquote(self.cookie_value("steamLoginSecure"))
        match = re.match(r"^(\d{10,})", login_cookie)
        return match.group(1) if match else ""

    def current_sessionid(self) -> str:
        return self.cookie_value("sessionid")

    def profile_info(self) -> Dict[str, str]:
        """Read persona name, avatar and wallet region from the logged-in session."""
        self.ensure()
        href = self._eval("location.href")
        if "steamcommunity.com" not in href:
            self._command("Page.navigate", {"url": self._target_url})
            time.sleep(2.5)
        name = self._eval(
            "(document.querySelector('.responsive_menu_user_persona')||"
            "document.querySelector('.user_name')||{}).textContent||''"
        ).strip()
        name = re.split(r"[\r\n]+", name)[0].strip()
        avatar = self._eval(
            "(document.querySelector('img[src*=\"avatars.st.dl\"]')||{}).src||''"
        )
        if not name:
            name = self._eval(
                "(document.querySelector('img[src*=\"avatars.st.dl\"]')||{}).alt||''"
            ).strip()

        country = ""
        currency_code = ""
        fee_percent = ""
        publisher_fee = ""
        minimum_fee = ""
        fee_base = ""
        try:
            text = self.request("https://steamcommunity.com/market/").text
            match = re.search(r'\\?"wallet_country_code\\?"\s*:\s*\\?"([A-Z]{2})\\?"', text)
            if match:
                country = match.group(1)
                segment = text[max(0, match.start() - 600): match.end() + 600]
                cur = re.search(r'\\?"currency_code\\?"\s*:\s*(\d+)', segment)
                if cur:
                    currency_code = cur.group(1)
            # Fee percentages are in the same wallet-info blob. Parse them in
            # the same request so price math needs no extra round trip.
            for field, target in (
                ("wallet_fee_percent", "fee_percent"),
                ("wallet_publisher_fee_percent_default", "publisher_fee"),
                ("wallet_fee_minimum", "minimum_fee"),
                ("wallet_fee_base", "fee_base"),
            ):
                fm = re.search(
                    r'\\?"' + field + r'\\?"\s*:\s*\\?"?(-?\d+(?:\.\d+)?)\\?"?', text
                )
                if fm:
                    if target == "fee_percent":
                        fee_percent = fm.group(1)
                    elif target == "publisher_fee":
                        publisher_fee = fm.group(1)
                    elif target == "minimum_fee":
                        minimum_fee = fm.group(1)
                    else:
                        fee_base = fm.group(1)
        except Exception:
            pass
        return {
            "name": name,
            "avatar": avatar,
            "country": country,
            "currency_code": currency_code,
            "fee_percent": fee_percent,
            "publisher_fee": publisher_fee,
            "minimum_fee": minimum_fee,
            "fee_base": fee_base,
        }

    def open_home(self) -> None:
        self.ensure()
        self._command("Page.navigate", {"url": self._target_url})

    def open_inventory(
        self, steamid: str = "", appid: int = 730, contextid: str = "2"
    ) -> None:
        self.ensure()
        if not steamid:
            self.open_home()
            return
        self._command(
            "Page.navigate",
            {"url": f"https://steamcommunity.com/profiles/{steamid}/inventory"},
        )

    def open_login(self) -> None:
        """Open Steam's login page: QR code by default, password also available."""
        self.ensure()
        target = urllib.parse.quote("https://steamcommunity.com/", safe="")
        self._command(
            "Page.navigate",
            {"url": f"https://steamcommunity.com/login/home/?goto={target}"},
        )

    def close(self) -> None:
        if self._ws is not None:
            if self._owns_browser:
                # Let Edge flush cookies to the profile before exiting.
                try:
                    self._ws.send(
                        json.dumps(
                            {"id": 10**9, "method": "Browser.close", "params": {}}
                        )
                    )
                except Exception:
                    pass
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None
        if self._proc is not None:
            try:
                self._proc.wait(timeout=4)
            except Exception:
                if os.name == "nt":
                    subprocess.run(
                        ["taskkill", "/PID", str(self._proc.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=10,
                        check=False,
                    )
                else:
                    self._proc.terminate()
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
                (
                    parts.scheme,
                    parts.netloc,
                    parts.path,
                    urllib.parse.urlencode(query),
                    parts.fragment,
                )
            )
        js = r"""
        (async function(){
          try {
            const r = await fetch(%s, {
              method: %s, credentials: 'include', headers: %s, body: %s,
              redirect: 'follow', cache: 'no-store'
            });
            const h = {}; r.headers.forEach(function(v,k){ h[k] = v; });
            return JSON.stringify({status: r.status, headers: h, body: await r.text()});
          } catch (e) { return JSON.stringify({error: String(e)}); }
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


def create_browser_bridge(**kwargs: Any) -> BrowserBridge:
    """Create an Edge CDP bridge."""
    browser_path = kwargs.pop("browser_path", None) or _browser_executable()
    return BrowserBridge(browser_path=browser_path, **kwargs)
