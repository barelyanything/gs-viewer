import * as THREE from "three";

/**
 * Full-frame sensor: 36mm wide x 24mm tall. Lens (mm) and horizontal FOV
 * (degrees) are interchangeable views of one setting:
 *   hFov = 2 * atan(18 / f)
 * The actual `camera.fov` (three.js treats fov as the *vertical* FOV) is
 * derived from the horizontal FOV and the current aspect ratio, so a 35mm
 * lens looks like a 35mm lens on any window shape.
 */
export const SENSOR_WIDTH_MM = 36;

export function hFovFromLens(lensMm: number): number {
  const f = Math.max(1e-3, lensMm);
  return THREE.MathUtils.radToDeg(2 * Math.atan((SENSOR_WIDTH_MM / 2) / f));
}

export function lensFromHFov(hFovDeg: number): number {
  const hFov = THREE.MathUtils.degToRad(
    THREE.MathUtils.clamp(hFovDeg, 1, 178),
  );
  return (SENSOR_WIDTH_MM / 2) / Math.tan(hFov / 2);
}

export function vFovFromHFov(hFovDeg: number, aspect: number): number {
  const hFov = THREE.MathUtils.degToRad(
    THREE.MathUtils.clamp(hFovDeg, 1, 178),
  );
  const a = Math.max(1e-6, aspect);
  return THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(hFov / 2) / a));
}

/**
 * Owns the PerspectiveCamera plus lens/FOV and far-plane bookkeeping.
 * Near/far are in scene units: 2 cm .. 1.5 km of real distance, converted
 * through the world scale (meters per scene unit).
 */
export class Camera {
  readonly camera: THREE.PerspectiveCamera;

  lensMm = 35;
  hFovDeg = hFovFromLens(35);
  /** Meters per scene unit. */
  scale = 1;

  private farFloor = 0; // extra scene extent that must stay in view

  constructor() {
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    this.camera.position.set(0, 2, 10);
    this.updateProjection();
  }

  get vFovDeg(): number {
    return this.camera.fov;
  }

  setLensMm(lensMm: number): void {
    this.lensMm = THREE.MathUtils.clamp(lensMm, 2, 400);
    this.hFovDeg = hFovFromLens(this.lensMm);
    this.updateProjection();
  }

  setHFov(hFovDeg: number): void {
    this.hFovDeg = THREE.MathUtils.clamp(hFovDeg, 10, 120);
    this.lensMm = lensFromHFov(this.hFovDeg);
    this.updateProjection();
  }

  setScale(scale: number): void {
    this.scale = Math.max(1e-6, scale);
    this.updateProjection();
  }

  /** Remember a scene extent (scene units) that must remain in front of the far plane. */
  setFarFloor(sceneUnits: number): void {
    this.farFloor = Math.max(0, sceneUnits);
    this.updateProjection();
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height) || 1;
    this.updateProjection();
  }

  private updateProjection(): void {
    this.camera.fov = vFovFromHFov(this.hFovDeg, this.camera.aspect);
    this.camera.near = 0.02 / this.scale;
    this.camera.far = Math.max(1500 / this.scale, this.farFloor);
    this.camera.updateProjectionMatrix();
  }
}
