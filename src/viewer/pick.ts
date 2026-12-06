import * as THREE from "three";
import type { ViewerScene } from "./scene";

/**
 * Raycast from the pointer into the scene: prefers the splat surface
 * (spark's WASM splat raycast) and falls back to the ground plane.
 *
 * While pointer-locked there is no meaningful pointer position, so picks
 * use the screen center. Returns null when the ray hits nothing.
 */
export function pickScenePoint(
  scene: ViewerScene,
  clientX: number,
  clientY: number,
): THREE.Vector3 | null {
  const camera = scene.camera;
  const rect = scene.renderer.domElement.getBoundingClientRect();
  const locked = document.pointerLockElement != null;
  const x = locked ? 0 : ((clientX - rect.left) / rect.width) * 2 - 1;
  const y = locked ? 0 : -((clientY - rect.top) / rect.height) * 2 + 1;

  const raycaster = new THREE.Raycaster();
  raycaster.near = camera.near;
  raycaster.far = camera.far;
  raycaster.setFromCamera(new THREE.Vector2(x, y), camera);

  const mesh = scene.splatMesh;
  if (mesh) {
    const hits = raycaster.intersectObject(mesh, false);
    if (hits.length > 0) {
      return hits[0].point;
    }
  }

  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -scene.groundY);
  const hit = new THREE.Vector3();
  if (raycaster.ray.intersectPlane(groundPlane, hit)) {
    return hit;
  }
  return null;
}
