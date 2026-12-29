import { computeDriverStates, getNextPositionMs } from "../../src/modules/replay/services/driverState.service";
import { buildTrack, toReplayPlane } from "../../src/modules/replay/services/trackBuilder.service";
import { createReplayCarMotion3D } from "../../src/modules/replay/utils/replayCarMotion3d.util";
import { createReplayPitPlan3D, pitLaneOffset3D } from "../../src/modules/replay/utils/replayPitLane3d.util";
import type { ReplaySessionData } from "../../src/modules/replay/types/openf1.types";
import { describe, expect, test } from "bun:test";
import { buildTrackRibbon3D, cornerKerbSections3D, cleanTrackPoints3D, distanceToTrack3D, getTrackBounds3D, offsetTrackFrame3D, projectTrackPosition3D, spaceKerbFrames3D, selectPitBoxRow3D, smoothTrackAngle3D, terrainHeight3D, terrainRoadClearance3D, trackFootprintIsClear3D, toTrackPoints3D } from "../../src/modules/replay/utils/track3d.util";

describe("3D track geometry", () => {
  test("lowers coarse terrain beneath the entire intersecting road triangle", () => {
    const ground = [{ x: 0, z: 0, y: 0.1 }, { x: 1, z: 0, y: 0.02 }, { x: 0, z: 1, y: 0.04 }];
    const road = [{ x: 0.15, z: 0.3, y: 0.025 }, { x: 0.7, z: 0.3, y: 0.035 }, { x: 0.4, z: 0.34, y: 0.03 }];
    const lowering = terrainRoadClearance3D(ground, road);
    expect(lowering).toBeGreaterThan(0);
    for (let a = 0; a <= 20; a++) for (let b = 0; b <= 20 - a; b++) {
      const weights = [a / 20, b / 20, 1 - (a + b) / 20];
      const x = road.reduce((sum, point, i) => sum + point.x * weights[i], 0);
      const z = road.reduce((sum, point, i) => sum + point.z * weights[i], 0);
      const roadY = road.reduce((sum, point, i) => sum + point.y * weights[i], 0);
      if (x + z <= 1) expect(0.1 * (1 - x - z) + 0.02 * x + 0.04 * z - lowering).toBeLessThan(roadY - 0.000299);
    }
    const lowered = ground.map((point) => ({ ...point, y: point.y - lowering }));
    expect(terrainRoadClearance3D(lowered, road)).toBe(0);
    expect(terrainRoadClearance3D(ground, road.map((point) => ({ ...point, x: point.x + 2 })))).toBe(0);
    expect(terrainRoadClearance3D(lowered, road.map((point) => ({ ...point, y: point.y + 0.018 })))).toBe(0);
  });

  test("paints sustained corners while leaving noisy straights without kerbs", () => {
    const straight = Array.from({ length: 301 }, (_, i) => ({ point: { x: i / 300, z: Math.sin(i * 2) * 0.00001 }, tangent: { x: 1, z: 0 } }));
    expect(cornerKerbSections3D(straight).some(Boolean)).toBe(false);
    const circle = Array.from({ length: 301 }, (_, i) => {
      const angle = i / 300 * Math.PI * 2;
      return { point: { x: Math.cos(angle) * 0.08, z: Math.sin(angle) * 0.08 }, tangent: { x: -Math.sin(angle), z: Math.cos(angle) } };
    });
    expect(cornerKerbSections3D(circle).every(Boolean)).toBe(true);
    expect(buildTrackRibbon3D(straight, 0.0045, 0.0053, 0.001, undefined, cornerKerbSections3D(straight)).indices).toHaveLength(0);
  });

  test("removes the British lap seam overshoot without moving start/finish", () => {
    const points = [
      { x: -1756, z: 1208 }, { x: 1000, z: 2000 }, { x: 1000, z: -1000 },
      { x: -1759, z: 1205 }, { x: -1707, z: 1275 },
    ];
    const cleaned = cleanTrackPoints3D(points, true);
    expect(cleaned).toEqual(points.slice(0, -1));
    expect(points).toHaveLength(5);
    const square = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }, { x: 0, z: 1 }];
    expect(cleanTrackPoints3D(square, true)).toEqual(square);
  });

  test("removes isolated pit source reversals but preserves a sustained hairpin", () => {
    const entry = [{ x: 119, z: -1778 }, { x: 401, z: -1939 }, { x: 287, z: -1770 }, { x: 211, z: -1656 }];
    expect(cleanTrackPoints3D(entry, false)).toEqual([entry[0], entry[2], entry[3]]);
    const spike = [{ x: -90, z: 3075 }, { x: -55, z: 3126 }, { x: -33, z: 3159 }, { x: -50, z: 3134 }, { x: -18, z: 3182 }];
    expect(cleanTrackPoints3D(spike, false)).toEqual([spike[0], spike[1], spike[3], spike[4]]);
    const hairpin = [{ x: 0, z: 0 }, { x: 0, z: 1 }, { x: 0.005, z: 1.05 }, { x: 0.01, z: 1 }, { x: 0.01, z: 0 }];
    expect(cleanTrackPoints3D(hairpin, false)).toEqual(hairpin);
  });

  test("builds upward road bands and rejects folds or faces crossing an excluded interior", () => {
    const frames = [
      { point: { x: 0, z: 0 }, tangent: { x: 0, z: 1 } },
      { point: { x: 0, z: 1 }, tangent: { x: 0, z: 1 } },
    ];
    const ribbon = buildTrackRibbon3D(frames, 0.1, -0.1, 0.001);
    expect(ribbon.indices).toHaveLength(6);
    for (let i = 0; i < ribbon.positions.length; i += 9) {
      const [ax, , az, bx, , bz, cx, , cz] = ribbon.positions.slice(i, i + 9);
      expect((bz - az) * (cx - ax) - (bx - ax) * (cz - az)).toBeGreaterThan(0);
    }
    const clipped = buildTrackRibbon3D(frames, 0.8, 1.2, 0.001,
      ({ x, z }) => Math.hypot(x - 1, z - 0.5) > 0.1);
    expect(clipped.indices.length).toBeGreaterThan(0);
    for (let i = 0; i < clipped.positions.length; i += 3) {
      expect(Math.hypot(clipped.positions[i] - 1, clipped.positions[i + 2] - 0.5)).toBeGreaterThanOrEqual(0.1);
    }
    expect(buildTrackRibbon3D([...frames].reverse(), -0.1, 0.1, 0.001).indices).toHaveLength(0);
  });
  test("retains a continuous kerb through ordinary curves instead of dropping boundary triangles", () => {
    const frames = Array.from({ length: 81 }, (_, index) => {
      const angle = index / 80 * Math.PI;
      return { point: { x: Math.cos(angle), z: Math.sin(angle) }, tangent: { x: -Math.sin(angle), z: Math.cos(angle) } };
    });
    const ribbon = buildTrackRibbon3D(frames, 0.1, 0.12, 0.001,
      ({ x, z }) => Math.hypot(x, z) >= 1.1 - 0.00015);
    let area = 0;
    for (let i = 0; i < ribbon.positions.length; i += 9) {
      const [ax, , az, bx, , bz, cx, , cz] = ribbon.positions.slice(i, i + 9);
      area += ((bz - az) * (cx - ax) - (bx - ax) * (cz - az)) / 2;
    }
    const expected = Math.PI * (1.12 ** 2 - 1.1 ** 2) / 2;
    expect(area).toBeGreaterThan(expected * 0.98);
    expect(new Set(ribbon.sections).size).toBe(80);
  });

  test("spaces every kerb block by its own offset arc length, including the closed seam", () => {
    const source = Array.from({ length: 81 }, (_, index) => {
      const angle = (index / 80) ** 1.7 * Math.PI * 2;
      return { point: { x: Math.cos(angle), z: Math.sin(angle) }, tangent: { x: -Math.sin(angle), z: Math.cos(angle) } };
    });
    const counts: number[] = [];
    for (const offset of [-0.1, 0.1]) {
      const kerb = spaceKerbFrames3D(source, offset);
      counts.push(kerb.blockCount);
      const lengths = Array.from({ length: kerb.blockCount }, () => 0);
      let widthError = 0;
      for (let index = 0; index < kerb.frames.length - 1; index++) {
        const a = offsetTrackFrame3D(kerb.frames[index], offset);
        const b = offsetTrackFrame3D(kerb.frames[index + 1], offset);
        lengths[kerb.blockIndices[index]] += Math.hypot(b.x - a.x, b.z - a.z);
        const inner = offsetTrackFrame3D(kerb.frames[index], offset - 0.0012);
        const outer = offsetTrackFrame3D(kerb.frames[index], offset + 0.0012);
        widthError = Math.max(widthError, Math.abs(Math.hypot(outer.x - inner.x, outer.z - inner.z) - 0.0024));
      }
      expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThan(1e-10);
      expect(Math.abs(lengths[0] - 0.0048)).toBeLessThan(0.00001);
      expect(kerb.blockCount % 2).toBe(0);
      expect(kerb.blockIndices[0]).toBe(0);
      expect(kerb.blockIndices.at(-1)).toBe(kerb.blockCount - 1);
      expect(widthError).toBeLessThan(1e-10);
    }
    expect(counts[1]).toBeGreaterThan(counts[0]);
  });

  test("preserves road height and width through kerb spacing and clipped sloped faces", () => {
    const frames = [
      { point: { x: 0, y: 1, z: 0 }, tangent: { x: 0, y: Math.SQRT1_2, z: Math.SQRT1_2 } },
      { point: { x: 0, y: 2, z: 1 }, tangent: { x: 0, y: Math.SQRT1_2, z: Math.SQRT1_2 } },
    ];
    const left = offsetTrackFrame3D(frames[0], -0.05);
    const right = offsetTrackFrame3D(frames[0], 0.05);
    expect(right.x - left.x).toBeCloseTo(0.1, 10);
    expect(left.y).toBe(1);
    const ribbon = buildTrackRibbon3D(frames, -0.05, 0.05, 0.001, ({ z }) => z >= 0.3);
    expect(ribbon.indices.length).toBeGreaterThan(0);
    let heightError = 0;
    for (let index = 0; index < ribbon.positions.length; index += 3) {
      heightError = Math.max(heightError, Math.abs(ribbon.positions[index + 1] - ribbon.positions[index + 2] - 1.001));
    }
    expect(heightError).toBeLessThan(1e-10);
    const kerb = spaceKerbFrames3D(frames, 0.05, 0.1);
    const lengths = Array.from({ length: kerb.blockCount }, () => 0);
    for (let index = 0; index < kerb.frames.length - 1; index++) {
      const a = offsetTrackFrame3D(kerb.frames[index], 0.05);
      const b = offsetTrackFrame3D(kerb.frames[index + 1], 0.05);
      lengths[kerb.blockIndices[index]] += Math.hypot(b.x - a.x, (b.y ?? 0) - (a.y ?? 0), b.z - a.z);
    }
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThan(1e-10);
    expect(lengths.reduce((sum, value) => sum + value, 0)).toBeCloseTo(Math.SQRT2, 10);
    expect(kerb.frames.at(-1)?.point.y).toBe(2);
  });

  test("does not clip a bridge's kerbs against a different road level", () => {
    const path = [
      { x: -1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 },
      { x: 0, y: 0.02, z: -1 }, { x: 0, y: 0.02, z: 1 },
    ];
    const upperKerb = { x: 0.014, y: 0.02, z: 0 };
    // Small differences between adjacent verges must still clip; only the overpass is independent.
    expect(distanceToTrack3D({ x: 0.014, y: 0.005, z: 0 }, path, false, 0.008)).toBe(0);
    expect(distanceToTrack3D(upperKerb, path, false)).toBe(0);
    expect(distanceToTrack3D({ x: 0, y: 0, z: 0.014 }, path, false, Infinity, [2 / 3, 1])).toBeCloseTo(0.014, 10);
    expect(distanceToTrack3D({ x: 0.014, y: 0.01484, z: 0 }, path, false)).toBe(0);
    expect(distanceToTrack3D(upperKerb, path, false, 0.008)).toBeCloseTo(0.014, 10);
    expect(distanceToTrack3D({ x: 0, y: 0, z: 0.014 }, path, false, 0.008)).toBeCloseTo(0.014, 10);
  });

  test("selects the crossing branch from movement or retained route progress", () => {
    const frames = [
      { point: { x: -1, y: 0, z: 0 }, tangent: { x: 1, y: 0, z: 0 } },
      { point: { x: 1, y: 0, z: 0 }, tangent: { x: 1, y: 0, z: 0 } },
      { point: { x: 0, y: 0.02, z: -1 }, tangent: { x: 0, y: 0, z: 1 } },
      { point: { x: 0, y: 0.02, z: 1 }, tangent: { x: 0, y: 0, z: 1 } },
    ];
    const point = { x: 0, z: 0 };
    expect(projectTrackPosition3D(point, frames, { x: 1, z: 0 })?.point.y).toBe(0);
    expect(projectTrackPosition3D(point, frames, { x: 0, z: 1 })?.point.y).toBe(0.02);
    expect(projectTrackPosition3D(point, frames, undefined, 0.82)?.point.y).toBe(0.02);
    expect(projectTrackPosition3D({ x: 0, z: 0.1 }, frames, undefined, undefined, [2 / 3, 1])?.point.y).toBe(0);
  });

  test("keeps scenery outside complete road segments and leaves the circuit ground level", () => {
    const track = [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 1, z: 1 }];
    expect(distanceToTrack3D({ x: 0.5, z: 0.01 }, track)).toBeCloseTo(0.01);
    expect(distanceToTrack3D({ x: 0.4, z: 0.4 }, track)).toBeCloseTo(0);
    expect(distanceToTrack3D({ x: 0.4, z: 0.4 }, track, false)).toBeCloseTo(0.4);
    expect(distanceToTrack3D({ x: 0, z: 0 }, [])).toBe(Infinity);
    expect(distanceToTrack3D({ x: 1, z: 0 }, [{ x: 0, z: 0 }, { x: 0, z: 0 }])).toBe(1);
    expect(terrainHeight3D(0.5, 0.5, 1)).toBe(0);
    expect(terrainHeight3D(2, 2, 1)).toBeGreaterThan(0);
    const distance = (point: { x: number; z: number }) => distanceToTrack3D(point, track);
    expect(trackFootprintIsClear3D({ x: 0.5, z: -0.1 }, 0, 0.1, 0.25, 0.02, distance)).toBe(false);
    expect(trackFootprintIsClear3D({ x: 0.5, z: -0.2 }, 0, 0.1, 0.2, 0.02, distance)).toBe(true);
  });
  test("keeps the replay orientation and removes only unusable or duplicate points", () => {
    const points = toTrackPoints3D([
      { x: -1, y: -2, z: 7 },
      { x: -1, y: -2, z: 8 },
      { x: 3, y: 4, z: 9 },
      { x: Number.NaN, y: 2, z: 0 },
      { x: -1, y: -2, z: 7 },
    ]);

    expect(points).toEqual([
      { x: -1, z: -2 },
      { x: 3, z: 4 },
    ]);
    expect(getTrackBounds3D(points)).toEqual({
      centerX: 1,
      centerZ: 1,
      width: 4,
      depth: 6,
    });
  });
});


test("steering damps by elapsed time, wraps the shortest way, and snaps on seek", () => {
  const from = Math.PI - 0.1;
  const to = -Math.PI + 0.1;
  const first = smoothTrackAngle3D(from, to, 1 / 60);
  expect(first).toBeGreaterThan(from);
  expect(first - from).toBeLessThan(0.1);
  const twice = smoothTrackAngle3D(first, to, 1 / 60);
  expect(twice).toBeCloseTo(smoothTrackAngle3D(from, to, 1 / 30), 12);
  expect(smoothTrackAngle3D(from, to, 0, true)).toBe(to);
});


test("pit garage rows use clear straight sections and keep a consistent side", () => {
  const frames = Array.from({length:101},(_,i)=>({point:{x:0,z:i*0.002,y:i*0.00001},tangent:{x:0,z:1,y:0.005}}));
  const row=selectPitBoxRow3D(frames,(_frame,side)=>side===1);
  expect(row).toHaveLength(10);
  expect(row.every(bay=>bay.side===1)).toBe(true);
  for(let i=1;i<row.length;i++) expect(row[i].point.z-row[i-1].point.z).toBeCloseTo(0.009,10);
  const compact=selectPitBoxRow3D(frames,(frame,side)=>side===1&&frame.point.z>0.05&&frame.point.z<0.12);
  expect(compact).toHaveLength(10);
  expect(compact[0].spacing).toBeLessThan(0.009);
  expect(compact[0].spacing).toBeGreaterThanOrEqual(0.0065);
  expect(compact.every(bay=>bay.point.z>0.05&&bay.point.z<0.12)).toBe(true);
  expect(selectPitBoxRow3D(frames,()=>false)).toHaveLength(0);
  expect(selectPitBoxRow3D([],()=>true)).toHaveLength(0);
});

test("pit plans place every team, clear the main road and fall back to the standard speed limit", () => {
 const route = (x: number) => Array.from({ length: 101 }, (_, i) => ({ point: { x, z: i * 0.006 }, tangent: { x: 0, z: 1 } }));
 const data = { meeting: { year: 2030, circuit_key: 999 }, drivers: ["Alpha", "Beta", "Gamma"].map(team_name => ({ team_name, team_colour: "ffffff" })) } as ReplaySessionData;
 const plan = createReplayPitPlan3D({ pitRoute: route(0.003), trackRoute: route(0), data, metersToWorld: 0.0006 })!;
 expect(plan.bays.map(bay => bay.teamName).sort()).toEqual(["Alpha", "Beta", "Gamma"]);
 expect(plan.bays.every(bay => !bay.measured)).toBe(true);
 expect(plan.fastLaneOffsetM).toBeCloseTo(6.5);
 expect(plan.speedLimitKmh).toBe(80);
 expect(pitLaneOffset3D(plan, plan.limitStartM)).toBe(0);
 expect(pitLaneOffset3D(plan, (plan.limitStartM + plan.limitEndM) / 2)).toBeCloseTo(plan.fastLaneOffsetM);
});


test("cars at the same recorded location separate and return to the same pose after a seek", () => {
 const trackRoute = Array.from({ length: 101 }, (_, i) => {
  const angle = i * Math.PI * 2 / 100;
  return { point: { x: Math.cos(angle), z: Math.sin(angle) }, tangent: { x: -Math.sin(angle), z: Math.cos(angle) } };
 });
 const motion = createReplayCarMotion3D({ trackRoute, pitRoute: [], metersToWorld: 0.0006 });
 const state = { position: { x: 1, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 }, color: "#ffffff", locationStatus: "live" as const };
 const input = { driverStates: { 1: state, 2: state }, environment: { timeMs: 1000, rainfall: 0 }, overviewScale: 1 };
 const first = structuredClone([...motion.update(input)]);
 expect(Math.hypot(first[0][1].position.x - first[1][1].position.x, first[0][1].position.z - first[1][1].position.z)).toBeGreaterThan(0);
 motion.update({ ...input, environment: { ...input.environment, timeMs: 5000 } });
 const back = [...motion.update(input)];
 for (let i = 0; i < first.length; i++) {
  expect(back[i][1].position.x).toBeCloseTo(first[i][1].position.x, 8);
  expect(back[i][1].position.z).toBeCloseTo(first[i][1].position.z, 8);
 }
});


test("pit anchor keeps race and session boxes at the same ground positions", () => {
 const anchor = { x: 577.27, y: -914.62 };
 const points: [number, number][] = [[-1000, -2000], [3000, -2000], [3000, 2000], [-1000, 2000]];
 const data = { meeting: { year: 2026, circuit_key: 12 }, drivers: ["McLaren", "Mercedes", "Ferrari"].map(team_name => ({ team_name, team_colour: "ffffff" })), trackGeometry: { points, rotation: 0, source: "circuit", pitLane: [[-500, anchor.y], [2500, anchor.y]] } } as unknown as ReplaySessionData;
 const n = buildTrack(data).normalization;
 const route = (start: number, end: number, y: number) => Array.from({ length: 101 }, (_, i) => {
  const rawX = start + (end - start) * i / 100;
  const point = toReplayPlane({ x: (rawX - n.offset.x) * n.scale, y: (y - n.offset.y) * n.scale, z: 0 });
  return { point: { x: point.x, z: point.y }, tangent: { x: 1, z: 0 } };
 });
 const trackRoute = route(-500, 2500, anchor.y + 30);
 const make = (start: number) => createReplayPitPlan3D({ pitRoute: route(start, 2500, anchor.y), trackRoute, data, metersToWorld: n.scale })!;
 const race = make(-500), session = make(-200);
 expect(race.bays).toHaveLength(3);
 for (let i = 0; i < race.bays.length; i++) {
  expect(session.bays[i].teamName).toBe(race.bays[i].teamName);
  expect(session.bays[i].point.x).toBeCloseTo(race.bays[i].point.x, 8);
  expect(session.bays[i].point.z).toBeCloseTo(race.bays[i].point.z, 8);
 }
});

test("cars keep moving on lap timing through a long gap in race positions, in 2D and 3D", () => {
 const radius = 2000, lapMs = 80_000;
 const at = (timestampMs: number) => {
  const angle = timestampMs / lapMs * Math.PI * 2;
  return { driver_number: 1, date: "", timestampMs, x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, z: 0 };
 };
 const zero = (timestampMs: number) => ({ ...at(timestampMs), x: 0, y: 0 });
 const points = Array.from({ length: 200 }, (_, i) => { const { x, y } = at(i * lapMs / 200); return [x, y] as [number, number]; });
 const data = {
  meeting: {}, session: { session_key: 1, session_type: "Race" }, drivers: [{ driver_number: 1, team_name: "Team", team_colour: "ffffff" }],
  telemetryByDriver: { 1: {
   // Real samples for 90 s, nothing, then a short run without a fix.
   locations: [...Array.from({ length: 360 }, (_, i) => at(i * 250)), ...Array.from({ length: 80 }, (_, i) => zero(600_000 + i * 250))],
   positions: [], stints: [], laps: Array.from({ length: 12 }, (_, i) => ({ driver_number: 1, lap_number: i + 1, timestampMs: i * lapMs, date_start: "", lap_duration: lapMs / 1000, is_pit_out_lap: false })),
  } },
  sessionStartMs: 0, sessionEndMs: 1_000_000, teamRadios: [], overtakes: [], weather: [], raceControl: [], pits: [],
  trackGeometry: { points, rotation: 0, source: "circuit" },
 } as unknown as ReplaySessionData;
 const { normalization } = buildTrack(data);
 const trackRoute = Array.from({ length: 201 }, (_, i) => {
  const { x, y } = at(i * lapMs / 200);
  const p = toReplayPlane({ x: (x - normalization.offset.x) * normalization.scale, y: (y - normalization.offset.y) * normalization.scale, z: 0 });
  const angle = i * Math.PI / 100;
  return { point: { x: p.x, z: p.y }, tangent: { x: -Math.sin(angle), z: -Math.cos(angle) } };
 });
 const motion = createReplayCarMotion3D({ trackRoute, pitRoute: [], metersToWorld: 0.0006 });
 const place = (timeMs: number) => {
  const driverStates = computeDriverStates(data, timeMs, normalization);
  expect(driverStates[1].locationStatus).toBe("estimated");
  driverStates[1].position = toReplayPlane(driverStates[1].position!);
  driverStates[1].direction = toReplayPlane(driverStates[1].direction!);
  const pose = motion.update({ driverStates, data, environment: { timeMs, rainfall: 0 } }).get(1)!;
  expect(Math.hypot(pose.position.x - driverStates[1].position.x, pose.position.z - driverStates[1].position.y)).toBeLessThan(0.02);
  return { ...pose.position };
 };
 // Before, during and after the samples without a fix.
 for (const timeMs of [300_000, 610_000, 700_000]) {
  const before = place(timeMs), after = place(timeMs + 3000);
  expect(Math.hypot(after.x - before.x, after.z - before.z)).toBeGreaterThan(0.05);
 }
 // The feed never reports the centre of the map as a race position.
 data.telemetryByDriver[1].locations = [zero(0), zero(60_000), at(64_000)];
 data.telemetryByDriver[1].laps = [];
 expect(computeDriverStates(data, 30_000, normalization)[1]).toMatchObject({ position: null, locationStatus: "unavailable" });
 expect(getNextPositionMs(data, 30_000)).toBe(64_000);
});

/** Two cars on a straight, 100 m from its middle; `x` gives each one's metres along it by time. */
function twoCars(x: (id: number, seconds: number) => number) {
  const drivers = [1, 2].map(driver_number => ({ driver_number, team_colour: "ffffff" }));
  const data = {
    meeting: {}, session: { session_key: 1, session_type: "Race" }, drivers, raceControl: [], pits: [],
    trackGeometry: { points: [[0, 0], [2000, 0], [2000, 200], [0, 200]], rotation: 0 },
    telemetryByDriver: Object.fromEntries(drivers.map(({ driver_number: id }) => [id, {
      locations: Array.from({ length: 141 }, (_, i) => ({
        timestampMs: 3000 + 100 * i, x: 1000 + x(id, (i - 70) / 10), y: 0, z: 0,
      })),
      laps: [{ timestampMs: 0, lap_duration: 60, lap_number: 1 }], positions: [], stints: [],
    }])),
  } as unknown as ReplaySessionData;
  const { normalization } = buildTrack(data);
  const m = normalization.scale;
  const trackRoute = Array.from({ length: 201 }, (_, i) => ({
    point: { x: (i * 10 - 1000) * m, z: 100 * m }, tangent: { x: 1, z: 0 },
  }));
  const side = { divider: [], barrier: [], impact: [], kerb: [], outer: trackRoute.map(() => 10 * m) };
  const motion = createReplayCarMotion3D({ trackRoute, pitRoute: [], metersToWorld: m });
  motion.setTrackPlan({
    samples: trackRoute, pit: [], sides: [side, side],
    racingLine: { offsetAt: () => 0, headingAt: () => 0, curvatureAt: () => 0 },
  } as never);
  return (timeMs: number) => {
    const driverStates = computeDriverStates(data, timeMs, normalization);
    for (const state of Object.values(driverStates)) {
      state.position = toReplayPlane(state.position!);
      state.direction = toReplayPlane(state.direction!);
    }
    const poses = motion.update({ data, driverStates, environment: { timeMs, rainfall: 0 } });
    return [1, 2].map(id => {
      const { position, yaw } = poses.get(id)!;
      return { along: position.x / m, offset: 100 - position.z / m, yaw };
    });
  };
}

test("a car that stops pulls over and stays there, and nobody has to swerve", () => {
  // Car 2 brakes to a halt at 10 s; car 1 comes by at speed two seconds later.
  const cars = twoCars((id, seconds) => id === 1 ? 60 * (seconds - 2) : -8 * Math.min(0, seconds) ** 2);
  const path = Array.from({ length: 101 }, (_, i) => cars(5500 + 100 * i));
  expect(Math.abs(path[100][1].offset)).toBeGreaterThan(5);
  for (const [, stopped] of path.slice(46)) expect(stopped.offset).toBeCloseTo(path[100][1].offset, 1);
  for (let i = 1; i < path.length; i++) {
    expect(Math.abs(path[i][1].offset - path[i - 1][1].offset)).toBeLessThan(0.3);
    expect(Math.abs(path[i][0].offset)).toBeLessThan(0.1);
  }
  expect(cars(8000)).toEqual(path[25]);
});

test("a car pulls out once to pass a slower car, holds the side until clear and retraces it on seek", () => {
  const cars = twoCars((id, seconds) => seconds * (id === 1 ? 60 : 50));
  function positions(timeMs: number) {
    const [passer, passed] = cars(timeMs);
    expect(passed.offset).toBeCloseTo(0, 8);
    return passer;
  }
  const path = Array.from({ length: 81 }, (_, i) => positions(6000 + 100 * i));
  expect(path[0].offset).toBeCloseTo(0);
  expect(path[80].offset).toBeCloseTo(0);
  expect(Math.abs(path[25].offset)).toBeGreaterThan(0.5);
  expect(Math.abs(path[40].offset)).toBeGreaterThan(2);
  for (let i = 1; i < path.length; i++) {
    const change = (path[i].offset - path[i - 1].offset) * Math.sign(path[40].offset);
    expect(Math.abs(change)).toBeLessThan(0.25);
    expect(i <= 40 ? change : -change).toBeGreaterThan(-1e-8);
  }
  expect((path[25].yaw - Math.PI / 2) * path[25].offset).toBeGreaterThan(0);
  expect(positions(8500)).toEqual(path[25]);
  expect(positions(10000)).toEqual(path[40]);
});

test("a car that noses ahead for a moment in the recording is not shown passing", () => {
  // Car 1 closes in, leads by 0.8 m at 10 s and drops back.
  const gap = (seconds: number) => 0.8 - 12 * seconds ** 2 / (1 + Math.abs(seconds));
  const recorded = (id: number, seconds: number) => 60 * seconds + (id === 1 ? gap(seconds) : 0);
  const cars = twoCars(recorded);
  for (let timeMs = 7000; timeMs <= 13_000; timeMs += 100) {
    const places = cars(timeMs).map(({ along }) => along);
    expect(places[1] - places[0]).toBeGreaterThan(0);
    for (const id of [1, 2])
      expect(Math.abs(places[id - 1] - recorded(id, timeMs / 1000 - 10))).toBeLessThan(8);
  }
});
