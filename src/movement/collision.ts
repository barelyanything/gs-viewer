import * as THREE from "three";
import type { BoxCollider } from "./box";
import type { CollisionSolver } from "./fps-controller";

/**
 * Capsule-vs-box collision for the FPS controller.
 *
 * The player is a capsule: a vertical centerline segment from the feet up to
 * `height` (scene units), with the collision solid a full radius `radius`
 * around that segment (the controller ends the segment r below the solid
 * top, so the solid is exactly eye-height + head-margin tall: 1.85 m
 * standing, 0.95 m crouched).
 *
 * Boxes are Y-rotation-only OBBs, so each test transforms the capsule into
 * the box's local frame with a cheap 2D rotation.
 *
 * Resolution runs per axis (x, then z, then y). Horizontal axes sweep the
 * proposed move and bisect back to the last contact-free position when a
 * side/corner/interior contact is reached — sweep-length agnostic, so a
 * sprint at any world scale can never tunnel. Two kinds of box never block
 * horizontal motion: top/bottom face contacts (standing on a floor box
 * must not freeze the player) and floor tops within `stepUp` of the feet
 * (a low curb the player steps over — the controller lifts the feet onto
 * it the moment the feet disk overlaps it). Walls and taller platforms
 * still block. The vertical axis handles every remaining contact: a floor
 * top contacted from above never pushes (the flat bottom the ground snap
 * enforces rests the feet exactly on it); a wall top contacted from above
 * rests the feet a capsule-radius above (a solid ledge) when descending
 * onto it with the axis over the footprint; and any other intersecting
 * contact (a piercing interior, a head graze of a beam underside, a
 * residual grazing a face) escapes through its nearest face by the full
 * clearance distance — one step leaves the solid entirely clear of the
 * box, so no partially-resolved intersection can persist. A few-cm graze
 * moves the player a few cm; a tunneling fall lands on the top; a jump
 * from under a slab bumps the head clear below it. Wall ledges never
 * count as ground (wall tops are solid, not floors).
 */

export const CAPSULE_RADIUS_M = 0.35;
export const CAPSULE_HEAD_MARGIN_M = 0.15; // capsule height above the eye
/** Max rise the walk step-up will climb onto a floor top. */
export const STEP_UP_M = 0.3;
/** Landing/snap tolerance. */
export const SNAP_EPS_M = 0.05;

/** Closest-point result of a capsule test against one box, local frame. */
interface Contact {
  /** Distance from the capsule centerline to the box solid (0 inside). */
  dist: number;
  face: "top" | "bottom" | "side" | "inside";
  /** Horizontal clamp bits (box half-extents vs centerline). */
  clampedX: boolean;
  clampedZ: boolean;
  /** Local coordinates of the closest point on the box. */
  cx: number;
  cy: number;
  cz: number;
}

/** World height of the box top surface. */
function boxTop(b: BoxCollider): number {
  return b.pos.y + b.size.y / 2;
}

/** World height of the box bottom surface. */
function boxBottom(b: BoxCollider): number {
  return b.pos.y - b.size.y / 2;
}

/**
 * Closest point on a box to a vertical capsule centerline (feet at `p`,
 * segment length `h`), computed in the box's local frame. The collision
 * solid is the radius around that segment (the caller applies
 * penetration = radius - dist), so the distance from the *solid* to the box
 * is what matters for contact.
 */
function capsuleContact(
  p: THREE.Vector3,
  h: number,
  box: BoxCollider,
  out: Contact,
): Contact {
  // Inverse Y-rotation: local = R(-rotY) * (world - center).
  const c = Math.cos(box.rotY);
  const s = Math.sin(box.rotY);
  const dx = p.x - box.pos.x;
  const dz = p.z - box.pos.z;
  const lx = c * dx - s * dz;
  const lz = s * dx + c * dz;
  const ly = p.y - box.pos.y;
  const hx = box.size.x / 2;
  const hz = box.size.z / 2;
  const top = box.size.y / 2;

  const ox = Math.max(0, Math.abs(lx) - hx);
  const oz = Math.max(0, Math.abs(lz) - hz);
  const dHoriz = Math.hypot(ox, oz);
  out.clampedX = ox > 0;
  out.clampedZ = oz > 0;
  out.cx = out.clampedX ? Math.sign(lx) * hx : lx;
  out.cz = out.clampedZ ? Math.sign(lz) * hz : lz;

  if (ly >= top) {
    // Centerline fully above the box: closest point on the top face.
    out.face = "top";
    out.cy = top;
    out.dist = Math.hypot(dHoriz, ly - top);
  } else if (ly + h <= -top) {
    // Fully below: closest point on the bottom face.
    out.face = "bottom";
    out.cy = -top;
    out.dist = Math.hypot(dHoriz, ly + h + top);
  } else if (dHoriz === 0) {
    // Centerline inside the footprint and vertically overlapping: it
    // pierces the box interior.
    out.face = "inside";
    out.cy = ly;
    out.dist = 0;
  } else {
    // Beside the box: closest point on a side face (or vertical edge).
    // The vertical ranges overlap (guaranteed by the branch order), so the
    // nearest y is the clamped line y.
    out.face = "side";
    out.cy = THREE.MathUtils.clamp(ly, -top, top);
    out.dist = dHoriz;
  }
  return out;
}

/** Rotate a box-local vector back into world space (Y rotation). */
function toWorldFrame(v: THREE.Vector3, box: BoxCollider, out: THREE.Vector3): THREE.Vector3 {
  const cos = Math.cos(box.rotY);
  const sin = Math.sin(box.rotY);
  out.set(v.x * cos + v.z * sin, v.y, -v.x * sin + v.z * cos);
  return out;
}

const _contact: Contact = {
  dist: 0,
  face: "side",
  clampedX: false,
  clampedZ: false,
  cx: 0,
  cy: 0,
  cz: 0,
};
const _world = new THREE.Vector3();
const _local = new THREE.Vector3();

/**
 * Box collision solver. The global ground plane (viewer-derived) plus any
 * number of boxes (read live, so the phase-4 editor's drags take effect
 * mid-frame). With zero boxes this behaves exactly like the phase-1 flat
 * ground.
 */
export class BoxCollisionSolver implements CollisionSolver {
  private readonly groundY: () => number;
  private readonly boxes: () => readonly BoxCollider[];
  /** Radius of the last move() call — groundAt() reuses it for footprint tests. */
  private lastRadius = CAPSULE_RADIUS_M;

  constructor(groundY: () => number, boxes: () => readonly BoxCollider[]) {
    this.groundY = groundY;
    this.boxes = boxes;
  }

  /**
   * Advance `feet` by `velocity * dt`, one axis at a time (x, z, y),
   * resolving each axis against all boxes. Velocity components that hit a
   * wall are zeroed. `stepUp` (scene units) is the controller's step-up
   * reach: floor tops within it of the feet are curbs, not walls, and never
   * block horizontal motion.
   */
  move(
    feet: THREE.Vector3,
    velocity: THREE.Vector3,
    dt: number,
    radius: number,
    height: number,
    stepUp: number,
  ): void {
    this.lastRadius = radius;
    this.moveAxis(feet, velocity, dt, radius, height, stepUp, "x");
    this.moveAxis(feet, velocity, dt, radius, height, stepUp, "z");
    this.moveAxis(feet, velocity, dt, radius, height, stepUp, "y");
  }

  /** Global ground plane height (the splat's floor). */
  groundPlane(): number {
    return this.groundY();
  }

  /**
   * Highest walkable (floor-kind) box top for a player at (x, z) whose feet
   * were at `fromY` before the last step: only tops within `reach` above
   * the feet (a step-up candidate) count, and the feet point must be over
   * the top (footprint expanded by the capsule radius — the feet *disk*
   * overlaps the surface). -Infinity when there is no floor in reach.
   */
  walkableTop(x: number, z: number, fromY: number, reach: number): number {
    let top = -Infinity;
    const r = this.lastRadius;
    for (const box of this.boxes()) {
      if (box.kind !== "floor") continue;
      const t = boxTop(box);
      if (t > fromY + reach) continue; // too tall to step onto
      if (t <= top) continue;
      if (!pointInFootprint(x, z, box, r)) continue;
      top = t;
    }
    return top;
  }

  private moveAxis(
    feet: THREE.Vector3,
    velocity: THREE.Vector3,
    dt: number,
    radius: number,
    height: number,
    stepUp: number,
    axis: "x" | "y" | "z",
  ): void {
    const start = feet[axis];
    const end = start + velocity[axis] * dt;
    feet[axis] = end;

    const list = this.boxes();
    if (list.length === 0) return;

    if (axis === "x" || axis === "z") {
      // Horizontal axes: sweep-back. If the move ends in a horizontal
      // contact (side face, corner, or a full tunnel through a box),
      // bisect the move to the last non-contact position. Bisection is
      // sweep-length agnostic, so sprint at any world scale can never
      // tunnel. Top/bottom face contacts never block horizontally — that
      // is what keeps walking on a floor box from freezing the player.
      const sweep = end - start;
      if (sweep === 0) return;
      if (this.horizontalHit(list, feet, radius, height, stepUp, axis)) {
        // The start of this substep's move was safe (fully resolved last
        // substep), so [0, 1] brackets the first contact. (If a *box*
        // moved into the player since then, the start is penetrated and
        // the vertical pass' crossing resolver will escape it.)
        let lo = 0;
        let hi = 1;
        for (let i = 0; i < 16; i++) {
          const mid = (lo + hi) / 2;
          feet[axis] = start + mid * sweep;
          if (this.horizontalHit(list, feet, radius, height, stepUp, axis)) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        feet[axis] = start + lo * sweep;
        if (lo < 1) velocity[axis] = 0;
      }
    } else {
      // Vertical axis: per-face placement.
      for (const box of list) {
        const c = capsuleContact(feet, height, box, _contact);
        const pen = radius - c.dist;
        if (pen <= 0) continue;

        const top = boxTop(box);
        // Wall ledge rest: a full radius above the top (solid tangent).
        const upY = box.kind === "floor" ? top : top + radius;

        if (c.face === "top") {
          if (box.kind === "floor") {
            // Flat feet on a walkable top: the ground snap places the feet
            // exactly on it; the flat bottom is tangent, nothing to push.
            continue;
          }
          // Wall ledge only for a real landing: descending onto the top face
          // with the axis over the footprint. A tilted contact (clampedX/Z —
          // the rounded body grazing the edge of a lower/coplanar wall while
          // jumping) must not launch the player.
          if (c.clampedX || c.clampedZ || velocity.y >= 0) continue;
          feet.y = upY;
          velocity.y = 0;
        } else if (c.face === "inside") {
          // Centerline inside the box. A floor top the player can step onto
          // is not a crossing: the controller's step-up lifts the feet onto
          // it this same step (with a clean grounded flag), so the solver
          // stays out of it. True piercings (walls, taller platforms, a box
          // moved into the player in edit mode) escape through the nearest
          // face by the minimum displacement.
          if (!(box.kind === "floor" && top <= feet.y + stepUp)) {
            if (resolveCrossing(feet, height, radius, box) === "y") {
              velocity.y = 0;
            }
          }
        } else {
          // "bottom" (a head graze of an underslung beam/corner) and "side"
          // (the solid within a radius of a face — a true side hit is
          // already resolved by the horizontal pass' bisection, so this is
          // a residual a previous step only partially escaped). Minimum
          // displacement escapes through the nearest face; walls always
          // escape horizontally (the horizontal clearance is at most the
          // radius, so a descending body can never be launched), and a
          // vertical escape zeros the vertical velocity.
          if (resolveCrossing(feet, height, radius, box) === "y") {
            velocity.y = 0;
          }
        }
      }
    }
  }

  /**
   * Does the capsule (feet at `feet`, height `height`, radius `radius`)
   * touch a *horizontal* contact of any box: a side face clamped along
   * `axis`, a corner including `axis`, or a pierced interior?
   *
   * Floor tops within `stepUp` of the feet are excluded: that is a curb the
   * player steps over (the controller lifts the feet onto it next), not a
   * wall. Higher floor tops and walls block exactly as before.
   */
  private horizontalHit(
    boxes: readonly BoxCollider[],
    feet: THREE.Vector3,
    radius: number,
    height: number,
    stepUp: number,
    axis: "x" | "z",
  ): boolean {
    for (const box of boxes) {
      if (box.kind === "floor" && boxTop(box) <= feet.y + stepUp) continue;
      const c = capsuleContact(feet, height, box, _contact);
      if (c.dist >= radius) continue;
      if (c.face === "inside") return true;
      if (c.face === "side" && (axis === "x" ? c.clampedX : c.clampedZ)) return true;
    }
    return false;
  }
}

/**
 * Resolve a capsule whose solid intersects a box: escape through the
 * nearest face, clearing the solid fully in a single step. Vertical
 * escapes use the ledge placements (feet exactly on a walkable floor top,
 * a full radius above a solid wall top, or a head clearance below the
 * bottom face); horizontal escapes push the solid the full distance to
 * the nearest box face — the current overlap alone would leave the solid
 * partially inside a thin box (beam, curb edge), and the contact would
 * reclassify to "side" next step, where no pass ever resolves it. A
 * few-cm graze therefore moves the player a few cm — never a teleport.
 * Mutates `feet`; returns the axis escaped through ("y" callers zero the
 * vertical velocity).
 */
function resolveCrossing(
  feet: THREE.Vector3,
  height: number,
  radius: number,
  box: BoxCollider,
): "x" | "y" | "z" {
  const top = boxTop(box);
  const bottom = boxBottom(box);
  // Where the feet end up when escaping up / down (solid fully clear).
  const upY = box.kind === "floor" ? top : top + radius;
  const downY = bottom - height - radius; // head cap clears the bottom face

  const c = Math.cos(box.rotY);
  const s = Math.sin(box.rotY);
  const dx = feet.x - box.pos.x;
  const dz = feet.z - box.pos.z;
  const lx = c * dx - s * dz;
  const lz = s * dx + c * dz;
  const hx = box.size.x / 2;
  const hz = box.size.z / 2;

  // Distance to push the solid fully past the nearest side face, per axis.
  const clearX = Math.abs(lx) <= hx + radius ? hx + radius - Math.abs(lx) : 0;
  const clearZ = Math.abs(lz) <= hz + radius ? hz + radius - Math.abs(lz) : 0;

  // Smallest of the six face displacements wins.
  const up = Math.abs(upY - feet.y);
  const down = Math.abs(feet.y - downY);
  let axis: "x" | "y" | "z" = "y";
  let sign = up < down ? 1 : -1;
  let amount = Math.min(up, down);
  if (clearX > 0 && clearX < amount) {
    axis = "x";
    sign = Math.sign(lx) || 1;
    amount = clearX;
  }
  if (clearZ > 0 && clearZ < amount) {
    axis = "z";
    sign = Math.sign(lz) || 1;
    amount = clearZ;
  }

  if (axis === "y") {
    feet.y = sign > 0 ? upY : downY;
    return axis;
  }
  toWorldFrame(
    _local.set(axis === "x" ? sign * amount : 0, 0, axis === "z" ? sign * amount : 0),
    box,
    _world,
  );
  feet.x += _world.x;
  feet.z += _world.z;
  return axis;
}

/** Is (x, z) inside the box footprint, expanded by `margin`? */
function pointInFootprint(x: number, z: number, box: BoxCollider, margin: number): boolean {
  const c = Math.cos(box.rotY);
  const s = Math.sin(box.rotY);
  const dx = x - box.pos.x;
  const dz = z - box.pos.z;
  const lx = c * dx - s * dz;
  const lz = s * dx + c * dz;
  return (
    Math.abs(lx) <= box.size.x / 2 + margin &&
    Math.abs(lz) <= box.size.z / 2 + margin
  );
}
