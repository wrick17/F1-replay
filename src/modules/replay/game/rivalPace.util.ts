import { buildTrack, toReplayPlane } from "../services/trackBuilder.service";
import type { CarTelemetryPayload } from "../types/carTelemetry.types";
import type { ReplaySessionData, ReplayTelemetry } from "../types/openf1.types";
import { isPlaceholder } from "../utils/telemetry.util";
import type { GameStart, GameTrack, TrackPlace } from "./game.types";
import { carLimits } from "./vehicle.util";

export type RivalSource = {
  data: ReplaySessionData | null;
  telemetry: CarTelemetryPayload | null;
  timeMs: number;
  wetness: number;
};

// At the dry end of a rainy session the field can still race on slicks. On intermediates
// about 78% of dry grip fits clean stints in Melbourne, Silverstone and São Paulo.
const INTERMEDIATE = 0.7;

const compound = (stints: ReplayTelemetry["stints"], lap: number) =>
  stints.find((s) => s.lap_start <= lap && lap <= s.lap_end)?.compound;

/** Rain can start while the field is still on slicks, or stop long before the track dries. */
export function trackWetness({ data, timeMs, wetness }: RivalSource) {
  const conditions: number[] = [];
  for (const { laps, stints } of Object.values(data?.telemetryByDriver ?? {})) {
    const lap = laps.find(
      (l) => l.timestampMs <= timeMs && timeMs < l.timestampMs + 1000 * (l.lap_duration || 180),
    );
    if (!lap) continue;
    const tyre = compound(stints, lap.lap_number);
    if (tyre === "WET") conditions.push(1);
    else if (tyre === "INTERMEDIATE") conditions.push(INTERMEDIATE);
    else if (tyre && /^(SOFT|MEDIUM|HARD)$/.test(tyre)) conditions.push(wetness * 0.3);
  }
  return conditions.length ? median(conditions) : wetness * INTERMEDIATE;
}

const median = (values: number[]) => {
  values.sort((a, b) => a - b);
  return values.length ? values[values.length >> 1] : 0;
};

const cleanLaps = ({ data, timeMs, wetness }: RivalSource) => {
  const excluded = new Set<number>();
  let safetyCar = false;
  const slow: [number, number][] = [];
  let since = 0;
  for (const event of data?.raceControl ?? []) {
    if (/YELLOW|RED/.test(event.flag ?? "") && event.lap_number) excluded.add(event.lap_number);
    if (/SAFETY CAR DEPLOYED/.test(event.message)) {
      safetyCar = true;
      since = event.timestampMs;
    } else if (safetyCar && /SAFETY CAR (IN THIS LAP|ENDING)|GREEN FLAG/.test(event.message)) {
      slow.push([since, event.timestampMs]);
      if (event.lap_number) excluded.add(event.lap_number);
      safetyCar = false;
    }
  }
  if (safetyCar) slow.push([since, Infinity]);
  const pits = new Set(data?.pits.map((p) => `${p.driver_number}:${p.lap_number}`));
  const candidates = Object.values(data?.telemetryByDriver ?? {}).flatMap(({ laps }) =>
    laps.filter(
      (lap, i) =>
        lap.lap_number > 1 &&
        lap.lap_duration > 0 &&
        !lap.is_pit_out_lap &&
        !laps[i + 1]?.is_pit_out_lap &&
        !pits.has(`${lap.driver_number}:${lap.lap_number}`) &&
        !excluded.has(lap.lap_number) &&
        !slow.some(
          ([a, b]) => lap.timestampMs < b && lap.timestampMs + lap.lap_duration * 1000 > a,
        ),
    ),
  );
  // On a drying track, a nearby lap on slicks can be much faster than a representative
  // wet lap. Full wets often only see safety-car laps, so keep intermediates as a fallback.
  const wet =
    wetness >= INTERMEDIATE
      ? candidates.filter((lap) => {
          const tyre = compound(
            data?.telemetryByDriver[lap.driver_number]?.stints ?? [],
            lap.lap_number,
          );
          return tyre === "INTERMEDIATE" || tyre === "WET";
        })
      : [];
  const pool = wet.length ? wet : candidates;
  const best = Math.min(...pool.map((l) => l.lap_duration));
  const nearest = new Map<number, ReplayTelemetry["laps"]>();
  const age = (lap: ReplayTelemetry["laps"][number]) =>
    Math.abs(lap.timestampMs + 500 * lap.lap_duration - timeMs);
  for (const lap of pool.sort((a, b) => age(a) - age(b))) {
    if (lap.lap_duration > best * (wetness ? 1.35 : 1.13)) continue;
    const laps = nearest.get(lap.driver_number) ?? [];
    if (laps.length < 5) laps.push(lap);
    nearest.set(lap.driver_number, laps);
  }
  return nearest;
};

/** A few adjacent laps, sampled by road distance so braking zones do not move with lap time. */
export function createPace(
  track: GameTrack,
  starts: GameStart[],
  source: RivalSource,
  metersToWorld: number,
) {
  const { data, telemetry, wetness } = source;
  const { lengthM, racingLine } = track;
  const count = Math.ceil(lengthM / 5);
  const step = lengthM / count;
  const clean = cleanLaps(source);
  const map = data && buildTrack(data);
  const traces = starts.map(({ driver }) => {
    const laps = clean.get(driver) ?? [];
    const seconds = median(laps.map((l) => l.lap_duration));
    const bins = Array.from({ length: count }, () => [] as number[]);
    const samples = telemetry?.byDriver[driver] ?? [];
    const locations = data?.telemetryByDriver[driver]?.locations ?? [];
    let previous: TrackPlace | undefined;
    let time = 0;
    let index = 0;
    if (map)
      for (const point of locations) {
        const t = point.timestampMs;
        if (
          isPlaceholder(point) ||
          !laps.some(
            (l) =>
              l.timestampMs <= t &&
              t < l.timestampMs + l.lap_duration * 1000 &&
              l.lap_duration < seconds * 1.055,
          )
        )
          continue;
        const { normalization: n, rotation } = map;
        const p = toReplayPlane(
          { x: (point.x - n.offset.x) * n.scale, y: (point.y - n.offset.y) * n.scale, z: 0 },
          rotation,
        );
        const place = track.project(
          p.x / metersToWorld,
          p.y / metersToWorld,
          t - time < 1000 ? previous : undefined,
        );
        if (Math.abs(place.offsetM) > track.halfWidthM + 5) continue;
        if (previous && t > time && t - time < 1000) {
          const start = previous.alongM;
          const distance = (place.alongM - start + lengthM) % lengthM;
          const gps = (distance * 1000) / (t - time);
          if (gps > 5 && gps < 115) {
            for (let i = Math.ceil(start / step); i * step < start + distance; i++) {
              const when = time + ((t - time) * (i * step - start)) / distance;
              while (index + 1 < samples.length && samples[index + 1].timestampMs <= when) index++;
              const a = samples[index],
                b = samples[index + 1];
              const speed =
                a && b && a.timestampMs <= when && b.timestampMs - a.timestampMs < 1200
                  ? (a.speed +
                      ((b.speed - a.speed) * (when - a.timestampMs)) /
                        (b.timestampMs - a.timestampMs)) /
                    3.6
                  : gps;
              if (speed > 6 && speed < 105) bins[i % count].push(speed);
            }
          }
        }
        previous = place;
        time = t;
      }
    return { driver, seconds, speed: bins.map(median) };
  });
  const field = median(traces.map((t) => t.seconds).filter(Boolean));
  const average = Array.from({ length: count }, (_, i) =>
    median(traces.map((t) => t.speed[i]).filter(Boolean)),
  );
  const turn = Float64Array.from({ length: count }, (_, i) =>
    Math.abs(racingLine.curvatureAt(i * step)),
  );
  const path = Array.from({ length: count }, (_, i) =>
    track.pointAt(i * step, racingLine.offsetAt(i * step)),
  );
  const lengths = path.map((p, i) => {
    const q = path[(i + 1) % count];
    return Math.hypot(q.x - p.x, q.z - p.z);
  });
  const limit = turn.map((k) => {
    let lo = 5,
      hi = 94;
    for (let j = 0; j < 12; j++) {
      const v = (lo + hi) / 2;
      if (v * v * k < 0.91 * carLimits.grip(v, wetness)) lo = v;
      else hi = v;
    }
    return lo;
  });
  return new Map(
    traces.map(({ driver, speed, seconds }) => {
      const target = seconds || field;
      const raw = speed.map((v, i) => {
        const fallback = average[i] ? (average[i] * field) / target : limit[i];
        return v && average[i]
          ? 0.7 * Math.max(fallback * 0.83, Math.min(v, fallback * 1.17)) + 0.3 * fallback
          : fallback;
      });
      const smooth = raw.map(
        (v, i) => (raw[(i + count - 1) % count] + 2 * v + raw[(i + 1) % count]) / 4,
      );
      const profile = new Float64Array(count);
      // Propagate braking distances backwards, then the available power forwards, across the seam.
      // Fit the clean lap time while preserving the shape of each driver's speed trace.
      // A wet track can rule out even the field's slowest dry lap. Keep the relative pace
      // instead of pinning every driver to exactly the same physical limit.
      let lo = 0.65,
        hi = 1.2;
      let wanted = target;
      for (let pass = -1; pass < 10; pass++) {
        const scale = pass < 0 ? hi : (lo + hi) / 2;
        for (let i = 0; i < count; i++) profile[i] = Math.min(limit[i], smooth[i] * scale);
        for (const sign of [-1, 1])
          for (let n = 0; n < 2 * count; n++) {
            const i = (2 * count + n * sign) % count,
              j = (i + sign + count) % count;
            if (profile[j] <= profile[i]) continue;
            const v = profile[i],
              grip = carLimits.grip(v, wetness);
            const lateral = turn[i] * v * v;
            const spare = Math.sqrt(Math.max(0, grip * grip - lateral * lateral));
            const accel =
              sign < 0
                ? Math.min(carLimits.brake, spare) * 0.9 + carLimits.drag(v)
                : Math.min(carLimits.drive(v, grip), spare) - carLimits.drag(v);
            profile[j] = Math.min(
              profile[j],
              Math.sqrt(v * v + 2 * lengths[sign < 0 ? j : i] * accel),
            );
          }
        const duration = profile.reduce((sum, v, i) => sum + lengths[i] / v, 0);
        if (pass < 0) {
          if (field && duration > field * 0.99)
            wanted = Math.max(target, duration * (1.015 + (target - field) / field));
          continue;
        }
        if (duration > wanted) lo = scale;
        else hi = scale;
      }
      return [
        driver,
        {
          seconds: target,
          at: (alongM: number) => {
            const at = alongM / step,
              i = Math.floor(at) % count;
            return profile[i] + (profile[(i + 1) % count] - profile[i]) * (at - Math.floor(at));
          },
        },
      ] as const;
    }),
  );
}
