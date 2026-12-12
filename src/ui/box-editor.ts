import * as THREE from "three";
import type { BoxCollider } from "../movement/box";
import type { BoxManager } from "../movement/box";
import type { FpsController } from "../movement/fps-controller";
import type { ViewerScene } from "../viewer/scene";

/**
 * Box editor (Tab). Boxes always stick to the ground: every box is a
 * solid collider whose bottom sits at y=0. The flow is button-driven:
 *
 *   - "Add box" spawns a standardized 50 cm cube on the ground at the cursor.
 *   - Hovering a box highlights it; "Select" toggles it.
 *   - With a selection the camera freezes and the box follows the cursor
 *     along the ground plane (the box never leaves the ground).
 *   - "Wider" / "Deeper" / "Taller" resize the selected box; "Rotate" turns
 *     it; "Delete" removes it; "Wall ↔ floor" toggles the kind.
 *
 * Entering edit mode releases the pointer and lets the mouse aim the camera
 * (no selection); with a selection the camera freezes so the cursor can
 * drive the box.
 */

/** Standard size of a freshly spawned box, meters. */
const SPAWN_SIZE_M = 0.5;
/** Continuous resize rate while a key is held, meters/s. */
const RESIZE_RATE_M_PER_S = 0.35;
/** Single-step resize/rotate used by the panel buttons, meters / degrees. */
const RESIZE_STEP_M = 0.1;
const ROTATE_STEP_DEG = 15;
/** Fallback spawn distance in front of the player, meters. */
const PLACE_AHEAD_M = 2;
/** Min box extent, meters. */
const MIN_SIZE_M = 0.05;

const UP = new THREE.Vector3(0, 1, 0);

export class BoxEditor {
  active = false;
  /**
   * App-level gate: box tooling is an edit-mode feature. When false every
   * box key (B/F/resize/rotate/Tabs/Esc) and mouse pick is inert; the app
   * also calls exit() before switching away, so no half-open state lingers.
   */
  enabled = true;

  onModeChange?: (active: boolean) => void;
  /** Boxes added/removed — the settings panel keeps its count in sync. */
  onBoxesChanged?: () => void;
  /** First placement in a session — app shows a gesture hint toast. */
  onFirstPlace?: () => void;

  private selectedId: number | null = null;
  private hoveredId: number | null = null;
  private placedInSession = false;
  /** Last ground-plane point the selected box was dragged to (delta source). */
  private lastGround: THREE.Vector3 | null = null;
  /** Id of the box carried with the player, or null. */
  private carriedId: number | null = null;
  /** Player-frame offset (x right, z forward) captured at pickup — the box
   *  keeps its distance and angle from the player while carried. */
  private carriedOffset: { x: number; z: number } | null = null;

  private readonly canvas: HTMLCanvasElement;
  private readonly viewer: ViewerScene;
  private readonly controls: FpsController;
  private readonly boxes: BoxManager;
  private readonly metersPerUnit: () => number;

  private readonly keys: Record<string, boolean> = {};

  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly scratchPt = new THREE.Vector3();
  private readonly scratchPlane = new THREE.Plane();

  constructor(
    canvas: HTMLCanvasElement,
    viewer: ViewerScene,
    controls: FpsController,
    boxes: BoxManager,
    metersPerUnit: () => number,
  ) {
    this.canvas = canvas;
    this.viewer = viewer;
    this.controls = controls;
    this.boxes = boxes;
    this.metersPerUnit = metersPerUnit;

    canvas.addEventListener("mousemove", this.onMouseMove);
    canvas.addEventListener("mouseleave", this.onMouseLeave);
    canvas.addEventListener("mousedown", this.onMouseDown);
    canvas.addEventListener("dblclick", this.onDblClick);
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
  }

  dispose(): void {
    this.exit();
    this.canvas.removeEventListener("mousemove", this.onMouseMove);
    this.canvas.removeEventListener("mouseleave", this.onMouseLeave);
    this.canvas.removeEventListener("mousedown", this.onMouseDown);
    this.canvas.removeEventListener("dblclick", this.onDblClick);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
  }

  get selected(): BoxCollider | null {
    return this.selectedId !== null ? this.boxes.get(this.selectedId) : null;
  }

  get hasSelection(): boolean {
    return this.selectedId !== null;
  }

  /** Id of the box carried with the player, or null. */
  get carried(): number | null {
    return this.carriedId;
  }

  toggle(): void {
    if (!this.enabled) return;
    if (this.active) this.exit();
    else this.enter();
  }

  enter(): void {
    if (!this.enabled || this.active) return;
    this.active = true;
    this.placedInSession = false;
    this.select(null);
    this.setHover(null);
    this.boxes.setEditMode(true);
    this.controls.lockEnabled = false;
    this.controls.unlockedLook = true;
    if (document.pointerLockElement) document.exitPointerLock();
    this.canvas.style.cursor = "crosshair";
    this.onModeChange?.(true);
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    this.drop();
    this.select(null);
    this.setHover(null);
    this.controls.unlockedLook = false;
    this.controls.lockEnabled = true;
    this.boxes.setEditMode(false);
    this.canvas.style.cursor = "";
    this.onModeChange?.(false);
  }

  // ---------------------------------------------------------------- state

  select(id: number | null): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.boxes.select(id);
    this.lastGround = null;
    this.controls.unlockedLook = id === null;
    this.canvas.style.cursor = id === null ? "crosshair" : "move";
  }

  /** Select the box under the cursor (idempotent — stays selected if already). */
  selectHovered(): void {
    if (this.hoveredId !== null) this.select(this.hoveredId);
  }

  private setHover(id: number | null): void {
    if (this.hoveredId === id) return;
    this.hoveredId = id;
    this.boxes.setHover(id);
  }

  // ---------------------------------------------------------------- actions

  /** Spawn a standardized 50 cm cube on the ground at the crosshair. */
  addBox(): void {
    if (!this.enabled) return;
    this.drop();
    const u = 1 / this.metersPerUnit();
    const size = SPAWN_SIZE_M * u;
    const pt = this.crosshairGroundPoint();
    const box = this.boxes.add({
      pos: new THREE.Vector3(pt.x, size * 0.5, pt.z),
      size: new THREE.Vector3(size, size, size),
      rotY: 0,
      kind: "wall",
    });
    this.boxes.syncVisual(box);
    this.select(box.id);
    this.onBoxesChanged?.();
    if (!this.placedInSession) {
      this.placedInSession = true;
      this.onFirstPlace?.();
    }
  }

  /** Ground point the crosshair is aimed at (falls back in front of the player). */
  private crosshairGroundPoint(): THREE.Vector3 {
    this.raycaster.setFromCamera(new THREE.Vector2(0, 0), this.viewer.camera);
    const pt = this.raycaster.ray.intersectPlane(this.groundPlane(), this.scratchPt);
    if (pt) return pt;
    const u = 1 / this.metersPerUnit();
    return new THREE.Vector3(
      this.controls.position.x - Math.sin(this.controls.yaw) * PLACE_AHEAD_M * u,
      0,
      this.controls.position.z - Math.cos(this.controls.yaw) * PLACE_AHEAD_M * u,
    );
  }

  /** Grow the selected box along the world X axis (clamped to min size). */
  wider(): void {
    this.resizeAxis(0, RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Shrink the selected box along the world X axis (clamped to min size). */
  narrower(): void {
    this.resizeAxis(0, -RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Grow the selected box along the world Z axis (clamped to min size). */
  deeper(): void {
    this.resizeAxis(2, RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Grow the selected box along the Y axis — it sticks to the ground. */
  taller(): void {
    this.resizeAxis(1, RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Shrink the selected box along the Y axis — it sticks to the ground. */
  shorter(): void {
    this.resizeAxis(1, -RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Rotate the selected box about Y (dir: +1 CCW, -1 CW). The held
   *  ,/. keys rotate steplessly in update() — this is the single-step
   *  fallback for the button. */
  rotate(dir = 1): void {
    const box = this.selected;
    if (!box) return;
    box.rotY += dir * (ROTATE_STEP_DEG * Math.PI) / 180;
    this.boxes.syncVisual(box);
  }

  /** Delete the selected box. */
  deleteSelected(): void {
    const box = this.selected;
    if (!box) return;
    if (this.carriedId === box.id) this.carriedId = null;
    this.select(null);
    this.boxes.remove(box.id);
    this.onBoxesChanged?.();
  }

  /** Toggle the selected box's kind (wall ↔ floor). */
  toggleKind(): void {
    const box = this.selected;
    if (!box) return;
    this.boxes.toggleKind(box.id);
  }

  /**
   * Interact with the box under the crosshair (F):
   *   - edit mode: select/deselect the box under the cursor.
   *   - walk/fly: pick up the box (it rides in front of the player), or drop it.
   */
  interact(): void {
    if (!this.enabled) return;
    if (this.active) {
      this.selectHovered();
      return;
    }
    if (this.carriedId !== null) {
      this.drop();
      return;
    }
    const pick = this.pickAtCrosshair();
    if (!pick) return;
    this.pickUp(pick.box.id);
  }

  /**
   * Pick up the box in the crosshair. The box does NOT jump to a fixed
   * spot — it keeps the distance and angle it has right now (its relative
   * offset in the player's frame), and keeps its orientation.
   */
  private pickUp(id: number): void {
    const box = this.boxes.get(id);
    if (!box) return;
    const yaw = this.controls.yaw;
    const dx = box.pos.x - this.controls.position.x;
    const dz = box.pos.z - this.controls.position.z;
    // World offset → player frame (right / forward)
    const localX = dx * Math.cos(yaw) - dz * Math.sin(yaw);
    const localZ = -dx * Math.sin(yaw) - dz * Math.cos(yaw);
    this.carriedOffset = { x: localX, z: localZ };
    this.carriedId = id;
    this.select(id);
  }

  /** Drop the carried box (it stays where it is). */
  drop(): void {
    this.carriedId = null;
    this.carriedOffset = null;
  }

  /** Raycast the box under the crosshair. */
  private pickAtCrosshair(): { box: BoxCollider; point: THREE.Vector3; normal: THREE.Vector3 } | null {
    this.raycaster.setFromCamera(new THREE.Vector2(0, 0), this.viewer.camera);
    return this.boxes.pick(this.raycaster.ray);
  }

  /** Per-frame update — the carried box keeps its relative offset; the
   *  selected box resizes/rotates steplessly while its keys are held. */
  update(dt: number): void {
    if (!this.enabled) return;
    if (this.selectedId !== null) {
      const box = this.boxes.get(this.selectedId);
      if (box) {
        // Shift speeds up the modification (resize + rotate)
        const fast = this.keys["ShiftLeft"] || this.keys["ShiftRight"];
        const rate = (RESIZE_RATE_M_PER_S * (fast ? 4 : 1)) / this.metersPerUnit(); // scene units/s
        const min = MIN_SIZE_M / this.metersPerUnit();
        let changed = false;
        if (this.keys["KeyH"]) { box.size.z += rate * dt; changed = true; }
        if (this.keys["KeyJ"]) { box.size.z -= rate * dt; changed = true; }
        if (this.keys["KeyK"]) { box.size.x += rate * dt; changed = true; }
        if (this.keys["KeyL"]) { box.size.x -= rate * dt; changed = true; }
        if (this.keys["KeyI"]) { box.size.y += rate * dt; changed = true; }
        if (this.keys["KeyO"]) { box.size.y -= rate * dt; changed = true; }
        if (changed) {
          box.size.x = Math.max(min, box.size.x);
          box.size.y = Math.max(min, box.size.y);
          box.size.z = Math.max(min, box.size.z);
          if (this.keys["KeyI"] || this.keys["KeyO"]) {
            box.pos.y = box.size.y * 0.5; // stays grounded
          }
          this.boxes.syncVisual(box);
        }
        const rotRate = ((75 * Math.PI) / 180) * (fast ? 3 : 1); // 75°/s (faster with Shift)
        if (this.keys["Comma"]) {
          box.rotY -= rotRate * dt;
          this.boxes.syncVisual(box);
        }
        if (this.keys["Period"] || this.keys["KeyR"]) {
          box.rotY += rotRate * dt;
          this.boxes.syncVisual(box);
        }
      }
    }

    if (this.carriedId === null) return;
    const box = this.boxes.get(this.carriedId);
    if (!box) {
      this.carriedId = null;
      this.carriedOffset = null;
      return;
    }
    if (this.carriedOffset === null) {
      // Capture on first update (e.g. if the box was selected before pickup)
      const yaw = this.controls.yaw;
      const dx = box.pos.x - this.controls.position.x;
      const dz = box.pos.z - this.controls.position.z;
      this.carriedOffset = {
        x: dx * Math.cos(yaw) - dz * Math.sin(yaw),
        z: -dx * Math.sin(yaw) - dz * Math.cos(yaw),
      };
    }
    const yaw = this.controls.yaw;
    const ox = this.carriedOffset.x * Math.cos(yaw) - this.carriedOffset.z * Math.sin(yaw);
    const oz = -this.carriedOffset.x * Math.sin(yaw) - this.carriedOffset.z * Math.cos(yaw);
    box.pos.x = this.controls.position.x + ox;
    box.pos.z = this.controls.position.z + oz;
    box.pos.y = box.size.y * 0.5;
    this.boxes.syncVisual(box);
  }

  private resizeAxis(axis: number, delta: number): void {
    const box = this.selected;
    if (!box) return;
    const min = MIN_SIZE_M / this.metersPerUnit();
    box.size.setComponent(axis, Math.max(min, box.size.getComponent(axis) + delta));
    if (axis === 1) {
      box.pos.y = box.size.y * 0.5; // grow/shrink around the base, stays grounded
    }
    this.boxes.syncVisual(box);
  }

  // ---------------------------------------------------------------- events

  private readonly onMouseMove = (e: MouseEvent): void => {
    if (!this.enabled || !this.active) return;
    this.setNdc(e);
    this.raycaster.setFromCamera(this.ndc, this.viewer.camera);

    if (this.selectedId === null) {
      // Hover highlight — camera aims via the controller.
      const pick = this.boxes.pick(this.raycaster.ray);
      this.setHover(pick ? pick.box.id : null);
      return;
    }

    // With a selection the camera is frozen; the box follows the cursor.
    const box = this.boxes.get(this.selectedId);
    if (!box) {
      this.select(null);
      return;
    }
    const pt = this.raycaster.ray.intersectPlane(this.groundPlane(), this.scratchPt);
    if (!pt) return;
    if (this.lastGround) {
      const dx = pt.x - this.lastGround.x;
      const dz = pt.z - this.lastGround.z;
      // Bound the per-event step so a bad event can't teleport the box.
      const len = Math.hypot(dx, dz);
      if (len > 1.5) {
        const k = 1.5 / len;
        box.pos.x += dx * k;
        box.pos.z += dz * k;
      } else {
        box.pos.x += dx;
        box.pos.z += dz;
      }
      this.boxes.syncVisual(box);
    }
    this.lastGround = this.lastGround ?? new THREE.Vector3();
    this.lastGround.copy(pt);
  };

  private readonly onMouseDown = (e: MouseEvent): void => {
    if (!this.enabled || !this.active || e.target !== this.canvas || e.button !== 0) return;
    const pick = this.pickAt(e);
    if (pick) {
      this.select(pick.box.id);
    } else {
      this.select(null);
    }
  };

  private readonly onMouseLeave = (): void => {
    // The pointer left the canvas — restart the delta so the box doesn't
    // jump when the pointer returns.
    this.lastGround = null;
  };

  private readonly onDblClick = (e: MouseEvent): void => {
    if (!this.enabled || !this.active || e.target !== this.canvas) return;
    const pick = this.pickAt(e);
    if (pick) {
      this.select(pick.box.id);
      this.boxes.toggleKind(pick.box.id);
    }
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    this.keys[e.code] = false;
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    this.keys[e.code] = true;
    if (e.repeat) return;
    if (!this.enabled) return; // view mode: no box keys, and no preventDefault
    switch (e.code) {
      // Box-editing keys — work in any mode (walk/fly included), and never
      // conflict with walking keys.
      case "KeyB":
        this.addBox();
        break;
      case "KeyF":
        this.interact();
        break;
      case "KeyI":
      case "KeyO":
      case "KeyK":
      case "KeyL":
      case "KeyH":
      case "KeyJ":
      case "Comma":
      case "Period":
      case "KeyR":
        // Stepless resize/rotate handled in update() while the key is held.
        break;
      case "Delete":
      case "Backspace":
        if (this.selectedId !== null) {
          e.preventDefault();
          this.deleteSelected();
        }
        break;
      // Edit-mode-only keys (the free-cursor mouse flow).
      case "Tab":
        e.preventDefault();
        if (this.active) this.exit();
        else this.enter();
        break;
      case "Escape":
        if (!this.active) break;
        if (this.selectedId !== null) this.select(null);
        else this.exit();
        break;
      case "Enter":
      case "Space":
        if (this.active) this.selectHovered();
        break;
    }
  };

  // ---------------------------------------------------------------- helpers

  private groundPlane(): THREE.Plane {
    this.scratchPlane.set(UP, -this.viewer.groundY);
    return this.scratchPlane;
  }

  private setNdc(e: MouseEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    this.ndc.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
  }

  /** Raycast the boxes under the cursor. */
  private pickAt(e: MouseEvent): { box: BoxCollider; point: THREE.Vector3; normal: THREE.Vector3 } | null {
    this.setNdc(e);
    this.raycaster.setFromCamera(this.ndc, this.viewer.camera);
    return this.boxes.pick(this.raycaster.ray);
  }
}
