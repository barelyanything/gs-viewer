import * as THREE from "three";
import type { ViewerScene } from "./scene";
import { pickScenePoint } from "./pick";

type MeasureState = "idle" | "waiting-second";

/**
 * Two-click distance measurement for calibrating the world scale.
 *
 * Each click raycasts from the camera through the pointer: it hits the
 * splat surface when possible (spark's WASM splat raycast) and falls back
 * to the ground plane otherwise. After the second click the scene-unit
 * distance is reported; the caller converts it with a known real distance.
 *
 * Clicks land on the renderer canvas. While the pointer is locked there is
 * no meaningful pointer position, so picks use the screen center.
 */
export class MeasureTool {
  active = false;
  state: MeasureState = "idle";

  onDistance?: (sceneDistance: number) => void;
  onStateChange?: (active: boolean, step: number) => void;

  private readonly scene: ViewerScene;
  private first: THREE.Vector3 | null = null;
  private marker: THREE.Mesh | null = null;
  private disposed = false;

  private readonly onClick = (e: MouseEvent): void => {
    if (!this.active || this.disposed) return;
    const point = this.pick(e.clientX, e.clientY);
    if (!point) return;
    if (!this.first) {
      this.first = point.clone();
      this.placeMarker(point);
      this.state = "waiting-second";
      this.onStateChange?.(true, 2);
    } else {
      const distance = this.first.distanceTo(point);
      this.first = null;
      this.removeMarker();
      this.state = "idle";
      this.active = false;
      this.onStateChange?.(false, 0);
      this.onDistance?.(distance);
    }
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.code === "Escape" && this.active) this.cancel();
  };

  constructor(scene: ViewerScene) {
    this.scene = scene;
    this.scene.renderer.domElement.addEventListener("click", this.onClick);
    window.addEventListener("keydown", this.onKey);
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.state = "idle";
    this.first = null;
    this.removeMarker();
    this.onStateChange?.(true, 1);
  }

  cancel(): void {
    if (!this.active) return;
    this.active = false;
    this.first = null;
    this.removeMarker();
    this.state = "idle";
    this.onStateChange?.(false, 0);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.removeMarker();
    this.scene.renderer.domElement.removeEventListener("click", this.onClick);
    window.removeEventListener("keydown", this.onKey);
  }

  /**
   * Raycast through the pointer (or the screen center while pointer-
   * locked). Prefers the splat surface; falls back to the ground plane.
   * Returns null when the ray hits nothing.
   */
  private pick(clientX: number, clientY: number): THREE.Vector3 | null {
    return pickScenePoint(this.scene, clientX, clientY);
  }

  private placeMarker(point: THREE.Vector3): void {
    const sceneSize =
      this.scene.boundingBox?.getSize(new THREE.Vector3()).length() ?? 10;
    const size = Math.max(sceneSize, 1) * 0.01;
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(size, 12, 8),
      new THREE.MeshBasicMaterial({
        color: 0xf5f5f6,
        depthTest: false,
        transparent: true,
        opacity: 0.9,
      }),
    );
    mesh.renderOrder = 999;
    mesh.position.copy(point);
    this.scene.scene.add(mesh);
    this.marker = mesh;
  }

  private removeMarker(): void {
    if (!this.marker) return;
    this.marker.removeFromParent();
    this.marker.geometry.dispose();
    (this.marker.material as THREE.Material).dispose();
    this.marker = null;
  }
}
