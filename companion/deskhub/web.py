"""Desk Hub in a web browser: a stand-in for the board, for an iPad, a tablet or any browser.

With [web] enabled = true the companion runs this server on the PC and talks to it
instead of a board. It speaks the board's protocol on /ws, so the companion doesn't
change, and passes everything on to the browsers watching on /view. Commands from a
browser (a shortcut tapped, play/pause, a volume slider) go back the other way.

    http://<this PC>:8765/?token=<token>   opens the page; the token is kept after that.

The page itself (deskhub/web_static) is served to anyone on the network; the data and
the commands need the token.
"""
import asyncio
import errno
import json
import logging
import mimetypes
import pathlib
import secrets
import socket
from http import HTTPStatus
from urllib.parse import parse_qs, urlsplit

import websockets
from websockets.datastructures import Headers
from websockets.http11 import Response

log = logging.getLogger(__name__)

STATIC = pathlib.Path(__file__).resolve().parent / "web_static"
DEFAULT_PORT = 8765
TOKEN_FILE = pathlib.Path.home() / ".deskhub" / "web_token"
# What a browser may send on to the companion: the same commands the board sends.
COMMANDS = {"media", "media_server", "alert_action", "break_action", "focus", "volume",
            "speedtest", "steam_launch", "shortcut", "orca_pair", "orca_remove"}
# Replayed to a browser that joins late. Everything else the companion sends is
# also "latest wins", so a dict by type is the whole state.
MAX_VIEWERS = 8
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("font/ttf", ".ttf")


def web_settings(cfg: dict) -> dict:
    web = cfg.get("web") if isinstance(cfg.get("web"), dict) else {}
    return web


def web_enabled(cfg: dict) -> bool:
    return bool(web_settings(cfg).get("enabled", False))


def web_token(cfg: dict) -> str:
    """[web] token, else [hub] token, else one made up once and kept in ~/.deskhub/web_token."""
    for raw in (web_settings(cfg).get("token"), (cfg.get("hub") or {}).get("token")):
        t = str(raw or "").strip()
        if t and t != "change-me":
            return t
    try:
        t = TOKEN_FILE.read_text(encoding="utf-8").strip()
        if t:
            return t
    except OSError:
        pass
    t = secrets.token_urlsafe(9)
    try:
        TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
        TOKEN_FILE.write_text(t, encoding="utf-8")
    except OSError as e:
        log.warning("could not save the web token (%s); it changes on each start", e)
    return t


def browser_config(cfg: dict) -> dict:
    """What the board has built into its firmware, for the page: weather place, units, clock."""
    web = web_settings(cfg)

    def num(key, default):
        try:
            return float(web.get(key, default))
        except (TypeError, ValueError):
            return default

    return {"type": "web_config",
            "city": str(web.get("city", "")),
            "latitude": num("latitude", 40.7128),
            "longitude": num("longitude", -74.0060),
            "fahrenheit": bool(web.get("fahrenheit", True)),
            "clock_24h": bool(web.get("clock_24h", False)),
            "located": "latitude" in web and "longitude" in web,
            "host": computer_name(),
            "theme": str(web.get("theme", "auto")).lower(),
            "pad": bool(web.get("pad", True)),
            "agents": bool(web.get("agents", True))}


def computer_name() -> str:
    """This computer's short name for the page's header, like "Studio-Mac"."""
    name = socket.gethostname().split(".")[0]
    return name.replace("-local", "") or "this computer"


def lan_address() -> str:
    """This PC's address on the local network (no packet is sent)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return socket.gethostname()
    finally:
        s.close()


def _response(status: HTTPStatus, body: bytes, ctype: str, cache: bool = False) -> Response:
    headers = Headers()
    headers["Content-Type"] = ctype
    headers["Content-Length"] = str(len(body))
    headers["Cache-Control"] = "max-age=3600" if cache else "no-cache"
    headers["X-Content-Type-Options"] = "nosniff"
    return Response(status.value, status.phrase, headers, body)


class WebHub:
    def __init__(self, cfg: dict, token: str, host: str = "0.0.0.0", port: int | None = None):
        web = web_settings(cfg)
        self.token = token
        self.host = str(web.get("bind", host))
        self.port = int(port if port is not None else web.get("port", DEFAULT_PORT))
        self.config_msg = browser_config(cfg)
        self.companion = None           # the companion's socket on /ws
        self.viewers: set = set()
        self.state: dict[str, str] = {}             # type -> last JSON text
        self.frames: dict[tuple, bytes] = {}        # cover art and game images, by kind/id
        self.server = None

    @property
    def page_url(self) -> str:
        return f"http://{lan_address()}:{self.port}/?token={self.token}"

    # ---- http ---------------------------------------------------------------

    def process_request(self, connection, request):
        path = urlsplit(request.path).path
        if path in ("/ws", "/view"):
            if path == "/view":
                q = parse_qs(urlsplit(request.path).query)
                if not secrets.compare_digest((q.get("token") or [""])[0], self.token):
                    return _response(HTTPStatus.FORBIDDEN, b"wrong token", "text/plain")
                if len(self.viewers) >= MAX_VIEWERS:
                    return _response(HTTPStatus.SERVICE_UNAVAILABLE, b"too many viewers", "text/plain")
            return None     # go on to the websocket handshake
        name = "index.html" if path in ("/", "") else path.lstrip("/")
        file = (STATIC / name).resolve()
        if STATIC not in file.parents or not file.is_file():
            return _response(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
        ctype = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/manifest+json"):
            ctype += "; charset=utf-8"
        return _response(HTTPStatus.OK, file.read_bytes(), ctype, cache=file.suffix in (".ttf", ".png"))

    # ---- websockets ---------------------------------------------------------

    async def handler(self, ws):
        path = urlsplit(ws.request.path).path
        if path == "/ws":
            await self.companion_session(ws)
        else:
            await self.viewer_session(ws)

    async def companion_session(self, ws):
        try:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
        except (asyncio.TimeoutError, websockets.ConnectionClosed, ValueError):
            return
        if hello.get("type") != "hello" or not secrets.compare_digest(str(hello.get("token", "")), self.token):
            return      # closing at hello is how the board answers a wrong token
        old, self.companion = self.companion, ws
        if old is not None:
            await old.close()
        await ws.send(json.dumps({"type": "hello_ok", "version": "web"}))
        await self.broadcast(json.dumps({"type": "link", "online": True}))
        try:
            async for raw in ws:
                if isinstance(raw, bytes):
                    key = self._frame_key(raw)
                    if key is None:
                        continue
                    self.frames[key] = raw
                else:
                    try:
                        kind = json.loads(raw).get("type")
                    except ValueError:
                        continue
                    if not kind:
                        continue
                    self.state[kind] = raw
                await self.broadcast(raw)
        except websockets.ConnectionClosed:
            pass
        finally:
            if self.companion is ws:
                self.companion = None
                await self.broadcast(json.dumps({"type": "link", "online": False}))

    @staticmethod
    def _frame_key(raw: bytes):
        magic = raw[:4]
        if magic in (b"ART1", b"ARS1") and len(raw) >= 12:
            return (magic,)
        if magic == b"STM1" and len(raw) >= 16:
            return (magic, raw[4:8], raw[12:14])    # appid, kind
        return None

    async def viewer_session(self, ws):
        self.viewers.add(ws)
        log.info("browser connected (%s)", ws.remote_address[0] if ws.remote_address else "?")
        try:
            await ws.send(json.dumps(self.config_msg))
            await ws.send(json.dumps({"type": "link", "online": self.companion is not None}))
            for raw in list(self.state.values()):
                await ws.send(raw)
            for frame in list(self.frames.values()):
                await ws.send(frame)
            async for raw in ws:
                if isinstance(raw, bytes):
                    continue
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(msg, dict) or msg.get("type") not in COMMANDS:
                    continue
                comp = self.companion
                if comp is not None:
                    try:
                        await comp.send(json.dumps(msg, separators=(",", ":")))
                    except websockets.ConnectionClosed:
                        pass
        except websockets.ConnectionClosed:
            pass
        finally:
            self.viewers.discard(ws)

    async def broadcast(self, data):
        for v in list(self.viewers):
            try:
                await v.send(data)
            except websockets.ConnectionClosed:
                self.viewers.discard(v)

    async def start(self):
        try:
            self.server = await self._serve()
        except OSError as e:
            if e.errno in (errno.EADDRINUSE, 10048):     # 10048: Windows' WSAEADDRINUSE
                why = (f"Port {self.port} is already used by another program, so the web page can't start. "
                       f"Set [web] port in config.toml to a free one, like {self.port + 1}.")
                log.error(why)
                raise SystemExit(why) from None
            raise
        self.port = list(self.server.sockets)[0].getsockname()[1]
        log.info("web hub ready: open %s on your iPad or any browser on this network", self.page_url)
        return self

    def _serve(self):
        return websockets.serve(self.handler, self.host, self.port, process_request=self.process_request,
                                max_size=2**22, ping_interval=20, ping_timeout=20)

    async def close(self):
        if self.server:
            self.server.close()
            await self.server.wait_closed()
