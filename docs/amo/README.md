# Publishing SFTP Browser on addons.mozilla.org

The Firefox add-on ID is `sftp-browser@ericwb.github.io`.

## 1. First listed version (once)

1. Set the repository variable **`AMO_CHANNEL`** to `listed`
   (*Settings → Secrets and variables → Actions → Variables*), and add the
   `AMO_JWT_ISSUER` / `AMO_JWT_SECRET` secrets (an API key from
   <https://addons.mozilla.org/developers/addon/api/key/>).
2. Publish a release (e.g. `gh release create v1.0.0 --generate-notes`). The
   workflow submits it to AMO without waiting for the review.
3. Go to <https://addons.mozilla.org/developers/addons>, open **SFTP Browser**,
   and complete the listing from the sections below: summary, description,
   categories, homepage, support site, license (Apache-2.0), privacy policy
   ([`PRIVACY.md`](../../PRIVACY.md)), and the screenshots in
   [`screenshots/`](screenshots/). Add the **Notes to reviewer** to the
   submitted version.

   If the workflow's submission was refused because the listing wasn't
   complete yet, upload that release's unsigned
   `sftp-browser-firefox-<ver>.xpi` here instead (*Upload New Version* →
   *On this site*). It contains no minified or generated code, so answer *No*
   to the source code question.

## 2. Later versions

Nothing to do: with `AMO_CHANNEL=listed`, each release is submitted
automatically (with the version's license from [`metadata.json`](metadata.json))
and appears on AMO once Mozilla approves it.

## Screenshots

```sh
UI_VIEWPORT=1280x800 .venv-dev/bin/pytest tests/screenshots_amo.py
```

writes `docs/amo/screenshots/*.png` at the size AMO recommends, from the
throwaway test server (no real data).

---

## Listing text

**Name:** SFTP Browser

**Summary** (max 250 characters):

> Browse, upload, download and manage files on SSH/SFTP servers in a tab: folder tree, previews, text editing, permissions. Host keys are checked like ssh does.

**Categories:** Web Development

**Tags:** sftp, ssh, file manager, upload, sysadmin

**Homepage:** https://github.com/ericwb/sftp-browser

**Support site:** https://github.com/ericwb/sftp-browser/issues

**License:** Apache License 2.0

**Privacy policy:** paste [`PRIVACY.md`](../../PRIVACY.md).

**Description:**

> SFTP Browser lets you work with files on any SSH server (OpenSSH on Linux, macOS, BSD or Windows, appliances and hosted SFTP services) right in a Firefox tab.
>
> **Requires a small helper program.** Browsers don't let add-ons open SSH connections, so SFTP Browser uses a helper on your computer. After you install the add-on, it opens and shows the one command that installs the helper (macOS, Windows and Linux; no admin rights needed), then notices by itself when it's ready. The helper is open source, in the same repository as the add-on.
>
> • **Folder tree and file list** with sizes, dates, permissions and owners; sort, filter, show hidden files, follow symbolic links.
> • **Download and upload**, including drag and drop, with progress and cancel. Uploads replace a file only once they are complete.
> • **Preview** text files and images, and **edit** text files in place.
> • **New folder, rename, delete and permissions** — or turn on **read-only mode** to look around without any risk.
> • **Log in** with a password, a private key file (with or without passphrase) or your SSH agent. Saved connections never store passwords.
> • **Host keys checked like ssh does:** keys in ~/.ssh/known_hosts are trusted; any other key is shown with its fingerprint before anything secret is sent, and a changed key is called out.
>
> Type **sftp** and a space in the address bar to open a server directly, e.g. `sftp deploy@web1.example.com:/var/www`. Links like `ext+sftp://user@server/path` open it too.
>
> Source, issues and a Chrome version: https://github.com/ericwb/sftp-browser

## Notes to reviewer

> SFTP Browser needs a native messaging helper (`sftp_browser_host`), because extensions can't open SSH connections. The helper is not part of this package; it is open source in the same repository: https://github.com/ericwb/sftp-browser/tree/main/host (Python, using paramiko).
>
> To test:
> 1. Install the add-on. It opens a tab that shows the helper install command for your OS (macOS/Linux: `curl -fsSL https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.sh | sh`; Windows PowerShell: `irm https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.ps1 | iex`). It installs into the user's folder without admin rights; uninstall with `… get-helper.sh | sh -s -- --uninstall`.
> 2. When the tab says the helper is ready, connect to Rebex's public read-only test server: Server `test.rebex.net`, Port `22`, User `demo`, Authentication **Password**, Password `password`. Accept its host key when asked.
> 3. Browse the folders, double-click `readme.txt` to preview it, and download a file. (The server is read-only, so uploads and changes are refused by the server.)
>
> Permissions: `nativeMessaging` to talk to the helper; `storage` for saved connection settings (never passwords) and host keys the user chooses to trust. No remote code, analytics or data collection. The code is not minified or generated.
