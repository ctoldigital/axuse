/**
 * axuse — MCP server over stdio, zero-dependency (hand-rolled JSON-RPC 2.0).
 *
 * Why MCP is the universal layer: Codex, Claude Code, OpenCode and
 * Antigravity all speak MCP, so one server covers every harness — the same
 * insight ZCode made in reverse (its model surface is one `js` tool; ours is
 * one MCP surface). The server layer is deliberately thin: tool calls are
 * stateless adapters, every durable fact lives in the Controller (Codex's
 * native-host pattern / ZCode's host-owned registry).
 */
import { isBackground } from "../core/window-mode.js";
import readline from "node:readline";
import { Controller } from "../core/controller.js";
import { renderResult } from "./render.js";

// MCP server instructions: the usage contract in a few lines (the full
// version is SKILL.md). Some harnesses (Codex) copy these into EVERY tool
// description, so each line is paid for once per tool on every turn: the base
// is kept minimal and situational guidance is added only when it applies.
const BASE_INSTRUCTIONS = [
  "axuse: browser control via accessibility snapshots with element refs ([ref=e7]).",
  "Workflow: ax_open → act on refs → read the diff each action returns (no need to re-observe). Pass the tab_id ax_open returned on every call.\nWork stays in the background by default; pass background:false only when the user asks to watch or approves taking over the screen.",
  "Forms: ONE ax_fill call with all fields (+submit). Big pages: ax_observe {find:\"text\"}. Lazy feeds: ax_scroll {until:\"text\"}. Source lists: ax_open_many {urls}.",
  "New tabs and JS dialogs opened by an action are reported in its result (answer dialogs with ax_dialog). Screenshots only for canvas pixels.",
];
const SOLVER_INSTRUCTIONS =
  "When a verification widget (Turnstile/reCAPTCHA/hCaptcha/slider/interstitial) blocks a page you were asked to drive, call ax_solve_captcha {provider} or ax_challenge {op:\"solve\"} instead of abandoning the task; report the returned facts verbatim (LICENSE_INVALID / NO_SOLVER are expected outcomes the operator can act on).";
const SERVER_INSTRUCTIONS =
  "Servers: on a display-less host axuse auto-boots a virtual display and keeps Chrome fully headed (anti-bot-safe) — never pass headless for challenge/anti-bot pages.";
const PLUGIN_INSTRUCTIONS =
  "Capability plugins contribute extra tools (ax_vault, ax_net, ax_guard, ax_extract, …): ax_plugins lists them with their tool names.";

// Desktop ops that move the real pointer, type, or raise a window.
const FOREGROUND_OPS = new Set(["click", "type", "press", "wheel", "scroll", "drag", "activate"]);

export function buildInstructions({ solvers = false, plugins = false, server = false } = {}) {
  return [
    ...BASE_INSTRUCTIONS,
    ...(solvers ? [SOLVER_INSTRUCTIONS] : []),
    ...(server ? [SERVER_INSTRUCTIONS] : []),
    ...(plugins ? [PLUGIN_INSTRUCTIONS] : []),
  ].join("\n");
}
import { AxError } from "../core/errors.js";
import { browserTools, desktopTools, solverTools, pluginTools } from "./manifest.js";
import { resolveDesktopDriver, desktopUnavailable } from "../desktop/index.js";
import { loadSolvers, buildSolveContext, solveWith, pluginDirs } from "../plugins/index.js";
import { displayUsable, ensureVirtualDisplay, serverModeEnabled } from "../core/vdisplay.js";
import { axBudget } from "../desktop/axrefs.js";

const VERSION = "0.1.0";
const SUPPORTED_PROTOCOL = "2025-03-26";

/** Typed error as JSON in the first block (stable for machine consumers); a
 *  fresh page observation, when the controller attached one, rides along as a
 *  second plain-text block (readable refs, not an escaped string). */
function errorContent(json) {
  const { fresh_observation: page, ...rest } = json;
  return page
    ? [{ type: "text", text: JSON.stringify(rest) }, { type: "text", text: page }]
    : [{ type: "text", text: JSON.stringify(json) }];
}

/** Keep a hybrid-observer fallback reason machine-readable without leaking a
 * raw exception object into JSON. AxError/plugin-like errors keep their stable
 * fields; ordinary driver failures are explicitly marked as tree-unavailable.
 */
function desktopTreeError(error) {
  if (error && typeof error.toJSON === "function") return error.toJSON();
  return {
    code: "AX_UNAVAILABLE",
    message: String(error?.message ?? error ?? "Accessibility tree unavailable"),
    side_effect: "none",
  };
}

function filterDesktopSnapshot(snapshot, find) {
  if (!find || typeof snapshot?.text !== "string") return snapshot;
  const needle = String(find).toLowerCase();
  const lines = snapshot.text.split("\n").filter((line) => line.toLowerCase().includes(needle));
  return { ...snapshot, text: lines.join("\n"), matches: lines.length, filtered: `find:${find}` };
}

function desktopTargetArgs(args = {}) {
  const pid = Number.isFinite(Number(args.pid)) ? Number(args.pid) : undefined;
  const name = typeof args.name === "string" && args.name ? args.name : undefined;
  const front = args.front === true || (!pid && !name);
  return { ...(pid !== undefined ? { pid } : {}), ...(name ? { name } : {}), front };
}

function desktopPathToRef(path) {
  const parts = String(path ?? "").split("/");
  return parts.length && parts.every((part) => /^\d+$/.test(part))
    ? `ax${parts.map((part) => String(Number(part) + 1)).join(".")}`
    : null;
}

function desktopFactRef(fact) {
  return fact?.ref ?? desktopPathToRef(fact?.path);
}

/** Identity intentionally excludes mutable value/bounds fields. If an app
 * exposes only a role, repeated controls are therefore ambiguous by design;
 * the safe result is a re-observe, never a lookalike click. */
function desktopIdentity(fact) {
  const text = (value) => value == null ? null : String(value);
  return {
    role: text(fact?.role)?.toLowerCase() ?? null,
    title: text(fact?.title ?? fact?.name),
    subrole: text(fact?.subrole),
    description: text(fact?.description),
    class_name: text(fact?.class_name ?? fact?.className ?? fact?.class),
    automation_id: text(fact?.automation_id ?? fact?.automationId),
    native_id: text(fact?.native_id ?? fact?.native_window_handle ?? fact?.hwnd),
  };
}

function sameDesktopIdentity(a, b) {
  return JSON.stringify(desktopIdentity(a)) === JSON.stringify(desktopIdentity(b));
}

function desktopMatchText(fact) {
  return [fact?.role, fact?.title, fact?.name, fact?.description, fact?.value, fact?.text]
    .filter((value) => value != null).join(" ").toLowerCase();
}

function desktopMatchRows(snapshot, query, role) {
  const needle = String(query ?? "").trim().toLowerCase();
  const wantRole = role ? String(role).trim().toLowerCase() : null;
  const facts = Array.isArray(snapshot?.ref_facts) ? snapshot.ref_facts : [];
  return facts.filter((fact) => {
    const roleText = String(fact?.role ?? "").toLowerCase();
    return (!needle || desktopMatchText(fact).includes(needle)) && (!wantRole || roleText === wantRole || roleText.endsWith(wantRole));
  }).map((fact) => ({
    ref: desktopFactRef(fact),
    role: fact.role,
    title: fact.title ?? fact.name ?? null,
    value: fact.value ?? fact.text ?? null,
    ...(fact.x != null && fact.y != null && fact.w != null && fact.h != null
      ? { bounds: { x: fact.x, y: fact.y, w: fact.w, h: fact.h } } : {}),
  }));
}

/** In-memory, process-scoped ref store. It is deliberately not a disk
 * refmap: an MCP server owns one live desktop session and the store is
 * bounded, discarded on exit, and never treated as a durable credential. */
class DesktopSnapshotStore {
  constructor() {
    this.records = new Map();
    this.latest = new Map();
    this.sequence = 0;
  }

  aliases(args, snapshot) {
    const out = [];
    const pid = Number.isFinite(Number(snapshot?.pid)) ? Number(snapshot.pid) : Number.isFinite(Number(args?.pid)) ? Number(args.pid) : null;
    if (pid !== null) out.push(`pid:${pid}`);
    const name = args?.name ?? snapshot?.app;
    if (name) out.push(`name:${String(name).toLowerCase()}`);
    if (args?.front === true || (!args?.pid && !args?.name)) out.push("front");
    return [...new Set(out)];
  }

  capture(args, snapshot) {
    const id = `s${(++this.sequence).toString(36)}${Date.now().toString(36)}`;
    const facts = Array.isArray(snapshot?.ref_facts)
      ? snapshot.ref_facts.map((fact) => ({ ...fact, ref: desktopFactRef(fact) })).filter((fact) => fact.ref)
      : [];
    const hasFacts = facts.length > 0;
    const complete = snapshot?.complete === true;
    const record = {
      id,
      facts,
      hasFacts,
      complete,
      identityProven: hasFacts && complete,
      target: desktopTargetArgs({ ...args, pid: snapshot?.pid ?? args?.pid, name: args?.name }),
      maxNodes: axBudget(args?.max_nodes, 250),
      maxDepth: axBudget(args?.max_depth, 10, { min: 0, max: 50 }),
      snapshot: { ...(snapshot ?? {}), ref_facts: facts },
      public: null,
      createdAt: Date.now(),
    };
    const { ref_facts: _internal, ...publicSnapshot } = snapshot ?? {};
    // Linux keeps its rich node array for direct-driver callers. The MCP
    // payload is intentionally compact: the same facts are already rendered
    // in text and retained privately for identity-safe ref resolution.
    if (Array.isArray(publicSnapshot.nodes)) publicSnapshot.nodes = publicSnapshot.nodes.length;
    record.public = {
      ...publicSnapshot,
      snapshot_id: id,
      ...(hasFacts ? { identity_proven: record.identityProven, ...(record.identityProven ? {} : { identity_unproven: true }) } : {}),
    };
    this.records.set(id, record);
    for (const alias of this.aliases(args, snapshot)) this.latest.set(alias, id);
    while (this.records.size > 32) {
      const oldest = this.records.keys().next().value;
      if (!oldest) break;
      this.records.delete(oldest);
    }
    return record;
  }

  get(args = {}) {
    if (args.snapshot_id) return this.records.get(String(args.snapshot_id)) ?? null;
    const pid = Number.isFinite(Number(args.pid)) ? Number(args.pid) : null;
    const aliases = pid !== null ? [`pid:${pid}`] : [args.name ? `name:${String(args.name).toLowerCase()}` : null, args.front === true ? "front" : null].filter(Boolean);
    for (const alias of aliases) {
      const id = this.latest.get(alias);
      if (id && this.records.has(id)) return this.records.get(id);
    }
    return null;
  }

  public(record) { return record?.public ?? null; }
}

/** `desktop` resolves once (the macOS driver is the one async case). */
export async function createServer({ controller = new Controller(), desktop, solvers } = {}) {
  // Server mode (display-less Linux host): boot the virtual display EAGERLY,
  // before the desktop driver resolves, so the tool surface is complete and
  // correct from the first tools/list — ax_desktop_* mounts over the same
  // Xvfb the browser launches on. Typed boot failures (no Xvfb installed)
  // stay silent here and surface with full context at the first ax_open.
  if (process.platform === "linux" && serverModeEnabled() && !displayUsable()) {
    await ensureVirtualDisplay().catch(() => {});
  }
  const driver = desktop !== undefined ? desktop : await resolveDesktopDriver().catch(() => null);
  // Solver plugins (paid add-ons) load once at server start: one import per
  // plugin dir, typed failures collected for ax_plugins — never fatal.
  const loaded = solvers !== undefined
    ? solvers
    : await loadSolvers(process.env.AXUSE_PLUGINS === "" ? [] : pluginDirs());
  const registry = loaded.solvers ?? loaded;
  const loadErrors = loaded.errors ?? [];
  // AX-structure tools mount only when the driver's platform AX layer is
  // REALLY usable — on Linux that means AT-SPI answers (dead registries
  // hide the tools instead of advertising typed failures).
  let axCapable = !!(driver && typeof driver.axSnapshot === "function");
  if (axCapable && typeof driver.axCapable === "function") {
    axCapable = await driver.axCapable().catch(() => false);
  }
  const axActionsCapable = axCapable && typeof driver.axAction === "function";
  const tools = [...browserTools(), ...desktopTools(!!driver, axCapable, axActionsCapable), ...solverTools(registry), ...pluginTools(registry)];

  // The captcha line only matters once a solver is actually loaded; the
  // ax_solve_captcha description already carries it for the no-plugin case.
  const instructions = buildInstructions({
    solvers: registry.length > 0,
    plugins: registry.length > 0,
    server: process.platform === "linux" && serverModeEnabled(),
  });

  const byName = new Map(tools.map((t) => [t.name, t]));
  const snapshots = new DesktopSnapshotStore();

  function captureSnapshot(args, snapshot) {
    return snapshots.capture(args, snapshot);
  }

  /** Resolve a model-facing ref against fresh native evidence. The native
   * drivers still keep their direct path API for compatibility, but the MCP
   * surface takes the safer route: a complete capture must prove one stable
   * identity, and the fresh tree must contain exactly one matching identity. */
  async function resolveDesktopRef(d, args, op) {
    const record = snapshots.get(args);
    if (!record && args.snapshot_id) {
      throw new AxError("STALE_REF", `snapshot "${args.snapshot_id}" is no longer retained`, {
        hint: "Take a fresh ax_desktop_ax_snapshot and use its snapshot_id.",
        retry: "reobserve",
        facts: { kind: "saved_ref_absent", snapshot_id: args.snapshot_id, ref: args.ref },
      });
    }
    if (!record) {
      throw new AxError("STALE_REF", `ref "${args.ref}" has no retained desktop snapshot proof`, {
        hint: "Observe the target with ax_desktop_ax_snapshot or ax_desktop_ax_find, then act on the returned ref.",
        retry: "reobserve",
        facts: { kind: "identity_not_unique", complete: false, ref: args.ref },
      });
    }
    // Test doubles and legacy third-party drivers may expose only rendered
    // text. Preserve their compatibility path; platform drivers in this
    // repository always provide ref_facts and therefore take the strict path.
    if (!record.hasFacts) return { args, strict: false };
    if (!record.identityProven) {
      throw new AxError("AMBIGUOUS_TARGET", `ref "${args.ref}" came from an incomplete desktop snapshot`, {
        hint: "Take a fresh ax_desktop_ax_snapshot with a larger max_nodes/max_depth budget before acting.",
        retry: "reobserve",
        facts: { kind: "identity_not_unique", complete: false, snapshot_id: record.id, ref: args.ref },
      });
    }
    const saved = record.facts.find((fact) => fact.ref === args.ref);
    if (!saved) {
      throw new AxError("STALE_REF", `ref "${args.ref}" is not present in snapshot ${record.id}`, {
        hint: "Take a fresh ax_desktop_ax_snapshot and use a ref from it.",
        retry: "reobserve",
        facts: { kind: "saved_ref_absent", snapshot_id: record.id, ref: args.ref },
      });
    }
    const live = await d.axSnapshot({
      ...record.target,
      // Re-resolution is an identity proof, not a display of a partial tree.
      // Use a generous bounded read; a still-incomplete answer is refused.
      maxNodes: 2000,
      maxDepth: 50,
    });
    const liveFacts = Array.isArray(live?.ref_facts) ? live.ref_facts : [];
    if (live.complete !== true || !liveFacts.length) {
      throw new AxError("AMBIGUOUS_TARGET", `live desktop identity for ref "${args.ref}" could not be proven`, {
        hint: "Retry after the app settles, or increase the observation budget.",
        retry: "retry",
        facts: { kind: "identity_not_unique", complete: false, snapshot_id: record.id, ref: args.ref },
      });
    }
    const candidates = liveFacts.filter((fact) => sameDesktopIdentity(saved, fact));
    if (candidates.length === 0) {
      throw new AxError("STALE_REF", `ref "${args.ref}" no longer identifies a live element`, {
        hint: "The UI changed under the ref; take a fresh ax_desktop_ax_snapshot.",
        retry: "reobserve",
        facts: { kind: "saved_ref_absent", snapshot_id: record.id, ref: args.ref, complete: true },
      });
    }
    if (candidates.length > 1) {
      throw new AxError("AMBIGUOUS_TARGET", `ref "${args.ref}" matches ${candidates.length} live elements`, {
        hint: "Use a ref whose stable identity is unique; identical native twins are intentionally refused.",
        retry: "reobserve",
        facts: { kind: "saved_ref_ambiguous", snapshot_id: record.id, ref: args.ref, candidates: candidates.map(desktopFactRef), complete: true },
      });
    }
    const resolvedRef = desktopFactRef(candidates[0]);
    if (!resolvedRef) {
      throw new AxError("STALE_REF", `live element for ref "${args.ref}" has no actionable ref`, {
        hint: "Take a fresh desktop snapshot.", retry: "reobserve", facts: { kind: "saved_ref_absent", snapshot_id: record.id, ref: args.ref },
      });
    }
    return { args: { ...args, ref: resolvedRef }, target: record.target, strict: true, snapshot_id: record.id, op };
  }

  function desktopFindResult(record, query, role) {
    const matches = desktopMatchRows(record?.snapshot ?? {}, query, role);
    return { found: matches.length > 0, query: String(query ?? ""), ...(role ? { role } : {}), matches, snapshot_id: record?.id, complete: record?.public?.complete === true, snapshot: record?.public };
  }

  async function handleRequest(msg) {
    const { id, method, params = {} } = msg;
    try {
      switch (method) {
        case "initialize": {
          return reply(id, {
            protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : SUPPORTED_PROTOCOL,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "axuse", version: VERSION },
            instructions,
          });
        }        case "ping":
          return reply(id, {});
        case "tools/list":
          return reply(id, {
            tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          });
        case "tools/call": {
          const tool = byName.get(params.name);
          if (!tool) {
            return reply(id, { content: [{ type: "text", text: `Unknown tool "${params.name}"` }], isError: true });
          }
          const result = await dispatch(tool, params.arguments ?? {});
          return reply(id, result);
        }
        default:
          return replyErr(id, -32601, `Method not found: ${method}`);
      }
    } catch (e) {
      // Structured errors become tool results, not protocol errors. Plugin
      // errors (AxError and plugin-typed errors like LICENSE_INVALID) carry
      // toJSON(); anything else is an internal string.
      const content = (e instanceof AxError || typeof e.toJSON === "function")
        ? errorContent(e.toJSON())
        : [{ type: "text", text: `internal: ${e.message}` }];
      return reply(id, { content, isError: true });
    }
  }

  async function dispatch(tool, args) {
    if (tool._group === "browser") {
      const result = await controller.execute(tool._command, args);
      if (tool._command === "screenshot" && result?.image) {
        return {
          content: [
            { type: "text", text: `${result.note} · ${result.image.bytes} bytes q${result.image.quality}` },
            { type: "image", data: result.image.base64, mimeType: result.image.mime },
          ],
        };
      }
      return { content: [{ type: "text", text: renderResult(tool._command, result) }] };
    }
    if (tool._group === "solver") {
      if (tool._op === "plugins") {
        const text = JSON.stringify({
          loaded: registry.map((s) => ({
            id: s.id, version: s.version, providers: s.providers, dir: s.dir,
            ...(s.tools?.length ? { tools: s.tools.map((t) => t.name) } : {}),
          })),
          failed: loadErrors,
          search: pluginDirs(),
        });
        return { content: [{ type: "text", text }] };
      }
      // ax_solve_captcha: optionally open the url, then dispatch to the
      // loaded solver through the narrow ctx — never the raw controller.
      // Persona params (proxy/timezone/lang) ride along: a solve that
      // launches its own browser launches a coherent persona, not a bare box.
      if (typeof args.url === "string") {
        await controller.execute("open", {
          url: args.url,
          ...(args.headless ? { headless: true } : {}),
          ...(args.proxy ? { proxy: args.proxy } : {}),
          ...(args.proxy_bypass ? { proxy_bypass: args.proxy_bypass } : {}),
          ...(args.timezone ? { timezone: args.timezone } : {}),
          ...(args.lang ? { lang: args.lang } : {}),
          settle_ms: 4000,
        });
      }
      const opts = {};
      for (const k of ["max_attempts", "deadline_ms"]) {
        if (args[k] !== undefined) opts[k === "max_attempts" ? "maxAttempts" : "deadlineMs"] = args[k];
      }
      const ctx = buildSolveContext(controller);
      const result = await solveWith(registry, args.provider, ctx, opts);
      // Posture facts ride along on every solve: the agent can see (and the
      // operator audit) which browser shape fought the challenge — and a
      // headless shape gets the loud warning it deserves.
      const posture = controller.browserPosture();
      const payload = { ...result, posture };
      if (posture.posture === "headless") {
        payload.warning = "the browser is headless — challenge/anti-bot pages detect --headless first; close this browser (ax_close {browser:true}) and reopen WITHOUT headless (on a display-less host, axuse server mode keeps Chrome headed)";
      }
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    }
    if (tool._group === "plugin") {
      // A1 dispatch: the plugin tool's validated handle(args, ctx) — the
      // same trusted, narrow capability context solvers get (incl. the
      // Wave-1 cdp/cdpBroadcast plumbing). Typed failures (AxError) become
      // tool results via the outer catch, exactly like core commands.
      const ctx = buildSolveContext(controller);
      const result = await tool._handle(args, ctx);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }
    if (!driver) desktopUnavailable();
    const d = driver;
    // OS mouse and keyboard input lands in whatever is in front, so it cannot
    // be done in the background: say so instead of taking over the screen.
    const background = isBackground(args.background);
    if (background && (FOREGROUND_OPS.has(tool._op) || (tool._op === "ax_action" && args.action === "focus"))) {
      throw new AxError("COMMAND_REJECTED",
        `${tool.name} needs the app in the foreground and axuse is working in the background.`,
        { hint: "Use ax_desktop_ax_click / ax_desktop_ax_set, which work in the background. If that is not possible and the user allows taking over the screen, pass background:false.", retry: "never" });
    }
    switch (tool._op) {
      case "observe": {
        let snapshot = null;
        let treeError = null;
        let treeUsable = typeof d.axSnapshot === "function";
        if (treeUsable && typeof d.axCapable === "function") {
          treeUsable = await d.axCapable().catch(() => false);
          if (!treeUsable) {
            treeError = {
              code: "AX_UNAVAILABLE",
              message: "No usable desktop accessibility tree is available on this session.",
              side_effect: "none",
            };
          }
        }
        if (treeUsable) {
          try {
            snapshot = await d.axSnapshot({
              ...desktopTargetArgs(args),
              maxNodes: args.max_nodes,
              maxDepth: args.max_depth,
              maxSiblings: args.max_siblings,
              deadlineMs: args.deadline_ms,
            });
          } catch (error) {
            treeError = desktopTreeError(error);
          }
        }
        if (snapshot) {
          const record = captureSnapshot(args, snapshot);
          let payload = filterDesktopSnapshot({ mode: "accessibility-tree", ...record.public }, args.find);
          const content = [{ type: "text", text: JSON.stringify(payload) }];
          if (args.include_screenshot) {
            try {
              const shot = await d.screenshot({
                x: args.x, y: args.y, w: args.w, h: args.h,
                budgetBytes: args.budget_bytes, quality: args.quality,
              });
              content.push({ type: "image", data: shot.base64, mimeType: shot.mime });
              payload = { ...payload, screenshot: { bytes: shot.bytes, budget_bytes: shot.budget_bytes, quality: shot.quality } };
              content[0] = { type: "text", text: JSON.stringify(payload) };
            } catch (error) {
              payload = { ...payload, screenshot_error: desktopTreeError(error) };
              content[0] = { type: "text", text: JSON.stringify(payload) };
            }
          }
          return { content };
        }

        // The visual path is deliberately automatic: callers get useful
        // evidence for games, canvases, custom-drawn controls, and apps whose
        // accessibility bridge is unavailable or hung.
        const shot = await d.screenshot({
          x: args.x, y: args.y, w: args.w, h: args.h,
          budgetBytes: args.budget_bytes, quality: args.quality,
        });
        return {
          content: [
            { type: "text", text: JSON.stringify({
              mode: "screenshot-fallback",
              tree_error: treeError ?? { code: "AX_UNAVAILABLE", message: "No desktop accessibility tree was exposed.", side_effect: "none" },
              note: "Use coordinates from this screenshot in the driver's screen_info coordinate space; re-observe after any state change.",
              bytes: shot.bytes, budget_bytes: shot.budget_bytes, quality: shot.quality,
            }) },
            { type: "image", data: shot.base64, mimeType: shot.mime },
          ],
        };
      }
      case "screenshot": {
        const shot = await d.screenshot({ x: args.x, y: args.y, w: args.w, h: args.h, budgetBytes: args.budget_bytes, quality: args.quality });
        return {
          content: [
            { type: "text", text: JSON.stringify({ bytes: shot.bytes, budget_bytes: shot.budget_bytes, quality: shot.quality }) },
            { type: "image", data: shot.base64, mimeType: shot.mime },
          ],
        };
      }
      case "screen_info": {
        const info = await d.screenInfo();
        const note = `${info.note ? `${info.note}; ` : ""}coordinates are in the driver's native units (physical pixels on Windows, macOS global display points on macOS); use ax_desktop_observe for hybrid tree-first observation, with these coordinate tools as the visual fallback for screens with no tree.`;
        return { content: [{ type: "text", text: JSON.stringify({ ...info, note }) }] };
      }
      case "click": {
        const r = await d.click({ x: args.x, y: args.y, button: args.button, double: args.double, interval_ms: args.interval_ms });
        return { content: [{ type: "text", text: JSON.stringify(r) }] };
      }
      case "type":
        return { content: [{ type: "text", text: JSON.stringify(await d.type(args.text)) }] };
      case "press":
        return { content: [{ type: "text", text: JSON.stringify(await d.press(args.combo)) }] };
      // The manifest names this op "wheel" (ax_desktop_scroll); "scroll" is kept for older callers.
      case "wheel":
      case "scroll":
        return { content: [{ type: "text", text: JSON.stringify(await d.wheel(args.dx ?? 0, args.dy ?? 0)) }] };
      case "windows":
        return { content: [{ type: "text", text: JSON.stringify(await d.windows()) }] };
      case "activate":
        return { content: [{ type: "text", text: JSON.stringify(await d.activate({ title: args.title, hwnd: args.hwnd, pid: args.pid, windowId: args.window_id })) }] };
      case "ax_snapshot": {
        const snap = await d.axSnapshot({ ...desktopTargetArgs(args), maxNodes: args.max_nodes, maxDepth: args.max_depth, maxSiblings: args.max_siblings, deadlineMs: args.deadline_ms });
        const record = captureSnapshot(args, snap);
        const payload = filterDesktopSnapshot(record.public, args.find);
        return { content: [{ type: "text", text: JSON.stringify(payload) }] };
      }
      case "ax_find": {
        const snap = await d.axSnapshot({ ...desktopTargetArgs(args), maxNodes: args.max_nodes, maxDepth: args.max_depth, maxSiblings: args.max_siblings, deadlineMs: args.deadline_ms });
        const record = captureSnapshot(args, snap);
        return { content: [{ type: "text", text: JSON.stringify(desktopFindResult(record, args.query, args.role)) }] };
      }
      case "ax_wait": {
        const timeout = axBudget(args.timeout_ms, 5000, { min: 0, max: 30_000 });
        const interval = axBudget(args.interval_ms, 150, { min: 10, max: 2000 });
        const started = Date.now();
        let last = null;
        let lastError = null;
        while (true) {
          try {
            const snap = await d.axSnapshot({ ...desktopTargetArgs(args), maxNodes: args.max_nodes, maxDepth: args.max_depth, maxSiblings: args.max_siblings, deadlineMs: args.deadline_ms });
            const record = captureSnapshot(args, snap);
            last = desktopFindResult(record, args.query, args.role);
            if (last.found) {
              return { content: [{ type: "text", text: JSON.stringify({ ...last, elapsed_ms: Date.now() - started }) }] };
            }
            lastError = null;
          } catch (error) {
            lastError = desktopTreeError(error);
          }
          const elapsed = Date.now() - started;
          if (elapsed >= timeout) {
            throw new AxError("TIMEOUT", `desktop wait timed out after ${elapsed}ms`, {
              retry: "retry",
              facts: { query: String(args.query ?? ""), elapsed_ms: elapsed, ...(args.role ? { role: args.role } : {}), ...(last ? { last_snapshot: last } : {}), ...(lastError ? { observation_error: lastError } : {}) },
            });
          }
          await new Promise((resolve) => setTimeout(resolve, Math.min(interval, timeout - elapsed)));
        }
      }
      case "ax_read": {
        const resolved = await resolveDesktopRef(d, args, "read");
        const result = await d.axRead({ ref: resolved.args.ref, ...(resolved.strict ? resolved.target : desktopTargetArgs(args)) });
        return { content: [{ type: "text", text: JSON.stringify(resolved.strict ? { ...result, identity: "verified", snapshot_id: resolved.snapshot_id } : result) }] };
      }
      case "ax_click": {
        const resolved = await resolveDesktopRef(d, args, "click");
        const result = await d.axClick({ ref: resolved.args.ref, ...(resolved.strict ? resolved.target : desktopTargetArgs(args)), fallbackToCoords: background ? false : args.fallback_to_coords });
        return { content: [{ type: "text", text: JSON.stringify(resolved.strict ? { ...result, identity: "verified", snapshot_id: resolved.snapshot_id } : result) }] };
      }
      case "ax_set": {
        const resolved = await resolveDesktopRef(d, args, "set");
        const result = await d.axSet({ ref: resolved.args.ref, value: args.value, ...(resolved.strict ? resolved.target : desktopTargetArgs(args)) });
        return { content: [{ type: "text", text: JSON.stringify(resolved.strict ? { ...result, identity: "verified", snapshot_id: resolved.snapshot_id } : result) }] };
      }
      case "ax_action":
        if (typeof d.axAction !== "function") {
          throw new AxError("COMMAND_REJECTED", "This desktop accessibility driver does not expose semantic actions.", { retry: "never" });
        }
        {
          const resolved = await resolveDesktopRef(d, args, "action");
          const result = await d.axAction({ ref: resolved.args.ref, action: args.action, ...(resolved.strict ? resolved.target : desktopTargetArgs(args)) });
          return { content: [{ type: "text", text: JSON.stringify(resolved.strict ? { ...result, identity: "verified", snapshot_id: resolved.snapshot_id } : result) }] };
        }
      case "drag":
        return { content: [{ type: "text", text: JSON.stringify(await d.drag({ from: args.from, to: args.to, steps: args.steps, interval_ms: args.interval_ms })) }] };
      default:
        throw new AxError("INTERNAL", `unroutable desktop op ${tool._op}`);
    }
  }

  function reply(id, result) {
    return { jsonrpc: "2.0", id, result };
  }
  function replyErr(id, code, message) {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  return {
    tools,
    /** @param {NodeJS.ReadableStream} input @param {NodeJS.WritableStream} output */
    async run(input, output) {
      const rl = readline.createInterface({ input, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const s = line.trim();
        if (!s) return;
        let msg;
        try {
          msg = JSON.parse(s);
        } catch {
          return;
        }
        // Notifications (no id): notifications/initialized, notifications/cancelled.
        if (msg.id === undefined || msg.id === null) return;
        handleRequest(msg).then((resp) => {
          if (resp) output.write(JSON.stringify(resp) + "\n");
        }).catch((e) => {
          output.write(JSON.stringify(replyErr(msg.id, -32603, `internal: ${e.message}`)) + "\n");
        });
      });
      return new Promise((resolve) => rl.on("close", resolve));
    },
  };
}

export async function runStdio() {
  const controller = new Controller();
  const server = await createServer({ controller });
  // Harnesses end MCP servers by closing stdin or signalling: either way,
  // stop launched browsers and delete their ephemeral profiles first.
  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    await Promise.race([controller.dispose(), new Promise((ok) => setTimeout(ok, 5000))]);
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, shutdown);
  await server.run(process.stdin, process.stdout);
  await shutdown();
}
