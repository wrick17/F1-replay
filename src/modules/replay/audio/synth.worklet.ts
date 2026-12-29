import type { SCENE, VOICE } from "./mixPlan.util";

/*
 * The synthesiser: one processor renders the whole mix, so the page keeps a single audio node.
 *
 * `installSynth` is sent to the audio thread as text (see `audioMixer.service.ts`), which needs no
 * bundler support. It must not use anything from outside its own body but its argument, nor class
 * fields, which the compiler turns into calls of an outside helper.
 */

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare const registerProcessor: (name: string, processor: unknown) => void;

export type SynthLayout = {
  name: string;
  voice: typeof VOICE;
  voiceSize: number;
  slots: number;
  scene: typeof SCENE;
  planSize: number;
  contacts: number;
};

export type SynthControl =
  | { type: "master"; gain: number; seconds: number }
  | { type: "engines"; on: boolean }
  | { type: "stop" };

export const installSynth = (layout: SynthLayout) => {
  // A context takes a name only once, also from a second copy of this code after a hot reload.
  const scope = globalThis as unknown as Record<string, boolean | undefined>;
  if (scope[layout.name]) return;
  scope[layout.name] = true;
  const { voice: V, scene: S, slots: SLOTS, voiceSize: SIZE } = layout;
  const SCENE_AT = SLOTS * SIZE;
  const TAU = Math.PI * 2;
  /** The limiter lets no sample past it. The curve between them rises higher at low rates. */
  const CEILING = sampleRate < 40000 ? 0.7 : 0.89;
  /** Without frames for this long the race has stopped: the tab sleeps or the view is closed. */
  const LOST_SECONDS = 0.5;
  const FADE_SECONDS = 0.07;

  const clamp = (value: number, low: number, high: number) =>
    value < low ? low : value > high ? high : value;
  /** Fades a tone out before it reaches half the sample rate; `turn` is in cycles per sample. */
  const audible = (turn: number) => clamp((0.5 - turn) * 10, 0, 1);
  /** Share a one-pole filter moves per sample towards its input. */
  const pole = (hz: number) => 1 - Math.exp((-TAU * hz) / sampleRate);
  /** The same for a state variable filter, which is stable up to a sixth of the sample rate. */
  const tune = (hz: number) =>
    2 * Math.sin((Math.PI * Math.min(hz, sampleRate / 6.5)) / sampleRate);

  /*
   * One engine cycle, two turns of the crank, as a sum of harmonics. A V6 fires six times in it:
   * the sixth harmonic is rpm / 60 * 3. Its 90 degree banks take turns after 90 and 150 degrees, so
   * the third harmonic, one bank of three by itself, is nearly as strong. The levels are measured
   * on onboard recordings: a clean tone, with all other orders far below it.
   */
  const TABLE = 4096;
  const HARMONICS = [44, 64, 90, 128, 180, 256, 360, 512, 720];
  const sine = Float32Array.from({ length: TABLE }, (_, i) => Math.sin((TAU * i) / TABLE));
  const CYLINDERS = 6;
  /** The two orders below the banks, 160 and 320 Hz at full revs, give the engine its depth. */
  const DEPTH = 0.1;
  const firing = [0, 0.125, 0.3333, 0.4583, 0.6667, 0.7917];
  const strength = [1, 0.95, 1.04, 0.98, 0.94, 1.03];
  /** `bank` and `odd`: how loud one bank, and each cylinder's own difference, are to the firing. */
  const buildTables = (tilt: number, corner: number, bank: number, odd: number) => {
    const wave = new Float32Array(TABLE);
    let from = 1;
    const tables = HARMONICS.map((harmonics) => {
      for (let k = from; k <= harmonics; k++) {
        let re = 0;
        let im = 0;
        for (let j = 0; j < CYLINDERS; j++) {
          re += strength[j] * Math.cos(TAU * k * firing[j]);
          im -= strength[j] * Math.sin(TAU * k * firing[j]);
        }
        const order = k / CYLINDERS;
        const share =
          k % CYLINDERS === 0 ? 1 : k % (CYLINDERS / 2) === 0 ? bank : k < 3 ? DEPTH : odd;
        // Below the firing tone the orders stay level, or the slowest would drown the rest.
        const level = (share * Math.max(order, 0.5) ** -tilt) / (1 + (k / corner) ** 2);
        if (level < 1e-6) continue;
        // A steep rise and a slow fall; pulses alike on both sides lose their treble when they clip.
        const phase = Math.round((Math.atan2(-im, re) / TAU + 1) * TABLE);
        for (let i = 0; i < TABLE; i++) wave[i] += level * sine[(k * i + phase) & (TABLE - 1)];
      }
      from = harmonics + 1;
      const table = new Float32Array(TABLE + 1);
      table.set(wave);
      table[TABLE] = wave[0];
      return table;
    });
    return tables;
  };
  /** Under load hard pulses, off the throttle soft and duller ones. */
  const pulling = buildTables(1.5, 60, 0.37, 0.06);
  const coasting = buildTables(1.65, 40, 0.3, 0.09);

  /** All that changes while playing. A context lives longer than its mixers, and two may overlap. */
  const createSynth = () => {
    let seed = 0x2f6e2b1;
    /** Even noise from -1 to 1. */
    const noise = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed / 2147483648;
    };
    const chance = () => noise() * 0.5 + 0.5;

    const createVoice = (index: number) => ({
      base: index * SIZE,
      serial: 0,
      /** Values now, and what they gain per block until the next frame. */
      now: new Float32Array(SIZE),
      step: new Float32Array(SIZE),
      left: 0,
      gate: 0,
      leaving: true,
      phase: 0,
      table: 4,
      wobble: 0,
      drift: 0,
      // Resonances of the exhaust: low, band.
      a0: 0,
      b0: 0,
      a1: 0,
      b1: 0,
      a2: 0,
      b2: 0,
      // Tyres, loose ground, skid.
      a3: 0,
      b3: 0,
      a4: 0,
      b4: 0,
      air1: 0,
      air2: 0,
      warm: 0,
      spool: 0,
      whistle: 0,
      whine: 0,
      gears: 0,
      squeal: 0,
      rumble: 0,
      knock: 0,
      shifts: 0,
      cut: 9,
      blip: 0,
      heat: 0,
      pop: 0,
      sigh: 0,
      before: 0,
      stroke: 0,
      bang: 1,
      bangGoal: 1,
      late: 0,
      lateGoal: 0,
    });
    type Voice = ReturnType<typeof createVoice>;
    const voices = Array.from({ length: SLOTS }, (_, i) => createVoice(i));

    const birds = [0.25, 0.8].map((side) => ({
      wait: 1 + 3 * chance(),
      time: 9,
      length: 0.1,
      from: 3000,
      to: 4000,
      left: 0,
      phase: 0,
      side,
    }));
    /** Contacts and drops: bursts that ring out by themselves. */
    const hits = Array.from({ length: layout.contacts * 2 }, () => ({
      time: 9,
      left: 0,
      right: 0,
      impact: 0,
      air: 1,
      phase: 0,
      low: 0,
      band: 0,
      air1: 0,
    }));
    let nextHit = 0;

    /** The scene's values follow their targets, slowly enough to hide a cut. */
    const scene = new Float32Array(layout.planSize - SCENE_AT);
    const target = new Float32Array(layout.planSize);
    let arrived = -1;
    let blocksLeft = 0;
    let enginesOn = true;
    let engines = 0;
    let master = 0;
    let masterGoal = 0;
    let masterSeconds = 0.8;
    let stopping = false;
    let still = 9;

    const hum = { p1: 0, p2: 0.37, p3: 0.71, a: 0, b: 0, c: 0, d: 0 };
    const wind = { gust: 0, gust2: 0, a: 0, b: 0, c: 0, d: 0 };
    const rain = { a: 0, b: 0, drop: 0, side: 0.5, low: 0, band: 0 };

    // Walls, stands and trees throw a little of the cars back.
    const echoes = [0.0313, 0.0497, 0.0731, 0.1093].map((seconds) => ({
      line: new Float32Array(Math.ceil(seconds * sampleRate)),
      at: 0,
      low: 0,
    }));

    const clearEchoes = () => {
      for (const e of echoes) {
        e.line.fill(0);
        e.low = 0;
      }
    };

    /** The limiter looks one block ahead: the mix waits here until the next one is known. */
    let waitingLeft = new Float32Array(128);
    let waitingRight = new Float32Array(128);
    let waitingNeed = 1;
    let limit = 1;

    const receive = (plan: Float32Array) => {
      target.set(plan);
      arrived = currentTime;
      blocksLeft = Math.max(1, Math.round((plan[SCENE_AT + S.interval] * sampleRate) / 128));
      for (const v of voices) {
        const serial = plan[v.base + V.serial];
        if (!serial) {
          v.leaving = true;
          v.serial = 0;
          continue;
        }
        if (serial !== v.serial) {
          // A car new to this voice starts where it is, silent; nothing slides over from the last.
          const { base, phase } = v;
          Object.assign(v, createVoice(0), { base, phase, serial, leaving: false });
          for (let k = 0; k < SIZE; k++) v.now[k] = plan[base + k];
          v.shifts = v.now[V.shifts];
          v.spool = v.before = v.now[V.load];
          continue;
        }
        for (let k = 0; k < SIZE; k++) v.step[k] = (plan[v.base + k] - v.now[k]) / blocksLeft;
        const shifts = plan[v.base + V.shifts];
        if (shifts !== v.shifts) {
          v.shifts = shifts;
          if (plan[v.base + V.shiftedUp]) v.cut = 0;
          else {
            v.blip = 1;
            v.heat = Math.max(v.heat, 0.5);
          }
        }
      }
      for (let i = 0; i < layout.contacts; i++) {
        const at = SCENE_AT + S.contacts + i * 4;
        if (!(plan[at + 2] > 0)) continue;
        const hit = hits[nextHit++ % hits.length];
        hit.time = 0;
        hit.left = plan[at];
        hit.right = plan[at + 1];
        hit.impact = clamp(plan[at + 2] / 12, 0.08, 1);
        hit.air = pole(plan[at + 3]);
      }
    };

    let left = new Float32Array(128);
    let right = new Float32Array(128);
    let echo = new Float32Array(128);

    const renderVoice = (v: Voice, size: number) => {
      const { now, step } = v;
      const seconds = size / sampleRate;
      if (v.leaving && v.gate <= 0) return;
      let gainLeft = now[V.left];
      let gainRight = now[V.right];
      let engineGain = now[V.engine];
      let tyreGain = now[V.tyres];
      const rpmBefore = now[V.rpm] * now[V.doppler];
      const loadBefore = now[V.load];
      if (blocksLeft > 0 && !v.leaving) for (let k = 0; k < SIZE; k++) now[k] += step[k];
      const stepLeft = (now[V.left] - gainLeft) / size;
      const stepRight = (now[V.right] - gainRight) / size;
      const stepEngine = (now[V.engine] - engineGain) / size;
      const stepTyres = (now[V.tyres] - tyreGain) / size;
      const doppler = now[V.doppler];
      // Rounding can carry a stopping car just below zero, which has no root.
      const speed = Math.max(0, now[V.speed]);
      const load = clamp(now[V.load], 0, 1);
      const revs = now[V.rpm] / 19000;
      const behind = now[V.behind];
      const gateStep = (v.leaving ? -1 : 1) / (FADE_SECONDS * sampleRate);

      // No engine turns or fires perfectly evenly.
      v.wobble += (noise() - v.wobble) * 0.09;
      v.drift += (noise() - v.drift) * 0.02;
      const uneven = 1 + 0.004 * v.wobble + 0.003 * v.drift;
      let turn = ((rpmBefore / 120) * uneven) / sampleRate;
      const turnEnd = (((now[V.rpm] * doppler) / 120) * uneven) / sampleRate;
      const turnStep = (turnEnd - turn) / size;

      // Lifting off throws unburnt fuel into a hot exhaust, and the turbo lets go.
      if (v.before - load > 0.06 && revs > 0.55) {
        v.heat = Math.min(1, v.heat + (v.before - load) * 1.3);
        v.sigh = Math.min(1, v.sigh + (v.before - load) * 1.2);
      }
      v.before = load;
      v.heat *= Math.exp(-seconds / 0.3);
      v.sigh *= Math.exp(-seconds / 0.16);
      v.blip *= Math.exp(-seconds / 0.06);
      v.spool += (load * revs - v.spool) * (1 - Math.exp(-seconds / (load > v.spool ? 0.3 : 0.6)));

      // The shaft is cut for a moment while the next gear goes in.
      const cutting = (time: number) =>
        time < 0.004
          ? 1 - 190 * time
          : time < 0.036
            ? 0.24
            : Math.min(1, 0.24 + (time - 0.036) * 90);
      const cutFrom = cutting(v.cut);
      const popped = v.cut < 0.036;
      v.cut += seconds;
      if (popped && v.cut >= 0.036 && load > 0.4) v.pop = 0.9;
      const cutTo = cutting(v.cut);

      const pull = clamp(load + 0.45 * v.blip, 0, 1);
      const pullBefore = clamp(loadBefore + 0.45 * v.blip, 0, 1);
      let amount = pullBefore;
      const amountStep = (pull - pullBefore) / size;
      const wanted = (0.45 * sampleRate) / Math.max(30, (now[V.rpm] * doppler) / 120);
      let table = HARMONICS.length - 1;
      while (table > 0 && HARMONICS[table] > wanted) table--;
      const loadedOld = pulling[v.table];
      const loadedNew = pulling[table];
      const softOld = coasting[v.table];
      const softNew = coasting[table];
      const same = table === v.table;
      v.table = table;

      const f0 = tune(235 * doppler);
      const f1 = tune(980 * doppler);
      const f2 = tune((2050 + 700 * revs) * doppler);
      const f3 = tune((520 + 9 * speed) * doppler);
      const f4 = tune((1500 + 14 * speed) * doppler);
      const air = pole(now[V.cutoff]);
      const warmth = pole(55);
      // The exhaust points backwards; from the front the car is duller, and its turbo is heard.
      const exhaust = 0.6 * (0.82 + 0.18 * behind) * (0.3 + 0.7 * revs);
      const edge = 0.4 + 0.22 * behind;
      const body = 0.5 + 0.33 * revs;
      const rasp = 1.5 * (0.25 + 0.75 * pull) * revs;
      const roll = 0.16 * (speed / 85) ** 1.5 * (1 + 0.5 * now[V.wet]);
      const spray = now[V.wet] * 0.12 * (speed / 85);
      const loose = now[V.loose] * 0.8 * clamp(speed / 25, 0, 1);
      const skid = now[V.slip] * clamp(speed / 12, 0, 1) * (1 - 0.75 * now[V.wet]);
      const squealing = skid * 0.16 * (1 - clamp(now[V.loose] * 2, 0, 1));
      const kerb = now[V.kerb] * clamp(speed / 15, 0, 1);
      const whistleTurn = ((2300 + 4200 * v.spool) * doppler) / sampleRate;
      const whineTurn = ((now[V.rpm] / 60) * 4.6 * doppler) / sampleRate;
      const gearsTurn = (speed * 24.5 * doppler) / sampleRate;
      const whistleLevel = 0.011 * v.spool * (1.2 - 0.5 * behind) * audible(whistleTurn);
      const whineLevel =
        (0.012 * now[V.brake] * clamp(speed / 30, 0, 1) + 0.0035) * audible(whineTurn);
      const gearsLevel = 0.006 * clamp(speed / 40, 0, 1) * audible(gearsTurn);
      const squealTurn = ((640 + 5 * speed + 160 * v.wobble) * doppler) / sampleRate;
      const rumbleTurn = (speed / 0.62) * (doppler / sampleRate);
      const knockFade = Math.exp(-1 / (0.0035 * sampleRate));
      const popFade = Math.exp(-1 / (0.0022 * sampleRate));
      const popChance = (42 * v.heat * (1 - 0.7 * load)) / sampleRate;
      const sigh = 0.07 * v.sigh;
      const bangEase = pole(1400);

      for (let i = 0; i < size; i++) {
        const hiss = noise();
        const share = i / size;
        turn += turnStep;
        v.phase += turn;
        if (v.phase >= 1) v.phase -= 1;
        amount += amountStep;
        // No two explosions are equally strong or on time. Much of it would rattle like a two-stroke.
        const stroke = (v.phase * CYLINDERS) | 0;
        if (stroke !== v.stroke) {
          v.stroke = stroke;
          v.bangGoal = 1 + (0.16 - 0.1 * amount) * noise();
          v.lateGoal = 0.0012 * (1 + noise());
        }
        v.late += (v.lateGoal - v.late) * bangEase;
        v.bang += (v.bangGoal - v.bang) * bangEase;
        const at = ((v.phase + v.late) * TABLE) % TABLE;
        const cell = at | 0;
        const part = at - cell;
        let hard = loadedNew[cell] + (loadedNew[cell + 1] - loadedNew[cell]) * part;
        let soft = softNew[cell] + (softNew[cell + 1] - softNew[cell]) * part;
        if (!same) {
          const oldHard = loadedOld[cell] + (loadedOld[cell + 1] - loadedOld[cell]) * part;
          const oldSoft = softOld[cell] + (softOld[cell + 1] - softOld[cell]) * part;
          hard = oldHard + (hard - oldHard) * share;
          soft = oldSoft + (soft - oldSoft) * share;
        }
        const pulse = (hard * amount + soft * 0.34 * (1 - amount)) * v.bang;
        const cut = cutFrom + (cutTo - cutFrom) * share;

        if (popChance > 0 && chance() < popChance) v.pop = 0.35 + 0.65 * chance();
        v.pop *= popFade;
        let fire = pulse * (1.7 + 1.5 * amount) + hiss * rasp * (0.25 + Math.abs(pulse) * 2.2);
        fire = (fire / (1 + 0.22 * Math.abs(fire))) * cut + v.pop * hiss * 1.5;
        // The resonances stay where they are while the revs run through them. The lowest is the body.
        v.a0 += f0 * v.b0;
        v.b0 += f0 * (fire - v.a0 - 0.6 * v.b0);
        v.a1 += f1 * v.b1;
        v.b1 += f1 * (fire - v.a1 - 0.75 * v.b1);
        v.a2 += f2 * v.b2;
        v.b2 += f2 * (fire - v.a2 - 0.6 * v.b2);
        let sum = (0.5 * fire + body * v.b0 + 0.5 * v.b1 + edge * v.b2) * exhaust;

        v.whistle += whistleTurn;
        v.whistle -= v.whistle | 0;
        v.whine += whineTurn;
        v.whine -= v.whine | 0;
        v.gears += gearsTurn;
        v.gears -= v.gears | 0;
        sum +=
          whistleLevel * (1 + 0.6 * hiss) * sine[(v.whistle * TABLE) | 0] +
          whineLevel * sine[(v.whine * TABLE) | 0] +
          gearsLevel * sine[(v.gears * TABLE) | 0];

        // Tyres and the air around the car.
        v.a3 += f3 * v.b3;
        v.b3 += f3 * (hiss - v.a3 - 1.1 * v.b3);
        v.a4 += f4 * v.b4;
        v.b4 += f4 * (hiss - v.a4 - 1.2 * v.b4);
        sum += sigh * v.b4;
        let ground = roll * v.b3 + spray * v.b4;
        if (loose > 0) ground += loose * v.b3 * (0.5 + 1.4 * Math.abs(v.b4));
        if (squealing > 0.0005) {
          v.squeal += squealTurn * (1 + 0.05 * v.b3);
          if (v.squeal >= 1) v.squeal -= 1;
          const saw = 2 * v.squeal - 1;
          ground += squealing * (saw - saw * saw * saw) * (1 + 0.8 * v.b3);
        }
        if (kerb > 0) {
          v.rumble += rumbleTurn;
          if (v.rumble >= 1) {
            v.rumble -= 1;
            v.knock = 1;
          }
          v.knock *= knockFade;
          ground += kerb * 0.5 * v.knock * (v.b3 + 0.5);
        }
        engineGain += stepEngine;
        tyreGain += stepTyres;
        sum = sum * engineGain + ground * tyreGain;

        v.warm += (sum - v.warm) * warmth;
        sum -= v.warm;
        v.air1 += (sum - v.air1) * air;
        v.air2 += (v.air1 - v.air2) * air;
        v.gate = clamp(v.gate + gateStep, 0, 1);
        const out = v.air2 * v.gate * (2 - v.gate);
        gainLeft += stepLeft;
        gainRight += stepRight;
        left[i] += out * gainLeft;
        right[i] += out * gainRight;
        echo[i] += out * (gainLeft + gainRight);
      }
    };

    const renderHum = (size: number) => {
      const gainLeft = scene[S.humLeft];
      const gainRight = scene[S.humRight];
      if (gainLeft + gainRight < 1e-5) return;
      const turn = scene[S.humRpm] / 120 / sampleRate;
      const table = pulling[2];
      const air = pole(scene[S.humCutoff]);
      for (let i = 0; i < size; i++) {
        hum.p1 += turn;
        if (hum.p1 >= 1) hum.p1 -= 1;
        hum.p2 += turn * 0.931;
        if (hum.p2 >= 1) hum.p2 -= 1;
        hum.p3 += turn * 1.047;
        if (hum.p3 >= 1) hum.p3 -= 1;
        const one = table[(hum.p1 * TABLE) | 0];
        const two = table[(hum.p2 * TABLE) | 0];
        const three = table[(hum.p3 * TABLE) | 0];
        hum.a += (one + 0.6 * three - hum.a) * air;
        hum.b += (hum.a - hum.b) * air;
        hum.c += (two + 0.6 * three - hum.c) * air;
        hum.d += (hum.c - hum.d) * air;
        left[i] += hum.b * gainLeft;
        right[i] += hum.d * gainRight;
      }
    };

    const renderEcho = (size: number) => {
      for (let i = 0; i < size; i++) {
        const input = echo[i] * 0.3;
        for (let k = 0; k < 4; k++) {
          const e = echoes[k];
          const heard = e.line[e.at];
          e.low += (heard - e.low) * 0.3;
          e.line[e.at] = input + e.low * 0.42;
          if (++e.at >= e.line.length) e.at = 0;
          if (k & 1) left[i] += e.low * 0.3;
          else right[i] += e.low * 0.3;
        }
      }
    };

    const renderWeather = (size: number) => {
      const seconds = size / sampleRate;
      const strengthNow = scene[S.wind];
      const gusty = scene[S.gusts];
      wind.gust += (noise() - wind.gust) * 0.004;
      wind.gust2 += (noise() - wind.gust2) * 0.004;
      // The rush of air past a moving camera stops with the race.
      const windGain = 0.12 * strengthNow * (1 - 0.8 * gusty * (1 - engines));
      const swellLeft = windGain * clamp(1 + 9 * wind.gust, 0.35, 1.9);
      const swellRight = windGain * clamp(1 + 9 * wind.gust2, 0.35, 1.9);
      const w1 = tune(170 + 420 * gusty + 900 * Math.abs(wind.gust));
      const w2 = tune(185 + 420 * gusty + 900 * Math.abs(wind.gust2));
      const wet = scene[S.rain];
      const drops = (240 * wet) / sampleRate;
      const dropFade = Math.exp(-1 / (0.0016 * sampleRate));
      const r1 = pole(1900);
      const dropTune = tune(3100);
      for (let i = 0; i < size; i++) {
        const n1 = noise();
        const n2 = noise();
        wind.a += w1 * wind.b;
        wind.b += w1 * (n1 - wind.a - 1.1 * wind.b);
        wind.c += w2 * wind.d;
        wind.d += w2 * (n2 - wind.c - 1.1 * wind.d);
        left[i] += wind.a * swellLeft;
        right[i] += wind.c * swellRight;
        if (wet < 0.001) continue;
        rain.a += (n1 - rain.a) * r1;
        rain.b += (n2 - rain.b) * r1;
        if (chance() < drops) {
          rain.drop = 0.25 + 0.75 * chance() ** 3;
          rain.side = chance();
        }
        rain.drop *= dropFade;
        rain.low += dropTune * rain.band;
        rain.band += dropTune * (rain.drop * n1 - rain.low - 0.4 * rain.band);
        left[i] += wet * (0.055 * (n1 - rain.a) + 0.12 * rain.band * (1 - rain.side));
        right[i] += wet * (0.055 * (n2 - rain.b) + 0.12 * rain.band * rain.side);
      }

      const birdGain = scene[S.birds] * 0.02;
      for (const bird of birds) {
        bird.wait -= seconds;
        if (bird.wait < 0 && birdGain > 0.0005) {
          // A phrase repeats one note a few times, then the bird listens.
          if (bird.left <= 0) {
            bird.left = 2 + ((chance() * 5) | 0);
            bird.from = 2600 + 2600 * chance();
            bird.to = bird.from * (0.75 + 0.6 * chance());
            bird.length = 0.05 + 0.09 * chance();
          }
          bird.time = 0;
          bird.wait = --bird.left > 0 ? bird.length + 0.05 : 1.5 + 6 * chance();
        }
        if (bird.time >= bird.length) continue;
        for (let i = 0; i < size && bird.time < bird.length; i++) {
          const t = bird.time / bird.length;
          const turn = (bird.from + (bird.to - bird.from) * t) / sampleRate;
          bird.phase = (bird.phase + turn) % 1;
          const tone = birdGain * 4 * t * (1 - t) * audible(turn) * sine[(bird.phase * TABLE) | 0];
          left[i] += tone * (1 - bird.side);
          right[i] += tone * bird.side;
          bird.time += 1 / sampleRate;
        }
      }
    };

    const renderHits = (size: number) => {
      const crack = tune(1700);
      for (const hit of hits) {
        if (hit.time > 0.7) continue;
        for (let i = 0; i < size; i++) {
          const t = hit.time;
          const start = Math.min(1, t * 900);
          hit.phase = (hit.phase + (62 + 70 * Math.exp(-t / 0.03)) / sampleRate) % 1;
          hit.low += crack * hit.band;
          hit.band += crack * (noise() - hit.low - 0.7 * hit.band);
          const thud = 0.8 * Math.exp(-t / 0.09) * sine[(hit.phase * TABLE) | 0];
          const crunch = (0.55 * Math.exp(-t / 0.05) + 0.12 * Math.exp(-t / 0.18)) * hit.band;
          hit.air1 += ((thud + crunch) * start * hit.impact - hit.air1) * hit.air;
          left[i] += 0.8 * hit.air1 * hit.left;
          right[i] += 0.8 * hit.air1 * hit.right;
          hit.time += 1 / sampleRate;
        }
      }
    };

    /** Hands on the block before this one, turned down in time for the peaks of both. */
    const finish = (outLeft: Float32Array, outRight: Float32Array, size: number) => {
      let peak = 0;
      for (let i = 0; i < size; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
      // A broken number must not silence the sound for good.
      if (!(peak < 1e6)) {
        left.fill(0);
        right.fill(0);
        for (const v of voices) Object.assign(v, createVoice(0), { base: v.base });
        clearEchoes();
        peak = 0;
      }
      const need = peak > CEILING ? CEILING / peak : 1;
      const released = limit + (1 - limit) * (1 - Math.exp(-size / (0.25 * sampleRate)));
      const next = Math.min(waitingNeed, need, released);
      const step = (next - limit) / size;
      const goal = stopping ? 0 : masterGoal;
      const share = (stopping ? 0.05 : masterSeconds) * sampleRate;
      const move = clamp((goal - master) / size, -1 / share, 1 / share);
      for (let i = 0; i < size; i++) {
        limit += step;
        master += move;
        outLeft[i] = waitingLeft[i] * limit * master;
        outRight[i] = waitingRight[i] * limit * master;
      }
      limit = next;
      waitingNeed = need;
      const oldLeft = waitingLeft;
      const oldRight = waitingRight;
      waitingLeft = left;
      waitingRight = right;
      left = oldLeft;
      right = oldRight;
    };

    const control = (data: SynthControl) => {
      if (data.type === "master") {
        masterGoal = data.gain;
        masterSeconds = data.seconds;
      } else if (data.type === "engines") enginesOn = data.on;
      else stopping = true;
    };

    const process = (outLeft: Float32Array, outRight: Float32Array) => {
      const size = outLeft.length;
      if (stopping && master <= 1e-5) return false;
      // Turned off or hidden: silence costs nothing.
      const silent = masterGoal <= 0 && master <= 1e-5;
      still = silent ? still + 1 : 0;
      if (silent && still > 2) {
        master = 0;
        // Impacts die away unheard, also those that arrive meanwhile.
        for (const hit of hits) hit.time += size / sampleRate;
        if (still > 3) return true;
        // Nothing left over from before may sound on the return.
        engines = 0;
        clearEchoes();
        waitingLeft.fill(0);
        waitingRight.fill(0);
        for (const bird of birds) bird.time = bird.length;
        return true;
      }
      if (left.length !== size) {
        left = new Float32Array(size);
        right = new Float32Array(size);
        echo = new Float32Array(size);
        waitingLeft = new Float32Array(size);
        waitingRight = new Float32Array(size);
      }
      left.fill(0);
      right.fill(0);
      echo.fill(0);
      const seconds = size / sampleRate;
      if (arrived >= 0) {
        const ease = 1 - Math.exp(-seconds / 0.12);
        for (let k = 0; k < S.contacts; k++) scene[k] += (target[SCENE_AT + k] - scene[k]) * ease;

        const heard = enginesOn && currentTime - arrived < LOST_SECONDS ? 1 : 0;
        const before = engines;
        engines = clamp(engines + clamp(heard - engines, -seconds / 0.35, seconds / 0.2), 0, 1);
        if (before > 0 || engines > 0) {
          for (const v of voices) renderVoice(v, size);
          renderHum(size);
          const step = (engines - before) / size;
          for (let i = 0; i < size; i++) {
            const gain = before + step * i;
            left[i] *= gain;
            right[i] *= gain;
            echo[i] *= gain;
          }
        }
        renderEcho(size);
        renderHits(size);
        renderWeather(size);
        if (blocksLeft > 0) blocksLeft--;
      }
      finish(outLeft, outRight, size);
      return true;
    };

    return { receive, control, process };
  };

  registerProcessor(
    layout.name,
    class extends AudioWorkletProcessor {
      declare synth: ReturnType<typeof createSynth>;
      constructor() {
        super();
        const synth = createSynth();
        this.synth = synth;
        this.port.onmessage = ({ data }: MessageEvent<Float32Array | SynthControl>) => {
          if (data instanceof Float32Array) synth.receive(data);
          else synth.control(data);
        };
      }
      process(_: Float32Array[][], [[left, right = left]]: Float32Array[][]) {
        const alive = this.synth.process(left, right);
        // An open port would keep the finished processor in memory.
        if (!alive) this.port.close();
        return alive;
      }
    },
  );
};
