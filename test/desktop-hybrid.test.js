/**
 * MCP-level contract tests for the hybrid desktop observer. These tests use a
 * fake driver so they prove both routing branches without moving the operator
 * pointer, opening a window, or requiring a platform accessibility service.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createServer } from "../src/mcp/server.js";

async function startHarness(driver) {
  const server = await createServer({ desktop: driver, solvers: [] });
  const input = new PassThrough();
  const replies = [];
  const output = { write(chunk) { replies.push(JSON.parse(String(chunk))); return true; } };
  const running = server.run(input, output);
  let nextId = 1;
  async function call(method, params = {}) {
    const id = nextId++;
    const before = replies.length;
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (let i = 0; i < 100 && replies.length === before; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(replies.length, before + 1, `MCP response for ${method}`);
    return replies[before];
  }
  async function close() {
    input.end();
    await running;
  }
  return { server, call, close };
}

test("desktop hybrid observer prefers the tree and can attach a visual cross-check", async (t) => {
  const calls = [];
  const driver = {
    async axCapable() { return true; },
    async axSnapshot(args) {
      calls.push({ op: "axSnapshot", args });
      return { app: "Demo", text: 'window "Demo" [ref=ax1]\n  button "Go" [ref=ax1.1]', refs: 2 };
    },
    async axAction(args) {
      calls.push({ op: "axAction", args });
      return { action_sent: "not_needed", satisfied: true, verified: true };
    },
    async screenshot(args) {
      calls.push({ op: "screenshot", args });
      return { base64: "AAAA", mime: "image/jpeg", bytes: 4, budget_bytes: 200000, quality: 80 };
    },
  };
  const h = await startHarness(driver);
  t.after(() => h.close());

  const list = await h.call("tools/list");
  const observe = list.result.tools.find((tool) => tool.name === "ax_desktop_observe");
  assert.ok(observe, "hybrid observer is always mounted with a desktop driver");
  assert.equal(observe.inputSchema.properties.include_screenshot.type, "boolean");
  assert.ok(list.result.tools.some((tool) => tool.name === "ax_desktop_ax_action"));

  const response = await h.call("tools/call", {
    name: "ax_desktop_observe",
    arguments: { pid: 42, find: "go", include_screenshot: true },
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.mode, "accessibility-tree");
  assert.equal(payload.matches, 1);
  assert.equal(response.result.content[1].type, "image");
  assert.equal(calls[0].op, "axSnapshot");
  assert.equal(calls[1].op, "screenshot");
  assert.equal(calls[0].args.pid, 42);

  const action = await h.call("tools/call", {
    name: "ax_desktop_ax_action",
    arguments: { ref: "ax1.1", action: "check", pid: 42 },
  });
  assert.equal(JSON.parse(action.result.content[0].text).verified, true);
  assert.equal(calls.at(-1).op, "axAction");
});
test("desktop hybrid observer falls back to a screenshot with an explicit reason", async (t) => {
  let screenshots = 0;
  const driver = {
    async axCapable() { return true; },
    async axSnapshot() {
      const error = new Error("bridge timed out");
      error.toJSON = () => ({ code: "DESKTOP_OP_FAILED", message: "bridge timed out", retry: "retry", side_effect: "none" });
      throw error;
    },
    async screenshot() {
      screenshots++;
      return { base64: "BBBB", mime: "image/jpeg", bytes: 4, budget_bytes: 200000, quality: 80 };
    },
  };
  const h = await startHarness(driver);
  t.after(() => h.close());

  const response = await h.call("tools/call", { name: "ax_desktop_observe", arguments: {} });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.mode, "screenshot-fallback");
  assert.equal(payload.tree_error.code, "DESKTOP_OP_FAILED");
  assert.equal(response.result.content[1].type, "image");
  assert.equal(screenshots, 1);
});

test("desktop hybrid observer also works with a capture-only driver", async (t) => {
  const h = await startHarness({
    async screenshot() {
      return { base64: "CCCC", mime: "image/jpeg", bytes: 4, budget_bytes: 200000, quality: 80 };
    },
  });
  t.after(() => h.close());

  const response = await h.call("tools/call", { name: "ax_desktop_observe", arguments: {} });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.mode, "screenshot-fallback");
  assert.equal(payload.tree_error.code, "AX_UNAVAILABLE");
  assert.equal(response.result.content[1].type, "image");
});

test("native find/wait return compact evidence and bounded timeout facts", async (t) => {
  let reads = 0;
  const driver = {
    async axCapable() { return true; },
    async axSnapshot() {
      reads++;
      const ready = reads > 1;
      return {
        app: "Demo", pid: 9, complete: true,
        ref_facts: [{ path: "0", role: "window", title: "Demo" }, ...(ready ? [{ path: "0/0", role: "button", title: "Ready", x: 2, y: 3, w: 40, h: 20 }] : [])],
        text: ready ? 'window "Demo" [ref=ax1]\n  button "Ready" [act] [ref=ax1.1]' : 'window "Demo" [ref=ax1]',
      };
    },
  };
  const h = await startHarness(driver);
  t.after(() => h.close());

  const found = await h.call("tools/call", { name: "ax_desktop_ax_find", arguments: { query: "ready", pid: 9 } });
  const foundPayload = JSON.parse(found.result.content[0].text);
  assert.equal(foundPayload.found, false, "the first find sees the pre-ready state");
  assert.equal(foundPayload.complete, true);

  const waited = await h.call("tools/call", { name: "ax_desktop_ax_wait", arguments: { query: "ready", pid: 9, timeout_ms: 500, interval_ms: 10 } });
  const waitedPayload = JSON.parse(waited.result.content[0].text);
  assert.equal(waitedPayload.found, true);
  assert.equal(waitedPayload.matches[0].ref, "ax1.1");
  assert.equal(typeof waitedPayload.snapshot_id, "string");
});

test("native MCP refs refuse an ambiguous twin before dispatch", async (t) => {
  let actions = 0;
  let reads = 0;
  const driver = {
    async axCapable() { return true; },
    async axSnapshot() {
      reads++;
      const facts = reads === 1
        ? [{ path: "0", role: "window", title: "Demo" }, { path: "0/0", role: "button", title: "Run" }]
        : [{ path: "0", role: "window", title: "Demo" }, { path: "0/0", role: "button", title: "Run" }, { path: "0/1", role: "button", title: "Run" }];
      return { app: "Demo", pid: 10, complete: true, ref_facts: facts, text: facts.map((f) => `${f.role} "${f.title}"`).join("\n") };
    },
    async axClick() { actions++; return { action_sent: "sent" }; },
  };
  const h = await startHarness(driver);
  t.after(() => h.close());
  const snap = await h.call("tools/call", { name: "ax_desktop_ax_snapshot", arguments: { pid: 10 } });
  const snapshotId = JSON.parse(snap.result.content[0].text).snapshot_id;
  const action = await h.call("tools/call", { name: "ax_desktop_ax_click", arguments: { ref: "ax1.1", snapshot_id: snapshotId, pid: 10 } });
  assert.equal(action.result.isError, true);
  const error = JSON.parse(action.result.content[0].text);
  assert.equal(error.code, "AMBIGUOUS_TARGET");
  assert.equal(error.kind, "saved_ref_ambiguous");
  assert.equal(actions, 0, "the ambiguous ref was refused before the side effect");
});

test("native MCP refs survive a sibling relayout when identity remains unique", async (t) => {
  const dispatched = [];
  let reads = 0;
  const driver = {
    async axCapable() { return true; },
    async axSnapshot() {
      reads++;
      const facts = reads === 1
        ? [{ path: "0", role: "window", title: "Demo" }, { path: "0/0", role: "button", title: "Run" }, { path: "0/1", role: "button", title: "Other" }]
        : [{ path: "0", role: "window", title: "Demo" }, { path: "0/0", role: "button", title: "Other" }, { path: "0/1", role: "button", title: "Run" }];
      return { app: "Demo", pid: 11, complete: true, ref_facts: facts, text: facts.map((f) => `${f.role} "${f.title}"`).join("\n") };
    },
    async axClick(args) { dispatched.push(args); return { action_sent: "sent" }; },
  };
  const h = await startHarness(driver);
  t.after(() => h.close());
  const snap = await h.call("tools/call", { name: "ax_desktop_ax_snapshot", arguments: { pid: 11 } });
  const snapshotId = JSON.parse(snap.result.content[0].text).snapshot_id;
  const action = await h.call("tools/call", { name: "ax_desktop_ax_click", arguments: { ref: "ax1.1", snapshot_id: snapshotId, pid: 11 } });
  assert.equal(action.result.isError, undefined);
  assert.equal(dispatched[0].ref, "ax1.2", "the live ref was updated after the sibling moved");
});
