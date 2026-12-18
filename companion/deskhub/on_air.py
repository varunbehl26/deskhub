"""Which apps are using the microphone or camera right now.

Windows keeps this for its own privacy indicator: one registry key per app and
device, whose LastUsedTimeStop is 0 while the app is using it. Only the app names
are read; nothing here opens the microphone or camera.
"""
import re
import sys

import psutil

from .mixer import app_name
from .text import ascii_fold, table

if sys.platform == "win32":
    import winreg

STORE = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore"
DEVICES = {"microphone": "mic", "webcam": "cam"}
STYLES = ("bar", "screen", "none")
START_POLLS = 2     # polls in a row before it counts: some apps only test the mic
FILETIME_EPOCH_S = 11_644_473_600
_PACKAGES = {"msteams": "Microsoft Teams", "microsoftteams": "Microsoft Teams",
             "microsoft.windowscamera": "Camera", "microsoft.windowssoundrecorder": "Sound Recorder",
             "microsoft.screensketch": "Snipping Tool"}


def style(cfg: dict) -> str:
    """[on_air] style = "bar" (a red bar, the default), "screen" (the whole screen) or "none"."""
    s = str(table(cfg, "on_air").get("style", "bar")).strip().lower()
    return s if s in STYLES else "bar"


def package_name(family: str) -> str:
    """"Microsoft.WindowsCamera_8wekyb3d8bbwe" -> "Camera"."""
    base = family.split("_")[0]
    known = _PACKAGES.get(base.lower())
    return known or ascii_fold(re.sub(r"(?<=[a-z])(?=[A-Z])", " ", base.split(".")[-1]), 31) or "App"


def _subkeys(root, path: str):
    """(name, start, stop) for each key under path that has usage times."""
    try:
        with winreg.OpenKey(root, path) as key:
            for i in range(winreg.QueryInfoKey(key)[0]):
                name = winreg.EnumKey(key, i)
                try:
                    with winreg.OpenKey(key, name) as sub:
                        yield name, winreg.QueryValueEx(sub, "LastUsedTimeStart")[0], \
                            winreg.QueryValueEx(sub, "LastUsedTimeStop")[0]
                except OSError:
                    continue    # "NonPackaged" itself, or an app that never used it
    except OSError:
        return


def read_store() -> list[tuple[str, str, bool, int, int]]:
    """(device, key name, is a desktop program, start, stop) for every app Windows lists."""
    if sys.platform != "win32":
        return []
    out = []
    for device in DEVICES:
        path = f"{STORE}\\{device}"
        out += [(device, n, False, a, b) for n, a, b in _subkeys(winreg.HKEY_CURRENT_USER, path)]
        out += [(device, n, True, a, b) for n, a, b in _subkeys(winreg.HKEY_CURRENT_USER, path + r"\NonPackaged")]
    return out


def package_family(path: str) -> str:
    """The Store app a program belongs to, from its folder:
    "...\\WindowsApps\\MSTeams_24.1.0.0_x64__8wekyb3d8bbwe\\ms-teams.exe" -> "msteams_8wekyb3d8bbwe"."""
    for part in path.lower().split("\\"):
        m = re.fullmatch(r"([^_]+)_(?:.*_)?([a-z0-9]{13})", part)
        if m:
            return f"{m[1]}_{m[2]}"
    return ""


def running_programs() -> set[str]:
    """File names of the running programs, and the families of the Store apps among them."""
    out = set()
    for p in psutil.process_iter(["name", "exe"]):
        out |= {(p.info["name"] or "").lower(), package_family(p.info["exe"] or "")}
    return out


def in_use(entries, ignore=(), boot: float = 0, running=running_programs) -> list[dict]:
    """Apps using a device now, the most recent first: {"app", "mic", "cam"}.
    An app that crashed, or was open when the PC lost power, never gets its stop time,
    so entries from before this boot and apps that aren't running don't count."""
    since = (boot + FILETIME_EPOCH_S) * 10_000_000
    skip = {re.sub(r"\.exe$", "", str(x).strip().lower()) for x in ignore}
    alive = None
    apps: dict[str, dict] = {}
    for device, key, desktop, start, stop in sorted(entries, key=lambda e: -e[3]):
        if stop or not start or start < since:
            continue
        path = key.replace("#", "\\")
        exe = path.rsplit("\\", 1)[-1].lower()
        alive = running() if alive is None else alive
        if (exe if desktop else key.lower()) not in alive:
            continue
        if desktop:
            name, short = app_name(path), re.sub(r"\.exe$", "", exe)
        else:
            name = short = package_name(key)
        if short.lower() in skip or name.lower() in skip:
            continue
        apps.setdefault(name, {"app": name, "mic": False, "cam": False})[DEVICES[device]] = True
    return list(apps.values())


class OnAir:
    def __init__(self, read=read_store, boot: float | None = None, running=running_programs):
        self._read, self._running = read, running
        self._boot = psutil.boot_time() if boot is None else boot
        self._seen = 0
        self.live = False

    def poll(self, cfg: dict) -> dict:
        """The "on_air" message for the board."""
        ignore = table(cfg, "on_air").get("ignore") or []
        apps = in_use(self._read(), ignore if isinstance(ignore, list) else [ignore], self._boot, self._running)
        self._seen = self._seen + 1 if apps else 0
        self.live = self._seen >= START_POLLS or (self.live and bool(apps))
        msg = {"type": "on_air", "on": self.live and style(cfg) != "none", "style": style(cfg)}
        if msg["on"]:
            names = [a["app"] for a in apps]
            msg["app"] = ", ".join(names[:2]) + (f" +{len(names) - 2}" if len(names) > 2 else "")
            msg["mic"] = any(a["mic"] for a in apps)
            msg["cam"] = any(a["cam"] for a in apps)
        return msg
