import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTarget,
  formatTarget,
  endpointOf,
  knownHostsLine,
  normPath,
  joinPath,
  parentPath,
  baseName,
  pathParts,
  isUnder,
  badName,
  formatSize,
  formatMode,
  parseMode,
  sortEntries,
  iconKind,
  imageType,
  decodeText,
  bytesToBase64,
  base64ToBytes,
  helperCommand,
} from "../extension/sftp-util.js";

test("parseTarget", () => {
  assert.deepEqual(parseTarget("files.example.com"), { host: "files.example.com", port: undefined, user: undefined, path: undefined });
  assert.deepEqual(parseTarget("sftp://deploy@files.example.com:2222/var/www"), {
    host: "files.example.com", port: "2222", user: "deploy", path: "/var/www",
  });
  assert.deepEqual(parseTarget("ext+sftp://a%40b@h/"), { host: "h", port: undefined, user: "a@b", path: "/" });
  assert.deepEqual(parseTarget("ssh://h:022"), { host: "h", port: "22", user: undefined, path: undefined });
  assert.deepEqual(parseTarget("scp://u@h/tmp/x%20y"), { host: "h", port: undefined, user: "u", path: "/tmp/x y" });
  // scp style
  assert.deepEqual(parseTarget("root@web1:/etc/nginx"), { host: "web1", port: undefined, user: "root", path: "/etc/nginx" });
  assert.deepEqual(parseTarget("web1:logs"), { host: "web1", port: undefined, user: undefined, path: "logs" });
  assert.deepEqual(parseTarget("web1:2200"), { host: "web1", port: "2200", user: undefined, path: undefined });
  // IPv6
  assert.deepEqual(parseTarget("sftp://[2001:db8::1]:2022/srv"), { host: "2001:db8::1", port: "2022", user: undefined, path: "/srv" });
  assert.deepEqual(parseTarget("u@[::1]"), { host: "::1", port: undefined, user: "u", path: undefined });
  // sftp URL user info may carry ;fingerprint=... (draft-ietf-secsh-scp-sftp-ssh-uri)
  assert.equal(parseTarget("sftp://u;fingerprint=ssh-rsa-xx@h").user, "u");
});

test("formatTarget / endpointOf / knownHostsLine", () => {
  assert.equal(formatTarget({ host: "h" }), "sftp://h");
  assert.equal(formatTarget({ host: "h", user: "u", port: "22", path: "/srv/a b" }), "sftp://u@h/srv/a%20b");
  assert.equal(formatTarget({ host: "::1", port: 2022 }), "sftp://[::1]:2022");
  assert.equal(endpointOf("Web1", undefined), "web1:22");
  assert.equal(endpointOf("web1", "2200"), "web1:2200");
  const key = { openssh: "ssh-ed25519 AAAA" };
  assert.equal(knownHostsLine("h", 22, key), "h ssh-ed25519 AAAA");
  assert.equal(knownHostsLine("h", "2222", key), "[h]:2222 ssh-ed25519 AAAA");
});

test("paths", () => {
  assert.equal(normPath("//home/./alice/../bob/"), "/home/bob");
  assert.equal(normPath("/.."), "/");
  assert.equal(joinPath("/home", "alice"), "/home/alice");
  assert.equal(joinPath("/", "etc"), "/etc");
  assert.equal(joinPath("/home", "/etc"), "/etc");
  assert.equal(parentPath("/home/alice"), "/home");
  assert.equal(parentPath("/home"), "/");
  assert.equal(parentPath("/"), "/");
  assert.equal(baseName("/home/alice/"), "alice");
  assert.equal(baseName("/"), "/");
  assert.deepEqual(pathParts("/home/alice").map((p) => p.path), ["/", "/home", "/home/alice"]);
  assert.ok(isUnder("/home/alice/x", "/home/alice"));
  assert.ok(isUnder("/home/alice", "/home/alice"));
  assert.ok(!isUnder("/home/alicex", "/home/alice"));
  assert.ok(isUnder("/anything", "/"));
  assert.equal(badName("ok.txt"), null);
  assert.ok(badName("a/b"));
  assert.ok(badName(".."));
  assert.ok(badName("  "));
});

test("sizes and modes", () => {
  assert.equal(formatSize(0), "0 bytes");
  assert.equal(formatSize(1), "1 byte");
  assert.equal(formatSize(1536), "1.5 KiB");
  assert.equal(formatSize(2 * 1024 * 1024), "2.0 MiB");
  assert.equal(formatSize(300 * 1024 * 1024 * 1024), "300 GiB");
  assert.equal(formatSize(null), "");
  assert.equal(formatMode(0o755), "755");
  assert.equal(formatMode(0o644), "644");
  assert.equal(formatMode(0o4755), "4755");
  assert.equal(formatMode(0o7), "007");
  assert.equal(parseMode("755"), 0o755);
  assert.equal(parseMode("0644"), 0o644);
  assert.equal(parseMode("rwxr-xr-x"), 0o755);
  assert.equal(parseMode("-rw-r-----"), 0o640);
  assert.equal(parseMode("drwxrwxrwt"), 0o1777);
  assert.equal(parseMode("rwsr-xr-x"), 0o4755);
  assert.equal(parseMode("rwSr--r--"), 0o4644);
  assert.equal(parseMode("999"), null);
  assert.equal(parseMode("rwx"), null);
});

test("sortEntries keeps folders first", () => {
  const es = [
    { name: "b.txt", kind: "file", size: 10, mtime: 3 },
    { name: "Zeta", kind: "dir", size: 4096, mtime: 1 },
    { name: "a.txt", kind: "file", size: 20, mtime: 2 },
    { name: "link", kind: "link", targetKind: "dir", size: 4, mtime: 5 },
  ];
  assert.deepEqual(sortEntries(es).map((e) => e.name), ["link", "Zeta", "a.txt", "b.txt"]);
  assert.deepEqual(sortEntries(es, "size", true).map((e) => e.name), ["link", "Zeta", "a.txt", "b.txt"]);
  assert.deepEqual(sortEntries(es, "mtime", true).map((e) => e.name), ["link", "Zeta", "b.txt", "a.txt"]);
  assert.deepEqual(sortEntries(es, "name", true).map((e) => e.name), ["Zeta", "link", "b.txt", "a.txt"]);
});

test("icons and types", () => {
  assert.equal(iconKind({ name: "x", kind: "dir" }), "folder");
  assert.equal(iconKind({ name: "x", kind: "link", targetKind: "dir" }), "folder-link");
  assert.equal(iconKind({ name: "x", kind: "link", targetKind: null }), "broken-link");
  assert.equal(iconKind({ name: "a.PNG", kind: "file" }), "image");
  assert.equal(iconKind({ name: "a.tar.gz", kind: "file" }), "archive");
  assert.equal(iconKind({ name: "nginx.conf", kind: "file" }), "text");
  assert.equal(iconKind({ name: ".bashrc", kind: "file" }), "text");
  assert.equal(iconKind({ name: "Makefile", kind: "file" }), "text");
  assert.equal(iconKind({ name: "a.bin", kind: "file" }), "file");
  assert.equal(imageType("x.svg"), "image/svg+xml");
  assert.equal(imageType("x.txt"), null);
});

test("decodeText", () => {
  const enc = new TextEncoder();
  assert.equal(decodeText(enc.encode("héllo")), "héllo");
  assert.equal(decodeText(new Uint8Array([104, 0, 105])), null);
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x41])), null);
  // A multi-byte character cut off at the end of a preview.
  const cut = enc.encode("ab€").subarray(0, 4);
  assert.equal(decodeText(cut), "ab");
});

test("base64 round trip", () => {
  const bytes = new Uint8Array(100000).map((_, i) => i % 256);
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  assert.equal(bytesToBase64(new TextEncoder().encode("hi")), "aGk=");
});

test("helperCommand", () => {
  assert.equal(
    helperCommand("mac", "1.2.3"),
    "curl -fsSL https://github.com/ericwb/sftp-browser/releases/download/v1.2.3/get-helper.sh | sh",
  );
  assert.equal(
    helperCommand("win", "0.0.0"),
    "irm https://github.com/ericwb/sftp-browser/releases/latest/download/get-helper.ps1 | iex",
  );
});
