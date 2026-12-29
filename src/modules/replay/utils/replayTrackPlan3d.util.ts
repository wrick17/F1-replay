import { mapBounds, mapContainsPoint } from "./circuitMapGeometry.util";
import type { ReplayBuild3D, ReplayBuilt3D } from "./replayBuild3d.util";
import type { MappedStandPiece3D } from "./replayMappedStands3d.util";
import { pitLaneOffset3D } from "./replayPitLane3d.util";
import { createRacingLine3D } from "./replayRacingLine3d.util";
import {
  type ReplayStand3D,
  type ReplayWorldContext3D,
  roadHalfWidth,
  roadHeight,
} from "./replayWorldContext3d.util";
import {
  analyzeTrack3D,
  createTrackIndex3D,
  easeTrackOffsets3D,
  offsetTrackFrame3D,
  PIT_LANE_3D,
  type Rectangle3D,
  rectanglePoint3D,
  rectanglesOverlap3D,
  sampleTrack3D,
  selectPitBoxRow3D,
  type TrackSample3D,
} from "./track3d.util";

export type ReplayVenue3D = {
  /** Walls close to the road and no gravel. */ street?: boolean;
  /** Raced under permanent floodlights, so the masts stand there by day too. */ night?: boolean;
  gravel?: boolean;
  /** Open ground beside the road: grass, unless desert sand or paving fits the venue. */
  verge?: "sand" | "paved";
  /** Linear kerb colours; the material's own red and white when absent. */
  kerb?: [[number, number, number], [number, number, number]];
  /** Linear colour of the painted strip behind the kerbs. */
  strip?: [number, number, number];
};
const white: [number, number, number] = [0.7, 0.69, 0.66];
const blueStrip: [number, number, number] = [0.03, 0.14, 0.36];
/** Keyed by OpenF1 circuit key. */
const VENUES: Record<number, ReplayVenue3D> = {
  2: { gravel: true },
  4: { gravel: true },
  6: { gravel: true },
  7: {
    gravel: true,
    kerb: [
      [0.5, 0.025, 0.02],
      [0.75, 0.5, 0.03],
    ],
  },
  9: { strip: blueStrip },
  10: { gravel: true },
  14: { gravel: true },
  15: { gravel: true },
  19: { gravel: true },
  22: { street: true },
  23: { gravel: true },
  39: { gravel: true },
  46: { gravel: true },
  49: { gravel: true },
  55: { gravel: true },
  61: { street: true, night: true },
  63: { night: true, verge: "sand" },
  65: {},
  70: { night: true, verge: "paved", kerb: [[0.03, 0.12, 0.42], white], strip: blueStrip },
  144: { street: true },
  149: { street: true, night: true, verge: "paved", kerb: [[0.02, 0.24, 0.1], white] },
  150: { night: true, gravel: true, kerb: [[0.2, 0.015, 0.05], white] },
  151: { strip: [0.02, 0.32, 0.36] },
  152: { street: true, night: true, verge: "paved" },
};

export type TrackSide3D = {
  side: 1 | -1;
  /** World offset of the barrier from the centre line; 0 where none fits. */ barrier: number[];
  /** World offsets where each surface ends, starting at the road edge. */
  kerb: number[];
  strip: number[];
  tarmac: number[];
  gravel: number[];
  outer: number[];
  /** Shared edge between two stretches, in metres, and the facing sample on the other side. */
  divider: ({ away: number; j: number; band: number } | undefined)[];
  /** 0..1 where a corner's runoff ends head-on. */ impact: number[];
};

/** Metres from the centre line to the nearest wall, or just past the road edge where none is. */
export const roadLimitM = (
  side: Pick<TrackSide3D, "barrier" | "outer" | "impact" | "divider">,
  segment: number,
  fraction: number,
  metersToWorld: number,
) => {
  const at = (i: number) => {
    const divider = side.divider[i];
    return divider ? divider.away * metersToWorld : side.barrier[i] || side.outer[i];
  };
  const wall =
    (at(segment) + (at(segment + 1) - at(segment)) * fraction) / metersToWorld -
    (Math.max(side.impact[segment], side.impact[segment + 1]) > 0.3 ? 1.05 : 0);
  return Math.min(wall - 0.5, roadHalfWidth / metersToWorld + 0.6);
};

/** Rows times metres of seating after which no further stands are invented. */
const SEAT_ROWS_M = 22000;
/** From the pit lane's edge to the road face of the wall beside it. */
const PIT_WALL_M = 0.45;

const clamp = (value: number, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const smooth = (value: number) => {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
};

/** Roads people drive or walk through the venue on; a stand or hut may cover these. */
const minorRoad = (kind: string) =>
  /^(service|footway|path|steps|track|pedestrian|cycleway|corridor|raceway|proposed|construction|elevator|platform|bridleway|services)$/.test(
    kind,
  );
const publicRoad = (kind: string) => !minorRoad(kind);
const arterialRoad = (kind: string) => /^(motorway|trunk|primary)/.test(kind);
const drivable = (kind: string) => publicRoad(kind) || kind === "service" || kind === "track";

/** Decide where everything beside the road goes before any geometry is made. */
export function* planReplayTrackside3D(context: ReplayWorldContext3D) {
  const {
    metersToWorld: m,
    surroundings,
    trackCurve,
    pitCurve,
    bridge,
    bridgeRange,
    terrainY,
    overlapsMappedBuilding,
    overlapsMappedRoad,
    teamColors,
    pitPlan,
  } = context;
  const pitHalfWidth = PIT_LANE_3D.halfWidthM * m;
  const apronDepth = PIT_LANE_3D.garageDoorM * m - pitHalfWidth;
  const garageDepth = (PIT_LANE_3D.garageBackM - PIT_LANE_3D.garageDoorM) * m;
  /** Edge of the bridge deck: a narrow shoulder beside the road, then the parapet. */
  const deckHalfWidth = roadHalfWidth + 2.8 * m;
  const venue: ReplayVenue3D = VENUES[surroundings?.circuitKey ?? 0] ?? {};
  const bridgeStops = bridgeRange
    ? [...bridgeRange, ...[-1, 1].map((s) => (bridge?.lowerProgress ?? 0) + s * 0.004)]
    : [];
  const rough = sampleTrack3D(trackCurve, true, m);
  const shape = analyzeTrack3D(rough);
  const lap = rough[rough.length - 1].distance || 1;
  /** Signed distance along the closed lap from `to` back to `from`. */
  const along = (from: number, to: number) => {
    const d = (((from - to) % lap) + lap) % lap;
    return d > lap / 2 ? d - lap : d;
  };
  /** 1 inside [start, end], falling to 0 over `ramp` metres outside it. */
  const within = (distance: number, start: number, end: number, ramp: number) => {
    const half = (end - start) / 2;
    return clamp((half + ramp - Math.abs(along(distance, start + half))) / Math.max(1e-6, ramp));
  };
  const kerbs = shape.corners.flatMap((corner) => {
    const length = Math.max(4, corner.end - corner.start);
    const severity = clamp((corner.approach - corner.speed) / 40);
    const exit = venue.street ? 14 : 14 + corner.speed * 0.55;
    return [
      { side: -corner.outside, start: corner.tight[0] - 7, end: corner.tight[1] + 7 },
      { side: corner.outside, start: corner.end - length * 0.2, end: corner.end + exit },
      ...(severity > 0.35 && !venue.street
        ? [{ side: corner.outside, start: corner.start - 26, end: corner.start + 3 }]
        : []),
    ];
  });
  const wrap = (distance: number) => (((distance % lap) + lap) % lap) / lap;
  const samples = sampleTrack3D(trackCurve, true, m, 8, [
    ...bridgeStops,
    ...kerbs.flatMap(({ start, end }) =>
      [0, 3, 6, 9, 13].flatMap((step) => [start + step, end - step]).map(wrap),
    ),
    ...[-14, -8, 14].map(wrap),
  ]);
  yield;
  const pitLength = pitCurve ? pitCurve.getLength() / m : 1;
  const edges = (values: number[], step: number) => values.flatMap((v) => [v - step, v, v + step]);
  const planned = pitPlan
    ? {
        from: pitPlan.bays[0].alongM - pitPlan.spacingM / 2,
        to: pitPlan.bays[pitPlan.bays.length - 1].alongM + pitPlan.spacingM / 2,
      }
    : null;
  const pit = pitCurve
    ? sampleTrack3D(
        pitCurve,
        false,
        m,
        6,
        (pitPlan && planned
          ? [
              ...edges([planned.from, planned.to, pitPlan.limitStartM, pitPlan.limitEndM], 1),
              planned.from - 20,
              planned.to + 20,
            ]
          : []
        )
          .map((distance) => distance / pitLength)
          .filter((progress) => progress > 0 && progress < 1),
      )
    : [];
  const mainIndex = createTrackIndex3D(
    samples.map(({ point }) => point),
    20 * m,
  );
  // Recorded pit points lie far apart, so where the lane still touches the road it takes the
  // road's own height; the difference fades over the next metres of ground between them.
  pit.forEach(({ point }) => {
    const touch = roadHalfWidth + PIT_LANE_3D.halfWidthM * m;
    const near = mainIndex(point.x, point.z, touch + 5 * m);
    if (near.segment < 0 || point.y === undefined) return;
    const a = samples[near.segment].point.y ?? 0,
      b = samples[near.segment + 1].point.y ?? 0;
    const road = a + (b - a) * near.fraction;
    const weight = smooth(1 - (near.distance - touch) / (5 * m));
    // Another level of the lap may pass close by; only a small step is a join.
    if (Math.abs(road - point.y) < 1.5 * m) point.y += (road - point.y) * weight;
  });
  // The lane as drawn: the recorded pit line, moved clear of the main road where it runs too close.
  const lanePoints = pit.map((sample) => {
    const shift = pitPlan ? pitPlan.side * pitLaneOffset3D(pitPlan, sample.distance) * m : 0;
    const { x, z } = offsetTrackFrame3D(sample, shift);
    return { x, y: sample.point.y ?? 0, z };
  });
  let laneRun = 0;
  const lane = pit.map((sample, i): TrackSample3D => {
    const a = lanePoints[Math.max(0, i - 1)],
      b = lanePoints[Math.min(pit.length - 1, i + 1)];
    if (i) laneRun += Math.hypot(lanePoints[i].x - a.x, lanePoints[i].z - a.z) / m;
    const run = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    return {
      ...sample,
      point: lanePoints[i],
      tangent: { x: (b.x - a.x) / run, y: (b.y - a.y) / run, z: (b.z - a.z) / run },
      distance: laneRun,
    };
  });
  /** The lane at a distance along it, for anything built between samples. */
  const laneAt = (distance: number) => {
    let i = 0;
    while (i < lane.length - 2 && lane[i + 1].distance < distance) i++;
    const a = lane[i],
      b = lane[i + 1];
    const t = (distance - a.distance) / Math.max(1e-9, b.distance - a.distance);
    const mix = (from = 0, to = 0) => from + (to - from) * t;
    return {
      point: {
        x: mix(a.point.x, b.point.x),
        y: mix(a.point.y, b.point.y),
        z: mix(a.point.z, b.point.z),
      },
      tangent: {
        x: mix(a.tangent.x, b.tangent.x),
        y: mix(a.tangent.y, b.tangent.y),
        z: mix(a.tangent.z, b.tangent.z),
      },
    };
  };
  const laneDistance = (alongM: number) => {
    let i = 0;
    while (i < pit.length - 2 && pit[i + 1].distance < alongM) i++;
    if (pit.length < 2) return 0;
    const t = clamp(
      (alongM - pit[i].distance) / Math.max(1e-9, pit[i + 1].distance - pit[i].distance),
    );
    return lane[i].distance + (lane[i + 1].distance - lane[i].distance) * t;
  };
  const pitLineIndex = createTrackIndex3D(
    pit.map(({ point }) => point),
    20 * m,
  );
  /** Distance along the lane beside a point of the recorded pit line; cars stop at these points. */
  const laneBeside = ({ x, z }: { x: number; z: number }) => {
    const near = pitLineIndex(x, z, 20 * m);
    const i = Math.max(0, near.segment);
    return lane[i].distance + (lane[i + 1].distance - lane[i].distance) * near.fraction;
  };
  yield;
  const { speed, braking, corners } = analyzeTrack3D(samples);
  const count = samples.length;
  const distances = samples.map((sample) => sample.distance);

  const pitIndex = createTrackIndex3D(
    lane.map(({ point }) => point),
    20 * m,
  );
  const onBridge = (index: number) =>
    !!bridgeRange &&
    samples[index].progress >= bridgeRange[0] - 1e-6 &&
    samples[index].progress <= bridgeRange[1] + 1e-6;
  // The crossing may be oblique, so measure which lower samples the deck covers.
  const deckIndex = createTrackIndex3D(
    samples.filter((_, index) => onBridge(index)).map(({ point }) => point),
    20 * m,
  );
  const covered = samples.map(
    ({ point, distance }, index) =>
      !!bridge &&
      !onBridge(index) &&
      Math.abs(along(distance, bridge.lowerProgress * lap)) < 200 &&
      deckIndex(point.x, point.z, deckHalfWidth + roadHalfWidth + 3 * m).segment >= 0,
  );
  const underBridge = (index: number) => covered[index];
  const skipDeck = (segment: number) => onBridge(segment) && onBridge(segment + 1);
  const skipLower = (segment: number) => underBridge(segment);
  const nearMain = (x: number, z: number, maximum: number, level = 0) =>
    mainIndex(x, z, maximum, level > 0 ? skipLower : level < 0 ? skipDeck : undefined);
  const pitDistance = (x: number, z: number, maximum: number) => pitIndex(x, z, maximum).distance;

  // Garages first: the row fixes where the pit straight can carry walls and stands.
  yield;
  const computedRow =
    !pitPlan && pitCurve
      ? selectPitBoxRow3D(
          Array.from({ length: 501 }, (_, i) => ({
            point: pitCurve.getPointAt(i / 500),
            tangent: pitCurve.getTangentAt(i / 500),
          })),
          (frame, side, spacing) => {
            const depth = apronDepth + garageDepth;
            const angle = Math.atan2(frame.tangent.x, frame.tangent.z);
            for (let across = 0; across <= 6; across++)
              for (const end of [-0.5, 0, 0.5]) {
                const edge = offsetTrackFrame3D(
                  frame,
                  side * (pitHalfWidth + 0.0002 + (depth * across) / 6),
                );
                const point = rectanglePoint3D({ ...edge, angle }, 0, end * spacing);
                if (nearMain(point.x, point.z, roadHalfWidth + 0.0005 + m).segment >= 0)
                  return false;
                const garage = across >= 2.4;
                if (
                  garage &&
                  (overlapsMappedBuilding(point.x, point.z, 1.2 * m) ||
                    pitDistance(point.x, point.z, pitHalfWidth + 0.0004) < pitHalfWidth + 0.0004)
                )
                  return false;
              }
            return true;
          },
          teamColors.length || 10,
        )
      : [];
  const computedAlong = computedRow.map(({ point }) => {
    const near = pitIndex(point.x, point.z, 5 * m);
    const i = Math.max(0, near.segment);
    return lane[i].distance + (lane[i + 1].distance - lane[i].distance) * near.fraction;
  });
  const boxes = pitPlan
    ? pitPlan.bays.map((bay) => ({
        along: laneBeside(bay.point),
        spacingM: pitPlan.spacingM,
        side: bay.side,
        teamName: bay.teamName,
        color: bay.color,
      }))
    : computedRow
        .map((bay, i) => ({
          along: computedAlong[i],
          spacingM: bay.spacing / m,
          side: bay.side < 0 ? (-1 as const) : (1 as const),
          teamName: "",
          color: teamColors[i % Math.max(1, teamColors.length)] ?? "#70808d",
        }))
        .sort((a, b) => a.along - b.along);
  // Neighbouring garages share their party wall, also where the lane bends.
  yield;
  const garageRow = boxes.map((box, i) => {
    let from = i ? (boxes[i - 1].along + box.along) / 2 : box.along - box.spacingM / 2;
    let to =
      i < boxes.length - 1 ? (box.along + boxes[i + 1].along) / 2 : box.along + box.spacingM / 2;
    const free = (depthM: number) => {
      for (let along = 0; along <= 8; along++) {
        const frame = laneAt(from + ((to - from) * along) / 8);
        for (let across = PIT_LANE_3D.garageDoorM; across <= depthM + 0.01; across += 1) {
          const p = offsetTrackFrame3D(frame, box.side * across * m);
          if (
            nearMain(p.x, p.z, roadHalfWidth + 1.5 * m).segment >= 0 ||
            pitDistance(p.x, p.z, pitHalfWidth + m) < pitHalfWidth + m ||
            overlapsMappedBuilding(p.x, p.z, 0.2 * m, false)
          )
            return false;
        }
      }
      return true;
    };
    /** Back wall in metres from the lane; 0 where no garage fits and the apron stays open. */
    let backM = [PIT_LANE_3D.garageBackM, 18].find(free) ?? 0;
    // The first or last garage may give up its outer end where the road bends in behind it.
    const last = i === boxes.length - 1;
    const [fullFrom, fullTo] = [from, to];
    for (let cut = 0.1; !backM && (last || !i) && cut < 0.45; cut += 0.1) {
      if (last) to = fullTo - (fullTo - fullFrom) * cut;
      else from = fullFrom + (fullTo - fullFrom) * cut;
      backM = [PIT_LANE_3D.garageBackM, 18].find(free) ?? 0;
    }
    if (!backM) [from, to] = [fullFrom, fullTo];
    return { ...laneAt(box.along), ...box, spacing: box.spacingM * m, from, to, backM };
  });
  const row = garageRow.length
    ? {
        side: garageRow[0].side,
        from: garageRow[0].from,
        to: garageRow[garageRow.length - 1].to,
      }
    : null;
  /** Metres from the lane centre to the end of its paving, per lane sample. */
  const pavingM = (side: number) =>
    lane.map(({ distance }) => {
      if (!row || row.side !== side) return PIT_LANE_3D.halfWidthM;
      const bay = garageRow.find(
        (item) => distance > item.from - 1e-3 && distance < item.to + 1e-3,
      );
      if (bay) return bay.backM || PIT_LANE_3D.garageDoorM;
      const away = Math.max(row.from - distance, distance - row.to);
      const ease = smooth(1 - (away - 0.5) / 20);
      return PIT_LANE_3D.halfWidthM + (PIT_LANE_3D.garageDoorM - PIT_LANE_3D.halfWidthM) * ease;
    });
  yield;
  const paving = [pavingM(-1), pavingM(1)] as const;
  const rectangles: Rectangle3D[] = garageRow
    .filter((bay) => bay.backM)
    .map((bay) => {
      const middle = laneAt((bay.from + bay.to) / 2);
      const center = offsetTrackFrame3D(
        middle,
        (bay.side * (PIT_LANE_3D.garageDoorM + bay.backM) * m) / 2,
      );
      return {
        ...center,
        angle: Math.atan2(middle.tangent.x, middle.tangent.z),
        width: (bay.backM - PIT_LANE_3D.garageDoorM + 0.6) * m,
        length: (bay.to - bay.from + 0.6) * m,
      };
    });
  const inRectangle = (x: number, z: number, radius: number) =>
    rectangles.some((r) => {
      const dx = x - r.x,
        dz = z - r.z,
        reach = (r.width + r.length) / 2 + 2 * radius;
      if (Math.abs(dx) > reach || Math.abs(dz) > reach) return false;
      const cos = Math.cos(r.angle),
        sin = Math.sin(r.angle);
      return (
        Math.abs(dx * cos - dz * sin) < r.width / 2 + radius &&
        Math.abs(dx * sin + dz * cos) < r.length / 2 + radius
      );
    });
  // The apron is open ground, but nothing may stand on it.
  const onApron = (x: number, z: number, radius: number) => {
    if (!row) return false;
    const reach = PIT_LANE_3D.garageDoorM * m + radius;
    const near = pitIndex(x, z, reach);
    if (near.segment < 0 || near.distance > reach) return false;
    const a = lane[near.segment],
      b = lane[near.segment + 1];
    const along = a.distance + (b.distance - a.distance) * near.fraction;
    if (along < row.from - 20 - radius / m || along > row.to + 20 + radius / m) return false;
    const across = ((x - a.point.x) * a.tangent.z - (z - a.point.z) * a.tangent.x) * row.side;
    const edge = paving[row.side < 0 ? 0 : 1];
    const width = Math.min(
      PIT_LANE_3D.garageDoorM,
      Math.max(edge[near.segment], edge[near.segment + 1]),
    );
    return across > -radius && across < width * m + radius;
  };

  function* planSide(side: 1 | -1): ReplayBuild3D<TrackSide3D> {
    // Free metres between the road edge and the pit lane; one wall serves both when it is narrow.
    const pitGap = samples.map((sample, i) => {
      if (onBridge(i) || underBridge(i)) return Infinity;
      // One look from the middle spares most of the lap the steps below.
      const middle = offsetTrackFrame3D(sample, side * (roadHalfWidth + 7 * m));
      if (pitDistance(middle.x, middle.z, pitHalfWidth + 7.1 * m) === Infinity) return Infinity;
      for (let width = 0; width <= 14; width += 0.25) {
        const p = offsetTrackFrame3D(sample, side * (roadHalfWidth + width * m));
        const distance = pitDistance(p.x, p.z, pitHalfWidth + 0.3 * m);
        if (distance < pitHalfWidth) return Math.max(0, width - (pitHalfWidth - distance) / m);
      }
      return Infinity;
    });
    yield;
    const wanted = samples.map((sample, i) => {
      if (underBridge(i)) return 2.4;
      if (pitGap[i] < Infinity) return Math.max(0, pitGap[i] - PIT_WALL_M);
      let width = venue.street ? 2.4 : 8;
      if (!venue.street) {
        const pitStraight = within(sample.distance, -220, 160, 60);
        width = width * (1 - pitStraight) + 5.5 * pitStraight;
      }
      for (const corner of corners) {
        if (corner.outside !== side) continue;
        const severity = clamp((corner.approach - corner.speed) / 42);
        const reach = venue.street
          ? 2.4 + 9 * severity
          : 10 + 16 * Math.max(severity, clamp((corner.speed - 38) / 30) * 0.8);
        const shape = venue.street
          ? within(sample.distance, corner.start - 12, corner.apex + 4, 22)
          : within(sample.distance, corner.start - 10, corner.end + 20, 70);
        width = Math.max(width, width + (reach - width) * smooth(shape));
      }
      return width;
    });
    const limit = samples.map((sample, i) => {
      if (onBridge(i)) return deckHalfWidth;
      const level = underBridge(i) ? -1 : 0;
      let clear = 0;
      for (let width = 0.5; width <= wanted[i] + 2.2; width += 0.5) {
        const offset = roadHalfWidth + width * m;
        const p = offsetTrackFrame3D(sample, side * offset);
        if (
          nearMain(p.x, p.z, offset, level).distance <
            offset - Math.max(0.35 * m, offset * 0.012) ||
          (pitGap[i] === Infinity &&
            pitDistance(p.x, p.z, pitHalfWidth + 0.9 * m) < pitHalfWidth + 0.9 * m) ||
          onApron(p.x, p.z, 0.9 * m) ||
          inRectangle(p.x, p.z, 0.9 * m) ||
          overlapsMappedBuilding(p.x, p.z, 0.8 * m, false)
        )
          break;
        clear = width;
      }
      return roadHalfWidth + Math.max(0, clear - 0.5) * m;
    });
    const least = samples.map(
      (_, i) => roadHalfWidth + (pitGap[i] < Infinity ? 0.35 : venue.street ? 0.9 : 1.2) * m,
    );
    const wallFits = (i: number) =>
      limit[i] - 0.4 * m >= least[i] && (pitGap[i] === Infinity || pitGap[i] - PIT_WALL_M >= 0.35);
    // A gap opens where nothing fits; elsewhere the line bends gently inside its clearance.
    let barrier: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      // The first and last samples are the same place.
      limit[0] = limit[count - 1] = Math.min(limit[0], limit[count - 1]);
      const eased = easeTrackOffsets3D(
        samples.map((_, i) =>
          onBridge(i)
            ? deckHalfWidth - 0.4 * m
            : Math.max(least[i], Math.min(roadHalfWidth + wanted[i] * m, limit[i] - 0.7 * m)),
        ),
        distances,
        (venue.street ? 0.14 : 0.22) * m,
        true,
      );
      barrier = eased.map((value, i) =>
        onBridge(i) ? deckHalfWidth - 0.4 * m : wallFits(i) ? value : 0,
      );
      // Clearance is measured at the samples, so check the straight pieces between them too.
      let blocked = false;
      for (let i = 0; i < count - 1; i++) {
        if (!barrier[i] || !barrier[i + 1] || onBridge(i) || onBridge(i + 1)) continue;
        const a = offsetTrackFrame3D(samples[i], side * barrier[i]),
          b = offsetTrackFrame3D(samples[i + 1], side * barrier[i + 1]);
        const level = underBridge(i) ? -1 : 0;
        const hit = [0, 0.25, 0.5, 0.75, 1].some((t) => {
          const x = a.x + (b.x - a.x) * t,
            z = a.z + (b.z - a.z) * t;
          return (
            overlapsMappedBuilding(x, z, 0.5 * m, false) ||
            (!level && inRectangle(x, z, 0.4 * m)) ||
            nearMain(x, z, roadHalfWidth + 0.6 * m, level).segment >= 0 ||
            pitDistance(x, z, pitHalfWidth + 0.3 * m) < pitHalfWidth + 0.3 * m
          );
        });
        if (!hit) continue;
        blocked = true;
        limit[i] = Math.min(limit[i], barrier[i]) - (attempt < 3 ? 0.6 * m : 1);
        limit[i + 1] = Math.min(limit[i + 1], barrier[i + 1]) - (attempt < 3 ? 0.6 * m : 1);
      }
      if (!blocked) break;
    }
    // Where every attempt was blocked the wall opens instead.
    barrier = barrier.map((value, i) => (limit[i] < 0 ? 0 : value));
    // Drop scraps that fit between two gaps; a wall shorter than 14 m reads as a mistake.
    for (let start = 0; start < count; start++) {
      if (!barrier[start]) continue;
      let end = start;
      while (end < count - 1 && barrier[end + 1]) end++;
      if (start > 0 && end < count - 1 && distances[end] - distances[start] < 14)
        barrier.fill(0, start, end + 1);
      start = end;
    }
    barrier[0] = barrier[count - 1] = Math.min(barrier[0], barrier[count - 1]);
    const outer = barrier.map((value, i) =>
      onBridge(i)
        ? deckHalfWidth
        : value
          ? Math.min(limit[i] + 0.3 * m, value + 1.4 * m, roadHalfWidth + pitGap[i] * m)
          : Math.max(
              roadHalfWidth,
              Math.min(limit[i], roadHalfWidth + Math.min(wanted[i], pitGap[i]) * m),
            ),
    );
    const kerb: number[] = [],
      strip: number[] = [],
      tarmac: number[] = [],
      gravel: number[] = [];
    samples.forEach((sample, i) => {
      const room = (outer[i] - roadHalfWidth) / m;
      // Kerbs narrow to a point; the painted strip begins later and widens more slowly.
      const taper = (length: number) =>
        Math.max(
          0,
          ...kerbs
            .filter((item) => item.side === side)
            .map(({ start, end }) => {
              const ramp = Math.min(length, (end - start) * 0.4);
              return smooth(within(sample.distance, start + ramp, end - ramp, ramp));
            }),
        );
      const kerbWidth = Math.min(1.45, Math.max(0, room - 0.4)) * taper(6);
      const stripWidth = venue.street ? 0 : Math.min(1.8, Math.max(0, room - 2.4)) * taper(13);
      let hard = venue.street || onBridge(i) ? 1 : 0,
        trap = 0;
      for (const corner of corners) {
        if (corner.outside !== side) continue;
        const zone = smooth(within(sample.distance, corner.start - 4, corner.end + 18, 34));
        if (venue.gravel) trap = Math.max(trap, zone * clamp((corner.approach - 30) / 10));
        else hard = Math.max(hard, zone);
      }
      const inner = kerbWidth + stripWidth;
      const edge = barrier[i] ? (barrier[i] - roadHalfWidth) / m - (hard === 1 ? -0.3 : 1.2) : room;
      const apron = venue.gravel && trap > 0 ? Math.min(edge, 6.4 * trap) : inner;
      const hardEnd = Math.max(inner, inner + (Math.min(edge, room) - inner) * hard, apron);
      const trapEnd = hardEnd + Math.max(0, edge - hardEnd) * trap * smooth((edge - 6) / 3);
      const world = (metres: number) => roadHalfWidth + Math.min(room, metres) * m;
      kerb.push(world(kerbWidth));
      strip.push(world(inner));
      tarmac.push(world(hardEnd));
      gravel.push(world(trapEnd));
    });
    const impact = samples.map((sample) =>
      Math.max(
        0,
        ...corners
          .filter((corner) => corner.outside === side && corner.approach - corner.speed > 12)
          .map((corner) => within(sample.distance, corner.start + 2, corner.apex + 10, 4)),
      ),
    );
    // Two road surfaces can overlap where no barrier fits. Split them where the two
    // centre lines are equally far away, ignoring a different deck at a bridge.
    const divider = outer.map((edge, i) => {
      if (barrier[i]) return undefined;
      const { point } = samples[i];
      const other = (away: number) => {
        const p = offsetTrackFrame3D(samples[i], side * away);
        return mainIndex(p.x, p.z, away, (j) => {
          const gap = Math.abs(distances[j] - distances[i]);
          return (
            Math.min(gap, distances[count - 1] - gap) < 25 ||
            Math.abs((samples[j].point.y ?? 0) - (point.y ?? 0)) > 2.5 * m
          );
        });
      };
      if (other(edge).segment < 0) return undefined;
      let lo = 0,
        hi = edge;
      for (let n = 0; n < 14; n++) {
        const mid = (lo + hi) / 2;
        if (other(mid).segment < 0) lo = mid;
        else hi = mid;
      }
      const { segment, fraction } = other(hi);
      const j = segment + Math.round(fraction);
      const { point: q, tangent } = samples[j];
      const facing = (point.x - q.x) * tangent.z - (point.z - q.z) * tangent.x;
      return { away: lo / m, j, band: facing < 0 ? 0 : 1 };
    });
    return { side, barrier, kerb, strip, tarmac, gravel, outer, impact, divider };
  }
  yield;
  const left = yield* planSide(-1);
  yield;
  const sides = [left, yield* planSide(1)] as const;
  yield;

  /** Lateral position of a point beside the closest piece of road, with that road's plan. */
  const locate = (x: number, z: number, maximum: number, level = 0) => {
    const near = nearMain(x, z, maximum, level);
    if (near.segment < 0) return null;
    const { point, tangent } = samples[near.segment];
    const side = (x - point.x) * tangent.z - (z - point.z) * tangent.x < 0 ? sides[0] : sides[1];
    const mix = (values: number[]) =>
      values[near.segment] * (1 - near.fraction) + values[near.segment + 1] * near.fraction;
    return { ...near, side, outer: mix(side.outer) };
  };
  const reach = roadHalfWidth + 32 * m;
  // Inside a tight bend the closest road sample is not the one that carries the barrier.
  const barrierIndexes = sides.map((side) =>
    createTrackIndex3D(
      samples.map((sample, i) => offsetTrackFrame3D(sample, side.side * side.barrier[i])),
      20 * m,
    ),
  );
  const inCorridor = (x: number, z: number, radius: number) => {
    const near = locate(x, z, reach + radius);
    if (near && near.distance < near.outer + radius) return true;
    return sides.some(
      ({ barrier }, i) =>
        barrierIndexes[i](
          x,
          z,
          radius + 0.4 * m,
          (segment) => !barrier[segment] || !barrier[segment + 1],
        ).segment >= 0,
    );
  };
  // Between the straight and the pit lane the ground is level infield, not a ditch.
  yield;
  const pitVerge = ([-1, 1] as const).map((side, k) =>
    lane.map((sample, i) => {
      for (let width = 0.5; width <= 26; width += 0.5) {
        const p = offsetTrackFrame3D(sample, side * (paving[k][i] + width) * m);
        if (inCorridor(p.x, p.z, 0)) return { width: (width + 0.5) * m, infill: true };
        if (onApron(p.x, p.z, 0)) break;
      }
      // Level grass keeps one even outer edge past the ends of the garages, then narrows gently.
      let edgeM = paving[k][i] + 2.2;
      if (row && row.side === side) {
        const away = Math.max(row.from - sample.distance, sample.distance - row.to, 0);
        const behind = PIT_LANE_3D.garageBackM + 2.2,
          narrow = PIT_LANE_3D.halfWidthM + 2.2;
        edgeM = Math.max(edgeM, narrow + (behind - narrow) * smooth(1 - (away - 20) / 30));
      }
      return { width: (edgeM - paving[k][i]) * m, infill: false };
    }),
  );
  const inInfill = (x: number, z: number) => {
    const near = pitIndex(x, z, (PIT_LANE_3D.garageBackM + 27) * m);
    if (near.segment < 0) return false;
    const { point, tangent } = lane[near.segment];
    const side = (x - point.x) * tangent.z - (z - point.z) * tangent.x < 0 ? 0 : 1;
    const verge = pitVerge[side][near.segment];
    return verge.infill && near.distance < paving[side][near.segment] * m + verge.width;
  };
  const water =
    surroundings?.areas
      .filter((area) => area.kind === "water")
      .flatMap((area) => area.polygons.map((polygon) => ({ polygon, b: mapBounds(polygon[0]) }))) ??
    [];
  const onWater = (x: number, z: number) =>
    water.some(
      ({ polygon, b }) =>
        x > b.minX && x < b.maxX && z > b.minY && z < b.maxY && mapContainsPoint([x, z], polygon),
    );
  const nearPit = (x: number, z: number, radius: number) =>
    pitDistance(x, z, pitHalfWidth + radius) < pitHalfWidth + radius || onApron(x, z, radius);

  const stands: ReplayStand3D[] = [];
  const standRectangles: Rectangle3D[] = [];
  const tryStand = (
    center: number,
    side: TrackSide3D,
    lengthM: number,
    rows: number,
    covered: boolean,
    counts: (kind: string) => boolean,
  ) => {
    const target = (((center % lap) + lap) % lap) / lap;
    let index = 0;
    while (index < count - 2 && samples[index + 1].progress < target) index++;
    const sample = samples[index];
    if (onBridge(index)) return false;
    const run = Math.hypot(sample.tangent.x, sample.tangent.z) || 1;
    const nx = (sample.tangent.z / run) * side.side,
      nz = (-sample.tangent.x / run) * side.side;
    let front = 0,
      sight = -Infinity;
    // The samples in front of the stand lie together, on both sides of the middle one.
    for (const direction of [1, -1])
      for (let step = direction === 1 ? 0 : 1; step < count; step++) {
        const i = (index + direction * step + count) % count;
        if (Math.abs(along(distances[i], sample.distance)) > lengthM / 2 + 4) break;
        if (!side.barrier[i] || onBridge(i)) return false;
        sight = Math.max(sight, (samples[i].point.y ?? 0) + roadHeight);
        const b = offsetTrackFrame3D(samples[i], side.side * side.barrier[i]);
        front = Math.max(front, (b.x - sample.point.x) * nx + (b.z - sample.point.z) * nz);
      }
    if (!front) return false;
    const rowDepthM = 0.8,
      rowRiseM = rows > 20 ? 0.42 : 0.36;
    const depth = (rows * rowDepthM + 1.6) * m,
      length = lengthM * m;
    const angle = Math.atan2(-nz, nx);
    front += (venue.street ? 1.9 : 3) * m;
    const origin = { x: sample.point.x + nx * front, z: sample.point.z + nz * front, angle };
    const middle = rectanglePoint3D(origin, depth / 2, 0);
    const rectangle: Rectangle3D = { ...middle, angle, width: depth, length };
    if ([...rectangles, ...standRectangles].some((r) => rectanglesOverlap3D(rectangle, r, 1.2 * m)))
      return false;
    let y = -Infinity,
      low = Infinity;
    const stepsX = Math.ceil(depth / (3 * m)),
      stepsZ = Math.ceil(length / (3 * m));
    for (let ix = 0; ix <= stepsX; ix++)
      for (let iz = 0; iz <= stepsZ; iz++) {
        const localX = (ix / stepsX) * depth;
        const p = rectanglePoint3D(origin, localX, (iz / stepsZ - 0.5) * length);
        if (
          inCorridor(p.x, p.z, 0.8 * m) ||
          nearPit(p.x, p.z, 3 * m) ||
          overlapsMappedBuilding(p.x, p.z, 1.9 * m) ||
          overlapsMappedRoad(p.x, p.z, 1.6 * m, counts) ||
          onWater(p.x, p.z)
        )
          return false;
        const ground = terrainY(p.x, p.z);
        low = Math.min(low, ground);
        y = Math.max(y, ground - Math.max(0, localX / (rowDepthM * m) - 1) * rowRiseM * m);
      }
    y += 0.15 * m;
    if (y - low > 7 * m) return false;
    // The first row looks over the barrier, on a solid base where the ground lies lower.
    y = Math.max(y, sight + 0.75 * m);
    if (y - low > 11 * m) return false;
    stands.push({
      x: origin.x,
      y,
      z: origin.z,
      angle,
      lengthM,
      rows,
      rowRiseM,
      rowDepthM,
      covered,
    });
    standRectangles.push(rectangle);
    context.facilities.push({ x: middle.x, z: middle.z, angle });
    return true;
  };
  /** Build one piece of a mapped stand, stepping its front back until it clears the circuit. */
  const placeMappedPiece = (piece: MappedStandPiece3D, covered: boolean, group: number) => {
    const { angle, lengthM } = piece;
    const nx = Math.cos(angle),
      nz = -Math.sin(angle);
    for (let back = 0; back <= 18; back += 1.5) {
      const depthM = Math.min(piece.depthM - back, 26);
      const rowDepthM = 0.85,
        rows = Math.floor((depthM - 1.2) / rowDepthM);
      if (rows < 4) return;
      const rowRiseM = rows > 20 ? 0.42 : 0.38;
      const origin = { x: piece.x + nx * back * m, z: piece.z + nz * back * m, angle };
      const middle = rectanglePoint3D(origin, (depthM * m) / 2, 0);
      const rectangle: Rectangle3D = {
        ...middle,
        angle,
        width: depthM * m,
        length: lengthM * m,
      };
      const others = [
        ...rectangles,
        ...standRectangles.filter((_, i) => stands[i].group !== group),
      ];
      if (others.some((other) => rectanglesOverlap3D(rectangle, other, 0.3 * m))) continue;
      let y = -Infinity,
        low = Infinity,
        clear = true;
      const stepsX = Math.ceil(depthM / 3),
        stepsZ = Math.ceil(lengthM / 3);
      for (let ix = 0; ix <= stepsX && clear; ix++)
        for (let iz = 0; iz <= stepsZ && clear; iz++) {
          const localM = (ix / stepsX) * depthM;
          const p = rectanglePoint3D(origin, localM * m, (iz / stepsZ - 0.5) * lengthM * m);
          clear =
            !inCorridor(p.x, p.z, 0.8 * m) &&
            !nearPit(p.x, p.z, 2 * m) &&
            !overlapsMappedBuilding(p.x, p.z, 0.2 * m, false);
          const ground = terrainY(p.x, p.z);
          low = Math.min(low, ground);
          y = Math.max(y, ground - Math.max(0, localM / rowDepthM - 1) * rowRiseM * m);
        }
      if (!clear) continue;
      // The first row looks over the barrier where the road is close.
      for (const t of [-0.5, 0, 0.5]) {
        const p = rectanglePoint3D(origin, 0, t * lengthM * m);
        const road = nearMain(p.x, p.z, roadHalfWidth + 60 * m);
        if (road.segment >= 0)
          y = Math.max(y, (samples[road.segment].point.y ?? 0) + roadHeight + 0.75 * m);
      }
      y += 0.15 * m;
      stands.push({ ...origin, y, lengthM, rows, rowRiseM, rowDepthM, covered, group });
      standRectangles.push(rectangle);
      context.facilities.push({ x: middle.x, z: middle.z, angle });
      return;
    }
  };
  yield;
  const slots: Array<{ s: number; side: TrackSide3D; score: number; main: boolean }> = [];
  for (let s = 0; s < lap; s += 12) {
    for (const side of sides) {
      const main = within(s, -210, 130, 1) >= 1;
      let score = main ? 4 - Math.abs(along(s, -40)) / 200 : 0;
      for (const corner of corners) {
        const weight = clamp((corner.approach - corner.speed) / 40) + corner.angle * 0.25;
        if (side.side === corner.outside)
          score = Math.max(
            score,
            within(s, corner.start - 45, corner.end + 45, 1) * (1 + weight * 1.6),
          );
        else score = Math.max(score, within(s, corner.end, corner.end + 60, 1) * weight * 0.8);
      }
      if (score > 0.5) slots.push({ s, side, score, main });
    }
  }
  slots.sort((a, b) => b.score - a.score || a.s - b.s);
  context.mappedStands.forEach(({ pieces, covered }, group) => {
    for (const piece of pieces) placeMappedPiece(piece, covered, group);
  });
  yield;
  const mappedCount = stands.length;
  /** Seats cost crowd figures, so mapped stands use up part of the room for invented ones. */
  const seatRowsM = () => stands.reduce((sum, s) => sum + s.rows * s.lengthM, 0);
  const maximumStands = 34;
  // Public roads always block. Service roads only yield when a circuit is short of open ground.
  // Street races build stands over the closed side streets, as Monaco and Baku do.
  for (const counts of [drivable, publicRoad, ...(venue.street ? [arterialRoad] : [])])
    for (const [slot, { s, side, main }] of slots.entries()) {
      if (slot % 40 === 0) yield;
      if (stands.length - mappedCount >= (counts === drivable ? maximumStands : 22)) break;
      // The start straight always has stands, also where its real one bridges the road.
      if (!main && mappedCount && seatRowsM() > SEAT_ROWS_M) continue;
      const covered = main || (Math.imul(Math.round(s), 2654435761) >>> 0) % 5 < 2;
      const sizes: Array<[number, number]> = main
        ? [
            [58, 28],
            [40, 20],
            [26, 13],
          ]
        : [
            [46, 22],
            [32, 15],
            [22, 9],
          ];
      for (const [length, rows] of sizes)
        if (tryStand(s, side, length, rows, covered && rows > 12, counts)) break;
    }
  context.stands.push(...stands);
  rectangles.push(...standRectangles);

  const pointClear = (x: number, z: number, radius: number) =>
    !inCorridor(x, z, radius) &&
    !nearPit(x, z, radius) &&
    !inRectangle(x, z, radius) &&
    !overlapsMappedBuilding(x, z, radius) &&
    !overlapsMappedRoad(x, z, radius, publicRoad);
  context.circuitOccupies = (x, z, radius) =>
    inCorridor(x, z, radius) || nearPit(x, z, radius) || inRectangle(x, z, radius);

  // Marshal huts sit just behind the barrier, about every 260 m and before braking zones.
  for (let s = 90; s < lap - 60; s += 260) {
    for (const [shift, sideIndex] of [0, 25, -25, 50, -50].flatMap((shift) =>
      [0, 1].map((k) => [shift, (Math.floor(s / 260) + k) % 2]),
    )) {
      const side = sides[sideIndex],
        target = wrap(s + shift);
      const index = Math.max(
        0,
        samples.findIndex((sample) => sample.progress >= target),
      );
      if (!side.barrier[index] || onBridge(index) || underBridge(index)) continue;
      const p = offsetTrackFrame3D(samples[index], side.side * (side.outer[index] + 2 * m));
      if (
        [-1.5, 0, 1.5].some((dx) =>
          [-1.5, 0, 1.5].some((dz) => !pointClear(p.x + dx * m, p.z + dz * m, 0.3 * m)),
        ) ||
        onWater(p.x, p.z)
      )
        continue;
      const { tangent } = samples[index];
      const angle = Math.atan2(tangent.x * side.side, tangent.z * side.side);
      context.marshalPosts.push({ x: p.x, y: terrainY(p.x, p.z), z: p.z, angle });
      rectangles.push({ x: p.x, z: p.z, angle, width: 2.6 * m, length: 2.6 * m });
      break;
    }
  }

  // Masts stand behind the barrier; the alternating side keeps the light even.
  context.poleFrames.forEach((frame, order) => {
    const near = nearMain(frame.point.x, frame.point.z, reach);
    frame.fixture = undefined;
    const run = Math.hypot(frame.tangent.x, frame.tangent.z) || 1;
    for (const extra of [1.2, 2.6, 4.5, 7, 10, 14])
      for (const direction of order % 2 ? [-1, 1] : [1, -1]) {
        const side = direction < 0 ? sides[0] : sides[1];
        const base = near.segment >= 0 ? side.outer[near.segment] : pitHalfWidth;
        const p = {
          x: frame.point.x + (frame.tangent.z / run) * direction * (base + extra * m),
          z: frame.point.z - (frame.tangent.x / run) * direction * (base + extra * m),
        };
        if (!pointClear(p.x, p.z, 0.45 * m) || onWater(p.x, p.z)) continue;
        frame.fixture = p;
        rectangles.push({ ...p, angle: 0, width: 0.8 * m, length: 0.8 * m });
        return;
      }
  });
  context.pitBays = pitPlan?.bays ?? computedRow;
  context.garageRow = garageRow;
  context.laneAt = laneAt;
  /** Room for a car's centre on the racing line. Tyres may ride a kerb, but not the verge. */
  const lineRoom = (k: 0 | 1, i: number) => {
    const side = sides[k];
    const paved = Math.max(roadHalfWidth, Math.min(side.kerb[i], side.kerb[i + 1])) / m;
    return Math.min(roadLimitM(side, i, 0, m), roadLimitM(side, i, 1, m), paved) - 1.3;
  };
  const racingLine = createRacingLine3D(
    samples,
    samples.map(({ distance }) => distance),
    (i) => [lineRoom(0, i), lineRoom(1, i)],
    m,
  );
  return {
    venue,
    lap,
    racingLine,
    pitHalfWidth,
    samples,
    /** The recorded pit line; `lane` is the same line moved clear of the main road. */
    pit,
    lane,
    laneAt,
    laneDistance,
    paving,
    row,
    speed,
    braking,
    corners,
    sides,
    garageRow,
    onBridge,
    underBridge,
    nearMain,
    pitDistance,
    onApron,
    clearOfGarages: (x: number, z: number, radius: number) => !inRectangle(x, z, radius),
    locate,
    deckHalfWidth,
    pitVerge,
    inInfill,
    inCorridor,
    pointClear,
    within,
    along,
    wrap,
  };
}
export type ReplayTrackPlan3D = ReplayBuilt3D<typeof planReplayTrackside3D>;
