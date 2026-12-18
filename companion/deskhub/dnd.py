"""Windows Do Not Disturb, turned on while something needs quiet (a call, a focus
session) and put back afterwards.

Windows has no public way to set it. This is the COM interface the Settings app
uses; if a Windows update ever removes it, the calls fail and are only logged.
Call it from the companion's audio thread, which has COM initialised.
"""
import ctypes
import logging
import pathlib
import sys
from ctypes import wintypes

from .audio_state import _method
from .mixer import _PTR, _create, _held

log = logging.getLogger(__name__)

CLSID_QuietHoursSettings = "{F53321FA-34F8-4B7F-B9A3-361877CB94CF}"
IID_IQuietHoursSettings = "{6BFF4732-81EC-4FFB-AE67-B6C1BC29631F}"
_GET_PROFILE, _PUT_PROFILE = 3, 4
OFF = "Microsoft.QuietHoursProfile.Unrestricted"
ON = "Microsoft.QuietHoursProfile.PriorityOnly"

MARKER = pathlib.Path.home() / ".deskhub" / "dnd_on"


def read_profile() -> str:
    with _held(_create(CLSID_QuietHoursSettings, IID_IQuietHoursSettings)) as q:
        p = ctypes.c_void_p()
        _method(q, _GET_PROFILE, _PTR)(q, ctypes.byref(p))
        try:
            return ctypes.wstring_at(p.value) if p.value else ""
        finally:
            ctypes.windll.ole32.CoTaskMemFree(p)


def write_profile(profile: str):
    with _held(_create(CLSID_QuietHoursSettings, IID_IQuietHoursSettings)) as q:
        _method(q, _PUT_PROFILE, wintypes.LPCWSTR)(q, profile)


class DoNotDisturb:
    """On while anyone holds it. Only undoes what it did: if it was already on, or
    the user changed it meanwhile, it is left alone."""

    def __init__(self, read=read_profile, write=write_profile, marker: pathlib.Path = MARKER):
        self._read, self._write, self._marker = read, write, marker
        self._holders: set[str] = set()
        self._warned = False

    def recover(self):
        """Turn it off again if the last companion ended while holding it."""
        if self._marker.exists():
            self._restore()

    def hold(self, who: str, on: bool):
        if on == (who in self._holders):
            return
        if on:
            # After a failure nobody holds it, so the next call tries again.
            if self._holders or self._engage():
                self._holders.add(who)
        else:
            self._holders.discard(who)
            if not self._holders:
                self._restore()

    def release_all(self):
        self._holders.clear()
        self._restore()

    def _engage(self) -> bool:
        if sys.platform != "win32":
            return True
        try:
            if self._read() != OFF:
                return True     # already on: the user's own choice
            self._marker.parent.mkdir(parents=True, exist_ok=True)
            self._marker.touch()    # first, so a crash right after can't leave it on
            self._write(ON)
            log.info("Do Not Disturb on")
            self._warned = False
            return True
        except OSError as e:
            self._marker.unlink(missing_ok=True)
            log.log(logging.DEBUG if self._warned else logging.WARNING, "couldn't turn on Do Not Disturb: %s", e)
            self._warned = True
            return False

    def _restore(self):
        if not self._marker.exists():
            return
        try:
            if self._read() == ON:
                self._write(OFF)
                log.info("Do Not Disturb off")
            self._marker.unlink(missing_ok=True)
        except OSError as e:
            log.warning("couldn't turn off Do Not Disturb: %s", e)
