"""Volume mixer: one row per app, device names, the message the board gets, and
what its commands do. On Windows it also reads the real mixer (and never changes it).

    uv run python tests/test_mixer.py
"""
import asyncio
import json
import sys

from deskhub import __main__ as app
from deskhub import audio_state, mixer

problems = []


def check(cond, msg):
    if not cond:
        problems.append(msg)


def sess(path, vol=100, mute=False, active=False, name=None):
    return {"id": mixer.app_id(path), "name": name or path, "vol": vol, "mute": mute, "active": active}


# ---- one row per app -----------------------------------------------------------
rows = mixer.merge_sessions([sess("b.exe", 40, True), sess("a.exe", 90), sess("b.exe", 60, False, True)])
check([r["name"] for r in rows] == ["b.exe", "a.exe"], f"playing first, sessions merged: {rows}")
check(rows[0]["vol"] == 60 and rows[0]["mute"] is False, f"muted only when all of it is: {rows[0]}")
check(mixer.merge_sessions([sess("b.exe", mute=True), sess("b.exe", mute=True)])[0]["mute"], "all muted -> muted")
many = mixer.merge_sessions([sess(f"{i}.exe") for i in range(20)] + [sess("z.exe", active=True)])
check(len(many) == mixer.MAX_APPS and many[0]["name"] == "z.exe", "capped, and the one playing is kept")
check(mixer.app_id(r"C:\App\1.0\Discord.exe") == mixer.app_id(r"C:\App\1.1\discord.exe"), "id survives an update")
check(0 < mixer.app_id("x.exe") < 2 ** 31 and mixer.app_id("x.exe") != mixer.MASTER, "id fits the board's int")

# ---- output devices ------------------------------------------------------------


def dev(i, short, full, on=False):
    return {"id": i, "short": short, "full": full, "on": on}


names = [d["name"] for d in mixer.label_devices([
    dev(1, "Speakers", "Speakers (Realtek)"), dev(2, "Speakers", "Speakers (2- USB)"),
    dev(3, "Headphones", "Headphones (Arctis)", True), dev(4, "", "")])]
check(names == ["Speakers (Realtek)", "Speakers (USB)", "Headphones", "Output"], f"device names: {names}")
kept = mixer.label_devices([dev(i, f"D{i}", "", on=i == 8) for i in range(9)])
check(len(kept) == mixer.MAX_DEVICES and any(d["on"] for d in kept), f"the device in use is kept: {kept}")

# ---- commands from the board -----------------------------------------------------
calls, sent = [], []
state = {"type": "volume", "found": True, "vol": 50, "mute": False, "apps": [], "devices": []}
real_command, real_read = mixer.command, mixer.read
mixer.command = lambda *a: calls.append(a)
mixer.read = lambda: dict(state)


async def commands():
    c = app.Companion({"steam": {"enabled": False}, "internet": {"enabled": False},
                       "pages": {"enabled": ["volume"]}, "display": {"pc_sleep": "none"}})

    async def send(m):
        sent.append(m)

    c.send = send
    await c.handle(json.dumps({"type": "volume", "cmd": "set", "id": 7, "value": 30}))
    check(calls == [("set", 7, 30)] and not sent, f"a drag isn't answered each step: {calls} {sent}")
    await c.handle(json.dumps({"type": "volume", "cmd": "mute", "id": 0, "value": 1}))
    check(calls[-1] == ("mute", 0, 1) and sent == [state], f"a mute reports back at once: {sent}")
    await c.refresh_mixer()
    check(len(sent) == 1, "nothing sent while nothing changes")
    c._start_mixer()
    first = c.mixer_task
    c._start_mixer()
    check(first is not None and c.mixer_task is first, "one loop while the page is on")
    c.cfg = {"pages": {"enabled": ["stats"]}}
    c._start_mixer()
    check(c.mixer_task is None and c.mixer_msg is None, "loop stops with the page off")


asyncio.run(commands())
mixer.command, mixer.read = real_command, real_read

# ---- the board's own limits --------------------------------------------------------
import pathlib  # noqa: E402
import re  # noqa: E402

model = (pathlib.Path(__file__).resolve().parents[2] / "firmware/main/hub_model.h").read_text(encoding="utf-8")
for name, want in (("HUB_MIX_APPS", mixer.MAX_APPS), ("HUB_MIX_DEVICES", mixer.MAX_DEVICES)):
    m = re.search(rf"#define {name} (\d+)", model)
    check(m and int(m.group(1)) == want, f"{name} matches the companion")

if sys.platform == "win32":
    audio_state.com_thread()
    msg = mixer.read()
    if msg["found"]:
        check(0 <= msg["vol"] <= 100 and sum(d["on"] for d in msg["devices"]) == 1, f"real mixer: {msg}")
        check(all(a["name"] and a["name"].isascii() and 0 <= a["vol"] <= 100 for a in msg["apps"]), f"real apps: {msg}")
    else:
        print("skip the real mixer: no output device (CI runner)")

print("\nPROBLEMS:" if problems else "\nOK", problems if problems else "")
sys.exit(1 if problems else 0)
