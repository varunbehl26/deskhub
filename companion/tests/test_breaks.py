"""Break reminders: when one is due, what resets it, and Snooze and Done.

    uv run python tests/test_breaks.py
"""
import asyncio
import json
import sys

from deskhub import __main__ as app
from deskhub import breaks

problems = []


def check(cond, msg):
    if not cond:
        problems.append(msg)


CFG = {"breaks": {"enabled": True, "every_minutes": 50, "away_minutes": 5, "snooze_minutes": 10}}


class Desk:
    """A PC someone uses, with the companion checking every 5 seconds."""

    def __init__(self, cfg=CFG):
        self.cfg, self.now, self.idle = cfg, 1000.0, 0.0
        self.b = breaks.Breaks(lambda: self.idle, lambda: self.now)

    def work(self, minutes, busy=False):
        self.idle = 0
        for _ in range(int(minutes * 12)):
            self.now += 5
            self.b.poll(self.cfg, busy)
        return self.b.msg["on"]

    def leave(self, minutes):
        for _ in range(int(minutes * 12)):
            self.now += 5
            self.idle += 5
            self.b.poll(self.cfg)
        return self.b.msg["on"]


d = Desk()
check(not d.work(49), "not yet")
check(d.work(2), "due after 50 minutes")
check(d.b.msg == {"type": "break", "on": True, "minutes": 50, "text": breaks.DEFAULTS["text"], "snooze": 10},
      f"message: {d.b.msg}")
before = d.b.msg
d.work(3)
check(d.b.msg == before, "the reminder doesn't change while it's up")
check(not d.b.answer("snooze", CFG)["on"] and not d.work(9) and d.work(2), "back after the snooze")
check(d.b.msg["minutes"] >= 63, f"and it counts the whole time: {d.b.msg}")
check(not d.b.answer("done", CFG)["on"] and not d.work(49) and d.work(2), "Done starts over")
check(not d.leave(6), "walking away clears it")
check(not d.work(49) and d.work(2), "and starts over")
check(d.b.answer("bogus", CFG)["on"], "an unknown answer does nothing")

d = Desk()
d.work(40)
d.leave(4)
check(d.work(7), "a short pause doesn't count as a break")

d = Desk()
check(not d.work(70, busy=True), "waits for a call or focus session")
check(d.work(0.1), "then shows")

d = Desk()
d.work(45)
d.now += 3600       # the PC slept: no checks, and the key press that woke it is recent
check(not d.work(10), "sleeping counts as away")

check(not Desk({}).work(300), "off unless turned on")
d = Desk()
d.work(51)
d.cfg = {"breaks": {"enabled": False}}
check(not d.work(0.1), "turning it off takes the reminder down")
s = breaks.settings({"breaks": {"enabled": True, "every_minutes": 1, "away_minutes": "x", "text": ""}})
check(s == {**breaks.DEFAULTS, "enabled": True}, f"bad values -> defaults: {s}")
check(0 <= breaks.idle_seconds() < 50 * 24 * 3600, "idle time readable")


async def answered():
    c = app.Companion({"steam": {"enabled": False}, "internet": {"enabled": False}, "pages": {"enabled": []},
                       "display": {"pc_sleep": "none"}, **CFG})
    d = Desk()
    c.breaks, sent = d.b, []

    async def send(m):
        sent.append(m)

    c.send = send
    d.work(50.5)
    await c.refresh_breaks()
    await c.refresh_breaks()
    check([m["on"] for m in sent] == [True], f"sent once: {sent}")
    await c.handle(json.dumps({"type": "break_action", "action": "done"}))
    check([m["on"] for m in sent] == [True, False], f"answer confirmed: {sent}")


asyncio.run(answered())
print("\nPROBLEMS:" if problems else "\nOK", problems if problems else "")
sys.exit(1 if problems else 0)
