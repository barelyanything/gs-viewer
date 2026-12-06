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
  /** True while other tools own the input (editor, measure) — keys do nothing. */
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

  private readonly spawnLabel: HTMLElement;
  private readonly spawnGo: HTMLButtonElement;
  private readonly listEl: HTMLElement;

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }
    const m = /^Digit([1-9])$/.exec(e.code);
    if (!m || e.repeat) return;
    if (this.events.isDisabled()) return;
    const view = this.views[parseInt(m[1], 10) - 1];
    if (view) this.applyView(view);
  };

  constructor(events: PresetsPanelEvents) {
    this.events = events;

    this.host = el("div", "views");

    // Spawn row.
    const spawnBox = el("div", "vsection");
    spawnBox.append(label("Spawn view"));
    const spawnRow = el("div", "spawnrow");
    this.spawnLabel = el("span", "spawnval");
    this.spawnLabel.textContent = "—";
    const spawnCap = el("button", "btn ghost");
    spawnCap.textContent = "Capture";
    spawnCap.addEventListener("click", () => this.captureSpawn());
    this.spawnGo = el<HTMLButtonElement>("button", "btn ghost");
    this.spawnGo.textContent = "Go";
    this.spawnGo.disabled = true;
    this.spawnGo.addEventListener("click", () => {
      if (this.spawn) this.events.onApply(this.spawn, "spawn");
    });
    spawnRow.append(this.spawnLabel, spawnCap, this.spawnGo);
    spawnBox.append(spawnRow);
    this.host.append(spawnBox);

    // Views list.
    const listBox = el("div", "vsection");
    listBox.append(label("Views (keys 1–9 jump)"));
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
    this.renderSpawn();
  }

  // -------------------------------------------------------------- pose API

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
    this.renderSpawn();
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

  private captureSpawn(): void {
    this.spawn = { ...this.events.getPose(), pos: [...this.events.getPose().pos] };
    this.renderSpawn();
  }

  // --------------------------------------------------------------- render

  private renderSpawn(): void {
    if (this.spawn) {
      const [x, y, z] = this.spawn.pos;
      this.spawnLabel.textContent = `${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)} m · ${this.spawn.lensMm.toFixed(0)}mm`;
    } else {
      this.spawnLabel.textContent = "—";
    }
    this.spawnGo.disabled = this.spawn === null;
  }

  private renderViews(): void {
    this.listEl.replaceChildren();
    if (this.views.length === 0) {
      const empty = el("div", "hint");
      empty.textContent = "no views yet — capture the current camera pose";
      this.listEl.append(empty);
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
