import { ext } from "./api.js";
import { SftpHost, HostMissingError } from "./native.js";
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
  formatTime,
  formatMode,
  parseMode,
  isDir,
  sortEntries,
  iconKind,
  imageType,
  decodeText,
  bytesToBase64,
  base64ToBytes,
  helperCommand,
} from "./sftp-util.js";

/* =====================================================================
 * Small DOM helpers. File names and server data are untrusted: they only
 * reach the page through textContent / attribute setters, never innerHTML.
 * ===================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "style") node.setAttribute("style", v);
    else node[k] = v;
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const FOLDER = "M1.5 3.5a1 1 0 0 1 1-1h3.6l1.4 1.5h6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9.5Z";
const PAGE = "M3 1.5h6.5l3.5 3.5v9.5H3v-13Zm6 0v3.5h4";
const ICONS = {
  folder: [[FOLDER, "fill"]],
  "folder-link": [[FOLDER, "fill"], ["M6 11.5c0-2 1.3-3 3.5-3h1M9 6.5l2 2-2 2", "stroke-inv"]],
  file: [[PAGE, "stroke"]],
  text: [[PAGE, "stroke"], ["M5 8h6M5 10.5h6M5 13h4", "stroke"]],
  image: [[PAGE, "stroke"], ["M5 13l2.2-3 1.6 2 1.2-1.5 1.5 2.5H5Z", "fill"]],
  archive: [[PAGE, "stroke"], ["M6.5 2v1.5h1V5h-1v1.5h1V8h-1v1.5", "stroke"]],
  "file-link": [[PAGE, "stroke"], ["M5 12c0-2 1.3-3 3.5-3h1M8 7l2 2-2 2", "stroke"]],
  "broken-link": [[PAGE, "stroke"], ["M5.5 8.5l5 5M10.5 8.5l-5 5", "stroke"]],
  special: [["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Zm0 3v3l2 1.5", "stroke"]],
  chevron: [["M5 2.5 10.5 8 5 13.5", "stroke-bold"]],
};

function icon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const [d, style] of ICONS[kind] || ICONS.file) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    if (style === "fill") {
      path.setAttribute("fill", "currentColor");
    } else {
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", style === "stroke-inv" ? "var(--panel)" : "currentColor");
      path.setAttribute("stroke-width", style === "stroke-bold" ? "2" : "1.3");
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
    }
    svg.append(path);
  }
  return svg;
}

function fileIcon(kind) {
  return el("span", { class: `kind-icon f-${kind}` }, icon(kind));
}

let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2400);
}

function saveBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast("Couldn't copy to the clipboard");
  }
}

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable: ignore */
    }
  },
};

/* =====================================================================
 * State
 * ===================================================================== */

const state = {
  host: null, // SftpHost
  info: null, // connect result
  cwd: null,
  listing: [], // entries of cwd
  selected: new Set(), // names in cwd
  anchor: null, // name, for shift-click ranges
  sort: store.get("sort", { key: "name", desc: false }),
  showHidden: store.get("showHidden", false),
  nodes: new Map(), // path -> tree node
  helper: null,
  navSeq: 0,
};

const DEV_VERSION = "0.0.0";
// Bigger text files open read-only in the preview (and only their start is shown).
const PREVIEW_LIMIT = 1024 * 1024;
const CHUNK = 512 * 1024;

function addonVersion() {
  try {
    return ext.runtime.getManifest().version;
  } catch {
    return null;
  }
}

function versionsMatch(hello) {
  const addon = addonVersion();
  const helper = hello && hello.version;
  return !addon || addon === DEV_VERSION || helper === DEV_VERSION || helper === addon;
}

const readOnly = () => !!(state.info && state.info.readOnly);

/* =====================================================================
 * Helper setup: when the helper is missing, outdated or broken, show the
 * one command that installs it for this OS, and watch until it answers.
 * ===================================================================== */

const OPEN_TERMINAL = {
  mac: "Open Terminal: press ⌘ Space, type Terminal and press Return.",
  win: "Open PowerShell: press the Windows key, type PowerShell and press Enter.",
  linux: "Open a terminal.",
};

const SETUP_TITLES = {
  missing: "One more step: install the SFTP helper",
  update: "Update the SFTP helper",
  broken: "The SFTP helper didn't start: reinstall it",
};

let helperWatch = null;

async function showSetup(mode, detail) {
  let os = "mac";
  try {
    os = (await ext.runtime.getPlatformInfo()).os;
  } catch {
    /* keep the default */
  }
  $("#setup-title").textContent = SETUP_TITLES[mode];
  $("#setup-open").textContent = OPEN_TERMINAL[os] || OPEN_TERMINAL.linux;
  $("#setup-enter").textContent = os === "mac" ? "Return" : "Enter";
  $("#setup-cmd").textContent = helperCommand(os, addonVersion());
  $("#setup-detail").textContent = detail || "";
  $("#setup").dataset.mode = mode;
  $("#setup").hidden = false;
  if (!helperWatch) helperWatch = setInterval(checkHelper, 2000);
}

function hideSetup() {
  const wasShown = !$("#setup").hidden;
  $("#setup").hidden = true;
  clearInterval(helperWatch);
  helperWatch = null;
  return wasShown;
}

async function checkHelper() {
  if (document.hidden && helperWatch) return; // check again when the tab is visible
  const probe = new SftpHost();
  try {
    const hello = await probe.request("hello");
    state.helper = hello;
    if (versionsMatch(hello)) {
      if (hideSetup()) toast("The SFTP helper is ready. You can connect now.");
    } else {
      showSetup(
        "update",
        hello.version
          ? `SFTP Browser is version ${addonVersion()}, but the helper is version ${hello.version}.`
          : `SFTP Browser is version ${addonVersion()}, but the helper is from an older release.`,
      );
    }
  } catch (err) {
    showSetup(err instanceof HostMissingError ? "missing" : "broken", err.message);
  } finally {
    probe.close();
  }
}

async function copySetupCommand() {
  const text = $("#setup-cmd").textContent;
  const btn = $("#btn-copy-cmd");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const range = document.createRange();
    range.selectNodeContents($("#setup-cmd"));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    if (!document.execCommand("copy")) {
      toast("Press ⌘C or Ctrl+C to copy the selected command");
      return;
    }
  }
  btn.textContent = "Copied";
  setTimeout(() => (btn.textContent = "Copy"), 2000);
}

/* =====================================================================
 * Saved connection profiles (extension storage; never passwords)
 * ===================================================================== */

const PROFILE_FIELDS = ["host", "port", "user", "auth", "keyFile", "path", "knownHosts", "readOnly"];

async function loadProfiles() {
  const { profiles = [] } = await ext.storage.local.get("profiles");
  return profiles;
}

async function saveProfiles(profiles) {
  await ext.storage.local.set({ profiles });
}

function formValues() {
  const f = $("#connect-form");
  return {
    host: f.host.value.trim(),
    port: f.port.value.trim(),
    user: f.user.value.trim(),
    auth: f.auth.value,
    password: f.password.value,
    keyFile: f.keyFile.value.trim(),
    passphrase: f.passphrase.value,
    path: f.path.value.trim(),
    knownHosts: f.knownHosts.checked,
    readOnly: f.readOnly.checked,
    profileName: f.profileName.value.trim(),
  };
}

function fillForm(p) {
  const f = $("#connect-form");
  if (p.host !== undefined) f.host.value = p.host;
  if (p.port !== undefined) f.port.value = p.port || "";
  if (p.user !== undefined) f.user.value = p.user || "";
  if (p.auth) f.auth.value = p.auth;
  if (p.keyFile !== undefined) f.keyFile.value = p.keyFile || "";
  if (p.path !== undefined) f.path.value = p.path || "";
  if (p.knownHosts !== undefined) f.knownHosts.checked = p.knownHosts !== false;
  if (p.readOnly !== undefined) f.readOnly.checked = !!p.readOnly;
  if (p.name !== undefined) f.profileName.value = p.name;
  syncFormHints();
  syncKeyNote();
}

function syncFormHints() {
  const f = $("#connect-form");
  const auth = f.auth.value;
  $$(".auth-password", f).forEach((n) => (n.hidden = auth !== "password"));
  $$(".auth-key", f).forEach((n) => (n.hidden = auth !== "key"));
  $$(".auth-agent", f).forEach((n) => (n.hidden = auth !== "agent"));
}

function profileSubtitle(p) {
  const t = parseTarget(p.host);
  return formatTarget({ user: p.user || t.user, host: t.host, port: p.port || t.port, path: p.path || t.path });
}

async function renderProfiles(activeName) {
  const profiles = await loadProfiles();
  const list = $("#profile-list");
  list.replaceChildren();
  $("#profile-empty").hidden = profiles.length > 0;
  for (const p of profiles) {
    list.append(
      el(
        "li",
        {
          class: p.name === activeName ? "active" : "",
          title: profileSubtitle(p),
          onclick: () => {
            fillForm(p);
            const f = $("#connect-form");
            f.password.value = "";
            f.passphrase.value = "";
            renderProfiles(p.name);
            (p.auth === "password" ? f.password : $("#btn-connect")).focus();
          },
        },
        el(
          "div",
          { class: "ptext" },
          el("span", { class: "pname", text: p.name }),
          el("span", { class: "phost", text: profileSubtitle(p) }),
        ),
        el("button", {
          class: "del",
          title: "Delete",
          text: "✕",
          onclick: async (e) => {
            e.stopPropagation();
            await saveProfiles((await loadProfiles()).filter((x) => x.name !== p.name));
            renderProfiles();
          },
        }),
      ),
    );
  }
}

async function saveCurrentProfile() {
  const v = formValues();
  if (!v.host) {
    toast("Enter a server first");
    return;
  }
  const name = v.profileName || (v.user ? `${v.user}@${parseTarget(v.host).host}` : v.host);
  const profile = { name };
  for (const k of PROFILE_FIELDS) profile[k] = v[k];
  const profiles = (await loadProfiles()).filter((p) => p.name !== name);
  profiles.push(profile);
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  await saveProfiles(profiles);
  $("#connect-form").profileName.value = name;
  renderProfiles(name);
  toast(`Saved “${name}”`);
}

/* =====================================================================
 * Host keys: keys the user chose to trust, pinned by SHA-256 fingerprint
 * per host:port. Keys in ~/.ssh/known_hosts are trusted by the helper.
 * ===================================================================== */

const sessionKeys = new Map(); // endpoint -> sha256, "continue" without "always"

function formEndpoint() {
  const v = formValues();
  const t = parseTarget(v.host);
  return t.host ? endpointOf(t.host, v.port || t.port) : null;
}

async function loadHostKeys() {
  const { hostKeys = {} } = await ext.storage.local.get("hostKeys");
  return hostKeys;
}

async function saveHostKey(endpoint, key) {
  const all = await loadHostKeys();
  all[endpoint] = { sha256: key.sha256, type: key.type, saved: new Date().toISOString() };
  await ext.storage.local.set({ hostKeys: all });
}

async function forgetHostKey(endpoint) {
  const all = await loadHostKeys();
  delete all[endpoint];
  sessionKeys.delete(endpoint);
  await ext.storage.local.set({ hostKeys: all });
}

async function syncKeyNote() {
  const endpoint = formEndpoint();
  const saved = endpoint && (await loadHostKeys())[endpoint];
  const note = $("#key-exception-note");
  note.hidden = !saved;
  if (saved) {
    $("#key-exception-text").textContent = `You trust the ${saved.type || "host"} key ${saved.sha256} for ${endpoint}.`;
    note.dataset.endpoint = endpoint;
  }
}

function keyRows(key, extra = []) {
  const rows = [];
  const row = (k, v, cls) => v && rows.push(el("tr", {}, el("th", { text: k }), el("td", { class: cls, text: v })));
  for (const [k, v] of extra) row(k, v);
  row("Key type", key.bits ? `${key.type} (${key.bits} bits)` : key.type);
  row("SHA-256 fingerprint", key.sha256, "fp");
  row("MD5 fingerprint", key.md5, "fp");
  return rows;
}

/**
 * Show an unknown or changed host key. Resolves to { remember } if the user
 * chose to continue, or null. `trustedBefore` is a fingerprint the user
 * trusted earlier in SFTP Browser, so a change can be called out.
 */
function askAboutHostKey(data, trustedBefore, host, port) {
  const dlg = $("#key-dialog");
  const key = data.hostKey;
  const changedKnown = data.knownHostsFingerprint;
  const changedSaved = trustedBefore && trustedBefore !== key.sha256;
  $("#key-title").textContent =
    changedKnown || changedSaved
      ? `Warning: the host key of ${data.endpoint} has changed`
      : `The host key of ${data.endpoint} isn't known yet`;
  $("#key-reason").textContent = changedKnown
    ? "~/.ssh/known_hosts records a different key for this server."
    : changedSaved
      ? "You trusted a different key for this server before."
      : "This is the first time you connect to this server, or it isn't in ~/.ssh/known_hosts.";
  const changed = $("#key-changed");
  changed.hidden = !(changedKnown || changedSaved);
  changed.textContent =
    changedKnown || changedSaved
      ? `Previously trusted: ${changedKnown || trustedBefore}. The server may have been reinstalled or ` +
        "its keys rotated, or someone may be intercepting the connection. Check with the server's administrator."
      : "";
  $("#key-body").replaceChildren(...keyRows(key, [["Server", data.endpoint]]));
  $("#key-remember").checked = false;
  $("#key-remember-text").textContent = `Always trust this key for ${data.endpoint}`;
  $("#key-copy").onclick = () => copy(knownHostsLine(host, port, key), "known_hosts line copied");
  dlg.returnValue = "";
  return new Promise((resolve) => {
    dlg.addEventListener(
      "close",
      () => resolve(dlg.returnValue === "continue" ? { remember: $("#key-remember").checked } : null),
      { once: true },
    );
    dlg.showModal();
    $("#key-cancel").focus();
  });
}

/* =====================================================================
 * Connecting
 * ===================================================================== */

function showError(sel, err) {
  const box = $(sel);
  if (!err) {
    box.hidden = true;
    return;
  }
  box.textContent = err.message || String(err);
  box.hidden = false;
}

async function connect(ev) {
  ev.preventDefault();
  showError("#connect-error", null);
  const v = formValues();
  const target = parseTarget(v.host);
  const req = {
    host: target.host,
    port: v.port || target.port || undefined,
    user: v.user || target.user,
    auth: v.auth,
    password: v.auth === "password" ? v.password : undefined,
    keyFile: v.auth === "key" ? v.keyFile : undefined,
    passphrase: v.auth === "key" ? v.passphrase || undefined : undefined,
    knownHosts: v.knownHosts,
    readOnly: v.readOnly,
  };
  if (!req.user) {
    showError("#connect-error", new Error("Enter the user name to log in as."));
    $("#connect-form").user.focus();
    return;
  }
  const startPath = v.path || target.path;
  const btn = $("#btn-connect");
  btn.disabled = true;
  btn.textContent = "Connecting…";
  try {
    if (state.host) state.host.close();
    state.host = new SftpHost();
    state.host.onclose = (err) => {
      if (!$("#view-browse").hidden) {
        toast("Connection to the SFTP helper was lost");
        failTransfers("The connection was lost.");
        showConnectView();
        showError("#connect-error", err);
      }
    };
    const endpoint = endpointOf(req.host, req.port);
    const saved = (await loadHostKeys())[endpoint];
    const trustedBefore = sessionKeys.get(endpoint) || (saved && saved.sha256);
    if (trustedBefore) req.trustKey = trustedBefore;
    let info;
    for (;;) {
      try {
        info = await state.host.request("connect", req);
        break;
      } catch (err) {
        if (err.code !== "unknown_host_key") throw err;
        btn.textContent = "Waiting for you…";
        const choice = await askAboutHostKey(err.data, trustedBefore, req.host, req.port || 22);
        if (!choice) throw new Error(`Not connected: the host key of ${err.data.endpoint} isn't trusted.`);
        const key = err.data.hostKey;
        if (choice.remember) await saveHostKey(endpoint, key);
        else if (saved && saved.sha256 !== key.sha256) await forgetHostKey(endpoint);
        sessionKeys.set(endpoint, key.sha256);
        // Retry pinned to exactly the key the user looked at.
        req.trustKey = key.sha256;
        btn.textContent = "Connecting…";
      }
    }
    const f = $("#connect-form");
    f.password.value = "";
    f.passphrase.value = "";
    syncKeyNote();
    await onConnected(info, startPath);
  } catch (err) {
    if (err instanceof HostMissingError) {
      showSetup("missing", err.message);
    } else {
      showError("#connect-error", err);
      if (err.code === "passphrase_required") $("#connect-form").passphrase.focus();
    }
    if (state.host) state.host.close();
    state.host = null;
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect";
  }
}

async function onConnected(info, startPath) {
  state.info = info;
  state.cwd = null;
  state.listing = [];
  state.selected.clear();
  state.nodes.clear();

  $("#status").hidden = false;
  $("#btn-disconnect").hidden = false;
  $("#status-server").textContent = `${info.user}@${info.server.replace(/:22$/, "")}`;
  const chip = $("#status-key");
  const trust = info.hostKey.trust;
  chip.textContent = trust === "known_hosts" ? "🔒 known host" : "🔒 trusted key";
  chip.className = "chip tls";
  chip.title = `${info.hostKey.type} ${info.hostKey.sha256}\n${
    trust === "known_hosts" ? "Matches ~/.ssh/known_hosts" : "Trusted in SFTP Browser"
  }`;
  $("#status-ro").hidden = !info.readOnly;
  $("#status-software").textContent = (info.serverVersion || "").replace(/^SSH-2\.0-/, "");
  document.body.classList.toggle("read-only", !!info.readOnly);
  document.title = `${info.user}@${info.host} — SFTP Browser`;

  $("#view-connect").hidden = true;
  $("#view-browse").hidden = false;
  switchTab("files");
  renderServer();
  buildTree();
  const start = startPath ? joinPath(info.home || "/", startPath) : info.home || "/";
  if (!(await navigate(start)) && start !== (info.home || "/")) await navigate(info.home || "/");
  $("#files-wrap").focus();
}

async function disconnect() {
  if (activeTransfers() && !(await ask({ title: "Cancel transfers?", text: "Disconnecting stops the transfers in progress.", ok: "Disconnect", danger: true }))) {
    return;
  }
  failTransfers("Cancelled.");
  if (state.host) {
    state.host.onclose = null;
    try {
      await state.host.request("disconnect");
    } catch {
      /* already gone */
    }
    state.host.close();
  }
  state.host = null;
  showConnectView();
}

function showConnectView() {
  $("#status").hidden = true;
  $("#btn-disconnect").hidden = true;
  $("#view-browse").hidden = true;
  $("#view-connect").hidden = false;
  document.body.classList.remove("read-only");
  for (const d of $$("dialog[open]")) d.close("cancel");
  document.title = "SFTP Browser";
}

/* =====================================================================
 * Folder tree (folders and links to folders only; loads as you expand)
 * ===================================================================== */

function makeNode(path, name, kind, depth) {
  const li = el("li", { role: "treeitem" });
  const row = el(
    "div",
    { class: `row${path === "/" ? " root" : ""}`, style: `--depth:${depth}`, title: path },
    el("span", { class: "twisty" }, icon("chevron")),
    fileIcon(kind),
    el("span", { class: "label", text: name }),
  );
  const ul = el("ul", { role: "group", hidden: true });
  li.append(row, ul);
  const node = { path, li, row, ul, depth, loaded: false, loading: null };
  row.addEventListener("click", (e) => {
    if (e.target.closest(".twisty")) toggle(node);
    else navigate(path);
  });
  row.addEventListener("dblclick", (e) => {
    if (!e.target.closest(".twisty")) toggle(node);
  });
  state.nodes.set(path, node);
  return node;
}

function buildTree() {
  const tree = $("#tree");
  tree.replaceChildren();
  const root = makeNode("/", "/", "folder", 0);
  tree.append(root.li);
}

function setTreeChildren(node, entries) {
  // Keep the expansion of subfolders that are still there.
  const old = new Map([...node.ul.children].map((li) => [li.dataset.path, li]));
  node.ul.replaceChildren();
  const dirs = entries.filter(isDir).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of dirs) {
    const path = joinPath(node.path, e.name);
    const keep = old.get(path);
    if (keep && state.nodes.has(path)) {
      node.ul.append(keep);
      continue;
    }
    for (const p of [...state.nodes.keys()]) if (isUnder(p, path)) state.nodes.delete(p);
    const child = makeNode(path, e.name, e.kind === "link" ? "folder-link" : "folder", node.depth + 1);
    child.li.dataset.path = path;
    if (e.name.startsWith(".")) child.li.classList.add("hidden-dir");
    child.li.hidden = e.name.startsWith(".") && !state.showHidden;
    node.ul.append(child.li);
  }
  // Drop nodes for folders that went away.
  for (const [path] of old) if (!dirs.some((e) => joinPath(node.path, e.name) === path)) {
    for (const p of [...state.nodes.keys()]) if (isUnder(p, path)) state.nodes.delete(p);
  }
  node.loaded = true;
  node.li.classList.toggle("leaf", !dirs.length);
}

async function loadNode(node) {
  if (node.loaded) return true;
  if (!node.loading) {
    node.loading = (async () => {
      try {
        const res = await state.host.request("list", { path: node.path });
        setTreeChildren(node, res.entries);
        return true;
      } catch (err) {
        node.row.title = `${node.path}\n${err.message}`;
        node.li.classList.add("leaf");
        return false;
      } finally {
        node.loading = null;
      }
    })();
  }
  return node.loading;
}

async function toggle(node) {
  if (node.li.classList.contains("open")) {
    node.li.classList.remove("open");
    node.ul.hidden = true;
    return;
  }
  await loadNode(node);
  node.li.classList.add("open");
  node.ul.hidden = false;
}

/** Expand the tree down to `path`, adding nodes for folders it can't list. */
async function reveal(path) {
  let node = state.nodes.get("/");
  for (const part of pathParts(path).slice(1)) {
    if (!state.nodes.has(part.path)) await loadNode(node);
    if (!state.nodes.has(part.path)) {
      // An unreadable parent: add the step anyway, so the path still shows.
      const child = makeNode(part.path, part.name, "folder", node.depth + 1);
      child.li.dataset.path = part.path;
      node.ul.append(child.li);
      node.li.classList.remove("leaf");
    }
    node.li.classList.add("open");
    node.ul.hidden = false;
    node = state.nodes.get(part.path);
    if (node.li.hidden) node.li.hidden = false;
  }
  for (const n of $$("#tree .row.selected")) n.classList.remove("selected");
  node.row.classList.add("selected");
  node.row.scrollIntoView({ block: "nearest" });
}

function onTreeKey(e) {
  const rows = $$("#tree .row").filter((r) => r.offsetParent !== null);
  const cur = $("#tree .row.selected");
  const i = rows.indexOf(cur);
  const node = cur && state.nodes.get(cur.title.split("\n")[0]);
  if (e.key === "ArrowDown" && i < rows.length - 1) rows[i + 1].click();
  else if (e.key === "ArrowUp" && i > 0) rows[i - 1].click();
  else if (e.key === "ArrowRight" && node && !node.li.classList.contains("open")) toggle(node);
  else if (e.key === "ArrowLeft" && node) {
    if (node.li.classList.contains("open")) toggle(node);
    else if (node.path !== "/") navigate(parentPath(node.path));
  } else return;
  e.preventDefault();
}

/* =====================================================================
 * Folder listing
 * ===================================================================== */

async function navigate(path, { keepSelection = false, select = null } = {}) {
  path = normPath(path);
  const seq = ++state.navSeq;
  showError("#files-error", null);
  $("#files-status").textContent = "Loading…";
  let res;
  try {
    res = await state.host.request("list", { path });
  } catch (err) {
    if (seq !== state.navSeq) return false;
    showError("#files-error", err);
    $("#files-status").textContent = "";
    return false;
  }
  if (seq !== state.navSeq) return false;
  const changedDir = res.path !== state.cwd;
  state.cwd = res.path;
  state.listing = res.entries;
  if (changedDir && !keepSelection) {
    state.selected.clear();
    state.anchor = null;
  } else {
    const names = new Set(res.entries.map((e) => e.name));
    for (const n of [...state.selected]) if (!names.has(n)) state.selected.delete(n);
  }
  if (select) {
    state.selected = new Set(select);
    state.anchor = select[0] || null;
  }
  if (changedDir) $("#file-filter").value = "";
  renderCrumbs();
  renderFiles();
  const node = state.nodes.get(res.path);
  if (node) setTreeChildren(node, res.entries);
  await reveal(res.path);
  return true;
}

const refresh = (opts = {}) => navigate(state.cwd, { keepSelection: true, ...opts });

function renderCrumbs() {
  const nav = $("#crumbs");
  nav.replaceChildren();
  pathParts(state.cwd).forEach((p, i) => {
    if (i > 1) nav.append(el("span", { class: "slash", text: "/" }));
    nav.append(el("button", { text: p.name, title: p.path, onclick: () => navigate(p.path) }));
  });
  $("#btn-up").disabled = state.cwd === "/";
  $("#drop-target").textContent = state.cwd;
}

function visibleEntries() {
  const q = $("#file-filter").value.trim().toLowerCase();
  const list = state.listing.filter(
    (e) => (state.showHidden || !e.name.startsWith(".")) && (!q || e.name.toLowerCase().includes(q)),
  );
  return sortEntries(list, state.sort.key, state.sort.desc);
}

function renderFiles() {
  const body = $("#files-body");
  const entries = visibleEntries();
  body.replaceChildren(
    ...entries.map((e) => {
      const kind = iconKind(e);
      const size = isDir(e) || (e.kind === "link" && !e.targetKind) ? "" : formatSize(e.kind === "link" ? e.targetSize : e.size);
      const tr = el(
        "tr",
        {
          class: [state.selected.has(e.name) && "selected", e.name.startsWith(".") && "hidden-file"]
            .filter(Boolean)
            .join(" "),
          dataset: { name: e.name },
          title: e.kind === "link" ? `${e.name} → ${e.target ?? "?"}` : e.name,
        },
        el(
          "td",
          { class: "c-name" },
          el(
            "div",
            { class: "name-cell" },
            fileIcon(kind),
            el("span", { class: "fname", text: e.name }),
            e.kind === "link" && el("span", { class: "link-target", text: `→ ${e.target ?? "?"}` }),
          ),
        ),
        el("td", { class: "c-size", text: size }),
        el("td", { class: "c-mtime", text: formatTime(e.mtime) }),
        el("td", { class: "c-perms", text: e.perms || "", title: e.mode != null ? formatMode(e.mode) : "" }),
        el("td", { class: "c-owner", text: e.owner ?? (e.uid != null ? String(e.uid) : "") }),
      );
      return tr;
    }),
  );
  for (const th of $$("#files th[data-sort]")) {
    th.classList.toggle("sorted", th.dataset.sort === state.sort.key);
    th.classList.toggle("desc", th.dataset.sort === state.sort.key && state.sort.desc);
  }
  const empty = $("#files-empty");
  const hiddenCount = state.listing.length - entries.length;
  empty.hidden = entries.length > 0;
  empty.textContent = state.listing.length
    ? "Nothing matches. " + (hiddenCount && !state.showHidden ? "Some items are hidden files." : "")
    : readOnly()
      ? "This folder is empty."
      : "This folder is empty. Drop files here to upload them.";
  syncSelection();
}

function selectedEntries() {
  return state.listing.filter((e) => state.selected.has(e.name));
}

function syncSelection() {
  for (const tr of $$("#files-body tr")) tr.classList.toggle("selected", state.selected.has(tr.dataset.name));
  const sel = selectedEntries();
  const files = sel.filter((e) => !isDir(e));
  $("#btn-download").disabled = !files.length;
  $("#btn-rename").disabled = sel.length !== 1;
  $("#btn-chmod").disabled = !sel.length;
  $("#btn-delete").disabled = !sel.length;
  const total = state.listing.filter((e) => state.showHidden || !e.name.startsWith(".")).length;
  let text = `${total} ${total === 1 ? "item" : "items"}`;
  const hidden = state.listing.length - total;
  if (hidden) text += ` (${hidden} hidden)`;
  if (sel.length) {
    const bytes = files.reduce((n, e) => n + (e.kind === "link" ? e.targetSize ?? 0 : e.size ?? 0), 0);
    text += ` · ${sel.length} selected${files.length ? `, ${formatSize(bytes)}` : ""}`;
  }
  $("#files-status").textContent = text;
}

function rowName(tr) {
  return tr && tr.dataset.name;
}

function onRowClick(e) {
  const tr = e.target.closest("#files-body tr");
  if (!tr) {
    if (e.target.closest(".files-wrap") && !e.target.closest("thead")) {
      state.selected.clear();
      syncSelection();
    }
    return;
  }
  const name = rowName(tr);
  if (e.shiftKey && state.anchor) {
    const names = visibleEntries().map((x) => x.name);
    const a = names.indexOf(state.anchor);
    const b = names.indexOf(name);
    if (!(e.metaKey || e.ctrlKey)) state.selected.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) state.selected.add(names[i]);
  } else if (e.metaKey || e.ctrlKey) {
    if (state.selected.has(name)) state.selected.delete(name);
    else state.selected.add(name);
    state.anchor = name;
  } else {
    state.selected = new Set([name]);
    state.anchor = name;
  }
  syncSelection();
}

function openEntry(e) {
  if (!e) return;
  if (isDir(e)) navigate(joinPath(state.cwd, e.name));
  else if (e.kind === "link" && !e.targetKind) toast(`The link points to ${e.target ?? "nothing"}, which doesn't exist`);
  else if (e.kind === "other") toast("That's a special file (device, socket or pipe)");
  else openPreview(e);
}

function onRowDblClick(e) {
  const tr = e.target.closest("#files-body tr");
  if (tr) openEntry(state.listing.find((x) => x.name === rowName(tr)));
}

function onFilesKey(e) {
  if (e.target.closest("input, textarea, select, dialog") || $("dialog[open]")) return;
  if (e.target.closest("button") && (e.key === "Enter" || e.key === " ")) return;
  const names = visibleEntries().map((x) => x.name);
  const cur = state.anchor ? names.indexOf(state.anchor) : -1;
  const move = (i) => {
    if (i < 0 || i >= names.length) return;
    if (e.shiftKey && state.anchor) state.selected.add(names[i]);
    else state.selected = new Set([names[i]]);
    state.anchor = names[i];
    syncSelection();
    $(`#files-body tr:nth-child(${i + 1})`)?.scrollIntoView({ block: "nearest" });
  };
  const mod = e.metaKey || e.ctrlKey;
  if (e.key === "ArrowDown" && !e.altKey) move(cur + 1);
  else if (e.key === "ArrowUp" && e.altKey) goUp();
  else if (e.key === "ArrowUp") move(cur < 0 ? 0 : cur - 1);
  else if (e.key === "Home") move(0);
  else if (e.key === "End") move(names.length - 1);
  else if (e.key === "Enter" || (e.key === "ArrowDown" && e.altKey)) {
    const sel = selectedEntries();
    if (sel.length === 1) openEntry(sel[0]);
  } else if (e.key === "Backspace") goUp();
  else if ((e.key === "Delete" || (e.key === "Backspace" && mod)) && !readOnly()) deleteSelected();
  else if (e.key === "F2" && !readOnly()) renameSelected();
  else if (mod && e.key.toLowerCase() === "a") {
    state.selected = new Set(names);
    syncSelection();
  } else if (e.key === "Escape") {
    state.selected.clear();
    syncSelection();
  } else return;
  e.preventDefault();
}

function goUp() {
  if (state.cwd && state.cwd !== "/") {
    const from = baseName(state.cwd);
    navigate(parentPath(state.cwd), { select: [from] });
  }
}

/* =====================================================================
 * Dialogs
 * ===================================================================== */

/**
 * A small modal prompt. With `value`, asks for text (validated by `check`,
 * which returns an error message or null). Resolves to the text / true /
 * "alt" (the optional third button), or null when cancelled. With `all`,
 * resolves to { choice, all }.
 */
function ask({ title, text = "", items = null, value = null, ok = "OK", alt = null, danger = false, check = null, all = null, select = null }) {
  const dlg = $("#ask-dialog");
  $("#ask-title").textContent = title;
  $("#ask-text").textContent = text;
  $("#ask-text").hidden = !text;
  const list = $("#ask-list");
  list.hidden = !items;
  list.replaceChildren(...(items || []).slice(0, 50).map((t) => el("li", { text: t })));
  if (items && items.length > 50) list.append(el("li", { text: `…and ${items.length - 50} more` }));
  const input = $("#ask-input");
  input.hidden = value === null;
  input.value = value ?? "";
  $("#ask-error").hidden = true;
  $("#ask-ok").textContent = ok;
  $("#ask-ok").className = `${danger ? "danger" : "primary"} default-last`;
  $("#ask-alt").hidden = !alt;
  $("#ask-alt").textContent = alt || "";
  $("#ask-all-wrap").hidden = !all;
  $("#ask-all").checked = false;
  $("#ask-all-text").textContent = all || "";
  dlg.returnValue = "";
  const form = $("#ask-form");
  return new Promise((resolve) => {
    const onSubmit = (ev) => {
      if (value === null || ev.submitter?.value === "cancel") return;
      const err = check && check(input.value);
      if (err) {
        ev.preventDefault();
        $("#ask-error").textContent = err;
        $("#ask-error").hidden = false;
        input.focus();
      }
    };
    const onAlt = () => dlg.close("alt");
    form.addEventListener("submit", onSubmit);
    $("#ask-alt").addEventListener("click", onAlt);
    dlg.addEventListener(
      "close",
      () => {
        form.removeEventListener("submit", onSubmit);
        $("#ask-alt").removeEventListener("click", onAlt);
        const r = dlg.returnValue;
        let out = r === "ok" ? (value === null ? true : input.value) : r === "alt" ? "alt" : null;
        if (all) out = out === null ? null : { choice: out, all: $("#ask-all").checked };
        resolve(out);
      },
      { once: true },
    );
    dlg.showModal();
    if (value !== null) {
      input.focus();
      if (select) input.setSelectionRange(...select);
      else input.select();
    } else {
      (danger ? $("#ask-cancel") : $("#ask-ok")).focus();
    }
  });
}

/* =====================================================================
 * File operations
 * ===================================================================== */

async function run(op, params, okMessage) {
  try {
    const res = await state.host.request(op, params);
    if (okMessage) toast(okMessage);
    return res;
  } catch (err) {
    showError("#files-error", err);
    return null;
  }
}

async function makeFolder() {
  const names = new Set(state.listing.map((e) => e.name));
  const name = await ask({
    title: "New folder",
    text: `In ${state.cwd}`,
    value: "New folder",
    ok: "Create",
    check: (v) => badName(v) || (names.has(v) ? `“${v}” already exists here.` : null),
  });
  if (name === null) return;
  if (await run("mkdir", { path: joinPath(state.cwd, name) }, `Created “${name}”`)) await refresh({ select: [name] });
}

async function renameSelected() {
  const [e] = selectedEntries();
  if (!e) return;
  const names = new Set(state.listing.map((x) => x.name));
  const dot = e.name.lastIndexOf(".");
  const name = await ask({
    title: `Rename “${e.name}”`,
    value: e.name,
    ok: "Rename",
    select: [0, !isDir(e) && dot > 0 ? dot : e.name.length],
    check: (v) => badName(v) || (v !== e.name && names.has(v) ? `“${v}” already exists here.` : null),
  });
  if (name === null || name === e.name) return;
  const from = joinPath(state.cwd, e.name);
  const to = joinPath(state.cwd, name);
  if (await run("rename", { from, to }, `Renamed to “${name}”`)) {
    if (isDir(e)) for (const p of [...state.nodes.keys()]) if (isUnder(p, from)) state.nodes.delete(p);
    await refresh({ select: [name] });
  }
}

async function deleteSelected() {
  const sel = selectedEntries();
  if (!sel.length) return;
  const folders = sel.filter((e) => e.kind === "dir");
  const what = sel.length === 1 ? `“${sel[0].name}”` : `${sel.length} items`;
  const ok = await ask({
    title: `Delete ${what}?`,
    text: folders.length
      ? `Folders are deleted with everything in them. This can't be undone.`
      : "This can't be undone.",
    items: sel.length > 1 ? sel.map((e) => e.name + (e.kind === "dir" ? "/" : "")) : null,
    ok: "Delete",
    danger: true,
  });
  if (!ok) return;
  const paths = sel.map((e) => joinPath(state.cwd, e.name));
  $("#files-status").textContent = `Deleting ${what}…`;
  const res = await run("remove", { paths, recursive: true });
  if (res) {
    toast(`Deleted ${res.removed} ${res.removed === 1 ? "item" : "items"}`);
    for (const p of paths) for (const n of [...state.nodes.keys()]) if (isUnder(n, p)) state.nodes.delete(n);
  }
  state.selected.clear();
  await refresh();
}

async function chmodSelected() {
  const sel = selectedEntries();
  if (!sel.length) return;
  const dlg = $("#perm-dialog");
  const boxes = $$("#perm-dialog input[data-bit]");
  const octal = $("#perm-octal");
  const first = sel[0].mode ?? 0o644;
  const special = first & 0o7000;
  const setBoxes = (mode) => boxes.forEach((b) => (b.checked = (mode & Number(b.dataset.bit)) !== 0));
  const fromBoxes = () => boxes.reduce((m, b) => m | (b.checked ? Number(b.dataset.bit) : 0), special);
  setBoxes(first);
  octal.value = formatMode(first);
  $("#perm-title").textContent = sel.length === 1 ? `Permissions of “${sel[0].name}”` : `Permissions of ${sel.length} items`;
  $("#perm-sub").textContent =
    sel.length === 1
      ? `Currently ${sel[0].perms || formatMode(first)}${sel[0].owner ? `, owned by ${sel[0].owner}:${sel[0].group}` : ""}.`
      : "The same permissions are set on every selected item.";
  $("#perm-error").hidden = true;
  boxes.forEach((b) => (b.onchange = () => (octal.value = formatMode(fromBoxes()))));
  octal.oninput = () => {
    const m = parseMode(octal.value);
    if (m !== null) setBoxes(m);
  };
  const form = $("#perm-form");
  const onSubmit = (ev) => {
    if (ev.submitter?.value === "cancel") return;
    if (parseMode(octal.value) === null) {
      ev.preventDefault();
      $("#perm-error").textContent = "Enter an octal mode such as 644 or 755, or rwxr-xr-x.";
      $("#perm-error").hidden = false;
    }
  };
  form.addEventListener("submit", onSubmit);
  dlg.returnValue = "";
  const result = await new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue), { once: true });
    dlg.showModal();
    octal.focus();
    octal.select();
  });
  form.removeEventListener("submit", onSubmit);
  if (result !== "ok") return;
  const mode = parseMode(octal.value);
  let done = 0;
  for (const e of sel) {
    if (await run("chmod", { path: joinPath(state.cwd, e.name), mode })) done++;
    else break;
  }
  if (done) toast(`Set ${formatMode(mode)} on ${done} ${done === 1 ? "item" : "items"}`);
  await refresh();
}

/* =====================================================================
 * Transfers
 * ===================================================================== */

const transfers = [];

function activeTransfers() {
  return transfers.filter((t) => t.status === "running" || t.status === "queued").length;
}

function addTransfer(direction, name, size) {
  const t = { direction, name, size, done: 0, status: "queued", cancelled: false, error: null };
  const bar = el("progress", { max: Math.max(size, 1), value: 0 });
  const info = el("span", { class: "tinfo", text: "Waiting…" });
  t.li = el(
    "li",
    {},
    el("span", { class: "tname", text: `${direction === "up" ? "↑" : "↓"} ${name}`, title: name }),
    el("button", {
      class: "tcancel",
      title: "Cancel",
      text: "✕",
      onclick: () => {
        if (t.status === "running" || t.status === "queued") t.cancelled = true;
        else removeTransfer(t);
      },
    }),
    info,
    bar,
  );
  t.update = () => {
    bar.value = t.done;
    bar.max = Math.max(t.size, 1);
    t.li.className = t.status;
    if (t.status === "running") {
      const pct = t.size ? Math.floor((100 * t.done) / t.size) : 0;
      info.textContent = `${formatSize(t.done)} of ${formatSize(t.size)} · ${pct}%`;
    } else if (t.status === "done") info.textContent = `Done · ${formatSize(t.size)}`;
    else if (t.status === "error") info.textContent = t.error;
    else if (t.status === "cancelled") info.textContent = "Cancelled";
  };
  transfers.push(t);
  $("#transfer-list").append(t.li);
  $("#transfers").hidden = false;
  return t;
}

function removeTransfer(t) {
  t.li.remove();
  transfers.splice(transfers.indexOf(t), 1);
  $("#transfers").hidden = transfers.length === 0;
}

function finishTransfer(t, status, error) {
  t.status = status;
  t.error = error || null;
  t.update();
  if (status === "done" || status === "cancelled") setTimeout(() => t.li.isConnected && removeTransfer(t), 6000);
}

function failTransfers(message) {
  for (const t of transfers) {
    if (t.status === "running" || t.status === "queued") {
      t.cancelled = true;
      finishTransfer(t, "error", message);
    }
  }
}

// One transfer at a time per tab: the helper handles requests in order, so
// running several at once wouldn't be faster and would delay browsing.
let queue = Promise.resolve();
function enqueue(job) {
  queue = queue.then(job, job);
  return queue;
}

/** Read a remote file into memory; returns { bytes, size } or null if cancelled. */
async function fetchFile(path, t, limit) {
  const opened = await state.host.request("openRead", { path, limit });
  const want = limit === undefined ? opened.size : Math.min(limit, opened.size);
  if (t) {
    t.size = want;
    t.status = "running";
    t.update();
  }
  const parts = [];
  let got = 0;
  try {
    while (got < want) {
      if (t && t.cancelled) return null;
      const r = await state.host.request("read", { handle: opened.handle, length: Math.min(CHUNK, Math.max(want - got, 1)) });
      const bytes = base64ToBytes(r.data);
      parts.push(bytes);
      got += bytes.length;
      if (t) {
        t.done = got;
        t.update();
      }
      if (r.eof || !bytes.length) break;
    }
  } finally {
    state.host.request("close", { handle: opened.handle }).catch(() => {});
  }
  return { parts, size: opened.size, got };
}

function downloadPaths(entries) {
  for (const e of entries) {
    const path = joinPath(state.cwd, e.name);
    const size = e.kind === "link" ? e.targetSize ?? 0 : e.size ?? 0;
    const t = addTransfer("down", e.name, size);
    enqueue(async () => {
      if (t.cancelled) return finishTransfer(t, "cancelled");
      try {
        const res = await fetchFile(path, t);
        if (!res) return finishTransfer(t, "cancelled");
        saveBlob(e.name, new Blob(res.parts, { type: "application/octet-stream" }));
        t.size = res.got;
        finishTransfer(t, "done");
      } catch (err) {
        finishTransfer(t, "error", err.message);
      }
    });
  }
}

function downloadSelected() {
  const sel = selectedEntries();
  const files = sel.filter((e) => !isDir(e) && e.kind !== "other" && !(e.kind === "link" && !e.targetKind));
  if (sel.some(isDir)) toast("Folders are skipped: open a folder and select the files in it");
  if (files.length) downloadPaths(files);
}

/**
 * Upload browser File objects into `dir`. Existing files are only replaced
 * after asking (or when the user chose "replace all").
 */
async function uploadFiles(files, dir = state.cwd) {
  if (readOnly() || !files.length) return;
  let policy = null; // "replace" | "skip" for all remaining
  const jobs = [];
  for (const file of files) {
    const t = addTransfer("up", file.name, file.size);
    jobs.push(
      enqueue(async () => {
        if (t.cancelled) return finishTransfer(t, "cancelled");
        const path = joinPath(dir, file.name);
        let opened;
        try {
          try {
            opened = await state.host.request("openWrite", { path, overwrite: policy === "replace" });
          } catch (err) {
            if (err.code !== "exists") throw err;
            let choice = policy;
            if (!choice) {
              const ans = await ask({
                title: `Replace “${file.name}”?`,
                text: `A file with this name already exists in ${dir}.`,
                ok: "Replace",
                alt: "Skip",
                danger: true,
                all: files.length > 1 ? "Do this for all conflicts" : null,
              });
              const pick = files.length > 1 ? ans && ans.choice : ans;
              choice = pick === true ? "replace" : pick === "alt" ? "skip" : null;
              if (choice && ans && ans.all) policy = choice;
            }
            if (choice !== "replace") return finishTransfer(t, "cancelled");
            opened = await state.host.request("openWrite", { path, overwrite: true });
          }
          t.status = "running";
          t.update();
          for (let off = 0; off < file.size; off += CHUNK) {
            if (t.cancelled) {
              await state.host.request("close", { handle: opened.handle, abort: true });
              return finishTransfer(t, "cancelled");
            }
            const bytes = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
            await state.host.request("write", { handle: opened.handle, data: bytesToBase64(bytes) });
            t.done = off + bytes.length;
            t.update();
          }
          await state.host.request("close", { handle: opened.handle });
          finishTransfer(t, "done");
        } catch (err) {
          if (opened) state.host.request("close", { handle: opened.handle, abort: true }).catch(() => {});
          finishTransfer(t, "error", err.message);
        }
      }),
    );
  }
  await Promise.all(jobs);
  if (state.cwd === dir) await refresh({ select: files.map((f) => f.name) });
}

function setupDropZone() {
  const panel = $("#files-panel");
  const zone = $("#dropzone");
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  panel.addEventListener("dragenter", (e) => {
    if (!hasFiles(e) || readOnly() || !state.cwd) return;
    depth++;
    zone.hidden = false;
  });
  panel.addEventListener("dragleave", () => {
    if (--depth <= 0) {
      depth = 0;
      zone.hidden = true;
    }
  });
  panel.addEventListener("dragover", (e) => {
    if (!hasFiles(e) || readOnly()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  panel.addEventListener("drop", (e) => {
    depth = 0;
    zone.hidden = true;
    if (!hasFiles(e) || readOnly()) return;
    e.preventDefault();
    const files = [];
    let folders = 0;
    const items = [...(e.dataTransfer.items || [])];
    [...e.dataTransfer.files].forEach((f, i) => {
      const entry = items[i] && items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (entry && entry.isDirectory) folders++;
      else files.push(f);
    });
    if (folders) toast(`${folders === 1 ? "A folder was" : `${folders} folders were`} skipped: drop files, not folders`);
    uploadFiles(files);
  });
}

/* =====================================================================
 * Preview and edit
 * ===================================================================== */

const preview = { entry: null, path: null, text: null, blobUrl: null };

async function openPreview(e) {
  const dlg = $("#preview-dialog");
  const path = joinPath(state.cwd, e.name);
  const size = e.kind === "link" ? e.targetSize ?? 0 : e.size ?? 0;
  Object.assign(preview, { entry: e, path, text: null });
  if (preview.blobUrl) URL.revokeObjectURL(preview.blobUrl);
  preview.blobUrl = null;
  $("#preview-title").textContent = e.name;
  $("#preview-meta").textContent = [path, formatSize(size), formatTime(e.mtime), e.perms].filter(Boolean).join(" · ");
  $("#preview-note").hidden = true;
  $("#preview-error").hidden = true;
  $("#preview-edit").hidden = true;
  $("#preview-save").hidden = true;
  const body = $("#preview-body");
  body.replaceChildren(el("div", { class: "empty", text: "Loading…" }));
  if (!dlg.open) dlg.showModal();

  const type = imageType(e.name);
  try {
    if (type) {
      if (size > 32 * 1024 * 1024) {
        body.replaceChildren(el("div", { class: "empty", text: "This image is too large to preview. Download it instead." }));
        return;
      }
      const res = await fetchFile(path);
      preview.blobUrl = URL.createObjectURL(new Blob(res.parts, { type }));
      body.replaceChildren(el("div", { class: "img-wrap" }, el("img", { src: preview.blobUrl, alt: e.name })));
      return;
    }
    const res = await fetchFile(path, null, PREVIEW_LIMIT);
    const all = new Uint8Array(res.got);
    let off = 0;
    for (const p of res.parts) {
      all.set(p, off);
      off += p.length;
    }
    const text = decodeText(all);
    if (text === null) {
      body.replaceChildren(
        el("div", { class: "empty", text: "This looks like a binary file, so there's no preview. Download it instead." }),
      );
      return;
    }
    const truncated = res.size > res.got;
    if (truncated) {
      $("#preview-note").textContent = `Showing the first ${formatSize(res.got)} of ${formatSize(res.size)}. Download the file to see all of it.`;
      $("#preview-note").hidden = false;
    }
    preview.text = text;
    body.replaceChildren(el("pre", { text: text || " ", tabIndex: 0 }));
    $("#preview-edit").hidden = readOnly() || truncated || e.kind === "other";
  } catch (err) {
    body.replaceChildren();
    showError("#preview-error", err);
  }
}

function startEdit() {
  const ta = el("textarea", { value: preview.text, spellcheck: false, wrap: "off" });
  ta.addEventListener("input", () => ($("#preview-save").disabled = ta.value === preview.text));
  ta.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      saveEdit();
    }
  });
  $("#preview-body").replaceChildren(ta);
  $("#preview-edit").hidden = true;
  $("#preview-save").hidden = false;
  $("#preview-save").disabled = true;
  ta.focus();
}

async function saveEdit() {
  const ta = $("#preview-body textarea");
  if (!ta || ta.value === preview.text) return;
  const btn = $("#preview-save");
  btn.disabled = true;
  btn.textContent = "Saving…";
  showError("#preview-error", null);
  let opened;
  try {
    const bytes = new TextEncoder().encode(ta.value);
    opened = await state.host.request("openWrite", { path: preview.path, overwrite: true });
    for (let off = 0; off < bytes.length || off === 0; off += CHUNK) {
      await state.host.request("write", { handle: opened.handle, data: bytesToBase64(bytes.subarray(off, off + CHUNK)) });
      if (!bytes.length) break;
    }
    const res = await state.host.request("close", { handle: opened.handle });
    preview.text = ta.value;
    if (res.entry) {
      $("#preview-meta").textContent = [preview.path, formatSize(res.entry.size), formatTime(res.entry.mtime), res.entry.perms]
        .filter(Boolean)
        .join(" · ");
    }
    toast(`Saved ${baseName(preview.path)}`);
    if (parentPath(preview.path) === state.cwd) refresh();
  } catch (err) {
    if (opened) state.host.request("close", { handle: opened.handle, abort: true }).catch(() => {});
    showError("#preview-error", err);
  } finally {
    btn.textContent = "Save";
    btn.disabled = ta.value === preview.text;
  }
}

async function closePreview() {
  const ta = $("#preview-body textarea");
  if (ta && ta.value !== preview.text) {
    const ok = await ask({ title: "Discard your changes?", text: `Your edits to ${baseName(preview.path)} aren't saved.`, ok: "Discard", danger: true });
    if (!ok) return;
  }
  $("#preview-dialog").close();
  $("#preview-body").replaceChildren();
  if (preview.blobUrl) URL.revokeObjectURL(preview.blobUrl);
  preview.blobUrl = null;
}

/* =====================================================================
 * Server tab
 * ===================================================================== */

function renderServer() {
  const i = state.info;
  const stat = (k, v) => v && el("div", { class: "stat" }, el("div", { class: "k", text: k }), el("div", { class: "v", text: v }));
  const h = state.helper || {};
  $("#server-summary").replaceChildren(
    ...[
      stat("Server", i.server),
      stat("User", i.user),
      stat("Home folder", i.home),
      stat("Server software", (i.serverVersion || "").replace(/^SSH-2\.0-/, "")),
      stat("Cipher", i.cipher),
      stat("MAC", i.mac || (i.cipher && /gcm|poly1305/i.test(i.cipher) ? "(built into the cipher)" : null)),
      stat("Compression", i.compression),
      stat("Login", { password: "Password", key: "Private key", agent: "SSH agent" }[i.auth]),
      stat("Mode", i.readOnly ? "Read-only" : "Read and write"),
      stat("SFTP Browser", `${addonVersion() || "?"} · helper ${h.version || "?"} (paramiko ${h.paramiko || "?"}, Python ${h.python || "?"})`),
    ].filter(Boolean),
  );
  const trust = i.hostKey.trust;
  $("#server-key-trust").textContent = trust === "known_hosts" ? "in ~/.ssh/known_hosts" : "trusted in SFTP Browser";
  $("#server-key-trust").className = "chip tls";
  $("#server-key-body").replaceChildren(...keyRows(i.hostKey));
}

/* =====================================================================
 * Tabs, splitter, wiring
 * ===================================================================== */

function switchTab(name) {
  for (const b of $$(".tabs button")) b.classList.toggle("active", b.dataset.tab === name);
  for (const p of $$(".tab-panel")) p.hidden = p.dataset.panel !== name;
}

function setupSplitter() {
  const pane = $(".tree-pane");
  const width = store.get("treeWidth", null);
  if (width) pane.style.width = `${width}px`;
  const bar = $("#splitter");
  bar.addEventListener("pointerdown", (e) => {
    bar.setPointerCapture(e.pointerId);
    bar.classList.add("drag");
    const startX = e.clientX;
    const startW = pane.getBoundingClientRect().width;
    const move = (ev) => {
      const w = Math.max(160, Math.min(window.innerWidth - 420, startW + ev.clientX - startX));
      pane.style.width = `${w}px`;
    };
    const up = () => {
      bar.classList.remove("drag");
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      store.set("treeWidth", Math.round(pane.getBoundingClientRect().width));
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
  });
}

async function applyHashTarget() {
  const raw = decodeURIComponent(location.hash.slice(1) || "");
  if (!raw) return;
  const t = parseTarget(raw);
  const profiles = await loadProfiles();
  const match = profiles.find(
    (p) => p.name === raw || (parseTarget(p.host).host.toLowerCase() === t.host.toLowerCase() && (!t.user || p.user === t.user)),
  );
  const f = $("#connect-form");
  if (match) {
    fillForm(match);
    renderProfiles(match.name);
  }
  f.host.value = t.host;
  if (t.port) f.port.value = t.port;
  if (t.user) f.user.value = t.user;
  if (t.path) f.path.value = t.path;
  syncFormHints();
  syncKeyNote();
  (!f.user.value ? f.user : f.auth.value === "password" ? f.password : $("#btn-connect")).focus();
}

function init() {
  const f = $("#connect-form");
  f.addEventListener("submit", connect);
  f.auth.addEventListener("change", syncFormHints);
  for (const name of ["host", "port"]) f[name].addEventListener("input", syncKeyNote);
  f.host.addEventListener("change", () => {
    const t = parseTarget(f.host.value);
    if (t.user || t.port || t.path) {
      f.host.value = t.host;
      if (t.port && !f.port.value) f.port.value = t.port;
      if (t.user && !f.user.value) f.user.value = t.user;
      if (t.path && !f.path.value) f.path.value = t.path;
      syncKeyNote();
    }
  });
  $("#btn-forget-key").addEventListener("click", async () => {
    await forgetHostKey($("#key-exception-note").dataset.endpoint);
    toast("Host key forgotten");
    syncKeyNote();
  });
  $("#btn-save").addEventListener("click", saveCurrentProfile);
  $("#btn-disconnect").addEventListener("click", disconnect);

  $("#tree").addEventListener("keydown", onTreeKey);
  $("#goto-path").addEventListener("keydown", (e) => {
    const v = e.target.value.trim();
    if (e.key === "Enter" && v) {
      navigate(v.startsWith("~") ? joinPath(state.info.home, v.slice(1).replace(/^\//, "")) : joinPath(state.cwd, v)).then(
        (ok) => ok && (e.target.value = ""),
      );
    }
  });
  for (const b of $$(".tabs button")) b.addEventListener("click", () => switchTab(b.dataset.tab));

  const wrap = $("#files-wrap");
  wrap.tabIndex = 0;
  wrap.addEventListener("click", onRowClick);
  wrap.addEventListener("dblclick", onRowDblClick);
  $("#files-panel").addEventListener("keydown", onFilesKey);
  for (const th of $$("#files th[data-sort]")) {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : key === "mtime" || key === "size" };
      store.set("sort", state.sort);
      renderFiles();
    });
  }
  $("#file-filter").addEventListener("input", renderFiles);
  $("#show-hidden").checked = state.showHidden;
  $("#show-hidden").addEventListener("change", (e) => {
    state.showHidden = e.target.checked;
    store.set("showHidden", state.showHidden);
    for (const li of $$("#tree li.hidden-dir")) li.hidden = !state.showHidden;
    renderFiles();
  });
  $("#btn-up").addEventListener("click", goUp);
  $("#btn-refresh").addEventListener("click", () => refresh());
  $("#btn-download").addEventListener("click", downloadSelected);
  $("#btn-upload").addEventListener("click", () => $("#upload-input").click());
  $("#upload-input").addEventListener("change", (e) => {
    uploadFiles([...e.target.files]);
    e.target.value = "";
  });
  $("#btn-mkdir").addEventListener("click", makeFolder);
  $("#btn-rename").addEventListener("click", renameSelected);
  $("#btn-chmod").addEventListener("click", chmodSelected);
  $("#btn-delete").addEventListener("click", deleteSelected);
  setupDropZone();

  $("#btn-clear-transfers").addEventListener("click", () => {
    for (const t of [...transfers]) if (t.status !== "running" && t.status !== "queued") removeTransfer(t);
  });

  $("#preview-close").addEventListener("click", closePreview);
  $("#preview-dialog").addEventListener("cancel", (e) => {
    e.preventDefault();
    closePreview();
  });
  $("#preview-download").addEventListener("click", () => preview.entry && downloadPaths([preview.entry]));
  $("#preview-edit").addEventListener("click", startEdit);
  $("#preview-save").addEventListener("click", saveEdit);

  $("#btn-copy-known-hosts").addEventListener("click", () => {
    const i = state.info;
    if (i) copy(knownHostsLine(i.host, i.port, i.hostKey), "known_hosts line copied");
  });

  window.addEventListener("beforeunload", (e) => {
    if (activeTransfers()) e.preventDefault();
  });

  setupSplitter();
  syncFormHints();
  renderProfiles();
  applyHashTarget();
  window.addEventListener("hashchange", applyHashTarget);

  $("#btn-copy-cmd").addEventListener("click", copySetupCommand);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && helperWatch) checkHelper();
  });
  checkHelper();
}

init();
