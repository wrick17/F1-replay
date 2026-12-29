import type { CircuitSurroundings } from "../types/circuitSurroundings.types";
import { REPLAY_CAR_MODEL_URL } from "../utils/replayCar3d.util";
import { fetchReplayImages3D } from "../utils/replayMaterials3d.util";
import {
  createReplayScene3D,
  type ReplayScene3D,
  type ReplaySceneCallbacks3D,
  type ReplaySceneInit3D,
} from "../utils/replayScene3d.util";
import {
  createReplayFrameUnpacker,
  type PackedSceneFrame3D,
} from "../utils/replaySceneWire3d.util";

type SceneMethod = Exclude<keyof ReplayScene3D, "update" | "dispose">;

export type ReplaySceneRequest3D =
  | { type: "warm" }
  /** A slice of one of the surroundings' long lists, sent ahead of `init`. */
  | { type: "part"; key: string; items: unknown[] }
  | {
      type: "init";
      canvas: OffscreenCanvas;
      init: Omit<ReplaySceneInit3D, "frame">;
      frame: PackedSceneFrame3D;
    }
  | { type: "update"; frame: PackedSceneFrame3D }
  | { type: "call"; method: SceneMethod; args: unknown[] }
  | { type: "dispose" };

export type ReplaySceneReply3D =
  | {
      [K in keyof ReplaySceneCallbacks3D]: {
        type: K;
        args: Parameters<ReplaySceneCallbacks3D[K]>;
      };
    }[keyof ReplaySceneCallbacks3D]
  /** This worker cannot draw; the page has to do it itself. */
  | { type: "unsupported" }
  | { type: "disposed" };

const reply = (message: ReplaySceneReply3D) => self.postMessage(message);
const report =
  <K extends keyof ReplaySceneCallbacks3D>(type: K) =>
  (...args: Parameters<ReplaySceneCallbacks3D[K]>) =>
    reply({ type, args } as ReplaySceneReply3D);

const canDraw = () => "gpu" in navigator || Boolean(new OffscreenCanvas(1, 1).getContext("webgl2"));

const parts: Record<string, unknown[]> = {};
const unpack = createReplayFrameUnpacker();
let scene: ReplayScene3D | undefined;

self.onmessage = ({ data: message }: MessageEvent<ReplaySceneRequest3D>) => {
  if (message.type === "warm") {
    // Only fills the browser's cache; graphics memory waits until the view is opened.
    void fetch(REPLAY_CAR_MODEL_URL).catch(() => {});
    fetchReplayImages3D().dispose();
  } else if (message.type === "part") {
    parts[message.key] ??= [];
    parts[message.key].push(...message.items);
  } else if (message.type === "init") {
    if (!canDraw()) return reply({ type: "unsupported" });
    const { init, canvas } = message;
    try {
      scene = createReplayScene3D(
        canvas,
        {
          ...init,
          surroundings: init.surroundings
            ? ({ ...init.surroundings, ...parts } as CircuitSurroundings)
            : null,
          frame: unpack(message.frame) as ReplaySceneInit3D["frame"],
        },
        {
          onProgress: report("onProgress"),
          onReady: report("onReady"),
          onStats: report("onStats"),
          onFollow: report("onFollow"),
          onTakeover: report("onTakeover"),
          onTourEnd: report("onTourEnd"),
          onGame: report("onGame"),
          onAudioPlace: report("onAudioPlace"),
          onAudioFrame: report("onAudioFrame"),
          onError: report("onError"),
        },
      );
    } catch (error) {
      console.error("Could not start the 3D circuit view", error);
      reply({ type: "onError", args: ["This browser could not start the 3D circuit view."] });
    }
  } else if (message.type === "update") scene?.update(unpack(message.frame));
  else if (message.type === "call")
    (scene?.[message.method] as ((...args: unknown[]) => void) | undefined)?.(...message.args);
  else {
    scene?.dispose();
    reply({ type: "disposed" });
  }
};
