import { clamp } from "../services/carTelemetry.service";
import type { ReplayAudioMixer, ReplaySoundLayer } from "./audio.types";
import {
  CONTACTS,
  createMixPlan,
  PLAN_SIZE,
  SCENE,
  SLOTS,
  VOICE,
  VOICE_SIZE,
} from "./mixPlan.util";
import { installSynth, type SynthControl, type SynthLayout } from "./synth.worklet";

const DUCKED = 0.28;
/** The first sound rises gently; later changes are quick. */
const START_SECONDS = 1.2;
const CHANGE_SECONDS = 0.12;

const LAYOUT: SynthLayout = {
  name: "f1-replay-synth",
  voice: VOICE,
  voiceSize: VOICE_SIZE,
  slots: SLOTS,
  scene: SCENE,
  planSize: PLAN_SIZE,
  contacts: CONTACTS,
};

// Keep the original plan intact. The planner reuses it, including voices fading out.
export function maskSounds(
  plan: Float32Array,
  muted: ReadonlySet<ReplaySoundLayer>,
  out: Float32Array,
  resend = false,
) {
  out.set(plan);
  const scene = SLOTS * VOICE_SIZE;
  for (let i = 0; i < scene; i += VOICE_SIZE) {
    if (muted.has("engine")) out[i + VOICE.engine] = 0;
    if (muted.has("tyres")) out[i + VOICE.tyres] = 0;
  }
  if (muted.has("hum")) out[scene + SCENE.humLeft] = out[scene + SCENE.humRight] = 0;
  if (muted.has("wind")) out[scene + SCENE.wind] = 0;
  if (muted.has("rain")) out[scene + SCENE.rain] = 0;
  if (muted.has("birds")) out[scene + SCENE.birds] = 0;
  // A settings change must never replay an impact.
  if (resend || muted.has("contacts")) {
    for (let i = 0; i < CONTACTS; i++) out[scene + SCENE.contacts + 4 * i + 2] = 0;
  }
  return out;
}

const installed = new WeakMap<BaseAudioContext, Promise<void>>();
const install = (context: BaseAudioContext) => {
  let done = installed.get(context);
  if (!done) {
    const code = `(${installSynth.toString()})(${JSON.stringify(LAYOUT)})`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    done = context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    // A failed load may be tried again.
    done.catch(() => installed.delete(context));
    installed.set(context, done);
  }
  return done;
};

/**
 * Plays the sound of the 3D view on an existing context, live or offline. Rejects where there is
 * no `AudioWorklet`, which is also the case on a page without HTTPS. The context must be resumed
 * by a user action; until then nothing is sent and nothing piles up.
 */
export const createReplayAudioMixer = async (
  context: BaseAudioContext,
  destination: AudioNode = context.destination,
): Promise<ReplayAudioMixer> => {
  if (!context.audioWorklet) throw new Error("This browser cannot play the sound of the 3D view.");
  await install(context);
  const node = new AudioWorkletNode(context, LAYOUT.name, {
    numberOfInputs: 0,
    outputChannelCount: [2],
  });
  node.connect(destination);
  const plan = createMixPlan();
  const live = typeof AudioContext !== "undefined" && context instanceof AudioContext;
  const send = (message: SynthControl) => node.port.postMessage(message);

  let muted: ReadonlySet<ReplaySoundLayer> | undefined;
  let last: Float32Array | undefined;
  let scratch: Float32Array | undefined;
  let volume = 0.6;
  let ducked = false;
  let started = false;
  let disposed = false;
  const sendMaster = () => {
    const hidden = live && document.hidden;
    const gain = hidden ? 0 : volume ** 2 * (ducked ? DUCKED : 1);
    send({ type: "master", gain, seconds: started ? CHANGE_SECONDS : START_SECONDS });
  };
  if (live) document.addEventListener("visibilitychange", sendMaster);

  return {
    setPlace: plan.setPlace,
    setMuted: (sounds) => {
      muted = sounds;
      scratch ??= new Float32Array(PLAN_SIZE);
      if (last && !disposed) node.port.postMessage(maskSounds(last, muted, scratch, true));
    },
    push: (frame) => {
      if (disposed || (live && (context.state !== "running" || document.hidden))) return;
      last = plan.next(frame, context.currentTime);
      node.port.postMessage(muted?.size && scratch ? maskSounds(last, muted, scratch) : last);
      if (started) return;
      sendMaster();
      started = true;
    },
    setVolume: (next) => {
      volume = clamp(next, 0, 1);
      if (started) sendMaster();
    },
    setDucked: (next) => {
      ducked = next;
      if (started) sendMaster();
    },
    setPaused: (paused) => send({ type: "engines", on: !paused }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      document.removeEventListener("visibilitychange", sendMaster);
      send({ type: "stop" });
      // The node goes with its last block; a sleeping context has none to come.
      setTimeout(() => node.disconnect(), 300);
    },
  };
};
