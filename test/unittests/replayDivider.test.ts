import { expect, test } from "bun:test";
import { CatmullRomCurve3, Vector3 } from "three/webgpu";
import { finishReplayBuild3D } from "../../src/modules/replay/utils/replayBuild3d.util";
import { planReplayTrackside3D } from "../../src/modules/replay/utils/replayTrackPlan3d.util";
import { createGame } from "../../src/modules/replay/game/game.util";
import { createGameTrack } from "../../src/modules/replay/game/gameTrack.util";

test("parallel street roads keep the replay racing line inside the divider and clear of walls", () => {
  // Long opposing straights resemble the divided approach at Baku. Units here are kilometres.
  const m = 0.001;
  const points = [[-0.004, -0.3], [-0.004, 0], [-0.004, 0.3], [0, 0.32], [0.004, 0.3], [0.004, 0], [0.004, -0.3], [0, -0.32]].map(([x, z]) => new Vector3(x, 0, z));
  const trackCurve = new CatmullRomCurve3(points, true, "centripetal");
  const context = { metersToWorld: m, surroundings: { circuitKey: 144, areas: [] }, trackCurve, pitCurve: null, bridge: null, bridgeRange: null, terrainY: () => 0, overlapsMappedBuilding: () => false, overlapsMappedRoad: () => false, teamColors: [], pitPlan: null, circuitOccupies: () => false, mappedStands: [], stands: [], facilities: [], marshalPosts: [], poleFrames: [] };
  const plan = finishReplayBuild3D(planReplayTrackside3D(context as never));
  const track = createGameTrack(plan, m, () => 0);
  let dividers = 0;
  for (let i = 0; i < plan.samples.length - 1; i++) {
    if (Math.abs(plan.samples[i].point.z) > 0.2) continue;
    const along = plan.samples[i].distance;
    const offset = plan.racingLine.offsetAt(along);
    for (let k = 0; k < 2; k++) {
      const divider = plan.sides[k].divider[i];
      if (!divider) continue;
      dividers++;
      expect(k === 0 ? -offset : offset).toBeLessThan(divider.away);
    }
    const p = track.pointAt(along, offset);
    expect(track.wallTouch({ x: p.x, z: p.z, yaw: p.place.yaw + plan.racingLine.headingAt(along), vx: 0, vz: 0, yawRate: 0 }, 2.8, 1, p.place)).toBeNull();
  }
  expect(dividers).toBeGreaterThan(0);

  // Hit an actual planned wall perpendicularly, at the specified maximum speed.
  const sample = plan.samples.find((sample, i) => Math.abs(sample.point.z) < 0.15 && plan.sides[0].barrier[i] > 0);
  expect(sample).toBeDefined();
  const p = track.pointAt(sample!.distance, 0);
  const yaw = p.place.yaw - Math.PI / 2;
  const speed = 340 / 3.6;
  const body = { x: p.x, z: p.z, yaw, vx: speed * Math.sin(yaw), vz: speed * Math.cos(yaw), yawRate: 0 };
  const g = createGame({ track, starts: [{ driver: 1, position: 1, lap: 1, place: p.place, body }], options: { driver: 1, assists: true }, wetness: 0 });
  let hit = false, closest = Infinity;
  for (let i = 0; i < 600; i++) {
    g.update(1 / 120);
    hit ||= g.contacts.size > 0;
    closest = Math.min(closest, g.player.place.offsetM - track.wallsAt(g.player.place).right);
  }
  expect(hit).toBe(true);
  expect(closest).toBeGreaterThan(0);

});
