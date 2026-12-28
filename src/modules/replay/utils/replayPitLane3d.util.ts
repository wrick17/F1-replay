import references from "../data/pitBoxes.json";
import { clamp } from "../services/carTelemetry.service";
import { buildTrack, toReplayPlane } from "../services/trackBuilder.service";
import type { ReplaySessionData } from "../types/openf1.types";
import { roadHalfWidth } from "./replayWorldContext3d.util";
import { PIT_LANE_3D, projectTrackPosition3D, type TrackFrame3D } from "./track3d.util";

export type ReplayPitBay3D = TrackFrame3D & {
  side: 1 | -1;
  spacing: number;
  alongM: number;
  teamName: string;
  color: string;
  measured: boolean;
};
export type ReplayPitPlan3D = {
  speedLimitKmh: 60 | 80;
  side: 1 | -1;
  spacingM: number;
  fastLaneOffsetM: number;
  boxOffsetM: number;
  garageOffsetM: number;
  limitStartM: number;
  limitEndM: number;
  bays: ReplayPitBay3D[];
};

type Reference = {
  anchor?: { x: number; y: number };
  start: number;
  spacing: number;
  stops: Record<string, number>;
};
const rows: Record<string, Reference> = references;
const keys = Object.keys(rows);

// Infer the season's usual order from its recorded rows. At some venues the
// champion's garage is at the exit rather than the entrance.
function usualOrder(year: number, teams: string[]) {
  const ranks = new Map<string, number[]>();
  for (const key of keys) {
    if (!key.startsWith(`${year}:`)) continue;
    const row = rows[key];
    const entries = Object.entries(row.stops);
    const first = row.stops[year >= 2025 ? "McLaren" : "Red Bull Racing"];
    if (first === undefined) continue;
    const reverse = (first - row.start) / row.spacing > teams.length / 2;
    for (const [name, distance] of entries) {
      const list = ranks.get(name) ?? [];
      const rank = (distance - row.start) / row.spacing;
      list.push(reverse ? teams.length - 1 - rank : rank);
      ranks.set(name, list);
    }
  }
  const rank = (name: string) => {
    const list = ranks.get(name);
    return list ? list.sort((a, b) => a - b)[list.length >> 1] : teams.length;
  };
  return teams.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function at(route: TrackFrame3D[], distances: number[], along: number): TrackFrame3D {
  let i = 0;
  while (i + 2 < route.length && distances[i + 1] < along) i++;
  const t = clamp((along - distances[i]) / (distances[i + 1] - distances[i] || 1), 0, 1);
  const mix = (a: number, b: number) => a + (b - a) * t;
  const a = route[i],
    b = route[i + 1];
  return {
    point: {
      x: mix(a.point.x, b.point.x),
      z: mix(a.point.z, b.point.z),
      y: mix(a.point.y ?? 0, b.point.y ?? 0),
    },
    tangent: {
      x: mix(a.tangent.x, b.tangent.x),
      z: mix(a.tangent.z, b.tangent.z),
      y: mix(a.tangent.y ?? 0, b.tangent.y ?? 0),
    },
  };
}

/** Offset magnitude in metres. Multiply by plan.side for the route's signed normal. */
export function pitLaneOffset3D(plan: ReplayPitPlan3D, alongM: number) {
  const t = clamp(Math.min(alongM - plan.limitStartM, plan.limitEndM - alongM) / 35, 0, 1);
  return plan.fastLaneOffsetM * t * t * (3 - 2 * t);
}

export function createReplayPitPlan3D({
  pitRoute,
  trackRoute,
  data,
  metersToWorld: m,
}: {
  pitRoute: TrackFrame3D[];
  trackRoute: TrackFrame3D[];
  data?: ReplaySessionData | null;
  metersToWorld: number;
}): ReplayPitPlan3D | null {
  if (!data || pitRoute.length < 2 || trackRoute.length < 2 || !(m > 0)) return null;
  const teams = new Map(
    data.drivers.filter((d) => d.team_name).map((d) => [d.team_name, `#${d.team_colour}`]),
  );
  if (!teams.size) return null;
  const { year, circuit_key: key } = data.meeting;
  const distances = [0];
  for (let i = 1; i < pitRoute.length; i++) {
    const a = pitRoute[i - 1].point,
      b = pitRoute[i].point;
    distances.push(distances[i - 1] + Math.hypot(a.x - b.x, a.z - b.z) / m);
  }
  const length = distances[distances.length - 1];
  if (length < teams.size * 7) return null;
  const exact = rows[`${year}:${key}`];
  const other = keys
    .filter((k) => k.endsWith(`:${key}`))
    .sort(
      (a, b) => Math.abs(Number(a.split(":")[0]) - year) - Math.abs(Number(b.split(":")[0]) - year),
    )[0];
  const ref = exact ?? rows[other];
  const names = usualOrder(year, Array.from(teams.keys()));
  const spacingM = Math.min(ref?.spacing ?? 24, (length * 0.84) / teams.size);
  const span = (teams.size - 1) * spacingM;
  let start = ref?.start ?? (length - span) / 2;
  // Session-specific pit lines can start tens of metres apart. Project the
  // first race bay into this session; keep team indices in the race frame.
  if (exact?.anchor && data.trackGeometry?.pitLane?.length) {
    const { normalization: n, rotation } = buildTrack(data);
    const point = toReplayPlane(
      {
        x: (exact.anchor.x - n.offset.x) * n.scale,
        y: (exact.anchor.y - n.offset.y) * n.scale,
        z: 0,
      },
      rotation,
    );
    const hit = projectTrackPosition3D({ x: point.x, z: point.y }, pitRoute);
    if (hit && hit.distance < 8 * m) {
      const index = hit.progress * (pitRoute.length - 1);
      const i = Math.min(Math.floor(index), pitRoute.length - 2);
      start = distances[i] + (distances[i + 1] - distances[i]) * (index - i);
    }
  }
  if (!ref) {
    let best = Infinity;
    // Prefer a straight, uninterrupted run when no other season measured this lane.
    for (let i = 0; i <= 32; i++) {
      const candidate = spacingM / 2 + ((length - span - spacingM) * i) / 32;
      const a = at(pitRoute, distances, candidate).point;
      const b = at(pitRoute, distances, candidate + span).point;
      const bend = span - Math.hypot(b.x - a.x, b.z - a.z) / m;
      if (bend < best) {
        start = candidate;
        best = bend;
      }
    }
  }
  start = clamp(start, spacingM / 2, length - spacingM / 2 - span);
  if (ref) {
    const ranking = exact ? names : usualOrder(Number(other.split(":")[0]), Object.keys(ref.stops));
    const trend = ranking.reduce(
      (sum, name, i) =>
        sum +
        ((ref.stops[name] ?? ref.start + span / 2) - ref.start - span / 2) *
          (i - (ranking.length - 1) / 2),
      0,
    );
    if (trend < 0) names.reverse();
  }
  const measured = new Map<number, string>();
  if (exact)
    for (const name of names) {
      const distance = exact.stops[name];
      if (!Number.isFinite(distance)) continue;
      const slot = Math.round((distance - exact.start) / exact.spacing);
      if (
        slot >= 0 &&
        slot < names.length &&
        Math.abs(distance - exact.start - slot * exact.spacing) < exact.spacing * 0.4
      )
        measured.set(slot, name);
    }
  const known = new Set(measured.values());
  const remaining = names.filter((name) => !known.has(name));
  const frames = names.map((_, i) => at(pitRoute, distances, start + i * spacingM));
  let leastDistanceM = Infinity,
    vote = 0;
  for (const frame of frames) {
    const main = projectTrackPosition3D(frame.point, trackRoute);
    if (!main) continue;
    leastDistanceM = Math.min(leastDistanceM, main.distance / m);
    vote += Math.sign(
      (frame.point.x - main.point.x) * frame.tangent.z -
        (frame.point.z - main.point.z) * frame.tangent.x,
    );
  }
  const side = vote < 0 ? -1 : 1;
  const fastLaneOffsetM = Math.max(0, roadHalfWidth / m + 4 - leastDistanceM);
  let next = 0;
  const bays: ReplayPitBay3D[] = frames.map((frame, i) => {
    const teamName = measured.get(i) ?? remaining[next++];
    return {
      ...frame,
      side,
      spacing: spacingM * m,
      alongM: start + i * spacingM,
      teamName,
      color: teams.get(teamName) ?? "#70808d",
      measured: measured.has(i),
    };
  });
  return {
    side,
    speedLimitKmh: key === 22 || (year <= 2024 && (key === 55 || key === 61)) ? 60 : 80,
    spacingM,
    fastLaneOffsetM,
    boxOffsetM: fastLaneOffsetM + PIT_LANE_3D.boxOffsetM,
    garageOffsetM: fastLaneOffsetM + PIT_LANE_3D.garageOffsetM,
    limitStartM: Math.max(0, start - spacingM / 2 - 50),
    limitEndM: Math.min(length, start + span + spacingM / 2 + 50),
    bays,
  };
}
