/** Share of the capped resolution, and contact shading, per quality step, best first. */
export const REPLAY_QUALITY_STEPS_3D = [
  { ratio: 1, occlusion: true },
  { ratio: 0.8, occlusion: true },
  { ratio: 0.8, occlusion: false },
  { ratio: 0.62, occlusion: false },
  { ratio: 0.48, occlusion: false },
];
/** Drawing cost grows with pixels, so a 4K or 5K screen gets the same picture, enlarged. */
const MAX_PIXELS = 5_000_000;
/** Mean frame times: 60 Hz screens draw every 16.7 ms at best, with an odd late frame. */
const SLOW_MS = 18;
const FAST_MS = 17.2;
/** The same for 120 Hz screens, worth one lower resolution step and the contact shading at most. */
const SMOOTH_SLOW_MS = 9;
const SMOOTH_FAST_MS = 8.6;
const SMOOTH_STEP = 2;
const WINDOW_MS = 500;
const RECOVERY_MS = 10_000;

export const replayPixelRatio3D = (
  size: { width: number; height: number; pixelRatio: number },
  step: number,
) =>
  Math.min(size.pixelRatio, 2, Math.sqrt(MAX_PIXELS / (size.width * size.height))) *
  REPLAY_QUALITY_STEPS_3D[step].ratio;

/** Trades resolution, then contact shading, for steady frames, and back. */
export const createReplayQuality3D = () => {
  const last = REPLAY_QUALITY_STEPS_3D.length - 1;
  let step = 0;
  let frames = 0;
  let time = 0;
  /** Frames that only a screen faster than 60 Hz can show. */
  let quickFrames = 0;
  let slowWindows = 0;
  let fastMs = 0;
  /** Doubled each time a better step turns out too slow. */
  let recoveryMs = RECOVERY_MS;
  let climbed = false;
  let holdMs = 0;
  let bestStepMs = 0;
  let lastStepMs = 0;

  const change = (next: number) => {
    step = next;
    slowWindows = 0;
    fastMs = 0;
    return true;
  };

  return {
    get step() {
      return step;
    },
    /** Takes the time since the previous frame; true when the step changed. */
    sample: (interval: number) => {
      // The scene stops drawing when nothing moves; such a gap says nothing about speed.
      if (interval > 250) {
        frames = time = quickFrames = slowWindows = 0;
        return false;
      }
      frames++;
      time += interval;
      if (interval < 10) quickFrames++;
      if (time < WINDOW_MS) return false;
      const mean = time / frames;
      holdMs = Math.max(0, holdMs - time);
      // Between the two rates frames last unevenly, now one refresh and now two.
      const smooth = quickFrames > frames * 0.15 && step <= SMOOTH_STEP;
      if (mean <= (smooth ? SMOOTH_FAST_MS : FAST_MS)) fastMs += time;
      else fastMs = 0;
      const limit = mean > SLOW_MS ? last : SMOOTH_STEP;
      slowWindows = mean > (smooth ? SMOOTH_SLOW_MS : SLOW_MS) ? slowWindows + 1 : 0;
      frames = time = quickFrames = 0;
      if (step > 0 && fastMs >= recoveryMs) {
        climbed = true;
        return change(step - 1);
      }
      if (slowWindows < 2) return false;
      if (climbed) recoveryMs *= 2;
      climbed = false;
      if (holdMs > 0) {
        if (mean < lastStepMs * 1.1) return false;
        // The sharp picture is slower after all: the scene itself had become heavier.
        holdMs = 0;
        bestStepMs = mean;
        return change(limit);
      }
      if (step < limit) {
        if (step === 0) bestStepMs = mean;
        return change(Math.min(limit, step + (mean > 34 ? 2 : 1)));
      }
      // No gain at all: the processor or a 30 Hz limit sets the pace, so keep the sharp picture.
      if (mean < bestStepMs * 0.9) return false;
      lastStepMs = mean;
      holdMs = recoveryMs;
      recoveryMs *= 2;
      return change(0);
    },
  };
};
