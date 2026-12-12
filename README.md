# gs-viewer

A first-person Gaussian-splat viewer — one static page, two modes:

- **View** (default): render and walk a *configured* scene. A scene is a splat file plus its
  `.gs.json` config; view mode renders nothing until it has both.
- **Edit** (`?edit`, or the mode pill top-right): the authoring tool — place and orient the
  model, draw the boxes, set the spawn, then save the whole setup as the scene's config file.

Built with Vite + TypeScript + [three.js](https://threejs.org) +
[`@sparkjsdev/spark`](https://www.npmjs.com/package/@sparkjsdev/spark) (splat decoding/sorting/SH).

## The view/edit split

| | **View** (default) | **Edit** (`?edit`) |
| --- | --- | --- |
| For | Walking a finished scene | Building one |
| Needs | The splat **and** its `.gs.json` | Just the splat |
| Model | Renders exactly as the config saved it | Pivot (meters) + flip + align/frame actions |
| Movement | The config's mode (walk if unset) | Walk/fly freely |
| Boxes & presets | Jump to saved views (0–9) | Full box editor, spawn, save config |
| Settings panel | Hidden | Gear ⚙ (Avatar / View / Model / Preset) |

Drop a model in view mode without its config and nothing renders — the file is accepted, the
scene stays black, and the center card asks for `<name>.gs.json` (or a switch to edit to
configure it from scratch). When the config arrives — or you switch to edit — the splat
decodes, the setup applies, and the materialization reveal plays.

The mode is URL-driven (`?edit` query param, back/forward works) so the whole app stays a
single static page on hosts like GitHub Pages.

## Features

- **FPS navigation** — pointer-lock mouse look; **walk** (gravity, collision, crouch, jump,
  sprint) and **fly** (free flight toward the camera's aim, no gravity).
- **Per-model transform** — the Model tab repositions the splat about a repositionable pivot
  (meters: type values, click the scene to place it, or center/reset/frame/align), so a
  mis-oriented phone-capture model lines up with the ground.
- **Explicit flip, no auto-flip** — models render exactly as exported. Exports that land
  upside-down get a one-click 180° flip (View tab); the flip is saved in the config, so old
  configs keep their look.
- **Fixed ground plane** — the ground grid stays at `y=0` no matter how the model is
  transformed; the model is positioned to align with it.
- **Box editor** — walls/floors as solid colliders (Tab to edit; in edit mode only), sample
  box set, collision solver.
- **Camera presets** — named views + spawn (keys 0–9 jump; the Preset tab captures them and
  switches walk/fly).
- **Per-scene config files** — one `.gs.json` carries the whole setup (world scale + flip,
  model transform, boxes, views, spawn, movement mode), matched to the splat by exact file
  size (a mismatch warns but still applies).

## Run

```sh
npm install
npm run dev        # dev server (default :5173)
npm run build      # typecheck + production bundle (dist/)
npm run preview    # serve the production build
```

The production build is fully static (relative asset paths) and deploys to
[barelyanything.github.io/gs-viewer](https://barelyanything.github.io/gs-viewer/).

## Controls

Rows marked *(edit)* are inert in view mode — the P press answers with a hint toast.

| Key | Action |
| --- | --- |
| Click | Lock pointer (look around) |
| WASD | Move (toward where the camera aims in fly mode) |
| Arrow keys | Rotate the camera (look up/down/left/right) |
| P | Toggle fly ↔ walk *(edit)* |
| E / Q | Up / down (fly) *(edit)* |
| Shift | Sprint — or speed up box resize/rotate *(edit)* |
| Ctrl | Crouch (walk) |
| Space | Jump (walk) |
| B | Insert a box (at the crosshair) *(edit)* |
| F | Pick up / drop the box in the crosshair *(edit)* |
| H / J | Thicker / thinner *(edit)* |
| I / O | Taller / shorter *(edit)* |
| K / L | Wider / narrower *(edit)* |
| , / . | Rotate box CCW / CW (stepless) *(edit)* |
| Del | Delete the carried/selected box *(edit)* |
| G | Show/hide collision boxes |
| Tab | Free-cursor box editor *(edit)* |
| 0–9 | Jump to saved view (0 = spawn) |
| H | Hide the hints strip |
| Esc | Release pointer / deselect / exit editor |

## Test data

The synthetic test room (`public/test/room.ply`, ~8.5 MB) is generated, not committed:

```sh
npm run gen:test-ply
```

It renders as a small room — a good smoke test for the model transform, movement modes and
config save/load.

## Notes

- **View mode is strict**: a splat without a config is accepted but never rendered — it is
  held until its `.gs.json` arrives (or you switch to edit, which renders it as-loaded).
- Models render as exported; the app never guesses orientation. Flip is explicit and
  per-scene.
- World scale (meters per scene unit) is interpretive: it never rescales the splat, only
  camera near/far, movement constants, box colliders and config values.
- The ground grid and pivot marker are per-session UI preferences (settings panel), not saved
  in the scene config.
