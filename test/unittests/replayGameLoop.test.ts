import { expect, test } from "bun:test";
import { createRivals } from "../../src/modules/replay/game/rivals.util";
import { createGame } from "../../src/modules/replay/game/game.util";
import { NO_INPUT, type TrackPlace } from "../../src/modules/replay/game/game.types";
import type { WalledTrack } from "../../src/modules/replay/game/gameTrack.util";

const placeAt = (x: number, z: number): TrackPlace => ({ segment: 0, fraction: 0, alongM: ((z % 10000) + 10000) % 10000, offsetM: x, yaw: 0 });
const track: WalledTrack = {
  lengthM: 10000, halfWidthM: 8,
  racingLine: { offsetAt: () => 0, headingAt: () => 0, curvatureAt: () => 0 },
  project: (x, z, _previous, out) => Object.assign(out ?? {}, placeAt(x, z)),
  pointAt: (along, offset) => ({ x: offset, z: along, place: placeAt(offset, along) }),
  surfaceAt: () => "road", wallsAt: () => ({ left: 12, right: -12 }), wallYawAt: () => 0,
  heightAt: () => 0, slopeAt: () => 0, wallTouch: () => null, closures: [],
};
const start = { driver: 1, position: 1, lap: 1, place: placeAt(0, 100), body: { x: 0, z: 100, yaw: 0, vx: 0, vz: 0, yawRate: 0 } };
const game = () => createGame({ track, starts: [start], options: { driver: 1, assists: true }, wetness: 0 });

test("fixed-step driving agrees at 30, 60 and 120 frames per second", () => {
  const run = (fps: number) => {
    const g = game();
    g.setInput({ ...NO_INPUT, throttle: 1 });
    for (let i = 0; i < 8 * fps; i++) g.update(1 / fps);
    return g;
  };
  const a = run(30), b = run(60), c = run(120);
  expect(a.stats().speedKph).toBeCloseTo(b.stats().speedKph, 7);
  expect(b.stats().speedKph).toBeCloseTo(c.stats().speedKph, 7);
  expect(a.player.car.z).toBeCloseTo(c.player.car.z, 6);
});

test("a reset tap between fixed steps is retained once", () => {
  const g = game();
  for (let i = 0; i < 180; i++) g.update(1 / 60);
  g.setInput({ ...NO_INPUT, reset: true });
  g.setInput(NO_INPUT);
  g.update(1 / 60);
  expect(g.resetCount).toBe(1);
  g.update(1 / 60);
  expect(g.resetCount).toBe(1);
});

test("gaps and race order account for a car that is a lap behind", () => {
  const leading = { ...start, lap: 3, place: placeAt(0, 1000), body: { ...start.body, z: 1000, vz: 40 } };
  const lapped = { driver: 2, position: 2, lap: 2, place: placeAt(0, 1100), body: { ...start.body, z: 1100, vz: 40 } };
  const rival = { ...lapped.body, steer: 0, throttle: 0, brake: 0, rolledM: 0, forwardAccel: 0, leftAccel: 0 };
  const g = createGame({ track, starts: [leading, lapped], options: { driver: 1, assists: true }, wetness: 0, rivals: { cars: new Map([[2, rival]]), step: () => {} } });
  expect(g.stats().position).toBe(1);
  expect(g.stats().lap).toBe(3);
  expect(g.stats().gapAheadS).toBeNull();
  expect(g.stats().gapBehindS).toBeGreaterThan(200);
});

test("reset finds road space clear of a nearby rival", () => {
  const player = { ...start, place: placeAt(30, 100), body: { ...start.body, x: 30 } };
  const other = { driver: 2, position: 2, lap: 1, place: placeAt(0, 100), body: { ...start.body } };
  const rival = { ...other.body, steer: 0, throttle: 0, brake: 0, rolledM: 0, forwardAccel: 0, leftAccel: 0 };
  const g = createGame({ track, starts: [player, other], options: { driver: 1, assists: true }, wetness: 0, rivals: { cars: new Map([[2, rival]]), step: () => {} } });
  for (let i = 0; i < 180; i++) g.update(1 / 60);
  g.setInput({ ...NO_INPUT, reset: true });
  g.update(1 / 60);
  expect(g.resetCount).toBe(1);
  expect(Math.abs(g.player.car.x)).toBeLessThan(8);
  expect(Math.hypot(g.player.car.x - rival.x, g.player.car.z - rival.z)).toBeGreaterThan(5.6);
});

test("a car hitting a wall at 340 km/h cannot cross it", () => {
  let touches = 0;
  const barrier: WalledTrack = { ...track, wallTouch: (car, halfLength, halfWidth) => {
    const reach = Math.abs(Math.sin(car.yaw)) * halfLength + Math.abs(Math.cos(car.yaw)) * halfWidth;
    const depth = car.x + reach - 12;
    if (depth > 0) touches++;
    return depth > 0 ? { x: 12, z: car.z, nx: -1, nz: 0, depth } : null;
  } };
  const impact = { ...start, body: { ...start.body, yaw: Math.PI / 2, vx: 340 / 3.6 } };
  const g = createGame({ track: barrier, starts: [impact], options: { driver: 1, assists: true }, wetness: 0 });
  let maxX = 0;
  for (let i = 0; i < 600; i++) { g.update(1 / 120); maxX = Math.max(maxX, g.player.car.x); }
  expect(touches).toBeGreaterThan(0);
  expect(maxX).toBeLessThan(12);
});


test("a full field avoids a stopped player with no telemetry", () => {
  const player = { ...start, place: placeAt(0, 1000), body: { ...start.body, z: 1000 } };
  const field = Array.from({ length: 19 }, (_, i) => ({ driver: i + 2, position: i + 2, lap: 1, place: placeAt(0, 940 - i * 35), body: { ...start.body, z: 940 - i * 35, vz: 35 } }));
  const starts = [player, ...field];
  const rivals = createRivals(track, starts, 1, { data: null, telemetry: null, timeMs: 0, wetness: 0 }, 1);
  const g = createGame({ track, starts, rivals, options: { driver: 1, assists: true }, wetness: 0 });
  let hits = 0;
  for (let i = 0; i < 23 * 60; i++) { g.update(1 / 60); hits += g.contacts.size; }
  expect(rivals.cars.size).toBe(19);
  expect(hits).toBe(0);
  expect([...rivals.cars.values()].some(c => c.z > player.body.z + 5.6)).toBe(true);
  expect([...rivals.cars.values()].every(c => Number.isFinite(c.x + c.z + c.vx + c.vz))).toBe(true);
});
