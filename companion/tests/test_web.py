"""The web hub stands in for the board: the companion's hello, replay to a browser that
joins late, commands passed back, the token on /view, and the page's own files.

    uv run python tests/test_web.py
"""
import asyncio
import json
import struct
import sys

import httpx
import websockets

from deskhub.web import WebHub, browser_config

TOKEN = "test-token"
problems = []


def check(cond, msg):
    if not cond:
        problems.append(msg)


async def recv_json(ws, want: str, timeout=3):
    """The next JSON message of type `want`, skipping others."""
    while True:
        raw = await asyncio.wait_for(ws.recv(), timeout)
        if isinstance(raw, str) and json.loads(raw).get("type") == want:
            return json.loads(raw)


async def main():
    cfg = {"web": {"enabled": True, "port": 0, "city": "Oslo", "latitude": 59.91, "longitude": 10.75,
                   "fahrenheit": False}}
    hub = WebHub(cfg, TOKEN, host="127.0.0.1", port=0)
    await hub.start()
    port = list(hub.server.sockets)[0].getsockname()[1]
    base = f"ws://127.0.0.1:{port}"

    # A wrong token at hello: closed without a reply, like the firmware.
    async with websockets.connect(f"{base}/ws") as ws:
        await ws.send(json.dumps({"type": "hello", "token": "nope"}))
        try:
            await asyncio.wait_for(ws.recv(), 2)
            check(False, "wrong companion token got a reply")
        except websockets.ConnectionClosed:
            pass

    comp = await websockets.connect(f"{base}/ws")
    await comp.send(json.dumps({"type": "hello", "token": TOKEN}))
    check(json.loads(await comp.recv()).get("type") == "hello_ok", "hello_ok")
    await comp.send(json.dumps({"type": "layout", "pages": ["home", "stats"], "nav": "left"}))
    await comp.send(json.dumps({"type": "stats", "cpu": 10}))
    await comp.send(json.dumps({"type": "stats", "cpu": 42}))
    art = b"ART1" + struct.pack("<IHH", 7, 2, 2) + b"\x00\xf8" * 4
    await comp.send(art)
    await asyncio.sleep(0.2)

    # A browser with the wrong token is turned away before the handshake.
    try:
        async with websockets.connect(f"{base}/view?token=nope"):
            check(False, "viewer with a wrong token was let in")
    except websockets.InvalidStatus as e:
        check(e.response.status_code == 403, f"wrong viewer token: {e.response.status_code}")

    # A browser joining late gets the config, the link state and the latest of each.
    view = await websockets.connect(f"{base}/view?token={TOKEN}")
    got, frames = [], []
    try:
        while True:
            raw = await asyncio.wait_for(view.recv(), 0.5)
            (frames if isinstance(raw, bytes) else got).append(raw if isinstance(raw, bytes) else json.loads(raw))
    except asyncio.TimeoutError:
        pass
    types = [m["type"] for m in got]
    check(types[:2] == ["web_config", "link"], f"config and link first: {types}")
    check(got[0].get("city") == "Oslo" and got[0].get("fahrenheit") is False, f"web config {got[0]}")
    check(got[1].get("online") is True, "link online")
    stats = [m for m in got if m["type"] == "stats"]
    check(len(stats) == 1 and stats[0]["cpu"] == 42, f"latest stats only: {stats}")
    check(frames == [art], "cover art replayed")

    # Live messages go through; commands come back; unknown commands don't.
    await comp.send(json.dumps({"type": "media", "active": False}))
    check((await recv_json(view, "media")).get("active") is False, "live media message")
    await view.send(json.dumps({"type": "shutdown_pc"}))
    await view.send(json.dumps({"type": "shortcut", "id": 3}))
    cmd = json.loads(await asyncio.wait_for(comp.recv(), 2))
    check(cmd == {"type": "shortcut", "id": 3}, f"shortcut passed on: {cmd}")

    # The companion dropping off is told to the browser.
    await comp.close()
    check((await recv_json(view, "link")).get("online") is False, "link offline after the companion left")
    await view.close()

    # The page's own files; nothing outside the folder.
    async with httpx.AsyncClient() as http:
        r = await http.get(f"http://127.0.0.1:{port}/")
        check(r.status_code == 200 and "Desk Hub" in r.text, f"index.html: {r.status_code}")
        r = await http.get(f"http://127.0.0.1:{port}/app.js")
        check(r.status_code == 200 and "javascript" in r.headers["content-type"], f"app.js: {r.headers.get('content-type')}")
        r = await http.get(f"http://127.0.0.1:{port}/MaterialIcons-Regular.ttf")
        check(r.status_code == 200 and len(r.content) > 100_000, "icon font")
        r = await http.get(f"http://127.0.0.1:{port}/..%2F__init__.py")
        check(r.status_code == 404, f"path outside the page folder: {r.status_code}")
        r = await http.get(f"http://127.0.0.1:{port}/../web.py")
        check(r.status_code == 404, f"dot-dot path: {r.status_code}")
    # A second hub on the same port says which setting to change instead of a bare OSError.
    clash = WebHub(cfg, TOKEN, host="127.0.0.1", port=port)
    try:
        await clash.start()
        check(False, "a taken port didn't stop the second hub")
    except SystemExit as e:
        check("[web] port" in str(e) and str(port) in str(e), f"port message: {e}")
    await hub.close()

    check(browser_config({})["located"] is False, "no [web] location")


asyncio.run(main())
print("PROBLEMS:" if problems else "OK", problems if problems else "")
sys.exit(1 if problems else 0)
