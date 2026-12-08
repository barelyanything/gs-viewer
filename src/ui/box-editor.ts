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
/** Step for Wider/Deeper/Taller buttons, meters. */
const RESIZE_STEP_M = 0.1;
/** Step for the Rotate button, degrees. */
const ROTATE_STEP_DEG = 15;
/** Fallback spawn distance in front of the player, meters. */
const PLACE_AHEAD_M = 2;
/** Min box extent, meters. */
const MIN_SIZE_M = 0.05;

const UP = new THREE.Vector3(0, 1, 0);

export class BoxEditor {
  active = false;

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

  private readonly canvas: HTMLCanvasElement;
  private readonly viewer: ViewerScene;
  private readonly controls: FpsController;
  private readonly boxes: BoxManager;
  private readonly metersPerUnit: () => number;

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
  }

  dispose(): void {
    this.exit();
    this.canvas.removeEventListener("mousemove", this.onMouseMove);
    this.canvas.removeEventListener("mouseleave", this.onMouseLeave);
    this.canvas.removeEventListener("mousedown", this.onMouseDown);
    this.canvas.removeEventListener("dblclick", this.onDblClick);
    window.removeEventListener("keydown", this.onKeyDown);
  }

  get selected(): BoxCollider | null {
    return this.selectedId !== null ? this.boxes.get(this.selectedId) : null;
  }

  get hasSelection(): boolean {
    return this.selectedId !== null;
  }

  toggle(): void {
    if (this.active) this.exit();
    else this.enter();
  }

  enter(): void {
    if (this.active) return;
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

  /** Spawn a standardized 50 cm cube on the ground in front of the player. */
  addBox(): void {
    if (!this.active) this.enter();
    const u = 1 / this.metersPerUnit();
    const size = SPAWN_SIZE_M * u;
    const box = this.boxes.add({
      pos: new THREE.Vector3(
        this.controls.position.x - Math.sin(this.controls.yaw) * PLACE_AHEAD_M * u,
        size * 0.5,
        this.controls.position.z - Math.cos(this.controls.yaw) * PLACE_AHEAD_M * u,
      ),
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

  /** Grow the selected box along the world X axis (clamped to min size). */
  wider(): void {
    this.resizeAxis(0, RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Grow the selected box along the world Z axis (clamped to min size). */
  deeper(): void {
    this.resizeAxis(2, RESIZE_STEP_M / this.metersPerUnit());
  }

  /** Grow the selected box along the Y axis — it sticks to the ground. */
  taller(): void {
    const box = this.selected;
    if (!box) return;
    const min = MIN_SIZE_M / this.metersPerUnit();
    const step = RESIZE_STEP_M / this.metersPerUnit();
    box.size.y = Math.max(min, box.size.y + step);
    box.pos.y = box.size.y * 0.5;
    this.boxes.syncVisual(box);
  }

  /** Rotate the selected box about Y by 15°. */
  rotate(): void {
    const box = this.selected;
    if (!box) return;
    box.rotY += (ROTATE_STEP_DEG * Math.PI) / 180;
    this.boxes.syncVisual(box);
  }

  /** Delete the selected box. */
  deleteSelected(): void {
    const box = this.selected;
    if (!box) return;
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

  private resizeAxis(axis: number, delta: number): void {
    const box = this.selected;
    if (!box) return;
    const min = MIN_SIZE_M / this.metersPerUnit();
    box.size.setComponent(axis, Math.max(min, box.size.getComponent(axis) + delta));
    if (axis === 1) {
      box.pos.y = box.size.y * 0.5; // grow upward, bottom stays on the ground
    }
    this.boxes.syncVisual(box);
  }

  // ---------------------------------------------------------------- events

  private readonly onMouseMove = (e: MouseEvent): void => {
    if (!this.active) return;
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
    if (!this.active || e.target !== this.canvas || e.button !== 0) return;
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
    if (!this.active || e.target !== this.canvas) return;
    const pick = this.pickAt(e);
    if (pick) {
      this.select(pick.box.id);
      this.boxes.toggleKind(pick.box.id);
    }
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this.active) return;
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    switch (e.code) {
      case "Tab":
        e.preventDefault();
        this.exit();
        break;
      case "Escape":
        if (this.selectedId !== null) this.select(null);
        else this.exit();
        break;
      case "Delete":
      case "Backspace":
        if (this.selectedId !== null) {
          e.preventDefault();
          this.deleteSelected();
        }
        break;
      case "Enter":
      case "Space":
        if (!e.repeat) this.selectHovered();
        break;
      case "KeyR":
        if (!e.repeat && this.selectedId !== null) this.rotate();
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
