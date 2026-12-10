/**
 * The bridge recovers from a hub that went away, instead of staying "not
 * connected" until someone restarts Chrome or the MCP server:
 *   - the native-messaging host exits when no hub answers its hello (a stale
 *     bridge.json, or a loopback self-connect on a dead port), so the
 *     extension redials and a fresh host reads the current bridge.json;
 *   - a client whose hub closed is dropped, so getBridge() finds or starts a
 *     hub again.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeHub, BridgeClient, getBridge, readInfo, __resetBridgeForTests } from "../src/bridge/hub.js";

const HOST = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "bridge", "nm-host.js");

function withBridgeDir(t) {
  const root = mkdtempSync(join(tmpdir(), "axuse-bridge-"));
  const previous = process.env.AXUSE_BRIDGE_DIR;
  process.env.AXUSE_BRIDGE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AXUSE_BRIDGE_DIR;
    else process.env.AXUSE_BRIDGE_DIR = previous;
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });
  return root;
}

function runHost(root) {
  const child = spawn(process.execPath, [HOST], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AXUSE_BRIDGE_DIR: root } });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += String(d); });
  const started = Date.now();
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve({ code, ms: Date.now() - started, stderr })));
  return { child, exited };
}

test("the native host exits when the hub never answers its hello", async (t) => {
  const root = withBridgeDir(t);
  // A listener that accepts and stays silent: what a wedged or foreign port looks like.
  const silent = net.createServer((sock) => sock.on("error", () => {}));
  await new Promise((r) => silent.listen(0, "127.0.0.1", r));
  t.after(() => silent.close());
  writeFileSync(join(root, "bridge.json"), JSON.stringify({ port: silent.address().port, token: "x", pid: process.pid }));
  const { child, exited } = runHost(root);
  t.after(() => child.kill());
  const result = await exited;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /did not answer/);
});

test("the native host exits on a refused hello and stays up when the hub accepts it", async (t) => {
  const root = withBridgeDir(t);
  __resetBridgeForTests();
  const hub = await new BridgeHub().start();
  const info = readInfo();
  try {
    writeFileSync(join(root, "bridge.json"), JSON.stringify({ ...info, token: "wrong" }));
    const refused = runHost(root);
    t.after(() => refused.child.kill());
    const result = await refused.exited;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /refused/);

    writeFileSync(join(root, "bridge.json"), JSON.stringify(info));
    const good = runHost(root);
    t.after(() => good.child.kill());
    await hub.waitExt(4000);
    assert.equal(hub.extOnline(), true);
    const early = await Promise.race([good.exited, new Promise((r) => setTimeout(() => r(null), 6000))]);
    assert.equal(early, null, "a host the hub accepted keeps relaying");
  } finally {
    // Stop inside the test, while AXUSE_BRIDGE_DIR still points at the temp folder.
    hub.stop();
  }
});

test("a client whose hub went away is replaced on the next getBridge()", async (t) => {
  withBridgeDir(t);
  __resetBridgeForTests();
  const first = await new BridgeHub().start();
  const info = readInfo();
  const client = await new BridgeClient().connect(info, 3000);
  first.stop();
  for (let i = 0; i < 40 && !client.closed; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(client.closed, true);
  // getBridge() hands out a working bridge, not the dead client.
  __resetBridgeForTests();
  const again = await getBridge();
  try {
    assert.notEqual(again, client);
  } finally {
    again.stop?.() ?? again.close?.();
  }
});

test("stopping a hub leaves another hub's info file alone", async (t) => {
  const root = withBridgeDir(t);
  const old = await new BridgeHub().start();
  const other = { port: 1, token: "someone-else", pid: process.pid + 1, ts: Date.now() };
  writeFileSync(join(root, "bridge.json"), JSON.stringify(other));
  old.stop();
  assert.deepEqual(readInfo(), other);
});

test("a client's extension handle moves to the new hub when the owner exits", async () => {
  const { ExtensionBrowser } = await import("../src/bridge/backend.js");
  const { BridgeClient, __resetBridgeForTests, getBridge, readInfo } = await import("../src/bridge/hub.js");
  const root = mkdtempSync(join(tmpdir(), "axuse failover-"));
  const previous = process.env.AXUSE_BRIDGE_DIR;
  process.env.AXUSE_BRIDGE_DIR = root;
  __resetBridgeForTests();
  const owner = await new BridgeHub().start();
  const client = await new BridgeClient().connect(readInfo());
  const handle = new ExtensionBrowser(client, "profile-1");
  let ext;
  try {
    owner.stop();
    while (!client.closed) await new Promise((r) => setTimeout(r, 10));
    const call = handle.rpc("list_tabs", {}, 3000);
    // The browser redials whichever hub is current.
    while (!readInfo()?.port) await new Promise((r) => setTimeout(r, 10));
    const { port, token } = readInfo();
    ext = net.connect(port, "127.0.0.1");
    ext.write(`${JSON.stringify({ t: "hello", role: "extension-host", token })}\n${JSON.stringify({ t: "ext-hello", id: "profile-1" })}\n`);
    let buffer = "";
    ext.on("data", (d) => {
      buffer += d;
      for (const line of buffer.split("\n").slice(0, -1)) {
        const msg = JSON.parse(line);
        if (msg.t === "req") ext.write(`${JSON.stringify({ t: "res", id: msg.id, ok: true, result: { tabs: [] } })}\n`);
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
    });
    assert.deepEqual((await call).result, { tabs: [] });
    assert.notEqual(handle.bridge, client);
  } finally {
    ext?.destroy();
    client.close();
    handle.bridge?.stop?.();
    __resetBridgeForTests();
    if (previous === undefined) delete process.env.AXUSE_BRIDGE_DIR;
    else process.env.AXUSE_BRIDGE_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
