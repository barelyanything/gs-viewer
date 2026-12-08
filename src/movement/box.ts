import * as THREE from "three";

/**
 * A wall/floor box collider.
 *
 * Space convention: everything here is in *scene units*, in the same
 * post-flip world space as the player, the camera and the loaded splat
 * (the splat mesh may carry the -Y-up flip quaternion, but it is never
 * rescaled — see ViewerScene). Physical sizing happens at the edges: the
 * collision solver divides meter constants by the world scale.
 *
 * Rotation is Y-only in v1 — it keeps the collision math a cheap 2D
 * rotation and matches how people place boxes (plan §6).
 */
export type BoxKind = "wall" | "floor";

export interface BoxCollider {
  id: number;
  /** Center, scene units. */
  pos: THREE.Vector3;
  /** Full extents, scene units. */
  size: THREE.Vector3;
  /** Rotation about Y, radians. */
  rotY: number;
  /** Walls block; floors block and add a walkable top surface. */
  kind: BoxKind;
}

const FLOOR_COLOR = 0x3ddc84;
const WALL_COLOR = 0xff5d55;
const GHOST_OPACITY = 0.16;
const SOLID_OPACITY = 0.45;
const SELECTED_OPACITY = 0.6;
const UP = new THREE.Vector3(0, 1, 0);

/** Renderable twin of a BoxCollider: translucent fill + brighter edges. */
class BoxVisual {
  readonly group = new THREE.Group();
  /** Unit box — scaled to `size` in sync(); exposed for editor raycasts. */
  readonly mesh: THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;
  private readonly edges: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;

  constructor() {
    this.mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({
        color: WALL_COLOR,
        transparent: true,
        opacity: GHOST_OPACITY,
        depthWrite: false,
        depthTest: false,
        side: THREE.DoubleSide,
      }),
    );
    this.edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: WALL_COLOR, transparent: true, opacity: 0.9, depthTest: false }),
    );
    this.mesh.renderOrder = 998;
    this.edges.renderOrder = 999;
    this.group.add(this.mesh, this.edges);
  }

  sync(box: BoxCollider): void {
    this.mesh.scale.copy(box.size);
    this.edges.scale.copy(box.size);
    this.group.position.copy(box.pos);
    this.group.rotation.set(0, box.rotY, 0);
    const color = box.kind === "floor" ? FLOOR_COLOR : WALL_COLOR;
    this.mesh.material.color.setHex(color);
    this.edges.material.color.setHex(color);
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
    this.mesh.material.opacity = visible ? GHOST_OPACITY : 0;
  }

  setOpacity(opacity: number): void {
    this.mesh.material.opacity = opacity;
    this.edges.material.opacity = Math.min(1, opacity * 2.5);
  }

  /** Brighten the edges of a selected box (phase 4 editor). */
  setEdgeOpacity(opacity: number): void {
    this.edges.material.opacity = opacity;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.edges.geometry.dispose();
    this.edges.material.dispose();
  }
}

/**
 * Owns the box colliders and their visuals. The visual group lives in the
 * scene (NOT the flip-transformed content root): boxes are authored in the
 * same space the player moves in, and when the -Y-up flip toggles the
 * caller mirrors both the player and the boxes (see main.ts).
 */
export class BoxManager {
  /** Live colliders — the solver reads this array every substep. */
  readonly boxes: BoxCollider[] = [];

  /** Visuals only show when the toggle is on / in edit mode / selected. */
  readonly group = new THREE.Group();

  private visuals = new Map<number, BoxVisual>();
  private nextId = 1;
  private showBoxes = true;
  private editMode = false;
  /** Id of the editor-selected box, or null. */
  selectedId: number | null = null;
  /** Id of the box under the cursor in edit mode (hover highlight), or null. */
  private hoveredId: number | null = null;

  /** Scratch temps for pick() — allocated once. */
  private readonly pickO = new THREE.Vector3();
  private readonly pickD = new THREE.Vector3();
  private readonly pickQ = new THREE.Quaternion();

  constructor(scene: THREE.Scene) {
    scene.add(this.group);
  }

  get count(): number {
    return this.boxes.length;
  }

  /**
   * Boxes are hidden in normal view by default; `showBoxes` renders them
   * through the model so they can be edited. Edit mode + a selection
   * always render them solidly.
   */
  setShowBoxes(enabled: boolean): void {
    this.showBoxes = enabled;
    this.refreshVisibility();
  }

  get showBoxesEnabled(): boolean {
    return this.showBoxes;
  }

  setEditMode(on: boolean): void {
    this.editMode = on;
    this.refreshVisibility();
  }

  get inEditMode(): boolean {
    return this.editMode;
  }

  add(box: Omit<BoxCollider, "id">): BoxCollider {
    const collider: BoxCollider = { ...box, id: this.nextId++ };
    collider.pos = collider.pos.clone();
    collider.size = collider.size.clone();
    this.boxes.push(collider);
    const visual = new BoxVisual();
    visual.sync(collider);
    this.visuals.set(collider.id, visual);
    this.group.add(visual.group);
    this.refreshVisibility();
    return collider;
  }

  remove(id: number): void {
    const idx = this.boxes.findIndex((b) => b.id === id);
    if (idx === -1) return;
    this.boxes.splice(idx, 1);
    const visual = this.visuals.get(id);
    if (visual) {
      this.visuals.delete(id);
      this.group.remove(visual.group);
      visual.dispose();
    }
    if (this.selectedId === id) this.selectedId = null;
  }

  clear(): void {
    // Copy first: remove() splices the live array while we iterate it.
    for (const box of [...this.boxes]) this.remove(box.id);
  }

  get(id: number): BoxCollider | null {
    return this.boxes.find((b) => b.id === id) ?? null;
  }

  /**
   * Renderable twin of a box (editor raycasts use this). Unit box scaled to
   * `size` — its world transform carries the rotation.
   */
  meshOf(box: BoxCollider): THREE.Mesh | null {
    return this.visuals.get(box.id)?.mesh ?? null;
  }

  /** Update a visual after the editor mutates its collider. */
  syncVisual(box: BoxCollider): void {
    this.visuals.get(box.id)?.sync(box);
  }

  select(id: number | null): void {
    if (id !== null && !this.get(id)) id = null;
    if (id === this.selectedId) return;
    this.selectedId = id;
    this.refreshVisibility();
  }

  /** Hover highlight in edit mode (no selection change). */
  setHover(id: number | null): void {
    if (id !== null && !this.get(id)) id = null;
    if (id === this.hoveredId) return;
    this.hoveredId = id;
    this.refreshVisibility();
  }

  /** Wall ↔ floor. Edits the live collider the solver reads. */
  toggleKind(id: number): void {
    const box = this.get(id);
    if (!box) return;
    box.kind = box.kind === "wall" ? "floor" : "wall";
    this.syncVisual(box);
  }

  /**
   * Closest box a ray hits (editor picking). Runs a slab test per box in its
   * Y-rotated local frame, so no three.js raycast/geometry coupling. Returns
   * the hit point and the (world) outward normal of the hit face, or null.
   * A ray whose origin is already inside a box picks its far face instead —
   * that makes thin walls grabbable from either side.
   */
  pick(ray: THREE.Ray): { box: BoxCollider; point: THREE.Vector3; normal: THREE.Vector3 } | null {
    let best: { box: BoxCollider; point: THREE.Vector3; normal: THREE.Vector3 } | null = null;
    let bestT = Infinity;
    for (const box of this.boxes) {
      const t = this.pickBox(ray, box);
      if (t !== null && t.t < bestT) {
        bestT = t.t;
        best = { box, point: t.point, normal: t.normal };
      }
    }
    return best;
  }

  private pickBox(
    ray: THREE.Ray,
    box: BoxCollider,
  ): { t: number; point: THREE.Vector3; normal: THREE.Vector3 } | null {
    // Ray into the box's local frame (translate to center, rotate by -rotY).
    this.pickO.copy(ray.origin).sub(box.pos);
    this.pickD.copy(ray.direction);
    this.pickQ.setFromAxisAngle(UP, -box.rotY);
    this.pickO.applyQuaternion(this.pickQ);
    this.pickD.applyQuaternion(this.pickQ);

    let tmin = 0;
    let tmax = Infinity;
    let enterAxis = -1;
    let enterSign = 1;
    let exitAxis = -1;
    let exitSign = 1;
    for (let i = 0; i < 3; i++) {
      const half = box.size.getComponent(i) * 0.5;
      const o = this.pickO.getComponent(i);
      const d = this.pickD.getComponent(i);
      if (Math.abs(d) < 1e-9) {
        if (Math.abs(o) > half) return null; // parallel and outside
        continue;
      }
      const t1 = (-half - o) / d;
      const t2 = (half - o) / d;
      const tEnter = Math.min(t1, t2);
      const tExit = Math.max(t1, t2);
      if (tEnter > tmin) {
        tmin = tEnter;
        enterAxis = i;
        // d > 0: entry plane is the -half face → outward normal points -axis.
        enterSign = d > 0 ? -1 : 1;
      }
      if (tExit < tmax) {
        tmax = tExit;
        exitAxis = i;
        exitSign = d > 0 ? 1 : -1;
      }
      if (tmin > tmax) return null;
    }

    // Origin inside the box: grab the far (exit) face instead.
    const inside = enterAxis === -1 && tmin === 0;
    const t = inside ? tmax : tmin;
    if (!isFinite(t) || t < 0) return null;
    const axis = inside ? exitAxis : enterAxis;
    if (axis === -1) return null;

    const point = new THREE.Vector3().copy(ray.origin).addScaledVector(ray.direction, t);
    const normal = new THREE.Vector3().setComponent(axis, inside ? exitSign : enterSign);
    normal.applyAxisAngle(UP, box.rotY); // local → world
    return { t, point, normal };
  }

  /**
   * The -Y-up flip is a 180° rotation about X through the origin, so a box
   * mirrors with it: negate y and z of the center, negate rotY.
   */
  mirrorFlip(): void {
    for (const box of this.boxes) {
      box.pos.y = -box.pos.y;
      box.pos.z = -box.pos.z;
      box.rotY = -box.rotY;
      const visual = this.visuals.get(box.id);
      if (visual) visual.sync(box);
    }
  }

  private refreshVisibility(): void {
    for (const [id, visual] of this.visuals) {
      const selected = id === this.selectedId;
      const hovered = this.editMode && id === this.hoveredId && !selected;
      // All boxes are visible by default; the toggle hides them (only the
      // selected box stays visible so you can always see what you're editing).
      const visible = this.editMode || this.showBoxes || selected;
      visual.setVisible(visible);
      if (visible) {
        visual.setOpacity(
          selected ? SELECTED_OPACITY : this.editMode ? hovered ? 0.52 : SOLID_OPACITY : GHOST_OPACITY,
        );
        visual.setEdgeOpacity(selected ? 1 : hovered ? 0.95 : 0.9);
      } else {
        visual.setEdgeOpacity(0);
      }
    }
  }

  dispose(): void {
    for (const visual of this.visuals.values()) visual.dispose();
    this.visuals.clear();
    this.group.removeFromParent();
  }
}
