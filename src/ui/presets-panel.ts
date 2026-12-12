import type { MoveMode } from "../movement/fps-controller";
import type { ConfigSpawn, ConfigView } from "../viewer/config";

/**
 * Views tab of the settings panel: capture/rename/delete named camera poses
 * (plus the spawn view), with keys 1–9 jumping to the first nine views.
 *
 * The panel owns *view state*; everything touching the app goes through
 * `events` — the app reads poses via `getPose` and performs the animated
 * camera transitions itself (`onApply`).
 */

const MAX_VIEWS = 12;

export interface PresetsPanelEvents {
  /** The current camera pose in meters (position is the camera, not feet). */
  getPose: () => ConfigSpawn;
  /** Apply a pose to the camera (animated by the app). */
  onApply: (pose: ConfigSpawn, source: "view" | "spawn") => void;
  /** Build + download the config file from current app state. */
  onSaveConfig: () => void;
  /** Switch the movement mode (same as P). */
  onMoveMode: (mode: MoveMode) => void;
  /** The spawn was captured from the current pose ("Set spawn" button). */
  onSpawnCaptured?: () => void;
  /** True while the editor owns the input — keys do nothing. */
  isDisabled: () => boolean;
}

interface ViewRecord extends ConfigView {
  id: number;
}

export class PresetsPanel {
  /** The tab body element — the app appends it to the Views tab. */
  readonly host: HTMLElement;

  private readonly events: PresetsPanelEvents;
  private views: ViewRecord[] = [];
  private spawn: ConfigSpawn | null = null;
  private nextId = 1;
  private disposed = false;

  private readonly listEl: HTMLElement;
  private readonly walkBtn: HTMLElement;
  private readonly flyBtn: HTMLElement;

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }
    const m = /^Digit([0-9])$/.exec(e.code);
    if (!m || e.repeat) return;
    if (this.events.isDisabled()) return;
    const n = parseInt(m[1], 10);
    if (n === 0) {
      if (this.spawn) this.events.onApply(this.spawn, "spawn");
      return;
    }
    const view = this.views[n - 1];
    if (view) this.applyView(view);
  };

  constructor(events: PresetsPanelEvents) {
    this.events = events;

    this.host = el("div", "views");

    // Movement — the walk/fly switch (same as P) + set the spawn pose.
    const moveBox = el("div", "vsection");
    moveBox.append(label("Movement (P)"));
    const moveRow = el("div", "btnrow");
    this.walkBtn = el("button", "btn ghost");
    this.walkBtn.textContent = "walk";
    this.walkBtn.addEventListener("click", () => this.events.onMoveMode("walk"));
    this.flyBtn = el("button", "btn ghost");
    this.flyBtn.textContent = "fly";
    this.flyBtn.addEventListener("click", () => this.events.onMoveMode("fly"));
    const setSpawn = el("button", "btn ghost");
    setSpawn.textContent = "Set spawn";
    setSpawn.title = "Save the current pose as the spawn view (key 0)";
    setSpawn.addEventListener("click", () => {
      this.captureSpawn();
      this.events.onSpawnCaptured?.();
    });
    moveRow.append(this.walkBtn, this.flyBtn, setSpawn);
    moveBox.append(moveRow);
    this.host.append(moveBox);

    // Views list — the spawn view is the first entry (key 0).
    const listBox = el("div", "vsection");
    listBox.append(label("Views (keys 0–9 jump)"));
    const captureBtn = el("button", "btn");
    captureBtn.textContent = "Capture view";
    captureBtn.addEventListener("click", () => this.captureView());
    this.listEl = el("div", "vlist");
    listBox.append(captureBtn, this.listEl);
    this.host.append(listBox);

    // Save config.
    const saveBox = el("div", "vsection");
    const saveBtn = el("button", "btn");
    saveBtn.textContent = "Save config";
    saveBtn.addEventListener("click", () => this.events.onSaveConfig());
    const saveHint = el("div", "hint");
    saveHint.textContent =
      "Downloads a JSON with camera, scale, spawn, views & boxes — drop it with the PLY file to restore this setup.";
    saveBox.append(saveBtn, saveHint);
    this.host.append(saveBox);

    window.addEventListener("keydown", this.onKey);
    this.renderViews();
  }

  // -------------------------------------------------------------- pose API

  /** Reflect the current movement mode in the walk/fly buttons. */
  setMoveMode(mode: MoveMode): void {
    this.walkBtn.classList.toggle("on", mode === "walk");
    this.flyBtn.classList.toggle("on", mode === "fly");
  }

  /** Replace the view list (config apply). */
  setViews(views: ConfigView[]): void {
    this.views = views.map((v) => ({
      ...v,
      pos: [...v.pos],
      id: this.nextId++,
    }));
    this.renderViews();
  }

  getViews(): ConfigView[] {
    return this.views.map((v) => ({
      name: v.name,
      pos: v.pos,
      yaw: v.yaw,
      pitch: v.pitch,
      lensMm: v.lensMm,
    }));
  }

  setSpawn(spawn: ConfigSpawn | null): void {
    this.spawn = spawn ? { ...spawn, pos: [...spawn.pos] } : null;
    this.renderViews();
  }

  getSpawn(): ConfigSpawn | null {
    return this.spawn
      ? { ...this.spawn, pos: [...this.spawn.pos] }
      : null;
  }

  // -------------------------------------------------------------- actions

  captureView(): void {
    if (this.views.length >= MAX_VIEWS) {
      // Drop the oldest and capture — the panel is a working set, not an archive.
      this.views.shift();
    }
    const pose = this.events.getPose();
    this.views.push({
      ...pose,
      pos: [...pose.pos],
      name: `View ${this.views.length + 1}`,
      id: this.nextId++,
    });
    this.renderViews();
  }

  private applyView(view: ViewRecord): void {
    this.events.onApply(view, "view");
  }

  private renameView(record: ViewRecord, input: HTMLInputElement): void {
    const name = input.value.trim();
    if (name) record.name = name;
    this.renderViews();
  }

  private deleteView(id: number): void {
    this.views = this.views.filter((v) => v.id !== id);
    this.renderViews();
  }

  /** Capture the current camera pose as the spawn view (auto — first entry). */
  captureSpawn(): void {
    this.spawn = { ...this.events.getPose(), pos: [...this.events.getPose().pos] };
    this.renderViews();
  }

  // --------------------------------------------------------------- render

  private renderViews(): void {
    this.listEl.replaceChildren();

    // Spawn row — key 0 — first in the list.
    if (this.spawn) {
      const row = el("div", "vrow spawn");
      const key = el("span", "vkey");
      key.textContent = "0";
      const name = el("span", "vname");
      name.textContent = "spawn";
      const apply = el("button", "vbtn");
      apply.textContent = "Go";
      apply.setAttribute("aria-label", "Go to spawn");
      apply.addEventListener("click", () => this.events.onApply(this.spawn!, "spawn"));
      row.append(key, name, apply);
      this.listEl.append(row);
    }

    if (this.views.length === 0) {
      if (!this.spawn) {
        const empty = el("div", "hint");
        empty.textContent = "no views yet — capture the current camera pose";
        this.listEl.append(empty);
      }
      return;
    }
    this.views.forEach((view, i) => {
      const row = el("div", "vrow");

      const key = el("span", "vkey");
      key.textContent = i < 9 ? String(i + 1) : "·";

      const name = el("span", "vname");
      name.textContent = view.name;
      name.title = "double-click to rename";

      const apply = el("button", "vbtn");
      apply.textContent = "Go";
      apply.setAttribute("aria-label", `Go to ${view.name}`);
      apply.addEventListener("click", () => this.applyView(view));

      const rename = el("button", "vbtn");
      rename.textContent = "✎";
      rename.setAttribute("aria-label", `Rename ${view.name}`);
      rename.addEventListener("click", () => this.beginRename(view, name));

      const del = el("button", "vbtn danger");
      del.textContent = "✕";
      del.setAttribute("aria-label", `Delete ${view.name}`);
      del.addEventListener("click", () => this.deleteView(view.id));

      // Double-click the name to rename in place.
      name.addEventListener("dblclick", () => this.beginRename(view, name));

      row.append(key, name, apply, rename, del);
      this.listEl.append(row);
    });
  }

  private beginRename(view: ViewRecord, nameEl: HTMLElement): void {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "vname-input";
    input.value = view.name;
    input.maxLength = 32;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const commit = (): void => {
      if (done) return;
      done = true;
      this.renameView(view, input);
    };
    input.addEventListener("blur", commit);
    input.addEventListener("keydown", (e) => {
      if (e.code === "Enter") commit();
      else if (e.code === "Escape") {
        done = true;
        this.renderViews();
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener("keydown", this.onKey);
    this.host.remove();
  }
}

function label(text: string): HTMLElement {
  const node = el("span", "lbl");
  node.textContent = text;
  return node;
}

function el<T extends HTMLElement = HTMLElement>(tag: string, className = ""): T {
  const node = document.createElement(tag) as T;
  if (className) node.className = className;
  return node;
}
