import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  attribute,
  float,
  fwidth,
  mix,
  positionView,
  positionWorld,
  select,
  sin,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
} from "three/tsl";
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  Float32BufferAttribute,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  type Node,
  Object3D,
  PointLight,
  type Scene,
  ShapeUtils,
  Vector2,
} from "three/webgpu";
import type { CircuitSurroundings, MapPoint, MapPolygon } from "../types/circuitSurroundings.types";
import { mapBounds, mapContainsPoint, separateMapBlocks } from "./circuitMapGeometry.util";
import {
  createMappedGround3D,
  isOverflowParking3D,
  LAND_SHORE_ALPHA,
  LAND_SHORE_M,
  landRandom3D,
  landVenue3D,
  MAP_SURFACE_3D,
  type MappedSurface3D,
  mappedRoadClass3D,
  mappedRoadWidth3D,
  simplifyPath3D,
} from "./mappedGround3d.util";
import {
  createReplayMaterials3D,
  type ReplayMaterials3D,
  setReplayFacadeAttributes3D,
} from "./replayMaterials3d.util";
import type { LandMap3D } from "./replayTerrain3d.util";
import { distanceToTrack3D, pathChunks3D } from "./track3d.util";

/** Extrude the mapped footprint, preserving courtyards and geographic X/Y exactly. */
export const mappedBuildingGeometry3D = (polygon: MapPolygon, bottom: number, top: number) => {
  // Same faces, order and rounding as ExtrudeGeometry, without its curves, bevels and UVs.
  const trace = (ring: MapPoint[]) => {
    const points = ring.map(([x, y]) => new Vector2(x, -y));
    // The outline closes on its first point, which `tidy` then drops.
    if (!points[points.length - 1].equals(points[0])) points.push(points[0].clone());
    return points;
  };
  const tidy = (points: Vector2[]) =>
    points.filter((point, i) => {
      const before = points[(i || points.length) - 1];
      const size = Math.max(
        Math.abs(point.x),
        Math.abs(point.y),
        Math.abs(before.x),
        Math.abs(before.y),
      );
      return point.distanceToSquared(before) > (1e-10 * size) ** 2;
    });
  let contour = trace(polygon[0]),
    holes = polygon.slice(1).map(trace);
  if (!ShapeUtils.isClockWise(contour)) {
    contour.reverse();
    for (const hole of holes) if (ShapeUtils.isClockWise(hole)) hole.reverse();
  }
  contour = tidy(contour);
  holes = holes.map(tidy);
  const faces = ShapeUtils.triangulateShape(contour, holes);
  const points = [contour, ...holes].flat(),
    depth = Math.max(0.0001, top - bottom),
    position = new Float32Array((faces.length * 6 + points.length * 6) * 3);
  let at = 0;
  const add = ({ x, y }: Vector2, z: number) => {
    position[at++] = x;
    position[at++] = y;
    position[at++] = z;
  };
  for (const [a, b, c] of faces) {
    add(points[c], 0);
    add(points[b], 0);
    add(points[a], 0);
  }
  for (const face of faces) for (const i of face) add(points[i], depth);
  for (const ring of [contour, ...holes])
    for (let i = ring.length - 1; i >= 0; i--) {
      const point = ring[i],
        before = ring[(i || ring.length) - 1];
      add(point, 0);
      add(before, 0);
      add(point, depth);
      add(before, 0);
      add(before, depth);
      add(point, depth);
    }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(position, 3));
  geometry.computeVertexNormals();
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, bottom, 0);
  return geometry;
};

const pointSegmentDistanceSquared3D = (point: MapPoint, start: MapPoint, end: MapPoint) => {
  const dx = end[0] - start[0],
    dz = end[1] - start[1],
    lengthSquared = dx * dx + dz * dz;
  if (!lengthSquared) return (point[0] - start[0]) ** 2 + (point[1] - start[1]) ** 2;
  const progress = Math.max(
    0,
    Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dz) / lengthSquared),
  );
  return (point[0] - start[0] - progress * dx) ** 2 + (point[1] - start[1] - progress * dz) ** 2;
};

const segmentDistanceSquared3D = (a: MapPoint, b: MapPoint, c: MapPoint, d: MapPoint) => {
  const cross = (p: MapPoint, q: MapPoint, r: MapPoint) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const abC = cross(a, b, c),
    abD = cross(a, b, d),
    cdA = cross(c, d, a),
    cdB = cross(c, d, b),
    epsilon = 1e-12;
  const opposite = (first: number, second: number) =>
    (first > epsilon && second < -epsilon) || (first < -epsilon && second > epsilon);
  const onSegment = (start: MapPoint, point: MapPoint, end: MapPoint, orientation: number) =>
    Math.abs(orientation) <= epsilon &&
    point[0] >= Math.min(start[0], end[0]) - epsilon &&
    point[0] <= Math.max(start[0], end[0]) + epsilon &&
    point[1] >= Math.min(start[1], end[1]) - epsilon &&
    point[1] <= Math.max(start[1], end[1]) + epsilon;
  if (
    (opposite(abC, abD) && opposite(cdA, cdB)) ||
    onSegment(a, c, b, abC) ||
    onSegment(a, d, b, abD) ||
    onSegment(c, a, d, cdA) ||
    onSegment(c, b, d, cdB)
  )
    return 0;
  return Math.min(
    pointSegmentDistanceSquared3D(a, c, d),
    pointSegmentDistanceSquared3D(b, c, d),
    pointSegmentDistanceSquared3D(c, a, b),
    pointSegmentDistanceSquared3D(d, a, b),
  );
};

export const mappedBuildingBlocksCircuit3D = (
  building: CircuitSurroundings["buildings"][number],
  polygon: MapPolygon,
  circuitPaths: readonly (readonly { x: number; z: number }[])[],
  roadHalfWidth: number,
) => {
  if ((building.minHeightM ?? 0) > 0) return false;
  const bounds = mapBounds(polygon[0]),
    maximumDistanceSquared = roadHalfWidth * roadHalfWidth;
  const minX = bounds.minX - roadHalfWidth,
    maxX = bounds.maxX + roadHalfWidth,
    minZ = bounds.minY - roadHalfWidth,
    maxZ = bounds.maxY + roadHalfWidth;
  for (const path of circuitPaths)
    for (const chunk of pathChunks3D(path)) {
      if (chunk.maxX < minX || chunk.minX > maxX || chunk.maxZ < minZ || chunk.minZ > maxZ)
        continue;
      for (let index = chunk.from + 1; index <= chunk.to; index++) {
        const start = path[index - 1],
          end = path[index];
        if (
          Math.max(start.x, end.x) < minX ||
          Math.min(start.x, end.x) > maxX ||
          Math.max(start.z, end.z) < minZ ||
          Math.min(start.z, end.z) > maxZ
        )
          continue;
        if (mapContainsPoint([start.x, start.z], polygon)) return true;
        const trackStart: MapPoint = [start.x, start.z],
          trackEnd: MapPoint = [end.x, end.z];
        for (const ring of polygon)
          for (let edge = 0; edge < ring.length; edge++)
            if (
              segmentDistanceSquared3D(
                trackStart,
                trackEnd,
                ring[edge],
                ring[(edge + 1) % ring.length],
              ) <= maximumDistanceSquared
            )
              return true;
      }
    }
  return false;
};

/** Exact extrema of the piecewise planar terrain inside a footprint, excluding courtyards. */
export const mappedFoundation3D = (
  polygon: MapPolygon,
  grid: number[],
  geometry: BufferGeometry,
  center: { x: number; z: number },
  terrainY: (x: number, z: number) => number,
) => {
  const positions = geometry.getAttribute("position");
  const bounds = mapBounds(polygon[0]);
  let floor = -Infinity,
    bottom = Infinity;
  const include = (height: number) => {
    floor = Math.max(floor, height);
    bottom = Math.min(bottom, height);
  };
  for (const ring of polygon) for (const [x, z] of ring) include(terrainY(x, z));
  const xs: number[] = [],
    zs: number[] = [];
  for (const [cells, offset, low, high] of [
    [xs, center.x, bounds.minX, bounds.maxX],
    [zs, center.z, bounds.minY, bounds.maxY],
  ] as const) {
    // The grid ascends: halve down to the first cell that reaches the footprint.
    let i = 0;
    for (let end = grid.length - 1; i < end; ) {
      const middle = (i + end) >> 1;
      if (grid[middle + 1] + offset >= low) end = middle;
      else i = middle + 1;
    }
    for (; i < grid.length - 1 && grid[i] + offset <= high; i++) cells.push(i);
  }
  const crossings = (start: number, end: number) => {
    const x = positions.getX(start) + center.x,
      z = positions.getZ(start) + center.z,
      endX = positions.getX(end) + center.x,
      endZ = positions.getZ(end) + center.z;
    if (
      Math.max(x, endX) < bounds.minX ||
      Math.min(x, endX) > bounds.maxX ||
      Math.max(z, endZ) < bounds.minY ||
      Math.min(z, endZ) > bounds.maxY
    )
      return;
    const dx = positions.getX(end) - positions.getX(start),
      dz = positions.getZ(end) - positions.getZ(start);
    for (const ring of polygon)
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i],
          q = ring[(i + 1) % ring.length],
          ex = q[0] - p[0],
          ez = q[1] - p[1];
        const determinant = dx * ez - dz * ex;
        if (Math.abs(determinant) < 1e-14) continue;
        const t = ((p[0] - x) * ez - (p[1] - z) * ex) / determinant;
        const u = ((p[0] - x) * dz - (p[1] - z) * dx) / determinant;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1)
          include(positions.getY(start) + (positions.getY(end) - positions.getY(start)) * t);
      }
  };
  const corner = (index: number) => {
    const x = positions.getX(index) + center.x,
      z = positions.getZ(index) + center.z;
    if (x < bounds.minX || x > bounds.maxX || z < bounds.minY || z > bounds.maxY) return;
    if (mapContainsPoint([x, z], polygon)) include(positions.getY(index));
  };
  for (const iz of zs)
    for (const ix of xs) {
      const a = iz * grid.length + ix,
        b = a + grid.length,
        c = b + 1,
        d = a + 1;
      corner(a);
      corner(b);
      corner(c);
      corner(d);
      // Extrema also occur where a footprint boundary crosses a terrain triangle edge.
      crossings(a, b);
      crossings(b, c);
      crossings(c, d);
      crossings(d, a);
      crossings(b, d);
    }
  return { floor, bottom };
};

type FloatNode = Node<"float">;
type Vec3Node = Node<"vec3">;

/** Filtered line of `width` around `center`; fades to its average instead of shimmering. */
const stripe = (value: FloatNode, center: FloatNode | number, width: number) => {
  const footprint = fwidth(value).max(1e-4);
  const line = float(width / 2)
    .sub(value.sub(center).abs())
    .div(footprint)
    .add(0.5)
    .clamp();
  return line.mul(float(width).div(footprint).min(1));
};

const STREET_LIGHT_SPACING_M = 28;
/** Far enough apart to look like two walls from any height the camera reaches. */
const BUILDING_GAP_M = 0.4;
const RETAINING_WALL_M = 20;

/** Blue skylight turns plain grey asphalt violet, so its albedo leans the other way. */
export const ASPHALT_TONE_3D = [0.7, 0.75, 0.66] as const;

/** Every hard surface in one material: class, road markings, bays, ragged edges and lamp pools. */
const mappedSurfaceMaterial3D = (materials: ReplayMaterials3D, arid: boolean, firstLit: number) => {
  const material = materials.clone("road", {
    alphaTest: 0.5,
    alphaToCoverage: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const surface = attribute("mapSurface", "vec4") as unknown as Node<"vec4">;
  const lateral = surface.x,
    along = surface.y,
    half = surface.z,
    kind = surface.w.round();
  const is = (value: number) => kind.sub(value).abs().lessThan(0.5);
  const tones: [number, [number, number, number]][] = [
    [MAP_SURFACE_3D.paved, arid ? [2, 1.85, 1.55] : [1.6, 1.58, 1.5]],
    [MAP_SURFACE_3D.parking, [1.05, 1.05, 1.05]],
    [MAP_SURFACE_3D.dirt, arid ? [2.9, 2.35, 1.6] : [2.1, 1.75, 1.25]],
    [MAP_SURFACE_3D.footway, [1.75, 1.7, 1.6]],
    [MAP_SURFACE_3D.service, arid ? [1.5, 1.4, 1.2] : [1.2, 1.18, 1.13]],
    [MAP_SURFACE_3D.minor, [1.08, 1.07, 1.05]],
  ];
  let tone: Vec3Node = vec3(0.92, 0.92, 0.93);
  for (const [value, color] of tones)
    tone = select(is(value), vec3(...color), tone) as unknown as Vec3Node;

  const distance = lateral.abs();
  const dash = (on: number, period: number) =>
    stripe(along.div(period).fract().mul(period), on / 2, on);
  const major = is(MAP_SURFACE_3D.major),
    motorway = is(MAP_SURFACE_3D.motorway),
    parking = is(MAP_SURFACE_3D.parking).and(half.lessThan(0.01));
  const edgeLine = stripe(distance, half.sub(0.35), 0.13);
  const lanes = stripe(lateral.div(3.5).sub(lateral.div(3.5).round()).mul(3.5), 0, 0.14)
    .mul(dash(3, 9))
    .mul(select(distance.lessThan(half.sub(1.2)), float(1), float(0)));
  const row = lateral.div(16.5).fract().mul(16.5);
  const inBay = select(row.lessThan(5).or(row.greaterThan(11.5)), float(1), float(0));
  const bays = stripe(along.div(2.5).fract().mul(2.5), 1.25, 0.1).mul(inBay);
  const marks = select(
    major,
    edgeLine.add(stripe(lateral, 0, 0.13).mul(dash(3, 9))),
    select(motorway, edgeLine.add(lanes), select(parking, bays, float(0))),
  ).clamp() as unknown as FloatNode;
  // Tyre wear along the two wheel tracks of each lane.
  const wear = smoothstep(0, 0.7, distance.sub(half.mul(0.5)).abs().sub(0.75).abs())
    .oneMinus()
    .mul(0.1);
  /** Metres per pixel along the road plane. */
  const footprint = fwidth(lateral).max(fwidth(along)).max(1e-4);
  const base = (material.colorNode as unknown as Vec3Node)
    .mul(vec3(...ASPHALT_TONE_3D))
    .mul(tone)
    .mul(wear.oneMinus());
  material.colorNode = mix(base, vec3(0.62, 0.61, 0.57), marks.mul(0.8));

  // Grass and dust creep over the edge, more on farm tracks than on streets.
  const creep = sin(along.mul(0.71).add(sin(along.mul(0.23)).mul(3)))
    .mul(0.5)
    .add(sin(along.mul(2.3).add(lateral)).mul(0.3))
    .add(0.8);
  const amount = select(is(MAP_SURFACE_3D.dirt), float(0.26), float(0.1));
  const inside = half.sub(distance).sub(creep.mul(amount));
  const softness = fwidth(distance).max(0.02);
  material.opacityNode = select(
    half.greaterThan(0.01),
    inside.div(softness).add(0.5).clamp(),
    float(1),
  );

  const lit = select(
    kind.greaterThan(firstLit - 0.5).and(half.greaterThan(1.6)),
    float(1),
    float(0),
  );
  const spacing = along.div(STREET_LIGHT_SPACING_M).fract().sub(0.5).mul(STREET_LIGHT_SPACING_M);
  const pool = spacing
    .mul(spacing)
    .add(distance.sub(half.mul(0.6)).mul(distance.sub(half.mul(0.6))))
    .div(-62)
    .exp();
  const glow = uniform(0);
  // Separate pools need room on screen; below about 90 pixels per lamp they settle to one even tone.
  const merged = smoothstep(STREET_LIGHT_SPACING_M / 220, STREET_LIGHT_SPACING_M / 90, footprint);
  const traffic = select(
    motorway,
    float(1),
    select(major, float(0.7), select(is(MAP_SURFACE_3D.minor), float(0.38), float(0.16))),
  );
  // The nearest lamps are real lights, so the painted pools take over with distance.
  const far = smoothstep(0.05, 0.25, positionView.length());
  material.emissiveNode = vec3(1, 0.62, 0.3)
    .mul(mix(pool.mul(mix(0.35, 1, far)), float(0.11), merged))
    .mul(traffic)
    .mul(lit)
    .mul(glow);
  return { material, glow };
};

const WALL_TONES = {
  brick: [
    [1, 1, 1],
    [1.08, 1.02, 0.96],
    [0.88, 0.86, 0.86],
  ],
  pastel: [
    [1, 1, 1],
    [1.12, 1, 0.82],
    [1.15, 0.94, 0.84],
    [1.05, 1.03, 0.97],
    [1.14, 0.98, 0.7],
  ],
  sand: [
    [1.08, 1, 0.86],
    [1.1, 1.05, 0.96],
    [0.95, 0.85, 0.7],
    [1, 1, 0.97],
  ],
  concrete: [
    [1, 1, 1],
    [1.1, 1.08, 1.05],
    [0.8, 0.84, 0.9],
  ],
} as const;
const ROOF_TONES = {
  slate: [
    [0.8, 0.8, 0.86],
    [0.72, 0.64, 0.6],
    [0.95, 0.9, 0.86],
  ],
  tile: [
    [1.35, 0.92, 0.7],
    [1.15, 0.82, 0.66],
    [1.45, 1.06, 0.84],
  ],
  flat: [
    [1, 1, 1],
    [1.2, 1.18, 1.12],
    [0.8, 0.81, 0.84],
  ],
} as const;
/** Masonry colours of the facade shader that suit each region; brick towns take them all. */
const MASONRY = { brick: null, pastel: [1, 2, 3, 6], sand: [1, 2, 6], concrete: [2, 3, 5, 6] };
/** Same PCG hash as the shader, so a seed can be chosen for the wall colour it will produce. */
const facadePalette3D = (seed: number) => {
  const input = Math.round(seed * 4096) + 8192,
    state = (Math.imul(input, 747796405) + 2891336453) >>> 0,
    word = Math.imul((state >>> ((state >>> 28) + 4)) ^ state, 277803737) >>> 0;
  return Math.floor((((word >>> 22) ^ word) >>> 0) / 536870912);
};

export const mappedStoreys3D = (
  building: CircuitSurroundings["buildings"][number],
  areaM2: number,
  storeys: readonly [number, number],
  seed: number,
) => {
  if (building.levels) return building.levels;
  if (/garage|shed|hut|carport|roof|stable|barn|greenhouse/.test(building.kind ?? "")) return 1;
  if (areaM2 < 45) return 1;
  if (/house|detached|terrace|bungalow/.test(building.kind ?? "")) return 2;
  // Halls are wide and low whatever the city around them.
  const [low, high] = storeys;
  if (areaM2 > 2200 && high < 8) return 3;
  return Math.round(low + (high - low) * seed * seed * Math.min(1, areaM2 / 260));
};

/** Smallest box along the longest wall, for pitched roofs and distant blocks. */
const orientedBox3D = (ring: MapPoint[]) => {
  let ux = 1,
    uz = 0,
    longest = 0,
    area = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i],
      q = ring[(i + 1) % ring.length],
      length = Math.hypot(q[0] - p[0], q[1] - p[1]);
    area += p[0] * q[1] - q[0] * p[1];
    if (length > longest) {
      longest = length;
      ux = (q[0] - p[0]) / length;
      uz = (q[1] - p[1]) / length;
    }
  }
  let minU = Infinity,
    maxU = -Infinity,
    minV = Infinity,
    maxV = -Infinity;
  for (const [x, z] of ring) {
    const u = x * ux + z * uz,
      v = z * ux - x * uz;
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }
  if (maxU - minU < maxV - minV) {
    [ux, uz] = [-uz, ux];
    [minU, maxU, minV, maxV] = [minV, maxV, -maxU, -minU];
  }
  const u = (minU + maxU) / 2,
    v = (minV + maxV) / 2;
  return {
    x: u * ux - v * uz,
    z: u * uz + v * ux,
    ux,
    uz,
    length: maxU - minU,
    width: maxV - minV,
    area: Math.abs(area) / 2,
  };
};
type OrientedBox = ReturnType<typeof orientedBox3D>;

/** Non-indexed faces in the wall-then-roof layout that the facade attributes expect. */
const boxFaces3D = (
  box: Pick<OrientedBox, "x" | "z" | "ux" | "uz" | "length" | "width">,
  bottom: number,
  eaves: number,
  ridge = eaves,
  overhang = 0,
  walls = true,
) => {
  // Room for eight faces of two triangles, the most a box can have.
  const position = new Float32Array(8 * 18);
  let size = 0;
  const at = (u: number, y: number, v: number) => [
    box.x + u * box.ux - v * box.uz,
    y,
    box.z + u * box.uz + v * box.ux,
  ];
  const a = box.length / 2,
    b = box.width / 2;
  const put = (p: number[]) => {
    position[size++] = p[0];
    position[size++] = p[1];
    position[size++] = p[2];
  };
  const quad = (p: number[], q: number[], r: number[], s: number[]) => {
    put(p);
    put(q);
    put(r);
    put(p);
    put(r);
    put(s);
  };
  if (walls)
    for (const [u0, v0, u1, v1] of [
      [-a, b, a, b],
      [a, b, a, -b],
      [a, -b, -a, -b],
      [-a, -b, -a, b],
    ])
      quad(at(u0, bottom, v0), at(u1, bottom, v1), at(u1, eaves, v1), at(u0, eaves, v0));
  if (ridge > eaves) {
    const slope = (ridge - eaves) / b,
      low = eaves - slope * overhang,
      e = a + overhang,
      w = b + overhang;
    quad(at(-e, low, w), at(e, low, w), at(e, ridge, 0), at(-e, ridge, 0));
    quad(at(e, low, -w), at(-e, low, -w), at(-e, ridge, 0), at(e, ridge, 0));
    // Gable ends keep six vertices so they still read as one wall.
    quad(at(a, eaves, b), at(a, eaves, -b), at(a, ridge, 0), at(a, ridge, 0));
    quad(at(-a, eaves, -b), at(-a, eaves, b), at(-a, ridge, 0), at(-a, ridge, 0));
  } else quad(at(-a, eaves, b), at(a, eaves, b), at(a, eaves, -b), at(-a, eaves, -b));
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(position.slice(0, size), 3));
  geometry.computeVertexNormals();
  return geometry;
};

/** Hipped roof for footprints that are not a plain rectangle. */
const hippedFaces3D = (ring: MapPoint[], eaves: number, rise: number) => {
  let x = 0,
    z = 0,
    turn = 0;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    x += p[0] / ring.length;
    z += p[1] / ring.length;
    turn += p[0] * q[1] - q[0] * p[1];
  });
  const position: number[] = [],
    inner = ([px, pz]: MapPoint) => [x + (px - x) * 0.3, eaves + rise, z + (pz - z) * 0.3];
  ring.forEach((first, i) => {
    const second = ring[(i + 1) % ring.length],
      [p, q] = turn > 0 ? [second, first] : [first, second];
    const a = [p[0], eaves, p[1]],
      b = [q[0], eaves, q[1]];
    position.push(...a, ...b, ...inner(q), ...a, ...inner(q), ...inner(p));
    position.push(...inner(p), ...inner(q), x, eaves + rise, z);
  });
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(position, 3));
  geometry.computeVertexNormals();
  return geometry;
};

const paint3D = (
  geometry: BufferGeometry,
  wall: readonly [number, number, number],
  roof: readonly [number, number, number],
) => {
  const normals = geometry.getAttribute("normal"),
    colors = new Float32Array(normals.count * 3);
  for (let i = 0; i < normals.count; i++) {
    const tone = normals.getY(i) > 0.5 ? roof : wall;
    colors[i * 3] = tone[0];
    colors[i * 3 + 1] = tone[1];
    colors[i * 3 + 2] = tone[2];
  }
  geometry.setAttribute("color", new BufferAttribute(colors, 3));
  geometry.deleteAttribute("uv");
};

/** Joins simple shapes with a colour each; instance colours tint the parts painted white. */
const mergeParts3D = (parts: [BufferGeometry, readonly [number, number, number]][]) => {
  for (const [geometry, color] of parts) paint3D(geometry, color, color);
  const merged = mergeGeometries(
    parts.map(([geometry]) => (geometry.index ? geometry.toNonIndexed() : geometry)),
  );
  for (const [geometry] of parts) geometry.dispose();
  return merged;
};

const parkedCarGeometry3D = (metre: number) => {
  const box = { x: 0, z: 0, ux: 0, uz: 1 };
  const body = boxFaces3D(
    { ...box, length: 4.4 * metre, width: 1.8 * metre },
    0.25 * metre,
    0.85 * metre,
  );
  const cabin = boxFaces3D(
    { ...box, z: -0.2 * metre, length: 2.3 * metre, width: 1.55 * metre },
    0.85 * metre,
    1.42 * metre,
  );
  paint3D(body, [1, 1, 1], [1, 1, 1]);
  paint3D(cabin, [0.03, 0.035, 0.04], [0.9, 0.9, 0.9]);
  const merged = mergeGeometries([body, cabin]);
  body.dispose();
  cabin.dispose();
  return merged;
};

/** Side profile swept across the width, with glass, wheels and tapered pillars. */
const parkedCarModel3D = (metre: number) => {
  const paint = [1, 1, 1],
    glass = [0.03, 0.035, 0.04],
    rubber = [0.02, 0.02, 0.022];
  // z along the car, height, half width; glass spans the marked sections.
  const profile: [number, number, number, boolean][] = [
    [2.2, 0.35, 0.82, false],
    [2.15, 0.72, 0.84, false],
    [1.0, 0.95, 0.88, true],
    [0.35, 1.42, 0.66, false],
    [-1.1, 1.44, 0.66, true],
    [-1.85, 1.0, 0.86, false],
    [-2.2, 0.92, 0.84, false],
    [-2.2, 0.35, 0.82, false],
  ];
  const position: number[] = [],
    color: number[] = [];
  const quad = (corners: number[][], shade: number[]) => {
    for (const i of [0, 1, 2, 0, 2, 3]) {
      position.push(...corners[i].map((value) => value * metre));
      color.push(...shade);
    }
  };
  for (let i = 0; i + 1 < profile.length; i++) {
    const [z, y, w, isGlass] = profile[i],
      [z2, y2, w2] = profile[i + 1];
    quad(
      [
        [w, y, z],
        [w2, y2, z2],
        [-w2, y2, z2],
        [-w, y, z],
      ],
      isGlass ? glass : paint,
    );
  }
  for (const side of [1, -1]) {
    const face = (corners: number[][], shade: number[]) =>
      quad(
        (side > 0 ? corners : [...corners].reverse()).map(([x, y, z]) => [x * side, y, z]),
        shade,
      );
    face(
      [
        [0.88, 0.3, 2.18],
        [0.88, 0.3, -2.2],
        [0.88, 0.95, -2.18],
        [0.88, 0.86, 1.6],
      ],
      paint,
    );
    face(
      [
        [0.88, 0.93, 1.0],
        [0.87, 0.97, -1.85],
        [0.67, 1.41, -1.1],
        [0.67, 1.4, 0.35],
      ],
      glass,
    );
    for (const z of [1.35, -1.35])
      for (const turn of [0, Math.PI / 4])
        face(
          [0, 1, 2, 3].map((corner) => {
            const angle = turn + (corner * Math.PI) / 2;
            return [0.9, 0.33 + Math.sin(angle) * 0.33, z - Math.cos(angle) * 0.33];
          }),
          rubber,
        );
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(position, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(color, 3));
  geometry.computeVertexNormals();
  return geometry;
};

/** Unit-length motor yacht, bow towards +Z. */
const boatGeometry3D = () => {
  const position: number[] = [];
  const outline = [
    [-0.13, -0.5],
    [-0.15, 0.1],
    [0, 0.5],
    [0.15, 0.1],
    [0.13, -0.5],
  ];
  outline.forEach(([x, z], i) => {
    const [x2, z2] = outline[(i + 1) % outline.length];
    position.push(x * 0.8, -0.01, z * 0.92, x2 * 0.8, -0.01, z2 * 0.92, x2, 0.1, z2);
    position.push(x * 0.8, -0.01, z * 0.92, x2, 0.1, z2, x, 0.1, z);
    if (i > 0 && i < 4) position.push(-0.13, 0.1, -0.5, x, 0.1, z, x2, 0.1, z2);
  });
  const hull = new BufferGeometry();
  hull.setAttribute("position", new Float32BufferAttribute(position, 3));
  hull.computeVertexNormals();
  const box = { x: 0, ux: 0, uz: 1 };
  return mergeParts3D([
    [hull, [0.78, 0.78, 0.76]],
    [boxFaces3D({ ...box, z: -0.12, length: 0.5, width: 0.2 }, 0.1, 0.16), [0.12, 0.14, 0.16]],
    [boxFaces3D({ ...box, z: -0.14, length: 0.42, width: 0.18 }, 0.16, 0.2), [0.8, 0.8, 0.78]],
    [boxFaces3D({ ...box, z: -0.18, length: 0.2, width: 0.12 }, 0.2, 0.24), [0.7, 0.7, 0.7]],
  ]);
};

type MappedRoad3D = CircuitSurroundings["roads"][number];
/** A brook in a culvert keeps its road; anything wider needs a bridge. */
const CULVERT_M = 16;

/** Splits a road into dry and wet stretches; the short steps only appear where it meets water. */
const shoreRuns3D = (
  points: MapPoint[],
  metre: number,
  wet: (x: number, z: number) => boolean,
): { wet: boolean; points: MapPoint[] }[] => {
  const walk = (visit: (x: number, z: number, point?: MapPoint) => boolean) => {
    for (let index = 0; index < points.length; index++) {
      const point = points[index];
      if (index) {
        const [x, z] = points[index - 1],
          steps = Math.ceil(Math.hypot(point[0] - x, point[1] - z) / (4 * metre));
        for (let i = 1; i < steps; i++)
          if (visit(x + ((point[0] - x) * i) / steps, z + ((point[1] - z) * i) / steps))
            return true;
      }
      if (visit(point[0], point[1], point)) return true;
    }
    return false;
  };
  // Nearly every road stays dry, so look before collecting anything.
  if (!walk(wet)) return [{ wet: false, points }];
  const dense: { point: MapPoint; wet: boolean }[] = [];
  walk((x, z, point = [x, z]) => {
    dense.push({ point, wet: wet(x, z) });
    return false;
  });
  const runs: { wet: boolean; points: MapPoint[] }[] = [];
  for (const item of dense) {
    const last = runs.at(-1);
    if (last?.wet === item.wet) last.points.push(item.point);
    else runs.push({ wet: item.wet, points: [item.point] });
  }
  return runs;
};

const pathLength3D = (points: MapPoint[]) =>
  points.reduce(
    (sum, [x, z], i) => (i ? sum + Math.hypot(x - points[i - 1][0], z - points[i - 1][1]) : 0),
    0,
  );

/** Decks with thickness, parapets and piers for the mapped bridges that cross water. */
const createBridges3D = (
  roads: { road: MappedRoad3D; kind: number }[],
  metre: number,
  terrainY: (x: number, z: number) => number,
  wet: (x: number, z: number) => boolean,
  blocked: (x: number, z: number, halfWidth: number) => boolean,
) => {
  type Sample = {
    x: number;
    z: number;
    y: number;
    ground: number;
    along: number;
    nx: number;
    nz: number;
    wet: boolean;
    open: boolean;
    walls: [boolean, boolean];
  };
  const shoreDistance = (x: number, z: number) => {
    for (let distance = 8; distance < 72; distance += 8)
      for (let turn = 0; turn < 8; turn++) {
        const angle = (turn / 8) * Math.PI * 2;
        if (!wet(x + Math.cos(angle) * distance * metre, z + Math.sin(angle) * distance * metre))
          return distance;
      }
    return 72;
  };
  const spans = roads.map(({ road, kind }) => {
    const half = mappedRoadWidth3D(road) / 2 + (kind === MAP_SURFACE_3D.footway ? 0.25 : 0.7);
    const samples: Sample[] = [];
    let along = 0;
    road.points.forEach((point, index) => {
      const before = road.points[Math.max(0, index - 1)],
        length = Math.hypot(point[0] - before[0], point[1] - before[1]) / metre;
      if (index && length < 0.05) return;
      const steps = Math.max(1, Math.ceil(length / 9));
      for (let i = index ? 1 : steps; i <= steps; i++) {
        const t = i / steps,
          x = before[0] + (point[0] - before[0]) * t,
          z = before[1] + (point[1] - before[1]) * t,
          over = wet(x, z),
          ground = terrainY(x, z);
        samples.push({
          x,
          z,
          ground,
          y: ground + (0.12 + (over ? (shoreDistance(x, z) / 72) * 5.5 : 0)) * metre,
          along: along + length * t,
          nx: 0,
          nz: 0,
          wet: over,
          open: !blocked(x, z, half),
          walls: [true, true],
        });
      }
      along += length;
    });
    samples.forEach((sample, i) => {
      const p = samples[Math.max(0, i - 1)],
        q = samples[Math.min(samples.length - 1, i + 1)],
        length = Math.hypot(q.x - p.x, q.z - p.z) || 1;
      sample.nx = -(q.z - p.z) / length;
      sample.nz = (q.x - p.x) / length;
    });
    return { samples, half, kind };
  });
  // A deck climbs at 10 % at most, also from one mapped way into the next.
  const joints = new Map<string, number>();
  const key = (sample: Sample) => `${sample.x.toFixed(6)}:${sample.z.toFixed(6)}`;
  for (let pass = 0; pass < 4; pass++)
    for (const { samples } of spans) {
      const ends = [samples[0], samples[samples.length - 1]];
      for (const end of ends) end.y = Math.max(end.y, joints.get(key(end)) ?? -Infinity);
      const climb = (from: Sample, to: Sample) => {
        to.y = Math.max(to.y, from.y - Math.abs(to.along - from.along) * 0.1 * metre);
      };
      for (let i = 1; i < samples.length; i++) climb(samples[i - 1], samples[i]);
      for (let i = samples.length - 1; i > 0; i--) climb(samples[i], samples[i - 1]);
      for (const end of ends) joints.set(key(end), end.y);
    }
  // No parapet where two carriageways share one deck.
  const cell = 40 * metre,
    cells = new Map<string, { x: number; z: number; half: number; span: number }[]>();
  spans.forEach(({ samples, half }, span) => {
    for (const { x, z } of samples) {
      const name = `${Math.floor(x / cell)}:${Math.floor(z / cell)}`,
        list = cells.get(name) ?? [];
      list.push({ x, z, half, span });
      cells.set(name, list);
    }
  });
  const covered = (x: number, z: number, own: number) => {
    const cx = Math.floor(x / cell),
      cz = Math.floor(z / cell);
    for (let ix = cx - 1; ix <= cx + 1; ix++)
      for (let iz = cz - 1; iz <= cz + 1; iz++)
        for (const other of cells.get(`${ix}:${iz}`) ?? [])
          if (
            other.span !== own &&
            Math.hypot(other.x - x, other.z - z) < Math.hypot(other.half, 4.5) * metre
          )
            return true;
    return false;
  };
  const deck: number[] = [],
    top: number[] = [],
    topSurface: number[] = [],
    piers: BufferGeometry[] = [];
  spans.forEach(({ samples, half, kind }, span) => {
    const footway = kind <= MAP_SURFACE_3D.footway,
      thickness = footway ? 0.5 : 1.3,
      wall = footway ? 1 : 0.9,
      lip = footway ? 0.12 : 0.3;
    for (const sample of samples)
      sample.walls = [-1, 1].map(
        (side) =>
          !covered(
            sample.x + sample.nx * side * half * metre,
            sample.z + sample.nz * side * half * metre,
            span,
          ),
      ) as [boolean, boolean];
    const at = (sample: Sample, lateral: number, height: number) => [
      sample.x + sample.nx * lateral * metre,
      sample.y + height * metre,
      sample.z + sample.nz * lateral * metre,
    ];
    const profile = ({ walls: [left, right] }: Sample): [number, number][] => [
      [-half, -thickness],
      [-half, left ? wall : 0],
      [lip - half, left ? wall : 0],
      [lip - half, 0],
      [half - lip, 0],
      [half - lip, right ? wall : 0],
      [half, right ? wall : 0],
      [half, -thickness],
      [-half, -thickness],
    ];
    let nextPier = 18;
    for (let i = 1; i < samples.length; i++) {
      const p = samples[i - 1],
        q = samples[i];
      if (!p.open || !q.open) continue;
      const a = profile(p),
        b = profile(q);
      for (let j = 1; j < a.length; j++) {
        const [a0, a1, b1, b0] = [
          at(p, ...a[j - 1]),
          at(p, ...a[j]),
          at(q, ...b[j]),
          at(q, ...b[j - 1]),
        ];
        deck.push(...a0, ...a1, ...b1, ...a0, ...b1, ...b0);
      }
      const width = half - lip;
      const corner = (sample: Sample, side: number) => {
        top.push(...at(sample, side * width, 0.05));
        topSurface.push(side * width, sample.along, width + 0.4, kind);
      };
      corner(p, -1);
      corner(p, 1);
      corner(q, 1);
      corner(p, -1);
      corner(q, 1);
      corner(q, -1);
      if (q.along < nextPier) continue;
      nextPier = q.along + (footway ? 24 : 36);
      if (!q.wet || q.y - q.ground < 2 * metre) continue;
      piers.push(
        boxFaces3D(
          {
            x: q.x,
            z: q.z,
            ux: q.nx,
            uz: q.nz,
            length: half * (footway ? 0.8 : 1.5) * metre,
            width: (footway ? 0.6 : 1.5) * metre,
          },
          q.ground - 2 * metre,
          q.y - thickness * 0.9 * metre,
        ),
      );
    }
  });
  if (!deck.length) return null;
  const build = (position: number[]) => {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(position, 3));
    geometry.computeVertexNormals();
    return geometry;
  };
  const parts = [build(deck), ...piers],
    structure = mergeGeometries(parts),
    carriageway = build(top);
  for (const part of parts) part.dispose();
  carriageway.setAttribute("mapSurface", new Float32BufferAttribute(topSurface, 4));
  return { structure, carriageway };
};

export function* createMappedWorld3D(
  scene: Scene,
  data: CircuitSurroundings,
  groundGeometry: BufferGeometry,
  center: { x: number; z: number },
  terrainY: (x: number, z: number) => number,
  circuitDistance: (point: { x: number; z: number }) => number,
  roadHalfWidth: number,
  grid: number[],
  span: number,
  maxStreetLights = 768,
  circuitPaths: readonly (readonly { x: number; z: number }[])[] = [],
  {
    materials = createReplayMaterials3D({ metersToWorld: data.metersToWorld }),
    land,
    pitRow,
    standFootprints,
  }: {
    materials?: ReplayMaterials3D;
    land?: LandMap3D;
    /** Middle line of the drawn garages; mapped buildings there give way. */
    pitRow?: { path: { x: number; z: number }[]; halfWidth: number };
    /** Mapped grandstands that the circuit builds itself, with rows and spectators. */
    standFootprints?: ReadonlySet<MapPolygon>;
  } = {},
) {
  const metre = data.metersToWorld,
    venue = landVenue3D(data.circuitKey),
    arid = venue.dryness > 1.2,
    random = landRandom3D(data.circuitKey * 104729);
  const ground = createMappedGround3D(groundGeometry, grid, center, span * 1.5, metre);
  /** Private service roads stay dark outside cities. */
  const firstLit = venue.urban ? MAP_SURFACE_3D.service : MAP_SURFACE_3D.minor;
  const areaFrame = (polygon: MapPolygon, kind: number): MappedSurface3D => {
    const box = orientedBox3D(polygon[0]);
    return {
      origin: [
        box.x - (box.ux * box.length) / 2 + (box.uz * box.width) / 2,
        box.z - (box.uz * box.length) / 2 - (box.ux * box.width) / 2,
      ],
      along: [box.ux, box.uz],
      start: 0,
      halfWidthM: 0,
      kind,
    };
  };
  const parking: { polygon: MapPolygon; frame: MappedSurface3D }[] = [];
  /** Hands control back once every `every` turns of the loops below. */
  let turns = 0;
  const due = (every: number) => ++turns % every === 0;
  for (const area of data.areas)
    for (const polygon of area.polygons) {
      if (due(40)) yield;
      if (area.kind === "water") ground.polygon(polygon, "water", 1);
      else if (area.kind === "grass" && arid) ground.polygon(polygon, "lawn", 0);
      else if (area.kind === "paved" || area.kind === "parking") {
        const kind = MAP_SURFACE_3D[area.kind],
          frame = areaFrame(polygon, kind);
        if (area.kind === "parking") parking.push({ polygon, frame });
        if (!venue.urban && isOverflowParking3D(area.kind, polygon, metre)) continue;
        ground.polygon(polygon, "surface", 2, frame);
        for (const ring of polygon)
          if (ring.length > 2 && (!land || ring.some(([x, z]) => land.near(x, z))))
            ground.road(
              simplifyPath3D([...ring, ring[0]], 0.3 * metre),
              2.6 * metre,
              "surface",
              2,
              kind,
              0,
              "plain",
            );
      }
    }
  const roads = data.roads
    .filter(
      (road) => !road.tunnel && !/^(construction|proposed|planned|ferry|elevator)$/.test(road.kind),
    )
    .map((road) => ({ road, kind: mappedRoadClass3D(road.kind) }))
    .sort((a, b) => a.kind - b.kind);
  const wet = (x: number, z: number) => land?.wet(x, z) ?? false,
    bridges: typeof roads = [];
  yield;
  for (const { road, kind } of roads) {
    if (due(150)) yield;
    const width = mappedRoadWidth3D(road),
      near = !land || road.points.some(([x, z]) => land.near(x, z));
    if (!near && /^(steps|corridor|platform)$/.test(road.kind)) continue;
    // Bridges get a deck above the water; everything else stops at the shore.
    const runs = shoreRuns3D(road.points, metre, wet),
      crosses = (run: (typeof runs)[number]) =>
        run.wet && pathLength3D(run.points) > (road.bridge ? 4 : CULVERT_M) * metre;
    if (road.bridge && runs.some(crosses)) {
      bridges.push({ road, kind });
      continue;
    }
    let points: MapPoint[] = [],
      travelled = 0,
      start = 0;
    const flush = () => {
      ground.road(
        simplifyPath3D(points, (near ? 0.15 : 1) * metre),
        width * metre,
        "surface",
        2,
        kind,
        start,
        // Footpaths are too narrow for their ends to show.
        !near ? "draped" : width > 3 ? "full" : "plain",
      );
      points = [];
    };
    let before: MapPoint | undefined;
    for (const run of runs) {
      if (crosses(run)) flush();
      for (const point of run.points) {
        if (before) travelled += Math.hypot(point[0] - before[0], point[1] - before[1]) / metre;
        before = point;
        if (crosses(run)) continue;
        // The archive remains the circuit authority; nearby raceway ways must not widen it.
        if (
          road.kind === "raceway" &&
          circuitDistance({ x: point[0], z: point[1] }) < roadHalfWidth + 3 * metre
        )
          flush();
        else {
          if (!points.length) start = travelled;
          points.push(point);
        }
      }
    }
    flush();
  }
  const surface = mappedSurfaceMaterial3D(materials, arid, firstLit);
  const decal = {
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  };
  const waterMaterial = materials.clone("water", decal),
    lawnMaterial = materials.clone("ground", decal);
  // Harbours and canals have quays; elsewhere the waterline wanders a few metres inside the map's.
  if (land && !venue.urban) {
    const at = positionWorld.xz.div(metre),
      inland = texture(land.map, positionWorld.xz.sub(vec2(land.minX, land.minZ)).div(land.size))
        .a.oneMinus()
        .mul(LAND_SHORE_M / LAND_SHORE_ALPHA),
      wander = sin(at.x.div(19).add(sin(at.y.div(31)).mul(2.1)))
        .add(sin(at.y.div(23).add(sin(at.x.div(37)).mul(1.8))))
        .mul(1.1)
        .add(3.2),
      past = inland.sub(wander);
    waterMaterial.alphaTest = 0.5;
    waterMaterial.alphaToCoverage = true;
    waterMaterial.opacityNode = past.div(fwidth(past).max(0.02)).add(0.5).clamp();
  }
  let groundTriangleCount = 0;
  yield;
  for (const { geometry, color, layer } of ground.finish()) {
    const count = geometry.getAttribute("position").count;
    if (color === "lawn") {
      const info = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) info.set([0.4, 0.3], i * 2);
      geometry.setAttribute("groundInfo", new Float32BufferAttribute(info, 2));
    }
    const mesh = new Mesh(
      geometry,
      color === "water" ? waterMaterial : color === "lawn" ? lawnMaterial : surface.material,
    );
    mesh.receiveShadow = true;
    mesh.renderOrder = layer + 1;
    scene.add(mesh);
    groundTriangleCount += count / 3;
  }

  yield;
  const bridge = createBridges3D(
    bridges,
    metre,
    terrainY,
    wet,
    // The circuit brings its own road where it shares a bridge.
    (x, z, half) => circuitDistance({ x, z }) < roadHalfWidth + (half + 1) * metre,
  );
  if (bridge) {
    const structure = new Mesh(bridge.structure, materials.concrete),
      carriageway = new Mesh(bridge.carriageway, surface.material);
    structure.castShadow = structure.receiveShadow = carriageway.receiveShadow = true;
    carriageway.renderOrder = 4;
    scene.add(structure, carriageway);
  }

  const tiles = new Map<string, { near: boolean; geometries: BufferGeometry[] }>();
  const blocks = data.buildings
    .flatMap((building) => building.polygons.map((polygon) => ({ building, polygon })))
    .filter(({ polygon }) => polygon[0]?.length >= 3)
    .map(({ building, polygon }) => {
      const box = orientedBox3D(polygon[0]),
        dx = Math.abs(box.x - center.x),
        dz = Math.abs(box.z - center.z);
      return { building, polygon, box, reach: Math.max(dx, dz) / span };
    })
    .sort((a, b) => a.reach - b.reach);
  let buildingCount = 0,
    farCount = 0;
  const standing: {
    near: boolean;
    seed: number;
    heightM: number;
    minHeight: number;
    floor: number;
    bottom: number;
    polygon: MapPolygon;
    base: number;
    top: number;
  }[] = [];
  yield;
  for (const { building, polygon, box, reach } of blocks) {
    if (due(100)) yield;
    const near = reach <= 1.05,
      liked = MASONRY[venue.walls];
    let seed = random();
    for (let i = 0; liked && i < 12 && !liked.includes(facadePalette3D(seed)); i++)
      seed = (seed + 0.137) % 1;
    const areaM2 = box.area / metre ** 2;
    if (!near && (areaM2 < 40 || farCount >= 9000)) continue;
    if (standFootprints?.has(polygon)) continue;
    if (mappedBuildingBlocksCircuit3D(building, polygon, circuitPaths, roadHalfWidth)) continue;
    if (
      pitRow?.path.length &&
      mappedBuildingBlocksCircuit3D(building, polygon, [pitRow.path], pitRow.halfWidth)
    )
      continue;
    const heightM =
      building.heightM ?? mappedStoreys3D(building, areaM2, venue.storeys, seed) * 3.3 + 0.4;
    const minHeight = Math.max(0, building.minHeightM ?? 0) * metre;
    let floor: number, bottom: number;
    if (near)
      ({ floor, bottom } = mappedFoundation3D(polygon, grid, groundGeometry, center, terrainY));
    else {
      floor = -Infinity;
      bottom = Infinity;
      for (const [x, z] of polygon[0]) {
        const y = terrainY(x, z);
        floor = Math.max(floor, y);
        bottom = Math.min(bottom, y);
      }
    }
    standing.push({
      near,
      seed,
      heightM,
      minHeight,
      floor,
      bottom,
      polygon,
      base: minHeight ? floor + minHeight : bottom,
      top: floor + Math.max(heightM * metre, minHeight + metre),
    });
    if (near) buildingCount++;
    else farCount++;
  }
  yield;
  const separate = separateMapBlocks(standing, BUILDING_GAP_M * metre);
  for (const [index, { near, seed, heightM, minHeight, floor, bottom }] of standing.entries()) {
    if (due(100)) yield;
    const { polygon, base, top } = separate[index],
      box = orientedBox3D(polygon[0]),
      areaM2 = box.area / metre ** 2,
      fill = box.area / Math.max(box.length * box.width, 1e-12);
    const pitched =
      !minHeight &&
      polygon.length === 1 &&
      venue.roofs !== "flat" &&
      heightM < 16 &&
      areaM2 > 18 &&
      areaM2 < 520 &&
      fill > 0.55;
    const wall = WALL_TONES[venue.walls][Math.floor(random() * WALL_TONES[venue.walls].length)],
      roofs = ROOF_TONES[pitched ? venue.roofs : "flat"],
      roof = roofs[Math.floor(random() * roofs.length)];
    const parts: BufferGeometry[] = [];
    if (pitched) {
      const rise = Math.min((box.width / 2) * 0.72, 4.5 * metre),
        eaves = Math.max(top - rise * 0.55, floor + 2.2 * metre);
      if (fill > 0.84) parts.push(boxFaces3D(box, base, eaves, eaves + rise, 0.35 * metre));
      else
        parts.push(
          mappedBuildingGeometry3D(polygon, base, eaves),
          hippedFaces3D(polygon[0], eaves, rise * 0.75),
        );
    } else if (near) parts.push(mappedBuildingGeometry3D(polygon, base, top));
    else parts.push(boxFaces3D({ ...box, width: box.width * fill }, base, top));
    // Storeys count from the lowest ground, so only a cliff keeps a blank wall below them.
    const street = minHeight ? base : Math.max(bottom, floor - RETAINING_WALL_M * metre);
    const facade = (geometry: BufferGeometry, height: number) => {
      paint3D(geometry, wall, roof);
      setReplayFacadeAttributes3D(geometry, {
        seed,
        base: street,
        heightM: height,
        // City blocks are never sheds, however large.
        areaM2: venue.storeys[1] >= 8 ? Math.min(areaM2, 880) : areaM2,
        metersToWorld: metre,
      });
    };
    for (const part of parts) facade(part, (top - street) / metre);
    if (near && !pitched && areaM2 > 420 && heightM > 4) {
      // Plant rooms, vents and skylights keep big flat roofs from reading as blank lids.
      const count = Math.min(7, 2 + Math.floor(areaM2 / 700));
      for (let i = 0; i < count; i++) {
        const u = (random() - 0.5) * box.length * 0.78,
          v = (random() - 0.5) * box.width * 0.7,
          x = box.x + u * box.ux - v * box.uz,
          z = box.z + u * box.uz + v * box.ux,
          length = (1.6 + random() * 5) * metre,
          width = (1.4 + random() * 2) * metre;
        if (
          ![-1, 1].every((side) =>
            [-1, 1].every((end) =>
              mapContainsPoint(
                [
                  x + (side * length * box.ux - end * width * box.uz) / 1.8,
                  z + (side * length * box.uz + end * width * box.ux) / 1.8,
                ],
                polygon,
              ),
            ),
          )
        )
          continue;
        const unit = boxFaces3D(
          { x, z, ux: box.ux, uz: box.uz, length, width },
          top,
          top + (0.7 + random() * 1.5) * metre,
        );
        facade(unit, 1);
        parts.push(unit);
      }
    }
    const tileSize = near ? span * 0.72 : span * 1.8,
      key = `${near}:${Math.floor((box.x - center.x) / tileSize)}:${Math.floor((box.z - center.z) / tileSize)}`,
      tile = tiles.get(key) ?? { near, geometries: [] };
    tile.geometries.push(...parts);
    tiles.set(key, tile);
  }
  for (const { near, geometries } of tiles.values()) {
    yield;
    const merged = mergeGeometries(geometries);
    for (const geometry of geometries) geometry.dispose();
    if (!merged) continue;
    const mesh = new Mesh(merged, materials.facade);
    mesh.castShadow = near;
    mesh.receiveShadow = true;
    scene.add(mesh);
  }

  const transform = new Object3D();
  const placeAll = (
    geometry: BufferGeometry,
    material: MeshStandardMaterial,
    items: { x: number; y: number; z: number; angle: number; scale?: number; color?: Color }[],
  ) => {
    const mesh = new InstancedMesh(geometry, material, items.length);
    items.forEach((item, index) => {
      transform.position.set(item.x, item.y, item.z);
      transform.rotation.set(0, item.angle, 0);
      transform.scale.setScalar(item.scale ?? 1);
      transform.updateMatrix();
      mesh.setMatrixAt(index, transform.matrix);
      if (item.color) mesh.setColorAt(index, item.color);
    });
    mesh.computeBoundingSphere();
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  };

  yield;
  // Race-day car parks: bays match the painted lines.
  const parked: (Parameters<typeof placeAll>[2][number] & { distance: number })[] = [];
  const paints = [0xd9dadb, 0x8d9195, 0x15171a, 0x3b3f45, 0xd9dadb, 0x7c1518, 0x1c3560, 0x5b5f58];
  if (land)
    for (const { polygon, frame } of parking.sort(
      (a, b) =>
        Math.hypot(a.frame.origin[0] - center.x, a.frame.origin[1] - center.z) -
        Math.hypot(b.frame.origin[0] - center.x, b.frame.origin[1] - center.z),
    )) {
      if (parked.length >= 6500) break;
      const box = orientedBox3D(polygon[0]),
        busy = 0.35 + random() * 0.55;
      for (let v = 2.5; v < box.width / metre; v += v % 16.5 < 5 ? 11.5 : 5)
        for (let u = 0; u < box.length / metre; u += 2.5) {
          if (random() > busy) continue;
          const x = frame.origin[0] + (u * frame.along[0] - v * frame.along[1]) * metre,
            z = frame.origin[1] + (u * frame.along[1] + v * frame.along[0]) * metre;
          if (!mapContainsPoint([x, z], polygon) || land.built(x, z)) continue;
          parked.push({
            distance: circuitDistance({ x, z }),
            x,
            y: terrainY(x, z),
            z,
            angle: Math.atan2(-frame.along[1], frame.along[0]) + (random() < 0.5 ? Math.PI : 0),
            color: new Color(paints[Math.floor(random() * paints.length)]),
          });
        }
    }
  yield;
  // Only the cars closest to the circuit are ever seen from the ground.
  parked.sort((a, b) => a.distance - b.distance);
  const cars = parked.slice(0, 1600),
    distantCars = parked.slice(1600);
  const carPaint = new MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.3,
    metalness: 0.25,
    side: DoubleSide,
  });
  if (cars.length) placeAll(parkedCarModel3D(metre), carPaint, cars).castShadow = true;
  yield;
  if (distantCars.length) placeAll(parkedCarGeometry3D(metre), carPaint, distantCars);

  yield;
  const boats: Parameters<typeof placeAll>[2] = [];
  if (land && venue.boats) {
    const step = 11.5 * metre;
    for (let x = land.minX; x < land.minX + land.size; x += step) {
      if (due(60)) yield;
      for (let z = land.minZ; z < land.minZ + land.size; z += step) {
        if (boats.length >= 700) break;
        if (!land.water(x, z)) continue;
        // Moor stern-first to the nearest quay; a few yachts lie at anchor.
        let quay = -1,
          open = 0;
        for (let turn = 0; turn < 8; turn++) {
          const angle = (turn / 8) * Math.PI * 2,
            reaches = (distance: number) =>
              land.water(
                x + Math.sin(angle) * distance * metre,
                z + Math.cos(angle) * distance * metre,
              );
          if (quay < 0 && !reaches(16)) quay = angle;
          if (reaches(35) && reaches(90) && reaches(150)) open++;
        }
        // Garden ponds and canals too small for a berth stay empty.
        if (open < 2) continue;
        const moored = quay >= 0 && land.near(x, z);
        if (random() > (moored ? venue.boats : land.near(x, z) ? 0.006 : 0.0007)) continue;
        boats.push({
          x,
          y: terrainY(x, z),
          z,
          angle: moored ? quay + Math.PI : random() * Math.PI * 2,
          scale: (moored ? 9 + random() * 9 : 14 + random() * 34) * metre,
        });
      }
    }
  }
  if (boats.length)
    placeAll(
      boatGeometry3D(),
      new MeshStandardMaterial({ vertexColors: true, roughness: 0.35 }),
      boats,
    ).castShadow = true;

  const candidates: { x: number; y: number; z: number; angle: number }[] = [];
  for (const { road, kind } of roads) {
    if (due(400)) yield;
    if (road.bridge || kind < firstLit || road.kind === "raceway") continue;
    let remaining = STREET_LIGHT_SPACING_M / 2;
    for (let index = 1; index < road.points.length; index++) {
      const start = road.points[index - 1],
        end = road.points[index],
        dx = end[0] - start[0],
        dz = end[1] - start[1],
        length = Math.hypot(dx, dz) / metre;
      if (!length) continue;
      while (remaining <= length) {
        const fraction = remaining / length,
          side = candidates.length % 2 ? -1 : 1,
          offset = mappedRoadWidth3D(road) / 2 + 0.8,
          x = start[0] + dx * fraction + (side * dz * offset) / length,
          z = start[1] + dz * fraction - (side * dx * offset) / length;
        if (
          Math.abs(x - center.x) <= span * 1.05 &&
          Math.abs(z - center.z) <= span * 1.05 &&
          circuitDistance({ x, z }) > roadHalfWidth + 12 * metre &&
          !(
            pitRow?.path.length &&
            distanceToTrack3D({ x, z }, pitRow.path, false) < pitRow.halfWidth + 16 * metre
          )
        )
          // The arm reaches back over the road.
          candidates.push({ x, y: terrainY(x, z), z, angle: Math.atan2(-side * dx, -side * dz) });
        remaining += STREET_LIGHT_SPACING_M;
      }
      remaining -= length;
    }
  }
  yield;
  const cells = new Map<string, typeof candidates>();
  for (const light of candidates) {
    const cellSize = span / 12,
      key = `${Math.floor((light.x - center.x) / cellSize)}:${Math.floor((light.z - center.z) / cellSize)}`,
      cell = cells.get(key) ?? [];
    cell.push(light);
    cells.set(key, cell);
  }
  const streetLights: typeof candidates = [];
  // shortcut: point lights share the clustered budget evenly; other lamps only glow and use the
  // painted pools. Raise the budget if close city streets look dark.
  for (let round = 0; streetLights.length < maxStreetLights; round++) {
    let added = false;
    for (const cell of cells.values()) {
      if (!cell[round]) continue;
      streetLights.push(cell[round]);
      added = true;
      if (streetLights.length === maxStreetLights) break;
    }
    if (!added) break;
  }
  let cityLampMaterial: MeshStandardMaterial | null = null;
  const cityLights: PointLight[] = [];
  if (candidates.length) {
    const poleHeight = 8 * metre,
      lamps = candidates.slice(0, 2600);
    cityLampMaterial = new MeshStandardMaterial({
      color: 0xb9b6ac,
      emissive: 0xffb968,
      emissiveIntensity: 0,
    });
    const pole = new CylinderGeometry(0.06 * metre, 0.11 * metre, poleHeight, 5, 1, true)
        .translate(0, poleHeight / 2, 0)
        .toNonIndexed(),
      arm = new BoxGeometry(1.7 * metre, 0.08 * metre, 0.08 * metre)
        .translate(0.85 * metre, poleHeight, 0)
        .toNonIndexed();
    const post = mergeGeometries([pole, arm]);
    pole.dispose();
    arm.dispose();
    placeAll(
      post,
      new MeshStandardMaterial({ color: 0x6d7275, roughness: 0.5, metalness: 0.6 }),
      lamps,
    );
    placeAll(
      new BoxGeometry(0.75 * metre, 0.13 * metre, 0.3 * metre).translate(
        1.8 * metre,
        poleHeight - 0.02 * metre,
        0,
      ),
      cityLampMaterial,
      lamps,
    );
    for (const light of streetLights) {
      const pointLight = new PointLight(0xffc27a, 0, 30 * metre, 2);
      pointLight.position.set(
        light.x + Math.cos(light.angle) * 1.8 * metre,
        light.y + poleHeight - 0.3 * metre,
        light.z - Math.sin(light.angle) * 1.8 * metre,
      );
      pointLight.userData.nightIntensity = 0.0018;
      cityLights.push(pointLight);
    }
    scene.add(...cityLights);
  }
  return {
    buildingCount,
    groundTriangleCount,
    streetLightCount: cityLights.length,
    cityLampMaterial,
    cityLights,
    update: (night: number, floodlightLevel: number) => {
      surface.glow.value = night * 0.09;
      if (cityLampMaterial) cityLampMaterial.emissiveIntensity = night * 6;
      for (const light of cityLights)
        light.intensity = floodlightLevel * (light.userData.nightIntensity as number);
    },
  };
}
