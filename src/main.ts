import "./style.css";
import * as THREE from "three";
import {
  ViewerScene,
  type ModelTransform,
} from "./viewer/scene";
import { FileDrop } from "./viewer/file-drop";
import { autoFitCamera } from "./viewer/auto-fit";
import {
  FpsController,
  type FpsSettings,
} from "./movement/fps-controller";
import { BoxManager } from "./movement/box";
import { BoxCollisionSolver } from "./movement/collision";
import {
  loadSettings,
  saveSettings,
  type AppSettings,
  type BoxSettings,
  type CameraSettings,
  type WorldSettings,
} from "./viewer/app-settings";
import { hFovFromLens } from "./viewer/camera";
import { pickScenePoint } from "./viewer/pick";
import { modeFromUrl, urlForMode, type AppMode } from "./app-mode";
import { RevealController, type RevealSinks } from "./viewer/reveal";
import {
  buildConfig,
  configFileName,
  configMatchesScene,
  downloadConfig,
  parseConfig,
  type ConfigBox,
  type ConfigCamera,
  type ConfigModel,
  type ConfigSpawn,
  type GsConfig,
  type SceneIdentity,
} from "./viewer/config";
import { Hud } from "./ui/hud";
import {
  SettingsPanel,
  type ModelPatch,
  type ModelUi,
} from "./ui/settings-panel";
import { BoxEditor } from "./ui/box-editor";
import { PresetsPanel } from "./ui/presets-panel";

function formatCount(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return `${n}`;
}

/** Human-readable byte count for file-size matching messages. */
function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** App settings (meters) → controller settings (scene units via scale). */
function fpsFromApp(s: AppSettings): FpsSettings {
  return {
    scale: s.world.scale,
    eyeHeightM: s.camera.eyeHeightM,
    crouchHeightM: s.camera.crouchHeightM,
    walkSpeedMps: s.camera.walkSpeedMps,
    sprintMultiplier: s.camera.sprintMultiplier,
    jumpHeightM: s.camera.jumpHeightM,
    capsuleRadiusM: s.camera.capsuleRadiusM,
    mouseSensitivity: s.camera.mouseSensitivity,
  };
}

function main(): void {
  const canvas = document.querySelector<HTMLCanvasElement>("#viewport");
  const hudRoot = document.getElementById("hud");
  if (!canvas || !hudRoot) {
    throw new Error("Missing #viewport or #hud in index.html");
  }

  let settings = loadSettings();
  const hud = new Hud(hudRoot);

  let viewer: ViewerScene;
  try {
    viewer = new ViewerScene(canvas, {
      lensMm: settings.camera.lensMm,
      scale: settings.world.scale,
      flip: settings.world.flip,
      renderScale: settings.world.renderScale,
    });
    viewer.setGridVisible(settings.world.showGrid);
    viewer.setPivotMarkerVisible(settings.world.showPivotMarker);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    hud.setFatal(
      `WebGL could not be initialized.\n${message}\n\nTry a GPU-capable browser with hardware acceleration enabled.`,
    );
    return;
  }

  const controls = new FpsController(viewer.camera, canvas);
  const boxManager = new BoxManager(viewer.scene);
  boxManager.setShowBoxes(settings.boxes.showBoxes);
  controls.solver = new BoxCollisionSolver(
    () => viewer.groundY,
    () => boxManager.boxes.filter((b) => b.id !== editor.carried),
  );
  controls.onLockChange = (locked) => hud.setLocked(locked);
  controls.onModeChange = (mode) => {
    if (!editor.active) hud.setMode(mode);
    presets.setMoveMode(mode);
  };
  controls.onSwitchBlocked = () =>
    hud.toast(
      "Walk/fly is part of the scene config — switch to EDIT to change it",
      "info",
      4000,
    );
  controls.applySettings(fpsFromApp(settings));

  // Box editor (Tab): owns its own key/mouse handlers; the controller's
  // unlocked-look flag lets it aim the frozen camera with a free cursor.
  const editor = new BoxEditor(
    canvas,
    viewer,
    controls,
    boxManager,
    () => settings.world.scale,
  );
  editor.onModeChange = (on) => {
    hud.setEditMode(on);
    hud.setMode(on ? "edit" : controls.mode);
    hud.setLocked(controls.locked);
  };
  editor.onBoxesChanged = () => panel.setBoxCount(boxManager.count);
  editor.onFirstPlace = () =>
    hud.toast(
      "Placed — F select · I/O height · K/L width · ,/. rotate · Del delete",
      "info",
      6000,
    );

  // ------------------------------------------------------------- on-load reveal

  /**
   * The materialization wave: the scene assembles out of a haze of pale,
   * sparse points that fill in color and density as a wave rolls outward from
   * the viewer. The camera stays put; only the splats animate.
   *
   * The effect lives in the splat vertex shader (see `wave-shader.ts`): each
   * splat's color is desaturated and faded by a smoothstep band whose radius
   * sweeps outward from the camera. The sink below writes the wave uniforms.
   */
  const reveal = new RevealController({
    duration: 2.6,
    softness: 0.35,
    maxRadius: 1.2,
  });
  const revealSinks: RevealSinks = {
    setWave: (radius, softness, white) => {
      // The controller reports the radius/softness as fractions of the content
      // extent; convert to scene units.
      const box = viewer.contentBoxInWorld();
      const extent = box ? box.getSize(new THREE.Vector3()).length() : 0;
      viewer.setWave(radius * extent, softness * extent, white);
    },
  };

  /** Start the reveal once the scene is fully set up (model + config applied). */
  function startReveal(): void {
    if (!viewer.splatMesh) return;
    reveal.start(revealSinks);
  }

  const drop = new FileDrop(hud.dropZone);
  drop.onUnsupported = (name) =>
    hud.toast(
      `${name} — unsupported type (drop .ply/.sog/.spz/.splat/.ksplat)`,
      "error",
      6000,
    );
  drop.onConfig = (file) => {
    void handleConfigFile(file);
  };
  drop.onSplat = (file) => {
    void loadSplat(file);
  };

  // H hides the hints strip; C/G manage the boxes.
  const onKeyH = (e: KeyboardEvent): void => {
    if (e.code === "KeyH") hud.hideHints();
  };
  const onKeyBoxes = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }
    if (e.code === "KeyG") {
      patchBoxes({ showBoxes: !settings.boxes.showBoxes });
    }
  };
  window.addEventListener("keydown", onKeyH);
  window.addEventListener("keydown", onKeyBoxes);

  const panel = new SettingsPanel(hudRoot, settings, {
    onCamera: (patch) => patchCamera(patch),
    onWorld: (patch) => patchWorld(patch),
    onBoxes: (patch) => patchBoxes(patch),
    onAddBox: () => editor.addBox(),
    onToggleEdit: () => editor.toggle(),
    onOpen: () => {
      if (document.pointerLockElement) document.exitPointerLock();
      // Opening the panel is an explicit action — hand control back to the
      // user instead of holding the reveal hostage.
      if (reveal.isActive) reveal.skip(revealSinks);
    },
    onReplayReveal: () => {
      startReveal();
    },
    onModel: (patch) => applyModel(patch),
    onModelPivotPick: () => setPivotPicking(!pivotPicking),
    onModelCenterPivot: () => commitModelPreset(true),
    onModelReset: () => commitModelPreset(false),
    onModelFrame: () => frameModel(),
    onModelAlignGround: () => alignGround(),
  });

  // Views tab (presets): capture/rename/delete camera poses, keys 1–9,
  // plus the walk/fly switch and spawn capture.
  const presets = new PresetsPanel({
    getPose: readPose,
    onApply: (pose) => goToPose(pose, false),
    onSaveConfig: saveConfig,
    onMoveMode: (mode) => {
      controls.setMode(mode);
      hud.setMode(mode);
    },
    onSpawnCaptured: () =>
      hud.toast(
        "Spawn set to the current pose — it's saved in the config",
        "ok",
        4000,
      ),
    isDisabled: () => editor.active,
  });
  panel.attachViewsBody(presets.host);

  // ------------------------------------------------------------- model transform

  /**
   * Keep the player inside the (possibly transformed) scene: clamp to the
   * world bounds and drop onto the floor. Boxes stay where the user put
   * them; they are not part of the model transform. Fly mode is free
   * flight — the player is left where they are.
   */
  function clampPlayerToScene(): void {
    if (controls.mode === "fly") return;
    const p = controls.position;
    const bbox = viewer.boundingBox;
    if (bbox) {
      p.x = THREE.MathUtils.clamp(p.x, bbox.min.x, bbox.max.x);
      p.z = THREE.MathUtils.clamp(p.z, bbox.min.z, bbox.max.z);
    }
    p.y = Math.max(p.y, viewer.groundY);
    controls.velocity.set(0, 0, 0);
  }

  /**
   * Re-fit the camera to the robust content box (p02–p98 of the splats,
   * after the model transform) — stray splats don't push the camera away.
   */
  function frameModel(): void {
    if (!viewer.splatMesh) {
      hud.toast("Drop a splat file first", "info");
      return;
    }
    const box = viewer.contentBoxInWorld();
    if (!box) return;
    if (document.pointerLockElement) document.exitPointerLock();
    autoFitCamera(viewer.camera, box);
    controls.syncFromCamera();
    clampPlayerToScene();
    hud.toast("Framed the model content (strays ignored)", "info", 4000);
  }

  /** Shift the model so its lowest content point sits on the ground plane (y=0). */
  function alignGround(): void {
    if (!viewer.splatMesh) {
      hud.toast("Drop a splat file first", "info");
      return;
    }
    viewer.alignGround();
    clampPlayerToScene();
    syncModelPanel();
    hud.toast("Aligned the model to the ground", "info", 4000);
  }

  // ------------------------------------------------- model tab (edit mode)

  /** Click-to-place-pivot armed (Model tab button). */
  let pivotPicking = false;

  /** The Model tab's pivot, in meters (the config's unit). */
  function modelUi(): ModelUi {
    const t = viewer.getModelTransform();
    const scale = settings.world.scale;
    return {
      pivot: [
        t.pivot[0] * scale,
        t.pivot[1] * scale,
        t.pivot[2] * scale,
      ],
    };
  }

  /** Repopulate the Model tab from the live transform. */
  function syncModelPanel(): void {
    panel.syncModel(modelUi(), pivotPicking);
  }

  /** A Model-tab field commit (meters); `undefined` axes are left as-is. */
  function applyModel(patch: ModelPatch): void {
    if (!viewer.splatMesh) {
      hud.toast("Load a splat file first", "info");
      return;
    }
    const t = viewer.getModelTransform();
    const scale = settings.world.scale;
    const p = patch.pivot;
    const pivot = [0, 1, 2].map((i) =>
      p && p[i] !== undefined ? (p[i] as number) / scale : t.pivot[i],
    ) as [number, number, number];
    viewer.setModelTransform({ ...t, pivot });
    clampPlayerToScene();
    syncModelPanel();
  }

  /** The "Center pivot" / "Reset" buttons. */
  function commitModelPreset(center: boolean): void {
    if (!viewer.splatMesh) {
      hud.toast("Load a splat file first", "info");
      return;
    }
    if (center) viewer.centerPivot();
    else viewer.resetModelTransform();
    clampPlayerToScene();
    syncModelPanel();
  }

  /** Arm/disarm click-to-place-pivot (the free cursor picks a surface point). */
  function setPivotPicking(on: boolean): void {
    if (pivotPicking === on) return;
    pivotPicking = on;
    controls.lockEnabled = !on && !viewGateActive();
    if (on && document.pointerLockElement) document.exitPointerLock();
    panel.setModelPicking(on);
    hud.toast(
      on ? "Click the scene to move the pivot (Esc cancels)" : "Pivot picking off",
      "info",
      4000,
    );
  }

  /**
   * A clicked world point → the as-loaded pivot coordinate, so the pivot
   * lands where the user clicked. (world = offset + pivot + s·R·(u − pivot))
   */
  function placePivotAt(world: THREE.Vector3): void {
    const t = viewer.getModelTransform();
    const v = world
      .clone()
      .sub(new THREE.Vector3(...t.offset))
      .sub(new THREE.Vector3(...t.pivot));
    v.applyQuaternion(
      new THREE.Quaternion()
        .setFromEuler(new THREE.Euler(t.rot.x, t.rot.y, t.rot.z))
        .invert(),
    );
    v.multiplyScalar(1 / Math.max(t.scale, 1e-4));
    const pivot = new THREE.Vector3(...t.pivot).add(v);
    viewer.setModelTransform({ ...t, pivot: [pivot.x, pivot.y, pivot.z] });
    clampPlayerToScene();
    syncModelPanel();
  }

  const onPivotPickClick = (e: MouseEvent): void => {
    if (!pivotPicking || editor.active) return;
    const point = pickScenePoint(viewer, e.clientX, e.clientY);
    if (!point) return;
    placePivotAt(point);
    setPivotPicking(false);
  };
  viewer.renderer.domElement.addEventListener("click", onPivotPickClick);

  const onPivotPickKey = (e: KeyboardEvent): void => {
    if (e.code === "Escape" && pivotPicking) setPivotPicking(false);
  };
  window.addEventListener("keydown", onPivotPickKey);

  function patchCamera(patch: Partial<CameraSettings>): void {
    applySettings({ ...settings, camera: { ...settings.camera, ...patch } });
  }

  function patchWorld(patch: Partial<WorldSettings>): void {
    applySettings({ ...settings, world: { ...settings.world, ...patch } });
  }

  function patchBoxes(patch: Partial<BoxSettings>): void {
    applySettings({ ...settings, boxes: { ...settings.boxes, ...patch } });
  }

  /** Apply a full settings state to every system, then persist. */
  function applySettings(next: AppSettings): void {
    const prev = settings;
    settings = next;
    controls.applySettings(fpsFromApp(next));
    viewer.setLensMm(next.camera.lensMm);
    viewer.setWorldScale(next.world.scale);
    viewer.setRenderScale(next.world.renderScale);
    viewer.setGridVisible(next.world.showGrid);
    viewer.setPivotMarkerVisible(next.world.showPivotMarker);
    boxManager.setShowBoxes(next.boxes.showBoxes);
    if (next.world.flip !== prev.world.flip) {
      viewer.setFlip(next.world.flip);
      mirrorPlayerForFlip();
      boxManager.mirrorFlip();
    }
    panel.sync(next, boxManager.count);
    saveSettings(next);
  }

  /**
   * The flip is a 180° rotation about X through the origin, so the player's
   * coordinates mirror with it. Clamp to the (new) bounds and drop onto the
   * new floor; an off-center scene ends with the player at its edge.
   */
  function mirrorPlayerForFlip(): void {
    const p = controls.position;
    p.set(p.x, -p.y, -p.z);
    clampPlayerToScene();
  }

  const onResize = (): void =>
    viewer.resize(window.innerWidth, window.innerHeight);
  window.addEventListener("resize", onResize);
  onResize();

  hud.setFile(null);
  hud.setMode(controls.mode);
  hud.setLocked(controls.locked);

  // Debug/test hook (dev tools: window.__gs).
  (window as unknown as Record<string, unknown>).__gs = {
    three: THREE,
    viewer,
    controls,
    hud,
    drop,
    panel,
    editor,
    boxes: boxManager,
    presets,
    reveal,
    applySettings,
    getSettings: () => settings,
    saveConfig,
    applyConfig,
    handleConfigFile,
    goToPose,
    getModelTransform: () => viewer.getModelTransform(),
    setModelTransform: (t: ModelTransform) => {
      viewer.setModelTransform(t);
      clampPlayerToScene();
      },
    frameModel,
    alignGround,
    getSceneInfo: () => sceneInfo,
    getPendingConfig: () => pendingConfig,
    setPendingConfig: (c: GsConfig | null) => storePending(c),
    getAppMode: () => appMode,
    setAppMode,
    getPendingSplat: () => pendingSplatFile,
    getActiveConfig: () => activeConfig,
    config: {
      parseConfig,
      configMatchesScene,
      buildConfig,
      downloadConfig,
      configFileName,
    },
  };

  let loading = false;

  // --------------------------------------------------------------- app mode

  /**
   * The top-level mode: "view" walks a configured scene (and renders
   * nothing until one exists); "edit" is the authoring tool. `?edit` in the
   * URL selects it on load; the mode pill switches it at runtime.
   */
  let appMode: AppMode = modeFromUrl(window.location.search);
  /** The config most recently applied (null = no config this session). */
  let activeConfig: GsConfig | null = null;
  /** A splat accepted in view mode, holding for its config (never rendered). */
  let pendingSplatFile: File | null = null;

  // ------------------------------------------------- scene identity + config

  const PENDING_CONFIG_KEY = "gs-viewer:pending-config:v1";

  /** The loaded splat, as a config would record it. */
  let sceneInfo: SceneIdentity | null = null;
  /** A config stored before its file arrived (memory + sessionStorage). */
  let pendingConfig: GsConfig | null = null;

  function storePending(config: GsConfig | null): void {
    pendingConfig = config;
    try {
      if (config) {
        sessionStorage.setItem(PENDING_CONFIG_KEY, JSON.stringify(config));
      } else {
        sessionStorage.removeItem(PENDING_CONFIG_KEY);
      }
    } catch {
      // Session storage unavailable (private mode) — memory copy still works.
    }
  }

  /** Restore a pending config across an accidental page reload. */
  function restorePending(): GsConfig | null {
    let restored: GsConfig | null = null;
    try {
      const raw = sessionStorage.getItem(PENDING_CONFIG_KEY);
      if (raw) restored = parseConfig(raw);
    } catch {
      restored = null;
      try {
        sessionStorage.removeItem(PENDING_CONFIG_KEY);
      } catch {
        // ignore
      }
    }
    pendingConfig = restored;
    return restored;
  }

  // --------------------------------------------------------------- app mode

  /**
   * The strict view-mode gate: in view mode the scene renders and navigation
   * is unlocked only once it is configured (a scene has loaded, which in
   * view mode always came with a config). Edit mode is never gated.
   */
  function viewGateActive(): boolean {
    return appMode === "view" && !sceneInfo;
  }

  /** Apply every mode-dependent gate: UI visibility, keys, pointer lock. */
  function applyModeGates(): void {
    panel.setVisible(appMode === "edit");
    editor.enabled = appMode === "edit";
    controls.modeSwitchEnabled = appMode === "edit";
    if (!editor.enabled && editor.active) editor.exit();
    if (!controls.modeSwitchEnabled && pivotPicking) setPivotPicking(false);
    controls.lockEnabled = !viewGateActive() && !pivotPicking;
    presets.setMoveMode(controls.mode);
    hud.setAppMode(appMode, () =>
      setAppMode(appMode === "view" ? "edit" : "view"),
    );
    hud.setLocked(controls.locked);
  }

  /** Switch the app mode; `push=false` handles back/forward (popstate). */
  function setAppMode(mode: AppMode, push = true): void {
    if (mode === appMode) return;
    appMode = mode;
    if (push) window.history.pushState({}, "", urlForMode(mode));
    applyModeGates();
    if (mode === "view") {
      // View mode moves as the config says; a config-less viewer walks.
      controls.setMode(activeConfig?.mode ?? "walk");
      hud.setMode(controls.mode);
    }
    // A model that was accepted-but-not-rendered (the strict view gate)
    // starts rendering now that we're the authoring tool.
    if (mode === "edit" && pendingSplatFile) {
      const file = pendingSplatFile;
      pendingSplatFile = null;
      hud.setSplatPending(null);
      void loadSplat(file);
    }
    hud.toast(
      mode === "edit"
        ? "Edit mode — full scene tooling"
        : "View mode — navigation only",
      "info",
      3000,
    );
  }

  // Back/forward across mode switches (pushState history entries).
  window.addEventListener("popstate", () => {
    const mode = modeFromUrl(window.location.search);
    if (mode !== appMode) setAppMode(mode, false);
  });

  // Apply the gates for the URL-selected mode (and note an ?edit start).
  applyModeGates();
  if (appMode === "edit") {
    hud.toast(
      "Edit mode — full scene tooling (drop a model to configure it)",
      "info",
      5000,
    );
  }

  async function handleConfigFile(file: File): Promise<void> {
    let text: string;
    try {
      text = await file.text();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      hud.toast(`Couldn't read ${file.name}: ${message}`, "error", 6000);
      return;
    }
    let config: GsConfig;
    try {
      config = parseConfig(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      hud.toast(`${file.name}: ${message}`, "error", 6000);
      return;
    }

    if (!sceneInfo) {
      // No splat loaded yet — hold it and wait for its file.
      storePending(config);
      hud.toast(
        `Config stored — drop ${config.scene.name} to apply it`,
        "info",
        5000,
      );
      // A model that was accepted-but-not-rendered by the strict view gate
      // can start now: the config it was waiting for has arrived.
      if (pendingSplatFile) {
        const file = pendingSplatFile;
        pendingSplatFile = null;
        hud.setSplatPending(null);
        void loadSplat(file);
      }
      return;
    }

    const match = configMatchesScene(config, sceneInfo);
    if (match.matched) {
      applyConfig(config);
      storePending(null);
      hud.toast(`Applied saved config for ${config.scene.name}`, "ok", 5000);
    } else {
      // Size mismatch: the config may belong to a different scene, but we
      // still apply it — just warn first.
      applyConfig(config);
      storePending(null);
      hud.toast(
        `Saved for ${formatBytes(config.scene.size)} (${config.scene.name}), but ${formatBytes(sceneInfo.size)} is loaded — applied anyway`,
        "info",
        6000,
      );
    }
  }

  /** Re-check a stored config once the scene is loaded. */
  function tryApplyPending(): void {
    // Capture the config in a local before it can be cleared below. We must
    // keep a reference to the object itself (not just the module var): the
    // mismatch toast reads `config.scene` *after* storePending(null) has
    // nulled the module-level `pendingConfig`, so reading the module var there
    // throws and aborts the load before the reveal can start (→ black scene).
    const config = pendingConfig;
    if (!config || !sceneInfo) return;
    const match = configMatchesScene(config, sceneInfo);
    applyConfig(config);
    storePending(null);
    if (match.matched) {
      hud.toast(
        `Loaded ${sceneInfo.name} + applied saved config`,
        "ok",
        5000,
      );
    } else {
      hud.toast(
        `Saved for ${formatBytes(config.scene.size)} (${config.scene.name}), but ${formatBytes(sceneInfo.size)} is loaded — applied anyway`,
        "info",
        6000,
      );
    }
  }

  // ------------------------------------------------------------- view transition

  interface CamTarget {
    pos: THREE.Vector3; // feet, scene units
    yaw: number;
    pitch: number;
    lensMm: number;
  }

  let camTransition: {
    start: CamTarget;
    target: CamTarget;
    t0: number;
    dur: number;
  } | null = null;

  /** Convert a saved pose (meters, camera position) to a controller pose. */
  function poseToScene(pose: ConfigSpawn): CamTarget {
    const scale = settings.world.scale;
    return {
      pos: new THREE.Vector3(
        pose.pos[0] / scale,
        pose.pos[1] / scale - settings.camera.eyeHeightM / scale,
        pose.pos[2] / scale,
      ),
      yaw: pose.yaw,
      pitch: pose.pitch,
      lensMm: pose.lensMm,
    };
  }

  function goToPose(pose: ConfigSpawn, instant: boolean): void {
    if (!viewer.boundingBox) return; // no scene loaded
    const target = poseToScene(pose);
    if (instant) {
      controls.position.copy(target.pos);
      controls.yaw = target.yaw;
      controls.pitch = target.pitch;
      controls.velocity.set(0, 0, 0);
      patchCamera({ lensMm: target.lensMm });
      controls.applyCamera();
      return;
    }
    camTransition = {
      start: {
        pos: controls.position.clone(),
        yaw: controls.yaw,
        pitch: controls.pitch,
        lensMm: settings.camera.lensMm,
      },
      target,
      t0: performance.now(),
      dur: 900,
    };
    controls.transitioning = true;
  }

  function stepCamTransition(now: number): void {
    if (!camTransition) return;
    const t = Math.min(1, (now - camTransition.t0) / camTransition.dur);
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const { start, target } = camTransition;
    controls.position.lerpVectors(start.pos, target.pos, e);
    const dy = Math.atan2(
      Math.sin(target.yaw - start.yaw),
      Math.cos(target.yaw - start.yaw),
    ); // shortest arc
    controls.yaw = start.yaw + dy * e;
    controls.pitch = start.pitch + (target.pitch - start.pitch) * e;
    viewer.setLensMm(start.lensMm + (target.lensMm - start.lensMm) * e);
    controls.velocity.set(0, 0, 0);
    controls.applyCamera();
    if (t >= 1) {
      camTransition = null;
      controls.transitioning = false;
      // The view's lens becomes the standing lens setting (it's in the config).
      patchCamera({ lensMm: target.lensMm });
    }
  }

  /** The current camera pose in meters — what a captured view stores. */
  function readPose(): ConfigSpawn {
    const scale = settings.world.scale;
    const p = viewer.camera.position;
    return {
      pos: [p.x * scale, p.y * scale, p.z * scale],
      yaw: controls.yaw,
      pitch: controls.pitch,
      lensMm: settings.camera.lensMm,
    };
  }

  // --------------------------------------------------------------- config apply/save

  /** Apply a parsed config to the loaded scene (scale, model, camera, boxes, views, spawn). */
  function applyConfig(config: GsConfig): void {
    if (!sceneInfo) return;
    activeConfig = config;
    // 1) World scale first — the model transform + boxes below are stored in
    //    meters and converted with the *new* scale. Visibility toggles ride
    //    along too; the flip is per-scene orientation, applied before any
    //    ground alignment the load flow does afterwards.
    patchWorld({
      scale: config.world.scale,
      flip: config.world.flip,
      showGrid: config.world.showGrid,
      showPivotMarker: config.world.showPivotMarker,
    });
    patchBoxes({ showBoxes: config.showBoxes ?? settings.boxes.showBoxes });
    // Movement: the config's mode, else view mode walks and edit keeps
    // whatever is set.
    const moveMode =
      appMode === "view"
        ? config.mode ?? "walk"
        : config.mode ?? controls.mode;
    controls.setMode(moveMode);
    hud.setMode(moveMode);

    // 2) Model transform: meters → scene units via the (new) scale.
    if (config.model) {
      const u = 1 / settings.world.scale;
      const deg2rad = (d: number) => (d * Math.PI) / 180;
      viewer.setModelTransform({
        offset: [
          config.model.offset[0] * u,
          config.model.offset[1] * u,
          config.model.offset[2] * u,
        ],
        pivot: [
          config.model.pivot[0] * u,
          config.model.pivot[1] * u,
          config.model.pivot[2] * u,
        ],
        rot: {
          x: deg2rad(config.model.rot.x),
          y: deg2rad(config.model.rot.y),
          z: deg2rad(config.model.rot.z),
        },
        scale: config.model.scale,
      });
      clampPlayerToScene();
      }

    // 3) Camera settings.
    applySettings({
      ...settings,
      camera: {
        ...settings.camera,
        lensMm: config.camera.lensMm,
        eyeHeightM: config.camera.eyeHeightM,
        crouchHeightM: config.camera.crouchHeightM,
        walkSpeedMps: config.camera.walkSpeedMps,
        sprintMultiplier: config.camera.sprintMultiplier,
        jumpHeightM: config.camera.jumpHeightM,
        capsuleRadiusM: config.camera.capsuleRadiusM,
        mouseSensitivity: config.camera.mouseSensitivity,
      },
    });

    // 4) Boxes: meters → scene units via the (new) scale.
    boxManager.clear();
    editor.select(null);
    const u = 1 / settings.world.scale;
    for (const b of config.boxes) {
      boxManager.add({
        pos: new THREE.Vector3(b.pos[0] * u, b.pos[1] * u, b.pos[2] * u),
        size: new THREE.Vector3(b.size[0] * u, b.size[1] * u, b.size[2] * u),
        rotY: b.rotY,
        kind: b.kind,
      });
    }
    panel.setBoxCount(boxManager.count);

    // 5) Views + spawn into the presets panel.
    presets.setViews(config.views);
    presets.setSpawn(config.spawn);

    // 6) Snap to the spawn view (instant — the config defines the start).
    if (config.spawn) goToPose(config.spawn, true);

    // The pivot may have moved with the model transform — resync the UI.
    syncModelPanel();
    presets.setMoveMode(controls.mode);
  }

  /** Assemble the current app state into a config and download it. */
  function saveConfig(): void {
    if (!sceneInfo) {
      hud.toast("Load a splat file first — a config is tied to one", "info");
      return;
    }
    const scale = settings.world.scale;
    const camera: ConfigCamera = {
      lensMm: settings.camera.lensMm,
      hFovDeg: hFovFromLens(settings.camera.lensMm),
      eyeHeightM: settings.camera.eyeHeightM,
      crouchHeightM: settings.camera.crouchHeightM,
      walkSpeedMps: settings.camera.walkSpeedMps,
      sprintMultiplier: settings.camera.sprintMultiplier,
      jumpHeightM: settings.camera.jumpHeightM,
      capsuleRadiusM: settings.camera.capsuleRadiusM,
      mouseSensitivity: settings.camera.mouseSensitivity,
    };
    const boxes: ConfigBox[] = boxManager.boxes.map((b) => ({
      pos: [b.pos.x * scale, b.pos.y * scale, b.pos.z * scale],
      size: [b.size.x * scale, b.size.y * scale, b.size.z * scale],
      rotY: b.rotY,
      kind: b.kind,
    }));
    const t = viewer.getModelTransform();
    const deg = (r: number) => (r * 180) / Math.PI;
    const model: ConfigModel = {
      offset: [t.offset[0] * scale, t.offset[1] * scale, t.offset[2] * scale],
      pivot: [t.pivot[0] * scale, t.pivot[1] * scale, t.pivot[2] * scale],
      rot: { x: deg(t.rot.x), y: deg(t.rot.y), z: deg(t.rot.z) },
      scale: t.scale,
    };
    const config = buildConfig({
      scene: {
        name: sceneInfo.name,
        size: sceneInfo.size,
      },
      world: {
        scale: settings.world.scale,
        flip: settings.world.flip,
        showGrid: settings.world.showGrid,
        showPivotMarker: settings.world.showPivotMarker,
      },
      model,
      camera,
      mode: controls.mode,
      spawn: presets.getSpawn(),
      showBoxes: settings.boxes.showBoxes,
      views: presets.getViews(),
      boxes,
    });
    downloadConfig(config, sceneInfo.name);
    hud.toast(
      `Saved ${configFileName(sceneInfo.name)} — drop it with the PLY to restore this setup`,
      "ok",
      6000,
    );
  }

  async function loadSplat(file: File): Promise<void> {
    if (loading) {
      hud.toast("A file is already loading — one moment", "info");
      return;
    }
    // Strict view gate: view mode renders only configured scenes. A model
    // that arrives without a config is accepted but never rendered — the
    // card asks for its .gs.json (or a switch to EDIT, which renders it).
    if (appMode === "view" && !pendingConfig) {
      pendingSplatFile = file;
      hud.setSplatPending(file);
      controls.lockEnabled = false;
      hud.toast(
        `${file.name} accepted — no config: drop ${configFileName(file.name)} to start`,
        "info",
        8000,
      );
      return;
    }

    loading = true;
    hud.setProgress(0.03, `Reading ${file.name}…`);
    try {
      const info = await viewer.loadSplat(file, (f) =>
        hud.setProgress(0.03 + f * 0.97, `Decoding ${file.name}…`),
      );
      sceneInfo = { name: info.fileName, size: file.size };
      hud.setFile({
        name: info.fileName,
        size: info.fileSize,
        splatCount: info.splatCount,
      });
      hud.toast(
        `Loaded ${info.fileName} · ${formatCount(info.splatCount)} splats`,
        "ok",
      );

      // A config that arrived with/before this file (same-time drop) is
      // authoritative: apply it BEFORE the auto align/frame/spawn-capture,
      // so the saved placement (including the flip) is what the scene
      // settles on. Without one, build the default walkable setup.
      const hadPendingConfig = pendingConfig !== null;
      tryApplyPending();
      if (!hadPendingConfig) {
        // Align the model to the ground and frame the content (ignores strays)
        viewer.alignGround();
        const contentBox = viewer.contentBoxInWorld();
        if (contentBox) autoFitCamera(viewer.camera, contentBox);
        controls.syncFromCamera();
        // Boxes/views were placed for the previous scene; the new floor is
        // unknown.
        boxManager.clear();
        editor.select(null);
        panel.setBoxCount(0);
        presets.setViews([]);
        presets.setSpawn(null);
        // Capture the spawn view — the frame-model pose (auto, key 0).
        presets.captureSpawn();
        clampPlayerToScene();
      }

      // Movement: the config says; else view walks, edit flies.
      const moveMode = activeConfig?.mode ?? (appMode === "view" ? "walk" : "fly");
      controls.setMode(moveMode);
      hud.setMode(controls.mode);

      // Scene is configured — lift any gates (pointer lock, resume card).
      controls.lockEnabled = !viewGateActive() && !pivotPicking;
      hud.setLocked(controls.locked);
      syncModelPanel();

      // The scene is set up and framed — play the materialization reveal.
      startReveal();
    } catch (err) {
      console.error(err);
      const message = err instanceof Error ? err.message : String(err);
      hud.toast(`Couldn't load ${file.name}: ${message}`, "error", 8000);
    } finally {
      loading = false;
      hud.setProgress(null);
    }
  }

  // A pending config may have survived an accidental reload.
  const restoredConfig = restorePending();
  if (restoredConfig) {
    hud.toast(
      `Stored config for ${restoredConfig.scene.name} — drop that file to apply it`,
      "info",
      6000,
    );
  }

  let last = 0;
  viewer.renderer.setAnimationLoop((time: number) => {
    const dt = last ? Math.min((time - last) / 1000, 0.1) : 0;
    last = time;
    if (camTransition) stepCamTransition(time);
    controls.update(dt);
    // The reveal rides on top of the controller's pose: it writes the
    // opacity/falloff/camera-offset sinks after the controller has placed the
    // camera, then the scene renders.
    reveal.update(dt, revealSinks);
    editor.update(dt);
    viewer.render();
    hud.tickFps(dt);
  });
}

try {
  main();
} catch (err) {
  console.error(err);
  const div = document.createElement("div");
  div.style.cssText =
    "position:fixed;inset:0;display:flex;align-items:center;justify-content:center;color:#ef6a5e;font-family:monospace;font-size:13px;white-space:pre-wrap;";
  div.textContent = `Failed to start:\n${
    err instanceof Error ? err.stack ?? err.message : String(err)
  }`;
  document.body.append(div);
}
