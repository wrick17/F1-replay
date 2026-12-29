import { expect, test } from "bun:test";
import {
  createReplayQuality3D,
  replayPixelRatio3D,
} from "../../src/modules/replay/utils/replayQuality3d.util";

/** Runs for some seconds with frames that take `cost(ratio)` ms at the current resolution. */
const run = (
  quality: ReturnType<typeof createReplayQuality3D>,
  seconds: number,
  cost: (ratio: number, frame: number) => number,
) => {
  const size = { width: 1920, height: 1080, pixelRatio: 2 };
  const seen = [quality.step];
  for (let time = 0, frame = 0; time < seconds * 1000; frame++) {
    const interval = cost(replayPixelRatio3D(size, quality.step), frame);
    time += interval;
    if (quality.sample(interval)) seen.push(quality.step);
  }
  return seen;
};

test("the drawing buffer is capped on 4K and 5K screens and untouched on small ones", () => {
  for (const [width, height, pixelRatio] of [[1920, 1080, 2], [2560, 1440, 2], [3840, 2160, 1]]) {
    const ratio = replayPixelRatio3D({ width, height, pixelRatio }, 0);
    expect(width * height * ratio ** 2).toBeCloseTo(5e6, 0);
  }
  expect(replayPixelRatio3D({ width: 1920, height: 1080, pixelRatio: 1 }, 0)).toBe(1);
  expect(replayPixelRatio3D({ width: 390, height: 844, pixelRatio: 3 }, 0)).toBe(2);
});

test("slow frames lower the resolution even when some of them are fast", () => {
  // Alternating 12 and 32 ms is 45 frames per second.
  const quality = createReplayQuality3D();
  expect(run(quality, 1.5, (_, frame) => (frame % 2 ? 32 : 12))).toEqual([0, 1]);
});

test("a weak graphics chip settles at a step that holds 60 frames per second", () => {
  const quality = createReplayQuality3D();
  const cost = (ratio: number) => Math.max(16.7, 38 * (ratio / 1.553) ** 2);
  run(quality, 6, cost);
  expect(quality.step).toBe(3);
});

test("steady 60 Hz with an odd late frame keeps the best quality", () => {
  const quality = createReplayQuality3D();
  expect(run(quality, 30, (_, frame) => (frame % 40 ? 16.7 : 33.4))).toEqual([0]);
});

test("a 30 Hz limit that resolution cannot help keeps the sharp picture", () => {
  const quality = createReplayQuality3D();
  expect(run(quality, 12, () => 33.3)).toEqual([0, 1, 2, 3, 4, 0]);
});

test("quality returns after the load is gone, and idle gaps are ignored", () => {
  const quality = createReplayQuality3D();
  run(quality, 1.5, () => 25);
  expect(quality.step).toBe(1);
  expect(quality.sample(5000)).toBe(false);
  expect(run(quality, 11, () => 16.7)).toEqual([1, 0]);
});

test("a scene that grows heavier at the lowest step stays there", () => {
  const quality = createReplayQuality3D();
  run(quality, 8, (ratio) => 8 + 16 * (ratio / 1.553) ** 2 + 8);
  expect(quality.step).toBe(4);
  run(quality, 5, (ratio) => 30 + 40 * (ratio / 1.553) ** 2);
  expect(quality.step).toBe(4);
});

/** Frame times on a 120 Hz screen: whole refreshes, whose mean is the time a frame takes. */
const at120 = (ms: number, frame: number) => {
  const refresh = 1000 / 120;
  return Math.ceil(((frame + 1) * ms) / refresh) * refresh - Math.ceil((frame * ms) / refresh) * refresh;
};

test("a 120 Hz screen gets even frames for a little sharpness, but no more than that", () => {
  const light = createReplayQuality3D();
  run(light, 3, (ratio, frame) => at120(Math.max(8.34, 11 * (ratio / 1.553) ** 2), frame));
  expect(light.step).toBe(1);
  // About 75 frames per second at best: smoother than before, and still sharp enough.
  const heavy = createReplayQuality3D();
  run(heavy, 9, (ratio, frame) => at120(6 + 9 * (ratio / 1.553) ** 2, frame));
  expect(heavy.step).toBe(2);
});
