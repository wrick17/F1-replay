import { clamp } from "../services/carTelemetry.service";
import type { AudioCamera, AudioCar, AudioFrame, AudioPlace } from "./audio.types";
import { type CarSound, createCarSound, IDLE_RPM, TOP_RPM, updateCarSound } from "./carSound.util";

/** Everything the mixer decides, without Web Audio. Distances in metres, levels as amplitudes. */

const SOUND_SPEED = 343;
/** Cars with a sound of their own; the others share the hum. */
export const VOICES = 6;
/** Twice as many places as voices, so that a cut can fade from one set of cars to the next. */
export const SLOTS = VOICES * 2;
export const CONTACTS = 4;
/** Within this distance a car is as loud as it gets. */
const NEAR_M = 8;
/** Loss of level: 6 dB per doubling in a free field, a little less between ground and walls. */
const SPREADING = 0.85;
const CAR_LEVEL = 0.3;
const FAINTEST = 0.0004;
/** A car keeps its voice until another one is this much louder. */
const KEEP_VOICE = 1.5;
/** A let go slot fades out on its last sound before it is used again. */
const REST_SECONDS = 0.15;
const PAN_WIDTH = 0.85;

/** Where each value of a voice sits in the message to the synthesiser. */
export const VOICE = {
  serial: 0,
  rpm: 1,
  load: 2,
  speed: 3,
  left: 4,
  right: 5,
  doppler: 6,
  cutoff: 7,
  slip: 8,
  kerb: 9,
  loose: 10,
  wet: 11,
  behind: 12,
  brake: 13,
  shifts: 14,
  shiftedUp: 15,
  /** Gains of the engine's own sound and of the tyres on the ground. */
  engine: 16,
  tyres: 17,
} as const;
export const VOICE_SIZE = 18;
/** Behind the voices: what there is once. */
export const SCENE = {
  interval: 0,
  humLeft: 1,
  humRight: 2,
  humRpm: 3,
  humCutoff: 4,
  wind: 5,
  gusts: 6,
  rain: 7,
  birds: 8,
  /** `CONTACTS` times left, right, impact and cutoff; no impact, no sound. */
  contacts: 9,
} as const;
export const PLAN_SIZE = SLOTS * VOICE_SIZE + SCENE.contacts + CONTACTS * 4;

/**
 * The engine sounds higher than it turns: 12,000 rpm in the telemetry are heard as 19,000, the revs
 * of the engines that made the sport's sound, and tickover as 6,000.
 */
export const heardRpm = (rpm: number) => 6_000 + ((rpm - IDLE_RPM) / (TOP_RPM - IDLE_RPM)) * 13_000;

const unit = (value: number) => clamp(value, 0, 1);
const smoothstep = (value: number, from: number, to: number) => {
  const t = unit((value - from) / (to - from));
  return t * t * (3 - 2 * t);
};

export const levelAt = (distance: number) =>
  distance <= NEAR_M ? 1 : (NEAR_M / distance) ** SPREADING;

/** High up nothing is near and the ear adjusts: up to 10 dB more of what is left. */
const attention = (heightM: number) => 1 + 2 * smoothstep(heightM, 100, 1000);

/**
 * Corner of the two one-pole filters that stand for the air. They match ISO 9613 at 4 kHz (about
 * 23 dB per km at 20 °C), come close at 1 and 2 kHz, and keep the bass of a far away car.
 */
export const airCutoffAt = (distance: number) =>
  Math.max(500, 4000 / Math.sqrt(10 ** ((0.023 * Math.max(distance, 1)) / 20) - 1));

/** Pitch over the pitch at rest, for speeds along the line from the source to the listener. */
export const dopplerAt = (sourceTowards: number, listenerTowards: number) =>
  clamp((SOUND_SPEED + listenerTowards) / (SOUND_SPEED - Math.min(sourceTowards, 200)), 0.6, 1.8);

/** Gains of equal power for a direction, -1 left to 1 right. */
export const panGains = (side: number): [left: number, right: number] => {
  const angle = ((clamp(side, -1, 1) * PAN_WIDTH + 1) * Math.PI) / 4;
  return [Math.cos(angle), Math.sin(angle)];
};

export type VoiceSlot = {
  car: number | null;
  /** New for every use, so the synthesiser starts afresh. */
  serial: number;
  restedS: number;
};

export const createVoiceSlots = (): VoiceSlot[] =>
  Array.from({ length: SLOTS }, () => ({ car: null, serial: 0, restedS: REST_SECONDS }));

/** Gives the loudest cars a slot. A car in `jumped` leaves its slot fading and gets a new one. */
export const assignVoices = (
  slots: VoiceSlot[],
  loudness: ReadonlyMap<number, number>,
  jumped: ReadonlySet<number>,
  dt: number,
) => {
  for (const slot of slots) {
    if (slot.car === null) slot.restedS += dt;
    else if (jumped.has(slot.car)) {
      slot.car = null;
      slot.restedS = 0;
    }
  }
  const held = new Set(slots.map((slot) => slot.car));
  const rank = (car: number) => (loudness.get(car) ?? 0) * (held.has(car) ? KEEP_VOICE : 1);
  const chosen = new Set(
    [...loudness.keys()]
      .filter((car) => rank(car) > FAINTEST)
      .sort((a, b) => rank(b) - rank(a))
      .slice(0, VOICES),
  );
  for (const slot of slots)
    if (slot.car !== null && !chosen.has(slot.car)) {
      slot.car = null;
      slot.restedS = 0;
    }
  for (const car of chosen) {
    if (held.has(car)) continue;
    const free = slots.find((slot) => slot.car === null && slot.restedS >= REST_SECONDS);
    if (!free) break;
    free.car = car;
    free.serial++;
  }
};

/** How loud a car is by itself: an engine under load drowns one that only turns. */
const engineLevel = ({ load, rpm }: CarSound) => (0.3 + 0.7 * load) * (0.5 + rpm / 24_000);

export const createMixPlan = () => {
  const out = new Float32Array(PLAN_SIZE);
  const sceneAt = SLOTS * VOICE_SIZE;
  const slots = createVoiceSlots();
  const sounds = new Map<number, CarSound>();
  const places = new Map<number, { x: number; y: number; z: number }>();
  const loudness = new Map<number, number>();
  const jumped = new Set<number>();
  const byId = new Map<number, AudioCar>();
  let place: AudioPlace = { nature: 0 };
  let last: { timeS: number; at: number; camera: AudioCamera; step: number } | null = null;
  let interval = 1 / 30;

  const distanceTo = (camera: AudioCamera, at: { x: number; y: number; z: number }) =>
    Math.max(0.1, Math.hypot(at.x - camera.x, at.y - camera.y, at.z - camera.z));
  const sideOf = (camera: AudioCamera, at: { x: number; z: number }, distance: number) =>
    ((at.x - camera.x) * camera.rightX + (at.z - camera.z) * camera.rightZ) / distance;

  const writeVoice = (index: number, slot: VoiceSlot, frame: AudioFrame) => {
    const at = index * VOICE_SIZE;
    const car = slot.car === null ? undefined : byId.get(slot.car);
    const sound = slot.car === null ? undefined : sounds.get(slot.car);
    // The rest stays as it was, so the voice fades out on its last sound.
    if (!car || !sound) {
      out[at + VOICE.serial] = 0;
      return;
    }
    const { camera } = frame;
    const distance = distanceTo(camera, car);
    const dx = (camera.x - car.x) / distance;
    const dy = (camera.y - car.y) / distance;
    const dz = (camera.z - car.z) / distance;
    const ahead = Math.sin(car.yaw) * dx + Math.cos(car.yaw) * dz;
    const [left, right] = panGains(sideOf(camera, car, distance));
    const level = CAR_LEVEL * levelAt(distance) * attention(camera.heightM);
    out[at + VOICE.serial] = slot.serial;
    out[at + VOICE.rpm] = heardRpm(sound.rpm);
    out[at + VOICE.load] = sound.load;
    out[at + VOICE.speed] = Math.abs(car.speed);
    out[at + VOICE.left] = level * left;
    out[at + VOICE.right] = level * right;
    out[at + VOICE.doppler] = dopplerAt(
      car.speed * ahead,
      -(camera.vx * dx + camera.vy * dy + camera.vz * dz),
    );
    out[at + VOICE.cutoff] = airCutoffAt(distance);
    out[at + VOICE.slip] = unit(car.slip);
    out[at + VOICE.kerb] = car.surface === "kerb" ? 1 : 0;
    out[at + VOICE.loose] = car.surface === "gravel" ? 1 : car.surface === "grass" ? 0.45 : 0;
    out[at + VOICE.wet] = unit(frame.rain);
    out[at + VOICE.behind] = -ahead;
    out[at + VOICE.brake] = sound.brake;
    out[at + VOICE.shifts] = sound.shifts;
    out[at + VOICE.shiftedUp] = sound.shiftedUp ? 1 : 0;
    out[at + VOICE.engine] = 1;
    out[at + VOICE.tyres] = 1;
  };

  /** All cars without a voice of their own as one distant sound. */
  const writeHum = (camera: AudioCamera) => {
    let power = 0;
    let side = 0;
    let rpm = 0;
    let distances = 0;
    for (const [id, level] of loudness) {
      const car = byId.get(id);
      const sound = sounds.get(id);
      if (!car || !sound || slots.some((slot) => slot.car === id)) continue;
      const distance = distanceTo(camera, car);
      const weight = level * level;
      power += weight;
      side += weight * sideOf(camera, car, distance);
      rpm += weight * sound.rpm;
      distances += weight * distance;
    }
    const [left, right] = panGains(power ? side / power : 0);
    const level = CAR_LEVEL * Math.sqrt(power) * attention(camera.heightM);
    out[sceneAt + SCENE.humLeft] = level * left;
    out[sceneAt + SCENE.humRight] = level * right;
    if (!power) return;
    out[sceneAt + SCENE.humRpm] = heardRpm(rpm / power);
    out[sceneAt + SCENE.humCutoff] = airCutoffAt(distances / power);
  };

  const writePlace = (frame: AudioFrame) => {
    const { camera } = frame;
    const height = Math.max(0, camera.heightM);
    const rush = unit(Math.hypot(camera.vx, camera.vy, camera.vz) / 90);
    out[sceneAt + SCENE.wind] =
      0.12 + 0.03 * Math.min(frame.windSpeed, 12) + 0.9 * smoothstep(height, 15, 900) + rush * 0.7;
    out[sceneAt + SCENE.gusts] = unit(rush + 0.3 * smoothstep(height, 15, 900));
    out[sceneAt + SCENE.rain] = unit(frame.rain) * (1 - 0.6 * smoothstep(height, 10, 600));
    out[sceneAt + SCENE.birds] =
      place.nature *
      (1 - smoothstep(height, 25, 120)) *
      (1 - unit(frame.rain)) *
      smoothstep(frame.localHour, 5, 6.5) *
      (1 - smoothstep(frame.localHour, 18.5, 20));
  };

  return {
    setPlace: (next: AudioPlace) => {
      place = next;
    },
    /**
     * Works out what to play. `at` is the clock of the sound in seconds; the result is reused, so
     * send it on before the next call.
     */
    next: (frame: AudioFrame, at: number): Float32Array => {
      const { camera } = frame;
      const dt = last ? Math.max(0, at - last.at) : 0;
      const raceDt = last ? frame.timeS - last.timeS : 0;
      const step = last ? distanceTo(camera, last.camera) : 0;
      // A flight of the camera speeds up over several frames, a cut does not.
      const cut =
        !last || frame.cut || raceDt < 0 || raceDt > 1 || step > Math.max(40, 3 * last.step);
      if (last && dt > 0) interval += (clamp(dt, 0.012, 0.12) - interval) * 0.2;

      byId.clear();
      loudness.clear();
      jumped.clear();
      for (const car of frame.cars) {
        byId.set(car.id, car);
        const before = places.get(car.id);
        const jump =
          cut ||
          !before ||
          Math.hypot(car.x - before.x, car.z - before.z) > 30 + 2 * Math.abs(car.speed) * raceDt;
        let sound = sounds.get(car.id);
        if (jump) jumped.add(car.id);
        if (!sound || jump) {
          sound = createCarSound(car);
          sounds.set(car.id, sound);
        } else updateCarSound(sound, car, raceDt);
        if (before) Object.assign(before, { x: car.x, y: car.y, z: car.z });
        else places.set(car.id, { x: car.x, y: car.y, z: car.z });
        if (car.running)
          loudness.set(car.id, levelAt(distanceTo(camera, car)) * engineLevel(sound));
      }
      for (const id of places.keys())
        if (!byId.has(id)) {
          places.delete(id);
          sounds.delete(id);
        }

      assignVoices(slots, loudness, jumped, dt);
      for (let i = 0; i < SLOTS; i++) writeVoice(i, slots[i], frame);
      out[sceneAt + SCENE.interval] = interval;
      writeHum(camera);
      writePlace(frame);
      for (let i = 0; i < CONTACTS; i++) {
        const contact = frame.contacts[i];
        const to = sceneAt + SCENE.contacts + i * 4;
        out[to + 2] = contact ? contact.impact : 0;
        if (!contact) continue;
        const distance = distanceTo(camera, contact);
        const [left, right] = panGains(sideOf(camera, contact, distance));
        out[to] = left * levelAt(distance);
        out[to + 1] = right * levelAt(distance);
        out[to + 3] = airCutoffAt(distance);
      }
      last = { timeS: frame.timeS, at, camera: { ...camera }, step };
      return out;
    },
    voicesInUse: () => slots.filter((slot) => slot.car !== null).length,
  };
};
