import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { REPLAY_CAR_MODEL_URL } from "../../src/modules/replay/utils/replayCar3d.util";

test("car asset contains the named body and wheel levels used by the loader", () => {
  const bytes = readFileSync(new URL(`../../public${REPLAY_CAR_MODEL_URL}`, import.meta.url));
  expect(bytes.toString("ascii", 0, 4)).toBe("glTF");
  expect(bytes.readUInt32LE(4)).toBe(2);
  expect(bytes.readUInt32LE(8)).toBe(bytes.length);
  const jsonLength = bytes.readUInt32LE(12);
  expect(bytes.toString("ascii", 16, 20)).toBe("JSON");
  const asset = JSON.parse(bytes.toString("utf8", 20, 20 + jsonLength));
  const names = new Set(asset.nodes.filter((node: { mesh?: number }) => node.mesh !== undefined).map((node: { name: string }) => node.name));
  for (const name of ["body-near", "body-mid", "car-far", "wheel-near", "wheel-mid"]) expect(names.has(name)).toBe(true);
  expect(bytes.length).toBeLessThanOrEqual(3_000_000);
});
