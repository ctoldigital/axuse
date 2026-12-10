/**
 * Background is the default: new tabs do not take over, a hidden background tab
 * is kept rendering and not brought forward, and OS input is refused unless the
 * caller opts into the foreground.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isBackground } from "../src/core/window-mode.js";
import { Controller } from "../src/core/controller.js";
import { desktopTools } from "../src/mcp/manifest.js";

test("background by default; the call wins over AXUSE_WINDOW_MODE", (t) => {
  const previous = process.env.AXUSE_WINDOW_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.AXUSE_WINDOW_MODE;
    else process.env.AXUSE_WINDOW_MODE = previous;
  });
  delete process.env.AXUSE_WINDOW_MODE;
  assert.equal(isBackground(), true);
  assert.equal(isBackground(false), false);
  process.env.AXUSE_WINDOW_MODE = "foreground";
  assert.equal(isBackground(), false);
  assert.equal(isBackground(true), true);
});

test("a hidden background tab is kept rendering, never brought forward", async () => {
  const sent = [];
  const handle = {
    bringToFront: async () => assert.fail("must not take the user's tab"),
    conn: { send: async (method) => { sent.push(method); return {}; } },
  };
  const c = new Controller();
  c.evalInTab = async () => "hidden";
  assert.equal(await c.ensureVisible({ background: true, sessionId: "1", browser: { handle } }), null);
  assert.deepEqual(sent, ["Emulation.setFocusEmulationEnabled"]);
});

test("desktop tools that can take over the screen offer background:false", () => {
  const offering = desktopTools(true, true, true).filter((t) => t.inputSchema.properties.background).map((t) => t.name);
  for (const name of ["click", "type", "press", "scroll", "drag", "activate", "ax_click"]) {
    assert.ok(offering.includes(`ax_desktop_${name}`), name);
  }
});

test("macOS: a refused AXPress with the fallback off says how to turn it on", async () => {
  const { MacDriver } = await import("../src/desktop/macos.js");
  const driver = Object.create(MacDriver.prototype);
  driver.jxa = async () => JSON.stringify({ ok: false, center: [10, 10], actions: ["AXShowMenu"] });
  driver.click = async () => assert.fail("the pointer must not move");
  await assert.rejects(driver.axClick({ ref: "ax1.2", fallbackToCoords: false }),
    (e) => /fallback is off/.test(e.message) && /background:false/.test(e.hint));
});

test("macOS: a background launch opens no window and minimizes each new tab's window",
  { skip: process.platform !== "darwin" }, async () => {
    const { BrowserHandle } = await import("../src/core/cdp.js");
    const sent = [];
    const handle = new BrowserHandle();
    handle.launched = true;
    handle.conn = { send: async (method, params) => { sent.push({ method, params }); return { targetId: "t", windowId: 1 }; } };
    handle.attachTab = async () => ({ targetId: "t", sessionId: "s" });
    await handle.createTab("about:blank", { background: true });
    assert.deepEqual(sent[0].params, { url: "about:blank", background: true, newWindow: true });
    assert.deepEqual(sent.find((s) => s.method === "Browser.setWindowBounds").params.bounds, { windowState: "minimized" });
  });
