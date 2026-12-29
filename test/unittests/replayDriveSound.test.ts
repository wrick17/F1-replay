import { expect, test } from "bun:test";
import { createMixPlan, dopplerAt, levelAt, VOICES } from "../../src/modules/replay/audio/mixPlan.util";
import type { AudioCar, AudioFrame } from "../../src/modules/replay/audio/audio.types";
import { trackWetness } from "../../src/modules/replay/game/rivalPace.util";
import { NO_INPUT } from "../../src/modules/replay/game/game.types";
import { createVehicle, readGround, stepVehicle } from "../../src/modules/replay/game/vehicle.util";

const body = { x: 0, z: 0, yaw: 0, vx: 0, vz: 0, yawRate: 0 };
const ground = readGround(["road", "road", "road", "road"], 0, 0, { front: 0, rear: 0, resist: 0, slope: 0 });

test("a stationary car stays still and starts at idle revs", () => {
  const car = createVehicle(body);
  expect(car.rpm).toBeGreaterThanOrEqual(4000);
  for (let i = 0; i < 2400; i++) stepVehicle(car, NO_INPUT, ground, true, 1 / 240);
  expect(Math.hypot(car.x, car.z, car.vx, car.vz, car.yawRate)).toBe(0);
});

test("straight-line acceleration, top speed and braking stay within physical bounds", () => {
  const car = createVehicle(body);
  let hundred = 0;
  for (let i = 0; i < 240 * 60; i++) {
    stepVehicle(car, { ...NO_INPUT, throttle: 1 }, ground, true, 1 / 240);
    if (!hundred && car.vz >= 100 / 3.6) hundred = (i + 1) / 240;
  }
  expect(hundred).toBeGreaterThan(1.8);
  expect(hundred).toBeLessThan(4);
  expect(car.vz * 3.6).toBeGreaterThan(315);
  expect(car.vz * 3.6).toBeLessThan(345);
  expect(Math.abs(car.x)).toBeLessThan(0.01);
  const start = car.z;
  for (let i = 0; i < 240 * 6 && car.vz > 0.2; i++) stepVehicle(car, { ...NO_INPUT, brake: 1 }, ground, true, 1 / 240);
  expect(car.vz).toBeLessThan(0.2);
  expect(car.z - start).toBeLessThan(200);
});

test("wet road reduces available tyre grip", () => {
  const wet = readGround(["road", "road", "road", "road"], 0, 1, { front: 0, rear: 0, resist: 0, slope: 0 });
  expect(wet.front).toBeLessThan(ground.front);
  expect(wet.rear).toBeLessThan(ground.rear);
});

test("audio falls with distance, Doppler follows direction and missing telemetry stays finite", () => {
  expect(levelAt(100)).toBeLessThan(levelAt(10));
  expect(dopplerAt(50, 0)).toBeGreaterThan(1);
  expect(dopplerAt(-50, 0)).toBeLessThan(1);
  const car: AudioCar = { id: 1, x: 0, y: 0, z: 10, yaw: 0, speed: 40, gear: null, gearExact: false, rpm: null, throttle: null, brake: null, slip: 0, surface: "road", running: true };
  const frame: AudioFrame = { timeS: 0, cut: false, camera: { x: 0, y: 2, z: 0, rightX: 1, rightZ: 0, vx: 0, vy: 0, vz: 0, heightM: 2 }, cars: Array.from({ length: 20 }, (_, i) => ({ ...car, id: i + 1, z: 10 + i })), contacts: [], rain: 0, windSpeed: 0, localHour: 12 };
  const plan = createMixPlan();
  for (let i = 0; i < 10; i++) {
    frame.timeS = i / 30;
    expect([...plan.next(frame, i / 30)].every(Number.isFinite)).toBe(true);
    expect(plan.voicesInUse()).toBeLessThanOrEqual(VOICES);
  }
});



test("tyre choice keeps intermediate grip after rain stops", () => {
  const data = (compound: string) => ({ telemetryByDriver: { 1: { laps: [{ timestampMs: 0, lap_duration: 90, lap_number: 1 }], stints: [{ lap_start: 1, lap_end: 10, compound }] } } });
  const weather = (compound: string, wetness: number) => trackWetness({ data: data(compound) as never, telemetry: null, timeMs: 10_000, wetness });
  expect(weather("INTERMEDIATE", 0)).toBeCloseTo(0.7);
  expect(weather("SOFT", 0)).toBe(0);
  expect(weather("WET", 1)).toBe(1);
});
