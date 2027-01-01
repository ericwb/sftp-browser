"""Tests for the native host: framing, host keys, logins and file operations
against the in-process SFTP server from conftest.py."""

import base64
import io
import json
import os
import struct
import subprocess
import sys
from pathlib import Path

import pytest

import sftp_browser_host as h

HOST = Path(__file__).resolve().parent.parent / "host" / "sftp_browser_host.py"


# ---------------------------------------------------------------------------
# Framing
# ---------------------------------------------------------------------------


def frame(obj):
    data = json.dumps(obj).encode()
    return struct.pack("@I", len(data)) + data


def read_frames(raw):
    out, pos = [], 0
    while pos < len(raw):
        (n,) = struct.unpack("@I", raw[pos : pos + 4])
        out.append(json.loads(raw[pos + 4 : pos + 4 + n]))
        pos += 4 + n
    return out


def test_hello_and_unknown_op():
    stdin = io.BytesIO(frame({"id": 1, "op": "hello"}) + frame({"id": 2, "op": "nope"}))
    stdout = io.BytesIO()
    h.main(stdin, stdout)
    hello, bad = read_frames(stdout.getvalue())
    assert hello["ok"] and hello["result"]["protocol"] == 1 and hello["result"]["paramiko"]
    assert not bad["ok"] and "Unknown operation" in bad["error"]


def test_big_messages_are_chunked():
    out = io.BytesIO()
    h.write_message(out, {"id": 7, "ok": True, "result": "x" * (h.MAX_MESSAGE * 2)})
    frames = read_frames(out.getvalue())
    assert len(frames) > 1 and all(f["id"] == 7 and f["of"] == len(frames) for f in frames)
    assert all(len(json.dumps(f)) <= h.MAX_MESSAGE + 100 for f in frames)
    assert json.loads("".join(f["data"] for f in frames))["result"] == "x" * (h.MAX_MESSAGE * 2)


def test_subprocess_hello():
    out = subprocess.run(
        [sys.executable, str(HOST)], input=frame({"id": 1, "op": "hello"}), capture_output=True, timeout=60
    ).stdout
    assert read_frames(out)[0]["ok"]


def test_not_connected():
    with pytest.raises(h.HostError, match="Not connected"):
        h.handle(h.Session(), {"op": "list", "path": "/"})


# ---------------------------------------------------------------------------
# Connecting and host keys
# ---------------------------------------------------------------------------


def connect(srv, session=None, **extra):
    session = session or h.Session(known_hosts_path=srv["known_hosts"])
    req = {
        "host": srv["host"],
        "port": srv["port"],
        "user": srv["user"],
        "auth": "password",
        "password": srv["password"],
        "trustKey": srv["fingerprint"],
    }
    req.update(extra)
    info = session.connect(req)
    return session, info


@pytest.fixture
def session(sftp_server):
    s, _ = connect(sftp_server)
    yield s
    s.disconnect()


def test_unknown_host_key_is_reported_before_login(sftp_server):
    s = h.Session(known_hosts_path=sftp_server["known_hosts"])
    with pytest.raises(h.UnknownHostKey) as exc:
        s.connect({"host": "127.0.0.1", "port": sftp_server["port"], "user": "alice", "password": "wrong"})
    data = exc.value.data
    assert data["code"] == "unknown_host_key"
    assert data["endpoint"] == "127.0.0.1:%d" % sftp_server["port"]
    assert data["hostKey"]["sha256"] == sftp_server["fingerprint"]
    assert data["hostKey"]["type"] == "ssh-ed25519"
    assert data["knownHostsFingerprint"] is None
    assert s.sftp is None


def test_accepted_key_connects(sftp_server):
    s, info = connect(sftp_server)
    try:
        assert info["hostKey"]["trust"] == "exception"
        assert info["home"] == "/home/alice"
        assert info["server"] == "127.0.0.1:%d" % sftp_server["port"]
        assert info["serverVersion"].startswith("SSH-2.0-")
        assert info["cipher"] and info["hostKey"]["type"] == "ssh-ed25519"
        assert h.handle(s, {"op": "server"})["user"] == "alice"
    finally:
        s.disconnect()


def test_wrong_accepted_key_is_refused(sftp_server):
    with pytest.raises(h.UnknownHostKey):
        connect(sftp_server, trustKey="SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")


def test_known_hosts(sftp_server, tmp_path):
    key = sftp_server["host_key"]
    kh = tmp_path / "known_hosts"
    name = "[127.0.0.1]:%d" % sftp_server["port"]
    kh.write_text("%s %s %s\n" % (name, key.get_name(), key.get_base64()))
    s, info = connect(sftp_server, h.Session(known_hosts_path=str(kh)), trustKey=None)
    assert info["hostKey"]["trust"] == "known_hosts"
    s.disconnect()

    # A different key recorded for the host: reported as a change.
    from conftest import _gen_ed25519

    other = h.paramiko.Ed25519Key(filename=str(_gen_ed25519(tmp_path / "other")))
    kh.write_text("%s %s %s\n" % (name, other.get_name(), other.get_base64()))
    with pytest.raises(h.UnknownHostKey) as exc:
        connect(sftp_server, h.Session(known_hosts_path=str(kh)), trustKey=None)
    assert exc.value.data["knownHostsFingerprint"]
    assert exc.value.data["knownHostsFingerprint"] != sftp_server["fingerprint"]
    assert "CHANGED" in str(exc.value)

    # known_hosts can be ignored entirely.
    with pytest.raises(h.UnknownHostKey) as exc:
        connect(sftp_server, h.Session(known_hosts_path=str(kh)), trustKey=None, knownHosts=False)
    assert exc.value.data["knownHostsFingerprint"] is None


def test_known_hosts_name():
    assert h.known_hosts_name("example.com", 22) == "example.com"
    assert h.known_hosts_name("example.com", 2222) == "[example.com]:2222"


def test_bad_password(sftp_server):
    with pytest.raises(h.HostError, match="rejected the user name or password"):
        connect(sftp_server, password="nope")


def test_keyboard_interactive_fallback(sftp_server):
    s, info = connect(sftp_server, user="kbd")
    assert info["user"] == "kbd"
    s.disconnect()


def test_key_login(sftp_server):
    s, _ = connect(sftp_server, auth="key", keyFile=sftp_server["key_path"], password=None)
    assert h.handle(s, {"op": "realpath", "path": "."})["path"] == "/home/alice"
    s.disconnect()


def test_protected_key(sftp_server):
    with pytest.raises(h.HostError) as exc:
        connect(sftp_server, auth="key", keyFile=sftp_server["protected_key_path"])
    assert exc.value.data["code"] == "passphrase_required"
    with pytest.raises(h.HostError) as exc:
        connect(sftp_server, auth="key", keyFile=sftp_server["protected_key_path"], passphrase="wrong")
    assert exc.value.data["code"] == "passphrase_required"
    s, _ = connect(
        sftp_server, auth="key", keyFile=sftp_server["protected_key_path"], passphrase=sftp_server["passphrase"]
    )
    s.disconnect()


def test_key_is_encrypted(sftp_server, tmp_path):
    assert h.key_is_encrypted(sftp_server["protected_key_path"])
    assert not h.key_is_encrypted(sftp_server["key_path"])
    pem = tmp_path / "legacy"
    pem.write_text("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nAAAA\n-----END RSA PRIVATE KEY-----\n")
    assert h.key_is_encrypted(str(pem))
    assert not h.key_is_encrypted(str(tmp_path / "missing"))


def test_missing_key_file(sftp_server, tmp_path):
    with pytest.raises(h.HostError, match="no private key file"):
        connect(sftp_server, auth="key", keyFile=str(tmp_path / "nope"))


def test_connection_refused(sftp_server):
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with pytest.raises(h.HostError, match="Nothing is accepting connections"):
        connect(sftp_server, port=port)


def test_not_an_ssh_server(sftp_server, not_ssh):
    with pytest.raises(h.HostError, match="didn't answer like an SSH server"):
        connect(sftp_server, port=not_ssh, timeout=5)


def test_required_fields():
    s = h.Session()
    with pytest.raises(h.HostError, match="host name"):
        s.connect({"user": "x"})
    with pytest.raises(h.HostError, match="user name"):
        s.connect({"host": "x"})
    with pytest.raises(h.HostError, match="authentication method"):
        s.connect({"host": "x", "user": "y", "auth": "telepathy"})


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------


def test_list(session):
    res = h.handle(session, {"op": "list", "path": "/home/alice"})
    assert res["path"] == "/home/alice"
    names = [e["name"] for e in res["entries"]]
    # Folders (and links to folders) first, then files, by name.
    dirs = [e["name"] for e in res["entries"] if e["kind"] == "dir" or e.get("targetKind") == "dir"]
    assert names[: len(dirs)] == dirs
    assert {"docs", "empty", "bulk", ".profile", "big.bin"} <= set(names)
    big = next(e for e in res["entries"] if e["name"] == "big.bin")
    assert big["kind"] == "file" and big["size"] == 2 * 1024 * 1024 and big["perms"].startswith("-")
    assert isinstance(big["mtime"], int)


@pytest.mark.skipif(not hasattr(os, "symlink") or sys.platform == "win32", reason="symlinks")
def test_symlinks(session):
    entries = {e["name"]: e for e in h.handle(session, {"op": "list", "path": "/home/alice"})["entries"]}
    assert entries["docs-link"]["kind"] == "link"
    assert entries["docs-link"]["target"] == "docs"
    assert entries["docs-link"]["targetKind"] == "dir"
    assert entries["dangling"]["targetKind"] is None


def test_list_errors(session):
    with pytest.raises(h.HostError, match="No such file"):
        h.handle(session, {"op": "list", "path": "/nope"})


def test_stat(session):
    e = h.handle(session, {"op": "stat", "path": "/home/alice/docs/notes.md"})
    assert e["path"] == "/home/alice/docs/notes.md" and e["name"] == "notes.md"
    if sys.platform != "win32":
        assert e["mode"] == 0o640 and e["perms"] == "-rw-r-----"


def download(session, path, length=h.MAX_READ, **extra):
    opened = h.handle(session, {"op": "openRead", "path": path, **extra})
    data = b""
    while True:
        r = h.handle(session, {"op": "read", "handle": opened["handle"], "length": length})
        data += base64.b64decode(r["data"])
        if r["eof"]:
            break
    h.handle(session, {"op": "close", "handle": opened["handle"]})
    return opened, data


def test_download(session, sftp_server):
    opened, data = download(session, "/home/alice/big.bin")
    assert opened["size"] == len(data) == 2 * 1024 * 1024
    assert data == (sftp_server["root"] / "home/alice/big.bin").read_bytes()


def test_read_replies_fit_in_a_message(session):
    opened = h.handle(session, {"op": "openRead", "path": "/home/alice/big.bin"})
    out = io.BytesIO()
    h.write_message(out, {"id": 1, "ok": True, "result": h.handle(session, {"op": "read", "handle": opened["handle"]})})
    assert len(read_frames(out.getvalue())) == 1  # no chunking needed
    h.handle(session, {"op": "close", "handle": opened["handle"]})


def test_preview_limit(session):
    _, data = download(session, "/home/alice/big.bin", length=1000, limit=1000)
    assert len(data) >= 1000


def test_open_read_folder(session):
    with pytest.raises(h.HostError, match="is a folder"):
        h.handle(session, {"op": "openRead", "path": "/home/alice/docs"})


def test_closed_handle(session):
    with pytest.raises(h.HostError, match="no longer open"):
        h.handle(session, {"op": "read", "handle": "nope"})


# ---------------------------------------------------------------------------
# Changes
# ---------------------------------------------------------------------------


def upload(session, path, data, overwrite=False, abort=False):
    opened = h.handle(session, {"op": "openWrite", "path": path, "overwrite": overwrite})
    for i in range(0, len(data), 100_000):
        chunk = base64.b64encode(data[i : i + 100_000]).decode()
        h.handle(session, {"op": "write", "handle": opened["handle"], "data": chunk})
    return h.handle(session, {"op": "close", "handle": opened["handle"], "abort": abort})


@pytest.mark.parametrize("abort_second_first", [False, True])
def test_overlapping_uploads_have_independent_staging(session, sftp_server, abort_second_first):
    path = sftp_server["root"] / "home/alice/shared.txt"
    dest = {"path": "/home/alice/shared.txt"}
    first = session.open_write(dest)
    session.write({**first, "data": base64.b64encode(b"first").decode()})
    second = session.open_write(dest)
    session.write({**second, "data": base64.b64encode(b"second").decode()})

    if abort_second_first:
        session.close_handle({**second, "abort": True})
    session.close_handle(first)
    if not abort_second_first:
        session.close_handle({**second, "abort": True})

    assert path.read_bytes() == b"first"
    assert not any(p.name.endswith(h.PART_SUFFIX) for p in path.parent.iterdir())
    path.unlink()


def test_upload(session, sftp_server):
    root = sftp_server["root"] / "home/alice"
    data = os.urandom(350_000)
    res = upload(session, "/home/alice/up.bin", data)
    assert res["entry"]["size"] == len(data)
    assert (root / "up.bin").read_bytes() == data
    assert not any(p.name.endswith(h.PART_SUFFIX) for p in root.iterdir())

    with pytest.raises(h.HostError) as exc:
        upload(session, "/home/alice/up.bin", b"again")
    assert exc.value.data["code"] == "exists"

    upload(session, "/home/alice/up.bin", b"replaced", overwrite=True)
    assert (root / "up.bin").read_bytes() == b"replaced"

    res = upload(session, "/home/alice/aborted.bin", b"partial", abort=True)
    assert res["aborted"] and not (root / "aborted.bin").exists()
    assert not any(p.name.endswith(h.PART_SUFFIX) for p in root.iterdir())
    (root / "up.bin").unlink()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permissions")
def test_overwrite_keeps_permissions(session, sftp_server):
    path = sftp_server["root"] / "home/alice/script.sh"
    path.write_text("#!/bin/sh\n")
    os.chmod(path, 0o750)
    upload(session, "/home/alice/script.sh", b"#!/bin/sh\necho hi\n", overwrite=True)
    assert os.stat(path).st_mode & 0o777 == 0o750
    path.unlink()


def test_failed_replacement_preserves_original(session, sftp_server, monkeypatch):
    path = sftp_server["root"] / "home/alice/original.txt"
    path.write_bytes(b"original")

    def fail(*args):
        raise IOError("rename failed")

    monkeypatch.setattr(session.sftp, "posix_rename", fail)
    monkeypatch.setattr(session.sftp, "rename", fail)
    with pytest.raises(h.HostError, match="rename failed"):
        upload(session, "/home/alice/original.txt", b"replacement", overwrite=True)
    assert path.read_bytes() == b"original"
    assert not any(p.name.endswith(h.PART_SUFFIX) for p in path.parent.iterdir())
    path.unlink()


def test_upload_does_not_replace_a_late_arrival(session, sftp_server):
    path = sftp_server["root"] / "home/alice/late.txt"
    opened = session.open_write({"path": "/home/alice/late.txt"})
    path.write_bytes(b"created during upload")
    with pytest.raises(h.HostError):
        session.close_handle(opened)
    assert path.read_bytes() == b"created during upload"
    path.unlink()


def test_mkdir_rename_chmod_remove(session, sftp_server):
    root = sftp_server["root"] / "home/alice"
    e = h.handle(session, {"op": "mkdir", "path": "/home/alice/work"})
    assert e["kind"] == "dir"
    upload(session, "/home/alice/work/a.txt", b"a")
    h.handle(session, {"op": "mkdir", "path": "/home/alice/work/sub"})
    upload(session, "/home/alice/work/sub/b.txt", b"b")

    with pytest.raises(h.HostError, match="already exists"):
        h.handle(session, {"op": "mkdir", "path": "/home/alice/work"})

    e = h.handle(session, {"op": "rename", "from": "/home/alice/work/a.txt", "to": "/home/alice/work/c.txt"})
    assert e["name"] == "c.txt" and (root / "work/c.txt").exists()
    with pytest.raises(h.HostError) as exc:
        h.handle(session, {"op": "rename", "from": "/home/alice/work/c.txt", "to": "/home/alice/work/sub"})
    assert exc.value.data["code"] == "exists"

    if sys.platform != "win32":
        e = h.handle(session, {"op": "chmod", "path": "/home/alice/work/c.txt", "mode": 0o600})
        assert e["perms"] == "-rw-------"
    with pytest.raises(h.HostError, match="octal"):
        h.handle(session, {"op": "chmod", "path": "/home/alice/work/c.txt", "mode": "rwx"})

    with pytest.raises(h.HostError) as exc:
        h.handle(session, {"op": "remove", "paths": ["/home/alice/work"]})
    assert exc.value.data["code"] == "not_empty"
    res = h.handle(session, {"op": "remove", "paths": ["/home/alice/work"], "recursive": True})
    assert res["removed"] == 4 and not (root / "work").exists()


def test_remove_refuses_root(session):
    with pytest.raises(h.HostError, match="Refusing"):
        h.handle(session, {"op": "remove", "paths": ["/"], "recursive": True})


def test_read_only(sftp_server):
    s, info = connect(sftp_server, readOnly=True)
    try:
        assert info["readOnly"]
        h.handle(s, {"op": "list", "path": "/home/alice"})
        for op in (
            {"op": "mkdir", "path": "/home/alice/x"},
            {"op": "openWrite", "path": "/home/alice/x"},
            {"op": "rename", "from": "/home/alice/big.bin", "to": "/home/alice/x"},
            {"op": "chmod", "path": "/home/alice/big.bin", "mode": 0o600},
            {"op": "remove", "paths": ["/home/alice/big.bin"]},
        ):
            with pytest.raises(h.HostError, match="read-only"):
                h.handle(s, op)
    finally:
        s.disconnect()


def test_disconnect_closes_handles(sftp_server):
    s, _ = connect(sftp_server)
    opened = h.handle(s, {"op": "openRead", "path": "/home/alice/big.bin"})
    s.disconnect()
    assert not s.handles
    with pytest.raises(h.HostError):
        h.handle(s, {"op": "read", "handle": opened["handle"]})


def test_explain_io_error():
    import errno

    assert h.explain_io_error(IOError(errno.EACCES, "x"), "/p") == "Permission denied: /p"
    assert h.explain_io_error(IOError("Failure")) == "Failure"
