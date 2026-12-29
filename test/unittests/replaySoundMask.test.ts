import { expect, test } from "bun:test";
import type { ReplaySoundLayer } from "../../src/modules/replay/audio/audio.types";
import { maskSounds } from "../../src/modules/replay/audio/audioMixer.service";
import { CONTACTS, PLAN_SIZE, SCENE, SLOTS, VOICE, VOICE_SIZE } from "../../src/modules/replay/audio/mixPlan.util";

test("each sound mutes only its own gains and can be restored from the same plan", () => {
  const plan = Float32Array.from({ length: PLAN_SIZE }, (_, i) => i + 1);
  const original = plan.slice();
  const out = new Float32Array(PLAN_SIZE);
  const scene = SLOTS * VOICE_SIZE;
  const gains = (field: number) => Array.from({ length: SLOTS }, (_, i) => i * VOICE_SIZE + field);
  const impacts = Array.from({ length: CONTACTS }, (_, i) => scene + SCENE.contacts + 4 * i + 2);
  const fields: [ReplaySoundLayer, number[]][] = [
    ["engine", gains(VOICE.engine)],
    ["tyres", gains(VOICE.tyres)],
    ["hum", [scene + SCENE.humLeft, scene + SCENE.humRight]],
    ["contacts", impacts],
    ["wind", [scene + SCENE.wind]],
    ["rain", [scene + SCENE.rain]],
    ["birds", [scene + SCENE.birds]],
  ];
  for (const [layer, indices] of fields) {
    const expected = original.slice();
    for (const i of indices) expected[i] = 0;
    expect(maskSounds(plan, new Set([layer]), out)).toEqual(expected);
    expect(maskSounds(plan, new Set(), out)).toEqual(original);
  }
  expect(maskSounds(plan, new Set(), out, true)).toEqual(original.map((v, i) => impacts.includes(i) ? 0 : v));
});
