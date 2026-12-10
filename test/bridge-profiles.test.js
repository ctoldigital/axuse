/**
 * Several browser profiles on one bridge: names and a default that persist,
 * requests that reach exactly the named profile, and a clear failure (never a
 * different account) when it is offline.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeHub, BridgeClient, getBridge, readInfo, __resetBridgeForTests } from "../src/bridge/hub.js";
import { chooseProfile, discoverBrowsers, listProfiles, renameProfile, setDefaultProfile, setPendingName } from "../src/bridge/profiles.js";
import { Controller } from "../src/core/controller.js";

const EDGE_UA = "Mozilla/5.0 Chrome/140 Safari/537.36 Edg/140";
const CHROME_UA = "Mozilla/5.0 Chrome/140 Safari/537.36";

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("condition not reached");
}

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "axuse-profiles-"));
  const previous = process.env.AXUSE_BRIDGE_DIR;
  process.env.AXUSE_BRIDGE_DIR = root;
  __resetBridgeForTests();
  const hub = await new BridgeHub().start();
  t.after(() => {
    hub.stop();
    __resetBridgeForTests();
    if (previous === undefined) delete process.env.AXUSE_BRIDGE_DIR;
    else process.env.AXUSE_BRIDGE_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, hub };
}

/** A stand-in for one browser profile's extension + native host. */
async function fakeBrowser(t, hub, id, ua) {
  const info = readInfo();
  const sock = net.connect(info.port, "127.0.0.1");
  sock.on("error", () => {});
  t.after(() => sock.destroy());
  const send = (m) => sock.write(JSON.stringify(m) + "\n");
  const browser = { sock, send, requests: [], welcome: null };
  let buffer = "";
  sock.on("data", (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (msg.t === "welcome") browser.welcome = msg;
      if (msg.t === "req") {
        browser.requests.push(msg);
        send({ t: "res", id: msg.id, ok: true, result: msg.method === "open_tab" ? { tabId: 7 } : { from: id } });
      }
    }
  });
  send({ t: "hello", role: "extension-host", token: info.token });
  send({ t: "ext-hello", ua, id });
  await until(() => browser.welcome);
  return browser;
}

test("two browsers stay connected and each request reaches the named one", async (t) => {
  const { hub } = await setup(t);
  const chrome = await fakeBrowser(t, hub, "id-chrome", CHROME_UA);
  const edge = await fakeBrowser(t, hub, "id-edge", EDGE_UA);
  assert.deepEqual(hub.connections().sort(), ["id-chrome", "id-edge"]);
  assert.equal(chrome.welcome.name, "Chrome");
  assert.equal(edge.welcome.name, "Edge");
  assert.equal(chrome.welcome.default, true, "the first profile is the default");

  assert.equal((await hub.rpc("ping", {}, 1000, chooseProfile("edge", hub.connections()))).result.from, "id-edge");
  assert.equal((await hub.rpc("ping", {}, 1000)).result.from, "id-chrome", "no id means the default");

  setDefaultProfile("Edge");
  renameProfile("Edge", "Work");
  assert.equal(chooseProfile(null, hub.connections()), "id-edge");
  assert.equal(chooseProfile("work", hub.connections()), "id-edge");
  assert.throws(() => renameProfile("Chrome", "WORK"), /already named/);
});

test("an offline profile fails by name; no other profile stands in", async (t) => {
  const { hub } = await setup(t);
  const chrome = await fakeBrowser(t, hub, "id-chrome", CHROME_UA);
  await fakeBrowser(t, hub, "id-edge", EDGE_UA);
  chrome.sock.destroy();
  await until(() => hub.connections().length === 1);
  assert.throws(() => chooseProfile("Chrome", hub.connections()), /"Chrome" is not connected/);
  assert.throws(() => chooseProfile(null, hub.connections()), /default browser profile "Chrome" is not connected/);
  await assert.rejects(() => hub.rpc("ping", {}, 1000, "id-chrome"));
  assert.throws(() => chooseProfile("Nope", hub.connections()), /No browser profile named/);
  assert.equal(listProfiles(hub.connections()).find((p) => p.name === "Chrome").connected, false);
});

test("events, replies and client cleanup stay with their own browser", async (t) => {
  const { hub } = await setup(t);
  const chrome = await fakeBrowser(t, hub, "id-chrome", CHROME_UA);
  const edge = await fakeBrowser(t, hub, "id-edge", EDGE_UA);
  const client = await new BridgeClient().connect(readInfo(), 3000);
  assert.deepEqual(client.connections().sort(), ["id-chrome", "id-edge"]);
  const events = [];
  client.onEvent((e) => { if (e.method) events.push(e); });
  edge.send({ t: "evt", tabId: 7, method: "tab.removed", params: {} });
  await until(() => events.length);
  assert.equal(events[0].conn, "id-edge");

  // Both browsers hand out tab id 7; closing the client closes both.
  await client.rpc("open_tab", {}, 1000, "id-chrome");
  await client.rpc("open_tab", {}, 1000, "id-edge");
  client.close();
  await until(() => [chrome, edge].every((b) => b.requests.some((r) => r.method === "close_tab")));
});

test("a reconnect of the same profile replaces itself only; rename from the popup sticks", async (t) => {
  const { hub } = await setup(t);
  const first = await fakeBrowser(t, hub, "id-chrome", CHROME_UA);
  await fakeBrowser(t, hub, "id-edge", EDGE_UA);
  const again = await fakeBrowser(t, hub, "id-chrome", CHROME_UA);
  assert.deepEqual(hub.connections().sort(), ["id-chrome", "id-edge"]);
  await until(() => first.sock.destroyed || first.sock.readableEnded);
  again.welcome = null;
  again.send({ t: "rename", name: "Client A" });
  await until(() => again.welcome);
  assert.equal(again.welcome.name, "Client A");
});

test("a name chosen while adding goes to the next new profile", async (t) => {
  const { hub } = await setup(t);
  setPendingName("Personal");
  assert.equal((await fakeBrowser(t, hub, "id-edge", EDGE_UA)).welcome.name, "Personal");
});

test("ax_profiles add registers the host, opens the right profile and reserves the name", async (t) => {
  // In this one process the command starts its own hub; stop it with the test.
  // Registered before setup so it runs before the folder and cache are reset.
  t.after(async () => (await getBridge()).stop?.());
  await setup(t);
  const c = new Controller();
  const calls = [];
  c.registerNativeHost = async (browser) => { calls.push(["register", browser]); return { extensionDir: "X" }; };
  c.openExtensionsPage = async (...args) => { calls.push(["open", ...args]); };
  const res = await c.execute("profiles", { op: "add", browser: "edge", name: "Work" });
  assert.deepEqual(calls, [["register", "edge"], ["open", "edge", undefined, "edge://extensions"]]);
  assert.equal(res.extension_folder, "X");
  assert.equal(res.name, "Work");
  await assert.rejects(() => c.execute("open", { url: "about:blank", profile: "Work", backend: "cdp" }), /cannot be combined/);
});

test("browser discovery reads only profile names", () => {
  const root = mkdtempSync(join(tmpdir(), "axuse-discover-"));
  try {
    mkdirSync(join(root, "edge"));
    writeFileSync(join(root, "edge", "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Profile 1" } } } }));
    assert.deepEqual(discoverBrowsers({ edge: join(root, "edge"), chrome: join(root, "missing") }),
      [{ browser: "edge", profiles: [{ directory: "Default", name: "Profile 1" }] }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
