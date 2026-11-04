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
