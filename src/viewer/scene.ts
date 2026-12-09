import * as THREE from "three";
import {
  SplatFileType,
  SplatMesh,
  SparkRenderer,
  getSplatFileType,
  unpackSplat,
} from "@sparkjsdev/spark";
import { Camera } from "./camera";
import { WAVE_VERTEX_SHADER } from "./wave-shader";

/**
 * Magic-byte detection misses extension-defined formats (plain .sog, .splat,
 * .ksplat), so fall back to the file name.
 */
const EXT_TO_TYPE: Record<string, SplatFileType> = {
  ply: SplatFileType.PLY,
  spz: SplatFileType.SPZ,
  splat: SplatFileType.SPLAT,
  ksplat: SplatFileType.KSPLAT,
  sog: SplatFileType.PCSOGS,
};

function detectFileType(bytes: Uint8Array, name: string): SplatFileType | undefined {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return getSplatFileType(bytes) ?? EXT_TO_TYPE[ext];
}

export interface LoadResult {
  fileName: string;
  fileSize: number;
  splatCount: number;
  /** World-space (post-flip) bounds of the splats, in scene units. */
  bbox: THREE.Box3;
}

export interface ViewerSceneConfig {
  lensMm?: number;
  /** Meters per scene unit (world scale). */
  scale?: number;
  /** Apply the 3DGS (-Y up) -> three.js (+Y up) flip to the splat. */
  flip?: boolean;
  /** Multiplier on (capped) device pixel ratio for render resolution. */
  renderScale?: number;
}

/**
 * Per-model transform, applied to the loaded splat (Model tab). Unlike the
 * world scale it actually moves the splat: rotation + scale about a pivot,
 * plus a free position offset. All values in scene units / radians.
 *
 * The pivot lives in the model's *as-loaded* space (raw splat coordinates
 * with the flip applied). A point whose as-loaded position equals the pivot
 * stays put while the model rotates/scales about it.
 */
export interface ModelTransform {
  /** Free offset of the whole model, scene units. */
  offset: [number, number, number];
  /** Rotation/scale center in as-loaded space, scene units. */
  pivot: [number, number, number];
  /** Euler rotation about the pivot, radians (XYZ order). */
  rot: { x: number; y: number; z: number };
  /** Uniform scale about the pivot. */
  scale: number;
}

export const IDENTITY_MODEL_TRANSFORM: ModelTransform = {
  offset: [0, 0, 0],
  pivot: [0, 0, 0],
  rot: { x: 0, y: 0, z: 0 },
  scale: 1,
};

const FLIP_QUAT = new THREE.Quaternion(1, 0, 0, 0); // 3DGS/COLMAP -> three.js (+Y up)
const IDENTITY_QUAT = new THREE.Quaternion();
const MAX_BBOX_SAMPLES = 2_000_000;
/** Cheaper sampling for interactive transform refreshes (commits). */
const MAX_REFRESH_SAMPLES = 250_000;
const MAX_CONTENT_SAMPLES = 200_000;

/**
 * Owns the WebGL renderer, the SparkRenderer, the scene graph and the
 * currently loaded splat.
 *
 * World-space convention: everything in the scene graph (splat, grid, boxes
 * in later phases) lives in *scene units*. The world scale (meters per scene
 * unit) is interpretive — it converts physical quantities at the edges
 * (camera near/far here, movement constants in FpsController, box colliders)
 * and does not touch the splat.
 *
 * Content graph: `root` (unscaled) → `modelGroup` (per-model transform:
 * offset + rotation/scale about a pivot, Model tab) → splat mesh (flip
 * only). Boxes, tools and the ground grid live in scene space outside the
 * model transform, so transforming the model never moves them.
 */
export class ViewerScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly spark: SparkRenderer;
  /** Content root: the model group (and nothing else) is parented here. */
  readonly root = new THREE.Group();
  /**
   * Model transform node (pivot + rotation + scale), between the content
   * root and the splat mesh. Boxes and tools live in scene space (outside
   * it), so they are not affected by model transforms.
   */
  readonly modelGroup = new THREE.Group();
  /** Owns the PerspectiveCamera (lens/FOV, world scale, aspect). */
  readonly rig: Camera;

  /**
   * Wave uniforms for the on-load materialization reveal. The vertex shader
   * reads these each draw; the reveal controller updates them per-frame.
   */
  private readonly waveUniforms = {
    uWaveRadius: { value: 0 },
    uWaveSoftness: { value: 1 },
    uWaveWhite: { value: 1 },
  };

  /** The raw camera — movement and tools use this. */
  get camera(): THREE.PerspectiveCamera {
    return this.rig.camera;
  }

  private splat: SplatMesh | null = null;
  private groundGrid: THREE.GridHelper | null = null;
  private showGrid = true;
  private showPivotMarker = true;
  private bbox: THREE.Box3 | null = null;
  private flip = true;
  private renderScale = 1;
  private width = 0;
  private height = 0;
  private modelT: ModelTransform = {
    offset: [0, 0, 0],
    pivot: [0, 0, 0],
    rot: { x: 0, y: 0, z: 0 },
    scale: 1,
  };
  /** Robust (median) content center in as-loaded space. */
  private contentCenterV = new THREE.Vector3();
  /** Robust p02–p98 content box in as-loaded space (null when empty). */
  private contentBoxV: THREE.Box3 | null = null;
  /** The pivot, drawn in world space as a small octahedron. */
  private pivotMarker: THREE.Mesh | null = null;

  /** World-space bounds of the loaded splats (scene units), or null when empty. */
  get boundingBox(): THREE.Box3 | null {
    return this.bbox;
  }

  /** The splat mesh, for raycasting (measure tool) — null when empty. */
  get splatMesh(): SplatMesh | null {
    return this.splat;
  }

  /**
   * Height of the (fixed) ground plane in scene units — always 0. The
   * ground is a scene-space reference: rotating/moving the model never
   * moves it; the model is positioned to align with it.
   */
  get groundY(): number {
    return 0;
  }

  /** Current model transform (copy — mutate via setModelTransform). */
  getModelTransform(): ModelTransform {
    return {
      offset: [...this.modelT.offset],
      pivot: [...this.modelT.pivot],
      rot: { ...this.modelT.rot },
      scale: this.modelT.scale,
    };
  }

  /** Median content center in as-loaded space (robust to stray splats). */
  get contentCenter(): THREE.Vector3 {
    return this.contentCenterV;
  }

  /** Robust p02–p98 content box in as-loaded space, or null when empty. */
  get contentBox(): THREE.Box3 | null {
    return this.contentBoxV;
  }

  /** Show/hide the ground grid (the fixed y=0 reference plane). */
  setGridVisible(visible: boolean): void {
    this.showGrid = visible;
    if (this.groundGrid) this.groundGrid.visible = visible;
  }

  /** Show/hide the pivot marker. */
  setPivotMarkerVisible(visible: boolean): void {
    this.showPivotMarker = visible;
    if (this.pivotMarker) this.pivotMarker.visible = visible;
  }

  get worldScale(): number {
    return this.rig.scale;
  }

  constructor(canvas: HTMLCanvasElement, config: ViewerSceneConfig = {}) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    this.scene.background = new THREE.Color(0x0b0b0f);

    this.rig = new Camera();
    this.rig.setLensMm(config.lensMm ?? 35);
    this.rig.setScale(config.scale ?? 1);
    this.flip = config.flip ?? true;
    this.renderScale = THREE.MathUtils.clamp(config.renderScale ?? 1, 0.25, 2);
    this.applyPixelRatio();

    this.spark = new SparkRenderer({
      renderer: this.renderer,
      vertexShader: WAVE_VERTEX_SHADER,
      extraUniforms: this.waveUniforms,
    });
    this.scene.add(this.spark);
    this.scene.add(this.root);
    this.root.add(this.modelGroup);
  }

  private applyPixelRatio(): void {
    this.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio, 2) * this.renderScale,
    );
    // setPixelRatio alone does not resize the drawing buffer.
    if (this.width > 0 && this.height > 0) {
      this.renderer.setSize(this.width, this.height, false);
    }
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this.rig.resize(width, height);
  }

  /** Focal length in mm (full-frame 36x24 sensor). */
  setLensMm(lensMm: number): void {
    this.rig.setLensMm(lensMm);
  }

  /** Meters per scene unit. */
  setWorldScale(scale: number): void {
    this.rig.setScale(scale);
  }

  setRenderScale(multiplier: number): void {
    const clamped = THREE.MathUtils.clamp(multiplier, 0.25, 2);
    if (clamped === this.renderScale) return;
    this.renderScale = clamped;
    this.applyPixelRatio();
  }

  /**
   * Update the reveal wave uniforms. The vertex shader reads these each draw,
   * so the wave rolls outward as the radius grows and the pale points fill in
   * color as the white drops. Call this once per frame from the reveal
   * controller.
   */
  setWave(radius: number, softness: number, white: number): void {
    this.waveUniforms.uWaveRadius.value = radius;
    this.waveUniforms.uWaveSoftness.value = softness;
    this.waveUniforms.uWaveWhite.value = white;
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Load a splat file dropped by the user. Replaces any previous splat.
   * Decoding happens in spark's worker pool; `onProgress` receives 0..1.
   */
  async loadSplat(
    file: File,
    onProgress?: (fraction: number) => void,
  ): Promise<LoadResult> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileType = detectFileType(bytes, file.name);
    if (!fileType) {
      throw new Error(`unrecognized splat file type "${file.name}"`);
    }

    const mesh = new SplatMesh({
      fileBytes: bytes,
      fileType,
      fileName: file.name,
      onProgress: (e) => {
        if (e.lengthComputable && e.total > 0) {
          onProgress?.(Math.min(1, e.loaded / e.total));
        }
      },
    });
    // 3DGS export convention is -Y up; flip to three.js +Y up (same as
    // spark's own viewer example). Some exporters emit +Y up — the flip is
    // a user setting (World tab).
    mesh.quaternion.copy(this.flip ? FLIP_QUAT : IDENTITY_QUAT);

    this.disposeSplat();
    this.splat = mesh;
    this.modelGroup.add(mesh);
    await mesh.initialized;

    // Robust content stats in as-loaded space (median center, p02–p98 box).
    // Invariant under the model transform, so a new file always starts
    // untransformed with its pivot at the content center — the first
    // rotation then spins the model in place instead of around the origin.
    const stats = contentStats(mesh);
    this.contentCenterV.copy(stats.center);
    this.contentBoxV = new THREE.Box3(stats.p02, stats.p98);
    this.setModelTransform(
      { ...IDENTITY_MODEL_TRANSFORM, pivot: [stats.center.x, stats.center.y, stats.center.z] },
      { full: true },
    );

    // setModelTransform → refreshBounds just filled these (the splat is set,
    // so the computed bounds are non-null).
    const bounds = this.bbox!;
    return {
      fileName: file.name,
      fileSize: file.size,
      splatCount: mesh.packedSplats?.numSplats ?? 0,
      bbox: bounds,
    };
  }

  disposeSplat(): void {
    if (!this.splat) return;
    const mesh = this.splat;
    this.splat = null;
    this.modelGroup.remove(mesh);
    mesh.removeFromParent();
    mesh.dispose();
    this.bbox = null;
    this.contentBoxV = null;
    // Next load starts from the as-loaded state.
    this.setModelTransform(IDENTITY_MODEL_TRANSFORM);
    this.updateGroundGrid();
    this.rig.setFarFloor(0);
  }

  /**
   * Toggle the 3DGS coordinate flip on the loaded splat and recompute
   * bounds/ground/content stats (the flip mirrors the as-loaded content).
   * The caller must mirror the player separately (the flip is a 180°
   * rotation about the X axis through the origin).
   */
  setFlip(flip: boolean): void {
    if (flip === this.flip) return;
    this.flip = flip;
    if (!this.splat) return;
    this.splat.quaternion.copy(flip ? FLIP_QUAT : IDENTITY_QUAT);
    const stats = contentStats(this.splat);
    this.contentCenterV.copy(stats.center);
    this.contentBoxV = new THREE.Box3(stats.p02, stats.p98);
    this.refreshBounds();
  }

  /**
   * Recompute the world bounds (far plane, pivot marker, grid) for the
   * current transform. The ground itself never moves — it is always at
   * y=0; only the model is repositioned. `full` uses the heavy sample cap
   * (loads); interactive refreshes use the cheaper one.
   */
  refreshBounds(full = false): void {
    if (!this.splat) return;
    this.bbox = computeBounds(
      this.splat,
      full ? MAX_BBOX_SAMPLES : MAX_REFRESH_SAMPLES,
    );
    this.updateGroundGrid();
    // Keep the whole scene in front of the far plane.
    this.rig.setFarFloor(this.bbox.getSize(new THREE.Vector3()).length() * 2);
    this.updatePivotMarker();
  }

  // ------------------------------------------------------------ model transform

  /**
   * Apply a model transform (offset + rotation/scale about a pivot) to the
   * loaded splat, and refresh everything that depends on its world position.
   * Returns the normalized transform.
   */
  setModelTransform(t: ModelTransform, opts: { full?: boolean } = {}): ModelTransform {
    this.modelT = {
      offset: [...t.offset],
      pivot: [...t.pivot],
      rot: { ...t.rot },
      scale: t.scale,
    };
    this.applyModelTransform();
    if (this.splat) this.refreshBounds(opts.full === true);
    this.updatePivotMarker();
    return this.getModelTransform();
  }

  /** Move the pivot to the (robust) content center; returns the new transform. */
  centerPivot(): ModelTransform {
    const t = this.getModelTransform();
    return this.setModelTransform({
      ...t,
      pivot: [
        this.contentCenterV.x,
        this.contentCenterV.y,
        this.contentCenterV.z,
      ],
    });
  }

  /**
   * Shift the model straight up/down so its robust content box sits on the
   * ground plane (lowest point at y=0). The ground itself never moves —
   * this is the inverse of hand-tuning the Position offset.
   */
  alignGround(): ModelTransform {
    if (!this.splat || !this.contentBoxV) return this.getModelTransform();
    const box = this.contentBoxInWorld();
    if (!box) return this.getModelTransform();
    const t = this.getModelTransform();
    return this.setModelTransform({
      ...t,
      offset: [t.offset[0], t.offset[1] - box.min.y, t.offset[2]],
    });
  }

  /** Restore the as-loaded state: identity transform, pivot at content center. */
  resetModelTransform(): ModelTransform {
    return this.setModelTransform({
      offset: [0, 0, 0],
      pivot: [
        this.contentCenterV.x,
        this.contentCenterV.y,
        this.contentCenterV.z,
      ],
      rot: { x: 0, y: 0, z: 0 },
      scale: 1,
    });
  }

  /**
   * The robust content box (p02–p98) in current *world* space — what
   * "frame the model" fits to, ignoring stray splats. Null when empty.
   */
  contentBoxInWorld(): THREE.Box3 | null {
    if (!this.splat || !this.contentBoxV) return null;
    this.modelGroup.updateWorldMatrix(true, false);
    const [px, py, pz] = this.modelT.pivot;
    const min = this.contentBoxV.min;
    const max = this.contentBoxV.max;
    const box = new THREE.Box3(
      new THREE.Vector3(Infinity, Infinity, Infinity),
      new THREE.Vector3(-Infinity, -Infinity, -Infinity),
    );
    const v = new THREE.Vector3();
    for (const x of [min.x, max.x]) {
      for (const y of [min.y, max.y]) {
        for (const z of [min.z, max.z]) {
          // As-loaded coords sit in the group frame shifted by −pivot, then
          // the model transform (offset + rotation + scale) is applied.
          v.set(x - px, y - py, z - pz).applyMatrix4(this.modelGroup.matrixWorld);
          box.expandByPoint(v);
        }
      }
    }
    return box;
  }

  /** Write the stored transform to the model group + splat mesh. */
  private applyModelTransform(): void {
    const [px, py, pz] = this.modelT.pivot;
    const [ox, oy, oz] = this.modelT.offset;
    this.modelGroup.position.set(px + ox, py + oy, pz + oz);
    this.modelGroup.quaternion.setFromEuler(
      new THREE.Euler(this.modelT.rot.x, this.modelT.rot.y, this.modelT.rot.z),
    );
    this.modelGroup.scale.setScalar(this.modelT.scale);
    // The mesh is shifted by −pivot in the group frame, so the group's
    // rotation + scale act about the pivot in as-loaded space:
    // world = offset + pivot + s·R·(asLoaded − pivot).
    if (this.splat) this.splat.position.set(-px, -py, -pz);
  }

  /** Keep the pivot marker at the pivot's world position (or hide it). */
  private updatePivotMarker(): void {
    if (!this.splat || !this.bbox) {
      this.removePivotMarker();
      return;
    }
    if (!this.pivotMarker) {
      const marker = new THREE.Mesh(
        new THREE.OctahedronGeometry(1, 0),
        new THREE.MeshBasicMaterial({
          color: 0xf5f5f6,
          depthTest: false,
          transparent: true,
          opacity: 0.95,
        }),
      );
      marker.renderOrder = 999;
      this.scene.add(marker);
      this.pivotMarker = marker;
    }
    let size = 0.15;
    if (this.contentBoxV) {
      const extent = this.contentBoxV.getSize(new THREE.Vector3());
      size = THREE.MathUtils.clamp(
        0.03 * Math.max(extent.x, extent.y, extent.z),
        0.05,
        1.5,
      );
    }
    this.pivotMarker.scale.setScalar(size);
    this.pivotMarker.position.copy(this.modelGroup.position);
    this.pivotMarker.visible = this.showPivotMarker;
  }

  private removePivotMarker(): void {
    if (!this.pivotMarker) return;
    this.pivotMarker.removeFromParent();
    this.pivotMarker.geometry.dispose();
    (this.pivotMarker.material as THREE.Material).dispose();
    this.pivotMarker = null;
  }

  /**
   * Subtle grid on the floor plane so the (invisible) ground is visible.
   * Replaced by real floor boxes in phase 3.
   */
  private updateGroundGrid(): void {
    if (this.groundGrid) {
      this.scene.remove(this.groundGrid);
      this.groundGrid.geometry.dispose();
      (this.groundGrid.material as THREE.Material).dispose();
      this.groundGrid = null;
    }
    if (!this.splat || !this.bbox) return;

    const size = Math.max(this.bbox.getSize(new THREE.Vector3()).x, 0) * 1.4;
    const extent = Math.max(size, 10);
    const grid = new THREE.GridHelper(
      extent,
      Math.max(4, Math.round(extent / 2)),
      0x44445a,
      0x23232e,
    );
    const mat = grid.material as THREE.LineBasicMaterial;
    mat.transparent = true;
    mat.opacity = 0.35;
    mat.depthWrite = false;
    // Ground is fixed at y=0 regardless of the model transform.
    grid.position.y = 0.001;
    grid.visible = this.showGrid;
    this.scene.add(grid);
    this.groundGrid = grid;
  }
}

/**
 * Compute world-space bounds from the decoded packed splats by sampling
 * centers (up to `maxSamples`, evenly spaced).
 */
function computeBounds(
  mesh: SplatMesh,
  maxSamples = MAX_BBOX_SAMPLES,
): THREE.Box3 {
  const splats = mesh.packedSplats;
  const arr = splats?.packedArray;
  const total = Math.min(splats?.numSplats ?? 0, arr ? arr.length >> 2 : 0);
  if (!arr || total === 0) {
    return new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1));
  }

  mesh.updateWorldMatrix(true, false);

  const step = Math.max(1, Math.floor(total / maxSamples));

  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  const v = new THREE.Vector3();
  const m = mesh.matrixWorld;

  for (let i = 0; i < total; i += step) {
    v.copy(unpackSplat(arr, i).center).applyMatrix4(m);
    min.min(v);
    max.max(v);
  }

  if (!Number.isFinite(min.x)) {
    return new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1));
  }

  return new THREE.Box3(min, max);
}

/**
 * Robust content stats in *as-loaded* space (raw centers with the flip
 * applied, ignoring the model transform): the median center and the
 * p02–p98 box. Phone-capture PLYs routinely carry stray splats hundreds of
 * units from the real content; the median/percentiles stay on the content.
 */
function contentStats(mesh: SplatMesh): {
  center: THREE.Vector3;
  p02: THREE.Vector3;
  p98: THREE.Vector3;
} {
  const splats = mesh.packedSplats;
  const arr = splats?.packedArray;
  const total = Math.min(splats?.numSplats ?? 0, arr ? arr.length >> 2 : 0);
  if (!arr || total === 0) {
    return {
      center: new THREE.Vector3(),
      p02: new THREE.Vector3(-1, 0, -1),
      p98: new THREE.Vector3(1, 1, 1),
    };
  }

  const step = Math.max(1, Math.floor(total / MAX_CONTENT_SAMPLES));
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  const v = new THREE.Vector3();

  for (let i = 0; i < total; i += step) {
    v.copy(unpackSplat(arr, i).center).applyQuaternion(mesh.quaternion);
    xs.push(v.x);
    ys.push(v.y);
    zs.push(v.z);
  }

  const quantile = (values: number[], q: number): number => {
    values.sort((a, b) => a - b);
    return values[Math.min(values.length - 1, Math.floor(values.length * q))];
  };
  const median = (values: number[]): number => quantile(values, 0.5);

  return {
    center: new THREE.Vector3(median(xs), median(ys), median(zs)),
    p02: new THREE.Vector3(quantile(xs, 0.02), quantile(ys, 0.02), quantile(zs, 0.02)),
    p98: new THREE.Vector3(quantile(xs, 0.98), quantile(ys, 0.98), quantile(zs, 0.98)),
  };
}
