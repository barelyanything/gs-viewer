import { hFovFromLens, lensFromHFov } from "../viewer/camera";
import type {
  AppSettings,
  BoxSettings,
  CameraSettings,
  WorldSettings,
} from "../viewer/app-settings";

/** Baseline mouse sensitivity at 100% (radians per pixel); the slider is a % of this. */
const SENS_BASE = 0.0022;
const LENS_PRESETS_MM = [14, 16, 20, 24, 28, 35, 50, 85];

/**
 * The Model tab's view of the pivot (per-scene, not part of AppSettings):
 * in meters — the config's unit — with the app converting to scene units.
 * (Rotation/scale are not exposed here; they live in the config file.)
 */
export interface ModelUi {
  pivot: [number, number, number];
}

/** A vec3 patch; `undefined` axes are left unchanged. */
export type Vec3Patch = [number | undefined, number | undefined, number | undefined];

export interface ModelPatch {
  /** Pivot in meters. */
  pivot?: Vec3Patch;
}

export interface SettingsPanelEvents {
  onCamera: (patch: Partial<CameraSettings>) => void;
  onWorld: (patch: Partial<WorldSettings>) => void;
  onBoxes: (patch: Partial<BoxSettings>) => void;
  /** Spawns a 50 cm cube on the ground at the crosshair. */
  onAddBox: () => void;
  /** Toggle the box editor (same as Tab). */
  onToggleEdit?: () => void;
  /** Fired when the panel is opened (main uses it to release pointer lock). */
  onOpen?: () => void;
  /** Replay the on-load materialization animation. */
  onReplayReveal?: () => void;
  /** Model-tab field commit (pivot, meters). */
  onModel: (patch: ModelPatch) => void;
  /** Toggle the click-to-place-pivot mode (Model tab). */
  onModelPivotPick: () => void;
  onModelCenterPivot: () => void;
  onModelAlignGround: () => void;
  onModelFrame: () => void;
  onModelReset: () => void;
}

function formatNum(v: number): string {
  return String(parseFloat(v.toPrecision(6)));
}

/**
 * Collapsible top-right settings panel — Avatar / View / Preset tabs.
 *
 * Fields commit on blur/Enter (the range input commits live); each commit
 * emits a patch to the app, which applies it, persists it, and calls
 * `sync()` back with the normalized values.
 */
export class SettingsPanel {
  open = false;

  private readonly events: SettingsPanelEvents;
  private readonly gear: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly bodyCamera: HTMLElement;
  private readonly bodyView: HTMLElement;
  private readonly bodyModel: HTMLElement;
  private readonly bodyPreset: HTMLElement;
  /** Whether the click-to-place-pivot mode is armed (button state). */
  private modelPicking = false;
  // Assigned inside build helpers called from the constructor.
  private lensInput!: HTMLInputElement;
  private fovInput!: HTMLInputElement;
  private eyeInput!: HTMLInputElement;
  private crouchInput!: HTMLInputElement;
  private walkInput!: HTMLInputElement;
  private sprintInput!: HTMLInputElement;
  private jumpInput!: HTMLInputElement;
  private sensInput!: HTMLInputElement;
  private sensValue!: HTMLElement;
  private ghostInput!: HTMLInputElement;
  private boxCount!: HTMLElement;
  private gridInput!: HTMLInputElement;
  private markerInput!: HTMLInputElement;
  private flipInput!: HTMLInputElement;
  private modelPivotInputs!: HTMLInputElement[];
  private modelPickButton!: HTMLElement;
  private readonly presetButtons: { mm: number; el: HTMLElement }[] = [];
  private disposed = false;

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.code !== "Escape" || !this.open) return;
    if (document.pointerLockElement) return; // Esc exits the lock first
    this.setOpen(false);
  };

  constructor(root: HTMLElement, initial: AppSettings, events: SettingsPanelEvents) {
    this.events = events;

    this.gear = el("button", "gear");
    this.gear.id = "gear";
    this.gear.textContent = "⚙";
    this.gear.setAttribute("aria-label", "Settings");
    this.gear.addEventListener("click", () => this.setOpen(!this.open));

    this.panel = el("div", "settings");
    this.panel.id = "settings";

    const head = el("div", "head");
    const title = document.createElement("span");
    title.textContent = "Settings";
    const close = el("button", "close");
    close.textContent = "×";
    close.setAttribute("aria-label", "Close settings");
    close.addEventListener("click", () => this.setOpen(false));
    head.append(title, close);

    const tabs = el("div", "tabs");
    const tabCamera = el("button", "tab on");
    tabCamera.textContent = "Avatar";
    const tabView = el("button", "tab");
    tabView.textContent = "View";
    const tabModel = el("button", "tab");
    tabModel.textContent = "Model";
    const tabPreset = el("button", "tab");
    tabPreset.textContent = "Preset";
    tabCamera.addEventListener("click", () => this.switchTab("camera"));
    tabView.addEventListener("click", () => this.switchTab("view"));
    tabModel.addEventListener("click", () => this.switchTab("model"));
    tabPreset.addEventListener("click", () => this.switchTab("preset"));
    tabs.append(tabCamera, tabView, tabModel, tabPreset);

    this.bodyCamera = el("div", "body on");
    this.bodyCamera.append(
      this.sectionLabel("Camera"),
      this.fovPair(),
      this.lensPresets(),
      this.sensitivity(),
      this.sectionLabel("Body"),
      this.twoUp(
        this.eyedField(),
        this.crouchField(),
      ),
      this.twoUp(
        this.walkField(),
        this.sprintField(),
      ),
      this.jumpField(),
    );

    this.bodyView = el("div", "body");
    this.bodyView.append(
      this.sectionLabel("Visibility"),
      this.markerField(),
      this.gridField(),
      this.ghostField(),
      this.sectionLabel("Orientation"),
      this.flipField(),
      this.sectionLabel("Boxes"),
      this.boxButtons(),
      this.sectionLabel("Reveal"),
      this.revealButton(),
    );

    this.bodyModel = el("div", "body");
    this.bodyModel.append(
      this.sectionLabel("Model"),
      this.modelButtons(),
      this.vec3Field(
        "Pivot",
        "m",
        (inputs) => {
          this.modelPivotInputs = inputs;
        },
        (v) => this.events.onModel({ pivot: v }),
        "Rotation and scale act about the pivot. Rotation/scale themselves live in the config file.",
      ),
    );

    this.bodyPreset = el("div", "body");

    this.panel.append(
      head,
      tabs,
      this.bodyCamera,
      this.bodyView,
      this.bodyModel,
      this.bodyPreset,
    );
    root.append(this.gear, this.panel);

    window.addEventListener("keydown", this.onKey);
    this.sync(initial);
  }

  /**
   * Show/hide the whole panel + gear. View mode hides it (all of this is
   * configuration); edit mode shows it. The open state is preserved.
   */
  setVisible(visible: boolean): void {
    this.gear.style.display = visible ? "" : "none";
    this.panel.style.display = visible ? "" : "none";
    if (!visible) this.open = false;
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    this.panel.classList.toggle("on", open);
    if (open) this.events.onOpen?.();
  }

  switchTab(tab: "camera" | "view" | "model" | "preset"): void {
    this.bodyCamera.classList.toggle("on", tab === "camera");
    this.bodyView.classList.toggle("on", tab === "view");
    this.bodyModel.classList.toggle("on", tab === "model");
    this.bodyPreset.classList.toggle("on", tab === "preset");
    for (const button of this.panel.querySelectorAll<HTMLButtonElement>(".tab")) {
      const name =
        tab === "camera"
          ? "Avatar"
          : tab === "view"
            ? "View"
            : tab === "model"
              ? "Model"
              : "Preset";
      button.classList.toggle("on", button.textContent === name);
    }
  }

  /** The presets panel renders into this slot (the Preset tab). */
  attachViewsBody(host: HTMLElement): void {
    this.bodyPreset.append(host);
  }

  /** Repopulate every field from settings (after an apply/normalize round-trip). */
  sync(settings: AppSettings, boxCount = 0): void {
    const { camera, world, boxes } = settings;
    this.lensInput.value = camera.lensMm.toFixed(1);
    this.fovInput.value = hFovFromLens(camera.lensMm).toFixed(1);
    for (const { mm, el: button } of this.presetButtons) {
      button.classList.toggle("on", Math.abs(mm - camera.lensMm) < 0.51);
    }
    this.eyeInput.value = camera.eyeHeightM.toFixed(2);
    this.crouchInput.value = camera.crouchHeightM.toFixed(2);
    this.walkInput.value = camera.walkSpeedMps.toFixed(2);
    this.sprintInput.value = camera.sprintMultiplier.toFixed(2);
    this.jumpInput.value = camera.jumpHeightM.toFixed(2);
    const pct = Math.round((camera.mouseSensitivity / SENS_BASE) * 100);
    this.sensInput.value = String(pct);
    this.sensValue.textContent = `${pct}%`;
    this.gridInput.checked = world.showGrid;
    this.markerInput.checked = world.showPivotMarker;
    this.flipInput.checked = world.flip;
    this.ghostInput.checked = boxes.showBoxes;
    this.boxCount.textContent = String(boxCount);
  }

  /** Repopulate the Model tab (it is per-scene, not part of AppSettings). */
  syncModel(ui: ModelUi, picking: boolean): void {
    this.modelPivotInputs.forEach((input, i) => {
      input.value = formatNum(ui.pivot[i]);
    });
    this.setModelPicking(picking);
  }

  /** Update the place-pivot button's armed state. */
  setModelPicking(picking: boolean): void {
    if (this.modelPicking === picking) return;
    this.modelPicking = picking;
    this.modelPickButton.classList.toggle("on", picking);
    this.modelPickButton.textContent = picking
      ? "Click the viewport to place pivot…"
      : "Place pivot by clicking";
  }

  /** Update the box count badge (boxes are not part of AppSettings). */
  setBoxCount(count: number): void {
    this.boxCount.textContent = String(count);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener("keydown", this.onKey);
    this.panel.remove();
    this.gear.remove();
  }

  // ------------------------------------------------------------- sub-widgets

  /** Lens (mm) + horizontal FOV (°) as one synced pair. */
  private fovPair(): HTMLElement {
    const row = el("div", "grid");

    const lensWrap = el("div", "field");
    lensWrap.append(
      label("Lens (full-frame)"),
      inputWrap(
        (input) => {
          this.lensInput = input;
          input.min = "2";
          input.max = "400";
          input.step = "1";
          input.addEventListener("change", () => {
            const v = parseFloat(input.value);
            if (!Number.isNaN(v)) this.events.onCamera({ lensMm: v });
          });
        },
        "mm",
      ),
    );

    const fovWrap = el("div", "field");
    fovWrap.append(
      label("Field of view (H)"),
      inputWrap(
        (input) => {
          this.fovInput = input;
          input.min = "10";
          input.max = "120";
          input.step = "0.1";
          input.addEventListener("change", () => {
            const v = parseFloat(input.value);
            if (!Number.isNaN(v)) {
              this.events.onCamera({ lensMm: lensFromHFov(v) });
            }
          });
        },
        "°",
      ),
    );

    row.append(lensWrap, fovWrap);
    return row;
  }

  private lensPresets(): HTMLElement {
    const row = el("div", "presets");
    for (const mm of LENS_PRESETS_MM) {
      const button = el("button", "preset");
      button.textContent = String(mm);
      button.addEventListener("click", () => {
        this.events.onCamera({ lensMm: mm });
      });
      this.presetButtons.push({ mm, el: button });
      row.append(button);
    }
    return row;
  }

  /** A small section heading inside a body. */
  private sectionLabel(text: string): HTMLElement {
    const el = document.createElement("div");
    el.className = "section-label";
    el.textContent = text;
    return el;
  }

  private twoUp(a: HTMLElement, b: HTMLElement): HTMLElement {
    const row = el("div", "grid");
    row.append(a, b);
    return row;
  }

  private fieldShell(
    text: string,
    unit: string,
    min: number,
    max: number,
    step: number | "any",
    assign: (input: HTMLInputElement) => void,
    onCommit: (v: number) => void,
    hint?: string,
  ): HTMLElement {
    const wrap = el("div", "field");
    wrap.append(label(text));
    wrap.append(
      inputWrap(
        (input) => {
          assign(input);
          input.min = String(min);
          input.max = String(max);
          input.step = String(step);
          input.addEventListener("change", () => {
            const v = parseFloat(input.value);
            if (!Number.isNaN(v)) onCommit(v);
          });
        },
        unit,
      ),
    );
    if (hint) {
      const note = el("div", "hint");
      note.textContent = hint;
      wrap.append(note);
    }
    return wrap;
  }

  /**
   * A field with three number inputs in a row (X/Y/Z). Each commit reports
   * the parsed values; cleared fields come back as `undefined` and are left
   * unchanged by the app.
   */
  private eyedField(): HTMLElement {
    return this.fieldShell(
      "Eye height", "m", 0.4, 2.5, 0.05,
      (input) => {
        this.eyeInput = input;
      },
      (v) => this.events.onCamera({ eyeHeightM: v }),
    );
  }

  private crouchField(): HTMLElement {
    return this.fieldShell(
      "Crouch height", "m", 0.3, 2, 0.05,
      (input) => {
        this.crouchInput = input;
      },
      (v) => this.events.onCamera({ crouchHeightM: v }),
    );
  }

  private walkField(): HTMLElement {
    return this.fieldShell(
      "Walk speed", "m/s", 0.5, 8, 0.1,
      (input) => {
        this.walkInput = input;
      },
      (v) => this.events.onCamera({ walkSpeedMps: v }),
    );
  }

  private sprintField(): HTMLElement {
    return this.fieldShell(
      "Sprint", "×", 1, 5, 0.1,
      (input) => {
        this.sprintInput = input;
      },
      (v) => this.events.onCamera({ sprintMultiplier: v }),
    );
  }

  private jumpField(): HTMLElement {
    return this.fieldShell(
      "Jump height", "m", 0, 2, 0.05,
      (input) => {
        this.jumpInput = input;
      },
      (v) => this.events.onCamera({ jumpHeightM: v }),
    );
  }

  private sensitivity(): HTMLElement {
    const row = el("div", "sens");
    row.append(label("Look sensitivity"));
    const input = document.createElement("input");
    input.type = "range";
    input.min = "20";
    input.max = "300";
    input.step = "5";
    this.sensValue = el("span", "val");
    input.addEventListener("input", () => {
      const pct = parseFloat(input.value) || 0;
      this.sensValue.textContent = `${Math.round(pct)}%`;
      this.events.onCamera({ mouseSensitivity: (pct / 100) * SENS_BASE });
    });
    this.sensInput = input;
    row.append(input, this.sensValue);
    return row;
  }

  /** "Show ground grid" checkbox (Model tab). */
  private gridField(): HTMLElement {
    const row = el("div", "check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      this.events.onWorld({ showGrid: input.checked });
    });
    this.gridInput = input;
    const text = document.createElement("label");
    text.textContent = "Show ground grid (fixed at y=0)";
    row.append(input, text);
    return row;
  }

  /** "Show pivot marker" checkbox (Model tab). */
  private markerField(): HTMLElement {
    const row = el("div", "check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      this.events.onWorld({ showPivotMarker: input.checked });
    });
    this.markerInput = input;
    const text = document.createElement("label");
    text.textContent = "Show pivot marker";
    row.append(input, text);
    return row;
  }

  private ghostField(): HTMLElement {
    const row = el("div", "check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      this.events.onBoxes({ showBoxes: input.checked });
    });
    this.ghostInput = input;
    const text = document.createElement("label");
    text.textContent = "Show collision boxes (through the model)";
    row.append(input, text);
    return row;
  }

  private boxButtons(): HTMLElement {
    const wrap = el("div", "boxtools");

    const row1 = el("div", "btnrow");
    const edit = el("button", "btn ghost");
    edit.textContent = "Edit boxes (Tab)";
    edit.addEventListener("click", () => this.events.onToggleEdit?.());
    const add = el("button", "btn");
    add.textContent = "Add box";
    add.title = "Spawn a 50 cm cube on the ground in front of you";
    add.addEventListener("click", () => this.events.onAddBox());
    row1.append(edit, add);

    const note = el("div", "hint");
    note.textContent =
      "Keyboard (walk/fly): B insert · F pick up/drop · H/J thickness · I/O height · K/L width · ,/. rotate · Del delete · Tab free-cursor edit.";
    this.boxCount = el("span", "boxcount");
    wrap.append(row1, note, this.boxCount);
    return wrap;
  }

  private revealButton(): HTMLElement {
    const wrap = el("div", "boxtools");
    const row = el("div", "btnrow");
    const btn = el("button", "btn");
    btn.textContent = "Replay reveal";
    btn.title = "Replay the on-load materialization animation";
    btn.addEventListener("click", () => this.events.onReplayReveal?.());
    row.append(btn);
    wrap.append(row);
    return wrap;
  }

  /**
   * A field with three number inputs in a row (X/Y/Z). Each commit reports
   * the parsed values; cleared fields come back as `undefined` and are left
   * unchanged by the app.
   */
  private vec3Field(
    text: string,
    unit: string | null,
    assign: (inputs: HTMLInputElement[]) => void,
    onCommit: (v: Vec3Patch) => void,
    hint?: string,
  ): HTMLElement {
    const wrap = el("div", "field");
    wrap.append(label(text));
    const row = el("div", "v3");
    const inputs: HTMLInputElement[] = [];
    for (let i = 0; i < 3; i++) {
      const input = document.createElement("input");
      input.type = "number";
      input.step = "any";
      input.addEventListener("change", () => {
        const values: Vec3Patch = inputs.map((inp) => {
          const v = parseFloat(inp.value);
          return Number.isNaN(v) ? undefined : v;
        }) as Vec3Patch;
        onCommit(values);
      });
      inputs.push(input);
      row.append(input);
    }
    if (unit) {
      const u = el("span", "unit");
      u.textContent = unit;
      row.append(u);
    }
    assign(inputs);
    wrap.append(row);
    if (hint) {
      const note = el("div", "hint");
      note.textContent = hint;
      wrap.append(note);
    }
    return wrap;
  }

  /** Model-tab action buttons (pivot placement + placement presets). */
  private modelButtons(): HTMLElement {
    const row = el("div", "btnrow");

    const pick = el("button", "btn");
    pick.textContent = "Place pivot by clicking";
    pick.addEventListener("click", () => this.events.onModelPivotPick());
    this.modelPickButton = pick;

    const center = el("button", "btn ghost");
    center.textContent = "Center pivot";
    center.title = "Move the pivot to the model's (robust) content center";
    center.addEventListener("click", () => this.events.onModelCenterPivot());

    const reset = el("button", "btn ghost");
    reset.textContent = "Reset";
    reset.title = "Back to the as-loaded orientation (identity transform, centered pivot)";
    reset.addEventListener("click", () => this.events.onModelReset());

    const frame = el("button", "btn ghost");
    frame.textContent = "Frame model";
    frame.title = "Fit the camera to the model content (ignores stray splats)";
    frame.addEventListener("click", () => this.events.onModelFrame());

    const align = el("button", "btn ghost");
    align.textContent = "Align ground";
    align.title = "Shift the model so its lowest content point sits on the ground plane (y=0)";
    align.addEventListener("click", () => this.events.onModelAlignGround());

    row.append(pick, center, reset, frame, align);

    const note = el("div", "hint");
    note.textContent =
      "The marker is the pivot; everything saved in the config is relative to the model. " +
      "Saved in the scene config, per model.";
    const wrap = el("div", "boxtools");
    wrap.append(row, note);
    return wrap;
  }

  /** "Flip model 180°" checkbox (View tab) — for exports that land upside-down. */
  private flipField(): HTMLElement {
    const row = el("div", "check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      this.events.onWorld({ flip: input.checked });
    });
    this.flipInput = input;
    const text = document.createElement("label");
    text.textContent = "Flip model 180° (for upside-down exports)";
    row.append(input, text);
    const note = el("div", "hint");
    note.textContent = "Models render exactly as exported; flip when the ceiling is the floor. Saved in the scene config.";
    const wrap = el("div", "field");
    wrap.append(row, note);
    return wrap;
  }

}

// ------------------------------------------------------------------ helpers

function label(text: string): HTMLElement {
  const node = el("span", "lbl");
  node.textContent = text;
  return node;
}

function inputWrap(
  configure: (input: HTMLInputElement) => void,
  unit: string | null,
): HTMLElement {
  const wrap = el("div", "inwrap");
  const input = document.createElement("input");
  input.type = "number";
  configure(input);
  wrap.append(input);
  if (unit) {
    const u = el("span", "unit");
    u.textContent = unit;
    wrap.append(u);
  }
  return wrap;
}

function el(tag: string, className = ""): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}
