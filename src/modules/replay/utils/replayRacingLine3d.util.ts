import type { TrackFrame3D } from "./track3d.util";

const STEP_M = 4;
const wrap = (difference: number) => Math.atan2(Math.sin(difference), Math.cos(difference));

export type RacingLine3D = ReturnType<typeof createRacingLine3D>;

/**
 * The path of least curvature that fits the road: wide on the way in, close at the apex, wide
 * on the way out. The position feed puts every car on one reference line, so it cannot tell us
 * where on the road a car was.
 *
 * `frames` is a closed lap, `distances` its running length in metres, and `room` the metres free
 * to the left and right of the centre line on the segment after a frame.
 */
export function createRacingLine3D(
  frames: TrackFrame3D[],
  distances: ArrayLike<number>,
  room: (segment: number) => [left: number, right: number],
  metersToWorld: number,
) {
  const segments = frames.length - 1;
  const length = distances[segments];
  // A multiple of 8, so the coarse passes below also close the lap.
  const count = Math.max(16, Math.round(length / STEP_M / 8) * 8);
  const step = length / count;
  const x = new Float64Array(count),
    z = new Float64Array(count),
    normalX = new Float64Array(count),
    normalZ = new Float64Array(count),
    left = new Float64Array(count),
    right = new Float64Array(count),
    offset = new Float64Array(count);
  for (let i = 0, segment = 0; i < count; i++) {
    const at = i * step;
    while (segment < segments - 1 && distances[segment + 1] <= at) segment++;
    const a = frames[segment],
      b = frames[segment + 1];
    const t = (at - distances[segment]) / (distances[segment + 1] - distances[segment] || 1);
    x[i] = (a.point.x + (b.point.x - a.point.x) * t) / metersToWorld;
    z[i] = (a.point.z + (b.point.z - a.point.z) * t) / metersToWorld;
    const tx = a.tangent.x + (b.tangent.x - a.tangent.x) * t,
      tz = a.tangent.z + (b.tangent.z - a.tangent.z) * t,
      size = Math.hypot(tx, tz) || 1;
    normalX[i] = tz / size;
    normalZ[i] = -tx / size;
    // The neighbours too: a wall that starts between two points still counts.
    const near = [-1, 0, 1].map((n) => room((segment + n + segments) % segments));
    left[i] = Math.max(0, Math.min(...near.map((side) => side[0])));
    right[i] = Math.max(0, Math.min(...near.map((side) => side[1])));
  }
  const road = Float64Array.from({ length: count }, (_, i) => {
    const a = (i - 1 + count) % count,
      b = (i + 1) % count;
    return (
      wrap(Math.atan2(-normalZ[b], normalX[b]) - Math.atan2(-normalZ[a], normalX[a])) / (2 * step)
    );
  });
  // An offset `a` bends the path by about a'' on top of the road. Least squares of the sum over
  // the lap, with each point kept on the road, straightens every corner through its apex.
  // Exact curvature would favour the outside of a hairpin, which is as wide but longer.
  // Coarse passes settle the long bends, fine passes the apexes.
  for (const stride of [8, 4, 2, 1]) {
    const square = (stride * step) ** 2;
    const bend = new Float64Array(count);
    for (let i = 0; i < count; i += stride)
      for (let n = 0; n < stride; n++)
        bend[i] += (square / stride) * road[(i + n - (stride >> 1) + count) % count];
    const at = (i: number) => (i + count) % count;
    const residual = (i: number) =>
      bend[i] - 2 * offset[i] + offset[at(i - stride)] + offset[at(i + stride)];
    for (let pass = 0; pass < 300; pass++) {
      for (let i = 0; i < count; i += stride) {
        const slope = residual(at(i - stride)) - 2 * residual(i) + residual(at(i + stride));
        offset[i] = Math.max(-left[i], Math.min(right[i], offset[i] - (1.6 * slope) / 6));
      }
    }
    const half = stride / 2;
    for (let i = half; half >= 1 && i < count; i += stride)
      offset[i] = Math.max(
        -left[i],
        Math.min(right[i], (offset[i - half] + offset[(i + half) % count]) / 2),
      );
  }
  const direction = (i: number, reach: number, along: number) => {
    const a = (i - reach + count) % count,
      b = (i + reach) % count;
    return Math.atan2(
      x[b] - x[a] + along * (normalX[b] * offset[b] - normalX[a] * offset[a]),
      z[b] - z[a] + along * (normalZ[b] * offset[b] - normalZ[a] * offset[a]),
    );
  };
  const heading = Float64Array.from({ length: count }, (_, i) =>
    wrap(direction(i, 1, 1) - direction(i, 1, 0)),
  );
  const curvature = Float64Array.from({ length: count }, (_, i) => {
    const a = (i - 1 + count) % count,
      b = (i + 1) % count;
    const run = Math.hypot(
      x[b] + normalX[b] * offset[b] - x[a] - normalX[a] * offset[a],
      z[b] + normalZ[b] * offset[b] - z[a] - normalZ[a] * offset[a],
    );
    return run > 0 ? wrap(direction(b, 1, 1) - direction(a, 1, 1)) / run : 0;
  });
  const read = (values: Float64Array, alongM: number) => {
    const at = (((alongM / step) % count) + count) % count;
    const i = Math.floor(at) % count;
    return values[i] + (values[(i + 1) % count] - values[i]) * (at - Math.floor(at));
  };
  return {
    /** Metres from the centre line, positive to the right-hand normal used by the car motion. */
    offsetAt: (alongM: number) => read(offset, alongM),
    /** Radians between the line and the road. */
    headingAt: (alongM: number) => read(heading, alongM),
    curvatureAt: (alongM: number) => read(curvature, alongM),
  };
}
