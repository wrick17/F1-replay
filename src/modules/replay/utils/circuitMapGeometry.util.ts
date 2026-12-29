import type { MapPoint, MapPolygon } from "../types/circuitSurroundings.types";

export const mapBounds = (points: MapPoint[]) => {
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { minX, maxX, minY, maxY };
};

export const mapContainsPoint = (point: MapPoint, polygon: MapPolygon) => {
  const inRing = (ring: MapPoint[]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i],
        b = ring[j];
      if (
        a[1] > point[1] !== b[1] > point[1] &&
        point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0]
      )
        inside = !inside;
    }
    return inside;
  };
  return !!polygon.length && inRing(polygon[0]) && !polygon.slice(1).some(inRing);
};

/** Moves every wall of a footprint inwards; null when nothing would be left. */
export const insetMapPolygon = (polygon: MapPolygon, distance: number): MapPolygon | null => {
  const signedArea = (ring: MapPoint[]) =>
    ring.reduce((sum, [x, y], i) => {
      const [nextX, nextY] = ring[(i + 1) % ring.length];
      return sum + x * nextY - nextX * y;
    }, 0);
  const rings: MapPolygon = [];
  for (const [index, source] of polygon.entries()) {
    const ring = source.filter(([x, y], i) => {
      const [nextX, nextY] = source[(i + 1) % source.length];
      return x !== nextX || y !== nextY;
    });
    if (ring.length < 3) {
      if (index) continue;
      return null;
    }
    const area = signedArea(ring);
    // Courtyards grow while the outline shrinks.
    const shift = Math.sign(area) * (index ? -distance : distance);
    const normals = ring.map(([x, y], i) => {
      const [nextX, nextY] = ring[(i + 1) % ring.length],
        length = Math.hypot(nextX - x, nextY - y);
      return [(y - nextY) / length, (nextX - x) / length];
    });
    const moved = ring.map(([x, y], i): MapPoint => {
      const a = normals[(i || ring.length) - 1],
        b = normals[i],
        // A sharp corner would otherwise shoot far out.
        scale = shift / Math.max(0.35, 1 + a[0] * b[0] + a[1] * b[1]);
      return [x + (a[0] + b[0]) * scale, y + (a[1] + b[1]) * scale];
    });
    const movedArea = signedArea(moved);
    if (!index && (movedArea * area <= 0 || Math.abs(movedArea) >= Math.abs(area))) return null;
    rings.push(moved);
  }
  return rings;
};

const crosses = (a: MapPoint, b: MapPoint, c: MapPoint, d: MapPoint) => {
  const side = (p: MapPoint, q: MapPoint, r: MapPoint) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]) > 0;
  return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);
};

type Block = { polygon: MapPolygon; base: number; top: number };

/**
 * Maps often hold a tower and its podium, or one building twice, with walls or roofs in exactly the
 * same place; drawn like that they flicker. Of each overlapping pair the lower one steps back by
 * `gap` on all sides, into the taller one. Neighbours that only touch stay as they are.
 */
export const separateMapBlocks = (blocks: readonly Block[], gap: number): Block[] => {
  const cell = gap * 120,
    cells = new Map<string, number[]>(),
    result = blocks.slice(),
    steps = new Uint8Array(blocks.length);
  const shapes = blocks.map(({ polygon }) => {
    const inner = insetMapPolygon(polygon, gap * 0.75);
    return inner && { inner, bounds: mapBounds(inner[0]) };
  });
  const overlap = (i: number, j: number) => {
    const a = shapes[i],
      b = shapes[j];
    if (
      !a ||
      !b ||
      a.bounds.minX > b.bounds.maxX ||
      b.bounds.minX > a.bounds.maxX ||
      a.bounds.minY > b.bounds.maxY ||
      b.bounds.minY > a.bounds.maxY
    )
      return false;
    return (
      a.inner[0].some((point) => mapContainsPoint(point, b.inner)) ||
      b.inner[0].some((point) => mapContainsPoint(point, a.inner)) ||
      a.inner[0].some((point, k, ring) =>
        b.inner[0].some((other, l, others) =>
          crosses(point, ring[(k + 1) % ring.length], other, others[(l + 1) % others.length]),
        ),
      )
    );
  };
  const order = blocks.map((_, i) => i).sort((i, j) => blocks[j].top - blocks[i].top || i - j);
  for (const i of order) {
    const shape = shapes[i];
    if (!shape) continue;
    const { minX, maxX, minY, maxY } = shape.bounds,
      taller = new Set<number>();
    for (let x = Math.floor(minX / cell); x <= maxX / cell; x++)
      for (let y = Math.floor(minY / cell); y <= maxY / cell; y++) {
        const key = `${x}:${y}`,
          members = cells.get(key);
        if (!members) cells.set(key, [i]);
        else {
          for (const j of members) taller.add(j);
          members.push(i);
        }
      }
    let { top } = blocks[i];
    for (const j of taller) {
      const above = result[j];
      if (above.base > top || !overlap(i, j)) continue;
      steps[i] = Math.max(steps[i], steps[j] + 1);
      if (top > above.top - gap) top = above.top - gap;
    }
    if (!steps[i]) continue;
    result[i] = {
      ...blocks[i],
      // Something always stays standing, however many roofs share one height.
      top: Math.max(top, (blocks[i].base + blocks[i].top) / 2),
      polygon: insetMapPolygon(blocks[i].polygon, gap * steps[i]) ?? shape.inner,
    };
  }
  return result;
};

export const mapPolygonPath = (polygon: MapPolygon, scale = 1000) =>
  polygon
    .map(
      (ring) =>
        `${ring
          .map(
            (point, i) =>
              `${i ? "L" : "M"}${(point[0] * scale).toFixed(2)},${(point[1] * scale).toFixed(2)}`,
          )
          .join(" ")}Z`,
    )
    .join(" ");

export const MAP_COLORS = {
  ground: "#657564",
  grass: "#728168",
  wood: "#435f50",
  water: "#456f80",
  paved: "#8d928b",
  parking: "#777f7d",
  road: "#a0a39a",
  building: "#c4c9bd",
  roof: "#d5d8ce",
};

/** Bilinear sampling of the cached sea-level elevation grid in replay coordinates. */
export const sampleMapTerrain = (
  terrain: import("../types/circuitSurroundings.types").CircuitSurroundings["terrain"],
  point: MapPoint,
) => {
  if (!terrain || terrain.width < 2 || terrain.height < 2) return undefined;
  const [minX, minY, maxX, maxY] = terrain.bounds;
  if (point[0] < minX || point[0] > maxX || point[1] < minY || point[1] > maxY) return undefined;
  const x = ((point[0] - minX) / (maxX - minX)) * (terrain.width - 1),
    y = ((point[1] - minY) / (maxY - minY)) * (terrain.height - 1);
  const ix = Math.min(Math.floor(x), terrain.width - 2),
    iy = Math.min(Math.floor(y), terrain.height - 2);
  const tx = x - ix,
    ty = y - iy;
  const corner = iy * terrain.width + ix,
    a = terrain.heights[corner],
    b = terrain.heights[corner + 1],
    c = terrain.heights[corner + terrain.width],
    d = terrain.heights[corner + terrain.width + 1];
  const height = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  // Any missing corner makes the sum missing too.
  return Number.isFinite(height) ? height : undefined;
};

/** Visible SVG coordinates for the full screen, without changing the track's existing transform. */
export const mapScreenBounds2D = (
  matrix: { a: number; b: number; c: number; d: number; e: number; f: number },
  width: number,
  height: number,
) => {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (Math.abs(determinant) < 1e-12) return undefined;
  const points: MapPoint[] = [];
  for (const x of [0, width])
    for (const y of [0, height]) {
      const dx = x - matrix.e,
        dy = y - matrix.f;
      points.push([
        (matrix.d * dx - matrix.c * dy) / determinant,
        (-matrix.b * dx + matrix.a * dy) / determinant,
      ]);
    }
  const bounds = mapBounds(points);
  return { ...bounds, width: bounds.maxX - bounds.minX, height: bounds.maxY - bounds.minY };
};
