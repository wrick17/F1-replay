import type { CircuitSurroundings, MapPolygon } from "../types/circuitSurroundings.types";
import { distanceToTrack3D, type TrackPoint3D } from "./track3d.util";

type Point = readonly [number, number];
type Building = CircuitSurroundings["buildings"][number];

/** A straight piece of a mapped grandstand; the front edge is the one towards the road. */
export type MappedStandPiece3D = {
  /** Middle of the front edge in world units. */ x: number;
  z: number;
  /** Local +X points away from the road, as for every stand. */ angle: number;
  lengthM: number;
  depthM: number;
};
export type MappedStand3D = {
  polygon: MapPolygon;
  covered: boolean;
  pieces: MappedStandPiece3D[];
};

const STAND_NAME =
  /grandstand|tribun|gradería|graderia|看台|スタンド|^\p{L}[\d１-９]*([～~-]\p{L}?[\d１-９]+)?$|\s[A-Z]\d?$/iu;
const LONGEST_PIECE_M = 40;

/** Smallest box around a ring: its long axis, length and width. */
const longBox = (ring: readonly Point[]) => {
  let best = { ux: 1, uz: 0, length: 0, width: Infinity, area: Infinity };
  ring.forEach(([x, z], i) => {
    const [nx, nz] = ring[(i + 1) % ring.length];
    const run = Math.hypot(nx - x, nz - z);
    if (!run) return;
    const ux = (nx - x) / run,
      uz = (nz - z) / run;
    const alongs = ring.map(([px, pz]) => px * ux + pz * uz),
      acrosses = ring.map(([px, pz]) => pz * ux - px * uz);
    const length = Math.max(...alongs) - Math.min(...alongs),
      width = Math.max(...acrosses) - Math.min(...acrosses);
    if (length * width >= best.area) return;
    best =
      length >= width
        ? { ux, uz, length, width, area: length * width }
        : { ux: -uz, uz: ux, length: width, width: length, area: length * width };
  });
  return best;
};

/** Cut the footprint across its long axis and follow the edge that faces the road. */
const standPieces = (ring: readonly Point[], road: TrackPoint3D[], m: number) => {
  const { ux, uz, length } = longBox(ring);
  const local = ring.map(([x, z]) => [x * ux + z * uz, z * ux - x * uz] as const);
  const start = Math.min(...local.map(([u]) => u));
  const world = (u: number, v: number) => ({ x: u * ux - v * uz, z: u * uz + v * ux });
  const count = Math.max(3, Math.round(length / (4 * m)));
  const slices: Array<{ u: number; low: number; high: number }> = [];
  for (let i = 0; i <= count; i++) {
    // Slightly inside both ends, so the end walls do not count as the front.
    const u = start + length * (0.015 + (0.97 * i) / count);
    const cuts = local.flatMap(([au, av], k) => {
      const [bu, bv] = local[(k + 1) % local.length];
      return au <= u !== bu <= u ? [av + ((bv - av) * (u - au)) / (bu - au)] : [];
    });
    if (cuts.length > 1) slices.push({ u, low: Math.min(...cuts), high: Math.max(...cuts) });
  }
  if (slices.length < 3) return [];
  const gap = (edge: "low" | "high") =>
    slices.reduce((sum, s) => sum + distanceToTrack3D(world(s.u, s[edge]), road, true), 0);
  const nearLow = gap("low") < gap("high");
  const front = slices.map((s) => [s.u, nearLow ? s.low : s.high] as const);
  const pieces: MappedStandPiece3D[] = [];
  for (let a = 0; a < slices.length - 1; ) {
    let b = a + 1;
    const fits = (end: number) => {
      const run = Math.hypot(front[end][0] - front[a][0], front[end][1] - front[a][1]);
      if (run > LONGEST_PIECE_M * m) return false;
      for (let k = a + 1; k < end; k++) {
        const off =
          (front[k][0] - front[a][0]) * (front[end][1] - front[a][1]) -
          (front[k][1] - front[a][1]) * (front[end][0] - front[a][0]);
        if (Math.abs(off) / run > 1.5 * m) return false;
      }
      return true;
    };
    while (b < slices.length - 1 && fits(b + 1)) b++;
    const du = front[b][0] - front[a][0],
      dv = front[b][1] - front[a][1],
      run = Math.hypot(du, dv);
    const thickness = Math.min(...slices.slice(a, b + 1).map((s) => s.high - s.low));
    const away = nearLow ? 1 : -1;
    // Unit normal of the front edge, on the far side from the road.
    const nu = (-dv / run) * away,
      nv = (du / run) * away;
    const n = world(nu, nv);
    const middle = world((front[a][0] + front[b][0]) / 2, (front[a][1] + front[b][1]) / 2);
    pieces.push({
      ...middle,
      angle: Math.atan2(-n.z, n.x),
      lengthM: run / m,
      depthM: ((thickness / m) * du) / run,
    });
    a = b;
  }
  return pieces;
};

/**
 * Mapped buildings that are really trackside stands: tagged or named as one, or, on permanent
 * circuits, untagged but long, narrow and close beside the road, away from the pit lane.
 */
export const findMappedStands3D = (
  footprints: ReadonlyArray<{ building: Building; polygon: MapPolygon }>,
  road: TrackPoint3D[],
  pit: TrackPoint3D[],
  metersToWorld: number,
  street: boolean,
): MappedStand3D[] => {
  const m = metersToWorld;
  return footprints.flatMap(({ building, polygon }) => {
    const { kind, name, minHeightM = 0 } = building;
    const ring = polygon[0];
    const tagged = kind === "grandstand";
    if (minHeightM > 0 || (kind && !tagged) || ring.length < 4) return [];
    const named = !!name && STAND_NAME.test(name);
    if (!tagged && (street || (name && !named))) return [];
    const { length, width } = longBox(ring);
    if (length < 16 * m || width < 5 * m) return [];
    if (!tagged && length < (named ? 40 : 80) * m) return [];
    const reach = ring.map(([x, z]) => distanceToTrack3D({ x, z }, road, true) / m);
    if (Math.min(...reach) > (tagged ? 140 : 75)) return [];
    const pieces = standPieces(ring, road, m);
    if (!pieces.length) return [];
    if (!tagged && !named) {
      const depth = pieces.reduce((sum, p) => sum + p.depthM, 0) / pieces.length;
      const parallel = Math.max(...reach) - Math.min(...reach) < width / m + 25;
      const byPit = pieces.some((p) => distanceToTrack3D(p, pit, false) < 45 * m);
      if (depth < 8 || depth > 32 || length < width * 4 || !parallel || byPit) return [];
      if (Math.min(...reach) > 45) return [];
    }
    const covered = length > 150 * m || Number(building.id.replace(/\D/g, "").slice(-3)) % 5 < 2;
    return [{ polygon, covered, pieces }];
  });
};
