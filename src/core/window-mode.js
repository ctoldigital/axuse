/**
 * Background or foreground: one rule for every backend and platform.
 *
 * Background is the default: axuse works without taking the user's focus or
 * switching their tab. A call opts out with background:false ("let me watch");
 * AXUSE_WINDOW_MODE=foreground changes the default.
 */
export function isBackground(requested) {
  if (typeof requested === "boolean") return requested;
  return String(process.env.AXUSE_WINDOW_MODE ?? "").trim().toLowerCase() !== "foreground";
}
