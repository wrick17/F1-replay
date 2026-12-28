import { BufferAttribute, BufferGeometry, ShapeUtils, Vector2 } from "three/webgpu";
import type { MapPoint, MapPolygon } from "../types/circuitSurroundings.types";

/** Position inside a surface: metres across, metres along, half width (0 for areas), and its class. */
export type MappedSurface3D = {
  origin: MapPoint;
  /** Unit vector pointing along the surface. */
  along: MapPoint;
  start: number;
  halfWidthM: number;
  kind: number;
};

/** Clip a convex polygon against a half-plane. Positive distances are inside. */
const clip = (points: MapPoint[], distance: (point: MapPoint) => number): MapPoint[] => {
  if (!points.length) return points;
  const result: MapPoint[] = [];
  let previous = points[points.length - 1],
    before = distance(previous);
  for (const point of points) {
    const after = distance(point);
    if (before < 0 !== after < 0) {
      const t = before / (before - after);
      result.push([
        previous[0] + (point[0] - previous[0]) * t,
        previous[1] + (point[1] - previous[1]) * t,
      ]);
    }
    if (after >= 0) result.push(point);
    previous = point;
    before = after;
  }
  return result;
};

/** Floats per vertex: position, normal, then the place inside the surface. */
const STRIDE = 10;
type GroundBatch = {
  layer: number;
  color: string;
  values: Float32Array;
  count: number;
  /** False once a vertex came without a surface. */
  surfaced: boolean;
};
/** Makes room for more vertices and returns the first free place in `batch.values`. */
const reserve = (batch: GroundBatch, vertices: number) => {
  const at = batch.count * STRIDE;
  batch.count += vertices;
  if (batch.count * STRIDE > batch.values.length) {
    const larger = new Float32Array(Math.max(batch.values.length * 2, batch.count * STRIDE));
    larger.set(batch.values);
    batch.values = larger;
  }
  return at;
};
const take = ({ values, count }: GroundBatch, offset: number, itemSize: 3 | 4) => {
  const taken = new Float32Array(count * itemSize);
  for (let to = 0, from = offset; to < taken.length; to += itemSize, from += STRIDE) {
    taken[to] = values[from];
    taken[to + 1] = values[from + 1];
    taken[to + 2] = values[from + 2];
    if (itemSize === 4) taken[to + 3] = values[from + 3];
  }
  return new BufferAttribute(taken, itemSize);
};

/** The two faces of a draped piece, as offsets of its four corners. */
const DRAPE_CORNERS = [0, 6, 12, 0, 18, 6];

/** Batch vector features, split at every underlying terrain edge so no face cuts a hill. */
export const createMappedGround3D = (
  ground: BufferGeometry,
  grid: number[],
  center: { x: number; z: number },
  tileSize: number,
  metersToWorld = 1,
) => {
  const terrain = ground.getAttribute("position"),
    normals = ground.getAttribute("normal");
  const n = grid.length;
  // Use the actual Float32 terrain coordinates, including their rounding, for seam-free clipping.
  const xs = grid.map((_, i) => terrain.getX(i) + center.x);
  const zs = grid.map((_, i) => terrain.getZ(i * n) + center.z);
  const cell = (axis: number[], value: number) => {
    let low = 0,
      high = axis.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (value < axis[middle]) high = middle;
      else low = middle;
    }
    return low;
  };
  const batches = new Map<string, GroundBatch>();
  const batchAt = (layer: number, color: string, [x, z]: MapPoint) => {
    const key = `${layer}:${color}:${Math.floor(x / tileSize)}:${Math.floor(z / tileSize)}`;
    let batch = batches.get(key);
    if (!batch) {
      batch = { layer, color, values: new Float32Array(STRIDE * 192), count: 0, surfaced: true };
      batches.set(key, batch);
    }
    return batch;
  };
  const extent = (points: MapPoint[], axis: 0 | 1) => {
    let low = Infinity,
      high = -Infinity;
    for (const point of points) {
      low = Math.min(low, point[axis]);
      high = Math.max(high, point[axis]);
    }
    return [low, high];
  };
  const triangle = (
    points: MapPoint[],
    color: string,
    layer: number,
    surface?: MappedSurface3D,
  ) => {
    const [minZ, maxZ] = extent(points, 1);
    if (maxZ < zs[0] || minZ > zs[n - 1]) return;
    const startZ = cell(zs, minZ),
      endZ = cell(zs, maxZ);
    for (let iz = startZ; iz <= endZ; iz++) {
      // Most street faces sit inside one terrain cell and need no clipping.
      const row =
        startZ === endZ && minZ >= zs[iz] && maxZ <= zs[iz + 1]
          ? points
          : clip(
              clip(points, (p) => p[1] - zs[iz]),
              (p) => zs[iz + 1] - p[1],
            );
      if (row.length < 3) continue;
      const [minX, maxX] = extent(row, 0);
      if (maxX < xs[0] || minX > xs[n - 1]) continue;
      const startX = cell(xs, minX),
        endX = cell(xs, maxX);
      for (let ix = startX; ix <= endX; ix++) {
        const square =
          startX === endX && minX >= xs[ix] && maxX <= xs[ix + 1]
            ? row
            : clip(
                clip(row, (p) => p[0] - xs[ix]),
                (p) => xs[ix + 1] - p[0],
              );
        if (square.length < 3) continue;
        const width = xs[ix + 1] - xs[ix],
          depth = zs[iz + 1] - zs[iz];
        const diagonal = (p: MapPoint) => 1 - (p[0] - xs[ix]) / width - (p[1] - zs[iz]) / depth;
        const a = iz * n + ix,
          b = a + n,
          c = b + 1,
          d = a + 1;
        for (let side = 0; side < 2; side++) {
          const piece = clip(square, (p) => (side ? -1 : 1) * diagonal(p));
          if (piece.length < 3) continue;
          const batch = batchAt(layer, color, piece[0]);
          const i0 = side ? c : a,
            i1 = side ? b : d,
            i2 = side ? d : b;
          const vertex = (p: MapPoint) => {
            const fx = (p[0] - xs[ix]) / width,
              fz = (p[1] - zs[iz]) / depth;
            const w0 = side ? fx + fz - 1 : 1 - fx - fz,
              w1 = side ? 1 - fx : fx,
              w2 = side ? 1 - fz : fz;
            const y = terrain.getY(i0) * w0 + terrain.getY(i1) * w1 + terrain.getY(i2) * w2,
              nx = normals.getX(i0) * w0 + normals.getX(i1) * w1 + normals.getX(i2) * w2,
              ny = normals.getY(i0) * w0 + normals.getY(i1) * w1 + normals.getY(i2) * w2,
              nz = normals.getZ(i0) * w0 + normals.getZ(i1) * w1 + normals.getZ(i2) * w2;
            // Ground decals share the exact terrain plane; material depth bias and render order layer them.
            const at = reserve(batch, 1),
              { values } = batch;
            values[at] = p[0];
            values[at + 1] = y;
            values[at + 2] = p[1];
            values[at + 3] = nx;
            values[at + 4] = ny;
            values[at + 5] = nz;
            if (surface) {
              const sx = (p[0] - surface.origin[0]) / metersToWorld,
                sz = (p[1] - surface.origin[1]) / metersToWorld;
              values[at + 6] = sz * surface.along[0] - sx * surface.along[1];
              values[at + 7] = surface.start + sx * surface.along[0] + sz * surface.along[1];
              values[at + 8] = surface.halfWidthM;
              values[at + 9] = surface.kind;
            } else batch.surfaced = false;
          };
          for (let i = 1; i < piece.length - 1; i++) {
            const p = piece[0],
              q = piece[i],
              r = piece[i + 1];
            const signedArea = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
            if (Math.abs(signedArea) < 1e-15) continue;
            vertex(p);
            vertex(signedArea < 0 ? q : r);
            vertex(signedArea < 0 ? r : q);
          }
        }
      }
    }
  };
  const heights = terrain.array,
    directions = normals.array,
    corners = new Float64Array(24);
  let cuts = new Float64Array(64);
  /** Two faces per crossed terrain cell, slightly raised instead of cut to the exact ground. */
  const drape = (
    p: MapPoint,
    q: MapPoint,
    offset: MapPoint,
    color: string,
    layer: number,
    surface: MappedSurface3D,
  ) => {
    let cutCount = 1;
    cuts[0] = 0;
    for (let k = 0; k < 2; k++) {
      const axis = k ? zs : xs,
        from = p[k],
        to = q[k],
        low = Math.min(from, to),
        high = Math.max(from, to);
      if (high < axis[0] || low > axis[n - 1]) return;
      for (let i = cell(axis, low); i < n && axis[i] < high; i++) {
        if (axis[i] <= low) continue;
        if (cutCount + 2 > cuts.length) {
          const larger = new Float64Array(cuts.length * 2);
          larger.set(cuts);
          cuts = larger;
        }
        // Kept in order as they come: a street crosses few cells.
        const cut = (axis[i] - from) / (to - from);
        let place = cutCount++;
        for (; place > 0 && cuts[place - 1] > cut; place--) cuts[place] = cuts[place - 1];
        cuts[place] = cut;
      }
    }
    cuts[cutCount++] = 1;
    const batch = batchAt(layer, color, p);
    const lengthM = Math.hypot(q[0] - p[0], q[1] - p[1]) / metersToWorld;
    const place = (at: number, t: number, side: number) => {
      const x = p[0] + (q[0] - p[0]) * t + offset[0] * side,
        z = p[1] + (q[1] - p[1]) * t + offset[1] * side,
        ix = cell(xs, x),
        iz = cell(zs, z),
        fx = (x - xs[ix]) / (xs[ix + 1] - xs[ix]),
        fz = (z - zs[iz]) / (zs[iz + 1] - zs[iz]),
        a = iz * n + ix,
        far = fx + fz > 1,
        corner = far ? a + n + 1 : a,
        height = far
          ? heights[corner * 3 + 1] * (fx + fz - 1) +
            heights[(a + n) * 3 + 1] * (1 - fx) +
            heights[(a + 1) * 3 + 1] * (1 - fz)
          : heights[a * 3 + 1] * (1 - fx - fz) +
            heights[(a + 1) * 3 + 1] * fx +
            heights[(a + n) * 3 + 1] * fz;
      corners[at] = x;
      corners[at + 1] = height + 0.25 * metersToWorld;
      corners[at + 2] = z;
      corners[at + 3] = corner * 3;
      corners[at + 4] = side * surface.halfWidthM;
      corners[at + 5] = surface.start + lengthM * t;
    };
    for (let i = 1; i < cutCount; i++) {
      const a = cuts[i - 1],
        b = cuts[i];
      if (b - a < 1e-6) continue;
      place(0, a, 1);
      place(6, b, -1);
      place(12, a, -1);
      place(18, b, 1);
      let to = reserve(batch, 6);
      const { values } = batch;
      for (let k = 0; k < 6; k++, to += STRIDE) {
        const at = DRAPE_CORNERS[k],
          facing = corners[at + 3];
        values[to] = corners[at];
        values[to + 1] = corners[at + 1];
        values[to + 2] = corners[at + 2];
        values[to + 3] = directions[facing];
        values[to + 4] = directions[facing + 1];
        values[to + 5] = directions[facing + 2];
        values[to + 6] = corners[at + 4];
        values[to + 7] = corners[at + 5];
        values[to + 8] = surface.halfWidthM;
        values[to + 9] = surface.kind;
      }
    }
  };
  const polygon = (
    polygon: MapPolygon,
    color: string,
    layer: number,
    surface?: MappedSurface3D,
  ) => {
    if (!polygon.length || polygon[0].length < 3) return;
    const rings = polygon.map((ring) => ring.map(([x, z]) => new Vector2(x, z)));
    // Three's triangulator removes duplicate closing points in place, before flattening.
    const faces = ShapeUtils.triangulateShape(rings[0], rings.slice(1));
    const points: MapPoint[] = rings.flat().map((p) => [p.x, p.y]);
    for (const face of faces)
      triangle(
        face.map((i) => points[i]),
        color,
        layer,
        surface,
      );
  };
  /** With a class, faces carry their road position; `start` continues the length of a split road. */
  const road = (
    points: MapPoint[],
    width: number,
    color: string,
    layer: number,
    kind?: number,
    start = 0,
    /** Plain roads drop round ends and the wedges in gentle bends; draped ones suit distant roads. */
    detail: "full" | "plain" | "draped" = "full",
  ) => {
    if (points.length < 2 || width <= 0) return;
    const radius = width / 2,
      detailed = detail === "full";
    let travelled = start,
      frame: MappedSurface3D | undefined;
    const arc = (point: MapPoint, start: number, sweep: number) => {
      const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 4)));
      for (let i = 0; i < steps; i++) {
        const angleA = start + (sweep * i) / steps,
          angleB = start + (sweep * (i + 1)) / steps;
        triangle(
          [
            point,
            [point[0] + Math.cos(angleA) * radius, point[1] + Math.sin(angleA) * radius],
            [point[0] + Math.cos(angleB) * radius, point[1] + Math.sin(angleB) * radius],
          ],
          color,
          layer,
          frame,
        );
      }
    };
    let previousAngle: number | undefined, lastPoint: MapPoint | undefined;
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1],
        q = points[i],
        dx = q[0] - p[0],
        dz = q[1] - p[1];
      const length = Math.hypot(dx, dz);
      if (length < 1e-10) continue;
      const angle = Math.atan2(dz, dx),
        nx = (-dz / length) * radius,
        nz = (dx / length) * radius;
      const a: MapPoint = [p[0] + nx, p[1] + nz],
        b: MapPoint = [p[0] - nx, p[1] - nz];
      const c: MapPoint = [q[0] - nx, q[1] - nz],
        d: MapPoint = [q[0] + nx, q[1] + nz];
      if (kind !== undefined)
        frame = {
          origin: p,
          along: [dx / length, dz / length],
          start: travelled,
          halfWidthM: radius / metersToWorld,
          kind,
        };
      travelled += length / metersToWorld;
      if (detail === "draped" && frame) {
        drape(p, q, [nx, nz], color, layer, frame);
        continue;
      }
      triangle([a, b, c], color, layer, frame);
      triangle([a, c, d], color, layer, frame);
      if (previousAngle === undefined) {
        if (detailed) arc(p, angle + Math.PI / 2, Math.PI);
      } else {
        const turn = Math.atan2(Math.sin(angle - previousAngle), Math.cos(angle - previousAngle));
        if (Math.abs(turn) > (detailed ? 1e-5 : 0.3))
          arc(p, previousAngle + ((turn > 0 ? -1 : 1) * Math.PI) / 2, turn);
      }
      previousAngle = angle;
      lastPoint = q;
    }
    if (detailed && lastPoint && previousAngle !== undefined)
      arc(lastPoint, previousAngle - Math.PI / 2, Math.PI);
  };
  const finish = () => {
    const result = [];
    for (const batch of batches.values()) {
      if (!batch.count) continue;
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", take(batch, 0, 3));
      geometry.setAttribute("normal", take(batch, 3, 3));
      if (batch.surfaced) geometry.setAttribute("mapSurface", take(batch, 6, 4));
      geometry.computeBoundingSphere();
      result.push({ geometry, color: batch.color, layer: batch.layer });
    }
    batches.clear();
    return result;
  };
  return { polygon, road, finish };
};

/** Inside natural water the map's alpha falls by this much over the first metres from the shore. */
export const LAND_SHORE_ALPHA = 0.6;
export const LAND_SHORE_M = 12;

export type LandVenue3D = {
  /** 0 lush, 1 parched, 2 bare sand. */
  dryness: number;
  /** Shares of oak, maple, ash, fir, palm and shrub. */
  trees: readonly [number, number, number, number, number, number];
  /** Trees per hectare on open ground. */
  scatter: number;
  /** Farm patchwork beyond the circuit: 0 none, 1 everywhere. */
  fields: number;
  /** Share of slim cypress and umbrella shapes among the broadleaf trees. */
  slim?: number;
  /** Height of the horizon beyond the map, as a share of a mountain range. */
  hills: number;
  /** Storeys used when the map has no height. */
  storeys: readonly [number, number];
  walls: "brick" | "pastel" | "sand" | "concrete";
  roofs: "slate" | "tile" | "flat";
  /** Share of the quay with a boat moored to it. */
  boats?: number;
  /** Paved between the buildings instead of grassy. */
  urban?: boolean;
};

const PARKLAND: LandVenue3D = {
  dryness: 0.12,
  trees: [0.26, 0.34, 0.3, 0.06, 0, 0.04],
  scatter: 1.6,
  fields: 1,
  hills: 0.07,
  storeys: [2, 2],
  walls: "brick",
  roofs: "slate",
};
const FOREST: LandVenue3D = { ...PARKLAND, scatter: 3, fields: 0.6, hills: 0.3, roofs: "tile" };
const DESERT: LandVenue3D = {
  dryness: 1.75,
  trees: [0.05, 0.06, 0, 0, 0.62, 0.27],
  scatter: 0.5,
  fields: 0,
  hills: 0.03,
  storeys: [2, 4],
  walls: "sand",
  roofs: "flat",
};
const CITY: LandVenue3D = {
  ...PARKLAND,
  scatter: 5,
  fields: 0,
  storeys: [3, 9],
  walls: "concrete",
  roofs: "flat",
  urban: true,
};
const VENUES: Record<number, LandVenue3D> = {
  4: { ...PARKLAND, hills: 0.2, dryness: 0.45, scatter: 2.5, roofs: "tile", walls: "pastel" },
  6: {
    ...PARKLAND,
    hills: 0.3,
    dryness: 0.3,
    slim: 0.2,
    scatter: 4,
    roofs: "tile",
    walls: "pastel",
  },
  7: {
    ...FOREST,
    hills: 0.4,
    dryness: 0,
    trees: [0.08, 0.12, 0.12, 0.66, 0, 0.02],
    roofs: "slate",
  },
  9: { ...PARKLAND, dryness: 0.68, trees: [0.3, 0.3, 0.1, 0.02, 0, 0.28], scatter: 4 },
  10: {
    ...CITY,
    urban: false,
    dryness: 0.3,
    trees: [0.3, 0.25, 0.32, 0.03, 0.08, 0.02],
    storeys: [1, 3],
  },
  14: { ...CITY, dryness: 0.1, trees: [0.34, 0.3, 0.2, 0, 0.14, 0.02], roofs: "tile" },
  15: {
    ...PARKLAND,
    hills: 0.35,
    dryness: 0.6,
    trees: [0.2, 0.3, 0.15, 0.2, 0.01, 0.14],
    slim: 0.2,
    roofs: "tile",
    walls: "pastel",
  },
  19: {
    ...FOREST,
    hills: 1.1,
    dryness: 0,
    trees: [0.06, 0.1, 0.1, 0.72, 0, 0.02],
    walls: "pastel",
  },
  22: {
    ...CITY,
    hills: 0.9,
    dryness: 0.5,
    trees: [0.18, 0.28, 0.12, 0.1, 0.2, 0.12],
    slim: 0.35,
    scatter: 14,
    storeys: [4, 11],
    walls: "pastel",
    roofs: "tile",
    boats: 0.62,
  },
  23: { ...CITY, urban: false, dryness: 0.08, scatter: 6, storeys: [2, 4], boats: 0.12 },
  39: {
    ...FOREST,
    hills: 0.12,
    trees: [0.34, 0.34, 0.26, 0.04, 0, 0.02],
    walls: "pastel",
    storeys: [2, 4],
  },
  46: {
    ...FOREST,
    hills: 0.45,
    dryness: 0.15,
    trees: [0.16, 0.24, 0.18, 0.36, 0, 0.06],
    walls: "concrete",
    roofs: "slate",
  },
  49: { ...PARKLAND, trees: [0.2, 0.3, 0.42, 0.04, 0, 0.04], storeys: [2, 5], walls: "concrete" },
  55: {
    ...PARKLAND,
    hills: 0.03,
    dryness: 0.95,
    trees: [0.04, 0.12, 0.08, 0.1, 0, 0.66],
    scatter: 7,
    fields: 0,
    roofs: "tile",
  },
  61: {
    ...CITY,
    dryness: 0,
    trees: [0.34, 0.24, 0.16, 0, 0.24, 0.02],
    scatter: 26,
    storeys: [4, 16],
    boats: 0.015,
  },
  63: DESERT,
  65: { ...CITY, dryness: 0.42, storeys: [1, 4] },
  70: { ...DESERT, urban: true, dryness: 1.6, scatter: 1.4, storeys: [2, 6], boats: 0.5 },
  144: {
    ...CITY,
    hills: 0.25,
    dryness: 0.72,
    trees: [0.2, 0.3, 0.1, 0.18, 0.12, 0.1],
    slim: 0.3,
    walls: "sand",
    boats: 0.08,
  },
  149: { ...DESERT, urban: true, scatter: 1.8, storeys: [2, 6], boats: 0.15 },
  150: { ...DESERT, scatter: 0.3 },
  151: {
    ...CITY,
    dryness: 0.2,
    trees: [0.2, 0.18, 0.1, 0, 0.5, 0.02],
    storeys: [1, 2],
    walls: "pastel",
    roofs: "tile",
  },
  152: { ...DESERT, urban: true, hills: 0.7, dryness: 1.5, scatter: 2, storeys: [1, 4] },
};
export const landVenue3D = (circuitKey?: number): LandVenue3D =>
  VENUES[circuitKey ?? -1] ?? PARKLAND;

/** Repeatable generator so one module never reshuffles another. */
export const landRandom3D = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
};

/** Event fields: cars park on the grass, so nothing there is paved. */
export const isOverflowParking3D = (kind: string, polygon: MapPolygon, metersToWorld: number) => {
  if (kind !== "parking") return false;
  const ring = polygon[0];
  const area = ring.reduce((sum, point, i) => {
    const next = ring[(i + 1) % ring.length];
    return sum + point[0] * next[1] - next[0] * point[1];
  }, 0);
  return Math.abs(area) / 2 / metersToWorld ** 2 > 60_000;
};

const ROAD_WIDTHS: Record<string, number> = {
  motorway: 12,
  trunk: 11,
  primary: 10,
  secondary: 8.5,
  tertiary: 7.5,
  unclassified: 6,
  residential: 6,
  living_street: 5.5,
  motorway_link: 6,
  trunk_link: 6,
  primary_link: 6,
  secondary_link: 6,
  tertiary_link: 6,
  raceway: 9,
  service: 4.6,
  pedestrian: 5,
  track: 2.8,
  footway: 1.9,
  cycleway: 2.4,
  bridleway: 1.6,
  path: 1.4,
  steps: 2,
};
/** Drops points that lie within `tolerance` of the line kept (Douglas-Peucker). */
export const simplifyPath3D = (points: MapPoint[], tolerance: number): MapPoint[] => {
  if (points.length < 3) return points;
  const [ax, az] = points[0],
    [bx, bz] = points[points.length - 1],
    dx = bx - ax,
    dz = bz - az,
    squared = dx * dx + dz * dz;
  let farthest = 0,
    index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, z] = points[i],
      t = squared ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / squared)) : 0,
      distance = Math.hypot(ax + dx * t - x, az + dz * t - z);
    if (distance > farthest) {
      farthest = distance;
      index = i;
    }
  }
  if (farthest <= tolerance) return [points[0], points[points.length - 1]];
  return [
    ...simplifyPath3D(points.slice(0, index + 1), tolerance).slice(0, -1),
    ...simplifyPath3D(points.slice(index), tolerance),
  ];
};

export const mappedRoadWidth3D = (road: { kind: string; widthM?: number }) =>
  road.widthM ?? ROAD_WIDTHS[road.kind] ?? 5;

/** Surface classes, drawn in this order so main roads cross side roads cleanly. */
export const MAP_SURFACE_3D = {
  paved: 0,
  parking: 1,
  dirt: 2,
  footway: 3,
  service: 4,
  minor: 5,
  major: 6,
  motorway: 7,
} as const;
export const mappedRoadClass3D = (kind: string) => {
  if (kind === "track" || kind === "path" || kind === "bridleway") return MAP_SURFACE_3D.dirt;
  if (/^(footway|cycleway|pedestrian|steps|corridor|platform|elevator)$/.test(kind))
    return MAP_SURFACE_3D.footway;
  if (/^(motorway|trunk)$/.test(kind)) return MAP_SURFACE_3D.motorway;
  if (/^(primary|secondary|tertiary|unclassified)$/.test(kind)) return MAP_SURFACE_3D.major;
  if (kind === "service" || kind === "raceway") return MAP_SURFACE_3D.service;
  return MAP_SURFACE_3D.minor;
};
