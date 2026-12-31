# SFTP Browser

A browser extension for browsing and managing files on SSH/SFTP servers in a
browser tab. It works in **Firefox** and in **Chrome** and other
Chromium-based browsers (Chromium, Microsoft Edge, Brave, Vivaldi).

- **Folder tree and file list**, with sizes, dates, permissions and owners.
  Sort by any column, filter by name, and show or hide dot files. Symbolic
  links show their target, and broken links are marked.
- **Download** files, and **upload** them with a button or by dragging them
  onto the list. Transfers show progress and can be cancelled. Uploads go to
  a temporary name first and only replace the real file once complete, so an
  interrupted upload never leaves a half-written file behind. Replacing an
  existing file requires the server's `posix-rename@openssh.com` extension.
  If replacement fails, the original stays in place.
- **Preview** text files and images, and **edit** text files (up to 1 MiB) in
  place.
- **New folder, rename, delete** (folders with everything in them, after
  asking) and **permissions** (checkboxes, octal or `rwxr-xr-x`).
- **Logins** with a password (including keyboard-interactive), a private key
  file (OpenSSH, PEM; passphrase-protected or not) or your **SSH agent**.
- **Host keys are checked before anything secret is sent.** Keys in your
  `~/.ssh/known_hosts` are trusted. Any other key is shown to you, with its
  fingerprints, the way `ssh` asks "Are you sure you want to continue
  connecting?". A changed key is called out loudly. See
  [Host keys](#host-keys).
- **Read-only mode**, for looking around production servers without the
  risk of changing anything.
- Connections can be **saved** in the extension's storage. Passwords and
  passphrases are never stored.
- Keyboard: arrows, Enter to open, Backspace or Alt+↑ for the parent folder,
  F2 to rename, Delete to delete, Ctrl/⌘+A to select all.

SFTP Browser is a sibling of [LDAP Browser](https://github.com/ericwb/ldap-browser)
and works the same way.

## How it works

Browser extensions can't open raw TCP connections, so they can't speak SSH
themselves. The extension uses native messaging
([Firefox](https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions/Native_messaging),
[Chrome](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging))
to talk to a small local Python helper (`host/sftp_browser_host.py`, built on
[paramiko](https://www.paramiko.org/)), which makes the SSH connection:

```
browser.html ──JSON over stdio──▶ sftp_browser_host.py ──SSH/SFTP──▶ server
```

Each SFTP Browser tab starts its own helper process, so each tab has its own
connection. The helper is registered only for SFTP Browser's own extension
IDs, and the browser refuses to start it for any other extension.

## Install

1. **Add the extension.**
   - **Firefox:** install SFTP Browser from
     [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/sftp-browser@ericwb.github.io/).
     (Until the listing is live, open `sftp-browser-firefox-<ver>-signed.xpi`
     from the [latest release](https://github.com/ericwb/sftp-browser/releases/latest)
     in Firefox.)
   - **Chrome** (or Edge, Brave, …): unzip `sftp-browser-chrome-<ver>.zip` from
     the [latest release](https://github.com/ericwb/sftp-browser/releases/latest)
     somewhere permanent, open `chrome://extensions`, turn on **Developer mode**,
     click **Load unpacked**, and select the unzipped folder.

2. **Install the helper with one command.** SFTP Browser opens after you add
   it and shows this command for your system, with a **Copy** button. Paste it
   into Terminal (macOS/Linux) or PowerShell (Windows); the page notices by
   itself when the helper is ready.

   ```sh
   curl -fsSL https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.sh | sh
   ```
   ```powershell
   irm https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.ps1 | iex
   ```

   The command downloads the helper from the release that matches your
   extension, checks its SHA-256, installs it into your user folder
   (`~/Library/Application Support/SFTP Browser`, `~/.local/share/sftp-browser`
   or `%LOCALAPPDATA%\SFTP Browser`) and registers it with Firefox, Chrome
   and other Chromium-based browsers. No admin rights are needed. It uses
   your Python 3.11 or newer if you have one (and your pip settings, such as
   a company package mirror); otherwise it installs a private Python for the
   helper with a pinned, checksum-verified [uv](https://github.com/astral-sh/uv),
   without touching the rest of the system.

   When you update the extension, SFTP Browser shows the same command again
   if the helper needs updating too.

To uninstall the helper:

```sh
curl -fsSL https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.sh | sh -s -- --uninstall
```
```powershell
$env:SFTP_BROWSER_UNINSTALL = "1"; irm https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.ps1 | iex
```

### By hand

Each release also has the helper bundles the command installs:
`sftp-browser-helper-<ver>.tar.gz` (macOS/Linux) and `.zip` (Windows). Unpack
one somewhere permanent and run its `install.sh` (or
`powershell -ExecutionPolicy Bypass -File install.ps1`). This needs Python 3.11
or newer.

### From source

```sh
./install.sh          # the helper (install.ps1 on Windows)
scripts/build.sh      # assembles build/chrome and build/firefox
```

Then load `build/chrome` with **Load unpacked**, or `build/firefox/manifest.json`
from `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**.
Re-run `scripts/build.sh` after changing the code, then reload the extension.
Source builds say version 0.0.0, which marks a development build.

### Extension IDs

The helper only answers these extensions:

- **Firefox:** `sftp-browser@ericwb.github.io`
- **Chrome:** `gjlhcfldnjikofeejijlgecikfigakpn`, fixed by the public `key` in
  the Chrome manifest, so unpacked installs always get it.

If you install the Chrome extension under another ID (for example from the
Chrome Web Store, which assigns its own), re-run the installer with that ID:

```sh
./install.sh --extension-id <id>                                       # macOS / Linux
powershell -ExecutionPolicy Bypass -File install.ps1 -ExtensionId <id> # Windows
```

## Use

- Click the toolbar button to open a new SFTP Browser tab, or
- type `sftp`, then a space (or Tab in Chrome), in the address bar, then a
  server, for example `files.example.com`, `deploy@web1:/var/www` or
  `sftp://deploy@web1.example:2222/var/www`. The server, port, user and start
  folder are filled in from what you type.

### Opening servers from links (Firefox)

The Firefox add-on registers the `ext+sftp` URL scheme. Typing
`ext+sftp://deploy@web1.example:2222/var/www` in the address bar, or clicking
a link like it, opens SFTP Browser with that server filled in. The first time,
Firefox asks which application should handle the link; choose **SFTP
Browser** and tick "Always use". Plain `sftp://` links can't be claimed by an
extension in either browser.

### Host keys

SSH servers prove who they are with a host key. Before the helper sends your
password or uses your key, it checks the server's key:

1. If **Trust host keys recorded in `~/.ssh/known_hosts`** is ticked (the
   default) and the key is there, the helper connects. Hashed entries and
   `[host]:port` entries work as they do for `ssh`.
2. Otherwise SFTP Browser shows the key: its type and its SHA-256 and MD5
   fingerprints. Compare them with what the server's administrator gives
   you, or with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the
   server. Then:
   - **Cancel.** Nothing secret has been sent.
   - **Trust and continue.** Tick **Always trust this key for host:port** to
     remember it in SFTP Browser; otherwise it lasts until the tab is closed.
   - **Copy known_hosts line** to add the key to `~/.ssh/known_hosts`
     yourself, so `ssh`, `scp` and SFTP Browser all trust it.
3. If the key differs from the one in `known_hosts` or the one you trusted
   before, the dialog says so. That is what an attacker in the middle looks
   like (although a reinstalled server looks the same). Check before you
   continue.

The helper never writes to `~/.ssh/known_hosts`. Keys you trust in SFTP
Browser are shown on the connect form, with a **Forget** link. The Server
tab shows the key of the current connection, and whether it was trusted
through `known_hosts` or in SFTP Browser.

### Private keys and the agent

- **Private key file**: give the path to the key on your computer, such as
  `~/.ssh/id_ed25519`. Ed25519, ECDSA and RSA keys in OpenSSH or PEM format
  work, with or without a passphrase. The key is read by the helper on your
  computer and never leaves it; only signatures go to the server.
- **SSH agent**: uses the keys loaded in `ssh-agent` (macOS, Linux), or in
  Pageant or the Windows OpenSSH agent service.

## Development

```sh
python3 -m venv .venv-dev && .venv-dev/bin/pip install -r host/requirements.txt pytest playwright flake8
.venv-dev/bin/playwright install chromium firefox   # only for the UI and end-to-end tests
.venv-dev/bin/pytest                                # host + UI + Chrome E2E tests
node --test tests/*.test.mjs                        # path / target / mode helpers
scripts/build.sh && npx web-ext lint --source-dir build/firefox   # lint the Firefox add-on
```

The tests run their own SSH/SFTP server, in-process, built on paramiko
(`tests/conftest.py`). It serves a temporary directory and accepts password,
keyboard-interactive and public-key logins, so no `sshd` is needed and the
tests run the same on macOS, Linux and Windows.

There are two browser test suites:

- `tests/test_ui.py` serves `extension/` over HTTP with a WebExtension API shim
  that relays native messages to the real helper, then drives the page in both
  Playwright Chromium (shim as `chrome`) and Firefox (shim as `browser`). It
  covers the UI in detail: host keys, logins, browsing, preview and editing,
  uploads, downloads, rename, permissions, delete and read-only mode.
- `tests/test_chrome_e2e.py` builds the Chrome extension, loads it into a real
  Chromium with a throwaway profile, registers the helper in that profile's
  `NativeMessagingHosts`, and connects through Chrome's own native messaging.
  It checks the manifest, the fixed extension ID, the service worker,
  `chrome.storage`, and the `allowed_origins` check. It runs on macOS and
  Linux. Set `E2E_HEADED=1` to watch it.

Set `UI_SHOTS=/some/dir` to save screenshots, and `UI_SCHEME=dark` to test
dark mode. `SFTP_BROWSER_KNOWN_HOSTS` points the helper at another
`known_hosts` file (the tests use it to keep yours out of the way).

### Browser differences

Almost all of the code in `extension/` is shared. It reaches the WebExtension
API through `extension/api.js` (`browser` in Firefox, `chrome` in Chrome; both
return promises in Manifest V3). What differs lives in `platforms/<browser>/`:

| | Firefox | Chrome |
|---|---|---|
| Background | event page (`background.scripts`) | service worker (`background.service_worker`) |
| Extension ID | `browser_specific_settings.gecko.id` | derived from the manifest `key` |
| Helper manifest | `allowed_extensions: [id]` | `allowed_origins: ["chrome-extension://id/"]` |
| Helper registration | `~/Library/Application Support/Mozilla/NativeMessagingHosts`, `~/.mozilla/native-messaging-hosts`, `HKCU\Software\Mozilla\…` | one directory (or registry key) per Chromium browser |
| Why a native port closed | `port.error` | `runtime.lastError` |
| URL schemes | `ext+sftp://` via `protocol_handlers` | not available to extensions |
| Distribution | `.xpi`, signed on AMO | unpacked zip, or Chrome Web Store |

### CI and releases

- **CI** (`.github/workflows/ci.yml`) runs flake8, the JS unit tests, both
  manifests and `web-ext lint`; pytest on Python 3.11–3.15 on Ubuntu, macOS and
  Windows, plus one run with the oldest supported paramiko; the Playwright UI
  and real-Chromium tests; and the installers and one-command installers on
  all three OSes.
- **Releases** (`.github/workflows/release.yml`): publish a GitHub release with
  a tag such as `v1.2.0`. The workflow stamps that version into both
  extensions and the helper, runs the tests, builds everything with
  `scripts/package.sh`, writes SHA-256 files, attests build provenance, and
  uploads it all to the release.
- **addons.mozilla.org:** with the repository variable `AMO_CHANNEL=listed`,
  each release is submitted to the public listing (see
  [`docs/amo/README.md`](docs/amo/README.md)). With only the
  `AMO_JWT_ISSUER` / `AMO_JWT_SECRET` secrets, releases also get a
  `sftp-browser-firefox-<ver>-signed.xpi`, signed as an unlisted add-on.

A release contains:

| File | What it is |
|---|---|
| `sftp-browser-firefox-<ver>.xpi` | the Firefox add-on (unsigned) |
| `sftp-browser-firefox-<ver>-signed.xpi` | the same, signed by Mozilla (when the AMO secrets are set) |
| `sftp-browser-chrome-<ver>.zip` | the Chrome extension in a folder: unzip, then **Load unpacked**. Keeps the manifest `key`, so its ID matches the helper installer. |
| `sftp-browser-chrome-<ver>-webstore.zip` | the same without `key`, ready to upload to the Chrome Web Store |
| `sftp-browser-helper-<ver>.tar.gz` / `.zip` | the helper and its installers, for both browsers |
| `get-helper.sh` / `get-helper.ps1` | the one-command helper install for this release |

`scripts/package.sh [version]` builds the same artifacts locally into `dist/`.
The release tag is the only place a version is set; the source tree always
says `0.0.0`.

### Layout

```
extension/              shared by both browsers
  api.js                the WebExtension namespace (browser / chrome)
  browser.html/.css/.js the browser UI
  native.js             promise client for the native port (reassembles >1 MB replies)
  sftp-util.js          targets, paths, sizes, permissions, base64
  icons/                PNG icons (rendered from assets/icon.svg)
platforms/
  chrome/               manifest.json (service worker, key) + background.js
  firefox/              manifest.json (gecko ID, ext+sftp handler) + background.js
assets/icon.svg         icon source
docs/amo/               addons.mozilla.org listing text and metadata
PRIVACY.md              privacy policy
host/
  sftp_browser_host.py  the native helper (paramiko)
  requirements.txt
install.sh / install.ps1  register the helper (run from a source checkout or a bundle)
scripts/get-helper.sh / .ps1  one-command install: fetch a release's helper bundle, then install it
scripts/build.sh        assemble build/chrome and build/firefox
scripts/package.sh      release artifacts
.github/workflows/      CI, release, dependency review
tests/
```

To re-render the icons after editing `assets/icon.svg`:

```sh
for s in 16 32 48 128; do rsvg-convert -w $s -h $s assets/icon.svg -o extension/icons/icon-$s.png; done
```

### Helper protocol

The extension sends requests as `{"id": n, "op": "...", ...}` and gets back
`{"id": n, "ok": true, "result": ...}` or `{"id": n, "ok": false, "error": "..."}`.
Some errors add a `code`: `unknown_host_key` (with `endpoint`, `hostKey`
{`type`, `bits`, `sha256`, `md5`, `openssh`} and `knownHostsFingerprint` when
`known_hosts` records a different key), `passphrase_required`, `exists` and
`not_empty`. Replies over ~768 KB are split into `{"id", "chunk", "of", "data"}`
frames, because both browsers limit messages from a native host to 1 MB.
File contents travel base64-encoded in blocks of at most 512 KiB.

| op | params |
|---|---|
| `hello` | none |
| `connect` | `host, port, user, auth (password/key/agent), password, keyFile, passphrase, trustKey (SHA-256 fingerprint of an accepted host key), knownHosts, readOnly, timeout` |
| `list`, `stat`, `realpath` | `path` |
| `openRead` | `path, offset, limit` → `handle, size` |
| `read` | `handle, length` → `data` (base64), `eof` |
| `openWrite` | `path, overwrite` → `handle` (writes to a temporary name) |
| `write` | `handle, data` (base64) |
| `close` | `handle, abort` (an upload is renamed into place, or discarded with `abort`) |
| `mkdir` | `path` |
| `rename` | `from, to` (never replaces an existing name) |
| `chmod` | `path, mode` |
| `remove` | `paths[], recursive` |
| `server`, `disconnect` | none |

In read-only mode the helper refuses `openWrite`, `mkdir`, `rename`, `chmod`
and `remove` itself, not just the UI.

## License

SFTP Browser is licensed under the [Apache License 2.0](LICENSE) (`Apache-2.0`).

The helper depends on [paramiko](https://github.com/paramiko/paramiko)
(LGPL-2.1) and, through it, [cryptography](https://github.com/pyca/cryptography)
(Apache-2.0 or BSD-3-Clause), [bcrypt](https://github.com/pyca/bcrypt)
(Apache-2.0) and [PyNaCl](https://github.com/pyca/pynacl) (Apache-2.0). They
are not bundled in this repository or its releases; the installer fetches them
from PyPI into the helper's virtualenv.
