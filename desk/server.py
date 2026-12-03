"""HTTP + websocket surface of the desk.

The Pi's own Chromium talks to 127.0.0.1 and needs no key. Anything else (your
phone or Mac over Tailscale) needs [server] remote_key once, via /?key=..., which
sets a cookie. Mac agent and iPhone Shortcuts use [devices] device_key in the
X-Device-Key header and can only reach the device endpoints.
"""
from __future__ import annotations

from typing import Optional, Union

import asyncio
import contextlib
import hmac

import httpx
from fastapi import Body, Depends, FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from .config import ROOT, Config
from .core import VERSION, Desk

UI = ROOT / "ui"
LOCAL = {"127.0.0.1", "::1", "localhost", "testclient"}


def _eq(a: str, b: str) -> bool:
    return bool(a and b) and hmac.compare_digest(a.encode(), b.encode())


def create_app(cfg: Config, desk: Desk | None = None) -> FastAPI:
    desk = desk or Desk(cfg)
    hub = desk.hub

    @contextlib.asynccontextmanager
    async def lifespan(app):
        hub.bind_loop(asyncio.get_running_loop())
        desk.start()
        yield
        desk.stop()

    app = FastAPI(title="MatterDesk", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.desk = desk

    # ---------------- auth ----------------
    def is_local(req) -> bool:
        return (req.client.host if req.client else "") in LOCAL

    def ui_key_ok(req) -> bool:
        k = cfg.server.remote_key
        got = req.cookies.get("mdk") or req.headers.get("x-desk-key") or req.query_params.get("key") or ""
        return _eq(got, k)

    def device_key_ok(req) -> bool:
        return _eq(req.headers.get("x-device-key", ""), cfg.devices.device_key)

    def user(req: Request):
        if not (is_local(req) or ui_key_ok(req)):
            raise HTTPException(401, "Open the desk once with /?key=<remote_key>")

    def device(req: Request):
        if not (is_local(req) or ui_key_ok(req) or device_key_ok(req)):
            raise HTTPException(401, "Bad X-Device-Key")

    U = [Depends(user)]
    D = [Depends(device)]

    def run(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except (ValueError, RuntimeError, httpx.HTTPError) as e:
            raise HTTPException(400 if isinstance(e, ValueError) else 502, str(e)) from e

    # ---------------- pages ----------------
    @app.get("/", include_in_schema=False)
    def index(req: Request):
        if not is_local(req) and not ui_key_ok(req):
            return Response("MatterDesk: add ?key=<remote_key> to the address once.", status_code=401)
        resp = FileResponse(UI / "index.html", headers={"Cache-Control": "no-cache"})
        if req.query_params.get("key") and ui_key_ok(req):
            resp = RedirectResponse("/")
            resp.set_cookie("mdk", req.query_params["key"], max_age=3600 * 24 * 365, httponly=True, samesite="strict")
        return resp

    app.mount("/ui", StaticFiles(directory=UI), name="ui")

    @app.get("/favicon.ico", include_in_schema=False)
    def favicon():
        return Response(status_code=204)

    @app.get("/api/health")
    def health():
        return {"ok": True, "version": VERSION, "demo": cfg.demo}

    # ---------------- live state ----------------
    @app.websocket("/ws")
    async def ws(sock: WebSocket):
        ok = (sock.client.host if sock.client else "") in LOCAL or _eq(sock.cookies.get("mdk", ""), cfg.server.remote_key)
        if not ok:
            await sock.close(code=4401)
            return
        await sock.accept()
        q = hub.attach()
        try:
            await sock.send_json({"snapshot": hub.snapshot(), "logs": list(hub.logs)[:80]})

            async def pump():
                while True:
                    await sock.send_text(await q.get())

            async def listen():
                while True:   # any message = the screen is being used
                    msg = await sock.receive_text()
                    if msg == "activity":
                        desk.system.activity()

            done, pending = await asyncio.wait([asyncio.create_task(pump()), asyncio.create_task(listen())],
                                               return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
            for t in done:   # a closed socket ends one side; that is the normal exit
                t.exception()
        except WebSocketDisconnect:
            pass
        finally:
            hub.detach(q)

    # ---------------- system ----------------
    @app.post("/api/display/{action}", dependencies=U)
    def display(action: str):
        {"sleep": desk.system.sleep, "wake": desk.system.wake}.get(action, desk.system.activity)()
        return {"ok": True}

    @app.post("/api/power/{action}", dependencies=U)
    def power(action: str):
        if action not in ("reboot", "poweroff", "restart-desk"):
            raise HTTPException(400, "unknown action")
        desk.system.power(action)
        return {"ok": True}

    @app.get("/api/wifi", dependencies=U)
    def wifi():
        return {"networks": run(desk.system.wifi_scan)}

    @app.post("/api/wifi", dependencies=U)
    def wifi_connect(ssid: str = Body(...), password: str = Body("")):
        ok, msg = desk.system.wifi_connect(ssid, password)
        return {"ok": ok, "message": msg}

    @app.post("/api/ota", dependencies=U)
    def ota():
        desk.system.ota()
        return {"ok": True}

    @app.get("/api/diag/{test}", dependencies=U)
    def diag(test: str):
        return desk.system.diagnose(test)

    @app.get("/api/logs", dependencies=U)
    def logs():
        return {"logs": list(hub.logs)}

    # ---------------- music ----------------
    @app.post("/api/music/{action}", dependencies=U)
    def music(action: str, value: Optional[Union[str, int]] = Body(None, embed=True)):
        run(desk.spotify.control, action, value)
        return {"ok": True}

    @app.get("/api/music/devices", dependencies=U)
    def music_devices():
        return {"devices": run(desk.spotify.devices)}

    # ---------------- study ----------------
    @app.post("/api/study/start", dependencies=U)
    def study_start(subject: str = Body(...), target_min: Optional[int] = Body(None), lockin: bool = Body(False)):
        desk.study.begin(subject, target_min, lockin)
        return {"ok": True}

    @app.post("/api/study/pause", dependencies=U)
    def study_pause():
        desk.study.pause()
        return {"ok": True}

    @app.post("/api/study/stop", dependencies=U)
    def study_stop():
        return {"seconds": desk.study.end()}

    # ---------------- desk data ----------------
    s = desk.store

    @app.post("/api/notes", dependencies=U)
    def note(id: Optional[str] = Body(None), body: str = Body(...), pinned: Optional[bool] = Body(None)):
        return {"id": s.save_note(id, body, pinned)}

    @app.post("/api/tasks", dependencies=U)
    def task(text: str = Body(...), subject: Optional[str] = Body(None)):
        if not text.strip():
            raise HTTPException(400, "empty task")
        s.add_task(text, subject=subject)
        return {"ok": True}

    @app.post("/api/tasks/{tid}/toggle", dependencies=U)
    def task_toggle(tid: str):
        s.toggle_task(tid)
        return {"ok": True}

    @app.post("/api/tasks/clear-done", dependencies=U)
    def task_clear():
        s.clear_done()
        return {"ok": True}

    @app.post("/api/cards", dependencies=U)
    def card(subject: str = Body(...), front: str = Body(...), back: str = Body(...)):
        s.add_card(subject, front, back)
        return {"ok": True}

    @app.post("/api/cards/{cid}/grade", dependencies=U)
    def card_grade(cid: str, knew: bool = Body(..., embed=True)):
        s.grade_card(cid, knew)
        return {"ok": True}

    @app.post("/api/countdowns", dependencies=U)
    def countdown(label: str = Body(...), date: str = Body(...), id: Optional[str] = Body(None)):
        run(s.set_countdown, label, date, id)
        return {"ok": True}

    @app.delete("/api/{kind}/{item_id}", dependencies=U)
    def delete(kind: str, item_id: str):
        if kind == "inbox":
            run(desk.brain.inbox_delete, item_id)
            return {"ok": True}
        if kind == "timers":
            desk.clock.cancel_timer(item_id)
            return {"ok": True}
        table = {k: k for k in ("notes", "tasks", "cards", "countdowns", "artifacts", "plan", "alarms", "scores")}.get(kind)
        if not table:
            raise HTTPException(404)
        s.delete(table, item_id)
        return {"ok": True}

    # ---------------- plan, alarms, timers, ring, scores ----------------
    @app.post("/api/calendar/refresh", dependencies=U)
    def calendar_refresh():
        if not desk.calendar.sources:
            raise HTTPException(400, "Add your calendar's secret iCal address under [calendar] in desk.toml")
        desk.calendar.spawn(desk.calendar.refresh)
        return {"ok": True}

    @app.post("/api/calendar/sources", dependencies=U)
    def calendar_sources(urls: list[str] = Body(...), names: list[str] = Body(default_factory=list)):
        if cfg.demo:
            raise HTTPException(400, "Demo mode does not save settings")
        run(desk.calendar.set_sources, urls[:6], [n.strip()[:30] for n in names])
        hub.note(f"Calendar links saved ({len([u for u in urls if u.strip()])})")
        return {"ok": True, "count": len(desk.calendar.sources)}

    @app.post("/api/plan", dependencies=U)
    def plan_save(block: dict = Body(..., embed=True)):
        return {"id": run(s.save_block, block)}

    @app.post("/api/plan/{block_id}/start", dependencies=U)
    def plan_start(block_id: str, lockin: bool = Body(False, embed=True)):
        return {"minutes": run(desk.clock.start_block, block_id, lockin)}

    @app.post("/api/alarms", dependencies=U)
    def alarm_save(alarm: dict = Body(..., embed=True)):
        return {"id": run(s.save_alarm, alarm)}

    @app.post("/api/alarms/{alarm_id}/toggle", dependencies=U)
    def alarm_toggle(alarm_id: str):
        s.set_alarm_enabled(alarm_id)
        return {"ok": True}

    @app.post("/api/timers", dependencies=U)
    def timer_add(minutes: float = Body(...), label: str = Body("")):
        return run(desk.clock.add_timer, minutes, label)

    @app.post("/api/ring/dismiss", dependencies=U)
    def ring_dismiss():
        desk.clock.dismiss()
        return {"ok": True}

    @app.post("/api/ring/snooze", dependencies=U)
    def ring_snooze(minutes: int = Body(5, embed=True)):
        desk.clock.snooze(max(1, min(60, minutes)))
        return {"ok": True}

    @app.post("/api/scores", dependencies=U)
    def score_add(name: str = Body(...), score: float = Body(...), out_of: Optional[float] = Body(None), date: Optional[str] = Body(None)):
        run(s.add_score, name, score, out_of or cfg.study.score_out_of, date)
        return {"ok": True}

    @app.post("/api/artifacts", dependencies=D)
    def artifact_add(url: str = Body(...), title: str = Body("")):
        if not run(s.add_artifact, url, title, "desk"):
            return {"ok": True, "duplicate": True}
        return {"ok": True}

    @app.post("/api/artifacts/import", dependencies=U)
    def artifact_import(items: list[dict] = Body(..., embed=True)):
        added = sum(bool(s.add_artifact(i["url"], i.get("title", ""), "import")) for i in items if i.get("url"))
        return {"added": added}

    @app.post("/api/artifacts/{aid}/rename", dependencies=U)
    def artifact_rename(aid: str, title: str = Body(..., embed=True)):
        s.rename_artifact(aid, title)
        return {"ok": True}

    @app.post("/api/viewer/open", dependencies=U)
    def viewer_open(url: str = Body(..., embed=True)):
        run(desk.viewer.show, url)
        return {"ok": True}

    @app.post("/api/viewer/type", dependencies=D)
    def viewer_type(text: str = Body(""), enter: bool = Body(False)):
        """Type into the page open on the Pi from a phone or the Mac (sign-in codes, emails)."""
        if not desk.viewer.open:
            raise HTTPException(409, "Nothing is open on the desk screen")
        if text:
            run(desk.viewer.type_text, text)
        if enter:
            run(desk.viewer.press, "Enter")
        return {"ok": True}

    @app.post("/api/viewer/back", dependencies=U)
    def viewer_back():
        desk.viewer.back()
        return {"ok": True}

    # ---------------- brain ----------------
    b = desk.brain

    @app.post("/api/brain/wol/{target}", dependencies=U)
    def wol(target: str):
        out = run(b.wol, target)
        hub.note(f"Wake-on-LAN sent to {target}")
        return out

    @app.post("/api/brain/services/{name}/restart", dependencies=U)
    def restart(name: str):
        return run(b.restart_service, name)

    @app.post("/api/brain/exit", dependencies=U)
    def exit_node(location: Optional[str] = Body(None), advertise: Optional[bool] = Body(None)):
        return run(b.set_exit, location, advertise)

    @app.post("/api/brain/adguard", dependencies=U)
    def adguard(enabled: bool = Body(..., embed=True)):
        return run(b.adguard_protection, enabled)

    @app.post("/api/brain/focus", dependencies=U)
    def focus(enabled: bool = Body(..., embed=True)):
        return run(b.focus, enabled, cfg.study.lockin_block)

    @app.get("/api/ask/models", dependencies=U)
    def ask_models():
        return {"models": b.models()}

    @app.post("/api/ask", dependencies=U)
    def ask(messages: list[dict] = Body(...), model: Optional[str] = Body(None)):
        if not b.configured:
            raise HTTPException(400, "Brain is not configured")
        msgs = [{"role": m.get("role", "user"), "content": str(m.get("content", ""))[:8000]} for m in messages[-20:]]

        def gen():
            try:
                yield from b.ask(msgs, model)
            except (RuntimeError, httpx.HTTPError) as e:
                yield f"\n\n[brain error: {e}]"
        return StreamingResponse(gen(), media_type="text/plain; charset=utf-8")

    @app.post("/api/dictate", dependencies=U)
    def dictate(file: UploadFile = File(...)):
        m = cfg.murmur
        if cfg.demo:
            return {"text": "Explain why the normal force on a banked curve has a horizontal part."}
        if not m.url:
            raise HTTPException(400, "Murmur is not configured")
        r = httpx.post(m.url.rstrip("/") + "/v1/dictate", headers={"Authorization": f"Bearer {m.token}"},
                       files={"file": (file.filename or "desk.webm", file.file.read(), file.content_type or "audio/webm")},
                       data={"client_id": "matterdesk"}, timeout=60)
        if r.status_code >= 400:
            raise HTTPException(502, f"Murmur: {r.text[:200]}")
        return {"text": r.json().get("text", "")}

    @app.get("/api/inbox/{item_id}/file", dependencies=U)
    def inbox_file(item_id: str):
        if cfg.demo:
            raise HTTPException(404, "demo")
        data, ctype = run(b.inbox_file, item_id)
        return Response(data, media_type=ctype, headers={"Cache-Control": "private, max-age=3600"})

    @app.post("/api/inbox/{item_id}/to-mac", dependencies=U)
    def inbox_to_mac(item_id: str):
        items = (hub.get("inbox") or {}).get("items", [])
        it = next((i for i in items if i["id"] == item_id), None)
        if not it:
            raise HTTPException(404)
        text = it.get("text") or ""
        if text.startswith("http"):
            return desk.devices.command("mac", "open", text)
        return desk.devices.command("mac", "clipboard", text or it.get("name", ""))

    # ---------------- devices (Mac agent, iPhone Shortcuts) ----------------
    @app.post("/api/devices/report", dependencies=D)
    async def report(req: Request):
        try:
            payload = await req.json()
        except ValueError:
            raise HTTPException(400, "send JSON") from None
        run(desk.devices.report, payload)
        return {"ok": True, "timer": hub.get("timer")}

    @app.get("/api/agent/{dev}/commands", dependencies=D)
    def agent_commands(dev: str, wait: float = 25):
        return {"commands": desk.devices.wait_commands(dev, min(wait, 50))}

    @app.post("/api/devices/{dev}/{cmd}", dependencies=U)
    def device_cmd(dev: str, cmd: str, arg: Optional[Union[str, int]] = Body(None, embed=True)):
        return run(desk.devices.command, dev, cmd, arg)

    @app.post("/api/inbox", dependencies=D)
    def inbox_upload(source: str = Form("iphone"), text: str = Form(""), file: Optional[UploadFile] = File(None)):
        content = file.file.read() if file else b""
        if not content and not text.strip():
            raise HTTPException(400, "send a file or text")
        if not content and "claude.ai/" in text and desk.store.absorb_links(text, source[:24]):
            hub.toast("Added to the Claude shelf")
            return {"kind": "artifact"}
        item = run(b.inbox_upload, source[:24], (file.filename if file else "") or "note.txt", content,
                   (file.content_type if file else "") or "text/plain", text)
        hub.toast(f"New in inbox from {source}")
        return item

    # ---------------- network ----------------
    @app.post("/api/lan/scan", dependencies=U)
    def lan_scan(deep: bool = Body(False, embed=True)):
        desk.network.spawn(desk.network.scan, deep)
        return {"ok": True}

    @app.post("/api/lan/block", dependencies=U)
    def lan_block(mac: str = Body(...), on: bool = Body(...)):
        run(desk.network.block, mac, on)
        return {"ok": True}

    @app.post("/api/dpn", dependencies=U)
    def dpn(on: Optional[bool] = Body(None), force_vpn: Optional[bool] = Body(None), adblock: Optional[bool] = Body(None),
            ssid: Optional[str] = Body(None)):
        desk.network.dpn_set(on, force_vpn, adblock, ssid)
        return {"ok": True}

    @app.post("/api/airplay/{action}", dependencies=U)
    def airplay(action: str):
        run(desk.airplay.begin if action == "start" else desk.airplay.stop)
        return {"ok": True}

    @app.get("/api/bookmarks/{device_name}", dependencies=U)
    def bookmarks(device_name: str):
        if not desk.firebase.ready:
            return {"items": [], "note": "Firebase not configured"}
        return {"items": desk.firebase.bookmarks(device_name)}

    @app.exception_handler(HTTPException)
    async def http_err(req, exc):
        return JSONResponse({"error": exc.detail}, status_code=exc.status_code)

    return app
