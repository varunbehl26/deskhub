"""The macOS helpers read osascript and ioreg replies right, without a Mac.

    uv run python tests/test_macos.py
"""
import sys

from deskhub import macos

problems = []


def check(cond, msg):
    if not cond:
        problems.append(msg)


SEP = macos.SEP

# Volume settings, with a muted output and a locale that writes "62".
s = macos.parse_volume_settings("output volume:62, input volume:50, alert volume:100, output muted:true")
check(s == {"output volume": "62", "input volume": "50", "alert volume": "100", "output muted": "true"}, f"volume {s}")
check(macos.parse_volume_settings("output volume:missing value, output muted:missing value")["output volume"]
      == "missing value", "digital output")

# Numbers in either decimal style.
check(macos.number("95,3") == 95.3 and macos.number("95.3") == 95.3 and macos.number("x", 7) == 7, "numbers")

# Spotify: duration in milliseconds, artwork as a URL.
sp = macos.parse_player("Spotify", SEP.join(["playing", "Midnight City", "M83", "Hurry Up", "95,25", "243000",
                                             "https://i.scdn.co/image/abc"]))
check(sp and sp["playing"] and sp["dur"] == 243 and sp["pos"] == 95.25 and sp["art_url"].startswith("https://"),
      f"spotify {sp}")
# Music: duration in seconds, no artwork URL.
mu = macos.parse_player("Music", SEP.join(["paused", "Song", "Artist", "Album", "12.5", "200.4", ""]))
check(mu and not mu["playing"] and mu["dur"] == 200.4 and mu["art_url"] == "", f"music {mu}")
check(macos.parse_player("Music", "stopped") is None, "stopped")
check(macos.parse_player("Music", "") is None, "no reply")

# The script never starts the app: it only asks players that are already running.
check('tell application "Spotify"' in macos.player_script("Spotify"), "spotify script")
check("artwork url" not in macos.player_script("Music"), "music script has no artwork url")

# ioreg readings.
check(macos.idle_seconds('  | |   "HIDIdleTime" = 2500000000\n') == 2.5, "idle seconds")
check(macos.idle_seconds("") == 0, "idle without ioreg")
check(macos.gpu_load('"PerformanceStatistics" = {"Device Utilization %"=37,"Renderer Utilization %"=30}') == 37,
      "gpu load")
check(macos.gpu_load("") is None, "no gpu")

# Microphone mute: input volume to 0, then back to where it was.
calls = []
state = {"input": 60}


def fake_osascript(script, timeout=4):
    calls.append(script)
    if script == "get volume settings":
        return f"output volume:50, input volume:{state['input']}, alert volume:100, output muted:false"
    if script.startswith("set volume input volume "):
        state["input"] = int(script.rsplit(" ", 1)[1])
    return ""


macos.osascript = fake_osascript
check(macos.toggle_mic() is True and state["input"] == 0, f"mute mic: {state}")
check(macos.mic_muted() is True, "mic reads muted")
check(macos.toggle_mic() is False and state["input"] == 60, f"unmute mic back to 60: {state}")

# The volume message without SwitchAudioSource: the Mac's own volume, no apps.
macos.run = lambda args, timeout=4: ""
msg = macos.volume_message()
check(msg["found"] and msg["vol"] == 50 and msg["apps"] == [] and msg["devices"] == [], f"volume message {msg}")

print("PROBLEMS:" if problems else "OK", problems if problems else "")
sys.exit(1 if problems else 0)
