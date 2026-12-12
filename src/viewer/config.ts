/**
 * gs-viewer config files: per-scene state (world scale, model transform,
 * camera, spawn, named views, boxes) matched to splat files by file size.
 *
 * The file is a plain JSON download named `<splat-basename>.gs.json`
 * (e.g. `house.ply.gs.json`). All coordinates are in **meters** (real-world
 * space = scene units × world.scale), so a config plus its splat file
 * reproduces the same walkable scene in any session.
 *
 * Matching is by size only — the file name is never used (it may change),
 * and a size mismatch is a warning, not a blocker: the config is still applied.
 */
import { hFovFromLens, lensFromHFov } from "./camera";

export const CONFIG_FORMAT = "gs-viewer-config";
export const CONFIG_VERSION = 1;

export interface ConfigScene {
  /** The splat file name the config was saved for (download name + display only — never used for matching). */
  name: string;
  /** The splat file size in bytes — the sole matching key. */
  size: number;
}

export interface ConfigCamera {
  lensMm: number;
  /** Horizontal FOV in degrees — derived from the lens, stored for humans. */
  hFovDeg: number;
  eyeHeightM: number;
  crouchHeightM: number;
  walkSpeedMps: number;
  sprintMultiplier: number;
  jumpHeightM: number;
  capsuleRadiusM: number;
  mouseSensitivity: number;
}

export interface ConfigSpawn {
  /** Camera position, meters. */
  pos: [number, number, number];
  yaw: number;
  pitch: number;
  lensMm: number;
}

export interface ConfigView extends ConfigSpawn {
  name: string;
}

export interface ConfigBox {
  /** Box center, meters. */
  pos: [number, number, number];
  /** Box full extents, meters. */
  size: [number, number, number];
  /** Yaw about the box center, radians. */
  rotY: number;
  kind: "wall" | "floor";
}

/**
 * Per-model transform (Model tab). The pivot/offset are in meters; the
 * rotation in degrees (XYZ order); the scale is a unitless multiplier.
 */
export interface ConfigModel {
  /** Free offset of the whole model, meters. */
  offset: [number, number, number];
  /** Rotation/scale center in the model's as-loaded space, meters. */
  pivot: [number, number, number];
  /** Euler rotation about the pivot, degrees (XYZ order). */
  rot: { x: number; y: number; z: number };
  /** Uniform scale about the pivot. */
  scale: number;
}

export interface GsConfig {
  format: typeof CONFIG_FORMAT;
  version: number;
  scene: ConfigScene;
  /**
   * `flip` — whether the 3DGS (-Y up) → three.js (+Y up) flip is applied.
   * Absent in configs saved before it existed; those parse to `true`
   * (see below) because every old config was saved under the legacy
   * auto-flip default, so they keep rendering exactly as before.
   */
  world: { scale: number; flip: boolean; showGrid: boolean; showPivotMarker: boolean };
  /** Model transform — null for configs saved before it existed. */
  model: ConfigModel | null;
  camera: ConfigCamera;
  /**
   * Fly/walk mode — null for configs saved before it existed. View mode
   * falls back to walk for such configs; edit mode keeps whatever is set.
   */
  mode: "walk" | "fly" | null;
  /** Spawn view — null for a config saved before any spawn was captured. */
  spawn: ConfigSpawn | null;
  /** Whether collision boxes are shown — null for older configs. */
  showBoxes: boolean | null;
  views: ConfigView[];
  boxes: ConfigBox[];
}

// ------------------------------------------------------------------ parsing

function num(v: unknown, fallback: number, name: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v === undefined) return fallback;
  throw new Error(`bad ${name}`);
}

function vec3(v: unknown, fallback: [number, number, number], name: string): [number, number, number] {
  if (!Array.isArray(v) || v.length !== 3 || v.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
    if (v === undefined) return fallback;
    throw new Error(`bad ${name}`);
  }
  return [v[0], v[1], v[2]];
}

/**
 * Parse + validate a config file's text. Fills in defaults for fields that
 * older configs lack; throws an Error with a human-readable message for
 * genuinely invalid input.
 */
export function parseConfig(text: string): GsConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error("not a config object");
  }
  const o = raw as Record<string, unknown>;
  if (o.format !== CONFIG_FORMAT) {
    throw new Error(
      `wrong format "${String(o.format)}" (expected "${CONFIG_FORMAT}")`,
    );
  }
  if (typeof o.version !== "number" || o.version > CONFIG_VERSION) {
    throw new Error(
      `unsupported version ${String(o.version)} (newest supported ${CONFIG_VERSION})`,
    );
  }

  const sceneRaw = (o.scene ?? {}) as Record<string, unknown>;
  const worldRaw = (o.world ?? {}) as Record<string, unknown>;
  const modeRaw = typeof o.mode === "string" ? o.mode : null;
  const showBoxesRaw = typeof o.showBoxes === "boolean" ? o.showBoxes : null;
  const cameraRaw = (o.camera ?? {}) as Record<string, unknown>;
  const boxesRaw = Array.isArray(o.boxes) ? o.boxes : [];
  const viewsRaw = Array.isArray(o.views) ? o.views : [];

  // Model transform (absent in older configs → null = as-loaded state).
  const model: ConfigModel | null =
    typeof o.model === "object" && o.model !== null
      ? parseModel((o.model as Record<string, unknown>))
      : null;

  const scene: ConfigScene = {
    name:
      typeof sceneRaw.name === "string" && sceneRaw.name
        ? sceneRaw.name
        : "unknown",
    size: num(sceneRaw.size, 0, "scene.size"),
  };

  // Lens and hFOV are interchangeable views of one setting; accept either,
  // deriving the other when only one is present.
  const hFovRaw =
    typeof cameraRaw.hFovDeg === "number" && Number.isFinite(cameraRaw.hFovDeg)
      ? cameraRaw.hFovDeg
      : NaN;
  const lensRaw =
    typeof cameraRaw.lensMm === "number" && Number.isFinite(cameraRaw.lensMm)
      ? cameraRaw.lensMm
      : NaN;
  const lens = Number.isFinite(lensRaw)
    ? lensRaw
    : Number.isFinite(hFovRaw)
      ? lensFromHFov(hFovRaw)
      : 35;
  const lensC = clampNum(lens, 2, 400);

  const camera: ConfigCamera = {
    lensMm: lensC,
    hFovDeg: Number.isFinite(hFovRaw) ? hFovRaw : hFovFromLens(lensC),
    eyeHeightM: num(cameraRaw.eyeHeightM, 1.7, "camera.eyeHeightM"),
    crouchHeightM: num(cameraRaw.crouchHeightM, 0.8, "camera.crouchHeightM"),
    walkSpeedMps: num(cameraRaw.walkSpeedMps, 2.0, "camera.walkSpeedMps"),
    sprintMultiplier: num(cameraRaw.sprintMultiplier, 2.5, "camera.sprintMultiplier"),
    jumpHeightM: num(cameraRaw.jumpHeightM, 0.5, "camera.jumpHeightM"),
    capsuleRadiusM: num(cameraRaw.capsuleRadiusM, 0.35, "camera.capsuleRadiusM"),
    mouseSensitivity: num(cameraRaw.mouseSensitivity, 0.0022, "camera.mouseSensitivity"),
  };

  const spawnRaw = (o.spawn ?? null) as Record<string, unknown> | null;
  const spawn: ConfigSpawn | null = spawnRaw
    ? {
        pos: vec3(spawnRaw.pos, [0, 0, 0], "spawn.pos"),
        yaw: num(spawnRaw.yaw, 0, "spawn.yaw"),
        pitch: num(spawnRaw.pitch, 0, "spawn.pitch"),
        lensMm: num(spawnRaw.lensMm, camera.lensMm, "spawn.lensMm"),
      }
    : null;

  const views: ConfigView[] = viewsRaw
    .map((v, i) => {
      const vr = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
      return {
        name:
          typeof vr.name === "string" && vr.name.trim()
            ? vr.name.trim()
            : `View ${i + 1}`,
        pos: vec3(vr.pos, [0, 0, 0], `views[${i}].pos`),
        yaw: num(vr.yaw, 0, `views[${i}].yaw`),
        pitch: num(vr.pitch, 0, `views[${i}].pitch`),
        lensMm: num(vr.lensMm, camera.lensMm, `views[${i}].lensMm`),
      };
    })
    .filter((v) => v.pos.some((n) => n !== 0) || v.yaw !== 0 || v.pitch !== 0);

  const boxes: ConfigBox[] = boxesRaw
    .map((b) => {
      const br = (typeof b === "object" && b !== null ? b : {}) as Record<string, unknown>;
      const kind = br.kind === "floor" ? "floor" : "wall";
      return {
        pos: vec3(br.pos, [0, 0, 0], "boxes[].pos"),
        size: vec3(br.size, [1, 1, 1], "boxes[].size"),
        rotY: num(br.rotY, 0, "boxes[].rotY"),
        kind,
      } as ConfigBox;
    })
    .filter((b) => b.size.every((n) => n > 0));

  return {
    format: CONFIG_FORMAT,
    version: CONFIG_VERSION,
    scene,
    world: {
      scale: num(worldRaw.scale, 1, "world.scale"),
      // Missing flip (old configs) → true: they were all saved under the
      // legacy auto-flip default, so they must keep the flipped look.
      flip: typeof worldRaw.flip === "boolean" ? worldRaw.flip : true,
      showGrid: typeof worldRaw.showGrid === "boolean" ? worldRaw.showGrid : true,
      showPivotMarker: typeof worldRaw.showPivotMarker === "boolean" ? worldRaw.showPivotMarker : true,
    },
    model,
    camera,
    mode: modeRaw === "walk" || modeRaw === "fly" ? modeRaw : null,
    spawn,
    showBoxes: showBoxesRaw,
    views,
    boxes,
  };
}

function parseModel(mr: Record<string, unknown>): ConfigModel {
  const rotRaw = (typeof mr.rot === "object" && mr.rot !== null ? mr.rot : {}) as Record<
    string,
    unknown
  >;
  return {
    offset: vec3(mr.offset, [0, 0, 0], "model.offset"),
    pivot: vec3(mr.pivot, [0, 0, 0], "model.pivot"),
    rot: {
      x: num(rotRaw.x, 0, "model.rot.x"),
      y: num(rotRaw.y, 0, "model.rot.y"),
      z: num(rotRaw.z, 0, "model.rot.z"),
    },
    scale: clampNum(num(mr.scale, 1, "model.scale"), 0.01, 1000),
  };
}

// ------------------------------------------------------------------ building

export interface ConfigBuildInput {
  scene: ConfigScene;
  world: { scale: number; flip: boolean; showGrid: boolean; showPivotMarker: boolean };
  model: ConfigModel | null;
  camera: ConfigCamera;
  mode: "walk" | "fly" | null;
  spawn: ConfigSpawn | null;
  showBoxes: boolean;
  views: ConfigView[];
  boxes: ConfigBox[];
}

/** Assemble a config object from live app state (already in meters). */
export function buildConfig(input: ConfigBuildInput): GsConfig {
  return {
    format: CONFIG_FORMAT,
    version: CONFIG_VERSION,
    scene: { ...input.scene },
    world: {
      scale: input.world.scale,
      flip: input.world.flip,
      showGrid: input.world.showGrid,
      showPivotMarker: input.world.showPivotMarker,
    },
    model: input.model
      ? {
          offset: [...input.model.offset],
          pivot: [...input.model.pivot],
          rot: { ...input.model.rot },
          scale: input.model.scale,
        }
      : null,
    camera: { ...input.camera },
    mode: input.mode,
    spawn: input.spawn ? { ...input.spawn, pos: [...input.spawn.pos] } : null,
    showBoxes: input.showBoxes,
    views: input.views.map((v) => ({ ...v, pos: [...v.pos] })),
    boxes: input.boxes.map((b) => ({ ...b, pos: [...b.pos], size: [...b.size] })),
  };
}

/** The download file name for a config: `<splat-basename>.gs.json`. */
export function configFileName(splatName: string): string {
  const base = splatName.replace(/\.[^.]+$/, ""); // strip the extension
  return `${base}.gs.json`;
}

/** Trigger a browser download of the config JSON. */
export function downloadConfig(config: GsConfig, splatName: string): void {
  const blob = new Blob([JSON.stringify(config, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = configFileName(splatName);
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Let the download begin before revoking.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ------------------------------------------------------------------ matching

export type ConfigMatch =
  | { matched: true }
  | { matched: false; reason: "size-mismatch" };

/** Scene identity as the app knows it. */
export interface SceneIdentity {
  name: string;
  size: number;
}

/**
 * Does this config belong to this splat file?
 *
 * Matched by exact file size only — the file name may change, so it is
 * never used. A mismatch is a warning, not a blocker: the config is still
 * applied (the caller surfaces a toast).
 */
export function configMatchesScene(
  config: GsConfig,
  scene: SceneIdentity,
): ConfigMatch {
  const configSize = config.scene.size;
  if (configSize > 0 && configSize === scene.size) {
    return { matched: true };
  }
  return { matched: false, reason: "size-mismatch" };
}

function clampNum(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}
