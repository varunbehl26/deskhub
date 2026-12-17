"""On air light: which apps count as using the microphone or camera, and Do Not
Disturb being put back as it was. Reads (never changes) the real state on Windows.

    uv run python tests/test_on_air.py
"""
import pathlib
import sys
import tempfile

from deskhub import dnd, on_air

problems = []


def check(cond, msg):
    if not cond:
        problems.append(msg)


BOOT = 1_700_000_000
NOW = (BOOT + 100 + on_air.FILETIME_EPOCH_S) * 10_000_000
OLD = (BOOT - 100 + on_air.FILETIME_EPOCH_S) * 10_000_000
DISCORD = "C:#Apps#Discord.exe"


def use(entries, ignore=(), running=("discord.exe", "obs64.exe", "zoom.exe", "msteams_8wekyb3d8bbwe")):
    return on_air.in_use(entries, ignore, BOOT, lambda: set(running))


# ---- who is using what ---------------------------------------------------------
check(use([("microphone", DISCORD, True, NOW, NOW + 5)]) == [], "a stop time means it's done")
check(use([("microphone", DISCORD, True, NOW, 0)]) == [{"app": "Discord", "mic": True, "cam": False}], "in use")
check(use([("microphone", DISCORD, True, OLD, 0)]) == [], "left over from before this boot")
check(use([("microphone", DISCORD, True, NOW, 0)], running=()) == [], "left over from a crash")
check(use([("microphone", DISCORD, True, NOW, 0), ("webcam", DISCORD, True, NOW, 0)])
      == [{"app": "Discord", "mic": True, "cam": True}], "one entry for both devices")
for name in ("discord", "Discord.exe", " DISCORD "):
    check(use([("microphone", DISCORD, True, NOW, 0)], [name]) == [], f"ignore = [{name!r}]")
got = use([("microphone", DISCORD, True, NOW, 0), ("webcam", "MSTeams_8wekyb3d8bbwe", False, NOW + 9, 0)])
check([a["app"] for a in got] == ["Microsoft Teams", "Discord"], f"most recent first: {got}")
check(use([("webcam", "MSTeams_8wekyb3d8bbwe", False, NOW, 0)], running=("discord.exe",)) == [], "a Store app that crashed")
check(on_air.package_family(r"C:\Program Files\WindowsApps\MSTeams_24.1.0.0_x64__8wekyb3d8bbwe\ms-teams.exe")
      == "msteams_8wekyb3d8bbwe", "family from a Store app's folder")
check(on_air.package_family(r"C:\Apps\Discord.exe") == "", "no family for a desktop program")
check(on_air.style({"on_air": "bar"}) == "bar", "on_air isn't a table")
check(on_air.package_name("Contoso.VoiceNotes_abc") == "Voice Notes", "unknown store app gets a readable name")

# ---- the message ---------------------------------------------------------------
store = []
o = on_air.OnAir(read=lambda: store, boot=BOOT, running=lambda: {"discord.exe", "obs64.exe", "zoom.exe"})
check(o.poll({}) == {"type": "on_air", "on": False, "style": "bar"}, "quiet")
store = [("microphone", DISCORD, True, NOW, 0)]
check(o.poll({})["on"] is False, "one sighting isn't enough")
check(o.poll({}) == {"type": "on_air", "on": True, "style": "bar", "app": "Discord", "mic": True, "cam": False}, "on")
store += [("microphone", "C:#obs64.exe", True, NOW - 1, 0), ("webcam", "C:#Zoom.exe", True, NOW - 2, 0)]
m = o.poll({"on_air": {"style": "screen"}})
check(m["app"] == "Discord, obs64 +1" and m["cam"] and m["style"] == "screen", f"several apps: {m}")
m = o.poll({"on_air": {"style": "none"}})
check(m["on"] is False and o.live, "no light, but still a call for Do Not Disturb")
store = []
check(o.poll({})["on"] is False and not o.live, "off as soon as it ends")
check(on_air.style({"on_air": {"style": "disco"}}) == "bar", "unknown style -> bar")

# ---- Do Not Disturb ------------------------------------------------------------
marker = pathlib.Path(tempfile.mkdtemp()) / "x" / "dnd_on"
state = {"p": dnd.OFF}


def make():
    return dnd.DoNotDisturb(lambda: state["p"], lambda p: state.update(p=p), marker)


if sys.platform == "win32":
    d = make()
    d.hold("call", True)
    d.hold("focus", True)
    check(state["p"] == dnd.ON and marker.exists(), "held")
    d.hold("call", False)
    check(state["p"] == dnd.ON, "still held by the other")
    d.hold("focus", False)
    check(state["p"] == dnd.OFF and not marker.exists(), "put back")

    state["p"] = dnd.ON
    d.hold("call", True)
    d.hold("call", False)
    check(state["p"] == dnd.ON, "the user's own Do Not Disturb is left on")

    state["p"] = dnd.OFF
    d.hold("call", True)
    state["p"] = "Microsoft.QuietHoursProfile.AlarmsOnly"
    d.hold("call", False)
    check(state["p"].endswith("AlarmsOnly") and not marker.exists(), "a change made meanwhile wins")

    state["p"] = dnd.OFF
    make().hold("call", True)       # ...and the companion is killed here
    make().recover()
    check(state["p"] == dnd.OFF and not marker.exists(), "the next start cleans up")
    state["p"] = dnd.ON
    make().recover()
    check(state["p"] == dnd.ON, "nothing to clean up without the marker")

    def fails(p):
        raise OSError("busy")

    state["p"] = dnd.OFF
    d = make()
    write, d._write = d._write, fails
    d.hold("call", True)
    check(not marker.exists(), "no marker after a failure")
    d._write = write
    d.hold("call", True)
    check(state["p"] == dnd.ON, "tried again on the next check")
    d.release_all()

    check(isinstance(on_air.OnAir().poll({}), dict), "real store readable")

print("\nPROBLEMS:" if problems else "\nOK", problems if problems else "")
sys.exit(1 if problems else 0)
