/**
 * The on-load "materialization wave".
 *
 * When a scene first appears it does not just pop in — it *assembles* out of
 * a haze of pale, sparse points that fill in color and density as a wave
 * rolls outward from the viewer. The whole thing reads as one cinematic
 * entrance: the environment "appears" around the viewer.
 *
 * The effect lives in the splat vertex shader (see `wave-shader.ts`): each
 * splat's color is desaturated and faded by a smoothstep band whose radius
 * sweeps outward from the camera. This module owns the clock and the wave's
 * shape — it reports a single wave state; the app supplies the sink that
 * writes it to the scene, so this module stays decoupled from the scene graph
 * and the movement controller.
 */

/** Cubic ease-out: fast start, soft landing. */
function easeOut(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export interface RevealSinks {
  /**
   * Write the wave state to the scene. The controller reports radius/softness
   * as fractions of the content extent; the app converts to scene units.
   */
  setWave: (radius: number, softness: number, white: number) => void;
}

export interface RevealOptions {
  /** Total length of the reveal, seconds. */
  duration?: number;
  /**
   * The wave's softness (the width of the reveal band, as a fraction of the
   * radius). Larger = softer edge.
   */
  softness?: number;
  /**
   * The wave radius at the end of the reveal, as a fraction of the content
   * extent. The wave sweeps from 0 to this value.
   */
  maxRadius?: number;
}

const DEFAULTS: Required<RevealOptions> = {
  duration: 2.6,
  softness: 0.35,
  maxRadius: 1.2,
};

/**
 * Drives the reveal animation. Owns a private clock; the app calls
 * `update(dt, sinks)` once per rendered frame.
 */
export class RevealController {
  private readonly opts: Required<RevealOptions>;
  private t = 0;
  private active = false;

  constructor(opts: RevealOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  get isActive(): boolean {
    return this.active;
  }

  /** 0..1 progress of the current reveal (1 when idle/finished). */
  get progress(): number {
    return this.active ? this.t : 1;
  }

  /**
   * Begin (or restart) the reveal and snap to its opening frame: the wave is
   * at the viewer (nothing revealed yet) and fully white. Doing this here
   * (rather than waiting for the first update) avoids a one-frame flash of the
   * finished scene before the reveal starts.
   */
  start(sinks: RevealSinks): void {
    this.t = 0;
    this.active = true;
    sinks.setWave(0, this.opts.softness, 1);
  }

  /**
   * Skip to the end: report the normal state once so the app can restore it.
   * Used when the user takes an action (e.g. opens settings) mid-reveal.
   */
  skip(sinks: RevealSinks): void {
    this.active = false;
    this.t = 1;
    sinks.setWave(this.opts.maxRadius, this.opts.softness, 0);
  }

  /**
   * Advance the reveal by `dt` seconds and report the resulting values.
   * Returns true while the reveal is still running.
   */
  update(dt: number, sinks: RevealSinks): boolean {
    if (!this.active) return false;

    this.t = Math.min(1, this.t + dt / this.opts.duration);
    const raw = this.t;

    // The wave radius grows linearly (sweeps out at a steady pace); the white
    // eases out a little faster (color fills in just before the edge clears).
    const radius = raw * this.opts.maxRadius;
    const white = 1 - easeOut(clamp01(raw / 0.8));
    sinks.setWave(radius, this.opts.softness, white);

    if (raw >= 1) {
      this.active = false;
      return false;
    }
    return true;
  }
}