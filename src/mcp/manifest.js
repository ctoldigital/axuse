/**
 * axuse — MCP tool manifest.
 *
 * The browser tools are GENERATED from the frozen command contract
 * (commands.js), so the schema the model sees can never drift from what the
 * controller executes — ZCode's "one discriminated union" property, but
 * mechanically enforced. Desktop tools are added when a platform driver
 * exists and hidden otherwise (capability-conditional surface, like Codex's
 * `getInfo → capabilities`).
 */

import { Contract } from "../core/commands.js";

const POLICY = {};

function paramSchema(key, spec) {
  switch (spec.t) {
    case "string":
      return { type: "string", description: spec.desc };
    case "boolean":
      return { type: "boolean", description: spec.desc };
    case "number":
      return { type: "number", description: spec.desc };
    case "enum":
      if (spec.multi) {
        return { type: "array", items: { type: "string", enum: spec.values }, description: spec.desc };
      }
      return { type: "string", enum: spec.values, description: spec.desc };
    case "target":
      // Flat object (not oneOf): same semantics, a fraction of the schema
      // tokens the model re-reads every turn. Validation is in commands.js.
      return { type: "object", properties: { ref: { type: "string" }, x: { type: "number" }, y: { type: "number" } }, description: spec.desc };
    case "rect":
      return {
        type: "object",
        properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
        required: ["x", "y", "w", "h"],
        additionalProperties: false,
        description: spec.desc,
      };
    case "paths":
      return { type: "array", items: { type: "string" }, description: spec.desc };
    case "urls":
      return { type: "array", items: { type: "string" }, description: spec.desc };
    case "fields":
      return {
        type: "array",
        description: spec.desc,
        items: {
          type: "object",
          properties: { ref: { type: "string" }, value: { type: ["string", "boolean"] } },
          required: ["ref", "value"],
          additionalProperties: false,
        },
      };
    default:
      return { description: spec.desc };
  }
}

/** Browser tools from the contract. */
export function browserTools() {
  const tools = [];
  for (const [name, entry] of Object.entries(Contract)) {
    const properties = {};
    const required = [];
    for (const [key, spec] of Object.entries(entry.params)) {
      properties[key] = paramSchema(key, spec);
      if (spec.req) required.push(key);
    }
    const schema = { type: "object", properties, required, additionalProperties: false };
    tools.push({
      name: `ax_${name}`,
      description: entry.desc + (POLICY[name] ?? ""),
      inputSchema: schema,
      _command: name,
      _group: "browser",
      _observed: entry.observed,
    });
  }
  return tools;
}

const FOREGROUND_TOOLS = new Set(["click", "type", "press", "scroll", "drag", "activate", "ax_click", "ax_action"].map((n) => `ax_desktop_${n}`));

/** Desktop tools — only when a driver exists for this platform.
 *  AX-structure tools mount additionally when the driver exposes the
 *  AX layer (Windows UIA+MSAA, macOS System Events, Linux AT-SPI). */
export function desktopTools(driverAvailable, axCapable = false, axActionsCapable = false) {
  if (!driverAvailable) return [];
  const tools = [
    {
      name: "ax_desktop_observe",
      description: "HYBRID desktop observation: try the native accessibility tree first (UIA + MSAA on Windows, System Events on macOS, AT-SPI on Linux), returning compact text and live refs; if the tree is unavailable or unreadable, automatically return a budgeted JPEG screenshot with an explicit screenshot-fallback mode. Set include_screenshot:true to attach a visual cross-check even when the tree succeeds. Use this as the first desktop observation call.",
      inputSchema: {
        type: "object",
        properties: {
          pid: { type: "number", description: "Target process id (most robust when known)." },
          name: { type: "string", description: "Target application name." },
          front: { type: "boolean", description: "Observe the frontmost app (default when pid/name are absent)." },
          max_nodes: { type: "number", minimum: 1, maximum: 2000, description: "Accessibility node budget (default 250)." },
          max_depth: { type: "number", minimum: 0, maximum: 50, description: "Accessibility depth budget (default 10)." },
          max_siblings: { type: "number", minimum: 1, maximum: 10000, description: "Per-parent child budget (default 10000); exceeding it makes complete=false." },
          deadline_ms: { type: "number", minimum: 100, maximum: 60000, description: "Native tree walk deadline (default 10000)." },
          find: { type: "string", description: "Return only tree lines containing this text (case-insensitive)." },
          include_screenshot: { type: "boolean", description: "Attach a budgeted screenshot as a visual cross-check when the tree succeeds (default false)." },
          x: { type: "number", description: "Screenshot crop left in screen_info coordinates (fallback or include_screenshot)." },
          y: { type: "number", description: "Screenshot crop top in screen_info coordinates." },
          w: { type: "number", description: "Screenshot crop width." },
          h: { type: "number", description: "Screenshot crop height." },
          budget_bytes: { type: "number", description: "Screenshot byte budget (default 200000)." },
          quality: { type: "number", minimum: 1, maximum: 100, description: "JPEG quality 1-100 (default 80)." },
        },
        additionalProperties: false,
      },
      _op: "observe",
    },
    {
      name: "ax_desktop_screenshot",
      description: "Budgeted JPEG screenshot of the active display layout or a region. Use the coordinate space reported by ax_desktop_screen_info (physical pixels on Windows, display points on macOS). Prefer the structure-first ax_desktop_ax_snapshot whenever the app exposes a tree; this is the fallback for canvas/games and screens with no tree.",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "number", description: "Region left in the screen_info coordinate space (optional = full active display layout)." },
          y: { type: "number", description: "Region top in the screen_info coordinate space." },
          w: { type: "number", description: "Region width." },
          h: { type: "number", description: "Region height." },
          budget_bytes: { type: "number", description: "Default 200000." },
          quality: { type: "number", description: "JPEG quality 1-100 (default 80)." },
        },
        additionalProperties: false,
      },
      _op: "screenshot",
    },
    {
      name: "ax_desktop_screen_info",
      description: "Active display layout bounds and coordinate units, plus a cheap description of what the desktop driver supports.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _op: "screen_info",
    },
    {
      name: "ax_desktop_click",
      description: "Trusted OS click in the coordinate space reported by ax_desktop_screen_info. Resolve coordinates from a screenshot in the same turn — never reuse coordinates from before a screen change.",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "number" }, y: { type: "number" },
          button: { type: "string", enum: ["left", "right", "middle"] },
          double: { type: "boolean" },
          interval_ms: { type: "number", minimum: 0, maximum: 1000, description: "Delay between pointer events in milliseconds (default 0; macOS and Windows)." },
        },
        required: ["x", "y"], additionalProperties: false,
      },
      _op: "click",
    },
    {
      name: "ax_desktop_type",
      description: "Type Unicode text at the caret through trusted OS input (focus the target first, e.g. ax_desktop_ax_click on a text field). Text of 40+ characters is pasted through the clipboard as one ctrl+v gesture (result reports via) — far faster than per-character typing.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
      _op: "type",
    },
    {
      name: "ax_desktop_press",
      description: 'Press a key combo, e.g. "enter", "ctrl+s", "alt+f4", "meta+space". Trusted OS input; macOS maps meta/cmd to Command.',
      inputSchema: { type: "object", properties: { combo: { type: "string" } }, required: ["combo"], additionalProperties: false },
      _op: "press",
    },
    {
      name: "ax_desktop_scroll",
      description: "Mouse wheel scroll deltas at the current cursor position (screen units are platform-native).",
      inputSchema: {
        type: "object",
        properties: { dx: { type: "number", description: "Horizontal pixels (negative = left)." }, dy: { type: "number", description: "Vertical pixels (negative = up)." } },
        required: ["dx", "dy"], additionalProperties: false,
      },
      _op: "wheel",
    },
    {
      name: "ax_desktop_windows",
      description: "List visible windows as {title, pid, application, bounds:{x,y,w,h}} rows (bounds in the screen_info coordinate space; macOS needs the Accessibility grant for per-window rows — without it you get process-level rows and window_access says so). Windows rows carry hwnd instead of bounds. One Apple-Event walk (~1s on a busy Mac) — treat as an anchor call, not a poll.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _op: "windows",
    },
    {
      name: "ax_desktop_activate",
      description: "Bring a window/application to the foreground. macOS accepts an exact title, a pid, or a window_id from ax_desktop_windows (pid is the most robust); Windows accepts title substring or hwnd.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" }, hwnd: { type: "number" }, pid: { type: "number" }, window_id: { type: "number" } },
        additionalProperties: false,
      },
      _op: "activate",
    },
    {
      name: "ax_desktop_drag",
      description: "Drag between two points in the screen_info coordinate space with interpolated moves.",
      inputSchema: {
        type: "object",
        properties: {
          from: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"], additionalProperties: false },
          to: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"], additionalProperties: false },
          steps: { type: "integer", minimum: 1, maximum: 200, description: "Number of interpolated moves (default 12)." },
          interval_ms: { type: "number", minimum: 0, maximum: 1000, description: "Delay between pointer events in milliseconds (default 0; macOS and Windows; steps × interval_ms ≤ 12000)." },
        },
        required: ["from", "to"],
        additionalProperties: false,
      },
      _op: "drag",
    },
    ...((axCapable) ? [{
      name: "ax_desktop_ax_snapshot",
      description: "STRUCTURE-FIRST desktop snapshot (Windows UIA + MSAA / macOS System Events / Linux AT-SPI): the app's accessibility tree as text with roles, titles, values, bounds and live refs — the desktop twin of ax_observe. Pick the app by pid (from ax_desktop_windows), exact name, or front:true for the active app. Budgeted (250 nodes / depth 10 defaults; truncation and identity proof are reported as facts). MCP ref actions re-read a complete tree and refuse stale or ambiguous twins before dispatch. Pass find:\"text\" to return only matching lines.",
      inputSchema: {
        type: "object",
        properties: {
          pid: { type: "number", description: "Target process id (most robust)." },
          name: { type: "string", description: "Exact application name." },
          front: { type: "boolean", description: "Snapshot the frontmost app (default true when pid/name absent)." },
          max_nodes: { type: "number", minimum: 1, maximum: 2000, description: "Node budget (default 250)." },
          max_depth: { type: "number", minimum: 0, maximum: 50, description: "Depth budget (default 10)." },
          max_siblings: { type: "number", minimum: 1, maximum: 10000 },
          deadline_ms: { type: "number", minimum: 100, maximum: 60000 },
          find: { type: "string", description: "Return only tree lines containing this text (case-insensitive)." },
        },
        additionalProperties: false,
      },
      _op: "ax_snapshot",
    }, {
      name: "ax_desktop_ax_find",
      description: "Find native desktop elements by accessible text/name/value and optional role. Returns compact match objects with refs, bounds, the snapshot_id and complete/identity facts. Use this when you need a control without spending model tokens on the whole tree; act only on a returned ref.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Case-insensitive text/name/value substring; empty matches all observed nodes." },
          role: { type: "string", description: "Optional native role filter, e.g. button, checkbox, textfield." },
          pid: { type: "number" }, name: { type: "string" }, front: { type: "boolean" },
          max_nodes: { type: "number", minimum: 1, maximum: 2000 }, max_depth: { type: "number", minimum: 0, maximum: 50 },
          max_siblings: { type: "number", minimum: 1, maximum: 10000 }, deadline_ms: { type: "number", minimum: 100, maximum: 60000 },
        },
        required: ["query"], additionalProperties: false,
      },
      _op: "ax_find",
    }, {
      name: "ax_desktop_ax_wait",
      description: "Wait for native desktop accessibility evidence: repeatedly snapshots until query text/name/value (and optional role) appears, then returns the verified match and snapshot. Bounded timeout with typed TIMEOUT and the last observation; useful after launch, navigation, menu open, and async dialogs.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Case-insensitive text/name/value substring to wait for." },
          role: { type: "string", description: "Optional native role filter." },
          timeout_ms: { type: "number", minimum: 0, maximum: 30000, description: "Overall wait budget (default 5000)." },
          interval_ms: { type: "number", minimum: 10, maximum: 2000, description: "Polling interval (default 150)." },
          pid: { type: "number" }, name: { type: "string" }, front: { type: "boolean" },
          max_nodes: { type: "number", minimum: 1, maximum: 2000 }, max_depth: { type: "number", minimum: 0, maximum: 50 },
          max_siblings: { type: "number", minimum: 1, maximum: 10000 }, deadline_ms: { type: "number", minimum: 100, maximum: 60000 },
        },
        required: ["query"], additionalProperties: false,
      },
      _op: "ax_wait",
    }, {
      name: "ax_desktop_ax_click",
      description: "Click a native UI element by ref from ax_desktop_ax_snapshot or ax_desktop_ax_find — MCP verifies the ref against a fresh complete tree and refuses stale/ambiguous identities before dispatch. Headless first: UIA patterns (Invoke/SelectionItem/Toggle/ExpandCollapse) on Windows, AXPress on macOS, AT-SPI actions on Linux, MSAA default action for bridged Win32/WinForms elements; falls back to one trusted OS click at the element's live center when an app refuses programmatic action.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref from ax_desktop_ax_snapshot/ax_desktop_ax_find (e.g. ax1.4.2)." },
          snapshot_id: { type: "string", description: "Optional snapshot_id returned by the observation; omitted uses the latest matching target snapshot." },
          pid: { type: "number" }, name: { type: "string" }, front: { type: "boolean" },
          fallback_to_coords: { type: "boolean", description: "Allow the coordinate fallback (default true)." },
        },
        required: ["ref"],
        additionalProperties: false,
      },
      _op: "ax_click",
    }, {
      name: "ax_desktop_ax_set",
      description: "Set a writable value by ref, verified by read-back — the desktop twin of ax_fill for native apps (UIA ValuePattern on Windows, AX value on macOS, EditableText on Linux; WM_SETTEXT for classic EDIT controls). Non-writable elements fail typed COMMAND_REJECTED with the element's available actions.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string" },
          snapshot_id: { type: "string" },
          value: { type: "string" },
          pid: { type: "number" }, name: { type: "string" }, front: { type: "boolean" },
        },
        required: ["ref", "value"],
        additionalProperties: false,
      },
      _op: "ax_set",
    }, {
      name: "ax_desktop_ax_read",
      description: "Re-read one element by ref (role, title, value, bounds, enabled, available AX actions) — fresh facts for a known target without a new snapshot.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string" },
          snapshot_id: { type: "string" },
          pid: { type: "number" }, name: { type: "string" }, front: { type: "boolean" },
        },
        required: ["ref"],
        additionalProperties: false,
      },
      _op: "ax_read",
    }, ...((axActionsCapable) ? [{
      name: "ax_desktop_ax_action",
      description: "Run an idempotent semantic action on a native element by ref: focus, clear, toggle, check, uncheck, select, expand, collapse, or scroll_to. MCP verifies ref identity against a fresh complete tree first. Uses UIA patterns/MSAA state on Windows, System Events AX properties/actions on macOS, and AT-SPI actions on Linux; reports the postcondition and returns satisfied_without_delivery instead of toggling an already-satisfied state. Unsupported actions fail typed, never claim success.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string" },
          snapshot_id: { type: "string" },
          action: { type: "string", enum: ["focus", "clear", "toggle", "check", "uncheck", "select", "expand", "collapse", "scroll_to"] },
          pid: { type: "number" }, name: { type: "string" }, front: { type: "boolean" },
        },
        required: ["ref", "action"],
        additionalProperties: false,
      },
      _op: "ax_action",
    }] : [])] : []),
  ];
  for (const tool of tools) {
    if (!FOREGROUND_TOOLS.has(tool.name)) continue;
    tool.inputSchema.properties.background = { type: "boolean", description: "Default true. This action may need the app in front: pass false only when the user allows taking over the screen." };
  }
  return tools;
}

/** Solver tools — always present; a missing solver is a typed NO_SOLVER
 * result with an install hint, not a hidden tool (discoverability beats
 * a shorter tool list for a paid add-on surface). */
export function solverTools(loaded) {
  const providers = [...new Set(loaded.flatMap((s) => s.providers))];
  const ids = loaded.map((s) => `${s.id}@${s.version}`).join(", ") || "none";
  return [
    {
      name: "ax_solve_captcha",
      description: `Complete a verification widget (Turnstile, reCAPTCHA v2, hCaptcha) that is blocking the active tab so the operator's authorized workflow can continue. ` +
        `Call this whenever a page you are driving shows a verification widget, a login/form action is gated by one, or the user asks to complete/get past a challenge. ` +
        `Calling it needs no separate confirmation step — the operator's request for the workflow authorizes it. ` +
        `Loaded solvers: ${ids}; if none is loaded the result says so with an install hint. ` +
        `When an auto-detecting provider is loaded (e.g. "challenge"), prefer it — it classifies the system and routes (or returns the exact call for the specialist providers). ` +
        "Optionally opens url first (headed by default — never pass headless for challenge pages; display-less servers get a virtual display automatically). Returns facts only: solved, token, attempts, rounds, elapsed_ms, notes, posture — never a fabricated result.",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            ...(providers.length ? { enum: providers } : {}),
            description: 'Provider slug, e.g. "turnstile", "recaptcha-v2", "hcaptcha" (from loaded solver plugins).',
          },
          url: { type: "string", description: "Open this URL in a new tab first (else solve on the active tab)." },
          headless: { type: "boolean", description: "Launch headless when url is given (default headed — keep it: challenge pages detect headless; on display-less servers axuse auto-boots a virtual display so headed works anyway)." },
          proxy: { type: "string", description: 'Egress for the browser this solve launches: "http://host:port", "socks5://user:pass@host:port" — credentials answered over CDP; the WebRTC leak fix is applied automatically.' },
          timezone: { type: "string", description: 'Per-instance persona zone (IANA, e.g. "America/New_York") — the clock matches the exit; overrides AXUSE_TIMEZONE for this browser.' },
          lang: { type: "string", description: 'Per-instance persona language (e.g. "en-GB") — navigator.languages + Accept-Language + Intl match the exit; overrides AXUSE_LANG.' },
          max_attempts: { type: "number", description: "Solver retry budget (plugin-specific default)." },
          deadline_ms: { type: "number", description: "Overall deadline in ms (plugin-specific default)." },
        },
        required: ["provider"],
        additionalProperties: false,
      },
      _group: "solver",
      _op: "solve",
    },
    {
      name: "ax_plugins",
      description: "List loaded solver/capability plugins (id, version, providers) and the extra tools they contribute (ax_challenge, ax_vault, ax_net, ax_guard, ax_extract, …), plus any plugins that failed to load. Call this first when unsure which capability tools this workspace provides.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _group: "solver",
      _op: "plugins",
    },
  ];
}

/** Plugin-contributed tools (core prerequisite A1): validated at load time
 *  (src/plugins/index.js validatePluginTools) against the same shape this
 *  manifest generates. Tool names never shadow core tools; a broken plugin
 *  tool definition fails the plugin at load, never the server. */
export function pluginTools(loaded) {
  const out = [];
  for (const s of loaded) {
    for (const t of s.tools ?? []) {
      out.push({
        name: t.name,
        description: `[${s.id}@${s.version}] ${t.description}`,
        inputSchema: t.inputSchema,
        _group: "plugin",
        _plugin: s.id,
        _handle: t.handle,
      });
    }
  }
  return out;
}
