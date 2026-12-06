import * as THREE from "three";

const MARGIN = 1.15;

/**
 * Place the camera outside the scene looking at its center, far enough
 * back that the whole bounds fit inside the FOV (both vertical and
 * horizontal). Used after a splat loads, before the player takes over.
 */
export function autoFitCamera(
  camera: THREE.PerspectiveCamera,
  bbox: THREE.Box3,
): void {
  const center = bbox.getCenter(new THREE.Vector3());
  const radius = bbox.getBoundingSphere(new THREE.Sphere()).radius || 1;

  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const dist =
    Math.max(radius / Math.sin(vFov / 2), radius / Math.sin(hFov / 2)) *
    MARGIN;

  // Approach from "in front" (+Z) of the scene center.
  camera.position.set(center.x, center.y, center.z + dist);
  camera.lookAt(center);
}
