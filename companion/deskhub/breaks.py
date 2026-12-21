"""Break reminders: a nudge after a set time at the PC without a pause.

Time at the PC is judged from keyboard and mouse activity. Being away long enough
counts as a break and starts the clock over, whether or not a reminder was up.
"""
import ctypes
import sys
import time

from .text import ascii_fold, table

DEFAULTS = {"enabled": False, "every_minutes": 50, "away_minutes": 5, "snooze_minutes": 10,
            "text": "Stand up, stretch and drink some water"}
LIMITS = {"every_minutes": (5, 480), "away_minutes": (1, 60), "snooze_minutes": (1, 60)}


class _LastInput(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint), ("time", ctypes.c_uint)]


def idle_seconds() -> float:
    """Seconds since the last key press or mouse movement."""
    if sys.platform == "darwin":
        from . import macos

        return macos.idle_seconds()
    if sys.platform != "win32":
        return 0
    info = _LastInput(ctypes.sizeof(_LastInput), 0)
    if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(info)):
        return 0
    now = ctypes.windll.kernel32.GetTickCount() & 0xFFFFFFFF
    return ((now - info.time) & 0xFFFFFFFF) / 1000   # both wrap after 49 days


def settings(cfg: dict) -> dict:
    """[breaks] with defaults for anything missing or out of range."""
    raw = table(cfg, "breaks")
    out = {**DEFAULTS, "enabled": bool(raw.get("enabled", False)),
           "text": ascii_fold(str(raw.get("text") or DEFAULTS["text"]), 90)}
    for key, (lo, hi) in LIMITS.items():
        v = raw.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi:
            out[key] = v
    return out


class Breaks:
    def __init__(self, idle=idle_seconds, clock=time.monotonic):
        self._idle, self._clock = idle, clock
        self._since = None          # start of this stretch at the PC, None while away
        self._snoozed_until = 0.0
        self._last_tick = None
        self.msg = {"type": "break", "on": False}

    def poll(self, cfg: dict, busy: bool = False) -> dict:
        """The "break" message for the board. busy: a call or a focus session, which a
        reminder waits for."""
        s, now = settings(cfg), self._clock()
        away = s["away_minutes"] * 60
        slept = self._last_tick is not None and now - self._last_tick >= away
        self._last_tick = now
        if not s["enabled"] or slept or self._idle() >= away:
            self._since, self._snoozed_until = None, 0.0
            return self._hide()
        if self._since is None:
            self._since = now
        worked = now - self._since
        if self.msg["on"]:
            return self.msg         # stays as it was sent until it's answered
        if worked >= s["every_minutes"] * 60 and now >= self._snoozed_until and not busy:
            self.msg = {"type": "break", "on": True, "minutes": int(worked // 60), "text": s["text"],
                        "snooze": int(s["snooze_minutes"])}
        return self.msg

    def answer(self, action: str, cfg: dict) -> dict:
        """Done or Snooze, tapped on the board."""
        now = self._clock()
        if action == "done":
            self._since, self._snoozed_until = now, 0.0
        elif action == "snooze":
            self._snoozed_until = now + settings(cfg)["snooze_minutes"] * 60
        else:
            return self.msg
        return self._hide()

    def _hide(self) -> dict:
        self.msg = {"type": "break", "on": False}
        return self.msg
