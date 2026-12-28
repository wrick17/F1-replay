import type {
  CatmullRomCurve3,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
  WebGPURenderer,
} from "three/webgpu";
import type { CircuitSurroundings } from "../types/circuitSurroundings.types";
import { createReplayAtmosphere3D } from "./replayAtmosphere3d.util";
import type { ReplayBuilt3D } from "./replayBuild3d.util";
import { createReplayCrowd3D } from "./replayCrowd3d.util";
import type { ReplayBridge3D } from "./replayElevation3d.util";
import type { ReplayEnvironment } from "./replayEnvironment.util";
import {
  createReplayMaterials3D,
  fetchReplayImages3D,
  replayMetersToWorld3D,
} from "./replayMaterials3d.util";
import type { ReplayPitPlan3D } from "./replayPitLane3d.util";
import { createReplayTerrain3D } from "./replayTerrain3d.util";
import { createReplayTrack3D } from "./replayTrack3d.util";
import { createReplayVegetation3D } from "./replayVegetation3d.util";
import { createReplayWorldContext3D } from "./replayWorldContext3d.util";

export { replayFloodlightHeights3D } from "./replayTrack3d.util";
export {
  createReplayInstances3D,
  REPLAY_CLUSTERED_LIGHT_LIMIT_3D,
  replayFloodlightPlacements3D,
  replayFloodlightProgresses3D,
} from "./replayWorldContext3d.util";

/**
 * Builds the world in steps, so the page stays responsive; run it with `runReplayBuild3D`.
 * A build that is stopped half way frees what its modules made. Objects already added to the
 * scene stay with the scene's owner, as they do after `dispose`.
 */
export function* createReplayWorld3D(
  scene: Scene,
  center: Vector3,
  span: number,
  trackCurve: CatmullRomCurve3,
  pitCurve: CatmullRomCurve3 | null,
  bridge?: ReplayBridge3D,
  teamColors: string[] = [],
  surroundings?: CircuitSurroundings | null,
  pitPlan?: ReplayPitPlan3D | null,
  northAngle = 0,
  // A web worker has no media queries, so its owner passes the setting in.
  reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
) {
  const images = fetchReplayImages3D();
  const made: Array<{ dispose: () => void }> = [images];
  const dispose = () => {
    for (const part of made) part.dispose();
  };
  let finished = false;
  try {
    const metersToWorld = replayMetersToWorld3D(surroundings);
    const materials = createReplayMaterials3D({ metersToWorld, maxAnisotropy: 8 });
    made.push(materials);
    yield 0.02;
    const context = yield* createReplayWorldContext3D(
      materials,
      metersToWorld,
      scene,
      center,
      span,
      trackCurve,
      pitCurve,
      bridge,
      teamColors,
      surroundings,
      pitPlan,
      northAngle,
      reducedMotion,
    );
    yield 0.1;
    const terrain = yield* createReplayTerrain3D(context);
    made.push(terrain);
    yield 0.5;
    const track = yield* createReplayTrack3D(context);
    made.push(track);
    yield 0.75;
    // Trees avoid the stand and pit footprints that the track module records on the context.
    const vegetation = yield* createReplayVegetation3D(context);
    made.push(vegetation);
    yield 0.85;
    const crowd = yield* createReplayCrowd3D(context);
    made.push(crowd);
    yield 0.97;
    const atmosphere = yield* createReplayAtmosphere3D(context);
    made.push(atmosphere);
    yield 1;
    const update = (
      environment: ReplayEnvironment,
      camera: PerspectiveCamera,
      renderer: WebGPURenderer,
      focus: Vector3 = camera.position,
    ) => {
      const state = atmosphere.update(environment, camera, renderer, focus);
      const { daylight, night, wetness, timeSeconds } = state;
      materials.update({ daylight, night, wetness, timeSeconds });
      terrain.update(state);
      track.update(state);
      vegetation.update(state);
      crowd.update(state);
    };
    finished = true;
    return {
      pitBoxCount: track.pitBoxCount,
      mappedBuildingCount: terrain.mappedBuildingCount,
      mappedTreeCount: vegetation.mappedTreeCount,
      clusteredLightCount: context.trackLights.length + terrain.cityLightCount,
      volumetricLights: atmosphere.volumetricLights,
      hasMappedTerrain: terrain.hasMappedTerrain,
      terrainMinimum: terrain.terrainMinimum,
      mapFeatureCount: surroundings
        ? surroundings.buildings.length + surroundings.roads.length + surroundings.areas.length
        : 0,
      metersToWorld,
      terrainY: (x: number, z: number) => context.terrainY(x, z),
      stands: context.stands,
      pitBays: context.pitBays,
      trackPlan: track.plan,
      updatePitCrews: crowd.updatePitCrews,
      update,
      /**
       * Puts the images in use as they arrive; they are fetched and decoded while the world is
       * built, and a swap never rebuilds a shader. `prepare` may upload each one first, for example
       * with `renderer.initTexture`; it is called for one image at a time. Request a render in
       * `onTexture`.
       */
      loadMaterials: (
        onTexture?: () => void,
        prepare?: (map: Texture) => void | Promise<void>,
      ): Promise<void> => {
        let queue = Promise.resolve();
        const inTurn = (map: Texture) => {
          queue = queue.then(() => prepare?.(map)).catch(() => {});
          return queue;
        };
        return Promise.all([
          materials.load(images, onTexture, inTurn),
          vegetation.load(images, onTexture, inTurn),
        ]).then(() => undefined);
      },
      dispose,
    };
  } finally {
    if (!finished) dispose();
  }
}

export type ReplayWorld3D = ReplayBuilt3D<typeof createReplayWorld3D>;
