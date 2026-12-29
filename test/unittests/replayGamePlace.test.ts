import { expect, test } from "bun:test";
import { gamePlaceOf } from "../../src/modules/replay/game/gameScene3d.util";

test("a car whose race is over is not offered, wherever it stands", () => {
  const lap = (lap_number: number, lap_duration: number | null) => ({
    lap_number,
    lap_duration,
    timestampMs: lap_number * 90_000,
  });
  const data = {
    telemetryByDriver: {
      1: { laps: [lap(1, 90), lap(2, 90), lap(3, 90)] },
      2: { laps: [lap(1, 90), lap(2, null)] },
      3: { laps: [] },
    },
  } as never;
  const placeOf = (driver: number, pit: boolean) =>
    gamePlaceOf({ speed: 0, pit: pit ? {} : undefined } as never, driver, data, 280_000);
  expect(placeOf(1, false)).toBe("track");
  expect(placeOf(1, true)).toBe("pit");
  for (const over of [2, 3]) for (const pit of [true, false]) expect(placeOf(over, pit)).toBe("none");
});
