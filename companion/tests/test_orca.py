"""Orca pairing: links, the encrypted channel (checked against vectors made with Orca's own
TypeScript, stablyai/orca src/shared/remote-runtime/e2ee), and turning worktree.ps into cards."""
import asyncio
import base64
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from nacl.public import Box, PrivateKey, PublicKey  # noqa: E402

from deskhub import orca  # noqa: E402

# Made with Orca's code: client secret key 32 x 0x01, desktop 32 x 0x02, nonces 32 x 0x03 / 0x04.
V = json.loads(r'''{"hello":{"type":"e2ee_hello","v":2,"clientPublicKeyB64":"pOCSkrZRwni5dyxWn1+puxPZBrRqtoyd+dwrRAn4ogk=","clientNonceB64":"AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM=","capabilities":{"framing":[2],"payloadKinds":["text","binary"]},"context":{"protocol":"orca-mobile-e2ee","initiator":"mobile","responder":"desktop","transport":"direct"}},"ready":{"type":"e2ee_ready","v":2,"desktopPublicKeyB64":"zo060cy2M+x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk=","clientNonceB64":"AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM=","desktopNonceB64":"BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ=","selection":{"framing":2,"payloadKinds":["text","binary"]},"context":{"protocol":"orca-mobile-e2ee","initiator":"mobile","responder":"desktop","transport":"direct"}},"transcriptHash":"VavBMId07zzWTDy5IYxLr7g5zTRO+GfJIwzF8qpeNg0=","toDesktop1":"/jQTbMXNdKaUWIT9AgAAAAAAAAAAAAABf+UgKkUVhXCpzRdyvfa/K2t3aqZQrjKrpj/aauRitUFrB0ljzInc5HWH9mqeMw62EyTtLUwCIJCRVfWFxuT2dEZm","toMobile0":"/jQTbMXNdKaUWIT9AgEAAAAAAAAAAAAAhj4oQtSvkQyQP283Yl31tQ75pcmiDWLp8rPuG8Yr9WzasVVqnUFGPWgVLmnUiQE8ttbWiUt5J1LkIIKV2R5C5rSm"}''')

# ---- the channel matches Orca byte for byte
shared = Box(PrivateKey(bytes([1]) * 32), PublicKey(base64.b64decode(V["ready"]["desktopPublicKeyB64"]))).shared_key()
ch = orca.Channel(shared, V["hello"], V["ready"])
assert base64.b64encode(ch.transcript_hash).decode() == V["transcriptHash"], "transcript hash differs from Orca's"
ch.out_n = 1
assert ch.seal_text('{"hi":1}') == V["toDesktop1"], "sealed frame differs from Orca's"
assert ch.open_message(V["toMobile0"]) == '{"hi":1}' and ch.in_n == 1
assert ch.open_message(V["toMobile0"]) is None, "a replayed frame must not open"

# ---- pairing links
offer = {"v": 2, "endpoint": "ws://10.0.0.5:6768", "deviceToken": "t", "publicKeyB64": V["ready"]["desktopPublicKeyB64"],
         "hostDescriptor": {"displayName": "Studio Mac"}}
code = base64.urlsafe_b64encode(json.dumps(offer).encode()).decode().rstrip("=")
for link in (f"orca://pair?code={code}", f"orca://pair#{code}", code, f"  orca://pair?code={code}\n"):
    assert orca.parse_link(link)["endpoint"] == "ws://10.0.0.5:6768", link
assert orca.host_label(orca.parse_link(code)) == "Studio Mac"
for bad in ("", "orca://pairing?code=" + code, code[:-10], "https://example.com"):
    try:
        orca.parse_link(bad)
    except orca.PairingError:
        pass
    else:
        raise AssertionError(f"accepted {bad!r}")

# ---- worktree.ps rows become cards
now = 1_800_000_000_000
rows = {"worktrees": [
    {"worktreeId": "a", "repo": "app", "linkedLinearIssue": "TTC-1", "bot": "Jack PR Guy", "status": "permission", "isArchived": False,
     "agents": [{"paneKey": "p", "parentPaneKey": None, "state": "waiting", "agentType": "claude", "taskTitle": "Fix it",
                 "lastAssistantMessage": "Run   it\nagain?", "updatedAt": now, "activity": {"listed": True, "status": "waiting", "title": "Fix it"}},
                {"paneKey": "c", "parentPaneKey": "p", "state": "working", "updatedAt": now}]},
    {"worktreeId": "b", "displayName": "feature-x", "branch": "feature-x", "status": "done", "isArchived": False,
     "agents": [{"paneKey": "q", "parentPaneKey": None, "state": "done", "interrupted": True, "updatedAt": now - 5000}]},
    {"worktreeId": "c", "displayName": "old", "status": "inactive", "isArchived": False, "agents": []},
    {"worktreeId": "d", "displayName": "gone", "status": "working", "isArchived": True, "agents": []},
]}
cards = orca.sessions(rows, "Studio Mac")
assert [c["id"] for c in cards] == ["Studio Mac/a", "Studio Mac/b"], cards
a, b = cards
assert (a["ticket"], a["title"], a["group"], a["status"], a["preview"], a["agents"]) == ("TTC-1", "Fix it", "Jack PR Guy", "needs", "Run it again?", 1), a
assert (a["project"], b["project"]) == ("app", ""), (a, b)
assert (b["ticket"], b["status"], b["updated"]) == ("feature-x", "interrupted", (now - 5000) / 1000), b


# ---- a whole sign-in against a stand-in desktop written from Orca's side of the protocol
async def fake_desktop(ws, desk_sk, token):
    import websockets
    try:
        await _desktop(ws, desk_sk, token)
    except websockets.ConnectionClosed:
        pass                # the client hung up, as it should on a wrong key


async def _desktop(ws, desk_sk, token):
    import os
    hello = json.loads(await ws.recv())
    ready = {"type": "e2ee_ready", "v": 2, "desktopPublicKeyB64": base64.b64encode(bytes(desk_sk.public_key)).decode(),
             "clientNonceB64": hello["clientNonceB64"], "desktopNonceB64": base64.b64encode(os.urandom(32)).decode(),
             "selection": {"framing": 2, "payloadKinds": ["text", "binary"]}, "context": hello["context"]}
    await ws.send(json.dumps(ready))
    srv = orca.Channel(Box(desk_sk, PublicKey(base64.b64decode(hello["clientPublicKeyB64"]))).shared_key(), hello, ready)
    # The desktop's view: swap the directions.
    srv.out_key, srv.in_key = srv.in_key, srv.out_key
    seal = lambda obj: _seal(srv, obj)  # noqa: E731
    auth = json.loads(_open(srv, await ws.recv()))
    if auth.get("deviceToken") != token:
        await ws.send(seal({"type": "e2ee_error", "error": {"message": "Unknown device"}}))
        return
    await ws.send(seal({"type": "e2ee_authenticated", "v": 2, "transcriptHashB64": auth["transcriptHashB64"]}))
    async for raw in ws:
        req = json.loads(_open(srv, raw))
        await ws.send(seal({"type": "event"}))
        await ws.send(seal({"id": req["id"], "ok": True, "result": rows}))


def _seal(ch, obj):
    from nacl.secret import SecretBox
    n = ch.out_n
    nonce = ch._nonce(orca.TO_MOBILE, orca.TEXT, n)
    ch.out_n += 1
    return base64.b64encode(bytes(SecretBox(ch.out_key).encrypt(ch._header(orca.TO_MOBILE, orca.TEXT, n) + json.dumps(obj).encode(), nonce))).decode()


def _open(ch, raw):
    from nacl.secret import SecretBox
    frame = base64.b64decode(raw)
    plain = SecretBox(ch.in_key).decrypt(frame[24:], frame[:24])
    ch.in_n += 1
    return plain[orca.HEADER_LEN:].decode()


async def end_to_end():
    import websockets
    desk_sk = PrivateKey.generate()
    async with websockets.serve(lambda ws: fake_desktop(ws, desk_sk, "tok"), "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        good = {"v": 2, "endpoint": f"ws://127.0.0.1:{port}", "deviceToken": "tok",
                "publicKeyB64": base64.b64encode(bytes(desk_sk.public_key)).decode()}
        link = "orca://pair?code=" + base64.urlsafe_b64encode(json.dumps(good).encode()).decode()
        h = orca.OrcaHost("Mac", link)
        task = asyncio.create_task(h.run(lambda: None))
        for _ in range(50):
            await asyncio.sleep(0.05)
            if h.items:
                break
        task.cancel()
        assert h.online and [c["ticket"] for c in h.items] == ["TTC-1", "feature-x"], (h.error, h.items)
        for bad, why in (({**good, "deviceToken": "nope"}, "refused"),
                         ({**good, "publicKeyB64": base64.b64encode(bytes(PrivateKey.generate().public_key)).decode()}, "key")):
            try:
                ws, _ = await orca.open_channel(bad)
                await ws.close()
            except orca.PairingError as e:
                assert why in str(e), e
            else:
                raise AssertionError(f"signed in with {why}")


asyncio.run(end_to_end())
print("OK")
