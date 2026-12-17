"""Pomodoro: lengths sent to the board, and Do Not Disturb while a focus session runs.

    uv run python tests/test_pomodoro.py
"""
import asyncio
import json
import pathlib
import re
import sys

from deskhub import __main__ as app
from deskhub import pomodoro

problems = []


def check(cond, msg):
    if not cond:
        problems.append(msg)


check(pomodoro.message({}) == {"type": "pomodoro", "focus": 25, "break": 5, "long_break": 15, "every": 4}, "defaults")
got = pomodoro.message({"pomodoro": {"focus": 50, "break": 10.0, "long_break": 999, "every": True}})
check(got == {"type": "pomodoro", "focus": 50, "break": 10, "long_break": 15, "every": 4},
      f"out of range or wrong type -> default: {got}")
check(pomodoro.message({"pomodoro": 25}) == pomodoro.message({}), "pomodoro isn't a table")
check(pomodoro.quiet({}) and not pomodoro.quiet({"pomodoro": {"do_not_disturb": False}}), "quiet by default")

# The firmware drops a message with any length outside its own ranges.
src = (pathlib.Path(__file__).resolve().parents[2] / "firmware/main/ui_timer.c").read_text(encoding="utf-8")
for name, var in (("focus", "focus"), ("break", "brk"), ("long_break", "long_brk")):
    m = re.search(rf"\b{var} >= (\d+) && {var} <= (\d+)", src)
    check(m and tuple(map(int, m.groups())) == pomodoro.LIMITS[name][:2], f"{name} range matches the board")
check(re.search(r"#define MAX_ROUNDS (\d+)", src)[1] == str(pomodoro.LIMITS["every"][1]), "every matches the board")


async def sessions():
    c = app.Companion({"steam": {"enabled": False}, "internet": {"enabled": False}, "pages": {"enabled": []},
                       "display": {"pc_sleep": "none"}})
    held = {}
    c.dnd.hold = lambda who, on: held.update({who: on})
    c.on_air.poll = lambda cfg: {"type": "on_air", "on": False, "style": "bar"}

    async def focus(**msg):
        await c.handle(json.dumps({"type": "focus", **msg}))
        await c.refresh_on_air()

    await focus(on=True, left=600)
    check(c.focusing and held == {"call": False, "focus": True}, f"focus session -> quiet: {held}")
    await focus(on=False, left=0)
    check(not c.focusing and held["focus"] is False, "paused or over -> back to normal")
    await focus(on=True, left=-app.FOCUS_GRACE_S - 1)
    check(held["focus"] is False, "a session whose end never arrived runs out by itself")
    c.cfg = {"pomodoro": {"do_not_disturb": False}}
    await focus(on=True, left=600)
    check(c.focusing and held["focus"] is False, "do_not_disturb = false")


asyncio.run(sessions())
print("\nPROBLEMS:" if problems else "\nOK", problems if problems else "")
sys.exit(1 if problems else 0)
