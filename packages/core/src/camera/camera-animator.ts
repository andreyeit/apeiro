import type { Camera, CameraChangeSource, CameraState } from './camera';
import type { Box } from '../geometry/box';
import { clamp } from '../geometry/numbers';
import type { Vec2 } from '../geometry/vector';

export interface FrameScheduler {
  request(callback: (now: number) => void): number;
  cancel(handle: number): void;
}

const defaultScheduler: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

export interface CameraAnimatorOptions {
  /** Time for the camera to cover half the remaining distance. Smaller = snappier. */
  halfLifeMs?: number;
  scheduler?: FrameScheduler;
}

/** Options of `CameraAnimator.animateTo`. */
export interface CameraMoveOptions {
  /** Screen point that stays put while zooming (default: the middle of the view). */
  anchor?: Vec2;
  /**
   * Fixed duration in ms, eased in and out; runs even when the smooth camera is off.
   * Without it the camera glides there like a zoom (when `enabled`) or jumps.
   */
  duration?: number;
  /** Reported to the camera's listeners for every step (default `api`). */
  source?: CameraChangeSource;
}

/** What the animator does: glide toward a target that can move, or a timed transition. */
type Motion =
  | { kind: 'smooth'; target: CameraState }
  | { kind: 'timed'; from: CameraState; to: CameraState; elapsed: number; duration: number };

/** Slow start and end, fast middle. */
const easeInOut = (progress: number): number =>
  progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;

/**
 * Smooth camera on top of `Camera`. When `enabled`, zoom/pan requests move a target
 * and the camera eases toward it each frame (exponential smoothing, frame-rate
 * independent). When disabled, requests apply immediately, so callers can always
 * go through the animator.
 *
 * Zoom keeps the world point under the zoom anchor fixed during the whole animation,
 * not only at the end, so zooming at the cursor doesn't "swim".
 *
 * `animateTo` with a `duration` is a timed transition instead: the world point under the
 * anchor moves evenly and the zoom changes evenly in its logarithm (each doubling takes
 * the same time), eased in and out.
 */
export class CameraAnimator {
  enabled = false;
  halfLifeMs: number;
  private motion: Motion | null = null;
  /** Who asked for the running animation: passed to the camera with each step. */
  private motionSource: CameraChangeSource = 'api';
  /** Screen point that stays fixed while zooming. */
  private anchor: Vec2 = { x: 0, y: 0 };
  private frame = 0;
  private lastFrameTime = 0;
  private readonly scheduler: FrameScheduler;

  constructor(
    private readonly camera: Camera,
    options: CameraAnimatorOptions = {},
  ) {
    this.halfLifeMs = options.halfLifeMs ?? 80;
    this.scheduler = options.scheduler ?? defaultScheduler;
  }

  get animating(): boolean {
    return this.motion !== null;
  }

  /** Who asked for the running animation; null when the camera is still. */
  get source(): CameraChangeSource | null {
    return this.motion ? this.motionSource : null;
  }

  /** Zooms by `factor` around a screen point. */
  zoomAt(anchor: Vec2, factor: number, source: CameraChangeSource = 'api'): void {
    if (!this.enabled) {
      this.stop();
      this.camera.zoomAt(anchor, this.camera.zoom * factor, source);
      return;
    }
    const from = this.base();
    const zoom = clamp(from.zoom * factor, this.camera.minZoom, this.camera.maxZoom);
    // World point under the anchor in the target state stays under the anchor.
    const worldX = from.x + anchor.x / from.zoom;
    const worldY = from.y + anchor.y / from.zoom;
    this.anchor = anchor;
    this.glide({ zoom, x: worldX - anchor.x / zoom, y: worldY - anchor.y / zoom }, source);
  }

  /** Moves the view by a screen-space delta. */
  panBy(deltaX: number, deltaY: number, source: CameraChangeSource = 'api'): void {
    if (!this.enabled) {
      this.stop();
      this.camera.panBy(deltaX, deltaY, source);
      return;
    }
    const from = this.base();
    this.glide({ ...from, x: from.x - deltaX / from.zoom, y: from.y - deltaY / from.zoom }, source);
  }

  /**
   * Continues a released drag with its velocity (screen px per second), decaying
   * smoothly. The distance matches the velocity at release for this half-life.
   */
  fling(velocityX: number, velocityY: number, source: CameraChangeSource = 'api'): void {
    if (!this.enabled) return;
    const timeConstant = this.halfLifeMs / 1000 / Math.LN2; // of the decay, seconds
    if (Math.hypot(velocityX, velocityY) * timeConstant < 2) return; // not worth a frame
    this.panBy(velocityX * timeConstant, velocityY * timeConstant, source);
  }

  /**
   * Moves to a state: in `duration` ms, else gliding (when enabled) or at once. A zoom
   * beyond the camera's limits is clamped around the anchor.
   */
  animateTo(state: Partial<CameraState>, options: CameraMoveOptions = {}): void {
    const current = this.camera.getState();
    const next = { ...current, ...state };
    const source = options.source ?? 'api';
    this.anchor = options.anchor ?? {
      x: this.camera.viewportWidth / 2,
      y: this.camera.viewportHeight / 2,
    };
    const duration = options.duration;
    if (duration !== undefined && Number.isFinite(duration) && duration > 0) {
      const target = this.reachable(next);
      if (!target) return;
      this.motionSource = source;
      this.motion = { kind: 'timed', from: current, to: target, elapsed: 0, duration };
      this.schedule();
      return;
    }
    if (!this.enabled || duration !== undefined) {
      this.stop();
      const target = this.reachable(next);
      if (target) this.camera.set(target, source);
      return;
    }
    this.glide(next, source);
  }

  /** Fits a world box into the viewport (animated when enabled). */
  fitBox(box: Box, padding = 32, source: CameraChangeSource = 'api'): void {
    this.animateTo(this.camera.fitState(box, padding), { source });
  }

  /** Stops where the camera is now (e.g. when the user grabs the canvas). */
  stop(): void {
    this.motion = null;
    if (this.frame) this.scheduler.cancel(this.frame);
    this.frame = 0;
  }

  /** Advances the animation by `elapsedMs`. Exposed for tests; normally driven by the scheduler. */
  step(elapsedMs: number): void {
    const motion = this.motion;
    if (!motion) return;
    if (motion.kind === 'timed') {
      motion.elapsed += elapsedMs;
      const progress = Math.min(1, motion.elapsed / motion.duration);
      if (progress >= 1) this.motion = null;
      this.camera.set(
        progress >= 1 ? motion.to : this.between(motion.from, motion.to, easeInOut(progress)),
        this.motionSource,
      );
      return;
    }
    const target = motion.target;
    const blend = 1 - Math.pow(0.5, elapsedMs / this.halfLifeMs);
    let next = this.between(this.camera.getState(), target, blend);
    // Close enough (sub-pixel on screen): land exactly.
    const done =
      Math.abs(Math.log(target.zoom / next.zoom)) < 1e-4 &&
      Math.abs(next.x - target.x) * next.zoom < 0.25 &&
      Math.abs(next.y - target.y) * next.zoom < 0.25;
    if (done) {
      next = target;
      this.motion = null;
    }
    this.camera.set(next, this.motionSource);
  }

  /** Where a new relative request (zoom, pan) starts from: the glide's target, else the camera. */
  private base(): CameraState {
    return this.motion?.kind === 'smooth' ? this.motion.target : this.camera.getState();
  }

  /**
   * The state `blend` (0..1) of the way from `from` to `to`: the zoom evenly in its
   * logarithm, the world point under the anchor in a straight line, and the camera placed
   * so that point stays under the anchor.
   */
  private between(from: CameraState, to: CameraState, blend: number): CameraState {
    const zoom = Math.exp(Math.log(from.zoom) + (Math.log(to.zoom) - Math.log(from.zoom)) * blend);
    const anchor = this.anchor;
    const worldX = from.x + anchor.x / from.zoom;
    const worldY = from.y + anchor.y / from.zoom;
    const targetWorldX = to.x + anchor.x / to.zoom;
    const targetWorldY = to.y + anchor.y / to.zoom;
    return {
      zoom,
      x: worldX + (targetWorldX - worldX) * blend - anchor.x / zoom,
      y: worldY + (targetWorldY - worldY) * blend - anchor.y / zoom,
    };
  }

  /**
   * The state the camera can actually take for `requested`: the zoom within the camera's
   * limits, keeping the world point under the anchor where `requested` would put it. Null
   * for a NaN/Infinity request (it would keep an animation running forever).
   */
  private reachable(requested: CameraState): CameraState | null {
    if (![requested.x, requested.y, requested.zoom].every(Number.isFinite) || requested.zoom <= 0)
      return null;
    const zoom = clamp(requested.zoom, this.camera.minZoom, this.camera.maxZoom);
    if (zoom === requested.zoom) return requested;
    const anchor = this.anchor;
    const worldX = requested.x + anchor.x / requested.zoom;
    const worldY = requested.y + anchor.y / requested.zoom;
    return { zoom, x: worldX - anchor.x / zoom, y: worldY - anchor.y / zoom };
  }

  private glide(requested: CameraState, source: CameraChangeSource): void {
    const target = this.reachable(requested);
    if (!target) return;
    this.motionSource = source;
    this.motion = { kind: 'smooth', target };
    this.schedule();
  }

  private schedule(): void {
    if (this.frame) return;
    this.lastFrameTime = 0;
    const tick = (now: number) => {
      this.frame = 0;
      const elapsed = this.lastFrameTime ? Math.min(now - this.lastFrameTime, 64) : 16;
      this.lastFrameTime = now;
      this.step(elapsed);
      if (this.motion) this.frame = this.scheduler.request(tick);
    };
    this.frame = this.scheduler.request(tick);
  }
}
