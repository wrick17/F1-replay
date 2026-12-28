// bun scripts/archive/build-pit-boxes.ts /path/to/full-race-exports
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { CatmullRomCurve3, Vector3 } from "three";
import { buildTrack, toReplayPlane } from "../../src/modules/replay/services/trackBuilder.service";
import type { ReplaySessionData } from "../../src/modules/replay/types/openf1.types";
import {
  projectTrackPosition3D,
  toTrackPoints3D,
} from "../../src/modules/replay/utils/track3d.util";

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];

// Fit a regular row to the maximum number of distinct teams. A queued car can
// supply an earlier stop than its team's box, particularly during double stacks.
function fitRow(stops: Map<string, number[]>, count: number, length: number) {
  const candidates = Array.from(stops.values()).flat();
  let best = -1;
  let start = 0;
  let spacing = 0;
  for (const a of candidates)
    for (const b of candidates) {
      if (b - a < 0.35 * length && b - a < 10 * (count - 1)) continue;
      for (let slots = Math.ceil((b - a) / 40); slots < count; slots++) {
        const step = (b - a) / slots;
        if (step < 13) break;
        for (let left = 0; left + slots < count; left++) {
          const origin = a - left * step;
          if (origin < step / 2 || origin + (count - 0.5) * step > length) continue;
          const used = new Float64Array(count);
          for (const values of stops.values()) {
            let closest = 0,
              slot = 0;
            for (const value of values) {
              const i = Math.round((value - origin) / step);
              if (i < 0 || i >= count) continue;
              const error = Math.abs(value - origin - i * step);
              const score = error < step * 0.32 ? 1 - (0.25 * error) / (step * 0.32) : 0;
              if (score > closest) {
                closest = score;
                slot = i;
              }
            }
            used[slot] = Math.max(used[slot], closest);
          }
          const score = used.reduce((a, b) => a + b, 0);
          if (score > best) {
            best = score;
            start = origin;
            spacing = step;
          }
        }
      }
    }
  if (best < Math.min(count, 4) * 0.75) return null;
  const row = Array.from({ length: count }, () => ({ team: "", along: 0, error: Infinity }));
  for (const [team, values] of stops) {
    const mid = median(values);
    for (const value of [mid, ...values]) {
      const i = Math.round((value - start) / spacing);
      if (!row[i]) continue;
      const target = start + i * spacing;
      const valid = values.filter((v) => Math.abs(v - target) < spacing * 0.32);
      if (!valid.length) continue;
      const along = median(valid);
      const error = Math.abs(along - target);
      if (error < row[i].error) {
        row[i] = { team, along, error };
        break;
      }
    }
  }
  const measured = row.flatMap(({ team, along }, i) => (team ? [{ team, along, i }] : []));
  if (measured.length < 2) return null;
  const meanIndex = measured.reduce((n, t) => n + t.i, 0) / measured.length;
  const mean = measured.reduce((n, t) => n + t.along, 0) / measured.length;
  spacing =
    measured.reduce((n, t) => n + (t.i - meanIndex) * (t.along - mean), 0) /
    measured.reduce((n, t) => n + (t.i - meanIndex) ** 2, 0);
  return {
    start: +(mean - meanIndex * spacing).toFixed(2),
    spacing: +spacing.toFixed(2),
    stops: Object.fromEntries(measured.map((t) => [t.team, +t.along.toFixed(2)])),
  };
}

export async function measurePitBoxes(data: ReplaySessionData) {
  const { normalization, rotation, pitLanePath } = buildTrack(data);
  const path = toTrackPoints3D(
    pitLanePath.map((p) => toReplayPlane(p)),
    false,
  );
  if (path.length < 2) return null;
  const curve = new CatmullRomCurve3(
    path.map((p) => new Vector3(p.x, 0, p.z)),
    false,
    "centripetal",
  );
  const route = Array.from({ length: 201 }, (_, i) => ({
    point: curve.getPointAt(i / 200),
    tangent: curve.getTangentAt(i / 200),
  }));
  const circuit = Bun.file(
    new URL(`../../public/circuits/${data.meeting.circuit_key}.json`, import.meta.url),
  );
  const scale = (await circuit.exists()) ? (await circuit.json()).metersToWorld : 0.0006;
  const length = curve.getLength() / scale;
  const teams = new Set(data.drivers.map((d) => d.team_name).filter(Boolean));
  const stops = new Map<string, number[]>();
  for (const driver of data.drivers) {
    if (!driver.team_name) continue;
    const samples = data.telemetryByDriver[driver.driver_number]?.locations ?? [];
    const events = data.pits.filter((p) => p.driver_number === driver.driver_number);
    for (let i = 0; i < samples.length - 2; i++) {
      const a = samples[i];
      let j = i;
      while (
        j + 1 < samples.length &&
        samples[j + 1].timestampMs - samples[j].timestampMs <= 2000 &&
        Math.hypot(samples[j + 1].x - a.x, samples[j + 1].y - a.y) * normalization.scale <
          1.15 * scale
      )
        j++;
      if (j - i < 2 || samples[j].timestampMs - a.timestampMs < 600) continue;
      const sample = samples[(i + j) >> 1];
      i = j;
      if (
        events.length &&
        !events.some(
          (p) =>
            Math.abs(p.timestampMs - sample.timestampMs) <
            1000 * ((p.lane_duration ?? p.pit_duration ?? 35) + 15),
        )
      )
        continue;
      const p = toReplayPlane(
        {
          x: (sample.x - normalization.offset.x) * normalization.scale,
          y: (sample.y - normalization.offset.y) * normalization.scale,
          z: 0,
        },
        rotation,
      );
      const hit = projectTrackPosition3D({ x: p.x, z: p.y }, route);
      if (!hit || hit.distance > 4 * scale || hit.progress < 0.05 || hit.progress > 0.95) continue;
      const values = stops.get(driver.team_name) ?? [];
      values.push(hit.progress * length);
      stops.set(driver.team_name, values);
    }
  }
  const row = fitRow(stops, teams.size, length);
  if (!row || !data.trackGeometry?.pitLane?.length) return row;
  // Reflection after rotation is its own inverse. Store a point in the
  // recorded coordinate system so sessions with different lane starts agree.
  const point = curve.getPointAt(row.start / length);
  const local = toReplayPlane({ x: point.x, y: point.z, z: 0 }, rotation);
  const anchor = {
    x: +(local.x / normalization.scale + normalization.offset.x).toFixed(2),
    y: +(local.y / normalization.scale + normalization.offset.y).toFixed(2),
  };
  return { ...row, anchor };
}

if (import.meta.main) {
  const directory = process.argv[2];
  if (!directory) throw new Error("Pass a directory of full race exports");
  const references: Record<string, NonNullable<Awaited<ReturnType<typeof measurePitBoxes>>>> = {};
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".json")).sort()) {
    const raw = await Bun.file(join(directory, file)).json();
    const data: ReplaySessionData = raw.data ?? raw;
    if (data.session?.session_name !== "Race") continue;
    const reference = await measurePitBoxes(data);
    const key = `${data.meeting.year}:${data.meeting.circuit_key}`;
    if (reference) references[key] = reference;
    else console.warn("No reliable bay measurements", key);
  }
  // A red-flag queue can fit a convincing but spurious row (Monaco 2024).
  // Leave it to the adjacent-season fallback only when other years agree.
  for (const [key, row] of Object.entries(references)) {
    const peers = Object.keys(references)
      .filter((other) => other !== key && other.endsWith(key.slice(4)))
      .map((other) => references[other].spacing);
    if (peers.length < 2 || Math.max(...peers) > 1.1 * Math.min(...peers)) continue;
    if (Math.abs(row.spacing / median(peers) - 1) > 0.2) {
      console.warn("Discarding outlying pit spacing", key, row.spacing);
      delete references[key];
    }
  }
  await Bun.write(
    new URL("../../src/modules/replay/data/pitBoxes.json", import.meta.url),
    `${JSON.stringify(references, null, 2)}\n`,
  );
}
