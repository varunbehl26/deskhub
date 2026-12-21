"""Start the companion when you sign in, hidden (no console window).

    uv run deskhub-install            # add the login shortcut
    uv run deskhub-install --remove   # take it away again

On Windows it puts a shortcut in your Startup folder that runs the companion with
pythonw, so no terminal window opens. On a Mac it adds a launch agent
(~/Library/LaunchAgents), which also starts the companion again if it stops.
Either way its log goes to ~/.deskhub/companion.log.
"""
import argparse
import os
import pathlib
import plistlib
import subprocess
import sys

from .appdirs import FROZEN, app_dir, default_config, hidden_python, tool_command

COMPANION_DIR = app_dir()
LINK_NAME = "Desk Hub companion.lnk"
MAC = sys.platform == "darwin"
AGENT_LABEL = "com.deskhub.companion"
LOG = pathlib.Path.home() / ".deskhub" / "companion.log"


def startup_dir() -> pathlib.Path:
    return pathlib.Path(os.environ.get("APPDATA", pathlib.Path.home() / "AppData/Roaming")) \
        / "Microsoft/Windows/Start Menu/Programs/Startup"


def link_path() -> pathlib.Path:
    if MAC:
        return pathlib.Path.home() / "Library" / "LaunchAgents" / f"{AGENT_LABEL}.plist"
    return startup_dir() / LINK_NAME


def mac_config(config: pathlib.Path | None) -> pathlib.Path:
    """The config the companion finds when started in its own folder, as a terminal start would."""
    if config:
        return config.resolve()
    here = COMPANION_DIR / "config.toml"
    return (here if here.is_file() else default_config()).resolve()


def agent_plist(config: pathlib.Path, python: str = sys.executable) -> dict:
    return {
        "Label": AGENT_LABEL,
        "ProgramArguments": [python, "-m", "deskhub", "--config", str(config)],
        "WorkingDirectory": str(COMPANION_DIR),
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},     # restart after a crash, not after a quit
        "ThrottleInterval": 10,
        "StandardOutPath": str(LOG),
        "StandardErrorPath": str(LOG),
        "ProcessType": "Interactive",               # media and volume need the user's session
    }


def _launchctl(*args) -> subprocess.CompletedProcess:
    return subprocess.run(["launchctl", *args], capture_output=True, text=True)


def install_mac(config: pathlib.Path | None = None) -> pathlib.Path:
    plist = link_path()
    plist.parent.mkdir(parents=True, exist_ok=True)
    LOG.parent.mkdir(parents=True, exist_ok=True)
    domain = f"gui/{os.getuid()}"
    _launchctl("bootout", domain, str(plist))       # an older copy, if any
    plist.write_bytes(plistlib.dumps(agent_plist(mac_config(config))))
    r = _launchctl("bootstrap", domain, str(plist))
    if r.returncode != 0:
        raise RuntimeError(f"launchctl bootstrap failed: {r.stderr.strip()}")
    return plist


def pythonw() -> pathlib.Path:
    """pythonw.exe next to the Python running this (the project's .venv under uv), or deskhub.exe."""
    return hidden_python()


def command(frozen: bool = FROZEN) -> str:
    """How to run this tool again: the release has no uv, only deskhub-cli.exe."""
    return tool_command("startup", frozen)


def installed() -> bool:
    return link_path().is_file()


def install(config: pathlib.Path | None = None) -> pathlib.Path:
    """Create (or refresh) the Startup shortcut. Returns its path."""
    if MAC:
        return install_mac(config)
    config = (config or default_config()).resolve()
    link = link_path()
    link.parent.mkdir(parents=True, exist_ok=True)
    # Paths travel in environment variables, so no quoting games in the script.
    env = {**os.environ, "DH_LINK": str(link), "DH_EXE": str(pythonw()),
           "DH_ARGS": ("" if FROZEN else "-m deskhub ") + f'--tray --config "{config}"', "DH_DIR": str(COMPANION_DIR)}
    script = ("$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:DH_LINK); "
              "$s.TargetPath = $env:DH_EXE; $s.Arguments = $env:DH_ARGS; "
              "$s.WorkingDirectory = $env:DH_DIR; $s.Description = 'Desk Hub companion'; "
              "$s.WindowStyle = 7; $s.Save()")
    subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
                   env=env, check=True, capture_output=True)
    return link


def remove() -> bool:
    """Delete the shortcut. Returns whether there was one."""
    link = link_path()
    if link.is_file():
        if MAC:
            _launchctl("bootout", f"gui/{os.getuid()}", str(link))
        link.unlink()
        return True
    return False


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--remove", action="store_true", help="stop starting with Windows")
    ap.add_argument("--config", help="config.toml to use (default: the companion's)")
    args = ap.parse_args()
    system = "your Mac" if MAC else "Windows"
    if args.remove:
        print(f"Removed: the companion no longer starts with {system}." if remove()
              else f"The companion wasn't set to start with {system}.")
        return
    if MAC:
        plist = install(pathlib.Path(args.config) if args.config else None)
        print(f"Done: the companion runs now and starts hidden when you log in ({plist}).\n"
              f"Its log is ~/.deskhub/companion.log. To undo: {command()} --remove")
        return
    if not pythonw().is_file():
        sys.exit(f"{pythonw()} is missing. Install Desk Hub again." if FROZEN else
                 f"pythonw.exe not found at {pythonw()}. Run `uv sync` in {COMPANION_DIR} first.")
    link = install(pathlib.Path(args.config) if args.config else None)
    print(f"Done: the companion starts hidden when you sign in ({link}).\n"
          f"Its log is ~/.deskhub/companion.log. To undo: {command()} --remove")


if __name__ == "__main__":
    main()
