"""Pomodoro lengths for the board's Timer page. The board runs the sessions itself and
keeps the lengths, so it works without the PC."""
from .text import table

# name: (smallest, largest, default), in minutes except "every"; the board checks the same ranges.
LIMITS = {"focus": (1, 180, 25), "break": (1, 60, 5), "long_break": (1, 120, 15), "every": (2, 8, 4)}


def length(cfg: dict, name: str) -> int:
    lo, hi, default = LIMITS[name]
    v = table(cfg, "pomodoro").get(name, default)
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi else default


def message(cfg: dict) -> dict:
    return {"type": "pomodoro", **{name: length(cfg, name) for name in LIMITS}}


def quiet(cfg: dict) -> bool:
    """[pomodoro] do_not_disturb: Windows notifications off during focus sessions (default on)."""
    return bool(table(cfg, "pomodoro").get("do_not_disturb", True))
