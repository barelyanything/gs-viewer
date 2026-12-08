import type { MoveMode } from "../movement/fps-controller";

export interface LoadedFileStatus {
  name: string;
  size: number;
  splatCount: number;
}

/**
 * Builds and updates the whole HUD overlay (crosshair, status, hints,
 * progress bar, drop zone, toasts, overlays). The HUD is pointer-events:
 * none — panels added in later phases opt back in per element.
 */
export class Hud {
  private readonly root: HTMLElement;
  private readonly crosshair: HTMLElement;
  private readonly status: HTMLElement;
  private readonly statusFile: HTMLElement;
  private readonly statusCount: HTMLElement;
  private readonly statusFps: HTMLElement;
  private readonly statusMode: HTMLElement;
  private readonly statusSize: HTMLElement;
  private readonly emptyCard: HTMLElement;
  private readonly resume: HTMLElement;
  private readonly hints: HTMLElement;
  private readonly progress: HTMLElement;
  private readonly progressFill: HTMLElement;
  private readonly progressLabel: HTMLElement;
  private readonly toasts: HTMLElement;
  private readonly fatal: HTMLElement;
  private readonly fatalMsg: HTMLElement;

  hasFile = false;
  /** Box editor active — hides the click-to-resume card, swaps hints. */
  private editMode = false;
  private savedHints: string | null = null;

  /** Drop-zone overlay element — handed to FileDrop. */
  readonly dropZone: HTMLElement;

  private fpsFrames = 0;
  private fpsTime = 0;

  constructor(root: HTMLElement) {
    this.root = root;

    this.crosshair = el("div", "crosshair");
    this.crosshair.id = "crosshair";

    this.status = el("div");
    this.status.id = "status";
    this.statusFile = this.statusRow("file");
    this.statusCount = this.statusRow("splats");
    this.statusFps = this.statusRow("fps");
    this.statusMode = this.statusRow("mode");
    this.statusMode.classList.add("mode");
    this.statusSize = this.statusRow("size");

    this.emptyCard = el("div");
    this.emptyCard.id = "empty-card";
    const h1 = document.createElement("h1");
    h1.textContent = "gs-viewer";
    const p = document.createElement("p");
    p.textContent = "Drop a gaussian splat file to start";
    const fmts = document.createElement("div");
    fmts.className = "fmts";
    for (const ext of [".ply", ".sog", ".spz", ".splat", ".ksplat"]) {
      const chip = document.createElement("span");
      chip.textContent = ext;
      fmts.append(chip);
    }
    this.emptyCard.append(h1, p, fmts);
    this.emptyCard.classList.add("on");

    this.resume = el("div");
    this.resume.id = "resume";
    const big = document.createElement("div");
    big.className = "big";
    big.textContent = "Click to look around";
    const keys = document.createElement("div");
    keys.className = "keys";
    keys.textContent =
      "WASD move · P walk/fly · Q/E up/down · Ctrl crouch · Space jump · Esc release";
    this.resume.append(big, keys);

    this.hints = el("div");
    this.hints.id = "hints";
    this.hints.innerHTML =
      "<b>WASD</b> move · <b>P</b> walk/fly · <b>Q/E</b> up/down (fly) · <b>Ctrl</b> crouch · <b>Space</b> jump (walk) · <b>B</b> box · <b>F</b> pick up/drop · <b>H/J</b> thickness · <b>I/O</b> height · <b>K/L</b> width · <b>,.</b> rotate · <b>G</b> boxes · <b>H</b> hide";

    this.progress = el("div");
    this.progress.id = "progress";
    this.progressFill = el("div");
    this.progressFill.id = "progress-fill";
    this.progressLabel = el("div");
    this.progressLabel.id = "progress-label";
    this.progress.append(this.progressFill, this.progressLabel);

    this.dropZone = el("div");
    this.dropZone.id = "dropzone";
    const inner = document.createElement("div");
    inner.className = "inner";
    const arrow = document.createElement("div");
    arrow.className = "arrow";
    arrow.textContent = "↓";
    const label = document.createElement("div");
    label.textContent = "Release to load";
    inner.append(arrow, label);
    this.dropZone.append(inner);

    this.toasts = el("div");
    this.toasts.id = "toasts";

    this.fatal = el("div");
    this.fatal.id = "fatal";
    const fh = document.createElement("h1");
    fh.textContent = "Could not start";
    this.fatalMsg = document.createElement("p");
    this.fatal.append(fh, this.fatalMsg);

    this.root.append(
      this.crosshair,
      this.status,
      this.emptyCard,
      this.resume,
      this.hints,
      this.progress,
      this.dropZone,
      this.toasts,
      this.fatal,
    );
  }

  private statusRow(label: string): HTMLElement {
    const row = el("div");
    row.className = "row";
    const key = document.createElement("span");
    key.className = "key";
    key.textContent = label;
    const val = document.createElement("span");
    row.append(key, val);
    this.status.append(row);
    return val;
  }

  // ------------------------------------------------------------------ state

  setFile(status: LoadedFileStatus | null): void {
    this.hasFile = status !== null;
    this.status.classList.toggle("on", status !== null);
    this.emptyCard.classList.toggle("on", status === null);
    this.resume.classList.remove("on");
    this.statusSize.textContent = "";
    if (!status) return;
    this.statusFile.textContent = status.name;
    this.statusCount.textContent = formatCount(status.splatCount);
    this.statusSize.textContent = formatBytes(status.size);
  }

  setLocked(locked: boolean): void {
    this.crosshair.classList.toggle("on", locked);
    if (!locked) {
      // No resume card in edit mode — the free cursor *is* the editor.
      this.resume.classList.toggle("on", this.hasFile && !this.editMode);
    } else {
      this.resume.classList.remove("on");
    }
  }

  setMode(mode: MoveMode | "edit"): void {
    this.statusMode.textContent = mode.toUpperCase();
  }

  /** Swap the hints strip for the editor's gesture map in edit mode. */
  setEditMode(on: boolean): void {
    if (this.editMode === on) return;
    this.editMode = on;
    if (on) {
      if (this.savedHints === null) this.savedHints = this.hints.innerHTML;
      this.hints.innerHTML =
        "<b>hover + Select</b> to move a box · <b>H/J</b> thickness · <b>I/O</b> height · " +
        "<b>K/L</b> width · <b>,.</b> rotate · <b>Enter</b> select · <b>Del</b> delete · <b>Esc</b> deselect · <b>Tab</b> exit";
    } else if (this.savedHints !== null) {
      this.hints.innerHTML = this.savedHints;
      this.savedHints = null;
    }
    // Leaving: the caller re-syncs setLocked, which restores the card if the
    // pointer is free.
    this.resume.classList.toggle("on", this.hasFile);
  }

  setProgress(fraction: number | null, label?: string): void {
    if (fraction === null) {
      this.progress.classList.remove("on");
      return;
    }
    this.progress.classList.add("on");
    this.progressFill.style.width = `${Math.round(fraction * 100)}%`;
    this.progressLabel.textContent = label ?? "Loading…";
  }

  setFatal(message: string): void {
    this.fatalMsg.textContent = message;
    this.fatal.classList.add("on");
  }

  hideHints(): void {
    this.hints.classList.remove("on");
  }

  /** Call every frame; updates the FPS readout twice per second. */
  tickFps(dt: number): void {
    this.fpsFrames += 1;
    this.fpsTime += dt;
    if (this.fpsTime >= 0.5) {
      const fps = Math.round(this.fpsFrames / this.fpsTime);
      this.statusFps.textContent = `${fps}`;
      this.fpsFrames = 0;
      this.fpsTime = 0;
    }
  }

  toast(message: string, kind: "info" | "ok" | "error" = "info", ms = 4000): void {
    const node = el("div", `toast ${kind}`);
    node.textContent = message;
    this.toasts.append(node);
    setTimeout(() => {
      node.classList.add("out");
      setTimeout(() => node.remove(), 350);
    }, ms);
    // Cap the stack so a busy session doesn't pile up.
    while (this.toasts.children.length > 5) {
      this.toasts.firstChild?.remove();
    }
  }

  dispose(): void {
    this.root.replaceChildren();
  }
}

function el(tag: string, className = ""): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatCount(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return `${n}`;
}
