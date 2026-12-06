import * as THREE from "three";
import type { BoxCollider } from "../movement/box";
import type { BoxManager } from "../movement/box";
import type { FpsController } from "../movement/fps-controller";
import type { ViewerScene } from "../viewer/scene";

export type GizmoMode = "translate" | "rotate" | "scale";

/** Mouse distance before a press counts as a drag. */
const CLICK_DRAG_PX = 4;
const clamp = (v: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, v));

/** Smallest box extent along a scaled axis, meters. */
const MIN_SIZE_M = 0.05;
/** Size of a freshly placed box, meters (resized with G afterwards). */
const DEFAULT_SIZE_M = 2;
/** Fallback placement distance in front of the player, meters. */
const PLACE_AHEAD_M = 2;

const UP = new THREE.Vector3(0, 1, 0);

interface Session {
  /** null = a placement-click in empty space. */
  boxId: number | null;
  mode: GizmoMode;
  downX: number;
  downY: number;
  moved: boolean;
  /** Plane the grabbed face lies in (fixed at grab; the face tracks the ray). */
  plane: THREE.Plane;
  /** Last cursor point on the plane — deltas are taken against this. */
  last: THREE.Vector3;
  /** Scale session: hit face's signed local axis. */
  axisIndex: number;
  axisSign: number;
  /**
   * Scale session: the last cursor position in client px, and the screen
   * velocity of a point on the face moving along its normal (px per scene
   * unit). The cursor is on the face plane, so its motion has no depth of
   * its own — depth is recovered from screen travel divided by that
   * velocity. The velocity is RE-MEASURED from the face's current position
   * on every mousemove (perspective: a sliding face changes screen speed),
   * and each step is clamped, so a bad event can at most stutter the box.
   */
  lastX: number;
  lastY: number;
  svx: number;
  svy: number;
  /** Size component captured at grab; the baseline of every step. */
  grabFull: number;
  grabPos: THREE.Vector3;
  /** The grabbed face's SIGNED size (positive along the grab normal).
   *  Tracks flips when the face is dragged past its anchor. */
  signedSize: number;
  /** The anchored (opposite) face's world position — fixed for the drag;
   *  the center is re-derived from it plus the current signed size. */
  anchorPos: THREE.Vector3;
  /** Rotate session: last cursor angle about the box center (XZ). */
  lastAngle: number;
}

/**
 * Mouse-driven box editor (Tab). The plan's six-face gizmo in miniature:
 * left-drag moves a box in the plane of the grabbed face, R drags a Y
 * rotation, G or right-drag scales along the grabbed face (opposite face
 * anchored, min-size clamped). A click in empty space places a 2×2×2 m box
 * on the player's support plane; double-click toggles wall↔floor; Del
 * deletes; Esc deselects (or exits); Tab exits.
 *
 * While active the pointer is free (no lock) and the camera is frozen —
 * mouse movement over the canvas turns the view so the gizmos can be aimed.
 */
export class BoxEditor {
  active = false;
  /** Current drag behavior; R/G toggle it (right-drag is always scale). */
  gizmo: GizmoMode = "translate";

  onModeChange?: (active: boolean) => void;
  onSelect?: (box: BoxCollider | null) => void;
  /** Boxes added/removed — the settings panel keeps its count in sync. */
  onBoxesChanged?: () => void;
  /** First placement in a session — app shows a gesture hint toast. */
  onFirstPlace?: () => void;

  private selectedId: number | null = null;
  private session: Session | null = null;
  private placedInSession = false;

  private readonly canvas: HTMLCanvasElement;
  private readonly viewer: ViewerScene;
  private readonly controls: FpsController;
  private readonly boxes: BoxManager;
  private readonly metersPerUnit: () => number;

  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private readonly scratchPt = new THREE.Vector3();
  private readonly scratchPlane = new THREE.Plane();
  private readonly localPt = new THREE.Vector3();
  private readonly axisDelta = new THREE.Vector3();

  /**
   * Scale-drag conditioning: below this screen velocity (px per scene unit
   * of travel along the face normal) the face is end-on (normal ≈ view
   * direction) or too far away, so the recovered depth (cursor travel /
   * velocity) amplifies noise — the drag holds instead. The user walks or
   * free-looks to an angle where the normal lies in the screen plane.
   */
  private static readonly MIN_SCREEN_SPEED = 5;
  /** Max face slide applied per mousemove event (scene units) — a bad grab
   *  or a cursor that jumped must at most stutter the box, never teleport
   *  it. */
  private static readonly MAX_SLIDE = 0.5;
  /** Max box movement per mousemove event for a translate drag (scene
   *  units): a ray nearly parallel to the move plane amplifies cursor
   *  jitter into a huge in-plane slide; bound the step. */
  private static readonly MAX_TRANSLATE_STEP = 1.5;
  /** Max rotation per mousemove event (radians): looking level, the ray
   *  meets the horizontal plane near the horizon where tiny cursor motion
   *  swings the angle wildly; bound the step. */
  private static readonly MAX_ROT_STEP = 0.5;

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

    canvas.addEventListener("mousedown", this.onMouseDown);
    canvas.addEventListener("dblclick", this.onDblClick);
    canvas.addEventListener("contextmenu", this.onContextMenu);
    document.addEventListener("mousemove", this.onMouseMove);
    document.addEventListener("mouseup", this.onMouseUp);
    window.addEventListener("keydown", this.onKeyDown);
  }

  dispose(): void {
    this.exit();
    this.canvas.removeEventListener("mousedown", this.onMouseDown);
    this.canvas.removeEventListener("dblclick", this.onDblClick);
    this.canvas.removeEventListener("contextmenu", this.onContextMenu);
    document.removeEventListener("mousemove", this.onMouseMove);
    document.removeEventListener("mouseup", this.onMouseUp);
    window.removeEventListener("keydown", this.onKeyDown);
  }

  get selected(): BoxCollider | null {
    return this.selectedId !== null ? this.boxes.get(this.selectedId) : null;
  }

  toggle(): void {
    if (this.active) this.exit();
    else this.enter();
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.gizmo = "translate";
    this.placedInSession = false;
    this.select(null);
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
    this.session = null;
    this.controls.unlockedLook = false;
    this.controls.lockEnabled = true;
    this.select(null);
    this.boxes.setEditMode(false);
    this.canvas.style.cursor = "";
    this.onModeChange?.(false);
  }

  select(id: number | null): void {
    this.selectedId = id;
    this.boxes.select(id);
    this.onSelect?.(this.selected);
  }

  // ------------------------------------------------------------------ events

  private readonly onMouseDown = (e: MouseEvent): void => {
    if (!this.active || e.target !== this.canvas) return;
    if (e.button !== 0 && e.button !== 2) return;
    const pick = this.pickAt(e);
    if (pick) {
      this.select(pick.box.id);
      this.session = this.startSession(
        e,
        pick,
        e.button === 2 ? "scale" : this.gizmo,
      );
    } else if (e.button === 0) {
      // Empty space: a press that doesn't drag places a new box.
      this.session = this.startSession(e, pick, "translate");
    }
    // No mouse look while a gizmo session is in flight.
    this.controls.unlockedLook = false;
    e.preventDefault();
  };

  private readonly onMouseMove = (e: MouseEvent): void => {
    const session = this.session;
    if (!this.active || !session) return; // free look is the controller's job
    if (
      !session.moved &&
      Math.hypot(e.clientX - session.downX, e.clientY - session.downY) <
        CLICK_DRAG_PX
    ) {
      return;
    }
    session.moved = true;

    const box = session.boxId !== null ? this.boxes.get(session.boxId) : null;
    if (!box) {
      this.session = null;
      this.controls.unlockedLook = this.active;
      return;
    }
    this.setNdc(e);
    this.raycaster.setFromCamera(this.ndc, this.viewer.camera);

    if (session.mode === "translate") {
      const pt = this.raycaster.ray.intersectPlane(session.plane, this.scratchPt);
      if (!pt) return;
      // Careful: intersectPlane writes into scratchPt, so build the delta in
      // a separate temp — `pt.sub(last)` would alias and corrupt `last`.
      this.axisDelta.copy(pt).sub(session.last);
      // A ray nearly parallel to the move plane amplifies cursor jitter into
      // a huge in-plane slide; bound the per-event step.
      if (this.axisDelta.length() > BoxEditor.MAX_TRANSLATE_STEP) {
        this.axisDelta.setLength(BoxEditor.MAX_TRANSLATE_STEP);
      }
      box.pos.add(this.axisDelta);
      session.last.copy(pt);
    } else if (session.mode === "rotate") {
      // Horizontal plane through the box center; drag angle around it.
      this.scratchPlane.set(UP, -box.pos.y);
      const pt = this.raycaster.ray.intersectPlane(this.scratchPlane, this.scratchPt);
      if (!pt) return;
      const angle = Math.atan2(pt.z - box.pos.z, pt.x - box.pos.x);
      let delta = angle - session.lastAngle;
      if (delta > Math.PI) delta -= Math.PI * 2;
      else if (delta < -Math.PI) delta += Math.PI * 2;
      // Looking level, the ray meets the plane near the horizon and tiny
      // cursor motion swings the angle wildly; bound the per-event step.
      delta = clamp(delta, -BoxEditor.MAX_ROT_STEP, BoxEditor.MAX_ROT_STEP);
      box.rotY += delta;
      session.lastAngle = angle;
    } else {
      this.applyScaleDrag(box, session, e.clientX, e.clientY);
    }
    this.boxes.syncVisual(box);
  };

  /** Project a world point to client pixels. */
  private clientOf(world: THREE.Vector3): [number, number] {
    this.viewer.camera.updateMatrixWorld();
    const rect = this.canvas.getBoundingClientRect();
    const p = this.scratchPt.copy(world).project(this.viewer.camera);
    return [
      rect.left + (p.x + 1) * 0.5 * rect.width,
      rect.top + (1 - p.y) * 0.5 * rect.height,
    ];
  }

  private readonly onMouseUp = (e: MouseEvent): void => {
    const session = this.session;
    if (!this.active || !session) return;
    this.session = null;
    this.controls.unlockedLook = this.active;
    if (session.moved || session.boxId !== null) return;
    // A plain click in empty space places a box.
    if (e.target !== this.canvas) return;
    this.placeAt(e);
  };

  private readonly onDblClick = (e: MouseEvent): void => {
    if (!this.active || e.target !== this.canvas) return;
    const pick = this.pickAt(e);
    if (pick) {
      this.boxes.toggleKind(pick.box.id);
      this.select(pick.box.id);
    }
  };

  private readonly onContextMenu = (e: MouseEvent): void => {
    // Right-drag is a scale gesture in edit mode.
    if (this.active && e.target === this.canvas) e.preventDefault();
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
          this.boxes.remove(this.selectedId);
          this.select(null);
          this.onBoxesChanged?.();
        }
        break;
      case "KeyR":
        if (!e.repeat) this.gizmo = this.gizmo === "rotate" ? "translate" : "rotate";
        break;
      case "KeyG":
        if (!e.repeat) this.gizmo = this.gizmo === "scale" ? "translate" : "scale";
        break;
    }
  };

  // ------------------------------------------------------------- picking/placement

  /** Map a mouse event to a camera ray and pick the closest box under it. */
  private pickAt(e: MouseEvent): {
    box: BoxCollider;
    point: THREE.Vector3;
    normal: THREE.Vector3;
  } | null {
    this.setNdc(e);
    this.raycaster.setFromCamera(this.ndc, this.viewer.camera);
    return this.boxes.pick(this.raycaster.ray);
  }

  private setNdc(e: MouseEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    this.ndc.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
  }

  /**
   * The horizontal plane a new box rests on: the player's current support
   * surface (feet level when grounded) or the splat's floor otherwise.
   */
  private supportY(): number {
    return this.controls.grounded
      ? this.controls.position.y
      : this.viewer.groundY;
  }

  /**
   * Place the default 2×2×2 m box under the cursor: on the support plane
   * where the ray meets it, or a fixed distance ahead if the ray misses it.
   */
  private placeAt(e: MouseEvent): void {
    this.setNdc(e);
    this.raycaster.setFromCamera(this.ndc, this.viewer.camera);
    const u = 1 / this.metersPerUnit();
    const y = this.supportY();
    this.scratchPlane.set(UP, -y);
    let pt = this.raycaster.ray.intersectPlane(this.scratchPlane, this.scratchPt);
    if (!pt) {
      // Looking away from the plane: put it a couple of meters ahead.
      pt = this.scratchPt.set(
        this.controls.position.x - Math.sin(this.controls.yaw) * PLACE_AHEAD_M * u,
        y,
        this.controls.position.z - Math.cos(this.controls.yaw) * PLACE_AHEAD_M * u,
      );
    }
    const h = DEFAULT_SIZE_M * u;
    const box = this.boxes.add({
      pos: new THREE.Vector3(pt.x, y + h * 0.5, pt.z),
      size: new THREE.Vector3(h, h, h),
      rotY: 0,
      kind: "wall",
    });
    this.select(box.id);
    this.onBoxesChanged?.();
    if (!this.placedInSession) {
      this.placedInSession = true;
      this.onFirstPlace?.();
    }
  }

  // ------------------------------------------------------------------- gizmo

  private startSession(
    e: MouseEvent,
    pick: { box: BoxCollider; point: THREE.Vector3; normal: THREE.Vector3 } | null,
    mode: GizmoMode,
  ): Session {
    const session: Session = {
      boxId: pick ? pick.box.id : null,
      mode: pick ? mode : "translate",
      downX: e.clientX,
      downY: e.clientY,
      moved: false,
      plane: new THREE.Plane().setFromNormalAndCoplanarPoint(
        pick ? pick.normal : UP,
        pick ? pick.point : this.scratchPt.set(0, 0, 0),
      ),
      last: pick ? pick.point.clone() : this.scratchPt.clone(),
      axisIndex: 0,
      axisSign: 1,
      lastX: e.clientX,
      lastY: e.clientY,
      svx: 0,
      svy: 0,
      grabFull: 0,
      grabPos: pick ? pick.box.pos.clone() : this.scratchPt.clone(),
      signedSize: 0,
      anchorPos: this.scratchPt.clone(),
      lastAngle: 0,
    };
    if (pick && mode === "scale") {
      const box = pick.box;
      // Initial screen velocity of a point moving along the face normal
      // (px per scene unit). Re-measured from the CURRENT face on every
      // mousemove in applyScaleDrag; the end-on check there rejects grabs
      // whose normal projects to (near) nothing on screen.
      const eps = 0.05;
      this.axisDelta.copy(pick.normal).multiplyScalar(eps);
      this.localPt.copy(pick.point).add(this.axisDelta);
      const a = this.clientOf(this.localPt);
      this.localPt.copy(pick.point).sub(this.axisDelta);
      const b = this.clientOf(this.localPt);
      session.svx = (a[0] - b[0]) / (2 * eps);
      session.svy = (a[1] - b[1]) / (2 * eps);
      // The grabbed face's dominant local axis (world normal → local frame).
      this.localPt.copy(pick.normal).applyAxisAngle(UP, -box.rotY);
      let idx = 0;
      let mag = Math.abs(this.localPt.x);
      if (Math.abs(this.localPt.y) > mag) {
        idx = 1;
        mag = Math.abs(this.localPt.y);
      }
      if (Math.abs(this.localPt.z) > mag) {
        idx = 2;
        mag = Math.abs(this.localPt.z);
      }
      const sign = this.localPt.getComponent(idx) >= 0 ? 1 : -1;
      session.axisIndex = idx;
      session.axisSign = sign;
      // Baseline for the drag: size at grab, and the world position of the
      // ANCHORED (opposite) face, which never moves. The center is re-derived
      // from anchorPos + the current signed size on every mousemove.
      session.grabFull = box.size.getComponent(idx);
      session.grabPos.copy(box.pos);
      session.signedSize = session.grabFull * sign;
      session.anchorPos
        .copy(box.pos)
        .sub(this.toWorldAxis(box, idx, sign, session.grabFull * 0.5));
    }
    if (pick && mode === "rotate") {
      // The angle is measured on the horizontal plane through the box
      // center, so seed it from the grab RAY on that plane — the pick point
      // (on the grabbed face) is generally off it, and a face grab whose
      // point sits over the center would seed atan2(0,0)=0 and jump on the
      // first mousemove.
      this.scratchPlane.set(UP, -pick.box.pos.y);
      const pt = this.raycaster.ray.intersectPlane(
        this.scratchPlane,
        this.scratchPt,
      );
      const ref = pt ?? pick.point;
      session.lastAngle = Math.atan2(
        ref.z - pick.box.pos.z,
        ref.x - pick.box.pos.x,
      );
    }
    return session;
  }

  /**
   * Scale along the grabbed face; the opposite face anchors.
   *
   * The cursor lies on the face plane, so its screen travel has no depth of
   * its own: the face's travel along its normal is the cursor's screen
   * travel dotted with the face's screen velocity (px per scene unit),
   * divided by |velocity|². The velocity is re-measured from the face's
   * CURRENT position on every mousemove — under perspective a sliding face
   * changes its screen speed, so a grab-time constant drifts — and each
   * step is clamped, so a degenerate event at most stutters the box.
   *
   * Size/center are applied from the anchored face's fixed position plus
   * the current SIGNED size, so min-size clamping and face flips (dragging
   * a face past its anchor) all resolve exactly.
   */
  private applyScaleDrag(
    box: BoxCollider,
    session: Session,
    clientX: number,
    clientY: number,
  ): void {
    // Screen velocity of a point on the face moving along its normal, from
    // the face's current position.
    const axis = session.axisIndex;
    const half = box.size.getComponent(axis) * 0.5;
    // Unit vector toward the grabbed face (alias of axisDelta — scratch).
    const n = this.toWorldAxis(box, axis, session.axisSign, 1);
    this.localPt.copy(box.pos).addScaledVector(n, half);
    const eps = 0.05;
    this.localPt.addScaledVector(n, eps);
    const a = this.clientOf(this.localPt);
    this.localPt.addScaledVector(n, -2 * eps);
    const b = this.clientOf(this.localPt);
    const svx = (a[0] - b[0]) / (2 * eps);
    const svy = (a[1] - b[1]) / (2 * eps);
    // End-on face (normal ≈ view direction) or too far away: the normal
    // projects to (near) nothing on screen, so no reliable depth — hold.
    if (
      svx * svx + svy * svy <
      BoxEditor.MIN_SCREEN_SPEED * BoxEditor.MIN_SCREEN_SPEED
    ) {
      session.lastX = clientX;
      session.lastY = clientY;
      return;
    }
    // Face travel since the previous event along its normal…
    const raw =
      ((clientX - session.lastX) * svx + (clientY - session.lastY) * svy) /
      (svx * svx + svy * svy);
    // …clamped, so a bad event can at most stutter the box.
    const step = clamp(raw, -BoxEditor.MAX_SLIDE, BoxEditor.MAX_SLIDE);
    session.lastX = clientX;
    session.lastY = clientY;
    session.svx = svx;
    session.svy = svy;
    // Advance the grabbed face's signed size (positive along the grab
    // normal); the min-size clamp pushes back to the clamp along the side
    // the face is actually on.
    let signed = session.signedSize + step;
    const minSize = MIN_SIZE_M / this.metersPerUnit();
    if (Math.abs(signed) < minSize) {
      signed = (signed < 0 ? -1 : session.axisSign) * minSize;
    }
    session.signedSize = signed;
    const faceSign = signed < 0 ? -1 : 1;
    const newFull = Math.abs(signed);
    box.size.setComponent(axis, newFull);
    // Center = anchored face + half the signed extent.
    box.pos
      .copy(session.anchorPos)
      .add(this.toWorldAxis(box, axis, faceSign, newFull * 0.5));
  }

  /** A box-local axis vector (signed) back to world space. */
  private toWorldAxis(
    box: BoxCollider,
    axisIndex: number,
    axisSign: number,
    amount: number,
  ): THREE.Vector3 {
    return this.axisDelta
      .set(0, 0, 0)
      .setComponent(axisIndex, axisSign * amount)
      .applyAxisAngle(UP, box.rotY);
  }
}
