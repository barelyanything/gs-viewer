# gs-viewer

A first-person Gaussian-splat viewer — drop a `.ply`/`.sog`/`.spz`/`.splat`/`.ksplat`
file and walk or fly through it. Built with Vite + TypeScript + [three.js](https://threejs.org)
+ [`@sparkjsdev/spark`](https://www.npmjs.com/package/@sparkjsdev/spark) (splat decoding/sorting/SH).

## Features

- **FPS navigation** — pointer-lock mouse look; **fly mode** (default, free flight toward the
  camera's aim, no gravity) and **walk mode** (gravity, collision, crouch, jump, sprint).
- **Per-model transform** — rotate / scale / reposition the splat about a repositionable pivot
  (Model tab), so a mis-oriented phone-capture model can be aligned with the ground.
- **Fixed ground plane** — the ground grid stays at `y=0` no matter how the model is transformed;
  the model is positioned (Position offset) to align with it.
- **Box editor** — walls/floors as solid colliders (Tab to edit), sample box set, collision solver.
- **Camera presets** — named views + spawn, animated transitions, keys 1–9.
- **Per-scene config files** — save/restore the whole setup (world scale, model transform, boxes,
  views, spawn) as a `.gs.json` file matched to the splat by exact file size (a size mismatch
  warns but still applies).

## Run

```sh
npm install
npm run dev        # dev server (default :5173)
npm run build      # typecheck + production bundle (dist/)
npm run preview    # serve the production build
```

## Controls

| Key | Action |
| --- | --- |
| Click | Lock pointer (look around) |
| WASD | Move (toward where the camera aims in fly mode) |
| Arrow keys | Rotate the camera (look up/down/left/right) |
| P | Toggle fly ↔ walk |
| E / Q | Up / down (fly) |
| Shift | Sprint — or speed up box resize/rotate |
| Ctrl | Crouch (walk) |
| Space | Jump (walk) |
| B | Insert a box (at the crosshair) |
| F | Pick up / drop the box in the crosshair (rides with you) |
| H / J | Thicker / thinner |
| I / O | Taller / shorter |
| K / L | Wider / narrower |
| , / . | Rotate box CCW / CW (stepless) |
| Del | Delete the carried/selected box |
| G | Show/hide collision boxes |
| Tab | Free-cursor box editor |
| 1–9 | Jump to named view |
| Esc | Release pointer / deselect / exit editor |

The gear ⚙ opens the settings panel (Avatar / World / Model / Boxes / Views).

## Test data

The synthetic test room (`public/test/room.ply`, ~8.5 MB) is generated, not committed:

```sh
npm run gen:test-ply
```

It renders as a small room — a good smoke test for the model transform, movement modes and
config save/load.

## Notes

- World scale (m per scene unit) is interpretive: it never rescales the splat, only camera
  near/far, movement constants, box colliders and config values.
- The ground grid and pivot marker are per-session UI preferences (settings panel), not saved in
  the scene config.
