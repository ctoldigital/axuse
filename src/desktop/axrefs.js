/**
 * axuse — shared desktop AX ref + rendering helpers.
 *
 * Refs are path-encoded ("ax1.2.1" = root child 1 → child 2 → child 1,
 * 1-based). Direct driver calls re-resolve the path live for compatibility;
 * the MCP layer additionally keeps a bounded in-memory snapshot proof and
 * verifies one stable identity before dispatch, so relayouts cannot silently
 * turn a ref into a lookalike control.
 *
 * Node shape shared by the macOS (JXA), Linux (AT-SPI) and Windows (UIA)
 * walkers: { path: "0/1/0", p: <parent row index>, role, title, value,
 * x, y, w, h, enabled, act }. Linux may also provide its established `ref`
 * (`ax0...`) because its app root is a real AT-SPI object rather than the
 * synthetic ax1 root used by the other drivers. Rows are rendered as
 * browser-observe-style indented text; `act` (affordance) is the walker's
 * pattern/action evidence and falls back to the role heuristic when a driver
 * does not report it.
 */

/** Decode an ax ref to a tree path ("ax1.2.1" → "0/1/0"). */
export function axRefToPath(ref) {
  const m = /^ax(\d+(?:\.\d+)*)$/.exec(String(ref ?? "").trim());
  if (!m) return null;
  const parts = m[1].split(".").map((n) => Number(n) - 1);
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return parts.join("/");
}

/** Encode a zero-based tree path as the compact live ref used by the
 * Windows/macOS walkers ("0/1/0" -> "ax1.2.1"). Linux supplies its own
 * ax0-rooted ref and therefore bypasses this helper when it renders. */
export function axPathToRef(path) {
  const parts = String(path ?? "").split("/");
  if (!parts.length || parts.some((part) => !/^\d+$/.test(part))) return null;
  return `ax${parts.map((part) => String(Number(part) + 1)).join(".")}`;
}

/** Clamp caller-supplied tree budgets even when a driver is used directly
 * instead of through an MCP host that validates the JSON schema. */
export function axBudget(value, fallback, { min = 1, max = 2000 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

const ACT_ROLES = new Set(["button", "checkbox", "radio", "menuitem", "textfield", "textarea", "popup", "tab", "link", "listitem", "treeitem"]);

/** Render the flat node array as browser-observe-style indented text. */
export function axRenderTree(nodes, roleNames = null) {
  const lines = [];
  const byRef = new Map();
  const walk = (idx, indent) => {
    const n = nodes[idx];
    if (!n) return;
    // Linux/AT-SPI historically exposes its application root as ax0 while
    // UIA/System Events expose the synthetic root as ax1. Preserve an
    // explicitly supplied ref so every driver's live resolver keeps its own
    // established path contract; Windows/macOS continue to derive refs from
    // the shared zero-based path shape.
    const ref = n.ref ?? axPathToRef(n.path);
    byRef.set(ref, n);
    const role = (roleNames?.[n.role] ?? String(n.role ?? "element")).replace(/^AX/, "").toLowerCase();
    const bits = [];
    const title = n.title ?? n.name;
    if (title) bits.push(`"${title}"`);
    if (n.value != null && n.value !== "" && n.value !== title) bits.push(`value=${JSON.stringify(String(n.value).slice(0, 60))}`);
    if (n.enabled === false) bits.push("disabled");
    if (n.w != null && n.h != null && n.x != null && n.y != null) bits.push(`box=${Math.round(n.x)},${Math.round(n.y)},${Math.round(n.w)}x${Math.round(n.h)}`);
    const act = n.act === true || ACT_ROLES.has(role);
    lines.push(`${"  ".repeat(indent)}${role}${bits.length ? ` ${bits.join(" ")}` : ""}${act ? " [act]" : ""} [ref=${ref}]`);
    for (let i = 0; i < nodes.length; i++) if (nodes[i]?.p === idx) walk(i, indent + 1);
  };
  for (let i = 0; i < nodes.length; i++) if (nodes[i]?.p == null || nodes[i].p < 0) walk(i, 0);
  return { text: lines.join("\n"), byRef };
}
