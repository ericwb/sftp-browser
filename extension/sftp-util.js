/* Pure helpers shared by the UI and the Node unit tests: server targets,
 * remote paths, sizes, permissions and the helper install command. */

/* ------------------------------------------------------------- targets */

/**
 * Parse what a user types or links to:
 *   sftp://user@host:2222/path, ssh://..., scp://..., ext+sftp://...
 *   user@host:/path (scp style), user@host, host:port, [v6]:port, host
 * Returns { host, port, user, path } with undefined for missing parts.
 */
export function parseTarget(text) {
  let s = (text || "").trim();
  const out = { host: s, port: undefined, user: undefined, path: undefined };
  const url = /^(?:ext\+|web\+)?(?:sftp|ssh|scp):\/\/([^/?#]*)(\/[^?#]*)?/i.exec(s);
  if (url) {
    s = url[1];
    if (url[2] && url[2] !== "/") out.path = safeDecode(url[2]);
    else if (url[2] === "/") out.path = "/";
  }
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    out.user = safeDecode(s.slice(0, at).split(";")[0]) || undefined;
    s = s.slice(at + 1);
  }
  const v6 = /^\[([^\]]+)\](?::(\d*))?(?::(.*))?$/.exec(s);
  const hostPort = /^([^:[\]]+):(\d+)$/.exec(s);
  const scp = /^([^:[\]]+):(.*)$/.exec(s);
  if (v6) {
    out.host = v6[1];
    out.port = v6[2] || undefined;
  } else if (hostPort) {
    out.host = hostPort[1];
    out.port = hostPort[2];
  } else if (!url && scp) {
    // user@host:path (scp style); a bare "host:" means the home folder.
    out.host = scp[1];
    if (scp[2]) out.path = scp[2];
  } else {
    out.host = s;
  }
  if (out.port) out.port = String(Number(out.port));
  return out;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** sftp://user@host:port/path, leaving out the defaults. */
export function formatTarget({ user, host, port, path } = {}) {
  if (!host) return "";
  const h = host.includes(":") ? `[${host}]` : host;
  const u = user ? `${encodeURIComponent(user)}@` : "";
  const p = port && String(port) !== "22" ? `:${port}` : "";
  const encoded = path ? path.split("/").map(encodeURIComponent).join("/") : "";
  return `sftp://${u}${h}${p}${encoded && !encoded.startsWith("/") ? "/" : ""}${encoded}`;
}

/** host:port, as the helper and the stored host keys name a server. */
export function endpointOf(host, port) {
  return `${(host || "").toLowerCase()}:${port || 22}`;
}

/** The line ~/.ssh/known_hosts would hold for this key. */
export function knownHostsLine(host, port, key) {
  const name = !port || String(port) === "22" ? host : `[${host}]:${port}`;
  return `${name} ${key.openssh}`;
}

/* ---------------------------------------------------------------- paths */

/** Collapse "//", "." and ".." in an absolute path. */
export function normPath(path) {
  const parts = [];
  for (const p of (path || "/").split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return "/" + parts.join("/");
}

export function joinPath(dir, name) {
  if (name.startsWith("/")) return normPath(name);
  return normPath(`${dir || "/"}/${name}`);
}

export function parentPath(path) {
  const p = normPath(path);
  if (p === "/") return "/";
  return p.slice(0, p.lastIndexOf("/")) || "/";
}

export function baseName(path) {
  const p = normPath(path);
  return p === "/" ? "/" : p.slice(p.lastIndexOf("/") + 1);
}

/** Breadcrumbs: [{ name: "/", path: "/" }, { name: "home", path: "/home" }, ...] */
export function pathParts(path) {
  const out = [{ name: "/", path: "/" }];
  let acc = "";
  for (const p of normPath(path).split("/").filter(Boolean)) {
    acc += "/" + p;
    out.push({ name: p, path: acc });
  }
  return out;
}

/** Whether `path` is `dir` or inside it. */
export function isUnder(path, dir) {
  const p = normPath(path);
  const d = normPath(dir);
  return d === "/" || p === d || p.startsWith(d + "/");
}

/** A reason a new file or folder name is unusable, or null if it's fine. */
export function badName(name) {
  if (!name || !name.trim()) return "Enter a name.";
  if (name.includes("/")) return "Names can't contain “/”.";
  if (name === "." || name === "..") return "That name is reserved.";
  if (name.includes("\0")) return "Names can't contain NUL characters.";
  return null;
}

/* --------------------------------------------------------- presentation */

const UNITS = ["bytes", "KiB", "MiB", "GiB", "TiB", "PiB"];

export function formatSize(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "";
  let n = Number(bytes);
  if (n < 1024) return `${n} ${n === 1 ? "byte" : "bytes"}`;
  let i = 0;
  while (n >= 1024 && i < UNITS.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${UNITS[i]}`;
}

export function formatTime(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return "";
  const d = new Date(epochSeconds * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 0o755 -> "755" (four digits when setuid/setgid/sticky bits are set). */
export function formatMode(mode) {
  if (mode === null || mode === undefined) return "";
  const s = (mode & 0o7777).toString(8);
  return mode & 0o7000 ? s.padStart(4, "0") : s.padStart(3, "0");
}

/** "755", "0755" or "rwxr-xr-x" -> number, or null if it isn't a mode. */
export function parseMode(text) {
  const t = (text || "").trim();
  if (/^[0-7]{3,4}$/.test(t)) return parseInt(t, 8);
  const m = /^[-dlcbps]?([r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-])$/.exec(t);
  if (!m) return null;
  const s = m[1];
  let mode = 0;
  const bit = (i, ch, value) => (s[i] === ch ? value : 0);
  mode |= bit(0, "r", 0o400) | bit(1, "w", 0o200) | bit(3, "r", 0o040) | bit(4, "w", 0o020);
  mode |= bit(6, "r", 0o004) | bit(7, "w", 0o002);
  const exec = (ch, x, special) => (ch === "x" ? x : ch === "s" || ch === "t" ? x | special : ch === "S" || ch === "T" ? special : 0);
  mode |= exec(s[2], 0o100, 0o4000) | exec(s[5], 0o010, 0o2000) | exec(s[8], 0o001, 0o1000);
  return mode;
}

/** Whether a listing entry opens like a folder (a folder, or a link to one). */
export function isDir(e) {
  return e.kind === "dir" || (e.kind === "link" && e.targetKind === "dir");
}

/** Sort a listing: folders first, then by the chosen column. */
export function sortEntries(entries, key = "name", desc = false) {
  const val = (e) => {
    if (key === "size") return isDir(e) ? -1 : (e.kind === "link" ? e.targetSize : e.size) ?? 0;
    if (key === "mtime") return e.mtime ?? 0;
    if (key === "perms") return e.perms || "";
    if (key === "owner") return (e.owner ?? String(e.uid ?? "")).toLowerCase();
    return e.name.toLowerCase();
  };
  const sign = desc ? -1 : 1;
  return [...entries].sort((a, b) => {
    const da = isDir(a);
    const db = isDir(b);
    if (da !== db) return da ? -1 : 1;
    const va = val(a);
    const vb = val(b);
    if (va < vb) return -sign;
    if (va > vb) return sign;
    return a.name.localeCompare(b.name);
  });
}

const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};
const ARCHIVES = /\.(zip|tar|tgz|gz|bz2|xz|zst|7z|rar|jar|war|deb|rpm|iso|dmg)$/i;
const TEXTS =
  /\.(txt|md|log|conf|cfg|ini|json|ya?ml|toml|xml|html?|css|js|mjs|ts|py|rb|go|rs|java|c|h|cpp|sh|bash|zsh|ps1|sql|csv|tsv|env|properties|service|pem|crt|pub)$/i;

export function imageType(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return (m && IMAGE_TYPES[m[1].toLowerCase()]) || null;
}

/** Icon family for a listing entry. */
export function iconKind(e) {
  if (e.kind === "dir") return "folder";
  if (e.kind === "link") return e.targetKind === "dir" ? "folder-link" : e.targetKind ? "file-link" : "broken-link";
  if (e.kind === "other") return "special";
  if (imageType(e.name)) return "image";
  if (ARCHIVES.test(e.name)) return "archive";
  if (TEXTS.test(e.name) || !/\.[^.]+$/.test(e.name.replace(/^\./, ""))) return "text";
  return "file";
}

/** Decode bytes as UTF-8 text, or return null if they look binary. */
export function decodeText(bytes) {
  const sample = bytes.subarray(0, 8192);
  if (sample.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // A preview may cut a multi-byte character at the end: retry without it.
    for (let cut = 1; cut <= 3 && cut < bytes.length; cut++) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytes.length - cut));
      } catch {
        /* keep trying */
      }
    }
    return null;
  }
}

/* -------------------------------------------------------------- base64 */

export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* -------------------------------------------------------------- helper */

/** The one command that installs the helper matching this extension version. */
export function helperCommand(os, version) {
  const releases = "https://github.com/ericwb/sftp-browser/releases";
  const base = !version || version === "0.0.0" ? `${releases}/latest/download` : `${releases}/download/v${version}`;
  return os === "win" ? `irm ${base}/get-helper.ps1 | iex` : `curl -fsSL ${base}/get-helper.sh | sh`;
}
