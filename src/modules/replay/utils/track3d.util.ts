import type { NormalizedPosition } from "./telemetry.util";

// Shared by archived road profiles, mapped terrain, and elevation-dependent scenery.
export const REPLAY_ELEVATION_SCALE_3D = 1.65;

export type TrackPoint3D = { x: number; z: number; y?: number };
export type TrackFrame3D = { point: TrackPoint3D; tangent: TrackPoint3D };

const interpolateTrackPoint3D = (
  a: TrackPoint3D,
  b: TrackPoint3D,
  fraction: number,
): TrackPoint3D => ({
  x: a.x + (b.x - a.x) * fraction,
  z: a.z + (b.z - a.z) * fraction,
  ...(a.y !== undefined || b.y !== undefined
    ? { y: (a.y ?? 0) + ((b.y ?? 0) - (a.y ?? 0)) * fraction }
    : {}),
});

const directionCosine = (a: TrackPoint3D, b: TrackPoint3D, c: TrackPoint3D, d: TrackPoint3D) => {
  const ax = b.x - a.x;
  const az = b.z - a.z;
  const bx = d.x - c.x;
  const bz = d.z - c.z;
  const length = Math.hypot(ax, az) * Math.hypot(bx, bz);
  return length ? (ax * bx + az * bz) / length : 1;
};

/** Remove isolated source backtracks while preserving a sustained change in course direction. */
export const cleanTrackPoints3D = (source: TrackPoint3D[], closed: boolean) => {
  const points = [...source];
  if (closed && points.length > 3) {
    const first = points[0];
    const last = points[points.length - 1];
    const before = points[points.length - 2];
    if (
      Math.hypot(before.x - first.x, before.z - first.z) <
        Math.hypot(last.x - first.x, last.z - first.z) * 0.2 &&
      directionCosine(before, last, last, first) < -0.95
    )
      points.pop();
  }
  if (closed || points.length < 4) return points;
  const cleaned = [points[0]];
  for (let index = 1; index < points.length - 1; index++) {
    const before = cleaned[cleaned.length - 1];
    const point = points[index];
    const after = points[index + 1];
    const next = points[index + 2];
    const previous = cleaned[cleaned.length - 2];
    const reversal = directionCosine(before, point, point, after);
    const isolated =
      previous && next && reversal < -0.965 && directionCosine(previous, before, after, next) > 0.8;
    const entryOvershoot =
      index === 1 &&
      next &&
      reversal < -0.85 &&
      directionCosine(point, after, after, next) > 0.95 &&
      Math.hypot(after.x - before.x, after.z - before.z) <
        Math.hypot(point.x - before.x, point.z - before.z);
    if (!isolated && !entryOvershoot) cleaned.push(point);
  }
  cleaned.push(points[points.length - 1]);
  return cleaned;
};

/** A recorded lap often runs on past its own start; that overlap would fold the road at the seam. */
export const trimLapOverlap3D = (points: TrackPoint3D[]) => {
  let end = points.length;
  while (
    end > 4 &&
    points.length - end < 12 &&
    directionCosine(points[0], points[1], points[0], points[end - 1]) > 0.7
  )
    end--;
  return end < points.length ? points.slice(0, end) : points;
};

export const offsetTrackFrame3D = (
  { point, tangent }: TrackFrame3D,
  offset: number,
): TrackPoint3D => {
  const planarLength = Math.hypot(tangent.x, tangent.z) || 1;
  return {
    x: point.x + (tangent.z / planarLength) * offset,
    z: point.z - (tangent.x / planarLength) * offset,
    ...(point.y !== undefined ? { y: point.y } : {}),
  };
};

/** Insert paint boundaries along this kerb's own midline, keeping its existing curve samples. */
export const spaceKerbFrames3D = (
  source: TrackFrame3D[],
  offset: number,
  nominalLength = 0.0048,
) => {
  const midline = source.map((frame) => offsetTrackFrame3D(frame, offset));
  const cumulative = [0];
  for (let index = 1; index < midline.length; index++) {
    cumulative.push(
      cumulative[index - 1] +
        Math.hypot(
          midline[index].x - midline[index - 1].x,
          midline[index].z - midline[index - 1].z,
          (midline[index].y ?? 0) - (midline[index - 1].y ?? 0),
        ),
    );
  }
  const totalLength = cumulative[cumulative.length - 1];
  if (source.length < 2 || totalLength < 1e-10 || nominalLength <= 0) {
    return {
      frames: source,
      blockIndices: source.slice(1).map(() => 0),
      blockCount: 0,
      blockLength: 0,
    };
  }
  // An even count joins the final white block to the first red block without doubling either.
  const blockCount = Math.max(2, Math.round(totalLength / nominalLength / 2) * 2);
  const blockLength = totalLength / blockCount;
  const frames = [source[0]];
  const distances = [0];
  let boundary = 1;
  for (let index = 1; index < source.length; index++) {
    const start = cumulative[index - 1];
    const end = cumulative[index];
    if (end - start < 1e-10) continue;
    while (boundary < blockCount && boundary * blockLength <= end + 1e-10) {
      const distance = boundary * blockLength;
      if (distance > start + 1e-10 && distance < end - 1e-10) {
        const fraction = (distance - start) / (end - start);
        const a = source[index - 1].tangent;
        const b = source[index].tangent;
        const direction = interpolateTrackPoint3D(a, b, fraction);
        const length = Math.hypot(direction.x, direction.y ?? 0, direction.z);
        const tangent =
          length > 1e-10
            ? {
                x: direction.x / length,
                z: direction.z / length,
                ...(direction.y !== undefined ? { y: direction.y / length } : {}),
              }
            : a;
        const middle = interpolateTrackPoint3D(midline[index - 1], midline[index], fraction);
        frames.push({
          point: offsetTrackFrame3D({ point: middle, tangent }, -offset),
          tangent,
        });
        distances.push(distance);
      }
      boundary++;
    }
    frames.push(source[index]);
    distances.push(end);
  }
  const blockIndices = distances
    .slice(1)
    .map((end, index) =>
      Math.min(blockCount - 1, Math.floor((distances[index] + end) / 2 / blockLength)),
    );
  return { frames, blockIndices, blockCount, blockLength };
};

/** Detect sustained corners over a fixed distance, ignoring individual noisy telemetry tangents. */
export const cornerKerbSections3D = (frames: TrackFrame3D[]) => {
  const distances = [0];
  for (let i = 1; i < frames.length; i++)
    distances.push(
      distances[i - 1] +
        Math.hypot(
          frames[i].point.x - frames[i - 1].point.x,
          frames[i].point.z - frames[i - 1].point.z,
        ),
    );
  const total = distances[distances.length - 1];
  if (frames.length < 3 || total < 0.05) return frames.slice(1).map(() => false);
  const first = frames[0].point;
  const last = frames[frames.length - 1].point;
  const closed = Math.hypot(first.x - last.x, first.z - last.z) < 1e-5;
  const pointAt = (distance: number) => {
    const d = closed
      ? ((distance % total) + total) % total
      : Math.max(0, Math.min(total, distance));
    let low = 0;
    let high = distances.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (distances[middle] < d) low = middle;
      else high = middle;
    }
    return interpolateTrackPoint3D(
      frames[low].point,
      frames[high].point,
      (d - distances[low]) / Math.max(1e-10, distances[high] - distances[low]),
    );
  };
  const turning = (distance: number) => {
    const before = pointAt(distance - 0.025);
    const middle = pointAt(distance);
    const after = pointAt(distance + 0.025);
    return directionCosine(before, middle, middle, after) < Math.cos(0.18);
  };
  // Require a short sustained run, then carry the kerb into entry/exit by about one car length.
  const sustained = (distance: number) =>
    turning(distance - 0.006) && turning(distance) && turning(distance + 0.006);
  return frames.slice(1).map((_, index) => {
    const middle = (distances[index] + distances[index + 1]) / 2;
    return sustained(middle - 0.012) || sustained(middle) || sustained(middle + 0.012);
  });
};

/** Clip offset bands against nearby roads, retaining the valid part of each curved face. */
export const buildTrackRibbon3D = (
  frames: TrackFrame3D[],
  inner: number,
  outer: number,
  height: number,
  allowed: (point: TrackPoint3D) => boolean = () => true,
  visibleSections?: boolean[],
) => {
  const positions: number[] = [];
  const indices: number[] = [];
  const sections: number[] = [];
  for (let index = 0; index < frames.length - 1; index++) {
    if (visibleSections && !visibleSections[index]) continue;
    const points = [
      offsetTrackFrame3D(frames[index], Math.min(inner, outer)),
      offsetTrackFrame3D(frames[index + 1], Math.min(inner, outer)),
      offsetTrackFrame3D(frames[index], Math.max(inner, outer)),
      offsetTrackFrame3D(frames[index + 1], Math.max(inner, outer)),
    ];
    for (const triangle of [
      [0, 1, 2],
      [2, 1, 3],
    ]) {
      const [a, b, c] = triangle.map((vertex) => points[vertex]);
      const upwardArea = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z);
      if (upwardArea <= 1e-12) continue;
      const emit = (triangle: TrackPoint3D[]) => {
        const first = positions.length / 3;
        for (const point of triangle) {
          positions.push(point.x, (point.y ?? 0) + height, point.z);
          sections.push(index);
        }
        indices.push(first, first + 1, first + 2);
      };
      const midpoint = (a: TrackPoint3D, b: TrackPoint3D) => interpolateTrackPoint3D(a, b, 0.5);
      const clip = (a: TrackPoint3D, b: TrackPoint3D, c: TrackPoint3D, depth: number) => {
        const vertices = [a, b, c];
        const inside = vertices.map(allowed);
        const ab = midpoint(a, b);
        const bc = midpoint(b, c);
        const ca = midpoint(c, a);
        const checks = [ab, bc, ca, interpolateTrackPoint3D(ab, c, 1 / 3)].map(allowed);
        if (inside.every(Boolean) && checks.every(Boolean)) {
          emit(vertices);
          return;
        }
        if (!inside.some(Boolean) && !checks.some(Boolean)) return;
        if (depth < 2) {
          clip(a, ab, ca, depth + 1);
          clip(ab, b, bc, depth + 1);
          clip(ca, bc, c, depth + 1);
          clip(ab, bc, ca, depth + 1);
          return;
        }
        const clipped: TrackPoint3D[] = [];
        for (let edge = 0; edge < 3; edge++) {
          const next = (edge + 1) % 3;
          if (inside[edge]) clipped.push(vertices[edge]);
          if (inside[edge] === inside[next]) continue;
          let accepted = inside[edge] ? vertices[edge] : vertices[next];
          let rejected = inside[edge] ? vertices[next] : vertices[edge];
          for (let step = 0; step < 10; step++) {
            const middle = midpoint(accepted, rejected);
            if (allowed(middle)) accepted = middle;
            else rejected = middle;
          }
          clipped.push(accepted);
        }
        for (let vertex = 1; vertex < clipped.length - 1; vertex++)
          emit([clipped[0], clipped[vertex], clipped[vertex + 1]]);
      };
      clip(a, b, c, 0);
    }
  }
  return { positions, indices, sections };
};

/** Uniform lowering needed to keep a terrain triangle below an overlapping sloped road triangle. */
export const terrainRoadClearance3D = (
  terrain: TrackPoint3D[],
  road: TrackPoint3D[],
  clearance = 0.0003,
) => {
  const cross = (a: TrackPoint3D, b: TrackPoint3D, p: TrackPoint3D) =>
    (b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x);
  const area = cross(terrain[0], terrain[1], terrain[2]);
  const roadArea = cross(road[0], road[1], road[2]);
  if (Math.abs(area) < 1e-14 || Math.abs(roadArea) < 1e-14) return 0;
  let polygon = road;
  for (let edge = 0; edge < 3 && polygon.length; edge++) {
    const a = terrain[edge];
    const b = terrain[(edge + 1) % 3];
    const clipped: TrackPoint3D[] = [];
    for (let i = 0; i < polygon.length; i++) {
      const p = polygon[i];
      const q = polygon[(i + 1) % polygon.length];
      const dp = cross(a, b, p) * Math.sign(area);
      const dq = cross(a, b, q) * Math.sign(area);
      if (dp >= 0) clipped.push(p);
      if (dp >= 0 !== dq >= 0) clipped.push(interpolateTrackPoint3D(p, q, dp / (dp - dq)));
    }
    polygon = clipped;
  }
  // The difference between the two height planes is affine, so its maximum occurs at a clipped vertex.
  let lowering = 0;
  for (const point of polygon) {
    const height = terrain.reduce(
      (sum, vertex, i) =>
        sum + ((vertex.y ?? 0) * cross(terrain[(i + 1) % 3], terrain[(i + 2) % 3], point)) / area,
      0,
    );
    lowering = Math.max(lowering, height - (point.y ?? 0) + clearance);
  }
  return lowering > 0 ? lowering + 1e-7 : 0;
};

/** Ignore the normal road/terrain clearance and isolated carved vertices when deciding on a wall. */
export const retainingWallNeeded3D = (
  edgeDrops: number[],
  outsideDrops: number[],
  metersToWorld = 0.0005,
) => {
  const substantialDrop = Math.max(
    0.0015 * REPLAY_ELEVATION_SCALE_3D,
    metersToWorld * REPLAY_ELEVATION_SCALE_3D * 1.5,
  );
  return Math.max(...edgeDrops) > substantialDrop && Math.min(...outsideDrops) > substantialDrop;
};

/** Distance to the actual segments, including the closing segment of a circuit. */
const PATH_CHUNK = 24;
type PathChunk3D = {
  from: number;
  to: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
};
const pathChunks = new WeakMap<readonly { x: number; z: number }[], PathChunk3D[]>();
/** Boxes around short runs of a path's segments, so a search can pass over most of it. */
export const pathChunks3D = (path: readonly { x: number; z: number }[]) => {
  const known = pathChunks.get(path);
  if (known) return known;
  const chunks: PathChunk3D[] = [];
  for (let from = 0; from < path.length - 1; from += PATH_CHUNK) {
    const to = Math.min(path.length - 1, from + PATH_CHUNK);
    const chunk = { from, to, minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (let i = from; i <= to; i++) {
      chunk.minX = Math.min(chunk.minX, path[i].x);
      chunk.maxX = Math.max(chunk.maxX, path[i].x);
      chunk.minZ = Math.min(chunk.minZ, path[i].z);
      chunk.maxZ = Math.max(chunk.maxZ, path[i].z);
    }
    chunks.push(chunk);
  }
  pathChunks.set(path, chunks);
  return chunks;
};

/** Index of the path point closest to a place; the first one when several are equally close. */
export const nearestPathPoint3D = (
  path: readonly { x: number; z: number }[],
  x: number,
  z: number,
) => {
  let least = Infinity,
    nearest = 0;
  const chunks = pathChunks3D(path);
  const away = ({ minX, maxX, minZ, maxZ }: PathChunk3D) => {
    const dx = Math.max(minX - x, x - maxX, 0),
      dz = Math.max(minZ - z, z - maxZ, 0);
    return dx * dx + dz * dz;
  };
  let first = 0;
  chunks.forEach((chunk, index) => {
    if (away(chunk) < away(chunks[first])) first = index;
  });
  for (let k = -1; k < chunks.length; k++) {
    const chunk = chunks[k < 0 ? first : k];
    if (!chunk || (k >= 0 && away(chunk) > least * (1 + 1e-9))) continue;
    for (let i = chunk.from; i <= chunk.to; i++) {
      const dx = path[i].x - x,
        dz = path[i].z - z,
        squared = dx * dx + dz * dz;
      if (squared < least || (squared === least && i < nearest)) {
        least = squared;
        nearest = i;
      }
    }
  }
  return nearest;
};

/** Paths are measured once and must not change afterwards. */
export const distanceToTrack3D = (
  point: TrackPoint3D,
  path: TrackPoint3D[],
  closed = true,
  heightTolerance = Number.POSITIVE_INFINITY,
  excludedProgress?: [number, number],
) => {
  let minimum = Number.POSITIVE_INFINITY;
  const measure = (from: number, to: number) => {
    for (let index = from; index < to; index++) {
      const progress = (index + 0.5) / (path.length - 1);
      if (excludedProgress && progress >= excludedProgress[0] && progress <= excludedProgress[1])
        continue;
      const a = path[index];
      const b = path[(index + 1) % path.length];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lengthSquared = dx * dx + dz * dz;
      const t = lengthSquared
        ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.z - a.z) * dz) / lengthSquared))
        : 0;
      if (
        point.y !== undefined &&
        Math.abs(point.y - ((a.y ?? 0) + ((b.y ?? 0) - (a.y ?? 0)) * t)) > heightTolerance
      )
        continue;
      const offsetX = point.x - a.x - t * dx;
      const offsetZ = point.z - a.z - t * dz;
      minimum = Math.min(minimum, offsetX * offsetX + offsetZ * offsetZ);
    }
  };
  if (path.length <= PATH_CHUNK * 2) {
    measure(0, path.length - (closed ? 0 : 1));
    return Math.sqrt(minimum);
  }
  if (closed) measure(path.length - 1, path.length);
  const chunks = pathChunks3D(path);
  const away = ({ minX, maxX, minZ, maxZ }: PathChunk3D) =>
    Math.max(minX - point.x, point.x - maxX, 0) ** 2 +
    Math.max(minZ - point.z, point.z - maxZ, 0) ** 2;
  let first = chunks[0],
    least = Number.POSITIVE_INFINITY;
  for (const chunk of chunks) {
    const distance = away(chunk);
    if (distance < least) {
      least = distance;
      first = chunk;
    }
  }
  measure(first.from, first.to);
  // The margin keeps rounding from passing over an equally near chunk.
  for (const chunk of chunks)
    if (chunk !== first && away(chunk) <= minimum * (1 + 1e-9)) measure(chunk.from, chunk.to);
  return Math.sqrt(minimum);
};

/** Direction and retained route progress disambiguate the two roads at a crossing. */
export const projectTrackPosition3D = (
  position: TrackPoint3D,
  frames: TrackFrame3D[],
  direction?: TrackPoint3D,
  previousProgress?: number,
  excludedProgress?: [number, number],
) => {
  let bestIndex = -1;
  let bestFraction = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestDistance = 0;
  const directionLength = direction ? Math.hypot(direction.x, direction.z) : 0;
  for (let index = 0; index < frames.length - 1; index++) {
    const segmentProgress = (index + 0.5) / (frames.length - 1);
    if (
      excludedProgress &&
      segmentProgress >= excludedProgress[0] &&
      segmentProgress <= excludedProgress[1]
    )
      continue;
    const a = frames[index].point;
    const b = frames[index + 1].point;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lengthSquared = dx * dx + dz * dz;
    if (!lengthSquared) continue;
    const fraction = Math.max(
      0,
      Math.min(1, ((position.x - a.x) * dx + (position.z - a.z) * dz) / lengthSquared),
    );
    const x = a.x + dx * fraction - position.x;
    const z = a.z + dz * fraction - position.z;
    const distance = x * x + z * z;
    const alignment =
      direction && directionLength > 0
        ? (dx * direction.x + dz * direction.z) / (Math.sqrt(lengthSquared) * directionLength)
        : 1;
    const progress = (index + fraction) / (frames.length - 1);
    const progressDelta =
      previousProgress === undefined ? 0 : Math.abs(progress - previousProgress);
    const continuity = Math.min(progressDelta, 1 - progressDelta);
    const score =
      distance + (1 - alignment) ** 2 * 0.00001 + Math.min(continuity / 0.05, 1) ** 2 * 0.00001;
    if (score >= bestScore) continue;
    bestScore = score;
    bestIndex = index;
    bestFraction = fraction;
    bestDistance = Math.sqrt(distance);
  }
  if (bestIndex < 0) return null;
  return {
    point: interpolateTrackPoint3D(
      frames[bestIndex].point,
      frames[bestIndex + 1].point,
      bestFraction,
    ),
    tangent: interpolateTrackPoint3D(
      frames[bestIndex].tangent,
      frames[bestIndex + 1].tangent,
      bestFraction,
    ),
    progress: (bestIndex + bestFraction) / (frames.length - 1),
    distance: bestDistance,
  };
};

/** Test the whole building footprint, so a clear center cannot hide an overhanging roof. */
export const trackFootprintIsClear3D = (
  center: TrackPoint3D,
  angle: number,
  width: number,
  length: number,
  clearance: number,
  distance: (point: TrackPoint3D) => number,
) => {
  const xSteps = Math.max(2, Math.ceil(width / clearance));
  const zSteps = Math.max(2, Math.ceil(length / clearance));
  for (let x = 0; x <= xSteps; x++) {
    for (let z = 0; z <= zSteps; z++) {
      const localX = (x / xSteps - 0.5) * width;
      const localZ = (z / zSteps - 0.5) * length;
      if (
        distance({
          x: center.x + Math.cos(angle) * localX + Math.sin(angle) * localZ,
          z: center.z - Math.sin(angle) * localX + Math.cos(angle) * localZ,
          ...(center.y !== undefined ? { y: center.y } : {}),
        }) < clearance
      )
        return false;
    }
  }
  return true;
};

// The circuit stays level; only the illustrative surrounding countryside has relief.
export const terrainHeight3D = (x: number, z: number, span: number) => {
  const radius = Math.hypot(x, z) / span;
  const rise = Math.max(0, Math.min(1, (radius - 0.85) / 1.5));
  return (
    rise *
    rise *
    span *
    (0.07 + 0.13 * (Math.sin((x / span) * 2.3 + 0.7) * Math.cos((z / span) * 1.8) + 1))
  );
};

export const toTrackPoints3D = (path: NormalizedPosition[], closed = true): TrackPoint3D[] => {
  const points: TrackPoint3D[] = [];
  for (const point of path) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const next = { x: point.x, z: point.y };
    const previous = points.at(-1);
    if (!previous || previous.x !== next.x || previous.z !== next.z) points.push(next);
  }
  if (points.length > 2 && points[0].x === points.at(-1)?.x && points[0].z === points.at(-1)?.z)
    points.pop();
  return cleanTrackPoints3D(points, closed);
};

export const getTrackBounds3D = (points: TrackPoint3D[]) => {
  const xs = points.map(({ x }) => x);
  const zs = points.map(({ z }) => z);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  return {
    centerX: (minX + maxX) / 2,
    centerZ: (minZ + maxZ) / 2,
    width: maxX - minX,
    depth: maxZ - minZ,
  };
};

/** Frame-rate independent steering through the shortest angle; seeks use the exact new heading. */
export const smoothTrackAngle3D = (
  current: number,
  target: number,
  seconds: number,
  snap = false,
) => {
  if (snap) return target;
  const difference = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + difference * (1 - Math.exp(-14 * Math.max(0, seconds)));
};

/**
 * Pit lane cross-section in metres from the fast lane centre, positive towards the garages.
 * On circuits where the drawn road is too close, the pit plan shifts the whole section.
 */
export const PIT_LANE_3D = {
  /** Half width of the entry and exit roads, and the wall-side edge along the boxes. */
  halfWidthM: 3,
  fastLaneHalfWidthM: 1.9,
  innerLaneEndM: 5.4,
  boxOffsetM: 7.15,
  boxEndM: 8.9,
  garageDoorM: 11,
  garageOffsetM: 15,
  garageBackM: 19,
} as const;

/** Each team parks two cars, this many metres either side of its garage's middle. */
export const pitGarageSlotM = (lengthM: number) => Math.min(4.6, lengthM * 0.22);

/** Choose a coherent row on the straightest usable side of a recorded pit lane. */
export const selectPitBoxRow3D = (
  frames: TrackFrame3D[],
  isClear: (frame: TrackFrame3D, side: number, spacing: number) => boolean,
  maximum = 10,
) => {
  const distances = [0];
  for (let i = 1; i < frames.length; i++)
    distances.push(
      distances[i - 1] +
        Math.hypot(
          frames[i].point.x - frames[i - 1].point.x,
          frames[i].point.z - frames[i - 1].point.z,
        ),
    );
  const total = distances.at(-1) ?? 0;
  const maximumSpacing = Math.min(0.009, Math.max(0.0065, (total * 0.8) / maximum));
  if (total * 0.8 < 0.0065) return [];
  const at = (distance: number) => {
    let i = 0;
    while (i < distances.length - 2 && distances[i + 1] < distance) i++;
    const fraction = (distance - distances[i]) / Math.max(1e-10, distances[i + 1] - distances[i]);
    return {
      point: interpolateTrackPoint3D(frames[i].point, frames[i + 1].point, fraction),
      tangent: interpolateTrackPoint3D(frames[i].tangent, frames[i + 1].tangent, fraction),
    };
  };
  let best: Array<TrackFrame3D & { side: number; spacing: number }> = [];
  let bestScore = -Infinity;
  for (const spacing of new Set([
    maximumSpacing,
    Math.min(maximumSpacing, 0.0075),
    Math.min(maximumSpacing, 0.0065),
  ])) {
    const count = Math.min(maximum, Math.floor((total * 0.8) / spacing + 1e-8));
    for (const side of [-1, 1])
      for (let candidate = 0; candidate <= 40; candidate++) {
        const start = total * 0.1 + ((total * 0.8 - count * spacing) * candidate) / 40;
        const row: Array<TrackFrame3D & { side: number; spacing: number }> = [];
        let bend = 0;
        for (let slot = 0; slot < count; slot++) {
          const distance = start + (slot + 0.5) * spacing;
          const frame = at(distance);
          const before = at(distance - spacing / 2).point;
          const after = at(distance + spacing / 2).point;
          const straight = directionCosine(before, frame.point, frame.point, after);
          if (straight < 0.98 || !isClear(frame, side, spacing)) continue;
          if (row.length)
            bend +=
              1 -
              directionCosine(
                { x: 0, z: 0 },
                row[row.length - 1].tangent,
                { x: 0, z: 0 },
                frame.tangent,
              );
          row.push({ ...frame, side, spacing });
        }
        const score = row.length - bend + spacing * 10;
        if (score > bestScore) {
          bestScore = score;
          best = row;
        }
      }
  }
  return best;
};

export type TrackSample3D = TrackFrame3D & {
  /** Metres along the route. */ distance: number;
  progress: number;
  /** 1/metre; positive bends towards positive lateral offsets. */ curvature: number;
};
type Curve3D = {
  getPointAt: (progress: number) => { x: number; y: number; z: number };
};

const turnBetween = (from: number, to: number) =>
  Math.atan2(Math.sin(to - from), Math.cos(to - from));

/** Sample a route by curvature: under a metre in hairpins, up to `maximumStep` on straights. */
export const sampleTrack3D = (
  curve: Curve3D,
  closed: boolean,
  metersToWorld: number,
  maximumStep = 8,
  forced: number[] = [],
): TrackSample3D[] => {
  const rough = Array.from({ length: 401 }, (_, index) => curve.getPointAt(index / 400));
  const roughLength = rough
    .slice(1)
    .reduce((sum, p, i) => sum + Math.hypot(p.x - rough[i].x, p.z - rough[i].z), 0);
  const count = Math.min(12000, Math.max(16, Math.ceil(roughLength / metersToWorld)));
  // `getPointAt` bunches points where recorded positions nearly repeat, and smoothing a bunch
  // folds the line back on itself, so space the points evenly by real distance first.
  const uneven = Array.from({ length: count + 1 }, (_, index) => curve.getPointAt(index / count));
  const run = [0];
  for (let i = 1; i <= count; i++)
    run.push(run[i - 1] + Math.hypot(uneven[i].x - uneven[i - 1].x, uneven[i].z - uneven[i - 1].z));
  let segment = 0;
  const points = Array.from({ length: count + 1 }, (_, index) => {
    const target = (run[count] * index) / count;
    while (segment < count - 1 && run[segment + 1] < target) segment++;
    const fraction = (target - run[segment]) / (run[segment + 1] - run[segment] || 1);
    const { x, y, z } = curve.getPointAt(Math.min(1, (segment + fraction) / count));
    return { x, y, z };
  });
  const at = (index: number) =>
    closed ? ((index % count) + count) % count : Math.max(0, Math.min(count, index));
  // Taubin smoothing removes GPS wobble shorter than about 30 m without cutting corners.
  const xs = Float64Array.from(points, (p) => p.x),
    zs = Float64Array.from(points, (p) => p.z);
  const last = closed ? count - 1 : count;
  for (let pass = 0; pass < 120; pass++) {
    const weight = pass % 2 ? -0.506 : 0.5;
    for (const line of [xs, zs]) {
      const first = line[0];
      let before = closed ? line[last] : first;
      for (let i = 0; i <= last; i++) {
        const value = line[i];
        const after = i < last ? line[i + 1] : closed ? first : value;
        if (closed || (i > 0 && i < last)) line[i] += ((before + after) / 2 - value) * weight;
        before = value;
      }
      if (closed) line[count] = line[0];
    }
  }
  points.forEach((p, i) => {
    p.x = xs[i];
    p.z = zs[i];
  });
  const distances = [0];
  for (let i = 1; i <= count; i++)
    distances.push(
      distances[i - 1] +
        Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z) / metersToWorld,
    );
  // A centred chord hides GPS kinks that would otherwise fan out along the road edges.
  const headings = points.map((_, i) => {
    const a = points[at(i - 3)],
      b = points[at(i + 3)];
    return Math.atan2(b.x - a.x, b.z - a.z);
  });
  const turns = headings.map((_, i) => turnBetween(headings[at(i - 6)], headings[at(i + 6)]) / 12);
  const curvature = turns.map((_, i) => {
    let sum = 0;
    for (let k = -5; k <= 5; k++) sum += turns[at(i + k)];
    return sum / 11;
  });
  const forcedIndices = new Set(forced.map((progress) => Math.round(progress * count)));
  const result: TrackSample3D[] = [];
  let kept = -1;
  for (let i = 0; i <= count; i++) {
    if (
      kept >= 0 &&
      i < count &&
      !forcedIndices.has(i) &&
      distances[i] - distances[kept] < maximumStep &&
      Math.abs(turnBetween(headings[kept], headings[i])) < 0.022
    )
      continue;
    const before = points[at(i - 3)],
      after = points[at(i + 3)];
    const run = Math.hypot(after.x - before.x, after.z - before.z) || 1;
    result.push({
      point: { x: points[i].x, y: points[i].y, z: points[i].z },
      tangent: {
        x: Math.sin(headings[i]),
        z: Math.cos(headings[i]),
        y: (after.y - before.y) / run,
      },
      distance: distances[i],
      progress: i / count,
      curvature: curvature[i],
    });
    kept = i;
  }
  return result;
};

/** Grid lookup of the closest route segment; replaces whole-lap scans in world building. */
export const createTrackIndex3D = (path: TrackPoint3D[], cellSize: number) => {
  const count = Math.max(0, path.length - 1);
  const at = (value: number) => Math.floor(value / cellSize);
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  if (count)
    for (const { x, z } of path) {
      minX = Math.min(minX, at(x));
      maxX = Math.max(maxX, at(x));
      minZ = Math.min(minZ, at(z));
      maxZ = Math.max(maxZ, at(z));
    }
  const width = count ? maxX - minX + 1 : 0,
    depth = count ? maxZ - minZ + 1 : 0;
  // Segments of one cell lie together in `items`, in path order, from `starts[cell]` on.
  const starts = new Int32Array(width * depth + 1);
  const eachCell = (i: number, visit: (cell: number) => void) => {
    const a = path[i],
      b = path[i + 1];
    for (let x = at(Math.min(a.x, b.x)); x <= at(Math.max(a.x, b.x)); x++)
      for (let z = at(Math.min(a.z, b.z)); z <= at(Math.max(a.z, b.z)); z++)
        visit((x - minX) * depth + z - minZ);
  };
  for (let i = 0; i < count; i++)
    eachCell(i, (cell) => {
      starts[cell + 1]++;
    });
  for (let cell = 0; cell < width * depth; cell++) starts[cell + 1] += starts[cell];
  const items = new Int32Array(starts[width * depth]),
    filled = starts.slice();
  for (let i = 0; i < count; i++)
    eachCell(i, (cell) => {
      items[filled[cell]++] = i;
    });
  const xs = Float64Array.from(path, (point) => point.x),
    zs = Float64Array.from(path, (point) => point.z);
  return (
    x: number,
    z: number,
    maximum: number,
    skip?: (segment: number) => boolean,
  ): { distance: number; segment: number; fraction: number } => {
    const cx = at(x) - minX,
      cz = at(z) - minZ;
    const rings = Math.ceil(maximum / cellSize);
    let best = maximum * maximum,
      segment = -1,
      fraction = 0;
    for (let ring = 0; ring <= rings; ring++) {
      if (ring > 1 && best < ((ring - 1) * cellSize) ** 2) break;
      for (let dx = -ring; dx <= ring; dx++) {
        const column = cx + dx;
        if (!(column >= 0 && column < width)) continue;
        const step = Math.abs(dx) === ring || ring === 0 ? 1 : ring * 2;
        for (let dz = -ring; dz <= ring; dz += step) {
          const row = cz + dz;
          if (row < 0 || row >= depth) continue;
          const cell = column * depth + row;
          for (let k = starts[cell]; k < starts[cell + 1]; k++) {
            const i = items[k];
            if (skip?.(i)) continue;
            const ax = xs[i],
              az = zs[i];
            const vx = xs[i + 1] - ax,
              vz = zs[i + 1] - az,
              squared = vx * vx + vz * vz;
            const t = squared
              ? Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / squared))
              : 0;
            const offX = ax + vx * t - x,
              offZ = az + vz * t - z;
            const d = offX * offX + offZ * offZ;
            if (d < best) {
              best = d;
              segment = i;
              fraction = t;
            }
          }
        }
      }
    }
    return { distance: segment < 0 ? Infinity : Math.sqrt(best), segment, fraction };
  };
};

export type TrackCorner3D = {
  start: number;
  apex: number;
  end: number;
  /** The stretch around the apex that turns at half the peak rate or more. */ tight: [
    number,
    number,
  ];
  /** Side of the outside of the bend, as an offset sign. */ outside: number;
  /** Radians turned. */ angle: number;
  /** Metres per second at the apex. */ speed: number;
  /** Metres per second at the end of the straight before it. */ approach: number;
};

/** Estimate speed, braking and corners from the shape alone, so every circuit gets them. */
export const analyzeTrack3D = (samples: TrackSample3D[]) => {
  const count = samples.length;
  const limit = samples.map(({ curvature }) =>
    Math.min(92, Math.sqrt(34 / Math.max(1e-4, Math.abs(curvature)))),
  );
  const speed = [...limit];
  const step = (i: number) =>
    i > 0
      ? samples[i].distance - samples[i - 1].distance
      : samples[count - 1].distance - samples[count - 2].distance;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < count; i++) {
      const before = speed[(i + count - 1) % count];
      const drive = 13 * Math.max(0.08, 1 - (before / 95) ** 2);
      speed[i] = Math.min(speed[i], Math.sqrt(before ** 2 + 2 * drive * step(i)));
    }
  }
  const accelerated = [...speed];
  for (let pass = 0; pass < 2; pass++)
    for (let i = count - 1; i >= 0; i--) {
      const next = (i + 1) % count;
      speed[i] = Math.min(speed[i], Math.sqrt(speed[next] ** 2 + 2 * 38 * step(next)));
    }
  const braking = speed.map((value, i) => Math.min(1, Math.max(0, accelerated[i] - value) / 7));
  const corners: TrackCorner3D[] = [];
  for (let i = 1; i < count; ) {
    const sign = Math.sign(samples[i].curvature);
    const bends = (index: number) =>
      Math.abs(samples[index].curvature) > 1 / 280 && Math.sign(samples[index].curvature) === sign;
    if (!sign || !bends(i)) {
      i++;
      continue;
    }
    const first = i;
    let apex = i,
      angle = 0;
    while (i < count && bends(i)) {
      if (Math.abs(samples[i].curvature) > Math.abs(samples[apex].curvature)) apex = i;
      angle += Math.abs(samples[i].curvature) * step(i);
      i++;
    }
    if (angle < 0.22) continue;
    const half = Math.abs(samples[apex].curvature) / 2;
    let tightFirst = first,
      tightLast = i - 1;
    while (Math.abs(samples[tightFirst].curvature) < half) tightFirst++;
    while (Math.abs(samples[tightLast].curvature) < half) tightLast--;
    let approach = 0;
    for (let back = 0; back < count; back++) {
      const index = (first - back + count) % count;
      approach = Math.max(approach, speed[index]);
      const gap = samples[first].distance - samples[index].distance;
      if ((gap < 0 ? gap + samples[count - 1].distance : gap) > 160) break;
    }
    corners.push({
      start: samples[first].distance,
      apex: samples[apex].distance,
      end: samples[i - 1].distance,
      tight: [samples[tightFirst].distance, samples[tightLast].distance],
      outside: -sign,
      angle,
      speed: speed[apex],
      approach,
    });
  }
  return { speed, braking, corners };
};

/** Lower a profile until it changes gently, never rising above the clearance it was given. */
export const easeTrackOffsets3D = (
  values: number[],
  distances: number[],
  slope: number,
  closed: boolean,
) => {
  const eased = [...values];
  const count = eased.length;
  for (let pass = 0; pass < (closed ? 2 : 1); pass++) {
    if (closed) eased[0] = eased[count - 1] = Math.min(eased[0], eased[count - 1]);
    for (let i = 1; i < count; i++)
      eased[i] = Math.min(eased[i], eased[i - 1] + slope * (distances[i] - distances[i - 1]));
    for (let i = count - 2; i >= 0; i--)
      eased[i] = Math.min(eased[i], eased[i + 1] + slope * (distances[i + 1] - distances[i]));
  }
  for (let pass = 0; pass < 6; pass++) {
    const previous = [...eased];
    for (let i = 1; i < count - 1; i++) {
      const t =
        (distances[i] - distances[i - 1]) / Math.max(1e-6, distances[i + 1] - distances[i - 1]);
      eased[i] = Math.min(eased[i], previous[i - 1] * (1 - t) + previous[i + 1] * t);
    }
  }
  if (closed) eased[0] = eased[count - 1] = Math.min(eased[0], eased[count - 1]);
  return eased;
};

export type Rectangle3D = { x: number; z: number; angle: number; width: number; length: number };

/** Local +X is `width`, local +Z is `length`, as in the stand contract. */
export const rectanglePoint3D = (
  { x, z, angle }: { x: number; z: number; angle: number },
  localX: number,
  localZ: number,
) => ({
  x: x + Math.cos(angle) * localX + Math.sin(angle) * localZ,
  z: z - Math.sin(angle) * localX + Math.cos(angle) * localZ,
});

export const rectanglesOverlap3D = (a: Rectangle3D, b: Rectangle3D, gap = 0) => {
  // One of two square axes carries at least 1/√2 of the distance, so these are surely apart.
  const reach =
    (Math.hypot(a.width, a.length) + Math.hypot(b.width, b.length)) / 2 + Math.max(0, gap);
  if (Math.hypot(a.x - b.x, a.z - b.z) > reach * 1.42) return false;
  const corners = (r: Rectangle3D) =>
    [-1, 1].flatMap((i) =>
      [-1, 1].map((j) => rectanglePoint3D(r, (i * r.width) / 2, (j * r.length) / 2)),
    );
  const ca = corners(a),
    cb = corners(b);
  for (const angle of [a.angle, a.angle + Math.PI / 2, b.angle, b.angle + Math.PI / 2]) {
    const project = (p: { x: number; z: number }) => p.x * Math.cos(angle) - p.z * Math.sin(angle);
    const pa = ca.map(project),
      pb = cb.map(project);
    if (Math.max(...pa) + gap <= Math.min(...pb) || Math.max(...pb) + gap <= Math.min(...pa))
      return false;
  }
  return true;
};
