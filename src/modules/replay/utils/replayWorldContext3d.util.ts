import {
  type BufferGeometry,
  type CatmullRomCurve3,
  type Color,
  InstancedMesh,
  type MeshStandardMaterial,
  Object3D,
  type PointLight,
  type Scene,
  type Vector3,
} from "three/webgpu";
import type { CircuitSurroundings, MapPolygon } from "../types/circuitSurroundings.types";
import { mapBounds, mapContainsPoint } from "./circuitMapGeometry.util";
import { mappedBuildingBlocksCircuit3D } from "./mappedWorld3d.util";
import type { ReplayBuilt3D } from "./replayBuild3d.util";
import type { ReplayBridge3D } from "./replayElevation3d.util";
import { findMappedStands3D } from "./replayMappedStands3d.util";
import type { ReplayMaterials3D } from "./replayMaterials3d.util";
import type { ReplayPitPlan3D } from "./replayPitLane3d.util";
import type { selectPitBoxRow3D, TrackFrame3D } from "./track3d.util";
import {
  distanceToTrack3D,
  offsetTrackFrame3D,
  PIT_LANE_3D,
  type TrackPoint3D,
} from "./track3d.util";
export type ReplayStand3D = {
  x: number;
  y: number;
  z: number;
  angle: number;
  lengthM: number;
  rows: number;
  rowRiseM: number;
  rowDepthM: number;
  covered: boolean;
  /** Pieces of one mapped stand share their seat colours. */ group?: number;
};
/** Races on public roads, by OpenF1 circuit key. */
export const STREET_CIRCUITS_3D = new Set([22, 61, 144, 149, 152]);
export const roadHalfWidth = 0.0045;
export const roadScale = roadHalfWidth / 0.013;
export const gravelOuter = 0.021 * roadScale;
export const barrierOffset = 0.031 * roadScale;
export const deckHalfWidth = 0.036 * roadScale;

export const REPLAY_CLUSTERED_LIGHT_LIMIT_3D = 1024;
export const roadHeight = 0.001;
export const replayFloodlightProgresses3D = (length: number, closed: boolean) => {
  const count = Math.max(
    closed ? 96 : 16,
    Math.ceil(length / (closed ? 0.02 : 0.018)) + (closed ? 0 : 1),
  );
  return Array.from({ length: count }, (_, index) => index / (closed ? count : count - 1));
};

export const replayFloodlightPlacements3D = (
  curve: CatmullRomCurve3,
  closed: boolean,
  blocked: (x: number, z: number) => boolean,
) =>
  replayFloodlightProgresses3D(curve.getLength(), closed).map((progress, index) => {
    const point = curve.getPointAt(progress),
      tangent = curve.getTangentAt(progress),
      side = index % 2 ? -1 : 1,
      offset = barrierOffset + 0.007,
      fixture = [side, -side]
        .map((candidateSide) => ({
          x: point.x + tangent.z * candidateSide * offset,
          z: point.z - tangent.x * candidateSide * offset,
        }))
        .find(({ x, z }) => !blocked(x, z));
    return { point, tangent, fixture: fixture as { x: number; z: number } | undefined };
  });

/** WebGPU uniform bindings need backing storage even when a scenery batch has no instances. */
export const createReplayInstances3D = (
  geometry: BufferGeometry,
  material: MeshStandardMaterial,
  count: number,
) => {
  const mesh = new InstancedMesh(geometry, material, Math.max(1, count));
  mesh.count = count;
  mesh.visible = count > 0;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
};

const boundsIndex3D = <T>(
  items: T[],
  boundsFor: (item: T) => { minX: number; minY: number; maxX: number; maxY: number },
  cellSize: number,
) => {
  const cells = new Map<number, T[]>();
  const keyOf = (x: number, z: number) => x * 0x4000000 + z;
  for (const item of items) {
    const bounds = boundsFor(item);
    for (let x = Math.floor(bounds.minX / cellSize); x <= Math.floor(bounds.maxX / cellSize); x++)
      for (
        let z = Math.floor(bounds.minY / cellSize);
        z <= Math.floor(bounds.maxY / cellSize);
        z++
      ) {
        const cell = cells.get(keyOf(x, z));
        if (cell) cell.push(item);
        else cells.set(keyOf(x, z), [item]);
      }
  }
  return (x: number, z: number, radius: number) => {
    const candidates = new Set<T>();
    for (
      let cellX = Math.floor((x - radius) / cellSize);
      cellX <= Math.floor((x + radius) / cellSize);
      cellX++
    )
      for (
        let cellZ = Math.floor((z - radius) / cellSize);
        cellZ <= Math.floor((z + radius) / cellSize);
        cellZ++
      )
        for (const item of cells.get(keyOf(cellX, cellZ)) ?? []) candidates.add(item);
    return candidates;
  };
};

export type ReplayGarage3D = TrackFrame3D & {
  /** Metres along the drawn lane: the box centre and the garage's two party walls. */
  along: number;
  from: number;
  to: number;
  /** Back wall in metres from the lane; 0 where no garage fits. */
  backM: number;
  side: 1 | -1;
  spacing: number;
  teamName: string;
  color: string;
};

export function* createReplayWorldContext3D(
  materials: ReplayMaterials3D,
  metersToWorld: number,
  scene: Scene,
  center: Vector3,
  span: number,
  trackCurve: CatmullRomCurve3,
  pitCurve: CatmullRomCurve3 | null,
  bridge?: ReplayBridge3D,
  teamColors: string[] = [],
  surroundings?: CircuitSurroundings | null,
  pitPlan: ReplayPitPlan3D | null = null,
  northAngle = 0,
  reducedMotion = false,
) {
  const trackSamples = trackCurve.getSpacedPoints(800);
  const pitSamples = pitCurve?.getSpacedPoints(100) ?? [];
  // Middle of the garage row. Mapped buildings standing on it give way to the drawn garages.
  const pitRowPath = (pitPlan?.bays ?? []).flatMap((bay) =>
    [-0.5, 0.5].map((end) => {
      const run = Math.hypot(bay.tangent.x, bay.tangent.z) || 1;
      const p = offsetTrackFrame3D(bay, bay.side * (pitPlan?.garageOffsetM ?? 0) * metersToWorld);
      return {
        x: p.x + (bay.tangent.x / run) * bay.spacing * end,
        z: p.z + (bay.tangent.z / run) * bay.spacing * end,
      };
    }),
  );
  const pitRowHalfWidth =
    ((PIT_LANE_3D.garageBackM - PIT_LANE_3D.garageDoorM) / 2 + 0.5) * metersToWorld;
  const mapped = (x: number, z: number) =>
    !!surroundings && mapContainsPoint([x, z], surroundings.coverage);
  const circuitPaths = [trackSamples, pitSamples],
    pitRowPaths = [pitRowPath];
  const mappedFootprints: {
    building: CircuitSurroundings["buildings"][number];
    polygon: MapPolygon;
    bounds: ReturnType<typeof mapBounds>;
    raised: boolean;
  }[] = [];
  for (const [index, building] of (surroundings?.buildings ?? []).entries()) {
    if (index % 4000 === 3999) yield;
    for (const polygon of building.polygons) {
      // The map module leaves these out because they would cover the circuit.
      if (
        polygon[0]?.length > 2 &&
        !mappedBuildingBlocksCircuit3D(building, polygon, circuitPaths, roadHalfWidth) &&
        !mappedBuildingBlocksCircuit3D(building, polygon, pitRowPaths, pitRowHalfWidth)
      )
        mappedFootprints.push({
          building,
          polygon,
          bounds: mapBounds(polygon[0]),
          raised: (building.minHeightM ?? 0) > 0,
        });
    }
  }
  yield;
  const mappedStands = findMappedStands3D(
    mappedFootprints,
    trackSamples,
    pitSamples,
    metersToWorld,
    STREET_CIRCUITS_3D.has(surroundings?.circuitKey ?? 0),
  );
  yield;
  const mappedStandFootprints = new Set(mappedStands.map(({ polygon }) => polygon));
  // Stands are built after the barriers and step back from them, so they are no obstacle here.
  const mappedBuildings = mappedFootprints.filter(
    ({ polygon }) => !mappedStandFootprints.has(polygon),
  );
  const indexCellSize = Math.max(span / 32, 1e-6);
  const nearbyMappedBuildings = boundsIndex3D(
    mappedBuildings,
    ({ bounds }) => bounds,
    indexCellSize,
  );
  const woodland =
    surroundings?.areas.filter((area) => area.kind === "wood").flatMap((area) => area.polygons) ??
    [];
  /** Exact footprint test; `elevated` also counts footbridges and other raised parts. */
  const overlapsMappedBuilding = (x: number, z: number, radius: number, elevated = true) => {
    for (const { polygon, bounds, raised } of nearbyMappedBuildings(x, z, radius)) {
      if (
        (raised && !elevated) ||
        x + radius < bounds.minX ||
        x - radius > bounds.maxX ||
        z + radius < bounds.minY ||
        z - radius > bounds.maxY
      )
        continue;
      if (mapContainsPoint([x, z], polygon)) return true;
      for (const ring of polygon)
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i],
            b = ring[(i + 1) % ring.length];
          const dx = b[0] - a[0],
            dz = b[1] - a[1],
            squared = dx * dx + dz * dz;
          const t = squared
            ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / squared))
            : 0;
          if ((a[0] + dx * t - x) ** 2 + (a[1] + dz * t - z) ** 2 < radius * radius) return true;
        }
    }
    return false;
  };
  const mappedRoads =
    surroundings?.roads.map((road) => ({
      points: road.points.map(([x, z]) => ({ x, z })),
      bounds: mapBounds(road.points),
      halfWidth: ((road.widthM ?? 5) * surroundings.metersToWorld) / 2,
      kind: road.kind,
    })) ?? [];
  const nearbyMappedRoads = boundsIndex3D(
    mappedRoads,
    (road) => ({
      minX: road.bounds.minX - road.halfWidth,
      minY: road.bounds.minY - road.halfWidth,
      maxX: road.bounds.maxX + road.halfWidth,
      maxY: road.bounds.maxY + road.halfWidth,
    }),
    indexCellSize,
  );
  const overlapsMappedRoad = (
    x: number,
    z: number,
    radius: number,
    counts?: (kind: string) => boolean,
  ) =>
    [...nearbyMappedRoads(x, z, radius)].some(
      (road) =>
        (!counts || counts(road.kind)) &&
        x + radius + road.halfWidth >= road.bounds.minX &&
        x - radius - road.halfWidth <= road.bounds.maxX &&
        z + radius + road.halfWidth >= road.bounds.minY &&
        z - radius - road.halfWidth <= road.bounds.maxY &&
        distanceToTrack3D({ x, z }, road.points, false) < radius + road.halfWidth,
    );
  const mappedTreeAllowed = (x: number, z: number, radius: number) =>
    !mapped(x, z) ||
    (woodland.some((polygon) =>
      [
        [x, z],
        [x + radius, z],
        [x - radius, z],
        [x, z + radius],
        [x, z - radius],
      ].every(([px, pz]) => mapContainsPoint([px, pz], polygon)),
    ) &&
      !overlapsMappedBuilding(x, z, radius) &&
      !overlapsMappedRoad(x, z, radius));
  yield;
  let seed = 71;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return (seed >>> 0) / 4294967296;
  };
  const hasElevation = trackSamples.some((point) => Math.abs(point.y) > 1e-7);
  const bridgeRange: [number, number] | undefined = bridge
    ? [
        bridge.upperProgress - bridge.halfLength / trackCurve.getLength(),
        bridge.upperProgress + bridge.halfLength / trackCurve.getLength(),
      ]
    : undefined;
  const bridgeHeight = bridge ? trackCurve.getPointAt(bridge.upperProgress).y : 0;
  // Halfway between the two roads separates the levels whatever the clearance is.
  const levelTolerance = bridge
    ? (bridgeHeight - trackCurve.getPointAt(bridge.lowerProgress).y) / 2
    : Infinity;
  const bridgeLevel = (point: TrackPoint3D) => {
    if (
      !bridge ||
      point.y === undefined ||
      Math.hypot(point.x - bridge.center.x, point.z - bridge.center.z) >
        bridge.halfLength + deckHalfWidth
    )
      return 0;
    return Math.abs(point.y - bridgeHeight) < levelTolerance ? 1 : -1;
  };
  const mainTrackDistance = (point: TrackPoint3D) => {
    const level = bridgeLevel(point);
    return distanceToTrack3D(
      point,
      trackSamples,
      true,
      level === 1 ? levelTolerance : Infinity,
      level === -1 ? bridgeRange : undefined,
    );
  };
  const trackDistance = (point: TrackPoint3D) =>
    Math.min(mainTrackDistance(point), distanceToTrack3D(point, pitSamples, false));
  yield;
  const blockedLight = (x: number, z: number) => overlapsMappedBuilding(x, z, 0.002);
  const poleFrames = [
    ...replayFloodlightPlacements3D(trackCurve, true, blockedLight),
    ...(pitCurve ? replayFloodlightPlacements3D(pitCurve, false, blockedLight) : []),
  ];
  if (poleFrames.length > REPLAY_CLUSTERED_LIGHT_LIMIT_3D)
    throw new Error(`Circuit needs ${poleFrames.length} floodlights; clustered limit is 1024.`);
  const terrainFrames = trackSamples.map((point, index) => ({
    point,
    tangent: trackCurve.getTangentAt(index / (trackSamples.length - 1)),
  }));
  const dummy = new Object3D();
  const makeInstances = (
    geometry: BufferGeometry,
    material: MeshStandardMaterial,
    count: number,
  ) => {
    const mesh = createReplayInstances3D(geometry, material, count);
    scene.add(mesh);
    return mesh;
  };
  const put = (
    mesh: InstancedMesh,
    index: number,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    angle = 0,
    color?: Color,
    pitch = 0,
  ) => {
    dummy.position.set(x, y, z);
    dummy.rotation.set(pitch, angle, 0, "YXZ");
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
    if (color) mesh.setColorAt(index, color);
  };
  const stands: ReplayStand3D[] = [];
  const pitBays: ReturnType<typeof selectPitBoxRow3D> = [];
  const garageRow: ReplayGarage3D[] = [];
  const laneAt = (_distance: number): TrackFrame3D => ({
    point: { x: 0, y: 0, z: 0 },
    tangent: { x: 0, y: 0, z: 1 },
  });
  const facilities: Array<{ x: number; z: number; angle: number }> = [];
  const marshalPosts: Array<{ x: number; y: number; z: number; angle: number }> = [];
  const trackLights: PointLight[] = [];
  return {
    scene,
    center,
    span,
    trackCurve,
    pitCurve,
    bridge,
    teamColors,
    surroundings,
    metersToWorld,
    /**
     * Turns compass axes into world axes about +Y, in radians: at 0, +X is east and -Z north.
     * East is (cos, -sin) and north (-sin, -cos) in (x, z).
     */
    northAngle,
    reducedMotion,
    materials,
    random,
    trackSamples,
    pitSamples,
    terrainFrames,
    hasElevation,
    bridgeRange,
    mainTrackDistance,
    trackDistance,
    mapped,
    woodland,
    overlapsMappedBuilding,
    overlapsMappedRoad,
    mappedTreeAllowed,
    makeInstances,
    put,
    poleFrames,
    trackLights,
    stands,
    pitBays,
    /** Widest run-off with its barrier, from the centre line; the ground must lie below it. */
    runoffReach:
      roadHalfWidth +
      (STREET_CIRCUITS_3D.has(surroundings?.circuitKey ?? 0) ? 13 : 28) * metersToWorld,
    /** Mapped grandstands, cut into straight pieces; the track plan builds them as stands. */
    mappedStands,
    /** Footprints of `mappedStands`: the mapped world leaves these buildings out. */
    mappedStandFootprints,
    /** The garages as drawn, in the order of `pitBays`; the track plan fills this and `laneAt`. */
    garageRow,
    /** The drawn pit lane at a distance in metres along it. */
    laneAt,
    /** Each team's real box, when the session has a pit lane plan. */
    pitPlan,
    pitRowPath,
    pitRowHalfWidth,
    facilities,
    /** Marshal huts; local +X points away from the circuit, as for stands. */
    marshalPosts,
    /** Grass beside the road; the terrain builder may replace it to match its own ground. */
    verge: { tint: [1, 1, 1] as number[], stripes: 0, dryness: 0 },
    /** True where the circuit, its runoff, a stand, garage, hut or mast occupies the ground. */
    circuitOccupies: (_x: number, _z: number, _radius: number): boolean => false,
    // The terrain builder installs the grid sampler before track construction.
    terrainY: (_x: number, _z: number) => 0,
  };
}
export type ReplayWorldContext3D = ReplayBuilt3D<typeof createReplayWorldContext3D>;
