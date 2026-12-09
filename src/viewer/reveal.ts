/**
 * The on-load "materialization" reveal.
 *
 * When a scene first appears it does not just pop in — it *assembles* out of
 * a dark, out-of-focus haze and then snaps into sharpness, while the camera
 * eases the last few percent into its framed pose. The whole thing reads as
 * one cinematic entrance: the environment "appears" around the viewer.
 *
 * Three channels, each on its own rate so they don't march in lockstep
 * (which would look mechanical):
 *
 *   - opacity  0 → 1        (ease-out: appears quickly, then settles)
 *   - focus    soft → sharp  (ease-out: the haze clears and snaps sharp)
 *   - camera   pull → 0      (ease-in-out: a slow, subtle settle)
 *
 * The "focus" channel drives the renderer's Gaussian `falloff`: a low value
 * makes every splat a flat, soft-edged blob (an out-of-focus haze), and
 * easing it back to 1 restores the sharp, defined Gaussian. (`blurAmount`
 * was considered first, but it is cancelled out by the shader's alpha
 * compensation, so it produces almost no visible change.)
 *
 * The controller only *reports* the values; the app supplies the sinks
 * that write them (splat opacity, renderer falloff, a temporary camera
 * offset), so this module stays decoupled from the scene graph and the
 * movement controller. When idle it is a no-op, leaving the scene at its
 * normal (fully opaque, sharp) state.
 */

/** Cubic ease-out: fast start, soft landing. */
function easeOut(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

/** Smoothstep ease-in-out for the camera settle. */
function easeInOut(t: number): number {
  return t * t * (3 - 2 * t);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export interface RevealSinks {
  setOpacity: (v: number) => void;
  /**
   * Gaussian kernel falloff (0 = flat/soft blobs, 1 = normal sharp Gaussian).
   * Driving this low produces the "out of focus" haze.
   */
  setFalloff: (v: number) => void;
  /**
   * Backward camera offset as a fraction of the remaining pull (1 = full
   * pull-back, 0 = framed). The app converts it to a scene-unit offset.
   */
  setCameraPull: (fraction: number) => void;
}

export interface RevealOptions {
  /** Total length of the reveal, seconds. */
  duration?: number;
  /**
   * The "soft" start of the focus channel (the out-of-focus haze). The
   * renderer's normal falloff is 1; this is the minimum it eases back from.
   */
  softFalloff?: number;
  /**
   * Peak backward camera offset as a fraction of the content extent.
   * 0 disables the camera settle.
   */
  cameraPull?: number;
}

const DEFAULTS: Required<RevealOptions> = {
  duration: 2.6,
  softFalloff: 0.15,
  cameraPull: 0.06,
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
   * Begin (or restart) the reveal and snap to its opening frame: fully
   * transparent, fully out of focus, camera at the peak of the pull-back.
   * Doing this here (rather than waiting for the first update) avoids a
   * one-frame flash of the finished scene before the reveal starts.
   */
  start(sinks: RevealSinks): void {
    this.t = 0;
    this.active = true;
    sinks.setOpacity(0);
    sinks.setFalloff(this.opts.softFalloff);
    sinks.setCameraPull(this.opts.cameraPull);
  }

  /**
   * Skip to the end: report the normal state once so the app can restore it.
   * Used when the user takes an action (e.g. opens settings) mid-reveal.
   */
  skip(sinks: RevealSinks): void {
    this.active = false;
    this.t = 1;
    sinks.setOpacity(1);
    sinks.setFalloff(1);
    sinks.setCameraPull(0);
  }

  /**
   * Advance the reveal by `dt` seconds and report the resulting values.
   * Returns true while the reveal is still running.
   */
  update(dt: number, sinks: RevealSinks): boolean {
    if (!this.active) return false;

    this.t = Math.min(1, this.t + dt / this.opts.duration);
    const raw = this.t;

    // Opacity eases out (appears quickly), focus eases out (snaps sharp),
    // camera eases in-out (a slow settle). Slightly different rates per
    // channel keep the motion from looking like a single slider.
    const opacity = easeOut(clamp01(raw / 0.85));
    const focus = easeOut(clamp01(raw / 0.9));
    sinks.setOpacity(opacity);
    // The falloff eases from the soft start up to the normal sharp value.
    sinks.setFalloff(
      this.opts.softFalloff + (1 - this.opts.softFalloff) * focus,
    );
    sinks.setCameraPull(this.opts.cameraPull * (1 - easeInOut(raw)));

    if (raw >= 1) {
      this.active = false;
      return false;
    }
    return true;
  }
}