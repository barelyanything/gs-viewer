import * as THREE from "three";
import {
  CAPSULE_HEAD_MARGIN_M,
  SNAP_EPS_M,
  STEP_UP_M,
} from "./collision";

export type MoveMode = "walk" | "fly";

/**
 * World-scale convention: `scale` is meters per scene unit. All physical
 * quantities in settings are in meters (or m/s) and are converted to scene
 * units by dividing by `scale`. Positions/velocities inside the controller
 * are always in scene units.
 */
export interface FpsSettings {
  /** Meters per scene unit. 1 = scene units are meters. */
  scale: number;
  eyeHeightM: number;
  crouchHeightM: number;
  walkSpeedMps: number;
  sprintMultiplier: number;
  /** Max jump height — takeoff velocity derived as sqrt(2 g h). */
  jumpHeightM: number;
  /** Collision capsule radius (meters); the collision solid spans feet-r .. feet+height+r. */
  capsuleRadiusM: number;
  /** Radians of look per pixel of mouse movement. */
  mouseSensitivity: number;
}

export const DEFAULT_FPS_SETTINGS: FpsSettings = {
  scale: 1,
  eyeHeightM: 1.7,
  crouchHeightM: 0.8,
  walkSpeedMps: 2.0,
  sprintMultiplier: 2.5,
  jumpHeightM: 0.5,
  capsuleRadiusM: 0.35,
  mouseSensitivity: 0.0022,
};

/**
 * Collision hook for the movement controller. Boxes (phase 3) provide the
 * real implementation; a boxless solver behaves like the phase-1 flat
 * ground.
 */
export interface CollisionSolver {
  /**
   * Advance `feet` by `velocity * dt` (scene units), resolving each axis
   * against all colliders. Blocked velocity components are zeroed.
   * `stepUp` is the step-up reach in scene units: floor tops within it of
   * the feet never block horizontal motion (the player steps over them).
   */
  move(
    feet: THREE.Vector3,
    velocity: THREE.Vector3,
    dt: number,
    radius: number,
    height: number,
    stepUp: number,
  ): void;
  /** Height of the global ground plane (the splat's floor). */
  groundPlane(): number;
  /**
   * Highest walkable box top for a player at (x, z) whose feet were at
   * `fromY` before the last step — only tops within `reach` above the
   * feet count (a step-up candidate). -Infinity when none is in reach.
   */
  walkableTop(x: number, z: number, fromY: number, reach: number): number;
}

const GRAVITY_MPS2 = 9.81;
const STEP = 1 / 60;
const MAX_SUBSTEPS = 8;
const MOVE_LAMBDA = 12; // horizontal acceleration response
const EYE_LAMBDA = 10; // crouch/stand blend speed
const MAX_PITCH = Math.PI / 2 - 0.01;

const KEYS = {
  fwd: ["KeyW"],
  back: ["KeyS"],
  left: ["KeyA"],
  right: ["KeyD"],
  up: ["KeyE"],
  down: ["KeyQ"],
  jump: ["Space"],
  crouch: ["ControlLeft", "ControlRight"],
  sprint: ["ShiftLeft", "ShiftRight"],
} as const;

/** Radians per second while an arrow key is held. */
const LOOK_RATE = 1.9;

/**
 * First-person movement controller with pointer-lock mouse look.
 *
 * The player is a point at foot level; the camera sits `eyeHeight` above it.
 * Movement runs on a fixed 60 Hz substep for stable collision; the camera
 * is applied every rendered frame.
 */
export class FpsController {
  yaw = 0;
  pitch = 0;
  /** Feet position, scene units. */
  position = new THREE.Vector3();
  /** Velocity, scene units per second. */
  velocity = new THREE.Vector3();
  mode: MoveMode = "fly";
  locked = false;
  /**
   * Gate on the click-to-lock behavior. Tools that need the mouse (the
   * measure tool) suspend pointer-lock so their canvas clicks aren't
   * swallowed by a lock request.
   */
  lockEnabled = true;
  /**
   * Gate on the P (walk/fly) switch. The app disables it in view mode —
   * choosing how to move is an editing decision, baked into the config.
   */
  modeSwitchEnabled = true;
  /**
   * Editor mode: apply mouse look without pointer lock (the editor needs a
   * free cursor for its gizmos). Only honored while the pointer is over the
   * canvas, so panel hovers don't spin the view.
   */
  unlockedLook = false;
  grounded = true;
  crouching = false;
  /**
   * An external view transition is driving the pose: input integration and
   * mouse look are suspended; the app writes position/yaw/pitch directly.
   */
  transitioning = false;

  settings: FpsSettings = { ...DEFAULT_FPS_SETTINGS };
  /** Collision solver; set by the app (a box solver with the ground plane). */
  solver: CollisionSolver | null = null;

  onLockChange?: (locked: boolean) => void;
  onModeChange?: (mode: MoveMode) => void;
  /** Fires when P was pressed but the switch is gated (view mode). */
  onSwitchBlocked?: () => void;

  private readonly camera: THREE.PerspectiveCamera;
  private readonly canvas: HTMLCanvasElement;
  private keys: Record<string, boolean> = {};
  private accumulator = 0;
  private eyeHeight = 0; // current animated eye height, scene units
  private readonly euler = new THREE.Euler(0, 0, 0, "YXZ");
  private disposed = false;

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }
    if (e.code === "KeyP" && !e.repeat) {
      if (this.modeSwitchEnabled) {
        this.setMode(this.mode === "walk" ? "fly" : "walk");
      } else {
        this.onSwitchBlocked?.();
      }
    }
    this.keys[e.code] = true;
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    this.keys[e.code] = false;
  };

  private readonly onBlur = (): void => {
    this.keys = {};
  };

  private readonly onMouseMove = (e: MouseEvent): void => {
    if (this.disposed || this.transitioning) return;
    if (!this.locked) {
      if (!this.unlockedLook || e.target !== this.canvas) return;
    }
    const sens = this.settings.mouseSensitivity;
    this.yaw -= e.movementX * sens;
    this.pitch -= e.movementY * sens;
    this.pitch = THREE.MathUtils.clamp(this.pitch, -MAX_PITCH, MAX_PITCH);
  };

  private readonly onClick = (): void => {
    if (!this.locked && !this.disposed && this.lockEnabled) {
      this.canvas.requestPointerLock();
    }
  };

  private readonly onPointerLockChange = (): void => {
    this.locked = document.pointerLockElement === this.canvas;
    if (!this.locked) {
      this.keys = {};
    }
    this.onLockChange?.(this.locked);
  };

  constructor(camera: THREE.PerspectiveCamera, canvas: HTMLCanvasElement) {
    this.camera = camera;
    this.canvas = canvas;
    this.eyeHeight = this.settings.eyeHeightM / this.settings.scale;

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    document.addEventListener("mousemove", this.onMouseMove);
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    this.canvas.addEventListener("click", this.onClick);
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    document.removeEventListener("mousemove", this.onMouseMove);
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    this.canvas.removeEventListener("click", this.onClick);
    if (this.locked) document.exitPointerLock();
  }

  requestLock(): void {
    if (!this.locked) this.canvas.requestPointerLock();
  }

  /**
   * Merge updated settings. Eye height is recomputed in meters over the new
   * scale, so a world-scale change keeps the same real-world eye height.
   */
  applySettings(next: FpsSettings): void {
    this.settings = { ...this.settings, ...next };
    const meters = this.crouching
      ? this.settings.crouchHeightM
      : this.settings.eyeHeightM;
    this.eyeHeight = meters / this.settings.scale;
  }

  setMode(mode: MoveMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.velocity.y = 0;
    this.onModeChange?.(mode);
  }

  /** Place the player's feet at a world position, resetting velocity. */
  place(x: number, y: number, z: number): void {
    this.position.set(x, y, z);
    this.velocity.set(0, 0, 0);
    this.applyCamera();
  }

  /**
   * Adopt the current camera pose (e.g. after an auto-fit). Feet land at
   * the camera position minus the current eye height; the next update snaps
   * to the ground if that is below the floor.
   */
  syncFromCamera(): void {
    this.euler.setFromQuaternion(this.camera.quaternion, "YXZ");
    this.yaw = this.euler.y;
    this.pitch = THREE.MathUtils.clamp(this.euler.x, -MAX_PITCH, MAX_PITCH);
    this.position.set(
      this.camera.position.x,
      this.camera.position.y - this.eyeHeight,
      this.camera.position.z,
    );
    this.velocity.set(0, 0, 0);
  }

  /** Advance simulation by a rendered-frame delta (seconds). */
  update(frameDt: number): void {
    // While a view transition owns the pose, physics is suspended (no
    // gravity/fall during the glide); the app writes position/yaw/pitch.
    if (this.transitioning || this.disposed) {
      this.accumulator = 0;
      this.velocity.set(0, 0, 0);
      this.applyCamera();
      return;
    }
    // Arrow keys rotate the camera (a mouse substitute) — works locked or free.
    this.applyArrowLook(frameDt);
    if (this.locked) {
      this.accumulator = Math.min(
        this.accumulator + frameDt,
        STEP * MAX_SUBSTEPS,
      );
      while (this.accumulator >= STEP) {
        this.step(STEP);
        this.accumulator -= STEP;
      }
    } else {
      this.accumulator = 0;
    }
    this.applyCamera();
  }

  /** Arrow-key look: pitch/yaw at a constant rate, works locked or free. */
  private applyArrowLook(frameDt: number): void {
    const lookRate = LOOK_RATE * frameDt;
    if (this.keys["ArrowLeft"]) this.yaw += lookRate;
    if (this.keys["ArrowRight"]) this.yaw -= lookRate;
    if (this.keys["ArrowUp"]) this.pitch += lookRate * 0.9;
    if (this.keys["ArrowDown"]) this.pitch -= lookRate * 0.9;
    this.pitch = THREE.MathUtils.clamp(this.pitch, -MAX_PITCH, MAX_PITCH);
  }

  private pressed(names: readonly string[]): boolean {
    for (const name of names) {
      if (this.keys[name]) return true;
    }
    return false;
  }

  private step(dt: number): void {
    const invScale = 1 / this.settings.scale; // scene units per meter
    const speed =
      this.settings.walkSpeedMps *
      (this.pressed(KEYS.sprint) ? this.settings.sprintMultiplier : 1) *
      invScale;

    let fwd = (this.pressed(KEYS.fwd) ? 1 : 0) - (this.pressed(KEYS.back) ? 1 : 0);
    let strafe = (this.pressed(KEYS.right) ? 1 : 0) - (this.pressed(KEYS.left) ? 1 : 0);
    const len = Math.hypot(fwd, strafe);
    if (len > 1) {
      fwd /= len;
      strafe /= len;
    }

    // Target velocity. Fly mode is free flight toward where the camera is
    // aiming — W/S moves along the aim direction (even when the camera points
    // up), A/D strafe along the camera's right, E/Q add vertical. Walk mode
    // moves on the flat ground plane (gravity + collision handle the rest).
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    const vertical =
      (this.pressed(KEYS.up) ? 1 : 0) - (this.pressed(KEYS.down) ? 1 : 0);

    let targetX: number;
    let targetY: number;
    let targetZ: number;

    if (this.mode === "fly") {
      const cosP = Math.cos(this.pitch);
      const sinP = Math.sin(this.pitch);
      targetX = (-sin * cosP * fwd + cos * strafe) * speed;
      targetY = (sinP * fwd + vertical) * speed;
      targetZ = (-cos * cosP * fwd - sin * strafe) * speed;
      // Normalize the 3D direction so diagonal flight (W+E, W+A) keeps speed.
      const len3 = Math.hypot(targetX, targetY, targetZ);
      if (len3 > speed) {
        const k = speed / len3;
        targetX *= k;
        targetY *= k;
        targetZ *= k;
      }
    } else {
      targetX = (-sin * fwd + cos * strafe) * speed;
      targetY = 0;
      targetZ = (-cos * fwd - sin * strafe) * speed;
    }

    // Exponential approach (frame-rate independent).
    const blend = 1 - Math.exp(-MOVE_LAMBDA * dt);
    this.velocity.x += (targetX - this.velocity.x) * blend;
    this.velocity.z += (targetZ - this.velocity.z) * blend;

    if (this.mode === "fly") {
      this.velocity.y += (targetY - this.velocity.y) * blend;
    } else {
      if (this.grounded && this.pressed(KEYS.jump)) {
        this.velocity.y =
          Math.sqrt(2 * GRAVITY_MPS2 * this.settings.jumpHeightM) * invScale;
        this.grounded = false;
      }
      this.velocity.y -= GRAVITY_MPS2 * invScale * dt;
    }

    // Crouch blends the eye height (walk mode only) before the move, so the
    // capsule height used for collision is current.
    this.crouching = this.mode === "walk" && this.pressed(KEYS.crouch);
    const targetEye =
      ((this.crouching
        ? this.settings.crouchHeightM
        : this.settings.eyeHeightM) /
        this.settings.scale);
    this.eyeHeight = THREE.MathUtils.damp(this.eyeHeight, targetEye, EYE_LAMBDA, dt);

    if (this.mode === "fly") {
      // Fly: pure free flight — no gravity, no ground, no collision.
      this.position.addScaledVector(this.velocity, dt);
      this.grounded = false;
      return;
    }

    const prevY = this.position.y;

    // Capsule dimensions in scene units. The collision test runs on the
    // centerline segment with a full radius around it, so the *solid* spans
    // feet-r .. feet+height+r. The segment must end r below the solid top,
    // which makes the solid exactly eye+margin tall: standing 1.85 m,
    // crouched 0.95 m — crouched fits under a 1.05 m bar.
    const r = this.settings.capsuleRadiusM;
    const radius = r * invScale;
    const height = this.eyeHeight + (CAPSULE_HEAD_MARGIN_M - r) * invScale;
    const stepUp = STEP_UP_M * invScale;

    // Integrate one axis at a time, resolving each against the colliders.
    if (this.solver) {
      this.solver.move(this.position, this.velocity, dt, radius, height, stepUp);
    } else {
      this.position.addScaledVector(this.velocity, dt);
    }

    // Ground: the global plane plus walkable box tops within step-up reach.
    if (this.solver) {
      const snapEps = SNAP_EPS_M * invScale;
      const plane = this.solver.groundPlane();
      const top = this.solver.walkableTop(
        this.position.x,
        this.position.z,
        prevY,
        stepUp,
      );
      let ground = plane;
      if (top !== -Infinity && top > ground) ground = top;

      // Step-up: walk onto a floor top slightly above the feet.
      if (
        top !== -Infinity &&
        top > this.position.y &&
        top <= prevY + stepUp &&
        this.velocity.y <= 0
      ) {
        this.position.y = top;
        this.grounded = true;
      }

      // Snap when the feet are at a surface and not rising: absorbs the
      // per-step gravity dip while standing, and pulls a fast-fall
      // undershoot back onto the plane (or a box top the vertical pass left
      // exactly on). A rising foot (a jump) must never be snapped back.
      if (
        this.position.y <= ground + snapEps &&
        prevY >= ground - snapEps &&
        this.velocity.y <= 0
      ) {
        this.position.y = ground;
        if (this.velocity.y < 0) this.velocity.y = 0;
        this.grounded = true;
      } else {
        this.grounded = false;
      }
    }
  }

  /** Copy the pose (feet + yaw/pitch) to the camera. Public so view transitions can drive it. */
  applyCamera(): void {
    this.camera.position.set(
      this.position.x,
      this.position.y + this.eyeHeight,
      this.position.z,
    );
    this.euler.set(this.pitch, this.yaw, 0);
    this.camera.quaternion.setFromEuler(this.euler);
  }
}
