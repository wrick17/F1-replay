import { expect, test } from "bun:test";
import { createRacingLine3D } from "../../src/modules/replay/utils/replayRacingLine3d.util";

test("the racing line enters wide, clips the apex, exits wide and stays on the road", () => {
  // A square of 200 m straights and corners of 30 m radius, all to the positive side.
  const metersToWorld = 0.001;
  const straight = 200;
  const radius = 30;
  const side = straight + (Math.PI / 2) * radius;
  const at = (along: number) => {
    let x = 0;
    let z = 0;
    let yaw = 0;
    for (let left = along; left > 0; left -= side) {
      const run = Math.min(left, straight);
      x += Math.sin(yaw) * run;
      z += Math.cos(yaw) * run;
      const turn = Math.min(Math.max(0, left - straight) / radius, Math.PI / 2);
      x += radius * (Math.cos(yaw) - Math.cos(yaw + turn));
      z += radius * (Math.sin(yaw + turn) - Math.sin(yaw));
      yaw += turn;
    }
    return {
      point: { x: x * metersToWorld, z: z * metersToWorld },
      tangent: { x: Math.sin(yaw), z: Math.cos(yaw) },
    };
  };
  const length = 4 * side;
  const count = 300;
  const distances = Array.from({ length: count + 1 }, (_, i) => (i * length) / count);
  // A wall stands closer on the outside for the second half of the lap.
  const room = (i: number): [number, number] => [distances[i] > length / 2 ? 2 : 4, 4];
  const line = createRacingLine3D(distances.map(at), distances, room, metersToWorld);

  const apex = straight + (side - straight) / 2;
  expect(line.offsetAt(apex)).toBeGreaterThan(3.5);
  expect(line.offsetAt(apex - 60)).toBeLessThan(-3);
  expect(line.offsetAt(apex + 60)).toBeLessThan(-3);
  expect(line.curvatureAt(apex)).toBeGreaterThan(0);
  expect(line.curvatureAt(apex)).toBeLessThan(0.9 / radius);

  for (let along = 0; along < length; along += 1) {
    const offset = line.offsetAt(along);
    const [left, right] = room(Math.min(count - 1, Math.floor((along * count) / length)));
    expect(offset).toBeGreaterThanOrEqual(-left - 1e-9);
    expect(offset).toBeLessThanOrEqual(right + 1e-9);
    // No steps, also across the start line.
    expect(Math.abs(line.offsetAt(along + 1) - offset)).toBeLessThan(0.35);
  }
});
