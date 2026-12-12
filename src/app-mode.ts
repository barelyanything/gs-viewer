/**
 * Top-level app mode.
 *
 * - "view" (default) walks a *configured* scene: navigation only, and it
 *   renders nothing until the scene's config (`.gs.json`) is present.
 * - "edit" is the authoring tool: pivot, spawn, fly/walk, boxes, presets.
 *
 * The mode is selected by the `?edit` URL param on load (static-host friendly
 * — no server routing) and switched at runtime via the mode pill / history.
 */
export type AppMode = "view" | "edit";

/** Read the mode from a URL search string (`?edit` → edit). */
export function modeFromUrl(search: string): AppMode {
  return new URLSearchParams(search).has("edit") ? "edit" : "view";
}

/** A URL for the given mode, keeping path + other params (bare `?edit` or none). */
export function urlForMode(mode: AppMode): string {
  const url = new URL(window.location.href);
  url.searchParams.delete("edit");
  if (mode === "edit") {
    // `searchParams.set("edit", "")` renders as `?edit=` — write the bare
    // key by hand so the URL bar (and shared links) read `?edit`.
    url.search = (url.search ? url.search + "&" : "?") + "edit";
  }
  return url.toString();
}
