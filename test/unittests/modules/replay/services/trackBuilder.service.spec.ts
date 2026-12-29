import { describe, expect, it } from "bun:test";
import { computeDriverStates } from "modules/replay/services/driverState.service";
import { buildTrack, buildTrackGeometry, rotateTrackPoint, toReplayPlane } from "modules/replay/services/trackBuilder.service";
import { toPoint2D } from "modules/replay/utils/geometry.util";
import type { ReplaySessionData } from "modules/replay/types/openf1.types";

const sample = (driverNumber: number) => Array.from({ length: 100 }, (_, i) => ({
  driver_number: driverNumber, timestampMs: 1000 + i * 240, date: "",
  x: Math.cos(i * Math.PI / 50) * 2000, y: Math.sin(i * Math.PI / 50) * 1000, z: 100,
}));
const fixture = (): ReplaySessionData => ({
  meeting: {} as ReplaySessionData["meeting"], session: {} as ReplaySessionData["session"],
  drivers: [2, 1].map((driver_number) => ({ driver_number, full_name: `Driver ${driver_number}`, name_acronym: `DR${driver_number}`, team_name: "Team", team_colour: "ffffff", headshot_url: null })),
  telemetryByDriver: Object.fromEntries([2, 1].map((driver_number) => [driver_number, {
    locations: sample(driver_number), positions: [], stints: [],
    laps: [{ driver_number, lap_number: 2, timestampMs: 1000, date_start: "", lap_duration: 24, is_pit_out_lap: false }],
  }])),
  sessionStartMs: 1000, sessionEndMs: 25000, teamRadios: [], overtakes: [], weather: [], raceControl: [], pits: [],
});

describe("track geometry", () => {
  it("uses one complete lap independent of driver order and skips pit or incomplete laps", () => {
    const data = fixture();
    data.telemetryByDriver[2].locations.forEach((p) => { p.x += 500; });
    const geometry = buildTrackGeometry(data);
    expect(geometry?.source).toBe("lap");
    expect(geometry?.points).toHaveLength(100);
    expect(geometry?.points[0]).toEqual([2000, 0]);
    data.drivers.reverse();
    expect(buildTrackGeometry(data)).toEqual(geometry);
    data.telemetryByDriver[1].laps[0].is_pit_out_lap = true;
    expect(buildTrackGeometry(data)?.points[0]).toEqual([2500, 0]);
    data.telemetryByDriver[2].locations.splice(40, 15);
    expect(buildTrackGeometry(data)).toBeUndefined();
  });

  it("rejects discontinuities, missing endpoints and pit entry laps instead of drawing chords", () => {
    for (const corrupt of [
      (d: ReplaySessionData) => { d.telemetryByDriver[1].locations[40].x = 999999; },
      (d: ReplaySessionData) => { d.telemetryByDriver[1].locations.splice(0, 20); },
      (d: ReplaySessionData) => { d.telemetryByDriver[1].locations.splice(80); },
      (d: ReplaySessionData) => { d.telemetryByDriver[1].locations[40].y = Number.NaN; },
      (d: ReplaySessionData) => { d.pits.push({ driver_number: 1, lap_number: 2 } as ReplaySessionData["pits"][number]); },
    ]) {
      const data = fixture();
      delete data.telemetryByDriver[2];
      corrupt(data);
      expect(buildTrack(data).trackPath).toEqual([]);
    }
  });

  it("keeps canonical geometry identical across sessions and aligns rotated driver coordinates", () => {
    const data = fixture();
    data.trackGeometry = { points: [[2000, 0], [0, 1000], [-2000, 0], [0, -1000]], rotation: 280, source: "circuit" };
    const track = buildTrack(data);
    const driver = computeDriverStates(data, 1000, track.normalization)[1];
    expect(rotateTrackPoint(driver.position!, track.rotation)).toEqual({ ...track.trackPath[0], z: driver.position!.z });
    data.telemetryByDriver = new Proxy({}, { ownKeys: () => { throw new Error("canonical track must not scan telemetry"); } });
    data.session.session_name = "Qualifying";
    data.drivers.reverse();
    expect(buildTrack(data).trackPath).toEqual(track.trackPath);
    expect(track.trackPath[0]).toEqual(track.trackPath.at(-1));
  });
});

it("places a circuit's corners on its road and leaves out those of another layout", async () => {
  const { default: circuits } = await import("modules/replay/data/circuitCorners.json");
  const corners = circuits["2"];
  const data = fixture();
  data.meeting = { ...data.meeting, circuit_key: 2 };
  data.trackGeometry = { points: corners.map(({ x, y }): [number, number] => [x, y]), rotation: 92, source: "circuit" };
  const track = buildTrack(data);
  expect(track.corners).toHaveLength(18);
  expect(track.corners[8]).toMatchObject({ turn: "9", name: "Copse" });
  expect(track.corners[8].x).toBeCloseTo(track.trackPath[8].x, 9);
  expect(track.corners[8].y).toBeCloseTo(track.trackPath[8].y, 9);
  data.trackGeometry.points = data.trackGeometry.points.slice(0, 8);
  expect(buildTrack(data).corners.map(({ turn }) => turn)).not.toContain("15");
});

it("retains a past measured driver location during gaps and after the feed ends, without inventing a future position", () => {
  const data = fixture();
  data.telemetryByDriver[1].locations = [sample(1)[0], { ...sample(1)[0], timestampMs: 20000, x: -2000 }];
  const normalization = buildTrack(data).normalization;
  expect(computeDriverStates(data, 500, normalization)[1]).toMatchObject({ position: null, locationStatus: "unavailable" });
  expect(computeDriverStates(data, 1000, normalization)[1].locationStatus).toBe("live");
  expect(computeDriverStates(data, 10000, normalization)[1]).toMatchObject({
    position: computeDriverStates(data, 1000, normalization)[1].position, locationStatus: "stale",
  });
  expect(computeDriverStates(data, 100000, normalization)[1]).toMatchObject({
    position: computeDriverStates(data, 20000, normalization)[1].position, locationStatus: "stale",
  });
});

it("moves cars from bounded lap timing during a substantial location-feed gap", () => {
  const data = fixture();
  data.sessionStartMs = 0;
  data.trackGeometry = {
    points: [
      [1000, 1000],
      [0, 1000],
      [0, 0],
      [1000, 0],
    ],
    rotation: 0,
    source: "circuit",
  };
  data.telemetryByDriver[1].locations = [
    { ...sample(1)[0], timestampMs: 800_000, x: 0, y: 0, z: 0 },
    { ...sample(1)[0], timestampMs: 805_000, x: 250, y: 0, z: 0 },
    { ...sample(1)[0], timestampMs: 880_000, x: 0, y: 0, z: 0 },
    { ...sample(1)[0], timestampMs: 3_420_060, x: 0, y: 0, z: 0 },
  ];
  data.telemetryByDriver[1].laps = [
    {
      driver_number: 1,
      lap_number: 10,
      timestampMs: 800_000,
      date_start: "",
      lap_duration: 80,
      is_pit_out_lap: false,
    },
    {
      driver_number: 1,
      lap_number: 11,
      timestampMs: 965_616,
      date_start: "",
      lap_duration: 78.223,
      is_pit_out_lap: false,
    },
    {
      driver_number: 1,
      lap_number: 12,
      timestampMs: 1_043_839,
      date_start: "",
      lap_duration: 80,
      is_pit_out_lap: false,
    },
  ];
  const normalization = buildTrack(data).normalization;
  const first = computeDriverStates(data, 993_000, normalization)[1];
  const second = computeDriverStates(data, 996_000, normalization)[1];

  expect(first.locationStatus).toBe("estimated");
  expect(second.locationStatus).toBe("estimated");
  expect(second.position).not.toEqual(first.position);
  expect(second.position!.y).toBeGreaterThan(first.position!.y);

  data.telemetryByDriver[1].laps[1].is_pit_out_lap = true;
  expect(computeDriverStates(data, 993_000, normalization)[1].locationStatus).toBe("stale");
  data.telemetryByDriver[1].laps[1].is_pit_out_lap = false;
  data.telemetryByDriver[1].laps[1].lap_duration = 600;
  expect(computeDriverStates(data, 993_000, normalization)[1].locationStatus).toBe("stale");
  data.telemetryByDriver[1].laps[1].lap_duration = 78.223;
  data.pits = [{ driver_number: 1, lap_number: 11 } as ReplaySessionData["pits"][number]];
  expect(computeDriverStates(data, 993_000, normalization)[1].locationStatus).toBe("stale");
  data.pits = [];
  data.raceControl = [
    {
      timestampMs: 990_000,
      category: "Flag",
      flag: "RED",
      scope: "Track",
      message: "RED FLAG",
    } as ReplaySessionData["raceControl"][number],
  ];
  expect(computeDriverStates(data, 993_000, normalization)[1].locationStatus).toBe("stale");
  data.raceControl.push({
    timestampMs: 991_000,
    category: "SessionStatus",
    message: "SESSION RESUMED",
  } as ReplaySessionData["raceControl"][number]);
  expect(computeDriverStates(data, 993_000, normalization)[1].locationStatus).toBe("estimated");
});

it("extracts a continuous measured pit traversal and rejects a gap or a route that never rejoins", async () => {
  const { buildPitLaneGeometry } = await import("modules/replay/services/trackBuilder.service");
  const data = fixture();
  data.trackGeometry = { points: [[0, 0], [1000, 0], [1000, 1000], [0, 1000]], rotation: 90, source: "circuit" };
  const locations = Array.from({ length: 60 }, (_, i) => ({ ...sample(1)[0], timestampMs: i * 500,
    x: 100 + (i > 25 && i < 30 ? 25 : i) * 10, y: i < 10 || i >= 50 ? 0 : -40, z: 0 }));
  data.telemetryByDriver[1].locations = locations;
  data.pits = [{ driver_number: 1, timestampMs: 20000, pit_duration: 20 } as ReplaySessionData["pits"][number]];
  const pitLane = buildPitLaneGeometry(data);
  expect(pitLane.length).toBeGreaterThan(8);
  expect(pitLane[0][1]).toBe(0);
  expect(pitLane.at(-1)![1]).toBe(0);
  expect(pitLane.some((point) => point[1] === -40)).toBe(true);
  data.pits = [];
  data.telemetryByDriver[1].laps = [{ ...data.telemetryByDriver[1].laps[0], timestampMs: 20000, is_pit_out_lap: true }];
  expect(buildPitLaneGeometry(data)).toEqual(pitLane);
  data.trackGeometry.pitLane = pitLane;
  expect(buildTrack(data).pitLanePath).toHaveLength(pitLane.length);
  data.telemetryByDriver[1].locations = locations.filter((point) => point.timestampMs < 10000 || point.timestampMs > 15000);
  expect(buildPitLaneGeometry(data)).toEqual([]);
  data.telemetryByDriver[1].locations = locations.slice(0, 45);
  expect(buildPitLaneGeometry(data)).toEqual([]);
  data.telemetryByDriver[1].locations = locations.map((point, index) => ({ ...point, x: 100 + index * 10 }));
  expect(buildPitLaneGeometry(data)).toEqual([]); // a normal racing-line deviation without a stop

});

it("corrects only a small translated coordinate origin and keeps rejecting changed layouts", async () => {
  const { alignTrackReference } = await import("modules/replay/services/trackBuilder.service");
  const circuit: Array<[number, number]> = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  const anchors: Array<[number, number]> = circuit.map(([x, y]) => [x - 20, y - 20]);
  const shift = alignTrackReference(anchors, circuit);
  expect(shift?.x).toBeCloseTo(20, 2);
  expect(shift?.y).toBeCloseTo(20, 2);
  expect(alignTrackReference(circuit, circuit)).toEqual({ x: 0, y: 0 });
  expect(alignTrackReference(anchors.map(([x, y]) => [x - 200, y]), circuit)).toBeNull();
  expect(alignTrackReference([[0, 0], [1000, 0], [800, 800], [0, 1000]], circuit)).toBeNull();
  expect(alignTrackReference([], circuit)).toBeNull();
});

it("confines a prior-year translation to that reference's pit lane, leaving current cars and archived pits in their own frame", async () => {
  const { default: references } = await import("modules/replay/data/pitLanes.json");
  const { alignTrackReference } = await import("modules/replay/services/trackBuilder.service");
  const { normalizePositions } = await import("modules/replay/utils/telemetry.util");
  const reference = references["2025:149"];
  const anchors = reference.anchors as Array<[number, number]>;
  const extent = 1 / normalizePositions(anchors.map(([x, y]) => ({ x, y, z: 0 }))).scale;
  const points: Array<[number, number]> = anchors.map(([x, y]) => [x + extent * 0.02, y + extent * 0.02]);
  const shift = alignTrackReference(anchors, points)!;
  expect(Math.hypot(shift.x, shift.y)).toBeGreaterThan(extent * 0.015);
  const data = fixture();
  data.meeting = { ...data.meeting, circuit_key: 149, year: 2026 };
  data.trackGeometry = { points, pitLane: points.slice(0, 3), source: "circuit", rotation: 0 };
  const baseline = normalizePositions(points.map(([x, y]) => ({ x, y, z: 0 })));
  data.telemetryByDriver[1].locations = [{ ...sample(1)[0], x: points[0][0], y: points[0][1], z: 0 }];
  const track = buildTrack(data);
  expect(track.normalization.offset).toEqual(baseline.offset);
  expect(track.pitLanePath).toEqual(baseline.normalized.slice(0, 3).map((point) => ({ ...point, z: 0 })));
  expect(computeDriverStates(data, 1000, track.normalization)[1].position).toEqual(baseline.normalized[0]);
  delete data.trackGeometry.pitLane;
  const withPriorPit = buildTrack(data);
  expect(withPriorPit.normalization.offset).toEqual(baseline.offset);
  expect(withPriorPit.pitLanePath[0]).toEqual({
    x: (reference.points[0][0] + shift.x - baseline.offset.x) * baseline.scale,
    y: (reference.points[0][1] + shift.y - baseline.offset.y) * baseline.scale,
    z: 0,
  });
  data.meeting.year = 2025;
  data.trackGeometry.pitLane = reference.points.slice(0, 3) as Array<[number, number]>;
  const sameYear = buildTrack(data);
  expect(sameYear.normalization.offset.x).toBeCloseTo(baseline.offset.x - shift.x, 8);
  expect(sameYear.normalization.offset.y).toBeCloseTo(baseline.offset.y - shift.y, 8);
  expect(sameYear.pitLanePath[0]).toEqual(withPriorPit.pitLanePath[0]);
});

it("derives car heading from the replay cursor even after a backward seek", () => {
  const data = fixture();
  data.telemetryByDriver[1].locations = [
    { ...sample(1)[0], timestampMs: 1000, x: 0, y: 0, z: 10 },
    { ...sample(1)[0], timestampMs: 1500, x: 100, y: 0, z: 20 },
    { ...sample(1)[0], timestampMs: 2000, x: 100, y: 100, z: 30 },
  ];
  const normalization = { scale: 1, offset: { x: 0, y: 0, z: 0 } };
  const endDirection = computeDriverStates(data, 2000, normalization)[1].direction!;
  expect(endDirection.y).toBeGreaterThan(0);
  expect(endDirection.y).toBeGreaterThan(Math.abs(endDirection.x));
  expect(computeDriverStates(data, 1500, normalization)[1].direction).toMatchObject({
    x: expect.any(Number),
    y: expect.any(Number),
  });
  expect(computeDriverStates(data, 1500, normalization)[1].direction!.x).toBeGreaterThan(0);
  expect(computeDriverStates(data, 1500, normalization)[1].direction!.y).toBeGreaterThan(0);
  expect(computeDriverStates(data, 999, normalization)[1].direction).toBeUndefined();
  expect(computeDriverStates(data, 10000, normalization)[1].direction).toBeUndefined();
});


it("maps north higher in 2D and to smaller z in 3D", () => {
  const north = toReplayPlane({ x: 0.2, y: 0.7, z: 0 });
  const south = toReplayPlane({ x: 0.2, y: 0.3, z: 0 });
  expect(north.y).toBeLessThan(south.y);
  expect(toPoint2D(north).y).toBeLessThan(toPoint2D(south).y);
});
