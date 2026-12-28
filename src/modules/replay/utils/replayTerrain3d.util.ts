import {
  float,
  fwidth,
  hash,
  mix,
  positionWorld,
  sin,
  smoothstep,
  texture,
  vec2,
  vec3,
} from "three/tsl";
import {
  CanvasTexture,
  Float32BufferAttribute,
  LinearMipmapLinearFilter,
  MathUtils,
  Mesh,
  NoColorSpace,
  type Node,
  PlaneGeometry,
} from "three/webgpu";
import type { CircuitSurroundings, MapPoint, MapPolygon } from "../types/circuitSurroundings.types";
import { mapBounds, mapContainsPoint, sampleMapTerrain } from "./circuitMapGeometry.util";
import {
  isOverflowParking3D,
  LAND_SHORE_ALPHA,
  LAND_SHORE_M,
  landRandom3D,
  landVenue3D,
  MAP_SURFACE_3D,
  mappedRoadClass3D,
  mappedRoadWidth3D,
} from "./mappedGround3d.util";
import { ASPHALT_TONE_3D, createMappedWorld3D } from "./mappedWorld3d.util";
import type { ReplayAtmosphereState3D } from "./replayAtmosphere3d.util";
import { finishReplayBuild3D, type ReplayBuilt3D } from "./replayBuild3d.util";
import { createReplayCanvas3D } from "./replayCanvas3d.util";
import { REPLAY_GROUND_TINTS_3D } from "./replayMaterials3d.util";
import { pitLaneOffset3D } from "./replayPitLane3d.util";
import {
  barrierOffset,
  gravelOuter,
  REPLAY_CLUSTERED_LIGHT_LIMIT_3D,
  type ReplayWorldContext3D,
  roadHalfWidth,
  roadHeight,
} from "./replayWorldContext3d.util";
import {
  buildTrackRibbon3D,
  distanceToTrack3D,
  nearestPathPoint3D,
  offsetTrackFrame3D,
  PIT_LANE_3D,
  projectTrackPosition3D,
  REPLAY_ELEVATION_SCALE_3D,
  type TrackPoint3D,
  terrainHeight3D,
  terrainRoadClearance3D,
} from "./track3d.util";

const LAND_MAP_SIZE = 2048;
/** Tints stay below 2.4; a full blue channel marks city paving instead. */
const LAND_TINT_RANGE = 4;
const PAVING = [1.2, 1.2, LAND_TINT_RANGE] as const;
type Tint = readonly [number, number, number];

const canvas2D = (size: number, readBack: boolean) =>
  createReplayCanvas3D(size, size, { willReadFrequently: readBack });

/**
 * The surroundings painted from above: `tint` colours the ground with soft natural edges, and
 * `mask` answers where trees may stand (R woodland, G occupied, B water).
 */
function* createLandMap3D(world: ReplayWorldContext3D) {
  const { surroundings, center, span, metersToWorld, trackSamples, pitSamples } = world;
  const venue = landVenue3D(surroundings?.circuitKey);
  const ring = surroundings?.coverage[0] ?? [];
  const half = ring.length
    ? Math.max(...ring.map(([x, z]) => Math.max(Math.abs(x - center.x), Math.abs(z - center.z))))
    : span * 2.6;
  const minX = center.x - half,
    minZ = center.z - half,
    scale = LAND_MAP_SIZE / (half * 2),
    metre = metersToWorld * scale;
  const random = landRandom3D((surroundings?.circuitKey ?? 1) * 7919);
  const mask = canvas2D(LAND_MAP_SIZE, true),
    tint = canvas2D(LAND_MAP_SIZE, false);
  mask.lineJoin = mask.lineCap = tint.lineJoin = tint.lineCap = "round";
  mask.globalCompositeOperation = "lighter";
  const css = (value: Tint, alpha = 1) =>
    `rgba(${value.map((channel) => Math.round(MathUtils.clamp((channel / LAND_TINT_RANGE) * 255, 0, 255))).join(",")},${alpha})`;
  const vary = (value: Tint, amount: number): Tint => {
    const light = 1 + (random() - 0.5) * amount;
    return [
      value[0] * light * (1 + (random() - 0.5) * amount * 0.5),
      value[1] * light,
      value[2] * light * (1 + (random() - 0.5) * amount * 0.5),
    ];
  };
  const trace = (path: Path2D, points: readonly MapPoint[], close: boolean) => {
    for (let i = 0; i < points.length; i++) {
      const x = (points[i][0] - minX) * scale,
        z = (points[i][1] - minZ) * scale;
      if (i) path.lineTo(x, z);
      else path.moveTo(x, z);
    }
    if (close) path.closePath();
    return path;
  };
  const line = (points: readonly MapPoint[], close = false) => trace(new Path2D(), points, close);
  const shape = (polygon: MapPolygon) => {
    const path = new Path2D();
    for (const item of polygon) trace(path, item, true);
    return path;
  };
  /**
   * The browser keeps drawing calls and paints them all at the first read, so a small read now and
   * then spreads that work out.
   */
  let drawn = 0;
  const due = (every: number) => {
    if (++drawn % every) return false;
    mask.getImageData(0, 0, 1, 1);
    return true;
  };
  const tints = REPLAY_GROUND_TINTS_3D;
  const arid = venue.dryness > 1.2;
  const circuit = line(
    trackSamples.map((point): MapPoint => [point.x, point.z]),
    true,
  );
  const pit = line(pitSamples.map((point): MapPoint => [point.x, point.z]));

  tint.fillStyle = css(arid ? tints.sand : tints.park);
  tint.fillRect(0, 0, LAND_MAP_SIZE, LAND_MAP_SIZE);
  const hedges: [number, number, number, number][] = [];
  if (venue.fields) {
    // Farm parcels: one turned grid whose rows split at different places.
    const turn = random() * Math.PI,
      reach = LAND_MAP_SIZE * 0.75,
      rowHeight = 210 * metre;
    const toWorld = (x: number, y: number): MapPoint => [
      minX + (LAND_MAP_SIZE / 2 + x * Math.cos(turn) - y * Math.sin(turn)) / scale,
      minZ + (LAND_MAP_SIZE / 2 + x * Math.sin(turn) + y * Math.cos(turn)) / scale,
    ];
    tint.save();
    tint.translate(LAND_MAP_SIZE / 2, LAND_MAP_SIZE / 2);
    tint.rotate(turn);
    for (let y = -reach; y < reach; ) {
      const height = rowHeight * (0.6 + random() * 0.9);
      for (let x = -reach - random() * rowHeight; x < reach; ) {
        const width = rowHeight * (0.7 + random() * 1.4),
          choice = random(),
          color = vary(
            choice < 0.36 * venue.fields
              ? tints.crop
              : choice < 0.7 * venue.fields
                ? tints.field
                : choice < 0.76 * venue.fields
                  ? tints.earth
                  : tints.park,
            0.22,
          );
        tint.fillStyle = css(color);
        tint.fillRect(x, y, width, height);
        // Tramlines follow the long side of the parcel.
        tint.strokeStyle = "rgba(0,0,0,0.07)";
        tint.lineWidth = Math.max(0.6, 1.6 * metre);
        tint.beginPath();
        const step = 24 * metre;
        if (width > height)
          for (let row = step / 2; row < height; row += step) {
            tint.moveTo(x, y + row);
            tint.lineTo(x + width, y + row);
          }
        else
          for (let row = step / 2; row < width; row += step) {
            tint.moveTo(x + row, y);
            tint.lineTo(x + row, y + height);
          }
        tint.stroke();
        // Rough grass and shade along the hedge.
        tint.strokeStyle = css(tints.wood, 0.55);
        tint.lineWidth = 5 * metre;
        tint.strokeRect(x, y, width, height);
        hedges.push([...toWorld(x, y), ...toWorld(x + width, y)]);
        hedges.push([...toWorld(x, y), ...toWorld(x, y + height)]);
        x += width;
      }
      y += height;
    }
    tint.restore();
    // The venue itself is mown grass, fading into the farmland.
    tint.fillStyle = tint.strokeStyle = css(tints.park, 0.4);
    for (const width of [620, 480, 360, 240]) {
      tint.lineWidth = width * metre;
      tint.stroke(circuit);
    }
    tint.fill(circuit);
    tint.fill(circuit);
  }
  /** Soft dry, lush and worn patches of 20 to 180 m, so broad lawns do not read as one colour. */
  const patches = () => {
    const shades = (
      arid
        ? [tints.earth, [1.18, 1.14, 1.08], [0.82, 0.8, 0.78]]
        : [[1.5, 1.16, 1.12], [0.72, 0.86, 0.74], tints.crop, [1.25, 1.02, 1.1]]
    ).map((shade) => {
      const gradient = tint.createRadialGradient(0, 0, 0, 0, 0, 1);
      gradient.addColorStop(0, css(shade as Tint, 1));
      gradient.addColorStop(0.45, css(shade as Tint, 0.6));
      gradient.addColorStop(1, css(shade as Tint, 0));
      return gradient;
    });
    for (let i = 0; i < 1100; i++) {
      const radius = (20 + 160 * random() ** 3) * metre;
      tint.save();
      tint.translate(random() * LAND_MAP_SIZE, random() * LAND_MAP_SIZE);
      tint.rotate(random() * Math.PI);
      tint.scale(radius, radius * (0.3 + random() * 0.5));
      tint.globalAlpha = 0.14 + random() * 0.26;
      tint.fillStyle = shades[Math.floor(random() * shades.length)];
      tint.fillRect(-1, -1, 2, 2);
      tint.restore();
    }
  };
  yield;
  // Paving is marked in the same map, so in cities the patches go underneath it.
  if (venue.urban || !surroundings) patches();
  if (surroundings) {
    const areas = (kind: string) =>
      surroundings.areas.filter((area) => area.kind === kind).flatMap((area) => area.polygons);
    if (venue.urban) {
      tint.fillStyle = tint.strokeStyle = css(PAVING);
      for (const building of surroundings.buildings) {
        if (due(1000)) yield;
        for (const polygon of building.polygons) {
          const path = line(polygon[0], true);
          tint.lineWidth = 26 * metre;
          tint.fill(path);
          tint.stroke(path);
        }
      }
      for (const road of surroundings.roads) {
        const kind = mappedRoadClass3D(road.kind);
        if (road.tunnel || kind < MAP_SURFACE_3D.service) continue;
        tint.lineWidth = (mappedRoadWidth3D(road) + 13) * metre;
        tint.stroke(line(road.points));
      }
      // Bare desert soil beside a city street would read as a building site.
      tint.lineWidth = (arid ? 170 : 90) * metre;
      tint.stroke(circuit);
      for (const polygon of areas("water")) {
        tint.lineWidth = 36 * metre;
        tint.stroke(shape(polygon));
      }
    }
    if (!arid)
      for (const polygon of areas("grass")) {
        const path = shape(polygon),
          choice = random(),
          far = venue.fields > 0 && choice > 0.45;
        tint.fillStyle = css(
          vary(far ? (choice > 0.8 ? tints.crop : tints.field) : tints.lawn, 0.25),
          far ? 0.75 : 0.85,
        );
        tint.fill(path, "evenodd");
      }
    if (!venue.urban) patches();
    yield;
    mask.fillStyle = "#f00";
    for (const polygon of areas("wood")) {
      const path = shape(polygon);
      tint.fillStyle = css(arid ? tints.earth : tints.wood, 0.9);
      tint.fill(path, "evenodd");
      tint.strokeStyle = css(tints.wood, 0.4);
      tint.lineWidth = 9 * metre;
      tint.stroke(path);
      mask.fill(path, "evenodd");
    }
    // Car parks count as occupied but stay below the level of roads and buildings.
    mask.fillStyle = mask.strokeStyle = "#003c00";
    for (const polygon of [...areas("paved"), ...areas("parking")]) {
      const path = shape(polygon);
      if (!venue.urban && isOverflowParking3D("parking", polygon, metersToWorld)) {
        tint.fillStyle = css(arid ? tints.sand : [1.35, 1.08, 1.1], 0.6);
        tint.fill(path, "evenodd");
      }
      // Worn, dusty verge around every hard surface.
      for (const [width, alpha] of venue.urban
        ? []
        : [
            [14, 0.25],
            [6, 0.45],
          ]) {
        tint.strokeStyle = css(arid ? tints.sand : [1.25, 1.02, 1.1], alpha);
        tint.lineWidth = width * metre;
        tint.stroke(path);
      }
      mask.lineWidth = 3 * metre;
      mask.fill(path, "evenodd");
      mask.stroke(path);
    }
    yield;
    mask.fillStyle = mask.strokeStyle = "#00c800";
    for (const road of surroundings.roads) {
      if (due(1000)) yield;
      if (road.tunnel) continue;
      const path = line(road.points),
        width = mappedRoadWidth3D(road),
        soft = mappedRoadClass3D(road.kind) === MAP_SURFACE_3D.dirt;
      tint.strokeStyle = css(arid ? tints.sand : [1.3, 1.02, 1.12], soft ? 0.35 : 0.3);
      tint.lineWidth = (width + (soft ? 2.5 : 5)) * metre;
      if (!venue.urban) {
        tint.stroke(path);
        // Trodden, mown shoulder fading into the grass.
        if (!soft && width > 3) {
          tint.globalAlpha = 0.45;
          tint.lineWidth = (width + 17) * metre;
          tint.stroke(path);
          tint.globalAlpha = 1;
        }
      }
      mask.lineWidth = (width + 3) * metre;
      mask.stroke(path);
    }
    mask.lineWidth = 4 * metre;
    for (const building of surroundings.buildings) {
      if (due(1000)) yield;
      for (const polygon of building.polygons) {
        const path = shape(polygon);
        mask.fill(path);
        mask.stroke(path);
      }
    }
    for (const polygon of areas("water")) {
      const path = shape(polygon);
      for (const [width, alpha] of venue.urban
        ? []
        : [
            [18, 0.2],
            [9, 0.35],
          ]) {
        tint.strokeStyle = css(arid ? [1.05, 1.05, 1] : [1.1, 0.9, 1], alpha);
        tint.lineWidth = width * metre;
        tint.stroke(path);
      }
      if (!venue.urban) {
        // Damp earth, darkest at the water and fading out over the grass.
        const damp: Tint = arid ? [0.62, 0.58, 0.55] : [0.62, 0.46, 0.5];
        tint.strokeStyle = css(damp, 0.3);
        for (const width of [7, 4]) {
          tint.lineWidth = width * metre;
          tint.stroke(path);
        }
        const ring = polygon[0],
          area = Math.abs(
            ring.reduce((sum, [x, z], i) => {
              const [nextX, nextZ] = ring[(i + 1) % ring.length];
              return sum + x * nextZ - nextX * z;
            }, 0),
          ),
          length = ring.reduce((sum, [x, z], i) => {
            const [nextX, nextZ] = ring[(i + 1) % ring.length];
            return sum + Math.hypot(nextX - x, nextZ - z);
          }, 0);
        tint.save();
        tint.globalCompositeOperation = "destination-out";
        tint.fillStyle = tint.strokeStyle = `rgba(0,0,0,${LAND_SHORE_ALPHA})`;
        // Streams keep their mapped edge; the bank would swallow them.
        if (area / length < 14 * metersToWorld) {
          tint.fill(path, "evenodd");
        } else {
          tint.fill(path, "evenodd");
          tint.clip(path, "evenodd");
          tint.globalCompositeOperation = "destination-over";
          const steps = 6;
          for (let step = 1; step <= steps; step++) {
            tint.strokeStyle = css(damp, 1 / (steps + 1 - step));
            tint.lineWidth = ((steps + 1 - step) / steps) * LAND_SHORE_M * 2 * metre;
            tint.stroke(path);
          }
        }
        tint.restore();
      }
      mask.fillStyle = mask.strokeStyle = "#00f";
      mask.lineWidth = 5 * metre;
      mask.fill(path, "evenodd");
      mask.stroke(path);
    }
  }
  // Barriers, fences and run-off stay clear of planting.
  mask.strokeStyle = "#0f0";
  mask.lineWidth = (barrierOffset + 9 * metersToWorld) * 2 * scale;
  mask.stroke(circuit);
  mask.lineWidth = (PIT_LANE_3D.halfWidthM + 30) * metersToWorld * 2 * scale;
  mask.stroke(pit);

  const nearSize = 256,
    near = canvas2D(nearSize, true),
    nearScale = nearSize / LAND_MAP_SIZE;
  near.scale(nearScale, nearScale);
  near.lineWidth = 760 * metre;
  near.lineJoin = "round";
  near.stroke(circuit);
  near.fill(circuit);
  yield;
  const nearPixels = near.getImageData(0, 0, nearSize, nearSize).data;
  yield;
  const pixels = new Uint8ClampedArray(LAND_MAP_SIZE * LAND_MAP_SIZE * 4),
    strip = LAND_MAP_SIZE / 4;
  for (let row = 0; row < LAND_MAP_SIZE; row += strip) {
    pixels.set(mask.getImageData(0, row, LAND_MAP_SIZE, strip).data, row * LAND_MAP_SIZE * 4);
    yield;
  }
  mask.canvas.width = near.canvas.width = 0;

  const map = new CanvasTexture(tint.canvas);
  map.flipY = false;
  map.colorSpace = NoColorSpace;
  map.minFilter = LinearMipmapLinearFilter;
  map.anisotropy = 8;
  const sample = (x: number, z: number) => {
    const column = Math.floor((x - minX) * scale),
      row = Math.floor((z - minZ) * scale);
    return column < 0 || row < 0 || column >= LAND_MAP_SIZE || row >= LAND_MAP_SIZE
      ? -1
      : (row * LAND_MAP_SIZE + column) * 4;
  };
  return {
    venue,
    map,
    hedges,
    minX,
    minZ,
    size: half * 2,
    /** Woodland, open ground, or somewhere nothing can grow. */
    at: (x: number, z: number): "wood" | "open" | "blocked" => {
      const index = sample(x, z);
      if (index < 0 || pixels[index + 1] > 20 || pixels[index + 2] > 20) return "blocked";
      return pixels[index] > 127 ? "wood" : "open";
    },
    water: (x: number, z: number) => {
      const index = sample(x, z);
      return index >= 0 && pixels[index + 2] > 20 && pixels[index + 1] <= 20;
    },
    /** Water, also where a bridge or path is mapped across it. */
    wet: (x: number, z: number) => {
      const index = sample(x, z);
      return index >= 0 && pixels[index + 2] > 127;
    },
    /** A road, building or the circuit, but not a car park. */
    built: (x: number, z: number) => {
      const index = sample(x, z);
      return index < 0 || pixels[index + 1] > 125;
    },
    /** Within about 400 m of the circuit, where trees stand one by one. */
    near: (x: number, z: number) => {
      const column = Math.floor((x - minX) * scale * nearScale),
        row = Math.floor((z - minZ) * scale * nearScale);
      return (
        column >= 0 &&
        row >= 0 &&
        column < nearSize &&
        row < nearSize &&
        nearPixels[(row * nearSize + column) * 4 + 3] > 127
      );
    },
  };
}
export type LandMap3D = ReplayBuilt3D<typeof createLandMap3D>;
const landMaps = new WeakMap<ReplayWorldContext3D, LandMap3D>();
/** One painted map per world, shared by the ground, the planting and the boats. */
function* buildLandMap3D(world: ReplayWorldContext3D) {
  let map = landMaps.get(world);
  if (!map) {
    map = yield* createLandMap3D(world);
    landMaps.set(world, map);
  }
  return map;
}
export const landMap3D = (world: ReplayWorldContext3D) =>
  finishReplayBuild3D(buildLandMap3D(world));

/**
 * The survey is a surface model, so city blocks stand in it as hills. Covered samples take the level
 * of the open ground around them, narrow bumps between them are cut off, and nothing drops by more
 * than the buildings there are tall, which leaves real slopes alone.
 */
export function* bareTerrain3D({ terrain, buildings }: CircuitSurroundings) {
  if (!terrain) return undefined;
  const { width, height, bounds, heights } = terrain,
    [minX, minZ, maxX, maxZ] = bounds,
    stepX = (maxX - minX) / (width - 1),
    stepZ = (maxZ - minZ) / (height - 1),
    covered = new Uint8Array(width * height),
    share = new Float32Array(width * height);
  let tall: Float32Array = new Float32Array(width * height);
  for (const { polygons, heightM, levels, minHeightM } of buildings)
    for (const polygon of polygons) {
      if (minHeightM || !polygon[0]?.length) continue;
      const box = mapBounds(polygon[0]),
        top = heightM ?? (levels ?? 4) * 3.3,
        fromX = Math.max(0, Math.floor((box.minX - minX) / stepX)),
        toX = Math.min(width - 1, Math.ceil((box.maxX - minX) / stepX)),
        fromZ = Math.max(0, Math.floor((box.minY - minZ) / stepZ)),
        toZ = Math.min(height - 1, Math.ceil((box.maxY - minZ) / stepZ));
      // Small houses fall between samples, so they count by area at the nearest one.
      const area = (box.maxX - box.minX) * (box.maxY - box.minY),
        small = area < stepX * stepZ;
      for (let z = fromZ; z <= toZ; z++)
        for (let x = fromX; x <= toX; x++) {
          const index = z * width + x;
          tall[index] = Math.max(tall[index], top);
          if (!small && mapContainsPoint([minX + x * stepX, minZ + z * stepZ], polygon))
            share[index] = 1;
        }
      if (small) {
        const x = Math.round(((box.minX + box.maxX) / 2 - minX) / stepX),
          z = Math.round(((box.minY + box.maxY) / 2 - minZ) / stepZ);
        if (x >= 0 && z >= 0 && x < width && z < height)
          share[z * width + x] += (area * 0.8) / (stepX * stepZ);
      }
    }
  for (let i = 0; i < covered.length; i++) covered[i] = share[i] > 0.3 ? 1 : 0;
  /** Combines each sample with its neighbours along both axes in turn. */
  const spread = (source: Float32Array, radius: number, join: (a: number, b: number) => number) => {
    let from = source;
    for (const stride of [1, width]) {
      const to = from.slice();
      const alongX = stride === 1;
      for (let k = -radius; k <= radius; k++) {
        if (!k) continue;
        const [fromX, toX] = alongX ? [Math.max(0, -k), Math.min(width, width - k)] : [0, width],
          [fromZ, toZ] = alongX ? [0, height] : [Math.max(0, -k), Math.min(height, height - k)];
        for (let z = fromZ; z < toZ; z++)
          for (let x = fromX; x < toX; x++) {
            const index = z * width + x;
            to[index] = join(to[index], from[index + k * stride]);
          }
      }
      from = to;
    }
    return from;
  };
  const sum = (a: number, b: number) => a + b,
    built = spread(
      Float32Array.from(share, (value) => Math.min(1, value)),
      2,
      sum,
    ).map((value) => MathUtils.smoothstep(value / 25, 0.08, 0.25));
  tall = spread(tall, 1, Math.max);

  yield;
  const surface = Float32Array.from(heights),
    level = surface.slice();
  // Fill the covered samples from their edges inwards, then let them settle.
  let holes = Array.from(covered.keys()).filter((index) => covered[index]);
  const known = Uint8Array.from(covered, (value) => 1 - value);
  const around = (index: number, visit: (neighbour: number) => void) => {
    const x = index % width;
    if (x > 0) visit(index - 1);
    if (x < width - 1) visit(index + 1);
    if (index >= width) visit(index - width);
    if (index < width * (height - 1)) visit(index + width);
  };
  const all = holes;
  while (holes.length) {
    const filled = holes.filter((index) => {
      let total = 0,
        count = 0;
      around(index, (neighbour) => {
        if (!known[neighbour]) return;
        total += level[neighbour];
        count++;
      });
      if (count) level[index] = total / count;
      return count > 0;
    });
    if (!filled.length) break;
    for (const index of filled) known[index] = 1;
    holes = holes.filter((index) => !known[index]);
  }
  for (let pass = 0; pass < 24; pass++) {
    if (pass % 8 === 0) yield;
    for (const index of all) {
      const x = index % width;
      let total = 0,
        count = 0;
      if (x > 0) {
        total += level[index - 1];
        count++;
      }
      if (x < width - 1) {
        total += level[index + 1];
        count++;
      }
      if (index >= width) {
        total += level[index - width];
        count++;
      }
      if (index < width * (height - 1)) {
        total += level[index + width];
        count++;
      }
      level[index] = total / count;
    }
  }
  for (let i = 0; i < level.length; i++) level[i] = Math.min(level[i], surface[i]);
  yield;
  const opened = spread(spread(level, 2, Math.min), 2, Math.max);
  let bare = level.map((value, i) => {
    const target = MathUtils.lerp(value, Math.min(value, opened[i]), built[i]);
    return Math.max(target, surface[i] - tall[i] * 1.1);
  });
  for (let pass = 0; pass < 2; pass++) {
    const soft = spread(bare, 1, sum);
    bare = bare.map((value, i) => {
      const x = i % width,
        edge = x === 0 || x === width - 1 || i < width || i >= width * (height - 1);
      return edge ? value : MathUtils.lerp(value, soft[i] / 9, built[i]);
    });
  }
  return { ...terrain, heights: Array.from(bare) };
}

/** Bank behind the garages: one metre up or down for every two metres out. */
const PIT_BANK_SLOPE = 0.5;

/** The pit lane as drawn, and the level platform its garages stand on. */
const pitPlatform3D = ({ pitCurve, pitPlan, metersToWorld }: ReplayWorldContext3D) => {
  if (!pitCurve || !pitPlan?.bays.length) return null;
  const { bays, spacingM, side, fastLaneOffsetM } = pitPlan,
    length = pitCurve.getLength() / metersToWorld,
    steps = Math.max(2, Math.ceil(length / 4)),
    from = bays[0].alongM - spacingM / 2 - 20,
    to = bays[bays.length - 1].alongM + spacingM / 2 + 20;
  const frames = Array.from({ length: steps + 1 }, (_, index) => {
    const progress = index / steps,
      alongM = progress * length,
      tangent = pitCurve.getTangentAt(progress),
      shift = side * pitLaneOffset3D(pitPlan, alongM) * metersToWorld,
      { x, z } = offsetTrackFrame3D({ point: pitCurve.getPointAt(progress), tangent }, shift);
    return { alongM, tangent, point: { x, y: pitCurve.getPointAt(progress).y, z } };
  });
  return {
    side,
    frames,
    row: frames.filter(({ alongM }) => alongM >= from - 4 && alongM <= to + 4),
    wallM: PIT_LANE_3D.halfWidthM,
    // Reaches past the plan's own offset, so the back wall never stands in the bank.
    backM: PIT_LANE_3D.garageBackM + 2 + fastLaneOffsetM,
  };
};

export function* createReplayTerrain3D(world: ReplayWorldContext3D) {
  const {
    scene,
    center,
    span,
    surroundings,
    hasElevation,
    trackSamples,
    pitSamples,
    terrainFrames,
    bridgeRange,
    pitCurve,
    poleFrames,
  } = world;
  const land = yield* buildLandMap3D(world);
  yield;
  const { venue } = land;
  const groundMaterial = world.materials.clone("ground");
  {
    // Wavering lookups turn the straight map edges into ragged natural ones.
    const metres = positionWorld.xz.div(world.metersToWorld);
    const waver = vec2(
      sin(metres.x.div(6.1).add(sin(metres.y.div(9.7)).mul(1.9))).add(sin(metres.y.div(2.9))),
      sin(metres.y.div(6.7).add(sin(metres.x.div(8.3)).mul(1.7))).add(sin(metres.x.div(3.1))),
    ).mul(1.3 * world.metersToWorld);
    const uv = positionWorld.xz.add(waver).sub(vec2(land.minX, land.minZ)).div(land.size);
    const edge = uv.sub(0.5).abs();
    const inside = smoothstep(0.46, 0.5, edge.x.max(edge.y)).oneMinus();
    const painted = texture(land.map, uv).rgb.mul(LAND_TINT_RANGE) as unknown as Node<"vec3">;
    const outside = vec3(
      ...(venue.dryness > 1.2 ? REPLAY_GROUND_TINTS_3D.sand : REPLAY_GROUND_TINTS_3D.field),
    );
    // Blue above every real tint only marks paving, so it must not colour the soil at the seam.
    const tinted = venue.urban ? vec3(painted.xy, painted.z.min(painted.y.mul(1.05))) : painted;
    const soil = (groundMaterial.colorNode as unknown as Node<"vec3">).mul(
      outside.mul(float(1).sub(inside)).add(tinted.mul(inside)),
    );
    // Cast slabs with dark joints and slightly uneven bays, blending to their average with distance.
    const joints = (size: number, width: number) => {
      const cell = metres.div(size),
        pixel = fwidth(cell).max(1e-4),
        gap = cell.fract().sub(0.5).abs().sub(0.5).abs(),
        line = float(width / size / 2)
          .sub(gap)
          .div(pixel)
          .add(0.5)
          .clamp()
          .mul(
            float(width / size)
              .div(pixel)
              .min(1),
          );
      return line.x.max(line.y);
    };
    const slabs = joints(6, 0.09).max(joints(1.5, 0.035).mul(0.7));
    const bayCell = metres.div(6).floor().add(8192),
      bay = mix(
        hash(bayCell.x.add(bayCell.y.mul(16384))),
        float(0.5),
        smoothstep(1.5, 5, fwidth(metres.x).max(fwidth(metres.y))),
      );
    const paving = (world.materials.road.colorNode as unknown as Node<"vec3">)
      .mul(vec3(...ASPHALT_TONE_3D))
      .mul(venue.dryness > 1.2 ? vec3(2.45, 2.36, 2.24) : vec3(2.1, 2.05, 2))
      .mul(slabs.mul(0.3).oneMinus())
      .mul(bay.mul(0.14).add(0.93));
    groundMaterial.colorNode = venue.urban
      ? mix(soil, paving, smoothstep(1.8, 2.8, painted.z).mul(inside))
      : soil;
  }
  const gridSegments = surroundings ? 320 : 220;
  const gridSide = gridSegments + 1;
  const denseHalfCount = gridSegments / 2 - 10;
  const denseExtent = surroundings ? 2.3 : 1.5;
  const groundGeometry = new PlaneGeometry(span * 36, span * 36, gridSegments, gridSegments);
  groundGeometry.rotateX(-Math.PI / 2);
  const positions = groundGeometry.getAttribute("position");
  const grid = Array.from({ length: gridSide }, (_, index) => {
    if (!hasElevation && !surroundings) return (index / gridSegments - 0.5) * span * 36;
    if (index < 10) return -span * (denseExtent + (18 - denseExtent) * ((10 - index) / 10) ** 2);
    if (index > gridSegments - 10)
      return span * (denseExtent + (18 - denseExtent) * ((index - (gridSegments - 10)) / 10) ** 2);
    return ((index - gridSegments / 2) / denseHalfCount) * span * denseExtent;
  });
  const gridLocation = (value: number) => {
    let low = 0;
    let high = gridSegments;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (value < grid[middle]) high = middle;
      else low = middle;
    }
    return {
      index: low,
      fraction: MathUtils.clamp((value - grid[low]) / (grid[low + 1] - grid[low]), 0, 1),
    };
  };
  const terrainY = (worldX: number, worldZ: number) => {
    const x = gridLocation(worldX - center.x);
    const z = gridLocation(worldZ - center.z);
    const { index: ix, fraction: fx } = x;
    const { index: iz, fraction: fz } = z;
    const a = positions.getY(iz * gridSide + ix);
    const b = positions.getY((iz + 1) * gridSide + ix);
    const c = positions.getY((iz + 1) * gridSide + ix + 1);
    const d = positions.getY(iz * gridSide + ix + 1);
    return fx + fz <= 1
      ? a + (d - a) * fx + (b - a) * fz
      : c + (b - c) * (1 - fx) + (d - c) * (1 - fz);
  };
  world.terrainY = terrainY;
  yield;
  const survey = surroundings ? yield* bareTerrain3D(surroundings) : undefined;
  yield;
  const terrainOffsets =
    surroundings && survey
      ? trackSamples
          .map((point) => {
            const height = sampleMapTerrain(survey, [point.x, point.z]);
            return height === undefined
              ? NaN
              : height - point.y / (surroundings.metersToWorld * REPLAY_ELEVATION_SCALE_3D);
          })
          .filter(Number.isFinite)
          .sort((a, b) => a - b)
      : [];
  const terrainDatum = terrainOffsets[Math.floor(terrainOffsets.length / 2)] ?? 0;
  const hasMappedTerrain = !!terrainOffsets.length;
  const lowestTerrain = (survey?.heights ?? []).reduce(
    (lowest, value) => (Number.isFinite(value) ? Math.min(lowest, value) : lowest),
    Infinity,
  );
  const groundInfo = new Float32Array(positions.count * 2);
  // Slow waves over the grid, one factor per column and one per row.
  const wave = (turns: number, of: (angle: number) => number, shift = 0) =>
      grid.map((value) => of((value * turns) / span + shift)),
    patchX = wave(19, Math.sin),
    patchZ = wave(15, Math.cos),
    mownX = wave(43, Math.sin, 1),
    mownZ = wave(37, Math.sin);
  for (let i = 0; i < positions.count; i++) {
    const column = i % gridSide,
      row = Math.floor(i / gridSide);
    if (!column && row % 80 === 79) yield;
    const x = grid[column];
    const z = grid[row];
    const hills = terrainHeight3D(x, z, span) * venue.hills;
    let height = hills - 0.001,
      mappedHeight: number | undefined;
    if (hasMappedTerrain && surroundings && survey) {
      // Past the survey its edge height carries on, and hills only rise from dry land.
      const [minX, minZ, maxX, maxZ] = survey.bounds,
        inset = (maxX - minX) * 1e-6,
        px = MathUtils.clamp(x + center.x, minX + inset, maxX - inset),
        pz = MathUtils.clamp(z + center.z, minZ + inset, maxZ - inset);
      mappedHeight = sampleMapTerrain(survey, [px, pz]);
      if (mappedHeight !== undefined) {
        const outside = Math.hypot(x + center.x - px, z + center.z - pz);
        height =
          (mappedHeight - terrainDatum) * surroundings.metersToWorld * REPLAY_ELEVATION_SCALE_3D +
          hills *
            MathUtils.smoothstep(outside, 0, span * 1.5) *
            MathUtils.smoothstep(mappedHeight - lowestTerrain, 2, 22);
      }
    }
    if (mappedHeight === undefined && hasElevation && Math.abs(x) < span && Math.abs(z) < span) {
      const road = projectTrackPosition3D(
        { x: x + center.x, z: z + center.z },
        terrainFrames,
        undefined,
        undefined,
        bridgeRange,
      );
      if (road) {
        const blend = 1 - MathUtils.smoothstep(road.distance, span * 0.035, span * 0.17);
        height = MathUtils.lerp(height, (road.point.y ?? 0) - 0.001, blend);
      }
    }
    positions.setXYZ(i, x, height, z);
    const patch = patchX[column] * patchZ[row];
    // Mown in bands around the circuit, but not evenly.
    groundInfo[i * 2] =
      venue.dryness < 1.2 && land.near(x + center.x, z + center.z)
        ? MathUtils.clamp(0.28 + mownX[column] * mownZ[row] * 0.5, 0, 0.6)
        : 0;
    groundInfo[i * 2 + 1] = venue.dryness + patch * 0.12;
  }
  yield;
  const pitPlatform = pitPlatform3D(world);
  if (pitPlatform && pitPlatform.row.length > 1) {
    const { row, side, wallM, backM } = pitPlatform,
      cellM = (span * denseExtent) / denseHalfCount / world.metersToWorld,
      reach = (backM + cellM + 60) * world.metersToWorld,
      bounds = {
        minX: Math.min(...row.map(({ point }) => point.x)) - reach,
        maxX: Math.max(...row.map(({ point }) => point.x)) + reach,
        minZ: Math.min(...row.map(({ point }) => point.z)) - reach,
        maxZ: Math.max(...row.map(({ point }) => point.z)) + reach,
      };
    for (let i = 0; i < positions.count; i++) {
      const x = positions.getX(i) + center.x,
        z = positions.getZ(i) + center.z;
      if (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ) continue;
      let nearest = row[0],
        least = Infinity;
      for (const frame of row) {
        const squared = (frame.point.x - x) ** 2 + (frame.point.z - z) ** 2;
        if (squared < least) {
          least = squared;
          nearest = frame;
        }
      }
      const { point, tangent } = nearest,
        run = Math.hypot(tangent.x, tangent.z) || 1,
        dx = (x - point.x) / world.metersToWorld,
        dz = (z - point.z) / world.metersToWorld,
        lateral = (side * (dx * tangent.z - dz * tangent.x)) / run,
        beyond = Math.max(0, Math.abs((dx * tangent.x + dz * tangent.z) / run) - 4),
        across = Math.max(0, lateral - backM, -wallM - lateral);
      const track = trackSamples[nearestPathPoint3D(trackSamples, x, z)],
        trackDistance = Math.hypot(track.x - x, track.z - z);
      const sharesLevel = Math.abs(track.y - point.y) < 1.5 * world.metersToWorld;
      // Cells that touch the platform, or the straight beside it, are level across their width.
      const toStraight = (trackDistance - gravelOuter) / world.metersToWorld,
        gap = sharesLevel ? Math.max(0, Math.min(across, toStraight)) : across,
        outside = Math.hypot(gap, beyond) - (sharesLevel || lateral > -wallM ? cellM * 1.1 : 0);
      if (outside > 60) continue;
      const height = positions.getY(i),
        level = point.y + roadHeight - 0.45 * world.metersToWorld,
        bank = Math.max(0, outside) * PIT_BANK_SLOPE * world.metersToWorld,
        settled = MathUtils.clamp(height, level - bank, level + bank);
      // Ground under another part of the circuit may fill up to the platform but never drops.
      const otherTrack = !sharesLevel && toStraight < 6;
      positions.setY(i, otherTrack ? Math.max(height, settled) : settled);
    }
  }
  {
    // The run-off reaches further than the verge, but never cuts ground at another road's level.
    const ownLevel = ({ x, y = 0, z }: TrackPoint3D) =>
      Math.abs(trackSamples[nearestPathPoint3D(trackSamples, x, z)].y - y) <
      1.5 * world.metersToWorld;
    yield;
    const roadBands = [
      buildTrackRibbon3D(terrainFrames, -gravelOuter, gravelOuter, roadHeight),
      buildTrackRibbon3D(terrainFrames, -world.runoffReach, -gravelOuter, roadHeight, ownLevel),
      buildTrackRibbon3D(terrainFrames, gravelOuter, world.runoffReach, roadHeight, ownLevel),
    ];
    if (pitPlatform) {
      const { frames, row, side, wallM, backM } = pitPlatform,
        wall = wallM * world.metersToWorld;
      roadBands.push(
        buildTrackRibbon3D(frames, -wall, wall, roadHeight),
        buildTrackRibbon3D(row, -side * wall, side * backM * world.metersToWorld, roadHeight),
      );
    } else if (pitCurve)
      roadBands.push(
        buildTrackRibbon3D(
          Array.from({ length: 801 }, (_, i) => ({
            point: pitCurve.getPointAt(i / 800),
            tangent: pitCurve.getTangentAt(i / 800),
          })),
          -PIT_LANE_3D.halfWidthM * world.metersToWorld,
          PIT_LANE_3D.halfWidthM * world.metersToWorld,
          roadHeight,
        ),
      );
    for (const band of roadBands) {
      yield;
      for (let index = 0; index < band.indices.length; index += 3) {
        const road = band.indices.slice(index, index + 3).map((vertex) => ({
          x: band.positions[vertex * 3] - center.x,
          y: band.positions[vertex * 3 + 1],
          z: band.positions[vertex * 3 + 2] - center.z,
        }));
        const [p, q, r] = road;
        const minX = gridLocation(Math.min(p.x, q.x, r.x)).index;
        const maxX = gridLocation(Math.max(p.x, q.x, r.x)).index;
        const minZ = gridLocation(Math.min(p.z, q.z, r.z)).index;
        const maxZ = gridLocation(Math.max(p.z, q.z, r.z)).index;
        for (let z = minZ; z <= maxZ; z++)
          for (let x = minX; x <= maxX; x++) {
            const a = z * gridSide + x;
            const b = a + gridSide;
            const c = b + 1;
            const d = a + 1;
            for (const triangle of [
              [a, b, d],
              [b, c, d],
            ]) {
              const groundPoints = triangle.map((vertex) => ({
                x: positions.getX(vertex),
                y: positions.getY(vertex),
                z: positions.getZ(vertex),
              }));
              const lowering = terrainRoadClearance3D(groundPoints, road);
              if (lowering <= 0) continue;
              // On a slope, cutting only what stands above the road keeps the low side in place.
              const level = Math.min(p.y, q.y, r.y) - 0.0003,
                above = groundPoints.map(({ y }) => Math.max(0, y - level)),
                cut = above[0] + above[1] + above[2] < lowering * 3;
              triangle.forEach((vertex, i) => {
                positions.setY(vertex, groundPoints[i].y - (cut ? above[i] : lowering));
              });
            }
          }
      }
    }
  }
  groundGeometry.setAttribute("groundInfo", new Float32BufferAttribute(groundInfo, 2));
  yield;
  groundGeometry.computeVertexNormals();
  yield;
  const ground = new Mesh(groundGeometry, groundMaterial);
  ground.position.set(center.x, 0, center.z);
  ground.receiveShadow = true;
  scene.add(ground);
  const mappedWorld = surroundings
    ? yield* createMappedWorld3D(
        scene,
        surroundings,
        groundGeometry,
        center,
        terrainY,
        (point) => distanceToTrack3D(point, trackSamples),
        roadHalfWidth,
        grid,
        span,
        Math.min(256, Math.max(0, REPLAY_CLUSTERED_LIGHT_LIMIT_3D - poleFrames.length)),
        [trackSamples, pitSamples],
        {
          materials: world.materials,
          land,
          pitRow: { path: world.pitRowPath, halfWidth: world.pitRowHalfWidth },
          standFootprints: world.mappedStandFootprints,
        },
      )
    : null;
  let terrainMinimum = Infinity;
  for (let i = 0; i < positions.count; i++)
    terrainMinimum = Math.min(terrainMinimum, positions.getY(i));
  return {
    hasMappedTerrain,
    terrainMinimum,
    mappedBuildingCount: mappedWorld?.buildingCount ?? 0,
    cityLightCount: mappedWorld?.cityLights.length ?? 0,
    update({ night, floodlightLevel }: ReplayAtmosphereState3D) {
      mappedWorld?.update(night, floodlightLevel);
    },
    dispose() {
      land.map.dispose();
      for (const light of mappedWorld?.cityLights ?? []) light.dispose();
    },
  };
}
