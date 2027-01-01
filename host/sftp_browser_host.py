#!/usr/bin/env python3
"""Native messaging host for the SFTP Browser extension (Firefox and Chrome).

Browser extensions cannot open raw TCP sockets, so this small helper speaks
SSH/SFTP on the extension's behalf. It reads length-prefixed JSON requests on
stdin and writes length-prefixed JSON responses on stdout, as described in
https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions/Native_messaging
and https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging

Each browser tab that connects gets its own host process, so one process
holds at most one SSH connection.

Host keys are checked before any credentials are sent: a key that isn't in
~/.ssh/known_hosts (or that differs from it) is reported to the extension,
which shows it to the user, and the connection only continues once the user
has accepted that exact key (by its SHA-256 fingerprint).
"""

import base64
import errno
import hashlib
import json
import os
import posixpath
import re
import socket
import stat
import struct
import sys
import traceback
import uuid

import paramiko

# Release version. The source tree always says 0.0.0 (a development build);
# scripts/package.sh replaces it with the release tag's version.
__version__ = "0.0.0"

# Oldest Python release still supported upstream (3.10 went end-of-life on
# 2026-10-01); keep in step with MIN_MINOR in install.sh / install.ps1.
MIN_PYTHON = (3, 11)

PROTOCOL_VERSION = 1
# Both browsers reject host->extension messages over 1 MB; stay well under it.
MAX_MESSAGE = 768 * 1024
# Largest block one "read" returns: base64 makes it 4/3 bigger, and the JSON
# envelope adds a little, which keeps every read reply under MAX_MESSAGE.
MAX_READ = 512 * 1024
# Uploads are written to a temporary name and renamed into place when done.
PART_SUFFIX = ".sftp-browser-part"

# ---------------------------------------------------------------------------
# Native messaging framing
# ---------------------------------------------------------------------------


def read_message(stream):
    raw_len = stream.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("@I", raw_len)
    data = stream.read(length)
    if len(data) < length:
        return None
    return json.loads(data.decode("utf-8"))


def _write_raw(stream, obj):
    data = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    stream.write(struct.pack("@I", len(data)))
    stream.write(data)
    stream.flush()


def write_message(stream, obj):
    """Write a message, splitting it into chunks if it is too big for the browser."""
    text = json.dumps(obj, separators=(",", ":"))
    if len(text.encode("utf-8")) <= MAX_MESSAGE:
        _write_raw(stream, obj)
        return
    # Chunk on characters; 4 bytes per char worst case keeps each chunk legal.
    step = MAX_MESSAGE // 4
    parts = [text[i : i + step] for i in range(0, len(text), step)]
    for index, part in enumerate(parts):
        _write_raw(
            stream,
            {"id": obj.get("id"), "chunk": index, "of": len(parts), "data": part},
        )


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class HostError(Exception):
    """An error reported to the extension. `data` adds fields to the reply."""

    def __init__(self, message, data=None):
        super().__init__(message)
        self.data = data or {}


ERRNO_TEXT = {
    errno.ENOENT: "No such file or folder",
    errno.EACCES: "Permission denied",
    errno.EPERM: "Operation not permitted",
    errno.EEXIST: "Already exists",
    errno.ENOTEMPTY: "The folder isn't empty",
    errno.EISDIR: "Is a folder",
    errno.ENOTDIR: "Not a folder",
}


def explain_io_error(exc, path=None):
    """Turn an SFTP status error into a short sentence."""
    code = getattr(exc, "errno", None)
    text = ERRNO_TEXT.get(code) or getattr(exc, "strerror", None) or str(exc) or type(exc).__name__
    if path:
        return "%s: %s" % (text, path)
    return text


def explain_connect_error(exc, host, port):
    """Turn socket and SSH errors into advice a person can act on."""
    raw = "%s: %s" % (type(exc).__name__, exc)
    text = raw.lower()
    tried = "Tried SSH to %s on port %d." % (host, port)
    if isinstance(exc, socket.gaierror) or "nodename nor servname" in text or "name or service not known" in text:
        hint = "Couldn't resolve the server name. Check its spelling and that you're on the right network or VPN."
    elif isinstance(exc, ConnectionRefusedError) or "connection refused" in text:
        hint = "Nothing is accepting connections there. Check the port (SSH normally uses 22)."
    elif isinstance(exc, (socket.timeout, TimeoutError)) or "timed out" in text:
        hint = "The connection timed out. Check the host name, the port, and any firewall or VPN in between."
    elif "protocol banner" in text:
        hint = "The server didn't answer like an SSH server. Check that this port runs SSH."
    elif "incompatible ssh" in text or "no acceptable" in text or "negotiat" in text:
        hint = "The server and the helper have no key exchange, cipher or host key algorithm in common."
    else:
        return raw
    return "%s %s\n\nDetails: %s" % (tried, hint, raw)


# ---------------------------------------------------------------------------
# Host keys
# ---------------------------------------------------------------------------


def sha256_fingerprint(key):
    """OpenSSH-style SHA-256 fingerprint, e.g. SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU."""
    digest = hashlib.sha256(key.asbytes()).digest()
    return "SHA256:" + base64.b64encode(digest).decode("ascii").rstrip("=")


def md5_fingerprint(key):
    return "MD5:" + ":".join("%02x" % b for b in hashlib.md5(key.asbytes()).digest())


def known_hosts_name(host, port):
    """How OpenSSH names a host in known_hosts."""
    return host if port == 22 else "[%s]:%d" % (host, port)


def load_known_hosts(path=None):
    keys = paramiko.HostKeys()
    path = path or os.path.expanduser("~/.ssh/known_hosts")
    try:
        keys.load(path)
    except (OSError, IOError):
        pass
    except Exception:  # a malformed line shouldn't stop the connection
        traceback.print_exc(file=sys.stderr)
    return keys


def describe_key(key):
    return {
        "type": key.get_name(),
        "bits": key.get_bits() or None,
        "sha256": sha256_fingerprint(key),
        "md5": md5_fingerprint(key),
        "openssh": "%s %s" % (key.get_name(), key.get_base64()),
    }


def check_host_key(key, host, port, trusted=None, known_hosts=None):
    """Decide whether to trust the server's host key.

    Returns "known_hosts" (matches ~/.ssh/known_hosts) or "exception" (the
    user accepted this exact key), or raises UnknownHostKey.
    """
    fp = sha256_fingerprint(key)
    name = known_hosts_name(host, port)
    known = known_hosts.lookup(name) if known_hosts is not None else None
    recorded = known.get(key.get_name()) if known else None
    if recorded is not None and recorded.asbytes() == key.asbytes():
        return "known_hosts"
    if trusted and trusted == fp:
        return "exception"
    previous = None
    if recorded is not None:
        previous = sha256_fingerprint(recorded)
    raise UnknownHostKey(host, port, key, previous)


def key_is_encrypted(path):
    """Whether a private key file is passphrase-protected (OpenSSH or PEM format)."""
    try:
        with open(path, "rb") as f:
            text = f.read(64 * 1024).decode("ascii", "replace")
    except OSError:
        return False
    if "Proc-Type: 4,ENCRYPTED" in text or "BEGIN ENCRYPTED PRIVATE KEY" in text:
        return True
    m = re.search(r"-----BEGIN OPENSSH PRIVATE KEY-----(.*?)-----END", text, re.S)
    if not m:
        return False
    try:
        blob = base64.b64decode("".join(m.group(1).split()))
    except ValueError:
        return False
    magic = b"openssh-key-v1\0"
    if not blob.startswith(magic) or len(blob) < len(magic) + 4:
        return False
    (n,) = struct.unpack(">I", blob[len(magic) : len(magic) + 4])
    cipher = blob[len(magic) + 4 : len(magic) + 4 + n]
    return cipher != b"none"


class UnknownHostKey(HostError):
    """The server's host key isn't known; carries it for the user to review."""

    def __init__(self, host, port, key, known_fingerprint=None):
        endpoint = "%s:%d" % (host, port)
        if known_fingerprint:
            message = (
                "The host key of %s has CHANGED since it was recorded in ~/.ssh/known_hosts "
                "(was %s, now %s). Someone could be intercepting the connection, or the "
                "server was reinstalled." % (endpoint, known_fingerprint, sha256_fingerprint(key))
            )
        else:
            message = "The host key of %s isn't known yet (%s)." % (endpoint, sha256_fingerprint(key))
        super().__init__(
            message,
            {
                "code": "unknown_host_key",
                "endpoint": endpoint,
                "hostKey": describe_key(key),
                "knownHostsFingerprint": known_fingerprint,
            },
        )


# ---------------------------------------------------------------------------
# Directory entries
# ---------------------------------------------------------------------------


def kind_of(mode):
    if mode is None:
        return "other"
    if stat.S_ISDIR(mode):
        return "dir"
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISLNK(mode):
        return "link"
    return "other"


def _owner_group(longname):
    """Owner and group names from an `ls -l` style longname, if the server sent one."""
    parts = (longname or "").split(None, 8)
    if len(parts) >= 9 and parts[0][:1] in "-dlcbps":
        return parts[2], parts[3]
    return None, None


def encode_attrs(name, attr, path=None):
    mode = attr.st_mode
    owner, group = _owner_group(getattr(attr, "longname", None))
    out = {
        "name": name,
        "kind": kind_of(mode),
        "size": attr.st_size,
        "mtime": attr.st_mtime,
        "mode": stat.S_IMODE(mode) if mode is not None else None,
        "perms": stat.filemode(mode) if mode is not None else None,
        "uid": attr.st_uid,
        "gid": attr.st_gid,
        "owner": owner,
        "group": group,
    }
    if path is not None:
        out["path"] = path
    return out


def join(directory, name):
    return posixpath.join(directory or "/", name)


# ---------------------------------------------------------------------------
# SFTP session
# ---------------------------------------------------------------------------


class Session:
    def __init__(self, known_hosts_path=None):
        self.transport = None
        self.sftp = None
        self.info = None
        self.read_only = False
        self.handles = {}
        self.known_hosts_path = known_hosts_path

    # -- connection --------------------------------------------------------

    def connect(self, req):
        self.disconnect()
        host = (req.get("host") or "").strip()
        if not host:
            raise HostError("A server host name is required.")
        user = (req.get("user") or "").strip()
        if not user:
            raise HostError("A user name is required.")
        port = int(req.get("port") or 22)
        timeout = float(req.get("timeout") or 15)
        auth = req.get("auth", "password")
        if auth not in ("password", "key", "agent"):
            raise HostError("Unknown authentication method: %s" % auth)
        trusted = (req.get("trustKey") or "").strip() or None
        use_known_hosts = req.get("knownHosts", True) is not False

        # Load the private key before connecting, so a wrong path or a
        # missing passphrase is reported without touching the network.
        pkey = self._load_key(req) if auth == "key" else None

        transport = None
        try:
            sock = socket.create_connection((host, port), timeout=timeout)
            transport = paramiko.Transport(sock)
            transport.banner_timeout = timeout
            transport.auth_timeout = timeout
            transport.start_client(timeout=timeout)
            key = transport.get_remote_server_key()
            known = load_known_hosts(self.known_hosts_path) if use_known_hosts else None
            # Raises UnknownHostKey before anything secret is sent.
            trust = check_host_key(key, host, port, trusted, known)
            self._authenticate(transport, auth, user, req.get("password") or "", pkey)
            sftp = paramiko.SFTPClient.from_transport(transport)
            sftp.get_channel().settimeout(max(timeout, 60))
            home = sftp.normalize(".")
        except HostError:
            self._close_transport(transport)
            raise
        except paramiko.AuthenticationException:
            self._close_transport(transport)
            raise
        except (OSError, paramiko.SSHException, EOFError) as exc:
            self._close_transport(transport)
            raise HostError(explain_connect_error(exc, host, port)) from exc

        transport.set_keepalive(30)
        self.transport = transport
        self.sftp = sftp
        self.read_only = bool(req.get("readOnly"))
        hostkey = describe_key(key)
        hostkey["trust"] = trust
        self.info = {
            "server": "%s:%d" % (host, port),
            "host": host,
            "port": port,
            "user": user,
            "auth": auth,
            "home": home,
            "serverVersion": transport.remote_version,
            "clientVersion": transport.local_version,
            "cipher": getattr(transport, "remote_cipher", None),
            "mac": getattr(transport, "remote_mac", None),
            "compression": getattr(transport, "remote_compression", None),
            "hostKey": hostkey,
            "readOnly": self.read_only,
        }
        return self.info

    @staticmethod
    def _load_key(req):
        path = os.path.expanduser((req.get("keyFile") or "").strip())
        if not path:
            raise HostError("Give the path of your private key file (for example ~/.ssh/id_ed25519).")
        passphrase = req.get("passphrase") or None
        try:
            # Bytes: OpenSSH-format keys go straight to `cryptography`, which
            # needs them. Positional: paramiko 5 renamed the argument.
            return paramiko.PKey.from_path(path, passphrase.encode("utf-8") if passphrase else None)
        except FileNotFoundError:
            raise HostError("There is no private key file at %s." % path)
        except PermissionError:
            raise HostError("The helper can't read %s (permission denied)." % path)
        except IsADirectoryError:
            raise HostError("%s is a folder, not a private key file." % path)
        except (paramiko.SSHException, ValueError, TypeError) as exc:
            if key_is_encrypted(path):
                if passphrase:
                    raise HostError("The passphrase for %s is wrong." % path, {"code": "passphrase_required"})
                raise HostError(
                    "The key %s is protected by a passphrase. Enter it under \"Key passphrase\"." % path,
                    {"code": "passphrase_required"},
                )
            raise HostError("Couldn't read the private key %s: %s" % (path, exc or type(exc).__name__))

    @staticmethod
    def _authenticate(transport, auth, user, password, pkey):
        try:
            if auth == "password":
                try:
                    transport.auth_password(user, password)
                except paramiko.BadAuthenticationType as exc:
                    if "keyboard-interactive" not in exc.allowed_types:
                        raise
                    # Many servers only offer passwords through keyboard-interactive.
                    transport.auth_interactive(user, lambda _t, _i, prompts: [password for _ in prompts])
            elif auth == "key":
                transport.auth_publickey(user, pkey)
            else:
                agent = paramiko.Agent()
                try:
                    keys = agent.get_keys()
                    if not keys:
                        raise HostError(
                            "The SSH agent has no keys (or isn't running). Add one with ssh-add, or choose "
                            "\"Private key file\"."
                        )
                    last = None
                    for k in keys:
                        try:
                            transport.auth_publickey(user, k)
                            break
                        except paramiko.AuthenticationException as exc:
                            last = exc
                    else:
                        raise last
                finally:
                    agent.close()
        except paramiko.BadAuthenticationType as exc:
            methods = ", ".join(exc.allowed_types) or "none"
            raise HostError(
                "The server doesn't accept this kind of login for %s. It allows: %s." % (user, methods)
            ) from exc
        except paramiko.AuthenticationException as exc:
            what = {"password": "user name or password", "key": "key", "agent": "agent's keys"}[auth]
            raise HostError("Authentication failed for %s: the server rejected the %s." % (user, what)) from exc
        if not transport.is_authenticated():
            raise HostError("Authentication failed for %s." % user)

    @staticmethod
    def _close_transport(transport):
        if transport is None:
            return
        try:
            transport.close()
        except Exception:
            pass

    def disconnect(self):
        for h in list(self.handles.values()):
            try:
                h["file"].close()
            except Exception:
                pass
        self.handles.clear()
        if self.sftp is not None:
            try:
                self.sftp.close()
            except Exception:
                pass
        self._close_transport(self.transport)
        self.sftp = None
        self.transport = None
        self.info = None
        return {"disconnected": True}

    def _require(self):
        if self.sftp is None or self.transport is None or not self.transport.is_active():
            raise HostError("Not connected.")
        return self.sftp

    def _writable(self):
        sftp = self._require()
        if self.read_only:
            raise HostError("This connection is read-only.")
        return sftp

    @staticmethod
    def _path(req, key="path"):
        path = req.get(key)
        if not isinstance(path, str) or not path:
            raise HostError("A path is required.")
        return path

    # -- reads ---------------------------------------------------------------

    def realpath(self, req):
        sftp = self._require()
        path = req.get("path") or "."
        try:
            return {"path": sftp.normalize(path)}
        except IOError as exc:
            raise HostError(explain_io_error(exc, path))

    def list(self, req):
        sftp = self._require()
        path = self._path(req)
        try:
            path = sftp.normalize(path)
            attrs = sftp.listdir_attr(path)
        except IOError as exc:
            raise HostError(explain_io_error(exc, path))
        entries = []
        for a in attrs:
            if a.filename in (".", ".."):
                continue
            e = encode_attrs(a.filename, a)
            if e["kind"] == "link":
                full = join(path, a.filename)
                try:
                    e["target"] = sftp.readlink(full)
                except IOError:
                    e["target"] = None
                try:
                    t = sftp.stat(full)
                    e["targetKind"] = kind_of(t.st_mode)
                    e["targetSize"] = t.st_size
                except IOError:
                    e["targetKind"] = None  # dangling link
            entries.append(e)
        entries.sort(key=lambda e: (not _is_dir(e), e["name"].lower()))
        return {"path": path, "entries": entries}

    def stat(self, req):
        sftp = self._require()
        path = self._path(req)
        try:
            full = sftp.normalize(path)
            a = sftp.lstat(full)
            e = encode_attrs(posixpath.basename(full) or "/", a, full)
            if e["kind"] == "link":
                e["target"] = sftp.readlink(full)
                try:
                    t = sftp.stat(full)
                    e["targetKind"] = kind_of(t.st_mode)
                    e["targetSize"] = t.st_size
                except IOError:
                    e["targetKind"] = None
        except IOError as exc:
            raise HostError(explain_io_error(exc, path))
        return e

    def _handle(self, req, mode):
        h = self.handles.get(req.get("handle"))
        if h is None or h["mode"] != mode:
            raise HostError("That transfer is no longer open.")
        return h

    def open_read(self, req):
        sftp = self._require()
        path = self._path(req)
        try:
            a = sftp.stat(path)
            if stat.S_ISDIR(a.st_mode or 0):
                raise HostError("%s is a folder." % path)
            f = sftp.open(path, "rb")
            offset = int(req.get("offset") or 0)
            if offset:
                f.seek(offset)
            limit = req.get("limit")
            size = a.st_size or 0
            want = size - offset if limit is None else min(int(limit), max(size - offset, 0))
            if want > 0:
                # Pipeline the reads instead of waiting for each 32 KB block.
                f.prefetch(want)
        except IOError as exc:
            raise HostError(explain_io_error(exc, path))
        handle = uuid.uuid4().hex
        self.handles[handle] = {"file": f, "mode": "r", "path": path}
        return {"handle": handle, "size": size, "mtime": a.st_mtime}

    def read(self, req):
        h = self._handle(req, "r")
        length = max(1, min(int(req.get("length") or MAX_READ), MAX_READ))
        try:
            data = h["file"].read(length)
        except IOError as exc:
            raise HostError(explain_io_error(exc, h["path"]))
        return {"data": base64.b64encode(data).decode("ascii"), "eof": len(data) < length}

    def open_write(self, req):
        sftp = self._writable()
        path = self._path(req)
        overwrite = bool(req.get("overwrite"))
        try:
            existing = sftp.lstat(path)
        except IOError:
            existing = None
        if existing is not None:
            if stat.S_ISDIR(existing.st_mode or 0):
                raise HostError("%s is a folder." % path)
            if not overwrite:
                raise HostError("%s already exists." % path, {"code": "exists", "path": path})
        # Each transfer owns its staging file, even across browser sessions.
        part = join(posixpath.dirname(path), "." + uuid.uuid4().hex + PART_SUFFIX)
        try:
            # Paramiko needs both w for writing and x for exclusive creation.
            f = sftp.open(part, "wxb")
            f.set_pipelined(True)
        except IOError as exc:
            raise HostError(explain_io_error(exc, posixpath.dirname(path) or path))
        handle = uuid.uuid4().hex
        keep_mode = stat.S_IMODE(existing.st_mode) if existing is not None and existing.st_mode else None
        self.handles[handle] = {
            "file": f, "mode": "w", "path": path, "part": part, "keepMode": keep_mode, "replace": existing is not None,
        }
        return {"handle": handle}

    def write(self, req):
        h = self._handle(req, "w")
        try:
            data = base64.b64decode(req.get("data") or "", validate=True)
        except (ValueError, TypeError):
            raise HostError("Bad upload data.")
        try:
            h["file"].write(data)
        except IOError as exc:
            raise HostError(explain_io_error(exc, h["path"]))
        return {"written": len(data)}

    def close_handle(self, req):
        handle = req.get("handle")
        h = self.handles.pop(handle, None)
        if h is None:
            return {"closed": False}
        abort = bool(req.get("abort"))
        try:
            h["file"].close()
        except IOError as exc:
            if h["mode"] == "w":
                self._discard(h["part"])
                raise HostError(explain_io_error(exc, h["path"]))
        if h["mode"] != "w":
            return {"closed": True}
        sftp = self.sftp
        if abort:
            self._discard(h["part"])
            return {"closed": True, "aborted": True}
        try:
            if h["keepMode"] is not None:
                sftp.chmod(h["part"], h["keepMode"])
            # Never unlink the destination. Standard SFTP rename refuses to
            # replace a file that appeared while the upload was in progress.
            if h["replace"]:
                sftp.posix_rename(h["part"], h["path"])
            else:
                sftp.rename(h["part"], h["path"])
        except IOError as exc:
            self._discard(h["part"])
            raise HostError(explain_io_error(exc, h["path"]))
        return {"closed": True, "entry": self.stat({"path": h["path"]})}

    def _discard(self, path):
        try:
            self.sftp.remove(path)
        except (IOError, AttributeError):
            pass

    # -- changes -------------------------------------------------------------

    def mkdir(self, req):
        sftp = self._writable()
        path = self._path(req)
        try:
            sftp.mkdir(path)
        except IOError as exc:
            # SFTP v3 has no "exists" status; servers just say "Failure".
            if self._exists(sftp, path):
                raise HostError("%s already exists." % path, {"code": "exists", "path": path})
            raise HostError(explain_io_error(exc, path))
        return self.stat({"path": path})

    def rename(self, req):
        sftp = self._writable()
        src, dst = self._path(req, "from"), self._path(req, "to")
        if self._exists(sftp, dst):
            raise HostError("%s already exists." % dst, {"code": "exists", "path": dst})
        try:
            sftp.rename(src, dst)
        except IOError as exc:
            raise HostError(explain_io_error(exc, src))
        return self.stat({"path": dst})

    @staticmethod
    def _exists(sftp, path):
        try:
            sftp.lstat(path)
            return True
        except IOError:
            return False

    def chmod(self, req):
        sftp = self._writable()
        path = self._path(req)
        mode = req.get("mode")
        if not isinstance(mode, int) or not 0 <= mode <= 0o7777:
            raise HostError("Permissions must be an octal mode such as 644 or 755.")
        try:
            sftp.chmod(path, mode)
        except IOError as exc:
            raise HostError(explain_io_error(exc, path))
        return self.stat({"path": path})

    def remove(self, req):
        """Delete files, links and (with recursive) folders and everything in them."""
        sftp = self._writable()
        paths = req.get("paths")
        if not isinstance(paths, list) or not paths:
            raise HostError("Nothing to delete.")
        recursive = bool(req.get("recursive"))
        removed = 0
        for path in paths:
            if not isinstance(path, str) or path.rstrip("/") in ("", "/"):
                raise HostError("Refusing to delete %r." % path)
            removed += self._remove_one(sftp, path, recursive)
        return {"removed": removed}

    def _remove_one(self, sftp, path, recursive):
        try:
            a = sftp.lstat(path)
        except IOError as exc:
            raise HostError(explain_io_error(exc, path))
        if not stat.S_ISDIR(a.st_mode or 0):
            try:
                sftp.remove(path)
            except IOError as exc:
                raise HostError(explain_io_error(exc, path))
            return 1
        count = 0
        if recursive:
            try:
                children = sftp.listdir_attr(path)
            except IOError as exc:
                raise HostError(explain_io_error(exc, path))
            for child in children:
                if child.filename in (".", ".."):
                    continue
                count += self._remove_one(sftp, join(path, child.filename), True)
        try:
            sftp.rmdir(path)
        except IOError as exc:
            if getattr(exc, "errno", None) in (errno.ENOTEMPTY, None) and not recursive:
                raise HostError("The folder %s isn't empty." % path, {"code": "not_empty", "path": path})
            raise HostError(explain_io_error(exc, path))
        return count + 1

    def server(self, _req):
        self._require()
        return self.info


def _is_dir(e):
    return e["kind"] == "dir" or (e["kind"] == "link" and e.get("targetKind") == "dir")


# ---------------------------------------------------------------------------
# Dispatch loop
# ---------------------------------------------------------------------------

OPS = {
    "connect": Session.connect,
    "disconnect": lambda s, _m: s.disconnect(),
    "server": Session.server,
    "realpath": Session.realpath,
    "list": Session.list,
    "stat": Session.stat,
    "openRead": Session.open_read,
    "read": Session.read,
    "openWrite": Session.open_write,
    "write": Session.write,
    "close": Session.close_handle,
    "mkdir": Session.mkdir,
    "rename": Session.rename,
    "chmod": Session.chmod,
    "remove": Session.remove,
}


def handle(session, msg):
    if sys.version_info[:2] < MIN_PYTHON:
        raise HostError(
            "The SFTP helper is running on Python %d.%d, which is end-of-life. Install Python %d.%d "
            "or newer and re-run install.sh." % (sys.version_info[:2] + MIN_PYTHON)
        )
    op = msg.get("op")
    if op == "hello":
        return {
            "version": __version__,
            "protocol": PROTOCOL_VERSION,
            "paramiko": paramiko.__version__,
            "python": sys.version.split()[0],
        }
    fn = OPS.get(op)
    if fn is None:
        raise HostError("Unknown operation: %s" % op)
    return fn(session, msg)


def main(stdin=None, stdout=None):
    stdin = stdin or sys.stdin.buffer
    stdout = stdout or sys.stdout.buffer
    # SFTP_BROWSER_KNOWN_HOSTS points at another known_hosts file (for tests).
    session = Session(known_hosts_path=os.environ.get("SFTP_BROWSER_KNOWN_HOSTS") or None)
    while True:
        try:
            msg = read_message(stdin)
        except (ValueError, json.JSONDecodeError) as exc:
            write_message(stdout, {"id": None, "ok": False, "error": "Bad message: %s" % exc})
            continue
        if msg is None:
            break
        mid = msg.get("id")
        try:
            result = handle(session, msg)
            write_message(stdout, {"id": mid, "ok": True, "result": result})
        except HostError as exc:
            write_message(stdout, {**exc.data, "id": mid, "ok": False, "error": str(exc)})
        except (paramiko.SSHException, EOFError, OSError) as exc:
            write_message(stdout, {"id": mid, "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        except Exception as exc:  # keep the host alive on unexpected errors
            traceback.print_exc(file=sys.stderr)
            write_message(stdout, {"id": mid, "ok": False, "error": "Internal error: %s" % exc})
    session.disconnect()


if __name__ == "__main__":
    main()
