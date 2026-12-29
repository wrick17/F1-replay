import { TRACK_TIME_GAP_MS } from "../constants/replay.constants";
import { clamp, normalizeBrakePercent } from "../services/carTelemetry.service";
import { computeDriverStates, isRedFlagActive } from "../services/driverState.service";
import { buildTrack, toReplayPlane } from "../services/trackBuilder.service";
import type { CarTelemetryPayload, CarTelemetrySample } from "../types/carTelemetry.types";
import type { ReplaySessionData, ReplayTelemetry } from "../types/openf1.types";
import type { DriverRenderState } from "../types/replay.types";
import type { ReplayCarPose } from "./replayCar3d.util";
import type { ReplayEnvironment } from "./replayEnvironment.util";
import { pitLaneOffset3D, type ReplayPitBay3D, type ReplayPitPlan3D } from "./replayPitLane3d.util";
import type { RacingLine3D } from "./replayRacingLine3d.util";
import { type ReplayTrackPlan3D, roadLimitM } from "./replayTrackPlan3d.util";
import { roadHalfWidth, roadHeight, roadScale } from "./replayWorldContext3d.util";
import { getCurrentStint, isPlaceholder } from "./telemetry.util";
import {
  cornerKerbSections3D,
  PIT_LANE_3D,
  pitGarageSlotM,
  type TrackFrame3D,
} from "./track3d.util";

type Position = { x: number; y: number; z: number };

export type ReplayCarMotionInput3D = {
  driverStates: Record<number, DriverRenderState>;
  environment: Pick<ReplayEnvironment, "timeMs" | "rainfall">;
  telemetry?: CarTelemetryPayload | null;
  data?: ReplaySessionData | null;
  cameraPosition?: Position;
  reducedMotion?: boolean;
  wetness?: number;
  overviewScale?: number;
};

export type ReplayCarPose3D = ReplayCarPose & {
  position: Position;
  yaw: number;
  slopePitch: number;
  bankRoll: number;
  gear?: number;
  settling: boolean;
  scale: number;
  pit?: PitState;
};

type Routes = {
  pitPlan?: ReplayPitPlan3D | null;
  trackRoute: TrackFrame3D[];
  pitRoute: TrackFrame3D[];
  metersToWorld: number;
};

const degree = Math.PI / 180;
const wheelbase = 3.6;
const halfLength = 2.8;
const blockSize = 12;
const finite = (n: number | undefined, fallback = 0) =>
  n !== undefined && Number.isFinite(n) ? n : fallback;
const unit = (v: number) => clamp(v, 0, 1);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const angle = (difference: number) => Math.atan2(Math.sin(difference), Math.cos(difference));

function prepareRoute(frames: TrackFrame3D[], closed: boolean, scale: number) {
  const count = Math.max(0, frames.length - 1);
  const distances = new Float64Array(count + 1);
  const curvature = new Float64Array(count + 1);
  const blocks = [];
  for (let start = 0; start < count; start += blockSize) {
    const end = Math.min(count, start + blockSize);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = start; i <= end; i++) {
      const p = frames[i].point;
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
      if (i > start) {
        const a = frames[i - 1].point;
        distances[i] = distances[i - 1] + Math.hypot(p.x - a.x, p.z - a.z) / scale;
      }
    }
    blocks.push({ start, end, minX, maxX, minZ, maxZ });
  }
  const length = distances[count];
  // Average tangent change over several metres to suppress isolated GPS bends.
  const radius = Math.max(1, Math.min(Math.floor(count / 4), Math.round((6 * count) / length)));
  for (let i = 0; i <= count && count > 1; i++) {
    const before = closed ? (i - radius + count) % count : Math.max(0, i - radius);
    const after = closed ? (i + radius) % count : Math.min(count, i + radius);
    const a = frames[before].tangent;
    const b = frames[after].tangent;
    const span = distances[after] - distances[before] + (after < before ? length : 0);
    const turn = Math.atan2(b.x * a.z - b.z * a.x, a.x * b.x + a.z * b.z);
    curvature[i] = span > 0 ? finite(turn / span) : 0;
  }
  const kerbs = closed ? cornerKerbSections3D(frames) : [];
  return { frames, closed, count, blocks, distances, length, curvature, kerbs };
}

type Route = ReturnType<typeof prepareRoute>;
const projection = () => ({
  index: 0,
  fraction: 0,
  distance: Infinity,
  along: 0,
  x: 0,
  z: 0,
  yaw: 0,
  curvature: 0,
});
type Projection = ReturnType<typeof projection>;

// Same score as projectTrackPosition3D. Visit the last block first, then reject only
// blocks whose closest point cannot beat it, even at crossovers and after seeks.
function project(
  route: Route,
  out: Projection,
  x: number,
  z: number,
  dx = 0,
  dz = 0,
  previous?: number,
  useContinuity = true,
) {
  const { frames, blocks, count, distances, curvature } = route;
  const first =
    previous === undefined
      ? 0
      : Math.min(blocks.length - 1, Math.floor((previous * count) / blockSize));
  const headingLength = Math.hypot(dx, dz);
  let best = Infinity;
  let index = -1;
  let fraction = 0;
  let nearest = Infinity;
  for (let n = 0; n < blocks.length; n++) {
    const block = blocks[(first + n) % blocks.length];
    const bx = Math.max(0, block.minX - x, x - block.maxX);
    const bz = Math.max(0, block.minZ - z, z - block.maxZ);
    if (bx * bx + bz * bz > best) continue;
    for (let i = block.start; i < block.end; i++) {
      const a = frames[i].point;
      const b = frames[i + 1].point;
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const squared = vx * vx + vz * vz;
      if (!(squared > 0)) continue;
      const t = unit(((x - a.x) * vx + (z - a.z) * vz) / squared);
      const distance = (a.x + t * vx - x) ** 2 + (a.z + t * vz - z) ** 2;
      if (distance > best) continue;
      const alignment = headingLength
        ? (vx * dx + vz * dz) / (Math.sqrt(squared) * headingLength)
        : 1;
      const delta =
        !useContinuity || previous === undefined ? 0 : Math.abs((i + t) / count - previous);
      const continuity = Math.min(delta, 1 - delta, 0.05) / 0.05;
      const score = distance + ((1 - alignment) ** 2 + continuity ** 2) * 0.00001;
      if (score < best || (score === best && i < index)) {
        index = i;
        best = score;
        fraction = t;
        nearest = distance;
      }
    }
  }
  out.distance = Math.sqrt(nearest);
  if (index < 0) return;
  const a = frames[index];
  const b = frames[index + 1];
  out.index = index;
  out.fraction = fraction;
  out.along = lerp(distances[index], distances[index + 1], fraction);
  out.x = lerp(a.point.x, b.point.x, fraction);
  out.z = lerp(a.point.z, b.point.z, fraction);
  out.yaw = finite(
    Math.atan2(lerp(a.tangent.x, b.tangent.x, fraction), lerp(a.tangent.z, b.tangent.z, fraction)),
  );
  out.curvature = lerp(curvature[index], curvature[index + 1], fraction);
}

function newCar(id: number, route: Route) {
  const pose: ReplayCarPose3D = {
    position: { x: 0, y: 0, z: 0 },
    yaw: 0,
    slopePitch: 0,
    bankRoll: 0,
    distance: 0,
    steer: 0,
    speed: 0,
    throttle: 0,
    braking: 0,
    wetness: 0,
    cameraDistance: 0,
    roll: 0,
    pitch: 0,
    heave: 0,
    settling: false,
    scale: 1,
  };
  return {
    id,
    pose,
    route,
    main: projection(),
    pit: projection(),
    progress: undefined as number | undefined,
    rawX: 0,
    rawZ: 0,
    surface: 0,
    segment: 0,
    nx: 1,
    nz: 0,
    fx: 0,
    fz: 1,
    offset: 0,
    left: 0,
    right: 0,
    baseOffset: 0,
    line: { weight: 0, offset: 0, yaw: 0 },
    park: undefined as ParkedNow | undefined,
    racing: false,
    shift: 0,
    advance: 0,
    turn: 0,
    slotM: 0,
    timing: { alongM: 0, sinceArrivalMs: 0, untilDepartureMs: 0 },
    placeholder: false,
    parking: undefined as { x: number; z: number; yaw: number } | undefined,

    solved: Array.from({ length: 2 }, () => ({
      time: -1,
      x: 0,
      z: 0,
      yaw: 0,
      along: 0,
      shift: 0,
      closed: false,
      placeholder: false,
    })),
    onKerb: false,
    pitState: undefined as PitState | undefined,
    stops: [] as Stop[],
    joins: [] as PitJoin[],
    fixes: [] as PositionFix[],

    keys: Array.from({ length: 12 }, () => ({
      timestampMs: 0,
      along: 0,
      offset: 0,
      yaw: 0,
      closed: false,
      placeholder: false,
    })),
    locations: undefined as ReplayTelemetry["locations"] | undefined,

    locked: false,
    acceleration: 0,
    frame: 0,
    crossings: [] as { timestampMs: number; winding: number }[],
  };
}
type Car = ReturnType<typeof newCar>;

// Legacy sessions can lack lap timing. Keep only observed start-line crossings
// so scrubbing back through an already seen lap restores its wheel phase.
function wheelDistance(
  car: Car,
  along: number,
  length: number,
  time: number,
  lap: ReplayTelemetry["laps"][number] | undefined,
  snap: boolean,
) {
  if (lap) {
    const fraction =
      lap.lap_duration > 0 ? unit((time - lap.timestampMs) / (lap.lap_duration * 1000)) : 0;
    return along + Math.round(lap.lap_number - 1 + fraction - along / length) * length;
  }
  const { crossings } = car;
  const index =
    crossings.length && crossings[0].timestampMs <= time ? sampleIndex(crossings, time) : -1;
  const winding = crossings[index]?.winding ?? 0;
  if (snap) return along + winding * length;
  const nearest = Math.round((car.pose.distance - along) / length);
  if (nearest !== winding) {
    crossings.splice(index + 1, crossings.length, { timestampMs: time, winding: nearest });
  }
  return along + nearest * length;
}

// The ribbon's cross sections are horizontal, perpendicular to the sampled tangent.
// Walk only to the adjacent cross section under this tyre, never onto another deck.
function tyreHeight(
  car: Car,
  along: number,
  across: number,
  plan: ReplayTrackPlan3D | undefined,
  scale: number,
) {
  const { closed, count } = car.route;
  const frames = !closed && plan?.lane.length ? plan.lane : car.route.frames;
  const x = car.pose.position.x + along * car.fx + across * car.fz;
  const z = car.pose.position.z + along * car.fz - across * car.fx;
  let i = car.segment;
  for (let step = 0; step < Math.min(count, 16); step++) {
    const a = frames[i];
    const b = frames[i + 1];
    const before = (x - a.point.x) * a.tangent.x + (z - a.point.z) * a.tangent.z;
    const after = (x - b.point.x) * b.tangent.x + (z - b.point.z) * b.tangent.z;
    if (before < 0 && (closed || i > 0)) i = (i + count - 1) % count;
    else if (after > 0 && (closed || i + 1 < count)) i = (i + 1) % count;
    else {
      const t = unit(finite(before / (before - after)));
      const y = lerp(finite(a.point.y), finite(b.point.y), t);
      if (!closed) {
        // Pit asphalt is cut away at the main road. At an oblique merge the
        // axles can already be on different surfaces, each with its own slope.
        if (plan && car.main.distance < roadHalfWidth + 5 * scale) {
          const near = plan.nearMain(x, z, roadHalfWidth);
          if (near.segment >= 0) {
            const road = lerp(
              finite(plan.samples[near.segment].point.y),
              finite(plan.samples[near.segment + 1].point.y),
              near.fraction,
            );
            if (Math.abs(road - y) < 1.5 * scale) return road;
          }
        }
        return y - 0.012 * scale;
      }
      if (!plan) return y;
      const side =
        (x - lerp(a.point.x, b.point.x, t)) * lerp(a.tangent.z, b.tangent.z, t) -
        (z - lerp(a.point.z, b.point.z, t)) * lerp(a.tangent.x, b.tangent.x, t);
      const kerb = plan.sides[side < 0 ? 0 : 1].kerb;
      const width = lerp(kerb[i], kerb[i + 1], t) - roadHalfWidth;
      const over = Math.abs(side) - roadHalfWidth;
      if (over <= 0 || over >= width) return y;
      car.onKerb = true;
      return y + kerbRise3D(over, width);
    }
  }
  return car.surface;
}

// Same six cross-section intervals as the track kerb mesh.
const kerbProfile = Array.from({ length: 7 }, (_, i) => {
  const x = i / 6;
  return x < 0.3 ? x * 0.1 : x < 0.85 ? 0.03 + (x - 0.3) * 0.036 : (1 - x) * 0.33;
});
/** Height of a kerb of this width at a distance from its inner edge. */
export const kerbRise3D = (over: number, width: number) => {
  const column = (6 * over) / width;
  const k = Math.floor(column);
  return (width * lerp(kerbProfile[k], kerbProfile[k + 1], column - k)) / 1.5;
};

/** Sets a car's height, pitch and lean from the ground under each tyre. */
export function settleOnWheels3D(
  pose: ReplayCarPose3D,
  scale: number,
  heightAt: (along: number, across: number) => number,
) {
  // Match the asymmetric WHEELS pivots in replayCar3d.
  const front = 1.44 * scale;
  const rear = 2.045 * scale;
  const frontOffset = 0.82 * scale;
  const rearOffset = 0.755 * scale;
  const fl = heightAt(front, -frontOffset);
  const fr = heightAt(front, frontOffset);
  const rl = heightAt(-rear, -rearOffset);
  const rr = heightAt(-rear, rearOffset);
  const frontHeight = (fl + fr) / 2;
  const rearHeight = (rl + rr) / 2;
  pose.position.y = lerp(rearHeight, frontHeight, rear / (front + rear));
  pose.slopePitch = -Math.atan2(frontHeight - rearHeight, front + rear);
  pose.bankRoll = Math.atan2(fr + rr - fl - rl, 2 * (frontOffset + rearOffset));
}
function placeOnRoad(car: Car, scale: number, plan: ReplayTrackPlan3D | undefined) {
  car.onKerb = false;
  const metre = scale / car.pose.scale;
  settleOnWheels3D(car.pose, scale, (along, across) => tyreHeight(car, along, across, plan, metre));
  car.pose.position.y += roadHeight;
}

function sampleIndex(samples: { timestampMs: number }[], time: number) {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].timestampMs <= time) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

function gpsSpeed(locations: ReplayTelemetry["locations"], i: number, metersPerUnit: number) {
  const a = locations[i];
  const b = locations[i + 1];
  if (!a || !b || isPlaceholder(a) || isPlaceholder(b)) return undefined;
  const dt = b.timestampMs - a.timestampMs;
  if (dt <= 0 || dt > TRACK_TIME_GAP_MS) return undefined;
  return (Math.hypot(b.x - a.x, b.y - a.y) * metersPerUnit * 1000) / dt;
}

function controls(
  car: Car,
  state: DriverRenderState,
  time: number,
  dt: number,
  delta: number,
  samples: CarTelemetrySample[] | undefined,
  driver: ReplayTelemetry | undefined,
  metersPerUnit: number,
) {
  const { pose } = car;
  const locations = driver?.locations;
  let speed = dt > 0 ? delta / dt : pose.speed;
  let acceleration = dt > 0 ? (speed - pose.speed) / dt : car.acceleration;
  if (locations?.length && metersPerUnit && state.locationStatus === "live") {
    speed = 0;
    acceleration = 0;
    const i = sampleIndex(locations, time);
    const current = gpsSpeed(locations, i, metersPerUnit);
    const previous = gpsSpeed(locations, i - 1, metersPerUnit) ?? current;
    const next = gpsSpeed(locations, i + 1, metersPerUnit) ?? current;
    if (current !== undefined && previous !== undefined && next !== undefined) {
      const t = unit(
        (time - locations[i].timestampMs) /
          (locations[i + 1].timestampMs - locations[i].timestampMs),
      );
      speed = lerp((previous + current) / 2, (current + next) / 2, t);
      acceleration =
        ((next - previous) * 500) / (locations[i + 1].timestampMs - locations[i].timestampMs);
    }
  }
  if (state.locationStatus === "estimated" && driver?.laps.length) {
    const lap = driver.laps[sampleIndex(driver.laps, time)];
    speed = lap.lap_duration > 0 ? car.route.length / lap.lap_duration : 0;
    acceleration = 0;
  }
  const i = samples?.length ? sampleIndex(samples, time) : -1;
  const a = samples?.[i];
  const b = samples?.[i + 1] ?? a;
  const gap = a && b ? b.timestampMs - a.timestampMs : 0;
  const t = a && gap > 0 && gap <= TRACK_TIME_GAP_MS ? unit((time - a.timestampMs) / gap) : 0;
  const valid = a && b && Math.abs(a.timestampMs - time) <= TRACK_TIME_GAP_MS;
  const stale = state.locationStatus === "stale";
  if (valid) speed = finite(lerp(a.speed, b.speed, t) / 3.6, speed);
  pose.speed = stale ? 0 : clamp(finite(speed), 0, 115);
  car.acceleration = clamp(finite(acceleration), -55, 20);
  const throttle = unit(car.acceleration / 12);
  const braking = unit(-car.acceleration / 35);
  pose.throttle = stale
    ? 0
    : valid
      ? unit(finite(lerp(a.throttle, b.throttle, t) / 100, throttle))
      : throttle;
  pose.braking = stale
    ? 0
    : valid && Number.isFinite(a.brake) && Number.isFinite(b.brake)
      ? lerp(normalizeBrakePercent(a.brake), normalizeBrakePercent(b.brake), t) / 100
      : braking;
  pose.gear = valid ? finite(t < 0.5 ? a.gear : b.gear) : undefined;
}

function smooth(t: number) {
  const w = unit(t);
  return w * w * (3 - 2 * w);
}

function sampleRoute(route: Route, out: Projection, metres: number) {
  const s = route.closed
    ? ((metres % route.length) + route.length) % route.length
    : clamp(metres, 0, route.length);
  let i = 0,
    hi = route.count;
  while (hi - i > 1) {
    const mid = (i + hi) >>> 1;
    if (route.distances[mid] <= s) i = mid;
    else hi = mid;
  }
  const t = unit((s - route.distances[i]) / (route.distances[i + 1] - route.distances[i] || 1));
  const a = route.frames[i],
    b = route.frames[i + 1];
  out.index = i;
  out.fraction = t;
  out.along = s;
  out.x = lerp(a.point.x, b.point.x, t);
  out.z = lerp(a.point.z, b.point.z, t);
  out.yaw = Math.atan2(lerp(a.tangent.x, b.tangent.x, t), lerp(a.tangent.z, b.tangent.z, t));
  out.curvature = lerp(route.curvature[i], route.curvature[i + 1], t);
}

type Stop = { timestampMs: number; end: number; along: number; placeholder: boolean };
export type ReplayPitStop3D = { alongM: number; sinceArrivalMs: number; untilDepartureMs: number };
type PitState = {
  stop?: ReplayPitStop3D;
  bay: ReplayPitBay3D;
  state: "lane" | "box" | "garage";
  stoppedMs: number;
  remainingMs: number;
};

// Derive the same arrival and departure on a seek as on playback. Keep only
// stationary runs, never a second copy of the location window.
function stopsFor(
  locations: ReplayTelemetry["locations"],
  route: Route,
  transform: ReturnType<typeof buildTrack>,
  scale: number,
  bay: ReplayPitBay3D,
) {
  const { normalization: n, rotation } = transform;
  const stops: Stop[] = [];
  const hit = projection();
  for (let i = 0; i < locations.length - 1; i++) {
    const a = locations[i];
    let j = i;
    while (
      j + 1 < locations.length &&
      Math.hypot(locations[j + 1].x - a.x, locations[j + 1].y - a.y) * n.scale < 1.1 * scale
    )
      j++;
    const end = locations[j].timestampMs;
    if (end - a.timestampMs < 550) continue;
    i = j;
    const placeholder = isPlaceholder(a);
    const p = toReplayPlane(
      { x: (a.x - n.offset.x) * n.scale, y: (a.y - n.offset.y) * n.scale, z: 0 },
      rotation,
    );
    project(route, hit, p.x, p.y);
    if (!placeholder && hit.distance > 4 * scale) continue;
    const along = placeholder ? bay.alongM : hit.along;
    const last = stops.at(-1);
    if (
      last &&
      last.placeholder === placeholder &&
      a.timestampMs - last.end < 1200 &&
      Math.abs(along - last.along) < 2.5
    )
      last.end = end;
    else stops.push({ timestampMs: a.timestampMs, end, along, placeholder });
  }
  const last = stops.at(-1);
  // The last stationary sample of a window is a hold, not a recorded departure.
  if (last && locations.at(-1)?.timestampMs === last.end) last.end = Number.MAX_SAFE_INTEGER;
  return stops;
}

// Reject excursions that require a car to teleport, then return to its
// original trajectory. Interpolate only the display, between measured times.
type PositionFix = { timestampMs: number; end: number; from: number; to: number };
function positionFixes(
  locations: ReplayTelemetry["locations"],
  track: Route,
  transform: ReturnType<typeof buildTrack>,
  scale: number,
) {
  const fixes: PositionFix[] = [];
  const { normalization: n, rotation } = transform;
  const m = n.scale / scale;
  const a = projection(),
    b = projection();
  function locate(i: number, hit: Projection) {
    const sample = locations[i];
    const p = toReplayPlane(
      { x: (sample.x - n.offset.x) * n.scale, y: (sample.y - n.offset.y) * n.scale, z: 0 },
      rotation,
    );
    project(track, hit, p.x, p.y);
  }
  for (let i = 1; i < locations.length; i++) {
    const before = locations[i - 1],
      bad = locations[i];
    const distance = Math.hypot(bad.x - before.x, bad.y - before.y) * m;
    if (distance < Math.max(8, 0.135 * (bad.timestampMs - before.timestampMs))) continue;
    locate(i - 1, a);
    if (a.distance > scale * 4) continue;
    for (let j = i + 1; j < locations.length; j++) {
      const after = locations[j],
        dt = (after.timestampMs - before.timestampMs) / 1000;
      if (dt > 4 || after.timestampMs - locations[j - 1].timestampMs > TRACK_TIME_GAP_MS) break;
      locate(j, b);
      if (b.distance > 4 * scale) continue;
      const along = (b.along - a.along + track.length) % track.length;
      if (along > dt * 108) continue;
      fixes.push({
        timestampMs: before.timestampMs,
        end: after.timestampMs,
        from: a.along,
        to: a.along + along,
      });
      i = j;
      break;
    }
  }
  return fixes;
}

// At a fork the feed sometimes cuts across the infield and even doubles back.
// Resolve the short ambiguous interval between a measured point on the track
// and a confirmed point in the lane, using their original replay timestamps.
type PitJoin = {
  timestampMs: number;
  end: number;
  from: number;
  to: number;
  x: number;
  z: number;
  yaw: number;
};
function pitJoins(
  locations: ReplayTelemetry["locations"],
  pit: Route,
  track: Route,
  transform: ReturnType<typeof buildTrack>,
  scale: number,
) {
  const joins: PitJoin[] = [];
  const { normalization: n, rotation } = transform;
  const cos = Math.cos(rotation * degree) * n.scale,
    sin = Math.sin(rotation * degree) * n.scale;
  const mark = projection(),
    lane = projection(),
    main = projection();
  for (const direction of [1, -1]) {
    const start = direction === 1 ? 0 : pit.length;
    const tip = pit.frames[direction === 1 ? 0 : pit.count].point;
    sampleRoute(pit, mark, start + direction * Math.min(90, pit.length / 4));
    let previous = -Infinity;
    for (let i = 0; i < locations.length; i++) {
      const a = locations[i];
      if (a.timestampMs - previous < 5000) continue;
      const u = a.x - n.offset.x,
        v = a.y - n.offset.y;
      const x = u * cos - v * sin,
        z = -(u * sin + v * cos);
      if ((x - mark.x) ** 2 + (z - mark.z) ** 2 > (24 * scale) ** 2) continue;
      project(pit, lane, x, z);
      if (lane.distance > 2 * scale || Math.abs(lane.along - start) < 35) continue;
      project(track, main, x, z);
      if (main.distance < lane.distance + 0.001) continue;
      let nearest = (14 * scale) ** 2,
        join: PitJoin | undefined;
      for (let j = i - direction; j >= 0 && j < locations.length; j -= direction) {
        const b = locations[j];
        if (Math.abs(a.timestampMs - b.timestampMs) > 6600) break;
        const dx = b.x - n.offset.x,
          dz = b.y - n.offset.y;
        const px = dx * cos - dz * sin,
          pz = -(dx * sin + dz * cos);
        const d = (px - tip.x) ** 2 + (pz - tip.z) ** 2;
        if (d >= nearest) continue;
        project(track, main, px, pz);
        // Some lanes end this far from the centre of the road.
        if (main.distance > 5 * scale) continue;
        nearest = d;
        join = {
          timestampMs: Math.min(a.timestampMs, b.timestampMs),
          end: Math.max(a.timestampMs, b.timestampMs),
          from: direction === 1 ? start : lane.along,
          to: direction === 1 ? lane.along : start,
          x: px,
          z: pz,
          yaw: main.yaw,
        };
      }
      if (join && join.end - join.timestampMs > 450) {
        joins.push(join);
        previous = a.timestampMs;
      }
    }
  }
  return joins.sort((a, b) => a.timestampMs - b.timestampMs);
}

/** A stop out on the circuit, and the place at the side of the road it is shown at. */
type Park = { timestampMs: number; end: number; offsetM: number };
type ParkedNow = { weight: number; perSecond: number; offsetM: number };
const parkMs = 6000;
const parkAt = (parks: Park[] | undefined, time: number): ParkedNow | undefined => {
  for (const { timestampMs, end, offsetM } of parks ?? []) {
    if (time <= timestampMs - parkMs || time >= end + parkMs) continue;
    const t = unit(1 - Math.max(timestampMs - time, time - end) / parkMs);
    const way = time < timestampMs ? 1 : -1;
    return { weight: smooth(t), perSecond: (way * 6 * t * (1 - t) * 1000) / parkMs, offsetM };
  }
};

/**
 * The feed leaves a car that breaks down or spins in the middle of the road. Its driver would pull
 * over, so give each stop the side away from the racing line. A field that lines up on the grid,
 * or behind the winner after the flag, stays where it is.
 */
function findParks(
  data: ReplaySessionData,
  track: Route,
  pit: Route,
  plan: ReplayTrackPlan3D,
  transform: ReturnType<typeof buildTrack>,
  scale: number,
  chequeredMs: number,
) {
  const { normalization: n, rotation } = transform;
  const hit = projection(),
    lane = projection();
  const raceStartMs =
    data.session?.session_type === "Race"
      ? Math.min(
          ...Object.values(data.telemetryByDriver).map(
            ({ laps }) => laps[0]?.timestampMs ?? Infinity,
          ),
        )
      : -Infinity;
  const stops: (Park & { id: number; from: number; to: number })[] = [];
  for (const { driver_number: id } of data.drivers) {
    const locations = data.telemetryByDriver[id]?.locations ?? [];
    for (let i = 0, j = 0; i < locations.length; i = j + 1) {
      const a = locations[i];
      j = i;
      if (isPlaceholder(a)) continue;
      while (
        j + 1 < locations.length &&
        !isPlaceholder(locations[j + 1]) &&
        Math.hypot(locations[j + 1].x - a.x, locations[j + 1].y - a.y) * n.scale < 3 * scale
      )
        j++;
      const next = locations[j + 1];
      const to = locations[j].timestampMs;
      // The feed can end, or turn to zeros, soon after a car has stopped for good.
      const lost = !!next && isPlaceholder(next) && j > i;
      if (to - a.timestampMs < (lost ? 1000 : 5000) || a.timestampMs >= chequeredMs) {
        // The next stop can begin within this run.
        j = i;
        continue;
      }
      const p = toReplayPlane(
        { x: (a.x - n.offset.x) * n.scale, y: (a.y - n.offset.y) * n.scale, z: 0 },
        rotation,
      );
      project(track, hit, p.x, p.y);
      if (hit.distance > feedErrorM(scale) * scale) continue;
      if (pit.count) {
        project(pit, lane, p.x, p.y);
        if (lane.distance < hit.distance) continue;
      }
      const end = next && !lost ? to : Number.MAX_SAFE_INTEGER;
      const last = stops.at(-1);
      if (last?.id === id && a.timestampMs - last.to < 2 * parkMs) {
        last.to = to;
        last.end = end;
        continue;
      }
      const line = plan.racingLine.offsetAt(hit.along);
      const [left, right] = plan.sides.map((side) =>
        Math.max(0, roadLimitM(side, hit.index, hit.fraction, scale) - 1),
      );
      stops.push({
        id,
        from: a.timestampMs,
        to,
        // A stop that is older than what is loaded has no known beginning.
        timestampMs: i ? a.timestampMs : -Number.MAX_SAFE_INTEGER,
        end,
        offsetM: line + left > right - line ? -left : right,
      });
    }
  }
  const parks = new Map<number, Park[]>();
  for (const stop of stops) {
    const others = stops.filter(
      ({ id, from, to }) =>
        id !== stop.id &&
        from < stop.to - 1000 &&
        to > stop.to - 1000 &&
        (stop.from < raceStartMs || Math.abs(from - stop.from) < 90_000),
    );
    const forGood = stop.end > stop.to && stop.to - stop.from > 180_000;
    if (others.length >= 3 && !forGood) continue;
    const own = parks.get(stop.id);
    if (own) own.push(stop);
    else parks.set(stop.id, [stop]);
  }
  return parks;
}

function nearbyStop(stops: Stop[], time: number) {
  if (!stops.length) return;
  const i = sampleIndex(stops, time);
  const stop = stops[i];
  if (time <= stop.end + 6000 && time >= stop.timestampMs - 6000) return stop;
  const next = stops[i + 1];
  if (next && time >= next.timestampMs - 6000) return next;
}

// A cubic turn, with zero lateral velocity at the lane and box. Its first
// derivative points the nose along the path and the second steers the wheels.
function pitMotion(
  car: Car,
  plan: ReplayPitPlan3D,
  stop: Stop | undefined,
  time: number,
  staleMs: number,
  scale: number,
  finished: boolean,
  fork?: PitJoin,
) {
  const pit = car.pitState;
  if (!pit) return;
  const { bay } = pit;
  const { pose, route } = car;
  const hit = car.pit;
  const arrival = stop?.timestampMs ?? time;
  const departure = stop?.end ?? time;
  const long = !!stop && (stop.placeholder || departure - arrival >= 60000);
  const wait = long ? Math.min(time - arrival, departure - time) : staleMs;
  const target = stop?.along ?? hit.along;
  const inRow = Math.abs(target - bay.alongM) < Math.max(12, plan.spacingM / 2);
  const stopped = !!stop && time >= arrival && time <= departure;
  const distance = hit.along - target;
  const turn = stop && inRow && !finished ? smooth(1 - Math.abs(distance) / 26) : 0;
  // Remove sub-metre GPS chatter at the stop without changing the arrival or release.
  const standing = stop ? smooth(1 - Math.max(0, arrival - time, time - departure) / 500) : 0;
  // A long hold away from this team's bay is a queue or a red flag.
  // Only the measured lane station can tell us which door the car is beside.
  const garage = car.placeholder ? 1 : inRow ? smooth((wait - 2000) / 9000) : 0;
  const slot = bay.alongM + car.slotM;
  const toBox = inRow ? Math.max(turn, smooth((wait - 41000) / 6000)) : 0;
  const boxDistance = target < bay.alongM - 5 && !long ? 3.65 : PIT_LANE_3D.boxOffsetM;
  const drive = inRow ? lerp(hit.along, target, standing) : hit.along;
  // Line up with the assigned door and turn nose out before crossing its threshold.
  const station = lerp(drive, slot, smooth(garage * 3));
  if (station !== hit.along) sampleRoute(route, hit, station);
  const garageCentre = car.parking ? PIT_LANE_3D.garageOffsetM : 7.5;
  const backing = smooth((garage - 0.32) / 0.68);
  const offset = pitLaneOffset3D(plan, station) + lerp(toBox * boxDistance, garageCentre, backing);
  const ramp = unit(Math.min(station - plan.limitStartM, plan.limitEndM - station) / 35);
  const slope =
    ((station < (plan.limitStartM + plan.limitEndM) / 2 ? 1 : -1) *
      6 *
      ramp *
      (1 - ramp) *
      plan.fastLaneOffsetM) /
    35;
  const u = unit(Math.abs(distance) / 26);
  const tangent = turn ? (-Math.sign(distance) * 6 * u * (1 - u) * boxDistance) / 26 : 0;
  const bend = turn ? ((12 * u - 6) * boxDistance) / (26 * 26 * (1 + tangent * tangent) ** 1.5) : 0;
  const join =
    fork || garage > 0 || stopped || hit.distance > 3 * scale
      ? 1
      : smooth(Math.min(station, route.length - station) / 18) *
        smooth((car.main.distance - car.pit.distance - 0.001) / (2 * scale));
  const side = plan.side;

  const laneYaw = hit.yaw + side * Math.atan(tangent + slope);
  const yaw = laneYaw - ((side * Math.PI) / 2) * smooth(garage * 2.5);
  pose.yaw += angle(yaw - pose.yaw) * join;
  pose.position.x = lerp(car.rawX, hit.x + side * offset * scale * Math.cos(hit.yaw), join);
  pose.position.z = lerp(car.rawZ, hit.z - side * offset * scale * Math.sin(hit.yaw), join);
  if (fork) {
    const blend = smooth(Math.min(station, route.length - station) / 5);
    pose.position.x = lerp(fork.x, pose.position.x, blend);
    pose.position.z = lerp(fork.z, pose.position.z, blend);
    // The last metres of a lane can hook into the road. The nose does not follow them.
    pose.yaw =
      fork.yaw +
      angle(pose.yaw - fork.yaw) * smooth(Math.min(station, route.length - station) / 20);
  }
  if (car.parking && backing > 0) {
    pose.position.x = lerp(pose.position.x, car.parking.x, backing);
    pose.position.z = lerp(pose.position.z, car.parking.z, backing);
    pose.yaw += angle(car.parking.yaw - pose.yaw) * backing;
  }
  car.turn = side * bend * join;
  car.segment = hit.index;
  // Cars pass through the working strip on their way to a garage after the flag.
  // Neither that manoeuvre nor a queue is a service visit for the pit crew.
  pit.state = garage > 0 ? "garage" : !finished && toBox > 0.7 ? "box" : "lane";
  pit.stoppedMs = finished ? 0 : stopped ? time - arrival : staleMs;
  pit.remainingMs = stopped && !finished ? departure - time : 0;
  pose.pit = pit;
  car.locked = garage > 0 || (stopped && inRow);
  if (stop && !finished) {
    car.timing.alongM = stopped ? station : stop.along;
    car.timing.sinceArrivalMs = time - stop.timestampMs;
    car.timing.untilDepartureMs = stop.end - time;
    pit.stop = car.timing;
  } else pit.stop = undefined;
  if (car.locked || stopped || staleMs) {
    pose.speed = 0;
    pose.throttle = 0;
    pose.braking = 0;
  }
  if (turn > 0 && !stopped) {
    const approach = unit((arrival - time) / 1500);
    const release = unit((time - departure) / 1500);
    pose.braking = Math.max(pose.braking, 4 * approach * (1 - approach));
    pose.throttle = Math.max(pose.throttle, 4 * release * (1 - release));
  }
}

/** The road beside a car's whole length, which can reach a wall at a taper before its centre. */
const roadEdgeM = (
  side: ReplayTrackPlan3D["sides"][number],
  i: number,
  count: number,
  scale: number,
) =>
  Math.min(
    roadHalfWidth / scale - 0.15,
    roadLimitM(side, (i + count - 1) % count, 0, scale),
    roadLimitM(side, (i + 1) % count, 1, scale),
  );

function footprint(
  car: Car,
  scale: number,
  trackPlan: ReplayTrackPlan3D | undefined,
  pitPlan: ReplayPitPlan3D | null,
  sizeOnly: boolean,
) {
  const { pose, route, segment: i } = car;
  const hit = route.closed ? car.main : car.pit;
  // At the fork the front axle still points along the track. Avoid pushing it
  // sideways across the junction to fit the width of a lane not yet entered.
  const fork = route.closed ? 1 : smooth(Math.min(hit.along, route.length - hit.along) / 10);
  const normalYaw = fork === 1 ? hit.yaw : pose.yaw + angle(hit.yaw - pose.yaw) * fork;
  car.nx = Math.cos(normalYaw);
  car.nz = -Math.sin(normalYaw);
  car.fx = Math.sin(pose.yaw);
  car.fz = Math.cos(pose.yaw);
  car.offset = ((pose.position.x - hit.x) * car.nx + (pose.position.z - hit.z) * car.nz) / scale;
  const relative = pose.yaw - normalYaw;
  const extent =
    (Math.abs(Math.cos(relative)) + halfLength * Math.abs(Math.sin(relative))) * pose.scale;
  if (!route.closed) {
    const fast = pitPlan ? pitLaneOffset3D(pitPlan, hit.along) : 0;
    const working = pitPlan && hit.along >= pitPlan.limitStartM && hit.along <= pitPlan.limitEndM;
    const far = working
      ? pose.pit?.state === "garage"
        ? PIT_LANE_3D.garageBackM
        : PIT_LANE_3D.garageDoorM
      : PIT_LANE_3D.halfWidthM;
    const side = pitPlan?.side ?? 1;
    const outer = working ? 1.9 : PIT_LANE_3D.halfWidthM - 0.45;
    const room = trackPlan
      ? lerp(
          trackPlan.paving[side === 1 ? 1 : 0][i],
          trackPlan.paving[side === 1 ? 1 : 0][i + 1],
          hit.fraction,
        )
      : far;
    const inside = Math.min(room, far) - 0.2;
    car.left = (side === 1 ? outer - fast : inside + fast) - extent;
    car.right = (side === 1 ? inside + fast : outer - fast) - extent;
  } else {
    car.left = car.right = roadHalfWidth / scale - extent;
    if (trackPlan) {
      for (let k = 0; k < 2; k++) {
        const side = trackPlan.sides[k];
        let room = roadLimitM(side, i, hit.fraction, scale);
        // At a taper the nose or tail can reach the wall before the centre does.
        if (car.racing) {
          const near = roadEdgeM(side, i, route.count, scale);
          room = Math.min(
            room,
            Math.max(near, extent + (k === 0 ? -car.line.offset : car.line.offset)),
          );
        }
        const limit = Math.max(0, room - extent);
        if (k === 0) car.left = limit;
        else car.right = limit;
      }
    }
  }
  if (fork < 1) {
    car.left = lerp(roadHalfWidth / scale - extent, car.left, fork);
    car.right = lerp(roadHalfWidth / scale - extent, car.right, fork);
  }
  if (sizeOnly) {
    // An enlarged car moves in from the racing line before it has to shrink.
    shift(
      car,
      clamp(car.offset, -Math.max(0, car.left), Math.max(0, car.right)) - car.offset,
      scale,
    );
    const shortage = Math.max(0, -car.left - car.offset, car.offset - car.right);
    pose.scale = Math.max(1, pose.scale * (1 - shortage / extent));
  } else shift(car, clamp(car.offset, -car.left, car.right) - car.offset, scale);
}

// Within the road, a recorded distance from its centre is only error in the feed.
const feedErrorM = (scale: number) => Math.max(5, roadHalfWidth / scale);

/**
 * How much of the racing line a car follows, in place of its recorded distance from the centre.
 * Well off the road that distance is real.
 */
function lineWeight(
  car: Car,
  time: number,
  scale: number,
  raceStartMs: number,
  pitLength: number | undefined,
) {
  let weight = 1 - smooth((car.main.distance / scale - feedErrorM(scale)) / 4);
  weight *= smooth((time - raceStartMs) / 6000);
  if (pitLength) weight *= 1 - smooth(Math.min(car.pit.along, pitLength - car.pit.along) / 40);
  if (weight > 0 && car.joins.length) {
    // The pit fork meets the road at its centre.
    const i = sampleIndex(car.joins, time);
    for (const join of [car.joins[i], car.joins[i + 1]])
      if (join) weight *= smooth(Math.max(join.timestampMs - time, time - join.end) / 2000);
  }
  return weight;
}

function followLine(car: Car, line: RacingLine3D, scale: number) {
  const { pose, main, park } = car;
  const { weight } = car.line;
  car.line.offset = weight * line.offsetAt(main.along);
  car.line.yaw = weight * line.headingAt(main.along);
  if (park) {
    const across = weight * park.offsetM - car.line.offset;
    car.line.offset += across * park.weight;
    // Not pose.speed: without telemetry it follows from the last frame, which a seek changes.
    car.line.yaw = car.line.yaw * (1 - park.weight) + Math.atan2(across * park.perSecond, 15);
  }
  pose.position.x += Math.cos(main.yaw) * car.line.offset * scale;
  pose.position.z -= Math.sin(main.yaw) * car.line.offset * scale;
  pose.yaw += car.line.yaw;
}

// Lower the overview enlargement before moving neighbours. This envelope starts
// well outside contact, so scale and separation are continuous on approach.
function sizeCars(active: Car[], scale: number) {
  for (let i = 0; i < active.length; i++) {
    const a = active[i],
      p = a.pose.position;
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j],
        q = b.pose.position;
      const d2 = ((p.x - q.x) ** 2 + (p.z - q.z) ** 2) / (scale * scale);
      if (d2 > 900 || Math.abs(a.surface - b.surface) > 2 * scale) continue;
      const room = 1 + Math.max(0, Math.sqrt(d2) - 7) / 10;
      a.pose.scale = Math.min(a.pose.scale, room);
      b.pose.scale = Math.min(b.pose.scale, room);
    }
  }
}

function shift(car: Car, meters: number, scale: number) {
  car.offset += meters;
  car.pose.position.x += car.nx * meters * scale;
  car.pose.position.z += car.nz * meters * scale;
}

function advance(car: Car, meters: number, scale: number) {
  car.advance += meters;
  car.pose.position.x -= car.nz * meters * scale;
  car.pose.position.z += car.nx * meters * scale;
}

// The feed puts the whole field on one line, a few metres off along it, so cars that race
// together overlap. Plan the group on a fixed time grid, from the recording alone: first room
// along the road, then a lane for every car that is still level with another.
const stepMs = 200;
const laneM = 2.35;
/** Half the length of a lane change, and of a change of spacing, in steps. */
const laneSteps = 7;
const spreadSteps = 11;
const followM = 7.5;
const levelM = 2 * halfLength + 0.3;
/** The most a car moves along the road, and what of it is left to separate(), in road metres. */
const spreadM = 8;
const spareM = 0.75;
/** Metres per second by which a pass may pull a pair apart, on top of the recording. */
const passMps = 4;
const closeSteps = 6;
/** How far to look for the start and end of an encounter, and the longest slip in it to ignore. */
const encounterSteps = 50;
const slipSteps = 5;
const crossSteps = Math.ceil((followM / passMps) * (1000 / stepMs));
/** A car keeps its lane for a gap this short between two others. */
const holdSteps = 12;
const blockSteps = 10;
const ringSteps = 512;

function createGroupPlan(
  track: Route,
  plan: ReplayTrackPlan3D,
  scale: number,
  transform: ReturnType<typeof buildTrack>,
  data: ReplaySessionData,
  byId: Map<number, Car>,
  pit: Route,
  parks: Map<number, Park[]> | undefined,
) {
  const { normalization: n, rotation } = transform;
  const cos = Math.cos(rotation * degree) * n.scale;
  const sin = Math.sin(rotation * degree) * n.scale;
  const hit = projection(),
    lane = projection();
  // Bit masks below hold one bit per car.
  const drivers = data.drivers.slice(0, 32).map(({ driver_number: id }) => {
    const { locations = [], laps = [] } = data.telemetryByDriver[id] ?? {};
    const car = byId.get(id);
    const known = car?.locations === locations ? car : undefined;
    return {
      locations,
      startMs: laps[0]?.timestampMs ?? -Infinity,
      fixes: known?.fixes ?? positionFixes(locations, track, transform, scale),
      joins: known?.joins ?? (pit.count ? pitJoins(locations, pit, track, transform, scale) : []),
      near: 0,
    };
  });
  const count = drivers.length;
  const indexOf = new Map(data.drivers.map(({ driver_number: id }, i) => [id, i]));

  // Cars follow the racing line, which in a hairpin is much shorter than the road's centre.
  const { frames, distances } = track;
  const line = new Float64Array(track.count + 1);
  for (let i = 0, x = 0, z = 0; i <= track.count; i++) {
    const { point, tangent } = frames[i];
    const offset =
      (plan.racingLine.offsetAt(distances[i]) * scale) / (Math.hypot(tangent.x, tangent.z) || 1);
    const px = point.x + tangent.z * offset,
      pz = point.z - tangent.x * offset;
    if (i) line[i] = line[i - 1] + Math.hypot(px - x, pz - z) / scale;
    x = px;
    z = pz;
  }
  const lap = line[track.count];
  const wrap = (metres: number) => metres - Math.round(metres / lap) * lap;
  const lineAt = (metres: number) => {
    sampleRoute(track, hit, metres);
    return lerp(line[hit.index], line[hit.index + 1], hit.fraction);
  };
  /** Moves `hit` along the racing line. */
  function follow(metres: number) {
    let target = lerp(line[hit.index], line[hit.index + 1], hit.fraction) + metres;
    target -= Math.floor(target / lap) * lap;
    let i = hit.index;
    while (line[i] > target) i = (i || track.count) - 1;
    while (line[i + 1] < target && i < track.count - 1) i++;
    hit.index = i;
    hit.fraction = unit((target - line[i]) / (line[i + 1] - line[i] || 1));
    return lerp(distances[i], distances[i + 1], hit.fraction);
  }

  /** One row of values per car for a step, computed when first read. */
  function rows(fill: (row: Float64Array, step: number) => void, size = count) {
    const steps = new Float64Array(ringSteps).fill(NaN);
    const ring = Array.from({ length: ringSteps }, () => new Float64Array(size));
    return (step: number) => {
      const i = step & (ringSteps - 1);
      if (steps[i] !== step) {
        steps[i] = step;
        fill(ring[i], step);
      }
      return ring[i];
    };
  }

  /** Where the feed has a car on the lap, or NaN away from the race. */
  function locate(driver: (typeof drivers)[number], time: number) {
    const { locations, fixes, joins } = driver;
    if (!locations.length || time < driver.startMs) return NaN;
    const i = sampleIndex(locations, time);
    const a = locations[i],
      b = locations[i + 1];
    if (
      !b ||
      time < a.timestampMs ||
      b.timestampMs - a.timestampMs > TRACK_TIME_GAP_MS ||
      isPlaceholder(a) ||
      isPlaceholder(b)
    )
      return NaN;
    const join = joins[sampleIndex(joins, time)];
    if (join && join.timestampMs <= time && time <= join.end) return NaN;
    const repair = fixes[sampleIndex(fixes, time)];
    if (repair && repair.timestampMs <= time && time <= repair.end)
      return lerp(
        repair.from,
        repair.to,
        (time - repair.timestampMs) / (repair.end - repair.timestampMs),
      );
    const t = (time - a.timestampMs) / (b.timestampMs - a.timestampMs || 1);
    const u = lerp(a.x, b.x, t) - n.offset.x,
      v = lerp(a.y, b.y, t) - n.offset.y;
    const du = b.x - a.x,
      dv = b.y - a.y;
    const x = u * cos - v * sin,
      z = -(u * sin + v * cos);
    // The heading tells the two levels of a crossover apart.
    const dx = du * cos - dv * sin,
      dz = -(du * sin + dv * cos);
    project(track, hit, x, z, dx, dz, driver.near, false);
    driver.near = hit.index / track.count;
    if (hit.distance > feedErrorM(scale) * scale) return NaN;
    if (pit.count && hit.distance > 0.3 * scale) {
      project(pit, lane, x, z);
      if (lane.distance < hit.distance) return NaN;
    }
    return hit.along;
  }
  const recorded = rows((row, step) => {
    const time = step * stepMs;
    const stopped = isRedFlagActive(data, time);
    for (let i = 0; i < count; i++) row[i] = stopped ? NaN : locate(drivers[i], time);
  });
  /** The same, smoothed like the poses in ease(). */
  const road = rows((row, step) => {
    for (let i = 0; i < count; i++) {
      const centre = recorded(step)[i];
      let sum = 0;
      for (let k = -2; k <= 2; k++) {
        const ds = recorded(step + k)[i] - centre;
        sum += ((3 - Math.abs(k)) / 9) * (ds - Math.round(ds / track.length) * track.length);
      }
      row[i] = centre + sum;
    }
  });
  /** Along the racing line. */
  const along = rows((row, step) => {
    const from = road(step);
    for (let i = 0; i < count; i++) row[i] = lineAt(from[i]);
  });
  /** 1 for a car that drives, or 0. */
  const moving = rows((row, step) => {
    const from = along(step - 1),
      to = along(step + 1);
    for (let i = 0; i < count; i++)
      row[i] = Math.abs(wrap(to[i] - from[i])) > (3 * 2 * stepMs) / 1000 ? 1 : 0;
  });
  /**
   * 1 for a car that also does so for `reach` steps before and after. The plan fades out before
   * it stops or leaves, where its recorded place counts.
   */
  const steady = (reach: number) =>
    rows((row, step) => {
      row.set(moving(step));
      for (let k = -reach; k <= reach; k++) {
        const near = moving(step + k);
        for (let i = 0; i < count; i++) row[i] *= near[i];
      }
      const time = step * stepMs;
      for (let i = 0; i < count; i++) {
        const { joins } = drivers[i];
        const j = joins.length ? sampleIndex(joins, time) : 0;
        for (const join of [joins[j], joins[j + 1]])
          if (join && time > join.timestampMs - 2000 && time < join.end + 2000) row[i] = 0;
      }
    });
  const canSpread = steady(spreadSteps);
  const canMove = steady(laneSteps);

  /** Averages the steps around one, so that no change is faster than the window allows. */
  const smoothed = (source: (step: number) => Float64Array, reach: number) => {
    let total = 0;
    for (let k = 1 - reach; k < reach; k++) total += 1 - (k / reach) ** 2;
    return rows((row, step) => {
      row.fill(0);
      for (let k = 1 - reach; k < reach; k++) {
        const from = source(step + k);
        const weight = (1 - (k / reach) ** 2) / total;
        for (let i = 0; i < count; i++) row[i] += weight * from[i];
      }
    });
  };

  /**
   * Who leads each pair: 1 for the first car, -1 for the second. While two cars are close the feed
   * can swap them back and forth, so an encounter has one pass at most, where the order changes
   * for good. Halves mark a longer spell in which the feed has them the other way round.
   */
  const leads = rows((row, step) => {
    const place = along(step);
    for (let a = 0; a < count; a++)
      for (let b = a + 1; b < count; b++) {
        const lead = leadOf(a, b, step, wrap(place[a] - place[b]));
        row[a * count + b] = lead;
        row[b * count + a] = -lead;
      }
  }, count * count);
  function leadOf(a: number, b: number, step: number, gap: number) {
    const now = gap < 0 ? -1 : 1;
    if (!(Math.abs(gap) < levelM)) return now;
    const sign = (s: number) => (wrap(along(s)[a] - along(s)[b]) < 0 ? -1 : 1);
    /** The first step that is clear or, where the feed ends, the last one before it. */
    const end = (way: number) => {
      let s = step;
      for (let k = 0; k < encounterSteps; k++) {
        const next = Math.abs(wrap(along(s + way)[a] - along(s + way)[b]));
        if (Number.isNaN(next)) break;
        s += way;
        if (next >= levelM) break;
      }
      return s;
    };
    const from = end(-1),
      to = end(1);
    const before = sign(from),
      after = sign(to);
    let lead = before;
    if (before !== after) {
      // The change that agrees with the feed for most of the encounter.
      let pass = from;
      for (let s = from, wrong = 0, least = 0; s < to; s++) {
        wrong += sign(s) === before ? -1 : 1;
        if (wrong < least) {
          least = wrong;
          pass = s + 1;
        }
      }
      if (step >= pass) lead = after;
    }
    if (now === lead) return lead;
    let slip = 1;
    for (const way of [-1, 1])
      for (let s = step + way; slip <= slipSteps && sign(s) === now; s += way) slip++;
    return slip > slipSteps ? lead / 2 : lead;
  }

  /** The most room between two cars in a row: none as they pass, and more before and after. */
  const roomsToPass = rows((row, step) => {
    row.fill(Infinity);
    for (let k = crossSteps; k >= 0; k--) {
      const before = leads(step - k),
        after = leads(step + k);
      const room = (Math.max(0, k - 0.5) * passMps * stepMs) / 1000;
      for (let pair = 0; pair < row.length; pair++)
        if (before[pair] < 1 || after[pair] < 1) row[pair] = room;
    }
  }, count * count);
  /**
   * The room two cars in a row need. In a slow corner the field closes up for a moment, so take
   * their closest from its approach on.
   */
  function roomBetween(a: number, b: number, step: number) {
    const gap = wrap(along(step)[a] - along(step)[b]);
    // Too far apart for it to matter.
    if (Math.abs(gap) > 25) return followM;
    const most = roomsToPass(step)[a * count + b];
    if (most < Infinity) return Math.min(followM, most);
    let closest = gap;
    for (let s = step - closeSteps; s <= step + closeSteps; s++) {
      const near = wrap(along(s)[a] - along(s)[b]);
      if (near < closest) closest = near;
    }
    return followM + gap - closest;
  }
  const order: number[] = [];
  /**
   * The cars from the front of the queue, which begins after the widest gap on the lap. One about
   * to stop or leave keeps its recorded place there, and the others keep their order with it.
   */
  const queue = rows((row, step) => {
    const place = along(step),
      drives = moving(step);
    order.length = 0;
    for (let i = 0; i < count; i++) if (drives[i]) order.push(i);
    order.sort((a, b) => place[b] - place[a]);
    let first = 0,
      widest = -1;
    for (let k = 0; k < order.length; k++) {
      const gap = place[order[(k || order.length) - 1]] + (k ? 0 : lap) - place[order[k]];
      if (gap > widest) {
        widest = gap;
        first = k;
      }
    }
    row.fill(-1);
    for (let k = 0; k < order.length; k++) row[k] = order[(first + k) % order.length];
    const lead = leads(step);
    for (let k = 1; k < order.length; k++)
      for (let j = k; j && lead[row[j - 1] * count + row[j]] < 0; j--) {
        const car = row[j];
        row[j] = row[j - 1];
        row[j - 1] = car;
      }
  });
  /** The room each car in the queue needs behind the one before it. */
  const rooms = rows((row, step) => {
    const cars = queue(step);
    for (let k = 1; k < count && cars[k] >= 0; k++)
      row[k] = roomBetween(cars[k - 1], cars[k], step);
    // Nor may the cars between two that pass keep them more than a car's length apart.
    const place = along(step),
      toPass = roomsToPass(step);
    for (let a = 0; a < count && cars[a] >= 0; a++) {
      let room = row[a + 1];
      for (let b = a + 2; b < count && cars[b] >= 0; b++) {
        room += row[b];
        if (Math.abs(wrap(place[cars[a]] - place[cars[b]])) > 25) break;
        const most = toPass[cars[a] * count + cars[b]] + levelM;
        if (room <= most) continue;
        for (let k = a + 1; k <= b; k++) row[k] *= most / room;
        room = most;
      }
    }
  });
  /**
   * How far a car may move along the racing line. In a hairpin a metre there is up to two on the
   * road. Smoothing mixes the steps around one, so each keeps to the least of them.
   */
  function reach(way: number) {
    const free = rows((row, step) => {
      const from = road(step),
        place = along(step);
      for (let i = 0; i < count; i++)
        row[i] = way * wrap(lineAt(from[i] + way * (spreadM - spareM)) - place[i]);
    });
    return rows((row, step) => {
      row.fill(spreadM);
      for (let k = 1 - spreadSteps; k < spreadSteps; k++) {
        const near = free(step + k);
        for (let i = 0; i < count; i++) if (near[i] < row[i]) row[i] = near[i];
      }
    });
  }
  const reachAhead = reach(1),
    reachBack = reach(-1);
  const groups = Array.from({ length: count }, () => ({ sum: 0, weight: 0, size: 0 }));
  const wanted = new Float64Array(count);
  /**
   * The least change that gives every car room behind the one ahead, in the recorded order: an
   * isotonic regression, scaled down where a pack is too dense for it.
   */
  function spread(row: Float64Array, step: number, before?: Float64Array) {
    row.fill(0);
    const cars = queue(step),
      gaps = rooms(step),
      place = along(step);
    const ahead = reachAhead(step),
      behind = reachBack(step),
      free = canSpread(step);
    const first = cars[0];
    let used = 0,
      room = 0,
      back = 0;
    for (let k = 0; k < count && cars[k] >= 0; k++) {
      if (k) {
        room += gaps[k];
        back += wrap(place[cars[k - 1]] - place[cars[k]]);
      }
      wanted[k] = back - room;
      if (before) wanted[k] += before[first] - before[cars[k]];
      let weight = free[cars[k]] ? 1 : 1e6,
        sum = wanted[k] * weight,
        size = 1;
      while (used && groups[used - 1].sum / groups[used - 1].weight > sum / weight) {
        used--;
        sum += groups[used].sum;
        weight += groups[used].weight;
        size += groups[used].size;
      }
      groups[used].sum = sum;
      groups[used].weight = weight;
      groups[used++].size = size;
    }
    for (let b = 0, k = 0; b < used; b++) {
      const { sum, weight, size } = groups[b];
      const middle = sum / weight;
      let part = 1;
      for (let j = k; j < k + size; j++) {
        const move = wanted[j] - middle;
        if (free[cars[j]])
          part = Math.min(part, (move < 0 ? behind : ahead)[cars[j]] / Math.abs(move));
      }
      for (const end = k + size; k < end; k++) {
        const i = cars[k];
        const move = (wanted[k] - middle) * part;
        if (free[i]) row[i] = clamp(move + (before?.[i] ?? 0), -behind[i], ahead[i]);
      }
    }
  }
  // Smoothing takes some of the room back, so ask for the rest once more.
  const firstShifts = smoothed(rows(spread), spreadSteps);
  const shifts = smoothed(
    rows((row, step) => spread(row, step, firstShifts(step))),
    spreadSteps,
  );

  const planned = rows((row, step) => {
    const place = along(step),
      shift = shifts(step);
    for (let i = 0; i < count; i++) row[i] = place[i] + shift[i];
  });

  /** 1 for a car that has pulled over, so that nobody has to make way for it. */
  const aside = rows((row, step) => {
    for (let i = 0; i < count; i++)
      row[i] =
        (parkAt(parks?.get(data.drivers[i].driver_number), step * stepMs)?.weight ?? 0) > 0.5
          ? 1
          : 0;
  });
  /** The cars level with each car, as bits. A car that stands still counts, but does not move. */
  const level = rows((row, step) => {
    row.fill(0);
    const away = aside(step);
    const now = planned(step),
      next = planned(step + 1),
      drives = moving(step);
    for (let a = 0; a < count; a++)
      for (let b = a + 1; b < count; b++) {
        const gap = wrap(now[a] - now[b]);
        if (!(Math.abs(gap) < 40) || !(drives[a] || drives[b]) || away[a] || away[b]) continue;
        // A car can go right past a stopped one between two steps.
        const then = wrap(next[a] - next[b]);
        if (gap * then < 0 || Math.abs(gap) < levelM || Math.abs(then) < levelM) {
          row[a] |= 1 << b;
          row[b] |= 1 << a;
        }
      }
  });
  /** The same, long enough before and after for a lane change to be over. */
  const together = rows((row, step) => {
    row.fill(0);
    for (let k = -laneSteps; k <= laneSteps; k++) {
      const from = level(step + k);
      for (let i = 0; i < count; i++) row[i] |= from[i];
    }
  });
  function roomBeside(side: 0 | 1) {
    return rows((row, step) => {
      const place = recorded(step),
        shift = shifts(step);
      for (let i = 0; i < count; i++) {
        row[i] = 0;
        if (!Number.isFinite(place[i])) continue;
        sampleRoute(track, hit, place[i]);
        const offset = plan.racingLine.offsetAt(follow(shift[i]));
        const limit = Math.min(
          roadLimitM(plan.sides[side], hit.index, hit.fraction, scale),
          roadEdgeM(plan.sides[side], hit.index, track.count, scale),
        );
        row[i] = Math.max(0, limit - 1.3 + (side ? -offset : offset));
      }
    });
  }
  const roomLeft = roomBeside(0),
    roomRight = roomBeside(1);

  // Sideways order of the cars. Two cars that are level never share a key or swap theirs.
  const key = new Float64Array(count);
  const lastSide = new Float64Array(count);
  const lastStep = new Float64Array(count);
  const wish = new Float64Array(count);
  const lowest = new Float64Array(count),
    highest = new Float64Array(count);
  const touching = new Float64Array(count);
  const bySide: number[] = [],
    byKeep: number[] = [];

  /** The car that gains makes way, to the side with room, free lanes and no weaving. */
  function chooseSide(car: number, other: number, step: number) {
    let best = 0,
      bestCost = Infinity;
    for (const side of [-1, 1]) {
      const beside = side < 0 ? roomLeft : roomRight;
      let next = key[car] + side;
      const met = together(step)[car];
      for (let i = 0; i < count; i++)
        if (met & (1 << i) && i !== other && (key[i] - key[car]) * side > 0)
          next = side * Math.min(side * next, (side * (key[i] + key[car])) / 2);
      let missing = 0,
        crowd = 0;
      for (let k = 0; k < 4 * laneSteps; k++) {
        const near = level(step + k)[car];
        if (near & (1 << other)) {
          missing = Math.max(missing, laneM - beside(step + k)[car]);
        }
        crowd |= near;
      }
      let cost = 2 * missing;
      for (let i = 0; i < count; i++)
        if (crowd & (1 << i) && i !== other && Math.abs(key[i] - next) < 0.6) cost += 1;
      if (lastSide[car] === -side && step - lastStep[car] < 20) cost += 3;
      // The inside of the next corner, all else being equal.
      const turn = nextTurn(car, step);
      if (turn && Math.sign(turn) !== side) cost += 0.3;
      if (cost < bestCost) {
        bestCost = cost;
        best = next;
      }
    }
    key[car] = best;
  }
  function nextTurn(car: number, step: number) {
    const place = recorded(step)[car];
    for (let reach = 0; reach <= 180; reach += 12) {
      const turn = plan.racingLine.curvatureAt(place + reach);
      if (Math.abs(turn) > 0.004) return turn;
    }
    return 0;
  }

  function assign(row: Float64Array, step: number) {
    const near = together(step);
    bySide.length = 0;
    for (let a = 0; a < count; a++) {
      if (!near[a]) {
        let soon = false;
        for (let k = 1; k <= holdSteps && key[a] && !soon; k++) soon = together(step + k)[a] !== 0;
        if (!soon) key[a] = 0;
      }
    }
    for (let a = 0; a < count; a++)
      for (let b = a + 1; b < count; b++) {
        if (!(near[a] & (1 << b)) || key[a] !== key[b]) continue;
        let k = step - laneSteps;
        while (!(level(k)[a] & (1 << b))) k++;
        const gap = wrap(planned(k)[a] - planned(k)[b]);
        const behind = (gap < 0 && canMove(step)[a]) || !canMove(step)[b];
        chooseSide(behind ? a : b, behind ? b : a, step);
      }
    for (let i = 0; i < count; i++) {
      if (key[i]) {
        lastSide[i] = Math.sign(key[i]);
        lastStep[i] = step;
      }
      if (near[i] || key[i]) bySide.push(i);
      row[i] = 0;
    }
    for (const i of bySide) wish[i] = near[i] ? 0 : key[i] * laneM;
    for (const i of bySide) {
      // The road comes in below, once the lanes are eased and only while cars are level.
      const free = canMove(step)[i] ? Infinity : 0;
      lowest[i] = -free;
      highest[i] = free;
    }
    place(row, near, key);
  }

  /**
   * Puts the cars listed in `bySide` as near to their wish as their limits and the cars beside
   * them allow. `side` gives their order across the road, and who is nearer to the line keeps it.
   */
  function place(row: Float64Array, near: Float64Array, side: Float64Array) {
    bySide.sort((a, b) => side[a] - side[b]);
    byKeep.length = 0;
    byKeep.push(...bySide);
    byKeep.sort((a, b) => Math.abs(side[a]) - Math.abs(side[b]));
    for (const i of byKeep) {
      for (let a = 0; a < bySide.length; a++)
        for (let b = 0; b < a; b++)
          if (near[bySide[a]] & (1 << bySide[b]))
            lowest[bySide[a]] = Math.max(lowest[bySide[a]], lowest[bySide[b]] + laneM);
      for (let a = bySide.length - 1; a >= 0; a--)
        for (let b = bySide.length - 1; b > a; b--)
          if (near[bySide[a]] & (1 << bySide[b]))
            highest[bySide[a]] = Math.min(highest[bySide[a]], highest[bySide[b]] - laneM);
      row[i] =
        lowest[i] > highest[i]
          ? (lowest[i] + highest[i]) / 2
          : clamp(wish[i], lowest[i], highest[i]);
      lowest[i] = highest[i] = row[i];
    }
  }

  const blocks = Array.from({ length: 32 }, () => ({
    block: NaN,
    rows: Array.from({ length: blockSteps }, () => new Float64Array(count)),
    // The state after its last step.
    key: new Float64Array(count),
    lastSide: new Float64Array(count),
    lastStep: new Float64Array(count),
  }));
  function solve(block: number) {
    const found = blocks[((block % blocks.length) + blocks.length) % blocks.length];
    if (found.block === block) return found;
    const start = block * blockSteps;
    // Lanes follow from those before, back to a clear track, so a seek finds those of playback.
    if (together(start).every((near) => !near)) {
      key.fill(0);
      lastSide.fill(0);
    } else {
      const before = solve(block - 1);
      key.set(before.key);
      lastSide.set(before.lastSide);
      lastStep.set(before.lastStep);
    }
    for (let s = 0; s < blockSteps; s++) assign(found.rows[s], start + s);
    found.block = block;
    found.key.set(key);
    found.lastSide.set(lastSide);
    found.lastStep.set(lastStep);
    return found;
  }
  const lanesAt = (step: number) => {
    const block = Math.floor(step / blockSteps);
    return solve(block).rows[step - block * blockSteps];
  };
  const eased = smoothed(lanesAt, laneSteps);
  /** Easing ignores how the line swings across the road: keep to the road, still side by side. */
  const offsets = smoothed(
    rows((row, step) => {
      const from = eased(step);
      touching.fill(0);
      for (let k = -2; k <= 2; k++) {
        const near = level(step + k);
        for (let i = 0; i < count; i++) touching[i] |= near[i];
      }
      row.fill(0);
      bySide.length = 0;
      for (let i = 0; i < count; i++) if (from[i] || touching[i]) bySide.push(i);
      for (const i of bySide) {
        wish[i] = from[i];
        const room = (beside: (step: number) => Float64Array) =>
          canMove(step)[i]
            ? Math.min(beside(step - 1)[i], beside(step)[i], beside(step + 1)[i])
            : 0;
        lowest[i] = -room(roomLeft);
        highest[i] = room(roomRight);
      }
      place(row, touching, from);
    }),
    3,
  );

  /** Moves a car on the road from its recorded place to its place in the group. */
  return (car: Car, time: number) => {
    const i = indexOf.get(car.id);
    if (i === undefined || i >= count) return;
    const step = Math.floor(time / stepMs),
      t = time / stepMs - step;
    const between = (values: (step: number) => Float64Array, at = step) =>
      lerp(values(at)[i], values(at + 1)[i], t);
    const { pose, main } = car;
    const shift = between(shifts);
    const sideways =
      ((between(offsets, step + 1) - between(offsets, step - 1)) * 1000) / (2 * stepMs);
    const across =
      (pose.position.x - main.x) * Math.cos(main.yaw) -
      (pose.position.z - main.z) * Math.sin(main.yaw) +
      between(offsets) * scale;
    const heading = pose.yaw - main.yaw;
    if (shift) {
      const before = main.along;
      hit.index = main.index;
      hit.fraction = main.fraction;
      sampleRoute(track, main, follow(shift));
      const moved = main.along - before;
      car.shift = moved - Math.round(moved / track.length) * track.length;
      pose.distance += car.shift;
    }
    pose.position.x = main.x + across * Math.cos(main.yaw);
    pose.position.z = main.z - across * Math.sin(main.yaw);
    // Not pose.speed: without telemetry it follows from the last frame, which a seek changes.
    const speed = (wrap(along(step + 1)[i] - along(step - 1)[i]) * 1000) / (2 * stepMs);
    pose.yaw = main.yaw + heading + Math.atan2(sideways, Math.max(8, finite(speed)));
    car.segment = main.index;
  };
}

const inGroup = (a: Car, b: Car) => a.racing && b.racing && (a.pose.speed > 3 || b.pose.speed > 3);

function separate(a: Car, b: Car, scale: number, pass: number) {
  // At a crossover the other car can be half a lap away.
  if (a.route === b.route && a.route.closed) {
    const ds = a.main.along - b.main.along;
    if (Math.abs(ds - Math.round(ds / a.route.length) * a.route.length) > 60) return false;
  }
  // The first metres of a pit lane lie across the road, so a car driving past is no contact.
  if (a.route !== b.route) {
    const [lane, road] = a.route.closed ? [b, a] : [a, b];
    if (road.racing && Math.min(lane.pit.along, lane.route.length - lane.pit.along) < 15)
      return false;
  }
  const planned = inGroup(a, b);
  const anticipate = pass === 0 && !planned;
  const p = a.pose.position,
    q = b.pose.position;
  const dx = (q.x - p.x) / scale,
    dz = (q.z - p.z) / scale;
  if (dx * dx + dz * dz > 180 || Math.abs(a.surface - b.surface) > 1.4 * scale) return false;
  const as = a.pose.scale,
    bs = b.pose.scale;
  const run = dx * -a.nz + dz * a.nx;
  // In a bend, a car that follows can look beside the other. Their places beside the line
  // tell the side they are on.
  const across =
    a.route === b.route && a.route.closed ? b.baseOffset - a.baseOffset : dx * a.nx + dz * a.nz;
  const margin = anticipate ? 4 : 0;
  const direction = a.nx * b.nx + a.nz * b.nz < 0 ? -1 : 1;
  // The feed quantises most cars to the centreline. Keep a deterministic
  // lateral ordering across that entire ambiguity band, including overtakes.
  const sign =
    !planned &&
    pass < 12 &&
    a.route === b.route &&
    !a.locked &&
    !b.locked &&
    Math.abs(a.baseOffset - b.baseOffset) < 1.6
      ? 1
      : across < 0
        ? -1
        : 1;
  const following = anticipate && a.route === b.route && a.route.closed;
  let gap = following
    ? as + bs - sign * (b.offset - b.line.offset - a.offset + a.line.offset)
    : Infinity;
  if (following && (gap <= 0 || Math.abs(run) >= halfLength * (as + bs) + margin)) return false;
  for (let i = 0; !following && i < 4; i++) {
    const car = i < 2 ? a : b;
    const x = i % 2 ? car.fx : car.fz,
      z = i % 2 ? car.fz : -car.fx;
    const projected = dx * x + dz * z;
    const width =
      as * (halfLength * Math.abs(x * a.fx + z * a.fz) + Math.abs(x * a.fz - z * a.fx)) +
      bs * (halfLength * Math.abs(x * b.fx + z * b.fz) + Math.abs(x * b.fz - z * b.fx));
    const overlap = width - Math.abs(projected);
    if (overlap <= (i % 2 ? -margin : 1e-6)) return false;
    const gain = ((x * (a.nx + direction * b.nx) + z * (a.nz + direction * b.nz)) * sign) / 2;
    if (Math.abs(gain) > 0.2 && !(i % 2))
      gap = Math.min(gap, (width - Math.sign(gain) * projected) / Math.abs(gain));
  }
  if (!Number.isFinite(gap)) return false;
  const amount = anticipate
    ? gap * smooth((halfLength * (as + bs) + margin - Math.abs(run)) / margin)
    : gap + 0.001;
  // Measure order before this pass's display corrections, even in a compressed pack.
  const order = run - b.advance + a.advance < 0 ? -1 : 1;
  const missing = halfLength * (as + bs) + 0.18 - order * run;
  // What the plan leaves is shallow, so the shorter way out stays continuous.
  const endways = planned && missing < amount;
  const fixedA = a.locked || a.park?.weight === 1,
    fixedB = b.locked || b.park?.weight === 1;
  const roomA = fixedA ? 0 : Math.max(0, sign > 0 ? a.left + a.offset : a.right - a.offset);
  const roomB = fixedB
    ? 0
    : Math.max(0, sign * direction > 0 ? b.right - b.offset : b.left + b.offset);
  const da = Math.min(roomA, Math.max(amount / 2, amount - roomB));
  const db = Math.min(roomB, amount - da);
  if (!endways && (pass < 12 || pass % 2 === 0) && da + db > 0.0000001) {
    shift(a, -sign * da, scale);
    shift(b, sign * direction * db, scale);
    return true;
  }
  if (anticipate) return false;
  if (missing <= 0) return false;
  // The plan has moved a car along the road already, and in a hairpin a metre here is two there.
  const freeA = fixedA
    ? 0
    : Math.max(0, Math.min(4, 4 + (order * a.shift) / 2) + order * a.advance);
  const freeB = fixedB
    ? 0
    : Math.max(0, Math.min(4, 4 - (order * b.shift) / 2) - order * b.advance);
  const f = Math.min(freeA, Math.max(missing / 2, missing - freeB)),
    r = Math.min(freeB, missing - f);
  advance(a, -order * f, scale);
  advance(b, order * r, scale);
  return f + r > 0.00001;
}

// Filter distances along the road instead of world coordinates. A moving
// average in X/Z would cut across the inside wall of every tight hairpin.
// The two symmetric windows interpolate continuously between 100 ms keys.
function ease(car: Car, time: number, scale: number, hasSpeed: boolean) {
  if (car.locked) return;
  const { pose, keys, route } = car;
  const hit = route.closed ? car.main : car.pit;
  const tick = Math.floor(time / 100),
    t = time / 100 - tick;
  const base = (((tick - 5) % 12) + 12) % 12;
  let start = 0,
    end = 0,
    across = 0,
    yaw = 0,
    weight = route.closed ? 1 : smooth((Math.min(hit.along, route.length - hit.along) - 35) / 30);
  for (let i = 0; i < 12; i++) {
    const key = keys[(base + i) % 12];
    if (
      key.timestampMs !== (tick + i - 5) * 100 ||
      key.closed !== route.closed ||
      key.placeholder !== car.placeholder
    ) {
      weight = Math.min(weight, smooth((Math.abs(i - 5 - t) - 1) / 4));
      continue;
    }
    const delta = key.along - hit.along;
    const ds = route.closed ? delta - Math.round(delta / route.length) * route.length : delta;
    // A crossing can project a bad GPS point onto the other deck, half a lap away.
    if (route.closed && Math.abs(ds) > route.length / 5) continue;
    const a = route.closed ? (6 - Math.abs(i - 5)) / 36 : i < 11 ? 1 / 11 : 0,
      b = route.closed ? (6 - Math.abs(i - 6)) / 36 : i > 0 ? 1 / 11 : 0;
    const w = lerp(a, b, t);
    start += ds * a;
    end += ds * b;
    across += key.offset * w;
    yaw += key.yaw * w;
  }
  if (!weight) return;
  const shift = lerp(start, end, t) * weight;
  const dx = pose.position.x - hit.x,
    dz = pose.position.z - hit.z;
  const oldOffset = (dx * Math.cos(hit.yaw) - dz * Math.sin(hit.yaw)) / scale;
  const offset = lerp(oldOffset, across, weight);
  const relative = lerp(angle(pose.yaw - hit.yaw), yaw, weight);
  sampleRoute(route, hit, hit.along + shift);
  car.segment = hit.index;
  pose.position.x = hit.x + offset * scale * Math.cos(hit.yaw);
  pose.position.z = hit.z - offset * scale * Math.sin(hit.yaw);
  pose.yaw = hit.yaw + relative;
  pose.distance += shift;
  if (!hasSpeed && pose.speed > 0)
    pose.speed = Math.min(115, lerp(pose.speed, Math.abs(end - start) * 10, weight));
}

function dynamics(
  car: Car,
  time: number,
  id: number,
  curvature: number,
  scale: number,
  reducedMotion: boolean,
) {
  const { pose, route } = car;
  const speed = pose.speed;
  const lateral = clamp((curvature * speed * speed) / 49, -1, 1);
  const limit = (20 + 8 * unit((18 - speed) / 10)) * degree;
  pose.steer = clamp(Math.atan(wheelbase * curvature), -limit, limit);
  const edge = Math.abs(car.offset) * scale;
  const kerb =
    car.onKerb ||
    (route.kerbs[car.segment] &&
      edge + scale >= roadHalfWidth &&
      edge - scale <= 0.0154 * roadScale);
  const phase = time * 0.001;
  const vibration = reducedMotion
    ? 0
    : unit(speed / 65) *
      (Math.sin(phase * 86 + id) + 0.4 * Math.sin(phase * 121 + id)) *
      (kerb ? 0.004 : 0.0009);
  const load = unit(speed / 7);
  pose.roll = lateral * degree + vibration * 0.28;
  pose.pitch = (pose.braking - 0.45 * pose.throttle) * degree * load + vibration * 0.16;
  pose.heave = clamp(-0.014 * unit(speed / 92) ** 2 + vibration, -0.02, 0.02);
}

export function createReplayCarMotion3D({
  trackRoute,
  pitRoute,
  metersToWorld,
  pitPlan = null,
}: Routes) {
  const scale = Number.isFinite(metersToWorld) && metersToWorld > 0 ? metersToWorld : 0.0006;
  let track = prepareRoute(trackRoute, true, scale);
  let pit = prepareRoute(pitRoute, false, scale);
  const cars = new Map<number, Car>();
  const poses = new Map<number, ReplayCarPose3D>();
  const active: Car[] = [];
  let frame = 0;
  let previousTime: number | undefined;
  let trackPlan: ReplayTrackPlan3D | undefined;
  let line: RacingLine3D | undefined;
  let transform: ReturnType<typeof buildTrack> | undefined;
  let sessionKey: number | undefined;
  let chequeredMs = Infinity;
  let group: ReturnType<typeof createGroupPlan> | undefined;
  let parks: Map<number, Park[]> | undefined;
  function setTrackPlan(plan: ReplayTrackPlan3D) {
    trackPlan = plan;
    track = prepareRoute(plan.samples, true, scale);
    pit = prepareRoute(plan.pit, false, scale);
    lapLength = track.length || 1;
    line = plan.racingLine;
    parks = undefined;
    if (pit.count) {
      project(track, entry, pit.frames[0].point.x, pit.frames[0].point.z);
      project(track, exit, pit.frames[pit.count].point.x, pit.frames[pit.count].point.z);
      pitSpan =
        exit.along -
        entry.along +
        Math.round((pit.length - exit.along + entry.along) / lapLength) * lapLength;
    }
    reset();
  }
  let metersPerUnit = 0;
  // Map the open pit path onto the same continuous lap coordinate at both joins.
  const entry = projection();
  const exit = projection();
  if (pit.count) {
    const start = pitRoute[0].point;
    const end = pitRoute[pit.count].point;
    project(track, entry, start.x, start.z);
    project(track, exit, end.x, end.z);
  }
  let lapLength = track.length || 1;
  let pitSpan =
    exit.along -
    entry.along +
    Math.round((pit.length - exit.along + entry.along) / lapLength) * lapLength;

  function resolve(input: ReplayCarMotionInput3D, sample = false, interpolate = false) {
    const { driverStates, environment, telemetry, data, cameraPosition } = input;
    const time = finite(environment.timeMs);
    const elapsed = previousTime === undefined ? 0 : (time - previousTime) / 1000;
    const seeking = elapsed < 0 || elapsed > 1;
    previousTime = time;
    if (data && sessionKey !== data.session?.session_key) {
      sessionKey = data.session?.session_key;
      transform = buildTrack(data);
      metersPerUnit = transform.normalization.scale / scale;
    }
    const raceTrack =
      !interpolate &&
      !!trackPlan &&
      data?.session?.session_type === "Race" &&
      !isRedFlagActive(data, time);
    frame++;
    for (let i = 0; i < active.length; i++) {
      const id = active[i].id;
      const position = driverStates[id]?.position;
      if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y))
        poses.delete(id);
    }
    active.length = 0;
    for (const key in driverStates) {
      const id = Number(key);
      const state = driverStates[id];
      let p = state?.position;
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      let car = cars.get(id);
      if (!car) {
        car = newCar(id, track);
        cars.set(id, car);
        if (pitPlan && data) {
          const teamName = data.drivers.find((driver) => driver.driver_number === id)?.team_name;
          const bay = pitPlan.bays.find((b) => b.teamName === teamName);
          if (bay) {
            const index = pitPlan.bays.indexOf(bay);

            car.pitState = { bay, state: "lane", stoppedMs: 0, remainingMs: 0 };
            const slotSign = data.drivers.some(
              (d) => d.team_name === teamName && d.driver_number < id,
            )
              ? 1
              : -1;
            const row = trackPlan?.garageRow[index];
            const widthM = row ? row.to - row.from : pitPlan.spacingM;
            car.slotM = slotSign * pitGarageSlotM(widthM);
            if (row?.backM && trackPlan) {
              // The pit building is a straight chord, even where the lane bends.
              // Use the same two party walls as TRACK to align both parking slots.
              const a = trackPlan.laneAt(row.from),
                b = trackPlan.laneAt(row.to);
              const t = (row.along + car.slotM - row.from) / (row.to - row.from);
              const depth = bay.side * scale * Math.min(PIT_LANE_3D.garageOffsetM, row.backM - 3.5);
              const x = lerp(a.tangent.z, b.tangent.z, t),
                z = -lerp(a.tangent.x, b.tangent.x, t);
              car.parking = {
                x: lerp(a.point.x, b.point.x, t) + x * depth,
                z: lerp(a.point.z, b.point.z, t) + z * depth,
                yaw: Math.atan2(-bay.side * x, -bay.side * z),
              };
            }
          }
        }
      }
      const { pose, main, pit: lane } = car;
      const driver = data?.telemetryByDriver[id];
      const locations = driver?.locations;
      const index = locations?.length ? sampleIndex(locations, time) : -1;
      let point = locations?.[index];
      // (0,0) is an absence marker. The driver-state spline and its smoothing
      // samples on both sides of the gap must never pull a car toward map zero.
      // An estimate from lap timing already replaces the feed, whatever its nearest samples hold.
      const estimated = state.locationStatus === "estimated";
      const missing = !estimated && isPlaceholder(point);
      car.placeholder = missing && !!car.pitState && data?.session?.session_type !== "Race";
      if (missing && !car.placeholder && locations) {
        // A retirement can end with zeros far from the pits. Hold the last
        // measured point for the usual gap limit, never drive to a garage.
        let i = index;
        while (
          i >= 0 &&
          time - locations[i].timestampMs <= TRACK_TIME_GAP_MS &&
          isPlaceholder(locations[i])
        )
          i--;
        point = locations[i];
        if (!point || time - point.timestampMs > TRACK_TIME_GAP_MS) {
          poses.delete(id);
          continue;
        }
      }
      const edge =
        !estimated &&
        !car.placeholder &&
        locations &&
        (missing ||
          isPlaceholder(locations[index + 1]) ||
          isPlaceholder(locations[index - 1]) ||
          (locations[index + 1]?.timestampMs < time + 100 && isPlaceholder(locations[index + 2])));
      if (edge && transform && point) {
        const { normalization: n, rotation } = transform;
        p = toReplayPlane(
          {
            x: (point.x - n.offset.x) * n.scale,
            y: (point.y - n.offset.y) * n.scale,
            z: 0,
          },
          rotation,
        );
      }
      const dx = edge ? 0 : finite(state.direction?.x);
      const dz = edge ? 0 : finite(state.direction?.y);
      const delta = Math.hypot(p.x - car.rawX, p.y - car.rawZ);
      const first = car.frame !== frame - 1 || car.frame === 0;
      project(track, main, p.x, p.y, dx, dz, first || seeking ? undefined : car.progress, !driver);
      const staleMs =
        state.locationStatus === "stale" && locations?.length
          ? Math.max(0, time - locations[index].timestampMs)
          : 0;
      if (locations && transform && car.locations !== locations) {
        if (car.pitState && pit.count) {
          car.stops = stopsFor(locations, pit, transform, scale, car.pitState.bay);
          car.joins = pitJoins(locations, pit, track, transform, scale);
        }
        car.fixes = positionFixes(locations, track, transform, scale);
        car.locations = locations;
      }
      const glitch = car.fixes[sampleIndex(car.fixes, time)];
      const repair =
        glitch && time >= glitch.timestampMs && time <= glitch.end ? glitch : undefined;
      if (repair) {
        sampleRoute(
          track,
          main,
          lerp(
            repair.from,
            repair.to,
            (time - repair.timestampMs) / (repair.end - repair.timestampMs),
          ),
        );
        main.distance = 0;
      }
      const nearby = nearbyStop(car.stops, time);
      const placeholder = car.placeholder;
      const stop = nearby?.placeholder === placeholder ? nearby : undefined;
      if (pit.count && (placeholder || main.distance > 0.001)) project(pit, lane, p.x, p.y, dx, dz);
      else lane.distance = Infinity;
      const candidate = car.joins[sampleIndex(car.joins, time)];
      const fork =
        candidate && time >= candidate.timestampMs && time <= candidate.end ? candidate : undefined;
      if (fork) {
        sampleRoute(
          pit,
          lane,
          lerp(fork.from, fork.to, (time - fork.timestampMs) / (fork.end - fork.timestampMs)),
        );
        lane.distance = 0;
      }
      // The lane's tips lie so near the road that a car driving past can measure closer to one.
      const passing =
        main.distance < feedErrorM(scale) * scale &&
        Math.min(lane.along, pit.length - lane.along) < 40 &&
        (lane.distance > 0.3 * scale ||
          (Math.hypot(dx, dz) > 1e-7 &&
            Math.abs(angle(Math.atan2(dx, dz) - lane.yaw)) > 45 * degree));
      const inPit =
        !!fork || placeholder || (!repair && !passing && lane.distance + 0.001 < main.distance);
      const route = inPit ? pit : track;
      const hit = inPit ? lane : main;
      if (!Number.isFinite(hit.distance)) {
        poses.delete(id);
        continue;
      }
      car.route = route;
      car.segment = hit.index;
      car.progress = inPit ? undefined : (main.index + main.fraction) / track.count;
      const y = lerp(
        finite(route.frames[hit.index].point.y),
        finite(route.frames[hit.index + 1].point.y),
        hit.fraction,
      );
      const snap = first || seeking || delta * delta + (car.surface - y) ** 2 > 0.0009;
      car.surface = y;
      car.rawX = p.x;
      car.rawZ = p.y;
      car.frame = frame;
      const lap = driver?.laps.length ? driver.laps[sampleIndex(driver.laps, time)] : undefined;
      if (snap) {
        pose.speed =
          state.locationStatus === "estimated" && lap && lap.lap_duration > 0
            ? lapLength / lap.lap_duration
            : 0;
        car.acceleration = 0;
      }
      controls(
        car,
        state,
        time,
        snap ? 0 : elapsed,
        delta / scale,
        telemetry?.byDriver[id],
        driver,
        metersPerUnit,
      );
      pose.compound =
        driver && lap ? getCurrentStint(driver.stints, lap.lap_number)?.compound : undefined;
      pose.time = input.reducedMotion ? undefined : time / 1000;
      pose.wetness = unit(finite(input.wetness, finite(environment.rainfall)));
      // Lap timing chooses the winding only. Projected position controls every turn
      // of the wheel, so a stopped car cannot creep with the clock.
      let along = main.along;
      if (inPit && pit.length) {
        const mapped = entry.along + (pitSpan * lane.along) / pit.length;
        const correction = mapped - main.along;
        along +=
          (correction - Math.round(correction / lapLength) * lapLength) *
          (fork ? 1 : unit((main.distance - lane.distance - 0.001) / 0.002));
      }
      if (lap || snap || delta > 0)
        pose.distance = finite(wheelDistance(car, along, lapLength, time, lap, snap));
      const direction = Math.hypot(dx, dz) > 1e-7 ? Math.atan2(dx, dz) : hit.yaw;
      const raceStartMs =
        data?.session?.session_type === "Race" ? driver?.laps[0]?.timestampMs : undefined;
      car.line.weight = line
        ? lineWeight(car, time, scale, raceStartMs ?? -Infinity, inPit ? pit.length : undefined)
        : 0;
      const heading = clamp(angle(direction - hit.yaw), -0.6, 0.6) * (1 - car.line.weight);
      const slip =
        clamp((hit.curvature * pose.speed ** 2) / 49, -1, 1) *
        degree *
        unit((pose.speed - 25) / 30);
      const target = hit.yaw + heading * 0.8 * unit((pose.speed - 1) / 8) + slip;
      pose.yaw = target;
      pose.settling = false;
      pose.position.x = repair ? main.x : p.x;
      pose.position.z = repair ? main.z : p.y;
      if (missing && !car.placeholder) pose.speed = pose.throttle = pose.braking = 0;
      if (repair) {
        pose.yaw = main.yaw;
        pose.speed = ((repair.to - repair.from) * 1000) / (repair.end - repair.timestampMs);
      }
      pose.pit = undefined;
      car.locked = false;
      car.advance = 0;
      car.turn = 0;
      const requested = Math.max(1, finite(input.overviewScale, 1));
      // Start shrinking before a tight pit entrance so there is room for both axles to turn.
      const nearEntry = Math.min(
        Math.abs(main.along - entry.along),
        Math.abs(main.along - exit.along),
      );
      pose.scale = pit.count
        ? lerp(1, requested, smooth((Math.min(nearEntry, lapLength - nearEntry) - 20) / 36))
        : requested;
      if (inPit && pitPlan && car.pitState) {
        const before = lane.along;
        const lastLap = driver?.laps.at(-1);
        const finishMs = lastLap ? lastLap.timestampMs + (lastLap.lap_duration || 0) * 1000 : 0;
        pitMotion(
          car,
          pitPlan,
          stop,
          time,
          staleMs,
          scale,
          time >= Math.max(chequeredMs, finishMs),
          fork,
        );
        // Preserve wheel phase on the lane and through a stationary hold.
        if (stop && time >= stop.timestampMs && time <= stop.end) {
          const station = entry.along + (pitSpan * lane.along) / pit.length;
          pose.distance = station + Math.round((pose.distance - station) / lapLength) * lapLength;
        } else pose.distance += lane.along - before;
        pose.scale = 1;
      } else if (
        driver &&
        data?.session?.session_type === "Race" &&
        driver.laps.length &&
        time < driver.laps[0].timestampMs
      ) {
        const rank = driver.positions[0]?.position ?? state.racePosition;
        // The recorded grid need not straddle the route origin. Stagger only
        // across the track and release by speed and lap time, never chunk age.
        const weight =
          smooth(1 - pose.speed / 8) * smooth((driver.laps[0].timestampMs - time) / 1500);
        if (rank && weight > 0) {
          const stagger = scale * (rank % 2 ? 1.6 : -1.6);
          pose.position.x = lerp(p.x, main.x + Math.cos(main.yaw) * stagger, weight);
          pose.position.z = lerp(p.y, main.z - Math.sin(main.yaw) * stagger, weight);
          pose.yaw += angle(main.yaw - pose.yaw) * weight;
        }
      }
      pose.position.x = lerp(pose.position.x, main.x, car.line.weight);
      pose.position.z = lerp(pose.position.z, main.z, car.line.weight);
      if (!interpolate) {
        car.racing =
          raceTrack && !inPit && !missing && state.locationStatus === "live" && car.line.weight > 0;
        car.shift = 0;
      }
      if (!sample && data && car.locations?.length)
        ease(car, time, scale, !!telemetry?.byDriver[id]?.length);
      if (car.racing && !sample && !interpolate && data && trackPlan && transform) {
        group ??= createGroupPlan(track, trackPlan, scale, transform, data, cars, pit, parks);
        group(car, time);
      }
      car.park = data ? parkAt(parks?.get(id), time) : undefined;
      if (line) followLine(car, line, scale);
      if (interpolate) {
        const k = Math.floor(time / 100),
          a = car.solved[k & 1],
          b = car.solved[(k + 1) & 1];
        if (
          a.time === k * 100 &&
          b.time === a.time + 100 &&
          a.placeholder === b.placeholder &&
          a.placeholder === car.placeholder
        ) {
          const t = time / 100 - k;
          pose.distance += lerp(a.shift, b.shift, t);
          if (!a.closed || !b.closed) pose.scale = 1;
          pose.position.x = lerp(a.x, b.x, t);
          pose.position.z = lerp(a.z, b.z, t);
          pose.yaw = a.yaw + angle(b.yaw - a.yaw) * t;
          if (!telemetry?.byDriver[id]?.length && pose.speed > 0 && !car.locked)
            pose.speed = Math.min(115, (Math.hypot(b.x - a.x, b.z - a.z) * 10) / scale);
          if (a.closed === route.closed && b.closed === route.closed) {
            let span = b.along - a.along;
            if (route.closed) span -= Math.round(span / route.length) * route.length;
            if (Math.abs(span) < 50) sampleRoute(route, hit, a.along + span * t);
            car.segment = hit.index;
          }
        }
      }
      active.push(car);
      poses.set(id, pose);
    }
    sizeCars(active, scale);
    for (let i = 0; i < active.length; i++) {
      const car = active[i];
      // The endpoints are already constrained. Reclamping to a different road
      // halfway through a fork would undo interpolation and snap across the divide.
      if (interpolate && car.pose.scale === 1) {
        car.fx = Math.sin(car.pose.yaw);
        car.fz = Math.cos(car.pose.yaw);
        continue;
      }
      footprint(car, scale, trackPlan, pitPlan, interpolate);
      // Two cars on the line are level with each other, however it swings between them.
      car.baseOffset = car.offset - car.line.offset;
    }
    for (let pass = 0; !interpolate && pass < 26; pass++) {
      let moved = false;
      for (let i = 0; i < active.length; i++) {
        for (let j = i + 1; j < active.length; j++) {
          // The plan works from the recorded places, so keep those.
          if (sample && inGroup(active[i], active[j])) continue;
          if (separate(active[i], active[j], scale, pass)) moved = true;
        }
      }
      if (!moved) break;
    }
    if (sample) return poses;
    for (let i = 0; i < active.length; i++) {
      const car = active[i];
      const { pose } = car;

      placeOnRoad(car, scale * pose.scale, trackPlan);
      let curvature = car.route === track ? car.main.curvature : car.pit.curvature;
      if (line && car.route === track)
        curvature = lerp(curvature, line.curvatureAt(car.main.along), car.line.weight);
      dynamics(car, time, car.id, curvature + car.turn, scale, Boolean(input.reducedMotion));
      pose.cameraDistance = cameraPosition
        ? finite(
            Math.hypot(
              cameraPosition.x - pose.position.x,
              cameraPosition.y - pose.position.y,
              cameraPosition.z - pose.position.z,
            ) / scale,
          )
        : 0;
    }
    return poses;
  }

  // Reuse the keys and resolved endpoints between frames. Cost is independent
  // of the replay duration and the result doesn't depend on playback direction.
  const keyTimes = new Float64Array(12).fill(-1);
  const statesAtKey: Record<number, DriverRenderState>[] = [];
  const solvedTimes = [-1, -1];
  let previousData: ReplaySessionData | null | undefined;
  let previousTelemetry: CarTelemetryPayload | null | undefined;
  function update(input: ReplayCarMotionInput3D) {
    const data = input.data;
    if (
      data &&
      Number.isFinite(input.environment.timeMs) &&
      data.session &&
      data.drivers &&
      data.raceControl &&
      data.telemetryByDriver
    ) {
      if (previousData !== data || previousTelemetry !== input.telemetry) {
        chequeredMs =
          data.session.session_type === "Race"
            ? (data.raceControl.find(
                (event) =>
                  event.flag === "CHEQUERED" ||
                  /CHEQUERED FLAG|SESSION FINISHED/i.test(event.message),
              )?.timestampMs ?? Infinity)
            : Infinity;
        keyTimes.fill(-1);
        solvedTimes.fill(-1);
        group = undefined;
        parks = undefined;
        previousData = data;
        previousTelemetry = input.telemetry;
      }
      if (!transform || sessionKey !== data.session.session_key) resolve(input, true);
      if (transform) {
        const { normalization: n, rotation } = transform;
        if (trackPlan)
          parks ??= findParks(data, track, pit, trackPlan, transform, scale, chequeredMs);
        const tick = Math.floor(input.environment.timeMs / 100);
        for (let k = tick - 5; k <= tick + 6; k++) {
          const index = ((k % 12) + 12) % 12;
          const timeMs = k * 100;
          if (keyTimes[index] === timeMs) continue;
          const states = computeDriverStates(data, timeMs, n, input.telemetry);
          for (const id in states) {
            const state = states[id];
            if (state.position) state.position = toReplayPlane(state.position, rotation);
            if (state.direction) state.direction = toReplayPlane(state.direction, rotation);
          }
          resolve(
            {
              ...input,
              driverStates: states,
              environment: { ...input.environment, timeMs },
              overviewScale: 1,
            },
            true,
          );
          for (const car of active) {
            const key = car.keys[index];
            key.timestampMs = timeMs;
            const hit = car.route.closed ? car.main : car.pit;
            key.along = hit.along + car.advance;
            // Averaging the line itself over time would round off every apex.
            key.yaw = angle(car.pose.yaw - hit.yaw - car.line.yaw);
            key.offset = car.offset - car.line.offset;
            key.closed = car.route.closed;
            key.placeholder = car.placeholder;
          }
          statesAtKey[index] = states;
          keyTimes[index] = timeMs;
        }
        // Resolve the field at both ends, so a change of side or route cannot
        // apply the entire separation correction in a single render frame.
        for (let k = tick; k <= tick + 1; k++) {
          const index = k & 1,
            timeMs = k * 100;
          if (solvedTimes[index] === timeMs) continue;
          const driverStates = statesAtKey[((k % 12) + 12) % 12];
          resolve({
            ...input,
            driverStates,
            environment: { ...input.environment, timeMs },
            overviewScale: 1,
          });
          for (const car of active) {
            const key = car.solved[index];
            key.time = timeMs;
            key.x = car.pose.position.x;
            key.z = car.pose.position.z;
            key.yaw = car.pose.yaw;
            key.closed = car.route.closed;
            key.placeholder = car.placeholder;
            key.along = (key.closed ? car.main : car.pit).along;
            key.shift = car.shift;
          }
          solvedTimes[index] = timeMs;
        }
        return resolve(input, false, true);
      }
    }
    return resolve(input);
  }
  function reset() {
    keyTimes.fill(-1);
    solvedTimes.fill(-1);
    group = undefined;
    statesAtKey.length = 0;
    cars.clear();
    poses.clear();
    active.length = 0;
    previousTime = undefined;
  }
  return { update, reset, setTrackPlan };
}
