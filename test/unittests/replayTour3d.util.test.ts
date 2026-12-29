import { expect, test } from "bun:test";
import { type Sprite, PerspectiveCamera, Vector3 } from "three/webgpu";
import { createReplayTour3D } from "../../src/modules/replay/utils/replayTour3d.util";

// A canvas is not available here, and the drawing itself is not what is tested.
(globalThis as Record<string, unknown>).OffscreenCanvas ??= class {
  getContext() {
    return {
      canvas: this,
      font: "",
      fillRect() {},
      fillText() {},
      measureText: () => ({ width: 100 }),
    };
  }
};

test("a tour laps in race direction without jerks and shows each corner once, ahead", () => {
  const metersToWorld = 0.001;
  const radius = 0.5;
  const route = Array.from({ length: 1001 }, (_, index) => {
    const angle = (index / 1000) * Math.PI * 2;
    return new Vector3(Math.cos(angle) * radius, 0, Math.sin(angle) * radius);
  });
  const corners = [
    { turn: "1", x: 0, y: radius },
    { turn: "2", name: "Second", x: 0, y: -radius },
  ];
  // A tunnel's roof, 30 m up, covers part of the road.
  const inTunnel = (x: number, z: number) => x < 0 && Math.abs(z) < 0.05;
  const topY = (x: number, z: number) => (inTunnel(x, z) ? 0.03 : 0);
  const tour = createReplayTour3D({ route, corners, topY, metersToWorld });
  const camera = new PerspectiveCamera(42, 1, 0.001, 10);
  const target = new Vector3();
  camera.position.set(0, 2, 0);
  tour.start(camera.position, target);
  const signs = tour.group.children as Sprite[];
  const shown: number[] = [];
  let step = new Vector3();
  let turned = 0;
  for (let frame = 0; frame < 60 * 85; frame++) {
    const before = camera.position.clone();
    tour.move(1 / 60, camera.position, target);
    tour.placeSigns(camera, 1000);
    const next = camera.position.clone().sub(before);
    if (frame > 60 * 3) {
      // 48 m/s, with no sudden change of speed or direction.
      expect(Math.hypot(next.x, next.z) / metersToWorld).toBeCloseTo(0.8, 1);
      const { x, y, z } = camera.position;
      expect(y / metersToWorld).toBeGreaterThan(inTunnel(x, z) ? 34 : 13.9);
      if (x > 0.2) expect(y / metersToWorld).toBeCloseTo(14, 3);
      if (frame > 60 * 3 + 1) expect(next.distanceTo(step) / metersToWorld).toBeLessThan(0.02);
      turned += Math.sign(before.x * next.z - before.z * next.x);
      signs.forEach((sign, index) => {
        if (sign.visible && shown.at(-1) !== index) shown.push(index);
      });
    }
    step = next;
  }
  expect(turned).toBeGreaterThan(4000);
  expect(shown).toEqual([0, 1, 0]);
  tour.stop();
  expect(signs.some((sign) => sign.visible)).toBe(false);
});
