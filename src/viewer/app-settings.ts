/**
 * Viewer application settings, persisted in localStorage. The config file
 * (phase 5) loads on top of these for a specific scene.
 */

export interface CameraSettings {
  /** Focal length in mm, full-frame 36x24mm sensor. */
  lensMm: number;
  eyeHeightM: number;
  crouchHeightM: number;
  walkSpeedMps: number;
  sprintMultiplier: number;
  /** Max jump height (meters); takeoff velocity is derived. */
  jumpHeightM: number;
  /** Collision capsule radius (meters). */
  capsuleRadiusM: number;
  /** Radians of look per pixel. */
  mouseSensitivity: number;
}

export interface WorldSettings {
  /** Meters per scene unit (interpretive — the splat is never rescaled). */
  scale: number;
  /** Apply the 3DGS (-Y up) -> three.js (+Y up) flip to the splat. */
  flip: boolean;
  /** Multiplier on device pixel ratio for render resolution. */
  renderScale: number;
  /** Show the ground grid (the y=0 reference plane). */
  showGrid: boolean;
  /** Show the pivot marker in the viewport. */
  showPivotMarker: boolean;
}

export interface BoxSettings {
  /** Always show the collision boxes through the model (editing). */
  showBoxes: boolean;
}

export interface AppSettings {
  camera: CameraSettings;
  world: WorldSettings;
  boxes: BoxSettings;
}

export const DEFAULT_SETTINGS: AppSettings = {
  camera: {
    lensMm: 35,
    eyeHeightM: 1.7,
    crouchHeightM: 0.8,
    walkSpeedMps: 2.0,
    sprintMultiplier: 2.5,
    jumpHeightM: 0.5,
    capsuleRadiusM: 0.35,
    mouseSensitivity: 0.0022,
  },
  world: {
    scale: 1,
    // No auto-flip: models render exactly as exported. Exports that land
    // upside-down get an explicit flip (View tab in edit mode) and a
    // per-scene config remembers it — the app never guesses.
    flip: false,
    renderScale: 1,
    showGrid: true,
    showPivotMarker: true,
  },
  boxes: {
    showBoxes: true,
  },
};

const STORAGE_KEY = "gs-viewer:settings:v1";

export function loadSettings(): AppSettings {
  const merged: AppSettings = {
    camera: { ...DEFAULT_SETTINGS.camera },
    world: { ...DEFAULT_SETTINGS.world },
    boxes: { ...DEFAULT_SETTINGS.boxes },
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return merged;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    Object.assign(merged.camera, parsed.camera ?? {});
    Object.assign(merged.world, parsed.world ?? {});
    const boxes = parsed.boxes;
    // Older settings saved "showGhosts" — carry it over.
    const legacyGhosts = (boxes as { showGhosts?: boolean } | undefined)?.showGhosts;
    Object.assign(merged.boxes, {
      showBoxes: boxes?.showBoxes ?? legacyGhosts ?? true,
    });
  } catch {
    // Corrupt storage — fall back to defaults.
  }
  return merged;
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage full/unavailable — non-fatal.
  }
}
