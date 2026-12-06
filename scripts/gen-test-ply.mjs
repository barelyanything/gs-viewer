// Generates a synthetic gaussian splat PLY: a small room (floor, walls,
// ceiling, table) in real-world meters. Used for local testing — the app
// has no upload UI, so tests synthesize a drop from this file.
//
// Layout matches the standard 3DGS export:
//   x y z (float), scale_0..2 (float, LOG of size), rot_0..3 (float, w x y z),
//   opacity (float, logit), f_dc_0..2 (float). No f_rest (SH degree 0).
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "..", "public", "test", "room.ply");

const C0 = 0.28209479177387814; // SH DC constant
const props = [
  "x", "y", "z",
  "scale_0", "scale_1", "scale_2",
  "rot_0", "rot_1", "rot_2", "rot_3",
  "opacity",
  "f_dc_0", "f_dc_1", "f_dc_2",
];

const splats = []; // rows of 15 floats

const rand = mulberry32(1337);

/** Scatter `count` points inside a box with per-axis jitter. */
function box(
  cx, cy, cz, sx, sy, sz, count,
  color, { flatY = false, jitter = 0.5 } = {},
) {
  const [r, g, b] = color;
  for (let i = 0; i < count; i++) {
    const x = cx + (rand() * 2 - 1) * sx * (flatY ? 1 : jitter);
    const y = flatY ? cy : cy + (rand() * 2 - 1) * sy * jitter;
    const z = cz + (rand() * 2 - 1) * sz * (flatY ? 1 : jitter);
    // Splat scale: slightly flattened disks for surfaces, blobs for volume.
    const s = 0.02 + rand() * 0.035;
    const syal = flatY ? s * 0.35 : s;
    const [fx, fy, fz] = [
      0.5 + (r - 0.5) * (0.5 + rand() * 0.5),
      0.5 + (g - 0.5) * (0.5 + rand() * 0.5),
      0.5 + (b - 0.5) * (0.5 + rand() * 0.5),
    ];
    splats.push([
      x, y, z,
      Math.log(s), Math.log(syal), Math.log(s),
      1, 0, 0, 0, // rotation (w, x, y, z)
      Math.log((0.5 + rand() * 0.4) / (1 - (0.5 + rand() * 0.4))), // opacity logit ~0.5-0.9
      (fx - 0.5) / C0, (fy - 0.5) / C0, (fz - 0.5) / C0,
    ]);
  }
}

// Real-world geometry is authored +Y up (floor height 0 .. ceiling 3m) and
// then negated, because real 3DGS PLY exports use the COLMAP convention
// (-Y up) and the viewer applies the standard flip back to +Y up.
function up(y) {
  return -y;
}

// Room: 10m x 8m, 3m tall. Floor at real height 0.
box(0, up(0), 0, 5, 0, 4, 40_000, [0.55, 0.45, 0.34], { flatY: true }); // floor
box(0, up(3), 0, 5, 0, 4, 15_000, [0.85, 0.85, 0.88], { flatY: true }); // ceiling
box(0, up(1.5), -4, 5, 1.5, 0.07, 22_000, [0.72, 0.76, 0.8]); // north wall
box(0, up(1.5), 4, 5, 1.5, 0.07, 22_000, [0.72, 0.76, 0.8]); // south wall
box(-5, up(1.5), 0, 0.07, 1.5, 4, 18_000, [0.66, 0.72, 0.78]); // west wall
box(5, up(1.5), 0, 0.07, 1.5, 4, 18_000, [0.66, 0.72, 0.78]); // east wall

// Table: 1.6m x 0.8m top at 0.75m, four legs.
box(1.5, up(0.75), -1, 0.8, 0.03, 0.4, 8_000, [0.4, 0.28, 0.18], { flatY: true });
for (const [lx, lz] of [
  [0.85, -1.3], [2.15, -1.3], [0.85, -0.7], [2.15, -0.7],
]) {
  box(lx, up(0.375), lz, 0.04, 0.375, 0.04, 1_200, [0.35, 0.24, 0.15]);
}

// A few colored crates to spot-check later collision walls.
box(-2.5, up(0.4), 1.5, 0.4, 0.4, 0.4, 4_000, [0.8, 0.5, 0.2]);
box(-3.6, up(0.4), 1.5, 0.4, 0.4, 0.4, 4_000, [0.2, 0.6, 0.5]);
box(-2.5, up(1.2), 1.5, 0.4, 0.4, 0.4, 4_000, [0.6, 0.3, 0.7]);

// ----------------------------------------------------------------- assemble

const n = splats.length;
const header = [
  "ply",
  "format binary_little_endian 1.0",
  `element vertex ${n}`,
  ...props.map((p) => `property float ${p}`),
  "end_header",
].join("\n") + "\n";

const dataBuf = new ArrayBuffer(n * props.length * 4);
const f32 = new Float32Array(dataBuf);
for (let i = 0; i < n; i++) {
  for (let p = 0; p < props.length; p++) f32[i * props.length + p] = splats[i][p];
}

const buffer = Buffer.concat([Buffer.from(header), Buffer.from(dataBuf)]);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, buffer);
console.log(
  `Wrote ${OUT} — ${n} splats, ${(buffer.length / 1e6).toFixed(1)} MB`,
);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
