import type { MoveMode } from "../movement/fps-controller";
import type { AppMode } from "../app-mode";

export interface LoadedFileStatus {
  name: string;
  size: number;
  splatCount: number;
}

/** Hints strips per state — the box editor's map wins while it is active. */
const HINTS_VIEW =
  "<b>WASD</b> move · mouse look · <b>Ctrl</b> crouch · <b>Space</b> jump · " +
  "<b>0–9</b> saved views · <b>Esc</b> release";
const HINTS_EDIT =
  "<b>WASD</b> move · <b>P</b> walk/fly · <b>Q/E</b> up/down (fly) · <b>Ctrl</b> crouch · " +
  "<b>Space</b> jump (walk) · <b>B</b> box · <b>F</b> pick up/drop · <b>H/J</b> thickness · " +
  "<b>I/O</b> height · <b>K/L</b> width · <b>,.</b> rotate · <b>G</b> boxes · <b>H</b> hide";
const HINTS_BOX_EDITOR =
  "<b>click</b> select a box · drag to move · <b>H/J</b> thickness · <b>I/O</b> height · " +
  "<b>K/L</b> width · <b>,.</b> rotate · <b>Del</b> delete · <b>Esc</b> deselect · <b>Tab</b> exit";

const SPLAT_EXTENSIONS = [".ply", ".sog", ".spz", ".splat", ".ksplat"];

/**
 * Builds and updates the whole HUD overlay (mode pill, crosshair, status,
 * hints, progress bar, drop zone, toasts, overlays). The HUD is
 * pointer-events: none — interactive elements opt back in per element.
 */
export class Hud {
  private readonly root: HTMLElement;
  private readonly modePill: HTMLElement;
  private readonly modeName: HTMLElement;
  private readonly crosshair: HTMLElement;
  private readonly status: HTMLElement;
  private readonly statusFile: HTMLElement;
  private readonly statusCount: HTMLElement;
  private readonly statusFps: HTMLElement;
  private readonly statusMode: HTMLElement;
  private readonly statusSize: HTMLElement;
  private readonly emptyCard: HTMLElement;
  private readonly cardTitle: HTMLElement;
  private readonly cardText: HTMLElement;
  private readonly cardMeta: HTMLElement;
  private readonly resume: HTMLElement;
  private readonly hints: HTMLElement;
  private readonly resumeKeys: HTMLElement;
  private readonly progress: HTMLElement;
  private readonly progressFill: HTMLElement;
  private readonly progressLabel: HTMLElement;
  private readonly toasts: HTMLElement;
  private readonly fatal: HTMLElement;
  private readonly fatalMsg: HTMLElement;

  hasFile = false;
  /** Box editor active — hides the click-to-resume card, swaps hints. */
  private editorActive = false;
  /** App mode (view/edit) — drives the pill + the hints strip. */
  private appMode: AppMode = "view";
  private onModeToggle: (() => void) | null = null;
  /** H hides the hints strip for the session. */
  private hintsHidden = false;
  /** A splat accepted in view mode, waiting for its config (renders nothing). */
  private cardPendingFile: File | null = null;

  /** Drop-zone overlay element — handed to FileDrop. */
  readonly dropZone: HTMLElement;

  private fpsFrames = 0;
  private fpsTime = 0;

  constructor(root: HTMLElement) {
    this.root = root;

    // Mode pill — the always-visible mode indicator/switch (top-right).
    this.modePill = document.createElement("button");
    this.modePill.id = "mode-pill";
    this.modePill.setAttribute("aria-label", "Switch between view and edit mode");
    this.modePill.addEventListener("click", () => this.onModeToggle?.());
    this.modeName = document.createElement("span");
    this.modeName.id = "mode-name";
    this.modePill.append(this.modeName);
    this.setAppMode("view");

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
    this.cardTitle = document.createElement("h1");
    this.cardTitle.textContent = "gs-viewer";
    this.cardText = document.createElement("p");
    this.cardText.textContent = "Drop a gaussian splat file to start";
    this.cardMeta = document.createElement("div");
    this.cardMeta.className = "fmts";
    this.cardMeta.append(...SPLAT_EXTENSIONS.map((ext) => {
      const chip = document.createElement("span");
      chip.textContent = ext;
      return chip;
    }));
    this.emptyCard.append(this.cardTitle, this.cardText, this.cardMeta);
    this.emptyCard.classList.add("on");

    this.resume = el("div");
    this.resume.id = "resume";
    const big = document.createElement("div");
    big.className = "big";
    big.textContent = "Click to look around";
    this.resumeKeys = document.createElement("div");
    this.resumeKeys.className = "keys";
    this.refreshResume();
    this.resume.append(big, this.resumeKeys);

    this.hints = el("div");
    this.hints.id = "hints";
    this.refreshHints();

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
      this.modePill,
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

  /** Update the mode pill + the hints strip for the app mode. */
  setAppMode(mode: AppMode, onToggle?: () => void): void {
    if (onToggle) this.onModeToggle = onToggle;
    const changed = this.appMode !== mode;
    this.appMode = mode;
    this.modeName.textContent = mode;
    this.modePill.classList.toggle("edit", mode === "edit");
    if (changed) {
      this.refreshHints();
      this.refreshResume();
    }
  }

  /**
   * The resume card's key line per mode — view mode omits P (it's gated);
   * edit mode advertises the full map.
   */
  private refreshResume(): void {
    this.resumeKeys.textContent =
      this.appMode === "edit"
        ? "WASD move · P walk/fly · Q/E up/down · Ctrl crouch · Space jump · Esc release"
        : "WASD move · mouse look · Ctrl crouch · Space jump · 0–9 views · Esc release";
  }

  /**
   * A splat accepted in view mode that is holding for its config (view mode
   * renders nothing without one). `null` clears the state.
   */
  setSplatPending(file: File | null): void {
    this.cardPendingFile = file;
    this.refreshCard();
  }

  private refreshCard(): void {
    if (this.hasFile) {
      this.emptyCard.classList.remove("on");
      return;
    }
    this.emptyCard.classList.add("on");
    if (this.cardPendingFile) {
      const name = this.cardPendingFile.name;
      const base = name.replace(/\.[^.]+$/, "") || name;
      this.cardTitle.textContent = name;
      this.cardText.textContent =
        `config required — drop ${base}.gs.json to start this scene ` +
        "(or switch to EDIT to configure it from scratch)";
      this.cardMeta.replaceChildren(
        ...[ ".gs.json" ].map((ext) => {
          const chip = document.createElement("span");
          chip.textContent = ext;
          return chip;
        }),
      );
    } else {
      this.cardTitle.textContent = "gs-viewer";
      this.cardText.textContent = "Drop a gaussian splat file to start";
      this.cardMeta.replaceChildren(
        ...SPLAT_EXTENSIONS.map((ext) => {
          const chip = document.createElement("span");
          chip.textContent = ext;
          return chip;
        }),
      );
    }
  }

  /** Redraw the hints strip for (app mode, box editor, hidden) state. */
  private refreshHints(): void {
    if (this.hintsHidden) {
      this.hints.classList.remove("on");
      return;
    }
    const html = this.editorActive
      ? HINTS_BOX_EDITOR
      : this.appMode === "edit"
        ? HINTS_EDIT
        : HINTS_VIEW;
    if (this.hints.innerHTML !== html) this.hints.innerHTML = html;
    this.hints.classList.add("on");
  }

  setFile(status: LoadedFileStatus | null): void {
    this.hasFile = status !== null;
    if (!status) this.cardPendingFile = null;
    this.status.classList.toggle("on", status !== null);
    this.refreshCard();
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
      // No resume card in box-editor editing — the free cursor *is* the editor.
      this.resume.classList.toggle("on", this.hasFile && !this.editorActive);
    } else {
      this.resume.classList.remove("on");
    }
  }

  setMode(mode: MoveMode | "edit"): void {
    this.statusMode.textContent = mode.toUpperCase();
  }

  /** Swap the hints strip for the editor's gesture map (box editor on/off). */
  setEditMode(on: boolean): void {
    if (this.editorActive === on) return;
    this.editorActive = on;
    this.refreshHints();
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

  /** H hides the hints strip for the rest of the session. */
  hideHints(): void {
    this.hintsHidden = true;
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
