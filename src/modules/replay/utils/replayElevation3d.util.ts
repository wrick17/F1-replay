import catalog from "../data/circuitElevations.json";
import {
  projectTrackPosition3D,
  REPLAY_ELEVATION_SCALE_3D,
  type TrackFrame3D,
  type TrackPoint3D,
  trimLapOverlap3D,
} from "./track3d.util";

export type ReplayBridge3D = {
  upperProgress: number;
  lowerProgress: number;
  halfLength: number;
  center: { x: number; z: number };
};

/** Least height between the two road surfaces at a crossing. */
export const REPLAY_BRIDGE_CLEARANCE_3D = 0.006;

export type ReplayElevationProfile3D = {
  circuitKey: number;
  geometry: { referencePlanarLengthRaw: number; anchors: number[][] };
  samples: number[][];
  crossing?: {
    upperProgress: number;
    lowerProgress: number;
    upperRelativeZRaw: number;
    lowerRelativeZRaw: number;
  };
};

/** Match ordered geometry as well as the circuit key; alternate layouts cannot share profiles blindly. */
export const matchReplayElevationProfile3D = (
  points: TrackPoint3D[],
  circuitKey: number | undefined,
  profiles: ReplayElevationProfile3D[],
) => {
  if (points.length < 3 || circuitKey === undefined) return undefined;
  const distances = [0];
  for (let i = 1; i <= points.length; i++) {
    const a = points[i - 1];
    const b = points[i % points.length];
    distances.push(distances[i - 1] + Math.hypot(b.x - a.x, b.z - a.z));
  }
  const total = distances[points.length];
  if (!Number.isFinite(total) || total <= 0) return undefined;
  return profiles.find(
    (profile) =>
      profile.circuitKey === circuitKey &&
      profile.geometry.anchors.length >= 12 &&
      profile.geometry.anchors.every(([progress, x, z]) => {
        if (!Number.isFinite(progress) || progress < 0 || progress >= 1) return false;
        const distance = progress * total;
        let segment = 0;
        while (segment < points.length - 1 && distances[segment + 1] < distance) segment++;
        const a = points[segment];
        const b = points[(segment + 1) % points.length];
        const fraction =
          (distance - distances[segment]) /
          Math.max(1e-10, distances[segment + 1] - distances[segment]);
        return (
          Math.hypot(a.x + (b.x - a.x) * fraction - x, a.z + (b.z - a.z) * fraction - z) <= 0.003
        );
      }),
  );
};

/** The catalogue keeps y to the north; the replay plane has it down the map. */
const REPLAY_PROFILES_3D: ReplayElevationProfile3D[] = catalog.profiles.map((profile) => ({
  ...profile,
  geometry: {
    ...profile.geometry,
    anchors: profile.geometry.anchors.map(([progress, x, z]) => [progress, x, -z]),
  },
}));

/** Apply the matched archive profile along ordered lap distance, with optional overpass clearance. */
export const elevateReplayTrack3D = (
  points: TrackPoint3D[],
  circuitKey?: number,
  profiles: ReplayElevationProfile3D[] = REPLAY_PROFILES_3D,
): { points: TrackPoint3D[]; bridge?: ReplayBridge3D } => {
  const elevation = matchReplayElevationProfile3D(points, circuitKey, profiles);
  if (!elevation || elevation.samples.length < 2) return { points: trimLapOverlap3D(points) };
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(
      distances[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z),
    );
  }
  const total =
    distances[distances.length - 1] +
    Math.hypot(
      points[0].x - points[points.length - 1].x,
      points[0].z - points[points.length - 1].z,
    );
  if (!Number.isFinite(total) || total <= 0) return { points: trimLapOverlap3D(points) };
  // Exaggerate relief so grades and the overpass read at miniature overview scale.
  const scale = (total / elevation.geometry.referencePlanarLengthRaw) * REPLAY_ELEVATION_SCALE_3D;
  const crossing = elevation.crossing;
  const upperProgress = crossing?.upperProgress ?? 0;
  const halfLength = 0.045;
  // Keep the scaled profile elsewhere. An overview car is about 0.0014 tall and the deck
  // 0.0007 thick, so this leaves real headroom without a viaduct.
  const lift = crossing
    ? Math.max(
        0,
        REPLAY_BRIDGE_CLEARANCE_3D -
          (crossing.upperRelativeZRaw - crossing.lowerRelativeZRaw) * scale,
      )
    : 0;
  let sample = 0;
  const elevated = points.map((point, index) => {
    const progress = distances[index] / total;
    while (sample < elevation.samples.length - 2 && elevation.samples[sample + 1][0] < progress)
      sample++;
    const [a, b] = [elevation.samples[sample], elevation.samples[sample + 1]];
    const fraction = Math.max(0, Math.min(1, (progress - a[0]) / (b[0] - a[0])));
    const separation = Math.abs(progress - upperProgress);
    const distance = Math.min(separation, 1 - separation) * total;
    const fade = Math.max(0, Math.min(1, (distance - halfLength) / (0.2 - halfLength)));
    const bridgeLift = lift * (1 - fade * fade * (3 - 2 * fade));
    return { ...point, y: (a[1] + (b[1] - a[1]) * fraction) * scale + bridgeLift };
  });
  // Trimmed only now: the profile is matched against the lap as recorded.
  const trimmed = trimLapOverlap3D(elevated);
  if (!crossing) return { points: trimmed };
  const bridgeDistance = upperProgress * total;
  let index = 0;
  while (index < points.length - 2 && distances[index + 1] < bridgeDistance) index++;
  const a = points[index];
  const b = points[index + 1];
  const fraction = (bridgeDistance - distances[index]) / (distances[index + 1] - distances[index]);
  return {
    points: trimmed,
    bridge: {
      upperProgress,
      lowerProgress: crossing.lowerProgress,
      halfLength,
      center: { x: a.x + (b.x - a.x) * fraction, z: a.z + (b.z - a.z) * fraction },
    },
  };
};

/** The drawn road's fixed half width in world units. */
const ROAD_HALF_WIDTH_3D = 0.0045;
/** Steepest drawn pit lane; only entry and exit roads come near it. */
const PIT_GRADE = 0.14;

/**
 * Heights for a recorded pit lane, taken only from the road between its own entry and exit:
 * the closest road can be another part of the lap on a different level. Where the lane cuts a
 * corner the closest road still jumps, so heights are averaged over up to 45 m either way
 * and the slope is held to `PIT_GRADE`.
 */
export const elevateReplayPitLane3D = (
  points: TrackPoint3D[],
  trackRoute: TrackFrame3D[],
  metersToWorld: number,
): TrackPoint3D[] => {
  const ends = [points[0], points[points.length - 1]].map(
    (point) => point && projectTrackPosition3D(point, trackRoute),
  );
  if (!ends[0] || !ends[1]) return points.map((point) => ({ ...point, y: 0 }));
  const last = trackRoute.length - 1;
  const from = Math.floor(ends[0].progress * last),
    to = Math.ceil(ends[1].progress * last);
  const beside =
    from < to
      ? trackRoute.slice(from, to + 1)
      : [...trackRoute.slice(from), ...trackRoute.slice(1, to + 1)];
  const distances = [0];
  for (let i = 1; i < points.length; i++)
    distances.push(
      distances[i - 1] +
        Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z) / metersToWorld,
    );
  const total = distances[points.length - 1];
  const nearest = points.map((point) => projectTrackPosition3D(point, beside));
  const heights = nearest.map((road) => road?.point.y ?? 0);
  const heightAt = (distance: number) => {
    let i = 0;
    while (i < points.length - 2 && distances[i + 1] < distance) i++;
    const t = (distance - distances[i]) / Math.max(1e-9, distances[i + 1] - distances[i]);
    return heights[i] + (heights[i + 1] - heights[i]) * Math.min(1, Math.max(0, t));
  };
  const even = points.map((_, i) => {
    // The window closes where the lane still touches the road, so both keep one surface.
    const gap = ((nearest[i]?.distance ?? 0) - ROAD_HALF_WIDTH_3D) / metersToWorld - 3;
    const reach = Math.min(45, distances[i], total - distances[i], Math.max(0, gap * 4));
    let sum = 0,
      weights = 0;
    for (let step = -15; step <= 15; step++) {
      const weight = 16 - Math.abs(step);
      sum += heightAt(distances[i] + (reach * step) / 15) * weight;
      weights += weight;
    }
    return sum / weights;
  });
  // A drop too steep for the lane starts at its top and runs on longer, so garages stay level.
  return points.map((point, i) => ({
    ...point,
    y: Math.max(
      ...even.map(
        (height, j) => height - Math.abs(distances[i] - distances[j]) * PIT_GRADE * metersToWorld,
      ),
    ),
  }));
};
