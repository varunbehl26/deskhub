"""macOS versions of the companion's Windows-only parts: now playing, volume, the
microphone, idle time, CPU and GPU names and load, locking the screen and opening
things. Everything goes through tools every Mac has (osascript, ioreg, sysctl,
pmset, open), so nothing extra is installed.

The first time the companion asks Spotify or Music what's playing, macOS asks
whether Terminal (or Python) may control it. Say OK, or now playing stays empty.
"""
import logging
import re
import subprocess
import sys
import tempfile
import zlib

import psutil

from .text import ascii_fold

log = logging.getLogger(__name__)

IS_MAC = sys.platform == "darwin"
SEP = "\x1f"    # between fields in AppleScript replies


def run(args: list[str], timeout: float = 4) -> str:
    """A command's output, or "" when it fails or isn't there."""
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as e:
        log.debug("%s failed: %s", args[0], e)
        return ""
    if r.returncode != 0:
        log.debug("%s: %s", args[0], r.stderr.strip()[:200])
        return ""
    return r.stdout.strip()


def osascript(script: str, timeout: float = 4) -> str:
    return run(["osascript", "-e", script], timeout)


def number(text: str, default: float = 0.0) -> float:
    """AppleScript writes numbers in the Mac's locale: "95,3" as well as "95.3"."""
    try:
        return float(str(text).strip().replace(",", "."))
    except ValueError:
        return default


# ---- CPU, GPU, idle time --------------------------------------------------------

def cpu_name() -> str:
    return run(["sysctl", "-n", "machdep.cpu.brand_string"]) or "Mac"


def gpu_name() -> str:
    """Apple silicon names its GPU after the chip ("Apple M2 Pro")."""
    out = run(["ioreg", "-r", "-d", "1", "-c", "IOAccelerator"])
    m = re.search(r'"model"\s*=\s*"([^"]+)"', out)
    return m.group(1) if m else ""


def gpu_load(ioreg_text: str | None = None) -> int | None:
    """The GPU's busy percentage from IOAccelerator's statistics (no admin rights needed)."""
    out = ioreg_text if ioreg_text is not None else run(["ioreg", "-r", "-d", "1", "-c", "IOAccelerator"])
    m = re.search(r'"Device Utilization %"\s*=\s*(\d+)', out)
    return int(m.group(1)) if m else None


def idle_seconds(ioreg_text: str | None = None) -> float:
    """Seconds since the last key press or mouse movement."""
    out = ioreg_text if ioreg_text is not None else run(["ioreg", "-c", "IOHIDSystem", "-d", "4"])
    m = re.search(r'"HIDIdleTime"\s*=\s*(\d+)', out)
    return int(m.group(1)) / 1e9 if m else 0.0


# ---- volume and microphone -------------------------------------------------------

def parse_volume_settings(text: str) -> dict:
    """"output volume:62, input volume:50, alert volume:100, output muted:false"."""
    out = {}
    for part in text.split(","):
        if ":" not in part:
            continue
        k, v = (s.strip() for s in part.split(":", 1))
        out[k] = v
    return out


def volume_settings() -> dict:
    return parse_volume_settings(osascript("get volume settings"))


def set_output_volume(percent: int):
    osascript(f"set volume output volume {max(0, min(100, int(percent)))}")


def set_output_muted(muted: bool):
    osascript(f"set volume output muted {'true' if muted else 'false'}")


def step_volume(delta: int):
    s = volume_settings()
    if s.get("output volume", "missing value") == "missing value":
        return
    set_output_volume(int(number(s["output volume"])) + delta)


_mic_before = 75    # the input volume to go back to when unmuting


def mic_muted() -> bool | None:
    s = volume_settings()
    v = s.get("input volume")
    if v is None or v == "missing value":
        return None
    return number(v) == 0


def toggle_mic() -> bool | None:
    """macOS has no microphone mute switch, so muting sets the input volume to 0."""
    global _mic_before
    s = volume_settings()
    v = s.get("input volume")
    if v is None or v == "missing value":
        return None
    now = int(number(v))
    if now > 0:
        _mic_before = now
        osascript("set volume input volume 0")
        return True
    osascript(f"set volume input volume {_mic_before or 75}")
    return False


def outputs() -> list[dict]:
    """Sound outputs, if SwitchAudioSource is installed (brew install switchaudio-osx)."""
    names = run(["SwitchAudioSource", "-a", "-t", "output"]).splitlines()
    if not names:
        return []
    current = run(["SwitchAudioSource", "-c", "-t", "output"])
    return [{"id": zlib.crc32(n.encode()) & 0x7FFFFFFF or 1, "name": ascii_fold(n, 47), "full": n, "on": n == current}
            for n in names if n.strip()]


def set_output(device_id: int):
    for d in outputs():
        if d["id"] == device_id:
            run(["SwitchAudioSource", "-t", "output", "-s", d["full"]])
            return


def volume_message() -> dict:
    """The "volume" message: the Mac's own volume; macOS has no per-app volume."""
    s = volume_settings()
    if s.get("output volume") in (None, "missing value"):     # e.g. a digital output
        return {"type": "volume", "found": False, "vol": 0, "mute": False, "apps": [], "devices": []}
    return {"type": "volume", "found": True, "vol": int(number(s["output volume"])),
            "mute": s.get("output muted") == "true", "apps": [],
            "devices": [{k: d[k] for k in ("id", "name", "on")} for d in outputs()]}


def volume_command(cmd: str, target: int, value: int):
    if cmd == "set" and target == 0:
        set_output_volume(value)
    elif cmd == "mute" and target == 0:
        set_output_muted(bool(value))
    elif cmd == "device":
        set_output(target)


# ---- now playing -------------------------------------------------------------------

# Players asked in this order; only ones already running are asked, so AppleScript
# never starts an app or asks where it is.
PLAYERS = {
    "Spotify": {"process": "Spotify", "duration_ms": True, "art": "artwork url of t"},
    "Music": {"process": "Music", "duration_ms": False, "art": None},
}


def running_players() -> list[str]:
    names = set()
    for p in psutil.process_iter(["name"]):
        try:
            names.add(p.info["name"])
        except (psutil.Error, KeyError):
            pass
    return [app for app, spec in PLAYERS.items() if spec["process"] in names]


def player_script(app: str) -> str:
    spec = PLAYERS[app]
    art = f' & sep & ({spec["art"]})' if spec["art"] else ' & sep & ""'
    return f'''set sep to (ASCII character 31)
tell application "{app}"
  set st to (player state as string)
  if st is "stopped" then return st
  set t to current track
  return st & sep & (name of t) & sep & (artist of t) & sep & (album of t) & sep & (player position as string) & sep & ((duration of t) as string){art}
end tell'''


def parse_player(app: str, text: str) -> dict | None:
    parts = text.split(SEP)
    if not text or parts[0] not in ("playing", "paused") or len(parts) < 7:
        return None
    dur = number(parts[5])
    if PLAYERS[app]["duration_ms"]:
        dur /= 1000
    return {"app": app, "playing": parts[0] == "playing", "title": parts[1], "artist": parts[2],
            "album": parts[3], "pos": number(parts[4]), "dur": dur, "art_url": parts[6]}


def now_playing() -> dict | None:
    """What Spotify or Music is playing (a playing one before a paused one), or None."""
    found = []
    for app in running_players():
        info = parse_player(app, osascript(player_script(app)))
        if info:
            found.append(info)
    found.sort(key=lambda i: not i["playing"])
    return found[0] if found else None


def music_artwork() -> bytes | None:
    """The cover of Music's current track, through a temporary file."""
    with tempfile.NamedTemporaryFile(suffix=".img", delete=True) as f:
        path = f.name.replace('"', "")
        ok = osascript(f'''tell application "Music"
  if (count of artworks of current track) is 0 then return "none"
  set d to raw data of artwork 1 of current track
end tell
set f to open for access (POSIX file "{path}") with write permission
set eof f to 0
write d to f
close access f
return "ok"''', timeout=6)
        if ok != "ok":
            return None
        data = open(path, "rb").read()
    return data or None


def player_command(app: str, cmd: str, value: int = 0):
    verbs = {"toggle": "playpause", "next": "next track", "prev": "previous track"}
    if cmd in verbs:
        osascript(f'tell application "{app}" to {verbs[cmd]}')
    elif cmd == "seek":
        osascript(f'tell application "{app}" to set player position to {int(value)}')


# ---- locking, opening --------------------------------------------------------------

def lock_screen():
    """Sleeps the display, which locks the Mac when it asks for the password at once
    (System Settings > Lock Screen)."""
    run(["pmset", "displaysleepnow"])


def open_target(target: str):
    subprocess.Popen(["open", target])
