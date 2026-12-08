"""End-to-end UI test: the real extension page, the real native host, and
the in-process SFTP server from conftest.py, driven with Playwright's
Chromium and Firefox.

The page is served over HTTP with a tiny WebExtension API shim (exposed as
`chrome` in Chromium and `browser` in Firefox, like the real browsers) whose
connectNative() relays messages to a host subprocess through /native, so
everything except the browsers' own native-messaging plumbing is exercised.

Run with:  pytest tests/test_ui.py   (needs `pip install playwright` and
`playwright install chromium firefox`). Set UI_SHOTS=dir to keep screenshots.
"""

import json
import os
import struct
import subprocess
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

pw = pytest.importorskip("playwright.sync_api")

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
HOST = ROOT / "host" / "sftp_browser_host.py"
# UI_VIEWPORT=1280x800 makes screenshots at the size addons.mozilla.org recommends.
_w, _h = os.environ.get("UI_VIEWPORT", "1360x860").split("x")
VIEWPORT = {"width": int(_w), "height": int(_h)}

SHIM = """
(() => {
  const data = {};
  const firefox = window.__engine === "firefox";
  const api = {
    runtime: {
      id: "gjlhcfldnjikofeejijlgecikfigakpn",
      lastError: undefined,
      getURL: (p) => new URL(p, location.href).href,
      getManifest: () => ({ version: window.__addonVersion || "0.0.0" }),
      getPlatformInfo: async () => ({ os: window.__os || "mac", arch: "x86-64" }),
      connectNative() {
        const onMsg = [], onDisc = [];
        return {
          onMessage: { addListener: (f) => onMsg.push(f) },
          onDisconnect: { addListener: (f) => onDisc.push(f) },
          postMessage(msg) {
            // Tests can make the browser refuse to start the helper. Firefox
            // reports why on port.error; Chrome sets runtime.lastError only
            // while onDisconnect listeners run.
            if (window.__nativeError) {
              setTimeout(() => {
                const error = { message: window.__nativeError };
                if (firefox) this.error = error;
                else api.runtime.lastError = error;
                onDisc.forEach((f) => f(this));
                api.runtime.lastError = undefined;
              });
              return;
            }
            fetch("/native", { method: "POST", body: JSON.stringify(msg) })
              .then((r) => r.json())
              .then((frames) => frames.forEach((fr) => {
                // Tests can pretend the helper comes from another release.
                if (window.__helperVersion && fr.result && fr.result.protocol) {
                  fr.result.version = window.__helperVersion;
                }
                onMsg.forEach((f) => f(fr));
              }))
              // A reload cancels requests from the previous page load.
              .catch(() => {});
          },
          disconnect() {},
        };
      },
    },
    storage: { local: {
      async get(k) { return { [k]: data[k] }; },
      async set(o) { Object.assign(data, o); },
    } },
  };
  window.__ext = api;  // for tests
  if (firefox) {
    window.browser = api;
  } else {
    // Chromium defines window.chrome on ordinary pages too; replace it.
    Object.defineProperty(window, "chrome", { configurable: true, writable: true, value: api });
  }
})();
"""


class Bridge:
    """Relays framed messages to one native host subprocess."""

    def __init__(self, known_hosts):
        env = dict(os.environ, SFTP_BROWSER_KNOWN_HOSTS=known_hosts)
        self.proc = subprocess.Popen(
            [sys.executable, str(HOST)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env
        )
        self.lock = threading.Lock()

    def send(self, msg):
        data = json.dumps(msg).encode()
        with self.lock:
            self.proc.stdin.write(struct.pack("@I", len(data)) + data)
            self.proc.stdin.flush()
            frames = []
            while True:
                (n,) = struct.unpack("@I", self.proc.stdout.read(4))
                frame = json.loads(self.proc.stdout.read(n))
                frames.append(frame)
                if "chunk" not in frame or len(frames) == frame["of"]:
                    return frames

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=10)


def make_handler(bridge):
    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            out = json.dumps(bridge.send(json.loads(body))).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

    return partial(Handler, directory=str(EXT))


@pytest.fixture(params=["chromium", "firefox"])
def page(fresh_files, request):
    sftp_server = fresh_files
    bridge = Bridge(sftp_server["known_hosts"])
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(bridge))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with pw.sync_playwright() as p:
        engine = request.param
        browser = getattr(p, engine).launch()
        ctx = browser.new_context(
            viewport=VIEWPORT, accept_downloads=True, color_scheme=os.environ.get("UI_SCHEME", "light")
        )
        ctx.add_init_script(f"window.__engine = {engine!r};" + SHIM)
        pg = ctx.new_page()
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(f"http://127.0.0.1:{server.server_address[1]}/browser.html")
        pg.errors = errors
        pg.engine = engine
        yield pg
        browser.close()
    server.shutdown()
    bridge.close()


def shot(page, name):
    d = os.environ.get("UI_SHOTS")
    if d:
        Path(d).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(Path(d) / f"{page.engine}-{name}.png"))


def fill_login(page, srv, user=None, password=None):
    page.fill("input[name=host]", srv["host"])
    page.fill("input[name=port]", str(srv["port"]))
    page.fill("input[name=user]", user or srv["user"])
    page.fill("input[name=password]", srv["password"] if password is None else password)


def connect_trusting(page, srv, remember=False):
    fill_login(page, srv)
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    if remember:
        page.check("#key-remember")
    page.click("#key-continue")
    page.wait_for_selector("#view-browse:not([hidden])")
    page.wait_for_selector("#files-body tr[data-name=docs]")


def row(page, name):
    return f"#files-body tr[data-name='{name}']"


def test_connect_browse_and_manage_files(page, sftp_server):
    srv = sftp_server
    home = srv["root"] / "home" / "alice"
    fill_login(page, srv)
    page.fill("input[name=profileName]", "Test server")
    page.click("#btn-save")
    assert page.locator("#profile-list li").count() == 1
    assert page.text_content("#profile-list .phost") == f"sftp://alice@127.0.0.1:{srv['port']}"
    shot(page, "1-connect")

    # Unknown host key: shown before logging in.
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    assert srv["fingerprint"] in page.text_content("#key-body")
    assert "isn't known yet" in page.text_content("#key-title")
    assert page.locator("#key-changed").is_hidden()
    shot(page, "2-host-key")
    page.check("#key-remember")
    page.click("#key-continue")
    page.wait_for_selector("#view-browse:not([hidden])")
    assert page.text_content("#status-server") == f"alice@127.0.0.1:{srv['port']}"
    assert "trusted key" in page.text_content("#status-key")

    # Home folder listing; hidden files are hidden until asked for.
    page.wait_for_selector(row(page, "docs"))
    assert page.locator("#crumbs button").all_text_contents() == ["/", "home", "alice"]
    assert page.locator(row(page, ".profile")).count() == 0
    page.check("#show-hidden")
    page.wait_for_selector(row(page, ".profile"))
    page.uncheck("#show-hidden")
    names = page.locator("#files-body tr").evaluate_all("rs => rs.map(r => r.dataset.name)")
    assert names.index("docs") < names.index("big.bin")  # folders first
    assert "2.0 MiB" in page.text_content(row(page, "big.bin"))
    # The tree shows the path down to home.
    assert page.locator("#tree .row.selected .label").text_content() == "alice"
    shot(page, "3-files")

    # Preview and edit a text file.
    page.dblclick(row(page, "docs"))
    page.wait_for_selector(row(page, "readme.txt"))
    page.dblclick(row(page, "readme.txt"))
    page.wait_for_selector("#preview-body pre")
    assert "Second line: ünïcödé" in page.text_content("#preview-body pre")
    shot(page, "4-preview")
    page.click("#preview-edit")
    page.fill("#preview-body textarea", "Edited in the browser\n")
    page.click("#preview-save")
    page.wait_for_selector("#toast:has-text('Saved readme.txt')")
    assert (home / "docs" / "readme.txt").read_text() == "Edited in the browser\n"
    page.click("#preview-close")
    page.wait_for_selector("#preview-dialog:not([open])", state="attached")

    # Image preview.
    page.click("#crumbs button:has-text('alice')")
    page.wait_for_selector(row(page, "photo.png"))
    page.dblclick(row(page, "photo.png"))
    page.wait_for_selector("#preview-body img")
    page.keyboard.press("Escape")
    page.wait_for_selector("#preview-dialog:not([open])", state="attached")

    # New folder (Enter in the name field confirms).
    page.click("#btn-mkdir")
    page.wait_for_selector("#ask-dialog[open]")
    page.fill("#ask-input", "made")
    page.press("#ask-input", "Enter")
    page.wait_for_selector(row(page, "made") + ".selected")
    assert (home / "made").is_dir()
    # Names are checked before anything is sent.
    page.click("#btn-mkdir")
    page.fill("#ask-input", "made")
    page.press("#ask-input", "Enter")
    assert "already exists" in page.text_content("#ask-error")
    page.click("#ask-cancel")

    # Upload into it, then upload again and replace.
    page.dblclick(row(page, "made"))
    page.wait_for_selector("#files-empty:not([hidden])")
    payload = os.urandom(1_300_000)  # several write blocks
    up = {"name": "up.bin", "mimeType": "application/octet-stream"}
    page.set_input_files("#upload-input", files=[{**up, "buffer": payload}])
    page.wait_for_selector(row(page, "up.bin"))
    assert (home / "made" / "up.bin").read_bytes() == payload
    page.set_input_files("#upload-input", files=[{**up, "buffer": b"v2"}])
    page.wait_for_selector("#ask-dialog[open]")
    assert "Replace" in page.text_content("#ask-title")
    page.click("#ask-ok")
    page.wait_for_selector(row(page, "up.bin") + " .c-size:text-is('2 bytes')")
    assert (home / "made" / "up.bin").read_bytes() == b"v2"

    # Rename with F2.
    page.click(row(page, "up.bin"))
    page.keyboard.press("F2")
    page.wait_for_selector("#ask-dialog[open]")
    page.fill("#ask-input", "renamed.bin")
    page.click("#ask-ok")
    page.wait_for_selector(row(page, "renamed.bin"))
    assert (home / "made" / "renamed.bin").exists()

    # Permissions.
    if sys.platform != "win32":
        page.click("#btn-chmod")
        page.wait_for_selector("#perm-dialog[open]")
        page.fill("#perm-octal", "600")
        assert not page.is_checked("#perm-dialog input[data-bit='4']")
        page.press("#perm-octal", "Enter")
        page.wait_for_selector(row(page, "renamed.bin") + " .c-perms:has-text('-rw-------')")
        assert os.stat(home / "made" / "renamed.bin").st_mode & 0o777 == 0o600

    # Download.
    with page.expect_download() as dl:
        page.click("#btn-download")
    assert Path(dl.value.path()).read_bytes() == b"v2"
    assert dl.value.suggested_filename == "renamed.bin"

    # Delete the folder with its contents, from its parent.
    page.click("#btn-up")
    page.wait_for_selector(row(page, "made") + ".selected")
    page.keyboard.press("Delete")
    page.wait_for_selector("#ask-dialog[open]")
    assert "everything in them" in page.text_content("#ask-text")
    page.click("#ask-ok")
    page.wait_for_selector(row(page, "made"), state="detached")
    assert not (home / "made").exists()

    # Download a multi-block file.
    with page.expect_download() as dl:
        page.click(row(page, "big.bin"))
        page.click("#btn-download")
    assert Path(dl.value.path()).read_bytes() == (home / "big.bin").read_bytes()

    # Tree navigation.
    page.click("#tree .row.root")
    page.wait_for_selector(row(page, "etc"))
    page.fill("#goto-path", "~/docs")
    page.press("#goto-path", "Enter")
    page.wait_for_selector(row(page, "notes.md"))

    # Server tab.
    page.click(".tabs button[data-tab=server]")
    assert srv["fingerprint"] in page.text_content("#server-key-body")
    assert "/home/alice" in page.text_content("#server-summary")
    shot(page, "5-server")

    # Reconnecting doesn't ask about the saved key again.
    page.click("#btn-disconnect")
    page.wait_for_selector("#view-connect:not([hidden])")
    assert srv["fingerprint"] in page.text_content("#key-exception-text")
    page.fill("input[name=password]", srv["password"])
    page.click("#btn-connect")
    page.wait_for_selector("#view-browse:not([hidden])")
    assert page.locator("#key-dialog[open]").count() == 0
    assert page.errors == []


def test_cancelled_host_key_does_not_connect(page, sftp_server):
    fill_login(page, sftp_server)
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    page.click("#key-cancel")
    page.wait_for_selector("#connect-error:not([hidden])")
    assert "isn't trusted" in page.text_content("#connect-error")
    assert page.locator("#view-browse").is_hidden()


def test_changed_host_key_is_called_out(page, sftp_server):
    page.evaluate(
        "(ep) => window.__ext.storage.local.set({hostKeys: {[ep]: {sha256: 'SHA256:old', type: 'ssh-ed25519'}}})",
        f"127.0.0.1:{sftp_server['port']}",
    )
    fill_login(page, sftp_server)
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    assert "has changed" in page.text_content("#key-title")
    assert "SHA256:old" in page.text_content("#key-changed")
    page.click("#key-cancel")


def test_bad_password_shows_error(page, sftp_server):
    fill_login(page, sftp_server, password="wrong")
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    page.click("#key-continue")
    page.wait_for_selector("#connect-error:not([hidden])")
    assert "rejected the user name or password" in page.text_content("#connect-error")


def test_key_login_and_passphrase(page, sftp_server):
    page.fill("input[name=host]", f"alice@127.0.0.1:{sftp_server['port']}")
    page.locator("input[name=host]").dispatch_event("change")
    assert page.input_value("input[name=user]") == "alice"
    page.select_option("select[name=auth]", "key")
    assert page.locator("input[name=password]").is_hidden()
    page.fill("input[name=keyFile]", sftp_server["protected_key_path"])
    # The key is read before connecting, so a missing passphrase is reported
    # without contacting the server.
    page.click("#btn-connect")
    page.wait_for_selector("#connect-error:not([hidden])")
    assert "passphrase" in page.text_content("#connect-error")
    assert page.evaluate("document.activeElement.name") == "passphrase"
    page.fill("input[name=passphrase]", sftp_server["passphrase"])
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    page.click("#key-continue")
    page.wait_for_selector("#view-browse:not([hidden])")
    assert "Private key" in page.text_content("#server-summary")


def test_read_only_hides_changes(page, sftp_server):
    fill_login(page, sftp_server)
    page.check("input[name=readOnly]")
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    page.click("#key-continue")
    page.wait_for_selector(row(page, "docs"))
    assert page.locator("#status-ro").is_visible()
    for sel in ("#btn-upload", "#btn-mkdir", "#btn-rename", "#btn-delete", "#btn-chmod"):
        assert page.locator(sel).is_hidden(), sel
    assert page.locator("#btn-download").is_visible()
    page.dblclick(row(page, "docs"))
    page.dblclick(row(page, "readme.txt"))
    page.wait_for_selector("#preview-body pre")
    assert page.locator("#preview-edit").is_hidden()


def test_start_folder_and_bad_folder(page, sftp_server):
    fill_login(page, sftp_server)
    page.fill("input[name=path]", "/etc")
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    page.click("#key-continue")
    page.wait_for_selector(row(page, "motd"))
    page.fill("#goto-path", "/does/not/exist")
    page.press("#goto-path", "Enter")
    page.wait_for_selector("#files-error:not([hidden])")
    assert "No such file" in page.text_content("#files-error")


def test_omnibox_url_prefills_form(page):
    page.evaluate("location.hash = encodeURIComponent('sftp://deploy@web1.example:2222/var/www')")
    page.wait_for_function("document.querySelector('input[name=host]').value === 'web1.example'")
    assert page.input_value("input[name=port]") == "2222"
    assert page.input_value("input[name=user]") == "deploy"
    assert page.input_value("input[name=path]") == "/var/www"


@pytest.mark.parametrize(
    "error, detail",
    [
        ("Specified native messaging host not found.", "not found"),
        ("No such native application sftp_browser_host", "No such native application"),
    ],
)
def test_helper_missing_banner(page, error, detail):
    page.context.add_init_script(f"window.__nativeError = {json.dumps(error)}")
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    assert page.text_content("#setup-title") == "One more step: install the SFTP helper"
    assert detail in page.text_content("#setup-detail")
    assert "sftp-browser/releases/latest/download/get-helper.sh | sh" in page.text_content("#setup-cmd")
    assert page.errors == []


def test_setup_goes_away_once_the_helper_is_installed(page):
    page.context.add_init_script("window.__nativeError = 'Specified native messaging host not found.'")
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    page.evaluate("window.__nativeError = undefined")  # the user ran the command
    page.wait_for_selector("#setup", state="hidden", timeout=10000)
    page.wait_for_selector("#toast:has-text('helper is ready')")


def test_version_mismatch_warning(page):
    page.context.add_init_script("window.__addonVersion = '9.9.9'; window.__helperVersion = '1.0.0'")
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    assert page.text_content("#setup-title") == "Update the SFTP helper"
    assert "releases/download/v9.9.9/get-helper.sh" in page.text_content("#setup-cmd")
