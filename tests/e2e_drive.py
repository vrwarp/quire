"""
End-to-end check of Google Drive backup on the Firebase stack.

Runs the real production bundle behind the Firebase Hosting emulator, with the real token-broker
Cloud Function in the Functions emulator. Only Google itself is replaced:

  * OAuth (consent + token endpoints) by a small local HTTP server the function is pointed at, and
  * the Drive REST API by Playwright request interception inside the browser.

Covers: connect via full-page redirect, first backup layout in Drive, incremental re-upload after
an edit, automatic backup after the quiet period, restore onto an empty device, the "reconnect"
path when Google revokes access, and disconnect.

Prerequisites (CI does all of this):
    VITE_DRIVE_BACKUP=1 npm run build
    npm --prefix functions ci && npm --prefix functions run build

Environment:
    FIREBASE_CLI   command used to start the emulators (default: npx --yes firebase-tools@16.0.1)
    E2E_BROWSER    chromium | webkit | all (default: chromium)
"""

import json
import os
import re
import shlex
import signal
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

from playwright.sync_api import sync_playwright

from e2e_validate import ARTIFACT_DIR, SHOT_DIR, launch_browser, make_sample_pdf

REPO_ROOT = Path(__file__).resolve().parent.parent
PARAMS_FILE = REPO_ROOT / "functions" / ".env.demo-quire"
HOSTING_URL = "http://127.0.0.1:5000"
DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"
CLIENT_ID = "e2e-client.apps.googleusercontent.com"
CLIENT_SECRET = "e2e-client-secret"
REFRESH_TOKEN = "e2e-refresh-token"
ACCOUNT_EMAIL = "quire.tester@example.com"


# ------------------------------------------------------------------------------------------
# Stand-in for Google's OAuth endpoints (reached by the Cloud Function, not the browser)
# ------------------------------------------------------------------------------------------
class FakeGoogleOAuth:
    def __init__(self):
        self.revoked = False
        self.issued_tokens = set()
        self.auth_requests = []
        self.token_requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _json(self, status, body):
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                url = urlparse(self.path)
                if url.path != "/o/oauth2/v2/auth":
                    self.send_error(404)
                    return
                params = {k: v[0] for k, v in parse_qs(url.query).items()}
                outer.auth_requests.append(params)
                # "Consent" is granted immediately: bounce back with a code and the state.
                target = f"{params['redirect_uri']}?{urlencode({'code': 'e2e-auth-code', 'state': params['state']})}"
                self.send_response(302)
                self.send_header("Location", target)
                self.end_headers()

            def do_POST(self):
                if urlparse(self.path).path != "/token":
                    self.send_error(404)
                    return
                length = int(self.headers.get("Content-Length", "0"))
                form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode()).items()}
                outer.token_requests.append(form)
                if form.get("client_id") != CLIENT_ID or form.get("client_secret") != CLIENT_SECRET:
                    self._json(401, {"error": "invalid_client"})
                elif form.get("grant_type") == "authorization_code":
                    if form.get("code") != "e2e-auth-code" or not form.get("code_verifier"):
                        self._json(400, {"error": "invalid_grant"})
                        return
                    self._json(200, {
                        "access_token": outer._issue(),
                        "expires_in": 3599,
                        "refresh_token": REFRESH_TOKEN,
                        "scope": DRIVE_SCOPE,
                        "token_type": "Bearer",
                    })
                elif form.get("grant_type") == "refresh_token":
                    if outer.revoked or form.get("refresh_token") != REFRESH_TOKEN:
                        self._json(400, {"error": "invalid_grant"})
                        return
                    self._json(200, {
                        "access_token": outer._issue(),
                        "expires_in": 3599,
                        "scope": DRIVE_SCOPE,
                        "token_type": "Bearer",
                    })
                else:
                    self._json(400, {"error": "unsupported_grant_type"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def _issue(self):
        token = f"e2e-access-{len(self.issued_tokens) + 1}"
        self.issued_tokens.add(token)
        return token

    def stop(self):
        self.server.shutdown()


# ------------------------------------------------------------------------------------------
# Stand-in for the Drive v3 REST API (intercepted in the browser)
# ------------------------------------------------------------------------------------------
class FakeDrive:
    """One Google Drive, shared by every browser context in the test (i.e. every "device")."""

    FOLDER = "application/vnd.google-apps.folder"

    def __init__(self, oauth: FakeGoogleOAuth):
        self.oauth = oauth
        self.files = {}
        self.seq = 0
        self.creates = 0
        self.updates = 0
        self.rejected = []
        self.lock = threading.Lock()

    def live(self, kind=None):
        return [
            f for f in self.files.values()
            if not f.get("trashed") and (kind is None or f["appProperties"].get("qk") == kind)
        ]

    @staticmethod
    def _public(f):
        out = {k: f[k] for k in ("id", "name", "mimeType", "appProperties") if k in f}
        if "parents" in f:
            out["parents"] = f["parents"]
        if "data" in f:
            out["size"] = str(len(f["data"]))
        return out

    @staticmethod
    def _parse_multipart(content_type, body: bytes):
        boundary = re.search(r"boundary=([^;]+)", content_type).group(1).encode()
        parts = body.split(b"--" + boundary)
        meta_part, data_part = parts[1], parts[2]
        metadata = json.loads(meta_part.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n", 1)[0])
        data = data_part.split(b"\r\n\r\n", 1)[1]
        assert data.endswith(b"\r\n")
        return metadata, data[:-2]

    def _apply_props(self, target, incoming):
        for key, value in (incoming or {}).items():
            if value is None:
                target.pop(key, None)
            else:
                target[key] = value

    def handle(self, route):
        req = route.request
        cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Location, Range"}
        if req.method == "OPTIONS":
            route.fulfill(status=204, headers={
                **cors,
                "Access-Control-Allow-Methods": "GET,POST,PATCH,PUT,OPTIONS",
                "Access-Control-Allow-Headers": "authorization,content-type,content-range,x-upload-content-type,x-upload-content-length",
            })
            return

        def reply(status, body=None, raw=None, content_type="application/json"):
            route.fulfill(
                status=status,
                headers={**cors, "Content-Type": content_type},
                body=raw if raw is not None else json.dumps(body if body is not None else {}),
            )

        token = (req.headers.get("authorization") or "").removeprefix("Bearer ")
        if token not in self.oauth.issued_tokens:
            self.rejected.append(req.url)
            reply(401, {"error": {"message": "Invalid Credentials", "errors": [{"reason": "authError"}]}})
            return

        url = urlparse(req.url)
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        with self.lock:
            if url.path == "/drive/v3/about":
                reply(200, {"user": {"emailAddress": ACCOUNT_EMAIL}})
            elif url.path == "/drive/v3/files" and req.method == "GET":
                assert "key='quire'" in query["q"] and "trashed = false" in query["q"], query["q"]
                reply(200, {"files": [self._public(f) for f in self.live()]})
            elif url.path == "/drive/v3/files" and req.method == "POST":
                meta = json.loads(req.post_data)
                assert meta["mimeType"] == self.FOLDER, meta
                self.seq += 1
                f = {"id": f"folder{self.seq}", "name": meta["name"], "mimeType": self.FOLDER,
                     "appProperties": meta.get("appProperties", {}), "parents": meta.get("parents", [])}
                self.files[f["id"]] = f
                reply(200, self._public(f))
            elif url.path == "/upload/drive/v3/files" and req.method == "POST":
                assert query.get("uploadType") == "multipart", "E2E fixtures should stay under the multipart limit"
                meta, data = self._parse_multipart(req.headers["content-type"], req.post_data_buffer)
                self.seq += 1
                f = {"id": f"file{self.seq}", "name": meta["name"], "mimeType": meta["mimeType"],
                     "appProperties": {}, "parents": meta.get("parents", []), "data": data}
                self._apply_props(f["appProperties"], meta.get("appProperties"))
                self.files[f["id"]] = f
                self.creates += 1
                reply(200, self._public(f))
            elif url.path.startswith("/upload/drive/v3/files/") and req.method == "PATCH":
                f = self.files.get(url.path.rsplit("/", 1)[1])
                if not f or f.get("trashed"):
                    reply(404, {"error": {"message": "File not found", "errors": [{"reason": "notFound"}]}})
                    return
                meta, data = self._parse_multipart(req.headers["content-type"], req.post_data_buffer)
                assert "parents" not in meta, "updates must not send parents"
                f["name"] = meta["name"]
                f["data"] = data
                self._apply_props(f["appProperties"], meta.get("appProperties"))
                self.updates += 1
                reply(200, self._public(f))
            elif url.path.startswith("/drive/v3/files/") and req.method == "GET":
                f = self.files.get(url.path.rsplit("/", 1)[1])
                if not f or query.get("alt") != "media":
                    reply(404, {"error": {"message": "File not found"}})
                    return
                reply(200, raw=f["data"], content_type="application/octet-stream")
            elif url.path.startswith("/drive/v3/files/") and req.method == "PATCH":
                f = self.files.get(url.path.rsplit("/", 1)[1])
                assert json.loads(req.post_data) == {"trashed": True}
                f["trashed"] = True
                reply(200, {"id": f["id"]})
            else:
                reply(404, {"error": {"message": f"Unhandled {req.method} {url.path}"}})


# ------------------------------------------------------------------------------------------
# Emulators
# ------------------------------------------------------------------------------------------
def start_emulators(oauth: FakeGoogleOAuth):
    cli = shlex.split(os.environ.get("FIREBASE_CLI", "npx --yes firebase-tools@16.0.1"))
    # Function params are only read from .env files; this one is specific to the demo project,
    # so it never collides with a developer's own functions/.env or .env.local.
    PARAMS_FILE.write_text(f"GOOGLE_OAUTH_CLIENT_ID={CLIENT_ID}\nAPP_ORIGINS=\n")
    env = {
        **os.environ,
        # The emulator passes the process environment through to the function, which is how
        # the secret and the stand-in Google endpoints get in without touching .secret.local.
        "GOOGLE_OAUTH_CLIENT_SECRET": CLIENT_SECRET,
        "QUIRE_TEST_GOOGLE_AUTH_URL": f"{oauth.base_url}/o/oauth2/v2/auth",
        "QUIRE_TEST_GOOGLE_TOKEN_URL": f"{oauth.base_url}/token",
    }
    log_path = ARTIFACT_DIR / "firebase-emulators.log"
    log = open(log_path, "w")
    proc = subprocess.Popen(
        [*cli, "emulators:start", "--only", "hosting,functions", "--project", "demo-quire"],
        cwd=REPO_ROOT, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
    )
    deadline = time.time() + 240
    while time.time() < deadline:
        if proc.poll() is not None:
            PARAMS_FILE.unlink(missing_ok=True)
            raise RuntimeError(f"Firebase emulators exited early; see {log_path}\n{log_path.read_text()[-3000:]}")
        try:
            with urllib.request.urlopen(f"{HOSTING_URL}/api/health", timeout=2) as resp:
                if json.loads(resp.read()) == {"ok": True, "configured": True}:
                    return proc
        except Exception:
            time.sleep(1.5)
    stop_emulators(proc)
    raise RuntimeError(f"Firebase emulators did not become ready; see {log_path}\n{log_path.read_text()[-3000:]}")


def stop_emulators(proc):
    if proc.poll() is None:
        os.killpg(proc.pid, signal.SIGINT)
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
    PARAMS_FILE.unlink(missing_ok=True)


# ------------------------------------------------------------------------------------------
# Browser helpers
# ------------------------------------------------------------------------------------------
def wait_until(page, predicate, what, timeout=30.0):
    """Polls a Python-side condition while letting Playwright keep serving intercepted requests."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return
        # Not time.sleep(): the sync API only runs route handlers while its own loop is pumped.
        page.wait_for_timeout(200)
    raise AssertionError(f"Timed out waiting for: {what}")


def new_device(browser, drive, browser_name, errors):
    context = browser.new_context(
        viewport={"width": 1194, "height": 834},
        has_touch=(browser_name == "webkit"),
    )
    context.route("https://www.googleapis.com/**", drive.handle)
    page = context.new_page()
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: errors.append(str(err)))
    if os.environ.get("E2E_DEBUG"):
        page.on("console", lambda msg: print(f"  [console.{msg.type}] {msg.text}"))
        page.on("requestfailed", lambda r: print(f"  [requestfailed] {r.method} {r.url} {r.failure}"))
        page.on("request", lambda r: print(f"  [request] {r.method} {r.url}") if "googleapis" in r.url or "/api/" in r.url else None)
    return context, page


def draw_stroke(page, y_offset=130):
    page.wait_for_selector(".page-slot", timeout=10000)
    page.wait_for_timeout(700)  # sidebar collapse + Fit Width settle
    box = page.locator(".page-slot").first.bounding_box()
    page.mouse.move(box["x"] + 90, box["y"] + y_offset)
    page.mouse.down()
    for step in range(1, 14):
        page.mouse.move(box["x"] + 90 + step * 18, box["y"] + y_offset + (16 if step % 2 == 0 else -12))
    page.mouse.up()
    page.wait_for_timeout(400)


def open_settings(page):
    if page.locator("#btn-back-library").count() > 0:
        page.click("#btn-back-library")
    page.wait_for_selector(".library-view", timeout=8000)
    page.click("#btn-open-settings")
    page.wait_for_selector("#drive-backup-panel", timeout=8000)


def close_settings(page):
    page.click('button[aria-label="Close Settings"]')


def connect_drive(page):
    """Settings -> Connect Google Drive -> (fake) consent -> back in the app."""
    open_settings(page)
    page.wait_for_selector("#btn-drive-connect", timeout=8000)
    page.click("#btn-drive-connect")
    page.wait_for_url(re.compile(r"^http://127\.0\.0\.1:5000/(#.*)?$"), timeout=20000)
    page.wait_for_selector(".library-view, .page-slot", timeout=10000)


def run_drive_suite(browser_name: str, sample_pdf: Path):
    print(f"\n=== Running Quire Google Drive E2E on {browser_name.upper()} ({HOSTING_URL}) ===")
    oauth = FakeGoogleOAuth()
    emulators = start_emulators(oauth)
    drive = FakeDrive(oauth)
    errors = []
    pages = {}
    # Hosting's blanket caching header must not apply to the token broker's responses.
    with urllib.request.urlopen(f"{HOSTING_URL}/api/drive/status", timeout=10) as resp:
        cache_control = resp.headers.get("Cache-Control", "")
        assert "no-store" in cache_control, f"/api responses must not be cacheable, got {cache_control!r}"
    print(f"[PASS] /api responses are served with Cache-Control: {cache_control}")
    try:
        with sync_playwright() as p:
            browser = launch_browser(p, browser_name)
            try:
                context, page = new_device(browser, drive, browser_name, errors)
                pages["A"] = page

                # --- Device A: make a handwritten note and import a PDF -------------------------
                page.goto(HOSTING_URL, wait_until="networkidle")
                csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
                assert "connect-src 'self' blob: data: https://www.googleapis.com" in csp, csp
                page.click("#btn-start-writing")
                draw_stroke(page)
                page.click("#btn-back-library")
                page.wait_for_selector(".library-view")
                page.set_input_files("#input-import-pdf", str(sample_pdf))
                page.wait_for_selector(".page-slot", timeout=20000)
                page.click("#btn-back-library")
                page.wait_for_function("() => document.querySelectorAll('.note-card').length === 2", timeout=8000)

                # Before connecting: the panel offers Connect and the broker reports no session.
                open_settings(page)
                assert page.locator("#btn-drive-connect").is_visible()
                assert page.evaluate("() => fetch('/api/drive/status').then(r => r.json())") == {"connected": False}
                # State-changing broker calls are refused without the app's CSRF header.
                assert page.evaluate("() => fetch('/api/drive/token', {method: 'POST'}).then(r => r.status)") == 403
                assert errors and all("403" in e for e in errors), errors
                errors.clear()  # that refusal is the only console error expected so far
                close_settings(page)
                print("[PASS] Drive panel offers Connect; broker rejects un-headered token requests")

                # --- Connect: full-page redirect through consent and back ----------------------
                connect_drive(page)
                auth = oauth.auth_requests[-1]
                assert auth["scope"] == DRIVE_SCOPE and auth["access_type"] == "offline" and auth["prompt"] == "consent", auth
                assert auth["redirect_uri"] == f"{HOSTING_URL}/api/auth/callback", auth
                assert auth["code_challenge_method"] == "S256" and len(auth["code_challenge"]) == 43, auth
                exchange = oauth.token_requests[0]
                assert exchange["grant_type"] == "authorization_code" and len(exchange["code_verifier"]) == 43
                assert "drive=" not in page.url, f"OAuth result params should be stripped from the URL: {page.url}"
                cookies = {c["name"]: c for c in context.cookies()}
                session = cookies["__session"]
                assert session["httpOnly"] and session["path"] == "/api" and session["sameSite"] == "Lax", session
                assert REFRESH_TOKEN not in session["value"], "refresh token must be sealed inside the cookie"
                assert page.evaluate("() => document.cookie") == "", "session cookie must not be readable by scripts"
                print("[PASS] OAuth code flow with PKCE completes; refresh token sealed in an HttpOnly cookie")

                # --- First backup runs by itself after connecting ------------------------------
                wait_until(page, lambda: len(drive.live("note")) == 2 and len(drive.live("blob")) == 1
                           and len(drive.live("library")) == 1, "first backup to reach Drive")
                root = drive.live("root")
                notes_dir = drive.live("notes")
                blobs_dir = drive.live("blobs")
                assert len(root) == 1 and root[0]["name"] == "Quire Backup"
                assert len(notes_dir) == 1 and notes_dir[0]["parents"] == [root[0]["id"]]
                assert len(blobs_dir) == 1 and blobs_dir[0]["parents"] == [root[0]["id"]]
                pdf_blob = drive.live("blob")[0]
                assert pdf_blob["mimeType"] == "application/pdf" and pdf_blob["name"].endswith(".pdf"), pdf_blob["name"]
                assert pdf_blob["data"][:5] == b"%PDF-" and pdf_blob["parents"] == [blobs_dir[0]["id"]]
                for f in drive.live("note"):
                    assert f["name"].endswith(".quire") and f["data"][:2] == b"PK", f["name"]
                    assert f["parents"] == [notes_dir[0]["id"]]
                    assert re.match(r"^\d+\.\d+\.dev_", f["appProperties"]["qhlc"]), f["appProperties"]
                    assert b"%PDF-" not in f["data"], "note archives must not embed attachments"
                assert any("sample_slides" in f["name"] for f in drive.live("note"))
                assert not drive.rejected, f"Drive calls with a bad token: {drive.rejected}"
                open_settings(page)
                page.wait_for_function(
                    "() => (document.querySelector('#drive-status')?.textContent || '').startsWith('Up to date')",
                    timeout=15000,
                )
                assert page.inner_text("#drive-account") == ACCOUNT_EMAIL
                page.screenshot(path=str(SHOT_DIR / f"{browser_name}_drive_01_connected.png"))
                print("[PASS] First backup: Quire Backup/{Notes,Attachments,library.json}; PDF stored once, separately")

                # --- Manual backup with nothing changed uploads nothing ------------------------
                creates, updates = drive.creates, drive.updates
                page.click("#btn-drive-backup-now")
                page.wait_for_function(
                    "() => (document.querySelector('.toast-banner')?.textContent || '').includes('up to date')", timeout=15000
                )
                assert (drive.creates, drive.updates) == (creates, updates), "an unchanged library must not re-upload"
                close_settings(page)
                print("[PASS] Unchanged library: backup is a no-op")

                # --- An edit is picked up automatically after the quiet period ------------------
                page.locator(".note-card").filter(has_not_text="sample_slides").first.click()
                draw_stroke(page, y_offset=260)
                t0 = time.time()
                wait_until(page, lambda: drive.updates == updates + 1, "automatic incremental backup", timeout=40)
                waited = time.time() - t0
                assert waited > 8, f"auto-backup should wait for a quiet period, fired after {waited:.1f}s"
                assert drive.creates == creates, "an ink edit must not re-upload the PDF or create files"
                print(f"[PASS] Auto-backup after {waited:.0f}s quiet period: 1 note updated, 0 attachments re-sent")

                # --- Device B: empty browser, same Google account -> restore -------------------
                context_b, page_b = new_device(browser, drive, browser_name, errors)
                pages["B"] = page_b
                page_b.goto(HOSTING_URL, wait_until="networkidle")
                page_b.click("#btn-start-writing")
                page_b.wait_for_selector(".page-slot", timeout=10000)
                connect_drive(page_b)
                # B's own (empty) welcome note is added; nothing already in Drive is touched or removed.
                wait_until(page_b, lambda: len(drive.live("note")) == 3, "device B's note to be added")
                assert len(drive.live("blob")) == 1 and drive.updates == updates + 1
                open_settings(page_b)
                page_b.wait_for_selector("#drive-remote-hint", timeout=15000)
                assert "2 notes in Drive are not on this device" in page_b.inner_text("#drive-remote-hint")
                page_b.click("#btn-drive-restore")
                page_b.wait_for_function(
                    "() => (document.querySelector('.toast-banner')?.textContent || '').includes('Restored 2 notes, 1 attachment')",
                    timeout=30000,
                )
                close_settings(page_b)
                page_b.wait_for_function("() => document.querySelectorAll('.note-card').length === 3", timeout=8000)
                page_b.locator(".note-card", has_text="sample_slides").first.click()
                page_b.wait_for_function("() => document.querySelectorAll('.page-slot').length >= 1", timeout=15000)
                page_b.wait_for_function(
                    "() => { const c = document.querySelector('.page-slot canvas'); return !!c && c.width > 0; }",
                    timeout=20000,
                )
                page_b.screenshot(path=str(SHOT_DIR / f"{browser_name}_drive_02_restored.png"))
                page_b.click("#btn-back-library")
                # Restoring again finds nothing new.
                open_settings(page_b)
                page_b.click("#btn-drive-restore")
                page_b.wait_for_function(
                    "() => (document.querySelector('.toast-banner')?.textContent || '').includes('Nothing to restore')",
                    timeout=20000,
                )
                close_settings(page_b)
                print("[PASS] Second device restores notes, ink and PDF attachment from Drive; re-restore is a no-op")

                # --- Google revokes access: backup pauses and asks to reconnect ----------------
                oauth.revoked = True
                page_b.reload(wait_until="networkidle")  # drops the in-memory access token
                page_b.wait_for_selector(".library-view, .page-slot", timeout=10000)
                open_settings(page_b)
                page_b.wait_for_selector("#btn-drive-backup-now", timeout=10000)
                page_b.click("#btn-drive-backup-now")
                page_b.wait_for_selector("#banner-drive-reauth", timeout=15000)
                assert "Reconnect" in page_b.inner_text("#btn-drive-connect")
                assert page_b.evaluate("() => fetch('/api/drive/status').then(r => r.json())") == {"connected": False}
                close_settings(page_b)
                oauth.revoked = False
                page_b.click("#banner-drive-reauth button")
                page_b.wait_for_url(re.compile(r"^http://127\.0\.0\.1:5000/(#.*)?$"), timeout=20000)
                page_b.wait_for_selector(".library-view, .page-slot", timeout=10000)
                assert page_b.locator("#banner-drive-reauth").count() == 0
                assert page_b.evaluate("() => fetch('/api/drive/status').then(r => r.json())") == {"connected": True}
                # The revoked grant surfaces as exactly one 401 from the broker in the console.
                assert errors and all("401" in e for e in errors), errors
                errors.clear()
                pages.pop("B")
                context_b.close()
                print("[PASS] Revoked grant: backup pauses with a Reconnect banner, and reconnecting recovers")

                # --- Disconnect on device A -----------------------------------------------------
                page.click("#btn-back-library")
                open_settings(page)
                page.click("#btn-drive-disconnect")
                page.wait_for_selector("#btn-drive-connect", timeout=10000)
                assert page.evaluate("() => fetch('/api/drive/status').then(r => r.json())") == {"connected": False}
                assert len(drive.live("note")) == 3, "disconnecting must leave the backups in Drive"
                print("[PASS] Disconnect clears the session on this device and keeps backups in Drive")

                assert not errors, f"Console or page errors: {errors}"
            except Exception:
                # Leave enough behind to diagnose a failure from the CI log alone.
                print(f"[FAIL] console/page errors: {errors}")
                print(f"[FAIL] Drive files: {[(f['name'], f['appProperties'].get('qk'), bool(f.get('trashed'))) for f in drive.files.values()]}")
                print(f"[FAIL] Drive calls rejected for a bad token: {drive.rejected}")
                print(f"[FAIL] OAuth token requests: {[r.get('grant_type') for r in oauth.token_requests]}")
                for label, pg in pages.items():
                    try:
                        if pg.locator("#drive-backup-panel").count() == 0:
                            open_settings(pg)
                        print(f"[FAIL] device {label} Drive panel: {pg.inner_text('#drive-backup-panel')!r}")
                    except Exception as panel_err:
                        print(f"[FAIL] device {label} Drive panel unavailable: {panel_err}")
                raise
            finally:
                browser.close()
    finally:
        stop_emulators(emulators)
        oauth.stop()


def main():
    sample_pdf = ARTIFACT_DIR / "scratch" / "sample_slides.pdf"
    sample_pdf.parent.mkdir(parents=True, exist_ok=True)
    make_sample_pdf(sample_pdf)
    target = os.environ.get("E2E_BROWSER", "chromium").lower()
    for name in ["chromium", "webkit"] if target == "all" else [target]:
        run_drive_suite(name, sample_pdf)
    print("\nALL GOOGLE DRIVE E2E CHECKS PASSED!")


if __name__ == "__main__":
    main()
