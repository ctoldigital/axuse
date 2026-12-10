/**
 * axuse bridge — connection profiles.
 *
 * Every browser profile running the extension is one "connection", identified
 * by a stable id the extension keeps in that profile's storage. This module
 * owns what people see: readable names and the default, saved in
 * connections.json next to bridge.json so every axuse process agrees.
 *
 * The rule that matters: a request resolves to exactly one known profile or
 * fails. It never moves to another account because the wanted one is offline.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AxError, Codes } from "../core/errors.js";

export function bridgeDir() {
  const override = process.env.AXUSE_BRIDGE_DIR?.trim();
  if (override) return resolve(override);
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? homedir(), "axuse");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "axuse");
  }
  return join(process.env.XDG_RUNTIME_DIR ?? join(homedir(), ".cache"), "axuse");
}

/** A name requested by `ax_profiles {op:"add"}` goes to the next new profile
 *  that connects within this window. */
const PENDING_NAME_MS = 15 * 60_000;
const MAX_NAME = 60;

const file = () => join(bridgeDir(), "connections.json");

function load() {
  try {
    const data = JSON.parse(readFileSync(file(), "utf8"));
    return { ...data, profiles: data.profiles ?? {} };
  } catch {
    return { profiles: {} };
  }
}

function save(data) {
  mkdirSync(bridgeDir(), { recursive: true, mode: 0o700 });
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file());
}

/** Connections that have not (or, for old extensions, never will) report a
 *  stable id are routable but never saved. */
export const isStableId = (id) => typeof id === "string" && !/^(pending|legacy)-/.test(id);

export function browserFromUserAgent(ua) {
  const s = String(ua ?? "");
  if (/\bEdg\//.test(s)) return "Edge";
  if (/\bOPR\//.test(s)) return "Opera";
  if (/\bChrome\//.test(s)) return "Chrome";
  return "Browser";
}

function uniqueName(data, wanted, selfId) {
  const taken = new Set(Object.entries(data.profiles)
    .filter(([id]) => id !== selfId).map(([, p]) => p.name.toLowerCase()));
  if (!taken.has(wanted.toLowerCase())) return wanted;
  let n = 2;
  while (taken.has(`${wanted} ${n}`.toLowerCase())) n++;
  return `${wanted} ${n}`;
}

/** Record that a profile connected. The first one ever seen becomes the
 *  default, so adding a second browser never redirects existing work. */
export function touchProfile(id, { ua } = {}) {
  if (!isStableId(id)) return null;
  const data = load();
  let entry = data.profiles[id];
  if (!entry) {
    const browser = browserFromUserAgent(ua);
    const pending = data.pendingName && Date.now() - data.pendingName.at < PENDING_NAME_MS ? data.pendingName.name : null;
    delete data.pendingName;
    entry = data.profiles[id] = { name: uniqueName(data, pending ?? browser, id), browser };
    if (!data.default) data.default = id;
  }
  entry.lastSeen = new Date().toISOString();
  save(data);
  return { id, name: entry.name, browser: entry.browser, default: data.default === id };
}

export function nameOf(id) {
  return load().profiles[id]?.name ?? (isStableId(id) ? id : "(unnamed)");
}

export function listProfiles(onlineIds = []) {
  const data = load();
  const online = new Set(onlineIds);
  const rows = Object.entries(data.profiles).map(([id, p]) => ({
    name: p.name, browser: p.browser, id, connected: online.has(id), default: data.default === id, last_seen: p.lastSeen,
  }));
  for (const id of online) {
    if (data.profiles[id]) continue;
    rows.push({ name: "(unnamed)", browser: "unknown", id, connected: true, default: false,
      note: "Reload the axuse extension in that browser to name it." });
  }
  return rows;
}

function describe(onlineIds) {
  const rows = listProfiles(onlineIds);
  if (!rows.length) return "none known yet";
  return rows.map((r) => `"${r.name}" (${r.connected ? "connected" : "offline"}${r.default ? ", default" : ""})`).join(", ");
}

function findIn(data, ref) {
  const want = String(ref).trim().toLowerCase();
  return Object.keys(data.profiles).find((id) => id.toLowerCase() === want || data.profiles[id].name.toLowerCase() === want) ?? null;
}

function requireProfile(data, ref, onlineIds) {
  const id = findIn(data, ref);
  if (id) return id;
  throw new AxError(Codes.COMMAND_REJECTED,
    `No browser profile named "${ref}". Known profiles: ${describe(onlineIds)}.`,
    { hint: 'List them with ax_profiles; add one with ax_profiles {op:"add"}.', retry: "never" });
}

function offline(what, onlineIds) {
  return new AxError(Codes.ATTACH_FAILED,
    `${what} is not connected. axuse will not use a different profile instead. Profiles: ${describe(onlineIds)}.`,
    { hint: "Open that browser profile with the axuse extension enabled and retry, or name another profile.", retry: "retry" });
}

/** The one connection a request goes to. */
export function chooseProfile(ref, onlineIds) {
  const data = load();
  if (ref) {
    const id = requireProfile(data, ref, onlineIds);
    if (!onlineIds.includes(id)) throw offline(`Browser profile "${data.profiles[id].name}"`, onlineIds);
    return id;
  }
  if (data.default && data.profiles[data.default]) {
    if (!onlineIds.includes(data.default)) throw offline(`The default browser profile "${data.profiles[data.default].name}"`, onlineIds);
    return data.default;
  }
  if (onlineIds.length === 1 && Object.keys(data.profiles).length <= 1) return onlineIds[0];
  if (!onlineIds.length) throw offline("The axuse extension", onlineIds);
  throw new AxError(Codes.COMMAND_REJECTED,
    `Several browser profiles are known and none is the default: ${describe(onlineIds)}.`,
    { hint: 'Pass profile:"<name>", or set one with ax_profiles {op:"default", profile:"<name>"}.', retry: "never" });
}

export function renameProfile(ref, name, onlineIds = []) {
  const clean = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length > MAX_NAME) {
    throw new AxError(Codes.COMMAND_REJECTED, `A profile name needs 1-${MAX_NAME} characters.`, { retry: "never" });
  }
  const data = load();
  const id = requireProfile(data, ref, onlineIds);
  if (uniqueName(data, clean, id) !== clean) {
    throw new AxError(Codes.COMMAND_REJECTED, `Another profile is already named "${clean}".`, { retry: "never" });
  }
  data.profiles[id].name = clean;
  save(data);
  return { id, name: clean };
}

export function setDefaultProfile(ref, onlineIds = []) {
  const data = load();
  const id = requireProfile(data, ref, onlineIds);
  data.default = id;
  save(data);
  return { id, name: data.profiles[id].name };
}

export function forgetProfile(ref, onlineIds = []) {
  const data = load();
  const id = requireProfile(data, ref, onlineIds);
  const { name } = data.profiles[id];
  delete data.profiles[id];
  if (data.default === id) delete data.default;
  save(data);
  return { id, name };
}

export function setPendingName(name) {
  const data = load();
  data.pendingName = { name: String(name).replace(/\s+/g, " ").trim().slice(0, MAX_NAME), at: Date.now() };
  save(data);
}

/* ------------------------------------------------------ installed browsers */

function userDataDirs() {
  if (process.platform === "win32") {
    const root = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return {
      chrome: join(root, "Google", "Chrome", "User Data"),
      "chrome-beta": join(root, "Google", "Chrome Beta", "User Data"),
      edge: join(root, "Microsoft", "Edge", "User Data"),
      "edge-beta": join(root, "Microsoft", "Edge Beta", "User Data"),
    };
  }
  if (process.platform === "darwin") {
    const root = join(homedir(), "Library", "Application Support");
    return {
      chrome: join(root, "Google", "Chrome"),
      "chrome-beta": join(root, "Google", "Chrome Beta"),
      edge: join(root, "Microsoft Edge"),
      "edge-beta": join(root, "Microsoft Edge Beta"),
      chromium: join(root, "Chromium"),
    };
  }
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return {
    chrome: join(root, "google-chrome"),
    "chrome-beta": join(root, "google-chrome-beta"),
    edge: join(root, "microsoft-edge"),
    "edge-beta": join(root, "microsoft-edge-beta"),
    chromium: join(root, "chromium"),
  };
}

/** Installed browsers and their profiles, by display name. Reads only the
 *  profile list in "Local State" — no cookies, history or account data. */
export function discoverBrowsers(dirs = userDataDirs()) {
  const found = [];
  for (const [browser, dir] of Object.entries(dirs)) {
    try {
      const cache = JSON.parse(readFileSync(join(dir, "Local State"), "utf8")).profile?.info_cache ?? {};
      const profiles = Object.entries(cache).map(([directory, p]) => ({ directory, name: p?.name ?? directory }));
      if (profiles.length) found.push({ browser, profiles });
    } catch { /* not installed, or never started */ }
  }
  return found;
}
