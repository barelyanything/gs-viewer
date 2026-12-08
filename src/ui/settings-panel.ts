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

export type CalibrationUi =
  | { kind: "idle" }
  | { kind: "picking"; step: number }
  | { kind: "result"; sceneDistance: number; guessMeters: number };

/**
 * The Model tab's view of the transform (per-scene, not part of AppSettings):
 * rotation in *degrees*, everything else in scene units.
 */
export interface ModelTransformUi {
  offset: [number, number, number];
  pivot: [number, number, number];
  rot: { x: number; y: number; z: number };
  scale: number;
}

/** A vec3 patch; `undefined` axes are left unchanged. */
export type Vec3Patch = [number | undefined, number | undefined, number | undefined];

export interface ModelPatch {
  offset?: Vec3Patch;
  pivot?: Vec3Patch;
  /** Degrees. */
  rot?: { x?: number; y?: number; z?: number };
  scale?: number;
}

export interface SettingsPanelEvents {
  onCamera: (patch: Partial<CameraSettings>) => void;
  onWorld: (patch: Partial<WorldSettings>) => void;
  onBoxes: (patch: Partial<BoxSettings>) => void;
  /** Spawns a 50 cm cube on the ground in front of the player. */
  onAddBox: () => void;
  /** Toggle the box editor (same as Tab). */
  onToggleEdit?: () => void;
  /** Select/deselect the box under the cursor. */
  onSelectBox: () => void;
  /** Resize/rotate/delete the selected box. */
  onBoxAction: (action: "wider" | "narrower" | "taller" | "shorter" | "rotate" | "delete" | "toggle-kind") => void;
  /** Removes all boxes. */
  onClearBoxes: () => void;
  /** Starts the two-point measure flow (main begins the measure tool). */
  onCalibrate: () => void;
  onCalibrationApply: (realMeters: number) => void;
  onCalibrationCancel: () => void;
  /** Fired when the panel is opened (main uses it to release pointer lock). */
  onOpen?: () => void;
  /** Model transform field commit (Model tab). */
  onModel: (patch: ModelPatch) => void;
  /** Toggle the click-to-place-pivot mode (Model tab). */
  onModelPivotPick: () => void;
  onModelCenterPivot: () => void;
  onModelReset: () => void;
  /** Re-fit the camera to the (robust) model content. */
  onModelFrame: () => void;
  /** Align the model's lowest content point with the ground plane (y=0). */
  onModelAlignGround: () => void;
}

function formatNum(v: number): string {
  return String(parseFloat(v.toPrecision(6)));
}

/**
 * Collapsible top-right settings panel with Camera and World tabs.
 *
 * Fields commit on blur/Enter (the range input commits live); each commit
 * emits a patch to the app, which applies it, persists it, and calls
 * `sync()` back with the normalized values. The measure/calibration
 * sub-UI is driven from outside via `setCalibration()`.
 */
export class SettingsPanel {
  open = false;

  private readonly events: SettingsPanelEvents;
  private readonly panel: HTMLElement;
  private readonly bodyCamera: HTMLElement;
  private readonly bodyWorld: HTMLElement;
  private readonly bodyModel: HTMLElement;
  private readonly bodyBoxes: HTMLElement;
  /** Views tab body — filled by the presets panel via `attachViewsBody`. */
  private readonly bodyViews: HTMLElement;
  /** Whether the click-to-place-pivot mode is armed (button state). */
  private modelPicking = false;
  // Assigned inside build helpers called from the constructor.
  private calib!: HTMLElement;
  private calibStatus!: HTMLElement;
  private calibResult!: HTMLElement;
  private calibInput!: HTMLInputElement;
  private lensInput!: HTMLInputElement;
  private fovInput!: HTMLInputElement;
  private eyeInput!: HTMLInputElement;
  private crouchInput!: HTMLInputElement;
  private walkInput!: HTMLInputElement;
  private sprintInput!: HTMLInputElement;
  private jumpInput!: HTMLInputElement;
  private sensInput!: HTMLInputElement;
  private sensValue!: HTMLElement;
  private scaleInput!: HTMLInputElement;
  private renderScaleInput!: HTMLInputElement;
  private flipInput!: HTMLInputElement;
  private ghostInput!: HTMLInputElement;
  private boxCount!: HTMLElement;
  private gridInput!: HTMLInputElement;
  private markerInput!: HTMLInputElement;
  private modelOffsetInputs!: HTMLInputElement[];
  private modelPivotInputs!: HTMLInputElement[];
  private modelRotInputs!: HTMLInputElement[];
  private modelScaleInput!: HTMLInputElement;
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

    const gear = el("button", "gear");
    gear.id = "gear";
    gear.textContent = "⚙";
    gear.setAttribute("aria-label", "Settings");
    gear.addEventListener("click", () => this.setOpen(!this.open));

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
    const tabWorld = el("button", "tab");
    tabWorld.textContent = "World";
    const tabModel = el("button", "tab");
    tabModel.textContent = "Model";
    const tabBoxes = el("button", "tab");
    tabBoxes.textContent = "Boxes";
    const tabViews = el("button", "tab");
    tabViews.textContent = "Views";
    tabCamera.addEventListener("click", () => this.switchTab("camera"));
    tabWorld.addEventListener("click", () => this.switchTab("world"));
    tabModel.addEventListener("click", () => this.switchTab("model"));
    tabBoxes.addEventListener("click", () => this.switchTab("boxes"));
    tabViews.addEventListener("click", () => this.switchTab("views"));
    tabs.append(tabCamera, tabWorld, tabModel, tabBoxes, tabViews);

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

    this.bodyWorld = el("div", "body");
    this.bodyWorld.append(
      this.scaleField(),
      this.calibration(),
      this.flipField(),
      this.renderScaleField(),
    );

    this.bodyModel = el("div", "body");
    this.bodyModel.append(
      this.modelButtons(),
      this.vec3Field("Pivot", "u", (inputs) => {
        this.modelPivotInputs = inputs;
      }, (v) => this.events.onModel({ pivot: v })),
      this.vec3Field("Position", "u", (inputs) => {
        this.modelOffsetInputs = inputs;
      }, (v) => this.events.onModel({ offset: v })),
      this.vec3Field("Rotation", "°", (inputs) => {
        this.modelRotInputs = inputs;
      }, (v) =>
        this.events.onModel({
          rot: {
            x: v[0],
            y: v[1],
            z: v[2],
          },
        }),
      ),
      this.fieldShell(
        "Scale", "×", 0.01, 1000, "any",
        (input) => {
          this.modelScaleInput = input;
        },
        (v) => this.events.onModel({ scale: v }),
        "Uniform multiplier about the pivot.",
      ),
      this.markerField(),
      this.gridField(),
    );

    this.bodyBoxes = el("div", "body");
    this.bodyBoxes.append(
      this.ghostField(),
      this.boxButtons(),
    );

    this.bodyViews = el("div", "body");

    this.panel.append(
      head,
      tabs,
      this.bodyCamera,
      this.bodyWorld,
      this.bodyModel,
      this.bodyBoxes,
      this.bodyViews,
    );
    root.append(gear, this.panel);

    window.addEventListener("keydown", this.onKey);
    this.sync(initial);
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    this.panel.classList.toggle("on", open);
    if (open) this.events.onOpen?.();
  }

  switchTab(tab: "camera" | "world" | "model" | "boxes" | "views"): void {
    this.bodyCamera.classList.toggle("on", tab === "camera");
    this.bodyWorld.classList.toggle("on", tab === "world");
    this.bodyModel.classList.toggle("on", tab === "model");
    this.bodyBoxes.classList.toggle("on", tab === "boxes");
    this.bodyViews.classList.toggle("on", tab === "views");
    for (const button of this.panel.querySelectorAll<HTMLButtonElement>(".tab")) {
      const name =
        tab === "camera"
          ? "Avatar"
          : tab === "world"
            ? "World"
            : tab === "model"
              ? "Model"
              : tab === "boxes"
                ? "Boxes"
                : "Views";
      button.classList.toggle("on", button.textContent === name);
    }
  }

  /** The presets panel renders into this slot (the Views tab). */
  attachViewsBody(host: HTMLElement): void {
    this.bodyViews.append(host);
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
    this.scaleInput.value = formatNum(world.scale);
    this.renderScaleInput.value = world.renderScale.toFixed(2);
    this.flipInput.checked = world.flip;
    this.gridInput.checked = world.showGrid;
    this.markerInput.checked = world.showPivotMarker;
    this.ghostInput.checked = boxes.showGhosts;
    this.boxCount.textContent = String(boxCount);
  }

  /** Repopulate the Model tab (it is per-scene, not part of AppSettings). */
  syncModel(t: ModelTransformUi, picking: boolean): void {
    this.modelOffsetInputs.forEach((input, i) => {
      input.value = formatNum(t.offset[i]);
    });
    this.modelPivotInputs.forEach((input, i) => {
      input.value = formatNum(t.pivot[i]);
    });
    const rotKeys: ("x" | "y" | "z")[] = ["x", "y", "z"];
    this.modelRotInputs.forEach((input, i) => {
      input.value = formatNum(t.rot[rotKeys[i]]);
    });
    this.modelScaleInput.value = formatNum(t.scale);
    this.setModelPicking(picking);
  }

  /** Update the place-pivot button's armed state. */
  setModelPicking(picking: boolean): void {
    if (this.modelPicking === picking) return;
    this.modelPicking = picking;
    this.modelPickButton.classList.toggle("on", picking);
    this.modelPickButton.textContent = picking ? "Click the viewport to place pivot…" : "Place pivot by clicking";
  }

  /** Update the box count badge (boxes are not part of AppSettings). */
  setBoxCount(count: number): void {
    this.boxCount.textContent = String(count);
  }

  /** Drive the calibration sub-UI (from the measure tool's state). */
  setCalibration(ui: CalibrationUi): void {
    if (ui.kind === "idle") {
      this.calib.classList.remove("on");
      this.calibStatus.textContent = "";
      this.calibResult.classList.remove("on");
      return;
    }
    this.calib.classList.add("on");
    if (ui.kind === "picking") {
      this.calibStatus.textContent =
        ui.step === 1
          ? "Click the first point on the scene…"
          : "Click the second point… (Esc cancels)";
      this.calibResult.classList.remove("on");
    } else {
      this.calibStatus.textContent = `measured ${ui.sceneDistance.toFixed(
        2,
      )} scene units apart`;
      this.calibResult.classList.add("on");
      this.calibInput.value = formatNum(ui.guessMeters);
      this.calibInput.focus();
      this.calibInput.select();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener("keydown", this.onKey);
    this.panel.remove();
    const gear = document.getElementById("gear");
    gear?.remove();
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
    reset.title = "Back to the as-loaded orientation";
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
      "The marker is the pivot; rotation and scale act about it. " +
      "Click the viewport to move it. Saved in the scene config, per model.";
    const wrap = el("div", "boxtools");
    wrap.append(row, note);
    return wrap;
  }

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

  private scaleField(): HTMLElement {
    return this.fieldShell(
      "World scale", "m/unit", 0.0001, 10000, "any",
      (input) => {
        this.scaleInput = input;
      },
      (v) => this.events.onWorld({ scale: v }),
      "Meters per scene unit — the splat is never rescaled.",
    );
  }

  private renderScaleField(): HTMLElement {
    return this.fieldShell(
      "Render scale", "×", 0.25, 2, 0.25,
      (input) => {
        this.renderScaleInput = input;
      },
      (v) => this.events.onWorld({ renderScale: v }),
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

  private flipField(): HTMLElement {
    const row = el("div", "check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      this.events.onWorld({ flip: input.checked });
    });
    this.flipInput = input;
    const text = document.createElement("label");
    text.textContent = "Flip scene (3DGS exports are −Y up)";
    row.append(input, text);
    return row;
  }

  private ghostField(): HTMLElement {
    const row = el("div", "check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      this.events.onBoxes({ showGhosts: input.checked });
    });
    this.ghostInput = input;
    const text = document.createElement("label");
    text.textContent = "Show collider ghosts in normal view";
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

    const row2 = el("div", "btnrow");
    const select = el("button", "btn ghost");
    select.textContent = "Select";
    select.title = "Select the box under the cursor (or deselect) — same as F";
    select.addEventListener("click", () => this.events.onSelectBox());
    const rotate = el("button", "btn ghost");
    rotate.textContent = "Rotate";
    rotate.title = "Rotate the selected box by 15°";
    rotate.addEventListener("click", () => this.events.onBoxAction("rotate"));
    const toggle = el("button", "btn ghost");
    toggle.textContent = "Wall ↔ floor";
    toggle.title = "Toggle the selected box between wall and floor";
    toggle.addEventListener("click", () => this.events.onBoxAction("toggle-kind"));
    row2.append(select, rotate, toggle);

    const row3 = el("div", "btnrow");
    const wider = el("button", "btn ghost");
    wider.textContent = "Wider";
    wider.addEventListener("click", () => this.events.onBoxAction("wider"));
    const narrower = el("button", "btn ghost");
    narrower.textContent = "Narrower";
    narrower.addEventListener("click", () => this.events.onBoxAction("narrower"));
    const taller = el("button", "btn ghost");
    taller.textContent = "Taller";
    taller.addEventListener("click", () => this.events.onBoxAction("taller"));
    const shorter = el("button", "btn ghost");
    shorter.textContent = "Shorter";
    shorter.addEventListener("click", () => this.events.onBoxAction("shorter"));
    row3.append(wider, narrower, taller, shorter);

    const row4 = el("div", "btnrow");
    const del = el("button", "btn ghost");
    del.textContent = "Delete";
    del.addEventListener("click", () => this.events.onBoxAction("delete"));
    const clear = el("button", "btn ghost");
    clear.textContent = "Clear all";
    clear.addEventListener("click", () => this.events.onClearBoxes());
    row4.append(del, clear);

    const note = el("div", "hint");
    note.textContent =
      "Keyboard in walk mode: B insert · F select/interact · I/O height · K/L width · ,/. rotate · Del delete.";
    this.boxCount = el("span", "boxcount");
    wrap.append(row1, row2, row3, row4, note, this.boxCount);
    return wrap;
  }

  private calibration(): HTMLElement {
    const box = el("div", "calib");
    this.calib = box;

    const button = el("button", "btn");
    button.textContent = "Calibrate scale (measure a known distance)";
    button.addEventListener("click", () => this.events.onCalibrate());

    this.calibStatus = el("div", "calib-status");
    box.append(button, this.calibStatus);

    this.calibResult = el("div", "calib-result");
    const text = document.createElement("span");
    text.textContent = "that distance is";
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0.01";
    input.step = "0.1";
    input.value = "1";
    this.calibInput = input;
    const unit = el("span", "unit");
    unit.textContent = "m";
    const apply = el("button", "btn");
    apply.textContent = "Apply";
    const cancel = el("button", "btn ghost");
    cancel.textContent = "Cancel";
    const doApply = (): void => {
      const v = parseFloat(this.calibInput.value);
      if (!Number.isNaN(v) && v > 0) {
        this.events.onCalibrationApply(v);
        this.setCalibration({ kind: "idle" });
      }
    };
    apply.addEventListener("click", doApply);
    this.calibInput.addEventListener("keydown", (e) => {
      if (e.code === "Enter") doApply();
    });
    cancel.addEventListener("click", () => {
      this.events.onCalibrationCancel();
      this.setCalibration({ kind: "idle" });
    });
    this.calibResult.append(text, this.calibInput, unit, apply, cancel);
    box.append(this.calibResult);

    return box;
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
