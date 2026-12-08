# SFTP Browser privacy policy

SFTP Browser (the Firefox add-on and the Chrome extension, together with
their local helper program) does not collect, store or send any data to the
developer or to any third party. It contains no analytics, tracking or
advertising.

## What it handles, and where it goes

- **Server connections.** When you connect, the server address, the user
  name, the password or key passphrase you type, and your requests go from
  the extension to the helper program on your own computer, and from there
  only to the SSH server you chose. Private key files are read by the helper
  on your computer and never sent anywhere; only signatures made with them go
  to the server. Files you browse, preview, download or upload are
  transferred only between that server and your computer.
- **Saved connections.** If you click *Save connection*, the server address,
  port, user name, authentication method, private key file path, start
  folder and the known_hosts and read-only settings are kept in the browser's
  local extension storage on your computer. Passwords and passphrases are
  never saved.
- **Host keys.** If you choose *Always trust this key*, the server's address
  and the key's type and SHA-256 fingerprint are kept in the same local
  storage. You can remove them from the connect page (*Forget*), and removing
  the extension deletes them. The helper reads `~/.ssh/known_hosts` to
  recognise servers you already trust, and never writes to it.
- **Downloads.** Files you download are saved by your browser where you
  choose; nothing is uploaded anywhere except to the server you connected to,
  and only when you upload or save a file.

## Installing the helper

The helper is installed by a command you run yourself. It downloads the
helper from this project's [releases on GitHub](https://github.com/ericwb/sftp-browser/releases),
its Python libraries from the Python Package Index (or the package mirror you
have configured), and, if your computer has no Python 3.11 or newer, a copy
of Python via [uv](https://github.com/astral-sh/uv) from GitHub. Those
services see the usual download requests (such as your IP address); SFTP
Browser itself sends them nothing else.

## Contact

Questions or concerns: open an issue at
<https://github.com/ericwb/sftp-browser/issues>.
