"""Test fixtures: a throwaway SSH/SFTP server, in-process, built on paramiko.

The server serves a temporary directory (its "/" is that directory) and
accepts:

- user `alice`, password `s3cret!` (password and keyboard-interactive)
- user `kbd`, password `s3cret!` (keyboard-interactive only, like many PAM setups)
- user `alice` with the test's Ed25519 key (`client_key`, also written
  passphrase-protected as `client_key_protected`)

No external sshd is needed, so these tests run on every OS.
"""

import os
import socket
import sys
import threading
from pathlib import Path

import paramiko
import pytest
from paramiko.sftp import SFTP_FAILURE, SFTP_OK
from paramiko.sftp_attr import SFTPAttributes
from paramiko.sftp_handle import SFTPHandle
from paramiko.sftp_server import SFTPServer
from paramiko.sftp_si import SFTPServerInterface

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))

USER = "alice"
PASSWORD = "s3cret!"
KEY_PASSPHRASE = "open sesame"


# ---------------------------------------------------------------------------
# SFTP over a local directory
# ---------------------------------------------------------------------------


class StubHandle(SFTPHandle):
    def stat(self):
        try:
            return SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)

    def chattr(self, attr):
        try:
            SFTPServer.set_file_attr(self.filename, attr)
            return SFTP_OK
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)


class StubSFTP(SFTPServerInterface):
    ROOT = None  # set per server

    def _real(self, path):
        return os.path.join(self.ROOT, self.canonicalize(path).lstrip("/"))

    def canonicalize(self, path):
        import posixpath

        if not path.startswith("/"):
            path = "/home/alice/" + path if path not in (".", "") else "/home/alice"
        return posixpath.normpath(path) if path != "/" else "/"

    def list_folder(self, path):
        real = self._real(path)
        try:
            out = []
            for name in os.listdir(real):
                attr = SFTPAttributes.from_stat(os.lstat(os.path.join(real, name)))
                attr.filename = name
                out.append(attr)
            return out
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)

    def stat(self, path):
        try:
            return SFTPAttributes.from_stat(os.stat(self._real(path)))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)

    def lstat(self, path):
        try:
            return SFTPAttributes.from_stat(os.lstat(self._real(path)))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)

    def open(self, path, flags, attr):
        real = self._real(path)
        try:
            binary = getattr(os, "O_BINARY", 0)
            fd = os.open(real, flags | binary, 0o666)
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        if (flags & os.O_CREAT) and attr is not None:
            attr._flags &= ~attr.FLAG_PERMISSIONS
            SFTPServer.set_file_attr(real, attr)
        if flags & os.O_WRONLY:
            mode = "ab" if flags & os.O_APPEND else "wb"
        elif flags & os.O_RDWR:
            mode = "a+b" if flags & os.O_APPEND else "r+b"
        else:
            mode = "rb"
        try:
            f = os.fdopen(fd, mode)
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        h = StubHandle(flags)
        h.filename = real
        h.readfile = f
        h.writefile = f
        return h

    def remove(self, path):
        try:
            os.remove(self._real(path))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def rename(self, oldpath, newpath):
        new = self._real(newpath)
        if os.path.exists(new):
            return SFTP_FAILURE
        try:
            os.rename(self._real(oldpath), new)
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def posix_rename(self, oldpath, newpath):
        try:
            os.replace(self._real(oldpath), self._real(newpath))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def mkdir(self, path, attr):
        try:
            os.mkdir(self._real(path))
            if attr is not None:
                SFTPServer.set_file_attr(self._real(path), attr)
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def rmdir(self, path):
        try:
            os.rmdir(self._real(path))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def chattr(self, path, attr):
        try:
            SFTPServer.set_file_attr(self._real(path), attr)
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def symlink(self, target_path, path):
        try:
            os.symlink(target_path, self._real(path))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        return SFTP_OK

    def readlink(self, path):
        try:
            target = os.readlink(self._real(path))
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)
        if target.startswith(self.ROOT):
            target = target[len(self.ROOT):] or "/"
        return target


# ---------------------------------------------------------------------------
# SSH server
# ---------------------------------------------------------------------------


class Auth(paramiko.ServerInterface):
    def __init__(self, client_pub):
        self.client_pub = client_pub

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def get_allowed_auths(self, username):
        if username == "kbd":
            return "keyboard-interactive"
        return "password,publickey,keyboard-interactive"

    def check_auth_password(self, username, password):
        ok = username == USER and password == PASSWORD
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        ok = username == USER and key.asbytes() == self.client_pub.asbytes()
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def check_auth_interactive(self, username, submethods):
        if username not in (USER, "kbd"):
            return paramiko.AUTH_FAILED
        q = paramiko.InteractiveQuery("", "")
        q.add_prompt("Password: ", False)
        return q

    def check_auth_interactive_response(self, responses):
        return paramiko.AUTH_SUCCESSFUL if list(responses) == [PASSWORD] else paramiko.AUTH_FAILED


class SftpServer:
    def __init__(self, root, host_key, client_pub):
        self.root = str(root)
        self.host_key = host_key
        self.client_pub = client_pub
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(20)
        self.port = self.sock.getsockname()[1]
        self.transports = []
        self.stopping = False
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        stub = type("Stub", (StubSFTP,), {"ROOT": self.root})
        while not self.stopping:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            t = paramiko.Transport(conn)
            t.add_server_key(self.host_key)
            t.set_subsystem_handler("sftp", SFTPServer, stub)
            try:
                t.start_server(server=Auth(self.client_pub))
            except (paramiko.SSHException, EOFError, OSError):
                continue
            self.transports.append(t)

    def close(self):
        self.stopping = True
        self.sock.close()
        for t in self.transports:
            t.close()


def _not_ssh_server():
    """A TCP server that answers with something other than an SSH banner."""
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(5)

    def serve():
        while True:
            try:
                c, _ = sock.accept()
            except OSError:
                return
            try:
                c.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
            finally:
                c.close()

    threading.Thread(target=serve, daemon=True).start()
    return sock


@pytest.fixture(scope="session")
def keys(tmp_path_factory):
    d = tmp_path_factory.mktemp("keys")
    host_key = paramiko.Ed25519Key(filename=str(_gen_ed25519(d / "host")))
    client_path = _gen_ed25519(d / "client")
    protected = _gen_ed25519(d / "client_protected", passphrase=KEY_PASSPHRASE, same_as=client_path)
    client = paramiko.Ed25519Key(filename=str(client_path))
    return {"host": host_key, "client": client, "client_path": str(client_path), "protected_path": str(protected)}


def _gen_ed25519(path, passphrase=None, same_as=None):
    """Write an OpenSSH-format Ed25519 private key (paramiko can't generate them)."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    if same_as is not None:
        key = serialization.load_ssh_private_key(Path(same_as).read_bytes(), password=None)
    else:
        key = Ed25519PrivateKey.generate()
    enc = (
        serialization.BestAvailableEncryption(passphrase.encode())
        if passphrase
        else serialization.NoEncryption()
    )
    Path(path).write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.OpenSSH, enc))
    os.chmod(path, 0o600)
    return Path(path)


@pytest.fixture(scope="session")
def sftp_server(tmp_path_factory, keys):
    root = tmp_path_factory.mktemp("sftproot")
    populate(root)
    server = SftpServer(root, keys["host"], keys["client"])
    from sftp_browser_host import sha256_fingerprint

    known = tmp_path_factory.mktemp("ssh") / "known_hosts"
    known.write_text("")
    info = {
        "host": "127.0.0.1",
        "port": server.port,
        "root": root,
        "user": USER,
        "password": PASSWORD,
        "fingerprint": sha256_fingerprint(keys["host"]),
        "host_key": keys["host"],
        "known_hosts": str(known),
        "key_path": keys["client_path"],
        "protected_key_path": keys["protected_path"],
        "passphrase": KEY_PASSPHRASE,
    }
    yield info
    server.close()


@pytest.fixture
def not_ssh():
    sock = _not_ssh_server()
    yield sock.getsockname()[1]
    sock.close()


def populate(root):
    """Seed the served directory."""
    home = root / "home" / "alice"
    (home / "docs").mkdir(parents=True)
    (home / "docs" / "readme.txt").write_text("Hello from SFTP Browser.\nSecond line: ünïcödé\n", encoding="utf-8")
    (home / "docs" / "notes.md").write_text("# Notes\n\n- one\n- two\n")
    (home / "empty").mkdir()
    (home / ".profile").write_text("export PATH=$HOME/bin:$PATH\n")
    (home / "big.bin").write_bytes(bytes(range(256)) * 8192)  # 2 MiB: several read blocks
    (home / "photo.png").write_bytes(
        bytes.fromhex(
            "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
            "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201"
            "6a7f0bd90000000049454e44ae426082"
        )
    )
    (home / "bulk").mkdir()
    for i in range(300):
        (home / "bulk" / ("file%03d.txt" % i)).write_text("file %d\n" % i)
    (root / "etc").mkdir()
    (root / "etc" / "motd").write_text("Welcome\n")
    os.chmod(home / "docs" / "notes.md", 0o640)
    if hasattr(os, "symlink"):
        try:
            os.symlink("docs", home / "docs-link")
            os.symlink("nowhere", home / "dangling")
        except OSError:  # Windows without symlink rights
            pass


@pytest.fixture
def fresh_files(sftp_server):
    """Restore the served directory to its seeded state (for tests that change it)."""
    import shutil

    root = sftp_server["root"]
    for child in root.iterdir():
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()
    populate(root)
    return sftp_server
