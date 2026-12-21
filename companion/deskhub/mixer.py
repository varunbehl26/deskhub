"""Volume mixer: the default output's volume, each app making sound, and which
output device Windows plays through.

Built on audio_state's ctypes calls into Core Audio. Everything here runs on the
companion's audio thread, which has COM initialised.

The board gets small numeric ids (a checksum of the program or device) instead of
names and paths, so nothing it echoes back needs escaping.
"""
import contextlib
import ctypes
import logging
import os
import re
import sys
import zlib
from ctypes import wintypes

import psutil

from .audio_state import (_DEVICE_ACTIVATE, _ENUM_GET_DEFAULT, _VOL_GET_MUTE, _VOL_SET_MUTE, CLSCTX_ALL,
                          CLSID_MMDeviceEnumerator, E_CONSOLE, E_RENDER, GUID, IID_IAudioEndpointVolume,
                          IID_IMMDeviceEnumerator, _method, _release)
from .text import ascii_fold

log = logging.getLogger(__name__)

MAX_APPS = 8        # HUB_MIX_APPS in the firmware
MAX_DEVICES = 6     # HUB_MIX_DEVICES
MASTER = 0          # the id the board uses for the output's own volume
SYSTEM_SOUNDS = "system sounds"

DEVICE_STATE_ACTIVE = 1
SESSION_ACTIVE, SESSION_EXPIRED = 1, 2
STGM_READ = 0
VT_LPWSTR = 31

IID_IAudioSessionManager2 = "{77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F}"
IID_IAudioSessionControl2 = "{BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D}"
IID_ISimpleAudioVolume = "{87CE5498-68D6-44E5-9215-6DA47EF883D8}"
# Not in the Windows SDK. The Sound settings page uses it, as do the other tools
# that switch the default device; its layout hasn't changed since Windows 7.
CLSID_PolicyConfig = "{870AF99C-171D-4F9E-AF0D-E63DF40C2BC9}"
IID_IPolicyConfig = "{F8679F50-850A-41CF-9C72-430F290290C8}"
FMT_DEVICE = "{A45C254E-DF1C-4EFD-8020-67D146A850E0}"
PID_DEVICE_DESC, PID_FRIENDLY_NAME = 2, 14   # "Headphones", "Headphones (USB Audio)"

# vtable slots (IUnknown takes 0-2)
_QUERY_INTERFACE = 0
_ENUM_ENDPOINTS = 3             # IMMDeviceEnumerator
_COLL_COUNT, _COLL_ITEM = 3, 4  # IMMDeviceCollection
_DEVICE_STORE, _DEVICE_ID = 4, 5   # IMMDevice::OpenPropertyStore, GetId
_STORE_GET = 5                  # IPropertyStore::GetValue
_VOL_SET_LEVEL, _VOL_GET_LEVEL = 7, 9   # IAudioEndpointVolume, scalar 0-1
_MGR_SESSIONS = 5               # IAudioSessionManager2::GetSessionEnumerator
_SESS_COUNT, _SESS_ITEM = 3, 4  # IAudioSessionEnumerator
_CTL_STATE, _CTL_PID = 3, 14    # IAudioSessionControl2
_SIMPLE_SET, _SIMPLE_GET, _SIMPLE_SET_MUTE, _SIMPLE_GET_MUTE = 3, 4, 5, 6   # ISimpleAudioVolume
_POLICY_SET_DEFAULT = 13        # IPolicyConfig::SetDefaultEndpoint

_PTR = ctypes.POINTER(ctypes.c_void_p)


class _PropertyKey(ctypes.Structure):
    _fields_ = [("fmtid", GUID), ("pid", wintypes.DWORD)]


class _PropVariant(ctypes.Structure):
    _fields_ = [("vt", ctypes.c_ushort), ("reserved", ctypes.c_ushort * 3),
                ("value", ctypes.c_void_p), ("pad", ctypes.c_void_p)]


# ---- Core Audio --------------------------------------------------------------

@contextlib.contextmanager
def _held(obj: ctypes.c_void_p):
    try:
        yield obj
    finally:
        _release(obj)


def _create(clsid: str, iid: str) -> ctypes.c_void_p:
    obj = ctypes.c_void_p()
    hr = ctypes.windll.ole32.CoCreateInstance(ctypes.byref(GUID(clsid)), None, CLSCTX_ALL,
                                              ctypes.byref(GUID(iid)), ctypes.byref(obj))
    if hr < 0 or not obj:
        raise OSError(f"CoCreateInstance failed: {hr & 0xFFFFFFFF:#x}")
    return obj


def _out(obj, slot: int, *args, types=()) -> ctypes.c_void_p:
    """Call a method whose last parameter returns an interface."""
    res = ctypes.c_void_p()
    _method(obj, slot, *types, _PTR)(obj, *args, ctypes.byref(res))
    return res


def _query(obj, iid: str) -> ctypes.c_void_p:
    return _out(obj, _QUERY_INTERFACE, ctypes.byref(GUID(iid)), types=(ctypes.POINTER(GUID),))


def _activate(dev, iid: str) -> ctypes.c_void_p:
    return _out(dev, _DEVICE_ACTIVATE, ctypes.byref(GUID(iid)), CLSCTX_ALL, None,
                types=(ctypes.POINTER(GUID), wintypes.DWORD, ctypes.c_void_p))


def _number(obj, slot: int, ctype):
    v = ctype()
    _method(obj, slot, ctypes.POINTER(ctype))(obj, ctypes.byref(v))
    return v.value


def _items(coll, count_slot: int, item_slot: int):
    """Each item of a COM collection, released once the loop moves on."""
    for i in range(_number(coll, count_slot, ctypes.c_uint)):
        with _held(_out(coll, item_slot, i, types=(ctypes.c_uint,))) as item:
            yield item


def _device_id(dev) -> str:
    p = ctypes.c_void_p()
    _method(dev, _DEVICE_ID, _PTR)(dev, ctypes.byref(p))
    try:
        return ctypes.wstring_at(p.value)
    finally:
        ctypes.windll.ole32.CoTaskMemFree(p)


def _device_name(dev, pid: int) -> str:
    with _held(_out(dev, _DEVICE_STORE, STGM_READ, types=(wintypes.DWORD,))) as store:
        key, var = _PropertyKey(GUID(FMT_DEVICE), pid), _PropVariant()
        _method(store, _STORE_GET, ctypes.POINTER(_PropertyKey), ctypes.POINTER(_PropVariant))(
            store, ctypes.byref(key), ctypes.byref(var))
        try:
            return ctypes.wstring_at(var.value) if var.vt == VT_LPWSTR and var.value else ""
        finally:
            ctypes.windll.ole32.PropVariantClear(ctypes.byref(var))


def _outputs(enum):
    """Each output device that is plugged in and enabled."""
    with _held(_out(enum, _ENUM_ENDPOINTS, E_RENDER, DEVICE_STATE_ACTIVE,
                    types=(ctypes.c_int, wintypes.DWORD))) as coll:
        yield from _items(coll, _COLL_COUNT, _COLL_ITEM)


def _sessions(dev):
    """(control, volume, program path) for each live audio session on a device."""
    with _held(_activate(dev, IID_IAudioSessionManager2)) as mgr, _held(_out(mgr, _MGR_SESSIONS)) as sessions:
        for item in _items(sessions, _SESS_COUNT, _SESS_ITEM):
            with _held(_query(item, IID_IAudioSessionControl2)) as ctl:
                if _number(ctl, _CTL_STATE, ctypes.c_int) == SESSION_EXPIRED:
                    continue
                path = _program(_number(ctl, _CTL_PID, wintypes.DWORD))
                if path:
                    with _held(_query(ctl, IID_ISimpleAudioVolume)) as vol:
                        yield ctl, vol, path


def _enumerator():
    return _held(_create(CLSID_MMDeviceEnumerator, IID_IMMDeviceEnumerator))


# ---- names -------------------------------------------------------------------

def _program(pid: int) -> str | None:
    """The session's program, or None once it has exited. Process 0 is Windows' own sounds."""
    if pid == 0:
        return SYSTEM_SOUNDS
    try:
        p = psutil.Process(pid)
        try:
            return p.exe() or p.name()
        except psutil.AccessDenied:
            return p.name()
    except psutil.Error:
        return None


def _description(path: str) -> str:
    """The program's name from its version information ("Google Chrome"), or ""."""
    ver = ctypes.windll.version
    size = ver.GetFileVersionInfoSizeW(path, None)
    if not size:
        return ""
    data = ctypes.create_string_buffer(size)
    if not ver.GetFileVersionInfoW(path, 0, size, data):
        return ""
    p, n = ctypes.c_void_p(), wintypes.UINT()
    if not ver.VerQueryValueW(data, "\\VarFileInfo\\Translation", ctypes.byref(p), ctypes.byref(n)) or n.value < 4:
        return ""
    lang, codepage = ctypes.cast(p, ctypes.POINTER(ctypes.c_ushort))[:2]
    key = f"\\StringFileInfo\\{lang:04x}{codepage:04x}\\FileDescription"
    if not ver.VerQueryValueW(data, key, ctypes.byref(p), ctypes.byref(n)) or not n.value:
        return ""
    return ctypes.wstring_at(p.value)


_names: dict[str, str] = {}


def app_name(path: str) -> str:
    if path not in _names:
        if path == SYSTEM_SOUNDS:
            name = "System sounds"
        else:
            stem = os.path.splitext(os.path.basename(path))[0]
            name = ascii_fold(_description(path), 31) or ascii_fold(stem, 31) or "App"
        _names[path] = name
    return _names[path]


def short_id(text: str) -> int:
    """A stable, non-zero id that fits the board's 32-bit integers."""
    return (zlib.crc32(text.lower().encode()) & 0x7FFFFFFF) or 1


def app_id(path: str) -> int:
    """One id per program name, so an app's update to a new folder keeps its row."""
    return short_id(os.path.basename(path))


# ---- what the board shows ----------------------------------------------------

def merge_sessions(sessions: list[dict]) -> list[dict]:
    """One row per app: programs often have several sessions (browser tabs, or the
    same app on two devices). Loudest volume wins, and an app is muted only when all
    of it is. Apps playing now come first, then by name."""
    apps: dict[int, dict] = {}
    for s in sessions:
        a = apps.setdefault(s["id"], {**s})
        a["vol"] = max(a["vol"], s["vol"])
        a["mute"] = a["mute"] and s["mute"]
        a["active"] = a["active"] or s["active"]
    return sorted(apps.values(), key=lambda a: (not a["active"], a["name"].lower()))[:MAX_APPS]


def label_devices(devices: list[dict]) -> list[dict]:
    """Short names ("Headphones"), with the full one where two devices share a short name,
    less the count Windows adds when a device has changed ports ("Speakers (2- Pebble V3)").
    The device in use is kept if there are more than fit."""
    shorts = [d["short"] for d in devices]
    out = [{"id": d["id"], "on": d["on"],
            "name": ascii_fold(d["short"] if d["short"] and shorts.count(d["short"]) == 1
                               else re.sub(r"\(\d+- ", "(", d["full"]), 47) or "Output"} for d in devices]
    while len(out) > MAX_DEVICES:
        out.remove(next(d for d in reversed(out) if not d["on"]))
    return out


def read() -> dict:
    """The "volume" message for the board."""
    if sys.platform == "darwin":
        from . import macos

        return macos.volume_message()
    msg = {"type": "volume", "found": False, "vol": 0, "mute": False, "apps": [], "devices": []}
    if sys.platform != "win32":
        return msg
    sessions, devices = [], []
    with _enumerator() as enum:
        try:
            with _held(_out(enum, _ENUM_GET_DEFAULT, E_RENDER, E_CONSOLE, types=(ctypes.c_int, ctypes.c_int))) as dev:
                current = _device_id(dev)
                with _held(_activate(dev, IID_IAudioEndpointVolume)) as vol:
                    msg["vol"] = round(_number(vol, _VOL_GET_LEVEL, ctypes.c_float) * 100)
                    msg["mute"] = bool(_number(vol, _VOL_GET_MUTE, wintypes.BOOL))
        except OSError:
            return msg      # no output device at all
        msg["found"] = True
        for dev in _outputs(enum):
            try:
                did = _device_id(dev)
                devices.append({"id": short_id(did), "on": did == current,
                                "short": _device_name(dev, PID_DEVICE_DESC),
                                "full": _device_name(dev, PID_FRIENDLY_NAME)})
                for ctl, vol, path in _sessions(dev):
                    sessions.append({
                        "id": app_id(path), "name": app_name(path),
                        "vol": round(_number(vol, _SIMPLE_GET, ctypes.c_float) * 100),
                        "mute": bool(_number(vol, _SIMPLE_GET_MUTE, wintypes.BOOL)),
                        "active": _number(ctl, _CTL_STATE, ctypes.c_int) == SESSION_ACTIVE})
            except OSError as e:
                log.debug("skipping an output device: %s", e)   # e.g. unplugged just now
    msg["apps"] = merge_sessions(sessions)
    msg["devices"] = label_devices(devices)
    return msg


# ---- what the board asks for -------------------------------------------------

def _apply(target: int, on_master, on_app):
    with _enumerator() as enum:
        if target == MASTER:
            with _held(_out(enum, _ENUM_GET_DEFAULT, E_RENDER, E_CONSOLE, types=(ctypes.c_int, ctypes.c_int))) as dev, \
                    _held(_activate(dev, IID_IAudioEndpointVolume)) as vol:
                on_master(vol)
            return
        for dev in _outputs(enum):
            for _, vol, path in _sessions(dev):
                if app_id(path) == target:
                    on_app(vol)


def set_volume(target: int, percent: int):
    level = max(0, min(percent, 100)) / 100

    def setter(slot):
        return lambda vol: _method(vol, slot, ctypes.c_float, ctypes.c_void_p)(vol, level, None)

    _apply(target, setter(_VOL_SET_LEVEL), setter(_SIMPLE_SET))


def set_mute(target: int, muted: bool):
    def setter(slot):
        return lambda vol: _method(vol, slot, wintypes.BOOL, ctypes.c_void_p)(vol, muted, None)

    _apply(target, setter(_VOL_SET_MUTE), setter(_SIMPLE_SET_MUTE))


def set_device(target: int):
    """Make an output the default for everything, calls included, as picking it in
    the taskbar's sound menu does."""
    with _enumerator() as enum:
        did = next((d for d in map(_device_id, _outputs(enum)) if short_id(d) == target), None)
    if did is None:
        log.info("that output device is gone")
        return
    with _held(_create(CLSID_PolicyConfig, IID_IPolicyConfig)) as policy:
        for role in range(3):   # console, multimedia, communications
            _method(policy, _POLICY_SET_DEFAULT, wintypes.LPCWSTR, ctypes.c_int)(policy, did, role)


def command(cmd: str, target: int, value: int):
    if sys.platform == "darwin":
        from . import macos

        macos.volume_command(cmd, target, value)
        return
    if sys.platform != "win32":
        return
    if cmd == "set":
        set_volume(target, value)
    elif cmd == "mute":
        set_mute(target, bool(value))
    elif cmd == "device":
        set_device(target)
