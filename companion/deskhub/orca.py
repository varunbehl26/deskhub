"""Orca agent sessions for the Agents page, read from each paired Mac the way Orca's phone app does.

Orca (github.com/stablyai/orca) runs coding agents in git worktrees. Its phone app pairs with a
desktop from a link like orca://pair?code=..., then talks to it over a WebSocket on the local
network, end-to-end encrypted ("orca-mobile-e2ee" v2):

  1. client -> desktop, plain JSON: e2ee_hello with our Curve25519 key and a 32-byte nonce
  2. desktop -> client, plain JSON: e2ee_ready with its key (must match the pairing link) and nonce
  3. both derive keys: HKDF-SHA256 over NaCl's box.before shared key and the handshake transcript
  4. client -> desktop, sealed: e2ee_auth with the transcript hash and the device token
  5. desktop -> client, sealed: e2ee_authenticated
  6. then JSON-RPC {id, method, params} both ways, each frame sealed with XSalsa20-Poly1305

Only the direct connection is used (same network or Tailscale), not Orca's cloud relay. We only
read: the one method called is worktree.ps, the list the phone's home screen shows.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import pathlib
import struct
import time
from urllib.parse import parse_qs, urlsplit

import websockets

log = logging.getLogger(__name__)

STORE = pathlib.Path.home() / ".deskhub" / "orca.json"
POLL_S = 4
MAX_SESSIONS = 120
PREVIEW_CHARS = 140

# ---- pairing links -------------------------------------------------------------


class PairingError(ValueError):
    pass


def parse_link(link: str) -> dict:
    """The offer inside an orca://pair?code=... link (or the bare code)."""
    text = (link or "").strip()
    if not text:
        raise PairingError("the pairing link is empty")
    code = text
    if text.lower().startswith("orca://"):
        u = urlsplit(text)
        if u.netloc != "pair":
            raise PairingError("not an Orca pairing link (it should start with orca://pair)")
        code = (parse_qs(u.query).get("code") or [u.fragment])[0]
    try:
        offer = json.loads(base64.urlsafe_b64decode(code + "=" * (-len(code) % 4)))
    except Exception:
        raise PairingError("the pairing code is cut off or mistyped") from None
    if not isinstance(offer, dict) or offer.get("v") != 2:
        raise PairingError("this Orca version's pairing link isn't supported")
    for key in ("endpoint", "deviceToken", "publicKeyB64"):
        if not isinstance(offer.get(key), str) or not offer[key]:
            raise PairingError(f"the pairing link has no {key}")
    if not offer["endpoint"].startswith(("ws://", "wss://")):
        raise PairingError("the pairing link's address isn't a WebSocket address")
    if len(base64.b64decode(offer["publicKeyB64"])) != 32:
        raise PairingError("the pairing link's key is the wrong size")
    return offer


def host_label(offer: dict) -> str:
    d = offer.get("hostDescriptor") or {}
    for key in ("displayName", "name", "hostName", "label"):
        if isinstance(d, dict) and isinstance(d.get(key), str) and d[key].strip():
            return d[key].strip()[:40]
    return urlsplit(offer["endpoint"]).hostname or "Orca"


# ---- the encrypted channel ------------------------------------------------------------

PROTOCOL = "orca-mobile-e2ee"
TRANSCRIPT_DOMAIN = "orca-mobile-e2ee/v2/transcript"
SALT_LABEL = b"orca-mobile-e2ee/v2/salt\0"
INFO_LABEL = b"orca-mobile-e2ee/v2/session\0"
HEADER_LEN = 42
TO_DESKTOP, TO_MOBILE = 0, 1
TEXT, BINARY = 0, 1


def _u32(n: int) -> bytes:
    return struct.pack(">I", n)


def _strings(values) -> bytes:
    out = _u32(len(values))
    for v in values:
        b = v.encode()
        out += _u32(len(b)) + b
    return out


def transcript(hello: dict, ready: dict) -> bytes:
    """The handshake, field by field, as Orca hashes it (mobile-e2ee-v2-contract.ts)."""
    b64 = base64.b64decode

    def ctx(prefix, c):
        return [(f"{prefix}.context.protocol", c["protocol"].encode()),
                (f"{prefix}.context.initiator", c["initiator"].encode()),
                (f"{prefix}.context.responder", c["responder"].encode()),
                (f"{prefix}.context.transport", c["transport"].encode()),
                (f"{prefix}.context.relay-host-id", c.get("relayHostId", "").encode())]

    caps, sel = hello["capabilities"], ready["selection"]
    fields = [("domain", TRANSCRIPT_DOMAIN.encode()),
              ("mobile-to-desktop.type", hello["type"].encode()),
              ("mobile-to-desktop.version", _u32(hello["v"])),
              ("mobile-to-desktop.client-public-key", b64(hello["clientPublicKeyB64"])),
              ("mobile-to-desktop.client-nonce", b64(hello["clientNonceB64"])),
              ("mobile-to-desktop.capabilities.framing", _u32(len(caps["framing"])) + b"".join(_u32(x) for x in caps["framing"])),
              ("mobile-to-desktop.capabilities.payload-kinds", _strings(caps["payloadKinds"]))]
    if "ciphers" in caps:
        fields.append(("mobile-to-desktop.capabilities.ciphers", _strings(caps["ciphers"])))
    fields += ctx("mobile-to-desktop", hello["context"])
    fields += [("desktop-to-mobile.type", ready["type"].encode()),
               ("desktop-to-mobile.version", _u32(ready["v"])),
               ("desktop-to-mobile.desktop-public-key", b64(ready["desktopPublicKeyB64"])),
               ("desktop-to-mobile.client-nonce-echo", b64(hello["clientNonceB64"])),
               ("desktop-to-mobile.desktop-nonce", b64(ready["desktopNonceB64"])),
               ("desktop-to-mobile.selection.framing", _u32(sel["framing"])),
               ("desktop-to-mobile.selection.payload-kinds", _strings(sel["payloadKinds"]))]
    if "cipher" in sel:
        fields.append(("desktop-to-mobile.selection.cipher", sel["cipher"].encode()))
    fields += ctx("desktop-to-mobile", ready["context"])
    return b"".join(_u32(len(n.encode())) + n.encode() + _u32(len(v)) + v for n, v in fields)


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    out, block, i = b"", b"", 1
    while len(out) < length:
        block = hmac.new(prk, block + info + bytes([i]), hashlib.sha256).digest()
        out += block
        i += 1
    return out[:length]


class Channel:
    """One authenticated, encrypted session with a desktop (XSalsa20-Poly1305 framing)."""

    def __init__(self, shared: bytes, hello: dict, ready: dict):
        client_nonce = base64.b64decode(hello["clientNonceB64"])
        desktop_nonce = base64.b64decode(ready["desktopNonceB64"])
        self.transcript_hash = hashlib.sha256(transcript(hello, ready)).digest()
        salt = hashlib.sha256(SALT_LABEL + client_nonce + desktop_nonce).digest()
        keys = hkdf_sha256(shared, salt, INFO_LABEL + self.transcript_hash, 96)
        self.out_key, self.in_key, self.session_id = keys[:32], keys[32:64], keys[64:]
        self.out_n = self.in_n = 0

    def _header(self, direction, kind, n):
        return self.session_id + bytes([direction, kind]) + struct.pack(">Q", n)

    def _nonce(self, direction, kind, n):
        return self.session_id[:12] + bytes([2, direction, kind, 0]) + struct.pack(">Q", n)

    def seal_text(self, text: str) -> str:
        from nacl.secret import SecretBox
        n = self.out_n
        nonce = self._nonce(TO_DESKTOP, TEXT, n)
        box = SecretBox(self.out_key).encrypt(self._header(TO_DESKTOP, TEXT, n) + text.encode(), nonce)
        self.out_n += 1
        return base64.b64encode(bytes(box)).decode()     # nonce || MAC || ciphertext

    def open(self, frame: bytes, kind: int) -> bytes | None:
        from nacl.exceptions import CryptoError
        from nacl.secret import SecretBox
        n = self.in_n
        nonce = self._nonce(TO_MOBILE, kind, n)
        if len(frame) < 24 + 16 + HEADER_LEN or not hmac.compare_digest(frame[:24], nonce):
            return None
        try:
            plain = SecretBox(self.in_key).decrypt(frame[24:], nonce)
        except CryptoError:
            return None
        if not hmac.compare_digest(plain[:HEADER_LEN], self._header(TO_MOBILE, kind, n)):
            return None
        self.in_n += 1
        return plain[HEADER_LEN:]

    def open_message(self, raw) -> str | None:
        """A frame from the socket: text frames carry base64, binary frames raw bytes."""
        if isinstance(raw, str):
            try:
                plain = self.open(base64.b64decode(raw, validate=True), TEXT)
            except ValueError:
                return None
            return plain.decode() if plain is not None else None
        plain = self.open(bytes(raw), BINARY)
        return "" if plain is not None else None   # binary payloads (terminal output) aren't ours


async def open_channel(offer: dict, timeout: float = 10):
    """Connect, run the handshake and sign in; returns (websocket, channel)."""
    from nacl.public import Box, PrivateKey, PublicKey

    pinned = base64.b64decode(offer["publicKeyB64"])
    sk = PrivateKey.generate()
    hello = {"type": "e2ee_hello", "v": 2,
             "clientPublicKeyB64": base64.b64encode(bytes(sk.public_key)).decode(),
             "clientNonceB64": base64.b64encode(os.urandom(32)).decode(),
             "capabilities": {"framing": [2], "payloadKinds": ["text", "binary"]},
             "context": {"protocol": PROTOCOL, "initiator": "mobile", "responder": "desktop", "transport": "direct"}}
    ws = await websockets.connect(offer["endpoint"], max_size=2**23, open_timeout=timeout,
                                  ping_interval=20, ping_timeout=20)
    try:
        await ws.send(json.dumps(hello))
        ready = json.loads(await asyncio.wait_for(ws.recv(), timeout))
        if ready.get("type") != "e2ee_ready" or ready.get("clientNonceB64") != hello["clientNonceB64"]:
            raise PairingError("Orca answered with something other than the pairing handshake")
        if not hmac.compare_digest(base64.b64decode(ready.get("desktopPublicKeyB64", "")), pinned):
            raise PairingError("this Orca's key doesn't match the pairing link (was Orca reinstalled? pair again)")
        if ready.get("context") != hello["context"] or (ready.get("selection") or {}).get("cipher", "xsalsa20-poly1305") != "xsalsa20-poly1305":
            raise PairingError("Orca picked encryption settings this client doesn't support")
        shared = Box(sk, PublicKey(pinned)).shared_key()
        ch = Channel(shared, hello, ready)
        th = base64.b64encode(ch.transcript_hash).decode()
        await ws.send(ch.seal_text(json.dumps({"type": "e2ee_auth", "v": 2, "transcriptHashB64": th,
                                               "deviceToken": offer["deviceToken"]})))
        reply = ch.open_message(await asyncio.wait_for(ws.recv(), timeout))
        msg = json.loads(reply) if reply else {}
        if msg.get("type") != "e2ee_authenticated" or msg.get("transcriptHashB64") != th:
            err = msg.get("error") if isinstance(msg.get("error"), dict) else {}
            raise PairingError("Orca refused this pairing" + (f": {err.get('message')}" if err.get("message") else
                                                                 " (it may have been revoked: pair again)"))
        return ws, ch
    except BaseException:
        await ws.close()
        raise


# ---- what the page shows ------------------------------------------------------------------

NEEDS = {"waiting", "blocked", "permission"}
STATUS_MAP = {"working": "working", "monitoring": "working", "failed": "error", "interrupted": "interrupted",
              "done": "done", "unconfirmed": "done", "idle": "idle", "unverifiable": "idle",
              "active": "idle", "inactive": "idle"}
RANK = {"needs": 0, "error": 1, "working": 2, "interrupted": 3, "done": 4, "idle": 5}


def _secs(t) -> float:
    try:
        t = float(t or 0)
    except (TypeError, ValueError):
        return 0
    return t / 1000 if t > 1e11 else t


def _line(text, n=PREVIEW_CHARS) -> str:
    text = " ".join(str(text or "").split())
    return text[: n - 1] + "…" if len(text) > n else text


def agent_status(a: dict) -> str:
    act = a.get("activity") or {}
    s = act.get("status") if act.get("listed") else None
    if s:
        return "needs" if s in NEEDS else STATUS_MAP.get(s, "idle")
    state = a.get("state")
    if state in ("blocked", "waiting"):
        return "needs"
    if state == "working":
        return "working"
    outcome = (a.get("mainAgent") or {}).get("outcome")
    if a.get("interrupted") or outcome in ("interruption", "cancellation"):
        return "interrupted"
    if outcome == "failure":
        return "error"
    return "done" if state == "done" else "idle"


def worktree_status(w: dict) -> str:
    s = w.get("sidebarStatus") or w.get("status") or "inactive"
    return "needs" if s in NEEDS else STATUS_MAP.get(s, "idle")


def ticket(w: dict) -> str:
    if w.get("linkedLinearIssue"):
        return str(w["linkedLinearIssue"])
    for item in w.get("linkedItems") or []:
        if isinstance(item, dict):
            for key in ("identifier", "key", "id"):
                if isinstance(item.get(key), str) and item[key]:
                    return item[key]
    if w.get("linkedIssue"):
        return f"#{w['linkedIssue']}"
    if w.get("linkedPR"):
        return f"PR-{w['linkedPR'].get('number')}"
    return w.get("displayName") or w.get("branch") or "Workspace"


def sessions(result: dict, host: str) -> list[dict]:
    """One card per workspace that has agents, with its most urgent agent's state."""
    out = []
    for w in result.get("worktrees") or []:
        if w.get("isArchived") or w.get("botHome"):
            continue
        agents = [a for a in w.get("agents") or [] if not a.get("parentPaneKey")]
        if not agents and not w.get("unread") and (w.get("status") in (None, "inactive")):
            continue
        best = min(agents, key=lambda a: (RANK[agent_status(a)], -_secs(a.get("updatedAt")))) if agents else None
        status = agent_status(best) if best else worktree_status(w)
        title = ""
        if best:
            title = ((best.get("activity") or {}).get("title") or best.get("conversationName")
                     or best.get("taskTitle") or best.get("displayName") or "")
        name = ticket(w)
        if not title or title == name:
            title = w.get("displayName") if w.get("displayName") != name else w.get("branch", "")
        preview = (best or {}).get("lastAssistantMessage") or w.get("preview") or ""
        out.append({
            "id": f"{host}/{w.get('worktreeId')}",
            "host": host,
            "group": w.get("bot") or "",
            "project": _line(w.get("repo"), 40),
            "ticket": _line(name, 40),
            "title": _line(title, 90),
            "preview": _line(preview),
            "status": status,
            "agent": (best or {}).get("agentType") or "",
            "agents": len(agents),
            "unread": bool(w.get("unread")),
            "updated": _secs((best or {}).get("updatedAt") or w.get("lastActivityAt") or w.get("lastOutputAt")),
        })
    return out


# ---- one paired Mac -------------------------------------------------------------------------


class OrcaHost:
    def __init__(self, name: str, link: str):
        self.offer = parse_link(link)
        self.name = name or host_label(self.offer)
        self.online = False
        self.error = ""
        self.items: list[dict] = []
        self.seen = 0.0
        self.task = None
        self._id = 0

    async def call(self, ws, ch, method: str, params: dict, timeout: float = 15):
        self._id += 1
        rid = f"dh-{self._id}"
        await ws.send(ch.seal_text(json.dumps({"id": rid, "method": method, "params": params})))
        deadline = time.monotonic() + timeout
        while True:
            raw = await asyncio.wait_for(ws.recv(), max(0.1, deadline - time.monotonic()))
            text = ch.open_message(raw)
            if text is None:
                raise ConnectionError("a message from Orca failed to decrypt")
            if not text:
                continue
            msg = json.loads(text)
            if msg.get("id") != rid:
                continue            # events and other replies
            if not msg.get("ok", False):
                err = msg.get("error") or {}
                raise RuntimeError(err.get("message") or err.get("code") or "Orca returned an error")
            return msg.get("result") or {}

    async def run(self, changed):
        delay = 3
        while True:
            try:
                ws, ch = await open_channel(self.offer)
                try:
                    self.online, self.error, delay = True, "", 3
                    log.info("orca: connected to %s", self.name)
                    while True:
                        result = await self.call(ws, ch, "worktree.ps", {"limit": 500})
                        items = sessions(result, self.name)
                        self.seen = time.time()
                        if items != self.items:
                            self.items = items
                            changed()
                        await asyncio.sleep(POLL_S)
                finally:
                    await ws.close()
            except asyncio.CancelledError:
                raise
            except PairingError as e:
                self.error = str(e)
                log.warning("orca %s: %s", self.name, e)
                delay = 60
            except Exception as e:
                self.error = "can't reach Orca on that Mac" if isinstance(e, (OSError, asyncio.TimeoutError)) else str(e)[:120]
                log.info("orca %s: %s", self.name, e)
            if self.online:
                self.online = False
            changed()
            await asyncio.sleep(delay)
            delay = min(delay * 2, 60)


# ---- all paired Macs -------------------------------------------------------------------------


def load_store() -> list[dict]:
    try:
        data = json.loads(STORE.read_text())
        return [p for p in data.get("pairings", []) if isinstance(p, dict) and p.get("link")]
    except (OSError, ValueError):
        return []


def save_store(pairings: list[dict]):
    STORE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STORE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"pairings": pairings}, indent=1))
    try:
        os.chmod(tmp, 0o600)          # the links hold device tokens
    except OSError:
        pass
    tmp.replace(STORE)


class OrcaService:
    """The Macs from [[orca]] in config.toml plus the ones paired from the web page."""

    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.hosts: dict[str, OrcaHost] = {}
        self.dirty = asyncio.Event()

    def configured(self) -> list[dict]:
        items = [p for p in self.cfg.get("orca", []) if isinstance(p, dict) and p.get("link")]
        return [{**p, "source": "config"} for p in items] + [{**p, "source": "page"} for p in load_store()]

    def changed(self):
        self.dirty.set()

    def start(self):
        for p in self.configured():
            try:
                self._add(p.get("name", ""), p["link"], p["source"])
            except PairingError as e:
                log.warning("orca: [[orca]] %r: %s", p.get("name"), e)

    def _add(self, name: str, link: str, source: str) -> OrcaHost:
        h = OrcaHost(name, link)
        base, n = h.name, 2
        while h.name in self.hosts:
            h.name = f"{base} {n}"
            n += 1
        h.source = source
        self.hosts[h.name] = h
        h.task = asyncio.create_task(h.run(self.changed))
        self.changed()
        return h

    async def pair(self, name: str, link: str) -> str:
        """From the page: check the link works, then keep it. Returns a message for the page."""
        offer = parse_link(link)
        ws, _ = await open_channel(offer)
        await ws.close()
        h = self._add(name.strip()[:40], link.strip(), "page")
        pairings = [p for p in load_store() if p.get("link") != link.strip()]
        pairings.append({"name": h.name, "link": link.strip()})
        save_store(pairings)
        return f"Paired with {h.name}"

    def remove(self, name: str) -> str:
        h = self.hosts.get(name)
        if not h:
            return "That Mac isn't paired"
        if h.source == "config":
            return "That Mac is in config.toml: remove its [[orca]] entry there"
        h.task.cancel()
        del self.hosts[name]
        save_store([p for p in load_store() if p.get("name") != name])
        self.changed()
        return f"Removed {name}"

    def message(self) -> dict:
        items = sorted((s for h in self.hosts.values() for s in h.items),
                       key=lambda s: (RANK.get(s["status"], 9), -s["updated"]))[:MAX_SESSIONS]
        return {"type": "agents",
                "hosts": [{"name": h.name, "online": h.online, "error": h.error, "source": h.source,
                           "count": len(h.items), "seen": round(h.seen)} for h in self.hosts.values()],
                "sessions": items,
                "counts": {k: sum(1 for s in items if s["status"] == k) for k in RANK}}
