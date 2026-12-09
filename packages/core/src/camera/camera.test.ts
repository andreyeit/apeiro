import { describe, expect, test } from 'vitest';
import { Camera, CameraAnimator, type FrameScheduler } from '../index';

/** Runs frames by hand, 16 ms apart. */
function manualScheduler() {
  let pending: ((now: number) => void) | null = null;
  let now = 0;
  const scheduler: FrameScheduler = {
    request(callback) {
      pending = callback;
      return 1;
    },
    cancel() {
      pending = null;
    },
  };
  const run = (frames: number) => {
    for (let frame = 0; frame < frames && pending; frame++) {
      const callback = pending;
      pending = null;
      now += 16;
      callback(now);
    }
  };
  return { scheduler, run, idle: () => pending === null };
}

describe('Camera', () => {
  test('validates configured zoom step and wheel sensitivity', () => {
    const camera = new Camera({ zoomStep: 1.1, wheelZoomSensitivity: 0.5 });
    expect(camera.zoomStep).toBe(1.1);
    expect(camera.wheelZoomSensitivity).toBe(0.5);
    expect(new Camera().zoomStep).toBe(1.25);
    expect(new Camera().wheelZoomSensitivity).toBe(1);
    expect(new Camera({ zoomStep: 1 }).zoomStep).toBe(1);
    for (const zoomStep of [0, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => new Camera({ zoomStep })).toThrow('zoomStep');
    for (const wheelZoomSensitivity of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => new Camera({ wheelZoomSensitivity })).toThrow('wheelZoomSensitivity');
  });
  test('maps between screen and world', () => {
    const camera = new Camera();
    camera.setViewport(800, 600);
    camera.set({ x: 100, y: 50, zoom: 2 });
    expect(camera.screenToWorld({ x: 20, y: 10 })).toEqual({ x: 110, y: 55 });
    expect(camera.worldToScreen({ x: 110, y: 55 })).toEqual({ x: 20, y: 10 });
    expect(camera.viewportBounds()).toEqual({ minX: 100, minY: 50, maxX: 500, maxY: 350 });
  });

  test('zooms around an anchor, clamps zoom and ignores non-finite states', () => {
    const camera = new Camera({ minZoom: 0.5, maxZoom: 4 });
    camera.setViewport(400, 400);
    const before = camera.screenToWorld({ x: 100, y: 100 });
    camera.zoomAt({ x: 100, y: 100 }, 2);
    const after = camera.screenToWorld({ x: 100, y: 100 });
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
    camera.set({ zoom: 100 });
    expect(camera.zoom).toBe(4);
    camera.set({ x: Number.NaN });
    expect(Number.isFinite(camera.x)).toBe(true);
    expect(() => new Camera({ minZoom: 2, maxZoom: 1 })).toThrow();
  });

  test('fits a box and pans by screen deltas', () => {
    const camera = new Camera();
    camera.setViewport(200, 100);
    camera.fitBox({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, 0);
    expect(camera.zoom).toBe(1);
    expect(camera.x).toBe(-50);
    camera.panBy(10, 0);
    expect(camera.x).toBe(-60);
  });

  test('notifies subscribers once per change', () => {
    const camera = new Camera();
    let calls = 0;
    const unsubscribe = camera.subscribe(() => calls++);
    camera.set({ x: 1 });
    camera.set({ x: 1 });
    unsubscribe();
    camera.set({ x: 2 });
    expect(calls).toBe(1);
  });
});

describe('CameraAnimator', () => {
  test('applies requests at once while disabled', () => {
    const camera = new Camera();
    camera.setViewport(100, 100);
    const animator = new CameraAnimator(camera);
    animator.panBy(10, 0);
    expect(camera.x).toBe(-10);
  });

  test('eases toward the target and lands on it', () => {
    const camera = new Camera();
    camera.setViewport(100, 100);
    const { scheduler, run, idle } = manualScheduler();
    const animator = new CameraAnimator(camera, { scheduler });
    animator.enabled = true;
    animator.zoomAt({ x: 50, y: 50 }, 2);
    expect(animator.animating).toBe(true);
    run(3);
    expect(camera.zoom).toBeGreaterThan(1);
    expect(camera.zoom).toBeLessThan(2);
    run(200);
    expect(idle()).toBe(true);
    expect(camera.zoom).toBe(2);
    // The anchor kept its world point.
    expect(camera.screenToWorld({ x: 50, y: 50 })).toEqual({ x: 50, y: 50 });
  });

  test('stop leaves the camera where it is', () => {
    const camera = new Camera();
    const { scheduler, run } = manualScheduler();
    const animator = new CameraAnimator(camera, { scheduler });
    animator.enabled = true;
    animator.panBy(100, 0);
    run(2);
    const x = camera.x;
    animator.stop();
    run(10);
    expect(camera.x).toBe(x);
    expect(animator.animating).toBe(false);
  });

  test('reports who moved the camera, also for each animated step', () => {
    const camera = new Camera();
    const sources: string[] = [];
    camera.subscribe((_, source) => sources.push(source));
    camera.setViewport(100, 100);
    camera.set({ x: 5 });
    camera.panBy(1, 0, 'user');
    const { scheduler, run } = manualScheduler();
    const animator = new CameraAnimator(camera, { scheduler });
    animator.enabled = true;
    animator.zoomAt({ x: 0, y: 0 }, 2, 'user');
    expect(animator.source).toBe('user');
    run(200);
    expect(animator.source).toBeNull();
    expect(sources.slice(0, 3)).toEqual(['resize', 'api', 'user']);
    expect(new Set(sources.slice(3))).toEqual(new Set(['user']));
  });

  test('moves in a fixed time, zooming evenly in the logarithm', () => {
    const camera = new Camera();
    camera.setViewport(100, 100);
    const { scheduler, run, idle } = manualScheduler();
    const animator = new CameraAnimator(camera, { scheduler });
    const sources = new Set<string>();
    camera.subscribe((_, source) => sources.add(source));
    // Runs although the smooth camera is off: the duration was asked for.
    animator.animateTo({ x: 950, y: 950, zoom: 4 }, { duration: 160 });
    run(5); // 80 ms: halfway in time, and the ease is symmetric
    expect(camera.zoom).toBeCloseTo(2, 6);
    const center = camera.screenToWorld({ x: 50, y: 50 });
    expect(center.x).toBeCloseTo((50 + 962.5) / 2, 6);
    run(5);
    expect(idle()).toBe(true);
    expect(camera.getState()).toEqual({ x: 950, y: 950, zoom: 4 });
    expect(sources).toEqual(new Set(['api']));
  });

  test('a zoom beyond the limits stays centered where it was asked', () => {
    const camera = new Camera({ maxZoom: 2 });
    camera.setViewport(100, 100);
    const { scheduler, run } = manualScheduler();
    const animator = new CameraAnimator(camera, { scheduler });
    // Centered on (100, 100) at zoom 10.
    animator.animateTo({ x: 95, y: 95, zoom: 10 }, { duration: 32 });
    run(5);
    expect(camera.zoom).toBe(2);
    expect(camera.screenToWorld({ x: 50, y: 50 })).toEqual({ x: 100, y: 100 });
  });

  test('a user request takes over a timed move', () => {
    const camera = new Camera();
    camera.setViewport(100, 100);
    const { scheduler, run } = manualScheduler();
    const animator = new CameraAnimator(camera, { scheduler });
    animator.animateTo({ x: 1000 }, { duration: 1000, source: 'follow' });
    run(2);
    animator.panBy(10, 0, 'user');
    expect(animator.animating).toBe(false);
    run(100);
    expect(camera.x).toBeLessThan(500);
  });
});
